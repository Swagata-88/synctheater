import { Request, Response, NextFunction } from 'express';
import { authService, AuthTokenPayload } from './auth.service';
import { db } from '../../database';
import { getConsentRestrictionDetails, isAccountRestrictedForConsent } from './age.service';

export interface AuthenticatedRequest extends Request {
  user?: AuthTokenPayload;
}

export async function authenticate(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required. Missing Bearer token.' });
  }

  const token = authHeader.split(' ')[1];
  try {
    const payload = await authService.verifyToken(token);
    let userRecord;
    try {
      userRecord = await db.findUserById(payload.userId);
    } catch (dbErr: any) {
      console.error('[AuthMiddleware] Session eligibility lookup failed', {
        userId: payload.userId,
        errorName: typeof dbErr?.name === 'string' ? dbErr.name : 'Error',
      });
      return res.status(503).json({
        error: 'Unable to verify session status at this time. Please try again later.',
        code: 'SERVICE_UNAVAILABLE',
      });
    }

    if (userRecord?.consentStatus === 'WITHDRAWN') {
      return res.status(403).json({
        error: 'Access denied: Guardian consent has been withdrawn for this account.',
        code: 'GUARDIAN_CONSENT_WITHDRAWN',
        consentStatus: userRecord.consentStatus,
      });
    }

    req.user = payload;
    next();
  } catch (err: any) {
    return res.status(401).json({ error: err.message || 'Invalid or expired token.' });
  }
}

export async function optionalAuthenticate(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    try {
      const payload = await authService.verifyToken(token);
      req.user = payload;
    } catch (e) {
      // Ignore for optional auth
    }
  }
  next();
}

export async function requireEligibleConsent(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  if (!req.user?.userId) {
    return res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
  }

  try {
    const user = await db.findUserById(req.user.userId);
    if (!user) {
      return res.status(401).json({
        error: 'Authentication required. User account not found.',
        code: 'UNAUTHENTICATED',
      });
    }

    if (isAccountRestrictedForConsent(user)) {
      const details = getConsentRestrictionDetails(user);
      return res.status(403).json({
        error: details.message,
        code: details.code,
        ageBand: user.ageBand || 'UNVERIFIED',
        consentStatus: user.consentStatus,
      });
    }

    return next();
  } catch (err: any) {
    console.error('[AuthMiddleware] Consent eligibility check failed', {
      userId: req.user.userId,
      errorName: typeof err?.name === 'string' ? err.name : 'Error',
    });
    return res.status(503).json({
      error: 'Unable to verify account eligibility at this time. Please try again later.',
      code: 'SERVICE_UNAVAILABLE',
    });
  }
}
