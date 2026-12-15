// Chat conversation history backed by Cloudflare D1.
// Opt-in only: the caller falls back to the Go proxy unless USER_DB is
// bound and USER_DB_AUTH_ENABLED is exactly '1'. Only D1 sessions
// (`d1_` cookie prefix, worker/auth.js) are served here; legacy
// Appwrite session cookies return null so the Go/Appwrite path keeps
// owning them untouched. Mirrors the Go contract in
// backend/internal/api/chat.go (handleChatHistory) and
// backend/internal/appwrite/chats.go (ChatConversation / ChatMessage),
// and the Worker guard patterns in worker/annotations.js (CSRF guard,
// fail-closed limiter, streamed body cap, scoped bound SQL).
//
// Response-shape choices forced by the two frontends:
//   - The shared D1 contract names the message text `body` and its
//     citations `sources` (the stored JSON string, '' when none). The
//     current LibraryChat.jsx restore expects the Go public names
//     `text` and `documents` (parsed array). Both aliases are emitted
//     (`text` === `body`, `documents` === parsed `sources`) so either
//     restore path reads the same row.
//   - Unknown conversation ids answer 404 'Conversation introuvable.'.
//     Go surfaces Appwrite's row_not_found through a generic French
//     refusal; the D1 contract prescribes this clearer message instead.
//   - First-message titles clip at 80 runes (shared contract, frontend
//     fallback), while explicit/provided titles clip at 160 runes and
//     previews at 160 runes, as in chats.go.

import { resolveD1SessionUserId } from './auth.js';

const CONVERSATIONS_PATH = '/api/chat/conversations';
const MAX_BODY_BYTES = 32 * 1024;
const MAX_MESSAGE_RUNES = 8000; // Go chatBodyRunes (appwrite/chats.go)
const MAX_TITLE_RUNES = 160; // Go chatTitleRunes
const MAX_FIRST_TITLE_RUNES = 80;
const MAX_PREVIEW_RUNES = 160; // Go chatPreviewRunes
// catalog.MaxPathLength (backend/internal/catalog): bucket paths may
// run to 1500 runes. The former 512 cap truncated longer contextPaths,
// so they never matched the document on list/restore and the reader
// silently fell back to the device cache.
const MAX_CONTEXT_PATH_RUNES = 1500;
const MAX_MESSAGES_PER_CONVERSATION = 1000;
const TAURI_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

const UNAVAILABLE_MESSAGE = 'Le service est momentanément indisponible.';
const UNREADABLE_MESSAGE = 'Requête illisible.';
const NOT_CONFIGURED_MESSAGE = 'Conversations indisponibles.';
const TOO_MANY_MESSAGE = 'Trop de tentatives. Réessaie dans une minute.';
const NOT_FOUND_MESSAGE = 'Conversation introuvable.';
const NO_SESSION_MESSAGE = 'Connecte-toi pour voir tes conversations.';
const EXPIRED_MESSAGE = 'Session expirée. Reconnecte-toi.';
const INVALID_MESSAGE = 'Message invalide.';

const CONVERSATION_COLUMNS =
  'id,user_id,title,preview,context_path,created_at,updated_at';
const MESSAGE_COLUMNS =
  'id,user_id,conversation_id,role,seq,body,sources,created_at,updated_at';
// Go lists with orderDesc("$updatedAt"), limit 30; the D1 contract
// widens the bound to 100 with id as a deterministic tie-break.
const SQL_LIST =
  `SELECT ${CONVERSATION_COLUMNS} FROM conversations WHERE user_id=? ORDER BY updated_at DESC, id ASC LIMIT 100`;
const SQL_SELECT_CONVERSATION_BY_ID =
  `SELECT ${CONVERSATION_COLUMNS} FROM conversations WHERE id=? AND user_id=? LIMIT 1`;
const SQL_SELECT_MESSAGE_BY_ID =
  `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id=? AND user_id=? LIMIT 1`;
const SQL_LIST_MESSAGES =
  `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE conversation_id=? AND user_id=? ORDER BY seq ASC LIMIT ${MAX_MESSAGES_PER_CONVERSATION}`;
const SQL_INSERT_CONVERSATION =
  'INSERT INTO conversations (id,user_id,title,preview,context_path) VALUES (?,?,?,?,?)';
// seq is allocated by the database in the same statement, so two
// concurrent appends cannot collide on MAX(seq)+1 computed in JS.
const SQL_INSERT_MESSAGE =
  'INSERT INTO messages (id,user_id,conversation_id,role,seq,body,sources) VALUES (?,?,?,?,(SELECT COALESCE(MAX(seq),-1)+1 FROM messages WHERE conversation_id=?),?,?)';
const SQL_UPDATE_CONVERSATION_WITH_TITLE =
  'UPDATE conversations SET title=?, preview=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?';
const SQL_UPDATE_CONVERSATION =
  'UPDATE conversations SET preview=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?';
const SQL_DELETE_MESSAGES = 'DELETE FROM messages WHERE conversation_id=? AND user_id=?';
const SQL_DELETE_CONVERSATION = 'DELETE FROM conversations WHERE id=? AND user_id=?';

/** Expected, safe-to-echo failures. Only instances cross to the client. */
export class ConversationsHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ConversationsHttpError';
    this.status = status;
  }
}

/**
 * Serves /api/chat/conversations* from D1 when enabled, otherwise
 * returns null so the caller can fall back to proxyGoChat. Also
 * returns null for paths outside the prefix and for requests
 * carrying a non-D1 (legacy Appwrite) session cookie. Method
 * validation is mirrored here (405) as a safety net; worker/index.js
 * asserts the methods before calling.
 */
export async function handleConversationsRequest(request, env, urlOrDeps, maybeDeps) {
  const deps = resolveDeps(urlOrDeps, maybeDeps);
  const pathname = requestPathname(request) || '';
  if (!pathname || (pathname !== CONVERSATIONS_PATH && !pathname.startsWith(`${CONVERSATIONS_PATH}/`))) {
    return null;
  }
  if (!env?.USER_DB || env.USER_DB_AUTH_ENABLED !== '1') {
    return null;
  }

  // Legacy Appwrite sessions keep the Go proxy path untouched.
  const cookieInfo = sessionCookieInfo(request);
  if (cookieInfo.count > 0 && !cookieInfo.anyD1) {
    return null;
  }

  const randomId = typeof deps?.randomId === 'function' ? deps.randomId : () => crypto.randomUUID();
  // deps.rateLimiter wins when present (even null); otherwise the binding.
  const rateLimiter =
    deps && Object.prototype.hasOwnProperty.call(deps, 'rateLimiter')
      ? deps.rateLimiter
      : env?.CHAT_HISTORY_LIMITER;
  const db = env.USER_DB;
  const method = String(request?.method || '').toUpperCase();
  const ctx = { env, db, randomId, rateLimiter, pathname, method };

  try {
    if (pathname === CONVERSATIONS_PATH) {
      if (method === 'GET') {
        const limited = await checkRateLimit(request, ctx, 'chat-hist-list', false);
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

    const rest = pathname.slice(CONVERSATIONS_PATH.length + 1);

    // POST /api/chat/conversations/:id/messages
    if (rest.endsWith('/messages')) {
      const id = decodePathSegment(rest.slice(0, -'/messages'.length));
      if (!id || id.includes('/') || !isValidId(id)) {
        return errorResponse(404, NOT_FOUND_MESSAGE);
      }
      if (method !== 'POST') return methodNotAllowed(method);
      const guard = await mutationGuard(request, ctx);
      if (guard) return guard;
      return await handleAppendMessage(request, ctx, id);
    }

    const id = decodePathSegment(rest);
    if (!id || id.includes('/') || !isValidId(id)) {
      return errorResponse(404, NOT_FOUND_MESSAGE);
    }
    if (method === 'GET') {
      const limited = await checkRateLimit(request, ctx, 'chat-hist-list', false);
      if (limited) return limited;
      return await handleDetail(request, ctx, id);
    }
    if (method === 'DELETE') {
      const guard = await mutationGuard(request, ctx);
      if (guard) return guard;
      return await handleDelete(request, ctx, id);
    }
    return methodNotAllowed(method);
  } catch (error) {
    if (error instanceof ConversationsHttpError) {
      return errorResponse(error.status, error.message);
    }
    console.error('conversations:unhandled', error?.name, pathname);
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
  return jsonResponse({ ok: true, enabled: true, items: rows.map(publicConversation) });
}

async function handleCreate(request, ctx) {
  const auth = await authenticate(request, ctx);
  if (auth.response) return auth.response;

  const body = await readJsonBody(request);
  const title = clip(asString(body.title), MAX_TITLE_RUNES);
  const contextPath = clip(asString(body.contextPath), MAX_CONTEXT_PATH_RUNES);

  const id = String(ctx.randomId());
  await runWrite(
    ctx.db.prepare(SQL_INSERT_CONVERSATION).bind(id, auth.userId, title, '', contextPath),
    ctx.pathname,
  );
  const created = await selectOne(ctx.db, SQL_SELECT_CONVERSATION_BY_ID, [id, auth.userId], ctx.pathname);
  if (!created) throw httpError(503, UNAVAILABLE_MESSAGE);
  return jsonResponse({ ok: true, conversation: publicConversation(created) }, { status: 201 });
}

async function handleDetail(request, ctx, id) {
  const auth = await authenticate(request, ctx);
  if (auth.response) return auth.response;

  const conversation = await selectOne(
    ctx.db,
    SQL_SELECT_CONVERSATION_BY_ID,
    [id, auth.userId],
    ctx.pathname,
  );
  if (!conversation) throw httpError(404, NOT_FOUND_MESSAGE);

  const rows = await selectAll(ctx.db, SQL_LIST_MESSAGES, [id, auth.userId], ctx.pathname);
  return jsonResponse({
    ok: true,
    conversationId: id,
    messages: rows.map(publicMessage),
  });
}

async function handleAppendMessage(request, ctx, id) {
  const auth = await authenticate(request, ctx);
  if (auth.response) return auth.response;

  const body = await readJsonBody(request);
  const role = asString(body.role);
  if (role !== 'user' && role !== 'assistant') {
    throw httpError(400, INVALID_MESSAGE);
  }
  const text = trimGoSpace(asString(body.body));
  if (text === '' || runeLength(text) > MAX_MESSAGE_RUNES) {
    throw httpError(400, INVALID_MESSAGE);
  }
  const citations =
    body.citations !== undefined
      ? body.citations
      : body.sources !== undefined
        ? body.sources
        : body.documents;
  const sources = encodeCitations(citations);

  const conversation = await selectOne(
    ctx.db,
    SQL_SELECT_CONVERSATION_BY_ID,
    [id, auth.userId],
    ctx.pathname,
  );
  if (!conversation) throw httpError(404, NOT_FOUND_MESSAGE);

  const messageId = String(ctx.randomId());
  await runWrite(
    ctx.db
      .prepare(SQL_INSERT_MESSAGE)
      .bind(messageId, auth.userId, id, role, id, text, sources),
    ctx.pathname,
  );

  const preview = clip(text, MAX_PREVIEW_RUNES);
  if (trimGoSpace(asString(conversation.title)) === '') {
    await runWrite(
      ctx.db
        .prepare(SQL_UPDATE_CONVERSATION_WITH_TITLE)
        .bind(clip(text, MAX_FIRST_TITLE_RUNES), preview, id, auth.userId),
      ctx.pathname,
    );
  } else {
    await runWrite(
      ctx.db.prepare(SQL_UPDATE_CONVERSATION).bind(preview, id, auth.userId),
      ctx.pathname,
    );
  }

  const created = await selectOne(
    ctx.db,
    SQL_SELECT_MESSAGE_BY_ID,
    [messageId, auth.userId],
    ctx.pathname,
  );
  if (!created) throw httpError(503, UNAVAILABLE_MESSAGE);
  return jsonResponse({ ok: true, message: publicMessage(created) }, { status: 201 });
}

/**
 * Scoped delete, idempotent by contract: deleting a missing or
 * foreign conversation removes nothing and still answers ok, so the
 * client can retry deletes without special-casing 404s.
 */
async function handleDelete(request, ctx, id) {
  const auth = await authenticate(request, ctx);
  if (auth.response) return auth.response;

  await runWrite(
    ctx.db.prepare(SQL_DELETE_MESSAGES).bind(id, auth.userId),
    ctx.pathname,
  );
  await runWrite(
    ctx.db.prepare(SQL_DELETE_CONVERSATION).bind(id, auth.userId),
    ctx.pathname,
  );
  return jsonResponse({ ok: true });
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
  return checkRateLimit(request, ctx, 'chat-hist', true);
}

function csrfGuardResponse(request, ctx) {
  const contentType = getHeader(request, 'Content-Type').split(';')[0].trim().toLowerCase();
  // The reader's DELETE sends no body and no Content-Type; requiring
  // JSON there would break deletes. POST always requires it; DELETE
  // only rejects a present-but-wrong Content-Type. The Origin check
  // applies to every mutation regardless (annotations.js pattern).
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
    console.error('conversations:unhandled', error?.name, ctx.pathname);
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
 * already diverted non-D1 cookies to the Go proxy, so reaching here
 * means: no cookie (401 login message), duplicate cookies (401), or
 * a `d1_` cookie (DB lookup; invalid/expired -> 401 + clear cookie).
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
    console.error('conversations:unhandled', error?.name, ctx.pathname);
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
// Public shapes (mirror Go ChatConversation / ChatMessage + D1 aliases)
// ---------------------------------------------------------------------------

function publicConversation(row) {
  return {
    id: asString(row?.id),
    title: asString(row?.title),
    preview: asString(row?.preview),
    contextPath: asString(row?.context_path),
    updatedAt: asString(row?.updated_at),
  };
}

function publicMessage(row) {
  const body = asString(row?.body);
  const sources = asString(row?.sources);
  const seq = Number(row?.seq);
  return {
    id: asString(row?.id),
    conversationId: asString(row?.conversation_id),
    role: asString(row?.role) === 'assistant' ? 'assistant' : 'user',
    body,
    // Go public name (ChatMessage.Text); current LibraryChat restore
    // reads `text`, the D1 contract reads `body` — same string.
    text: body,
    // Stored JSON string ('' when none), as the D1 restore parses it.
    sources,
    // Go public name with the same value already parsed.
    documents: parseSources(sources),
    seq: Number.isFinite(seq) ? Math.trunc(seq) : 0,
    createdAt: asString(row?.created_at),
  };
}

/**
 * Mirrors Go storage (chats.go encodeSources): no citations -> '';
 * otherwise the JSON text. String inputs are stored trimmed so a
 * client that already serialized its citations round-trips().
 */
function encodeCitations(citations) {
  if (citations === undefined || citations === null) return '';
  if (typeof citations === 'string') return trimGoSpace(citations);
  if (typeof citations !== 'object') return '';
  if (Array.isArray(citations) && citations.length === 0) return '';
  try {
    return JSON.stringify(citations);
  } catch {
    return '';
  }
}

function parseSources(raw) {
  if (typeof raw !== 'string' || trimGoSpace(raw) === '') return [];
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
    console.error('conversations:unhandled', error?.name, pathname);
    throw httpError(503, UNAVAILABLE_MESSAGE);
  }
  return Array.isArray(result?.results) ? result.results : [];
}

async function selectOne(db, sql, params, pathname) {
  let row;
  try {
    row = await db.prepare(sql).bind(...params).first();
  } catch (error) {
    console.error('conversations:unhandled', error?.name, pathname);
    throw httpError(503, UNAVAILABLE_MESSAGE);
  }
  return row || null;
}

async function runWrite(statement, pathname) {
  try {
    return await statement.run();
  } catch (error) {
    console.error('conversations:unhandled', error?.name, pathname);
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
  return new ConversationsHttpError(status, message);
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

/** Reads at most 32 KiB from the request body, then parses a JSON object. */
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
      if (error instanceof ConversationsHttpError) throw error;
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
 * Cookie snapshot for the gate. A request is only diverted to the Go
 * proxy when it carries session cookie(s) and none of them is a D1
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
