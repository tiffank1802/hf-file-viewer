// Favorites endpoints backed by Cloudflare D1.
// Opt-in only: the caller falls back to the Go proxy unless USER_DB is
// bound and USER_DB_FAVORITES_ENABLED is exactly '1'. Appwrite Auth still
// owns the session cookie; the account id it returns is the user_id used
// for every row. Mirrors the Go contract (internal/api/favorites.go and
// internal/appwrite/favorites.go).

import { resolveD1SessionUserId } from './auth.js';

const FAVORITES_PATH = '/api/favorites';
const MAX_BODY_BYTES = 16 * 1024;
const MAX_IMPORT_BODY_BYTES = 64 * 1024;
const MAX_IMPORT_ITEMS = 40;
const MAX_PATH_BYTES = 1024;
const MAX_TITLE_CHARS = 240;
const MAX_NOTE_CHARS = 280;
const MAX_ACCOUNT_BYTES = 2 * 1024 * 1024;
const DEFAULT_APPWRITE_ENDPOINT = 'https://fra.cloud.appwrite.io/v1';
const TAURI_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

/** Expected, safe-to-echo failures. Only instances cross to the client. */
export class FavoritesHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'FavoritesHttpError';
    this.status = status;
  }
}

const UNAVAILABLE_MESSAGE = 'Le service est momentanément indisponible.';
const UNREADABLE_MESSAGE = 'Requête illisible.';
const INVALID_PATH_MESSAGE = 'Chemin de favori invalide.';
const NOT_CONFIGURED_MESSAGE = 'Favoris du compte non configurés.';
const FAVORITE_NOT_FOUND_MESSAGE = 'Favori introuvable.';

const SQL_LIST =
  'SELECT id,user_id,file_path,path_key,kind,title,note,created_at,updated_at FROM favorites WHERE user_id=? ORDER BY created_at ASC, id ASC LIMIT 100';
const SQL_INSERT =
  'INSERT INTO favorites (id,user_id,file_path,path_key,kind,title,note) VALUES (?,?,?,?,?,?,?)';
const SQL_SELECT_BY_PATH_KEY =
  'SELECT id,user_id,file_path,path_key,kind,title,note,created_at,updated_at FROM favorites WHERE user_id=? AND path_key=? LIMIT 1';
const SQL_DELETE_BY_ID = 'DELETE FROM favorites WHERE id=? AND user_id=?';
const SQL_DELETE_BY_PATH = 'DELETE FROM favorites WHERE user_id=? AND path_key=?';
const SQL_UPDATE_NOTE = 'UPDATE favorites SET note=? WHERE id=? AND user_id=?';

/**
 * Serves /api/favorites* from D1 when enabled, otherwise returns null so
 * the caller can fall back to the Go proxy. Also returns null for any
 * path outside /api/favorites*.
 */
export async function handleFavoritesRequest(request, env, deps = {}) {
  const pathname = requestPathname(request);
  if (!pathname || (pathname !== FAVORITES_PATH && !pathname.startsWith(`${FAVORITES_PATH}/`))) {
    return null;
  }
  if (!env?.USER_DB || env.USER_DB_FAVORITES_ENABLED !== '1') {
    return null;
  }

  const fetchImpl =
    deps?.fetchImpl || deps?.fetch || ((...args) => globalThis.fetch(...args));
  const randomId = typeof deps?.randomId === 'function' ? deps.randomId : () => crypto.randomUUID();
  // deps.rateLimiter wins when present (even null); otherwise the binding.
  const rateLimiter =
    deps && Object.prototype.hasOwnProperty.call(deps, 'rateLimiter')
      ? deps.rateLimiter
      : env?.FAVORITES_MUTATION_LIMITER;
  const db = env.USER_DB;
  const method = String(request?.method || '').toUpperCase();

  try {
    if (pathname === FAVORITES_PATH) {
      if (method === 'GET') {
        const limited = await checkRateLimit(request, rateLimiter, 'fav-list', pathname);
        if (limited) return limited;
        return await handleList(request, env, db, fetchImpl, pathname);
      }
      if (method === 'POST') {
        const guard = await mutationGuard(request, env, rateLimiter, pathname);
        if (guard) return guard;
        return await handleAdd(request, env, db, fetchImpl, randomId, pathname);
      }
      return methodNotAllowed(method);
    }

    if (
      pathname === `${FAVORITES_PATH}/remove` ||
      pathname === `${FAVORITES_PATH}/note` ||
      pathname === `${FAVORITES_PATH}/import`
    ) {
      if (method !== 'POST') return methodNotAllowed(method);
      const guard = await mutationGuard(request, env, rateLimiter, pathname);
      if (guard) return guard;
      if (pathname.endsWith('/remove')) {
        return await handleRemove(request, env, db, fetchImpl, pathname);
      }
      if (pathname.endsWith('/note')) return await handleNote(request, env, db, fetchImpl, pathname);
      return await handleImport(request, env, db, fetchImpl, randomId, pathname);
    }

    return errorResponse(404, 'Route API introuvable.');
  } catch (error) {
    if (error instanceof FavoritesHttpError) {
      return errorResponse(error.status, error.message);
    }
    console.error('favorites:unhandled', error?.name, pathname);
    return errorResponse(503, UNAVAILABLE_MESSAGE);
  }
}

/**
 * Mutation pre-flight, in order: CSRF guard (content type + origin),
 * then the rate limiter. Both run before auth, body parsing, and any
 * Appwrite call.
 */
async function mutationGuard(request, env, rateLimiter, pathname) {
  const csrf = csrfGuardResponse(request, env);
  if (csrf) return csrf;
  return checkRateLimit(request, rateLimiter, 'fav-mut', pathname);
}

function csrfGuardResponse(request, env) {
  const contentType = getHeader(request, 'Content-Type')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (contentType !== 'application/json') {
    return errorResponse(415, 'Content-Type JSON requis.');
  }

  const origin = getHeader(request, 'Origin').trim();
  if (!origin) return null;
  if (origin === 'null') return errorResponse(403, 'Origine non autorisée.');

  let requestOrigin = '';
  try {
    requestOrigin = new URL(request?.url).origin;
  } catch {
    requestOrigin = '';
  }
  if (requestOrigin && origin === requestOrigin) return null;
  if (TAURI_ORIGINS.has(origin)) return null;

  const extra = String(env?.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (extra.includes(origin)) return null;
  return errorResponse(403, 'Origine non autorisée.');
}

/**
 * Mutations fail closed without a limiter; the list proceeds without one
 * (a WAF rule for the list path is still required before enabling).
 */
async function checkRateLimit(request, rateLimiter, keyPrefix, pathname) {
  const failClosed = keyPrefix === 'fav-mut';
  if (!rateLimiter || typeof rateLimiter.limit !== 'function') {
    return failClosed ? errorResponse(503, NOT_CONFIGURED_MESSAGE) : null;
  }

  let result;
  try {
    result = await rateLimiter.limit({ key: `${keyPrefix}:${clientIp(request)}` });
  } catch (error) {
    console.error('favorites:unhandled', error?.name, pathname);
    return failClosed ? errorResponse(503, NOT_CONFIGURED_MESSAGE) : null;
  }
  if (!result || result.success !== true) {
    return errorResponse(429, 'Trop de tentatives. Réessaie dans une minute.', {
      'Retry-After': '60',
    });
  }
  return null;
}

function clientIp(request) {
  const ip = getHeader(request, 'CF-Connecting-IP').trim();
  if (!/^[0-9a-fA-F:.]+$/.test(ip) || ip.length > 64) return 'unknown';
  // Bucket IPv6 by /64 network so privacy-extension rotations share a key.
  return ip.includes(':') ? ipv6Network64(ip) : ip;
}

function ipv6Network64(ip) {
  let value = ip.toLowerCase().split('%')[0];
  const v4 = value.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const nums = v4.slice(1).map(Number);
    if (nums.every((n) => n <= 255)) {
      const hi = ((nums[0] << 8) | nums[1]).toString(16);
      const lo = ((nums[2] << 8) | nums[3]).toString(16);
      value = `${value.slice(0, v4.index)}${hi}:${lo}`;
    }
  }
  const halves = value.split('::');
  if (halves.length > 2) return 'unknown';
  const head = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  if (halves.length === 1 && head.length !== 8) return value;
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return 'unknown';
  const groups = [...head, ...Array(missing).fill('0'), ...tail]
    .map((g) => g.replace(/^0+(?=.)/, '') || '0');
  return groups.slice(0, 4).join(':');
}

async function handleList(request, env, db, fetchImpl, pathname) {
  const auth = await authenticate(
    request,
    env,
    fetchImpl,
    'Connecte-toi pour voir tes favoris.',
    pathname,
  );
  if (auth.response) return auth.response;

  const result = await db.prepare(SQL_LIST).bind(auth.userId).all();
  const rows = Array.isArray(result?.results) ? result.results : [];
  return jsonResponse({ ok: true, enabled: true, items: rows.map(toPublicFavorite) });
}

async function handleAdd(request, env, db, fetchImpl, randomId, pathname) {
  const auth = await authenticate(
    request,
    env,
    fetchImpl,
    'Connecte-toi pour épingler un favori.',
    pathname,
  );
  if (auth.response) return auth.response;

  const body = await readJsonBody(request, MAX_BODY_BYTES);
  const item = await createFavorite(db, auth.userId, body, randomId);
  return jsonResponse({ ok: true, item });
}

async function handleRemove(request, env, db, fetchImpl, pathname) {
  const auth = await authenticate(
    request,
    env,
    fetchImpl,
    'Connecte-toi pour épingler un favori.',
    pathname,
  );
  if (auth.response) return auth.response;

  const body = await readJsonBody(request, MAX_BODY_BYTES);
  const rowId = asString(body.rowId);
  if (rowId !== '') {
    if (!isValidId(rowId)) throw httpError(400, UNREADABLE_MESSAGE);
    await db.prepare(SQL_DELETE_BY_ID).bind(rowId, auth.userId).run();
  } else {
    const path = normalizeFavoritePath(asString(body.path));
    if (!path) throw httpError(400, INVALID_PATH_MESSAGE);
    const pathKey = await favoritePathKey(path);
    await db.prepare(SQL_DELETE_BY_PATH).bind(auth.userId, pathKey).run();
  }
  return jsonResponse({ ok: true });
}

async function handleNote(request, env, db, fetchImpl, pathname) {
  const auth = await authenticate(
    request,
    env,
    fetchImpl,
    'Connecte-toi pour épingler un favori.',
    pathname,
  );
  if (auth.response) return auth.response;

  const body = await readJsonBody(request, MAX_BODY_BYTES);
  const rowId = asString(body.rowId);
  if (!isValidId(rowId)) throw httpError(400, UNREADABLE_MESSAGE);

  const result = await db
    .prepare(SQL_UPDATE_NOTE)
    .bind(clip(asString(body.note), MAX_NOTE_CHARS), rowId, auth.userId)
    .run();
  const changes = result?.meta?.changes ?? result?.changes;
  if (changes === 0) throw httpError(404, FAVORITE_NOT_FOUND_MESSAGE);
  return jsonResponse({ ok: true });
}

async function handleImport(request, env, db, fetchImpl, randomId, pathname) {
  const auth = await authenticate(
    request,
    env,
    fetchImpl,
    'Connecte-toi pour épingler un favori.',
    pathname,
  );
  if (auth.response) return auth.response;

  const body = await readJsonBody(request, MAX_IMPORT_BODY_BYTES);
  if (body.items !== undefined && !Array.isArray(body.items)) {
    throw httpError(400, UNREADABLE_MESSAGE);
  }
  const items = (Array.isArray(body.items) ? body.items : []).slice(0, MAX_IMPORT_ITEMS);

  const saved = [];
  const failed = [];
  for (const item of items) {
    const input = item && typeof item === 'object' && !Array.isArray(item) ? item : {};
    try {
      saved.push(await createFavorite(db, auth.userId, input, randomId));
    } catch (error) {
      const expected = error instanceof FavoritesHttpError;
      if (!expected) console.error('favorites:unhandled', error?.name, pathname);
      failed.push({
        path: typeof input.path === 'string' ? input.path : '',
        reason: expected ? error.message : UNAVAILABLE_MESSAGE,
      });
    }
  }
  return jsonResponse({ ok: true, saved, failed });
}

/**
 * Inserts one favorite, or returns the existing row when the unique
 * (user_id, path_key) index rejects the insert (mirrors Go duplicates).
 * Throws a safe French httpError: 400 for an invalid path, 503 otherwise.
 */
async function createFavorite(db, userId, input, randomId) {
  const path = normalizeFavoritePath(asString(input?.path));
  if (!path) throw httpError(400, INVALID_PATH_MESSAGE);

  const rawName = asString(input?.name);
  const title = clip(trimGoSpace(rawName) === '' ? path : rawName, MAX_TITLE_CHARS);
  const note = clip(asString(input?.note), MAX_NOTE_CHARS);
  const kind = favoriteKind(asString(input?.type));
  const pathKey = await favoritePathKey(path);
  const id = String(randomId());

  let result;
  try {
    result = await db
      .prepare(SQL_INSERT)
      .bind(id, userId, path, pathKey, kind, title, note)
      .run();
  } catch (error) {
    if (!/unique|constraint/i.test(String(error?.message || error || ''))) {
      throw httpError(503, UNAVAILABLE_MESSAGE);
    }
    return findExistingByPathKey(db, userId, pathKey);
  }
  if (result?.meta?.changes === 0 || result?.success === false) {
    return findExistingByPathKey(db, userId, pathKey);
  }

  return {
    rowId: id,
    path,
    name: title || path,
    type: kind === 'folder' ? 'directory' : 'file',
    note,
  };
}

async function findExistingByPathKey(db, userId, pathKey) {
  let row;
  try {
    row = await db.prepare(SQL_SELECT_BY_PATH_KEY).bind(userId, pathKey).first();
  } catch {
    throw httpError(503, UNAVAILABLE_MESSAGE);
  }
  if (!row) throw httpError(503, UNAVAILABLE_MESSAGE);
  return toPublicFavorite(row);
}

/**
 * Validates the session cookie and resolves the account id. D1
 * sessions (worker/auth.js) are checked locally first, before any
 * Appwrite configuration is required; everything else goes through
 * the Appwrite /account lookup below, unchanged.
 */
async function authenticate(request, env, fetchImpl, unauthorizedMessage, pathname) {
  const peekedSecret = sessionFromCookie(request);
  if (peekedSecret.startsWith('d1_')) {
    if (countSessionCookies(request) > 1) {
      return { response: errorResponse(401, unauthorizedMessage) };
    }
    let userId = null;
    try {
      userId = await resolveD1SessionUserId(env?.USER_DB, peekedSecret);
    } catch (error) {
      console.error('favorites:unhandled', error?.name, pathname);
      return { response: errorResponse(503, UNAVAILABLE_MESSAGE) };
    }
    if (userId) return { userId };
    return {
      response: errorResponse(401, 'Session expirée. Reconnecte-toi.', {
        'Set-Cookie': clearSessionCookieValue(request),
      }),
    };
  }

  const projectId = String(env?.APPWRITE_PROJECT_ID || '').trim();
  if (!isValidId(projectId)) return { response: errorResponse(503, NOT_CONFIGURED_MESSAGE) };

  const endpoint = validAppwriteBaseUrl(env?.APPWRITE_ENDPOINT || DEFAULT_APPWRITE_ENDPOINT);
  if (!endpoint) return { response: errorResponse(503, UNAVAILABLE_MESSAGE) };

  if (countSessionCookies(request) > 1) {
    return { response: errorResponse(401, unauthorizedMessage) };
  }
  const secret = sessionFromCookie(request);
  if (!isValidToken(secret)) return { response: errorResponse(401, unauthorizedMessage) };

  const fetchOptions = {
    method: 'GET',
    headers: {
      'X-Appwrite-Project': projectId,
      'X-Appwrite-Session': secret,
      Accept: 'application/json',
    },
    redirect: 'manual',
  };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    try {
      fetchOptions.signal = AbortSignal.timeout(10000);
    } catch {
      // Timeout unsupported in this runtime: proceed without a signal.
    }
  }

  let accountResponse;
  try {
    accountResponse = await fetchImpl(`${endpoint}/account`, fetchOptions);
  } catch (error) {
    console.error('favorites:unhandled', error?.name, pathname);
    return { response: errorResponse(503, UNAVAILABLE_MESSAGE) };
  }

  const status = accountResponse?.status;
  if (status === 401) {
    return {
      response: errorResponse(401, 'Session expirée. Reconnecte-toi.', {
        'Set-Cookie': clearSessionCookieValue(request),
      }),
    };
  }
  if (typeof status === 'number' && status >= 300 && status < 400) {
    return { response: errorResponse(503, UNAVAILABLE_MESSAGE) };
  }
  const ok =
    typeof accountResponse?.ok === 'boolean'
      ? accountResponse.ok
      : typeof status === 'number'
        ? status >= 200 && status < 300
        : true;
  if (!ok) return { response: errorResponse(503, UNAVAILABLE_MESSAGE) };

  const declaredLength = Number(getHeader(accountResponse, 'Content-Length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ACCOUNT_BYTES) {
    return { response: errorResponse(503, UNAVAILABLE_MESSAGE) };
  }

  let payload;
  try {
    if (typeof accountResponse?.arrayBuffer === 'function') {
      const buffer = await accountResponse.arrayBuffer();
      if (buffer?.byteLength > MAX_ACCOUNT_BYTES) {
        return { response: errorResponse(503, UNAVAILABLE_MESSAGE) };
      }
      payload = JSON.parse(new TextDecoder('utf-8').decode(buffer));
    } else if (typeof accountResponse?.json === 'function') {
      // Stub responses in tests may not implement arrayBuffer().
      payload = await accountResponse.json();
    } else {
      return { response: errorResponse(503, UNAVAILABLE_MESSAGE) };
    }
  } catch (error) {
    console.error('favorites:unhandled', error?.name, pathname);
    return { response: errorResponse(503, UNAVAILABLE_MESSAGE) };
  }
  const userId = payload?.$id;
  if (!isValidId(userId)) return { response: errorResponse(503, UNAVAILABLE_MESSAGE) };
  return { userId };
}

/**
 * Mirrors Go ValidEndpoint: https anywhere, http only on loopback, and
 * no userinfo/query/fragment. Returns the base URL without trailing
 * slashes, or null when invalid.
 */
function validAppwriteBaseUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (!url.hostname || url.username || url.password || url.search || url.hash) return null;
  if (url.protocol === 'https:') {
    // Any https host is acceptable.
  } else if (url.protocol === 'http:') {
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') return null;
  } else {
    return null;
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * Go strings.TrimSpace set (Unicode White_Space; JS trim() misses
 * U+0085, and includes U+FEFF which Go keeps — excluded here on purpose).
 */
export function trimGoSpace(value) {
  return String(value ?? '')
    .replace(/^[\t\n\v\f\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/, '')
    .replace(/[\t\n\v\f\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+$/, '');
}

/** Mirrors backend NormalizeFavoritePath. Returns '' when invalid. */
export function normalizeFavoritePath(value) {
  if (typeof value !== 'string') return '';
  let path = trimGoSpace(value).replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  path = path.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!path || new TextEncoder().encode(path).byteLength > MAX_PATH_BYTES || path.includes('..')) {
    return '';
  }
  for (const char of path) {
    const code = char.codePointAt(0);
    if (code < 32 || code === 127 || (code >= 0xd800 && code <= 0xdfff)) return '';
  }
  return path;
}

/** Hex of the first 16 bytes of SHA-256(path): 32 hex chars. */
export async function favoritePathKey(path) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(path));
  return [...new Uint8Array(digest).slice(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/** Mirrors backend ValidID: 1-36 chars, first char not _ . - */
export function isValidId(value) {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 36 &&
    /^[A-Za-z0-9_.-]+$/.test(value) &&
    !'_.-'.includes(value[0])
  );
}

/** Mirrors backend ValidToken: 6-512 chars from a header-safe charset. */
export function isValidToken(value) {
  return (
    typeof value === 'string' &&
    value.length >= 6 &&
    value.length <= 512 &&
    /^[A-Za-z0-9_+\-.=]+$/.test(value)
  );
}

function favoriteKind(type) {
  return type === 'directory' || type === 'folder' ? 'folder' : 'file';
}

function toPublicFavorite(row) {
  const path = String(row?.file_path ?? '');
  return {
    rowId: String(row?.id ?? ''),
    path,
    name: String(row?.title || '') || path,
    type: row?.kind === 'folder' ? 'directory' : 'file',
    note: String(row?.note ?? ''),
  };
}

function countSessionCookies(request) {
  const header = getHeader(request, 'Cookie');
  if (!header) return 0;
  let count = 0;
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq >= 0 && trimmed.slice(0, eq).trim() === 'enise_session') count += 1;
  }
  return count;
}

function sessionFromCookie(request) {
  const header = getHeader(request, 'Cookie');
  if (!header) return '';
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    if (trimmed.slice(0, eq).trim() !== 'enise_session') continue;
    let value = trimmed.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    return value;
  }
  return '';
}

function clearSessionCookieValue(request) {
  let secure = false;
  try {
    secure = new URL(request?.url).protocol === 'https:';
  } catch {
    secure = false;
  }
  return `enise_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

function getHeader(request, name) {
  const headers = request?.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return String(headers[key] || '');
  }
  return '';
}

function requestPathname(request) {
  try {
    return new URL(request?.url).pathname;
  } catch {
    const raw = String(request?.url || '');
    return raw.startsWith('/') ? raw.split('?')[0] : '';
  }
}

/** Reads at most maxBytes from the request body, then parses JSON. */
async function readJsonBody(request, maxBytes) {
  const declaredLength = getHeader(request, 'Content-Length').trim();
  if (declaredLength !== '') {
    const declared = Number(declaredLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw httpError(400, UNREADABLE_MESSAGE);
    }
  }

  let text = '';
  if (request?.body && typeof request.body.getReader === 'function') {
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) throw httpError(400, UNREADABLE_MESSAGE);
        chunks.push(value);
      }
    } catch (error) {
      try {
        await reader.cancel();
      } catch {
        // Stream already closed: nothing to cancel.
      }
      if (error instanceof FavoritesHttpError) throw error;
      throw httpError(400, UNREADABLE_MESSAGE);
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Reader already released.
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder('utf-8').decode(merged);
  } else if (typeof request?.body === 'string') {
    text = request.body;
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw httpError(400, UNREADABLE_MESSAGE);
    }
  } else {
    throw httpError(400, UNREADABLE_MESSAGE);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw httpError(400, UNREADABLE_MESSAGE);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, UNREADABLE_MESSAGE);
  }
  return parsed;
}

function clip(value, maxChars) {
  const trimmed = trimGoSpace(String(value ?? ''));
  const runes = [...trimmed];
  return runes.length <= maxChars ? trimmed : runes.slice(0, maxChars).join('');
}

function asString(value) {
  return typeof value === 'string' ? value : '';
}

function httpError(status, message) {
  return new FavoritesHttpError(status, message);
}

function methodNotAllowed(method) {
  return errorResponse(405, `Méthode ${method} non autorisée.`);
}

function errorResponse(status, message, headers = {}) {
  return jsonResponse({ error: message }, { status, headers });
}

function jsonResponse(payload, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...headers,
      // Hardening headers last: callers cannot override them.
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
      'X-Robots-Tag': 'noindex, nofollow',
      Vary: 'Cookie, Origin',
    },
  });
}
