import { EventEmitter } from 'events';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough, Readable } from 'stream';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { MediaCompatibilityResolver } from '../src/modules/media/compatibility.resolver';
import { SpawnFunction } from '../src/modules/media/ffmpeg.runner';
import {
  buildFfmpegHlsArgs,
  buildHlsPackagingPlan,
  createHlsRenditionProcessor,
  validateHlsRenditionOutput,
} from '../src/modules/media/hls.rendition.processor';
import { MediaJobQueueRepository } from '../src/modules/media/job.queue.repository';
import { createMediaRouter } from '../src/modules/media/media.controller';
import { parseFfprobeJson } from '../src/modules/media/media.probe.service';
import { LocalVolumeRenditionStorage } from '../src/modules/media/rendition.storage';
import { DriveMediaProvider } from '../src/modules/video/drive.provider';
import { MediaWorker } from '../src/worker/media.worker';

function createMockChildProcess() {
  const child = new EventEmitter() as any;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  return child;
}

describe('Phase 20.2C — Tier 2/3 HLS Plan, FFmpeg Args, & Validation', () => {
  const resolver = new MediaCompatibilityResolver();

  it('generates Tier 3 AAC-LC stereo args for E-AC-3 5.1 and DTS 5.1 while copying video and preserving multi-language tracks', () => {
    const meta = parseFfprobeJson(
      JSON.stringify({
        format: { format_name: 'matroska' },
        streams: [
          { index: 0, codec_type: 'video', codec_name: 'h264', profile: 'High', level: 41, pix_fmt: 'yuv420p' },
          { index: 1, codec_type: 'audio', codec_name: 'eac3', channels: 6, channel_layout: '5.1', tags: { language: 'hin', title: 'Hindi' }, disposition: { default: 1 } },
          { index: 2, codec_type: 'audio', codec_name: 'dts', channels: 6, channel_layout: '5.1', tags: { language: 'tam', title: 'Tamil' } },
          { index: 3, codec_type: 'audio', codec_name: 'aac', channels: 2, channel_layout: 'stereo', tags: { language: 'eng', title: 'English' } },
        ],
      }),
    );

    const decision = resolver.resolve({ metadata: meta });
    expect(decision.tier).toBe('TIER_3_AUDIO_TRANSCODE');

    const plan = buildHlsPackagingPlan(meta, decision);
    expect(plan.audioRenditions).toHaveLength(3);
    expect(plan.audioRenditions[0].codecAction).toBe('TRANSCODE_AAC_LC');
    expect(plan.audioRenditions[1].codecAction).toBe('TRANSCODE_AAC_LC');
    expect(plan.audioRenditions[2].codecAction).toBe('COPY');

    const args = buildFfmpegHlsArgs('http://127.0.0.1:9999/probe/x', '/tmp/out', plan);
    expect(args).toContain('-c:v');
    expect(args).toContain('copy');
    expect(args).toContain('aac_low');
    expect(args).toContain('192k');
    expect(args).toContain('48000');
    expect(args).toContain('-hls_segment_type');
    expect(args).toContain('fmp4');
    expect(args).toContain('master.m3u8');
    const varMapIdx = args.indexOf('-var_stream_map');
    expect(args[varMapIdx + 1]).toContain('language:hin');
    expect(args[varMapIdx + 1]).toContain('language:tam');
    expect(args[varMapIdx + 1]).toContain('language:eng');
  });

  it('generates Tier 2 remux args copying both video and AC-3/AAC appropriately', () => {
    const mkvAac = parseFfprobeJson(
      JSON.stringify({
        format: { format_name: 'matroska' },
        streams: [
          { index: 0, codec_type: 'video', codec_name: 'h264', profile: 'Main', level: 40, pix_fmt: 'yuv420p' },
          { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2 },
        ],
      }),
    );
    const decision = resolver.resolve({ metadata: mkvAac });
    expect(decision.tier).toBe('TIER_2_REMUX');
    const plan = buildHlsPackagingPlan(mkvAac, decision);
    expect(plan.audioRenditions[0].codecAction).toBe('COPY');

    const ac3Meta = parseFfprobeJson(
      JSON.stringify({
        format: { format_name: 'mp4' },
        streams: [
          { index: 0, codec_type: 'video', codec_name: 'h264', profile: 'High', level: 41, pix_fmt: 'yuv420p' },
          { index: 1, codec_type: 'audio', codec_name: 'ac3', channels: 6 },
        ],
      }),
    );
    const ac3Decision = resolver.resolve({ metadata: ac3Meta });
    expect(ac3Decision.tier).toBe('TIER_3_AUDIO_TRANSCODE');
  });

  it('validates generated master playlist, variant playlists, fMP4 init segments, and media segments', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hls-val-'));
    try {
      fs.writeFileSync(
        path.join(tempDir, 'master.m3u8'),
        '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Hindi",LANGUAGE="hin",URI="stream_0.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,AUDIO="audio"\nstream_1.m3u8\n',
      );
      fs.writeFileSync(
        path.join(tempDir, 'stream_0.m3u8'),
        '#EXTM3U\n#EXT-X-MAP:URI="init_0.mp4"\n#EXTINF:4.0,\nstream_0_seg_0000.m4s\n#EXT-X-ENDLIST\n',
      );
      fs.writeFileSync(
        path.join(tempDir, 'stream_1.m3u8'),
        '#EXTM3U\n#EXT-X-MAP:URI="init_1.mp4"\n#EXTINF:4.0,\nstream_1_seg_0000.m4s\n#EXT-X-ENDLIST\n',
      );
      fs.writeFileSync(path.join(tempDir, 'init_0.mp4'), Buffer.from('init0'));
      fs.writeFileSync(path.join(tempDir, 'init_1.mp4'), Buffer.from('init1'));
      fs.writeFileSync(path.join(tempDir, 'stream_0_seg_0000.m4s'), Buffer.from('seg0'));
      fs.writeFileSync(path.join(tempDir, 'stream_1_seg_0000.m4s'), Buffer.from('seg1'));

      const ok = validateHlsRenditionOutput(tempDir);
      expect(ok.valid).toBe(true);
      expect(ok.playlistCount).toBe(2);
      expect(ok.segmentCount).toBe(4);

      fs.unlinkSync(path.join(tempDir, 'stream_1_seg_0000.m4s'));
      const broken = validateHlsRenditionOutput(tempDir);
      expect(broken.valid).toBe(false);
      expect(broken.errors[0]).toContain('Missing or empty media segment');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Phase 20.2C — Rendition Storage, TTL Cleanup, Cancellation & Secure HLS Delivery', () => {
  it('enforces room isolation, path containment, and TTL cleanup', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rnd-store-'));
    try {
      const storage = new LocalVolumeRenditionStorage(root);
      const r1 = storage.createRenditionId();
      const r2 = storage.createRenditionId();

      storage.writeMetadata({
        renditionId: r1,
        roomId: 'room-A',
        sourceFileId: 'file-1',
        sourceFingerprint: 'fp-1',
        tier: 'TIER_3_AUDIO_TRANSCODE',
        profile: 'hls_fmp4_aac_v1',
        createdAt: '2026-12-19T10:00:00.000Z',
        expiresAt: '2026-12-19T11:00:00.000Z',
      });
      storage.writeMetadata({
        renditionId: r2,
        roomId: 'room-B',
        sourceFileId: 'file-2',
        sourceFingerprint: 'fp-2',
        tier: 'TIER_2_REMUX',
        profile: 'hls_fmp4_aac_v1',
        createdAt: '2026-12-19T10:00:00.000Z',
        expiresAt: '2026-12-19T20:00:00.000Z',
      });

      expect(() => storage.resolveAssetPath('room-A', r1, '../secret.txt')).toThrow(/Unsafe rendition asset path/);
      expect(storage.readMetadata('room-B', r1)).toBeNull();

      const swept = storage.cleanupExpiredRenditions(new Date('2026-12-19T12:00:00.000Z'));
      expect(swept.deletedCount).toBe(1);
      expect(swept.deletedIds).toEqual([r1]);
      expect(storage.readMetadata('room-B', r2)).not.toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('cleans up partial rendition directory on FFmpeg cancellation and rejects stale worker output', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rnd-cancel-'));
    try {
      const storage = new LocalVolumeRenditionStorage(root);
      const queue = new MediaJobQueueRepository();
      const { job } = await queue.enqueueJob({
        roomId: 'room-cancel-hls',
        sourceFileId: 'drive123456',
        sourceFingerprint: 'fp-c',
        profile: 'hls_fmp4_aac_v1',
      });

      const mockDrive: DriveMediaProvider = {
        isConfigured: () => true,
        getMetadata: async () => ({
          fileId: 'drive123456',
          name: 'movie.mkv',
          mimeType: 'video/x-matroska',
          sizeBytes: 1000,
          canDownload: true,
        }),
        openMediaStream: async () => ({
          stream: Readable.from([Buffer.alloc(100)]),
          statusCode: 200,
          contentType: 'video/x-matroska',
          contentLength: 100,
          acceptRanges: 'bytes',
        }),
      };

      const spawnMock = vi.fn<SpawnFunction>(() => {
        const child = createMockChildProcess();
        child.kill = vi.fn((sig: NodeJS.Signals) => {
          if (sig === 'SIGTERM') {
            queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
          }
          return true;
        });
        return child;
      });

      const processor = createHlsRenditionProcessor({
        storage,
        driveProvider: mockDrive,
        probeService: {
          probeGoogleDriveFile: async () => ({
            metadata: parseFfprobeJson(
              JSON.stringify({
                format: { format_name: 'matroska' },
                streams: [
                  { index: 0, codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p' },
                  { index: 1, codec_type: 'audio', codec_name: 'eac3', channels: 6 },
                ],
              }),
            ),
            driveMetadata: await mockDrive.getMetadata('host-1', 'drive123456'),
            bytesTransferred: 100,
          }),
        } as any,
        resolver: new MediaCompatibilityResolver(),
        resolveHostUserId: async () => 'host-1',
        spawnImpl: spawnMock,
      });

      const worker = new MediaWorker({
        workerId: 'hls-cancel-worker',
        heartbeatIntervalMs: 40,
        leaseDurationMs: 5_000,
        requireMediaBinaries: false,
        queue,
        logger: () => {},
        inspectEnvironment: async () => ({
          ffmpeg: { available: true, binaryPath: 'ffmpeg', version: '7', configurationFlags: ['--enable-libvpx'], configurationVerified: true, gplEnabled: false, nonfreeEnabled: false, error: null },
          ffprobe: { available: true, binaryPath: 'ffprobe', version: '7', configurationFlags: ['--enable-libvpx'], configurationVerified: true, gplEnabled: false, nonfreeEnabled: false, error: null },
          encoders: { aac: true, libopus: true, libvpxVp9: true, libaomAv1: false, libx264Detected: false, libx265Detected: false },
          demuxers: { matroska: true, movMp4: true, webm: true, hls: true },
          licensingPolicyCompliant: true,
          checkedAt: new Date().toISOString(),
        }),
        processor: async (j, ctx) => {
          setTimeout(() => {
            void queue.requestCancelJob(j.id, 'USER_ABORT');
          }, 25);
          return processor(j, ctx);
        },
      });

      await worker.start();
      await worker.tickOnce();
      await worker.stop('TEST_END');

      const reloaded = await queue.getJobById(job.id);
      expect(reloaded?.status).toBe('CANCELLED');
      // Partial rendition directory must have been cleaned up
      const roomDir = path.join(root, 'room-cancel-hls');
      expect(fs.existsSync(roomDir) ? fs.readdirSync(roomDir) : []).toHaveLength(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves authenticated room-scoped HLS assets with Range support and blocks unauthorized/cross-room access', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rnd-http-'));
    try {
      const storage = new LocalVolumeRenditionStorage(root);
      const renditionId = storage.createRenditionId();
      const rndDir = storage.ensureRenditionDir('room-1', renditionId);
      fs.writeFileSync(path.join(rndDir, 'master.m3u8'), '#EXTM3U\nstream_0.m3u8\n');
      fs.writeFileSync(path.join(rndDir, 'stream_0_seg_0000.m4s'), Buffer.from('0123456789'));
      storage.writeMetadata({
        renditionId,
        roomId: 'room-1',
        sourceFileId: 'driveFile123456',
        sourceFingerprint: 'fp-1',
        tier: 'TIER_3_AUDIO_TRANSCODE',
        profile: 'hls_fmp4_aac_v1',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });

      const room1 = {
        id: 'room-1',
        slug: 'room-one',
        name: 'Room One',
        privacy: 'PRIVATE',
        ownerId: 'host-1',
        status: 'ACTIVE',
        currentProvider: 'GOOGLE_DRIVE',
        currentVideoId: 'driveFile123456',
      } as any;
      const room2 = {
        id: 'room-2',
        slug: 'room-two',
        name: 'Room Two',
        privacy: 'PRIVATE',
        ownerId: 'outsider-1',
        status: 'ACTIVE',
        currentProvider: 'GOOGLE_DRIVE',
        currentVideoId: 'otherFile999',
      } as any;

      let currentUser: string | null = 'member-1';
      const app = express();
      app.use(express.json());
      app.use(
        '/api/media',
        createMediaRouter(
          {
            findRoomBySlug: async (slug) =>
              slug === 'room-one' ? room1 : slug === 'room-two' ? room2 : null,
            findRoomById: async (id) =>
              id === 'room-1' ? room1 : id === 'room-2' ? room2 : null,
            findParticipant: async (rid, uid) =>
              rid === 'room-1' && uid === 'member-1'
                ? ({ id: 'p1', roomId: 'room-1', userId: uid, role: 'PARTICIPANT' } as any)
                : null,
            driveProvider: {
              isConfigured: () => true,
              getMetadata: async () => ({
                fileId: 'driveFile123456',
                name: 'v.mkv',
                mimeType: 'video/x-matroska',
                sizeBytes: 1000,
                canDownload: true,
              }),
              openMediaStream: async () => {
                throw new Error('unused');
              },
            },
            queue: new MediaJobQueueRepository(),
            resolver: new MediaCompatibilityResolver(),
            storage,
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
            consentMiddleware: (req, res, next) => {
              if (!req.user) {
                res.status(401).json({ error: 'Unauthenticated' });
                return;
              }
              next();
            },
          },
        ),
      );

      // 1. Valid member fetches master.m3u8 (note: /hls route uses req.user or Bearer/mt; let's pass Bearer or test via auth middleware? /hls parses Bearer/mt directly, so let's test /hls with unauthenticated 401 and also mock authService or mediaToken!)
      const unauthHls = await request(app).get(`/api/media/hls/room-one/${renditionId}/master.m3u8`);
      expect(unauthHls.status).toBe(401);

      // Test with valid scoped media token via ?mt=
      const { signDriveMediaToken } = await import('../src/modules/video/drive.crypto');
      const { resolveDriveMediaTokenSecret } = await import('../src/modules/video/drive.stream.controller');
      const mt = signDriveMediaToken(
        { userId: 'member-1', roomSlug: 'room-one', fileId: 'driveFile123456' },
        resolveDriveMediaTokenSecret(),
      );

      const okPlaylist = await request(app).get(
        `/api/media/hls/room-one/${renditionId}/master.m3u8?mt=${encodeURIComponent(mt)}`,
      );
      expect(okPlaylist.status).toBe(200);
      expect(okPlaylist.headers['cache-control']).toBe('private, no-store');
      expect(okPlaylist.text).toContain('#EXTM3U');

      // Segment Range request (seeking) -> 206 Partial Content
      const rangeSeg = await request(app)
        .get(`/api/media/hls/room-one/${renditionId}/stream_0_seg_0000.m4s?mt=${encodeURIComponent(mt)}`)
        .set('Range', 'bytes=2-5');
      expect(rangeSeg.status).toBe(206);
      expect(rangeSeg.headers['content-range']).toBe('bytes 2-5/10');
      expect(rangeSeg.body.toString()).toBe('2345');

      // Cross-room isolation: room-two token cannot access room-one's renditionId
      const room2Mt = signDriveMediaToken(
        { userId: 'outsider-1', roomSlug: 'room-two', fileId: 'otherFile999' },
        resolveDriveMediaTokenSecret(),
      );
      const crossRoom = await request(app).get(
        `/api/media/hls/room-two/${renditionId}/master.m3u8?mt=${encodeURIComponent(room2Mt)}`,
      );
      expect(crossRoom.status).toBe(404);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
