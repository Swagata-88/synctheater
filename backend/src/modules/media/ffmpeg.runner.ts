import { ChildProcess, spawn, SpawnOptionsWithoutStdio } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

export interface MediaToolExecutionOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  killGraceMs?: number;
  signal?: AbortSignal;
  onSpawn?: (child: ChildProcess) => void;
}

export interface MediaToolExecutionResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  peakRssBytes?: number;
}

export interface MediaBinaryStatus {
  available: boolean;
  binaryPath: string;
  version: string | null;
  configurationFlags: string[];
  configurationVerified: boolean;
  gplEnabled: boolean;
  nonfreeEnabled: boolean;
  error: string | null;
}

export interface FfmpegEnvironmentReport {
  ffmpeg: MediaBinaryStatus;
  ffprobe: MediaBinaryStatus;
  encoders: {
    aac: boolean;
    libopus: boolean;
    libvpxVp9: boolean;
    libaomAv1: boolean;
    libx264Detected: boolean;
    libx265Detected: boolean;
  };
  demuxers: {
    matroska: boolean;
    movMp4: boolean;
    webm: boolean;
    hls: boolean;
  };
  licensingPolicyCompliant: boolean;
  checkedAt: string;
}

export type SpawnFunction = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
) => ChildProcess;

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 2_000;

export const BLOCKED_GPL_ENCODERS: ReadonlySet<string> = new Set([
  'libx264',
  'libx264rgb',
  'libx265',
  'libxvid',
  'libxavs',
  'libxavs2',
  'libdavs2',
  'libfdk_aac',
  'h264_nvenc',
  'hevc_nvenc',
]);

export function resolveSafeTempPath(baseDir: string, relativeTarget: string): string {
  if (!relativeTarget || relativeTarget.includes('\0')) {
    throw new Error('Invalid media temp path: empty or contains null byte');
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relativeTarget);
  const relative = path.relative(resolvedBase, resolvedTarget);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Unsafe media temp path escapes base directory: ${relativeTarget}`);
  }
  return resolvedTarget;
}

export function createIsolatedJobTempDir(
  jobId: string,
  rootDir = path.join(os.tmpdir(), 'synctheater-media-worker'),
): string {
  const safeJobId = jobId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeJobId) {
    throw new Error('Invalid jobId for isolated temp directory');
  }
  const jobDir = resolveSafeTempPath(rootDir, safeJobId);
  fs.mkdirSync(jobDir, { recursive: true });
  return jobDir;
}

export function assertNonGplArgs(args: readonly string[]): void {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (BLOCKED_GPL_ENCODERS.has(token.toLowerCase())) {
      throw new Error(
        `Blocked GPL-dependent encoder "${token}" per Phase 20.2A licensing policy`,
      );
    }
  }
}

export async function runMediaTool(
  command: string,
  args: readonly string[],
  options: MediaToolExecutionOptions = {},
  spawnImpl: SpawnFunction = spawn,
): Promise<MediaToolExecutionResult> {
  assertNonGplArgs(args);

  if (options.signal?.aborted) {
    throw new Error('MEDIA_TOOL_ABORTED');
  }

  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxOutputBytes = Math.max(1024, options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  const killGraceMs = Math.max(100, options.killGraceMs ?? DEFAULT_KILL_GRACE_MS);

  const startedAt = Date.now();

  return new Promise<MediaToolExecutionResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      // Security requirement: always execute with shell: false and parameterized args.
      child = spawnImpl(command, [...args], {
        shell: false,
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
      });
    } catch (err) {
      reject(err);
      return;
    }

    options.onSpawn?.(child);

    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let terminationStarted = false;
    let killTimer: NodeJS.Timeout | null = null;

    const terminateChild = () => {
      if (terminationStarted) return;
      terminationStarted = true;
      try {
        // On Windows, SIGTERM terminates immediately; on POSIX, FFmpeg handles SIGTERM gracefully.
        child.kill('SIGTERM');
      } catch {
        // Ignore if process already exited
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore if process already exited
        }
      }, killGraceMs);
      killTimer.unref?.();
    };

    const onAbort = () => {
      aborted = true;
      terminateChild();
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanupTimers = () => {
      clearTimeout(timeoutHandle);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, timeoutMs);
    timeoutHandle.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdoutBytes < maxOutputBytes) {
        const remaining = maxOutputBytes - stdoutBytes;
        stdoutChunks.push(buf.subarray(0, remaining));
        stdoutBytes += Math.min(buf.length, remaining);
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stderrBytes < maxOutputBytes) {
        const remaining = maxOutputBytes - stderrBytes;
        stderrChunks.push(buf.subarray(0, remaining));
        stderrBytes += Math.min(buf.length, remaining);
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(err);
    });

    child.on('close', (exitCode, signal) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        durationMs: Date.now() - startedAt,
        timedOut,
        aborted,
      });
    });
  });
}

export function parseVersionBanner(output: string): {
  version: string | null;
  configurationFlags: string[];
  configurationVerified: boolean;
  gplEnabled: boolean;
  nonfreeEnabled: boolean;
} {
  const firstLine = output.split(/\r?\n/)[0] ?? '';
  const versionMatch = firstLine.match(/^(?:ffmpeg|ffprobe)\s+version\s+(\S+)/i);
  const configMatch = output.match(/configuration:\s*(.+)/i);
  const configurationVerified = Boolean(configMatch);
  const flags = configMatch
    ? configMatch[1]
        .trim()
        .split(/\s+/)
        .filter(Boolean)
    : [];
  const gplEnabled = flags.some((flag) => flag === '--enable-gpl');
  const nonfreeEnabled = flags.some((flag) => flag === '--enable-nonfree');

  return {
    version: versionMatch ? versionMatch[1] : null,
    configurationFlags: flags,
    configurationVerified,
    gplEnabled,
    nonfreeEnabled,
  };
}

export async function inspectMediaBinary(
  binaryPath: string,
  spawnImpl: SpawnFunction = spawn,
  timeoutMs = 5_000,
): Promise<MediaBinaryStatus> {
  try {
    const result = await runMediaTool(
      binaryPath,
      ['-version'],
      { timeoutMs },
      spawnImpl,
    );
    if (result.timedOut) {
      return {
        available: false,
        binaryPath,
        version: null,
        configurationFlags: [],
        configurationVerified: false,
        gplEnabled: false,
        nonfreeEnabled: false,
        error: `Timed out inspecting ${binaryPath}`,
      };
    }
    if (result.exitCode !== 0) {
      return {
        available: false,
        binaryPath,
        version: null,
        configurationFlags: [],
        configurationVerified: false,
        gplEnabled: false,
        nonfreeEnabled: false,
        error: `${binaryPath} exited with code ${result.exitCode}`,
      };
    }
    const parsed = parseVersionBanner(result.stdout || result.stderr);
    return {
      available: true,
      binaryPath,
      version: parsed.version,
      configurationFlags: parsed.configurationFlags,
      configurationVerified: parsed.configurationVerified,
      gplEnabled: parsed.gplEnabled,
      nonfreeEnabled: parsed.nonfreeEnabled,
      error: null,
    };
  } catch (err: any) {
    return {
      available: false,
      binaryPath,
      version: null,
      configurationFlags: [],
      configurationVerified: false,
      gplEnabled: false,
      nonfreeEnabled: false,
      error: err?.code === 'ENOENT' ? `Binary not found: ${binaryPath}` : String(err?.message ?? err),
    };
  }
}

export async function inspectFfmpegEnvironment(
  options: {
    ffmpegPath?: string;
    ffprobePath?: string;
    spawnImpl?: SpawnFunction;
  } = {},
): Promise<FfmpegEnvironmentReport> {
  const ffmpegPath = options.ffmpegPath ?? process.env.FFMPEG_PATH ?? 'ffmpeg';
  const ffprobePath = options.ffprobePath ?? process.env.FFPROBE_PATH ?? 'ffprobe';
  const spawnImpl = options.spawnImpl ?? spawn;

  const [ffmpeg, ffprobe] = await Promise.all([
    inspectMediaBinary(ffmpegPath, spawnImpl),
    inspectMediaBinary(ffprobePath, spawnImpl),
  ]);

  const encoders = {
    aac: false,
    libopus: false,
    libvpxVp9: false,
    libaomAv1: false,
    libx264Detected: false,
    libx265Detected: false,
  };
  const demuxers = {
    matroska: false,
    movMp4: false,
    webm: false,
    hls: false,
  };

  if (ffmpeg.available) {
    try {
      const encResult = await runMediaTool(
        ffmpegPath,
        ['-hide_banner', '-encoders'],
        { timeoutMs: 5_000 },
        spawnImpl,
      );
      if (encResult.exitCode === 0) {
        const text = encResult.stdout;
        encoders.aac = /\baac\b/.test(text);
        encoders.libopus = /\blibopus\b/.test(text);
        encoders.libvpxVp9 = /\blibvpx-vp9\b/.test(text);
        encoders.libaomAv1 = /\blibaom-av1\b/.test(text);
        encoders.libx264Detected = /\blibx264\b/.test(text);
        encoders.libx265Detected = /\blibx265\b/.test(text);
      }
    } catch {
      // Leave encoder flags false
    }

    try {
      const demuxResult = await runMediaTool(
        ffmpegPath,
        ['-hide_banner', '-demuxers'],
        { timeoutMs: 5_000 },
        spawnImpl,
      );
      if (demuxResult.exitCode === 0) {
        const text = demuxResult.stdout;
        demuxers.matroska = /\bmatroska\b/.test(text);
        demuxers.movMp4 = /\bmov,mp4\b/.test(text);
        demuxers.webm = /\bwebm\b/.test(text) || demuxers.matroska;
        demuxers.hls = /\bhls\b/.test(text);
      }
    } catch {
      // Leave demuxer flags false
    }
  }

  // Fail closed when binaries are missing or configuration cannot be verified.
  const licensingPolicyCompliant =
    ffmpeg.available &&
    ffprobe.available &&
    ffmpeg.configurationVerified &&
    ffprobe.configurationVerified &&
    !ffmpeg.gplEnabled &&
    !ffmpeg.nonfreeEnabled &&
    !ffprobe.gplEnabled &&
    !ffprobe.nonfreeEnabled &&
    !encoders.libx264Detected &&
    !encoders.libx265Detected;

  return {
    ffmpeg,
    ffprobe,
    encoders,
    demuxers,
    licensingPolicyCompliant,
    checkedAt: new Date().toISOString(),
  };
}
