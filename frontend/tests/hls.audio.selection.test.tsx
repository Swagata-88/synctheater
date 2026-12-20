import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const mockAudioTrackSetter = vi.fn();
const mockHlsLoadSource = vi.fn();
const mockHlsAttachMedia = vi.fn();
const mockHlsDestroy = vi.fn();
let capturedManifestCb: (() => void) | null = null;
let capturedAudioTracksCb: ((evt: any, data: any) => void) | null = null;

vi.mock('hls.js', () => {
  class MockHls {
    static isSupported = () => true;
    static Events = {
      MANIFEST_PARSED: 'hlsManifestParsed',
      AUDIO_TRACKS_UPDATED: 'hlsAudioTracksUpdated',
      AUDIO_TRACK_SWITCHED: 'hlsAudioTrackSwitched',
    };
    private _audioTrack = 0;
    get audioTrack() {
      return this._audioTrack;
    }
    set audioTrack(val: number) {
      this._audioTrack = val;
      mockAudioTrackSetter(val);
    }
    loadSource = mockHlsLoadSource;
    attachMedia = mockHlsAttachMedia;
    destroy = mockHlsDestroy;
    on(event: string, cb: any) {
      if (event === 'hlsManifestParsed') capturedManifestCb = cb;
      if (event === 'hlsAudioTracksUpdated') capturedAudioTracksCb = cb;
    }
  }
  return { default: MockHls };
});

import { VideoPlayer } from '../src/components/theater/VideoPlayer';

describe('Phase 20.2C — HLS Audio Track Selection (Local to Participant)', () => {
  it('renders audio track selector when multiple HLS audio languages exist and switches locally', async () => {
    render(
      <VideoPlayer
        roomSlug="test-room"
        provider="HLS"
        videoId="hls-1"
        videoUrl="http://localhost:8000/api/media/hls/test-room/rnd_1/master.m3u8"
        status="PAUSED"
        currentPosition={0}
        playbackRate={1}
        lastServerTimestamp={Date.now()}
        isOwnerOrMod={false}
      />,
    );

    expect(mockHlsLoadSource).toHaveBeenCalledWith(
      'http://localhost:8000/api/media/hls/test-room/rnd_1/master.m3u8',
    );

    capturedAudioTracksCb?.('hlsAudioTracksUpdated', {
      audioTracks: [
        { id: 0, name: 'Hindi', lang: 'hin' },
        { id: 1, name: 'Tamil', lang: 'tam' },
      ],
    });
    capturedManifestCb?.();

    const select = await waitFor(() => screen.getByTestId('hls-audio-track-select'));
    fireEvent.change(select, { target: { value: '1' } });
    expect(mockAudioTrackSetter).toHaveBeenCalledWith(1);
  });
});
