import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import {
  openGoogleDriveVideoPicker,
  resetGooglePickerLoaderForTests,
} from '../src/lib/googlePicker';
import { ChangeVideoModal } from '../src/components/theater/ChangeVideoModal';
import * as api from '../src/lib/api';
import * as pickerLib from '../src/lib/googlePicker';

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual('../src/lib/api');
  return {
    ...actual,
    getStoredToken: vi.fn(),
    fetchGoogleDriveStatus: vi.fn(),
    fetchGoogleDrivePickerToken: vi.fn(),
    validateGoogleDriveFile: vi.fn(),
    apiRequest: vi.fn(),
  };
});

describe('Phase 17.5.2: Google Drive Picker & Room Integration', () => {
  const origApiKey = process.env.NEXT_PUBLIC_GOOGLE_API_KEY;
  const origAppId = process.env.NEXT_PUBLIC_GOOGLE_APP_ID;

  beforeEach(() => {
    vi.clearAllMocks();
    resetGooglePickerLoaderForTests();
    process.env.NEXT_PUBLIC_GOOGLE_API_KEY = 'test-picker-api-key';
    process.env.NEXT_PUBLIC_GOOGLE_APP_ID = '123456789012';
  });

  afterEach(() => {
    cleanup();
    process.env.NEXT_PUBLIC_GOOGLE_API_KEY = origApiKey;
    process.env.NEXT_PUBLIC_GOOGLE_APP_ID = origAppId;
    delete (window as any).google;
  });

  describe('openGoogleDriveVideoPicker', () => {
    function setupMockGooglePicker(callbackAction: 'picked' | 'cancel') {
      let capturedCallback: ((data: any) => void) | null = null;
      const setVisible = vi.fn(() => {
        if (callbackAction === 'picked') {
          capturedCallback?.({
            action: 'picked',
            docs: [{ id: 'driveFile123456', name: 'movie.mp4', mimeType: 'video/mp4' }],
          });
        } else {
          capturedCallback?.({ action: 'cancel' });
        }
      });

      const builderInstance: any = {
        addView: vi.fn(() => builderInstance),
        setOAuthToken: vi.fn(() => builderInstance),
        setDeveloperKey: vi.fn(() => builderInstance),
        setTitle: vi.fn(() => builderInstance),
        setAppId: vi.fn(() => builderInstance),
        setCallback: vi.fn((cb: any) => {
          capturedCallback = cb;
          return builderInstance;
        }),
        build: vi.fn(() => ({ setVisible })),
      };

      const viewInstance: any = {
        setIncludeFolders: vi.fn(() => viewInstance),
        setMimeTypes: vi.fn(() => viewInstance),
      };

      (window as any).google = {
        picker: {
          ViewId: { DOCS_VIDEOS: 'DOCS_VIDEOS' },
          Action: { PICKED: 'picked', CANCEL: 'cancel' },
          Document: { ID: 'id', NAME: 'name', MIME_TYPE: 'mimeType' },
          DocsView: vi.fn(function () {
            return viewInstance;
          }),
          PickerBuilder: vi.fn(function () {
            return builderInstance;
          }),
        },
      };

      return { builderInstance, viewInstance, setVisible };
    }

    it('initializes Google Picker with OAuth token, API key, appId, and returns picked fileId', async () => {
      const { builderInstance, setVisible } = setupMockGooglePicker('picked');

      const result = await openGoogleDriveVideoPicker(
        { accessToken: 'access-tok', apiKey: 'dev-key', appId: '999888' },
        async () => {}
      );

      expect(builderInstance.setOAuthToken).toHaveBeenCalledWith('access-tok');
      expect(builderInstance.setDeveloperKey).toHaveBeenCalledWith('dev-key');
      expect(builderInstance.setAppId).toHaveBeenCalledWith('999888');
      expect(setVisible).toHaveBeenCalledWith(true);
      expect(result).toEqual({
        action: 'picked',
        fileId: 'driveFile123456',
        name: 'movie.mp4',
        mimeType: 'video/mp4',
      });
    });

    it('handles Picker cancellation cleanly', async () => {
      setupMockGooglePicker('cancel');

      const result = await openGoogleDriveVideoPicker(
        { accessToken: 'access-tok', apiKey: 'dev-key' },
        async () => {}
      );
      expect(result).toEqual({ action: 'cancel' });
    });

    it('rejects when accessToken, apiKey, or loader fails', async () => {
      await expect(
        openGoogleDriveVideoPicker({ accessToken: '', apiKey: 'dev-key' }, async () => {})
      ).rejects.toThrow(/authorization token/i);

      await expect(
        openGoogleDriveVideoPicker({ accessToken: 'tok', apiKey: '' }, async () => {})
      ).rejects.toThrow(/API key/i);

      await expect(
        openGoogleDriveVideoPicker(
          { accessToken: 'tok', apiKey: 'dev-key' },
          async () => {
            throw new Error('Script load failed');
          }
        )
      ).rejects.toThrow('Script load failed');
    });
  });

  describe('ChangeVideoModal Google Picker Integration', () => {
    it('hides Browse Google Drive button when Drive is not connected (missing authorization)', async () => {
      (api.getStoredToken as any).mockReturnValue('jwt-token');
      (api.fetchGoogleDriveStatus as any).mockResolvedValue({
        configured: true,
        connected: false,
      });

      render(<ChangeVideoModal isOpen={true} onClose={vi.fn()} onSubmitVideo={vi.fn()} />);

      await waitFor(() => {
        expect(screen.getByText(/Connect Google Drive in Settings/i)).toBeTruthy();
        expect(screen.queryByTestId('browse-google-drive-btn')).toBeNull();
      });
    });

    it('validates picked Drive file on backend and populates room video switch workflow', async () => {
      (api.getStoredToken as any).mockReturnValue('jwt-token');
      (api.fetchGoogleDriveStatus as any).mockResolvedValue({
        configured: true,
        connected: true,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });
      (api.fetchGoogleDrivePickerToken as any).mockResolvedValue({ accessToken: 'ya29.picker' });
      vi.spyOn(pickerLib, 'openGoogleDriveVideoPicker').mockResolvedValue({
        action: 'picked',
        fileId: 'driveFile123456',
      });
      (api.validateGoogleDriveFile as any).mockResolvedValue({
        valid: true,
        fileId: 'driveFile123456',
        name: 'cinema.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 1024,
        shareUrl: 'https://drive.google.com/file/d/driveFile123456/view',
      });
      (api.apiRequest as any).mockResolvedValue({
        provider: 'GOOGLE_DRIVE',
        videoId: 'driveFile123456',
        isSupported: true,
        title: 'Google Drive Media [driveFile123456]',
      });

      const onSubmitVideo = vi.fn();
      render(<ChangeVideoModal isOpen={true} onClose={vi.fn()} onSubmitVideo={onSubmitVideo} />);

      await waitFor(() => expect(screen.getByTestId('browse-google-drive-btn')).toBeTruthy());
      fireEvent.click(screen.getByTestId('browse-google-drive-btn'));

      await waitFor(() => {
        expect(api.validateGoogleDriveFile).toHaveBeenCalledWith('driveFile123456');
        expect(screen.getByText(/GOOGLE_DRIVE: cinema\.mp4 \(video\/mp4\)/i)).toBeTruthy();
      });

      fireEvent.click(screen.getByText('Switch Video'));
      expect(onSubmitVideo).toHaveBeenCalledWith(
        'https://drive.google.com/file/d/driveFile123456/view'
      );
    });

    it('blocks unsupported file types rejected by backend validation and shows error', async () => {
      (api.getStoredToken as any).mockReturnValue('jwt-token');
      (api.fetchGoogleDriveStatus as any).mockResolvedValue({
        configured: true,
        connected: true,
      });
      (api.fetchGoogleDrivePickerToken as any).mockResolvedValue({ accessToken: 'ya29.picker' });
      vi.spyOn(pickerLib, 'openGoogleDriveVideoPicker').mockResolvedValue({
        action: 'picked',
        fileId: 'driveDocFile999',
      });
      (api.validateGoogleDriveFile as any).mockRejectedValue(
        new Error('Selected Google Drive file is not a supported video type.')
      );

      render(<ChangeVideoModal isOpen={true} onClose={vi.fn()} onSubmitVideo={vi.fn()} />);

      await waitFor(() => expect(screen.getByTestId('browse-google-drive-btn')).toBeTruthy());
      fireEvent.click(screen.getByTestId('browse-google-drive-btn'));

      await waitFor(() => {
        expect(screen.getByTestId('drive-picker-error').textContent).toContain(
          'not a supported video type'
        );
      });

      const switchBtn = screen.getByText('Switch Video') as HTMLButtonElement;
      expect(switchBtn.disabled).toBe(true);
    });
  });
});
