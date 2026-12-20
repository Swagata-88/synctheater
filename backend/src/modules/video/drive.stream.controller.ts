import type { Response, NextFunction } from 'express';
import crypto from 'crypto';
import type { AuthenticatedRequest } from '../auth/auth.middleware';
import { config } from '../../config';
import { db } from '../../database';
import { getConsentRestrictionDetails, isAccountRestrictedForConsent } from '../auth/age.service';
import {
  DriveAuthorizationStore,
  DriveMediaProvider,
  isValidDriveFileId,
  parseByteRangeHeader,
  pipeDriveStreamToResponse,
  sanitizeDiagnosticCode,
} from './drive.provider';
import { googleDriveApiMediaProvider } from './drive.api.provider';
import { driveAuthStore } from './drive.auth.store';
import { signDriveMediaToken, verifyDriveMediaToken } from './drive.crypto';
import { authService } from '../auth/auth.service';

import {
  DriveStreamConcurrencyTracker,
  driveStreamConcurrencyTracker,
} from './drive.limits';

export interface DriveStreamHandlerDeps {
  findRoomBySlug: typeof db.findRoomBySlug;
  findParticipant: typeof db.findParticipant;
  findUserById?: typeof db.findUserById;
  driveProvider: DriveMediaProvider;
  authStore?: DriveAuthorizationStore;
  getMediaTokenSecret?: () => string;
  concurrencyTracker?: DriveStreamConcurrencyTracker;
}

let ephemeralDevMediaSecret: string | null = null;

export function resolveDriveMediaTokenSecret(): string {
  const explicit = (process.env.DRIVE_MEDIA_TOKEN_SECRET || config.googleDrive.mediaTokenSecret || '').trim();
  if (explicit) return explicit;

  const isProd = process.env.NODE_ENV === 'production' || config.env === 'production';
  if (isProd) {
    throw new Error('DRIVE_MEDIA_TOKEN_SECRET_MISSING');
  }

  // Non-production local dev/test fallback: isolated per-process CSPRNG secret (never derived from JWT or Drive encryption keys)
  if (!ephemeralDevMediaSecret) {
    ephemeralDevMediaSecret = crypto.randomBytes(32).toString('hex');
  }
  return ephemeralDevMediaSecret;
}

/**
 * Authenticates either via standard Authorization Bearer JWT (via authService)
 * or via a short-lived room/file-scoped `?mt=` media playback token.
 */
export async function authenticateDriveMediaRequest(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
  getSecret: () => string = resolveDriveMediaTokenSecret
) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    try {
      req.user = await authService.verifyToken(token);
      return next();
    } catch (err: any) {
      return res.status(401).json({ error: err.message || 'Invalid or expired token.' });
    }
  }

  const mediaToken = typeof req.query.mt === 'string' ? req.query.mt : '';
  const { roomSlug, fileId } = req.params;
  try {
    const claims = verifyDriveMediaToken(mediaToken, { roomSlug, fileId }, getSecret());
    if (!claims) {
      return res.status(401).json({
        error: 'Authentication required. Missing or invalid media token.',
        code: 'UNAUTHENTICATED',
      });
    }

    req.user = { userId: claims.userId, email: '', username: '', role: 'USER' };
    return next();
  } catch (err) {
    return next(err);
  }
}

/**
 * Issues a short-lived, room-and-file-bound media token for HTML5 <video src>.
 */
export function createDrivePlaybackTokenHandler(
  deps: Pick<DriveStreamHandlerDeps, 'findRoomBySlug' | 'findParticipant' | 'authStore' | 'getMediaTokenSecret'>
) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      }
      const { roomSlug, fileId } = req.params;
      if (!roomSlug || !isValidDriveFileId(fileId)) {
        return res.status(400).json({ error: 'Invalid room or Google Drive file ID.', code: 'INVALID_PARAMS' });
      }
      const room = await deps.findRoomBySlug(roomSlug);
      if (!room) {
        return res.status(404).json({ error: 'Watch room not found.', code: 'NOT_FOUND' });
      }
      if (room.status === 'CLOSED') {
        return res.status(410).json({ error: 'This watch room has ended.', code: 'ROOM_CLOSED' });
      }
      const isOwner = room.ownerId === userId;
      const participant = isOwner ? null : await deps.findParticipant(room.id, userId);
      if (!isOwner && !participant) {
        return res.status(403).json({ error: 'Room membership required.', code: 'FORBIDDEN' });
      }
      if (room.currentProvider !== 'GOOGLE_DRIVE' || room.currentVideoId !== fileId) {
        return res.status(403).json({
          error: 'Requested Google Drive file is not authorized for this room.',
          code: 'UNAUTHORIZED_FILE',
        });
      }
      if (deps.authStore) {
        const hostTokens = await deps.authStore.getTokensForHost(room.ownerId);
        if (
          !hostTokens ||
          !hostTokens.accessToken ||
          (!hostTokens.refreshToken && hostTokens.expiresAt <= Date.now())
        ) {
          return res.status(403).json({
            error: 'Room host has not authorized Google Drive streaming.',
            code: 'HOST_DRIVE_AUTH_REQUIRED',
          });
        }
      }

      const secret = (deps.getMediaTokenSecret || resolveDriveMediaTokenSecret)();
      const mediaToken = signDriveMediaToken({ userId, roomSlug, fileId, ttlSeconds: 600 }, secret);
      return res.json({ mediaToken, expiresInSeconds: 600 });
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Creates the authenticated `GET /api/video/drive/:roomSlug/:fileId` handler.
 * Enforces room membership, room-authorized file pinning, host Drive OAuth check,
 * downloadable video verification, HTTP Range validation, and per-user/per-room
 * concurrent stream limits without exposing OAuth tokens.
 */
export function createDriveStreamHandler(deps: DriveStreamHandlerDeps) {
  return async (req: AuthenticatedRequest, res: Response) => {
    let releaseStreamSlot: (() => void) | null = null;
    let detachEarlyDisconnect: (() => void) | null = null;
    let currentOperation: 'metadata' | 'media_download' = 'metadata';
    try {
      res.setHeader('Referrer-Policy', 'no-referrer');

      // 1. Require authenticated SYNCTHEATER user
      const userId = req.user?.userId;
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      }

      // 2. Validate route parameters
      const { roomSlug, fileId } = req.params;
      if (!roomSlug || !isValidDriveFileId(fileId)) {
        return res.status(400).json({ error: 'Invalid room or Google Drive file ID.', code: 'INVALID_PARAMS' });
      }

      // 3. Look up room and enforce active lifecycle
      const room = await deps.findRoomBySlug(roomSlug);
      if (!room) {
        return res.status(404).json({ error: 'Watch room not found.', code: 'NOT_FOUND' });
      }
      if (room.status === 'CLOSED') {
        return res.status(410).json({ error: 'This watch room has ended.', code: 'ROOM_CLOSED' });
      }

      // 4. Enforce room membership (owner or admitted participant only; blocks cross-room access)
      const isOwner = room.ownerId === userId;
      const participant = isOwner ? null : await deps.findParticipant(room.id, userId);
      if (!isOwner && !participant) {
        return res.status(403).json({ error: 'Room membership required.', code: 'FORBIDDEN' });
      }

      // 4b. Re-verify current account & consent eligibility (blocks withdrawn/restricted ?mt= tokens)
      if (deps.findUserById) {
        let requestingUser;
        let hostUser;
        try {
          requestingUser = await deps.findUserById(userId);
          hostUser = isOwner ? requestingUser : await deps.findUserById(room.ownerId);
        } catch (dbErr: any) {
          console.error('[DriveStream] Consent eligibility check failed', {
            userId,
            roomSlug,
            errorName: typeof dbErr?.name === 'string' ? dbErr.name : 'Error',
          });
          return res.status(503).json({
            error: 'Unable to verify account eligibility at this time. Please try again later.',
            code: 'SERVICE_UNAVAILABLE',
          });
        }
        if (!requestingUser) {
          return res.status(401).json({
            error: 'Authentication required. User account not found.',
            code: 'UNAUTHENTICATED',
          });
        }
        if (isAccountRestrictedForConsent(requestingUser)) {
          const details = getConsentRestrictionDetails(requestingUser);
          return res.status(403).json({
            error: details.message,
            code: details.code,
            ageBand: requestingUser.ageBand || 'UNVERIFIED',
            consentStatus: requestingUser.consentStatus,
          });
        }
        if (hostUser && isAccountRestrictedForConsent(hostUser)) {
          const hostDetails = getConsentRestrictionDetails(hostUser);
          return res.status(403).json({
            error: 'Room host is not eligible to stream Google Drive media.',
            code: hostDetails.code,
          });
        }
      }

      // 5. Enforce room-authorized video pinning (arbitrary fileId is never authorized)
      if (room.currentProvider !== 'GOOGLE_DRIVE' || room.currentVideoId !== fileId) {
        return res.status(403).json({
          error: 'Requested Google Drive file is not authorized for this room.',
          code: 'UNAUTHORIZED_FILE',
        });
      }

      // 6. Verify Google Drive streaming provider is configured
      if (!deps.driveProvider.isConfigured()) {
        return res.status(503).json({
          error: 'Google Drive OAuth streaming is not configured yet.',
          code: 'DRIVE_STREAMING_NOT_CONFIGURED',
        });
      }

      // 7. Verify host's Google Drive OAuth authorization
      if (deps.authStore) {
        const hostTokens = await deps.authStore.getTokensForHost(room.ownerId);
        if (!hostTokens || !hostTokens.accessToken) {
          return res.status(403).json({
            error: 'Room host has not authorized Google Drive streaming.',
            code: 'HOST_DRIVE_AUTH_REQUIRED',
          });
        }
      }

      // 8. Verify file metadata, video MIME type, and download permission
      const metadata = await deps.driveProvider.getMetadata(room.ownerId, fileId);
      if (!metadata.canDownload) {
        return res.status(403).json({
          error: 'Google Drive file owner has disabled downloads for this file.',
          code: 'DRIVE_DOWNLOAD_RESTRICTED',
        });
      }
      if (!metadata.mimeType.startsWith('video/')) {
        return res.status(415).json({
          error: 'Requested Google Drive file is not a supported video MIME type.',
          code: 'UNSUPPORTED_MEDIA_TYPE',
        });
      }

      // 9. Validate HTTP Range header if present
      const rangeHeader = req.headers.range;
      const parsedRange = parseByteRangeHeader(rangeHeader, metadata.sizeBytes);
      if (parsedRange && !parsedRange.valid) {
        res.setHeader('Content-Range', `bytes */${metadata.sizeBytes}`);
        return res.status(416).json({ error: 'Requested range not satisfiable.', code: 'RANGE_NOT_SATISFIABLE' });
      }

      // 10. Acquire per-user and per-room concurrent stream slot (after full authorization)
      const tracker = deps.concurrencyTracker ?? driveStreamConcurrencyTracker;
      const slot = tracker.tryAcquire(userId, room.id);
      if (!slot.allowed) {
        const activeCounts = tracker.getActiveCounts(userId, room.id);
        console.warn('[DriveConcurrency] Stream rejected (429)', {
          code: slot.code,
          userId,
          roomSlug,
          activeUserStreams: activeCounts.user,
          activeRoomStreams: activeCounts.room,
        });
        return res.status(429).json({ error: slot.message, code: slot.code });
      }
      releaseStreamSlot = slot.release;

      let clientDisconnected = false;
      const onEarlyDisconnect = () => {
        if (!res.writableEnded) {
          clientDisconnected = true;
          releaseStreamSlot?.();
        }
      };
      detachEarlyDisconnect = () => {
        req.off('aborted', onEarlyDisconnect);
        res.off('close', onEarlyDisconnect);
      };
      req.on('aborted', onEarlyDisconnect);
      res.on('close', onEarlyDisconnect);

      if (req.destroyed || res.destroyed || res.writableEnded) {
        detachEarlyDisconnect();
        releaseStreamSlot();
        return;
      }

      // 11. Open upstream stream and pipe directly to response
      currentOperation = 'media_download';
      const upstream = await deps.driveProvider.openMediaStream({
        hostUserId: room.ownerId,
        fileId,
        range: parsedRange || undefined,
        expectedTotalSize: metadata.sizeBytes > 0 ? metadata.sizeBytes : undefined,
      });

      detachEarlyDisconnect();
      if (clientDisconnected || req.destroyed || res.destroyed || res.writableEnded) {
        if (!upstream.stream.destroyed) {
          upstream.stream.destroy();
        }
        releaseStreamSlot();
        return;
      }

      return pipeDriveStreamToResponse(req, res, upstream, releaseStreamSlot);
    } catch (err: any) {
      detachEarlyDisconnect?.();
      releaseStreamSlot?.();
      console.error('[DriveStream] Request failed', {
        operation: currentOperation,
        roomSlug: req.params?.roomSlug,
        fileId: req.params?.fileId,
        errorCode: sanitizeDiagnosticCode(err?.message || err?.code),
        headersSent: res.headersSent,
      });
      if (err?.message === 'DRIVE_STREAMING_NOT_CONFIGURED') {
        return res.status(503).json({
          error: 'Google Drive OAuth streaming is not configured yet.',
          code: 'DRIVE_STREAMING_NOT_CONFIGURED',
        });
      }
      if (err?.message === 'HOST_DRIVE_AUTH_REQUIRED') {
        return res.status(403).json({
          error: 'Room host has not authorized Google Drive streaming.',
          code: 'HOST_DRIVE_AUTH_REQUIRED',
        });
      }
      if (!res.headersSent) {
        return res.status(502).json({
          error: 'Unable to stream Google Drive media.',
          code: 'DRIVE_UPSTREAM_ERROR',
        });
      }
    }
  };
}

export const drivePlaybackTokenHandler = createDrivePlaybackTokenHandler({
  findRoomBySlug: db.findRoomBySlug.bind(db),
  findParticipant: db.findParticipant.bind(db),
  authStore: driveAuthStore,
});

export const driveStreamHandler = createDriveStreamHandler({
  findRoomBySlug: db.findRoomBySlug.bind(db),
  findParticipant: db.findParticipant.bind(db),
  findUserById: db.findUserById.bind(db),
  driveProvider: googleDriveApiMediaProvider,
  authStore: driveAuthStore,
});
