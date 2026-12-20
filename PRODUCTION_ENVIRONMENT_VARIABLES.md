# SYNCTHEATER — Production Environment Variables Reference

This document provides a comprehensive specification of all environment variables required to operate SYNCTHEATER in staging and production environments.

---

## 1. Backend Environment Variables (`backend/.env`)

These variables configure the Express REST API, Socket.IO WebSocket gateway, PostgreSQL database connection, security guards, and LiveKit WebRTC server credentials.

| Variable Name | Required | Default / Staging Example | Production Example | Description & Security Constraints |
| :--- | :--- | :--- | :--- | :--- |
| `NODE_ENV` | **Yes** | `development` | `production` | Enables production optimizations, strict JWT validation, security headers (HSTS), and disables local fallback data file storage. |
| `PORT` | No | `8000` | `8000` (or assigned by PaaS) | The HTTP and WebSocket listening port. In cloud hosts like Railway/Render, usually injected automatically. |
| `DATABASE_URL` | **Yes** | `postgresql://...` | `postgresql://user:pass@ep-xyz.postgres.database.azure.com:5432/synctheater?sslmode=require` | Connection string for PostgreSQL 14+. In production, `sslmode=require` must be appended. Local memory/JSON fallback is strictly disabled in production. |
| `PG_CONNECTION_TIMEOUT_MS` | No | `3000` | `3000` | PostgreSQL pool connection acquisition timeout in milliseconds (min `500`). |
| `PG_STATEMENT_TIMEOUT_MS` | No | `15000` | `15000` | Server-side PostgreSQL `statement_timeout` in milliseconds (min `1000`). |
| `PG_IDLE_IN_TRANSACTION_TIMEOUT_MS` | No | `30000` | `30000` | Server-side `idle_in_transaction_session_timeout` in milliseconds (min `1000`). |
| `PG_QUERY_TIMEOUT_MS` | No | `15000` | `15000` | Client-side `pg` Pool `query_timeout` in milliseconds (min `1000`). |
| `SHUTDOWN_TIMEOUT_MS` | No | `10000` | `10000` | Bounded graceful shutdown deadline in milliseconds for HTTP, Socket.IO, and `pool.end()` (min `500`). |
| `JWT_SECRET` | **Yes** | Dev fallback | `a9f3b827c194e82b71d93e84a205c6198f2371940a1b82736450192837465abc` | Cryptographically random secret (minimum 32 characters). The backend fails startup if missing, empty, or using a default insecure secret. |
| `JWT_EXPIRATION` | No | `7d` | `7d` | JSON Web Token lifespan. Supported formats: `1d`, `7d`, `24h`. |
| `REFRESH_TOKEN_SECRET` | No | Dev fallback | `e83719284756192837465a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c9d` | Secondary secret for token refreshing routines. |
| `CORS_ORIGIN` | **Yes** | `http://localhost:3000` | `https://synctheater.com,https://staging.synctheater.com` | Comma-separated whitelist of allowed client origins. Wildcard `*` is strictly rejected in production. |
| `CLIENT_URL` | No | `http://localhost:3000` | `https://synctheater.com` | Canonical frontend origin used for fallback redirects and internal origin verification. |
| `MAX_ROOM_CAPACITY` | No | `50` | `50` | Hard cap on maximum concurrent participants allowed in any private room. |
| `INVITATION_TOKEN_TTL_HOURS` | No | `72` | `72` | Default validity window (in hours) for newly generated private room invitation tokens. |
| `REDIS_URL` | No | `redis://localhost:6379` | `rediss://default:token@fly-synctheater-redis.upstash.io:6379` | Redis connection URL. Used for multi-instance Socket.IO clustering if enabled. |
| `REDIS_ENABLED` | No | `false` | `false` (or `true` if clustered) | Set to `true` to attach Redis adapter for multi-node horizontal scaling. |
| `LIVEKIT_URL` | **Yes** | `https://synctheater.livekit.cloud` | `https://your-tenant.livekit.cloud` | Public LiveKit Cloud or self-hosted HTTP/HTTPS endpoint. |
| `LIVEKIT_API_KEY` | **Yes** | `devkey` | `APIxxxxxxxxx` | API key from LiveKit Console used to sign participant room access tokens. |
| `LIVEKIT_API_SECRET` | **Yes** | Dev secret | `secretxxxxxxxxxxxxxxxxxxxxxxxxx` | Secret key used by `livekit-server-sdk` for HMAC token signing. |
| `GOOGLE_CLIENT_ID` | Conditional | `your_google_client_id.apps.googleusercontent.com` | `<google-oauth-client-id>` | Google Cloud OAuth 2.0 Web Client ID. Required (with `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, and `DRIVE_TOKEN_ENCRYPTION_KEY`) to enable Google Drive OAuth streaming. |
| `GOOGLE_CLIENT_SECRET` | Conditional | `your_google_client_secret` | `<google-oauth-client-secret>` | Google Cloud OAuth 2.0 Web Client Secret. Never expose to frontend or commit to source control. |
| `GOOGLE_REDIRECT_URI` | Conditional | `http://localhost:8000/api/auth/google-drive/callback` | `https://api.synctheater.com/api/auth/google-drive/callback` | Backend OAuth callback URL registered in Google Cloud Console. Must use `https://` in production. |
| `DRIVE_TOKEN_ENCRYPTION_KEY` | Conditional | `<64-hex-chars-or-32-byte-base64>` | `<generate-with-openssl-rand-hex-32>` | AES-256-GCM key for encrypting stored OAuth tokens and PKCE `code_verifier` values. Must decode to **exactly 32 bytes** (64 hex chars matching `^[0-9a-fA-F]{64}$` or 32-byte base64). Validated fatally at startup in production. |
| `DRIVE_MEDIA_TOKEN_SECRET` | Conditional | Optional in dev (ephemeral fallback) | `<generate-distinct-32-plus-char-secret>` | HMAC-SHA256 signing secret for short-lived (`30s`–`900s`) room/file-scoped `?mt=` media playback tokens. In production, **required** (`>= 32` chars) whenever Drive OAuth is enabled, and **must be distinct** from `DRIVE_TOKEN_ENCRYPTION_KEY` and `JWT_SECRET`. |

> [!NOTE]
> **PostgreSQL Migration Prerequisites (Google Drive OAuth):** In production (`NODE_ENV=production`), in-memory fallback is disabled for Drive OAuth PKCE transactions and rate limiting. Before enabling Drive OAuth in production, ensure PostgreSQL migrations (`runPostgresMigrations`) have created `google_drive_authorizations`, `google_drive_oauth_transactions` (with `idx_drive_oauth_tx_expires`), and `drive_rate_limits`.

---

## 2. Frontend Environment Variables (`frontend/.env.local` / CI Build)

These variables are consumed by the Next.js 14 App Router.

> [!IMPORTANT]
> Variables prefixed with `NEXT_PUBLIC_` are compiled into the static JavaScript client bundle during `next build`. They **must be present at build time**.

| Variable Name | Required | Default / Staging Example | Production Example | Description & Constraints |
| :--- | :--- | :--- | :--- | :--- |
| `NEXT_PUBLIC_APP_URL` | **Yes** | `http://localhost:3000` | `https://synctheater.com` | **Canonical application URL**. Crucial for invitation links: used by `generateInviteUrl()` to build `${NEXT_PUBLIC_APP_URL}/room/<slug>?invite=<token>`. Must NOT have trailing slash. |
| `NEXT_PUBLIC_API_URL` | **Yes** | `http://localhost:8000` | `https://api.synctheater.com` | Public base URL of the backend REST API endpoints. |
| `NEXT_PUBLIC_SOCKET_URL` | **Yes** | `http://localhost:8000` | `https://api.synctheater.com` | Public WebSocket endpoint for real-time video sync, chat, and room presence. |
| `NEXT_PUBLIC_LIVEKIT_URL` | **Yes** | `https://synctheater.livekit.cloud` | `wss://your-tenant.livekit.cloud` | WebSocket signaling endpoint for LiveKit WebRTC client connections. |
| `NEXT_PUBLIC_GOOGLE_API_KEY` | Conditional | `<google-picker-api-key>` | `<google-picker-api-key>` | Browser API key used by Google Picker (`Browse Google Drive`). Must be set in Vercel **before** `next build`. Restrict in Google Cloud Console by HTTP referrer (`https://synctheater-frontend.vercel.app/*`, `http://localhost:3000/*`) and API (`Google Picker API`). |
| `NEXT_PUBLIC_GOOGLE_APP_ID` | Conditional | `<numeric-gcp-project-number>` | `<numeric-gcp-project-number>` | Numeric Google Cloud Project Number passed to Google Picker `setAppId()`. Required for `drive.file` Picker authorization. |

---

## 3. Secret Generation & Cryptographic Guidelines

For production environments, generate secure random secrets using standard OpenSSL commands:

```bash
# Generate 64-character hex secret for JWT_SECRET:
openssl rand -hex 32

# Generate 64-character hex secret for REFRESH_TOKEN_SECRET:
openssl rand -hex 32

# Generate 32-byte AES-256-GCM key for DRIVE_TOKEN_ENCRYPTION_KEY (64 hex chars or 32-byte base64):
openssl rand -hex 32
# Or base64:
openssl rand -base64 32

# Generate distinct 64-character hex signing secret for DRIVE_MEDIA_TOKEN_SECRET:
openssl rand -hex 32
```

On Windows PowerShell without OpenSSL, you can generate equivalent 32-byte hex keys using Node.js:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## 4. Production Security Checklist

- [ ] `NODE_ENV` is set to `production` on backend.
- [ ] `JWT_SECRET` is randomized and not equal to default development strings.
- [ ] `CORS_ORIGIN` does NOT contain `*` (wildcards).
- [ ] `DATABASE_URL` connects to managed PostgreSQL with SSL enabled.
- [ ] If Google Drive OAuth is enabled: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` (HTTPS), `DRIVE_TOKEN_ENCRYPTION_KEY` (32 bytes), and `DRIVE_MEDIA_TOKEN_SECRET` (`>= 32` chars, distinct from `DRIVE_TOKEN_ENCRYPTION_KEY` and `JWT_SECRET`) are configured, and Phase 17 PostgreSQL migrations are applied.
- [ ] `NEXT_PUBLIC_APP_URL` points to the exact public HTTPS frontend domain.
- [ ] `NEXT_PUBLIC_API_URL` and `NEXT_PUBLIC_SOCKET_URL` point to the public HTTPS backend domain.
- [ ] `NEXT_PUBLIC_LIVEKIT_URL` uses `wss://` secure WebSockets.
- [ ] SSL/TLS certificates are active on both frontend and backend domains.
