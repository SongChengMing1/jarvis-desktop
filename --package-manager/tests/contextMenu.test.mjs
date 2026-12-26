import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import {
  buildEditableMenuItems,
  captureEditableSnapshot,
  clearContextMenuProviders,
  closeContextMenu,
  computeContextMenuPosition,
  getCodeBlockSource,
  installGlobalContextMenu,
  isContextMenuOpen,
  isSensitiveInputElement,
  normalizeMenuEntries,
  openContextMenu,
  readClipboardForPaste,
  registerContextMenuProvider,
  wasContextMenuJustClosedBy,
} from '../src/contextMenu.ts';
import { renderMarkdown } from '../src/markdown.ts';
import { renderNoteDocument } from '../src/noteMarkdown.ts';
import { buildVaultIndex } from '../src/cloudNotesIndex.ts';
import { initCloudSecrets } from '../src/cloudSecrets.ts';

function createDomEnv() {
  let activeElement = null;
  let selectionText = '';
  let hiddenDoc = false;
  const winListeners = new Map();
  const docListeners = new Map();

  function addL(map, type, fn, capture = false) {
    const key = `${type}:${Boolean(capture)}`;
    const arr = map.get(key) ?? [];
    arr.push(fn);
    map.set(key, arr);
  }
  function remL(map, type, fn, capture = false) {
    const key = `${type}:${Boolean(capture)}`;
    const arr = map.get(key);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }
  function fireL(map, type, ev, capture = false) {
    const key = `${type}:${Boolean(capture)}`;
    for (const fn of [...(map.get(key) ?? [])]) {
      fn(ev);
      if (ev._immediateStopped) break;
    }
  }

  function makeEl(tag = 'div', id = '') {
    const attrs = new Map();
    const classes = new Set();
    const elListeners = new Map();
    const el = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      id,
      parentElement: null,
      children: [],
      childNodes: [],
      dataset: {},
      style: {},
      hidden: false,
      disabled: false,
      readOnly: false,
      open: false,
      type: '',
      value: '',
      selectionStart: 0,
      selectionEnd: 0,
      tabIndex: 0,
      isConnected: true,
      isContentEditable: false,
      offsetWidth: 200,
      offsetHeight: 160,
      textContent: '',
      _innerHTML: '',
      _rect: { left: 10, top: 20, width: 200, height: 160, right: 210, bottom: 180 },
      get className() {
        return [...classes].join(' ');
      },
      set className(v) {
        classes.clear();
        for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c);
      },
      get innerHTML() {
        return el._innerHTML;
      },
      set innerHTML(v) {
        el._innerHTML = String(v);
        el.children = [];
        el.childNodes = [];
      },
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
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'open') el.open = true;
        if (k === 'data-sensitive-input') el.dataset.sensitiveInput = String(v);
        if (k === 'data-vault-secret') el.dataset.vaultSecret = String(v);
      },
      getAttribute(k) {
        if (attrs.has(k)) return attrs.get(k);
        if (k === 'data-sensitive-input' && el.dataset.sensitiveInput !== undefined) return el.dataset.sensitiveInput;
        if (k === 'data-vault-secret' && el.dataset.vaultSecret !== undefined) return el.dataset.vaultSecret;
        return null;
      },
      removeAttribute(k) {
        attrs.delete(k);
        if (k === 'open') el.open = false;
      },
      hasAttribute(k) {
        return attrs.has(k) || (k === 'open' && el.open);
      },
      append(...nodes) {
        for (const n of nodes) {
          if (n && typeof n === 'object') {
            if (n.tagName === '#FRAGMENT') {
              for (const sub of [...n.children]) {
                sub.parentElement = el;
                el.children.push(sub);
                el.childNodes.push(sub);
              }
              continue;
            }
            n.parentElement = el;
          }
          el.children.push(n);
          el.childNodes.push(n);
        }
      },
      appendChild(n) {
        el.append(n);
        return n;
      },
      removeChild(n) {
        const i = el.children.indexOf(n);
        if (i >= 0) el.children.splice(i, 1);
        const ci = el.childNodes.indexOf(n);
        if (ci >= 0) el.childNodes.splice(ci, 1);
        if (n && typeof n === 'object') n.parentElement = null;
      },
      replaceChildren(...nodes) {
        el.children = [];
        el.childNodes = [];
        el.append(...nodes);
      },
      remove() {
        if (el.parentElement) el.parentElement.removeChild(el);
      },
      contains(node) {
        let cur = node;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      matches(selector) {
        for (const rawPart of selector.split(',')) {
          const part = rawPart.trim();
          if (!part) continue;
          if (part === 'dialog[open]:not(.wb-panel)') {
            if (el.tagName === 'DIALOG' && el.open && !classes.has('wb-panel')) return true;
            continue;
          }
          if (part === '[data-vault-secret="true"]') {
            if (el.dataset.vaultSecret === 'true') return true;
            continue;
          }
          if (part === '[contenteditable="true"]') {
            if (el.isContentEditable) return true;
            continue;
          }
          if (part.startsWith('#')) {
            if (el.id === part.slice(1)) return true;
            continue;
          }
          if (part.startsWith('.')) {
            if (classes.has(part.slice(1))) return true;
            continue;
          }
          if (el.tagName === part.toUpperCase()) return true;
        }
        return false;
      },
      closest(selector) {
        let cur = el;
        while (cur) {
          if (typeof cur.matches === 'function' && cur.matches(selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel) {
        const out = [];
        const visit = node => {
          for (const c of node.children ?? []) {
            if (c && typeof c === 'object') {
              if (typeof c.matches === 'function' && c.matches(sel)) out.push(c);
              visit(c);
            }
          }
        };
        visit(el);
        return out;
      },
      getBoundingClientRect() {
        return el._rect;
      },
      focus() {
        activeElement = el;
      },
      blur() {
        if (activeElement === el) activeElement = null;
        el.dispatchEvent(new Event('blur'));
      },
      select() {
        el.selectionStart = 0;
        el.selectionEnd = String(el.value).length;
      },
      setSelectionRange(s, e) {
        el.selectionStart = s;
        el.selectionEnd = e;
      },
      setRangeText(text, s = el.selectionStart, e = el.selectionEnd) {
        const v = String(el.value);
        el.value = v.slice(0, s) + text + v.slice(e);
        el.selectionStart = el.selectionEnd = s + text.length;
      },
      click() {
        const ev = createEvent('click', el);
        el.dispatchEvent(ev);
      },
      addEventListener(type, fn, capture = false) {
        addL(elListeners, type, fn, capture);
      },
      removeEventListener(type, fn, capture = false) {
        remL(elListeners, type, fn, capture);
      },
      dispatchEvent(ev) {
        if (!ev.target) {
          try { Object.defineProperty(ev, 'target', { value: el, configurable: true }); } catch {}
        }
        fireL(elListeners, ev.type, ev, true);
        fireL(elListeners, ev.type, ev, false);
        if (ev.bubbles && !ev._stopped) {
          if (el.parentElement) {
            el.parentElement.dispatchEvent(ev);
          } else {
            fireL(docListeners, ev.type, ev, true);
            fireL(docListeners, ev.type, ev, false);
          }
        }
        return !ev.defaultPrevented;
      },
    };
    return el;
  }

  function createEvent(type, target = null, init = {}) {
    const ev = {
      type,
      target,
      bubbles: Boolean(init.bubbles),
      cancelable: Boolean(init.cancelable ?? true),
      defaultPrevented: false,
      _stopped: false,
      _immediateStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this._stopped = true; },
      stopImmediatePropagation() { this._stopped = true; this._immediateStopped = true; },
      ...init,
    };
    return ev;
  }

  const body = makeEl('body', 'body');
  const doc = {
    compatMode: 'CSS1Compat',
    body,
    documentElement: { dataset: { view: 'main' } },
    get hidden() { return hiddenDoc; },
    set hidden(v) { hiddenDoc = Boolean(v); },
    get activeElement() { return activeElement; },
    createElement: tag => makeEl(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
    createDocumentFragment: () => makeEl('#fragment'),
    getElementById: id => body.querySelector(`#${id}`),
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener: (type, fn, capture) => addL(docListeners, type, fn, capture),
    removeEventListener: (type, fn, capture) => remL(docListeners, type, fn, capture),
    dispatchDoc(type, ev) {
      fireL(docListeners, type, ev, true);
      fireL(docListeners, type, ev, false);
    },
  };

  const win = {
    innerWidth: 1024,
    innerHeight: 720,
    setTimeout,
    clearTimeout,
    getSelection: () => ({ toString: () => selectionText }),
    addEventListener: (type, fn, capture) => addL(winListeners, type, fn, capture),
    removeEventListener: (type, fn, capture) => remL(winListeners, type, fn, capture),
    dispatchWin(type, ev) {
      fireL(winListeners, type, ev, true);
      fireL(winListeners, type, ev, false);
    },
  };

  return {
    body,
    doc,
    win,
    makeEl,
    createEvent,
    setSelection(text) { selectionText = text; },
    getActiveElement: () => activeElement,
    setActiveElement(el) { activeElement = el; },
    counts: () => ({
      winCapture: [...winListeners.entries()].filter(([k]) => k.endsWith(':true')).reduce((s, [, a]) => s + a.length, 0),
      winBubble: [...winListeners.entries()].filter(([k]) => k.endsWith(':false')).reduce((s, [, a]) => s + a.length, 0),
      docCapture: [...docListeners.entries()].filter(([k]) => k.endsWith(':true')).reduce((s, [, a]) => s + a.length, 0),
      docBubble: [...docListeners.entries()].filter(([k]) => k.endsWith(':false')).reduce((s, [, a]) => s + a.length, 0),
    }),
  };
}

function installMockGlobals(t, env, clipboardMock = {}) {
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevCustomEv = Object.getOwnPropertyDescriptor(globalThis, 'CustomEvent');
  t.after(() => {
    closeContextMenu({ restoreFocus: false });
    clearContextMenuProviders();
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    else delete globalThis.navigator;
    if (prevCustomEv) Object.defineProperty(globalThis, 'CustomEvent', prevCustomEv);
    else delete globalThis.CustomEvent;
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: env.doc });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: env.win });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Windows', clipboard: clipboardMock },
  });
}

test('computeContextMenuPosition flips cleanly on right, bottom, corner edges and clamps tiny viewports', () => {
  // Default bottom-right placement
  const p1 = computeContextMenuPosition({
    anchorX: 100, anchorY: 120, menuWidth: 200, menuHeight: 160, viewportWidth: 1024, viewportHeight: 720,
  });
  assert.deepEqual(p1, { left: 100, top: 120, maxHeight: 704, transformOrigin: 'top left' });

  // Right edge flips left
  const p2 = computeContextMenuPosition({
    anchorX: 980, anchorY: 120, menuWidth: 200, menuHeight: 160, viewportWidth: 1024, viewportHeight: 720,
  });
  assert.equal(p2.left, 780);
  assert.equal(p2.top, 120);
  assert.equal(p2.transformOrigin, 'top right');

  // Bottom edge flips up
  const p3 = computeContextMenuPosition({
    anchorX: 100, anchorY: 690, menuWidth: 200, menuHeight: 160, viewportWidth: 1024, viewportHeight: 720,
  });
  assert.equal(p3.left, 100);
  assert.equal(p3.top, 530);
  assert.equal(p3.transformOrigin, 'bottom left');

  // Corner flips both
  const p4 = computeContextMenuPosition({
    anchorX: 990, anchorY: 700, menuWidth: 200, menuHeight: 160, viewportWidth: 1024, viewportHeight: 720,
  });
  assert.equal(p4.left, 790);
  assert.equal(p4.top, 540);
  assert.equal(p4.transformOrigin, 'bottom right');

  // Small viewport clamps within margin & sets bounded maxHeight
  const p5 = computeContextMenuPosition({
    anchorX: 50, anchorY: 50, menuWidth: 240, menuHeight: 300, viewportWidth: 220, viewportHeight: 180,
  });
  assert.ok(p5.left >= 8);
  assert.ok(p5.top >= 8);
  assert.equal(p5.maxHeight, 164);
});

test('normalizeMenuEntries trims edge separators, collapses duplicates, and suppresses empty menus', () => {
  const item = id => ({ id, label: id, onSelect: () => {} });
  assert.deepEqual(normalizeMenuEntries([]), []);
  assert.deepEqual(normalizeMenuEntries([{ type: 'separator' }, { type: 'separator' }]), []);

  const norm = normalizeMenuEntries([
    { type: 'separator' },
    item('a'),
    { type: 'separator' },
    { type: 'separator' },
    item('b'),
    { type: 'separator' },
  ]);
  assert.deepEqual(norm.map(e => (e.type === 'separator' ? '---' : e.id)), ['a', '---', 'b']);
});

test('keyboard navigation, Escape priority isolation (C2), preventFocusRestore (C6), and dynamic listener cleanup', t => {
  const env = createDomEnv();
  installMockGlobals(t, env);

  const uninstall = installGlobalContextMenu({ view: 'main', nativeWindows: true });
  t.after(uninstall);

  // Register a later window capture listener (simulating Quick Chat / Main window Esc handler)
  let outerEscCount = 0;
  const outerEscHandler = ev => {
    if (ev.key === 'Escape') outerEscCount++;
  };
  env.win.addEventListener('keydown', outerEscHandler, true);
  t.after(() => env.win.removeEventListener('keydown', outerEscHandler, true));

  const openerBtn = env.makeEl('button', 'openerBtn');
  env.body.append(openerBtn);
  openerBtn.focus();

  const ran = [];
  const countsBeforeOpen = env.counts();

  const opened = openContextMenu([
    { id: 'one', label: '第一项', onSelect: () => ran.push('one') },
    { id: 'disabled-item', label: '禁用项', disabled: true, onSelect: () => ran.push('disabled') },
    { type: 'separator' },
    { id: 'two', label: '第二项', preventFocusRestore: true, onSelect: () => { ran.push('two'); targetDelBtn.focus(); } },
  ], { x: 80, y: 80, opener: openerBtn, target: openerBtn });

  const targetDelBtn = env.makeEl('button', 'targetDelBtn');
  env.body.append(targetDelBtn);

  assert.equal(opened, true);
  assert.equal(isContextMenuOpen(), true);

  const menuEl = env.body.querySelector('.trove-ctx-menu');
  assert.ok(menuEl);
  const items = menuEl.querySelectorAll('.trove-ctx-item');
  assert.equal(items.length, 3);
  assert.equal(items[1].getAttribute('aria-disabled'), 'true');

  // ArrowDown -> skips nothing on first enabled -> focuses item 0
  env.win.dispatchWin('keydown', env.createEvent('keydown', menuEl, { key: 'ArrowDown' }));
  assert.equal(env.getActiveElement(), items[0]);

  // ArrowDown -> skips disabled item 1 -> focuses item 2
  env.win.dispatchWin('keydown', env.createEvent('keydown', items[0], { key: 'ArrowDown' }));
  assert.equal(env.getActiveElement(), items[2]);

  // Home -> item 0; End -> item 2
  env.win.dispatchWin('keydown', env.createEvent('keydown', items[2], { key: 'Home' }));
  assert.equal(env.getActiveElement(), items[0]);
  env.win.dispatchWin('keydown', env.createEvent('keydown', items[0], { key: 'End' }));
  assert.equal(env.getActiveElement(), items[2]);

  // Escape closes menu, restores focus to opener, and MUST NOT reach outer window capture Esc listener!
  const escEv = env.createEvent('keydown', items[2], { key: 'Escape' });
  env.win.dispatchWin('keydown', escEv);
  assert.equal(isContextMenuOpen(), false);
  assert.equal(escEv.defaultPrevented, true);
  assert.equal(outerEscCount, 0, 'outer window capture Escape handler must NOT fire when closing context menu');
  assert.equal(env.getActiveElement(), openerBtn, 'focus must restore to opener on Escape');

  // Dynamic listeners must be completely unbound after close (zero idle overhead)
  assert.deepEqual(env.counts(), countsBeforeOpen);

  // Reopen and test preventFocusRestore: true (C6)
  openContextMenu([
    {
      id: 'arm-del',
      label: '删除',
      danger: true,
      preventFocusRestore: true,
      onSelect: () => {
        ran.push('arm-del');
        targetDelBtn.focus();
      },
    },
  ], { x: 50, y: 50, opener: openerBtn, target: openerBtn });

  const armBtn = env.body.querySelector('.trove-ctx-item');
  armBtn.click();
  assert.deepEqual(ran, ['arm-del']);
  assert.equal(isContextMenuOpen(), false);
  assert.equal(env.getActiveElement(), targetDelBtn, 'preventFocusRestore must keep focus on armed delete button');
});

test('Top-Layer <dialog open> Portal mounts menu inside modal dialog and blocks cancel event on Escape (C2)', t => {
  const env = createDomEnv();
  installMockGlobals(t, env);

  const uninstall = installGlobalContextMenu({ view: 'main', nativeWindows: true });
  t.after(uninstall);

  const dlg = env.makeEl('dialog', 'updateDialog');
  dlg.open = true;
  const notes = env.makeEl('div', 'updateDialogNotes');
  dlg.append(notes);
  env.body.append(dlg);

  const opened = openContextMenu([
    { id: 'copy-notes', label: '复制全部更新说明', onSelect: () => {} },
  ], { x: 100, y: 100, opener: notes, target: notes });

  assert.equal(opened, true);
  assert.equal(dlg.querySelector('.trove-ctx-menu') !== null, true, 'menu must mount inside modal <dialog open>');

  // Simulate browser native <dialog> cancel event while menu is open
  const cancelEv = env.createEvent('cancel', dlg, { cancelable: true });
  dlg.dispatchEvent(cancelEv);
  assert.equal(cancelEv.defaultPrevented, true, 'cancel event on modal <dialog> must be prevented while context menu is open');
  assert.equal(isContextMenuOpen(), false, 'cancel guard must close context menu');
});

test('Quick Chat dynamic height callback measures true scrollHeight, survives self-triggered resize, closes on width resize, and restores null on close (C3 + P0-1)', t => {
  const env = createDomEnv();
  env.win.innerHeight = 82; // Compact single-line Quick Chat height
  env.win.innerWidth = 680;
  installMockGlobals(t, env);

  // Simulate CSS max-height: calc(100vh - 16px) clipping rect.height to 66 while scrollHeight is 220
  const origCreateEl = env.doc.createElement;
  env.doc.createElement = tag => {
    const el = origCreateEl(tag);
    if (String(tag).toLowerCase() === 'div') {
      el._rect = { left: 0, top: 0, width: 200, height: 66, right: 200, bottom: 66 };
      el.scrollHeight = 220;
    }
    return el;
  };

  const heightChanges = [];
  const opener = env.makeEl('textarea', 'cmdIn');
  env.body.append(opener);

  openContextMenu([
    { id: 'a', label: '剪切', onSelect: () => {} },
    { id: 'b', label: '复制', onSelect: () => {} },
    { id: 'c', label: '粘贴', onSelect: () => {} },
    { id: 'd', label: '全选', onSelect: () => {} },
    { id: 'e', label: '发送消息', onSelect: () => {} },
  ], {
    x: 40,
    y: 44,
    opener,
    target: opener,
    onBoundsChange: h => {
      heightChanges.push(h);
      if (typeof h === 'number') {
        // Simulate native set_quick_chat_height resizing WebView2 viewport and firing window resize
        env.win.innerHeight = h;
        env.win.dispatchWin('resize', env.createEvent('resize', env.win));
      }
    },
  });

  assert.equal(heightChanges.length, 1);
  assert.ok(heightChanges[0] >= 280 && heightChanges[0] <= 480, `expected intrinsic expanded height >= 280, got ${heightChanges[0]}`);
  assert.equal(isContextMenuOpen(), true, 'self-triggered vertical expansion resize must NOT close Quick Chat context menu');

  // A subsequent resize with same width and expanded height still keeps menu open
  env.win.dispatchWin('resize', env.createEvent('resize', env.win));
  assert.equal(isContextMenuOpen(), true);

  // User manual width resize MUST still close the menu and restore null height
  env.win.innerWidth = 740;
  env.win.dispatchWin('resize', env.createEvent('resize', env.win));
  assert.equal(isContextMenuOpen(), false, 'external width resize must close context menu');
  assert.equal(heightChanges[heightChanges.length - 1], null, 'closing menu must pass null to restore compact height');
});

test('P0-2 menu item and container clicks stop propagation so document popover closers do not close #dockModelPop or #chatHistoryPop', t => {
  const env = createDomEnv();
  installMockGlobals(t, env);

  let docClickCount = 0;
  const docPopoverCloser = () => { docClickCount++; };
  env.doc.addEventListener('click', docPopoverCloser);
  t.after(() => env.doc.removeEventListener('click', docPopoverCloser));

  const opener = env.makeEl('button', 'opener');
  env.body.append(opener);

  let modelPopOpen = false;
  openContextMenu([
    {
      id: 'chat-in-model',
      label: '切换 AI 模型',
      onSelect: () => { modelPopOpen = true; },
    },
    { id: 'disabled-opt', label: '禁用项', disabled: true, onSelect: () => {} },
  ], { x: 60, y: 60, opener, target: opener });

  const menuEl = env.body.querySelector('.trove-ctx-menu');
  assert.ok(menuEl);
  // Clicking disabled item / menu container must not bubble to document
  menuEl.dispatchEvent(env.createEvent('click', menuEl, { bubbles: true }));
  assert.equal(docClickCount, 0);

  // Clicking active menu item must execute onSelect without bubbling click to document
  const switchBtn = menuEl.querySelector('.trove-ctx-item');
  switchBtn.dispatchEvent(env.createEvent('click', switchBtn, { bubbles: true }));
  assert.equal(modelPopOpen, true);
  assert.equal(docClickCount, 0, 'menu item click must stopPropagation so document click listener does not close newly opened popover');
});

test('P1-2 keyboard trigger (Shift+F10 / ContextMenu) focuses first enabled menuitem & P1-3 checkable menus align shortcut columns with uniform checkmark slots', t => {
  const env = createDomEnv();
  installMockGlobals(t, env);

  const uninstall = installGlobalContextMenu({ view: 'main', nativeWindows: true });
  t.after(uninstall);

  const rail = env.makeEl('aside', 'wbRail');
  env.body.append(rail);
  rail.focus();

  const unregister = registerContextMenuProvider({
    id: 'test-radio-rail',
    priority: 90,
    match: ctx => ctx.target === rail,
    build: () => [
      { id: 'disabled-first', label: '禁用首项', disabled: true, onSelect: () => {} },
      { id: 'rail-chat', label: '对话', shortcut: 'Ctrl+1', checked: true, checkKind: 'radio', onSelect: () => {} },
      { id: 'rail-news', label: '每日新闻', shortcut: 'Ctrl+2', checked: false, checkKind: 'radio', onSelect: () => {} },
    ],
  });
  t.after(unregister);

  // Trigger keyboard contextmenu (button=0, clientX=0, clientY=0 -> keyboardTriggered=true)
  rail.dispatchEvent(env.createEvent('contextmenu', rail, { bubbles: true, button: 0, clientX: 0, clientY: 0 }));
  assert.equal(isContextMenuOpen(), true);

  const items = env.body.querySelectorAll('.trove-ctx-item');
  assert.equal(items.length, 3);
  // P1-2: First ENABLED item (index 1, skipping disabled index 0) is immediately focused!
  assert.equal(env.getActiveElement(), items[1], 'keyboard-triggered menu must focus first enabled menuitem');

  // P1-3: Every item has a .trove-ctx-check slot so shortcut columns align cleanly
  for (const btn of items) {
    assert.ok(btn.querySelector('.trove-ctx-check'), 'every row in checkable menu must render a uniform checkmark slot');
  }
  assert.match(items[1].querySelector('.trove-ctx-check').innerHTML, /<svg/);
  assert.equal(items[2].querySelector('.trove-ctx-check').innerHTML, '');
  assert.equal(items[1].getAttribute('role'), 'menuitemradio');
  assert.equal(items[2].getAttribute('role'), 'menuitemradio');
});

test('P2-1 empty clipboard paste preserves existing input selection & P2-2 tray toggle prevents immediate reopen', async t => {
  const env = createDomEnv();
  installMockGlobals(t, env);

  // P2-1: Empty clipboard paste must NOT erase selected text
  const inp = env.makeEl('input', 'normalInput');
  inp.type = 'text';
  inp.value = 'keep-me-intact';
  inp.selectionStart = 0;
  inp.selectionEnd = 4;
  env.body.append(inp);

  const items = buildEditableMenuItems(captureEditableSnapshot(inp), {
    nativeWindows: true,
    invokeFn: async () => '',
  });
  const pasteItem = items.find(i => i.type !== 'separator' && i.id === 'edit-paste');
  assert.ok(pasteItem && pasteItem.type !== 'separator');
  await pasteItem.onSelect();
  assert.equal(inp.value, 'keep-me-intact', 'empty clipboard text must be a no-op and preserve selection');

  // P2-2: Clicking opener while open records outside close so subsequent click toggles closed cleanly
  const trayBtn = env.makeEl('button', 'previewTrayBtn');
  env.body.append(trayBtn);
  openContextMenu([{ id: 't1', label: '打开主工作台', onSelect: () => {} }], {
    x: 100, y: 100, opener: trayBtn, target: trayBtn,
  });
  env.doc.dispatchDoc('pointerdown', env.createEvent('pointerdown', trayBtn));
  assert.equal(isContextMenuOpen(), false);
  assert.equal(wasContextMenuJustClosedBy(trayBtn), true, 'second click on tray button must see just-closed flag');
  assert.equal(wasContextMenuJustClosedBy(trayBtn), false, 'flag must consume itself so third click reopens cleanly');
});

test('C1 native paste uses read_clipboard_text (never navigator.clipboard.readText), preview falls back gently, and C4 fires trove:context-paste', async t => {
  const env = createDomEnv();
  let browserReadCalls = 0;
  installMockGlobals(t, env, {
    async readText() {
      browserReadCalls++;
      throw new Error('NotAllowedError');
    },
    async writeText() {},
  });

  const invoked = [];
  const toasts = [];
  const nativeText = await readClipboardForPaste(true, m => toasts.push(m), async cmd => {
    invoked.push(cmd);
    return 'API_KEY=sk-test-12345';
  });
  assert.equal(nativeText, 'API_KEY=sk-test-12345');
  assert.deepEqual(invoked, ['read_clipboard_text']);
  assert.equal(browserReadCalls, 0, 'native Windows paste MUST NOT touch navigator.clipboard.readText()');

  // Preview fallback when browser denies clipboard permission
  const previewText = await readClipboardForPaste(false, m => toasts.push(m));
  assert.equal(previewText, null);
  assert.equal(browserReadCalls, 1);
  assert.ok(toasts.includes('请使用 Ctrl+V 粘贴'));

  // C4: trove:context-paste cancelable hook intercepts custom paste before default write
  const inp = env.makeEl('input', 'urlInput');
  inp.type = 'text';
  inp.value = '';
  env.body.append(inp);

  let hookedText = '';
  inp.addEventListener('trove:context-paste', ev => {
    hookedText = ev.detail.text;
    ev.preventDefault();
    inp.value = 'https://parsed.example.com';
  });

  const snap = captureEditableSnapshot(inp);
  assert.ok(snap);
  const items = buildEditableMenuItems(snap, {
    nativeWindows: true,
    invokeFn: async () => 'https://parsed.example.com\nuser: alice\npass: secret',
  });
  const pasteItem = items.find(i => i.type !== 'separator' && i.id === 'edit-paste');
  assert.ok(pasteItem && pasteItem.type !== 'separator');
  await pasteItem.onSelect();
  assert.equal(hookedText, 'https://parsed.example.com\nuser: alice\npass: secret');
  assert.equal(inp.value, 'https://parsed.example.com');
});

test('C5 sensitive input detection forbids Copy/Cut even after password eye toggle to type="text"', t => {
  const env = createDomEnv();
  installMockGlobals(t, env);

  const normal = env.makeEl('input', 'aiName');
  normal.type = 'text';
  normal.value = 'DeepSeek';
  normal.selectionStart = 0;
  normal.selectionEnd = 4;
  env.body.append(normal);

  const normalItems = buildEditableMenuItems(captureEditableSnapshot(normal), { nativeWindows: true })
    .filter(e => e.type !== 'separator')
    .map(e => e.id);
  assert.deepEqual(normalItems, ['edit-cut', 'edit-copy', 'edit-paste', 'edit-select-all', 'edit-clear']);

  // Sensitive input toggled to type="text" (after clicking eye icon!)
  const revealedKey = env.makeEl('input', 'aiKey');
  revealedKey.type = 'text';
  revealedKey.dataset.sensitiveInput = 'true';
  revealedKey.value = 'sk-super-secret';
  revealedKey.selectionStart = 0;
  revealedKey.selectionEnd = 15;
  env.body.append(revealedKey);

  assert.equal(isSensitiveInputElement(revealedKey), true);
  const sensitiveItems = buildEditableMenuItems(captureEditableSnapshot(revealedKey), { nativeWindows: true })
    .filter(e => e.type !== 'separator')
    .map(e => e.id);
  assert.deepEqual(sensitiveItems, ['edit-paste', 'edit-select-all', 'edit-clear']);
  assert.ok(!sensitiveItems.includes('edit-copy'));
  assert.ok(!sensitiveItems.includes('edit-cut'));

  // Note-kind sensitive textarea
  const secretNotes = env.makeEl('textarea', 'secretNotes');
  secretNotes.dataset.sensitiveInput = 'true';
  secretNotes.value = 'recovery-codes';
  env.body.append(secretNotes);
  assert.equal(isSensitiveInputElement(secretNotes), true);
});

test('C7 both markdown.ts and noteMarkdown.ts register raw code source into shared WeakMap', t => {
  const env = createDomEnv();
  installMockGlobals(t, env);

  const chatDom = renderMarkdown('```ts\nconst answer = 42;\n```', true);
  const chatBlock = chatDom.querySelector('.codeBlock');
  assert.ok(chatBlock);
  assert.equal(getCodeBlockSource(chatBlock), 'const answer = 42;');

  const noteDom = renderNoteDocument('```rust\nfn main() {}\n```', buildVaultIndex([], {}));
  const noteBlock = noteDom.querySelector('.codeBlock');
  assert.ok(noteBlock);
  assert.equal(getCodeBlockSource(noteBlock), 'fn main() {}');
});

test('C5 & C6 Cloud Secrets context menu: locked zero-leak, unlocked cloud_vault_copy_secret, open_external_url, clear clipboard, and auto-close on lockNow', async t => {
  const env = createDomEnv();
  let plainClipboardWrites = 0;
  installMockGlobals(t, env, {
    async writeText() { plainClipboardWrites++; },
    async readText() { return ''; },
  });

  const uninstall = installGlobalContextMenu({ view: 'main', nativeWindows: true });
  t.after(uninstall);

  const invoked = [];
  const sampleEntry = {
    id: 'e-github',
    kind: 'website',
    title: 'GitHub',
    url: 'https://github.com/SongChengMing1/TROVE',
    username: 'alice',
    password: 'super-secret-password',
    contact: '',
    baseUrl: '',
    host: '',
    port: '',
    notes: '',
    favorite: false,
    tags: [],
    customFields: [{ label: 'Token', value: 'ghp_xxx', secret: true }],
    createdAt: 1,
    updatedAt: 1,
  };
  let unlocked = false;
  const invokeFn = async (cmd, args) => {
    invoked.push({ cmd, args });
    if (cmd === 'cloud_vault_status') {
      return {
        initialized: true,
        unlocked,
        entryCount: unlocked ? 1 : null,
        idleLockMinutes: 5,
        lockOnHide: true,
        offlineOnly: false,
        hasConflict: false,
        remoteModifiedTime: null,
        localSnapshotCount: 0,
      };
    }
    if (cmd === 'cloud_vault_list_summaries') {
      return [{ id: 'e-github', kind: 'website', title: 'GitHub', subtitleMasked: 'al***', favorite: false, tags: [] }];
    }
    if (cmd === 'cloud_vault_get_entry') return sampleEntry;
    if (cmd === 'cloud_vault_copy_secret') return { clearAfterSeconds: 30 };
    if (cmd === 'cloud_vault_clear_clipboard') return true;
    if (cmd === 'cloud_vault_lock') {
      unlocked = false;
      return {
        initialized: true,
        unlocked: false,
        entryCount: null,
        idleLockMinutes: 5,
        lockOnHide: true,
        offlineOnly: false,
        hasConflict: false,
        remoteModifiedTime: null,
        localSnapshotCount: 0,
      };
    }
    if (cmd === 'open_external_url') return undefined;
    return null;
  };

  const container = env.makeEl('section', 'cloudSecretsPane');
  env.body.append(container);

  const ctrl = initCloudSecrets({
    container,
    nativeWindows: true,
    isConnected: () => true,
    onNavigateConnect: () => {},
    invokeFn,
  });
  try {
    ctrl.refresh();
    await tick();

    // 1. Locked state: right-clicking airlock blank area has ZERO secret actions
    const airlock = container.querySelector('.cvAirlock');
    assert.ok(airlock);
    airlock.dispatchEvent(env.createEvent('contextmenu', airlock, { bubbles: true, clientX: 40, clientY: 40 }));
    assert.equal(isContextMenuOpen(), true);
    const lockedIds = env.body.querySelectorAll('.trove-ctx-item').map(b => b.dataset.menuItemId);
    assert.deepEqual(lockedIds, ['cv-locked-refresh', 'cv-locked-clear-clip']);

    // Locked master password input has data-sensitive-input="true" and forbids copy/cut
    const pwInput = airlock.querySelector('input');
    assert.equal(pwInput.dataset.sensitiveInput, 'true');
    pwInput.dispatchEvent(env.createEvent('contextmenu', pwInput, { bubbles: true, clientX: 50, clientY: 50 }));
    const lockedInputIds = env.body.querySelectorAll('.trove-ctx-item').map(b => b.dataset.menuItemId);
    assert.ok(!lockedInputIds.includes('edit-copy'));
    assert.ok(!lockedInputIds.includes('edit-cut'));

    // 2. Unlock vault and refresh
    unlocked = true;
    ctrl.refresh();
    await tick();
    await tick();

    // Secret detail row is marked data-vault-secret="true"
    const secretRows = container.querySelectorAll('[data-vault-secret="true"]');
    assert.ok(secretRows.length >= 2, 'password and secret custom field rows must carry data-vault-secret="true"');

    // Card right-click -> copy password MUST call cloud_vault_copy_secret and NEVER navigator.clipboard.writeText
    const card = container.querySelector('.cvCard');
    assert.ok(card);
    card.dispatchEvent(env.createEvent('contextmenu', card, { bubbles: true, clientX: 60, clientY: 60 }));
    const copyPwBtn = env.body.querySelectorAll('.trove-ctx-item').find(b => b.dataset.menuItemId === 'cv-card-copy-secret');
    assert.ok(copyPwBtn);
    copyPwBtn.click();
    await tick();
    assert.ok(
      invoked.some(c => c.cmd === 'cloud_vault_copy_secret' && c.args.entryId === 'e-github' && c.args.field === 'password'),
      'card secret copy must invoke cloud_vault_copy_secret',
    );
    assert.equal(plainClipboardWrites, 0, 'secret copy must NEVER fall back to plain navigator.clipboard.writeText');

    // Card right-click -> open URL MUST call open_external_url
    card.dispatchEvent(env.createEvent('contextmenu', card, { bubbles: true, clientX: 60, clientY: 60 }));
    const openUrlBtn = env.body.querySelectorAll('.trove-ctx-item').find(b => b.dataset.menuItemId === 'cv-card-open-url');
    assert.ok(openUrlBtn);
    openUrlBtn.click();
    await tick();
    assert.ok(
      invoked.some(c => c.cmd === 'open_external_url' && c.args.url === 'https://github.com/SongChengMing1/TROVE'),
      'card open URL must invoke open_external_url',
    );

    // Blank area right-click -> clear clipboard calls cloud_vault_clear_clipboard
    const detailCol = container.querySelector('.cvDetailCol');
    detailCol.dispatchEvent(env.createEvent('contextmenu', detailCol, { bubbles: true, clientX: 200, clientY: 200 }));
    const clearClipBtn = env.body.querySelectorAll('.trove-ctx-item').find(b => b.dataset.menuItemId === 'cv-blank-clear-clip');
    assert.ok(clearClipBtn);
    clearClipBtn.click();
    await tick();
    assert.ok(invoked.some(c => c.cmd === 'cloud_vault_clear_clipboard'));

    // C5: lockNow() immediately closes any open context menu
    card.dispatchEvent(env.createEvent('contextmenu', card, { bubbles: true, clientX: 60, clientY: 60 }));
    assert.equal(isContextMenuOpen(), true);
    ctrl.lockNow();
    await tick();
    assert.equal(isContextMenuOpen(), false, 'lockNow() must immediately close context menu');
  } finally {
    ctrl.dispose();
  }
});

test('P1-1 Cloud Secrets async card context callbacks abort cleanly when vault locks mid-IPC', async t => {
  const env = createDomEnv();
  let plainClipboardWrites = 0;
  installMockGlobals(t, env, {
    async writeText() { plainClipboardWrites++; },
    async readText() { return ''; },
  });

  const uninstall = installGlobalContextMenu({ view: 'main', nativeWindows: true });
  t.after(uninstall);

  let unlocked = true;
  let resolveEntryFetch = null;
  let fetchCount = 0;
  const entryA = {
    id: 'e-1',
    kind: 'website',
    title: 'Alpha',
    url: 'https://alpha.example.com',
    username: 'alice',
    password: 'pw1',
    contact: '',
    baseUrl: '',
    host: '',
    port: '',
    notes: '',
    favorite: false,
    tags: [],
    customFields: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const entryB = { ...entryA, id: 'e-2', title: 'Beta', username: 'bob' };

  const invokeFn = async (cmd, args) => {
    if (cmd === 'cloud_vault_status') {
      return {
        initialized: true,
        unlocked,
        entryCount: unlocked ? 2 : null,
        idleLockMinutes: 5,
        lockOnHide: true,
        offlineOnly: false,
        hasConflict: false,
        remoteModifiedTime: null,
        localSnapshotCount: 0,
      };
    }
    if (cmd === 'cloud_vault_list_summaries') {
      return [
        { id: 'e-1', kind: 'website', title: 'Alpha', subtitleMasked: 'al***', favorite: false, tags: [] },
        { id: 'e-2', kind: 'website', title: 'Beta', subtitleMasked: 'bo***', favorite: false, tags: [] },
      ];
    }
    if (cmd === 'cloud_vault_get_entry') {
      fetchCount++;
      if (args.entryId === 'e-1') return entryA;
      return new Promise(resolve => { resolveEntryFetch = () => resolve(entryB); });
    }
    if (cmd === 'cloud_vault_lock') {
      unlocked = false;
      return {
        initialized: true,
        unlocked: false,
        entryCount: null,
        idleLockMinutes: 5,
        lockOnHide: true,
        offlineOnly: false,
        hasConflict: false,
        remoteModifiedTime: null,
        localSnapshotCount: 0,
      };
    }
    return null;
  };

  const container = env.makeEl('section', 'cloudSecretsPane');
  env.body.append(container);
  const ctrl = initCloudSecrets({
    container,
    nativeWindows: true,
    isConnected: () => true,
    onNavigateConnect: () => {},
    invokeFn,
  });
  try {
    ctrl.refresh();
    await tick();
    await tick();

    const cards = container.querySelectorAll('.cvCard');
    assert.equal(cards.length, 2);

    // Right-click Beta card (not currently activeEntry, so it triggers async cloud_vault_get_entry)
    cards[1].dispatchEvent(env.createEvent('contextmenu', cards[1], { bubbles: true, clientX: 50, clientY: 50 }));
    const editItem = env.body.querySelectorAll('.trove-ctx-item').find(b => b.dataset.menuItemId === 'cv-card-edit');
    assert.ok(editItem);
    editItem.click();
    await tick();
    assert.ok(resolveEntryFetch, 'expected in-flight loadEntryById IPC for Beta');

    // Lock vault BEFORE IPC resolves!
    ctrl.lockNow();
    await tick();
    assert.equal(ctrl.isUnlocked(), false);

    // Now resolve the stale IPC response
    resolveEntryFetch();
    await tick();
    await tick();

    // Unlocked view must remain completely wiped & hidden (no leaked editor form or clipboard write)
    const unlockedShell = container.querySelector('.cvShell');
    assert.equal(unlockedShell.hidden, true);
    assert.equal(unlockedShell.children.length, 0, 'stale async edit callback must NOT render decrypted entry after lock');
    assert.equal(plainClipboardWrites, 0);
    assert.ok(fetchCount >= 2);
  } finally {
    ctrl.dispose();
  }
});

test('auto-close lifecycle closes on external pointerdown/scroll/resize/blur/visibilitychange but preserves internal menu scroll', t => {
  const env = createDomEnv();
  installMockGlobals(t, env);

  const opener = env.makeEl('button', 'opener');
  const outside = env.makeEl('div', 'outside');
  env.body.append(opener, outside);

  const openOne = () => openContextMenu([{ id: 'x', label: '测试项', onSelect: () => {} }], { x: 40, y: 40, opener, target: opener });

  // Internal scroll inside .trove-ctx-menu MUST keep menu open
  openOne();
  const menuEl = env.body.querySelector('.trove-ctx-menu');
  env.win.dispatchWin('scroll', env.createEvent('scroll', menuEl));
  assert.equal(isContextMenuOpen(), true, 'scrolling inside menu must not close menu');

  // External scroll MUST close menu
  env.win.dispatchWin('scroll', env.createEvent('scroll', outside));
  assert.equal(isContextMenuOpen(), false, 'external scroll must close menu');

  // External pointerdown MUST close menu
  openOne();
  env.doc.dispatchDoc('pointerdown', env.createEvent('pointerdown', outside));
  assert.equal(isContextMenuOpen(), false, 'external pointerdown must close menu');

  // Resize / blur / visibilitychange(hidden) MUST close menu
  openOne();
  env.win.dispatchWin('resize', env.createEvent('resize', env.win));
  assert.equal(isContextMenuOpen(), false);

  openOne();
  env.win.dispatchWin('blur', env.createEvent('blur', env.win));
  assert.equal(isContextMenuOpen(), false);

  openOne();
  env.doc.hidden = true;
  env.doc.dispatchDoc('visibilitychange', env.createEvent('visibilitychange', env.doc));
  assert.equal(isContextMenuOpen(), false);
});

test('C4 Cloud Secrets editor respects trove:context-paste for multiline URL and .env API key assignment', async t => {
  const env = createDomEnv();
  installMockGlobals(t, env, {
    async writeText() {},
    async readText() { return ''; },
  });

  const container = env.makeEl('section', 'cloudSecretsPane');
  env.body.append(container);
  const storeMap = new Map();
  const ctrl = initCloudSecrets({
    container,
    nativeWindows: false,
    isConnected: () => true,
    onNavigateConnect: () => {},
    storage: {
      getItem: k => storeMap.get(k) ?? null,
      setItem: (k, v) => storeMap.set(k, v),
    },
  });
  try {
    await tick();

    // Preview store starts locked (initialized=true in preview): submit lock form to unlock
    const lockForm = container.querySelector('.cvLockForm');
    const lockInputs = lockForm.querySelectorAll('input');
    lockInputs[0].value = 'preview-master-123';
    if (lockInputs[1]) lockInputs[1].value = 'preview-master-123';
    lockForm.dispatchEvent(env.createEvent('submit', lockForm));
    await tick();

    // Click "+ 存入新密钥" (primary .cvIconBtn)
    const addBtn = container.querySelector('.cvIconBtn');
    assert.ok(addBtn);
    addBtn.click();
    await tick();

    const urlInput = container.querySelectorAll('input').find(i => i.placeholder === 'https://...');
    assert.ok(urlInput, 'expected website URL input');
    const titleInput = container.querySelectorAll('input').find(i => String(i.placeholder || '').includes('GitHub'));
    assert.ok(titleInput, 'expected title input');

    // Dispatch trove:context-paste with multiline payload -> must parse URL cleanly without concatenating lines!
    const multiEv = new CustomEvent('trove:context-paste', {
      detail: { text: 'https://cloud.example.org/login\nuser: demo@example.org\npass: s3cr3t!' },
      cancelable: true,
    });
    urlInput.dispatchEvent(multiEv);
    assert.equal(multiEv.defaultPrevented, true, 'multiline URL context-paste must be intercepted');
    assert.equal(urlInput.value, 'https://cloud.example.org/login');
    assert.equal(titleInput.value.toLowerCase(), 'cloud');

    // Switch to api_key kind and verify .env KEY=VALUE trove:context-paste works
    const apiKeyKindBtn = container.querySelectorAll('.cvKindTile')[1];
    assert.ok(apiKeyKindBtn);
    apiKeyKindBtn.click();
    await tick();
    const editorForm = container.querySelector('.cvEditorForm');
    assert.ok(editorForm);
    const apiPwInput = editorForm.querySelectorAll('input').find(i => i.dataset.sensitiveInput === 'true');
    assert.ok(apiPwInput, 'expected sensitive API key input');
    apiPwInput.value = '';
    const envEv = new CustomEvent('trove:context-paste', {
      detail: { text: 'DEEPSEEK_API_KEY=sk-trove-demo-987654321' },
      cancelable: true,
    });
    apiPwInput.dispatchEvent(envEv);
    assert.equal(envEv.defaultPrevented, true, 'API key .env context-paste must be intercepted');
    assert.equal(apiPwInput.value, 'sk-trove-demo-987654321');

    // Check note-kind sensitive textarea marks data-sensitive-input="true"
    const noteKindBtn = container.querySelectorAll('.cvKindTile')[3];
    assert.ok(noteKindBtn);
    noteKindBtn.click();
    await tick();
    const noteArea = container.querySelector('textarea');
    assert.ok(noteArea);
    assert.equal(noteArea.dataset.sensitiveInput, 'true', 'note-kind notesArea must set data-sensitive-input="true"');
  } finally {
    ctrl.dispose();
  }
});

test('C8, C10, C11 static architecture, brand docs, and chunk isolation guardrails', () => {
  const ctxSrc = readFileSync(new URL('../src/contextMenu.ts', import.meta.url), 'utf8');
  const viteCfg = readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8');
  const stylesCss = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const wbCss = readFileSync(new URL('../src/workbench.css', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const mainTs = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');

  // P1-1 WCAG AA dark-theme danger hover token across all 4 themes + currentColor icon
  assert.equal((stylesCss.match(/--ov-danger-hover:/g) || []).length, 4);
  assert.match(wbCss, /\.trove-ctx-item\.danger\s+\.trove-ctx-ico\s*\{\s*color:\s*currentColor;\s*\}/);
  assert.match(wbCss, /\.trove-ctx-item\.danger:is\(:hover,\s*:focus-visible\)\s*\{[^}]*color:\s*var\(--ov-danger-hover\);/);

  // contextMenu.ts in shared-core and zero reverse imports of heavy modules
  assert.match(viteCfg, /safeUrl\|contextMenu\)\\\.ts/);
  assert.doesNotMatch(ctxSrc, /from\s+['"]\.\/(chat|news|trending|cloud|markdown|noteMarkdown|updater|previewSimulator)/);
  // Zero Emoji icons in contextMenu.ts
  assert.doesNotMatch(ctxSrc, /[\u{1F300}-\u{1FAFF}]/u);

  // CSS hygiene: .trove-ctx-menu in scrollbar whitelist, no legacy .ctx-menu, no #capsuleMenu/#trayMenu in HTML
  assert.ok(wbCss.includes('.trove-ctx-menu'));
  assert.doesNotMatch(wbCss, /\.ctx-menu\s*\{/);
  assert.doesNotMatch(html, /id="capsuleMenu"|id="trayMenu"/);
  for (const id of ['aiKey', 'cloudClientSecret', 'cloudVaultCurPw', 'cloudVaultNewPw', 'cloudVaultConfirmPw']) {
    assert.match(html, new RegExp(`id="${id}"[^>]*data-sensitive-input="true"`), `${id} must declare data-sensitive-input="true"`);
  }

  // C8: edge-capsule keyboard trigger invokes open_capsule_menu with fromKeyboard: true
  assert.match(mainTs, /invoke\('open_capsule_menu',\s*\{\s*fromKeyboard:\s*true\s*\}\)/);
  // C2 & C3: Quick Chat installs contextMenu before Escape handler & integrates contextMenuMinHeight in syncHeight
  assert.match(mainTs, /contextMenuMinHeight/);
  assert.match(mainTs, /if\s*\(isContextMenuOpen\(\)\)\s*return;/);

  // C9–C11: TROVE docs & 120x120 PNG logo compliance
  const docsIndex = readFileSync(new URL('../../docs/index.html', import.meta.url), 'utf8');
  const docsPrivacy = readFileSync(new URL('../../docs/privacy.html', import.meta.url), 'utf8');
  const docsTerms = readFileSync(new URL('../../docs/terms.html', import.meta.url), 'utf8');
  assert.equal(existsSync(new URL('../../docs/assets/trove-oauth-logo-120x120.png', import.meta.url)), true);
  assert.equal(existsSync(new URL('../../docs/CNAME', import.meta.url)), false, 'must NOT create placeholder docs/CNAME');

  for (const [name, docHtml] of [['index', docsIndex], ['privacy', docsPrivacy], ['terms', docsTerms]]) {
    assert.match(docHtml, /TROVE/, `${name}.html must carry TROVE branding`);
    assert.doesNotMatch(docHtml, /JARVIS Desktop/i, `${name}.html must not mention legacy JARVIS Desktop brand`);
    assert.doesNotMatch(docHtml, /SongChengMing1\/jarvis-desktop/i, `${name}.html must point to SongChengMing1/TROVE`);
    assert.doesNotMatch(docHtml, /songchengming1\.github\.io\/jarvis-desktop/i, `${name}.html must use relative links`);
    assert.doesNotMatch(docHtml, /drive\.readonly/i, `${name}.html must not disclose removed drive.readonly scope`);
    assert.match(docHtml, /\.\/assets\/trove-oauth-logo-120x120\.png/, `${name}.html must reference relative 120x120 TROVE logo`);
  }
  assert.match(docsIndex, /<meta name="google-site-verification" content="qcXltW58EPYd1uMTSq5PrwwiiEMXffmUXy55DdRGFa4"\s*\/>/);
  assert.match(docsIndex, /<h1>TROVE<\/h1>/);
  assert.match(docsIndex, /href="\.\/privacy\.html"/);
  assert.match(docsIndex, /backward-compatible folder name/);
  assert.match(docsPrivacy, /https:\/\/www\.googleapis\.com\/auth\/drive\.file/);
  assert.match(docsPrivacy, /https:\/\/www\.googleapis\.com\/auth\/userinfo\.email/);
  assert.match(docsPrivacy, /Limited Use/i);
  assert.match(docsPrivacy, /backward-compatible folder name/);
  assert.match(docsPrivacy, /class="table-wrap"/);
  assert.match(docsPrivacy, /width="36" height="36"/);
  assert.match(docsTerms, /width="36" height="36"/);
  assert.doesNotMatch(docsTerms, /Wikipedia|Wikidata|OpenAlex/i);
  for (const docHtml of [docsIndex, docsPrivacy, docsTerms]) {
    assert.match(docHtml, /:focus-visible/);
  }
});
