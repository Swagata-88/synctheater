'use client';

import React, { useEffect, useState, Suspense } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Navbar } from '../../components/Navbar';
import { apiRequest } from '../../lib/api';
import { AlertCircle, CheckCircle2, ShieldAlert, Loader2 } from 'lucide-react';

function GuardianConsentContent() {
  const searchParams = useSearchParams();
  const action = searchParams.get('action') || '';
  const token = searchParams.get('token') || '';

  const [status, setStatus] = useState<'idle' | 'loading' | 'success' | 'error'>('idle');
  const [message, setMessage] = useState<string>('');
  const [detail, setDetail] = useState<string>('');

  useEffect(() => {
    if (!token || (action !== 'confirm-email' && action !== 'withdraw')) {
      setStatus('error');
      setMessage('Invalid or incomplete guardian consent link.');
      return;
    }

    let cancelled = false;
    const run = async () => {
      setStatus('loading');
      try {
        const endpoint =
          action === 'withdraw'
            ? '/api/auth/guardian-consent/withdraw'
            : '/api/auth/guardian-consent/confirm-email';
        const res = await apiRequest<{
          success: boolean;
          message: string;
          consentStatus?: string;
        }>(endpoint, {
          method: 'POST',
          body: JSON.stringify({ token }),
        });
        if (cancelled) return;
        setStatus('success');
        setMessage(res.message);
        if (action === 'confirm-email') {
          setDetail(
            'Email ownership confirmation alone does not satisfy verifiable parental consent under India’s DPDP Act, 2023. The 16–17 account remains restricted until a qualifying adult-identity and relationship verification provider is integrated.'
          );
        } else {
          setDetail(
            'Access to private rooms, chat, voice/video, and Google Drive has been restricted, and any stored Google Drive OAuth tokens for the account have been revoked.'
          );
        }
      } catch (err: any) {
        if (cancelled) return;
        setStatus('error');
        setMessage(err.message || 'Unable to process guardian consent request.');
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [action, token]);

  return (
    <div className="w-full max-w-lg cinema-card p-8 shadow-2xl space-y-5">
      <h1 className="text-2xl font-extrabold text-[#FFFFFF]">
        {action === 'withdraw'
          ? 'Guardian Consent Withdrawal'
          : 'Guardian Email Ownership Confirmation'}
      </h1>

      {status === 'loading' && (
        <div className="flex items-center gap-3 text-sm text-[#B9B9B9]">
          <Loader2 className="w-4 h-4 animate-spin text-[#D6B56D]" />
          <span>Processing request...</span>
        </div>
      )}

      {status === 'success' && (
        <div className="space-y-4">
          <div className="p-4 rounded-xl bg-emerald-950/50 border border-emerald-700/50 text-emerald-200 text-sm flex items-start gap-2.5">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-400" />
            <span>{message}</span>
          </div>
          {detail && (
            <div className="p-4 rounded-xl bg-[#141414] border border-[#353535] text-xs text-[#B9B9B9] leading-relaxed flex items-start gap-2.5">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-[#D6B56D]" />
              <span>{detail}</span>
            </div>
          )}
        </div>
      )}

      {status === 'error' && (
        <div className="p-4 rounded-xl bg-red-950/50 border border-red-700/50 text-red-200 text-sm flex items-start gap-2.5">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
          <span>{message}</span>
        </div>
      )}

      <div className="pt-4 border-t border-[#353535] flex items-center justify-between text-xs text-[#B9B9B9]">
        <Link href="/privacy-policy" className="text-[#D6B56D] hover:underline">
          Privacy Policy
        </Link>
        <Link href="/" className="hover:text-[#FFFFFF] transition-colors">
          Return to Home
        </Link>
      </div>
    </div>
  );
}

export default function GuardianConsentPage() {
  return (
    <div className="min-h-screen flex flex-col bg-[#090909] text-[#FFFFFF]">
      <Navbar />
      <main className="flex-1 flex items-center justify-center px-4 py-12">
        <Suspense fallback={<div className="text-sm text-[#B9B9B9]">Loading...</div>}>
          <GuardianConsentContent />
        </Suspense>
      </main>
    </div>
  );
}
