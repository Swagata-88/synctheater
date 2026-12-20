'use client';

import React, { useState, Suspense } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAuth } from '../../context/AuthContext';
import { Navbar } from '../../components/Navbar';
import { IrisEmblem } from '../../components/brand/Logo';
import { UserPlus, AlertCircle, Eye, EyeOff } from 'lucide-react';
import { sanitizeReturnUrl } from '../../lib/api';

function RegisterForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const returnUrl = searchParams.get('returnUrl');
  const safeReturnUrl = sanitizeReturnUrl(returnUrl);
  const { register } = useAuth();
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [dateOfBirth, setDateOfBirth] = useState('');
  const [guardianEmail, setGuardianEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingConsentNotice, setPendingConsentNotice] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  const computeClientAge = (dobStr: string): number | null => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dobStr.trim());
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const now = new Date();
    let age = now.getUTCFullYear() - y;
    const mDiff = now.getUTCMonth() - (mo - 1);
    if (mDiff < 0 || (mDiff === 0 && now.getUTCDate() < d)) age -= 1;
    return age;
  };

  const estimatedAge = dateOfBirth ? computeClientAge(dateOfBirth) : null;
  const isUnder16 = estimatedAge !== null && estimatedAge < 16;
  const isAge16To17 = estimatedAge !== null && estimatedAge >= 16 && estimatedAge < 18;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setPendingConsentNotice(null);

    if (!dateOfBirth) {
      setError('Date of birth is required.');
      return;
    }

    if (isUnder16) {
      setError('You must be at least 16 years old to create a SYNCTHEATER account.');
      return;
    }

    if (isAge16To17 && !guardianEmail.trim()) {
      setError('A parent or guardian email address is required for users aged 16–17.');
      return;
    }

    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    if (password.length < 8) {
      setError('Password must be at least 8 characters long.');
      return;
    }

    setIsLoading(true);
    try {
      const res = await register(
        email,
        username,
        password,
        dateOfBirth,
        isAge16To17 ? guardianEmail.trim() : undefined
      );
      if (res?.user?.consentStatus === 'PENDING_GUARDIAN') {
        setPendingConsentNotice(
          'Your 16–17 account has been created in restricted mode. A notice was sent to your guardian email. Note: clicking that link only confirms email ownership; your account remains restricted from rooms, chat, voice/video, and Google Drive until qualifying guardian identity and relationship verification is available.'
        );
        return;
      }
      if (safeReturnUrl) {
        router.push(safeReturnUrl);
      } else {
        router.push('/dashboard');
      }
    } catch (err: any) {
      setError(err.message || 'Registration failed. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const loginHref = safeReturnUrl
    ? `/login?returnUrl=${encodeURIComponent(safeReturnUrl)}`
    : '/login';

  return (
    <div className="w-full max-w-md">
      <div className="cinema-card p-8 shadow-2xl relative overflow-hidden">
        {/* Subtle top gold accent line */}
        <div className="absolute top-0 left-0 right-0 h-[2px] bg-gradient-to-r from-transparent via-[#D6B56D] to-transparent" />

        <div className="text-center mb-8">
          <div className="flex justify-center mb-4">
            <IrisEmblem size="lg" className="drop-shadow-[0_4px_16px_rgba(214,181,109,0.25)]" />
          </div>
          <h1 className="text-2xl font-extrabold tracking-tight text-[#FFFFFF]">Create Account</h1>
          <p className="text-xs text-[#B9B9B9] mt-1.5">
            {returnUrl ? 'Create an account to join this private theater' : 'Join the private synchronized cinema platform'}
          </p>
        </div>

        {error && (
          <div className="mb-6 p-3.5 rounded-xl bg-red-950/60 border border-red-700/50 text-red-200 text-xs flex items-center gap-2.5">
            <AlertCircle className="w-4 h-4 shrink-0 text-red-400" />
            <span>{error}</span>
          </div>
        )}

        {pendingConsentNotice && (
          <div className="mb-6 p-3.5 rounded-xl bg-amber-950/50 border border-amber-600/50 text-amber-100 text-xs leading-relaxed">
            {pendingConsentNotice}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold text-[#B9B9B9] uppercase tracking-wider mb-1.5">
              Email Address
            </label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="alex@domain.com"
              className="w-full px-4 py-3 rounded-xl bg-[#111111] border border-[#353535] focus:border-[#D6B56D] text-[#FFFFFF] placeholder-[#777777] text-sm outline-none transition-colors"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-[#B9B9B9] uppercase tracking-wider mb-1.5">
              Choose Username
            </label>
            <input
              type="text"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="CinemaFan42"
              className="w-full px-4 py-3 rounded-xl bg-[#111111] border border-[#353535] focus:border-[#D6B56D] text-[#FFFFFF] placeholder-[#777777] text-sm outline-none transition-colors"
            />
          </div>

          <div>
            <label
              htmlFor="register-dob"
              className="block text-xs font-semibold text-[#B9B9B9] uppercase tracking-wider mb-1.5"
            >
              Date of Birth (16+ Required)
            </label>
            <input
              id="register-dob"
              type="date"
              required
              value={dateOfBirth}
              onChange={(e) => setDateOfBirth(e.target.value)}
              className="w-full px-4 py-3 rounded-xl bg-[#111111] border border-[#353535] focus:border-[#D6B56D] text-[#FFFFFF] text-sm outline-none transition-colors"
            />
            <p className="text-[11px] text-[#777777] mt-1">
              Used only on the server to classify eligibility (16–17 or 18+); raw birth date is not stored.
            </p>
          </div>

          {isUnder16 && (
            <div className="p-3 rounded-xl bg-red-950/40 border border-red-700/50 text-red-200 text-xs">
              SYNCTHEATER requires users to be at least 16 years old.
            </div>
          )}

          {isAge16To17 && (
            <div className="space-y-2 p-3.5 rounded-xl bg-[#141414] border border-[#D6B56D]/40">
              <label
                htmlFor="register-guardian-email"
                className="block text-xs font-semibold text-[#D6B56D] uppercase tracking-wider"
              >
                Parent / Guardian Email (Required for Ages 16–17)
              </label>
              <input
                id="register-guardian-email"
                type="email"
                required
                value={guardianEmail}
                onChange={(e) => setGuardianEmail(e.target.value)}
                placeholder="guardian@domain.com"
                className="w-full px-4 py-2.5 rounded-xl bg-[#111111] border border-[#353535] focus:border-[#D6B56D] text-[#FFFFFF] placeholder-[#777777] text-sm outline-none transition-colors"
              />
              <p className="text-[11px] text-[#B9B9B9] leading-relaxed">
                Email confirmation only confirms guardian email ownership and does not legally verify
                adult identity or relationship under Indian law. Accounts for ages 16–17 remain
                restricted until qualifying guardian verification is available.
              </p>
            </div>
          )}

          <div>
            <label className="block text-xs font-semibold text-[#B9B9B9] uppercase tracking-wider mb-1.5">
              Password
            </label>
            <div className="relative">
              <input
                type={showPassword ? 'text' : 'password'}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="At least 8 characters"
                className="w-full px-4 py-3 pr-11 rounded-xl bg-[#111111] border border-[#353535] focus:border-[#D6B56D] text-[#FFFFFF] placeholder-[#777777] text-sm outline-none transition-colors"
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3.5 top-3.5 text-[#777777] hover:text-[#FFFFFF] transition-colors cursor-pointer"
                aria-label="Toggle password visibility"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-[#B9B9B9] uppercase tracking-wider mb-1.5">
              Confirm Password
            </label>
            <input
              type={showPassword ? 'text' : 'password'}
              required
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="••••••••••••"
              className="w-full px-4 py-3 rounded-xl bg-[#111111] border border-[#353535] focus:border-[#D6B56D] text-[#FFFFFF] placeholder-[#777777] text-sm outline-none transition-colors"
            />
          </div>

          <button
            type="submit"
            disabled={isLoading}
            className="w-full mt-2 flex items-center justify-center gap-2 py-3.5 px-4 rounded-xl text-sm font-bold btn-gold-primary disabled:opacity-50 transition-all cursor-pointer"
          >
            {isLoading ? (
              <span className="inline-block w-4 h-4 border-2 border-[#090909]/40 border-t-[#090909] rounded-full animate-spin" />
            ) : (
              <>
                <UserPlus className="w-4 h-4" />
                Complete Registration
              </>
            )}
          </button>
        </form>

        <div className="mt-8 pt-6 border-t border-[#353535] text-center text-xs text-[#B9B9B9]">
          Already have an account?{' '}
          <Link href={loginHref} className="text-[#D6B56D] hover:text-[#F0D89F] font-semibold transition-colors">
            Sign in here
          </Link>
        </div>
      </div>
    </div>
  );
}

export default function RegisterPage() {
  return (
    <div className="min-h-screen flex flex-col bg-[#090909] text-[#FFFFFF]">
      <Navbar />
      <div className="flex-1 flex items-center justify-center px-4 py-12">
        <Suspense fallback={<div className="text-[#B9B9B9] text-sm">Loading registration...</div>}>
          <RegisterForm />
        </Suspense>
      </div>
    </div>
  );
}
