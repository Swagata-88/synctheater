import type { Pool } from 'pg';
import { db } from '../../database';
import { config } from '../../config';
import { DriveAuthorizationStore, DriveOAuthTokenSet } from './drive.provider';
import { decryptSecret, encryptSecret, parseEncryptionKey } from './drive.crypto';

interface EncryptedDriveAuthRow {
  user_id: string;
  encrypted_access_token: string;
  encrypted_refresh_token: string | null;
  expires_at: number | string;
  scope: string;
}

/**
 * Persists host Google Drive OAuth tokens encrypted with AES-256-GCM.
 * Uses PostgreSQL (`google_drive_authorizations`) when connected, and an
 * encrypted in-memory map in local fallback/test mode (never plaintext).
 */
export class EncryptedDriveAuthorizationStore implements DriveAuthorizationStore {
  private memoryFallback = new Map<string, EncryptedDriveAuthRow>();

  constructor(
    private readonly getPool: () => Pool | null = () => db.getPool(),
    private readonly isPostgres: () => boolean = () => db.isPostgres(),
    private readonly getRawEncryptionKey: () => string = () =>
      process.env.DRIVE_TOKEN_ENCRYPTION_KEY || config.googleDrive.tokenEncryptionKey
  ) {}

  private getKey(): Buffer {
    return parseEncryptionKey(this.getRawEncryptionKey());
  }

  public async saveTokensForHost(tokens: DriveOAuthTokenSet): Promise<void> {
    const key = this.getKey();
    const encryptedAccess = encryptSecret(tokens.accessToken, key);
    const encryptedRefresh = tokens.refreshToken
      ? encryptSecret(tokens.refreshToken, key)
      : null;

    if (this.isPostgres() && this.getPool()) {
      const pool = this.getPool()!;
      await pool.query(
        `INSERT INTO google_drive_authorizations (
          user_id, encrypted_access_token, encrypted_refresh_token, expires_at, scope, updated_at
        ) VALUES ($1, $2, $3, $4, $5, NOW())
        ON CONFLICT (user_id) DO UPDATE SET
          encrypted_access_token = EXCLUDED.encrypted_access_token,
          encrypted_refresh_token = COALESCE(EXCLUDED.encrypted_refresh_token, google_drive_authorizations.encrypted_refresh_token),
          expires_at = EXCLUDED.expires_at,
          scope = EXCLUDED.scope,
          updated_at = NOW()`,
        [tokens.hostUserId, encryptedAccess, encryptedRefresh, tokens.expiresAt, tokens.scope]
      );
      return;
    }

    const existing = this.memoryFallback.get(tokens.hostUserId);
    this.memoryFallback.set(tokens.hostUserId, {
      user_id: tokens.hostUserId,
      encrypted_access_token: encryptedAccess,
      encrypted_refresh_token: encryptedRefresh ?? existing?.encrypted_refresh_token ?? null,
      expires_at: tokens.expiresAt,
      scope: tokens.scope,
    });
  }

  public async getTokensForHost(hostUserId: string): Promise<DriveOAuthTokenSet | null> {
    let row: EncryptedDriveAuthRow | undefined;

    if (this.isPostgres() && this.getPool()) {
      const pool = this.getPool()!;
      const result = await pool.query<EncryptedDriveAuthRow>(
        `SELECT user_id, encrypted_access_token, encrypted_refresh_token, expires_at, scope
         FROM google_drive_authorizations
         WHERE user_id = $1`,
        [hostUserId]
      );
      row = result.rows[0];
    } else {
      row = this.memoryFallback.get(hostUserId);
    }

    if (!row) return null;

    const key = this.getKey();
    const accessToken = decryptSecret(row.encrypted_access_token, key);
    const refreshToken = row.encrypted_refresh_token
      ? decryptSecret(row.encrypted_refresh_token, key)
      : undefined;

    return {
      hostUserId: row.user_id,
      accessToken,
      refreshToken,
      expiresAt: Number(row.expires_at),
      scope: row.scope,
    };
  }

  public async revokeTokensForHost(hostUserId: string): Promise<void> {
    if (this.isPostgres() && this.getPool()) {
      const pool = this.getPool()!;
      await pool.query(`DELETE FROM google_drive_authorizations WHERE user_id = $1`, [hostUserId]);
      return;
    }
    this.memoryFallback.delete(hostUserId);
  }
}

export const driveAuthStore = new EncryptedDriveAuthorizationStore();

export interface DriveOAuthTransactionRecord {
  state: string;
  userId: string;
  codeVerifier: string;
  expiresAt: number;
}

export interface DriveOAuthTransactionStore {
  createTransaction(record: DriveOAuthTransactionRecord): Promise<void>;
  consumeTransaction(state: string, now?: number): Promise<{ userId: string; codeVerifier: string } | null>;
  cleanupExpired(now?: number): Promise<void>;
}

interface EncryptedOAuthTxRow {
  state: string;
  user_id: string;
  encrypted_code_verifier: string;
  expires_at: number | string;
}

/**
 * PostgreSQL-backed single-use OAuth PKCE transaction store.
 * Encrypts `code_verifier` at rest with AES-256-GCM, consumes transactions
 * atomically via `DELETE ... RETURNING`, and refuses in-memory fallback in production.
 */
export class PostgresDriveOAuthTransactionStore implements DriveOAuthTransactionStore {
  private memoryFallback = new Map<string, EncryptedOAuthTxRow>();

  constructor(
    private readonly getPool: () => Pool | null = () => db.getPool(),
    private readonly isPostgres: () => boolean = () => db.isPostgres(),
    private readonly getRawEncryptionKey: () => string = () =>
      process.env.DRIVE_TOKEN_ENCRYPTION_KEY || config.googleDrive.tokenEncryptionKey,
    private readonly isProductionEnv: () => boolean = () =>
      process.env.NODE_ENV === 'production' || config.env === 'production'
  ) {}

  private getKey(): Buffer {
    return parseEncryptionKey(this.getRawEncryptionKey());
  }

  private assertStorageAvailable(): Pool | null {
    if (this.isPostgres() && this.getPool()) {
      return this.getPool()!;
    }
    if (this.isProductionEnv()) {
      throw new Error('DRIVE_OAUTH_STORAGE_UNAVAILABLE');
    }
    return null;
  }

  public async cleanupExpired(now: number = Date.now()): Promise<void> {
    const pool = this.assertStorageAvailable();
    if (pool) {
      await pool.query(`DELETE FROM google_drive_oauth_transactions WHERE expires_at <= $1`, [now]);
      return;
    }
    for (const [k, row] of this.memoryFallback.entries()) {
      if (Number(row.expires_at) <= now) {
        this.memoryFallback.delete(k);
      }
    }
  }

  public async createTransaction(record: DriveOAuthTransactionRecord): Promise<void> {
    const pool = this.assertStorageAvailable();
    const key = this.getKey();
    const encryptedVerifier = encryptSecret(record.codeVerifier, key);

    if (pool) {
      await this.cleanupExpired(Date.now());
      await pool.query(
        `INSERT INTO google_drive_oauth_transactions (
          state, user_id, encrypted_code_verifier, expires_at
        ) VALUES ($1, $2, $3, $4)`,
        [record.state, record.userId, encryptedVerifier, record.expiresAt]
      );
      return;
    }

    await this.cleanupExpired(Date.now());
    this.memoryFallback.set(record.state, {
      state: record.state,
      user_id: record.userId,
      encrypted_code_verifier: encryptedVerifier,
      expires_at: record.expiresAt,
    });
  }

  public async consumeTransaction(
    state: string,
    now: number = Date.now()
  ): Promise<{ userId: string; codeVerifier: string } | null> {
    const pool = this.assertStorageAvailable();
    let row: EncryptedOAuthTxRow | undefined;

    if (pool) {
      const result = await pool.query<EncryptedOAuthTxRow>(
        `DELETE FROM google_drive_oauth_transactions
         WHERE state = $1 AND expires_at > $2
         RETURNING state, user_id, encrypted_code_verifier, expires_at`,
        [state, now]
      );
      row = result.rows[0];
    } else {
      const existing = this.memoryFallback.get(state);
      this.memoryFallback.delete(state);
      if (existing && Number(existing.expires_at) > now) {
        row = existing;
      }
    }

    if (!row) return null;

    const key = this.getKey();
    const codeVerifier = decryptSecret(row.encrypted_code_verifier, key);
    return { userId: row.user_id, codeVerifier };
  }
}

export const driveOAuthTxStore = new PostgresDriveOAuthTransactionStore();
