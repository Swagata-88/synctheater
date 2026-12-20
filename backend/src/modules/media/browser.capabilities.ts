export type CapabilitySupportState = 'SUPPORTED' | 'UNSUPPORTED' | 'UNKNOWN';

export interface BrowserCapabilityReport {
  containers: {
    mp4: CapabilitySupportState;
    webm: CapabilitySupportState;
    mov: CapabilitySupportState;
    matroska: CapabilitySupportState;
    hls: CapabilitySupportState;
  };
  videoCodecs: {
    h264: CapabilitySupportState;
    h264High10: CapabilitySupportState;
    hevc: CapabilitySupportState;
    vp8: CapabilitySupportState;
    vp9: CapabilitySupportState;
    av1: CapabilitySupportState;
  };
  audioCodecs: {
    aac: CapabilitySupportState;
    mp3: CapabilitySupportState;
    opus: CapabilitySupportState;
    vorbis: CapabilitySupportState;
    flac: CapabilitySupportState;
    ac3: CapabilitySupportState;
    eac3: CapabilitySupportState;
    dts: CapabilitySupportState;
    truehd: CapabilitySupportState;
    pcm: CapabilitySupportState;
  };
  multichannelAudio: CapabilitySupportState;
  hlsNative: CapabilitySupportState;
  mediaSource: {
    available: boolean;
    h264: CapabilitySupportState;
    hevc: CapabilitySupportState;
    vp9: CapabilitySupportState;
    av1: CapabilitySupportState;
    aac: CapabilitySupportState;
    opus: CapabilitySupportState;
    fmp4: CapabilitySupportState;
  };
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  detectionSource: 'BROWSER_FEATURE_DETECTION' | 'SERVER_FALLBACK_UNKNOWN';
  reportedAt: string;
}

function normalizeState(
  value: unknown,
  fallback: CapabilitySupportState = 'UNKNOWN',
): CapabilitySupportState {
  if (value === 'SUPPORTED' || value === 'UNSUPPORTED' || value === 'UNKNOWN') {
    return value;
  }
  return fallback;
}

export function createUnknownCapabilityReport(): BrowserCapabilityReport {
  return {
    containers: {
      mp4: 'UNKNOWN',
      webm: 'UNKNOWN',
      mov: 'UNKNOWN',
      matroska: 'UNKNOWN',
      hls: 'UNKNOWN',
    },
    videoCodecs: {
      h264: 'UNKNOWN',
      h264High10: 'UNKNOWN',
      hevc: 'UNKNOWN',
      vp8: 'UNKNOWN',
      vp9: 'UNKNOWN',
      av1: 'UNKNOWN',
    },
    audioCodecs: {
      aac: 'UNKNOWN',
      mp3: 'UNKNOWN',
      opus: 'UNKNOWN',
      vorbis: 'UNKNOWN',
      flac: 'UNKNOWN',
      ac3: 'UNKNOWN',
      eac3: 'UNKNOWN',
      dts: 'UNKNOWN',
      truehd: 'UNKNOWN',
      pcm: 'UNKNOWN',
    },
    multichannelAudio: 'UNKNOWN',
    hlsNative: 'UNKNOWN',
    mediaSource: {
      available: false,
      h264: 'UNKNOWN',
      hevc: 'UNKNOWN',
      vp9: 'UNKNOWN',
      av1: 'UNKNOWN',
      aac: 'UNKNOWN',
      opus: 'UNKNOWN',
      fmp4: 'UNKNOWN',
    },
    confidence: 'LOW',
    detectionSource: 'SERVER_FALLBACK_UNKNOWN',
    reportedAt: new Date().toISOString(),
  };
}

/**
 * Normalizes a partial or client-supplied capability report.
 * Unknown fields remain UNKNOWN rather than being optimistically marked SUPPORTED.
 */
export function normalizeBrowserCapabilityReport(
  input?: Partial<BrowserCapabilityReport> | null,
): BrowserCapabilityReport {
  const base = createUnknownCapabilityReport();
  if (!input || typeof input !== 'object') {
    return base;
  }

  return {
    containers: {
      mp4: normalizeState(input.containers?.mp4),
      webm: normalizeState(input.containers?.webm),
      mov: normalizeState(input.containers?.mov),
      matroska: normalizeState(input.containers?.matroska),
      hls: normalizeState(input.containers?.hls),
    },
    videoCodecs: {
      h264: normalizeState(input.videoCodecs?.h264),
      h264High10: normalizeState(input.videoCodecs?.h264High10),
      hevc: normalizeState(input.videoCodecs?.hevc),
      vp8: normalizeState(input.videoCodecs?.vp8),
      vp9: normalizeState(input.videoCodecs?.vp9),
      av1: normalizeState(input.videoCodecs?.av1),
    },
    audioCodecs: {
      aac: normalizeState(input.audioCodecs?.aac),
      mp3: normalizeState(input.audioCodecs?.mp3),
      opus: normalizeState(input.audioCodecs?.opus),
      vorbis: normalizeState(input.audioCodecs?.vorbis),
      flac: normalizeState(input.audioCodecs?.flac),
      ac3: normalizeState(input.audioCodecs?.ac3),
      eac3: normalizeState(input.audioCodecs?.eac3),
      dts: normalizeState(input.audioCodecs?.dts),
      truehd: normalizeState(input.audioCodecs?.truehd),
      pcm: normalizeState(input.audioCodecs?.pcm),
    },
    multichannelAudio: normalizeState(input.multichannelAudio),
    hlsNative: normalizeState(input.hlsNative),
    mediaSource: {
      available: Boolean(input.mediaSource?.available),
      h264: normalizeState(input.mediaSource?.h264),
      hevc: normalizeState(input.mediaSource?.hevc),
      vp9: normalizeState(input.mediaSource?.vp9),
      av1: normalizeState(input.mediaSource?.av1),
      aac: normalizeState(input.mediaSource?.aac),
      opus: normalizeState(input.mediaSource?.opus),
      fmp4: normalizeState(input.mediaSource?.fmp4),
    },
    confidence:
      input.confidence === 'HIGH' ||
      input.confidence === 'MEDIUM' ||
      input.confidence === 'LOW'
        ? input.confidence
        : 'MEDIUM',
    detectionSource:
      input.detectionSource === 'BROWSER_FEATURE_DETECTION'
        ? 'BROWSER_FEATURE_DETECTION'
        : 'SERVER_FALLBACK_UNKNOWN',
    reportedAt:
      typeof input.reportedAt === 'string' && input.reportedAt
        ? input.reportedAt
        : new Date().toISOString(),
  };
}
