import { Readable } from 'stream';
import type { ReadableStream as NodeWebReadableStream } from 'stream/web';
import {
  DriveMediaProvider,
  DriveUpstreamStreamResult,
  DriveVideoMetadata,
  isValidDriveFileId,
  ParsedByteRange,
  sanitizeDiagnosticCode,
} from './drive.provider';
import { FetchLike, googleDriveOAuthService, GoogleDriveOAuthService } from './drive.oauth.service';

const DRIVE_API_FILES_BASE = 'https://www.googleapis.com/drive/v3/files';

function parseContentRangeLength(contentRange?: string): number | undefined {
  if (!contentRange) return undefined;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange.trim());
  if (!match) return undefined;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) {
    return undefined;
  }
  return end - start + 1;
}

export class GoogleDriveApiMediaProvider implements DriveMediaProvider {
  constructor(
    private readonly oauthService: GoogleDriveOAuthService = googleDriveOAuthService,
    private readonly fetchFn: FetchLike = fetch
  ) {}

  public isConfigured(): boolean {
    return this.oauthService.isConfigured();
  }

  private async fetchWithSingle401Retry(
    hostUserId: string,
    operation: 'metadata' | 'media_download',
    fileId: string,
    makeRequest: (accessToken: string) => Promise<Response>
  ): Promise<Response> {
    const runFetch = async (token: string): Promise<Response> => {
      try {
        return await makeRequest(token);
      } catch (err: any) {
        console.error('[DriveAPI] Upstream network error', {
          operation,
          fileId,
          networkError: true,
          errorCode: sanitizeDiagnosticCode(err?.cause?.code || err?.code || err?.name),
        });
        throw err;
      }
    };

    const accessToken = await this.oauthService.getValidAccessToken(hostUserId);
    const res = await runFetch(accessToken);
    if (res.status !== 401) {
      return res;
    }

    // Single bounded retry after forced single-flight access-token refresh
    const refreshedToken = await this.oauthService.getValidAccessToken(hostUserId, {
      forceRefresh: true,
    });
    return runFetch(refreshedToken);
  }

  private async logUpstreamHttpError(
    operation: 'metadata' | 'media_download',
    fileId: string,
    res: Response
  ): Promise<void> {
    let googleErrorCode: string | undefined;
    let googleErrorReason: string | undefined;
    try {
      const payload = (await res.json()) as {
        error?: { code?: number | string; errors?: Array<{ reason?: string }> };
      };
      googleErrorCode = sanitizeDiagnosticCode(payload?.error?.code);
      googleErrorReason = sanitizeDiagnosticCode(payload?.error?.errors?.[0]?.reason);
    } catch {
      // Non-JSON upstream error body; omit body details
    }
    console.error('[DriveAPI] Upstream HTTP error', {
      operation,
      fileId,
      upstreamStatus: res.status,
      googleErrorCode,
      googleErrorReason,
      networkError: false,
    });
  }

  public async getMetadata(hostUserId: string, fileId: string): Promise<DriveVideoMetadata> {
    if (!isValidDriveFileId(fileId)) {
      throw new Error('INVALID_DRIVE_FILE_ID');
    }

    const url = `${DRIVE_API_FILES_BASE}/${encodeURIComponent(
      fileId
    )}?fields=id,name,mimeType,size,md5Checksum,modifiedTime,headRevisionId,capabilities(canDownload)&supportsAllDrives=true`;

    const res = await this.fetchWithSingle401Retry(hostUserId, 'metadata', fileId, (accessToken) =>
      this.fetchFn(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    );

    if (res.status === 401) {
      await this.logUpstreamHttpError('metadata', fileId, res);
      throw new Error('HOST_DRIVE_AUTH_REQUIRED');
    }
    if (!res.ok) {
      await this.logUpstreamHttpError('metadata', fileId, res);
      throw new Error(`DRIVE_METADATA_FAILED_${res.status}`);
    }

    const data = (await res.json()) as {
      id?: string;
      name?: string;
      mimeType?: string;
      size?: string | number;
      md5Checksum?: string;
      modifiedTime?: string;
      headRevisionId?: string;
      capabilities?: { canDownload?: boolean };
    };

    const sizeBytes = Number(data.size ?? 0);
    return {
      fileId: data.id || fileId,
      name: data.name || 'Google Drive Video',
      mimeType: data.mimeType || 'application/octet-stream',
      sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
      canDownload: Boolean(data.capabilities?.canDownload),
      md5Checksum: typeof data.md5Checksum === 'string' && data.md5Checksum ? data.md5Checksum : undefined,
      modifiedTime: typeof data.modifiedTime === 'string' && data.modifiedTime ? data.modifiedTime : undefined,
      headRevisionId: typeof data.headRevisionId === 'string' && data.headRevisionId ? data.headRevisionId : undefined,
    };
  }

  public async openMediaStream(params: {
    hostUserId: string;
    fileId: string;
    range?: ParsedByteRange;
    expectedTotalSize?: number;
  }): Promise<DriveUpstreamStreamResult> {
    if (!isValidDriveFileId(params.fileId)) {
      throw new Error('INVALID_DRIVE_FILE_ID');
    }

    const url = `${DRIVE_API_FILES_BASE}/${encodeURIComponent(
      params.fileId
    )}?alt=media&supportsAllDrives=true`;

    const res = await this.fetchWithSingle401Retry(
      params.hostUserId,
      'media_download',
      params.fileId,
      (accessToken) => {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${accessToken}`,
        };
        if (params.range && params.range.valid) {
          headers.Range = `bytes=${params.range.start}-${params.range.end}`;
        }
        return this.fetchFn(url, {
          method: 'GET',
          headers,
          redirect: 'follow',
        });
      }
    );

    if (res.status === 401) {
      await this.logUpstreamHttpError('media_download', params.fileId, res);
      throw new Error('HOST_DRIVE_AUTH_REQUIRED');
    }
    if (res.status !== 200 && res.status !== 206) {
      await this.logUpstreamHttpError('media_download', params.fileId, res);
      throw new Error(`DRIVE_STREAM_FAILED_${res.status}`);
    }
    if (!res.body) {
      console.error('[DriveAPI] Empty upstream media stream', {
        operation: 'media_download',
        fileId: params.fileId,
        upstreamStatus: res.status,
        emptyBody: true,
      });
      throw new Error('DRIVE_EMPTY_STREAM');
    }

    const statusCode: 200 | 206 = res.status === 206 ? 206 : 200;
    const contentType = res.headers.get('content-type') || 'video/mp4';
    const rawContentLength = res.headers.get('content-length');
    const parsedUpstreamLength =
      rawContentLength !== null && rawContentLength.trim() !== ''
        ? Number(rawContentLength)
        : NaN;
    const upstreamContentLength =
      Number.isFinite(parsedUpstreamLength) && parsedUpstreamLength > 0
        ? parsedUpstreamLength
        : undefined;

    const contentRangeHeader =
      res.headers.get('content-range') ||
      (statusCode === 206 ? params.range?.contentRangeHeader : undefined);

    let contentLength: number | undefined;
    if (statusCode === 206) {
      contentLength =
        upstreamContentLength ??
        parseContentRangeLength(contentRangeHeader) ??
        (params.range?.contentLength && params.range.contentLength > 0
          ? params.range.contentLength
          : undefined);
    } else {
      contentLength =
        upstreamContentLength ??
        (!params.range && params.expectedTotalSize && params.expectedTotalSize > 0
          ? params.expectedTotalSize
          : undefined);
    }

    const rawAcceptRanges = res.headers.get('accept-ranges')?.trim().toLowerCase();
    const acceptRangesHeader: 'bytes' | 'none' =
      rawAcceptRanges === 'none'
        ? 'none'
        : statusCode === 206 ||
            Boolean(contentRangeHeader) ||
            rawAcceptRanges === 'bytes' ||
            (typeof contentLength === 'number' && contentLength > 0)
          ? 'bytes'
          : 'none';

    const nodeStream = Readable.fromWeb(res.body as unknown as NodeWebReadableStream);

    return {
      stream: nodeStream,
      statusCode,
      contentType,
      contentLength,
      contentRange: contentRangeHeader,
      acceptRanges: acceptRangesHeader,
    };
  }
}

export const googleDriveApiMediaProvider = new GoogleDriveApiMediaProvider();
