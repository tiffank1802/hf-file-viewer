import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_PREFERENCES,
  detectBrowserOs,
  explorerPreferences,
  resolveExplorerOs,
} from '../src/utils/explorer.js';

test('osStyle vaut auto par défaut et rejette les valeurs inconnues', () => {
  assert.equal(DEFAULT_PREFERENCES.osStyle, 'auto');
  assert.equal(explorerPreferences({}).osStyle, 'auto');
  assert.equal(explorerPreferences({ osStyle: 'windows' }).osStyle, 'windows');
  assert.equal(explorerPreferences({ osStyle: 'linux' }).osStyle, 'linux');
  assert.equal(explorerPreferences({ osStyle: 'macos' }).osStyle, 'macos');
  assert.equal(explorerPreferences({ osStyle: 'amiga' }).osStyle, 'auto');
});

test('detectBrowserOs détecte macOS, Windows et Linux GNOME', () => {
  assert.equal(detectBrowserOs({ platform: 'Win32', userAgent: '' }), 'windows');
  assert.equal(detectBrowserOs({ platform: 'MacIntel', userAgent: '' }), 'macos');
  assert.equal(detectBrowserOs({ platform: 'Linux x86_64', userAgent: '' }), 'linux');
  assert.equal(detectBrowserOs({ userAgentData: { platform: 'Windows' } }), 'windows');
  assert.equal(detectBrowserOs(null), 'macos');
});

test('resolveExplorerOs respecte le choix explicite avant la détection auto', () => {
  const winNav = { platform: 'Win32' };
  assert.equal(resolveExplorerOs('auto', winNav), 'windows');
  assert.equal(resolveExplorerOs('linux', winNav), 'linux');
  assert.equal(resolveExplorerOs('macos', winNav), 'macos');
});
