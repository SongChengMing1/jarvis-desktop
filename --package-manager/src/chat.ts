import {
  buildEditableMenuItems,
  copyTextWithToast,
  getCodeBlockSource,
  getSvgBlockActions,
  getSvgDialogMeta,
  isContextMenuOpen,
  registerContextMenuProvider,
  type ContextMenuEntry,
} from './contextMenu.ts';
import { copyButton } from './copyButton.ts';
import { Channel, invoke } from '@tauri-apps/api/core';
import { PREVIEW_AI_MODELS } from './previewModels.ts';
import { openSafeExternalUrl } from './safeUrl.ts';
import { notifyModelsChanged, openSettings, registerSectionReset, setSectionDirty } from './settings.ts';

type MarkdownModule = typeof import('./markdown.ts');
let markdownModule: MarkdownModule | null = null;
let markdownPromise: Promise<MarkdownModule> | null = null;
let katexCssLoaded = false;

function loadMarkdown(): Promise<MarkdownModule> {
  if (markdownModule) return Promise.resolve(markdownModule);
  if (!katexCssLoaded && (import.meta as { env?: unknown }).env) {
    katexCssLoaded = true;
    void import('katex/dist/katex.min.css');
  }
  markdownPromise ??= import('./markdown.ts').then(mod => {
    markdownModule = mod;
    return mod;
  });
  return markdownPromise;
}

function plainMarkdownFallback(source: string) {
  const body = document.createElement('div');
  body.className = 'markdown plain';
  body.textContent = source;
  return body;
}

export interface Settings {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  protocol: 'chatCompletions' | 'responses';
}
const deepSeek = {
  baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', protocol: 'chatCompletions' as const,
};

interface Turn {
  question: string;
  answer: string;
  model: string;
}
interface Conversation {
  id: string;
  updated: number;
  baseUrl: string;
  turns: Turn[];
}

// One record per conversation. Secrets are never part of the history store.
function openHistory(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('jarvis-chat', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('chats', { keyPath: 'id' });
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

function historyRequest<T>(db: IDBDatabase, mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('chats', mode);
    const request = action(tx.objectStore('chats'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

// Send only a recent suffix of complete turns. Older messages remain readable.
function context(chat: Conversation, question: string, retry: boolean) {
  const messages = [{ role: 'user', content: question }];
  let remaining = 48000 - question.length;
  for (let i = chat.turns.length - (retry ? 2 : 1); i >= 0; i--) {
    const turn = chat.turns[i];
    remaining -= turn.question.length + turn.answer.length;
    if (remaining < 0) break;
    messages.unshift({ role: 'user', content: turn.question }, { role: 'assistant', content: turn.answer });
  }
  return messages;
}

const svgExample = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 240">
  <defs>
    <linearGradient id="sky" x2="0" y2="1">
      <stop stop-color="#39b9ef" stop-opacity=".5"/>
      <stop offset="1" stop-color="#39b9ef" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <text x="32" y="41" fill="#0b3455" font-size="20">一周阅读趋势</text>
  <path d="M36 76H444 M36 128H444 M36 180H444" stroke="#cadae5"/>
  <path d="M36 161L104 128L172 146L240 94L308 111L376 78L444 60V180H36Z" fill="url(#sky)"/>
  <path d="M36 161L104 128L172 146L240 94L308 111L376 78L444 60" fill="none" stroke="#0075ba" stroke-width="4"/>
  <circle cx="444" cy="60" r="6" fill="#0075ba"/>
  <g text-anchor="middle" fill="#34536c" font-size="16" transform="translate(0 210)">
    <text x="36">一</text><text x="104">二</text><text x="172">三</text>
    <text x="240">四</text><text x="308">五</text><text x="376">六</text><text x="444">日</text>
  </g>
</svg>`;

export interface ReplyStreamPayload {
  model: string;
  text: string;
  complete: boolean;
  busy: boolean;
}

export interface ChatHostOptions {
  standaloneHistory?: boolean;
  standaloneSettings?: boolean;
  onDockLayoutChange?: () => void;
  onToggleModelMenu?: () => void;
  onReplyUpdate?: (payload: ReplyStreamPayload) => void;
  onReplyClose?: () => void;
  onOpenHistory?: () => void;
  onCloseHistory?: () => void;
  onOpenSettings?: () => void;
}

const ACTIVE_CHAT_KEY = 'jarvis.activeChatId';
const EYE_OPEN_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
const DEL_ICON_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>';
const SCROLL_DOWN_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';

export function setupChat(
  native: boolean,
  thinking: (busy: boolean) => void,
  toast: (message: string) => void,
  hostOptions: ChatHostOptions = {},
) {
  const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const input = el<HTMLTextAreaElement | HTMLInputElement>('cmdIn');
  const dialog = el<HTMLDialogElement>('settingsDialog');
  const fields = el<HTMLFieldSetElement>('aiFields');
  const form = el<HTMLFormElement>('aiForm');
  const profiles = el<HTMLSelectElement>('aiProfiles');
  const quickModel = el<HTMLSelectElement>('chatModel');
  const profileName = el<HTMLInputElement>('aiName');
  const clear = el<HTMLButtonElement>('clearAi');
  const preset = el<HTMLSelectElement>('aiPreset');
  const url = el<HTMLInputElement>('aiUrl');
  const model = el<HTMLInputElement>('aiModel');
  const protocol = el<HTMLSelectElement>('aiProtocol');
  const key = el<HTMLInputElement>('aiKey');
  const status = el('aiStatus');
  const panel = el('chatPanel');
  const history = el<HTMLSelectElement>('chatHistory');
  const historyTrigger = el<HTMLButtonElement>('chatHistoryTrigger');
  const historyTitle = el('chatHistoryTitle');
  const historyMeta = el('chatHistoryMeta');
  const historyPop = el('chatHistoryPop');
  const historySearchWrap = el('chatHistorySearchWrap');
  const historySearch = el<HTMLInputElement>('chatHistorySearch');
  const historyList = el('chatHistoryList');
  const log = el('chatLog');
  const reply = el('reply');
  const answer = el('replyTxt');
  const send = el<HTMLButtonElement>('sendChat');
  const remove = el<HTMLButtonElement>('removeChat');
  const create = el<HTMLButtonElement>('newChat');
  let configs: Settings[] = [];
  let saved: Settings | null = null;
  let db: IDBDatabase;
  let chats: Conversation[] = [];
  let current: Conversation = { id: crypto.randomUUID(), updated: 0, turns: [], baseUrl: '' };
  let active = 0;
  let ready = false;
  let panelOpen = Boolean(hostOptions.standaloneHistory);
  let historyPopOpen = false;
  let configuring = false;
  let lastReplySource = '';
  const senderId = crypto.randomUUID();
  const articleMeta = new WeakMap<
    HTMLElement,
    { role: 'user' | 'assistant' | 'notice'; rawText: string; isLatest: boolean; onEdit?: () => void }
  >();
  const histRowMeta = new WeakMap<
    HTMLElement,
    { chat: Conversation; delBtn: HTMLButtonElement; armDelete: () => void }
  >();
  const engineCardMeta = new WeakMap<HTMLElement, Settings>();

  const notifyDockLayout = () => hostOptions.onDockLayoutChange?.();
  let lastComposerHeight = 0;

  function isQuickChatView() {
    if (typeof document !== 'undefined' && document.documentElement?.dataset?.view === 'quick-chat') {
      return true;
    }
    if (typeof input?.closest === 'function') {
      if (input.closest('#wbChatComposerSlot')) return false;
      if (input.closest('#dockRoot')) return true;
    }
    return !hostOptions.standaloneHistory;
  }

  function resizeComposer(reset = false) {
    if (!input || !input.style) return;
    const isTextarea = (input.tagName?.toUpperCase() === 'TEXTAREA') || ('rows' in input);
    if (!isTextarea) return;
    if (reset || !input.value) {
      input.style.height = '';
      input.style.overflowY = '';
      if (lastComposerHeight !== 0) {
        lastComposerHeight = 0;
        notifyDockLayout();
      }
      return;
    }
    const maxHeight = isQuickChatView() ? 96 : 140;
    input.style.height = 'auto';
    const scrollH = Number(input.scrollHeight) || 0;
    if (scrollH > 0) {
      const clamped = Math.min(scrollH, maxHeight);
      input.style.height = `${clamped}px`;
      input.style.overflowY = scrollH > maxHeight ? 'auto' : 'hidden';
      if (clamped !== lastComposerHeight) {
        lastComposerHeight = clamped;
        notifyDockLayout();
      }
    } else {
      input.style.height = '';
      input.style.overflowY = '';
    }
  }

  interface InlineConfirm {
    isArmed: () => boolean;
    arm: () => void;
    disarm: () => void;
    handleClick: (onConfirmed: () => void) => void;
  }

  function createInlineConfirm(
    button: HTMLButtonElement | null,
    opts: {
      armedLabel: string;
      armedTitle: string;
      defaultLabel?: string;
      defaultHtml?: string;
      defaultTitle?: string;
      defaultAriaLabel?: string;
      timeoutMs?: number;
    },
  ): InlineConfirm {
    let armed = false;
    let timer = 0;
    const defaultHtml = opts.defaultHtml ?? (button?.innerHTML || '');
    const defaultLabel = opts.defaultLabel ?? (button?.textContent || '');
    const defaultTitle = opts.defaultTitle ?? (button?.title || '');
    const defaultAria = opts.defaultAriaLabel ?? (button?.getAttribute?.('aria-label') || '');

    const disarm = () => {
      if (!armed && !timer) return;
      armed = false;
      if (timer) {
        window.clearTimeout?.(timer);
        timer = 0;
      }
      if (!button) return;
      button.classList?.remove('is-armed', 'armed');
      if (defaultHtml) button.innerHTML = defaultHtml;
      else button.textContent = defaultLabel;
      if (defaultTitle) button.title = defaultTitle;
      if (defaultAria) button.setAttribute?.('aria-label', defaultAria);
    };

    const arm = () => {
      if (!button) return;
      armed = true;
      button.classList?.add('is-armed', 'armed');
      button.textContent = opts.armedLabel;
      button.title = opts.armedTitle;
      button.setAttribute?.('aria-label', opts.armedTitle);
      if (timer) window.clearTimeout?.(timer);
      timer = Number(window.setTimeout?.(disarm, opts.timeoutMs ?? 3500)) || 0;
    };

    button?.addEventListener?.('blur', () => {
      if (armed) disarm();
    });

    return {
      isArmed: () => armed,
      arm,
      disarm,
      handleClick(onConfirmed: () => void) {
        if (!armed) {
          arm();
          return;
        }
        disarm();
        onConfirmed();
      },
    };
  }

  const clearConfirm = createInlineConfirm(clear, {
    armedLabel: '确认删除',
    armedTitle: '再次点击确认删除选中的模型配置和密钥',
    defaultHtml: '',
    defaultLabel: clear?.textContent || '删除',
    defaultTitle: clear?.title || '删除选中的模型配置',
  });
  const removeConfirm = createInlineConfirm(remove, {
    armedLabel: '确认删除',
    armedTitle: '再次点击确认永久删除当前对话',
    defaultHtml: remove?.innerHTML || '',
    defaultLabel: remove?.textContent || '',
    defaultTitle: remove?.title || '删除当前对话',
    defaultAriaLabel: '删除当前对话',
  });

  const logWrap = el('chatLogWrap');
  let scrollBottomBtn = el<HTMLButtonElement>('chatScrollBottom');
  if (!scrollBottomBtn && log) {
    scrollBottomBtn = document.createElement('button');
    scrollBottomBtn.id = 'chatScrollBottom';
    scrollBottomBtn.type = 'button';
    scrollBottomBtn.className = 'chat-scroll-bottom';
    scrollBottomBtn.hidden = true;
    scrollBottomBtn.title = '回到底部';
    scrollBottomBtn.setAttribute('aria-label', '回到底部');
    scrollBottomBtn.innerHTML = `${SCROLL_DOWN_SVG}<span>回到底部</span>`;
    const host = logWrap || panel;
    if (host && typeof host.appendChild === 'function') {
      host.appendChild(scrollBottomBtn);
    }
  }

  let autoFollowLog = true;
  function isNearBottom(box: HTMLElement | null, threshold = 64) {
    if (!box) return true;
    const scrollHeight = Number(box.scrollHeight) || 0;
    const clientHeight = Number(box.clientHeight) || 0;
    const scrollTop = Number(box.scrollTop) || 0;
    if (scrollHeight <= clientHeight) return true;
    return scrollHeight - scrollTop - clientHeight <= threshold;
  }

  function updateScrollBottomVisibility() {
    if (!scrollBottomBtn || !log) return;
    const scrollHeight = Number(log.scrollHeight) || 0;
    const clientHeight = Number(log.clientHeight) || 0;
    const scrollable = scrollHeight - clientHeight > 80;
    const nearBottom = isNearBottom(log, 64);
    autoFollowLog = nearBottom;
    const shouldShow = scrollable && !nearBottom;
    scrollBottomBtn.hidden = !shouldShow;
    scrollBottomBtn.classList?.toggle('show', shouldShow);
  }

  let scrollBottomRaf = 0;
  function scrollLogToBottom(smooth = false) {
    if (!log) return;
    autoFollowLog = true;
    if (smooth && typeof log.scrollTo === 'function') {
      log.scrollTo({ top: log.scrollHeight, behavior: 'smooth' });
    } else {
      log.scrollTop = log.scrollHeight;
      if (typeof requestAnimationFrame === 'function') {
        if (scrollBottomRaf && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(scrollBottomRaf);
        }
        scrollBottomRaf = requestAnimationFrame(() => {
          scrollBottomRaf = 0;
          if (autoFollowLog && log) log.scrollTop = log.scrollHeight;
        });
      }
    }
    if (scrollBottomBtn) {
      scrollBottomBtn.hidden = true;
      scrollBottomBtn.classList?.remove('show');
    }
  }

  log?.addEventListener?.('scroll', updateScrollBottomVisibility);
  if (scrollBottomBtn) {
    scrollBottomBtn.onclick = () => scrollLogToBottom(true);
  }

  function handleMarkdownLinkClick(event: Event) {
    const target = event.target as HTMLElement | null;
    if (!target || typeof target.closest !== 'function') return;
    const anchor = target.closest('a.md-link') as HTMLAnchorElement | null;
    if (!anchor) return;
    const href = anchor.dataset?.href || anchor.getAttribute?.('href') || anchor.href || '';
    event.preventDefault();
    void openSafeExternalUrl(href, native)
      .then(ok => {
        if (!ok) toast('链接地址不受支持');
      })
      .catch(() => toast('无法打开链接'));
  }
  log?.addEventListener?.('click', handleMarkdownLinkClick);
  answer?.addEventListener?.('click', handleMarkdownLinkClick);
  const broadcastChatSync = (activeId: string) => {
    try { localStorage.setItem(ACTIVE_CHAT_KEY, activeId); } catch {}
    if (native) {
      void invoke('broadcast_event', {
        event: 'jarvis:chat-updated',
        payload: { activeId, sender: senderId },
      }).catch(() => {});
    }
  };

  function feedback(message: string, error = false) {
    status.textContent = message;
    status.classList.toggle('error', error);
  }

  function labelFor(settings: Settings) {
    return settings.name || settings.model;
  }

  function syncProtocolBlade() {
    if (typeof document.querySelectorAll !== 'function') return;
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('#aiProtocolBlade button'))) {
      btn.classList.toggle('active', btn.dataset.value === protocol.value);
    }
  }

  function renderEngineCards() {
    const strip = el('aiEngineCards');
    if (!strip) return;
    strip.replaceChildren();
    for (const config of configs) {
      const isEditing = profiles.value === config.id;
      const isDefault = saved?.id === config.id;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'engine-card'
        + (isEditing ? ' active' : '')
        + (isDefault ? ' is-default' : '');
      card.dataset.default = String(isDefault);
      const head = document.createElement('span');
      head.className = 'e-head';
      const name = document.createElement('span');
      name.className = 'e-name';
      name.textContent = labelFor(config);
      head.append(name);
      if (isDefault) {
        const badge = document.createElement('span');
        badge.className = 'e-active-badge';
        badge.title = '当前默认使用中的模型';
        const dot = document.createElement('span');
        dot.className = 'e-active-dot';
        dot.setAttribute('aria-hidden', 'true');
        badge.append(dot, '使用中');
        head.append(badge);
      }
      const host = document.createElement('span');
      host.className = 'e-host';
      try { host.textContent = new URL(config.baseUrl).host; } catch { host.textContent = config.baseUrl; }
      card.append(head, host);
      card.onclick = () => {
        if (fields.disabled) return;
        fill(config);
        modelSnapshot = currentModelSnapshot();
        setSectionDirty('models', false);
      };
      engineCardMeta.set(card, config);
      strip.append(card);
    }
    const addCard = document.createElement('button');
    addCard.type = 'button';
    addCard.className = 'engine-card add' + (!profiles.value ? ' active' : '');
    addCard.textContent = '+ 新增配置';
    addCard.onclick = () => {
      if (fields.disabled) return;
      fill();
      modelSnapshot = '';
      syncModelDirty();
      profileName.focus();
    };
    strip.append(addCard);
  }

  function renderDockModel() {
    const pill = el<HTMLButtonElement>('dockModelPill');
    const pillLabel = el('dockModelLabel');
    const pop = el('dockModelPop');
    const label = saved ? labelFor(saved) : (native ? '未配置 AI' : '浏览器预览');
    if (pillLabel) pillLabel.textContent = label;
    if (pill) {
      pill.disabled = !!active;
      pill.title = '快速切换 AI 模型';
    }
    if (!pop) return;
    pop.replaceChildren();
    if (!configs.length) {
      const empty = document.createElement('div');
      empty.className = 'pop-empty';
      empty.textContent = native ? '尚未配置模型，请前往「设置 → AI 模型」配置' : '浏览器预览模式（无实时模型）';
      pop.append(empty);
      return;
    }
    for (const config of configs) {
      const item = document.createElement('button');
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.className = saved?.id === config.id ? 'active' : '';
      const nm = document.createElement('span');
      nm.textContent = labelFor(config);
      const host = document.createElement('small');
      try { host.textContent = native ? new URL(config.baseUrl).host : config.model; } catch { host.textContent = config.model; }
      item.append(nm, host);
      item.onclick = () => {
        pop.classList.remove('open');
        pill?.setAttribute('aria-expanded', 'false');
        notifyDockLayout();
        if (config.id === saved?.id) return;
        quickModel.value = config.id;
        void quickModel.onchange?.(new Event('change'));
      };
      pop.append(item);
    }
  }

  const toggleAiKey = el<HTMLButtonElement>('toggleAiKey');
  function syncAiKeyVisibility(shown: boolean) {
    key.type = shown ? 'text' : 'password';
    if (!toggleAiKey) return;
    toggleAiKey.classList.toggle('active', shown);
    toggleAiKey.setAttribute('aria-pressed', String(shown));
    toggleAiKey.title = shown ? '隐藏密钥' : '显示密钥';
    toggleAiKey.setAttribute('aria-label', shown ? '隐藏密钥' : '显示密钥');
    toggleAiKey.innerHTML = shown ? EYE_OFF_SVG : EYE_OPEN_SVG;
  }
  if (toggleAiKey) {
    toggleAiKey.onclick = () => syncAiKeyVisibility(key.type === 'password');
  }

  function fill(item?: Settings) {
    clearConfirm.disarm();
    syncAiKeyVisibility(false);
    const settings = item ?? deepSeek;
    profiles.value = item?.id ?? '';
    profileName.value = item?.name ?? '';
    preset.value = settings.baseUrl === deepSeek.baseUrl ? 'deepseek' : 'custom';
    url.value = settings.baseUrl;
    model.value = settings.model;
    protocol.value = settings.protocol;
    key.value = '';
    key.placeholder = item ? '已保存，留空沿用原密钥' : '请输入 API Key';
    clear.disabled = !item;
    syncProtocolBlade();
    renderEngineCards();
    feedback(item ? '已加载配置，修改地址时请重新填写密钥。' : '新配置需要单独填写密钥。');
  }

  function profileOptions(select: HTMLSelectElement) {
    select.replaceChildren();
    for (const config of configs) {
      const host = new URL(config.baseUrl).host;
      select.add(new Option(`${labelFor(config)} · ${host}`, config.id));
    }
  }

  let modelSnapshot = '';
  const currentModelSnapshot = () => JSON.stringify([
    profiles.value, profileName.value.trim(), preset.value, protocol.value, url.value.trim(), model.value.trim(),
  ]);
  const syncModelDirty = () => {
    const dirty = !fields.disabled && (currentModelSnapshot() !== modelSnapshot || key.value.length > 0);
    setSectionDirty('models', dirty);
  };

  function prepareModels() {
    profileOptions(profiles);
    profiles.add(new Option('＋ 新配置', ''));
    fill(saved);
    modelSnapshot = currentModelSnapshot();
    fields.disabled = !native || !ready || !!active || configuring;
    setSectionDirty('models', false);
    feedback(!native ? '浏览器预览不读取或保存密钥，请在 Windows 桌面版配置。'
      : !ready ? '正在加载配置，请稍后重新打开。'
      : active ? '请在本次回复结束后修改设置。'
      : saved ? '已保存密钥。更改 API 地址时请重新填写。' : '填写 DeepSeek 密钥，或使用自定义服务。');
  }

  profiles.onchange = () => {
    fill(configs.find(c => c.id === profiles.value));
    modelSnapshot = currentModelSnapshot();
    setSectionDirty('models', false);
  };
  const addAiBtn = el('addAi');
  if (addAiBtn) {
    addAiBtn.onclick = () => {
      fill();
      modelSnapshot = '';
      syncModelDirty();
      profileName.focus();
    };
  }

  dialog.addEventListener('prepare-settings', prepareModels);
  registerSectionReset('models', prepareModels);
  dialog.onclose = () => {
    key.value = '';
    clearConfirm.disarm();
    syncAiKeyVisibility(false);
    setSectionDirty('models', false);
  };
  preset.onchange = () => {
    if (preset.value === 'deepseek') {
      url.value = deepSeek.baseUrl;
      model.value = deepSeek.model;
      protocol.value = deepSeek.protocol;
      key.value = '';
    } else {
      url.value = model.value = key.value = '';
      url.focus();
    }
    syncModelDirty();
  };
  url.oninput = () => {
    preset.value = url.value.trim().replace(/\/+$/, '') === deepSeek.baseUrl ? 'deepseek' : 'custom';
    key.value = '';
    if (profiles.value) key.placeholder = '更换地址请重新输入密钥';
    syncModelDirty();
  };
  for (const field of [profileName, model, key]) field.oninput = syncModelDirty;
  protocol.onchange = () => { syncProtocolBlade(); syncModelDirty(); };
  if (typeof document.querySelectorAll === 'function') {
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('#aiProtocolBlade button'))) {
      btn.onclick = () => {
        if (fields.disabled || !btn.dataset.value) return;
        protocol.value = btn.dataset.value;
        syncProtocolBlade();
        syncModelDirty();
      };
    }
  }
  const dockPill = el<HTMLButtonElement>('dockModelPill');
  const dockPop = el('dockModelPop');
  if (dockPill && dockPop) {
    dockPill.onclick = event => {
      event.stopPropagation();
      if (hostOptions.onToggleModelMenu) {
        hostOptions.onToggleModelMenu();
        return;
      }
      const open = !dockPop.classList.contains('open');
      dockPop.classList.toggle('open', open);
      dockPill.setAttribute('aria-expanded', String(open));
      notifyDockLayout();
    };
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('click', event => {
        const target = event.target as HTMLElement | null;
        if (!target || typeof target.closest !== 'function' || !target.closest('#dockModelPill, #dockModelPop')) {
          if (dockPop.classList.contains('open')) {
            dockPop.classList.remove('open');
            dockPill.setAttribute('aria-expanded', 'false');
            notifyDockLayout();
          }
        }
      });
    }
  }

  function updateConfigs(items: Settings[]) {
    const oldAddress = saved?.baseUrl;
    configs = items;
    saved = configs[0] ?? null;
    profileOptions(quickModel);
    const label = saved ? labelFor(saved) : (native ? '未配置 AI' : '浏览器预览');
    if (!saved) quickModel.add(new Option(label, ''));
    quickModel.value = saved?.id ?? '';
    quickModel.disabled = !saved || !!active;
    quickModel.title = saved ? `${saved.model} · ${saved.baseUrl}` : label;
    renderDockModel();
    renderEngineCards();
    if (!reply.classList.contains('show')) el('replyModel').textContent = label;
    input.placeholder = native && !saved ? '先设置 AI 服务，再开始对话…' : `对 ${label} 说点什么…`;
    if (ready && native && saved && oldAddress !== saved.baseUrl) {
      selectChat(chats.find(c => c.baseUrl === saved.baseUrl), true);
    } else if (ready && !current.turns.length && !active) {
      renderHistory();
    }
    notifyModelsChanged();
  }

  function setConfiguring(value: boolean) {
    configuring = value;
  }

  quickModel.onchange = async () => {
    const settings = configs.find(c => c.id === quickModel.value);
    if (!settings || configuring || active) return;
    if (!native) {
      updateConfigs([settings, ...configs.filter(c => c.id !== settings.id)]);
      const pill = el('dockModelPill');
      if (pill) {
        pill.classList.add('pulse');
        window.setTimeout(() => pill.classList.remove('pulse'), 550);
      }
      toast(`已切换至 ${labelFor(settings)}`);
      return;
    }
    setConfiguring(true);
    quickModel.disabled = true;
    try {
      updateConfigs(await invoke<Settings[]>('save_ai_settings', { settings, key: '' }));
      const pill = el('dockModelPill');
      if (pill) {
        pill.classList.add('pulse');
        window.setTimeout(() => pill.classList.remove('pulse'), 550);
      }
      toast(`已切换至 ${labelFor(settings)}`);
    } catch (error) {
      quickModel.value = saved.id;
      toast(String(error));
    } finally {
      setConfiguring(false);
      quickModel.disabled = false;
    }
  };

  async function configure(action: 'save' | 'test' | 'clear') {
    if (fields.disabled || !native || configuring) return;
    if (action !== 'clear' && !form.reportValidity()) return;
    const settings = {
      id: profiles.value || crypto.randomUUID(), name: profileName.value.trim(),
      baseUrl: url.value.trim(), model: model.value.trim(), protocol: protocol.value,
    };
    const args = { settings, key: key.value };
    setConfiguring(true);
    fields.disabled = true;
    feedback(action === 'test' ? '正在等待模型回复…' : '正在更新配置…');
    try {
      if (action === 'test') {
        await invoke('test_ai_connection', args);
        feedback('已收到模型回复。点击保存并使用后生效。');
      } else {
        const items = action === 'save'
          ? await invoke<Settings[]>('save_ai_settings', args)
          : await invoke<Settings[]>('clear_ai_settings', { id: profiles.value });
        setSectionDirty('models', false);
        updateConfigs(items);
        if (!hostOptions.standaloneSettings && dialog?.open) dialog.close();
        toast(action === 'save' ? 'AI 设置已保存' : '已删除选中的模型配置');
      }
    } catch (error) {
      feedback(String(error), true);
    } finally {
      setConfiguring(false);
      fields.disabled = false;
    }
  }
  form.onsubmit = event => { event.preventDefault(); void configure('save'); };
  el('testAi').onclick = () => void configure('test');
  clear.onclick = () => {
    if (fields.disabled || !native || configuring || clear.disabled) return;
    clearConfirm.handleClick(() => void configure('clear'));
  };

  function addMessage(label: string, text: string, type = '') {
    const article = document.createElement('article');
    article.dataset.label = label;
    article.className = type;
    article.textContent = text;
    articleMeta.set(article, {
      role: type === 'notice' ? 'notice' : 'assistant',
      rawText: text,
      isLatest: false,
    });
    log.appendChild(article);
    return article;
  }

  function addUserMessage(question: string) {
    const article = document.createElement('article');
    article.dataset.label = '你';
    article.className = 'user';
    const body = document.createElement('div');
    body.className = 'userText';
    body.textContent = question;
    const actions = document.createElement('div');
    actions.className = 'userActions';
    actions.append(copyButton('复制', question, 'userActBtn'));
    const loadForEdit = () => {
      if (active) return;
      input.value = question;
      resizeComposer();
      input.focus();
      if (typeof input.setSelectionRange === 'function') {
        const len = input.value.length;
        input.setSelectionRange(len, len);
      }
    };
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'userActBtn';
    editBtn.textContent = '编辑重发';
    editBtn.title = '载入到输入框重新编辑发送';
    editBtn.onclick = loadForEdit;
    actions.append(editBtn);
    article.append(body, actions);
    articleMeta.set(article, { role: 'user', rawText: question, isLatest: false, onEdit: loadForEdit });
    log.appendChild(article);
    return article;
  }

  let historyDirty = false;
  let renderedChatKey = '';
  let mdRenderSeq = 0;

  function expectedChatKey() {
    if (!current) return '';
    return `${current.id}:${current.turns.length}:${current.updated}:${native && !saved ? 'unconfigured' : 'ready'}`;
  }

  function showAnswer(target: HTMLElement, source: string, latest: boolean, statusNote = '') {
    const seq = String(++mdRenderSeq);
    target.dataset.mdSeq = seq;
    if (target === answer) {
      lastReplySource = source;
    } else {
      articleMeta.set(target, { role: 'assistant', rawText: source, isLatest: latest });
    }
    const actions = document.createElement('div');
    actions.className = 'answerActions';
    if (statusNote) {
      const note = document.createElement('span');
      note.className = 'answerStopNote';
      note.textContent = `· ${statusNote}`;
      actions.append(note);
    }
    actions.append(copyButton('复制回复', source));
    if (latest) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = '重新生成';
      retry.className = 'regenerate';
      retry.title = '使用当前模型重新回答最后一个问题，成功后替换原回复';
      retry.onclick = () => void submit(true);
      actions.append(retry);
    }
    if (markdownModule) {
      target.replaceChildren(markdownModule.renderMarkdown(source), actions);
      return;
    }
    target.replaceChildren(plainMarkdownFallback(source), actions);
    void loadMarkdown().then(mod => {
      if (target.dataset.mdSeq !== seq) return;
      target.replaceChildren(mod.renderMarkdown(source), actions);
    });
  }

  function renderHistory() {
    if (!current) return;
    if (!panelOpen && current.turns.length) {
      historyDirty = true;
      return;
    }
    const nextKey = expectedChatKey();
    if (!historyDirty && renderedChatKey === nextKey) return;
    historyDirty = false;
    renderedChatKey = nextKey;
    log.replaceChildren();
    if (!current.turns.length) {
      const notice = addMessage(
        'Trove 案匣',
        native && !saved ? '尚未配置 AI 模型，配置后即可开始对话。' : '在下方输入消息开始对话。',
        'notice',
      );
      if (native && !saved) {
        const ctaWrap = document.createElement('div');
        ctaWrap.className = 'emptyChatActions';
        const cta = document.createElement('button');
        cta.type = 'button';
        cta.className = 'h-btn primary emptyChatCta';
        cta.textContent = '前往配置 AI 模型';
        cta.onclick = () => {
          if (hostOptions.onOpenSettings) hostOptions.onOpenSettings();
          else openSettings('models');
        };
        ctaWrap.append(cta);
        notice.append(ctaWrap);
      }
    }
    for (const turn of current.turns) {
      addUserMessage(turn.question);
      showAnswer(addMessage(turn.model, ''), turn.answer, turn === current.turns[current.turns.length - 1]);
    }
    scrollLogToBottom(false);
  }

  function chatTitle(chat: Conversation) {
    return chat.turns[0]?.question.replace(/\s+/g, ' ').trim() || '新对话';
  }

  function formatChatTime(ts: number) {
    if (!ts) return '';
    const date = new Date(ts);
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    const sameDay = (a: Date, b: Date) =>
      a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    if (sameDay(date, now)) return `今天 ${hm}`;
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (sameDay(date, yesterday)) return `昨天 ${hm}`;
    if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}/${date.getDate()}`;
    return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
  }

  function setHistoryPop(open: boolean) {
    if (!historyTrigger || !historyPop) return;
    if (open && (active || !ready)) return;
    historyPopOpen = open;
    historyPop.hidden = !open;
    historyPop.classList.toggle('open', open);
    historyTrigger.classList.toggle('open', open);
    historyTrigger.setAttribute('aria-expanded', String(open));
    if (open) {
      if (historySearch) historySearch.value = '';
      renderHistoryPop();
      if (historyList) historyList.scrollTop = 0;
      if (historySearch && historySearchWrap && !historySearchWrap.hidden) historySearch.focus();
    }
  }

  function renderHistoryPop() {
    if (historyTitle) historyTitle.textContent = current.turns.length ? chatTitle(current) : '新对话';
    if (historyMeta) {
      const meta = current.turns.length
        ? [formatChatTime(current.updated), `${current.turns.length} 轮`].filter(Boolean).join(' · ')
        : chats.length ? `${chats.length} 条记录` : '';
      historyMeta.textContent = meta;
      historyMeta.hidden = !meta;
    }
    if (!historyList) return;
    if (historySearchWrap) historySearchWrap.hidden = chats.length < 3;
    const query = (historySearch?.value ?? '').trim().toLowerCase();
    const matched = query
      ? chats.filter(chat => chat.turns.some(turn =>
        turn.question.toLowerCase().includes(query) || turn.answer.toLowerCase().includes(query)))
      : chats;
    const rows: HTMLElement[] = [];

    if (!current.turns.length && !query && chats.length > 0) {
      const row = document.createElement('div');
      row.className = 'chatHistRow active draft';
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'chatHistItem';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', 'true');
      const title = document.createElement('span');
      title.className = 'ch-title';
      title.textContent = '新对话';
      const sub = document.createElement('span');
      sub.className = 'ch-sub';
      sub.textContent = '当前空白会话';
      item.append(title, sub);
      item.onclick = () => setHistoryPop(false);
      row.append(item);
      rows.push(row);
    }

    for (const chat of matched) {
      const isCurrent = !!current.turns.length && chat.id === current.id;
      const row = document.createElement('div');
      row.className = 'chatHistRow' + (isCurrent ? ' active' : '');
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'chatHistItem';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(isCurrent));
      const title = document.createElement('span');
      title.className = 'ch-title';
      const text = chatTitle(chat);
      title.textContent = text;
      item.title = text;
      const sub = document.createElement('span');
      sub.className = 'ch-sub num';
      sub.textContent = [formatChatTime(chat.updated), `${chat.turns.length} 轮`].filter(Boolean).join(' · ');
      item.append(title, sub);
      item.onclick = () => {
        setHistoryPop(false);
        if (!isCurrent) selectChat(chat, true);
      };

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'chatHistDel';
      del.title = '删除此对话';
      del.setAttribute('aria-label', '删除此对话');
      del.innerHTML = DEL_ICON_SVG;
      const delConfirm = createInlineConfirm(del, {
        armedLabel: '确认删除',
        armedTitle: '再次点击确认永久删除此对话',
        defaultHtml: DEL_ICON_SVG,
        defaultTitle: '删除此对话',
        defaultAriaLabel: '删除此对话',
      });
      del.onclick = event => {
        event.stopPropagation();
        if (active) return;
        delConfirm.handleClick(() => void deleteChat(chat.id));
      };

      row.append(item, del);
      histRowMeta.set(row, { chat, delBtn: del, armDelete: () => delConfirm.arm() });
      rows.push(row);
    }

    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'chatHistEmpty';
      empty.textContent = query ? '没有匹配的历史对话' : '暂无历史对话';
      rows.push(empty);
    }
    historyList.replaceChildren(...rows);
  }

  function refreshHistory() {
    history.replaceChildren();
    if (!current.turns.length) history.add(new Option('新对话', ''));
    for (const chat of chats) {
      const date = new Date(chat.updated).toLocaleDateString('zh-CN');
      history.add(new Option(`${date} · ${chat.turns[0].question.slice(0, 36)}`, chat.id));
    }
    history.value = current.turns.length ? current.id : '';
    remove.disabled = !!active || !current.turns.length;
    renderHistoryPop();
  }

  async function deleteChat(id: string) {
    if (active) return;
    try {
      if (db) await historyRequest(db, 'readwrite', store => store.delete(id));
      chats = chats.filter(c => c.id !== id);
      if (current.id === id) selectChat(chats[0]);
      else refreshHistory();
      broadcastChatSync(current.id);
    } catch { toast('删除记录失败'); }
  }

  function selectChat(chat?: Conversation, keepDraft = false) {
    removeConfirm.disarm();
    current = chat ?? { id: crypto.randomUUID(), updated: 0, turns: [], baseUrl: '' };
    if (!keepDraft) {
      input.value = '';
      resizeComposer(true);
    }
    reply.classList.remove('show');
    answer.textContent = '';
    lastReplySource = '';
    hostOptions.onReplyClose?.();
    notifyDockLayout();
    renderHistory();
    refreshHistory();
    if (ready) broadcastChatSync(current.id);
  }

  function startNewChat() {
    if (active) return;
    setHistoryPop(false);
    const hasDraft = Boolean(input?.value && input.value.trim().length > 0);
    selectChat(undefined, hasDraft);
    input?.focus();
  }

  function expand(open: boolean) {
    if (open && hostOptions.onOpenHistory) {
      hostOptions.onOpenHistory();
      return;
    }
    if (!open && hostOptions.onCloseHistory) {
      hostOptions.onCloseHistory();
      return;
    }
    panelOpen = open;
    if (!open) setHistoryPop(false);
    panel.hidden = !open;
    panel.inert = !open;
    panel.classList.toggle('open', open);
    el('toggleChat')?.setAttribute('aria-expanded', String(open));
    el('toggleChat')?.classList.toggle('active', open);
    if (open) {
      reply.classList.remove('show');
      if (current.turns.length) void loadMarkdown();
      if (historyDirty) renderHistory();
      scrollLogToBottom(false);
    } else if (active) reply.classList.add('show');
    notifyDockLayout();
    input?.focus();
  }
  el('toggleChat').onclick = () => {
    if (hostOptions.onOpenHistory) hostOptions.onOpenHistory();
    else expand(!panelOpen);
  };
  el('hideChat').onclick = () => expand(false);
  el('replyX').onclick = () => {
    reply.classList.remove('show');
    notifyDockLayout();
  };
  const replyOpenFull = el('replyOpenFull');
  if (replyOpenFull) {
    replyOpenFull.onclick = () => {
      reply.classList.remove('show');
      notifyDockLayout();
      if (hostOptions.onOpenHistory) hostOptions.onOpenHistory();
      else expand(true);
    };
  }
  if (create) {
    create.title = '新建对话 (Ctrl+N)';
    create.setAttribute('aria-label', '新建对话 (Ctrl+N)');
    create.onclick = () => startNewChat();
  }
  history.onchange = () => selectChat(chats.find(c => c.id === history.value), true);
  if (historyTrigger && historyPop) {
    historyTrigger.onclick = event => {
      event.stopPropagation();
      setHistoryPop(!historyPopOpen);
    };
    historyTrigger.onkeydown = event => {
      if (event.key === 'ArrowDown' && !historyPopOpen) {
        event.preventDefault();
        setHistoryPop(true);
      }
    };
    if (historySearch) {
      historySearch.oninput = () => renderHistoryPop();
      historySearch.onkeydown = event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          setHistoryPop(false);
          historyTrigger.focus();
        } else if (event.key === 'ArrowDown') {
          event.preventDefault();
          (historyList?.querySelector('.chatHistItem') as HTMLElement | null)?.focus();
        }
      };
    }
    historyPop.onkeydown = event => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setHistoryPop(false);
        historyTrigger.focus();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const items = typeof historyList?.querySelectorAll === 'function'
          ? Array.from(historyList.querySelectorAll<HTMLElement>('.chatHistItem'))
          : [];
        if (!items.length) return;
        const idx = items.indexOf(document.activeElement as HTMLElement);
        if (idx >= 0) {
          event.preventDefault();
          const next = items[(idx + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
          next.focus();
        }
      }
    };
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('click', event => {
        if (!historyPopOpen) return;
        const target = event.target as HTMLElement | null;
        if (!target || typeof target.closest !== 'function' || !target.closest('#chatHistoryTrigger, #chatHistoryPop')) {
          setHistoryPop(false);
        }
      });
    }
  }
  remove.onclick = () => {
    if (active || !current?.turns.length) return;
    removeConfirm.handleClick(() => void deleteChat(current.id));
  };

  function busy(id: number) {
    active = id;
    if (id) {
      setHistoryPop(false);
      removeConfirm.disarm();
    }
    thinking(!!id);
    quickModel.disabled = !saved || !!id;
    const dockBtn = el<HTMLButtonElement>('dockModelPill');
    if (dockBtn) dockBtn.disabled = !!id;
    const replyBeacon = el('replyBeacon');
    if (replyBeacon) replyBeacon.className = id ? 'beacon busy' : 'beacon ok';
    create.disabled = history.disabled = !!id;
    if (historyTrigger) historyTrigger.disabled = !!id;
    remove.disabled = !!id || !current?.turns.length;
    send.textContent = id ? '停止' : '发送';
    if (send.dataset) send.dataset.streaming = id ? 'true' : 'false';
    send.classList?.toggle('stop', !!id);
    el('chatStatus').textContent = id ? '正在生成…' : !native ? '仅模拟' : db ? '本地历史' : '仅本次会话';
  }

  let stop: () => void;
  let attachStreamToLog: (() => void) | null = null;
  async function submit(retry = false) {
    if (!ready || (!hostOptions.standaloneSettings && dialog?.open) || configuring) return;
    if (active) {
      if (!retry) stop();
      return;
    }
    const previous = current.turns[current.turns.length - 1];
    const question = retry ? previous?.question : input.value.trim();
    if (!question) return;
    if (native && !saved) {
      if (hostOptions.onOpenSettings) hostOptions.onOpenSettings();
      else openSettings();
      return;
    }
    if (native && current.baseUrl && current.baseUrl !== saved.baseUrl) {
      toast('此会话使用其他服务。请切回原地址，或新建对话。');
      expand(true);
      return;
    }
    const id = crypto.getRandomValues(new Uint32Array(1))[0] || 1;
    const modelName = saved?.model || '浏览器预览';
    const messages = context(current, question, retry);
    el('replyModel').textContent = modelName;
    let renderToLog = panelOpen;
    let renderToQuick = !hostOptions.onReplyUpdate && !panelOpen;
    let original = retry && renderToLog ? log.lastElementChild : null;
    if (renderToLog) {
      if (retry) {
        original?.remove();
      } else {
        input.value = '';
        resizeComposer(true);
        if (!current.turns.length) log.replaceChildren();
        log.querySelector('.regenerate')?.remove();
        addUserMessage(question);
      }
    } else if (!retry) {
      input.value = '';
      resizeComposer(true);
      historyDirty = true;
      renderedChatKey = '';
    }
    let target = renderToLog ? addMessage(modelName, '等待回复…') : null;
    if (renderToQuick) answer.textContent = '等待回复…';
    if (hostOptions.onReplyUpdate) {
      hostOptions.onReplyUpdate({ model: modelName, text: '等待回复…', complete: false, busy: true });
    } else {
      reply.classList.toggle('show', !panelOpen);
      notifyDockLayout();
    }
    if (renderToLog) scrollLogToBottom(false);
    busy(id);
    const seq = String(++mdRenderSeq);
    if (target) target.dataset.mdSeq = seq;
    if (renderToQuick) answer.dataset.mdSeq = seq;
    let partial = '';
    let timer = 0;
    let frameId = 0;
    let streamState: ReturnType<MarkdownModule['createStreamMarkdown']> | null = null;
    attachStreamToLog = () => {
      if (active !== id || renderToLog || !panelOpen) return;
      historyDirty = true;
      renderedChatKey = '';
      renderHistory();
      if (retry) {
        original = log.lastElementChild;
        original?.remove();
      } else {
        if (!current.turns.length) log.replaceChildren();
        log.querySelector('.regenerate')?.remove();
        addUserMessage(question);
      }
      target = addMessage(modelName, partial || '等待回复…');
      target.dataset.mdSeq = seq;
      renderToLog = true;
      renderToQuick = false;
      streamState = null;
      if (partial) display(partial, false);
      scrollLogToBottom(false);
    };
    const cancelScheduledRender = () => {
      clearTimeout(timer);
      timer = 0;
      if (frameId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameId);
      }
      frameId = 0;
    };
    function display(text: string, complete: boolean) {
      if (hostOptions.onReplyUpdate) {
        hostOptions.onReplyUpdate({ model: modelName, text, complete, busy: !complete });
      }
      const follow = renderToLog && autoFollowLog && isNearBottom(log, 64);
      const followQuick = renderToQuick && isNearBottom(answer, 64);
      if (complete) {
        streamState = null;
        if (target) showAnswer(target, text, true);
        if (renderToQuick) showAnswer(answer, text, true);
      } else if (markdownModule) {
        if (target) articleMeta.set(target, { role: 'assistant', rawText: text, isLatest: true });
        if (renderToQuick) lastReplySource = text;
        if (!streamState) {
          streamState = markdownModule.createStreamMarkdown();
          if (target) target.replaceChildren(streamState.root);
          else if (renderToQuick) answer.replaceChildren(streamState.root);
        }
        markdownModule.updateStreamMarkdown(streamState, text);
      } else {
        if (target) {
          articleMeta.set(target, { role: 'assistant', rawText: text, isLatest: true });
          target.replaceChildren(plainMarkdownFallback(text));
        }
        if (renderToQuick) {
          lastReplySource = text;
          answer.replaceChildren(plainMarkdownFallback(text));
        }
      }
      if (renderToLog) {
        if (follow) scrollLogToBottom(false);
        else updateScrollBottomVisibility();
      }
      if (followQuick) answer.scrollTop = answer.scrollHeight;
      if (renderToQuick) notifyDockLayout();
    }
    function receive(delta: string) {
      if (active !== id) return;
      partial += delta;
      if (!timer) timer = window.setTimeout(() => {
        timer = 0;
        if (active !== id) return;
        if (typeof requestAnimationFrame === 'function') {
          if (frameId) return;
          frameId = requestAnimationFrame(() => {
            frameId = 0;
            if (active === id) display(partial, false);
          });
        } else {
          display(partial, false);
        }
      }, 90);
    }
    function fail(message: string, stopped = false) {
      attachStreamToLog = null;
      cancelScheduledRender();
      streamState = null;
      if (retry) {
        target?.remove();
        if (original) log.append(original);
        if (renderToLog) scrollLogToBottom(false);
        el('replyModel').textContent = previous.model;
        if (hostOptions.onReplyUpdate) {
          hostOptions.onReplyUpdate({ model: previous.model, text: previous.answer, complete: true, busy: false });
        } else if (renderToQuick) {
          showAnswer(answer, previous.answer, true);
        }
        toast(message + '，已保留原回复');
      } else if (stopped && partial) {
        if (!renderToLog && panelOpen) {
          if (!current.turns.length) log.replaceChildren();
          addUserMessage(question);
          target = addMessage(modelName, '');
          target.dataset.mdSeq = seq;
          renderToLog = true;
        }
        if (target) showAnswer(target, partial, false, message);
        if (renderToQuick) showAnswer(answer, partial, false, message);
        hostOptions.onReplyUpdate?.({ model: modelName, text: partial, complete: true, busy: false });
        if (renderToLog) updateScrollBottomVisibility();
        renderedChatKey = '';
      } else {
        const errText = partial ? `${partial}\n\n〔${message}〕` : message;
        if (target) target.textContent = errText;
        if (renderToQuick) answer.textContent = errText;
        hostOptions.onReplyUpdate?.({ model: modelName, text: errText, complete: true, busy: false });
        renderedChatKey = '';
        if (!input.value) {
          input.value = question;
          resizeComposer();
        }
      }
      busy(0);
      if (renderToQuick) notifyDockLayout();
    }
    stop = () => {
      if (native) void invoke('stop_chat', { id }).catch(() => toast('无法通知后台停止请求'));
      fail('已停止生成', true);
    };
    const mdReady = loadMarkdown();
    try {
      let result: string;
      if (native) {
        const onText = new Channel<string>();
        onText.onmessage = receive;
        result = await invoke<string>('stream_chat', { id, profileId: saved.id, baseUrl: saved.baseUrl, messages, onText });
      } else {
        const diagram = /svg/i.test(question);
        const sample = diagram ? 'svg\n' + svgExample : 'ts\nconst greeting = "你好，Trove";\nconsole.log(greeting);';
        result = '### 对话预览\n**仅模拟** · 在 Windows 桌面版连接模型。\n\n```' + sample + '\n```';
        const chunk = diagram ? 10 : 1;
        for (let i = 0; i < result.length; i += chunk) {
          await new Promise(resolve => setTimeout(resolve, 35));
          if (active !== id) return;
          receive(result.slice(i, i + chunk));
        }
      }
      if (active !== id) return;
      attachStreamToLog = null;
      cancelScheduledRender();
      await mdReady;
      if (active !== id) return;
      display(result, true);
      current.baseUrl = saved?.baseUrl ?? '';
      const turn = { question, answer: result, model: modelName };
      if (retry) current.turns[current.turns.length - 1] = turn;
      else current.turns.push(turn);
      current.updated = Date.now();
      if (renderToLog) {
        renderedChatKey = expectedChatKey();
        historyDirty = false;
      } else if (panelOpen) {
        historyDirty = true;
        renderedChatKey = '';
        renderHistory();
      } else {
        historyDirty = true;
        renderedChatKey = '';
      }
      chats = [current, ...chats.filter(c => c.id !== current.id)];
      busy(0);
      refreshHistory();
      if (db) {
        try { await historyRequest(db, 'readwrite', store => store.put(current)); }
        catch { toast('对话未能保存到本地'); }
      }
      broadcastChatSync(current.id);
    } catch (error) {
      if (active === id) fail(String(error));
    }
  }

  function isQuickChatVisible() {
    const view = typeof document !== 'undefined' ? document.documentElement?.dataset?.view : '';
    if (view === 'quick-chat') return true;
    const qc = el('quickChatRoot');
    if (view === 'preview' && qc && !qc.hidden) return true;
    return !hostOptions.standaloneHistory;
  }

  function isChatPanelVisible() {
    if (!panel) return false;
    return !panel.hidden && (panelOpen || panel.classList.contains('open'));
  }

  function isChatContextActive() {
    return isQuickChatVisible() || isChatPanelVisible();
  }

  function isInOtherModuleInput(target: EventTarget | null) {
    const node = target as HTMLElement | null;
    if (!node) return false;
    if (node === input || node === historySearch) return false;
    const tag = node.tagName?.toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || node.isContentEditable) {
      if (typeof node.closest === 'function' && node.closest('#chatPanel, #dockRoot, #quickChatRoot')) {
        return false;
      }
      return true;
    }
    return false;
  }

  send.onclick = () => void submit();
  input.onfocus = () => {
    el('cmd').classList.add('focus');
    void loadMarkdown();
  };
  input.onblur = () => el('cmd').classList.remove('focus');
  input.oninput = () => resizeComposer();
  input.onkeydown = e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!active && !e.repeat) void submit();
    }
  };
  addEventListener('keydown', e => {
    if (isContextMenuOpen()) return;
    if (e.isComposing || document.querySelector('dialog[open]')) return;
    if (!isChatContextActive() || isInOtherModuleInput(e.target)) return;
    const lowerKey = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && lowerKey === 'k') {
      e.preventDefault();
      input.focus();
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && lowerKey === 'n') {
      if (isChatPanelVisible() && !isQuickChatVisible() && !active) {
        e.preventDefault();
        startNewChat();
      }
    } else if (e.key === 'Escape') {
      const pop = el('dockModelPop');
      if (pop?.classList.contains('open')) {
        pop.classList.remove('open');
        el('dockModelPill')?.setAttribute('aria-expanded', 'false');
        notifyDockLayout();
        return;
      }
      if (historyPopOpen) {
        setHistoryPop(false);
        historyTrigger?.focus();
        return;
      }
      if (panelOpen && !hostOptions.standaloneHistory) expand(false);
      else if (reply.classList.contains('show')) {
        reply.classList.remove('show');
        notifyDockLayout();
      }
      if (typeof document === 'undefined' || !('activeElement' in document) || document.activeElement === input) {
        input.blur();
      }
    }
  });

  async function reloadHistory(preferredId?: string, sender?: string) {
    if (sender && sender === senderId) return;
    if (!db) return;
    try {
      const loaded = await historyRequest(db, 'readonly', store => store.getAll());
      chats = Array.isArray(loaded) ? loaded.filter(c => c && Array.isArray(c.turns)) : [];
      chats.sort((a, b) => b.updated - a.updated);
      const targetId = preferredId || (() => {
        try { return localStorage.getItem(ACTIVE_CHAT_KEY) || ''; } catch { return ''; }
      })();
      // Preserve an active unsaved blank draft instead of overwriting it with an older chat.
      if (targetId && current?.id === targetId && !current.turns.length) {
        refreshHistory();
        remove.disabled = !!active || !current.turns.length;
        return;
      }
      const next = chats.find(c => c.id === targetId) ?? chats.find(c => c.baseUrl === saved?.baseUrl) ?? chats[0];
      current = next ?? { id: crypto.randomUUID(), updated: 0, turns: [], baseUrl: '' };
      if (current.turns.length && panelOpen) void loadMarkdown();
      renderHistory();
      refreshHistory();
      remove.disabled = !!active || !current.turns.length;
    } catch {}
  }

  async function init() {
    create.disabled = history.disabled = remove.disabled = send.disabled = true;
    if (historyTrigger) historyTrigger.disabled = true;
    if (native) {
      try { configs = await invoke<Settings[]>('ai_settings'); }
      catch (error) { toast(String(error)); }
      try {
        db = await openHistory();
        const loaded = await historyRequest(db, 'readonly', store => store.getAll());
        chats = Array.isArray(loaded) ? loaded.filter(c => c && Array.isArray(c.turns)) : [];
        chats.sort((a, b) => b.updated - a.updated);
      } catch { toast('无法读取本地对话记录'); }
    } else {
      configs = PREVIEW_AI_MODELS.map(item => ({ ...item }));
    }
    updateConfigs(configs);
    const preferredId = (() => {
      try { return localStorage.getItem(ACTIVE_CHAT_KEY) || ''; } catch { return ''; }
    })();
    const initial = chats.find(c => c.id === preferredId) ?? chats.find(c => c.baseUrl === saved?.baseUrl);
    selectChat(initial, true);
    if (hostOptions.standaloneHistory && current.turns.length) {
      void loadMarkdown();
    }
    ready = true;
    busy(0);
    send.disabled = false;
  }
  const openDockModelPopover = () => {
    const pop = el('dockModelPop');
    const pill = el('dockModelPill');
    if (!pop || active) return;
    pop.classList.add('open');
    pill?.setAttribute('aria-expanded', 'true');
    notifyDockLayout();
  };

  registerContextMenuProvider({
    id: 'chat-svg-dialog',
    priority: 100,
    match(ctx) {
      return typeof ctx.target.closest === 'function' && Boolean(ctx.target.closest('.svgDialog'));
    },
    build(ctx) {
      const dlg = ctx.target.closest<HTMLDialogElement>('.svgDialog');
      const meta = getSvgDialogMeta(dlg);
      if (!meta) return null;
      return [
        {
          id: 'svg-dlg-bg',
          label: meta.isDark() ? '切换浅色背景' : '切换深色背景',
          icon: 'eye',
          onSelect: () => meta.toggleBg(),
        },
        {
          id: 'svg-dlg-copy',
          label: '复制 SVG 源码',
          icon: 'copy',
          disabled: !meta.source,
          onSelect: () => void copyTextWithToast(meta.source, toast, '已复制 SVG 源码'),
        },
        { type: 'separator' },
        {
          id: 'svg-dlg-close',
          label: '关闭预览',
          icon: 'close',
          shortcut: 'Esc',
          onSelect: () => meta.close(),
        },
      ];
    },
  });

  registerContextMenuProvider({
    id: 'chat-rich-entities',
    priority: 80,
    match(ctx) {
      if (typeof ctx.target.closest !== 'function') return false;
      if (!ctx.target.closest('#chatPanel, #dockRoot')) return false;
      return Boolean(ctx.target.closest('a.md-link, .codeBlock'));
    },
    build(ctx) {
      const linkEl = ctx.target.closest<HTMLAnchorElement>('a.md-link');
      if (linkEl) {
        const href = linkEl.dataset?.href || linkEl.getAttribute?.('href') || linkEl.href || '';
        const text = linkEl.textContent?.trim() || href;
        return [
          {
            id: 'chat-link-open',
            label: '在浏览器中打开链接',
            icon: 'external-link',
            disabled: !href,
            onSelect: () => void openSafeExternalUrl(href, native).catch(() => toast('无法打开链接')),
          },
          {
            id: 'chat-link-copy-url',
            label: '复制链接地址',
            icon: 'link',
            disabled: !href,
            onSelect: () => void copyTextWithToast(href, toast, '已复制链接地址'),
          },
          {
            id: 'chat-link-copy-text',
            label: '复制链接文字',
            icon: 'copy',
            disabled: !text,
            onSelect: () => void copyTextWithToast(text, toast, '已复制链接文字'),
          },
        ];
      }

      const blockEl = ctx.target.closest<HTMLElement>('.codeBlock');
      if (blockEl) {
        const svgMeta = getSvgBlockActions(blockEl);
        if (svgMeta || blockEl.dataset?.svgBlock === 'true') {
          const source = svgMeta?.source || getCodeBlockSource(blockEl) || blockEl.querySelector('code')?.textContent || '';
          const items: ContextMenuEntry[] = [];
          if (svgMeta) {
            items.push(
              {
                id: 'chat-svg-zoom',
                label: '放大预览 SVG',
                icon: 'zoom-in',
                preventFocusRestore: true,
                onSelect: () => svgMeta.enlarge(),
              },
              {
                id: 'chat-svg-toggle',
                label: svgMeta.isSourceShown() ? '预览图像' : '查看源码',
                icon: svgMeta.isSourceShown() ? 'eye' : 'code',
                onSelect: () => svgMeta.toggleView(),
              },
            );
          }
          items.push({
            id: 'chat-svg-copy',
            label: '复制 SVG 源码',
            icon: 'copy',
            disabled: !source,
            onSelect: () => void copyTextWithToast(source, toast, '已复制 SVG 源码'),
          });
          return items;
        }

        const source = getCodeBlockSource(blockEl) ?? blockEl.querySelector('code')?.textContent ?? '';
        const items: ContextMenuEntry[] = [];
        if (ctx.selectionText) {
          items.push({
            id: 'chat-code-copy-sel',
            label: '复制选中代码',
            icon: 'copy',
            shortcut: 'Ctrl+C',
            onSelect: () => void copyTextWithToast(ctx.selectionText, toast, '已复制选中代码'),
          });
        }
        items.push({
          id: 'chat-code-copy-all',
          label: '复制全部代码',
          icon: 'code',
          disabled: !source,
          onSelect: () => void copyTextWithToast(source, toast, '已复制代码'),
        });
        return items;
      }
      return null;
    },
  });

  registerContextMenuProvider({
    id: 'chat-items-and-composer',
    priority: 60,
    match(ctx) {
      if (typeof ctx.target.closest !== 'function') return false;
      return Boolean(
        ctx.target.closest('#chatHistoryTrigger, .chatHistRow, #chatLog article, #cmdIn, #dockRoot #replyTxt, #aiEngineCards .engine-card:not(.add)'),
      );
    },
    build(ctx) {
      // K2: AI model config card in Settings
      const engineCard = ctx.target.closest<HTMLElement>('#aiEngineCards .engine-card:not(.add)');
      if (engineCard) {
        const cfg = engineCardMeta.get(engineCard);
        if (!cfg) return null;
        const canDelete = native && !fields.disabled && profiles.value === cfg.id && !clear.disabled;
        const items: ContextMenuEntry[] = [
          {
            id: 'ai-card-select',
            label: '选中编辑此配置',
            icon: 'edit',
            disabled: Boolean(fields.disabled),
            onSelect: () => engineCard.click(),
          },
          {
            id: 'ai-card-add',
            label: '新增模型配置',
            icon: 'plus',
            disabled: Boolean(fields.disabled),
            preventFocusRestore: true,
            onSelect: () => {
              if (fields.disabled) return;
              fill();
              modelSnapshot = '';
              syncModelDirty();
              profileName.focus();
            },
          },
        ];
        if (canDelete) {
          items.push({ type: 'separator' });
          items.push({
            id: 'ai-card-delete',
            label: '删除此配置',
            icon: 'trash',
            danger: true,
            preventFocusRestore: true,
            onSelect: () => {
              clearConfirm.arm();
              clear.focus();
            },
          });
        }
        return items;
      }

      // C1: History row
      const histRow = ctx.target.closest<HTMLElement>('.chatHistRow');
      if (histRow) {
        const meta = histRowMeta.get(histRow);
        if (!meta) return null;
        const isCurrent = !!current.turns.length && meta.chat.id === current.id;
        const items: ContextMenuEntry[] = [];
        if (!isCurrent) {
          items.push({
            id: 'chat-hist-switch',
            label: '切换到此会话',
            icon: 'chat',
            disabled: Boolean(active),
            onSelect: () => {
              setHistoryPop(false);
              selectChat(meta.chat, true);
            },
          });
        }
        items.push(
          {
            id: 'chat-hist-new',
            label: '新建对话',
            icon: 'plus',
            shortcut: 'Ctrl+N',
            disabled: Boolean(active),
            onSelect: () => startNewChat(),
          },
          {
            id: 'chat-hist-copy-title',
            label: '复制会话标题',
            icon: 'copy',
            onSelect: () => void copyTextWithToast(chatTitle(meta.chat), toast, '已复制会话标题'),
          },
          { type: 'separator' },
          {
            id: 'chat-hist-del',
            label: '删除此会话',
            icon: 'trash',
            danger: true,
            disabled: Boolean(active),
            preventFocusRestore: true,
            onSelect: () => {
              meta.armDelete();
              meta.delBtn.focus();
            },
          },
        );
        return items;
      }

      // C1: History trigger bar
      if (ctx.target.closest('#chatHistoryTrigger')) {
        const hasTurns = current.turns.length > 0;
        return [
          {
            id: 'chat-trig-new',
            label: '新建对话',
            icon: 'plus',
            shortcut: 'Ctrl+N',
            disabled: Boolean(active),
            onSelect: () => startNewChat(),
          },
          {
            id: 'chat-trig-copy',
            label: '复制会话标题',
            icon: 'copy',
            disabled: !hasTurns,
            onSelect: () => void copyTextWithToast(chatTitle(current), toast, '已复制会话标题'),
          },
          { type: 'separator' },
          {
            id: 'chat-trig-del',
            label: '删除此会话',
            icon: 'trash',
            danger: true,
            disabled: Boolean(active) || !hasTurns,
            preventFocusRestore: true,
            onSelect: () => {
              removeConfirm.arm();
              remove.focus();
            },
          },
        ];
      }

      // C4 / I1: Chat composer #cmdIn
      if (ctx.target.closest('#cmdIn') && ctx.editable) {
        const items = buildEditableMenuItems(ctx.editable, { nativeWindows: native, toast });
        items.push({ type: 'separator' });
        if (active) {
          items.push({
            id: 'chat-in-stop',
            label: '停止生成',
            icon: 'stop',
            danger: true,
            onSelect: () => stop?.(),
          });
        } else {
          items.push({
            id: 'chat-in-send',
            label: '发送消息',
            icon: 'send',
            shortcut: 'Enter',
            disabled: !input.value.trim(),
            onSelect: () => void submit(false),
          });
        }
        items.push({
          id: 'chat-in-model',
          label: '切换 AI 模型',
          icon: 'sparkles',
          disabled: Boolean(active),
          onSelect: () => openDockModelPopover(),
        });
        return items;
      }

      // I2: Quick Chat reply body
      if (ctx.target.closest('#dockRoot #replyTxt')) {
        const items: ContextMenuEntry[] = [];
        if (ctx.selectionText) {
          items.push({
            id: 'qc-reply-copy-sel',
            label: '复制选中内容',
            icon: 'copy',
            shortcut: 'Ctrl+C',
            onSelect: () => void copyTextWithToast(ctx.selectionText, toast, '已复制'),
          });
        }
        const mdSource = lastReplySource || answer.textContent?.trim() || '';
        items.push({
          id: 'qc-reply-copy-md',
          label: '复制回复全文 (Markdown)',
          icon: 'copy',
          disabled: !mdSource,
          onSelect: () => void copyTextWithToast(mdSource, toast, '已复制回复'),
        });
        if (active) {
          items.push({
            id: 'qc-reply-stop',
            label: '停止生成',
            icon: 'stop',
            danger: true,
            onSelect: () => stop?.(),
          });
        } else {
          items.push({
            id: 'qc-reply-regen',
            label: '重新生成回答',
            icon: 'refresh',
            disabled: !current.turns.length,
            onSelect: () => void submit(true),
          });
        }
        items.push(
          { type: 'separator' },
          {
            id: 'qc-reply-handoff',
            label: '转入主工作台继续对话',
            icon: 'external-link',
            onSelect: () => el('replyOpenFull')?.click(),
          },
          {
            id: 'qc-reply-close',
            label: '收起回复',
            icon: 'close',
            onSelect: () => el('replyX')?.click(),
          },
        );
        return items;
      }

      // C2: Chat message bubbles
      const articleEl = ctx.target.closest<HTMLElement>('#chatLog article');
      if (articleEl) {
        const meta = articleMeta.get(articleEl);
        if (!meta || meta.role === 'notice') return null;
        if (meta.role === 'user') {
          const items: ContextMenuEntry[] = [];
          if (ctx.selectionText) {
            items.push({
              id: 'chat-user-copy-sel',
              label: '复制选中内容',
              icon: 'copy',
              shortcut: 'Ctrl+C',
              onSelect: () => void copyTextWithToast(ctx.selectionText, toast, '已复制'),
            });
          }
          items.push(
            {
              id: 'chat-user-copy-all',
              label: '复制消息全文',
              icon: 'copy',
              onSelect: () => void copyTextWithToast(meta.rawText, toast, '已复制消息'),
            },
            {
              id: 'chat-user-edit',
              label: '载入输入框编辑重发',
              icon: 'edit',
              disabled: Boolean(active),
              preventFocusRestore: true,
              onSelect: () => meta.onEdit?.(),
            },
          );
          return items;
        }

        // Assistant bubble
        const items: ContextMenuEntry[] = [];
        if (ctx.selectionText) {
          items.push({
            id: 'chat-ai-copy-sel',
            label: '复制选中内容',
            icon: 'copy',
            shortcut: 'Ctrl+C',
            onSelect: () => void copyTextWithToast(ctx.selectionText, toast, '已复制'),
          });
        }
        const plainText = articleEl.querySelector('.markdown')?.textContent?.trim() || meta.rawText;
        items.push(
          {
            id: 'chat-ai-copy-md',
            label: '复制回复全文 (Markdown)',
            icon: 'copy',
            disabled: !meta.rawText,
            onSelect: () => void copyTextWithToast(meta.rawText, toast, '已复制回复'),
          },
          {
            id: 'chat-ai-copy-plain',
            label: '复制纯文本',
            icon: 'file-text',
            disabled: !plainText,
            onSelect: () => void copyTextWithToast(plainText, toast, '已复制纯文本'),
          },
        );
        if (meta.isLatest) {
          items.push({ type: 'separator' });
          if (active) {
            items.push({
              id: 'chat-ai-stop',
              label: '停止生成',
              icon: 'stop',
              danger: true,
              onSelect: () => stop?.(),
            });
          } else {
            items.push({
              id: 'chat-ai-regen',
              label: '重新生成回答',
              icon: 'refresh',
              onSelect: () => void submit(true),
            });
          }
        }
        return items;
      }
      return null;
    },
  });

  registerContextMenuProvider({
    id: 'chat-blank',
    priority: 40,
    match(ctx) {
      if (typeof ctx.target.closest !== 'function') return false;
      if (!ctx.target.closest('#chatLogWrap, #chatPanel')) return false;
      return !ctx.editable && !ctx.selectionText;
    },
    build() {
      return [
        {
          id: 'chat-blank-new',
          label: '新建对话',
          icon: 'plus',
          shortcut: 'Ctrl+N',
          disabled: Boolean(active),
          onSelect: () => startNewChat(),
        },
        {
          id: 'chat-blank-focus',
          label: '聚焦输入框',
          icon: 'edit',
          shortcut: 'Ctrl+K',
          preventFocusRestore: true,
          onSelect: () => input?.focus(),
        },
        {
          id: 'chat-blank-model',
          label: '切换 AI 模型',
          icon: 'sparkles',
          disabled: Boolean(active),
          onSelect: () => openDockModelPopover(),
        },
        {
          id: 'chat-blank-bottom',
          label: '滚动到底部',
          icon: 'arrow-down',
          disabled: isNearBottom(log, 64),
          onSelect: () => scrollLogToBottom(true),
        },
        { type: 'separator' },
        {
          id: 'chat-blank-settings',
          label: '前往 AI 模型设置',
          icon: 'settings',
          onSelect: () => {
            if (hostOptions.onOpenSettings) hostOptions.onOpenSettings();
            else openSettings('models');
          },
        },
      ];
    },
  });

  void init();
  return {
    getModels: () => configs,
    getActiveChatId: () => current?.id || '',
    focusInput: () => { input?.focus(); },
    syncExternalModels(items: Settings[]) { updateConfigs(items); },
    reloadHistory,
    setHistoryOpen(open: boolean) {
      panelOpen = open;
      if (open) {
        if (active && attachStreamToLog) {
          void loadMarkdown();
          attachStreamToLog();
          return;
        }
        if (current?.turns.length) void loadMarkdown();
        if (historyDirty || renderedChatKey !== expectedChatKey()) {
          renderHistory();
        }
      }
    },
  };
}
