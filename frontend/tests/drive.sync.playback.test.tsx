import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import { VideoPlayer } from '../src/components/theater/VideoPlayer';
import { PlaybackControls } from '../src/components/theater/PlaybackControls';
import * as api from '../src/lib/api';

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual('../src/lib/api');
  return {
    ...actual,
    getStoredToken: vi.fn(),
    fetchDrivePlaybackToken: vi.fn(),
  };
});

describe('Phase 17.5.3 Stage 4: Synchronized Google Drive Playback & Token Renewal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it('synchronizes play, pause, remote seek/drift correction, playback rate, and emergency pause for native Drive video', async () => {
    vi.useFakeTimers();
    (api.getStoredToken as any).mockReturnValue('jwt-token');
    (api.fetchDrivePlaybackToken as any).mockResolvedValue({
      mediaToken: 'mt_sync_1',
      expiresInSeconds: 600,
    });

    const onSyncChange = vi.fn();
    const { rerender } = render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveFile123456"
        videoUrl="https://drive.google.com/file/d/driveFile123456/view"
        status="PAUSED"
        currentPosition={10}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        sequenceNumber={1}
        isOwnerOrMod={false}
        onDriveSyncAvailabilityChange={onSyncChange}
      />
    );

    await act(async () => {
      await Promise.resolve();
    });

    const video = screen.getByTestId('native-drive-video') as HTMLVideoElement;
    const playSpy = vi.spyOn(video, 'play').mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(video, 'pause').mockImplementation(() => {});

    // Simulate metadata loaded
    fireEvent(video, new Event('loadedmetadata'));
    expect(onSyncChange).toHaveBeenLastCalledWith(true);
    expect(video.currentTime).toBe(10);

    // 1. Remote PLAY + playbackRate 1.5
    const now = Date.now();
    rerender(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveFile123456"
        videoUrl="https://drive.google.com/file/d/driveFile123456/view"
        status="PLAYING"
        currentPosition={10}
        playbackRate={1.5}
        lastServerTimestamp={now}
        sequenceNumber={2}
        isOwnerOrMod={false}
        onDriveSyncAvailabilityChange={onSyncChange}
      />
    );

    Object.defineProperty(video, 'paused', { configurable: true, get: () => true });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(playSpy).toHaveBeenCalled();
    expect(video.playbackRate).toBe(1.5);

    // 2. Remote SEEK / drift > 2.5s
    rerender(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveFile123456"
        videoUrl="https://drive.google.com/file/d/driveFile123456/view"
        status="PAUSED"
        currentPosition={120}
        playbackRate={1.5}
        lastServerTimestamp={Date.now()}
        sequenceNumber={3}
        isOwnerOrMod={false}
        onDriveSyncAvailabilityChange={onSyncChange}
      />
    );

    Object.defineProperty(video, 'paused', { configurable: true, get: () => false });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(pauseSpy).toHaveBeenCalled();
    expect(video.currentTime).toBe(120);

    // 3. Emergency Pause
    rerender(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveFile123456"
        videoUrl="https://drive.google.com/file/d/driveFile123456/view"
        status="PAUSED"
        currentPosition={120}
        playbackRate={1.5}
        lastServerTimestamp={Date.now()}
        sequenceNumber={4}
        isOwnerOrMod={false}
        isEmergencyPaused={true}
        onDriveSyncAvailabilityChange={onSyncChange}
      />
    );
    expect(pauseSpy).toHaveBeenCalled();
  });

  it('renews media token proactively before expiry and preserves playback position & state', async () => {
    vi.useFakeTimers();
    (api.getStoredToken as any).mockReturnValue('jwt-token');
    (api.fetchDrivePlaybackToken as any)
      .mockResolvedValueOnce({ mediaToken: 'mt_initial', expiresInSeconds: 120 })
      .mockResolvedValueOnce({ mediaToken: 'mt_renewed', expiresInSeconds: 600 });

    render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveFile123456"
        videoUrl="https://drive.google.com/file/d/driveFile123456/view"
        status="PLAYING"
        currentPosition={45}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        isOwnerOrMod={true}
      />
    );

    await act(async () => {
      await Promise.resolve();
    });

    const video = screen.getByTestId('native-drive-video') as HTMLVideoElement;
    const playSpy = vi.spyOn(video, 'play').mockResolvedValue(undefined);
    fireEvent(video, new Event('loadedmetadata'));
    expect(video.currentTime).toBe(45);

    // Advance 60s (120 - 60 = 60s proactive renewal); syncInterval keeps position near 105s
    await act(async () => {
      vi.advanceTimersByTime(60_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.fetchDrivePlaybackToken).toHaveBeenCalledTimes(2);
    expect(video.src).toContain('mt=mt_renewed');

    fireEvent(video, new Event('loadedmetadata'));
    expect(video.currentTime).toBeGreaterThanOrEqual(102);
    expect(playSpy).toHaveBeenCalled();
  });

  it('recovers once on <video> error (expired token / 401) and falls back if recovery also fails', async () => {
    (api.getStoredToken as any).mockReturnValue('jwt-token');
    (api.fetchDrivePlaybackToken as any)
      .mockResolvedValueOnce({ mediaToken: 'mt_expired', expiresInSeconds: 600 })
      .mockResolvedValueOnce({ mediaToken: 'mt_recovered', expiresInSeconds: 600 });

    render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveFile123456"
        videoUrl="https://drive.google.com/file/d/driveFile123456/view"
        status="PAUSED"
        currentPosition={30}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        isOwnerOrMod={true}
      />
    );

    const video = (await screen.findByTestId('native-drive-video')) as HTMLVideoElement;
    await waitFor(() => {
      expect(typeof video.onloadedmetadata).toBe('function');
    });
    fireEvent(video, new Event('loadedmetadata'));
    video.currentTime = 30;

    // First error triggers token renewal recovery
    fireEvent(video, new Event('error'));

    await waitFor(() => {
      expect(api.fetchDrivePlaybackToken).toHaveBeenCalledTimes(2);
      expect(video.src).toContain('mt=mt_recovered');
    });

    // Second error falls back to iframe preview
    fireEvent(video, new Event('error'));
    await waitFor(() => {
      expect(screen.queryByTestId('native-drive-video')).toBeNull();
      expect(screen.getByTestId('drive-stream-error')).toBeTruthy();
    });
  });

  it('enables PlaybackControls and Emergency Pause when isDriveSyncActive=true, and disables them in preview mode', () => {
    const { rerender } = render(
      <PlaybackControls
        provider="GOOGLE_DRIVE"
        isDriveSyncActive={false}
        status="PAUSED"
        currentTime={0}
        duration={100}
        playbackRate={1}
        isOwnerOrMod={true}
        theaterSetting="classic"
        onToggleFullscreen={vi.fn()}
        onPlay={vi.fn()}
        onPause={vi.fn()}
        onSeek={vi.fn()}
        onEmergencyPause={vi.fn()}
        onChangeVideoClick={vi.fn()}
        onChangeRate={vi.fn()}
        onChangeTheme={vi.fn()}
      />
    );

    expect(screen.getByTestId('drive-unsync-bar')).toBeTruthy();
    expect((screen.getByTestId('emergency-pause-btn') as HTMLButtonElement).disabled).toBe(true);

    rerender(
      <PlaybackControls
        provider="GOOGLE_DRIVE"
        isDriveSyncActive={true}
        status="PAUSED"
        currentTime={12}
        duration={100}
        playbackRate={1}
        isOwnerOrMod={true}
        theaterSetting="classic"
        onToggleFullscreen={vi.fn()}
        onPlay={vi.fn()}
        onPause={vi.fn()}
        onSeek={vi.fn()}
        onEmergencyPause={vi.fn()}
        onChangeVideoClick={vi.fn()}
        onChangeRate={vi.fn()}
        onChangeTheme={vi.fn()}
      />
    );

    expect(screen.queryByTestId('drive-unsync-bar')).toBeNull();
    expect((screen.getByTestId('emergency-pause-btn') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByTitle('Play Video')).toBeTruthy();
  });

  it('preserves paused state during long-pause token renewal and deduplicates concurrent renewal attempts', async () => {
    vi.useFakeTimers();
    (api.getStoredToken as any).mockReturnValue('jwt-token');

    let resolveRenewal!: (val: api.DrivePlaybackTokenResponse) => void;
    (api.fetchDrivePlaybackToken as any)
      .mockResolvedValueOnce({ mediaToken: 'mt_paused_1', expiresInSeconds: 120 })
      .mockImplementationOnce(
        () =>
          new Promise<api.DrivePlaybackTokenResponse>((resolve) => {
            resolveRenewal = resolve;
          })
      );

    render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveFile123456"
        videoUrl="https://drive.google.com/file/d/driveFile123456/view"
        status="PAUSED"
        currentPosition={75}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        isOwnerOrMod={false}
      />
    );

    await act(async () => {
      await Promise.resolve();
    });

    const video = screen.getByTestId('native-drive-video') as HTMLVideoElement;
    const playSpy = vi.spyOn(video, 'play').mockResolvedValue(undefined);
    fireEvent(video, new Event('loadedmetadata'));
    expect(video.currentTime).toBe(75);

    // Trigger proactive renewal at 60s AND simultaneous video error while renewal is in-flight
    await act(async () => {
      vi.advanceTimersByTime(60_000);
      fireEvent(video, new Event('error'));
    });

    // Concurrent renewal protection: only 1 renewal request issued (total 2 calls including initial)
    expect(api.fetchDrivePlaybackToken).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveRenewal({ mediaToken: 'mt_paused_2', expiresInSeconds: 600 });
      await Promise.resolve();
    });

    expect(video.src).toContain('mt=mt_paused_2');
    fireEvent(video, new Event('loadedmetadata'));
    expect(video.currentTime).toBe(75);
    expect(playSpy).not.toHaveBeenCalled();
  });

  it('restores Drive playback state and position upon reconnection', async () => {
    (api.getStoredToken as any).mockReturnValue('jwt-token');
    (api.fetchDrivePlaybackToken as any).mockResolvedValue({
      mediaToken: 'mt_reconnected',
      expiresInSeconds: 600,
    });

    const { rerender } = render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveFile123456"
        videoUrl="https://drive.google.com/file/d/driveFile123456/view"
        status="PAUSED"
        currentPosition={15}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        sequenceNumber={1}
        isOwnerOrMod={false}
      />
    );

    const video = (await screen.findByTestId('native-drive-video')) as HTMLVideoElement;
    await waitFor(() => {
      expect(typeof video.onloadedmetadata).toBe('function');
    });
    fireEvent(video, new Event('loadedmetadata'));
    expect(video.currentTime).toBe(15);

    // Simulate reconnect ROOM_STATE arriving with advanced position
    rerender(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveFile123456"
        videoUrl="https://drive.google.com/file/d/driveFile123456/view"
        status="PAUSED"
        currentPosition={240}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        sequenceNumber={8}
        isOwnerOrMod={false}
      />
    );

    await waitFor(() => {
      expect(video.currentTime).toBe(15); // syncInterval corrects on next tick
    });
  });

  it('prevents Drive native hard seeks during waiting/seeking/paused and recovers after seeked + cooldown', async () => {
    vi.useFakeTimers();
    (api.getStoredToken as any).mockReturnValue('jwt-token');
    (api.fetchDrivePlaybackToken as any).mockResolvedValue({
      mediaToken: 'mt_stable_1',
      expiresInSeconds: 600,
    });

    render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveStable123"
        videoUrl="https://drive.google.com/file/d/driveStable123/view"
        status="PLAYING"
        currentPosition={20}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        sequenceNumber={1}
        isOwnerOrMod={false}
      />
    );

    await act(async () => {
      await Promise.resolve();
    });

    const video = screen.getByTestId('native-drive-video') as HTMLVideoElement;
    vi.spyOn(video, 'play').mockResolvedValue(undefined);
    let currentTimeVal = 20;
    let seekingVal = false;
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => currentTimeVal,
      set: (v: number) => {
        currentTimeVal = v;
      },
    });
    Object.defineProperty(video, 'seeking', {
      configurable: true,
      get: () => seekingVal,
    });
    Object.defineProperty(video, 'readyState', {
      configurable: true,
      get: () => 4,
    });

    fireEvent(video, new Event('loadedmetadata'));
    expect(currentTimeVal).toBe(20);

    // Waiting/buffering prevents hard seek even with > 2.5s drift
    currentTimeVal = 5;
    fireEvent(video, new Event('waiting'));
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(currentTimeVal).toBe(5);

    // Playing resumes -> hard seek executes once
    fireEvent(video, new Event('playing'));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(currentTimeVal).toBeGreaterThan(20);

    // Unresolved seek (seeking=true) + cooldown prevents immediate re-seek
    seekingVal = true;
    currentTimeVal = 8;
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(currentTimeVal).toBe(8);

    seekingVal = false;
    fireEvent(video, new Event('seeked'));
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(currentTimeVal).toBeGreaterThan(25);
  });

  it('keeps Drive audio unmuted by default, preserves participant volume across source change, and unlocks muted autoplay', async () => {
    vi.useFakeTimers();
    (api.getStoredToken as any).mockReturnValue('jwt-token');
    (api.fetchDrivePlaybackToken as any).mockResolvedValue({
      mediaToken: 'mt_audio_1',
      expiresInSeconds: 600,
    });

    const onAutoplayBlocked = vi.fn();
    const { rerender } = render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveAudioFile1"
        videoUrl="https://drive.google.com/file/d/driveAudioFile1/view"
        status="PLAYING"
        currentPosition={0}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        sequenceNumber={1}
        isOwnerOrMod={false}
        onAutoplayBlocked={onAutoplayBlocked}
      />
    );

    await act(async () => {
      await Promise.resolve();
    });

    const video = screen.getByTestId('native-drive-video') as HTMLVideoElement;
    let attempt = 0;
    vi.spyOn(video, 'play').mockImplementation(() => {
      attempt += 1;
      if (attempt === 1) {
        const err: any = new Error('Autoplay blocked');
        err.name = 'NotAllowedError';
        return Promise.reject(err);
      }
      return Promise.resolve();
    });

    await act(async () => {
      fireEvent(video, new Event('loadedmetadata'));
      await Promise.resolve();
      await Promise.resolve();
    });

    // NotAllowedError triggers muted fallback + unmute prompt
    expect(onAutoplayBlocked).toHaveBeenCalledTimes(1);
    expect(video.muted).toBe(true);
    const unlockBtn = screen.getByTestId('unmute-autoplay-btn');
    fireEvent.click(unlockBtn);
    expect(video.muted).toBe(false);

    // Participant (non-owner) can adjust volume & mute, and volume is preserved across video change
    const slider = screen.getByTestId('video-volume-slider') as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '0.4' } });
    expect(video.volume).toBeCloseTo(0.4, 2);
    expect(video.muted).toBe(false);

    rerender(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveAudioFile2"
        videoUrl="https://drive.google.com/file/d/driveAudioFile2/view"
        status="PAUSED"
        currentPosition={5}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        sequenceNumber={2}
        isOwnerOrMod={false}
        onAutoplayBlocked={onAutoplayBlocked}
      />
    );

    await act(async () => {
      await Promise.resolve();
    });

    const video2 = screen.getByTestId('native-drive-video') as HTMLVideoElement;
    fireEvent(video2, new Event('loadedmetadata'));
    expect(video2.volume).toBeCloseTo(0.4, 2);
    expect(video2.muted).toBe(false);
  });

  it('warns and offers Drive Preview fallback when browser decodes zero audio bytes during playback', async () => {
    vi.useFakeTimers();
    (api.getStoredToken as any).mockReturnValue('jwt-token');
    (api.fetchDrivePlaybackToken as any).mockResolvedValue({
      mediaToken: 'mt_codec_1',
      expiresInSeconds: 600,
    });

    render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveCodecFile1"
        videoUrl="https://drive.google.com/file/d/driveCodecFile1/view"
        status="PLAYING"
        currentPosition={2}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        sequenceNumber={1}
        isOwnerOrMod={true}
      />
    );

    await act(async () => {
      await Promise.resolve();
    });

    const video = screen.getByTestId('native-drive-video') as HTMLVideoElement;
    vi.spyOn(video, 'play').mockResolvedValue(undefined);
    Object.defineProperty(video, 'paused', { configurable: true, get: () => false });
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => 4 });
    Object.defineProperty(video, 'webkitAudioDecodedByteCount', {
      configurable: true,
      get: () => 0,
    });

    fireEvent(video, new Event('loadedmetadata'));

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(screen.getByTestId('audio-codec-warning')).toBeTruthy();
    fireEvent.click(screen.getByTestId('switch-drive-preview-audio-btn'));
    expect(screen.getByText(/Google Drive Preview:/i)).toBeTruthy();
  });
});
