export interface AgeStatusLike {
  ageBand?: 'UNVERIFIED' | 'AGE_16_17' | 'AGE_18_PLUS' | string;
  consentStatus?:
    | 'NOT_REQUIRED'
    | 'PENDING_GUARDIAN'
    | 'EMAIL_CONFIRMED_PENDING_VERIFICATION'
    | 'GUARDIAN_VERIFIED'
    | 'WITHDRAWN'
    | string;
}

/**
 * Compute whole-year UTC age from an ISO YYYY-MM-DD date string for client-side UX hints.
 * Authoritative eligibility validation always runs on the backend.
 */
export function computeClientAge(dobStr: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dobStr.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const parsed = new Date(Date.UTC(y, mo - 1, d));
  if (
    parsed.getUTCFullYear() !== y ||
    parsed.getUTCMonth() !== mo - 1 ||
    parsed.getUTCDate() !== d
  ) {
    return null;
  }
  const now = new Date();
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (parsed.getTime() > todayUtc.getTime()) {
    return null;
  }
  let age = todayUtc.getUTCFullYear() - y;
  const mDiff = todayUtc.getUTCMonth() - (mo - 1);
  if (mDiff < 0 || (mDiff === 0 && todayUtc.getUTCDate() < d)) {
    age -= 1;
  }
  return age;
}

export function needsAgeClassification(user?: AgeStatusLike | null): boolean {
  if (!user) return false;
  if (user.consentStatus === 'WITHDRAWN') return false;
  return (user.ageBand || 'UNVERIFIED') === 'UNVERIFIED';
}
