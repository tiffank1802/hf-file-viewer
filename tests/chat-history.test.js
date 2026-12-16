/**
 * Reader assistant history: citation serialisation round-trips, reader
 * message mapping, title clipping, and the guest (device) cache caps,
 * expiry and clientId dedupe. Networked paths are exercised with a
 * stubbed fetch so the server/guest fallbacks are covered too.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import {
  GUEST_HISTORY_KEY,
  LIBRARY_CONTEXT_PATH,
  __setChatHistoryStorageForTests,
  appendExchange,
  appendLibraryExchange,
  appendGuestMessages,
  clearGuestHistoryForPath,
  conversationTitleFor,
  deleteHistoryForDocument,
  flushGuestHistory,
  guestHistoryEntryFor,
  guestHistoryFor,
  historyEntriesFromPayload,
  historyTime,
  loadHistoryForDocument,
  parseStoredCitations,
  pruneGuestHistory,
  readGuestHistory,
  sanitizeHistoryError,
  serializeCitationsForStorage,
  toReaderMessages,
  withoutAlreadyStoredMessages,
  writeGuestHistory,
} from '../src/services/chatHistory.js';
import {
  formatHistoryDate,
  historyEntriesForAssistant,
  parseD1Timestamp,
} from '../src/reader/historyEntries.js';

function memoryStorage() {
  const store = new Map();
  return {
    store,
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: (key) => { store.delete(key); },
  };
}

let storage;
let originalFetch;

beforeEach(() => {
  storage = memoryStorage();
  __setChatHistoryStorageForTests(storage);
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  __setChatHistoryStorageForTests(null);
});

const CITATION = {
  citationId: 'S1',
  page: 3,
  label: 'Énergie cinétique',
  title: 'Cours de méca',
  origin: 'docling',
  verified: true,
  segments: [{ page: 3, quads: [[0, 0, 10, 10]] }],
  headingPath: ['Mécanique', 'Énergie cinétique'],
  blockIds: ['b-energy'],
  sourcePath: 'GM/cours.pdf',
  sourceRevision: 'rev-1',
  // Must NOT be stored: the quoted text and live-preview markers.
  text: 'un extrait très long susceptible de grossir le stockage',
  source: 'stream',
};

test('serialize/parse citations round-trips the bounded fields only', () => {
  const stored = serializeCitationsForStorage([CITATION]);
  assert.equal(typeof stored, 'string');
  const parsed = parseStoredCitations(stored);
  assert.equal(parsed.length, 1);
  const [citation] = parsed;
  assert.equal(citation.citationId, 'S1');
  assert.equal(citation.page, 3);
  assert.equal(citation.label, 'Énergie cinétique');
  assert.equal(citation.title, 'Cours de méca');
  assert.equal(citation.origin, 'docling');
  assert.equal(citation.verified, true);
  assert.deepEqual(citation.segments, CITATION.segments);
  assert.deepEqual(citation.headingPath, CITATION.headingPath);
  assert.deepEqual(citation.blockIds, CITATION.blockIds);
  assert.equal(citation.sourcePath, 'GM/cours.pdf');
  assert.equal(citation.sourceRevision, 'rev-1');
  assert.equal(citation.text, undefined, 'quoted text is never stored');
  assert.equal(citation.source, undefined, 'live-preview markers are never stored');
});

test('serialize drops citations without a usable id and empty input', () => {
  assert.equal(serializeCitationsForStorage([]), '');
  assert.equal(serializeCitationsForStorage(null), '');
  assert.equal(serializeCitationsForStorage([{ page: 1 }, { citationId: ' ' }]), '');
  assert.deepEqual(parseStoredCitations([CITATION]).map((c) => c.citationId), ['S1']);
});

test('parseStoredCitations returns [] on malformed sources', () => {
  for (const bad of ['', '   ', 'not json', '{broken', '{"page":1}', '"just a string"', '42', null, undefined]) {
    assert.deepEqual(parseStoredCitations(bad), [], `sources=${JSON.stringify(bad)}`);
  }
  // A double-encoded payload (stringified twice) is still readable.
  const doubleEncoded = JSON.stringify(serializeCitationsForStorage([CITATION]));
  assert.equal(parseStoredCitations(doubleEncoded)[0]?.citationId, 'S1');
});

test('toReaderMessages maps server rows to the ReaderAssistant shape (text)', () => {
  const rows = [
    { id: 'm1', conversationId: 'c1', role: 'user', body: 'Question ?', sources: '', seq: 1 },
    { id: 'm2', conversationId: 'c1', role: 'assistant', body: 'Réponse [S1].', sources: serializeCitationsForStorage([CITATION]), seq: 2 },
    { role: 'assistant', body: 'Sans identifiant.', sources: 'malformed{' },
  ];
  const messages = toReaderMessages(rows);
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[0], { id: 'm1', role: 'user', text: 'Question ?', citations: [] });
  assert.equal(messages[1].text, 'Réponse [S1].');
  assert.equal(messages[1].citations[0].citationId, 'S1');
  assert.equal(messages[1].citations[0].headingPath.at(-1), 'Énergie cinétique');
  assert.equal(messages[2].id, 'stored-2');
  assert.deepEqual(messages[2].citations, []);
  assert.deepEqual(toReaderMessages(null), []);
  assert.deepEqual(toReaderMessages('nope'), []);
});

test('toReaderMessages stringifies stored ids and synthesises missing ones by position', () => {
  const messages = toReaderMessages([
    { id: 42, role: 'user', text: 'Numérique' },
    { id: '', role: 'assistant', body: 'Vide' },
    { role: 'user', content: 'Absent' },
    null,
    'pas un objet',
  ]);
  assert.deepEqual(messages.map((m) => m.id), ['42', 'stored-1', 'stored-2']);
  assert.deepEqual(messages.map((m) => m.text), ['Numérique', 'Vide', 'Absent']);
});

test('historyEntriesFromPayload filters by document, sorts newest first (incl. D1 timestamps), caps at 20', () => {
  const payload = {
    ok: true,
    items: [
      { id: 'other', contextPath: 'GM/autre.pdf', title: 'Autre', updatedAt: '2026-01-05T00:00:00Z' },
      { id: 'older', contextPath: 'GM/cours.pdf', title: 'Ancienne', preview: '…', updatedAt: '2026-01-01T00:00:00Z' },
      // D1 CURRENT_TIMESTAMP shape (space separator, no zone).
      { id: 'newer', contextPath: 'GM/cours.pdf', title: 'Récente', preview: 'Dernier échange', updatedAt: '2026-01-02 10:00:00' },
      { id: '', contextPath: 'GM/cours.pdf', title: 'Sans id', updatedAt: '2026-01-06T00:00:00Z' },
      null,
    ],
  };
  const entries = historyEntriesFromPayload(payload, 'GM/cours.pdf');
  assert.deepEqual(entries.map((e) => e.id), ['newer', 'older']);
  assert.deepEqual(entries[0], {
    id: 'newer',
    title: 'Récente',
    preview: 'Dernier échange',
    updatedAt: '2026-01-02 10:00:00',
  });

  // A missing title falls back to the preview, then to a generic label.
  const untitled = historyEntriesFromPayload({
    items: [
      { id: 'a', contextPath: 'GM/cours.pdf', preview: 'Aperçu seul', updatedAt: '2026-01-02T00:00:00Z' },
      { id: 'b', contextPath: 'GM/cours.pdf', updatedAt: '2026-01-01T00:00:00Z' },
    ],
  }, 'GM/cours.pdf');
  assert.equal(untitled[0].title, 'Aperçu seul');
  assert.equal(untitled[1].title, 'Conversation sans titre');
  assert.equal(untitled[1].preview, '');

  // Cap and degenerate inputs.
  const many = {
    items: Array.from({ length: 25 }, (_, i) => ({
      id: `c-${i}`, contextPath: 'GM/cours.pdf', updatedAt: `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00Z`,
    })),
  };
  const capped = historyEntriesFromPayload(many, 'GM/cours.pdf');
  assert.equal(capped.length, 20);
  assert.equal(capped[0].id, 'c-24', 'newest survives the cap');
  assert.deepEqual(historyEntriesFromPayload(null, 'GM/cours.pdf'), []);
  assert.deepEqual(historyEntriesFromPayload({ items: 'nope' }, 'GM/cours.pdf'), []);
  assert.deepEqual(historyEntriesFromPayload(payload, ''), []);

  // historyTime handles both shapes plus numbers.
  assert.ok(historyTime('2026-01-02 10:00:00') > historyTime('2026-01-01T00:00:00Z'));
  assert.equal(historyTime(1234), 1234);
  assert.equal(historyTime('illisible'), 0);
});

test('parseD1Timestamp reads SQLite UTC, ISO, epochs and rejects junk as NaN', () => {
  // SQLite CURRENT_TIMESTAMP shape is UTC without a zone designator.
  assert.equal(parseD1Timestamp('2026-01-02 10:00:00'), Date.parse('2026-01-02T10:00:00Z'));
  assert.equal(parseD1Timestamp('2026-01-02 10:00'), Date.parse('2026-01-02T10:00:00Z'));
  assert.equal(parseD1Timestamp('2026-01-02T10:00:00Z'), Date.parse('2026-01-02T10:00:00Z'));
  assert.equal(parseD1Timestamp(1234), 1234);
  assert.equal(parseD1Timestamp(new Date(5000)), 5000);
  assert.ok(Number.isNaN(parseD1Timestamp('')));
  assert.ok(Number.isNaN(parseD1Timestamp(null)));
  assert.ok(Number.isNaN(parseD1Timestamp('illisible')));
  // Ordering across shapes: the D1 row is newer than the ISO row before it.
  assert.ok(parseD1Timestamp('2026-01-02 10:00:00') > parseD1Timestamp('2026-01-01T00:00:00Z'));
  assert.equal(formatHistoryDate('illisible'), '');
  assert.equal(formatHistoryDate(0), '');
  assert.ok(formatHistoryDate('2026-01-02 10:00:00').length > 0);
});

test('historyEntriesForAssistant filters by document path and caps at 5, newest first', () => {
  const items = Array.from({ length: 7 }, (_, i) => ({
    id: `c-${i}`,
    contextPath: 'GM/cours.pdf',
    title: `Conversation ${i}`,
    // Mix ISO and D1 shapes; day i keeps the order unambiguous.
    updatedAt: i % 2 ? `2026-01-0${i + 1} 10:00:00` : `2026-01-0${i + 1}T10:00:00Z`,
  }));
  const payload = {
    items: [
      { id: 'other', contextPath: 'GM/autre.pdf', title: 'Autre', updatedAt: '2026-02-01T00:00:00Z' },
      ...items,
      { id: '', contextPath: 'GM/cours.pdf', updatedAt: '2026-03-01T00:00:00Z' },
    ],
  };
  const entries = historyEntriesForAssistant(payload, 'GM/cours.pdf', null);
  assert.equal(entries.length, 5, 'strip cap');
  assert.deepEqual(entries.map((e) => e.id), ['c-6', 'c-5', 'c-4', 'c-3', 'c-2']);
  assert.ok(entries.every((e) => !e.local), 'server entries carry no local badge');
  // An explicit larger limit (the full panel) keeps up to 20.
  assert.equal(historyEntriesForAssistant(payload, 'GM/cours.pdf', null, 20).length, 7);
  // A { conversations } alias payload is normalised the same way.
  assert.equal(historyEntriesForAssistant({ conversations: payload.items }, 'GM/cours.pdf', null).length, 5);
  assert.deepEqual(historyEntriesForAssistant(null, 'GM/cours.pdf', null), []);
  assert.deepEqual(historyEntriesForAssistant(payload, '', null), []);
});

test('historyEntriesForAssistant badges the device entry and converts raw guest entries', () => {
  // Already-shaped local entry (the panel shape).
  const shaped = historyEntriesForAssistant({ items: [] }, 'GM/cours.pdf', {
    id: null,
    local: true,
    title: 'Question locale',
    preview: 'Réponse locale',
    updatedAt: '2026-01-03 09:00:00',
  });
  assert.equal(shaped.length, 1);
  assert.equal(shaped[0].local, true, 'local badge flag');
  assert.equal(shaped[0].title, 'Question locale');

  // Raw guestHistoryEntryFor shape ({ updatedAt, messages }).
  const raw = historyEntriesForAssistant(null, 'GM/cours.pdf', {
    updatedAt: 1700000000000,
    messages: [
      { role: 'user', body: 'Première question ?', createdAt: 1699999999000 },
      { role: 'assistant', body: 'Première réponse.', createdAt: 1700000000000 },
    ],
  });
  assert.equal(raw.length, 1);
  assert.equal(raw[0].local, true);
  assert.equal(raw[0].title, 'Première question ?');
  assert.equal(raw[0].preview, 'Première réponse.');

  // An empty raw guest entry contributes nothing.
  assert.deepEqual(historyEntriesForAssistant(null, 'GM/cours.pdf', { messages: [] }), []);

  // Merged ordering: a newer local entry sorts ahead of older server ones.
  const merged = historyEntriesForAssistant({
    items: [{ id: 'srv', contextPath: 'GM/cours.pdf', title: 'Serveur', updatedAt: '2026-01-01T00:00:00Z' }],
  }, 'GM/cours.pdf', {
    id: null, local: true, title: 'Locale récente', preview: '', updatedAt: '2026-01-05 08:00:00',
  });
  assert.deepEqual(merged.map((e) => e.title), ['Locale récente', 'Serveur']);
  assert.equal(merged[0].local, true);
  assert.ok(!merged[1].local);
});

test('sanitizeHistoryError collapses control characters, clips at 200 runes and falls back', () => {
  assert.equal(sanitizeHistoryError(new Error('  refusé\n\tmaintenant  ')), 'refusé maintenant');
  assert.equal(sanitizeHistoryError(null), 'Historique indisponible.');
  assert.equal(sanitizeHistoryError(new Error('')), 'Historique indisponible.');
  const long = sanitizeHistoryError(new Error('é'.repeat(300)));
  assert.equal(Array.from(long).length, 200);
});

test('withoutAlreadyStoredMessages skips role+body-prefix matches in the last 50 stored, with multiset counts', () => {
  const stored = [
    { role: 'user', body: 'Question ?', seq: 0 },
    { role: 'assistant', body: 'Réponse [S1].', seq: 1 },
  ];
  const guest = [
    { role: 'user', body: 'Question ?', clientId: 'u1' },
    { role: 'assistant', body: 'Réponse [S1].', clientId: 'a1' },
    { role: 'user', body: 'Nouvelle question', clientId: 'u2' },
  ];
  assert.deepEqual(withoutAlreadyStoredMessages(stored, guest).map((m) => m.clientId), ['u2']);

  // Same body under another role is a different message.
  assert.equal(withoutAlreadyStoredMessages(stored, [{ role: 'assistant', body: 'Question ?' }]).length, 1);
  // Whitespace differences do not matter.
  assert.equal(withoutAlreadyStoredMessages(stored, [{ role: 'user', body: 'Question   ?\n' }]).length, 0);
  // One stored copy absorbs only one identical guest repeat.
  assert.equal(withoutAlreadyStoredMessages(
    [{ role: 'user', body: 'Encore' }],
    [{ role: 'user', body: 'Encore' }, { role: 'user', body: 'Encore' }],
  ).length, 1);
  // Matches older than the last 50 stored messages no longer dedupe.
  const longStored = [
    { role: 'user', body: 'Ancienne question' },
    ...Array.from({ length: 50 }, (_, i) => ({ role: 'user', body: `remplissage ${i}` })),
  ];
  assert.equal(withoutAlreadyStoredMessages(longStored, [{ role: 'user', body: 'Ancienne question' }]).length, 1);
  // No stored history: everything passes through untouched.
  assert.deepEqual(withoutAlreadyStoredMessages(null, guest), guest);
});

test('guestHistoryEntryFor exposes the single local entry (or null)', async () => {
  assert.equal(guestHistoryEntryFor('GM/cours.pdf'), null);
  await appendExchange({
    sourcePath: 'GM/cours.pdf',
    authenticated: false,
    userText: 'Question ?',
    assistantText: 'Réponse.',
    clientIds: { userId: 'u-entry', assistantId: 'a-entry' },
  });
  const entry = guestHistoryEntryFor('GM/cours.pdf');
  assert.ok(entry.updatedAt > 0);
  assert.deepEqual(entry.messages.map((m) => m.body), ['Question ?', 'Réponse.']);
});

test('conversationTitleFor clips at 80 runes without splitting surrogates', () => {
  assert.equal(conversationTitleFor('  Bonjour   le\n monde  '), 'Bonjour le monde');
  assert.equal(conversationTitleFor(''), '');
  const long = 'é'.repeat(120);
  const title = conversationTitleFor(long);
  assert.equal(Array.from(title).length, 80);
  assert.equal(title, 'é'.repeat(80));
  const emoji = conversationTitleFor(`${'😀'.repeat(100)} fin`);
  assert.equal(Array.from(emoji).length, 80);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emoji), 'no lone surrogates');
});

test('guest cache round-trips through storage and clears per path', async () => {
  const path = 'GM/cours.pdf';
  const { conversationId, stored } = await appendExchange({
    sourcePath: path,
    authenticated: false,
    userText: 'Que vaut l’énergie cinétique ?',
    assistantText: 'Elle vaut ½mv² [S1].',
    citations: [CITATION],
    clientIds: { userId: 'reader-user-1', assistantId: 'reader-assistant-2' },
  });
  assert.equal(conversationId, null);
  assert.equal(stored, 'local', 'a guest exchange reports device-cache storage');
  assert.ok(storage.store.has(GUEST_HISTORY_KEY));

  const restored = await loadHistoryForDocument({ sourcePath: path, authenticated: false });
  assert.equal(restored.source, 'local');
  assert.equal(restored.conversationId, null);
  assert.equal(restored.messages.length, 2);
  assert.equal(restored.messages[0].text, 'Que vaut l’énergie cinétique ?');
  assert.equal(restored.messages[1].text, 'Elle vaut ½mv² [S1].');
  assert.equal(restored.messages[1].citations[0].citationId, 'S1');

  assert.equal(clearGuestHistoryForPath(path), true);
  assert.equal(clearGuestHistoryForPath(path), false);
  assert.deepEqual(guestHistoryFor(path), []);
  assert.deepEqual(await loadHistoryForDocument({ sourcePath: path, authenticated: false }), {
    conversationId: null,
    messages: [],
    source: 'empty',
  });
});

test('appendGuestMessages dedupes by clientId and does not mutate its input', () => {
  const path = 'GM/cours.pdf';
  const exchanged = [
    { id: 'u1', clientId: 'u1', role: 'user', text: 'Première question' },
    { id: 'a1', clientId: 'a1', role: 'assistant', text: 'Première réponse', citations: [CITATION] },
  ];
  const first = appendGuestMessages({}, path, exchanged, 1_000);
  assert.equal(first[path].messages.length, 2);
  assert.equal(first[path].messages[0].body, 'Première question', 'reader text maps to stored body');
  assert.equal(first[path].messages[1].citations[0].citationId, 'S1');

  // Re-appending the same exchange (same clientIds) is a no-op.
  const replayed = appendGuestMessages(first, path, exchanged, 2_000);
  assert.equal(replayed[path].messages.length, 2);
  assert.equal(replayed[path].updatedAt, 1_000, 'a fully deduped append keeps the old timestamp');

  // Purity: the original map was not mutated by the replay.
  assert.equal(first[path].messages.length, 2);

  // Empty bodies are skipped, new ids append in order.
  const extended = appendGuestMessages(replayed, path, [
    { clientId: 'u2', role: 'user', body: '   ' },
    { clientId: 'u2', role: 'user', body: 'Deuxième question' },
  ], 3_000);
  assert.deepEqual(extended[path].messages.map((m) => m.body), [
    'Première question',
    'Première réponse',
    'Deuxième question',
  ]);
});

test('guest cache caps at the last 100 messages per path', () => {
  const path = 'GM/long.pdf';
  const msgs = Array.from({ length: 130 }, (_, index) => ({
    clientId: `m-${index}`,
    role: index % 2 ? 'assistant' : 'user',
    body: `message ${index}`,
  }));
  const map = appendGuestMessages({}, path, msgs, 5_000);
  assert.equal(map[path].messages.length, 100);
  assert.equal(map[path].messages[0].body, 'message 30');
  assert.equal(map[path].messages.at(-1).body, 'message 129');

  writeGuestHistory(map, 6_000);
  assert.equal(guestHistoryFor(path, 6_000).length, 100);
});

test('guest entries older than 7 days are purged on read', () => {
  const now = Date.now();
  const eightDaysAgo = now - 8 * 24 * 60 * 60 * 1000;
  const map = appendGuestMessages({}, 'GM/old.pdf', [
    { clientId: 'old-1', role: 'user', body: 'ancienne question' },
  ], eightDaysAgo);
  writeGuestHistory(map, eightDaysAgo);
  // Reading "now" drops the expired entry for good.
  assert.deepEqual(readGuestHistory(now), {});
  assert.equal(storage.store.get(GUEST_HISTORY_KEY), '{}');
});

test('guest cache drops the oldest paths when the JSON exceeds ~1 MB', () => {
  const now = 10_000_000;
  const bigBody = 'x'.repeat(600_000);
  const map = {
    'GM/old.pdf': { updatedAt: now - 1000, messages: [{ id: 'o1', clientId: 'o1', role: 'user', body: bigBody, citations: [], createdAt: now - 1000 }] },
    'GM/mid.pdf': { updatedAt: now - 500, messages: [{ id: 'm1', clientId: 'm1', role: 'user', body: bigBody, citations: [], createdAt: now - 500 }] },
    'GM/new.pdf': { updatedAt: now, messages: [{ id: 'n1', clientId: 'n1', role: 'user', body: 'court', citations: [], createdAt: now }] },
  };
  const pruned = pruneGuestHistory(map, now);
  assert.equal(pruned['GM/old.pdf'], undefined, 'oldest path dropped first');
  assert.equal(pruned['GM/new.pdf'].messages[0].body, 'court', 'newest path survives');
  assert.ok(JSON.stringify(pruned).length <= 1_000_000);
});

// --- Networked paths with a stubbed fetch ----------------------------------

function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const { status, payload } = handler(String(url), options, calls.length);
    return { ok: status >= 200 && status < 300, status, json: async () => payload };
  };
  return calls;
}

test('authenticated load picks the latest conversation for the document path', async () => {
  const calls = stubFetch((url) => {
    if (url.endsWith('/api/chat/conversations')) {
      return {
        status: 200,
        payload: {
          ok: true,
          enabled: true,
          items: [
            { id: 'other', contextPath: 'GM/autre.pdf', updatedAt: '2026-01-03T00:00:00Z' },
            { id: 'older', contextPath: 'GM/cours.pdf', updatedAt: '2026-01-01T00:00:00Z' },
            { id: 'latest', contextPath: 'GM/cours.pdf', updatedAt: '2026-01-02T00:00:00Z' },
          ],
        },
      };
    }
    if (url.endsWith('/api/chat/conversations/latest')) {
      return {
        status: 200,
        payload: {
          ok: true,
          conversationId: 'latest',
          messages: [
            { id: 'm1', role: 'user', body: 'Question ?', sources: '' },
            { id: 'm2', role: 'assistant', body: 'Réponse [S1].', sources: serializeCitationsForStorage([CITATION]) },
          ],
        },
      };
    }
    return { status: 404, payload: {} };
  });

  const restored = await loadHistoryForDocument({ sourcePath: 'GM/cours.pdf', authenticated: true });
  assert.equal(restored.source, 'server');
  assert.equal(restored.conversationId, 'latest');
  assert.equal(restored.messages.length, 2);
  assert.equal(restored.messages[1].citations[0].citationId, 'S1');
  assert.equal(calls.length, 2);
});

test('any server failure on load falls back to the guest cache', async () => {
  await appendExchange({
    sourcePath: 'GM/cours.pdf',
    authenticated: false,
    userText: 'Question hors ligne',
    assistantText: 'Réponse en cache',
    clientIds: { userId: 'u-offline', assistantId: 'a-offline' },
  });

  for (const status of [401, 404, 405]) {
    stubFetch(() => ({ status, payload: { error: 'refused' } }));
    const restored = await loadHistoryForDocument({ sourcePath: 'GM/cours.pdf', authenticated: true });
    assert.equal(restored.source, 'local', `status ${status}`);
    assert.equal(restored.messages.length, 2);
    assert.equal(restored.messages[0].text, 'Question hors ligne');
    assert.equal(restored.error, 'refused', `status ${status}: the fallback keeps the sanitized server error`);
  }

  // Network failure falls back the same way.
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  const offline = await loadHistoryForDocument({ sourcePath: 'GM/cours.pdf', authenticated: true });
  assert.equal(offline.source, 'local');
});

test('appendExchange falls back to the guest cache on a 405 legacy backend', async () => {
  const calls = stubFetch((url, options) => {
    if (options.method === 'POST') return { status: 405, payload: { error: 'Method Not Allowed' } };
    return { status: 200, payload: { ok: true, items: [] } };
  });

  const result = await appendExchange({
    sourcePath: 'GM/cours.pdf',
    authenticated: true,
    conversationId: null,
    userText: 'Question ?',
    assistantText: 'Réponse.',
    citations: [CITATION],
    clientIds: { userId: 'u-405', assistantId: 'a-405' },
  });
  assert.equal(result.conversationId, null);
  assert.equal(result.stored, 'local', 'a 405 fallback reports device-cache storage, not silent success');
  assert.equal(result.error, 'Method Not Allowed');
  assert.ok(calls.some((call) => call.options.method === 'POST'), 'the server was tried first');
  const cached = guestHistoryFor('GM/cours.pdf');
  assert.deepEqual(cached.map((m) => m.body), ['Question ?', 'Réponse.']);
  assert.equal(cached[1].citations[0].citationId, 'S1');

  // Replaying the same exchange does not duplicate the cache entries.
  await appendExchange({
    sourcePath: 'GM/cours.pdf',
    authenticated: true,
    conversationId: null,
    userText: 'Question ?',
    assistantText: 'Réponse.',
    citations: [CITATION],
    clientIds: { userId: 'u-405', assistantId: 'a-405' },
  });
  assert.equal(guestHistoryFor('GM/cours.pdf').length, 2);
});

test('appendExchange reports stored:server on a successful authenticated write, stored:none when empty', async () => {
  stubFetch((url, options) => {
    if (options.method === 'POST' && url.endsWith('/api/chat/conversations')) {
      return { status: 201, payload: { ok: true, conversation: { id: 'conv-server' } } };
    }
    if (options.method === 'POST' && url.includes('/messages')) {
      return { status: 201, payload: { ok: true, message: { id: 'm-new' } } };
    }
    return { status: 404, payload: {} };
  });

  const result = await appendExchange({
    sourcePath: 'GM/cours.pdf',
    authenticated: true,
    conversationId: null,
    userText: 'Question ?',
    assistantText: 'Réponse.',
    citations: [CITATION],
    clientIds: { userId: 'u-server', assistantId: 'a-server' },
  });
  assert.equal(result.conversationId, 'conv-server');
  assert.equal(result.stored, 'server');
  assert.equal(result.error, undefined);
  assert.deepEqual(guestHistoryFor('GM/cours.pdf'), [], 'nothing is duplicated into the device cache');

  const empty = await appendExchange({
    sourcePath: 'GM/cours.pdf',
    authenticated: true,
    conversationId: 'conv-server',
    userText: '   ',
    assistantText: '',
  });
  assert.equal(empty.conversationId, 'conv-server');
  assert.equal(empty.stored, 'none');
  assert.deepEqual(await appendExchange({ sourcePath: 'GM/cours.pdf', authenticated: false }), {
    conversationId: null,
    stored: 'none',
  });
});

test('appendLibraryExchange stores a per-turn D1 conversation tagged with LIBRARY_CONTEXT_PATH', async () => {
  assert.equal(LIBRARY_CONTEXT_PATH, 'bibliothèque');
  const createdBodies = [];
  const appendedBodies = [];
  stubFetch((url, options) => {
    const body = options.body ? JSON.parse(options.body) : {};
    if (options.method === 'POST' && url.endsWith('/api/chat/conversations')) {
      createdBodies.push(body);
      return { status: 201, payload: { ok: true, conversation: { id: 'lib-conv-1' } } };
    }
    if (options.method === 'POST' && url.includes('/messages')) {
      appendedBodies.push(body);
      return { status: 201, payload: { ok: true, message: { id: 'm-new' } } };
    }
    return { status: 404, payload: {} };
  });

  const result = await appendLibraryExchange({
    authenticated: true,
    userText: 'Où sont les polys de mécanique ?',
    assistantText: 'Dans le dossier GM [S1].',
    citations: [CITATION],
    userId: 'id-0001',
  });
  assert.equal(result.stored, 'server');
  assert.equal(result.conversationId, 'lib-conv-1');
  assert.equal(result.error, undefined);
  assert.equal(createdBodies.length, 1, 'each library turn creates its own conversation');
  assert.equal(createdBodies[0].contextPath, LIBRARY_CONTEXT_PATH);
  assert.equal(createdBodies[0].title, 'Où sont les polys de mécanique ?');
  assert.deepEqual(appendedBodies.map((body) => body.role), ['user', 'assistant']);
  assert.deepEqual(appendedBodies.map((body) => body.body), [
    'Où sont les polys de mécanique ?',
    'Dans le dossier GM [S1].',
  ]);
  assert.equal(JSON.parse(appendedBodies[1].sources)[0].citationId, 'S1');
  assert.deepEqual(guestHistoryFor(LIBRARY_CONTEXT_PATH), [], 'server writes stay out of the device cache');

  // historyEntriesFromPayload stays generic: the library path filters
  // like any document path, and other paths stay out.
  const entries = historyEntriesFromPayload({
    items: [
      { id: 'lib-conv-1', contextPath: LIBRARY_CONTEXT_PATH, title: 'Polys', updatedAt: '2026-01-02T00:00:00Z' },
      { id: 'doc-conv', contextPath: 'GM/cours.pdf', title: 'Cours', updatedAt: '2026-01-03T00:00:00Z' },
    ],
  }, LIBRARY_CONTEXT_PATH);
  assert.deepEqual(entries.map((entry) => entry.id), ['lib-conv-1']);
});

test('appendLibraryExchange caches guest turns on device and falls back locally when the server refuses', async () => {
  const calls = stubFetch(() => ({ status: 200, payload: { ok: true } }));
  const guest = await appendLibraryExchange({
    authenticated: false,
    userText: 'Question d’invité',
    assistantText: 'Réponse d’invité',
    citations: [CITATION],
    userId: null,
  });
  assert.equal(guest.stored, 'local');
  assert.equal(guest.conversationId, null);
  assert.equal(calls.length, 0, 'guests never hit the network');
  assert.deepEqual(guestHistoryFor(LIBRARY_CONTEXT_PATH).map((msg) => msg.body), [
    'Question d’invité',
    'Réponse d’invité',
  ]);

  // Authenticated but the backend refuses (legacy 405): the exchange is
  // kept on this device under the library path instead of being lost.
  stubFetch((url, options) => {
    if (options.method === 'POST') return { status: 405, payload: { error: 'Method Not Allowed' } };
    return { status: 200, payload: { ok: true, items: [] } };
  });
  const fallback = await appendLibraryExchange({
    authenticated: true,
    userText: 'Question refusée côté serveur',
    assistantText: 'Réponse gardée localement',
    citations: [],
    userId: 'id-0001',
  });
  assert.equal(fallback.stored, 'local');
  assert.equal(fallback.error, 'Method Not Allowed');
  assert.deepEqual(guestHistoryFor(LIBRARY_CONTEXT_PATH).map((msg) => msg.body).slice(-2), [
    'Question refusée côté serveur',
    'Réponse gardée localement',
  ]);
});

test('flushGuestHistory pushes guest entries to the account and clears them', async () => {
  await appendExchange({
    sourcePath: 'GM/cours.pdf',
    authenticated: false,
    userText: 'Ma question en invité',
    assistantText: 'Ma réponse',
    citations: [CITATION],
    clientIds: { userId: 'u-guest', assistantId: 'a-guest' },
  });
  await appendExchange({
    sourcePath: 'GM/autre.pdf',
    authenticated: false,
    userText: 'Autre question',
    assistantText: 'Autre réponse',
    clientIds: { userId: 'u-guest-2', assistantId: 'a-guest-2' },
  });

  const createdFor = [];
  stubFetch((url, options) => {
    const body = options.body ? JSON.parse(options.body) : {};
    if (options.method === 'POST' && url.endsWith('/api/chat/conversations')) {
      createdFor.push(body.contextPath);
      return { status: 201, payload: { ok: true, conversation: { id: `conv-${body.contextPath}` } } };
    }
    if (options.method === 'POST' && url.includes('/messages')) {
      return { status: 201, payload: { ok: true, message: { id: 'm-new' } } };
    }
    return { status: 404, payload: {} };
  });

  const result = await flushGuestHistory();
  assert.deepEqual([...result.flushedPaths].sort(), ['GM/autre.pdf', 'GM/cours.pdf']);
  assert.equal(result.conversationsByPath['GM/cours.pdf'], 'conv-GM/cours.pdf');
  assert.deepEqual([...createdFor].sort(), ['GM/autre.pdf', 'GM/cours.pdf']);
  assert.deepEqual(readGuestHistory(), {}, 'flushed entries leave the device cache');
});

test('flushGuestHistory reuses the existing conversation for a path', async () => {
  await appendExchange({
    sourcePath: 'GM/cours.pdf',
    authenticated: false,
    userText: 'Question restée en cache',
    assistantText: 'Réponse en cache',
    clientIds: { userId: 'u-reuse', assistantId: 'a-reuse' },
  });

  const created = [];
  const appendedTo = [];
  stubFetch((url, options) => {
    if (options.method === 'POST' && url.endsWith('/api/chat/conversations')) {
      created.push(url);
      return { status: 201, payload: { ok: true, conversation: { id: 'should-not-be-created' } } };
    }
    if (options.method === 'POST' && url.includes('/messages')) {
      appendedTo.push(url);
      return { status: 201, payload: { ok: true, message: { id: 'm-new' } } };
    }
    if (url.endsWith('/api/chat/conversations')) {
      return {
        status: 200,
        payload: {
          ok: true,
          items: [{ id: 'existing-conv', contextPath: 'GM/cours.pdf', updatedAt: '2026-01-02 10:00:00' }],
        },
      };
    }
    return { status: 404, payload: {} };
  });

  const result = await flushGuestHistory();
  assert.deepEqual(result.flushedPaths, ['GM/cours.pdf']);
  assert.equal(result.conversationsByPath['GM/cours.pdf'], 'existing-conv');
  assert.deepEqual(created, [], 'no duplicate conversation is created');
  assert.equal(appendedTo.length, 2);
  assert.ok(appendedTo.every((url) => url.includes('/api/chat/conversations/existing-conv/messages')));
  assert.deepEqual(readGuestHistory(), {});
});

test('flushGuestHistory skips guest messages already stored in the reused conversation', async () => {
  await appendExchange({
    sourcePath: 'GM/cours.pdf',
    authenticated: false,
    userText: 'Question déjà synchronisée ?',
    assistantText: 'Réponse déjà synchronisée',
    clientIds: { userId: 'u-dup', assistantId: 'a-dup' },
  });
  await appendExchange({
    sourcePath: 'GM/cours.pdf',
    authenticated: false,
    userText: 'Question vraiment nouvelle',
    assistantText: 'Nouvelle réponse',
    clientIds: { userId: 'u-dup-2', assistantId: 'a-dup-2' },
  });

  const appendedBodies = [];
  stubFetch((url, options) => {
    if (options.method === 'POST' && url.includes('/messages')) {
      appendedBodies.push(JSON.parse(options.body).body);
      return { status: 201, payload: { ok: true, message: { id: 'm-new' } } };
    }
    if (options.method === 'POST' && url.endsWith('/api/chat/conversations')) {
      return { status: 201, payload: { ok: true, conversation: { id: 'should-not-be-created' } } };
    }
    if (url.endsWith('/api/chat/conversations/existing-conv')) {
      return {
        status: 200,
        payload: {
          ok: true,
          conversationId: 'existing-conv',
          messages: [
            { id: 'm1', role: 'user', body: 'Question déjà synchronisée ?', sources: '' },
            { id: 'm2', role: 'assistant', body: 'Réponse déjà synchronisée', sources: '' },
          ],
        },
      };
    }
    if (url.endsWith('/api/chat/conversations')) {
      return {
        status: 200,
        payload: {
          ok: true,
          items: [{ id: 'existing-conv', contextPath: 'GM/cours.pdf', updatedAt: '2026-01-02T10:00:00Z' }],
        },
      };
    }
    return { status: 404, payload: {} };
  });

  const result = await flushGuestHistory();
  assert.deepEqual(result.flushedPaths, ['GM/cours.pdf']);
  assert.deepEqual(appendedBodies, ['Question vraiment nouvelle', 'Nouvelle réponse'],
    'only the not-yet-stored exchange is appended; no duplicates from a repeated flush');
  assert.deepEqual(readGuestHistory(), {}, 'the cache entry is still cleared on success');
});

test('flushGuestHistory keeps entries when the server refuses', async () => {
  await appendExchange({
    sourcePath: 'GM/cours.pdf',
    authenticated: false,
    userText: 'Question ?',
    assistantText: 'Réponse.',
    clientIds: { userId: 'u-kept', assistantId: 'a-kept' },
  });
  stubFetch(() => ({ status: 405, payload: { error: 'Method Not Allowed' } }));

  const result = await flushGuestHistory();
  assert.deepEqual(result.flushedPaths, []);
  assert.equal(guestHistoryFor('GM/cours.pdf').length, 2, 'the entry survives for a later retry');
});

test('deleteHistoryForDocument deletes on the server and clears the cache', async () => {
  await appendExchange({
    sourcePath: 'GM/cours.pdf',
    authenticated: false,
    userText: 'Question ?',
    assistantText: 'Réponse.',
    clientIds: { userId: 'u-del', assistantId: 'a-del' },
  });
  const calls = stubFetch(() => ({ status: 200, payload: { ok: true } }));

  const result = await deleteHistoryForDocument({
    sourcePath: 'GM/cours.pdf',
    authenticated: true,
    conversationId: 'conv-1',
  });
  assert.deepEqual(result, { deleted: true, conversationId: null });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.method, 'DELETE');
  assert.ok(calls[0].url.endsWith('/api/chat/conversations/conv-1'));
  assert.deepEqual(guestHistoryFor('GM/cours.pdf'), []);
});
