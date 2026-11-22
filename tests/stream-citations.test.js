import assert from 'node:assert/strict';
import test from 'node:test';

import { newlyStreamedCitations } from '../src/reader/streamCitations.js';

const s1 = { citationId: 'S1', page: 3, segments: [{ page: 3, quads: [] }] };
const s2 = { citationId: 'S2', page: 5, segments: [{ page: 5, quads: [] }] };

test('citations surface once as their markers appear across deltas', () => {
  const emitted = new Set();
  assert.deepEqual(newlyStreamedCitations('La vitesse ', [s1, s2], emitted), []);
  assert.deepEqual(newlyStreamedCitations('La vitesse intervient au carré [S1]. ', [s1, s2], emitted), [s1]);
  assert.deepEqual(newlyStreamedCitations('La vitesse intervient au carré [S1]. Voir [S2].', [s1, s2], emitted), [s2]);
  assert.deepEqual(newlyStreamedCitations('[S1] [S2] [S1]', [s1, s2], emitted), []);
  assert.deepEqual([...emitted], ['S1', 'S2']);
});

test('an unknown marker is ignored and never becomes a citation anchor', () => {
  const emitted = new Set();
  assert.deepEqual(newlyStreamedCitations('Voir [S9] puis [S1].', [s1], emitted), [s1]);
  assert.deepEqual(newlyStreamedCitations('Encore [S9].', [s1], emitted), []);
  assert.deepEqual([...emitted], ['S1']);
});

test('a late evidence packet replays markers already present in the text', () => {
  const emitted = new Set();
  assert.deepEqual(newlyStreamedCitations('Réponse [S1].', [], emitted), []);
  assert.deepEqual(newlyStreamedCitations('Réponse [S1].', [s1], emitted), [s1]);
  assert.deepEqual(newlyStreamedCitations('Réponse [S1].', [s1], emitted), []);
});

test('only well-formed evidence ids can back a marker', () => {
  const emitted = new Set();
  const malformed = { citationId: 'S1; DROP', page: 1 };
  assert.deepEqual(newlyStreamedCitations('[S1; DROP] puis [S1]', [malformed, s1], emitted), [s1]);
  assert.deepEqual(newlyStreamedCitations('[S1]', undefined, emitted), []);
});
