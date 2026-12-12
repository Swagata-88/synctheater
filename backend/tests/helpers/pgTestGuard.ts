/**
 * Validates that DATABASE_URL points strictly to a local synctheater_test
 * PostgreSQL database and never to production or any other database.
 * Error messages never include credentials or full connection strings.
 */
export function assertSafeTestDatabaseUrl(
  rawUrl: string | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV
): { host: string; port: number; database: string } {
  if ((nodeEnv || '').trim().toLowerCase() === 'production') {
    throw new Error('SAFETY_GUARD_REJECTED: NODE_ENV=production is prohibited for PostgreSQL integration tests.');
  }

  if (!rawUrl || !rawUrl.trim()) {
    throw new Error('SAFETY_GUARD_REJECTED: DATABASE_URL is missing. Refusing to fall back to in-memory storage.');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('SAFETY_GUARD_REJECTED: DATABASE_URL is not a valid URL.');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`SAFETY_GUARD_REJECTED: Unsupported database protocol "${parsed.protocol}".`);
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== 'localhost' && host !== '127.0.0.1') {
    throw new Error(`SAFETY_GUARD_REJECTED: Host "${host}" is not allowed; only localhost or 127.0.0.1 is permitted.`);
  }

  const database = parsed.pathname.replace(/^\/+/, '');
  if (database !== 'synctheater_test') {
    throw new Error(
      `SAFETY_GUARD_REJECTED: Database "${database || '(empty)'}" is not allowed; only "synctheater_test" is permitted.`
    );
  }

  const port = parsed.port ? Number(parsed.port) : 5432;
  return { host, port, database };
}
