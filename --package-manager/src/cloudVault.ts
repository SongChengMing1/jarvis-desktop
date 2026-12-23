import { invoke } from '@tauri-apps/api/core';
import type { Settings } from './chat';
import type { HudVisibility } from './preferences';
import { initCloudFiles } from './cloudFiles';
import { initCloudNotes } from './cloudNotes';
import { initCloudSecrets } from './cloudSecrets';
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
  onStatusChange?: (status: CloudStatus, vaultUnlocked?: boolean) => void;
  onToast?: (message: string, title?: string) => void;
  onClose?: () => void;
}

export interface CloudVaultController {
  open(section?: CloudSection): void;
  onVisibilityChange(visibility: HudVisibility): void;
}

export function initCloudVault(options: CloudVaultOptions): CloudVaultController {
  const dialog = document.getElementById('cloudVaultDialog') as HTMLDialogElement | null;
  if (!dialog) {
    return {
      open() {},
      onVisibilityChange() {},
    };
  }

  const closeBtn = document.getElementById('closeCloudVault') as HTMLButtonElement | null;
  const cloudShell = dialog.querySelector<HTMLElement>('.cloudShell');
  const headerAccountBtn = document.getElementById('cloudHeaderAccount') as HTMLButtonElement | null;
  const headerAccountText = document.getElementById('cloudHeaderAccountText');

  const navButtons = Array.from(dialog.querySelectorAll<HTMLButtonElement>('#cloudNav button[data-section]'));
  const railConnDot = document.getElementById('cloudRailConnDot');
  const railFilesCount = document.getElementById('cloudRailFilesCount');
  const railNotesCount = document.getElementById('cloudRailNotesCount');
  const railVaultDot = document.getElementById('cloudRailVaultDot');

  const panes: Record<CloudSection, HTMLElement | null> = {
    connect: document.getElementById('cloudConnectPane'),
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

  const topoFilesCount = document.getElementById('cloudTopoFilesCount');
  const topoNotesCount = document.getElementById('cloudTopoNotesCount');
  const topoVaultState = document.getElementById('cloudTopoVaultState');
  const jumpButtons = Array.from(dialog.querySelectorAll<HTMLButtonElement>('[data-jump-section]'));

  const advancedCreds = document.getElementById('cloudAdvancedCreds') as HTMLDetailsElement | null;
  const credentialBadge = document.getElementById('cloudCredentialBadge');
  const toggleDrawerBtn = document.getElementById('cloudToggleOauthDrawer') as HTMLButtonElement | null;
  const oauthDrawer = document.getElementById('cloudOauthDrawer');
  const oauthFileInput = document.getElementById('cloudOauthFile') as HTMLInputElement | null;
  const clientIdInput = document.getElementById('cloudClientId') as HTMLInputElement | null;
  const clientSecretInput = document.getElementById('cloudClientSecret') as HTMLInputElement | null;
  const saveCustomBtn = document.getElementById('cloudSaveCustomOauth') as HTMLButtonElement | null;
  const clearCustomBtn = document.getElementById('cloudClearCustomOauth') as HTMLButtonElement | null;
  const customStatusEl = document.getElementById('cloudCustomOauthStatus');

  let currentSection: CloudSection = 'connect';
  let status: CloudStatus = defaultCloudStatus(!options.nativeWindows);
  let loaded = false;
  let busy = false;
  let busyOp: '' | 'verify' | 'disconnect' | 'save_custom' | 'clear_custom' = '';
  let connecting = false;
  let vaultUnlocked = false;
  let previewConnectTimer: number | null = null;
  let previewConnectReject: ((reason?: unknown) => void) | null = null;

  const SPINNER_SVG = `<svg class="cvSpinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3.2-6.9"/></svg>`;
  const setBtnSpin = (btn: HTMLButtonElement | null, loading: boolean, loadingText: string, idleText: string) => {
    if (!btn) return;
    if (loading) btn.innerHTML = `${SPINNER_SVG}<span>${loadingText}</span>`;
    else btn.textContent = idleText;
  };

  const setNotice = (message: string, tone: 'ok' | 'warn' | 'err' | '' = '') => {
    if (!authStatusEl) return;
    authStatusEl.textContent = message;
    authStatusEl.dataset.tone = tone;
  };

  const setCustomNotice = (message: string, tone: 'ok' | 'warn' | 'err' | '' = '') => {
    if (!customStatusEl) return;
    customStatusEl.textContent = message;
    customStatusEl.dataset.tone = tone;
  };

  const switchSection = (section: CloudSection) => {
    currentSection = section;
    if (section !== 'notes') cloudShell?.classList.remove('focus-wide');
    for (const btn of navButtons) {
      btn.setAttribute('aria-pressed', String(btn.dataset.section === section));
    }
    for (const [key, pane] of Object.entries(panes) as [CloudSection, HTMLElement | null][]) {
      if (pane) pane.hidden = key !== section;
    }
    if (loaded) {
      if (section === 'files') filesController?.refresh();
      else if (section === 'notes') notesController?.refresh();
      else if (section === 'vault') secretsController?.refresh();
    }
  };

  const updateCounts = (kind: 'files' | 'notes', count: number | null) => {
    if (kind === 'files') {
      const text = count === null ? '' : String(count);
      if (railFilesCount) railFilesCount.textContent = text;
      if (topoFilesCount) topoFilesCount.textContent = count === null ? '—' : `${count} 项`;
    } else {
      const text = count === null ? '' : String(count);
      if (railNotesCount) railNotesCount.textContent = text;
      if (topoNotesCount) topoNotesCount.textContent = count === null ? '—' : `${count} 篇`;
    }
  };

  const filesController = panes.files
    ? initCloudFiles({
        container: panes.files,
        nativeWindows: options.nativeWindows,
        isConnected: () => status.connected,
        onNavigateConnect: () => switchSection('connect'),
        onCountChange: count => updateCounts('files', count),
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
        onCountChange: count => updateCounts('notes', count),
        onToast: options.onToast,
      })
    : null;

  const secretsController = panes.vault
    ? initCloudSecrets({
        container: panes.vault,
        nativeWindows: options.nativeWindows,
        isConnected: () => status.connected,
        onNavigateConnect: () => switchSection('connect'),
        onLockStateChange(unlocked) {
          vaultUnlocked = unlocked;
          if (railVaultDot) railVaultDot.className = unlocked ? 'nav-dot warn' : 'nav-dot off';
          if (topoVaultState) topoVaultState.textContent = unlocked ? '已解锁' : '未解锁';
          options.onStatusChange?.(status, vaultUnlocked);
        },
        onToast: options.onToast,
      })
    : null;

  const renderStatus = () => {
    const connected = status.connected;
    if (headerAccountBtn) headerAccountBtn.classList.toggle('offline', !connected);
    if (headerAccountText) {
      headerAccountText.textContent = connected
        ? (status.accountEmail || 'Google Drive')
        : '未连接';
    }
    if (railConnDot) railConnDot.className = connected ? 'nav-dot ok' : 'nav-dot off';
    if (railVaultDot) railVaultDot.className = vaultUnlocked ? 'nav-dot warn' : 'nav-dot off';
    if (topoVaultState) topoVaultState.textContent = vaultUnlocked ? '已解锁' : '未解锁';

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

    const canConnect = status.credentialSource !== 'unconfigured' && !busy && !connecting;
    if (connectBtn) {
      connectBtn.disabled = !canConnect;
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
      setBtnSpin(saveCustomBtn, busyOp === 'save_custom', '保存中…', '保存自定义凭据');
    }
    if (verifyBtn) {
      verifyBtn.disabled = busy || connecting;
      setBtnSpin(verifyBtn, busyOp === 'verify', '校验中…', '校验空间');
    }
    if (disconnectBtn) {
      disconnectBtn.disabled = busy || connecting;
      setBtnSpin(disconnectBtn, busyOp === 'disconnect', '断开中…', '断开连接');
    }
    if (cancelBtn) cancelBtn.disabled = !connecting;

    if (advancedCreds) {
      if (status.credentialSource === 'unconfigured') {
        advancedCreds.open = true;
      } else if (status.credentialSource === 'builtin' && !oauthDrawer?.hidden) {
        // Keep drawer open if user explicitly opened it.
      } else if (status.credentialSource === 'builtin') {
        advancedCreds.open = false;
      }
    }

    if (status.credentialSource === 'unconfigured' && oauthDrawer) {
      oauthDrawer.hidden = false;
    }

    options.onStatusChange?.(status, vaultUnlocked);
  };

  const refreshStatus = async () => {
    try {
      const next = options.nativeWindows
        ? normalizeCloudStatus(await invoke<CloudStatus>('cloud_get_status'))
        : getPreviewCloudStatus();
      status = next;
      loaded = true;
      renderStatus();
      filesController?.refresh();
      notesController?.refresh();
      secretsController?.refresh();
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
      setNotice('Google Drive 已连接', 'ok');
      options.onToast?.('Google Drive 已连接', '云匣 · ONLINE');
      filesController?.refresh();
      notesController?.refresh();
      secretsController?.refresh();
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
      setNotice('已断开连接', 'warn');
      updateCounts('files', null);
      secretsController?.lockNow();
      filesController?.refresh();
      notesController?.refresh();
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
      setNotice('连接凭据已保存', 'ok');
      options.onToast?.('连接凭据已保存', '云匣');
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
      setNotice('已恢复默认凭据', 'ok');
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
  for (const btn of jumpButtons) {
    btn.addEventListener('click', () => {
      const sec = btn.dataset.jumpSection as CloudSection | undefined;
      if (sec) switchSection(sec);
    });
  }

  headerAccountBtn?.addEventListener('click', () => switchSection('connect'));
  closeBtn?.addEventListener('click', () => {
    if (options.onClose) options.onClose();
    else dialog.close();
  });
  connectBtn?.addEventListener('click', () => void handleConnect());
  cancelBtn?.addEventListener('click', handleCancelAuth);
  verifyBtn?.addEventListener('click', () => void handleVerify());
  disconnectBtn?.addEventListener('click', () => void handleDisconnect());
  toggleDrawerBtn?.addEventListener('click', () => {
    if (oauthDrawer) oauthDrawer.hidden = !oauthDrawer.hidden;
  });
  saveCustomBtn?.addEventListener('click', () => {
    void saveCustomInput({
      clientId: clientIdInput?.value.trim() || undefined,
      clientSecret: clientSecretInput?.value.trim() || undefined,
    });
  });
  clearCustomBtn?.addEventListener('click', () => void handleClearCustom());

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

  switchSection(currentSection);
  renderStatus();

  return {
    open(section?: CloudSection) {
      if (section) switchSection(section);
      if (!options.standalone && !dialog.open && typeof dialog.showModal === 'function') {
        dialog.showModal();
      }
      if (!loaded) {
        void refreshStatus();
      } else {
        renderStatus();
        if (currentSection === 'files') filesController?.refresh();
        else if (currentSection === 'notes') notesController?.refresh();
        else if (currentSection === 'vault') secretsController?.refresh();
      }
    },
    onVisibilityChange(_visibility: HudVisibility) {
      // Password vault stays unlocked across window occlusion/background transitions.
    },
  };
}
