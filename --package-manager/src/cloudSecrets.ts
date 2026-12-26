import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  buildEditableMenuItems,
  closeContextMenu,
  copyTextWithToast,
  registerContextMenuProvider,
  type ContextMenuEntry,
} from './contextMenu.ts';
import {
  DEFAULT_IDLE_LOCK_MINUTES,
  PreviewVaultStore,
  VAULT_KIND_META,
  classifySecretGroups,
  estimateEntropyBits,
  formatServerConnectCommand,
  formatUserFacingVaultError,
  generatePassphrase,
  generateRandomPassword,
  inferTitleFromUrl,
  normalizeIdleLockMinutes,
  parseEnvSecretAssignment,
  parseMultilineSecretPaste,
  validateSafeHttpUrl,
  type PasswordGenOptions,
  type VaultCustomField,
  type VaultEntry,
  type VaultEntryInput,
  type VaultEntryKind,
  type VaultEntrySummary,
  type VaultPublicStatus,
} from './cloudSecretsState.ts';
import { openSafeExternalUrl } from './safeUrl.ts';
import { flashSettingsSync, registerSectionReset, setSectionDirty } from './settings.ts';

export interface CloudSecretsOptions {
  container: HTMLElement;
  nativeWindows: boolean;
  isConnected: () => boolean;
  onNavigateConnect: () => void;
  onLockStateChange?: (unlocked: boolean) => void;
  onStatusChange?: (status: VaultPublicStatus) => void;
  onToast?: (message: string, title?: string) => void;
  storage?: { getItem(key: string): string | null; setItem(key: string, value: string): void } | null;
  invokeFn?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  revealTimeoutMs?: number;
  previewClipboardClearMs?: number;
}

export interface CloudSecretsController {
  refresh(): void;
  lockNow(): void;
  onLeaveView(): void;
  onWindowHidden(): void;
  isUnlocked(): boolean;
  getStatus(): VaultPublicStatus;
  changeMasterPassword(currentPassword: string, newPassword: string): Promise<VaultPublicStatus>;
  setSecurityPrefs(idleLockMinutes: number, lockOnHide: boolean): Promise<{ idleLockMinutes: number; lockOnHide: boolean }>;
  dispose(): void;
}

export interface VaultMasterPasswordSettingsOptions {
  dialog?: HTMLElement | null;
  initialStatus?: VaultPublicStatus;
  onNavigateVault: () => void;
  onRefreshStatus?: () => void;
  onChangeMasterPassword: (currentPassword: string, newPassword: string) => Promise<VaultPublicStatus>;
  onSetSecurityPrefs?: (idleLockMinutes: number, lockOnHide: boolean) => Promise<{ idleLockMinutes: number; lockOnHide: boolean }>;
  onToast?: (message: string, title?: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  revealTimeoutMs?: number;
}

export interface VaultMasterPasswordSettingsController {
  syncStatus(status: VaultPublicStatus): void;
  resetForm(clearStatus?: boolean): void;
  isDirty(): boolean;
  dispose(): void;
}

type CategoryFilter = 'all' | 'favorite' | VaultEntryKind;
type SecretCopyField = 'password' | 'notes' | 'custom';

const DEFAULT_REVEAL_TIMEOUT_MS = 20_000;
const DEFAULT_PREVIEW_CLIPBOARD_CLEAR_MS = 30_000;
const ACTIVITY_TOUCH_THROTTLE_MS = 30_000;

const SPINNER_SVG = `<svg class="cvSpinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3.2-6.9"/></svg>`;
const ADD_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>`;
const LOCK_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="1.5"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`;
const SHIELD_LOCK_SVG = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/><circle cx="12" cy="16" r="1.2" fill="currentColor" stroke="none"/></svg>`;
const STAR_ICON_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2.5 15.1 8.8 22 9.8 17 14.6 18.2 21.5 12 18.2 5.8 21.5 7 14.6 2 9.8 8.9 8.8 12 2.5"/></svg>`;
const SPARKLE_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/></svg>`;
const MORE_ICON_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="5" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="19" cy="12" r="1.4" fill="currentColor"/></svg>`;
const EXT_LINK_ICON_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 5h5v5"/><path d="M10 14 19 5"/><path d="M19 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4"/></svg>`;
const EYE_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
const EYE_OFF_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.9 4.2A10.6 10.6 0 0 1 12 4c6.4 0 10 8 10 8a18.5 18.5 0 0 1-2.2 3.2"/><path d="M6.6 6.6A18.3 18.3 0 0 0 2 12s3.6 8 10 8a10.4 10.4 0 0 0 5.4-1.6"/><path d="M14.1 14.1a3 3 0 0 1-4.2-4.2"/><path d="m2 2 20 20"/></svg>`;
const CLOSE_ICON_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;

const KIND_ICON_SVG: Record<VaultEntryKind, string> = {
  website: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8"/><path d="M3.6 15h16.8"/><path d="M12 3a13 13 0 0 1 0 18"/><path d="M12 3a13 13 0 0 0 0 18"/></svg>`,
  api_key: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7.5" cy="15.5" r="4.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/></svg>`,
  server: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="7" rx="1.5"/><rect x="3" y="13" width="18" height="7" rx="1.5"/><circle cx="7" cy="7.5" r="1" fill="currentColor" stroke="none"/><circle cx="7" cy="16.5" r="1" fill="currentColor" stroke="none"/></svg>`,
  note: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6"/><path d="M9 17h4"/></svg>`,
};

function applySecretInputHygiene(el: HTMLInputElement | HTMLTextAreaElement, isPassword = false) {
  el.spellcheck = false;
  el.setAttribute('spellcheck', 'false');
  el.setAttribute('autocapitalize', 'off');
  el.setAttribute('autocorrect', 'off');
  if ('autocomplete' in el) {
    (el as HTMLInputElement).autocomplete = isPassword ? 'new-password' : 'off';
  }
  el.setAttribute('autocomplete', isPassword ? 'new-password' : 'off');
}

function setButtonLoading(btn: HTMLButtonElement, loading: boolean, idleLabel: string) {
  btn.disabled = loading;
  btn.setAttribute('aria-busy', String(loading));
  if (loading) {
    btn.innerHTML = '';
    const spin = document.createElement('span');
    spin.innerHTML = SPINNER_SVG;
    const lbl = document.createElement('span');
    lbl.textContent = idleLabel;
    btn.append(spin, lbl);
  } else {
    btn.textContent = idleLabel;
  }
}

function renderColorizedSecret(target: HTMLElement, secret: string) {
  target.innerHTML = '';
  const tokens = classifySecretGroups(secret);
  if (!tokens.length) {
    target.textContent = '（空）';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const tok of tokens) {
    if (tok.groupBreak) {
      const gap = document.createElement('span');
      gap.className = 'cvGap';
      gap.setAttribute('aria-hidden', 'true');
      frag.append(gap);
    }
    const span = document.createElement('span');
    span.className = `cvCh ${tok.kind}`;
    span.textContent = tok.char;
    frag.append(span);
  }
  target.append(frag);
}

async function copyPlainText(text: string, btn: HTMLButtonElement, baseLabel = '复制') {
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = '已复制';
    btn.classList.add('ok-flash', 'copied');
    window.setTimeout(() => {
      btn.textContent = baseLabel;
      btn.classList.remove('ok-flash', 'copied');
    }, 1200);
  } catch {
    btn.textContent = '复制失败';
    window.setTimeout(() => {
      btn.textContent = baseLabel;
    }, 1200);
  }
}

async function sha256Hex(text: string): Promise<string | null> {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle || typeof TextEncoder === 'undefined') return null;
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

export function initCloudSecrets(options: CloudSecretsOptions): CloudSecretsController {
  const {
    container,
    nativeWindows,
    isConnected,
    onNavigateConnect,
    onLockStateChange,
    onStatusChange,
    onToast,
    storage,
    invokeFn,
    revealTimeoutMs = DEFAULT_REVEAL_TIMEOUT_MS,
    previewClipboardClearMs = DEFAULT_PREVIEW_CLIPBOARD_CLEAR_MS,
  } = options;
  const callInvoke = invokeFn ?? invoke;
  // Lazily instantiate preview store only in non-native mode.
  const previewStore = nativeWindows ? null : new PreviewVaultStore(storage);

  let status: VaultPublicStatus = nativeWindows
    ? {
        initialized: false,
        unlocked: false,
        entryCount: null,
        idleLockMinutes: DEFAULT_IDLE_LOCK_MINUTES,
        lockOnHide: true,
        offlineOnly: false,
        hasConflict: false,
        remoteModifiedTime: null,
        localSnapshotCount: 0,
      }
    : previewStore!.status();
  let summaries: VaultEntrySummary[] = [];
  let activeEntry: VaultEntry | null = null;
  let editingMode = false;
  let editingDraftKind: VaultEntryKind = 'website';
  let editingDraft: Partial<VaultEntryInput> | null = null;
  let editorDirty = false;
  let discardArmedKey: string | null = null;
  let discardArmTimer: number | null = null;
  let discardArmCleanup: (() => void) | null = null;
  let activeSearchInput: HTMLInputElement | null = null;
  let activeCancelBtn: HTMLButtonElement | null = null;
  let activeEditorPwInput: HTMLInputElement | null = null;
  let activeEditorGenBtn: HTMLButtonElement | null = null;
  let activeEditorGenBox: HTMLElement | null = null;
  let activeDetailDeleteArm: (() => void) | null = null;
  let activeDetailDelBtn: HTMLButtonElement | null = null;
  let activeSshCmd = '';
  const cardMeta = new WeakMap<HTMLElement, VaultEntrySummary>();
  const detailRowMeta = new WeakMap<
    HTMLElement,
    {
      label: string;
      value: string;
      secret: boolean;
      safeUrl: string | null;
      entryId?: string;
      secretField?: SecretCopyField;
      customIndex?: number;
      cpBtn: HTMLButtonElement;
      pinBtn: HTMLButtonElement | null;
      isRevealed: () => boolean;
    }
  >();
  let lastActivityTouchAt = 0;
  let previewIdleTimerHandle: number | null = null;
  let previewClipboardGen = 0;
  let previewClipboardTimer: number | null = null;
  let previewClipboardExpectedHash: string | null = null;
  let previewClipboardExpectedPlain: string | null = null;
  let importDisarmTimer: number | null = null;
  let disposed = false;
  let vaultSessionEpoch = 0;

  // Track all active revealed secrets & auto-remask timers.
  const activeRevealCleanups = new Set<() => void>();
  const activeRevealTimers = new Set<number>();

  const remaskAllRevealed = () => {
    for (const tid of activeRevealTimers) {
      window.clearTimeout(tid);
    }
    activeRevealTimers.clear();
    const cleanups = [...activeRevealCleanups];
    activeRevealCleanups.clear();
    for (const fn of cleanups) {
      try { fn(); } catch { /* ignore */ }
    }
  };

  const scheduleRevealAutoMask = (remaskFn: () => void) => {
    const wrapped = () => {
      activeRevealCleanups.delete(wrapped);
      remaskFn();
    };
    activeRevealCleanups.add(wrapped);
    const tid = window.setTimeout(() => {
      activeRevealTimers.delete(tid);
      if (activeRevealCleanups.has(wrapped)) {
        wrapped();
      }
    }, revealTimeoutMs);
    activeRevealTimers.add(tid);
    return () => {
      activeRevealCleanups.delete(wrapped);
      activeRevealTimers.delete(tid);
      window.clearTimeout(tid);
    };
  };

  const clearPreviewClipboardIfOwned = async () => {
    if (previewClipboardTimer !== null) {
      window.clearTimeout(previewClipboardTimer);
      previewClipboardTimer = null;
    }
    const expectedHash = previewClipboardExpectedHash;
    const expectedPlain = previewClipboardExpectedPlain;
    previewClipboardExpectedHash = null;
    previewClipboardExpectedPlain = null;
    if (!expectedHash && !expectedPlain) return;
    const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (!clip || typeof clip.writeText !== 'function') return;
    try {
      if (typeof clip.readText === 'function') {
        const current = await clip.readText();
        if (expectedHash) {
          const curHash = await sha256Hex(current);
          if (curHash !== expectedHash) return;
        } else if (expectedPlain !== null && current !== expectedPlain) {
          return;
        }
      }
      const blank = '';
      await clip.writeText(blank);
    } catch {
      // Clipboard read/write may be blocked in non-focused browser preview; fail silently.
    }
  };

  const copySecretField = async (
    entryId: string,
    field: SecretCopyField,
    customIndex: number | undefined,
    fallbackPlain: string,
    btn: HTMLButtonElement,
    baseLabel = '复制',
  ) => {
    touchActivity();
    if (nativeWindows) {
      try {
        const res = await callInvoke<{ clearAfterSeconds?: number }>('cloud_vault_copy_secret', {
          entryId,
          field,
          ...(customIndex !== undefined ? { customIndex } : {}),
        });
        const secs = res?.clearAfterSeconds ?? 30;
        btn.textContent = '已复制';
        btn.classList.add('ok-flash', 'copied');
        onToast?.(`已安全复制，${secs} 秒后自动清空剪贴板`, '密码本');
        window.setTimeout(() => {
          btn.textContent = baseLabel;
          btn.classList.remove('ok-flash', 'copied');
        }, 1200);
      } catch {
        btn.textContent = '复制失败';
        window.setTimeout(() => {
          btn.textContent = baseLabel;
        }, 1200);
      }
      return;
    }

    // Preview mode: copy via navigator.clipboard and schedule verified auto-clear.
    try {
      await navigator.clipboard.writeText(fallbackPlain);
      const gen = ++previewClipboardGen;
      if (previewClipboardTimer !== null) {
        window.clearTimeout(previewClipboardTimer);
        previewClipboardTimer = null;
      }
      const hash = await sha256Hex(fallbackPlain);
      if (gen === previewClipboardGen) {
        previewClipboardExpectedHash = hash;
        previewClipboardExpectedPlain = hash ? null : fallbackPlain;
        previewClipboardTimer = window.setTimeout(() => {
          if (gen === previewClipboardGen) void clearPreviewClipboardIfOwned();
        }, previewClipboardClearMs);
      }
      const clearSecs = Math.max(1, Math.round(previewClipboardClearMs / 1000));
      btn.textContent = '已复制';
      btn.classList.add('ok-flash', 'copied');
      onToast?.(`已复制，${clearSecs} 秒后自动清空剪贴板`, '密码本');
      window.setTimeout(() => {
        btn.textContent = baseLabel;
        btn.classList.remove('ok-flash', 'copied');
      }, 1200);
    } catch {
      btn.textContent = '复制失败';
      window.setTimeout(() => {
        btn.textContent = baseLabel;
      }, 1200);
    }
  };

  const clearPreviewIdleSchedule = () => {
    if (previewIdleTimerHandle !== null) {
      window.clearTimeout(previewIdleTimerHandle);
      previewIdleTimerHandle = null;
    }
  };

  const resetPreviewIdleSchedule = () => {
    clearPreviewIdleSchedule();
    if (disposed || nativeWindows || !status.unlocked) return;
    const mins = status.idleLockMinutes;
    if (!mins || mins <= 0) return;
    previewIdleTimerHandle = window.setTimeout(() => {
      previewIdleTimerHandle = null;
      if (!disposed && status.unlocked) {
        void handleLock('空闲超时，密码本已自动锁定');
      }
    }, mins * 60_000);
  };

  const touchActivity = () => {
    if (!status.unlocked) return;
    if (!nativeWindows) {
      resetPreviewIdleSchedule();
      return;
    }
    if (!isVaultVisible()) return;
    const now = Date.now();
    if (now - lastActivityTouchAt < ACTIVITY_TOUCH_THROTTLE_MS) return;
    lastActivityTouchAt = now;
    void callInvoke<void>('cloud_vault_touch_activity').catch(() => {});
  };

  const clearDiscardArm = () => {
    if (discardArmTimer !== null) {
      window.clearTimeout(discardArmTimer);
      discardArmTimer = null;
    }
    discardArmedKey = null;
    if (discardArmCleanup) {
      const fn = discardArmCleanup;
      discardArmCleanup = null;
      fn();
    }
  };

  const confirmDiscardIfDirty = (
    key: string,
    btn?: HTMLButtonElement | null,
    defaultLabel = '',
  ): boolean => {
    if (!editingMode || !editorDirty) return true;
    if (discardArmedKey === key) {
      clearDiscardArm();
      return true;
    }
    clearDiscardArm();
    discardArmedKey = key;
    if (btn) {
      btn.classList.add('is-armed', 'armed');
      if (defaultLabel) btn.textContent = '再点一次放弃';
      const onBlur = () => {
        if (discardArmedKey === key) clearDiscardArm();
      };
      btn.addEventListener('blur', onBlur);
      discardArmCleanup = () => {
        btn.removeEventListener('blur', onBlur);
        btn.classList.remove('is-armed', 'armed');
        if (defaultLabel) btn.textContent = defaultLabel;
      };
    }
    onToast?.('有未保存修改，再操作一次放弃修改', '密码本');
    discardArmTimer = window.setTimeout(clearDiscardArm, 3500);
    return false;
  };

  const isVaultVisible = (): boolean => {
    if (!status.unlocked || unlockedView.hidden || container.hidden) return false;
    let cur: HTMLElement | null = container;
    while (cur) {
      if (cur.hidden) return false;
      cur = cur.parentElement ?? null;
    }
    return true;
  };
  let filter: CategoryFilter = 'all';
  let searchQuery = '';
  let busy = false;
  let entryLoadSeq = 0;
  let deleteConfirmTimer: number | null = null;
  let searchDebounceTimer: number | null = null;
  let genMode: 'random' | 'phrase' = 'random';
  let genOptions: PasswordGenOptions = {
    length: 18,
    uppercase: true,
    lowercase: true,
    digits: true,
    symbols: true,
    avoidAmbiguous: true,
  };

  container.innerHTML = '';

  const airlockView = document.createElement('div');
  airlockView.className = 'cvAirlock';

  const unlockedView = document.createElement('div');
  unlockedView.className = 'cvShell';
  unlockedView.hidden = true;

  container.append(airlockView, unlockedView);

  const clearAirlockInputs = () => {
    for (const inp of airlockView.querySelectorAll<HTMLInputElement>('input')) {
      inp.value = '';
      if (inp.type === 'text') inp.type = 'password';
    }
  };

  const clearDeleteConfirmTimer = () => {
    if (deleteConfirmTimer !== null) {
      window.clearTimeout(deleteConfirmTimer);
      deleteConfirmTimer = null;
    }
  };

  const clearImportDisarmTimer = () => {
    if (importDisarmTimer !== null) {
      window.clearTimeout(importDisarmTimer);
      importDisarmTimer = null;
    }
  };

  const wipeSensitiveDom = () => {
    vaultSessionEpoch++;
    remaskAllRevealed();
    clearPreviewIdleSchedule();
    clearDeleteConfirmTimer();
    clearImportDisarmTimer();
    if (searchDebounceTimer !== null) {
      window.clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    clearDiscardArm();
    clearAirlockInputs();
    searchQuery = '';
    activeSearchInput = null;
    activeCancelBtn = null;
    activeEditorPwInput = null;
    activeEditorGenBtn = null;
    activeEditorGenBox = null;
    activeDetailDeleteArm = null;
    activeDetailDelBtn = null;
    activeSshCmd = '';
    activeEntry = null;
    summaries = [];
    editingMode = false;
    editingDraft = null;
    editorDirty = false;
    unlockedView.innerHTML = '';
  };

  const notifyLockState = () => {
    onLockStateChange?.(status.unlocked);
    onStatusChange?.({ ...status });
  };

  const renderAirlock = () => {
    remaskAllRevealed();
    airlockView.hidden = status.unlocked;
    unlockedView.hidden = !status.unlocked;
    airlockView.innerHTML = '';
    if (status.unlocked) return;

    if (nativeWindows && !isConnected() && !status.initialized) {
      const gateCard = document.createElement('div');
      gateCard.className = 'cloudGateCard';
      const title = document.createElement('h3');
      title.textContent = '尚未连接 Google Drive';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'h-btn primary';
      btn.textContent = '前往云端连接';
      btn.addEventListener('click', onNavigateConnect);
      gateCard.append(title, btn);
      airlockView.append(gateCard);
      return;
    }

    const box = document.createElement('div');
    box.className = 'cvLockBox';

    const ring = document.createElement('div');
    ring.className = 'cvLockRing';
    ring.innerHTML = SHIELD_LOCK_SVG;

    const title = document.createElement('h3');
    title.textContent = status.initialized ? '解锁密码本' : '创建密码本';

    const form = document.createElement('form');
    form.className = 'cvLockForm';
    form.autocomplete = 'off';

    const wrapAirlockPassword = (input: HTMLInputElement, label: string) => {
      const wrap = document.createElement('div');
      wrap.className = 'cvAirlockPwWrap';
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'icon-btn bordered lg cloudPwToggle';
      toggle.setAttribute('aria-pressed', 'false');
      toggle.title = `显示${label}`;
      toggle.setAttribute('aria-label', `显示或隐藏${label}`);
      toggle.innerHTML = EYE_ICON_SVG;
      let cancelAutoMask: (() => void) | null = null;
      const setHidden = () => {
        if (cancelAutoMask) {
          const c = cancelAutoMask;
          cancelAutoMask = null;
          c();
        }
        input.type = 'password';
        toggle.classList.remove('active');
        toggle.setAttribute('aria-pressed', 'false');
        toggle.title = `显示${label}`;
        toggle.innerHTML = EYE_ICON_SVG;
      };
      toggle.addEventListener('click', () => {
        const shown = input.type === 'password';
        if (shown) {
          input.type = 'text';
          toggle.classList.add('active');
          toggle.setAttribute('aria-pressed', 'true');
          toggle.title = `隐藏${label}`;
          toggle.innerHTML = EYE_OFF_ICON_SVG;
          cancelAutoMask = scheduleRevealAutoMask(setHidden);
        } else {
          setHidden();
        }
      });
      wrap.append(input, toggle);
      return wrap;
    };

    const pw1 = document.createElement('input');
    pw1.className = 'hud-input';
    pw1.type = 'password';
    pw1.dataset.sensitiveInput = 'true';
    pw1.placeholder = status.initialized ? '输入主密码…' : '设置主密码（至少 6 位）';
    pw1.setAttribute('aria-label', status.initialized ? '主密码' : '设置主密码');
    applySecretInputHygiene(pw1, true);
    const pw1Wrap = wrapAirlockPassword(pw1, status.initialized ? '主密码' : '新主密码');

    const pw2 = document.createElement('input');
    pw2.className = 'hud-input';
    pw2.type = 'password';
    pw2.dataset.sensitiveInput = 'true';
    pw2.placeholder = '再次确认主密码';
    pw2.setAttribute('aria-label', '确认主密码');
    applySecretInputHygiene(pw2, true);
    const pw2Wrap = wrapAirlockPassword(pw2, '确认主密码');
    pw2Wrap.hidden = status.initialized;

    const submitBtn = document.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.className = 'h-btn primary';
    submitBtn.disabled = busy;
    const submitIdleLabel = status.initialized ? '解锁' : '创建';
    submitBtn.textContent = submitIdleLabel;

    const errLine = document.createElement('p');
    errLine.className = 'cloudInlineStatus';
    errLine.setAttribute('role', 'status');

    if (status.initialized) {
      const row = document.createElement('div');
      row.className = 'cvLockRow';
      row.append(pw1Wrap, submitBtn);
      form.append(row, errLine);
    } else {
      form.append(pw1Wrap, pw2Wrap, submitBtn, errLine);
    }

    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (busy) return;
      const password = pw1.value;
      if (!password) {
        errLine.textContent = '请输入主密码';
        errLine.dataset.tone = 'warn';
        pw1.focus();
        return;
      }
      if (!status.initialized) {
        if (Array.from(password).length < 6) {
          errLine.textContent = '主密码至少需要 6 位';
          errLine.dataset.tone = 'warn';
          pw1.focus();
          return;
        }
        if (password !== pw2.value) {
          errLine.textContent = '两次输入的主密码不一致';
          errLine.dataset.tone = 'err';
          pw2.focus();
          return;
        }
      }
      busy = true;
      setButtonLoading(submitBtn, true, status.initialized ? '解锁中' : '创建中');
      errLine.textContent = '';
      let succeeded = false;
      try {
        if (nativeWindows) {
          status = status.initialized
            ? await callInvoke<VaultPublicStatus>('cloud_vault_unlock', { masterPassword: password })
            : await callInvoke<VaultPublicStatus>('cloud_vault_init', { masterPassword: password });
        } else {
          status = status.initialized
            ? previewStore!.unlock(password)
            : previewStore!.init(password);
        }
        pw1.value = '';
        pw2.value = '';
        await loadSummaries();
        if (!activeEntry && summaries.length) {
          activeEntry = nativeWindows
            ? await callInvoke<VaultEntry>('cloud_vault_get_entry', { entryId: summaries[0].id })
            : previewStore!.getEntry(summaries[0].id);
        }
        succeeded = true;
        resetPreviewIdleSchedule();
        onToast?.('密码本已解锁', '云匣');
      } catch (err) {
        errLine.textContent = formatUserFacingVaultError(err);
        errLine.dataset.tone = 'err';
        setButtonLoading(submitBtn, false, submitIdleLabel);
        pw1.focus();
        pw1.select();
      } finally {
        busy = false;
        notifyLockState();
        if (succeeded) render();
      }
    });

    box.append(ring, title, form);

    if (nativeWindows) {
      const links = document.createElement('div');
      links.className = 'cvLockLinks';
      const importBtn = document.createElement('button');
      importBtn.type = 'button';
      importBtn.textContent = '导入加密备份';
      importBtn.disabled = busy;

      const confirmRow = document.createElement('div');
      confirmRow.className = 'cvImportConfirmRow';
      confirmRow.hidden = true;
      const confirmOverwriteBtn = document.createElement('button');
      confirmOverwriteBtn.type = 'button';
      confirmOverwriteBtn.className = 'h-btn sm danger';
      confirmOverwriteBtn.textContent = '确认覆盖云端并导入';
      const cancelOverwriteBtn = document.createElement('button');
      cancelOverwriteBtn.type = 'button';
      cancelOverwriteBtn.className = 'h-btn sm';
      cancelOverwriteBtn.textContent = '取消';
      confirmRow.append(confirmOverwriteBtn, cancelOverwriteBtn);

      const disarmOverwrite = (clearErr = false) => {
        clearImportDisarmTimer();
        confirmRow.hidden = true;
        links.hidden = false;
        setButtonLoading(importBtn, false, '导入加密备份');
        setButtonLoading(confirmOverwriteBtn, false, '确认覆盖云端并导入');
        cancelOverwriteBtn.disabled = false;
        if (clearErr && errLine.dataset.tone === 'warn') {
          errLine.textContent = '';
          errLine.dataset.tone = '';
        }
      };

      const armOverwrite = (message: string) => {
        clearImportDisarmTimer();
        errLine.textContent = message;
        errLine.dataset.tone = 'warn';
        links.hidden = true;
        confirmRow.hidden = false;
        setButtonLoading(confirmOverwriteBtn, false, '确认覆盖云端并导入');
        cancelOverwriteBtn.disabled = false;
        importDisarmTimer = window.setTimeout(() => {
          importDisarmTimer = null;
          disarmOverwrite(true);
        }, 15_000);
      };

      pw1.addEventListener('input', () => {
        if (!confirmRow.hidden) disarmOverwrite(true);
      });
      cancelOverwriteBtn.addEventListener('click', () => {
        if (busy) return;
        disarmOverwrite(true);
        pw1.focus();
      });

      const runImport = async (overwriteRemote: boolean) => {
        if (busy) return;
        const pw = pw1.value;
        if (!pw) {
          errLine.textContent = '请先输入该备份对应的主密码';
          errLine.dataset.tone = 'warn';
          pw1.focus();
          return;
        }
        clearImportDisarmTimer();
        busy = true;
        if (overwriteRemote) {
          setButtonLoading(confirmOverwriteBtn, true, '覆盖导入中…');
          cancelOverwriteBtn.disabled = true;
        } else {
          setButtonLoading(importBtn, true, '导入中…');
        }
        submitBtn.disabled = true;
        let succeeded = false;
        try {
          status = await callInvoke<VaultPublicStatus>('cloud_vault_import_encrypted', {
            masterPassword: pw,
            ...(overwriteRemote ? { overwriteRemote: true } : {}),
          });
          pw1.value = '';
          if (status.unlocked) {
            await loadSummaries();
            if (!activeEntry && summaries.length) {
              activeEntry = await callInvoke<VaultEntry>('cloud_vault_get_entry', { entryId: summaries[0].id });
            }
            succeeded = true;
            onToast?.('已导入并解锁加密备份', '云匣');
          } else {
            disarmOverwrite(false);
            submitBtn.disabled = false;
          }
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const safeMsg = formatUserFacingVaultError(err);
          if (!overwriteRemote && /覆盖|已存在|冲突|overwrite/i.test(rawMsg)) {
            armOverwrite(safeMsg);
          } else {
            disarmOverwrite(false);
            errLine.textContent = safeMsg;
            errLine.dataset.tone = 'err';
          }
          submitBtn.disabled = false;
          pw1.focus();
        } finally {
          busy = false;
          notifyLockState();
          if (succeeded) render();
        }
      };

      importBtn.addEventListener('click', () => void runImport(false));
      confirmOverwriteBtn.addEventListener('click', () => void runImport(true));
      links.append(importBtn);
      box.append(links, confirmRow);
    }

    airlockView.append(box);
    pw1.focus();
  };

  const renderUnlocked = () => {
    remaskAllRevealed();
    if (searchDebounceTimer !== null) {
      window.clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    unlockedView.innerHTML = '';
    if (!status.unlocked) return;

    const listCol = document.createElement('aside');
    listCol.className = 'cvListCol';

    const listTop = document.createElement('div');
    listTop.className = 'cvListTop';

    const searchRow = document.createElement('div');
    searchRow.className = 'cvSearchRow';

    const search = document.createElement('input');
    activeSearchInput = search;
    search.className = 'hud-input';
    search.type = 'search';
    search.value = searchQuery;
    search.placeholder = '搜索密钥…';
    search.setAttribute('aria-label', '搜索密钥');
    applySecretInputHygiene(search, false);
    search.addEventListener('input', () => {
      touchActivity();
      searchQuery = search.value;
      if (searchDebounceTimer !== null) window.clearTimeout(searchDebounceTimer);
      searchDebounceTimer = window.setTimeout(() => {
        searchDebounceTimer = null;
        renderCardsOnly(cardsHost);
      }, 120);
    });
    search.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (searchQuery) {
          e.preventDefault();
          if (searchDebounceTimer !== null) {
            window.clearTimeout(searchDebounceTimer);
            searchDebounceTimer = null;
          }
          searchQuery = '';
          search.value = '';
          renderCardsOnly(cardsHost);
        }
      }
    });

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'cvIconBtn primary';
    addBtn.title = '存入新密钥';
    addBtn.setAttribute('aria-label', '存入新密钥');
    addBtn.innerHTML = ADD_ICON_SVG;
    addBtn.addEventListener('click', () => {
      touchActivity();
      if (busy) return;
      if (!confirmDiscardIfDirty('add', addBtn)) return;
      editingMode = true;
      editingDraftKind = 'website';
      editingDraft = null;
      editorDirty = false;
      activeEntry = null;
      renderCardsOnly(cardsHost);
      renderDetailOnly(detailCol);
    });

    const lockBtn = document.createElement('button');
    lockBtn.type = 'button';
    lockBtn.className = 'cvIconBtn';
    lockBtn.title = '手动锁定密码本';
    lockBtn.setAttribute('aria-label', '手动锁定密码本');
    lockBtn.innerHTML = LOCK_ICON_SVG;
    lockBtn.addEventListener('click', () => void handleLock('密码本已锁定'));

    searchRow.append(search, addBtn, lockBtn);

    const pills = document.createElement('div');
    pills.className = 'cvFilterPills';
    const cats: { val: CategoryFilter; label?: string; svg?: string; ariaLabel?: string }[] = [
      { val: 'all', label: `全部 ${summaries.length}` },
      { val: 'favorite', svg: STAR_ICON_SVG, ariaLabel: '仅看收藏' },
      { val: 'website', label: '网站' },
      { val: 'api_key', label: 'API' },
      { val: 'server', label: '服务器' },
      { val: 'note', label: '备忘' },
    ];
    for (const cat of cats) {
      const b = document.createElement('button');
      b.type = 'button';
      const isActive = cat.val === filter;
      if (isActive) b.classList.add('active');
      b.setAttribute('aria-pressed', String(isActive));
      if (cat.svg) {
        b.innerHTML = cat.svg;
        b.title = cat.ariaLabel ?? '收藏';
        b.setAttribute('aria-label', cat.ariaLabel ?? '仅看收藏');
      } else {
        b.textContent = cat.label ?? '';
      }
      b.addEventListener('click', () => {
        touchActivity();
        filter = cat.val;
        for (const el of pills.querySelectorAll('button')) {
          el.classList.remove('active');
          el.setAttribute('aria-pressed', 'false');
        }
        b.classList.add('active');
        b.setAttribute('aria-pressed', 'true');
        renderCardsOnly(cardsHost);
      });
      pills.append(b);
    }

    listTop.append(searchRow, pills);

    const cardsHost = document.createElement('div');
    cardsHost.className = 'cvCards';
    listCol.append(listTop, cardsHost);

    const detailCol = document.createElement('div');
    detailCol.className = 'cvDetailCol';

    unlockedView.append(listCol, detailCol);

    renderCardsOnly(cardsHost);
    renderDetailOnly(detailCol);
  };

  const filteredSummaries = () => {
    const q = searchQuery.trim().toLowerCase();
    return summaries.filter(s => {
      if (filter === 'favorite' && !s.favorite) return false;
      if (filter !== 'all' && filter !== 'favorite' && s.kind !== filter) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q)
        || s.subtitleMasked.toLowerCase().includes(q)
        || s.tags.some(t => t.toLowerCase().includes(q))
      );
    });
  };

  const renderCardsOnly = (cardsHost: HTMLElement) => {
    const prevScroll = cardsHost.scrollTop;
    cardsHost.innerHTML = '';
    const list = filteredSummaries();
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'cvEmpty';
      const msg = document.createElement('span');
      msg.textContent = summaries.length ? '无匹配条目' : '暂无密钥';
      empty.append(msg);
      if (summaries.length && (filter !== 'all' || searchQuery.trim())) {
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'micro-btn';
        clearBtn.textContent = '清除筛选';
        clearBtn.addEventListener('click', () => {
          filter = 'all';
          searchQuery = '';
          renderUnlocked();
        });
        empty.append(clearBtn);
      }
      cardsHost.append(empty);
      return;
    }
    for (const item of list) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `cvCard kind-${item.kind}`;
      if (!editingMode && activeEntry?.id === item.id) card.classList.add('active');
      cardMeta.set(card, item);

      const glyph = document.createElement('span');
      glyph.className = 'cvCardIcon';
      glyph.innerHTML = KIND_ICON_SVG[item.kind];

      const textWrap = document.createElement('span');
      textWrap.className = 'cvCardText';
      const t = document.createElement('strong');
      if (item.favorite) {
        const star = document.createElement('span');
        star.className = 'cvFavStar';
        star.setAttribute('aria-label', '已收藏');
        star.innerHTML = STAR_ICON_SVG;
        t.append(star);
      }
      t.append(document.createTextNode(item.title));
      t.title = item.title;
      const sub = document.createElement('small');
      sub.textContent = item.subtitleMasked;
      sub.title = item.subtitleMasked;
      textWrap.append(t, sub);

      card.append(glyph, textWrap);
      card.addEventListener('click', async () => {
        touchActivity();
        if (busy) return;
        if (!confirmDiscardIfDirty(`card:${item.id}`, card)) return;
        editingMode = false;
        editingDraft = null;
        editorDirty = false;
        const seq = ++entryLoadSeq;
        try {
          const loaded = nativeWindows
            ? await callInvoke<VaultEntry>('cloud_vault_get_entry', { entryId: item.id })
            : previewStore!.getEntry(item.id);
          if (seq !== entryLoadSeq) return;
          activeEntry = loaded;
          renderCardsOnly(cardsHost);
          const detail = unlockedView.querySelector('.cvDetailCol') as HTMLElement | null;
          if (detail) renderDetailOnly(detail);
        } catch (err) {
          if (seq !== entryLoadSeq) return;
          onToast?.(formatUserFacingVaultError(err), '密码本');
        }
      });
      cardsHost.append(card);
    }
    cardsHost.scrollTop = prevScroll;
  };

  const addDetailRow = (
    host: HTMLElement,
    label: string,
    value: string,
    opts?: {
      secret?: boolean;
      copyText?: string;
      copyLabel?: string;
      openUrl?: boolean;
      entryId?: string;
      secretField?: SecretCopyField;
      customIndex?: number;
    },
  ) => {
    if (!value) return;
    const row = document.createElement('div');
    row.className = 'cvFieldRow';
    if (opts?.secret) {
      row.dataset.vaultSecret = 'true';
    }

    const lbl = document.createElement('div');
    lbl.className = 'cvFieldLabel';
    lbl.textContent = label;

    const valBox = document.createElement('div');
    valBox.className = 'cvFieldValue';

    let pinnedReveal = false;
    let cancelAutoMask: (() => void) | null = null;
    const renderMasked = () => {
      valBox.classList.add('masked');
      valBox.textContent = '●●●● ●●●● ●●●●';
    };
    const renderClear = () => {
      valBox.classList.remove('masked');
      if (opts?.secret) renderColorizedSecret(valBox, value);
      else valBox.textContent = value;
    };

    if (opts?.secret) {
      renderMasked();
    } else {
      valBox.textContent = value;
      valBox.title = value;
    }

    const btns = document.createElement('div');
    btns.className = 'cvFieldActions';
    let pinBtnRef: HTMLButtonElement | null = null;

    if (opts?.secret) {
      const holdBtn = document.createElement('button');
      holdBtn.type = 'button';
      holdBtn.className = 'cfGhostBtn';
      holdBtn.textContent = '按住查看';
      holdBtn.setAttribute('aria-label', `按住查看${label}`);
      const show = () => {
        touchActivity();
        renderClear();
      };
      const hide = () => {
        if (!pinnedReveal) renderMasked();
      };
      holdBtn.addEventListener('pointerdown', show);
      holdBtn.addEventListener('pointerup', hide);
      holdBtn.addEventListener('pointerleave', hide);
      holdBtn.addEventListener('pointercancel', hide);
      holdBtn.addEventListener('blur', hide);
      holdBtn.addEventListener('keydown', e => {
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault();
          show();
        }
      });
      holdBtn.addEventListener('keyup', e => {
        if (e.key === ' ' || e.key === 'Enter') hide();
      });

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'cfGhostBtn';
      pinBtn.textContent = '显示';
      pinBtn.title = '显示明文（20 秒后自动重新遮罩）';
      pinBtn.setAttribute('aria-label', `切换${label}明文显示`);
      pinBtn.setAttribute('aria-pressed', 'false');
      const applyRemask = () => {
        if (cancelAutoMask) {
          const c = cancelAutoMask;
          cancelAutoMask = null;
          c();
        }
        pinnedReveal = false;
        pinBtn.setAttribute('aria-pressed', 'false');
        pinBtn.textContent = '显示';
        pinBtn.title = '显示明文（20 秒后自动重新遮罩）';
        renderMasked();
      };
      pinBtn.addEventListener('click', () => {
        touchActivity();
        if (pinnedReveal) {
          applyRemask();
        } else {
          pinnedReveal = true;
          pinBtn.setAttribute('aria-pressed', 'true');
          pinBtn.textContent = '遮罩';
          pinBtn.title = '点击立即重新遮罩（20 秒后自动遮罩）';
          renderClear();
          cancelAutoMask = scheduleRevealAutoMask(applyRemask);
        }
      });
      pinBtnRef = pinBtn;
      btns.append(holdBtn, pinBtn);
    }

    const safeUrl = opts?.openUrl ? validateSafeHttpUrl(value) : null;
    if (safeUrl) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'cfGhostBtn cvInlineIconBtn';
      const openText = document.createElement('span');
      openText.textContent = '打开';
      const openIcon = document.createElement('span');
      openIcon.innerHTML = EXT_LINK_ICON_SVG;
      openBtn.append(openText, openIcon);
      openBtn.title = `在浏览器中打开 ${safeUrl}`;
      openBtn.setAttribute('aria-label', `在浏览器中打开 ${label}`);
      openBtn.addEventListener('click', () => {
        touchActivity();
        void openSafeExternalUrl(safeUrl, nativeWindows, callInvoke)
          .then(ok => {
            if (!ok) onToast?.('无法打开网址', '密码本');
          })
          .catch(() => onToast?.('无法打开网址', '密码本'));
      });
      btns.append(openBtn);
    }

    const cpBtn = document.createElement('button');
    cpBtn.type = 'button';
    cpBtn.className = 'cfGhostBtn';
    const copyLabel = opts?.copyLabel ?? '复制';
    cpBtn.textContent = copyLabel;
    cpBtn.setAttribute('aria-label', `复制${label}`);
    cpBtn.addEventListener('click', () => {
      if (opts?.secret && opts.entryId && opts.secretField) {
        void copySecretField(opts.entryId, opts.secretField, opts.customIndex, opts.copyText ?? value, cpBtn, copyLabel);
      } else {
        touchActivity();
        void copyPlainText(opts?.copyText ?? value, cpBtn, copyLabel);
      }
    });
    btns.append(cpBtn);

    row.append(lbl, valBox, btns);
    detailRowMeta.set(row, {
      label,
      value,
      secret: Boolean(opts?.secret),
      safeUrl,
      entryId: opts?.entryId,
      secretField: opts?.secretField,
      customIndex: opts?.customIndex,
      cpBtn,
      pinBtn: pinBtnRef,
      isRevealed: () => pinnedReveal,
    });
    host.append(row);
  };

  const renderDetailOnly = (detailCol: HTMLElement) => {
    remaskAllRevealed();
    clearDeleteConfirmTimer();
    activeEditorPwInput = null;
    activeEditorGenBtn = null;
    activeEditorGenBox = null;
    activeDetailDeleteArm = null;
    activeDetailDelBtn = null;
    activeSshCmd = '';
    detailCol.innerHTML = '';

    if (status.hasConflict) {
      const conflictBar = document.createElement('div');
      conflictBar.className = 'cnConflictBar';
      const tip = document.createElement('span');
      tip.textContent = '云端密码库已在其他设备更新：';
      const pwInput = document.createElement('input');
      pwInput.className = 'hud-input cvConflictPw';
      pwInput.type = 'password';
      pwInput.dataset.sensitiveInput = 'true';
      pwInput.placeholder = '输入主密码';
      pwInput.setAttribute('aria-label', '主密码');
      applySecretInputHygiene(pwInput, true);
      const mergeBtn = document.createElement('button');
      mergeBtn.type = 'button';
      mergeBtn.className = 'micro-btn accent';
      mergeBtn.textContent = '智能合并';
      mergeBtn.addEventListener('click', () => void handleConflict('merge_entries', pwInput.value, mergeBtn, '智能合并'));
      const overBtn = document.createElement('button');
      overBtn.type = 'button';
      overBtn.className = 'micro-btn danger';
      overBtn.textContent = '覆盖云端';
      overBtn.addEventListener('click', () => void handleConflict('overwrite_remote', undefined, overBtn, '覆盖云端'));
      const reloadBtn = document.createElement('button');
      reloadBtn.type = 'button';
      reloadBtn.className = 'micro-btn';
      reloadBtn.textContent = '重载云端';
      reloadBtn.addEventListener('click', () => void handleConflict('reload_remote', pwInput.value, reloadBtn, '重载云端'));
      conflictBar.append(tip, pwInput, mergeBtn, overBtn, reloadBtn);
      detailCol.append(conflictBar);
    }

    if (editingMode) {
      renderEditorForm(detailCol, activeEntry);
      return;
    }
    if (!activeEntry) {
      const empty = document.createElement('div');
      empty.className = 'cvEmpty';
      const msg = document.createElement('span');
      msg.textContent = summaries.length ? '选择左侧卡片查看' : '暂无密钥';
      empty.append(msg);
      if (!summaries.length) {
        const cta = document.createElement('button');
        cta.type = 'button';
        cta.className = 'h-btn primary';
        cta.textContent = '存入新密钥';
        cta.addEventListener('click', () => {
          editingMode = true;
          editingDraftKind = 'website';
          editingDraft = null;
          activeEntry = null;
          const cards = unlockedView.querySelector<HTMLElement>('.cvCards');
          if (cards) renderCardsOnly(cards);
          renderDetailOnly(detailCol);
        });
        empty.append(cta);
      }
      detailCol.append(empty);
      return;
    }

    const entry = activeEntry;
    const meta = VAULT_KIND_META[entry.kind];

    const header = document.createElement('div');
    header.className = 'cvDetailHead';

    const titleWrap = document.createElement('div');
    const kindBadge = document.createElement('span');
    kindBadge.className = `badge cvKindBadge kind-${entry.kind}`;
    const kindIcon = document.createElement('span');
    kindIcon.innerHTML = KIND_ICON_SVG[entry.kind];
    const kindText = document.createElement('span');
    kindText.textContent = meta.label;
    kindBadge.append(kindIcon, kindText);
    const h = document.createElement('h4');
    if (entry.favorite) {
      const star = document.createElement('span');
      star.className = 'cvFavStar';
      star.setAttribute('aria-label', '已收藏');
      star.innerHTML = STAR_ICON_SVG;
      h.append(star);
    }
    h.append(document.createTextNode(entry.title));
    titleWrap.append(kindBadge, h);

    const headActs = document.createElement('div');
    headActs.className = 'cvDetailActs';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'h-btn';
    editBtn.textContent = '编辑';
    editBtn.addEventListener('click', () => {
      touchActivity();
      editingMode = true;
      editingDraftKind = entry.kind;
      editingDraft = null;
      editorDirty = false;
      clearDiscardArm();
      renderDetailOnly(detailCol);
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'h-btn danger';
    delBtn.textContent = '删除';
    let armedDelete = false;
    const disarmDelete = () => {
      armedDelete = false;
      clearDeleteConfirmTimer();
      delBtn.textContent = '删除';
      delBtn.classList.remove('armed');
    };
    const armDelete = () => {
      armedDelete = true;
      delBtn.textContent = '确认删除';
      delBtn.classList.add('armed');
      clearDeleteConfirmTimer();
      deleteConfirmTimer = window.setTimeout(disarmDelete, 3500);
    };
    activeDetailDeleteArm = armDelete;
    activeDetailDelBtn = delBtn;
    delBtn.addEventListener('blur', () => {
      if (armedDelete) disarmDelete();
    });
    delBtn.addEventListener('click', () => {
      touchActivity();
      if (busy) return;
      if (!armedDelete) {
        armDelete();
        return;
      }
      disarmDelete();
      void handleDelete(entry.id, delBtn);
    });

    headActs.append(editBtn, delBtn);

    if (nativeWindows) {
      const moreMenu = document.createElement('details');
      moreMenu.className = 'cvMore';
      const moreSum = document.createElement('summary');
      moreSum.className = 'cfGhostBtn cvMoreBtn';
      moreSum.title = '更多操作';
      moreSum.setAttribute('aria-label', '更多操作');
      moreSum.innerHTML = MORE_ICON_SVG;
      const morePop = document.createElement('div');
      morePop.className = 'cvMorePop';

      const exportBtn = document.createElement('button');
      exportBtn.type = 'button';
      exportBtn.textContent = '导出加密备份';
      exportBtn.addEventListener('click', async () => {
        moreMenu.open = false;
        try {
          const path = await callInvoke<string | null>('cloud_vault_export_encrypted');
          if (path) onToast?.('已导出加密备份', '密码本');
        } catch (err) {
          onToast?.(formatUserFacingVaultError(err), '密码本');
        }
      });
      morePop.append(exportBtn);
      moreMenu.append(moreSum, morePop);
      headActs.append(moreMenu);
    }

    header.append(titleWrap, headActs);
    detailCol.append(header);

    if (entry.kind === 'server') {
      const sshCmd = formatServerConnectCommand(entry);
      activeSshCmd = sshCmd;
      if (sshCmd) {
        const sshBar = document.createElement('div');
        sshBar.className = 'cvSshBar';
        const code = document.createElement('span');
        code.textContent = sshCmd;
        const cp = document.createElement('button');
        cp.type = 'button';
        cp.className = 'h-btn';
        cp.textContent = '复制 SSH';
        cp.addEventListener('click', () => void copyPlainText(sshCmd, cp, '复制 SSH'));
        sshBar.append(code, cp);
        detailCol.append(sshBar);
      }
    }

    const fields = document.createElement('div');
    fields.className = 'cvFields';
    if (entry.kind === 'website') {
      addDetailRow(fields, '网址', entry.url, { openUrl: true });
      addDetailRow(fields, '账号', entry.username);
      addDetailRow(fields, '密码', entry.password, { secret: true, entryId: entry.id, secretField: 'password' });
      addDetailRow(fields, '绑定联系', entry.contact);
    } else if (entry.kind === 'api_key') {
      addDetailRow(fields, '接口地址', entry.baseUrl, { openUrl: true });
      addDetailRow(fields, 'API Key', entry.password, { secret: true, entryId: entry.id, secretField: 'password' });
      addDetailRow(fields, '账号 / 组织', entry.username);
    } else if (entry.kind === 'server') {
      addDetailRow(fields, 'Host / IP', entry.host);
      addDetailRow(fields, '端口', entry.port);
      addDetailRow(fields, '用户名', entry.username);
      addDetailRow(fields, '密码 / 口令', entry.password, { secret: true, entryId: entry.id, secretField: 'password' });
    }
    entry.customFields.forEach((cf, idx) => {
      addDetailRow(fields, cf.label || '自定义项', cf.value, {
        secret: cf.secret,
        entryId: entry.id,
        secretField: cf.secret ? 'custom' : undefined,
        customIndex: cf.secret ? idx : undefined,
      });
    });
    if (entry.notes) {
      addDetailRow(fields, '备注', entry.notes, {
        secret: entry.kind === 'note',
        entryId: entry.id,
        secretField: entry.kind === 'note' ? 'notes' : undefined,
      });
    }
    detailCol.append(fields);
  };

  const renderEditorForm = (detailCol: HTMLElement, existing: VaultEntry | null) => {
    clearDiscardArm();
    const markEditorDirty = () => {
      touchActivity();
      editorDirty = true;
      clearDiscardArm();
    };
    const head = document.createElement('div');
    head.className = 'cvDetailHead';
    const h = document.createElement('h4');
    h.textContent = existing ? '编辑密钥' : '存入新密钥';
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'h-btn';
    backBtn.textContent = '返回';
    backBtn.addEventListener('click', () => {
      if (busy) return;
      if (!confirmDiscardIfDirty('back', backBtn, '返回')) return;
      editingMode = false;
      editingDraft = null;
      editorDirty = false;
      activeCancelBtn = null;
      renderDetailOnly(detailCol);
    });
    head.append(h, backBtn);
    detailCol.append(head);

    const form = document.createElement('form');
    form.className = 'cvEditorForm';
    form.autocomplete = 'off';

    const seed = existing ?? editingDraft;
    const kind: VaultEntryKind = existing?.kind ?? editingDraftKind;
    const kindPicker = document.createElement('div');
    kindPicker.className = 'cvKindPicker';

    const mkInput = (label: string, val: string, placeholder: string, type = 'text') => {
      const wrap = document.createElement('label');
      wrap.className = 'field';
      const fl = document.createElement('span');
      fl.className = 'fl';
      fl.textContent = label;
      const input = document.createElement('input');
      input.className = 'hud-input';
      input.type = type;
      input.value = val;
      input.placeholder = placeholder;
      applySecretInputHygiene(input, type === 'password');
      input.addEventListener('input', markEditorDirty);
      wrap.append(fl, input);
      return { wrap, input };
    };

    const titleF = mkInput('名称', seed?.title ?? '', '如 GitHub / DeepSeek / 家庭 NAS');
    const urlF = mkInput('网址', seed?.url ?? '', 'https://...');
    const baseUrlF = mkInput('接口地址', seed?.baseUrl ?? '', 'https://api.example.com');
    const hostF = mkInput('Host / IP', seed?.host ?? '', '192.168.1.10');
    const portF = mkInput('端口', seed?.port ?? '', '22');
    const userF = mkInput(kind === 'api_key' ? '账号 / 组织' : '账号', seed?.username ?? '', '');
    const contactF = mkInput('绑定联系', seed?.contact ?? '', '选填');
    const tagsF = mkInput('标签（逗号分隔）', seed?.tags?.join(', ') ?? '', 'work, ai');

    const pwWrap = document.createElement('div');
    pwWrap.className = 'field';
    const pwFl = document.createElement('span');
    pwFl.className = 'fl';
    pwFl.textContent = kind === 'api_key' ? 'API Key' : '密码';
    const pwRow = document.createElement('div');
    pwRow.className = 'cvPwRow';
    const pwInput = document.createElement('input');
    pwInput.className = 'hud-input';
    pwInput.type = 'password';
    pwInput.dataset.sensitiveInput = 'true';
    pwInput.value = seed?.password ?? '';
    pwInput.setAttribute('aria-label', kind === 'api_key' ? 'API Key' : '密码');
    applySecretInputHygiene(pwInput, true);
    pwInput.addEventListener('input', markEditorDirty);
    activeEditorPwInput = pwInput;

    const pwToggleBtn = document.createElement('button');
    pwToggleBtn.type = 'button';
    pwToggleBtn.className = 'icon-btn bordered lg cloudPwToggle';
    pwToggleBtn.setAttribute('aria-pressed', 'false');
    pwToggleBtn.title = `显示${kind === 'api_key' ? ' API Key' : '密码'}`;
    pwToggleBtn.setAttribute('aria-label', `显示或隐藏${kind === 'api_key' ? ' API Key' : '密码'}`);
    pwToggleBtn.innerHTML = EYE_ICON_SVG;
    let cancelPwToggleMask: (() => void) | null = null;
    const hidePwInput = () => {
      if (cancelPwToggleMask) {
        const c = cancelPwToggleMask;
        cancelPwToggleMask = null;
        c();
      }
      pwInput.type = 'password';
      pwToggleBtn.classList.remove('active');
      pwToggleBtn.setAttribute('aria-pressed', 'false');
      pwToggleBtn.title = `显示${kind === 'api_key' ? ' API Key' : '密码'}`;
      pwToggleBtn.innerHTML = EYE_ICON_SVG;
    };
    pwToggleBtn.addEventListener('click', () => {
      touchActivity();
      if (pwInput.type === 'password') {
        pwInput.type = 'text';
        pwToggleBtn.classList.add('active');
        pwToggleBtn.setAttribute('aria-pressed', 'true');
        pwToggleBtn.title = `隐藏${kind === 'api_key' ? ' API Key' : '密码'}`;
        pwToggleBtn.innerHTML = EYE_OFF_ICON_SVG;
        cancelPwToggleMask = scheduleRevealAutoMask(hidePwInput);
      } else {
        hidePwInput();
      }
    });

    const genBtn = document.createElement('button');
    genBtn.type = 'button';
    genBtn.className = 'h-btn cvInlineIconBtn';
    genBtn.innerHTML = `${SPARKLE_ICON_SVG}<span>生成</span>`;
    genBtn.setAttribute('aria-expanded', 'false');
    pwRow.append(pwInput, pwToggleBtn, genBtn);
    pwWrap.append(pwFl, pwRow);

    // Safe URL/baseUrl paste handler (Constraint C6 + C4 trove:context-paste):
    // - Single-line: NEVER preventDefault(), NEVER overwrite target input.value -> full URL preserved + native undo.
    // - Multi-line: preventDefault() to stop Chromium concatenating account/password lines into URL bar;
    //   when empty/all-selected & structured, fill full URL + empty companion fields; otherwise take 1st line only.
    const bindUrlTitleAssist = (input: HTMLInputElement) => {
      const handleUrlPaste = (pasted: string, preventDefault: () => void) => {
        if (!pasted) return;
        const start = input.selectionStart ?? input.value.length;
        const end = input.selectionEnd ?? input.value.length;
        const trimmed = pasted.trim();
        const isMultiline = /[\r\n]/.test(trimmed);

        if (!isMultiline) {
          const nextVal = `${input.value.slice(0, start)}${pasted}${input.value.slice(end)}`;
          if (!titleF.input.value.trim()) {
            const title = inferTitleFromUrl(nextVal);
            if (title) {
              titleF.input.value = title;
              markEditorDirty();
            }
          }
          return;
        }

        // Multi-line paste into URL field: always prevent destructive concatenation.
        preventDefault();
        const isReplaceAll = input.value.length === 0 || (start === 0 && end === input.value.length);
        if (isReplaceAll) {
          const parsed = parseMultilineSecretPaste(pasted, kind);
          if (parsed) {
            const targetUrl = kind === 'api_key' ? parsed.baseUrl : parsed.url;
            if (targetUrl) input.value = targetUrl;
            if (parsed.title && !titleF.input.value.trim()) titleF.input.value = parsed.title;
            if (parsed.username && !userF.input.value.trim()) userF.input.value = parsed.username;
            if (parsed.password && !pwInput.value) pwInput.value = parsed.password;
            markEditorDirty();
            return;
          }
        }
        const firstLine = trimmed.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '';
        if (firstLine) {
          input.value = `${input.value.slice(0, start)}${firstLine}${input.value.slice(end)}`;
          if (!titleF.input.value.trim()) {
            const title = inferTitleFromUrl(input.value);
            if (title) titleF.input.value = title;
          }
          markEditorDirty();
        }
      };
      input.addEventListener('paste', e => {
        handleUrlPaste(e.clipboardData?.getData('text') ?? '', () => e.preventDefault());
      });
      input.addEventListener('trove:context-paste', e => {
        const text = (e as CustomEvent<{ text?: string }>).detail?.text ?? '';
        handleUrlPaste(text, () => e.preventDefault());
      });
      input.addEventListener('blur', () => {
        const trimmed = input.value.trim();
        if (trimmed !== input.value) input.value = trimmed;
      });
    };

    bindUrlTitleAssist(urlF.input);
    bindUrlTitleAssist(baseUrlF.input);

    // Safe API Key paste handler (Constraint C6 + C4 trove:context-paste):
    // Only intercepts strict uppercase .env KEY=VALUE when replacing all; Base64 '=' / '==' passes natively.
    const handleApiKeyPaste = (pasted: string, preventDefault: () => void) => {
      if (kind !== 'api_key' || !pasted) return;
      const start = pwInput.selectionStart ?? 0;
      const end = pwInput.selectionEnd ?? pwInput.value.length;
      const isReplaceAll = pwInput.value.length === 0 || (start === 0 && end === pwInput.value.length);
      if (!isReplaceAll) return;
      const envParsed = parseEnvSecretAssignment(pasted);
      if (!envParsed) return;
      preventDefault();
      pwInput.value = envParsed.password;
      if (!titleF.input.value.trim() && envParsed.title) {
        titleF.input.value = envParsed.title;
      }
      markEditorDirty();
    };
    pwInput.addEventListener('paste', e => {
      handleApiKeyPaste(e.clipboardData?.getData('text') ?? '', () => e.preventDefault());
    });
    pwInput.addEventListener('trove:context-paste', e => {
      const text = (e as CustomEvent<{ text?: string }>).detail?.text ?? '';
      handleApiKeyPaste(text, () => e.preventDefault());
    });

    // Inline generator (no technical bit-count clutter)
    const genBox = document.createElement('div');
    genBox.className = 'cvGenBox';
    genBox.hidden = true;
    activeEditorGenBtn = genBtn;
    activeEditorGenBox = genBox;
    const genPreview = document.createElement('div');
    genPreview.className = 'cvGenPreview';
    const entropyFill = document.createElement('i');
    let generatedCandidate = '';

    const refreshGen = () => {
      generatedCandidate = genMode === 'random' ? generateRandomPassword(genOptions) : generatePassphrase(5);
      renderColorizedSecret(genPreview, generatedCandidate);
      const bits = estimateEntropyBits(generatedCandidate, genMode);
      entropyFill.style.transform = `scaleX(${Math.min(1, bits / 128)})`;
    };
    genBtn.addEventListener('click', () => {
      touchActivity();
      genBox.hidden = !genBox.hidden;
      genBtn.setAttribute('aria-expanded', String(!genBox.hidden));
      if (!genBox.hidden) refreshGen();
    });

    const genTrack = document.createElement('div');
    genTrack.className = 'cvEntropyTrack';
    genTrack.append(entropyFill);

    const genControls = document.createElement('div');
    genControls.className = 'cvGenControls';
    const modeRand = document.createElement('button');
    modeRand.type = 'button';
    modeRand.className = genMode === 'random' ? 'micro-btn accent' : 'micro-btn';
    modeRand.textContent = '随机';
    modeRand.setAttribute('aria-pressed', String(genMode === 'random'));
    const modePhrase = document.createElement('button');
    modePhrase.type = 'button';
    modePhrase.className = genMode === 'phrase' ? 'micro-btn accent' : 'micro-btn';
    modePhrase.textContent = '词组';
    modePhrase.setAttribute('aria-pressed', String(genMode === 'phrase'));

    const lenSlider = document.createElement('input');
    lenSlider.type = 'range';
    lenSlider.className = 'cvRange';
    lenSlider.min = '12';
    lenSlider.max = '32';
    lenSlider.value = String(genOptions.length);
    lenSlider.setAttribute('aria-label', '密码长度');
    const lenLabel = document.createElement('span');
    lenLabel.className = 'num';
    lenLabel.textContent = `${genOptions.length} 位`;
    lenSlider.addEventListener('input', () => {
      genOptions.length = Number(lenSlider.value);
      lenLabel.textContent = `${genOptions.length} 位`;
      if (genMode === 'random') refreshGen();
    });

    const avoidLabel = document.createElement('label');
    avoidLabel.className = 'cvGenCheck';
    const avoidBox = document.createElement('input');
    avoidBox.type = 'checkbox';
    avoidBox.checked = genOptions.avoidAmbiguous;
    avoidBox.addEventListener('change', () => {
      genOptions.avoidAmbiguous = avoidBox.checked;
      refreshGen();
    });
    avoidLabel.append(avoidBox, '避开 0O1lI');

    const syncGenControls = () => {
      const isRand = genMode === 'random';
      modeRand.classList.toggle('accent', isRand);
      modeRand.setAttribute('aria-pressed', String(isRand));
      modePhrase.classList.toggle('accent', !isRand);
      modePhrase.setAttribute('aria-pressed', String(!isRand));
      lenSlider.hidden = !isRand;
      lenLabel.hidden = !isRand;
      avoidLabel.hidden = !isRand;
    };
    syncGenControls();

    modeRand.addEventListener('click', () => {
      genMode = 'random';
      syncGenControls();
      refreshGen();
    });
    modePhrase.addEventListener('click', () => {
      genMode = 'phrase';
      syncGenControls();
      refreshGen();
    });

    const regenBtn = document.createElement('button');
    regenBtn.type = 'button';
    regenBtn.className = 'micro-btn';
    regenBtn.textContent = '换一个';
    regenBtn.addEventListener('click', refreshGen);

    const applyGenBtn = document.createElement('button');
    applyGenBtn.type = 'button';
    applyGenBtn.className = 'micro-btn accent';
    applyGenBtn.textContent = '填入';
    applyGenBtn.addEventListener('click', () => {
      pwInput.value = generatedCandidate;
      markEditorDirty();
      genBox.hidden = true;
      genBtn.setAttribute('aria-expanded', 'false');
    });

    genControls.append(modeRand, modePhrase, lenSlider, lenLabel, avoidLabel, regenBtn, applyGenBtn);
    genBox.append(genPreview, genTrack, genControls);

    const notesWrap = document.createElement('label');
    notesWrap.className = 'field';
    const notesFl = document.createElement('span');
    notesFl.className = 'fl';
    notesFl.textContent = kind === 'note' ? '私密内容' : '备注';
    const notesArea = document.createElement('textarea');
    notesArea.className = 'hud-input cloudTextarea';
    notesArea.rows = kind === 'note' ? 5 : 2;
    notesArea.placeholder = kind === 'note' ? '输入私密内容…' : '选填备注信息…';
    notesArea.value = seed?.notes ?? '';
    if (kind === 'note') {
      notesArea.dataset.sensitiveInput = 'true';
    }
    applySecretInputHygiene(notesArea, false);
    notesArea.addEventListener('input', markEditorDirty);
    notesWrap.append(notesFl, notesArea);

    const favLabel = document.createElement('label');
    favLabel.className = 'cvGenCheck';
    const favBox = document.createElement('input');
    favBox.type = 'checkbox';
    favBox.checked = seed?.favorite ?? false;
    favBox.addEventListener('change', markEditorDirty);
    favLabel.append(favBox, '置顶收藏');

    const customFields: VaultCustomField[] = seed?.customFields ? seed.customFields.map(f => ({ ...f })) : [];
    const moreDetails = document.createElement('details');
    moreDetails.className = 'cvMoreDetails';
    moreDetails.innerHTML = `<summary><span>更多字段</span><svg class="cvChevron" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg></summary>`;
    const customList = document.createElement('div');
    customList.className = 'cvCustomList';
    const renderCustomList = () => {
      customList.innerHTML = '';
      customFields.forEach((cf, idx) => {
        const r = document.createElement('div');
        r.className = 'cvCustomRow';
        const l = document.createElement('input');
        l.className = 'hud-input';
        l.placeholder = '字段名';
        l.setAttribute('aria-label', '自定义字段名');
        applySecretInputHygiene(l, false);
        l.value = cf.label;
        l.addEventListener('input', () => { cf.label = l.value; markEditorDirty(); });
        const v = document.createElement('input');
        v.className = 'hud-input';
        v.type = cf.secret ? 'password' : 'text';
        v.placeholder = '字段值';
        v.setAttribute('aria-label', '自定义字段值');
        applySecretInputHygiene(v, cf.secret);
        v.value = cf.value;
        v.addEventListener('input', () => { cf.value = v.value; markEditorDirty(); });
        const rowActs = document.createElement('div');
        rowActs.className = 'cvCustomRowActs';
        const secToggle = document.createElement('button');
        secToggle.type = 'button';
        secToggle.className = 'micro-btn cvCustomIconBtn';
        const syncSecBtn = () => {
          v.type = cf.secret ? 'password' : 'text';
          if (cf.secret) v.dataset.sensitiveInput = 'true';
          else delete v.dataset.sensitiveInput;
          applySecretInputHygiene(v, cf.secret);
          secToggle.innerHTML = cf.secret ? EYE_OFF_ICON_SVG : EYE_ICON_SVG;
          secToggle.title = cf.secret ? '默认遮罩（点击改为明文）' : '明文显示（点击改为遮罩）';
          secToggle.setAttribute('aria-label', cf.secret ? '已启用遮罩保护' : '明文显示');
          secToggle.setAttribute('aria-pressed', String(cf.secret));
        };
        syncSecBtn();
        secToggle.addEventListener('click', () => {
          cf.secret = !cf.secret;
          syncSecBtn();
          markEditorDirty();
        });
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'micro-btn danger cvCustomIconBtn';
        rm.innerHTML = CLOSE_ICON_SVG;
        rm.title = '删除字段';
        rm.setAttribute('aria-label', '删除字段');
        rm.addEventListener('click', () => {
          customFields.splice(idx, 1);
          markEditorDirty();
          renderCustomList();
        });
        rowActs.append(secToggle, rm);
        r.append(l, v, rowActs);
        customList.append(r);
      });
    };
    renderCustomList();
    const addCfBtn = document.createElement('button');
    addCfBtn.type = 'button';
    addCfBtn.className = 'micro-btn';
    addCfBtn.textContent = '+ 自定义字段';
    addCfBtn.addEventListener('click', () => {
      customFields.push({ label: '', value: '', secret: true });
      markEditorDirty();
      renderCustomList();
    });
    const moreBody = document.createElement('div');
    moreBody.className = 'cvMoreBody';
    moreBody.append(tagsF.wrap);
    if (kind === 'website') moreBody.append(contactF.wrap);
    if (kind !== 'note') moreBody.append(notesWrap);
    moreBody.append(customList, addCfBtn);
    moreDetails.append(moreBody);

    if (!existing) {
      for (const k of ['website', 'api_key', 'server', 'note'] as VaultEntryKind[]) {
        const meta = VAULT_KIND_META[k];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `cvKindTile ${k === kind ? 'active' : ''}`;
        btn.setAttribute('aria-pressed', String(k === kind));
        const icoSpan = document.createElement('span');
        icoSpan.innerHTML = KIND_ICON_SVG[k];
        const shortEl = document.createElement('small');
        shortEl.textContent = meta.short;
        btn.append(icoSpan, shortEl);
        btn.addEventListener('click', () => {
          editingDraft = {
            title: titleF.input.value,
            url: urlF.input.value,
            baseUrl: baseUrlF.input.value,
            host: hostF.input.value,
            port: portF.input.value,
            username: userF.input.value,
            password: pwInput.value,
            contact: contactF.input.value,
            notes: notesArea.value,
            tags: tagsF.input.value.split(',').map(t => t.trim()).filter(Boolean),
            favorite: favBox.checked,
            customFields: customFields.map(f => ({ ...f })),
          };
          editingDraftKind = k;
          renderDetailOnly(detailCol);
        });
        kindPicker.append(btn);
      }
    }

    const acts = document.createElement('div');
    acts.className = 'cvEditorActs';
    const cancel = document.createElement('button');
    activeCancelBtn = cancel;
    cancel.type = 'button';
    cancel.className = 'h-btn';
    cancel.textContent = '取消';
    cancel.addEventListener('click', () => {
      if (busy) return;
      if (!confirmDiscardIfDirty('cancel', cancel, '取消')) return;
      editingMode = false;
      editingDraft = null;
      editorDirty = false;
      activeCancelBtn = null;
      renderDetailOnly(detailCol);
    });
    const save = document.createElement('button');
    save.type = 'submit';
    save.className = 'h-btn primary';
    save.textContent = '保存';
    acts.append(favLabel, cancel, save);

    if (!existing) form.append(kindPicker);
    form.append(titleF.wrap);
    if (kind === 'website') form.append(urlF.wrap, userF.wrap, pwWrap, genBox);
    else if (kind === 'api_key') form.append(baseUrlF.wrap, pwWrap, genBox, userF.wrap);
    else if (kind === 'server') form.append(hostF.wrap, portF.wrap, userF.wrap, pwWrap, genBox);
    else form.append(notesWrap);
    form.append(moreDetails, acts);

    form.addEventListener('submit', async e => {
      e.preventDefault();
      const input: VaultEntryInput = {
        id: existing?.id,
        kind,
        title: titleF.input.value.trim(),
        url: urlF.input.value.trim(),
        username: userF.input.value.trim(),
        password: pwInput.value,
        contact: contactF.input.value.trim(),
        baseUrl: baseUrlF.input.value.trim(),
        host: hostF.input.value.trim(),
        port: portF.input.value.trim(),
        notes: notesArea.value,
        tags: tagsF.input.value.split(',').map(t => t.trim()).filter(Boolean),
        favorite: favBox.checked,
        customFields: customFields.filter(cf => cf.label.trim() || cf.value.trim()),
      };
      if (!input.title) {
        onToast?.('请填写名称', '密码本');
        titleF.input.focus();
        return;
      }
      if (busy) return;
      busy = true;
      setButtonLoading(save, true, '保存中');
      try {
        if (nativeWindows) {
          const [sum, nextStatus] = await callInvoke<[VaultEntrySummary, VaultPublicStatus]>(
            'cloud_vault_upsert_entry',
            { entry: input },
          );
          status = nextStatus;
          activeEntry = await callInvoke<VaultEntry>('cloud_vault_get_entry', { entryId: sum.id });
        } else {
          const res = previewStore!.upsert(input);
          status = res.status;
          activeEntry = previewStore!.getEntry(res.summary.id);
        }
        editingMode = false;
        editingDraft = null;
        editorDirty = false;
        activeCancelBtn = null;
        clearDiscardArm();
        await loadSummaries();
        notifyLockState();
        onToast?.(`已保存「${input.title}」`, '密码本');
        render();
      } catch (err) {
        onToast?.(formatUserFacingVaultError(err), '密码本');
        setButtonLoading(save, false, '保存');
      } finally {
        busy = false;
      }
    });

    detailCol.append(form);
    titleF.input.focus();
  };

  const handleDelete = async (id: string, btn?: HTMLButtonElement) => {
    if (busy) return;
    busy = true;
    if (btn) setButtonLoading(btn, true, '删除中');
    try {
      const prevIdx = summaries.findIndex(s => s.id === id);
      status = nativeWindows
        ? await callInvoke<VaultPublicStatus>('cloud_vault_delete_entry', { entryId: id })
        : previewStore!.delete(id);
      activeEntry = null;
      await loadSummaries();
      if (summaries.length) {
        const nextItem = summaries[Math.min(Math.max(0, prevIdx), summaries.length - 1)];
        try {
          activeEntry = nativeWindows
            ? await callInvoke<VaultEntry>('cloud_vault_get_entry', { entryId: nextItem.id })
            : previewStore!.getEntry(nextItem.id);
        } catch {
          activeEntry = null;
        }
      }
      notifyLockState();
      onToast?.('已删除', '密码本');
      render();
    } catch (err) {
      onToast?.(formatUserFacingVaultError(err), '密码本');
      if (btn) setButtonLoading(btn, false, '删除');
    } finally {
      busy = false;
    }
  };

  const handleConflict = async (
    strategy: string,
    password?: string,
    btn?: HTMLButtonElement,
    idleLabel = '',
  ) => {
    if (busy) return;
    busy = true;
    if (btn) setButtonLoading(btn, true, '处理中…');
    try {
      status = await callInvoke<VaultPublicStatus>('cloud_vault_resolve_conflict', {
        strategy,
        masterPassword: password || null,
      });
      await loadSummaries();
      activeEntry = null;
      notifyLockState();
      onToast?.('冲突已处理', '密码本');
      render();
    } catch (err) {
      onToast?.(formatUserFacingVaultError(err), '密码本');
      if (btn) setButtonLoading(btn, false, idleLabel);
    } finally {
      busy = false;
    }
  };

  const loadSummaries = async () => {
    summaries = nativeWindows
      ? await callInvoke<VaultEntrySummary[]>('cloud_vault_list_summaries')
      : previewStore!.listSummaries();
  };

  const handleLock = async (notice?: string) => {
    vaultSessionEpoch++;
    closeContextMenu({ restoreFocus: false });
    if (nativeWindows) {
      try {
        status = await callInvoke<VaultPublicStatus>('cloud_vault_lock');
      } catch {
        status.unlocked = false;
      }
    } else {
      status = previewStore!.lock();
      void clearPreviewClipboardIfOwned();
    }
    wipeSensitiveDom();
    notifyLockState();
    render();
    if (notice) onToast?.(notice, '密码本');
  };

  const render = () => {
    if (status.unlocked) {
      airlockView.hidden = true;
      unlockedView.hidden = false;
      renderUnlocked();
    } else {
      unlockedView.hidden = true;
      airlockView.hidden = false;
      renderAirlock();
    }
  };

  const refreshStatus = async () => {
    if (disposed) return;
    if (status.unlocked && (editingMode || busy)) return;
    try {
      const nextStatus = nativeWindows
        ? await callInvoke<VaultPublicStatus>('cloud_vault_status')
        : previewStore!.status();
      if (disposed) return;
      status = nextStatus;
      if (status.unlocked) {
        await loadSummaries();
        if (disposed) return;
        if (!activeEntry && summaries.length) {
          const loaded = nativeWindows
            ? await callInvoke<VaultEntry>('cloud_vault_get_entry', { entryId: summaries[0].id })
            : previewStore!.getEntry(summaries[0].id);
          if (disposed) return;
          activeEntry = loaded;
        }
        resetPreviewIdleSchedule();
      }
      notifyLockState();
      render();
    } catch {
      if (!disposed) render();
    }
  };

  const onDocPointerDown = (e: PointerEvent) => {
    const target = e.target as Node | null;
    for (const details of unlockedView.querySelectorAll<HTMLDetailsElement>('details.cvMore[open]')) {
      if (target && details.contains(target)) continue;
      details.open = false;
    }
  };

  const onContainerKeyDown = (e: KeyboardEvent) => {
    touchActivity();
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
      if (isVaultVisible() && activeSearchInput) {
        e.preventDefault();
        e.stopPropagation();
        activeSearchInput.focus();
        if (typeof activeSearchInput.select === 'function') activeSearchInput.select();
      }
      return;
    }
    if (e.key !== 'Escape') return;
    const openMore = unlockedView.querySelector<HTMLDetailsElement>('details.cvMore[open]');
    if (openMore) {
      e.preventDefault();
      e.stopPropagation();
      openMore.open = false;
      return;
    }
    if (editingMode) {
      if (busy) return;
      e.preventDefault();
      e.stopPropagation();
      if (!confirmDiscardIfDirty('esc', activeCancelBtn, '取消')) return;
      editingMode = false;
      editingDraft = null;
      editorDirty = false;
      activeCancelBtn = null;
      const detail = unlockedView.querySelector<HTMLElement>('.cvDetailCol');
      const cards = unlockedView.querySelector<HTMLElement>('.cvCards');
      if (cards) renderCardsOnly(cards);
      if (detail) renderDetailOnly(detail);
    }
  };

  const onWindowKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || !isVaultVisible()) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f' && activeSearchInput) {
      e.preventDefault();
      e.stopPropagation();
      activeSearchInput.focus();
      if (typeof activeSearchInput.select === 'function') activeSearchInput.select();
    }
  };

  const onWindowBlur = () => {
    remaskAllRevealed();
  };

  const onDocVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.hidden) {
      remaskAllRevealed();
      clearAirlockInputs();
    }
  };

  const onLeaveView = () => {
    closeContextMenu({ restoreFocus: false });
    remaskAllRevealed();
    clearAirlockInputs();
    if (status.unlocked && (!editingMode || !editorDirty)) {
      activeEntry = null;
      const detail = unlockedView.querySelector<HTMLElement>('.cvDetailCol');
      if (detail) detail.innerHTML = '';
    }
  };

  const onWindowHidden = () => {
    closeContextMenu({ restoreFocus: false });
    remaskAllRevealed();
    clearAirlockInputs();
    if (!nativeWindows && status.unlocked && status.lockOnHide !== false) {
      void handleLock();
    }
  };

  const unlistenFns: UnlistenFn[] = [];
  if (nativeWindows && typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
    void listen<{ reason?: string }>('trove:vault-locked', event => {
      if (disposed) return;
      vaultSessionEpoch++;
      closeContextMenu({ restoreFocus: false });
      const wasUnlocked = status.unlocked;
      status = { ...status, unlocked: false, entryCount: null };
      wipeSensitiveDom();
      notifyLockState();
      render();
      const reason = event.payload?.reason;
      if (wasUnlocked && reason && reason !== 'manual') {
        const msgMap: Record<string, string> = {
          idle: '空闲超时，密码本已自动锁定',
          session_lock: '系统锁屏，密码本已自动锁定',
          power_suspend: '系统休眠，密码本已自动锁定',
          window_hidden: '密码本已自动锁定',
          disconnect: '已断开云端连接，密码本已锁定',
        };
        onToast?.(msgMap[reason] ?? '密码本已自动锁定', '密码本');
      }
    }).then(fn => {
      if (disposed) fn();
      else unlistenFns.push(fn);
    }).catch(() => {});

    void listen<{ cleared?: boolean }>('trove:clipboard-cleared', () => {
      // Quietly acknowledge backend clipboard scrub without interrupting other tabs.
    }).then(fn => {
      if (disposed) fn();
      else unlistenFns.push(fn);
    }).catch(() => {});
  }

  document.addEventListener('pointerdown', onDocPointerDown);
  document.addEventListener('visibilitychange', onDocVisibilityChange);
  container.addEventListener('keydown', onContainerKeyDown);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', onWindowKeyDown);
    window.addEventListener('blur', onWindowBlur);
  }

  const toastVault = (msg: string) => onToast?.(msg, '密码本');

  const loadEntryById = async (entryId: string): Promise<VaultEntry> => {
    if (activeEntry && activeEntry.id === entryId) return activeEntry;
    return nativeWindows
      ? await callInvoke<VaultEntry>('cloud_vault_get_entry', { entryId })
      : previewStore!.getEntry(entryId);
  };

  const copySecretById = async (
    entryId: string,
    field: SecretCopyField,
    customIndex?: number,
  ) => {
    touchActivity();
    if (nativeWindows) {
      try {
        const res = await callInvoke<{ clearAfterSeconds?: number }>('cloud_vault_copy_secret', {
          entryId,
          field,
          ...(customIndex !== undefined ? { customIndex } : {}),
        });
        const secs = res?.clearAfterSeconds ?? 30;
        onToast?.(`已安全复制，${secs} 秒后自动清空剪贴板`, '密码本');
      } catch (err) {
        onToast?.(formatUserFacingVaultError(err), '密码本');
      }
      return;
    }
    try {
      const epoch = vaultSessionEpoch;
      const entry = await loadEntryById(entryId);
      if (disposed || !status.unlocked || epoch !== vaultSessionEpoch) return;
      const plain = field === 'notes'
        ? entry.notes
        : field === 'custom' && customIndex !== undefined
          ? (entry.customFields[customIndex]?.value ?? '')
          : entry.password;
      if (!plain) {
        onToast?.('该条目未填写密文', '密码本');
        return;
      }
      await navigator.clipboard.writeText(plain);
      const gen = ++previewClipboardGen;
      if (previewClipboardTimer !== null) {
        window.clearTimeout(previewClipboardTimer);
        previewClipboardTimer = null;
      }
      const hash = await sha256Hex(plain);
      if (gen === previewClipboardGen) {
        previewClipboardExpectedHash = hash;
        previewClipboardExpectedPlain = hash ? null : plain;
        previewClipboardTimer = window.setTimeout(() => {
          if (gen === previewClipboardGen) void clearPreviewClipboardIfOwned();
        }, previewClipboardClearMs);
      }
      const clearSecs = Math.max(1, Math.round(previewClipboardClearMs / 1000));
      onToast?.(`已复制，${clearSecs} 秒后自动清空剪贴板`, '密码本');
    } catch (err) {
      onToast?.(formatUserFacingVaultError(err), '密码本');
    }
  };

  const clearSafeClipboard = async () => {
    if (nativeWindows) {
      try {
        const cleared = await callInvoke<boolean>('cloud_vault_clear_clipboard');
        onToast?.(cleared ? '已清空安全剪贴板' : '安全剪贴板为空', '密码本');
      } catch (err) {
        onToast?.(formatUserFacingVaultError(err), '密码本');
      }
      return;
    }
    await clearPreviewClipboardIfOwned();
    onToast?.('已清空安全剪贴板', '密码本');
  };

  const unregisterVaultContextMenu = registerContextMenuProvider({
    id: 'cloud-secrets-security-guard',
    priority: 95,
    match(ctx) {
      return ctx.target === container || (typeof container.contains === 'function' && container.contains(ctx.target));
    },
    build(ctx) {
      // H1: Locked airlock — ZERO secret actions exposed!
      if (!status.unlocked) {
        if (ctx.editable) {
          return buildEditableMenuItems(
            { ...ctx.editable, isSensitive: true },
            { nativeWindows, toast: toastVault, invokeFn: callInvoke },
          );
        }
        if (nativeWindows && !isConnected() && !status.initialized) {
          return [
            {
              id: 'cv-gate-connect',
              label: '前往云端连接',
              icon: 'cloud',
              onSelect: () => onNavigateConnect(),
            },
          ];
        }
        return [
          {
            id: 'cv-locked-refresh',
            label: '刷新密码本状态',
            icon: 'refresh',
            disabled: busy,
            onSelect: () => void refreshStatus(),
          },
          {
            id: 'cv-locked-clear-clip',
            label: '立即清空安全剪贴板',
            icon: 'shield-off',
            onSelect: () => void clearSafeClipboard(),
          },
        ];
      }

      // H4: Editor form inputs (sensitive vs normal + inline generator toggle)
      if (ctx.editable) {
        const items = buildEditableMenuItems(ctx.editable, {
          nativeWindows,
          toast: toastVault,
          invokeFn: callInvoke,
        });
        if (editingMode && activeEditorPwInput && ctx.editable.el === activeEditorPwInput && activeEditorGenBtn) {
          const isOpen = activeEditorGenBox ? !activeEditorGenBox.hidden : false;
          items.push({ type: 'separator' });
          items.push({
            id: 'cv-ed-gen-toggle',
            label: isOpen ? '收起密码生成器' : '打开密码生成器',
            icon: 'sparkles',
            onSelect: () => activeEditorGenBtn?.click(),
          });
        }
        return items;
      }

      // H3: Detail field rows (sensitive rows 100% routed to cloud_vault_copy_secret)
      const fieldRow = typeof ctx.target.closest === 'function'
        ? ctx.target.closest<HTMLElement>('.cvFieldRow')
        : null;
      if (fieldRow) {
        const meta = detailRowMeta.get(fieldRow);
        if (!meta) return null;
        if (meta.secret) {
          const items: ContextMenuEntry[] = [
            {
              id: 'cv-field-copy-secret',
              label: '安全复制（30 秒后自动清空）',
              icon: 'key',
              onSelect: () => {
                if (meta.entryId && meta.secretField) {
                  void copySecretById(meta.entryId, meta.secretField, meta.customIndex);
                }
              },
            },
          ];
          if (meta.pinBtn) {
            items.push({
              id: 'cv-field-toggle-reveal',
              label: meta.isRevealed() ? '立即遮罩' : '显示明文（20 秒自动遮罩）',
              icon: meta.isRevealed() ? 'eye-off' : 'eye',
              onSelect: () => meta.pinBtn?.click(),
            });
          }
          return items;
        }
        const items: ContextMenuEntry[] = [
          {
            id: 'cv-field-copy-plain',
            label: `复制「${meta.label}」`,
            icon: 'copy',
            onSelect: () => {
              touchActivity();
              void copyPlainText(meta.value, meta.cpBtn, meta.cpBtn.textContent || '复制');
            },
          },
        ];
        if (meta.safeUrl) {
          const targetUrl = meta.safeUrl;
          items.push({
            id: 'cv-field-open-url',
            label: '安全打开网址',
            icon: 'external-link',
            onSelect: () => {
              touchActivity();
              void openSafeExternalUrl(targetUrl, nativeWindows, callInvoke)
                .then(ok => { if (!ok) toastVault('无法打开网址'); })
                .catch(() => toastVault('无法打开网址'));
            },
          });
        }
        return items;
      }

      // H3: Server SSH command bar
      const sshBar = typeof ctx.target.closest === 'function'
        ? ctx.target.closest<HTMLElement>('.cvSshBar')
        : null;
      if (sshBar && activeSshCmd) {
        const cmd = activeSshCmd;
        return [
          {
            id: 'cv-ssh-copy',
            label: '复制 SSH 连接命令',
            icon: 'terminal',
            onSelect: () => void copyTextWithToast(cmd, toastVault, '已复制 SSH 连接命令'),
          },
        ];
      }

      // H2: Secret card in list
      const cardEl = typeof ctx.target.closest === 'function'
        ? ctx.target.closest<HTMLButtonElement>('.cvCard')
        : null;
      if (cardEl) {
        const item = cardMeta.get(cardEl);
        if (!item) return null;
        const secretCopyLabel = item.kind === 'api_key'
          ? '复制 API Key'
          : item.kind === 'note'
            ? '复制私密内容'
            : item.kind === 'server'
              ? '复制密码 / 口令'
              : '复制密码';
        const items: ContextMenuEntry[] = [
          {
            id: 'cv-card-copy-secret',
            label: secretCopyLabel,
            icon: 'key',
            onSelect: () => void copySecretById(item.id, item.kind === 'note' ? 'notes' : 'password'),
          },
        ];
        if (item.kind === 'website' || item.kind === 'api_key' || item.kind === 'server') {
          items.push({
            id: 'cv-card-copy-user',
            label: '复制账号 / 用户名',
            icon: 'copy',
            onSelect: async () => {
              const epoch = vaultSessionEpoch;
              try {
                const entry = await loadEntryById(item.id);
                if (disposed || !status.unlocked || epoch !== vaultSessionEpoch) return;
                if (!entry.username) {
                  toastVault('该条目未填写账号');
                  return;
                }
                await copyTextWithToast(entry.username, toastVault, '已复制账号');
              } catch (err) {
                if (disposed || !status.unlocked || epoch !== vaultSessionEpoch) return;
                toastVault(formatUserFacingVaultError(err));
              }
            },
          });
        }
        if (item.kind === 'website' || item.kind === 'api_key') {
          items.push(
            {
              id: 'cv-card-copy-url',
              label: item.kind === 'api_key' ? '复制接口地址' : '复制网址',
              icon: 'link',
              onSelect: async () => {
                const epoch = vaultSessionEpoch;
                try {
                  const entry = await loadEntryById(item.id);
                  if (disposed || !status.unlocked || epoch !== vaultSessionEpoch) return;
                  const raw = item.kind === 'api_key' ? entry.baseUrl : entry.url;
                  if (!raw) {
                    toastVault('该条目未填写网址');
                    return;
                  }
                  await copyTextWithToast(raw, toastVault, '已复制网址');
                } catch (err) {
                  if (disposed || !status.unlocked || epoch !== vaultSessionEpoch) return;
                  toastVault(formatUserFacingVaultError(err));
                }
              },
            },
            {
              id: 'cv-card-open-url',
              label: '安全打开网址',
              icon: 'external-link',
              onSelect: async () => {
                const epoch = vaultSessionEpoch;
                try {
                  const entry = await loadEntryById(item.id);
                  if (disposed || !status.unlocked || epoch !== vaultSessionEpoch) return;
                  const raw = item.kind === 'api_key' ? entry.baseUrl : entry.url;
                  const safe = validateSafeHttpUrl(raw);
                  if (!safe) {
                    toastVault('该条目未填写有效网址');
                    return;
                  }
                  const ok = await openSafeExternalUrl(safe, nativeWindows, callInvoke);
                  if (!ok) toastVault('无法打开网址');
                } catch (err) {
                  if (disposed || !status.unlocked || epoch !== vaultSessionEpoch) return;
                  toastVault(formatUserFacingVaultError(err));
                }
              },
            },
          );
        }
        if (item.kind === 'server') {
          items.push({
            id: 'cv-card-copy-ssh',
            label: '复制 SSH 连接命令',
            icon: 'terminal',
            onSelect: async () => {
              const epoch = vaultSessionEpoch;
              try {
                const entry = await loadEntryById(item.id);
                if (disposed || !status.unlocked || epoch !== vaultSessionEpoch) return;
                const ssh = formatServerConnectCommand(entry);
                if (!ssh) {
                  toastVault('该条目未填写服务器地址');
                  return;
                }
                await copyTextWithToast(ssh, toastVault, '已复制 SSH 连接命令');
              } catch (err) {
                if (disposed || !status.unlocked || epoch !== vaultSessionEpoch) return;
                toastVault(formatUserFacingVaultError(err));
              }
            },
          });
        }
        items.push(
          { type: 'separator' },
          {
            id: 'cv-card-edit',
            label: '编辑密钥',
            icon: 'edit',
            disabled: busy,
            preventFocusRestore: true,
            onSelect: async () => {
              touchActivity();
              if (busy || !status.unlocked) return;
              if (!confirmDiscardIfDirty(`edit:${item.id}`, cardEl)) return;
              const epoch = vaultSessionEpoch;
              try {
                const entry = await loadEntryById(item.id);
                if (disposed || !status.unlocked || epoch !== vaultSessionEpoch) return;
                activeEntry = entry;
                editingMode = true;
                editingDraftKind = entry.kind;
                editingDraft = null;
                editorDirty = false;
                const cards = unlockedView.querySelector<HTMLElement>('.cvCards');
                const detail = unlockedView.querySelector<HTMLElement>('.cvDetailCol');
                if (cards) renderCardsOnly(cards);
                if (detail) renderDetailOnly(detail);
              } catch (err) {
                if (disposed || !status.unlocked || epoch !== vaultSessionEpoch) return;
                toastVault(formatUserFacingVaultError(err));
              }
            },
          },
          {
            id: 'cv-card-delete',
            label: '删除密钥',
            icon: 'trash',
            danger: true,
            disabled: busy,
            preventFocusRestore: true,
            onSelect: async () => {
              touchActivity();
              if (busy || !status.unlocked) return;
              if (!confirmDiscardIfDirty(`del:${item.id}`, cardEl)) return;
              const epoch = vaultSessionEpoch;
              try {
                const entry = await loadEntryById(item.id);
                if (disposed || !status.unlocked || epoch !== vaultSessionEpoch) return;
                activeEntry = entry;
                editingMode = false;
                editingDraft = null;
                editorDirty = false;
                const cards = unlockedView.querySelector<HTMLElement>('.cvCards');
                const detail = unlockedView.querySelector<HTMLElement>('.cvDetailCol');
                if (cards) renderCardsOnly(cards);
                if (detail) renderDetailOnly(detail);
                // C6: Arm delete confirmation and explicitly focus delBtn so blur guard does not disarm it!
                activeDetailDeleteArm?.();
                activeDetailDelBtn?.focus();
              } catch (err) {
                if (disposed || !status.unlocked || epoch !== vaultSessionEpoch) return;
                toastVault(formatUserFacingVaultError(err));
              }
            },
          },
        );
        return items;
      }

      // H5: Unlocked list & detail blank areas
      const items: ContextMenuEntry[] = [
        {
          id: 'cv-blank-add',
          label: '存入新密钥',
          icon: 'plus',
          disabled: busy,
          preventFocusRestore: true,
          onSelect: () => {
            touchActivity();
            if (busy) return;
            if (!confirmDiscardIfDirty('add-ctx')) return;
            editingMode = true;
            editingDraftKind = 'website';
            editingDraft = null;
            editorDirty = false;
            activeEntry = null;
            const cards = unlockedView.querySelector<HTMLElement>('.cvCards');
            const detail = unlockedView.querySelector<HTMLElement>('.cvDetailCol');
            if (cards) renderCardsOnly(cards);
            if (detail) renderDetailOnly(detail);
          },
        },
        {
          id: 'cv-blank-lock',
          label: '立即锁定密码本',
          icon: 'lock',
          onSelect: () => void handleLock('密码本已锁定'),
        },
        {
          id: 'cv-blank-clear-clip',
          label: '立即清空安全剪贴板',
          icon: 'shield-off',
          onSelect: () => void clearSafeClipboard(),
        },
        { type: 'separator' },
        {
          id: 'cv-blank-refresh',
          label: '刷新密码本状态',
          icon: 'refresh',
          disabled: editingMode || busy,
          onSelect: () => void refreshStatus(),
        },
      ];
      if (nativeWindows) {
        items.push({
          id: 'cv-blank-export',
          label: '导出加密备份',
          icon: 'download',
          onSelect: async () => {
            try {
              const path = await callInvoke<string | null>('cloud_vault_export_encrypted');
              if (path) toastVault('已导出加密备份');
            } catch (err) {
              toastVault(formatUserFacingVaultError(err));
            }
          },
        });
      }
      items.push({
        id: 'cv-blank-search',
        label: '聚焦搜索框',
        icon: 'search',
        shortcut: 'Ctrl+F',
        preventFocusRestore: true,
        onSelect: () => {
          activeSearchInput?.focus();
          activeSearchInput?.select?.();
        },
      });
      if (filter !== 'all' || searchQuery.trim()) {
        items.push({
          id: 'cv-blank-clear-filter',
          label: '清除筛选条件',
          icon: 'filter-x',
          onSelect: () => {
            filter = 'all';
            searchQuery = '';
            renderUnlocked();
          },
        });
      }
      return items;
    },
  });

  render();
  notifyLockState();

  return {
    refresh() {
      void refreshStatus();
    },
    lockNow() {
      if (status.unlocked) void handleLock();
    },
    onLeaveView,
    onWindowHidden,
    isUnlocked() {
      return status.unlocked;
    },
    getStatus() {
      return { ...status };
    },
    async changeMasterPassword(currentPassword: string, newPassword: string): Promise<VaultPublicStatus> {
      const next = nativeWindows
        ? await callInvoke<VaultPublicStatus>('cloud_vault_change_master_password', {
            currentPassword,
            newPassword,
          })
        : previewStore!.changeMasterPassword(currentPassword, newPassword);
      status = next;
      notifyLockState();
      return { ...status };
    },
    async setSecurityPrefs(idleLockMinutes: number, lockOnHide: boolean): Promise<{ idleLockMinutes: number; lockOnHide: boolean }> {
      const cleanMins = normalizeIdleLockMinutes(idleLockMinutes);
      const cleanLock = Boolean(lockOnHide);
      const saved = nativeWindows
        ? await callInvoke<{ idleLockMinutes: number; lockOnHide: boolean }>('cloud_vault_set_security_prefs', {
            idleLockMinutes: cleanMins,
            lockOnHide: cleanLock,
          })
        : previewStore!.setSecurityPrefs(cleanMins, cleanLock);
      status = {
        ...status,
        idleLockMinutes: normalizeIdleLockMinutes(saved.idleLockMinutes),
        lockOnHide: saved.lockOnHide,
      };
      resetPreviewIdleSchedule();
      notifyLockState();
      return { idleLockMinutes: status.idleLockMinutes, lockOnHide: status.lockOnHide ?? true };
    },
    dispose() {
      disposed = true;
      unregisterVaultContextMenu();
      for (const unlisten of unlistenFns) {
        try { unlisten(); } catch { /* ignore */ }
      }
      unlistenFns.length = 0;
      if (previewClipboardTimer !== null) {
        window.clearTimeout(previewClipboardTimer);
        previewClipboardTimer = null;
      }
      document.removeEventListener('pointerdown', onDocPointerDown);
      document.removeEventListener('visibilitychange', onDocVisibilityChange);
      container.removeEventListener('keydown', onContainerKeyDown);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('keydown', onWindowKeyDown);
        window.removeEventListener('blur', onWindowBlur);
      }
      wipeSensitiveDom();
    },
  };
}

export function initVaultMasterPasswordSettings(
  options: VaultMasterPasswordSettingsOptions,
): VaultMasterPasswordSettingsController {
  const uninitCard = document.getElementById('cloudVaultPwUninitialized');
  const lockedCard = document.getElementById('cloudVaultPwLocked');
  const goInitBtn = document.getElementById('cloudVaultGoInitBtn') as HTMLButtonElement | null;
  const goUnlockBtn = document.getElementById('cloudVaultGoUnlockBtn') as HTMLButtonElement | null;
  const pwForm = document.getElementById('cloudVaultPwForm') as HTMLFormElement | null;
  const curPwInput = document.getElementById('cloudVaultCurPw') as HTMLInputElement | null;
  const newPwInput = document.getElementById('cloudVaultNewPw') as HTMLInputElement | null;
  const confirmPwInput = document.getElementById('cloudVaultConfirmPw') as HTMLInputElement | null;
  const statusEl = document.getElementById('cloudVaultPwStatus');
  const saveBtn = document.getElementById('cloudVaultSavePwBtn') as HTMLButtonElement | null;
  const idleBlade = document.getElementById('vaultIdleLockBlade');
  const lockOnHideInput = document.getElementById('prefVaultLockOnHide') as HTMLInputElement | null;
  const settingsDialog = options.dialog ?? document.getElementById('settingsDialog');
  const revealTimeoutMs = options.revealTimeoutMs ?? DEFAULT_REVEAL_TIMEOUT_MS;

  const pwInputs = [curPwInput, newPwInput, confirmPwInput].filter(
    (el): el is HTMLInputElement => Boolean(el),
  );
  for (const inp of pwInputs) {
    applySecretInputHygiene(inp, true);
  }
  const toggleBtns = pwForm
    ? Array.from(pwForm.querySelectorAll<HTMLButtonElement>('.cloudPwToggle'))
    : [];
  const revealTimers = new Map<string, number>();

  let vaultStatus: VaultPublicStatus = options.initialStatus
    ? { ...options.initialStatus }
    : {
        initialized: false,
        unlocked: false,
        entryCount: null,
        idleLockMinutes: DEFAULT_IDLE_LOCK_MINUTES,
        lockOnHide: true,
        offlineOnly: false,
        hasConflict: false,
        remoteModifiedTime: null,
        localSnapshotCount: 0,
      };
  let busy = false;
  let securitySaving = false;

  const clearRevealTimer = (targetId: string) => {
    const prev = revealTimers.get(targetId);
    if (prev !== undefined) {
      window.clearTimeout(prev);
      revealTimers.delete(targetId);
    }
  };

  const clearRevealTimers = () => {
    for (const id of revealTimers.values()) window.clearTimeout(id);
    revealTimers.clear();
  };

  const setNotice = (message: string, tone: 'ok' | 'warn' | 'err' | '' = '') => {
    if (!statusEl) return;
    statusEl.textContent = message;
    statusEl.dataset.tone = tone;
  };

  const resetToggleButtons = () => {
    clearRevealTimers();
    for (const btn of toggleBtns) {
      const targetId = btn.dataset?.target ?? btn.getAttribute('data-target');
      const target = targetId ? document.getElementById(targetId) as HTMLInputElement | null : null;
      if (target) target.type = 'password';
      btn.classList.remove('active');
      btn.setAttribute('aria-pressed', 'false');
      btn.innerHTML = EYE_ICON_SVG;
    }
  };

  const isDirty = () => Boolean(
    vaultStatus.initialized
    && vaultStatus.unlocked
    && pwInputs.some(inp => inp.value.length > 0),
  );

  const emitDirty = () => {
    const dirty = isDirty();
    if (options.onDirtyChange) options.onDirtyChange(dirty);
    else setSectionDirty('cloud', dirty);
  };

  const resetForm = (clearStatus = true) => {
    for (const inp of pwInputs) inp.value = '';
    resetToggleButtons();
    if (clearStatus) setNotice('');
    emitDirty();
  };

  const renderSecurityPrefs = () => {
    const mins = normalizeIdleLockMinutes(vaultStatus.idleLockMinutes);
    const lockHide = vaultStatus.lockOnHide ?? true;
    if (idleBlade) {
      for (const btn of Array.from(idleBlade.querySelectorAll<HTMLButtonElement>('button[data-idle-min]'))) {
        const active = Number(btn.dataset.idleMin) === mins;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
        btn.disabled = securitySaving;
      }
    }
    if (lockOnHideInput) {
      lockOnHideInput.checked = lockHide;
      lockOnHideInput.disabled = securitySaving;
    }
  };

  const renderState = () => {
    const initialized = Boolean(vaultStatus.initialized);
    const unlocked = initialized && Boolean(vaultStatus.unlocked);
    if (uninitCard) uninitCard.hidden = initialized;
    if (lockedCard) lockedCard.hidden = !initialized || unlocked;
    if (pwForm) pwForm.hidden = !unlocked;
    for (const inp of pwInputs) inp.disabled = busy;
    for (const btn of toggleBtns) btn.disabled = busy;
    if (saveBtn) saveBtn.disabled = busy;
    renderSecurityPrefs();
  };

  const syncStatus = (next: VaultPublicStatus) => {
    const wasUnlocked = Boolean(vaultStatus.initialized && vaultStatus.unlocked);
    const nextUnlocked = Boolean(next.initialized && next.unlocked);
    vaultStatus = { ...next };
    if (wasUnlocked && !nextUnlocked) {
      resetForm(true);
    }
    renderState();
  };

  const persistSecurityPrefs = async (nextMinutes: number, nextLockOnHide: boolean) => {
    if (!options.onSetSecurityPrefs || securitySaving) return;
    securitySaving = true;
    renderSecurityPrefs();
    try {
      const saved = await options.onSetSecurityPrefs(nextMinutes, nextLockOnHide);
      vaultStatus = {
        ...vaultStatus,
        idleLockMinutes: saved.idleLockMinutes,
        lockOnHide: saved.lockOnHide,
      };
      flashSettingsSync('✓ 已同步');
    } catch (err) {
      options.onToast?.(formatUserFacingVaultError(err), '密码本');
    } finally {
      securitySaving = false;
      renderSecurityPrefs();
    }
  };

  if (idleBlade) {
    for (const btn of Array.from(idleBlade.querySelectorAll<HTMLButtonElement>('button[data-idle-min]'))) {
      btn.addEventListener('click', () => {
        const mins = normalizeIdleLockMinutes(Number(btn.dataset.idleMin));
        void persistSecurityPrefs(mins, vaultStatus.lockOnHide ?? true);
      });
    }
  }
  lockOnHideInput?.addEventListener('change', () => {
    void persistSecurityPrefs(
      normalizeIdleLockMinutes(vaultStatus.idleLockMinutes),
      lockOnHideInput.checked,
    );
  });

  const onNavigateClick = () => {
    options.onNavigateVault();
  };
  goInitBtn?.addEventListener('click', onNavigateClick);
  goUnlockBtn?.addEventListener('click', onNavigateClick);

  for (const btn of toggleBtns) {
    btn.addEventListener('click', () => {
      if (busy) return;
      const targetId = btn.dataset?.target ?? btn.getAttribute('data-target');
      const target = targetId ? document.getElementById(targetId) as HTMLInputElement | null : null;
      if (!targetId || !target) return;
      clearRevealTimer(targetId);
      const shown = target.type === 'password';
      target.type = shown ? 'text' : 'password';
      btn.classList.toggle('active', shown);
      btn.setAttribute('aria-pressed', String(shown));
      btn.innerHTML = shown ? EYE_OFF_ICON_SVG : EYE_ICON_SVG;
      if (shown) {
        const tid = window.setTimeout(() => {
          revealTimers.delete(targetId);
          target.type = 'password';
          btn.classList.remove('active');
          btn.setAttribute('aria-pressed', 'false');
          btn.innerHTML = EYE_ICON_SVG;
        }, revealTimeoutMs);
        revealTimers.set(targetId, tid);
      }
    });
  }

  for (const inp of pwInputs) {
    inp.addEventListener('input', () => {
      if (statusEl?.textContent) setNotice('');
      emitDirty();
    });
  }

  const onSubmit = async (e: Event) => {
    e.preventDefault();
    if (busy) return;
    if (!vaultStatus.initialized || !vaultStatus.unlocked) {
      setNotice('密码本已锁定，请先解锁', 'warn');
      renderState();
      return;
    }
    const currentPassword = curPwInput?.value ?? '';
    const newPassword = newPwInput?.value ?? '';
    const confirmPassword = confirmPwInput?.value ?? '';

    if (!currentPassword) {
      setNotice('请输入当前主密码', 'warn');
      curPwInput?.focus();
      return;
    }
    if (Array.from(newPassword).length < 6) {
      setNotice('新主密码至少需要 6 位', 'warn');
      newPwInput?.focus();
      return;
    }
    if (newPassword !== confirmPassword) {
      setNotice('两次输入的新主密码不一致', 'err');
      confirmPwInput?.focus();
      return;
    }

    busy = true;
    setNotice('');
    if (saveBtn) setButtonLoading(saveBtn, true, '更新中…');
    renderState();

    try {
      const updated = await options.onChangeMasterPassword(currentPassword, newPassword);
      vaultStatus = { ...updated };
      resetForm(false);
      setNotice('主密码已更新', 'ok');
      options.onToast?.('主密码已更新', '密码本');
      flashSettingsSync('✓ 已更新');
    } catch (err) {
      const msg = formatUserFacingVaultError(err);
      setNotice(msg, 'err');
      options.onToast?.(msg, '密码本');
      if (/锁定/.test(msg)) {
        options.onRefreshStatus?.();
      } else if (/当前主密码|主密码错误|解密|安全校验/.test(msg)) {
        curPwInput?.focus();
      }
    } finally {
      busy = false;
      if (saveBtn) setButtonLoading(saveBtn, false, '更新主密码');
      renderState();
    }
  };
  pwForm?.addEventListener('submit', onSubmit);

  const onPrepareSettings = () => {
    resetForm(true);
    options.onRefreshStatus?.();
  };
  const onSectionChanged = (event: Event) => {
    const detail = (event as CustomEvent<string>).detail;
    if (detail === 'cloud') {
      renderState();
      if (!busy) options.onRefreshStatus?.();
    }
  };
  const onDialogClose = () => {
    resetForm(true);
  };
  const onWindowBlur = () => {
    resetToggleButtons();
  };
  const onDocVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.hidden) {
      resetToggleButtons();
    }
  };

  settingsDialog?.addEventListener('prepare-settings', onPrepareSettings);
  settingsDialog?.addEventListener('settings-section-changed', onSectionChanged);
  settingsDialog?.addEventListener('close', onDialogClose);
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onDocVisibilityChange);
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('blur', onWindowBlur);
  }

  if (!options.onDirtyChange) {
    registerSectionReset('cloud', () => resetForm(true));
  }

  renderState();

  return {
    syncStatus,
    resetForm,
    isDirty,
    dispose() {
      clearRevealTimers();
      goInitBtn?.removeEventListener('click', onNavigateClick);
      goUnlockBtn?.removeEventListener('click', onNavigateClick);
      pwForm?.removeEventListener('submit', onSubmit);
      settingsDialog?.removeEventListener('prepare-settings', onPrepareSettings);
      settingsDialog?.removeEventListener('settings-section-changed', onSectionChanged);
      settingsDialog?.removeEventListener('close', onDialogClose);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onDocVisibilityChange);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('blur', onWindowBlur);
      }
    },
  };
}
