import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';
import { handleAnnotationsRequest } from '../worker/annotations.js';
import { hashSessionToken, toSqliteTime } from '../worker/auth.js';

const ALICE_TOKEN = 'd1_alice-token-00000001';
const BOB_TOKEN = 'd1_bob-token-0000000002';
const ETAG_REVISION = `etag-sha256:${'a'.repeat(64)}`;
const SHA_REVISION = `sha256:${'b'.repeat(64)}`;
const PDF_PATH = 'GM/cours.pdf';

// Minimal in-memory D1 fake over sessions/annotations/pdf_annotations_v2:
// prepare(sql).bind(...params).all()/first()/run() dispatching on the
// SQL shapes worker/annotations.js and worker/auth.js emit.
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
    this.annotations = [];
    this.pdfAnnotations = [];
    this.counter = 0;
  }

  stamp() {
    this.counter += 1;
    return new Date(Date.UTC(2026, 0, 1) + this.counter * 1000).toISOString();
  }

  prepare(sql) {
    return new FakeD1Statement(this, sql);
  }

  tableFor(sql) {
    return sql.toUpperCase().includes('FROM PDF_ANNOTATIONS_V2') ||
      sql.toUpperCase().startsWith('INSERT INTO PDF_ANNOTATIONS_V2') ||
      sql.toUpperCase().startsWith('UPDATE PDF_ANNOTATIONS_V2') ||
      sql.toUpperCase().startsWith('DELETE FROM PDF_ANNOTATIONS_V2')
      ? this.pdfAnnotations
      : this.annotations;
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

    const table = this.tableFor(sql);
    if (normalized.includes('ORDER BY UPDATED_AT DESC')) {
      const [userId, documentKey] = params;
      return table
        .filter((row) => row.user_id === userId && row.document_key === documentKey)
        .sort((a, b) => {
          if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? 1 : -1;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        })
        .slice(0, 1000)
        .map((row) => ({ ...row }));
    }
    if (normalized.includes('WHERE ID=?')) {
      const [id, userId] = params;
      const row = table.find((entry) => entry.id === id && entry.user_id === userId);
      return row ? [{ ...row }] : [];
    }
    throw new Error(`Unhandled SELECT: ${sql}`);
  }

  execute(sql, params) {
    const normalized = sql.toUpperCase();

    if (normalized.startsWith('INSERT INTO PDF_ANNOTATIONS_V2')) {
      const [
        id, userId, documentKey, sourcePath, sourceRevision, artifactId, blockId,
        page, anchorJson, kind, color, body, status,
      ] = params;
      const stamp = this.stamp();
      this.pdfAnnotations.push({
        id, user_id: userId, document_key: documentKey, source_path: sourcePath,
        source_revision: sourceRevision, artifact_id: artifactId, block_id: blockId,
        page, anchor_json: anchorJson, kind, color, body, status,
        created_at: stamp, updated_at: stamp,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.startsWith('INSERT INTO ANNOTATIONS')) {
      const [
        id, userId, documentKey, sourcePath, artifactId, blockId, page,
        anchorJson, kind, color, body, status,
      ] = params;
      const stamp = this.stamp();
      this.annotations.push({
        id, user_id: userId, document_key: documentKey, source_path: sourcePath,
        artifact_id: artifactId, block_id: blockId, page, anchor_json: anchorJson,
        kind, color, body, status, created_at: stamp, updated_at: stamp,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.startsWith('UPDATE PDF_ANNOTATIONS_V2') || normalized.startsWith('UPDATE ANNOTATIONS')) {
      const table = this.tableFor(sql);
      const setMatch = sql.match(/SET (.+?) WHERE/i);
      const columns = setMatch[1].split(',').map((part) => part.trim().replace(/=\?$/, ''));
      const id = params[params.length - 2];
      const userId = params[params.length - 1];
      const row = table.find((entry) => entry.id === id && entry.user_id === userId);
      if (!row) return { success: true, meta: { changes: 0 } };
      columns.forEach((column, index) => {
        row[column] = params[index];
      });
      row.updated_at = this.stamp();
      return { success: true, meta: { changes: 1 } };
    }

    if (
      normalized.startsWith('DELETE FROM PDF_ANNOTATIONS_V2') ||
      normalized.startsWith('DELETE FROM ANNOTATIONS')
    ) {
      const table = this.tableFor(sql);
      const [id, userId] = params;
      const before = table.length;
      const kept = table.filter((row) => !(row.id === id && row.user_id === userId));
      table.length = 0;
      table.push(...kept);
      return { success: true, meta: { changes: before - kept.length } };
    }

    throw new Error(`Unhandled statement: ${sql}`);
  }
}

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

async function seedSession(db, userId, token, { restricted = 0, expiresInMs = 86400000 } = {}) {
  db.sessions.push({
    id: `session-${userId}`,
    token_hash: await hashSessionToken(token),
    user_id: userId,
    created_at: toSqliteTime(new Date()),
    expires_at: toSqliteTime(new Date(Date.now() + expiresInMs)),
    restricted,
  });
}

function makeRevisionFetch(revisionByPath = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const parsed = new URL(String(url));
    const path = parsed.searchParams.get('path');
    if (parsed.pathname.endsWith('/api/reader/pdf-revision')) {
      if (!Object.prototype.hasOwnProperty.call(revisionByPath, path)) {
        return { ok: false, status: 404, json: async () => ({ error: 'absent' }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ sourcePath: path, revision: revisionByPath[path], strategy: 'strong-etag', size: 42 }),
      };
    }
    return { ok: false, status: 500, json: async () => ({}) };
  };
  return { fetchImpl, calls };
}

async function createHarness({ fetchImpl, envOverrides = {}, rateLimiter } = {}) {
  const db = new FakeD1Database();
  await seedSession(db, 'alice001', ALICE_TOKEN);
  await seedSession(db, 'bob00001', BOB_TOKEN);
  let sequence = 0;
  const limiter = rateLimiter ?? new FakeRateLimiter();
  const revisionFetch = fetchImpl ? null : makeRevisionFetch({ [PDF_PATH]: ETAG_REVISION });
  const env = {
    USER_DB: db,
    USER_DB_AUTH_ENABLED: '1',
    GO_API_ORIGIN: 'https://go.example.test',
    ANNOTATIONS_LIMITER: limiter,
    ...envOverrides,
  };
  const deps = {
    fetchImpl: fetchImpl || revisionFetch.fetchImpl,
    randomId: () => `row-${++sequence}`,
    ...(rateLimiter !== undefined ? { rateLimiter } : {}),
  };
  return { db, env, deps, limiter, revisionFetch };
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
  const request = makeRequest(pathname, options);
  return handleAnnotationsRequest(request, harness.env, new URL(request.url), harness.deps);
}

function legacyAnchor(overrides = {}) {
  return {
    quote: 'Un passage sélectionné valide',
    blockId: 'blk-1',
    prefix: 'avant',
    suffix: 'après',
    start: 10,
    end: 42,
    page: 1,
    rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.05 }],
    ...overrides,
  };
}

function pdfAnchor(revision, overrides = {}) {
  return {
    schemaVersion: 'pdf-anchor/v1',
    sourceRevision: revision,
    origin: 'pdf-text',
    quote: 'Texte sélectionné dans le PDF',
    prefix: '',
    suffix: '',
    blockId: '',
    start: 0,
    end: 9,
    page: 2,
    rects: [{ x: 0.1, y: 0.1, w: 0.4, h: 0.05 }],
    segments: [{ page: 2, pageView: [0, 0, 612, 792], quads: [[10, 10, 200, 10, 200, 34, 10, 34]] }],
    ...overrides,
  };
}

function geometryAnchor(revision, overrides = {}) {
  return {
    schemaVersion: 'pdf-geometry/v1',
    sourceRevision: revision,
    origin: '',
    quote: '',
    prefix: '',
    suffix: '',
    blockId: '',
    start: 0,
    end: 0,
    page: 3,
    geometry: { shape: 'rect', pageView: [0, 0, 612, 792], points: [[10, 10], [220, 120]] },
    ...overrides,
  };
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function createLegacy(harness, token, bodyOverrides = {}) {
  const response = await call(harness, '/api/annotations', {
    method: 'POST',
    token,
    body: {
      sourcePath: 'docs/cours.md',
      artifactId: 'art-1',
      anchor: legacyAnchor(),
      kind: 'highlight',
      color: 'yellow',
      body: '',
      ...bodyOverrides,
    },
  });
  assert.equal(response.status, 201, await response.clone().text());
  return response.json();
}

test('gate off, unbound USER_DB, and foreign paths return null', async () => {
  const harness = await createHarness();
  assert.equal(
    await call(
      { ...harness, env: { ...harness.env, USER_DB_AUTH_ENABLED: '0' } },
      '/api/annotations',
      { token: ALICE_TOKEN },
    ),
    null,
  );
  assert.equal(
    await call({ ...harness, env: { USER_DB_AUTH_ENABLED: '1' } }, '/api/annotations', { token: ALICE_TOKEN }),
    null,
  );
  assert.equal(await call(harness, '/api/tree', { token: ALICE_TOKEN }), null);
});

test('legacy Appwrite cookie keeps the Go proxy path (null)', async () => {
  const harness = await createHarness();
  assert.equal(await call(harness, '/api/annotations', { token: 'appwrite-session-token' }), null);
  const mutation = await call(harness, '/api/annotations', {
    method: 'POST',
    token: 'appwrite-session-token',
    body: { sourcePath: 'docs/a.md' },
  });
  assert.equal(mutation, null);
  assert.equal(harness.limiter.keys.length, 0);
});

test('no cookie is 401 with the Go annotationUser messages, no DB write', async () => {
  const harness = await createHarness();
  const list = await call(harness, '/api/annotations?path=docs/a.md&artifactId=art-1', {});
  assert.equal(list.status, 401);
  assert.deepEqual(await list.json(), {
    error: 'Connecte-toi pour utiliser tes annotations privées.',
  });

  const mutation = await call(harness, '/api/annotations', {
    method: 'POST',
    body: { sourcePath: 'docs/a.md', artifactId: 'art-1', anchor: legacyAnchor() },
  });
  assert.equal(mutation.status, 401);
  assert.deepEqual(await mutation.json(), {
    error: 'Connecte-toi pour utiliser tes annotations privées.',
  });
  assert.equal(harness.db.annotations.length, 0);
});

test('unknown d1_ token is 401 expired and clears the cookie; duplicates rejected', async () => {
  const harness = await createHarness();
  const response = await call(harness, '/api/annotations?path=docs/a.md&artifactId=art-1', {
    token: 'd1_unknown-token-00000000',
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'Session expirée. Reconnecte-toi.' });
  const setCookie = response.headers.get('set-cookie') || '';
  assert.ok(setCookie.includes('enise_session=;'), setCookie);
  assert.ok(setCookie.includes('Max-Age=0'), setCookie);
  assert.ok(setCookie.includes('HttpOnly'), setCookie);
  assert.ok(setCookie.includes('Secure'), setCookie);

  const duplicate = await call(harness, '/api/annotations?path=docs/a.md&artifactId=art-1', {
    cookie: `enise_session=${ALICE_TOKEN}; enise_session=${ALICE_TOKEN}`,
  });
  assert.equal(duplicate.status, 401);
  assert.deepEqual(await duplicate.json(), {
    error: 'Connecte-toi pour utiliser tes annotations privées.',
  });
});

test('legacy create + list round-trip, document key, artifact mismatch needs-review', async () => {
  const harness = await createHarness();
  const created = await createLegacy(harness, ALICE_TOKEN, {
    anchor: legacyAnchor({ quote: '  Un   passage\n sélectionné   valide  ' }),
    kind: 'question',
    color: 'blue',
    body: '  À vérifier  ',
  });
  assert.equal(created.ok, true);
  assert.equal(created.item.id, 'row-1');
  assert.equal(created.item.sourcePath, 'docs/cours.md');
  assert.equal(created.item.artifactId, 'art-1');
  assert.equal(created.item.blockId, 'blk-1');
  assert.equal(created.item.page, 1);
  assert.equal(created.item.anchor.quote, 'Un passage sélectionné valide');
  assert.equal(created.item.kind, 'question');
  assert.equal(created.item.color, 'blue');
  assert.equal(created.item.body, 'À vérifier');
  assert.equal(created.item.status, 'active');
  assert.ok(created.item.createdAt && created.item.updatedAt);

  assert.equal(harness.db.annotations.length, 1);
  assert.equal(harness.db.annotations[0].document_key, await sha256Hex('docs/cours.md'));
  assert.equal(harness.db.annotations[0].user_id, 'alice001');
  assert.equal(harness.db.annotations[0].page, 1);

  const list = await call(harness, '/api/annotations?path=docs/cours.md&artifactId=art-1', {
    token: ALICE_TOKEN,
  });
  assert.equal(list.status, 200);
  const payload = await list.json();
  assert.deepEqual(
    { ok: payload.ok, enabled: payload.enabled, artifactId: payload.artifactId, count: payload.items.length },
    { ok: true, enabled: true, artifactId: 'art-1', count: 1 },
  );
  assert.deepEqual(payload.items[0], created.item);

  const stale = await call(harness, '/api/annotations?path=docs/cours.md&artifactId=art-2', {
    token: ALICE_TOKEN,
  });
  assert.equal((await stale.json()).items[0].status, 'needs-review');

  const bobList = await call(harness, '/api/annotations?path=docs/cours.md&artifactId=art-1', {
    token: BOB_TOKEN,
  });
  assert.deepEqual((await bobList.json()).items, []);
});

test('corrupt stored anchor_json lists as needs-review with an empty anchor', async () => {
  const harness = await createHarness();
  harness.db.annotations.push({
    id: 'row-corrupt', user_id: 'alice001', document_key: await sha256Hex('docs/cours.md'),
    source_path: 'docs/cours.md', artifact_id: 'art-1', block_id: '', page: 0,
    anchor_json: 'not json', kind: 'highlight', color: 'yellow', body: '', status: 'active',
    created_at: '2026-01-01T00:00:01.000Z', updated_at: '2026-01-01T00:00:01.000Z',
  });
  const list = await call(harness, '/api/annotations?path=docs/cours.md&artifactId=art-1', {
    token: ALICE_TOKEN,
  });
  const item = (await list.json()).items[0];
  assert.equal(item.status, 'needs-review');
  assert.deepEqual(item.anchor, {});
});

test('legacy validation: quote bounds, note body, kind/color enums, artifact, paths', async () => {
  // High limit: every invalid case still consumes a mutation token.
  const harness = await createHarness({ rateLimiter: new FakeRateLimiter(100) });
  const cases = [
    [{ anchor: legacyAnchor({ quote: 'x' }) }, 'Le passage sélectionné doit contenir entre 2 et 2 000 caractères.'],
    [{ anchor: legacyAnchor({ quote: 'a'.repeat(2001) }) }, 'Le passage sélectionné doit contenir entre 2 et 2 000 caractères.'],
    [{ kind: 'note', body: '   ' }, 'Écris une note avant de l’enregistrer.'],
    [{ kind: 'scribble' }, 'Type d’annotation invalide.'],
    [{ color: 'red' }, 'Couleur d’annotation invalide.'],
    [{ artifactId: '  ' }, 'La révision Docling de l’annotation est requise.'],
    [{ artifactId: 'a'.repeat(161) }, 'La révision Docling de l’annotation est requise.'],
    [{ sourcePath: '' }, 'Le chemin du document est obligatoire.'],
    [{ sourcePath: '../secret.md' }, 'Chemin de document invalide.'],
    [{ sourcePath: 'docs/a/../b.md' }, 'Chemin de document invalide.'],
    [{ sourcePath: `docs/${'é'.repeat(1030)}.md` }, 'Le chemin du document est trop long pour les annotations.'],
    [{ body: 'x'.repeat(4001) }, 'La note dépasse 4 000 caractères.'],
  ];
  for (const [overrides, message] of cases) {
    const response = await call(harness, '/api/annotations', {
      method: 'POST',
      token: ALICE_TOKEN,
      body: {
        sourcePath: 'docs/cours.md',
        artifactId: 'art-1',
        anchor: legacyAnchor(),
        kind: 'highlight',
        color: 'yellow',
        body: '',
        ...overrides,
      },
    });
    assert.equal(response.status, 400, message);
    assert.deepEqual(await response.json(), { error: message });
  }
  assert.equal(harness.db.annotations.length, 0);
});

test('legacy list requires artifactId and normalizes the path', async () => {
  const harness = await createHarness();
  const missing = await call(harness, '/api/annotations?path=docs/cours.md', { token: ALICE_TOKEN });
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), {
    error: 'La révision Docling est requise pour charger les annotations.',
  });

  const emptyPath = await call(harness, '/api/annotations?artifactId=art-1', { token: ALICE_TOKEN });
  assert.equal(emptyPath.status, 400);
  assert.deepEqual(await emptyPath.json(), { error: 'Le chemin du document est obligatoire.' });
});

test('pdf create with etag revision verified upstream: 201 pdfv2 item, stored fields', async () => {
  const harness = await createHarness();
  const response = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: {
      sourcePath: PDF_PATH,
      sourceRevision: ETAG_REVISION,
      anchor: pdfAnchor(ETAG_REVISION),
      kind: 'highlight',
      color: 'green',
      body: 'note pdf',
    },
  });
  assert.equal(response.status, 201);
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.item.id, 'pdfv2:row-1');
  assert.equal(payload.item.sourceRevision, ETAG_REVISION);
  assert.equal(payload.item.artifactId, '');
  assert.equal(payload.item.page, 2);
  assert.equal(payload.item.status, 'active');
  assert.equal(payload.item.anchor.schemaVersion, 'pdf-anchor/v1');

  assert.equal(harness.db.pdfAnnotations.length, 1);
  const row = harness.db.pdfAnnotations[0];
  assert.equal(row.artifact_id, '');
  assert.equal(row.block_id, '');
  assert.equal(row.source_revision, ETAG_REVISION);
  assert.equal(row.document_key, await sha256Hex(PDF_PATH));

  assert.equal(harness.revisionFetch.calls.length, 1);
  const upstream = harness.revisionFetch.calls[0];
  assert.equal(upstream.url, `https://go.example.test/api/reader/pdf-revision?path=${encodeURIComponent(PDF_PATH)}`);
  assert.equal(upstream.init.redirect, 'manual');
  assert.ok(upstream.init.signal instanceof AbortSignal);
});

test('pdf create: upstream mismatch 409, upstream 404, invalid revision formats', async () => {
  const mismatchFetch = makeRevisionFetch({ [PDF_PATH]: `etag-sha256:${'c'.repeat(64)}` });
  const mismatch = await createHarness({ fetchImpl: mismatchFetch.fetchImpl });
  const conflict = await call(mismatch, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { sourcePath: PDF_PATH, sourceRevision: ETAG_REVISION, anchor: pdfAnchor(ETAG_REVISION), kind: 'highlight', color: 'yellow', body: '' },
  });
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), {
    error: 'Le PDF a changé ou sa version ne peut plus être vérifiée. Rouvre le document.',
  });
  assert.equal(mismatch.db.pdfAnnotations.length, 0);

  const missing = await createHarness({ fetchImpl: makeRevisionFetch({}).fetchImpl });
  const notFound = await call(missing, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { sourcePath: PDF_PATH, sourceRevision: ETAG_REVISION, anchor: pdfAnchor(ETAG_REVISION), kind: 'highlight', color: 'yellow', body: '' },
  });
  assert.equal(notFound.status, 404);
  assert.deepEqual(await notFound.json(), { error: 'PDF introuvable.' });

  const harness = await createHarness();
  const badRevision = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { sourcePath: PDF_PATH, sourceRevision: 'sha256:XYZ', anchor: pdfAnchor(ETAG_REVISION), kind: 'highlight', color: 'yellow', body: '' },
  });
  assert.equal(badRevision.status, 400);
  assert.deepEqual(await badRevision.json(), { error: 'La version ou le format de l’ancre PDF est invalide.' });

  const nonPdf = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { sourcePath: 'docs/x.md', sourceRevision: SHA_REVISION, anchor: pdfAnchor(SHA_REVISION), kind: 'highlight', color: 'yellow', body: '' },
  });
  assert.equal(nonPdf.status, 400);
  assert.deepEqual(await nonPdf.json(), { error: 'La révision fiable du PDF est requise.' });
  assert.equal(harness.db.pdfAnnotations.length, 0);
});

test('pdf create: sha256 revision accepted on format only, no upstream call', async () => {
  const harness = await createHarness();
  const response = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { sourcePath: PDF_PATH, sourceRevision: SHA_REVISION, anchor: pdfAnchor(SHA_REVISION), kind: 'note', color: 'pink', body: 'vu' },
  });
  assert.equal(response.status, 201);
  const payload = await response.json();
  assert.equal(payload.item.id, 'pdfv2:row-1');
  assert.equal(payload.item.sourceRevision, SHA_REVISION);
  assert.equal(harness.revisionFetch.calls.length, 0);
});

test('pdf anchor validation: origin, segment pages, geometry branch', async () => {
  const harness = await createHarness();

  const badOrigin = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { sourcePath: PDF_PATH, sourceRevision: SHA_REVISION, anchor: pdfAnchor(SHA_REVISION, { origin: 'web' }), kind: 'highlight', color: 'yellow', body: '' },
  });
  assert.equal(badOrigin.status, 400);
  assert.deepEqual(await badOrigin.json(), { error: 'L’origine du texte PDF est invalide.' });

  const badSegmentPage = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: {
      sourcePath: PDF_PATH, sourceRevision: SHA_REVISION,
      anchor: pdfAnchor(SHA_REVISION, { segments: [{ page: 3, pageView: [0, 0, 612, 792], quads: [[10, 10, 200, 10, 200, 34, 10, 34]] }] }),
      kind: 'highlight', color: 'yellow', body: '',
    },
  });
  assert.equal(badSegmentPage.status, 400);
  assert.deepEqual(await badSegmentPage.json(), { error: 'Les pages de la sélection PDF sont invalides.' });

  const badQuad = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: {
      sourcePath: PDF_PATH, sourceRevision: SHA_REVISION,
      anchor: pdfAnchor(SHA_REVISION, { segments: [{ page: 2, pageView: [0, 0, 612, 792], quads: [[10, 10, 10.005, 10, 10.005, 10.005, 10, 10.005]] }] }),
      kind: 'highlight', color: 'yellow', body: '',
    },
  });
  assert.equal(badQuad.status, 400);
  assert.deepEqual(await badQuad.json(), { error: 'Une zone de sélection PDF est vide.' });

  const geometry = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { sourcePath: PDF_PATH, sourceRevision: SHA_REVISION, anchor: geometryAnchor(SHA_REVISION), kind: 'bookmark', color: 'yellow', body: '' },
  });
  assert.equal(geometry.status, 201);
  assert.equal((await geometry.json()).item.anchor.geometry.shape, 'rect');

  const badRect = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: {
      sourcePath: PDF_PATH, sourceRevision: SHA_REVISION,
      anchor: geometryAnchor(SHA_REVISION, { geometry: { shape: 'rect', pageView: [0, 0, 612, 792], points: [[10, 10], [10, 120]] } }),
      kind: 'bookmark', color: 'yellow', body: '',
    },
  });
  assert.equal(badRect.status, 400);
  assert.deepEqual(await badRect.json(), {
    error: 'La zone ou le tracé est invalide ou hors de la page PDF.',
  });

  const inkSamePoint = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: {
      sourcePath: PDF_PATH, sourceRevision: SHA_REVISION,
      anchor: geometryAnchor(SHA_REVISION, { geometry: { shape: 'ink', pageView: [0, 0, 612, 792], points: [[10, 10], [10.001, 10]] } }),
      kind: 'bookmark', color: 'yellow', body: '',
    },
  });
  assert.equal(inkSamePoint.status, 400);
});

test('pdf list merges legacy (needs-review + legacy) and pdf rows, updatedAt desc', async () => {
  const harness = await createHarness();
  await createLegacy(harness, ALICE_TOKEN, {
    sourcePath: PDF_PATH,
    anchor: legacyAnchor({ page: 1 }),
  });
  const pdfCreate = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { sourcePath: PDF_PATH, sourceRevision: ETAG_REVISION, anchor: pdfAnchor(ETAG_REVISION), kind: 'highlight', color: 'yellow', body: '' },
  });
  assert.equal(pdfCreate.status, 201);

  const list = await call(
    harness,
    `/api/annotations?path=${encodeURIComponent(PDF_PATH)}&sourceRevision=${ETAG_REVISION}`,
    { token: ALICE_TOKEN },
  );
  assert.equal(list.status, 200);
  const payload = await list.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.enabled, true);
  assert.equal(payload.sourceRevision, ETAG_REVISION);
  assert.equal(payload.storageAvailable, true);
  assert.equal(payload.items.length, 2);
  // Newest first: the pdfv2 row was created after the legacy one.
  assert.equal(payload.items[0].id, 'pdfv2:row-2');
  assert.equal(payload.items[0].sourceRevision, ETAG_REVISION);
  assert.equal(payload.items[0].status, 'active');
  assert.equal(payload.items[1].id, 'row-1');
  assert.equal(payload.items[1].legacy, true);
  assert.equal(payload.items[1].status, 'needs-review');

  const staleRevision = await call(
    harness,
    `/api/annotations?path=${encodeURIComponent(PDF_PATH)}&sourceRevision=${SHA_REVISION}`,
    { token: ALICE_TOKEN },
  );
  assert.equal(staleRevision.status, 200);
  const stalePayload = await staleRevision.json();
  const pdfItem = stalePayload.items.find((item) => item.id === 'pdfv2:row-2');
  assert.equal(pdfItem.status, 'needs-review');
});

test('update: body/color/status patch, validations, ownership, empty patch', async () => {
  const harness = await createHarness();
  const created = await createLegacy(harness, ALICE_TOKEN);

  const patched = await call(harness, `/api/annotations/${created.item.id}`, {
    method: 'PATCH',
    token: ALICE_TOKEN,
    body: { body: '  nouvelle note  ', color: ' GREEN ', status: 'archived', ignored: 'x' },
  });
  assert.equal(patched.status, 200);
  const patchedItem = (await patched.json()).item;
  assert.equal(patchedItem.body, 'nouvelle note');
  assert.equal(patchedItem.color, 'green');
  assert.equal(patchedItem.status, 'archived');
  assert.equal(harness.db.annotations[0].body, 'nouvelle note');
  assert.equal(harness.db.annotations[0].color, 'green');

  const badColor = await call(harness, `/api/annotations/${created.item.id}`, {
    method: 'PATCH', token: ALICE_TOKEN, body: { color: 'red' },
  });
  assert.equal(badColor.status, 400);
  assert.deepEqual(await badColor.json(), { error: 'Couleur d’annotation invalide.' });

  const badStatus = await call(harness, `/api/annotations/${created.item.id}`, {
    method: 'PATCH', token: ALICE_TOKEN, body: { status: 'deleted' },
  });
  assert.equal(badStatus.status, 400);
  assert.deepEqual(await badStatus.json(), { error: 'Statut d’annotation invalide.' });

  const longBody = await call(harness, `/api/annotations/${created.item.id}`, {
    method: 'PATCH', token: ALICE_TOKEN, body: { body: 'x'.repeat(4001) },
  });
  assert.equal(longBody.status, 400);
  assert.deepEqual(await longBody.json(), { error: 'La note dépasse 4 000 caractères.' });

  const emptyPatch = await call(harness, `/api/annotations/${created.item.id}`, {
    method: 'PATCH', token: ALICE_TOKEN, body: { unknown: true },
  });
  assert.equal(emptyPatch.status, 400);
  assert.deepEqual(await emptyPatch.json(), { error: 'Information refusée.' });

  const foreign = await call(harness, `/api/annotations/${created.item.id}`, {
    method: 'PATCH', token: BOB_TOKEN, body: { body: 'pas la mienne' },
  });
  assert.equal(foreign.status, 404);
  assert.deepEqual(await foreign.json(), { error: 'Annotation introuvable.' });
  assert.equal(harness.db.annotations[0].body, 'nouvelle note');

  const missing = await call(harness, '/api/annotations/row-404', {
    method: 'PATCH', token: ALICE_TOKEN, body: { body: 'x' },
  });
  assert.equal(missing.status, 404);
});

test('pdf update via pdfv2 id keeps sourceRevision in the public item', async () => {
  const harness = await createHarness();
  const created = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { sourcePath: PDF_PATH, sourceRevision: SHA_REVISION, anchor: pdfAnchor(SHA_REVISION), kind: 'highlight', color: 'yellow', body: '' },
  });
  assert.equal(created.status, 201);

  const patched = await call(harness, '/api/annotations/pdfv2:row-1', {
    method: 'PATCH',
    token: ALICE_TOKEN,
    body: { color: 'pink' },
  });
  assert.equal(patched.status, 200);
  const item = (await patched.json()).item;
  assert.equal(item.id, 'pdfv2:row-1');
  assert.equal(item.sourceRevision, SHA_REVISION);
  assert.equal(item.color, 'pink');
  assert.equal(item.status, 'active');
});

test('delete: own row removed, missing or foreign id is 404 (Go getOwned semantics)', async () => {
  const harness = await createHarness();
  const created = await createLegacy(harness, ALICE_TOKEN);

  const foreign = await call(harness, `/api/annotations/${created.item.id}`, {
    method: 'DELETE',
    token: BOB_TOKEN,
  });
  assert.equal(foreign.status, 404);
  assert.deepEqual(await foreign.json(), { error: 'Annotation introuvable.' });
  assert.equal(harness.db.annotations.length, 1);

  const removed = await call(harness, `/api/annotations/${created.item.id}`, {
    method: 'DELETE',
    token: ALICE_TOKEN,
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { ok: true });
  assert.equal(harness.db.annotations.length, 0);

  const again = await call(harness, `/api/annotations/${created.item.id}`, {
    method: 'DELETE',
    token: ALICE_TOKEN,
  });
  assert.equal(again.status, 404);
});

test('id parsing: malformed ids 404 before method handling; wrong method 405', async () => {
  const harness = await createHarness();
  for (const path of ['/api/annotations/_bad', '/api/annotations/-bad', '/api/annotations/a/b', '/api/annotations/']) {
    const response = await call(harness, path, {
      method: 'PATCH',
      token: ALICE_TOKEN,
      body: { body: 'x' },
    });
    assert.equal(response.status, 404, path);
    assert.deepEqual(await response.json(), { error: 'Annotation introuvable.' });
  }

  const wrongMethod = await call(harness, '/api/annotations/row-1', { token: ALICE_TOKEN });
  assert.equal(wrongMethod.status, 405);
});

test('mutation limiter: absent or throwing fails closed 503, denied is 429 with ann: key', async () => {
  const noLimiter = await createHarness({ envOverrides: { ANNOTATIONS_LIMITER: undefined } });
  const refused = await call(noLimiter, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { sourcePath: 'docs/cours.md', artifactId: 'art-1', anchor: legacyAnchor() },
  });
  assert.equal(refused.status, 503);
  assert.deepEqual(await refused.json(), { error: 'Annotations privées non configurées.' });
  assert.equal(noLimiter.db.annotations.length, 0);

  const throwing = await createHarness({
    rateLimiter: {
      limit: async () => {
        throw new Error('limiter down');
      },
    },
  });
  const failed = await call(throwing, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { sourcePath: 'docs/cours.md', artifactId: 'art-1', anchor: legacyAnchor() },
  });
  assert.equal(failed.status, 503);
  assert.equal(throwing.db.annotations.length, 0);

  const harness = await createHarness();
  for (let index = 0; index < 10; index += 1) {
    const ok = await call(harness, '/api/annotations', {
      method: 'POST',
      token: ALICE_TOKEN,
      body: { sourcePath: 'docs/cours.md', artifactId: 'art-1', anchor: legacyAnchor() },
    });
    assert.equal(ok.status, 201);
  }
  const blocked = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { sourcePath: 'docs/cours.md', artifactId: 'art-1', anchor: legacyAnchor() },
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '60');
  assert.deepEqual(await blocked.json(), {
    error: 'Trop de modifications. Réessaie dans une minute.',
  });
  assert.equal(harness.db.annotations.length, 10);
  assert.ok(harness.limiter.keys.every((key) => key.startsWith('ann:')));
});

test('list limiter: enforced when present (ann-list: key), optional when absent', async () => {
  const denying = await createHarness({ rateLimiter: { limit: async () => ({ success: false }) } });
  const blocked = await call(denying, '/api/annotations?path=docs/cours.md&artifactId=art-1', {
    token: ALICE_TOKEN,
  });
  assert.equal(blocked.status, 429);
  assert.deepEqual(await blocked.json(), {
    error: 'Trop de modifications. Réessaie dans une minute.',
  });

  const noLimiter = await createHarness({ envOverrides: { ANNOTATIONS_LIMITER: undefined } });
  const list = await call(noLimiter, '/api/annotations?path=docs/cours.md&artifactId=art-1', {
    token: ALICE_TOKEN,
  });
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), { ok: true, enabled: true, artifactId: 'art-1', items: [] });
});

test('CSRF guard: text/plain is 415, cross-site origin 403, body-less DELETE allowed', async () => {
  const harness = await createHarness();

  const plain = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    contentType: 'text/plain',
    body: { sourcePath: 'docs/cours.md', artifactId: 'art-1', anchor: legacyAnchor() },
  });
  assert.equal(plain.status, 415);
  assert.deepEqual(await plain.json(), { error: 'Content-Type JSON requis.' });
  assert.equal(harness.limiter.keys.length, 0);
  assert.equal(harness.db.annotations.length, 0);

  const crossSite = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    origin: 'https://evil.example',
    body: { sourcePath: 'docs/cours.md', artifactId: 'art-1', anchor: legacyAnchor() },
  });
  assert.equal(crossSite.status, 403);
  assert.deepEqual(await crossSite.json(), { error: 'Origine non autorisée.' });

  const created = await createLegacy(harness, ALICE_TOKEN);

  const crossDelete = await call(harness, `/api/annotations/${created.item.id}`, {
    method: 'DELETE',
    token: ALICE_TOKEN,
    origin: 'https://evil.example',
  });
  assert.equal(crossDelete.status, 403);
  assert.equal(harness.db.annotations.length, 1);

  // The reader's DELETE carries no body/Content-Type: it must pass.
  const removed = await call(harness, `/api/annotations/${created.item.id}`, {
    method: 'DELETE',
    token: ALICE_TOKEN,
  });
  assert.equal(removed.status, 200);
  assert.equal(harness.db.annotations.length, 0);
});

test('unreadable and oversized JSON bodies are 400 Requête illisible', async () => {
  const harness = await createHarness();
  const unreadable = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    rawBody: '{not json',
  });
  assert.equal(unreadable.status, 400);
  assert.deepEqual(await unreadable.json(), { error: 'Requête illisible.' });

  const oversized = await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    body: { sourcePath: 'docs/cours.md', artifactId: 'art-1', anchor: legacyAnchor(), body: 'x'.repeat(40 * 1024) },
  });
  assert.equal(oversized.status, 400);
  assert.deepEqual(await oversized.json(), { error: 'Requête illisible.' });
  assert.equal(harness.db.annotations.length, 0);
});

test('mutation rate limit keys bucket IPv6 addresses by /64 network', async () => {
  const harness = await createHarness();
  await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    ip: '2001:0db8:0001:0002:1111:2222:3333:4444',
    body: { sourcePath: 'docs/cours.md', artifactId: 'art-1', anchor: legacyAnchor() },
  });
  await call(harness, '/api/annotations', {
    method: 'POST',
    token: ALICE_TOKEN,
    ip: '2001:db8:1:2::9999',
    body: { sourcePath: 'docs/cours.md', artifactId: 'art-1', anchor: legacyAnchor() },
  });
  assert.deepEqual(harness.limiter.keys, ['ann:2001:db8:1:2', 'ann:2001:db8:1:2']);
});

test('index integration: flag off falls back to the Go proxy (501 unconfigured)', async () => {
  const harness = await createHarness();
  const env = {
    USER_DB: harness.db,
    USER_DB_AUTH_ENABLED: '0',
    ASSETS: { fetch: async () => new Response('assets') },
  };
  const response = await worker.fetch(
    new Request('https://example.test/api/annotations?path=docs/cours.md&artifactId=art-1', {
      headers: { Cookie: `enise_session=${ALICE_TOKEN}` },
    }),
    env,
    { waitUntil() {} },
  );
  assert.equal(response.status, 501);
});

test('index integration: enabled D1 session is served by the Worker handler', async () => {
  const harness = await createHarness();
  const env = {
    USER_DB: harness.db,
    USER_DB_AUTH_ENABLED: '1',
    ANNOTATIONS_LIMITER: harness.limiter,
    ASSETS: { fetch: async () => new Response('assets') },
  };
  const response = await worker.fetch(
    new Request('https://example.test/api/annotations?path=docs/cours.md&artifactId=art-1', {
      headers: { Cookie: `enise_session=${ALICE_TOKEN}` },
    }),
    env,
    { waitUntil() {} },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, enabled: true, artifactId: 'art-1', items: [] });
});
