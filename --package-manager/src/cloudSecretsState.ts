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

export const VAULT_KIND_META: Record<VaultEntryKind, { label: string; short: string; icon: string }> = {
  website: { label: '网站 / 应用', short: '网站', icon: '◈' },
  api_key: { label: 'API Key / Token', short: 'API', icon: '⚿' },
  server: { label: '服务器 / SSH / DB', short: '服务器', icon: '▣' },
  note: { label: '私密备忘', short: '备忘', icon: '▤' },
};

const PASSPHRASE_WORDS = [
  'alpha', 'amber', 'atlas', 'aurora', 'beacon', 'cobalt', 'comet', 'cosmos',
  'cipher', 'delta', 'echo', 'ember', 'falcon', 'flux', 'frost', 'galaxy',
  'helix', 'horizon', 'ion', 'jade', 'kepler', 'laser', 'lunar', 'matrix',
  'nebula', 'nova', 'omega', 'onyx', 'orbit', 'phoenix', 'prism', 'pulse',
  'quantum', 'quartz', 'radar', 'raven', 'sector', 'signal', 'solar', 'spark',
  'spire', 'stellar', 'stratos', 'titan', 'vector', 'velvet', 'vertex', 'zenith',
];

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

export function formatServerConnectCommand(entry: Pick<VaultEntry, 'username' | 'host' | 'port'>): string {
  const host = entry.host.trim();
  if (!host) return '';
  const user = entry.username.trim();
  const port = entry.port.trim();
  const target = user ? `${user}@${host}` : host;
  if (port && port !== '22') {
    return `ssh ${target} -p ${port}`;
  }
  return `ssh ${target}`;
}

function secureRandomInt(max: number): number {
  if (max <= 1) return 0;
  const arr = new Uint32Array(1);
  const g = globalThis.crypto;
  if (g?.getRandomValues) {
    g.getRandomValues(arr);
    return arr[0] % max;
  }
  return Math.floor(Math.random() * max);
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
  // Ensure at least one char from each selected pool when length permits.
  for (const pool of pools) {
    if (chars.length < length) {
      chars.push(pool[secureRandomInt(pool.length)]);
    }
  }
  while (chars.length < length) {
    chars.push(combined[secureRandomInt(combined.length)]);
  }
  // Fisher-Yates shuffle.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = secureRandomInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

export function generatePassphrase(wordCount = 4): string {
  const count = Math.max(3, Math.min(6, Math.floor(wordCount)));
  const picked: string[] = [];
  for (let i = 0; i < count; i++) {
    picked.push(PASSPHRASE_WORDS[secureRandomInt(PASSPHRASE_WORDS.length)]);
  }
  const num = 10 + secureRandomInt(89);
  return `${picked.join('-')}-${num}`;
}

/** Used solely for the inline password generator strength bar. */
export function estimateEntropyBits(password: string): number {
  if (!password) return 0;
  let pool = 0;
  if (/[a-z]/.test(password)) pool += 26;
  if (/[A-Z]/.test(password)) pool += 26;
  if (/[0-9]/.test(password)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(password)) pool += 32;
  if (pool === 0) return 0;
  return Math.round(password.length * Math.log2(pool));
}

export function parseSmartPaste(
  raw: string,
  kind: VaultEntryKind,
): Partial<Pick<VaultEntryInput, 'title' | 'url' | 'username' | 'password' | 'baseUrl'>> {
  const trimmed = raw.trim();
  if (!trimmed) return {};

  if (kind === 'api_key') {
    const envMatch = /^([A-Z0-9_]{2,})\s*=\s*["']?([^"'\r\n]+)["']?$/i.exec(trimmed);
    if (envMatch) {
      const keyName = envMatch[1].replace(/_?(API_)?KEY$/i, '').replace(/_/g, ' ').trim();
      return {
        title: keyName ? keyName.slice(0, 48) : envMatch[1],
        password: envMatch[2].trim(),
      };
    }
  }

  try {
    const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const url = new URL(candidate);
    if (url.hostname.includes('.')) {
      const label = url.hostname.replace(/^www\./i, '').split('.')[0];
      const title = label ? label.charAt(0).toUpperCase() + label.slice(1) : url.hostname;
      if (kind === 'api_key') {
        return { title, baseUrl: url.origin };
      }
      return { title, url: url.origin };
    }
  } catch {
    // Not a URL; ignore.
  }

  return {};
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
  private unlocked = false;

  constructor(storage?: PreviewVaultStorage | null) {
    this.storage = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  }

  private read(): PreviewVaultData | null {
    if (!this.storage) return null;
    try {
      const raw = this.storage.getItem(PREVIEW_SECRETS_KEY);
      if (!raw) return null;
      return JSON.parse(raw) as PreviewVaultData;
    } catch {
      return null;
    }
  }

  private write(data: PreviewVaultData) {
    try {
      this.storage?.setItem(PREVIEW_SECRETS_KEY, JSON.stringify(data));
    } catch {
      // Ignore storage error.
    }
  }

  status(): VaultPublicStatus {
    const data = this.read();
    return {
      initialized: Boolean(data),
      unlocked: this.unlocked && Boolean(data),
      entryCount: this.unlocked && data ? data.entries.length : null,
      idleLockMinutes: data?.idleLockMinutes ?? 3,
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
      idleLockMinutes: 3,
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
    const valid = [1, 3, 5, 10].includes(minutes) ? minutes : 3;
    const data = this.read();
    if (data) {
      data.idleLockMinutes = valid;
      this.write(data);
    }
    return valid;
  }
}
