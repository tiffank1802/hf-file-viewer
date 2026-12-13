import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';
import { favoritePathKey } from '../worker/favorites.js';
import { handleRecommendationsRequest } from '../worker/recommendations.js';

const ALICE_TOKEN = 'alice-token-1';
const BOB_TOKEN = 'bob-token-0001';
const TOKEN_TO_USER = {
  [ALICE_TOKEN]: 'alice001',
  [BOB_TOKEN]: 'bob00001',
};

// Minimal in-memory D1 fake over an in-memory reco_events array:
// prepare(sql).bind(...params).all()/first()/run() dispatching on SQL
// keywords/shapes, like the real binding's statement shape.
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

function ageStamp(daysAgo, extraMs = 0) {
  return new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000 + extraMs).toISOString();
}

function withinWindow(sql, row) {
  const match = sql.match(/-'?(\d+) days/i) || sql.match(/-(\d+) DAYS/i);
  if (!match) return true;
  const cutoff = Date.now() - Number(match[1]) * 24 * 60 * 60 * 1000;
  const stamp = Date.parse(row.created_at);
  return Number.isFinite(stamp) ? stamp >= cutoff : String(row.created_at) >= new Date(cutoff).toISOString().slice(0, 10);
}

function minReadersFromSql(sql) {
  const match = String(sql).match(/HAVING\s+READERS\s*>=\s*(\d+)/i);
  return match ? Number(match[1]) : 0;
}

function groupPopularity(rows, minReaders = 0) {
  const grouped = new Map();
  for (const row of rows) {
    const key = `${row.path_key}\0${row.file_path}`;
    const current = grouped.get(key) || {
      path_key: row.path_key,
      file_path: row.file_path,
      readersSet: new Set(),
      cnt: 0,
      last_at: row.created_at,
    };
    current.readersSet.add(row.user_id);
    current.cnt += 1;
    if (row.created_at > current.last_at) current.last_at = row.created_at;
    grouped.set(key, current);
  }
  return [...grouped.values()]
    .map(({ readersSet, ...row }) => ({ ...row, readers: readersSet.size }))
    .filter((row) => row.readers >= minReaders)
    .sort((a, b) => {
      if (a.readers !== b.readers) return b.readers - a.readers;
      return a.last_at < b.last_at ? 1 : a.last_at > b.last_at ? -1 : 0;
    });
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

    if (normalized.includes("TYPE IN ('DOC_OPEN','DOC_PROGRESS','FAVORITE_ADDED')")) {
      const [userId] = params;
      const grouped = new Map();
      for (const row of this.rows) {
        if (row.user_id !== userId) continue;
        if (!['doc_open', 'doc_progress', 'favorite_added'].includes(row.type)) continue;
        const key = `${row.path_key}\0${row.file_path}`;
        const current = grouped.get(key) || {
          path_key: row.path_key,
          file_path: row.file_path,
          last_at: row.created_at,
        };
        if (row.created_at > current.last_at) current.last_at = row.created_at;
        grouped.set(key, current);
      }
      return [...grouped.values()]
        .sort((a, b) => (a.last_at < b.last_at ? 1 : a.last_at > b.last_at ? -1 : 0))
        .slice(0, 20);
    }

    if (normalized.includes('COUNT(*) AS CNT')) {
      const [userId] = params;
      const grouped = new Map();
      for (const row of this.rows.filter((entry) => entry.user_id === userId)) {
        const key = `${row.path_key}\0${row.file_path}`;
        const current = grouped.get(key) || {
          path_key: row.path_key,
          file_path: row.file_path,
          cnt: 0,
          last_at: row.created_at,
        };
        current.cnt += 1;
        if (row.created_at > current.last_at) current.last_at = row.created_at;
        grouped.set(key, current);
      }
      return [...grouped.values()]
        .sort((a, b) => b.cnt - a.cnt || (a.last_at < b.last_at ? 1 : -1))
        .slice(0, 1);
    }

    if (normalized.includes("PROMOTION <> ''")) {
      const [userId] = params;
      return this.rows
        .filter((row) => row.user_id === userId && row.promotion !== '' && row.filiere !== '')
        .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
        .slice(0, 1)
        .map((row) => ({ promotion: row.promotion, filiere: row.filiere }));
    }

    if (normalized.includes('FILE_PATH LIKE')) {
      const [callerUserId, prefix, , seedPathKey] = params;
      const rows = this.rows.filter(
        (row) =>
          row.type === 'doc_open' &&
          row.user_id !== callerUserId &&
          row.path_key !== seedPathKey &&
          (row.file_path === prefix || row.file_path.startsWith(`${prefix}/`)) &&
          withinWindow(sql, row),
      );
      return groupPopularity(rows, minReadersFromSql(sql)).slice(0, 60);
    }

    if (normalized.includes('PROMOTION=?')) {
      const [callerUserId, promotion, filiere] = params;
      const rows = this.rows.filter(
        (row) =>
          row.type === 'doc_open' &&
          row.user_id !== callerUserId &&
          row.promotion === promotion &&
          row.filiere === filiere &&
          withinWindow(sql, row),
      );
      return groupPopularity(rows, minReadersFromSql(sql)).slice(0, 60);
    }

    if (normalized.includes('COUNT(DISTINCT USER_ID)')) {
      const [callerUserId] = params;
      const rows = this.rows.filter(
        (row) => row.type === 'doc_open' && row.user_id !== callerUserId && withinWindow(sql, row),
      );
      return groupPopularity(rows, minReadersFromSql(sql)).slice(0, 60);
    }

    throw new Error(`Unhandled SELECT: ${sql}`);
  }

  execute(sql, params) {
    const normalized = sql.toUpperCase();
    if (normalized.startsWith('INSERT INTO RECO_EVENTS')) {
      const [
        id,
        userId,
        type,
        pathKey,
        filePath,
        kind,
        action,
        page,
        bucket,
        promotion,
        filiere,
        recoGroup,
        recoRank,
      ] = params;
      if (this.rows.some((row) => row.id === id)) {
        throw new Error('UNIQUE constraint failed: reco_events.id');
      }
      this.counter += 1;
      this.rows.push({
        id,
        user_id: userId,
        type,
        path_key: pathKey,
        file_path: filePath,
        kind,
        action,
        page,
        bucket,
        promotion,
        filiere,
        reco_group: recoGroup,
        reco_rank: recoRank,
        created_at: new Date(Date.now() + this.counter * 1000).toISOString(),
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.startsWith('DELETE FROM RECO_EVENTS') && normalized.includes('CREATED_AT <')) {
      const cutoff = Date.now() - 180 * 24 * 60 * 60 * 1000;
      const before = this.rows.length;
      this.rows = this.rows.filter((row) => Date.parse(row.created_at) >= cutoff);
      return { success: true, meta: { changes: before - this.rows.length } };
    }

    if (normalized.startsWith('DELETE FROM RECO_EVENTS')) {
      const [userId] = params;
      const before = this.rows.length;
      this.rows = this.rows.filter((row) => row.user_id !== userId);
      return { success: true, meta: { changes: before - this.rows.length } };
    }

    throw new Error(`Unhandled statement: ${sql}`);
  }
}

// In-memory limiter with the Cloudflare binding shape: limit({key}).
class FakeRateLimiter {
  constructor(limitValue = 60) {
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
    USER_DB_RECO_ENABLED: '1',
    APPWRITE_PROJECT_ID: 'project-123',
    APPWRITE_ENDPOINT: 'https://appwrite.test/v1',
    RECO_EVENT_LIMITER: limiter,
    ...envOverrides,
  };
  const deps = {
    fetchImpl: fetchImpl || appwriteFetch(calls),
    randomId: () => `evt-${++sequence}`,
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
  if (contentType !== undefined) headers['Content-Type'] = contentType;
  else if (payload !== undefined) headers['Content-Type'] = 'application/json';
  if (payload !== undefined) {
    return new Request(`https://example.test${pathname}`, { method, headers, body: payload });
  }
  return new Request(`https://example.test${pathname}`, { method, headers });
}

async function call(harness, pathname, options = {}) {
  return handleRecommendationsRequest(makeRequest(pathname, options), harness.env, harness.deps);
}

async function postEvent(harness, token, body) {
  const response = await call(harness, '/api/recommendations/events', {
    method: 'POST',
    token,
    body,
  });
  assert.equal(response.status, 200);
  return response.json();
}

async function seedEvent(db, options) {
  const {
    userId = 'alice001',
    type = 'doc_open',
    path,
    daysAgo = 0,
    promotion = '',
    filiere = '',
    kind = 'pdf',
    action = '',
    page = 0,
    bucket = '',
    recoGroup = '',
    recoRank = 0,
  } = options;
  const row = {
    id: `seed-${db.rows.length + 1}`,
    user_id: userId,
    type,
    path_key: await favoritePathKey(path),
    file_path: path,
    kind,
    action,
    page,
    bucket,
    promotion,
    filiere,
    reco_group: recoGroup,
    reco_rank: recoRank,
    created_at: ageStamp(daysAgo, db.rows.length * 1000),
  };
  db.rows.push(row);
  return row;
}

/** Seed `count` additional distinct readers (cross-user groups require ≥5 others). */
async function seedOtherReaders(db, path, count, options = {}) {
  for (let index = 1; index <= count; index += 1) {
    await seedEvent(db, { userId: `reader-${index}`, path, ...options });
  }
}

test('gate off or non-recommendations path returns null', async () => {
  const harness = createHarness();
  assert.equal(
    await handleRecommendationsRequest(
      makeRequest('/api/recommendations', { token: ALICE_TOKEN }),
      { ...harness.env, USER_DB_RECO_ENABLED: '0' },
      harness.deps,
    ),
    null,
  );
  assert.equal(
    await handleRecommendationsRequest(
      makeRequest('/api/recommendations', { token: ALICE_TOKEN }),
      { USER_DB_RECO_ENABLED: '1', APPWRITE_PROJECT_ID: 'project-123' },
      harness.deps,
    ),
    null,
  );
  assert.equal(await call(harness, '/api/tree', { token: ALICE_TOKEN }), null);
});

test('unknown subpath is 404 when enabled; wrong method on known routes is 405', async () => {
  const harness = createHarness();

  const unknownGet = await call(harness, '/api/recommendations/nope', { token: ALICE_TOKEN });
  assert.equal(unknownGet.status, 404);
  assert.deepEqual(await unknownGet.json(), { error: 'Route API introuvable.' });

  const unknownPost = await call(harness, '/api/recommendations/nope', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { type: 'doc_open', filePath: 'a/b.pdf' },
  });
  assert.equal(unknownPost.status, 404);

  const wrongListMethod = await call(harness, '/api/recommendations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: {},
  });
  assert.equal(wrongListMethod.status, 405);

  const wrongEventMethod = await call(harness, '/api/recommendations/events', {
    token: ALICE_TOKEN,
  });
  assert.equal(wrongEventMethod.status, 405);
  assert.equal(harness.calls.length, 0);
});

test('missing cookie is 401 with list and mutation messages', async () => {
  const harness = createHarness();

  const listResponse = await call(harness, '/api/recommendations', {});
  assert.equal(listResponse.status, 401);
  assert.deepEqual(await listResponse.json(), {
    error: 'Connecte-toi pour voir tes recommandations.',
  });

  const mutationResponse = await call(harness, '/api/recommendations/events', {
    method: 'POST',
    body: { type: 'doc_open', filePath: 'a/b.pdf' },
  });
  assert.equal(mutationResponse.status, 401);
  assert.deepEqual(await mutationResponse.json(), {
    error: 'Connecte-toi pour enregistrer ta progression.',
  });
  assert.equal(harness.calls.length, 0);
});

test('invalid type or path is 400; path_key is server-computed and insert is user-scoped', async () => {
  const harness = createHarness();

  const invalidType = await call(harness, '/api/recommendations/events', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { type: 'bogus_event', filePath: 'a/b.pdf' },
  });
  assert.equal(invalidType.status, 400);
  assert.deepEqual(await invalidType.json(), { error: 'Événement invalide.' });

  const invalidPath = await call(harness, '/api/recommendations/events', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { type: 'doc_open', filePath: '../secret.pdf' },
  });
  assert.equal(invalidPath.status, 400);
  assert.deepEqual(await invalidPath.json(), { error: 'Événement invalide.' });
  assert.equal(harness.db.rows.length, 0);

  // Client-supplied pathKey and userId are never trusted; free text is ignored.
  const created = await postEvent(harness, ALICE_TOKEN, {
    type: 'doc_open',
    filePath: ' /docs//a\\b.pdf/ ',
    pathKey: 'deadbeefdeadbeefdeadbeefdeadbeef',
    path_key: 'deadbeef',
    userId: 'bob00001',
    note: 'free text that must not be stored',
  });
  assert.deepEqual(created, { ok: true });
  assert.equal(harness.db.rows.length, 1);
  const row = harness.db.rows[0];
  assert.equal(row.id, 'evt-1');
  assert.equal(row.user_id, 'alice001');
  assert.equal(row.file_path, 'docs/a/b.pdf');
  assert.equal(row.path_key, await favoritePathKey('docs/a/b.pdf'));
  assert.notEqual(row.path_key, 'deadbeefdeadbeefdeadbeefdeadbeef');
  assert.ok(!JSON.stringify(row).includes('free text'));

  await postEvent(harness, BOB_TOKEN, { type: 'doc_open', filePath: 'docs/a/b.pdf' });
  assert.equal(harness.db.rows[1].user_id, 'bob00001');
  assert.equal(harness.db.rows[1].path_key, row.path_key);
});

test('event fields are sanitized: codes, enums, page and rank clamps', async () => {
  const harness = createHarness();

  const invalidPage = await call(harness, '/api/recommendations/events', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { type: 'doc_progress', filePath: 'a/b.pdf', page: 1.5 },
  });
  assert.equal(invalidPage.status, 400);
  assert.deepEqual(await invalidPage.json(), { error: 'Événement invalide.' });
  assert.equal(harness.db.rows.length, 0);

  await postEvent(harness, ALICE_TOKEN, {
    type: 'doc_progress',
    filePath: 'a/b.pdf',
    kind: 'bad kind!',
    action: 'open:pdf',
    bucket: '30-120s',
    page: 999999,
    promotion: '9A',
    filiere: 'GM',
    recoGroup: 'bogus',
    recoRank: 999,
    unknownField: 'ignored',
  });
  const row = harness.db.rows[0];
  assert.equal(row.kind, '');
  assert.equal(row.action, 'open:pdf');
  assert.equal(row.bucket, '30-120s');
  assert.equal(row.page, 100000);
  assert.equal(row.promotion, '');
  assert.equal(row.filiere, 'GM');
  assert.equal(row.reco_group, '');
  assert.equal(row.reco_rank, 100);
});

test('GET groups: continue, same-module, cohort and explore with exclusion and dedupe', async () => {
  const harness = createHarness();
  const seedPath = 'GM/3A GM/S5/Transmission de puissance/cours-transmission.pdf';
  const sameA = 'GM/3A GM/S5/Transmission de puissance/exos-transmission.pdf';
  const sameB = 'GM/3A GM/S5/Transmission de puissance/annales-transmission.pdf';
  const continueE = 'GM/3A GM/S5/Thermique/cours-thermique.pdf';
  const cohortPath = 'GM/3A GM/S6/Mecanique des fluides/cours-fluides.pdf';
  const explorePath = 'GC/3A GC/S5/Beton/cours-beton.pdf';

  // Alice: most recent seed doc, plus an older continue-progress doc (same
  // module prefix, but already in continue, so excluded downstream).
  await seedEvent(harness.db, {
    path: seedPath,
    daysAgo: 0,
    promotion: '3A',
    filiere: 'GM',
  });
  await seedEvent(harness.db, {
    userId: 'alice001',
    type: 'doc_progress',
    path: continueE,
    daysAgo: 5,
    promotion: '3A',
    filiere: 'GM',
  });
  // Bob / Carol open the same-module siblings, the cohort hit, the explore hit.
  await seedEvent(harness.db, { userId: 'bob00001', path: sameA, daysAgo: 1, promotion: '3A', filiere: 'GM' });
  await seedEvent(harness.db, { userId: 'bob00001', path: sameB, daysAgo: 3, promotion: '3A', filiere: 'GM' });
  await seedEvent(harness.db, { userId: 'bob00001', path: continueE, daysAgo: 1, promotion: '3A', filiere: 'GM' });
  await seedEvent(harness.db, { userId: 'bob00001', path: cohortPath, daysAgo: 2, promotion: '3A', filiere: 'GM' });
  await seedEvent(harness.db, { userId: 'carol001', path: cohortPath, daysAgo: 2, promotion: '3A', filiere: 'GM' });
  await seedEvent(harness.db, { userId: 'bob00001', path: explorePath, daysAgo: 1, promotion: '3A', filiere: 'GC' });
  await seedEvent(harness.db, { userId: 'carol001', path: explorePath, daysAgo: 2, promotion: '3A', filiere: 'GC' });
  // Cross-user groups require ≥5 distinct readers excluding Alice.
  await seedOtherReaders(harness.db, sameA, 4, { daysAgo: 1, promotion: '3A', filiere: 'GM' });
  await seedOtherReaders(harness.db, sameB, 4, { daysAgo: 2, promotion: '3A', filiere: 'GM' });
  await seedOtherReaders(harness.db, cohortPath, 3, { daysAgo: 2, promotion: '3A', filiere: 'GM' });
  await seedOtherReaders(harness.db, explorePath, 3, { daysAgo: 1, promotion: '3A', filiere: 'GC' });

  const response = await call(harness, '/api/recommendations', { token: ALICE_TOKEN });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.enabled, true);
  // Aggregate payloads never leak user ids.
  const text = JSON.stringify(payload);
  assert.ok(!text.includes('alice001'));
  assert.ok(!text.includes('bob00001'));
  assert.ok(!text.includes('carol001'));

  assert.deepEqual(
    payload.groups.map((group) => group.id),
    ['continue', 'same-module', 'cohort', 'explore'],
  );
  assert.deepEqual(
    payload.groups.map((group) => group.title),
    ['Reprendre', 'Même module', 'Votre cohorte', 'À explorer'],
  );
  const byId = Object.fromEntries(payload.groups.map((group) => [group.id, group]));

  assert.deepEqual(byId.continue.items.map((item) => item.path), [seedPath, continueE]);
  assert.deepEqual(byId.continue.items[0], {
    path: seedPath,
    pathKey: await favoritePathKey(seedPath),
    title: 'cours-transmission.pdf',
    reason: 'Reprendre où vous étiez',
    group: 'continue',
    rank: 0,
  });
  assert.equal(byId.continue.items[1].rank, 1);

  assert.deepEqual(byId['same-module'].items.map((item) => item.path), [sameA, sameB]);
  assert.equal(
    byId['same-module'].items[0].reason,
    'Même module que cours-transmission.pdf',
  );

  assert.deepEqual(byId.cohort.items.map((item) => item.path), [cohortPath]);
  assert.equal(byId.cohort.items[0].reason, 'Populaire en 3A GM (30 derniers jours)');

  assert.deepEqual(byId.explore.items.map((item) => item.path), [explorePath]);
  assert.equal(byId.explore.items[0].reason, "Découvert par d'autres étudiants");

  // No path_key appears twice across groups.
  const allKeys = payload.groups.flatMap((group) => group.items.map((item) => item.pathKey));
  assert.equal(new Set(allKeys).size, allKeys.length);
});

test('GET groups: cohort group is omitted when the user has no cohort events', async () => {
  const harness = createHarness();
  const ownPath = 'GM/4A GM/S5/Methodes/cours-methodes.pdf';
  const popularPath = 'GC/3A GC/S5/Beton/cours-beton.pdf';

  await seedEvent(harness.db, { path: ownPath, daysAgo: 0, promotion: '', filiere: '' });
  await seedEvent(harness.db, {
    userId: 'bob00001',
    path: popularPath,
    daysAgo: 1,
    promotion: '3A',
    filiere: 'GC',
  });
  await seedEvent(harness.db, {
    userId: 'carol001',
    path: popularPath,
    daysAgo: 1,
    promotion: '3A',
    filiere: 'GC',
  });
  await seedOtherReaders(harness.db, popularPath, 3, { daysAgo: 1, promotion: '3A', filiere: 'GC' });

  const response = await call(harness, '/api/recommendations', { token: ALICE_TOKEN });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.deepEqual(
    payload.groups.map((group) => group.id),
    ['continue', 'explore'],
  );
  assert.equal(payload.groups[1].items[0].path, popularPath);
});

test('GET seed falls back to the most frequent own path when continue is empty', async () => {
  const harness = createHarness();
  const frequentPath = 'GM/3A GM/S5/Module/frequent.pdf';
  const siblingPath = 'GM/3A GM/S5/Module/frere.pdf';

  for (const daysAgo of [3, 2, 1]) {
    await seedEvent(harness.db, {
      type: 'search_clicked',
      path: frequentPath,
      daysAgo,
      promotion: '3A',
      filiere: 'GM',
    });
  }
  await seedEvent(harness.db, {
    userId: 'bob00001',
    path: siblingPath,
    daysAgo: 1,
    promotion: '3A',
    filiere: 'GM',
  });
  await seedOtherReaders(harness.db, siblingPath, 4, { daysAgo: 1, promotion: '3A', filiere: 'GM' });

  const response = await call(harness, '/api/recommendations', { token: ALICE_TOKEN });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.deepEqual(
    payload.groups.map((group) => group.id),
    ['same-module'],
  );
  assert.deepEqual(payload.groups[0].items.map((item) => item.path), [siblingPath]);
  assert.equal(payload.groups[0].items[0].reason, 'Même module que frequent.pdf');
});

test('DELETE purges only the authenticated user events', async () => {
  const harness = createHarness();
  await seedEvent(harness.db, { path: 'a/one.pdf', daysAgo: 1 });
  await seedEvent(harness.db, { type: 'doc_progress', path: 'a/two.pdf', daysAgo: 0 });
  await seedEvent(harness.db, { userId: 'bob00001', path: 'a/one.pdf', daysAgo: 1 });

  const response = await call(harness, '/api/recommendations/events', {
    method: 'DELETE',
    token: ALICE_TOKEN,
    contentType: 'application/json',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, deleted: 2 });
  assert.equal(harness.db.rows.length, 1);
  assert.equal(harness.db.rows[0].user_id, 'bob00001');
  assert.ok(harness.limiter.keys.every((key) => key.startsWith('reco-mut:')));
});

test('mutation without any limiter fails closed with 503 and no Appwrite call', async () => {
  const harness = createHarness({ envOverrides: { RECO_EVENT_LIMITER: undefined } });

  const post = await call(harness, '/api/recommendations/events', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { type: 'doc_open', filePath: 'a/b.pdf' },
  });
  assert.equal(post.status, 503);
  assert.deepEqual(await post.json(), { error: 'Recommandations non configurées.' });

  const del = await call(harness, '/api/recommendations/events', {
    method: 'DELETE',
    token: ALICE_TOKEN,
    contentType: 'application/json',
  });
  assert.equal(del.status, 503);
  assert.deepEqual(await del.json(), { error: 'Recommandations non configurées.' });

  assert.equal(harness.calls.length, 0);
  assert.equal(harness.db.rows.length, 0);
});

test('denying limiter gives 429 on mutations and list, before any Appwrite call', async () => {
  const keys = [];
  const harness = createHarness({
    rateLimiter: {
      limit: async ({ key }) => {
        keys.push(key);
        return { success: false };
      },
    },
    useDepsLimiter: true,
    envOverrides: { RECO_EVENT_LIMITER: undefined },
  });

  const mutation = await call(harness, '/api/recommendations/events', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { type: 'doc_open', filePath: 'a/b.pdf' },
  });
  assert.equal(mutation.status, 429);
  assert.equal(mutation.headers.get('retry-after'), '60');
  assert.deepEqual(await mutation.json(), {
    error: 'Trop de tentatives. Réessaie dans une minute.',
  });

  const list = await call(harness, '/api/recommendations', { token: ALICE_TOKEN });
  assert.equal(list.status, 429);

  assert.equal(harness.calls.length, 0);
  assert.deepEqual(keys, ['reco-mut:unknown', 'reco-list:unknown']);
});

test('CSRF guard: text/plain and bad origin are rejected before auth on POST and DELETE', async () => {
  const harness = createHarness();

  const plain = await call(harness, '/api/recommendations/events', {
    method: 'POST',
    token: ALICE_TOKEN,
    contentType: 'text/plain',
    body: { type: 'doc_open', filePath: 'a/b.pdf' },
  });
  assert.equal(plain.status, 415);
  assert.deepEqual(await plain.json(), { error: 'Content-Type JSON requis.' });

  const plainDelete = await call(harness, '/api/recommendations/events', {
    method: 'DELETE',
    token: ALICE_TOKEN,
    contentType: 'text/plain',
  });
  assert.equal(plainDelete.status, 415);

  const crossSite = await call(harness, '/api/recommendations/events', {
    method: 'POST',
    token: ALICE_TOKEN,
    origin: 'https://evil.example',
    body: { type: 'doc_open', filePath: 'a/b.pdf' },
  });
  assert.equal(crossSite.status, 403);
  assert.deepEqual(await crossSite.json(), { error: 'Origine non autorisée.' });

  assert.equal(harness.calls.length, 0);
  assert.equal(harness.db.rows.length, 0);
});

test('rate limit keys bucket IPv6 addresses by /64 network', async () => {
  const harness = createHarness();
  await postEventIp(harness, '2001:0db8:0001:0002:1111:2222:3333:4444', 'a/b.pdf');
  await postEventIp(harness, '2001:db8:1:2::9999', 'a/c.pdf');
  assert.deepEqual(harness.limiter.keys, [
    'reco-mut:2001:db8:1:2',
    'reco-mut:2001:db8:1:2',
  ]);
});

async function postEventIp(harness, ip, filePath) {
  const response = await call(harness, '/api/recommendations/events', {
    method: 'POST',
    token: ALICE_TOKEN,
    ip,
    body: { type: 'doc_open', filePath },
  });
  assert.equal(response.status, 200);
}

test('index integration: enabled recommendations are served before the Go fallback', async () => {
  const harness = createHarness();
  const seedPath = 'GM/3A GM/S5/Module/cours.pdf';
  await seedEvent(harness.db, { path: seedPath, daysAgo: 0, promotion: '3A', filiere: 'GM' });

  const env = {
    USER_DB: harness.db,
    USER_DB_RECO_ENABLED: '1',
    APPWRITE_PROJECT_ID: 'project-123',
    APPWRITE_ENDPOINT: 'https://appwrite.test/v1',
    RECO_EVENT_LIMITER: harness.limiter,
    ASSETS: { fetch: async () => new Response('assets') },
  };
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async (url, init) => {
    fetchCalls += 1;
    const secret = init?.headers?.['X-Appwrite-Session'];
    assert.equal(TOKEN_TO_USER[secret], 'alice001');
    return new Response(JSON.stringify({ $id: 'alice001' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    const request = new Request('https://example.test/api/recommendations', {
      method: 'GET',
      headers: { Cookie: `enise_session=${ALICE_TOKEN}` },
    });
    const response = await worker.fetch(request, env, { waitUntil() {} });
    assert.equal(fetchCalls, 1);
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.enabled, true);
    assert.equal(payload.groups[0].id, 'continue');
    assert.equal(payload.groups[0].items[0].path, seedPath);

    // Flag off: the handler returns null and the Go proxy fallback answers
    // (501 here: no GO_API_ORIGIN configured in this env).
    const gatedOff = await worker.fetch(
      new Request('https://example.test/api/recommendations', {
        method: 'GET',
        headers: { Cookie: `enise_session=${ALICE_TOKEN}` },
      }),
      { ...env, USER_DB_RECO_ENABLED: '0' },
      { waitUntil() {} },
    );
    assert.equal(gatedOff.status, 501);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('cross-user groups stay hidden below 5 other readers, then appear at 5', async () => {
  const harness = createHarness();
  const ownPath = 'GM/3A GM/S5/Module/cours.pdf';
  const siblingPath = 'GM/3A GM/S5/Module/frere.pdf';
  await seedEvent(harness.db, { path: ownPath, daysAgo: 0, promotion: '3A', filiere: 'GM' });
  await seedOtherReaders(harness.db, siblingPath, 4, { daysAgo: 1, promotion: '3A', filiere: 'GM' });

  const hidden = await (await call(harness, '/api/recommendations', { token: ALICE_TOKEN })).json();
  assert.deepEqual(
    hidden.groups.map((group) => group.id),
    ['continue'],
  );

  await seedEvent(harness.db, {
    userId: 'reader-5',
    path: siblingPath,
    daysAgo: 1,
    promotion: '3A',
    filiere: 'GM',
  });
  const visible = await (await call(harness, '/api/recommendations', { token: ALICE_TOKEN })).json();
  assert.deepEqual(
    visible.groups.map((group) => group.id),
    ['continue', 'same-module'],
  );
  assert.deepEqual(
    visible.groups[1].items.map((item) => item.path),
    [siblingPath],
  );
});

test('scheduled handler purges recommendation events older than 180 days', async () => {
  const harness = createHarness();
  await seedEvent(harness.db, { path: 'a/old.pdf', daysAgo: 200 });
  await seedEvent(harness.db, { path: 'a/recent.pdf', daysAgo: 1 });
  assert.equal(harness.db.rows.length, 2);

  await worker.scheduled({}, harness.env, { waitUntil() {} });

  assert.equal(harness.db.rows.length, 1);
  assert.equal(harness.db.rows[0].file_path, 'a/recent.pdf');
});
