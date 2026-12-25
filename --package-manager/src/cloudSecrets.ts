import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import {
  PreviewVaultStore,
  VAULT_KIND_META,
  classifySecretGroups,
  estimateEntropyBits,
  formatServerConnectCommand,
  generatePassphrase,
  generateRandomPassword,
  parseSmartPaste,
  type PasswordGenOptions,
  type VaultCustomField,
  type VaultEntry,
  type VaultEntryInput,
  type VaultEntryKind,
  type VaultEntrySummary,
  type VaultPublicStatus,
} from './cloudSecretsState.ts';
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
}

export interface CloudSecretsController {
  refresh(): void;
  lockNow(): void;
  isUnlocked(): boolean;
  getStatus(): VaultPublicStatus;
  changeMasterPassword(currentPassword: string, newPassword: string): Promise<VaultPublicStatus>;
  dispose(): void;
}

export interface VaultMasterPasswordSettingsOptions {
  dialog?: HTMLElement | null;
  initialStatus?: VaultPublicStatus;
  onNavigateVault: () => void;
  onRefreshStatus?: () => void;
  onChangeMasterPassword: (currentPassword: string, newPassword: string) => Promise<VaultPublicStatus>;
  onToast?: (message: string, title?: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

export interface VaultMasterPasswordSettingsController {
  syncStatus(status: VaultPublicStatus): void;
  resetForm(clearStatus?: boolean): void;
  isDirty(): boolean;
  dispose(): void;
}

type CategoryFilter = 'all' | 'favorite' | VaultEntryKind;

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

function setButtonLoading(btn: HTMLButtonElement, loading: boolean, idleLabel: string) {
  btn.disabled = loading;
  btn.setAttribute('aria-busy', String(loading));
  if (loading) {
    btn.innerHTML = `${SPINNER_SVG}<span>${idleLabel}</span>`;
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
  } = options;
  const callInvoke = invokeFn ?? invoke;
  const previewStore = new PreviewVaultStore(storage);

  let status: VaultPublicStatus = nativeWindows
    ? {
        initialized: false,
        unlocked: false,
        entryCount: null,
        idleLockMinutes: 0,
        offlineOnly: false,
        hasConflict: false,
        remoteModifiedTime: null,
        localSnapshotCount: 0,
      }
    : previewStore.status();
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

  const clearDeleteConfirmTimer = () => {
    if (deleteConfirmTimer !== null) {
      window.clearTimeout(deleteConfirmTimer);
      deleteConfirmTimer = null;
    }
  };

  const wipeSensitiveDom = () => {
    clearDeleteConfirmTimer();
    if (searchDebounceTimer !== null) {
      window.clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    clearDiscardArm();
    activeSearchInput = null;
    activeCancelBtn = null;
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
      toggle.addEventListener('click', () => {
        const shown = input.type === 'password';
        input.type = shown ? 'text' : 'password';
        toggle.classList.toggle('active', shown);
        toggle.setAttribute('aria-pressed', String(shown));
        toggle.title = shown ? `隐藏${label}` : `显示${label}`;
        toggle.innerHTML = shown ? EYE_OFF_ICON_SVG : EYE_ICON_SVG;
      });
      wrap.append(input, toggle);
      return wrap;
    };

    const pw1 = document.createElement('input');
    pw1.className = 'hud-input';
    pw1.type = 'password';
    pw1.placeholder = status.initialized ? '输入主密码…' : '设置主密码（至少 6 位）';
    pw1.setAttribute('aria-label', status.initialized ? '主密码' : '设置主密码');
    pw1.autocomplete = 'new-password';
    const pw1Wrap = wrapAirlockPassword(pw1, status.initialized ? '主密码' : '新主密码');

    const pw2 = document.createElement('input');
    pw2.className = 'hud-input';
    pw2.type = 'password';
    pw2.placeholder = '再次确认主密码';
    pw2.setAttribute('aria-label', '确认主密码');
    pw2.autocomplete = 'new-password';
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
            ? previewStore.unlock(password)
            : previewStore.init(password);
        }
        pw1.value = '';
        pw2.value = '';
        await loadSummaries();
        if (!activeEntry && summaries.length) {
          activeEntry = nativeWindows
            ? await callInvoke<VaultEntry>('cloud_vault_get_entry', { entryId: summaries[0].id })
            : previewStore.getEntry(summaries[0].id);
        }
        succeeded = true;
        onToast?.('密码本已解锁', '云匣');
      } catch (err) {
        errLine.textContent = err instanceof Error ? err.message : String(err);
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
      importBtn.addEventListener('click', async () => {
        const pw = pw1.value;
        if (!pw) {
          errLine.textContent = '请先输入该备份对应的主密码';
          errLine.dataset.tone = 'warn';
          pw1.focus();
          return;
        }
        busy = true;
        setButtonLoading(importBtn, true, '导入中…');
        submitBtn.disabled = true;
        let succeeded = false;
        try {
          status = await callInvoke<VaultPublicStatus>('cloud_vault_import_encrypted', { masterPassword: pw });
          pw1.value = '';
          if (status.unlocked) {
            await loadSummaries();
            if (!activeEntry && summaries.length) {
              activeEntry = await callInvoke<VaultEntry>('cloud_vault_get_entry', { entryId: summaries[0].id });
            }
            succeeded = true;
            onToast?.('已导入并解锁加密备份', '云匣');
          } else {
            setButtonLoading(importBtn, false, '导入加密备份');
            submitBtn.disabled = false;
          }
        } catch (err) {
          errLine.textContent = String(err);
          errLine.dataset.tone = 'err';
          setButtonLoading(importBtn, false, '导入加密备份');
          submitBtn.disabled = false;
          pw1.focus();
        } finally {
          busy = false;
          notifyLockState();
          if (succeeded) render();
        }
      });
      links.append(importBtn);
      box.append(links);
    }

    airlockView.append(box);
    pw1.focus();
  };

  const renderUnlocked = () => {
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
    search.addEventListener('input', () => {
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
        if (busy) return;
        if (!confirmDiscardIfDirty(`card:${item.id}`, card)) return;
        editingMode = false;
        editingDraft = null;
        editorDirty = false;
        const seq = ++entryLoadSeq;
        try {
          const loaded = nativeWindows
            ? await callInvoke<VaultEntry>('cloud_vault_get_entry', { entryId: item.id })
            : previewStore.getEntry(item.id);
          if (seq !== entryLoadSeq) return;
          activeEntry = loaded;
          renderCardsOnly(cardsHost);
          const detail = unlockedView.querySelector('.cvDetailCol') as HTMLElement | null;
          if (detail) renderDetailOnly(detail);
        } catch (err) {
          if (seq !== entryLoadSeq) return;
          onToast?.(String(err), '密码本');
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
    opts?: { secret?: boolean; copyText?: string; copyLabel?: string; openUrl?: boolean },
  ) => {
    if (!value) return;
    const row = document.createElement('div');
    row.className = 'cvFieldRow';

    const lbl = document.createElement('div');
    lbl.className = 'cvFieldLabel';
    lbl.textContent = label;

    const valBox = document.createElement('div');
    valBox.className = 'cvFieldValue';

    let pinnedReveal = false;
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

    if (opts?.secret) {
      const holdBtn = document.createElement('button');
      holdBtn.type = 'button';
      holdBtn.className = 'cfGhostBtn';
      holdBtn.textContent = '按住查看';
      holdBtn.setAttribute('aria-label', `按住查看${label}`);
      const show = () => renderClear();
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
      pinBtn.setAttribute('aria-label', `切换${label}明文显示`);
      pinBtn.setAttribute('aria-pressed', 'false');
      pinBtn.addEventListener('click', () => {
        pinnedReveal = !pinnedReveal;
        pinBtn.setAttribute('aria-pressed', String(pinnedReveal));
        pinBtn.textContent = pinnedReveal ? '遮罩' : '显示';
        if (pinnedReveal) renderClear();
        else renderMasked();
      });
      btns.append(holdBtn, pinBtn);
    }

    if (opts?.openUrl && /^https?:\/\//i.test(value)) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'cfGhostBtn cvInlineIconBtn';
      openBtn.innerHTML = `<span>打开</span>${EXT_LINK_ICON_SVG}`;
      openBtn.title = `在浏览器中打开 ${value}`;
      openBtn.setAttribute('aria-label', `在浏览器中打开 ${label}`);
      openBtn.addEventListener('click', () => {
        if (nativeWindows) void openUrl(value).catch(() => onToast?.('无法打开网址', '密码本'));
        else window.open(value, '_blank', 'noopener,noreferrer');
      });
      btns.append(openBtn);
    }

    const cpBtn = document.createElement('button');
    cpBtn.type = 'button';
    cpBtn.className = 'cfGhostBtn';
    const copyLabel = opts?.copyLabel ?? '复制';
    cpBtn.textContent = copyLabel;
    cpBtn.setAttribute('aria-label', `复制${label}`);
    cpBtn.addEventListener('click', () => void copyPlainText(opts?.copyText ?? value, cpBtn, copyLabel));
    btns.append(cpBtn);

    row.append(lbl, valBox, btns);
    host.append(row);
  };

  const renderDetailOnly = (detailCol: HTMLElement) => {
    clearDeleteConfirmTimer();
    detailCol.innerHTML = '';

    if (status.hasConflict) {
      const conflictBar = document.createElement('div');
      conflictBar.className = 'cnConflictBar';
      const tip = document.createElement('span');
      tip.textContent = '云端密码库已在其他设备更新：';
      const pwInput = document.createElement('input');
      pwInput.className = 'hud-input cvConflictPw';
      pwInput.type = 'password';
      pwInput.placeholder = '输入主密码';
      pwInput.setAttribute('aria-label', '主密码');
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
    kindBadge.innerHTML = `${KIND_ICON_SVG[entry.kind]}<span>${meta.label}</span>`;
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
    delBtn.addEventListener('blur', () => {
      if (armedDelete) disarmDelete();
    });
    delBtn.addEventListener('click', () => {
      if (busy) return;
      if (!armedDelete) {
        armedDelete = true;
        delBtn.textContent = '确认删除';
        delBtn.classList.add('armed');
        clearDeleteConfirmTimer();
        deleteConfirmTimer = window.setTimeout(disarmDelete, 3500);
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
          onToast?.(String(err), '密码本');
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
      addDetailRow(fields, '密码', entry.password, { secret: true });
      addDetailRow(fields, '绑定联系', entry.contact);
    } else if (entry.kind === 'api_key') {
      addDetailRow(fields, '接口地址', entry.baseUrl, { openUrl: true });
      addDetailRow(fields, 'API Key', entry.password, { secret: true });
      addDetailRow(fields, '账号 / 组织', entry.username);
    } else if (entry.kind === 'server') {
      addDetailRow(fields, 'Host / IP', entry.host);
      addDetailRow(fields, '端口', entry.port);
      addDetailRow(fields, '用户名', entry.username);
      addDetailRow(fields, '密码 / 口令', entry.password, { secret: true });
    }
    for (const cf of entry.customFields) {
      addDetailRow(fields, cf.label || '自定义项', cf.value, { secret: cf.secret });
    }
    if (entry.notes) {
      addDetailRow(fields, '备注', entry.notes, { secret: entry.kind === 'note' });
    }
    detailCol.append(fields);
  };

  const renderEditorForm = (detailCol: HTMLElement, existing: VaultEntry | null) => {
    clearDiscardArm();
    const markEditorDirty = () => {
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
      input.spellcheck = false;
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
    pwInput.type = 'text';
    pwInput.value = seed?.password ?? '';
    pwInput.setAttribute('aria-label', kind === 'api_key' ? 'API Key' : '密码');
    pwInput.spellcheck = false;
    pwInput.addEventListener('input', markEditorDirty);
    const genBtn = document.createElement('button');
    genBtn.type = 'button';
    genBtn.className = 'h-btn cvInlineIconBtn';
    genBtn.innerHTML = `${SPARKLE_ICON_SVG}<span>生成</span>`;
    genBtn.setAttribute('aria-expanded', 'false');
    pwRow.append(pwInput, genBtn);
    pwWrap.append(pwFl, pwRow);

    const smartApply = (raw: string) => {
      const parsed = parseSmartPaste(raw, kind);
      let changed = false;
      if (parsed.title && !titleF.input.value.trim()) { titleF.input.value = parsed.title; changed = true; }
      if (parsed.url && !urlF.input.value.trim()) { urlF.input.value = parsed.url; changed = true; }
      if (parsed.baseUrl && !baseUrlF.input.value.trim()) { baseUrlF.input.value = parsed.baseUrl; changed = true; }
      if (parsed.password) { pwInput.value = parsed.password; changed = true; }
      if (changed) markEditorDirty();
    };
    urlF.input.addEventListener('paste', e => {
      const text = e.clipboardData?.getData('text') ?? '';
      if (text) smartApply(text);
    });
    pwInput.addEventListener('paste', e => {
      const text = e.clipboardData?.getData('text') ?? '';
      if (kind === 'api_key' && text.includes('=')) {
        e.preventDefault();
        smartApply(text);
      }
    });

    // Inline generator (no technical bit-count clutter)
    const genBox = document.createElement('div');
    genBox.className = 'cvGenBox';
    genBox.hidden = true;
    const genPreview = document.createElement('div');
    genPreview.className = 'cvGenPreview';
    const entropyFill = document.createElement('i');
    let generatedCandidate = '';

    const refreshGen = () => {
      generatedCandidate = genMode === 'random' ? generateRandomPassword(genOptions) : generatePassphrase(4);
      renderColorizedSecret(genPreview, generatedCandidate);
      const bits = estimateEntropyBits(generatedCandidate);
      entropyFill.style.transform = `scaleX(${Math.min(1, bits / 128)})`;
    };
    genBtn.addEventListener('click', () => {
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
        l.value = cf.label;
        l.addEventListener('input', () => { cf.label = l.value; markEditorDirty(); });
        const v = document.createElement('input');
        v.className = 'hud-input';
        v.placeholder = '字段值';
        v.setAttribute('aria-label', '自定义字段值');
        v.value = cf.value;
        v.addEventListener('input', () => { cf.value = v.value; markEditorDirty(); });
        const rowActs = document.createElement('div');
        rowActs.className = 'cvCustomRowActs';
        const secToggle = document.createElement('button');
        secToggle.type = 'button';
        secToggle.className = 'micro-btn cvCustomIconBtn';
        const syncSecBtn = () => {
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
        btn.innerHTML = `<span>${KIND_ICON_SVG[k]}</span><small>${meta.short}</small>`;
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
          const res = previewStore.upsert(input);
          status = res.status;
          activeEntry = previewStore.getEntry(res.summary.id);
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
        onToast?.(String(err), '密码本');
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
        : previewStore.delete(id);
      activeEntry = null;
      await loadSummaries();
      if (summaries.length) {
        const nextItem = summaries[Math.min(Math.max(0, prevIdx), summaries.length - 1)];
        try {
          activeEntry = nativeWindows
            ? await callInvoke<VaultEntry>('cloud_vault_get_entry', { entryId: nextItem.id })
            : previewStore.getEntry(nextItem.id);
        } catch {
          activeEntry = null;
        }
      }
      notifyLockState();
      onToast?.('已删除', '密码本');
      render();
    } catch (err) {
      onToast?.(String(err), '密码本');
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
      onToast?.(String(err), '密码本');
      if (btn) setButtonLoading(btn, false, idleLabel);
    } finally {
      busy = false;
    }
  };

  const loadSummaries = async () => {
    summaries = nativeWindows
      ? await callInvoke<VaultEntrySummary[]>('cloud_vault_list_summaries')
      : previewStore.listSummaries();
  };

  const handleLock = async (notice?: string) => {
    if (nativeWindows) {
      try {
        status = await callInvoke<VaultPublicStatus>('cloud_vault_lock');
      } catch {
        status.unlocked = false;
      }
    } else {
      status = previewStore.lock();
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
    if (status.unlocked && (editingMode || busy)) return;
    try {
      status = nativeWindows
        ? await callInvoke<VaultPublicStatus>('cloud_vault_status')
        : previewStore.status();
      if (status.unlocked) {
        await loadSummaries();
        if (!activeEntry && summaries.length) {
          activeEntry = nativeWindows
            ? await callInvoke<VaultEntry>('cloud_vault_get_entry', { entryId: summaries[0].id })
            : previewStore.getEntry(summaries[0].id);
        }
      }
      notifyLockState();
      render();
    } catch {
      render();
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

  document.addEventListener('pointerdown', onDocPointerDown);
  container.addEventListener('keydown', onContainerKeyDown);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', onWindowKeyDown);
  }

  render();
  notifyLockState();

  return {
    refresh() {
      void refreshStatus();
    },
    lockNow() {
      if (status.unlocked) void handleLock();
    },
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
        : previewStore.changeMasterPassword(currentPassword, newPassword);
      status = next;
      notifyLockState();
      return { ...status };
    },
    dispose() {
      document.removeEventListener('pointerdown', onDocPointerDown);
      container.removeEventListener('keydown', onContainerKeyDown);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('keydown', onWindowKeyDown);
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
  const settingsDialog = options.dialog ?? document.getElementById('settingsDialog');

  const pwInputs = [curPwInput, newPwInput, confirmPwInput].filter(
    (el): el is HTMLInputElement => Boolean(el),
  );
  const toggleBtns = pwForm
    ? Array.from(pwForm.querySelectorAll<HTMLButtonElement>('.cloudPwToggle'))
    : [];

  let vaultStatus: VaultPublicStatus = options.initialStatus
    ? { ...options.initialStatus }
    : {
        initialized: false,
        unlocked: false,
        entryCount: null,
        idleLockMinutes: 0,
        offlineOnly: false,
        hasConflict: false,
        remoteModifiedTime: null,
        localSnapshotCount: 0,
      };
  let busy = false;

  const setNotice = (message: string, tone: 'ok' | 'warn' | 'err' | '' = '') => {
    if (!statusEl) return;
    statusEl.textContent = message;
    statusEl.dataset.tone = tone;
  };

  const resetToggleButtons = () => {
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

  const renderState = () => {
    const initialized = Boolean(vaultStatus.initialized);
    const unlocked = initialized && Boolean(vaultStatus.unlocked);
    if (uninitCard) uninitCard.hidden = initialized;
    if (lockedCard) lockedCard.hidden = !initialized || unlocked;
    if (pwForm) pwForm.hidden = !unlocked;
    for (const inp of pwInputs) inp.disabled = busy;
    for (const btn of toggleBtns) btn.disabled = busy;
    if (saveBtn) saveBtn.disabled = busy;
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
      if (!target) return;
      const shown = target.type === 'password';
      target.type = shown ? 'text' : 'password';
      btn.classList.toggle('active', shown);
      btn.setAttribute('aria-pressed', String(shown));
      btn.innerHTML = shown ? EYE_OFF_ICON_SVG : EYE_ICON_SVG;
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
      const msg = err instanceof Error ? err.message : String(err);
      setNotice(msg, 'err');
      options.onToast?.(msg, '密码本');
      if (/锁定/.test(msg)) {
        options.onRefreshStatus?.();
      } else if (/当前主密码|主密码错误|解密/.test(msg)) {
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

  settingsDialog?.addEventListener('prepare-settings', onPrepareSettings);
  settingsDialog?.addEventListener('settings-section-changed', onSectionChanged);
  settingsDialog?.addEventListener('close', onDialogClose);

  if (!options.onDirtyChange) {
    registerSectionReset('cloud', () => resetForm(true));
  }

  renderState();

  return {
    syncStatus,
    resetForm,
    isDirty,
    dispose() {
      goInitBtn?.removeEventListener('click', onNavigateClick);
      goUnlockBtn?.removeEventListener('click', onNavigateClick);
      pwForm?.removeEventListener('submit', onSubmit);
      settingsDialog?.removeEventListener('prepare-settings', onPrepareSettings);
      settingsDialog?.removeEventListener('settings-section-changed', onSectionChanged);
      settingsDialog?.removeEventListener('close', onDialogClose);
    },
  };
}
