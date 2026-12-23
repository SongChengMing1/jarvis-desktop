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
import type { Settings } from './chat';
import {
  createFrontendErrorReporter,
  defaultDiagnostics,
  formatVersionBadge,
  installGlobalErrorHooks,
  normalizeDiagnostics,
} from './diagnostics';
import {
  defaultEdgePillsLayout,
  EDGE_MODULES,
  EDGE_MODULE_META,
  loadPreviewEdgePills,
  placementFromPointer,
  resolveEdgePillsLayout,
  savePreviewEdgePills,
  type EdgeModule,
  type EdgePillsLayout,
  type EdgeSide,
} from './edgePills';
import {
  defaultPreferences,
  loadPreviewPreferences,
  normalizePreferences,
  savePreviewPreferences,
  type HudPreferences,
} from './preferences';
import {
  applySection,
  configureSettingsHost,
  openSettings,
  requestCloseSettings,
  setupSettings,
  type SettingsSection,
} from './settings';
import type { Period } from './trendingData';

type ViewMode = 'preview' | 'pill' | 'dock' | 'dock-models' | 'dock-reply' | 'news' | 'trending' | 'cloud' | 'chat' | 'settings';
type ModuleWindowKey = 'news' | 'trending' | 'cloud' | 'chat' | 'settings';

interface OverlayStatePayload {
  pills: Record<string, { module: EdgeModule; side: EdgeSide; yRatio: number; open: boolean }>;
  windows: Record<string, boolean>;
}

const nativeWindows = '__TAURI_INTERNALS__' in window && /Windows/i.test(navigator.userAgent);
const params = new URLSearchParams(window.location.search);
const rawView = (params.get('view') || (nativeWindows ? 'dock' : 'preview')) as ViewMode;
const VALID_VIEWS: readonly ViewMode[] = ['preview', 'pill', 'dock', 'dock-models', 'dock-reply', 'news', 'trending', 'cloud', 'chat', 'settings'];
const view: ViewMode = VALID_VIEWS.includes(rawView) ? rawView : (nativeWindows ? 'dock' : 'preview');

document.documentElement.dataset.theme = 'ivory';
document.documentElement.dataset.view = view;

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

/* ---- Native Frameless Window Drag Region Helper ---- */
function bindNativeHeaderDrag(header: HTMLElement | null) {
  if (!nativeWindows || !header) return;
  header.addEventListener('mousedown', event => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, input, select, textarea, a, label, [role="button"]')) return;
    void getCurrentWindow().startDragging().catch(() => {});
  });
}

function focusStandaloneWindow(moduleKey: ModuleWindowKey) {
  window.focus();
  const focusTargets: Record<ModuleWindowKey, string> = {
    news: '#expandedNews',
    trending: '#trendList',
    cloud: '#cloudVaultDialog',
    chat: '#chatPanel',
    settings: '#settingsDialog',
  };
  const el = document.querySelector<HTMLElement>(focusTargets[moduleKey]);
  if (el) {
    if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
    el.focus({ preventScroll: true });
  }
}

function bindNativeEscapeClose(moduleKey: ModuleWindowKey, onClose: () => void) {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.isComposing) return;
    // Only defer ESC to visible inner popovers (never to hidden/other-view #dockModelPop).
    if (document.querySelector(
      '#pillMenu:not([hidden]), #chatHistoryPop:not([hidden]), .cnUploadPop:not([hidden]), .cvMorePop:not([hidden]), .cnAcPop:not([hidden])',
    )) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('focus', () => {
    document.body.dataset.activeModule = moduleKey;
  });
  void listen('jarvis:window-shown', () => {
    document.body.dataset.activeModule = moduleKey;
    window.setTimeout(() => focusStandaloneWindow(moduleKey), 20);
  }).catch(() => {});
  window.setTimeout(() => focusStandaloneWindow(moduleKey), 60);
}

async function fetchModelsSafe(): Promise<Settings[]> {
  if (!nativeWindows) return [];
  try {
    return await invoke<Settings[]>('ai_settings');
  } catch {
    return [];
  }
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
  if (!nativeWindows) {
    savePreviewPreferences(next);
    return next;
  }
  const saved = await invoke<unknown>('save_hud_preferences', { preferences: next });
  return normalizePreferences(saved);
}

/* =========================================================
   1. NATIVE SINGLE EDGE PILL VIEW (?view=pill&module=...)
   Ultra-lightweight: zero heavy module imports!
   ========================================================= */
function bootNativePill() {
  const mod = (params.get('module') || 'news') as EdgeModule;
  const edgeMod: EdgeModule = EDGE_MODULES.includes(mod) ? mod : 'news';
  document.documentElement.dataset.pill = edgeMod;

  const pillMap: Record<EdgeModule, HTMLButtonElement | null> = {
    news: document.getElementById('pillNews') as HTMLButtonElement | null,
    trending: document.getElementById('pillTrending') as HTMLButtonElement | null,
    cloud: document.getElementById('pillCloud') as HTMLButtonElement | null,
  };
  const pill = pillMap[edgeMod];
  const pillMenu = document.getElementById('pillMenu');
  if (!pill) return;

  const applyOverlaySnapshot = (snapshot: OverlayStatePayload | null | undefined) => {
    const info = snapshot?.pills?.[edgeMod];
    if (!info) return;
    pill.dataset.side = info.side;
    pill.classList.toggle('active', Boolean(info.open));
    pill.setAttribute('aria-expanded', String(Boolean(info.open)));
  };

  void invoke<OverlayStatePayload>('get_overlay_state')
    .then(applyOverlaySnapshot)
    .catch(() => {});

  void listen<OverlayStatePayload>('jarvis:overlay-state', event => {
    applyOverlaySnapshot(event.payload);
  }).catch(() => {});

  if (edgeMod === 'cloud') {
    const dot = document.getElementById('cloudPillDot');
    void listen<{ connected?: boolean }>('jarvis:cloud-status-updated', event => {
      if (dot) dot.dataset.state = event.payload?.connected ? 'connected' : 'disconnected';
    }).catch(() => {});
  }

  let pointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let moved = false;
  let dragInFlight = false;
  let dragPending = false;
  let toggling = false;

  const hideMenu = () => { if (pillMenu) pillMenu.hidden = true; };

  const pumpDrag = () => {
    if (dragInFlight) {
      dragPending = true;
      return;
    }
    dragInFlight = true;
    dragPending = false;
    void invoke<OverlayStatePayload>('drag_edge_pill', { module: edgeMod })
      .then(applyOverlaySnapshot)
      .catch(err => reportFrontendError('error', 'pill.drag', String(err)))
      .finally(() => {
        dragInFlight = false;
        if (dragPending && pointerId !== null && moved) {
          pumpDrag();
        }
      });
  };

  pill.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    hideMenu();
    pointerId = event.pointerId;
    startX = event.screenX;
    startY = event.screenY;
    moved = false;
    try { pill.setPointerCapture(pointerId); } catch {}
  });

  const handleMove = (event: PointerEvent) => {
    if (pointerId !== event.pointerId) return;
    if (!moved && Math.hypot(event.screenX - startX, event.screenY - startY) > 5) {
      moved = true;
      pill.classList.add('dragging');
    }
    if (!moved) return;
    pumpDrag();
  };

  const finishPointer = (event: PointerEvent, cancelled: boolean) => {
    if (pointerId !== event.pointerId) return;
    try { pill.releasePointerCapture(pointerId); } catch {}
    const wasMoved = moved;
    pointerId = null;
    moved = false;
    dragPending = false;
    pill.classList.remove('dragging');
    if (wasMoved) {
      void invoke<OverlayStatePayload>('commit_edge_pill', { module: edgeMod })
        .then(applyOverlaySnapshot)
        .catch(err => reportFrontendError('error', 'pill.commit', String(err)));
    } else if (!cancelled && !toggling) {
      toggling = true;
      void invoke<OverlayStatePayload>('toggle_module_window', { module: edgeMod })
        .then(applyOverlaySnapshot)
        .catch(err => reportFrontendError('error', 'pill.toggle', String(err)))
        .finally(() => { toggling = false; });
    }
  };

  window.addEventListener('pointermove', handleMove);
  window.addEventListener('pointerup', event => finishPointer(event, false));
  window.addEventListener('pointercancel', event => finishPointer(event, true));

  // Keyboard activation support (Enter / Space)
  pill.addEventListener('keydown', event => {
    if ((event.key === 'Enter' || event.key === ' ') && !toggling) {
      event.preventDefault();
      toggling = true;
      void invoke<OverlayStatePayload>('toggle_module_window', { module: edgeMod })
        .then(applyOverlaySnapshot)
        .catch(err => reportFrontendError('error', 'pill.key', String(err)))
        .finally(() => { toggling = false; });
    }
  });

  // Non-drag edge docking via right-click toggle
  pill.addEventListener('contextmenu', event => {
    event.preventDefault();
    const nextSide: EdgeSide = pill.dataset.side === 'left' ? 'right' : 'left';
    void invoke<OverlayStatePayload>('dock_edge_pill_side', { module: edgeMod, side: nextSide })
      .then(applyOverlaySnapshot)
      .catch(err => reportFrontendError('error', 'pill.dock', String(err)));
  });
}

/* =========================================================
   2. NATIVE BOTTOM CHAT DOCK VIEW (?view=dock)
   Fixed 748x84 window — model menu & reply bubble live in
   dedicated sibling windows so the dock never jumps or flickers!
   ========================================================= */
async function bootNativeDock() {
  const { setupChat } = await import('./chat');
  const toggleChatBtn = document.getElementById('toggleChat');
  const openSettingsBtn = document.getElementById('openSettings');
  let replyWinShown = false;

  const chat = setupChat(nativeWindows, () => {}, toast, {
    onToggleModelMenu: () => {
      void invoke('toggle_dock_models')
        .catch(err => reportFrontendError('error', 'dock.models', String(err)));
    },
    onReplyUpdate: payload => {
      if (!replyWinShown) {
        replyWinShown = true;
        void invoke('show_dock_reply')
          .catch(err => reportFrontendError('error', 'dock.replyShow', String(err)));
      }
      try { localStorage.setItem('jarvis.lastReply', JSON.stringify(payload)); } catch {}
      void invoke('broadcast_event', { event: 'jarvis:reply-stream', payload })
        .catch(() => {});
    },
    onReplyClose: () => {
      replyWinShown = false;
      void invoke('hide_dock_reply').catch(() => {});
    },
    onOpenHistory: () => {
      replyWinShown = false;
      void invoke('hide_dock_reply').catch(() => {});
      void invoke('toggle_module_window', { module: 'chat' })
        .catch(err => reportFrontendError('error', 'dock.chat', String(err)));
    },
    onOpenSettings: () => {
      void invoke('toggle_module_window', { module: 'settings' })
        .catch(err => reportFrontendError('error', 'dock.settings', String(err)));
    },
  });

  if (openSettingsBtn) {
    openSettingsBtn.onclick = () => {
      void invoke('toggle_module_window', { module: 'settings' })
        .catch(err => reportFrontendError('error', 'dock.settings', String(err)));
    };
  }

  const syncWindowHighlights = (snapshot: OverlayStatePayload | null | undefined) => {
    const chatOpen = Boolean(snapshot?.windows?.chat);
    const settingsOpen = Boolean(snapshot?.windows?.settings);
    toggleChatBtn?.classList.toggle('active', chatOpen);
    toggleChatBtn?.setAttribute('aria-expanded', String(chatOpen));
    openSettingsBtn?.classList.toggle('active', settingsOpen);
    openSettingsBtn?.setAttribute('aria-expanded', String(settingsOpen));
  };

  void invoke<OverlayStatePayload>('get_overlay_state').then(syncWindowHighlights).catch(() => {});
  void listen<OverlayStatePayload>('jarvis:overlay-state', e => syncWindowHighlights(e.payload)).catch(() => {});
  void listen<Settings[]>('jarvis:models-updated', e => {
    if (Array.isArray(e.payload)) chat.syncExternalModels(e.payload);
  }).catch(() => {});
  void listen<{ activeId?: string }>('jarvis:chat-updated', e => {
    void chat.reloadHistory(e.payload?.activeId);
  }).catch(() => {});
  void listen('jarvis:reply-closed', () => { replyWinShown = false; }).catch(() => {});
}

/* =========================================================
   2b. NATIVE ZERO-FLICKER DOCK MODEL POPOVER (?view=dock-models)
   ========================================================= */
async function bootNativeDockModels() {
  const pop = document.getElementById('dockModelPop');
  if (!pop) return;
  pop.classList.add('open');
  let models: Settings[] = [];

  const render = () => {
    pop.replaceChildren();
    if (!models.length) {
      const empty = document.createElement('div');
      empty.className = 'pop-empty';
      empty.textContent = '尚未配置模型，请点击设置图标配置';
      pop.append(empty);
      return;
    }
    const activeId = models[0]?.id;
    for (const config of models) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = config.id === activeId ? 'active' : '';
      const nm = document.createElement('span');
      nm.textContent = config.name || config.model;
      const host = document.createElement('small');
      try { host.textContent = new URL(config.baseUrl).host; } catch { host.textContent = config.model; }
      item.append(nm, host);
      item.onclick = async () => {
        if (config.id !== activeId) {
          try {
            models = await invoke<Settings[]>('save_ai_settings', { settings: config, key: '' });
          } catch (err) {
            reportFrontendError('error', 'dock.models.switch', String(err));
          }
        }
        void invoke('hide_dock_models').catch(() => {});
      };
      pop.append(item);
    }
  };

  const refresh = async () => {
    models = await fetchModelsSafe();
    render();
  };

  await refresh();
  void listen('jarvis:dock-models-shown', () => { void refresh(); }).catch(() => {});
  void listen<Settings[]>('jarvis:models-updated', e => {
    if (Array.isArray(e.payload)) { models = e.payload; render(); }
  }).catch(() => {});
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') void invoke('hide_dock_models').catch(() => {});
  });
}

/* =========================================================
   2c. NATIVE ZERO-FLICKER MODE A REPLY BUBBLE (?view=dock-reply)
   ========================================================= */
async function bootNativeDockReply() {
  const modelEl = document.getElementById('replyModel');
  const beaconEl = document.getElementById('replyBeacon');
  const bodyEl = document.getElementById('replyTxt');
  const closeBtn = document.getElementById('replyX');
  const fullBtn = document.getElementById('replyOpenFull');

  const hideReply = () => {
    void invoke('broadcast_event', { event: 'jarvis:reply-closed', payload: {} }).catch(() => {});
    void invoke('hide_dock_reply').catch(() => {});
  };

  if (closeBtn) closeBtn.onclick = hideReply;
  if (fullBtn) {
    fullBtn.onclick = () => {
      hideReply();
      void invoke('open_module_window', { module: 'chat' }).catch(() => {});
    };
  }
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') hideReply();
  });

  let mdMod: typeof import('./markdown') | null = null;
  let katexLoaded = false;
  const loadMd = async () => {
    if (mdMod) return mdMod;
    if (!katexLoaded) {
      katexLoaded = true;
      void import('katex/dist/katex.min.css');
    }
    mdMod = await import('./markdown');
    return mdMod;
  };

  const renderReply = async (payload: { model?: string; text?: string; complete?: boolean; busy?: boolean }) => {
    if (modelEl) modelEl.textContent = payload.model || 'AI';
    if (beaconEl) beaconEl.className = payload.busy ? 'beacon busy' : 'beacon ok';
    if (!bodyEl) return;
    const text = payload.text || '';
    const follow = bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight < 60;
    if (payload.complete) {
      const mod = await loadMd();
      bodyEl.replaceChildren(mod.renderMarkdown(text, true));
    } else if (mdMod) {
      bodyEl.replaceChildren(mdMod.renderMarkdown(text, false));
    } else {
      const div = document.createElement('div');
      div.className = 'markdown plain';
      div.textContent = text;
      bodyEl.replaceChildren(div);
      void loadMd();
    }
    if (follow) bodyEl.scrollTop = bodyEl.scrollHeight;
  };

  try {
    const cached = JSON.parse(localStorage.getItem('jarvis.lastReply') ?? 'null');
    if (cached && typeof cached === 'object') void renderReply(cached);
  } catch {}

  void listen<{ model?: string; text?: string; complete?: boolean; busy?: boolean }>('jarvis:reply-stream', e => {
    if (e.payload) void renderReply(e.payload);
  }).catch(() => {});
}

/* =========================================================
   3. NATIVE FOREGROUND MODULE WINDOWS
   ========================================================= */
async function bootNativeNews() {
  const { setupNews } = await import('./news');
  let models = await fetchModelsSafe();
  const close = () => { void invoke('close_module_window', { module: 'news' }).catch(() => {}); };
  bindNativeHeaderDrag(document.querySelector('#newsDialog > header'));
  bindNativeEscapeClose('news', close);

  const news = setupNews(nativeWindows, () => models, toast, {
    standalone: true,
    onClose: close,
    onOpenSettings: () => {
      void invoke('open_module_window', { module: 'settings', section: 'feeds' }).catch(() => {});
    },
  });
  news(true);
  news.openView();

  void listen<Settings[]>('jarvis:models-updated', e => {
    if (Array.isArray(e.payload)) models = e.payload;
  }).catch(() => {});
  void listen('jarvis:news-options-updated', () => news.reloadOptions()).catch(() => {});
  void listen('jarvis:window-shown', () => news.openView()).catch(() => {});
}

async function bootNativeTrending() {
  const { setupTrending } = await import('./trending');
  let models = await fetchModelsSafe();
  let prefs = await fetchPreferencesSafe();
  const close = () => { void invoke('close_module_window', { module: 'trending' }).catch(() => {}); };
  bindNativeHeaderDrag(document.querySelector('#trendDialog > header'));
  bindNativeEscapeClose('trending', close);

  const trending = setupTrending(nativeWindows, () => models, toast, {
    get: () => ({ trendingPeriod: prefs.trendingPeriod, trendingModelId: prefs.trendingModelId }),
    save: async patch => {
      prefs = await savePreferencesSafe({ ...prefs, ...patch });
    },
  }, { standalone: true, onClose: close });

  trending.sync(true);
  trending.openView();

  void listen<Settings[]>('jarvis:models-updated', e => {
    if (Array.isArray(e.payload)) {
      models = e.payload;
      trending.refreshModels();
    }
  }).catch(() => {});
  void listen<unknown>('jarvis:preferences-updated', e => {
    prefs = normalizePreferences(e.payload);
    trending.applyPreferences({
      trendingPeriod: prefs.trendingPeriod,
      trendingModelId: prefs.trendingModelId,
    });
  }).catch(() => {});
  void listen('jarvis:window-shown', () => trending.openView()).catch(() => {});
}

async function bootNativeCloud() {
  const { initCloudVault } = await import('./cloudVault');
  let models = await fetchModelsSafe();
  const close = () => { void invoke('close_module_window', { module: 'cloud' }).catch(() => {}); };
  bindNativeHeaderDrag(document.querySelector('#cloudVaultDialog > header'));
  bindNativeEscapeClose('cloud', close);

  const vault = initCloudVault({
    nativeWindows,
    standalone: true,
    getModels: () => models,
    onOpenAiSettings: () => {
      void invoke('open_module_window', { module: 'settings', section: 'models' }).catch(() => {});
    },
    onStatusChange: (status, unlocked) => {
      void invoke('broadcast_event', {
        event: 'jarvis:cloud-status-updated',
        payload: { connected: status.connected, vaultUnlocked: Boolean(unlocked) },
      }).catch(() => {});
    },
    onToast: message => toast(message),
    onClose: close,
  });
  vault.open('connect');

  void listen<Settings[]>('jarvis:models-updated', e => {
    if (Array.isArray(e.payload)) models = e.payload;
  }).catch(() => {});
  void listen('jarvis:window-shown', () => vault.open()).catch(() => {});
}

async function bootNativeChat() {
  const { setupChat } = await import('./chat');
  const panel = document.getElementById('chatPanel');
  if (panel) {
    panel.hidden = false;
    panel.inert = false;
    panel.classList.add('open');
  }
  const close = () => { void invoke('close_module_window', { module: 'chat' }).catch(() => {}); };
  bindNativeHeaderDrag(document.querySelector('#chatPanel > header'));
  bindNativeEscapeClose('chat', close);

  const chat = setupChat(nativeWindows, () => {}, toast, {
    standaloneHistory: true,
    onCloseHistory: close,
    onOpenSettings: () => {
      void invoke('open_module_window', { module: 'settings', section: 'models' }).catch(() => {});
    },
  });

  void listen<Settings[]>('jarvis:models-updated', e => {
    if (Array.isArray(e.payload)) chat.syncExternalModels(e.payload);
  }).catch(() => {});
  void listen<{ activeId?: string }>('jarvis:chat-updated', e => {
    void chat.reloadHistory(e.payload?.activeId);
  }).catch(() => {});
  void listen('jarvis:window-shown', () => {
    void chat.reloadHistory();
  }).catch(() => {});
}

async function bootDesktopSettingsControls(onResetPills: () => Promise<void>) {
  const autostartInput = document.getElementById('prefAutostart') as HTMLInputElement | null;
  const autostartBadge = document.getElementById('autostartStateBadge');
  const resetBtn = document.getElementById('resetEdgePillsBtn') as HTMLButtonElement | null;
  const openLogsBtn = document.getElementById('openLogsDir') as HTMLButtonElement | null;
  const versionBadge = document.getElementById('appVersionBadge');
  const statusEl = document.getElementById('desktopSettingsStatus');

  let autostartStatus: AutostartStatus = nativeWindows
    ? defaultAutostartStatus(true)
    : loadPreviewAutostart();
  const renderAutostart = () => {
    const viewModel = describeAutostartStatus(autostartStatus, nativeWindows);
    if (autostartInput) {
      autostartInput.checked = viewModel.checked;
      autostartInput.disabled = viewModel.disabled;
    }
    if (autostartBadge) {
      autostartBadge.textContent = viewModel.badgeText;
      autostartBadge.dataset.tone = viewModel.badgeTone;
    }
  };
  renderAutostart();

  if (nativeWindows) {
    void invoke<unknown>('get_autostart_status')
      .then(raw => { autostartStatus = normalizeAutostartStatus(raw); renderAutostart(); })
      .catch(() => {});
    void invoke<unknown>('get_app_diagnostics')
      .then(raw => {
        const diag = normalizeDiagnostics(raw, true);
        if (versionBadge) versionBadge.textContent = formatVersionBadge(diag.version);
      })
      .catch(() => {
        if (versionBadge) versionBadge.textContent = formatVersionBadge(defaultDiagnostics(true).version);
      });
  } else if (versionBadge) {
    versionBadge.textContent = formatVersionBadge(defaultDiagnostics(false).version);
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

  if (resetBtn) {
    resetBtn.onclick = () => {
      void onResetPills().then(() => toast('已重置边缘模块至右侧默认位置')).catch(() => {});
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
}

async function bootNativeSettings() {
  const [{ setupChat }, { setupNews }, { setupTrending }] = await Promise.all([
    import('./chat'),
    import('./news'),
    import('./trending'),
  ]);

  const close = () => { void invoke('close_module_window', { module: 'settings' }).catch(() => {}); };
  configureSettingsHost({ standalone: true, onClose: close });
  setupSettings(nativeWindows, toast);
  bindNativeHeaderDrag(document.querySelector('#settingsDialog > header'));
  bindNativeEscapeClose('settings', () => requestCloseSettings());

  let prefs = await fetchPreferencesSafe();
  const chat = setupChat(nativeWindows, () => {}, toast, { standaloneSettings: true });
  setupNews(nativeWindows, () => chat.getModels(), toast, { standalone: true });
  const trending = setupTrending(nativeWindows, () => chat.getModels(), toast, {
    get: () => ({ trendingPeriod: prefs.trendingPeriod, trendingModelId: prefs.trendingModelId }),
    save: async patch => {
      prefs = await savePreferencesSafe({ ...prefs, ...patch });
    },
  }, { standalone: true });

  await bootDesktopSettingsControls(async () => {
    await invoke('reset_edge_pills');
  });

  const initialSection = (params.get('section') || 'models') as SettingsSection;
  const dialog = document.getElementById('settingsDialog');
  dialog?.dispatchEvent(new Event('prepare-settings'));
  applySection(initialSection);

  void listen<Settings[]>('jarvis:models-updated', e => {
    if (Array.isArray(e.payload)) {
      chat.syncExternalModels(e.payload);
      trending.refreshModels();
    }
  }).catch(() => {});
}

/* =========================================================
   4. BROWSER PREVIEW DESKTOP OVERLAY SIMULATOR (?view=preview)
   Runs real production modules on a simulated multi-wallpaper desktop
   ========================================================= */
async function bootPreviewSimulator() {
  const [{ setupChat }, { setupNews }, { setupTrending }] = await Promise.all([
    import('./chat'),
    import('./news'),
    import('./trending'),
  ]);

  let prefs = await fetchPreferencesSafe();
  let pillLayout: EdgePillsLayout = loadPreviewEdgePills();
  const openState: Record<ModuleWindowKey, boolean> = {
    news: false,
    trending: false,
    cloud: false,
    chat: false,
    settings: false,
  };
  const openStack: ModuleWindowKey[] = [];
  let topZ = 320;

  const winEls: Record<ModuleWindowKey, HTMLElement | null> = {
    news: document.getElementById('newsDialog'),
    trending: document.getElementById('trendDialog'),
    cloud: document.getElementById('cloudVaultDialog'),
    chat: document.getElementById('chatPanel'),
    settings: document.getElementById('settingsDialog'),
  };
  const pillEls: Record<EdgeModule, HTMLButtonElement | null> = {
    news: document.getElementById('pillNews') as HTMLButtonElement | null,
    trending: document.getElementById('pillTrending') as HTMLButtonElement | null,
    cloud: document.getElementById('pillCloud') as HTMLButtonElement | null,
  };

  /* ---- Wallpaper & Simulated Desktop Shortcuts ---- */
  const backdrop = document.getElementById('previewBackdrop');
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-wp-btn]'))) {
    btn.onclick = () => {
      if (backdrop) backdrop.dataset.wp = btn.dataset.wpBtn || 'morning';
      for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-wp-btn]'))) {
        b.classList.toggle('active', b === btn);
      }
    };
  }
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
  backdrop?.addEventListener('click', () => {
    for (const ico of Array.from(document.querySelectorAll('#previewDesktopIcons .desk-icon'))) {
      ico.classList.remove('selected');
    }
  });

  /* ---- Multi-Open Foreground Window Manager ---- */
  const bringToFront = (key: ModuleWindowKey) => {
    const el = winEls[key];
    if (!el) return;
    topZ += 1;
    el.style.zIndex = String(topZ);
    const idx = openStack.indexOf(key);
    if (idx !== -1) openStack.splice(idx, 1);
    openStack.push(key);
  };

  const syncTriggers = () => {
    for (const mod of EDGE_MODULES) {
      const btn = pillEls[mod];
      if (!btn) continue;
      btn.classList.toggle('active', openState[mod]);
      btn.setAttribute('aria-expanded', String(openState[mod]));
    }
    const chatBtn = document.getElementById('toggleChat');
    chatBtn?.classList.toggle('active', openState.chat);
    chatBtn?.setAttribute('aria-expanded', String(openState.chat));
    const setBtn = document.getElementById('openSettings');
    setBtn?.classList.toggle('active', openState.settings);
    setBtn?.setAttribute('aria-expanded', String(openState.settings));
  };

  let cloudControllerPromise: Promise<{ open: () => void }> | null = null;
  const ensureCloud = () => {
    cloudControllerPromise ??= import('./cloudVault').then(({ initCloudVault }) => initCloudVault({
      nativeWindows: false,
      standalone: true,
      getModels: () => chat.getModels(),
      onOpenAiSettings: () => openWin('settings', 'models'),
      onStatusChange: status => {
        const dot = document.getElementById('cloudPillDot');
        if (dot) dot.dataset.state = status.connected ? 'connected' : 'disconnected';
      },
      onToast: msg => toast(msg),
      onClose: () => closeWin('cloud'),
    }));
    return cloudControllerPromise;
  };

  const openWin = (key: ModuleWindowKey, section?: SettingsSection) => {
    const el = winEls[key];
    if (!el) return;
    openState[key] = true;
    el.hidden = false;
    el.classList.add('preview-open');
    if (key === 'chat') {
      el.inert = false;
      chat.setHistoryOpen(true);
    } else if (key === 'news') {
      news.openView();
    } else if (key === 'trending') {
      trending.openView();
    } else if (key === 'cloud') {
      void ensureCloud().then(ctrl => ctrl.open());
    } else if (key === 'settings') {
      el.dispatchEvent(new Event('prepare-settings'));
      applySection(section || 'models');
    }
    bringToFront(key);
    syncTriggers();
  };

  const closeWin = (key: ModuleWindowKey) => {
    const el = winEls[key];
    if (!el) return;
    openState[key] = false;
    el.classList.remove('preview-open');
    if (key === 'chat') {
      el.hidden = true;
      el.inert = true;
      chat.setHistoryOpen(false);
    } else if (el instanceof HTMLDialogElement && el.open) {
      el.close();
    }
    const idx = openStack.indexOf(key);
    if (idx !== -1) openStack.splice(idx, 1);
    syncTriggers();
  };

  const toggleWin = (key: ModuleWindowKey) => {
    if (openState[key]) closeWin(key);
    else openWin(key);
  };

  // Drag foreground windows by their header in browser preview
  for (const key of Object.keys(winEls) as ModuleWindowKey[]) {
    const win = winEls[key];
    const header = win?.querySelector<HTMLElement>(':scope > header');
    if (!win || !header) continue;
    win.addEventListener('pointerdown', () => bringToFront(key));
    let dragPid: number | null = null;
    let sx = 0; let sy = 0; let ox = 0; let oy = 0;
    header.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      if ((event.target as HTMLElement | null)?.closest('button, input, select, textarea, a, label')) return;
      dragPid = event.pointerId;
      const rect = win.getBoundingClientRect();
      win.style.left = `${rect.left}px`;
      win.style.top = `${rect.top}px`;
      win.style.right = 'auto';
      win.style.bottom = 'auto';
      sx = event.clientX; sy = event.clientY; ox = rect.left; oy = rect.top;
      header.setPointerCapture(dragPid);
    });
    header.addEventListener('pointermove', event => {
      if (dragPid !== event.pointerId) return;
      const nx = Math.max(46, Math.min(window.innerWidth - win.offsetWidth - 46, ox + (event.clientX - sx)));
      const ny = Math.max(12, Math.min(window.innerHeight - 54 - win.offsetHeight, oy + (event.clientY - sy)));
      win.style.left = `${Math.round(nx)}px`;
      win.style.top = `${Math.round(ny)}px`;
    });
    const finish = (event: PointerEvent) => {
      if (dragPid !== event.pointerId) return;
      header.releasePointerCapture(dragPid);
      dragPid = null;
    };
    header.addEventListener('pointerup', finish);
    header.addEventListener('pointercancel', finish);
  }

  /* ---- Edge Pills Layout, Drag & Overlap Avoidance ---- */
  const edgeGuide = document.getElementById('edgeGuide');
  const pillMenu = document.getElementById('pillMenu');
  let menuTarget: EdgeModule | null = null;

  const applyPills = (priority: EdgeModule | null = null) => {
    const heights: Partial<Record<EdgeModule, number>> = {};
    for (const mod of EDGE_MODULES) {
      heights[mod] = pillEls[mod]?.offsetHeight || EDGE_MODULE_META[mod].height;
    }
    const resolved = resolveEdgePillsLayout(pillLayout, {
      workHeight: Math.max(300, window.innerHeight - 44),
      topMargin: 64,
      bottomMargin: 24,
      gap: 12,
      heights,
      priority,
    });
    const next: EdgePillsLayout = {
      news: { side: resolved.news.side, yRatio: resolved.news.yRatio },
      trending: { side: resolved.trending.side, yRatio: resolved.trending.yRatio },
      cloud: { side: resolved.cloud.side, yRatio: resolved.cloud.yRatio },
    };
    pillLayout = next;
    for (const mod of EDGE_MODULES) {
      const btn = pillEls[mod];
      if (!btn) continue;
      btn.dataset.side = resolved[mod].side;
      btn.style.top = `${resolved[mod].y}px`;
    }
    savePreviewEdgePills(pillLayout);
  };

  const resetPreviewPills = async () => {
    pillLayout = defaultEdgePillsLayout();
    applyPills();
  };

  const hideMenu = () => {
    if (pillMenu) pillMenu.hidden = true;
    menuTarget = null;
  };

  for (const mod of EDGE_MODULES) {
    const btn = pillEls[mod];
    if (!btn) continue;
    let pid: number | null = null;
    let sx = 0; let sy = 0; let moved = false;

    btn.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      hideMenu();
      pid = event.pointerId;
      sx = event.clientX;
      sy = event.clientY;
      moved = false;
      btn.setPointerCapture(pid);
    });
    btn.addEventListener('pointermove', event => {
      if (pid !== event.pointerId) return;
      if (!moved && Math.hypot(event.clientX - sx, event.clientY - sy) > 5) {
        moved = true;
        btn.classList.add('dragging');
      }
      if (!moved) return;
      const h = btn.offsetHeight || EDGE_MODULE_META[mod].height;
      const placement = placementFromPointer(
        event.clientX,
        event.clientY,
        window.innerWidth,
        Math.max(300, window.innerHeight - 44),
        h,
        64,
        24,
      );
      pillLayout = { ...pillLayout, [mod]: placement };
      if (edgeGuide) {
        edgeGuide.dataset.side = placement.side;
        edgeGuide.classList.add('show');
      }
      applyPills(mod);
    });
    const end = (event: PointerEvent) => {
      if (pid !== event.pointerId) return;
      btn.releasePointerCapture(pid);
      pid = null;
      edgeGuide?.classList.remove('show');
      if (moved) {
        btn.classList.remove('dragging');
        applyPills(mod);
      } else {
        toggleWin(mod);
      }
    };
    btn.addEventListener('pointerup', end);
    btn.addEventListener('pointercancel', end);
    btn.addEventListener('contextmenu', event => {
      event.preventDefault();
      if (!pillMenu) return;
      menuTarget = mod;
      pillMenu.hidden = false;
      const w = pillMenu.offsetWidth || 148;
      const h = pillMenu.offsetHeight || 110;
      pillMenu.style.left = `${Math.min(window.innerWidth - w - 10, Math.max(10, event.clientX))}px`;
      pillMenu.style.top = `${Math.min(window.innerHeight - 52 - h, Math.max(10, event.clientY))}px`;
    });
  }

  pillMenu?.addEventListener('click', event => {
    const btn = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-action]');
    if (!btn || !menuTarget) return;
    const action = btn.dataset.action;
    if (action === 'left' || action === 'right') {
      pillLayout = { ...pillLayout, [menuTarget]: { ...pillLayout[menuTarget], side: action } };
      applyPills(menuTarget);
      toast(`已停靠至${action === 'left' ? '左侧' : '右侧'}边缘`);
    } else if (action === 'reset') {
      void resetPreviewPills().then(() => toast('已重置边缘模块位置'));
    }
    hideMenu();
  });
  document.addEventListener('pointerdown', event => {
    if (pillMenu && !pillMenu.hidden && !pillMenu.contains(event.target as Node)) hideMenu();
  });

  document.getElementById('previewResetPills')?.addEventListener('click', () => {
    void resetPreviewPills().then(() => toast('已重置边缘模块至右侧默认位置'));
  });

  /* ---- Wire Real Production Modules ---- */
  configureSettingsHost({
    standalone: true,
    onOpen: sec => openWin('settings', sec),
    onClose: () => closeWin('settings'),
  });
  setupSettings(false, toast);

  const chat = setupChat(false, () => {}, toast, {
    standaloneSettings: true,
    onOpenHistory: () => toggleWin('chat'),
    onCloseHistory: () => closeWin('chat'),
    onOpenSettings: () => openWin('settings', 'models'),
  });

  const news = setupNews(false, () => chat.getModels(), toast, {
    standalone: true,
    onClose: () => closeWin('news'),
    onOpenSettings: () => openWin('settings', 'feeds'),
  });

  const trending = setupTrending(false, () => chat.getModels(), toast, {
    get: () => ({ trendingPeriod: prefs.trendingPeriod, trendingModelId: prefs.trendingModelId }),
    save: async (patch: { trendingPeriod: Period; trendingModelId: string }) => {
      prefs = await savePreferencesSafe({ ...prefs, ...patch });
    },
  }, { standalone: true, onClose: () => closeWin('trending') });
  trending.sync(true);

  await bootDesktopSettingsControls(resetPreviewPills);

  const openSettingsBtn = document.getElementById('openSettings');
  if (openSettingsBtn) openSettingsBtn.onclick = () => toggleWin('settings');

  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing) return;
    if (pillMenu && !pillMenu.hidden) { hideMenu(); return; }
    if (openStack.length) {
      const top = openStack[openStack.length - 1];
      if (top === 'settings') requestCloseSettings();
      else closeWin(top);
    }
  });

  applyPills();
  window.addEventListener('resize', () => applyPills());
}

/* =========================================================
   BOOT DISPATCHER
   ========================================================= */
switch (view) {
  case 'pill':
    bootNativePill();
    break;
  case 'dock':
    void bootNativeDock();
    break;
  case 'dock-models':
    void bootNativeDockModels();
    break;
  case 'dock-reply':
    void bootNativeDockReply();
    break;
  case 'news':
    void bootNativeNews();
    break;
  case 'trending':
    void bootNativeTrending();
    break;
  case 'cloud':
    void bootNativeCloud();
    break;
  case 'chat':
    void bootNativeChat();
    break;
  case 'settings':
    void bootNativeSettings();
    break;
  default:
    void bootPreviewSimulator();
    break;
}
