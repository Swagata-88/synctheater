import crypto from 'crypto';

const ENCRYPTION_VERSION = 'v1';
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;

export function parseEncryptionKey(rawKey: string): Buffer {
  const trimmed = (rawKey || '').trim();
  if (!trimmed) {
    throw new Error('DRIVE_TOKEN_ENCRYPTION_KEY is missing.');
  }

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length === 32) {
    return decoded;
  }

  throw new Error('DRIVE_TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes.');
}

export function encryptSecret(plaintext: string, key: Buffer): string {
  if (key.length !== 32) {
    throw new Error('AES-256-GCM requires a 32-byte encryption key.');
  }
  const iv = crypto.randomBytes(IV_LENGTH_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, {
    authTagLength: AUTH_TAG_LENGTH_BYTES,
  });
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${ENCRYPTION_VERSION}:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(payload: string, key: Buffer): string {
  if (key.length !== 32) {
    throw new Error('AES-256-GCM requires a 32-byte encryption key.');
  }
  const parts = (payload || '').split(':');
  if (parts.length !== 4 || parts[0] !== ENCRYPTION_VERSION) {
    throw new Error('Invalid encrypted token payload format.');
  }

  const [, ivB64, tagB64, cipherB64] = parts;
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const ciphertext = Buffer.from(cipherB64, 'base64');

  if (iv.length !== IV_LENGTH_BYTES || authTag.length !== AUTH_TAG_LENGTH_BYTES) {
    throw new Error('Invalid encrypted token metadata.');
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, {
    authTagLength: AUTH_TAG_LENGTH_BYTES,
  });
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

export interface DriveMediaTokenClaims {
  purpose: 'drive-media';
  userId: string;
  roomSlug: string;
  fileId: string;
  iat: number;
  exp: number;
}

export function signDriveMediaToken(
  params: { userId: string; roomSlug: string; fileId: string; ttlSeconds?: number },
  secret: string
): string {
  if (!secret) {
    throw new Error('Media token secret is required.');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = Math.min(Math.max(params.ttlSeconds ?? 600, 30), 900); // 30s..15m max
  const claims: DriveMediaTokenClaims = {
    purpose: 'drive-media',
    userId: params.userId,
    roomSlug: params.roomSlug,
    fileId: params.fileId,
    iat: nowSec,
    exp: nowSec + ttl,
  };
  const encodedPayload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(encodedPayload)
    .digest('base64url');
  return `${encodedPayload}.${sig}`;
}

export function verifyDriveMediaToken(
  token: string,
  expected: { roomSlug: string; fileId: string },
  secret: string
): DriveMediaTokenClaims | null {
  if (!token || !secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [encodedPayload, providedSig] = parts;
  if (!encodedPayload || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(encodedPayload)
    .digest('base64url');

  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as DriveMediaTokenClaims;
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      parsed.purpose !== 'drive-media' ||
      !parsed.userId ||
      parsed.roomSlug !== expected.roomSlug ||
      parsed.fileId !== expected.fileId ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= nowSec
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function redactMediaTokenFromUrl(url: string): string {
  return (url || '').replace(/([?&]mt=)[^&\s]+/gi, '$1[REDACTED]');
}
