import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SUGGESTION_REASON_CHARS,
  normalizeSuggestion,
  normalizeSuggestions,
  suggestionRequest,
} from '../src/reader/suggestionContract.js';

const revision = 'etag-sha256:' + 'a'.repeat(64);
const quads = [[10, 20, 30, 20, 30, 40, 10, 40]];
const anchor = {
  kind: 'selection',
  schemaVersion: 'pdf-anchor/v1',
  sourceRevision: revision,
  page: 1,
  segments: [{ page: 1, pageView: [0, 0, 100, 100], quads }],
  quote: 'La vitesse intervient au carre.',
};
const suggestion = {
  passageId: 'p-' + 'a'.repeat(12),
  page: 1,
  text: 'La vitesse intervient au carre.',
  score: 0.42,
  reason: 'Utile pour comprendre la formule.',
  sourceRevision: revision,
  anchor,
};
const expected = { sourceRevision: revision, artifactId: '' };

test('valid suggestions are normalized and sorted by descending score', () => {
  const other = { ...suggestion, passageId: 'p-' + 'b'.repeat(12), score: 0.9, reason: 'Premier passage.' };
  const result = normalizeSuggestions([suggestion, other], expected);
  assert.deepEqual(result.map((item) => item.passageId), [other.passageId, suggestion.passageId]);
  assert.equal(result[0].anchor.segments[0].quads[0][0], 10);
  assert.equal(result[0].anchor.kind, 'selection');
});

test('page-only navigation keeps no geometry', () => {
  const pageSuggestion = {
    ...suggestion,
    passageId: 'p-' + 'c'.repeat(12),
    anchor: { kind: 'page', sourceRevision: revision, page: 1, blockId: 'b-energy' },
  };
  const result = normalizeSuggestion(pageSuggestion, expected);
  assert.equal(result.anchor.kind, 'page');
  assert.equal(result.anchor.blockId, 'b-energy');
  assert.equal(result.anchor.segments, undefined);
});

test('a model cannot smuggle raw geometry into a suggestion', () => {
  for (const injected of [
    { geometry: { shape: 'rect', points: [[0, 0]] } },
    { quads: [[0, 0, 1, 1, 1, 2, 0, 2]] },
    { pageView: [0, 0, 1, 1] },
    { bbox: { l: 0, t: 0, r: 1, b: 1 } },
  ]) {
    assert.equal(normalizeSuggestion({ ...suggestion, ...injected }, expected), null);
    assert.equal(normalizeSuggestion({ ...suggestion, anchor: { ...anchor, ...injected } }, expected), null);
  }
  // Geometry nested inside a segment is dropped, never rendered or trusted.
  const nested = normalizeSuggestion({
    ...suggestion,
    anchor: { ...anchor, segments: [{ ...anchor.segments[0], geometry: { points: [[1, 2]] }, extra: 'x' }] },
  }, expected);
  assert.deepEqual(Object.keys(nested.anchor.segments[0]).sort(), ['page', 'pageView', 'quads']);
});

test('invalid scores, lengths, revisions and markers are rejected', () => {
  const cases = [
    { score: 1.01 },
    { score: -0.01 },
    { score: '0.5' },
    { passageId: '[S9]' },
    { text: 'x'.repeat(200) },
    { reason: 'x'.repeat(MAX_SUGGESTION_REASON_CHARS + 1) },
    { sourceRevision: 'etag-sha256:' + 'b'.repeat(64) },
    { artifactId: 'another-artifact' },
    { page: 0 },
  ];
  for (const patch of cases) {
    assert.equal(normalizeSuggestion({ ...suggestion, ...patch }, expected), null, JSON.stringify(patch));
  }
});

test('a PDF suggestion identified by revision may omit the artifact id', () => {
  const result = normalizeSuggestion(suggestion, { sourceRevision: revision, artifactId: 'docling-artifact' });
  assert.ok(result);
  assert.equal(result.artifactId, '');
  assert.equal(result.anchor.artifactId, undefined);
});

test('stale anchors and out-of-page quads never become suggestions', () => {
  assert.equal(normalizeSuggestion({
    ...suggestion,
    anchor: { ...anchor, sourceRevision: 'etag-sha256:' + 'b'.repeat(64) },
  }, expected), null);
  assert.equal(normalizeSuggestion({
    ...suggestion,
    anchor: { ...anchor, segments: [{ page: 1, pageView: [0, 0, 100, 100], quads: [[900, 900, 920, 900, 920, 920, 900, 920]] }] },
  }, expected), null);
  assert.equal(normalizeSuggestion({
    ...suggestion,
    anchor: { kind: 'page', sourceRevision: revision, page: 1, segments: anchor.segments },
  }, expected), null);
});

test('the request allowlist forwards the selection but no stray geometry or notes', () => {
  const payload = suggestionRequest({
    question: 'Que dit la vitesse ?',
    sourcePath: 'GM/cours.pdf',
    sourceRevision: revision,
    page: 1,
    anchor: { ...anchor, geometry: { points: [[1, 2]] }, note: 'privée' },
    pdfContext: { indexedPages: 1, totalPages: 2, passages: [{ page: 1, text: 'un texte', secret: 'non' }] },
    notes: ['secret'],
  });
  assert.equal(payload.surface, 'reader');
  assert.equal(payload.persist, undefined);
  assert.equal(payload.notes, undefined);
  assert.equal(payload.scope.anchor.geometry, undefined);
  assert.equal(payload.scope.anchor.note, undefined);
  assert.deepEqual(payload.scope.anchor.segments[0].quads, quads);
  assert.deepEqual(payload.scope.pdfContext.passages[0], { page: 1, text: 'un texte' });
  assert.equal(JSON.stringify(payload).includes('"quads"'), true); // inside the validated selection only
  assert.equal(JSON.stringify(payload.scope).includes('"points"'), false);
  assert.equal(JSON.stringify(payload.scope).includes('"geometry"'), false);
});
