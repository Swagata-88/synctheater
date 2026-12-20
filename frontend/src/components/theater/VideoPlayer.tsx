'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import { AlertCircle, Minimize2, RefreshCw, Volume2, VolumeX } from 'lucide-react';

import { PlaybackMode, BroadcastStatus } from '../../types';
import {
  buildDriveStreamUrl,
  buildMediaHlsUrl,
  fetchDrivePlaybackToken,
  fetchMediaJobInfo,
  getStoredToken,
  requestMediaRendition,
} from '../../lib/api';
import { classifyYouTubeBroadcast } from '../../lib/broadcastClassifier';
import {
  enterElementFullscreen,
  exitElementFullscreen,
  FullscreenMode,
  getNativeFullscreenElement,
  tryLockLandscape,
  tryUnlockOrientation,
} from '../../lib/fullscreen';

const LIVE_STALL_THRESHOLD_MS = 10000;
const LIVE_RECOVERY_COOLDOWN_MS = 15000;
const MAX_LIVE_AUTO_RECOVERY_ATTEMPTS = 2;
const LIVE_RECONNECT_TIMEOUT_MS = 12000;
const LIVE_CLASSIFICATION_SAMPLE_INTERVAL_MS = 2000;
const DRIVE_METADATA_TIMEOUT_MS = 15000;
const SYNC_SEEK_TIMEOUT_MS = 5000;
// 3.5s post-seek cooldown covers the ~4-5s seek->buffer->discontinuity oscillation cycle
// observed in browser diagnostics while remaining bounded so legitimate drift recovers promptly.
const SYNC_POST_SEEK_COOLDOWN_MS = 3500;
const RENDITION_POLL_INTERVAL_MS = 3000;
const RENDITION_POLL_TIMEOUT_MS = 10 * 60 * 1000;
const RENDITION_MAX_CONSECUTIVE_ERRORS = 5;

export type RenditionProcessingState =
  | 'idle'
  | 'requesting'
  | 'processing'
  | 'ready'
  | 'error'
  | 'cancelled'
  | 'timeout';

interface VideoPlayerProps {
  roomSlug?: string;
  provider: 'YOUTUBE' | 'DIRECT' | 'HLS' | 'GOOGLE_DRIVE' | 'UNSUPPORTED';
  playbackMode?: PlaybackMode;
  broadcastStatus?: BroadcastStatus;
  videoId: string;
  videoUrl: string;
  status: 'PLAYING' | 'PAUSED' | 'BUFFERING';
  currentPosition: number;
  playbackRate: number;
  lastServerTimestamp: number;
  sequenceNumber?: number;
  isOwnerOrMod: boolean;
  isEmergencyPaused?: boolean;
  fullscreenControllerRef?: React.MutableRefObject<{ toggle: () => void } | null>;
  onFullscreenChange?: (isFullscreen: boolean) => void;
  onPlayerReady?: () => void;
  onTimeUpdate?: (currentTime: number, duration: number) => void;
  onPlayAction?: () => void;
  onPauseAction?: () => void;
  onSeekAction?: (time: number) => void;
  onBroadcastClassification?: (classification: {
    videoId: string;
    mode: PlaybackMode;
    broadcastStatus: BroadcastStatus;
    sequenceNumber?: number;
  }) => void;
  onAutoplayBlocked?: () => void;
  onDriveSyncAvailabilityChange?: (isSyncActive: boolean) => void;
}

declare global {
  interface Window {
    YT: any;
    onYouTubeIframeAPIReady: () => void;
  }
}

export function VideoPlayer({
  roomSlug,
  provider,
  playbackMode = 'VOD',
  broadcastStatus = 'UNKNOWN_UNVERIFIED',
  videoId,
  videoUrl,
  status,
  currentPosition,
  playbackRate,
  lastServerTimestamp,
  sequenceNumber,
  isOwnerOrMod,
  isEmergencyPaused,
  fullscreenControllerRef,
  onFullscreenChange,
  onPlayerReady,
  onTimeUpdate,
  onPlayAction,
  onPauseAction,
  onSeekAction,
  onBroadcastClassification,
  onAutoplayBlocked,
  onDriveSyncAvailabilityChange,
}: VideoPlayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoElementRef = useRef<HTMLVideoElement>(null);
  const ytPlayerRef = useRef<any>(null);
  const hlsRef = useRef<Hls | null>(null);
  const playbackModeRef = useRef<PlaybackMode>(playbackMode);
  const broadcastStatusRef = useRef<BroadcastStatus>(broadcastStatus);
  const statusRef = useRef(status);
  const isEmergencyPausedRef = useRef(Boolean(isEmergencyPaused));
  const isOwnerOrModRef = useRef(isOwnerOrMod);
  const sequenceNumberRef = useRef(sequenceNumber);
  const onBroadcastClassificationRef = useRef(onBroadcastClassification);
  const onAutoplayBlockedRef = useRef(onAutoplayBlocked);
  const onFullscreenChangeRef = useRef(onFullscreenChange);
  const durationSamplesRef = useRef<number[]>([]);
  const lastReportedStatusRef = useRef<BroadcastStatus | null>(null);

  // Bounded LIVE stall recovery & manual reconnect refs
  const recoveryAttemptsRef = useRef(0);
  const isRecoveringRef = useRef(false);
  const lastRecoveryAttemptAtRef = useRef(0);
  const stallStartedAtRef = useRef<number | null>(null);
  const lastLoadedFractionRef = useRef(-1);
  const isReconnectingRef = useRef(false);
  const playerGenerationRef = useRef(0);
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectGenerationRef = useRef(0);
  const lastClassificationSampleAtRef = useRef(0);
  const evaluateClassificationRef = useRef<
    ((params: { playerState?: number; errorCode?: number; autoplayBlocked?: boolean }) => void) | null
  >(null);

  playbackModeRef.current = playbackMode;
  broadcastStatusRef.current = broadcastStatus;
  statusRef.current = status;
  isEmergencyPausedRef.current = Boolean(isEmergencyPaused);
  isOwnerOrModRef.current = isOwnerOrMod;
  sequenceNumberRef.current = sequenceNumber;
  onBroadcastClassificationRef.current = onBroadcastClassification;
  onAutoplayBlockedRef.current = onAutoplayBlocked;
  onFullscreenChangeRef.current = onFullscreenChange;

  const [isReady, setIsReady] = useState(false);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [driveMode, setDriveMode] = useState<'idle' | 'loading' | 'native' | 'fallback'>('idle');
  const [driveStreamUrl, setDriveStreamUrl] = useState<string | null>(null);
  const [driveError, setDriveError] = useState<string | null>(null);
  const [isDriveBuffering, setIsDriveBuffering] = useState(false);
  const [audioVolume, setAudioVolume] = useState(1);
  const [isAudioMuted, setIsAudioMuted] = useState(false);
  const [needsAudioUnlock, setNeedsAudioUnlock] = useState(false);
  const [audioCodecWarning, setAudioCodecWarning] = useState<string | null>(null);
  const [driveHlsUrl, setDriveHlsUrl] = useState<string | null>(null);
  const [hlsAudioTracks, setHlsAudioTracks] = useState<Array<{ id: number; name: string; lang?: string }>>([]);
  const [selectedAudioTrackId, setSelectedAudioTrackId] = useState<number>(0);
  const [renditionState, setRenditionState] = useState<RenditionProcessingState>('idle');
  const [renditionMessage, setRenditionMessage] = useState<string | null>(null);

  const renditionStateRef = useRef<RenditionProcessingState>('idle');
  renditionStateRef.current = renditionState;
  const renditionMediaIdRef = useRef<string | null>(null);
  const renditionPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const renditionAbortRef = useRef<AbortController | null>(null);
  const renditionGenRef = useRef(0);

  const audioVolumeRef = useRef(1);
  const isAudioMutedRef = useRef(false);
  const needsAudioUnlockRef = useRef(false);

  const driveRenewalPromiseRef = useRef<Promise<boolean> | null>(null);
  const driveRenewalTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const drivePendingResumeRef = useRef<{ position: number; shouldPlay: boolean } | null>(null);
  const driveErrorRecoveredRef = useRef(false);
  const driveGenerationRef = useRef(0);
  const syncSeekStateRef = useRef<{
    inProgress: boolean;
    provider: VideoPlayerProps['provider'] | null;
    target: number;
    startedAt: number;
    lastCompletedAt: number;
  } | null>(null);
  const isHtml5BufferingRef = useRef(false);
  const lastAppliedYtRateRef = useRef<number | null>(null);
  const lastAuthoritativeSeekRef = useRef<{
    sequenceNumber?: number;
    currentPosition: number;
  } | null>(null);
  const currentPositionRef = useRef(currentPosition);
  currentPositionRef.current = currentPosition;
  const playbackRateRef = useRef(playbackRate);
  playbackRateRef.current = playbackRate;
  const onDriveSyncAvailabilityChangeRef = useRef(onDriveSyncAvailabilityChange);
  onDriveSyncAvailabilityChangeRef.current = onDriveSyncAvailabilityChange;
  const [showManualReconnect, setShowManualReconnect] = useState(false);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [reconnectError, setReconnectError] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fullscreenMode, setFullscreenMode] = useState<FullscreenMode | null>(null);
  const isFullscreenRef = useRef(false);
  const fullscreenModeRef = useRef<FullscreenMode | null>(null);
  isFullscreenRef.current = isFullscreen;
  fullscreenModeRef.current = fullscreenMode;

  const updateFullscreenState = useCallback((active: boolean, mode: FullscreenMode | null) => {
    setIsFullscreen(active);
    setFullscreenMode(mode);
    onFullscreenChangeRef.current?.(active);
  }, []);

  const exitFullscreen = useCallback(async () => {
    const currentMode = fullscreenModeRef.current;
    tryUnlockOrientation();
    if (currentMode === 'native' || getNativeFullscreenElement()) {
      await exitElementFullscreen();
    }
    updateFullscreenState(false, null);
  }, [updateFullscreenState]);

  const enterFullscreen = useCallback(async () => {
    const container = containerRef.current;
    if (!container) return;

    const mode = await enterElementFullscreen(container, videoElementRef.current);
    if (mode === 'native') {
      updateFullscreenState(true, 'native');
      await tryLockLandscape();
    } else if (mode === 'webkit-video') {
      updateFullscreenState(true, 'webkit-video');
    } else {
      updateFullscreenState(true, 'fallback');
      await tryLockLandscape();
    }
  }, [updateFullscreenState]);

  const handleToggleFullscreen = useCallback(() => {
    if (isFullscreenRef.current) {
      void exitFullscreen();
    } else {
      void enterFullscreen();
    }
  }, [enterFullscreen, exitFullscreen]);

  useEffect(() => {
    if (!fullscreenControllerRef) return;
    fullscreenControllerRef.current = { toggle: handleToggleFullscreen };
    return () => {
      if (fullscreenControllerRef.current) {
        fullscreenControllerRef.current = null;
      }
    };
  }, [fullscreenControllerRef, handleToggleFullscreen]);

  const cleanupRenditionLifecycle = useCallback(() => {
    renditionGenRef.current += 1;
    if (renditionPollTimerRef.current) {
      clearTimeout(renditionPollTimerRef.current);
      renditionPollTimerRef.current = null;
    }
    if (renditionAbortRef.current) {
      renditionAbortRef.current.abort();
      renditionAbortRef.current = null;
    }
    renditionMediaIdRef.current = null;
  }, []);

  useEffect(() => {
    cleanupRenditionLifecycle();
    setRenditionState('idle');
    setRenditionMessage(null);
    setDriveHlsUrl(null);
    return () => {
      cleanupRenditionLifecycle();
    };
  }, [provider, roomSlug, videoId, videoUrl, cleanupRenditionLifecycle]);

  const scheduleRenditionPoll = useCallback(
    (mediaId: string, gen: number, startedAtMs: number, consecutiveErrors: number) => {
      if (gen !== renditionGenRef.current) return;
      renditionPollTimerRef.current = setTimeout(async () => {
        if (gen !== renditionGenRef.current) return;

        if (Date.now() - startedAtMs >= RENDITION_POLL_TIMEOUT_MS) {
          setRenditionState('timeout');
          setRenditionMessage(
            'Compatible audio processing is taking too long. Please retry or use Drive Preview.',
          );
          return;
        }

        const abortCtrl = new AbortController();
        renditionAbortRef.current = abortCtrl;

        try {
          const info = await fetchMediaJobInfo(mediaId, abortCtrl.signal);
          if (gen !== renditionGenRef.current || abortCtrl.signal.aborted) return;

          if (info.ready && info.masterPlaylistUrl) {
            setRenditionState('ready');
            setRenditionMessage('Loading compatible playback...');
            setAudioCodecWarning(null);
            setDriveHlsUrl(buildMediaHlsUrl(info.masterPlaylistUrl));
            return;
          }

          if (info.status === 'FAILED') {
            setRenditionState('error');
            setRenditionMessage(
              'Compatible audio processing failed. Please retry or use Drive Preview.',
            );
            return;
          }

          if (info.status === 'CANCELLED') {
            setRenditionState('cancelled');
            setRenditionMessage(
              'Compatible audio processing was cancelled. You can retry or use Drive Preview.',
            );
            return;
          }

          if (info.status === 'COMPLETED' && !info.ready) {
            setRenditionState('error');
            setRenditionMessage(
              'Compatible HLS rendition is unavailable for this video. You can retry or use Drive Preview.',
            );
            return;
          }

          scheduleRenditionPoll(mediaId, gen, startedAtMs, 0);
        } catch (err: any) {
          if (gen !== renditionGenRef.current || abortCtrl.signal.aborted) return;
          if (err?.name === 'AbortError') return;

          const msg = String(err?.message ?? '');
          if (
            /401|403|unauthenticated|forbidden|membership|consent|required/i.test(msg)
          ) {
            setRenditionState('error');
            setRenditionMessage(
              'Authorization is required to check compatible audio status.',
            );
            return;
          }

          const nextErrors = consecutiveErrors + 1;
          if (nextErrors >= RENDITION_MAX_CONSECUTIVE_ERRORS) {
            setRenditionState('error');
            setRenditionMessage(
              'Lost connection while checking compatible audio status. Please retry or use Drive Preview.',
            );
            return;
          }

          scheduleRenditionPoll(mediaId, gen, startedAtMs, nextErrors);
        }
      }, RENDITION_POLL_INTERVAL_MS);
    },
    [],
  );

  const handleRequestCompatibleHls = useCallback(async () => {
    if (!roomSlug) return;
    if (
      renditionStateRef.current === 'requesting' ||
      renditionStateRef.current === 'processing'
    ) {
      return;
    }

    cleanupRenditionLifecycle();
    const myGen = renditionGenRef.current;
    const abortCtrl = new AbortController();
    renditionAbortRef.current = abortCtrl;

    setRenditionState('requesting');
    setRenditionMessage('Requesting compatible audio...');

    try {
      const resp = await requestMediaRendition(roomSlug, abortCtrl.signal);
      if (myGen !== renditionGenRef.current || abortCtrl.signal.aborted) return;

      if (resp.ready && resp.masterPlaylistUrl) {
        setRenditionState('ready');
        setRenditionMessage('Loading compatible playback...');
        setAudioCodecWarning(null);
        setDriveHlsUrl(buildMediaHlsUrl(resp.masterPlaylistUrl));
        return;
      }

      if (resp.mediaId) {
        renditionMediaIdRef.current = resp.mediaId;
        setRenditionState('processing');
        setRenditionMessage('Preparing compatible audio...');
        scheduleRenditionPoll(resp.mediaId, myGen, Date.now(), 0);
        return;
      }

      setRenditionState('error');
      setRenditionMessage(
        'Unexpected response while requesting compatible audio. Please retry or use Drive Preview.',
      );
    } catch (err: any) {
      if (myGen !== renditionGenRef.current || abortCtrl.signal.aborted) return;
      if (err?.name === 'AbortError') return;
      setRenditionState('error');
      setRenditionMessage(
        'Failed to request compatible HLS audio rendition. Please retry or use Drive Preview.',
      );
    }
  }, [roomSlug, cleanupRenditionLifecycle, scheduleRenditionPoll]);

  // Listen to native fullscreenchange / fullscreenerror and iOS webkit video events
  useEffect(() => {
    const handleFullscreenChange = () => {
      const nativeEl = getNativeFullscreenElement();
      if (nativeEl && nativeEl === containerRef.current) {
        updateFullscreenState(true, 'native');
      } else if (!nativeEl && fullscreenModeRef.current === 'native') {
        tryUnlockOrientation();
        updateFullscreenState(false, null);
      }
    };

    const handleFullscreenError = () => {
      if (fullscreenModeRef.current === 'native') {
        updateFullscreenState(true, 'fallback');
      }
    };

    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    document.addEventListener('fullscreenerror', handleFullscreenError);
    document.addEventListener('webkitfullscreenerror', handleFullscreenError);

    const videoEl = videoElementRef.current;
    const handleWebkitBegin = () => updateFullscreenState(true, 'webkit-video');
    const handleWebkitEnd = () => {
      tryUnlockOrientation();
      updateFullscreenState(false, null);
    };
    videoEl?.addEventListener('webkitbeginfullscreen', handleWebkitBegin);
    videoEl?.addEventListener('webkitendfullscreen', handleWebkitEnd);

    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
      document.removeEventListener('fullscreenerror', handleFullscreenError);
      document.removeEventListener('webkitfullscreenerror', handleFullscreenError);
      videoEl?.removeEventListener('webkitbeginfullscreen', handleWebkitBegin);
      videoEl?.removeEventListener('webkitendfullscreen', handleWebkitEnd);
    };
  }, [provider, updateFullscreenState]);

  // Fallback CSS fullscreen: lock body scroll & support Escape key
  useEffect(() => {
    if (!isFullscreen || fullscreenMode !== 'fallback') return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        void exitFullscreen();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isFullscreen, fullscreenMode, exitFullscreen]);

  // Ensure orientation is unlocked if component unmounts while fullscreen
  useEffect(() => {
    return () => {
      if (isFullscreenRef.current) {
        tryUnlockOrientation();
      }
    };
  }, []);

  const clearReconnectTimer = () => {
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
  };

  // Reset per-video classification telemetry and recovery state on video change
  useEffect(() => {
    clearReconnectTimer();
    reconnectGenerationRef.current += 1;
    durationSamplesRef.current = [];
    lastReportedStatusRef.current = null;
    lastClassificationSampleAtRef.current = 0;
    recoveryAttemptsRef.current = 0;
    isRecoveringRef.current = false;
    lastRecoveryAttemptAtRef.current = 0;
    stallStartedAtRef.current = null;
    lastLoadedFractionRef.current = -1;
    isReconnectingRef.current = false;
    syncSeekStateRef.current = null;
    isHtml5BufferingRef.current = false;
    lastAppliedYtRateRef.current = null;
    lastAuthoritativeSeekRef.current = null;
    setIsReady(false);
    setShowManualReconnect(false);
    setIsReconnecting(false);
    setReconnectError(null);
    needsAudioUnlockRef.current = false;
    setNeedsAudioUnlock(false);
    setAudioCodecWarning(null);
  }, [provider, videoId]);

  const applyHtml5AudioPreferences = useCallback((video: HTMLVideoElement | null) => {
    if (!video) return;
    video.volume = audioVolumeRef.current;
    video.muted = needsAudioUnlockRef.current ? true : isAudioMutedRef.current;
  }, []);

  const attemptHtml5Play = useCallback(async (video: HTMLVideoElement | null) => {
    if (!video) return;
    applyHtml5AudioPreferences(video);
    try {
      await video.play();
    } catch (err: any) {
      if (err?.name === 'NotAllowedError' && !video.muted) {
        needsAudioUnlockRef.current = true;
        setNeedsAudioUnlock(true);
        video.muted = true;
        onAutoplayBlockedRef.current?.();
        try {
          await video.play();
        } catch {}
      }
    }
  }, [applyHtml5AudioPreferences]);

  const handleUnlockAudio = useCallback(() => {
    needsAudioUnlockRef.current = false;
    setNeedsAudioUnlock(false);
    isAudioMutedRef.current = false;
    setIsAudioMuted(false);
    if (audioVolumeRef.current <= 0) {
      audioVolumeRef.current = 1;
      setAudioVolume(1);
    }
    const video = videoElementRef.current;
    if (video) {
      video.muted = false;
      video.volume = audioVolumeRef.current;
      if (video.paused && statusRef.current === 'PLAYING' && !isEmergencyPausedRef.current) {
        void video.play().catch(() => {});
      }
    }
  }, []);

  const handleToggleMute = useCallback(() => {
    if (needsAudioUnlockRef.current) {
      handleUnlockAudio();
      return;
    }
    const nextMuted = !isAudioMutedRef.current;
    isAudioMutedRef.current = nextMuted;
    setIsAudioMuted(nextMuted);
    if (!nextMuted && audioVolumeRef.current <= 0) {
      audioVolumeRef.current = 1;
      setAudioVolume(1);
    }
    const video = videoElementRef.current;
    if (video) {
      video.muted = nextMuted;
      video.volume = audioVolumeRef.current;
    }
  }, [handleUnlockAudio]);

  const handleVolumeChange = useCallback((nextVolume: number) => {
    const clamped = Math.min(1, Math.max(0, nextVolume));
    audioVolumeRef.current = clamped;
    setAudioVolume(clamped);
    const shouldMute = clamped === 0;
    isAudioMutedRef.current = shouldMute;
    setIsAudioMuted(shouldMute);
    if (clamped > 0 && needsAudioUnlockRef.current) {
      needsAudioUnlockRef.current = false;
      setNeedsAudioUnlock(false);
    }
    const video = videoElementRef.current;
    if (video) {
      video.volume = clamped;
      video.muted = shouldMute;
    }
  }, []);

  // Calculate authoritative effective position
  const getAuthoritativePosition = () => {
    if (playbackMode === 'LIVE') return 0;
    if (status !== 'PLAYING') return currentPosition;
    const elapsed = (Date.now() - lastServerTimestamp) / 1000;
    return Math.max(0, currentPosition + elapsed * playbackRate);
  };
  const getAuthoritativePositionRef = useRef(getAuthoritativePosition);
  getAuthoritativePositionRef.current = getAuthoritativePosition;

  const beginSyncSeek = useCallback(
    (seekProvider: VideoPlayerProps['provider'], target: number, now = Date.now()) => {
      syncSeekStateRef.current = {
        inProgress: true,
        provider: seekProvider,
        target,
        startedAt: now,
        lastCompletedAt: syncSeekStateRef.current?.lastCompletedAt ?? 0,
      };
    },
    []
  );

  const completeSyncSeek = useCallback((expectedProvider?: VideoPlayerProps['provider']) => {
    const current = syncSeekStateRef.current;
    if (!current || !current.inProgress) return;
    if (expectedProvider && current.provider !== expectedProvider) return;
    syncSeekStateRef.current = {
      ...current,
      inProgress: false,
      lastCompletedAt: Date.now(),
    };
  }, []);

  const canInitiateSyncSeek = useCallback(
    (seekProvider: VideoPlayerProps['provider'], isBuffering: boolean, now = Date.now()) => {
      if (isBuffering) return false;
      const seekState = syncSeekStateRef.current;
      if (!seekState || seekState.provider !== seekProvider) return true;
      if (seekState.inProgress) return false;
      if (
        seekState.lastCompletedAt > 0 &&
        now - seekState.lastCompletedAt < SYNC_POST_SEEK_COOLDOWN_MS
      ) {
        return false;
      }
      return true;
    },
    []
  );

  const clearDriveRenewalTimer = useCallback(() => {
    if (driveRenewalTimerRef.current) {
      clearTimeout(driveRenewalTimerRef.current);
      driveRenewalTimerRef.current = null;
    }
  }, []);

  const renewDriveMediaToken = useCallback(
    async (reason: 'proactive' | 'error'): Promise<boolean> => {
      if (provider !== 'GOOGLE_DRIVE' || !roomSlug || !videoId || !getStoredToken()) {
        return false;
      }
      if (driveRenewalPromiseRef.current) {
        return driveRenewalPromiseRef.current;
      }

      const myDriveGen = driveGenerationRef.current;
      const promise = (async () => {
        try {
          const res = await fetchDrivePlaybackToken(roomSlug, videoId);
          if (myDriveGen !== driveGenerationRef.current || !res?.mediaToken) {
            return false;
          }

          const video = videoElementRef.current;
          const preservedPosition =
            video && Number.isFinite(video.currentTime) && video.currentTime > 0
              ? video.currentTime
              : getAuthoritativePositionRef.current();
          const shouldPlay = statusRef.current === 'PLAYING' && !isEmergencyPausedRef.current;

          drivePendingResumeRef.current = { position: preservedPosition, shouldPlay };
          if (reason === 'proactive') {
            driveErrorRecoveredRef.current = false;
          }
          setDriveStreamUrl(buildDriveStreamUrl(roomSlug, videoId, res.mediaToken));
          setDriveMode('native');

          clearDriveRenewalTimer();
          const renewDelayMs = Math.max((res.expiresInSeconds - 60) * 1000, 30_000);
          driveRenewalTimerRef.current = setTimeout(() => {
            void renewDriveMediaToken('proactive');
          }, renewDelayMs);

          return true;
        } catch {
          return false;
        }
      })().finally(() => {
        driveRenewalPromiseRef.current = null;
      });

      driveRenewalPromiseRef.current = promise;
      return promise;
    },
    [provider, roomSlug, videoId, clearDriveRenewalTimer]
  );

  // --- YOUTUBE IFRAME API INITIALIZATION ---
  useEffect(() => {
    if (provider !== 'YOUTUBE') return;

    let isSubscribed = true;
    let isTearingDown = false;
    const myGeneration = ++playerGenerationRef.current;

    const evaluateClassification = (params: {
      playerState?: number;
      errorCode?: number;
      autoplayBlocked?: boolean;
    }) => {
      if (!isSubscribed || myGeneration !== playerGenerationRef.current) return;

      const result = classifyYouTubeBroadcast({
        playerState: params.playerState,
        errorCode: params.errorCode,
        autoplayBlocked: params.autoplayBlocked,
        isApplicationStop: isTearingDown,
        urlPlaybackIntent: playbackModeRef.current,
        durationSamples: durationSamplesRef.current,
        currentStatus: lastReportedStatusRef.current || broadcastStatusRef.current,
      });

      if (
        result.isConfirmed &&
        isOwnerOrModRef.current &&
        result.broadcastStatus !== lastReportedStatusRef.current
      ) {
        lastReportedStatusRef.current = result.broadcastStatus;
        onBroadcastClassificationRef.current?.({
          videoId,
          mode: result.recommendedMode,
          broadcastStatus: result.broadcastStatus,
          sequenceNumber: sequenceNumberRef.current,
        });
      }
    };
    evaluateClassificationRef.current = evaluateClassification;

    const initYT = () => {
      if (!window.YT || !window.YT.Player || !isSubscribed || myGeneration !== playerGenerationRef.current) {
        return;
      }

      // Reset readiness and clear pending reconnect timers before replacing old player
      setIsReady(false);
      clearReconnectTimer();
      reconnectGenerationRef.current += 1;
      isReconnectingRef.current = false;
      setIsReconnecting(false);

      if (ytPlayerRef.current) {
        isTearingDown = true;
        try {
          ytPlayerRef.current.destroy();
        } catch (e) {}
        ytPlayerRef.current = null;
        isTearingDown = false;
      }

      ytPlayerRef.current = new window.YT.Player('synctheater-yt-iframe', {
        videoId,
        playerVars: {
          autoplay: statusRef.current === 'PLAYING' ? 1 : 0,
          controls: isOwnerOrMod ? 1 : 0,
          disablekb: isOwnerOrMod ? 0 : 1,
          fs: 1,
          modestbranding: 1,
          rel: 0,
          origin: typeof window !== 'undefined' ? window.location.origin : '',
        },
        events: {
          onReady: (event: any) => {
            if (!isSubscribed || myGeneration !== playerGenerationRef.current) return;
            setIsReady(true);
            onPlayerReady?.();

            if (playbackModeRef.current === 'LIVE') {
              // LIVE initialization: never seekTo(0) or seekTo(getDuration())
              if (statusRef.current === 'PLAYING') {
                event.target.playVideo();
              } else {
                event.target.pauseVideo();
              }
              return;
            }

            // VOD initialization
            const targetPos = getAuthoritativePosition();
            lastAuthoritativeSeekRef.current = {
              sequenceNumber: sequenceNumberRef.current,
              currentPosition: currentPositionRef.current,
            };
            event.target.seekTo(targetPos, true);
            if (typeof event?.target?.setPlaybackRate === 'function') {
              event.target.setPlaybackRate(playbackRateRef.current);
              lastAppliedYtRateRef.current = playbackRateRef.current;
            }
            if (statusRef.current === 'PLAYING') {
              event.target.playVideo();
            } else {
              event.target.pauseVideo();
            }
          },
          onStateChange: (event: any) => {
            if (!isSubscribed || isTearingDown || myGeneration !== playerGenerationRef.current) return;
            const playerState = event?.data;
            if (playerState === 1 || playerState === 2 || playerState === 0 || playerState === 5) {
              completeSyncSeek('YOUTUBE');
            }
            if (playerState === 1) {
              const d = event?.target?.getDuration?.();
              if (typeof d === 'number' && Number.isFinite(d)) {
                durationSamplesRef.current = [...durationSamplesRef.current.slice(-4), d];
                lastClassificationSampleAtRef.current = Date.now();
              }
              if (
                playbackModeRef.current === 'LIVE' &&
                statusRef.current === 'PLAYING' &&
                !isEmergencyPausedRef.current
              ) {
                clearReconnectTimer();
                reconnectGenerationRef.current += 1;
                recoveryAttemptsRef.current = 0;
                stallStartedAtRef.current = null;
                isRecoveringRef.current = false;
                isReconnectingRef.current = false;
                setIsReconnecting(false);
                setReconnectError(null);
                setShowManualReconnect(false);
              }
            }
            evaluateClassification({ playerState });
          },
          onError: (event: any) => {
            if (!isSubscribed || isTearingDown || myGeneration !== playerGenerationRef.current) return;
            completeSyncSeek('YOUTUBE');
            evaluateClassification({ errorCode: event?.data });
          },
          onAutoplayBlocked: () => {
            if (!isSubscribed || isTearingDown || myGeneration !== playerGenerationRef.current) return;
            onAutoplayBlockedRef.current?.();
            evaluateClassification({ autoplayBlocked: true });
          },
        },
      });
    };

    if (window.YT && window.YT.Player) {
      initYT();
    } else {
      if (!document.getElementById('yt-iframe-api-script')) {
        const tag = document.createElement('script');
        tag.id = 'yt-iframe-api-script';
        tag.src = 'https://www.youtube.com/iframe_api';
        const firstScriptTag = document.getElementsByTagName('script')[0];
        firstScriptTag?.parentNode?.insertBefore(tag, firstScriptTag);
      }
      window.onYouTubeIframeAPIReady = () => {
        if (isSubscribed && myGeneration === playerGenerationRef.current) initYT();
      };
    }

    return () => {
      isTearingDown = true;
      isSubscribed = false;
      playerGenerationRef.current += 1;
      evaluateClassificationRef.current = null;
      clearReconnectTimer();
      reconnectGenerationRef.current += 1;
      isReconnectingRef.current = false;
      setIsReady(false);
      if (ytPlayerRef.current) {
        try {
          ytPlayerRef.current.destroy();
        } catch (e) {}
        ytPlayerRef.current = null;
      }
    };
  }, [provider, videoId]);

  // Notify parent when synchronized native Google Drive streaming becomes active/inactive
  useEffect(() => {
    const syncActive =
      provider === 'GOOGLE_DRIVE' &&
      driveMode === 'native' &&
      (isReady || Boolean(drivePendingResumeRef.current));
    onDriveSyncAvailabilityChangeRef.current?.(syncActive);
  }, [provider, driveMode, isReady]);

  // --- GOOGLE DRIVE PLAYBACK TOKEN INITIALIZATION ---
  useEffect(() => {
    driveGenerationRef.current += 1;
    const myDriveGen = driveGenerationRef.current;
    clearDriveRenewalTimer();
    driveRenewalPromiseRef.current = null;
    drivePendingResumeRef.current = null;
    driveErrorRecoveredRef.current = false;

    if (provider !== 'GOOGLE_DRIVE') {
      setDriveMode('idle');
      setDriveStreamUrl(null);
      setDriveError(null);
      setIsDriveBuffering(false);
      return;
    }

    if (!roomSlug || !videoId || !getStoredToken()) {
      setDriveStreamUrl(null);
      setDriveError(null);
      setIsDriveBuffering(false);
      setDriveMode('fallback');
      return;
    }

    let isSubscribed = true;
    setDriveMode('loading');
    setDriveError(null);
    setDriveStreamUrl(null);
    setIsDriveBuffering(false);

    fetchDrivePlaybackToken(roomSlug, videoId)
      .then((res) => {
        if (!isSubscribed || myDriveGen !== driveGenerationRef.current) return;
        if (!res?.mediaToken) {
          throw new Error('Missing playback token from server.');
        }
        setDriveStreamUrl(buildDriveStreamUrl(roomSlug, videoId, res.mediaToken));
        setDriveMode('native');

        const renewDelayMs = Math.max((res.expiresInSeconds - 60) * 1000, 30_000);
        driveRenewalTimerRef.current = setTimeout(() => {
          void renewDriveMediaToken('proactive');
        }, renewDelayMs);
      })
      .catch((err: any) => {
        if (!isSubscribed || myDriveGen !== driveGenerationRef.current) return;
        setDriveStreamUrl(null);
        setDriveError(err?.message || 'Authenticated Google Drive stream unavailable.');
        setDriveMode('fallback');
      });

    return () => {
      isSubscribed = false;
      clearDriveRenewalTimer();
    };
  }, [provider, roomSlug, videoId, clearDriveRenewalTimer, renewDriveMediaToken]);

  // --- HLS / HTML5 / NATIVE DRIVE VIDEO INITIALIZATION ---
  useEffect(() => {
    const isDriveNative = provider === 'GOOGLE_DRIVE' && driveMode === 'native' && Boolean(driveStreamUrl);
    if (provider !== 'HLS' && provider !== 'DIRECT' && !isDriveNative) return;
    const video = videoElementRef.current;
    if (!video) return;

    let isSubscribed = true;
    setIsReady(false);
    setAudioCodecWarning(null);
    setHlsAudioTracks([]);
    applyHtml5AudioPreferences(video);

    const hlsSourceUrl =
      provider === 'HLS' && videoUrl.includes('.m3u8')
        ? videoUrl
        : isDriveNative && driveHlsUrl
          ? driveHlsUrl
          : null;

    if (hlsSourceUrl) {
      if (Hls.isSupported()) {
        if (hlsRef.current) {
          hlsRef.current.destroy();
        }
        const token = getStoredToken();
        const hls = new Hls({
          enableWorker: true,
          xhrSetup: (xhr, url) => {
            if (token && url.includes('/api/media/hls/')) {
              xhr.setRequestHeader('Authorization', `Bearer ${token}`);
            }
          },
        });
        hls.loadSource(hlsSourceUrl);
        hls.attachMedia(video);
        hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_evt, data) => {
          if (!isSubscribed) return;
          const tracks = (data?.audioTracks ?? []).map((t: any, idx: number) => ({
            id: typeof t.id === 'number' ? t.id : idx,
            name: t.name || (t.lang ? String(t.lang).toUpperCase() : `Track ${idx + 1}`),
            lang: t.lang ? String(t.lang) : undefined,
          }));
          setHlsAudioTracks(tracks);
          if (typeof hls.audioTrack === 'number' && hls.audioTrack >= 0) {
            setSelectedAudioTrackId(hls.audioTrack);
          }
        });
        hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_evt, data) => {
          if (!isSubscribed) return;
          if (typeof data?.id === 'number') {
            setSelectedAudioTrackId(data.id);
          }
        });
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (!isSubscribed) return;
          applyHtml5AudioPreferences(video);
          setIsReady(true);
          if (isDriveNative && driveHlsUrl) {
            setRenditionState('idle');
            setRenditionMessage(null);
            setAudioCodecWarning(null);
          }
          onPlayerReady?.();
          const target = getAuthoritativePosition();
          lastAuthoritativeSeekRef.current = {
            sequenceNumber: sequenceNumberRef.current,
            currentPosition: currentPositionRef.current,
          };
          video.currentTime = target;
          if (status === 'PLAYING') void attemptHtml5Play(video);
        });
        hls.on(Hls.Events.ERROR, (_evt, data) => {
          if (!isSubscribed || !data?.fatal) return;
          if (isDriveNative && driveHlsUrl) {
            setRenditionState('error');
            setRenditionMessage(
              'Compatible HLS playback encountered a media error. Please retry or use Drive Preview.',
            );
            setDriveHlsUrl(null);
          }
        });
        hlsRef.current = hls;
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = hlsSourceUrl;
        applyHtml5AudioPreferences(video);
        setIsReady(true);
      }
    } else if (provider === 'DIRECT') {
      video.src = videoUrl;
      video.onloadedmetadata = () => {
        if (!isSubscribed) return;
        applyHtml5AudioPreferences(video);
        setIsReady(true);
        onPlayerReady?.();
        const target = getAuthoritativePosition();
        lastAuthoritativeSeekRef.current = {
          sequenceNumber: sequenceNumberRef.current,
          currentPosition: currentPositionRef.current,
        };
        video.currentTime = target;
        if (status === 'PLAYING') void attemptHtml5Play(video);
      };
    } else if (isDriveNative && driveStreamUrl) {
      const myDriveGen = driveGenerationRef.current;
      let metadataTimeoutId: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        metadataTimeoutId = null;
        if (!isSubscribed || myDriveGen !== driveGenerationRef.current) return;
        drivePendingResumeRef.current = null;
        setIsReady(false);
        setIsDriveBuffering(false);
        setDriveError('Google Drive video stream timed out while loading metadata. Falling back to preview.');
        setDriveStreamUrl(null);
        setDriveMode('fallback');
      }, DRIVE_METADATA_TIMEOUT_MS);

      const clearMetadataTimeout = () => {
        if (metadataTimeoutId !== null) {
          clearTimeout(metadataTimeoutId);
          metadataTimeoutId = null;
        }
      };

      video.preload = 'metadata';
      video.src = driveStreamUrl;
      video.onloadedmetadata = () => {
        clearMetadataTimeout();
        if (!isSubscribed || myDriveGen !== driveGenerationRef.current) return;
        applyHtml5AudioPreferences(video);
        const pendingResume = drivePendingResumeRef.current;
        drivePendingResumeRef.current = null;
        setIsReady(true);
        setIsDriveBuffering(false);
        if (!pendingResume) {
          onPlayerReady?.();
        }
        const target = pendingResume ? pendingResume.position : getAuthoritativePositionRef.current();
        lastAuthoritativeSeekRef.current = {
          sequenceNumber: sequenceNumberRef.current,
          currentPosition: currentPositionRef.current,
        };
        video.currentTime = target;
        if (video.playbackRate !== playbackRateRef.current) {
          video.playbackRate = playbackRateRef.current;
        }
        const shouldPlay = pendingResume
          ? pendingResume.shouldPlay
          : statusRef.current === 'PLAYING' && !isEmergencyPausedRef.current;
        if (shouldPlay) void attemptHtml5Play(video);
      };
      video.onwaiting = () => {
        if (isSubscribed && myDriveGen === driveGenerationRef.current) {
          setIsDriveBuffering(true);
        }
      };
      video.onstalled = () => {
        if (isSubscribed && myDriveGen === driveGenerationRef.current) {
          setIsDriveBuffering(true);
        }
      };
      video.onplaying = () => {
        clearMetadataTimeout();
        if (isSubscribed && myDriveGen === driveGenerationRef.current) {
          setIsDriveBuffering(false);
        }
      };
      video.oncanplay = () => {
        clearMetadataTimeout();
        if (isSubscribed && myDriveGen === driveGenerationRef.current) {
          setIsDriveBuffering(false);
        }
      };
      video.onerror = () => {
        clearMetadataTimeout();
        if (!isSubscribed || myDriveGen !== driveGenerationRef.current) return;
        const errorCode = video.error?.code;
        const isTokenRecoverableError =
          errorCode === undefined ||
          (errorCode !== 1 && errorCode !== 3); // Skip token renewal for MEDIA_ERR_ABORTED (1) and MEDIA_ERR_DECODE (3)

        if (isTokenRecoverableError && !driveErrorRecoveredRef.current) {
          driveErrorRecoveredRef.current = true;
          setIsDriveBuffering(true);
          void renewDriveMediaToken('error').then((renewed) => {
            if (!isSubscribed || myDriveGen !== driveGenerationRef.current || renewed) return;
            drivePendingResumeRef.current = null;
            setIsReady(false);
            setIsDriveBuffering(false);
            setDriveError('Google Drive video playback failed. Falling back to preview.');
            setDriveStreamUrl(null);
            setDriveMode('fallback');
          });
          return;
        }
        drivePendingResumeRef.current = null;
        setIsReady(false);
        setIsDriveBuffering(false);
        setDriveError('Google Drive video playback failed. Falling back to preview.');
        setDriveStreamUrl(null);
        setDriveMode('fallback');
      };

      return () => {
        clearMetadataTimeout();
        isSubscribed = false;
        setIsReady(false);
        setIsDriveBuffering(false);
        video.onloadedmetadata = null;
        video.onwaiting = null;
        video.onstalled = null;
        video.onplaying = null;
        video.oncanplay = null;
        video.onerror = null;
        video.pause();
        video.removeAttribute('src');
        video.load();
      };
    }

    return () => {
      isSubscribed = false;
      setIsReady(false);
      setIsDriveBuffering(false);
      video.onloadedmetadata = null;
      video.onwaiting = null;
      video.onplaying = null;
      video.oncanplay = null;
      video.onerror = null;
      if (isDriveNative) {
        video.pause();
        video.removeAttribute('src');
        video.load();
      }
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [provider, videoUrl, driveMode, driveStreamUrl, driveHlsUrl]);

  // Production HTML5 / Google Drive seek-completion and buffering state tracking
  useEffect(() => {
    const isHtml5Provider =
      provider === 'DIRECT' ||
      provider === 'HLS' ||
      (provider === 'GOOGLE_DRIVE' && driveMode === 'native');
    const video = videoElementRef.current;
    if (!isHtml5Provider || !video) {
      isHtml5BufferingRef.current = false;
      syncSeekStateRef.current = null;
      return;
    }

    const onWaitingOrStalled = () => {
      isHtml5BufferingRef.current = true;
    };
    const onPlayingOrCanPlay = () => {
      isHtml5BufferingRef.current = false;
    };
    const onSeekedOrError = () => {
      isHtml5BufferingRef.current = false;
      completeSyncSeek(provider);
    };
    const onVolumeChange = () => {
      if (needsAudioUnlockRef.current) return;
      audioVolumeRef.current = video.volume;
      isAudioMutedRef.current = video.muted;
      setAudioVolume(video.volume);
      setIsAudioMuted(video.muted);
    };

    video.addEventListener('waiting', onWaitingOrStalled);
    video.addEventListener('stalled', onWaitingOrStalled);
    video.addEventListener('playing', onPlayingOrCanPlay);
    video.addEventListener('canplay', onPlayingOrCanPlay);
    video.addEventListener('seeked', onSeekedOrError);
    video.addEventListener('error', onSeekedOrError);
    video.addEventListener('volumechange', onVolumeChange);

    return () => {
      isHtml5BufferingRef.current = false;
      syncSeekStateRef.current = null;
      video.removeEventListener('waiting', onWaitingOrStalled);
      video.removeEventListener('stalled', onWaitingOrStalled);
      video.removeEventListener('playing', onPlayingOrCanPlay);
      video.removeEventListener('canplay', onPlayingOrCanPlay);
      video.removeEventListener('seeked', onSeekedOrError);
      video.removeEventListener('error', onSeekedOrError);
      video.removeEventListener('volumechange', onVolumeChange);
    };
  }, [provider, videoUrl, driveMode, driveStreamUrl, completeSyncSeek]);

  // --- DRIFT COMPENSATION (VOD), BOUNDED STALL RECOVERY (LIVE) & PERIODIC CLASSIFICATION SAMPLING ---
  useEffect(() => {
    const sampleDurationIfUnverified = (ytState: number) => {
      const currentClassified = lastReportedStatusRef.current || broadcastStatusRef.current;
      if (
        ytState === 1 &&
        status === 'PLAYING' &&
        !isEmergencyPaused &&
        currentClassified === 'UNKNOWN_UNVERIFIED'
      ) {
        const now = Date.now();
        if (now - lastClassificationSampleAtRef.current >= LIVE_CLASSIFICATION_SAMPLE_INTERVAL_MS) {
          const d = ytPlayerRef.current?.getDuration?.();
          if (typeof d === 'number' && Number.isFinite(d)) {
            durationSamplesRef.current = [...durationSamplesRef.current.slice(-4), d];
            lastClassificationSampleAtRef.current = now;
            evaluateClassificationRef.current?.({ playerState: 1 });
          }
        }
      }
    };

    const syncInterval = setInterval(() => {
      if (playbackMode === 'LIVE') {
        // VOD drift-correction loop is completely bypassed in LIVE mode (no seekTo)
        if (
          provider === 'YOUTUBE' &&
          ytPlayerRef.current &&
          isReady &&
          status === 'PLAYING' &&
          !isEmergencyPaused
        ) {
          try {
            const ytState = ytPlayerRef.current.getPlayerState?.();
            if (ytState === 1) {
              stallStartedAtRef.current = null;
              sampleDurationIfUnverified(ytState);
              return;
            }

            if (!showManualReconnect && (ytState === 3 || ytState === 2)) {
              const now = Date.now();
              const loadedFrac = ytPlayerRef.current.getVideoLoadedFraction?.() ?? 0;

              if (stallStartedAtRef.current === null) {
                stallStartedAtRef.current = now;
                lastLoadedFractionRef.current = loadedFrac;
              } else if (loadedFrac > lastLoadedFractionRef.current) {
                // Buffer is actively advancing: ordinary buffering, not stalled
                stallStartedAtRef.current = now;
                lastLoadedFractionRef.current = loadedFrac;
              } else if (now - stallStartedAtRef.current >= LIVE_STALL_THRESHOLD_MS) {
                const cooldownElapsed =
                  lastRecoveryAttemptAtRef.current === 0 ||
                  now - lastRecoveryAttemptAtRef.current >= LIVE_RECOVERY_COOLDOWN_MS;

                if (!isRecoveringRef.current && cooldownElapsed) {
                  if (recoveryAttemptsRef.current < MAX_LIVE_AUTO_RECOVERY_ATTEMPTS) {
                    isRecoveringRef.current = true;
                    recoveryAttemptsRef.current += 1;
                    lastRecoveryAttemptAtRef.current = now;
                    stallStartedAtRef.current = null;
                    try {
                      ytPlayerRef.current.playVideo();
                    } finally {
                      isRecoveringRef.current = false;
                    }
                  } else {
                    setShowManualReconnect(true);
                  }
                }
              }
            }
          } catch (e) {
            isRecoveringRef.current = false;
          }
        }
        return;
      }

      const authPos = getAuthoritativePosition();
      const now = Date.now();
      let pausedAuthChanged = false;
      if (status === 'PLAYING') {
        lastAuthoritativeSeekRef.current = { sequenceNumber, currentPosition };
      } else if (status === 'PAUSED') {
        const prevAuthSeek = lastAuthoritativeSeekRef.current;
        pausedAuthChanged =
          (sequenceNumber !== undefined && prevAuthSeek?.sequenceNumber !== sequenceNumber) ||
          prevAuthSeek === null ||
          Math.abs(prevAuthSeek.currentPosition - currentPosition) > 0.01;
        if (pausedAuthChanged) {
          lastAuthoritativeSeekRef.current = { sequenceNumber, currentPosition };
        }
      }

      // YouTube Sync
      if (provider === 'YOUTUBE' && ytPlayerRef.current && isReady) {
        try {
          const ytState = ytPlayerRef.current.getPlayerState?.();
          const localYtTime = ytPlayerRef.current.getCurrentTime?.() || 0;
          const delta = Math.abs(localYtTime - authPos);

          // Resolve in-progress YouTube seek if target reached or bounded timeout elapsed
          if (
            syncSeekStateRef.current?.inProgress &&
            syncSeekStateRef.current.provider === 'YOUTUBE'
          ) {
            const elapsedSeekMs = now - syncSeekStateRef.current.startedAt;
            if (
              (ytState === 1 && Math.abs(localYtTime - syncSeekStateRef.current.target) <= 2.5) ||
              elapsedSeekMs >= SYNC_SEEK_TIMEOUT_MS
            ) {
              completeSyncSeek('YOUTUBE');
            }
          }

          // Duration update
          const d = ytPlayerRef.current.getDuration?.() || 0;
          setDuration(d);
          setCurrentTime(localYtTime);
          onTimeUpdate?.(localYtTime, d);

          sampleDurationIfUnverified(ytState);

          // State synchronization
          if (status === 'PLAYING' && ytState !== 1) {
            ytPlayerRef.current.playVideo();
          } else if (status === 'PAUSED' && ytState === 1) {
            ytPlayerRef.current.pauseVideo();
          }

          // Playback rate synchronization (avoid redundant API calls)
          if (
            typeof ytPlayerRef.current.setPlaybackRate === 'function' &&
            lastAppliedYtRateRef.current !== playbackRate
          ) {
            ytPlayerRef.current.setPlaybackRate(playbackRate);
            lastAppliedYtRateRef.current = playbackRate;
          }

          // Hard seek only while PLAYING, not buffering, no seek in progress, and cooldown elapsed;
          // or apply a one-time explicit authoritative seek if sequenceNumber/currentPosition changed while PAUSED
          const isYtBufferingOrUnready = ytState === 3 || ytState === -1 || ytState === 5;
          const willHardSeek =
            (status === 'PLAYING' &&
              !isEmergencyPaused &&
              delta > 2.5 &&
              canInitiateSyncSeek('YOUTUBE', isYtBufferingOrUnready, now)) ||
            (pausedAuthChanged && !isEmergencyPaused && Math.abs(localYtTime - currentPosition) > 0.5);
          if (willHardSeek) {
            const targetPos = status === 'PAUSED' ? currentPosition : authPos;
            beginSyncSeek('YOUTUBE', targetPos, now);
            ytPlayerRef.current.seekTo(targetPos, true);
          }
        } catch (e) {}
      }

      // HTML5 / HLS / Native Google Drive Sync
      if (
        (provider === 'DIRECT' ||
          provider === 'HLS' ||
          (provider === 'GOOGLE_DRIVE' && driveMode === 'native')) &&
        videoElementRef.current &&
        isReady
      ) {
        const video = videoElementRef.current;
        const localTime = video.currentTime;
        const delta = Math.abs(localTime - authPos);

        // Bounded safety timeout if seeked event was missed
        if (
          syncSeekStateRef.current?.inProgress &&
          syncSeekStateRef.current.provider === provider &&
          !video.seeking &&
          now - syncSeekStateRef.current.startedAt >= SYNC_SEEK_TIMEOUT_MS
        ) {
          completeSyncSeek(provider);
        }

        setDuration(video.duration || 0);
        setCurrentTime(localTime);
        onTimeUpdate?.(localTime, video.duration || 0);

        if (status === 'PLAYING' && video.paused) {
          void attemptHtml5Play(video);
        } else if (status === 'PAUSED' && !video.paused) {
          video.pause();
        }

        // Detect silent playback caused by missing or browser-unsupported audio codecs (e.g. AC-3/DTS)
        if (
          !video.paused &&
          localTime >= 1.5 &&
          !isAudioMutedRef.current &&
          audioVolumeRef.current > 0 &&
          !needsAudioUnlockRef.current
        ) {
          const mediaAny = video as any;
          const noDecodedAudioBytes =
            typeof mediaAny.webkitAudioDecodedByteCount === 'number' &&
            mediaAny.webkitAudioDecodedByteCount === 0;
          const explicitlyNoMozAudio = mediaAny.mozHasAudio === false;
          const explicitlyNoAudioTracks =
            typeof mediaAny.audioTracks?.length === 'number' && mediaAny.audioTracks.length === 0;

          if (noDecodedAudioBytes || explicitlyNoMozAudio || explicitlyNoAudioTracks) {
            setAudioCodecWarning(
              'No decodable audio track detected in your browser (this video may use an unsupported audio codec such as AC-3/DTS or contain no audio).'
            );
          } else {
            setAudioCodecWarning((prev) => (prev ? null : prev));
          }
        }

        // Hard seek only while PLAYING, not seeking/buffering/under-buffered, and cooldown elapsed;
        // or apply a one-time explicit authoritative seek if sequenceNumber/currentPosition changed while PAUSED
        const isHtml5Buffering =
          video.seeking ||
          isHtml5BufferingRef.current ||
          isDriveBuffering ||
          (video.readyState > 0 && video.readyState < 3);
        const willHardSeek =
          (status === 'PLAYING' &&
            !isEmergencyPaused &&
            delta > 2.5 &&
            canInitiateSyncSeek(provider, isHtml5Buffering, now)) ||
          (pausedAuthChanged && !isEmergencyPaused && Math.abs(localTime - currentPosition) > 0.5);
        if (willHardSeek) {
          const targetPos = status === 'PAUSED' ? currentPosition : authPos;
          beginSyncSeek(provider, targetPos, now);
          video.currentTime = targetPos;
        }

        // Adjust rate if needed
        if (video.playbackRate !== playbackRate) {
          video.playbackRate = playbackRate;
        }
      }
    }, 1000);

    return () => clearInterval(syncInterval);
  }, [
    provider,
    driveMode,
    driveStreamUrl,
    isDriveBuffering,
    playbackMode,
    status,
    isEmergencyPaused,
    showManualReconnect,
    currentPosition,
    playbackRate,
    lastServerTimestamp,
    sequenceNumber,
    isReady,
    beginSyncSeek,
    completeSyncSeek,
    canInitiateSyncSeek,
    attemptHtml5Play,
  ]);

  // Immediate Pause/Play Trigger on Emergency Pause or State Transition
  useEffect(() => {
    if (!isReady) return;
    if (status === 'PAUSED' || isEmergencyPaused) {
      stallStartedAtRef.current = null;
      isRecoveringRef.current = false;
      clearReconnectTimer();
      reconnectGenerationRef.current += 1;
      isReconnectingRef.current = false;
      setIsReconnecting(false);
      if (provider === 'YOUTUBE' && ytPlayerRef.current) {
        try {
          ytPlayerRef.current.pauseVideo();
        } catch (e) {}
      } else if (
        (provider === 'DIRECT' ||
          provider === 'HLS' ||
          (provider === 'GOOGLE_DRIVE' && driveMode === 'native')) &&
        videoElementRef.current
      ) {
        videoElementRef.current.pause();
      }
    } else if (playbackMode === 'LIVE' && status === 'PLAYING' && provider === 'YOUTUBE' && ytPlayerRef.current) {
      try {
        ytPlayerRef.current.playVideo();
      } catch (e) {}
    }
  }, [status, isEmergencyPaused, playbackMode, provider, driveMode, isReady]);

  const handleManualReconnect = () => {
    if (
      playbackMode !== 'LIVE' ||
      provider !== 'YOUTUBE' ||
      status !== 'PLAYING' ||
      isEmergencyPaused ||
      isReconnectingRef.current ||
      !ytPlayerRef.current
    ) {
      return;
    }

    clearReconnectTimer();
    const myReconnectGen = ++reconnectGenerationRef.current;
    isReconnectingRef.current = true;
    setIsReconnecting(true);
    setReconnectError(null);

    reconnectTimeoutRef.current = setTimeout(() => {
      if (myReconnectGen !== reconnectGenerationRef.current) return;
      reconnectTimeoutRef.current = null;
      isReconnectingRef.current = false;
      setIsReconnecting(false);
      setReconnectError('Reconnect timed out. Please try again.');
    }, LIVE_RECONNECT_TIMEOUT_MS);

    try {
      ytPlayerRef.current.loadVideoById({ videoId });
    } catch (e) {
      clearReconnectTimer();
      reconnectGenerationRef.current += 1;
      isReconnectingRef.current = false;
      setIsReconnecting(false);
      setReconnectError('Unable to reconnect. Please try again.');
    }
  };

  const containerClassName =
    isFullscreen && fullscreenMode === 'fallback'
      ? 'fixed inset-0 z-[100] w-screen h-[100dvh] bg-[#000000] overflow-hidden flex items-center justify-center'
      : isFullscreen
      ? 'relative w-full h-full bg-[#000000] overflow-hidden flex items-center justify-center'
      : 'relative w-full aspect-video bg-[#000000] rounded-2xl overflow-hidden shadow-2xl flex items-center justify-center border border-[#353535]';

  return (
    <div
      ref={containerRef}
      data-testid="video-player-container"
      data-fullscreen={isFullscreen ? 'true' : 'false'}
      className={containerClassName}
    >
      {/* Floating Exit Fullscreen Control & Emergency Pause Status while in Fullscreen */}
      {isFullscreen && (
        <>
          {isEmergencyPaused && (
            <div
              data-testid="fullscreen-emergency-badge"
              className="absolute top-3 left-3 z-30 px-3 py-1.5 rounded-full bg-red-950/90 border border-red-500/70 text-red-100 text-xs font-bold uppercase tracking-wider shadow-lg pointer-events-none"
            >
              Emergency Paused
            </div>
          )}
          <button
            type="button"
            onClick={() => void exitFullscreen()}
            data-testid="exit-fullscreen-btn"
            aria-label="Exit fullscreen"
            title="Exit fullscreen"
            className="absolute top-3 right-3 z-30 p-2.5 rounded-xl bg-[#171717]/90 hover:bg-[#202020] text-[#F0D89F] border border-[#D6B56D]/50 shadow-xl backdrop-blur-md transition-colors cursor-pointer"
          >
            <Minimize2 className="w-4 h-4" />
          </button>
        </>
      )}

      {/* 1. YOUTUBE PLAYER CONTAINER */}
      {provider === 'YOUTUBE' && (
        <div className="relative w-full h-full">
          <div id="synctheater-yt-iframe" className="w-full h-full pointer-events-auto" />
          {playbackMode === 'LIVE' && showManualReconnect && status === 'PLAYING' && !isEmergencyPaused && (
            <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-[#090909]/85 backdrop-blur-sm p-6 text-center">
              <p className="text-sm font-semibold text-[#FFFFFF] mb-2">
                Live stream playback appears stalled.
              </p>
              {reconnectError && (
                <p className="text-xs text-[#F0D89F] mb-3" data-testid="reconnect-error">
                  {reconnectError}
                </p>
              )}
              <button
                type="button"
                onClick={handleManualReconnect}
                disabled={isReconnecting}
                data-testid="manual-reconnect-btn"
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-bold btn-gold-primary shadow-lg disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                <RefreshCw className={`w-4 h-4 ${isReconnecting ? 'animate-spin' : ''}`} />
                <span>{isReconnecting ? 'Reconnecting...' : 'Reconnect to Live Stream'}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* 2. DIRECT HTML5, HLS, OR NATIVE GOOGLE DRIVE PLAYER */}
      {(provider === 'DIRECT' ||
        provider === 'HLS' ||
        (provider === 'GOOGLE_DRIVE' && driveMode === 'native')) && (
        <div className="relative w-full h-full">
          <video
            ref={videoElementRef}
            data-testid={provider === 'GOOGLE_DRIVE' ? 'native-drive-video' : undefined}
            className="w-full h-full object-contain bg-[#000000]"
            preload={provider === 'GOOGLE_DRIVE' ? 'metadata' : undefined}
            playsInline
            controls={isOwnerOrMod}
          />
          {provider === 'GOOGLE_DRIVE' && isDriveBuffering && (
            <div
              data-testid="drive-stream-buffering"
              className="absolute top-3 left-3 z-20 px-3 py-1 rounded-full bg-[#171717]/90 border border-[#D6B56D]/40 text-[#F0D89F] text-xs font-semibold pointer-events-none"
            >
              Buffering Google Drive stream...
            </div>
          )}

          {needsAudioUnlock && (
            <button
              type="button"
              onClick={handleUnlockAudio}
              data-testid="unmute-autoplay-btn"
              className="absolute top-3 left-1/2 -translate-x-1/2 z-30 inline-flex items-center gap-2 px-4 py-2 rounded-full bg-[#171717]/95 hover:bg-[#242424] border border-[#D6B56D] text-[#F0D89F] text-xs font-bold shadow-xl backdrop-blur-md transition-colors cursor-pointer"
            >
              <VolumeX className="w-4 h-4 text-[#D6B56D]" />
              <span>Browser muted autoplay — Click to Enable Audio</span>
            </button>
          )}

          {renditionState !== 'idle' && renditionMessage && (
            <div
              role="status"
              data-testid="rendition-status-banner"
              className="absolute top-12 left-3 right-3 z-20 flex flex-wrap items-center justify-between gap-2 bg-[#171717]/95 backdrop-blur-md border border-[#D6B56D]/60 text-[#F0D89F] text-xs px-3.5 py-2 rounded-xl shadow-xl"
            >
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-[#D6B56D] shrink-0" />
                <span>{renditionMessage}</span>
              </div>
              {provider === 'GOOGLE_DRIVE' && (
                <div className="flex items-center gap-2 shrink-0">
                  {roomSlug &&
                    (renditionState === 'error' ||
                      renditionState === 'timeout' ||
                      renditionState === 'cancelled') && (
                      <button
                        type="button"
                        data-testid="retry-drive-hls-rendition-btn"
                        onClick={() => void handleRequestCompatibleHls()}
                        className="px-2.5 py-1 rounded-lg bg-[#D6B56D]/20 hover:bg-[#D6B56D]/30 border border-[#D6B56D]/60 text-[#F0D89F] font-semibold cursor-pointer"
                      >
                        Retry Compatible HLS
                      </button>
                    )}
                  <button
                    type="button"
                    data-testid="switch-drive-preview-audio-btn"
                    onClick={() => {
                      cleanupRenditionLifecycle();
                      setIsReady(false);
                      setRenditionState('idle');
                      setRenditionMessage(null);
                      setAudioCodecWarning(null);
                      setDriveHlsUrl(null);
                      setDriveStreamUrl(null);
                      setDriveMode('fallback');
                    }}
                    className="px-2.5 py-1 rounded-lg bg-[#202020] hover:bg-[#2b2b2b] border border-[#D6B56D]/50 text-[#F0D89F] font-semibold cursor-pointer"
                  >
                    Use Drive Preview (Transcoded Audio)
                  </button>
                </div>
              )}
            </div>
          )}

          {renditionState === 'idle' && audioCodecWarning && (
            <div
              role="status"
              data-testid="audio-codec-warning"
              className="absolute top-12 left-3 right-3 z-20 flex flex-wrap items-center justify-between gap-2 bg-[#171717]/95 backdrop-blur-md border border-amber-500/50 text-amber-100 text-xs px-3.5 py-2 rounded-xl shadow-xl"
            >
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
                <span>{audioCodecWarning}</span>
              </div>
              {provider === 'GOOGLE_DRIVE' && (
                <div className="flex items-center gap-2 shrink-0">
                  {roomSlug && (
                    <button
                      type="button"
                      data-testid="switch-drive-hls-rendition-btn"
                      onClick={() => void handleRequestCompatibleHls()}
                      className="px-2.5 py-1 rounded-lg bg-[#D6B56D]/20 hover:bg-[#D6B56D]/30 border border-[#D6B56D]/60 text-[#F0D89F] font-semibold cursor-pointer"
                    >
                      Use Compatible HLS Audio
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="switch-drive-preview-audio-btn"
                    onClick={() => {
                      cleanupRenditionLifecycle();
                      setIsReady(false);
                      setRenditionState('idle');
                      setRenditionMessage(null);
                      setAudioCodecWarning(null);
                      setDriveHlsUrl(null);
                      setDriveStreamUrl(null);
                      setDriveMode('fallback');
                    }}
                    className="px-2.5 py-1 rounded-lg bg-[#202020] hover:bg-[#2b2b2b] border border-[#D6B56D]/50 text-[#F0D89F] font-semibold cursor-pointer"
                  >
                    Use Drive Preview (Transcoded Audio)
                  </button>
                </div>
              )}
            </div>
          )}

          <div
            data-testid="html5-audio-controls"
            className="absolute bottom-3 right-3 z-20 flex items-center gap-2 px-2.5 py-1.5 rounded-xl bg-[#111111]/85 border border-[#353535] backdrop-blur-md"
          >
            {hlsAudioTracks.length > 1 && (
              <select
                data-testid="hls-audio-track-select"
                aria-label="Audio track language"
                value={selectedAudioTrackId}
                onChange={(e) => {
                  const nextTrackId = Number(e.target.value);
                  setSelectedAudioTrackId(nextTrackId);
                  if (hlsRef.current) {
                    hlsRef.current.audioTrack = nextTrackId;
                  }
                }}
                className="bg-[#1b1b1b] text-[#F0D89F] text-xs rounded-md px-1.5 py-0.5 border border-[#353535] cursor-pointer"
              >
                {hlsAudioTracks.map((track) => (
                  <option key={track.id} value={track.id}>
                    {track.name}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              onClick={handleToggleMute}
              data-testid="video-mute-toggle"
              aria-label={isAudioMuted || needsAudioUnlock || audioVolume === 0 ? 'Unmute video' : 'Mute video'}
              title={isAudioMuted || needsAudioUnlock || audioVolume === 0 ? 'Unmute' : 'Mute'}
              className="text-[#D6B56D] hover:text-[#F0D89F] transition-colors cursor-pointer"
            >
              {isAudioMuted || needsAudioUnlock || audioVolume === 0 ? (
                <VolumeX className="w-4 h-4" />
              ) : (
                <Volume2 className="w-4 h-4" />
              )}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={isAudioMuted || needsAudioUnlock ? 0 : audioVolume}
              onChange={(e) => handleVolumeChange(Number(e.target.value))}
              data-testid="video-volume-slider"
              aria-label="Video volume"
              className="w-20 h-1.5 bg-[#202020] rounded-lg appearance-none cursor-pointer accent-[#D6B56D]"
            />
          </div>
        </div>
      )}

      {/* 3. GOOGLE DRIVE LOADING / PREVIEW FALLBACK */}
      {provider === 'GOOGLE_DRIVE' && driveMode === 'loading' && (
        <div
          data-testid="drive-stream-loading"
          className="flex flex-col items-center justify-center gap-3 p-8 text-center"
        >
          <span className="w-7 h-7 border-2 border-[#D6B56D] border-t-transparent rounded-full animate-spin" />
          <p className="text-xs text-[#B9B9B9]">Initializing authenticated Google Drive stream...</p>
        </div>
      )}

      {provider === 'GOOGLE_DRIVE' && (driveMode === 'fallback' || driveMode === 'idle') && (
        <div className="relative w-full h-full">
          <div
            className={`absolute top-3 left-3 ${
              isFullscreen ? 'right-16' : 'right-3'
            } z-20 flex items-center gap-2.5 bg-[#171717]/90 backdrop-blur-md border border-[#D6B56D]/40 text-[#F0D89F] text-xs px-3.5 py-2 rounded-xl shadow-xl pointer-events-auto`}
          >
            <AlertCircle className="w-4 h-4 text-[#D6B56D] shrink-0" />
            <p className="leading-tight">
              <strong>Google Drive Preview:</strong> Automatic playback synchronization and seek control cannot be guaranteed due to third-party iframe sandboxing policies.
              {driveError && (
                <span className="block text-[11px] text-red-300 mt-1" data-testid="drive-stream-error">
                  {driveError}
                </span>
              )}
            </p>
          </div>
          <iframe
            src={`https://drive.google.com/file/d/${videoId}/preview`}
            className="w-full h-full border-0"
            allow="autoplay; encrypted-media"
            allowFullScreen
          />
        </div>
      )}

      {/* 4. UNSUPPORTED SOURCE FALLBACK */}
      {provider === 'UNSUPPORTED' && (
        <div className="p-8 text-center max-w-md">
          <div className="w-16 h-16 rounded-2xl bg-[#202020] border border-[#D6B56D]/40 text-[#D6B56D] mx-auto flex items-center justify-center mb-4 text-2xl font-bold">
            !
          </div>
          <h3 className="text-lg font-bold text-[#FFFFFF] mb-2">Unsupported Video Source</h3>
          <p className="text-xs text-[#B9B9B9] mb-6 leading-relaxed">
            SYNCTHEATER supports YouTube videos & Shorts, Google Drive share links, direct MP4/WebM files, and HLS .m3u8 streams.
          </p>
        </div>
      )}
    </div>
  );
}
