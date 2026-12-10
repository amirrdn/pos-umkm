import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearEmailDomainCheckCache,
  DISPOSABLE_EMAIL_ERROR_MESSAGE,
  extractEmailDomain,
  INVALID_EMAIL_DOMAIN_ERROR_MESSAGE,
  isDisposableEmail,
  isDisposableEmailDomain,
  verifyRegistrationEmailDomain,
} from '../../../domain/auth/disposableEmail';
import {
  loginSchema,
  registerSchema,
  registerStaffSchema,
} from '../../../schemas/authSchema';

describe('disposableEmail', () => {
  const originalBlockedEnv = process.env.BLOCKED_EMAIL_DOMAINS;
  const originalRemoteCheckEnv = process.env.REGISTRATION_EMAIL_REMOTE_CHECK;

  beforeEach(() => {
    clearEmailDomainCheckCache();
  });

  afterEach(() => {
    if (originalBlockedEnv === undefined) {
      delete process.env.BLOCKED_EMAIL_DOMAINS;
    } else {
      process.env.BLOCKED_EMAIL_DOMAINS = originalBlockedEnv;
    }
    if (originalRemoteCheckEnv === undefined) {
      delete process.env.REGISTRATION_EMAIL_REMOTE_CHECK;
    } else {
      process.env.REGISTRATION_EMAIL_REMOTE_CHECK = originalRemoteCheckEnv;
    }
  });

  it('extracts normalized domain from email', () => {
    expect(extractEmailDomain('  User@Example.COM  ')).toBe('example.com');
    expect(extractEmailDomain('invalid-email')).toBeNull();
    expect(extractEmailDomain('@domain.com')).toBeNull();
    expect(extractEmailDomain('user@')).toBeNull();
  });

  it('blocks common free disposable email domains', () => {
    expect(isDisposableEmail('tester@mailinator.com')).toBe(true);
    expect(isDisposableEmail('tester@yopmail.com')).toBe(true);
    expect(isDisposableEmail('tester@10minutemail.com')).toBe(true);
    expect(isDisposableEmail('tester@guerrillamail.com')).toBe(true);
    expect(isDisposableEmail('tester@mail.tm')).toBe(true);
  });

  it('handles uppercase, whitespace, and subdomains of disposable domains', () => {
    expect(isDisposableEmail('  USER@MAILINATOR.COM  ')).toBe(true);
    expect(isDisposableEmail('user@sub.mailinator.com')).toBe(true);
    expect(isDisposableEmailDomain('deep.sub.yopmail.com')).toBe(true);
  });

  it('allows legitimate consumer and custom business email domains', () => {
    expect(isDisposableEmail('owner@gmail.com')).toBe(false);
    expect(isDisposableEmail('kasir@yahoo.com')).toBe(false);
    expect(isDisposableEmail('admin@outlook.com')).toBe(false);
    expect(isDisposableEmail('owner@warungberkah.id')).toBe(false);
    expect(isDisposableEmail('cs@kopinusantara.co.id')).toBe(false);
  });

  it('supports extra blocked domains from BLOCKED_EMAIL_DOMAINS env var', () => {
    process.env.BLOCKED_EMAIL_DOMAINS = 'spam-temp.xyz, another-temp.net';

    expect(isDisposableEmail('abc@spam-temp.xyz')).toBe(true);
    expect(isDisposableEmail('abc@sub.another-temp.net')).toBe(true);
    expect(isDisposableEmail('abc@legit-shop.id')).toBe(false);
  });

  it('rejects disposable email in registerSchema with clear message', () => {
    const result = registerSchema.safeParse({
      tenantName: 'Warung Berkah',
      ownerName: 'Budi Santoso',
      email: 'budi@mailinator.com',
      password: 'password123',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toBe(DISPOSABLE_EMAIL_ERROR_MESSAGE);
    }
  });

  it('accepts valid non-disposable email in registerSchema', () => {
    const result = registerSchema.safeParse({
      tenantName: 'Warung Berkah',
      ownerName: 'Budi Santoso',
      email: 'budi@warungberkah.id',
      password: 'password123',
    });

    expect(result.success).toBe(true);
  });

  it('rejects disposable email in registerStaffSchema', () => {
    const result = registerStaffSchema.safeParse({
      tenantId: '550e8400-e29b-41d4-a716-446655440000',
      name: 'Siti Kasir',
      email: 'siti@yopmail.com',
      password: 'password123',
      outletIds: ['outlet-1'],
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toBe(DISPOSABLE_EMAIL_ERROR_MESSAGE);
    }
  });

  it('does not block loginSchema so existing accounts remain unaffected', () => {
    const result = loginSchema.safeParse({
      email: 'legacy@mailinator.com',
      password: 'password123',
    });

    expect(result.success).toBe(true);
  });

  describe('verifyRegistrationEmailDomain (hybrid)', () => {
    it('fast-paths trusted email providers without DNS or API calls', async () => {
      const resolveMx = vi.fn();
      const fetchFn = vi.fn();

      const result = await verifyRegistrationEmailDomain('owner@gmail.com', {
        resolveMx,
        fetchFn: fetchFn as unknown as typeof fetch,
      });

      expect(result).toEqual({ allowed: true });
      expect(resolveMx).not.toHaveBeenCalled();
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('rejects domain with no MX record and caches the decision', async () => {
      const notFoundError = Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      const resolveMx = vi.fn().mockRejectedValue(notFoundError);
      const fetchFn = vi.fn();

      const first = await verifyRegistrationEmailDomain('user@typo-domain-xyz.invalid', {
        resolveMx,
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      const second = await verifyRegistrationEmailDomain('other@typo-domain-xyz.invalid', {
        resolveMx,
        fetchFn: fetchFn as unknown as typeof fetch,
      });

      expect(first).toEqual({
        allowed: false,
        reason: 'NO_MX_RECORD',
        message: INVALID_EMAIL_DOMAIN_ERROR_MESSAGE,
      });
      expect(second).toEqual(first);
      expect(resolveMx).toHaveBeenCalledTimes(1);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('rejects domain whose MX host belongs to a disposable provider', async () => {
      const resolveMx = vi
        .fn()
        .mockResolvedValue([{ exchange: 'mx1.mailinator.com', priority: 10 }]);
      const fetchFn = vi.fn();

      const result = await verifyRegistrationEmailDomain('user@fresh-alias.example', {
        resolveMx,
        fetchFn: fetchFn as unknown as typeof fetch,
      });

      expect(result).toEqual({
        allowed: false,
        reason: 'DISPOSABLE_DOMAIN',
        message: DISPOSABLE_EMAIL_ERROR_MESSAGE,
      });
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('detects new disposable domains via Kickbox API and caches result', async () => {
      const resolveMx = vi
        .fn()
        .mockResolvedValue([{ exchange: 'mail.kruat.com', priority: 10 }]);
      const fetchFn = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ disposable: true }),
      });

      const first = await verifyRegistrationEmailDomain('waleh79789@kruat.com', {
        resolveMx,
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      const second = await verifyRegistrationEmailDomain('another@kruat.com', {
        resolveMx,
        fetchFn: fetchFn as unknown as typeof fetch,
      });

      expect(first).toEqual({
        allowed: false,
        reason: 'DISPOSABLE_DOMAIN',
        message: DISPOSABLE_EMAIL_ERROR_MESSAGE,
      });
      expect(second).toEqual(first);
      expect(resolveMx).toHaveBeenCalledTimes(1);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('falls back to Disify API when Kickbox fails', async () => {
      const resolveMx = vi
        .fn()
        .mockResolvedValue([{ exchange: 'mx.fresh-temp.xyz', priority: 10 }]);
      const fetchFn = vi
        .fn()
        .mockRejectedValueOnce(new Error('network error'))
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ disposable: true, dns: true }),
        });

      const result = await verifyRegistrationEmailDomain('user@fresh-temp.xyz', {
        resolveMx,
        fetchFn: fetchFn as unknown as typeof fetch,
      });

      expect(result).toEqual({
        allowed: false,
        reason: 'DISPOSABLE_DOMAIN',
        message: DISPOSABLE_EMAIL_ERROR_MESSAGE,
      });
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it('allows legitimate custom business domain and caches result', async () => {
      const resolveMx = vi
        .fn()
        .mockResolvedValue([{ exchange: 'aspmx.l.google.com', priority: 1 }]);
      const fetchFn = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ disposable: false }),
      });

      const first = await verifyRegistrationEmailDomain('owner@warungberkah.id', {
        resolveMx,
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      const second = await verifyRegistrationEmailDomain('kasir@warungberkah.id', {
        resolveMx,
        fetchFn: fetchFn as unknown as typeof fetch,
      });

      expect(first).toEqual({ allowed: true });
      expect(second).toEqual({ allowed: true });
      expect(resolveMx).toHaveBeenCalledTimes(1);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('fails open without caching when remote APIs are unavailable', async () => {
      const resolveMx = vi
        .fn()
        .mockResolvedValue([{ exchange: 'mail.tokobaru.id', priority: 10 }]);
      const fetchFn = vi.fn().mockRejectedValue(new Error('timeout'));

      const first = await verifyRegistrationEmailDomain('owner@tokobaru.id', {
        resolveMx,
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      const second = await verifyRegistrationEmailDomain('owner@tokobaru.id', {
        resolveMx,
        fetchFn: fetchFn as unknown as typeof fetch,
      });

      expect(first).toEqual({ allowed: true });
      expect(second).toEqual({ allowed: true });
      expect(resolveMx).toHaveBeenCalledTimes(2);
    });
  });
});
