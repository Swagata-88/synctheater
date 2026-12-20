import { EventEmitter } from 'events';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { describe, expect, it, vi } from 'vitest';
import {
  assertNonGplArgs,
  inspectFfmpegEnvironment,
  parseVersionBanner,
  resolveSafeTempPath,
  runMediaTool,
  SpawnFunction,
} from '../src/modules/media/ffmpeg.runner';
import { MediaJobQueueRepository } from '../src/modules/media/job.queue.repository';
import {
  PHASE_20_1_BENCHMARK_FIXTURES,
  runStagingBenchmark,
} from '../src/modules/media/benchmark.runner';
import { MediaWorker } from '../src/worker/media.worker';

function createMockChildProcess() {
  const child = new EventEmitter() as any;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  return child;
}

describe('Phase 20.2A — FFmpeg Environment & Safe Runner', () => {
  it('enforces shell: false and parameterized arguments', async () => {
    const child = createMockChildProcess();
    const spawnMock = vi.fn<SpawnFunction>((_cmd, _args, _opts) => {
      queueMicrotask(() => {
        child.stdout.write('ffmpeg version 7.0.1\n');
        child.emit('close', 0, null);
      });
      return child;
    });

    const result = await runMediaTool('ffmpeg', ['-version'], {}, spawnMock);
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0][2].shell).toBe(false);
  });

  it('blocks GPL-dependent encoders such as libx264', () => {
    expect(() => assertNonGplArgs(['-c:v', 'libx264'])).toThrow(/Blocked GPL-dependent encoder/);
  });

  it('terminates timed-out child processes cleanly with SIGTERM then SIGKILL', async () => {
    const child = createMockChildProcess();
    child.kill = vi.fn((sig: NodeJS.Signals) => {
      if (sig === 'SIGKILL') {
        child.emit('close', null, 'SIGKILL');
      }
      return true;
    });

    const spawnMock = vi.fn<SpawnFunction>(() => child);
    const result = await runMediaTool(
      'ffmpeg',
      ['-i', 'input.mkv'],
      { timeoutMs: 100, killGraceMs: 100 },
      spawnMock,
    );

    expect(result.timedOut).toBe(true);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('rejects path traversal and null bytes in safe temp path resolution', () => {
    const base = path.join(os.tmpdir(), 'synctheater-test');
    expect(() => resolveSafeTempPath(base, '../escape.ts')).toThrow(/escapes base directory/);
    expect(() => resolveSafeTempPath(base, 'bad\0file.ts')).toThrow(/null byte/);
    expect(resolveSafeTempPath(base, 'job1/seg_0001.ts')).toBe(
      path.resolve(base, 'job1/seg_0001.ts'),
    );
  });

  it('reports missing binaries cleanly and parses GPL flags accurately', async () => {
    const missingSpawn = vi.fn<SpawnFunction>(() => {
      const child = createMockChildProcess();
      queueMicrotask(() => {
        const err: any = new Error('spawn ENOENT');
        err.code = 'ENOENT';
        child.emit('error', err);
      });
      return child;
    });

    const missingEnv = await inspectFfmpegEnvironment({ spawnImpl: missingSpawn });
    expect(missingEnv.ffmpeg.available).toBe(false);
    expect(missingEnv.ffprobe.available).toBe(false);
    expect(missingEnv.licensingPolicyCompliant).toBe(false);

    const parsedGpl = parseVersionBanner(
      'ffmpeg version 7.0.2 Copyright\nconfiguration: --enable-gpl --enable-libx264',
    );
    expect(parsedGpl.version).toBe('7.0.2');
    expect(parsedGpl.gplEnabled).toBe(true);
  });
});

describe('Phase 20.2A — Media Job Queue Repository', () => {
  it('supports idempotent enqueue and single-owner concurrent claiming', async () => {
    const queue = new MediaJobQueueRepository();

    const first = await queue.enqueueJob({
      roomId: 'room-1',
      roomSlug: 'drive-test',
      sourceFileId: 'file-abc',
      sourceFingerprint: 'md5-123',
    });
    const duplicate = await queue.enqueueJob({
      roomId: 'room-1',
      roomSlug: 'drive-test',
      sourceFileId: 'file-abc',
      sourceFingerprint: 'md5-123',
    });

    expect(first.created).toBe(true);
    expect(duplicate.created).toBe(false);
    expect(duplicate.job.id).toBe(first.job.id);

    const claimedA = await queue.claimNextJob('worker-a', 5_000);
    const claimedB = await queue.claimNextJob('worker-b', 5_000);

    expect(claimedA?.id).toBe(first.job.id);
    expect(claimedA?.status).toBe('PROBING');
    expect(claimedA?.workerId).toBe('worker-a');
    expect(claimedB).toBeNull();
  });

  it('uses FOR UPDATE SKIP LOCKED in PostgreSQL mode', async () => {
    const queryMock = vi.fn().mockResolvedValue({ rows: [] });
    const queue = new MediaJobQueueRepository(
      () => ({ query: queryMock } as any),
      () => true,
    );

    await queue.claimNextJob('worker-pg', 10_000);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(queryMock.mock.calls[0][0]).toContain('FOR UPDATE SKIP LOCKED');
  });

  it('reaps stale leases, enforces bounded retries, and blocks stale worker completion', async () => {
    const queue = new MediaJobQueueRepository();
    const { job } = await queue.enqueueJob({
      roomId: 'room-2',
      sourceFileId: 'file-xyz',
      sourceFingerprint: 'fp-1',
      maxAttempts: 2,
    });

    const t0 = new Date('2026-12-19T10:00:00.000Z');
    const claimed1 = await queue.claimNextJob('worker-stale', 5_000, t0);
    expect(claimed1?.attemptCount).toBe(1);

    // Lease expires at +6s
    const tExpired1 = new Date('2026-12-19T10:00:06.000Z');
    const reap1 = await queue.reapStaleJobs(tExpired1);
    expect(reap1.requeued).toBe(1);

    // New worker claims attempt 2
    const claimed2 = await queue.claimNextJob('worker-healthy', 5_000, tExpired1);
    expect(claimed2?.attemptCount).toBe(2);
    expect(claimed2?.workerId).toBe('worker-healthy');

    // Stale worker cannot transition or complete the reclaimed job
    const staleComplete = await queue.transitionJobStatus(
      job.id,
      'worker-stale',
      'COMPLETED',
      { outputManifestPath: '/stale/index.m3u8' },
    );
    expect(staleComplete.updated).toBe(false);
    expect(staleComplete.reason).toBe('OWNERSHIP_OR_STATE_MISMATCH');

    // If attempt 2 also expires, bounded retry cap transitions job to FAILED
    const tExpired2 = new Date('2026-12-19T10:00:12.000Z');
    const reap2 = await queue.reapStaleJobs(tExpired2);
    expect(reap2.failed).toBe(1);

    const finalJob = await queue.getJobById(job.id);
    expect(finalJob?.status).toBe('FAILED');
    expect(finalJob?.errorCode).toBe('MAX_ATTEMPTS_EXCEEDED');
  });

  it('supports cancellation for queued and active jobs', async () => {
    const queue = new MediaJobQueueRepository();
    const { job: queuedJob } = await queue.enqueueJob({
      roomId: 'room-cancel',
      sourceFileId: 'file-1',
      sourceFingerprint: 'fp-q',
    });
    const { job: activeJob } = await queue.enqueueJob({
      roomId: 'room-cancel',
      sourceFileId: 'file-2',
      sourceFingerprint: 'fp-a',
    });

    await queue.claimNextJob('worker-1', 10_000); // claims queuedJob (oldest)
    const cancelledCount = await queue.cancelJobsForRoomOrFile({ roomId: 'room-cancel' });
    expect(cancelledCount).toBe(2);

    const hb = await queue.heartbeatJob(queuedJob.id, 'worker-1', 10_000);
    expect(hb.cancelRequested).toBe(true);
    expect(hb.renewed).toBe(false);

    const reloadedActive = await queue.getJobById(activeJob.id);
    expect(reloadedActive?.status).toBe('CANCELLED');
  });
});

describe('Phase 20.2A — MediaWorker & Staging Benchmark Runner', () => {
  it('runs worker lifecycle, processes a job, and shuts down gracefully', async () => {
    const queue = new MediaJobQueueRepository();
    const { job } = await queue.enqueueJob({
      roomId: 'room-w',
      roomSlug: 'worker-room',
      sourceFileId: 'file-w',
      sourceFingerprint: 'fp-w',
    });

    const logs: Record<string, unknown>[] = [];
    const worker = new MediaWorker({
      workerId: 'test-worker-1',
      pollIntervalMs: 500,
      heartbeatIntervalMs: 500,
      requireMediaBinaries: false,
      queue,
      logger: (entry) => logs.push(entry),
      inspectEnvironment: async () => ({
        ffmpeg: {
          available: false,
          binaryPath: 'ffmpeg',
          version: null,
          configurationFlags: [],
          gplEnabled: false,
          error: 'not installed',
        },
        ffprobe: {
          available: false,
          binaryPath: 'ffprobe',
          version: null,
          configurationFlags: [],
          gplEnabled: false,
          error: 'not installed',
        },
        encoders: {
          aac: false,
          libopus: false,
          libvpxVp9: false,
          libaomAv1: false,
          libx264Detected: false,
        },
        demuxers: {
          matroska: false,
          movMp4: false,
          webm: false,
          hls: false,
        },
        licensingPolicyCompliant: true,
        checkedAt: new Date().toISOString(),
      }),
      processor: async () => ({
        outputManifestPath: '/tmp/out/index.m3u8',
        probeMetadata: { durationSec: 120 },
      }),
    });

    await worker.start();
    expect(worker.getHealthStatus().state).toBe('READY');
    expect(worker.getHealthStatus().ready).toBe(true);

    const processed = await worker.tickOnce();
    expect(processed).toBe(true);

    const completedJob = await queue.getJobById(job.id);
    expect(completedJob?.status).toBe('COMPLETED');
    expect(completedJob?.outputManifestPath).toBe('/tmp/out/index.m3u8');

    await worker.stop('SIGTERM');
    expect(worker.getHealthStatus().state).toBe('STOPPED');
    expect(worker.getHealthStatus().ready).toBe(false);
    expect(logs.some((l) => l.event === 'worker.job_completed')).toBe(true);
  });

  it('reports all 6 Phase 20.1 fixtures as PENDING_FFMPEG when FFmpeg is absent', async () => {
    const report = await runStagingBenchmark({
      inspectEnvironment: async () => ({
        ffmpeg: {
          available: false,
          binaryPath: 'ffmpeg',
          version: null,
          configurationFlags: [],
          gplEnabled: false,
          error: 'Binary not found: ffmpeg',
        },
        ffprobe: {
          available: false,
          binaryPath: 'ffprobe',
          version: null,
          configurationFlags: [],
          gplEnabled: false,
          error: 'Binary not found: ffprobe',
        },
        encoders: {
          aac: false,
          libopus: false,
          libvpxVp9: false,
          libaomAv1: false,
          libx264Detected: false,
        },
        demuxers: {
          matroska: false,
          movMp4: false,
          webm: false,
          hls: false,
        },
        licensingPolicyCompliant: true,
        checkedAt: new Date().toISOString(),
      }),
    });

    expect(report.results).toHaveLength(PHASE_20_1_BENCHMARK_FIXTURES.length);
    expect(report.results.every((r) => r.status === 'PENDING_FFMPEG')).toBe(true);
    expect(report.concurrencyFailureRate).toBeNull();
  });
});
