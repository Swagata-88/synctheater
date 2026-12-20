# SYNCTHEATER — Privacy & Data Practices Audit Report

**Audit Date:** 2026-12-12  
**Target Public Policy URL:** `https://synctheater-frontend.vercel.app/privacy-policy`  
**Scope:** Strictly code-verified audit of SYNCTHEATER (`frontend/` and `backend/`). Implemented behavior is distinguished from unimplemented or owner-supplied items.

---

## 1. Information Collected & Purpose of Processing

| Data Category | Exact Fields / Implementation | Purpose | Storage Location | Source Reference |
| :--- | :--- | :--- | :--- | :--- |
| **Account & Identity** | `id`, `email`, `username`, `password_hash` (bcrypt), `email_verified`, `verification_token`, `reset_token` (SHA-256 hash), `reset_token_expiry`, `role` | Registration, login, JWT authentication, password reset | PostgreSQL `users` table (dev JSON fallback disabled in production) | [migrations.ts](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/backend/src/repositories/migrations.ts#L6-L18), [auth.service.ts](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/backend/src/modules/auth/auth.service.ts) |
| **Profile & Preferences** | `avatar_url`, `bio`, `theme`, `accent_color`, `theater_setting`, `audio_volume` | Profile customization and theater UI preferences | PostgreSQL `user_profiles`, `user_preferences` | [migrations.ts](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/backend/src/repositories/migrations.ts#L20-L38) |
| **Rooms & Invitations** | Room `slug`, `name`, `description`, `privacy` (`PRIVATE`), `password_hash` (optional bcrypt), `owner_id`, `current_video_id`, `current_video_url`, `current_provider`, invitation `token`, `expires_at`, `max_uses`, `uses_count`, `is_revoked` | Private watch-party room creation, access control, and synchronized playback state | PostgreSQL `rooms`, `room_participants`, `room_invitations`, `video_sources` | [migrations.ts](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/backend/src/repositories/migrations.ts#L40-L107) |
| **Communications & Reactions** | Chat `content`, `username`, `avatar_url`, `is_system`, `created_at`; room events (`room_events`) | Persistent in-room chat, system announcements, and moderation/sync events | PostgreSQL `chat_messages`, `room_events` | [migrations.ts](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/backend/src/repositories/migrations.ts#L78-L96) |
| **Watch History & Attendance** | `room_sessions`, `participant_attendance` (`display_name`, `joined_at`, `left_at`, `duration_seconds`, host flags), `host_transfer_history` | Personal watch-party history and host-transfer audit trail | PostgreSQL `room_sessions`, `participant_attendance`, `host_transfer_history` | [migrations.ts](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/backend/src/repositories/migrations.ts#L114-L155) |
| **Google Drive OAuth** | Encrypted `access_token`, encrypted `refresh_token`, `expires_at`, `scope`; transient PKCE `state` & encrypted `code_verifier` (10-min TTL) | Connecting host Google Drive account, Picker selection, and authorized media streaming | PostgreSQL `google_drive_authorizations`, `google_drive_oauth_transactions` (AES-256-GCM encrypted) | [migrations.ts](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/backend/src/repositories/migrations.ts#L158-L175), [drive.auth.store.ts](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/backend/src/modules/video/drive.auth.store.ts) |
| **Rate-Limiting & Security** | IP / user ID / bucket keys, request counters, reset timestamps | Brute-force protection, OAuth abuse prevention, and Drive stream concurrency/rate limits | PostgreSQL `drive_rate_limits` & in-memory rate-limit/concurrency trackers | [migrations.ts](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/backend/src/repositories/migrations.ts#L178-L182), [drive.limits.ts](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/backend/src/modules/video/drive.limits.ts), [rate.limiter.ts](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/backend/src/modules/auth/rate.limiter.ts) |

---

## 2. Automatic Collection, Client Storage & Cookies

- **First-party HTTP cookies:** **None.** Neither `backend/` nor `frontend/` sets `Set-Cookie` or reads/writes `document.cookie`.
- **`localStorage` (`frontend/src/lib/api.ts`):** Stores `synctheater_token` (JWT) and `synctheater_user` (profile summary) to maintain authenticated sessions across reloads; cleared on sign-out.
- **`sessionStorage` (`useRoomSocket.ts`, `dashboard/page.tsx`):** Temporarily stores `room_closed_notification` across redirect and deletes it immediately after display.
- **Operational Server Logs:** Express/Socket.IO/Drive handlers log operational diagnostics (socket IDs, masked emails via `maskEmail()`, room slugs, sanitized HTTP/Drive error codes). Passwords, JWTs, OAuth tokens, and `?mt=` media tokens are **not** logged.

---

## 3. Google Drive Authorization, Media Streaming & Revocation

1. **Authorization Flow:** Uses OAuth 2.0 Authorization Code Flow with PKCE (`S256`) requesting the least-privilege scope `https://www.googleapis.com/auth/drive.file` ([drive.provider.ts](file:///C:/Users/Swagata/OneDrive/Documents/GitHub/SYNCTHEATER-PRIMARY/SYNCTHEATER/backend/src/modules/video/drive.provider.ts#L13-L15)).
2. **Token Encryption:** Access tokens, refresh tokens, and PKCE `code_verifier` values are encrypted at rest with **AES-256-GCM** using `DRIVE_TOKEN_ENCRYPTION_KEY`.
3. **Media Streaming Behavior:** When a host selects a Drive video via Google Picker, the backend validates file access and issues short-lived (`30s`–`900s`) HMAC-signed `?mt=` media tokens (`DRIVE_MEDIA_TOKEN_SECRET`). The backend **proxies** HTTP Byte-Range video streams from Google Drive API to authorized room participants using the host's token so participants never receive the host's Google OAuth tokens. The backend does **not** permanently store or transcode video files.
4. **Revocation:** Calling `POST /api/auth/google-drive/disconnect` sends a best-effort revocation request to `https://oauth2.googleapis.com/revoke` and deletes the user's record from `google_drive_authorizations`. Users can also revoke access from their Google Account security settings (`myaccount.google.com/permissions`).

---

## 4. Third-Party Services

- **Vercel:** Hosts the Next.js frontend application.
- **Railway & Railway PostgreSQL:** Hosts the Node.js/Express/Socket.IO backend and managed PostgreSQL database.
- **Google (OAuth 2.0, Google Picker API, Google Drive API):** Handles Drive account authorization, file selection, metadata lookup, and media streaming.
- **YouTube (YouTube IFrame Player API):** Embedded third-party player for YouTube URLs/live streams; governed by Google/YouTube policies and may set third-party cookies.
- **LiveKit (`livekit-server-sdk` / `livekit-client`):** Real-time WebRTC voice and video SFU; backend issues signed LiveKit room access tokens (`GET /api/livekit/token`). LiveKit transmits audio/video via standard WebRTC transport encryption (DTLS/SRTP); SYNCTHEATER does not store voice/video recordings.
- **Configured SMTP Provider (`nodemailer`):** Delivers password-reset emails (`SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`).
- **Direct / HLS Media Hosts:** When a host loads a direct MP4/WebM or HLS `.m3u8` URL, participant browsers fetch media directly from that external host.

---

## 5. Data Shared with Other Room Participants

- Account `username` and `avatar_url` (if set) in participant lists, chat messages, emergency-pause announcements, and session history.
- Real-time presence (online/joined/left status), playback actions, chat messages, reactions, and LiveKit audio/video streams (when enabled by the user).
- **Not shared:** Email addresses, password hashes, JWTs, Google Drive OAuth access/refresh tokens, and unshared Drive files.

---

## 6. Data Retention & Account Deletion (Verified Gaps)

- **Self-Service Account Deletion:** **Not currently implemented** in the frontend UI or backend REST API (`auth.controller.ts` has `/register`, `/login`, `/me`, `/forgot-password`, `/reset-password`). Users must contact the privacy contact email for manual account deletion requests until a self-service endpoint is built.
- **Watch History Retention After Room Deletion:** `room_sessions`, `participant_attendance`, and `host_transfer_history` are intentionally preserved even when an operational room is deleted (`rooms` row deleted). If a `users` row is deleted, foreign keys set `user_id` / `original_host_id` / `final_host_id` to `NULL` (`ON DELETE SET NULL`), while historical `display_name` / `username` strings remain unless manually anonymized.
- **OAuth PKCE Transactions:** Single-use and expire after `10 minutes`.
- **Automatic Retention Schedules:** No automated cron/TTL purge exists for `users`, `chat_messages`, or `room_sessions`; therefore, the Privacy Policy must **not** invent fixed retention timelines.

---

## 7. Confirmed Owner Information & Legal Review Notes

### Confirmed Owner Information
- **Operator:** Individual developer
- **Public Privacy Contact Email:** `debnathswagata2005@gmail.com`
- **Initial Operating Jurisdiction:** India
- **Intended Minimum User Age:** 16 years
- **Effective Date:** December 12, 2026

### Publication Blockers & Unresolved Legal/Technical Items
1. **Indian Child-Data Protection (DPDP Act, 2023, Section 2(f) & Section 9):** Under India's Digital Personal Data Protection Act, 2023, any individual under **18 years of age** is legally a child, and processing a child's personal data requires **verifiable parental or lawful guardian consent** (and prohibits behavioral monitoring, tracking, or targeted advertising). SYNCTHEATER does **not** currently implement an age-verification check or verifiable parental-consent flow during registration (`POST /api/auth/register`) or Google Drive OAuth. Allowing users aged 16–17 without verifiable parental consent (or without raising the minimum age to 18) is a **legal/compliance blocker** requiring owner decision before public launch.
2. **Self-Service Account Deletion:** No self-service account deletion endpoint or UI exists; deletion requests currently rely on manual processing via `debnathswagata2005@gmail.com`.
