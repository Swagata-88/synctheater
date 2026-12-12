import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  decryptSecret,
  encryptSecret,
  parseEncryptionKey,
  redactMediaTokenFromUrl,
  signDriveMediaToken,
  verifyDriveMediaToken,
} from '../src/modules/video/drive.crypto';
import { EncryptedDriveAuthorizationStore } from '../src/modules/video/drive.auth.store';
import { GoogleDriveOAuthService } from '../src/modules/video/drive.oauth.service';
import { GoogleDriveApiMediaProvider } from '../src/modules/video/drive.api.provider';
import {
  authenticateDriveMediaRequest,
  createDrivePlaybackTokenHandler,
} from '../src/modules/video/drive.stream.controller';

describe('Phase 17 Stage 4.2: Google Drive OAuth Foundation & Security', () => {
  const testHexKey = crypto.randomBytes(32).toString('hex');
  const origEnv = { ...process.env };

  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
    process.env.GOOGLE_REDIRECT_URI = 'http://localhost:8000/api/auth/google-drive/callback';
    process.env.DRIVE_TOKEN_ENCRYPTION_KEY = testHexKey;
  });

  afterEach(() => {
    process.env = { ...origEnv };
  });

  describe('AES-256-GCM Encryption & Scoped Media Token', () => {
    it('encrypts with fresh random 12-byte IVs and rejects tampered payloads or wrong keys', () => {
      const key = parseEncryptionKey(testHexKey);
      const c1 = encryptSecret('ya29.secret-access-token', key);
      const c2 = encryptSecret('ya29.secret-access-token', key);

      expect(c1).not.toBe(c2);
      expect(c1).not.toContain('ya29.secret-access-token');
      expect(decryptSecret(c1, key)).toBe('ya29.secret-access-token');

      const parts = c1.split(':');
      parts[3] = Buffer.from('tampered').toString('base64');
      expect(() => decryptSecret(parts.join(':'), key)).toThrow();

      const wrongKey = crypto.randomBytes(32);
      expect(() => decryptSecret(c1, wrongKey)).toThrow();
    });

    it('rejects invalid encryption key lengths', () => {
      expect(() => parseEncryptionKey('short')).toThrow();
      expect(() => parseEncryptionKey('')).toThrow();
    });

    it('signs, verifies, and scopes drive media tokens and redacts URLs for logging', () => {
      const secret = 'media-signing-secret';
      const token = signDriveMediaToken(
        { userId: 'user-1', roomSlug: 'room-a', fileId: 'driveFile12345', ttlSeconds: 120 },
        secret
      );

      const valid = verifyDriveMediaToken(
        token,
        { roomSlug: 'room-a', fileId: 'driveFile12345' },
        secret
      );
      expect(valid?.userId).toBe('user-1');

      // Rejects cross-room or cross-file replay
      expect(
        verifyDriveMediaToken(token, { roomSlug: 'room-b', fileId: 'driveFile12345' }, secret)
      ).toBeNull();
      expect(
        verifyDriveMediaToken(token, { roomSlug: 'room-a', fileId: 'otherFile99999' }, secret)
      ).toBeNull();

      // Redacts mt query param
      expect(
        redactMediaTokenFromUrl(`/api/video/drive/room-a/driveFile12345?mt=${token}`)
      ).toBe('/api/video/drive/room-a/driveFile12345?mt=[REDACTED]');
    });
  });

  describe('EncryptedDriveAuthorizationStore', () => {
    it('encrypts tokens at rest, preserves refreshToken on access refresh, and revokes cleanly', async () => {
      const store = new EncryptedDriveAuthorizationStore(
        () => null,
        () => false,
        () => testHexKey
      );

      await store.saveTokensForHost({
        hostUserId: 'host-1',
        accessToken: 'access-1',
        refreshToken: 'refresh-1',
        expiresAt: Date.now() + 3600_000,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });

      const loaded = await store.getTokensForHost('host-1');
      expect(loaded?.accessToken).toBe('access-1');
      expect(loaded?.refreshToken).toBe('refresh-1');

      // Access token refresh without new refreshToken preserves existing refreshToken
      await store.saveTokensForHost({
        hostUserId: 'host-1',
        accessToken: 'access-2',
        expiresAt: Date.now() + 3600_000,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });
      const updated = await store.getTokensForHost('host-1');
      expect(updated?.accessToken).toBe('access-2');
      expect(updated?.refreshToken).toBe('refresh-1');

      await store.revokeTokensForHost('host-1');
      expect(await store.getTokensForHost('host-1')).toBeNull();
    });
  });

  describe('GoogleDriveOAuthService (PKCE, single-use state, refresh, invalid_grant, revocation)', () => {
    it('completes PKCE authorization-code flow, rejects replayed state, refreshes, and revokes', async () => {
      const store = new EncryptedDriveAuthorizationStore(
        () => null,
        () => false,
        () => testHexKey
      );

      const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = String(url);
        if (urlStr.includes('oauth2.googleapis.com/token')) {
          const bodyStr = String(init?.body || '');
          if (bodyStr.includes('grant_type=authorization_code')) {
            expect(bodyStr).toContain('code_verifier=');
            return new Response(
              JSON.stringify({
                access_token: 'access-initial',
                refresh_token: 'refresh-initial',
                expires_in: 3600,
                scope: 'https://www.googleapis.com/auth/drive.file',
              }),
              { status: 200 }
            );
          }
          if (bodyStr.includes('grant_type=refresh_token')) {
            return new Response(
              JSON.stringify({
                access_token: 'access-refreshed',
                expires_in: 3600,
              }),
              { status: 200 }
            );
          }
        }
        if (urlStr.includes('oauth2.googleapis.com/revoke')) {
          return new Response('', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      });

      const oauth = new GoogleDriveOAuthService(store, fetchMock as any);
      const { authorizationUrl, state } = await oauth.createAuthorizationRequest('host-42');
      expect(authorizationUrl).toContain('code_challenge_method=S256');
      expect(authorizationUrl).toContain('access_type=offline');
      expect(authorizationUrl).toContain('drive.file');

      const cbResult = await oauth.handleOAuthCallback({ code: 'auth-code-123', state });
      expect(cbResult.userId).toBe('host-42');

      // Single-use state replay must fail
      await expect(
        oauth.handleOAuthCallback({ code: 'auth-code-123', state })
      ).rejects.toThrow('INVALID_OR_EXPIRED_OAUTH_STATE');

      // Connection status never exposes tokens
      const status = await oauth.getConnectionStatus('host-42');
      expect(status).toEqual({
        configured: true,
        connected: true,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });

      // Force near-expiry to trigger refresh
      await store.saveTokensForHost({
        hostUserId: 'host-42',
        accessToken: 'access-expiring',
        refreshToken: 'refresh-initial',
        expiresAt: Date.now() + 10_000, // within 60s safety buffer
        scope: 'https://www.googleapis.com/auth/drive.file',
      });

      const refreshed = await oauth.getValidAccessToken('host-42');
      expect(refreshed).toBe('access-refreshed');

      // Disconnect calls revoke and deletes tokens
      await oauth.disconnect('host-42');
      expect(await oauth.getConnectionStatus('host-42')).toEqual({
        configured: true,
        connected: false,
      });
    });

    it('clears stored tokens when refresh fails with invalid_grant', async () => {
      const store = new EncryptedDriveAuthorizationStore(
        () => null,
        () => false,
        () => testHexKey
      );
      await store.saveTokensForHost({
        hostUserId: 'host-revoked',
        accessToken: 'expired-access',
        refreshToken: 'revoked-refresh',
        expiresAt: Date.now() - 1000,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });

      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
      );
      const oauth = new GoogleDriveOAuthService(store, fetchMock as any);

      await expect(oauth.getValidAccessToken('host-revoked')).rejects.toThrow(
        'HOST_DRIVE_AUTH_REQUIRED'
      );
      expect(await store.getTokensForHost('host-revoked')).toBeNull();
    });
  });

  describe('GoogleDriveApiMediaProvider & Scoped Media Auth Middleware', () => {
    it('verifies canDownload and forwards Range headers to Google Drive alt=media', async () => {
      const store = new EncryptedDriveAuthorizationStore(
        () => null,
        () => false,
        () => testHexKey
      );
      await store.saveTokensForHost({
        hostUserId: 'host-1',
        accessToken: 'host-access-token',
        refreshToken: 'host-refresh-token',
        expiresAt: Date.now() + 3600_000,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });

      const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = String(url);
        if (urlStr.includes('fields=')) {
          return new Response(
            JSON.stringify({
              id: 'driveFile12345',
              name: 'test.mp4',
              mimeType: 'video/mp4',
              size: '100',
              capabilities: { canDownload: true },
            }),
            { status: 200 }
          );
        }
        const headers = (init?.headers || {}) as Record<string, string>;
        expect(headers.Authorization).toBe('Bearer host-access-token');
        expect(headers.Range).toBe('bytes=0-9');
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
            'Content-Length': '10',
            'Content-Range': 'bytes 0-9/100',
            'Accept-Ranges': 'bytes',
          },
        });
      });

      const oauth = new GoogleDriveOAuthService(store, fetchMock as any);
      const provider = new GoogleDriveApiMediaProvider(oauth, fetchMock as any);

      const meta = await provider.getMetadata('host-1', 'driveFile12345');
      expect(meta.canDownload).toBe(true);
      expect(meta.sizeBytes).toBe(100);

      const streamRes = await provider.openMediaStream({
        hostUserId: 'host-1',
        fileId: 'driveFile12345',
        range: {
          valid: true,
          start: 0,
          end: 9,
          contentLength: 10,
          contentRangeHeader: 'bytes 0-9/100',
        },
      });
      expect(streamRes.statusCode).toBe(206);
      expect(streamRes.contentRange).toBe('bytes 0-9/100');
      streamRes.stream.destroy();
    });

    it('issues scoped playback token for room members and enforces room/file pinning on stream auth', async () => {
      const app = express();
      const secret = 'test-media-secret';
      const room = {
        id: 'room-1',
        slug: 'cinema-one',
        name: 'Cinema One',
        privacy: 'PRIVATE' as const,
        maxCapacity: 25,
        ownerId: 'host-1',
        currentVideoId: 'driveFile12345',
        currentVideoUrl: 'https://drive.google.com/file/d/driveFile12345/view',
        currentProvider: 'GOOGLE_DRIVE' as const,
        status: 'ACTIVE' as const,
        createdAt: new Date(),
      };

      const tokenHandler = createDrivePlaybackTokenHandler({
        findRoomBySlug: vi.fn().mockResolvedValue(room),
        findParticipant: vi.fn().mockResolvedValue({
          id: 'p-1',
          roomId: 'room-1',
          userId: 'guest-1',
          role: 'PARTICIPANT',
        }),
        getMediaTokenSecret: () => secret,
      });

      app.post('/api/video/drive/:roomSlug/:fileId/playback-token', (req, res, next) => {
        (req as any).user = { userId: 'guest-1', email: '', username: 'guest', role: 'USER' };
        return tokenHandler(req as any, res).catch(next);
      });

      app.get(
        '/api/video/drive/:roomSlug/:fileId',
        (req, res, next) => authenticateDriveMediaRequest(req as any, res, next, () => secret),
        (req, res) => res.json({ authenticatedUserId: (req as any).user.userId })
      );

      const tokenRes = await request(app).post(
        '/api/video/drive/cinema-one/driveFile12345/playback-token'
      );
      expect(tokenRes.status).toBe(200);
      expect(tokenRes.body.mediaToken).toBeTruthy();

      const okRes = await request(app).get(
        `/api/video/drive/cinema-one/driveFile12345?mt=${encodeURIComponent(tokenRes.body.mediaToken)}`
      );
      expect(okRes.status).toBe(200);
      expect(okRes.body.authenticatedUserId).toBe('guest-1');

      // Replay in different room or different file must be rejected with 401
      const wrongRoomRes = await request(app).get(
        `/api/video/drive/other-room/driveFile12345?mt=${encodeURIComponent(tokenRes.body.mediaToken)}`
      );
      expect(wrongRoomRes.status).toBe(401);
    });
  });
});
