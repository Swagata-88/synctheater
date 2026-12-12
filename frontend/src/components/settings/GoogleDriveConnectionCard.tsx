'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { HardDrive, Link2, Unlink, RefreshCw, CheckCircle2, AlertCircle, Loader2 } from 'lucide-react';
import {
  fetchGoogleDriveStatus,
  connectGoogleDrive,
  disconnectGoogleDrive,
  GoogleDriveConnectionStatus,
} from '../../lib/api';

interface GoogleDriveConnectionCardProps {
  isAuthenticated?: boolean;
  onNavigate?: (url: string) => void;
}

const CALLBACK_FEEDBACK: Record<string, { type: 'success' | 'error'; message: string }> = {
  connected: {
    type: 'success',
    message: 'Google Drive connected successfully.',
  },
  denied: {
    type: 'error',
    message: 'Google Drive authorization was cancelled or denied.',
  },
  not_configured: {
    type: 'error',
    message: 'Google Drive OAuth is not configured on the server.',
  },
  auth_failed: {
    type: 'error',
    message: 'Google Drive authorization failed. Please try again.',
  },
};

export function GoogleDriveConnectionCard({
  isAuthenticated = true,
  onNavigate,
}: GoogleDriveConnectionCardProps) {
  const [status, setStatus] = useState<GoogleDriveConnectionStatus | null>(null);
  const [isLoadingStatus, setIsLoadingStatus] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [isDisconnecting, setIsDisconnecting] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const loadStatus = useCallback(async () => {
    if (!isAuthenticated) return;
    setIsLoadingStatus(true);
    try {
      const data = await fetchGoogleDriveStatus();
      setStatus(data);
    } catch (err: any) {
      setFeedback({
        type: 'error',
        message: err?.message || 'Unable to check Google Drive connection status.',
      });
    } finally {
      setIsLoadingStatus(false);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated) return;

    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const driveParam = params.get('drive');
      if (driveParam) {
        setFeedback(
          CALLBACK_FEEDBACK[driveParam] || {
            type: 'error',
            message: 'Unexpected Google Drive authorization status.',
          }
        );
        params.delete('drive');
        const nextSearch = params.toString();
        const cleanUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
        window.history.replaceState({}, '', cleanUrl);
      }
    }

    void loadStatus();
  }, [isAuthenticated, loadStatus]);

  const handleConnect = async () => {
    setFeedback(null);
    setIsConnecting(true);
    try {
      const res = await connectGoogleDrive();
      if (!res?.authorizationUrl || !res.authorizationUrl.startsWith('https://accounts.google.com/')) {
        throw new Error('Invalid Google authorization URL returned by server.');
      }
      if (onNavigate) {
        onNavigate(res.authorizationUrl);
      } else if (typeof window !== 'undefined') {
        window.location.assign(res.authorizationUrl);
      }
    } catch (err: any) {
      setFeedback({
        type: 'error',
        message: err?.message || 'Failed to initiate Google Drive connection.',
      });
      setIsConnecting(false);
    }
  };

  const handleDisconnect = async () => {
    setFeedback(null);
    setIsDisconnecting(true);
    try {
      await disconnectGoogleDrive();
      setConfirmDisconnect(false);
      setStatus((prev) => ({
        configured: prev?.configured ?? true,
        connected: false,
      }));
      setFeedback({
        type: 'success',
        message: 'Google Drive disconnected.',
      });
    } catch (err: any) {
      setFeedback({
        type: 'error',
        message: err?.message || 'Failed to disconnect Google Drive.',
      });
    } finally {
      setIsDisconnecting(false);
    }
  };

  return (
    <div
      className="cinema-card p-8 border border-[#353535] shadow-2xl relative overflow-hidden mt-6"
      data-testid="google-drive-settings-card"
    >
      <div className="flex items-center justify-between pb-5 border-b border-[#353535] mb-6">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-xl bg-[#202020] border border-[#353535] text-[#D6B56D] flex items-center justify-center">
            <HardDrive className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-lg font-extrabold tracking-tight text-[#FFFFFF]">Google Drive Connection</h2>
            <p className="text-xs text-[#B9B9B9] mt-0.5">
              Authorize your Google Drive account for host-authorized media access
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void loadStatus()}
          disabled={isLoadingStatus || !isAuthenticated}
          data-testid="drive-refresh-status-btn"
          title="Refresh Google Drive status"
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#202020] hover:bg-[#2a2a2a] text-[#B9B9B9] hover:text-[#FFFFFF] border border-[#353535] transition-colors cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoadingStatus ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {feedback && (
        <div
          role="alert"
          data-testid="drive-feedback-banner"
          className={`mb-5 px-4 py-3 rounded-xl border text-xs flex items-center gap-2.5 ${
            feedback.type === 'success'
              ? 'bg-emerald-950/50 border-emerald-700/50 text-emerald-300'
              : 'bg-red-950/50 border-red-700/50 text-red-300'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 shrink-0" />
          )}
          <span>{feedback.message}</span>
        </div>
      )}

      {isLoadingStatus && !status ? (
        <div className="flex items-center gap-2 text-xs text-[#B9B9B9]" data-testid="drive-loading-state">
          <Loader2 className="w-4 h-4 animate-spin text-[#D6B56D]" />
          <span>Checking Google Drive connection status...</span>
        </div>
      ) : status && !status.configured ? (
        <div className="text-xs text-[#B9B9B9] bg-[#111111] border border-[#353535] rounded-xl p-4">
          Google Drive OAuth is not configured on this server.
        </div>
      ) : status?.connected ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4 bg-[#111111] border border-[#353535] rounded-xl p-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span
                  data-testid="drive-status-badge"
                  className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-950/60 text-emerald-300 border border-emerald-700/50"
                >
                  <CheckCircle2 className="w-3 h-3" />
                  Connected
                </span>
              </div>
              {status.scope && (
                <p className="text-[11px] text-[#B9B9B9] font-mono break-all" data-testid="drive-scope-text">
                  Scope: {status.scope}
                </p>
              )}
            </div>

            {!confirmDisconnect && (
              <button
                type="button"
                onClick={() => setConfirmDisconnect(true)}
                disabled={isDisconnecting}
                data-testid="drive-disconnect-btn"
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold bg-[#202020] hover:bg-red-950/60 text-red-300 border border-[#353535] hover:border-red-700/50 transition-colors cursor-pointer disabled:opacity-50"
              >
                <Unlink className="w-3.5 h-3.5" />
                <span>Disconnect</span>
              </button>
            )}
          </div>

          {confirmDisconnect && (
            <div
              data-testid="drive-disconnect-confirm"
              className="bg-red-950/30 border border-red-700/40 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3"
            >
              <p className="text-xs text-red-200">
                Disconnect Google Drive? You will need to re-authorize to use Drive streaming.
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmDisconnect(false)}
                  disabled={isDisconnecting}
                  data-testid="drive-disconnect-cancel-btn"
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#202020] text-[#B9B9B9] hover:text-[#FFFFFF] border border-[#353535] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleDisconnect()}
                  disabled={isDisconnecting}
                  data-testid="drive-disconnect-confirm-btn"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-red-600 hover:bg-red-500 text-white cursor-pointer disabled:opacity-50"
                >
                  {isDisconnecting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Confirm Disconnect</span>
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-4 bg-[#111111] border border-[#353535] rounded-xl p-4">
          <div className="space-y-1">
            <span
              data-testid="drive-status-badge"
              className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-[#202020] text-[#B9B9B9] border border-[#353535]"
            >
              Not Connected
            </span>
            <p className="text-xs text-[#B9B9B9]">
              Connect your Google Drive account to enable host-authorized Drive features.
            </p>
          </div>

          <button
            type="button"
            onClick={() => void handleConnect()}
            disabled={isConnecting || !isAuthenticated}
            data-testid="drive-connect-btn"
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-bold btn-gold-primary transition-all cursor-pointer disabled:opacity-50"
          >
            {isConnecting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Link2 className="w-4 h-4" />}
            <span>{isConnecting ? 'Redirecting...' : 'Connect Google Drive'}</span>
          </button>
        </div>
      )}
    </div>
  );
}
