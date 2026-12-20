import crypto from 'crypto';
import { Pool } from 'pg';

export type MediaJobStatus =
  | 'QUEUED'
  | 'PROBING'
  | 'PROCESSING'
  | 'READY'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export interface MediaRenditionJob {
  id: string;
  roomId: string | null;
  roomSlug: string | null;
  provider: string;
  sourceFileId: string;
  sourceFingerprint: string;
  idempotencyKey: string;
  profile: string;
  status: MediaJobStatus;
  workerId: string | null;
  attemptCount: number;
  maxAttempts: number;
  heartbeatAt: Date | null;
  leaseExpiresAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  cancelRequested: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  outputManifestPath: string | null;
  probeMetadata: Record<string, unknown> | null;
  metrics: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EnqueueMediaJobInput {
  roomId?: string | null;
  roomSlug?: string | null;
  provider?: string;
  sourceFileId: string;
  sourceFingerprint: string;
  profile?: string;
  maxAttempts?: number;
  idempotencyKey?: string;
}

export interface EnqueueMediaJobResult {
  job: MediaRenditionJob;
  created: boolean;
}

export interface HeartbeatResult {
  renewed: boolean;
  cancelRequested: boolean;
  leaseExpired?: boolean;
  job: MediaRenditionJob | null;
}

export interface TransitionJobDetails {
  errorCode?: string | null;
  errorMessage?: string | null;
  outputManifestPath?: string | null;
  probeMetadata?: Record<string, unknown> | null;
  metrics?: Record<string, unknown> | null;
}

export interface TransitionJobResult {
  updated: boolean;
  reason?:
    | 'OWNERSHIP_OR_STATE_MISMATCH'
    | 'LEASE_EXPIRED'
    | 'CANCEL_REQUESTED'
    | 'INVALID_TRANSITION'
    | 'NOT_FOUND';
  job: MediaRenditionJob | null;
}

export interface StaleReapResult {
  requeued: number;
  failed: number;
  cancelled: number;
  jobIds: string[];
}

export interface QueueHealthCounts {
  queued: number;
  active: number;
  ready: number;
  completed: number;
  failed: number;
  cancelled: number;
}

const ACTIVE_JOB_STATUSES: ReadonlySet<MediaJobStatus> = new Set([
  'PROBING',
  'PROCESSING',
  'READY',
]);

const ALLOWED_TRANSITIONS: Record<MediaJobStatus, ReadonlySet<MediaJobStatus>> = {
  QUEUED: new Set(['PROBING', 'CANCELLED', 'FAILED']),
  PROBING: new Set(['PROCESSING', 'READY', 'COMPLETED', 'FAILED', 'CANCELLED', 'QUEUED']),
  PROCESSING: new Set(['READY', 'COMPLETED', 'FAILED', 'CANCELLED', 'QUEUED']),
  READY: new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'QUEUED']),
  COMPLETED: new Set([]),
  FAILED: new Set([]),
  CANCELLED: new Set([]),
};

export function buildMediaJobIdempotencyKey(params: {
  provider: string;
  sourceFileId: string;
  sourceFingerprint: string;
  profile: string;
}): string {
  const raw = `${params.provider}:${params.sourceFileId}:${params.sourceFingerprint}:${params.profile}`;
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function mapPgRowToJob(row: Record<string, any>): MediaRenditionJob {
  return {
    id: row.id,
    roomId: row.room_id ?? null,
    roomSlug: row.room_slug ?? null,
    provider: row.provider,
    sourceFileId: row.source_file_id,
    sourceFingerprint: row.source_fingerprint,
    idempotencyKey: row.idempotency_key,
    profile: row.profile,
    status: row.status as MediaJobStatus,
    workerId: row.worker_id ?? null,
    attemptCount: Number(row.attempt_count ?? 0),
    maxAttempts: Number(row.max_attempts ?? 3),
    heartbeatAt: row.heartbeat_at ? new Date(row.heartbeat_at) : null,
    leaseExpiresAt: row.lease_expires_at ? new Date(row.lease_expires_at) : null,
    startedAt: row.started_at ? new Date(row.started_at) : null,
    completedAt: row.completed_at ? new Date(row.completed_at) : null,
    cancelledAt: row.cancelled_at ? new Date(row.cancelled_at) : null,
    cancelRequested: Boolean(row.cancel_requested),
    errorCode: row.error_code ?? null,
    errorMessage: row.error_message ?? null,
    outputManifestPath: row.output_manifest_path ?? null,
    probeMetadata: row.probe_metadata ?? null,
    metrics: row.metrics ?? null,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

function cloneJob(job: MediaRenditionJob): MediaRenditionJob {
  return {
    ...job,
    heartbeatAt: job.heartbeatAt ? new Date(job.heartbeatAt) : null,
    leaseExpiresAt: job.leaseExpiresAt ? new Date(job.leaseExpiresAt) : null,
    startedAt: job.startedAt ? new Date(job.startedAt) : null,
    completedAt: job.completedAt ? new Date(job.completedAt) : null,
    cancelledAt: job.cancelledAt ? new Date(job.cancelledAt) : null,
    probeMetadata: job.probeMetadata ? { ...job.probeMetadata } : null,
    metrics: job.metrics ? { ...job.metrics } : null,
    createdAt: new Date(job.createdAt),
    updatedAt: new Date(job.updatedAt),
  };
}

export class MediaJobQueueRepository {
  private readonly memoryJobs = new Map<string, MediaRenditionJob>();

  constructor(
    private readonly getPool: () => Pool | null = () => null,
    private readonly isPostgresConnected: () => boolean = () => false,
  ) {}

  private getActivePool(): Pool | null {
    if (!this.isPostgresConnected()) {
      return null;
    }
    return this.getPool();
  }

  public async enqueueJob(input: EnqueueMediaJobInput): Promise<EnqueueMediaJobResult> {
    const provider = input.provider ?? 'GOOGLE_DRIVE';
    const profile = input.profile ?? 'aac_passthrough_v1';
    const maxAttempts = Math.max(1, Math.min(input.maxAttempts ?? 3, 10));
    const idempotencyKey =
      input.idempotencyKey ??
      buildMediaJobIdempotencyKey({
        provider,
        sourceFileId: input.sourceFileId,
        sourceFingerprint: input.sourceFingerprint,
        profile,
      });

    const pool = this.getActivePool();
    if (pool) {
      const id = `mjob_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
      const insertResult = await pool.query(
        `INSERT INTO media_rendition_jobs (
          id, room_id, room_slug, provider, source_file_id, source_fingerprint,
          idempotency_key, profile, status, max_attempts
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'QUEUED', $9)
        ON CONFLICT (idempotency_key) WHERE status NOT IN ('FAILED', 'CANCELLED') DO NOTHING
        RETURNING *`,
        [
          id,
          input.roomId ?? null,
          input.roomSlug ?? null,
          provider,
          input.sourceFileId,
          input.sourceFingerprint,
          idempotencyKey,
          profile,
          maxAttempts,
        ],
      );

      if (insertResult.rows.length > 0) {
        return { job: mapPgRowToJob(insertResult.rows[0]), created: true };
      }

      const existing = await pool.query(
        `SELECT * FROM media_rendition_jobs
         WHERE idempotency_key = $1
           AND status NOT IN ('FAILED', 'CANCELLED')
         LIMIT 1`,
        [idempotencyKey],
      );
      if (existing.rows.length === 0) {
        throw new Error('Failed to load existing media rendition job after idempotency conflict');
      }
      return { job: mapPgRowToJob(existing.rows[0]), created: false };
    }

    for (const existing of this.memoryJobs.values()) {
      if (
        existing.idempotencyKey === idempotencyKey &&
        existing.status !== 'FAILED' &&
        existing.status !== 'CANCELLED'
      ) {
        return { job: cloneJob(existing), created: false };
      }
    }

    const now = new Date();
    const job: MediaRenditionJob = {
      id: `mjob_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
      roomId: input.roomId ?? null,
      roomSlug: input.roomSlug ?? null,
      provider,
      sourceFileId: input.sourceFileId,
      sourceFingerprint: input.sourceFingerprint,
      idempotencyKey,
      profile,
      status: 'QUEUED',
      workerId: null,
      attemptCount: 0,
      maxAttempts,
      heartbeatAt: null,
      leaseExpiresAt: null,
      startedAt: null,
      completedAt: null,
      cancelledAt: null,
      cancelRequested: false,
      errorCode: null,
      errorMessage: null,
      outputManifestPath: null,
      probeMetadata: null,
      metrics: null,
      createdAt: now,
      updatedAt: now,
    };
    this.memoryJobs.set(job.id, job);
    return { job: cloneJob(job), created: true };
  }

  public async claimNextJob(
    workerId: string,
    leaseDurationMs = 30_000,
    now: Date = new Date(),
  ): Promise<MediaRenditionJob | null> {
    if (!workerId.trim()) {
      throw new Error('workerId is required to claim a media job');
    }
    const safeLeaseMs = Math.max(1_000, leaseDurationMs);
    const pool = this.getActivePool();

    if (pool) {
      const result = await pool.query(
        `WITH next_job AS (
          SELECT id
          FROM media_rendition_jobs
          WHERE status = 'QUEUED'
            AND cancel_requested = FALSE
            AND attempt_count < max_attempts
          ORDER BY created_at ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        UPDATE media_rendition_jobs AS m
        SET status = 'PROBING',
            worker_id = $1,
            attempt_count = m.attempt_count + 1,
            heartbeat_at = NOW(),
            lease_expires_at = NOW() + ($2::bigint * INTERVAL '1 millisecond'),
            started_at = COALESCE(m.started_at, NOW()),
            updated_at = NOW()
        FROM next_job
        WHERE m.id = next_job.id
        RETURNING m.*`,
        [workerId, safeLeaseMs],
      );
      return result.rows.length > 0 ? mapPgRowToJob(result.rows[0]) : null;
    }

    const candidates = Array.from(this.memoryJobs.values())
      .filter(
        (j) =>
          j.status === 'QUEUED' &&
          !j.cancelRequested &&
          j.attemptCount < j.maxAttempts,
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

    const target = candidates[0];
    if (!target) {
      return null;
    }

    target.status = 'PROBING';
    target.workerId = workerId;
    target.attemptCount += 1;
    target.heartbeatAt = new Date(now.getTime());
    target.leaseExpiresAt = new Date(now.getTime() + safeLeaseMs);
    target.startedAt = target.startedAt ?? new Date(now.getTime());
    target.updatedAt = new Date(now.getTime());
    return cloneJob(target);
  }

  public async heartbeatJob(
    jobId: string,
    workerId: string,
    leaseDurationMs = 30_000,
    now: Date = new Date(),
  ): Promise<HeartbeatResult> {
    const safeLeaseMs = Math.max(1_000, leaseDurationMs);
    const pool = this.getActivePool();

    if (pool) {
      const updateResult = await pool.query(
        `UPDATE media_rendition_jobs
         SET heartbeat_at = $4,
             lease_expires_at = $4::timestamptz + ($3::bigint * INTERVAL '1 millisecond'),
             updated_at = $4
         WHERE id = $1
           AND worker_id = $2
           AND status IN ('PROBING', 'PROCESSING', 'READY')
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at > $4
         RETURNING *`,
        [jobId, workerId, safeLeaseMs, now],
      );
      if (updateResult.rows.length > 0) {
        const job = mapPgRowToJob(updateResult.rows[0]);
        return {
          renewed: !job.cancelRequested,
          cancelRequested: job.cancelRequested,
          leaseExpired: false,
          job,
        };
      }
      const existing = await this.getJobById(jobId);
      const leaseExpired =
        Boolean(existing) &&
        existing?.workerId === workerId &&
        ACTIVE_JOB_STATUSES.has(existing.status) &&
        (!existing.leaseExpiresAt || existing.leaseExpiresAt.getTime() <= now.getTime());
      return {
        renewed: false,
        cancelRequested: existing?.cancelRequested ?? false,
        leaseExpired,
        job: existing,
      };
    }

    const job = this.memoryJobs.get(jobId);
    if (!job) {
      return { renewed: false, cancelRequested: false, leaseExpired: false, job: null };
    }
    if (job.workerId !== workerId || !ACTIVE_JOB_STATUSES.has(job.status)) {
      return {
        renewed: false,
        cancelRequested: job.cancelRequested,
        leaseExpired: false,
        job: cloneJob(job),
      };
    }
    if (!job.leaseExpiresAt || job.leaseExpiresAt.getTime() <= now.getTime()) {
      return {
        renewed: false,
        cancelRequested: job.cancelRequested,
        leaseExpired: true,
        job: cloneJob(job),
      };
    }

    job.heartbeatAt = new Date(now.getTime());
    job.leaseExpiresAt = new Date(now.getTime() + safeLeaseMs);
    job.updatedAt = new Date(now.getTime());

    return {
      renewed: !job.cancelRequested,
      cancelRequested: job.cancelRequested,
      leaseExpired: false,
      job: cloneJob(job),
    };
  }

  public async transitionJobStatus(
    jobId: string,
    workerId: string,
    nextStatus: MediaJobStatus,
    details: TransitionJobDetails = {},
    now: Date = new Date(),
  ): Promise<TransitionJobResult> {
    const pool = this.getActivePool();

    if (pool) {
      const current = await this.getJobById(jobId);
      if (!current) {
        return { updated: false, reason: 'NOT_FOUND', job: null };
      }
      if (!ALLOWED_TRANSITIONS[current.status].has(nextStatus)) {
        return { updated: false, reason: 'INVALID_TRANSITION', job: current };
      }

      const isTerminal =
        nextStatus === 'COMPLETED' ||
        nextStatus === 'FAILED' ||
        nextStatus === 'CANCELLED';
      const blocksOnCancel = nextStatus === 'COMPLETED' || nextStatus === 'READY';

      const result = await pool.query(
        `UPDATE media_rendition_jobs
         SET status = $3::varchar(32),
             error_code = COALESCE($4::varchar(100), error_code),
             error_message = COALESCE($5::text, error_message),
             output_manifest_path = COALESCE($6::text, output_manifest_path),
             probe_metadata = COALESCE($7::jsonb, probe_metadata),
             metrics = COALESCE($8::jsonb, metrics),
             completed_at = CASE WHEN $3::text = 'COMPLETED' THEN $11::timestamptz ELSE completed_at END,
             cancelled_at = CASE WHEN $3::text = 'CANCELLED' THEN $11::timestamptz ELSE cancelled_at END,
             worker_id = CASE WHEN $9::boolean THEN NULL ELSE worker_id END,
             lease_expires_at = CASE WHEN $9::boolean THEN NULL ELSE lease_expires_at END,
             updated_at = $11::timestamptz
         WHERE id = $1
           AND worker_id = $2
           AND status = $10
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at > $11::timestamptz
           AND ($12::boolean = FALSE OR cancel_requested = FALSE)
         RETURNING *`,
        [
          jobId,
          workerId,
          nextStatus,
          details.errorCode ?? null,
          details.errorMessage ?? null,
          details.outputManifestPath ?? null,
          details.probeMetadata ? JSON.stringify(details.probeMetadata) : null,
          details.metrics ? JSON.stringify(details.metrics) : null,
          isTerminal,
          current.status,
          now,
          blocksOnCancel,
        ],
      );

      if (result.rows.length === 0) {
        const latest = await this.getJobById(jobId);
        if (!latest) {
          return { updated: false, reason: 'NOT_FOUND', job: null };
        }
        if (blocksOnCancel && latest.cancelRequested) {
          return { updated: false, reason: 'CANCEL_REQUESTED', job: latest };
        }
        if (
          latest.workerId === workerId &&
          ACTIVE_JOB_STATUSES.has(latest.status) &&
          (!latest.leaseExpiresAt || latest.leaseExpiresAt.getTime() <= now.getTime())
        ) {
          return { updated: false, reason: 'LEASE_EXPIRED', job: latest };
        }
        return {
          updated: false,
          reason: 'OWNERSHIP_OR_STATE_MISMATCH',
          job: latest,
        };
      }
      return { updated: true, job: mapPgRowToJob(result.rows[0]) };
    }

    const job = this.memoryJobs.get(jobId);
    if (!job) {
      return { updated: false, reason: 'NOT_FOUND', job: null };
    }
    if (job.workerId !== workerId || !ACTIVE_JOB_STATUSES.has(job.status)) {
      return {
        updated: false,
        reason: 'OWNERSHIP_OR_STATE_MISMATCH',
        job: cloneJob(job),
      };
    }
    if (!job.leaseExpiresAt || job.leaseExpiresAt.getTime() <= now.getTime()) {
      return {
        updated: false,
        reason: 'LEASE_EXPIRED',
        job: cloneJob(job),
      };
    }
    if ((nextStatus === 'COMPLETED' || nextStatus === 'READY') && job.cancelRequested) {
      return {
        updated: false,
        reason: 'CANCEL_REQUESTED',
        job: cloneJob(job),
      };
    }
    if (!ALLOWED_TRANSITIONS[job.status].has(nextStatus)) {
      return {
        updated: false,
        reason: 'INVALID_TRANSITION',
        job: cloneJob(job),
      };
    }

    job.status = nextStatus;
    if (details.errorCode !== undefined) job.errorCode = details.errorCode;
    if (details.errorMessage !== undefined) job.errorMessage = details.errorMessage;
    if (details.outputManifestPath !== undefined) {
      job.outputManifestPath = details.outputManifestPath;
    }
    if (details.probeMetadata !== undefined) job.probeMetadata = details.probeMetadata;
    if (details.metrics !== undefined) job.metrics = details.metrics;

    if (nextStatus === 'COMPLETED') {
      job.completedAt = new Date(now.getTime());
      job.workerId = null;
      job.leaseExpiresAt = null;
    } else if (nextStatus === 'CANCELLED') {
      job.cancelledAt = new Date(now.getTime());
      job.workerId = null;
      job.leaseExpiresAt = null;
    } else if (nextStatus === 'FAILED') {
      job.workerId = null;
      job.leaseExpiresAt = null;
    }

    job.updatedAt = new Date(now.getTime());
    return { updated: true, job: cloneJob(job) };
  }

  public async requestCancelJob(
    jobId: string,
    reason = 'CANCELLED_BY_CALLER',
    now: Date = new Date(),
  ): Promise<MediaRenditionJob | null> {
    const pool = this.getActivePool();
    if (pool) {
      const result = await pool.query(
        `UPDATE media_rendition_jobs
         SET cancel_requested = TRUE,
             status = CASE WHEN status = 'QUEUED' THEN 'CANCELLED' ELSE status END,
             cancelled_at = CASE WHEN status = 'QUEUED' THEN NOW() ELSE cancelled_at END,
             error_code = CASE WHEN status = 'QUEUED' THEN $2 ELSE error_code END,
             updated_at = NOW()
         WHERE id = $1
           AND status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
         RETURNING *`,
        [jobId, reason],
      );
      if (result.rows.length > 0) {
        return mapPgRowToJob(result.rows[0]);
      }
      return this.getJobById(jobId);
    }

    const job = this.memoryJobs.get(jobId);
    if (!job) {
      return null;
    }
    if (job.status === 'COMPLETED' || job.status === 'FAILED' || job.status === 'CANCELLED') {
      return cloneJob(job);
    }

    job.cancelRequested = true;
    if (job.status === 'QUEUED') {
      job.status = 'CANCELLED';
      job.cancelledAt = new Date(now.getTime());
      job.errorCode = reason;
    }
    job.updatedAt = new Date(now.getTime());
    return cloneJob(job);
  }

  public async cancelJobsForRoomOrFile(
    filter: { roomId?: string; sourceFileId?: string; reason?: string },
    now: Date = new Date(),
  ): Promise<number> {
    const reason = filter.reason ?? 'ROOM_SOURCE_CHANGED';
    if (!filter.roomId && !filter.sourceFileId) {
      return 0;
    }
    const pool = this.getActivePool();

    if (pool) {
      const conditions: string[] = ["status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')"];
      const params: unknown[] = [reason];
      if (filter.roomId) {
        params.push(filter.roomId);
        conditions.push(`room_id = $${params.length}`);
      }
      if (filter.sourceFileId) {
        params.push(filter.sourceFileId);
        conditions.push(`source_file_id = $${params.length}`);
      }

      const result = await pool.query(
        `UPDATE media_rendition_jobs
         SET cancel_requested = TRUE,
             status = CASE WHEN status = 'QUEUED' THEN 'CANCELLED' ELSE status END,
             cancelled_at = CASE WHEN status = 'QUEUED' THEN NOW() ELSE cancelled_at END,
             error_code = CASE WHEN status = 'QUEUED' THEN $1 ELSE error_code END,
             updated_at = NOW()
         WHERE ${conditions.join(' AND ')}`,
        params,
      );
      return result.rowCount ?? 0;
    }

    let count = 0;
    for (const job of this.memoryJobs.values()) {
      if (job.status === 'COMPLETED' || job.status === 'FAILED' || job.status === 'CANCELLED') {
        continue;
      }
      if (filter.roomId && job.roomId !== filter.roomId) continue;
      if (filter.sourceFileId && job.sourceFileId !== filter.sourceFileId) continue;

      job.cancelRequested = true;
      if (job.status === 'QUEUED') {
        job.status = 'CANCELLED';
        job.cancelledAt = new Date(now.getTime());
        job.errorCode = reason;
      }
      job.updatedAt = new Date(now.getTime());
      count += 1;
    }
    return count;
  }

  public async reapStaleJobs(now: Date = new Date()): Promise<StaleReapResult> {
    const pool = this.getActivePool();
    if (pool) {
      const result = await pool.query(
        `UPDATE media_rendition_jobs
         SET status = CASE
               WHEN cancel_requested = TRUE THEN 'CANCELLED'
               WHEN attempt_count < max_attempts THEN 'QUEUED'
               ELSE 'FAILED'
             END,
             cancelled_at = CASE
               WHEN cancel_requested = TRUE THEN NOW()
               ELSE cancelled_at
             END,
             error_code = CASE
               WHEN cancel_requested = TRUE THEN COALESCE(error_code, 'CANCELLED_WHILE_STALE')
               WHEN attempt_count < max_attempts THEN 'WORKER_LEASE_EXPIRED'
               ELSE 'MAX_ATTEMPTS_EXCEEDED'
             END,
             worker_id = NULL,
             lease_expires_at = NULL,
             updated_at = NOW()
         WHERE status IN ('PROBING', 'PROCESSING', 'READY')
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at < $1
         RETURNING id, status`,
        [now],
      );

      let requeued = 0;
      let failed = 0;
      let cancelled = 0;
      const jobIds: string[] = [];
      for (const row of result.rows) {
        jobIds.push(row.id);
        if (row.status === 'QUEUED') requeued += 1;
        else if (row.status === 'FAILED') failed += 1;
        else if (row.status === 'CANCELLED') cancelled += 1;
      }
      return { requeued, failed, cancelled, jobIds };
    }

    let requeued = 0;
    let failed = 0;
    let cancelled = 0;
    const jobIds: string[] = [];

    for (const job of this.memoryJobs.values()) {
      if (!ACTIVE_JOB_STATUSES.has(job.status)) continue;
      if (!job.leaseExpiresAt || job.leaseExpiresAt.getTime() >= now.getTime()) continue;

      jobIds.push(job.id);
      if (job.cancelRequested) {
        job.status = 'CANCELLED';
        job.cancelledAt = new Date(now.getTime());
        job.errorCode = job.errorCode ?? 'CANCELLED_WHILE_STALE';
        cancelled += 1;
      } else if (job.attemptCount < job.maxAttempts) {
        job.status = 'QUEUED';
        job.errorCode = 'WORKER_LEASE_EXPIRED';
        requeued += 1;
      } else {
        job.status = 'FAILED';
        job.errorCode = 'MAX_ATTEMPTS_EXCEEDED';
        failed += 1;
      }
      job.workerId = null;
      job.leaseExpiresAt = null;
      job.updatedAt = new Date(now.getTime());
    }

    return { requeued, failed, cancelled, jobIds };
  }

  public async getJobById(jobId: string): Promise<MediaRenditionJob | null> {
    const pool = this.getActivePool();
    if (pool) {
      const result = await pool.query(
        'SELECT * FROM media_rendition_jobs WHERE id = $1 LIMIT 1',
        [jobId],
      );
      return result.rows.length > 0 ? mapPgRowToJob(result.rows[0]) : null;
    }
    const job = this.memoryJobs.get(jobId);
    return job ? cloneJob(job) : null;
  }

  public async findCompletedProbeBySource(
    sourceFileId: string,
    sourceFingerprint: string,
    profile = 'probe_v1',
  ): Promise<MediaRenditionJob | null> {
    const pool = this.getActivePool();
    if (pool) {
      const result = await pool.query(
        `SELECT * FROM media_rendition_jobs
         WHERE source_file_id = $1
           AND source_fingerprint = $2
           AND profile = $3
           AND status = 'COMPLETED'
           AND probe_metadata IS NOT NULL
         ORDER BY completed_at DESC NULLS LAST, updated_at DESC
         LIMIT 1`,
        [sourceFileId, sourceFingerprint, profile],
      );
      return result.rows.length > 0 ? mapPgRowToJob(result.rows[0]) : null;
    }

    const matches = Array.from(this.memoryJobs.values())
      .filter(
        (j) =>
          j.sourceFileId === sourceFileId &&
          j.sourceFingerprint === sourceFingerprint &&
          j.profile === profile &&
          j.status === 'COMPLETED' &&
          j.probeMetadata !== null,
      )
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());

    return matches[0] ? cloneJob(matches[0]) : null;
  }

  public async getQueueHealthCounts(): Promise<QueueHealthCounts> {
    const counts: QueueHealthCounts = {
      queued: 0,
      active: 0,
      ready: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };
    const pool = this.getActivePool();
    if (pool) {
      const result = await pool.query(
        'SELECT status, COUNT(*)::int AS cnt FROM media_rendition_jobs GROUP BY status',
      );
      for (const row of result.rows) {
        const status = row.status as MediaJobStatus;
        const cnt = Number(row.cnt ?? 0);
        if (status === 'QUEUED') counts.queued += cnt;
        else if (status === 'PROBING' || status === 'PROCESSING') counts.active += cnt;
        else if (status === 'READY') counts.ready += cnt;
        else if (status === 'COMPLETED') counts.completed += cnt;
        else if (status === 'FAILED') counts.failed += cnt;
        else if (status === 'CANCELLED') counts.cancelled += cnt;
      }
      return counts;
    }

    for (const job of this.memoryJobs.values()) {
      if (job.status === 'QUEUED') counts.queued += 1;
      else if (job.status === 'PROBING' || job.status === 'PROCESSING') counts.active += 1;
      else if (job.status === 'READY') counts.ready += 1;
      else if (job.status === 'COMPLETED') counts.completed += 1;
      else if (job.status === 'FAILED') counts.failed += 1;
      else if (job.status === 'CANCELLED') counts.cancelled += 1;
    }
    return counts;
  }
}
