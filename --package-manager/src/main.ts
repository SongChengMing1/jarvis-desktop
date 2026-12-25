import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  defaultAutostartStatus,
  describeAutostartStatus,
  loadPreviewAutostart,
  normalizeAutostartStatus,
  savePreviewAutostart,
  type AutostartStatus,
} from './autostart';
import {
  capsuleFromPointer,
  defaultCapsuleConfig,
  loadPreviewCapsule,
  normalizeCapsuleConfig,
  resolveCapsuleTop,
  savePreviewCapsule,
  type CapsuleConfig,
  type EdgeSide,
} from './capsule';
import type { Settings } from './chat';
import {
  createFrontendErrorReporter,
  defaultDiagnostics,
  formatVersionBadge,
  installGlobalErrorHooks,
  normalizeDiagnostics,
} from './diagnostics';
import {
  applyAppearanceToDocument,
  defaultPreferences,
  loadCachedAppearance,
  loadPreviewPreferences,
  normalizeFontSize,
  normalizePreferences,
  normalizeTheme,
  saveCachedAppearance,
  savePreviewPreferences,
  type FontSizePreset,
  type HudPreferences,
  type ThemeId,
} from './preferences';
import {
  applySection,
  configureSettingsHost,
  flashSettingsSync,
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

function syncMaxButton(maximized: boolean) {
  const btn = document.getElementById('wbMaxBtn');
  if (!btn) return;
  const label = maximized ? '还原' : '最大化';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.innerHTML = maximized
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="12" height="12" rx="2"/><path d="M5 15V6a1 1 0 0 1 1-1h9"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>';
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

  const applySnapshot = (snapshot: WorkbenchStatePayload | null | undefined) => {
    if (!snapshot) return;
    const cfg = normalizeCapsuleConfig(snapshot.capsule);
    capsule.dataset.side = cfg.side;
    capsule.classList.toggle('active', Boolean(snapshot.mainVisible));
    capsule.setAttribute('aria-pressed', String(Boolean(snapshot.mainVisible)));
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
  const syncHeight = () => {
    if (resizeRaf) return;
    resizeRaf = window.requestAnimationFrame(() => {
      resizeRaf = 0;
      const measured = Math.ceil((dockRoot?.getBoundingClientRect().height || 58) + 24);
      const next = Math.max(76, Math.min(480, measured));
      if (Math.abs(next - lastSentHeight) < 2) return;
      lastSentHeight = next;
      void invoke('set_quick_chat_height', { height: next }).catch(() => {});
    });
  };

  const chat = setupChat(nativeWindows, () => {}, toast, {
    standaloneHistory: false,
    standaloneSettings: true,
    onDockLayoutChange: syncHeight,
    onOpenHistory: () => {
      void invoke('handoff_quick_chat_to_main', { chatId: chat.getActiveChatId() || null })
        .catch(err => reportFrontendError('error', 'quickChat.handoff', String(err)));
    },
    onOpenSettings: () => {
      void invoke('hide_quick_chat').catch(() => {});
      void invoke('show_main_workbench', { tab: 'settings', section: 'models' })
        .catch(err => reportFrontendError('error', 'quickChat.settings', String(err)));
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
    void invoke('hide_quick_chat').catch(() => {});
  });

  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing) return;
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
   SHARED DESKTOP SETTINGS CONTROLS (Native Main & Preview)
   ========================================================= */
interface DesktopSettingsHost {
  getState: () => {
    capsule: CapsuleConfig;
    hotkeyEnabled: boolean;
    hotkeyRegistered: boolean;
    hotkeyError: string | null;
  };
  getAppearance: () => { theme: ThemeId; fontSize: FontSizePreset };
  onChangeTheme: (theme: ThemeId) => Promise<void>;
  onChangeFontSize: (fontSize: FontSizePreset) => Promise<void>;
  onToggleHotkey: (enabled: boolean) => Promise<void>;
  onToggleCapsule: (enabled: boolean) => Promise<void>;
  onChangeSide: (side: EdgeSide) => Promise<void>;
  onResetCapsule: () => Promise<void>;
}

let recoveryToastShown = false;

function bindDesktopSettingsControls(host: DesktopSettingsHost) {
  const themeGrid = document.getElementById('appearanceThemes');
  const fontSizeBlade = document.getElementById('fontSizeBlade');
  const hotkeyInput = document.getElementById('prefQuickChatHotkey') as HTMLInputElement | null;
  const hotkeyBadge = document.getElementById('hotkeyStateBadge');
  const capsuleInput = document.getElementById('prefCapsuleEnabled') as HTMLInputElement | null;
  const sideBlade = document.getElementById('capsuleSideBlade');
  const resetBtn = document.getElementById('resetCapsuleBtn') as HTMLButtonElement | null;
  const autostartInput = document.getElementById('prefAutostart') as HTMLInputElement | null;
  const autostartBadge = document.getElementById('autostartStateBadge');
  const openLogsBtn = document.getElementById('openLogsDir') as HTMLButtonElement | null;
  const versionBadge = document.getElementById('appVersionBadge');
  const statusEl = document.getElementById('desktopSettingsStatus');

  const renderDesktopState = () => {
    const st = host.getState();
    const appearance = host.getAppearance();
    if (themeGrid) {
      for (const btn of Array.from(themeGrid.querySelectorAll<HTMLButtonElement>('button[data-theme-opt]'))) {
        const active = btn.dataset.themeOpt === appearance.theme;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-checked', String(active));
      }
    }
    if (fontSizeBlade) {
      for (const btn of Array.from(fontSizeBlade.querySelectorAll<HTMLButtonElement>('button[data-font-size]'))) {
        const active = btn.dataset.fontSize === appearance.fontSize;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
    }
    if (hotkeyInput) hotkeyInput.checked = st.hotkeyEnabled;
    if (hotkeyBadge) {
      if (!st.hotkeyEnabled) {
        hotkeyBadge.textContent = '已关闭';
        hotkeyBadge.dataset.tone = 'muted';
      } else if (st.hotkeyError) {
        hotkeyBadge.textContent = '热键冲突';
        hotkeyBadge.dataset.tone = 'warn';
      } else {
        hotkeyBadge.textContent = nativeWindows ? (st.hotkeyRegistered ? '已生效' : '') : '预览可用';
        hotkeyBadge.dataset.tone = 'ok';
      }
    }
    if (statusEl) {
      if (st.hotkeyError) {
        statusEl.textContent = st.hotkeyError;
        statusEl.dataset.source = 'hotkey';
      } else if (statusEl.dataset.source === 'hotkey') {
        statusEl.textContent = '';
        delete statusEl.dataset.source;
      }
    }
    if (capsuleInput) capsuleInput.checked = st.capsule.enabled;
    if (sideBlade) {
      for (const btn of Array.from(sideBlade.querySelectorAll<HTMLButtonElement>('button[data-side]'))) {
        btn.classList.toggle('active', btn.dataset.side === st.capsule.side);
      }
    }
  };

  let autostartStatus: AutostartStatus = nativeWindows
    ? defaultAutostartStatus(true)
    : loadPreviewAutostart();
  const renderAutostart = () => {
    const vm = describeAutostartStatus(autostartStatus, nativeWindows);
    if (autostartInput) {
      autostartInput.checked = vm.checked;
      autostartInput.disabled = vm.disabled;
    }
    if (autostartBadge) {
      autostartBadge.textContent = vm.badgeText;
      autostartBadge.dataset.tone = vm.badgeTone;
    }
  };

  renderDesktopState();
  renderAutostart();

  if (themeGrid) {
    for (const btn of Array.from(themeGrid.querySelectorAll<HTMLButtonElement>('button[data-theme-opt]'))) {
      btn.onclick = () => {
        const nextTheme = normalizeTheme(btn.dataset.themeOpt);
        void host.onChangeTheme(nextTheme)
          .then(() => {
            renderDesktopState();
            flashSettingsSync('✓ 已同步');
          })
          .catch(err => toast(String(err)));
      };
    }
  }

  if (fontSizeBlade) {
    for (const btn of Array.from(fontSizeBlade.querySelectorAll<HTMLButtonElement>('button[data-font-size]'))) {
      btn.onclick = () => {
        const nextSize = normalizeFontSize(btn.dataset.fontSize);
        void host.onChangeFontSize(nextSize)
          .then(() => {
            renderDesktopState();
            flashSettingsSync('✓ 已同步');
          })
          .catch(err => toast(String(err)));
      };
    }
  }

  if (nativeWindows) {
    void invoke<unknown>('get_autostart_status')
      .then(raw => { autostartStatus = normalizeAutostartStatus(raw); renderAutostart(); })
      .catch(() => {});
    void invoke<unknown>('get_app_diagnostics')
      .then(raw => {
        const diag = normalizeDiagnostics(raw, true);
        if (versionBadge) versionBadge.textContent = formatVersionBadge(diag.version);
        if (diag.configRecoveryBackup && !recoveryToastShown) {
          recoveryToastShown = true;
          toast('检测到配置文件异常，已自动备份并恢复默认设置');
        }
      })
      .catch(() => {
        if (versionBadge) versionBadge.textContent = formatVersionBadge(defaultDiagnostics(true).version);
      });
  } else if (versionBadge) {
    versionBadge.textContent = formatVersionBadge(defaultDiagnostics(false).version);
  }

  if (hotkeyInput) {
    hotkeyInput.onchange = async () => {
      const desired = hotkeyInput.checked;
      hotkeyInput.disabled = true;
      try {
        await host.onToggleHotkey(desired);
        if (statusEl) statusEl.textContent = '';
        toast(desired ? '已启用 Alt+Space 全局快捷键' : '已关闭全局快捷键');
      } catch (err) {
        if (statusEl) statusEl.textContent = typeof err === 'string' ? err : '快捷键设置失败';
        toast(typeof err === 'string' ? err : '快捷键设置失败');
      } finally {
        hotkeyInput.disabled = false;
        renderDesktopState();
      }
    };
  }

  if (capsuleInput) {
    capsuleInput.onchange = async () => {
      const desired = capsuleInput.checked;
      capsuleInput.disabled = true;
      try {
        await host.onToggleCapsule(desired);
        toast(desired ? '已显示侧边悬浮胶囊' : '已隐藏侧边悬浮胶囊');
      } catch (err) {
        toast(String(err));
      } finally {
        capsuleInput.disabled = false;
        renderDesktopState();
      }
    };
  }

  if (sideBlade) {
    for (const btn of Array.from(sideBlade.querySelectorAll<HTMLButtonElement>('button[data-side]'))) {
      btn.onclick = () => {
        const side = btn.dataset.side as EdgeSide;
        void host.onChangeSide(side)
          .then(() => {
            renderDesktopState();
            toast(`侧边胶囊已移至${side === 'left' ? '左侧' : '右侧'}边缘`);
          })
          .catch(err => toast(String(err)));
      };
    }
  }

  if (resetBtn) {
    resetBtn.onclick = () => {
      void host.onResetCapsule()
        .then(() => {
          renderDesktopState();
          toast('已重置侧边胶囊至右侧默认位置');
        })
        .catch(err => toast(String(err)));
    };
  }

  if (autostartInput) {
    autostartInput.onchange = async () => {
      const desired = autostartInput.checked;
      if (!nativeWindows) {
        savePreviewAutostart(desired);
        autostartStatus = loadPreviewAutostart();
        renderAutostart();
        toast(desired ? '已开启开机自启动（预览）' : '已关闭开机自启动（预览）');
        return;
      }
      autostartInput.disabled = true;
      try {
        const raw = await invoke<unknown>('set_autostart_enabled', { enabled: desired });
        autostartStatus = normalizeAutostartStatus(raw);
        if (statusEl) statusEl.textContent = '';
        toast(desired ? '已开启开机自启动' : '已关闭开机自启动');
      } catch (err) {
        autostartInput.checked = autostartStatus.enabled;
        if (statusEl) statusEl.textContent = typeof err === 'string' ? err : '开机自启动设置失败';
      } finally {
        renderAutostart();
      }
    };
  }

  if (openLogsBtn) {
    openLogsBtn.onclick = () => {
      if (!nativeWindows) {
        toast('浏览器预览模式下不生成本地日志');
        return;
      }
      void invoke('open_logs_dir').catch(err => toast(String(err)));
    };
  }

  return { renderDesktopState };
}

/* =========================================================
   3. NATIVE SINGLE MAIN WORKBENCH (?view=main)
   All 5 views share one JS runtime & state (zero cross-window desync)
   ========================================================= */
async function bootNativeMain() {
  const [{ setupChat }, { setupNews }, { setupTrending }] = await Promise.all([
    import('./chat'),
    import('./news'),
    import('./trending'),
  ]);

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

  let cloudControllerPromise: Promise<{ open: (sec?: 'files' | 'notes' | 'vault') => void; ensureLoaded: () => void }> | null = null;
  const ensureCloud = () => {
    cloudControllerPromise ??= import('./cloudVault').then(({ initCloudVault }) => initCloudVault({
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
    }));
    return cloudControllerPromise;
  };

  panels.settings?.addEventListener('settings-section-changed', event => {
    if ((event as CustomEvent<SettingsSection>).detail === 'cloud') {
      void ensureCloud().then(ctrl => ctrl.ensureLoaded());
    }
  });

  const applyTabSwitch = (
    tab: WorkbenchTab,
    section?: SettingsSection,
    cloudSection?: 'files' | 'notes' | 'vault',
  ) => {
    activeTab = tab;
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
    if (tab === 'chat') {
      chat.setHistoryOpen(true);
      chat.focusInput();
    } else if (tab === 'news') {
      news.openView();
    } else if (tab === 'trending') {
      trending.openView();
    } else if (tab === 'cloud') {
      void ensureCloud().then(ctrl => ctrl.open(cloudSection));
    } else if (tab === 'settings') {
      const dialog = panels.settings;
      dialog?.dispatchEvent(new Event('prepare-settings'));
      applySection(section || 'models');
      desktopCtrl.renderDesktopState();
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

  const news = setupNews(true, () => chat.getModels(), toast, {
    standalone: true,
    onOpenSettings: () => switchTab('settings', 'feeds'),
  });
  news(true);

  const trending = setupTrending(true, () => chat.getModels(), toast, {
    get: () => ({ trendingPeriod: prefs.trendingPeriod, trendingModelId: prefs.trendingModelId }),
    save: async (patch: { trendingPeriod: Period; trendingModelId: string }) => {
      prefs = await savePreferencesSafe({ ...prefs, ...patch });
    },
  }, { standalone: true });
  trending.sync(true);

  const desktopCtrl = bindDesktopSettingsControls({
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
      desktopCtrl.renderDesktopState();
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
    void invoke('hide_main_workbench').catch(() => {});
  });

  // Keyboard Tab Shortcuts
  window.addEventListener('keydown', event => {
    if (event.isComposing) return;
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
    if (e.payload) {
      wbState = e.payload;
      syncMaxButton(wbState.mainMaximized);
      desktopCtrl.renderDesktopState();
    }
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
      trending.refreshModels();
    }
  }).catch(() => {});

  void listen<{ activeId?: string; sender?: string }>('jarvis:chat-updated', e => {
    void chat.reloadHistory(e.payload?.activeId, e.payload?.sender);
  }).catch(() => {});

  void listen<unknown>('trove:preferences-updated', e => {
    prefs = normalizePreferences(e.payload);
    syncAppearance(prefs.theme, prefs.fontSize);
    desktopCtrl.renderDesktopState();
    trending.applyPreferences({
      trendingPeriod: prefs.trendingPeriod,
      trendingModelId: prefs.trendingModelId,
    });
  }).catch(() => {});

  switchTab('chat');
}

/* =========================================================
   4. BROWSER PREVIEW SIMULATOR (?view=preview)
   Runs real Trove modules with simulated Workbench + Quick Chat + Capsule
   ========================================================= */
async function bootPreviewSimulator() {
  const [{ setupChat }, { setupNews }, { setupTrending }] = await Promise.all([
    import('./chat'),
    import('./news'),
    import('./trending'),
  ]);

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
  const capsuleMenu = document.getElementById('capsuleMenu');
  const trayMenu = document.getElementById('trayMenu');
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
    if (capsuleMenu) capsuleMenu.hidden = true;
    if (trayMenu) trayMenu.hidden = true;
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
    const flipLabel = document.getElementById('capsuleFlipBtn')?.querySelector('span');
    if (flipLabel) flipLabel.textContent = capsuleCfg.side === 'right' ? '移至左侧边缘' : '移至右侧边缘';
    const trayCapLabel = document.getElementById('trayCapsuleBtn')?.querySelector('span');
    if (trayCapLabel) trayCapLabel.textContent = capsuleCfg.enabled ? '隐藏侧边胶囊' : '显示侧边胶囊';

    if (simFullscreen) simFullscreen.hidden = !fullscreen;
    document.getElementById('previewFsBtn')?.classList.toggle('active', fullscreen);
    document.getElementById('previewBrowserBtn')?.classList.toggle('active', browserOpen && !browserMinimized);
  };

  const openQuickChat = () => {
    quickChatOpen = true;
    dockComposerToQuickChat();
    chat.setHistoryOpen(false);
    syncPreviewWindows();
    window.setTimeout(() => chat.focusInput(), 20);
  };

  const closeQuickChat = () => {
    if (!quickChatOpen) return;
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

  let cloudControllerPromise: Promise<{ open: (sec?: 'files' | 'notes' | 'vault') => void; ensureLoaded: () => void }> | null = null;
  const ensureCloud = () => {
    cloudControllerPromise ??= import('./cloudVault').then(({ initCloudVault }) => initCloudVault({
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
    }));
    return cloudControllerPromise;
  };

  panels.settings?.addEventListener('settings-section-changed', event => {
    if ((event as CustomEvent<SettingsSection>).detail === 'cloud') {
      void ensureCloud().then(ctrl => ctrl.ensureLoaded());
    }
  });

  const applyTabSwitch = (
    tab: WorkbenchTab,
    section?: SettingsSection,
    cloudSection?: 'files' | 'notes' | 'vault',
  ) => {
    activeTab = tab;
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
    if (tab === 'chat') {
      chat.setHistoryOpen(!quickChatOpen);
    } else if (tab === 'news') {
      news.openView();
    } else if (tab === 'trending') {
      trending.openView();
    } else if (tab === 'cloud') {
      void ensureCloud().then(ctrl => ctrl.open(cloudSection));
    } else if (tab === 'settings') {
      panels.settings?.dispatchEvent(new Event('prepare-settings'));
      applySection(section || 'models');
      desktopCtrl.renderDesktopState();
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

  const news = setupNews(false, () => chat.getModels(), toast, {
    standalone: true,
    onOpenSettings: () => switchTab('settings', 'feeds'),
  });
  news(true);

  const trending = setupTrending(false, () => chat.getModels(), toast, {
    get: () => ({ trendingPeriod: prefs.trendingPeriod, trendingModelId: prefs.trendingModelId }),
    save: async (patch: { trendingPeriod: Period; trendingModelId: string }) => {
      prefs = await savePreferencesSafe({ ...prefs, ...patch });
    },
  }, { standalone: true });
  trending.sync(true);

  const desktopCtrl = bindDesktopSettingsControls({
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
    wbMinimized = true; wbFocused = false; syncPreviewWindows();
  });
  document.getElementById('wbMaxBtn')?.addEventListener('click', () => {
    wbMaximized = !wbMaximized; syncPreviewWindows();
  });
  document.getElementById('wbCloseBtn')?.addEventListener('click', () => {
    wbVisible = false; wbFocused = false; syncPreviewWindows();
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
      hideMenus();
      if (!capsuleMenu) return;
      capsuleMenu.hidden = false;
      const w = capsuleMenu.offsetWidth || 180;
      const h = capsuleMenu.offsetHeight || 260;
      const x = capsuleCfg.side === 'right' ? window.innerWidth - w - 44 : 44;
      const y = Math.max(54, Math.min(window.innerHeight - 54 - h, event.clientY - 20));
      capsuleMenu.style.left = `${x}px`;
      capsuleMenu.style.top = `${y}px`;
    });
  }

  capsuleMenu?.addEventListener('click', event => {
    const btn = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act || '';
    hideMenus();
    if (act === 'quick') openQuickChat();
    else if (act.startsWith('tab:')) wakeWorkbench(act.slice(4) as WorkbenchTab);
    else if (act === 'flip') {
      capsuleCfg = { ...capsuleCfg, side: capsuleCfg.side === 'right' ? 'left' : 'right' };
      savePreviewCapsule(capsuleCfg);
      syncPreviewWindows();
      desktopCtrl.renderDesktopState();
    } else if (act === 'hide-capsule') {
      capsuleCfg = { ...capsuleCfg, enabled: false };
      savePreviewCapsule(capsuleCfg);
      syncPreviewWindows();
      desktopCtrl.renderDesktopState();
      toast('已隐藏侧边胶囊，可在托盘或设置中重新开启');
    }
  });

  document.getElementById('previewTrayBtn')?.addEventListener('click', event => {
    event.stopPropagation();
    if (!trayMenu) return;
    const willOpen = trayMenu.hidden;
    hideMenus();
    if (!willOpen) return;
    trayMenu.hidden = false;
    const w = trayMenu.offsetWidth || 180;
    const h = trayMenu.offsetHeight || 200;
    trayMenu.style.left = `${window.innerWidth - w - 16}px`;
    trayMenu.style.top = `${window.innerHeight - 52 - h}px`;
  });

  trayMenu?.addEventListener('click', event => {
    const btn = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-tact]');
    if (!btn) return;
    const act = btn.dataset.tact;
    hideMenus();
    if (act === 'show-main') wakeWorkbench();
    else if (act === 'quick') openQuickChat();
    else if (act === 'settings') wakeWorkbench('settings');
    else if (act === 'toggle-capsule') {
      capsuleCfg = { ...capsuleCfg, enabled: !capsuleCfg.enabled };
      savePreviewCapsule(capsuleCfg);
      syncPreviewWindows();
      desktopCtrl.renderDesktopState();
    } else if (act === 'reset-capsule') {
      capsuleCfg = defaultCapsuleConfig();
      savePreviewCapsule(capsuleCfg);
      syncPreviewWindows();
      desktopCtrl.renderDesktopState();
      toast('已重置侧边胶囊位置');
    }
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
    if (!target?.closest('.ctx-menu, #previewTrayBtn')) hideMenus();
    if (!target?.closest('.desk-icon')) {
      for (const other of Array.from(document.querySelectorAll('#previewDesktopIcons .desk-icon'))) {
        other.classList.remove('selected');
      }
    }
  });

  window.addEventListener('keydown', event => {
    if (event.isComposing) return;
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
      if (capsuleMenu && !capsuleMenu.hidden || trayMenu && !trayMenu.hidden) { hideMenus(); return; }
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
    void bootPreviewSimulator();
    break;
}
