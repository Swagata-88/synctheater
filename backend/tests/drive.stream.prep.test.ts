import express from 'express';
import request from 'supertest';
import { EventEmitter } from 'events';
import { PassThrough, Readable } from 'stream';
import { describe, it, expect, vi } from 'vitest';
import {
  parseByteRangeHeader,
  pipeDriveStreamToResponse,
  UnconfiguredDriveMediaProvider,
  DriveMediaProvider,
  DriveAuthorizationStore,
} from '../src/modules/video/drive.provider';
import { createDriveStreamHandler } from '../src/modules/video/drive.stream.controller';

describe('Phase 17 Stage 3: Google Drive Streaming Architecture Preparation', () => {
  describe('parseByteRangeHeader', () => {
    it('parses bounded byte ranges and clamps end to totalSize - 1', () => {
      const r1 = parseByteRangeHeader('bytes=0-99', 1000);
      expect(r1).toEqual({
        valid: true,
        start: 0,
        end: 99,
        contentLength: 100,
        contentRangeHeader: 'bytes 0-99/1000',
      });

      const r2 = parseByteRangeHeader('bytes=950-2000', 1000);
      expect(r2).toEqual({
        valid: true,
        start: 950,
        end: 999,
        contentLength: 50,
        contentRangeHeader: 'bytes 950-999/1000',
      });
    });

    it('parses open-ended and suffix byte ranges', () => {
      const open = parseByteRangeHeader('bytes=900-', 1000);
      expect(open?.valid).toBe(true);
      expect(open?.start).toBe(900);
      expect(open?.end).toBe(999);
      expect(open?.contentLength).toBe(100);

      const suffix = parseByteRangeHeader('bytes=-25', 1000);
      expect(suffix?.valid).toBe(true);
      expect(suffix?.start).toBe(975);
      expect(suffix?.end).toBe(999);
      expect(suffix?.contentLength).toBe(25);
    });

    it('rejects malformed, multi-range, and out-of-bounds Range headers', () => {
      expect(parseByteRangeHeader('bytes=1000-1050', 1000)?.valid).toBe(false);
      expect(parseByteRangeHeader('bytes=50-10', 1000)?.valid).toBe(false);
      expect(parseByteRangeHeader('bytes=0-10, 20-30', 1000)?.valid).toBe(false);
      expect(parseByteRangeHeader('items=0-10', 1000)?.valid).toBe(false);
      expect(parseByteRangeHeader(undefined, 1000)).toBeNull();
    });
  });

  describe('createDriveStreamHandler (local fixture tests, no Google OAuth credentials)', () => {
    const baseRoom = {
      id: 'room-1',
      slug: 'cinema-one',
      name: 'Cinema One',
      privacy: 'PRIVATE' as const,
      maxCapacity: 25,
      ownerId: 'host-1',
      currentVideoId: 'driveFile12345',
      currentVideoUrl: 'https://drive.google.com/file/d/driveFile12345/view',
      currentProvider: 'GOOGLE_DRIVE' as const,
      status: 'ACTIVE' as const,
      createdAt: new Date(),
    };

    const buildApp = (opts: {
      userId?: string;
      room?: typeof baseRoom | null;
      isMember?: boolean;
      provider?: DriveMediaProvider;
      authStore?: DriveAuthorizationStore;
    }) => {
      const app = express();
      const handler = createDriveStreamHandler({
        findRoomBySlug: vi.fn().mockResolvedValue(opts.room === undefined ? baseRoom : opts.room),
        findParticipant: vi.fn().mockResolvedValue(
          opts.isMember ? { id: 'p-1', roomId: 'room-1', userId: opts.userId || 'guest-1', role: 'PARTICIPANT' } : null
        ),
        driveProvider: opts.provider || new UnconfiguredDriveMediaProvider(),
        authStore: opts.authStore,
      });

      app.get('/api/video/drive/:roomSlug/:fileId', (req, res, next) => {
        if (opts.userId) {
          (req as any).user = { userId: opts.userId, username: 'tester', role: 'USER' };
        }
        return handler(req as any, res).catch(next);
      });
      return app;
    };

    it('rejects unauthenticated requests with 401', async () => {
      const app = buildApp({ userId: undefined });
      const res = await request(app).get('/api/video/drive/cinema-one/driveFile12345');
      expect(res.status).toBe(401);
    });

    it('rejects cross-room / non-member access with 403', async () => {
      const app = buildApp({ userId: 'outsider-99', isMember: false });
      const res = await request(app).get('/api/video/drive/cinema-one/driveFile12345');
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
    });

    it('rejects arbitrary file IDs not authorized for the room with 403', async () => {
      const app = buildApp({ userId: 'guest-1', isMember: true });
      const res = await request(app).get('/api/video/drive/cinema-one/arbitraryOtherFile99');
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('UNAUTHORIZED_FILE');
    });

    it('returns 503 DRIVE_STREAMING_NOT_CONFIGURED when OAuth credentials are not provisioned', async () => {
      const app = buildApp({ userId: 'host-1' });
      const res = await request(app).get('/api/video/drive/cinema-one/driveFile12345');
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('DRIVE_STREAMING_NOT_CONFIGURED');
    });

    it('rejects when host has not authorized Google Drive access', async () => {
      const mockProvider: DriveMediaProvider = {
        isConfigured: () => true,
        getMetadata: vi.fn(),
        openMediaStream: vi.fn(),
      };
      const mockAuthStore: DriveAuthorizationStore = {
        getTokensForHost: vi.fn().mockResolvedValue(null),
        saveTokensForHost: vi.fn(),
        revokeTokensForHost: vi.fn(),
      };
      const app = buildApp({ userId: 'guest-1', isMember: true, provider: mockProvider, authStore: mockAuthStore });
      const res = await request(app).get('/api/video/drive/cinema-one/driveFile12345');
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('HOST_DRIVE_AUTH_REQUIRED');
    });

    it('streams 206 Partial Content with local fixture without exposing OAuth tokens', async () => {
      const payload = Buffer.from('0123456789abcdef');
      const mockProvider: DriveMediaProvider = {
        isConfigured: () => true,
        getMetadata: vi.fn().mockResolvedValue({
          fileId: 'driveFile12345',
          name: 'movie.mp4',
          mimeType: 'video/mp4',
          sizeBytes: payload.length,
          canDownload: true,
        }),
        openMediaStream: vi.fn().mockImplementation(async ({ range }) => {
          const slice = range ? payload.subarray(range.start, range.end + 1) : payload;
          return {
            stream: Readable.from([slice]),
            statusCode: range ? 206 : 200,
            contentType: 'video/mp4',
            contentLength: slice.length,
            contentRange: range?.contentRangeHeader,
            acceptRanges: 'bytes',
          };
        }),
      };
      const mockAuthStore: DriveAuthorizationStore = {
        getTokensForHost: vi.fn().mockResolvedValue({
          hostUserId: 'host-1',
          accessToken: 'secret-host-token-never-expose',
          expiresAt: Date.now() + 3600_000,
          scope: 'https://www.googleapis.com/auth/drive.file',
        }),
        saveTokensForHost: vi.fn(),
        revokeTokensForHost: vi.fn(),
      };

      const app = buildApp({ userId: 'guest-1', isMember: true, provider: mockProvider, authStore: mockAuthStore });
      const res = await request(app)
        .get('/api/video/drive/cinema-one/driveFile12345')
        .set('Range', 'bytes=4-9');

      expect(res.status).toBe(206);
      expect(res.headers['content-range']).toBe('bytes 4-9/16');
      expect(res.headers['accept-ranges']).toBe('bytes');
      expect(res.headers['cache-control']).toBe('private, no-store, max-age=0');
      expect(JSON.stringify(res.headers)).not.toContain('secret-host-token-never-expose');
      expect(Buffer.from(res.body).toString('utf8')).toBe('456789');
    });

    it('rejects invalid Range header with 416', async () => {
      const mockProvider: DriveMediaProvider = {
        isConfigured: () => true,
        getMetadata: vi.fn().mockResolvedValue({
          fileId: 'driveFile12345',
          name: 'movie.mp4',
          mimeType: 'video/mp4',
          sizeBytes: 16,
          canDownload: true,
        }),
        openMediaStream: vi.fn(),
      };
      const app = buildApp({ userId: 'guest-1', isMember: true, provider: mockProvider });
      const res = await request(app)
        .get('/api/video/drive/cinema-one/driveFile12345')
        .set('Range', 'bytes=100-200');

      expect(res.status).toBe(416);
      expect(res.headers['content-range']).toBe('bytes */16');
    });
  });

  describe('pipeDriveStreamToResponse lifecycle', () => {
    function createMockRes() {
      const headers = new Map<string, string>();
      const chunks: Buffer[] = [];
      const res = new PassThrough() as unknown as express.Response & PassThrough & {
        statusCode: number;
        headersSent: boolean;
        writableEnded: boolean;
        jsonBody?: any;
      };
      res.statusCode = 200;
      res.headersSent = false;
      res.status = ((code: number) => {
        res.statusCode = code;
        return res;
      }) as any;
      res.setHeader = ((k: string, v: string) => {
        headers.set(k.toLowerCase(), String(v));
        return res;
      }) as any;
      res.removeHeader = ((k: string) => {
        headers.delete(k.toLowerCase());
      }) as any;
      res.json = ((body: any) => {
        res.jsonBody = body;
        res.headersSent = true;
        res.end();
        return res;
      }) as any;
      res.on('data', (chunk: Buffer) => {
        res.headersSent = true;
        chunks.push(chunk);
      });
      return { res, headers, chunks };
    }

    it('does not destroy upstream stream when req emits close during normal GET streaming', async () => {
      const req = new EventEmitter() as unknown as express.Request;
      const { res, chunks } = createMockRes();
      const upstreamStream = new PassThrough({ autoDestroy: false });
      const destroySpy = vi.spyOn(upstreamStream, 'destroy');

      pipeDriveStreamToResponse(req, res, {
        stream: upstreamStream,
        statusCode: 200,
        contentType: 'video/mp4',
        contentLength: 10,
        acceptRanges: 'bytes',
      });

      // Node emits req 'close' as soon as the GET request message is drained
      req.emit('close');
      expect(destroySpy).not.toHaveBeenCalled();

      upstreamStream.write(Buffer.from('hello'));
      upstreamStream.end(Buffer.from('world'));

      await new Promise((r) => res.on('finish', r));
      // Normal completion emits 'close' after 'finish' (writableEnded === true)
      res.emit('close');

      expect(destroySpy).not.toHaveBeenCalled();
      expect(Buffer.concat(chunks).toString('utf8')).toBe('helloworld');
    });

    it('destroys upstream stream on genuine premature client disconnect (res.close before finish)', () => {
      const req = new EventEmitter() as unknown as express.Request;
      const { res } = createMockRes();
      const upstreamStream = new PassThrough();
      const destroySpy = vi.spyOn(upstreamStream, 'destroy');

      pipeDriveStreamToResponse(req, res, {
        stream: upstreamStream,
        statusCode: 200,
        contentType: 'video/mp4',
        contentLength: 100,
        acceptRanges: 'bytes',
      });

      res.emit('close');
      expect(destroySpy).toHaveBeenCalledTimes(1);
    });

    it('clears staged media headers and returns 502 JSON on upstream error before headers are sent', () => {
      const req = new EventEmitter() as unknown as express.Request;
      const { res, headers } = createMockRes();
      const upstreamStream = new PassThrough();

      pipeDriveStreamToResponse(req, res, {
        stream: upstreamStream,
        statusCode: 206,
        contentType: 'video/mp4',
        contentLength: 50,
        contentRange: 'bytes 0-49/100',
        acceptRanges: 'bytes',
      });

      upstreamStream.emit('error', new Error('upstream reset'));

      expect(res.statusCode).toBe(502);
      expect(res.jsonBody).toEqual({
        error: 'Upstream Google Drive stream interrupted.',
        code: 'DRIVE_UPSTREAM_ERROR',
      });
      expect(headers.has('content-length')).toBe(false);
      expect(headers.has('content-range')).toBe(false);
    });
  });
});
