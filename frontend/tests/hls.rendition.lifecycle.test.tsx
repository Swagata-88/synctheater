import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockHlsLoadSource = vi.fn();
const mockHlsAttachMedia = vi.fn();
const mockHlsDestroy = vi.fn();
let manifestParsedCb: (() => void) | null = null;

vi.mock('hls.js', () => {
  class MockHls {
    static isSupported = () => true;
    static Events = {
      MANIFEST_PARSED: 'hlsManifestParsed',
      AUDIO_TRACKS_UPDATED: 'hlsAudioTracksUpdated',
      AUDIO_TRACK_SWITCHED: 'hlsAudioTrackSwitched',
      ERROR: 'hlsError',
    };
    audioTrack = 0;
    loadSource = mockHlsLoadSource;
    attachMedia = mockHlsAttachMedia;
    destroy = mockHlsDestroy;
    on(event: string, cb: any) {
      if (event === 'hlsManifestParsed') manifestParsedCb = cb;
    }
  }
  return { default: MockHls };
});

const mockRequestMediaRendition = vi.fn();
const mockFetchMediaJobInfo = vi.fn();

vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>();
  return {
    ...actual,
    getStoredToken: () => 'test-jwt-token',
    fetchDrivePlaybackToken: vi.fn().mockResolvedValue({
      mediaToken: 'mt-test',
      expiresInSeconds: 300,
    }),
    buildDriveStreamUrl: (slug: string, fileId: string, mt: string) =>
      `http://localhost:8000/api/video/drive/${slug}/${fileId}?mt=${mt}`,
    requestMediaRendition: (...args: any[]) => mockRequestMediaRendition(...args),
    fetchMediaJobInfo: (...args: any[]) => mockFetchMediaJobInfo(...args),
  };
});

import { VideoPlayer } from '../src/components/theater/VideoPlayer';

async function setupSilentDriveVideo() {
  const rendered = render(
    <VideoPlayer
      roomSlug="drive-room"
      provider="GOOGLE_DRIVE"
      videoId="driveFile123456"
      videoUrl="https://drive.google.com/file/d/driveFile123456/view"
      status="PLAYING"
      currentPosition={5}
      playbackRate={1}
      lastServerTimestamp={Date.now()}
      isOwnerOrMod={false}
    />,
  );

  // Flush fetchDrivePlaybackToken microtask
  await act(async () => {
    await Promise.resolve();
  });

  const video = screen.getByTestId('native-drive-video') as HTMLVideoElement & {
    webkitAudioDecodedByteCount?: number;
  };
  Object.defineProperty(video, 'paused', { configurable: true, get: () => false });
  Object.defineProperty(video, 'currentTime', { configurable: true, get: () => 5, set: () => {} });
  Object.defineProperty(video, 'readyState', { configurable: true, get: () => 4 });
  video.webkitAudioDecodedByteCount = 0;

  await act(async () => {
    fireEvent(video, new Event('loadedmetadata'));
  });

  // Trigger sync tick so audioCodecWarning appears
  await act(async () => {
    vi.advanceTimersByTime(1100);
  });

  expect(screen.getByTestId('switch-drive-hls-rendition-btn')).toBeTruthy();
  return rendered;
}

describe('Phase 20.2F.2 — Frontend Rendition Processing Lifecycle & Automatic HLS Playback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockHlsLoadSource.mockClear();
    mockHlsAttachMedia.mockClear();
    mockHlsDestroy.mockClear();
    mockRequestMediaRendition.mockReset();
    mockFetchMediaJobInfo.mockReset();
    manifestParsedCb = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('1, 2, 3, 4 & 8: enters processing on HTTP 202, persists across sync ticks, avoids duplicate clicks, polls READY, and switches to HLS', async () => {
    mockRequestMediaRendition.mockResolvedValueOnce({
      ready: false,
      mediaId: 'mjob_123',
      status: 'QUEUED',
    });
    mockFetchMediaJobInfo
      .mockResolvedValueOnce({ ready: false, mediaId: 'mjob_123', status: 'PROCESSING' })
      .mockResolvedValueOnce({
        ready: true,
        mediaId: 'mjob_123',
        status: 'COMPLETED',
        masterPlaylistUrl: '/api/media/hls/drive-room/rnd_abc/master.m3u8',
      });

    await setupSilentDriveVideo();

    await act(async () => {
      fireEvent.click(screen.getByTestId('switch-drive-hls-rendition-btn'));
      await Promise.resolve();
    });

    expect(screen.getByTestId('rendition-status-banner').textContent).toContain(
      'Preparing compatible audio...',
    );

    // Sync tick must NOT overwrite rendition-status-banner
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.getByTestId('rendition-status-banner').textContent).toContain(
      'Preparing compatible audio...',
    );

    // Repeated call / click cannot enqueue a second job while processing (button is hidden in processing banner)
    expect(screen.queryByTestId('switch-drive-hls-rendition-btn')).toBeNull();
    expect(mockRequestMediaRendition).toHaveBeenCalledTimes(1);

    // First 3s poll -> PROCESSING
    await act(async () => {
      vi.advanceTimersByTime(1600);
      await Promise.resolve();
    });
    expect(mockFetchMediaJobInfo).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('rendition-status-banner').textContent).toContain(
      'Preparing compatible audio...',
    );

    // Second 3s poll -> READY
    await act(async () => {
      vi.advanceTimersByTime(3000);
      await Promise.resolve();
    });
    expect(mockFetchMediaJobInfo).toHaveBeenCalledTimes(2);
    expect(mockHlsLoadSource).toHaveBeenCalledWith(
      'http://localhost:8000/api/media/hls/drive-room/rnd_abc/master.m3u8',
    );

    // MANIFEST_PARSED clears processing banner
    await act(async () => {
      manifestParsedCb?.();
    });
    expect(screen.queryByTestId('rendition-status-banner')).toBeNull();
  });

  it('5: stops polling on FAILED and offers retry', async () => {
    mockRequestMediaRendition.mockResolvedValueOnce({
      ready: false,
      mediaId: 'mjob_fail',
      status: 'QUEUED',
    });
    mockFetchMediaJobInfo.mockResolvedValueOnce({
      ready: false,
      mediaId: 'mjob_fail',
      status: 'FAILED',
    });

    await setupSilentDriveVideo();

    await act(async () => {
      fireEvent.click(screen.getByTestId('switch-drive-hls-rendition-btn'));
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(3100);
      await Promise.resolve();
    });

    expect(screen.getByTestId('rendition-status-banner').textContent).toContain('failed');
    expect(screen.getByTestId('retry-drive-hls-rendition-btn')).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    expect(mockFetchMediaJobInfo).toHaveBeenCalledTimes(1);
  });

  it('6: stops polling on CANCELLED and allows retry', async () => {
    mockRequestMediaRendition.mockResolvedValueOnce({
      ready: false,
      mediaId: 'mjob_cancel',
      status: 'QUEUED',
    });
    mockFetchMediaJobInfo.mockResolvedValueOnce({
      ready: false,
      mediaId: 'mjob_cancel',
      status: 'CANCELLED',
    });

    await setupSilentDriveVideo();
    await act(async () => {
      fireEvent.click(screen.getByTestId('switch-drive-hls-rendition-btn'));
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(3100);
      await Promise.resolve();
    });

    expect(screen.getByTestId('rendition-status-banner').textContent).toContain('cancelled');
    expect(screen.getByTestId('retry-drive-hls-rendition-btn')).toBeTruthy();
  });

  it('7: stops polling after 10-minute bounded timeout', async () => {
    mockRequestMediaRendition.mockResolvedValueOnce({
      ready: false,
      mediaId: 'mjob_slow',
      status: 'QUEUED',
    });
    mockFetchMediaJobInfo.mockResolvedValue({
      ready: false,
      mediaId: 'mjob_slow',
      status: 'PROCESSING',
    });

    await setupSilentDriveVideo();
    await act(async () => {
      fireEvent.click(screen.getByTestId('switch-drive-hls-rendition-btn'));
      await Promise.resolve();
    });

    // Advance past 10 minutes
    for (let i = 0; i < 205; i += 1) {
      await act(async () => {
        vi.advanceTimersByTime(3000);
        await Promise.resolve();
      });
    }

    expect(screen.getByTestId('rendition-status-banner').textContent).toContain('taking too long');
    const callsAtTimeout = mockFetchMediaJobInfo.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(9000);
    });
    expect(mockFetchMediaJobInfo).toHaveBeenCalledTimes(callsAtTimeout);
  });

  it('9 & 10: cancels stale polling on source change and component unmount', async () => {
    mockRequestMediaRendition.mockResolvedValueOnce({
      ready: false,
      mediaId: 'mjob_stale',
      status: 'QUEUED',
    });

    const { rerender, unmount } = await setupSilentDriveVideo();
    await act(async () => {
      fireEvent.click(screen.getByTestId('switch-drive-hls-rendition-btn'));
      await Promise.resolve();
    });

    // Change videoId -> cancels polling
    rerender(
      <VideoPlayer
        roomSlug="drive-room"
        provider="GOOGLE_DRIVE"
        videoId="otherDriveFile999"
        videoUrl="https://drive.google.com/file/d/otherDriveFile999/view"
        status="PLAYING"
        currentPosition={0}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        isOwnerOrMod={false}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    expect(mockFetchMediaJobInfo).not.toHaveBeenCalled();

    unmount();
    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    expect(mockFetchMediaJobInfo).not.toHaveBeenCalled();
  });

  it('11: stops polling on unauthorized (403/401) response and does not expose playback', async () => {
    mockRequestMediaRendition.mockResolvedValueOnce({
      ready: false,
      mediaId: 'mjob_auth',
      status: 'QUEUED',
    });
    mockFetchMediaJobInfo.mockRejectedValueOnce(new Error('Room membership required. (403)'));

    await setupSilentDriveVideo();
    await act(async () => {
      fireEvent.click(screen.getByTestId('switch-drive-hls-rendition-btn'));
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(3100);
      await Promise.resolve();
    });

    expect(screen.getByTestId('rendition-status-banner').textContent).toContain('Authorization');
    expect(mockHlsLoadSource).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    expect(mockFetchMediaJobInfo).toHaveBeenCalledTimes(1);
  });
});
