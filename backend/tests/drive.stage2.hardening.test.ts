import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { EventEmitter } from 'events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { db } from '../src/database';
import { stateManager } from '../src/realtime/state.manager';
import { registerPlaybackHandlers } from '../src/realtime/handlers/playback.handler';
import { EncryptedDriveAuthorizationStore } from '../src/modules/video/drive.auth.store';
import { GoogleDriveOAuthService } from '../src/modules/video/drive.oauth.service';
import { GoogleDriveApiMediaProvider } from '../src/modules/video/drive.api.provider';
import {
  createDrivePlaybackTokenHandler,
  createDriveStreamHandler,
} from '../src/modules/video/drive.stream.controller';
import { Readable } from 'stream';
import { pipeDriveStreamToResponse } from '../src/modules/video/drive.provider';

describe('Phase 17.5.3 Stage 2: Backend Hardening', () => {
  const testHexKey = crypto.randomBytes(32).toString('hex');
  const origEnv = { ...process.env };

  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = 'test-client.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
    process.env.GOOGLE_REDIRECT_URI = 'http://localhost:8000/api/auth/google-drive/callback';
    process.env.DRIVE_TOKEN_ENCRYPTION_KEY = testHexKey;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...origEnv };
  });

  describe('1. CHANGE_VIDEO DB Persistence Ordering & Playback-Token Readiness', () => {
    it('awaits db.updateRoom before broadcasting SYNC_STATE so playback-token succeeds immediately', async () => {
      const host = await db.createUser({
        email: `s2host_${Date.now()}@example.test`,
        username: `S2Host_${Date.now()}`,
        passwordHash: 'hash',
        ageBand: 'AGE_18_PLUS',
        consentStatus: 'NOT_REQUIRED',
      });
      const room = await db.createRoom({
        name: 'Stage 2 Sync Room',
        ownerId: host.id,
      });
      await stateManager.getOrCreateRoomState(room.id, room.slug);

      const events: string[] = [];
      const origUpdateRoom = db.updateRoom.bind(db);
      vi.spyOn(db, 'updateRoom').mockImplementation(async (id, data) => {
        await new Promise((r) => setTimeout(r, 20));
        const res = await origUpdateRoom(id, data);
        events.push('db.updateRoom');
        return res;
      });
      vi.spyOn(db, 'createChatMessage').mockResolvedValue({ id: 'msg-1' } as any);

      const emittedSync: any[] = [];
      const ioMock = {
        to: () => ({
          emit: (event: string, payload: any) => {
            if (event === 'SYNC_STATE') {
              events.push('SYNC_STATE');
              emittedSync.push(payload);
            }
          },
        }),
      } as any;

      const socket = new EventEmitter() as any;
      socket.roomId = room.id;
      socket.roomSlug = room.slug;
      socket.user = { userId: host.id, username: host.username, role: 'USER' };
      registerPlaybackHandlers(ioMock, socket);

      const driveFileId = 'driveFile12345678';
      socket.emit('CHANGE_VIDEO', {
        videoUrl: `https://drive.google.com/file/d/${driveFileId}/view`,
      });

      await vi.waitFor(() => {
        expect(emittedSync).toHaveLength(1);
      });

      expect(events).toEqual(['db.updateRoom', 'SYNC_STATE']);
      expect(emittedSync[0].provider).toBe('GOOGLE_DRIVE');
      expect(emittedSync[0].videoId).toBe(driveFileId);

      // Immediately request playback token after SYNC_STATE
      const app = express();
      const tokenHandler = createDrivePlaybackTokenHandler({
        findRoomBySlug: db.findRoomBySlug.bind(db),
        findParticipant: db.findParticipant.bind(db),
        getMediaTokenSecret: () => 'stage2-test-media-secret-1234567890',
      });
      app.post('/api/video/drive/:roomSlug/:fileId/playback-token', (req, res, next) => {
        (req as any).user = { userId: host.id, email: host.email, username: host.username, role: 'USER' };
        return tokenHandler(req as any, res, next);
      });

      const tokenRes = await request(app).post(
        `/api/video/drive/${room.slug}/${driveFileId}/playback-token`
      );
      expect(tokenRes.status).toBe(200);
      expect(tokenRes.body.mediaToken).toBeTruthy();
    });

    it('does not mutate state or broadcast SYNC_STATE when db.updateRoom fails', async () => {
      const host = await db.createUser({
        email: `s2fail_${Date.now()}@example.test`,
        username: `S2Fail_${Date.now()}`,
        passwordHash: 'hash',
        ageBand: 'AGE_18_PLUS',
        consentStatus: 'NOT_REQUIRED',
      });
      const room = await db.createRoom({
        name: 'Stage 2 Fail Room',
        ownerId: host.id,
      });
      const initialState = await stateManager.getOrCreateRoomState(room.id, room.slug);
      const originalVideoId = initialState.videoId;

      vi.spyOn(db, 'updateRoom').mockRejectedValue(new Error('DB write failed'));

      const emittedSync: any[] = [];
      const emittedErrors: any[] = [];
      const ioMock = {
        to: () => ({
          emit: (event: string, payload: any) => {
            if (event === 'SYNC_STATE') emittedSync.push(payload);
          },
        }),
      } as any;

      const socket = new EventEmitter() as any;
      socket.roomId = room.id;
      socket.roomSlug = room.slug;
      socket.user = { userId: host.id, username: host.username, role: 'USER' };
      const origEmit = socket.emit.bind(socket);
      socket.emit = (event: string, ...args: any[]) => {
        if (event === 'ERROR') emittedErrors.push(args[0]);
        return origEmit(event, ...args);
      };
      registerPlaybackHandlers(ioMock, socket);

      socket.emit('CHANGE_VIDEO', {
        videoUrl: 'https://drive.google.com/file/d/driveFileFail99999/view',
      });

      await vi.waitFor(() => {
        expect(emittedErrors).toHaveLength(1);
      });

      expect(emittedSync).toHaveLength(0);
      expect(emittedErrors[0].message).toContain('DB write failed');
      expect((await stateManager.getOrCreateRoomState(room.id, room.slug)).videoId).toBe(
        originalVideoId
      );
    });

    it('emits ERROR and does not broadcast SYNC_STATE when db.updateRoom succeeds but stateManager.changeVideo throws', async () => {
      const host = await db.createUser({
        email: `s2smfail_${Date.now()}@example.test`,
        username: `S2SmFail_${Date.now()}`,
        passwordHash: 'hash',
        ageBand: 'AGE_18_PLUS',
        consentStatus: 'NOT_REQUIRED',
      });
      const room = await db.createRoom({
        name: 'Stage 2 StateManager Fail Room',
        ownerId: host.id,
      });

      vi.spyOn(stateManager, 'changeVideo').mockImplementation(() => {
        throw new Error('Room state not found.');
      });

      const emittedSync: any[] = [];
      const emittedErrors: any[] = [];
      const ioMock = {
        to: () => ({
          emit: (event: string, payload: any) => {
            if (event === 'SYNC_STATE') emittedSync.push(payload);
          },
        }),
      } as any;

      const socket = new EventEmitter() as any;
      socket.roomId = room.id;
      socket.roomSlug = room.slug;
      socket.user = { userId: host.id, username: host.username, role: 'USER' };
      const origEmit = socket.emit.bind(socket);
      socket.emit = (event: string, ...args: any[]) => {
        if (event === 'ERROR') emittedErrors.push(args[0]);
        return origEmit(event, ...args);
      };
      registerPlaybackHandlers(ioMock, socket);

      socket.emit('CHANGE_VIDEO', {
        videoUrl: 'https://drive.google.com/file/d/driveFileSmFail999/view',
      });

      await vi.waitFor(() => {
        expect(emittedErrors).toHaveLength(1);
      });
      expect(emittedSync).toHaveLength(0);
      expect(emittedErrors[0].message).toContain('Room state not found.');
    });
  });

  describe('2. Single Safe Google API 401 Retry & Refresh Deduplication', () => {
    it('retries once after 401 with single-flight token refresh and avoids refresh storms', async () => {
      const store = new EncryptedDriveAuthorizationStore(
        () => null,
        () => false,
        () => testHexKey
      );
      await store.saveTokensForHost({
        hostUserId: 'host-401',
        accessToken: 'stale-access-token',
        refreshToken: 'valid-refresh-token',
        expiresAt: Date.now() + 3600_000,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });

      let refreshCalls = 0;
      const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = String(url);
        if (urlStr.includes('oauth2.googleapis.com/token')) {
          refreshCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return new Response(
            JSON.stringify({ access_token: 'fresh-access-token', expires_in: 3600 }),
            { status: 200 }
          );
        }

        const auth = (init?.headers as Record<string, string>)?.Authorization;
        if (auth === 'Bearer stale-access-token') {
          return new Response('Unauthorized', { status: 401 });
        }
        return new Response(
          JSON.stringify({
            id: 'driveFile123456',
            name: 'movie.mp4',
            mimeType: 'video/mp4',
            size: '1024',
            capabilities: { canDownload: true },
          }),
          { status: 200 }
        );
      });

      const oauth = new GoogleDriveOAuthService(store, fetchMock as any);
      const provider = new GoogleDriveApiMediaProvider(oauth, fetchMock as any);

      // Concurrent metadata calls both hitting 401 must trigger only 1 refresh request
      const [m1, m2] = await Promise.all([
        provider.getMetadata('host-401', 'driveFile123456'),
        provider.getMetadata('host-401', 'driveFile123456'),
      ]);

      expect(refreshCalls).toBe(1);
      expect(m1.fileId).toBe('driveFile123456');
      expect(m2.fileId).toBe('driveFile123456');
    });

    it('stops after one 401 retry and throws HOST_DRIVE_AUTH_REQUIRED without looping', async () => {
      const store = new EncryptedDriveAuthorizationStore(
        () => null,
        () => false,
        () => testHexKey
      );
      await store.saveTokensForHost({
        hostUserId: 'host-loop',
        accessToken: 'bad-token-1',
        refreshToken: 'refresh-1',
        expiresAt: Date.now() + 3600_000,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });

      let driveCalls = 0;
      const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
        if (String(url).includes('oauth2.googleapis.com/token')) {
          return new Response(
            JSON.stringify({ access_token: 'bad-token-2', expires_in: 3600 }),
            { status: 200 }
          );
        }
        driveCalls += 1;
        return new Response('Unauthorized', { status: 401 });
      });

      const oauth = new GoogleDriveOAuthService(store, fetchMock as any);
      const provider = new GoogleDriveApiMediaProvider(oauth, fetchMock as any);

      await expect(provider.getMetadata('host-loop', 'driveFile123456')).rejects.toThrow(
        'HOST_DRIVE_AUTH_REQUIRED'
      );
      expect(driveCalls).toBe(2); // Initial attempt + 1 bounded retry
    });

    it('coalesces concurrent normal expiring refresh and forced refresh into a single token request', async () => {
      const store = new EncryptedDriveAuthorizationStore(
        () => null,
        () => false,
        () => testHexKey
      );
      await store.saveTokensForHost({
        hostUserId: 'host-overlap',
        accessToken: 'expiring-token',
        refreshToken: 'valid-refresh',
        expiresAt: Date.now() + 10_000, // Within 60s expiry buffer
        scope: 'https://www.googleapis.com/auth/drive.file',
      });

      let refreshCalls = 0;
      const fetchMock = vi.fn(async () => {
        refreshCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(
          JSON.stringify({ access_token: 'coalesced-fresh-token', expires_in: 3600 }),
          { status: 200 }
        );
      });

      const oauth = new GoogleDriveOAuthService(store, fetchMock as any);
      const [t1, t2] = await Promise.all([
        oauth.getValidAccessToken('host-overlap'),
        oauth.getValidAccessToken('host-overlap', { forceRefresh: true }),
      ]);

      expect(refreshCalls).toBe(1);
      expect(t1).toBe('coalesced-fresh-token');
      expect(t2).toBe('coalesced-fresh-token');
    });

    it('openMediaStream performs exactly one retry after a 401 and succeeds with refreshed token', async () => {
      const store = new EncryptedDriveAuthorizationStore(
        () => null,
        () => false,
        () => testHexKey
      );
      await store.saveTokensForHost({
        hostUserId: 'host-stream-401',
        accessToken: 'stale-stream-token',
        refreshToken: 'valid-refresh',
        expiresAt: Date.now() + 3600_000,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });

      let streamAttempts = 0;
      const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).includes('oauth2.googleapis.com/token')) {
          return new Response(
            JSON.stringify({ access_token: 'fresh-stream-token', expires_in: 3600 }),
            { status: 200 }
          );
        }
        streamAttempts += 1;
        const auth = (init?.headers as Record<string, string>)?.Authorization;
        if (auth === 'Bearer stale-stream-token') {
          return new Response('Unauthorized', { status: 401 });
        }
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('stream-ok'));
            controller.close();
          },
        });
        return new Response(body, {
          status: 206,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': '9',
            'Content-Range': 'bytes 0-8/100',
            'Accept-Ranges': 'bytes',
          },
        });
      });

      const oauth = new GoogleDriveOAuthService(store, fetchMock as any);
      const provider = new GoogleDriveApiMediaProvider(oauth, fetchMock as any);
      const res = await provider.openMediaStream({
        hostUserId: 'host-stream-401',
        fileId: 'driveFile123456',
      });

      expect(streamAttempts).toBe(2);
      expect(res.statusCode).toBe(206);
      res.stream.destroy();
    });
  });

  describe('3. Byte-Range, Accept-Ranges, Content-Length & Stream Cleanup Hardening', () => {
    const createAuthorizedStore = async (hostUserId: string) => {
      const store = new EncryptedDriveAuthorizationStore(
        () => null,
        () => false,
        () => testHexKey
      );
      await store.saveTokensForHost({
        hostUserId,
        accessToken: 'valid-token',
        refreshToken: 'valid-refresh',
        expiresAt: Date.now() + 3600_000,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });
      return store;
    };

    it('advertises Accept-Ranges: bytes on upstream 206 even when upstream omits Accept-Ranges', async () => {
      const store = await createAuthorizedStore('host-range-1');
      let forwardedRange: string | undefined;
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        forwardedRange = (init?.headers as Record<string, string>)?.Range;
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('0123456789'));
            controller.close();
          },
        });
        return new Response(body, {
          status: 206,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Range': 'bytes 100-109/5000',
            // Intentionally omit Accept-Ranges and Content-Length
          },
        });
      });

      const oauth = new GoogleDriveOAuthService(store, fetchMock as any);
      const provider = new GoogleDriveApiMediaProvider(oauth, fetchMock as any);
      const res = await provider.openMediaStream({
        hostUserId: 'host-range-1',
        fileId: 'driveFile123456',
        range: {
          valid: true,
          start: 100,
          end: 109,
          contentLength: 10,
          contentRangeHeader: 'bytes 100-109/5000',
        },
        expectedTotalSize: 5000,
      });

      expect(forwardedRange).toBe('bytes=100-109');
      expect(res.statusCode).toBe(206);
      expect(res.acceptRanges).toBe('bytes');
      expect(res.contentRange).toBe('bytes 100-109/5000');
      expect(res.contentLength).toBe(10); // Derived from Content-Range, never full 5000
      res.stream.destroy();
    });

    it('uses expectedTotalSize on HTTP 200 when upstream omits Content-Length and omits header when unknown', async () => {
      const store = await createAuthorizedStore('host-200-len');
      const fetchMock = vi.fn(async () => {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('hello'));
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'video/mp4' },
        });
      });

      const oauth = new GoogleDriveOAuthService(store, fetchMock as any);
      const provider = new GoogleDriveApiMediaProvider(oauth, fetchMock as any);

      const withKnownTotal = await provider.openMediaStream({
        hostUserId: 'host-200-len',
        fileId: 'driveFile123456',
        expectedTotalSize: 12345,
      });
      expect(withKnownTotal.contentLength).toBe(12345);
      expect(withKnownTotal.acceptRanges).toBe('bytes');
      withKnownTotal.stream.destroy();

      const withoutKnownTotal = await provider.openMediaStream({
        hostUserId: 'host-200-len',
        fileId: 'driveFile123456',
      });
      expect(withoutKnownTotal.contentLength).toBeUndefined();

      // Verify pipeDriveStreamToResponse omits Content-Length rather than sending 0
      const app = express();
      app.get('/stream', (req, res) => {
        pipeDriveStreamToResponse(req, res, withoutKnownTotal);
      });
      const httpRes = await request(app).get('/stream');
      expect(httpRes.status).toBe(200);
      expect(httpRes.headers['content-length']).toBeUndefined();
    });

    it('returns HTTP 416 for unsatisfiable Range requests without opening upstream stream', async () => {
      const openMediaStream = vi.fn();
      const handler = createDriveStreamHandler({
        findRoomBySlug: async () =>
          ({
            id: 'room-416',
            slug: 'room-416',
            ownerId: 'host-1',
            status: 'ACTIVE',
            currentProvider: 'GOOGLE_DRIVE',
            currentVideoId: 'driveFile123456',
          }) as any,
        findParticipant: async () => null,
        driveProvider: {
          isConfigured: () => true,
          getMetadata: async () => ({
            fileId: 'driveFile123456',
            name: 'test.mp4',
            mimeType: 'video/mp4',
            sizeBytes: 1000,
            canDownload: true,
          }),
          openMediaStream,
        },
      });

      const app = express();
      app.get('/api/video/drive/:roomSlug/:fileId', (req, res) => {
        (req as any).user = { userId: 'host-1', email: '', username: 'host', role: 'USER' };
        return handler(req as any, res);
      });

      const res = await request(app)
        .get('/api/video/drive/room-416/driveFile123456')
        .set('Range', 'bytes=5000-6000');

      expect(res.status).toBe(416);
      expect(res.headers['content-range']).toBe('bytes */1000');
      expect(openMediaStream).not.toHaveBeenCalled();
    });

    it('rejects empty and failed upstream responses and cleans up stream on error', async () => {
      const store = await createAuthorizedStore('host-err-1');
      const emptyFetch = vi.fn(async () => new Response(null, { status: 200 }));
      const providerEmpty = new GoogleDriveApiMediaProvider(
        new GoogleDriveOAuthService(store, emptyFetch as any),
        emptyFetch as any
      );
      await expect(
        providerEmpty.openMediaStream({ hostUserId: 'host-err-1', fileId: 'driveFile123456' })
      ).rejects.toThrow('DRIVE_EMPTY_STREAM');

      const failFetch = vi.fn(async () => new Response('Server Error', { status: 500 }));
      const providerFail = new GoogleDriveApiMediaProvider(
        new GoogleDriveOAuthService(store, failFetch as any),
        failFetch as any
      );
      await expect(
        providerFail.openMediaStream({ hostUserId: 'host-err-1', fileId: 'driveFile123456' })
      ).rejects.toThrow('DRIVE_STREAM_FAILED_500');

      const onFinalize = vi.fn();
      const failingStream = new Readable({
        read() {
          this.destroy(new Error('upstream-reset'));
        },
      });
      const app = express();
      app.get('/err-stream', (req, res) => {
        pipeDriveStreamToResponse(
          req,
          res,
          {
            stream: failingStream,
            statusCode: 200,
            contentType: 'video/mp4',
            contentLength: 100,
            acceptRanges: 'bytes',
          },
          onFinalize
        );
      });
      const errRes = await request(app).get('/err-stream');
      expect(errRes.status).toBe(502);
      expect(onFinalize).toHaveBeenCalledTimes(1);
    });
  });

  describe('4. Playback-Token Host Google Drive Authorization Hardening', () => {
    const createAuthStoreWithHost = async (hostUserId: string, opts?: { expiresAt?: number; refreshToken?: string }) => {
      const store = new EncryptedDriveAuthorizationStore(
        () => null,
        () => false,
        () => testHexKey
      );
      await store.saveTokensForHost({
        hostUserId,
        accessToken: 'host-access-token',
        refreshToken: opts?.refreshToken,
        expiresAt: opts?.expiresAt ?? Date.now() + 3600_000,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });
      return store;
    };

    const buildApp = (opts: {
      requestUserId: string;
      roomOwnerId: string;
      isParticipant?: boolean;
      currentProvider?: string;
      currentVideoId?: string;
      authStore: EncryptedDriveAuthorizationStore;
    }) => {
      const app = express();
      const handler = createDrivePlaybackTokenHandler({
        findRoomBySlug: async () =>
          ({
            id: 'room-auth-1',
            slug: 'room-auth-1',
            ownerId: opts.roomOwnerId,
            status: 'ACTIVE',
            currentProvider: opts.currentProvider ?? 'GOOGLE_DRIVE',
            currentVideoId: opts.currentVideoId ?? 'driveFile123456',
          }) as any,
        findParticipant: async (_roomId, uid) =>
          opts.isParticipant && uid === opts.requestUserId ? ({ id: 'part-1', userId: uid } as any) : null,
        authStore: opts.authStore,
        getMediaTokenSecret: () => 'phase6-test-media-secret-1234567890',
      });
      app.post('/api/video/drive/:roomSlug/:fileId/playback-token', (req, res, next) => {
        (req as any).user = { userId: opts.requestUserId, email: '', username: 'u', role: 'USER' };
        return handler(req as any, res, next);
      });
      return app;
    };

    it('issues mediaToken when room host has valid Drive authorization', async () => {
      const store = await createAuthStoreWithHost('host-ok', { refreshToken: 'ref-1' });
      const app = buildApp({ requestUserId: 'host-ok', roomOwnerId: 'host-ok', authStore: store });
      const res = await request(app).post('/api/video/drive/room-auth-1/driveFile123456/playback-token');
      expect(res.status).toBe(200);
      expect(res.body.mediaToken).toBeTruthy();
      expect(JSON.stringify(res.body)).not.toContain('host-access-token');
    });

    it('returns 403 HOST_DRIVE_AUTH_REQUIRED when host lacks Drive authorization, even if participant has one', async () => {
      const store = await createAuthStoreWithHost('participant-1', { refreshToken: 'ref-p' });
      const app = buildApp({
        requestUserId: 'participant-1',
        roomOwnerId: 'host-missing',
        isParticipant: true,
        authStore: store,
      });
      const res = await request(app).post('/api/video/drive/room-auth-1/driveFile123456/playback-token');
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('HOST_DRIVE_AUTH_REQUIRED');
    });

    it('rejects non-member access, incorrect pinned fileId, and expired host authorization without refresh token', async () => {
      const emptyStore = new EncryptedDriveAuthorizationStore(() => null, () => false, () => testHexKey);
      const nonMemberApp = buildApp({
        requestUserId: 'stranger-1',
        roomOwnerId: 'host-1',
        isParticipant: false,
        authStore: emptyStore,
      });
      const nonMemberRes = await request(nonMemberApp).post(
        '/api/video/drive/room-auth-1/driveFile123456/playback-token'
      );
      expect(nonMemberRes.status).toBe(403);
      expect(nonMemberRes.body.code).toBe('FORBIDDEN');

      const wrongFileApp = buildApp({
        requestUserId: 'host-1',
        roomOwnerId: 'host-1',
        currentVideoId: 'otherFile999999',
        authStore: emptyStore,
      });
      const wrongFileRes = await request(wrongFileApp).post(
        '/api/video/drive/room-auth-1/driveFile123456/playback-token'
      );
      expect(wrongFileRes.status).toBe(403);
      expect(wrongFileRes.body.code).toBe('UNAUTHORIZED_FILE');

      const expiredStore = await createAuthStoreWithHost('host-expired', {
        expiresAt: Date.now() - 10_000,
        refreshToken: undefined,
      });
      const expiredApp = buildApp({
        requestUserId: 'host-expired',
        roomOwnerId: 'host-expired',
        authStore: expiredStore,
      });
      const expiredRes = await request(expiredApp).post(
        '/api/video/drive/room-auth-1/driveFile123456/playback-token'
      );
      expect(expiredRes.status).toBe(403);
      expect(expiredRes.body.code).toBe('HOST_DRIVE_AUTH_REQUIRED');
    });
  });

  describe('5. Phase 17.5.4.1: Sanitized Diagnostic Logging & Error Observability', () => {
    const createAuthorizedStore = async (hostUserId: string) => {
      const store = new EncryptedDriveAuthorizationStore(
        () => null,
        () => false,
        () => testHexKey
      );
      await store.saveTokensForHost({
        hostUserId,
        accessToken: 'super-secret-access-token-xyz',
        refreshToken: 'super-secret-refresh-token-xyz',
        expiresAt: Date.now() + 3600_000,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });
      return store;
    };

    it('logs safe Google 403 reason and 404 status without leaking tokens or full error messages', async () => {
      const store = await createAuthorizedStore('host-diag-1');
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const fetch403 = vi.fn(async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 403,
              message: 'Sensitive email user@example.com or token leak test',
              errors: [{ reason: 'appNotAuthorizedToFile' }],
            },
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        )
      );
      const p403 = new GoogleDriveApiMediaProvider(
        new GoogleDriveOAuthService(store, fetch403 as any),
        fetch403 as any
      );
      await expect(p403.getMetadata('host-diag-1', 'driveFile123456')).rejects.toThrow(
        'DRIVE_METADATA_FAILED_403'
      );

      const fetch404 = vi.fn(async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 404,
              errors: [{ reason: 'notFound' }],
            },
          }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        )
      );
      const p404 = new GoogleDriveApiMediaProvider(
        new GoogleDriveOAuthService(store, fetch404 as any),
        fetch404 as any
      );
      await expect(
        p404.openMediaStream({ hostUserId: 'host-diag-1', fileId: 'driveFile123456' })
      ).rejects.toThrow('DRIVE_STREAM_FAILED_404');

      const serialized = JSON.stringify(errSpy.mock.calls);
      expect(serialized).toContain('appNotAuthorizedToFile');
      expect(serialized).toContain('notFound');
      expect(serialized).toContain('"upstreamStatus":403');
      expect(serialized).toContain('"upstreamStatus":404');
      expect(serialized).not.toContain('super-secret-access-token-xyz');
      expect(serialized).not.toContain('super-secret-refresh-token-xyz');
      expect(serialized).not.toContain('user@example.com');
    });

    it('distinguishes 401 token refresh failures, network errors, empty streams, and pre-header stream errors', async () => {
      const store = new EncryptedDriveAuthorizationStore(
        () => null,
        () => false,
        () => testHexKey
      );
      await store.saveTokensForHost({
        hostUserId: 'host-diag-2',
        accessToken: 'expired-access-token-xyz',
        refreshToken: 'secret-refresh-token-xyz',
        expiresAt: Date.now() - 10_000,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const refresh401Fetch = vi.fn(async () =>
        new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 401 })
      );
      const oauth = new GoogleDriveOAuthService(store, refresh401Fetch as any);
      await expect(oauth.getValidAccessToken('host-diag-2')).rejects.toThrow(
        'HOST_DRIVE_AUTH_REQUIRED'
      );

      // Re-save valid token for network/empty/stream-pipe checks
      await store.saveTokensForHost({
        hostUserId: 'host-diag-2',
        accessToken: 'valid-access-token-xyz',
        refreshToken: 'secret-refresh-token-xyz',
        expiresAt: Date.now() + 3600_000,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });

      const netErrFetch = vi.fn(async () => {
        const err: any = new TypeError('fetch failed');
        err.cause = { code: 'ECONNRESET' };
        throw err;
      });
      const pNet = new GoogleDriveApiMediaProvider(
        new GoogleDriveOAuthService(store, netErrFetch as any),
        netErrFetch as any
      );
      await expect(pNet.getMetadata('host-diag-2', 'driveFile123456')).rejects.toThrow('fetch failed');

      const emptyFetch = vi.fn(async () => new Response(null, { status: 200 }));
      const pEmpty = new GoogleDriveApiMediaProvider(
        new GoogleDriveOAuthService(store, emptyFetch as any),
        emptyFetch as any
      );
      await expect(
        pEmpty.openMediaStream({ hostUserId: 'host-diag-2', fileId: 'driveFile123456' })
      ).rejects.toThrow('DRIVE_EMPTY_STREAM');

      // Pre-header stream error + controller 502 mapping
      const app = express();
      const handler = createDriveStreamHandler({
        findRoomBySlug: async () =>
          ({
            id: 'r-diag',
            slug: 'r-diag',
            ownerId: 'host-diag-2',
            status: 'ACTIVE',
            currentProvider: 'GOOGLE_DRIVE',
            currentVideoId: 'driveFile123456',
          }) as any,
        findParticipant: async () => null,
        driveProvider: pNet,
      });
      app.get('/api/video/drive/:roomSlug/:fileId', (req, res) => {
        (req as any).user = { userId: 'host-diag-2', email: '', username: 'h', role: 'USER' };
        return handler(req as any, res);
      });
      const res502 = await request(app).get('/api/video/drive/r-diag/driveFile123456');
      expect(res502.status).toBe(502);
      expect(res502.body.code).toBe('DRIVE_UPSTREAM_ERROR');

      const failingStream = new Readable({
        read() {
          this.destroy(new Error('pre-header-reset'));
        },
      });
      const pipeApp = express();
      pipeApp.get('/pipe-err', (req, res) => {
        pipeDriveStreamToResponse(req, res, {
          stream: failingStream,
          statusCode: 200,
          contentType: 'video/mp4',
          contentLength: 100,
          acceptRanges: 'bytes',
        });
      });
      const pipeRes = await request(pipeApp).get('/pipe-err');
      expect(pipeRes.status).toBe(502);

      const serialized = JSON.stringify(errSpy.mock.calls);
      expect(serialized).toContain('"operation":"token_refresh"');
      expect(serialized).toContain('invalid_grant');
      expect(serialized).toContain('"networkError":true');
      expect(serialized).toContain('"emptyBody":true');
      expect(serialized).toContain('"preHeaderStreamError":true');
      expect(serialized).not.toContain('expired-access-token-xyz');
      expect(serialized).not.toContain('secret-refresh-token-xyz');
      expect(serialized).not.toContain('valid-access-token-xyz');
      expect(serialized).not.toContain('test-secret');
    });
  });
});
