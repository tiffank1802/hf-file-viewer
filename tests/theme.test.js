import assert from 'node:assert/strict';
import test from 'node:test';

import {
  THEME_CHANGE_EVENT,
  THEME_STORAGE_KEY,
  applyTheme,
  getStoredThemePreference,
  resolveTheme,
} from '../src/theme.js';

test('la clé de stockage et l’événement de changement sont stables', () => {
  assert.equal(THEME_STORAGE_KEY, 'enise-theme');
  assert.equal(THEME_CHANGE_EVENT, 'enise-theme-change');
});

test('resolveTheme : une préférence explicite light/dark ignore le système', () => {
  assert.equal(resolveTheme('light', true), 'light');
  assert.equal(resolveTheme('light', false), 'light');
  assert.equal(resolveTheme('dark', true), 'dark');
  assert.equal(resolveTheme('dark', false), 'dark');
});

test('resolveTheme : system suit le paramètre systemDark', () => {
  assert.equal(resolveTheme('system', true), 'dark');
  assert.equal(resolveTheme('system', false), 'light');
});

test('resolveTheme : null, undefined et valeurs invalides retombent sur le système', () => {
  for (const invalid of [null, undefined, '', 'LIGHT', 'auto', 42, {}, []]) {
    assert.equal(resolveTheme(invalid, true), 'dark', `préférence ${String(invalid)} avec système sombre`);
    assert.equal(resolveTheme(invalid, false), 'light', `préférence ${String(invalid)} avec système clair`);
  }
});

test('resolveTheme : sans paramètre système, le repli Node est clair', () => {
  assert.equal(resolveTheme('system'), 'light');
  assert.equal(resolveTheme(null), 'light');
});

test('getStoredThemePreference : null en l’absence de localStorage', () => {
  assert.equal(getStoredThemePreference(), null);
});

test('getStoredThemePreference : lit, valide et tolère les erreurs de stockage', () => {
  const original = globalThis.localStorage;
  try {
    let stored = 'dark';
    globalThis.localStorage = {
      getItem: (key) => (key === THEME_STORAGE_KEY ? stored : null),
      setItem: (_key, value) => { stored = value; },
    };
    assert.equal(getStoredThemePreference(), 'dark');

    stored = 'system';
    assert.equal(getStoredThemePreference(), 'system');

    stored = 'valeur-inconnue';
    assert.equal(getStoredThemePreference(), null);

    stored = null;
    assert.equal(getStoredThemePreference(), null);

    globalThis.localStorage = {
      getItem: () => { throw new Error('stockage bloqué'); },
      setItem: () => { throw new Error('stockage bloqué'); },
    };
    assert.equal(getStoredThemePreference(), null);
  } finally {
    if (original === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = original;
  }
});

test('applyTheme : sans DOM ni window, ne lève pas et retourne le thème résolu', () => {
  assert.equal(applyTheme('dark'), 'dark');
  assert.equal(applyTheme('light'), 'light');
  // Sans localStorage ni matchMedia, repli clair.
  assert.equal(applyTheme(), 'light');
  assert.equal(applyTheme(null), 'light');
  assert.equal(applyTheme('invalide'), 'light');
});

test('applyTheme : persiste une préférence explicite valide et pose data-theme', () => {
  const originalStorage = globalThis.localStorage;
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const events = [];
  try {
    const backing = new Map();
    globalThis.localStorage = {
      getItem: (key) => (backing.has(key) ? backing.get(key) : null),
      setItem: (key, value) => { backing.set(key, String(value)); },
    };
    globalThis.document = { documentElement: { dataset: {} } };
    globalThis.window = {
      dispatchEvent: (event) => { events.push(event); return true; },
      matchMedia: () => ({ matches: false }),
    };

    assert.equal(applyTheme('dark'), 'dark');
    assert.equal(backing.get(THEME_STORAGE_KEY), 'dark');
    assert.equal(globalThis.document.documentElement.dataset.theme, 'dark');
    assert.equal(events.at(-1).type, THEME_CHANGE_EVENT);
    assert.deepEqual(events.at(-1).detail, { preference: 'dark', theme: 'dark' });

    // Sans argument explicite : re-résolution depuis le stockage, sans réécrire la clé.
    backing.clear();
    backing.set(THEME_STORAGE_KEY, 'light');
    assert.equal(applyTheme(), 'light');
    assert.equal(backing.get(THEME_STORAGE_KEY), 'light');

    // Une préférence invalide ne doit pas écraser le stockage.
    assert.equal(applyTheme('invalide'), 'light'); // repli système clair (matchMedia stubbé)
    assert.equal(backing.get(THEME_STORAGE_KEY), 'light');
  } finally {
    if (originalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = originalStorage;
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});
