import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

function node(tag = 'div') {
  const classes = new Set();
  const attrs = new Map();
  const el = Object.assign(new EventTarget(), {
    tagName: String(tag).toUpperCase(),
    children: [],
    dataset: {},
    style: {
      setProperty(k, v) { this[k] = v; },
    },
    value: '',
    open: false,
    hidden: false,
    scrollHeight: 0,
    clientHeight: 0,
    scrollTop: 0,
    focused: false,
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
    appendChild(item) { this.children.push(item); return item; },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    before(item) { this.previous = item; },
    showModal() { this.open = true; },
    close() { this.open = false; this.onclose?.(); },
    setAttribute(name, value) { attrs.set(name, String(value)); this[name] = String(value); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : (this[name] ?? null); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest(selector) {
      if (selector === 'a.md-link' && this.tagName === 'A' && String(this.className || '').includes('md-link')) return this;
      return null;
    },
    cloneNode() { return Object.assign(node(this.tagName), { textContent: this.textContent, className: this.className }); },
    scrollTo({ top }) { this.scrollTop = top; },
    reportValidity() { return true; },
    focus() { this.focused = true; },
    blur() { this.focused = false; },
  });
  return el;
}

function collectNodes(root, predicate, out = []) {
  if (!root || typeof root !== 'object') return out;
  if (predicate(root)) out.push(root);
  if (Array.isArray(root.children)) {
    for (const child of root.children) collectNodes(child, predicate, out);
  }
  return out;
}

async function mount(t, native = true, models = [], hostOptions = {}, beforeReady = null, extra = {}) {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const n = Object.fromEntries([...html.matchAll(/id="(\w+)"/g)].map(([, id]) => [id, node()]));
  if (extra.textareaComposer) {
    n.cmdIn.tagName = 'TEXTAREA';
    n.cmdIn.rows = 1;
  }
  const requests = [];
  const broadcasts = [];
  const openedUrls = [];
  const clearedIds = [];
  const copiedTexts = [];
  const windowListeners = new Map();
  let clipboardShouldFail = false;

  const bridge = {
    transformCallback: (fn) => {
      bridge._callbacks ??= new Map();
      const id = bridge._callbacks.size + 1;
      bridge._callbacks.set(id, fn);
      return id;
    },
    unregisterCallback: () => {},
    async invoke(command, args) {
      if (command === 'ai_settings') return models;
      if (command === 'save_ai_settings') return [args.settings, ...models.filter(m => m.id !== args.settings.id)];
      if (command === 'clear_ai_settings') {
        clearedIds.push(args.id);
        return models.filter(m => m.id !== args.id);
      }
      if (command === 'stop_chat') return;
      if (command === 'plugin:opener|open_url') {
        openedUrls.push(args.url);
        return;
      }
      if (command === 'broadcast_event') {
        broadcasts.push(args);
        return;
      }
      assert.equal(command, 'stream_chat');
      requests.push(args);
      return bridge.reply(args);
    },
    reply: () => '回答内容',
  };
  const storage = new Map();
  const openedPreviewUrls = [];
  const timeouts = [];
  const mocks = {
    document: {
      compatMode: 'CSS1Compat',
      documentElement: { dataset: { view: extra.view || '' } },
      getElementById: id => n[id],
      createElement: tag => node(tag),
      querySelector: selector => n[selector.slice(1)],
      querySelectorAll: () => [],
    },
    window: {
      __TAURI_INTERNALS__: bridge,
      setTimeout(fn, ms) {
        const id = timeouts.length + 1;
        timeouts.push({ id, fn, ms, cleared: false });
        return id;
      },
      clearTimeout(id) {
        const entry = timeouts.find(x => x.id === id);
        if (entry) entry.cleared = true;
      },
      open(url) { openedPreviewUrls.push(url); },
    },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    navigator: {
      clipboard: {
        writeText: text => {
          if (clipboardShouldFail) return Promise.reject(new Error('denied'));
          copiedTexts.push(text);
          return Promise.resolve();
        },
      },
    },
    addEventListener(type, fn) {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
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
  const { setupChat } = await import(`../src/chat.ts?t=${Date.now()}-${Math.random()}`);
  const chat = setupChat(native, () => {}, () => {}, hostOptions);
  if (typeof beforeReady === 'function') beforeReady(chat, n);
  await tick();
  return {
    n,
    chat,
    requests,
    broadcasts,
    bridge,
    openedUrls,
    openedPreviewUrls,
    clearedIds,
    copiedTexts,
    timeouts,
    setClipboardFail(v) { clipboardShouldFail = v; },
    dispatchWindowKey(event) {
      const ev = Object.assign({
        key: '', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
        isComposing: false, repeat: false, target: null, prevented: false,
        preventDefault() { this.prevented = true; },
      }, event);
      for (const fn of windowListeners.get('keydown') ?? []) fn(ev);
      return ev;
    },
  };
}

test('bottom chat dock sends messages in Mode A, notifies dock layout resize, and syncs cross-window', async t => {
  const models = [{ id: 'm1', name: 'DeepSeek', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }];
  let layoutChanges = 0;
  let historyOpened = 0;
  const { n, requests, broadcasts } = await mount(t, true, models, {
    onDockLayoutChange: () => { layoutChanges++; },
    onOpenHistory: () => { historyOpened++; },
  });

  n.cmdIn.value = '你好，介绍一下桌面叠加模式';
  n.sendChat.onclick();
  await tick();

  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].messages, [{ role: 'user', content: '你好，介绍一下桌面叠加模式' }]);
  assert.equal(n.reply.classList.contains('show'), true);
  assert.ok(layoutChanges > 0);
  assert.ok(broadcasts.some(b => b.event === 'jarvis:chat-updated'));

  // Clicking open-full from reply bubble collapses bubble and opens standalone history window.
  n.replyOpenFull.onclick();
  assert.equal(n.reply.classList.contains('show'), false);
  assert.equal(historyOpened, 1);
});

test('custom chat history popover switches, filters (>=3, question & answer), and uses two-step delete', async t => {
  const models = [{ id: 'm1', name: 'JARVIS', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }];
  const { n, chat, broadcasts, bridge } = await mount(t, true, models, { standaloneHistory: true });

  bridge.reply = () => '第一段回答包含 Rust 关键字';
  n.cmdIn.value = '第一段历史对话';
  n.sendChat.onclick();
  await tick();

  bridge.reply = () => '第二段回答内容';
  n.newChat.onclick();
  n.cmdIn.value = '第二段历史对话';
  n.sendChat.onclick();
  await tick();

  assert.equal(n.chatHistoryTitle.textContent, '第二段历史对话');
  assert.match(n.chatHistoryMeta.textContent, /1 轮/);
  assert.equal(n.chatHistoryPop.hidden, true);
  assert.equal(n.chatHistorySearchWrap.hidden, true);

  // Add a third conversation so history search appears (>= 3 threshold).
  bridge.reply = () => '第三段回答内容';
  n.newChat.onclick();
  n.cmdIn.value = '第三段历史对话';
  n.sendChat.onclick();
  await tick();

  // Clicking newChat creates a fresh draft and self-broadcast echo does not revert it.
  n.newChat.onclick();
  assert.equal(n.chatHistoryTitle.textContent, '新对话');
  const lastBroadcast = broadcasts[broadcasts.length - 1];
  await chat.reloadHistory(lastBroadcast?.payload?.activeId, lastBroadcast?.payload?.sender);
  assert.equal(n.chatHistoryTitle.textContent, '新对话');

  // Open history popover: search bar is visible at 3 chats, and searches both questions and answers.
  n.chatHistoryTrigger.onclick({ stopPropagation() {} });
  assert.equal(n.chatHistoryPop.hidden, false);
  assert.equal(n.chatHistorySearchWrap.hidden, false);
  assert.equal(n.chatHistoryTrigger['aria-expanded'], 'true');

  n.chatHistorySearch.value = 'rust 关键字';
  n.chatHistorySearch.oninput();
  assert.equal(n.chatHistoryList.children.length, 1);

  // Switch to the first conversation via the popover item.
  n.chatHistoryList.children[0].children[0].onclick();
  assert.equal(n.chatHistoryPop.hidden, true);
  assert.equal(n.chatHistoryTitle.textContent, '第一段历史对话');

  // Reopen, filter for second chat, verify two-step inline confirm on delete button.
  n.chatHistoryTrigger.onclick({ stopPropagation() {} });
  n.chatHistorySearch.value = '第二段';
  n.chatHistorySearch.oninput();
  assert.equal(n.chatHistoryList.children.length, 1);
  const delBtn = n.chatHistoryList.children[0].children[1];

  // First click arms only (no window.confirm, no deletion yet).
  delBtn.onclick({ stopPropagation() {} });
  assert.equal(delBtn.classList.contains('is-armed'), true);
  assert.equal(delBtn.textContent, '确认删除');
  assert.equal(n.chatHistory.children.length, 3);

  // Blur disarms without deleting.
  delBtn.dispatchEvent(new Event('blur'));
  assert.equal(delBtn.classList.contains('is-armed'), false);
  assert.equal(n.chatHistory.children.length, 3);

  // Two clicks confirm deletion.
  delBtn.onclick({ stopPropagation() {} });
  delBtn.onclick({ stopPropagation() {} });
  await tick();
  assert.equal(n.chatHistory.children.length, 2);
  assert.equal(n.chatHistoryTitle.textContent, '第一段历史对话');
});

test('multi-line textarea composer handles Shift+Enter, Enter submit, clamped auto-resize, and reset', async t => {
  const models = [{ id: 'm1', name: 'DeepSeek', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }];
  let layoutChanges = 0;
  const { n, requests } = await mount(
    t,
    true,
    models,
    { standaloneHistory: true, onDockLayoutChange: () => { layoutChanges++; } },
    null,
    { textareaComposer: true },
  );

  // Auto-resize clamps to 140px in main workbench.
  n.cmdIn.value = 'line1\nline2\nline3\nline4\nline5\nline6';
  n.cmdIn.scrollHeight = 220;
  const prevLayout = layoutChanges;
  n.cmdIn.oninput();
  assert.equal(n.cmdIn.style.height, '140px');
  assert.equal(n.cmdIn.style.overflowY, 'auto');
  assert.ok(layoutChanges > prevLayout);

  // Shift+Enter does not submit.
  let shiftPrevented = false;
  n.cmdIn.onkeydown({ key: 'Enter', shiftKey: true, isComposing: false, repeat: false, preventDefault() { shiftPrevented = true; } });
  assert.equal(shiftPrevented, false);
  assert.equal(requests.length, 0);

  // Enter submits and resets composer height.
  let enterPrevented = false;
  n.cmdIn.onkeydown({ key: 'Enter', shiftKey: false, isComposing: false, repeat: false, preventDefault() { enterPrevented = true; } });
  await tick();
  assert.equal(enterPrevented, true);
  assert.equal(requests.length, 1);
  assert.equal(n.cmdIn.value, '');
  assert.equal(n.cmdIn.style.height, '');
});

test('quick-chat textarea composer clamps auto-resize to 96px', async t => {
  const models = [{ id: 'm1', name: 'DeepSeek', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }];
  const { n } = await mount(t, true, models, { standaloneHistory: false }, null, { textareaComposer: true, view: 'quick-chat' });
  n.cmdIn.value = 'multi\nline\nprompt';
  n.cmdIn.scrollHeight = 180;
  n.cmdIn.oninput();
  assert.equal(n.cmdIn.style.height, '96px');
  assert.equal(n.cmdIn.style.overflowY, 'auto');
});

test('global Ctrl+K, Ctrl+N, Escape respect active tab and new chat preserves draft', async t => {
  const models = [{ id: 'm1', name: 'DeepSeek', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }];
  const { n, dispatchWindowKey } = await mount(t, true, models, { standaloneHistory: true }, null, { view: 'main' });

  assert.equal(n.newChat.title, '新建对话 (Ctrl+N)');

  // Send one turn so current chat has content.
  n.cmdIn.value = '第一轮';
  n.sendChat.onclick();
  await tick();
  assert.equal(n.chatHistoryTitle.textContent, '第一轮');

  // Hide chatPanel (simulating switching to Notes/News/Settings tab).
  n.chatPanel.hidden = true;
  n.cmdIn.focused = false;
  const kHidden = dispatchWindowKey({ key: 'k', ctrlKey: true });
  assert.equal(kHidden.prevented, false);
  assert.equal(n.cmdIn.focused, false);

  const nHidden = dispatchWindowKey({ key: 'n', ctrlKey: true });
  assert.equal(nHidden.prevented, false);
  assert.equal(n.chatHistoryTitle.textContent, '第一轮');

  // Show chatPanel again: Ctrl+K focuses input, Ctrl+N starts new chat while preserving draft.
  n.chatPanel.hidden = false;
  const kVisible = dispatchWindowKey({ key: 'k', ctrlKey: true });
  assert.equal(kVisible.prevented, true);
  assert.equal(n.cmdIn.focused, true);

  n.cmdIn.value = '尚未发送的草稿';
  const nVisible = dispatchWindowKey({ key: 'n', ctrlKey: true });
  assert.equal(nVisible.prevented, true);
  assert.equal(n.chatHistoryTitle.textContent, '新对话');
  assert.equal(n.cmdIn.value, '尚未发送的草稿');
});

test('inline two-step confirm protects #removeChat and #clearAi without window.confirm', async t => {
  const models = [{ id: 'm1', name: 'DeepSeek', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }];
  const { n, clearedIds } = await mount(t, true, models, { standaloneHistory: true });

  n.cmdIn.value = '保留这条对话';
  n.sendChat.onclick();
  await tick();
  assert.equal(n.chatHistory.children.length, 1);

  // First click on #removeChat arms only.
  n.removeChat.onclick();
  assert.equal(n.removeChat.classList.contains('is-armed'), true);
  assert.equal(n.chatHistory.children.length, 1);
  // Second click deletes.
  n.removeChat.onclick();
  await tick();
  assert.equal(n.chatHistory.children.length, 1); // back to blank '新对话'
  assert.equal(n.chatHistoryTitle.textContent, '新对话');

  // Open settings models section to populate #clearAi.
  n.settingsDialog.dispatchEvent(new Event('prepare-settings'));
  assert.equal(n.clearAi.disabled, false);
  n.clearAi.onclick();
  assert.equal(n.clearAi.classList.contains('is-armed'), true);
  assert.equal(n.clearAi.textContent, '确认删除');
  assert.equal(clearedIds.length, 0);
  n.clearAi.onclick();
  await tick();
  assert.deepEqual(clearedIds, ['m1']);
});

test('markdown renders safe http/https links, rejects javascript links, and chat delegates clicks', async t => {
  const models = [{ id: 'm1', name: 'DeepSeek', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }];
  const { n, bridge, openedUrls } = await mount(t, true, models, { standaloneHistory: true });
  const { renderMarkdown } = await import(`../src/markdown.ts?t=${Date.now()}`);

  const rendered = renderMarkdown('[安全链接](https://example.com/docs) · [危险](javascript:alert(1)) · ![图片](https://example.com/a.png)');
  const links = collectNodes(rendered, el => el.tagName === 'A');
  const refs = collectNodes(rendered, el => el.className === 'reference');
  assert.equal(links.length, 1);
  assert.equal(links[0].className, 'md-link');
  assert.equal(links[0].getAttribute('href'), 'https://example.com/docs');
  assert.equal(links[0].getAttribute('rel'), 'noopener noreferrer');
  assert.equal(refs.length, 2); // unsafe link + non-fetching image

  bridge.reply = () => '查看 [官方文档](https://example.com/guide)';
  n.cmdIn.value = '给个链接';
  n.sendChat.onclick();
  await tick();

  const chatLinks = collectNodes(n.chatLog, el => el.tagName === 'A' && el.className === 'md-link');
  assert.equal(chatLinks.length, 1);
  let clickPrevented = false;
  const clickEv = new Event('click');
  Object.defineProperty(clickEv, 'target', { value: chatLinks[0] });
  clickEv.preventDefault = () => { clickPrevented = true; };
  n.chatLog.dispatchEvent(clickEv);
  await tick();
  assert.equal(clickPrevented, true);
  assert.deepEqual(openedUrls, ['https://example.com/guide']);
});

test('stop() preserves partial markdown output, copy action, and subtle stopped note', async t => {
  const models = [{ id: 'm1', name: 'DeepSeek', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }];
  const { n, bridge } = await mount(t, true, models, { standaloneHistory: true });

  let resolveStream;
  bridge.reply = args => new Promise(resolve => {
    resolveStream = resolve;
    args.onText.onmessage('## 部分标题\n**已生成**内容');
  });

  n.cmdIn.value = '写一段长回答';
  n.sendChat.onclick();
  await tick();

  // Click send button while busy -> invokes stop().
  n.sendChat.onclick();
  await tick();

  const assistantArticle = n.chatLog.children[n.chatLog.children.length - 1];
  const stopNotes = collectNodes(assistantArticle, el => el.className === 'answerStopNote');
  const actionBars = collectNodes(assistantArticle, el => el.className === 'answerActions');
  const copyButtons = collectNodes(assistantArticle, el => el.textContent === '复制回复');
  assert.equal(stopNotes.length, 1);
  assert.equal(stopNotes[0].textContent, '· 已停止生成');
  assert.equal(actionBars.length, 1);
  assert.equal(copyButtons.length, 1);
  resolveStream?.('ignored');
});

test('user turns have copy & edit-resend actions, empty native chat shows model CTA, and scroll-to-bottom tracks scroll', async t => {
  let settingsOpened = 0;
  const { n, chat, copiedTexts } = await mount(t, true, [], {
    standaloneHistory: true,
    onOpenSettings: () => { settingsOpened++; },
  });

  // Empty chat with no models shows CTA button.
  const ctaBtns = collectNodes(n.chatLog, el => String(el.className || '').includes('emptyChatCta'));
  assert.equal(ctaBtns.length, 1);
  assert.equal(ctaBtns[0].textContent, '前往配置 AI 模型');
  ctaBtns[0].onclick();
  assert.equal(settingsOpened, 1);

  // Sync a model -> CTA disappears and user can send a turn.
  chat.syncExternalModels([{ id: 'm1', name: 'DeepSeek', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }]);
  assert.equal(collectNodes(n.chatLog, el => String(el.className || '').includes('emptyChatCta')).length, 0);

  n.cmdIn.value = '帮我总结这段代码';
  n.sendChat.onclick();
  await tick();

  const userArticle = n.chatLog.children.find(el => el.className === 'user');
  const copyBtn = collectNodes(userArticle, el => el.textContent === '复制')[0];
  const editBtn = collectNodes(userArticle, el => el.textContent === '编辑重发')[0];
  assert.ok(copyBtn);
  assert.ok(editBtn);

  await copyBtn.onclick();
  assert.deepEqual(copiedTexts, ['帮我总结这段代码']);

  editBtn.onclick();
  assert.equal(n.cmdIn.value, '帮我总结这段代码');
  assert.equal(n.cmdIn.focused, true);

  // Scroll-to-bottom button mounts inside #chatLogWrap (or #chatPanel fallback), appears when scrolled up, and hides on click.
  const scrollBtn = (n.chatLogWrap || n.chatPanel).children.find(el => el.id === 'chatScrollBottom') || n.chatScrollBottom;
  assert.ok(scrollBtn);
  assert.equal(scrollBtn.hidden, true);
  n.chatLog.scrollHeight = 900;
  n.chatLog.clientHeight = 300;
  n.chatLog.scrollTop = 100;
  n.chatLog.dispatchEvent(new Event('scroll'));
  assert.equal(scrollBtn.hidden, false);
  scrollBtn.onclick();
  assert.equal(scrollBtn.hidden, true);
  assert.equal(n.chatLog.scrollTop, 900);
});

test('plain Enter while streaming prevents newline, #sendChat marks dataset.streaming, and preview seeds PREVIEW_AI_MODELS', async t => {
  const models = [{ id: 'm1', name: 'DeepSeek', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }];
  const { n, bridge, requests } = await mount(t, true, models, { standaloneHistory: true }, null, { textareaComposer: true });

  let resolveStream;
  bridge.reply = () => new Promise(resolve => { resolveStream = resolve; });
  n.cmdIn.value = '开始流式生成';
  n.sendChat.onclick();
  await tick();

  assert.equal(n.sendChat.dataset.streaming, 'true');
  assert.equal(n.sendChat.classList.contains('stop'), true);

  // Plain Enter while streaming calls preventDefault() and does NOT submit again.
  let prevented = false;
  n.cmdIn.value = '流式期间输入';
  n.cmdIn.onkeydown({ key: 'Enter', shiftKey: false, isComposing: false, repeat: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(requests.length, 1);

  resolveStream('完成');
  await tick();
  assert.equal(n.sendChat.dataset.streaming, 'false');
  assert.equal(n.sendChat.classList.contains('stop'), false);

  // Browser preview mode seeds PREVIEW_AI_MODELS and supports in-memory switching while keeping DPAPI form disabled.
  const preview = await mount(t, false, [], { standaloneHistory: true });
  assert.equal(preview.chat.getModels().length, 2);
  assert.match(preview.n.dockModelLabel.textContent, /DeepSeek/);
  assert.equal(preview.n.dockModelPop.children.length, 2);

  let modelsChangedEvents = 0;
  preview.n.settingsDialog.addEventListener('models-changed', () => { modelsChangedEvents++; });
  // Click second preview model in #dockModelPop
  preview.n.dockModelPop.children[1].onclick();
  assert.match(preview.n.dockModelLabel.textContent, /GPT-4\.1/);
  assert.ok(modelsChangedEvents >= 1);

  preview.n.settingsDialog.dispatchEvent(new Event('prepare-settings'));
  assert.equal(preview.n.aiFields.disabled, true);
  assert.ok(preview.n.aiEngineCards.children.length >= 2);
});

test('AI engine cards distinguish active default from editing selection and #toggleAiKey swaps SVG', async t => {
  const models = [
    { id: 'a', name: '模型 A', model: 'm-a', baseUrl: 'https://a.example.org', protocol: 'chatCompletions' },
    { id: 'b', name: '模型 B', model: 'm-b', baseUrl: 'https://b.example.org', protocol: 'chatCompletions' },
  ];
  const { n } = await mount(t, true, models, { standaloneHistory: true });
  n.settingsDialog.dispatchEvent(new Event('prepare-settings'));

  // Initially card A is both active (editing) and is-default.
  const cardsBefore = n.aiEngineCards.children;
  assert.ok(cardsBefore[0].className.includes('is-default'));
  assert.ok(cardsBefore[0].className.includes('active'));
  assert.ok(!cardsBefore[1].className.includes('is-default'));

  // Clicking card B makes B active (editing) while A keeps is-default badge.
  cardsBefore[1].onclick();
  const cardsAfter = n.aiEngineCards.children;
  assert.ok(cardsAfter[0].className.includes('is-default'));
  assert.ok(!cardsAfter[0].className.includes('active'));
  assert.ok(cardsAfter[1].className.includes('active'));
  assert.ok(!cardsAfter[1].className.includes('is-default'));
  assert.equal(collectNodes(cardsAfter[0], el => el.className === 'e-active-dot').length, 1);

  // #toggleAiKey swaps eye and eye-off SVGs cleanly.
  n.aiKey.type = 'password';
  n.toggleAiKey.onclick();
  assert.equal(n.aiKey.type, 'text');
  assert.match(n.toggleAiKey.innerHTML, /line x1="1"/);
  n.toggleAiKey.onclick();
  assert.equal(n.aiKey.type, 'password');
  assert.match(n.toggleAiKey.innerHTML, /circle cx="12"/);
});

test('copyButton shortens failure label and sets aria-live polite', async t => {
  const { setClipboardFail } = await mount(t, false, []);
  const { copyButton } = await import(`../src/copyButton.ts?t=${Date.now()}`);
  setClipboardFail(true);
  const btn = copyButton('复制代码', 'const x = 1;');
  assert.equal(btn.getAttribute('aria-live'), 'polite');
  await btn.onclick();
  assert.equal(btn.textContent, '复制失败');
});

test('model switch updates active profile and external model sync updates dock label', async t => {
  const models = [
    { id: 'a', name: '模型 A', model: 'm-a', baseUrl: 'https://a.example.org' },
    { id: 'b', name: '模型 B', model: 'm-b', baseUrl: 'https://b.example.org' },
  ];
  const { n, chat } = await mount(t, true, models);
  assert.equal(n.dockModelLabel.textContent, '模型 A');

  chat.syncExternalModels([models[1], models[0]]);
  assert.equal(n.dockModelLabel.textContent, '模型 B');
});

test('setHistoryOpen before async chat init finishes does not throw on undefined current.turns', async t => {
  const models = [{ id: 'a', name: '模型 A', model: 'm-a', baseUrl: 'https://a.example.org' }];
  let calledBeforeReady = false;
  await mount(t, true, models, { standaloneHistory: true }, chat => {
    calledBeforeReady = true;
    assert.doesNotThrow(() => chat.setHistoryOpen(true));
  });
  assert.equal(calledBeforeReady, true);
});
