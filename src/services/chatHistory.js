import { apiCredentials, apiUrl } from '../utils/runtime.js';

// Reader assistant history persistence.
//
// Authenticated readers store each document conversation on the account
// through the conversations API (see the D1 contract in
// loadHistoryForDocument). Guests — and authenticated sessions whose
// backend predates that API (the legacy Go backend answers create/append
// with 405) — fall back to a small device cache in localStorage, keyed by
// document path. The guest cache is flushed to the account after login.
//
// Reader messages use the shape rendered by ReaderAssistant:
//   { id, role: 'user' | 'assistant', text, citations? }
// Server rows use { id, conversationId, role, body, sources, seq,
// createdAt } where `sources` is a JSON string of citations (or '').
// toReaderMessages() is the only place that knows both shapes.

// contextPath tagging every library-assistant conversation stored
// through the conversations API (reader conversations use the document
// path instead). historyEntriesFromPayload stays generic: filtering by
// this path is the caller's choice, not the projection's.
export const LIBRARY_CONTEXT_PATH = 'bibliothèque';

export const GUEST_HISTORY_KEY = 'enise-assistant-history-v1';
export const GUEST_MAX_MESSAGES_PER_PATH = 100;
export const GUEST_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const GUEST_MAX_JSON_BYTES = 1_000_000;

// ---------------------------------------------------------------------------
// Request helpers (same conventions as services/chat.js)
// ---------------------------------------------------------------------------

function apiError(payload, status, fallback) {
  const error = new Error(payload?.error || payload?.message || fallback);
  error.status = status;
  return error;
}

async function requestJson(path, { method = 'GET', body, signal } = {}) {
  const response = await fetch(apiUrl(path), {
    method,
    ...(signal ? { signal } : {}),
    credentials: apiCredentials(),
    headers: {
      Accept: 'application/json',
      // The worker CSRF guard requires a JSON content type on mutations.
      ...(method !== 'GET' && method !== 'HEAD' ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw apiError(payload, response.status, 'Historique de conversation indisponible.');
  }
  return payload;
}

export function listConversationsRaw(signal) {
  return requestJson('/api/chat/conversations', { signal });
}

export function loadConversationRaw(id, signal) {
  return requestJson(`/api/chat/conversations/${encodeURIComponent(id)}`, { signal });
}

export function createConversation({ title, contextPath } = {}) {
  return requestJson('/api/chat/conversations', {
    method: 'POST',
    body: {
      ...(title ? { title: String(title) } : {}),
      ...(contextPath ? { contextPath: String(contextPath) } : {}),
    },
  });
}

export function appendMessage(id, { role, body, citations } = {}) {
  const bounded = boundCitations(citations);
  return requestJson(`/api/chat/conversations/${encodeURIComponent(id)}/messages`, {
    method: 'POST',
    body: {
      role: role === 'assistant' ? 'assistant' : 'user',
      body: String(body || ''),
      // The POST contract field is `citations`, while the D1 column read
      // back by GET is `sources` (a JSON string). Send both forms of the
      // same bounded evidence so either reader persists it identically.
      citations: bounded,
      sources: serializeCitationsForStorage(bounded),
    },
  });
}

export function deleteConversation(id) {
  return requestJson(`/api/chat/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ---------------------------------------------------------------------------
// Citation mapping (pure)
// ---------------------------------------------------------------------------
//
// CitationLink consumes citationId, page, verified and headingPath;
// markdownText consumes citationId, page, label and title;
// DocumentWorkspace.openCitation consumes sourcePath, sourceRevision,
// page, blockIds, segments, bbox, origin, verified and text. Only the
// bounded locators are stored: never the `text` quote or live-preview
// flags, which would bloat storage and could go stale across revisions.

function clipRunes(value, max) {
  const chars = Array.from(String(value));
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('');
}

function boundedStringList(value, maxItems = 10, maxRunes = 256) {
  if (!Array.isArray(value)) return undefined;
  const out = value
    .filter((item) => typeof item === 'string' || typeof item === 'number')
    .map((item) => clipRunes(item, maxRunes))
    .filter(Boolean)
    .slice(0, maxItems);
  return out.length ? out : undefined;
}

function boundCitation(citation) {
  if (!citation || typeof citation !== 'object') return null;
  const out = {};
  if (typeof citation.citationId === 'string' || typeof citation.citationId === 'number') {
    const id = clipRunes(citation.citationId, 64).trim();
    if (!id) return null;
    out.citationId = id;
  } else {
    return null;
  }
  for (const field of ['label', 'title', 'origin', 'sourcePath', 'sourceRevision', 'blockId']) {
    if (typeof citation[field] === 'string' && citation[field]) {
      out[field] = clipRunes(citation[field], 512);
    }
  }
  if (typeof citation.page === 'number' && Number.isFinite(citation.page)) {
    out.page = citation.page;
  }
  if (typeof citation.verified === 'boolean') out.verified = citation.verified;
  const headingPath = boundedStringList(citation.headingPath);
  if (headingPath) out.headingPath = headingPath;
  const blockIds = boundedStringList(citation.blockIds);
  if (blockIds) out.blockIds = blockIds;
  if (Array.isArray(citation.segments) && citation.segments.length) {
    out.segments = citation.segments.slice(0, 50);
  }
  if (citation.bbox && typeof citation.bbox === 'object') out.bbox = citation.bbox;
  return out;
}

/** Keep only the bounded citation fields the reader renders/navigates with. */
export function boundCitations(citations) {
  if (typeof citations === 'string') return parseStoredCitations(citations);
  if (!Array.isArray(citations)) return [];
  return citations.map(boundCitation).filter(Boolean);
}

export function serializeCitationsForStorage(citations) {
  const bounded = boundCitations(citations);
  return bounded.length ? JSON.stringify(bounded) : '';
}

export function parseStoredCitations(sources) {
  if (Array.isArray(sources)) return boundCitations(sources);
  if (typeof sources !== 'string' || !sources.trim()) return [];
  let parsed;
  try {
    parsed = JSON.parse(sources);
  } catch {
    return [];
  }
  // Tolerate a double-encoded string (a server that JSON-stringified an
  // already-serialised sources value).
  if (typeof parsed === 'string' && parsed.trim()) {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return [];
    }
  }
  return boundCitations(parsed);
}

export function toReaderMessages(rows) {
  if (!Array.isArray(rows)) return [];
  const messages = [];
  rows.forEach((row, index) => {
    if (!row || typeof row !== 'object') return;
    messages.push({
      id: row.id != null && row.id !== '' ? String(row.id) : `stored-${index}`,
      role: row.role === 'assistant' ? 'assistant' : 'user',
      text: String(row.body ?? row.text ?? row.content ?? ''),
      citations: row.sources ? parseStoredCitations(row.sources) : parseStoredCitations(row.citations ?? ''),
    });
  });
  return messages;
}

export function conversationTitleFor(text) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  return Array.from(normalized).slice(0, 80).join('');
}

// ---------------------------------------------------------------------------
// Guest (device) cache
// ---------------------------------------------------------------------------
//
// Stored shape (keyed by document sourcePath):
//   { [path]: { updatedAt: <ms>, serverUnsupported?: true,
//               messages: [{ id, clientId?, role, body, citations, createdAt }] } }
//
// Caps: last 100 messages per path, entries older than 7 days purged on
// read, and the whole JSON capped at ~1 MB by dropping the oldest paths
// (then the oldest messages) first.

const memoryStore = new Map();
const memoryStorage = {
  getItem: (key) => (memoryStore.has(key) ? memoryStore.get(key) : null),
  setItem: (key, value) => { memoryStore.set(key, String(value)); },
  removeItem: (key) => { memoryStore.delete(key); },
};

let storageOverride; // undefined = not overridden (tests only)

function resolveStorage() {
  if (storageOverride !== undefined) return storageOverride;
  try {
    if (typeof window !== 'undefined') return window.localStorage ?? memoryStorage;
    return globalThis.localStorage ?? memoryStorage;
  } catch {
    // Private mode / blocked storage: keep working in memory.
    return memoryStorage;
  }
}

/** Test hook: inject a storage stub, or reset with null. */
export function __setChatHistoryStorageForTests(storage) {
  storageOverride = storage ?? undefined;
  memoryStore.clear();
}

function toTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : 0;
  }
  return 0;
}

function normalizeGuestMessage(raw, index = 0, now = Date.now()) {
  const msg = raw && typeof raw === 'object' ? raw : {};
  const clientId = String(msg.clientId || msg.id || '');
  return {
    id: String(msg.id || msg.clientId || `guest-${index}`),
    ...(clientId ? { clientId } : {}),
    role: msg.role === 'assistant' ? 'assistant' : 'user',
    body: String(msg.body ?? msg.text ?? msg.content ?? ''),
    citations: msg.sources ? parseStoredCitations(msg.sources) : boundCitations(msg.citations),
    createdAt: toTimestamp(msg.createdAt) || now,
  };
}

function normalizeGuestEntry(raw, now = Date.now()) {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? raw.messages : null;
  if (!Array.isArray(list)) return null;
  const messages = list.map((msg, index) => normalizeGuestMessage(msg, index, now));
  const updatedAt = (raw && !Array.isArray(raw) ? toTimestamp(raw.updatedAt) : 0)
    || messages.reduce((max, msg) => Math.max(max, msg.createdAt || 0), 0);
  return {
    updatedAt,
    ...(raw && !Array.isArray(raw) && raw.serverUnsupported ? { serverUnsupported: true } : {}),
    messages,
  };
}

/** Pure pruning: expiry, per-path cap and the ~1 MB total guard. */
export function pruneGuestHistory(map, now = Date.now()) {
  const out = {};
  if (!map || typeof map !== 'object') return out;
  for (const [path, rawEntry] of Object.entries(map)) {
    if (!path) continue;
    const entry = normalizeGuestEntry(rawEntry, now);
    if (!entry || entry.messages.length === 0) continue;
    // Entries with no known age are treated as fresh; our own writes
    // always stamp updatedAt, so real entries still expire on time.
    if (entry.updatedAt && now - entry.updatedAt > GUEST_RETENTION_MS) continue;
    out[path] = {
      ...entry,
      updatedAt: entry.updatedAt || now,
      messages: entry.messages.slice(-GUEST_MAX_MESSAGES_PER_PATH),
    };
  }
  // Total-size guard: drop the oldest messages, then the oldest paths,
  // until the serialised cache fits. Bounded loop: every iteration
  // removes exactly one message or one path.
  const byteLength = (value) => {
    const json = JSON.stringify(value);
    return typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(json).length : json.length;
  };
  while (Object.keys(out).length && byteLength(out) > GUEST_MAX_JSON_BYTES) {
    let oldestPath = null;
    let oldestAt = Infinity;
    for (const [path, entry] of Object.entries(out)) {
      if (entry.updatedAt < oldestAt) {
        oldestAt = entry.updatedAt;
        oldestPath = path;
      }
    }
    if (!oldestPath) break;
    const entry = out[oldestPath];
    if (entry.messages.length > 1) entry.messages = entry.messages.slice(1);
    else delete out[oldestPath];
  }
  return out;
}

function persistGuestMap(map) {
  const storage = resolveStorage();
  try {
    storage?.setItem(GUEST_HISTORY_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

export function readGuestHistory(now = Date.now()) {
  let parsed = {};
  try {
    const raw = resolveStorage()?.getItem(GUEST_HISTORY_KEY);
    if (raw) {
      const value = JSON.parse(raw);
      if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value;
    }
  } catch {
    return {};
  }
  const pruned = pruneGuestHistory(parsed, now);
  // Persist the purge so expired entries do not come back on every read.
  if (Object.keys(pruned).length !== Object.keys(parsed).length) persistGuestMap(pruned);
  return pruned;
}

export function writeGuestHistory(map, now = Date.now()) {
  let pruned = pruneGuestHistory(map, now);
  // Quota failures (private mode, full storage): drop the oldest path
  // and retry instead of losing the whole cache at once.
  while (!persistGuestMap(pruned)) {
    const paths = Object.keys(pruned);
    if (!paths.length) break;
    let oldestPath = paths[0];
    for (const path of paths) {
      if (pruned[path].updatedAt < pruned[oldestPath].updatedAt) oldestPath = path;
    }
    delete pruned[oldestPath];
  }
  return pruned;
}

export function clearGuestHistoryForPath(path) {
  if (!path) return false;
  const map = readGuestHistory();
  const existed = Boolean(map[path]);
  if (existed) {
    delete map[path];
    writeGuestHistory(map);
  }
  return existed;
}

/** Stored guest messages for one document ([] when there are none). */
export function guestHistoryFor(path, now = Date.now()) {
  if (!path) return [];
  return readGuestHistory(now)[path]?.messages || [];
}

/**
 * The single local cache entry for one document ({ updatedAt,
 * messages }), or null. The history panel shows it read-only to
 * guests as their only conversation for the document.
 */
export function guestHistoryEntryFor(path, now = Date.now()) {
  if (!path) return null;
  const entry = readGuestHistory(now)[path];
  return entry ? { updatedAt: entry.updatedAt || 0, messages: entry.messages || [] } : null;
}

/**
 * Pure guest append: returns a new map (the input is not mutated),
 * skipping messages whose clientId (or id) is already stored for the
 * path, and keeping only the last 100 messages per path.
 */
export function appendGuestMessages(map, path, msgs, now = Date.now()) {
  const out = { ...(map && typeof map === 'object' ? map : {}) };
  if (!path) return out;
  const list = Array.isArray(msgs) ? msgs : msgs ? [msgs] : [];
  const existing = normalizeGuestEntry(out[path], now);
  const messages = existing ? [...existing.messages] : [];
  const seen = new Set();
  for (const stored of messages) {
    if (stored.clientId) seen.add(stored.clientId);
    if (stored.id) seen.add(stored.id);
  }
  let appended = false;
  list.forEach((msg, index) => {
    if (!msg || typeof msg !== 'object') return;
    const normalized = normalizeGuestMessage(msg, messages.length + index, now);
    if (!normalized.body.trim()) return;
    const keys = [normalized.clientId, normalized.id].filter(Boolean);
    if (keys.length && keys.some((key) => seen.has(key))) return;
    messages.push(normalized);
    keys.forEach((key) => seen.add(key));
    appended = true;
  });
  if (!appended && !existing) return out;
  out[path] = {
    updatedAt: appended ? now : existing.updatedAt || now,
    ...(existing?.serverUnsupported ? { serverUnsupported: true } : {}),
    messages: messages.slice(-GUEST_MAX_MESSAGES_PER_PATH),
  };
  return out;
}

function appendToGuestCache(path, msgs, authorUserId) {
  const next = appendGuestMessages(readGuestHistory(), path, msgs);
  // Stamp authenticated-origin fallbacks so a later flush under a
  // different account discards them instead of inheriting them.
  if (authorUserId && next[path]) next[path] = { ...next[path], authorUserId };
  writeGuestHistory(next);
  return next[path] || null;
}

// ---------------------------------------------------------------------------
// High-level history operations
// ---------------------------------------------------------------------------

/**
 * Millisecond timestamp for a stored history value: numbers and Dates
 * pass through, strings are parsed, and the D1 CURRENT_TIMESTAMP
 * rendering "YYYY-MM-DD HH:MM:SS" (UTC) — which some engines refuse —
 * is normalised before giving up. Unparseable values are 0.
 */
export function historyTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  const raw = String(value || '');
  let at = Date.parse(raw);
  if (Number.isNaN(at) && raw.includes(' ')) at = Date.parse(`${raw.replace(' ', 'T')}Z`);
  return Number.isNaN(at) ? 0 : at;
}

/**
 * One-line, length-capped error text safe to surface in the UI (for
 * example as a `title` attribute). Control characters are collapsed.
 */
export function sanitizeHistoryError(error, fallback = 'Historique indisponible.') {
  const candidate = typeof error?.message === 'string'
    ? error.message
    : typeof error === 'string' ? error : '';
  const raw = Array.from(candidate)
    .map((char) => {
      const code = char.codePointAt(0);
      return code <= 31 || code === 127 ? ' ' : char;
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  const clipped = Array.from(raw).slice(0, 200).join('').trim();
  return clipped || fallback;
}

/**
 * Pure projection of a conversations list payload for one document:
 * keep only entries whose contextPath is the document, newest first
 * (D1 timestamps included), capped at 20, shaped for the history
 * panel as { id, title, preview, updatedAt }. An empty title falls
 * back to the preview, then to a generic French label.
 */
export function historyEntriesFromPayload(payload, sourcePath) {
  if (!sourcePath) return [];
  const items = Array.isArray(payload) ? payload : Array.isArray(payload?.items) ? payload.items : [];
  return items
    .filter((item) => item && typeof item === 'object' && item.id && item.contextPath === sourcePath)
    .map((item) => {
      const preview = String(item.preview || '').trim();
      const title = String(item.title || '').trim();
      return {
        id: String(item.id),
        title: title || preview || 'Conversation sans titre',
        preview,
        updatedAt: item.updatedAt || '',
      };
    })
    .sort((a, b) => historyTime(b.updatedAt) - historyTime(a.updatedAt))
    .slice(0, 20);
}

const STORED_PREFIX_RUNES = 160;

/**
 * Best-effort flush dedupe (pure): drop guest messages whose role and
 * body prefix (first 160 runes, whitespace-normalised) already appear
 * in the last 50 stored messages of the target conversation. Server
 * rows carry no clientId, so this prefix match is the only signal;
 * identical guest repeats beyond the stored count are kept (multiset
 * consumption), and empty bodies pass through for the caller to skip.
 */
export function withoutAlreadyStoredMessages(storedMessages, guestMessages) {
  const list = Array.isArray(guestMessages) ? guestMessages : [];
  if (!Array.isArray(storedMessages) || !storedMessages.length) return [...list];
  const bodyOf = (msg) => String(msg?.body ?? msg?.text ?? msg?.content ?? '');
  const keyOf = (msg) => `${msg?.role === 'assistant' ? 'assistant' : 'user'}\u0000${
    Array.from(bodyOf(msg).replace(/\s+/g, ' ').trim()).slice(0, STORED_PREFIX_RUNES).join('')
  }`;
  const counts = new Map();
  for (const stored of storedMessages.slice(-50)) {
    if (!stored || typeof stored !== 'object' || !bodyOf(stored).trim()) continue;
    const key = keyOf(stored);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return list.filter((msg) => {
    if (!msg || typeof msg !== 'object' || !bodyOf(msg).trim()) return true;
    const key = keyOf(msg);
    const count = counts.get(key) || 0;
    if (!count) return true;
    counts.set(key, count - 1);
    return false;
  });
}

function guestRestored(sourcePath) {
  const messages = toReaderMessages(guestHistoryFor(sourcePath));
  return messages.length
    ? { conversationId: null, messages, source: 'local' }
    : { conversationId: null, messages: [], source: 'empty' };
}

/**
 * Load the reader history for one document.
 * Authenticated: the latest server conversation whose contextPath is the
 * document takes precedence; ANY server failure (401/404/405/network)
 * falls back to the guest cache for the path and reports the sanitized
 * `error` so the UI can say the server history was unavailable instead
 * of failing silently. Guests read the cache (never an `error`).
 * AbortError (caller cancellation) is rethrown, as it is not a server
 * answer. Returned messages are already in ReaderAssistant shape.
 */
export async function loadHistoryForDocument({ sourcePath, authenticated, signal } = {}) {
  if (!sourcePath) return { conversationId: null, messages: [], source: 'empty' };
  if (authenticated) {
    try {
      const payload = await listConversationsRaw(signal);
      const latest = historyEntriesFromPayload(payload, sourcePath)[0];
      if (latest) {
        const detail = await loadConversationRaw(latest.id, signal);
        return {
          conversationId: detail?.conversationId || latest.id,
          messages: toReaderMessages(detail?.messages),
          source: 'server',
        };
      }
      return guestRestored(sourcePath);
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error;
      return { ...guestRestored(sourcePath), error: sanitizeHistoryError(error) };
    }
  }
  return guestRestored(sourcePath);
}

function clientIdPair(clientIds) {
  if (Array.isArray(clientIds)) {
    return { userId: String(clientIds[0] || ''), assistantId: String(clientIds[1] || '') };
  }
  if (clientIds && typeof clientIds === 'object') {
    return {
      userId: String(clientIds.userId || clientIds.user || clientIds.userClientId || ''),
      assistantId: String(clientIds.assistantId || clientIds.assistant || clientIds.assistantClientId || ''),
    };
  }
  return { userId: '', assistantId: '' };
}

function conversationIdFrom(payload) {
  const id = payload?.conversation?.id || payload?.conversationId || payload?.id;
  return id ? String(id) : null;
}

/**
 * Persist one completed exchange (user + assistant). Authenticated
 * sessions append to the account conversation (creating it on first
 * use); on 405 or any other server failure the not-yet-stored part of
 * the exchange falls back to the guest cache. Guests always use the
 * cache. Empty texts are skipped.
 *
 * Returns `{ conversationId, stored, error? }` (backward compatible:
 * `conversationId` keeps its previous meaning — the id to keep using,
 * null for cache-only writes). `stored` says where the exchange
 * actually landed — 'server', 'local' (device cache, with the
 * sanitized server `error` when an authenticated write fell back) or
 * 'none' (nothing persisted) — so the UI can show whether the history
 * is on the account instead of failing silently.
 */
export async function appendExchange({ sourcePath, authenticated, conversationId, userText, assistantText, citations, clientIds, userId = null } = {}) {
  if (!sourcePath) return { conversationId: conversationId || null, stored: 'none' };
  const { userId: userClientId, assistantId: assistantClientId } = clientIdPair(clientIds);
  const exchange = [];
  if (String(userText || '').trim()) {
    exchange.push({
      id: userClientId || undefined,
      clientId: userClientId || undefined,
      role: 'user',
      body: String(userText),
      citations: [],
    });
  }
  if (String(assistantText || '').trim()) {
    exchange.push({
      id: assistantClientId || undefined,
      clientId: assistantClientId || undefined,
      role: 'assistant',
      body: String(assistantText),
      citations: boundCitations(citations),
    });
  }
  if (!exchange.length) return { conversationId: conversationId || null, stored: 'none' };

  if (authenticated) {
    let targetId = conversationId || null;
    let appendedCount = 0;
    try {
      if (!targetId) {
        const created = await createConversation({
          title: conversationTitleFor(userText || assistantText),
          contextPath: sourcePath,
        });
        targetId = conversationIdFrom(created);
        if (!targetId) {
          const error = new Error('Conversation illisible.');
          error.status = 502;
          throw error;
        }
      }
      for (const msg of exchange) {
        await appendMessage(targetId, { role: msg.role, body: msg.body, citations: msg.citations });
        appendedCount += 1;
      }
      return { conversationId: targetId, stored: 'server' };
    } catch (error) {
      // Legacy Go backend (405 on create/messages), expired session or
      // network failure: keep the not-yet-stored part of the exchange
      // on this device instead of losing it (messages already appended
      // stay on the server only, so a retry cannot duplicate them via
      // the cache). The next turns retry the server path first.
      const failure = sanitizeHistoryError(error);
      try {
        const entry = appendToGuestCache(sourcePath, exchange.slice(appendedCount), userId);
        if (entry) {
          return { conversationId: targetId || conversationId || null, stored: 'local', error: failure };
        }
      } catch {
        // Cache write failed too: report the server failure below.
      }
      return { conversationId: targetId || conversationId || null, stored: 'none', error: failure };
    }
  }
  try {
    const entry = appendToGuestCache(sourcePath, exchange, userId);
    if (entry) return { conversationId: null, stored: 'local' };
    return { conversationId: null, stored: 'none', error: 'Historique indisponible sur cet appareil.' };
  } catch (error) {
    return { conversationId: null, stored: 'none', error: sanitizeHistoryError(error) };
  }
}

let libraryExchangeCounter = 0;

function libraryClientIds() {
  // Unique per exchange: turns land in the device cache without the
  // reader's clientIds, and the cache's synthetic guest ids collide
  // across turns, which would dedupe fresh user turns away.
  libraryExchangeCounter += 1;
  const suffix = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${libraryExchangeCounter}`;
  return { userId: `library-user-${suffix}`, assistantId: `library-assistant-${suffix}` };
}

/**
 * Persist one library-assistant exchange. Each library turn is its own
 * D1 conversation (conversationId: null — grouping is per turn, like the
 * Go conversations), tagged with LIBRARY_CONTEXT_PATH so the history
 * lists can tell library chats apart from reader chats. Guests land in
 * the device cache under the same path. Returns appendExchange's
 * `{ conversationId, stored, error? }`.
 */
export function appendLibraryExchange({ authenticated, userText, assistantText, citations, userId, conversationId = null } = {}) {
  return appendExchange({
    sourcePath: LIBRARY_CONTEXT_PATH,
    authenticated,
    // Reuse the session's D1 conversation across turns: passing null
    // creates a new conversation for every message.
    conversationId,
    userText,
    assistantText,
    citations,
    userId,
    clientIds: libraryClientIds(),
  });
}

let flushInFlight = null;

/**
 * Push every guest entry to the account: reuse the latest existing
 * conversation for the path when there is one, otherwise create one
 * (title from its first user message); append all messages, and drop
 * the cache entry only on full success. Failures keep their entry.
 * Concurrent calls share a single flush.
 */
export function flushGuestHistory(options = {}) {
  if (flushInFlight) return flushInFlight;
  flushInFlight = flushGuestHistoryOnce(options)
    .catch(() => ({ flushedPaths: [], conversationsByPath: {} }))
    .finally(() => { flushInFlight = null; });
  return flushInFlight;
}

async function flushGuestHistoryOnce(options = {}) {
  const map = readGuestHistory();
  const flushedPaths = [];
  const conversationsByPath = {};
  for (const [path, entry] of Object.entries(map)) {
    // Entries stamped by another account are discarded, never flushed
    // into the wrong account on a shared browser.
    if (entry.authorUserId && options?.userId && entry.authorUserId !== options.userId) {
      delete map[path];
      continue;
    }
    const messages = (entry.messages || []).filter((msg) => String(msg.body || '').trim());
    if (!messages.length) {
      delete map[path];
      continue;
    }
    try {
      // Reuse the account's latest conversation for this document when
      // one exists (loadHistoryForDocument prefers it too); creating a
      // second one per flush would fragment the document history.
      let targetId = null;
      try {
        const payload = await listConversationsRaw();
        targetId = historyEntriesFromPayload(payload, path)[0]?.id || null;
      } catch {
        targetId = null;
      }
      const reusingExisting = Boolean(targetId);
      if (!targetId) {
        const firstUser = messages.find((msg) => msg.role === 'user') || messages[0];
        const created = await createConversation({
          title: conversationTitleFor(firstUser.body),
          contextPath: path,
        });
        targetId = conversationIdFrom(created);
      }
      if (!targetId) {
        const error = new Error('Conversation illisible.');
        error.status = 502;
        throw error;
      }
      // Repeated flushes must not duplicate turns already stored: when
      // reusing a conversation, skip guest messages whose role + body
      // prefix is already in its last 50 stored messages (best effort —
      // server rows carry no clientId). A failed preload just appends
      // everything; the appends below then fail or succeed on their own
      // and a failed flush keeps its cache entry for a later retry.
      let messagesToAppend = messages;
      if (reusingExisting) {
        try {
          const detail = await loadConversationRaw(targetId);
          messagesToAppend = withoutAlreadyStoredMessages(detail?.messages, messages);
        } catch {
          messagesToAppend = messages;
        }
      }
      for (const msg of messagesToAppend) {
        await appendMessage(targetId, { role: msg.role, body: msg.body, citations: msg.citations });
      }
      delete map[path];
      flushedPaths.push(path);
      conversationsByPath[path] = targetId;
    } catch {
      // Keep the entry: a later login/flush retries the whole path.
      map[path] = { ...entry, serverUnsupported: true };
    }
  }
  writeGuestHistory(map);
  return { flushedPaths, conversationsByPath };
}

/**
 * Delete one document's history everywhere we know it: the server
 * conversation when we have its id (best effort), plus the guest entry.
 */
export async function deleteHistoryForDocument({ sourcePath, authenticated, conversationId } = {}) {
  if (authenticated && conversationId) {
    try {
      await deleteConversation(conversationId);
    } catch {
      // Best effort: the local copy is cleared regardless.
    }
  }
  if (sourcePath) clearGuestHistoryForPath(sourcePath);
  return { deleted: true, conversationId: null };
}
