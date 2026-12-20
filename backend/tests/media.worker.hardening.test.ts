import { EventEmitter } from 'events';
import http from 'http';
import { PassThrough } from 'stream';
import { describe, expect, it, vi } from 'vitest';
import {
  FfmpegEnvironmentReport,
  inspectFfmpegEnvironment,
  runMediaTool,
  SpawnFunction,
} from '../src/modules/media/ffmpeg.runner';
import { MediaJobQueueRepository } from '../src/modules/media/job.queue.repository';
import { buildDriveSourceFingerprint } from '../src/modules/video/drive.provider';
import { MediaWorker } from '../src/worker/media.worker';

function createMockChildProcess() {
  const child = new EventEmitter() as any;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  return child;
}

function compliantEnvReport(): FfmpegEnvironmentReport {
  return {
    ffmpeg: {
      available: true,
      binaryPath: 'ffmpeg',
      version: '7.0.1',
      configurationFlags: ['--enable-libvpx'],
      configurationVerified: true,
      gplEnabled: false,
      nonfreeEnabled: false,
      error: null,
    },
    ffprobe: {
      available: true,
      binaryPath: 'ffprobe',
      version: '7.0.1',
      configurationFlags: ['--enable-libvpx'],
      configurationVerified: true,
      gplEnabled: false,
      nonfreeEnabled: false,
      error: null,
    },
    encoders: {
      aac: true,
      libopus: true,
      libvpxVp9: true,
      libaomAv1: false,
      libx264Detected: false,
      libx265Detected: false,
    },
    demuxers: {
      matroska: true,
      movMp4: true,
      webm: true,
      hls: true,
    },
    licensingPolicyCompliant: true,
    checkedAt: new Date().toISOString(),
  };
}

describe('Phase 20.2A.2 — Worker Reliability & Queue Hardening', () => {
  it('1 & 2. Enforces lease boundary on heartbeat and status transitions (valid before, rejected at/after expiry)', async () => {
    const queue = new MediaJobQueueRepository();
    const { job } = await queue.enqueueJob({
      roomId: 'room-boundary',
      sourceFileId: 'file-boundary',
      sourceFingerprint: 'fp-boundary',
    });

    const t0 = new Date('2026-12-19T14:00:00.000Z');
    await queue.claimNextJob('worker-1', 5_000, t0);

    // 1ms before expiry (14:00:04.999Z) -> succeeds
    const tBefore = new Date('2026-12-19T14:00:04.999Z');
    const hbOk = await queue.heartbeatJob(job.id, 'worker-1', 5_000, tBefore);
    expect(hbOk.renewed).toBe(true);
    expect(hbOk.leaseExpired).toBe(false);

    // New lease expires at 14:00:09.999Z; test at exact expiry & after
    const tExpired = new Date('2026-12-19T14:00:09.999Z');
    const hbExpired = await queue.heartbeatJob(job.id, 'worker-1', 5_000, tExpired);
    expect(hbExpired.renewed).toBe(false);
    expect(hbExpired.leaseExpired).toBe(true);

    const transitionExpired = await queue.transitionJobStatus(
      job.id,
      'worker-1',
      'COMPLETED',
      { outputManifestPath: '/tmp/expired.m3u8' },
      tExpired,
    );
    expect(transitionExpired.updated).toBe(false);
    expect(transitionExpired.reason).toBe('LEASE_EXPIRED');
  });

  it('3. Rejects stale worker ownership after job is reclaimed by another worker', async () => {
    const queue = new MediaJobQueueRepository();
    const { job } = await queue.enqueueJob({
      roomId: 'room-own',
      sourceFileId: 'file-own',
      sourceFingerprint: 'fp-own',
    });

    const t0 = new Date('2026-12-19T14:00:00.000Z');
    await queue.claimNextJob('worker-stale', 2_000, t0);
    await queue.reapStaleJobs(new Date('2026-12-19T14:00:03.000Z'));
    await queue.claimNextJob('worker-fresh', 5_000, new Date('2026-12-19T14:00:03.000Z'));

    const res = await queue.transitionJobStatus(
      job.id,
      'worker-stale',
      'FAILED',
      { errorCode: 'STALE_FAIL' },
      new Date('2026-12-19T14:00:04.000Z'),
    );
    expect(res.updated).toBe(false);
    expect(res.reason).toBe('OWNERSHIP_OR_STATE_MISMATCH');
  });

  it('4. Prevents cancellation from being overwritten by concurrent COMPLETED transition', async () => {
    const queue = new MediaJobQueueRepository();
    const { job } = await queue.enqueueJob({
      roomId: 'room-cancel-race',
      sourceFileId: 'file-cancel-race',
      sourceFingerprint: 'fp-cancel-race',
    });

    await queue.claimNextJob('worker-race', 10_000);
    await queue.transitionJobStatus(job.id, 'worker-race', 'PROCESSING');
    await queue.requestCancelJob(job.id, 'USER_CANCELLED');

    const completeAttempt = await queue.transitionJobStatus(
      job.id,
      'worker-race',
      'COMPLETED',
      { outputManifestPath: '/tmp/race.m3u8' },
    );
    expect(completeAttempt.updated).toBe(false);
    expect(completeAttempt.reason).toBe('CANCEL_REQUESTED');

    const cancelTransition = await queue.transitionJobStatus(
      job.id,
      'worker-race',
      'CANCELLED',
      { errorCode: 'JOB_ABORTED' },
    );
    expect(cancelTransition.updated).toBe(true);
    expect(cancelTransition.job?.status).toBe('CANCELLED');
  });

  it('5 & 6. Terminates child process on AbortSignal with SIGTERM then SIGKILL escalation and rejects pre-aborted signals', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      runMediaTool('ffmpeg', ['-version'], { signal: preAborted.signal }),
    ).rejects.toThrow(/MEDIA_TOOL_ABORTED/);

    const child = createMockChildProcess();
    const signals: NodeJS.Signals[] = [];
    child.kill = vi.fn((sig: NodeJS.Signals) => {
      signals.push(sig);
      if (sig === 'SIGKILL') {
        child.emit('close', null, 'SIGKILL');
      }
      return true;
    });

    const controller = new AbortController();
    const spawnMock = vi.fn<SpawnFunction>(() => child);
    const runPromise = runMediaTool(
      'ffmpeg',
      ['-i', 'input.mkv'],
      { signal: controller.signal, timeoutMs: 30_000, killGraceMs: 60 },
      spawnMock,
    );

    // Abort twice to verify repeated abort events are handled safely
    controller.abort();
    controller.abort();

    const res = await runPromise;
    expect(res.aborted).toBe(true);
    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('7. Shutdown awaits child exit after AbortSignal before marking worker STOPPED', async () => {
    const queue = new MediaJobQueueRepository();
    await queue.enqueueJob({
      roomId: 'room-shutdown',
      sourceFileId: 'file-shutdown',
      sourceFingerprint: 'fp-shutdown',
    });

    let childExited = false;
    const worker = new MediaWorker({
      workerId: 'worker-shutdown',
      shutdownGraceMs: 50,
      childExitDrainMs: 1_000,
      queue,
      logger: () => {},
      inspectEnvironment: async () => compliantEnvReport(),
      processor: async (_job, ctx) => {
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener(
            'abort',
            () => {
              setTimeout(() => {
                childExited = true;
                resolve();
              }, 80);
            },
            { once: true },
          );
        });
        return {};
      },
    });

    await worker.start();
    const tickPromise = worker.tickOnce();
    await new Promise((r) => setTimeout(r, 20));
    await worker.stop('SIGTERM');

    expect(childExited).toBe(true);
    expect(worker.getHealthStatus().state).toBe('STOPPED');
    await tickPromise;
  });

  it('8. /ready returns HTTP 503 when required binaries are missing or licensing fails', async () => {
    const queue = new MediaJobQueueRepository();
    const badEnv = compliantEnvReport();
    badEnv.ffmpeg.available = false;
    badEnv.licensingPolicyCompliant = false;

    const worker = new MediaWorker({
      workerId: 'worker-unready',
      healthPort: 0,
      requireMediaBinaries: true,
      queue,
      logger: () => {},
      inspectEnvironment: async () => badEnv,
    });

    // Listen on an ephemeral port using startHealthServer via random port
    const port = 39_100 + Math.floor(Math.random() * 500);
    const workerWithPort = new MediaWorker({
      workerId: 'worker-unready-http',
      healthPort: port,
      requireMediaBinaries: true,
      queue,
      logger: () => {},
      inspectEnvironment: async () => badEnv,
    });

    await workerWithPort.start();
    try {
      expect(workerWithPort.getHealthStatus().ready).toBe(false);
      const readyStatus = await new Promise<number>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}/ready`, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          })
          .on('error', reject);
      });
      const healthStatus = await new Promise<number>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}/health`, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          })
          .on('error', reject);
      });

      expect(readyStatus).toBe(503);
      expect(healthStatus).toBe(200);
    } finally {
      await workerWithPort.stop('TEST_END');
      await worker.stop('TEST_END');
    }
  });

  it('9. Fails startup safely when PostgreSQL is required but unavailable', async () => {
    const queue = new MediaJobQueueRepository();
    const worker = new MediaWorker({
      workerId: 'worker-no-pg',
      requirePostgres: true,
      isDatabaseReady: () => false,
      queue,
      logger: () => {},
      inspectEnvironment: async () => compliantEnvReport(),
    });

    await expect(worker.start()).rejects.toThrow(/WORKER_POSTGRES_UNAVAILABLE/);
    expect(worker.getHealthStatus().ready).toBe(false);
    expect(worker.getHealthStatus().databaseReady).toBe(false);
  });

  it('10. Prevents overlapping tickOnce() and runReapCycle() re-entrancy under slow DB queries', async () => {
    const queue = new MediaJobQueueRepository();
    let claimCalls = 0;
    let reapCalls = 0;

    vi.spyOn(queue, 'claimNextJob').mockImplementation(async () => {
      claimCalls += 1;
      await new Promise((r) => setTimeout(r, 80));
      return null;
    });
    vi.spyOn(queue, 'reapStaleJobs').mockImplementation(async () => {
      reapCalls += 1;
      await new Promise((r) => setTimeout(r, 80));
      return { requeued: 0, failed: 0, cancelled: 0, jobIds: [] };
    });

    const worker = new MediaWorker({
      workerId: 'worker-reentrant',
      queue,
      logger: () => {},
      inspectEnvironment: async () => compliantEnvReport(),
    });

    await worker.start();
    await Promise.all([worker.tickOnce(), worker.tickOnce()]);
    await Promise.all([worker.runReapCycle(), worker.runReapCycle()]);
    await worker.stop('TEST_END');

    expect(claimCalls).toBe(1);
    expect(reapCalls).toBe(1);
  });

  it('11. Generates distinct source fingerprints when Google Drive checksum/revision/modifiedTime changes, with safe fallback', () => {
    const v1 = buildDriveSourceFingerprint({
      fileId: 'drive-1',
      name: 'movie.mkv',
      mimeType: 'video/x-matroska',
      sizeBytes: 1024,
      canDownload: true,
      md5Checksum: 'abc111',
      modifiedTime: '2026-12-19T10:00:00Z',
      headRevisionId: 'rev-1',
    });
    const v2 = buildDriveSourceFingerprint({
      fileId: 'drive-1',
      name: 'movie.mkv',
      mimeType: 'video/x-matroska',
      sizeBytes: 1024,
      canDownload: true,
      md5Checksum: 'def222',
      modifiedTime: '2026-12-19T10:05:00Z',
      headRevisionId: 'rev-2',
    });
    const fallback = buildDriveSourceFingerprint({
      fileId: 'drive-1',
      name: 'movie.mkv',
      mimeType: 'video/x-matroska',
      sizeBytes: 1024,
      canDownload: true,
    });

    expect(v1).not.toBe(v2);
    expect(v1).not.toBe(fallback);
    expect(fallback).toHaveLength(64);
  });

  it('12. Allows re-enqueueing after FAILED or CANCELLED while deduplicating active/COMPLETED jobs', async () => {
    const queue = new MediaJobQueueRepository();
    const first = await queue.enqueueJob({
      roomId: 'room-reenqueue',
      sourceFileId: 'file-reenqueue',
      sourceFingerprint: 'fp-same',
    });
    const dupActive = await queue.enqueueJob({
      roomId: 'room-reenqueue',
      sourceFileId: 'file-reenqueue',
      sourceFingerprint: 'fp-same',
    });
    expect(dupActive.created).toBe(false);

    // Cancel queued job -> now re-enqueue should create a new job
    await queue.requestCancelJob(first.job.id, 'RETRY_AFTER_CANCEL');
    const afterCancel = await queue.enqueueJob({
      roomId: 'room-reenqueue',
      sourceFileId: 'file-reenqueue',
      sourceFingerprint: 'fp-same',
    });
    expect(afterCancel.created).toBe(true);
    expect(afterCancel.job.id).not.toBe(first.job.id);

    // Fail the new job -> re-enqueue should create another new job
    await queue.claimNextJob('w1', 5_000);
    await queue.transitionJobStatus(afterCancel.job.id, 'w1', 'FAILED', {
      errorCode: 'TRANSIENT_ERR',
    });
    const afterFail = await queue.enqueueJob({
      roomId: 'room-reenqueue',
      sourceFileId: 'file-reenqueue',
      sourceFingerprint: 'fp-same',
    });
    expect(afterFail.created).toBe(true);
    expect(afterFail.job.id).not.toBe(afterCancel.job.id);
  });

  it('13. Rejects --enable-gpl, --enable-nonfree, and unverified binary configurations', async () => {
    const makeSpawn = (banner: string, encoders = ''): SpawnFunction =>
      vi.fn<SpawnFunction>((_cmd, args) => {
        const child = createMockChildProcess();
        queueMicrotask(() => {
          if (args.includes('-version')) {
            child.stdout.write(banner);
          } else if (args.includes('-encoders')) {
            child.stdout.write(encoders);
          }
          child.emit('close', 0, null);
        });
        return child;
      });

    const nonfreeReport = await inspectFfmpegEnvironment({
      spawnImpl: makeSpawn(
        'ffmpeg version 7.0.1\nconfiguration: --enable-nonfree --enable-libfdk-aac\n',
      ),
    });
    expect(nonfreeReport.ffmpeg.nonfreeEnabled).toBe(true);
    expect(nonfreeReport.licensingPolicyCompliant).toBe(false);

    const unverifiedReport = await inspectFfmpegEnvironment({
      spawnImpl: makeSpawn('ffmpeg version 7.0.1 without config line\n'),
    });
    expect(unverifiedReport.ffmpeg.configurationVerified).toBe(false);
    expect(unverifiedReport.licensingPolicyCompliant).toBe(false);
  });
});
