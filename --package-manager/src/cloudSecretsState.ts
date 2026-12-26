import { safeExternalHref } from './safeUrl.ts';

export type VaultEntryKind = 'website' | 'api_key' | 'server' | 'note';

export interface VaultCustomField {
  label: string;
  value: string;
  secret: boolean;
}

export interface VaultEntrySummary {
  id: string;
  kind: VaultEntryKind;
  title: string;
  subtitleMasked: string;
  tags: string[];
  favorite: boolean;
  updatedAt: number;
}

export interface VaultEntry {
  id: string;
  kind: VaultEntryKind;
  title: string;
  url: string;
  username: string;
  password: string;
  contact: string;
  baseUrl: string;
  host: string;
  port: string;
  notes: string;
  tags: string[];
  favorite: boolean;
  customFields: VaultCustomField[];
  createdAt: number;
  updatedAt: number;
}

export interface VaultEntryInput {
  id?: string;
  kind: VaultEntryKind;
  title: string;
  url: string;
  username: string;
  password: string;
  contact: string;
  baseUrl: string;
  host: string;
  port: string;
  notes: string;
  tags: string[];
  favorite: boolean;
  customFields: VaultCustomField[];
}

export interface VaultPublicStatus {
  initialized: boolean;
  unlocked: boolean;
  entryCount: number | null;
  idleLockMinutes: number;
  lockOnHide?: boolean;
  offlineOnly: boolean;
  hasConflict: boolean;
  remoteModifiedTime: string | null;
  localSnapshotCount: number;
}

export interface SecretCharToken {
  char: string;
  kind: 'letter' | 'digit' | 'symbol';
  groupBreak: boolean;
}

export interface PasswordGenOptions {
  length: number;
  uppercase: boolean;
  lowercase: boolean;
  digits: boolean;
  symbols: boolean;
  avoidAmbiguous: boolean;
}

export const VALID_IDLE_LOCK_MINUTES = [0, 1, 3, 5, 10] as const;
export const DEFAULT_IDLE_LOCK_MINUTES = 5;

export const VAULT_KIND_META: Record<VaultEntryKind, { label: string; short: string; icon: string }> = {
  website: { label: '网站 / 应用', short: '网站', icon: '◈' },
  api_key: { label: 'API Key / Token', short: 'API', icon: '⚿' },
  server: { label: '服务器 / SSH / DB', short: '服务器', icon: '▣' },
  note: { label: '私密备忘', short: '备忘', icon: '▤' },
};

// 256 distinct, easy-to-type English words (8 bits of entropy per word).
export const PASSPHRASE_WORDS: readonly string[] = [
  'acorn', 'agate', 'alder', 'almond', 'alpha', 'amber', 'anchor', 'anise',
  'anvil', 'apron', 'arbor', 'arch', 'arrow', 'aspen', 'aster', 'atlas',
  'atoll', 'attic', 'aurora', 'badge', 'baker', 'bamboo', 'banjo', 'barge',
  'barley', 'barrel', 'basalt', 'basin', 'basket', 'bayou', 'beacon', 'beaker',
  'beech', 'belfry', 'berry', 'beryl', 'birch', 'bison', 'blade', 'blaze',
  'bloom', 'bluff', 'board', 'bobbin', 'bonfire', 'bonsai', 'border', 'boulder',
  'bounty', 'branch', 'brass', 'breeze', 'briar', 'brick', 'bridge', 'brine',
  'brook', 'brush', 'buckle', 'budget', 'bugle', 'bundle', 'burlap', 'button',
  'cabin', 'cable', 'cactus', 'cairn', 'calico', 'camel', 'camera', 'canopy',
  'canvas', 'canyon', 'caper', 'carafe', 'carbon', 'carpet', 'carrot', 'carve',
  'castle', 'cedar', 'celery', 'cellar', 'chalk', 'chapel', 'charm', 'cherry',
  'chime', 'chisel', 'cider', 'cinder', 'cipher', 'citron', 'citrus', 'clasp',
  'cliff', 'cloak', 'clover', 'cobalt', 'cobble', 'cocoa', 'coffee', 'collar',
  'column', 'comet', 'compass', 'condor', 'copper', 'coral', 'cornet', 'cosmos',
  'cotton', 'cougar', 'cradle', 'crane', 'crater', 'crayon', 'creek', 'crest',
  'cricket', 'crocus', 'crown', 'crystal', 'curlew', 'custom', 'cypress', 'dagger',
  'dahlia', 'daisy', 'dancer', 'dapple', 'delta', 'denim', 'desert', 'diadem',
  'dimple', 'dipper', 'dolmen', 'domino', 'donkey', 'dorsal', 'drake', 'drift',
  'drizzle', 'drum', 'dune', 'dusk', 'eagle', 'easel', 'ebony', 'echo',
  'eddy', 'egret', 'elder', 'elm', 'ember', 'emerald', 'engine', 'ermine',
  'estuary', 'fable', 'fabric', 'facet', 'falcon', 'fallow', 'fennel', 'ferret',
  'ferry', 'fescue', 'fiddle', 'field', 'figment', 'fillet', 'finch', 'fjord',
  'flagon', 'flannel', 'flax', 'fleece', 'flint', 'flora', 'flute', 'flux',
  'fodder', 'foliage', 'forest', 'forge', 'fossil', 'fountain', 'foxhound', 'fresco',
  'frigate', 'frond', 'frost', 'funnel', 'furlong', 'furrow', 'gable', 'galaxy',
  'galley', 'gambit', 'gander', 'garnet', 'gasket', 'gazebo', 'gecko', 'geyser',
  'ginger', 'ginkgo', 'glade', 'glider', 'glint', 'globe', 'gopher', 'gorge',
  'gossamer', 'granite', 'gravel', 'griffin', 'grocer', 'grotto', 'grouse', 'grove',
  'guinea', 'guitar', 'gully', 'gusto', 'halcyon', 'hamlet', 'hammer', 'hammock',
  'harbor', 'harvest', 'hazel', 'heather', 'helix', 'hemlock', 'herald', 'heron',
  'hickory', 'hollow', 'honey', 'horizon', 'hornet', 'hummock', 'hyacinth', 'ibex',
  'icicle', 'indigo', 'inlet', 'iris', 'island', 'ivory', 'jasper', 'juniper',
];

export function normalizeIdleLockMinutes(raw: number | undefined | null): number {
  const n = Number(raw);
  return (VALID_IDLE_LOCK_MINUTES as readonly number[]).includes(n) ? n : DEFAULT_IDLE_LOCK_MINUTES;
}

const INTERNAL_TECH_TERMS_RE = /\b(?:Argon2id|Argon2|AES-256-GCM|AES-GCM|DPAPI|KDF|PBKDF2|Salt|Nonce|base64|SHA-?256|AAD|WinHTTP|OAuth|Zeroize)\b/i;

/**
 * Translates backend or low-level cryptographic/system error strings into natural
 * Chinese copy so internal implementation terms never leak into user-facing UI.
 */
export function formatUserFacingVaultError(err: unknown, fallback = '操作失败，请稍后重试'): string {
  const raw = (err instanceof Error ? err.message : String(err ?? '')).trim();
  if (!raw) return fallback;

  if (/DPAPI/i.test(raw)) {
    return '系统安全凭据读取失败，请重新连接';
  }
  if (/初始化\s*(?:Argon2id|AES-256-GCM|AES-GCM)|(?:Argon2id|KDF)\s*密钥派生/i.test(raw)) {
    return '密码库安全服务初始化失败，请稍后重试';
  }
  if (/(?:KDF|Salt|Nonce|base64|AAD|AES-256-GCM|AES-GCM|Argon2)/i.test(raw)) {
    return '密码库安全校验失败，请检查文件是否损坏或主密码是否正确';
  }
  if (INTERNAL_TECH_TERMS_RE.test(raw)) {
    return raw
      .replace(/\b(?:Argon2id|Argon2|AES-256-GCM|AES-GCM|KDF|PBKDF2|Salt|Nonce|AAD)\b/gi, '安全校验')
      .replace(/\bDPAPI\b/gi, '系统凭据')
      .replace(/\bbase64\b/gi, '数据编码')
      .replace(/\bSHA-?256\b/gi, '校验摘要')
      .replace(/\bWinHTTP\b/gi, '网络服务')
      .replace(/\bOAuth\b/gi, '授权')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }
  return raw;
}

export function maskAccountHint(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '—';
  const atIdx = trimmed.indexOf('@');
  if (atIdx > 0) {
    const local = trimmed.slice(0, atIdx);
    const domain = trimmed.slice(atIdx + 1);
    return `${local.length <= 1 ? '*' : `${local[0]}***`}@${domain}`;
  }
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed.replace(/^https?:\/\//, '').split('/')[0].slice(0, 36);
  }
  if (trimmed.length <= 3) return `${trimmed[0]}**`;
  if (trimmed.length <= 8) return `${trimmed[0]}***${trimmed[trimmed.length - 1]}`;
  return `${trimmed.slice(0, 2)}***${trimmed.slice(-3)}`;
}

/**
 * Classifies each character for color-coded monospace display and inserts a
 * visual group break every 4 characters. The underlying secret string copied
 * to the clipboard is NEVER modified with spaces.
 */
export function classifySecretGroups(secret: string): SecretCharToken[] {
  const chars = Array.from(secret);
  return chars.map((char, index) => {
    let kind: SecretCharToken['kind'] = 'symbol';
    if (/[A-Za-z]/.test(char)) kind = 'letter';
    else if (/[0-9]/.test(char)) kind = 'digit';
    return {
      char,
      kind,
      groupBreak: index > 0 && index % 4 === 0,
    };
  });
}

const SAFE_SSH_HOST_RE = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9][A-Za-z0-9._:-]*)$/;
const SAFE_SSH_USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

export function formatServerConnectCommand(entry: Pick<VaultEntry, 'username' | 'host' | 'port'>): string {
  const host = entry.host.trim();
  if (!host || host.startsWith('-') || !SAFE_SSH_HOST_RE.test(host)) return '';
  const user = entry.username.trim();
  if (user && (user.startsWith('-') || !SAFE_SSH_USER_RE.test(user))) return '';
  const port = entry.port.trim();
  if (port) {
    if (!/^\d{1,5}$/.test(port)) return '';
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return '';
  }
  const target = user ? `${user}@${host}` : host;
  if (port && port !== '22') {
    return `ssh ${target} -p ${port}`;
  }
  return `ssh ${target}`;
}

/**
 * Unbiased rejection-sampling CSPRNG integer in [0, max).
 * Fail-closed: never falls back to Math.random().
 */
export function secureRandomInt(max: number): number {
  if (!Number.isInteger(max) || max <= 0 || max > 0x1_0000_0000) {
    throw new Error('无效的随机范围');
  }
  if (max === 1) return 0;
  const g = globalThis.crypto;
  if (!g || typeof g.getRandomValues !== 'function') {
    throw new Error('当前环境缺少安全随机数生成器');
  }
  const limit = Math.floor(0x1_0000_0000 / max) * max;
  const arr = new Uint32Array(1);
  let value = 0;
  do {
    g.getRandomValues(arr);
    value = arr[0];
  } while (value >= limit);
  return value % max;
}

export function generateRandomPassword(options: PasswordGenOptions): string {
  const length = Math.max(12, Math.min(32, Math.floor(options.length)));
  let upper = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let lower = 'abcdefghijklmnopqrstuvwxyz';
  let digits = '0123456789';
  let symbols = '!@#$%^&*()-_=+[]{}';

  if (options.avoidAmbiguous) {
    upper = upper.replace(/[OI]/g, '');
    lower = lower.replace(/[l]/g, '');
    digits = digits.replace(/[01]/g, '');
  }

  const pools: string[] = [];
  if (options.uppercase) pools.push(upper);
  if (options.lowercase) pools.push(lower);
  if (options.digits) pools.push(digits);
  if (options.symbols) pools.push(symbols);
  if (!pools.length) pools.push(lower, digits);

  const combined = pools.join('');
  const chars: string[] = [];
  for (const pool of pools) {
    if (chars.length < length) {
      chars.push(pool[secureRandomInt(pool.length)]);
    }
  }
  while (chars.length < length) {
    chars.push(combined[secureRandomInt(combined.length)]);
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = secureRandomInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

export function generatePassphrase(wordCount = 5): string {
  const count = Math.max(3, Math.min(6, Math.floor(wordCount)));
  const picked: string[] = [];
  for (let i = 0; i < count; i++) {
    picked.push(PASSPHRASE_WORDS[secureRandomInt(PASSPHRASE_WORDS.length)]);
  }
  const num = 10 + secureRandomInt(90); // covers 10..99 inclusive
  return `${picked.join('-')}-${num}`;
}

export function estimatePassphraseEntropyBits(wordCount: number): number {
  const count = Math.max(1, Math.floor(wordCount));
  return Math.round(count * Math.log2(PASSPHRASE_WORDS.length) + Math.log2(90));
}

/** Used solely for the inline password generator strength bar. */
export function estimateEntropyBits(password: string, mode: 'random' | 'phrase' = 'random'): number {
  if (!password) return 0;
  if (mode === 'phrase') {
    const parts = password.split('-').filter(Boolean);
    const hasTrailingDigits = parts.length > 1 && /^\d{2}$/.test(parts[parts.length - 1]);
    const wordCount = hasTrailingDigits ? parts.length - 1 : parts.length;
    if (wordCount > 0) return estimatePassphraseEntropyBits(wordCount);
  }
  let pool = 0;
  if (/[a-z]/.test(password)) pool += 26;
  if (/[A-Z]/.test(password)) pool += 26;
  if (/[0-9]/.test(password)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(password)) pool += 32;
  if (pool === 0) return 0;
  return Math.round(password.length * Math.log2(pool));
}

export function validateSafeHttpUrl(raw: string): string | null {
  return safeExternalHref(raw);
}

const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const IPV4_HOST_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function parseCandidateHttpUrl(raw: string): { url: URL; preserved: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (/[\u0000-\u0020\u007f\\"'<>]/.test(trimmed)) return null;
  const hasExplicitScheme = EXPLICIT_SCHEME_RE.test(trimmed);
  if (hasExplicitScheme && !/^https?:\/\//i.test(trimmed)) return null;
  const candidate = hasExplicitScheme ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname || !url.hostname.includes('.')) return null;
    return { url, preserved: hasExplicitScheme ? trimmed : candidate };
  } catch {
    return null;
  }
}

export function inferTitleFromUrl(raw: string): string {
  const parsed = parseCandidateHttpUrl(raw);
  if (!parsed) return '';
  const host = parsed.url.hostname.toLowerCase();
  if (IPV4_HOST_RE.test(host) || host.startsWith('[')) return '';
  const cleaned = host.replace(/^www\./i, '');
  const parts = cleaned.split('.').filter(Boolean);
  if (!parts.length) return '';
  let label = parts[0];
  if (label === 'api' && parts.length >= 3) {
    label = parts[1];
  }
  if (!label) return '';
  return (label.charAt(0).toUpperCase() + label.slice(1)).slice(0, 48);
}

/**
 * Strictly matches single-line .env style assignment such as:
 *   OPENAI_API_KEY="sk-live-..."
 *   export DEEPSEEK_KEY=sk-123
 * Rejects Base64 keys containing '=' / '==' padding, mixed-case tokens, and URLs.
 */
export function parseEnvSecretAssignment(raw: string): { title: string; password: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;
  const match = /^(?:export\s+)?([A-Z][A-Z0-9_]{1,63})\s*=\s*(.+)$/.exec(trimmed);
  if (!match) return null;
  const rawKey = match[1];
  let val = match[2].trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    if (val.length < 2) return null;
    val = val.slice(1, -1).trim();
  }
  if (!val || /^=+$/.test(val)) return null;
  const keyName = rawKey.replace(/_?(API_)?KEY$/i, '').replace(/_/g, ' ').trim();
  return {
    title: (keyName || rawKey).slice(0, 48),
    password: val,
  };
}

export type SmartPasteResult = Partial<Pick<VaultEntryInput, 'title' | 'url' | 'username' | 'password' | 'baseUrl'>>;

const LABELED_LINE_RE = /^(?:(名称|标题|站点|网站名称|title|name|site)|(网址|链接|地址|入口|接口|接口地址|url|website|link|base\s*url|endpoint)|(账号|帐号|用户名|邮箱|登录名|手机|user|username|account|email|login)|(密码|口令|密钥|token|key|password|pass|pwd|secret))\s*[:：]\s*(.+)$/i;

/**
 * Safely parses multi-line secret pastes (labeled or positional URL + account + password).
 * Preserves the full URL path/query/hash and only succeeds when a valid http(s) URL is identified.
 */
export function parseMultilineSecretPaste(raw: string, kind: VaultEntryKind): SmartPasteResult | null {
  const trimmed = raw.trim();
  if (!trimmed || !/[\r\n]/.test(trimmed)) return null;
  const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;

  let labeledFound = false;
  let title = '';
  let rawUrl = '';
  let username = '';
  let password = '';

  for (const line of lines) {
    const m = LABELED_LINE_RE.exec(line);
    if (!m) continue;
    labeledFound = true;
    const val = m[5].trim();
    if (!val) continue;
    if (m[1] && !title) title = val.slice(0, 48);
    else if (m[2] && !rawUrl) rawUrl = val;
    else if (m[3] && !username) username = val;
    else if (m[4] && !password) password = val;
  }

  if (labeledFound) {
    if (!rawUrl) return null;
    const parsed = parseCandidateHttpUrl(rawUrl);
    if (!parsed) return null;
    const inferredTitle = title || inferTitleFromUrl(parsed.preserved);
    const out: SmartPasteResult = {};
    if (inferredTitle) out.title = inferredTitle;
    if (kind === 'api_key') out.baseUrl = parsed.preserved;
    else out.url = parsed.preserved;
    if (username) out.username = username;
    if (password) out.password = password;
    return out;
  }

  // Positional: first line must be a valid URL or domain.
  const firstParsed = parseCandidateHttpUrl(lines[0]);
  if (!firstParsed) return null;
  const out: SmartPasteResult = {};
  const inferredTitle = inferTitleFromUrl(firstParsed.preserved);
  if (inferredTitle) out.title = inferredTitle;
  if (kind === 'api_key') {
    out.baseUrl = firstParsed.preserved;
    if (lines.length === 2) {
      out.password = lines[1];
    } else if (lines.length >= 3) {
      out.username = lines[1];
      out.password = lines[2];
    }
  } else {
    out.url = firstParsed.preserved;
    if (lines.length === 2) {
      out.username = lines[1];
    } else if (lines.length >= 3) {
      out.username = lines[1];
      out.password = lines[2];
    }
  }
  return out;
}

export function parseSmartPaste(
  raw: string,
  kind: VaultEntryKind,
): SmartPasteResult {
  const trimmed = raw.trim();
  if (!trimmed) return {};

  if (/[\r\n]/.test(trimmed)) {
    return parseMultilineSecretPaste(trimmed, kind) ?? {};
  }

  if (kind === 'api_key') {
    const envParsed = parseEnvSecretAssignment(trimmed);
    if (envParsed) return envParsed;
  }

  const parsed = parseCandidateHttpUrl(trimmed);
  if (!parsed) return {};

  const title = inferTitleFromUrl(parsed.preserved);
  const result: SmartPasteResult = {};
  if (title) result.title = title;
  if (kind === 'api_key') result.baseUrl = parsed.preserved;
  else result.url = parsed.preserved;
  return result;
}

export function toEntrySummary(entry: VaultEntry): VaultEntrySummary {
  let hintSource = '私密备忘';
  if (entry.kind === 'website') hintSource = entry.username || entry.contact || entry.url;
  else if (entry.kind === 'api_key') hintSource = entry.baseUrl || entry.username || 'API Key';
  else if (entry.kind === 'server') hintSource = entry.host || entry.username;
  return {
    id: entry.id,
    kind: entry.kind,
    title: entry.title,
    subtitleMasked: entry.kind === 'note' ? '私密备忘' : maskAccountHint(hintSource),
    tags: entry.tags,
    favorite: entry.favorite,
    updatedAt: entry.updatedAt,
  };
}

export const PREVIEW_SECRETS_KEY = 'jarvis.cloudVault.secrets.preview.v1';

interface PreviewVaultStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface PreviewVaultData {
  masterPassword: string;
  idleLockMinutes: number;
  lockOnHide: boolean;
  entries: VaultEntry[];
}

function defaultPreviewEntries(): VaultEntry[] {
  const now = Math.floor(Date.now() / 1000);
  return [
    {
      id: 'pv-web-1',
      kind: 'website',
      title: 'GitHub',
      url: 'https://github.com',
      username: 'commander@gmail.com',
      password: 'K9#mP2!xQ7@rL4$v',
      contact: 'commander@gmail.com',
      baseUrl: '',
      host: '',
      port: '',
      notes: '主开发账号',
      tags: ['dev'],
      favorite: true,
      customFields: [],
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'pv-api-1',
      kind: 'api_key',
      title: 'DeepSeek API',
      url: '',
      username: '',
      password: 'sk-9f28A7kP4mQ1zR6x',
      contact: '',
      baseUrl: 'https://api.deepseek.com',
      host: '',
      port: '',
      notes: '案匣对话模型演示密钥',
      tags: ['ai'],
      favorite: true,
      customFields: [],
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'pv-srv-1',
      kind: 'server',
      title: '家庭 NAS 主机',
      url: '',
      username: 'admin',
      password: 'Nas#7492!Box',
      contact: '',
      baseUrl: '',
      host: '192.168.1.88',
      port: '2222',
      notes: '内网存储节点',
      tags: ['infra'],
      favorite: false,
      customFields: [],
      createdAt: now,
      updatedAt: now,
    },
  ];
}

export class PreviewVaultStore {
  private storage: PreviewVaultStorage | null;
  private memoryFallback: PreviewVaultData | null = null;
  private unlocked = false;

  constructor(storage?: PreviewVaultStorage | null) {
    if (storage !== undefined) {
      this.storage = storage;
    } else if (typeof sessionStorage !== 'undefined') {
      this.storage = sessionStorage;
    } else {
      this.storage = null;
    }
  }

  private read(): PreviewVaultData | null {
    if (!this.storage) return this.memoryFallback;
    try {
      const raw = this.storage.getItem(PREVIEW_SECRETS_KEY);
      if (!raw) return null;
      return JSON.parse(raw) as PreviewVaultData;
    } catch {
      return null;
    }
  }

  private write(data: PreviewVaultData) {
    if (!this.storage) {
      this.memoryFallback = data;
      return;
    }
    try {
      this.storage.setItem(PREVIEW_SECRETS_KEY, JSON.stringify(data));
    } catch {
      this.memoryFallback = data;
    }
  }

  status(): VaultPublicStatus {
    const data = this.read();
    return {
      initialized: Boolean(data),
      unlocked: this.unlocked && Boolean(data),
      entryCount: this.unlocked && data ? data.entries.length : null,
      idleLockMinutes: normalizeIdleLockMinutes(data?.idleLockMinutes),
      lockOnHide: data?.lockOnHide ?? true,
      offlineOnly: false,
      hasConflict: false,
      remoteModifiedTime: data ? new Date().toISOString() : null,
      localSnapshotCount: data ? 1 : 0,
    };
  }

  init(masterPassword: string): VaultPublicStatus {
    if (Array.from(masterPassword).length < 6) throw new Error('主密码长度至少需要 6 个字符');
    this.write({
      masterPassword,
      idleLockMinutes: DEFAULT_IDLE_LOCK_MINUTES,
      lockOnHide: true,
      entries: defaultPreviewEntries(),
    });
    this.unlocked = true;
    return this.status();
  }

  unlock(masterPassword: string): VaultPublicStatus {
    const data = this.read();
    if (!data) throw new Error('尚未初始化预览密码库');
    if (data.masterPassword !== masterPassword) throw new Error('主密码错误（预览模拟）');
    this.unlocked = true;
    return this.status();
  }

  lock(): VaultPublicStatus {
    this.unlocked = false;
    return this.status();
  }

  listSummaries(): VaultEntrySummary[] {
    if (!this.unlocked) throw new Error('密码本已锁定');
    const data = this.read();
    if (!data) return [];
    return [...data.entries]
      .sort((a, b) => Number(b.favorite) - Number(a.favorite) || b.updatedAt - a.updatedAt)
      .map(toEntrySummary);
  }

  getEntry(id: string): VaultEntry {
    if (!this.unlocked) throw new Error('密码本已锁定');
    const data = this.read();
    const found = data?.entries.find(e => e.id === id);
    if (!found) throw new Error('未找到该密钥条目');
    return { ...found, customFields: [...found.customFields], tags: [...found.tags] };
  }

  upsert(input: VaultEntryInput): { summary: VaultEntrySummary; status: VaultPublicStatus } {
    if (!this.unlocked) throw new Error('密码本已锁定');
    if (!input.title.trim()) throw new Error('请填写卡片名称');
    const data = this.read();
    if (!data) throw new Error('密码库未初始化');
    const now = Math.floor(Date.now() / 1000);
    const id = input.id?.trim() || `pv-${Date.now()}`;
    const existing = data.entries.find(e => e.id === id);
    const entry: VaultEntry = {
      ...input,
      id,
      title: input.title.trim(),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const idx = data.entries.findIndex(e => e.id === id);
    if (idx >= 0) data.entries[idx] = entry;
    else data.entries.push(entry);
    this.write(data);
    return { summary: toEntrySummary(entry), status: this.status() };
  }

  delete(id: string): VaultPublicStatus {
    if (!this.unlocked) throw new Error('密码本已锁定');
    const data = this.read();
    if (!data) return this.status();
    data.entries = data.entries.filter(e => e.id !== id);
    this.write(data);
    return this.status();
  }

  changeMasterPassword(currentPw: string, newPw: string): VaultPublicStatus {
    if (!this.unlocked) throw new Error('密码本已锁定，请先解锁');
    const data = this.read();
    if (!data) throw new Error('密码库未初始化');
    if (data.masterPassword !== currentPw) throw new Error('当前主密码错误');
    if (Array.from(newPw).length < 6) throw new Error('新主密码至少需要 6 个字符');
    data.masterPassword = newPw;
    this.write(data);
    return this.status();
  }

  setIdleTimeout(minutes: number): number {
    const valid = normalizeIdleLockMinutes(minutes);
    const data = this.read();
    if (data) {
      data.idleLockMinutes = valid;
      this.write(data);
    }
    return valid;
  }

  setSecurityPrefs(idleLockMinutes: number, lockOnHide: boolean): { idleLockMinutes: number; lockOnHide: boolean } {
    const valid = normalizeIdleLockMinutes(idleLockMinutes);
    const cleanLock = Boolean(lockOnHide);
    const data = this.read();
    if (data) {
      data.idleLockMinutes = valid;
      data.lockOnHide = cleanLock;
      this.write(data);
    }
    return { idleLockMinutes: valid, lockOnHide: cleanLock };
  }
}
