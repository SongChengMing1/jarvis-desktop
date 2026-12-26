import { invoke } from '@tauri-apps/api/core';

const MAX_EXTERNAL_URL_LEN = 2048;

export interface SafeUrlOptions {
  allowLoopback?: boolean;
}

function isLoopbackHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '0.0.0.0' || host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1' || host === '0:0:0:0:0:0:0:0') {
    return true;
  }
  // Standard IPv4 loopback 127.0.0.0/8 (WHATWG URL normalizes decimal/hex/octal IPv4 to dotted quad).
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true;
  // IPv4-mapped IPv6 loopback (::ffff:127.x.x.x or ::ffff:7fxx:xxxx)
  if (/^(?:0*:){0,5}ffff:(?:127(?:\.\d{1,3}){3}|7f[0-9a-f]{2}:[0-9a-f]{1,4})$/.test(host)) return true;
  if (/^(?:0*:){0,5}ffff:(?:0\.0\.0\.0|0{1,4}:0{1,4})$/.test(host)) return true;
  return false;
}

/**
 * Strict client-side allowlist mirroring Rust `shell::validate_external_url`.
 * Permits only clean http(s) URLs with non-empty host, no credentials,
 * no control characters/whitespace/backslashes/quotes, and no loopback targets.
 */
export function safeExternalHref(
  raw: string | undefined | null,
  options?: SafeUrlOptions,
): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_EXTERNAL_URL_LEN) return null;
  // Reject control chars, internal whitespace, backslashes, and quotes.
  if (/[\u0000-\u0020\u007f\\"'<>]/.test(trimmed)) return null;
  // Require strict http(s):// followed immediately by a non-slash authority (blocks http:///C:/... and http://C:/...).
  if (!/^https?:\/\/[^/?#]/i.test(trimmed)) return null;
  if (/^https?:\/\/[A-Za-z]:(?:\/|$)/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    if (!options?.allowLoopback && isLoopbackHost(parsed.hostname)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export async function openSafeExternalUrl(
  raw: string | undefined | null,
  nativeWindows: boolean,
  invokeFn?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>,
): Promise<boolean> {
  const safe = safeExternalHref(raw);
  if (!safe) return false;
  if (nativeWindows) {
    const call = invokeFn ?? invoke;
    await call<void>('open_external_url', { url: safe });
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(safe, '_blank', 'noopener,noreferrer');
    return true;
  }
  return false;
}
