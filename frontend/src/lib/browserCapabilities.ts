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
  detectionSource: 'BROWSER_FEATURE_DETECTION';
  reportedAt: string;
}

function mapCanPlayType(result: string): CapabilitySupportState {
  if (result === 'probably') return 'SUPPORTED';
  if (result === '') return 'UNSUPPORTED';
  // 'maybe' is ambiguous; keep UNKNOWN rather than falsely claiming SUPPORTED.
  return 'UNKNOWN';
}

function mapMseSupport(
  mseSupported: boolean,
  mimeCodec: string,
): CapabilitySupportState {
  if (!mseSupported || typeof MediaSource === 'undefined' || typeof MediaSource.isTypeSupported !== 'function') {
    return 'UNKNOWN';
  }
  return MediaSource.isTypeSupported(mimeCodec) ? 'SUPPORTED' : 'UNSUPPORTED';
}

/**
 * Performs browser-side feature detection using HTMLMediaElement.canPlayType()
 * and MediaSource.isTypeSupported(), keeping ambiguous/unverified capabilities UNKNOWN.
 */
export function detectBrowserCapabilities(): BrowserCapabilityReport {
  const hasDocument = typeof document !== 'undefined';
  const video = hasDocument ? document.createElement('video') : null;
  const mseAvailable =
    typeof window !== 'undefined' &&
    typeof window.MediaSource !== 'undefined' &&
    typeof window.MediaSource.isTypeSupported === 'function';

  const canPlay = (mime: string): CapabilitySupportState => {
    if (!video || typeof video.canPlayType !== 'function') {
      return 'UNKNOWN';
    }
    return mapCanPlayType(video.canPlayType(mime));
  };

  return {
    containers: {
      mp4: canPlay('video/mp4; codecs="avc1.42E01E, mp4a.40.2"'),
      webm: canPlay('video/webm; codecs="vp9, opus"'),
      mov: canPlay('video/quicktime'),
      matroska: canPlay('video/x-matroska'),
      hls: canPlay('application/vnd.apple.mpegurl'),
    },
    videoCodecs: {
      h264: canPlay('video/mp4; codecs="avc1.64001F"'),
      // High 10 / 10-bit H.264 cannot be reliably verified by canPlayType alone
      h264High10: 'UNKNOWN',
      hevc: canPlay('video/mp4; codecs="hvc1.1.6.L93.B0"'),
      vp8: canPlay('video/webm; codecs="vp8"'),
      vp9: canPlay('video/webm; codecs="vp9"'),
      av1: canPlay('video/mp4; codecs="av01.0.04M.08"'),
    },
    audioCodecs: {
      aac: canPlay('audio/mp4; codecs="mp4a.40.2"'),
      mp3: canPlay('audio/mpeg'),
      opus: canPlay('audio/webm; codecs="opus"'),
      vorbis: canPlay('audio/webm; codecs="vorbis"'),
      flac: canPlay('audio/flac'),
      ac3: canPlay('audio/mp4; codecs="ac-3"'),
      eac3: canPlay('audio/mp4; codecs="ec-3"'),
      dts: canPlay('audio/mp4; codecs="dtsc"'),
      truehd: 'UNKNOWN',
      pcm: canPlay('audio/wav; codecs="1"'),
    },
    // Channel layout decoding depends on OS/hardware audio sink; keep UNKNOWN
    multichannelAudio: 'UNKNOWN',
    hlsNative: canPlay('application/vnd.apple.mpegurl'),
    mediaSource: {
      available: mseAvailable,
      h264: mapMseSupport(mseAvailable, 'video/mp4; codecs="avc1.64001F"'),
      hevc: mapMseSupport(mseAvailable, 'video/mp4; codecs="hvc1.1.6.L93.B0"'),
      vp9: mapMseSupport(mseAvailable, 'video/webm; codecs="vp9"'),
      av1: mapMseSupport(mseAvailable, 'video/mp4; codecs="av01.0.04M.08"'),
      aac: mapMseSupport(mseAvailable, 'audio/mp4; codecs="mp4a.40.2"'),
      opus: mapMseSupport(mseAvailable, 'audio/webm; codecs="opus"'),
      fmp4: mapMseSupport(mseAvailable, 'video/mp4; codecs="avc1.64001F, mp4a.40.2"'),
    },
    confidence: video && mseAvailable ? 'HIGH' : video ? 'MEDIUM' : 'LOW',
    detectionSource: 'BROWSER_FEATURE_DETECTION',
    reportedAt: new Date().toISOString(),
  };
}
