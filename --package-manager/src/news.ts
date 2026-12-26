import { invoke } from '@tauri-apps/api/core';
import type { Settings } from './chat.ts';
import {
  copyTextWithToast,
  registerContextMenuProvider,
  type ContextMenuEntry,
} from './contextMenu.ts';
import { openSafeExternalUrl, safeExternalHref } from './safeUrl.ts';
import { openSettings, registerSectionReset, setSectionDirty } from './settings.ts';
import { builtins, collect, feedAddress, migrateSources, nextRefreshAt, parseTranslations, translatedStories, translationBatches, untranslatedTitles, refreshPeriod as period, uniqueStories, type RawStory, type Source, type Story } from './newsData.ts';

interface Options {
  sources: Source[];
  model: Settings | null;
}
interface FeedCache {
  updated: number;
  failedAt?: number;
  error?: string;
  items: Story[];
}
interface TranslationCache {
  key: string;
  entries: [string, string][];
}

const lifetime = 7 * 24 * 60 * 60 * 1000;
const optionsKey = 'news.options.v2';
const cacheKey = 'news.cache.v1';
const translationKey = 'news.translations.v1';
const batchKey = 'news.translationBatch.v2';
const COPY_URL_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const CHECK_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
const preview = [
  '新一代多模态模型发布，支持长上下文推理',
  '开源社区发布本地模型部署工具',
  'AI 编程助手加入多文件编辑功能',
  '智能体研究探索新的自动化工作流程',
  '产业观察：大模型推理成本持续下降',
  '研究团队公布最新数学推理评测',
  '开源语音合成模型新增多语种支持',
  '机器人实验室公开家庭场景训练数据',
  '代码补全模型推出端侧版本',
  '新基准测试长文档问答准确率',
  '本地推理引擎优化显存占用',
  '视觉模型新增图表理解能力',
];

function read<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
  catch { return fallback; }
}

function modelKey(model: Settings) {
  return JSON.stringify([model.id, model.baseUrl, model.protocol, model.model]);
}

function age(time: number) {
  if (!time) return '时间未知';
  const minutes = Math.floor((Date.now() - time) / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  return new Date(time).toLocaleDateString('zh-CN');
}

export interface NewsOptions {
  standalone?: boolean;
  onClose?: () => void;
  onOpenSettings?: () => void;
}

export function setupNews(
  native: boolean,
  models: () => Settings[],
  toast: (text: string) => void,
  hostOptions: NewsOptions = {},
) {
  const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const dialog = el<HTMLDialogElement>('settingsDialog');
  const list = el('newsList');
  const status = el('newsStatus');
  const refresh = el<HTMLButtonElement>('refreshNews');
  const newsDialog = el<HTMLDialogElement>('newsDialog');
  const expanded = el('expandedNews');
  const refreshExpanded = el<HTMLButtonElement>('refreshExpanded');
  const retry = el<HTMLButtonElement>('retryTranslation');
  const sourceFilter = el<HTMLSelectElement>('newsSourceFilter');
  const searchInput = el<HTMLInputElement>('newsSearch');
  const sourceList = el('feedSources');
  const name = el<HTMLInputElement>('feedName');
  const url = el<HTMLInputElement>('feedUrl');
  const ai = el<HTMLInputElement>('newsAi');
  const selector = el<HTMLSelectElement>('newsModel');
  const message = el('feedMessage');
  let options = read<Options>(optionsKey, null);
  if (!options) {
    const old = read<Options>('news.options.v1', null);
    options = old ? { ...old, sources: migrateSources(old.sources) } : { sources: builtins, model: null };
    if (old) {
      try {
        localStorage.setItem(optionsKey, JSON.stringify(options));
        localStorage.removeItem('news.options.v1');
      } catch { toast('新闻设置升级未能保存'); }
    }
  }
  const cache = read<Record<string, FeedCache>>(cacheKey, {});
  pruneCache();

  let draft: Source[] = [];
  let running = false;
  let pending = false;
  let refreshQueued = false;
  let timer = 0;
  let searchDebounceTimer = 0;
  let lastSourceSig = '';
  let next = 0;
  let translating = false;
  let aiError = '';
  let selectedSource = '';
  let searchQuery = '';
  const storyMeta = new WeakMap<HTMLElement, Story>();
  const feedRowMeta = new WeakMap<
    HTMLElement,
    { source: Source; toggle: HTMLInputElement; removeBtn: HTMLButtonElement | null }
  >();
  const saved = read<TranslationCache | null>(translationKey, null);
  let translationModel = saved?.key;
  let translations = new Map(saved?.entries.filter(([, title]) => /\p{Script=Han}/u.test(title)));

  function feedback(text: string, error = false) {
    message.textContent = text;
    message.classList.toggle('error', error);
  }

  function sourceRows() {
    sourceList.replaceChildren();
    for (const source of draft) {
      const row = document.createElement('li');
      const label = document.createElement('label');
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.className = 'hud-toggle';
      toggle.checked = source.enabled;
      toggle.onchange = () => { source.enabled = toggle.checked; syncFeedDirty(); };
      label.title = source.url;
      toggle.setAttribute('aria-label', source.name);
      label.append(toggle, source.name);
      const state = document.createElement('small');
      const data = cache[source.url];
      state.textContent = data?.error || (data ? `${data.items.length} 条 · ${age(data.updated)}更新` : '尚未更新');
      state.classList.toggle('failed', !!data?.error);
      row.append(label, state);
      let removeBtn: HTMLButtonElement | null = null;
      if (!builtins.some(b => b.url === source.url)) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'icon-btn danger f-del';
        remove.title = '移除订阅源';
        remove.setAttribute('aria-label', `移除 ${source.name}`);
        remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>';
        remove.onclick = () => {
          draft = draft.filter(s => s !== source);
          sourceRows();
          syncFeedDirty();
        };
        removeBtn = remove;
        row.append(remove);
      }
      feedRowMeta.set(row, { source, toggle, removeBtn });
      sourceList.append(row);
    }
  }

  function isFeedsDirty() {
    if (name.value.trim() || url.value.trim()) return true;
    if (draft.length !== options.sources.length) return true;
    for (let i = 0; i < draft.length; i++) {
      if (draft[i].url !== options.sources[i].url
        || draft[i].name !== options.sources[i].name
        || draft[i].enabled !== options.sources[i].enabled) return true;
    }
    const savedValid = !!(options.model && models().some(m => modelKey(m) === modelKey(options.model)));
    if (ai.checked !== savedValid) return true;
    if (ai.checked && selector.value !== (options.model?.id ?? '')) return true;
    return false;
  }

  function syncFeedDirty() {
    setSectionDirty('feeds', isFeedsDirty());
  }

  function populateFeedModels(selectedId?: string) {
    selector.replaceChildren();
    for (const model of models()) selector.add(new Option(`${model.name || model.model} · ${new URL(model.baseUrl).host}`, model.id));
    if (selectedId && models().some(m => m.id === selectedId)) selector.value = selectedId;
  }

  function prepareFeeds() {
    draft = options.sources.map(s => ({ ...s }));
    name.value = url.value = '';
    sourceRows();
    const chosen = options.model;
    const valid = chosen && models().some(m => modelKey(m) === modelKey(chosen));
    populateFeedModels(valid ? chosen.id : undefined);
    ai.checked = !!valid;
    selector.disabled = !ai.checked;
    setSectionDirty('feeds', false);
    feedback(chosen && !valid ? '翻译模型已变更，请重新选择并保存。' : '修改后请保存新闻设置。', !!chosen && !valid);
  }

  const isDialogVisible = (node: (HTMLElement & { open?: boolean }) | null) =>
    Boolean(node && (!node.hidden || Boolean(node.open)));

  dialog.addEventListener('prepare-settings', prepareFeeds);
  dialog.addEventListener('models-changed', () => {
    if (!isDialogVisible(dialog)) return;
    populateFeedModels(selector.value || options.model?.id);
    syncFeedDirty();
  });
  registerSectionReset('feeds', prepareFeeds);
  ai.onchange = () => {
    selector.disabled = !ai.checked;
    if (ai.checked && !selector.value) feedback('请先在「AI 模型」保存一套配置。', true);
    else feedback('修改后请保存新闻设置。');
    syncFeedDirty();
  };
  selector.onchange = syncFeedDirty;
  name.oninput = url.oninput = syncFeedDirty;
  el('addFeed').onsubmit = event => {
    event.preventDefault();
    try {
      const address = feedAddress(url.value);
      if (!name.value.trim()) return feedback('请输入新闻源名称。', true);
      if (draft.some(s => s.url === address)) return feedback('该地址已在列表中。', true);
      draft.push({ name: name.value.trim(), url: address, enabled: true });
      name.value = url.value = '';
      sourceRows();
      sourceList.scrollTop = sourceList.scrollHeight;
      syncFeedDirty();
      feedback('已加入列表，保存后开始更新。');
    } catch { feedback('请使用有效的 HTTPS RSS 或 Atom 地址。', true); }
  };
  const isExpandedOpen = () =>
    Boolean(isDialogVisible(newsDialog) || newsDialog?.classList.contains('preview-open'));

  el('saveFeeds').onclick = () => {
    if (name.value.trim() || url.value.trim()) return feedback('请先添加订阅或清空输入框。', true);
    const model = ai.checked ? models().find(m => m.id === selector.value) : null;
    if (ai.checked && !model) return feedback('请选择新闻翻译模型。', true);
    const updated = { sources: draft, model };
    try { localStorage.setItem(optionsKey, JSON.stringify(updated)); }
    catch { return feedback('本地存储不可用，未能保存。', true); }
    options = updated;
    aiError = '';
    setSectionDirty('feeds', false);
    pruneCache();
    saveCache();
    if (!hostOptions.standalone && dialog?.open) dialog.close();
    toast('新闻设置已保存');
    render();
    if (native) void update();
  };

  function pruneCache() {
    for (const address of Object.keys(cache)) {
      if (!options.sources.some(s => s.url === address)) delete cache[address];
    }
  }

  function saveCache() {
    try { localStorage.setItem(cacheKey, JSON.stringify(cache)); }
    catch { toast('新闻缓存空间不足'); }
  }

  function enabled() { return options.sources.filter(s => s.enabled); }

  function currentStories() {
    const now = Date.now();
    const items = enabled().flatMap(source => {
      const data = cache[source.url];
      if (!data || now - data.updated > lifetime) return [];
      return data.items.filter(item => !item.time || now - item.time < lifetime);
    });
    return uniqueStories(items);
  }

  function currentTranslations() {
    return options.model && modelKey(options.model) === translationModel ? translations : new Map<string, string>();
  }

  function render() {
    const sources = enabled();
    const stories = currentStories();
    const cached = currentTranslations();
    let items = translatedStories(stories, cached);
    const failures = sources.filter(s => cache[s.url]?.error).length;
    const last = Math.max(0, ...sources.map(s => cache[s.url]?.updated ?? 0));
    let state = pending ? '正在更新' : failures ? `${failures} 个源失败${last ? ' · 含缓存' : ''}` :
      last ? '更新于 ' + new Date(last).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '等待更新';
    if (options.model && translating) state = '标题翻译中';
    else if (options.model && aiError) state = '标题翻译失败';
    if (!native) {
      state = '浏览器预览';
      items = sources.length ? preview.map((title, i) => ({
        title, source: sources[i % sources.length].name, time: Date.now() - (10 + i * 30) * 60000, link: '',
      })) : [];
    }
    status.textContent = sources.length ? state : '订阅已关闭';
    status.title = [aiError, ...sources.map(s => cache[s.url]?.error ? s.name + ' · ' + cache[s.url].error : '')].filter(Boolean).join('\n');
    el('newsBeacon')?.classList.toggle('busy', pending || translating);
    refresh.disabled = pending || !sources.length || !native;
    refreshExpanded.disabled = refresh.disabled;
    refreshExpanded?.classList?.toggle('is-loading', pending);
    refreshExpanded?.setAttribute?.('aria-busy', String(pending));
    const allFailed = sources.length > 0 && failures === sources.length;
    const emptyText = !sources.length ? '在「设置 → 每日新闻」开启新闻源' : pending ? '正在读取订阅…' :
      allFailed ? '订阅暂不可用，请检查新闻源或网络' : '暂无符合条件的新闻';
    if (isExpandedOpen()) {
      const sourceNames = [...new Set([...sources.map(s => s.name), ...items.map(item => item.source)].filter(Boolean))];
      if (selectedSource && !sourceNames.includes(selectedSource)) selectedSource = '';
      if (sourceFilter) {
        const sig = sourceNames.join('\u0001');
        if (sig !== lastSourceSig || !sourceFilter.children?.length) {
          lastSourceSig = sig;
          sourceFilter.replaceChildren(
            new Option('全部来源', ''),
            ...sourceNames.map(src => new Option(src, src)),
          );
        }
        sourceFilter.value = selectedSource;
      }
      const q = searchQuery.trim().toLowerCase();
      const filteredItems = items.filter(item => {
        if (selectedSource && item.source !== selectedSource) return false;
        if (!q) return true;
        return item.title.toLowerCase().includes(q)
          || (item.original || '').toLowerCase().includes(q)
          || item.source.toLowerCase().includes(q);
      });
      const isFiltered = Boolean(selectedSource || q);
      el('newsCount').textContent = isFiltered ? `${filteredItems.length} / ${items.length} 条` : `${items.length} 条`;
      const remaining = untranslatedTitles(stories, cached).length;
      const expandedStatus = el('expandedStatus');
      expandedStatus.title = status.title;
      retry.hidden = !options.model || !aiError || translating || !remaining;
      expandedStatus.textContent = !native || !remaining ? status.textContent :
        !options.model ? '标题翻译未开启 · 可在新闻设置中开启' :
        translating ? `翻译中 · 剩余 ${remaining} 条` :
        aiError ? `待翻译 ${remaining} 条 · ${aiError}` : `待翻译 ${remaining} 条`;
      const offset = expanded.scrollTop;
      const filterEmpty = isFiltered && items.length > 0 && !filteredItems.length;
      renderList(expanded, filteredItems, filterEmpty ? '没有匹配的资讯' : emptyText, false, {
        canRetry: !filterEmpty && native && !pending && allFailed,
        canManage: !filterEmpty && !pending && (!sources.length || allFailed),
        canClearFilter: filterEmpty,
      });
      expanded.scrollTop = offset;
    }
    if (list && !list.hidden) {
      renderList(list, items.slice(0, 10), emptyText, items.length > 4);
    }
  }

  function renderList(
    container: HTMLElement,
    items: Story[],
    emptyText: string,
    rolling: boolean,
    recovery?: { canRetry: boolean; canManage: boolean; canClearFilter?: boolean },
  ) {
    container.replaceChildren();
    container.classList.toggle('rolling', rolling);
    if (!items.length) {
      const empty = document.createElement('li');
      empty.className = 'empty';
      if (recovery && (recovery.canRetry || recovery.canManage || recovery.canClearFilter)) {
        const msg = document.createElement('span');
        msg.className = 'emptyText';
        msg.textContent = emptyText;
        const actions = document.createElement('div');
        actions.className = 'newsEmptyActions';
        if (recovery.canClearFilter) {
          const clearBtn = document.createElement('button');
          clearBtn.type = 'button';
          clearBtn.className = 'h-btn';
          clearBtn.textContent = '清除筛选';
          clearBtn.onclick = () => {
            clearSearchDebounce();
            selectedSource = '';
            searchQuery = '';
            if (sourceFilter) sourceFilter.value = '';
            if (searchInput) searchInput.value = '';
            render();
          };
          actions.append(clearBtn);
        }
        if (recovery.canRetry) {
          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'h-btn primary';
          retryBtn.textContent = '重试';
          retryBtn.onclick = () => void update(true);
          actions.append(retryBtn);
        }
        if (recovery.canManage) {
          const manageBtn = document.createElement('button');
          manageBtn.type = 'button';
          manageBtn.className = recovery.canRetry ? 'h-btn' : 'h-btn primary';
          manageBtn.textContent = '管理新闻源';
          manageBtn.onclick = () => {
            if (hostOptions.onOpenSettings) hostOptions.onOpenSettings();
            else openSettings('feeds');
          };
          actions.append(manageBtn);
        }
        empty.append(msg, actions);
      } else {
        empty.textContent = emptyText;
      }
      container.append(empty);
      return;
    }
    const useFrag = typeof document.createDocumentFragment === 'function';
    const host: DocumentFragment | HTMLElement = useFrag ? document.createDocumentFragment() : container;
    for (const [i, item] of (rolling ? [...items, ...items] : items).entries()) {
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'newsItem';
      if (i >= items.length) { row.setAttribute('aria-hidden', 'true'); button.tabIndex = -1; }
      const title = document.createElement('span');
      title.className = 'tt';
      title.textContent = item.title;
      const meta = document.createElement('span');
      meta.className = 'mt';
      const source = document.createElement('em');
      source.textContent = item.source;
      const published = document.createElement('time');
      published.dataset.time = String(item.time);
      published.textContent = container === expanded && item.time
        ? new Date(item.time).toLocaleString('zh-CN', { hour12: false }) : age(item.time);
      meta.append(source, published);
      if (item.original && item.original !== item.title) meta.append('AI 翻译');
      button.title = [...new Set([item.title, item.original, item.link].filter(Boolean))].join('\n');
      button.append(title, meta);
      const safeLink = safeExternalHref(item.link);
      storyMeta.set(button, item);
      button.onclick = () => {
        if (!native) return toast('浏览器预览使用模拟资讯');
        if (safeLink) void openSafeExternalUrl(safeLink, true).catch(() => toast('无法打开新闻原文'));
      };
      if (container === expanded && safeLink) {
        const wrap = document.createElement('div');
        wrap.className = 'newsItemRow';
        storyMeta.set(wrap, item);
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'icon-btn newsCopyBtn';
        copyBtn.title = '复制新闻链接';
        copyBtn.setAttribute('aria-label', `复制「${item.title}」链接`);
        copyBtn.innerHTML = COPY_URL_SVG;
        copyBtn.onclick = async event => {
          event.stopPropagation();
          try {
            await navigator.clipboard.writeText(item.link);
            copyBtn.classList.add('ok-flash');
            copyBtn.innerHTML = CHECK_SVG;
            copyBtn.title = '已复制新闻链接';
            toast('已复制新闻链接');
            window.setTimeout(() => {
              copyBtn.classList.remove('ok-flash');
              copyBtn.innerHTML = COPY_URL_SVG;
              copyBtn.title = '复制新闻链接';
            }, 1500);
          } catch {
            toast('复制失败');
          }
        };
        wrap.append(button, copyBtn);
        row.append(wrap);
      } else {
        row.append(button);
      }
      host.append(row);
    }
    if (useFrag) container.append(host);
  }

  async function translateTitles() {
    if (!native || !running || pending || !options.model || translating || aiError) return;
    const current = options;
    const key = modelKey(current.model);
    const last = read<{ key: string; time: number } | null>(batchKey, null);
    if (!isExpandedOpen() && last?.key === key && Date.now() - last.time < period) return;
    const titles = untranslatedTitles(currentStories(), currentTranslations());
    if (!titles.length) return;
    translating = true;
    render();
    try {
      // Snapshot once so a partial response cannot cause an endless paid retry.
      for (const batch of translationBatches(titles)) {
        const response = await invoke<string>('translate_news_titles', { settings: current.model, titles: batch });
        if (current !== options) return;
        const result = parseTranslations(batch, response);
        if (!result.size) throw new Error('模型未返回中文译文');
        const live = new Set(currentStories().map(item => item.title));
        translations = new Map([...currentTranslations(), ...result].filter(([title]) => live.has(title)));
        translationModel = key;
        localStorage.setItem(translationKey, JSON.stringify({ key, entries: [...translations] }));
        localStorage.setItem(batchKey, JSON.stringify({ key, time: Date.now() }));
        if (result.size < batch.length) aiError = '部分标题未返回中文译文';
        if (!isExpandedOpen() || !running || pending) break;
        render();
      }
    } catch (error) {
      if (current === options) aiError = String(error);
    } finally {
      translating = false;
      render();
      if (current !== options) void translateTitles();
    }
  }

  async function update(force = false) {
    if (!running || !native) return;
    if (pending) { refreshQueued = true; return; }
    const current = options;
    if (force || Date.now() >= next) aiError = '';
    const queue = enabled().filter(s => force || Date.now() >= nextRefreshAt(cache[s.url]));
    pending = true;
    render();
    async function worker() {
      while (running && current === options && queue.length) {
        const source = queue.shift();
        try {
          const raw = await invoke<RawStory[]>('fetch_news', { url: source.url });
          if (current !== options) return;
          const updated = Date.now();
          const items = collect(source, raw, updated);
          const previous = cache[source.url]?.items ?? [];
          cache[source.url] = { updated, items: uniqueStories([...items, ...previous.filter(item => item.time > updated - lifetime)]).slice(0, 40) };
        } catch (error) {
          if (current !== options) return;
          const previous = cache[source.url] ?? { updated: 0, items: [] };
          cache[source.url] = { ...previous, failedAt: Date.now(), error: String(error) };
        }
      }
    }
    await Promise.all([worker(), worker(), worker()]);
    pending = false;
    saveCache();
    const due = enabled().map(s => nextRefreshAt(cache[s.url]));
    next = Math.min(Date.now() + period, ...due);
    if (refreshQueued || queue.length) {
      refreshQueued = false;
      next = 0;
      if (running) return update();
    }
    render();
    if (isDialogVisible(dialog)) sourceRows();
    void translateTitles();
  }

  function openView() {
    if (!hostOptions.standalone && !newsDialog.open && !newsDialog.classList.contains('preview-open')) {
      newsDialog.showModal();
    }
    expanded.scrollTop = 0;
    render();
    expanded.focus();
    aiError = '';
    void translateTitles();
  }

  function reloadOptions() {
    const fresh = read<Options | null>(optionsKey, null);
    if (fresh) {
      options = fresh;
      aiError = '';
      pruneCache();
      render();
      if (native && running) void update(true);
    }
  }

  const clearSearchDebounce = () => {
    if (searchDebounceTimer) {
      window.clearTimeout(searchDebounceTimer);
      searchDebounceTimer = 0;
    }
  };

  if (sourceFilter) {
    sourceFilter.onchange = () => {
      clearSearchDebounce();
      selectedSource = sourceFilter.value;
      expanded.scrollTop = 0;
      render();
    };
  }
  if (searchInput) {
    searchInput.oninput = () => {
      searchQuery = searchInput.value;
      clearSearchDebounce();
      searchDebounceTimer = window.setTimeout(() => {
        searchDebounceTimer = 0;
        expanded.scrollTop = 0;
        render();
      }, 120);
    };
    searchInput.onkeydown = event => {
      if (event.key === 'Escape' && searchInput.value) {
        event.preventDefault();
        event.stopPropagation();
        clearSearchDebounce();
        searchQuery = '';
        searchInput.value = '';
        expanded.scrollTop = 0;
        render();
      }
    };
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', event => {
      if (event.defaultPrevented || event.isComposing) return;
      if (!isDialogVisible(newsDialog) || !searchInput) return;
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        event.stopPropagation();
        searchInput.focus();
        if (typeof searchInput.select === 'function') searchInput.select();
      }
    });
  }
  refresh.onclick = refreshExpanded.onclick = () => void update(true);
  el('expandNews').onclick = openView;
  retry.onclick = () => {
    aiError = '';
    void translateTitles();
  };
  el('closeNews').onclick = () => {
    if (hostOptions.onClose) hostOptions.onClose();
    else newsDialog.close();
  };
  el('newsOptions').onclick = () => {
    if (hostOptions.onOpenSettings) hostOptions.onOpenSettings();
    else openSettings('feeds');
  };
  render();
  const isDocHidden = () => Boolean(typeof document !== 'undefined' && document.hidden);
  let pollingActive = false;
  const stopPolling = () => {
    pollingActive = false;
    if (timer) {
      window.clearInterval(timer);
      timer = 0;
    }
  };
  const tick = () => {
    if (!running || isDocHidden() || pending) return;
    if (list && !list.hidden) {
      Array.from(list.querySelectorAll('time')).forEach(time => {
        time.textContent = age(Number(time.dataset.time));
      });
    }
    if (Date.now() >= next) void update();
    else if (options.model) void translateTitles();
  };
  const startPolling = () => {
    if (!native || !running || isDocHidden() || pollingActive) return;
    pollingActive = true;
    tick();
    timer = window.setInterval(tick, 60000);
  };
  const onVisibilityChange = () => {
    if (!running) return;
    if (isDocHidden()) stopPolling();
    else startPolling();
  };
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  const unregisterItemMenu = registerContextMenuProvider({
    id: 'news-items-and-feeds',
    priority: 60,
    match(ctx) {
      if (typeof ctx.target.closest !== 'function') return false;
      return Boolean(ctx.target.closest('.newsItemRow, .newsItem, #feedSources li'));
    },
    build(ctx) {
      const feedLi = ctx.target.closest<HTMLElement>('#feedSources li');
      if (feedLi) {
        const meta = feedRowMeta.get(feedLi);
        if (!meta) return null;
        const items: ContextMenuEntry[] = [
          {
            id: 'feed-toggle',
            label: meta.source.enabled ? '停用此订阅源' : '启用此订阅源',
            icon: meta.source.enabled ? 'eye-off' : 'eye',
            onSelect: () => {
              meta.toggle.checked = !meta.toggle.checked;
              meta.toggle.onchange?.(new Event('change'));
            },
          },
          {
            id: 'feed-copy-url',
            label: '复制订阅地址',
            icon: 'link',
            onSelect: () => void copyTextWithToast(meta.source.url, toast, '已复制订阅地址'),
          },
        ];
        if (meta.removeBtn) {
          items.push({ type: 'separator' });
          items.push({
            id: 'feed-remove',
            label: '移除此订阅源',
            icon: 'trash',
            danger: true,
            onSelect: () => meta.removeBtn?.click(),
          });
        }
        return items;
      }

      const cardEl = ctx.target.closest<HTMLElement>('.newsItemRow') ?? ctx.target.closest<HTMLElement>('.newsItem');
      const item = cardEl ? storyMeta.get(cardEl) : null;
      if (!item) return null;
      const safeLink = safeExternalHref(item.link);
      const items: ContextMenuEntry[] = [
        {
          id: 'news-open-link',
          label: '在浏览器打开原文',
          icon: 'external-link',
          disabled: !native || !safeLink,
          onSelect: () => {
            if (safeLink) void openSafeExternalUrl(safeLink, true).catch(() => toast('无法打开新闻原文'));
          },
        },
        {
          id: 'news-copy-link',
          label: '复制新闻链接',
          icon: 'link',
          disabled: !safeLink,
          onSelect: () => {
            if (safeLink) void copyTextWithToast(safeLink, toast, '已复制新闻链接');
          },
        },
        {
          id: 'news-copy-title',
          label: '复制新闻标题',
          icon: 'copy',
          onSelect: () => void copyTextWithToast(item.title, toast, '已复制新闻标题'),
        },
      ];
      if (item.original && item.original !== item.title) {
        items.push({
          id: 'news-copy-original',
          label: '复制原文标题',
          icon: 'copy',
          onSelect: () => void copyTextWithToast(item.original!, toast, '已复制原文标题'),
        });
      }
      if (item.source) {
        items.push({ type: 'separator' });
        if (selectedSource !== item.source) {
          items.push({
            id: 'news-filter-source',
            label: `仅看「${item.source}」`,
            icon: 'search',
            onSelect: () => {
              selectedSource = item.source;
              if (sourceFilter) sourceFilter.value = selectedSource;
              expanded.scrollTop = 0;
              render();
            },
          });
        } else {
          items.push({
            id: 'news-filter-all',
            label: '显示全部来源',
            icon: 'filter-x',
            onSelect: () => {
              selectedSource = '';
              if (sourceFilter) sourceFilter.value = '';
              expanded.scrollTop = 0;
              render();
            },
          });
        }
      }
      return items;
    },
  });

  const unregisterBlankMenu = registerContextMenuProvider({
    id: 'news-blank',
    priority: 40,
    match(ctx) {
      if (typeof ctx.target.closest !== 'function') return false;
      if (!ctx.target.closest('#newsDialog')) return false;
      return !ctx.editable && !ctx.selectionText;
    },
    build() {
      const items: ContextMenuEntry[] = [
        {
          id: 'news-refresh',
          label: '刷新新闻',
          icon: 'refresh',
          disabled: !native || pending || enabled().length === 0,
          onSelect: () => void update(true),
        },
      ];
      if (retry && !retry.hidden) {
        items.push({
          id: 'news-retry-translate',
          label: '重试标题翻译',
          icon: 'sparkles',
          onSelect: () => {
            aiError = '';
            void translateTitles();
          },
        });
      }
      items.push({
        id: 'news-focus-search',
        label: '聚焦筛选框',
        icon: 'search',
        shortcut: 'Ctrl+F',
        preventFocusRestore: true,
        onSelect: () => {
          searchInput?.focus();
          searchInput?.select?.();
        },
      });
      if (selectedSource || searchQuery) {
        items.push({
          id: 'news-clear-filter',
          label: '清除筛选条件',
          icon: 'filter-x',
          onSelect: () => {
            clearSearchDebounce();
            selectedSource = '';
            searchQuery = '';
            if (sourceFilter) sourceFilter.value = '';
            if (searchInput) searchInput.value = '';
            expanded.scrollTop = 0;
            render();
          },
        });
      }
      items.push({ type: 'separator' });
      items.push({
        id: 'news-manage-feeds',
        label: '管理新闻源',
        icon: 'settings',
        onSelect: () => {
          if (hostOptions.onOpenSettings) hostOptions.onOpenSettings();
          else openSettings('feeds');
        },
      });
      return items;
    },
  });

  const sync = (visible: boolean) => {
    if (!native || visible === running) return;
    running = visible;
    if (!running) {
      stopPolling();
      clearSearchDebounce();
      return;
    }
    startPolling();
  };
  const dispose = () => {
    running = false;
    unregisterItemMenu();
    unregisterBlankMenu();
    stopPolling();
    clearSearchDebounce();
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
  return Object.assign(sync, { openView, reloadOptions, refresh: () => void update(true), dispose });
}
