import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { GoogleDriveConnectionCard } from '../src/components/settings/GoogleDriveConnectionCard';
import * as api from '../src/lib/api';

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual('../src/lib/api');
  return {
    ...actual,
    fetchGoogleDriveStatus: vi.fn(),
    connectGoogleDrive: vi.fn(),
    disconnectGoogleDrive: vi.fn(),
  };
});

describe('Phase 17.5.1: GoogleDriveConnectionCard (Settings OAuth UX)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/settings');
  });

  afterEach(() => {
    cleanup();
  });

  it('shows loading state and then renders disconnected state with Connect button', async () => {
    let resolveStatus!: (val: api.GoogleDriveConnectionStatus) => void;
    (api.fetchGoogleDriveStatus as any).mockImplementation(
      () =>
        new Promise<api.GoogleDriveConnectionStatus>((resolve) => {
          resolveStatus = resolve;
        })
    );

    render(<GoogleDriveConnectionCard isAuthenticated={true} />);
    expect(screen.getByTestId('drive-loading-state')).toBeTruthy();

    resolveStatus({ configured: true, connected: false });

    await waitFor(() => {
      expect(screen.getByTestId('drive-status-badge').textContent).toContain('Not Connected');
      expect(screen.getByTestId('drive-connect-btn')).toBeTruthy();
    });
  });

  it('renders connected state with scope and Disconnect button', async () => {
    (api.fetchGoogleDriveStatus as any).mockResolvedValue({
      configured: true,
      connected: true,
      scope: 'https://www.googleapis.com/auth/drive.file',
    });

    render(<GoogleDriveConnectionCard isAuthenticated={true} />);

    await waitFor(() => {
      expect(screen.getByTestId('drive-status-badge').textContent).toContain('Connected');
      expect(screen.getByTestId('drive-scope-text').textContent).toContain(
        'https://www.googleapis.com/auth/drive.file'
      );
      expect(screen.getByTestId('drive-disconnect-btn')).toBeTruthy();
    });
  });

  it('initiates OAuth flow and navigates to returned Google authorizationUrl', async () => {
    (api.fetchGoogleDriveStatus as any).mockResolvedValue({
      configured: true,
      connected: false,
    });
    const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?state=abc123';
    (api.connectGoogleDrive as any).mockResolvedValue({ authorizationUrl: authUrl });

    const onNavigate = vi.fn();
    render(<GoogleDriveConnectionCard isAuthenticated={true} onNavigate={onNavigate} />);

    await waitFor(() => expect(screen.getByTestId('drive-connect-btn')).toBeTruthy());
    fireEvent.click(screen.getByTestId('drive-connect-btn'));

    await waitFor(() => {
      expect(api.connectGoogleDrive).toHaveBeenCalledTimes(1);
      expect(onNavigate).toHaveBeenCalledWith(authUrl);
    });
  });

  it('handles ?drive=connected callback, strips query param to prevent repeat banners, and refreshes status', async () => {
    window.history.replaceState({}, '', '/settings?drive=connected');
    (api.fetchGoogleDriveStatus as any).mockResolvedValue({
      configured: true,
      connected: true,
      scope: 'https://www.googleapis.com/auth/drive.file',
    });

    render(<GoogleDriveConnectionCard isAuthenticated={true} />);

    await waitFor(() => {
      expect(screen.getByTestId('drive-feedback-banner').textContent).toContain(
        'Google Drive connected successfully.'
      );
      expect(api.fetchGoogleDriveStatus).toHaveBeenCalledTimes(1);
      expect(window.location.search).toBe('');
    });
  });

  it('handles failed OAuth callbacks (?drive=denied and ?drive=auth_failed) and clears query param', async () => {
    window.history.replaceState({}, '', '/settings?drive=denied');
    (api.fetchGoogleDriveStatus as any).mockResolvedValue({
      configured: true,
      connected: false,
    });

    render(<GoogleDriveConnectionCard isAuthenticated={true} />);

    await waitFor(() => {
      expect(screen.getByTestId('drive-feedback-banner').textContent).toContain(
        'cancelled or denied'
      );
      expect(window.location.search).toBe('');
    });

    cleanup();
    window.history.replaceState({}, '', '/settings?drive=auth_failed');
    render(<GoogleDriveConnectionCard isAuthenticated={true} />);

    await waitFor(() => {
      expect(screen.getByTestId('drive-feedback-banner').textContent).toContain(
        'Google Drive authorization failed'
      );
      expect(window.location.search).toBe('');
    });
  });

  it('refreshes status when Refresh button is clicked', async () => {
    (api.fetchGoogleDriveStatus as any)
      .mockResolvedValueOnce({ configured: true, connected: false })
      .mockResolvedValueOnce({
        configured: true,
        connected: true,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });

    render(<GoogleDriveConnectionCard isAuthenticated={true} />);

    await waitFor(() => expect(screen.getByTestId('drive-status-badge').textContent).toContain('Not Connected'));
    fireEvent.click(screen.getByTestId('drive-refresh-status-btn'));

    await waitFor(() => {
      expect(api.fetchGoogleDriveStatus).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('drive-status-badge').textContent).toContain('Connected');
    });
  });

  it('requires confirmation before calling disconnectGoogleDrive and updates UI to disconnected', async () => {
    (api.fetchGoogleDriveStatus as any).mockResolvedValue({
      configured: true,
      connected: true,
      scope: 'https://www.googleapis.com/auth/drive.file',
    });
    (api.disconnectGoogleDrive as any).mockResolvedValue({ disconnected: true });

    render(<GoogleDriveConnectionCard isAuthenticated={true} />);

    await waitFor(() => expect(screen.getByTestId('drive-disconnect-btn')).toBeTruthy());
    fireEvent.click(screen.getByTestId('drive-disconnect-btn'));

    expect(api.disconnectGoogleDrive).not.toHaveBeenCalled();
    expect(screen.getByTestId('drive-disconnect-confirm')).toBeTruthy();

    fireEvent.click(screen.getByTestId('drive-disconnect-confirm-btn'));

    await waitFor(() => {
      expect(api.disconnectGoogleDrive).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('drive-status-badge').textContent).toContain('Not Connected');
      expect(screen.getByTestId('drive-feedback-banner').textContent).toContain(
        'Google Drive disconnected.'
      );
    });
  });

  it('displays error feedback when status fetch or connect fails', async () => {
    (api.fetchGoogleDriveStatus as any).mockRejectedValueOnce(new Error('Network down'));

    render(<GoogleDriveConnectionCard isAuthenticated={true} />);

    await waitFor(() => {
      expect(screen.getByTestId('drive-feedback-banner').textContent).toContain('Network down');
    });

    (api.connectGoogleDrive as any).mockRejectedValueOnce(new Error('Too many requests'));
    fireEvent.click(screen.getByTestId('drive-connect-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('drive-feedback-banner').textContent).toContain('Too many requests');
    });
  });
});
