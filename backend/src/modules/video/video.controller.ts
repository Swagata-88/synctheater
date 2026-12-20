import { Router, Request, Response } from 'express';
import { videoService } from './video.service';
import { authenticate, AuthenticatedRequest, requireEligibleConsent } from '../auth/auth.middleware';
import {
  authenticateDriveMediaRequest,
  drivePlaybackTokenHandler,
  driveStreamHandler,
} from './drive.stream.controller';
import { createDistributedRateLimiter } from './drive.limits';
import { isValidDriveFileId } from './drive.provider';
import { googleDriveApiMediaProvider } from './drive.api.provider';

export const videoRouter = Router();

const playbackTokenRateLimiter = createDistributedRateLimiter({
  prefix: 'drive-playback-token',
  windowMs: 5 * 60 * 1000,
  max: 30,
  keyByUser: true,
  message: 'Too many playback token requests. Please try again shortly.',
});

const driveStreamRateLimiter = createDistributedRateLimiter({
  prefix: 'drive-stream',
  windowMs: 60 * 1000,
  max: 120,
  keyByUser: true,
  message: 'Too many media stream requests. Please slow down.',
});

// POST /api/video/resolve
videoRouter.post('/resolve', (req: Request, res: Response) => {
  const { url } = req.body;
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: 'URL string is required in request body.' });
  }

  const resolved = videoService.resolveUrl(url);
  return res.json({
    success: resolved.isSupported,
    ...resolved,
  });
});

// POST /api/video/drive/:roomSlug/:fileId/playback-token (Scoped media token for HTML5 <video>)
videoRouter.post(
  '/drive/:roomSlug/:fileId/playback-token',
  authenticate,
  requireEligibleConsent,
  playbackTokenRateLimiter,
  drivePlaybackTokenHandler
);

// GET /api/video/drive/:roomSlug/:fileId (Stage 4.2 — returns 503 until OAuth is configured)
videoRouter.get(
  '/drive/:roomSlug/:fileId',
  (req, res, next) => authenticateDriveMediaRequest(req, res, next),
  driveStreamRateLimiter,
  driveStreamHandler
);

// POST /api/video/drive/validate (Phase 17.5.2 — validate Picker-selected file metadata on backend)
videoRouter.post(
  '/drive/validate',
  authenticate,
  requireEligibleConsent,
  playbackTokenRateLimiter,
  async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
    }

    const fileId = typeof req.body?.fileId === 'string' ? req.body.fileId.trim() : '';
    if (!isValidDriveFileId(fileId)) {
      return res.status(400).json({ error: 'Invalid Google Drive file ID.', code: 'INVALID_DRIVE_FILE_ID' });
    }

    try {
      const metadata = await googleDriveApiMediaProvider.getMetadata(userId, fileId);
      if (!metadata.mimeType.startsWith('video/')) {
        return res.status(415).json({
          error: 'Selected Google Drive file is not a supported video type.',
          code: 'UNSUPPORTED_MEDIA_TYPE',
        });
      }
      if (!metadata.canDownload) {
        return res.status(403).json({
          error: 'Google Drive file owner has disabled downloads for this file.',
          code: 'DRIVE_DOWNLOAD_RESTRICTED',
        });
      }

      return res.json({
        valid: true,
        fileId: metadata.fileId,
        name: metadata.name,
        mimeType: metadata.mimeType,
        sizeBytes: metadata.sizeBytes,
        shareUrl: `https://drive.google.com/file/d/${metadata.fileId}/view`,
      });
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
      return res.status(502).json({
        error: 'Unable to validate Google Drive file metadata.',
        code: 'DRIVE_METADATA_FAILED',
      });
    }
  }
);
