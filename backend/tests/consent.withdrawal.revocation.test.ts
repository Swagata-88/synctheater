import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'http';
import express from 'express';
import request from 'supertest';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import { Readable } from 'stream';
import { authRouter } from '../src/modules/auth/auth.controller';
import { authService } from '../src/modules/auth/auth.service';
import { roomsRouter } from '../src/modules/rooms/rooms.controller';
import { livekitRouter } from '../src/modules/livekit/livekit.controller';
import { videoRouter } from '../src/modules/video/video.controller';
import { registerSocketGateway } from '../src/realtime/socket.gateway';
import { googleDriveOAuthService, GoogleDriveOAuthService } from '../src/modules/video/drive.oauth.service';
import { driveAuthStore } from '../src/modules/video/drive.auth.store';
import { signDriveMediaToken } from '../src/modules/video/drive.crypto';
import {
  authenticateDriveMediaRequest,
  createDriveStreamHandler,
} from '../src/modules/video/drive.stream.controller';
import { db } from '../src/database';
import { GuardianVerificationProvider } from '../src/modules/auth/age.service';

function makeDobYearsAgo(years: number, now = new Date()): string {
  const y = now.getUTCFullYear() - years;
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

describe('Phase 19.2B (F-02): Guardian Consent Withdrawal & Complete Revocation', () => {
  let suffix = 0;

  beforeEach(() => {
    suffix += 1;
    vi.restoreAllMocks();
    process.env.DRIVE_TOKEN_ENCRYPTION_KEY =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.DRIVE_MEDIA_TOKEN_SECRET = 'test-media-token-secret-at-least-32-chars!!';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('revokes upstream Google OAuth credentials on withdrawal and reports partial failure accurately when Google revoke fails', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const customOAuth = new GoogleDriveOAuthService(driveAuthStore, fetchMock as any);

    await driveAuthStore.saveTokensForHost({
      hostUserId: 'host-revoke-1',
      accessToken: 'ya29.secret-access',
      refreshToken: '1//secret-refresh',
      expiresAt: Date.now() + 3600_000,
      scope: 'https://www.googleapis.com/auth/drive.file',
    });

    const okResult = await customOAuth.disconnect('host-revoke-1');
    expect(okResult).toEqual({
      hadStoredTokens: true,
      localTokensDeleted: true,
      upstreamRevoked: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://oauth2.googleapis.com/revoke');
    expect(await driveAuthStore.getTokensForHost('host-revoke-1')).toBeNull();

    // Upstream failure still deletes local tokens and reports upstreamRevoked: false
    const failFetch = vi.fn().mockResolvedValue(new Response(null, { status: 500 }));
    const failingOAuth = new GoogleDriveOAuthService(driveAuthStore, failFetch as any);
    await driveAuthStore.saveTokensForHost({
      hostUserId: 'host-revoke-2',
      accessToken: 'ya29.secret-access-2',
      refreshToken: '1//secret-refresh-2',
      expiresAt: Date.now() + 3600_000,
      scope: 'https://www.googleapis.com/auth/drive.file',
    });

    const failResult = await failingOAuth.disconnect('host-revoke-2');
    expect(failResult).toEqual({
      hadStoredTokens: true,
      localTokensDeleted: true,
      upstreamRevoked: false,
    });
    expect(await driveAuthStore.getTokensForHost('host-revoke-2')).toBeNull();
  });

  it('invalidates JWTs, login, Drive upstream tokens, and records partial-failure state idempotently on withdrawal', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRouter);
    app.use('/api/rooms', roomsRouter);
    app.use('/api/livekit', livekitRouter);

    const email = `withdraw17_${suffix}_${Date.now()}@example.com`;
    const reg = await request(app).post('/api/auth/register').send({
      email,
      username: `wd17_${suffix}_${Date.now()}`.slice(0, 24),
      password: 'Password123!',
      dateOfBirth: makeDobYearsAgo(17),
      guardianEmail: `g_wd17_${suffix}_${Date.now()}@example.com`,
    });
    expect(reg.status).toBe(201);

    const mockProvider: GuardianVerificationProvider = {
      providerId: 'MOCK_RULE10',
      async verifyGuardianIdentityAndRelationship() {
        return { verified: true, providerRef: 'ref-1' };
      },
    };
    await authService.verifyGuardianConsentWithProvider(reg.body.user.id, mockProvider, {});

    // Verify existing JWT works before withdrawal
    const meBefore = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${reg.body.token}`);
    expect(meBefore.status).toBe(200);

    // Seed Drive token and simulate upstream revocation failure
    await driveAuthStore.saveTokensForHost({
      hostUserId: reg.body.user.id,
      accessToken: 'acc-tok',
      refreshToken: 'ref-tok',
      expiresAt: Date.now() + 3600_000,
      scope: 'https://www.googleapis.com/auth/drive.file',
    });
    vi.spyOn(googleDriveOAuthService, 'disconnect').mockResolvedValueOnce({
      hadStoredTokens: true,
      localTokensDeleted: true,
      upstreamRevoked: false,
    });

    const withdrawRes = await request(app)
      .post('/api/auth/guardian-consent/withdraw')
      .send({ token: reg.body.guardianWithdrawalToken });

    expect(withdrawRes.status).toBe(200);
    expect(withdrawRes.body.consentStatus).toBe('WITHDRAWN');
    expect(withdrawRes.body.consentWithdrawalRecorded).toBe(true);
    expect(withdrawRes.body.localAccessBlocked).toBe(true);
    expect(withdrawRes.body.storedCredentialsInvalidated).toBe(true);
    expect(withdrawRes.body.upstreamCredentialsRevoked).toBe(false);
    expect(withdrawRes.body.remainingActionsPending).toContain('google_drive_upstream_revocation');
    expect(withdrawRes.body.remainingActionsPending).toContain(
      'livekit_active_token_ttl_not_remotely_revoked'
    );

    // Duplicate withdrawal request is idempotent
    const dupRes = await request(app)
      .post('/api/auth/guardian-consent/withdraw')
      .send({ token: reg.body.guardianWithdrawalToken });
    expect(dupRes.status).toBe(200);
    expect(dupRes.body.consentStatus).toBe('WITHDRAWN');

    // Previously issued JWT is immediately blocked across authenticated endpoints
    const meAfter = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${reg.body.token}`);
    expect(meAfter.status).toBe(403);
    expect(meAfter.body.code).toBe('GUARDIAN_CONSENT_WITHDRAWN');

    const myRoomsAfter = await request(app)
      .get('/api/rooms/my')
      .set('Authorization', `Bearer ${reg.body.token}`);
    expect(myRoomsAfter.status).toBe(403);
    expect(myRoomsAfter.body.code).toBe('GUARDIAN_CONSENT_WITHDRAWN');

    const livekitAfter = await request(app)
      .get('/api/livekit/token?room=some-room')
      .set('Authorization', `Bearer ${reg.body.token}`);
    expect(livekitAfter.status).toBe(403);
    expect(livekitAfter.body.code).toBe('GUARDIAN_CONSENT_WITHDRAWN');

    // New login is rejected
    const loginAfter = await request(app).post('/api/auth/login').send({
      identifier: email,
      password: 'Password123!',
    });
    expect(loginAfter.status).toBe(401);
  });

  it('re-verifies consent eligibility in driveStreamHandler for ?mt= tokens and fails closed on DB error', async () => {
    const secret = 'test-media-secret-32-characters-min';
    const room = {
      id: 'room-stream-1',
      slug: 'stream-room',
      ownerId: 'host-adult-1',
      status: 'ACTIVE',
      currentProvider: 'GOOGLE_DRIVE',
      currentVideoId: 'driveFile123456',
    } as any;

    let currentUserRecord: any = {
      id: 'viewer-1',
      ageBand: 'AGE_18_PLUS',
      consentStatus: 'NOT_REQUIRED',
    };
    let shouldThrowDb = false;

    const handler = createDriveStreamHandler({
      findRoomBySlug: async () => room,
      findParticipant: async () => ({ id: 'part-1', userId: 'viewer-1' } as any),
      findUserById: async (uid: string) => {
        if (shouldThrowDb) throw new Error('DB connection lost');
        if (uid === 'host-adult-1') {
          return { id: 'host-adult-1', ageBand: 'AGE_18_PLUS', consentStatus: 'NOT_REQUIRED' } as any;
        }
        return currentUserRecord;
      },
      driveProvider: {
        isConfigured: () => true,
        getMetadata: async () => ({
          fileId: 'driveFile123456',
          name: 'movie.mp4',
          mimeType: 'video/mp4',
          sizeBytes: 11,
          canDownload: true,
        }),
        openMediaStream: async () => ({
          stream: Readable.from(Buffer.from('hello-video')),
          statusCode: 200,
          contentType: 'video/mp4',
          contentLength: 11,
          acceptRanges: 'bytes',
        }),
      },
    });

    const app = express();
    app.get(
      '/api/video/drive/:roomSlug/:fileId',
      (req, res, next) => authenticateDriveMediaRequest(req as any, res, next, () => secret),
      handler as any
    );

    const validMt = signDriveMediaToken(
      { userId: 'viewer-1', roomSlug: 'stream-room', fileId: 'driveFile123456', ttlSeconds: 600 },
      secret
    );

    // 1. Eligible user streams successfully
    const okRes = await request(app).get(`/api/video/drive/stream-room/driveFile123456?mt=${validMt}`);
    expect(okRes.status).toBe(200);

    // 2. Withdrawn user with previously issued valid ?mt= token is blocked (403)
    currentUserRecord = { id: 'viewer-1', ageBand: 'AGE_16_17', consentStatus: 'WITHDRAWN' };
    const withdrawnRes = await request(app).get(`/api/video/drive/stream-room/driveFile123456?mt=${validMt}`);
    expect(withdrawnRes.status).toBe(403);
    expect(withdrawnRes.body.code).toBe('GUARDIAN_CONSENT_WITHDRAWN');

    // 3. Restricted PENDING_GUARDIAN user is blocked (403)
    currentUserRecord = { id: 'viewer-1', ageBand: 'AGE_16_17', consentStatus: 'PENDING_GUARDIAN' };
    const pendingRes = await request(app).get(`/api/video/drive/stream-room/driveFile123456?mt=${validMt}`);
    expect(pendingRes.status).toBe(403);
    expect(pendingRes.body.code).toBe('GUARDIAN_CONSENT_REQUIRED');

    // 4. DB failure fails closed (503)
    shouldThrowDb = true;
    const dbErrRes = await request(app).get(`/api/video/drive/stream-room/driveFile123456?mt=${validMt}`);
    expect(dbErrRes.status).toBe(503);
    expect(dbErrRes.body.code).toBe('SERVICE_UNAVAILABLE');
    shouldThrowDb = false;

    // 5. Invalid signature and expired ?mt= tokens are rejected (401)
    const badSigRes = await request(app).get(`/api/video/drive/stream-room/driveFile123456?mt=tampered.token`);
    expect(badSigRes.status).toBe(401);
  });

  it('disconnects active Socket.IO room sessions for withdrawn user without affecting unrelated users', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRouter);
    app.use('/api/rooms', roomsRouter);

    const server = http.createServer(app);
    const io = new SocketIOServer(server);
    registerSocketGateway(io);

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as any).port;

    try {
      // Create adult room owner & verified 17yo participant
      const ownerReg = await request(app).post('/api/auth/register').send({
        email: `sock_owner_${suffix}_${Date.now()}@example.com`,
        username: `sockown_${suffix}_${Date.now()}`.slice(0, 24),
        password: 'Password123!',
        dateOfBirth: makeDobYearsAgo(22),
      });
      const minorReg = await request(app).post('/api/auth/register').send({
        email: `sock_minor_${suffix}_${Date.now()}@example.com`,
        username: `sockmin_${suffix}_${Date.now()}`.slice(0, 24),
        password: 'Password123!',
        dateOfBirth: makeDobYearsAgo(17),
        guardianEmail: `g_sock_${suffix}_${Date.now()}@example.com`,
      });

      await authService.verifyGuardianConsentWithProvider(
        minorReg.body.user.id,
        {
          providerId: 'MOCK_RULE10',
          async verifyGuardianIdentityAndRelationship() {
            return { verified: true };
          },
        },
        {}
      );

      const roomRes = await request(app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${ownerReg.body.token}`)
        .send({ name: 'Socket Withdrawal Room' });
      const roomSlug = roomRes.body.room.slug;

      const invRes = await request(app)
        .post(`/api/rooms/${roomSlug}/invitations`)
        .set('Authorization', `Bearer ${ownerReg.body.token}`)
        .send({});
      const inviteToken = invRes.body.invitation.token;

      const ownerSocket: ClientSocket = ioClient(`http://127.0.0.1:${port}`, {
        auth: { token: ownerReg.body.token },
        transports: ['websocket'],
      });
      const minorSocket: ClientSocket = ioClient(`http://127.0.0.1:${port}`, {
        auth: { token: minorReg.body.token },
        transports: ['websocket'],
      });

      await Promise.all([
        new Promise<void>((resolve) => ownerSocket.on('connect', () => resolve())),
        new Promise<void>((resolve) => minorSocket.on('connect', () => resolve())),
      ]);

      ownerSocket.emit('JOIN_ROOM', { roomSlug });
      minorSocket.emit('JOIN_ROOM', { roomSlug, inviteToken });

      await Promise.all([
        new Promise<void>((resolve) => ownerSocket.on('INITIAL_ROOM_STATE', () => resolve())),
        new Promise<void>((resolve) => minorSocket.on('INITIAL_ROOM_STATE', () => resolve())),
      ]);

      const minorErrorPromise = new Promise<any>((resolve) =>
        minorSocket.on('ERROR', (err) => resolve(err))
      );
      const minorDisconnectPromise = new Promise<void>((resolve) =>
        minorSocket.on('disconnect', () => resolve())
      );

      // Withdraw minor's guardian consent while both are active in the room
      const wdRes = await request(app)
        .post('/api/auth/guardian-consent/withdraw')
        .send({ token: minorReg.body.guardianWithdrawalToken });
      expect(wdRes.status).toBe(200);
      expect(wdRes.body.activeSessionsTerminated).toBe(true);

      const errPayload = await minorErrorPromise;
      expect(errPayload.code).toBe('GUARDIAN_CONSENT_WITHDRAWN');
      await minorDisconnectPromise;

      // Unrelated owner remains connected
      expect(ownerSocket.connected).toBe(true);

      // Reconnection with old token cannot join the room
      const reconnectSocket: ClientSocket = ioClient(`http://127.0.0.1:${port}`, {
        auth: { token: minorReg.body.token },
        transports: ['websocket'],
      });
      await new Promise<void>((resolve) => reconnectSocket.on('connect', () => resolve()));
      const reconnectErr = await new Promise<any>((resolve) => {
        reconnectSocket.on('ERROR', (e) => resolve(e));
        reconnectSocket.emit('RECONNECT_ROOM', { roomSlug });
      });
      expect(['UNAUTHENTICATED', 'GUARDIAN_CONSENT_WITHDRAWN']).toContain(reconnectErr.code);

      ownerSocket.disconnect();
      reconnectSocket.disconnect();
    } finally {
      io.close();
      server.close();
    }
  });
});
