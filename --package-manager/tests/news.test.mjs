import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { builtins, collect, feedAddress, migrateSources, nextRefreshAt, parseTranslations, translatedStories, translationBatches, untranslatedTitles, uniqueStories } from '../src/newsData.ts';

function mockNode(tag = 'div') {
  const classes = new Set();
  const attrs = new Map();
  return Object.assign(new EventTarget(), {
    tagName: String(tag).toUpperCase(),
    children: [],
    dataset: {},
    value: '',
    checked: false,
    disabled: false,
    open: false,
    hidden: false,
    scrollTop: 0,
    scrollHeight: 0,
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
    replaceChildren(...items) { this.children = items; },
    setAttribute(k, v) { attrs.set(k, String(v)); this[k] = String(v); },
    getAttribute(k) { return attrs.get(k) ?? this[k] ?? null; },
    querySelectorAll() { return []; },
    showModal() { this.open = true; },
    close() { this.open = false; },
    focus() {},
  });
}

async function mountNews(t, native, getModels, onInvoke, hostOptions = {}) {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const n = Object.fromEntries([...html.matchAll(/id="(\w+)"/g)].map(([, id]) => [id, mockNode()]));
  const storage = new Map();
  const mocks = {
    document: {
      getElementById: id => n[id],
      createElement: tag => mockNode(tag),
      querySelectorAll: () => [],
    },
    window: {
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: (cmd, args) => onInvoke ? onInvoke(cmd, args) : Promise.resolve([]),
      },
      setInterval: () => 1,
      clearInterval() {},
      setTimeout: () => 1,
      clearTimeout() {},
    },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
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
  const { setupNews } = await import(`../src/news.ts?t=${Date.now()}-${Math.random()}`);
  const news = setupNews(native, getModels, () => {}, hostOptions);
  return { n, news };
}

test('setupNews: preview distributes enabled builtin sources, models-changed works when hidden=false, and failure shows recovery actions', async t => {
  // 1. Preview mode distributes items across enabled builtin source names.
  const previewMounted = await mountNews(t, false, () => [], null, { standalone: true });
  const sourceLabels = previewMounted.n.expandedNews.children.map(li => li.children[0].children[1].children[0].textContent);
  assert.ok(sourceLabels.length >= 4);
  assert.ok(!sourceLabels.includes('模拟资讯'));
  assert.deepEqual(new Set(sourceLabels), new Set(builtins.map(b => b.name)));

  // 2. Workbench settings panel (hidden=false, open=false) refreshes models on models-changed
  //    and shows .is-loading while pending + recovery buttons when all feeds fail.
  let modelList = [{ id: 'm1', name: '模型 1', model: 'm1', baseUrl: 'https://a.example.org', protocol: 'chatCompletions' }];
  let pendingResolvers = [];
  let settingsOpened = 0;
  const { n, news } = await mountNews(
    t,
    true,
    () => modelList,
    (cmd) => {
      if (cmd === 'fetch_news') {
        return new Promise((_resolve, reject) => { pendingResolvers.push(() => reject('网络不可用')); });
      }
      return Promise.resolve();
    },
    { standalone: true, onOpenSettings: () => { settingsOpened++; } },
  );

  n.settingsDialog.open = false;
  n.settingsDialog.hidden = false;
  n.settingsDialog.dispatchEvent(new Event('prepare-settings'));
  assert.equal(n.newsModel.children.length, 1);

  modelList = [
    ...modelList,
    { id: 'm2', name: '模型 2', model: 'm2', baseUrl: 'https://b.example.org', protocol: 'chatCompletions' },
  ];
  n.settingsDialog.dispatchEvent(new Event('models-changed'));
  assert.equal(n.newsModel.children.length, 2);

  // Start sync -> all feeds enter pending state -> #refreshExpanded gets .is-loading.
  news(true);
  await tick();
  assert.equal(n.refreshExpanded.classList.contains('is-loading'), true);

  // Reject all pending fetches -> .is-loading clears, feedSources in visible settings refreshes,
  // and empty state renders 「重试」 + 「管理新闻源」 recovery buttons.
  while (pendingResolvers.length) {
    const batch = pendingResolvers.splice(0);
    batch.forEach(fn => fn());
    await tick();
  }
  await tick();
  assert.equal(n.refreshExpanded.classList.contains('is-loading'), false);
  const emptyLi = n.expandedNews.children[0];
  assert.equal(emptyLi.className, 'empty');
  const actionsWrap = emptyLi.children.find(el => el.className === 'newsEmptyActions');
  assert.ok(actionsWrap);
  assert.deepEqual(actionsWrap.children.map(btn => btn.textContent), ['重试', '管理新闻源']);
  actionsWrap.children[1].onclick();
  assert.equal(settingsOpened, 1);
  // Settings sourceRows refreshed even though settingsDialog.open === false.
  assert.ok(n.feedSources.children.some(li => li.children[1].textContent === '网络不可用'));
  news(false);
});

const now = Date.parse('2026-12-12T10:00:00Z');
const items = [
  { title: '大模型发布', link: 'https://example.org/a?utm_source=test#top', date: 'Sat, 12 Dec 2026 09:10:00 GMT' },
  { title: 'AI research', link: 'https://example.org/b', date: '2026-12-12T09:20:00Z' },
  { title: '新手机上市', link: 'https://example.org/c', date: 'unknown' },
  { title: 'AI unsafe', link: 'javascript:alert(1)', date: 'unknown' },
];

test('HTTPS subscriptions and safe original links', () => {
  assert.equal(feedAddress(' https://example.org/atom '), 'https://example.org/atom');
  for (const url of ['file:///feed', 'https://user:pwd@example.org', 'http://example.org', 'bad']) {
    assert.throws(() => feedAddress(url));
  }
  const stories = collect(builtins[0], items, now);
  assert.equal(stories.length, 3);
  assert.equal(stories[0].link, 'https://example.org/a');
  assert.equal(stories[2].time, 0);
});

test('defaults and upgrade remove only the old built-in subscription', () => {
  assert.deepEqual(builtins.map(s => s.name), ['量子位', 'OpenAI', 'Google DeepMind', 'Hugging Face']);
  const old = { name: 'IT之家', url: 'https://www.ithome.com/rss/', enabled: true };
  const keep = [{ ...builtins[0], enabled: false }, { ...old, name: '自定义' }, { ...old, url: 'https://example.org/feed' }];
  assert.deepEqual(migrateSources([old, ...keep]), keep);
});

test('automatic refresh waits six hours after success or failure', () => {
  const sixHours = 21600000;
  assert.equal(nextRefreshAt(), 0);
  assert.equal(nextRefreshAt({ updated: now }), now + sixHours);
  assert.equal(nextRefreshAt({ updated: now, failedAt: now + 1000 }), now + 1000 + sixHours);
});

test('merges by title or URL and sorts by date', () => {
  const stories = collect(builtins[1], items.slice(0, 2), now);
  assert.equal(stories.length, 2);
  const ranked = uniqueStories([...stories, { ...stories[0], link: 'https://different.org/' }, { ...stories[1], title: '不同标题' }]);
  assert.deepEqual(ranked.map(s => s.title), ['AI research', '大模型发布']);
});

test('translate only uncached foreign titles, at most 20 per batch', () => {
  const stories = collect(builtins[0], items, now);
  assert.deepEqual(untranslatedTitles(stories, new Map()), ['AI research']);
  const cached = new Map([['AI research', 'AI 研究']]);
  assert.deepEqual(untranslatedTitles(stories, cached), []);
  const more = Array.from({ length: 22 }, (_, i) => ({ title: 'Release ' + i }));
  const batches = translationBatches(untranslatedTitles(more, cached));
  assert.deepEqual(batches.map(batch => batch.length), [20, 2]);
  assert.deepEqual(batches.flat(), more.map(item => item.title));
  assert.equal(parseTranslations(['Release'], '[{"id":0,"title":"Release"}]').size, 0);
});

test('partial and reordered translations preserve every story, URL and position', () => {
  const stories = [...collect(builtins[0], items, now),
    { title: 'News', link: 'https://example.org/d' }, { title: 'Update', link: 'https://example.org/e' }];
  const titles = untranslatedTitles(stories, new Map());
  const results = parseTranslations(titles, JSON.stringify([
    { id: 2, title: '更新', link: 'https://other.example' }, { id: 0, title: 'AI 研究' },
  ]));
  const translated = translatedStories(stories, results);
  assert.deepEqual(translated.map(s => s.title), ['大模型发布', 'AI 研究', '新手机上市', 'News', '更新']);
  assert.deepEqual(translated.map(s => s.link), stories.map(s => s.link));
  assert.equal(translated[1].original, 'AI research');
  assert.deepEqual(untranslatedTitles(stories, results), ['News']);
  assert.deepEqual(translatedStories(stories, new Map()), stories);
});

test('invalid translation responses cannot supply arbitrary indices', () => {
  for (const bad of ['oops', '{}', '[]', '[{"id":999,"title":"x"}]', '[{"id":0,"title":"x"},{"id":0,"title":"y"}]']) {
    assert.throws(() => parseTranslations(['One', 'Two'], bad));
  }
});
