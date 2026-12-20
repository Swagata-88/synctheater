import crypto from 'crypto';
import { AgeBand, ConsentStatus, User } from '../../database/types';

export const MINIMUM_AGE_YEARS = 16;
export const ADULT_AGE_YEARS = 18;

export class AgeEligibilityError extends Error {
  constructor(
    public readonly code:
      | 'AGE_REQUIRED'
      | 'INVALID_DATE_OF_BIRTH'
      | 'AGE_REQUIREMENT_NOT_MET'
      | 'GUARDIAN_EMAIL_REQUIRED'
      | 'GUARDIAN_EMAIL_INVALID'
      | 'AGE_ALREADY_CLASSIFIED'
      | 'GUARDIAN_CONSENT_WITHDRAWN',
    message: string,
    public readonly statusCode: number = 400
  ) {
    super(message);
    this.name = 'AgeEligibilityError';
  }
}

/**
 * Pluggable interface for future Rule 10 (DPDP Rules, 2025) verifiable adult-identity
 * and guardian-relationship verification providers (e.g., authorized virtual-token issuers).
 * Email ownership confirmation alone does NOT implement or satisfy this interface.
 */
export interface GuardianVerificationProvider {
  readonly providerId: string;
  verifyGuardianIdentityAndRelationship(input: {
    userId: string;
    consentId: string;
    providerAssertion: unknown;
  }): Promise<{
    verified: boolean;
    providerRef?: string;
  }>;
}

/**
 * Parses a YYYY-MM-DD date string strictly in UTC, calculates whole years elapsed,
 * and classifies into AGE_16_17 or AGE_18_PLUS while rejecting < 16.
 * Raw dateOfBirth must not be persisted after classification.
 */
export function classifyDateOfBirth(
  dateOfBirth: string,
  now: Date = new Date()
): { ageYears: number; ageBand: Exclude<AgeBand, 'UNVERIFIED'> } {
  if (typeof dateOfBirth !== 'string' || !dateOfBirth.trim()) {
    throw new AgeEligibilityError('AGE_REQUIRED', 'Date of birth is required.', 400);
  }

  const trimmed = dateOfBirth.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    throw new AgeEligibilityError(
      'INVALID_DATE_OF_BIRTH',
      'Date of birth must be a valid date in YYYY-MM-DD format.',
      400
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) {
    throw new AgeEligibilityError(
      'INVALID_DATE_OF_BIRTH',
      'Please enter a valid date of birth.',
      400
    );
  }

  const dob = new Date(Date.UTC(year, month - 1, day));
  if (
    dob.getUTCFullYear() !== year ||
    dob.getUTCMonth() !== month - 1 ||
    dob.getUTCDate() !== day
  ) {
    throw new AgeEligibilityError(
      'INVALID_DATE_OF_BIRTH',
      'Please enter a valid calendar date of birth.',
      400
    );
  }

  const todayUtc = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  );
  if (dob.getTime() > todayUtc.getTime()) {
    throw new AgeEligibilityError(
      'INVALID_DATE_OF_BIRTH',
      'Date of birth cannot be in the future.',
      400
    );
  }

  let ageYears = todayUtc.getUTCFullYear() - year;
  const monthDiff = todayUtc.getUTCMonth() - (month - 1);
  if (monthDiff < 0 || (monthDiff === 0 && todayUtc.getUTCDate() < day)) {
    ageYears -= 1;
  }

  if (ageYears < MINIMUM_AGE_YEARS) {
    throw new AgeEligibilityError(
      'AGE_REQUIREMENT_NOT_MET',
      'You must be at least 16 years old to create a SYNCTHEATER account.',
      403
    );
  }

  return {
    ageYears,
    ageBand: ageYears < ADULT_AGE_YEARS ? 'AGE_16_17' : 'AGE_18_PLUS',
  };
}

export function hashConsentValue(raw: string): string {
  return crypto.createHash('sha256').update(raw.trim()).digest('hex');
}

export function isAccountRestrictedForConsent(
  user: Pick<User, 'ageBand' | 'consentStatus'> | null | undefined
): boolean {
  if (!user) return false;
  const status: ConsentStatus = user.consentStatus || 'NOT_REQUIRED';
  if (
    status === 'PENDING_GUARDIAN' ||
    status === 'EMAIL_CONFIRMED_PENDING_VERIFICATION' ||
    status === 'WITHDRAWN'
  ) {
    return true;
  }
  const ageBand: AgeBand = user.ageBand || 'UNVERIFIED';
  if (ageBand === 'UNVERIFIED') {
    return true;
  }
  if (ageBand === 'AGE_16_17' && status !== 'GUARDIAN_VERIFIED') {
    return true;
  }
  return false;
}

export function getConsentRestrictionDetails(
  user: Pick<User, 'ageBand' | 'consentStatus'>
): {
  code: 'GUARDIAN_CONSENT_WITHDRAWN' | 'AGE_CLASSIFICATION_REQUIRED' | 'GUARDIAN_CONSENT_REQUIRED';
  message: string;
} {
  if (user.consentStatus === 'WITHDRAWN') {
    return {
      code: 'GUARDIAN_CONSENT_WITHDRAWN',
      message: 'Access denied: Guardian consent has been withdrawn for this account.',
    };
  }
  if ((user.ageBand || 'UNVERIFIED') === 'UNVERIFIED') {
    return {
      code: 'AGE_CLASSIFICATION_REQUIRED',
      message:
        'Age classification required: Please submit your date of birth to verify eligibility before accessing rooms, media, or Google Drive.',
    };
  }
  return {
    code: 'GUARDIAN_CONSENT_REQUIRED',
    message:
      'Access restricted: Accounts for users aged 16–17 require qualifying guardian verification before accessing rooms, media, or Google Drive.',
  };
}
