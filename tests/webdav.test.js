import assert from 'node:assert/strict';
import test from 'node:test';

import { clearDavAuthCache, handleWebDavRequest, mergeOverlayDirectory, normalizeDavPath } from '../worker/webdav.js';

const BASIC_AUTH = `Basic ${btoa('alice@enise.fr:tok_test_123456789012345678901234567890')}`;
const ENV = {
  GO_API_ORIGIN: 'https://go.example.test',
  METADATA_KV: createMemoryKv(),
};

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

function makeDeps({ overrides = [], hfTree = {}, hfFiles = {}, onFetch } = {}) {
  const fetchFn = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (onFetch) {
      const handled = await onFetch(url, init);
      if (handled) return handled;
    }
    if (url.endsWith('/api/auth/verify-dav-token')) {
      const body = JSON.parse(init.body || '{}');
      if (body.token === 'tok_test_123456789012345678901234567890') {
        return new Response(
          JSON.stringify({ ok: true, userId: 'u-alice', email: 'alice@enise.fr', name: 'Alice' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ error: 'invalid' }), { status: 401 });
    }
    if (url.endsWith('/api/dav/overrides')) {
      return new Response(JSON.stringify({ ok: true, items: overrides }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/api/dav/override/content')) {
      const u = new URL(url);
      const p = u.searchParams.get('path');
      return new Response(`overlay:${p}`, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      });
    }
    return new Response('not mocked', { status: 404 });
  };
  return {
    fetchFn,
    getTree: async (prefix) => hfTree[prefix] || [],
    getFile: async (_req, filePath) => {
      if (!(filePath in hfFiles)) return new Response('missing', { status: 404 });
      return new Response(hfFiles[filePath], { status: 200, headers: { 'Content-Type': 'text/plain' } });
    },
  };
}

test('OPTIONS répond avec DAV: 1, 2 sans authentification', async () => {
  clearDavAuthCache();
  const res = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/', { method: 'OPTIONS' }),
    new URL('https://docs.example.test/dav/'),
    ENV,
    makeDeps(),
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('DAV'), '1, 2');
  assert.match(res.headers.get('Allow'), /PROPFIND/);
  assert.match(res.headers.get('Allow'), /LOCK/);
});

test('PROPFIND sans Basic Auth renvoie 401 avec WWW-Authenticate', async () => {
  clearDavAuthCache();
  const res = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/', { method: 'PROPFIND' }),
    new URL('https://docs.example.test/dav/'),
    ENV,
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

test('PROPFIND fusionne HF commun + override + created et masque tombstone deleted', async () => {
  clearDavAuthCache();
  const deps = makeDeps({
    hfTree: {
      '': [{ path: 'GM', type: 'directory' }],
      GM: [
        { path: 'GM/a.pdf', type: 'file', size: 100, etag: 'hf-a' },
        { path: 'GM/supprime.pdf', type: 'file', size: 50, etag: 'hf-del' },
        { path: 'GM/commun.pdf', type: 'file', size: 200, etag: 'hf-c' },
      ],
    },
    overrides: [
      { path: 'GM/a.pdf', action: 'override', size: 999, etag: 'ovr-a', contentType: 'application/pdf' },
      { path: 'GM/supprime.pdf', action: 'deleted' },
      { path: 'GM/note<1>&.txt', action: 'created', size: 12, etag: 'new-1', contentType: 'text/plain' },
      { path: 'GM/Perso/.keep', action: 'created', size: 0, etag: 'k' },
    ],
  });
  const res = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/', {
      method: 'PROPFIND',
      headers: { Authorization: BASIC_AUTH, Depth: '1' },
    }),
    new URL('https://docs.example.test/dav/GM/'),
    ENV,
    deps,
  );
  assert.equal(res.status, 207);
  const xml = await res.text();
  assert.match(xml, /<d:getcontentlength>999<\/d:getcontentlength>/);
  assert.match(xml, /<d:getetag>&quot;ovr-a&quot;<\/d:getetag>/);
  assert.doesNotMatch(xml, /supprime\.pdf/);
  assert.match(xml, /commun\.pdf/);
  assert.match(xml, /note&lt;1&gt;&amp;\.txt/);
  assert.match(xml, /\/dav\/GM\/Perso\//);
  assert.doesNotMatch(xml, /\.keep/);
});

test('GET sert override depuis Appwrite, 404 pour tombstone, sinon fallback HF', async () => {
  clearDavAuthCache();
  const deps = makeDeps({
    hfFiles: { 'GM/commun.txt': 'hf:commun', 'GM/a.txt': 'hf:old' },
    overrides: [
      { path: 'GM/a.txt', action: 'override', size: 10 },
      { path: 'GM/gone.txt', action: 'deleted' },
    ],
  });
  const r1 = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/a.txt', { headers: { Authorization: BASIC_AUTH } }),
    new URL('https://docs.example.test/dav/GM/a.txt'),
    ENV,
    deps,
  );
  assert.equal(await r1.text(), 'overlay:GM/a.txt');

  const r2 = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/gone.txt', { headers: { Authorization: BASIC_AUTH } }),
    new URL('https://docs.example.test/dav/GM/gone.txt'),
    ENV,
    deps,
  );
  assert.equal(r2.status, 404);

  const r3 = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/commun.txt', { headers: { Authorization: BASIC_AUTH } }),
    new URL('https://docs.example.test/dav/GM/commun.txt'),
    ENV,
    deps,
  );
  assert.equal(await r3.text(), 'hf:commun');
});

test('PUT envoie override ou created vers Go API sans écrire dans HF', async () => {
  clearDavAuthCache();
  const calls = [];
  const deps = makeDeps({
    hfTree: { GM: [{ path: 'GM/existant.txt', type: 'file' }] },
    onFetch: async (url, init) => {
      if (url.includes('/api/dav/override?')) {
        calls.push({ url, method: init.method });
        return new Response(JSON.stringify({ ok: true }), { status: 201 });
      }
      return null;
    },
  });

  const r1 = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/existant.txt', {
      method: 'PUT',
      headers: { Authorization: BASIC_AUTH, 'Content-Type': 'text/plain' },
      body: 'modif',
    }),
    new URL('https://docs.example.test/dav/GM/existant.txt'),
    ENV,
    deps,
  );
  assert.equal(r1.status, 201);
  assert.match(calls[0].url, /action=override/);

  const r2 = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/nouveau.txt', {
      method: 'PUT',
      headers: { Authorization: BASIC_AUTH, 'Content-Type': 'text/plain' },
      body: 'new',
    }),
    new URL('https://docs.example.test/dav/GM/nouveau.txt'),
    ENV,
    deps,
  );
  assert.equal(r2.status, 201);
  assert.match(calls[1].url, /action=created/);
});

test('DELETE crée un tombstone pour un fichier HF commun et supprime sinon', async () => {
  clearDavAuthCache();
  const calls = [];
  const deps = makeDeps({
    hfTree: { GM: [{ path: 'GM/commun.pdf', type: 'file' }] },
    onFetch: async (url, init) => {
      if (url.includes('/api/dav/override?')) {
        calls.push({ url, method: init.method });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return null;
    },
  });

  const r1 = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/commun.pdf', {
      method: 'DELETE',
      headers: { Authorization: BASIC_AUTH },
    }),
    new URL('https://docs.example.test/dav/GM/commun.pdf'),
    ENV,
    deps,
  );
  assert.equal(r1.status, 204);
  assert.match(calls[0].url, /tombstone=1/);

  const r2 = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/perso.txt', {
      method: 'DELETE',
      headers: { Authorization: BASIC_AUTH },
    }),
    new URL('https://docs.example.test/dav/GM/perso.txt'),
    ENV,
    deps,
  );
  assert.equal(r2.status, 204);
  assert.doesNotMatch(calls[1].url, /tombstone=1/);
});

test('LOCK et UNLOCK appliquent un vrai verrou (423, If, 409) dans METADATA_KV', async () => {
  clearDavAuthCache();
  const env = { ...ENV, METADATA_KV: createMemoryKv() };
  const deps = makeDeps({
    onFetch: async (url) => {
      if (url.includes('/api/dav/override?')) {
        return new Response(JSON.stringify({ ok: true }), { status: 201 });
      }
      return null;
    },
  });

  const lockRes = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/a.docx', {
      method: 'LOCK',
      headers: { Authorization: BASIC_AUTH },
    }),
    new URL('https://docs.example.test/dav/GM/a.docx'),
    env,
    deps,
  );
  assert.equal(lockRes.status, 200);
  const tokenHeader = lockRes.headers.get('Lock-Token');
  assert.match(tokenHeader, /^<opaquelocktoken:/);
  const token = tokenHeader.slice(1, -1);
  assert.equal(env.METADATA_KV.store.size, 1);

  // Second LOCK sans If → 423 Locked
  const secondLock = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/a.docx', {
      method: 'LOCK',
      headers: { Authorization: BASIC_AUTH },
    }),
    new URL('https://docs.example.test/dav/GM/a.docx'),
    env,
    deps,
  );
  assert.equal(secondLock.status, 423);

  // PUT sans If → 423 Locked
  const blockedPut = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/a.docx', {
      method: 'PUT',
      headers: { Authorization: BASIC_AUTH },
      body: 'nope',
    }),
    new URL('https://docs.example.test/dav/GM/a.docx'),
    env,
    deps,
  );
  assert.equal(blockedPut.status, 423);

  // PUT avec If contenant le token → OK
  const allowedPut = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/a.docx', {
      method: 'PUT',
      headers: { Authorization: BASIC_AUTH, If: `(<${token}>)` },
      body: 'ok',
    }),
    new URL('https://docs.example.test/dav/GM/a.docx'),
    env,
    deps,
  );
  assert.equal(allowedPut.status, 201);

  // UNLOCK avec mauvais token → 409 Conflict
  const badUnlock = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/a.docx', {
      method: 'UNLOCK',
      headers: { Authorization: BASIC_AUTH, 'Lock-Token': '<opaquelocktoken:wrong>' },
    }),
    new URL('https://docs.example.test/dav/GM/a.docx'),
    env,
    deps,
  );
  assert.equal(badUnlock.status, 409);
  assert.equal(env.METADATA_KV.store.size, 1);

  // UNLOCK avec le bon token → 204
  const unlockRes = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/a.docx', {
      method: 'UNLOCK',
      headers: { Authorization: BASIC_AUTH, 'Lock-Token': tokenHeader },
    }),
    new URL('https://docs.example.test/dav/GM/a.docx'),
    env,
    deps,
  );
  assert.equal(unlockRes.status, 204);
  assert.equal(env.METADATA_KV.store.size, 0);
});

test('PROPFIND et GET renvoient 503 si le service overrides est indisponible (fail-closed)', async () => {
  clearDavAuthCache();
  const deps = makeDeps({
    hfFiles: { 'GM/commun.txt': 'hf:commun' },
    onFetch: async (url) => {
      if (url.endsWith('/api/dav/overrides')) {
        return new Response('boom', { status: 500 });
      }
      return null;
    },
  });

  const propRes = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/', {
      method: 'PROPFIND',
      headers: { Authorization: BASIC_AUTH },
    }),
    new URL('https://docs.example.test/dav/GM/'),
    ENV,
    deps,
  );
  assert.equal(propRes.status, 503);
  assert.equal(propRes.headers.get('Retry-After'), '5');

  const getRes = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/commun.txt', {
      headers: { Authorization: BASIC_AUTH },
    }),
    new URL('https://docs.example.test/dav/GM/commun.txt'),
    ENV,
    deps,
  );
  assert.equal(getRes.status, 503);
});

test('traversal .. renvoie 400 Bad Request au lieu de lister la racine', async () => {
  clearDavAuthCache();
  const res = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/..%2fsecret', {
      method: 'PROPFIND',
      headers: { Authorization: BASIC_AUTH },
    }),
    { pathname: '/dav/GM/../secret' },
    ENV,
    makeDeps(),
  );
  assert.equal(res.status, 400);
});

test('GET d’un override ajoute nosniff, CSP sandbox et attachment pour HTML/SVG', async () => {
  clearDavAuthCache();
  const deps = makeDeps({
    overrides: [{ path: 'GM/xss.html', action: 'created', contentType: 'text/html', size: 12 }],
    onFetch: async (url) => {
      if (url.includes('/api/dav/override/content')) {
        return new Response('<script>alert(1)</script>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      return null;
    },
  });
  const res = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/xss.html', {
      headers: { Authorization: BASIC_AUTH },
    }),
    new URL('https://docs.example.test/dav/GM/xss.html'),
    ENV,
    deps,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(res.headers.get('Content-Security-Policy'), 'sandbox');
  assert.match(res.headers.get('Content-Disposition'), /^attachment; filename="xss\.html"/);
});

test('GET transmet l’en-tête Range vers l’override', async () => {
  clearDavAuthCache();
  let seenRange = '';
  const deps = makeDeps({
    overrides: [{ path: 'GM/doc.pdf', action: 'override', contentType: 'application/pdf', size: 100 }],
    onFetch: async (url, init) => {
      if (url.includes('/api/dav/override/content')) {
        seenRange = new Headers(init.headers).get('Range') || '';
        return new Response('part', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-3/100', 'Content-Type': 'application/pdf' },
        });
      }
      return null;
    },
  });
  const res = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/doc.pdf', {
      headers: { Authorization: BASIC_AUTH, Range: 'bytes=0-3' },
    }),
    new URL('https://docs.example.test/dav/GM/doc.pdf'),
    ENV,
    deps,
  );
  assert.equal(res.status, 206);
  assert.equal(seenRange, 'bytes=0-3');
});

test('MOVE copie la source vers la destination puis supprime la source', async () => {
  clearDavAuthCache();
  const actions = [];
  const deps = makeDeps({
    hfFiles: { 'GM/source.txt': 'bonjour' },
    hfTree: { GM: [{ path: 'GM/source.txt', type: 'file' }] },
    onFetch: async (url, init) => {
      if (url.includes('/api/dav/override?')) {
        actions.push(`${init.method}:${url}`);
        return new Response(JSON.stringify({ ok: true }), { status: init.method === 'PUT' ? 201 : 200 });
      }
      return null;
    },
  });
  const res = await handleWebDavRequest(
    new Request('https://docs.example.test/dav/GM/source.txt', {
      method: 'MOVE',
      headers: {
        Authorization: BASIC_AUTH,
        Destination: 'https://docs.example.test/dav/GM/dest.txt',
      },
    }),
    new URL('https://docs.example.test/dav/GM/source.txt'),
    ENV,
    deps,
  );
  assert.equal(res.status, 201);
  assert.equal(actions.length, 2);
  assert.match(actions[0], /^PUT:.*dest\.txt/);
  assert.match(actions[1], /^DELETE:.*source\.txt.*tombstone=1/);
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
