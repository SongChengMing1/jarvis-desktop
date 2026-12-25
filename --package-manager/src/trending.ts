import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import type { Settings } from './chat.ts';
import { parseTranslations } from './newsData.ts';
import { flashSettingsSync, registerSectionReset, setSectionDirty } from './settings.ts';
import { needsRefresh, periods, previewRepos, validSnapshot, type Period, type Repo, type Snapshot } from './trendingData.ts';

export interface TrendingPreferences {
  trendingPeriod: Period;
  trendingModelId: string;
}

export interface TrendingPreferencesBridge {
  get: () => TrendingPreferences;
  save: (patch: TrendingPreferences) => Promise<void>;
}

const colors = new Map(Object.entries({
  Python: '#3572A5',
  Rust: '#dea584',
  TypeScript: '#3178c6',
  JavaScript: '#f1e05a',
  Go: '#00ADD8',
  'C++': '#f34b7d',
  C: '#555555',
  Java: '#b07219',
  'C#': '#178600',
  Swift: '#F05138',
  Kotlin: '#A97BFF',
  Vue: '#41b883',
  Shell: '#89e051',
  HTML: '#e34c26',
  CSS: '#563d7c',
  Dart: '#00B4AB',
  Ruby: '#701516',
  PHP: '#4F5D95',
  Zig: '#ec915c',
}));

const NO_MODEL_HINT = '请先在设置中配置 AI 模型';
const COPY_URL_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const CHECK_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

function load<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
  catch { return fallback; }
}

function save(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; }
  catch { return false; }
}

export interface TrendingHostOptions {
  standalone?: boolean;
  onClose?: () => void;
}

export function setupTrending(
  native: boolean,
  models: () => Settings[],
  toast: (text: string) => void,
  prefsBridge?: TrendingPreferencesBridge,
  hostOptions: TrendingHostOptions = {},
) {
  const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const dialog = el<HTMLDialogElement>('trendDialog');
  const settingsDialog = el<HTMLDialogElement>('settingsDialog');
  const period = el<HTMLSelectElement>('trendPeriod');
  const language = el<HTMLSelectElement>('trendLanguage');
  const searchInput = el<HTMLInputElement>('trendSearch');
  const model = el<HTMLSelectElement>('trendModel');
  const translate = el<HTMLButtonElement>('trendTranslate');
  const message = el('trendMessage');
  const refresh = ['trendRefresh', 'trendReload'].map(id => el<HTMLButtonElement>(id));
  const settingsForm = el<HTMLFormElement>('trendingSettings');
  const defaultPeriodSelect = el<HTMLSelectElement>('trendDefaultPeriod');
  const defaultModelSelect = el<HTMLSelectElement>('trendDefaultModel');
  const settingsStatus = el('trendingSettingsStatus');
  const saveSettingsBtn = el<HTMLButtonElement>('saveTrendingSettings');
  const cacheKey = (p: Period) => 'trending.v1.' + p;
  const translationKey = 'trending.translations.v1';
  const snapshots = new Map<Period, Snapshot>();
  const pending = new Set<Period>();
  const failures = new Map<Period, number>();
  const errors = new Map<Period, string>();
  const translations = new Map<string, string>();
  const initialPrefs = prefsBridge?.get() ?? {
    trendingPeriod: 'daily' as Period,
    trendingModelId: load('trending.model.v1', ''),
  };
  let defaultPeriod: Period = initialPrefs.trendingPeriod;
  let defaultModelId = prefsBridge ? (initialPrefs.trendingModelId ?? '') : load('trending.model.v1', '');
  let current: Period = defaultPeriod;
  period.value = current;
  let running = false;
  let translating = false;
  let savingPrefs = false;
  let searchQuery = '';
  let timer = 0;
  let searchDebounceTimer = 0;
  let lastLangSig = '';
  if (native) {
    for (const p of Object.keys(periods) as Period[]) {
      const cached = load<Snapshot>(cacheKey(p), null);
      if (validSnapshot(cached)) snapshots.set(p, cached);
    }
    const entries = load(translationKey, []);
    if (Array.isArray(entries)) for (const pair of entries) {
      if (Array.isArray(pair) && pair.length === 2 && pair.every(v => typeof v === 'string')) translations.set(pair[0], pair[1]);
    }
  }

  function selectedModel() {
    const id = model.value || defaultModelId;
    return models().find(m => m.id === id);
  }

  function populateModelSelect(select: HTMLSelectElement, emptyLabel: string, preferredId: string) {
    select.replaceChildren(new Option(emptyLabel, ''));
    for (const item of models()) {
      const host = (() => {
        try { return new URL(item.baseUrl).host; }
        catch { return ''; }
      })();
      const label = host && item.name !== '浏览器模拟' ? `${item.name || item.model} · ${host}` : (item.name || item.model);
      select.add(new Option(label, item.id));
    }
    select.value = models().some(m => m.id === preferredId) ? preferredId : '';
  }

  function savedModelOptionValue() {
    return models().some(m => m.id === defaultModelId) ? defaultModelId : '';
  }

  function syncPeriodPills() {
    if (typeof document.querySelectorAll !== 'function') return;
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('#ghPeriodPills button'))) {
      btn.classList.toggle('active', btn.dataset.period === current);
    }
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('#trendPeriodBlade button'))) {
      btn.classList.toggle('active', btn.dataset.value === defaultPeriodSelect?.value);
    }
  }

  function prepareTrendingSettings() {
    defaultPeriodSelect.value = defaultPeriod;
    populateModelSelect(defaultModelSelect, '不预设翻译模型', defaultModelId);
    syncPeriodPills();
    const missing = !!defaultModelId && !models().some(m => m.id === defaultModelId);
    settingsStatus.classList.toggle('error', missing);
    settingsStatus.textContent = missing ? '原翻译模型已不存在，请重新选择。' : '';
    setSectionDirty('trending', false);
  }

  function key(m: Settings, text: string) {
    return JSON.stringify([m.id, m.baseUrl, m.protocol, m.model, text]);
  }

  function renderList(id: string, rows: Repo[], empty: string, canClearFilter = false) {
    const box = el(id);
    const scroll = box.scrollTop;
    const expanded = id === 'trendList';
    const max = Math.max(1, ...rows.map(r => r.gain ?? 0));
    const chosen = selectedModel();
    box.replaceChildren();
    if (!rows.length) {
      const label = document.createElement('p');
      label.className = 'trendEmpty';
      label.textContent = empty;
      box.append(label);
      if (expanded && canClearFilter) {
        const wrap = document.createElement('div');
        wrap.className = 'newsEmptyActions';
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'h-btn';
        clearBtn.textContent = '清除筛选';
        clearBtn.onclick = () => {
          clearSearchDebounce();
          language.value = '';
          searchQuery = '';
          if (searchInput) searchInput.value = '';
          render();
        };
        wrap.append(clearBtn);
        box.append(wrap);
      }
      return;
    }
    const useFrag = typeof document.createDocumentFragment === 'function';
    const host: DocumentFragment | HTMLElement = useFrag ? document.createDocumentFragment() : box;
    for (const repo of rows) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'repo';
      const span = (className: string, text: string) => {
        const node = document.createElement('span');
        node.className = className;
        node.textContent = text;
        button.append(node);
        return node;
      };
      const [owner, name] = repo.path.split('/');
      const prefix = document.createElement('s');
      prefix.textContent = owner + ' / ';
      span('n', name).prepend(prefix);
      const total = '★ ' + repo.stars.toLocaleString();
      const gain = repo.gain === null ? '' : '+' + repo.gain.toLocaleString();
      const stats = total + (gain ? ' · ' + periods[current] + ' ' + gain : '');
      span('st', expanded || !gain ? stats : '★ ' + gain);
      const translated = chosen && translations.get(key(chosen, repo.description));
      span('ds', translated || repo.description || '暂无简介');
      span('lg', repo.language || '未标注').style.setProperty('--lc', colors.get(repo.language) ?? 'var(--ov-muted)');
      if (!expanded) {
        const bar = document.createElement('div');
        bar.style.width = (repo.gain ?? 0) / max * 100 + '%';
        span('bar', '').append(bar);
      }
      const url = 'https://github.com/' + repo.path;
      button.title = [repo.path, stats, repo.description].join('\n');
      button.onclick = () => {
        if (native) void openUrl(url).catch(() => toast('无法打开仓库'));
        else window.open(url, '_blank', 'noopener,noreferrer');
      };
      if (expanded) {
        const row = document.createElement('div');
        row.className = 'repoRow';
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'icon-btn repoCopyBtn';
        copyBtn.title = '复制仓库地址';
        copyBtn.setAttribute('aria-label', `复制 ${repo.path} 地址`);
        copyBtn.innerHTML = COPY_URL_SVG;
        copyBtn.onclick = async event => {
          event.stopPropagation();
          try {
            await navigator.clipboard.writeText(url);
            copyBtn.classList.add('ok-flash');
            copyBtn.innerHTML = CHECK_SVG;
            copyBtn.title = '已复制仓库地址';
            toast('已复制仓库地址');
            window.setTimeout(() => {
              copyBtn.classList.remove('ok-flash');
              copyBtn.innerHTML = COPY_URL_SVG;
              copyBtn.title = '复制仓库地址';
            }, 1500);
          } catch {
            toast('复制失败');
          }
        };
        row.append(button, copyBtn);
        host.append(row);
      } else {
        host.append(button);
      }
    }
    if (useFrag) box.append(host);
    box.scrollTop = scroll;
  }

  function filtered() {
    const rows = snapshots.get(current)?.repos ?? [];
    const chosen = selectedModel();
    const q = searchQuery.trim().toLowerCase();
    return rows.filter(r => {
      if (language.value && r.language !== language.value) return false;
      if (!q) return true;
      const translated = (chosen && translations.get(key(chosen, r.description))) || '';
      return r.path.toLowerCase().includes(q)
        || (r.description || '').toLowerCase().includes(q)
        || translated.toLowerCase().includes(q);
    });
  }

  const isDialogVisible = (node: (HTMLElement & { open?: boolean }) | null) =>
    Boolean(node && (!node.hidden || Boolean(node.open)));

  const isExpandedOpen = () =>
    Boolean(isDialogVisible(dialog) || dialog?.classList.contains('preview-open'));

  function render() {
    const snapshot = snapshots.get(current);
    const rows = snapshot?.repos ?? [];
    const busy = pending.has(current);
    const error = errors.get(current);
    const date = snapshot ? new Date(snapshot.time).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    const status = !native ? '模拟数据' : busy ? '刷新中…' : error ? (snapshot ? '刷新失败 · 缓存' : '刷新失败') : date;
    const trendLabel = el('trendLabel');
    if (trendLabel) trendLabel.textContent = periods[current] + '趋势';
    el('trendStatus').textContent = status;
    el('trendStatus').title = error || date;
    el('trendBeacon')?.classList.toggle('busy', busy);
    syncPeriodPills();
    el('trendDetail').textContent = error ? status + ' ' + date + ' ' + error : status;
    for (const button of refresh) {
      button.disabled = busy;
      button.classList?.toggle('is-loading', busy);
      button.setAttribute?.('aria-busy', String(busy));
    }
    const previous = language.value;
    const languages = [...new Set(rows.map(r => r.language).filter(Boolean))].sort();
    const langSig = languages.join('\u0001');
    if (langSig !== lastLangSig || !language.children?.length) {
      lastLangSig = langSig;
      language.replaceChildren(new Option('榜内全部语言', ''), ...languages.map(l => new Option(l, l)));
    }
    if (languages.includes(previous)) language.value = previous;
    else if (previous) language.value = '';
    const visible = filtered();
    if (native && isExpandedOpen()) {
      if (!models().length) message.textContent = NO_MODEL_HINT;
      else if (message.textContent === NO_MODEL_HINT) message.textContent = '';
    }
    const empty = busy ? '正在加载 GitHub 趋势…' : error || '暂无仓库';
    const filterEmpty = !busy && rows.length > 0 && !visible.length && Boolean(language.value || searchQuery.trim());
    const reposEl = el('repos');
    if (reposEl && !reposEl.hidden) renderList('repos', rows.slice(0, 5), empty);
    if (isExpandedOpen()) renderList('trendList', visible, filterEmpty ? '没有匹配的仓库' : empty, filterEmpty);
    el('trendCount').textContent = '榜内 ' + visible.length + ' / ' + rows.length + ' 个仓库';
    translate.disabled = !native || !selectedModel() || translating || !visible.length;
    model.disabled = translating || !native;
  }

  async function update(force = false) {
    const p = current;
    if (!running || pending.has(p)) return;
    if (!native) {
      snapshots.set(p, { time: Date.now(), repos: previewRepos(p) });
      render();
      return;
    }
    if (!force && !needsRefresh(snapshots.get(p)?.time, failures.get(p))) return;
    pending.add(p);
    errors.delete(p);
    render();
    try {
      const repos = await invoke<Repo[]>('fetch_trending', { period: p });
      const snapshot = { time: Date.now(), repos };
      if (!validSnapshot(snapshot)) throw new Error('榜单数据无效');
      snapshots.set(p, snapshot);
      failures.delete(p);
      if (!save(cacheKey(p), snapshot)) toast('仓库缓存保存失败');
    } catch (error) {
      failures.set(p, Date.now());
      errors.set(p, String(error));
    } finally {
      pending.delete(p);
      if (current === p) render();
    }
  }

  translate.onclick = async () => {
    const chosen = selectedModel();
    if (!chosen || translating || !native) return;
    const titles = [...new Set(filtered().map(r => r.description))].filter(text =>
      /[a-z]/i.test(text) && !/\p{Script=Han}/u.test(text) && !translations.has(key(chosen, text)));
    if (!titles.length) { message.textContent = '暂无待翻译简介'; return; }
    translating = true;
    message.textContent = '翻译中…';
    render();
    try {
      let count = 0;
      for (let i = 0; i < titles.length; i += 20) {
        const batch = titles.slice(i, i + 20);
        const result = await invoke<string>('translate_repo_descriptions', { settings: chosen, titles: batch });
        for (const [original, text] of parseTranslations(batch, result)) {
          translations.set(key(chosen, original), text);
          count++;
        }
        while (translations.size > 300) translations.delete(translations.keys().next().value);
        if (!save(translationKey, [...translations])) toast('译文缓存保存失败');
      }
      message.textContent = count === titles.length ? '已翻译 ' + count + ' 条' : '部分简介未翻译，可重试';
    } catch { message.textContent = '翻译失败，保留原文，可重试'; }
    finally { translating = false; render(); }
  };

  const clearSearchDebounce = () => {
    if (searchDebounceTimer) {
      window.clearTimeout(searchDebounceTimer);
      searchDebounceTimer = 0;
    }
  };

  for (const button of refresh) button.onclick = () => void update(true);
  if (typeof document.querySelectorAll === 'function') {
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('#ghPeriodPills button'))) {
      btn.onclick = () => {
        const next = btn.dataset.period as Period | undefined;
        if (!next || next === current) return;
        clearSearchDebounce();
        current = next;
        period.value = current;
        language.value = '';
        if (!translating) message.textContent = '';
        render();
        void update();
      };
    }
  }
  function openView() {
    const previous = model.value || defaultModelId || load('trending.model.v1', '');
    populateModelSelect(model, '选择翻译模型', previous);
    period.value = current;
    if (!translating) message.textContent = '';
    if (!hostOptions.standalone && !dialog.open && !dialog.classList.contains('preview-open')) {
      dialog.showModal();
    }
    render();
    void update();
  }

  el('trendExpand').onclick = openView;
  el('trendClose').onclick = () => {
    if (hostOptions.onClose) hostOptions.onClose();
    else dialog.close();
  };
  period.onchange = () => {
    clearSearchDebounce();
    current = period.value as Period;
    language.value = '';
    el('trendList').scrollTop = 0;
    if (!translating) message.textContent = '';
    render();
    void update();
  };
  language.onchange = () => {
    clearSearchDebounce();
    if (!translating) message.textContent = '';
    el('trendList').scrollTop = 0;
    render();
  };
  if (searchInput) {
    searchInput.oninput = () => {
      searchQuery = searchInput.value;
      clearSearchDebounce();
      searchDebounceTimer = window.setTimeout(() => {
        searchDebounceTimer = 0;
        if (!translating) message.textContent = '';
        el('trendList').scrollTop = 0;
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
        if (!translating) message.textContent = '';
        el('trendList').scrollTop = 0;
        render();
      }
    };
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', event => {
      if (event.defaultPrevented || event.isComposing) return;
      if (!isDialogVisible(dialog) || !searchInput) return;
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        event.stopPropagation();
        searchInput.focus();
        if (typeof searchInput.select === 'function') searchInput.select();
      }
    });
  }
  model.onchange = () => {
    clearSearchDebounce();
    defaultModelId = model.value;
    if (native) save('trending.model.v1', model.value);
    if (prefsBridge) {
      void prefsBridge.save({ trendingPeriod: defaultPeriod, trendingModelId: defaultModelId }).catch(() => {});
    }
    if (!translating) message.textContent = '';
    el('trendList').scrollTop = 0;
    render();
  };

  async function persistTrendingPrefs(nextPeriod: Period, nextModelId: string) {
    if (savingPrefs) return;
    savingPrefs = true;
    saveSettingsBtn.disabled = true;
    settingsStatus.classList.remove('error');
    try {
      if (prefsBridge) {
        await prefsBridge.save({ trendingPeriod: nextPeriod, trendingModelId: nextModelId });
      }
      defaultPeriod = nextPeriod;
      defaultModelId = nextModelId;
      if (native) save('trending.model.v1', nextModelId);
      current = nextPeriod;
      period.value = current;
      language.value = '';
      if (isExpandedOpen()) populateModelSelect(model, '选择翻译模型', nextModelId);
      setSectionDirty('trending', false);
      settingsStatus.textContent = '';
      flashSettingsSync();
      render();
      void update();
    } catch (error) {
      settingsStatus.classList.add('error');
      settingsStatus.textContent = typeof error === 'string' ? error : '保存趋势设置失败';
    } finally {
      savingPrefs = false;
      saveSettingsBtn.disabled = false;
    }
  }

  if (settingsForm && settingsDialog) {
    defaultPeriodSelect.onchange = () => {
      syncPeriodPills();
      void persistTrendingPrefs(defaultPeriodSelect.value as Period, defaultModelSelect.value);
    };
    defaultModelSelect.onchange = () => {
      void persistTrendingPrefs(defaultPeriodSelect.value as Period, defaultModelSelect.value);
    };
    if (typeof document.querySelectorAll === 'function') {
      for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('#trendPeriodBlade button'))) {
        btn.onclick = () => {
          const val = btn.dataset.value as Period | undefined;
          if (!val || val === defaultPeriodSelect.value) return;
          defaultPeriodSelect.value = val;
          syncPeriodPills();
          void persistTrendingPrefs(val, defaultModelSelect.value);
        };
      }
    }
    settingsDialog.addEventListener('prepare-settings', prepareTrendingSettings);
    settingsDialog.addEventListener('models-changed', () => {
      if (isExpandedOpen()) {
        populateModelSelect(model, '选择翻译模型', model.value || defaultModelId);
        render();
      }
      if (!isDialogVisible(settingsDialog)) return;
      populateModelSelect(defaultModelSelect, '不预设翻译模型', defaultModelSelect.value || defaultModelId);
    });
    registerSectionReset('trending', prepareTrendingSettings);
    settingsForm.onsubmit = event => {
      event.preventDefault();
      void persistTrendingPrefs(defaultPeriodSelect.value as Period, defaultModelSelect.value);
    };
  }

  const isDocHidden = () => Boolean(typeof document !== 'undefined' && document.hidden);
  let pollingActive = false;
  const stopPolling = () => {
    pollingActive = false;
    if (timer) {
      window.clearInterval(timer);
      timer = 0;
    }
  };
  const startPolling = () => {
    if (!running || isDocHidden() || pollingActive) return;
    pollingActive = true;
    render();
    void update();
    if (native) {
      timer = window.setInterval(() => {
        if (running && !isDocHidden()) void update();
      }, 60_000);
    }
  };
  const onVisibilityChange = () => {
    if (!running) return;
    if (isDocHidden()) stopPolling();
    else startPolling();
  };
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  return {
    sync(active: boolean) {
      if (running === active) return;
      running = active;
      if (!running) {
        stopPolling();
        clearSearchDebounce();
        return;
      }
      startPolling();
    },
    dispose() {
      running = false;
      stopPolling();
      clearSearchDebounce();
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    },
    applyPreferences(prefs: TrendingPreferences) {
      const periodChanged = prefs.trendingPeriod !== defaultPeriod;
      const nextModelId = prefs.trendingModelId ?? '';
      const modelChanged = nextModelId !== defaultModelId;
      defaultPeriod = prefs.trendingPeriod;
      defaultModelId = nextModelId;
      if (native) save('trending.model.v1', defaultModelId);
      if (periodChanged && !isExpandedOpen()) {
        current = defaultPeriod;
        period.value = current;
        language.value = '';
      }
      if (isExpandedOpen()) {
        populateModelSelect(model, '选择翻译模型', modelChanged ? defaultModelId : (model.value || defaultModelId));
      }
      if (isDialogVisible(settingsDialog)) {
        defaultPeriodSelect.value = defaultPeriod;
        populateModelSelect(defaultModelSelect, '不预设翻译模型', defaultModelId);
        syncPeriodPills();
      }
      if (running) {
        render();
        void update();
      }
    },
    openView,
    refreshModels() {
      populateModelSelect(model, '选择翻译模型', model.value || defaultModelId);
      if (defaultModelSelect) {
        populateModelSelect(defaultModelSelect, '不预设翻译模型', defaultModelSelect.value || defaultModelId);
      }
      render();
    },
  };
}
