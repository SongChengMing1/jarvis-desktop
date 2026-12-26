import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { clearTypesetCache, getTypesetCacheSize, typeset } from '../src/math.ts';
import { renderMarkdown } from '../src/markdown.ts';
import { renderNoteDocument } from '../src/noteMarkdown.ts';
import { buildVaultIndex } from '../src/cloudNotesIndex.ts';

const ROOT = new URL('..', import.meta.url);
const readSrc = rel => readFileSync(new URL(rel, ROOT), 'utf8');

function createMiniDom() {
  const makeNode = (tag = 'div') => {
    const classes = new Set();
    const attrs = new Map();
    return Object.assign(new EventTarget(), {
      tagName: String(tag).toUpperCase(),
      children: [],
      childNodes: [],
      dataset: {},
      style: { setProperty(k, v) { this[k] = v; } },
      hidden: false,
      disabled: false,
      className: '',
      textContent: '',
      innerHTML: '',
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
      classList: {
        add: (...names) => names.forEach(n => classes.add(n)),
        remove: (...names) => names.forEach(n => classes.delete(n)),
        contains: n => classes.has(n),
        toggle(n, on) {
          const next = on === undefined ? !classes.has(n) : Boolean(on);
          if (next) classes.add(n);
          else classes.delete(n);
          return next;
        },
      },
      append(...items) {
        for (const item of items) {
          this.children.push(item);
          this.childNodes.push(item);
        }
      },
      appendChild(item) {
        this.children.push(item);
        this.childNodes.push(item);
        return item;
      },
      replaceChildren(...items) {
        this.children = [...items];
        this.childNodes = [...items];
      },
      removeChild(item) {
        const idx = this.children.indexOf(item);
        if (idx >= 0) this.children.splice(idx, 1);
        const cidx = this.childNodes.indexOf(item);
        if (cidx >= 0) this.childNodes.splice(cidx, 1);
      },
      setAttribute(k, v) { attrs.set(k, String(v)); this[k] = String(v); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : (this[k] ?? null); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      focus() {},
      blur() {},
      reportValidity() { return true; },
      scrollTo({ top }) { this.scrollTop = top; },
      add(item) { this.children.push(item); },
    });
  };
  return {
    makeNode,
    doc: {
      compatMode: 'CSS1Compat',
      documentElement: { dataset: { view: 'main' } },
      createElement: tag => makeNode(tag),
      createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
      createDocumentFragment: () => makeNode('#fragment'),
    },
  };
}

function walkNodes(root, predicate, out = []) {
  if (!root || typeof root !== 'object') return out;
  if (predicate(root)) out.push(root);
  if (Array.isArray(root.children)) {
    for (const c of root.children) walkNodes(c, predicate, out);
  }
  return out;
}

test('UI P0/P1/P2 visual & control unification invariants hold across CSS, HTML, and TS', () => {
  const stylesCss = readSrc('src/styles.css');
  const workbenchCss = readSrc('src/workbench.css');
  const html = readSrc('index.html');
  const chatTs = readSrc('src/chat.ts');
  const trendingTs = readSrc('src/trending.ts');
  const chatSvgTs = readSrc('src/chatSvg.ts');

  // P0-1: Global codeBlock action buttons (no narrow #reply/#chatPanel scoping) + ok-flash exemption
  assert.doesNotMatch(stylesCss, /:is\(#reply,\s*#chatPanel\)\s+\.codeBlock\s+button/);
  assert.doesNotMatch(stylesCss, /:is\(#reply,\s*#chatPanel\)\s+\.answerActions\s+button/);
  assert.match(stylesCss, /\.codeBlock\s*>\s*div\s+button,\s*\.codeBlock\s+\.codeActBtn\s*\{/);
  assert.match(stylesCss, /\.codeBlock\s*>\s*div\s+button\.ok-flash,\s*\.codeBlock\s+\.codeActBtn\.ok-flash\s*\{[\s\S]*?opacity:\s*1\s*!important;/);
  assert.match(stylesCss, /#chatPanel\s+button:disabled:not\(\.ok-flash\)/);
  assert.match(stylesCss, /\.hudDialog\s+button:is\(:disabled,\s*\[aria-busy="true"\]\):not\(\.ok-flash\)/);

  // P0-2, P0-3, P0-4: Range slider, checkbox, details summary, and .cnSelect dark-theme options
  assert.match(stylesCss, /\.cvGenControls\s+input\[type="range"\]\s*\{/);
  assert.match(stylesCss, /\.cvGenCheck\s+input\[type="checkbox"\]\s*\{/);
  assert.match(stylesCss, /\.cvMoreDetails\s*>\s*summary::-webkit-details-marker\s*\{\s*display:\s*none;\s*\}/);
  assert.match(stylesCss, /\.cnSelect\s*\{[\s\S]*?cursor:\s*pointer;/);
  assert.match(stylesCss, /\.cnSelect\s+option\s*\{[\s\S]*?background:\s*var\(--ov-top\);/);

  // P1-2: Unsaved banner & SVG modal reuse .h-btn / .icon-btn
  assert.match(html, /id="settingsKeepEditing"[^>]*class="h-btn sm"/);
  assert.match(html, /id="settingsDiscardChanges"[^>]*class="h-btn sm warn"/);
  assert.match(chatSvgTs, /background\.className\s*=\s*'h-btn sm'/);
  assert.match(chatSvgTs, /close\.className\s*=\s*'icon-btn bordered'/);
  assert.match(chatSvgTs, /toggle\.className\s*=\s*'codeActBtn'/);
  assert.match(chatSvgTs, /zoom\.className\s*=\s*'codeActBtn'/);

  // P1-3, P1-4, P1-5: Custom select chevron across 4 themes, search cancel button, focus-within tab close, zero :has() / backdrop-filter
  assert.equal((stylesCss.match(/--ov-select-chevron:/g) || []).length, 4);
  assert.match(stylesCss, /input\[type="search"\]::-webkit-search-cancel-button/);
  assert.match(stylesCss, /\.cnTab:focus-within\s+\.cnTabClose/);
  assert.doesNotMatch(stylesCss, /:has\(/);
  assert.doesNotMatch(stylesCss.replace(/\/\*[\s\S]*?\*\//g, ''), /backdrop-filter\s*:/i);
  assert.doesNotMatch(workbenchCss.replace(/\/\*[\s\S]*?\*\//g, ''), /backdrop-filter\s*:/i);

  // P2-1, P2-2, Perf P2-3: No obsolete gear copy, trending repo button has type="button", no universal #wbStage * scrollbar rule
  assert.doesNotMatch(chatTs, /请点击齿轮设置/);
  assert.match(trendingTs, /button\.type\s*=\s*'button';\s*\n\s*button\.className\s*=\s*'repo'/);
  assert.doesNotMatch(workbenchCss, /#wbStage\s*\*/);
  assert.doesNotMatch(workbenchCss, /#dockRoot\s*\*/);
});

test('markdown & noteMarkdown attach codeActBtn class and render themed task checkboxes', t => {
  const { doc } = createMiniDom();
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });

  const md = renderMarkdown('- [x] 已完成\n- [ ] 待办\n\n```ts\nconst ok = true;\n```', true);
  const mdCopyBtns = walkNodes(md, el => el.tagName === 'BUTTON' && el.textContent === '复制代码');
  assert.equal(mdCopyBtns.length, 1);
  assert.equal(mdCopyBtns[0].className, 'codeActBtn');

  const mdChecks = walkNodes(md, el => String(el.className || '').includes('mdCheck'));
  assert.equal(mdChecks.length, 2);
  assert.equal(mdChecks[0].className, 'mdCheck checked');
  assert.equal(mdChecks[1].className, 'mdCheck');

  const emptyIndex = buildVaultIndex([], {});
  const note = renderNoteDocument('```python\nprint("hello")\n```', emptyIndex);
  const noteCopyBtns = walkNodes(note, el => el.tagName === 'BUTTON' && el.textContent === '复制代码');
  assert.equal(noteCopyBtns.length, 1);
  assert.equal(noteCopyBtns[0].className, 'codeActBtn');
});

test('Perf P0-1 & P2-1: built dist chunks isolate cloud/markdown/katex/hljs and prune legacy fonts', () => {
  const distDir = new URL('../dist', import.meta.url);
  const htmlPath = new URL('../dist/index.html', import.meta.url);
  if (!existsSync(htmlPath)) {
    // Allow running unit tests cleanly even if dist has not been built yet,
    // while enforcing strict invariants whenever dist exists.
    return;
  }
  const distHtml = readFileSync(htmlPath, 'utf8');
  assert.doesNotMatch(distHtml, /modulepreload[^>]+(cloud|markdown|katex|hljs|note-markdown|news|trending|previewSimulator)-/);
  assert.doesNotMatch(distHtml, /stylesheet[^>]+katex-/);

  const assetsPath = join(distDir.pathname, 'assets');
  const assets = readdirSync(assetsPath);

  // Zero redundant .ttf / .woff fonts; woff2 fonts preserved and all katex CSS refs exist.
  assert.equal(assets.filter(f => f.endsWith('.ttf')).length, 0);
  assert.equal(assets.filter(f => f.endsWith('.woff')).length, 0);
  assert.ok(assets.filter(f => f.endsWith('.woff2')).length >= 19);

  const katexCssFile = assets.find(f => /^katex-.*\.css$/.test(f));
  assert.ok(katexCssFile, 'expected katex CSS asset');
  const katexCss = readFileSync(join(assetsPath, katexCssFile), 'utf8');
  for (const m of katexCss.matchAll(/url\(([^)]+)\)/g)) {
    const ref = m[1].replace(/^["']|["']$/g, '');
    if (ref.startsWith('data:')) continue;
    assert.ok(existsSync(join(distDir.pathname, ref.replace(/^\//, ''))), `missing font asset ${ref}`);
  }

  const staticImportsOf = prefix => {
    const file = assets.find(f => f.startsWith(`${prefix}-`) && f.endsWith('.js'));
    assert.ok(file, `expected ${prefix} chunk`);
    const code = readFileSync(join(assetsPath, file), 'utf8');
    return [...code.matchAll(/from\s*["'](\.\/[^"']+)["']/g)].map(m => m[1]);
  };

  assert.ok(staticImportsOf('shared-core').every(imp => !/(cloud|markdown|katex|hljs|note-markdown|news|trending|updater|previewSimulator)-/.test(imp)));
  for (const imp of staticImportsOf('index')) {
    assert.doesNotMatch(imp, /(cloud|markdown|katex|hljs|note-markdown|news|trending|previewSimulator)-/);
  }
  for (const imp of staticImportsOf('chat')) {
    assert.doesNotMatch(imp, /(cloud|markdown|katex|hljs|note-markdown)-/);
  }
  for (const imp of staticImportsOf('cloud')) {
    assert.doesNotMatch(imp, /(markdown|katex|hljs|note-markdown)-/);
  }
});

test('Perf P0-2: KaTeX typeset caches results with bounded LRU capacity', () => {
  clearTypesetCache();
  assert.equal(getTypesetCacheSize(), 0);

  const first = typeset('E = mc^2', false);
  assert.ok(first && first.includes('katex'));
  assert.equal(getTypesetCacheSize(), 1);

  const second = typeset('E = mc^2', false);
  assert.equal(second, first);
  assert.equal(getTypesetCacheSize(), 1);

  for (let i = 0; i < 240; i++) {
    typeset(`x_{${i}} + ${i}`, false);
  }
  assert.ok(getTypesetCacheSize() <= 200, `expected bounded cache <= 200, got ${getTypesetCacheSize()}`);
});

test('Perf P0-2: chat setHistoryOpen(true) is idempotent on tab switch and skips hidden #replyTxt in main view', async t => {
  const html = readSrc('index.html');
  const { makeNode } = createMiniDom();
  const n = Object.fromEntries([...html.matchAll(/id="(\w+)"/g)].map(([, id]) => [id, makeNode()]));
  let logReplaceCount = 0;
  const origReplace = n.chatLog.replaceChildren.bind(n.chatLog);
  n.chatLog.replaceChildren = (...items) => {
    logReplaceCount++;
    return origReplace(...items);
  };
  let replyReplaceCount = 0;
  const origReplyReplace = n.replyTxt.replaceChildren.bind(n.replyTxt);
  n.replyTxt.replaceChildren = (...items) => {
    replyReplaceCount++;
    return origReplyReplace(...items);
  };

  const models = [{ id: 'm1', name: 'DeepSeek', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', protocol: 'chatCompletions' }];
  const storage = new Map();
  const bridge = {
    transformCallback: () => 1,
    unregisterCallback: () => {},
    async invoke(command) {
      if (command === 'ai_settings') return models;
      if (command === 'stream_chat') return '公式 $a^2 + b^2 = c^2$ 完成。';
      return [];
    },
  };
  const mocks = {
    document: {
      compatMode: 'CSS1Compat',
      documentElement: { dataset: { view: 'main' } },
      getElementById: id => n[id],
      createElement: tag => makeNode(tag),
      querySelector: s => n[s.slice(1)],
      querySelectorAll: () => [],
    },
    window: {
      __TAURI_INTERNALS__: bridge,
      setTimeout: fn => { fn(); return 1; },
      clearTimeout() {},
    },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    addEventListener() {},
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
  };
  for (const [k, v] of Object.entries(mocks)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    t.after(() => {
      if (old) Object.defineProperty(globalThis, k, old);
      else delete globalThis[k];
    });
    Object.defineProperty(globalThis, k, { configurable: true, value: v });
  }

  const { setupChat } = await import(`../src/chat.ts?idem=${Date.now()}`);
  const chat = setupChat(true, () => {}, () => {}, { standaloneHistory: true, standaloneSettings: true });
  await tick();

  n.cmdIn.value = '测试幂等与跳过隐藏渲染';
  n.sendChat.onclick();
  await tick();
  await tick();

  // Hidden #replyTxt must not be rendered to while in main workbench (panelOpen === true).
  assert.equal(replyReplaceCount, 0);
  assert.equal(n.replyTxt.textContent, '');

  // Switching back to Chat tab multiple times without changes must NOT re-render #chatLog.
  const beforeSwitch = logReplaceCount;
  chat.setHistoryOpen(true);
  chat.setHistoryOpen(true);
  assert.equal(logReplaceCount, beforeSwitch);
});

test('Perf P0-3: news & trending pause 60s polling when document.hidden becomes true and skip hidden legacy lists', async t => {
  const html = readSrc('index.html');
  const { makeNode } = createMiniDom();
  const n = Object.fromEntries([...html.matchAll(/id="(\w+)"/g)].map(([, id]) => [id, makeNode()]));
  n.newsList.hidden = true;
  n.repos.hidden = true;
  n.newsDialog.hidden = false;
  n.trendDialog.hidden = false;

  let hiddenFlag = false;
  const docListeners = new Map();
  const intervals = new Map();
  let nextInterval = 1;
  const storage = new Map();

  const mocks = {
    document: {
      get hidden() { return hiddenFlag; },
      getElementById: id => n[id],
      createElement: tag => makeNode(tag),
      createDocumentFragment: () => makeNode('#fragment'),
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        const list = docListeners.get(type) ?? [];
        list.push(fn);
        docListeners.set(type, list);
      },
    },
    window: {
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: () => Promise.resolve([]),
      },
      setInterval(fn, ms) {
        const id = nextInterval++;
        intervals.set(id, { fn, ms });
        return id;
      },
      clearInterval(id) { intervals.delete(id); },
      setTimeout: () => 1,
      clearTimeout() {},
      addEventListener() {},
    },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
  };
  for (const [k, v] of Object.entries(mocks)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    t.after(() => {
      if (old) Object.defineProperty(globalThis, k, old);
      else delete globalThis[k];
    });
    Object.defineProperty(globalThis, k, { configurable: true, value: v });
  }

  const { setupNews } = await import(`../src/news.ts?vis=${Date.now()}`);
  const { setupTrending } = await import(`../src/trending.ts?vis=${Date.now()}`);

  const news = setupNews(true, () => [], () => {}, { standalone: true });
  const trending = setupTrending(true, () => [], () => {}, undefined, { standalone: true });

  news(true);
  trending.sync(true);
  await tick();
  assert.equal(intervals.size, 2, 'both active modules register 60s interval when visible');
  assert.equal(n.newsList.children.length, 0, 'hidden legacy #newsList is not rendered');
  assert.equal(n.repos.children.length, 0, 'hidden legacy #repos is not rendered');

  // Firing visibilitychange while already visible & active must NOT double-start polling (Tech P2-1).
  let intervalCreateCount = 0;
  const origSetInterval = mocks.window.setInterval;
  mocks.window.setInterval = (fn, ms) => {
    intervalCreateCount++;
    return origSetInterval(fn, ms);
  };
  for (const fn of docListeners.get('visibilitychange') ?? []) fn();
  assert.equal(intervalCreateCount, 0, 'visible-to-visible visibilitychange must be idempotent');

  // Hide to tray -> both intervals pause immediately (0 active timers).
  hiddenFlag = true;
  for (const fn of docListeners.get('visibilitychange') ?? []) fn();
  assert.equal(intervals.size, 0, 'all polling intervals must clear while document is hidden');

  // Restore visibility -> active intervals resume cleanly.
  hiddenFlag = false;
  for (const fn of docListeners.get('visibilitychange') ?? []) fn();
  assert.equal(intervals.size, 2);

  news.dispose();
  trending.dispose();
  assert.equal(intervals.size, 0);
});

test('Perf P1-1: noteMarkdown appendInline uses O(L) scanning without per-char slice(i) and handles long documents rapidly', t => {
  const noteMdSrc = readSrc('src/noteMarkdown.ts');
  assert.doesNotMatch(noteMdSrc, /const\s+rest\s*=\s*text\.slice\(i\)/);

  const { doc } = createMiniDom();
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });

  const idx = buildVaultIndex(
    [{ id: 'n1', remoteId: null, name: '架构笔记.md', parentId: null, isFolder: false, syncState: 'synced', remoteModifiedTime: null, localUpdatedAt: 1, size: 10 }],
    { n1: '# 架构笔记' },
  );
  const para = '这是一段很长的中文正文，包含 **加粗**、*斜体*、~~删除~~、`inlineCode`、[[架构笔记|别名]]、[外链](https://example.org) 与 #性能测试 标签。'.repeat(260);
  const start = performance.now();
  const dom = renderNoteDocument(`# 性能基准\n\n${para}\n`, idx);
  const elapsedMs = performance.now() - start;

  assert.ok(dom.children.length >= 2);
  assert.ok(elapsedMs < 500, `expected linear inline rendering < 500ms, took ${elapsedMs.toFixed(1)}ms`);
  const wikilinks = walkNodes(dom, el => String(el.className || '').includes('cnWikilink'));
  const extLinks = walkNodes(dom, el => el.className === 'cnExtLink');
  const tags = walkNodes(dom, el => el.className === 'cnInlineTag');
  assert.equal(wikilinks.length, 260);
  assert.equal(extLinks.length, 260);
  assert.equal(tags.length, 260);
});

test('Perf P0-4 & P1-2/3: cloudVault scopes ensureLoaded, cloudNotes builds O(N) tree, and main.ts deduplicates workbench-state', () => {
  const vaultTs = readSrc('src/cloudVault.ts');
  assert.match(vaultTs, /refreshStatus\('status-only'\)/);
  assert.match(vaultTs, /SECTION_REFRESH_COOLDOWN_MS/);

  const notesTs = readSrc('src/cloudNotes.ts');
  assert.match(notesTs, /childrenByParent/);
  assert.match(notesTs, /patchRailSyncDot/);
  assert.match(notesTs, /HYDRATE_CONCURRENCY/);

  const mainTs = readSrc('src/main.ts');
  assert.match(mainTs, /isSameWorkbenchState/);
  assert.match(mainTs, /import\('\.\/news'\)/);
  assert.match(mainTs, /import\('\.\/trending'\)/);
  assert.match(mainTs, /import\('\.\/previewSimulator'\)/);
  assert.match(mainTs, /visibilitychange/);
});

test('Phase 4A UI P1-1..P1-7 & P2 visual/a11y regressions are resolved', () => {
  const stylesCss = readSrc('src/styles.css');
  const workbenchCss = readSrc('src/workbench.css');
  const html = readSrc('index.html');
  const mainTs = readSrc('src/main.ts');
  const secretsTs = readSrc('src/cloudSecrets.ts');
  const notesTs = readSrc('src/cloudNotes.ts');
  const noteMdTs = readSrc('src/noteMarkdown.ts');

  // UI P1-1: 4 missing scrollable containers added to themed scrollbar selector list
  for (const sel of ['#cmdIn', '.cnAiCompose textarea', '.cloudTextarea', '.markdown .mathDisplay', '.markdown .mathInline']) {
    assert.ok(workbenchCss.includes(sel), `expected ${sel} in workbench.css scrollbar rules`);
  }

  // UI P1-2: .cvMoreBody wraps details content instead of display:flex directly on <details>
  assert.match(stylesCss, /\.cvMoreBody\s*\{[^}]*display:\s*flex;[^}]*gap:\s*8px;/);
  assert.doesNotMatch(stylesCss, /\.cvMoreDetails\s*\{[^}]*display:\s*flex/);
  assert.match(secretsTs, /moreBody\.className\s*=\s*'cvMoreBody'/);

  // UI P1-3: .cnTaskItem checkbox uses --ov-accent-btn and em-relative vertical alignment
  assert.match(stylesCss, /\.cnMd\s+\.cnTaskItem\s+input\[type="checkbox"\]\s*\{[^}]*accent-color:\s*var\(--ov-accent-btn\)/);
  assert.match(stylesCss, /\.cnMd\s+\.cnTaskItem\s+input\[type="checkbox"\]\s*\{[^}]*margin-top:\s*\.34em/);

  // UI P1-4: .wb-subbar wraps cleanly and #trendDialog select is scoped to select.hud-select
  assert.match(workbenchCss, /\.wb-subbar\s*\{[^}]*flex-wrap:\s*wrap;/);
  assert.match(stylesCss, /#trendDialog\s+select\.hud-select\s*\{/);
  assert.doesNotMatch(stylesCss, /#trendDialog\s+select\s*\{/);

  // UI P1-5 & Tech P1-3: chatLog & cnMd drop content-visibility:auto to preserve exact scroll & outline jump
  assert.doesNotMatch(stylesCss, /#chatLog\s*>\s*article\s*\{[^}]*content-visibility:\s*auto/);
  assert.doesNotMatch(stylesCss, /\.cnMd\s*>\s*p[\s\S]*?content-visibility:\s*auto/);

  // UI P1-6: AI compose textarea has explicit aria-label
  assert.match(notesTs, /input\.setAttribute\('aria-label',\s*entry\s*\?\s*'AI 写作或修改指令'\s*:\s*'新笔记起草主题'\)/);

  // UI P1-7: Quick Chat Escape capture handler yields to open modal <dialog open>
  assert.match(mainTs, /if\s*\(document\.querySelector\('dialog\[open\]'\)\)\s*return;/);

  // UI P2-2, P2-3, P2-4, P2-5 & Tech P2-4
  assert.match(stylesCss, /::-moz-range-thumb/);
  assert.match(html, /id="cloudAdvancedCreds"[\s\S]*?class="cvChevron"/);
  assert.match(stylesCss, /\.icon-btn\.ok-flash\s*\{[^}]*opacity:\s*1\s*!important;/);
  assert.match(stylesCss, /\.cnResizer:hover::after,\s*\.cnResizer\.active::after\s*\{[^}]*transform:\s*scaleX\(2\)/);
  assert.match(noteMdTs, /const nl = end > i \+ 2 \? text\.indexOf\('\\n', i \+ 2\) : -1;/);
});

test('Phase 4A Tech P1-4: mid-stream handoff from Quick Chat to Main Workbench renders final reply in #chatLog', async t => {
  const html = readSrc('index.html');
  const { makeNode } = createMiniDom();
  const n = Object.fromEntries([...html.matchAll(/id="(\w+)"/g)].map(([, id]) => [id, makeNode()]));
  const models = [{ id: 'm1', name: 'DeepSeek', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', protocol: 'chatCompletions' }];
  const storage = new Map();
  let resolveStream;
  let onTextCb;
  const bridge = {
    transformCallback: fn => { onTextCb = fn; return 1; },
    unregisterCallback: () => {},
    async invoke(command, args) {
      if (command === 'ai_settings') return models;
      if (command === 'stream_chat') {
        return new Promise(resolve => {
          resolveStream = resolve;
          args.onText.onmessage('流式前半段…');
        });
      }
      return [];
    },
  };
  const mocks = {
    document: {
      compatMode: 'CSS1Compat',
      documentElement: { dataset: { view: 'preview' } },
      getElementById: id => n[id],
      createElement: tag => makeNode(tag),
      querySelector: s => n[s.slice(1)],
      querySelectorAll: () => [],
    },
    window: {
      __TAURI_INTERNALS__: bridge,
      setTimeout: fn => { fn(); return 1; },
      clearTimeout() {},
    },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    addEventListener() {},
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
  };
  for (const [k, v] of Object.entries(mocks)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    t.after(() => {
      if (old) Object.defineProperty(globalThis, k, old);
      else delete globalThis[k];
    });
    Object.defineProperty(globalThis, k, { configurable: true, value: v });
  }

  const { setupChat } = await import(`../src/chat.ts?handoff=${Date.now()}`);
  // Start in Quick Chat mode (panelOpen === false).
  const chat = setupChat(true, () => {}, () => {}, { standaloneHistory: false, standaloneSettings: true });
  await tick();

  n.cmdIn.value = '中途转入主工作台的问题';
  n.sendChat.onclick();
  await tick();

  // Hand off mid-stream into Main Workbench before stream completes.
  chat.setHistoryOpen(true);
  resolveStream('完整流式最终回答');
  await tick();
  await tick();

  const userArticles = walkNodes(n.chatLog, el => el.className === 'user');
  assert.equal(userArticles.length, 1);
  const allText = JSON.stringify(n.chatLog.children);
  assert.ok(allText.includes('完整流式最终回答'), 'final reply must render into #chatLog after mid-stream handoff');
  void onTextCb;
});

test('Phase 4A Tech P1-1 & P1-5: Cloud Notes sync dot patches immediately and >24-note vault hydrates completely on demand', async t => {
  const { makeNode } = createMiniDom();
  const makeRichNode = (tag = 'div') => {
    const el = makeNode(tag);
    el.value = '';
    el.selectionStart = 0;
    el.selectionEnd = 0;
    el.listeners = new Map();
    el.addEventListener = (type, fn) => {
      const list = el.listeners.get(type) ?? [];
      list.push(fn);
      el.listeners.set(type, list);
    };
    el.removeEventListener = (type, fn) => {
      const list = el.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    };
    el.dispatch = (type, ev = {}) => {
      const event = { target: el, preventDefault() {}, stopPropagation() {}, ...ev };
      for (const fn of [...(el.listeners.get(type) ?? [])]) fn(event);
    };
    el.remove = () => {
      if (el.parentElement) el.parentElement.removeChild(el);
    };
    const origAppend = el.append.bind(el);
    el.append = (...items) => {
      for (const item of items) {
        if (item && typeof item === 'object') {
          if (item.tagName === '#FRAGMENT') {
            for (const sub of [...item.children]) {
              if (sub && typeof sub === 'object') sub.parentElement = el;
              origAppend(sub);
            }
            continue;
          }
          item.parentElement = el;
        }
        origAppend(item);
      }
    };
    el.querySelector = sel => el.querySelectorAll(sel)[0] ?? null;
    el.querySelectorAll = sel => {
      const out = [];
      const matches = node => {
        if (!node || typeof node !== 'object') return false;
        const cls = String(node.className || '').split(/\s+/);
        if (sel === '.cnTreeRow[data-node-id]') return cls.includes('cnTreeRow') && Boolean(node.dataset?.nodeId);
        if (sel === '.cnTreeMain') return cls.includes('cnTreeMain');
        if (sel === '.cnDot') return cls.includes('cnDot');
        if (sel === '.cnHit') return cls.includes('cnHit');
        if (sel === '.cnSyncIco') return cls.includes('cnSyncIco');
        if (sel === '.cnBadgeNum') return cls.includes('cnBadgeNum');
        if (sel === 'button[data-rail="search"]') return node.tagName === 'BUTTON' && node.dataset?.rail === 'search';
        if (sel === 'textarea.cnTextarea') return node.tagName === 'TEXTAREA' && cls.includes('cnTextarea');
        return false;
      };
      const visit = node => {
        for (const c of node.children ?? []) {
          if (matches(c)) out.push(c);
          visit(c);
        }
      };
      visit(el);
      return out;
    };
    Object.defineProperty(el, 'innerHTML', {
      get() { return el._html || ''; },
      set(v) {
        const htmlStr = String(v);
        el._html = htmlStr;
        el.children = [];
        el.childNodes = [];
        for (const m of htmlStr.matchAll(/<span\s+class="([^"]+)"([^>]*)>/g)) {
          const child = makeRichNode('span');
          child.className = m[1];
          child.hidden = /\bhidden\b/.test(m[2]);
          el.append(child);
        }
      },
    });
    return el;
  };

  const totalNotes = 30;
  const mockNodes = Array.from({ length: totalNotes }, (_, idx) => ({
    id: `n-${idx + 1}`,
    remoteId: `r-${idx + 1}`,
    name: `笔记-${String(idx + 1).padStart(2, '0')}.md`,
    parentId: null,
    isFolder: false,
    syncState: 'synced',
    remoteModifiedTime: '2026-12-25T00:00:00Z',
    localUpdatedAt: 1000,
    size: 40,
  }));
  const readCalls = [];
  const storage = new Map();
  const scheduled = [];
  let nextTimer = 1;

  const mocks = {
    document: {
      compatMode: 'CSS1Compat',
      documentElement: { dataset: { view: 'main' } },
      createElement: tag => makeRichNode(tag),
      createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
      createDocumentFragment: () => makeRichNode('#fragment'),
      addEventListener() {},
      removeEventListener() {},
    },
    window: {
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        unregisterCallback: () => {},
        async invoke(cmd, args) {
          if (cmd === 'cloud_notes_list') {
            return { nodes: mockNodes.map(x => ({ ...x })), offline: false, notice: null };
          }
          if (cmd === 'cloud_notes_read') {
            readCalls.push(args.noteId);
            const node = mockNodes.find(x => x.id === args.noteId);
            const content = args.noteId === 'n-29' ? '# 第29篇\n包含唯一关键词 OMEGA_29_TOKEN' : `# ${args.noteId}\n普通内容`;
            return { node: { ...node }, content, remoteConflictContent: null };
          }
          if (cmd === 'cloud_notes_save_local') {
            const node = mockNodes.find(x => x.id === args.noteId);
            node.syncState = 'dirty';
            return { ...node };
          }
          return null;
        },
      },
      setTimeout(fn, ms) {
        const id = nextTimer++;
        scheduled.push({ id, fn, ms, cleared: false });
        return id;
      },
      clearTimeout(id) {
        const entry = scheduled.find(x => x.id === id);
        if (entry) entry.cleared = true;
      },
      addEventListener() {},
      removeEventListener() {},
    },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
  };
  for (const [k, v] of Object.entries(mocks)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    t.after(() => {
      if (old) Object.defineProperty(globalThis, k, old);
      else delete globalThis[k];
    });
    Object.defineProperty(globalThis, k, { configurable: true, value: v });
  }

  const { initCloudNotes } = await import(`../src/cloudNotes.ts?p4a=${Date.now()}`);
  const container = makeRichNode('div');
  const ctrl = initCloudNotes({
    container,
    nativeWindows: true,
    isConnected: () => true,
  });
  ctrl.refresh();
  await tick();
  await tick();

  // Initial tree load must only read the active note (not all 30 notes!).
  assert.equal(readCalls.length, 1);

  // Tech P1-1: editing the synced active note must immediately add .cnDot on its tree row
  // and keep it after 600ms autosave.
  const firstRow = container.querySelectorAll('.cnTreeRow[data-node-id]').find(r => r.dataset.nodeId === 'n-1');
  assert.ok(firstRow);
  assert.equal(firstRow.querySelector('.cnDot'), null);

  const textarea = container.querySelector('textarea.cnTextarea');
  textarea.value = '# 修改后的正文';
  textarea.dispatch('input');
  assert.ok(firstRow.querySelector('.cnDot'), 'dirty dot must appear immediately on edit');

  // Flush 600ms autosave timer and confirm .cnDot persists.
  for (const tmr of scheduled.filter(x => !x.cleared && x.ms === 600)) {
    tmr.cleared = true;
    tmr.fn();
  }
  await tick();
  await tick();
  assert.ok(firstRow.querySelector('.cnDot'), 'dirty dot must persist after saveLocalDraft');

  // Tech P1-5: switching to Search rail progressively hydrates ALL 30 notes (not truncated at 24).
  const searchTabBtn = container.querySelector('button[data-rail="search"]');
  assert.ok(searchTabBtn);
  searchTabBtn.dispatch('click');
  await tick();
  await tick();

  // First batch hydrated 24 unread notes (total 25 with n-1) and queued the next 60ms batch.
  assert.equal(readCalls.length, 25);
  for (const tmr of scheduled.filter(x => !x.cleared && x.ms === 60)) {
    tmr.cleared = true;
    tmr.fn();
  }
  await tick();
  await tick();

  assert.equal(readCalls.length, 30, 'all 30 notes must be hydrated across progressive batches');
  assert.ok(readCalls.includes('n-29'), 'note #29 beyond batch 24 must not be silently omitted');
  ctrl.dispose();
});

test('Phase 4A Tech P2-1 & P2-3: visibilitychange polling is idempotent and updateStreamMarkdown recovers from plain fallback', async t => {
  const { doc } = createMiniDom();
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });

  const { createStreamMarkdown, updateStreamMarkdown } = await import(`../src/markdown.ts?p23=${Date.now()}`);
  const st = createStreamMarkdown();
  updateStreamMarkdown(st, 'a'.repeat(97000));
  assert.equal(st.root.classList.contains('plain'), true);
  updateStreamMarkdown(st, '**恢复正常**');
  assert.equal(st.root.classList.contains('plain'), false);
  assert.equal(st.root.children.length, 1);
});
