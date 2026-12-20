export type CloudSection = 'connect' | 'files' | 'notes' | 'vault';

export type OAuthCredentialSource = 'builtin' | 'custom' | 'unconfigured';

export interface CloudStatus {
  connected: boolean;
  credentialSource: OAuthCredentialSource;
  hasBuiltinOauth: boolean;
  customClientIdMasked: string | null;
  accountEmail: string | null;
  accountName: string | null;
  workspaceReady: boolean;
  workspaceName: string;
  folderNames: string[];
  lastVerifiedAt: number | null;
}

export interface CustomOAuthInput {
  rawJson?: string;
  clientId?: string;
  clientSecret?: string;
}

export interface PreviewStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface ParsedCredentialsPreview {
  clientId: string;
  clientSecret: string;
  maskedClientId: string;
}

export interface CloudDockVisualState {
  state: 'disconnected' | 'connected';
  title: string;
  badgeText: string;
}

export const CLOUD_WORKSPACE_NAME = 'JARVIS_CloudVault';
export const CLOUD_FOLDER_NAMES = ['Files', 'Notes', 'Vault'] as const;
export const CLOUD_PREVIEW_STORAGE_KEY = 'jarvis.cloudVault.preview.v1';

export function defaultCloudStatus(hasBuiltinOauth = false): CloudStatus {
  return {
    connected: false,
    credentialSource: hasBuiltinOauth ? 'builtin' : 'unconfigured',
    hasBuiltinOauth,
    customClientIdMasked: null,
    accountEmail: null,
    accountName: null,
    workspaceReady: false,
    workspaceName: CLOUD_WORKSPACE_NAME,
    folderNames: [...CLOUD_FOLDER_NAMES],
    lastVerifiedAt: null,
  };
}

export function normalizeCloudStatus(raw: unknown): CloudStatus {
  if (!raw || typeof raw !== 'object') return defaultCloudStatus(false);
  const src = raw as Record<string, unknown>;
  const hasBuiltinOauth = Boolean(src.hasBuiltinOauth);
  const rawSource = src.credentialSource;
  const credentialSource: OAuthCredentialSource =
    rawSource === 'builtin' || rawSource === 'custom' || rawSource === 'unconfigured'
      ? rawSource
      : hasBuiltinOauth
        ? 'builtin'
        : 'unconfigured';
  const folderNames = Array.isArray(src.folderNames)
    ? src.folderNames.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [...CLOUD_FOLDER_NAMES];
  return {
    connected: Boolean(src.connected),
    credentialSource,
    hasBuiltinOauth,
    customClientIdMasked:
      typeof src.customClientIdMasked === 'string' && src.customClientIdMasked.trim()
        ? src.customClientIdMasked.trim()
        : null,
    accountEmail:
      typeof src.accountEmail === 'string' && src.accountEmail.trim()
        ? src.accountEmail.trim()
        : null,
    accountName:
      typeof src.accountName === 'string' && src.accountName.trim()
        ? src.accountName.trim()
        : null,
    workspaceReady: Boolean(src.workspaceReady),
    workspaceName:
      typeof src.workspaceName === 'string' && src.workspaceName.trim()
        ? src.workspaceName.trim()
        : CLOUD_WORKSPACE_NAME,
    folderNames: folderNames.length ? folderNames : [...CLOUD_FOLDER_NAMES],
    lastVerifiedAt:
      typeof src.lastVerifiedAt === 'number' && Number.isFinite(src.lastVerifiedAt) && src.lastVerifiedAt > 0
        ? Math.floor(src.lastVerifiedAt)
        : null,
  };
}

export function maskClientId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed) return '';
  const suffix = '.apps.googleusercontent.com';
  if (trimmed.endsWith(suffix)) {
    const prefix = trimmed.slice(0, -suffix.length);
    if (prefix.length <= 8) return `${prefix.slice(0, 4)}…${suffix}`;
    return `${prefix.slice(0, 6)}…${prefix.slice(-4)}${suffix}`;
  }
  if (trimmed.length <= 10) return `${trimmed.slice(0, 4)}…`;
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

export function validateClientPair(clientId: string, clientSecret: string): ParsedCredentialsPreview {
  const id = clientId.trim();
  const secret = clientSecret.trim();
  if (!id) throw new Error('请填写 Google OAuth Client ID');
  if (id.length > 256 || !id.endsWith('.apps.googleusercontent.com')) {
    throw new Error('Client ID 格式无效，通常以 .apps.googleusercontent.com 结尾');
  }
  if (!secret) throw new Error('请填写 Google OAuth Client Secret');
  if (secret.length > 256 || /\s/.test(secret)) {
    throw new Error('Client Secret 格式无效，不应包含空白字符');
  }
  return {
    clientId: id,
    clientSecret: secret,
    maskedClientId: maskClientId(id),
  };
}

export function parseCredentialsJsonPreview(raw: string): ParsedCredentialsPreview {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('请粘贴或选择 Google OAuth credentials.json 内容');
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    throw new Error('JSON 格式无效，请确认上传的是 Google Cloud 下载的 credentials.json');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('JSON 内容无效，请检查文件内容');
  }
  if (!parsed.installed || typeof parsed.installed !== 'object') {
    if (parsed.web && typeof parsed.web === 'object') {
      throw new Error('检测到 Web 应用凭据，请改用「桌面应用（Desktop app）」类型的 OAuth 客户端 JSON');
    }
    throw new Error('缺少 installed 字段，请确认是「桌面应用」类型的 credentials.json');
  }
  const installed = parsed.installed as Record<string, unknown>;
  const clientId = typeof installed.client_id === 'string' ? installed.client_id : '';
  const clientSecret = typeof installed.client_secret === 'string' ? installed.client_secret : '';
  return validateClientPair(clientId, clientSecret);
}

export function resolveCustomOAuthInput(input: CustomOAuthInput): ParsedCredentialsPreview {
  if (input.rawJson && input.rawJson.trim()) {
    return parseCredentialsJsonPreview(input.rawJson);
  }
  return validateClientPair(input.clientId ?? '', input.clientSecret ?? '');
}

export function formatCloudDockState(status: CloudStatus): CloudDockVisualState {
  if (status.connected) {
    const account = status.accountEmail ? `（${status.accountEmail}）` : '';
    return {
      state: 'connected',
      title: `云匣 · 已连接 Google Drive${account}`,
      badgeText: status.workspaceReady ? '空间已就绪' : '已连接',
    };
  }
  return {
    state: 'disconnected',
    title: '云匣 · Google Drive 云端文件、笔记与密码本（未连接）',
    badgeText: '未连接',
  };
}

export function formatVerifiedTime(unixSeconds: number | null): string {
  if (!unixSeconds) return '尚未校验';
  const date = new Date(unixSeconds * 1000);
  if (Number.isNaN(date.getTime())) return '尚未校验';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function getPreviewCloudStatus(storage?: PreviewStorageLike | null): CloudStatus {
  const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!store) return defaultCloudStatus(true);
  try {
    const raw = store.getItem(CLOUD_PREVIEW_STORAGE_KEY);
    if (!raw) return defaultCloudStatus(true);
    return normalizeCloudStatus({ ...JSON.parse(raw), hasBuiltinOauth: true });
  } catch {
    return defaultCloudStatus(true);
  }
}

function persistPreviewCloudStatus(status: CloudStatus, storage?: PreviewStorageLike | null): CloudStatus {
  const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (store) {
    try {
      store.setItem(CLOUD_PREVIEW_STORAGE_KEY, JSON.stringify(status));
    } catch {
      // Ignore quota / privacy mode errors in browser preview.
    }
  }
  return status;
}

export function savePreviewCustomOAuth(
  input: CustomOAuthInput,
  storage?: PreviewStorageLike | null,
): CloudStatus {
  const parsed = resolveCustomOAuthInput(input);
  const current = getPreviewCloudStatus(storage);
  const changed = current.customClientIdMasked !== parsed.maskedClientId;
  const next: CloudStatus = {
    ...current,
    credentialSource: 'custom',
    hasBuiltinOauth: true,
    customClientIdMasked: parsed.maskedClientId,
    ...(changed
      ? {
          connected: false,
          accountEmail: null,
          accountName: null,
          workspaceReady: false,
          lastVerifiedAt: null,
        }
      : {}),
  };
  return persistPreviewCloudStatus(next, storage);
}

export function clearPreviewCustomOAuth(storage?: PreviewStorageLike | null): CloudStatus {
  const next = defaultCloudStatus(true);
  return persistPreviewCloudStatus(next, storage);
}

export function connectPreviewCloudDrive(
  storage?: PreviewStorageLike | null,
  nowUnixSeconds = Math.floor(Date.now() / 1000),
): CloudStatus {
  const current = getPreviewCloudStatus(storage);
  const next: CloudStatus = {
    ...current,
    connected: true,
    credentialSource: current.customClientIdMasked ? 'custom' : 'builtin',
    accountEmail: 'preview.commander@gmail.com',
    accountName: '预览账号',
    workspaceReady: true,
    workspaceName: CLOUD_WORKSPACE_NAME,
    folderNames: [...CLOUD_FOLDER_NAMES],
    lastVerifiedAt: nowUnixSeconds,
  };
  return persistPreviewCloudStatus(next, storage);
}

export function disconnectPreviewCloudDrive(storage?: PreviewStorageLike | null): CloudStatus {
  const current = getPreviewCloudStatus(storage);
  const next: CloudStatus = {
    ...current,
    connected: false,
    accountEmail: null,
    accountName: null,
    workspaceReady: false,
    lastVerifiedAt: null,
  };
  return persistPreviewCloudStatus(next, storage);
}
