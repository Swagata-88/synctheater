import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { describe, expect, it, vi } from 'vitest';
import {
  createIsolatedJobTempDir,
  runMediaTool,
  SpawnFunction,
} from '../src/modules/media/ffmpeg.runner';
import { MediaJobQueueRepository } from '../src/modules/media/job.queue.repository';
import { MediaWorker } from '../src/worker/media.worker';

function createMockChildProcess() {
  const child = new EventEmitter() as any;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  return child;
}

describe('Phase 20.2A.1 — Failure Scenario Reliability Audit Tests', () => {
  it('1. Worker crash during active processing: stale job is reaped and retried up to maxAttempts', async () => {
    const queue = new MediaJobQueueRepository();
    const { job } = await queue.enqueueJob({
      roomId: 'room-crash',
      sourceFileId: 'file-crash',
      sourceFingerprint: 'fp-crash',
      maxAttempts: 2,
    });

    const t0 = new Date('2026-12-19T12:00:00.000Z');
    const claimed = await queue.claimNextJob('crashed-worker', 5_000, t0);
    expect(claimed?.status).toBe('PROBING');

    await queue.transitionJobStatus(job.id, 'crashed-worker', 'PROCESSING', {}, t0);

    // Simulate worker process crash: no more heartbeats; lease expires at +6s
    const tAfterCrash = new Date('2026-12-19T12:00:06.000Z');
    const reaped = await queue.reapStaleJobs(tAfterCrash);
    expect(reaped.requeued).toBe(1);
    expect(reaped.jobIds).toContain(job.id);

    const reclaimed = await queue.claimNextJob('recovery-worker', 5_000, tAfterCrash);
    expect(reclaimed?.id).toBe(job.id);
    expect(reclaimed?.attemptCount).toBe(2);
    expect(reclaimed?.workerId).toBe('recovery-worker');
  });

  it('2. Database connection loss during heartbeat: worker logs heartbeat error without crashing', async () => {
    const queue = new MediaJobQueueRepository();
    await queue.enqueueJob({
      roomId: 'room-db-loss',
      sourceFileId: 'file-db-loss',
      sourceFingerprint: 'fp-db-loss',
    });

    const hbSpy = vi.spyOn(queue, 'heartbeatJob').mockRejectedValueOnce(
      new Error('Connection terminated unexpectedly'),
    );
    const logs: Record<string, unknown>[] = [];

    const worker = new MediaWorker({
      workerId: 'worker-db-loss',
      heartbeatIntervalMs: 50,
      leaseDurationMs: 2_000,
      requireMediaBinaries: false,
      queue,
      logger: (entry) => logs.push(entry),
      inspectEnvironment: async () => ({
        ffmpeg: { available: false, binaryPath: 'ffmpeg', version: null, configurationFlags: [], gplEnabled: false, error: 'missing' },
        ffprobe: { available: false, binaryPath: 'ffprobe', version: null, configurationFlags: [], gplEnabled: false, error: 'missing' },
        encoders: { aac: false, libopus: false, libvpxVp9: false, libaomAv1: false, libx264Detected: false },
        demuxers: { matroska: false, movMp4: false, webm: false, hls: false },
        licensingPolicyCompliant: true,
        checkedAt: new Date().toISOString(),
      }),
      processor: async (_job, ctx) => {
        await new Promise((r) => setTimeout(r, 90));
        expect(ctx.signal.aborted).toBe(false);
        return { probeMetadata: { ok: true } };
      },
    });

    await worker.start();
    const ran = await worker.tickOnce();
    await worker.stop('TEST_END');

    expect(ran).toBe(true);
    expect(hbSpy).toHaveBeenCalled();
    expect(logs.some((l) => l.event === 'worker.heartbeat_error')).toBe(true);
  });

  it('3. Lease expiry audit check: heartbeatJob rejects renewal once lease_expires_at has passed', async () => {
    const queue = new MediaJobQueueRepository();
    const { job } = await queue.enqueueJob({
      roomId: 'room-lease-exp',
      sourceFileId: 'file-lease-exp',
      sourceFingerprint: 'fp-lease-exp',
    });

    const t0 = new Date('2026-12-19T12:00:00.000Z');
    await queue.claimNextJob('worker-slow', 5_000, t0);

    // Lease expired at 12:00:05Z; at 12:00:10Z heartbeat must be rejected
    const tExpired = new Date('2026-12-19T12:00:10.000Z');
    const hb = await queue.heartbeatJob(job.id, 'worker-slow', 5_000, tExpired);
    expect(hb.renewed).toBe(false);
    expect(hb.leaseExpired).toBe(true);
  });

  it('4. Cancellation during active processing: heartbeat signals AbortController', async () => {
    const queue = new MediaJobQueueRepository();
    const { job } = await queue.enqueueJob({
      roomId: 'room-cancel-active',
      sourceFileId: 'file-cancel-active',
      sourceFingerprint: 'fp-cancel-active',
    });

    let signalAborted = false;
    const worker = new MediaWorker({
      workerId: 'worker-cancel',
      heartbeatIntervalMs: 50,
      leaseDurationMs: 5_000,
      requireMediaBinaries: false,
      queue,
      logger: () => {},
      inspectEnvironment: async () => ({
        ffmpeg: { available: false, binaryPath: 'ffmpeg', version: null, configurationFlags: [], gplEnabled: false, error: 'missing' },
        ffprobe: { available: false, binaryPath: 'ffprobe', version: null, configurationFlags: [], gplEnabled: false, error: 'missing' },
        encoders: { aac: false, libopus: false, libvpxVp9: false, libaomAv1: false, libx264Detected: false },
        demuxers: { matroska: false, movMp4: false, webm: false, hls: false },
        licensingPolicyCompliant: true,
        checkedAt: new Date().toISOString(),
      }),
      processor: async (_j, ctx) => {
        await queue.requestCancelJob(job.id, 'USER_CHANGED_VIDEO');
        await new Promise((r) => setTimeout(r, 90));
        signalAborted = ctx.signal.aborted;
        return {};
      },
    });

    await worker.start();
    await worker.tickOnce();
    await worker.stop('TEST_END');

    expect(signalAborted).toBe(true);
    const finalJob = await queue.getJobById(job.id);
    expect(finalJob?.status).toBe('CANCELLED');
  });

  it('5. Simultaneous cancellation and completion: COMPLETED is rejected when cancel_requested = TRUE', async () => {
    const queue = new MediaJobQueueRepository();
    const { job } = await queue.enqueueJob({
      roomId: 'room-race',
      sourceFileId: 'file-race',
      sourceFingerprint: 'fp-race',
    });

    await queue.claimNextJob('worker-race', 10_000);
    await queue.transitionJobStatus(job.id, 'worker-race', 'PROCESSING');

    // Caller requests cancel while job is PROCESSING
    await queue.requestCancelJob(job.id, 'ROOM_CLOSED');

    // Hardened: transitionJobStatus rejects COMPLETED when cancel_requested = TRUE
    const res = await queue.transitionJobStatus(job.id, 'worker-race', 'COMPLETED', {
      outputManifestPath: '/tmp/race/index.m3u8',
    });
    expect(res.updated).toBe(false);
    expect(res.reason).toBe('CANCEL_REQUESTED');
    expect(res.job?.cancelRequested).toBe(true);
    expect(res.job?.status).toBe('PROCESSING');
  });

  it('6. Stale worker attempting to complete a reclaimed job is rejected', async () => {
    const queue = new MediaJobQueueRepository();
    const { job } = await queue.enqueueJob({
      roomId: 'room-stale-complete',
      sourceFileId: 'file-stale-complete',
      sourceFingerprint: 'fp-stale-complete',
    });

    const t0 = new Date('2026-12-19T12:00:00.000Z');
    await queue.claimNextJob('worker-old', 2_000, t0);
    await queue.reapStaleJobs(new Date('2026-12-19T12:00:05.000Z'));
    await queue.claimNextJob('worker-new', 5_000, new Date('2026-12-19T12:00:06.000Z'));

    const staleAttempt = await queue.transitionJobStatus(
      job.id,
      'worker-old',
      'COMPLETED',
      { outputManifestPath: '/stale/out.m3u8' },
    );
    expect(staleAttempt.updated).toBe(false);
    expect(staleAttempt.reason).toBe('OWNERSHIP_OR_STATE_MISMATCH');
  });

  it('7. FFmpeg timeout and forced termination escalates SIGTERM to SIGKILL', async () => {
    const child = createMockChildProcess();
    const signals: NodeJS.Signals[] = [];
    child.kill = vi.fn((sig: NodeJS.Signals) => {
      signals.push(sig);
      if (sig === 'SIGKILL') {
        child.emit('close', null, 'SIGKILL');
      }
      return true;
    });

    const spawnMock = vi.fn<SpawnFunction>(() => child);
    const res = await runMediaTool(
      'ffmpeg',
      ['-i', 'hang.mkv', '-f', 'null', '-'],
      { timeoutMs: 100, killGraceMs: 100 },
      spawnMock,
    );

    expect(res.timedOut).toBe(true);
    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('8. Child process spawning failure rejects cleanly with error', async () => {
    const spawnMock = vi.fn<SpawnFunction>(() => {
      const child = createMockChildProcess();
      queueMicrotask(() => {
        const err: any = new Error('spawn EACCES');
        err.code = 'EACCES';
        child.emit('error', err);
      });
      return child;
    });

    await expect(
      runMediaTool('ffmpeg', ['-version'], {}, spawnMock),
    ).rejects.toThrow(/EACCES/);
  });

  it('9. Isolated job temp directory creation isolates by jobId', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synctheater-audit-'));
    try {
      const dir = createIsolatedJobTempDir('mjob_123/../../escape', root);
      expect(dir.startsWith(path.resolve(root))).toBe(true);
      expect(fs.existsSync(dir)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('10. Duplicate job enqueue with changed source fingerprint creates a distinct job', async () => {
    const queue = new MediaJobQueueRepository();
    const first = await queue.enqueueJob({
      roomId: 'room-fp',
      sourceFileId: 'drive-file-1',
      sourceFingerprint: 'rev-1:md5-aaa',
    });
    const second = await queue.enqueueJob({
      roomId: 'room-fp',
      sourceFileId: 'drive-file-1',
      sourceFingerprint: 'rev-2:md5-bbb',
    });

    expect(first.created).toBe(true);
    expect(second.created).toBe(true);
    expect(second.job.id).not.toBe(first.job.id);
    expect(second.job.idempotencyKey).not.toBe(first.job.idempotencyKey);
  });
});
