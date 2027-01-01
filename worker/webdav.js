/**
 * Serveur WebDAV RFC 4918 en mode Overlay (Copy-on-Write) par utilisateur.
 *
 * - Le bucket Hugging Face commun reste 100 % en lecture seule.
 * - Toutes les modifications, créations et suppressions sont isolées dans
 *   Appwrite (table `user_file_overrides` + Storage `user_files`) via GO_API_ORIGIN.
 * - Zéro stockage permanent sur l'appareil de l'utilisateur.
 */

const DAV_PREFIX = '/dav';
const AUTH_CACHE_TTL_MS = 60_000;
const LOCK_TTL_SECONDS = 900;
const KEEPER_FILE = '.keep';

const DAV_ALLOW_METHODS = 'OPTIONS, GET, HEAD, PROPFIND, PUT, DELETE, MKCOL, MOVE, LOCK, UNLOCK';

class OverridesUnavailableError extends Error {
  constructor(message = 'Service des modifications personnelles momentanément indisponible.') {
    super(message);
    this.name = 'OverridesUnavailableError';
  }
}

const ACTIVE_CONTENT_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/javascript',
  'application/javascript',
  'text/xml',
  'application/xml',
]);

const ACTIVE_EXTENSIONS = /\.(html?|xhtml|svgz?|m?js|xml)$/i;

function sanitizeAttachmentName(name) {
  let out = '';
  for (const ch of String(name || 'file')) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 32 || code === 127 || ch === '"' ? '_' : ch;
  }
  return out || 'file';
}

function applyOverrideSecurityHeaders(headers, contentType, relPath) {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', 'sandbox');
  const normalizedType = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (ACTIVE_CONTENT_TYPES.has(normalizedType) || ACTIVE_EXTENSIONS.test(String(relPath || ''))) {
    const safeName = sanitizeAttachmentName(baseName(String(relPath || 'file')));
    headers.set('Content-Disposition', `attachment; filename="${safeName}"`);
  }
}

// Cache mémoire court (par isolate) : clé = SHA-256(email:token), jamais le secret en clair.
const authCache = new Map();

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function encodeDavHref(relPath, isCollection = false) {
  const clean = normalizeDavPath(relPath);
  if (!clean) return `${DAV_PREFIX}/`;
  const encoded = clean
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return isCollection ? `${DAV_PREFIX}/${encoded}/` : `${DAV_PREFIX}/${encoded}`;
}

export function normalizeDavPath(rawPath) {
  let decoded = String(rawPath ?? '');
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    return null;
  }
  decoded = decoded.replace(/\\/g, '/').replace(/\0/g, '');
  const parts = decoded.split('/').filter(Boolean);
  const safe = [];
  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..') return null;
    safe.push(part);
  }
  return safe.join('/');
}

function extractDavPath(pathname) {
  if (pathname === DAV_PREFIX || pathname === `${DAV_PREFIX}/`) return '';
  if (!pathname.startsWith(`${DAV_PREFIX}/`)) return '';
  return normalizeDavPath(pathname.slice(DAV_PREFIX.length + 1));
}

function parentDir(relPath) {
  const idx = relPath.lastIndexOf('/');
  return idx === -1 ? '' : relPath.slice(0, idx);
}

function baseName(relPath) {
  const idx = relPath.lastIndexOf('/');
  return idx === -1 ? relPath : relPath.slice(idx + 1);
}

function goApiOrigin(env) {
  const origin = String(env?.GO_API_ORIGIN || '').trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(origin) ? origin : '';
}

function unauthorizedResponse() {
  return new Response('Authentification requise pour accéder à ENISE Docs.\n', {
    status: 401,
    headers: {
      'WWW-Authenticate': 'Basic realm="ENISE Docs"',
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function davOptionsResponse() {
  return new Response(null, {
    status: 204,
    headers: {
      DAV: '1, 2',
      Allow: DAV_ALLOW_METHODS,
      'MS-Author-Via': 'DAV',
      'Cache-Control': 'no-store',
    },
  });
}

function parseBasicAuth(header) {
  const value = String(header || '').trim();
  if (!value.toLowerCase().startsWith('basic ')) return null;
  try {
    const decoded = atob(value.slice(6).trim());
    const sep = decoded.indexOf(':');
    if (sep === -1) return null;
    const email = decoded.slice(0, sep).trim();
    const token = decoded.slice(sep + 1).trim();
    if (!token) return null;
    return { email, token, rawHeader: value };
  } catch {
    return null;
  }
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function authenticateDav(request, env, fetchFn = fetch) {
  const creds = parseBasicAuth(request.headers.get('Authorization'));
  if (!creds) return null;
  const origin = goApiOrigin(env);
  if (!origin) return null;

  const cacheKey = await sha256Hex(`${creds.email.toLowerCase()}:${creds.token}`);
  const cached = authCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { ...cached.user, authHeader: creds.rawHeader };
  }

  let response;
  try {
    response = await fetchFn(`${origin}/api/auth/verify-dav-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email: creds.email, token: creds.token }),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;

  const data = await response.json().catch(() => null);
  if (!data?.ok || !data?.userId) return null;

  const user = { userId: data.userId, email: data.email || creds.email, name: data.name || '' };
  authCache.set(cacheKey, { user, expiresAt: Date.now() + AUTH_CACHE_TTL_MS });
  if (authCache.size > 500) {
    const oldestKey = authCache.keys().next().value;
    if (oldestKey) authCache.delete(oldestKey);
  }
  return { ...user, authHeader: creds.rawHeader };
}

export function clearDavAuthCache() {
  authCache.clear();
}

async function fetchUserOverrides(env, authHeader, fetchFn = fetch) {
  const origin = goApiOrigin(env);
  if (!origin) throw new OverridesUnavailableError('GO_API_ORIGIN non configuré.');
  let response;
  try {
    response = await fetchFn(`${origin}/api/dav/overrides`, {
      method: 'GET',
      headers: { Authorization: authHeader, Accept: 'application/json' },
    });
  } catch {
    throw new OverridesUnavailableError();
  }
  if (!response.ok) {
    throw new OverridesUnavailableError(`Erreur overrides HTTP ${response.status}.`);
  }
  const data = await response.json().catch(() => null);
  if (!data || !Array.isArray(data.items)) {
    throw new OverridesUnavailableError('Réponse overrides invalide.');
  }
  return data.items;
}

function buildOverrideMap(overrides) {
  const map = new Map();
  for (const item of overrides || []) {
    const p = normalizeDavPath(item?.path);
    if (!p) continue;
    map.set(p, { ...item, path: p });
  }
  return map;
}

function buildPropfindEntry({ path, isCollection, size = 0, etag = '', contentType = '', lastModified = '' }) {
  const href = encodeDavHref(path, isCollection);
  const displayName = path ? baseName(path) : 'ENISE Docs';
  const modified = lastModified ? new Date(lastModified).toUTCString() : new Date().toUTCString();
  const safeEtag = etag ? `<d:getetag>${escapeXml(etag.startsWith('"') ? etag : `"${etag}"`)}</d:getetag>` : '';
  const resourceType = isCollection ? '<d:collection/>' : '';
  const fileProps = isCollection
    ? ''
    : `<d:getcontentlength>${Number(size) || 0}</d:getcontentlength><d:getcontenttype>${escapeXml(contentType || 'application/octet-stream')}</d:getcontenttype>`;

  return `<d:response>
  <d:href>${escapeXml(href)}</d:href>
  <d:propstat>
    <d:prop>
      <d:displayname>${escapeXml(displayName)}</d:displayname>
      <d:resourcetype>${resourceType}</d:resourcetype>
      <d:getlastmodified>${escapeXml(modified)}</d:getlastmodified>
      ${safeEtag}
      ${fileProps}
    </d:prop>
    <d:status>HTTP/1.1 200 OK</d:status>
  </d:propstat>
</d:response>`;
}

/**
 * Fusionne les éléments directs d'un dossier HF avec les overrides personnels.
 */
export function mergeOverlayDirectory(hfItems, overrideMap, dirPath) {
  const cleanDir = normalizeDavPath(dirPath);
  const prefix = cleanDir ? `${cleanDir}/` : '';
  const entries = new Map();

  for (const item of hfItems || []) {
    const itemPath = normalizeDavPath(item?.path);
    if (!itemPath) continue;
    const isDir = item?.type === 'directory' || item?.type === 'folder';
    const override = overrideMap.get(itemPath);
    if (override?.action === 'deleted') continue;

    entries.set(itemPath, {
      path: itemPath,
      isCollection: isDir,
      size: override?.action === 'override' ? Number(override.size || 0) : Number(item?.size || 0),
      etag: override?.action === 'override' ? override.etag || '' : item?.etag || item?.oid || '',
      contentType: override?.action === 'override' ? override.contentType || '' : '',
      lastModified: override?.action === 'override' ? override.updatedAt || '' : item?.mtime || item?.lastModified || '',
    });
  }

  for (const [ovrPath, ovr] of overrideMap.entries()) {
    if (ovr.action === 'deleted') continue;
    if (prefix && !ovrPath.startsWith(prefix)) continue;
    const rest = prefix ? ovrPath.slice(prefix.length) : ovrPath;
    if (!rest) continue;

    const slashIdx = rest.indexOf('/');
    if (slashIdx !== -1) {
      const subDirName = rest.slice(0, slashIdx);
      const subDirPath = `${prefix}${subDirName}`;
      if (!entries.has(subDirPath)) {
        entries.set(subDirPath, {
          path: subDirPath,
          isCollection: true,
          size: 0,
          etag: '',
          contentType: '',
          lastModified: ovr.updatedAt || '',
        });
      }
      continue;
    }

    if (rest === KEEPER_FILE) continue;

    entries.set(ovrPath, {
      path: ovrPath,
      isCollection: false,
      size: Number(ovr.size || 0),
      etag: ovr.etag || '',
      contentType: ovr.contentType || 'application/octet-stream',
      lastModified: ovr.updatedAt || '',
    });
  }

  return Array.from(entries.values());
}

function hasVirtualChildren(overrideMap, dirPath) {
  const cleanDir = normalizeDavPath(dirPath);
  const prefix = cleanDir ? `${cleanDir}/` : '';
  for (const [ovrPath, ovr] of overrideMap.entries()) {
    if (ovr.action === 'deleted') continue;
    if (!prefix || ovrPath.startsWith(prefix)) return true;
  }
  return false;
}

async function handlePropfind(relPath, depthHeader, env, user, deps) {
  const overrides = await fetchUserOverrides(env, user.authHeader, deps.fetchFn);
  const overrideMap = buildOverrideMap(overrides);
  const directOverride = relPath ? overrideMap.get(relPath) : null;

  if (directOverride?.action === 'deleted') {
    return new Response('Introuvable', { status: 404 });
  }

  const depth = String(depthHeader ?? '1').trim();
  const isRoot = relPath === '';
  let isCollection = isRoot;
  let selfEntry = null;
  let hfChildren = [];

  if (!isRoot && directOverride && directOverride.action !== 'deleted') {
    selfEntry = {
      path: relPath,
      isCollection: false,
      size: Number(directOverride.size || 0),
      etag: directOverride.etag || '',
      contentType: directOverride.contentType || 'application/octet-stream',
      lastModified: directOverride.updatedAt || '',
    };
  } else if (isRoot) {
    selfEntry = { path: '', isCollection: true };
    if (depth !== '0') {
      hfChildren = await deps.getTree('', env).catch(() => []);
    }
  } else {
    const parentItems = await deps.getTree(parentDir(relPath), env).catch(() => []);
    const matched = parentItems.find((item) => normalizeDavPath(item?.path) === relPath);
    if (matched) {
      isCollection = matched.type === 'directory' || matched.type === 'folder';
      selfEntry = {
        path: relPath,
        isCollection,
        size: Number(matched.size || 0),
        etag: matched.etag || matched.oid || '',
        lastModified: matched.mtime || matched.lastModified || '',
      };
      if (isCollection && depth !== '0') {
        hfChildren = await deps.getTree(relPath, env).catch(() => []);
      }
    } else if (hasVirtualChildren(overrideMap, relPath)) {
      isCollection = true;
      selfEntry = { path: relPath, isCollection: true };
    } else {
      return new Response('Introuvable', { status: 404 });
    }
  }

  const responses = [buildPropfindEntry(selfEntry)];
  if (isCollection && depth !== '0') {
    const merged = mergeOverlayDirectory(hfChildren, overrideMap, relPath);
    for (const entry of merged) {
      responses.push(buildPropfindEntry(entry));
    }
  }

  const xml = `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus xmlns:d="DAV:">\n${responses.join('\n')}\n</d:multistatus>`;
  return new Response(xml, {
    status: 207,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

async function handleGetOrHead(request, relPath, env, user, deps) {
  if (!relPath) {
    return new Response(null, { status: request.method === 'HEAD' ? 200 : 200 });
  }
  const overrides = await fetchUserOverrides(env, user.authHeader, deps.fetchFn);
  const overrideMap = buildOverrideMap(overrides);
  const override = overrideMap.get(relPath);

  if (override?.action === 'deleted') {
    return new Response('Introuvable', { status: 404 });
  }

  if (override && override.action !== 'deleted') {
    const origin = goApiOrigin(env);
    const target = `${origin}/api/dav/override/content?path=${encodeURIComponent(relPath)}`;
    const headers = new Headers({ Authorization: user.authHeader });
    const range = request.headers.get('Range');
    if (range) headers.set('Range', range);
    const res = await deps.fetchFn(target, { method: request.method, headers });
    const outHeaders = new Headers(res.headers);
    outHeaders.set('Cache-Control', 'no-store');
    applyOverrideSecurityHeaders(outHeaders, outHeaders.get('Content-Type') || override.contentType, relPath);
    return new Response(request.method === 'HEAD' ? null : res.body, {
      status: res.status,
      headers: outHeaders,
    });
  }

  return await deps.getFile(request, relPath, env);
}

async function hfEntryExists(relPath, env, deps) {
  const parentItems = await deps.getTree(parentDir(relPath), env).catch(() => []);
  return parentItems.some((item) => normalizeDavPath(item?.path) === relPath);
}

async function handlePut(request, relPath, env, user, deps) {
  if (!relPath) return new Response('Chemin invalide', { status: 400 });
  if (!(await checkLockAuthorized(env, user, relPath, request.headers.get('If')))) {
    return new Response('Ressource verrouillée', { status: 423 });
  }
  const origin = goApiOrigin(env);
  if (!origin) return new Response('Stockage personnel non configuré', { status: 503 });

  const existsInHf = await hfEntryExists(relPath, env, deps);
  const action = existsInHf ? 'override' : 'created';
  const target = `${origin}/api/dav/override?path=${encodeURIComponent(relPath)}&action=${action}`;
  const contentType = request.headers.get('Content-Type') || 'application/octet-stream';

  const init = {
    method: 'PUT',
    headers: {
      Authorization: user.authHeader,
      'Content-Type': contentType,
    },
    body: request.body,
    duplex: 'half',
  };
  const upstream = await deps.fetchFn(target, init);
  if (!upstream.ok) {
    const msg = await upstream.text().catch(() => 'Erreur de sauvegarde.');
    return new Response(msg, { status: upstream.status, headers: { 'Cache-Control': 'no-store' } });
  }
  return new Response(null, { status: upstream.status === 200 ? 204 : 201 });
}

async function handleMkcol(relPath, env, user, deps) {
  if (!relPath) return new Response('Chemin invalide', { status: 400 });
  const origin = goApiOrigin(env);
  if (!origin) return new Response('Stockage personnel non configuré', { status: 503 });

  const markerPath = `${relPath}/${KEEPER_FILE}`;
  const target = `${origin}/api/dav/override?path=${encodeURIComponent(markerPath)}&action=created`;
  const upstream = await deps.fetchFn(target, {
    method: 'PUT',
    headers: {
      Authorization: user.authHeader,
      'Content-Type': 'application/octet-stream',
    },
    body: new Uint8Array(0),
  });
  if (!upstream.ok) {
    return new Response('Impossible de créer le dossier', { status: upstream.status });
  }
  return new Response(null, { status: 201 });
}

async function handleDelete(request, relPath, env, user, deps) {
  if (!relPath) return new Response('Chemin invalide', { status: 400 });
  if (!(await checkLockAuthorized(env, user, relPath, request.headers.get('If')))) {
    return new Response('Ressource verrouillée', { status: 423 });
  }
  const origin = goApiOrigin(env);
  if (!origin) return new Response('Stockage personnel non configuré', { status: 503 });

  const existsInHf = await hfEntryExists(relPath, env, deps);
  const target = `${origin}/api/dav/override?path=${encodeURIComponent(relPath)}${existsInHf ? '&tombstone=1' : ''}`;
  const upstream = await deps.fetchFn(target, {
    method: 'DELETE',
    headers: { Authorization: user.authHeader },
  });
  if (!upstream.ok) {
    return new Response('Suppression refusée', { status: upstream.status });
  }
  return new Response(null, { status: 204 });
}

async function handleMove(request, relPath, env, user, deps) {
  const destinationHeader = request.headers.get('Destination');
  if (!destinationHeader || !relPath) return new Response('Destination manquante', { status: 400 });

  let destPath = null;
  try {
    const destUrl = new URL(destinationHeader, request.url);
    destPath = extractDavPath(destUrl.pathname);
  } catch {
    return new Response('Destination invalide', { status: 400 });
  }
  if (!destPath) return new Response('Destination invalide', { status: 400 });
  if (destPath === relPath) return new Response(null, { status: 204 });

  const ifHeader = request.headers.get('If');
  if (
    !(await checkLockAuthorized(env, user, relPath, ifHeader)) ||
    !(await checkLockAuthorized(env, user, destPath, ifHeader))
  ) {
    return new Response('Ressource verrouillée', { status: 423 });
  }

  const sourceRes = await handleGetOrHead(
    new Request(request.url, { method: 'GET', headers: request.headers }),
    relPath,
    env,
    user,
    deps,
  );
  if (!sourceRes.ok) return new Response('Source introuvable', { status: 404 });

  const putHeaders = {
    Authorization: user.authHeader,
    'Content-Type': sourceRes.headers.get('Content-Type') || 'application/octet-stream',
  };
  if (ifHeader) putHeaders.If = ifHeader;
  const putRes = await handlePut(
    new Request(request.url, {
      method: 'PUT',
      headers: putHeaders,
      body: sourceRes.body,
      duplex: 'half',
    }),
    destPath,
    env,
    user,
    deps,
  );
  if (!putRes.ok) return putRes;

  await handleDelete(request, relPath, env, user, deps);
  return new Response(null, { status: 201 });
}

async function readActiveLock(env, user, relPath) {
  if (!env?.METADATA_KV?.get) return null;
  const lockKey = `davlock:${await sha256Hex(`${user.userId}:${relPath}`)}`;
  const raw = await env.METADATA_KV.get(lockKey);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed?.token ? { lockKey, ...parsed } : null;
  } catch {
    return null;
  }
}

function headerContainsToken(headerValue, token) {
  const value = String(headerValue || '');
  return Boolean(token) && value.includes(token);
}

async function checkLockAuthorized(env, user, relPath, ifHeader) {
  const active = await readActiveLock(env, user, relPath);
  if (!active) return true;
  return headerContainsToken(ifHeader, active.token);
}

async function handleLock(request, relPath, env, user) {
  const existing = await readActiveLock(env, user, relPath);
  if (existing && !headerContainsToken(request.headers.get('If'), existing.token)) {
    return new Response('Ressource déjà verrouillée', { status: 423 });
  }
  const token = existing?.token || `opaquelocktoken:${crypto.randomUUID()}`;
  const lockKey = existing?.lockKey || `davlock:${await sha256Hex(`${user.userId}:${relPath}`)}`;
  if (env?.METADATA_KV?.put) {
    await env.METADATA_KV.put(
      lockKey,
      JSON.stringify({ token, userId: user.userId, path: relPath }),
      { expirationTtl: LOCK_TTL_SECONDS },
    );
  }
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:prop xmlns:d="DAV:">
  <d:lockdiscovery>
    <d:activelock>
      <d:locktype><d:write/></d:locktype>
      <d:lockscope><d:exclusive/></d:lockscope>
      <d:depth>0</d:depth>
      <d:owner><d:href>${escapeXml(user.email)}</d:href></d:owner>
      <d:timeout>Second-${LOCK_TTL_SECONDS}</d:timeout>
      <d:locktoken><d:href>${escapeXml(token)}</d:href></d:locktoken>
      <d:lockroot><d:href>${escapeXml(encodeDavHref(relPath, false))}</d:href></d:lockroot>
    </d:activelock>
  </d:lockdiscovery>
</d:prop>`;
  return new Response(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Lock-Token': `<${token}>`,
      'Cache-Control': 'no-store',
    },
  });
}

async function handleUnlock(request, relPath, env, user) {
  const active = await readActiveLock(env, user, relPath);
  if (!active) return new Response(null, { status: 204 });
  const provided = String(request.headers.get('Lock-Token') || '').replace(/^<|>$/g, '').trim();
  if (!provided || provided !== active.token) {
    return new Response('Lock-Token invalide ou manquant', { status: 409 });
  }
  if (env?.METADATA_KV?.delete) {
    await env.METADATA_KV.delete(active.lockKey);
  }
  return new Response(null, { status: 204 });
}

export async function handleWebDavRequest(request, url, env, deps = {}) {
  const resolvedDeps = {
    fetchFn: deps.fetchFn || fetch,
    getTree: deps.getTree || (async () => []),
    getFile: deps.getFile || (async () => new Response('Introuvable', { status: 404 })),
  };

  if (request.method === 'OPTIONS') {
    return davOptionsResponse();
  }

  const user = await authenticateDav(request, env, resolvedDeps.fetchFn);
  if (!user) {
    return unauthorizedResponse();
  }

  const relPath = extractDavPath(url.pathname);
  if (relPath === null) {
    return new Response('Chemin invalide', { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }

  try {
    switch (request.method) {
      case 'PROPFIND':
        return await handlePropfind(relPath, request.headers.get('Depth'), env, user, resolvedDeps);
      case 'GET':
      case 'HEAD':
        return await handleGetOrHead(request, relPath, env, user, resolvedDeps);
      case 'PUT':
        return await handlePut(request, relPath, env, user, resolvedDeps);
      case 'MKCOL':
        return await handleMkcol(relPath, env, user, resolvedDeps);
      case 'DELETE':
        return await handleDelete(request, relPath, env, user, resolvedDeps);
      case 'MOVE':
        return await handleMove(request, relPath, env, user, resolvedDeps);
      case 'LOCK':
        return await handleLock(request, relPath, env, user);
      case 'UNLOCK':
        return await handleUnlock(request, relPath, env, user);
      default:
        return new Response('Méthode WebDAV non supportée', {
          status: 405,
          headers: { Allow: DAV_ALLOW_METHODS },
        });
    }
  } catch (error) {
    if (error instanceof OverridesUnavailableError) {
      return new Response('Service des modifications personnelles momentanément indisponible.\n', {
        status: 503,
        headers: {
          'Retry-After': '5',
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }
    throw error;
  }
}
