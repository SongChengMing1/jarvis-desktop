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
    quickChatHotkeyEnabled: true,
    theme: 'ivory',
    fontSize: 'standard',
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
    quickChatHotkeyEnabled: true,
    theme: 'ivory',
    fontSize: 'standard',
  });

  const invalid = normalizePreferences({
    trendingPeriod: 'yearly',
    trendingModelId: '  custom-id  ',
    quickChatHotkeyEnabled: false,
    theme: 'slate',
    fontSize: 'comfortable',
  }, 'legacy-ignored');
  assert.equal(invalid.trendingPeriod, 'daily');
  assert.equal(invalid.trendingModelId, 'custom-id');
  assert.equal(invalid.quickChatHotkeyEnabled, false);
  assert.equal(invalid.theme, 'slate');
  assert.equal(invalid.fontSize, 'comfortable');

  assert.equal(sameTrendingPreferences(base, { ...base }), true);
  assert.equal(sameTrendingPreferences(base, { ...base, trendingModelId: 'm2' }), false);
});

test('unified settings navigation enforces inline unsaved banner across 5 streamlined sections', async t => {
  const sections = [
    ['models', 'aiForm'],
    ['feeds', 'feedSettings'],
    ['trending', 'trendingSettings'],
    ['cloud', 'cloudConnectPane'],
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
  assert.equal(nav[4].attrs['aria-pressed'], 'true');

  settings.setSectionDirty('desktop', true);
  assert.equal(nav[4].dataset.dirty, 'true');

  // Switching tab while dirty opens inline banner instead of losing changes.
  nav[2].onclick();
  assert.equal(nodes.settingsUnsaved.hidden, false);
  assert.match(nodes.settingsUnsavedText.textContent, /外观与入口/);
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
  assert.equal(nav[4].dataset.dirty, 'false');
  assert.equal(nodes.desktopSettings.hidden, true);
  assert.equal(nodes.trendingSettings.hidden, false);

  // Leaving settings tab via requestLeaveSettings guards dirty edits cleanly.
  let leftCount = 0;
  settings.requestLeaveSettings(() => { leftCount++; });
  assert.equal(leftCount, 1);

  settings.setSectionDirty('desktop', true);
  settings.requestLeaveSettings(() => { leftCount++; });
  assert.equal(leftCount, 1);
  assert.equal(nodes.settingsUnsaved.hidden, false);
  assert.match(nodes.settingsUnsavedText.textContent, /离开设置/);
  nodes.settingsKeepEditing.onclick();
  assert.equal(nodes.settingsUnsaved.hidden, true);
  assert.equal(leftCount, 1);

  settings.requestLeaveSettings(() => { leftCount++; });
  nodes.settingsDiscardChanges.onclick();
  assert.equal(leftCount, 2);
  assert.equal(resetDesktop, 2);
  assert.equal(nav[4].dataset.dirty, 'false');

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

test('Trove Warm Ivory single-workbench markup purges removed legacy modules and keeps zero backdrop-filter', async t => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const workbenchCss = readFileSync(new URL('../src/workbench.css', import.meta.url), 'utf8');
  const baseCss = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

  // Warm Ivory is the default theme, standard font size is default, and Trove is the active brand.
  assert.match(html, /<html[^>]+data-theme="ivory"/);
  assert.match(html, /<html[^>]+data-font-size="standard"/);
  assert.match(html, /<title>Trove · 案匣<\/title>/);
  assert.match(html, /<textarea[^>]+id="cmdIn"[^>]+rows="1"/);
  assert.match(html, /id="chatLogWrap"/);
  assert.match(html, /id="newsSourceFilter"/);
  assert.match(html, /id="newsSearch"/);
  assert.match(html, /id="trendSearch"/);
  assert.match(html, /id="appearanceThemes"/);
  assert.match(html, /id="fontSizeBlade"/);
  assert.match(html, /<span>外观入口<\/span>/);

  // Multi-theme & font-size token blocks + WCAG toggle contrast & focus ring exist in CSS.
  for (const theme of ['ivory', 'sage', 'espresso', 'slate']) {
    assert.match(baseCss, new RegExp(`html\\[data-theme="${theme}"\\]`));
  }
  for (const size of ['compact', 'standard', 'comfortable', 'large']) {
    assert.match(baseCss, new RegExp(`html\\[data-font-size="${size}"\\]`));
  }
  assert.match(baseCss, /input\.hud-toggle\[type="checkbox"\]:checked::after\s*\{[^}]*background:\s*var\(--ov-on-accent\)/);
  assert.match(workbenchCss, /#dockRoot:focus-within\s*\{[^}]*border-color:\s*var\(--ov-accent-line\)/);

  // Single Main Workbench rail + Quick Chat popover + single Side Floating Capsule exist.
  assert.match(html, /id="workbenchShell"/);
  assert.match(html, /id="wbRail"/);
  assert.match(html, /data-tab="chat"/);
  assert.match(html, /data-tab="news"/);
  assert.match(html, /data-tab="trending"/);
  assert.match(html, /data-tab="cloud"/);
  assert.match(html, /data-tab="settings"/);
  assert.match(html, /id="quickChatRoot"/);
  assert.match(html, /id="edgeCapsule"/);
  assert.match(html, /id="prefQuickChatHotkey"/);
  assert.match(html, /id="prefCapsuleEnabled"/);

  // Removed legacy modules and old 3-pill split are completely purged from markup.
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
    'id="pillNews"',
    'id="pillTrending"',
    'id="pillCloud"',
  ]) {
    assert.equal(html.includes(legacyId), false, `legacy element ${legacyId} should be removed`);
  }

  // Zero gray helper paragraphs in settings panes and zero backdrop-filter in CSS.
  for (const id of ['aiForm', 'feedSettings', 'trendingSettings', 'cloudConnectPane', 'desktopSettings']) {
    const block = html.match(new RegExp(`id="${id}"[\\s\\S]*?(?=</(?:form|section)>)`))?.[0] ?? '';
    assert.ok(block.length > 0, `expected settings pane #${id}`);
    assert.doesNotMatch(block, /<p\b|<small\b/, `#${id} should not contain inline gray helper text`);
  }
  assert.doesNotMatch(baseCss, /backdrop-filter\s*:/i);
  assert.doesNotMatch(workbenchCss, /backdrop-filter\s*:/i);
  assert.match(workbenchCss, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);

  // Guardrails for Single Workbench, inline Quick Chat, and Side Capsule styles.
  assert.match(workbenchCss, /#workbenchShell\s*\{/);
  assert.match(workbenchCss, /\.period-pills\s*\{/);
  assert.match(workbenchCss, /#edgeCapsule\s*\{/);
  assert.match(workbenchCss, /#dockRoot #dockModelPop\s*\{/);
  assert.match(workbenchCss, /#dockRoot #reply\.show\s*\{/);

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
