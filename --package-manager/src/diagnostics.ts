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
    const message = rawMessage.replace(/\s+/g, ' ').trim().slice(0, 420);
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

function describeUnknownReason(reason: unknown): string {
  if (reason instanceof Error) {
    return `${reason.name}: ${reason.message}`;
  }
  if (typeof reason === 'string') return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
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
