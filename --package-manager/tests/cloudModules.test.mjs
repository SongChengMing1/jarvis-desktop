import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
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

  // Ensure cloudFiles supports opening Drive links in browser, double-click folder entry,
  // folder upload menu, native & browser folder drag-and-drop, spinner feedback on mutations,
  // and breadcrumbs not squished by .hud-input.
  const filesTs = readFileSync(new URL('../src/cloudFiles.ts', import.meta.url), 'utf8');
  assert.match(filesTs, /driveFileWebUrl/);
  assert.match(filesTs, /openUrl/);
  assert.match(filesTs, /addEventListener\('dblclick', enterFolder\)/);
  assert.match(filesTs, /cloud_pick_and_upload_folder/);
  assert.match(filesTs, /cloud_upload_local_paths/);
  assert.match(filesTs, /onDragDropEvent/);
  assert.match(filesTs, /webkitGetAsEntry/);
  assert.match(filesTs, /cfUploadPop/);
  assert.match(filesTs, /cvSpinner/);
  assert.match(filesTs, /创建中…/);
  assert.match(filesTs, /删除中/);
  assert.match(css, /\.cfBar \.cfSearch\s*\{[^}]*width:\s*176px;\s*flex:\s*none;/);
  assert.match(css, /\.cfUploadPop\s*\{/);
  assert.match(css, /\.hudDialog \.cfCrumbs button\.current:disabled\s*\{[^}]*opacity:\s*1;/);
  const notesTs = readFileSync(new URL('../src/cloudNotes.ts', import.meta.url), 'utf8');
  assert.match(notesTs, /cloud_notes_upload_md_files/);
  assert.match(notesTs, /cnIconBtn/);
});
