import { EventEmitter } from 'events';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Pool } from 'pg';
import { config } from '../src/config';
import { db } from '../src/database';
import { createGracefulShutdown } from '../src/index';
import { assertSafeTestDatabaseUrl } from './helpers/pgTestGuard';

describe('Phase 17.3.5: Database & Server Lifecycle Hardening (Unit / Mocked)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('configures PostgreSQL pool with safe connection, statement, idle-in-tx, and query timeouts', () => {
    const poolCfg = db.buildPoolConfig();
    expect(poolCfg.connectionTimeoutMillis).toBe(config.database.connectionTimeoutMillis);
    expect(poolCfg.statement_timeout).toBe(config.database.statementTimeoutMillis);
    expect(poolCfg.idle_in_transaction_session_timeout).toBe(
      config.database.idleInTransactionSessionTimeoutMillis
    );
    expect(poolCfg.query_timeout).toBe(config.database.queryTimeoutMillis);
    expect(poolCfg.connectionTimeoutMillis).toBeGreaterThanOrEqual(500);
    expect(poolCfg.statement_timeout).toBeGreaterThanOrEqual(1000);
    expect(poolCfg.idle_in_transaction_session_timeout).toBeGreaterThanOrEqual(1000);
    expect(poolCfg.query_timeout).toBeGreaterThanOrEqual(1000);
  });

  it('registers a single pool error listener and logs safe operational context without credentials', () => {
    const fakePool = new EventEmitter() as unknown as Pool;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    db.attachPoolErrorHandler(fakePool);
    db.attachPoolErrorHandler(fakePool); // Must not attach duplicate listener
    expect(fakePool.listenerCount('error')).toBe(1);

    const err = Object.assign(new Error('terminating connection due to administrator command'), {
      code: '57P01',
    });
    fakePool.emit('error', err);

    expect(errorSpy).toHaveBeenCalledWith('[Database:PoolError]', {
      code: '57P01',
      message: 'terminating connection due to administrator command',
    });
  });

  it('executes graceful SIGTERM shutdown in order (Socket.IO -> HTTP -> DB pool) and exits 0', async () => {
    const order: string[] = [];
    const onExit = vi.fn();

    const shutdown = createGracefulShutdown({
      socketServer: {
        close: vi.fn((cb?: (err?: Error) => void) => {
          order.push('socket');
          cb?.();
        }),
      } as any,
      httpServer: {
        listening: true,
        close: vi.fn((cb?: (err?: Error) => void) => {
          order.push('http');
          cb?.();
        }),
      } as any,
      closeDatabase: vi.fn(async () => {
        order.push('db');
      }),
      timeoutMs: 2000,
      onExit,
    });

    await shutdown('SIGTERM');
    expect(order).toEqual(['socket', 'http', 'db']);
    expect(onExit).toHaveBeenCalledWith(0);
  });

  it('executes graceful SIGINT shutdown and deduplicates repeated shutdown signals', async () => {
    const closeDatabase = vi.fn(async () => {});
    const socketClose = vi.fn((cb?: (err?: Error) => void) => cb?.());
    const httpClose = vi.fn((cb?: (err?: Error) => void) => cb?.());
    const onExit = vi.fn();

    const shutdown = createGracefulShutdown({
      socketServer: { close: socketClose } as any,
      httpServer: { listening: true, close: httpClose } as any,
      closeDatabase,
      timeoutMs: 2000,
      onExit,
    });

    await Promise.all([shutdown('SIGINT'), shutdown('SIGTERM'), shutdown('SIGINT')]);

    expect(socketClose).toHaveBeenCalledTimes(1);
    expect(httpClose).toHaveBeenCalledTimes(1);
    expect(closeDatabase).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith(0);
  });

  it('enforces bounded shutdown timeout and exits with code 1 when shutdown hangs', async () => {
    const onExit = vi.fn();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const shutdown = createGracefulShutdown({
      socketServer: { close: vi.fn((cb?: (err?: Error) => void) => cb?.()) } as any,
      httpServer: { listening: true, close: vi.fn((cb?: (err?: Error) => void) => cb?.()) } as any,
      closeDatabase: () => new Promise<void>(() => {}), // never resolves
      timeoutMs: 50,
      onExit,
    });

    await shutdown('SIGTERM');
    expect(onExit).toHaveBeenCalledWith(1);
  });

  it('handles shutdown safely when HTTP server is not listening and db.close() is called repeatedly', async () => {
    const onExit = vi.fn();
    const httpClose = vi.fn();

    const shutdown = createGracefulShutdown({
      socketServer: {
        close: vi.fn((cb?: (err?: Error) => void) => {
          const err = Object.assign(new Error('Server is not running'), {
            code: 'ERR_SERVER_NOT_RUNNING',
          });
          cb?.(err);
        }),
      } as any,
      httpServer: { listening: false, close: httpClose } as any,
      closeDatabase: () => db.close(),
      timeoutMs: 1000,
      onExit,
    });

    await shutdown('SIGTERM');
    await db.close(); // Safe when no pool is open
    expect(httpClose).not.toHaveBeenCalled();
    expect(onExit).toHaveBeenCalledWith(0);
  });

  it('cleans up pool and fails closed on startup failure in production', async () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origDbUrl = config.database.url;
    process.env.NODE_ENV = 'production';
    config.database.url = 'postgresql://postgres:invalid@127.0.0.1:1/synctheater_test';

    try {
      await expect(db.initialize()).rejects.toThrow(/Fatal PostgreSQL connection failure in production/);
      expect(db.getPool()).toBeNull();
      expect(db.isPostgres()).toBe(false);
    } finally {
      process.env.NODE_ENV = origNodeEnv;
      config.database.url = origDbUrl;
      await db.close();
    }
  });
});

const hasDatabaseUrl = Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim());
const requireLivePg = process.env.REQUIRE_POSTGRES_INTEGRATION === 'true';

if (requireLivePg && !hasDatabaseUrl) {
  assertSafeTestDatabaseUrl(process.env.DATABASE_URL, process.env.NODE_ENV);
}

describe.runIf(hasDatabaseUrl || requireLivePg)(
  'Phase 17.3.5: Live PostgreSQL Pool Timeout & Closure (synctheater_test)',
  () => {
    it('applies statement_timeout on live PostgreSQL pool and closes cleanly', async () => {
      assertSafeTestDatabaseUrl(process.env.DATABASE_URL, process.env.NODE_ENV);
      const livePool = new Pool({
        ...db.buildPoolConfig(),
        connectionString: process.env.DATABASE_URL,
      });
      db.attachPoolErrorHandler(livePool);

      try {
        const res = await livePool.query<{ statement_timeout: string }>('SHOW statement_timeout');
        expect(res.rows[0]?.statement_timeout).toBeTruthy();
      } finally {
        await livePool.end();
      }
    });
  }
);
