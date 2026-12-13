// Recommendation endpoints backed by Cloudflare D1 (H1 MVP).
// Opt-in only: the caller falls back to the Go proxy unless USER_DB is
// bound and USER_DB_RECO_ENABLED is exactly '1'. Mirrors worker/favorites.js:
// Appwrite /account auth, CSRF guard + fail-closed rate limiter on writes,
// capped JSON body, bound SQL scoped by the validated user_id, no-store
// responses, and null (not an error response) when gated off.

import { normalizeFavoritePath, favoritePathKey, isValidId } from './favorites.js';

const RECOMMENDATIONS_PATH = '/api/recommendations';
const EVENTS_PATH = '/api/recommendations/events';
const MAX_BODY_BYTES = 16 * 1024;
const MAX_ACCOUNT_BYTES = 2 * 1024 * 1024;
const DEFAULT_APPWRITE_ENDPOINT = 'https://fra.cloud.appwrite.io/v1';
const TAURI_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

const EVENT_TYPES = new Set([
  'doc_open',
  'doc_progress',
  'selection_created',
  'annotation_created',
  'citation_opened',
  'assistant_asked',
  'favorite_added',
  'favorite_removed',
  'search_clicked',
  'preview_opened',
  'reco_impression',
  'reco_clicked',
  'reco_dismissed',
]);
const PROMOTIONS = new Set(['', '3A', '4A', '5A', 'Alumni', 'Staff']);
const FILIERES = new Set(['', 'GM', 'GC', 'GP', 'Autre']);
const RECO_GROUPS = new Set(['continue', 'same-module', 'cohort', 'explore']);
const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9:._+-]*$/;

/** Expected, safe-to-echo failures. Only instances cross to the client. */
export class RecommendationsHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'RecommendationsHttpError';
    this.status = status;
  }
}

const UNAVAILABLE_MESSAGE = 'Le service est momentanément indisponible.';
const NOT_CONFIGURED_MESSAGE = 'Recommandations non configurées.';
const INVALID_EVENT_MESSAGE = 'Événement invalide.';
const LIST_UNAUTHORIZED_MESSAGE = 'Connecte-toi pour voir tes recommandations.';
const MUTATION_UNAUTHORIZED_MESSAGE = 'Connecte-toi pour enregistrer ta progression.';

const SQL_INSERT_EVENT =
  'INSERT INTO reco_events (id,user_id,type,path_key,file_path,kind,action,page,bucket,promotion,filiere,reco_group,reco_rank) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)';
const SQL_CONTINUE =
  "SELECT path_key, file_path, MAX(created_at) AS last_at FROM reco_events WHERE user_id=? AND type IN ('doc_open','doc_progress','favorite_added') GROUP BY path_key, file_path ORDER BY last_at DESC LIMIT 20";
const SQL_OWN_FREQUENT =
  'SELECT path_key, file_path, COUNT(*) AS cnt, MAX(created_at) AS last_at FROM reco_events WHERE user_id=? GROUP BY path_key, file_path ORDER BY cnt DESC, last_at DESC LIMIT 1';
const SQL_OWN_COHORT =
  "SELECT promotion, filiere FROM reco_events WHERE user_id=? AND promotion <> '' AND filiere <> '' ORDER BY created_at DESC LIMIT 1";
// Cross-user groups require a minimum-support threshold: a path may only
// surface for a caller once at least MIN_OTHER_READERS distinct *other*
// users opened it. `user_id<>?` binds the caller first in each query, so
// `readers` counts distinct readers excluding the caller (privacy: in a
// two-student cohort nobody's reading history can surface or be timed).
const MIN_OTHER_READERS = 5;
const SQL_SAME_MODULE =
  `SELECT path_key, file_path, COUNT(DISTINCT user_id) AS readers, MAX(created_at) AS last_at FROM reco_events WHERE type='doc_open' AND user_id<>? AND created_at >= date('now','-90 days') AND (file_path = ? OR file_path LIKE ? ESCAPE '\\') AND path_key <> ? GROUP BY path_key, file_path HAVING readers >= ${MIN_OTHER_READERS} ORDER BY readers DESC, last_at DESC LIMIT 60`;
const SQL_COHORT_POPULARITY =
  `SELECT path_key, file_path, COUNT(DISTINCT user_id) AS readers, MAX(created_at) AS last_at FROM reco_events WHERE type='doc_open' AND user_id<>? AND promotion=? AND filiere=? AND created_at >= date('now','-30 days') GROUP BY path_key, file_path HAVING readers >= ${MIN_OTHER_READERS} ORDER BY readers DESC, last_at DESC LIMIT 60`;
const SQL_EXPLORE_POPULARITY =
  `SELECT path_key, file_path, COUNT(DISTINCT user_id) AS readers, MAX(created_at) AS last_at FROM reco_events WHERE type='doc_open' AND user_id<>? AND created_at >= date('now','-30 days') GROUP BY path_key, file_path HAVING readers >= ${MIN_OTHER_READERS} ORDER BY readers DESC, last_at DESC LIMIT 60`;
const SQL_DELETE_OWN_EVENTS = 'DELETE FROM reco_events WHERE user_id=?';

/**
 * Serves /api/recommendations* from D1 when enabled, otherwise returns null
 * so the caller can fall back to the Go proxy. Also returns null for any
 * path outside /api/recommendations*.
 */
export async function handleRecommendationsRequest(request, env, deps = {}) {
  const pathname = requestPathname(request);
  if (!pathname || !pathname.startsWith(RECOMMENDATIONS_PATH)) {
    return null;
  }
  if (!env?.USER_DB || env.USER_DB_RECO_ENABLED !== '1') {
    return null;
  }

  const fetchImpl =
    deps?.fetchImpl || deps?.fetch || ((...args) => globalThis.fetch(...args));
  const randomId = typeof deps?.randomId === 'function' ? deps.randomId : () => crypto.randomUUID();
  // deps.rateLimiter wins when present (even null); otherwise the binding.
  const rateLimiter =
    deps && Object.prototype.hasOwnProperty.call(deps, 'rateLimiter')
      ? deps.rateLimiter
      : env?.RECO_EVENT_LIMITER;
  const db = env.USER_DB;
  const method = String(request?.method || '').toUpperCase();

  try {
    if (pathname === RECOMMENDATIONS_PATH) {
      if (method !== 'GET') return methodNotAllowed(method);
      const limited = await checkRateLimit(request, rateLimiter, 'reco-list', pathname);
      if (limited) return limited;
      return await handleGroups(request, env, db, fetchImpl, pathname);
    }

    if (pathname === EVENTS_PATH) {
      if (method === 'POST') {
        const guard = await mutationGuard(request, env, rateLimiter, pathname);
        if (guard) return guard;
        return await handleCreateEvent(request, env, db, fetchImpl, randomId, pathname);
      }
      if (method === 'DELETE') {
        const guard = await mutationGuard(request, env, rateLimiter, pathname);
        if (guard) return guard;
        return await handleDeleteEvents(request, env, db, fetchImpl, pathname);
      }
      return methodNotAllowed(method);
    }

    return errorResponse(404, 'Route API introuvable.');
  } catch (error) {
    if (error instanceof RecommendationsHttpError) {
      return errorResponse(error.status, error.message);
    }
    console.error('recommendations:unhandled', error?.name, pathname);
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
  return checkRateLimit(request, rateLimiter, 'reco-mut', pathname);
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
 * (same contract as favorites.js).
 */
async function checkRateLimit(request, rateLimiter, keyPrefix, pathname) {
  const failClosed = keyPrefix === 'reco-mut';
  if (!rateLimiter || typeof rateLimiter.limit !== 'function') {
    return failClosed ? errorResponse(503, NOT_CONFIGURED_MESSAGE) : null;
  }

  let result;
  try {
    result = await rateLimiter.limit({ key: `${keyPrefix}:${clientIp(request)}` });
  } catch (error) {
    console.error('recommendations:unhandled', error?.name, pathname);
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

async function handleCreateEvent(request, env, db, fetchImpl, randomId, pathname) {
  const auth = await authenticate(
    request,
    env,
    fetchImpl,
    MUTATION_UNAUTHORIZED_MESSAGE,
    pathname,
  );
  if (auth.response) return auth.response;

  const body = await readJsonBody(request, MAX_BODY_BYTES);
  const type = asString(body.type);
  if (!EVENT_TYPES.has(type)) throw httpError(400, INVALID_EVENT_MESSAGE);

  const filePath = normalizeFavoritePath(asString(body.filePath));
  if (!filePath) throw httpError(400, INVALID_EVENT_MESSAGE);

  // path_key is always computed server-side; any client-supplied value and
  // any unknown/free-text field is ignored and never stored.
  const pathKey = await favoritePathKey(filePath);
  const id = String(randomId());

  await db
    .prepare(SQL_INSERT_EVENT)
    .bind(
      id,
      auth.userId,
      type,
      pathKey,
      filePath,
      boundedCode(body.kind),
      boundedCode(body.action),
      eventPage(body.page),
      boundedCode(body.bucket),
      enumOrEmpty(body.promotion, PROMOTIONS),
      enumOrEmpty(body.filiere, FILIERES),
      enumOrEmpty(body.recoGroup, RECO_GROUPS),
      recoRank(body.recoRank),
    )
    .run();
  return jsonResponse({ ok: true });
}

async function handleDeleteEvents(request, env, db, fetchImpl, pathname) {
  const auth = await authenticate(
    request,
    env,
    fetchImpl,
    MUTATION_UNAUTHORIZED_MESSAGE,
    pathname,
  );
  if (auth.response) return auth.response;

  const result = await db.prepare(SQL_DELETE_OWN_EVENTS).bind(auth.userId).run();
  const deleted = result?.meta?.changes ?? result?.changes ?? 0;
  return jsonResponse({ ok: true, deleted: Number(deleted) || 0 });
}

/**
 * Builds the ranked groups from reco_events only. Aggregate queries are
 * intentionally cross-user but SELECT only path_key/file_path/counts (no
 * user ids, no actions). Diversity is simplified for the MVP: dedupe by
 * path_key across groups (in priority order) plus per-group caps of 5,
 * instead of full MMR.
 */
async function handleGroups(request, env, db, fetchImpl, pathname) {
  const auth = await authenticate(request, env, fetchImpl, LIST_UNAUTHORIZED_MESSAGE, pathname);
  if (auth.response) return auth.response;

  const seen = new Set();
  const groups = [];

  const continueRows = await selectAll(db, SQL_CONTINUE, auth.userId);
  const continueItems = collectItems(
    continueRows,
    'continue',
    'Reprendre où vous étiez',
    seen,
    5,
  );
  if (continueItems.length) {
    groups.push({ id: 'continue', title: 'Reprendre', items: continueItems });
  }

  let seed = continueItems[0]
    ? { path: continueItems[0].path, pathKey: continueItems[0].pathKey }
    : null;
  if (!seed) {
    const frequentRows = await selectAll(db, SQL_OWN_FREQUENT, auth.userId);
    const frequent = frequentRows[0];
    if (frequent?.path_key && frequent?.file_path) {
      seed = { path: String(frequent.file_path), pathKey: String(frequent.path_key) };
    }
  }

  if (seed) {
    const prefix = modulePrefix(seed.path);
    if (prefix) {
      const rows = await selectAll(db, SQL_SAME_MODULE, auth.userId, prefix, `${escapeLike(prefix)}/%`, seed.pathKey);
      const items = collectItems(rows, 'same-module', `Même module que ${baseName(seed.path)}`, seen, 5);
      if (items.length) {
        groups.push({ id: 'same-module', title: 'Même module', items });
      }
    }
  }

  const cohortRows = await selectAll(db, SQL_OWN_COHORT, auth.userId);
  const cohort = cohortRows[0];
  const promotion = asString(cohort?.promotion);
  const filiere = asString(cohort?.filiere);
  if (promotion && filiere) {
    const rows = await selectAll(db, SQL_COHORT_POPULARITY, auth.userId, promotion, filiere);
    const items = collectItems(
      rows,
      'cohort',
      `Populaire en ${promotion} ${filiere} (30 derniers jours)`,
      seen,
      5,
    );
    if (items.length) {
      groups.push({ id: 'cohort', title: 'Votre cohorte', items });
    }
  }

  const exploreRows = await selectAll(db, SQL_EXPLORE_POPULARITY, auth.userId);
  const exploreItems = collectItems(
    exploreRows,
    'explore',
    "Découvert par d'autres étudiants",
    seen,
    5,
  );
  if (exploreItems.length) {
    groups.push({ id: 'explore', title: 'À explorer', items: exploreItems });
  }

  return jsonResponse({ ok: true, enabled: true, groups });
}

async function selectAll(db, sql, ...params) {
  const statement = db.prepare(sql);
  const result = params.length ? await statement.bind(...params).all() : await statement.all();
  return Array.isArray(result?.results) ? result.results : [];
}

function collectItems(rows, group, reason, seen, limit) {
  const items = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (items.length >= limit) break;
    const path = String(row?.file_path ?? '');
    const pathKey = String(row?.path_key ?? '');
    if (!path || !pathKey || seen.has(pathKey)) continue;
    seen.add(pathKey);
    items.push({ path, pathKey, title: baseName(path), reason, group, rank: items.length });
  }
  return items;
}

/** Escape LIKE wildcards in a literal prefix (paired with ESCAPE '\'). */
function escapeLike(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/** First three path segments (the curriculum module prefix), or ''. */
function modulePrefix(filePath) {
  const segments = String(filePath || '')
    .split('/')
    .filter(Boolean);
  return segments.length >= 3 ? segments.slice(0, 3).join('/') : '';
}

function baseName(filePath) {
  const parts = String(filePath || '').split('/');
  return parts[parts.length - 1] || String(filePath || '');
}

function boundedCode(value) {
  if (typeof value !== 'string' || value.length > 48 || !CODE_RE.test(value)) return '';
  return value;
}

function enumOrEmpty(value, allowed) {
  return typeof value === 'string' && allowed.has(value) ? value : '';
}

function eventPage(value) {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw httpError(400, INVALID_EVENT_MESSAGE);
  }
  return clampInt(value, 0, 100000);
}

function recoRank(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return 0;
  return clampInt(value, 0, 100);
}

function clampInt(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

// authenticate() below is a compact self-contained copy of favorites.js
// (correctness over DRY for now; a shared module can replace both copies).

/** Validates the Appwrite session cookie and resolves the account id. */
async function authenticate(request, env, fetchImpl, unauthorizedMessage, pathname) {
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
    console.error('recommendations:unhandled', error?.name, pathname);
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
    console.error('recommendations:unhandled', error?.name, pathname);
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

/** Mirrors backend ValidToken: 6-512 chars from a header-safe charset. */
function isValidToken(value) {
  return (
    typeof value === 'string' &&
    value.length >= 6 &&
    value.length <= 512 &&
    /^[A-Za-z0-9_+\-.=]+$/.test(value)
  );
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

/** Reads at most maxBytes from the request body, then parses a JSON object. */
async function readJsonBody(request, maxBytes) {
  const declaredLength = getHeader(request, 'Content-Length').trim();
  if (declaredLength !== '') {
    const declared = Number(declaredLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw httpError(400, INVALID_EVENT_MESSAGE);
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
        if (total > maxBytes) throw httpError(400, INVALID_EVENT_MESSAGE);
        chunks.push(value);
      }
    } catch (error) {
      try {
        await reader.cancel();
      } catch {
        // Stream already closed: nothing to cancel.
      }
      if (error instanceof RecommendationsHttpError) throw error;
      throw httpError(400, INVALID_EVENT_MESSAGE);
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
      throw httpError(400, INVALID_EVENT_MESSAGE);
    }
  } else {
    throw httpError(400, INVALID_EVENT_MESSAGE);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw httpError(400, INVALID_EVENT_MESSAGE);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, INVALID_EVENT_MESSAGE);
  }
  return parsed;
}

function asString(value) {
  return typeof value === 'string' ? value : '';
}

function httpError(status, message) {
  return new RecommendationsHttpError(status, message);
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
