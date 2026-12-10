import { promises as dns } from 'dns';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const disposableDomainsList: string[] = require('disposable-email-domains');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const wildcardDisposableDomainsList: string[] = require('disposable-email-domains/wildcard.json');

export const DISPOSABLE_EMAIL_ERROR_MESSAGE =
  'Email sementara (disposable) tidak diperbolehkan. Gunakan email aktif yang valid.';

export const INVALID_EMAIL_DOMAIN_ERROR_MESSAGE =
  'Domain email tidak valid atau tidak dapat menerima email. Periksa kembali alamat email Anda.';

/**
 * Daftar tambahan domain email sementara yang bisa ditambah manual
 * jika ada layanan temp mail baru yang belum masuk ke package.
 */
const CUSTOM_DISPOSABLE_DOMAINS: readonly string[] = [
  'temp-mail.io',
  'tempmailo.com',
  'emailondeck.com',
  'internxt.com',
  'moakt.cc',
  'mail.tm',
  'mail.gw',
  'dropmail.me',
  '10mail.org',
  'minuteinbox.com',
];

/**
 * Provider email populer yang terpercaya — melewati pengecekan DNS/API eksternal
 * agar pendaftaran mayoritas pengguna tetap instan (0 ms).
 */
const TRUSTED_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.co.id',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'me.com',
  'proton.me',
  'protonmail.com',
]);

const DISPOSABLE_DOMAIN_SET: Set<string> = new Set([
  ...disposableDomainsList.map((domain) => domain.trim().toLowerCase()),
  ...wildcardDisposableDomainsList.map((domain) => domain.trim().toLowerCase()),
  ...CUSTOM_DISPOSABLE_DOMAINS,
]);

const REMOTE_CHECK_TIMEOUT_MS = 2_000;
const DOMAIN_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 jam
const DOMAIN_CACHE_MAX_SIZE = 5_000;

export type EmailDomainCheckResult =
  | { allowed: true }
  | { allowed: false; reason: 'DISPOSABLE_DOMAIN' | 'NO_MX_RECORD'; message: string };

interface CachedDomainEntry {
  result: EmailDomainCheckResult;
  expiresAt: number;
}

const domainCheckCache = new Map<string, CachedDomainEntry>();

export interface VerifyEmailDomainDeps {
  resolveMx?: (hostname: string) => Promise<Array<{ exchange: string; priority: number }>>;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

export function clearEmailDomainCheckCache(): void {
  domainCheckCache.clear();
}

function getEnvBlockedDomains(): Set<string> {
  const raw = process.env.BLOCKED_EMAIL_DOMAINS;
  if (!raw) return new Set();

  return new Set(
    raw
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean)
  );
}

export function extractEmailDomain(email: string): string | null {
  const normalized = email.trim().toLowerCase();
  const atIndex = normalized.lastIndexOf('@');
  if (atIndex <= 0 || atIndex === normalized.length - 1) {
    return null;
  }

  const domain = normalized.slice(atIndex + 1).replace(/\.+$/, '');
  return domain.length > 0 ? domain : null;
}

export function isDisposableEmailDomain(domain: string): boolean {
  const normalizedDomain = domain.trim().toLowerCase().replace(/\.+$/, '');
  if (!normalizedDomain) return false;

  const envBlocked = getEnvBlockedDomains();
  const labels = normalizedDomain.split('.');

  // Cek domain persis dan seluruh parent domain-nya (minimal 2 label, mis. example.com)
  for (let i = 0; i <= labels.length - 2; i += 1) {
    const candidate = labels.slice(i).join('.');
    if (DISPOSABLE_DOMAIN_SET.has(candidate) || envBlocked.has(candidate)) {
      return true;
    }
  }

  return false;
}

export function isDisposableEmail(email: string): boolean {
  const domain = extractEmailDomain(email);
  if (!domain) return false;
  return isDisposableEmailDomain(domain);
}

function getCachedDomainResult(domain: string, nowMs: number): EmailDomainCheckResult | null {
  const entry = domainCheckCache.get(domain);
  if (!entry) return null;
  if (entry.expiresAt <= nowMs) {
    domainCheckCache.delete(domain);
    return null;
  }
  return entry.result;
}

function setCachedDomainResult(domain: string, result: EmailDomainCheckResult, nowMs: number): void {
  if (domainCheckCache.size >= DOMAIN_CACHE_MAX_SIZE) {
    const oldestKey = domainCheckCache.keys().next().value;
    if (oldestKey) {
      domainCheckCache.delete(oldestKey);
    }
  }
  domainCheckCache.set(domain, {
    result,
    expiresAt: nowMs + DOMAIN_CACHE_TTL_MS,
  });
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('TIMEOUT')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function checkMxRecords(
  domain: string,
  resolveMxFn: (hostname: string) => Promise<Array<{ exchange: string; priority: number }>>,
  timeoutMs: number
): Promise<'VALID' | 'NO_MX' | 'DISPOSABLE_MX' | 'TRANSIENT_ERROR'> {
  try {
    const records = await withTimeout(resolveMxFn(domain), timeoutMs);
    if (!Array.isArray(records) || records.length === 0) {
      return 'NO_MX';
    }

    const hasDisposableMx = records.some(
      (record) => typeof record.exchange === 'string' && isDisposableEmailDomain(record.exchange)
    );
    if (hasDisposableMx) {
      return 'DISPOSABLE_MX';
    }

    return 'VALID';
  } catch (err: unknown) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code)
        : '';
    if (code === 'ENOTFOUND' || code === 'ENODATA' || code === 'ENOTIMP') {
      return 'NO_MX';
    }
    return 'TRANSIENT_ERROR';
  }
}

async function fetchJsonWithTimeout(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number
): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    return typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function checkRemoteDisposableApi(
  domain: string,
  fetchFn: typeof fetch,
  timeoutMs: number
): Promise<'DISPOSABLE' | 'CLEAN' | 'UNAVAILABLE'> {
  // 1. Kickbox Open Disposable API (gratis, tanpa API key)
  const kickbox = await fetchJsonWithTimeout(
    `https://open.kickbox.com/v1/disposable/${encodeURIComponent(domain)}`,
    fetchFn,
    timeoutMs
  );
  if (kickbox && typeof kickbox.disposable === 'boolean') {
    return kickbox.disposable ? 'DISPOSABLE' : 'CLEAN';
  }

  // 2. Fallback: Disify API (gratis, tanpa API key)
  const disify = await fetchJsonWithTimeout(
    `https://disify.com/api/email/${encodeURIComponent(`check@${domain}`)}`,
    fetchFn,
    timeoutMs
  );
  if (disify && typeof disify.disposable === 'boolean') {
    return disify.disposable ? 'DISPOSABLE' : 'CLEAN';
  }

  return 'UNAVAILABLE';
}

/**
 * Validasi hybrid domain email pendaftaran:
 * 1. Blocklist lokal + custom + env (0 ms)
 * 2. Provider terpercaya (bypass remote check)
 * 3. Cache hasil per domain (24 jam)
 * 4. DNS MX Record check + MX host check
 * 5. API real-time (Kickbox -> fallback Disify), fail-open jika timeout/gangguan
 */
export async function verifyRegistrationEmailDomain(
  email: string,
  deps: VerifyEmailDomainDeps = {}
): Promise<EmailDomainCheckResult> {
  const domain = extractEmailDomain(email);
  if (!domain) {
    return {
      allowed: false,
      reason: 'NO_MX_RECORD',
      message: INVALID_EMAIL_DOMAIN_ERROR_MESSAGE,
    };
  }

  // Layer 1: Blocklist lokal (package + wildcard + custom + env)
  if (isDisposableEmailDomain(domain)) {
    return {
      allowed: false,
      reason: 'DISPOSABLE_DOMAIN',
      message: DISPOSABLE_EMAIL_ERROR_MESSAGE,
    };
  }

  // Fast-path untuk provider umum terpercaya
  if (TRUSTED_EMAIL_DOMAINS.has(domain)) {
    return { allowed: true };
  }

  // Opsi nonaktifkan remote check via env (misal di lingkungan offline)
  if (process.env.REGISTRATION_EMAIL_REMOTE_CHECK === 'false') {
    return { allowed: true };
  }

  const nowMs = (deps.now ?? Date.now)();
  const cached = getCachedDomainResult(domain, nowMs);
  if (cached) {
    return cached;
  }

  const timeoutMs = deps.timeoutMs ?? REMOTE_CHECK_TIMEOUT_MS;
  const resolveMxFn = deps.resolveMx ?? dns.resolveMx;
  const fetchFn = deps.fetchFn ?? fetch;

  // Layer 2: DNS MX Record check + cek apakah MX host adalah layanan disposable
  const mxStatus = await checkMxRecords(domain, resolveMxFn, timeoutMs);
  if (mxStatus === 'NO_MX') {
    const result: EmailDomainCheckResult = {
      allowed: false,
      reason: 'NO_MX_RECORD',
      message: INVALID_EMAIL_DOMAIN_ERROR_MESSAGE,
    };
    setCachedDomainResult(domain, result, nowMs);
    return result;
  }
  if (mxStatus === 'DISPOSABLE_MX') {
    const result: EmailDomainCheckResult = {
      allowed: false,
      reason: 'DISPOSABLE_DOMAIN',
      message: DISPOSABLE_EMAIL_ERROR_MESSAGE,
    };
    setCachedDomainResult(domain, result, nowMs);
    return result;
  }

  // Layer 3: API real-time disposable check (Kickbox -> fallback Disify)
  const apiStatus = await checkRemoteDisposableApi(domain, fetchFn, timeoutMs);
  if (apiStatus === 'DISPOSABLE') {
    const result: EmailDomainCheckResult = {
      allowed: false,
      reason: 'DISPOSABLE_DOMAIN',
      message: DISPOSABLE_EMAIL_ERROR_MESSAGE,
    };
    setCachedDomainResult(domain, result, nowMs);
    return result;
  }

  if (apiStatus === 'CLEAN' && mxStatus === 'VALID') {
    const result: EmailDomainCheckResult = { allowed: true };
    setCachedDomainResult(domain, result, nowMs);
    return result;
  }

  // Fail-open jika DNS/API eksternal sedang gangguan atau timeout (tanpa di-cache)
  return { allowed: true };
}
