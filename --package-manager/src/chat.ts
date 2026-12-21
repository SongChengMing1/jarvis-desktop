import { copyButton } from './copyButton.ts';
import { Channel, invoke } from '@tauri-apps/api/core';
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

export function setupChat(native: boolean, thinking: (busy: boolean) => void, toast: (message: string) => void) {
  const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const input = el<HTMLInputElement>('cmdIn');
  const dialog = el<HTMLDialogElement>('settingsDialog');
  const editor = el<HTMLDialogElement>('questionDialog');
  const draft = el<HTMLTextAreaElement>('questionDraft');
  const confirmQuestion = el<HTMLButtonElement>('questionSend');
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
  let current: Conversation;
  let active = 0;
  let ready = false;
  let panelOpen = false;
  let historyPopOpen = false;
  let configuring = false;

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
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'engine-card' + (profiles.value === config.id ? ' active' : '');
      const name = document.createElement('span');
      name.className = 'e-name';
      name.textContent = labelFor(config);
      const host = document.createElement('span');
      host.className = 'e-host';
      try { host.textContent = new URL(config.baseUrl).host; } catch { host.textContent = config.baseUrl; }
      card.append(name, host);
      card.onclick = () => {
        if (fields.disabled) return;
        fill(config);
        modelSnapshot = currentModelSnapshot();
        setSectionDirty('models', false);
      };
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
    const label = native ? (saved ? labelFor(saved) : '未配置 AI') : '浏览器预览';
    if (pillLabel) pillLabel.textContent = label;
    if (pill) {
      pill.disabled = !!active;
      pill.title = saved ? `${saved.model} · ${saved.baseUrl}` : label;
    }
    if (!pop) return;
    pop.replaceChildren();
    if (!configs.length) {
      const empty = document.createElement('div');
      empty.className = 'pop-empty';
      empty.textContent = native ? '尚未配置模型，请点击齿轮设置' : '浏览器预览模式（无实时模型）';
      pop.append(empty);
      return;
    }
    for (const config of configs) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = saved?.id === config.id ? 'active' : '';
      const nm = document.createElement('span');
      nm.textContent = labelFor(config);
      const host = document.createElement('small');
      try { host.textContent = new URL(config.baseUrl).host; } catch { host.textContent = config.model; }
      item.append(nm, host);
      item.onclick = () => {
        pop.classList.remove('open');
        pill?.setAttribute('aria-expanded', 'false');
        if (config.id === saved?.id) return;
        quickModel.value = config.id;
        void quickModel.onchange?.(new Event('change'));
      };
      pop.append(item);
    }
  }

  function fill(item?: Settings) {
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
  dialog.onclose = () => { key.value = ''; setSectionDirty('models', false); };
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
      const open = !dockPop.classList.contains('open');
      dockPop.classList.toggle('open', open);
      dockPill.setAttribute('aria-expanded', String(open));
    };
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('click', event => {
        const target = event.target as HTMLElement | null;
        if (!target || typeof target.closest !== 'function' || !target.closest('#dockModelPill, #dockModelPop')) {
          dockPop.classList.remove('open');
          dockPill.setAttribute('aria-expanded', 'false');
        }
      });
    }
  }

  function updateConfigs(items: Settings[]) {
    const oldAddress = saved?.baseUrl;
    configs = items;
    saved = configs[0] ?? null;
    profileOptions(quickModel);
    const label = native ? (saved ? labelFor(saved) : '未配置 AI') : '浏览器预览';
    if (!saved) quickModel.add(new Option(label, ''));
    quickModel.value = saved?.id ?? '';
    quickModel.disabled = !saved || !!active;
    quickModel.title = saved ? `${saved.model} · ${saved.baseUrl}` : label;
    renderDockModel();
    renderEngineCards();
    if (!reply.classList.contains('show')) el('replyModel').textContent = label;
    input.placeholder = native && !saved ? '先设置 AI 服务，再开始对话…' : `对 ${label} 说点什么…`;
    if (editor.open) updateQuestion();
    if (ready && saved && oldAddress !== saved.baseUrl) {
      selectChat(chats.find(c => c.baseUrl === saved.baseUrl), true);
    }
    notifyModelsChanged();
  }

  function setConfiguring(value: boolean) {
    configuring = value;
    if (editor.open) updateQuestion();
  }

  quickModel.onchange = async () => {
    const settings = configs.find(c => c.id === quickModel.value);
    if (!settings || configuring || active) return;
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

  const toggleAiKey = el<HTMLButtonElement>('toggleAiKey');
  if (toggleAiKey) {
    toggleAiKey.onclick = () => {
      const shown = key.type === 'password';
      key.type = shown ? 'text' : 'password';
      toggleAiKey.classList.toggle('active', shown);
      toggleAiKey.setAttribute('aria-pressed', String(shown));
    };
  }

  async function configure(action: 'save' | 'test' | 'clear') {
    if (fields.disabled || !native || configuring) return;
    if (action !== 'clear' && !form.reportValidity()) return;
    if (action === 'clear' && !confirm('删除选中的模型配置和密钥？本地对话记录会保留。')) return;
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
        dialog.close();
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
  clear.onclick = () => void configure('clear');

  function addMessage(label: string, text: string, type = '') {
    const article = document.createElement('article');
    article.dataset.label = label;
    article.className = type;
    article.textContent = text;
    log.appendChild(article);
    return article;
  }

  let historyDirty = false;
  let mdRenderSeq = 0;

  function showAnswer(target: HTMLElement, source: string, latest: boolean) {
    const seq = String(++mdRenderSeq);
    target.dataset.mdSeq = seq;
    const actions = document.createElement('div');
    actions.className = 'answerActions';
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
    if (!panelOpen && current.turns.length) {
      historyDirty = true;
      return;
    }
    historyDirty = false;
    log.replaceChildren();
    if (!current.turns.length) addMessage('J.A.R.V.I.S.', '在底部输入消息开始对话。', 'notice');
    for (const turn of current.turns) {
      addMessage('你', turn.question, 'user');
      showAnswer(addMessage(turn.model, ''), turn.answer, turn === current.turns[current.turns.length - 1]);
    }
    log.scrollTop = log.scrollHeight;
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
    if (historySearchWrap) historySearchWrap.hidden = chats.length < 6;
    const query = (historySearch?.value ?? '').trim().toLowerCase();
    const matched = query
      ? chats.filter(chat => chat.turns.some(turn => turn.question.toLowerCase().includes(query)))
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
      del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>';
      del.onclick = event => {
        event.stopPropagation();
        void deleteChat(chat.id);
      };

      row.append(item, del);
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
    if (!confirm('永久删除这段本地对话？')) return;
    try {
      if (db) await historyRequest(db, 'readwrite', store => store.delete(id));
      chats = chats.filter(c => c.id !== id);
      if (current.id === id) selectChat(chats[0]);
      else refreshHistory();
    } catch { toast('删除记录失败'); }
  }

  function selectChat(chat?: Conversation, keepDraft = false) {
    current = chat ?? { id: crypto.randomUUID(), updated: 0, turns: [], baseUrl: '' };
    if (!keepDraft) input.value = '';
    reply.classList.remove('show');
    answer.textContent = '';
    renderHistory();
    refreshHistory();
  }

  function expand(open: boolean) {
    panelOpen = open;
    if (!open) setHistoryPop(false);
    panel.inert = !open;
    panel.classList.toggle('open', open);
    el('toggleChat').setAttribute('aria-expanded', String(open));
    el('toggleChat').title = open ? '收起对话记录抽屉' : '展开对话记录抽屉';
    for (const id of ['sys', 'news', 'gh']) el(id).inert = open;
    if (open) {
      reply.classList.remove('show');
      if (current.turns.length) void loadMarkdown();
      if (historyDirty) renderHistory();
      log.scrollTop = log.scrollHeight;
    } else if (active) reply.classList.add('show');
    input.focus();
  }
  el('toggleChat').onclick = () => expand(!panelOpen);
  el('hideChat').onclick = () => expand(false);
  el('replyX').onclick = () => reply.classList.remove('show');
  create.onclick = () => { setHistoryPop(false); selectChat(); input.focus(); };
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
  remove.onclick = () => void deleteChat(current.id);

  function busy(id: number) {
    active = id;
    if (id) setHistoryPop(false);
    thinking(!!id);
    if (editor.open) updateQuestion();
    quickModel.disabled = !saved || !!id;
    const dockBtn = el<HTMLButtonElement>('dockModelPill');
    if (dockBtn) dockBtn.disabled = !!id;
    const replyBeacon = el('replyBeacon');
    if (replyBeacon) replyBeacon.className = id ? 'beacon busy' : 'beacon ok';
    create.disabled = history.disabled = !!id;
    if (historyTrigger) historyTrigger.disabled = !!id;
    remove.disabled = !!id || !current?.turns.length;
    send.textContent = id ? '停止' : '发送';
    el('chatStatus').textContent = id ? '正在生成…' : !native ? '仅模拟' : db ? '本地历史' : '仅本次会话';
  }

  function updateQuestion() {
    const needsModel = native && !saved;
    const note = !ready || configuring ? '正在加载模型…'
      : active ? '请等待当前回复结束'
      : !native ? '浏览器预览 · 仅模拟回复'
      : needsModel ? '未配置模型，可先复制问题'
      : '';
    const modelEl = el('questionModel');
    modelEl.textContent = note;
    modelEl.hidden = !note;
    confirmQuestion.textContent = needsModel ? '设置模型' : '发送到新对话';
    confirmQuestion.disabled = !ready || configuring || !!active || (!needsModel && !draft.value.trim());
  }

  function askQuestion(question: string, onSend?: () => void) {
    draft.value = question;
    updateQuestion();
    confirmQuestion.onclick = () => {
      if (!editor.open || !ready || active || configuring || dialog.open) return;
      if (native && !saved) { openSettings(); return; }
      const text = draft.value.trim();
      if (!text) return;
      editor.close();
      onSend?.();
      // Keep the command bar draft out of both the request and the new chat history.
      selectChat(undefined, true);
      expand(true);
      void submit(false, text);
    };
    editor.showModal();
  }
  const copyQuestion = copyButton('复制问题', () => draft.value, 'h-btn');
  copyQuestion.id = 'questionCopy';
  confirmQuestion.before(copyQuestion);
  el('questionCancel').onclick = () => editor.close();
  draft.oninput = updateQuestion;

  let stop: () => void;
  async function submit(retry = false, cardQuestion?: string) {
    if (!ready || dialog.open || editor.open || configuring) return;
    if (active) {
      if (!retry && !cardQuestion) stop();
      return;
    }
    const previous = current.turns[current.turns.length - 1];
    const question = retry ? previous?.question : cardQuestion ?? input.value.trim();
    if (!question) return;
    if (native && !saved) { openSettings(); return; }
    if (native && current.baseUrl && current.baseUrl !== saved.baseUrl) {
      toast('此会话使用其他服务。请切回原地址，或新建对话。');
      expand(true);
      return;
    }
    const id = crypto.getRandomValues(new Uint32Array(1))[0] || 1;
    const modelName = saved?.model || '浏览器预览';
    const messages = context(current, question, retry);
    el('replyModel').textContent = modelName;
    // Keep the last completed DOM node for rollback. Re-highlighting an entire
    // long conversation just to retry its last turn would stall the HUD.
    const original = retry ? log.lastElementChild : null;
    if (retry) {
      original.remove();
    } else {
      if (!cardQuestion) input.value = '';
      if (!current.turns.length) log.replaceChildren();
      log.querySelector('.regenerate')?.remove();
      addMessage('你', question, 'user');
    }
    const target = addMessage(modelName, '等待回复…');
    answer.textContent = target.textContent;
    reply.classList.toggle('show', !panelOpen);
    log.scrollTop = log.scrollHeight;
    busy(id);
    const seq = String(++mdRenderSeq);
    target.dataset.mdSeq = seq;
    answer.dataset.mdSeq = seq;
    let partial = '';
    let timer = 0;
    function display(text: string, complete: boolean) {
      const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
      const followQuick = answer.scrollHeight - answer.scrollTop - answer.clientHeight < 60;
      if (complete) {
        showAnswer(target, text, true);
        showAnswer(answer, text, true);
      } else if (markdownModule) {
        const markdown = markdownModule.renderMarkdown(text, false);
        target.replaceChildren(markdown);
        answer.replaceChildren(markdown.cloneNode(true));
      } else {
        target.replaceChildren(plainMarkdownFallback(text));
        answer.replaceChildren(plainMarkdownFallback(text));
      }
      if (follow) log.scrollTop = log.scrollHeight;
      if (followQuick) answer.scrollTop = answer.scrollHeight;
    }
    function receive(delta: string) {
      if (active !== id) return;
      partial += delta;
      if (!timer) timer = window.setTimeout(() => {
        timer = 0;
        if (active === id) display(partial, false);
      }, 90);
    }
    function fail(message: string) {
      clearTimeout(timer);
      if (retry) {
        target.remove();
        log.append(original);
        log.scrollTop = log.scrollHeight;
        el('replyModel').textContent = previous.model;
        showAnswer(answer, previous.answer, true);
        toast(message + '，已保留原回复');
      } else {
        target.textContent = answer.textContent = partial ? `${partial}\n\n〔${message}〕` : message;
        if (cardQuestion) {
          const edit = document.createElement('button');
          edit.type = 'button';
          edit.textContent = '重新编辑问题';
          edit.onclick = () => askQuestion(cardQuestion);
          const actions = document.createElement('div');
          actions.className = 'answerActions';
          actions.append(edit);
          target.append(actions);
        } else if (!input.value) input.value = question;
      }
      busy(0);
    }
    stop = () => {
      if (native) void invoke('stop_chat', { id }).catch(() => toast('无法通知后台停止请求'));
      fail('已停止生成');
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
        const sample = diagram ? 'svg\n' + svgExample : 'ts\nconst greeting = "你好，JARVIS";\nconsole.log(greeting);';
        result = '### 对话预览\n**仅模拟** · 在 Windows 桌面版连接模型。\n\n```' + sample + '\n```';
        const chunk = diagram ? 10 : 1;
        for (let i = 0; i < result.length; i += chunk) {
          await new Promise(resolve => setTimeout(resolve, 35));
          if (active !== id) return;
          receive(result.slice(i, i + chunk));
        }
      }
      if (active !== id) return;
      clearTimeout(timer);
      await mdReady;
      if (active !== id) return;
      display(result, true);
      current.baseUrl = saved?.baseUrl ?? '';
      const turn = { question, answer: result, model: modelName };
      if (retry) current.turns[current.turns.length - 1] = turn;
      else current.turns.push(turn);
      current.updated = Date.now();
      chats = [current, ...chats.filter(c => c.id !== current.id)];
      busy(0);
      refreshHistory();
      if (db) {
        try { await historyRequest(db, 'readwrite', store => store.put(current)); }
        catch { toast('对话未能保存到本地'); }
      }
    } catch (error) {
      if (active === id) fail(String(error));
    }
  }

  send.onclick = () => void submit();
  input.onfocus = () => {
    el('cmd').classList.add('focus');
    void loadMarkdown();
  };
  input.onblur = () => el('cmd').classList.remove('focus');
  input.onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing && !active && !e.repeat) void submit();
  };
  addEventListener('keydown', e => {
    if (e.isComposing || document.querySelector('dialog[open]')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      input.focus();
    } else if (e.key === 'Escape') {
      el('dockModelPop')?.classList.remove('open');
      el('dockModelPill')?.setAttribute('aria-expanded', 'false');
      if (historyPopOpen) {
        setHistoryPop(false);
        historyTrigger?.focus();
        return;
      }
      if (panelOpen) expand(false);
      else reply.classList.remove('show');
      input.blur();
    }
  });

  async function init() {
    create.disabled = history.disabled = remove.disabled = send.disabled = true;
    if (historyTrigger) historyTrigger.disabled = true;
    if (native) {
      try { configs = await invoke<Settings[]>('ai_settings'); }
      catch (error) { toast(String(error)); }
      try {
        db = await openHistory();
        chats = await historyRequest(db, 'readonly', store => store.getAll());
        chats.sort((a, b) => b.updated - a.updated);
      } catch { toast('无法读取本地对话记录'); }
    }
    updateConfigs(configs);
    selectChat(chats.find(c => c.baseUrl === saved?.baseUrl), true);
    ready = true;
    busy(0);
    send.disabled = false;
  }
  void init();
  return { getModels: () => configs, askQuestion };
}
