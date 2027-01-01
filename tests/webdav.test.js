import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clearDavAuthCache,
  handleDavTokensRequest,
  handleWebDavRequest,
  mergeOverlayDirectory,
  normalizeDavPath,
} from '../worker/webdav.js';

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function createMemoryKv() {
  const store = new Map();
  return {
    store,
    async put(key, value) {
      store.set(key, value);
    },
    async get(key) {
      return store.get(key) ?? null;
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

function createMemoryR2() {
  const objects = new Map();
  return {
    objects,
    async put(key, value, options = {}) {
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      objects.set(key, { bytes, httpMetadata: options.httpMetadata || {} });
    },
    async get(key, options = {}) {
      const entry = objects.get(key);
      if (!entry) return null;
      let slice = entry.bytes;
      if (options.range) {
        const { offset = 0, length = entry.bytes.byteLength } = options.range;
        slice = entry.bytes.slice(offset, offset + length);
      }
      return {
        size: entry.bytes.byteLength,
        httpMetadata: entry.httpMetadata,
        body: slice,
      };
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

function createMockD1({ failOverrides = false } = {}) {
  const users = new Map([
    ['u-alice', { id: 'u-alice', email: 'alice@enise.fr', name: 'Alice' }],
    ['u-bob', { id: 'u-bob', email: 'bob@enise.fr', name: 'Bob' }],
  ]);
  const sessions = new Map();
  const davTokens = new Map();
  const overrides = new Map(); // key: `${user_id}::${path_key}`

  return {
    users,
    sessions,
    davTokens,
    overrides,
    touchCalls: 0,
    prepare(sql) {
      const norm = sql.replace(/\s+/g, ' ').trim();
      return {
        args: [],
        bind(...args) {
          this.args = args;
          return this;
        },
        async first() {
          if (norm.startsWith('SELECT user_id FROM sessions') || norm.includes('FROM sessions WHERE token_hash=?')) {
            const [tokenHash] = this.args;
            const s = sessions.get(tokenHash);
            return s ? { ...s } : null;
          }
          if (norm.startsWith('SELECT email FROM users WHERE id = ?')) {
            const u = users.get(this.args[0]);
            return u ? { email: u.email } : null;
          }
          if (norm.includes('FROM dav_tokens t JOIN users u')) {
            const [tokenHash] = this.args;
            for (const row of davTokens.values()) {
              if (row.token_hash === tokenHash) {
                const u = users.get(row.user_id);
                return {
                  id: row.id,
                  user_id: row.user_id,
                  last_used_at: row.last_used_at,
                  email: u?.email || '',
                  name: u?.name || '',
                };
              }
            }
            return null;
          }
          return null;
        },
        async all() {
          if (norm.includes('FROM dav_tokens WHERE user_id = ?')) {
            const [userId] = this.args;
            const results = Array.from(davTokens.values()).filter((r) => r.user_id === userId);
            return { results };
          }
          if (norm.includes('FROM user_file_overrides WHERE user_id = ?')) {
            if (failOverrides) throw new Error('D1 unavailable');
            const [userId] = this.args;
            const results = Array.from(overrides.values()).filter((r) => r.user_id === userId);
            return { results };
          }
          return { results: [] };
        },
        async run() {
          if (norm.startsWith('INSERT INTO dav_tokens')) {
            const [id, user_id, token_hash, label, created_at] = this.args;
            davTokens.set(id, { id, user_id, token_hash, label, created_at, last_used_at: null });
            return { success: true };
          }
          if (norm.startsWith('DELETE FROM dav_tokens WHERE id = ? AND user_id = ?')) {
            const [id, userId] = this.args;
            const row = davTokens.get(id);
            if (row && row.user_id === userId) davTokens.delete(id);
            return { success: true };
          }
          if (norm.startsWith('UPDATE dav_tokens SET last_used_at = ? WHERE id = ?')) {
            const [ts, id] = this.args;
            const row = davTokens.get(id);
            if (row) {
              row.last_used_at = ts;
              this.touchCalls = (this.touchCalls || 0) + 1;
            }
            return { success: true };
          }
          if (norm.startsWith('INSERT INTO user_file_overrides') && norm.includes("'deleted'")) {
            const [id, user_id, path_key, file_path, updated_at] = this.args;
            overrides.set(`${user_id}::${path_key}`, {
              id,
              user_id,
              path_key,
              file_path,
              action: 'deleted',
              storage_key: '',
              content_type: 'application/octet-stream',
              size: 0,
              etag: '',
              updated_at,
            });
            return { success: true };
          }
          if (norm.startsWith('INSERT INTO user_file_overrides')) {
            const [id, user_id, path_key, file_path, action, storage_key, content_type, size, etag, updated_at] =
              this.args;
            overrides.set(`${user_id}::${path_key}`, {
              id,
              user_id,
              path_key,
              file_path,
              action,
              storage_key,
              content_type,
              size,
              etag,
              updated_at,
            });
            return { success: true };
          }
          if (norm.startsWith('DELETE FROM user_file_overrides WHERE id = ? AND user_id = ?')) {
            const [id, userId] = this.args;
            for (const [k, v] of overrides.entries()) {
              if (v.id === id && v.user_id === userId) overrides.delete(k);
            }
            return { success: true };
          }
          return { success: true };
        },
      };
    },
  };
}

async function seedEnv({ failOverrides = false, maxQuota } = {}) {
  const db = createMockD1({ failOverrides });
  const r2 = createMemoryR2();
  const kv = createMemoryKv();
  const aliceToken = 'a'.repeat(64);
  const bobToken = 'b'.repeat(64);
  const aliceSession = `d1_${'x'.repeat(30)}`;

  db.davTokens.set('tok-alice', {
    id: 'tok-alice',
    user_id: 'u-alice',
    token_hash: await sha256Hex(aliceToken),
    label: 'MacBook Alice',
    created_at: new Date().toISOString(),
    last_used_at: null,
  });
  db.davTokens.set('tok-bob', {
    id: 'tok-bob',
    user_id: 'u-bob',
    token_hash: await sha256Hex(bobToken),
    label: 'PC Bob',
    created_at: new Date().toISOString(),
    last_used_at: new Date().toISOString(),
  });
  db.sessions.set(await sha256Hex(aliceSession), {
    id: 'sess-alice',
    user_id: 'u-alice',
    expires_at: '2099-01-01 00:00:00',
    restricted: 0,
  });

  return {
    env: {
      USER_DB: db,
      USER_FILES_BUCKET: r2,
      METADATA_KV: kv,
      ...(maxQuota ? { MAX_USER_STORAGE_BYTES: String(maxQuota) } : {}),
    },
    aliceAuth: `Basic ${btoa(`alice@enise.fr:${aliceToken}`)}`,
    bobAuth: `Basic ${btoa(`bob@enise.fr:${bobToken}`)}`,
    aliceSession,
  };
}

function makeDeps({ hfTree = {}, hfFiles = {} } = {}) {
  return {
    getTree: async (prefix) => hfTree[prefix] || [],
    getFile: async (_req, filePath) => {
      if (!(filePath in hfFiles)) return new Response('missing', { status: 404 });
      return new Response(hfFiles[filePath], { status: 200, headers: { 'Content-Type': 'text/plain' } });
    },
  };
}

test('OPTIONS répond avec DAV: 1, 2 sans authentification', async () => {
  clearDavAuthCache();
  const { env } = await seedEnv();
  const res = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/', { method: 'OPTIONS' }),
    new URL('https://docs.example.test/dav/'),
    env,
    makeDeps(),
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('DAV'), '1, 2');
  assert.match(res.headers.get('Allow'), /PROPFIND/);
  assert.match(res.headers.get('Allow'), /LOCK/);
});

test('PROPFIND sans Basic Auth renvoie 401 avec WWW-Authenticate', async () => {
  clearDavAuthCache();
  const { env } = await seedEnv();
  const res = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/', { method: 'PROPFIND' }),
    new URL('https://docs.example.test/dav/'),
    env,
    makeDeps(),
  );
  assert.equal(res.status, 401);
  assert.match(res.headers.get('WWW-Authenticate'), /Basic realm="ENISE Docs"/);
});

test('normalizeDavPath neutralise traversal et antislashs', () => {
  assert.equal(normalizeDavPath('GM/cours%201.pdf'), 'GM/cours 1.pdf');
  assert.equal(normalizeDavPath('GM/../secret'), null);
  assert.equal(normalizeDavPath('GM\\TD\\a.txt'), 'GM/TD/a.txt');
});

test('CRUD tokens WebDAV via session D1 + révocation immédiate', async () => {
  clearDavAuthCache();
  const { env, aliceSession } = await seedEnv();
  const cookie = `enise_session=${aliceSession}`;

  const createRes = await handleDavTokensRequest(
    new Request('https://docs.example.test/api/auth/dav-tokens', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Finder Bureau' }),
    }),
    new URL('https://docs.example.test/api/auth/dav-tokens'),
    env,
  );
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.token.length, 64);
  assert.equal(created.email, 'alice@enise.fr');

  const listRes = await handleDavTokensRequest(
    new Request('https://docs.example.test/api/auth/dav-tokens', {
      method: 'GET',
      headers: { Cookie: cookie },
    }),
    new URL('https://docs.example.test/api/auth/dav-tokens'),
    env,
  );
  assert.equal(listRes.status, 200);
  const listed = await listRes.json();
  assert.equal(listed.items.length, 2);

  // Use newly minted token
  const newAuth = `Basic ${btoa(`alice@enise.fr:${created.token}`)}`;
  const okRes = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/', {
      method: 'PROPFIND',
      headers: { Authorization: newAuth, Depth: '0' },
    }),
    new URL('https://docs.example.test/dav/'),
    env,
    makeDeps(),
  );
  assert.equal(okRes.status, 207);

  // Revoke and verify 401
  const delRes = await handleDavTokensRequest(
    new Request(`https://docs.example.test/api/auth/dav-tokens/${created.item.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    }),
    new URL(`https://docs.example.test/api/auth/dav-tokens/${created.item.id}`),
    env,
  );
  assert.equal(delRes.status, 200);

  const revokedRes = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/', {
      method: 'PROPFIND',
      headers: { Authorization: newAuth, Depth: '0' },
    }),
    new URL('https://docs.example.test/dav/'),
    env,
    makeDeps(),
  );
  assert.equal(revokedRes.status, 401);
});

test('Isolation deux-comptes (Alice vs Bob) + anti-XSS + HEAD Content-Length + Range', async () => {
  clearDavAuthCache();
  const { env, aliceAuth, bobAuth } = await seedEnv();
  const deps = makeDeps({ hfFiles: { 'GM/commun.txt': 'hf:commun' } });

  const putRes = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/xss.html', {
      method: 'PUT',
      headers: { Authorization: aliceAuth, 'Content-Type': 'text/html' },
      body: '<script>alert(1)</script>',
    }),
    new URL('https://docs.example.test/dav/GM/xss.html'),
    env,
    deps,
  );
  assert.equal(putRes.status, 201);

  // Bob ne voit ni ne lit le fichier d'Alice
  const bobGet = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/xss.html', {
      headers: { Authorization: bobAuth },
    }),
    new URL('https://docs.example.test/dav/GM/xss.html'),
    env,
    deps,
  );
  assert.equal(bobGet.status, 404);

  // Alice HEAD a Content-Length + en-têtes XSS
  const headRes = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/xss.html', {
      method: 'HEAD',
      headers: { Authorization: aliceAuth },
    }),
    new URL('https://docs.example.test/dav/GM/xss.html'),
    env,
    deps,
  );
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('Content-Length'), '25');
  assert.equal(headRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(headRes.headers.get('Content-Security-Policy'), 'sandbox');
  assert.match(headRes.headers.get('Content-Disposition'), /^attachment; filename="xss\.html"/);

  // Alice GET Range 206
  const rangeRes = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/xss.html', {
      headers: { Authorization: aliceAuth, Range: 'bytes=0-7' },
    }),
    new URL('https://docs.example.test/dav/GM/xss.html'),
    env,
    deps,
  );
  assert.equal(rangeRes.status, 206);
  assert.equal(await rangeRes.text(), '<script>');
  assert.equal(rangeRes.headers.get('Content-Range'), 'bytes 0-7/25');
});

test('PROPFIND fusionne HF commun + override + tombstone et masque .keep', async () => {
  clearDavAuthCache();
  const { env, aliceAuth } = await seedEnv();
  const deps = makeDeps({
    hfTree: {
      '': [{ path: 'GM', type: 'directory' }],
      GM: [
        { path: 'GM/a.pdf', type: 'file', size: 100, etag: 'hf-a' },
        { path: 'GM/supprime.pdf', type: 'file', size: 50, etag: 'hf-del' },
        { path: 'GM/commun.pdf', type: 'file', size: 200, etag: 'hf-c' },
      ],
    },
  });

  await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/a.pdf', {
      method: 'PUT',
      headers: { Authorization: aliceAuth, 'Content-Type': 'application/pdf' },
      body: 'modified-content',
    }),
    new URL('https://docs.example.test/dav/GM/a.pdf'),
    env,
    deps,
  );
  await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/supprime.pdf', {
      method: 'DELETE',
      headers: { Authorization: aliceAuth },
    }),
    new URL('https://docs.example.test/dav/GM/supprime.pdf'),
    env,
    deps,
  );
  await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/Perso', {
      method: 'MKCOL',
      headers: { Authorization: aliceAuth },
    }),
    new URL('https://docs.example.test/dav/GM/Perso'),
    env,
    deps,
  );

  const res = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/', {
      method: 'PROPFIND',
      headers: { Authorization: aliceAuth, Depth: '1' },
    }),
    new URL('https://docs.example.test/dav/GM/'),
    env,
    deps,
  );
  assert.equal(res.status, 207);
  const xml = await res.text();
  assert.match(xml, /<d:getcontentlength>16<\/d:getcontentlength>/);
  assert.doesNotMatch(xml, /supprime\.pdf/);
  assert.match(xml, /commun\.pdf/);
  assert.match(xml, /\/dav\/GM\/Perso\//);
  assert.doesNotMatch(xml, /\.keep/);
});

test('PUT dépassement de quota renvoie 507 Insufficient Storage', async () => {
  clearDavAuthCache();
  const { env, aliceAuth } = await seedEnv({ maxQuota: 10 });
  const res = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/big.bin', {
      method: 'PUT',
      headers: { Authorization: aliceAuth },
      body: '0123456789abcdef',
    }),
    new URL('https://docs.example.test/dav/GM/big.bin'),
    env,
    makeDeps(),
  );
  assert.equal(res.status, 507);
  assert.equal(env.USER_FILES_BUCKET.objects.size, 0);
});

test('PROPFIND et GET renvoient 503 si D1 échoue (fail-closed)', async () => {
  clearDavAuthCache();
  const { env, aliceAuth } = await seedEnv({ failOverrides: true });
  const deps = makeDeps({ hfFiles: { 'GM/commun.txt': 'hf:commun' } });

  const propRes = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/', {
      method: 'PROPFIND',
      headers: { Authorization: aliceAuth },
    }),
    new URL('https://docs.example.test/dav/GM/'),
    env,
    deps,
  );
  assert.equal(propRes.status, 503);
  assert.equal(propRes.headers.get('Retry-After'), '5');

  const getRes = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/commun.txt', {
      headers: { Authorization: aliceAuth },
    }),
    new URL('https://docs.example.test/dav/GM/commun.txt'),
    env,
    deps,
  );
  assert.equal(getRes.status, 503);
});

test('traversal .. renvoie 400 Bad Request', async () => {
  clearDavAuthCache();
  const { env, aliceAuth } = await seedEnv();
  const res = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/..%2fsecret', {
      method: 'PROPFIND',
      headers: { Authorization: aliceAuth },
    }),
    { pathname: '/dav/GM/../secret' },
    env,
    makeDeps(),
  );
  assert.equal(res.status, 400);
});

test('MOVE copie vers la destination puis crée tombstone sur la source HF', async () => {
  clearDavAuthCache();
  const { env, aliceAuth } = await seedEnv();
  const deps = makeDeps({
    hfFiles: { 'GM/source.txt': 'bonjour' },
    hfTree: { GM: [{ path: 'GM/source.txt', type: 'file', size: 7 }] },
  });

  const res = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/source.txt', {
      method: 'MOVE',
      headers: {
        Authorization: aliceAuth,
        Destination: 'https://docs.example.test/dav/GM/dest.txt',
      },
    }),
    new URL('https://docs.example.test/dav/GM/source.txt'),
    env,
    deps,
  );
  assert.equal(res.status, 201);

  const srcAfter = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/source.txt', { headers: { Authorization: aliceAuth } }),
    new URL('https://docs.example.test/dav/GM/source.txt'),
    env,
    deps,
  );
  assert.equal(srcAfter.status, 404);

  const dstAfter = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/dest.txt', { headers: { Authorization: aliceAuth } }),
    new URL('https://docs.example.test/dav/GM/dest.txt'),
    env,
    deps,
  );
  assert.equal(await dstAfter.text(), 'bonjour');
});

test('LOCK et UNLOCK appliquent un vrai verrou (423, If, 409) dans METADATA_KV', async () => {
  clearDavAuthCache();
  const { env, aliceAuth } = await seedEnv();

  const lockRes = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/a.docx', {
      method: 'LOCK',
      headers: { Authorization: aliceAuth },
    }),
    new URL('https://docs.example.test/dav/GM/a.docx'),
    env,
    makeDeps(),
  );
  assert.equal(lockRes.status, 200);
  const tokenHeader = lockRes.headers.get('Lock-Token');
  const token = tokenHeader.slice(1, -1);

  const secondLock = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/a.docx', {
      method: 'LOCK',
      headers: { Authorization: aliceAuth },
    }),
    new URL('https://docs.example.test/dav/GM/a.docx'),
    env,
    makeDeps(),
  );
  assert.equal(secondLock.status, 423);

  const blockedPut = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/a.docx', {
      method: 'PUT',
      headers: { Authorization: aliceAuth },
      body: 'nope',
    }),
    new URL('https://docs.example.test/dav/GM/a.docx'),
    env,
    makeDeps(),
  );
  assert.equal(blockedPut.status, 423);

  const allowedPut = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/a.docx', {
      method: 'PUT',
      headers: { Authorization: aliceAuth, If: `(<${token}>)` },
      body: 'ok',
    }),
    new URL('https://docs.example.test/dav/GM/a.docx'),
    env,
    makeDeps(),
  );
  assert.equal(allowedPut.status, 201);

  const badUnlock = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/a.docx', {
      method: 'UNLOCK',
      headers: { Authorization: aliceAuth, 'Lock-Token': '<opaquelocktoken:wrong>' },
    }),
    new URL('https://docs.example.test/dav/GM/a.docx'),
    env,
    makeDeps(),
  );
  assert.equal(badUnlock.status, 409);

  const unlockRes = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/a.docx', {
      method: 'UNLOCK',
      headers: { Authorization: aliceAuth, 'Lock-Token': tokenHeader },
    }),
    new URL('https://docs.example.test/dav/GM/a.docx'),
    env,
    makeDeps(),
  );
  assert.equal(unlockRes.status, 204);
  assert.equal(env.METADATA_KV.store.size, 0);
});

test('mergeOverlayDirectory ignore les fichiers supprimés et expose les dossiers virtuels', () => {
  const merged = mergeOverlayDirectory(
    [{ path: 'GM/a.pdf', type: 'file', size: 10 }],
    new Map([
      ['GM/a.pdf', { path: 'GM/a.pdf', action: 'deleted' }],
      ['GM/Notes/plan.md', { path: 'GM/Notes/plan.md', action: 'created', size: 42 }],
    ]),
    'GM',
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].path, 'GM/Notes');
  assert.equal(merged[0].isCollection, true);
});
