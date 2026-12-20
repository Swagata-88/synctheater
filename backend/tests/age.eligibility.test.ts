import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { authRouter } from '../src/modules/auth/auth.controller';
import { authService } from '../src/modules/auth/auth.service';
import { roomsRouter } from '../src/modules/rooms/rooms.controller';
import { livekitRouter } from '../src/modules/livekit/livekit.controller';
import { createDriveOAuthRouter } from '../src/modules/video/drive.oauth.controller';
import { driveAuthStore } from '../src/modules/video/drive.auth.store';
import { db } from '../src/database';
import { classifyDateOfBirth, GuardianVerificationProvider } from '../src/modules/auth/age.service';

function makeDobYearsAgo(years: number, now = new Date()): string {
  const y = now.getUTCFullYear() - years;
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function buildTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use('/api/rooms', roomsRouter);
  app.use('/api/livekit', livekitRouter);
  app.use('/api/auth/google-drive', createDriveOAuthRouter());
  return app;
}

describe('Phase 18B: 16+ Age Eligibility & Conditional Guardian Consent Safeguards', () => {
  const app = buildTestApp();
  let suffix = 0;

  beforeEach(() => {
    suffix += 1;
    process.env.DRIVE_TOKEN_ENCRYPTION_KEY =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  });

  it('rejects registration below 16 via direct API request (403 AGE_REQUIREMENT_NOT_MET)', async () => {
    const res = await request(app).post('/api/auth/register').send({
      email: `under16_${suffix}_${Date.now()}@example.com`,
      username: `under16_${suffix}_${Date.now()}`.slice(0, 24),
      password: 'Password123!',
      dateOfBirth: makeDobYearsAgo(15),
    });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('AGE_REQUIREMENT_NOT_MET');
  });

  it('rejects missing or invalid dates of birth (400) to prevent API bypass', async () => {
    const missingDob = await request(app).post('/api/auth/register').send({
      email: `nodob_${suffix}_${Date.now()}@example.com`,
      username: `nodob_${suffix}_${Date.now()}`.slice(0, 24),
      password: 'Password123!',
    });
    expect(missingDob.status).toBe(400);

    const invalidCal = await request(app).post('/api/auth/register').send({
      email: `baddob_${suffix}_${Date.now()}@example.com`,
      username: `baddob_${suffix}_${Date.now()}`.slice(0, 24),
      password: 'Password123!',
      dateOfBirth: '2005-02-30',
    });
    expect(invalidCal.status).toBe(400);

    const futureDob = await request(app).post('/api/auth/register').send({
      email: `futdob_${suffix}_${Date.now()}@example.com`,
      username: `futdob_${suffix}_${Date.now()}`.slice(0, 24),
      password: 'Password123!',
      dateOfBirth: '2099-01-01',
    });
    expect(futureDob.status).toBe(400);
  });

  it('classifies 18+ users cleanly without storing raw dateOfBirth and allows room creation', async () => {
    const email = `adult_${suffix}_${Date.now()}@example.com`;
    const res = await request(app).post('/api/auth/register').send({
      email,
      username: `adult_${suffix}_${Date.now()}`.slice(0, 24),
      password: 'Password123!',
      dateOfBirth: makeDobYearsAgo(20),
    });

    expect(res.status).toBe(201);
    expect(res.body.user.ageBand).toBe('AGE_18_PLUS');
    expect(res.body.user.consentStatus).toBe('NOT_REQUIRED');
    expect((res.body.user as any).dateOfBirth).toBeUndefined();

    const stored = await db.findUserByEmail(email);
    expect(stored?.ageBand).toBe('AGE_18_PLUS');
    expect((stored as any)?.dateOfBirth).toBeUndefined();

    const roomRes = await request(app)
      .post('/api/rooms')
      .set('Authorization', `Bearer ${res.body.token}`)
      .send({ name: 'Adult Cinema Room' });
    expect(roomRes.status).toBe(201);
  });

  it('enforces PENDING_GUARDIAN for 16-17, does NOT activate on email-only confirmation, and revokes Drive tokens on withdrawal', async () => {
    const regRes = await request(app).post('/api/auth/register').send({
      email: `minor16_${suffix}_${Date.now()}@example.com`,
      username: `minor16_${suffix}_${Date.now()}`.slice(0, 24),
      password: 'Password123!',
      dateOfBirth: makeDobYearsAgo(16),
      guardianEmail: `guardian16_${suffix}_${Date.now()}@example.com`,
    });

    expect(regRes.status).toBe(201);
    expect(regRes.body.user.ageBand).toBe('AGE_16_17');
    expect(regRes.body.user.consentStatus).toBe('PENDING_GUARDIAN');
    expect(regRes.body.guardianConsentToken).toBeTruthy();
    expect(regRes.body.guardianWithdrawalToken).toBeTruthy();

    const minorToken = regRes.body.token;
    const minorId = regRes.body.user.id;

    // Restricted from private rooms, LiveKit, and Google Drive OAuth while PENDING_GUARDIAN
    const roomBlocked = await request(app)
      .post('/api/rooms')
      .set('Authorization', `Bearer ${minorToken}`)
      .send({ name: 'Blocked Minor Room' });
    expect(roomBlocked.status).toBe(403);
    expect(roomBlocked.body.code).toBe('GUARDIAN_CONSENT_REQUIRED');

    const driveBlocked = await request(app)
      .post('/api/auth/google-drive/connect')
      .set('Authorization', `Bearer ${minorToken}`);
    expect(driveBlocked.status).toBe(403);
    expect(driveBlocked.body.code).toBe('GUARDIAN_CONSENT_REQUIRED');

    const livekitBlocked = await request(app)
      .get('/api/livekit/token?room=some-room')
      .set('Authorization', `Bearer ${minorToken}`);
    expect(livekitBlocked.status).toBe(403);
    expect(livekitBlocked.body.code).toBe('GUARDIAN_CONSENT_REQUIRED');

    // Confirm guardian email ownership -> single-use token, NEVER activates account
    const confirmRes = await request(app)
      .post('/api/auth/guardian-consent/confirm-email')
      .send({ token: regRes.body.guardianConsentToken });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.emailOwnershipConfirmed).toBe(true);
    expect(confirmRes.body.legallyVerifiedParentalConsent).toBe(false);
    expect(confirmRes.body.consentStatus).toBe('EMAIL_CONFIRMED_PENDING_VERIFICATION');

    // Replay of single-use confirmation token is rejected
    const replayRes = await request(app)
      .post('/api/auth/guardian-consent/confirm-email')
      .send({ token: regRes.body.guardianConsentToken });
    expect(replayRes.status).toBe(400);

    // Account MUST STILL BE RESTRICTED after email-only confirmation!
    const roomStillBlocked = await request(app)
      .post('/api/rooms')
      .set('Authorization', `Bearer ${minorToken}`)
      .send({ name: 'Still Blocked Room' });
    expect(roomStillBlocked.status).toBe(403);
    expect(roomStillBlocked.body.code).toBe('GUARDIAN_CONSENT_REQUIRED');

    // Seed Drive tokens (simulating prior connection) and verify withdrawal revokes them & blocks access
    await driveAuthStore.saveTokensForHost({
      hostUserId: minorId,
      accessToken: 'test-access-token',
      refreshToken: 'test-refresh-token',
      expiresAt: Date.now() + 3600_000,
      scope: 'https://www.googleapis.com/auth/drive.file',
    });
    expect(await driveAuthStore.getTokensForHost(minorId)).not.toBeNull();

    const withdrawRes = await request(app)
      .post('/api/auth/guardian-consent/withdraw')
      .send({ token: regRes.body.guardianWithdrawalToken });
    expect(withdrawRes.status).toBe(200);
    expect(withdrawRes.body.consentStatus).toBe('WITHDRAWN');
    expect(withdrawRes.body.driveTokensRevoked).toBe(true);
    expect(await driveAuthStore.getTokensForHost(minorId)).toBeNull();

    const roomWithdrawn = await request(app)
      .post('/api/rooms')
      .set('Authorization', `Bearer ${minorToken}`)
      .send({ name: 'Withdrawn Room' });
    expect(roomWithdrawn.status).toBe(403);
    expect(roomWithdrawn.body.code).toBe('GUARDIAN_CONSENT_WITHDRAWN');
  });

  it('supports pluggable GuardianVerificationProvider adapter when qualifying verification succeeds', async () => {
    const regRes = await request(app).post('/api/auth/register').send({
      email: `minor17_${suffix}_${Date.now()}@example.com`,
      username: `minor17_${suffix}_${Date.now()}`.slice(0, 24),
      password: 'Password123!',
      dateOfBirth: makeDobYearsAgo(17),
      guardianEmail: `guardian17_${suffix}_${Date.now()}@example.com`,
    });
    expect(regRes.status).toBe(201);

    const mockProvider: GuardianVerificationProvider = {
      providerId: 'MOCK_QUALIFIED_RULE10_PROVIDER',
      async verifyGuardianIdentityAndRelationship() {
        return { verified: true, providerRef: 'ref_12345' };
      },
    };

    const verified = await authService.verifyGuardianConsentWithProvider(
      regRes.body.user.id,
      mockProvider,
      { assertion: 'ok' }
    );
    expect(verified.consentStatus).toBe('GUARDIAN_VERIFIED');

    const roomAllowed = await request(app)
      .post('/api/rooms')
      .set('Authorization', `Bearer ${regRes.body.token}`)
      .send({ name: 'Verified 17yo Room' });
    expect(roomAllowed.status).toBe(201);
  });

  it('boundary checks classify exact 16th and 18th birthdays accurately in UTC', () => {
    const refDate = new Date(Date.UTC(2026, 11, 12)); // 2026-12-12
    expect(() => classifyDateOfBirth('2010-12-13', refDate)).toThrow(); // 15y 364d
    expect(classifyDateOfBirth('2010-12-12', refDate).ageBand).toBe('AGE_16_17'); // exact 16
    expect(classifyDateOfBirth('2008-12-13', refDate).ageBand).toBe('AGE_16_17'); // 17y 364d
    expect(classifyDateOfBirth('2008-12-12', refDate).ageBand).toBe('AGE_18_PLUS'); // exact 18
  });
});
