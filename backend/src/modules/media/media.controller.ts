import { NextFunction, Response, Router } from 'express';
import { db } from '../../database';
import { Room, RoomParticipant } from '../../database/types';
import {
  authenticate,
  AuthenticatedRequest,
  requireEligibleConsent,
} from '../auth/auth.middleware';
import { googleDriveApiMediaProvider } from '../video/drive.api.provider';
import { createDistributedRateLimiter } from '../video/drive.limits';
import {
  buildDriveSourceFingerprint,
  DriveMediaProvider,
  isValidDriveFileId,
  parseByteRangeHeader,
} from '../video/drive.provider';
import { verifyDriveMediaToken } from '../video/drive.crypto';
import { resolveDriveMediaTokenSecret } from '../video/drive.stream.controller';
import { authService } from '../auth/auth.service';
import { normalizeBrowserCapabilityReport } from './browser.capabilities';
import { MediaCompatibilityResolver } from './compatibility.resolver';
import { MediaJobQueueRepository } from './job.queue.repository';
import { ProbedMediaMetadata } from './media.types';
import {
  LocalVolumeRenditionStorage,
  RenditionStorage,
} from './rendition.storage';

export interface MediaRouterDeps {
  findRoomBySlug: (slug: string) => Promise<Room | null>;
  findRoomById: (id: string) => Promise<Room | null>;
  findParticipant: (roomId: string, userId: string) => Promise<RoomParticipant | null>;
  driveProvider: DriveMediaProvider;
  queue: MediaJobQueueRepository;
  resolver: MediaCompatibilityResolver;
  storage?: RenditionStorage;
  getMediaTokenSecret?: () => string;
  isQueueReady?: () => boolean;
}

const mediaProbeRateLimiter = createDistributedRateLimiter({
  prefix: 'media-probe',
  windowMs: 5 * 60 * 1000,
  max: 30,
  keyByUser: true,
  message: 'Too many media probe requests. Please try again shortly.',
});

export function createMediaRouter(
  deps: MediaRouterDeps,
  options: {
    authMiddleware?: (req: AuthenticatedRequest, res: Response, next: NextFunction) => void | Promise<void>;
    consentMiddleware?: (req: AuthenticatedRequest, res: Response, next: NextFunction) => void | Promise<void>;
  } = {},
): Router {
  const router = Router();
  const authMw = options.authMiddleware ?? authenticate;
  const consentMw = options.consentMiddleware ?? requireEligibleConsent;

  router.post(
    '/probe',
    authMw,
    consentMw,
    mediaProbeRateLimiter,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const userId = req.user?.userId;
        if (!userId) {
          return res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
        }

        const roomSlug = typeof req.body?.roomSlug === 'string' ? req.body.roomSlug.trim() : '';
        if (!roomSlug) {
          return res.status(400).json({ error: 'roomSlug is required.', code: 'INVALID_PARAMS' });
        }

        const requestedFileId =
          typeof req.body?.fileId === 'string' ? req.body.fileId.trim() : undefined;
        if (requestedFileId !== undefined && !isValidDriveFileId(requestedFileId)) {
          return res.status(400).json({ error: 'Invalid Google Drive file ID.', code: 'INVALID_PARAMS' });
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

        if (room.currentProvider !== 'GOOGLE_DRIVE' || !room.currentVideoId) {
          return res.status(400).json({
            error: 'Room does not have a pinned Google Drive video source.',
            code: 'NO_PINNED_DRIVE_SOURCE',
          });
        }

        if (requestedFileId && requestedFileId !== room.currentVideoId) {
          return res.status(403).json({
            error: 'Requested file does not match the pinned room video source.',
            code: 'SOURCE_MISMATCH',
          });
        }

        if (!deps.driveProvider.isConfigured()) {
          return res.status(503).json({
            error: 'Google Drive provider is not configured on this server.',
            code: 'DRIVE_NOT_CONFIGURED',
          });
        }

        if (deps.isQueueReady && !deps.isQueueReady()) {
          return res.status(503).json({
            error: 'Media processing queue requires an active PostgreSQL connection.',
            code: 'MEDIA_QUEUE_UNAVAILABLE',
          });
        }

        const driveMeta = await deps.driveProvider.getMetadata(room.ownerId, room.currentVideoId);
        const sourceFingerprint = buildDriveSourceFingerprint(driveMeta);
        const capabilities = normalizeBrowserCapabilityReport(req.body?.capabilities);

        const cached = await deps.queue.findCompletedProbeBySource(
          room.currentVideoId,
          sourceFingerprint,
          'probe_v1',
        );

        if (cached && cached.probeMetadata) {
          const metadata = cached.probeMetadata as unknown as ProbedMediaMetadata;
          const compatibility = deps.resolver.resolve({ metadata, capabilities });
          return res.status(200).json({
            cached: true,
            mediaId: cached.id,
            status: cached.status,
            sourceFileId: cached.sourceFileId,
            sourceFingerprint,
            metadata,
            compatibility,
          });
        }

        const enqueued = await deps.queue.enqueueJob({
          roomId: room.id,
          roomSlug: room.slug,
          provider: 'GOOGLE_DRIVE',
          sourceFileId: room.currentVideoId,
          sourceFingerprint,
          profile: 'probe_v1',
        });

        return res.status(202).json({
          cached: false,
          created: enqueued.created,
          mediaId: enqueued.job.id,
          status: enqueued.job.status,
          sourceFileId: enqueued.job.sourceFileId,
          sourceFingerprint,
        });
      } catch (err: any) {
        if (err?.message === 'HOST_DRIVE_AUTH_REQUIRED') {
          return res.status(401).json({
            error: 'Host Google Drive authorization is required.',
            code: 'HOST_DRIVE_AUTH_REQUIRED',
          });
        }
        return next(err);
      }
    },
  );

  router.get(
    '/:mediaId/info',
    authMw,
    consentMw,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const userId = req.user?.userId;
        if (!userId) {
          return res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
        }

        const mediaId = typeof req.params.mediaId === 'string' ? req.params.mediaId.trim() : '';
        if (!mediaId || !/^[a-zA-Z0-9_-]{4,64}$/.test(mediaId)) {
          return res.status(400).json({ error: 'Invalid media ID.', code: 'INVALID_PARAMS' });
        }

        const job = await deps.queue.getJobById(mediaId);
        if (!job) {
          return res.status(404).json({ error: 'Media probe job not found.', code: 'NOT_FOUND' });
        }

        const room = job.roomId
          ? await deps.findRoomById(job.roomId)
          : typeof req.query.roomSlug === 'string'
            ? await deps.findRoomBySlug(req.query.roomSlug)
            : null;

        if (!room) {
          return res.status(403).json({ error: 'Room membership required.', code: 'FORBIDDEN' });
        }
        if (room.status === 'CLOSED') {
          return res.status(410).json({ error: 'This watch room has ended.', code: 'ROOM_CLOSED' });
        }

        const isOwner = room.ownerId === userId;
        const participant = isOwner ? null : await deps.findParticipant(room.id, userId);
        if (!isOwner && !participant) {
          return res.status(403).json({ error: 'Room membership required.', code: 'FORBIDDEN' });
        }

        const metadata = job.probeMetadata
          ? (job.probeMetadata as unknown as ProbedMediaMetadata)
          : null;
        const compatibility = metadata
          ? deps.resolver.resolve({ metadata })
          : null;

        let ready = false;
        let renditionId: string | null = null;
        let masterPlaylistUrl: string | undefined;
        const tier = typeof job.metrics?.tier === 'string' ? job.metrics.tier : null;
        const audioTracks = Array.isArray(job.metrics?.audioTracks)
          ? job.metrics.audioTracks
          : undefined;

        if (
          job.profile === 'hls_fmp4_aac_v1' &&
          job.status === 'COMPLETED' &&
          room.currentProvider === 'GOOGLE_DRIVE' &&
          room.currentVideoId === job.sourceFileId
        ) {
          const storage = deps.storage ?? defaultRenditionStorage;
          const candidateId =
            typeof job.metrics?.renditionId === 'string' ? job.metrics.renditionId : null;
          if (candidateId && storage.assetExists(room.id, candidateId, 'master.m3u8')) {
            const meta = storage.readMetadata(room.id, candidateId);
            if (meta && meta.roomId === room.id && new Date(meta.expiresAt).getTime() > Date.now()) {
              ready = true;
              renditionId = candidateId;
              masterPlaylistUrl = `/api/media/hls/${encodeURIComponent(room.slug)}/${encodeURIComponent(candidateId)}/master.m3u8`;
            }
          }
        }

        // Never expose internal filesystem paths or raw Drive credentials
        return res.status(200).json({
          mediaId: job.id,
          roomSlug: job.roomSlug,
          provider: job.provider,
          sourceFileId: job.sourceFileId,
          sourceFingerprint: job.sourceFingerprint,
          profile: job.profile,
          status: job.status,
          ready,
          renditionId,
          tier,
          audioTracks,
          masterPlaylistUrl,
          errorCode: job.errorCode,
          metadata,
          compatibility,
          createdAt: job.createdAt.toISOString(),
          updatedAt: job.updatedAt.toISOString(),
        });
      } catch (err) {
        return next(err);
      }
    },
  );

  // POST /api/media/rendition — Request or retrieve processed Tier 2/3 HLS rendition
  router.post(
    '/rendition',
    authMw,
    consentMw,
    mediaProbeRateLimiter,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const userId = req.user?.userId;
        if (!userId) {
          return res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
        }

        const roomSlug = typeof req.body?.roomSlug === 'string' ? req.body.roomSlug.trim() : '';
        if (!roomSlug) {
          return res.status(400).json({ error: 'roomSlug is required.', code: 'INVALID_PARAMS' });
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

        if (room.currentProvider !== 'GOOGLE_DRIVE' || !room.currentVideoId) {
          return res.status(400).json({
            error: 'Room does not have a pinned Google Drive video source.',
            code: 'NO_PINNED_DRIVE_SOURCE',
          });
        }

        if (!deps.driveProvider.isConfigured()) {
          return res.status(503).json({
            error: 'Google Drive provider is not configured on this server.',
            code: 'DRIVE_NOT_CONFIGURED',
          });
        }

        if (deps.isQueueReady && !deps.isQueueReady()) {
          return res.status(503).json({
            error: 'Media processing queue requires an active PostgreSQL connection.',
            code: 'MEDIA_QUEUE_UNAVAILABLE',
          });
        }

        const driveMeta = await deps.driveProvider.getMetadata(room.ownerId, room.currentVideoId);
        const sourceFingerprint = buildDriveSourceFingerprint(driveMeta);

        const existingHls = await deps.queue.findCompletedProbeBySource(
          room.currentVideoId,
          sourceFingerprint,
          'hls_fmp4_aac_v1',
        );

        const storage = deps.storage ?? defaultRenditionStorage;
        const existingRenditionId =
          typeof existingHls?.metrics?.renditionId === 'string'
            ? existingHls.metrics.renditionId
            : null;

        if (
          existingHls &&
          existingRenditionId &&
          storage.assetExists(room.id, existingRenditionId, 'master.m3u8')
        ) {
          const meta = storage.readMetadata(room.id, existingRenditionId);
          if (meta && meta.roomId === room.id && new Date(meta.expiresAt).getTime() > Date.now()) {
            return res.status(200).json({
              ready: true,
              mediaId: existingHls.id,
              renditionId: existingRenditionId,
              tier: existingHls.metrics?.tier ?? null,
              audioTracks: existingHls.metrics?.audioTracks ?? [],
              masterPlaylistUrl: `/api/media/hls/${encodeURIComponent(room.slug)}/${encodeURIComponent(existingRenditionId)}/master.m3u8`,
            });
          }
        }

        const enqueued = await deps.queue.enqueueJob({
          roomId: room.id,
          roomSlug: room.slug,
          provider: 'GOOGLE_DRIVE',
          sourceFileId: room.currentVideoId,
          sourceFingerprint,
          profile: 'hls_fmp4_aac_v1',
        });

        return res.status(202).json({
          ready: false,
          mediaId: enqueued.job.id,
          status: enqueued.job.status,
          sourceFingerprint,
        });
      } catch (err) {
        return next(err);
      }
    },
  );

  // GET /api/media/hls/:roomSlug/:renditionId/* — Secure room-scoped HLS playlist & segment delivery
  router.get(
    '/hls/:roomSlug/:renditionId/*',
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const { roomSlug, renditionId } = req.params;
        const assetPath = req.params[0] || '';
        const storage = deps.storage ?? defaultRenditionStorage;

        if (!roomSlug || !renditionId || !assetPath) {
          return res.status(400).json({ error: 'Invalid HLS asset request.', code: 'INVALID_PARAMS' });
        }

        const room = await deps.findRoomBySlug(roomSlug);
        if (!room) {
          return res.status(404).json({ error: 'Watch room not found.', code: 'NOT_FOUND' });
        }
        if (room.status === 'CLOSED') {
          return res.status(410).json({ error: 'This watch room has ended.', code: 'ROOM_CLOSED' });
        }

        // Authenticate via Bearer JWT (preferred) or scoped ?mt= media token
        let userId = req.user?.userId;
        if (!userId) {
          const authHeader = req.headers.authorization;
          if (authHeader && authHeader.startsWith('Bearer ')) {
            try {
              const verified = await authService.verifyToken(authHeader.split(' ')[1]);
              req.user = verified;
              userId = verified.userId;
            } catch {
              return res.status(401).json({ error: 'Invalid or expired token.', code: 'UNAUTHENTICATED' });
            }
          } else if (typeof req.query.mt === 'string' && room.currentVideoId) {
            const secret = (deps.getMediaTokenSecret ?? resolveDriveMediaTokenSecret)();
            const claims = verifyDriveMediaToken(
              req.query.mt,
              { roomSlug: room.slug, fileId: room.currentVideoId },
              secret,
            );
            if (claims) {
              req.user = { userId: claims.userId, email: '', username: '', role: 'USER' };
              userId = claims.userId;
            }
          }
        }

        if (!userId) {
          return res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
        }

        // Enforce consent eligibility
        let consentBlocked = false;
        await new Promise<void>((resolve) => {
          void consentMw(
            req,
            {
              ...res,
              status: (code: number) => {
                consentBlocked = true;
                res.status(code);
                return res;
              },
              json: (body: unknown) => {
                res.json(body);
                resolve();
                return res;
              },
            } as unknown as Response,
            () => resolve(),
          );
        });
        if (consentBlocked || res.headersSent) {
          return;
        }

        const isOwner = room.ownerId === userId;
        const participant = isOwner ? null : await deps.findParticipant(room.id, userId);
        if (!isOwner && !participant) {
          return res.status(403).json({ error: 'Room membership required.', code: 'FORBIDDEN' });
        }

        const meta = storage.readMetadata(room.id, renditionId);
        if (!meta || meta.roomId !== room.id) {
          return res.status(404).json({ error: 'Rendition not found.', code: 'RENDITION_NOT_FOUND' });
        }

        if (
          room.currentProvider !== 'GOOGLE_DRIVE' ||
          room.currentVideoId !== meta.sourceFileId
        ) {
          return res.status(403).json({
            error: 'Rendition does not match current pinned room source.',
            code: 'SOURCE_MISMATCH',
          });
        }

        if (new Date(meta.expiresAt).getTime() <= Date.now()) {
          storage.deleteRendition(room.id, renditionId);
          return res.status(410).json({ error: 'Rendition has expired.', code: 'RENDITION_EXPIRED' });
        }

        let assetSize: number | null = null;
        try {
          assetSize = storage.getAssetSize(room.id, renditionId, assetPath);
        } catch {
          return res.status(400).json({ error: 'Invalid HLS asset path.', code: 'INVALID_ASSET_PATH' });
        }

        if (assetSize === null) {
          return res.status(404).json({ error: 'HLS asset not found.', code: 'ASSET_NOT_FOUND' });
        }

        const lower = assetPath.toLowerCase();
        const contentType = lower.endsWith('.m3u8')
          ? 'application/vnd.apple.mpegurl'
          : lower.endsWith('.mp4')
            ? 'video/mp4'
            : lower.endsWith('.m4s')
              ? 'video/iso.segment'
              : 'application/octet-stream';

        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Content-Type', contentType);
        res.setHeader('Accept-Ranges', 'bytes');

        const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
        if (rangeHeader && assetSize > 0) {
          const parsedRange = parseByteRangeHeader(rangeHeader, assetSize);
          if (!parsedRange || !parsedRange.valid) {
            return res.status(416).set('Content-Range', `bytes */${assetSize}`).end();
          }
          res.status(206);
          res.setHeader('Content-Range', parsedRange.contentRangeHeader);
          res.setHeader('Content-Length', String(parsedRange.contentLength));
          const stream = storage.openAssetReadStream(room.id, renditionId, assetPath, {
            start: parsedRange.start,
            end: parsedRange.end,
          });
          stream.on('error', (err) => next(err));
          stream.pipe(res);
          return;
        }

        res.status(200);
        res.setHeader('Content-Length', String(assetSize));
        const stream = storage.openAssetReadStream(room.id, renditionId, assetPath);
        stream.on('error', (err) => next(err));
        stream.pipe(res);
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  return router;
}

export const defaultRenditionStorage = new LocalVolumeRenditionStorage();

export const mediaJobQueue = new MediaJobQueueRepository(
  () => db.getPool(),
  () => db.isPostgres(),
);

export const mediaRouter = createMediaRouter({
  findRoomBySlug: (slug) => db.findRoomBySlug(slug),
  findRoomById: (id) => db.findRoomById(id),
  findParticipant: (roomId, userId) => db.findParticipant(roomId, userId),
  driveProvider: googleDriveApiMediaProvider,
  queue: mediaJobQueue,
  resolver: new MediaCompatibilityResolver(),
  storage: defaultRenditionStorage,
  isQueueReady: () => db.isPostgres(),
});
