import { PDF_ANCHOR_SCHEMA } from '../reader/selectionAnchor.js';
import { streamChat } from './chat.js';

export const CHAT_SURFACE = Object.freeze({ READER: 'reader', LIBRARY: 'library' });

// Allowlists keep reader state (annotations, notes, traces, UI geometry)
// out of the chat request. The PDF selection geometry itself is part of the
// anchor contract and is forwarded explicitly.
const SCOPE_KEYS = ['type', 'sourcePath', 'artifactId', 'sourceRevision', 'page', 'pdfContext', 'anchor'];
const ANCHOR_KEYS = [
  'schemaVersion', 'sourceRevision', 'origin', 'segments', 'blockId', 'quote',
  'prefix', 'suffix', 'start', 'end', 'page', 'rects',
];
const PDF_CONTEXT_KEYS = ['indexedPages', 'totalPages', 'complete', 'passages'];
const PASSAGE_KEYS = ['page', 'text', 'origin'];

function pick(source, keys) {
  if (!source || typeof source !== 'object') return undefined;
  const out = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

function publicScope(scope) {
  if (!scope || typeof scope !== 'object') return undefined;
  const out = pick(scope, SCOPE_KEYS);
  if (scope.anchor) out.anchor = pick(scope.anchor, ANCHOR_KEYS);
  if (scope.pdfContext) {
    const context = pick(scope.pdfContext, PDF_CONTEXT_KEYS);
    if (Array.isArray(scope.pdfContext.passages)) {
      context.passages = scope.pdfContext.passages.map((passage) => pick(passage, PASSAGE_KEYS));
    }
    out.pdfContext = context;
  }
  return out;
}

function publicHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter((turn) => turn && (turn.role === 'user' || turn.role === 'assistant')
      && typeof turn.content === 'string' && turn.content.trim() && !turn.pending)
    .slice(-6)
    .map(({ role, content }) => ({ role, content }));
}

// Keep in step with chatScope.isPDFScope() on the server. Raw PDF history may
// reference pages outside the current revision, so any one of these signals
// drops it; structured anchors keep their sanitized history.
function isPDFScope(scope) {
  return Boolean(
    scope?.sourceRevision
    || scope?.page
    || scope?.pdfContext
    || scope?.anchor?.schemaVersion === PDF_ANCHOR_SCHEMA,
  );
}

// One SSE parser for both surfaces. Other events (sources, thinking, error)
// keep their raw payload so each UI can decide what to render.
export function parseStudyEvent(raw) {
  const data = raw?.data;
  switch (raw?.event) {
    case 'scope':
      return { kind: 'scope', scope: data || null };
    case 'citations':
      return {
        kind: 'citations',
        citations: Array.isArray(data?.citations) ? data.citations : [],
        coverage: data?.coverage || null,
      };
    case 'delta':
      return { kind: 'delta', text: typeof data?.text === 'string' ? data.text : '' };
    case 'done':
      return { kind: 'done', result: data || {} };
    default:
      return { kind: raw?.event || 'message', data };
  }
}

// Shared transport for the library assistant and the document reader.
// Surface and persist are explicit: persistence is no longer inferred from
// a technical field such as the PDF source revision.
export async function streamStudyChat({
  surface,
  message,
  intent,
  scope,
  history,
  contextPath,
  conversationId,
  provider,
  model,
  catalog,
  signal,
  onEvent,
}) {
  if (surface !== CHAT_SURFACE.READER && surface !== CHAT_SURFACE.LIBRARY) {
    throw new Error(`Unknown chat surface: ${String(surface)}`);
  }
  const reader = surface === CHAT_SURFACE.READER;
  const safeScope = publicScope(scope);
  return streamChat({
    message,
    intent,
    surface,
    persist: !reader,
    scope: safeScope,
    // Earlier PDF turns may reference pages outside the current scope.
    history: reader && isPDFScope(safeScope) ? [] : publicHistory(history),
    contextPath,
    conversationId: reader ? undefined : conversationId,
    provider: reader ? undefined : provider,
    model: reader ? undefined : model,
    catalog: reader ? undefined : catalog,
    signal,
    onEvent: (event) => onEvent?.(parseStudyEvent(event)),
  });
}
