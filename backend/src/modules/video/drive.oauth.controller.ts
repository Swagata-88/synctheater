import { Router, Request, Response } from 'express';
import { authenticate, AuthenticatedRequest, requireEligibleConsent } from '../auth/auth.middleware';
import { config } from '../../config';
import { googleDriveOAuthService, GoogleDriveOAuthService } from './drive.oauth.service';
import { createDistributedRateLimiter } from './drive.limits';

export function createDriveOAuthRouter(
  oauthService: GoogleDriveOAuthService = googleDriveOAuthService
): Router {
  const router = Router();
  const connectRateLimiter = createDistributedRateLimiter({
    prefix: 'drive-oauth-connect',
    windowMs: 15 * 60 * 1000,
    max: 10,
    keyByUser: true,
    message: 'Too many Google Drive connection attempts. Please try again later.',
  });

  // GET /api/auth/google-drive/status
  router.get('/status', authenticate, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
    }
    const status = await oauthService.getConnectionStatus(userId);
    return res.json(status);
  });

  // POST /api/auth/google-drive/connect
  router.post('/connect', authenticate, requireEligibleConsent, connectRateLimiter, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
    }
    try {
      const { authorizationUrl } = await oauthService.createAuthorizationRequest(userId);
      return res.json({ authorizationUrl });
    } catch (err: any) {
      if (err?.message === 'DRIVE_STREAMING_NOT_CONFIGURED') {
        return res.status(503).json({
          error: 'Google Drive OAuth is not configured.',
          code: 'DRIVE_STREAMING_NOT_CONFIGURED',
        });
      }
      if (err?.message === 'DRIVE_OAUTH_STORAGE_UNAVAILABLE') {
        return res.status(503).json({
          error: 'OAuth transaction storage is unavailable.',
          code: 'DRIVE_OAUTH_STORAGE_UNAVAILABLE',
        });
      }
      return res.status(500).json({ error: 'Failed to initiate Google Drive authorization.' });
    }
  });

  // GET /api/auth/google-drive/callback
  router.get('/callback', async (req: Request, res: Response) => {
    const clientBase = (config.clientUrl || 'http://localhost:3000').replace(/\/+$/, '');
    const errorParam = typeof req.query.error === 'string' ? req.query.error : '';
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';

    if (errorParam) {
      return res.redirect(`${clientBase}/settings?drive=denied`);
    }

    try {
      await oauthService.handleOAuthCallback({ code, state });
      return res.redirect(`${clientBase}/settings?drive=connected`);
    } catch (err: any) {
      const codeParam =
        err?.message === 'DRIVE_STREAMING_NOT_CONFIGURED'
          ? 'not_configured'
          : 'auth_failed';
      return res.redirect(`${clientBase}/settings?drive=${codeParam}`);
    }
  });

  // POST /api/auth/google-drive/disconnect
  router.post('/disconnect', authenticate, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
    }
    await oauthService.disconnect(userId);
    return res.json({ disconnected: true });
  });

  // GET /api/auth/google-drive/picker-token
  router.get('/picker-token', authenticate, requireEligibleConsent, connectRateLimiter, async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
    }
    try {
      const accessToken = await oauthService.getValidAccessToken(userId);
      return res.json({ accessToken });
    } catch (err: any) {
      if (err?.message === 'DRIVE_STREAMING_NOT_CONFIGURED') {
        return res.status(503).json({
          error: 'Google Drive OAuth is not configured.',
          code: 'DRIVE_STREAMING_NOT_CONFIGURED',
        });
      }
      if (err?.message === 'HOST_DRIVE_AUTH_REQUIRED') {
        return res.status(403).json({
          error: 'Google Drive account is not connected. Please connect in Settings.',
          code: 'HOST_DRIVE_AUTH_REQUIRED',
        });
      }
      return res.status(502).json({ error: 'Failed to obtain Google Drive Picker token.' });
    }
  });

  return router;
}

export const driveOAuthRouter = createDriveOAuthRouter();
