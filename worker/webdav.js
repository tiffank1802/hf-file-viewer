/**
 * Serveur WebDAV RFC 4918 en mode Overlay (Copy-on-Write) 100 % Cloudflare.
 *
 * - Le bucket Hugging Face commun (`ktongue/ENISE-SITE`) reste 100 % lecture seule.
 * - Les tokens (`dav_tokens`) et les métadonnées/tombstones (`user_file_overrides`)
 *   vivent dans Cloudflare D1 (`env.USER_DB`).
 * - Les binaires modifiés/créés par utilisateur vivent dans Cloudflare R2
 *   (`env.USER_FILES_BUCKET`), isolés sous `<user_id>/<storage_key>`.
 * - Zéro stockage permanent sur l'appareil de l'utilisateur.
 */

import { resolveD1SessionUserId } from './auth.js';

const DAV_PREFIX = '/dav';
const AUTH_CACHE_TTL_MS = 60_000;
const LAST_USED_THROTTLE_MS = 15 * 60_000;
const LOCK_TTL_SECONDS = 900;
const KEEPER_FILE = '.keep';
const MAX_SINGLE_FILE_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_USER_STORAGE_BYTES = 500 * 1024 * 1024;
const SESSION_COOKIE_NAME = 'enise_session';

const DAV_ALLOW_METHODS = 'OPTIONS, GET, HEAD, PROPFIND, PUT, DELETE, MKCOL, MOVE, LOCK, UNLOCK';

// Cache mémoire court (par isolate) : clé = SHA-256(email:token), jamais le secret en clair.
const authCache = new Map();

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

function maxUserStorageBytes(env) {
  const raw = Number(env?.MAX_USER_STORAGE_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_USER_STORAGE_BYTES;
}

function jsonReply(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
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
    return { email, token };
  } catch {
    return null;
  }
}

function readSessionCookie(request) {
  const header = String(request.headers.get('Cookie') || '');
  if (!header) return '';
  const values = [];
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (name === SESSION_COOKIE_NAME) {
      values.push(part.slice(idx + 1).trim());
    }
  }
  return values.length === 1 ? values[0] : '';
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function sha256BytesHex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
}

function generateTokenSecret() {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  return Array.from(buf)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function clearDavAuthCache() {
  authCache.clear();
}

/**
 * Gère GET / POST / DELETE /api/auth/dav-tokens* directement sur Cloudflare D1.
 */
export async function handleDavTokensRequest(request, url, env) {
  const db = env?.USER_DB;
  if (!db) {
    return jsonReply({ ok: true, enabled: false, items: [] }, 200);
  }

  const secret = readSessionCookie(request);
  if (!secret) {
    return jsonReply({ error: 'Connecte-toi pour gérer tes accès explorateur.' }, 401);
  }
  const userId = await resolveD1SessionUserId(db, secret);
  if (!userId) {
    return jsonReply({ error: 'Session expirée. Reconnecte-toi.' }, 401);
  }

  const method = request.method.toUpperCase();
  if (url.pathname === '/api/auth/dav-tokens') {
    if (method === 'GET') {
      try {
        const res = await db
          .prepare('SELECT id, label, created_at, last_used_at FROM dav_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT 100')
          .bind(userId)
          .all();
        const items = (res?.results || []).map((row) => ({
          id: row.id,
          label: row.label,
          createdAt: row.created_at,
          lastUsedAt: row.last_used_at || '',
        }));
        return jsonReply({ ok: true, enabled: true, items }, 200);
      } catch {
        return jsonReply({ error: 'Impossible de charger vos accès.' }, 503);
      }
    }

    if (method === 'POST') {
      let label = 'Explorateur de fichiers';
      try {
        const body = await request.json();
        const raw = String(body?.label || '').trim();
        if (raw) label = raw.slice(0, 80);
      } catch {
        // Corps vide accepté
      }
      const id = crypto.randomUUID();
      const plainToken = generateTokenSecret();
      const tokenHash = await sha256Hex(plainToken);
      const createdAt = new Date().toISOString();
      try {
        await db
          .prepare('INSERT INTO dav_tokens (id, user_id, token_hash, label, created_at) VALUES (?, ?, ?, ?, ?)')
          .bind(id, userId, tokenHash, label, createdAt)
          .run();
        const userRow = await db
          .prepare('SELECT email FROM users WHERE id = ? LIMIT 1')
          .bind(userId)
          .first();
        return jsonReply(
          {
            ok: true,
            item: { id, label, createdAt, lastUsedAt: '' },
            token: plainToken,
            email: userRow?.email || '',
          },
          201,
        );
      } catch {
        return jsonReply({ error: 'Création du token impossible.' }, 503);
      }
    }

    return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
  }

  if (url.pathname.startsWith('/api/auth/dav-tokens/')) {
    if (method !== 'DELETE') {
      return new Response(null, { status: 405, headers: { Allow: 'DELETE' } });
    }
    const id = decodeURIComponent(url.pathname.slice('/api/auth/dav-tokens/'.length)).replace(/\/+$/, '');
    if (!id || id.includes('/')) {
      return jsonReply({ error: 'Identifiant de token invalide.' }, 400);
    }
    try {
      await db.prepare('DELETE FROM dav_tokens WHERE id = ? AND user_id = ?').bind(id, userId).run();
      clearDavAuthCache();
      return jsonReply({ ok: true }, 200);
    } catch {
      return jsonReply({ error: 'Révocation impossible.' }, 503);
    }
  }

  return jsonReply({ error: 'Route API introuvable.' }, 404);
}

async function authenticateDav(request, env) {
  const creds = parseBasicAuth(request.headers.get('Authorization'));
  if (!creds) return null;
  const db = env?.USER_DB;
  if (!db) return null;

  const cacheKey = await sha256Hex(`${creds.email.toLowerCase()}:${creds.token}`);
  const cached = authCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  const tokenHash = await sha256Hex(creds.token);
  let row;
  try {
    row = await db
      .prepare(
        'SELECT t.id, t.user_id, t.last_used_at, u.email, u.name FROM dav_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ? LIMIT 1',
      )
      .bind(tokenHash)
      .first();
  } catch {
    return null;
  }
  if (!row?.user_id) return null;
  if (creds.email && String(row.email || '').toLowerCase() !== creds.email.toLowerCase()) {
    return null;
  }

  const now = Date.now();
  const lastMs = row.last_used_at ? Date.parse(row.last_used_at) : 0;
  if (!lastMs || Number.isNaN(lastMs) || now - lastMs >= LAST_USED_THROTTLE_MS) {
    try {
      await db
        .prepare('UPDATE dav_tokens SET last_used_at = ? WHERE id = ?')
        .bind(new Date(now).toISOString(), row.id)
        .run();
    } catch {
      // Best-effort
    }
  }

  const user = { userId: row.user_id, email: row.email || creds.email, name: row.name || '' };
  authCache.set(cacheKey, { user, expiresAt: now + AUTH_CACHE_TTL_MS });
  if (authCache.size > 500) {
    const oldestKey = authCache.keys().next().value;
    if (oldestKey) authCache.delete(oldestKey);
  }
  return user;
}

async function fetchUserOverrides(env, userId) {
  const db = env?.USER_DB;
  if (!db) throw new OverridesUnavailableError('Base D1 non configurée.');
  try {
    const res = await db
      .prepare(
        'SELECT id, path_key, file_path, action, storage_key, content_type, size, etag, updated_at FROM user_file_overrides WHERE user_id = ?',
      )
      .bind(userId)
      .all();
    return (res?.results || []).map((row) => ({
      id: row.id,
      pathKey: row.path_key,
      path: row.file_path,
      action: row.action,
      storageKey: row.storage_key,
      contentType: row.content_type,
      size: Number(row.size || 0),
      etag: row.etag || '',
      updatedAt: row.updated_at || '',
    }));
  } catch {
    throw new OverridesUnavailableError();
  }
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

export function mergeOverlayDirectory(hfItems, overrideMap, dirPath) {
  const cleanDir = normalizeDavPath(dirPath);
  if (cleanDir === null) return [];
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
  if (cleanDir === null) return false;
  const prefix = cleanDir ? `${cleanDir}/` : '';
  for (const [ovrPath, ovr] of overrideMap.entries()) {
    if (ovr.action === 'deleted') continue;
    if (!prefix || ovrPath.startsWith(prefix)) return true;
  }
  return false;
}

function parseByteRange(rangeHeader, totalSize) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader || '').trim());
  if (!match || totalSize <= 0) return null;
  const startRaw = match[1];
  const endRaw = match[2];
  if (startRaw === '' && endRaw === '') return null;
  let start;
  let end;
  if (startRaw === '') {
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startRaw);
    end = endRaw === '' ? totalSize - 1 : Math.min(Number(endRaw), totalSize - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= totalSize) {
    return null;
  }
  return { offset: start, length: end - start + 1, end };
}

async function handlePropfind(relPath, depthHeader, env, user, deps) {
  const overrides = await fetchUserOverrides(env, user.userId);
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
    return new Response(null, { status: 200 });
  }
  const overrides = await fetchUserOverrides(env, user.userId);
  const overrideMap = buildOverrideMap(overrides);
  const override = overrideMap.get(relPath);

  if (override?.action === 'deleted') {
    return new Response('Introuvable', { status: 404 });
  }

  if (override && override.action !== 'deleted') {
    const bucket = env?.USER_FILES_BUCKET;
    if (!bucket) return new Response('Stockage R2 non configuré', { status: 503 });

    const headers = new Headers();
    headers.set('Content-Type', override.contentType || 'application/octet-stream');
    headers.set('Accept-Ranges', 'bytes');
    headers.set('Cache-Control', 'no-store');
    if (override.etag) headers.set('ETag', `"${override.etag}"`);
    applyOverrideSecurityHeaders(headers, override.contentType, relPath);

    if (request.method === 'HEAD') {
      headers.set('Content-Length', String(Number(override.size || 0)));
      return new Response(null, { status: 200, headers });
    }

    const rangeHeader = request.headers.get('Range');
    const parsedRange = rangeHeader ? parseByteRange(rangeHeader, Number(override.size || 0)) : null;
    if (rangeHeader && !parsedRange) {
      headers.set('Content-Range', `bytes */${Number(override.size || 0)}`);
      return new Response(null, { status: 416, headers });
    }

    const obj = parsedRange
      ? await bucket.get(override.storageKey, { range: { offset: parsedRange.offset, length: parsedRange.length } })
      : await bucket.get(override.storageKey);
    if (!obj) {
      return new Response('Fichier introuvable dans le stockage personnel', { status: 404 });
    }

    if (parsedRange) {
      headers.set('Content-Length', String(parsedRange.length));
      headers.set('Content-Range', `bytes ${parsedRange.offset}-${parsedRange.end}/${Number(override.size || 0)}`);
      return new Response(obj.body, { status: 206, headers });
    }
    headers.set('Content-Length', String(Number(obj.size ?? override.size ?? 0)));
    return new Response(obj.body, { status: 200, headers });
  }

  return await deps.getFile(request, relPath, env);
}

async function hfEntryExists(relPath, env, deps) {
  const parentItems = await deps.getTree(parentDir(relPath), env).catch(() => []);
  return parentItems.some((item) => normalizeDavPath(item?.path) === relPath);
}

async function saveOverrideBytes({ relPath, bytes, contentType, action, env, user }) {
  const db = env?.USER_DB;
  const bucket = env?.USER_FILES_BUCKET;
  if (!db || !bucket) return new Response('Stockage personnel non configuré', { status: 503 });

  if (bytes.byteLength > MAX_SINGLE_FILE_BYTES) {
    return new Response('Le fichier dépasse la taille maximale autorisée (100 Mio).', { status: 413 });
  }

  const overrides = await fetchUserOverrides(env, user.userId);
  const existing = overrides.find((item) => normalizeDavPath(item.path) === relPath);
  const used = overrides.reduce((sum, item) => {
    if (item.action === 'deleted' || normalizeDavPath(item.path) === relPath) return sum;
    return sum + Number(item.size || 0);
  }, 0);
  if (used + bytes.byteLength > maxUserStorageBytes(env)) {
    return new Response('Quota de stockage personnel dépassé.', { status: 507 });
  }

  const pathKey = (await sha256Hex(relPath)).slice(0, 32);
  const etag = await sha256BytesHex(bytes);
  const storageKey = `${user.userId}/${crypto.randomUUID()}`;

  await bucket.put(storageKey, bytes, { httpMetadata: { contentType } });
  const nowIso = new Date().toISOString();
  try {
    await db
      .prepare(
        `INSERT INTO user_file_overrides (id, user_id, path_key, file_path, action, storage_key, content_type, size, etag, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, path_key) DO UPDATE SET
           file_path = excluded.file_path,
           action = excluded.action,
           storage_key = excluded.storage_key,
           content_type = excluded.content_type,
           size = excluded.size,
           etag = excluded.etag,
           updated_at = excluded.updated_at`,
      )
      .bind(
        existing?.id || crypto.randomUUID(),
        user.userId,
        pathKey,
        relPath,
        action,
        storageKey,
        contentType,
        bytes.byteLength,
        etag,
        nowIso,
      )
      .run();
  } catch (error) {
    await bucket.delete(storageKey).catch(() => {});
    throw error;
  }

  if (existing?.storageKey && existing.storageKey !== storageKey) {
    await bucket.delete(existing.storageKey).catch(() => {});
  }
  return new Response(null, { status: existing ? 204 : 201 });
}

async function handlePut(request, relPath, env, user, deps) {
  if (!relPath) return new Response('Chemin invalide', { status: 400 });
  if (!(await checkLockAuthorized(env, user, relPath, request.headers.get('If')))) {
    return new Response('Ressource verrouillée', { status: 423 });
  }
  const declaredLen = Number(request.headers.get('Content-Length') || 0);
  if (declaredLen > MAX_SINGLE_FILE_BYTES) {
    return new Response('Le fichier dépasse la taille maximale autorisée (100 Mio).', { status: 413 });
  }

  const buffer = await request.arrayBuffer();
  const existsInHf = await hfEntryExists(relPath, env, deps);
  const action = existsInHf ? 'override' : 'created';
  const contentType = request.headers.get('Content-Type') || 'application/octet-stream';
  return await saveOverrideBytes({ relPath, bytes: new Uint8Array(buffer), contentType, action, env, user });
}

async function handleMkcol(relPath, env, user) {
  if (!relPath) return new Response('Chemin invalide', { status: 400 });
  const res = await saveOverrideBytes({
    relPath: `${relPath}/${KEEPER_FILE}`,
    bytes: new Uint8Array(0),
    contentType: 'application/octet-stream',
    action: 'created',
    env,
    user,
  });
  return res.ok ? new Response(null, { status: 201 }) : res;
}

async function handleDelete(request, relPath, env, user, deps) {
  if (!relPath) return new Response('Chemin invalide', { status: 400 });
  if (!(await checkLockAuthorized(env, user, relPath, request.headers.get('If')))) {
    return new Response('Ressource verrouillée', { status: 423 });
  }
  const db = env?.USER_DB;
  const bucket = env?.USER_FILES_BUCKET;
  if (!db) return new Response('Base D1 non configurée', { status: 503 });

  const overrides = await fetchUserOverrides(env, user.userId);
  const existing = overrides.find((item) => normalizeDavPath(item.path) === relPath);
  const existsInHf = await hfEntryExists(relPath, env, deps);

  if (existing?.storageKey && bucket) {
    await bucket.delete(existing.storageKey).catch(() => {});
  }

  const pathKey = (await sha256Hex(relPath)).slice(0, 32);
  if (existsInHf) {
    await db
      .prepare(
        `INSERT INTO user_file_overrides (id, user_id, path_key, file_path, action, storage_key, content_type, size, etag, updated_at)
         VALUES (?, ?, ?, ?, 'deleted', '', 'application/octet-stream', 0, '', ?)
         ON CONFLICT(user_id, path_key) DO UPDATE SET
           action = 'deleted',
           storage_key = '',
           size = 0,
           etag = '',
           updated_at = excluded.updated_at`,
      )
      .bind(existing?.id || crypto.randomUUID(), user.userId, pathKey, relPath, new Date().toISOString())
      .run();
  } else if (existing) {
    await db.prepare('DELETE FROM user_file_overrides WHERE id = ? AND user_id = ?').bind(existing.id, user.userId).run();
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

  const bytes = new Uint8Array(await sourceRes.arrayBuffer());
  const existsInHf = await hfEntryExists(destPath, env, deps);
  const putRes = await saveOverrideBytes({
    relPath: destPath,
    bytes,
    contentType: sourceRes.headers.get('Content-Type') || 'application/octet-stream',
    action: existsInHf ? 'override' : 'created',
    env,
    user,
  });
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
    getTree: deps.getTree || (async () => []),
    getFile: deps.getFile || (async () => new Response('Introuvable', { status: 404 })),
  };

  if (request.method === 'OPTIONS') {
    return davOptionsResponse();
  }

  const user = await authenticateDav(request, env);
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
        return await handleMkcol(relPath, env, user);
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
