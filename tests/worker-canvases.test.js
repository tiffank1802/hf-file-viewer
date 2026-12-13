import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';
import { handleCanvasesRequest } from '../worker/canvases.js';
import { hashSessionToken, toSqliteTime } from '../worker/auth.js';

const ALICE_TOKEN = 'd1_alice-token-00000001';
const BOB_TOKEN = 'd1_bob-token-0000000002';

// Minimal in-memory D1 fake over sessions/canvases:
// prepare(sql).bind(...params).all()/first()/run() dispatching on the
// SQL shapes worker/canvases.js and worker/auth.js emit.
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
    this.canvases = [];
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

    if (normalized.includes('FROM CANVASES')) {
      if (normalized.includes('ORDER BY UPDATED_AT DESC')) {
        const [userId] = params;
        return this.canvases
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
        const row = this.canvases.find((entry) => entry.id === id && entry.user_id === userId);
        return row ? [{ ...row }] : [];
      }
    }

    throw new Error(`Unhandled SELECT: ${sql}`);
  }

  execute(sql, params) {
    const normalized = sql.toUpperCase();

    if (normalized.startsWith('INSERT INTO CANVASES')) {
      // Map params through the column list in the SQL so the fake
      // tracks the real schema (incl. background/section) generically.
      const columnsMatch = sql.match(/\(([^)]+)\)\s*VALUES/i);
      const columns = columnsMatch
        ? columnsMatch[1].split(',').map((column) => column.trim())
        : [];
      const stamp = this.stamp();
      const row = {
        background: 'dots',
        section: 'Notes',
        elements_json: '[]',
        created_at: stamp,
        updated_at: stamp,
      };
      columns.forEach((column, index) => {
        row[column] = params[index];
      });
      this.canvases.push(row);
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.startsWith('UPDATE CANVASES')) {
      const setMatch = sql.match(/SET\s+(.+?)\s+WHERE\s+id=\?\s+AND\s+user_id=\?/is);
      const assignments = setMatch
        ? setMatch[1].split(',').map((part) => part.trim())
        : [];
      let paramIndex = 0;
      const updates = {};
      for (const assignment of assignments) {
        const [column, value] = assignment.split('=').map((part) => part.trim());
        if (value === '?') {
          updates[column] = params[paramIndex];
          paramIndex += 1;
        }
        // CURRENT_TIMESTAMP assignments are handled by the stamp below.
      }
      const [id, userId] = params.slice(paramIndex);
      const row = this.canvases.find((entry) => entry.id === id && entry.user_id === userId);
      if (!row) return { success: true, meta: { changes: 0 } };
      Object.assign(row, updates);
      row.updated_at = this.stamp();
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.startsWith('DELETE FROM CANVASES')) {
      const [id, userId] = params;
      const before = this.canvases.length;
      this.canvases = this.canvases.filter((row) => !(row.id === id && row.user_id === userId));
      return { success: true, meta: { changes: before - this.canvases.length } };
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
    CANVASES_LIMITER: limiter,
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
  return handleCanvasesRequest(makeRequest(pathname, options), harness.env, harness.deps);
}

function validElements() {
  return [
    { id: 'el-1', type: 'note', x: 10, y: 20, w: 200, h: 80, text: 'Idée de révisions' },
    { id: 'el-2', type: 'image', x: -5.5, y: 0 },
  ];
}

async function createCanvas(harness, token, bodyOverrides = {}) {
  const response = await call(harness, '/api/canvases', {
    method: 'POST',
    token,
    body: { title: 'Plan de révision', documentPath: 'GM/cours.pdf', ...bodyOverrides },
  });
  assert.equal(response.status, 201, await response.clone().text());
  return response.json();
}

test('gate off, unbound USER_DB, and foreign paths return null', async () => {
  const harness = await createHarness();
  assert.equal(
    await call(
      { ...harness, env: { ...harness.env, USER_DB_AUTH_ENABLED: '0' } },
      '/api/canvases',
      { token: ALICE_TOKEN },
    ),
    null,
  );
  assert.equal(
    await call({ ...harness, env: { USER_DB_AUTH_ENABLED: '1' } }, '/api/canvases', {
      token: ALICE_TOKEN,
    }),
    null,
  );
  assert.equal(await call(harness, '/api/chat/conversations', { token: ALICE_TOKEN }), null);
  assert.equal(await call(harness, '/api/tree', { token: ALICE_TOKEN }), null);
});

test('legacy Appwrite cookie returns null (no Go fallback), no limiter hit', async () => {
  const harness = await createHarness();
  assert.equal(await call(harness, '/api/canvases', { token: 'appwrite-session-token' }), null);
  const mutation = await call(harness, '/api/canvases', {
    method: 'POST',
    token: 'appwrite-session-token',
    body: { title: 'x' },
  });
  assert.equal(mutation, null);
  assert.equal(harness.limiter.keys.length, 0);
  assert.equal(harness.db.canvases.length, 0);
});

test('no cookie is 401 with the notes message, no DB write', async () => {
  const harness = await createHarness();
  const list = await call(harness, '/api/canvases', {});
  assert.equal(list.status, 401);
  assert.deepEqual(await list.json(), {
    error: 'Connecte-toi pour utiliser tes notes.',
  });

  const mutation = await call(harness, '/api/canvases', {
    method: 'POST',
    body: { title: 'x' },
  });
  assert.equal(mutation.status, 401);
  assert.deepEqual(await mutation.json(), {
    error: 'Connecte-toi pour utiliser tes notes.',
  });
  assert.equal(harness.db.canvases.length, 0);
});

test('unknown d1_ token is 401 expired and clears the cookie; duplicates rejected', async () => {
  const harness = await createHarness();
  const response = await call(harness, '/api/canvases', {
    token: 'd1_unknown-token-00000000',
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'Session expirée. Reconnecte-toi.' });
  const setCookie = response.headers.get('set-cookie') || '';
  assert.ok(setCookie.includes('enise_session=;'), setCookie);
  assert.ok(setCookie.includes('Max-Age=0'), setCookie);
  assert.ok(setCookie.includes('HttpOnly'), setCookie);
  assert.ok(setCookie.includes('Secure'), setCookie);

  const duplicate = await call(harness, '/api/canvases', {
    cookie: `enise_session=${ALICE_TOKEN}; enise_session=${ALICE_TOKEN}`,
  });
  assert.equal(duplicate.status, 401);
  assert.deepEqual(await duplicate.json(), {
    error: 'Connecte-toi pour utiliser tes notes.',
  });
});

test('create/list/get/put/delete round-trip; list summaries carry no elements', async () => {
  const harness = await createHarness();
  const created = await createCanvas(harness, ALICE_TOKEN, { title: '  Plan de révision  ' });
  assert.equal(created.ok, true);
  assert.equal(created.canvas.id, 'row-1');
  assert.equal(created.canvas.title, 'Plan de révision');
  assert.equal(created.canvas.documentPath, 'GM/cours.pdf');
  assert.equal(created.canvas.background, 'dots', 'background defaults to dots');
  assert.equal(created.canvas.section, 'Notes', 'section defaults to Notes');
  assert.deepEqual(created.canvas.elements, []);
  assert.ok(created.canvas.createdAt && created.canvas.updatedAt);
  assert.equal(harness.db.canvases[0].elements_json, '[]');
  assert.equal(harness.db.canvases[0].user_id, 'alice001');

  // Defaults: omitted title/documentPath store as ''.
  const bare = await createCanvas(harness, ALICE_TOKEN, { title: undefined, documentPath: undefined });
  assert.equal(bare.canvas.title, '');
  assert.equal(bare.canvas.documentPath, '');

  // Newest first, and summaries have no elements field at all.
  const list = await call(harness, '/api/canvases', { token: ALICE_TOKEN });
  assert.equal(list.status, 200);
  const payload = await list.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.enabled, true);
  assert.deepEqual(
    payload.canvases.map((canvas) => canvas.id),
    [bare.canvas.id, 'row-1'],
  );
  for (const canvas of payload.canvases) {
    assert.equal('elements' in canvas, false, 'list summaries must not carry elements');
    assert.deepEqual(Object.keys(canvas).sort(), [
      'background',
      'createdAt',
      'documentPath',
      'id',
      'section',
      'title',
      'updatedAt',
    ]);
    assert.equal(canvas.background, 'dots');
    assert.equal(canvas.section, 'Notes');
  }

  const elements = validElements();
  const put = await call(harness, '/api/canvases/row-1', {
    method: 'PUT',
    token: ALICE_TOKEN,
    body: { title: '  Titre mis à jour  ', elements },
  });
  assert.equal(put.status, 200, await put.clone().text());
  const putPayload = await put.json();
  assert.equal(putPayload.ok, true);
  assert.equal(putPayload.canvas.id, 'row-1');
  assert.equal(putPayload.canvas.title, 'Titre mis à jour');
  assert.equal(putPayload.canvas.documentPath, 'GM/cours.pdf', 'PUT never rewrites documentPath');
  assert.deepEqual(putPayload.canvas.elements, elements);
  assert.deepEqual(JSON.parse(harness.db.canvases[0].elements_json), elements);

  // Title omitted: preserved while elements are replaced.
  const replacement = [{ id: 'el-9', type: 'note', x: 1, y: 2 }];
  const putAgain = await call(harness, '/api/canvases/row-1', {
    method: 'PUT',
    token: ALICE_TOKEN,
    body: { elements: replacement },
  });
  assert.equal((await putAgain.json()).canvas.title, 'Titre mis à jour');

  const fetched = await call(harness, '/api/canvases/row-1', { token: ALICE_TOKEN });
  assert.equal(fetched.status, 200);
  assert.deepEqual((await fetched.json()).canvas.elements, replacement);

  // List still shows summaries after elements exist.
  const listAfter = await call(harness, '/api/canvases', { token: ALICE_TOKEN });
  const summaries = (await listAfter.json()).canvases;
  assert.equal('elements' in summaries.find((canvas) => canvas.id === 'row-1'), false);

  const removed = await call(harness, '/api/canvases/row-1', {
    method: 'DELETE',
    token: ALICE_TOKEN,
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { ok: true });
  assert.equal(harness.db.canvases.length, 1);

  const gone = await call(harness, '/api/canvases/row-1', { token: ALICE_TOKEN });
  assert.equal(gone.status, 404);
  assert.deepEqual(await gone.json(), { error: 'Canvas introuvable.' });
});

test('cross-user get/put are scoped 404s; foreign delete is a scoped no-op ok', async () => {
  const harness = await createHarness();
  const created = await createCanvas(harness, ALICE_TOKEN);
  const id = created.canvas.id;
  await call(harness, `/api/canvases/${id}`, {
    method: 'PUT',
    token: ALICE_TOKEN,
    body: { elements: validElements() },
  });

  const foreignGet = await call(harness, `/api/canvases/${id}`, { token: BOB_TOKEN });
  assert.equal(foreignGet.status, 404);
  assert.deepEqual(await foreignGet.json(), { error: 'Canvas introuvable.' });

  const foreignPut = await call(harness, `/api/canvases/${id}`, {
    method: 'PUT',
    token: BOB_TOKEN,
    body: { title: 'Volé', elements: [] },
  });
  assert.equal(foreignPut.status, 404);
  assert.deepEqual(await foreignPut.json(), { error: 'Canvas introuvable.' });
  assert.equal(harness.db.canvases[0].title, 'Plan de révision');
  assert.deepEqual(JSON.parse(harness.db.canvases[0].elements_json), validElements());

  const bobList = await call(harness, '/api/canvases', { token: BOB_TOKEN });
  assert.deepEqual((await bobList.json()).canvases, []);

  const foreignDelete = await call(harness, `/api/canvases/${id}`, {
    method: 'DELETE',
    token: BOB_TOKEN,
  });
  assert.equal(foreignDelete.status, 200);
  assert.deepEqual(await foreignDelete.json(), { ok: true });
  assert.equal(harness.db.canvases.length, 1, 'foreign delete removes nothing');

  const unknown = await call(harness, '/api/canvases/row-404', { token: ALICE_TOKEN });
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: 'Canvas introuvable.' });

  const unknownPut = await call(harness, '/api/canvases/row-404', {
    method: 'PUT',
    token: ALICE_TOKEN,
    body: { elements: [] },
  });
  assert.equal(unknownPut.status, 404);
});

test('PUT validation: elements required, count cap, element shapes — stored canvas untouched', async () => {
  const harness = await createHarness();
  const created = await createCanvas(harness, ALICE_TOKEN);
  const path = `/api/canvases/${created.canvas.id}`;
  const tooMany = Array.from({ length: 501 }, (_, index) => ({
    id: `el-${index}`,
    type: 'note',
    x: 0,
    y: 0,
  }));
  const cases = [
    {},
    { elements: 'pas un tableau' },
    { elements: tooMany },
    { elements: [null] },
    { elements: [['pas', 'un', 'objet']] },
    { elements: [{ type: 'note', x: 0, y: 0 }] },
    { elements: [{ id: '  ', type: 'note', x: 0, y: 0 }] },
    { elements: [{ id: 'el-1', x: 0, y: 0 }] },
    { elements: [{ id: 'el-1', type: 3, x: 0, y: 0 }] },
    { elements: [{ id: 'el-1', type: 'note', x: '10', y: 0 }] },
    { elements: [{ id: 'el-1', type: 'note', x: 0 }] },
    { elements: [{ id: 'el-1', type: 'note', x: 0, y: 0, w: -1 }] },
    { elements: [{ id: 'el-1', type: 'note', x: 0, y: 0, h: 'grand' }] },
    { elements: [{ id: 'el-1', type: 'note', x: 0, y: 0, w: null }] },
  ];
  for (const body of cases) {
    const response = await call(harness, path, { method: 'PUT', token: ALICE_TOKEN, body });
    assert.equal(response.status, 400, JSON.stringify(body).slice(0, 80));
    assert.deepEqual(await response.json(), { error: 'Canvas invalide.' });
  }
  assert.equal(harness.db.canvases[0].elements_json, '[]', 'rejected PUTs write nothing');

  // Boundary: exactly 500 minimal elements passes.
  const maxOk = Array.from({ length: 500 }, (_, index) => ({
    id: `el-${index}`,
    type: 'note',
    x: 0,
    y: 0,
  }));
  const ok = await call(harness, path, {
    method: 'PUT',
    token: ALICE_TOKEN,
    body: { elements: maxOk },
  });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).canvas.elements.length, 500);
});

test('PUT serialized size cap: over 512000 chars is Canvas trop volumineux, under the 1 MiB body cap', async () => {
  const harness = await createHarness();
  const created = await createCanvas(harness, ALICE_TOKEN);
  const big = [{ id: 'el-1', type: 'note', x: 0, y: 0, blob: 'x'.repeat(520000) }];
  const response = await call(harness, `/api/canvases/${created.canvas.id}`, {
    method: 'PUT',
    token: ALICE_TOKEN,
    body: { elements: big },
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'Canvas trop volumineux.' });
  assert.equal(harness.db.canvases[0].elements_json, '[]');
});

test('unreadable and oversized JSON bodies are 400 Requête illisible (1 MiB cap)', async () => {
  const harness = await createHarness();
  const created = await createCanvas(harness, ALICE_TOKEN);

  const unreadable = await call(harness, '/api/canvases', {
    method: 'POST',
    token: ALICE_TOKEN,
    rawBody: '{not json',
  });
  assert.equal(unreadable.status, 400);
  assert.deepEqual(await unreadable.json(), { error: 'Requête illisible.' });

  const huge = [{ id: 'el-1', type: 'note', x: 0, y: 0, blob: 'x'.repeat(1024 * 1024) }];
  const oversized = await call(harness, `/api/canvases/${created.canvas.id}`, {
    method: 'PUT',
    token: ALICE_TOKEN,
    body: { elements: huge },
  });
  assert.equal(oversized.status, 400);
  assert.deepEqual(await oversized.json(), { error: 'Requête illisible.' });
  assert.equal(harness.db.canvases[0].elements_json, '[]');
});

test('mutation limiter: absent or throwing fails closed 503, denied is 429 with canvas: key', async () => {
  const noLimiter = await createHarness({ envOverrides: { CANVASES_LIMITER: undefined } });
  const refused = await call(noLimiter, '/api/canvases', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { title: 'x' },
  });
  assert.equal(refused.status, 503);
  assert.deepEqual(await refused.json(), { error: 'Notes indisponibles.' });
  assert.equal(noLimiter.db.canvases.length, 0);

  const throwing = await createHarness({
    rateLimiter: {
      limit: async () => {
        throw new Error('limiter down');
      },
    },
  });
  const failed = await call(throwing, '/api/canvases', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { title: 'x' },
  });
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: 'Notes indisponibles.' });
  assert.equal(throwing.db.canvases.length, 0);

  const denied = await createHarness({ rateLimiter: new FakeRateLimiter(0) });
  const blocked = await call(denied, '/api/canvases', {
    method: 'PUT',
    token: ALICE_TOKEN,
    body: { elements: [] },
    // PUT on the collection is a 405 before the guard; use POST for the 429.
  });
  assert.equal(blocked.status, 405);
  const blockedPost = await call(denied, '/api/canvases', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { title: 'x' },
  });
  assert.equal(blockedPost.status, 429);
  assert.equal(blockedPost.headers.get('retry-after'), '60');
  assert.deepEqual(await blockedPost.json(), {
    error: 'Trop de tentatives. Réessaie dans une minute.',
  });
  assert.equal(denied.db.canvases.length, 0);
  assert.ok(denied.limiter.keys.every((key) => key.startsWith('canvas:')));
});

test('list limiter: enforced when present (canvas-list: key), optional when absent', async () => {
  const denying = await createHarness({ rateLimiter: { limit: async () => ({ success: false }) } });
  const blocked = await call(denying, '/api/canvases', { token: ALICE_TOKEN });
  assert.equal(blocked.status, 429);
  assert.deepEqual(await blocked.json(), {
    error: 'Trop de tentatives. Réessaie dans une minute.',
  });

  const noLimiter = await createHarness({ envOverrides: { CANVASES_LIMITER: undefined } });
  const list = await call(noLimiter, '/api/canvases', { token: ALICE_TOKEN });
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), { ok: true, enabled: true, canvases: [] });
});

test('CSRF guard: text/plain is 415, cross-site origin 403 on POST/PUT/DELETE, body-less DELETE allowed', async () => {
  const harness = await createHarness();

  const plain = await call(harness, '/api/canvases', {
    method: 'POST',
    token: ALICE_TOKEN,
    contentType: 'text/plain',
    body: { title: 'x' },
  });
  assert.equal(plain.status, 415);
  assert.deepEqual(await plain.json(), { error: 'Content-Type JSON requis.' });
  assert.equal(harness.limiter.keys.length, 0);
  assert.equal(harness.db.canvases.length, 0);

  const crossSite = await call(harness, '/api/canvases', {
    method: 'POST',
    token: ALICE_TOKEN,
    origin: 'https://evil.example',
    body: { title: 'x' },
  });
  assert.equal(crossSite.status, 403);
  assert.deepEqual(await crossSite.json(), { error: 'Origine non autorisée.' });

  const created = await createCanvas(harness, ALICE_TOKEN);
  const path = `/api/canvases/${created.canvas.id}`;

  const crossPut = await call(harness, path, {
    method: 'PUT',
    token: ALICE_TOKEN,
    origin: 'https://evil.example',
    body: { elements: [] },
  });
  assert.equal(crossPut.status, 403);

  const plainPut = await call(harness, path, {
    method: 'PUT',
    token: ALICE_TOKEN,
    contentType: 'text/plain',
    body: { elements: [] },
  });
  assert.equal(plainPut.status, 415);

  const crossDelete = await call(harness, path, {
    method: 'DELETE',
    token: ALICE_TOKEN,
    origin: 'https://evil.example',
  });
  assert.equal(crossDelete.status, 403);
  assert.equal(harness.db.canvases.length, 1);

  // A present-but-non-JSON Content-Type on DELETE is still rejected.
  const plainDelete = await call(harness, path, {
    method: 'DELETE',
    token: ALICE_TOKEN,
    contentType: 'text/plain',
    body: {},
  });
  assert.equal(plainDelete.status, 415);
  assert.equal(harness.db.canvases.length, 1);

  // The reader's DELETE carries no body/Content-Type: it must pass.
  const removed = await call(harness, path, { method: 'DELETE', token: ALICE_TOKEN });
  assert.equal(removed.status, 200);
  assert.equal(harness.db.canvases.length, 0);
});

test('malformed ids are 404 Canvas introuvable; wrong methods are 405', async () => {
  const harness = await createHarness();
  for (const path of ['/api/canvases/_bad', '/api/canvases/a/b', '/api/canvases/']) {
    const response = await call(harness, path, { token: ALICE_TOKEN });
    assert.equal(response.status, 404, path);
    assert.deepEqual(await response.json(), { error: 'Canvas introuvable.' });
  }

  const wrongMethod = await call(harness, '/api/canvases/row-1', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: {},
  });
  assert.equal(wrongMethod.status, 405);
});

test('index integration: flag on + d1_ served by Worker; flag off falls back to 404 route', async () => {
  const harness = await createHarness();
  const servedEnv = {
    USER_DB: harness.db,
    USER_DB_AUTH_ENABLED: '1',
    CANVASES_LIMITER: harness.limiter,
    ASSETS: { fetch: async () => new Response('assets') },
  };
  const served = await worker.fetch(
    new Request('https://example.test/api/canvases', {
      headers: { Cookie: `enise_session=${ALICE_TOKEN}` },
    }),
    servedEnv,
    { waitUntil() {} },
  );
  assert.equal(served.status, 200);
  assert.deepEqual(await served.json(), { ok: true, enabled: true, canvases: [] });

  // Flag off: the handler returns null and there is no Go fallback.
  const offEnv = {
    USER_DB: harness.db,
    USER_DB_AUTH_ENABLED: '0',
    ASSETS: { fetch: async () => new Response('assets') },
  };
  const off = await worker.fetch(
    new Request('https://example.test/api/canvases', {
      headers: { Cookie: `enise_session=${ALICE_TOKEN}` },
    }),
    offEnv,
    { waitUntil() {} },
  );
  assert.equal(off.status, 404);
  assert.deepEqual(await off.json(), { error: 'Route API introuvable.' });

  // Non-D1 cookie with the flag on takes the same null fallback.
  const legacy = await worker.fetch(
    new Request('https://example.test/api/canvases', {
      headers: { Cookie: 'enise_session=appwrite-session-token' },
    }),
    servedEnv,
    { waitUntil() {} },
  );
  assert.equal(legacy.status, 404);
  assert.deepEqual(await legacy.json(), { error: 'Route API introuvable.' });
});

test('create accepts background/section, defaults and validates them', async () => {
  const harness = await createHarness();

  const custom = await createCanvas(harness, ALICE_TOKEN, {
    title: 'Cours',
    background: 'grid',
    section: '  UE Maths  ',
  });
  assert.equal(custom.canvas.background, 'grid');
  assert.equal(custom.canvas.section, 'UE Maths', 'section is trimmed');
  assert.equal(harness.db.canvases[0].background, 'grid');
  assert.equal(harness.db.canvases[0].section, 'UE Maths');

  for (const background of ['blank', 'dots', 'grid', 'lines']) {
    const created = await createCanvas(harness, ALICE_TOKEN, { background });
    assert.equal(created.canvas.background, background);
  }

  const emptySection = await createCanvas(harness, ALICE_TOKEN, { section: '   ' });
  assert.equal(emptySection.canvas.section, 'Notes', 'blank section falls back to Notes');

  const longSection = await createCanvas(harness, ALICE_TOKEN, { section: 'é'.repeat(200) });
  assert.equal([...longSection.canvas.section].length, 160, 'section clipped to 160 runes');

  const invalidBackgrounds = ['paper', '', 42, null, ['dots']];
  for (const background of invalidBackgrounds) {
    const response = await call(harness, '/api/canvases', {
      method: 'POST',
      token: ALICE_TOKEN,
      body: { title: 'x', background },
    });
    assert.equal(response.status, 400, JSON.stringify(background));
    assert.deepEqual(await response.json(), { error: 'Fond de page invalide.' });
  }

  for (const section of [42, null, ['Notes'], { name: 'Notes' }]) {
    const response = await call(harness, '/api/canvases', {
      method: 'POST',
      token: ALICE_TOKEN,
      body: { title: 'x', section },
    });
    assert.equal(response.status, 400, JSON.stringify(section));
    assert.deepEqual(await response.json(), { error: 'Section invalide.' });
  }
});

test('list summaries and full documents include background and section', async () => {
  const harness = await createHarness();
  const created = await createCanvas(harness, ALICE_TOKEN, { background: 'lines', section: 'Physique' });
  const list = await call(harness, '/api/canvases', { token: ALICE_TOKEN });
  const [summary] = (await list.json()).canvases;
  assert.equal(summary.background, 'lines');
  assert.equal(summary.section, 'Physique');
  assert.equal('elements' in summary, false);

  const fetched = await call(harness, `/api/canvases/${created.canvas.id}`, { token: ALICE_TOKEN });
  const payload = await fetched.json();
  assert.equal(payload.canvas.background, 'lines');
  assert.equal(payload.canvas.section, 'Physique');
});

test('PUT updates provided background/section only, elements stay required', async () => {
  const harness = await createHarness();
  const created = await createCanvas(harness, ALICE_TOKEN, { background: 'dots', section: 'Notes' });
  const path = `/api/canvases/${created.canvas.id}`;

  const put = await call(harness, path, {
    method: 'PUT',
    token: ALICE_TOKEN,
    body: { elements: validElements(), background: 'blank', section: '  Révisions ' },
  });
  assert.equal(put.status, 200, await put.clone().text());
  let payload = await put.json();
  assert.equal(payload.canvas.background, 'blank');
  assert.equal(payload.canvas.section, 'Révisions');
  assert.equal(payload.canvas.title, 'Plan de révision', 'title preserved when omitted');

  // Omitting both fields preserves them while elements are replaced.
  const putAgain = await call(harness, path, {
    method: 'PUT',
    token: ALICE_TOKEN,
    body: { elements: [] },
  });
  payload = await putAgain.json();
  assert.equal(payload.canvas.background, 'blank');
  assert.equal(payload.canvas.section, 'Révisions');

  // Empty section normalizes to Notes, like on create.
  const putEmpty = await call(harness, path, {
    method: 'PUT',
    token: ALICE_TOKEN,
    body: { elements: [], section: '  ' },
  });
  assert.equal((await putEmpty.json()).canvas.section, 'Notes');

  const before = { ...harness.db.canvases[0] };
  const invalidPuts = [
    [{ elements: [], background: 'paper' }, 'Fond de page invalide.'],
    [{ elements: [], background: 42 }, 'Fond de page invalide.'],
    [{ elements: [], background: null }, 'Fond de page invalide.'],
    [{ elements: [], section: 42 }, 'Section invalide.'],
    [{ elements: [], section: null }, 'Section invalide.'],
    // Elements remain required even with otherwise valid fields.
    [{ background: 'grid' }, 'Canvas invalide.'],
    [{ section: 'Maths' }, 'Canvas invalide.'],
    [{}, 'Canvas invalide.'],
  ];
  for (const [body, message] of invalidPuts) {
    const response = await call(harness, path, { method: 'PUT', token: ALICE_TOKEN, body });
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.deepEqual(await response.json(), { error: message });
  }
  assert.deepEqual(harness.db.canvases[0], before, 'rejected PUTs write nothing');
});

test('PUT validates table/link elements, inkStyle and tags', async () => {
  const harness = await createHarness();
  const created = await createCanvas(harness, ALICE_TOKEN);
  const path = `/api/canvases/${created.canvas.id}`;
  const base = { x: 0, y: 0, w: 200, h: 80 };

  const valid = [
    { id: 't1', type: 'table', ...base, rows: [['a', 'b'], ['c', 'd']] },
    { id: 'l1', type: 'link', ...base, url: 'https://example.test', title: 'Docs' },
    { id: 'l2', type: 'link', ...base },
    { id: 'i1', type: 'ink', ...base, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }], inkStyle: 'highlighter' },
    { id: 's1', type: 'text', ...base, text: 'hi', tags: ['maths', 'physique'] },
  ];
  const ok = await call(harness, path, {
    method: 'PUT',
    token: ALICE_TOKEN,
    body: { elements: valid },
  });
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.deepEqual((await ok.json()).canvas.elements, valid);

  const invalidElements = [
    { id: 't', type: 'table', ...base },
    { id: 't', type: 'table', ...base, rows: [] },
    { id: 't', type: 'table', ...base, rows: Array.from({ length: 21 }, () => ['a']) },
    { id: 't', type: 'table', ...base, rows: [[]] },
    { id: 't', type: 'table', ...base, rows: [Array.from({ length: 11 }, () => 'a')] },
    { id: 't', type: 'table', ...base, rows: [[42]] },
    { id: 't', type: 'table', ...base, rows: [['x'.repeat(501)]] },
    { id: 'l', type: 'link', ...base, url: 42 },
    { id: 'l', type: 'link', ...base, url: `https://${'x'.repeat(2000)}` },
    { id: 'l', type: 'link', ...base, title: 'x'.repeat(201) },
    { id: 'l', type: 'link', ...base, title: 42 },
    { id: 'i', type: 'ink', ...base, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }], inkStyle: 'spray' },
    { id: 's', type: 'text', ...base, text: 'hi', tags: 'maths' },
    { id: 's', type: 'text', ...base, text: 'hi', tags: Array.from({ length: 11 }, (_, i) => `t${i}`) },
    { id: 's', type: 'text', ...base, text: 'hi', tags: [42] },
    { id: 's', type: 'text', ...base, text: 'hi', tags: ['x'.repeat(33)] },
  ];
  for (const element of invalidElements) {
    const response = await call(harness, path, {
      method: 'PUT',
      token: ALICE_TOKEN,
      body: { elements: [element] },
    });
    assert.equal(response.status, 400, JSON.stringify(element).slice(0, 120));
    assert.deepEqual(await response.json(), { error: 'Canvas invalide.' });
  }
  assert.deepEqual(JSON.parse(harness.db.canvases[0].elements_json), valid, 'rejected PUTs write nothing');
});
