import {
  BrowserCapabilityReport,
  CapabilitySupportState,
  normalizeBrowserCapabilityReport,
} from './browser.capabilities';
import {
  AudioStreamMetadata,
  ProbedMediaMetadata,
  SubtitleStreamMetadata,
  VideoStreamMetadata,
} from './media.types';

export type ProcessingTier =
  | 'TIER_1_NATIVE'
  | 'TIER_2_REMUX'
  | 'TIER_3_AUDIO_TRANSCODE'
  | 'TIER_4_VIDEO_TRANSCODE';

export interface ExistingRenditionInfo {
  profile: string;
  status: string;
}

export interface CompatibilityResolutionInput {
  metadata: ProbedMediaMetadata;
  capabilities?: Partial<BrowserCapabilityReport> | null;
  availableProfiles?: string[];
  existingRenditions?: ExistingRenditionInfo[];
}

export interface AudioTrackPlanItem {
  streamIndex: number;
  codecName: string;
  language: string | null;
  title: string | null;
  channels: number | null;
  channelLayout: string | null;
  isDefault: boolean;
  action: 'PASSTHROUGH' | 'TRANSCODE_TO_AAC' | 'PRESERVE_SOURCE_AND_ADD_AAC';
  preserveOriginalTrack: boolean;
}

export interface SubtitleTrackPlanItem {
  streamIndex: number;
  codecName: string;
  language: string | null;
  title: string | null;
  formatCategory: SubtitleStreamMetadata['formatCategory'];
  isDefault: boolean;
  isForced: boolean;
  action: 'NATIVE_WEBVTT' | 'REQUIRES_TEXT_CONVERSION' | 'IMAGE_OCR_UNSUPPORTED' | 'UNKNOWN_PRESERVE';
}

export interface CompatibilityDecision {
  tier: ProcessingTier;
  processingRequired: boolean;
  reasonCodes: string[];
  explanation: string;
  operations: string[];
  warnings: string[];
  unsupportedFeatures: string[];
  audioTrackPlan: AudioTrackPlanItem[];
  subtitleTrackPlan: SubtitleTrackPlanItem[];
}

function isNativeContainer(formatName: string, caps: BrowserCapabilityReport): {
  compatible: boolean;
  requiresRemux: boolean;
  reasonCode: string;
} {
  const tokens = formatName
    .toLowerCase()
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  if (tokens.includes('webm')) {
    if (caps.containers.webm === 'UNSUPPORTED') {
      return { compatible: false, requiresRemux: true, reasonCode: 'CONTAINER_WEBM_UNSUPPORTED' };
    }
    return { compatible: true, requiresRemux: false, reasonCode: 'CONTAINER_WEBM_NATIVE' };
  }

  if (tokens.includes('mp4') || tokens.includes('mov')) {
    if (tokens.includes('mov') && caps.containers.mov === 'UNSUPPORTED') {
      return { compatible: false, requiresRemux: true, reasonCode: 'CONTAINER_MOV_REMUX_REQUIRED' };
    }
    if (caps.containers.mp4 === 'UNSUPPORTED') {
      return { compatible: false, requiresRemux: true, reasonCode: 'CONTAINER_MP4_UNSUPPORTED' };
    }
    return { compatible: true, requiresRemux: false, reasonCode: 'CONTAINER_MP4_NATIVE' };
  }

  if (tokens.includes('matroska')) {
    if (caps.containers.matroska === 'SUPPORTED') {
      return { compatible: true, requiresRemux: false, reasonCode: 'CONTAINER_MKV_SUPPORTED' };
    }
    return { compatible: false, requiresRemux: true, reasonCode: 'CONTAINER_MKV_REMUX_REQUIRED' };
  }

  return { compatible: false, requiresRemux: true, reasonCode: 'CONTAINER_REMUX_REQUIRED' };
}

function evaluateVideoStream(
  video: VideoStreamMetadata | undefined,
  caps: BrowserCapabilityReport,
): {
  requiresVideoTranscode: boolean;
  reasonCodes: string[];
  warnings: string[];
  unsupportedFeatures: string[];
} {
  if (!video) {
    return {
      requiresVideoTranscode: false,
      reasonCodes: ['NO_VIDEO_STREAM'],
      warnings: ['No video stream detected in media container.'],
      unsupportedFeatures: [],
    };
  }

  const codec = video.codecName.toLowerCase();
  const profile = (video.profile ?? '').toLowerCase();
  const reasonCodes: string[] = [];
  const warnings: string[] = [];
  const unsupportedFeatures: string[] = [];

  if (codec === 'h264' || codec === 'avc1') {
    const isHighBitDepth = (video.bitDepth !== null && video.bitDepth > 8) || profile.includes('high 10');
    const isUnsupportedChroma =
      video.chromaSubsampling === '4:2:2' ||
      video.chromaSubsampling === '4:4:4' ||
      profile.includes('4:2:2') ||
      profile.includes('4:4:4');

    if (isHighBitDepth || isUnsupportedChroma) {
      reasonCodes.push('VIDEO_H264_UNSUPPORTED_PROFILE_OR_BITDEPTH');
      unsupportedFeatures.push(
        `H.264 ${video.profile ?? ''} (${video.pixelFormat ?? 'non-8bit-420'}) is unsupported in standard browsers`,
      );
      return { requiresVideoTranscode: true, reasonCodes, warnings, unsupportedFeatures };
    }

    if (video.level !== null && video.level > 52) {
      reasonCodes.push('VIDEO_H264_LEVEL_EXCEEDS_5_2');
      unsupportedFeatures.push(`H.264 level ${video.level} exceeds standard browser decoder limits`);
      return { requiresVideoTranscode: true, reasonCodes, warnings, unsupportedFeatures };
    }

    if (caps.videoCodecs.h264 === 'UNSUPPORTED') {
      reasonCodes.push('VIDEO_H264_UNSUPPORTED_BY_CLIENT');
      unsupportedFeatures.push('Client reported H.264 as unsupported');
      return { requiresVideoTranscode: true, reasonCodes, warnings, unsupportedFeatures };
    }

    if (caps.videoCodecs.h264 === 'UNKNOWN') {
      warnings.push('Client H.264 capability is UNKNOWN; assuming baseline/main/high 8-bit 4:2:0 passthrough.');
    }
    reasonCodes.push('VIDEO_H264_COMPATIBLE');
    return { requiresVideoTranscode: false, reasonCodes, warnings, unsupportedFeatures };
  }

  const codecCapabilityMap: Record<string, CapabilitySupportState | undefined> = {
    vp8: caps.videoCodecs.vp8,
    vp9: caps.videoCodecs.vp9,
    hevc: caps.videoCodecs.hevc,
    h265: caps.videoCodecs.hevc,
    av1: caps.videoCodecs.av1,
  };

  if (codec in codecCapabilityMap) {
    const capState = codecCapabilityMap[codec] ?? 'UNKNOWN';
    if (capState === 'UNSUPPORTED') {
      reasonCodes.push(`VIDEO_${codec.toUpperCase()}_UNSUPPORTED_BY_CLIENT`);
      unsupportedFeatures.push(`Client reported ${codec.toUpperCase()} as unsupported`);
      return { requiresVideoTranscode: true, reasonCodes, warnings, unsupportedFeatures };
    }
    if (capState === 'UNKNOWN') {
      // Do NOT transcode solely because capability is UNKNOWN; keep unknown separate.
      reasonCodes.push(`VIDEO_${codec.toUpperCase()}_CAPABILITY_UNKNOWN`);
      warnings.push(
        `Client support for ${codec.toUpperCase()} is UNKNOWN; avoiding speculative video transcoding.`,
      );
      return { requiresVideoTranscode: false, reasonCodes, warnings, unsupportedFeatures };
    }
    reasonCodes.push(`VIDEO_${codec.toUpperCase()}_COMPATIBLE`);
    return { requiresVideoTranscode: false, reasonCodes, warnings, unsupportedFeatures };
  }

  // Never transcode solely because a codec name looks unfamiliar
  reasonCodes.push('VIDEO_CODEC_UNFAMILIAR_PASSTHROUGH');
  warnings.push(
    `Video codec "${video.codecName}" is unfamiliar to the resolver; preserving passthrough rather than forcing transcode.`,
  );
  return { requiresVideoTranscode: false, reasonCodes, warnings, unsupportedFeatures };
}

function evaluateAudioStreams(
  audioStreams: AudioStreamMetadata[],
  caps: BrowserCapabilityReport,
): {
  requiresAudioTranscode: boolean;
  reasonCodes: string[];
  warnings: string[];
  unsupportedFeatures: string[];
  audioTrackPlan: AudioTrackPlanItem[];
} {
  const reasonCodes: string[] = [];
  const warnings: string[] = [];
  const unsupportedFeatures: string[] = [];
  const audioTrackPlan: AudioTrackPlanItem[] = [];
  let requiresAudioTranscode = false;

  const codecToCap = (codec: string): CapabilitySupportState => {
    switch (codec) {
      case 'aac':
        return caps.audioCodecs.aac;
      case 'mp3':
        return caps.audioCodecs.mp3;
      case 'opus':
        return caps.audioCodecs.opus;
      case 'vorbis':
        return caps.audioCodecs.vorbis;
      case 'flac':
        return caps.audioCodecs.flac;
      case 'ac3':
        return caps.audioCodecs.ac3;
      case 'eac3':
      case 'ec-3':
        return caps.audioCodecs.eac3;
      case 'dts':
      case 'dca':
        return caps.audioCodecs.dts;
      case 'truehd':
      case 'mlp':
        return caps.audioCodecs.truehd;
      default:
        return 'UNKNOWN';
    }
  };

  for (const stream of audioStreams) {
    const codec = stream.codecName.toLowerCase();
    const capState = codecToCap(codec);
    const isLegacyCinemaCodec =
      codec === 'dts' ||
      codec === 'dca' ||
      codec === 'truehd' ||
      codec === 'mlp' ||
      codec === 'eac3' ||
      codec === 'ec-3' ||
      codec === 'ac3';

    const needsTranscode =
      capState === 'UNSUPPORTED' ||
      (isLegacyCinemaCodec && capState !== 'SUPPORTED');

    if (needsTranscode) {
      requiresAudioTranscode = true;
      reasonCodes.push(`AUDIO_${codec.toUpperCase()}_REQUIRES_CONVERSION`);
      unsupportedFeatures.push(
        `Audio track #${stream.index} (${stream.codecName}${stream.language ? `/${stream.language}` : ''}) requires AAC conversion`,
      );
      audioTrackPlan.push({
        streamIndex: stream.index,
        codecName: stream.codecName,
        language: stream.language,
        title: stream.title,
        channels: stream.channels,
        channelLayout: stream.channelLayout,
        isDefault: stream.isDefault,
        action: 'PRESERVE_SOURCE_AND_ADD_AAC',
        preserveOriginalTrack: true,
      });
    } else {
      if (capState === 'UNKNOWN') {
        warnings.push(
          `Audio codec "${stream.codecName}" capability is UNKNOWN on track #${stream.index}; preserving track.`,
        );
      }
      audioTrackPlan.push({
        streamIndex: stream.index,
        codecName: stream.codecName,
        language: stream.language,
        title: stream.title,
        channels: stream.channels,
        channelLayout: stream.channelLayout,
        isDefault: stream.isDefault,
        action: 'PASSTHROUGH',
        preserveOriginalTrack: true,
      });
    }

    if ((stream.channels ?? 0) > 2 && caps.multichannelAudio === 'UNKNOWN') {
      warnings.push(
        `Track #${stream.index} has ${stream.channels} channels (${stream.channelLayout ?? 'multichannel'}); multichannel support is UNKNOWN, so downmix is not forced unconditionally.`,
      );
    }
  }

  if (audioStreams.length === 0) {
    reasonCodes.push('NO_AUDIO_STREAM');
  } else if (!requiresAudioTranscode) {
    reasonCodes.push('AUDIO_COMPATIBLE');
  }

  return {
    requiresAudioTranscode,
    reasonCodes,
    warnings,
    unsupportedFeatures,
    audioTrackPlan,
  };
}

function buildSubtitleTrackPlan(
  subtitleStreams: SubtitleStreamMetadata[],
): { subtitleTrackPlan: SubtitleTrackPlanItem[]; warnings: string[] } {
  const warnings: string[] = [];
  const subtitleTrackPlan: SubtitleTrackPlanItem[] = subtitleStreams.map((s) => {
    if (s.formatCategory === 'IMAGE') {
      warnings.push(
        `Subtitle track #${s.index} (${s.codecName}) is image-based and requires OCR or is unsupported for direct text conversion.`,
      );
      return {
        streamIndex: s.index,
        codecName: s.codecName,
        language: s.language,
        title: s.title,
        formatCategory: s.formatCategory,
        isDefault: s.isDefault,
        isForced: s.isForced,
        action: 'IMAGE_OCR_UNSUPPORTED',
      };
    }
    if (s.formatCategory === 'TEXT') {
      return {
        streamIndex: s.index,
        codecName: s.codecName,
        language: s.language,
        title: s.title,
        formatCategory: s.formatCategory,
        isDefault: s.isDefault,
        isForced: s.isForced,
        action: s.requiresConversion ? 'REQUIRES_TEXT_CONVERSION' : 'NATIVE_WEBVTT',
      };
    }
    return {
      streamIndex: s.index,
      codecName: s.codecName,
      language: s.language,
      title: s.title,
      formatCategory: s.formatCategory,
      isDefault: s.isDefault,
      isForced: s.isForced,
      action: 'UNKNOWN_PRESERVE',
    };
  });

  return { subtitleTrackPlan, warnings };
}

export class MediaCompatibilityResolver {
  public resolve(input: CompatibilityResolutionInput): CompatibilityDecision {
    const caps = normalizeBrowserCapabilityReport(input.capabilities);
    const { metadata } = input;

    const primaryVideo =
      metadata.videoStreams.find((v) => v.isDefault) ?? metadata.videoStreams[0];

    const containerEval = isNativeContainer(metadata.container.formatName, caps);
    const videoEval = evaluateVideoStream(primaryVideo, caps);
    const audioEval = evaluateAudioStreams(metadata.audioStreams, caps);
    const subtitleEval = buildSubtitleTrackPlan(metadata.subtitleStreams);

    const reasonCodes = [
      containerEval.reasonCode,
      ...videoEval.reasonCodes,
      ...audioEval.reasonCodes,
    ];
    const warnings = [
      ...videoEval.warnings,
      ...audioEval.warnings,
      ...subtitleEval.warnings,
    ];
    const unsupportedFeatures = [
      ...videoEval.unsupportedFeatures,
      ...audioEval.unsupportedFeatures,
    ];

    let tier: ProcessingTier;
    const operations: string[] = [];

    if (videoEval.requiresVideoTranscode) {
      tier = 'TIER_4_VIDEO_TRANSCODE';
      operations.push('VIDEO_TRANSCODE', 'PACKAGE_COMPATIBLE_CONTAINER');
      if (audioEval.requiresAudioTranscode) {
        operations.push('AUDIO_TRANSCODE_AAC');
      } else {
        operations.push('AUDIO_COPY');
      }
    } else if (audioEval.requiresAudioTranscode) {
      tier = 'TIER_3_AUDIO_TRANSCODE';
      operations.push('VIDEO_COPY', 'AUDIO_TRANSCODE_AAC_PRESERVE_TRACKS', 'REMUX_CONTAINER');
    } else if (containerEval.requiresRemux) {
      tier = 'TIER_2_REMUX';
      operations.push('VIDEO_COPY', 'AUDIO_COPY', 'REMUX_CONTAINER');
    } else {
      tier = 'TIER_1_NATIVE';
      operations.push('DIRECT_NATIVE_STREAM');
    }

    const existingCompleted = (input.existingRenditions ?? []).some(
      (r) => r.status === 'COMPLETED' && r.profile === tier,
    );
    const processingRequired = tier !== 'TIER_1_NATIVE' && !existingCompleted;
    if (existingCompleted) {
      reasonCodes.push('EXISTING_RENDITION_REUSED');
    }

    const explanationMap: Record<ProcessingTier, string> = {
      TIER_1_NATIVE: 'Original container, video, and audio streams are compatible for direct native playback.',
      TIER_2_REMUX: 'Video and audio streams are compatible, but the container requires lossless remuxing.',
      TIER_3_AUDIO_TRANSCODE: 'Video stream can be copied without re-encoding; incompatible audio track(s) require AAC conversion while preserving source tracks.',
      TIER_4_VIDEO_TRANSCODE: 'Video codec/profile/level is incompatible with target playback capabilities and requires video conversion.',
    };

    return {
      tier,
      processingRequired,
      reasonCodes: Array.from(new Set(reasonCodes)),
      explanation: explanationMap[tier],
      operations,
      warnings,
      unsupportedFeatures,
      audioTrackPlan: audioEval.audioTrackPlan,
      subtitleTrackPlan: subtitleEval.subtitleTrackPlan,
    };
  }
}
