import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  FfmpegEnvironmentReport,
  inspectFfmpegEnvironment,
  resolveSafeTempPath,
  runMediaTool,
  SpawnFunction,
} from './ffmpeg.runner';

export interface BenchmarkFixtureSpec {
  id: string;
  label: string;
  defaultFileName: string;
  expectedContainer: string;
  expectedVideoCodec: string;
  expectedAudioCodec: string;
  strategy: 'DIRECT_OR_REMUX' | 'REMUX_AUDIO_TRANSCODE' | 'HLS_OR_VIDEO_TRANSCODE';
}

export const PHASE_20_1_BENCHMARK_FIXTURES: readonly BenchmarkFixtureSpec[] = [
  {
    id: 'mp4_h264_aac',
    label: 'MP4 + H.264 + AAC (Baseline Passthrough)',
    defaultFileName: 'fixture_1_mp4_h264_aac.mp4',
    expectedContainer: 'mp4',
    expectedVideoCodec: 'h264',
    expectedAudioCodec: 'aac',
    strategy: 'DIRECT_OR_REMUX',
  },
  {
    id: 'mkv_h264_eac3',
    label: 'MKV + H.264 + E-AC-3 (Copy Video + AAC Audio)',
    defaultFileName: 'fixture_2_mkv_h264_eac3.mkv',
    expectedContainer: 'matroska',
    expectedVideoCodec: 'h264',
    expectedAudioCodec: 'eac3',
    strategy: 'REMUX_AUDIO_TRANSCODE',
  },
  {
    id: 'mkv_h264_dts',
    label: 'MKV + H.264 + DTS (Copy Video + AAC Audio)',
    defaultFileName: 'fixture_3_mkv_h264_dts.mkv',
    expectedContainer: 'matroska',
    expectedVideoCodec: 'h264',
    expectedAudioCodec: 'dts',
    strategy: 'REMUX_AUDIO_TRANSCODE',
  },
  {
    id: 'webm_vp9_opus',
    label: 'WebM + VP9 + Opus (Direct/fMP4 Compatibility)',
    defaultFileName: 'fixture_4_webm_vp9_opus.webm',
    expectedContainer: 'webm',
    expectedVideoCodec: 'vp9',
    expectedAudioCodec: 'opus',
    strategy: 'DIRECT_OR_REMUX',
  },
  {
    id: 'mov_hevc_aac',
    label: 'MOV + HEVC + AAC (Cross-Browser Compatibility)',
    defaultFileName: 'fixture_5_mov_hevc_aac.mov',
    expectedContainer: 'mov',
    expectedVideoCodec: 'hevc',
    expectedAudioCodec: 'aac',
    strategy: 'HLS_OR_VIDEO_TRANSCODE',
  },
  {
    id: 'long_gop_large',
    label: 'Long-GOP / Large File (Seek & Memory Stress)',
    defaultFileName: 'fixture_6_long_gop_large.mkv',
    expectedContainer: 'matroska',
    expectedVideoCodec: 'h264',
    expectedAudioCodec: 'aac',
    strategy: 'REMUX_AUDIO_TRANSCODE',
  },
];

export type BenchmarkFixtureStatus =
  | 'MEASURED'
  | 'PENDING_FFMPEG'
  | 'PENDING_FIXTURE'
  | 'FAILED';

export interface BenchmarkMetrics {
  probeLatencyMs: number | null;
  firstSegmentStartupLatencyMs: number | null;
  totalProcessingTimeMs: number | null;
  peakRamBytes: number | null;
  avgCpuPercent: number | null;
  peakCpuPercent: number | null;
  diskUsageBytes: number | null;
  outputSizeBytes: number | null;
  realtimeSpeedFactor: number | null;
  avSyncOffsetMs: number | null;
  seekAccuracyMs: number | null;
}

export interface BenchmarkFixtureResult {
  fixtureId: string;
  label: string;
  status: BenchmarkFixtureStatus;
  inputPath: string | null;
  reason: string | null;
  mediaDurationSec: number | null;
  metrics: BenchmarkMetrics;
}

export interface BenchmarkRunReport {
  environment: FfmpegEnvironmentReport;
  fixturesDir: string | null;
  concurrency: number;
  concurrencyFailureRate: number | null;
  startedAt: string;
  completedAt: string;
  results: BenchmarkFixtureResult[];
}

export interface RunBenchmarkOptions {
  fixturesDir?: string;
  outputDir?: string;
  concurrency?: number;
  ffmpegPath?: string;
  ffprobePath?: string;
  spawnImpl?: SpawnFunction;
  inspectEnvironment?: () => Promise<FfmpegEnvironmentReport>;
}

function emptyMetrics(): BenchmarkMetrics {
  return {
    probeLatencyMs: null,
    firstSegmentStartupLatencyMs: null,
    totalProcessingTimeMs: null,
    peakRamBytes: null,
    avgCpuPercent: null,
    peakCpuPercent: null,
    diskUsageBytes: null,
    outputSizeBytes: null,
    realtimeSpeedFactor: null,
    avSyncOffsetMs: null,
    seekAccuracyMs: null,
  };
}

function getDirectorySizeBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += getDirectorySizeBytes(full);
    } else if (entry.isFile()) {
      total += fs.statSync(full).size;
    }
  }
  return total;
}

function buildFfmpegArgsForFixture(
  spec: BenchmarkFixtureSpec,
  inputPath: string,
  outputDir: string,
): { args: string[]; firstSegmentPath: string; manifestPath: string } {
  const manifestPath = resolveSafeTempPath(outputDir, 'index.m3u8');
  const segmentPattern = resolveSafeTempPath(outputDir, 'seg_%04d.ts');
  const firstSegmentPath = resolveSafeTempPath(outputDir, 'seg_0000.ts');

  const commonPrefix = ['-hide_banner', '-y', '-i', inputPath];
  const hlsArgs = [
    '-f',
    'hls',
    '-hls_time',
    '4',
    '-hls_list_size',
    '0',
    '-hls_segment_filename',
    segmentPattern,
    manifestPath,
  ];

  if (spec.strategy === 'DIRECT_OR_REMUX') {
    return {
      args: [...commonPrefix, '-c:v', 'copy', '-c:a', 'copy', ...hlsArgs],
      firstSegmentPath,
      manifestPath,
    };
  }

  if (spec.strategy === 'REMUX_AUDIO_TRANSCODE') {
    return {
      args: [
        ...commonPrefix,
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-ac',
        '2',
        '-b:a',
        '192k',
        ...hlsArgs,
      ],
      firstSegmentPath,
      manifestPath,
    };
  }

  // Non-GPL VP9 fallback for video transcode benchmark (never uses libx264)
  return {
    args: [
      ...commonPrefix,
      '-c:v',
      'libvpx-vp9',
      '-b:v',
      '0',
      '-crf',
      '32',
      '-c:a',
      'libopus',
      '-ac',
      '2',
      '-f',
      'webm',
      resolveSafeTempPath(outputDir, 'output.webm'),
    ],
    firstSegmentPath: resolveSafeTempPath(outputDir, 'output.webm'),
    manifestPath: resolveSafeTempPath(outputDir, 'output.webm'),
  };
}

async function runSingleFixtureBenchmark(
  spec: BenchmarkFixtureSpec,
  env: FfmpegEnvironmentReport,
  fixturesDir: string | null,
  workRoot: string,
  spawnImpl?: SpawnFunction,
): Promise<BenchmarkFixtureResult> {
  if (!env.ffmpeg.available || !env.ffprobe.available) {
    return {
      fixtureId: spec.id,
      label: spec.label,
      status: 'PENDING_FFMPEG',
      inputPath: null,
      reason: 'FFmpeg/FFprobe binaries are not available in the current environment',
      mediaDurationSec: null,
      metrics: emptyMetrics(),
    };
  }

  if (!fixturesDir) {
    return {
      fixtureId: spec.id,
      label: spec.label,
      status: 'PENDING_FIXTURE',
      inputPath: null,
      reason: 'No fixtures directory supplied (--fixtures-dir)',
      mediaDurationSec: null,
      metrics: emptyMetrics(),
    };
  }

  const candidatePath = path.resolve(fixturesDir, spec.defaultFileName);
  if (!fs.existsSync(candidatePath)) {
    return {
      fixtureId: spec.id,
      label: spec.label,
      status: 'PENDING_FIXTURE',
      inputPath: candidatePath,
      reason: `Fixture file not found: ${spec.defaultFileName}`,
      mediaDurationSec: null,
      metrics: emptyMetrics(),
    };
  }

  const metrics = emptyMetrics();
  const fixtureOutDir = resolveSafeTempPath(workRoot, spec.id);
  fs.mkdirSync(fixtureOutDir, { recursive: true });

  // 1. Measure probe latency
  const probeStart = Date.now();
  const probeResult = await runMediaTool(
    env.ffprobe.binaryPath,
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration:stream=codec_name,codec_type,start_time',
      '-of',
      'json',
      candidatePath,
    ],
    { timeoutMs: 30_000 },
    spawnImpl,
  );
  metrics.probeLatencyMs = Date.now() - probeStart;

  if (probeResult.exitCode !== 0) {
    return {
      fixtureId: spec.id,
      label: spec.label,
      status: 'FAILED',
      inputPath: candidatePath,
      reason: `ffprobe exited with code ${probeResult.exitCode}`,
      mediaDurationSec: null,
      metrics,
    };
  }

  let mediaDurationSec: number | null = null;
  try {
    const parsed = JSON.parse(probeResult.stdout);
    const dur = Number(parsed?.format?.duration);
    if (Number.isFinite(dur) && dur > 0) {
      mediaDurationSec = dur;
    }
  } catch {
    // Keep null if unparseable
  }

  // 2. Measure processing time, first segment startup latency, CPU & RAM samples
  const { args, firstSegmentPath } = buildFfmpegArgsForFixture(
    spec,
    candidatePath,
    fixtureOutDir,
  );

  const cpuSamples: number[] = [];
  let lastCpuUsage = process.cpuUsage();
  let lastSampleTime = Date.now();
  let peakRamBytes = process.memoryUsage().rss;
  let firstSegmentSeenAt: number | null = null;
  const processStart = Date.now();

  const sampler = setInterval(() => {
    const now = Date.now();
    const elapsedMs = Math.max(1, now - lastSampleTime);
    const delta = process.cpuUsage(lastCpuUsage);
    lastCpuUsage = process.cpuUsage();
    lastSampleTime = now;
    const cpuPct = ((delta.user + delta.system) / 1000 / elapsedMs) * 100;
    cpuSamples.push(cpuPct);
    const rss = process.memoryUsage().rss;
    if (rss > peakRamBytes) peakRamBytes = rss;
    if (firstSegmentSeenAt === null && fs.existsSync(firstSegmentPath)) {
      firstSegmentSeenAt = now;
    }
  }, 100);
  sampler.unref?.();

  const runResult = await runMediaTool(
    env.ffmpeg.binaryPath,
    args,
    { timeoutMs: 300_000 },
    spawnImpl,
  ).finally(() => clearInterval(sampler));

  metrics.totalProcessingTimeMs = runResult.durationMs;
  metrics.firstSegmentStartupLatencyMs =
    firstSegmentSeenAt !== null
      ? firstSegmentSeenAt - processStart
      : runResult.durationMs;
  metrics.peakRamBytes = peakRamBytes;
  if (cpuSamples.length > 0) {
    metrics.avgCpuPercent = Number(
      (cpuSamples.reduce((a, b) => a + b, 0) / cpuSamples.length).toFixed(2),
    );
    metrics.peakCpuPercent = Number(Math.max(...cpuSamples).toFixed(2));
  }

  const outputBytes = getDirectorySizeBytes(fixtureOutDir);
  metrics.outputSizeBytes = outputBytes;
  metrics.diskUsageBytes = outputBytes;

  if (mediaDurationSec && runResult.durationMs > 0) {
    metrics.realtimeSpeedFactor = Number(
      (mediaDurationSec / (runResult.durationMs / 1000)).toFixed(2),
    );
  }

  if (runResult.exitCode !== 0 || runResult.timedOut) {
    return {
      fixtureId: spec.id,
      label: spec.label,
      status: 'FAILED',
      inputPath: candidatePath,
      reason: runResult.timedOut
        ? 'FFmpeg timed out during benchmark'
        : `FFmpeg exited with code ${runResult.exitCode}`,
      mediaDurationSec,
      metrics,
    };
  }

  return {
    fixtureId: spec.id,
    label: spec.label,
    status: 'MEASURED',
    inputPath: candidatePath,
    reason: null,
    mediaDurationSec,
    metrics,
  };
}

export async function runStagingBenchmark(
  options: RunBenchmarkOptions = {},
): Promise<BenchmarkRunReport> {
  const startedAt = new Date().toISOString();
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 1, 8));
  const fixturesDir = options.fixturesDir ? path.resolve(options.fixturesDir) : null;
  const workRoot = options.outputDir
    ? path.resolve(options.outputDir)
    : path.join(os.tmpdir(), `synctheater-bench-${Date.now()}`);

  const env = options.inspectEnvironment
    ? await options.inspectEnvironment()
    : await inspectFfmpegEnvironment({
        ffmpegPath: options.ffmpegPath,
        ffprobePath: options.ffprobePath,
        spawnImpl: options.spawnImpl,
      });

  const queue = [...PHASE_20_1_BENCHMARK_FIXTURES];
  const results: BenchmarkFixtureResult[] = [];

  const workers = Array.from({ length: concurrency }, async () => {
    while (queue.length > 0) {
      const next = queue.shift();
      if (!next) break;
      const res = await runSingleFixtureBenchmark(
        next,
        env,
        fixturesDir,
        workRoot,
        options.spawnImpl,
      );
      results.push(res);
    }
  });

  await Promise.all(workers);

  const attempted = results.filter(
    (r) => r.status === 'MEASURED' || r.status === 'FAILED',
  );
  const failedCount = attempted.filter((r) => r.status === 'FAILED').length;
  const concurrencyFailureRate =
    attempted.length > 0
      ? Number((failedCount / attempted.length).toFixed(4))
      : null;

  return {
    environment: env,
    fixturesDir,
    concurrency,
    concurrencyFailureRate,
    startedAt,
    completedAt: new Date().toISOString(),
    results,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const fixturesIdx = args.indexOf('--fixtures-dir');
  const concurrencyIdx = args.indexOf('--concurrency');
  const fixturesDir = fixturesIdx >= 0 ? args[fixturesIdx + 1] : undefined;
  const concurrency =
    concurrencyIdx >= 0 ? Number(args[concurrencyIdx + 1]) : 1;

  runStagingBenchmark({
    fixturesDir,
    concurrency: Number.isFinite(concurrency) ? concurrency : 1,
  })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
    })
    .catch((err) => {
      console.error('Benchmark runner failed:', err);
      process.exit(1);
    });
}
