// Infinite-canvas notes backed by Cloudflare D1.
// Opt-in only (migration 0006_canvases.sql): the caller serves
// nothing (404) unless USER_DB is bound and USER_DB_AUTH_ENABLED is
// exactly '1'. Only D1 sessions (`d1_` cookie prefix, worker/auth.js)
// are served here; legacy Appwrite session cookies return null so
// the caller keeps its no-Go-fallback behaviour for them. Mirrors
// the Worker guard patterns in worker/annotations.js (CSRF guard,
// fail-closed limiter, streamed body cap, scoped bound SQL) and the
// public-shape style of worker/favorites.js.
//
// A canvas is one user's private infinite-canvas note: a title, an
// optional document it annotates, a page background and a section
// label (migration 0007), and a JSON array of elements
// (id/type/x/y required, w/h optional). Elements are stored opaque
// beyond that shape check — the canvas UI owns their semantics.

import { resolveD1SessionUserId } from './auth.js';

const CANVASES_PATH = '/api/canvases';
const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB streamed cap (PUT elements)
const MAX_ELEMENTS = 500;
const MAX_ELEMENTS_JSON_CHARS = 512000;
const MAX_TITLE_RUNES = 160;
const MAX_SECTION_RUNES = 160;
const CANVAS_BACKGROUNDS = ['blank', 'dots', 'grid', 'lines'];
const DEFAULT_BACKGROUND = 'dots';
const DEFAULT_SECTION = 'Notes';
const MAX_DOCUMENT_PATH_RUNES = 1500; // catalog.MaxPathLength
const TAURI_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

const UNAVAILABLE_MESSAGE = 'Le service est momentanément indisponible.';
const UNREADABLE_MESSAGE = 'Requête illisible.';
const NOT_CONFIGURED_MESSAGE = 'Notes indisponibles.';
const TOO_MANY_MESSAGE = 'Trop de tentatives. Réessaie dans une minute.';
const NOT_FOUND_MESSAGE = 'Canvas introuvable.';
const NO_SESSION_MESSAGE = 'Connecte-toi pour utiliser tes notes.';
const EXPIRED_MESSAGE = 'Session expirée. Reconnecte-toi.';
const INVALID_CANVAS_MESSAGE = 'Canvas invalide.';
const TOO_LARGE_MESSAGE = 'Canvas trop volumineux.';
const INVALID_BACKGROUND_MESSAGE = 'Fond de page invalide.';
const INVALID_SECTION_MESSAGE = 'Section invalide.';

const CANVAS_COLUMNS_SUMMARY = 'id,title,document_path,background,section,created_at,updated_at';
const CANVAS_COLUMNS_FULL = 'id,title,document_path,background,section,elements_json,created_at,updated_at';
// The list never selects elements_json, so a summary row cannot leak
// a canvas payload into list responses even if handlers change.
const SQL_LIST =
  `SELECT ${CANVAS_COLUMNS_SUMMARY} FROM canvases WHERE user_id=? ORDER BY updated_at DESC, id ASC LIMIT 100`;
const SQL_SELECT_BY_ID =
  `SELECT ${CANVAS_COLUMNS_FULL} FROM canvases WHERE id=? AND user_id=? LIMIT 1`;
const SQL_INSERT =
  'INSERT INTO canvases (id,user_id,title,document_path,elements_json,background,section) VALUES (?,?,?,?,?,?,?)';
const SQL_DELETE = 'DELETE FROM canvases WHERE id=? AND user_id=?';

/** Expected, safe-to-echo failures. Only instances cross to the client. */
export class CanvasesHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'CanvasesHttpError';
    this.status = status;
  }
}

/**
 * Serves /api/canvases* from D1 when enabled, otherwise returns null
 * (there is no Go fallback for canvases; the caller answers 404).
 * Also returns null for paths outside the prefix and for requests
 * carrying a non-D1 (legacy Appwrite) session cookie. Method
 * validation is mirrored here (405) as a safety net; worker/index.js
 * asserts the methods before calling.
 */
export async function handleCanvasesRequest(request, env, urlOrDeps, maybeDeps) {
  const deps = resolveDeps(urlOrDeps, maybeDeps);
  const pathname = requestPathname(request) || '';
  if (!pathname || (pathname !== CANVASES_PATH && !pathname.startsWith(`${CANVASES_PATH}/`))) {
    return null;
  }
  if (!env?.USER_DB || env.USER_DB_AUTH_ENABLED !== '1') {
    return null;
  }

  // Legacy Appwrite sessions keep the caller's null path untouched.
  const cookieInfo = sessionCookieInfo(request);
  if (cookieInfo.count > 0 && !cookieInfo.anyD1) {
    return null;
  }

  const randomId = typeof deps?.randomId === 'function' ? deps.randomId : () => crypto.randomUUID();
  // deps.rateLimiter wins when present (even null); otherwise the binding.
  const rateLimiter =
    deps && Object.prototype.hasOwnProperty.call(deps, 'rateLimiter')
      ? deps.rateLimiter
      : env?.CANVASES_LIMITER;
  const db = env.USER_DB;
  const method = String(request?.method || '').toUpperCase();
  const ctx = { env, db, randomId, rateLimiter, pathname, method };

  try {
    if (pathname === CANVASES_PATH) {
      if (method === 'GET') {
        const limited = await checkRateLimit(request, ctx, 'canvas-list', false);
        if (limited) return limited;
        return await handleList(request, ctx);
      }
      if (method === 'POST') {
        const guard = await mutationGuard(request, ctx);
        if (guard) return guard;
        return await handleCreate(request, ctx);
      }
      return methodNotAllowed(method);
    }

    const id = decodePathSegment(pathname.slice(CANVASES_PATH.length + 1));
    if (!id || id.includes('/') || !isValidId(id)) {
      return errorResponse(404, NOT_FOUND_MESSAGE);
    }
    if (method === 'GET') {
      const limited = await checkRateLimit(request, ctx, 'canvas-list', false);
      if (limited) return limited;
      return await handleGet(request, ctx, id);
    }
    if (method === 'PUT') {
      const guard = await mutationGuard(request, ctx);
      if (guard) return guard;
      return await handleUpdate(request, ctx, id);
    }
    if (method === 'DELETE') {
      const guard = await mutationGuard(request, ctx);
      if (guard) return guard;
      return await handleDelete(request, ctx, id);
    }
    return methodNotAllowed(method);
  } catch (error) {
    if (error instanceof CanvasesHttpError) {
      return errorResponse(error.status, error.message);
    }
    console.error('canvases:unhandled', error?.name, pathname);
    return errorResponse(503, UNAVAILABLE_MESSAGE);
  }
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleList(request, ctx) {
  const auth = await authenticate(request, ctx);
  if (auth.response) return auth.response;

  const rows = await selectAll(ctx.db, SQL_LIST, [auth.userId], ctx.pathname);
  return jsonResponse({
    ok: true,
    enabled: true,
    canvases: rows.map((row) => publicCanvas(row, false)),
  });
}

async function handleCreate(request, ctx) {
  const auth = await authenticate(request, ctx);
  if (auth.response) return auth.response;

  const body = await readJsonBody(request);
  const title = clip(asString(body.title), MAX_TITLE_RUNES);
  const documentPath = clip(asString(body.documentPath), MAX_DOCUMENT_PATH_RUNES);
  const background = validatedBackground(body).value ?? DEFAULT_BACKGROUND;
  const section = validatedSection(body).value ?? DEFAULT_SECTION;

  const id = String(ctx.randomId());
  await runWrite(
    ctx.db.prepare(SQL_INSERT).bind(id, auth.userId, title, documentPath, '[]', background, section),
    ctx.pathname,
  );
  const created = await selectOne(ctx.db, SQL_SELECT_BY_ID, [id, auth.userId], ctx.pathname);
  if (!created) throw httpError(503, UNAVAILABLE_MESSAGE);
  return jsonResponse(
    { ok: true, canvas: publicCanvas(created, true) },
    { status: 201 },
  );
}

async function handleGet(request, ctx, id) {
  const auth = await authenticate(request, ctx);
  if (auth.response) return auth.response;

  const row = await selectOne(ctx.db, SQL_SELECT_BY_ID, [id, auth.userId], ctx.pathname);
  if (!row) throw httpError(404, NOT_FOUND_MESSAGE);
  return jsonResponse({ ok: true, canvas: publicCanvas(row, true) });
}

/**
 * Validates the whole elements payload before touching the row
 * (shape/count first, then the serialized size): a rejected PUT
 * leaves the stored canvas byte-identical. Elements stay required.
 * Title, background and section update only when the field is
 * present (title clipped to 160 runes, empty included; background
 * must be a known enum; section trimmed/clipped, empty -> 'Notes');
 * documentPath is never rewritten by PUT.
 */
async function handleUpdate(request, ctx, id) {
  const auth = await authenticate(request, ctx);
  if (auth.response) return auth.response;

  const body = await readJsonBody(request);
  const elementsJson = validateElements(body.elements);
  const hasTitle = Object.prototype.hasOwnProperty.call(body, 'title');
  const title = hasTitle ? clip(asString(body.title), MAX_TITLE_RUNES) : null;
  const background = validatedBackground(body);
  const section = validatedSection(body);

  const existing = await selectOne(ctx.db, SQL_SELECT_BY_ID, [id, auth.userId], ctx.pathname);
  if (!existing) throw httpError(404, NOT_FOUND_MESSAGE);

  const sets = [];
  const params = [];
  if (hasTitle) {
    sets.push('title=?');
    params.push(title);
  }
  sets.push('elements_json=?');
  params.push(elementsJson);
  if (background.present) {
    sets.push('background=?');
    params.push(background.value);
  }
  if (section.present) {
    sets.push('section=?');
    params.push(section.value);
  }
  params.push(id, auth.userId);
  const sql =
    `UPDATE canvases SET ${sets.join(', ')}, updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?`;
  await runWrite(ctx.db.prepare(sql).bind(...params), ctx.pathname);

  const updated = await selectOne(ctx.db, SQL_SELECT_BY_ID, [id, auth.userId], ctx.pathname);
  if (!updated) throw httpError(503, UNAVAILABLE_MESSAGE);
  return jsonResponse({ ok: true, canvas: publicCanvas(updated, true) });
}

/**
 * Background is optional: absent means "not provided" ({present:false});
 * a provided value must be one of the known page backgrounds.
 */
function validatedBackground(body) {
  if (!Object.prototype.hasOwnProperty.call(body, 'background')) {
    return { present: false, value: null };
  }
  const value = body.background;
  if (typeof value !== 'string' || !CANVAS_BACKGROUNDS.includes(value)) {
    throw httpError(400, INVALID_BACKGROUND_MESSAGE);
  }
  return { present: true, value };
}

/**
 * Section is optional: absent means "not provided" ({present:false});
 * a provided non-string is a 400, a string is trimmed (Go space) and
 * clipped to 160 runes, and an empty result falls back to 'Notes'.
 */
function validatedSection(body) {
  if (!Object.prototype.hasOwnProperty.call(body, 'section')) {
    return { present: false, value: null };
  }
  if (typeof body.section !== 'string') {
    throw httpError(400, INVALID_SECTION_MESSAGE);
  }
  const value = clip(body.section, MAX_SECTION_RUNES);
  return { present: true, value: value || DEFAULT_SECTION };
}

/**
 * Scoped delete, idempotent like conversations: deleting a missing
 * or foreign canvas removes nothing and still answers ok.
 */
async function handleDelete(request, ctx, id) {
  const auth = await authenticate(request, ctx);
  if (auth.response) return auth.response;

  await runWrite(ctx.db.prepare(SQL_DELETE).bind(id, auth.userId), ctx.pathname);
  return jsonResponse({ ok: true });
}

// ---------------------------------------------------------------------------
// Element validation
// ---------------------------------------------------------------------------

/**
 * PUT contract: elements is a required array of at most 500 objects,
 * each with a non-empty string id/type, finite numeric x/y, and w/h
 * when present finite and >= 0. Returns the serialized JSON to store;
 * serialized payloads over 512000 runes are 'Canvas trop volumineux.',
 * every shape failure is 'Canvas invalide.'. Extra element fields
 * (text, colour, style, ...) pass through untouched.
 */
function validateElements(elements) {
  // pdf-page backdrops (<=500, layout-clamped client-side) don't count
  // toward the user-element cap; they carry no user content payload.
  const userElements = Array.isArray(elements)
    ? elements.filter((el) => el?.type !== 'pdf-page').length
    : 0;
  if (!Array.isArray(elements) || elements.length > MAX_ELEMENTS + 500 || userElements > MAX_ELEMENTS) {
    throw httpError(400, INVALID_CANVAS_MESSAGE);
  }
  for (const element of elements) {
    if (!element || typeof element !== 'object' || Array.isArray(element)) {
      throw httpError(400, INVALID_CANVAS_MESSAGE);
    }
    if (typeof element.id !== 'string' || trimGoSpace(element.id) === '') {
      throw httpError(400, INVALID_CANVAS_MESSAGE);
    }
    if (typeof element.type !== 'string' || trimGoSpace(element.type) === '') {
      throw httpError(400, INVALID_CANVAS_MESSAGE);
    }
    if (!isFiniteNumber(element.x) || !isFiniteNumber(element.y)) {
      throw httpError(400, INVALID_CANVAS_MESSAGE);
    }
    for (const key of ['w', 'h']) {
      if (Object.prototype.hasOwnProperty.call(element, key) && element[key] !== undefined) {
        if (!isFiniteNumber(element[key]) || element[key] < 0) {
          throw httpError(400, INVALID_CANVAS_MESSAGE);
        }
      }
    }
    // Known-field validation (mirrors src/notes/canvasModel.js): a poisoned
    // element must not persist and crash the owner's notes UI on load.
    for (const key of ['text', 'color', 'src', 'caption']) {
      if (element[key] !== undefined && element[key] !== null && typeof element[key] !== 'string') {
        throw httpError(400, INVALID_CANVAS_MESSAGE);
      }
    }
    if (typeof element.color === 'string' && element.color.length > 64) {
      throw httpError(400, INVALID_CANVAS_MESSAGE);
    }
    if (element.shapeKind !== undefined && element.shapeKind !== null
      && !['rect', 'ellipse', 'arrow'].includes(element.shapeKind)) {
      throw httpError(400, INVALID_CANVAS_MESSAGE);
    }
    if (element.points !== undefined && element.points !== null) {
      if (!Array.isArray(element.points) || element.points.length > 2000) {
        throw httpError(400, INVALID_CANVAS_MESSAGE);
      }
      for (const point of element.points) {
        if (!point || typeof point !== 'object' || !isFiniteNumber(point.x) || !isFiniteNumber(point.y)) {
          throw httpError(400, INVALID_CANVAS_MESSAGE);
        }
      }
    }
    if (element.inkStyle !== undefined && element.inkStyle !== null
      && !['pen', 'highlighter'].includes(element.inkStyle)) {
      throw httpError(400, INVALID_CANVAS_MESSAGE);
    }
    if (element.tags !== undefined && element.tags !== null) {
      if (!Array.isArray(element.tags) || element.tags.length > 10) {
        throw httpError(400, INVALID_CANVAS_MESSAGE);
      }
      for (const tag of element.tags) {
        if (typeof tag !== 'string' || runeLength(tag) > 32) {
          throw httpError(400, INVALID_CANVAS_MESSAGE);
        }
      }
    }
    if (element.type === 'table') {
      if (!Array.isArray(element.rows) || element.rows.length < 1 || element.rows.length > 20) {
        throw httpError(400, INVALID_CANVAS_MESSAGE);
      }
      for (const row of element.rows) {
        if (!Array.isArray(row) || row.length < 1 || row.length > 10) {
          throw httpError(400, INVALID_CANVAS_MESSAGE);
        }
        for (const cell of row) {
          if (typeof cell !== 'string' || runeLength(cell) > 500) {
            throw httpError(400, INVALID_CANVAS_MESSAGE);
          }
        }
      }
    }
    if (element.type === 'link') {
      if (element.url !== undefined && element.url !== null
        && (typeof element.url !== 'string' || runeLength(element.url) > 2000
          || !/^(https?:\/\/|mailto:)/i.test(element.url))) {
        throw httpError(400, INVALID_CANVAS_MESSAGE);
      }
      if (element.title !== undefined && element.title !== null
        && (typeof element.title !== 'string' || runeLength(element.title) > 200)) {
        throw httpError(400, INVALID_CANVAS_MESSAGE);
      }
    }
  }

  let json;
  try {
    json = JSON.stringify(elements);
  } catch {
    throw httpError(400, INVALID_CANVAS_MESSAGE);
  }
  if (typeof json !== 'string' || runeLength(json) > MAX_ELEMENTS_JSON_CHARS) {
    throw httpError(400, TOO_LARGE_MESSAGE);
  }
  return json;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// ---------------------------------------------------------------------------
// Guards and authentication (mirrors worker/annotations.js)
// ---------------------------------------------------------------------------

/**
 * Mutation pre-flight, in order: CSRF guard (content type + origin),
 * then the fail-closed rate limiter. Both run before auth and body
 * parsing, as in annotations/favorites.
 */
async function mutationGuard(request, ctx) {
  const csrf = csrfGuardResponse(request, ctx);
  if (csrf) return csrf;
  return checkRateLimit(request, ctx, 'canvas', true);
}

function csrfGuardResponse(request, ctx) {
  const contentType = getHeader(request, 'Content-Type').split(';')[0].trim().toLowerCase();
  // The reader's DELETE sends no body and no Content-Type; requiring
  // JSON there would break deletes. POST/PUT always require it;
  // DELETE only rejects a present-but-wrong Content-Type. The Origin
  // check applies to every mutation regardless (annotations.js).
  const requiresJson = ctx.method === 'POST' || ctx.method === 'PUT' || ctx.method === 'PATCH';
  if (contentType !== 'application/json' && (requiresJson || contentType !== '')) {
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

  const extra = String(ctx.env?.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (extra.includes(origin)) return null;
  return errorResponse(403, 'Origine non autorisée.');
}

/**
 * Mutations fail closed without a limiter (503); reads proceed
 * without one but are still 429 when a present limiter denies.
 * A throwing limiter is treated like a missing one.
 */
async function checkRateLimit(request, ctx, keyPrefix, failClosed) {
  const rateLimiter = ctx.rateLimiter;
  if (!rateLimiter || typeof rateLimiter.limit !== 'function') {
    return failClosed ? errorResponse(503, NOT_CONFIGURED_MESSAGE) : null;
  }

  let result;
  try {
    result = await rateLimiter.limit({ key: `${keyPrefix}:${clientIp(request)}` });
  } catch (error) {
    console.error('canvases:unhandled', error?.name, ctx.pathname);
    return failClosed ? errorResponse(503, NOT_CONFIGURED_MESSAGE) : null;
  }
  if (!result || result.success !== true) {
    return errorResponse(429, TOO_MANY_MESSAGE, { 'Retry-After': '60' });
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
  const groups = [...head, ...Array(missing).fill('0'), ...tail].map(
    (g) => g.replace(/^0+(?=.)/, '') || '0',
  );
  return groups.slice(0, 4).join(':');
}

/**
 * Resolves the D1 session cookie to a user_id. The gate above has
 * already diverted non-D1 cookies to null, so reaching here means:
 * no cookie (401 login message), duplicate cookies (401), or a
 * `d1_` cookie (DB lookup; invalid/expired -> 401 + clear cookie).
 */
async function authenticate(request, ctx) {
  const info = sessionCookieInfo(request);
  if (info.count === 0 || info.count > 1) {
    return { response: errorResponse(401, NO_SESSION_MESSAGE) };
  }
  if (!info.first.startsWith('d1_')) {
    // Unreachable through the gate, kept fail-safe.
    return { response: errorResponse(401, NO_SESSION_MESSAGE) };
  }
  let userId = null;
  try {
    userId = await resolveD1SessionUserId(ctx.db, info.first);
  } catch (error) {
    console.error('canvases:unhandled', error?.name, ctx.pathname);
    return { response: errorResponse(503, UNAVAILABLE_MESSAGE) };
  }
  if (userId) return { userId };
  return {
    response: errorResponse(401, EXPIRED_MESSAGE, {
      'Set-Cookie': clearSessionCookieValue(request),
    }),
  };
}

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

function publicCanvas(row, withElements) {
  const canvas = {
    id: asString(row?.id),
    title: asString(row?.title),
    documentPath: asString(row?.document_path),
    background: asString(row?.background) || DEFAULT_BACKGROUND,
    section: asString(row?.section) || DEFAULT_SECTION,
  };
  if (withElements) {
    canvas.elements = parseElements(row?.elements_json);
  }
  canvas.createdAt = asString(row?.created_at);
  canvas.updatedAt = asString(row?.updated_at);
  return canvas;
}

function parseElements(raw) {
  if (typeof raw !== 'string' || raw === '') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// DB helpers (bound parameters everywhere)
// ---------------------------------------------------------------------------

async function selectAll(db, sql, params, pathname) {
  let result;
  try {
    result = await db.prepare(sql).bind(...params).all();
  } catch (error) {
    console.error('canvases:unhandled', error?.name, pathname);
    throw httpError(503, UNAVAILABLE_MESSAGE);
  }
  return Array.isArray(result?.results) ? result.results : [];
}

async function selectOne(db, sql, params, pathname) {
  let row;
  try {
    row = await db.prepare(sql).bind(...params).first();
  } catch (error) {
    console.error('canvases:unhandled', error?.name, pathname);
    throw httpError(503, UNAVAILABLE_MESSAGE);
  }
  return row || null;
}

async function runWrite(statement, pathname) {
  try {
    return await statement.run();
  } catch (error) {
    console.error('canvases:unhandled', error?.name, pathname);
    throw httpError(503, UNAVAILABLE_MESSAGE);
  }
}

// ---------------------------------------------------------------------------
// Small helpers (mirrors worker/favorites.js / worker/annotations.js)
// ---------------------------------------------------------------------------

function resolveDeps(urlOrDeps, maybeDeps) {
  // Tolerate the annotations-style (request, env, url, deps) shape.
  if (urlOrDeps && typeof urlOrDeps === 'object' && typeof urlOrDeps.pathname === 'string') {
    return maybeDeps || {};
  }
  return urlOrDeps || {};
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

/** Mirrors Go clipRunes after TrimSpace: at most maxChars runes. */
function clip(value, maxChars) {
  const trimmed = trimGoSpace(String(value ?? ''));
  const runes = [...trimmed];
  return runes.length <= maxChars ? trimmed : runes.slice(0, maxChars).join('');
}

function runeLength(value) {
  return [...String(value ?? '')].length;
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

function asString(value) {
  return typeof value === 'string' ? value : '';
}

function httpError(status, message) {
  return new CanvasesHttpError(status, message);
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

/** Reads at most 1 MiB from the request body, then parses a JSON object. */
async function readJsonBody(request) {
  const declaredLength = getHeader(request, 'Content-Length').trim();
  if (declaredLength !== '') {
    const declared = Number(declaredLength);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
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
        if (total > MAX_BODY_BYTES) throw httpError(400, UNREADABLE_MESSAGE);
        chunks.push(value);
      }
    } catch (error) {
      try {
        await reader.cancel();
      } catch {
        // Stream already closed: nothing to cancel.
      }
      if (error instanceof CanvasesHttpError) throw error;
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
    if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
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

function requestPathname(request) {
  try {
    return new URL(request?.url).pathname;
  } catch {
    const raw = String(request?.url || '');
    return raw.startsWith('/') ? raw.split('?')[0] : '';
  }
}

function decodePathSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function sessionCookieValues(request) {
  const header = getHeader(request, 'Cookie');
  if (!header) return [];
  const values = [];
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    if (trimmed.slice(0, eq).trim() !== 'enise_session') continue;
    let value = trimmed.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    values.push(value);
  }
  return values;
}

/**
 * Cookie snapshot for the gate. A request is only diverted to null
 * when it carries session cookie(s) and none of them is a D1
 * (`d1_`-prefixed) one; duplicate cookies containing a D1 value are
 * an invalid D1 session (annotations pattern), handled in authenticate().
 */
function sessionCookieInfo(request) {
  const values = sessionCookieValues(request);
  return {
    values,
    count: values.length,
    first: values[0] || '',
    anyD1: values.some((value) => value.startsWith('d1_')),
  };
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
