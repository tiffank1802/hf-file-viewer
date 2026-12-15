import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';
import { handleConversationsRequest } from '../worker/conversations.js';
import { hashSessionToken, toSqliteTime } from '../worker/auth.js';

const ALICE_TOKEN = 'd1_alice-token-00000001';
const BOB_TOKEN = 'd1_bob-token-0000000002';

// Minimal in-memory D1 fake over sessions/conversations/messages:
// prepare(sql).bind(...params).all()/first()/run() dispatching on the
// SQL shapes worker/conversations.js and worker/auth.js emit.
class FakeD1Statement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.params = [];
  }

  bind(...params) {
    this.params = params;
    return this;
  }

  async all() {
    return { success: true, results: this.db.selectRows(this.sql, this.params), meta: {} };
  }

  async first() {
    return this.db.selectRows(this.sql, this.params)[0] ?? null;
  }

  async run() {
    return this.db.execute(this.sql, this.params);
  }
}

class FakeD1Database {
  constructor() {
    this.sessions = [];
    this.conversations = [];
    this.messages = [];
    this.counter = 0;
  }

  stamp() {
    this.counter += 1;
    return new Date(Date.UTC(2026, 0, 1) + this.counter * 1000).toISOString();
  }

  prepare(sql) {
    return new FakeD1Statement(this, sql);
  }

  selectRows(sql, params) {
    const normalized = sql.toUpperCase();
    if (!normalized.startsWith('SELECT')) throw new Error(`Unexpected SELECT: ${sql}`);

    if (normalized.includes('FROM SESSIONS') && normalized.includes('WHERE TOKEN_HASH')) {
      const row = this.sessions.find(
        (entry) =>
          entry.token_hash === params[0] &&
          (params[1] === undefined || entry.expires_at > params[1]),
      );
      return row ? [{ ...row }] : [];
    }

    if (normalized.includes('FROM CONVERSATIONS')) {
      if (normalized.includes('ORDER BY UPDATED_AT DESC')) {
        const [userId] = params;
        return this.conversations
          .filter((row) => row.user_id === userId)
          .sort((a, b) => {
            if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? 1 : -1;
            return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
          })
          .slice(0, 100)
          .map((row) => ({ ...row }));
      }
      if (normalized.includes('WHERE ID=?')) {
        const [id, userId] = params;
        const row = this.conversations.find(
          (entry) => entry.id === id && entry.user_id === userId,
        );
        return row ? [{ ...row }] : [];
      }
    }

    if (normalized.includes('FROM MESSAGES')) {
      if (normalized.includes('WHERE CONVERSATION_ID=?')) {
        const [conversationId, userId] = params;
        return this.messages
          .filter((row) => row.conversation_id === conversationId && row.user_id === userId)
          .sort((a, b) => a.seq - b.seq)
          .map((row) => ({ ...row }));
      }
      if (normalized.includes('WHERE ID=?')) {
        const [id, userId] = params;
        const row = this.messages.find((entry) => entry.id === id && entry.user_id === userId);
        return row ? [{ ...row }] : [];
      }
    }

    throw new Error(`Unhandled SELECT: ${sql}`);
  }

  execute(sql, params) {
    const normalized = sql.toUpperCase();

    if (normalized.startsWith('INSERT INTO CONVERSATIONS')) {
      const [id, userId, title, preview, contextPath] = params;
      const stamp = this.stamp();
      this.conversations.push({
        id,
        user_id: userId,
        title,
        preview,
        context_path: contextPath,
        created_at: stamp,
        updated_at: stamp,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.startsWith('INSERT INTO MESSAGES')) {
      // (id,user_id,conversation_id,role, <conversation_id of the seq
      // subquery>, body, sources): seq = COALESCE(MAX(seq),-1)+1.
      const [id, userId, conversationId, role, subqueryConversationId, body, sources] = params;
      const siblings = this.messages.filter(
        (row) => row.conversation_id === subqueryConversationId,
      );
      const seq = siblings.length ? Math.max(...siblings.map((row) => row.seq)) + 1 : 0;
      const stamp = this.stamp();
      this.messages.push({
        id,
        user_id: userId,
        conversation_id: conversationId,
        role,
        seq,
        body,
        sources,
        created_at: stamp,
        updated_at: stamp,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.startsWith('UPDATE CONVERSATIONS')) {
      let title;
      let preview;
      let id;
      let userId;
      if (normalized.includes('SET TITLE=?')) {
        [title, preview, id, userId] = params;
      } else {
        [preview, id, userId] = params;
      }
      const row = this.conversations.find(
        (entry) => entry.id === id && entry.user_id === userId,
      );
      if (!row) return { success: true, meta: { changes: 0 } };
      if (title !== undefined) row.title = title;
      row.preview = preview;
      row.updated_at = this.stamp();
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.startsWith('DELETE FROM MESSAGES')) {
      const [conversationId, userId] = params;
      const before = this.messages.length;
      this.messages = this.messages.filter(
        (row) => !(row.conversation_id === conversationId && row.user_id === userId),
      );
      return { success: true, meta: { changes: before - this.messages.length } };
    }

    if (normalized.startsWith('DELETE FROM CONVERSATIONS')) {
      const [id, userId] = params;
      const before = this.conversations.length;
      this.conversations = this.conversations.filter(
        (row) => !(row.id === id && row.user_id === userId),
      );
      return { success: true, meta: { changes: before - this.conversations.length } };
    }

    throw new Error(`Unhandled statement: ${sql}`);
  }
}

class FakeRateLimiter {
  constructor(limitValue = 1000) {
    this.limitValue = limitValue;
    this.counts = new Map();
    this.keys = [];
  }

  async limit({ key }) {
    this.keys.push(key);
    const next = (this.counts.get(key) || 0) + 1;
    this.counts.set(key, next);
    return { success: next <= this.limitValue };
  }
}

async function seedSession(db, userId, token) {
  db.sessions.push({
    id: `session-${userId}`,
    token_hash: await hashSessionToken(token),
    user_id: userId,
    created_at: toSqliteTime(new Date()),
    expires_at: toSqliteTime(new Date(Date.now() + 86400000)),
    restricted: 0,
  });
}

async function createHarness({ envOverrides = {}, rateLimiter } = {}) {
  const db = new FakeD1Database();
  await seedSession(db, 'alice001', ALICE_TOKEN);
  await seedSession(db, 'bob00001', BOB_TOKEN);
  let sequence = 0;
  const limiter = rateLimiter ?? new FakeRateLimiter();
  const env = {
    USER_DB: db,
    USER_DB_AUTH_ENABLED: '1',
    CHAT_HISTORY_LIMITER: limiter,
    ...envOverrides,
  };
  const deps = { randomId: () => `row-${++sequence}` };
  return { db, env, deps, limiter };
}

function makeRequest(pathname, { method = 'GET', token, cookie, body, rawBody, contentType, origin, ip } = {}) {
  const headers = {};
  if (cookie !== undefined) headers.Cookie = cookie;
  else if (token !== undefined && token !== null) headers.Cookie = `enise_session=${token}`;
  if (origin !== undefined) headers.Origin = origin;
  if (ip !== undefined) headers['CF-Connecting-IP'] = ip;
  let payload = rawBody;
  if (body !== undefined) payload = JSON.stringify(body);
  if (payload !== undefined) {
    headers['Content-Type'] = contentType ?? 'application/json';
    return new Request(`https://example.test${pathname}`, { method, headers, body: payload });
  }
  return new Request(`https://example.test${pathname}`, { method, headers });
}

async function call(harness, pathname, options = {}) {
  return handleConversationsRequest(makeRequest(pathname, options), harness.env, harness.deps);
}

async function createConversation(harness, token, bodyOverrides = {}) {
  const response = await call(harness, '/api/chat/conversations', {
    method: 'POST',
    token,
    body: { title: 'Cours de mécanique', contextPath: 'GM', ...bodyOverrides },
  });
  assert.equal(response.status, 201, await response.clone().text());
  return response.json();
}

async function appendMessage(harness, token, conversationId, bodyOverrides = {}) {
  const response = await call(harness, `/api/chat/conversations/${conversationId}/messages`, {
    method: 'POST',
    token,
    body: { role: 'user', body: 'Bonjour', ...bodyOverrides },
  });
  assert.equal(response.status, 201, await response.clone().text());
  return response.json();
}

test('gate off, unbound USER_DB, and foreign paths return null', async () => {
  const harness = await createHarness();
  assert.equal(
    await call(
      { ...harness, env: { ...harness.env, USER_DB_AUTH_ENABLED: '0' } },
      '/api/chat/conversations',
      { token: ALICE_TOKEN },
    ),
    null,
  );
  assert.equal(
    await call({ ...harness, env: { USER_DB_AUTH_ENABLED: '1' } }, '/api/chat/conversations', {
      token: ALICE_TOKEN,
    }),
    null,
  );
  assert.equal(await call(harness, '/api/chat', { token: ALICE_TOKEN }), null);
  assert.equal(await call(harness, '/api/tree', { token: ALICE_TOKEN }), null);
});

test('legacy Appwrite cookie keeps the Go proxy path (null, no limiter hit)', async () => {
  const harness = await createHarness();
  assert.equal(await call(harness, '/api/chat/conversations', { token: 'appwrite-session-token' }), null);
  const mutation = await call(harness, '/api/chat/conversations', {
    method: 'POST',
    token: 'appwrite-session-token',
    body: { title: 'x' },
  });
  assert.equal(mutation, null);
  assert.equal(harness.limiter.keys.length, 0);
  assert.equal(harness.db.conversations.length, 0);
});

test('no cookie is 401 with the conversations message, no DB write', async () => {
  const harness = await createHarness();
  const list = await call(harness, '/api/chat/conversations', {});
  assert.equal(list.status, 401);
  assert.deepEqual(await list.json(), {
    error: 'Connecte-toi pour voir tes conversations.',
  });

  const mutation = await call(harness, '/api/chat/conversations', {
    method: 'POST',
    body: { title: 'x' },
  });
  assert.equal(mutation.status, 401);
  assert.deepEqual(await mutation.json(), {
    error: 'Connecte-toi pour voir tes conversations.',
  });
  assert.equal(harness.db.conversations.length, 0);
});

test('unknown d1_ token is 401 expired and clears the cookie; duplicates rejected', async () => {
  const harness = await createHarness();
  const response = await call(harness, '/api/chat/conversations', {
    token: 'd1_unknown-token-00000000',
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'Session expirée. Reconnecte-toi.' });
  const setCookie = response.headers.get('set-cookie') || '';
  assert.ok(setCookie.includes('enise_session=;'), setCookie);
  assert.ok(setCookie.includes('Max-Age=0'), setCookie);
  assert.ok(setCookie.includes('HttpOnly'), setCookie);
  assert.ok(setCookie.includes('Secure'), setCookie);

  const duplicate = await call(harness, '/api/chat/conversations', {
    cookie: `enise_session=${ALICE_TOKEN}; enise_session=${ALICE_TOKEN}`,
  });
  assert.equal(duplicate.status, 401);
  assert.deepEqual(await duplicate.json(), {
    error: 'Connecte-toi pour voir tes conversations.',
  });
});

test('create + append round-trip: seq increments, preview/title update, list order, detail', async () => {
  const harness = await createHarness();
  const created = await createConversation(harness, ALICE_TOKEN, { title: '  Cours de mécanique  ' });
  assert.equal(created.ok, true);
  assert.equal(created.conversation.id, 'row-1');
  assert.equal(created.conversation.title, 'Cours de mécanique');
  assert.equal(created.conversation.preview, '');
  assert.equal(created.conversation.contextPath, 'GM');
  assert.ok(created.conversation.updatedAt);

  const citations = [{ path: 'GM/cours.pdf', name: 'cours.pdf', type: 'file' }];
  const first = await appendMessage(harness, ALICE_TOKEN, 'row-1', {
    body: '  Où sont les polys ?  ',
    citations,
  });
  assert.equal(first.ok, true);
  assert.equal(first.message.id, 'row-2');
  assert.equal(first.message.conversationId, 'row-1');
  assert.equal(first.message.role, 'user');
  assert.equal(first.message.body, 'Où sont les polys ?');
  // Go public alias for the same text (LibraryChat restore).
  assert.equal(first.message.text, 'Où sont les polys ?');
  assert.equal(first.message.seq, 0);
  // Stored JSON string, plus the parsed Go-style alias.
  assert.equal(first.message.sources, JSON.stringify(citations));
  assert.deepEqual(first.message.documents, citations);
  assert.ok(first.message.createdAt);
  assert.equal(harness.db.messages[0].sources, JSON.stringify(citations));

  const second = await appendMessage(harness, ALICE_TOKEN, 'row-1', {
    role: 'assistant',
    body: 'Dans le dossier GM.',
    // The frontend sends an empty citations array (and sources:'')
    // for uncited turns; empty stores as '' like Go encodeSources.
    citations: [],
    sources: '',
  });
  assert.equal(second.message.seq, 1);
  assert.equal(second.message.sources, '');
  assert.deepEqual(second.message.documents, []);

  // A second, newer conversation sorts first in the list.
  const other = await createConversation(harness, ALICE_TOKEN, { title: 'TOEIC' });
  const list = await call(harness, '/api/chat/conversations', { token: ALICE_TOKEN });
  assert.equal(list.status, 200);
  const payload = await list.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.enabled, true);
  assert.deepEqual(
    payload.items.map((item) => item.id),
    [other.conversation.id, 'row-1'],
  );
  const firstListed = payload.items[1];
  assert.equal(firstListed.title, 'Cours de mécanique', 'non-empty title is kept');
  assert.equal(firstListed.preview, 'Dans le dossier GM.');

  const detail = await call(harness, '/api/chat/conversations/row-1', { token: ALICE_TOKEN });
  assert.equal(detail.status, 200);
  const detailPayload = await detail.json();
  assert.equal(detailPayload.ok, true);
  assert.equal(detailPayload.conversationId, 'row-1');
  assert.deepEqual(
    detailPayload.messages.map((message) => message.seq),
    [0, 1],
  );
  assert.deepEqual(
    detailPayload.messages.map((message) => message.text),
    ['Où sont les polys ?', 'Dans le dossier GM.'],
  );
  assert.deepEqual(detailPayload.messages[0].documents, citations);
});

test('contextPath up to the catalog 1500-rune cap is stored intact (trimmed); beyond clips at 1500', async () => {
  const harness = await createHarness();
  // 1001 runes (2002 bytes as é): over the former 512 cap, so the
  // reader's exact contextPath match used to miss and fall back to
  // the device cache. The stored path must survive untouched.
  const longPath = `GM/${'é'.repeat(998)}`;
  assert.equal([...longPath].length, 1001);
  const created = await createConversation(harness, ALICE_TOKEN, {
    title: 'Chemin long',
    contextPath: `  ${longPath}  `,
  });
  assert.equal(created.conversation.contextPath, longPath, 'trimmed but not truncated at 512');

  // Exactly at the cap passes intact, and the list round-trips it so
  // the frontend filter (contextPath === sourcePath) can match.
  const exactPath = 'x'.repeat(1500);
  const exact = await createConversation(harness, ALICE_TOKEN, { title: 'Exact', contextPath: exactPath });
  assert.equal(exact.conversation.contextPath, exactPath);

  const list = await call(harness, '/api/chat/conversations', { token: ALICE_TOKEN });
  const paths = (await list.json()).items.map((item) => item.contextPath);
  assert.ok(paths.includes(longPath));
  assert.ok(paths.includes(exactPath));

  // Beyond the cap the value is clipped at exactly 1500 runes.
  const beyond = await createConversation(harness, ALICE_TOKEN, {
    title: 'Beyond',
    contextPath: 'y'.repeat(1700),
  });
  assert.equal([...beyond.conversation.contextPath].length, 1500);
  assert.equal(beyond.conversation.contextPath, 'y'.repeat(1500));
});

test('empty title takes the first message clipped at 80 runes; preview clips at 160', async () => {
  const harness = await createHarness();
  const created = await createConversation(harness, ALICE_TOKEN, { title: '   ', contextPath: '' });
  assert.equal(created.conversation.title, '');

  const longBody = 'é'.repeat(200);
  await appendMessage(harness, ALICE_TOKEN, created.conversation.id, { body: longBody });

  const list = await call(harness, '/api/chat/conversations', { token: ALICE_TOKEN });
  const [item] = (await list.json()).items;
  assert.equal(item.title, 'é'.repeat(80));
  assert.equal(item.preview, 'é'.repeat(160));
});

test('cross-user detail, append and unknown ids are scoped 404s with no writes', async () => {
  const harness = await createHarness();
  const created = await createConversation(harness, ALICE_TOKEN);
  await appendMessage(harness, ALICE_TOKEN, created.conversation.id);

  const foreignDetail = await call(harness, `/api/chat/conversations/${created.conversation.id}`, {
    token: BOB_TOKEN,
  });
  assert.equal(foreignDetail.status, 404);
  assert.deepEqual(await foreignDetail.json(), { error: 'Conversation introuvable.' });

  const foreignAppend = await call(
    harness,
    `/api/chat/conversations/${created.conversation.id}/messages`,
    { method: 'POST', token: BOB_TOKEN, body: { role: 'user', body: 'pas la mienne' } },
  );
  assert.equal(foreignAppend.status, 404);
  assert.deepEqual(await foreignAppend.json(), { error: 'Conversation introuvable.' });
  assert.equal(harness.db.messages.length, 1);

  const bobList = await call(harness, '/api/chat/conversations', { token: BOB_TOKEN });
  assert.deepEqual((await bobList.json()).items, []);

  const unknown = await call(harness, '/api/chat/conversations/row-404', { token: ALICE_TOKEN });
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: 'Conversation introuvable.' });

  const unknownAppend = await call(harness, '/api/chat/conversations/row-404/messages', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { role: 'user', body: 'personne' },
  });
  assert.equal(unknownAppend.status, 404);
  assert.equal(harness.db.messages.length, 1);
});

test('message validation: role enum, non-empty trimmed body, 8000-rune cap', async () => {
  const harness = await createHarness();
  const created = await createConversation(harness, ALICE_TOKEN);
  const path = `/api/chat/conversations/${created.conversation.id}/messages`;
  const cases = [
    { role: 'system', body: 'salut' },
    { role: '', body: 'salut' },
    { body: 'salut' },
    { role: 'user', body: '   ' },
    { role: 'user', body: 42 },
    { role: 'user' },
    { role: 'assistant', body: 'x'.repeat(8001) },
  ];
  for (const body of cases) {
    const response = await call(harness, path, { method: 'POST', token: ALICE_TOKEN, body });
    assert.equal(response.status, 400, JSON.stringify(body).slice(0, 60));
    assert.deepEqual(await response.json(), { error: 'Message invalide.' });
  }
  assert.equal(harness.db.messages.length, 0);

  // Exactly 8000 runes passes (and still fits the 32 KiB body cap).
  const ok = await call(harness, path, {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { role: 'user', body: 'y'.repeat(8000) },
  });
  assert.equal(ok.status, 201);
  assert.equal(harness.db.messages.length, 1);
});

test('unreadable and oversized JSON bodies are 400 Requête illisible', async () => {
  const harness = await createHarness();
  const created = await createConversation(harness, ALICE_TOKEN);

  const unreadable = await call(harness, '/api/chat/conversations', {
    method: 'POST',
    token: ALICE_TOKEN,
    rawBody: '{not json',
  });
  assert.equal(unreadable.status, 400);
  assert.deepEqual(await unreadable.json(), { error: 'Requête illisible.' });

  const oversized = await call(harness, `/api/chat/conversations/${created.conversation.id}/messages`, {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { role: 'user', body: 'x'.repeat(40 * 1024) },
  });
  assert.equal(oversized.status, 400);
  assert.deepEqual(await oversized.json(), { error: 'Requête illisible.' });
  assert.equal(harness.db.messages.length, 0);
});

test('delete is scoped and idempotent: foreign delete keeps the row, own delete removes all', async () => {
  const harness = await createHarness();
  const created = await createConversation(harness, ALICE_TOKEN);
  await appendMessage(harness, ALICE_TOKEN, created.conversation.id);

  const foreign = await call(harness, `/api/chat/conversations/${created.conversation.id}`, {
    method: 'DELETE',
    token: BOB_TOKEN,
  });
  assert.equal(foreign.status, 200);
  assert.deepEqual(await foreign.json(), { ok: true });
  assert.equal(harness.db.conversations.length, 1);
  assert.equal(harness.db.messages.length, 1);

  const removed = await call(harness, `/api/chat/conversations/${created.conversation.id}`, {
    method: 'DELETE',
    token: ALICE_TOKEN,
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { ok: true });
  assert.equal(harness.db.conversations.length, 0);
  assert.equal(harness.db.messages.length, 0);

  const again = await call(harness, `/api/chat/conversations/${created.conversation.id}`, {
    method: 'DELETE',
    token: ALICE_TOKEN,
  });
  assert.equal(again.status, 200, 'deleting a missing conversation stays ok');

  const detail = await call(harness, `/api/chat/conversations/${created.conversation.id}`, {
    token: ALICE_TOKEN,
  });
  assert.equal(detail.status, 404);
});

test('mutation limiter: absent or throwing fails closed 503, denied is 429 with chat-hist: key', async () => {
  const noLimiter = await createHarness({ envOverrides: { CHAT_HISTORY_LIMITER: undefined } });
  const refused = await call(noLimiter, '/api/chat/conversations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { title: 'x' },
  });
  assert.equal(refused.status, 503);
  assert.deepEqual(await refused.json(), { error: 'Conversations indisponibles.' });
  assert.equal(noLimiter.db.conversations.length, 0);

  const throwing = await createHarness({
    rateLimiter: {
      limit: async () => {
        throw new Error('limiter down');
      },
    },
  });
  const failed = await call(throwing, '/api/chat/conversations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { title: 'x' },
  });
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: 'Conversations indisponibles.' });
  assert.equal(throwing.db.conversations.length, 0);

  const denied = await createHarness({ rateLimiter: new FakeRateLimiter(0) });
  const blocked = await call(denied, '/api/chat/conversations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { title: 'x' },
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '60');
  assert.deepEqual(await blocked.json(), {
    error: 'Trop de tentatives. Réessaie dans une minute.',
  });
  assert.equal(denied.db.conversations.length, 0);
  assert.ok(denied.limiter.keys.every((key) => key.startsWith('chat-hist:')));
});

test('deps.rateLimiter wins over the env binding, including explicit null', async () => {
  const harness = await createHarness();
  const request = makeRequest('/api/chat/conversations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { title: 'x' },
  });
  const blocked = await handleConversationsRequest(request, harness.env, {
    randomId: harness.deps.randomId,
    rateLimiter: new FakeRateLimiter(0),
  });
  assert.equal(blocked.status, 429);
  assert.equal(harness.db.conversations.length, 0);

  const failedClosed = await handleConversationsRequest(
    makeRequest('/api/chat/conversations', {
      method: 'POST',
      token: ALICE_TOKEN,
      body: { title: 'x' },
    }),
    harness.env,
    { randomId: harness.deps.randomId, rateLimiter: null },
  );
  assert.equal(failedClosed.status, 503);
  assert.equal(harness.db.conversations.length, 0);
});

test('list limiter: enforced when present (chat-hist-list: key), optional when absent', async () => {
  const denying = await createHarness({ rateLimiter: { limit: async () => ({ success: false }) } });
  const blocked = await call(denying, '/api/chat/conversations', { token: ALICE_TOKEN });
  assert.equal(blocked.status, 429);
  assert.deepEqual(await blocked.json(), {
    error: 'Trop de tentatives. Réessaie dans une minute.',
  });

  const noLimiter = await createHarness({ envOverrides: { CHAT_HISTORY_LIMITER: undefined } });
  const list = await call(noLimiter, '/api/chat/conversations', { token: ALICE_TOKEN });
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), { ok: true, enabled: true, items: [] });
});

test('CSRF guard: text/plain is 415, cross-site origin 403, body-less DELETE allowed', async () => {
  const harness = await createHarness();

  const plain = await call(harness, '/api/chat/conversations', {
    method: 'POST',
    token: ALICE_TOKEN,
    contentType: 'text/plain',
    body: { title: 'x' },
  });
  assert.equal(plain.status, 415);
  assert.deepEqual(await plain.json(), { error: 'Content-Type JSON requis.' });
  assert.equal(harness.limiter.keys.length, 0);
  assert.equal(harness.db.conversations.length, 0);

  const crossSite = await call(harness, '/api/chat/conversations', {
    method: 'POST',
    token: ALICE_TOKEN,
    origin: 'https://evil.example',
    body: { title: 'x' },
  });
  assert.equal(crossSite.status, 403);
  assert.deepEqual(await crossSite.json(), { error: 'Origine non autorisée.' });

  const created = await createConversation(harness, ALICE_TOKEN);

  const crossDelete = await call(harness, `/api/chat/conversations/${created.conversation.id}`, {
    method: 'DELETE',
    token: ALICE_TOKEN,
    origin: 'https://evil.example',
  });
  assert.equal(crossDelete.status, 403);
  assert.equal(harness.db.conversations.length, 1);

  // A present-but-non-JSON Content-Type on DELETE is still rejected.
  const plainDelete = await call(harness, `/api/chat/conversations/${created.conversation.id}`, {
    method: 'DELETE',
    token: ALICE_TOKEN,
    contentType: 'text/plain',
    body: {},
  });
  assert.equal(plainDelete.status, 415);
  assert.equal(harness.db.conversations.length, 1);

  // The reader's DELETE carries no body/Content-Type: it must pass.
  const removed = await call(harness, `/api/chat/conversations/${created.conversation.id}`, {
    method: 'DELETE',
    token: ALICE_TOKEN,
  });
  assert.equal(removed.status, 200);
  assert.equal(harness.db.conversations.length, 0);
});

test('malformed ids are 404 Conversation introuvable; wrong methods are 405', async () => {
  const harness = await createHarness();
  for (const path of ['/api/chat/conversations/_bad', '/api/chat/conversations/a/b', '/api/chat/conversations/']) {
    const response = await call(harness, path, { token: ALICE_TOKEN });
    assert.equal(response.status, 404, path);
    assert.deepEqual(await response.json(), { error: 'Conversation introuvable.' });
  }

  const wrongMethod = await call(harness, '/api/chat/conversations/row-1', {
    method: 'PUT',
    token: ALICE_TOKEN,
    body: {},
  });
  assert.equal(wrongMethod.status, 405);
});

test('index integration: flag on + d1_ served by Worker; flag off falls through to proxy (501)', async () => {
  const harness = await createHarness();
  const servedEnv = {
    USER_DB: harness.db,
    USER_DB_AUTH_ENABLED: '1',
    CHAT_HISTORY_LIMITER: harness.limiter,
    ASSETS: { fetch: async () => new Response('assets') },
  };
  const served = await worker.fetch(
    new Request('https://example.test/api/chat/conversations', {
      headers: { Cookie: `enise_session=${ALICE_TOKEN}` },
    }),
    servedEnv,
    { waitUntil() {} },
  );
  assert.equal(served.status, 200);
  assert.deepEqual(await served.json(), { ok: true, enabled: true, items: [] });

  // Flag off: handleConversationsRequest returns null and the
  // conversations branch proxies to Go, which is unconfigured here.
  const proxiedEnv = {
    USER_DB: harness.db,
    USER_DB_AUTH_ENABLED: '0',
    ASSETS: { fetch: async () => new Response('assets') },
  };
  const proxied = await worker.fetch(
    new Request('https://example.test/api/chat/conversations', {
      headers: { Cookie: `enise_session=${ALICE_TOKEN}` },
    }),
    proxiedEnv,
    { waitUntil() {} },
  );
  assert.equal(proxied.status, 501);

  // Non-D1 cookie with the flag on also falls through to the proxy.
  const legacy = await worker.fetch(
    new Request('https://example.test/api/chat/conversations', {
      headers: { Cookie: 'enise_session=appwrite-session-token' },
    }),
    servedEnv,
    { waitUntil() {} },
  );
  assert.equal(legacy.status, 501);
});

test('index integration: existing /api/chat proxy branch is untouched (501 unconfigured)', async () => {
  const harness = await createHarness();
  const env = {
    USER_DB: harness.db,
    USER_DB_AUTH_ENABLED: '1',
    CHAT_HISTORY_LIMITER: harness.limiter,
    ASSETS: { fetch: async () => new Response('assets') },
  };
  const response = await worker.fetch(
    new Request('https://example.test/api/chat/status', {
      headers: { Cookie: `enise_session=${ALICE_TOKEN}` },
    }),
    env,
    { waitUntil() {} },
  );
  assert.equal(response.status, 501);
});
