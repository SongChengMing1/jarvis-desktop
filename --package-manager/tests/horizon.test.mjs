import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildLibrary, mergeWiki, previewWiki, readWiki, wikiQuery, wikiStorageKey } from '../src/horizonWiki.ts';
import { wikiField } from '../src/horizonFields.ts';
import { setupHorizon } from '../src/horizon.ts';
import { horizonCards as cards } from '../src/horizonCards.ts';
import { localDay, markRead, restoreReading, startDay, toggleSave } from '../src/horizonData.ts';

test('local calendar day and seven full batches with no repeated concepts', () => {
  assert.equal(localDay(new Date(2026, 0, 1, 0, 1)), '2026-01-01');
  const state = restoreReading(null, cards);
  assert.equal(new Set(cards.map(c => c.id)).size, cards.length);
  assert.equal(new Set(cards.map(c => c.term)).size, cards.length);
  for (const card of cards) {
    assert.ok(Object.values(card).every(value => value.trim()));
    assert.equal(new URL(card.source).protocol, 'https:');
  }
  for (let d = 1; d <= 7; d++) {
    startDay(state, cards, localDay(new Date(2026, 11, d)));
    assert.equal(state.daily.length, 5);
    assert.equal(new Set(state.daily).size, 5);
    if (d === 1) assert.equal(new Set(cards.filter(c => state.daily.includes(c.id)).map(c => c.field)).size, 5);
    for (const id of state.daily) {
      assert.ok(!state.history.includes(id));
      markRead(state, id);
    }
  }
  assert.equal(state.history.length, 35);
  startDay(state, cards, '2026-12-08');
  assert.deepEqual(state.daily, []);
  assert.equal(state.current, '');
});

test('unopened cards remain available, known and seen cards are excluded, aliases share an id', () => {
  const pool = cards.slice(0, 5);
  const state = restoreReading(null, pool);
  startDay(state, pool, '2026-12-12');
  const [read, known, ...unread] = state.daily;
  markRead(state, read);
  markRead(state, read);
  markRead(state, known);
  toggleSave(state, read);
  const restored = restoreReading(JSON.stringify(state), pool);
  startDay(restored, pool, state.day);
  assert.deepEqual(restored, state);
  startDay(restored, [...pool, { ...pool[0], title: pool[0].term }], '2026-12-20');
  assert.deepEqual(new Set(restored.daily), new Set(unread));
  assert.equal(restored.daily.length, 3);
  toggleSave(restored, read);
  startDay(restored, pool, '2026-12-21');
  assert.ok(!restored.daily.includes(known));
  assert.deepEqual(restored.saved, []);
  assert.deepEqual(restored.history, [known, read]);
});

test('invalid storage and removed cards cannot break selection', () => {
  const { id } = cards[0];
  for (const raw of ['null', '{', '5', '{"daily":{},"history":3}']) {
    const state = restoreReading(raw, cards);
    startDay(state, cards, '2026-12-12');
    assert.equal(state.daily.length, 5);
  }
  const state = restoreReading(JSON.stringify({
    day: '2026-12-12', daily: ['removed'], saved: [id, id, 'removed'], known: 1,
  }), cards);
  startDay(state, cards, '2026-12-12');
  assert.equal(state.daily.length, 5);
  assert.deepEqual(state.saved, [id]);
  assert.deepEqual(state.asked, []);
});

function mount(t) {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  function node() {
    return {
      classList: { toggle(name, on) { this[name] = on; } },
      setAttribute(name, value) { this[name] = value; },
      replaceChildren(...children) { this.children = children; },
      append(...items) { this.children = items; },
      add() {},
      addEventListener(type, handler) { this[type] = handler; },
      focus() {},
      showModal() { this.open = true; },
      close() { this.open = false; this.onclose?.(); },
    };
  }
  const nodes = Object.fromEntries([...html.matchAll(/id="(horizon\w*|settingsDialog)"/g)].map(([, id]) => [id, node()]));
  nodes.horizonMixBar.children = Array.from({ length: 4 }, () => ({ style: {} }));
  const article = { scrollTop: 120, contains: () => false };
  nodes.horizonDialog.querySelector = () => article;
  const storage = new Map();
  const warnings = [];
  const mocks = {
    Option: class {},
    document: { getElementById: id => nodes[id], createElement: node },
    window: { clearInterval() {}, setInterval(fn) { this.tick = fn; } },
    localStorage: { getItem: key => storage.get(key), setItem: (k, v) => storage.set(k, v) },
  };
  for (const [key, mock] of Object.entries(mocks)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
    Object.defineProperty(globalThis, key, { configurable: true, value: mock });
  }
  const init = (native = false, ask) => setupHorizon(native, message => warnings.push(message), ask);
  const state = () => JSON.parse(storage.get('horizon.reading.v1'));
  return { nodes, article, init, state, warnings };
}

test('buttons, arrows, detail reading, saved records survive restarting', t => {
  const { nodes: n, article, init, state } = mount(t);
  const sync = init();
  sync(true);
  const titles = new Set();
  for (let i = 0; i < 5; i++) {
    const title = n.horizonTitle.textContent;
    titles.add(title);
    assert.equal(n.horizonCount.textContent, '今日 0' + (i + 1) + ' / 05');
    const markers = n.horizonSteps.children;
    assert.deepEqual(markers.filter(m => m.classList.current), [markers[i]]);
    assert.ok(n.horizonGlyph.d);
    n.horizonExpand.onclick();
    assert.equal(n.horizonDialog.open, true);
    assert.equal(article.scrollTop, 0);
    assert.equal(n.horizonHeading.textContent, title);
    assert.equal(n.horizonIntro.textContent, n.horizonSummary.textContent);
    for (const field of ['Example', 'Prompt', 'Source']) assert.ok(n['horizon' + field].textContent);
    article.scrollTop = 120;
    n.horizonClose.onclick();
    assert.equal(n.horizonDialog.open, false);
    assert.equal(n.horizonTitle.textContent, title);
    n.horizonNext.onclick();
  }
  assert.equal(titles.size, 5);
  assert.equal(n.horizonCount.textContent, '今日 01 / 05');
  n.horizonSave.onclick();
  const saved = n.horizonTitle.textContent;
  n.horizonPrev.onclick();
  assert.equal(n.horizonCount.textContent, '今日 05 / 05');
  n.horizon.onkeydown({ key: 'ArrowRight', preventDefault() {} });
  assert.equal(n.horizonCount.textContent, '今日 01 / 05');
  n.horizon.onkeydown({ key: 'ArrowLeft', altKey: true, preventDefault: assert.fail });
  assert.equal(n.horizonCount.textContent, '今日 01 / 05');
  n.horizon.onkeydown({ key: 'ArrowLeft', preventDefault() {} });
  assert.equal(n.horizonKnow, undefined);
  const before = state();
  sync(false);
  init()(true);
  assert.deepEqual(state(), before);
  assert.equal(n.horizonCount.textContent, '今日 05 / 05');
  n.horizonRecords.onclick();
  n.horizonSavedTab.onclick();
  assert.equal(n.horizonList.children.length, 1);
  n.horizonList.children[0].onclick();
  assert.equal(n.horizonHeading.textContent, saved);
  n.horizonDetailSave.onclick();
  n.horizonClose.onclick();
  assert.equal(n.horizonList.children.length, 0);
  n.horizonAskedTab.onclick();
  assert.equal(n.horizonList.children.length, 0);
  n.horizonLibraryClose.onclick();
  assert.equal(state().current, before.current);
  assert.deepEqual(state().asked, []);
  assert.deepEqual(state().saved, []);
});

test('midnight rollover waits for reading to close and pauses while hidden', t => {
  const { nodes: n, init, state } = mount(t);
  const date = new Date(2026, 11, 31, 23, 59);
  t.mock.timers.enable({ apis: ['Date'], now: date.getTime() });
  const sync = init();
  sync(true);
  n.horizonExpand.onclick();
  const first = state();
  t.mock.timers.tick(120000);
  window.tick();
  assert.ok(n.horizonNotice.textContent);
  assert.deepEqual(state(), first);
  n.horizonClose.onclick();
  assert.equal(state().day, '2027-01-01');
  assert.equal(n.horizonNotice.textContent, '');
  assert.ok(!state().daily.includes(first.current));
  sync(false);
  t.mock.timers.tick(86400000);
  window.tick();
  assert.equal(state().day, '2027-01-01');
  sync(true);
  assert.equal(state().day, '2027-01-02');
});

test('a storage failure warns once and still allows offline reading', t => {
  const { nodes: n, init, warnings } = mount(t);
  localStorage.setItem = () => { throw Error('quota'); };
  init()(true);
  n.horizonNext.onclick();
  n.horizonSave.onclick();
  assert.equal(n.horizonSave['aria-pressed'], 'true');
  assert.equal(warnings.length, 1);
});

test('wiki records validate input, deduplicate across languages and page IDs and keep local sources', () => {
  const article = previewWiki.articles[0];
  const batch = { next: 10, articles: [
    ...previewWiki.articles,
    { ...article, title: '同一页面的新标题' },
    { ...article, page: 4, term: 'Butterfly_effect', title: '蝴蝶效應' },
    { ...article, page: 5, term: 'Fermi problem', title: '费米问题' },
    { ...article, page: 6, title: '二分查找', term: '' },
    { ...article, page: 7, title: '<b>标题</b>' },
    { ...article, page: 8, extract: '' },
    { ...article, page: -1 },
    null,
  ] };
  const initial = readWiki(null);
  const cache = mergeWiki(initial, batch);
  assert.equal(initial.articles.length, 0);
  assert.equal(cache.offsets[0], 10);
  assert.notEqual(wikiQuery(cache).keyword, wikiQuery(initial).keyword);
  const again = mergeWiki(readWiki(JSON.stringify(cache)), batch);
  assert.deepEqual(again.articles, cache.articles);
  const library = buildLibrary(again);
  assert.equal(library.cards.size, cards.length + 2);
  assert.equal(library.wiki.size, 5);
  assert.equal(library.wiki.get('anchoring-effect').title, '錨定效應');
  assert.equal(library.wiki.get('fermi-problem').title, '费米问题');
  assert.equal(library.wiki.get('binary-search-algorithm').title, '二分查找');
  assert.equal(library.cards.get('anchoring-effect').title, '锚定效应');
  assert.equal(decodeURI(library.cards.get('zhwiki:1').source), 'https://zh.wikipedia.org/wiki/蝴蝶效应');
  assert.throws(() => mergeWiki(cache, {}));
  const empty = mergeWiki(cache, { articles: [{}], next: 20 });
  assert.deepEqual(empty.articles, cache.articles);
  assert.equal(empty.offsets[cache.topic], 20);
  assert.notEqual(wikiQuery(empty).keyword, wikiQuery(cache).keyword);
});

test('manual sync preserves today; unseen entries are selectable tomorrow and survive offline restart', async t => {
  const { nodes: n, init, state } = mount(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 12, 12).getTime() });
  const ids = cards.map(card => card.id);
  localStorage.setItem('horizon.reading.v1', JSON.stringify({
    day: '2026-12-12', daily: ids.slice(0, 5), current: ids[3], history: ids,
    saved: [ids[1]], known: ['anchoring-effect'],
  }));
  const sync = init();
  sync(true);
  const before = state();
  n.horizonRecords.onclick();
  await n.horizonSync.onclick();
  assert.match(n.horizonSyncStatus.textContent, /新增 2 张，补充出处 1 条/);
  assert.deepEqual(state(), before);
  assert.equal(n.horizonList.children.length, 3);
  assert.match(n.horizonList.children[0].children[1].textContent, /认知心理学 · 已补充来源/);
  assert.match(n.horizonList.children[2].children[1].textContent, /数学/);
  n.horizonList.children[0].onclick();
  assert.equal(n.horizonExtraSource.hidden, false);
  n.horizonClose.onclick();
  n.horizonList.children[1].onclick();
  assert.ok(n.horizonExample.textContent);
  n.horizonDetailSave.onclick();
  n.horizonClose.onclick();
  assert.equal(state().current, before.current);
  await n.horizonSync.onclick();
  assert.match(n.horizonSyncStatus.textContent, /新增 0 张/);
  n.horizonLibraryClose.onclick();
  sync(false);
  t.mock.timers.tick(86400000);
  init()(true);
  assert.deepEqual(state().daily, ['zhwiki:1']);
  assert.equal(n.horizonTitle.textContent, '蝴蝶效应');
  assert.equal(n.horizonField.textContent, '数学');
  n.horizonExpand.onclick();
  assert.equal(n.horizonDetailField.textContent, '数学');
  assert.match(n.horizonSource.textContent, /中文维基百科 · 蝴蝶效应/);
  n.horizonClose.onclick();
  assert.deepEqual(state().saved, ['zhwiki:2', ids[1]]);
  assert.ok(state().history.includes('anchoring-effect'));
});

test('native sync coalesces clicks and keeps the last successful cache on network or storage failures', async t => {
  const { nodes: n, init, state } = mount(t);
  const calls = [];
  let complete;
  window.__TAURI_INTERNALS__ = {
    invoke(cmd, data) {
      calls.push({ cmd, data });
      return new Promise((resolve, reject) => { complete = { resolve, reject }; });
    },
  };
  init(true)(true);
  n.horizonRecords.onclick();
  assert.equal(calls.length, 0);
  const first = n.horizonSync.onclick();
  await n.horizonSync.onclick();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { cmd: 'fetch_horizon', data: { keyword: '效应', offset: 0 } });
  complete.resolve(previewWiki);
  await first;
  const saved = localStorage.getItem(wikiStorageKey);
  assert.ok(saved);
  const before = state();
  const retry = n.horizonSync.onclick();
  complete.reject('网络离线');
  await retry;
  assert.match(n.horizonSyncStatus.textContent, /已保留.*网络离线/);
  assert.equal(n.horizonSync.disabled, false);
  const save = localStorage.setItem;
  localStorage.setItem = () => { throw Error('quota'); };
  const third = n.horizonSync.onclick();
  complete.resolve(previewWiki);
  await third;
  assert.match(n.horizonSyncStatus.textContent, /无法保存/);
  localStorage.setItem = save;
  assert.equal(localStorage.getItem(wikiStorageKey), saved);
  assert.deepEqual(state(), before);
  assert.deepEqual(calls[1], calls[2]);
  n.horizonWikiTab.onclick();
  assert.equal(n.horizonList.children.length, 3);
});

test('subject labels use visible categories and fall back to bilingual cached article text', () => {
  assert.equal(wikiField('示例', '', '数学模型', ['维护', '量子力學']), '物理学');
  assert.equal(wikiField('示例', '', '', ['代数几何']), '数学');
  assert.equal(wikiField('示例', '', '', ['遺傳學']), '生物学');
  assert.equal(wikiField('多普勒效應', '', ''), '物理学');
  assert.equal(wikiField('示例', 'Mandela effect', ''), '认知心理学');
  assert.equal(wikiField('示例', '', '生物学中也会用数学描述种群变化'), '生物学');
  assert.equal(wikiField('某效应', '', '缺少学科线索'), '综合知识');
});

test('old wiki caches are classified offline and repeated pages enrich them without losing marks', () => {
  const article = { page: 200, title: '示例效应', term: '', extract: '这种现象可以在不同条件下观察到，最早来自一个数学模型。' };
  const old = readWiki(JSON.stringify({ articles: [article] }));
  const id = 'zhwiki:200';
  assert.equal(buildLibrary(old).cards.get(id).field, '数学');
  const marks = { saved: [id], history: [id] };
  const next = mergeWiki(old, { articles: [{ ...article, categories: ['細胞生物學'] }], next: 10 });
  const library = buildLibrary(readWiki(JSON.stringify(next)));
  assert.equal(library.cards.get(id).field, '生物学');
  assert.equal(library.wiki.size, 1);
  const state = restoreReading(JSON.stringify(marks), [...library.cards.values()]);
  for (const key of Object.keys(marks)) assert.deepEqual(state[key], marks[key]);
  const malformed = mergeWiki(next, { articles: [{ ...article, categories: [null, {}] }], next: 0 });
  assert.equal(buildLibrary(malformed).cards.get(id).field, '生物学');
});

test('preview sources keep separate lists and preserve today and saved topics across preference changes', async t => {
  const { nodes: n, init, state } = mount(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 14, 12).getTime() });
  const ids = cards.map(c => c.id);
  localStorage.setItem('horizon.reading.v1', JSON.stringify({
    day: '2026-12-14', daily: ids.slice(0, 5), current: ids[2], history: ids,
  }));
  const sync = init();
  sync(true);
  const today = state();
  n.horizonRecords.onclick();
  n.horizonDataTab.onclick();
  assert.equal(n.horizonSync.textContent, '同步关联');
  await n.horizonSync.onclick();
  assert.equal(n.horizonList.children.length, 1);
  n.horizonList.children[0].onclick();
  assert.equal(n.horizonHeading.textContent, '二分查找');
  assert.equal(n.horizonRelations.hidden, false);
  assert.match(n.horizonAliases.textContent, /折半查找/);
  assert.match(n.horizonLinks.children[0].textContent, /搜索算法/);
  n.horizonClose.onclick();
  n.horizonResearchTab.onclick();
  assert.equal(n.horizonSync.textContent, '同步主题');
  await n.horizonSync.onclick();
  await n.horizonSync.onclick();
  assert.equal(n.horizonList.children.length, 1);
  assert.equal(state().current, today.current);
  n.horizonWikiTab.onclick();
  assert.equal(n.horizonList.children.length, 0);
  n.horizonLibraryClose.onclick();
  t.mock.timers.tick(86400000);
  window.tick();
  assert.deepEqual(state().daily, ['openalex:T11636']);
  n.horizonExpand.onclick();
  assert.ok(n.horizonExample.textContent);
  assert.equal(n.horizonRelations.hidden, true);
  assert.equal(n.horizonResearch.hidden, false);
  assert.match(n.horizonKeywords.textContent, /Medical education/);
  assert.match(n.horizonDetailField.textContent, /医学/);
  assert.match(n.horizonSource.textContent, /OpenAlex/);
  n.horizonDetailSave.onclick();
  n.horizonClose.onclick();
  n.horizonRecords.onclick();
  n.horizonResearchTab.onclick();
  n.horizonSourceEnabled.checked = false;
  n.horizonSourceEnabled.onchange();
  n.horizonLibraryClose.onclick();
  sync(false);
  init()(true);
  assert.equal(state().current, 'openalex:T11636');
  n.horizonRecords.onclick();
  n.horizonResearchTab.onclick();
  assert.equal(n.horizonSourceEnabled.checked, false);
  n.horizonSavedTab.onclick();
  assert.equal(n.horizonList.children.length, 1);
});

test('disabled sources stop entering new batches but remain accessible for manual reading', async t => {
  const { nodes: n, init, state } = mount(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 14, 12).getTime() });
  localStorage.setItem('horizon.reading.v1', JSON.stringify({ history: cards.map(c => c.id) }));
  init()(true);
  n.horizonRecords.onclick();
  for (const tab of [n.horizonWikiTab, n.horizonResearchTab]) {
    tab.onclick();
    await n.horizonSync.onclick();
    n.horizonSourceEnabled.checked = false;
    n.horizonSourceEnabled.onchange();
  }
  n.horizonLibraryClose.onclick();
  t.mock.timers.tick(86400000);
  window.tick();
  assert.deepEqual(state().daily, []);
  n.horizonRecords.onclick();
  n.horizonResearchTab.onclick();
  assert.equal(n.horizonList.children.length, 1);
  n.horizonSourceEnabled.checked = true;
  n.horizonSourceEnabled.onchange();
  n.horizonLibraryClose.onclick();
  t.mock.timers.tick(86400000);
  window.tick();
  assert.deepEqual(state().daily, ['openalex:T11636']);
});

test('native Wikidata joins exact public page titles, enriches missing fields and ignores invalid links', async t => {
  const { nodes: n, init, state } = mount(t);
  const article = { page: 99, title: '测试概念', term: '', extract: '这个测试样本没有学科线索，适合检查关联是否生效。' };
  localStorage.setItem(wikiStorageKey, JSON.stringify({ articles: [article] }));
  localStorage.setItem('horizon.reading.v1', JSON.stringify({ history: cards.map(c => c.id) }));
  const entity = { title: article.title, id: 'Q123', aliases: ['别名'],
    links: [{ kind: '研究学科', id: 'Q456', label: '遗传学' }] };
  const calls = [];
  window.__TAURI_INTERNALS__ = {
    invoke(cmd, data) {
      calls.push([cmd, data]);
      return [{ ...entity, title: '另一个概念' }, entity,
        { ...entity, links: [{ kind: '错误', id: 'https://example.com/', label: '错误链接' }] }];
    },
  };
  init(true)(true);
  assert.equal(n.horizonField.textContent, '综合知识');
  const original = state();
  n.horizonRecords.onclick();
  n.horizonDataTab.onclick();
  await n.horizonSync.onclick();
  assert.deepEqual(calls[0], ['fetch_wikidata', { site: 'zhwiki', titles: [article.title] }]);
  assert.equal(n.horizonField.textContent, '生物学');
  assert.deepEqual(state(), original);
  assert.equal(n.horizonList.children.length, 1);
  n.horizonSourceEnabled.checked = false;
  n.horizonSourceEnabled.onchange();
  assert.equal(n.horizonField.textContent, '综合知识');
  n.horizonList.children[0].onclick();
  assert.equal(n.horizonRelations.hidden, true);
});

test('native research sync preserves paging on error, validates topic IDs and does not steal another tab', async t => {
  const { nodes: n, init } = mount(t);
  const calls = [];
  let finish;
  window.__TAURI_INTERNALS__ = { invoke(cmd, data) {
    calls.push([cmd, data]);
    return new Promise((resolve, reject) => { finish = { resolve, reject }; });
  } };
  init(true)(true);
  n.horizonRecords.onclick();
  n.horizonResearchTab.onclick();
  const topic = { id: 'T10001', title: 'Research', field: 'Mathematics', subfield: '', description: 'An example.', keywords: [] };
  const first = n.horizonSync.onclick();
  n.horizonWikiTab.onclick();
  finish.resolve({ topics: [topic], next: 2 });
  await first;
  assert.equal(n.horizonWikiTab['aria-pressed'], 'true');
  assert.equal(n.horizonList.children.length, 0);
  n.horizonResearchTab.onclick();
  assert.equal(n.horizonList.children.length, 1);
  const second = n.horizonSync.onclick();
  finish.reject('offline');
  await second;
  assert.match(n.horizonSyncStatus.textContent, /offline/);
  const third = n.horizonSync.onclick();
  finish.resolve({ topics: [{ ...topic, id: 'T1/../../other' }], next: 3 });
  await third;
  assert.match(n.horizonSyncStatus.textContent, /同步失败/);
  assert.deepEqual(calls, [1, 2, 2].map(page => ['fetch_openalex', { page }]));
  assert.equal(n.horizonList.children.length, 1);
  n.horizonList.children[0].onclick();
  assert.equal(n.horizonSource.title, 'https://openalex.org/T10001');
});

test('expanded daily view pages in place and persists the last position and marks', t => {
  const { nodes: n, init, state, article } = mount(t);
  init()(true);
  n.horizonExpand.onclick();
  const first = state();
  assert.equal(n.horizonDetailCount.textContent, '1 / 5');
  assert.equal(n.horizonLimit, undefined);
  n.horizonDialog.showModal = assert.fail;
  n.horizonDetailPrev.onclick();
  assert.equal(n.horizonDialog.open, true);
  assert.equal(n.horizonDetailCount.textContent, '5 / 5');
  assert.equal(n.horizonHeading.textContent, n.horizonTitle.textContent);
  assert.equal(state().current, first.daily[4]);
  n.horizonDetailSave.onclick();
  article.scrollTop = 120;
  n.horizonDialog.onkeydown({ key: 'ArrowRight', preventDefault() {} });
  assert.equal(article.scrollTop, 0);
  assert.equal(n.horizonDetailCount.textContent, '1 / 5');
  assert.equal(n.horizonDetailSave['aria-pressed'], 'false');
  for (const modifier of ['altKey', 'shiftKey', 'isComposing']) {
    n.horizonDialog.onkeydown({ key: 'ArrowLeft', [modifier]: true, preventDefault: assert.fail });
  }
  assert.equal(state().current, first.current);
  n.horizonDialog.onkeydown({ key: 'ArrowLeft', preventDefault() {} });
  assert.equal(n.horizonDetailSave['aria-pressed'], 'true');
  n.horizonDetailNext.onclick();
  n.horizonDetailNext.onclick();
  n.horizonClose.onclick();
  assert.equal(state().current, first.daily[1]);
  assert.equal(n.horizonCount.textContent, '今日 02 / 05');
  assert.deepEqual(state().history, [first.daily[1], first.daily[4], first.current]);
});

test('expanded saved list stays stable while unmarking, then refreshes on close', t => {
  const { nodes: n, init, state } = mount(t);
  init()(true);
  n.horizonSave.onclick();
  n.horizonNext.onclick();
  n.horizonSave.onclick();
  n.horizonNext.onclick();
  const before = state();
  n.horizonRecords.onclick();
  n.horizonSavedTab.onclick();
  n.horizonList.children[0].onclick();
  n.horizonDetailSave.onclick();
  n.horizonDetailNext.onclick();
  assert.equal(n.horizonDetailCount.textContent, '2 / 2');
  assert.equal(n.horizonDetailSave['aria-pressed'], 'true');
  assert.equal(n.horizonHeading.textContent, n.horizonList.children[1].title);
  n.horizonClose.onclick();
  assert.equal(n.horizonList.children.length, 1);
  n.horizonList.children[0].onclick();
  assert.equal(n.horizonDetailCount.textContent, '1 / 1');
  assert.equal(n.horizonDetailNext.disabled, true);
  assert.equal(n.horizonDetailPrev.disabled, true);
  n.horizonDialog.onkeydown({ key: 'ArrowRight', preventDefault() {} });
  assert.equal(n.horizonDetailCount.textContent, '1 / 1');
  assert.equal(state().current, before.current);
});

test('paging within a source refreshes the example, link and reading history only', async t => {
  const { nodes: n, init, state } = mount(t);
  init()(true);
  const today = state().current;
  n.horizonRecords.onclick();
  await n.horizonSync.onclick();
  n.horizonList.children[0].onclick();
  assert.equal(n.horizonExtraSource.hidden, false);
  n.horizonDetailNext.onclick();
  assert.ok(n.horizonExample.textContent);
  assert.equal(n.horizonExtraSource.hidden, true);
  assert.match(n.horizonSource.textContent, /曼德拉/);
  n.horizonDetailNext.onclick();
  assert.match(n.horizonSource.textContent, /蝴蝶/);
  assert.deepEqual(state().history.slice(0, 2), ['zhwiki:1', 'zhwiki:2']);
  n.horizonDetailNext.onclick();
  assert.ok(n.horizonExample.textContent);
  assert.equal(n.horizonExtraSource.hidden, false);
  assert.equal(state().current, today);
});

test('Ask uses the visible daily or saved card and keeps the reader open until confirmation', t => {
  const { nodes: n, init, state } = mount(t);
  let draft, confirm;
  init(false, (text, send) => { draft = text; confirm = send; })(true);
  n.horizonAsk.onclick();
  assert.ok(draft.includes(n.horizonTitle.textContent));
  n.horizonSave.onclick();
  n.horizonNext.onclick();
  n.horizonSave.onclick();
  n.horizonNext.onclick();
  const daily = state().current;
  n.horizonRecords.onclick();
  n.horizonSavedTab.onclick();
  n.horizonList.children[0].onclick();
  n.horizonDetailNext.onclick();
  n.horizonDetailAsk.onclick();
  assert.ok(draft.includes(n.horizonHeading.textContent));
  assert.ok(draft.includes(n.horizonPrompt.textContent));
  assert.equal(n.horizonDialog.open, true);
  assert.equal(n.horizonLibrary.open, true);
  assert.deepEqual(state().asked, []);
  confirm();
  assert.equal(state().asked[0], state().saved[1]);
  assert.equal(n.horizonDialog.open, false);
  assert.equal(n.horizonLibrary.open, false);
  assert.equal(state().current, daily);
});

test('settings reject all excluded, discard drafts, handle write failures and reset to general', t => {
  const { nodes: n, init } = mount(t);
  const prepare = () => n.settingsDialog['prepare-settings']();
  const save = () => n.horizonSettings.onsubmit({ preventDefault() {} });
  init()(true);
  prepare();
  n.horizonJob.value = '教师';
  n.horizonJob.oninput({});
  assert.match(n.horizonMix.textContent, /跨领域 40%/);
  save();
  for (const row of n.horizonFields.children) {
    const weight = row.children[2];
    weight.value = '0';
    weight.onchange();
    assert.equal(row.children.length, 4);
  }
  assert.ok(n.horizonApply.disabled);
  assert.match(n.horizonSettingsStatus.textContent, /至少保留/);
  save();
  prepare();
  assert.equal(n.horizonApply.disabled, false);
  n.horizonDefaults.onclick();
  assert.equal(n.horizonJob.value, '');
  assert.match(n.horizonMix.textContent, /通识 80%/);
  const original = localStorage.setItem;
  localStorage.setItem = () => { throw new Error('quota'); };
  save();
  assert.match(n.horizonSettingsStatus.textContent, /保存失败/);
  prepare();
  assert.equal(n.horizonJob.value, '教师');
  localStorage.setItem = original;
  n.horizonDefaults.onclick();
  save();
  init()(true);
  prepare();
  assert.equal(n.horizonJob.value, '');
  assert.match(n.horizonMix.textContent, /通识 80%/);
  assert.ok(n.horizonFields.children.every(row => row.children[2].value === '-1'));
});

test('upgrade strips old field levels and reason suffixes without replacing today or losing preferences', t => {
  const { nodes: n, init, state } = mount(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 14, 12).getTime() });
  const key = 'horizon.preferences.v1';
  const profile = { job: '软件工程师', tasks: ['界面设计'], career: 30, explore: 15 };
  localStorage.setItem(key, JSON.stringify({
    ...profile, fields: { 计算机科学: { weight: 3, level: 4 }, 人工智能: { weight: 0, level: 0 } },
  }));
  const daily = cards.slice(0, 3).map(card => card.id);
  const batch = {
    day: '2026-12-14', daily, current: daily[2], history: [...daily].reverse(),
    saved: [daily[0]], known: [daily[1]],
    rotation: { career: 30, explore: 15, balance: { general: -25, career: 50, explore: -25 } },
  };
  const reasons = ['随机探索 · 艺术与设计', '通识与偏好 · 数学与统计', '职业相关 · 界面设计 · 心理与认知科学'];
  localStorage.setItem('horizon.reading.v1', JSON.stringify({
    ...batch, reasons: reasons.map((reason, i) => reason + ' · ' + ['专业', '基础', '入门'][i]),
  }));
  init()(true);
  const { fields, ...rest } = JSON.parse(localStorage.getItem(key));
  assert.equal(rest.job, profile.job);
  assert.equal(rest.ai, false);
  assert.equal(rest.tasks, undefined);
  assert.deepEqual(fields.计算机科学, { weight: 3 });
  assert.deepEqual(fields.人工智能, { weight: 0 });
  assert.deepEqual(state().daily, daily);
  assert.deepEqual(state().reasons, reasons);
  assert.equal(state().current, daily[2]);
  n.horizonExpand.onclick();
  assert.equal(n.horizonReason.textContent, '今日推荐 · ' + reasons[2]);
  n.horizonClose.onclick();
  init()(true);
  assert.deepEqual(state().daily, daily);
  assert.deepEqual(state().reasons, reasons);
  assert.equal(state().current, daily[2]);
});

test('preview covers authorization, profile, locked weights, verified articles and actual asks', async t => {
  const { nodes: n, init, state } = mount(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 14, 12).getTime() });
  let send, draft;
  init(false, (question, callback) => { draft = question; send = callback; })(true);
  const original = state().daily;
  const prepare = () => n.settingsDialog['prepare-settings']();
  const save = () => n.horizonSettings.onsubmit({ preventDefault() {} });
  prepare();
  assert.ok(!n.horizonAi.checked);
  assert.equal(n.horizonKnownTab, undefined);
  n.horizonJob.value = '软件工程师';
  n.horizonJob.compositionend();
  n.horizonAi.checked = true;
  n.horizonAi.onchange();
  assert.ok(n.horizonApply.disabled);
  n.horizonModel.value = JSON.stringify(['demo', 'https://example.org', 'demo', 'chatCompletions']);
  n.horizonModel.onchange();
  n.horizonDiscovery.checked = true;
  n.horizonDiscovery.onchange();
  const first = () => n.horizonFields.children[0].children;
  first()[2].value = '1';
  first()[2].onchange();
  assert.ok(!n.horizonApply.disabled);
  save();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(state().daily, original);
  prepare();
  assert.equal(first()[2].value, '1');
  assert.equal(first()[1].textContent, '95');
  first()[1].onclick();
  assert.equal(first()[3].hidden, false);
  assert.ok(n.horizonRunStatus.textContent.includes('4/4'));
  n.horizonExpand.onclick();
  assert.equal(n.horizonAiBadge.hidden, false);
  assert.match(n.horizonExample.textContent, /软件工程师/);
  n.horizonDetailAsk.onclick();
  assert.ok(draft.includes(n.horizonPrompt.textContent));
  assert.deepEqual(state().asked, []);
  send();
  n.horizonRecords.onclick();
  n.horizonAskedTab.onclick();
  assert.equal(n.horizonList.children.length, 1);
  n.horizonVerifiedTab.onclick();
  assert.equal(n.horizonList.children.length, 1);
  n.horizonList.children[0].onclick();
  assert.match(n.horizonSource.title, /^https:\/\/developer.mozilla.org\//);
  n.horizonClose.onclick();
  n.horizonLibraryClose.onclick();
  n.horizonAi.checked = false;
  n.horizonAi.onchange();
  save();
  assert.deepEqual(state().notes, {});
  assert.equal(JSON.parse(localStorage.getItem('horizon.preferences.v1')).ai, false);
});

test('custom ratios require 100%, clearing job restores the general/explore split', t => {
  const { nodes: n, init } = mount(t);
  init()(true);
  n.settingsDialog['prepare-settings']();
  n.horizonJob.value = '教师';
  n.horizonJob.oninput({});
  n.horizonMode.value = 'custom';
  n.horizonMode.onchange();
  const ratio = i => n.horizonRatios.children[i].children[1];
  ratio(0).value = '30';
  ratio(0).oninput();
  assert.equal(n.horizonApply.disabled, true);
  ratio(1).value = '30';
  ratio(1).oninput();
  assert.equal(n.horizonApply.disabled, false);
  n.horizonClearJob.onclick();
  assert.equal(ratio(0).disabled, true);
  assert.equal(ratio(2).value, '80');
});
