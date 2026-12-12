# SYNCTHEATER — Phase 17.3.5: PostgreSQL Database Lifecycle Hardening

**Date:** 2026-11-28  
**Scope:** Graceful `SIGTERM`/`SIGINT` shutdown, PostgreSQL `pool.on('error')` handling, query/statement timeout protection, and startup failure cleanup.

---

## 1. Existing Lifecycle Architecture (Before Hardening)

- `DatabaseService.initialize()` (`backend/src/database/index.ts`) created a `pg.Pool` with only `connectionTimeoutMillis: 3000`, did not register a `pool.on('error')` listener, and had no `close()` method.
- `backend/src/index.ts` called `server.listen(...)` without `SIGTERM` or `SIGINT` handlers and exited without closing Socket.IO, the HTTP server, or the PostgreSQL pool.

---

## 2. Changes Implemented

1. **Centralized Timeout & Shutdown Configuration (`backend/src/config/index.ts`):**
   - `PG_CONNECTION_TIMEOUT_MS` (default: `3000`, min `500`)
   - `PG_STATEMENT_TIMEOUT_MS` (default: `15000`, min `1000`)
   - `PG_IDLE_IN_TRANSACTION_TIMEOUT_MS` (default: `30000`, min `1000`)
   - `PG_QUERY_TIMEOUT_MS` (default: `15000`, min `1000`)
   - `SHUTDOWN_TIMEOUT_MS` (default: `10000`, min `500`)

2. **Database Pool Hardening (`backend/src/database/index.ts`):**
   - Added `buildPoolConfig()` applying all configured PostgreSQL timeouts consistently.
   - Added `attachPoolErrorHandler(pool)` registering a single `pool.on('error')` listener per pool instance that logs `{ code, message }` without exposing credentials or SQL parameters.
   - Added idempotent `close()` with concurrent-call deduplication (`closingPromise`) calling `pool.end()`.
   - Updated `initialize()` to clean up `this.pool` via `close()` if connection or migration fails, while preserving fail-closed fatal throws in `production`.

3. **Graceful Shutdown & Startup Cleanup (`backend/src/index.ts`):**
   - Added `createGracefulShutdown(deps)` and registered `SIGTERM` / `SIGINT` handlers when executed directly (`require.main === module`).
   - Shutdown sequence:
     1. Deduplicates repeated `SIGTERM`/`SIGINT` signals via `shutdownPromise`.
     2. Starts a bounded fallback timer (`SHUTDOWN_TIMEOUT_MS`, `.unref()`).
     3. Closes Socket.IO (`socketServer.close`) to stop new WebSocket connections.
     4. Closes HTTP server (`httpServer.close`) if listening, allowing in-flight requests to finish within the deadline.
     5. Closes the PostgreSQL pool (`db.close()` -> `pool.end()`).
     6. Clears the timer and exits `0` (or logs error and exits `1` on failure/timeout).
   - Updated `startServer()` catch handler to call `await db.close().catch(...)` before `process.exit(1)`.

---

## 3. Environment Documentation Updated

- `.env.example`, `backend/.env.example`, and `PRODUCTION_ENVIRONMENT_VARIABLES.md` updated with optional `PG_*` and `SHUTDOWN_TIMEOUT_MS` variables.

---

## 4. Verification & Remaining Limitations

- **Mocked Lifecycle Tests (`backend/tests/database.lifecycle.test.ts`):** Verified timeout config, single `pool.on('error')` registration, `SIGTERM`/`SIGINT` ordering, duplicate signal deduplication, bounded timeout exit (`1`), non-listening shutdown, and production startup failure cleanup.
- **Live PostgreSQL `SHOW statement_timeout` test:** Gated on `DATABASE_URL` (`synctheater_test`) so it runs only against the dedicated local test database.
- **Remaining Operational Limitations:** If an individual HTTP keep-alive socket remains open past `SHUTDOWN_TIMEOUT_MS`, the process exits with code `1` via the bounded fallback timer rather than forcefully destroying individual sockets mid-response.
