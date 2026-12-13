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
  __setChatHistoryStorageForTests,
  appendExchange,
  appendGuestMessages,
  clearGuestHistoryForPath,
  conversationTitleFor,
  deleteHistoryForDocument,
  flushGuestHistory,
  guestHistoryFor,
  loadHistoryForDocument,
  parseStoredCitations,
  pruneGuestHistory,
  readGuestHistory,
  serializeCitationsForStorage,
  toReaderMessages,
  writeGuestHistory,
} from '../src/services/chatHistory.js';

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
  const { conversationId } = await appendExchange({
    sourcePath: path,
    authenticated: false,
    userText: 'Que vaut l’énergie cinétique ?',
    assistantText: 'Elle vaut ½mv² [S1].',
    citations: [CITATION],
    clientIds: { userId: 'reader-user-1', assistantId: 'reader-assistant-2' },
  });
  assert.equal(conversationId, null);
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
