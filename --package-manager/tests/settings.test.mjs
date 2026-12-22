import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  ECO_FPS,
  effectiveVisibility,
  targetFrameIntervalMs,
} from '../src/hudPerf.ts';
import {
  defaultPreferences,
  normalizePreferences,
  sameDesktopPreferences,
  sameTrendingPreferences,
} from '../src/preferences.ts';
import {
  applyDocumentTheme,
  getThemePalette,
  normalizeHudTheme,
} from '../src/theme.ts';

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

test('preferences normalize defaults, partial configs, and legacy trending model id', () => {
  const base = defaultPreferences();
  assert.deepEqual(base, {
    theme: 'jarvis',
    performanceMode: 'standard',
    uiScaleMode: 'auto',
    autoOcclusionPause: true,
    hideDesktopIcons: true,
    orbitRotation: true,
    backgroundEffects: true,
    trendingPeriod: 'daily',
    trendingModelId: '',
  });

  const partial = normalizePreferences({ theme: 'ivory', performanceMode: 'eco', trendingPeriod: 'weekly' }, 'legacy-model-1');
  assert.equal(partial.theme, 'ivory');
  assert.equal(partial.performanceMode, 'eco');
  assert.equal(partial.uiScaleMode, 'auto');
  assert.equal(partial.autoOcclusionPause, true);
  assert.equal(partial.hideDesktopIcons, true);
  assert.equal(partial.orbitRotation, true);
  assert.equal(partial.backgroundEffects, true);
  assert.equal(partial.trendingPeriod, 'weekly');
  assert.equal(partial.trendingModelId, 'legacy-model-1');

  const invalid = normalizePreferences({
    theme: 'neon-pink',
    performanceMode: 'turbo',
    uiScaleMode: 'giant',
    autoOcclusionPause: 'no',
    trendingPeriod: 'yearly',
    trendingModelId: '  custom-id  ',
  }, 'legacy-ignored');
  assert.equal(invalid.theme, 'jarvis');
  assert.equal(invalid.performanceMode, 'standard');
  assert.equal(invalid.uiScaleMode, 'auto');
  assert.equal(invalid.autoOcclusionPause, true);
  assert.equal(invalid.trendingPeriod, 'daily');
  assert.equal(invalid.trendingModelId, 'custom-id');

  assert.equal(sameDesktopPreferences(base, { ...base, trendingPeriod: 'monthly' }), true);
  assert.equal(sameDesktopPreferences(base, { ...base, theme: 'ivory' }), false);
  assert.equal(sameDesktopPreferences(base, { ...base, orbitRotation: false }), false);
  assert.equal(sameDesktopPreferences(base, { ...base, uiScaleMode: 'comfortable' }), false);
  assert.equal(sameTrendingPreferences(base, { ...base, orbitRotation: false }), true);
  assert.equal(sameTrendingPreferences(base, { ...base, trendingModelId: 'm2' }), false);
});

test('theme registry normalizes ids, supplies distinct palettes, and syncs document data-theme', t => {
  assert.equal(normalizeHudTheme('ivory'), 'ivory');
  assert.equal(normalizeHudTheme('jarvis'), 'jarvis');
  assert.equal(normalizeHudTheme('unknown'), 'jarvis');

  const jarvis = getThemePalette('jarvis');
  const ivory = getThemePalette('ivory');
  assert.equal(jarvis.hasScanStrip, true);
  assert.equal(ivory.hasScanStrip, false);
  assert.equal(ivory.clock.secArc, '#C47239');
  assert.equal(ivory.clock.handShape, 'dot');
  assert.equal(ivory.gauge.arc, '#C47239');

  const docMock = { documentElement: { dataset: {} } };
  const oldDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (oldDoc) Object.defineProperty(globalThis, 'document', oldDoc);
    else delete globalThis.document;
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: docMock });
  applyDocumentTheme('ivory');
  assert.equal(docMock.documentElement.dataset.theme, 'ivory');
  applyDocumentTheme('jarvis');
  assert.equal(docMock.documentElement.dataset.theme, 'jarvis');
});

test('performance modes control eco 15fps, static 0fps, and occlusion override', () => {
  assert.equal(Math.round(1000 / targetFrameIntervalMs('active', 'eco')), ECO_FPS);
  assert.equal(targetFrameIntervalMs('active', 'static'), Infinity);
  assert.equal(targetFrameIntervalMs('throttled', 'eco'), targetFrameIntervalMs('throttled', 'standard'));

  assert.equal(effectiveVisibility(false, 'paused', true), 'paused');
  assert.equal(effectiveVisibility(false, 'paused', false), 'active');
  assert.equal(effectiveVisibility(false, 'throttled', false), 'active');
  assert.equal(effectiveVisibility(true, 'active', false), 'paused');
});

test('unified settings navigation enforces inline unsaved banner on switch and close', async t => {
  const sections = [
    ['models', 'aiForm'],
    ['feeds', 'feedSettings'],
    ['trending', 'trendingSettings'],
    ['horizon', 'horizonSettings'],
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
  assert.match(nodes.settingsUnsavedText.textContent, /桌面与性能/);
  assert.match(nodes.settingsUnsavedText.textContent, /GitHub 趋势/);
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

test('markup keeps GitHub panel header minimal and omits default language filter in settings', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const ghHeader = html.match(/<section class="panel" id="gh">([\s\S]*?)<div id="repos">/)?.[1] ?? '';
  assert.doesNotMatch(ghHeader, /trendOptions|openSettings|设置/);
  const trendingForm = html.match(/<form id="trendingSettings"[\s\S]*?<\/form>/)?.[0] ?? '';
  assert.match(trendingForm, /id="trendDefaultPeriod"/);
  assert.match(trendingForm, /id="trendDefaultModel"/);
  assert.equal([...trendingForm.matchAll(/<select\b/g)].length, 2);
  assert.doesNotMatch(trendingForm, /Language|langFilter/i);
});

test('Minimalist HUD v3: omits bottom-right toasts, settings telemetry bar, and engineering jargon', async t => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  // Settings panes omit verbose inline <p> / <small> helper blocks, bottom telemetry bar, and info-i icons.
  for (const id of ['aiForm', 'feedSettings', 'trendingSettings', 'desktopSettings']) {
    const block = html.match(new RegExp(`id="${id}"[\\s\\S]*?(?=</(?:form|section)>)`))?.[0] ?? '';
    assert.ok(block.length > 0, `expected settings pane #${id}`);
    assert.doesNotMatch(block, /<p\b|<small\b/, `#${id} should not contain inline gray <p>/<small> helper text`);
  }
  assert.doesNotMatch(html, /id="toasts"/);
  assert.doesNotMatch(html, /id="settingsInspector"|id="settingsInspectorText"/);
  assert.doesNotMatch(html, /class="info-i"|data-tip=|nav-foot/);
  assert.doesNotMatch(html, /DPAPI|hud\.json|MK-VII|CONTROL DECK|id="tag"/);
  assert.match(html, /id="settingsLiveSync"/);
  // Desktop expand buttons use the four-corner expand SVG icon.
  assert.match(html, /id="horizonExpand"[\s\S]*?M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5/);
  assert.match(html, /id="expandNews"[\s\S]*?M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5/);
  assert.match(html, /id="trendExpand"[\s\S]*?M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5/);
  // Stage 09 adaptive display controls live in #desktopSettings without inline helper paragraphs.
  const desktopForm = html.match(/id="desktopSettings"[\s\S]*?(?=<\/form>)/)?.[0] ?? '';
  assert.match(desktopForm, /id="uiScaleBlade"/);
  assert.match(desktopForm, /id="prefUiScale"/);
  assert.match(desktopForm, /id="displayTelemetryBadge"/);
  assert.match(desktopForm, /id="stageScaleBadge"/);
  // Stage 10 autostart toggle lives in #desktopSettings without inline helper paragraphs.
  assert.match(desktopForm, /id="autostartCard"/);
  assert.match(desktopForm, /id="prefAutostart"/);
  assert.match(desktopForm, /id="autostartStateBadge"/);
  // Stage 11 live performance telemetry strip lives in #desktopSettings without badge clutter.
  assert.match(desktopForm, /id="perfTelemetryBar"/);
  assert.match(desktopForm, /id="perfVisibilityBadge"/);
  assert.match(desktopForm, /id="perfFpsBadge"/);
  assert.match(desktopForm, /id="perfProcessBadge"/);
  assert.match(desktopForm, /id="copyPerfReport"/);
  // Stage 14 version badge and open logs button live quietly in #desktopSettings.
  assert.match(desktopForm, /id="appVersionBadge"/);
  assert.match(desktopForm, /id="openLogsDir"/);
  // Stage 13 multi-theme selector lives only in #desktopSettings (dock remains uncluttered) and CSS omits backdrop-filter.
  assert.match(desktopForm, /id="themeModeCards"/);
  assert.match(desktopForm, /data-theme="jarvis"/);
  assert.match(desktopForm, /data-theme="ivory"/);
  assert.match(desktopForm, /id="prefTheme"/);
  const cmdDock = html.match(/<div id="cmd">[\s\S]*?<\/div>/)?.[0] ?? '';
  assert.doesNotMatch(cmdDock, /theme|主题/i);
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /backdrop-filter\s*:/i);
  assert.match(css, /html\[data-theme="ivory"\]/);
  // Command dock keeps gear SVG on settings button, quick model pill, and omits slash command palette.
  assert.match(html, /id="openSettings"[\s\S]*?<svg[\s\S]*?M19\.4 15/);
  assert.match(html, /id="dockModelPill"/);
  assert.doesNotMatch(html, /id="slashBtn"|id="palette"/);
  // Clock omits 30Hz toggle and week number; orbit actions omit orbit-running toggle.
  const clockSection = html.match(/<section class="panel" id="clock">[\s\S]*?<\/section>/)?.[0] ?? '';
  assert.doesNotMatch(clockSection, /perfPill|第 \d+ 周/);
  const orbitActions = html.match(/<div id="projectActions">[\s\S]*?<\/div>/)?.[0] ?? '';
  assert.doesNotMatch(orbitActions, /轨道运行/);

  // Header live-sync pill flashes cleanly without bottom inspector bar.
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
