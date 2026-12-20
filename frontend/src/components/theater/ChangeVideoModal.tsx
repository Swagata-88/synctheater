'use client';

import React, { useState, useEffect } from 'react';
import { Tv, CheckCircle2, AlertCircle, X, HardDrive, Loader2 } from 'lucide-react';
import {
  apiRequest,
  fetchGoogleDrivePickerToken,
  fetchGoogleDriveStatus,
  getStoredToken,
  GoogleDriveConnectionStatus,
  validateGoogleDriveFile,
} from '../../lib/api';
import { openGoogleDriveVideoPicker } from '../../lib/googlePicker';

interface ChangeVideoModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmitVideo: (videoUrl: string) => void;
}

export function ChangeVideoModal({
  isOpen,
  onClose,
  onSubmitVideo,
}: ChangeVideoModalProps) {
  const [newVideoUrl, setNewVideoUrl] = useState('');
  const [resolvedPreview, setResolvedPreview] = useState<any>(null);
  const [isResolving, setIsResolving] = useState(false);
  const [driveStatus, setDriveStatus] = useState<GoogleDriveConnectionStatus | null>(null);
  const [isPickingDrive, setIsPickingDrive] = useState(false);
  const [driveError, setDriveError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setDriveError(null);
    if (!getStoredToken()) {
      setDriveStatus(null);
      return;
    }
    let cancelled = false;
    fetchGoogleDriveStatus()
      .then((status) => {
        if (!cancelled) setDriveStatus(status);
      })
      .catch(() => {
        if (!cancelled) setDriveStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const handleUrlInput = async (url: string) => {
    setNewVideoUrl(url);
    setDriveError(null);
    if (!url.trim()) {
      setResolvedPreview(null);
      return;
    }
    setIsResolving(true);
    try {
      const res = await apiRequest('/api/video/resolve', {
        method: 'POST',
        body: JSON.stringify({ url }),
      });
      setResolvedPreview(res);
    } catch (e) {
      setResolvedPreview(null);
    } finally {
      setIsResolving(false);
    }
  };

  const handleBrowseGoogleDrive = async () => {
    setDriveError(null);
    const apiKey = (process.env.NEXT_PUBLIC_GOOGLE_API_KEY || '').trim();
    const appId = (process.env.NEXT_PUBLIC_GOOGLE_APP_ID || '').trim() || undefined;

    if (!apiKey) {
      setDriveError(
        'Google Picker API key (NEXT_PUBLIC_GOOGLE_API_KEY) is not configured in this build.'
      );
      return;
    }

    setIsPickingDrive(true);
    try {
      const { accessToken } = await fetchGoogleDrivePickerToken();
      const picked = await openGoogleDriveVideoPicker({
        accessToken,
        apiKey,
        appId,
      });

      if (picked.action === 'cancel') {
        return;
      }

      const validated = await validateGoogleDriveFile(picked.fileId);
      setNewVideoUrl(validated.shareUrl);
      const resolved = await apiRequest('/api/video/resolve', {
        method: 'POST',
        body: JSON.stringify({ url: validated.shareUrl }),
      });
      setResolvedPreview({
        ...resolved,
        title: validated.name ? `${validated.name} (${validated.mimeType})` : resolved.title,
      });
    } catch (err: any) {
      setResolvedPreview(null);
      setDriveError(err?.message || 'Unable to select Google Drive video.');
    } finally {
      setIsPickingDrive(false);
    }
  };

  const handleConfirmChangeVideo = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newVideoUrl.trim() || !resolvedPreview?.isSupported) return;
    onSubmitVideo(newVideoUrl);
    setNewVideoUrl('');
    setResolvedPreview(null);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#000000]/85 backdrop-blur-md">
      <div className="cinema-card w-full max-w-lg rounded-2xl border border-[#353535] p-6 shadow-2xl relative overflow-hidden animate-in fade-in zoom-in-95 max-h-[90vh] overflow-y-auto">
        <div className="absolute top-0 left-0 right-0 h-[2px] bg-gradient-to-r from-transparent via-[#D6B56D] to-transparent" />

        <div className="flex items-center justify-between pb-3 border-b border-[#353535] mb-4">
          <h3 className="text-base font-bold text-[#FFFFFF] flex items-center gap-2">
            <Tv className="w-4 h-4 text-[#D6B56D]" />
            Change Theater Video
          </h3>
          <button
            onClick={onClose}
            className="p-1 rounded-lg text-[#777777] hover:text-[#FFFFFF] hover:bg-[#202020] transition-colors cursor-pointer"
            aria-label="Close dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleConfirmChangeVideo} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold text-[#B9B9B9] uppercase tracking-wider mb-1.5">
              New Video or Stream URL
            </label>
            <input
              type="text"
              required
              value={newVideoUrl}
              onChange={(e) => handleUrlInput(e.target.value)}
              placeholder="Paste YouTube, Google Drive, MP4, or HLS .m3u8 link"
              className="w-full px-3.5 py-2.5 rounded-xl bg-[#111111] border border-[#353535] text-[#FFFFFF] placeholder-[#777777] text-sm focus:border-[#D6B56D] outline-none transition-colors"
            />
          </div>

          {driveStatus?.configured && (
            <div className="rounded-xl border border-[#353535] bg-[#111111] p-3 flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2 text-xs text-[#B9B9B9]">
                <HardDrive className="w-4 h-4 text-[#D6B56D] shrink-0" />
                <span>
                  {driveStatus.connected
                    ? 'Select a video directly from your Google Drive'
                    : 'Connect Google Drive in Settings to browse Drive videos'}
                </span>
              </div>
              {driveStatus.connected && (
                <button
                  type="button"
                  onClick={() => void handleBrowseGoogleDrive()}
                  disabled={isPickingDrive}
                  data-testid="browse-google-drive-btn"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#202020] hover:bg-[#2a2a2a] text-[#D6B56D] border border-[#353535] transition-colors cursor-pointer disabled:opacity-50"
                >
                  {isPickingDrive && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{isPickingDrive ? 'Selecting...' : 'Browse Google Drive'}</span>
                </button>
              )}
            </div>
          )}

          {driveError && (
            <div
              role="alert"
              data-testid="drive-picker-error"
              className="p-3 rounded-xl text-xs flex items-center gap-2 bg-red-950/60 border border-red-700/50 text-red-200"
            >
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
              <span>{driveError}</span>
            </div>
          )}

          {isResolving && (
            <p className="text-xs text-[#D6B56D] flex items-center gap-1.5">
              <span className="w-3 h-3 border-2 border-[#D6B56D] border-t-transparent rounded-full animate-spin" />
              Analyzing provider...
            </p>
          )}

          {resolvedPreview && (
            <div
              className={`p-3 rounded-xl text-xs flex items-center gap-2.5 ${
                resolvedPreview.isSupported
                  ? 'bg-emerald-950/60 border border-emerald-700/50 text-emerald-200'
                  : 'bg-red-950/60 border border-red-700/50 text-red-200'
              }`}
            >
              {resolvedPreview.isSupported ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
              )}
              <div>
                <p className="font-bold">
                  {resolvedPreview.provider}: {resolvedPreview.title}
                </p>
                {resolvedPreview.notes && (
                  <p className="text-[11px] opacity-80 mt-0.5">{resolvedPreview.notes}</p>
                )}
              </div>
            </div>
          )}

          <div className="flex items-center justify-end gap-3 pt-3 border-t border-[#353535]">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl text-xs font-semibold text-[#B9B9B9] hover:text-[#FFFFFF] hover:bg-[#202020] transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!resolvedPreview?.isSupported}
              className="px-5 py-2 rounded-xl text-xs font-bold btn-gold-primary disabled:opacity-40 transition-all cursor-pointer"
            >
              Switch Video
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
