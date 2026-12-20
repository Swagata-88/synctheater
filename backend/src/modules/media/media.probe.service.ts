import crypto from 'crypto';
import http from 'http';
import {
  DriveMediaProvider,
  DriveVideoMetadata,
  isValidDriveFileId,
  parseByteRangeHeader,
  ParsedByteRange,
} from '../video/drive.provider';
import { runMediaTool, SpawnFunction } from './ffmpeg.runner';
import {
  AudioStreamMetadata,
  ContainerMetadata,
  ProbedMediaMetadata,
  ProbeStrategy,
  SubtitleFormatCategory,
  SubtitleStreamMetadata,
  VideoStreamMetadata,
} from './media.types';

export type MediaProbeErrorCode =
  | 'PROBE_INVALID_INPUT'
  | 'PROBE_BINARY_UNAVAILABLE'
  | 'PROBE_INACCESSIBLE'
  | 'PROBE_TIMEOUT'
  | 'PROBE_ABORTED'
  | 'PROBE_OVERSIZED_OUTPUT'
  | 'PROBE_CORRUPT_MEDIA'
  | 'PROBE_UNSUPPORTED_OR_EMPTY';

export class MediaProbeError extends Error {
  constructor(
    public readonly code: MediaProbeErrorCode,
    message: string,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'MediaProbeError';
  }
}

const TEXT_SUBTITLE_CODECS = new Set([
  'subrip',
  'srt',
  'ass',
  'ssa',
  'webvtt',
  'mov_text',
  'text',
  'ttml',
  'microdvd',
]);

const IMAGE_SUBTITLE_CODECS = new Set([
  'hdmv_pgs_subtitle',
  'dvd_subtitle',
  'dvb_subtitle',
  'xsub',
  'pgssub',
]);

const BROADLY_INCOMPATIBLE_AUDIO_CODECS = new Set([
  'eac3',
  'ec-3',
  'ac3',
  'dts',
  'dca',
  'truehd',
  'mlp',
]);

const DEFAULT_STAGE1_PROBESIZE = 5 * 1024 * 1024; // 5 MiB
const DEFAULT_STAGE1_ANALYZEDURATION_US = 5_000_000; // 5s
const DEFAULT_STAGE2_PROBESIZE = 20 * 1024 * 1024; // 20 MiB
const DEFAULT_STAGE2_ANALYZEDURATION_US = 15_000_000; // 15s
const DEFAULT_MAX_PROBE_BYTES_TRANSFERRED = 64 * 1024 * 1024; // 64 MiB hard cap
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024; // 2 MiB JSON limit

function toFiniteNumber(val: unknown): number | null {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function toStringRecord(tags: unknown): Record<string, string> {
  if (!tags || typeof tags !== 'object') return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(tags as Record<string, unknown>)) {
    if (v !== undefined && v !== null) {
      result[String(k)] = String(v);
    }
  }
  return result;
}

function inferPixelFormatProperties(
  pixFmt: string | null,
  bitsPerRawSample: number | null,
): { bitDepth: number | null; chromaSubsampling: string | null } {
  let bitDepth = bitsPerRawSample;
  let chromaSubsampling: string | null = null;

  if (pixFmt) {
    const lower = pixFmt.toLowerCase();
    if (lower.includes('420')) chromaSubsampling = '4:2:0';
    else if (lower.includes('422')) chromaSubsampling = '4:2:2';
    else if (lower.includes('444')) chromaSubsampling = '4:4:4';

    if (bitDepth === null) {
      if (lower.includes('10le') || lower.includes('10be') || lower.includes('p10')) {
        bitDepth = 10;
      } else if (lower.includes('12le') || lower.includes('12be') || lower.includes('p12')) {
        bitDepth = 12;
      } else if (lower.startsWith('yuv') || lower.startsWith('nv12')) {
        bitDepth = 8;
      }
    }
  }

  return { bitDepth, chromaSubsampling };
}

function classifySubtitleCodec(codecName: string): {
  formatCategory: SubtitleFormatCategory;
  requiresConversion: boolean;
  requiresOcrOrUnsupported: boolean;
} {
  const lower = codecName.toLowerCase();
  if (IMAGE_SUBTITLE_CODECS.has(lower)) {
    return {
      formatCategory: 'IMAGE',
      requiresConversion: false,
      requiresOcrOrUnsupported: true,
    };
  }
  if (TEXT_SUBTITLE_CODECS.has(lower)) {
    return {
      formatCategory: 'TEXT',
      requiresConversion: lower !== 'webvtt',
      requiresOcrOrUnsupported: false,
    };
  }
  return {
    formatCategory: 'UNKNOWN',
    requiresConversion: false,
    requiresOcrOrUnsupported: false,
  };
}

export function parseFfprobeJson(
  rawJson: string,
  strategy: ProbeStrategy = 'BOUNDED_INITIAL',
): ProbedMediaMetadata {
  let parsed: any;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new MediaProbeError(
      'PROBE_CORRUPT_MEDIA',
      'FFprobe output was not valid JSON',
    );
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new MediaProbeError(
      'PROBE_CORRUPT_MEDIA',
      'FFprobe JSON payload is empty or malformed',
    );
  }

  const rawFormat = parsed.format && typeof parsed.format === 'object' ? parsed.format : null;
  const rawStreams: any[] = Array.isArray(parsed.streams) ? parsed.streams : [];

  if (!rawFormat && rawStreams.length === 0) {
    throw new MediaProbeError(
      'PROBE_UNSUPPORTED_OR_EMPTY',
      'Media contains no recognizable container format or streams',
    );
  }

  const container: ContainerMetadata = {
    formatName: typeof rawFormat?.format_name === 'string' && rawFormat.format_name
      ? rawFormat.format_name
      : 'unknown',
    formatLongName: typeof rawFormat?.format_long_name === 'string' ? rawFormat.format_long_name : null,
    durationSec: toFiniteNumber(rawFormat?.duration),
    sizeBytes: toFiniteNumber(rawFormat?.size),
    bitRate: toFiniteNumber(rawFormat?.bit_rate),
    startTimeSec: toFiniteNumber(rawFormat?.start_time),
    tags: toStringRecord(rawFormat?.tags),
  };

  const videoStreams: VideoStreamMetadata[] = [];
  const audioStreams: AudioStreamMetadata[] = [];
  const subtitleStreams: SubtitleStreamMetadata[] = [];

  for (let i = 0; i < rawStreams.length; i += 1) {
    const s = rawStreams[i];
    if (!s || typeof s !== 'object') continue;
    const codecType = typeof s.codec_type === 'string' ? s.codec_type.toLowerCase() : 'unknown';
    const index = typeof s.index === 'number' ? s.index : i;
    const codecName = typeof s.codec_name === 'string' && s.codec_name ? s.codec_name : 'unknown';
    const tags = toStringRecord(s.tags);
    const disposition = s.disposition && typeof s.disposition === 'object' ? s.disposition : {};
    const language = tags.language || tags.LANGUAGE || null;
    const title = tags.title || tags.TITLE || null;

    if (codecType === 'video') {
      const pixFmt = typeof s.pix_fmt === 'string' ? s.pix_fmt : null;
      const { bitDepth, chromaSubsampling } = inferPixelFormatProperties(
        pixFmt,
        toFiniteNumber(s.bits_per_raw_sample),
      );
      videoStreams.push({
        index,
        codecName,
        codecLongName: typeof s.codec_long_name === 'string' ? s.codec_long_name : null,
        profile: typeof s.profile === 'string' ? s.profile : null,
        level: toFiniteNumber(s.level),
        width: toFiniteNumber(s.width),
        height: toFiniteNumber(s.height),
        pixelFormat: pixFmt,
        bitDepth,
        chromaSubsampling,
        frameRate: typeof s.r_frame_rate === 'string' ? s.r_frame_rate : null,
        avgFrameRate: typeof s.avg_frame_rate === 'string' ? s.avg_frame_rate : null,
        bitRate: toFiniteNumber(s.bit_rate),
        colorSpace: typeof s.color_space === 'string' ? s.color_space : null,
        colorPrimaries: typeof s.color_primaries === 'string' ? s.color_primaries : null,
        colorTransfer: typeof s.color_transfer === 'string' ? s.color_transfer : null,
        codecTag: typeof s.codec_tag_string === 'string' ? s.codec_tag_string : null,
        isDefault: Boolean(disposition.default),
        tags,
      });
    } else if (codecType === 'audio') {
      const codecSpecificMetadata: Record<string, unknown> = {};
      if (s.sample_fmt) codecSpecificMetadata.sampleFmt = s.sample_fmt;
      if (s.bits_per_sample !== undefined) codecSpecificMetadata.bitsPerSample = s.bits_per_sample;
      if (s.initial_padding !== undefined) codecSpecificMetadata.initialPadding = s.initial_padding;

      audioStreams.push({
        index,
        codecName,
        codecLongName: typeof s.codec_long_name === 'string' ? s.codec_long_name : null,
        profile: typeof s.profile === 'string' ? s.profile : null,
        language,
        title,
        channels: toFiniteNumber(s.channels),
        channelLayout: typeof s.channel_layout === 'string' ? s.channel_layout : null,
        sampleRate: toFiniteNumber(s.sample_rate),
        bitRate: toFiniteNumber(s.bit_rate),
        isDefault: Boolean(disposition.default),
        isForced: Boolean(disposition.forced),
        codecSpecificMetadata,
        tags,
      });
    } else if (codecType === 'subtitle') {
      const subClass = classifySubtitleCodec(codecName);
      subtitleStreams.push({
        index,
        codecName,
        codecType,
        formatCategory: subClass.formatCategory,
        language,
        title,
        isDefault: Boolean(disposition.default),
        isForced: Boolean(disposition.forced),
        isHearingImpaired: Boolean(disposition.hearing_impaired),
        requiresConversion: subClass.requiresConversion,
        requiresOcrOrUnsupported: subClass.requiresOcrOrUnsupported,
        tags,
      });
    }
  }

  const audioLanguages = Array.from(
    new Set(audioStreams.map((a) => a.language).filter((l): l is string => Boolean(l))),
  );
  const defaultAudio = audioStreams.find((a) => a.isDefault) ?? audioStreams[0] ?? null;
  const incompatibleAudio = Array.from(
    new Set(
      audioStreams
        .map((a) => a.codecName.toLowerCase())
        .filter((c) => BROADLY_INCOMPATIBLE_AUDIO_CODECS.has(c)),
    ),
  );

  const subtitleLanguages = Array.from(
    new Set(subtitleStreams.map((s) => s.language).filter((l): l is string => Boolean(l))),
  );

  return {
    container,
    videoStreams,
    audioStreams,
    subtitleStreams,
    audioTrackSummary: {
      totalTracks: audioStreams.length,
      languages: audioLanguages,
      defaultStreamIndex: defaultAudio ? defaultAudio.index : null,
      hasMultichannel: audioStreams.some((a) => (a.channels ?? 0) > 2),
      incompatibleCodecs: incompatibleAudio,
    },
    subtitleTrackSummary: {
      totalTracks: subtitleStreams.length,
      languages: subtitleLanguages,
      textTrackCount: subtitleStreams.filter((s) => s.formatCategory === 'TEXT').length,
      imageTrackCount: subtitleStreams.filter((s) => s.formatCategory === 'IMAGE').length,
      hasForcedTrack: subtitleStreams.some((s) => s.isForced),
    },
    probeStrategy: strategy,
    probedAt: new Date().toISOString(),
    rawStreamCount: rawStreams.length,
  };
}

function needsExpandedSecondStageProbe(metadata: ProbedMediaMetadata): boolean {
  if (metadata.rawStreamCount === 0) return true;
  if (metadata.container.formatName === 'unknown') return true;
  if (
    metadata.videoStreams.length > 0 &&
    metadata.videoStreams.every((v) => v.codecName === 'unknown' || v.width === null)
  ) {
    return true;
  }
  return false;
}

export interface LoopbackBridgeHandle {
  url: string;
  getBytesTransferred: () => number;
  close: () => Promise<void>;
}

export async function createDriveLoopbackRangeBridge(params: {
  driveProvider: DriveMediaProvider;
  hostUserId: string;
  fileId: string;
  metadata: DriveVideoMetadata;
  maxBytesTransferred?: number;
}): Promise<LoopbackBridgeHandle> {
  const secretPath = `/probe/${crypto.randomBytes(16).toString('hex')}`;
  const maxBytes = params.maxBytesTransferred ?? DEFAULT_MAX_PROBE_BYTES_TRANSFERRED;
  let bytesTransferred = 0;

  const server = http.createServer(async (req, res) => {
    if (req.url !== secretPath || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404);
      res.end();
      return;
    }

    if (bytesTransferred >= maxBytes) {
      res.writeHead(413);
      res.end();
      return;
    }

    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': params.metadata.mimeType || 'application/octet-stream',
        'Content-Length': String(params.metadata.sizeBytes),
        'Accept-Ranges': 'bytes',
      });
      res.end();
      return;
    }

    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
    let parsedRange: ParsedByteRange | undefined;
    if (rangeHeader) {
      const candidateRange = parseByteRangeHeader(rangeHeader, params.metadata.sizeBytes);
      if (!candidateRange || !candidateRange.valid) {
        res.writeHead(416, {
          'Content-Range': `bytes */${params.metadata.sizeBytes}`,
        });
        res.end();
        return;
      }
      parsedRange = candidateRange;
    } else if (params.metadata.sizeBytes > 0) {
      // Bound initial non-range GETs to the first 5 MiB so FFprobe never pulls the full file
      const end = Math.min(params.metadata.sizeBytes - 1, DEFAULT_STAGE1_PROBESIZE - 1);
      parsedRange = {
        valid: true,
        start: 0,
        end,
        contentLength: end + 1,
        contentRangeHeader: `bytes 0-${end}/${params.metadata.sizeBytes}`,
      };
    }

    try {
      const upstream = await params.driveProvider.openMediaStream({
        hostUserId: params.hostUserId,
        fileId: params.fileId,
        range: parsedRange,
        expectedTotalSize: params.metadata.sizeBytes,
      });

      const headers: Record<string, string> = {
        'Content-Type': upstream.contentType || 'application/octet-stream',
        'Accept-Ranges': upstream.acceptRanges,
      };
      if (upstream.contentLength !== undefined) {
        headers['Content-Length'] = String(upstream.contentLength);
      }
      if (upstream.contentRange) {
        headers['Content-Range'] = upstream.contentRange;
      }

      res.writeHead(upstream.statusCode, headers);

      const onClose = () => {
        upstream.stream.destroy();
      };
      res.once('close', onClose);

      upstream.stream.on('data', (chunk: Buffer) => {
        bytesTransferred += chunk.length;
        if (bytesTransferred > maxBytes) {
          upstream.stream.destroy(new Error('PROBE_BYTE_BUDGET_EXCEEDED'));
          res.destroy();
        }
      });

      upstream.stream.on('error', () => {
        res.removeListener('close', onClose);
        if (!res.headersSent) {
          res.writeHead(502);
        }
        res.end();
      });

      upstream.stream.on('end', () => {
        res.removeListener('close', onClose);
      });

      upstream.stream.pipe(res);
    } catch {
      if (!res.headersSent) {
        res.writeHead(502);
      }
      res.end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new MediaProbeError('PROBE_INACCESSIBLE', 'Failed to bind loopback probe bridge');
  }

  return {
    url: `http://127.0.0.1:${addr.port}${secretPath}`,
    getBytesTransferred: () => bytesTransferred,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export interface MediaProbeServiceOptions {
  ffprobePath?: string;
  spawnImpl?: SpawnFunction;
  stage1TimeoutMs?: number;
  stage2TimeoutMs?: number;
  maxOutputBytes?: number;
}

export class MediaProbeService {
  private readonly ffprobePath: string;
  private readonly spawnImpl?: SpawnFunction;
  private readonly stage1TimeoutMs: number;
  private readonly stage2TimeoutMs: number;
  private readonly maxOutputBytes: number;

  constructor(options: MediaProbeServiceOptions = {}) {
    this.ffprobePath = options.ffprobePath ?? process.env.FFPROBE_PATH ?? 'ffprobe';
    this.spawnImpl = options.spawnImpl;
    this.stage1TimeoutMs = options.stage1TimeoutMs ?? 15_000;
    this.stage2TimeoutMs = options.stage2TimeoutMs ?? 25_000;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  }

  public async probeTarget(
    targetUrlOrPath: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ProbedMediaMetadata> {
    if (!targetUrlOrPath || targetUrlOrPath.includes('\0')) {
      throw new MediaProbeError('PROBE_INVALID_INPUT', 'Invalid media probe target');
    }

    const stage1 = await this.executeFfprobeStage(
      targetUrlOrPath,
      DEFAULT_STAGE1_PROBESIZE,
      DEFAULT_STAGE1_ANALYZEDURATION_US,
      this.stage1TimeoutMs,
      'BOUNDED_INITIAL',
      options.signal,
    );

    if (!needsExpandedSecondStageProbe(stage1)) {
      return stage1;
    }

    return this.executeFfprobeStage(
      targetUrlOrPath,
      DEFAULT_STAGE2_PROBESIZE,
      DEFAULT_STAGE2_ANALYZEDURATION_US,
      this.stage2TimeoutMs,
      'EXPANDED_SECOND_STAGE',
      options.signal,
    );
  }

  public async probeGoogleDriveFile(params: {
    driveProvider: DriveMediaProvider;
    hostUserId: string;
    fileId: string;
    signal?: AbortSignal;
  }): Promise<{
    metadata: ProbedMediaMetadata;
    driveMetadata: DriveVideoMetadata;
    bytesTransferred: number;
  }> {
    if (!isValidDriveFileId(params.fileId)) {
      throw new MediaProbeError('PROBE_INVALID_INPUT', 'Invalid Google Drive file ID');
    }

    let driveMetadata: DriveVideoMetadata;
    try {
      driveMetadata = await params.driveProvider.getMetadata(params.hostUserId, params.fileId);
    } catch (err: any) {
      throw new MediaProbeError(
        'PROBE_INACCESSIBLE',
        String(err?.message ?? 'Failed to retrieve Google Drive metadata'),
        true,
      );
    }

    if (!driveMetadata.canDownload) {
      throw new MediaProbeError(
        'PROBE_INACCESSIBLE',
        'Google Drive file is not downloadable for media probing',
      );
    }

    const bridge = await createDriveLoopbackRangeBridge({
      driveProvider: params.driveProvider,
      hostUserId: params.hostUserId,
      fileId: params.fileId,
      metadata: driveMetadata,
    });

    try {
      const metadata = await this.probeTarget(bridge.url, { signal: params.signal });
      return {
        metadata,
        driveMetadata,
        bytesTransferred: bridge.getBytesTransferred(),
      };
    } finally {
      await bridge.close();
    }
  }

  private async executeFfprobeStage(
    target: string,
    probeSizeBytes: number,
    analyzeDurationUs: number,
    timeoutMs: number,
    strategy: ProbeStrategy,
    signal?: AbortSignal,
  ): Promise<ProbedMediaMetadata> {
    const args = [
      '-v',
      'error',
      '-probesize',
      String(probeSizeBytes),
      '-analyzeduration',
      String(analyzeDurationUs),
      '-show_format',
      '-show_streams',
      '-of',
      'json',
      target,
    ];

    let result;
    try {
      result = await runMediaTool(
        this.ffprobePath,
        args,
        {
          timeoutMs,
          maxOutputBytes: this.maxOutputBytes + 1,
          signal,
        },
        this.spawnImpl,
      );
    } catch (err: any) {
      if (err?.message === 'MEDIA_TOOL_ABORTED') {
        throw new MediaProbeError('PROBE_ABORTED', 'Media probe was aborted');
      }
      if (err?.code === 'ENOENT') {
        throw new MediaProbeError('PROBE_BINARY_UNAVAILABLE', 'ffprobe binary is unavailable');
      }
      throw new MediaProbeError(
        'PROBE_INACCESSIBLE',
        String(err?.message ?? 'Failed to execute ffprobe'),
      );
    }

    if (result.aborted) {
      throw new MediaProbeError('PROBE_ABORTED', 'Media probe was aborted');
    }
    if (result.timedOut) {
      throw new MediaProbeError('PROBE_TIMEOUT', 'Media probe timed out', true);
    }
    if (Buffer.byteLength(result.stdout, 'utf8') > this.maxOutputBytes) {
      throw new MediaProbeError(
        'PROBE_OVERSIZED_OUTPUT',
        'FFprobe JSON output exceeded maximum allowed byte limit',
      );
    }
    if (result.exitCode !== 0) {
      throw new MediaProbeError(
        'PROBE_CORRUPT_MEDIA',
        `FFprobe failed with exit code ${result.exitCode}`,
      );
    }

    return parseFfprobeJson(result.stdout, strategy);
  }
}
