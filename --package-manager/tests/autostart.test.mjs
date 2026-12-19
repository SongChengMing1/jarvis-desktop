import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultAutostartStatus,
  describeAutostartStatus,
  loadPreviewAutostart,
  normalizeAutostartStatus,
  savePreviewAutostart,
} from '../src/autostart.ts';

test('normalizes autostart status defaults and partial payloads', () => {
  assert.deepEqual(defaultAutostartStatus(false), {
    enabled: false,
    supported: false,
    disabledBySystem: false,
    pathMatchesCurrent: false,
    isDevBuild: false,
    registeredCommand: null,
  });

  assert.deepEqual(normalizeAutostartStatus(null, true), defaultAutostartStatus(true));

  const parsed = normalizeAutostartStatus({
    enabled: true,
    disabledBySystem: false,
    pathMatchesCurrent: true,
    isDevBuild: true,
    registeredCommand: '  "C:\\Apps\\JARVIS.exe" --autostart  ',
  }, true);
  assert.deepEqual(parsed, {
    enabled: true,
    supported: true,
    disabledBySystem: false,
    pathMatchesCurrent: true,
    isDevBuild: true,
    registeredCommand: '"C:\\Apps\\JARVIS.exe" --autostart',
  });

  const malformed = normalizeAutostartStatus({
    enabled: 'yes',
    supported: 1,
    disabledBySystem: 'no',
    pathMatchesCurrent: null,
    isDevBuild: 0,
    registeredCommand: '   ',
  }, false);
  assert.deepEqual(malformed, defaultAutostartStatus(false));
});

test('describes all autostart presentation states for native and preview modes', () => {
  const previewOff = describeAutostartStatus(defaultAutostartStatus(true), false);
  assert.equal(previewOff.checked, false);
  assert.equal(previewOff.disabled, false);
  assert.equal(previewOff.badgeTone, 'default');
  assert.match(previewOff.badgeText, /预览.*关闭/);

  const previewOn = describeAutostartStatus({ ...defaultAutostartStatus(true), enabled: true }, false);
  assert.equal(previewOn.checked, true);
  assert.equal(previewOn.badgeTone, 'live');
  assert.match(previewOn.badgeText, /预览.*开启/);

  const unsupported = describeAutostartStatus(defaultAutostartStatus(false), true);
  assert.equal(unsupported.checked, false);
  assert.equal(unsupported.disabled, true);
  assert.equal(unsupported.badgeTone, 'default');
  assert.match(unsupported.badgeText, /不可用/);

  const disabledBySystem = describeAutostartStatus({
    enabled: false,
    supported: true,
    disabledBySystem: true,
    pathMatchesCurrent: true,
    isDevBuild: false,
    registeredCommand: '"C:\\Apps\\JARVIS.exe" --autostart',
  }, true);
  assert.equal(disabledBySystem.checked, false);
  assert.equal(disabledBySystem.disabled, false);
  assert.equal(disabledBySystem.badgeTone, 'cost');
  assert.match(disabledBySystem.badgeText, /系统禁用/);
  assert.match(disabledBySystem.tip, /任务管理器/);

  const pathMismatch = describeAutostartStatus({
    enabled: true,
    supported: true,
    disabledBySystem: false,
    pathMatchesCurrent: false,
    isDevBuild: true,
    registeredCommand: '"D:\\Other\\JARVIS.exe" --autostart',
  }, true);
  assert.equal(pathMismatch.checked, true);
  assert.equal(pathMismatch.badgeTone, 'cost');
  assert.match(pathMismatch.badgeText, /其他路径/);
  assert.match(pathMismatch.tip, /开发构建/);
  assert.match(pathMismatch.tip, /D:\\Other\\JARVIS\.exe/);

  const enabledOk = describeAutostartStatus({
    enabled: true,
    supported: true,
    disabledBySystem: false,
    pathMatchesCurrent: true,
    isDevBuild: false,
    registeredCommand: '"C:\\Apps\\JARVIS.exe" --autostart',
  }, true);
  assert.equal(enabledOk.checked, true);
  assert.equal(enabledOk.badgeTone, 'live');
  assert.equal(enabledOk.badgeText, '已启用');
  assert.match(enabledOk.tip, /--autostart/);

  const offOk = describeAutostartStatus(defaultAutostartStatus(true), true);
  assert.equal(offOk.checked, false);
  assert.equal(offOk.badgeTone, 'default');
  assert.equal(offOk.badgeText, '未启用');
  assert.match(offOk.tip, /CurrentVersion\\Run/);
});

test('loads and saves preview autostart state with storage failure fallback', t => {
  const store = new Map();
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (oldStorage) Object.defineProperty(globalThis, 'localStorage', oldStorage);
    else delete globalThis.localStorage;
  });

  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: key => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, String(value)),
    },
  });

  assert.equal(loadPreviewAutostart().enabled, false);
  assert.equal(savePreviewAutostart(true), true);
  const enabled = loadPreviewAutostart();
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.supported, true);
  assert.equal(enabled.pathMatchesCurrent, true);

  store.set('hud.autostart.preview.v1', '{broken');
  assert.equal(loadPreviewAutostart().enabled, false);

  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('quota'); },
    },
  });
  assert.equal(loadPreviewAutostart().enabled, false);
  assert.equal(savePreviewAutostart(true), false);
});
