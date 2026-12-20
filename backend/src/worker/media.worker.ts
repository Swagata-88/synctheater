import crypto from 'crypto';
import http from 'http';
import os from 'os';
import {
  FfmpegEnvironmentReport,
  inspectFfmpegEnvironment,
} from '../modules/media/ffmpeg.runner';
import {
  MediaJobQueueRepository,
  MediaRenditionJob,
} from '../modules/media/job.queue.repository';

export type WorkerLifecycleState =
  | 'STARTING'
  | 'READY'
  | 'BUSY'
  | 'DRAINING'
  | 'STOPPED';

export interface MediaWorkerHealthStatus {
  workerId: string;
  state: WorkerLifecycleState;
  ready: boolean;
  databaseReady: boolean;
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  licensingPolicyCompliant: boolean;
  activeJobId: string | null;
  uptimeMs: number;
  processedJobs: number;
  failedJobs: number;
  lastError: string | null;
}

export interface MediaWorkerJobContext {
  workerId: string;
  signal: AbortSignal;
  heartbeat: () => Promise<boolean>;
}

export type MediaWorkerJobProcessor = (
  job: MediaRenditionJob,
  context: MediaWorkerJobContext,
) => Promise<{
  outputManifestPath?: string | null;
  probeMetadata?: Record<string, unknown> | null;
  metrics?: Record<string, unknown> | null;
}>;

export interface MediaWorkerOptions {
  workerId?: string;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  leaseDurationMs?: number;
  staleReapIntervalMs?: number;
  shutdownGraceMs?: number;
  childExitDrainMs?: number;
  heartbeatRetryAttempts?: number;
  heartbeatRetryBaseDelayMs?: number;
  healthPort?: number;
  healthHost?: string;
  requireMediaBinaries?: boolean;
  requirePostgres?: boolean;
  failFastOnInvalidEnvironment?: boolean;
  isDatabaseReady?: () => boolean;
  queue: MediaJobQueueRepository;
  processor?: MediaWorkerJobProcessor;
  inspectEnvironment?: () => Promise<FfmpegEnvironmentReport>;
  logger?: (entry: Record<string, unknown>) => void;
}

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_LEASE_DURATION_MS = 30_000;
const DEFAULT_STALE_REAP_INTERVAL_MS = 15_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 10_000;
const DEFAULT_CHILD_EXIT_DRAIN_MS = 5_000;
const DEFAULT_HEARTBEAT_RETRY_ATTEMPTS = 3;
const DEFAULT_HEARTBEAT_RETRY_BASE_DELAY_MS = 250;

const TRANSIENT_PG_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '08000', // connection_exception
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
]);

export function isTransientDatabaseError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const anyErr = err as { code?: unknown; message?: unknown; cause?: { code?: unknown } };
  const code = String(anyErr.code ?? anyErr.cause?.code ?? '').toUpperCase();
  if (code && TRANSIENT_PG_ERROR_CODES.has(code)) {
    return true;
  }
  const msg = String(anyErr.message ?? '');
  return /connection terminated|connection timeout|timeout expired|connection reset|client has encountered a connection error|server closed the connection unexpectedly|socket hang up/i.test(
    msg,
  );
}

async function waitWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return !signal?.aborted;
  if (signal?.aborted) return false;
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function buildDefaultWorkerId(): string {
  const host = os.hostname().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'host';
  const suffix = crypto.randomBytes(3).toString('hex');
  return `mce-worker-${host}-${process.pid}-${suffix}`;
}

export class MediaWorker {
  public readonly workerId: string;
  private readonly pollIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly leaseDurationMs: number;
  private readonly staleReapIntervalMs: number;
  private readonly shutdownGraceMs: number;
  private readonly childExitDrainMs: number;
  private readonly heartbeatRetryAttempts: number;
  private readonly heartbeatRetryBaseDelayMs: number;
  private readonly healthPort?: number;
  private readonly healthHost?: string;
  private readonly requireMediaBinaries: boolean;
  private readonly requirePostgres: boolean;
  private readonly failFastOnInvalidEnvironment: boolean;
  private readonly isDatabaseReady: () => boolean;
  private readonly queue: MediaJobQueueRepository;
  private readonly processor: MediaWorkerJobProcessor;
  private readonly inspectEnv: () => Promise<FfmpegEnvironmentReport>;
  private readonly logFn: (entry: Record<string, unknown>) => void;

  private state: WorkerLifecycleState = 'STARTING';
  private startedAtMs: number | null = null;
  private activeJobId: string | null = null;
  private activeAbortController: AbortController | null = null;
  private activeJobPromise: Promise<void> | null = null;
  private isTicking = false;
  private isReaping = false;
  private envReport: FfmpegEnvironmentReport | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private reapTimer: NodeJS.Timeout | null = null;
  private healthServer: http.Server | null = null;
  private processedJobs = 0;
  private failedJobs = 0;
  private lastError: string | null = null;
  private stoppingPromise: Promise<void> | null = null;

  constructor(options: MediaWorkerOptions) {
    this.workerId = options.workerId?.trim() || buildDefaultWorkerId();
    this.pollIntervalMs = Math.max(50, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.heartbeatIntervalMs = Math.max(
      50,
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
    );
    this.leaseDurationMs = Math.max(
      500,
      options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS,
    );
    this.staleReapIntervalMs = Math.max(
      100,
      options.staleReapIntervalMs ?? DEFAULT_STALE_REAP_INTERVAL_MS,
    );
    this.shutdownGraceMs = Math.max(
      100,
      options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS,
    );
    this.childExitDrainMs = Math.max(
      100,
      options.childExitDrainMs ?? DEFAULT_CHILD_EXIT_DRAIN_MS,
    );
    this.heartbeatRetryAttempts = Math.max(
      0,
      options.heartbeatRetryAttempts ?? DEFAULT_HEARTBEAT_RETRY_ATTEMPTS,
    );
    this.heartbeatRetryBaseDelayMs = Math.max(
      10,
      options.heartbeatRetryBaseDelayMs ?? DEFAULT_HEARTBEAT_RETRY_BASE_DELAY_MS,
    );
    this.healthPort = options.healthPort;
    this.healthHost = options.healthHost?.trim() || undefined;
    this.requireMediaBinaries = options.requireMediaBinaries ?? true;
    this.requirePostgres = options.requirePostgres ?? false;
    this.failFastOnInvalidEnvironment = options.failFastOnInvalidEnvironment ?? false;
    this.isDatabaseReady = options.isDatabaseReady ?? (() => true);
    this.queue = options.queue;
    this.inspectEnv = options.inspectEnvironment ?? (() => inspectFfmpegEnvironment());
    this.logFn =
      options.logger ??
      ((entry) => {
        console.log(JSON.stringify(entry));
      });
    this.processor =
      options.processor ??
      (async () => ({
        probeMetadata: { skeletonOnly: true },
        metrics: { status: 'SKELETON_NOOP' },
      }));
  }

  private log(level: 'info' | 'warn' | 'error', event: string, details: Record<string, unknown> = {}): void {
    this.logFn({
      ts: new Date().toISOString(),
      level,
      component: 'media-worker',
      workerId: this.workerId,
      event,
      ...details,
    });
  }

  public getHealthStatus(): MediaWorkerHealthStatus {
    const databaseReady = this.requirePostgres ? this.isDatabaseReady() : true;
    const ffmpegAvailable = this.envReport?.ffmpeg.available ?? false;
    const ffprobeAvailable = this.envReport?.ffprobe.available ?? false;
    const licensingPolicyCompliant = this.envReport?.licensingPolicyCompliant ?? false;
    const binariesReady = this.requireMediaBinaries
      ? ffmpegAvailable && ffprobeAvailable
      : true;

    const ready =
      (this.state === 'READY' || this.state === 'BUSY') &&
      databaseReady &&
      binariesReady &&
      licensingPolicyCompliant;

    return {
      workerId: this.workerId,
      state: this.state,
      ready,
      databaseReady,
      ffmpegAvailable,
      ffprobeAvailable,
      licensingPolicyCompliant,
      activeJobId: this.activeJobId,
      uptimeMs: this.startedAtMs !== null ? Date.now() - this.startedAtMs : 0,
      processedJobs: this.processedJobs,
      failedJobs: this.failedJobs,
      lastError: this.lastError,
    };
  }

  public async start(): Promise<void> {
    if (this.state !== 'STARTING' && this.state !== 'STOPPED') {
      return;
    }
    this.state = 'STARTING';
    this.startedAtMs = Date.now();
    this.stoppingPromise = null;

    if (this.requirePostgres && !this.isDatabaseReady()) {
      this.lastError = 'WORKER_POSTGRES_UNAVAILABLE';
      this.state = 'STOPPED';
      throw new Error('WORKER_POSTGRES_UNAVAILABLE');
    }

    this.envReport = await this.inspectEnv();
    this.log('info', 'worker.environment_inspected', {
      ffmpegAvailable: this.envReport.ffmpeg.available,
      ffmpegVersion: this.envReport.ffmpeg.version,
      ffprobeAvailable: this.envReport.ffprobe.available,
      ffprobeVersion: this.envReport.ffprobe.version,
      licensingPolicyCompliant: this.envReport.licensingPolicyCompliant,
    });

    if (
      this.failFastOnInvalidEnvironment &&
      ((this.requireMediaBinaries &&
        (!this.envReport.ffmpeg.available || !this.envReport.ffprobe.available)) ||
        !this.envReport.licensingPolicyCompliant)
    ) {
      this.lastError = !this.envReport.licensingPolicyCompliant
        ? 'WORKER_LICENSING_POLICY_VIOLATION'
        : 'WORKER_MEDIA_BINARIES_UNAVAILABLE';
      this.state = 'STOPPED';
      throw new Error(this.lastError);
    }

    if (this.healthPort !== undefined && this.healthPort > 0) {
      await this.startHealthServer(this.healthPort, this.healthHost);
    }

    this.state = 'READY';
    this.log('info', 'worker.started', {
      pollIntervalMs: this.pollIntervalMs,
      leaseDurationMs: this.leaseDurationMs,
    });

    this.pollTimer = setInterval(() => {
      void this.tickOnce();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();

    this.reapTimer = setInterval(() => {
      void this.runReapCycle();
    }, this.staleReapIntervalMs);
    this.reapTimer.unref?.();
  }

  private async startHealthServer(port: number, host?: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        if (req.url === '/health' || req.url === '/ready') {
          const health = this.getHealthStatus();
          const statusCode =
            req.url === '/ready' && !health.ready ? 503 : 200;
          res.writeHead(statusCode, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(health));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'NOT_FOUND' }));
      });

      server.once('error', reject);
      const onListen = () => {
        server.removeListener('error', reject);
        this.healthServer = server;
        this.log('info', 'worker.health_server_listening', {
          port,
          host: host ?? '0.0.0.0',
        });
        resolve();
      };
      if (host) {
        server.listen(port, host, onListen);
      } else {
        server.listen(port, onListen);
      }
    });
  }

  public async runReapCycle(): Promise<void> {
    if (this.state === 'DRAINING' || this.state === 'STOPPED' || this.isReaping) {
      return;
    }
    this.isReaping = true;
    try {
      const reaped = await this.queue.reapStaleJobs();
      if (reaped.requeued > 0 || reaped.failed > 0 || reaped.cancelled > 0) {
        this.log('warn', 'worker.stale_jobs_reaped', {
          requeued: reaped.requeued,
          failed: reaped.failed,
          cancelled: reaped.cancelled,
        });
      }
    } catch (err: any) {
      this.lastError = String(err?.message ?? err);
      this.log('error', 'worker.reap_failed', { error: this.lastError });
    } finally {
      this.isReaping = false;
    }
  }

  public async tickOnce(): Promise<boolean> {
    if (
      this.state !== 'READY' ||
      this.isTicking ||
      this.activeJobPromise !== null ||
      !this.getHealthStatus().ready
    ) {
      return false;
    }

    this.isTicking = true;
    try {
      let claimed: MediaRenditionJob | null = null;
      try {
        claimed = await this.queue.claimNextJob(this.workerId, this.leaseDurationMs);
      } catch (err: any) {
        this.lastError = String(err?.message ?? err);
        this.log('error', 'worker.claim_failed', { error: this.lastError });
        return false;
      }

      if (!claimed) {
        return false;
      }

      this.state = 'BUSY';
      this.activeJobId = claimed.id;
      const abortController = new AbortController();
      this.activeAbortController = abortController;

      const jobPromise = this.executeClaimedJob(claimed, abortController);
      this.activeJobPromise = jobPromise;
      await jobPromise;
      return true;
    } finally {
      this.isTicking = false;
    }
  }

  private async executeClaimedJob(
    job: MediaRenditionJob,
    abortController: AbortController,
  ): Promise<void> {
    let heartbeatTimer: NodeJS.Timeout | null = null;

    const runWithTransientRetry = async <T>(
      operation: string,
      fn: () => Promise<T>,
    ): Promise<T> => {
      let attempt = 0;
      while (true) {
        try {
          return await fn();
        } catch (err: any) {
          if (
            abortController.signal.aborted ||
            !isTransientDatabaseError(err) ||
            attempt >= this.heartbeatRetryAttempts
          ) {
            throw err;
          }
          attempt += 1;
          const delayMs = this.heartbeatRetryBaseDelayMs * Math.pow(2, attempt - 1);
          this.log('warn', 'worker.db_transient_retry', {
            jobId: job.id,
            operation,
            attempt,
            maxRetries: this.heartbeatRetryAttempts,
            delayMs,
            error: String(err?.message ?? err),
          });
          const continued = await waitWithAbort(delayMs, abortController.signal);
          if (!continued) {
            throw err;
          }
        }
      }
    };

    const handleHeartbeatResult = (hb: {
      renewed: boolean;
      cancelRequested: boolean;
    }): boolean => {
      if (hb.cancelRequested) {
        abortController.abort(new Error('JOB_CANCELLED'));
        return false;
      }
      if (!hb.renewed) {
        abortController.abort(new Error('JOB_LEASE_LOST'));
        return false;
      }
      return true;
    };

    const sendHeartbeatOnce = async (): Promise<boolean> => {
      const hb = await this.queue.heartbeatJob(
        job.id,
        this.workerId,
        this.leaseDurationMs,
      );
      return handleHeartbeatResult(hb);
    };

    const sendHeartbeatWithRetry = async (): Promise<boolean> => {
      const hb = await runWithTransientRetry('heartbeat', () =>
        this.queue.heartbeatJob(job.id, this.workerId, this.leaseDurationMs),
      );
      return handleHeartbeatResult(hb);
    };

    try {
      this.log('info', 'worker.job_claimed', {
        jobId: job.id,
        roomSlug: job.roomSlug,
        provider: job.provider,
        attemptCount: job.attemptCount,
      });

      heartbeatTimer = setInterval(() => {
        void sendHeartbeatOnce().catch((err) => {
          this.log('warn', 'worker.heartbeat_error', {
            jobId: job.id,
            error: String(err?.message ?? err),
          });
        });
      }, this.heartbeatIntervalMs);
      heartbeatTimer.unref?.();

      await this.queue.transitionJobStatus(job.id, this.workerId, 'PROCESSING');

      const result = await this.processor(job, {
        workerId: this.workerId,
        signal: abortController.signal,
        heartbeat: sendHeartbeatWithRetry,
      });

      if (abortController.signal.aborted) {
        await this.queue.transitionJobStatus(job.id, this.workerId, 'CANCELLED', {
          errorCode: 'JOB_ABORTED',
          errorMessage: 'Job aborted via cancellation or worker shutdown',
        });
        this.log('info', 'worker.job_aborted', { jobId: job.id });
        return;
      }

      const completion = await runWithTransientRetry('complete_job', () =>
        this.queue.transitionJobStatus(
          job.id,
          this.workerId,
          'COMPLETED',
          {
            outputManifestPath: result.outputManifestPath ?? null,
            probeMetadata: result.probeMetadata ?? null,
            metrics: result.metrics ?? null,
          },
        ),
      );

      if (!completion.updated) {
        this.log('warn', 'worker.job_completion_rejected', {
          jobId: job.id,
          reason: completion.reason,
        });
        return;
      }

      this.processedJobs += 1;
      this.log('info', 'worker.job_completed', { jobId: job.id });
    } catch (err: any) {
      const errorMessage = String(err?.message ?? err);
      this.lastError = errorMessage;
      this.failedJobs += 1;

      const targetStatus = abortController.signal.aborted ? 'CANCELLED' : 'FAILED';
      await this.queue
        .transitionJobStatus(job.id, this.workerId, targetStatus, {
          errorCode: abortController.signal.aborted ? 'JOB_ABORTED' : 'WORKER_PROCESSING_ERROR',
          errorMessage: errorMessage.slice(0, 500),
        })
        .catch(() => {});

      this.log('error', 'worker.job_failed', {
        jobId: job.id,
        error: errorMessage.slice(0, 300),
      });
    } finally {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }
      this.activeJobId = null;
      this.activeAbortController = null;
      this.activeJobPromise = null;
      if (this.state === 'BUSY') {
        this.state = 'READY';
      }
    }
  }

  public async stop(reason = 'SHUTDOWN'): Promise<void> {
    if (this.stoppingPromise) {
      return this.stoppingPromise;
    }

    this.stoppingPromise = (async () => {
      if (this.state === 'STOPPED') {
        return;
      }
      this.state = 'DRAINING';
      this.log('info', 'worker.draining', { reason, activeJobId: this.activeJobId });

      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
      if (this.reapTimer) {
        clearInterval(this.reapTimer);
        this.reapTimer = null;
      }

      if (this.activeJobPromise) {
        let graceExpired = false;
        const gracePromise = new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            graceExpired = true;
            this.activeAbortController?.abort(new Error(`WORKER_${reason}`));
            resolve();
          }, this.shutdownGraceMs);
          timer.unref?.();
        });
        await Promise.race([this.activeJobPromise, gracePromise]);

        if (graceExpired && this.activeJobPromise) {
          // Wait for child process SIGTERM/SIGKILL exit before reporting worker stopped
          const drainPromise = new Promise<void>((resolve) => {
            const drainTimer = setTimeout(() => {
              this.log('error', 'worker.shutdown_force_timeout', {
                activeJobId: this.activeJobId,
              });
              resolve();
            }, this.childExitDrainMs);
            drainTimer.unref?.();
          });
          await Promise.race([this.activeJobPromise, drainPromise]);
        }
      }

      if (this.healthServer) {
        await new Promise<void>((resolve) => {
          this.healthServer?.close(() => resolve());
        });
        this.healthServer = null;
      }

      this.state = 'STOPPED';
      this.log('info', 'worker.stopped', {
        processedJobs: this.processedJobs,
        failedJobs: this.failedJobs,
      });
    })();

    return this.stoppingPromise;
  }
}
