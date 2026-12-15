/**
 * Pure ribbon model for the notes canvas: stable tab ids, Word-like
 * groups per tab, action coverage against IMPLEMENTED_ACTIONS, and
 * the collapsed-group storage helpers (localStorage-like injection).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_RIBBON_TAB_ID,
  IMPLEMENTED_ACTIONS,
  RIBBON_GROUPS,
  RIBBON_GROUPS_STORAGE_KEY,
  RIBBON_TABS,
  flattenRibbonItems,
  groupsForTab,
  readRibbonCollapsed,
  ribbonGroupStateKey,
  toggleRibbonGroup,
} from '../src/notes/ribbonModel.js';

function fakeStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    getItem(key) {
      return key in data ? data[key] : null;
    },
    setItem(key, value) {
      data[key] = String(value);
    },
  };
}

test('RIBBON_TABS exposes the six Word-like tabs with stable ids', () => {
  assert.deepEqual(RIBBON_TABS, [
    { id: 'home', label: 'Accueil' },
    { id: 'insert', label: 'Insertion' },
    { id: 'draw', label: 'Dessin' },
    { id: 'layout', label: 'Mise en page' },
    { id: 'review', label: 'Révision' },
    { id: 'view', label: 'Affichage' },
  ]);
  assert.equal(DEFAULT_RIBBON_TAB_ID, 'home');
});

test('every tab defines labelled groups and every item action is implemented', () => {
  for (const tab of RIBBON_TABS) {
    const groups = groupsForTab(tab.id);
    assert.ok(groups.length > 0, `${tab.id} has groups`);
    assert.equal(RIBBON_GROUPS[tab.id], groups);
    const itemIds = new Set();
    for (const group of groups) {
      assert.ok(group.id && group.label, `${tab.id} group is labelled`);
      assert.ok(group.items.length > 0, `${tab.id}:${group.id} has items`);
      for (const entry of group.items) {
        assert.ok(entry.id && entry.label, `${tab.id}:${group.id} item is labelled`);
        assert.ok(
          IMPLEMENTED_ACTIONS.has(entry.action),
          `${tab.id}:${group.id} item ${entry.id} action ${entry.action} is implemented`,
        );
        assert.ok(!itemIds.has(entry.id), `${tab.id} item id ${entry.id} is unique per tab`);
        itemIds.add(entry.id);
      }
    }
  }
});

test('Word-like groups land on their expected tabs', () => {
  const groupLabels = (tabId) => groupsForTab(tabId).map((group) => group.label);
  const actions = (tabId) => flattenRibbonItems(tabId).map((entry) => entry.action);

  assert.deepEqual(groupLabels('home'), ['Outils', 'Texte', 'Presse-papiers', 'Édition']);
  assert.ok(actions('home').includes('select'));
  assert.ok(actions('home').includes('formatBold'));
  assert.ok(actions('home').includes('formatBullet'));
  assert.ok(actions('home').includes('palette'));

  assert.ok(actions('insert').includes('shapeRect'));
  assert.ok(actions('insert').includes('shapeEllipse'));
  assert.ok(actions('insert').includes('shapeArrow'));
  assert.ok(actions('insert').includes('table'));
  assert.ok(actions('insert').includes('link'));
  assert.ok(actions('insert').includes('image'));

  assert.ok(actions('draw').includes('inkPen'));
  assert.ok(actions('draw').includes('inkHighlighter'));
  assert.ok(actions('draw').includes('palette'));

  const backgrounds = flattenRibbonItems('layout')
    .filter((entry) => entry.action === 'background')
    .map((entry) => entry.value);
  assert.deepEqual(backgrounds, ['blank', 'dots', 'grid', 'lines']);
  assert.ok(actions('layout').includes('pageRailToggle'));
  assert.ok(actions('layout').includes('zoomReset'));

  assert.ok(actions('review').includes('insertTask'));
  assert.ok(actions('review').includes('clearFind'));
  assert.ok(actions('review').includes('exportJson'));
  assert.ok(actions('review').includes('tagList'));

  assert.ok(actions('view').includes('zoomOut'));
  assert.ok(actions('view').includes('zoomIn'));
  assert.ok(actions('view').includes('zoomReset'));
  assert.ok(actions('view').includes('fitPage'));
  assert.ok(actions('view').includes('pageRailToggle'));
});

test('groupsForTab falls back to home for unknown tabs', () => {
  assert.equal(groupsForTab('nope'), groupsForTab('home'));
  assert.equal(groupsForTab(''), groupsForTab('home'));
  assert.equal(groupsForTab(undefined), groupsForTab('home'));
  assert.equal(groupsForTab(null), groupsForTab('home'));
});

test('ribbonGroupStateKey joins tab and group ids', () => {
  assert.equal(ribbonGroupStateKey('home', 'tools'), 'home:tools');
  assert.equal(ribbonGroupStateKey('layout', 'fond'), 'layout:fond');
});

test('readRibbonCollapsed reads JSON state from a fake storage', () => {
  const storage = fakeStorage({
    [RIBBON_GROUPS_STORAGE_KEY]: JSON.stringify({ 'home:tools': true, 'view:zoom': true }),
  });
  assert.deepEqual(readRibbonCollapsed(storage), { 'home:tools': true, 'view:zoom': true });
  assert.deepEqual(readRibbonCollapsed(fakeStorage()), {});
  assert.deepEqual(readRibbonCollapsed(null), {});
  assert.deepEqual(readRibbonCollapsed(undefined), {});
});

test('readRibbonCollapsed tolerates corrupt or hostile storage', () => {
  assert.deepEqual(readRibbonCollapsed(fakeStorage({ [RIBBON_GROUPS_STORAGE_KEY]: 'not json' })), {});
  assert.deepEqual(readRibbonCollapsed(fakeStorage({ [RIBBON_GROUPS_STORAGE_KEY]: '[1,2]' })), {});
  assert.deepEqual(readRibbonCollapsed({
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
  }), {});
  // Only `true` values with a "tab:group" key survive normalization.
  assert.deepEqual(
    readRibbonCollapsed(fakeStorage({
      [RIBBON_GROUPS_STORAGE_KEY]: JSON.stringify({ 'home:tools': true, 'home:x': false, junk: true }),
    })),
    { 'home:tools': true },
  );
});

test('toggleRibbonGroup round-trips through fake storage', () => {
  const storage = fakeStorage();
  const once = toggleRibbonGroup(storage, 'home', 'tools');
  assert.deepEqual(once, { 'home:tools': true });
  assert.deepEqual(readRibbonCollapsed(storage), { 'home:tools': true });
  assert.deepEqual(JSON.parse(storage.data[RIBBON_GROUPS_STORAGE_KEY]), { 'home:tools': true });

  const twice = toggleRibbonGroup(storage, 'home', 'tools');
  assert.deepEqual(twice, {});
  assert.deepEqual(readRibbonCollapsed(storage), {});

  const other = toggleRibbonGroup(storage, 'view', 'zoom');
  assert.deepEqual(other, { 'view:zoom': true });
});

test('toggleRibbonGroup works on a plain state object without mutating it', () => {
  const state = { 'home:tools': true };
  const next = toggleRibbonGroup(state, 'draw', 'stylo');
  assert.deepEqual(next, { 'home:tools': true, 'draw:stylo': true });
  assert.deepEqual(state, { 'home:tools': true }, 'input untouched');
  assert.deepEqual(toggleRibbonGroup(state, 'home', 'tools'), {});
  assert.deepEqual(toggleRibbonGroup(null, 'home', 'tools'), { 'home:tools': true });
});

test('toggleRibbonGroup still returns state when persistence throws', () => {
  const hostile = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
  };
  assert.deepEqual(toggleRibbonGroup(hostile, 'home', 'tools'), { 'home:tools': true });
});

test('flattenRibbonItems is deterministic and carries group context', () => {
  const first = flattenRibbonItems('home');
  const second = flattenRibbonItems('home');
  assert.deepEqual(first, second);
  assert.deepEqual(
    first.map((entry) => entry.id),
    ['select', 'hand', 'eraser', 'text', 'sticky', 'task', 'copy', 'paste', 'duplicate', 'delete', 'find', 'formatBold', 'formatBullet', 'palette'],
  );
  assert.equal(first[0].tabId, 'home');
  assert.equal(first[0].groupId, 'tools');
  assert.equal(first[0].groupLabel, 'Outils');
  assert.equal(first[3].groupId, 'text');
  // Unknown tabs flatten the home tab.
  assert.deepEqual(flattenRibbonItems('nope'), first);
});
