import { invoke } from '@tauri-apps/api/core';
import {
  closeContextMenu,
  copyTextWithToast,
  registerContextMenuProvider,
  type ContextMenuEntry,
} from './contextMenu.ts';
import { APP_FALLBACK_VERSION, formatVersionBadge } from './diagnostics.ts';
import { flashSettingsSync } from './settings.ts';
import {
  createMockReleaseInfo,
  defaultUpdaterPreferences,
  evaluateUpdateSnapshot,
  formatAssetSize,
  formatPublishedDate,
  formatUpdateSummaryText,
  isTrustedReleaseUrl,
  loadPreviewUpdaterPrefs,
  savePreviewUpdaterPrefs,
  type PreviewStorageLike,
  type UpdateReleaseInfo,
  type UpdateStatusSnapshot,
} from './updaterState.ts';

export interface UpdaterControllerOptions {
  nativeWindows: boolean;
  toast: (message: string) => void;
  invokeFn?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  storage?: PreviewStorageLike | null;
  mockRelease?: UpdateReleaseInfo | null;
  autoCheckDelayMs?: number;
  previewCheckDelayMs?: number;
}

export interface UpdaterController {
  checkManual(): Promise<void>;
  openDialog(): void;
  syncSettingsUi(): void;
  getSnapshot(): UpdateStatusSnapshot;
  dispose(): void;
}

const DEFAULT_AUTO_DELAY_MS = 8_000;
const DEFAULT_PREVIEW_DELAY_MS = 320;

export function initUpdater(options: UpdaterControllerOptions): UpdaterController {
  const {
    nativeWindows,
    toast,
    invokeFn,
    storage,
    autoCheckDelayMs = DEFAULT_AUTO_DELAY_MS,
    previewCheckDelayMs = DEFAULT_PREVIEW_DELAY_MS,
  } = options;
  const callInvoke = invokeFn ?? invoke;

  const mockFromQuery = (() => {
    if (options.mockRelease !== undefined) return options.mockRelease;
    if (nativeWindows) return null;
    try {
      const search = typeof window !== 'undefined' ? window.location?.search ?? '' : '';
      return new URLSearchParams(search).get('mockUpdate') === '1' ? createMockReleaseInfo() : null;
    } catch {
      return null;
    }
  })();

  const settingsNavBtn = document.getElementById('openSettings') as HTMLButtonElement | null;
  const settingsNavDot = document.getElementById('settingsNavDot');
  const desktopSectionDot = document.getElementById('desktopSectionDot');

  const bannerEl = document.getElementById('updateBanner');
  const bannerVerEl = document.getElementById('updateBannerVer');
  const bannerPreTagEl = document.getElementById('updateBannerPreTag');
  const bannerOpenBtn = document.getElementById('updateBannerOpenBtn') as HTMLButtonElement | null;
  const bannerSnoozeBtn = document.getElementById('updateBannerSnoozeBtn') as HTMLButtonElement | null;
  const bannerDismissBtn = document.getElementById('updateBannerDismissBtn') as HTMLButtonElement | null;

  const dialogEl = document.getElementById('updateDialog') as HTMLDialogElement | null;
  const dialogCloseBtn = document.getElementById('updateDialogCloseBtn') as HTMLButtonElement | null;
  const dialogCurVerEl = document.getElementById('updateDialogCurVer');
  const dialogNewVerEl = document.getElementById('updateDialogNewVer');
  const dialogPreTagEl = document.getElementById('updateDialogPreTag');
  const dialogMetaEl = document.getElementById('updateDialogMeta');
  const dialogNotesEl = document.getElementById('updateDialogNotes');
  const dialogSkipBtn = document.getElementById('updateDialogSkipBtn') as HTMLButtonElement | null;
  const dialogSnoozeBtn = document.getElementById('updateDialogSnoozeBtn') as HTMLButtonElement | null;
  const dialogDownloadBtn = document.getElementById('updateDialogDownloadBtn') as HTMLButtonElement | null;

  const versionBadgeEl = document.getElementById('appVersionBadge');
  const summaryEl = document.getElementById('updateStatusSummary');
  const openDialogBtn = document.getElementById('openUpdateDialogBtn') as HTMLButtonElement | null;
  const checkBtn = document.getElementById('checkUpdateBtn') as HTMLButtonElement | null;
  const autoCheckInput = document.getElementById('prefUpdateAutoCheck') as HTMLInputElement | null;
  const prereleaseInput = document.getElementById('prefUpdatePrerelease') as HTMLInputElement | null;

  let previewPrefs = nativeWindows ? defaultUpdaterPreferences() : loadPreviewUpdaterPrefs(storage);
  let previewLastChecked: number | null = null;
  let snapshot: UpdateStatusSnapshot = evaluateUpdateSnapshot({
    currentVersion: APP_FALLBACK_VERSION,
    preferences: previewPrefs,
    candidate: null,
    lastCheckedAtUnix: null,
    fromCache: true,
  });

  let checking = false;
  let sessionBannerDismissed = false;
  let dialogOpener: HTMLElement | null = null;
  let autoTimer: number | null = null;
  let disposed = false;

  const restoreOpenerFocus = () => {
    const opener = dialogOpener;
    dialogOpener = null;
    if (opener && typeof opener.focus === 'function') {
      const connected = 'isConnected' in opener ? opener.isConnected !== false : true;
      if (connected) {
        try { opener.focus(); } catch { /* ignore */ }
      }
    }
  };

  const renderUi = () => {
    const hasUpdate = snapshot.state === 'updateAvailable' && Boolean(snapshot.latest);
    const latest = snapshot.latest;
    const showNavDot = hasUpdate && !snapshot.isSkipped;
    const showBanner = hasUpdate && snapshot.shouldNotifyBanner && !sessionBannerDismissed;

    if (versionBadgeEl && snapshot.currentVersion) {
      versionBadgeEl.textContent = formatVersionBadge(snapshot.currentVersion);
    }

    if (settingsNavDot) {
      settingsNavDot.hidden = !showNavDot;
      settingsNavDot.dataset.state = showNavDot ? 'available' : 'idle';
    }
    if (desktopSectionDot) {
      desktopSectionDot.hidden = !showNavDot;
      desktopSectionDot.dataset.state = showNavDot ? 'available' : 'idle';
    }
    if (settingsNavBtn) {
      settingsNavBtn.setAttribute(
        'aria-label',
        showNavDot && latest ? `设置（发现新版本 v${latest.version}）` : '设置',
      );
    }

    if (bannerEl) {
      bannerEl.hidden = !showBanner;
      if (showBanner && latest) {
        if (bannerVerEl) bannerVerEl.textContent = `v${latest.version}`;
        if (bannerPreTagEl) bannerPreTagEl.hidden = !latest.isPrerelease;
      }
    }

    if (summaryEl) {
      if (checking) {
        summaryEl.textContent = '正在检查更新…';
        summaryEl.dataset.tone = '';
      } else if (!nativeWindows && snapshot.state === 'upToDate' && !mockFromQuery) {
        summaryEl.textContent = '当前为最新版本 · 预览模式';
        summaryEl.dataset.tone = 'ok';
      } else {
        summaryEl.textContent = formatUpdateSummaryText(snapshot);
        summaryEl.dataset.tone = snapshot.state === 'error'
          ? 'warn'
          : hasUpdate
            ? 'accent'
            : snapshot.state === 'upToDate'
              ? 'ok'
              : '';
      }
    }

    if (openDialogBtn) {
      openDialogBtn.hidden = !hasUpdate;
      openDialogBtn.disabled = checking;
    }

    if (checkBtn) {
      checkBtn.disabled = checking;
      checkBtn.setAttribute('aria-busy', String(checking));
      checkBtn.textContent = checking ? '检查中…' : '检查更新';
    }

    if (autoCheckInput) {
      autoCheckInput.checked = snapshot.preferences.autoCheck;
    }
    if (prereleaseInput) {
      prereleaseInput.checked = snapshot.effectiveIncludePrerelease;
    }
  };

  const populateDialog = () => {
    const latest = snapshot.latest;
    if (!dialogEl || !latest) return;
    if (dialogCurVerEl) dialogCurVerEl.textContent = formatVersionBadge(snapshot.currentVersion);
    if (dialogNewVerEl) dialogNewVerEl.textContent = formatVersionBadge(latest.version);
    if (dialogPreTagEl) dialogPreTagEl.hidden = !latest.isPrerelease;

    if (dialogMetaEl) {
      const parts: string[] = [];
      const dateText = formatPublishedDate(latest.publishedAt);
      if (dateText) parts.push(`发布于 ${dateText}`);
      const sizeText = formatAssetSize(latest.installerAssetSize);
      if (sizeText) parts.push(`Windows x64 · ${sizeText}`);
      dialogMetaEl.textContent = parts.join(' · ');
      dialogMetaEl.hidden = parts.length === 0;
    }

    if (dialogNotesEl) {
      dialogNotesEl.innerHTML = '';
      const lines = latest.notes.length
        ? latest.notes
        : ['本次发布包含体验优化与问题修复，详见 GitHub 发布说明。'];
      const list = document.createElement('ul');
      list.className = 'update-notes-list';
      for (const line of lines) {
        const li = document.createElement('li');
        li.textContent = line;
        list.append(li);
      }
      dialogNotesEl.append(list);
    }

    if (dialogSkipBtn) {
      dialogSkipBtn.disabled = snapshot.isSkipped;
      dialogSkipBtn.textContent = snapshot.isSkipped ? '已跳过此版本' : '跳过此版本';
    }
  };

  const openDialog = () => {
    if (!dialogEl || !snapshot.latest) return;
    populateDialog();
    dialogOpener = (typeof document !== 'undefined' ? document.activeElement : null) as HTMLElement | null;
    if (!dialogEl.open && typeof dialogEl.showModal === 'function') {
      dialogEl.showModal();
    } else {
      dialogEl.setAttribute('open', '');
    }
    if (dialogDownloadBtn && !dialogDownloadBtn.disabled && typeof dialogDownloadBtn.focus === 'function') {
      dialogDownloadBtn.focus();
    }
  };

  const closeDialog = () => {
    if (!dialogEl) return;
    closeContextMenu({ restoreFocus: false });
    if (typeof dialogEl.close === 'function' && dialogEl.open) {
      dialogEl.close();
    } else {
      dialogEl.removeAttribute('open');
      restoreOpenerFocus();
    }
  };

  const runCheck = async (manual: boolean) => {
    if (checking || disposed) return;
    checking = true;
    if (manual) renderUi();

    try {
      if (nativeWindows) {
        const next = await callInvoke<UpdateStatusSnapshot>('check_for_updates', { manual });
        if (disposed) return;
        // Silent auto-check failures must not overwrite healthy state or pop errors.
        if (!manual && next.state === 'error') {
          return;
        }
        snapshot = next;
        if (manual && next.state === 'updateAvailable') {
          sessionBannerDismissed = false;
        }
      } else {
        if (previewCheckDelayMs > 0) {
          await new Promise<void>(resolve => window.setTimeout(resolve, previewCheckDelayMs));
        }
        if (disposed) return;
        previewLastChecked = Math.floor(Date.now() / 1000);
        snapshot = evaluateUpdateSnapshot({
          currentVersion: APP_FALLBACK_VERSION,
          preferences: previewPrefs,
          candidate: mockFromQuery,
          lastCheckedAtUnix: previewLastChecked,
          fromCache: false,
        });
        if (manual && snapshot.state === 'updateAvailable') {
          sessionBannerDismissed = false;
        }
      }
    } catch (err) {
      if (disposed) return;
      if (manual) {
        snapshot = {
          ...snapshot,
          state: 'error',
          errorKind: 'offline',
          errorMessage: err instanceof Error ? err.message : (typeof err === 'string' ? err : '无法连接更新服务，请检查网络连接'),
        };
      }
    } finally {
      checking = false;
      if (!disposed) renderUi();
    }
  };

  const handleSnooze = async () => {
    try {
      if (nativeWindows) {
        snapshot = await callInvoke<UpdateStatusSnapshot>('snooze_update', { hours: 24 });
      } else {
        const until = Math.floor(Date.now() / 1000) + 24 * 3600;
        previewPrefs = savePreviewUpdaterPrefs({ ...previewPrefs, snoozeUntilUnix: until }, storage);
        snapshot = evaluateUpdateSnapshot({
          currentVersion: APP_FALLBACK_VERSION,
          preferences: previewPrefs,
          candidate: mockFromQuery,
          lastCheckedAtUnix: previewLastChecked,
          fromCache: true,
        });
      }
      sessionBannerDismissed = true;
      closeDialog();
      renderUi();
    } catch (err) {
      toast(String(err));
    }
  };

  const handleSkip = async () => {
    const ver = snapshot.latest?.version;
    if (!ver) return;
    try {
      if (nativeWindows) {
        snapshot = await callInvoke<UpdateStatusSnapshot>('skip_update_version', { version: ver });
      } else {
        previewPrefs = savePreviewUpdaterPrefs({ ...previewPrefs, skippedVersion: ver }, storage);
        snapshot = evaluateUpdateSnapshot({
          currentVersion: APP_FALLBACK_VERSION,
          preferences: previewPrefs,
          candidate: mockFromQuery,
          lastCheckedAtUnix: previewLastChecked,
          fromCache: true,
        });
      }
      sessionBannerDismissed = true;
      closeDialog();
      renderUi();
      toast(`已跳过 v${ver}`);
    } catch (err) {
      toast(String(err));
    }
  };

  const handleDownload = async () => {
    const url = snapshot.latest?.releaseUrl;
    if (!url || !isTrustedReleaseUrl(url)) {
      toast('更新链接未通过安全校验');
      return;
    }
    try {
      if (nativeWindows) {
        await callInvoke<void>('open_release_url', { url });
      } else if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
      closeDialog();
    } catch {
      toast('无法打开更新下载页面');
    }
  };

  const handlePrefsChange = async (autoCheck: boolean, includePrerelease: boolean | null) => {
    try {
      if (nativeWindows) {
        snapshot = await callInvoke<UpdateStatusSnapshot>('set_update_preferences', {
          autoCheck,
          includePrerelease,
        });
      } else {
        previewPrefs = savePreviewUpdaterPrefs({ ...previewPrefs, autoCheck, includePrerelease }, storage);
        snapshot = evaluateUpdateSnapshot({
          currentVersion: APP_FALLBACK_VERSION,
          preferences: previewPrefs,
          candidate: previewLastChecked ? mockFromQuery : null,
          lastCheckedAtUnix: previewLastChecked,
          fromCache: true,
        });
      }
      renderUi();
      flashSettingsSync('✓ 已同步');
    } catch (err) {
      toast(String(err));
      renderUi();
    }
  };

  const onBannerOpen = () => openDialog();
  const onBannerSnooze = () => void handleSnooze();
  const onBannerDismiss = () => {
    sessionBannerDismissed = true;
    renderUi();
  };
  const onDialogClose = () => restoreOpenerFocus();
  const onDialogBackdropClick = (e: Event) => {
    if (e.target === dialogEl) closeDialog();
  };
  const onDialogCloseClick = () => closeDialog();
  const onDialogSkip = () => void handleSkip();
  const onDialogSnooze = () => void handleSnooze();
  const onDialogDownload = () => void handleDownload();
  const onCheckClick = () => void runCheck(true);
  const onOpenBtnClick = () => openDialog();
  const onAutoCheckChange = () => {
    if (!autoCheckInput) return;
    void handlePrefsChange(autoCheckInput.checked, snapshot.preferences.includePrerelease);
  };
  const onPrereleaseChange = () => {
    if (!prereleaseInput) return;
    void handlePrefsChange(snapshot.preferences.autoCheck, prereleaseInput.checked);
  };

  bannerOpenBtn?.addEventListener('click', onBannerOpen);
  bannerSnoozeBtn?.addEventListener('click', onBannerSnooze);
  bannerDismissBtn?.addEventListener('click', onBannerDismiss);
  dialogEl?.addEventListener('close', onDialogClose);
  dialogEl?.addEventListener('click', onDialogBackdropClick);
  dialogCloseBtn?.addEventListener('click', onDialogCloseClick);
  dialogSkipBtn?.addEventListener('click', onDialogSkip);
  dialogSnoozeBtn?.addEventListener('click', onDialogSnooze);
  dialogDownloadBtn?.addEventListener('click', onDialogDownload);
  checkBtn?.addEventListener('click', onCheckClick);
  openDialogBtn?.addEventListener('click', onOpenBtnClick);
  autoCheckInput?.addEventListener('change', onAutoCheckChange);
  prereleaseInput?.addEventListener('change', onPrereleaseChange);

  const unregisterContextMenu = registerContextMenuProvider({
    id: 'updater-banner-and-dialog',
    priority: 100,
    match(ctx) {
      if (typeof ctx.target.closest !== 'function') return false;
      return Boolean(ctx.target.closest('#updateDialog, #updateBanner'));
    },
    build(ctx) {
      if (ctx.target.closest('#updateDialog')) {
        const items: ContextMenuEntry[] = [];
        if (ctx.selectionText) {
          items.push({
            id: 'upd-copy-sel',
            label: '复制选中内容',
            icon: 'copy',
            shortcut: 'Ctrl+C',
            onSelect: () => void copyTextWithToast(ctx.selectionText, toast, '已复制'),
          });
        }
        const notesText = snapshot.latest?.notes?.length
          ? snapshot.latest.notes.join('\n')
          : (dialogNotesEl?.textContent?.trim() ?? '');
        if (notesText) {
          items.push({
            id: 'upd-copy-notes',
            label: '复制全部更新说明',
            icon: 'file-text',
            onSelect: () => void copyTextWithToast(notesText, toast, '已复制更新说明'),
          });
        }
        if (snapshot.latest?.version) {
          const verTag = formatVersionBadge(snapshot.latest.version);
          items.push({
            id: 'upd-copy-ver',
            label: `复制目标版本号 (${verTag})`,
            icon: 'copy',
            onSelect: () => void copyTextWithToast(verTag, toast, '已复制版本号'),
          });
        }
        return items.length ? items : null;
      }

      if (ctx.target.closest('#updateBanner')) {
        return [
          {
            id: 'upd-banner-open',
            label: '查看更新详情',
            icon: 'info',
            preventFocusRestore: true,
            onSelect: () => openDialog(),
          },
          {
            id: 'upd-banner-snooze',
            label: '稍后提醒（24 小时）',
            icon: 'refresh',
            onSelect: () => void handleSnooze(),
          },
          { type: 'separator' },
          {
            id: 'upd-banner-dismiss',
            label: '本次隐藏提示',
            icon: 'hide',
            onSelect: () => onBannerDismiss(),
          },
        ];
      }
      return null;
    },
  });

  renderUi();

  const scheduleAutoCheckIfEnabled = () => {
    if (disposed || !snapshot.preferences.autoCheck) return;
    if (!nativeWindows && !mockFromQuery) return;
    if (autoTimer !== null) window.clearTimeout(autoTimer);
    autoTimer = window.setTimeout(() => {
      autoTimer = null;
      void runCheck(false);
    }, autoCheckDelayMs);
  };

  // Hydrate offline cached status without blocking startup or hitting the network.
  if (nativeWindows) {
    void callInvoke<UpdateStatusSnapshot>('get_update_status')
      .then(initial => {
        if (disposed || !initial) return;
        snapshot = initial;
        renderUi();
        scheduleAutoCheckIfEnabled();
      })
      .catch(() => {
        scheduleAutoCheckIfEnabled();
      });
  } else {
    scheduleAutoCheckIfEnabled();
  }

  return {
    checkManual: () => runCheck(true),
    openDialog,
    syncSettingsUi: renderUi,
    getSnapshot: () => ({ ...snapshot }),
    dispose() {
      disposed = true;
      unregisterContextMenu();
      if (autoTimer !== null) {
        window.clearTimeout(autoTimer);
        autoTimer = null;
      }
      bannerOpenBtn?.removeEventListener('click', onBannerOpen);
      bannerSnoozeBtn?.removeEventListener('click', onBannerSnooze);
      bannerDismissBtn?.removeEventListener('click', onBannerDismiss);
      dialogEl?.removeEventListener('close', onDialogClose);
      dialogEl?.removeEventListener('click', onDialogBackdropClick);
      dialogCloseBtn?.removeEventListener('click', onDialogCloseClick);
      dialogSkipBtn?.removeEventListener('click', onDialogSkip);
      dialogSnoozeBtn?.removeEventListener('click', onDialogSnooze);
      dialogDownloadBtn?.removeEventListener('click', onDialogDownload);
      checkBtn?.removeEventListener('click', onCheckClick);
      openDialogBtn?.removeEventListener('click', onOpenBtnClick);
      autoCheckInput?.removeEventListener('change', onAutoCheckChange);
      prereleaseInput?.removeEventListener('change', onPrereleaseChange);
    },
  };
}
