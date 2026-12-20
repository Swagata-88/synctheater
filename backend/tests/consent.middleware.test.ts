import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Response, NextFunction } from 'express';
import { requireEligibleConsent, AuthenticatedRequest } from '../src/modules/auth/auth.middleware';
import { db } from '../src/database';

function makeMockRes() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as Response & { statusCode: number; body: any };
}

describe('Phase 19.2A (F-01): Fail-Closed Consent Middleware', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects unauthenticated requests with 401 and never calls next()', async () => {
    const req = {} as AuthenticatedRequest;
    const res = makeMockRes();
    const next = vi.fn() as unknown as NextFunction;

    await requireEligibleConsent(req, res, next);

    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
    expect(next).not.toHaveBeenCalled();
  });

  it('allows eligible adult user when database lookup succeeds', async () => {
    vi.spyOn(db, 'findUserById').mockResolvedValue({
      id: 'user-adult-1',
      email: 'adult@example.com',
      username: 'adult1',
      passwordHash: 'hash',
      role: 'USER',
      emailVerified: true,
      ageBand: 'AGE_18_PLUS',
      consentStatus: 'NOT_REQUIRED',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const req = { user: { userId: 'user-adult-1', email: 'adult@example.com', username: 'adult1', role: 'USER' } } as AuthenticatedRequest;
    const res = makeMockRes();
    const next = vi.fn() as unknown as NextFunction;

    await requireEligibleConsent(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.body).toBeUndefined();
  });

  it('rejects restricted 16-17 user with 403 GUARDIAN_CONSENT_REQUIRED and never calls next()', async () => {
    vi.spyOn(db, 'findUserById').mockResolvedValue({
      id: 'user-minor-1',
      email: 'minor@example.com',
      username: 'minor1',
      passwordHash: 'hash',
      role: 'USER',
      emailVerified: true,
      ageBand: 'AGE_16_17',
      consentStatus: 'PENDING_GUARDIAN',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const req = { user: { userId: 'user-minor-1', email: 'minor@example.com', username: 'minor1', role: 'USER' } } as AuthenticatedRequest;
    const res = makeMockRes();
    const next = vi.fn() as unknown as NextFunction;

    await requireEligibleConsent(req, res, next);

    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('GUARDIAN_CONSENT_REQUIRED');
    expect(res.body.consentStatus).toBe('PENDING_GUARDIAN');
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects missing user with 401 UNAUTHENTICATED and never calls next()', async () => {
    vi.spyOn(db, 'findUserById').mockResolvedValue(null);

    const req = { user: { userId: 'missing-user', email: 'x@example.com', username: 'x', role: 'USER' } } as AuthenticatedRequest;
    const res = makeMockRes();
    const next = vi.fn() as unknown as NextFunction;

    await requireEligibleConsent(req, res, next);

    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
    expect(next).not.toHaveBeenCalled();
  });

  it('fails closed with 503 SERVICE_UNAVAILABLE on database connection failure without exposing internals', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(db, 'findUserById').mockRejectedValue(
      Object.assign(new Error('ECONNREFUSED postgres://secret-host:5432'), { name: 'ConnectionError' })
    );

    const req = { user: { userId: 'user-1', email: 'u@example.com', username: 'u', role: 'USER' } } as AuthenticatedRequest;
    const res = makeMockRes();
    const next = vi.fn() as unknown as NextFunction;

    await requireEligibleConsent(req, res, next);

    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({
      error: 'Unable to verify account eligibility at this time. Please try again later.',
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(JSON.stringify(res.body)).not.toContain('postgres');
    expect(JSON.stringify(res.body)).not.toContain('ECONNREFUSED');
    expect(next).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(
      '[AuthMiddleware] Consent eligibility check failed',
      expect.objectContaining({ userId: 'user-1', errorName: 'ConnectionError' })
    );
  });

  it('fails closed with 503 on database query rejection and unexpected repository errors', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(db, 'findUserById').mockRejectedValueOnce(new Error('Query timeout'));

    const req1 = { user: { userId: 'user-2', email: 'u2@example.com', username: 'u2', role: 'USER' } } as AuthenticatedRequest;
    const res1 = makeMockRes();
    const next1 = vi.fn() as unknown as NextFunction;
    await requireEligibleConsent(req1, res1, next1);
    expect(res1.statusCode).toBe(503);
    expect(next1).not.toHaveBeenCalled();

    vi.spyOn(db, 'findUserById').mockImplementationOnce(() => {
      throw new TypeError('Unexpected repository state');
    });

    const req2 = { user: { userId: 'user-3', email: 'u3@example.com', username: 'u3', role: 'USER' } } as AuthenticatedRequest;
    const res2 = makeMockRes();
    const next2 = vi.fn() as unknown as NextFunction;
    await requireEligibleConsent(req2, res2, next2);
    expect(res2.statusCode).toBe(503);
    expect(next2).not.toHaveBeenCalled();
  });
});
