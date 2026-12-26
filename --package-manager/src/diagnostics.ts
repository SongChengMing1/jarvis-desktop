export const APP_FALLBACK_VERSION = '2.1.0-alpha.2';

export interface AppDiagnostics {
  version: string;
  os: string;
  arch: string;
  logDir: string | null;
  logPath: string | null;
  configRecoveryBackup: string | null;
  previousUncleanExit: boolean;
}

export type DiagnosticLevel = 'info' | 'warn' | 'error';

export interface FrontendLogPayload {
  level: DiagnosticLevel;
  scope: string;
  message: string;
}

const SENSITIVE_KV_RE = /(["']?(?:master[_-]?password|current[_-]?password|new[_-]?password|password|passphrase|api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|private[_-]?key|secret|token|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&}]+)/gi;
const SENSITIVE_PREFIX_RE = /\b(?:sk-(?:live-|test-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|glpat-[A-Za-z0-9_-]{10,}|xox[bp]-[A-Za-z0-9-]{10,}|GOCSPX-[A-Za-z0-9_-]{8,}|ya29\.[A-Za-z0-9._-]{12,}|1\/\/[A-Za-z0-9._-]{12,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?)\b/g;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

export function sanitizeSensitiveText(raw: string): string {
  return raw
    .replace(PEM_RE, '[REDACTED]')
    .replace(BEARER_RE, '$1[REDACTED]')
    .replace(SENSITIVE_KV_RE, '$1[REDACTED]')
    .replace(SENSITIVE_PREFIX_RE, '[REDACTED]');
}

export function defaultDiagnostics(nativeWindows: boolean): AppDiagnostics {
  return {
    version: APP_FALLBACK_VERSION,
    os: nativeWindows ? 'windows' : 'browser',
    arch: nativeWindows ? 'x86_64' : 'web',
    logDir: null,
    logPath: null,
    configRecoveryBackup: null,
    previousUncleanExit: false,
  };
}

export function normalizeDiagnostics(raw: unknown, nativeWindows: boolean): AppDiagnostics {
  const fallback = defaultDiagnostics(nativeWindows);
  if (!raw || typeof raw !== 'object') return fallback;
  const input = raw as Partial<AppDiagnostics>;
  return {
    version: typeof input.version === 'string' && input.version.trim()
      ? input.version.trim()
      : fallback.version,
    os: typeof input.os === 'string' && input.os.trim() ? input.os.trim() : fallback.os,
    arch: typeof input.arch === 'string' && input.arch.trim() ? input.arch.trim() : fallback.arch,
    logDir: typeof input.logDir === 'string' && input.logDir.trim() ? input.logDir.trim() : null,
    logPath: typeof input.logPath === 'string' && input.logPath.trim() ? input.logPath.trim() : null,
    configRecoveryBackup: typeof input.configRecoveryBackup === 'string' && input.configRecoveryBackup.trim()
      ? input.configRecoveryBackup.trim()
      : null,
    previousUncleanExit: input.previousUncleanExit === true,
  };
}

export function formatVersionBadge(version: string): string {
  const clean = version.trim().replace(/^v/i, '');
  return `v${clean || APP_FALLBACK_VERSION}`;
}

export interface ReporterOptions {
  maxPerWindow?: number;
  windowMs?: number;
  dedupeMs?: number;
  now?: () => number;
}

export function createFrontendErrorReporter(
  emit: (payload: FrontendLogPayload) => void,
  options: ReporterOptions = {},
) {
  const maxPerWindow = options.maxPerWindow ?? 8;
  const windowMs = options.windowMs ?? 60_000;
  const dedupeMs = options.dedupeMs ?? 15_000;
  const now = options.now ?? (() => Date.now());
  const timestamps: number[] = [];
  const lastSeen = new Map<string, number>();

  return (level: DiagnosticLevel, scope: string, rawMessage: string): boolean => {
    const message = sanitizeSensitiveText(rawMessage).replace(/\s+/g, ' ').trim().slice(0, 420);
    if (!message) return false;
    const cleanScope = scope.trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 28) || 'runtime';
    const ts = now();

    while (timestamps.length > 0 && ts - timestamps[0] >= windowMs) {
      timestamps.shift();
    }
    if (timestamps.length >= maxPerWindow) return false;

    const key = `${level}:${cleanScope}:${message}`;
    const prev = lastSeen.get(key);
    if (prev !== undefined && ts - prev < dedupeMs) return false;

    lastSeen.set(key, ts);
    if (lastSeen.size > 40) {
      const oldestKey = lastSeen.keys().next().value;
      if (oldestKey !== undefined) lastSeen.delete(oldestKey);
    }
    timestamps.push(ts);
    emit({ level, scope: cleanScope, message });
    return true;
  };
}

export function describeUnknownReason(reason: unknown): string {
  if (reason instanceof Error) {
    return sanitizeSensitiveText(`${reason.name}: ${reason.message}`);
  }
  if (typeof reason === 'string') return sanitizeSensitiveText(reason);
  if (typeof reason === 'number' || typeof reason === 'boolean') return String(reason);
  if (reason && typeof reason === 'object') {
    const obj = reason as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    const msg = typeof obj.message === 'string' ? obj.message.trim() : '';
    if (name && msg) return sanitizeSensitiveText(`${name}: ${msg}`);
    if (msg) return sanitizeSensitiveText(msg);
    if (name) return sanitizeSensitiveText(name);
    return '[Object]';
  }
  return 'Unknown error';
}

export function installGlobalErrorHooks(
  report: (level: DiagnosticLevel, scope: string, message: string) => boolean,
) {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;

  window.addEventListener('error', event => {
    const loc = event.filename
      ? `${event.filename.split('/').pop()}:${event.lineno || 0}:${event.colno || 0}`
      : 'window';
    const msg = event.error instanceof Error
      ? `${event.error.name}: ${event.error.message}`
      : (event.message || '未捕获脚本错误');
    report('error', 'error', `${msg} (${loc})`);
  });

  window.addEventListener('unhandledrejection', event => {
    report('error', 'promise', describeUnknownReason(event.reason));
  });
}
