# SYNCTHEATER — Phase 17.4.1: Google OAuth Configuration & Live Verification Readiness Audit

**Date:** 2026-11-28  
**Scope:** Source-verified audit of Google Drive OAuth 2.0 PKCE, token encryption, PostgreSQL persistence, security controls, Google Cloud Console requirements, and frontend integration readiness.

---

## 1. Existing OAuth Architecture

- **Configuration & Validation:** `backend/src/config/index.ts` (`config.googleDrive`, `isGoogleDriveOAuthConfigured()`, `validateProductionConfig()`)
- **HTTP Router:** `backend/src/modules/video/drive.oauth.controller.ts` (`createDriveOAuthRouter`, mounted at `/api/auth/google-drive` in `backend/src/index.ts`)
  - `GET /api/auth/google-drive/status` (authenticated)
  - `POST /api/auth/google-drive/connect` (authenticated + distributed rate limiter: 10 req / 15 min per user)
  - `GET /api/auth/google-drive/callback` (unauthenticated OAuth redirect receiver; validated via single-use `state`)
  - `POST /api/auth/google-drive/disconnect` (authenticated)
- **OAuth & PKCE Service:** `backend/src/modules/video/drive.oauth.service.ts` (`GoogleDriveOAuthService`)
- **Cryptography:** `backend/src/modules/video/drive.crypto.ts` (`parseEncryptionKey`, `encryptSecret`, `decryptSecret`, `signDriveMediaToken`, `verifyDriveMediaToken`, `redactMediaTokenFromUrl`)
- **Persistence:** `backend/src/modules/video/drive.auth.store.ts` (`EncryptedDriveAuthorizationStore`, `PostgresDriveOAuthTransactionStore`)
- **Drive API v3 Provider:** `backend/src/modules/video/drive.api.provider.ts` (`GoogleDriveApiMediaProvider`)

---

## 2. Google Cloud Console Configuration Instructions

1. **Google Cloud Project:** Create or select a dedicated Google Cloud project for SYNCTHEATER.
2. **Enable API:** Enable **Google Drive API** (`drive.googleapis.com`, v3) in **APIs & Services → Library**.
3. **OAuth Consent Screen:**
   - Configure **External** (or **Internal** if Workspace-only) user type.
   - Add app name, support email, and developer contact email.
   - Add scope: `https://www.googleapis.com/auth/drive.file` (`RECOMMENDED_DRIVE_OAUTH_SCOPES` in `drive.provider.ts`).
   - While Publishing Status is **Testing**, add your Google test account(s) under **Test users** (otherwise Google blocks sign-in with `403 access_denied`).
4. **OAuth 2.0 Client ID:**
   - Application type: **Web application**.
   - **Authorized redirect URIs (must match `GOOGLE_REDIRECT_URI` byte-for-byte):**
     - Local development: `http://localhost:8000/api/auth/google-drive/callback`
     - Production: `https://<backend-domain>/api/auth/google-drive/callback`
   - **Authorized JavaScript origins:** Not required for the backend-initiated `POST /connect` → browser redirect → backend `/callback` flow, unless Google Picker (`drive.file` file selection) is added on the frontend (`http://localhost:3000` in dev, `https://<frontend-domain>` in prod).

---

## 3. Environment Variable Requirements

| Variable | Mandatory? | Dev vs. Production Validation | Format / Constraints |
|---|---|---|---|
| `GOOGLE_CLIENT_ID` | Required to enable OAuth | Checked by `isGoogleDriveOAuthConfigured()` | Google OAuth Web Client ID |
| `GOOGLE_CLIENT_SECRET` | Required to enable OAuth | Checked by `isGoogleDriveOAuthConfigured()` | Google OAuth Web Client Secret |
| `GOOGLE_REDIRECT_URI` | Required to enable OAuth | Checked by `isGoogleDriveOAuthConfigured()` | Exact callback URL (`http://localhost:8000/api/auth/google-drive/callback` locally) |
| `DRIVE_TOKEN_ENCRYPTION_KEY` | Required to enable OAuth | Fatal startup check in `NODE_ENV=production` | Must decode to **exactly 32 bytes** (64 hex chars `^[0-9a-fA-F]{64}$` or 32-byte base64) |
| `DRIVE_MEDIA_TOKEN_SECRET` | **Optional in dev**; **Required in prod** when OAuth enabled | Dev: ephemeral 32-byte CSPRNG fallback (`resolveDriveMediaTokenSecret`). Prod: fatal startup check | `>= 32` characters, **distinct** from `DRIVE_TOKEN_ENCRYPTION_KEY` and `JWT_SECRET` |

- **Missing credentials behavior:** `isGoogleDriveOAuthConfigured()` returns `false`, `POST /api/auth/google-drive/connect` returns `503 DRIVE_STREAMING_NOT_CONFIGURED`, and `GET /api/auth/google-drive/status` returns `{ configured: false, connected: false }`.

---

## 4. Exact Local Callback Configuration

- Backend mounts `driveOAuthRouter` at `/api/auth/google-drive` (`backend/src/index.ts:77`) and defines `router.get('/callback', ...)` (`drive.oauth.controller.ts:56`).
- Full local callback URL: **`http://localhost:8000/api/auth/google-drive/callback`** (assuming default `PORT=8000`).
- After callback processing, `drive.oauth.controller.ts` redirects to `${config.clientUrl}/settings?drive=<connected|denied|not_configured|auth_failed>`.

---

## 5. End-to-End OAuth Flow Analysis

1. **Authorization Initiation:** `POST /api/auth/google-drive/connect` (`drive.oauth.controller.ts:30`) → `authenticate` + `connectRateLimiter` → `googleDriveOAuthService.createAuthorizationRequest(userId)` (`drive.oauth.service.ts:46`).
2. **State Generation:** `crypto.randomBytes(32).toString('base64url')` (`drive.oauth.service.ts:55`).
3. **PKCE Verifier & Challenge:** `codeVerifier = crypto.randomBytes(32).toString('base64url')`, `codeChallenge = sha256(codeVerifier).base64url`, `code_challenge_method = 'S256'` (`drive.oauth.service.ts:56-79`).
4. **Transaction Persistence:** `txStore.createTransaction(...)` (`drive.auth.store.ts:177`) encrypts `codeVerifier` with AES-256-GCM and stores `(state, user_id, encrypted_code_verifier, expires_at)` in `google_drive_oauth_transactions` (10-min TTL).
5. **Google Redirect:** Backend returns `{ authorizationUrl }` pointing to `https://accounts.google.com/o/oauth2/v2/auth` with `access_type=offline`, `prompt=consent`, `include_granted_scopes=true`.
6. **Callback Reception:** `GET /api/auth/google-drive/callback` (`drive.oauth.controller.ts:56`) checks `error`, `code`, and `state`.
7. **State & Transaction Validation:** `txStore.consumeTransaction(state, Date.now())` (`drive.auth.store.ts:202`) atomically executes `DELETE FROM google_drive_oauth_transactions WHERE state = $1 AND expires_at > $2 RETURNING ...`.
8. **Code Exchange:** `POST https://oauth2.googleapis.com/token` with `code`, `client_id`, `client_secret`, `redirect_uri`, `grant_type=authorization_code`, `code_verifier` (`drive.oauth.service.ts:106-120`).
9. **Token Encryption & Persistence:** `driveAuthStore.saveTokensForHost(...)` (`drive.auth.store.ts:34`) encrypts `accessToken` and `refreshToken` with AES-256-GCM and upserts into `google_drive_authorizations`.
10. **Token Refresh:** `getValidAccessToken(hostUserId)` (`drive.oauth.service.ts:195`) refreshes 60s before expiry, deduplicates concurrent refreshes via `inFlightRefreshes`, and revokes local tokens on `400`/`401`/`invalid_grant`.
11. **Revocation:** `disconnect(userId)` (`drive.oauth.service.ts:171`) performs best-effort `POST https://oauth2.googleapis.com/revoke` and deletes local tokens via `revokeTokensForHost(userId)`.

---

## 6. Security Findings

- **PASS:** 256-bit CSPRNG `state` and PKCE `code_verifier` with `S256`.
- **PASS:** Single-use atomic `DELETE ... RETURNING` in PostgreSQL with 10-minute expiration.
- **PASS:** AES-256-GCM (`v1:<iv>:<tag>:<ciphertext>`) with fresh 12-byte IVs encrypts both OAuth tokens and PKCE `code_verifier` at rest.
- **PASS:** Access/refresh tokens are never returned by `/status`, `/connect`, `/callback`, or stream headers.
- **PASS:** Callback redirects exclusively to `${config.clientUrl}/settings?drive=...` (no untrusted `redirect_uri` or `next` query parameter accepted).
- **PASS:** Global error handler redacts `?mt=` media tokens (`redactMediaTokenFromUrl`); OAuth errors throw internal codes without logging token payloads.
- **PASS:** Room membership and room-pinned `currentVideoId` checks remain enforced in `drive.stream.controller.ts`.

---

## 7. Frontend Integration Status

- **Implemented:** `VideoPlayer.tsx` renders `GOOGLE_DRIVE` as a `/preview` iframe (`https://drive.google.com/file/d/${videoId}/preview`) and `PlaybackControls.tsx` displays `Unsynchronized Preview` / `Local Iframe Controls Only` with Emergency Pause disabled.
- **Missing Integration (in `frontend/src/app/settings/page.tsx` and `VideoPlayer.tsx`):**
  - `frontend/src/app/settings/page.tsx` currently only manages theater ambience, theme, and default audio volume — it has **no** Google Drive connection card, **no** `GET /api/auth/google-drive/status` call, **no** `POST /api/auth/google-drive/connect` / `/disconnect` buttons, and **no** `?drive=` callback banner handling.
  - `VideoPlayer.tsx` has **no** authenticated `<video>` playback path using `POST /api/video/drive/:roomSlug/:fileId/playback-token` and `GET /api/video/drive/:roomSlug/:fileId`.
  - No Google Picker integration exists yet (required for `drive.file` scope if streaming arbitrary user-selected Drive files).

---

## 8. Missing Functionality / Gaps

1. Frontend Settings UI for Google Drive OAuth (`connect`, `disconnect`, `status`, `?drive=` query feedback).
2. Google Picker integration (or scope alignment) so `drive.file`-scoped OAuth tokens can authorize user-selected files.
3. Frontend authenticated `<video>` playback path when host Drive OAuth is connected.

---

## 9. Verification Test Results (Phase 17.4.1)

- **Backend TypeScript (`npx tsc --noEmit -p backend/tsconfig.json`):** **PASS** (exit code `0`).
- **Targeted OAuth & Security Suites (`vitest run tests/drive.oauth.foundation.test.ts tests/drive.hardening.test.ts tests/drive.stream.prep.test.ts tests/config.security.test.ts`):**
  - **4 test files passed**, **37 tests passed** (`0 failed`, `0 skipped`; mocked `fetch` and in-memory stores).
- **Live Google OAuth / Drive API:** **NOT VERIFIED** (no live Google credentials provisioned in this audit phase).

---

## 10. Step-by-Step Instructions for Phase 17.4.2

1. Provision a Google Cloud OAuth 2.0 Web Client with Google Drive API enabled and `http://localhost:8000/api/auth/google-drive/callback` registered as an Authorized Redirect URI (and add your Google account under Test users).
2. Populate local untracked `backend/.env` with `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, a generated 32-byte `DRIVE_TOKEN_ENCRYPTION_KEY`, and a distinct `>= 32`-char `DRIVE_MEDIA_TOKEN_SECRET`, plus `DATABASE_URL` pointing to `synctheater_test`.
3. Implement the frontend Settings Google Drive connection UI (`/settings`) to call `/api/auth/google-drive/status`, `/connect`, `/disconnect`, and render `?drive=` callback feedback.
4. Start backend and frontend locally, initiate `POST /api/auth/google-drive/connect`, complete Google sign-in and consent in the browser, verify encrypted token storage in `google_drive_authorizations`, and test token refresh and `/disconnect` revocation against Google's live OAuth endpoints.
