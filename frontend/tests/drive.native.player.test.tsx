import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import { VideoPlayer } from '../src/components/theater/VideoPlayer';
import * as api from '../src/lib/api';

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual('../src/lib/api');
  return {
    ...actual,
    getStoredToken: vi.fn(),
    fetchDrivePlaybackToken: vi.fn(),
  };
});

describe('Phase 17.5.3 Stage 3: Native Google Drive Video Playback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('requests playback token, shows loading state, and initializes native <video> for GOOGLE_DRIVE', async () => {
    let resolveToken!: (val: api.DrivePlaybackTokenResponse) => void;
    (api.getStoredToken as any).mockReturnValue('jwt-token');
    (api.fetchDrivePlaybackToken as any).mockImplementation(
      () =>
        new Promise<api.DrivePlaybackTokenResponse>((resolve) => {
          resolveToken = resolve;
        })
    );

    const onPlayerReady = vi.fn();
    render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveFile123456"
        videoUrl="https://drive.google.com/file/d/driveFile123456/view"
        status="PAUSED"
        currentPosition={0}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        isOwnerOrMod={true}
        onPlayerReady={onPlayerReady}
      />
    );

    expect(screen.getByTestId('drive-stream-loading')).toBeTruthy();
    expect(api.fetchDrivePlaybackToken).toHaveBeenCalledWith('cinema-one', 'driveFile123456');

    resolveToken({ mediaToken: 'mt_scoped_123', expiresInSeconds: 600 });

    const video = (await screen.findByTestId('native-drive-video')) as HTMLVideoElement;
    expect(video.src).toContain('/api/video/drive/cinema-one/driveFile123456?mt=mt_scoped_123');

    fireEvent(video, new Event('loadedmetadata'));
    await waitFor(() => {
      expect(onPlayerReady).toHaveBeenCalledTimes(1);
    });
  });

  it('falls back to unsynchronized iframe preview when roomSlug is missing', async () => {
    (api.getStoredToken as any).mockReturnValue('jwt-token');

    render(
      <VideoPlayer
        provider="GOOGLE_DRIVE"
        videoId="driveFile123456"
        videoUrl="https://drive.google.com/file/d/driveFile123456/view"
        status="PAUSED"
        currentPosition={0}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        isOwnerOrMod={true}
      />
    );

    await waitFor(() => {
      expect(api.fetchDrivePlaybackToken).not.toHaveBeenCalled();
      expect(screen.queryByTestId('native-drive-video')).toBeNull();
      expect(screen.getByText(/Google Drive Preview:/i)).toBeTruthy();
    });
  });

  it('falls back to iframe preview with error message when playback token request fails', async () => {
    (api.getStoredToken as any).mockReturnValue('jwt-token');
    (api.fetchDrivePlaybackToken as any).mockRejectedValue(
      new Error('Room host has not authorized Google Drive streaming.')
    );

    render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveFile123456"
        videoUrl="https://drive.google.com/file/d/driveFile123456/view"
        status="PAUSED"
        currentPosition={0}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        isOwnerOrMod={false}
      />
    );

    await waitFor(() => {
      expect(screen.queryByTestId('native-drive-video')).toBeNull();
      expect(screen.getByTestId('drive-stream-error').textContent).toContain(
        'Room host has not authorized Google Drive streaming.'
      );
      expect(screen.getByText(/Google Drive Preview:/i)).toBeTruthy();
    });
  });

  it('falls back to iframe preview when native <video> emits a playback error and recovery fails', async () => {
    (api.getStoredToken as any).mockReturnValue('jwt-token');
    (api.fetchDrivePlaybackToken as any)
      .mockResolvedValueOnce({
        mediaToken: 'mt_scoped_err',
        expiresInSeconds: 600,
      })
      .mockRejectedValueOnce(new Error('Token renewal failed'));

    render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveFile123456"
        videoUrl="https://drive.google.com/file/d/driveFile123456/view"
        status="PAUSED"
        currentPosition={0}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        isOwnerOrMod={true}
      />
    );

    const video = (await screen.findByTestId('native-drive-video')) as HTMLVideoElement;
    fireEvent(video, new Event('error'));

    await waitFor(() => {
      expect(screen.queryByTestId('native-drive-video')).toBeNull();
      expect(screen.getByTestId('drive-stream-error').textContent).toContain(
        'Google Drive video playback failed'
      );
    });
  });

  it('preserves DIRECT provider playback without requesting Drive playback tokens', async () => {
    (api.getStoredToken as any).mockReturnValue('jwt-token');

    const { container } = render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="DIRECT"
        videoId="https://cdn.example.com/movie.mp4"
        videoUrl="https://cdn.example.com/movie.mp4"
        status="PAUSED"
        currentPosition={0}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        isOwnerOrMod={true}
      />
    );

    const video = container.querySelector('video') as HTMLVideoElement;
    expect(video).toBeTruthy();
    expect(video.src).toBe('https://cdn.example.com/movie.mp4');
    expect(api.fetchDrivePlaybackToken).not.toHaveBeenCalled();
  });
});

describe('Phase 17.5.3: Drive Native Readiness & Timeout Recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it('transitions to iframe fallback when native Drive metadata times out and never activates sync', async () => {
    vi.useFakeTimers();
    (api.getStoredToken as any).mockReturnValue('jwt-token');
    (api.fetchDrivePlaybackToken as any).mockResolvedValue({
      mediaToken: 'mt_timeout_123',
      expiresInSeconds: 600,
    });

    const onDriveSyncAvailabilityChange = vi.fn();
    render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveTimeout123"
        videoUrl="https://drive.google.com/file/d/driveTimeout123/view"
        status="PAUSED"
        currentPosition={0}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        isOwnerOrMod={true}
        onDriveSyncAvailabilityChange={onDriveSyncAvailabilityChange}
      />
    );

    // Flush microtasks & effect attachment for fetchDrivePlaybackToken resolution
    await vi.waitFor(() => {
      const el = screen.getByTestId('native-drive-video') as HTMLVideoElement;
      expect(el).toBeTruthy();
      expect(typeof el.onstalled).toBe('function');
    });

    const video = screen.getByTestId('native-drive-video') as HTMLVideoElement;
    expect(video.preload).toBe('metadata');

    // Simulate stalled video while waiting for metadata
    fireEvent(video, new Event('stalled'));
    expect(screen.getByTestId('drive-stream-buffering')).toBeTruthy();

    // Advance past 15s metadata timeout
    await vi.advanceTimersByTimeAsync(15_001);

    expect(screen.queryByTestId('native-drive-video')).toBeNull();
    expect(screen.getByTestId('drive-stream-error').textContent).toContain('timed out');
    expect(screen.getByText(/Google Drive Preview:/i)).toBeTruthy();
    expect(onDriveSyncAvailabilityChange).not.toHaveBeenCalledWith(true);
  });

  it('clears metadata timeout when metadata loads and clears stalled buffering state', async () => {
    vi.useFakeTimers();
    (api.getStoredToken as any).mockReturnValue('jwt-token');
    (api.fetchDrivePlaybackToken as any).mockResolvedValue({
      mediaToken: 'mt_ready_123',
      expiresInSeconds: 600,
    });

    const onDriveSyncAvailabilityChange = vi.fn();
    render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveReady123"
        videoUrl="https://drive.google.com/file/d/driveReady123/view"
        status="PAUSED"
        currentPosition={0}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        isOwnerOrMod={true}
        onDriveSyncAvailabilityChange={onDriveSyncAvailabilityChange}
      />
    );

    await vi.waitFor(() => {
      const el = screen.getByTestId('native-drive-video') as HTMLVideoElement;
      expect(el).toBeTruthy();
      expect(typeof el.onstalled).toBe('function');
      expect(typeof el.onloadedmetadata).toBe('function');
    });
    const video = screen.getByTestId('native-drive-video') as HTMLVideoElement;

    fireEvent(video, new Event('stalled'));
    expect(screen.getByTestId('drive-stream-buffering')).toBeTruthy();

    fireEvent(video, new Event('loadedmetadata'));
    expect(screen.queryByTestId('drive-stream-buffering')).toBeNull();
    expect(onDriveSyncAvailabilityChange).toHaveBeenCalledWith(true);

    // Advancing past 15s must not fall back because timeout was cleared
    await vi.advanceTimersByTimeAsync(20_000);
    expect(screen.getByTestId('native-drive-video')).toBeTruthy();
  });

  it('clears metadata timeout when provider changes or component unmounts', async () => {
    vi.useFakeTimers();
    (api.getStoredToken as any).mockReturnValue('jwt-token');
    (api.fetchDrivePlaybackToken as any).mockResolvedValue({
      mediaToken: 'mt_cleanup_123',
      expiresInSeconds: 600,
    });

    const { rerender, unmount } = render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveCleanup123"
        videoUrl="https://drive.google.com/file/d/driveCleanup123/view"
        status="PAUSED"
        currentPosition={0}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        isOwnerOrMod={true}
      />
    );

    await vi.waitFor(() => {
      const el = screen.getByTestId('native-drive-video') as HTMLVideoElement;
      expect(el).toBeTruthy();
      expect(typeof el.onstalled).toBe('function');
      expect(typeof el.onloadedmetadata).toBe('function');
    });

    // Switch to DIRECT before timeout fires
    rerender(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="DIRECT"
        videoId="https://cdn.example.com/video.mp4"
        videoUrl="https://cdn.example.com/video.mp4"
        status="PAUSED"
        currentPosition={0}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        isOwnerOrMod={true}
      />
    );

    await vi.advanceTimersByTimeAsync(20_000);
    expect(screen.queryByTestId('drive-stream-error')).toBeNull();
    expect(screen.queryByText(/Google Drive Preview:/i)).toBeNull();

    unmount();
    await vi.advanceTimersByTimeAsync(20_000);
  });

  it('skips token renewal for non-recoverable decode errors and falls back directly', async () => {
    (api.getStoredToken as any).mockReturnValue('jwt-token');
    (api.fetchDrivePlaybackToken as any).mockResolvedValueOnce({
      mediaToken: 'mt_decode_err',
      expiresInSeconds: 600,
    });

    render(
      <VideoPlayer
        roomSlug="cinema-one"
        provider="GOOGLE_DRIVE"
        videoId="driveDecodeErr123"
        videoUrl="https://drive.google.com/file/d/driveDecodeErr123/view"
        status="PAUSED"
        currentPosition={0}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        isOwnerOrMod={true}
      />
    );

    const video = (await screen.findByTestId('native-drive-video')) as HTMLVideoElement;
    Object.defineProperty(video, 'error', { value: { code: 3 }, configurable: true });
    fireEvent(video, new Event('error'));

    await waitFor(() => {
      expect(screen.queryByTestId('native-drive-video')).toBeNull();
      expect(screen.getByTestId('drive-stream-error')).toBeTruthy();
    });
    expect(api.fetchDrivePlaybackToken).toHaveBeenCalledTimes(1);
  });
});
