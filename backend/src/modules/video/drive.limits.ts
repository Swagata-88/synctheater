import type { NextFunction, Response } from 'express';
import type { Pool } from 'pg';
import { config } from '../../config';
import { db } from '../../database';
import type { AuthenticatedRequest } from '../auth/auth.middleware';
import { getTrustedClientIp } from '../auth/rate.limiter';

export interface DistributedRateLimiterOptions {
  prefix: string;
  windowMs: number;
  max: number;
  message: string;
  keyByUser?: boolean;
  getPool?: () => Pool | null;
  isPostgres?: () => boolean;
  isProductionEnv?: () => boolean;
}

/**
 * Shared PostgreSQL-backed rate limiter for Drive OAuth and media endpoints.
 * Falls back to an in-memory map only in non-production environments when Postgres
 * is disconnected; fails closed (503) in production if Postgres is unavailable.
 */
export function createDistributedRateLimiter(options: DistributedRateLimiterOptions) {
  const memoryStore = new Map<string, { count: number; resetAt: number }>();
  const getPool = options.getPool || (() => db.getPool());
  const isPostgres = options.isPostgres || (() => db.isPostgres());
  const isProduction =
    options.isProductionEnv ||
    (() => process.env.NODE_ENV === 'production' || config.env === 'production');

  const middleware = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const identity =
        options.keyByUser && req.user?.userId
          ? `u:${req.user.userId}`
          : `ip:${getTrustedClientIp(req)}`;
      const bucketKey = `${options.prefix}:${identity}`;
      const now = Date.now();
      const nextReset = now + options.windowMs;

      let count: number;
      let resetAt: number;

      if (isPostgres() && getPool()) {
        const pool = getPool()!;
        const result = await pool.query<{ count: number; reset_at: number | string }>(
          `INSERT INTO drive_rate_limits (bucket_key, count, reset_at)
           VALUES ($1, 1, $3)
           ON CONFLICT (bucket_key) DO UPDATE SET
             count = CASE
               WHEN drive_rate_limits.reset_at <= $2 THEN 1
               ELSE drive_rate_limits.count + 1
             END,
             reset_at = CASE
               WHEN drive_rate_limits.reset_at <= $2 THEN $3
               ELSE drive_rate_limits.reset_at
             END
           RETURNING count, reset_at`,
          [bucketKey, now, nextReset]
        );
        count = Number(result.rows[0].count);
        resetAt = Number(result.rows[0].reset_at);
      } else if (isProduction()) {
        return res.status(503).json({
          error: 'Rate limit storage unavailable.',
          code: 'RATE_LIMIT_STORAGE_UNAVAILABLE',
        });
      } else {
        const existing = memoryStore.get(bucketKey);
        if (!existing || existing.resetAt <= now) {
          count = 1;
          resetAt = nextReset;
        } else {
          count = existing.count + 1;
          resetAt = existing.resetAt;
        }
        memoryStore.set(bucketKey, { count, resetAt });
      }

      const remaining = Math.max(0, options.max - count);
      res.setHeader('X-RateLimit-Limit', String(options.max));
      res.setHeader('X-RateLimit-Remaining', String(remaining));

      if (count > options.max) {
        const retryAfterSec = Math.max(1, Math.ceil((resetAt - now) / 1000));
        console.warn('[DriveRateLimit] Request rejected (429)', {
          prefix: options.prefix,
          code: 'RATE_LIMITED',
          userId: req.user?.userId || null,
          roomSlug: req.params?.roomSlug || null,
          count,
          max: options.max,
          retryAfterSeconds: retryAfterSec,
        });
        res.setHeader('Retry-After', String(retryAfterSec));
        return res.status(429).json({
          error: options.message,
          code: 'RATE_LIMITED',
          retryAfter: retryAfterSec,
        });
      }

      return next();
    } catch (err) {
      return next(err);
    }
  };

  middleware.reset = () => {
    memoryStore.clear();
  };

  return middleware;
}

/**
 * Tracks active concurrent Google Drive media streams per authenticated user
 * and per room, returning an idempotent release() callback to prevent stale
 * counters or double-release bugs.
 */
export class DriveStreamConcurrencyTracker {
  private userStreams = new Map<string, number>();
  private roomStreams = new Map<string, number>();

  constructor(
    private readonly maxPerUser: number = 3,
    private readonly maxPerRoom: number = 25
  ) {}

  public tryAcquire(
    userId: string,
    roomId: string
  ): { allowed: true; release: () => void } | { allowed: false; code: string; message: string } {
    const activeUser = this.userStreams.get(userId) || 0;
    if (activeUser >= this.maxPerUser) {
      return {
        allowed: false,
        code: 'USER_CONCURRENT_STREAM_LIMIT',
        message: 'Too many concurrent Google Drive streams for this user.',
      };
    }

    const activeRoom = this.roomStreams.get(roomId) || 0;
    if (activeRoom >= this.maxPerRoom) {
      return {
        allowed: false,
        code: 'ROOM_CONCURRENT_STREAM_LIMIT',
        message: 'Too many concurrent Google Drive streams in this room.',
      };
    }

    this.userStreams.set(userId, activeUser + 1);
    this.roomStreams.set(roomId, activeRoom + 1);

    let released = false;
    const release = () => {
      if (released) return;
      released = true;

      const curUser = this.userStreams.get(userId) || 0;
      if (curUser <= 1) {
        this.userStreams.delete(userId);
      } else {
        this.userStreams.set(userId, curUser - 1);
      }

      const curRoom = this.roomStreams.get(roomId) || 0;
      if (curRoom <= 1) {
        this.roomStreams.delete(roomId);
      } else {
        this.roomStreams.set(roomId, curRoom - 1);
      }
    };

    return { allowed: true, release };
  }

  public getActiveCounts(userId: string, roomId: string): { user: number; room: number } {
    return {
      user: this.userStreams.get(userId) || 0,
      room: this.roomStreams.get(roomId) || 0,
    };
  }
}

export const driveStreamConcurrencyTracker = new DriveStreamConcurrencyTracker();
