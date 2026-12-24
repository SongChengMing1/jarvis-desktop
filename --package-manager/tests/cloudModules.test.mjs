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
  classifySecretGroups,
  estimateEntropyBits,
  formatServerConnectCommand,
  generatePassphrase,
  generateRandomPassword,
  maskAccountHint,
  parseSmartPaste,
} from '../src/cloudSecretsState.ts';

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
        if (!node) continue;
        node.parentNode = this;
        this.children.push(node);
      }
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    focus() {
      this.focused = true;
    }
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

  return {
    MockElement,
    document: {
      createElement(tag) {
        return new MockElement(tag);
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

test('parseSmartPaste handles URLs and KEY=VALUE snippets', () => {
  assert.deepEqual(parseSmartPaste('https://github.com/login', 'website'), {
    title: 'Github',
    url: 'https://github.com',
  });
  assert.deepEqual(parseSmartPaste('OPENAI_API_KEY="sk-test123"', 'api_key'), {
    title: 'OPENAI',
    password: 'sk-test123',
  });
  assert.deepEqual(parseSmartPaste('https://api.deepseek.com/v1', 'api_key'), {
    title: 'Api',
    baseUrl: 'https://api.deepseek.com',
  });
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

    // Filter with no matches renders 清除筛选 button
    const searchInput = container.querySelector('.cfSearch');
    searchInput.value = 'does-not-exist';
    searchInput.dispatch('input');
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

  // Ensure explicitly excluded features were NOT introduced in Secrets module,
  // and password vault does not auto-lock on idle, dialog close, or HUD pause.
  const secretsTs = readFileSync(new URL('../src/cloudSecrets.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(secretsTs, /totp|2FA|Windows Hello|clipboard\.writeText\(''\)|弱密码|重复密码|即将过期|idleTimer|分钟锁/i);
  const vaultTs = readFileSync(new URL('../src/cloudVault.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(vaultTs, /visibility === 'paused'[\s\S]*?lockNow/);
  assert.doesNotMatch(vaultTs, /云匣 · ONLINE|手动填写 ▾|收起填写 ▴/);
  assert.match(vaultTs, /aria-expanded/);

  // Ensure Cloud Files is strictly read-only with Google Drive parent-folder delegation
  // and has no retired upload/download/rename/trash/create-folder/drag-drop write UI.
  const filesTs = readFileSync(new URL('../src/cloudFiles.ts', import.meta.url), 'utf8');
  assert.match(filesTs, /driveFileParentFolderUrl/);
  assert.match(filesTs, /driveFolderWebUrl/);
  assert.match(filesTs, /openUrl/);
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
  assert.match(cloudRs, /auth\/drive\.file\s+https:\/\/www\.googleapis\.com\/auth\/drive\.readonly/);

  const notesTs = readFileSync(new URL('../src/cloudNotes.ts', import.meta.url), 'utf8');
  assert.match(notesTs, /cloud_notes_upload_md_files/);
  assert.match(notesTs, /cnIconBtn/);
});
