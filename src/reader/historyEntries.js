import {
  conversationTitleFor,
  guestHistoryEntryFor,
  historyEntriesFromPayload,
  loadConversationRaw,
  toReaderMessages,
} from '../services/chatHistory.js';

// Pure history projections shared by ReaderAssistant (inline strip),
// ReaderHistoryPanel (full list) and LibraryChat (date grouping).
// Kept as a plain .js module so node tests can import it directly —
// the components that render these entries are JSX.

// SQLite CURRENT_TIMESTAMP renders UTC as "YYYY-MM-DD HH:MM:SS" (space
// separator, no zone). Some engines refuse that shape or read it as
// local time, so normalise it to an explicit UTC ISO instant before
// parsing. ISO strings, epoch numbers and Dates pass through;
// anything unparseable is NaN (callers decide their fallback).
export function parseD1Timestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  const raw = String(value ?? '').trim();
  if (!raw) return NaN;
  const sqliteUtc = /^(\d{4}-\d{2}-\d{2})[ ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/.exec(raw);
  if (sqliteUtc) {
    const at = Date.parse(`${sqliteUtc[1]}T${sqliteUtc[2]}Z`);
    if (!Number.isNaN(at)) return at;
  }
  const at = Date.parse(raw);
  if (!Number.isNaN(at)) return at;
  const numeric = raw !== '' ? Number(raw) : NaN;
  return Number.isFinite(numeric) ? numeric : NaN;
}

function timeOf(entry) {
  const at = parseD1Timestamp(entry?.updatedAt);
  return Number.isNaN(at) ? 0 : at;
}

function clipPreview(value) {
  return Array.from(String(value || '').replace(/\s+/g, ' ').trim()).slice(0, 160).join('');
}

// Normalise a device-cache entry to the panel entry shape
// { id, local: true, title, preview, updatedAt }. Accepts both the raw
// guestHistoryEntryFor() shape ({ updatedAt, messages }) and an
// already-shaped entry ({ id, title, preview, updatedAt }); returns
// null for empty/absent input so callers can simply skip it.
function guestEntryShape(guestEntry) {
  if (!guestEntry || typeof guestEntry !== 'object') return null;
  if (Array.isArray(guestEntry.messages)) {
    if (!guestEntry.messages.length) return null;
    const firstUser = guestEntry.messages.find((msg) => msg?.role === 'user') || guestEntry.messages[0];
    const last = guestEntry.messages.at(-1);
    const bodyOf = (msg) => msg?.body ?? msg?.text ?? msg?.content ?? '';
    return {
      id: guestEntry.id ?? null,
      local: true,
      title: conversationTitleFor(bodyOf(firstUser)) || 'Conversation sur cet appareil',
      preview: clipPreview(bodyOf(last)),
      updatedAt: guestEntry.updatedAt || last?.createdAt || 0,
    };
  }
  const title = String(guestEntry.title || '').trim();
  const preview = clipPreview(guestEntry.preview || '');
  if (!title && !preview && guestEntry.id == null && !guestEntry.updatedAt) return null;
  return {
    id: guestEntry.id ?? null,
    local: true,
    title: title || preview || 'Conversation sur cet appareil',
    preview,
    updatedAt: guestEntry.updatedAt || 0,
  };
}

/**
 * Entries for the reader assistant's inline history strip: account
 * conversations for this document (newest first, via
 * historyEntriesFromPayload) merged with the device-cache entry when
 * one exists, capped at `limit` (5 for the strip; the full panel
 * passes 20 so opening it loses nothing). Server entries keep their
 * { id, title, preview, updatedAt } shape; the local entry carries
 * `local: true` for the "Sur cet appareil" badge. `payload` may be a
 * list response ({ items } or { conversations }) or null.
 */
export function historyEntriesForAssistant(payload, sourcePath, guestEntry, limit = 5) {
  // Normalise a { conversations } alias payload to the { items } shape
  // historyEntriesFromPayload understands.
  const normalizedPayload = Array.isArray(payload?.conversations) && !Array.isArray(payload?.items)
    ? { ...payload, items: payload.conversations }
    : payload;
  const serverEntries = historyEntriesFromPayload(normalizedPayload, sourcePath);
  const guestEntries = (Array.isArray(guestEntry) ? guestEntry : [guestEntry])
    .map(guestEntryShape)
    .filter(Boolean);
  const merged = [...serverEntries, ...guestEntries]
    .sort((a, b) => timeOf(b) - timeOf(a));
  const cap = Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : 5;
  return merged.slice(0, cap);
}

/**
 * Load one history entry's messages in ReaderAssistant shape:
 * server entries through loadConversationRaw, the local entry from
 * the device cache. Shared by the strip and the full panel so both
 * select a conversation the same way.
 */
export async function loadHistoryEntry(entry, sourcePath) {
  if (!entry) return { conversationId: null, messages: [], source: 'empty' };
  if (entry.local) {
    const local = guestHistoryEntryFor(sourcePath);
    return {
      conversationId: null,
      messages: toReaderMessages(local?.messages || []),
      source: 'local',
    };
  }
  const detail = await loadConversationRaw(entry.id);
  return {
    conversationId: detail?.conversationId || entry.id,
    messages: toReaderMessages(detail?.messages),
    source: 'server',
  };
}

// French short date for history rows; '' when the value is unparseable
// (including 0/empty, which would otherwise render a 1970 date).
export function formatHistoryDate(value) {
  const at = parseD1Timestamp(value);
  if (Number.isNaN(at) || !at) return '';
  try {
    return new Intl.DateTimeFormat('fr-FR', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(at));
  } catch {
    return '';
  }
}
