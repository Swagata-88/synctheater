'use client';

import React, { useState } from 'react';
import { ShieldCheck, AlertCircle, CheckCircle2, Clock } from 'lucide-react';
import { useAuth, User } from '../../context/AuthContext';
import { classifyAccountAge } from '../../lib/api';
import { computeClientAge, needsAgeClassification } from '../../lib/age';

interface AgeVerificationCardProps {
  /** Show a compact status card even when the account is already verified (e.g. on Profile). */
  showVerifiedStatus?: boolean;
  /** Optional callback invoked after backend classification succeeds and auth state refreshes. */
  onVerified?: (updatedUser: User) => void;
  /** Optional compact styling for modals. */
  compact?: boolean;
}

export function AgeVerificationCard({
  showVerifiedStatus = false,
  onVerified,
  compact = false,
}: AgeVerificationCardProps) {
  const { user, refreshUser } = useAuth();
  const [dateOfBirth, setDateOfBirth] = useState('');
  const [guardianEmail, setGuardianEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [successNotice, setSuccessNotice] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  if (!user) return null;

  const isUnverified = needsAgeClassification(user);
  const isWithdrawn = user.consentStatus === 'WITHDRAWN';
  const isPendingGuardian =
    user.consentStatus === 'PENDING_GUARDIAN' ||
    user.consentStatus === 'EMAIL_CONFIRMED_PENDING_VERIFICATION';

  const estimatedAge = dateOfBirth ? computeClientAge(dateOfBirth) : null;
  const isUnder16 = estimatedAge !== null && estimatedAge < 16;
  const isAge16To17 = estimatedAge !== null && estimatedAge >= 16 && estimatedAge < 18;

  if (!isUnverified && !isPendingGuardian && !isWithdrawn) {
    if (!showVerifiedStatus) return null;
    return (
      <div
        className={`${compact ? 'p-3.5' : 'p-4'} rounded-xl bg-emerald-950/30 border border-emerald-700/40 text-emerald-200 text-xs flex items-center gap-2.5`}
        data-testid="age-verified-badge"
      >
        <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
        <span>
          Age eligibility verified ({user.ageBand === 'AGE_16_17' ? '16–17, Guardian Verified' : '18+'}).
          Raw date of birth is not retained.
        </span>
      </div>
    );
  }

  if (isWithdrawn) {
    return (
      <div
        className={`${compact ? 'p-3.5' : 'p-4'} rounded-xl bg-red-950/50 border border-red-700/50 text-red-200 text-xs flex items-start gap-2.5`}
      >
        <AlertCircle className="w-4 h-4 shrink-0 text-red-400 mt-0.5" />
        <span>
          Access restricted: Guardian consent has been withdrawn for this account. Rooms, media, and Google Drive access are disabled.
        </span>
      </div>
    );
  }

  if (isPendingGuardian) {
    return (
      <div
        className={`${compact ? 'p-3.5' : 'p-4'} rounded-xl bg-[#1a1610] border border-[#D6B56D]/40 text-[#E5D3A8] text-xs flex items-start gap-2.5`}
      >
        <Clock className="w-4 h-4 shrink-0 text-[#D6B56D] mt-0.5" />
        <span>
          Account restricted (Ages 16–17): Qualifying guardian verification is required before creating or joining rooms, streaming media, or connecting Google Drive.
        </span>
      </div>
    );
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccessNotice(null);

    if (!dateOfBirth) {
      setError('Date of birth is required.');
      return;
    }

    if (isUnder16) {
      setError('You must be at least 16 years old to use SYNCTHEATER.');
      return;
    }

    if (isAge16To17 && !guardianEmail.trim()) {
      setError('A parent or guardian email address is required for users aged 16–17.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await classifyAccountAge(
        dateOfBirth,
        isAge16To17 ? guardianEmail.trim() : undefined
      );
      await refreshUser();
      setSuccessNotice(res.message || 'Age classification completed.');
      setDateOfBirth('');
      setGuardianEmail('');
      onVerified?.(res.user);
    } catch (err: any) {
      setError(err.message || 'Age verification failed.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className={`${compact ? 'p-4' : 'p-5'} rounded-xl bg-[#161410] border border-[#D6B56D]/50 space-y-3`}
      data-testid="age-verification-card"
    >
      <div className="flex items-start gap-2.5">
        <ShieldCheck className="w-5 h-5 shrink-0 text-[#D6B56D] mt-0.5" />
        <div>
          <h3 className="text-sm font-bold text-[#FFFFFF]">
            Age Eligibility Verification Required (16+)
          </h3>
          <p className="text-xs text-[#B9B9B9] mt-0.5">
            Please submit your date of birth to verify eligibility before accessing rooms, media, or Google Drive.
          </p>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-red-950/60 border border-red-700/50 text-red-200 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 text-red-400" />
          <span>{error}</span>
        </div>
      )}

      {successNotice && (
        <div className="p-3 rounded-lg bg-emerald-950/60 border border-emerald-700/50 text-emerald-200 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
          <span>{successNotice}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-3">
        <div>
          <label
            htmlFor="classify-dob"
            className="block text-[11px] font-semibold text-[#B9B9B9] uppercase tracking-wider mb-1"
          >
            Date of Birth (16+ Required)
          </label>
          <input
            id="classify-dob"
            type="date"
            required
            value={dateOfBirth}
            onChange={(e) => setDateOfBirth(e.target.value)}
            className="w-full px-3.5 py-2.5 rounded-xl bg-[#111111] border border-[#353535] focus:border-[#D6B56D] text-[#FFFFFF] text-xs outline-none transition-colors"
          />
          <p className="text-[11px] text-[#777777] mt-1">
            Used only on the server to classify eligibility (16–17 or 18+); raw birth date is not stored.
          </p>
        </div>

        {isUnder16 && (
          <div className="p-2.5 rounded-lg bg-red-950/40 border border-red-700/50 text-red-200 text-xs">
            SYNCTHEATER requires users to be at least 16 years old.
          </div>
        )}

        {isAge16To17 && (
          <div className="space-y-1.5 p-3 rounded-xl bg-[#111111] border border-[#D6B56D]/40">
            <label
              htmlFor="classify-guardian-email"
              className="block text-[11px] font-semibold text-[#D6B56D] uppercase tracking-wider"
            >
              Parent / Guardian Email (Required for Ages 16–17)
            </label>
            <input
              id="classify-guardian-email"
              type="email"
              required
              value={guardianEmail}
              onChange={(e) => setGuardianEmail(e.target.value)}
              placeholder="guardian@domain.com"
              className="w-full px-3.5 py-2 rounded-xl bg-[#090909] border border-[#353535] focus:border-[#D6B56D] text-[#FFFFFF] placeholder-[#777777] text-xs outline-none transition-colors"
            />
            <p className="text-[11px] text-[#B9B9B9] leading-relaxed">
              Accounts for ages 16–17 remain restricted until qualifying guardian verification is completed.
            </p>
          </div>
        )}

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={isSubmitting || isUnder16}
            className="px-4 py-2 rounded-xl text-xs font-bold btn-gold-primary disabled:opacity-50 transition-all cursor-pointer"
          >
            {isSubmitting ? 'Verifying...' : 'Verify Age Eligibility'}
          </button>
        </div>
      </form>
    </div>
  );
}
