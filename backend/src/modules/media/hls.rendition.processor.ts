import fs from 'fs';
import path from 'path';
import { MediaWorkerJobContext, MediaWorkerJobProcessor } from '../../worker/media.worker';
import { DriveMediaProvider } from '../video/drive.provider';
import { CompatibilityDecision, MediaCompatibilityResolver, ProcessingTier } from './compatibility.resolver';
import { runMediaTool, SpawnFunction } from './ffmpeg.runner';
import { MediaRenditionJob } from './job.queue.repository';
import { createDriveLoopbackRangeBridge, MediaProbeService } from './media.probe.service';
import { AudioStreamMetadata, ProbedMediaMetadata } from './media.types';
import { RenditionStorage } from './rendition.storage';

export interface AudioRenditionSpec {
  sourceStreamIndex: number;
  outputAudioIndex: number;
  language: string;
  label: string;
  isDefault: boolean;
  codecAction: 'COPY' | 'TRANSCODE_AAC_LC';
  sourceCodec: string;
  sourceChannels: number | null;
}

export interface HlsPackagingPlan {
  tier: ProcessingTier;
  videoSourceStreamIndex: number;
  audioRenditions: AudioRenditionSpec[];
  segmentDurationSec: number;
  masterPlaylistName: string;
}

export interface HlsValidationResult {
  valid: boolean;
  masterPlaylistExists: boolean;
  playlistCount: number;
  segmentCount: number;
  totalBytes: number;
  errors: string[];
}

const DEFAULT_RENDITION_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEFAULT_FFMPEG_PROCESS_TIMEOUT_MS = 20 * 60 * 1000; // 20 minutes
const DEFAULT_REMUX_MAX_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB cap

function sanitizeHlsToken(val: string, fallback: string): string {
  const cleaned = val.replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned || fallback;
}

export function buildHlsPackagingPlan(
  metadata: ProbedMediaMetadata,
  decision: CompatibilityDecision,
): HlsPackagingPlan {
  if (decision.tier === 'TIER_4_VIDEO_TRANSCODE') {
    throw new Error('TIER_4_VIDEO_TRANSCODE_NOT_SUPPORTED_IN_PHASE_20_2C');
  }

  const primaryVideo =
    metadata.videoStreams.find((v) => v.isDefault) ?? metadata.videoStreams[0];
  if (!primaryVideo) {
    throw new Error('NO_VIDEO_STREAM_FOR_HLS_PACKAGING');
  }

  const audioPlanByIndex = new Map(
    decision.audioTrackPlan.map((item) => [item.streamIndex, item]),
  );

  const audioRenditions: AudioRenditionSpec[] = metadata.audioStreams.map(
    (stream: AudioStreamMetadata, idx: number) => {
      const planItem = audioPlanByIndex.get(stream.index);
      const needsTranscode =
        planItem?.action === 'TRANSCODE_TO_AAC' ||
        planItem?.action === 'PRESERVE_SOURCE_AND_ADD_AAC';

      const lang = sanitizeHlsToken(stream.language ?? `und${idx}`, `und${idx}`);
      const label = stream.title || (stream.language ? stream.language.toUpperCase() : `Track ${idx + 1}`);

      return {
        sourceStreamIndex: stream.index,
        outputAudioIndex: idx,
        language: lang,
        label,
        isDefault: stream.isDefault || (idx === 0 && !metadata.audioStreams.some((a) => a.isDefault)),
        codecAction: needsTranscode ? 'TRANSCODE_AAC_LC' : 'COPY',
        sourceCodec: stream.codecName,
        sourceChannels: stream.channels,
      };
    },
  );

  return {
    tier: decision.tier,
    videoSourceStreamIndex: primaryVideo.index,
    audioRenditions,
    segmentDurationSec: 4,
    masterPlaylistName: 'master.m3u8',
  };
}

export function buildFfmpegHlsArgs(
  inputTarget: string,
  outputDir: string,
  plan: HlsPackagingPlan,
): string[] {
  const args: string[] = [
    '-hide_banner',
    '-y',
    '-i',
    inputTarget,
    '-map',
    `0:${plan.videoSourceStreamIndex}`,
    '-c:v',
    'copy',
  ];

  for (const audio of plan.audioRenditions) {
    args.push('-map', `0:${audio.sourceStreamIndex}`);
    if (audio.codecAction === 'TRANSCODE_AAC_LC') {
      args.push(
        `-c:a:${audio.outputAudioIndex}`,
        'aac',
        `-profile:a:${audio.outputAudioIndex}`,
        'aac_low',
        `-ac:a:${audio.outputAudioIndex}`,
        '2',
        `-ar:a:${audio.outputAudioIndex}`,
        '48000',
        `-b:a:${audio.outputAudioIndex}`,
        '192k',
      );
    } else {
      args.push(`-c:a:${audio.outputAudioIndex}`, 'copy');
    }
    args.push(
      `-metadata:s:a:${audio.outputAudioIndex}`,
      `language=${audio.language}`,
    );
  }

  const varStreamParts: string[] = [];
  if (plan.audioRenditions.length > 0) {
    for (const audio of plan.audioRenditions) {
      const def = audio.isDefault ? ',default:yes' : ',default:no';
      varStreamParts.push(
        `a:${audio.outputAudioIndex},agroup:audio,language:${audio.language},name:${sanitizeHlsToken(audio.label, `track_${audio.outputAudioIndex}`)}${def}`,
      );
    }
    varStreamParts.push('v:0,agroup:audio');
  } else {
    varStreamParts.push('v:0');
  }

  args.push(
    '-f',
    'hls',
    '-hls_time',
    String(plan.segmentDurationSec),
    '-hls_playlist_type',
    'vod',
    '-hls_flags',
    'independent_segments',
    '-hls_segment_type',
    'fmp4',
    '-hls_fmp4_init_filename',
    'init_%v.mp4',
    '-master_pl_name',
    plan.masterPlaylistName,
    '-var_stream_map',
    varStreamParts.join(' '),
    '-hls_segment_filename',
    path.join(outputDir, 'stream_%v_seg_%04d.m4s'),
    path.join(outputDir, 'stream_%v.m3u8'),
  );

  return args;
}

export function validateHlsRenditionOutput(
  renditionDir: string,
  masterPlaylistName = 'master.m3u8',
): HlsValidationResult {
  const errors: string[] = [];
  const masterPath = path.join(renditionDir, masterPlaylistName);
  if (!fs.existsSync(masterPath)) {
    return {
      valid: false,
      masterPlaylistExists: false,
      playlistCount: 0,
      segmentCount: 0,
      totalBytes: 0,
      errors: [`Missing master playlist: ${masterPlaylistName}`],
    };
  }

  const masterContent = fs.readFileSync(masterPath, 'utf8');
  const referencedPlaylists = new Set<string>();
  for (const rawLine of masterContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const uriMatch = line.match(/URI="([^"]+)"/);
    if (uriMatch && uriMatch[1].endsWith('.m3u8')) {
      referencedPlaylists.add(uriMatch[1]);
    } else if (!line.startsWith('#') && line.endsWith('.m3u8')) {
      referencedPlaylists.add(line);
    }
  }

  if (referencedPlaylists.size === 0) {
    errors.push('Master playlist references zero media/variant playlists');
  }

  const seenSegments = new Set<string>();
  let totalBytes = fs.statSync(masterPath).size;

  for (const plRel of referencedPlaylists) {
    const plPath = path.resolve(renditionDir, plRel);
    if (!fs.existsSync(plPath)) {
      errors.push(`Missing referenced playlist: ${plRel}`);
      continue;
    }
    totalBytes += fs.statSync(plPath).size;
    const plContent = fs.readFileSync(plPath, 'utf8');
    const plDir = path.dirname(plPath);

    for (const rawLine of plContent.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const mapMatch = line.match(/^#EXT-X-MAP:URI="([^"]+)"/);
      if (mapMatch) {
        const initPath = path.resolve(plDir, mapMatch[1]);
        if (!fs.existsSync(initPath) || fs.statSync(initPath).size === 0) {
          errors.push(`Missing or empty fMP4 init segment: ${mapMatch[1]}`);
        } else if (!seenSegments.has(initPath)) {
          seenSegments.add(initPath);
          totalBytes += fs.statSync(initPath).size;
        }
      } else if (!line.startsWith('#')) {
        const segPath = path.resolve(plDir, line);
        if (!fs.existsSync(segPath) || fs.statSync(segPath).size === 0) {
          errors.push(`Missing or empty media segment: ${line}`);
        } else if (!seenSegments.has(segPath)) {
          seenSegments.add(segPath);
          totalBytes += fs.statSync(segPath).size;
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    masterPlaylistExists: true,
    playlistCount: referencedPlaylists.size,
    segmentCount: seenSegments.size,
    totalBytes,
    errors,
  };
}

async function runBounded<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      await worker(items[idx]);
    }
  });
  await Promise.all(runners);
}

export async function validateHlsRenditionOutputAsync(
  renditionDir: string,
  masterPlaylistName = 'master.m3u8',
  concurrency = 32,
): Promise<HlsValidationResult> {
  const errors: string[] = [];
  const masterPath = path.join(renditionDir, masterPlaylistName);

  let masterStat: fs.Stats;
  try {
    masterStat = await fs.promises.stat(masterPath);
  } catch {
    return {
      valid: false,
      masterPlaylistExists: false,
      playlistCount: 0,
      segmentCount: 0,
      totalBytes: 0,
      errors: [`Missing master playlist: ${masterPlaylistName}`],
    };
  }

  const masterContent = await fs.promises.readFile(masterPath, 'utf8');
  const referencedPlaylists = new Set<string>();
  for (const rawLine of masterContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const uriMatch = line.match(/URI="([^"]+)"/);
    if (uriMatch && uriMatch[1].endsWith('.m3u8')) {
      referencedPlaylists.add(uriMatch[1]);
    } else if (!line.startsWith('#') && line.endsWith('.m3u8')) {
      referencedPlaylists.add(line);
    }
  }

  if (referencedPlaylists.size === 0) {
    errors.push('Master playlist references zero media/variant playlists');
  }

  let totalBytes = masterStat.size;
  const segmentChecks = new Map<string, { kind: 'init' | 'media'; label: string }>();

  await runBounded(Array.from(referencedPlaylists), concurrency, async (plRel) => {
    const plPath = path.resolve(renditionDir, plRel);
    let plStat: fs.Stats;
    try {
      plStat = await fs.promises.stat(plPath);
    } catch {
      errors.push(`Missing referenced playlist: ${plRel}`);
      return;
    }

    totalBytes += plStat.size;
    const plContent = await fs.promises.readFile(plPath, 'utf8');
    const plDir = path.dirname(plPath);

    for (const rawLine of plContent.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const mapMatch = line.match(/^#EXT-X-MAP:URI="([^"]+)"/);
      if (mapMatch) {
        const initPath = path.resolve(plDir, mapMatch[1]);
        if (!segmentChecks.has(initPath)) {
          segmentChecks.set(initPath, { kind: 'init', label: mapMatch[1] });
        }
      } else if (!line.startsWith('#')) {
        const segPath = path.resolve(plDir, line);
        if (!segmentChecks.has(segPath)) {
          segmentChecks.set(segPath, { kind: 'media', label: line });
        }
      }
    }
  });

  let validSegmentCount = 0;
  await runBounded(Array.from(segmentChecks.entries()), concurrency, async ([segPath, info]) => {
    try {
      const st = await fs.promises.stat(segPath);
      if (st.size === 0) {
        errors.push(
          info.kind === 'init'
            ? `Missing or empty fMP4 init segment: ${info.label}`
            : `Missing or empty media segment: ${info.label}`,
        );
      } else {
        validSegmentCount += 1;
        totalBytes += st.size;
      }
    } catch {
      errors.push(
        info.kind === 'init'
          ? `Missing or empty fMP4 init segment: ${info.label}`
          : `Missing or empty media segment: ${info.label}`,
      );
    }
  });

  return {
    valid: errors.length === 0,
    masterPlaylistExists: true,
    playlistCount: referencedPlaylists.size,
    segmentCount: validSegmentCount,
    totalBytes,
    errors,
  };
}

export interface HlsRenditionProcessorDeps {
  storage: RenditionStorage;
  driveProvider: DriveMediaProvider;
  probeService: MediaProbeService;
  resolver: MediaCompatibilityResolver;
  resolveHostUserId: (roomId: string | null) => Promise<string | null>;
  ffmpegPath?: string;
  spawnImpl?: SpawnFunction;
  renditionTtlMs?: number;
  ffmpegTimeoutMs?: number;
}

export function createHlsRenditionProcessor(
  deps: HlsRenditionProcessorDeps,
): MediaWorkerJobProcessor {
  const ffmpegPath = deps.ffmpegPath ?? process.env.FFMPEG_PATH ?? 'ffmpeg';
  const ttlMs = deps.renditionTtlMs ?? DEFAULT_RENDITION_TTL_MS;
  const timeoutMs = deps.ffmpegTimeoutMs ?? DEFAULT_FFMPEG_PROCESS_TIMEOUT_MS;

  return async (job: MediaRenditionJob, context: MediaWorkerJobContext) => {
    if (!job.roomId) {
      throw new Error('HLS_RENDITION_REQUIRES_ROOM_ID');
    }
    if (context.signal.aborted) {
      throw new Error('HLS_JOB_ABORTED');
    }

    const hostUserId = await deps.resolveHostUserId(job.roomId);
    if (!hostUserId) {
      throw new Error('HLS_HOST_UNAVAILABLE');
    }

    const probeResult = await deps.probeService.probeGoogleDriveFile({
      driveProvider: deps.driveProvider,
      hostUserId,
      fileId: job.sourceFileId,
      signal: context.signal,
    });

    const aliveAfterProbe = await context.heartbeat();
    if (!aliveAfterProbe || context.signal.aborted) {
      throw new Error('HLS_JOB_CANCELLED_OR_LEASE_LOST');
    }

    const decision = deps.resolver.resolve({ metadata: probeResult.metadata });
    if (decision.tier === 'TIER_1_NATIVE') {
      return {
        probeMetadata: probeResult.metadata as unknown as Record<string, unknown>,
        metrics: {
          tier: decision.tier,
          processingRequired: false,
        },
      };
    }

    const plan = buildHlsPackagingPlan(probeResult.metadata, decision);
    const renditionId = deps.storage.createRenditionId();
    const renditionDir = deps.storage.ensureRenditionDir(job.roomId, renditionId);

    const bridge = await createDriveLoopbackRangeBridge({
      driveProvider: deps.driveProvider,
      hostUserId,
      fileId: job.sourceFileId,
      metadata: probeResult.driveMetadata,
      maxBytesTransferred: DEFAULT_REMUX_MAX_BYTES,
    });

    try {
      const args = buildFfmpegHlsArgs(bridge.url, renditionDir, plan);
      const runResult = await runMediaTool(
        ffmpegPath,
        args,
        {
          timeoutMs,
          signal: context.signal,
          cwd: renditionDir,
        },
        deps.spawnImpl,
      );

      if (runResult.aborted) {
        throw new Error('HLS_FFMPEG_ABORTED');
      }
      if (runResult.timedOut) {
        throw new Error('HLS_FFMPEG_TIMEOUT');
      }
      if (runResult.exitCode !== 0) {
        throw new Error(`HLS_FFMPEG_FAILED_${runResult.exitCode}`);
      }

      const validation = await validateHlsRenditionOutputAsync(
        renditionDir,
        plan.masterPlaylistName,
      );
      if (!validation.valid) {
        throw new Error(`HLS_VALIDATION_FAILED: ${validation.errors.join('; ')}`);
      }

      const aliveBeforeCommit = await context.heartbeat();
      if (!aliveBeforeCommit || context.signal.aborted) {
        throw new Error('HLS_LEASE_LOST_BEFORE_PUBLISH');
      }

      const now = new Date();
      deps.storage.writeMetadata({
        renditionId,
        roomId: job.roomId,
        sourceFileId: job.sourceFileId,
        sourceFingerprint: job.sourceFingerprint,
        tier: plan.tier,
        profile: job.profile,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
      });

      return {
        outputManifestPath: `${renditionId}/${plan.masterPlaylistName}`,
        probeMetadata: probeResult.metadata as unknown as Record<string, unknown>,
        metrics: {
          renditionId,
          tier: plan.tier,
          playlistCount: validation.playlistCount,
          segmentCount: validation.segmentCount,
          totalBytes: validation.totalBytes,
          audioTracks: plan.audioRenditions.map((a) => ({
            language: a.language,
            label: a.label,
            isDefault: a.isDefault,
            codecAction: a.codecAction,
          })),
        },
      };
    } catch (err) {
      deps.storage.deleteRendition(job.roomId, renditionId);
      throw err;
    } finally {
      await bridge.close();
    }
  };
}
