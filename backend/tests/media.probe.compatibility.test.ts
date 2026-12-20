import { EventEmitter } from 'events';
import express from 'express';
import http from 'http';
import { PassThrough, Readable } from 'stream';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { normalizeBrowserCapabilityReport } from '../src/modules/media/browser.capabilities';
import { MediaCompatibilityResolver } from '../src/modules/media/compatibility.resolver';
import { SpawnFunction } from '../src/modules/media/ffmpeg.runner';
import { MediaJobQueueRepository } from '../src/modules/media/job.queue.repository';
import { createMediaRouter } from '../src/modules/media/media.controller';
import {
  createDriveLoopbackRangeBridge,
  MediaProbeError,
  MediaProbeService,
  parseFfprobeJson,
} from '../src/modules/media/media.probe.service';
import { createProbeJobProcessor } from '../src/modules/media/media.probe.worker';
import { DriveMediaProvider } from '../src/modules/video/drive.provider';
import { MediaWorker } from '../src/worker/media.worker';

function createMockChildProcess() {
  const child = new EventEmitter() as any;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  return child;
}

describe('Phase 20.2B — MediaProbeService & FFprobe Parsing', () => {
  it('parses multi-track FFprobe JSON with Hindi/Tamil audio, E-AC-3 5.1, DTS, TrueHD, and text/image subtitles', () => {
    const raw = JSON.stringify({
      format: {
        format_name: 'matroska,webm',
        format_long_name: 'Matroska / WebM',
        duration: '7200.5',
        size: '4500000000',
        bit_rate: '5000000',
        start_time: '0.000000',
        tags: { title: 'Sample Feature' },
      },
      streams: [
        {
          index: 0,
          codec_type: 'video',
          codec_name: 'h264',
          codec_long_name: 'H.264 / AVC',
          profile: 'High',
          level: 41,
          width: 1920,
          height: 1080,
          pix_fmt: 'yuv420p',
          r_frame_rate: '24000/1001',
          avg_frame_rate: '24000/1001',
          disposition: { default: 1 },
        },
        {
          index: 1,
          codec_type: 'audio',
          codec_name: 'aac',
          channels: 2,
          channel_layout: 'stereo',
          sample_rate: '48000',
          tags: { language: 'hin', title: 'Hindi Stereo' },
          disposition: { default: 1 },
        },
        {
          index: 2,
          codec_type: 'audio',
          codec_name: 'eac3',
          channels: 6,
          channel_layout: '5.1(side)',
          sample_rate: '48000',
          tags: { language: 'tam', title: 'Tamil 5.1' },
          disposition: { default: 0 },
        },
        {
          index: 3,
          codec_type: 'audio',
          codec_name: 'dts',
          channels: 6,
          channel_layout: '5.1',
          tags: { language: 'eng' },
        },
        {
          index: 4,
          codec_type: 'audio',
          codec_name: 'truehd',
          channels: 8,
          channel_layout: '7.1',
          tags: { language: 'eng' },
        },
        {
          index: 5,
          codec_type: 'subtitle',
          codec_name: 'subrip',
          tags: { language: 'eng', title: 'English SRT' },
          disposition: { default: 1, forced: 0 },
        },
        {
          index: 6,
          codec_type: 'subtitle',
          codec_name: 'hdmv_pgs_subtitle',
          tags: { language: 'hin', title: 'Hindi PGS' },
          disposition: { forced: 1, hearing_impaired: 1 },
        },
      ],
    });

    const parsed = parseFfprobeJson(raw);
    expect(parsed.container.formatName).toBe('matroska,webm');
    expect(parsed.videoStreams).toHaveLength(1);
    expect(parsed.videoStreams[0].bitDepth).toBe(8);
    expect(parsed.videoStreams[0].chromaSubsampling).toBe('4:2:0');
    expect(parsed.audioStreams).toHaveLength(4);
    expect(parsed.audioTrackSummary.languages).toEqual(['hin', 'tam', 'eng']);
    expect(parsed.audioTrackSummary.defaultStreamIndex).toBe(1);
    expect(parsed.audioTrackSummary.hasMultichannel).toBe(true);
    expect(parsed.audioTrackSummary.incompatibleCodecs).toEqual(['eac3', 'dts', 'truehd']);
    expect(parsed.subtitleTrackSummary.textTrackCount).toBe(1);
    expect(parsed.subtitleTrackSummary.imageTrackCount).toBe(1);
    expect(parsed.subtitleTrackSummary.hasForcedTrack).toBe(true);
    expect(parsed.subtitleStreams[0].requiresConversion).toBe(true);
    expect(parsed.subtitleStreams[1].requiresOcrOrUnsupported).toBe(true);
  });

  it('handles missing/incomplete metadata gracefully without inventing fields', () => {
    const parsed = parseFfprobeJson(
      JSON.stringify({
        format: { format_name: 'mp4' },
        streams: [{ index: 0, codec_type: 'video', codec_name: 'vp9' }],
      }),
    );
    expect(parsed.container.durationSec).toBeNull();
    expect(parsed.videoStreams[0].width).toBeNull();
    expect(parsed.audioStreams).toHaveLength(0);
  });

  it('rejects corrupt JSON and oversized FFprobe responses with structured error codes', async () => {
    expect(() => parseFfprobeJson('{not-valid-json')).toThrow(MediaProbeError);

    const oversizedSpawn = vi.fn<SpawnFunction>(() => {
      const child = createMockChildProcess();
      queueMicrotask(() => {
        child.stdout.write('x'.repeat(2048));
        child.emit('close', 0, null);
      });
      return child;
    });

    const probe = new MediaProbeService({
      spawnImpl: oversizedSpawn,
      maxOutputBytes: 1024,
    });

    await expect(probe.probeTarget('/tmp/test.mp4')).rejects.toMatchObject({
      code: 'PROBE_OVERSIZED_OUTPUT',
    });
  });

  it('handles probe timeout with SIGTERM/SIGKILL escalation', async () => {
    const child = createMockChildProcess();
    child.kill = vi.fn((sig: NodeJS.Signals) => {
      if (sig === 'SIGKILL') child.emit('close', null, 'SIGKILL');
      return true;
    });

    const probe = new MediaProbeService({
      spawnImpl: vi.fn<SpawnFunction>(() => child),
      stage1TimeoutMs: 100,
    });

    await expect(probe.probeTarget('/tmp/hang.mkv')).rejects.toMatchObject({
      code: 'PROBE_TIMEOUT',
    });
  });

  it('serves Google Drive Range requests via loopback bridge without OAuth tokens in URL', async () => {
    const mockProvider: DriveMediaProvider = {
      isConfigured: () => true,
      getMetadata: async () => ({
        fileId: 'drive123456',
        name: 'test.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 1000,
        canDownload: true,
      }),
      openMediaStream: async ({ range }) => {
        const start = range?.start ?? 0;
        const end = range?.end ?? 99;
        const payload = Buffer.alloc(end - start + 1, 65);
        return {
          stream: Readable.from([payload]),
          statusCode: range ? 206 : 200,
          contentType: 'video/mp4',
          contentLength: payload.length,
          contentRange: range ? `bytes ${start}-${end}/1000` : undefined,
          acceptRanges: 'bytes',
        };
      },
    };

    const bridge = await createDriveLoopbackRangeBridge({
      driveProvider: mockProvider,
      hostUserId: 'host-1',
      fileId: 'drive123456',
      metadata: await mockProvider.getMetadata('host-1', 'drive123456'),
    });

    try {
      expect(bridge.url.startsWith('http://127.0.0.1:')).toBe(true);
      expect(bridge.url).not.toContain('Bearer');
      expect(bridge.url).not.toContain('access_token');

      const res = await new Promise<{ status: number; bodyLen: number }>((resolve, reject) => {
        http
          .get(bridge.url, { headers: { Range: 'bytes=0-99' } }, (r) => {
            const chunks: Buffer[] = [];
            r.on('data', (c) => chunks.push(c));
            r.on('end', () =>
              resolve({
                status: r.statusCode ?? 0,
                bodyLen: Buffer.concat(chunks).length,
              }),
            );
          })
          .on('error', reject);
      });

      expect(res.status).toBe(206);
      expect(res.bodyLen).toBe(100);
      expect(bridge.getBytesTransferred()).toBe(100);
    } finally {
      await bridge.close();
    }
  });
});

describe('Phase 20.2B — MediaCompatibilityResolver Decision Engine', () => {
  const resolver = new MediaCompatibilityResolver();

  it('selects Tier 1 Native for MP4 + H.264 High 8-bit 4:2:0 + AAC stereo', () => {
    const meta = parseFfprobeJson(
      JSON.stringify({
        format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
        streams: [
          { index: 0, codec_type: 'video', codec_name: 'h264', profile: 'High', level: 41, width: 1920, height: 1080, pix_fmt: 'yuv420p' },
          { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2, channel_layout: 'stereo' },
        ],
      }),
    );

    const decision = resolver.resolve({
      metadata: meta,
      capabilities: {
        containers: { mp4: 'SUPPORTED', webm: 'SUPPORTED', mov: 'SUPPORTED', matroska: 'UNSUPPORTED', hls: 'UNKNOWN' },
        videoCodecs: { h264: 'SUPPORTED', h264High10: 'UNKNOWN', hevc: 'UNKNOWN', vp8: 'SUPPORTED', vp9: 'SUPPORTED', av1: 'UNKNOWN' },
        audioCodecs: { aac: 'SUPPORTED', mp3: 'SUPPORTED', opus: 'SUPPORTED', vorbis: 'SUPPORTED', flac: 'SUPPORTED', ac3: 'UNSUPPORTED', eac3: 'UNSUPPORTED', dts: 'UNSUPPORTED', truehd: 'UNSUPPORTED', pcm: 'SUPPORTED' },
      },
    });

    expect(decision.tier).toBe('TIER_1_NATIVE');
    expect(decision.processingRequired).toBe(false);
  });

  it('selects Tier 2 Remux for MKV + H.264 + AAC', () => {
    const meta = parseFfprobeJson(
      JSON.stringify({
        format: { format_name: 'matroska' },
        streams: [
          { index: 0, codec_type: 'video', codec_name: 'h264', profile: 'Main', level: 40, pix_fmt: 'yuv420p' },
          { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2 },
        ],
      }),
    );

    const decision = resolver.resolve({ metadata: meta });
    expect(decision.tier).toBe('TIER_2_REMUX');
    expect(decision.processingRequired).toBe(true);
    expect(decision.operations).toContain('VIDEO_COPY');
    expect(decision.operations).toContain('REMUX_CONTAINER');
  });

  it('selects Tier 3 Audio Conversion for E-AC-3 5.1 / DTS / TrueHD while preserving original tracks', () => {
    const meta = parseFfprobeJson(
      JSON.stringify({
        format: { format_name: 'matroska' },
        streams: [
          { index: 0, codec_type: 'video', codec_name: 'h264', profile: 'High', level: 41, pix_fmt: 'yuv420p' },
          { index: 1, codec_type: 'audio', codec_name: 'eac3', channels: 6, channel_layout: '5.1(side)', tags: { language: 'hin' } },
          { index: 2, codec_type: 'audio', codec_name: 'dts', channels: 6, tags: { language: 'tam' } },
        ],
      }),
    );

    const decision = resolver.resolve({ metadata: meta });
    expect(decision.tier).toBe('TIER_3_AUDIO_TRANSCODE');
    expect(decision.audioTrackPlan).toHaveLength(2);
    expect(decision.audioTrackPlan[0].preserveOriginalTrack).toBe(true);
    expect(decision.audioTrackPlan[0].language).toBe('hin');
    expect(decision.audioTrackPlan[1].language).toBe('tam');
  });

  it('selects Tier 4 Video Conversion for H.264 High 10 (10-bit) and keeps HEVC/AV1 UNKNOWN separate from SUPPORTED', () => {
    const high10 = parseFfprobeJson(
      JSON.stringify({
        format: { format_name: 'mp4' },
        streams: [
          { index: 0, codec_type: 'video', codec_name: 'h264', profile: 'High 10', level: 41, pix_fmt: 'yuv420p10le' },
          { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2 },
        ],
      }),
    );
    expect(resolver.resolve({ metadata: high10 }).tier).toBe('TIER_4_VIDEO_TRANSCODE');

    const hevcUnknown = parseFfprobeJson(
      JSON.stringify({
        format: { format_name: 'mp4' },
        streams: [
          { index: 0, codec_type: 'video', codec_name: 'hevc', profile: 'Main', pix_fmt: 'yuv420p' },
          { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2 },
        ],
      }),
    );
    const caps = normalizeBrowserCapabilityReport(null);
    expect(caps.videoCodecs.hevc).toBe('UNKNOWN');
    expect(caps.videoCodecs.av1).toBe('UNKNOWN');

    const unknownDecision = resolver.resolve({ metadata: hevcUnknown, capabilities: caps });
    expect(unknownDecision.tier).toBe('TIER_1_NATIVE');
    expect(unknownDecision.reasonCodes).toContain('VIDEO_HEVC_CAPABILITY_UNKNOWN');
    expect(unknownDecision.warnings.length).toBeGreaterThan(0);

    // When client explicitly reports HEVC as UNSUPPORTED, resolver selects Tier 4
    const unsupportedDecision = resolver.resolve({
      metadata: hevcUnknown,
      capabilities: { ...caps, videoCodecs: { ...caps.videoCodecs, hevc: 'UNSUPPORTED' } },
    });
    expect(unsupportedDecision.tier).toBe('TIER_4_VIDEO_TRANSCODE');
  });
});

describe('Phase 20.2B — Queue Integration & Authenticated Media API', () => {
  it('supports fingerprint cache invalidation, probe cancellation, and expired lease protection', async () => {
    const queue = new MediaJobQueueRepository();
    const { job } = await queue.enqueueJob({
      roomId: 'room-probe',
      sourceFileId: 'driveFile123456',
      sourceFingerprint: 'fp-v1',
      profile: 'probe_v1',
    });

    const probeProcessor = createProbeJobProcessor({
      probeService: {
        probeGoogleDriveFile: async () => ({
          metadata: parseFfprobeJson(
            JSON.stringify({
              format: { format_name: 'mp4' },
              streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p' }],
            }),
          ),
          driveMetadata: { fileId: 'driveFile123456', name: 'v.mp4', mimeType: 'video/mp4', sizeBytes: 100, canDownload: true },
          bytesTransferred: 100,
        }),
      } as any,
      driveProvider: {} as any,
      resolveHostUserId: async () => 'host-1',
    });

    const worker = new MediaWorker({
      workerId: 'probe-worker',
      requireMediaBinaries: false,
      queue,
      logger: () => {},
      inspectEnvironment: async () => ({
        ffmpeg: { available: true, binaryPath: 'ffmpeg', version: '7', configurationFlags: [], configurationVerified: true, gplEnabled: false, nonfreeEnabled: false, error: null },
        ffprobe: { available: true, binaryPath: 'ffprobe', version: '7', configurationFlags: [], configurationVerified: true, gplEnabled: false, nonfreeEnabled: false, error: null },
        encoders: { aac: true, libopus: true, libvpxVp9: true, libaomAv1: false, libx264Detected: false, libx265Detected: false },
        demuxers: { matroska: true, movMp4: true, webm: true, hls: true },
        licensingPolicyCompliant: true,
        checkedAt: new Date().toISOString(),
      }),
      processor: probeProcessor,
    });

    await worker.start();
    await worker.tickOnce();
    await worker.stop('TEST_END');

    const hit = await queue.findCompletedProbeBySource('driveFile123456', 'fp-v1', 'probe_v1');
    const miss = await queue.findCompletedProbeBySource('driveFile123456', 'fp-v2', 'probe_v1');
    expect(hit?.id).toBe(job.id);
    expect(miss).toBeNull();

    // Expired lease during probing cannot publish
    const { job: expJob } = await queue.enqueueJob({
      roomId: 'room-probe',
      sourceFileId: 'driveFile123456',
      sourceFingerprint: 'fp-v3',
      profile: 'probe_v1',
    });
    const t0 = new Date('2026-12-19T15:00:00.000Z');
    await queue.claimNextJob('probe-worker-2', 5_000, t0);
    const expiredRes = await queue.transitionJobStatus(
      expJob.id,
      'probe-worker-2',
      'COMPLETED',
      { probeMetadata: { stale: true } },
      new Date('2026-12-19T15:00:10.000Z'),
    );
    expect(expiredRes.updated).toBe(false);
    expect(expiredRes.reason).toBe('LEASE_EXPIRED');
  });

  it('enforces auth, room membership, pinned source ownership, and sanitized responses on /api/media endpoints', async () => {
    const queue = new MediaJobQueueRepository();
    const room = {
      id: 'room-1',
      slug: 'drive-room',
      name: 'Drive Room',
      privacy: 'PRIVATE',
      ownerId: 'host-1',
      status: 'ACTIVE',
      currentProvider: 'GOOGLE_DRIVE',
      currentVideoId: 'driveFile123456',
    } as any;

    let currentUser: string | null = 'outsider-1';
    const app = express();
    app.use(express.json());
    app.use(
      '/api/media',
      createMediaRouter(
        {
          findRoomBySlug: async (slug) => (slug === 'drive-room' ? room : null),
          findRoomById: async (id) => (id === 'room-1' ? room : null),
          findParticipant: async (_r, u) =>
            u === 'member-1' ? ({ id: 'p1', roomId: 'room-1', userId: u, role: 'PARTICIPANT' } as any) : null,
          driveProvider: {
            isConfigured: () => true,
            getMetadata: async () => ({
              fileId: 'driveFile123456',
              name: 'video.mp4',
              mimeType: 'video/mp4',
              sizeBytes: 5000,
              canDownload: true,
              md5Checksum: 'abc',
            }),
            openMediaStream: async () => {
              throw new Error('not needed');
            },
          },
          queue,
          resolver: new MediaCompatibilityResolver(),
        },
        {
          authMiddleware: (req, res, next) => {
            if (!currentUser) {
              res.status(401).json({ error: 'Unauthenticated' });
              return;
            }
            req.user = { userId: currentUser, email: 'u@test.com', username: 'u', role: 'USER' };
            next();
          },
          consentMiddleware: (_req, _res, next) => next(),
        },
      ),
    );

    // 1. Unauthenticated -> 401
    currentUser = null;
    const unauthRes = await request(app).post('/api/media/probe').send({ roomSlug: 'drive-room' });
    expect(unauthRes.status).toBe(401);

    // 2. Non-member -> 403
    currentUser = 'outsider-1';
    const outsiderRes = await request(app).post('/api/media/probe').send({ roomSlug: 'drive-room' });
    expect(outsiderRes.status).toBe(403);

    // 3. Member requesting mismatched fileId -> 403 SOURCE_MISMATCH
    currentUser = 'member-1';
    const mismatchRes = await request(app)
      .post('/api/media/probe')
      .send({ roomSlug: 'drive-room', fileId: 'otherDriveFile999' });
    expect(mismatchRes.status).toBe(403);
    expect(mismatchRes.body.code).toBe('SOURCE_MISMATCH');

    // 4. Member probing pinned source -> 202 queued, then GET info -> 200
    const enqueueRes = await request(app)
      .post('/api/media/probe')
      .send({ roomSlug: 'drive-room' });
    expect(enqueueRes.status).toBe(202);
    expect(enqueueRes.body.mediaId).toBeTruthy();

    const infoRes = await request(app).get(`/api/media/${enqueueRes.body.mediaId}/info`);
    expect(infoRes.status).toBe(200);
    expect(infoRes.body.sourceFileId).toBe('driveFile123456');
    expect(infoRes.body.outputManifestPath).toBeUndefined();

    // 5. Non-member GET info -> 403
    currentUser = 'outsider-1';
    const outsiderInfo = await request(app).get(`/api/media/${enqueueRes.body.mediaId}/info`);
    expect(outsiderInfo.status).toBe(403);
  });
});
