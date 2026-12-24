import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

function node() {
  const classes = new Set();
  return Object.assign(new EventTarget(), {
    children: [], dataset: {}, value: '', open: false, hidden: false,
    classList: {
      add: name => classes.add(name), remove: name => classes.delete(name),
      contains: name => classes.has(name),
      toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
    },
    add(item) { this.children.push(item); },
    appendChild(item) { this.children.push(item); },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    before(item) { this.previous = item; },
    showModal() { this.open = true; },
    close() { this.open = false; this.onclose?.(); },
    setAttribute(name, value) { this[name] = value; },
    querySelector() { return null; },
    reportValidity() { return true; },
    focus() {},
    blur() {},
  });
}

async function mount(t, native = true, models = [], hostOptions = {}, beforeReady = null) {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const n = Object.fromEntries([...html.matchAll(/id="(\w+)"/g)].map(([, id]) => [id, node()]));
  const requests = [];
  const broadcasts = [];
  const bridge = {
    transformCallback: () => 1,
    async invoke(command, args) {
      if (command === 'ai_settings') return models;
      if (command === 'save_ai_settings') return [args.settings];
      if (command === 'stop_chat') return;
      if (command === 'broadcast_event') {
        broadcasts.push(args);
        return;
      }
      assert.equal(command, 'stream_chat');
      requests.push(args);
      return bridge.reply();
    },
    reply: () => '回答内容',
  };
  const storage = new Map();
  const mocks = {
    document: {
      compatMode: 'CSS1Compat', getElementById: id => n[id], createElement: node,
      querySelector: selector => n[selector.slice(1)], querySelectorAll: () => [],
    },
    window: { __TAURI_INTERNALS__: bridge, setTimeout() {}, clearTimeout() {} },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    navigator: { clipboard: { writeText: () => Promise.resolve() } },
    addEventListener() {}, Option: class {},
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
  return { n, chat, requests, broadcasts, bridge };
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

test('custom chat history popover switches, filters, and deletes conversations', async t => {
  const models = [{ id: 'm1', name: 'JARVIS', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }];
  const { n, chat, broadcasts } = await mount(t, true, models, { standaloneHistory: true });
  const oldConfirm = Object.getOwnPropertyDescriptor(globalThis, 'confirm');
  t.after(() => {
    if (oldConfirm) Object.defineProperty(globalThis, 'confirm', oldConfirm);
    else delete globalThis.confirm;
  });
  Object.defineProperty(globalThis, 'confirm', { configurable: true, value: () => true });

  n.cmdIn.value = '第一段历史对话';
  n.sendChat.onclick();
  await tick();

  n.newChat.onclick();
  n.cmdIn.value = '第二段历史对话';
  n.sendChat.onclick();
  await tick();

  assert.equal(n.chatHistoryTitle.textContent, '第二段历史对话');
  assert.match(n.chatHistoryMeta.textContent, /1 轮/);
  assert.equal(n.chatHistoryPop.hidden, true);

  // Clicking newChat creates a fresh draft and self-broadcast echo does not revert it.
  n.newChat.onclick();
  assert.equal(n.chatHistoryTitle.textContent, '新对话');
  const lastBroadcast = broadcasts[broadcasts.length - 1];
  await chat.reloadHistory(lastBroadcast?.payload?.activeId, lastBroadcast?.payload?.sender);
  assert.equal(n.chatHistoryTitle.textContent, '新对话');
  // Switch back to the second conversation to continue testing history popover.
  n.chatHistoryTrigger.onclick({ stopPropagation() {} });
  n.chatHistoryList.children[1].children[0].onclick();
  assert.equal(n.chatHistoryTitle.textContent, '第二段历史对话');

  n.chatHistoryTrigger.onclick({ stopPropagation() {} });
  assert.equal(n.chatHistoryPop.hidden, false);
  assert.equal(n.chatHistoryTrigger['aria-expanded'], 'true');
  assert.equal(n.chatHistoryList.children.length, 2);

  // Switch to the first conversation via the popover item.
  const olderRow = n.chatHistoryList.children[1];
  olderRow.children[0].onclick();
  assert.equal(n.chatHistoryPop.hidden, true);
  assert.equal(n.chatHistoryTitle.textContent, '第一段历史对话');

  // Reopen, filter, and delete the second conversation from the row action.
  n.chatHistoryTrigger.onclick({ stopPropagation() {} });
  n.chatHistorySearch.value = '第二段';
  n.chatHistorySearch.oninput();
  assert.equal(n.chatHistoryList.children.length, 1);
  await n.chatHistoryList.children[0].children[1].onclick({ stopPropagation() {} });
  await tick();
  assert.equal(n.chatHistory.children.length, 1);
  assert.equal(n.chatHistoryTitle.textContent, '第一段历史对话');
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
