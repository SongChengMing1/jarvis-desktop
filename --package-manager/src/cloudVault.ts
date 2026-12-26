import { invoke } from '@tauri-apps/api/core';
import type { Settings } from './chat';
import { closeContextMenu } from './contextMenu';
import type { HudVisibility } from './preferences';
import { initCloudFiles } from './cloudFiles';
import { initCloudNotes } from './cloudNotes';
import {
  initCloudSecrets,
  initVaultMasterPasswordSettings,
  type VaultMasterPasswordSettingsController,
} from './cloudSecrets';
import { formatUserFacingVaultError } from './cloudSecretsState';
import { registerSectionReset, setSectionDirty } from './settings';
import {
  clearPreviewCustomOAuth,
  connectPreviewCloudDrive,
  defaultCloudStatus,
  disconnectPreviewCloudDrive,
  getPreviewCloudStatus,
  normalizeCloudStatus,
  resolveCustomOAuthInput,
  savePreviewCustomOAuth,
  type CloudSection,
  type CloudStatus,
  type CustomOAuthInput,
} from './cloudVaultState';

export interface CloudVaultOptions {
  nativeWindows: boolean;
  standalone?: boolean;
  getModels?: () => Settings[];
  onOpenAiSettings?: () => void;
  onOpenCloudSettings?: () => void;
  onOpenCloudSecrets?: () => void;
  onStatusChange?: (status: CloudStatus, vaultUnlocked?: boolean) => void;
  onToast?: (message: string, title?: string) => void;
  onClose?: () => void;
}

export interface CloudVaultController {
  open(section?: CloudSection): void;
  ensureLoaded(): void;
  refreshActive(): void;
  onLeaveCloud(): void;
  onWindowHidden(): void;
  onVisibilityChange(visibility: HudVisibility): void;
}

export function initCloudVault(options: CloudVaultOptions): CloudVaultController {
  const dialog = document.getElementById('cloudVaultDialog') as HTMLDialogElement | null;
  if (!dialog) {
    return {
      open() {},
      ensureLoaded() {},
      refreshActive() {},
      onLeaveCloud() {},
      onWindowHidden() {},
      onVisibilityChange() {},
    };
  }

  const cloudShell = dialog.querySelector<HTMLElement>('.cloudShell');
  const navButtons = Array.from(dialog.querySelectorAll<HTMLButtonElement>('#cloudNav button[data-section]'));

  const panes: Record<CloudSection, HTMLElement | null> = {
    files: document.getElementById('cloudFilesPane'),
    notes: document.getElementById('cloudNotesPane'),
    vault: document.getElementById('cloudSecretsPane'),
  };

  const heroConnected = document.getElementById('cloudHeroConnected');
  const heroOffline = document.getElementById('cloudHeroOffline');
  const heroConnecting = document.getElementById('cloudHeroConnecting');
  const accountEmailEl = document.getElementById('cloudAccountEmail');

  const connectBtn = document.getElementById('cloudConnectBtn') as HTMLButtonElement | null;
  const cancelBtn = document.getElementById('cloudCancelAuthBtn') as HTMLButtonElement | null;
  const verifyBtn = document.getElementById('cloudVerifyBtn') as HTMLButtonElement | null;
  const disconnectBtn = document.getElementById('cloudDisconnectBtn') as HTMLButtonElement | null;
  const authStatusEl = document.getElementById('cloudAuthStatus');

  const advancedCreds = document.getElementById('cloudAdvancedCreds') as HTMLDetailsElement | null;
  const credentialBadge = document.getElementById('cloudCredentialBadge');
  const toggleDrawerBtn = document.getElementById('cloudToggleOauthDrawer') as HTMLButtonElement | null;
  const oauthDrawer = document.getElementById('cloudOauthDrawer');
  const credBar = document.querySelector<HTMLElement>('.cloudCredBar');
  const oauthFileInput = document.getElementById('cloudOauthFile') as HTMLInputElement | null;
  const clientIdInput = document.getElementById('cloudClientId') as HTMLInputElement | null;
  const clientSecretInput = document.getElementById('cloudClientSecret') as HTMLInputElement | null;
  const saveCustomBtn = document.getElementById('cloudSaveCustomOauth') as HTMLButtonElement | null;
  const clearCustomBtn = document.getElementById('cloudClearCustomOauth') as HTMLButtonElement | null;
  const customStatusEl = document.getElementById('cloudCustomOauthStatus');

  let currentSection: CloudSection = 'files';
  let status: CloudStatus = defaultCloudStatus(!options.nativeWindows);
  let loaded = false;
  let busy = false;
  let busyOp: '' | 'verify' | 'disconnect' | 'save_custom' | 'clear_custom' = '';
  let connecting = false;
  let vaultUnlocked = false;
  let vaultPwDirty = false;
  let vaultPwSettings: VaultMasterPasswordSettingsController | null = null;
  let previewConnectTimer: number | null = null;
  let previewConnectReject: ((reason?: unknown) => void) | null = null;
  const SECTION_REFRESH_COOLDOWN_MS = 30_000;
  const lastSectionRefreshAt: Record<CloudSection, number> = { files: 0, notes: 0, vault: 0 };

  const resetSectionCooldowns = () => {
    lastSectionRefreshAt.files = 0;
    lastSectionRefreshAt.notes = 0;
    lastSectionRefreshAt.vault = 0;
  };

  const refreshSection = (section: CloudSection, force = false) => {
    const now = Date.now();
    if (!force && lastSectionRefreshAt[section] && now - lastSectionRefreshAt[section] < SECTION_REFRESH_COOLDOWN_MS) {
      return;
    }
    lastSectionRefreshAt[section] = now;
    if (section === 'files') filesController?.refresh();
    else if (section === 'notes') notesController?.refresh();
    else if (section === 'vault') secretsController?.refresh();
  };

  const SPINNER_SVG = `<svg class="cvSpinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3.2-6.9"/></svg>`;
  const CHEVRON_DOWN_SVG = `<svg class="cvChevron" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`;
  const CHEVRON_UP_SVG = `<svg class="cvChevron" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="18 15 12 9 6 15"/></svg>`;
  const setBtnSpin = (btn: HTMLButtonElement | null, loading: boolean, loadingText: string, idleText: string) => {
    if (!btn) return;
    if (loading) {
      btn.innerHTML = '';
      const spin = document.createElement('span');
      spin.innerHTML = SPINNER_SVG;
      const lbl = document.createElement('span');
      lbl.textContent = loadingText;
      btn.append(spin, lbl);
    } else {
      btn.textContent = idleText;
    }
  };

  const setNotice = (message: string, tone: 'ok' | 'warn' | 'err' | '' = '') => {
    if (!authStatusEl) return;
    authStatusEl.textContent = message ? formatUserFacingVaultError(message) : '';
    authStatusEl.dataset.tone = tone;
  };

  const setCustomNotice = (message: string, tone: 'ok' | 'warn' | 'err' | '' = '') => {
    if (!customStatusEl) return;
    customStatusEl.textContent = message ? formatUserFacingVaultError(message) : '';
    customStatusEl.dataset.tone = tone;
  };

  const syncDrawerToggleLabel = () => {
    if (!toggleDrawerBtn || !oauthDrawer) return;
    const expanded = !oauthDrawer.hidden;
    credBar?.classList.toggle('drawer-open', expanded);
    toggleDrawerBtn.setAttribute('aria-expanded', String(expanded));
    toggleDrawerBtn.setAttribute('aria-controls', 'cloudOauthDrawer');
    toggleDrawerBtn.innerHTML = expanded
      ? `<span>收起填写</span>${CHEVRON_UP_SVG}`
      : `<span>手动填写</span>${CHEVRON_DOWN_SVG}`;
  };

  const isOauthDraftDirty = () => Boolean(
    oauthDrawer && !oauthDrawer.hidden && (
      (clientIdInput?.value.trim().length ?? 0) > 0
      || (clientSecretInput?.value.trim().length ?? 0) > 0
    ),
  );

  const syncCloudDirty = () => {
    setSectionDirty('cloud', vaultPwDirty || isOauthDraftDirty());
  };

  const resetCloudSection = () => {
    vaultPwSettings?.resetForm(true);
    if (clientIdInput) clientIdInput.value = '';
    if (clientSecretInput) clientSecretInput.value = '';
    setCustomNotice('');
    vaultPwDirty = false;
    setSectionDirty('cloud', false);
  };

  registerSectionReset('cloud', resetCloudSection);

  const openCloudSettings = () => {
    options.onOpenCloudSettings?.();
  };

  const openCloudSecrets = () => {
    if (options.onOpenCloudSecrets) {
      options.onOpenCloudSecrets();
      return;
    }
    switchSection('vault');
    if (!options.standalone && !dialog.open && typeof dialog.showModal === 'function') {
      dialog.showModal();
    }
  };

  const switchSection = (section: CloudSection) => {
    closeContextMenu({ restoreFocus: false });
    const prevSection = currentSection;
    currentSection = section;
    if (prevSection === 'vault' && section !== 'vault') {
      secretsController?.onLeaveView();
    }
    if (section !== 'notes') cloudShell?.classList.remove('focus-wide');
    for (const btn of navButtons) {
      btn.setAttribute('aria-pressed', String(btn.dataset.section === section));
    }
    for (const [key, pane] of Object.entries(panes) as [CloudSection, HTMLElement | null][]) {
      if (pane) pane.hidden = key !== section;
    }
    if (loaded) {
      refreshSection(section);
    }
  };

  const filesController = panes.files
    ? initCloudFiles({
        container: panes.files,
        nativeWindows: options.nativeWindows,
        isConnected: () => status.connected,
        onNavigateConnect: openCloudSettings,
        onToast: options.onToast,
      })
    : null;

  const notesController = panes.notes
    ? initCloudNotes({
        container: panes.notes,
        nativeWindows: options.nativeWindows,
        isConnected: () => status.connected,
        getModels: options.getModels,
        onOpenAiSettings: options.onOpenAiSettings
          ? () => {
              options.onOpenAiSettings?.();
            }
          : undefined,
        onToggleFocusWide: () => Boolean(cloudShell?.classList.toggle('focus-wide')),
        onToast: options.onToast,
      })
    : null;

  const secretsController = panes.vault
    ? initCloudSecrets({
        container: panes.vault,
        nativeWindows: options.nativeWindows,
        isConnected: () => status.connected,
        onNavigateConnect: openCloudSettings,
        onLockStateChange(unlocked) {
          vaultUnlocked = unlocked;
          options.onStatusChange?.(status, vaultUnlocked);
        },
        onStatusChange(vaultStatus) {
          vaultPwSettings?.syncStatus(vaultStatus);
        },
        onToast: options.onToast,
      })
    : null;

  vaultPwSettings = initVaultMasterPasswordSettings({
    initialStatus: secretsController?.getStatus(),
    onNavigateVault: openCloudSecrets,
    onRefreshStatus: () => secretsController?.refresh(),
    onChangeMasterPassword: (currentPassword, newPassword) => {
      if (!secretsController) return Promise.reject(new Error('密码本未就绪'));
      return secretsController.changeMasterPassword(currentPassword, newPassword);
    },
    onSetSecurityPrefs: (idleLockMinutes, lockOnHide) => {
      if (!secretsController) return Promise.reject(new Error('密码本未就绪'));
      return secretsController.setSecurityPrefs(idleLockMinutes, lockOnHide);
    },
    onToast: options.onToast,
    onDirtyChange(dirty) {
      vaultPwDirty = dirty;
      syncCloudDirty();
    },
  });

  const renderStatus = () => {
    const connected = status.connected;

    if (heroConnected) heroConnected.hidden = !connected || connecting;
    if (heroOffline) heroOffline.hidden = connected || connecting;
    if (heroConnecting) heroConnecting.hidden = !connecting;
    if (accountEmailEl) accountEmailEl.textContent = status.accountEmail || 'Google Drive';

    if (credentialBadge) {
      if (status.credentialSource === 'custom') {
        credentialBadge.textContent = '已配置';
        credentialBadge.className = 'badge shield';
      } else if (status.credentialSource === 'builtin') {
        credentialBadge.textContent = '使用默认';
        credentialBadge.className = 'badge live';
      } else {
        credentialBadge.textContent = '未配置';
        credentialBadge.className = 'badge cost';
      }
    }

    if (connectBtn) {
      connectBtn.disabled = busy || connecting;
      connectBtn.textContent = status.credentialSource === 'unconfigured'
        ? '请先配置连接凭据'
        : options.nativeWindows
          ? '连接 Google Drive'
          : '连接 Google Drive（预览）';
    }
    if (clearCustomBtn) {
      clearCustomBtn.hidden = status.credentialSource !== 'custom';
      clearCustomBtn.disabled = busy || connecting;
      setBtnSpin(clearCustomBtn, busyOp === 'clear_custom', '恢复中…', '恢复默认');
    }
    if (saveCustomBtn) {
      saveCustomBtn.disabled = busy || connecting;
      setBtnSpin(saveCustomBtn, busyOp === 'save_custom', '保存中…', '保存凭据');
    }
    if (verifyBtn) {
      verifyBtn.disabled = busy || connecting;
      setBtnSpin(verifyBtn, busyOp === 'verify', '校验中…', '校验');
    }
    if (disconnectBtn) {
      disconnectBtn.disabled = busy || connecting;
      setBtnSpin(disconnectBtn, busyOp === 'disconnect', '断开中…', '断开');
    }
    if (cancelBtn) cancelBtn.disabled = !connecting;

    syncDrawerToggleLabel();
    options.onStatusChange?.(status, vaultUnlocked);
  };

  const refreshStatus = async (scope: 'status-only' | 'active-section' = 'active-section') => {
    try {
      const next = options.nativeWindows
        ? normalizeCloudStatus(await invoke<CloudStatus>('cloud_get_status'))
        : getPreviewCloudStatus();
      status = next;
      loaded = true;
      renderStatus();
      if (scope === 'status-only') {
        secretsController?.refresh();
      } else {
        refreshSection(currentSection, true);
      }
    } catch (err) {
      setNotice(String(err), 'err');
      renderStatus();
    }
  };

  const handleConnect = async () => {
    if (busy || connecting) return;
    if (status.credentialSource === 'unconfigured') {
      if (advancedCreds) advancedCreds.open = true;
      if (oauthDrawer) oauthDrawer.hidden = false;
      syncDrawerToggleLabel();
      setNotice('请先导入 credentials.json 或填写 Client ID / Secret。', 'warn');
      return;
    }
    connecting = true;
    busy = true;
    setNotice('');
    renderStatus();
    try {
      let next: CloudStatus;
      if (options.nativeWindows) {
        next = normalizeCloudStatus(await invoke<CloudStatus>('cloud_connect_google_drive'));
      } else {
        await new Promise<void>((resolve, reject) => {
          previewConnectReject = reject;
          previewConnectTimer = window.setTimeout(() => {
            previewConnectTimer = null;
            previewConnectReject = null;
            resolve();
          }, 700);
        });
        next = connectPreviewCloudDrive();
      }
      status = next;
      resetSectionCooldowns();
      setNotice('Google Drive 已连接', 'ok');
      options.onToast?.('Google Drive 已连接', '云匣');
      if (!dialog.hidden) refreshSection(currentSection, true);
      else secretsController?.refresh();
    } catch (err) {
      const msg = String(err);
      setNotice(msg, msg.includes('取消') ? 'warn' : 'err');
    } finally {
      connecting = false;
      busy = false;
      renderStatus();
    }
  };

  const handleCancelAuth = () => {
    if (!connecting) return;
    if (options.nativeWindows) {
      void invoke('cloud_cancel_oauth').catch(() => {});
    } else if (previewConnectTimer !== null) {
      window.clearTimeout(previewConnectTimer);
      previewConnectTimer = null;
      previewConnectReject?.('已取消授权');
      previewConnectReject = null;
    }
  };

  const handleVerify = async () => {
    if (busy || connecting || !status.connected) return;
    busy = true;
    busyOp = 'verify';
    setNotice('正在校验云端空间…');
    renderStatus();
    try {
      const next = options.nativeWindows
        ? normalizeCloudStatus(await invoke<CloudStatus>('cloud_ensure_workspace'))
        : connectPreviewCloudDrive();
      status = next;
      setNotice('云端空间正常', 'ok');
      options.onToast?.('云端空间校验正常', '云匣');
    } catch (err) {
      setNotice(String(err), 'err');
    } finally {
      busy = false;
      busyOp = '';
      renderStatus();
    }
  };

  const handleDisconnect = async () => {
    if (busy || connecting || !status.connected) return;
    busy = true;
    busyOp = 'disconnect';
    renderStatus();
    try {
      const next = options.nativeWindows
        ? normalizeCloudStatus(await invoke<CloudStatus>('cloud_disconnect_google_drive'))
        : disconnectPreviewCloudDrive();
      status = next;
      resetSectionCooldowns();
      setNotice('已断开连接', 'warn');
      secretsController?.lockNow();
      if (!dialog.hidden) refreshSection(currentSection, true);
    } catch (err) {
      setNotice(String(err), 'err');
    } finally {
      busy = false;
      busyOp = '';
      renderStatus();
    }
  };

  const saveCustomInput = async (input: CustomOAuthInput) => {
    try {
      resolveCustomOAuthInput(input);
    } catch (err) {
      setCustomNotice(err instanceof Error ? err.message : String(err), 'err');
      return;
    }
    const wasConnected = status.connected;
    busy = true;
    busyOp = 'save_custom';
    renderStatus();
    try {
      const next = options.nativeWindows
        ? normalizeCloudStatus(await invoke<CloudStatus>('cloud_save_custom_oauth', { input }))
        : savePreviewCustomOAuth(input);
      status = next;
      if (clientSecretInput) clientSecretInput.value = '';
      if (oauthDrawer) oauthDrawer.hidden = true;
      setCustomNotice('');
      syncCloudDirty();
      setNotice('连接凭据已保存', 'ok');
      options.onToast?.('连接凭据已保存', '云匣');
      if (wasConnected && !status.connected) {
        resetSectionCooldowns();
        secretsController?.lockNow();
        if (!dialog.hidden) refreshSection(currentSection, true);
      }
    } catch (err) {
      setCustomNotice(String(err), 'err');
    } finally {
      busy = false;
      busyOp = '';
      renderStatus();
    }
  };

  const handleClearCustom = async () => {
    if (busy || connecting) return;
    const wasConnected = status.connected;
    busy = true;
    busyOp = 'clear_custom';
    renderStatus();
    try {
      const next = options.nativeWindows
        ? normalizeCloudStatus(await invoke<CloudStatus>('cloud_clear_custom_oauth'))
        : clearPreviewCustomOAuth();
      status = next;
      if (clientIdInput) clientIdInput.value = '';
      if (clientSecretInput) clientSecretInput.value = '';
      setCustomNotice('');
      syncCloudDirty();
      setNotice('已恢复默认凭据', 'ok');
      if (wasConnected && !status.connected) {
        resetSectionCooldowns();
        secretsController?.lockNow();
        if (!dialog.hidden) refreshSection(currentSection, true);
      }
    } catch (err) {
      setCustomNotice(String(err), 'err');
    } finally {
      busy = false;
      busyOp = '';
      renderStatus();
    }
  };

  for (const btn of navButtons) {
    btn.addEventListener('click', () => {
      const sec = btn.dataset.section as CloudSection | undefined;
      if (sec) switchSection(sec);
    });
  }

  connectBtn?.addEventListener('click', () => void handleConnect());
  cancelBtn?.addEventListener('click', handleCancelAuth);
  verifyBtn?.addEventListener('click', () => void handleVerify());
  disconnectBtn?.addEventListener('click', () => void handleDisconnect());
  toggleDrawerBtn?.addEventListener('click', () => {
    if (oauthDrawer) {
      oauthDrawer.hidden = !oauthDrawer.hidden;
      syncDrawerToggleLabel();
      syncCloudDirty();
    }
  });
  clientIdInput?.addEventListener('input', syncCloudDirty);
  clientSecretInput?.addEventListener('input', syncCloudDirty);
  saveCustomBtn?.addEventListener('click', () => {
    void saveCustomInput({
      clientId: clientIdInput?.value.trim() || undefined,
      clientSecret: clientSecretInput?.value.trim() || undefined,
    });
  });
  clearCustomBtn?.addEventListener('click', () => void handleClearCustom());

  const oauthImportLabel = document.querySelector<HTMLElement>('label[for="cloudOauthFile"]');
  oauthImportLabel?.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      oauthFileInput?.click();
    }
  });
  const oauthImportBtn = document.getElementById('cloudImportOauthBtn') as HTMLButtonElement | null;
  oauthImportBtn?.addEventListener('click', () => oauthFileInput?.click());

  oauthFileInput?.addEventListener('change', async () => {
    const file = oauthFileInput.files?.[0];
    if (!file) return;
    if (file.size > 64 * 1024) {
      setNotice('所选文件过大，请确认是 credentials.json', 'err');
      oauthFileInput.value = '';
      return;
    }
    try {
      const rawJson = await file.text();
      await saveCustomInput({ rawJson });
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      oauthFileInput.value = '';
    }
  });

  dialog.addEventListener('close', () => {
    if (connecting) handleCancelAuth();
    // Password vault intentionally stays unlocked until app/PC restart or explicit manual lock.
  });

  const settingsDialog = document.getElementById('settingsDialog');
  const clearOauthDraft = () => {
    if (clientIdInput) clientIdInput.value = '';
    if (clientSecretInput) clientSecretInput.value = '';
    setCustomNotice('');
    syncCloudDirty();
  };
  settingsDialog?.addEventListener('prepare-settings', clearOauthDraft);
  settingsDialog?.addEventListener('close', clearOauthDraft);

  switchSection(currentSection);
  renderStatus();

  return {
    open(section?: CloudSection) {
      const switched = Boolean(section);
      if (section) switchSection(section);
      if (!options.standalone && !dialog.open && typeof dialog.showModal === 'function') {
        dialog.showModal();
      }
      if (!loaded) {
        void refreshStatus('active-section');
      } else {
        renderStatus();
        if (!switched) {
          refreshSection(currentSection);
        }
      }
    },
    ensureLoaded() {
      if (!loaded) {
        void refreshStatus('status-only');
      } else {
        renderStatus();
        secretsController?.refresh();
      }
    },
    refreshActive() {
      if (!loaded) void refreshStatus('active-section');
      else refreshSection(currentSection, true);
    },
    onLeaveCloud() {
      secretsController?.onLeaveView();
    },
    onWindowHidden() {
      secretsController?.onWindowHidden();
    },
    onVisibilityChange(_visibility: HudVisibility) {
      // Managed via onWindowHidden() and backend lock_on_hide / session events.
    },
  };
}
