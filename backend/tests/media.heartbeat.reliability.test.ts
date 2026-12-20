import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/database';
import { MediaCompatibilityResolver } from '../src/modules/media/compatibility.resolver';
import {
  createHlsRenditionProcessor,
  validateHlsRenditionOutputAsync,
} from '../src/modules/media/hls.rendition.processor';
import {
  MediaJobQueueRepository,
  MediaRenditionJob,
} from '../src/modules/media/job.queue.repository';
import { LocalVolumeRenditionStorage } from '../src/modules/media/rendition.storage';
import { isTransientDatabaseError, MediaWorker } from '../src/worker/media.worker';

function makeJob(overrides: Partial<MediaRenditionJob> = {}): MediaRenditionJob {
  const now = new Date();
  return {
    id: 'mjob_phase20_2h_test',
    roomId: 'room_1',
    roomSlug: 'test-room',
    provider: 'GOOGLE_DRIVE',
    sourceFileId: 'drive_file_123456',
    sourceFingerprint: 'fp_1',
    profile: 'hls_fmp4_aac_v1',
    idempotencyKey: 'idem_1',
    status: 'CLAIMED',
    attemptCount: 1,
    maxAttempts: 3,
    workerId: 'worker-a',
    leaseExpiresAt: new Date(now.getTime() + 30_000),
    heartbeatAt: now,
    cancelRequested: false,
    outputManifestPath: null,
    probeMetadata: null,
    metrics: null,
    errorCode: null,
    errorMessage: null,
    createdAt: now,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    ...overrides,
  };
}

describe('Phase 20.2H — PostgreSQL Pool, Heartbeat Reliability & HLS Pre-Publication Recovery', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('configures bounded PostgreSQL pool with TCP keepalive', () => {
    const cfg = db.buildPoolConfig();
    expect(cfg.keepAlive).toBe(true);
    expect(cfg.keepAliveInitialDelayMillis).toBeGreaterThanOrEqual(1000);
    expect(cfg.max).toBeGreaterThanOrEqual(1);
    expect(cfg.max).toBeLessThanOrEqual(50);
    expect(cfg.idleTimeoutMillis).toBeGreaterThanOrEqual(1000);
    expect(cfg.connectionTimeoutMillis).toBeGreaterThanOrEqual(500);
  });

  it('classifies transient PostgreSQL connection errors accurately', () => {
    expect(isTransientDatabaseError(new Error('Connection terminated due to connection timeout'))).toBe(true);
    expect(isTransientDatabaseError({ code: 'ECONNRESET', message: 'read ECONNRESET' })).toBe(true);
    expect(isTransientDatabaseError({ code: '57P01', message: 'terminating connection' })).toBe(true);
    expect(isTransientDatabaseError(new Error('HLS_VALIDATION_FAILED'))).toBe(false);
  });

  it('retries transient heartbeat failure and completes HLS publication without reprocessing', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'synctheater-20-2h-'));
    tempDirs.push(tempRoot);
    const storage = new LocalVolumeRenditionStorage(tempRoot);

    const job = makeJob();
    let heartbeatCalls = 0;
    let completeCalls = 0;

    const fakeQueue = {
      claimNextJob: vi.fn().mockResolvedValueOnce(job).mockResolvedValue(null),
      reapStaleJobs: vi.fn().mockResolvedValue({ requeued: 0, failed: 0, cancelled: 0 }),
      transitionJobStatus: vi.fn().mockImplementation(async (_id, _wid, status) => {
        if (status === 'COMPLETED') {
          completeCalls += 1;
        }
        return { updated: true, job: { ...job, status } };
      }),
      heartbeatJob: vi.fn().mockImplementation(async () => {
        heartbeatCalls += 1;
        // Simulate 2 transient DB connection timeouts before recovering
        if (heartbeatCalls <= 2) {
          throw new Error('Connection terminated due to connection timeout');
        }
        return { renewed: true, cancelRequested: false, leaseExpired: false, job };
      }),
    } as unknown as MediaJobQueueRepository;

    const fakeProbeService = {
      probeGoogleDriveFile: vi.fn().mockResolvedValue({
        metadata: {
          container: { formatName: 'matroska,webm', sizeBytes: 1024, durationSec: 120 },
          videoStreams: [{ index: 0, codecName: 'h264', isDefault: true }],
          audioStreams: [{ index: 1, codecName: 'eac3', channels: 6, language: 'hin', isDefault: true }],
          subtitleStreams: [],
        },
        driveMetadata: { id: 'drive_file_123456', sizeBytes: 1024, mimeType: 'video/x-matroska', canDownload: true },
        bytesTransferred: 1024,
      }),
    } as any;

    const fakeDriveProvider = {
      isConfigured: () => true,
      getMetadata: vi.fn(),
      openMediaStream: vi.fn(),
    } as any;

    let ffmpegExecutions = 0;
    const fakeSpawn = ((_cmd: string, args: string[]) => {
      ffmpegExecutions += 1;
      const outPlaylist = args[args.length - 1];
      const outDir = path.dirname(outPlaylist);
      fs.writeFileSync(
        path.join(outDir, 'master.m3u8'),
        '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nstream_0.m3u8\n',
      );
      fs.writeFileSync(
        path.join(outDir, 'stream_0.m3u8'),
        '#EXTM3U\n#EXT-X-MAP:URI="init_0.mp4"\n#EXTINF:4.0,\nstream_0_seg_0000.m4s\n#EXT-X-ENDLIST\n',
      );
      fs.writeFileSync(path.join(outDir, 'init_0.mp4'), Buffer.from('init'));
      fs.writeFileSync(path.join(outDir, 'stream_0_seg_0000.m4s'), Buffer.from('seg'));

      const EventEmitter = require('events');
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = vi.fn();
      setImmediate(() => proc.emit('close', 0, null));
      return proc;
    }) as any;

    const processor = createHlsRenditionProcessor({
      storage,
      driveProvider: fakeDriveProvider,
      probeService: fakeProbeService,
      resolver: new MediaCompatibilityResolver(),
      resolveHostUserId: async () => 'host_1',
      spawnImpl: fakeSpawn,
    });

    const worker = new MediaWorker({
      workerId: 'worker-a',
      queue: fakeQueue,
      processor,
      requireMediaBinaries: false,
      heartbeatIntervalMs: 60_000,
      heartbeatRetryAttempts: 3,
      heartbeatRetryBaseDelayMs: 10,
      inspectEnvironment: async () => ({
        ffmpeg: { available: true, version: '7.1.1', path: 'ffmpeg', buildConfig: '' },
        ffprobe: { available: true, version: '7.1.1', path: 'ffprobe', buildConfig: '' },
        licensingPolicyCompliant: true,
      }),
      logger: () => {},
    });

    await worker.start();
    await worker.tickOnce();
    await worker.stop();

    expect(ffmpegExecutions).toBe(1);
    expect(heartbeatCalls).toBe(4);
    expect(completeCalls).toBe(1);
    expect(worker.getHealthStatus().processedJobs).toBe(1);
    expect(worker.getHealthStatus().failedJobs).toBe(0);
  });

  it('refuses publication and cleans up temporary files on permanent DB outage', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'synctheater-20-2h-outage-'));
    tempDirs.push(tempRoot);
    const storage = new LocalVolumeRenditionStorage(tempRoot);

    const job = makeJob({ id: 'mjob_outage' });
    const fakeQueue = {
      claimNextJob: vi.fn().mockResolvedValueOnce(job).mockResolvedValue(null),
      reapStaleJobs: vi.fn().mockResolvedValue({ requeued: 0, failed: 0, cancelled: 0 }),
      transitionJobStatus: vi.fn().mockResolvedValue({ updated: true, job }),
      heartbeatJob: vi.fn().mockRejectedValue(new Error('Connection terminated due to connection timeout')),
    } as unknown as MediaJobQueueRepository;

    const worker = new MediaWorker({
      workerId: 'worker-a',
      queue: fakeQueue,
      requireMediaBinaries: false,
      heartbeatIntervalMs: 60_000,
      heartbeatRetryAttempts: 2,
      heartbeatRetryBaseDelayMs: 10,
      inspectEnvironment: async () => ({
        ffmpeg: { available: true, version: '7.1.1', path: 'ffmpeg', buildConfig: '' },
        ffprobe: { available: true, version: '7.1.1', path: 'ffprobe', buildConfig: '' },
        licensingPolicyCompliant: true,
      }),
      processor: async (j, ctx) => {
        const rid = storage.createRenditionId();
        const dir = storage.ensureRenditionDir(j.roomId!, rid);
        fs.writeFileSync(path.join(dir, 'master.m3u8'), '#EXTM3U\n');
        try {
          const ok = await ctx.heartbeat();
          if (!ok) throw new Error('HLS_LEASE_LOST_BEFORE_PUBLISH');
          storage.writeMetadata({
            renditionId: rid,
            roomId: j.roomId!,
            sourceFileId: j.sourceFileId,
            sourceFingerprint: j.sourceFingerprint,
            tier: 'TIER_3_AUDIO_TRANSCODE',
            profile: j.profile,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          });
          return { metrics: { renditionId: rid } };
        } catch (err) {
          storage.deleteRendition(j.roomId!, rid);
          throw err;
        }
      },
      logger: () => {},
    });

    await worker.start();
    await worker.tickOnce();
    await worker.stop();

    expect(worker.getHealthStatus().processedJobs).toBe(0);
    expect(worker.getHealthStatus().failedJobs).toBe(1);
    const roomDir = path.join(tempRoot, 'room_1');
    const remaining = fs.existsSync(roomDir) ? fs.readdirSync(roomDir) : [];
    expect(remaining).toHaveLength(0);
  });

  it('aborts immediately without retrying when lease actually expires or job is cancelled', async () => {
    const job = makeJob({ id: 'mjob_expired' });
    const fakeQueue = {
      claimNextJob: vi.fn().mockResolvedValueOnce(job).mockResolvedValue(null),
      reapStaleJobs: vi.fn().mockResolvedValue({ requeued: 0, failed: 0, cancelled: 0 }),
      transitionJobStatus: vi.fn().mockResolvedValue({ updated: true, job }),
      heartbeatJob: vi.fn().mockResolvedValue({
        renewed: false,
        cancelRequested: false,
        leaseExpired: true,
        job,
      }),
    } as unknown as MediaJobQueueRepository;

    const worker = new MediaWorker({
      workerId: 'worker-a',
      queue: fakeQueue,
      requireMediaBinaries: false,
      heartbeatIntervalMs: 60_000,
      heartbeatRetryAttempts: 3,
      heartbeatRetryBaseDelayMs: 10,
      inspectEnvironment: async () => ({
        ffmpeg: { available: true, version: '7.1.1', path: 'ffmpeg', buildConfig: '' },
        ffprobe: { available: true, version: '7.1.1', path: 'ffprobe', buildConfig: '' },
        licensingPolicyCompliant: true,
      }),
      processor: async (_j, ctx) => {
        const ok = await ctx.heartbeat();
        expect(ok).toBe(false);
        expect(ctx.signal.aborted).toBe(true);
        return {};
      },
      logger: () => {},
    });

    await worker.start();
    await worker.tickOnce();
    await worker.stop();

    expect(fakeQueue.heartbeatJob).toHaveBeenCalledTimes(1);
    expect(worker.getHealthStatus().processedJobs).toBe(0);
  });

  it('validates HLS playlists and segments asynchronously with bounded concurrency', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synctheater-hls-async-'));
    tempDirs.push(tempDir);

    fs.writeFileSync(
      path.join(tempDir, 'master.m3u8'),
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nstream_0.m3u8\n',
    );
    fs.writeFileSync(
      path.join(tempDir, 'stream_0.m3u8'),
      '#EXTM3U\n#EXT-X-MAP:URI="init_0.mp4"\n#EXTINF:4.0,\nseg_0.m4s\n#EXTINF:4.0,\nseg_1.m4s\n#EXT-X-ENDLIST\n',
    );
    fs.writeFileSync(path.join(tempDir, 'init_0.mp4'), Buffer.from('init'));
    fs.writeFileSync(path.join(tempDir, 'seg_0.m4s'), Buffer.from('seg0'));
    fs.writeFileSync(path.join(tempDir, 'seg_1.m4s'), Buffer.from('seg1'));

    const ok = await validateHlsRenditionOutputAsync(tempDir, 'master.m3u8', 2);
    expect(ok.valid).toBe(true);
    expect(ok.segmentCount).toBe(3);

    fs.unlinkSync(path.join(tempDir, 'seg_1.m4s'));
    const broken = await validateHlsRenditionOutputAsync(tempDir, 'master.m3u8', 2);
    expect(broken.valid).toBe(false);
    expect(broken.errors[0]).toContain('seg_1.m4s');
  });
});
