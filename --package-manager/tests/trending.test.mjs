import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { needsRefresh, periods, previewRepos, validSnapshot } from '../src/trendingData.ts';

function mockNode(tag = 'div') {
  const classes = new Set();
  const attrs = new Map();
  return Object.assign(new EventTarget(), {
    tagName: String(tag).toUpperCase(),
    children: [],
    dataset: {},
    style: {
      props: {},
      setProperty(k, v) { this.props[k] = v; },
    },
    value: '',
    disabled: false,
    open: false,
    hidden: false,
    scrollTop: 0,
    classList: {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      contains: name => classes.has(name),
      toggle(name, on) {
        const next = on === undefined ? !classes.has(name) : Boolean(on);
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
    },
    add(item) { this.children.push(item); },
    append(...items) { this.children.push(...items); },
    prepend(...items) { this.children.unshift(...items); },
    replaceChildren(...items) { this.children = items; },
    setAttribute(k, v) { attrs.set(k, String(v)); this[k] = String(v); },
    getAttribute(k) { return attrs.get(k) ?? this[k] ?? null; },
    showModal() { this.open = true; },
    close() { this.open = false; },
    focus() { this.focused = true; },
    select() {},
  });
}

async function mountTrending(t, native, getModels, onInvoke, initialPrefs = { trendingPeriod: 'daily', trendingModelId: '' }) {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const n = Object.fromEntries([...html.matchAll(/id="(\w+)"/g)].map(([, id]) => [id, mockNode()]));
  const storage = new Map();
  const copied = [];
  const toasts = [];
  const winListeners = new Map();
  const pendingTimeouts = new Map();
  let nextTimeoutId = 1;
  let prefs = { ...initialPrefs };
  const mocks = {
    document: {
      hidden: false,
      getElementById: id => n[id],
      createElement: tag => mockNode(tag),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    window: {
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: (cmd, args) => onInvoke ? onInvoke(cmd, args) : Promise.resolve([]),
      },
      setInterval: () => 1,
      clearInterval() {},
      setTimeout(fn, ms) {
        const id = nextTimeoutId++;
        pendingTimeouts.set(id, { fn, ms });
        return id;
      },
      clearTimeout(id) {
        pendingTimeouts.delete(id);
      },
      open() {},
      addEventListener(type, fn) {
        const list = winListeners.get(type) ?? [];
        list.push(fn);
        winListeners.set(type, list);
      },
    },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    navigator: {
      clipboard: {
        writeText: text => { copied.push(text); return Promise.resolve(); },
      },
    },
    Option: class {
      constructor(text, value) { this.text = text; this.value = value; }
    },
  };
  for (const [key, value] of Object.entries(mocks)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else delete globalThis[key];
    });
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const { setupTrending } = await import(`../src/trending.ts?t=${Date.now()}-${Math.random()}`);
  const trending = setupTrending(
    native,
    getModels,
    msg => toasts.push(msg),
    {
      get: () => prefs,
      save: async patch => { prefs = { ...patch }; },
    },
    { standalone: true },
  );
  return {
    n,
    trending,
    copied,
    toasts,
    flushTimeouts(maxMs = 200) {
      for (const [id, entry] of [...pendingTimeouts.entries()]) {
        if ((entry.ms ?? 0) <= maxMs) {
          pendingTimeouts.delete(id);
          entry.fn();
        }
      }
    },
    dispatchWinKey(ev) {
      const event = Object.assign({
        key: '', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
        isComposing: false, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {},
      }, ev);
      for (const fn of winListeners.get('keydown') ?? []) fn(event);
      return event;
    },
  };
}

test('setupTrending: models-changed works with hidden=false, clears stale hint & default model, maps language colors, spinner & copy URL', async t => {
  let models = [];
  let resolveFetch;
  const { n, trending, copied } = await mountTrending(
    t,
    true,
    () => models,
    (cmd) => {
      if (cmd === 'fetch_trending') {
        return new Promise(resolve => { resolveFetch = resolve; });
      }
      return Promise.resolve();
    },
    { trendingPeriod: 'daily', trendingModelId: '' },
  );

  n.settingsDialog.open = false;
  n.settingsDialog.hidden = false;
  n.trendDialog.open = false;
  n.trendDialog.hidden = false;

  trending.sync(true);
  await tick();

  // While fetching, #trendReload has .is-loading and no-model hint is shown.
  assert.equal(n.trendReload.classList.contains('is-loading'), true);
  assert.equal(n.trendMessage.textContent, '请先在设置中配置 AI 模型');

  resolveFetch([
    { path: 'org/cpp-repo', stars: 1200, gain: 80, language: 'C++', description: 'Fast engine' },
    { path: 'org/unknown-lang', stars: 400, gain: 20, language: 'Brainfuck', description: 'Esoteric' },
  ]);
  await tick();

  assert.equal(n.trendReload.classList.contains('is-loading'), false);
  assert.equal(n.trendList.children.length, 2);

  // Verify expanded language dot color and var(--ov-muted) fallback (no #85dbe7).
  const firstRow = n.trendList.children[0];
  const secondRow = n.trendList.children[1];
  assert.equal(firstRow.className, 'repoRow');
  const firstLg = firstRow.children[0].children.find(el => el.className === 'lg');
  const secondLg = secondRow.children[0].children.find(el => el.className === 'lg');
  assert.equal(firstLg.style.props['--lc'], '#f34b7d');
  assert.equal(secondLg.style.props['--lc'], 'var(--ov-muted)');

  // Verify copy-repo-URL button on repo row.
  const copyBtn = firstRow.children[1];
  assert.ok(copyBtn.className.includes('repoCopyBtn'));
  await copyBtn.onclick({ stopPropagation() {} });
  assert.deepEqual(copied, ['https://github.com/org/cpp-repo']);

  // Adding a model updates both #trendDefaultModel and #trendModel when settingsDialog.hidden=false (open=false)
  // and clears stale '请先在设置中配置 AI 模型' hint.
  models = [{ id: 'm1', name: 'DeepSeek', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', protocol: 'chatCompletions' }];
  n.settingsDialog.dispatchEvent(new Event('models-changed'));
  assert.equal(n.trendDefaultModel.children.length, 2); // '不预设翻译模型' + m1
  assert.equal(n.trendModel.children.length, 2); // '选择翻译模型' + m1
  assert.equal(n.trendMessage.textContent, '');

  // Select m1, then applyPreferences with empty trendingModelId -> clears default model cleanly!
  trending.applyPreferences({ trendingPeriod: 'daily', trendingModelId: 'm1' });
  assert.equal(n.trendModel.value, 'm1');
  trending.applyPreferences({ trendingPeriod: 'daily', trendingModelId: '' });
  assert.equal(n.trendModel.value, '');
  assert.equal(n.trendDefaultModel.value, '');

  trending.sync(false);
});

test('setupTrending: #trendSearch filters repos, clears on Esc, offers 清除筛选 CTA, and focuses on Ctrl+F', async t => {
  const { n, trending, flushTimeouts, dispatchWinKey } = await mountTrending(
    t,
    true,
    () => [],
    cmd => {
      if (cmd === 'fetch_trending') {
        return Promise.resolve([
          { path: 'org/rust-kernel', stars: 5000, gain: 300, language: 'Rust', description: 'Blazing fast runtime' },
          { path: 'org/vue-studio', stars: 2400, gain: 120, language: 'Vue', description: 'Visual editor toolkit' },
        ]);
      }
      return Promise.resolve();
    },
  );
  n.trendDialog.hidden = false;
  trending.sync(true);
  await tick();

  assert.equal(n.trendList.children.length, 2);

  // Filter by description keyword (debounced).
  n.trendSearch.value = 'visual editor';
  n.trendSearch.oninput();
  flushTimeouts();
  assert.equal(n.trendList.children.length, 1);
  assert.equal(n.trendCount.textContent, '榜内 1 / 2 个仓库');

  // Empty filter state renders 清除筛选 button.
  n.trendSearch.value = 'no-such-repo-xyz';
  n.trendSearch.oninput();
  flushTimeouts();
  assert.equal(n.trendList.children[0].className, 'trendEmpty');
  const clearBtn = n.trendList.children[1].children[0];
  assert.equal(clearBtn.textContent, '清除筛选');
  clearBtn.onclick();
  assert.equal(n.trendSearch.value, '');
  assert.equal(n.trendList.children.length, 2);

  // Esc clears #trendSearch immediately and Ctrl+F focuses #trendSearch.
  n.trendSearch.value = 'rust';
  n.trendSearch.oninput();
  flushTimeouts();
  assert.equal(n.trendList.children.length, 1);
  let escPrevented = false;
  n.trendSearch.onkeydown({ key: 'Escape', preventDefault() { escPrevented = true; }, stopPropagation() {} });
  assert.equal(escPrevented, true);
  assert.equal(n.trendSearch.value, '');
  assert.equal(n.trendList.children.length, 2);

  n.trendSearch.focused = false;
  const fEv = dispatchWinKey({ key: 'f', ctrlKey: true });
  assert.equal(fEv.defaultPrevented, true);
  assert.equal(n.trendSearch.focused, true);

  trending.sync(false);
});

test('周期榜单使用独立的新增 Star，允许缺少新增数', () => {
  for (const period of Object.keys(periods)) {
    const repos = previewRepos(period);
    assert.ok(validSnapshot({ time: Date.now(), repos }));
    assert.ok(repos.length > 5);
    repos[0].gain = null;
    assert.ok(validSnapshot({ time: Date.now(), repos }));
  }
  assert.notEqual(previewRepos('weekly')[0].gain, previewRepos('daily')[0].gain);
});

test('拒绝无效缓存以及可能改变跳转目标的仓库路径', () => {
  const repo = previewRepos('daily')[0];
  for (const path of ['../bad', '//example.com', 'org/..', 'org/name/issues', 'org/a?x', 'org/%2e', 'org/']) {
    assert.equal(validSnapshot({ time: 1, repos: [{ ...repo, path }] }), false);
  }
  for (const repos of [[], [null], [{ ...repo, stars: -1 }], [{ ...repo, gain: '12' }]]) {
    assert.equal(validSnapshot({ time: 1, repos }), false);
  }
  assert.equal(validSnapshot(null), false);
});

test('缓存六小时后更新，失败后十五分钟再自动尝试', () => {
  const now = 100_000_000;
  assert.ok(needsRefresh(0, 0, now));
  assert.ok(!needsRefresh(now - 1000, 0, now));
  assert.ok(needsRefresh(now - 21600000, 0, now));
  assert.ok(!needsRefresh(0, now - 899999, now));
  assert.ok(needsRefresh(0, now - 900000, now));
});
