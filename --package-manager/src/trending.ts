import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import type { Settings } from './chat';
import { parseTranslations } from './newsData';
import { needsRefresh, periods, previewRepos, validSnapshot, type Period, type Repo, type Snapshot } from './trendingData';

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

export function setupTrending(native: boolean, models: () => Settings[], toast: (text: string) => void) {
  const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const dialog = el<HTMLDialogElement>('trendDialog');
  const period = el<HTMLSelectElement>('trendPeriod');
  const language = el<HTMLSelectElement>('trendLanguage');
  const model = el<HTMLSelectElement>('trendModel');
  const translate = el<HTMLButtonElement>('trendTranslate');
  const message = el('trendMessage');
  const refresh = ['trendRefresh', 'trendReload'].map(id => el<HTMLButtonElement>(id));
  const cacheKey = (p: Period) => 'trending.v1.' + p;
  const translationKey = 'trending.translations.v1';
  const snapshots = new Map<Period, Snapshot>();
  const pending = new Set<Period>();
  const failures = new Map<Period, number>();
  const errors = new Map<Period, string>();
  const translations = new Map<string, string>();
  let current: Period = 'daily';
  let running = false;
  let translating = false;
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
    return models().find(m => m.id === model.value);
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

  function render() {
    const snapshot = snapshots.get(current);
    const rows = snapshot?.repos ?? [];
    const busy = pending.has(current);
    const error = errors.get(current);
    const date = snapshot ? new Date(snapshot.time).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    const status = !native ? '模拟数据' : busy ? '刷新中…' : error ? (snapshot ? '刷新失败 · 缓存' : '刷新失败') : date;
    el('trendLabel').textContent = periods[current] + '趋势';
    el('trendStatus').textContent = status;
    el('trendStatus').title = error || date;
    el('trendDetail').textContent = error ? status + ' ' + date + ' ' + error : status;
    for (const button of refresh) button.disabled = busy;
    const previous = language.value;
    const languages = [...new Set(rows.map(r => r.language).filter(Boolean))].sort();
    language.replaceChildren(new Option('榜内全部语言', ''), ...languages.map(l => new Option(l, l)));
    if (languages.includes(previous)) language.value = previous;
    const visible = filtered();
    if (native && dialog.open && !models().length) message.textContent = '请先在设置中配置 AI 模型';
    const empty = busy ? '正在加载 GitHub 趋势…' : error || '暂无仓库';
    renderList('repos', rows.slice(0, 5), empty);
    if (dialog.open) renderList('trendList', visible, empty);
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
  el('trendExpand').onclick = () => {
    const previous = model.value || load('trending.model.v1', '');
    model.replaceChildren(new Option('选择翻译模型', ''), ...models().map(m => new Option(m.name || m.model, m.id)));
    if (models().some(m => m.id === previous)) model.value = previous;
    if (!translating) message.textContent = '';
    dialog.showModal();
    render();
  };
  el('trendClose').onclick = () => dialog.close();
  period.onchange = () => {
    current = period.value as Period;
    language.value = '';
    el('trendList').scrollTop = 0;
    if (!translating) message.textContent = '';
    render();
    void update();
  };
  language.onchange = model.onchange = () => {
    if (native) save('trending.model.v1', model.value);
    if (!translating) message.textContent = '';
    el('trendList').scrollTop = 0;
    render();
  };
  return (active: boolean) => {
    if (running === active) return;
    running = active;
    window.clearInterval(timer);
    if (running) {
      render();
      void update();
      if (native) timer = window.setInterval(() => void update(), 60_000);
    }
  };
}
