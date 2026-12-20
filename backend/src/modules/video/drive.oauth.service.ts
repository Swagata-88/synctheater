import crypto from 'crypto';
import { config, isGoogleDriveOAuthConfigured } from '../../config';
import {
  DriveAuthorizationStore,
  DriveOAuthTokenSet,
  RECOMMENDED_DRIVE_OAUTH_SCOPES,
  sanitizeDiagnosticCode,
} from './drive.provider';
import {
  driveAuthStore,
  DriveOAuthTransactionStore,
  driveOAuthTxStore,
} from './drive.auth.store';

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';

const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const EXPIRY_BUFFER_MS = 60 * 1000; // Refresh 60s before expiry

export type FetchLike = typeof fetch;

export class GoogleDriveOAuthService {
  private inFlightRefreshes = new Map<string, Promise<string>>();

  constructor(
    private readonly store: DriveAuthorizationStore = driveAuthStore,
    private readonly fetchFn: FetchLike = fetch,
    private readonly txStore: DriveOAuthTransactionStore = driveOAuthTxStore
  ) {}

  public isConfigured(): boolean {
    return isGoogleDriveOAuthConfigured();
  }

  private getCredentials() {
    const clientId = process.env.GOOGLE_CLIENT_ID || config.googleDrive.clientId;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET || config.googleDrive.clientSecret;
    const redirectUri = process.env.GOOGLE_REDIRECT_URI || config.googleDrive.redirectUri;
    if (!clientId || !clientSecret || !redirectUri) {
      throw new Error('DRIVE_STREAMING_NOT_CONFIGURED');
    }
    return { clientId, clientSecret, redirectUri };
  }

  public async createAuthorizationRequest(
    userId: string
  ): Promise<{ authorizationUrl: string; state: string }> {
    if (!this.isConfigured()) {
      throw new Error('DRIVE_STREAMING_NOT_CONFIGURED');
    }

    const { clientId, redirectUri } = this.getCredentials();
    const now = Date.now();
    const state = crypto.randomBytes(32).toString('base64url');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    await this.txStore.createTransaction({
      state,
      userId,
      codeVerifier,
      expiresAt: now + STATE_TTL_MS,
    });

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: RECOMMENDED_DRIVE_OAUTH_SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    return {
      authorizationUrl: `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`,
      state,
    };
  }

  public async handleOAuthCallback(params: {
    code: string;
    state: string;
  }): Promise<{ userId: string; scope: string }> {
    if (!this.isConfigured()) {
      throw new Error('DRIVE_STREAMING_NOT_CONFIGURED');
    }

    const { code, state } = params;
    if (!code || !state) {
      throw new Error('INVALID_OAUTH_CALLBACK');
    }

    const tx = await this.txStore.consumeTransaction(state, Date.now());
    if (!tx) {
      throw new Error('INVALID_OR_EXPIRED_OAUTH_STATE');
    }

    const { clientId, clientSecret, redirectUri } = this.getCredentials();
    const body = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: tx.codeVerifier,
    });

    const res = await this.fetchFn(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!res.ok) {
      throw new Error('OAUTH_TOKEN_EXCHANGE_FAILED');
    }

    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    };

    if (!data.access_token) {
      throw new Error('OAUTH_TOKEN_EXCHANGE_FAILED');
    }

    const expiresInMs = Math.max((data.expires_in ?? 3600) * 1000, 60_000);
    const scope = data.scope || RECOMMENDED_DRIVE_OAUTH_SCOPES.join(' ');

    await this.store.saveTokensForHost({
      hostUserId: tx.userId,
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + expiresInMs,
      scope,
    });

    return { userId: tx.userId, scope };
  }

  public async getConnectionStatus(userId: string): Promise<{
    configured: boolean;
    connected: boolean;
    scope?: string;
  }> {
    const configured = this.isConfigured();
    if (!configured) {
      return { configured: false, connected: false };
    }
    try {
      const tokens = await this.store.getTokensForHost(userId);
      if (!tokens || !tokens.accessToken) {
        return { configured: true, connected: false };
      }
      return { configured: true, connected: true, scope: tokens.scope };
    } catch {
      return { configured: true, connected: false };
    }
  }

  public async disconnect(userId: string): Promise<{
    hadStoredTokens: boolean;
    localTokensDeleted: boolean;
    upstreamRevoked: boolean;
  }> {
    let tokens: DriveOAuthTokenSet | null = null;
    try {
      tokens = await this.store.getTokensForHost(userId);
    } catch {
      tokens = null;
    }

    const tokenToRevoke = tokens?.refreshToken || tokens?.accessToken;
    const hadStoredTokens = Boolean(tokenToRevoke);
    let upstreamRevoked = false;

    if (tokenToRevoke) {
      try {
        const res = await this.fetchFn(GOOGLE_REVOKE_ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: tokenToRevoke }).toString(),
        });
        upstreamRevoked = Boolean(res?.ok);
      } catch {
        upstreamRevoked = false;
      }
    }

    await this.store.revokeTokensForHost(userId);
    return {
      hadStoredTokens,
      localTokensDeleted: true,
      upstreamRevoked,
    };
  }

  public async getValidAccessToken(
    hostUserId: string,
    options?: { forceRefresh?: boolean }
  ): Promise<string> {
    if (!this.isConfigured()) {
      throw new Error('DRIVE_STREAMING_NOT_CONFIGURED');
    }

    const existingRefresh = this.inFlightRefreshes.get(hostUserId);
    if (existingRefresh) {
      return existingRefresh;
    }

    if (options?.forceRefresh) {
      const forcedPromise = (async () => {
        const tokens = await this.store.getTokensForHost(hostUserId);
        if (!tokens || !tokens.accessToken) {
          throw new Error('HOST_DRIVE_AUTH_REQUIRED');
        }
        if (!tokens.refreshToken) {
          await this.store.revokeTokensForHost(hostUserId);
          throw new Error('HOST_DRIVE_AUTH_REQUIRED');
        }
        return this.refreshAccessToken(hostUserId, tokens);
      })().finally(() => {
        this.inFlightRefreshes.delete(hostUserId);
      });
      this.inFlightRefreshes.set(hostUserId, forcedPromise);
      return forcedPromise;
    }

    const tokens = await this.store.getTokensForHost(hostUserId);
    if (!tokens || !tokens.accessToken) {
      throw new Error('HOST_DRIVE_AUTH_REQUIRED');
    }

    if (tokens.expiresAt - EXPIRY_BUFFER_MS > Date.now()) {
      return tokens.accessToken;
    }

    if (!tokens.refreshToken) {
      await this.store.revokeTokensForHost(hostUserId);
      throw new Error('HOST_DRIVE_AUTH_REQUIRED');
    }

    const existingAfterLoad = this.inFlightRefreshes.get(hostUserId);
    if (existingAfterLoad) {
      return existingAfterLoad;
    }

    const refreshPromise = this.refreshAccessToken(hostUserId, tokens).finally(() => {
      this.inFlightRefreshes.delete(hostUserId);
    });
    this.inFlightRefreshes.set(hostUserId, refreshPromise);
    return refreshPromise;
  }

  private async refreshAccessToken(
    hostUserId: string,
    tokens: DriveOAuthTokenSet
  ): Promise<string> {
    const { clientId, clientSecret } = this.getCredentials();
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: tokens.refreshToken!,
      grant_type: 'refresh_token',
    });

    let res: Response;
    try {
      res = await this.fetchFn(GOOGLE_TOKEN_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
    } catch (err: any) {
      console.error('[DriveOAuth] Token refresh network error', {
        operation: 'token_refresh',
        networkError: true,
        errorCode: sanitizeDiagnosticCode(err?.cause?.code || err?.code || err?.name),
      });
      throw new Error('DRIVE_TOKEN_REFRESH_FAILED');
    }

    if (!res.ok) {
      let errPayload: { error?: string } = {};
      try {
        errPayload = (await res.json()) as { error?: string };
      } catch {}

      console.error('[DriveOAuth] Token refresh HTTP error', {
        operation: 'token_refresh',
        upstreamStatus: res.status,
        googleErrorCode: sanitizeDiagnosticCode(errPayload.error),
        networkError: false,
      });

      if (res.status === 400 || res.status === 401 || errPayload.error === 'invalid_grant') {
        await this.store.revokeTokensForHost(hostUserId);
        throw new Error('HOST_DRIVE_AUTH_REQUIRED');
      }
      throw new Error('DRIVE_TOKEN_REFRESH_FAILED');
    }

    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
      scope?: string;
    };

    if (!data.access_token) {
      throw new Error('DRIVE_TOKEN_REFRESH_FAILED');
    }

    const expiresInMs = Math.max((data.expires_in ?? 3600) * 1000, 60_000);
    await this.store.saveTokensForHost({
      hostUserId,
      accessToken: data.access_token,
      refreshToken: tokens.refreshToken,
      expiresAt: Date.now() + expiresInMs,
      scope: data.scope || tokens.scope,
    });

    return data.access_token;
  }
}

export const googleDriveOAuthService = new GoogleDriveOAuthService();
