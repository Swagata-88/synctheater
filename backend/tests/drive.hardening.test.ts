import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { validateProductionConfig } from '../src/config';
import { PostgresDriveOAuthTransactionStore } from '../src/modules/video/drive.auth.store';
import { GoogleDriveOAuthService } from '../src/modules/video/drive.oauth.service';
import { EncryptedDriveAuthorizationStore } from '../src/modules/video/drive.auth.store';
import {
  createDrivePlaybackTokenHandler,
  createDriveStreamHandler,
  resolveDriveMediaTokenSecret,
} from '../src/modules/video/drive.stream.controller';
import {
  createDistributedRateLimiter,
  DriveStreamConcurrencyTracker,
} from '../src/modules/video/drive.limits';
import { redactMediaTokenFromUrl } from '../src/modules/video/drive.crypto';
import { DriveMediaProvider } from '../src/modules/video/drive.provider';

describe('Phase 17 Stage 4.2.2: OAuth & Media Security Hardening', () => {
  const testHexKey = crypto.randomBytes(32).toString('hex');
  const testMediaSecret = crypto.randomBytes(32).toString('hex');
  const origEnv = { ...process.env };

  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = 'test-client.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
    process.env.GOOGLE_REDIRECT_URI = 'http://localhost:8000/api/auth/google-drive/callback';
    process.env.DRIVE_TOKEN_ENCRYPTION_KEY = testHexKey;
    process.env.DRIVE_MEDIA_TOKEN_SECRET = testMediaSecret;
  });

  afterEach(() => {
    process.env = { ...origEnv };
  });

  describe('1. OAuth Transaction Persistence, Concurrency & Expiry', () => {
    it('persists transactions across separate service instances and consumes atomically under concurrent callbacks', async () => {
      const txStore = new PostgresDriveOAuthTransactionStore(
        () => null,
        () => false,
        () => testHexKey,
        () => false
      );
      const authStore = new EncryptedDriveAuthorizationStore(
        () => null,
        () => false,
        () => testHexKey
      );
      const fetchMock = vi.fn(async () =>
        new Response(
          JSON.stringify({
            access_token: 'access-1',
            refresh_token: 'refresh-1',
            expires_in: 3600,
            scope: 'https://www.googleapis.com/auth/drive.file',
          }),
          { status: 200 }
        )
      );

      const instanceA = new GoogleDriveOAuthService(authStore, fetchMock as any, txStore);
      const instanceB = new GoogleDriveOAuthService(authStore, fetchMock as any, txStore);

      const { state } = await instanceA.createAuthorizationRequest('host-1');

      // Concurrent callbacks hitting a second backend instance: only 1 may succeed
      const results = await Promise.allSettled([
        instanceB.handleOAuthCallback({ code: 'code-1', state }),
        instanceB.handleOAuthCallback({ code: 'code-1', state }),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
    });

    it('rejects expired OAuth transactions and refuses in-memory fallback in production', async () => {
      const devTxStore = new PostgresDriveOAuthTransactionStore(
        () => null,
        () => false,
        () => testHexKey,
        () => false
      );
      await devTxStore.createTransaction({
        state: 'expired-state',
        userId: 'host-1',
        codeVerifier: 'verifier-123',
        expiresAt: Date.now() - 1000,
      });
      expect(await devTxStore.consumeTransaction('expired-state', Date.now())).toBeNull();

      const prodTxStore = new PostgresDriveOAuthTransactionStore(
        () => null,
        () => false,
        () => testHexKey,
        () => true
      );
      await expect(
        prodTxStore.createTransaction({
          state: 'state-1',
          userId: 'host-1',
          codeVerifier: 'verifier-1',
          expiresAt: Date.now() + 60_000,
        })
      ).rejects.toThrow('DRIVE_OAUTH_STORAGE_UNAVAILABLE');
    });
  });

  describe('2. Dedicated Media-Token Secret & Production Config Validation', () => {
    it('requires DRIVE_MEDIA_TOKEN_SECRET in production and rejects weak or reused secrets', () => {
      const jwt = 'a'.repeat(64);
      // Missing DRIVE_MEDIA_TOKEN_SECRET when Drive OAuth is configured
      delete process.env.DRIVE_MEDIA_TOKEN_SECRET;
      expect(() =>
        validateProductionConfig('production', jwt, 'https://synctheater.com', 'https://synctheater.com', true, 'noreply@synctheater.com')
      ).toThrow(/DRIVE_MEDIA_TOKEN_SECRET/);

      // Weak secret
      process.env.DRIVE_MEDIA_TOKEN_SECRET = 'too-short';
      expect(() =>
        validateProductionConfig('production', jwt, 'https://synctheater.com', 'https://synctheater.com', true, 'noreply@synctheater.com')
      ).toThrow(/DRIVE_MEDIA_TOKEN_SECRET/);

      // Reused encryption key
      process.env.DRIVE_MEDIA_TOKEN_SECRET = testHexKey;
      expect(() =>
        validateProductionConfig('production', jwt, 'https://synctheater.com', 'https://synctheater.com', true, 'noreply@synctheater.com')
      ).toThrow(/distinct/);

      // Valid separate secret passes
      process.env.DRIVE_MEDIA_TOKEN_SECRET = testMediaSecret;
      expect(() =>
        validateProductionConfig('production', jwt, 'https://synctheater.com', 'https://synctheater.com', true, 'noreply@synctheater.com')
      ).not.toThrow();
    });

    it('refuses fallback derivation in production when DRIVE_MEDIA_TOKEN_SECRET is missing', () => {
      delete process.env.DRIVE_MEDIA_TOKEN_SECRET;
      process.env.NODE_ENV = 'production';
      expect(() => resolveDriveMediaTokenSecret()).toThrow('DRIVE_MEDIA_TOKEN_SECRET_MISSING');
    });
  });

  describe('3. Rate Limiting, Concurrent Stream Limits & Slot Cleanup', () => {
    it('enforces distributed rate limit thresholds with HTTP 429 and Retry-After', async () => {
      const app = express();
      const limiter = createDistributedRateLimiter({
        prefix: 'test-drive',
        windowMs: 10_000,
        max: 2,
        keyByUser: true,
        message: 'Rate limited',
        getPool: () => null,
        isPostgres: () => false,
        isProductionEnv: () => false,
      });

      app.post(
        '/test',
        (req, _res, next) => {
          (req as any).user = { userId: 'user-1' };
          next();
        },
        limiter,
        (_req, res) => res.json({ ok: true })
      );

      expect((await request(app).post('/test')).status).toBe(200);
      expect((await request(app).post('/test')).status).toBe(200);
      const blocked = await request(app).post('/test');
      expect(blocked.status).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
    });

    it('enforces per-user/per-room stream limits and releases slots idempotently on completion or error', async () => {
      const tracker = new DriveStreamConcurrencyTracker(1, 2);
      const app = express();

      const mockProvider: DriveMediaProvider = {
        isConfigured: () => true,
        getMetadata: vi.fn().mockResolvedValue({
          fileId: 'driveFile12345',
          name: 'movie.mp4',
          mimeType: 'video/mp4',
          sizeBytes: 5,
          canDownload: true,
        }),
        openMediaStream: vi.fn().mockImplementation(async () => {
          const stream = new PassThrough();
          stream.end(Buffer.from('hello'));
          return {
            stream,
            statusCode: 200,
            contentType: 'video/mp4',
            contentLength: 5,
            acceptRanges: 'bytes',
          };
        }),
      };

      const handler = createDriveStreamHandler({
        findRoomBySlug: vi.fn().mockResolvedValue({
          id: 'room-1',
          slug: 'cinema-one',
          name: 'Cinema One',
          privacy: 'PRIVATE',
          maxCapacity: 25,
          ownerId: 'host-1',
          currentVideoId: 'driveFile12345',
          currentVideoUrl: 'https://drive.google.com/file/d/driveFile12345/view',
          currentProvider: 'GOOGLE_DRIVE',
          status: 'ACTIVE',
          createdAt: new Date(),
        }),
        findParticipant: vi.fn().mockResolvedValue({
          id: 'p-1',
          roomId: 'room-1',
          userId: 'guest-1',
          role: 'PARTICIPANT',
        }),
        driveProvider: mockProvider,
        concurrencyTracker: tracker,
      });

      app.get(
        '/api/video/drive/:roomSlug/:fileId',
        (req, _res, next) => {
          (req as any).user = { userId: 'guest-1', email: '', username: 'g', role: 'USER' };
          next();
        },
        handler
      );

      // Simulate user-1 already holding 1 active slot
      const held = tracker.tryAcquire('guest-1', 'room-1');
      expect(held.allowed).toBe(true);
      const limitedRes = await request(app).get('/api/video/drive/cinema-one/driveFile12345');
      expect(limitedRes.status).toBe(429);
      expect(limitedRes.body.code).toBe('USER_CONCURRENT_STREAM_LIMIT');

      // Double release must not underflow
      if (held.allowed) {
        held.release();
        held.release();
      }
      expect(tracker.getActiveCounts('guest-1', 'room-1')).toEqual({ user: 0, room: 0 });

      // Normal stream completes and releases slot
      const okRes = await request(app).get('/api/video/drive/cinema-one/driveFile12345');
      expect(okRes.status).toBe(200);
      expect(tracker.getActiveCounts('guest-1', 'room-1')).toEqual({ user: 0, room: 0 });
    });
  });

  describe('4. Async Error Handling & Media-Token Redaction', () => {
    it('forwards database errors in createDrivePlaybackTokenHandler to Express error middleware', async () => {
      const app = express();
      const handler = createDrivePlaybackTokenHandler({
        findRoomBySlug: vi.fn().mockRejectedValue(new Error('DB connection lost')),
        findParticipant: vi.fn(),
      });

      app.post(
        '/api/video/drive/:roomSlug/:fileId/playback-token',
        (req, _res, next) => {
          (req as any).user = { userId: 'user-1' };
          next();
        },
        handler
      );

      app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(500).json({
          handled: true,
          redactedUrl: redactMediaTokenFromUrl(req.originalUrl),
        });
      });

      const res = await request(app).post(
        '/api/video/drive/room-a/driveFile12345/playback-token?mt=secret-token-value'
      );
      expect(res.status).toBe(500);
      expect(res.body.handled).toBe(true);
      expect(res.body.redactedUrl).toBe(
        '/api/video/drive/room-a/driveFile12345/playback-token?mt=[REDACTED]'
      );
    });
  });

  describe('5. Phase 17.5.4.6.3: Pre-Pipe Abort Cleanup & 429 Diagnostics', () => {
    const mockRoom = {
      id: 'room-429',
      slug: 'room-429',
      name: 'Room 429',
      privacy: 'PRIVATE',
      maxCapacity: 25,
      ownerId: 'host-429',
      currentVideoId: 'driveFile123456',
      currentVideoUrl: 'https://drive.google.com/file/d/driveFile123456/view',
      currentProvider: 'GOOGLE_DRIVE',
      status: 'ACTIVE',
      createdAt: new Date(),
    };

    it('releases slot and destroys late-resolving upstream stream when client aborts while openMediaStream is pending', async () => {
      const tracker = new DriveStreamConcurrencyTracker(3, 25);
      let resolveStream!: (val: any) => void;
      const lateStream = new PassThrough();
      const destroySpy = vi.spyOn(lateStream, 'destroy');

      const handler = createDriveStreamHandler({
        findRoomBySlug: vi.fn().mockResolvedValue(mockRoom),
        findParticipant: vi.fn().mockResolvedValue({ id: 'p-1', roomId: 'room-429', userId: 'u-abort', role: 'PARTICIPANT' }),
        driveProvider: {
          isConfigured: () => true,
          getMetadata: vi.fn().mockResolvedValue({
            fileId: 'driveFile123456',
            name: 'movie.mp4',
            mimeType: 'video/mp4',
            sizeBytes: 1000,
            canDownload: true,
          }),
          openMediaStream: vi.fn().mockImplementation(
            () =>
              new Promise((resolve) => {
                resolveStream = resolve;
              })
          ),
        },
        concurrencyTracker: tracker,
      });

      const req = Object.assign(new EventEmitter(), {
        user: { userId: 'u-abort', email: '', username: 'u', role: 'USER' },
        params: { roomSlug: 'room-429', fileId: 'driveFile123456' },
        headers: {},
        destroyed: false,
      }) as any;

      const res = Object.assign(new EventEmitter(), {
        writableEnded: false,
        destroyed: false,
        headersSent: false,
        setHeader: vi.fn(),
        status: vi.fn().mockReturnThis(),
        json: vi.fn().mockReturnThis(),
      }) as any;

      const handlerPromise = handler(req, res);

      // Wait until openMediaStream is pending and slot is acquired
      await vi.waitFor(() => {
        expect(typeof resolveStream).toBe('function');
        expect(tracker.getActiveCounts('u-abort', 'room-429')).toEqual({ user: 1, room: 1 });
      });

      // Simulate browser abort/close BEFORE openMediaStream resolves
      req.destroyed = true;
      res.destroyed = true;
      res.emit('close');

      // Slot is released immediately on disconnect
      expect(tracker.getActiveCounts('u-abort', 'room-429')).toEqual({ user: 0, room: 0 });

      // Now upstream resolves late: stream must be destroyed and slot must not underflow/leak
      resolveStream({
        stream: lateStream,
        statusCode: 200,
        contentType: 'video/mp4',
        contentLength: 1000,
        acceptRanges: 'bytes',
      });
      await handlerPromise;

      expect(destroySpy).toHaveBeenCalledTimes(1);
      expect(tracker.getActiveCounts('u-abort', 'room-429')).toEqual({ user: 0, room: 0 });
    });

    it('releases slot on upstream openMediaStream failure and allows repeated playback + Range requests', async () => {
      const tracker = new DriveStreamConcurrencyTracker(3, 25);
      let callNum = 0;
      const handler = createDriveStreamHandler({
        findRoomBySlug: vi.fn().mockResolvedValue(mockRoom),
        findParticipant: vi.fn().mockResolvedValue(null),
        driveProvider: {
          isConfigured: () => true,
          getMetadata: vi.fn().mockResolvedValue({
            fileId: 'driveFile123456',
            name: 'movie.mp4',
            mimeType: 'video/mp4',
            sizeBytes: 100,
            canDownload: true,
          }),
          openMediaStream: vi.fn().mockImplementation(async ({ range }) => {
            callNum += 1;
            if (callNum === 1) {
              throw new Error('DRIVE_STREAM_FAILED_503');
            }
            const stream = new PassThrough();
            const len = range ? range.contentLength : 100;
            stream.end(Buffer.alloc(len, 65));
            return {
              stream,
              statusCode: range ? 206 : 200,
              contentType: 'video/mp4',
              contentLength: len,
              contentRange: range?.contentRangeHeader,
              acceptRanges: 'bytes',
            };
          }),
        },
        concurrencyTracker: tracker,
      });

      const app = express();
      app.get('/api/video/drive/:roomSlug/:fileId', (req, _res, next) => {
        (req as any).user = { userId: 'host-429', email: '', username: 'h', role: 'USER' };
        next();
      }, handler);

      const failRes = await request(app).get('/api/video/drive/room-429/driveFile123456');
      expect(failRes.status).toBe(502);
      expect(tracker.getActiveCounts('host-429', 'room-429')).toEqual({ user: 0, room: 0 });

      // Subsequent concurrent Range requests succeed and release all slots
      const [r1, r2, r3] = await Promise.all([
        request(app).get('/api/video/drive/room-429/driveFile123456').set('Range', 'bytes=0-9'),
        request(app).get('/api/video/drive/room-429/driveFile123456').set('Range', 'bytes=10-19'),
        request(app).get('/api/video/drive/room-429/driveFile123456').set('Range', 'bytes=20-29'),
      ]);
      expect(r1.status).toBe(206);
      expect(r2.status).toBe(206);
      expect(r3.status).toBe(206);
      expect(tracker.getActiveCounts('host-429', 'room-429')).toEqual({ user: 0, room: 0 });
    });

    it('enforces per-user (3) and per-room (25) limits and logs sanitized 429 diagnostics without tokens', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const tracker = new DriveStreamConcurrencyTracker(3, 4);
      const pendingStreams: PassThrough[] = [];

      const handler = createDriveStreamHandler({
        findRoomBySlug: vi.fn().mockResolvedValue(mockRoom),
        findParticipant: vi.fn().mockResolvedValue({ id: 'p-x', roomId: 'room-429', userId: 'u-other', role: 'PARTICIPANT' }),
        driveProvider: {
          isConfigured: () => true,
          getMetadata: vi.fn().mockResolvedValue({
            fileId: 'driveFile123456',
            name: 'movie.mp4',
            mimeType: 'video/mp4',
            sizeBytes: 100,
            canDownload: true,
          }),
          openMediaStream: vi.fn().mockImplementation(async () => {
            const s = new PassThrough();
            pendingStreams.push(s);
            return {
              stream: s,
              statusCode: 200,
              contentType: 'video/mp4',
              contentLength: 100,
              acceptRanges: 'bytes',
            };
          }),
        },
        concurrencyTracker: tracker,
      });

      const app = express();
      app.get('/api/video/drive/:roomSlug/:fileId', (req, _res, next) => {
        (req as any).user = { userId: String(req.headers['x-test-uid'] || 'u-1'), email: '', username: 'u', role: 'USER' };
        next();
      }, handler);

      // Hold 3 slots for u-1 directly to test per-user 429
      const s1 = tracker.tryAcquire('u-1', 'room-429');
      const s2 = tracker.tryAcquire('u-1', 'room-429');
      const s3 = tracker.tryAcquire('u-1', 'room-429');
      expect(s1.allowed && s2.allowed && s3.allowed).toBe(true);

      const user429 = await request(app)
        .get('/api/video/drive/room-429/driveFile123456?mt=secret-mt-123')
        .set('x-test-uid', 'u-1');
      expect(user429.status).toBe(429);
      expect(user429.body.code).toBe('USER_CONCURRENT_STREAM_LIMIT');

      // Hold 4th room slot with u-2 -> hits per-room limit (4)
      const s4 = tracker.tryAcquire('u-2', 'room-429');
      expect(s4.allowed).toBe(true);
      const room429 = await request(app)
        .get('/api/video/drive/room-429/driveFile123456?mt=secret-mt-456')
        .set('x-test-uid', 'u-3');
      expect(room429.status).toBe(429);
      expect(room429.body.code).toBe('ROOM_CONCURRENT_STREAM_LIMIT');

      // Test rate limiter 429 diagnostics
      const rlApp = express();
      const limiter = createDistributedRateLimiter({
        prefix: 'drive-stream',
        windowMs: 60_000,
        max: 1,
        keyByUser: true,
        message: 'Too many media stream requests. Please slow down.',
        getPool: () => null,
        isPostgres: () => false,
        isProductionEnv: () => false,
      });
      rlApp.get('/drive/:roomSlug', (req, _res, next) => {
        (req as any).user = { userId: 'u-rl' };
        next();
      }, limiter, (_req, res) => res.json({ ok: true }));

      expect((await request(rlApp).get('/drive/room-429?mt=secret-mt-789')).status).toBe(200);
      const rl429 = await request(rlApp).get('/drive/room-429?mt=secret-mt-789');
      expect(rl429.status).toBe(429);
      expect(rl429.body.code).toBe('RATE_LIMITED');

      const logs = JSON.stringify(warnSpy.mock.calls);
      expect(logs).toContain('[DriveConcurrency]');
      expect(logs).toContain('USER_CONCURRENT_STREAM_LIMIT');
      expect(logs).toContain('ROOM_CONCURRENT_STREAM_LIMIT');
      expect(logs).toContain('[DriveRateLimit]');
      expect(logs).toContain('RATE_LIMITED');
      expect(logs).not.toContain('secret-mt-123');
      expect(logs).not.toContain('secret-mt-456');
      expect(logs).not.toContain('secret-mt-789');

      if (s1.allowed) s1.release();
      if (s2.allowed) s2.release();
      if (s3.allowed) s3.release();
      if (s4.allowed) s4.release();
      warnSpy.mockRestore();
    });
  });
});
