import crypto from 'crypto';
import { Readable } from 'stream';
import type { Request, Response } from 'express';

/**
 * Least-privilege Google Drive OAuth scopes:
 * - `https://www.googleapis.com/auth/drive.file`: Per-file access granted via Google Picker
 *   or created by the app. Does NOT grant access to arbitrary pasted Drive URLs unless
 *   the host selects the file via Google Picker.
 * - `https://www.googleapis.com/auth/drive.readonly`: Required only if arbitrary pasted
 *   Drive URLs must be streamed without Google Picker (restricted scope; requires Google
 *   OAuth verification for production).
 */
export const RECOMMENDED_DRIVE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
] as const;

export interface DriveOAuthTokenSet {
  hostUserId: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt: number; // epoch ms
  scope: string;
}

export interface DriveVideoMetadata {
  fileId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  canDownload: boolean;
  md5Checksum?: string;
  modifiedTime?: string;
  headRevisionId?: string;
}

export function buildDriveSourceFingerprint(metadata: DriveVideoMetadata): string {
  const versionParts: string[] = [];
  if (metadata.headRevisionId) versionParts.push(`rev=${metadata.headRevisionId}`);
  if (metadata.md5Checksum) versionParts.push(`md5=${metadata.md5Checksum}`);
  if (metadata.modifiedTime) versionParts.push(`mod=${metadata.modifiedTime}`);

  const base =
    versionParts.length > 0
      ? `ver:${metadata.fileId}:${metadata.sizeBytes}:${versionParts.join(':')}`
      : `fallback:${metadata.fileId}:${metadata.sizeBytes}:${metadata.mimeType}:${metadata.name}`;

  return crypto.createHash('sha256').update(base).digest('hex');
}

export interface ParsedByteRange {
  valid: boolean;
  start: number;
  end: number;
  contentLength: number;
  contentRangeHeader: string;
}

export interface DriveUpstreamStreamResult {
  stream: Readable;
  statusCode: 200 | 206;
  contentType: string;
  contentLength?: number;
  contentRange?: string;
  acceptRanges: 'bytes' | 'none';
}

export interface DriveAuthorizationStore {
  getTokensForHost(hostUserId: string): Promise<DriveOAuthTokenSet | null>;
  saveTokensForHost(tokens: DriveOAuthTokenSet): Promise<void>;
  revokeTokensForHost(hostUserId: string): Promise<void>;
}

export interface DriveMediaProvider {
  isConfigured(): boolean;
  getMetadata(hostUserId: string, fileId: string): Promise<DriveVideoMetadata>;
  openMediaStream(params: {
    hostUserId: string;
    fileId: string;
    range?: ParsedByteRange;
    expectedTotalSize?: number;
  }): Promise<DriveUpstreamStreamResult>;
}

const DRIVE_FILE_ID_REGEX = /^[a-zA-Z0-9_-]{10,128}$/;

export function isValidDriveFileId(fileId: string): boolean {
  return typeof fileId === 'string' && DRIVE_FILE_ID_REGEX.test(fileId);
}

/**
 * Extracts a short, allowlisted diagnostic identifier without exposing tokens,
 * URLs, headers, or arbitrary upstream response payloads.
 */
export function sanitizeDiagnosticCode(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return /^[a-zA-Z0-9_.:-]{1,64}$/.test(trimmed) ? trimmed : undefined;
}

/**
 * Parses and validates an HTTP `Range: bytes=start-end` header against `totalSize`.
 * Rejects multi-range requests, negative bounds, out-of-bounds offsets, and inverted ranges.
 */
export function parseByteRangeHeader(
  rangeHeader: string | undefined,
  totalSize: number
): ParsedByteRange | null {
  if (!rangeHeader) return null;
  if (!Number.isFinite(totalSize) || totalSize <= 0) {
    return { valid: false, start: 0, end: 0, contentLength: 0, contentRangeHeader: '' };
  }

  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) {
    return { valid: false, start: 0, end: 0, contentLength: 0, contentRangeHeader: '' };
  }

  const [, startStr, endStr] = match;
  if (!startStr && !endStr) {
    return { valid: false, start: 0, end: 0, contentLength: 0, contentRangeHeader: '' };
  }

  let start: number;
  let end: number;

  if (!startStr && endStr) {
    // Suffix byte range: bytes=-N (last N bytes)
    const suffixLength = Number(endStr);
    if (!Number.isInteger(suffixLength) || suffixLength <= 0) {
      return { valid: false, start: 0, end: 0, contentLength: 0, contentRangeHeader: '' };
    }
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Number(endStr) : totalSize - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
      return { valid: false, start: 0, end: 0, contentLength: 0, contentRangeHeader: '' };
    }
    if (start >= totalSize) {
      return { valid: false, start: 0, end: 0, contentLength: 0, contentRangeHeader: '' };
    }
    end = Math.min(end, totalSize - 1);
  }

  const contentLength = end - start + 1;
  return {
    valid: true,
    start,
    end,
    contentLength,
    contentRangeHeader: `bytes ${start}-${end}/${totalSize}`,
  };
}

/**
 * Streams an upstream Readable directly to the Express response without buffering
 * the entire media file in memory. Cleans up upstream resources on client disconnect.
 */
export function pipeDriveStreamToResponse(
  req: Request,
  res: Response,
  upstream: DriveUpstreamStreamResult,
  onFinalize?: () => void
): void {
  if (req.destroyed || res.destroyed || res.writableEnded) {
    if (!upstream.stream.destroyed) {
      upstream.stream.destroy();
    }
    onFinalize?.();
    return;
  }

  res.status(upstream.statusCode);
  res.setHeader('Content-Type', upstream.contentType);
  if (
    typeof upstream.contentLength === 'number' &&
    Number.isFinite(upstream.contentLength) &&
    upstream.contentLength > 0
  ) {
    res.setHeader('Content-Length', String(upstream.contentLength));
  }
  res.setHeader('Accept-Ranges', upstream.acceptRanges);
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  if (upstream.contentRange) {
    res.setHeader('Content-Range', upstream.contentRange);
  }

  let cleanedUp = false;
  let finalized = false;
  const finalizeOnce = () => {
    if (finalized) return;
    finalized = true;
    onFinalize?.();
  };

  const destroyUpstream = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (!upstream.stream.destroyed) {
      upstream.stream.destroy();
    }
  };

  const detachListeners = () => {
    req.off('aborted', handleAborted);
    res.off('close', handleResponseClose);
    res.off('finish', handleFinish);
    upstream.stream.off('error', handleUpstreamError);
    upstream.stream.off('end', handleFinish);
    upstream.stream.off('close', handleFinish);
  };

  const handleFinish = () => {
    detachListeners();
    finalizeOnce();
  };

  const handleAborted = () => {
    if (!res.writableEnded) {
      destroyUpstream();
    }
    detachListeners();
    finalizeOnce();
  };

  const handleResponseClose = () => {
    // Only treat close as a client disconnect if the response has not finished writing
    if (!res.writableEnded) {
      destroyUpstream();
    }
    detachListeners();
    finalizeOnce();
  };

  const handleUpstreamError = (err?: any) => {
    const preHeaderStreamError = !res.headersSent;
    console.error('[DriveStream] Upstream stream pipe error', {
      operation: 'stream_pipe',
      preHeaderStreamError,
      errorCode: sanitizeDiagnosticCode(err?.code || err?.message),
    });
    destroyUpstream();
    detachListeners();
    finalizeOnce();
    if (preHeaderStreamError && !res.writableEnded && !res.destroyed) {
      res.removeHeader('Content-Length');
      res.removeHeader('Content-Range');
      res.removeHeader('Accept-Ranges');
      res.removeHeader('Content-Type');
      res.status(502).json({
        error: 'Upstream Google Drive stream interrupted.',
        code: 'DRIVE_UPSTREAM_ERROR',
      });
    } else if (!res.writableEnded && !res.destroyed) {
      res.destroy();
    }
  };

  req.on('aborted', handleAborted);
  res.on('close', handleResponseClose);
  res.on('finish', handleFinish);
  upstream.stream.on('error', handleUpstreamError);
  upstream.stream.on('end', handleFinish);
  upstream.stream.on('close', handleFinish);

  upstream.stream.pipe(res);
}

/**
 * Credential-gated placeholder provider for Stage 3 preparation.
 * Remains inactive until Google Cloud OAuth credentials are provisioned in Stage 4.
 */
export class UnconfiguredDriveMediaProvider implements DriveMediaProvider {
  public isConfigured(): boolean {
    return Boolean(
      process.env.GOOGLE_CLIENT_ID &&
        process.env.GOOGLE_CLIENT_SECRET &&
        process.env.GOOGLE_REDIRECT_URI
    );
  }

  public async getMetadata(): Promise<DriveVideoMetadata> {
    throw new Error('DRIVE_STREAMING_NOT_CONFIGURED');
  }

  public async openMediaStream(): Promise<DriveUpstreamStreamResult> {
    throw new Error('DRIVE_STREAMING_NOT_CONFIGURED');
  }
}

export const defaultDriveMediaProvider = new UnconfiguredDriveMediaProvider();
