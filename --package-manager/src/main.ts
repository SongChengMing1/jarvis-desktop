import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  defaultCapsuleConfig,
  normalizeCapsuleConfig,
  type CapsuleConfig,
} from './capsule';
import type { Settings } from './chat';
import {
  closeContextMenu,
  installGlobalContextMenu,
  isContextMenuOpen,
  registerContextMenuProvider,
  type ContextMenuEntry,
} from './contextMenu';
import { bindDesktopSettingsControls } from './desktopSettings';
import {
  createFrontendErrorReporter,
  installGlobalErrorHooks,
} from './diagnostics';
import {
  applyAppearanceToDocument,
  defaultPreferences,
  loadCachedAppearance,
  loadPreviewPreferences,
  normalizePreferences,
  saveCachedAppearance,
  savePreviewPreferences,
  type FontSizePreset,
  type HudPreferences,
  type ThemeId,
} from './preferences';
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

type ViewMode = 'preview' | 'main' | 'quick-chat' | 'capsule';
type WorkbenchTab = 'chat' | 'news' | 'trending' | 'cloud' | 'settings';

interface WorkbenchStatePayload {
  mainVisible: boolean;
  mainMaximized: boolean;
  quickChatVisible: boolean;
  capsule: CapsuleConfig;
  hotkeyEnabled: boolean;
  hotkeyRegistered: boolean;
  hotkeyError: string | null;
  fullscreenHidden: boolean;
}

interface NavigatePayload {
  tab?: string;
  section?: string | null;
  chatId?: string | null;
}

const TAB_TITLES: Record<WorkbenchTab, string> = {
  chat: '对话',
  news: '每日新闻',
  trending: 'GitHub 热榜',
  cloud: '云匣',
  settings: '设置',
};

const VALID_VIEWS: readonly ViewMode[] = ['preview', 'main', 'quick-chat', 'capsule'];
const VALID_TABS: readonly WorkbenchTab[] = ['chat', 'news', 'trending', 'cloud', 'settings'];

const nativeWindows = '__TAURI_INTERNALS__' in window && /Windows/i.test(navigator.userAgent);
const params = new URLSearchParams(window.location.search);
const rawView = (params.get('view') || (nativeWindows ? 'main' : 'preview')) as ViewMode;
const view: ViewMode = VALID_VIEWS.includes(rawView) ? rawView : (nativeWindows ? 'main' : 'preview');

const cachedAppearance = loadCachedAppearance();
applyAppearanceToDocument(cachedAppearance.theme, cachedAppearance.fontSize);
document.documentElement.dataset.view = view;

function syncAppearance(theme: ThemeId, fontSize: FontSizePreset) {
  const normalized = applyAppearanceToDocument(theme, fontSize);
  saveCachedAppearance(normalized.theme, normalized.fontSize);
}

let lastMaxButtonState: boolean | null = null;
function syncMaxButton(maximized: boolean) {
  if (lastMaxButtonState === maximized) return;
  const btn = document.getElementById('wbMaxBtn');
  if (!btn) return;
  lastMaxButtonState = maximized;
  const label = maximized ? '还原' : '最大化';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.innerHTML = maximized
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="12" height="12" rx="2"/><path d="M5 15V6a1 1 0 0 1 1-1h9"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>';
}

function isSameWorkbenchState(a: WorkbenchStatePayload, b: WorkbenchStatePayload): boolean {
  return a.mainVisible === b.mainVisible
    && a.mainMaximized === b.mainMaximized
    && a.quickChatVisible === b.quickChatVisible
    && a.hotkeyEnabled === b.hotkeyEnabled
    && a.hotkeyRegistered === b.hotkeyRegistered
    && a.hotkeyError === b.hotkeyError
    && a.fullscreenHidden === b.fullscreenHidden
    && a.capsule?.enabled === b.capsule?.enabled
    && a.capsule?.side === b.capsule?.side
    && a.capsule?.yRatio === b.capsule?.yRatio;
}

/* ---- Global Toast ---- */
let toastTimer = 0;
function toast(message: string) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), 2200);
}

/* ---- Global Error Reporting ---- */
const reportFrontendError = createFrontendErrorReporter(payload => {
  if (!nativeWindows) return;
  void invoke('log_frontend_event', {
    level: payload.level,
    scope: `${view}.${payload.scope}`,
    message: payload.message,
  }).catch(() => {});
});
installGlobalErrorHooks(reportFrontendError);

/* ---- Native Frameless Titlebar Drag Helper ---- */
function bindNativeTitlebarDrag(header: HTMLElement | null, onDoubleClick?: () => void) {
  if (!nativeWindows || !header) return;
  header.addEventListener('mousedown', event => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, input, select, textarea, a, label, [role="button"]')) return;
    if (event.detail === 2 && onDoubleClick) {
      onDoubleClick();
      return;
    }
    void getCurrentWindow().startDragging().catch(() => {});
  });
}

async function fetchPreferencesSafe(): Promise<HudPreferences> {
  const legacyModel = (() => {
    try { return JSON.parse(localStorage.getItem('trending.model.v1') ?? '""'); } catch { return ''; }
  })();
  if (!nativeWindows) return loadPreviewPreferences(legacyModel);
  try {
    const cfg = await invoke<{ preferences?: unknown }>('load_hud_config');
    return normalizePreferences(cfg?.preferences, legacyModel);
  } catch {
    return defaultPreferences();
  }
}

async function savePreferencesSafe(next: HudPreferences): Promise<HudPreferences> {
  const clean = normalizePreferences(next);
  syncAppearance(clean.theme, clean.fontSize);
  if (!nativeWindows) {
    savePreviewPreferences(clean);
    return clean;
  }
  const saved = await invoke<unknown>('save_hud_preferences', { preferences: clean });
  const normalized = normalizePreferences(saved);
  syncAppearance(normalized.theme, normalized.fontSize);
  return normalized;
}

/* =========================================================
   1. NATIVE LIGHTWEIGHT SIDE CAPSULE (?view=capsule)
   Ultra-lightweight: zero heavy business module imports!
   ========================================================= */
function bootNativeCapsule() {
  const capsule = document.getElementById('edgeCapsule') as HTMLButtonElement | null;
  if (!capsule) return;

  let lastSide = '';
  let lastActive: boolean | null = null;
  const applySnapshot = (snapshot: WorkbenchStatePayload | null | undefined) => {
    if (!snapshot) return;
    const cfg = normalizeCapsuleConfig(snapshot.capsule);
    const active = Boolean(snapshot.mainVisible);
    if (cfg.side !== lastSide) {
      lastSide = cfg.side;
      capsule.dataset.side = cfg.side;
    }
    if (active !== lastActive) {
      lastActive = active;
      capsule.classList.toggle('active', active);
      capsule.setAttribute('aria-pressed', String(active));
    }
  };

  void fetchPreferencesSafe()
    .then(p => syncAppearance(p.theme, p.fontSize))
    .catch(() => {});
  void listen<unknown>('trove:preferences-updated', event => {
    const next = normalizePreferences(event.payload);
    syncAppearance(next.theme, next.fontSize);
  }).catch(() => {});

  void invoke<WorkbenchStatePayload>('get_workbench_state')
    .then(applySnapshot)
    .catch(() => {});
  void listen<WorkbenchStatePayload>('trove:workbench-state', event => {
    applySnapshot(event.payload);
  }).catch(() => {});

  let pointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let moved = false;
  let dragInFlight = false;
  let dragPending = false;
  let toggling = false;

  const pumpDrag = () => {
    if (dragInFlight) {
      dragPending = true;
      return;
    }
    dragInFlight = true;
    dragPending = false;
    void invoke<WorkbenchStatePayload>('drag_edge_capsule')
      .then(applySnapshot)
      .catch(err => reportFrontendError('error', 'capsule.drag', String(err)))
      .finally(() => {
        dragInFlight = false;
        if (dragPending && pointerId !== null && moved) pumpDrag();
      });
  };

  capsule.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    pointerId = event.pointerId;
    startX = event.screenX;
    startY = event.screenY;
    moved = false;
    try { capsule.setPointerCapture(pointerId); } catch {}
  });

  window.addEventListener('pointermove', event => {
    if (pointerId !== event.pointerId) return;
    if (!moved && Math.hypot(event.screenX - startX, event.screenY - startY) > 5) {
      moved = true;
      capsule.classList.add('dragging');
    }
    if (!moved) return;
    pumpDrag();
  });

  const finishPointer = (event: PointerEvent, cancelled: boolean) => {
    if (pointerId !== event.pointerId) return;
    try { capsule.releasePointerCapture(pointerId); } catch {}
    const wasMoved = moved;
    pointerId = null;
    moved = false;
    dragPending = false;
    capsule.classList.remove('dragging');
    if (wasMoved) {
      void invoke<WorkbenchStatePayload>('commit_edge_capsule')
        .then(applySnapshot)
        .catch(err => reportFrontendError('error', 'capsule.commit', String(err)));
    } else if (!cancelled && !toggling) {
      toggling = true;
      void invoke<WorkbenchStatePayload>('toggle_main_workbench')
        .then(applySnapshot)
        .catch(err => reportFrontendError('error', 'capsule.toggle', String(err)))
        .finally(() => { toggling = false; });
    }
  };

  window.addEventListener('pointerup', event => finishPointer(event, false));
  window.addEventListener('pointercancel', event => finishPointer(event, true));

  capsule.addEventListener('keydown', event => {
    if ((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') {
      event.preventDefault();
      void invoke('open_capsule_menu', { fromKeyboard: true })
        .catch(err => reportFrontendError('error', 'capsule.menu.key', String(err)));
      return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && !toggling) {
      event.preventDefault();
      toggling = true;
      void invoke<WorkbenchStatePayload>('toggle_main_workbench')
        .then(applySnapshot)
        .catch(err => reportFrontendError('error', 'capsule.key', String(err)))
        .finally(() => { toggling = false; });
    }
  });

  capsule.addEventListener('contextmenu', event => {
    event.preventDefault();
    void invoke('open_capsule_menu')
      .catch(err => reportFrontendError('error', 'capsule.menu', String(err)));
  });
}

/* =========================================================
   2. NATIVE QUICK CHAT POPOVER (?view=quick-chat · Alt+Space)
   Single self-contained topmost window: input + model menu + reply
   ========================================================= */
async function bootNativeQuickChat() {
  const { setupChat } = await import('./chat');
  const dockRoot = document.getElementById('dockRoot');
  const modelPop = document.getElementById('dockModelPop');
  const replyEl = document.getElementById('reply');

  let resizeRaf = 0;
  let lastSentHeight = 0;
  let contextMenuMinHeight = 0;
  const syncHeight = () => {
    if (resizeRaf) return;
    resizeRaf = window.requestAnimationFrame(() => {
      resizeRaf = 0;
      const measured = Math.ceil((dockRoot?.getBoundingClientRect().height || 58) + 24);
      const next = Math.max(76, Math.min(480, Math.max(measured, contextMenuMinHeight)));
      if (Math.abs(next - lastSentHeight) < 2) return;
      lastSentHeight = next;
      void invoke('set_quick_chat_height', { height: next }).catch(() => {});
    });
  };

  // C2 & C3: Install global context menu BEFORE Quick Chat window capture Escape listener
  installGlobalContextMenu({
    view: 'quick-chat',
    nativeWindows: true,
    toast,
    onMenuBoundsChange(requiredHeight) {
      contextMenuMinHeight = requiredHeight ?? 0;
      syncHeight();
    },
  });

  const chat = setupChat(nativeWindows, () => {}, toast, {
    standaloneHistory: false,
    standaloneSettings: true,
    onDockLayoutChange: syncHeight,
    onOpenHistory: () => {
      closeContextMenu({ restoreFocus: false });
      void invoke('handoff_quick_chat_to_main', { chatId: chat.getActiveChatId() || null })
        .catch(err => reportFrontendError('error', 'quickChat.handoff', String(err)));
    },
    onOpenSettings: () => {
      closeContextMenu({ restoreFocus: false });
      void invoke('hide_quick_chat').catch(() => {});
      void invoke('show_main_workbench', { tab: 'settings', section: 'models' })
        .catch(err => reportFrontendError('error', 'quickChat.settings', String(err)));
    },
  });

  registerContextMenuProvider({
    id: 'quick-chat-shell',
    priority: 30,
    match(ctx) {
      if (typeof ctx.target.closest !== 'function') return false;
      if (!ctx.target.closest('#quickChatRoot, #dockRoot')) return false;
      if (ctx.editable || ctx.selectionText) return false;
      return !ctx.target.closest('#replyTxt');
    },
    build() {
      const sendBtn = document.getElementById('sendChat') as HTMLButtonElement | null;
      const streaming = sendBtn?.dataset.streaming === 'true';
      return [
        {
          id: 'qc-switch-model',
          label: '切换 AI 模型',
          icon: 'sparkles',
          disabled: streaming,
          onSelect: () => {
            if (!modelPop) return;
            modelPop.classList.add('open');
            document.getElementById('dockModelPill')?.setAttribute('aria-expanded', 'true');
            syncHeight();
          },
        },
        {
          id: 'qc-handoff-main',
          label: '转入主工作台',
          icon: 'chat',
          onSelect: () => {
            void invoke('handoff_quick_chat_to_main', { chatId: chat.getActiveChatId() || null })
              .catch(err => reportFrontendError('error', 'quickChat.handoff', String(err)));
          },
        },
        {
          id: 'qc-open-settings',
          label: '打开模型设置',
          icon: 'settings',
          onSelect: () => {
            void invoke('hide_quick_chat').catch(() => {});
            void invoke('show_main_workbench', { tab: 'settings', section: 'models' })
              .catch(err => reportFrontendError('error', 'quickChat.settings', String(err)));
          },
        },
        { type: 'separator' },
        {
          id: 'qc-close',
          label: '关闭快捷对话',
          icon: 'close',
          shortcut: 'Esc',
          onSelect: () => void invoke('hide_quick_chat').catch(() => {}),
        },
      ];
    },
  });

  if (typeof ResizeObserver === 'function' && dockRoot) {
    const observer = new ResizeObserver(() => syncHeight());
    observer.observe(dockRoot);
  }
  syncHeight();

  // Allow dragging the Quick Chat popover by its bar handle or reply header.
  bindNativeTitlebarDrag(document.getElementById('cmd'));
  bindNativeTitlebarDrag(document.querySelector('#reply .rh'));
  document.getElementById('qcCloseBtn')?.addEventListener('click', () => {
    closeContextMenu({ restoreFocus: false });
    void invoke('hide_quick_chat').catch(() => {});
  });

  window.addEventListener('keydown', event => {
    if (isContextMenuOpen()) return;
    if (event.key !== 'Escape' || event.isComposing) return;
    if (document.querySelector('dialog[open]')) return;
    if (modelPop?.classList.contains('open')) {
      modelPop.classList.remove('open');
      document.getElementById('dockModelPill')?.setAttribute('aria-expanded', 'false');
      syncHeight();
      return;
    }
    const sendBtn = document.getElementById('sendChat') as HTMLButtonElement | null;
    if (sendBtn?.dataset.streaming === 'true' || document.getElementById('cmd')?.classList.contains('busy')) {
      event.preventDefault();
      sendBtn?.click();
      return;
    }
    if (replyEl?.classList.contains('show')) {
      replyEl.classList.remove('show');
      syncHeight();
      return;
    }
    event.preventDefault();
    void invoke('hide_quick_chat').catch(() => {});
  }, true);

  void fetchPreferencesSafe()
    .then(p => {
      syncAppearance(p.theme, p.fontSize);
      syncHeight();
    })
    .catch(() => {});

  void listen<unknown>('trove:preferences-updated', event => {
    const next = normalizePreferences(event.payload);
    syncAppearance(next.theme, next.fontSize);
    syncHeight();
  }).catch(() => {});

  void listen('trove:quick-chat-shown', () => {
    closeContextMenu({ restoreFocus: false });
    syncHeight();
    window.setTimeout(() => chat.focusInput(), 20);
  }).catch(() => {});

  void listen<Settings[]>('jarvis:models-updated', e => {
    if (Array.isArray(e.payload)) chat.syncExternalModels(e.payload);
  }).catch(() => {});

  void listen<{ activeId?: string; sender?: string }>('jarvis:chat-updated', e => {
    void chat.reloadHistory(e.payload?.activeId, e.payload?.sender);
  }).catch(() => {});
}

/* =========================================================
   3. NATIVE SINGLE MAIN WORKBENCH (?view=main)
   All 5 views share one JS runtime & state; heavy tabs lazy-loaded on demand
   ========================================================= */
async function bootNativeMain() {
  // C2: Install global context menu BEFORE any window keydown listeners
  installGlobalContextMenu({
    view: 'main',
    nativeWindows: true,
    toast,
  });

  const { setupChat } = await import('./chat');

  // Move the shared chat composer bar cleanly into the Main Workbench Chat panel.
  const composerSlot = document.getElementById('wbChatComposerSlot');
  const cmdWrap = document.getElementById('cmdWrap');
  if (composerSlot && cmdWrap) composerSlot.append(cmdWrap);

  let activeTab: WorkbenchTab = 'chat';
  let prefs = await fetchPreferencesSafe();
  syncAppearance(prefs.theme, prefs.fontSize);
  let wbState: WorkbenchStatePayload = {
    mainVisible: true,
    mainMaximized: false,
    quickChatVisible: false,
    capsule: defaultCapsuleConfig(),
    hotkeyEnabled: prefs.quickChatHotkeyEnabled,
    hotkeyRegistered: false,
    hotkeyError: null,
    fullscreenHidden: false,
  };

  const titleEl = document.getElementById('wbTitle');
  const navBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('#wbRail .wb-nav-btn[data-tab]'));
  const panels: Record<WorkbenchTab, HTMLElement | null> = {
    chat: document.getElementById('chatPanel'),
    news: document.getElementById('newsDialog'),
    trending: document.getElementById('trendDialog'),
    cloud: document.getElementById('cloudVaultDialog'),
    settings: document.getElementById('settingsDialog'),
  };

  type NewsCtrl = ReturnType<typeof import('./news').setupNews>;
  type TrendingCtrl = ReturnType<typeof import('./trending').setupTrending>;
  let newsCtrl: NewsCtrl | null = null;
  let newsPromise: Promise<NewsCtrl> | null = null;
  const ensureNews = () => {
    newsPromise ??= import('./news').then(({ setupNews }) => {
      newsCtrl = setupNews(true, () => chat.getModels(), toast, {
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
      trendingCtrl = setupTrending(true, () => chat.getModels(), toast, {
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
        nativeWindows: true,
        standalone: true,
        getModels: () => chat.getModels(),
        onOpenAiSettings: () => switchTab('settings', 'models'),
        onOpenCloudSettings: () => switchTab('settings', 'cloud'),
        onOpenCloudSecrets: () => switchTab('cloud', undefined, 'vault'),
        onStatusChange: status => {
          const dot = document.getElementById('cloudNavDot');
          if (dot) dot.dataset.state = status.connected ? 'connected' : 'disconnected';
        },
        onToast: message => toast(message),
      });
      return cloudCtrl;
    });
    return cloudControllerPromise;
  };

  type UpdaterCtrl = ReturnType<typeof import('./updater').initUpdater>;
  let updaterCtrl: UpdaterCtrl | null = null;
  let updaterPromise: Promise<UpdaterCtrl> | null = null;
  let updaterBootTimer: number | null = null;
  const ensureUpdater = (autoCheckDelayMs = 8_000) => {
    if (updaterBootTimer !== null) {
      window.clearTimeout(updaterBootTimer);
      updaterBootTimer = null;
    }
    updaterPromise ??= import('./updater').then(({ initUpdater }) => {
      updaterCtrl = initUpdater({
        nativeWindows: true,
        toast,
        autoCheckDelayMs,
      });
      return updaterCtrl;
    });
    return updaterPromise;
  };
  updaterBootTimer = window.setTimeout(() => {
    updaterBootTimer = null;
    void ensureUpdater(0);
  }, 8_000);

  const isWindowVisible = () => wbState.mainVisible && !document.hidden;

  const syncBackgroundModules = () => {
    const visible = isWindowVisible();
    newsCtrl?.(visible && activeTab === 'news');
    trendingCtrl?.sync(visible && activeTab === 'trending');
    if (!visible) cloudCtrl?.onWindowHidden();
  };

  document.addEventListener('visibilitychange', syncBackgroundModules);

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
    syncBackgroundModules();
    if (tab === 'chat') {
      chat.setHistoryOpen(true);
      chat.focusInput();
    } else if (tab === 'news') {
      void ensureNews().then(ctrl => {
        if (activeTab === 'news') {
          ctrl(isWindowVisible());
          ctrl.openView();
        }
      });
    } else if (tab === 'trending') {
      void ensureTrending().then(ctrl => {
        if (activeTab === 'trending') {
          ctrl.sync(isWindowVisible());
          ctrl.openView();
        }
      });
    } else if (tab === 'cloud') {
      void ensureCloud().then(ctrl => ctrl.open(cloudSection));
    } else if (tab === 'settings') {
      const dialog = panels.settings;
      dialog?.dispatchEvent(new Event('prepare-settings'));
      applySection(section || 'models');
      desktopCtrl.renderDesktopState();
      if (section === 'desktop') {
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
    onOpen: sec => switchTab('settings', sec),
    onClose: () => switchTab('chat'),
  });
  setupSettings(true, toast);

  const chat = setupChat(true, () => {}, toast, {
    standaloneHistory: true,
    standaloneSettings: true,
    onOpenHistory: () => switchTab('chat'),
    onOpenSettings: () => switchTab('settings', 'models'),
  });

  const desktopCtrl = bindDesktopSettingsControls({
    nativeWindows: true,
    toast,
    getState: () => ({
      capsule: wbState.capsule,
      hotkeyEnabled: wbState.hotkeyEnabled,
      hotkeyRegistered: wbState.hotkeyRegistered,
      hotkeyError: wbState.hotkeyError,
    }),
    getAppearance: () => ({ theme: prefs.theme, fontSize: prefs.fontSize }),
    onChangeTheme: async theme => {
      prefs = await savePreferencesSafe({ ...prefs, theme });
    },
    onChangeFontSize: async fontSize => {
      prefs = await savePreferencesSafe({ ...prefs, fontSize });
    },
    onToggleHotkey: async enabled => {
      wbState = await invoke<WorkbenchStatePayload>('set_quick_chat_hotkey_enabled', { enabled });
    },
    onToggleCapsule: async enabled => {
      wbState = await invoke<WorkbenchStatePayload>('set_edge_capsule_enabled', { enabled });
    },
    onChangeSide: async side => {
      wbState = await invoke<WorkbenchStatePayload>('set_edge_capsule_side', { side });
    },
    onResetCapsule: async () => {
      wbState = await invoke<WorkbenchStatePayload>('reset_edge_capsule');
    },
  });

  syncMaxButton(wbState.mainMaximized);
  void invoke<WorkbenchStatePayload>('get_workbench_state')
    .then(snap => {
      wbState = snap;
      syncMaxButton(wbState.mainMaximized);
      syncBackgroundModules();
      if (activeTab === 'settings') desktopCtrl.renderDesktopState();
    })
    .catch(() => {});

  for (const btn of navBtns) {
    btn.onclick = () => {
      const target = btn.dataset.tab as WorkbenchTab;
      if (VALID_TABS.includes(target)) switchTab(target);
    };
  }

  // Native Titlebar Window Controls
  bindNativeTitlebarDrag(document.getElementById('wbTitlebar'), () => {
    void invoke('toggle_maximize_main_workbench').catch(() => {});
  });
  document.getElementById('wbQuickBtn')?.addEventListener('click', () => {
    void invoke('open_quick_chat').catch(err => reportFrontendError('error', 'main.quick', String(err)));
  });
  document.getElementById('wbMinBtn')?.addEventListener('click', () => {
    void invoke('minimize_main_workbench').catch(() => {});
  });
  document.getElementById('wbMaxBtn')?.addEventListener('click', () => {
    void invoke('toggle_maximize_main_workbench').catch(() => {});
  });
  document.getElementById('wbCloseBtn')?.addEventListener('click', () => {
    closeContextMenu({ restoreFocus: false });
    void invoke('hide_main_workbench').catch(() => {});
  });

  const refreshActiveModule = () => {
    if (activeTab === 'news') newsCtrl?.refresh();
    else if (activeTab === 'trending') trendingCtrl?.refresh();
    else if (activeTab === 'cloud') cloudCtrl?.refreshActive();
  };

  registerContextMenuProvider({
    id: 'main-workbench-shell',
    priority: 30,
    match(ctx) {
      if (typeof ctx.target.closest !== 'function') return false;
      return Boolean(ctx.target.closest('#wbRail, #wbTitlebar'));
    },
    build(ctx) {
      const canRefresh = activeTab === 'news' || activeTab === 'trending' || activeTab === 'cloud';
      if (ctx.target.closest('#wbRail')) {
        const items: ContextMenuEntry[] = [
          { id: 'rail-chat', label: '对话', icon: 'chat', shortcut: 'Ctrl+1', checked: activeTab === 'chat', checkKind: 'radio', onSelect: () => switchTab('chat') },
          { id: 'rail-news', label: '每日新闻', icon: 'news', shortcut: 'Ctrl+2', checked: activeTab === 'news', checkKind: 'radio', onSelect: () => switchTab('news') },
          { id: 'rail-trending', label: 'GitHub 热榜', icon: 'trending', shortcut: 'Ctrl+3', checked: activeTab === 'trending', checkKind: 'radio', onSelect: () => switchTab('trending') },
          { id: 'rail-cloud', label: '云匣', icon: 'cloud', shortcut: 'Ctrl+4', checked: activeTab === 'cloud', checkKind: 'radio', onSelect: () => switchTab('cloud') },
          { id: 'rail-settings', label: '设置', icon: 'settings', shortcut: 'Ctrl+,', checked: activeTab === 'settings', checkKind: 'radio', onSelect: () => switchTab('settings') },
          { type: 'separator' },
          {
            id: 'rail-quick',
            label: '唤出快捷对话',
            icon: 'zap',
            shortcut: 'Alt+Space',
            onSelect: () => void invoke('open_quick_chat').catch(err => reportFrontendError('error', 'main.quick', String(err))),
          },
        ];
        if (canRefresh) {
          items.push({ id: 'rail-refresh', label: '刷新当前模块', icon: 'refresh', onSelect: refreshActiveModule });
        }
        items.push({
          id: 'rail-check-update',
          label: '检查更新',
          icon: 'download',
          onSelect: () => void ensureUpdater(0).then(u => u.checkManual()),
        });
        return items;
      }

      const items: ContextMenuEntry[] = [
        {
          id: 'tb-quick',
          label: '唤出快捷对话',
          icon: 'zap',
          shortcut: 'Alt+Space',
          onSelect: () => void invoke('open_quick_chat').catch(err => reportFrontendError('error', 'main.quick', String(err))),
        },
      ];
      if (canRefresh) {
        items.push({ id: 'tb-refresh', label: '刷新当前模块', icon: 'refresh', onSelect: refreshActiveModule });
      }
      items.push(
        {
          id: 'tb-check-update',
          label: '检查更新',
          icon: 'download',
          onSelect: () => void ensureUpdater(0).then(u => u.checkManual()),
        },
        { type: 'separator' },
        {
          id: 'tb-min',
          label: '最小化',
          icon: 'minimize',
          onSelect: () => void invoke('minimize_main_workbench').catch(() => {}),
        },
        {
          id: 'tb-max',
          label: wbState.mainMaximized ? '还原窗口' : '最大化',
          icon: 'maximize',
          onSelect: () => void invoke('toggle_maximize_main_workbench').catch(() => {}),
        },
        {
          id: 'tb-hide',
          label: '隐藏至系统托盘',
          icon: 'hide',
          onSelect: () => void invoke('hide_main_workbench').catch(() => {}),
        },
      );
      return items;
    },
  });

  // Keyboard Tab Shortcuts
  window.addEventListener('keydown', event => {
    if (isContextMenuOpen()) return;
    if (event.isComposing) return;
    if (
      document.getElementById('updateDialog')?.hasAttribute('open')
      || Boolean(document.querySelector('dialog[open]:not(.wb-panel)'))
    ) {
      return;
    }
    if (event.ctrlKey || event.metaKey) {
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
    } else if (event.key === 'Escape' && activeTab === 'settings') {
      requestCloseSettings();
    }
  });

  // Live Cross-Window Sync (with Quick Chat & Side Capsule)
  void listen<WorkbenchStatePayload>('trove:workbench-state', e => {
    const next = e.payload;
    if (!next || isSameWorkbenchState(wbState, next)) return;
    const visChanged = wbState.mainVisible !== next.mainVisible;
    wbState = next;
    syncMaxButton(wbState.mainMaximized);
    if (visChanged) syncBackgroundModules();
    if (activeTab === 'settings') desktopCtrl.renderDesktopState();
  }).catch(() => {});

  void listen<NavigatePayload>('trove:navigate', e => {
    const tab = (e.payload?.tab || 'chat') as WorkbenchTab;
    const section = (e.payload?.section || undefined) as SettingsSection | undefined;
    if (VALID_TABS.includes(tab)) {
      switchTab(tab, section);
    }
    if (tab === 'chat') {
      void chat.reloadHistory(e.payload?.chatId || undefined);
    }
  }).catch(() => {});

  void listen<Settings[]>('jarvis:models-updated', e => {
    if (Array.isArray(e.payload)) {
      chat.syncExternalModels(e.payload);
      trendingCtrl?.refreshModels();
    }
  }).catch(() => {});

  void listen<{ activeId?: string; sender?: string }>('jarvis:chat-updated', e => {
    void chat.reloadHistory(e.payload?.activeId, e.payload?.sender);
  }).catch(() => {});

  void listen<unknown>('trove:preferences-updated', e => {
    prefs = normalizePreferences(e.payload);
    syncAppearance(prefs.theme, prefs.fontSize);
    if (activeTab === 'settings') desktopCtrl.renderDesktopState();
    trendingCtrl?.applyPreferences({
      trendingPeriod: prefs.trendingPeriod,
      trendingModelId: prefs.trendingModelId,
    });
  }).catch(() => {});

  switchTab('chat');
}

/* =========================================================
   BOOT DISPATCHER
   ========================================================= */
switch (view) {
  case 'capsule':
    bootNativeCapsule();
    break;
  case 'quick-chat':
    void bootNativeQuickChat();
    break;
  case 'main':
    void bootNativeMain();
    break;
  default:
    void import('./previewSimulator').then(({ bootPreviewSimulator }) =>
      bootPreviewSimulator({
        fetchPreferencesSafe,
        savePreferencesSafe,
        syncAppearance,
        syncMaxButton,
        toast,
      }),
    );
    break;
}
