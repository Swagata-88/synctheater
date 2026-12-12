# SYNCTHEATER — Phase 17.5.3: Google Drive Authenticated Video Streaming & Synchronized Playback Architecture Audit

**Date:** 2026-11-29  
**Status:** Stages 1–5 Complete (Audit, Backend Hardening, Native HTML5 Drive Playback, Synchronized Playback, & Final Verification)

---

## 1. Existing Architecture

### Backend Video & Drive Modules
- **URL Resolution (`backend/src/modules/video/video.service.ts`):** `VideoService.resolveUrl()` detects `drive.google.com/file/d/<id>` and `drive.google.com/open?id=<id>` as `provider: 'GOOGLE_DRIVE'`, `playbackMode: 'VOD'`.
- **OAuth & Token Refresh (`backend/src/modules/video/drive.oauth.service.ts`, `drive.auth.store.ts`):** `GoogleDriveOAuthService.getValidAccessToken(hostUserId)` decrypts AES-256-GCM host tokens from `google_drive_authorizations`, refreshes 60s before expiry with single-flight deduplication (`inFlightRefreshes`), and revokes local tokens on `invalid_grant`.
- **Drive API v3 Provider (`backend/src/modules/video/drive.api.provider.ts`):** `GoogleDriveApiMediaProvider` fetches `fields=id,name,mimeType,size,capabilities(canDownload)` and streams `alt=media` via `Readable.fromWeb(...)` with `Range` header forwarding.
- **Stream Proxy & Scoped Media Tokens (`backend/src/modules/video/drive.stream.controller.ts`, `drive.crypto.ts`, `drive.provider.ts`, `drive.limits.ts`):**
  - `POST /api/video/drive/:roomSlug/:fileId/playback-token` (`authenticate` + `playbackTokenRateLimiter`): verifies active room, membership, and `room.currentProvider === 'GOOGLE_DRIVE' && room.currentVideoId === fileId`, and returns a short-lived (`600s`) HMAC-SHA256 `?mt=` token bound to `(userId, roomSlug, fileId)`.
  - `GET /api/video/drive/:roomSlug/:fileId` (`authenticateDriveMediaRequest` + `driveStreamRateLimiter`): accepts Bearer JWT or `?mt=` query token, enforces room membership, file pinning, `canDownload`, `video/*` MIME, `parseByteRangeHeader` (`416` on invalid range), per-user (`3`) / per-room (`25`) `DriveStreamConcurrencyTracker`, and pipes `200`/`206` responses with `pipeDriveStreamToResponse`.

### Playback Synchronization Engine
- **Backend (`backend/src/realtime/state.manager.ts`, `backend/src/realtime/handlers/playback.handler.ts`):**
  - `stateManager` maintains authoritative `RoomPlaybackState` (`provider`, `playbackMode`, `videoId`, `videoUrl`, `status`, `currentPosition`, `playbackRate`, `lastServerTimestamp`, `sequenceNumber`, `isEmergencyPaused`).
  - `PLAY`, `PAUSE`, `SEEK`, `CHANGE_VIDEO`, `CHANGE_PLAYBACK_RATE`, `REQUEST_SYNC`, and `EMERGENCY_PAUSE` emit `SYNC_STATE` snapshots to `room:${roomSlug}` with monotonic `sequenceNumber`.
  - `checkControlPermission(roomId, userId)` restricts `PLAY`/`PAUSE`/`SEEK`/`CHANGE_VIDEO`/`CHANGE_PLAYBACK_RATE` to room `OWNER` or `MODERATOR`.
- **Frontend (`frontend/src/hooks/useRoomSocket.ts`, `frontend/src/components/theater/VideoPlayer.tsx`, `PlaybackControls.tsx`, `frontend/src/app/room/[slug]/page.tsx`):**
  - `useRoomSocket` listens to `SYNC_STATE` (enforcing `newState.sequenceNumber >= prev.sequenceNumber`) and `EMERGENCY_PAUSE_TRIGGERED`.
  - `VideoPlayer.tsx` already implements synchronized HTML5 `<video>` playback (play/pause, seek, `playbackRate`, 1s drift-correction loop with `> 2.5s` hard seek, and emergency pause) for `provider === 'DIRECT' || provider === 'HLS'`.
  - Currently, `provider === 'GOOGLE_DRIVE'` in `VideoPlayer.tsx` (lines 792–812) renders an `<iframe>` (`https://drive.google.com/file/d/${videoId}/preview`), and `PlaybackControls.tsx` (lines 69, 108–120, 251) disables sync controls and Emergency Pause when `isDrivePreview` is true.

---

## 2. Required Integration Points

1. **Backend `CHANGE_VIDEO` DB Persistence Race (`playback.handler.ts` + `state.manager.ts`):**
   - `stateManager.changeVideo()` calls `db.updateRoom(...).catch(console.error)` fire-and-forget before `SYNC_STATE` is emitted.
   - For `GOOGLE_DRIVE`, participants immediately request `POST /api/video/drive/:roomSlug/:fileId/playback-token` upon receiving `SYNC_STATE`, which queries `db.findRoomBySlug(roomSlug)` and checks `room.currentProvider === 'GOOGLE_DRIVE' && room.currentVideoId === fileId`.
   - **Integration fix needed:** Ensure `db.updateRoom` completes before broadcasting `SYNC_STATE` (or await persistence in `CHANGE_VIDEO`) so participants never hit a transient `403 UNAUTHORIZED_FILE` race.
2. **Backend `GoogleDriveApiMediaProvider` 401 Retry (Optional Hardening):**
   - `getValidAccessToken()` refreshes 60s before expiry, which handles normal expiry; if Google revokes or expires an access token early (`401`), `getMetadata` / `openMediaStream` currently throw `HOST_DRIVE_AUTH_REQUIRED` immediately.
3. **Frontend `VideoPlayer.tsx` Native `<video>` Path for `GOOGLE_DRIVE`:**
   - Pass `roomSlug` to `VideoPlayer` (from `room/[slug]/page.tsx`).
   - When `provider === 'GOOGLE_DRIVE'` and `roomSlug` is present:
     - Fetch a scoped `?mt=` token via `POST /api/video/drive/:roomSlug/:videoId/playback-token`.
     - Set `<video src={`${apiBase}/api/video/drive/${roomSlug}/${videoId}?mt=${encodeURIComponent(mediaToken)}`}>` (using the existing `<video ref={videoElementRef}>` element).
     - Handle loading/buffering/error states (e.g., `503 DRIVE_STREAMING_NOT_CONFIGURED` / `403 HOST_DRIVE_AUTH_REQUIRED` / `415` / `502` surfaced clearly, with optional fallback or actionable message).
     - Include `provider === 'GOOGLE_DRIVE'` (when native stream mode is active) in the existing HTML5 `<video>` `useEffect` initialization, `syncInterval` drift correction (`> 2.5s`), `playbackRate`, and emergency pause handlers—**without** creating a second sync engine.
4. **Frontend `PlaybackControls.tsx` & `room/[slug]/page.tsx`:**
   - Pass `isDriveSyncActive` (or stream-ready state) so authenticated native Drive playback enables full VOD `PlaybackControls` (Play, Pause, Seek, Rate, Emergency Pause), while preserving the `Unsynchronized Preview` UI when `isDriveSyncActive` is false (preserving `drive.preview.ux.test.tsx`).

---

## 3. Security Boundaries

- **No OAuth/Refresh Tokens in Browser:** Browser `<video>` only receives a short-lived (`600s`) HMAC-SHA256 `?mt=` token scoped strictly to `(userId, roomSlug, fileId)`. Host Google `access_token` / `refresh_token` and `GOOGLE_CLIENT_SECRET` never leave the backend.
- **Room & File Pinning:** Both `/playback-token` and `GET /api/video/drive/:roomSlug/:fileId` verify active room status, room membership (`ownerId` or `room_participants`), and `room.currentVideoId === fileId`.
- **Log Redaction:** `redactMediaTokenFromUrl` in `backend/src/index.ts` ensures `?mt=` is redacted from error logs.
- **No Schema Changes Required:** All required tables (`google_drive_authorizations`, `google_drive_oauth_transactions`, `drive_rate_limits`, `rooms`, `room_participants`) already exist.

---

## 4. Proposed Implementation Stages (Pending Approval)

1. **Stage 2 (Backend Hardening):** Await room video DB persistence in `CHANGE_VIDEO` before `SYNC_STATE` broadcast; verify `/playback-token` and `/drive/:roomSlug/:fileId` end-to-end stream/range/concurrency behavior.
2. **Stage 3 & 4 (Frontend Native `<video>` + Existing Sync Engine):** Add `fetchDrivePlaybackToken(roomSlug, fileId)` in `api.ts`, extend `VideoPlayer.tsx` to play `GOOGLE_DRIVE` through `<video>` via `/api/video/drive/:roomSlug/:fileId?mt=...` using the existing HTML5 sync loop, and enable synchronized `PlaybackControls` when Drive streaming is active.
3. **Stage 5 (Security & Regression Testing):** Add backend & frontend tests for auth, room isolation, expired/invalid `?mt=`, HTTP Range seeking, stream cleanup, concurrent limits, synchronized play/pause/seek, reconnection, and existing YouTube/DIRECT/HLS regression.

---

## 5. Potential Regression Risks

- **HTML5 `<video>` `error` / `?mt=` expiry on long movies:** A 600s `?mt=` token is checked on each HTTP Range request; if a user pauses for >10 minutes and then seeks, `<video>` may receive `401` on the new Range request unless `VideoPlayer` refreshes the `?mt=` token on error or proactively before 600s.
- **Existing `drive.preview.ux.test.tsx` & `video.player.test.tsx`:** Existing tests assert `Unsynchronized Preview` when `<PlaybackControls provider="GOOGLE_DRIVE" />` is rendered standalone and iframe preview behavior when unauthenticated; gating synchronized Drive controls behind an explicit prop/state preserves full backward compatibility.
- **Socket.IO `CHANGE_VIDEO` latency:** Awaiting `db.updateRoom(...)` in `CHANGE_VIDEO` adds one fast indexed `UPDATE rooms WHERE id = $1` before emitting `SYNC_STATE`, eliminating the race with `/playback-token`.

## Phase 17.5.4.1 — Streaming Error Observability Findings

- **Root Gap Identified:** `createDriveStreamHandler` previously mapped all non-`403`/`503` upstream failures (`DRIVE_METADATA_FAILED_*`, `DRIVE_STREAM_FAILED_*`, `DRIVE_EMPTY_STREAM`, `DRIVE_TOKEN_REFRESH_FAILED`, network errors, and pre-header stream pipe errors) to a generic `502 DRIVE_UPSTREAM_ERROR` without logging the upstream HTTP status or Google API reason.
- **Sanitized Observability Added:**
  - `sanitizeDiagnosticCode()` in `backend/src/modules/video/drive.provider.ts` restricts logged error codes/reasons to `[a-zA-Z0-9_.:-]{1,64}`.
  - `GoogleDriveApiMediaProvider` (`drive.api.provider.ts`) logs `operation` (`metadata` / `media_download`), `fileId`, `upstreamStatus`, `googleErrorCode`, `googleErrorReason`, `networkError`, and `emptyBody` without logging tokens, headers, full URLs, or raw error messages.
  - `GoogleDriveOAuthService.refreshAccessToken()` (`drive.oauth.service.ts`) logs `operation: 'token_refresh'`, `upstreamStatus`, `googleErrorCode`, and `networkError`.
  - `pipeDriveStreamToResponse()` (`drive.provider.ts`) logs `operation: 'stream_pipe'` and `preHeaderStreamError`.
  - `createDriveStreamHandler()` (`drive.stream.controller.ts`) logs `operation`, `roomSlug`, `fileId`, `errorCode`, and `headersSent` while keeping the client `502` response unchanged.

## Phase 17.5.4.4 — Private Room Invitation Reliability & Cross-Account Fix

- **Original Failure:** Second authenticated user in Edge received `"Private Theater — Invitation Required"` (`INVITE_REQUIRED`) because `JOIN_ROOM`/`RECONNECT_ROOM` arrived without an `inviteToken`.
- **Root Causes Confirmed:**
  1. `PlaybackControls.getResolvedInviteUrl()` fell back to bare `window.location.href` (no `?invite=` token) when `activeInviteUrl` was not yet populated.
  2. `useRoomInvitations` selected `!inv.isRevoked` without checking expiration or `maxUses`, and lacked loading/error state.
  3. `useRoomSocket` emitted both `JOIN_ROOM` and `RECONNECT_ROOM` on initial connect and re-ran its effect when `window.history.replaceState` cleared `?invite=`.
- **Changes Implemented:**
  - `PlaybackControls.tsx` + `useRoomInvitations.ts` + `room/[slug]/page.tsx`: removed bare `window.location.href` fallback, enforced `?invite=` presence, filtered active invitations by `!isRevoked`, non-expired, and `usesCount < maxUses`, and added loading/error/ensureInviteUrl handling.
  - `useRoomSocket.ts`: emits a single `JOIN_ROOM` on initial connect, emits `RECONNECT_ROOM` only on genuine reconnects, and avoids socket teardown/re-join when `?invite=` is cleaned up after `INITIAL_ROOM_STATE`.
  - `room.handler.ts`: added sanitized `[RoomAuth]` logging (`operation`, `roomSlug`, `userId`, `hasInviteToken`, `outcome`, `code`) without logging raw tokens.
- **Security Preserved:** All private-room, expiration, revocation, max-use, room-matching, and authentication checks remain strictly server-enforced.
