import {
  capsuleFromPointer,
  defaultCapsuleConfig,
  loadPreviewCapsule,
  resolveCapsuleTop,
  savePreviewCapsule,
  type CapsuleConfig,
} from './capsule';
import {
  closeContextMenu,
  installGlobalContextMenu,
  isContextMenuOpen,
  openContextMenu,
  registerContextMenuProvider,
  wasContextMenuJustClosedBy,
  type ContextMenuEntry,
} from './contextMenu';
import { bindDesktopSettingsControls } from './desktopSettings';
import type { FontSizePreset, HudPreferences, ThemeId } from './preferences';
import {
  applySection,
  configureSettingsHost,
  requestCloseSettings,
  requestLeaveSettings,
  requestSectionChange,
  setupSettings,
  type SettingsSection,
} from './settings';
import type { Period } from './trendingData';

type WorkbenchTab = 'chat' | 'news' | 'trending' | 'cloud' | 'settings';

const TAB_TITLES: Record<WorkbenchTab, string> = {
  chat: '对话',
  news: '每日新闻',
  trending: 'GitHub 热榜',
  cloud: '云匣',
  settings: '设置',
};

const VALID_TABS: readonly WorkbenchTab[] = ['chat', 'news', 'trending', 'cloud', 'settings'];

export interface PreviewSimulatorHost {
  fetchPreferencesSafe: () => Promise<HudPreferences>;
  savePreferencesSafe: (next: HudPreferences) => Promise<HudPreferences>;
  syncAppearance: (theme: ThemeId, fontSize: FontSizePreset) => void;
  syncMaxButton: (maximized: boolean) => void;
  toast: (message: string) => void;
}

export async function bootPreviewSimulator(host: PreviewSimulatorHost) {
  const { fetchPreferencesSafe, savePreferencesSafe, syncAppearance, syncMaxButton, toast } = host;

  // C2: Install global context menu BEFORE any window keydown listeners
  installGlobalContextMenu({
    view: 'preview',
    nativeWindows: false,
    toast,
    allowDevInspect: Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV),
  });

  const { setupChat } = await import('./chat');

  let activeTab: WorkbenchTab = 'chat';
  let prefs = await fetchPreferencesSafe();
  syncAppearance(prefs.theme, prefs.fontSize);
  let capsuleCfg: CapsuleConfig = loadPreviewCapsule();
  let wbVisible = true;
  let wbMinimized = false;
  let wbMaximized = false;
  let wbFocused = true;
  let browserOpen = false;
  let browserMinimized = false;
  let fullscreen = false;
  let quickChatOpen = false;

  const workbenchEl = document.getElementById('workbenchShell');
  const titleEl = document.getElementById('wbTitle');
  const quickChatBackdrop = document.getElementById('quickChatBackdrop');
  const quickChatRoot = document.getElementById('quickChatRoot');
  const dockRoot = document.getElementById('dockRoot');
  const composerSlot = document.getElementById('wbChatComposerSlot');
  const cmdWrap = document.getElementById('cmdWrap');
  const replyEl = document.getElementById('reply');
  const edgeCapsule = document.getElementById('edgeCapsule') as HTMLButtonElement | null;
  const edgeGuide = document.getElementById('edgeGuide');
  const simBrowser = document.getElementById('simBrowser');
  const simFullscreen = document.getElementById('simFullscreen');
  const tbWorkbench = document.getElementById('tbWorkbench');
  const tbBrowser = document.getElementById('tbBrowser');
  const navBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('#wbRail .wb-nav-btn[data-tab]'));
  const panels: Record<WorkbenchTab, HTMLElement | null> = {
    chat: document.getElementById('chatPanel'),
    news: document.getElementById('newsDialog'),
    trending: document.getElementById('trendDialog'),
    cloud: document.getElementById('cloudVaultDialog'),
    settings: document.getElementById('settingsDialog'),
  };

  const dockComposerToWorkbench = () => {
    if (composerSlot && cmdWrap && cmdWrap.parentElement !== composerSlot) {
      composerSlot.append(cmdWrap);
    }
  };
  const dockComposerToQuickChat = () => {
    if (dockRoot && cmdWrap && cmdWrap.parentElement !== dockRoot) {
      dockRoot.prepend(cmdWrap);
    }
  };
  dockComposerToWorkbench();

  const hideMenus = () => {
    closeContextMenu({ restoreFocus: false });
  };

  const syncPreviewWindows = () => {
    const shown = wbVisible && !wbMinimized;
    workbenchEl?.classList.toggle('hidden-win', !shown);
    workbenchEl?.classList.toggle('focused', shown && wbFocused);
    workbenchEl?.classList.toggle('maximized', wbMaximized);
    syncMaxButton(wbMaximized);

    if (tbWorkbench) {
      tbWorkbench.hidden = !wbVisible;
      tbWorkbench.classList.toggle('open', wbVisible);
      tbWorkbench.classList.toggle('focused', shown && wbFocused);
    }
    if (simBrowser) {
      simBrowser.hidden = !browserOpen;
      simBrowser.classList.toggle('minimized', browserOpen && browserMinimized);
      simBrowser.classList.toggle('focused', browserOpen && !browserMinimized && !wbFocused);
    }
    if (tbBrowser) {
      tbBrowser.hidden = !browserOpen;
      tbBrowser.classList.toggle('open', browserOpen);
      tbBrowser.classList.toggle('focused', browserOpen && !browserMinimized && !wbFocused);
    }
    if (quickChatBackdrop) quickChatBackdrop.hidden = !quickChatOpen;
    if (quickChatRoot) quickChatRoot.hidden = !quickChatOpen;

    if (edgeCapsule) {
      edgeCapsule.hidden = !capsuleCfg.enabled || fullscreen;
      edgeCapsule.dataset.side = capsuleCfg.side;
      edgeCapsule.classList.toggle('active', shown);
      const top = resolveCapsuleTop(capsuleCfg, Math.max(320, window.innerHeight - 46));
      edgeCapsule.style.top = `${top}px`;
    }

    if (simFullscreen) simFullscreen.hidden = !fullscreen;
    document.getElementById('previewFsBtn')?.classList.toggle('active', fullscreen);
    document.getElementById('previewBrowserBtn')?.classList.toggle('active', browserOpen && !browserMinimized);
  };

  const openQuickChat = () => {
    closeContextMenu({ restoreFocus: false });
    quickChatOpen = true;
    dockComposerToQuickChat();
    chat.setHistoryOpen(false);
    syncPreviewWindows();
    window.setTimeout(() => chat.focusInput(), 20);
  };

  const closeQuickChat = () => {
    if (!quickChatOpen) return;
    closeContextMenu({ restoreFocus: false });
    quickChatOpen = false;
    replyEl?.classList.remove('show');
    dockComposerToWorkbench();
    chat.setHistoryOpen(activeTab === 'chat');
    syncPreviewWindows();
  };

  const wakeWorkbench = (tab?: WorkbenchTab, section?: SettingsSection) => {
    closeQuickChat();
    if (tab) switchTab(tab, section);
    wbVisible = true;
    wbMinimized = false;
    wbFocused = true;
    syncPreviewWindows();
  };

  const toggleWorkbench = () => {
    if (wbVisible && !wbMinimized && wbFocused) {
      wbMinimized = true;
      wbFocused = false;
      syncPreviewWindows();
    } else {
      wakeWorkbench();
    }
  };

  type NewsCtrl = ReturnType<typeof import('./news').setupNews>;
  type TrendingCtrl = ReturnType<typeof import('./trending').setupTrending>;
  let newsCtrl: NewsCtrl | null = null;
  let newsPromise: Promise<NewsCtrl> | null = null;
  const ensureNews = () => {
    newsPromise ??= import('./news').then(({ setupNews }) => {
      newsCtrl = setupNews(false, () => chat.getModels(), toast, {
        standalone: true,
        onOpenSettings: () => switchTab('settings', 'feeds'),
      });
      return newsCtrl;
    });
    return newsPromise;
  };

  let trendingCtrl: TrendingCtrl | null = null;
  let trendingPromise: Promise<TrendingCtrl> | null = null;
  const ensureTrending = () => {
    trendingPromise ??= import('./trending').then(({ setupTrending }) => {
      trendingCtrl = setupTrending(false, () => chat.getModels(), toast, {
        get: () => ({ trendingPeriod: prefs.trendingPeriod, trendingModelId: prefs.trendingModelId }),
        save: async (patch: { trendingPeriod: Period; trendingModelId: string }) => {
          prefs = await savePreferencesSafe({ ...prefs, ...patch });
        },
      }, { standalone: true });
      return trendingCtrl;
    });
    return trendingPromise;
  };

  type CloudVaultCtrl = ReturnType<typeof import('./cloudVault').initCloudVault>;
  let cloudCtrl: CloudVaultCtrl | null = null;
  let cloudControllerPromise: Promise<CloudVaultCtrl> | null = null;
  const ensureCloud = () => {
    cloudControllerPromise ??= import('./cloudVault').then(({ initCloudVault }) => {
      cloudCtrl = initCloudVault({
        nativeWindows: false,
        standalone: true,
        getModels: () => chat.getModels(),
        onOpenAiSettings: () => switchTab('settings', 'models'),
        onOpenCloudSettings: () => switchTab('settings', 'cloud'),
        onOpenCloudSecrets: () => switchTab('cloud', undefined, 'vault'),
        onStatusChange: status => {
          const dot = document.getElementById('cloudNavDot');
          if (dot) dot.dataset.state = status.connected ? 'connected' : 'disconnected';
        },
        onToast: msg => toast(msg),
      });
      return cloudCtrl;
    });
    return cloudControllerPromise;
  };

  type UpdaterCtrl = ReturnType<typeof import('./updater').initUpdater>;
  let updaterPromise: Promise<UpdaterCtrl> | null = null;
  const ensureUpdater = (autoCheckDelayMs = 600) => {
    updaterPromise ??= import('./updater').then(({ initUpdater }) => initUpdater({
      nativeWindows: false,
      toast,
      autoCheckDelayMs,
    }));
    return updaterPromise;
  };
  if (new URLSearchParams(window.location.search).get('mockUpdate') === '1') {
    void ensureUpdater(400);
  }

  panels.settings?.addEventListener('settings-section-changed', event => {
    const sec = (event as CustomEvent<SettingsSection>).detail;
    if (sec === 'cloud') {
      void ensureCloud().then(ctrl => ctrl.ensureLoaded());
    } else if (sec === 'feeds') {
      void ensureNews().then(() => {
        panels.settings?.dispatchEvent(new Event('prepare-settings'));
      });
    } else if (sec === 'trending') {
      void ensureTrending().then(() => {
        panels.settings?.dispatchEvent(new Event('prepare-settings'));
      });
    } else if (sec === 'desktop') {
      void ensureUpdater().then(ctrl => ctrl.syncSettingsUi());
    }
  });

  const applyTabSwitch = (
    tab: WorkbenchTab,
    section?: SettingsSection,
    cloudSection?: 'files' | 'notes' | 'vault',
  ) => {
    closeContextMenu({ restoreFocus: false });
    const prevTab = activeTab;
    activeTab = tab;
    if (prevTab === 'cloud' && tab !== 'cloud') {
      cloudCtrl?.onLeaveCloud();
    }
    if (titleEl) titleEl.textContent = TAB_TITLES[tab];
    for (const btn of navBtns) {
      const selected = btn.dataset.tab === tab;
      btn.classList.toggle('active', selected);
      btn.setAttribute('aria-selected', String(selected));
    }
    for (const key of VALID_TABS) {
      const panel = panels[key];
      if (!panel) continue;
      panel.hidden = key !== tab;
      if (key === 'chat') panel.classList.toggle('open', key === tab);
    }
    newsCtrl?.(tab === 'news');
    trendingCtrl?.sync(tab === 'trending');
    if (tab === 'chat') {
      chat.setHistoryOpen(!quickChatOpen);
    } else if (tab === 'news') {
      void ensureNews().then(ctrl => {
        if (activeTab === 'news') {
          ctrl(true);
          ctrl.openView();
        }
      });
    } else if (tab === 'trending') {
      void ensureTrending().then(ctrl => {
        if (activeTab === 'trending') {
          ctrl.sync(true);
          ctrl.openView();
        }
      });
    } else if (tab === 'cloud') {
      void ensureCloud().then(ctrl => ctrl.open(cloudSection));
    } else if (tab === 'settings') {
      const targetSec = section || 'models';
      panels.settings?.dispatchEvent(new Event('prepare-settings'));
      applySection(targetSec);
      desktopCtrl.renderDesktopState();
      if (targetSec === 'desktop') {
        void ensureUpdater().then(ctrl => ctrl.syncSettingsUi());
      }
    }
  };

  const switchTab = (
    tab: WorkbenchTab,
    section?: SettingsSection,
    cloudSection?: 'files' | 'notes' | 'vault',
  ) => {
    if (activeTab === 'settings' && tab === 'settings') {
      if (section) requestSectionChange(section);
      return;
    }
    if (activeTab === 'settings' && tab !== 'settings') {
      requestLeaveSettings(() => applyTabSwitch(tab, section, cloudSection));
      return;
    }
    applyTabSwitch(tab, section, cloudSection);
  };

  configureSettingsHost({
    standalone: true,
    onOpen: sec => wakeWorkbench('settings', sec),
    onClose: () => switchTab('chat'),
  });
  setupSettings(false, toast);

  const chat = setupChat(false, () => {}, toast, {
    standaloneHistory: true,
    standaloneSettings: true,
    onOpenHistory: () => wakeWorkbench('chat'),
    onOpenSettings: () => wakeWorkbench('settings', 'models'),
  });

  const desktopCtrl = bindDesktopSettingsControls({
    nativeWindows: false,
    toast,
    getState: () => ({
      capsule: capsuleCfg,
      hotkeyEnabled: prefs.quickChatHotkeyEnabled,
      hotkeyRegistered: prefs.quickChatHotkeyEnabled,
      hotkeyError: null,
    }),
    getAppearance: () => ({ theme: prefs.theme, fontSize: prefs.fontSize }),
    onChangeTheme: async theme => {
      prefs = await savePreferencesSafe({ ...prefs, theme });
    },
    onChangeFontSize: async fontSize => {
      prefs = await savePreferencesSafe({ ...prefs, fontSize });
    },
    onToggleHotkey: async enabled => {
      prefs = await savePreferencesSafe({ ...prefs, quickChatHotkeyEnabled: enabled });
    },
    onToggleCapsule: async enabled => {
      capsuleCfg = { ...capsuleCfg, enabled };
      savePreviewCapsule(capsuleCfg);
      syncPreviewWindows();
    },
    onChangeSide: async side => {
      capsuleCfg = { ...capsuleCfg, side };
      savePreviewCapsule(capsuleCfg);
      syncPreviewWindows();
    },
    onResetCapsule: async () => {
      capsuleCfg = defaultCapsuleConfig();
      savePreviewCapsule(capsuleCfg);
      syncPreviewWindows();
    },
  });

  for (const btn of navBtns) {
    btn.onclick = () => {
      const target = btn.dataset.tab as WorkbenchTab;
      if (VALID_TABS.includes(target)) switchTab(target);
    };
  }

  /* ---- Preview Window Controls & Draggable Windows ---- */
  const bindDrag = (win: HTMLElement | null, handle: HTMLElement | null, onFocus: () => void) => {
    if (!win || !handle) return;
    let pid: number | null = null;
    let sx = 0; let sy = 0; let ox = 0; let oy = 0;
    win.addEventListener('pointerdown', onFocus);
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      if ((event.target as HTMLElement | null)?.closest('button, input, select, textarea, a, label, [role="button"]')) return;
      if (win === workbenchEl && wbMaximized) return;
      pid = event.pointerId;
      const rect = win.getBoundingClientRect();
      sx = event.clientX; sy = event.clientY; ox = rect.left; oy = rect.top;
      handle.setPointerCapture(pid);
    });
    handle.addEventListener('pointermove', event => {
      if (pid !== event.pointerId) return;
      const nx = Math.max(0, Math.min(window.innerWidth - 180, ox + (event.clientX - sx)));
      const ny = Math.max(0, Math.min(window.innerHeight - 100, oy + (event.clientY - sy)));
      win.style.left = `${Math.round(nx)}px`;
      win.style.top = `${Math.round(ny)}px`;
    });
    const end = (event: PointerEvent) => {
      if (pid === event.pointerId) { handle.releasePointerCapture(pid); pid = null; }
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  };

  bindDrag(workbenchEl, document.getElementById('wbTitlebar'), () => { wbFocused = true; syncPreviewWindows(); });
  bindDrag(simBrowser, document.getElementById('simBrowserHead'), () => { wbFocused = false; syncPreviewWindows(); });
  bindDrag(quickChatRoot, document.getElementById('cmd'), () => {});
  bindDrag(quickChatRoot, document.querySelector('#reply .rh'), () => {});

  document.getElementById('qcCloseBtn')?.addEventListener('click', () => closeQuickChat());

  document.getElementById('wbQuickBtn')?.addEventListener('click', () => openQuickChat());
  document.getElementById('wbMinBtn')?.addEventListener('click', () => {
    closeContextMenu({ restoreFocus: false });
    wbMinimized = true; wbFocused = false; syncPreviewWindows();
    cloudCtrl?.onWindowHidden();
  });
  document.getElementById('wbMaxBtn')?.addEventListener('click', () => {
    wbMaximized = !wbMaximized; syncPreviewWindows();
  });
  document.getElementById('wbCloseBtn')?.addEventListener('click', () => {
    closeContextMenu({ restoreFocus: false });
    wbVisible = false; wbFocused = false; syncPreviewWindows();
    cloudCtrl?.onWindowHidden();
    toast('已隐藏至托盘（按 Alt+Space 或点击侧边胶囊随时恢复）');
  });
  document.getElementById('simBrowserClose')?.addEventListener('click', () => {
    browserOpen = false; browserMinimized = false; syncPreviewWindows();
  });
  quickChatBackdrop?.addEventListener('click', () => closeQuickChat());

  /* ---- Preview Edge Capsule Drag, Click & Context Menu ---- */
  if (edgeCapsule) {
    let pid: number | null = null;
    let sx = 0; let sy = 0; let moved = false;
    edgeCapsule.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      hideMenus();
      pid = event.pointerId;
      sx = event.clientX; sy = event.clientY; moved = false;
      edgeCapsule.setPointerCapture(pid);
    });
    edgeCapsule.addEventListener('pointermove', event => {
      if (pid !== event.pointerId) return;
      if (!moved && Math.hypot(event.clientX - sx, event.clientY - sy) > 5) {
        moved = true;
        edgeCapsule.classList.add('dragging');
      }
      if (!moved) return;
      capsuleCfg = capsuleFromPointer(
        event.clientX,
        event.clientY,
        window.innerWidth,
        Math.max(320, window.innerHeight - 46),
        capsuleCfg.enabled,
      );
      if (edgeGuide) {
        edgeGuide.dataset.side = capsuleCfg.side;
        edgeGuide.classList.add('show');
      }
      syncPreviewWindows();
    });
    const end = (event: PointerEvent) => {
      if (pid !== event.pointerId) return;
      edgeCapsule.releasePointerCapture(pid);
      pid = null;
      edgeCapsule.classList.remove('dragging');
      edgeGuide?.classList.remove('show');
      if (moved) {
        savePreviewCapsule(capsuleCfg);
        desktopCtrl.renderDesktopState();
        toast(`侧边胶囊已停靠至${capsuleCfg.side === 'left' ? '左侧' : '右侧'}边缘`);
      } else {
        toggleWorkbench();
      }
    };
    edgeCapsule.addEventListener('pointerup', end);
    edgeCapsule.addEventListener('pointercancel', end);

    edgeCapsule.addEventListener('contextmenu', event => {
      event.preventDefault();
      event.stopPropagation();
      const x = capsuleCfg.side === 'right' ? window.innerWidth - 44 : 44;
      const y = event.clientY || Math.round(edgeCapsule.getBoundingClientRect().top + 12);
      openContextMenu([
        { id: 'cap-quick', label: '快捷对话', icon: 'zap', shortcut: 'Alt+Space', onSelect: () => openQuickChat() },
        { type: 'separator' },
        { id: 'cap-chat', label: '对话', icon: 'chat', checked: activeTab === 'chat', checkKind: 'radio', onSelect: () => wakeWorkbench('chat') },
        { id: 'cap-news', label: '每日新闻', icon: 'news', checked: activeTab === 'news', checkKind: 'radio', onSelect: () => wakeWorkbench('news') },
        { id: 'cap-trending', label: 'GitHub 热榜', icon: 'trending', checked: activeTab === 'trending', checkKind: 'radio', onSelect: () => wakeWorkbench('trending') },
        { id: 'cap-cloud', label: '云匣', icon: 'cloud', checked: activeTab === 'cloud', checkKind: 'radio', onSelect: () => wakeWorkbench('cloud') },
        { id: 'cap-settings', label: '设置', icon: 'settings', checked: activeTab === 'settings', checkKind: 'radio', onSelect: () => wakeWorkbench('settings') },
        { type: 'separator' },
        {
          id: 'cap-flip',
          label: capsuleCfg.side === 'right' ? '移至左侧边缘' : '移至右侧边缘',
          icon: 'swap',
          onSelect: () => {
            capsuleCfg = { ...capsuleCfg, side: capsuleCfg.side === 'right' ? 'left' : 'right' };
            savePreviewCapsule(capsuleCfg);
            syncPreviewWindows();
            desktopCtrl.renderDesktopState();
          },
        },
        {
          id: 'cap-hide',
          label: '隐藏侧边胶囊',
          icon: 'hide',
          onSelect: () => {
            capsuleCfg = { ...capsuleCfg, enabled: false };
            savePreviewCapsule(capsuleCfg);
            syncPreviewWindows();
            desktopCtrl.renderDesktopState();
            toast('已隐藏侧边胶囊，可在托盘或设置中重新开启');
          },
        },
      ], { x, y, opener: edgeCapsule, target: edgeCapsule });
    });
  }

  const openPreviewTrayMenu = (trayBtn: HTMLElement) => {
    const rect = trayBtn.getBoundingClientRect();
    openContextMenu([
      { id: 'tray-show-main', label: '打开主工作台', icon: 'chat', onSelect: () => wakeWorkbench() },
      { id: 'tray-quick', label: '快捷对话', icon: 'zap', shortcut: 'Alt+Space', onSelect: () => openQuickChat() },
      { id: 'tray-settings', label: '设置', icon: 'settings', onSelect: () => wakeWorkbench('settings') },
      { type: 'separator' },
      {
        id: 'tray-toggle-capsule',
        label: capsuleCfg.enabled ? '隐藏侧边胶囊' : '显示侧边胶囊',
        icon: capsuleCfg.enabled ? 'eye-off' : 'eye',
        onSelect: () => {
          capsuleCfg = { ...capsuleCfg, enabled: !capsuleCfg.enabled };
          savePreviewCapsule(capsuleCfg);
          syncPreviewWindows();
          desktopCtrl.renderDesktopState();
        },
      },
      {
        id: 'tray-reset-capsule',
        label: '重置侧边胶囊位置',
        icon: 'refresh',
        onSelect: () => {
          capsuleCfg = defaultCapsuleConfig();
          savePreviewCapsule(capsuleCfg);
          syncPreviewWindows();
          desktopCtrl.renderDesktopState();
          toast('已重置侧边胶囊位置');
        },
      },
    ], { x: Math.round(rect.right), y: Math.round(rect.top - 6), opener: trayBtn, target: trayBtn });
  };

  const previewTrayBtn = document.getElementById('previewTrayBtn');
  previewTrayBtn?.addEventListener('click', event => {
    event.stopPropagation();
    if (isContextMenuOpen() || wasContextMenuJustClosedBy(previewTrayBtn)) {
      hideMenus();
      return;
    }
    openPreviewTrayMenu(previewTrayBtn);
  });
  previewTrayBtn?.addEventListener('contextmenu', event => {
    event.preventDefault();
    event.stopPropagation();
    openPreviewTrayMenu(previewTrayBtn);
  });

  const refreshActiveModule = () => {
    if (activeTab === 'news') newsCtrl?.refresh();
    else if (activeTab === 'trending') trendingCtrl?.refresh();
    else if (activeTab === 'cloud') cloudCtrl?.refreshActive();
  };

  registerContextMenuProvider({
    id: 'preview-workbench-shell',
    priority: 30,
    match(ctx) {
      if (typeof ctx.target.closest !== 'function') return false;
      if (ctx.target.closest('#wbRail, #wbTitlebar')) return true;
      if (ctx.target.closest('#quickChatRoot, #dockRoot') && !ctx.editable && !ctx.selectionText && !ctx.target.closest('#replyTxt')) {
        return true;
      }
      return false;
    },
    build(ctx) {
      const canRefresh = activeTab === 'news' || activeTab === 'trending' || activeTab === 'cloud';
      if (ctx.target.closest('#quickChatRoot, #dockRoot')) {
        const sendBtn = document.getElementById('sendChat') as HTMLButtonElement | null;
        const streaming = sendBtn?.dataset.streaming === 'true';
        return [
          {
            id: 'p-qc-model',
            label: '切换 AI 模型',
            icon: 'sparkles',
            disabled: streaming,
            onSelect: () => {
              const pop = document.getElementById('dockModelPop');
              pop?.classList.add('open');
              document.getElementById('dockModelPill')?.setAttribute('aria-expanded', 'true');
            },
          },
          { id: 'p-qc-main', label: '转入主工作台', icon: 'chat', onSelect: () => wakeWorkbench('chat') },
          { id: 'p-qc-settings', label: '打开模型设置', icon: 'settings', onSelect: () => wakeWorkbench('settings', 'models') },
          { type: 'separator' },
          { id: 'p-qc-close', label: '关闭快捷对话', icon: 'close', shortcut: 'Esc', onSelect: () => closeQuickChat() },
        ];
      }
      if (ctx.target.closest('#wbRail')) {
        const items: ContextMenuEntry[] = [
          { id: 'p-rail-chat', label: '对话', icon: 'chat', shortcut: 'Ctrl+1', checked: activeTab === 'chat', checkKind: 'radio', onSelect: () => switchTab('chat') },
          { id: 'p-rail-news', label: '每日新闻', icon: 'news', shortcut: 'Ctrl+2', checked: activeTab === 'news', checkKind: 'radio', onSelect: () => switchTab('news') },
          { id: 'p-rail-trending', label: 'GitHub 热榜', icon: 'trending', shortcut: 'Ctrl+3', checked: activeTab === 'trending', checkKind: 'radio', onSelect: () => switchTab('trending') },
          { id: 'p-rail-cloud', label: '云匣', icon: 'cloud', shortcut: 'Ctrl+4', checked: activeTab === 'cloud', checkKind: 'radio', onSelect: () => switchTab('cloud') },
          { id: 'p-rail-settings', label: '设置', icon: 'settings', shortcut: 'Ctrl+,', checked: activeTab === 'settings', checkKind: 'radio', onSelect: () => switchTab('settings') },
          { type: 'separator' },
          { id: 'p-rail-quick', label: '唤出快捷对话', icon: 'zap', shortcut: 'Alt+Space', onSelect: () => openQuickChat() },
        ];
        if (canRefresh) {
          items.push({ id: 'p-rail-refresh', label: '刷新当前模块', icon: 'refresh', onSelect: refreshActiveModule });
        }
        items.push({ id: 'p-rail-update', label: '检查更新', icon: 'download', onSelect: () => void ensureUpdater(0).then(u => u.checkManual()) });
        return items;
      }

      const items: ContextMenuEntry[] = [
        { id: 'p-tb-quick', label: '唤出快捷对话', icon: 'zap', shortcut: 'Alt+Space', onSelect: () => openQuickChat() },
      ];
      if (canRefresh) {
        items.push({ id: 'p-tb-refresh', label: '刷新当前模块', icon: 'refresh', onSelect: refreshActiveModule });
      }
      items.push(
        { id: 'p-tb-update', label: '检查更新', icon: 'download', onSelect: () => void ensureUpdater(0).then(u => u.checkManual()) },
        { type: 'separator' },
        {
          id: 'p-tb-min',
          label: '最小化',
          icon: 'minimize',
          onSelect: () => {
            wbMinimized = true; wbFocused = false; syncPreviewWindows();
            cloudCtrl?.onWindowHidden();
          },
        },
        {
          id: 'p-tb-max',
          label: wbMaximized ? '还原窗口' : '最大化',
          icon: 'maximize',
          onSelect: () => { wbMaximized = !wbMaximized; syncPreviewWindows(); },
        },
        {
          id: 'p-tb-hide',
          label: '隐藏至系统托盘',
          icon: 'hide',
          onSelect: () => {
            wbVisible = false; wbFocused = false; syncPreviewWindows();
            cloudCtrl?.onWindowHidden();
            toast('已隐藏至托盘（按 Alt+Space 或点击侧边胶囊随时恢复）');
          },
        },
      );
      return items;
    },
  });

  tbWorkbench?.addEventListener('click', () => toggleWorkbench());
  tbBrowser?.addEventListener('click', () => {
    if (!browserOpen) return;
    if (browserMinimized || wbFocused) {
      browserMinimized = false;
      wbFocused = false;
    } else {
      browserMinimized = true;
    }
    syncPreviewWindows();
  });

  /* ---- Preview Scenario Toolbar ---- */
  const backdrop = document.getElementById('previewBackdrop');
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-wp-btn]'))) {
    btn.onclick = () => {
      if (backdrop) backdrop.dataset.wp = btn.dataset.wpBtn || 'morning';
      for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-wp-btn]'))) {
        b.classList.toggle('active', b === btn);
      }
    };
  }
  document.getElementById('previewQuickBtn')?.addEventListener('click', () => {
    if (quickChatOpen) closeQuickChat();
    else openQuickChat();
  });
  document.getElementById('previewBrowserBtn')?.addEventListener('click', () => {
    browserOpen = true;
    browserMinimized = false;
    wbFocused = false;
    syncPreviewWindows();
  });
  document.getElementById('previewWinDBtn')?.addEventListener('click', () => {
    const anyShown = (wbVisible && !wbMinimized) || (browserOpen && !browserMinimized);
    if (anyShown) {
      if (wbVisible) wbMinimized = true;
      if (browserOpen) browserMinimized = true;
      wbFocused = false;
      closeQuickChat();
      syncPreviewWindows();
      toast('Win+D 返回桌面：侧边胶囊稳留边缘，点击胶囊或任务栏即可恢复');
    } else {
      if (wbVisible) { wbMinimized = false; wbFocused = true; }
      if (browserOpen) browserMinimized = false;
      syncPreviewWindows();
    }
  });
  document.getElementById('previewFsBtn')?.addEventListener('click', () => {
    fullscreen = !fullscreen;
    if (fullscreen) closeQuickChat();
    syncPreviewWindows();
    if (fullscreen) toast('全屏模式：侧边胶囊已自动隐藏');
  });
  document.getElementById('exitFsBtn')?.addEventListener('click', () => {
    fullscreen = false;
    syncPreviewWindows();
  });

  for (const ico of Array.from(document.querySelectorAll<HTMLButtonElement>('#previewDesktopIcons .desk-icon'))) {
    ico.onclick = event => {
      event.stopPropagation();
      for (const other of Array.from(document.querySelectorAll('#previewDesktopIcons .desk-icon'))) {
        other.classList.toggle('selected', other === ico);
      }
    };
    ico.ondblclick = event => {
      event.stopPropagation();
      toast(`原生桌面启动：${ico.dataset.app || ''}`);
    };
  }

  document.addEventListener('pointerdown', event => {
    const target = event.target as HTMLElement | null;
    if (!target?.closest('.desk-icon')) {
      for (const other of Array.from(document.querySelectorAll('#previewDesktopIcons .desk-icon'))) {
        other.classList.remove('selected');
      }
    }
  });

  window.addEventListener('keydown', event => {
    if (isContextMenuOpen()) return;
    if (event.isComposing) return;
    if (
      document.getElementById('updateDialog')?.hasAttribute('open')
      || Boolean(document.querySelector('dialog[open]:not(.wb-panel)'))
    ) {
      return;
    }
    const targetEl = event.target as HTMLElement | null;
    const isAltSpace = event.altKey && event.code === 'Space';
    const inNotesOrInput = Boolean(
      targetEl?.closest('#cloudNotesPane')
      || (targetEl && (targetEl.tagName === 'TEXTAREA' || targetEl.tagName === 'INPUT') && !targetEl.closest('#quickChatRoot')),
    );
    const isCtrlK = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !inNotesOrInput;
    if ((isAltSpace || isCtrlK) && prefs.quickChatHotkeyEnabled) {
      event.preventDefault();
      if (quickChatOpen) closeQuickChat();
      else openQuickChat();
      return;
    }
    if (event.key === 'Escape') {
      if (quickChatOpen) {
        const sendBtn = document.getElementById('sendChat') as HTMLButtonElement | null;
        if (sendBtn?.dataset.streaming === 'true' || document.getElementById('cmd')?.classList.contains('busy')) {
          event.preventDefault();
          sendBtn?.click();
          return;
        }
        closeQuickChat();
        return;
      }
      if (fullscreen) { fullscreen = false; syncPreviewWindows(); return; }
      if (activeTab === 'settings') requestCloseSettings();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && wbVisible && !wbMinimized && wbFocused) {
      const map: Record<string, WorkbenchTab> = {
        '1': 'chat',
        '2': 'news',
        '3': 'trending',
        '4': 'cloud',
        ',': 'settings',
      };
      const target = map[event.key];
      if (target) {
        event.preventDefault();
        switchTab(target);
      }
    }
  });

  window.addEventListener('resize', () => syncPreviewWindows());
  switchTab('chat');
  syncPreviewWindows();
}
