import { APP_FALLBACK_VERSION } from './diagnostics.ts';

export type UpdateCheckState = 'idle' | 'upToDate' | 'updateAvailable' | 'error';

export type UpdateErrorKind =
  | 'offline'
  | 'timeout'
  | 'rateLimited'
  | 'tls'
  | 'server'
  | 'parse';

export interface UpdaterPreferences {
  autoCheck: boolean;
  includePrerelease: boolean | null;
  skippedVersion: string | null;
  snoozeUntilUnix: number | null;
}

export interface UpdateReleaseInfo {
  version: string;
  tagName: string;
  name: string;
  publishedAt: string | null;
  isPrerelease: boolean;
  releaseUrl: string;
  notes: string[];
  notesTruncated: boolean;
  installerAssetName: string | null;
  installerAssetSize: number | null;
}

export interface UpdateStatusSnapshot {
  currentVersion: string;
  effectiveIncludePrerelease: boolean;
  preferences: UpdaterPreferences;
  state: UpdateCheckState;
  latest: UpdateReleaseInfo | null;
  lastCheckedAtUnix: number | null;
  fromCache: boolean;
  isSkipped: boolean;
  isSnoozed: boolean;
  shouldNotifyBanner: boolean;
  errorKind: UpdateErrorKind | null;
  errorMessage: string | null;
  retryAfterSeconds: number | null;
}

export interface ParsedSemVer {
  major: number;
  minor: number;
  patch: number;
  pre: (number | string)[];
}

export const PREVIEW_UPDATER_KEY = 'trove.updater.preview.v1';

const REPO_OWNER = 'SongChengMing1';
const REPO_NAME = 'jarvis-desktop';
const ALLOWED_RELEASES_ROOT = `/${REPO_OWNER}/${REPO_NAME}/releases`;
const ALLOWED_RELEASES_TAG_PREFIX = `${ALLOWED_RELEASES_ROOT}/tag/`;
const MAX_RELEASE_URL_LEN = 512;

export function defaultUpdaterPreferences(): UpdaterPreferences {
  return {
    autoCheck: true,
    includePrerelease: null,
    skippedVersion: null,
    snoozeUntilUnix: null,
  };
}

export function parseSemVer(raw: string | undefined | null): ParsedSemVer | null {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;
  if (s[0] === 'v' || s[0] === 'V') s = s.slice(1);
  if (!s || s[0] === 'v' || s[0] === 'V') return null;

  // Split optional build metadata (+...)
  const plusIdx = s.indexOf('+');
  if (plusIdx >= 0) {
    const build = s.slice(plusIdx + 1);
    if (!build) return null;
    for (const seg of build.split('.')) {
      if (!seg || !/^[0-9A-Za-z-]+$/.test(seg)) return null;
    }
    s = s.slice(0, plusIdx);
  }

  // Split optional prerelease (-...)
  let prePart = '';
  const dashIdx = s.indexOf('-');
  if (dashIdx >= 0) {
    prePart = s.slice(dashIdx + 1);
    if (!prePart) return null;
    s = s.slice(0, dashIdx);
  }

  const coreParts = s.split('.');
  if (coreParts.length !== 3) return null;
  const nums: number[] = [];
  for (const part of coreParts) {
    if (!/^(?:0|[1-9][0-9]*)$/.test(part)) return null;
    const val = Number(part);
    if (!Number.isSafeInteger(val)) return null;
    nums.push(val);
  }

  const pre: (number | string)[] = [];
  if (prePart) {
    for (const seg of prePart.split('.')) {
      if (!seg || !/^[0-9A-Za-z-]+$/.test(seg)) return null;
      if (/^[0-9]+$/.test(seg)) {
        if (seg.length > 1 && seg.startsWith('0')) return null;
        const val = Number(seg);
        if (!Number.isSafeInteger(val)) return null;
        pre.push(val);
      } else {
        pre.push(seg);
      }
    }
  }

  return { major: nums[0], minor: nums[1], patch: nums[2], pre };
}

export function compareSemVer(a: ParsedSemVer, b: ParsedSemVer): number {
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;

  const aPre = a.pre.length > 0;
  const bPre = b.pre.length > 0;
  if (!aPre && !bPre) return 0;
  if (!aPre) return 1;
  if (!bPre) return -1;

  const minLen = Math.min(a.pre.length, b.pre.length);
  for (let i = 0; i < minLen; i++) {
    const ai = a.pre[i];
    const bi = b.pre[i];
    if (ai === bi) continue;
    const aNum = typeof ai === 'number';
    const bNum = typeof bi === 'number';
    if (aNum && bNum) return (ai as number) > (bi as number) ? 1 : -1;
    if (aNum && !bNum) return -1; // Numeric < AlphaNum per SemVer 2.0.0 §11.4.3
    if (!aNum && bNum) return 1;
    return (ai as string) > (bi as string) ? 1 : -1;
  }
  if (a.pre.length === b.pre.length) return 0;
  return a.pre.length > b.pre.length ? 1 : -1;
}

export function isPrereleaseVersion(version: string): boolean {
  const parsed = parseSemVer(version);
  return Boolean(parsed && parsed.pre.length > 0);
}

/**
 * Strict frontend second-line defense mirroring Rust `updater::validate_github_release_url`.
 */
export function isTrustedReleaseUrl(raw: string | undefined | null): boolean {
  if (!raw || typeof raw !== 'string') return false;
  if (raw.length === 0 || raw.length > MAX_RELEASE_URL_LEN) return false;
  if (/[\u0000-\u0020\u007f\\]/.test(raw)) return false;
  // Reject raw path traversal markers before URL normalization hides them.
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(raw.replace(/^https:\/\/[^/]+/i, ''))) return false;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return false;
    if (url.username !== '' || url.password !== '' || url.port !== '') return false;
    if (url.hostname.toLowerCase() !== 'github.com') return false;
    if (url.search !== '' || url.hash !== '') return false;

    const path = url.pathname;
    if (path === ALLOWED_RELEASES_ROOT) return true;
    if (!path.startsWith(ALLOWED_RELEASES_TAG_PREFIX)) return false;
    const tagSegment = path.slice(ALLOWED_RELEASES_TAG_PREFIX.length);
    if (!tagSegment || tagSegment.includes('/') || tagSegment === '.' || tagSegment === '..') {
      return false;
    }
    return /^[A-Za-z0-9._+-]+$/.test(tagSegment);
  } catch {
    return false;
  }
}

export function formatRelativeCheckTime(unixSec: number | null, nowUnixSec = Math.floor(Date.now() / 1000)): string {
  if (unixSec === null || !Number.isFinite(unixSec) || unixSec <= 0) return '尚未检查';
  const diff = Math.max(0, Math.floor(nowUnixSec - unixSec));
  if (diff < 60) return '刚刚检查';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前检查`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前检查`;
  return `${Math.floor(diff / 86400)} 天前检查`;
}

export function formatAssetSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function formatPublishedDate(iso: string | null | undefined): string {
  if (!iso || typeof iso !== 'string') return '';
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(iso.trim());
  return m ? m[1] : '';
}

export function formatUpdateSummaryText(
  snapshot: UpdateStatusSnapshot,
  nowUnixSec = Math.floor(Date.now() / 1000),
): string {
  if (snapshot.state === 'error') {
    return snapshot.errorMessage || '更新服务暂时不可用，请稍后重试';
  }
  if (snapshot.state === 'updateAvailable' && snapshot.latest) {
    const suffix = snapshot.isSkipped ? '（已跳过）' : '';
    return `发现新版本 v${snapshot.latest.version}${suffix}`;
  }
  if (snapshot.state === 'upToDate') {
    return `已是最新版本 · ${formatRelativeCheckTime(snapshot.lastCheckedAtUnix, nowUnixSec)}`;
  }
  return formatRelativeCheckTime(snapshot.lastCheckedAtUnix, nowUnixSec);
}

export interface PreviewStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function normalizeUpdaterPreferences(raw: unknown): UpdaterPreferences {
  const base = defaultUpdaterPreferences();
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Partial<UpdaterPreferences>;
  const skipped = typeof obj.skippedVersion === 'string' && parseSemVer(obj.skippedVersion)
    ? obj.skippedVersion.trim().replace(/^v/i, '')
    : null;
  const snooze = typeof obj.snoozeUntilUnix === 'number' && Number.isFinite(obj.snoozeUntilUnix) && obj.snoozeUntilUnix > 0
    ? Math.floor(obj.snoozeUntilUnix)
    : null;
  return {
    autoCheck: typeof obj.autoCheck === 'boolean' ? obj.autoCheck : base.autoCheck,
    includePrerelease: typeof obj.includePrerelease === 'boolean' ? obj.includePrerelease : null,
    skippedVersion: skipped,
    snoozeUntilUnix: snooze,
  };
}

export function loadPreviewUpdaterPrefs(storage?: PreviewStorageLike | null): UpdaterPreferences {
  const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
  if (!store) return defaultUpdaterPreferences();
  try {
    const raw = store.getItem(PREVIEW_UPDATER_KEY);
    if (!raw) return defaultUpdaterPreferences();
    return normalizeUpdaterPreferences(JSON.parse(raw));
  } catch {
    return defaultUpdaterPreferences();
  }
}

export function savePreviewUpdaterPrefs(
  prefs: UpdaterPreferences,
  storage?: PreviewStorageLike | null,
): UpdaterPreferences {
  const clean = normalizeUpdaterPreferences(prefs);
  const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
  if (store) {
    try {
      store.setItem(PREVIEW_UPDATER_KEY, JSON.stringify(clean));
    } catch {
      // Ignore storage error.
    }
  }
  return clean;
}

export function createMockReleaseInfo(): UpdateReleaseInfo {
  return {
    version: '2.1.0-alpha.3',
    tagName: 'v2.1.0-alpha.3',
    name: 'Trove v2.1.0-alpha.3',
    publishedAt: '2026-12-26T08:00:00Z',
    isPrerelease: true,
    releaseUrl: 'https://github.com/SongChengMing1/jarvis-desktop/releases/tag/v2.1.0-alpha.3',
    notes: [
      '密码本修复网址粘贴重复拼接并升级剪贴板自动清理与自动锁定机制',
      '笔记本与对话渲染链路增强外链校验与矢量图安全过滤',
      '新增温润克制的版本更新检测与更新详情确认弹窗',
    ],
    notesTruncated: false,
    installerAssetName: 'Trove_2.1.0-alpha.3_x64-setup.exe',
    installerAssetSize: 12_980_000,
  };
}

export function evaluateUpdateSnapshot(options: {
  currentVersion?: string;
  preferences: UpdaterPreferences;
  candidate: UpdateReleaseInfo | null;
  lastCheckedAtUnix: number | null;
  fromCache?: boolean;
  nowUnixSec?: number;
}): UpdateStatusSnapshot {
  const currentVersion = (options.currentVersion || APP_FALLBACK_VERSION).replace(/^v/i, '');
  const nowUnix = options.nowUnixSec ?? Math.floor(Date.now() / 1000);
  const curParsed = parseSemVer(currentVersion);
  const effectiveIncludePrerelease = options.preferences.includePrerelease ?? Boolean(curParsed && curParsed.pre.length > 0);
  const candidate = options.candidate;

  if (!candidate || !isTrustedReleaseUrl(candidate.releaseUrl)) {
    return {
      currentVersion,
      effectiveIncludePrerelease,
      preferences: options.preferences,
      state: options.lastCheckedAtUnix ? 'upToDate' : 'idle',
      latest: null,
      lastCheckedAtUnix: options.lastCheckedAtUnix,
      fromCache: Boolean(options.fromCache),
      isSkipped: false,
      isSnoozed: false,
      shouldNotifyBanner: false,
      errorKind: null,
      errorMessage: null,
      retryAfterSeconds: null,
    };
  }

  const candParsed = parseSemVer(candidate.version);
  const isCandidatePre = candidate.isPrerelease || Boolean(candParsed && candParsed.pre.length > 0);
  if (!candParsed || !curParsed || (!effectiveIncludePrerelease && isCandidatePre)) {
    return {
      currentVersion,
      effectiveIncludePrerelease,
      preferences: options.preferences,
      state: options.lastCheckedAtUnix ? 'upToDate' : 'idle',
      latest: null,
      lastCheckedAtUnix: options.lastCheckedAtUnix,
      fromCache: Boolean(options.fromCache),
      isSkipped: false,
      isSnoozed: false,
      shouldNotifyBanner: false,
      errorKind: null,
      errorMessage: null,
      retryAfterSeconds: null,
    };
  }

  if (compareSemVer(candParsed, curParsed) <= 0) {
    return {
      currentVersion,
      effectiveIncludePrerelease,
      preferences: options.preferences,
      state: 'upToDate',
      latest: null,
      lastCheckedAtUnix: options.lastCheckedAtUnix,
      fromCache: Boolean(options.fromCache),
      isSkipped: false,
      isSnoozed: false,
      shouldNotifyBanner: false,
      errorKind: null,
      errorMessage: null,
      retryAfterSeconds: null,
    };
  }

  const skippedParsed = parseSemVer(options.preferences.skippedVersion);
  const isSkipped = Boolean(skippedParsed && compareSemVer(candParsed, skippedParsed) <= 0);
  const isSnoozed = Boolean(options.preferences.snoozeUntilUnix && nowUnix < options.preferences.snoozeUntilUnix);
  const shouldNotifyBanner = !isSkipped && !isSnoozed;

  return {
    currentVersion,
    effectiveIncludePrerelease,
    preferences: options.preferences,
    state: 'updateAvailable',
    latest: candidate,
    lastCheckedAtUnix: options.lastCheckedAtUnix,
    fromCache: Boolean(options.fromCache),
    isSkipped,
    isSnoozed,
    shouldNotifyBanner,
    errorKind: null,
    errorMessage: null,
    retryAfterSeconds: null,
  };
}
