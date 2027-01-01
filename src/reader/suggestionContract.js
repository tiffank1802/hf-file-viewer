import { PDF_ANCHOR_SCHEMA } from './selectionAnchor.js';

export const SUGGESTION_ID = /^p-[0-9a-f]{12}$/;
export const MAX_SUGGESTION_TEXT_CHARS = 180;
export const MAX_SUGGESTION_REASON_CHARS = 160;
export const MAX_SUGGESTION_ZONES = 32;

const FORBIDDEN_GEOMETRY_KEYS = ['geometry', 'points', 'quads', 'pageView', 'bbox', 'quad'];
const ANCHOR_KEYS = ['kind', 'schemaVersion', 'sourceRevision', 'artifactId', 'page', 'blockId', 'segments', 'quote'];
const SEGMENT_KEYS = ['page', 'pageView', 'quads'];
const SCOPE_KEYS = ['type', 'sourcePath', 'artifactId', 'sourceRevision', 'page', 'pdfContext', 'anchor'];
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

function hasForbiddenGeometry(value) {
  return Boolean(value && typeof value === 'object'
    && FORBIDDEN_GEOMETRY_KEYS.some((key) => Object.hasOwn(value, key)));
}

function charCount(value) {
  return Array.from(String(value || '')).length;
}

function validNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function validPage(value) {
  return Number.isInteger(value) && value >= 1 && value <= 100000;
}

/**
 * Build the only payload the suggestions endpoint accepts. Reader geometry
 * stays out of the question: only a validated selection anchor (or plain page
 * context) is forwarded, never notes, traces, model output or stray quads.
 */
export function suggestionRequest({ question, sourcePath, sourceRevision, artifactId, page, anchor, pdfContext }) {
  const message = String(question || '').trim().slice(0, 2000);
  const scope = pick({ type: 'document', sourcePath, sourceRevision, artifactId, page }, SCOPE_KEYS);
  if (anchor) scope.anchor = pick(anchor, ANCHOR_KEYS);
  if (pdfContext) {
    scope.pdfContext = pick(pdfContext, PDF_CONTEXT_KEYS);
    if (Array.isArray(pdfContext.passages)) {
      scope.pdfContext.passages = pdfContext.passages.map((passage) => pick(passage, PASSAGE_KEYS));
    }
  }
  return { message, surface: 'reader', scope };
}

function validSegments(segments, page, revision) {
  if (!Array.isArray(segments) || segments.length < 1 || segments.length > 8 || !revision || page < 1) return false;
  let zones = 0;
  let previousPage = 0;
  for (const segment of segments) {
    if (!segment || typeof segment !== 'object') return false;
    if (!validPage(segment.page) || segment.page <= previousPage) return false;
    previousPage = segment.page;
    const view = segment.pageView;
    if (!Array.isArray(view) || view.length !== 4 || !view.every(validNumber)) return false;
    const [x0, y0, x1, y1] = view;
    if (x1 <= x0 || y1 <= y0) return false;
    if (!Array.isArray(segment.quads) || segment.quads.length < 1) return false;
    zones += segment.quads.length;
    for (const quad of segment.quads) {
      if (!Array.isArray(quad) || quad.length !== 8 || !quad.every(validNumber)) return false;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let index = 0; index < 8; index += 2) {
        const [x, y] = [quad[index], quad[index + 1]];
        if (x < x0 - 0.1 || x > x1 + 0.1 || y < y0 - 0.1 || y > y1 + 0.1) return false;
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
      if (maxX - minX < 0.01 || maxY - minY < 0.01) return false;
    }
  }
  return zones <= MAX_SUGGESTION_ZONES && segments[0].page === page;
}

/**
 * A suggestion is accepted only when its server-resolved anchor matches the
 * current revision and its geometry has the shape the reader already trusts.
 * A model-shaped payload that smuggles a quad, points or a geometry object is
 * discarded before it can become a highlight.
 */
export function normalizeSuggestion(raw, expected = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || hasForbiddenGeometry(raw)) return null;
  const passageId = String(raw.passageId || '');
  if (!SUGGESTION_ID.test(passageId) || !validPage(raw.page)) return null;
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (!text || charCount(text) > MAX_SUGGESTION_TEXT_CHARS) return null;
  const reason = typeof raw.reason === 'string' ? raw.reason.replace(/\s+/g, ' ').trim() : '';
  if (charCount(reason) < 2 || charCount(reason) > MAX_SUGGESTION_REASON_CHARS) return null;
  if (!validNumber(raw.score) || raw.score < 0 || raw.score > 1) return null;
  const revision = String(raw.sourceRevision || '');
  if (revision !== String(expected.sourceRevision || '')) return null;
  const artifactId = String(raw.artifactId || '');
  const expectedArtifactId = String(expected.artifactId || '');
  // PDF studies are identified by revision and may carry no artifact id. Only
  // an id present on both sides must agree; a new one cannot bypass this check.
  if (expectedArtifactId && artifactId && artifactId !== expectedArtifactId) return null;

  const rawAnchor = raw.anchor;
  if (!rawAnchor || typeof rawAnchor !== 'object' || hasForbiddenGeometry(rawAnchor)) return null;
  const anchor = pick(rawAnchor, ANCHOR_KEYS);
  if (anchor.sourceRevision !== revision || String(anchor.artifactId || '') !== artifactId || anchor.page !== raw.page) return null;
  if (anchor.kind === 'selection') {
    if (anchor.schemaVersion !== PDF_ANCHOR_SCHEMA) return null;
    if (!validSegments(anchor.segments, anchor.page, revision)) return null;
    anchor.segments = anchor.segments.map((segment) => pick(segment, SEGMENT_KEYS));
    anchor.segments = anchor.segments.map((segment) => ({
      ...segment,
      pageView: [...segment.pageView],
      quads: segment.quads.map((quad) => [...quad]),
    }));
  } else if (anchor.kind === 'page') {
    if (anchor.segments !== undefined) return null;
    if (anchor.blockId !== undefined && (typeof anchor.blockId !== 'string' || anchor.blockId.length > 160)) return null;
  } else {
    return null;
  }
  return { passageId, page: raw.page, text, score: raw.score, reason, sourceRevision: revision, artifactId, anchor };
}

export function normalizeSuggestions(raw, expected = {}) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const items = [];
  for (const value of raw) {
    const suggestion = normalizeSuggestion(value, expected);
    if (!suggestion || seen.has(suggestion.passageId)) continue;
    seen.add(suggestion.passageId);
    items.push(suggestion);
  }
  return items.sort((left, right) => right.score - left.score || left.passageId.localeCompare(right.passageId));
}
