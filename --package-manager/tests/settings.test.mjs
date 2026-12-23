import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  defaultPreferences,
  normalizePreferences,
  sameTrendingPreferences,
} from '../src/preferences.ts';

function mockNode(id = '', dataset = {}, attrs = {}) {
  return Object.assign(new EventTarget(), {
    id,
    dataset: { ...dataset },
    hidden: false,
    open: false,
    scrollTop: 0,
    textContent: '',
    attrs: { ...attrs },
    setAttribute(name, value) { this.attrs[name] = value; },
    getAttribute(name) { return this.attrs[name] ?? null; },
    showModal() { this.open = true; },
    close() {
      this.open = false;
      this.dispatchEvent(new Event('close'));
    },
    focus() { this.focused = true; },
  });
}

test('preferences normalize defaults, ignore legacy v1 fields, and preserve trending model id', () => {
  const base = defaultPreferences();
  assert.deepEqual(base, {
    trendingPeriod: 'daily',
    trendingModelId: '',
  });

  const migrated = normalizePreferences({
    theme: 'jarvis',
    performanceMode: 'eco',
    hideDesktopIcons: true,
    orbitRotation: true,
    trendingPeriod: 'weekly',
  }, 'legacy-model-1');
  assert.deepEqual(migrated, {
    trendingPeriod: 'weekly',
    trendingModelId: 'legacy-model-1',
  });

  const invalid = normalizePreferences({
    trendingPeriod: 'yearly',
    trendingModelId: '  custom-id  ',
  }, 'legacy-ignored');
  assert.equal(invalid.trendingPeriod, 'daily');
  assert.equal(invalid.trendingModelId, 'custom-id');

  assert.equal(sameTrendingPreferences(base, { ...base }), true);
  assert.equal(sameTrendingPreferences(base, { ...base, trendingModelId: 'm2' }), false);
});

test('unified settings navigation enforces inline unsaved banner across 4 streamlined sections', async t => {
  const sections = [
    ['models', 'aiForm'],
    ['feeds', 'feedSettings'],
    ['trending', 'trendingSettings'],
    ['desktop', 'desktopSettings'],
  ];
  const nodes = {
    settingsDialog: mockNode('settingsDialog'),
    settingsMain: mockNode('settingsMain'),
    settingsUnsaved: Object.assign(mockNode('settingsUnsaved'), { hidden: true }),
    settingsUnsavedText: mockNode('settingsUnsavedText'),
    settingsKeepEditing: mockNode('settingsKeepEditing'),
    settingsDiscardChanges: mockNode('settingsDiscardChanges'),
    openSettings: mockNode('openSettings'),
    closeSettings: mockNode('closeSettings'),
  };
  const nav = sections.map(([section, panelId]) => {
    nodes[panelId] = mockNode(panelId);
    return mockNode('', { section }, { 'aria-controls': panelId });
  });

  const mocks = {
    document: {
      getElementById: id => nodes[id] ?? null,
      querySelectorAll: selector => selector === '#settingsNav button' ? nav : [],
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

  const settings = await import(`../src/settings.ts?case=${Date.now()}`);
  settings.configureSettingsHost({ standalone: false });
  settings.setupSettings(false, () => {});

  let prepared = 0;
  let modelsNotified = 0;
  let resetDesktop = 0;
  nodes.settingsDialog.addEventListener('prepare-settings', () => { prepared++; });
  nodes.settingsDialog.addEventListener('models-changed', () => { modelsNotified++; });
  settings.registerSectionReset('desktop', () => { resetDesktop++; });

  settings.openSettings('desktop');
  assert.equal(nodes.settingsDialog.open, true);
  assert.equal(prepared, 1);
  assert.equal(nodes.desktopSettings.hidden, false);
  assert.equal(nodes.trendingSettings.hidden, true);
  assert.equal(nav[3].attrs['aria-pressed'], 'true');

  settings.setSectionDirty('desktop', true);
  assert.equal(nav[3].dataset.dirty, 'true');

  // Switching tab while dirty opens inline banner instead of losing changes.
  nav[2].onclick();
  assert.equal(nodes.settingsUnsaved.hidden, false);
  assert.match(nodes.settingsUnsavedText.textContent, /桌面与窗口/);
  assert.match(nodes.settingsUnsavedText.textContent, /GitHub 热榜/);
  assert.equal(nodes.desktopSettings.hidden, false);
  assert.equal(nodes.trendingSettings.hidden, true);

  // Keeping editing dismisses banner without resetting.
  nodes.settingsKeepEditing.onclick();
  assert.equal(nodes.settingsUnsaved.hidden, true);
  assert.equal(resetDesktop, 0);

  // Confirming discard resets section and completes switch.
  nav[2].onclick();
  nodes.settingsDiscardChanges.onclick();
  assert.equal(resetDesktop, 1);
  assert.equal(nav[3].dataset.dirty, 'false');
  assert.equal(nodes.desktopSettings.hidden, true);
  assert.equal(nodes.trendingSettings.hidden, false);

  // Closing while dirty shows inline banner and blocks close until confirmed.
  settings.setSectionDirty('trending', true);
  nodes.closeSettings.onclick();
  assert.equal(nodes.settingsDialog.open, true);
  assert.equal(nodes.settingsUnsaved.hidden, false);
  assert.match(nodes.settingsUnsavedText.textContent, /关闭设置/);
  nodes.settingsDiscardChanges.onclick();
  assert.equal(nodes.settingsDialog.open, false);

  settings.notifyModelsChanged();
  assert.equal(modelsNotified, 1);
});

test('v2 Warm Ivory modular overlay markup purges removed legacy modules and keeps zero backdrop-filter', async t => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const overlayCss = readFileSync(new URL('../src/overlay.css', import.meta.url), 'utf8');
  const baseCss = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

  // Warm Ivory is the sole default theme.
  assert.match(html, /<html[^>]+data-theme="ivory"/);

  // All 3 independent vertical edge pills exist; Cloud Vault button is removed from bottom dock.
  assert.match(html, /id="pillNews"[^>]*data-module="news"/);
  assert.match(html, /id="pillTrending"[^>]*data-module="trending"/);
  assert.match(html, /id="pillCloud"[^>]*data-module="cloud"/);
  const cmdDock = html.match(/<div id="cmd">[\s\S]*?<\/div>/)?.[0] ?? '';
  assert.match(cmdDock, /id="toggleChat"/);
  assert.match(cmdDock, /id="openSettings"/);
  assert.doesNotMatch(cmdDock, /openCloudVault|云匣/i);

  // Removed legacy modules are completely purged from markup.
  for (const legacyId of [
    'id="bg"',
    'id="clock"',
    'id="sys"',
    'id="horizon"',
    'id="term"',
    'id="core"',
    'id="orbit"',
    'id="projectActions"',
    'id="projectDialog"',
    'id="wslDialog"',
    'id="horizonDialog"',
    'id="horizonSettings"',
    'id="themeModeCards"',
    'id="prefHideIcons"',
    'id="prefPerfMode"',
  ]) {
    assert.equal(html.includes(legacyId), false, `legacy element ${legacyId} should be removed`);
  }

  // Zero gray helper paragraphs in settings panes and zero backdrop-filter in CSS.
  for (const id of ['aiForm', 'feedSettings', 'trendingSettings', 'desktopSettings']) {
    const block = html.match(new RegExp(`id="${id}"[\\s\\S]*?(?=</(?:form|section)>)`))?.[0] ?? '';
    assert.ok(block.length > 0, `expected settings pane #${id}`);
    assert.doesNotMatch(block, /<p\b|<small\b/, `#${id} should not contain inline gray helper text`);
  }
  assert.doesNotMatch(baseCss, /backdrop-filter\s*:/i);
  assert.doesNotMatch(overlayCss, /backdrop-filter\s*:/i);
  assert.match(overlayCss, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);

  // Regression guardrails for standalone windows, ESC handling, header alignment, and popover visibility.
  assert.match(overlayCss, /html\[data-view="dock-models"\] #dockRoot #dockModelPop/);
  assert.match(overlayCss, /\.period-pills\s*\{/);
  assert.match(overlayCss, /\.fg-window > header h2[\s\S]*?margin:\s*0 auto 0 0 !important;/);
  assert.match(overlayCss, /#chatPanel\s*\{[\s\S]*?visibility:\s*visible !important;/);
  assert.match(overlayCss, /\.pill-name\s*\{[\s\S]*?white-space:\s*nowrap;/);
  const mainTs = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(mainTs, /\[role="menu"\]:not\(\[hidden\]\)/);

  // Header live-sync pill flashes cleanly.
  const dialog = mockNode('settingsDialog');
  const liveSync = Object.assign(mockNode('settingsLiveSync'), {
    classes: new Set(),
    classList: {
      add(name) { this.owner.classes.add(name); },
      remove(name) { this.owner.classes.delete(name); },
    },
  });
  liveSync.classList.owner = liveSync;
  const nodes = { settingsDialog: dialog, settingsLiveSync: liveSync };
  const oldDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (oldDoc) Object.defineProperty(globalThis, 'document', oldDoc);
    else delete globalThis.document;
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      getElementById: id => nodes[id] ?? null,
      querySelectorAll: () => [],
    },
  });

  const settings = await import(`../src/settings.ts?liveSync=${Date.now()}`);
  settings.setupSettings(false, () => {});
  settings.flashSettingsSync('✓ 已同步');
  assert.equal(liveSync.textContent, '✓ 已同步');
  assert.equal(liveSync.classes.has('show'), true);
});
