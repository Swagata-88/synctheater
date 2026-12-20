export interface ContainerMetadata {
  formatName: string;
  formatLongName: string | null;
  durationSec: number | null;
  sizeBytes: number | null;
  bitRate: number | null;
  startTimeSec: number | null;
  tags: Record<string, string>;
}

export interface VideoStreamMetadata {
  index: number;
  codecName: string;
  codecLongName: string | null;
  profile: string | null;
  level: number | null;
  width: number | null;
  height: number | null;
  pixelFormat: string | null;
  bitDepth: number | null;
  chromaSubsampling: string | null;
  frameRate: string | null;
  avgFrameRate: string | null;
  bitRate: number | null;
  colorSpace: string | null;
  colorPrimaries: string | null;
  colorTransfer: string | null;
  codecTag: string | null;
  isDefault: boolean;
  tags: Record<string, string>;
}

export interface AudioStreamMetadata {
  index: number;
  codecName: string;
  codecLongName: string | null;
  profile: string | null;
  language: string | null;
  title: string | null;
  channels: number | null;
  channelLayout: string | null;
  sampleRate: number | null;
  bitRate: number | null;
  isDefault: boolean;
  isForced: boolean;
  codecSpecificMetadata: Record<string, unknown>;
  tags: Record<string, string>;
}

export type SubtitleFormatCategory = 'TEXT' | 'IMAGE' | 'UNKNOWN';

export interface SubtitleStreamMetadata {
  index: number;
  codecName: string;
  codecType: string;
  formatCategory: SubtitleFormatCategory;
  language: string | null;
  title: string | null;
  isDefault: boolean;
  isForced: boolean;
  isHearingImpaired: boolean;
  requiresConversion: boolean;
  requiresOcrOrUnsupported: boolean;
  tags: Record<string, string>;
}

export interface AudioTrackSummary {
  totalTracks: number;
  languages: string[];
  defaultStreamIndex: number | null;
  hasMultichannel: boolean;
  incompatibleCodecs: string[];
}

export interface SubtitleTrackSummary {
  totalTracks: number;
  languages: string[];
  textTrackCount: number;
  imageTrackCount: number;
  hasForcedTrack: boolean;
}

export type ProbeStrategy = 'BOUNDED_INITIAL' | 'EXPANDED_SECOND_STAGE' | 'SYNTHETIC';

export interface ProbedMediaMetadata {
  container: ContainerMetadata;
  videoStreams: VideoStreamMetadata[];
  audioStreams: AudioStreamMetadata[];
  subtitleStreams: SubtitleStreamMetadata[];
  audioTrackSummary: AudioTrackSummary;
  subtitleTrackSummary: SubtitleTrackSummary;
  probeStrategy: ProbeStrategy;
  probedAt: string;
  rawStreamCount: number;
}
