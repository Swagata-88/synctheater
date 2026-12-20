import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { authRouter } from '../src/modules/auth/auth.controller';
import { authService } from '../src/modules/auth/auth.service';
import { roomsRouter } from '../src/modules/rooms/rooms.controller';
import { historyRouter } from '../src/modules/history/history.controller';
import { usersRouter } from '../src/modules/users/users.controller';
import { livekitRouter } from '../src/modules/livekit/livekit.controller';
import { createDriveOAuthRouter } from '../src/modules/video/drive.oauth.controller';
import { db } from '../src/database';

function makeDobYearsAgo(years: number, now = new Date()): string {
  const y = now.getUTCFullYear() - years;
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use('/api/rooms', roomsRouter);
  app.use('/api/history', historyRouter);
  app.use('/api/users', usersRouter);
  app.use('/api/livekit', livekitRouter);
  app.use('/api/auth/google-drive', createDriveOAuthRouter());
  return app;
}

describe('Phase 19.2C (F-03 & F-04): Legacy UNVERIFIED Classification & Route-Level Enforcement', () => {
  const app = buildApp();
  let suffix = 0;

  beforeEach(() => {
    suffix += 1;
    process.env.DRIVE_TOKEN_ENCRYPTION_KEY =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  });

  async function createLegacyUnverifiedUser(tag: string) {
    const email = `legacy_${tag}_${suffix}_${Date.now()}@example.com`;
    const username = `leg_${tag}_${suffix}_${Date.now()}`.slice(0, 24);
    const passwordHash = await bcrypt.hash('Password123!', 10);
    const user = await db.createUser({
      email,
      username,
      passwordHash,
      emailVerified: true,
      ageBand: 'UNVERIFIED',
      consentStatus: 'NOT_REQUIRED',
    });
    await db.updateProfile(user.id, { bio: 'Legacy bio preserved' });
    const token = authService.generateToken(user);
    return { user, email, token };
  }

  it('blocks legacy UNVERIFIED accounts from protected routes, preserves data, and restores access upon 18+ classification', async () => {
    const { user, email, token } = await createLegacyUnverifiedUser('adult');

    // Legacy UNVERIFIED user can still view /me, but is blocked from protected routes
    const meRes = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.ageBand).toBe('UNVERIFIED');

    for (const reqPromise of [
      request(app).post('/api/rooms').set('Authorization', `Bearer ${token}`).send({ name: 'Test' }),
      request(app).get('/api/rooms/my').set('Authorization', `Bearer ${token}`),
      request(app).get('/api/history/my').set('Authorization', `Bearer ${token}`),
      request(app).patch('/api/users/profile').set('Authorization', `Bearer ${token}`).send({ bio: 'x' }),
      request(app).patch('/api/users/preferences').set('Authorization', `Bearer ${token}`).send({ theme: 'dark' }),
      request(app).get('/api/livekit/token?room=abc').set('Authorization', `Bearer ${token}`),
      request(app).post('/api/auth/google-drive/connect').set('Authorization', `Bearer ${token}`),
    ]) {
      const res = await reqPromise;
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('AGE_CLASSIFICATION_REQUIRED');
    }

    // Re-login cannot bypass classification
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ identifier: email, password: 'Password123!' });
    expect(loginRes.status).toBe(200);
    const blockedAfterLogin = await request(app)
      .get('/api/rooms/my')
      .set('Authorization', `Bearer ${loginRes.body.token}`);
    expect(blockedAfterLogin.status).toBe(403);
    expect(blockedAfterLogin.body.code).toBe('AGE_CLASSIFICATION_REQUIRED');

    // Invalid, future, and <16 DOBs are rejected
    const badDate = await request(app)
      .post('/api/auth/classify-age')
      .set('Authorization', `Bearer ${token}`)
      .send({ dateOfBirth: '2000-02-30' });
    expect(badDate.status).toBe(400);

    const futureDate = await request(app)
      .post('/api/auth/classify-age')
      .set('Authorization', `Bearer ${token}`)
      .send({ dateOfBirth: '2099-01-01' });
    expect(futureDate.status).toBe(400);

    const under16 = await request(app)
      .post('/api/auth/classify-age')
      .set('Authorization', `Bearer ${token}`)
      .send({ dateOfBirth: makeDobYearsAgo(15) });
    expect(under16.status).toBe(403);
    expect(under16.body.code).toBe('AGE_REQUIREMENT_NOT_MET');

    // Valid 18+ DOB classifies user, preserves ID & bio, discards raw DOB, and unlocks access on existing JWT
    const classifyRes = await request(app)
      .post('/api/auth/classify-age')
      .set('Authorization', `Bearer ${token}`)
      .send({ dateOfBirth: makeDobYearsAgo(21) });
    expect(classifyRes.status).toBe(200);
    expect(classifyRes.body.user.id).toBe(user.id);
    expect(classifyRes.body.user.ageBand).toBe('AGE_18_PLUS');
    expect(classifyRes.body.user.consentStatus).toBe('NOT_REQUIRED');
    expect((classifyRes.body.user as any).dateOfBirth).toBeUndefined();

    const profileAfter = await db.findProfileByUserId(user.id);
    expect(profileAfter?.bio).toBe('Legacy bio preserved');

    // Existing JWT now works on protected routes
    const roomsAllowed = await request(app)
      .get('/api/rooms/my')
      .set('Authorization', `Bearer ${token}`);
    expect(roomsAllowed.status).toBe(200);

    // Cannot overwrite existing valid classification
    const reclassifyRes = await request(app)
      .post('/api/auth/classify-age')
      .set('Authorization', `Bearer ${token}`)
      .send({ dateOfBirth: makeDobYearsAgo(16), guardianEmail: 'g@example.com' });
    expect(reclassifyRes.status).toBe(409);
    expect(reclassifyRes.body.code).toBe('AGE_ALREADY_CLASSIFIED');

    // Ordinary profile update cannot modify ageBand or consentStatus
    const profPatch = await request(app)
      .patch('/api/users/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ bio: 'Updated bio', ageBand: 'AGE_16_17', consentStatus: 'PENDING_GUARDIAN' });
    expect(profPatch.status).toBe(200);
    expect(profPatch.body.user.ageBand).toBe('AGE_18_PLUS');
    expect(profPatch.body.user.consentStatus).toBe('NOT_REQUIRED');
  });

  it('classifies legacy UNVERIFIED 16-17 account into PENDING_GUARDIAN and keeps it restricted even after email confirmation', async () => {
    const { token } = await createLegacyUnverifiedUser('minor17');

    const classifyRes = await request(app)
      .post('/api/auth/classify-age')
      .set('Authorization', `Bearer ${token}`)
      .send({
        dateOfBirth: makeDobYearsAgo(17),
        guardianEmail: `guardian_leg_${suffix}_${Date.now()}@example.com`,
      });

    expect(classifyRes.status).toBe(200);
    expect(classifyRes.body.user.ageBand).toBe('AGE_16_17');
    expect(classifyRes.body.user.consentStatus).toBe('PENDING_GUARDIAN');
    expect(classifyRes.body.guardianConsentToken).toBeTruthy();

    // Email-only confirmation never activates 16-17 account
    const confirmRes = await request(app)
      .post('/api/auth/guardian-consent/confirm-email')
      .send({ token: classifyRes.body.guardianConsentToken });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.legallyVerifiedParentalConsent).toBe(false);

    const roomsBlocked = await request(app)
      .get('/api/rooms/my')
      .set('Authorization', `Bearer ${token}`);
    expect(roomsBlocked.status).toBe(403);
    expect(roomsBlocked.body.code).toBe('GUARDIAN_CONSENT_REQUIRED');

    // Withdrawing consent prevents re-classification
    const wdRes = await request(app)
      .post('/api/auth/guardian-consent/withdraw')
      .send({ token: classifyRes.body.guardianWithdrawalToken });
    expect(wdRes.status).toBe(200);

    const reclassifyBlocked = await request(app)
      .post('/api/auth/classify-age')
      .set('Authorization', `Bearer ${token}`)
      .send({ dateOfBirth: makeDobYearsAgo(25) });
    expect(reclassifyBlocked.status).toBe(403);
    expect(reclassifyBlocked.body.code).toBe('GUARDIAN_CONSENT_WITHDRAWN');
  });

  it('enforces route-level consent on invitation, history, room-list, and profile endpoints without breaking owner or unauthenticated responses', async () => {
    // Eligible adult owner creates a private room & invite
    const ownerRes = await authService.register({
      email: `owner_f04_${suffix}_${Date.now()}@example.com`,
      username: `ownf04_${suffix}_${Date.now()}`.slice(0, 24),
      password: 'Password123!',
      dateOfBirth: makeDobYearsAgo(24),
      requireDateOfBirth: true,
    });
    const ownerToken = ownerRes.token;

    const roomRes = await request(app)
      .post('/api/rooms')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'F04 Route Enforcement Room' });
    expect(roomRes.status).toBe(201);
    const slug = roomRes.body.room.slug;

    const invRes = await request(app)
      .post(`/api/rooms/${slug}/invitations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    expect(invRes.status).toBe(201);
    const inviteToken = invRes.body.invitation.token;

    const listInv = await request(app)
      .get(`/api/rooms/${slug}/invitations`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(listInv.status).toBe(200);

    // Unauthenticated returns 401
    expect((await request(app).get('/api/history/my')).status).toBe(401);
    expect((await request(app).post(`/api/rooms/${slug}/validate-invite`).send({ inviteToken })).status).toBe(401);

    // Restricted 16-17 user is blocked from F-04 routes and cannot probe private-room invite metadata
    const minorRes = await authService.register({
      email: `minor_f04_${suffix}_${Date.now()}@example.com`,
      username: `minf04_${suffix}_${Date.now()}`.slice(0, 24),
      password: 'Password123!',
      dateOfBirth: makeDobYearsAgo(16),
      guardianEmail: `g_f04_${suffix}_${Date.now()}@example.com`,
      requireDateOfBirth: true,
    });
    const minorToken = minorRes.token;

    for (const reqPromise of [
      request(app).post(`/api/rooms/${slug}/invitations`).set('Authorization', `Bearer ${minorToken}`).send({}),
      request(app).get(`/api/rooms/${slug}/invitations`).set('Authorization', `Bearer ${minorToken}`),
      request(app).delete(`/api/rooms/${slug}/invitations/${inviteToken}`).set('Authorization', `Bearer ${minorToken}`),
      request(app).post(`/api/rooms/${slug}/validate-invite`).set('Authorization', `Bearer ${minorToken}`).send({ inviteToken }),
      request(app).get('/api/history/my').set('Authorization', `Bearer ${minorToken}`),
      request(app).get('/api/history/nonexistent').set('Authorization', `Bearer ${minorToken}`),
    ]) {
      const res = await reqPromise;
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('GUARDIAN_CONSENT_REQUIRED');
    }

    // Eligible non-owner adult still cannot manage owner's invitations
    const otherAdult = await authService.register({
      email: `other_f04_${suffix}_${Date.now()}@example.com`,
      username: `othf04_${suffix}_${Date.now()}`.slice(0, 24),
      password: 'Password123!',
      dateOfBirth: makeDobYearsAgo(25),
      requireDateOfBirth: true,
    });
    const unauthorizedInv = await request(app)
      .post(`/api/rooms/${slug}/invitations`)
      .set('Authorization', `Bearer ${otherAdult.token}`)
      .send({});
    expect(unauthorizedInv.status).toBe(403);

    // Owner can validate & revoke their invitation
    const valRes = await request(app)
      .post(`/api/rooms/${slug}/validate-invite`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ inviteToken });
    expect(valRes.status).toBe(200);
    expect(valRes.body.valid).toBe(true);

    const delInv = await request(app)
      .delete(`/api/rooms/${slug}/invitations/${inviteToken}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(delInv.status).toBe(200);
  });
});
