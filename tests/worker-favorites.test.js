import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';
import {
  favoritePathKey,
  handleFavoritesRequest,
  normalizeFavoritePath,
} from '../worker/favorites.js';

const ALICE_TOKEN = 'alice-token-1';
const BOB_TOKEN = 'bob-token-0001';
const TOKEN_TO_USER = {
  [ALICE_TOKEN]: 'alice001',
  [BOB_TOKEN]: 'bob00001',
};

// Minimal in-memory D1 fake: prepare(sql).bind(...params).all()/first()/run()
// dispatching on SQL keywords, like the real binding's statement shape.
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
    const rows = this.db.selectRows(this.sql, this.params);
    return rows[0] ?? null;
  }

  async run() {
    return this.db.execute(this.sql, this.params);
  }
}

class FakeD1Database {
  constructor() {
    this.rows = [];
    this.counter = 0;
  }

  prepare(sql) {
    return new FakeD1Statement(this, sql);
  }

  selectRows(sql, params) {
    const normalized = sql.toUpperCase();
    if (!normalized.startsWith('SELECT')) throw new Error(`Unexpected SELECT: ${sql}`);
    if (normalized.includes('ORDER BY CREATED_AT')) {
      const [userId] = params;
      return this.rows
        .filter((row) => row.user_id === userId)
        .sort((a, b) => {
          if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        })
        .slice(0, 100)
        .map((row) => ({ ...row }));
    }
    if (normalized.includes('PATH_KEY')) {
      const [userId, pathKey] = params;
      const row = this.rows.find((entry) => entry.user_id === userId && entry.path_key === pathKey);
      return row ? [{ ...row }] : [];
    }
    throw new Error(`Unhandled SELECT: ${sql}`);
  }

  execute(sql, params) {
    const normalized = sql.toUpperCase();
    if (normalized.startsWith('INSERT INTO FAVORITES')) {
      const [id, userId, filePath, pathKey, kind, title, note] = params;
      if (this.rows.some((row) => row.user_id === userId && row.path_key === pathKey)) {
        throw new Error('UNIQUE constraint failed: favorites.user_id, favorites.path_key');
      }
      if (this.rows.some((row) => row.id === id)) {
        throw new Error('UNIQUE constraint failed: favorites.id');
      }
      this.counter += 1;
      const stamp = `2026-01-01T00:00:${String(this.counter).padStart(2, '0')}.000Z`;
      this.rows.push({
        id,
        user_id: userId,
        file_path: filePath,
        path_key: pathKey,
        kind,
        title,
        note,
        created_at: stamp,
        updated_at: stamp,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.startsWith('DELETE FROM FAVORITES')) {
      const before = this.rows.length;
      if (normalized.includes('PATH_KEY')) {
        const [userId, pathKey] = params;
        this.rows = this.rows.filter(
          (row) => !(row.user_id === userId && row.path_key === pathKey),
        );
      } else {
        const [id, userId] = params;
        this.rows = this.rows.filter((row) => !(row.id === id && row.user_id === userId));
      }
      return { success: true, meta: { changes: before - this.rows.length } };
    }

    if (normalized.startsWith('UPDATE FAVORITES')) {
      const [note, id, userId] = params;
      const row = this.rows.find((entry) => entry.id === id && entry.user_id === userId);
      if (!row) return { success: true, meta: { changes: 0 } };
      row.note = note;
      return { success: true, meta: { changes: 1 } };
    }

    throw new Error(`Unhandled statement: ${sql}`);
  }
}

// In-memory limiter with the Cloudflare binding shape: limit({key}).
class FakeRateLimiter {
  constructor(limitValue = 10) {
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

function appwriteFetch(calls) {
  return async (url, init) => {
    calls?.push({ url, init });
    const secret = init?.headers?.['X-Appwrite-Session'];
    const userId = TOKEN_TO_USER[secret];
    if (!userId) {
      return { ok: false, status: 401, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({ $id: userId }) };
  };
}

function createHarness({ fetchImpl, envOverrides = {}, rateLimiter, useDepsLimiter = false } = {}) {
  const db = new FakeD1Database();
  const calls = [];
  let sequence = 0;
  const limiter = rateLimiter ?? new FakeRateLimiter();
  const env = {
    USER_DB: db,
    USER_DB_FAVORITES_ENABLED: '1',
    APPWRITE_PROJECT_ID: 'project-123',
    APPWRITE_ENDPOINT: 'https://appwrite.test/v1',
    FAVORITES_MUTATION_LIMITER: limiter,
    ...envOverrides,
  };
  const deps = {
    fetchImpl: fetchImpl || appwriteFetch(calls),
    randomId: () => `row-${++sequence}`,
    ...(useDepsLimiter ? { rateLimiter: limiter } : {}),
  };
  return { db, env, deps, calls, limiter };
}

function makeRequest(
  pathname,
  { method = 'GET', token, cookie, body, rawBody, contentType, origin, ip } = {},
) {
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
  return handleFavoritesRequest(makeRequest(pathname, options), harness.env, harness.deps);
}

async function addFavorite(harness, token, body) {
  const response = await call(harness, '/api/favorites', { method: 'POST', token, body });
  assert.equal(response.status, 200);
  return response.json();
}

test('gate off or non-favorites path returns null', async () => {
  const harness = createHarness();
  assert.equal(
    await handleFavoritesRequest(makeRequest('/api/favorites', { token: ALICE_TOKEN }), {
      ...harness.env,
      USER_DB_FAVORITES_ENABLED: '0',
    }, harness.deps),
    null,
  );
  assert.equal(
    await handleFavoritesRequest(makeRequest('/api/favorites', { token: ALICE_TOKEN }), {
      USER_DB_FAVORITES_ENABLED: '1',
      APPWRITE_PROJECT_ID: 'project-123',
    }, harness.deps),
    null,
  );
  assert.equal(await call(harness, '/api/tree', { token: ALICE_TOKEN }), null);
});

test('missing or invalid cookie is 401 with list and mutation messages', async () => {
  const harness = createHarness();

  const listResponse = await call(harness, '/api/favorites', {});
  assert.equal(listResponse.status, 401);
  assert.deepEqual(await listResponse.json(), {
    error: 'Connecte-toi pour voir tes favoris.',
  });

  const shortToken = await call(harness, '/api/favorites', { token: 'x1' });
  assert.equal(shortToken.status, 401);

  const badCharset = await call(harness, '/api/favorites', { token: 'bad$token123' });
  assert.equal(badCharset.status, 401);

  const mutationResponse = await call(harness, '/api/favorites', {
    method: 'POST',
    body: { path: 'a/b.pdf' },
  });
  assert.equal(mutationResponse.status, 401);
  assert.deepEqual(await mutationResponse.json(), {
    error: 'Connecte-toi pour épingler un favori.',
  });
});

test('Appwrite 401 is 401 expired and clears the session cookie', async () => {
  const harness = createHarness();
  const response = await call(harness, '/api/favorites', { token: 'expired-token1' });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'Session expirée. Reconnecte-toi.' });
  const setCookie = response.headers.get('set-cookie') || '';
  assert.ok(setCookie.includes('enise_session=;'), setCookie);
  assert.ok(setCookie.includes('Path=/'), setCookie);
  assert.ok(setCookie.includes('Max-Age=0'), setCookie);
  assert.ok(setCookie.includes('HttpOnly'), setCookie);
  assert.ok(setCookie.includes('SameSite=Lax'), setCookie);
  assert.ok(setCookie.includes('Secure'), setCookie);
});

test('missing Appwrite project id is 503, other Appwrite failures stay generic', async () => {
  const notConfigured = createHarness({ envOverrides: { APPWRITE_PROJECT_ID: '' } });
  const notConfiguredResponse = await call(notConfigured, '/api/favorites', { token: ALICE_TOKEN });
  assert.equal(notConfiguredResponse.status, 503);
  assert.deepEqual(await notConfiguredResponse.json(), {
    error: 'Favoris du compte non configurés.',
  });

  const failing = createHarness({
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      json: async () => ({ message: 'internal secret detail' }),
    }),
  });
  const failingResponse = await call(failing, '/api/favorites', { token: ALICE_TOKEN });
  assert.equal(failingResponse.status, 503);
  assert.deepEqual(await failingResponse.json(), {
    error: 'Le service est momentanément indisponible.',
  });

  const unreachable = createHarness({
    fetchImpl: async () => {
      throw new Error('network down with internal detail');
    },
  });
  const unreachableResponse = await call(unreachable, '/api/favorites', { token: ALICE_TOKEN });
  assert.equal(unreachableResponse.status, 503);
  assert.deepEqual(await unreachableResponse.json(), {
    error: 'Le service est momentanément indisponible.',
  });
});

test('add and list round-trip, normalized and scoped per user', async () => {
  const harness = createHarness();
  const added = await addFavorite(harness, ALICE_TOKEN, {
    path: ' /docs//a\\b.pdf/ ',
    name: '',
    type: 'file',
    note: '  hello  ',
    userId: 'bob00001',
  });
  assert.deepEqual(added, {
    ok: true,
    item: {
      rowId: 'row-1',
      path: 'docs/a/b.pdf',
      name: 'docs/a/b.pdf',
      type: 'file',
      note: 'hello',
    },
  });

  // The Appwrite account lookup went to /account with project and session headers.
  assert.equal(harness.calls[0].url, 'https://appwrite.test/v1/account');
  assert.equal(harness.calls[0].init.headers['X-Appwrite-Project'], 'project-123');
  assert.equal(harness.calls[0].init.headers['X-Appwrite-Session'], ALICE_TOKEN);
  assert.equal(harness.db.rows[0].user_id, 'alice001');

  const aliceList = await call(harness, '/api/favorites', { token: ALICE_TOKEN });
  assert.equal(aliceList.status, 200);
  assert.deepEqual(await aliceList.json(), { ok: true, enabled: true, items: [added.item] });

  const bobList = await call(harness, '/api/favorites', { token: BOB_TOKEN });
  assert.deepEqual(await bobList.json(), { ok: true, enabled: true, items: [] });
});

test('duplicate add returns the existing row', async () => {
  const harness = createHarness();
  const first = await addFavorite(harness, ALICE_TOKEN, {
    path: 'docs/a/b.pdf',
    name: 'Original',
    type: 'directory',
    note: '',
  });
  const second = await addFavorite(harness, ALICE_TOKEN, {
    path: '/docs//a/b.pdf/',
    name: 'Other name',
    type: 'file',
    note: 'ignored',
  });
  assert.equal(second.item.rowId, first.item.rowId);
  assert.equal(second.item.type, 'directory');
  assert.equal(harness.db.rows.length, 1);
});

test('invalid path is 400 and unreadable JSON is 400', async () => {
  const harness = createHarness();
  const invalidPath = await call(harness, '/api/favorites', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { path: '../secret.pdf' },
  });
  assert.equal(invalidPath.status, 400);
  assert.deepEqual(await invalidPath.json(), { error: 'Chemin de favori invalide.' });

  const unreadable = await call(harness, '/api/favorites', {
    method: 'POST',
    token: ALICE_TOKEN,
    rawBody: '{not json',
  });
  assert.equal(unreadable.status, 400);
  assert.deepEqual(await unreadable.json(), { error: 'Requête illisible.' });
});

test('pathKey is the first 32 hex chars of SHA-256(normalized path)', async () => {
  // Known vector computed with node crypto sha256('a/b.pdf').
  const expected = 'e06332908d7e55f070620defd247c35a';
  assert.equal(await favoritePathKey('a/b.pdf'), expected);

  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('a/b.pdf'));
  const computed = [...new Uint8Array(digest).slice(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  assert.equal(computed, expected);

  const harness = createHarness();
  await addFavorite(harness, ALICE_TOKEN, { path: 'a/b.pdf', type: 'file' });
  assert.equal(harness.db.rows[0].path_key, expected);

  assert.equal(normalizeFavoritePath(' \\a\\\\b//c.pdf/ '), 'a/b/c.pdf');
  assert.equal(normalizeFavoritePath('../x.pdf'), '');
  assert.equal(normalizeFavoritePath('a/\u0001b.pdf'), '');
});

test('normalization parity: UTF-8 byte length, lone surrogates, Go trim set', async () => {
  assert.equal(normalizeFavoritePath('a'.repeat(1024)), 'a'.repeat(1024));
  assert.equal(normalizeFavoritePath('a'.repeat(1025)), '');
  // Each 'é' is 2 UTF-8 bytes: 513 * 2 = 1026 bytes > 1024.
  assert.equal(normalizeFavoritePath('é'.repeat(513)), '');
  assert.equal(normalizeFavoritePath('\ud800a'), '');
  // U+0085 is in Go TrimSpace but missed by JS trim().
  assert.equal(normalizeFavoritePath('\u0085abc\u0085'), 'abc');
  // Go TrimSpace keeps U+FEFF (not Unicode White_Space): pathKey parity.
  assert.equal(normalizeFavoritePath('\uFEFFabc.pdf'), '\uFEFFabc.pdf');
  assert.equal(normalizeFavoritePath('a..b'), '');
  // '.' segments are kept (Go parity): distinct from the collapsed form.
  assert.equal(normalizeFavoritePath('a/./b'), 'a/./b');
  assert.notEqual(normalizeFavoritePath('a/./b'), normalizeFavoritePath('a/b'));

  // clip() uses the same Go trim set for note/title.
  const harness = createHarness();
  const added = await addFavorite(harness, ALICE_TOKEN, {
    path: 'docs/trim.pdf',
    type: 'file',
    note: '\u0085hello\u0085',
  });
  assert.equal(added.item.note, 'hello');
});

test('remove works by path and by rowId, owner only', async () => {
  const harness = createHarness();
  const aliceItem = (
    await addFavorite(harness, ALICE_TOKEN, { path: 'docs/a.pdf', type: 'file' })
  ).item;
  await addFavorite(harness, BOB_TOKEN, { path: 'docs/a.pdf', type: 'file' });

  // Bob cannot delete Alice's row by id: success response, row untouched.
  const crossDelete = await call(harness, '/api/favorites/remove', {
    method: 'POST',
    token: BOB_TOKEN,
    body: { rowId: aliceItem.rowId },
  });
  assert.equal(crossDelete.status, 200);
  assert.deepEqual(await crossDelete.json(), { ok: true });
  assert.equal(harness.db.rows.length, 2);

  // Alice removes her own row by path; Bob's identical path survives.
  const byPath = await call(harness, '/api/favorites/remove', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { path: 'docs/a.pdf' },
  });
  assert.equal(byPath.status, 200);
  assert.equal(harness.db.rows.length, 1);
  assert.equal(harness.db.rows[0].user_id, 'bob00001');

  // Invalid rowId format is a 400.
  const invalid = await call(harness, '/api/favorites/remove', {
    method: 'POST',
    token: BOB_TOKEN,
    body: { rowId: '_bad-id' },
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: 'Requête illisible.' });

  // Bob removes his own row by rowId.
  const bobRowId = harness.db.rows[0].id;
  const byRowId = await call(harness, '/api/favorites/remove', {
    method: 'POST',
    token: BOB_TOKEN,
    body: { rowId: bobRowId },
  });
  assert.equal(byRowId.status, 200);
  assert.equal(harness.db.rows.length, 0);
});

test('note updates only the owner row, 404 for another user row', async () => {
  const harness = createHarness();
  const aliceItem = (
    await addFavorite(harness, ALICE_TOKEN, { path: 'docs/a.pdf', type: 'file' })
  ).item;

  const crossNote = await call(harness, '/api/favorites/note', {
    method: 'POST',
    token: BOB_TOKEN,
    body: { rowId: aliceItem.rowId, note: 'not mine' },
  });
  assert.equal(crossNote.status, 404);
  assert.deepEqual(await crossNote.json(), { error: 'Favori introuvable.' });

  const ownNote = await call(harness, '/api/favorites/note', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { rowId: aliceItem.rowId, note: '  my note  ' },
  });
  assert.equal(ownNote.status, 200);
  assert.deepEqual(await ownNote.json(), { ok: true });
  assert.equal(harness.db.rows[0].note, 'my note');

  const invalidRow = await call(harness, '/api/favorites/note', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { rowId: 'bad!', note: 'x' },
  });
  assert.equal(invalidRow.status, 400);
  assert.deepEqual(await invalidRow.json(), { error: 'Requête illisible.' });
});

test('import caps at 40 items and reports failed rows with a French reason', async () => {
  const harness = createHarness();
  const items = Array.from({ length: 45 }, (_, index) => ({
    path: `dir/file-${index}.pdf`,
    name: `File ${index}`,
    type: 'file',
    note: '',
  }));
  items[3] = { path: '../bad.pdf', name: 'Bad', type: 'file', note: '' };

  const response = await call(harness, '/api/favorites/import', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { items },
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.saved.length, 39);
  assert.deepEqual(payload.failed, [
    { path: '../bad.pdf', reason: 'Chemin de favori invalide.' },
  ]);
  assert.equal(harness.db.rows.length, 39);
  assert.ok(!harness.db.rows.some((row) => row.file_path === 'dir/file-43.pdf'));
});

test('mutation rate limiter: 11th mutation is 429 and Appwrite is not called', async () => {
  const harness = createHarness();
  for (let index = 1; index <= 10; index += 1) {
    await addFavorite(harness, ALICE_TOKEN, {
      path: `rate/file-${index}.pdf`,
      type: 'file',
    });
  }
  const callsBefore = harness.calls.length;
  const blocked = await call(harness, '/api/favorites', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { path: 'rate/file-11.pdf', type: 'file' },
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '60');
  assert.deepEqual(await blocked.json(), {
    error: 'Trop de tentatives. Réessaie dans une minute.',
  });
  assert.equal(harness.calls.length, callsBefore);
  assert.ok(harness.limiter.keys.every((key) => key.startsWith('fav-mut:')));
});

test('mutation without any limiter fails closed with 503 and no Appwrite call', async () => {
  const harness = createHarness({ envOverrides: { FAVORITES_MUTATION_LIMITER: undefined } });
  const response = await call(harness, '/api/favorites', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { path: 'a/b.pdf', type: 'file' },
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'Favoris du compte non configurés.' });
  assert.equal(harness.calls.length, 0);
});

test('injected deps limiter is enforced; list proceeds without a limiter', async () => {
  const alwaysDeny = { limit: async () => ({ success: false }) };
  const injected = createHarness({
    rateLimiter: alwaysDeny,
    useDepsLimiter: true,
    envOverrides: { FAVORITES_MUTATION_LIMITER: undefined },
  });
  const blockedMutation = await call(injected, '/api/favorites', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { path: 'a/b.pdf', type: 'file' },
  });
  assert.equal(blockedMutation.status, 429);
  assert.equal(injected.calls.length, 0);

  const blockedList = await call(injected, '/api/favorites', { token: ALICE_TOKEN });
  assert.equal(blockedList.status, 429);
  assert.equal(injected.calls.length, 0);

  const noLimiter = createHarness({ envOverrides: { FAVORITES_MUTATION_LIMITER: undefined } });
  const list = await call(noLimiter, '/api/favorites', { token: ALICE_TOKEN });
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), { ok: true, enabled: true, items: [] });
});

test('CSRF guard: content type and origin checked before auth', async () => {
  const harness = createHarness();

  const plain = await call(harness, '/api/favorites', {
    method: 'POST',
    token: ALICE_TOKEN,
    contentType: 'text/plain',
    body: { path: 'a/b.pdf', type: 'file' },
  });
  assert.equal(plain.status, 415);
  assert.deepEqual(await plain.json(), { error: 'Content-Type JSON requis.' });
  assert.equal(harness.calls.length, 0);

  const crossSite = await call(harness, '/api/favorites', {
    method: 'POST',
    token: ALICE_TOKEN,
    origin: 'https://evil.example',
    body: { path: 'a/b.pdf', type: 'file' },
  });
  assert.equal(crossSite.status, 403);
  assert.deepEqual(await crossSite.json(), { error: 'Origine non autorisée.' });
  assert.equal(harness.calls.length, 0);

  const nullOrigin = await call(harness, '/api/favorites', {
    method: 'POST',
    token: ALICE_TOKEN,
    origin: 'null',
    body: { path: 'a/b.pdf', type: 'file' },
  });
  assert.equal(nullOrigin.status, 403);
  assert.equal(harness.calls.length, 0);

  // Tauri origins pass the guard and reach the auth flow (200 here).
  const tauri = await call(harness, '/api/favorites', {
    method: 'POST',
    token: ALICE_TOKEN,
    origin: 'https://tauri.localhost',
    body: { path: 'a/tauri.pdf', type: 'file' },
  });
  assert.equal(tauri.status, 200);
  assert.equal(harness.calls.length, 1);

  // Same-origin passes too.
  const sameOrigin = await call(harness, '/api/favorites', {
    method: 'POST',
    token: ALICE_TOKEN,
    origin: 'https://example.test',
    body: { path: 'a/same.pdf', type: 'file' },
  });
  assert.equal(sameOrigin.status, 200);
  assert.equal(harness.calls.length, 2);
});

test('Appwrite hardening: endpoint, project, redirect, and body cap', async () => {
  const invalidEndpoints = [
    'http://appwrite.test/v1',
    'https://user:pass@appwrite.test/v1',
    'https://appwrite.test/v1?debug=1',
    'https://appwrite.test/v1#frag',
  ];
  for (const endpoint of invalidEndpoints) {
    const harness = createHarness({ envOverrides: { APPWRITE_ENDPOINT: endpoint } });
    const response = await call(harness, '/api/favorites', { token: ALICE_TOKEN });
    assert.equal(response.status, 503, endpoint);
    assert.deepEqual(await response.json(), {
      error: 'Le service est momentanément indisponible.',
    });
    assert.equal(harness.calls.length, 0, endpoint);
  }

  const badProject = createHarness({ envOverrides: { APPWRITE_PROJECT_ID: '_bad-project' } });
  const badProjectResponse = await call(badProject, '/api/favorites', { token: ALICE_TOKEN });
  assert.equal(badProjectResponse.status, 503);
  assert.deepEqual(await badProjectResponse.json(), {
    error: 'Favoris du compte non configurés.',
  });
  assert.equal(badProject.calls.length, 0);

  // Loopback http is allowed for tests; fetch uses manual redirect + timeout.
  const loopbackCalls = [];
  const loopback = createHarness({
    envOverrides: { APPWRITE_ENDPOINT: 'http://localhost:9999/v1' },
    fetchImpl: async (url, init) => {
      loopbackCalls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ $id: 'alice001' }) };
    },
  });
  const loopbackResponse = await call(loopback, '/api/favorites', { token: ALICE_TOKEN });
  assert.equal(loopbackResponse.status, 200);
  assert.equal(loopbackCalls[0].url, 'http://localhost:9999/v1/account');
  assert.equal(loopbackCalls[0].init.redirect, 'manual');
  assert.ok(loopbackCalls[0].init.signal instanceof AbortSignal);

  let redirectCalls = 0;
  const redirecting = createHarness({
    fetchImpl: async () => {
      redirectCalls += 1;
      return { ok: false, status: 302, json: async () => ({}) };
    },
  });
  const redirectResponse = await call(redirecting, '/api/favorites', { token: ALICE_TOKEN });
  assert.equal(redirectResponse.status, 503);
  assert.equal(redirectCalls, 1);

  const oversizedHeader = createHarness({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Length': String(2 * 1024 * 1024 + 1) }),
      json: async () => ({ $id: 'alice001' }),
    }),
  });
  const oversizedHeaderResponse = await call(oversizedHeader, '/api/favorites', {
    token: ALICE_TOKEN,
  });
  assert.equal(oversizedHeaderResponse.status, 503);

  const oversizedBody = createHarness({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () => new ArrayBuffer(2 * 1024 * 1024 + 1),
      json: async () => ({ $id: 'alice001' }),
    }),
  });
  const oversizedBodyResponse = await call(oversizedBody, '/api/favorites', {
    token: ALICE_TOKEN,
  });
  assert.equal(oversizedBodyResponse.status, 503);
});

test('non-FavoritesHttpError D1 failures never leak into the response', async () => {
  const harness = createHarness();
  harness.db.prepare = () => {
    throw { status: 500, message: 'secret-db' };
  };
  const response = await call(harness, '/api/favorites', { token: ALICE_TOKEN });
  assert.equal(response.status, 503);
  const text = await response.text();
  assert.ok(!text.includes('secret-db'), text);
  assert.deepEqual(JSON.parse(text), { error: 'Le service est momentanément indisponible.' });
});

test('duplicate enise_session cookies are rejected before any Appwrite call', async () => {
  const harness = createHarness();
  const cookie = `enise_session=${ALICE_TOKEN}; enise_session=${ALICE_TOKEN}`;
  const list = await call(harness, '/api/favorites', { cookie });
  assert.equal(list.status, 401);
  assert.deepEqual(await list.json(), { error: 'Connecte-toi pour voir tes favoris.' });
  assert.equal(harness.calls.length, 0);

  const mutation = await call(harness, '/api/favorites', {
    method: 'POST',
    cookie,
    body: { path: 'a/b.pdf', type: 'file' },
  });
  assert.equal(mutation.status, 401);
  assert.deepEqual(await mutation.json(), {
    error: 'Connecte-toi pour épingler un favori.',
  });
  assert.equal(harness.calls.length, 0);
});

test('favorites responses carry the hardened headers', async () => {
  const harness = createHarness();
  const response = await call(harness, '/api/favorites', { token: ALICE_TOKEN });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(
    response.headers.get('permissions-policy'),
    'camera=(), microphone=(), geolocation=(), payment=()',
  );
  assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(response.headers.get('vary'), 'Cookie, Origin');
});

test('index integration: Appwrite 401 clear-cookie survives CORS wrapping', async () => {
  const harness = createHarness();
  const env = {
    USER_DB: harness.db,
    USER_DB_FAVORITES_ENABLED: '1',
    APPWRITE_PROJECT_ID: 'project-123',
    APPWRITE_ENDPOINT: 'https://appwrite.test/v1',
    FAVORITES_MUTATION_LIMITER: harness.limiter,
    ASSETS: { fetch: async () => new Response('assets') },
  };
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ message: 'unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    const request = new Request('https://example.test/api/favorites/note', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://tauri.localhost',
        Cookie: 'enise_session=expired-token1',
      },
      body: JSON.stringify({ rowId: 'row-1', note: 'x' }),
    });
    const response = await worker.fetch(request, env, { waitUntil() {} });
    assert.equal(fetchCalls, 1);
    assert.equal(response.status, 401);
    const setCookie =
      typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie().join('; ')
        : response.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('enise_session='), setCookie);
    assert.ok(setCookie.includes('Max-Age=0'), setCookie);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('mutation limiter throwing fails closed; undefined result is 429', async () => {
  const throwing = createHarness({
    rateLimiter: {
      limit: async () => {
        throw new Error('limiter down');
      },
    },
  });
  const failed = await call(throwing, '/api/favorites', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { path: 'a/b.pdf', type: 'file' },
  });
  assert.equal(failed.status, 503);
  assert.equal(throwing.calls.length, 0);

  const undefinedResult = createHarness({
    rateLimiter: { limit: async () => undefined },
  });
  const blocked = await call(undefinedResult, '/api/favorites', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { path: 'a/b.pdf', type: 'file' },
  });
  assert.equal(blocked.status, 429);
  assert.equal(undefinedResult.calls.length, 0);
});

test('rate limit keys bucket IPv6 addresses by /64 network', async () => {
  const harness = createHarness();
  await call(harness, '/api/favorites', {
    method: 'POST',
    token: ALICE_TOKEN,
    ip: '2001:0db8:0001:0002:1111:2222:3333:4444',
    body: { path: 'a/b.pdf', type: 'file' },
  });
  await call(harness, '/api/favorites', {
    method: 'POST',
    token: ALICE_TOKEN,
    ip: '2001:db8:1:2::9999',
    body: { path: 'a/c.pdf', type: 'file' },
  });
  assert.deepEqual(harness.limiter.keys, ['fav-mut:2001:db8:1:2', 'fav-mut:2001:db8:1:2']);
});
