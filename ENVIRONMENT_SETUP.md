# SYNCTHEATER — Environment Setup Guide

## Prerequisites

- **Node.js**: v18.0.0 or newer (tested on Node.js v26)
- **Package Manager**: npm or pnpm
- **Database**: PostgreSQL (or the automatic embedded atomic database fallback for instant local execution)
- **Optional Services**:
  - Redis (for multi-instance clustering; automatic in-memory fallback included)
  - LiveKit Cloud (for production WebRTC multi-peer audio/video; development token generator included)

---

## 1. Quick Start (Local Development)

### Clone & Install Dependencies
```bash
git clone https://github.com/your-org/synctheater.git
cd synctheater

# Install root & workspace packages
npm install
```

### Environment Configuration
Copy `.env.example` into `.env`:
```bash
cp .env.example .env
```

Review default settings in `.env`:
```env
PORT=8000
NODE_ENV=development
API_BASE_URL=http://localhost:8000
CLIENT_URL=http://localhost:3000
JWT_SECRET=synctheater-super-secret-jwt-key-change-in-production-2026
DATABASE_URL="postgresql://postgres:postgres@localhost:5432/synctheater?schema=public"
NEXT_PUBLIC_API_URL=http://localhost:8000
NEXT_PUBLIC_SOCKET_URL=http://localhost:8000
```

### Start Services

**Option A: Run Both Backend & Frontend Simultaneously**
```bash
npm run dev
```

**Option B: Run Independently**
```bash
# Terminal 1: Backend Server (Port 8000)
cd backend && npm run dev

# Terminal 2: Next.js Frontend (Port 3000)
cd frontend && npm run dev
```

Visit `http://localhost:3000` in your browser.

---

## 2. Optional: Google Drive OAuth & Media Streaming Setup

Google Drive OAuth streaming is credential-gated and disabled by default. To enable it locally:

1. Create an OAuth 2.0 Web Application client in Google Cloud Console and add `http://localhost:8000/api/auth/google-drive/callback` as an Authorized Redirect URI.
2. Add the following variables to your local `.env` (or `backend/.env`):

```env
GOOGLE_CLIENT_ID=your_google_client_id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your_google_client_secret
GOOGLE_REDIRECT_URI=http://localhost:8000/api/auth/google-drive/callback
DRIVE_TOKEN_ENCRYPTION_KEY=<64-hex-char-or-32-byte-base64-key>
DRIVE_MEDIA_TOKEN_SECRET=<32-plus-char-random-secret>
```

### Frontend Google Picker Variables (Optional)

If enabling Google Drive file browsing in the room modal, configure in `frontend/.env.local`:
- `NEXT_PUBLIC_GOOGLE_API_KEY`: Browser API key restricted in Google Cloud Console by **HTTP referrers** (`http://localhost:3000/*` in dev) and **API restrictions** (**Google Picker API** only). This key is public by design and separate from `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.
- `NEXT_PUBLIC_GOOGLE_APP_ID`: Numeric Google Cloud Project Number (used by `drive.file` scope to associate Picker selections with your OAuth app).
- **Never** place `GOOGLE_CLIENT_SECRET` in any `NEXT_PUBLIC_*` variable.

### Generating Cryptographic Keys (Windows / macOS / Linux)

Using Node.js (cross-platform, works in Windows PowerShell without OpenSSL):
```powershell
# Generate a 32-byte (64-hex-character) AES-256-GCM key for DRIVE_TOKEN_ENCRYPTION_KEY:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# Generate a separate 64-hex-character secret for DRIVE_MEDIA_TOKEN_SECRET:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Or using OpenSSL:
```bash
openssl rand -hex 32
```

### Development vs. Production Behavior

- **Development (`NODE_ENV=development`)**:
  - `DRIVE_MEDIA_TOKEN_SECRET` is optional; if omitted, an ephemeral per-process CSPRNG secret is generated automatically.
  - If PostgreSQL is not connected, OAuth PKCE transactions, encrypted Drive tokens, and rate-limit buckets fall back to encrypted/in-memory stores.
- **Production (`NODE_ENV=production`)**:
  - `DRIVE_TOKEN_ENCRYPTION_KEY` (exactly 32 bytes: 64 hex chars or 32-byte base64) and `DRIVE_MEDIA_TOKEN_SECRET` (minimum 32 chars, distinct from `DRIVE_TOKEN_ENCRYPTION_KEY` and `JWT_SECRET`) are strictly validated at startup.
  - PostgreSQL is **required** (in-memory fallback is disabled and endpoints fail closed with `503`). Ensure `runPostgresMigrations` has applied the Phase 17 tables (`google_drive_authorizations`, `google_drive_oauth_transactions`, and `drive_rate_limits`).

---

## 3. Running Automated Tests

Run the backend unit & integration test suite (Vitest):
```bash
cd backend
npm run test
```

Expected output:
```
 ✓ tests/video.service.test.ts (7)
 ✓ tests/sync.state.test.ts (4)
 ✓ tests/auth.service.test.ts (3)

 Test Files  3 passed (3)
      Tests  14 passed (14)
```
