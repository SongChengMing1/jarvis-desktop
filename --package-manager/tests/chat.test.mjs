import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

function node() {
  const classes = new Set();
  return Object.assign(new EventTarget(), {
    children: [], dataset: {}, value: '', open: false,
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
  });
}

async function mount(t, native = true, models = []) {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const n = Object.fromEntries([...html.matchAll(/id="(\w+)"/g)].map(([, id]) => [id, node()]));
  const requests = [];
  const copied = [];
  const bridge = {
    transformCallback: () => 1,
    async invoke(command, args) {
      if (command === 'ai_settings') return models;
      if (command === 'save_ai_settings') return [args.settings];
      if (command === 'stop_chat') return;
      assert.equal(command, 'stream_chat');
      requests.push(args);
      return bridge.reply();
    },
    reply: () => '回答',
  };
  const mocks = {
    document: {
      compatMode: 'CSS1Compat', getElementById: id => n[id], createElement: node,
      querySelector: selector => n[selector.slice(1)], querySelectorAll: () => [],
    },
    window: { __TAURI_INTERNALS__: bridge, setTimeout() {} },
    navigator: { clipboard: { writeText: text => copied.push(text) } },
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
  const { setupChat } = await import('../src/chat.ts');
  const chat = setupChat(native, () => {}, () => {});
  await tick();
  return { n, chat, requests, copied, bridge };
}

test('card question is opt-in and separate from the command draft and prior conversation', async t => {
  const { n, chat, requests, copied, bridge } = await mount(t);
  n.cmdIn.value = '原草稿';
  chat.askQuestion('问题一');
  assert.equal(n.questionSend.previous.className, 'h-btn');
  assert.equal(n.questionSend.previous.id, 'questionCopy');
  n.questionDraft.value = '修改后的问题';
  await n.questionSend.previous.onclick();
  assert.deepEqual(copied, ['修改后的问题']);
  assert.equal(n.questionSend.previous.classList.contains('ok-flash'), true);
  n.questionCancel.onclick();
  assert.equal(n.questionDialog.open, false);
  assert.equal(n.cmdIn.value, '原草稿');
  chat.askQuestion('问题二');
  assert.equal(n.questionSend.textContent, '设置模型');
  assert.equal(n.questionModel.hidden, false);
  n.questionSend.onclick();
  assert.equal(n.settingsDialog.open, true);
  n.aiUrl.value = 'https://example.org/v1';
  n.aiModel.value = '模型';
  n.aiForm.onsubmit({ preventDefault() {} });
  await tick();
  assert.equal(n.settingsDialog.open, false);
  assert.equal(n.questionDialog.open, true);
  assert.equal(n.questionDraft.value, '问题二');
  assert.equal(n.questionModel.textContent, '');
  assert.equal(n.questionModel.hidden, true);
  assert.equal(requests.length, 0);
  assert.equal(n.cmdIn.value, '原草稿');
  n.questionSend.onclick();
  await tick();
  assert.equal(requests.length, 1);
  assert.equal(n.chatHistory.children.length, 1);
  const originalId = n.chatHistory.value;
  assert.equal(n.cmdIn.value, '原草稿');

  let sent = 0;
  chat.askQuestion('问题三', () => sent++);
  n.questionDraft.value = '   ';
  n.questionDraft.oninput();
  assert.ok(n.questionSend.disabled);
  n.questionDraft.value = '改成中文\n保留换行';
  n.questionDraft.oninput();
  assert.equal(n.questionSend.disabled, false);
  assert.equal(sent, 0);
  bridge.reply = () => { throw Error('断网'); };
  n.questionSend.onclick();
  n.questionSend.onclick();
  await tick();
  assert.equal(sent, 1);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].messages, [{ role: 'user', content: '改成中文\n保留换行' }]);
  assert.equal(requests[1].profileId, chat.getModels()[0].id);
  assert.equal(n.cmdIn.value, '原草稿');
  const failed = n.chatLog.children.at(-1);
  assert.match(failed.textContent, /断网/);
  failed.children.at(-1).children[0].onclick();
  assert.equal(n.questionDraft.value, '改成中文\n保留换行');
  assert.equal(requests.length, 2);
  bridge.reply = () => '成功';
  n.questionSend.onclick();
  await tick();
  assert.equal(n.chatHistory.children.length, 2);
  const questionId = n.chatHistory.value;
  n.chatHistory.value = originalId;
  n.chatHistory.onchange();
  assert.equal(n.cmdIn.value, '原草稿');
  n.chatHistory.value = questionId;
  n.chatHistory.onchange();
  assert.equal(n.cmdIn.value, '原草稿');
  n.sendChat.onclick();
  await tick();
  assert.deepEqual(requests.at(-1).messages.map(m => m.content), ['改成中文\n保留换行', '成功', '原草稿']);
});

test('preview protects an active request and allows editing a stopped question', async t => {
  const { n, chat, requests } = await mount(t, false);
  n.cmdIn.value = '另一个问题';
  chat.askQuestion('预览问题');
  assert.match(n.questionModel.textContent, /仅模拟/);
  n.questionSend.onclick();
  chat.askQuestion('另一张卡片');
  assert.ok(n.questionSend.disabled);
  n.questionCancel.onclick();
  n.sendChat.onclick();
  const result = n.chatLog.children.at(-1);
  assert.match(result.textContent, /已停止/);
  result.children.at(-1).children[0].onclick();
  assert.equal(n.questionDraft.value, '预览问题');
  assert.equal(n.cmdIn.value, '另一个问题');
  assert.equal(requests.length, 0);
});

test('a pending model switch cannot submit a card question to the old service', async t => {
  const models = ['a', 'b'].map(id => ({ id, model: id, baseUrl: 'https://' + id + '.example.org' }));
  const { n, chat, requests } = await mount(t, true, models);
  n.chatModel.value = 'b';
  const switching = n.chatModel.onchange();
  chat.askQuestion('新问题');
  assert.ok(n.questionSend.disabled);
  n.questionSend.onclick();
  await switching;
  assert.equal(requests.length, 0);
  assert.equal(n.questionSend.disabled, false);
  assert.equal(n.questionModel.textContent, '');
  assert.equal(n.questionModel.hidden, true);
  n.questionSend.onclick();
  await tick();
  assert.equal(requests[0].profileId, 'b');
  assert.equal(requests[0].baseUrl, models[1].baseUrl);
});

test('custom chat history popover switches, filters, and deletes conversations', async t => {
  const models = [{ id: 'm1', name: 'JARVIS', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }];
  const { n, chat } = await mount(t, true, models);
  const oldConfirm = Object.getOwnPropertyDescriptor(globalThis, 'confirm');
  t.after(() => {
    if (oldConfirm) Object.defineProperty(globalThis, 'confirm', oldConfirm);
    else delete globalThis.confirm;
  });
  Object.defineProperty(globalThis, 'confirm', { configurable: true, value: () => true });

  chat.askQuestion('第一段历史对话');
  n.questionSend.onclick();
  await tick();
  chat.askQuestion('第二段历史对话');
  n.questionSend.onclick();
  await tick();

  assert.equal(n.chatHistoryTitle.textContent, '第二段历史对话');
  assert.match(n.chatHistoryMeta.textContent, /1 轮/);
  assert.equal(n.chatHistoryPop.hidden, true);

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
