import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { Pool } from 'pg';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { runPostgresMigrations } from '../src/repositories/migrations';
import {
  EncryptedDriveAuthorizationStore,
  PostgresDriveOAuthTransactionStore,
} from '../src/modules/video/drive.auth.store';
import { createDistributedRateLimiter } from '../src/modules/video/drive.limits';
import { assertSafeTestDatabaseUrl } from './helpers/pgTestGuard';

describe('Phase 17.3.2: PostgreSQL Destination Safety Guard', () => {
  it('rejects production NODE_ENV, missing URLs, non-local hosts, and non-test databases', () => {
    expect(() =>
      assertSafeTestDatabaseUrl('postgresql://postgres:pw@localhost:5432/synctheater_test', 'production')
    ).toThrow(/NODE_ENV=production/);

    expect(() => assertSafeTestDatabaseUrl(undefined, 'test')).toThrow(/DATABASE_URL is missing/);
    expect(() => assertSafeTestDatabaseUrl('', 'test')).toThrow(/DATABASE_URL is missing/);
    expect(() => assertSafeTestDatabaseUrl('not-a-url', 'test')).toThrow(/not a valid URL/);

    expect(() =>
      assertSafeTestDatabaseUrl('postgresql://postgres:pw@db.prod.internal:5432/synctheater_test', 'test')
    ).toThrow(/not allowed/);

    expect(() =>
      assertSafeTestDatabaseUrl('postgresql://postgres:pw@localhost:5432/synctheater', 'test')
    ).toThrow(/only "synctheater_test" is permitted/);

    expect(() =>
      assertSafeTestDatabaseUrl('postgresql://postgres:pw@localhost:5432/postgres', 'test')
    ).toThrow(/only "synctheater_test" is permitted/);
  });

  it('accepts localhost and 127.0.0.1 targeting synctheater_test in non-production', () => {
    expect(
      assertSafeTestDatabaseUrl('postgresql://postgres:pw@localhost:5432/synctheater_test', 'test')
    ).toEqual({ host: 'localhost', port: 5432, database: 'synctheater_test' });

    expect(
      assertSafeTestDatabaseUrl('postgresql://postgres:pw@127.0.0.1:5432/synctheater_test', 'development')
    ).toEqual({ host: '127.0.0.1', port: 5432, database: 'synctheater_test' });
  });
});

const hasDatabaseUrl = Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim());
const requireLivePg = process.env.REQUIRE_POSTGRES_INTEGRATION === 'true';

if (requireLivePg && !hasDatabaseUrl) {
  assertSafeTestDatabaseUrl(process.env.DATABASE_URL, process.env.NODE_ENV);
}

describe.runIf(hasDatabaseUrl || requireLivePg)('Phase 17.3.2: Live PostgreSQL Integration Harness (synctheater_test)', () => {
  let pool: Pool;
  const runId = `pgtest_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const testUserId = `${runId}_user`;
  const testEncryptionKey = crypto.randomBytes(32).toString('hex');
  const ratePrefix = `${runId}_rl`;

  beforeAll(async () => {
    // Mandatory safety guard before any pool creation or migration
    assertSafeTestDatabaseUrl(process.env.DATABASE_URL, process.env.NODE_ENV);

    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      connectionTimeoutMillis: 3000,
    });

    const connectivity = await pool.query<{ ok: number }>('SELECT 1 AS ok');
    expect(connectivity.rows[0]?.ok).toBe(1);

    await runPostgresMigrations(pool);

    await pool.query(
      `INSERT INTO users (id, email, username, password_hash)
       VALUES ($1, $2, $3, $4)`,
      [testUserId, `${testUserId}@example.test`, testUserId, 'not-a-real-hash']
    );
  });

  afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query(`DELETE FROM drive_rate_limits WHERE bucket_key LIKE $1`, [`${ratePrefix}:%`]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [testUserId]);
    } finally {
      await pool.end();
    }
  });

  it('verifies Phase 17 PostgreSQL tables and idx_drive_oauth_tx_expires index exist', async () => {
    const tablesRes = await pool.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1)
       ORDER BY table_name`,
      [['drive_rate_limits', 'google_drive_authorizations', 'google_drive_oauth_transactions']]
    );
    expect(tablesRes.rows.map((r) => r.table_name)).toEqual([
      'drive_rate_limits',
      'google_drive_authorizations',
      'google_drive_oauth_transactions',
    ]);

    const indexRes = await pool.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename = 'google_drive_oauth_transactions'
         AND indexname = 'idx_drive_oauth_tx_expires'`
    );
    expect(indexRes.rows).toHaveLength(1);
  });

  it('persists encrypted host Drive tokens in PostgreSQL, preserves refreshToken on update, and deletes cleanly', async () => {
    const store = new EncryptedDriveAuthorizationStore(
      () => pool,
      () => true,
      () => testEncryptionKey
    );

    const rawAccess = `pg-access-${runId}`;
    const rawRefresh = `pg-refresh-${runId}`;

    await store.saveTokensForHost({
      hostUserId: testUserId,
      accessToken: rawAccess,
      refreshToken: rawRefresh,
      expiresAt: Date.now() + 3600_000,
      scope: 'https://www.googleapis.com/auth/drive.file',
    });

    // Verify ciphertext at rest (no plaintext in PostgreSQL)
    const rawRow = await pool.query<{
      encrypted_access_token: string;
      encrypted_refresh_token: string | null;
    }>(
      `SELECT encrypted_access_token, encrypted_refresh_token
       FROM google_drive_authorizations
       WHERE user_id = $1`,
      [testUserId]
    );
    expect(rawRow.rows).toHaveLength(1);
    expect(rawRow.rows[0].encrypted_access_token).toMatch(/^v1:/);
    expect(rawRow.rows[0].encrypted_access_token).not.toContain(rawAccess);
    expect(rawRow.rows[0].encrypted_refresh_token).toMatch(/^v1:/);
    expect(rawRow.rows[0].encrypted_refresh_token).not.toContain(rawRefresh);

    const loaded = await store.getTokensForHost(testUserId);
    expect(loaded?.accessToken).toBe(rawAccess);
    expect(loaded?.refreshToken).toBe(rawRefresh);

    // Update access token without refreshToken: COALESCE must preserve existing refreshToken
    const rawAccess2 = `pg-access-2-${runId}`;
    await store.saveTokensForHost({
      hostUserId: testUserId,
      accessToken: rawAccess2,
      expiresAt: Date.now() + 3600_000,
      scope: 'https://www.googleapis.com/auth/drive.file',
    });
    const updated = await store.getTokensForHost(testUserId);
    expect(updated?.accessToken).toBe(rawAccess2);
    expect(updated?.refreshToken).toBe(rawRefresh);

    await store.revokeTokensForHost(testUserId);
    expect(await store.getTokensForHost(testUserId)).toBeNull();
  });

  it('enforces atomic single-use OAuth PKCE transaction consumption and expiry in PostgreSQL', async () => {
    const txStore = new PostgresDriveOAuthTransactionStore(
      () => pool,
      () => true,
      () => testEncryptionKey,
      () => false
    );

    const state = `state_${runId}_${crypto.randomBytes(8).toString('hex')}`;
    const verifier = `verifier_${runId}`;

    await txStore.createTransaction({
      state,
      userId: testUserId,
      codeVerifier: verifier,
      expiresAt: Date.now() + 60_000,
    });

    // Verify encrypted verifier at rest
    const rawTx = await pool.query<{ encrypted_code_verifier: string }>(
      `SELECT encrypted_code_verifier FROM google_drive_oauth_transactions WHERE state = $1`,
      [state]
    );
    expect(rawTx.rows).toHaveLength(1);
    expect(rawTx.rows[0].encrypted_code_verifier).toMatch(/^v1:/);
    expect(rawTx.rows[0].encrypted_code_verifier).not.toContain(verifier);

    // Concurrent consumption: exactly 1 succeeds, 1 returns null
    const [r1, r2] = await Promise.all([
      txStore.consumeTransaction(state, Date.now()),
      txStore.consumeTransaction(state, Date.now()),
    ]);
    const successes = [r1, r2].filter((r) => r !== null);
    expect(successes).toHaveLength(1);
    expect(successes[0]).toEqual({ userId: testUserId, codeVerifier: verifier });

    // Expired transaction cannot be consumed
    const expiredState = `expired_${runId}_${crypto.randomBytes(6).toString('hex')}`;
    await txStore.createTransaction({
      state: expiredState,
      userId: testUserId,
      codeVerifier: 'expired-verifier',
      expiresAt: Date.now() - 5000,
    });
    expect(await txStore.consumeTransaction(expiredState, Date.now())).toBeNull();
    await txStore.cleanupExpired(Date.now());
  });

  it('enforces distributed rate limits in PostgreSQL under concurrent requests', async () => {
    const app = express();
    const limiter = createDistributedRateLimiter({
      prefix: ratePrefix,
      windowMs: 60_000,
      max: 3,
      keyByUser: true,
      message: 'Rate limit exceeded',
      getPool: () => pool,
      isPostgres: () => true,
      isProductionEnv: () => false,
    });

    app.post(
      '/rate-test',
      (req, _res, next) => {
        (req as any).user = { userId: testUserId };
        next();
      },
      limiter,
      (_req, res) => res.status(200).json({ ok: true })
    );

    const responses = await Promise.all([
      request(app).post('/rate-test'),
      request(app).post('/rate-test'),
      request(app).post('/rate-test'),
      request(app).post('/rate-test'),
      request(app).post('/rate-test'),
    ]);

    const okCount = responses.filter((r) => r.status === 200).length;
    const limitedCount = responses.filter((r) => r.status === 429).length;
    expect(okCount).toBe(3);
    expect(limitedCount).toBe(2);
    expect(responses.find((r) => r.status === 429)?.headers['retry-after']).toBeDefined();
  });
});
