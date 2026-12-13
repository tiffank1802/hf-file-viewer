import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveSaveStatus } from '../src/reader/saveStatus.js';

test('deriveSaveStatus: saving wins over error, pending and saved', () => {
  assert.deepEqual(
    deriveSaveStatus({ authenticated: true, saving: true, error: 'boom', pendingCount: 2, lastSavedAt: 1000 }),
    { kind: 'saving', label: 'Enregistrement…' },
  );
  assert.deepEqual(
    deriveSaveStatus({ authenticated: false, saving: true, error: 'boom', pendingCount: 1, lastSavedAt: 1000 }),
    { kind: 'saving', label: 'Enregistrement…' },
  );
});

test('deriveSaveStatus: error wins over pending and saved', () => {
  assert.deepEqual(
    deriveSaveStatus({ authenticated: true, saving: false, error: 'boom', pendingCount: 2, lastSavedAt: 1000 }),
    { kind: 'error', label: 'Échec de sauvegarde — réessaie' },
  );
  assert.deepEqual(
    deriveSaveStatus({ authenticated: false, saving: false, error: 'boom', pendingCount: 1, lastSavedAt: 1000 }),
    { kind: 'error', label: 'Échec de sauvegarde — réessaie' },
  );
  // A direct-API failure with nothing queued still surfaces as an error.
  assert.deepEqual(
    deriveSaveStatus({ authenticated: true, error: 'boom', pendingCount: 0, lastSavedAt: 1000 }),
    { kind: 'error', label: 'Échec de sauvegarde — réessaie' },
  );
});

test('deriveSaveStatus: guest pending beats saved and asks for login', () => {
  assert.deepEqual(
    deriveSaveStatus({ authenticated: false, pendingCount: 1, lastSavedAt: 1000 }),
    { kind: 'pending-guest', label: 'Modifications en attente — connecte-toi pour les sauvegarder' },
  );
  assert.deepEqual(
    deriveSaveStatus({ authenticated: false, pendingCount: 3, lastSavedAt: null }),
    { kind: 'pending-guest', label: 'Modifications en attente — connecte-toi pour les sauvegarder' },
  );
});

test('deriveSaveStatus: authenticated pending beats saved', () => {
  assert.deepEqual(
    deriveSaveStatus({ authenticated: true, pendingCount: 1, lastSavedAt: 1000 }),
    { kind: 'pending', label: 'Synchronisation en attente…' },
  );
});

test('deriveSaveStatus: saved when a numeric lastSavedAt is present and nothing is pending', () => {
  assert.deepEqual(
    deriveSaveStatus({ authenticated: true, lastSavedAt: 1000 }),
    { kind: 'saved', label: 'Modifications enregistrées' },
  );
  assert.deepEqual(
    deriveSaveStatus({ authenticated: false, lastSavedAt: 0 }),
    { kind: 'saved', label: 'Modifications enregistrées' },
  );
});

test('deriveSaveStatus: idle when nothing happened', () => {
  assert.deepEqual(
    deriveSaveStatus({ authenticated: true }),
    { kind: 'idle', label: 'Aucune modification' },
  );
  assert.deepEqual(
    deriveSaveStatus({ authenticated: false, pendingCount: 0, lastSavedAt: null, error: '' }),
    { kind: 'idle', label: 'Aucune modification' },
  );
  assert.deepEqual(deriveSaveStatus({}), { kind: 'idle', label: 'Aucune modification' });
  assert.deepEqual(deriveSaveStatus(), { kind: 'idle', label: 'Aucune modification' });
});

test('deriveSaveStatus: the pinned `now` does not change the fixed labels', () => {
  assert.deepEqual(
    deriveSaveStatus({ authenticated: true, lastSavedAt: 1000, now: 2000 }),
    { kind: 'saved', label: 'Modifications enregistrées' },
  );
});
