import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  CLOUD_FOLDER_NAMES,
  CLOUD_WORKSPACE_NAME,
  clearPreviewCustomOAuth,
  connectPreviewCloudDrive,
  defaultCloudStatus,
  disconnectPreviewCloudDrive,
  formatCloudDockState,
  getPreviewCloudStatus,
  maskClientId,
  normalizeCloudStatus,
  parseCredentialsJsonPreview,
  savePreviewCustomOAuth,
} from '../src/cloudVaultState.ts';

function memoryStorage() {
  const map = new Map();
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); },
  };
}

test('cloudVaultState normalizes defaults and partial payloads', () => {
  const base = defaultCloudStatus(false);
  assert.equal(base.connected, false);
  assert.equal(base.credentialSource, 'unconfigured');
  assert.equal(base.workspaceName, CLOUD_WORKSPACE_NAME);
  assert.deepEqual(base.folderNames, [...CLOUD_FOLDER_NAMES]);

  const builtin = defaultCloudStatus(true);
  assert.equal(builtin.credentialSource, 'builtin');
  assert.equal(builtin.hasBuiltinOauth, true);

  const normalized = normalizeCloudStatus({
    connected: true,
    credentialSource: 'custom',
    hasBuiltinOauth: false,
    customClientIdMasked: '123456…cdef.apps.googleusercontent.com',
    accountEmail: 'user@gmail.com',
    workspaceReady: true,
    lastVerifiedAt: 1734660000.9,
  });
  assert.equal(normalized.connected, true);
  assert.equal(normalized.credentialSource, 'custom');
  assert.equal(normalized.accountEmail, 'user@gmail.com');
  assert.equal(normalized.lastVerifiedAt, 1734660000);
  assert.deepEqual(normalized.folderNames, [...CLOUD_FOLDER_NAMES]);

  assert.equal(normalizeCloudStatus(null).credentialSource, 'unconfigured');
});

test('credentials.json preview parser validates desktop clients and rejects invalid input', () => {
  const validJson = JSON.stringify({
    installed: {
      client_id: '  1234567890-abcdef.apps.googleusercontent.com  ',
      client_secret: '  GOCSPX-example_secret  ',
    },
  });
  const parsed = parseCredentialsJsonPreview(validJson);
  assert.equal(parsed.clientId, '1234567890-abcdef.apps.googleusercontent.com');
  assert.equal(parsed.clientSecret, 'GOCSPX-example_secret');
  assert.equal(parsed.maskedClientId, maskClientId(parsed.clientId));
  assert.match(parsed.maskedClientId, /^123456…cdef\.apps\.googleusercontent\.com$/);

  assert.throws(
    () => parseCredentialsJsonPreview(JSON.stringify({ web: { client_id: '1.apps.googleusercontent.com', client_secret: 'x' } })),
    /桌面应用/,
  );
  assert.throws(
    () => parseCredentialsJsonPreview(JSON.stringify({ installed: { client_id: 'bad', client_secret: 'x' } })),
    /apps\.googleusercontent\.com/,
  );
  assert.throws(
    () => parseCredentialsJsonPreview(JSON.stringify({ installed: { client_id: '123.apps.googleusercontent.com', client_secret: 'bad secret' } })),
    /空白/,
  );
  assert.throws(() => parseCredentialsJsonPreview('{not json'), /JSON 格式无效/);
});

test('preview storage simulates custom OAuth, connect, disconnect, and clear', () => {
  const storage = memoryStorage();
  const initial = getPreviewCloudStatus(storage);
  assert.equal(initial.connected, false);
  assert.equal(initial.credentialSource, 'builtin');

  const connected = connectPreviewCloudDrive(storage, 1734661111);
  assert.equal(connected.connected, true);
  assert.equal(connected.workspaceReady, true);
  assert.equal(connected.accountEmail, 'preview.commander@gmail.com');
  assert.equal(connected.lastVerifiedAt, 1734661111);

  const dockConnected = formatCloudDockState(connected);
  assert.equal(dockConnected.state, 'connected');
  assert.match(dockConnected.title, /preview\.commander@gmail\.com/);

  // Changing custom OAuth resets connection state.
  const customSaved = savePreviewCustomOAuth({
    clientId: '9876543210-wxyz.apps.googleusercontent.com',
    clientSecret: 'GOCSPX-custom',
  }, storage);
  assert.equal(customSaved.credentialSource, 'custom');
  assert.equal(customSaved.connected, false);
  assert.equal(customSaved.workspaceReady, false);
  assert.equal(customSaved.customClientIdMasked, '987654…wxyz.apps.googleusercontent.com');

  const cleared = clearPreviewCustomOAuth(storage);
  assert.equal(cleared.credentialSource, 'builtin');
  assert.equal(cleared.customClientIdMasked, null);

  const reconnected = connectPreviewCloudDrive(storage, 1734662222);
  assert.equal(reconnected.connected, true);
  const disconnected = disconnectPreviewCloudDrive(storage);
  assert.equal(disconnected.connected, false);
  assert.equal(disconnected.accountEmail, null);
  assert.equal(formatCloudDockState(disconnected).state, 'disconnected');
});

test('HTML, main.ts, and CSS respect single-workbench rail tab, 3-tab Cloud Vault, Settings cloud connect, minimalism, lazy loading, and zero backdrop-filter rules', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /id="openCloudVault"/);
  assert.match(html, /data-tab="cloud"/);
  assert.match(html, /id="cloudNavDot"/);
  assert.match(html, /id="cloudVaultDialog"/);
  assert.match(html, /data-section="files"/);
  assert.match(html, /data-section="notes"/);
  assert.match(html, /data-section="vault"/);
  assert.match(html, /data-section="cloud"[^>]*aria-controls="cloudConnectPane"/);
  assert.match(html, /id="cloudAdvancedCreds"/);
  assert.match(html, /id="cloudOauthDrawer"/);

  // Verify the Cloud Vault dialog has no top email bar, no connect sub-tab, no numeric prefixes, no count pills/dots, and no jargon chrome.
  const dialogStart = html.indexOf('id="cloudVaultDialog"');
  const dialogEnd = html.indexOf('</dialog>', dialogStart);
  const dialogHtml = html.slice(dialogStart, dialogEnd);
  assert.doesNotMatch(dialogHtml, /cloudHeaderAccount|wb-subbar|data-section="connect"|nav-idx|nav-pill|nav-dot|cloudRail/);
  assert.doesNotMatch(dialogHtml, /cloudInspector|TELEMETRY|drive\.file|DPAPI|Argon2id|AES-256-GCM/);

  // Verify Cloud Connection & Password Vault master password moved into Settings and advanced credentials default closed.
  const settingsStart = html.indexOf('id="settingsDialog"');
  const settingsEnd = html.indexOf('</dialog>', settingsStart);
  const settingsHtml = html.slice(settingsStart, settingsEnd);
  assert.match(settingsHtml, /id="cloudConnectPane"/);
  assert.match(settingsHtml, /<h3>Google Drive<\/h3>/);
  assert.match(settingsHtml, /<h3>密码本主密码<\/h3>/);
  assert.match(settingsHtml, /id="cloudVaultPwUninitialized"/);
  assert.match(settingsHtml, /id="cloudVaultGoInitBtn"[^>]*>前往密码本</);
  assert.match(settingsHtml, /id="cloudVaultPwLocked"[^>]*\bhidden\b/);
  assert.match(settingsHtml, /id="cloudVaultGoUnlockBtn"[^>]*>前往解锁</);
  assert.match(settingsHtml, /id="cloudVaultPwForm"[^>]*\bhidden\b/);
  assert.match(settingsHtml, /id="cloudVaultCurPw"/);
  assert.match(settingsHtml, /id="cloudVaultNewPw"/);
  assert.match(settingsHtml, /id="cloudVaultConfirmPw"/);
  assert.match(settingsHtml, /id="cloudVaultSavePwBtn"/);
  assert.doesNotMatch(settingsHtml, /Argon2id|DPAPI|AES-256-GCM/);
  assert.doesNotMatch(settingsHtml, /nav-idx/);
  assert.doesNotMatch(settingsHtml, /<details[^>]*id="cloudAdvancedCreds"[^>]*\bopen\b/);
  assert.match(settingsHtml, /id="cloudOauthDrawer"[^>]*\bhidden\b/);

  const mainTs = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(mainTs, /^import .*cloudVault/m);
  assert.match(mainTs, /import\('\.\/cloudVault'\)/);
  assert.match(mainTs, /onOpenCloudSecrets:\s*\(\)\s*=>\s*switchTab\('cloud',\s*undefined,\s*'vault'\)/);

  const cloudVaultTs = readFileSync(new URL('../src/cloudVault.ts', import.meta.url), 'utf8');
  const renderStatusStart = cloudVaultTs.indexOf('const renderStatus = () => {');
  const renderStatusEnd = cloudVaultTs.indexOf('const refreshStatus =', renderStatusStart);
  assert.ok(renderStatusStart >= 0 && renderStatusEnd > renderStatusStart);
  const renderStatusBlock = cloudVaultTs.slice(renderStatusStart, renderStatusEnd);
  assert.doesNotMatch(renderStatusBlock, /advancedCreds\.open\s*=\s*true|oauthDrawer\.hidden\s*=\s*false/);
  assert.match(cloudVaultTs, /const switched = Boolean\(section\);[\s\S]*?if \(!switched\)/);
  assert.match(cloudVaultTs, /if \(wasConnected && !status\.connected\)/);
  assert.match(cloudVaultTs, /initVaultMasterPasswordSettings/);
  assert.match(cloudVaultTs, /registerSectionReset\('cloud'/);
  assert.match(cloudVaultTs, /setSectionDirty\('cloud'/);

  // Verify Rust lib.rs registers read-only cloud_list_files and retires Cloud Files write commands.
  const libRs = readFileSync(new URL('../src-tauri/src/lib.rs', import.meta.url), 'utf8');
  assert.match(libRs, /cloud::drive_ops::cloud_list_files/);
  assert.match(libRs, /cloud::drive_ops::cloud_notes_list/);
  assert.match(libRs, /cloud::drive_ops::cloud_vault_status/);
  assert.doesNotMatch(
    libRs,
    /cloud_create_folder|cloud_rename_item|cloud_trash_item|cloud_cancel_transfer|cloud_pick_and_upload_files|cloud_pick_and_upload_folder|cloud_upload_local_paths|cloud_upload_dropped_file|cloud_download_file|cloud_reveal_local_file/,
  );

  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const workbenchCss = readFileSync(new URL('../src/workbench.css', import.meta.url), 'utf8');
  assert.match(workbenchCss, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
  const cloudCssStart = css.indexOf('#cloudVaultDialog {');
  assert.ok(cloudCssStart >= 0, 'missing #cloudVaultDialog CSS');
  const cloudCssBlock = css.slice(cloudCssStart, css.indexOf('REDESIGNED SETTINGS DECK', cloudCssStart));
  assert.doesNotMatch(cloudCssBlock, /backdrop-filter/);
  assert.doesNotMatch(workbenchCss, /backdrop-filter/);
});
