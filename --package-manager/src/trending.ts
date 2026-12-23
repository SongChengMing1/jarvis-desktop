import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import type { Settings } from './chat';
import { parseTranslations } from './newsData';
import { flashSettingsSync, registerSectionReset, setSectionDirty } from './settings';
import { needsRefresh, periods, previewRepos, validSnapshot, type Period, type Repo, type Snapshot } from './trendingData';

export interface TrendingPreferences {
  trendingPeriod: Period;
  trendingModelId: string;
}

export interface TrendingPreferencesBridge {
  get: () => TrendingPreferences;
  save: (patch: TrendingPreferences) => Promise<void>;
}

const colors = new Map(Object.entries({
  Python: '#3572A5', Rust: '#dea584', TypeScript: '#3178c6', JavaScript: '#f1e05a', Go: '#00ADD8',
}));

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
  let defaultModelId = initialPrefs.trendingModelId || load('trending.model.v1', '');
  let current: Period = defaultPeriod;
  period.value = current;
  let running = false;
  let translating = false;
  let savingPrefs = false;
  let timer: number;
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

  function renderList(id: string, rows: Repo[], empty: string) {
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
      return;
    }
    for (const repo of rows) {
      const button = document.createElement('button');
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
      span('lg', repo.language || '未标注').style.setProperty('--lc', colors.get(repo.language) ?? '#85dbe7');
      if (!expanded) {
        const bar = document.createElement('div');
        bar.style.width = (repo.gain ?? 0) / max * 100 + '%';
        span('bar', '').append(bar);
      }
      button.title = [repo.path, stats, repo.description].join('\n');
      button.onclick = () => {
        const url = 'https://github.com/' + repo.path;
        if (native) void openUrl(url).catch(() => toast('无法打开仓库'));
        else window.open(url, '_blank', 'noopener,noreferrer');
      };
      box.append(button);
    }
    box.scrollTop = scroll;
  }

  function filtered() {
    const rows = snapshots.get(current)?.repos ?? [];
    return rows.filter(r => !language.value || r.language === language.value);
  }

  const isExpandedOpen = () =>
    Boolean(hostOptions.standalone || dialog?.open || dialog?.classList.contains('preview-open'));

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
    for (const button of refresh) button.disabled = busy;
    const previous = language.value;
    const languages = [...new Set(rows.map(r => r.language).filter(Boolean))].sort();
    language.replaceChildren(new Option('榜内全部语言', ''), ...languages.map(l => new Option(l, l)));
    if (languages.includes(previous)) language.value = previous;
    const visible = filtered();
    if (native && isExpandedOpen() && !models().length) message.textContent = '请先在设置中配置 AI 模型';
    const empty = busy ? '正在加载 GitHub 趋势…' : error || '暂无仓库';
    renderList('repos', rows.slice(0, 5), empty);
    if (isExpandedOpen()) renderList('trendList', visible, empty);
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

  for (const button of refresh) button.onclick = () => void update(true);
  if (typeof document.querySelectorAll === 'function') {
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('#ghPeriodPills button'))) {
      btn.onclick = () => {
        const next = btn.dataset.period as Period | undefined;
        if (!next || next === current) return;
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
    current = period.value as Period;
    language.value = '';
    el('trendList').scrollTop = 0;
    if (!translating) message.textContent = '';
    render();
    void update();
  };
  language.onchange = () => {
    if (!translating) message.textContent = '';
    el('trendList').scrollTop = 0;
    render();
  };
  model.onchange = () => {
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
      if (dialog.open) populateModelSelect(model, '选择翻译模型', nextModelId);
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
      if (dialog.open) populateModelSelect(model, '选择翻译模型', model.value || defaultModelId);
      if (!settingsDialog.open) return;
      populateModelSelect(defaultModelSelect, '不预设翻译模型', defaultModelSelect.value || defaultModelId);
    });
    registerSectionReset('trending', prepareTrendingSettings);
    settingsForm.onsubmit = event => {
      event.preventDefault();
      void persistTrendingPrefs(defaultPeriodSelect.value as Period, defaultModelSelect.value);
    };
  }

  return {
    sync(active: boolean) {
      if (running === active) return;
      running = active;
      window.clearInterval(timer);
      if (running) {
        render();
        void update();
        if (native) timer = window.setInterval(() => void update(), 60_000);
      }
    },
    applyPreferences(prefs: TrendingPreferences) {
      const periodChanged = prefs.trendingPeriod !== defaultPeriod;
      defaultPeriod = prefs.trendingPeriod;
      defaultModelId = prefs.trendingModelId || defaultModelId;
      if (periodChanged && !isExpandedOpen()) {
        current = defaultPeriod;
        period.value = current;
        language.value = '';
      }
      if (isExpandedOpen()) populateModelSelect(model, '选择翻译模型', model.value || defaultModelId);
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
