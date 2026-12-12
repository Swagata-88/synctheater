import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PlaybackControls } from '../src/components/theater/PlaybackControls';

describe('Google Drive Preview Honest UX (Stage F)', () => {
  it('shows Unsynchronized Preview bar, disables Emergency Pause, and keeps Fullscreen available', () => {
    render(
      <PlaybackControls
        provider="GOOGLE_DRIVE"
        status="PAUSED"
        playbackMode="VOD"
        currentTime={0}
        duration={0}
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
    expect(screen.getByText('Unsynchronized Preview')).toBeTruthy();
    expect(screen.getByText('Local Iframe Controls Only')).toBeTruthy();

    const emergencyBtn = screen.getByTestId('emergency-pause-btn') as HTMLButtonElement;
    expect(emergencyBtn.disabled).toBe(true);

    const fullscreenBtn = screen.getByTestId('fullscreen-btn') as HTMLButtonElement;
    expect(fullscreenBtn.disabled).toBe(false);
  });
});
