import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  compareSemVer,
  createMockReleaseInfo,
  defaultUpdaterPreferences,
  evaluateUpdateSnapshot,
  formatAssetSize,
  formatPublishedDate,
  formatRelativeCheckTime,
  isTrustedReleaseUrl,
  loadPreviewUpdaterPrefs,
  parseSemVer,
  PREVIEW_UPDATER_KEY,
  savePreviewUpdaterPrefs,
} from '../src/updaterState.ts';
import { initUpdater } from '../src/updater.ts';

test('SemVer 2.0.0 parsing and precedence ordering match spec', () => {
  const ordered = [
    '2.0.9',
    '2.1.0-alpha.2',
    '2.1.0-alpha.3',
    '2.1.0-alpha.10',
    '2.1.0-beta.1',
    '2.1.0-beta.2',
    '2.1.0-rc.1',
    '2.1.0',
  ];
  for (let i = 0; i < ordered.length - 1; i++) {
    const a = parseSemVer(ordered[i]);
    const b = parseSemVer(ordered[i + 1]);
    assert.ok(a && b);
    assert.equal(compareSemVer(a, b), -1, `expected ${ordered[i]} < ${ordered[i + 1]}`);
    assert.equal(compareSemVer(b, a), 1);
  }

  // Numeric vs alphanumeric prerelease & build metadata equality
  assert.equal(compareSemVer(parseSemVer('1.0.0-1'), parseSemVer('1.0.0-alpha')), -1);
  assert.equal(compareSemVer(parseSemVer('1.0.0-alpha'), parseSemVer('1.0.0-alpha.1')), -1);
  assert.equal(compareSemVer(parseSemVer('v2.1.0+build.1'), parseSemVer('2.1.0+build.2')), 0);

  // Invalid tags rejected
  for (const bad of ['', 'latest', 'v2.1', '01.2.3', '2.1.0-alpha.01', '2.1.0-', '2.1.0+', 'vv2.1.0']) {
    assert.equal(parseSemVer(bad), null, `should reject tag: ${bad}`);
  }
});

test('isTrustedReleaseUrl enforces strict SongChengMing1/TROVE GitHub releases allowlist', () => {
  assert.equal(
    isTrustedReleaseUrl('https://github.com/SongChengMing1/TROVE/releases/tag/v2.1.0-alpha.3'),
    true,
  );
  assert.equal(
    isTrustedReleaseUrl('https://github.com/SongChengMing1/TROVE/releases'),
    true,
  );

  for (const bad of [
    '',
    'https://github.com/SongChengMing1/jarvis-desktop/releases/tag/v2.1.0-alpha.3',
    'https://github.com/SongChengMing1/jarvis-desktop/releases',
    'https://github.com/SongChengMing1/trove/releases/tag/v2.1.0-alpha.3',
    'http://github.com/SongChengMing1/TROVE/releases/tag/v2.1.0',
    'https://github.com.evil.com/SongChengMing1/TROVE/releases/tag/v2.1.0',
    'https://github.com@evil.com/SongChengMing1/TROVE/releases/tag/v2.1.0',
    'https://github.com:8443/SongChengMing1/TROVE/releases/tag/v2.1.0',
    'https://github.com/OtherUser/TROVE/releases/tag/v2.1.0',
    'https://github.com/SongChengMing1/TROVE/releases/tag/../../other',
    'https://github.com/SongChengMing1/TROVE/releases/tag/v2.1.0?redirect=evil',
    'https://github.com/SongChengMing1/TROVE/releases/tag/v2.1.0#frag',
    'javascript:alert(1)',
    'file:///C:/Windows/cmd.exe',
  ]) {
    assert.equal(isTrustedReleaseUrl(bad), false, `should reject release URL: ${bad}`);
  }
});

test('evaluateUpdateSnapshot handles prerelease channels, skip semantics, snooze, and formatting helpers', () => {
  const alpha3 = createMockReleaseInfo();
  const alpha4 = { ...alpha3, version: '2.1.0-alpha.4', tagName: 'v2.1.0-alpha.4', releaseUrl: 'https://github.com/SongChengMing1/TROVE/releases/tag/v2.1.0-alpha.4' };

  // Prerelease current version auto-follows prerelease channel
  const s1 = evaluateUpdateSnapshot({
    currentVersion: '2.1.0-alpha.2',
    preferences: defaultUpdaterPreferences(),
    candidate: alpha3,
    lastCheckedAtUnix: 1000,
    nowUnixSec: 1010,
  });
  assert.equal(s1.state, 'updateAvailable');
  assert.equal(s1.effectiveIncludePrerelease, true);
  assert.equal(s1.shouldNotifyBanner, true);

  // Explicit opt-out ignores prerelease candidate
  const sOptOut = evaluateUpdateSnapshot({
    currentVersion: '2.1.0-alpha.2',
    preferences: { ...defaultUpdaterPreferences(), includePrerelease: false },
    candidate: alpha3,
    lastCheckedAtUnix: 1000,
    nowUnixSec: 1010,
  });
  assert.equal(sOptOut.state, 'upToDate');

  // Skipping 2.1.0-alpha.3 silences alpha.3, but 2.1.0-alpha.4 resumes notification
  const skipPrefs = { ...defaultUpdaterPreferences(), skippedVersion: '2.1.0-alpha.3' };
  const sSkipped = evaluateUpdateSnapshot({
    currentVersion: '2.1.0-alpha.2',
    preferences: skipPrefs,
    candidate: alpha3,
    lastCheckedAtUnix: 1000,
    nowUnixSec: 1010,
  });
  assert.equal(sSkipped.isSkipped, true);
  assert.equal(sSkipped.shouldNotifyBanner, false);

  const sNewer = evaluateUpdateSnapshot({
    currentVersion: '2.1.0-alpha.2',
    preferences: skipPrefs,
    candidate: alpha4,
    lastCheckedAtUnix: 1000,
    nowUnixSec: 1010,
  });
  assert.equal(sNewer.isSkipped, false);
  assert.equal(sNewer.shouldNotifyBanner, true);

  // Snooze silences banner until deadline passes
  const snoozePrefs = { ...defaultUpdaterPreferences(), snoozeUntilUnix: 2000 };
  assert.equal(
    evaluateUpdateSnapshot({
      currentVersion: '2.1.0-alpha.2',
      preferences: snoozePrefs,
      candidate: alpha3,
      lastCheckedAtUnix: 1000,
      nowUnixSec: 1500,
    }).shouldNotifyBanner,
    false,
  );
  assert.equal(
    evaluateUpdateSnapshot({
      currentVersion: '2.1.0-alpha.2',
      preferences: snoozePrefs,
      candidate: alpha3,
      lastCheckedAtUnix: 1000,
      nowUnixSec: 2500,
    }).shouldNotifyBanner,
    true,
  );

  // Formatting & corrupted preview storage recovery
  assert.equal(formatRelativeCheckTime(null, 1000), '尚未检查');
  assert.equal(formatRelativeCheckTime(970, 1000), '刚刚检查');
  assert.equal(formatRelativeCheckTime(400, 1000), '10 分钟前检查');
  assert.equal(formatAssetSize(12_980_000), '12.4 MB');
  assert.equal(formatPublishedDate('2026-12-26T08:00:00Z'), '2026-12-26');

  const map = new Map([[PREVIEW_UPDATER_KEY, '{broken json']]);
  const storage = {
    getItem: k => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
  };
  assert.deepEqual(loadPreviewUpdaterPrefs(storage), defaultUpdaterPreferences());
  savePreviewUpdaterPrefs({ ...defaultUpdaterPreferences(), skippedVersion: '2.1.0-alpha.3' }, storage);
  assert.equal(loadPreviewUpdaterPrefs(storage).skippedVersion, '2.1.0-alpha.3');
});

test('initUpdater state machine: non-intrusive banner, dialog focus loop, plain-text notes, skip/snooze, and silent auto-error', async t => {
  const byId = new Map();
  let activeElement = null;

  const mkNode = (tag, id = '') => {
    const attrs = new Map();
    const el = Object.assign(new EventTarget(), {
      tagName: tag.toUpperCase(),
      id,
      hidden: false,
      disabled: false,
      checked: false,
      open: false,
      isConnected: true,
      textContent: '',
      _innerHTML: '',
      dataset: {},
      children: [],
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      hasAttribute(k) { return attrs.has(k); },
      append(...items) { this.children.push(...items); },
      focus() { activeElement = this; this.focused = true; },
      showModal() {
        this.open = true;
        this.setAttribute('open', '');
      },
      close() {
        this.open = false;
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
      },
    });
    Object.defineProperty(el, 'innerHTML', {
      get() { return el._innerHTML; },
      set(v) { el._innerHTML = String(v); el.children = []; },
    });
    if (id) byId.set(id, el);
    return el;
  };

  const cmdInput = mkNode('textarea', 'cmdIn');
  activeElement = cmdInput;

  const openSettings = mkNode('button', 'openSettings');
  const settingsNavDot = mkNode('i', 'settingsNavDot');
  settingsNavDot.hidden = true;
  const desktopSectionDot = mkNode('i', 'desktopSectionDot');
  desktopSectionDot.hidden = true;
  const updateBanner = mkNode('section', 'updateBanner');
  updateBanner.hidden = true;
  const updateBannerVer = mkNode('span', 'updateBannerVer');
  const updateBannerPreTag = mkNode('span', 'updateBannerPreTag');
  const updateBannerOpenBtn = mkNode('button', 'updateBannerOpenBtn');
  const updateBannerSnoozeBtn = mkNode('button', 'updateBannerSnoozeBtn');
  const updateBannerDismissBtn = mkNode('button', 'updateBannerDismissBtn');
  const updateDialog = mkNode('dialog', 'updateDialog');
  const updateDialogCloseBtn = mkNode('button', 'updateDialogCloseBtn');
  const updateDialogCurVer = mkNode('span', 'updateDialogCurVer');
  const updateDialogNewVer = mkNode('strong', 'updateDialogNewVer');
  const updateDialogPreTag = mkNode('span', 'updateDialogPreTag');
  const updateDialogMeta = mkNode('div', 'updateDialogMeta');
  const updateDialogNotes = mkNode('div', 'updateDialogNotes');
  const updateDialogSkipBtn = mkNode('button', 'updateDialogSkipBtn');
  const updateDialogSnoozeBtn = mkNode('button', 'updateDialogSnoozeBtn');
  const updateDialogDownloadBtn = mkNode('button', 'updateDialogDownloadBtn');
  const appVersionBadge = mkNode('span', 'appVersionBadge');
  const updateStatusSummary = mkNode('span', 'updateStatusSummary');
  const openUpdateDialogBtn = mkNode('button', 'openUpdateDialogBtn');
  openUpdateDialogBtn.hidden = true;
  const checkUpdateBtn = mkNode('button', 'checkUpdateBtn');
  const prefUpdateAutoCheck = mkNode('input', 'prefUpdateAutoCheck');
  const prefUpdatePrerelease = mkNode('input', 'prefUpdatePrerelease');

  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
  });

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      get activeElement() { return activeElement; },
      getElementById: id => byId.get(id) ?? null,
      createElement: tag => mkNode(tag),
      querySelectorAll: () => [],
    },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      setTimeout,
      clearTimeout,
      open() { return null; },
    },
  });

  const releaseWithHtmlNote = {
    ...createMockReleaseInfo(),
    notes: ['<img src=x onerror=alert(1)> 安全修复'],
  };
  let prefs = defaultUpdaterPreferences();
  const baseAvailable = () => evaluateUpdateSnapshot({
    currentVersion: '2.1.0-alpha.2',
    preferences: prefs,
    candidate: releaseWithHtmlNote,
    lastCheckedAtUnix: Math.floor(Date.now() / 1000),
  });

  const calls = [];
  const toasts = [];
  let failAutoCheck = false;
  let failManualCheck = false;

  const ctrl = initUpdater({
    nativeWindows: true,
    toast: msg => toasts.push(msg),
    autoCheckDelayMs: 10,
    invokeFn: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'get_update_status') {
        return evaluateUpdateSnapshot({
          currentVersion: '2.1.0-alpha.2',
          preferences: prefs,
          candidate: null,
          lastCheckedAtUnix: null,
        });
      }
      if (cmd === 'check_for_updates') {
        if (!args.manual && failAutoCheck) throw new Error('offline');
        if (args.manual && failManualCheck) throw new Error('无法连接更新服务，请检查网络连接');
        return baseAvailable();
      }
      if (cmd === 'snooze_update') {
        prefs = { ...prefs, snoozeUntilUnix: Math.floor(Date.now() / 1000) + 24 * 3600 };
        return baseAvailable();
      }
      if (cmd === 'skip_update_version') {
        prefs = { ...prefs, skippedVersion: args.version };
        return baseAvailable();
      }
      if (cmd === 'set_update_preferences') {
        prefs = { ...prefs, autoCheck: args.autoCheck, includePrerelease: args.includePrerelease };
        return baseAvailable();
      }
      if (cmd === 'open_release_url') return undefined;
      throw new Error(`unexpected cmd: ${cmd}`);
    },
  });

  // Wait for initial auto-check to settle
  await new Promise(r => setTimeout(r, 35));

  // Banner & nav dot appear WITHOUT stealing focus from #cmdIn!
  assert.equal(activeElement, cmdInput);
  assert.equal(updateBanner.hidden, false);
  assert.equal(updateBannerVer.textContent, 'v2.1.0-alpha.3');
  assert.equal(settingsNavDot.hidden, false);
  assert.equal(settingsNavDot.dataset.state, 'available');
  assert.equal(desktopSectionDot.hidden, false);
  assert.equal(desktopSectionDot.dataset.state, 'available');
  assert.match(openSettings.getAttribute('aria-label'), /v2\.1\.0-alpha\.3/);

  // Open dialog from banner button -> remembers opener, focuses primary download button, renders plain-text notes
  updateBannerOpenBtn.focus();
  updateBannerOpenBtn.dispatchEvent(new Event('click'));
  assert.equal(updateDialog.open, true);
  assert.equal(activeElement, updateDialogDownloadBtn);
  assert.equal(updateDialogCurVer.textContent, 'v2.1.0-alpha.2');
  assert.equal(updateDialogNewVer.textContent, 'v2.1.0-alpha.3');
  const listEl = updateDialogNotes.children[0];
  assert.equal(listEl.tagName, 'UL');
  assert.equal(listEl.children[0].textContent, '<img src=x onerror=alert(1)> 安全修复');
  assert.equal(listEl.children[0]._innerHTML, '');

  // Clicking backdrop closes dialog and restores focus to opener
  const backdropClickEv = new Event('click');
  Object.defineProperty(backdropClickEv, 'target', { value: updateDialog });
  updateDialog.dispatchEvent(backdropClickEv);
  assert.equal(updateDialog.open, false);
  assert.equal(activeElement, updateBannerOpenBtn);

  // Closing via close button also restores focus
  updateBannerOpenBtn.dispatchEvent(new Event('click'));
  updateDialogCloseBtn.dispatchEvent(new Event('click'));
  assert.equal(updateDialog.open, false);
  assert.equal(activeElement, updateBannerOpenBtn);

  // Download invokes open_release_url with validated GitHub release URL
  updateBannerOpenBtn.dispatchEvent(new Event('click'));
  updateDialogDownloadBtn.dispatchEvent(new Event('click'));
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(
    calls.find(c => c.cmd === 'open_release_url'),
    { cmd: 'open_release_url', args: { url: releaseWithHtmlNote.releaseUrl } },
  );

  // Skip version persists & hides banner and nav dot
  openUpdateDialogBtn.dispatchEvent(new Event('click'));
  updateDialogSkipBtn.dispatchEvent(new Event('click'));
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(
    calls.find(c => c.cmd === 'skip_update_version'),
    { cmd: 'skip_update_version', args: { version: '2.1.0-alpha.3' } },
  );
  assert.equal(updateBanner.hidden, true);
  assert.equal(settingsNavDot.hidden, true);
  assert.equal(desktopSectionDot.hidden, true);
  assert.ok(toasts.some(t => t.includes('已跳过 v2.1.0-alpha.3')));

  // Preference toggle calls set_update_preferences
  prefUpdateAutoCheck.checked = false;
  prefUpdateAutoCheck.dispatchEvent(new Event('change'));
  await new Promise(r => setTimeout(r, 0));
  assert.equal(calls.some(c => c.cmd === 'set_update_preferences' && c.args.autoCheck === false), true);

  // Manual check error shows friendly inline status and restores button
  failManualCheck = true;
  await ctrl.checkManual();
  assert.equal(checkUpdateBtn.disabled, false);
  assert.equal(checkUpdateBtn.getAttribute('aria-busy'), 'false');
  assert.match(updateStatusSummary.textContent, /无法连接更新服务/);

  ctrl.dispose();

  // Silent auto-check error produces zero toasts and leaves status idle
  failAutoCheck = true;
  const silentToasts = [];
  const ctrl2 = initUpdater({
    nativeWindows: true,
    toast: msg => silentToasts.push(msg),
    autoCheckDelayMs: 5,
    invokeFn: async cmd => {
      if (cmd === 'get_update_status') {
        return evaluateUpdateSnapshot({
          currentVersion: '2.1.0-alpha.2',
          preferences: defaultUpdaterPreferences(),
          candidate: null,
          lastCheckedAtUnix: null,
        });
      }
      throw new Error('network down');
    },
  });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(silentToasts.length, 0);
  assert.equal(ctrl2.getSnapshot().state, 'idle');
  ctrl2.dispose();
});

test('updater UI, Warm Ivory hygiene, and chunk isolation guardrails hold', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const stylesCss = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const workbenchCss = readFileSync(new URL('../src/workbench.css', import.meta.url), 'utf8');
  const mainTs = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  const previewTs = readFileSync(new URL('../src/previewSimulator.ts', import.meta.url), 'utf8');
  const notesAiTs = readFileSync(new URL('../src/cloudNotesAi.ts', import.meta.url), 'utf8');
  const notesTs = readFileSync(new URL('../src/cloudNotes.ts', import.meta.url), 'utf8');

  assert.match(html, /id="settingsNavDot"/);
  assert.match(html, /id="desktopSectionDot"/);
  assert.match(html, /id="updateBanner"/);
  assert.match(html, /id="updateDialog"/);
  assert.match(html, /id="checkUpdateBtn"/);
  assert.match(html, /id="prefUpdateAutoCheck"/);
  assert.match(html, /id="prefUpdatePrerelease"/);
  assert.match(html, /id="vaultIdleLockBlade"/);
  assert.match(html, /id="prefVaultLockOnHide"/);
  assert.match(html, /id="cloudVaultCurPw"[^>]*autocomplete="new-password"/);
  // Tech P1-2: no conflicting data-tauri-drag-region attribute on titlebar spacer
  assert.doesNotMatch(html, /data-tauri-drag-region/);

  // UI P1-1, P1-2, P1-3, P1-4, P2-3, P2-4 guardrails
  assert.match(stylesCss, /\.cnAiSensitiveWarn\s+\.micro-btn\.accent\s*\{[^}]*background:\s*var\(--ov-accent-btn\);[^}]*color:\s*var\(--ov-on-accent\);/);
  assert.match(stylesCss, /\.diag-strip\s*\{[^}]*flex-wrap:\s*wrap;[^}]*var\(--sans\)/);
  assert.match(stylesCss, /\.diag-strip\s+\.diag-values\s*\{[^}]*align-items:\s*flex-start;/);
  assert.doesNotMatch(workbenchCss, /--fs-md/);
  assert.match(workbenchCss, /\.update-dialog-hd\s+h2\s*\{[^}]*font-size:\s*var\(--fs-h3\);/);
  assert.match(mainTs, /dialog\[open\]:not\(\.wb-panel\)/);
  assert.match(previewTs, /dialog\[open\]:not\(\.wb-panel\)/);
  assert.doesNotMatch(notesAiTs, /Google OAuth 密钥/);
  assert.match(notesTs, /aiProposalNoteId\s*=\s*null;\s*\n\s*pendingSensitiveAi\s*=\s*null;/);

  assert.ok(workbenchCss.includes('#updateDialogNotes'));
  assert.doesNotMatch(workbenchCss.replace(/\/\*[\s\S]*?\*\//g, ''), /backdrop-filter\s*:/i);
  assert.doesNotMatch(workbenchCss, /:has\(/);

  // Dynamically imported only — never statically pulled into entry, capsule, or quick-chat
  assert.doesNotMatch(mainTs, /^import .*updater/m);
  assert.match(mainTs, /import\('\.\/updater'\)/);

  // Verify dist chunk isolation when built
  const distDir = new URL('../dist', import.meta.url);
  if (existsSync(new URL('../dist/index.html', import.meta.url))) {
    const assetsPath = join(distDir.pathname, 'assets');
    const assets = readdirSync(assetsPath);
    for (const prefix of ['index', 'chat', 'cloud']) {
      const file = assets.find(f => f.startsWith(`${prefix}-`) && f.endsWith('.js'));
      assert.ok(file);
      const code = readFileSync(join(assetsPath, file), 'utf8');
      for (const m of code.matchAll(/from\s*["'](\.\/[^"']+)["']/g)) {
        assert.doesNotMatch(m[1], /updater-/);
      }
    }
  }
});
