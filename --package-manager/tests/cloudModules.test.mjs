import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  FOCUS_REFRESH_COOLDOWN_MS,
  PREVIEW_FILES_ROOT_ID,
  driveFileParentFolderUrl,
  driveFolderWebUrl,
  driveItemOpenUrl,
  getPreviewFilesDataset,
  initCloudFiles,
  normalizeCloudFilesListing,
  resolveFileParentFolderId,
  sanitizeDriveFolderId,
  sortDriveItems,
} from '../src/cloudFiles.ts';
import {
  PreviewVaultStore,
  PASSPHRASE_WORDS,
  classifySecretGroups,
  estimateEntropyBits,
  formatServerConnectCommand,
  formatUserFacingVaultError,
  generatePassphrase,
  generateRandomPassword,
  inferTitleFromUrl,
  maskAccountHint,
  parseEnvSecretAssignment,
  parseMultilineSecretPaste,
  parseSmartPaste,
  secureRandomInt,
  validateSafeHttpUrl,
} from '../src/cloudSecretsState.ts';
import {
  initCloudSecrets,
  initVaultMasterPasswordSettings,
} from '../src/cloudSecrets.ts';

function createMockDom() {
  class MockClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    syncFromString(str) {
      this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    add(...tokens) {
      tokens.forEach(t => t && this.set.add(t));
    }
    remove(...tokens) {
      tokens.forEach(t => this.set.delete(t));
    }
    toggle(token, force) {
      if (force === undefined) {
        if (this.set.has(token)) {
          this.set.delete(token);
          return false;
        }
        this.set.add(token);
        return true;
      }
      if (force) this.set.add(token);
      else this.set.delete(token);
      return Boolean(force);
    }
    contains(token) {
      return this.set.has(token);
    }
    toString() {
      return [...this.set].join(' ');
    }
  }

  class MockElement {
    constructor(tagName) {
      this.tagName = tagName.toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.dataset = {};
      this.listeners = new Map();
      this.classList = new MockClassList(this);
      this._textContent = '';
      this._innerHTML = '';
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this.title = '';
      this.placeholder = '';
      this.type = '';
      this.focused = false;
      this.scrollTop = 0;
    }
    get id() {
      return this.attributes.get('id') ?? '';
    }
    set id(val) {
      this.attributes.set('id', String(val ?? ''));
    }
    get className() {
      return this.classList.toString();
    }
    get parentElement() {
      return this.parentNode;
    }
    set className(val) {
      this.classList.syncFromString(val);
    }
    get textContent() {
      if (this.children.length) return this.children.map(c => c.textContent).join('');
      return this._textContent;
    }
    set textContent(val) {
      this.children = [];
      this._innerHTML = '';
      this._textContent = String(val ?? '');
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(val) {
      this.children = [];
      this._textContent = String(val ?? '').replace(/<[^>]+>/g, '');
      this._innerHTML = String(val ?? '');
    }
    append(...nodes) {
      for (const node of nodes) {
        if (node === null || node === undefined) continue;
        if (typeof node === 'string') {
          const textNode = new MockElement('#TEXT');
          textNode._textContent = node;
          textNode.parentNode = this;
          this.children.push(textNode);
          continue;
        }
        node.parentNode = this;
        this.children.push(node);
      }
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[key] = String(v);
      }
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(event) {
      const type = event.type;
      const handlers = this.listeners.get(type) ?? [];
      for (const fn of [...handlers]) fn(event);
      return true;
    }
    focus() {
      this.focused = true;
    }
    select() {}
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    dispatch(type, extra = {}) {
      if (type === 'click' && this.disabled) return;
      let stopped = false;
      const event = {
        type,
        target: this,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          stopped = true;
        },
        ...extra,
      };
      let cur = this;
      while (cur) {
        const handlers = cur.listeners.get(type) ?? [];
        for (const fn of handlers) fn(event);
        if (stopped) break;
        cur = cur.parentNode;
      }
    }
    querySelectorAll(selector) {
      const segments = selector.trim().split(/\s+/).filter(Boolean);
      if (!segments.length) return [];
      const findWithin = (root, seg) => {
        const hits = [];
        const walk = node => {
          for (const child of node.children) {
            if (matchesSimpleSelector(child, seg)) hits.push(child);
            walk(child);
          }
        };
        walk(root);
        return hits;
      };
      let current = [this];
      for (const seg of segments) {
        const next = [];
        for (const el of current) {
          for (const hit of findWithin(el, seg)) {
            if (!next.includes(hit)) next.push(hit);
          }
        }
        current = next;
      }
      return current;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }

  function matchesSimpleSelector(el, selector) {
    if (!selector) return false;
    const parts = selector.trim().split(/(?=[.#])/);
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith('.')) {
        if (!el.classList.contains(part.slice(1))) return false;
      } else if (part.startsWith('#')) {
        if (el.attributes.get('id') !== part.slice(1)) return false;
      } else {
        if (el.tagName !== part.toUpperCase()) return false;
      }
    }
    return true;
  }

  const docListeners = new Map();
  const byId = new Map();
  return {
    MockElement,
    byId,
    document: {
      createElement(tag) {
        return new MockElement(tag);
      },
      createTextNode(text) {
        const el = new MockElement('#TEXT');
        el._textContent = String(text ?? '');
        return el;
      },
      createDocumentFragment() {
        return new MockElement('#FRAGMENT');
      },
      getElementById(id) {
        return byId.get(id) ?? null;
      },
      querySelectorAll() {
        return [];
      },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn);
      },
    },
  };
}

function memoryStorage() {
  const map = new Map();
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
  };
}

test('maskAccountHint obscures usernames, emails, and preserves URL hosts', () => {
  assert.equal(maskAccountHint('commander@gmail.com'), 'c***@gmail.com');
  assert.equal(maskAccountHint('a@b.com'), '*@b.com');
  assert.equal(maskAccountHint('https://api.deepseek.com/v1/chat'), 'api.deepseek.com');
  assert.equal(maskAccountHint(''), '—');
  assert.equal(maskAccountHint('root'), 'r***t');
});

test('classifySecretGroups tags letter/digit/symbol and inserts 4-char visual breaks only', () => {
  const raw = 'Ab1!Cd2@Z';
  const tokens = classifySecretGroups(raw);
  assert.equal(tokens.map(t => t.char).join(''), raw);
  assert.deepEqual(
    tokens.map(t => t.kind),
    ['letter', 'letter', 'digit', 'symbol', 'letter', 'letter', 'digit', 'symbol', 'letter'],
  );
  assert.equal(tokens[0].groupBreak, false);
  assert.equal(tokens[4].groupBreak, true);
  assert.equal(tokens[8].groupBreak, true);
});

test('formatServerConnectCommand omits -p for default port 22 and includes custom port', () => {
  assert.equal(formatServerConnectCommand({ username: 'root', host: '10.0.0.1', port: '22' }), 'ssh root@10.0.0.1');
  assert.equal(formatServerConnectCommand({ username: 'admin', host: 'nas.local', port: '2222' }), 'ssh admin@nas.local -p 2222');
  assert.equal(formatServerConnectCommand({ username: '', host: 'example.com', port: '' }), 'ssh example.com');
  assert.equal(formatServerConnectCommand({ username: 'root', host: '', port: '22' }), '');
});

test('password generator supports random, avoid-ambiguous, passphrase, and entropy estimation', () => {
  const pw = generateRandomPassword({
    length: 24,
    uppercase: true,
    lowercase: true,
    digits: true,
    symbols: true,
    avoidAmbiguous: true,
  });
  assert.equal(pw.length, 24);
  assert.doesNotMatch(pw, /[OI01l]/);
  assert.ok(estimateEntropyBits(pw) >= 90);

  const phrase = generatePassphrase(4);
  assert.match(phrase, /^[a-z]+-[a-z]+-[a-z]+-[a-z]+-\d{2}$/);
  assert.equal(estimateEntropyBits(''), 0);
});

test('parseSmartPaste handles full URLs, multiline pastes, and strict KEY=VALUE snippets', () => {
  assert.deepEqual(parseSmartPaste('https://github.com/login', 'website'), {
    title: 'Github',
    url: 'https://github.com/login',
  });
  assert.deepEqual(parseSmartPaste('https://ikuuu.win/auth/login', 'website'), {
    title: 'Ikuuu',
    url: 'https://ikuuu.win/auth/login',
  });
  assert.deepEqual(parseSmartPaste('OPENAI_API_KEY="sk-test123="', 'api_key'), {
    title: 'OPENAI',
    password: 'sk-test123=',
  });
  assert.deepEqual(parseSmartPaste('https://api.deepseek.com/v1', 'api_key'), {
    title: 'Deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
  });
  // Base64 keys containing '=' / '==' must NOT be misparsed as KEY=VALUE assignments
  assert.equal(parseEnvSecretAssignment('QWxhZGRpbjpvcGVuIHNlc2FtZQ=='), null);
  assert.equal(parseEnvSecretAssignment('token_abc123='), null);
  assert.equal(parseEnvSecretAssignment('KEY==='), null);
  // Dangerous schemes must never have https:// prepended
  assert.deepEqual(parseSmartPaste('javascript:alert(1)', 'website'), {});
  assert.deepEqual(parseSmartPaste('file:///C:/Windows/win.ini', 'website'), {});
  assert.deepEqual(parseSmartPaste('data:text/html,hi', 'website'), {});
  // IP addresses skip bogus numeric title like "192"
  assert.equal(inferTitleFromUrl('http://192.168.1.88:5000/login'), '');
  // Multiline structured pastes preserve full URL and split account/password cleanly
  assert.deepEqual(
    parseMultilineSecretPaste('https://ikuuu.win/auth/login\nalice@example.com\nSec#1234', 'website'),
    {
      title: 'Ikuuu',
      url: 'https://ikuuu.win/auth/login',
      username: 'alice@example.com',
      password: 'Sec#1234',
    },
  );
  assert.deepEqual(
    parseMultilineSecretPaste('网址：https://panel.example.com:8443/v2?next=%2Fhome#top\n账号：admin\n密码：P@ss==', 'website'),
    {
      title: 'Panel',
      url: 'https://panel.example.com:8443/v2?next=%2Fhome#top',
      username: 'admin',
      password: 'P@ss==',
    },
  );
  assert.equal(parseMultilineSecretPaste('just line one\njust line two', 'website'), null);
});

test('PreviewVaultStore handles init, lock, unlock, CRUD, and master password change', () => {
  const store = new PreviewVaultStore(memoryStorage());
  assert.equal(store.status().initialized, false);
  assert.equal(store.status().unlocked, false);

  const initSt = store.init('master-123');
  assert.equal(initSt.initialized, true);
  assert.equal(initSt.unlocked, true);
  assert.ok((initSt.entryCount ?? 0) >= 3);

  const created = store.upsert({
    kind: 'api_key',
    title: 'Claude',
    url: '',
    username: '',
    password: 'sk-ant-demo-value',
    contact: '',
    baseUrl: 'https://api.anthropic.com',
    host: '',
    port: '',
    notes: '',
    tags: ['ai'],
    favorite: false,
    customFields: [],
  });
  assert.equal(created.summary.title, 'Claude');
  assert.equal('password' in created.summary, false);

  const loaded = store.getEntry(created.summary.id);
  assert.equal(loaded.password, 'sk-ant-demo-value');

  store.lock();
  assert.equal(store.status().unlocked, false);
  assert.throws(() => store.listSummaries(), /锁定/);
  assert.throws(() => store.changeMasterPassword('master-123', 'new-master-456'), /锁定/);
  assert.throws(() => store.unlock('wrong-pass'), /错误/);

  store.unlock('master-123');
  store.changeMasterPassword('master-123', 'new-master-456');
  store.lock();
  assert.throws(() => store.unlock('master-123'));
  assert.equal(store.unlock('new-master-456').unlocked, true);

  store.delete(created.summary.id);
  assert.equal(store.listSummaries().some(s => s.id === created.summary.id), false);
});

test('Cloud Files Drive folder URL & parent resolution works at root and nested depths', () => {
  assert.equal(sanitizeDriveFolderId('  1AbC_def-987  '), '1AbC_def-987');
  assert.equal(sanitizeDriveFolderId(''), null);
  assert.equal(sanitizeDriveFolderId('../bad'), null);
  assert.equal(sanitizeDriveFolderId('id?x=1'), null);

  assert.equal(
    driveFolderWebUrl('folder-root-files'),
    'https://drive.google.com/drive/folders/folder-root-files',
  );
  assert.equal(driveFolderWebUrl('bad/id'), null);

  // Root file with explicit parent
  const rootFile = {
    id: 'file-root-1',
    name: 'Trove-云匣规格.pdf',
    mimeType: 'application/pdf',
    isFolder: false,
    size: 1024,
    modifiedTime: '2026-12-24T08:00:00Z',
    parents: ['folder-root-files'],
    webViewLink: 'https://drive.google.com/file/d/file-root-1/view',
  };
  assert.equal(
    driveFileParentFolderUrl(rootFile, 'folder-root-files'),
    'https://drive.google.com/drive/folders/folder-root-files',
  );
  assert.equal(
    driveItemOpenUrl(rootFile, 'folder-root-files'),
    'https://drive.google.com/drive/folders/folder-root-files',
  );

  // Root file when Drive omitted parents -> falls back to currentFolderId / filesRootId
  const rootFileMissingParents = { ...rootFile, parents: [] };
  assert.equal(resolveFileParentFolderId(rootFileMissingParents, 'folder-root-files'), 'folder-root-files');
  assert.equal(
    driveFileParentFolderUrl(rootFileMissingParents, null, 'folder-root-files'),
    'https://drive.google.com/drive/folders/folder-root-files',
  );

  // Nested file -> opens containing subfolder, NEVER file preview webViewLink
  const nestedFile = {
    ...rootFile,
    id: 'file-ppt-01',
    name: '01.pptx',
    parents: ['folder-ppt-33'],
    webViewLink: 'https://drive.google.com/file/d/file-ppt-01/view',
  };
  assert.equal(
    driveItemOpenUrl(nestedFile, 'folder-ppt-33', 'folder-root-files'),
    'https://drive.google.com/drive/folders/folder-ppt-33',
  );

  // Folder -> opens its own folder ID
  const folderItem = {
    ...rootFile,
    id: 'folder-ppt',
    name: 'PPT模板',
    isFolder: true,
    parents: ['folder-root-files'],
  };
  assert.equal(
    driveItemOpenUrl(folderItem, 'folder-root-files'),
    'https://drive.google.com/drive/folders/folder-ppt',
  );
});

test('normalizeCloudFilesListing handles new listing contract, empty root, and legacy arrays', () => {
  const emptyRoot = normalizeCloudFilesListing({
    currentFolderId: 'drive-root-files-id',
    filesRootId: 'drive-root-files-id',
    items: [],
  });
  assert.equal(emptyRoot.currentFolderId, 'drive-root-files-id');
  assert.equal(emptyRoot.filesRootId, 'drive-root-files-id');
  assert.deepEqual(emptyRoot.items, []);

  const legacy = normalizeCloudFilesListing([
    {
      id: 'f1',
      name: 'demo.pdf',
      mimeType: 'application/pdf',
      isFolder: false,
      size: 100,
      modifiedTime: null,
      parents: ['inferred-root-id'],
    },
  ]);
  assert.equal(legacy.currentFolderId, 'inferred-root-id');
  assert.equal(legacy.filesRootId, 'inferred-root-id');
  assert.equal(legacy.items.length, 1);

  const sorted = sortDriveItems(
    [
      { id: '2', name: '10.pptx', mimeType: '', isFolder: false, size: 500, modifiedTime: '2026-12-24T08:00:00Z', parents: [] },
      { id: '1', name: '2.pptx', mimeType: '', isFolder: false, size: 2000, modifiedTime: '2026-12-24T09:00:00Z', parents: [] },
      { id: 'd1', name: '目录A', mimeType: '', isFolder: true, size: 0, modifiedTime: '2026-12-20T00:00:00Z', parents: [] },
    ],
    'name',
    'asc',
  );
  assert.deepEqual(sorted.map(i => i.name), ['目录A', '2.pptx', '10.pptx']);

  const bySizeDesc = sortDriveItems(sorted, 'size', 'desc');
  assert.deepEqual(bySizeDesc.map(i => i.name), ['目录A', '2.pptx', '10.pptx']);
});

test('initCloudFiles preview mode supports read-only browsing, folder drill-in, and Drive parent-folder jumps', async () => {
  const mock = createMockDom();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const openedUrls = [];
  const toasts = [];
  const windowListeners = new Map();
  let fakeNow = 1_000_000;
  const realDateNow = Date.now;
  Date.now = () => fakeNow;
  globalThis.document = mock.document;
  globalThis.window = {
    open(url, target, features) {
      openedUrls.push({ url, target, features });
      return null;
    },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
  };

  try {
    let connected = false;
    let countChangeCalls = 0;
    const dialogHost = mock.document.createElement('div');
    const container = mock.document.createElement('div');
    dialogHost.append(container);
    const ctrl = initCloudFiles({
      container,
      nativeWindows: false,
      isConnected: () => connected,
      onNavigateConnect() {},
      onCountChange() {
        countChangeCalls++;
      },
      onToast(message, title) {
        toasts.push({ message, title });
      },
    });

    const gate = container.querySelector('.cloudGate');
    const explorer = container.querySelector('.cloudView');
    assert.equal(gate.hidden, false);
    assert.equal(explorer.hidden, true);

    connected = true;
    ctrl.refresh();
    await Promise.resolve();

    assert.equal(gate.hidden, true);
    assert.equal(explorer.hidden, false);

    // No retired write controls exist in DOM
    assert.equal(container.querySelector('.cfUploadWrap'), null);
    assert.equal(container.querySelector('.cfUploadPop'), null);
    assert.equal(container.querySelector('.cfProgress'), null);
    assert.equal(container.querySelector('.cfInlinePrompt'), null);

    // Toolbar "在 Drive 中打开" opens root Files folder
    const toolbarOpenBtn = container.querySelector('.cfDriveToolbarBtn');
    assert.ok(toolbarOpenBtn);
    assert.equal(toolbarOpenBtn.disabled, false);
    toolbarOpenBtn.dispatch('click');
    assert.equal(
      openedUrls.at(-1).url,
      `https://drive.google.com/drive/folders/${PREVIEW_FILES_ROOT_ID}`,
    );
    assert.equal(openedUrls.at(-1).features, 'noopener,noreferrer');

    // Clicking a root file opens root Files folder (parent), never /file/d/
    const rootFileBtn = container
      .querySelectorAll('.cfRowMain')
      .find(btn => btn.textContent.includes('Trove-云匣规格.pdf'));
    assert.ok(rootFileBtn);
    rootFileBtn.dispatch('click');
    assert.equal(
      openedUrls.at(-1).url,
      `https://drive.google.com/drive/folders/${PREVIEW_FILES_ROOT_ID}`,
    );

    // Clicking a folder's "在 Drive 中打开" opens that folder without drilling in
    const pptRow = container
      .querySelectorAll('.cfRow')
      .find(row => row.textContent.includes('PPT模板'));
    assert.ok(pptRow);
    const pptDriveBtn = pptRow.querySelector('.cfDriveBtn');
    assert.ok(pptDriveBtn);
    pptDriveBtn.dispatch('click');
    assert.equal(openedUrls.at(-1).url, 'https://drive.google.com/drive/folders/pf-dir-ppt');
    assert.equal(container.querySelectorAll('.cfCrumbs button').length, 1);

    // Single-clicking the folder row drills into PPT模板 -> 33套精选PPT模板
    pptRow.querySelector('.cfRowMain').dispatch('click');
    await Promise.resolve();
    assert.deepEqual(
      container.querySelectorAll('.cfCrumbs button').map(b => b.textContent),
      ['Files', 'PPT模板'],
    );

    const subRow = container
      .querySelectorAll('.cfRow')
      .find(row => row.textContent.includes('33套精选PPT模板'));
    assert.ok(subRow);
    subRow.querySelector('.cfRowMain').dispatch('click');
    await Promise.resolve();
    assert.deepEqual(
      container.querySelectorAll('.cfCrumbs button').map(b => b.textContent),
      ['Files', 'PPT模板', '33套精选PPT模板'],
    );

    // Clicking nested file 01.pptx opens its containing subfolder pf-dir-ppt-33
    const pptFileRow = container
      .querySelectorAll('.cfRow')
      .find(row => row.textContent.includes('01.pptx'));
    assert.ok(pptFileRow);
    pptFileRow.querySelector('.cfRowMain').dispatch('click');
    assert.equal(openedUrls.at(-1).url, 'https://drive.google.com/drive/folders/pf-dir-ppt-33');

    // Sort headers have clear titles/aria-labels and no orphan ARIA table roles
    const head = container.querySelector('.cfHead');
    assert.ok(head);
    assert.equal(head.getAttribute('role'), null);
    const sortBtns = container.querySelectorAll('.cfSortBtn');
    assert.equal(sortBtns.length, 3);
    assert.equal(sortBtns[0].title, '按名称排序');
    assert.equal(sortBtns[0].getAttribute('aria-sort'), null);
    assert.match(sortBtns[0].getAttribute('aria-label') ?? '', /按名称排序/);

    // Filter with no matches renders 清除筛选 button (after 120ms debounce)
    const searchInput = container.querySelector('.cfSearch');
    searchInput.value = 'does-not-exist';
    searchInput.dispatch('input');
    await new Promise(resolve => setTimeout(resolve, 140));
    assert.ok(container.querySelector('.cfEmpty')?.textContent.includes('无匹配文件'));
    const clearBtn = container.querySelectorAll('.cfEmpty button').find(b => b.textContent === '清除筛选');
    assert.ok(clearBtn);
    clearBtn.dispatch('click');
    assert.equal(searchInput.value, '');
    assert.ok(container.querySelectorAll('.cfRow').length >= 3);

    // Disconnecting clears stale filter text and resets back to root Files on reconnect
    searchInput.value = '01';
    searchInput.dispatch('input');
    connected = false;
    ctrl.refresh();
    await Promise.resolve();
    assert.equal(searchInput.value, '');
    connected = true;
    ctrl.refresh();
    await Promise.resolve();
    assert.deepEqual(
      container.querySelectorAll('.cfCrumbs button').map(b => b.textContent),
      ['Files'],
    );

    // Focus auto-refresh: throttled within cooldown, skipped when ancestor hidden, fires after cooldown, cleaned up on dispose
    const fireFocus = () => {
      for (const fn of windowListeners.get('focus') ?? []) fn();
    };
    const beforeThrottle = countChangeCalls;
    fakeNow += FOCUS_REFRESH_COOLDOWN_MS - 100;
    fireFocus();
    await Promise.resolve();
    assert.equal(countChangeCalls, beforeThrottle);

    dialogHost.hidden = true;
    fakeNow += FOCUS_REFRESH_COOLDOWN_MS + 500;
    fireFocus();
    await Promise.resolve();
    assert.equal(countChangeCalls, beforeThrottle);

    dialogHost.hidden = false;
    fireFocus();
    await Promise.resolve();
    assert.equal(countChangeCalls, beforeThrottle + 1);

    ctrl.dispose();
    assert.equal(windowListeners.get('focus')?.size ?? 0, 0);
  } finally {
    Date.now = realDateNow;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('bundle hygiene and excluded scope guardrails hold', () => {
  const mainTs = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(mainTs, /^import .*(cloudVault|cloudFiles|cloudNotes|cloudSecrets)/m);
  assert.match(mainTs, /import\('\.\/cloudVault'\)/);

  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(cssWithoutComments, /backdrop-filter/);

  // Ensure explicitly excluded features were NOT introduced in Secrets module.
  const secretsTs = readFileSync(new URL('../src/cloudSecrets.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(secretsTs, /totp|2FA|Windows Hello|弱密码|重复密码|即将过期/i);
  const vaultTs = readFileSync(new URL('../src/cloudVault.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(vaultTs, /visibility === 'paused'[\s\S]*?lockNow/);
  assert.doesNotMatch(vaultTs, /云匣 · ONLINE|手动填写 ▾|收起填写 ▴/);
  assert.match(vaultTs, /aria-expanded/);

  // Ensure Cloud Files is strictly read-only with Google Drive parent-folder delegation
  // and has no retired upload/download/rename/trash/create-folder/drag-drop write UI.
  const filesTs = readFileSync(new URL('../src/cloudFiles.ts', import.meta.url), 'utf8');
  assert.match(filesTs, /driveFileParentFolderUrl/);
  assert.match(filesTs, /driveFolderWebUrl/);
  assert.match(filesTs, /openSafeExternalUrl/);
  assert.match(filesTs, /cloud_list_files/);
  assert.match(filesTs, /在 Drive 中打开/);
  assert.match(filesTs, /在 Google Drive 所在文件夹中查看/);
  assert.doesNotMatch(
    filesTs,
    /cloud_create_folder|cloud_rename_item|cloud_trash_item|cloud_cancel_transfer|cloud_pick_and_upload_files|cloud_pick_and_upload_folder|cloud_upload_local_paths|cloud_upload_dropped_file|cloud_download_file|cloud_reveal_local_file/,
  );
  assert.doesNotMatch(filesTs, /onDragDropEvent|webkitGetAsEntry|cfUploadPop|cfProgress|cfInlinePrompt|\/file\/d\/|drive\.readonly|drive\.file/);
  assert.ok(getPreviewFilesDataset().every(item => !item.name.startsWith('JARVIS-')));

  const cloudRs = readFileSync(new URL('../src-tauri/src/cloud.rs', import.meta.url), 'utf8');
  assert.match(cloudRs, /GOOGLE_OAUTH_SCOPES:\s*&str\s*=\s*\n?\s*"https:\/\/www\.googleapis\.com\/auth\/drive\.file https:\/\/www\.googleapis\.com\/auth\/userinfo\.email"/);
  assert.doesNotMatch(cloudRs, /GOOGLE_OAUTH_SCOPES[\s\S]{0,160}drive\.readonly/);

  const notesTs = readFileSync(new URL('../src/cloudNotes.ts', import.meta.url), 'utf8');
  assert.match(notesTs, /cloud_notes_upload_md_files/);
  assert.match(notesTs, /cnIconBtn/);
});

test('password vault toolbar omits master password change and Settings cloud section handles uninitialized, locked, unlocked, validation, dirty tracking, and preview/native parity', async () => {
  const mock = createMockDom();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = mock.document;
  globalThis.window = {
    setTimeout,
    clearTimeout,
    open() { return null; },
  };

  const registerEl = (tag, id, className = '') => {
    const el = mock.document.createElement(tag);
    el.id = id;
    if (className) el.className = className;
    mock.byId.set(id, el);
    return el;
  };

  const buildSettingsVaultDom = () => {
    mock.byId.clear();
    const settingsDialog = registerEl('dialog', 'settingsDialog');
    const uninitCard = registerEl('div', 'cloudVaultPwUninitialized', 'cloudVaultStateCard');
    const lockedCard = registerEl('div', 'cloudVaultPwLocked', 'cloudVaultStateCard locked');
    lockedCard.hidden = true;
    const goInitBtn = registerEl('button', 'cloudVaultGoInitBtn', 'h-btn primary');
    const goUnlockBtn = registerEl('button', 'cloudVaultGoUnlockBtn', 'h-btn primary');
    const pwForm = registerEl('form', 'cloudVaultPwForm', 'cloudVaultPwCard');
    pwForm.hidden = true;
    const curPw = registerEl('input', 'cloudVaultCurPw', 'hud-input');
    curPw.type = 'password';
    const newPw = registerEl('input', 'cloudVaultNewPw', 'hud-input');
    newPw.type = 'password';
    const confirmPw = registerEl('input', 'cloudVaultConfirmPw', 'hud-input');
    confirmPw.type = 'password';
    const mkToggle = targetId => {
      const btn = mock.document.createElement('button');
      btn.type = 'button';
      btn.className = 'icon-btn bordered lg cloudPwToggle';
      btn.setAttribute('data-target', targetId);
      btn.setAttribute('aria-pressed', 'false');
      return btn;
    };
    const curToggle = mkToggle('cloudVaultCurPw');
    const newToggle = mkToggle('cloudVaultNewPw');
    const confirmToggle = mkToggle('cloudVaultConfirmPw');
    const statusEl = registerEl('span', 'cloudVaultPwStatus', 'cloudInlineStatus');
    const saveBtn = registerEl('button', 'cloudVaultSavePwBtn', 'h-btn primary');
    saveBtn.textContent = '更新主密码';
    pwForm.append(curPw, curToggle, newPw, newToggle, confirmPw, confirmToggle, statusEl, saveBtn);
    uninitCard.append(goInitBtn);
    lockedCard.append(goUnlockBtn);
    settingsDialog.append(uninitCard, lockedCard, pwForm);
    return {
      settingsDialog,
      uninitCard,
      lockedCard,
      goInitBtn,
      goUnlockBtn,
      pwForm,
      curPw,
      newPw,
      confirmPw,
      curToggle,
      newToggle,
      confirmToggle,
      statusEl,
      saveBtn,
    };
  };

  try {
    // 1. Preview mode end-to-end: cloudSecrets + Settings master password card
    const dom = buildSettingsVaultDom();
    const secretsContainer = mock.document.createElement('div');
    const storage = memoryStorage();
    const toasts = [];
    const dirtyEvents = [];
    let navigateVaultClicks = 0;
    let vaultSettings = null;

    const secretsCtrl = initCloudSecrets({
      container: secretsContainer,
      nativeWindows: false,
      isConnected: () => true,
      onNavigateConnect() {},
      onStatusChange(next) {
        vaultSettings?.syncStatus(next);
      },
      onToast(message, title) {
        toasts.push({ message, title });
      },
      storage,
    });

    vaultSettings = initVaultMasterPasswordSettings({
      dialog: dom.settingsDialog,
      initialStatus: secretsCtrl.getStatus(),
      onNavigateVault() {
        navigateVaultClicks++;
      },
      onRefreshStatus: () => secretsCtrl.refresh(),
      onChangeMasterPassword: (cur, next) => secretsCtrl.changeMasterPassword(cur, next),
      onToast(message, title) {
        toasts.push({ message, title });
      },
      onDirtyChange(dirty) {
        dirtyEvents.push(dirty);
      },
    });

    // State a) Uninitialized
    assert.equal(dom.uninitCard.hidden, false);
    assert.equal(dom.lockedCard.hidden, true);
    assert.equal(dom.pwForm.hidden, true);
    dom.goInitBtn.dispatch('click');
    assert.equal(navigateVaultClicks, 1);

    // Initialize vault in cloudSecrets airlock form -> transitions to unlocked
    const lockForm = secretsContainer.querySelector('.cvLockForm');
    assert.ok(lockForm);
    const lockInputs = lockForm.querySelectorAll('input');
    lockInputs[0].value = 'alpha-123';
    lockInputs[1].value = 'alpha-123';
    lockForm.dispatch('submit');
    await Promise.resolve();
    await Promise.resolve();

    // Password vault detail view must NOT have "修改主密码" or empty preview more-menu
    assert.equal(secretsCtrl.isUnlocked(), true);
    assert.equal(secretsContainer.querySelector('.cvMore'), null);
    assert.equal(
      secretsContainer.querySelectorAll('button').some(b => b.textContent.includes('修改主密码')),
      false,
    );

    // Settings reactively switched to State c) Unlocked
    assert.equal(dom.uninitCard.hidden, true);
    assert.equal(dom.lockedCard.hidden, true);
    assert.equal(dom.pwForm.hidden, false);

    // Eye toggle reveals & hides password input cleanly
    dom.curToggle.dispatch('click');
    assert.equal(dom.curPw.type, 'text');
    assert.equal(dom.curToggle.getAttribute('aria-pressed'), 'true');
    assert.equal(dom.curToggle.classList.contains('active'), true);

    // Client-side validation: empty current password
    dom.pwForm.dispatch('submit');
    assert.equal(dom.statusEl.textContent, '请输入当前主密码');
    assert.equal(dom.statusEl.dataset.tone, 'warn');

    // Client-side validation: short new password (< 6 chars)
    dom.curPw.value = 'alpha-123';
    dom.curPw.dispatch('input');
    assert.equal(vaultSettings.isDirty(), true);
    assert.equal(dirtyEvents.at(-1), true);
    dom.newPw.value = '12345';
    dom.confirmPw.value = '12345';
    dom.pwForm.dispatch('submit');
    assert.equal(dom.statusEl.textContent, '新主密码至少需要 6 位');
    assert.equal(dom.statusEl.dataset.tone, 'warn');

    // Client-side validation: confirmation mismatch
    dom.newPw.value = 'beta-456';
    dom.confirmPw.value = 'beta-999';
    dom.pwForm.dispatch('submit');
    assert.equal(dom.statusEl.textContent, '两次输入的新主密码不一致');
    assert.equal(dom.statusEl.dataset.tone, 'err');

    // Wrong current password surfaces error and keeps form usable
    dom.curPw.value = 'wrong-pw';
    dom.confirmPw.value = 'beta-456';
    dom.pwForm.dispatch('submit');
    await Promise.resolve();
    assert.match(dom.statusEl.textContent, /当前主密码错误/);
    assert.equal(dom.statusEl.dataset.tone, 'err');

    // Valid master password change succeeds, clears fields, resets toggles & dirty flag
    dom.curPw.value = 'alpha-123';
    dom.newPw.value = 'beta-456';
    dom.confirmPw.value = 'beta-456';
    dom.pwForm.dispatch('submit');
    await Promise.resolve();
    assert.equal(dom.statusEl.textContent, '主密码已更新');
    assert.equal(dom.statusEl.dataset.tone, 'ok');
    assert.equal(dom.curPw.value, '');
    assert.equal(dom.newPw.value, '');
    assert.equal(dom.confirmPw.value, '');
    assert.equal(dom.curPw.type, 'password');
    assert.equal(dom.curToggle.getAttribute('aria-pressed'), 'false');
    assert.equal(vaultSettings.isDirty(), false);
    assert.equal(dirtyEvents.at(-1), false);
    assert.ok(toasts.some(t => t.message === '主密码已更新'));

    // Locking vault transitions Settings to State b) Locked and clears any unsaved draft
    dom.curPw.value = 'unsaved-draft';
    dom.curPw.dispatch('input');
    assert.equal(vaultSettings.isDirty(), true);
    secretsCtrl.lockNow();
    await Promise.resolve();
    assert.equal(dom.uninitCard.hidden, true);
    assert.equal(dom.lockedCard.hidden, false);
    assert.equal(dom.pwForm.hidden, true);
    assert.equal(dom.curPw.value, '');
    assert.equal(vaultSettings.isDirty(), false);
    dom.goUnlockBtn.dispatch('click');
    assert.equal(navigateVaultClicks, 2);

    // Old password fails to unlock; new password succeeds
    const relockForm = secretsContainer.querySelector('.cvLockForm');
    const relockInputs = relockForm.querySelectorAll('input');
    relockInputs[0].value = 'alpha-123';
    relockForm.dispatch('submit');
    await Promise.resolve();
    assert.equal(secretsCtrl.isUnlocked(), false);

    relockInputs[0].value = 'beta-456';
    relockForm.dispatch('submit');
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(secretsCtrl.isUnlocked(), true);
    assert.equal(dom.pwForm.hidden, false);

    // prepare-settings clears typed inputs & dirty state
    dom.newPw.value = 'temp-draft';
    dom.newPw.dispatch('input');
    assert.equal(vaultSettings.isDirty(), true);
    dom.settingsDialog.dispatchEvent(new Event('prepare-settings'));
    assert.equal(dom.newPw.value, '');
    assert.equal(vaultSettings.isDirty(), false);

    vaultSettings.dispose();
    secretsCtrl.dispose();

    // 2. Native mode parity: invokes cloud_vault_change_master_password and keeps export-only more-menu
    const nativeDom = buildSettingsVaultDom();
    const nativeContainer = mock.document.createElement('div');
    const invokeCalls = [];
    const unlockedStatus = {
      initialized: true,
      unlocked: true,
      entryCount: 1,
      idleLockMinutes: 0,
      offlineOnly: false,
      hasConflict: false,
      remoteModifiedTime: '2026-12-25T00:00:00Z',
      localSnapshotCount: 1,
    };
    const mockEntry = {
      id: 'e-1',
      kind: 'website',
      title: 'GitHub',
      url: 'https://github.com',
      username: 'user',
      password: 'secret',
      contact: '',
      baseUrl: '',
      host: '',
      port: '',
      notes: '',
      tags: [],
      favorite: false,
      customFields: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const nativeInvoke = async (cmd, args) => {
      invokeCalls.push({ cmd, args });
      if (cmd === 'cloud_vault_status') return unlockedStatus;
      if (cmd === 'cloud_vault_list_summaries') {
        return [{ id: 'e-1', kind: 'website', title: 'GitHub', subtitleMasked: 'u***r', tags: [], favorite: false, updatedAt: 1 }];
      }
      if (cmd === 'cloud_vault_get_entry') return mockEntry;
      if (cmd === 'cloud_vault_change_master_password') return unlockedStatus;
      throw new Error(`unexpected cmd: ${cmd}`);
    };

    let nativeVaultSettings = null;
    const nativeSecrets = initCloudSecrets({
      container: nativeContainer,
      nativeWindows: true,
      isConnected: () => true,
      onNavigateConnect() {},
      onStatusChange(next) {
        nativeVaultSettings?.syncStatus(next);
      },
      invokeFn: nativeInvoke,
    });
    nativeVaultSettings = initVaultMasterPasswordSettings({
      dialog: nativeDom.settingsDialog,
      initialStatus: nativeSecrets.getStatus(),
      onNavigateVault() {},
      onRefreshStatus: () => nativeSecrets.refresh(),
      onChangeMasterPassword: (cur, next) => nativeSecrets.changeMasterPassword(cur, next),
      onDirtyChange() {},
    });

    nativeSecrets.refresh();
    await new Promise(resolve => setTimeout(resolve, 0));

    // Native detail view has more-menu with ONLY 导出加密备份, NO 修改主密码
    const moreButtons = nativeContainer.querySelectorAll('.cvMorePop button').map(b => b.textContent);
    assert.deepEqual(moreButtons, ['导出加密备份']);

    // Settings form submits through native command cloud_vault_change_master_password
    assert.equal(nativeDom.pwForm.hidden, false);
    nativeDom.curPw.value = 'old-native-pw';
    nativeDom.newPw.value = 'new-native-pw';
    nativeDom.confirmPw.value = 'new-native-pw';
    nativeDom.pwForm.dispatch('submit');
    await new Promise(resolve => setTimeout(resolve, 0));

    const changeCall = invokeCalls.find(c => c.cmd === 'cloud_vault_change_master_password');
    assert.deepEqual(changeCall, {
      cmd: 'cloud_vault_change_master_password',
      args: { currentPassword: 'old-native-pw', newPassword: 'new-native-pw' },
    });
    assert.equal(nativeDom.statusEl.textContent, '主密码已更新');
    assert.equal(nativeDom.curPw.value, '');

    nativeVaultSettings.dispose();
    nativeSecrets.dispose();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('Round 2 Cloud Files (.cfCount, Alt+ArrowLeft, Ctrl+F) and Password Vault (Airlock eye toggles, dirty edit guard, Ctrl+F)', async () => {
  const mock = createMockDom();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const winListeners = new Map();
  globalThis.document = mock.document;
  globalThis.window = {
    setTimeout,
    clearTimeout,
    open() {},
    addEventListener(type, fn) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
  const dispatchWinKey = ev => {
    const event = {
      key: '',
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      ...ev,
    };
    for (const fn of [...(winListeners.get('keydown') ?? [])]) fn(event);
    return event;
  };

  try {
    // 1. Cloud Files: .cfCount, Alt+ArrowLeft parent navigation, Ctrl+F search focus
    const filesContainer = mock.document.createElement('div');
    const filesCtrl = initCloudFiles({
      container: filesContainer,
      nativeWindows: false,
      isConnected: () => true,
      onNavigateConnect() {},
    });
    filesCtrl.refresh();
    await new Promise(resolve => setTimeout(resolve, 0));

    const countEl = filesContainer.querySelector('.cfCount');
    assert.ok(countEl);
    assert.match(countEl.textContent, /^\d+ 项$/);

    const filterInput = filesContainer.querySelector('.cfSearch');
    assert.ok(filterInput);
    const fEv = dispatchWinKey({ key: 'f', ctrlKey: true });
    assert.equal(fEv.defaultPrevented, true);
    assert.equal(filterInput.focused, true);

    filterInput.value = '设计';
    filterInput.dispatch('input');
    await new Promise(resolve => setTimeout(resolve, 140));
    assert.match(countEl.textContent, /^\d+ \/ \d+ 项$/);
    filterInput.value = '';
    filterInput.dispatch('input');
    await new Promise(resolve => setTimeout(resolve, 140));

    // Drill into first folder, then press Alt+ArrowLeft to go back to root.
    const folderBtn = filesContainer.querySelectorAll('.cfRow').find(r => r.textContent.includes('DIR'));
    assert.ok(folderBtn);
    folderBtn.dispatch('click');
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.ok(filesContainer.querySelectorAll('.cfCrumbs button').length >= 2);

    const backEv = dispatchWinKey({ key: 'ArrowLeft', altKey: true });
    assert.equal(backEv.defaultPrevented, true);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(filesContainer.querySelectorAll('.cfCrumbs button').length, 1);
    filesCtrl.dispose();

    // 2. Password Vault: Airlock eye toggles on pw1/pw2, dirty edit two-step confirm, and Ctrl+F focus
    const secretsContainer = mock.document.createElement('div');
    const toasts = [];
    const storage = memoryStorage();
    const secretsCtrl = initCloudSecrets({
      container: secretsContainer,
      nativeWindows: false,
      isConnected: () => true,
      onNavigateConnect() {},
      onToast(message) { toasts.push(message); },
      storage,
    });

    // Uninitialized Airlock has 2 wrapped password inputs with eye toggles.
    const pwWraps = secretsContainer.querySelectorAll('.cvAirlockPwWrap');
    assert.equal(pwWraps.length, 2);
    const pw1 = pwWraps[0].querySelector('input');
    const pw1Toggle = pwWraps[0].querySelector('button.cloudPwToggle');
    const pw2 = pwWraps[1].querySelector('input');
    const pw2Toggle = pwWraps[1].querySelector('button.cloudPwToggle');
    assert.equal(pw1.type, 'password');
    pw1Toggle.dispatch('click');
    assert.equal(pw1.type, 'text');
    assert.equal(pw1Toggle.getAttribute('aria-pressed'), 'true');
    pw1Toggle.dispatch('click');
    assert.equal(pw1.type, 'password');

    pw2Toggle.dispatch('click');
    assert.equal(pw2.type, 'text');

    // Create vault
    pw1.value = 'vault-pass-9';
    pw2.value = 'vault-pass-9';
    secretsContainer.querySelector('.cvLockForm').dispatch('submit');
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(secretsCtrl.isUnlocked(), true);

    // Ctrl+F focuses vault search input
    const searchInput = secretsContainer.querySelector('.cvSearchRow input');
    assert.ok(searchInput);
    searchInput.focused = false;
    const vfEv = dispatchWinKey({ key: 'f', ctrlKey: true });
    assert.equal(vfEv.defaultPrevented, true);
    assert.equal(searchInput.focused, true);

    // Enter create editor, type dirty value -> first cancel/Esc arms instead of silently discarding!
    const addBtn = secretsContainer.querySelector('.cvSearchRow .cvIconBtn.primary');
    addBtn.dispatch('click');
    const titleInput = secretsContainer.querySelector('.cvEditorForm input');
    assert.ok(titleInput);
    titleInput.value = '未保存的新密钥';
    titleInput.dispatch('input');

    const cancelBtn = secretsContainer.querySelectorAll('.cvEditorActs button').find(b => b.textContent === '取消');
    assert.ok(cancelBtn);
    cancelBtn.dispatch('click');
    assert.equal(cancelBtn.classList.contains('is-armed'), true);
    assert.equal(cancelBtn.textContent, '再点一次放弃');
    assert.ok(secretsContainer.querySelector('.cvEditorForm')); // still editing!
    assert.ok(toasts.some(t => t.includes('未保存修改')));

    // Second click on cancel confirms discard and exits editor.
    cancelBtn.dispatch('click');
    assert.equal(secretsContainer.querySelector('.cvEditorForm'), null);

    // Also verify Escape two-step guard when dirty.
    addBtn.dispatch('click');
    const titleInput2 = secretsContainer.querySelector('.cvEditorForm input');
    titleInput2.value = '草稿二';
    titleInput2.dispatch('input');
    secretsContainer.dispatch('keydown', { key: 'Escape' });
    assert.ok(secretsContainer.querySelector('.cvEditorForm')); // 1st Esc only arms
    secretsContainer.dispatch('keydown', { key: 'Escape' });
    assert.equal(secretsContainer.querySelector('.cvEditorForm'), null); // 2nd Esc discards

    secretsCtrl.dispose();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('Stage 3: URL & Base64 paste fixes (C6), unbiased CSPRNG, SSH safety, and DOM reveal/lock/IPC hardening', async t => {
  // 1. Unbiased CSPRNG & 256-word passphrase & SSH injection guard
  assert.equal(PASSPHRASE_WORDS.length, 256);
  assert.equal(new Set(PASSPHRASE_WORDS).size, 256);
  const phraseBits = estimateEntropyBits(generatePassphrase(5), 'phrase');
  assert.ok(phraseBits >= 45 && phraseBits <= 50, `expected realistic 5-word passphrase entropy, got ${phraseBits}`);

  // secureRandomInt fails closed without crypto.getRandomValues (never falls back to Math.random)
  const prevCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
    assert.throws(() => secureRandomInt(10), /安全随机数/);
  } finally {
    if (prevCrypto) Object.defineProperty(globalThis, 'crypto', prevCrypto);
  }

  // SSH command rejects option injection & shell metacharacters
  assert.equal(formatServerConnectCommand({ username: 'root', host: '-oProxyCommand=calc', port: '22' }), '');
  assert.equal(formatServerConnectCommand({ username: '-oEvil', host: '10.0.0.1', port: '22' }), '');
  assert.equal(formatServerConnectCommand({ username: 'root', host: '10.0.0.1;rm -rf /', port: '22' }), '');
  assert.equal(formatServerConnectCommand({ username: 'root', host: '10.0.0.1\nid', port: '22' }), '');
  assert.equal(formatServerConnectCommand({ username: 'root', host: '10.0.0.1', port: '99999' }), '');
  assert.equal(formatServerConnectCommand({ username: 'root', host: '10.0.0.1', port: '22;id' }), '');

  // Strong URL allowlist
  assert.equal(validateSafeHttpUrl('https://ikuuu.win/auth/login'), 'https://ikuuu.win/auth/login');
  assert.equal(validateSafeHttpUrl('http://192.168.1.88:5000/login'), 'http://192.168.1.88:5000/login');
  for (const bad of [
    'javascript:alert(1)',
    'file:///C:/Windows/win.ini',
    'data:text/html,hi',
    'vbscript:msgbox(1)',
    'mailto:user@example.com',
    'https://user:pass@ikuuu.win/login',
    'http://127.0.0.1:1420/',
    'http://localhost:8080/',
    'http:///C:/Windows/cmd.exe',
    'https://example.com/a\r\nb',
    'https://example.com\\..\\calc',
  ]) {
    assert.equal(validateSafeHttpUrl(bad), null, `should reject URL: ${bad}`);
  }

  // 2. Real DOM paste & security behavior in initCloudSecrets
  const mock = createMockDom();
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const winListeners = new Map();
  t.after(() => {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: mock.document });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      setTimeout,
      clearTimeout,
      open() { return null; },
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        winListeners.get(type)?.delete(fn);
      },
    },
  });

  const invokeCalls = [];
  const unlockedStatus = {
    initialized: true,
    unlocked: true,
    entryCount: 1,
    idleLockMinutes: 5,
    lockOnHide: true,
    offlineOnly: false,
    hasConflict: false,
    remoteModifiedTime: '2026-12-26T00:00:00Z',
    localSnapshotCount: 1,
  };
  const sampleEntry = {
    id: 'sec-1',
    kind: 'website',
    title: 'Ikuuu',
    url: 'https://ikuuu.win/auth/login',
    username: 'alice@example.com',
    password: 'MySecretPassword#99',
    contact: '',
    baseUrl: '',
    host: '',
    port: '',
    notes: '',
    tags: [],
    favorite: false,
    customFields: [{ label: 'Recovery', value: 'rec-secret-code', secret: true }],
    createdAt: 1,
    updatedAt: 1,
  };

  const container = mock.document.createElement('div');
  const ctrl = initCloudSecrets({
    container,
    nativeWindows: true,
    isConnected: () => true,
    onNavigateConnect() {},
    revealTimeoutMs: 25,
    invokeFn: async (cmd, args) => {
      invokeCalls.push({ cmd, args });
      if (cmd === 'cloud_vault_status') return unlockedStatus;
      if (cmd === 'cloud_vault_list_summaries') {
        return [{ id: 'sec-1', kind: 'website', title: 'Ikuuu', subtitleMasked: 'a***@example.com', tags: [], favorite: false, updatedAt: 1 }];
      }
      if (cmd === 'cloud_vault_get_entry') return sampleEntry;
      if (cmd === 'cloud_vault_copy_secret') return { clearAfterSeconds: 30 };
      if (cmd === 'open_external_url') return undefined;
      if (cmd === 'cloud_vault_set_security_prefs') return args;
      if (cmd === 'cloud_vault_touch_activity') return undefined;
      if (cmd === 'cloud_vault_lock') return { ...unlockedStatus, unlocked: false, entryCount: null };
      throw new Error(`unexpected cmd: ${cmd}`);
    },
  });

  ctrl.refresh();
  await new Promise(r => setTimeout(r, 0));

  // Detail view: secret copy invokes cloud_vault_copy_secret (not plain clipboard), open URL invokes open_external_url
  const detailBtns = container.querySelectorAll('.cvFieldActions button');
  const openBtn = detailBtns.find(b => b.getAttribute('aria-label') === '在浏览器中打开 网址');
  assert.ok(openBtn);
  openBtn.dispatch('click');
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(
    invokeCalls.find(c => c.cmd === 'open_external_url'),
    { cmd: 'open_external_url', args: { url: 'https://ikuuu.win/auth/login' } },
  );

  const copyPwBtn = detailBtns.find(b => b.getAttribute('aria-label') === '复制密码');
  assert.ok(copyPwBtn);
  copyPwBtn.dispatch('click');
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(
    invokeCalls.find(c => c.cmd === 'cloud_vault_copy_secret'),
    { cmd: 'cloud_vault_copy_secret', args: { entryId: 'sec-1', field: 'password' } },
  );

  // Reveal button auto-remasks after revealTimeoutMs
  const pinBtn = detailBtns.find(b => b.getAttribute('aria-label') === '切换密码明文显示');
  assert.ok(pinBtn);
  pinBtn.dispatch('click');
  assert.equal(pinBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(pinBtn.textContent, '遮罩');
  await new Promise(r => setTimeout(r, 40));
  assert.equal(pinBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(pinBtn.textContent, '显示');

  // Window blur immediately remasks a revealed secret
  pinBtn.dispatch('click');
  assert.equal(pinBtn.getAttribute('aria-pressed'), 'true');
  for (const fn of winListeners.get('blur') ?? []) fn();
  assert.equal(pinBtn.getAttribute('aria-pressed'), 'false');

  // Open new-entry editor to test single-line URL paste, multi-line paste, and Base64 API Key paste
  const addBtn = container.querySelector('.cvSearchRow .cvIconBtn.primary');
  addBtn.dispatch('click');

  const formInputs = container.querySelectorAll('.cvEditorForm input');
  const titleInput = formInputs[0];
  const urlInput = formInputs[1];
  const userInput = formInputs[2];
  const pwInput = formInputs[3];

  // Input hygiene: password defaults to type="password" and all text inputs disable spellcheck & autocomplete
  assert.equal(pwInput.type, 'password');
  assert.equal(urlInput.getAttribute('autocomplete'), 'off');
  assert.equal(urlInput.getAttribute('autocapitalize'), 'off');
  assert.equal(pwInput.getAttribute('autocomplete'), 'new-password');

  // T1-01: Single-line URL paste does NOT call preventDefault() and does NOT pre-mutate urlInput.value
  const singlePasteEv = {
    type: 'paste',
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    clipboardData: { getData: () => 'https://ikuuu.win/auth/login' },
  };
  urlInput.selectionStart = 0;
  urlInput.selectionEnd = 0;
  urlInput.dispatchEvent(singlePasteEv);
  assert.equal(singlePasteEv.defaultPrevented, false);
  assert.equal(urlInput.value, ''); // browser native paste will insert full URL once without duplication
  assert.equal(titleInput.value, 'Ikuuu');

  // T1-multiline: Multi-line structured paste calls preventDefault(), writes full URL, and fills empty companion fields
  titleInput.value = '';
  urlInput.value = '';
  userInput.value = '';
  pwInput.value = '';
  const multiPasteEv = {
    type: 'paste',
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    clipboardData: { getData: () => 'https://ikuuu.win/auth/login?from=home\nbob@example.com\nS3cret!Pass' },
  };
  urlInput.dispatchEvent(multiPasteEv);
  assert.equal(multiPasteEv.defaultPrevented, true);
  assert.equal(urlInput.value, 'https://ikuuu.win/auth/login?from=home');
  assert.equal(titleInput.value, 'Ikuuu');
  assert.equal(userInput.value, 'bob@example.com');
  assert.equal(pwInput.value, 'S3cret!Pass');

  // Unrecognized multi-line paste in URL bar prevents gluing account/password lines into URL
  urlInput.value = '';
  const badMultiEv = {
    type: 'paste',
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    clipboardData: { getData: () => 'not-a-url-line\nmy-secret-password' },
  };
  urlInput.dispatchEvent(badMultiEv);
  assert.equal(badMultiEv.defaultPrevented, true);
  assert.equal(urlInput.value, 'not-a-url-line');

  // Switch editor kind to api_key to verify Base64 '=' paste and .env KEY=VALUE paste
  const apiTile = container.querySelectorAll('.cvKindTile')[1];
  apiTile.dispatch('click');
  const apiInputs = container.querySelectorAll('.cvEditorForm input');
  const apiTitle = apiInputs[0];
  const apiPw = apiInputs[2];
  apiTitle.value = '';
  apiPw.value = '';
  apiPw.selectionStart = 0;
  apiPw.selectionEnd = 0;

  // T1-12: Base64 API Key with '==' must pass natively (preventDefault === false)
  const b64PasteEv = {
    type: 'paste',
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    clipboardData: { getData: () => 'QWxhZGRpbjpvcGVuIHNlc2FtZQ==' },
  };
  apiPw.dispatchEvent(b64PasteEv);
  assert.equal(b64PasteEv.defaultPrevented, false);

  // T1-13: Strict uppercase .env assignment is cleanly extracted
  const envPasteEv = {
    type: 'paste',
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    clipboardData: { getData: () => 'OPENAI_API_KEY="sk-live-abc123="' },
  };
  apiPw.dispatchEvent(envPasteEv);
  assert.equal(envPasteEv.defaultPrevented, true);
  assert.equal(apiPw.value, 'sk-live-abc123=');
  assert.equal(apiTitle.value, 'OPENAI');

  // Security prefs IPC
  const savedPrefs = await ctrl.setSecurityPrefs(3, false);
  assert.deepEqual(savedPrefs, { idleLockMinutes: 3, lockOnHide: false });
  assert.deepEqual(
    invokeCalls.find(c => c.cmd === 'cloud_vault_set_security_prefs'),
    { cmd: 'cloud_vault_set_security_prefs', args: { idleLockMinutes: 3, lockOnHide: false } },
  );

  ctrl.dispose();
});

test('Stage 5A: P0-1 error sanitization, P1-5 import overwrite confirm bar & Settings 20s timer race fix', async t => {
  // P0-1: zero internal crypto/system jargon exposed to user-facing UI
  const forbidden = /\b(?:Argon2id|AES-256-GCM|DPAPI|KDF|Salt|Nonce|base64)\b/i;
  for (const raw of [
    '密码库 KDF 内存参数异常，已拒绝解密',
    '密码库 Salt 编码无效',
    '初始化 Argon2id 参数失败',
    'Argon2id 密钥派生失败',
    '初始化 AES-256-GCM 失败',
    '密码库 Nonce 长度无效',
    'base64 长度无效',
    'Windows DPAPI 未返回数据',
  ]) {
    const clean = formatUserFacingVaultError(raw);
    assert.ok(clean.length > 0);
    assert.doesNotMatch(clean, forbidden, `must not expose tech term for: ${raw} -> ${clean}`);
  }
  assert.equal(formatUserFacingVaultError('主密码错误'), '主密码错误');

  // P1-5: Import conflict two-button confirmation & Settings master password timer race + blur remask
  const mock = createMockDom();
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const winListeners = new Map();
  t.after(() => {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: mock.document });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      setTimeout,
      clearTimeout,
      open() { return null; },
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        winListeners.get(type)?.delete(fn);
      },
    },
  });

  // 1) Airlock import conflict renders explicit .cvImportConfirmRow with danger confirm + cancel
  const importCalls = [];
  const container = mock.document.createElement('div');
  const secrets = initCloudSecrets({
    container,
    nativeWindows: true,
    isConnected: () => true,
    onNavigateConnect() {},
    invokeFn: async (cmd, args) => {
      importCalls.push({ cmd, args });
      if (cmd === 'cloud_vault_status') {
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
      if (cmd === 'cloud_vault_import_encrypted') {
        if (!args.overwriteRemote) throw new Error('云端已存在密码库，是否覆盖云端并导入？');
        return {
          initialized: true,
          unlocked: true,
          entryCount: 0,
          idleLockMinutes: 5,
          lockOnHide: true,
          offlineOnly: false,
          hasConflict: false,
          remoteModifiedTime: null,
          localSnapshotCount: 1,
        };
      }
      if (cmd === 'cloud_vault_list_summaries') return [];
      throw new Error(`unexpected cmd: ${cmd}`);
    },
  });
  secrets.refresh();
  await new Promise(r => setTimeout(r, 0));

  const pw1 = container.querySelector('.cvLockForm input');
  const importBtn = container.querySelector('.cvLockLinks button');
  const confirmRow = container.querySelector('.cvImportConfirmRow');
  assert.ok(pw1 && importBtn && confirmRow);
  assert.equal(confirmRow.hidden, true);

  pw1.value = 'backup-pw-123';
  importBtn.dispatch('click');
  await new Promise(r => setTimeout(r, 0));
  assert.equal(confirmRow.hidden, false);

  // Editing password disarms overwrite confirmation automatically
  pw1.dispatch('input');
  assert.equal(confirmRow.hidden, true);

  // Trigger conflict again, then cancel via explicit cancel button
  importBtn.dispatch('click');
  await new Promise(r => setTimeout(r, 0));
  assert.equal(confirmRow.hidden, false);
  const [confirmOverwriteBtn, cancelOverwriteBtn] = confirmRow.querySelectorAll('button');
  assert.ok(confirmOverwriteBtn.classList.contains('danger'));
  assert.equal(cancelOverwriteBtn.textContent, '取消');
  cancelOverwriteBtn.dispatch('click');
  assert.equal(confirmRow.hidden, true);

  // Trigger conflict and confirm overwrite -> passes overwriteRemote: true
  importBtn.dispatch('click');
  await new Promise(r => setTimeout(r, 0));
  confirmOverwriteBtn.dispatch('click');
  await new Promise(r => setTimeout(r, 0));
  assert.equal(importCalls.some(c => c.cmd === 'cloud_vault_import_encrypted' && c.args.overwriteRemote === true), true);
  assert.equal(secrets.isUnlocked(), true);
  secrets.dispose();

  // 2) Settings master password eye toggle: no stale timer race + blur immediately remasks
  const reg = (tag, id, cls = '') => {
    const el = mock.document.createElement(tag);
    el.id = id;
    if (cls) el.className = cls;
    mock.byId.set(id, el);
    return el;
  };
  mock.byId.clear();
  const settingsDialog = reg('dialog', 'settingsDialog');
  const pwForm = reg('form', 'cloudVaultPwForm', 'cloudVaultPwCard');
  const curPw = reg('input', 'cloudVaultCurPw', 'hud-input');
  curPw.type = 'password';
  const curToggle = mock.document.createElement('button');
  curToggle.type = 'button';
  curToggle.className = 'icon-btn bordered lg cloudPwToggle';
  curToggle.setAttribute('data-target', 'cloudVaultCurPw');
  pwForm.append(curPw, curToggle);
  settingsDialog.append(pwForm);

  const settingsCtrl = initVaultMasterPasswordSettings({
    dialog: settingsDialog,
    initialStatus: {
      initialized: true,
      unlocked: true,
      entryCount: 1,
      idleLockMinutes: 5,
      lockOnHide: true,
      offlineOnly: false,
      hasConflict: false,
      remoteModifiedTime: null,
      localSnapshotCount: 1,
    },
    revealTimeoutMs: 60,
    onNavigateVault() {},
    onChangeMasterPassword: async () => { throw new Error('unused'); },
  });

  // Show (starts 60ms timer T1), hide at 25ms, show again at 35ms (starts 60ms timer T2, cancelling T1)
  curToggle.dispatch('click');
  assert.equal(curPw.type, 'text');
  await new Promise(r => setTimeout(r, 25));
  curToggle.dispatch('click');
  assert.equal(curPw.type, 'password');
  await new Promise(r => setTimeout(r, 10));
  curToggle.dispatch('click');
  assert.equal(curPw.type, 'text');
  // Wait 35ms (total 70ms since T1 started, only 35ms since T2 started): must STILL be 'text'!
  await new Promise(r => setTimeout(r, 35));
  assert.equal(curPw.type, 'text', 'stale first timer must not prematurely remask');
  // Window blur immediately remasks
  for (const fn of winListeners.get('blur') ?? []) fn();
  assert.equal(curPw.type, 'password');
  settingsCtrl.dispose();
});
