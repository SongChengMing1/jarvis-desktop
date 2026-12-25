import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APPEARANCE_CACHE_KEY,
  applyAppearanceToDocument,
  defaultPreferences,
  loadCachedAppearance,
  loadPreviewPreferences,
  normalizeFontSize,
  normalizePreferences,
  normalizeTheme,
  saveCachedAppearance,
  savePreviewPreferences,
} from '../src/preferences.ts';

function mockLocalStorage(t) {
  const store = new Map();
  const storage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(String(key), String(value)); },
    removeItem: key => { store.delete(key); },
    clear: () => { store.clear(); },
  };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'localStorage', old);
    else delete globalThis.localStorage;
  });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  return { store, storage };
}

test('theme and font size normalizers accept all 4 presets and map legacy/unknown values safely', () => {
  for (const theme of ['ivory', 'sage', 'espresso', 'slate']) {
    assert.equal(normalizeTheme(theme), theme);
    assert.equal(normalizeTheme(`  ${theme}  `), theme);
  }
  for (const invalid of ['jarvis', 'ice-blue', '', null, undefined, 42]) {
    assert.equal(normalizeTheme(invalid), 'ivory');
  }

  for (const size of ['compact', 'standard', 'comfortable', 'large']) {
    assert.equal(normalizeFontSize(size), size);
    assert.equal(normalizeFontSize(` ${size} `), size);
  }
  for (const invalid of ['huge', 'xs', '', null, undefined, 16]) {
    assert.equal(normalizeFontSize(invalid), 'standard');
  }
});

test('first-paint appearance cache saves, loads, and recovers from corrupt JSON', t => {
  const { store } = mockLocalStorage(t);

  assert.deepEqual(loadCachedAppearance(), { theme: 'ivory', fontSize: 'standard' });

  assert.equal(saveCachedAppearance('espresso', 'comfortable'), true);
  assert.equal(
    store.get(APPEARANCE_CACHE_KEY),
    JSON.stringify({ theme: 'espresso', fontSize: 'comfortable' }),
  );
  assert.deepEqual(loadCachedAppearance(), { theme: 'espresso', fontSize: 'comfortable' });

  // Corrupt or legacy cache payloads fall back safely.
  store.set(APPEARANCE_CACHE_KEY, '{broken-json');
  assert.deepEqual(loadCachedAppearance(), { theme: 'ivory', fontSize: 'standard' });

  store.set(APPEARANCE_CACHE_KEY, JSON.stringify({ theme: 'jarvis', fontSize: 'giant' }));
  assert.deepEqual(loadCachedAppearance(), { theme: 'ivory', fontSize: 'standard' });
});

test('applyAppearanceToDocument writes normalized data-theme and data-font-size attributes', () => {
  const fakeDoc = { documentElement: { dataset: {} } };
  const applied = applyAppearanceToDocument('sage', 'large', fakeDoc);
  assert.deepEqual(applied, { theme: 'sage', fontSize: 'large' });
  assert.equal(fakeDoc.documentElement.dataset.theme, 'sage');
  assert.equal(fakeDoc.documentElement.dataset.fontSize, 'large');

  const fallback = applyAppearanceToDocument('jarvis', 'xl', fakeDoc);
  assert.deepEqual(fallback, { theme: 'ivory', fontSize: 'standard' });
  assert.equal(fakeDoc.documentElement.dataset.theme, 'ivory');
  assert.equal(fakeDoc.documentElement.dataset.fontSize, 'standard');
});

test('preview preferences persist theme and fontSize and sync the first-paint cache', t => {
  mockLocalStorage(t);
  const next = normalizePreferences({
    ...defaultPreferences(),
    theme: 'slate',
    fontSize: 'compact',
    trendingPeriod: 'monthly',
  });

  assert.equal(savePreviewPreferences(next), true);
  assert.deepEqual(loadPreviewPreferences(), next);
  assert.deepEqual(loadCachedAppearance(), { theme: 'slate', fontSize: 'compact' });
});
