import test from 'node:test';
import assert from 'node:assert/strict';
import { initialReaderSession, readerSessionReducer } from '../src/reader/useReaderSession.js';

const anchor = { schemaVersion: 'pdf-anchor/v1', page: 3, quote: 'Passage sélectionné' };
const citation = { citationId: 'S1', page: 3, segments: [] };

function session(overrides = {}) {
  return { ...initialReaderSession, ...overrides };
}

test('a selection stays active when a question is sent and until it is cleared', () => {
  const selected = readerSessionReducer(session(), { type: 'select', anchor });
  const asked = readerSessionReducer(selected, { type: 'ask', action: { label: 'Expliquer' } });
  assert.equal(asked.activeAnchor, anchor);
  assert.equal(asked.pendingAsk.anchor, anchor);
  assert.equal(asked.pendingAsk.action.label, 'Expliquer');

  const consumed = readerSessionReducer(asked, { type: 'consumeAsk' });
  assert.equal(consumed.activeAnchor, anchor);
  assert.equal(consumed.pendingAsk, null);

  const cleared = readerSessionReducer(consumed, { type: 'clearAnchor' });
  assert.equal(cleared.activeAnchor, null);
  assert.equal(cleared.pendingAsk, null);
});

test('a revision change marks an active selection as stale instead of dropping it', () => {
  const selected = readerSessionReducer(session({ revision: 'revision-a' }), { type: 'select', anchor });
  const stale = readerSessionReducer(selected, { type: 'revision', revision: 'revision-b' });
  assert.equal(stale.staleRevision, true);
  assert.equal(stale.activeAnchor, anchor);
  assert.equal(stale.revision, 'revision-b');

  const verified = readerSessionReducer(stale, { type: 'verify' });
  assert.equal(verified.staleRevision, false);
  assert.equal(verified.activeAnchor, null);
  assert.equal(verified.activeCitation, null);
  assert.equal(verified.revision, 'revision-b');
});

test('a revision change without an active anchor needs no verification', () => {
  const next = readerSessionReducer(session({ revision: 'revision-a' }), {
    type: 'revision', revision: 'revision-b', artifactId: 'artifact-b',
  });
  assert.equal(next.staleRevision, false);
  assert.equal(next.revision, 'revision-b');
  assert.equal(next.artifactId, 'artifact-b');
  assert.equal(readerSessionReducer(next, { type: 'revision', revision: 'revision-b' }), next);
});

test('a fresh selection after a revision change drops stale ask and citation targets', () => {
  const selected = readerSessionReducer(session({ revision: 'a' }), { type: 'select', anchor });
  const asked = readerSessionReducer(selected, { type: 'ask', action: { label: 'Expliquer' } });
  const cited = readerSessionReducer(asked, { type: 'cite', citation });
  const stale = readerSessionReducer(cited, { type: 'revision', revision: 'b' });
  assert.equal(stale.staleRevision, true);

  const fresh = readerSessionReducer(stale, { type: 'select', anchor: { ...anchor, quote: 'Fresh' } });
  assert.equal(fresh.staleRevision, false);
  assert.equal(fresh.activeAnchor.quote, 'Fresh');
  assert.equal(fresh.pendingAsk, null);
  assert.equal(fresh.activeCitation, null);
});

test('a selection within the same revision keeps the pending ask and citation', () => {
  const selected = readerSessionReducer(session({ revision: 'a' }), { type: 'select', anchor });
  const asked = readerSessionReducer(selected, { type: 'ask', action: { label: 'Expliquer' } });
  const cited = readerSessionReducer(asked, { type: 'cite', citation });
  const fresh = readerSessionReducer(cited, { type: 'select', anchor: { ...anchor, quote: 'Fresh' } });
  assert.equal(fresh.pendingAsk, asked.pendingAsk);
  assert.equal(fresh.activeCitation, citation);
  assert.equal(fresh.staleRevision, false);
});

test('citation navigation records the citation and its page, and is blocked while stale', () => {
  const cited = readerSessionReducer(session({ revision: 'a' }), { type: 'cite', citation });
  assert.equal(cited.activeCitation, citation);
  assert.equal(cited.activePage, 3);

  const stale = readerSessionReducer(cited, { type: 'revision', revision: 'b' });
  const blocked = readerSessionReducer(stale, { type: 'cite', citation: { ...citation, page: 5 } });
  assert.equal(blocked.activeCitation, citation);
  assert.equal(blocked.activePage, 3);

  const paged = readerSessionReducer(session(), { type: 'page', page: 7 });
  assert.equal(paged.activePage, 7);
});

test('a streamed citation previews on the current page without moving the page target', () => {
  const selected = readerSessionReducer(session({ revision: 'a' }), { type: 'select', anchor });
  const streamed = readerSessionReducer(selected, {
    type: 'cite', citation: { ...citation, page: 3, source: 'stream' },
  });
  assert.equal(streamed.activeCitation.source, 'stream');
  assert.equal(streamed.activePage, 1);

  const cleared = readerSessionReducer(streamed, { type: 'clearCitation' });
  assert.equal(cleared.activeCitation, null);
  assert.equal(cleared.activeAnchor, anchor);
  assert.equal(cleared.activePage, 1);
  assert.equal(cleared.revision, 'a');
  assert.equal(cleared.staleRevision, false);
  assert.equal(readerSessionReducer(cleared, { type: 'clearCitation' }), cleared);
});

test('a document or mode change starts a clean session', () => {
  const active = readerSessionReducer(session({ revision: 'a' }), { type: 'select', anchor });
  const asked = readerSessionReducer(active, { type: 'ask', action: {} });
  const reset = readerSessionReducer(asked, {
    type: 'reset', sourcePath: 'GM/autre.pdf', mode: 'structured',
  });
  assert.equal(reset.sourcePath, 'GM/autre.pdf');
  assert.equal(reset.mode, 'structured');
  assert.equal(reset.activeAnchor, null);
  assert.equal(reset.activeCitation, null);
  assert.equal(reset.pendingAsk, null);
  assert.equal(reset.staleRevision, false);
});
