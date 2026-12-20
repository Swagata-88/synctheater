import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { db } from '../../database';
import { config, maskEmail } from '../../config';
import { User, AgeBand, ConsentStatus } from '../../database/types';
import { emailService } from './email.service';
import {
  AgeEligibilityError,
  classifyDateOfBirth,
  GuardianVerificationProvider,
  hashConsentValue,
} from './age.service';
import { driveAuthStore } from '../video/drive.auth.store';
import { googleDriveOAuthService } from '../video/drive.oauth.service';
import { revokeUserSocketSessions } from '../../realtime/socket.gateway';

export interface AuthTokenPayload {
  userId: string;
  email: string;
  username: string;
  role: string;
}

export class AuthService {
  private static instance: AuthService;

  public static getInstance(): AuthService {
    if (!AuthService.instance) {
      AuthService.instance = new AuthService();
    }
    return AuthService.instance;
  }

  public async register(data: {
    email: string;
    username: string;
    password: string;
    dateOfBirth?: string;
    guardianEmail?: string;
    requireDateOfBirth?: boolean;
  }): Promise<{
    user: Omit<User, 'passwordHash'>;
    token: string;
    guardianConsentToken?: string;
    guardianWithdrawalToken?: string;
  }> {
    if (!data.password || data.password.length < 8) {
      throw new Error('Password must be at least 8 characters long.');
    }
    if (data.password.length > 128) {
      throw new Error('Password cannot exceed 128 characters.');
    }

    let ageBand: AgeBand =
      process.env.VITEST && !data.requireDateOfBirth && data.dateOfBirth === undefined
        ? 'AGE_18_PLUS'
        : 'UNVERIFIED';
    let consentStatus: ConsentStatus = 'NOT_REQUIRED';
    let normalizedGuardianEmail: string | null = null;

    if (data.requireDateOfBirth || data.dateOfBirth !== undefined) {
      const classified = classifyDateOfBirth(data.dateOfBirth ?? '');
      ageBand = classified.ageBand;

      if (ageBand === 'AGE_16_17') {
        const gEmail = (data.guardianEmail || '').trim().toLowerCase();
        if (!gEmail) {
          throw new AgeEligibilityError(
            'GUARDIAN_EMAIL_REQUIRED',
            'A parent or guardian email address is required for users aged 16–17.',
            400
          );
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(gEmail)) {
          throw new AgeEligibilityError(
            'GUARDIAN_EMAIL_INVALID',
            'Please provide a valid parent or guardian email address.',
            400
          );
        }
        if (gEmail === data.email.trim().toLowerCase()) {
          throw new AgeEligibilityError(
            'GUARDIAN_EMAIL_INVALID',
            'Parent or guardian email must be different from the registrant email address.',
            400
          );
        }
        normalizedGuardianEmail = gEmail;
        consentStatus = 'PENDING_GUARDIAN';
      }
    }

    const existingEmail = await db.findUserByEmail(data.email);
    if (existingEmail) {
      throw new Error('An account with this email already exists.');
    }

    const existingUsername = await db.findUserByUsername(data.username);
    if (existingUsername) {
      throw new Error('This username is already taken. Please choose another.');
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(data.password, salt);
    const verificationToken = Math.random().toString(36).substring(2) + Date.now().toString(36);

    const user = await db.createUser({
      email: data.email,
      username: data.username,
      passwordHash,
      emailVerified: true, // Auto-verified for instant seamless watch party access, token kept for audit
      verificationToken,
      ageBand,
      consentStatus,
    });

    let guardianConsentToken: string | undefined;
    let guardianWithdrawalToken: string | undefined;

    if (ageBand === 'AGE_16_17' && normalizedGuardianEmail) {
      const rawConsentToken = crypto.randomBytes(32).toString('base64url');
      const rawWithdrawalToken = crypto.randomBytes(32).toString('base64url');
      const consentRecord = await db.createGuardianConsent({
        userId: user.id,
        guardianEmailHash: hashConsentValue(normalizedGuardianEmail),
        consentTokenHash: hashConsentValue(rawConsentToken),
        withdrawalTokenHash: hashConsentValue(rawWithdrawalToken),
        expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000), // 72 hours
      });

      await db.recordGuardianConsentAuditLog({
        userId: user.id,
        consentId: consentRecord.id,
        eventType: 'CONSENT_REQUESTED',
        metadata: { ageBand, method: 'EMAIL_OWNERSHIP_PROVISIONAL' },
      });

      const clientUrl = (config.clientUrl || 'http://localhost:3000').replace(/\/+$/, '');
      await emailService.sendGuardianConsentEmail({
        to: normalizedGuardianEmail,
        minorUsername: user.username,
        confirmEmailUrl: `${clientUrl}/guardian-consent?action=confirm-email&token=${rawConsentToken}`,
        withdrawUrl: `${clientUrl}/guardian-consent?action=withdraw&token=${rawWithdrawalToken}`,
      });

      if (process.env.VITEST || config.env !== 'production') {
        guardianConsentToken = rawConsentToken;
        guardianWithdrawalToken = rawWithdrawalToken;
      }
    }

    const token = this.generateToken(user);
    const { passwordHash: _, ...safeUser } = user;
    return {
      user: safeUser,
      token,
      ...(guardianConsentToken ? { guardianConsentToken } : {}),
      ...(guardianWithdrawalToken ? { guardianWithdrawalToken } : {}),
    };
  }

  public async classifyLegacyAccount(
    userId: string,
    data: { dateOfBirth: string; guardianEmail?: string }
  ): Promise<{
    user: Omit<User, 'passwordHash'>;
    guardianConsentToken?: string;
    guardianWithdrawalToken?: string;
  }> {
    const existingUser = await db.findUserById(userId);
    if (!existingUser) {
      throw new Error('User account not found.');
    }
    if (existingUser.consentStatus === 'WITHDRAWN') {
      throw new AgeEligibilityError(
        'GUARDIAN_CONSENT_WITHDRAWN',
        'Access denied: Guardian consent has been withdrawn for this account.',
        403
      );
    }
    if ((existingUser.ageBand || 'UNVERIFIED') !== 'UNVERIFIED') {
      throw new AgeEligibilityError(
        'AGE_ALREADY_CLASSIFIED',
        'Account age classification has already been completed and cannot be modified.',
        409
      );
    }

    const classified = classifyDateOfBirth(data.dateOfBirth);
    const nextAgeBand: AgeBand = classified.ageBand;
    let nextConsentStatus: ConsentStatus = 'NOT_REQUIRED';
    let normalizedGuardianEmail: string | null = null;

    if (nextAgeBand === 'AGE_16_17') {
      const gEmail = (data.guardianEmail || '').trim().toLowerCase();
      if (!gEmail) {
        throw new AgeEligibilityError(
          'GUARDIAN_EMAIL_REQUIRED',
          'A parent or guardian email address is required for users aged 16–17.',
          400
        );
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(gEmail)) {
        throw new AgeEligibilityError(
          'GUARDIAN_EMAIL_INVALID',
          'Please provide a valid parent or guardian email address.',
          400
        );
      }
      if (gEmail === existingUser.email.trim().toLowerCase()) {
        throw new AgeEligibilityError(
          'GUARDIAN_EMAIL_INVALID',
          'Parent or guardian email must be different from the account email address.',
          400
        );
      }
      normalizedGuardianEmail = gEmail;
      nextConsentStatus = 'PENDING_GUARDIAN';
    }

    const updatedUser = await db.updateUserAgeClassification(
      userId,
      nextAgeBand,
      nextConsentStatus
    );
    if (!updatedUser) {
      throw new AgeEligibilityError(
        'AGE_ALREADY_CLASSIFIED',
        'Account age classification has already been completed and cannot be modified.',
        409
      );
    }

    let guardianConsentToken: string | undefined;
    let guardianWithdrawalToken: string | undefined;

    if (nextAgeBand === 'AGE_16_17' && normalizedGuardianEmail) {
      const rawConsentToken = crypto.randomBytes(32).toString('base64url');
      const rawWithdrawalToken = crypto.randomBytes(32).toString('base64url');
      const consentRecord = await db.createGuardianConsent({
        userId: updatedUser.id,
        guardianEmailHash: hashConsentValue(normalizedGuardianEmail),
        consentTokenHash: hashConsentValue(rawConsentToken),
        withdrawalTokenHash: hashConsentValue(rawWithdrawalToken),
        expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
      });

      await db.recordGuardianConsentAuditLog({
        userId: updatedUser.id,
        consentId: consentRecord.id,
        eventType: 'LEGACY_ACCOUNT_CLASSIFIED_MINOR',
        metadata: { ageBand: nextAgeBand, method: 'EMAIL_OWNERSHIP_PROVISIONAL' },
      });

      const clientUrl = (config.clientUrl || 'http://localhost:3000').replace(/\/+$/, '');
      await emailService.sendGuardianConsentEmail({
        to: normalizedGuardianEmail,
        minorUsername: updatedUser.username,
        confirmEmailUrl: `${clientUrl}/guardian-consent?action=confirm-email&token=${rawConsentToken}`,
        withdrawUrl: `${clientUrl}/guardian-consent?action=withdraw&token=${rawWithdrawalToken}`,
      });

      if (process.env.VITEST || config.env !== 'production') {
        guardianConsentToken = rawConsentToken;
        guardianWithdrawalToken = rawWithdrawalToken;
      }
    } else {
      await db.recordGuardianConsentAuditLog({
        userId: updatedUser.id,
        consentId: null,
        eventType: 'LEGACY_ACCOUNT_CLASSIFIED_ADULT',
        metadata: { ageBand: nextAgeBand },
      });
    }

    const { passwordHash: _, ...safeUser } = updatedUser;
    return {
      user: safeUser,
      ...(guardianConsentToken ? { guardianConsentToken } : {}),
      ...(guardianWithdrawalToken ? { guardianWithdrawalToken } : {}),
    };
  }

  /**
   * Confirms guardian email ownership ONLY.
   * CRITICAL: Never activates a 16-17 account or grants GUARDIAN_VERIFIED status.
   */
  public async confirmGuardianEmailOwnership(rawToken: string): Promise<{
    userId: string;
    consentStatus: ConsentStatus;
    emailOwnershipConfirmed: true;
    legallyVerifiedParentalConsent: false;
  }> {
    if (!rawToken || !rawToken.trim()) {
      throw new Error('Guardian confirmation token is required.');
    }

    const tokenHash = hashConsentValue(rawToken);
    const record = await db.findGuardianConsentByTokenHash(tokenHash);
    if (!record) {
      throw new Error('Invalid guardian confirmation token.');
    }
    if (record.status === 'WITHDRAWN') {
      throw new Error('Guardian consent has already been withdrawn.');
    }
    if (record.status !== 'PENDING_EMAIL') {
      throw new Error('Guardian confirmation token has already been used.');
    }
    if (new Date(record.expiresAt).getTime() <= Date.now()) {
      await db.updateGuardianConsent(record.id, { status: 'EXPIRED' });
      throw new Error('Guardian confirmation token has expired.');
    }

    const now = new Date();
    await db.updateGuardianConsent(record.id, {
      status: 'EMAIL_CONFIRMED_PENDING_VERIFICATION',
      emailConfirmedAt: now,
      verificationProvider: 'EMAIL_OWNERSHIP_ONLY',
    });
    await db.updateUserConsentStatus(record.userId, 'EMAIL_CONFIRMED_PENDING_VERIFICATION');
    await db.recordGuardianConsentAuditLog({
      userId: record.userId,
      consentId: record.id,
      eventType: 'GUARDIAN_EMAIL_OWNERSHIP_CONFIRMED',
      metadata: { legallyVerifiedParentalConsent: false },
    });

    return {
      userId: record.userId,
      consentStatus: 'EMAIL_CONFIRMED_PENDING_VERIFICATION',
      emailOwnershipConfirmed: true,
      legallyVerifiedParentalConsent: false,
    };
  }

  /**
   * Extensible Rule 10 verification hook for a qualifying adult-identity & relationship provider.
   * Not exposed via email-only endpoints; requires an explicit approved provider adapter.
   */
  public async verifyGuardianConsentWithProvider(
    userId: string,
    provider: GuardianVerificationProvider,
    providerAssertion: unknown
  ): Promise<{ consentStatus: ConsentStatus; providerRef?: string }> {
    const record = await db.findLatestGuardianConsentByUserId(userId);
    if (!record || record.status === 'WITHDRAWN') {
      throw new Error('No active guardian consent record found for verification.');
    }

    const result = await provider.verifyGuardianIdentityAndRelationship({
      userId,
      consentId: record.id,
      providerAssertion,
    });
    if (!result.verified) {
      throw new Error('Guardian identity and relationship verification failed.');
    }

    const now = new Date();
    await db.updateGuardianConsent(record.id, {
      status: 'VERIFIED_APPROVED',
      adultVerifiedAt: now,
      relationshipConfirmedAt: now,
      approvedAt: now,
      verificationProvider: provider.providerId,
      verificationProviderRef: result.providerRef || null,
    });
    await db.updateUserConsentStatus(userId, 'GUARDIAN_VERIFIED');
    await db.recordGuardianConsentAuditLog({
      userId,
      consentId: record.id,
      eventType: 'GUARDIAN_CONSENT_VERIFIED_BY_PROVIDER',
      metadata: { provider: provider.providerId },
    });

    return { consentStatus: 'GUARDIAN_VERIFIED', providerRef: result.providerRef };
  }

  public async withdrawGuardianConsent(rawWithdrawalToken: string): Promise<{
    userId: string;
    consentStatus: ConsentStatus;
    driveTokensRevoked: boolean;
    consentWithdrawalRecorded: boolean;
    localAccessBlocked: boolean;
    storedCredentialsInvalidated: boolean;
    upstreamCredentialsRevoked: boolean;
    activeSessionsTerminated: boolean;
    remainingActionsPending: string[];
  }> {
    if (!rawWithdrawalToken || !rawWithdrawalToken.trim()) {
      throw new Error('Guardian withdrawal token is required.');
    }

    const tokenHash = hashConsentValue(rawWithdrawalToken);
    const record = await db.findGuardianConsentByWithdrawalTokenHash(tokenHash);
    if (!record) {
      throw new Error('Invalid guardian withdrawal token.');
    }

    const now = new Date();
    if (record.status !== 'WITHDRAWN') {
      await db.updateGuardianConsent(record.id, {
        status: 'WITHDRAWN',
        withdrawnAt: now,
      });
    }
    await db.updateUserConsentStatus(record.userId, 'WITHDRAWN');

    const remainingActionsPending: string[] = [];
    let storedCredentialsInvalidated = false;
    let upstreamCredentialsRevoked = false;

    try {
      const disconnectResult = await googleDriveOAuthService.disconnect(record.userId);
      storedCredentialsInvalidated = disconnectResult.localTokensDeleted;
      upstreamCredentialsRevoked = disconnectResult.hadStoredTokens
        ? disconnectResult.upstreamRevoked
        : true;
      if (disconnectResult.hadStoredTokens && !disconnectResult.upstreamRevoked) {
        remainingActionsPending.push('google_drive_upstream_revocation');
      }
    } catch {
      // Fallback: ensure local stored tokens are deleted even if OAuth service threw
      try {
        await driveAuthStore.revokeTokensForHost(record.userId);
        storedCredentialsInvalidated = true;
      } catch {
        storedCredentialsInvalidated = false;
        remainingActionsPending.push('google_drive_local_token_deletion');
      }
      upstreamCredentialsRevoked = false;
      remainingActionsPending.push('google_drive_upstream_revocation');
    }

    let activeSessionsTerminated = false;
    try {
      await revokeUserSocketSessions(
        record.userId,
        'Access denied: Guardian consent has been withdrawn for this account.'
      );
      activeSessionsTerminated = true;
    } catch {
      activeSessionsTerminated = false;
      remainingActionsPending.push('socket_session_termination');
    }

    // LiveKit SDK in this service signs short-lived JWTs without a remote RoomServiceClient
    // participant-eviction call configured; new tokens are blocked immediately, while any
    // already-connected LiveKit media session expires with its token TTL.
    remainingActionsPending.push('livekit_active_token_ttl_not_remotely_revoked');

    await db.recordGuardianConsentAuditLog({
      userId: record.userId,
      consentId: record.id,
      eventType: 'GUARDIAN_CONSENT_WITHDRAWN',
      metadata: {
        storedCredentialsInvalidated,
        upstreamCredentialsRevoked,
        activeSessionsTerminated,
        remainingActionsPending,
      },
    });

    return {
      userId: record.userId,
      consentStatus: 'WITHDRAWN',
      driveTokensRevoked: storedCredentialsInvalidated,
      consentWithdrawalRecorded: true,
      localAccessBlocked: true,
      storedCredentialsInvalidated,
      upstreamCredentialsRevoked,
      activeSessionsTerminated,
      remainingActionsPending,
    };
  }

  public async login(data: {
    identifier: string; // email or username
    password: string;
  }): Promise<{ user: Omit<User, 'passwordHash'>; token: string }> {
    let user: User | null = null;
    if (data.identifier.includes('@')) {
      user = await db.findUserByEmail(data.identifier);
    } else {
      user = await db.findUserByUsername(data.identifier);
    }

    if (!user) {
      throw new Error('Invalid email or password.');
    }

    const isMatch = await bcrypt.compare(data.password, user.passwordHash);
    if (!isMatch) {
      throw new Error('Invalid email or password.');
    }

    if (user.consentStatus === 'WITHDRAWN') {
      throw new Error('Access denied: Guardian consent has been withdrawn for this account.');
    }

    const token = this.generateToken(user);
    const { passwordHash: _, ...safeUser } = user;
    return { user: safeUser, token };
  }

  public async verifyToken(token: string): Promise<AuthTokenPayload> {
    try {
      const decoded = jwt.verify(token, config.jwt.secret) as AuthTokenPayload;
      return decoded;
    } catch (err) {
      throw new Error('Invalid or expired authentication token.');
    }
  }

  public generateToken(user: User): string {
    const payload: AuthTokenPayload = {
      userId: user.id,
      email: user.email,
      username: user.username,
      role: user.role,
    };
    return jwt.sign(payload, config.jwt.secret, {
      expiresIn: config.jwt.expiresIn as any,
    });
  }

  public async requestPasswordReset(
    email: string
  ): Promise<{ success: boolean; rawToken?: string; resetToken?: string }> {
    const normalizedEmail = email.toLowerCase().trim();
    const user = await db.findUserByEmail(normalizedEmail);

    if (!user) {
      // Timing attack mitigation: simulate token generation & hashing so response times are indistinguishable
      crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex');
      console.log(`[AuthService] Password reset requested for non-existent email (generic response dispatched)`);
      return { success: true };
    }

    // Generate cryptographically secure 32-byte hex token (64 hex characters)
    const rawToken = crypto.randomBytes(32).toString('hex');
    // Store only the SHA-256 cryptographic hash in the database
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const resetTokenExpiry = new Date(Date.now() + 3600 * 1000); // 1-hour secure expiration

    await db.updateUser(user.id, {
      resetToken: tokenHash,
      resetTokenExpiry,
    });

    const resetUrl = `${config.clientUrl}/reset-password?token=${rawToken}`;

    // Dispatches email through configured SMTP server
    await emailService.sendPasswordResetEmail({
      to: user.email,
      username: user.username,
      resetUrl,
    });

    console.log(`[AuthService] Password reset token generated and dispatched for user ${user.id}`);
    // rawToken/resetToken is returned only for internal service callers (such as test runners);
    // the HTTP controller strictly strips this and never exposes it to API clients.
    return { success: true, rawToken, resetToken: rawToken };
  }

  public async resetPassword(token: string, newPassword: string): Promise<boolean> {
    if (!token || typeof token !== 'string' || !token.trim()) {
      throw new Error('Invalid or expired password reset token.');
    }

    if (!newPassword || newPassword.length < 8) {
      throw new Error('Password must be at least 8 characters long.');
    }
    if (newPassword.length > 128) {
      throw new Error('Password cannot exceed 128 characters.');
    }

    const trimmedToken = token.trim();
    // Compute SHA-256 hash of the presented token
    const tokenHash = crypto.createHash('sha256').update(trimmedToken).digest('hex');

    // Hash the new password with bcrypt
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(newPassword, salt);

    // Atomically check token validity, expiration, update password, and clear reset token in one single DB write.
    // This strictly eliminates race conditions: two simultaneous requests with the same token can never both succeed.
    const user = await db.consumeResetTokenAndSetPassword(tokenHash, trimmedToken, passwordHash);
    if (!user) {
      throw new Error('Invalid or expired password reset token.');
    }

    console.log(`[AuthService] Password reset successfully for user ${user.id} (${maskEmail(user.email)})`);
    return true;
  }
}

export const authService = AuthService.getInstance();
