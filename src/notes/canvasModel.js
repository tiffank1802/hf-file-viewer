/**
 * Pure model helpers for the infinite-canvas notes workspace.
 *
 * No DOM, storage or network access happens here, so every helper is
 * testable under plain Node (see tests/notes-canvas-model.test.js).
 * Coordinates are canvas units; screen coordinates are viewport pixels.
 * The screen<->canvas mapping is: screen = canvas * zoom + pan.
 *
 * Privacy note (docs/RECOMMENDATION_READER_UI_ARCHITECTURE.md §1):
 * elements carry the user's own private note content. They are stored
 * only in the user's account D1 (via /api/canvases) and in the local
 * mirror cache — never in recommendation/metrics payloads, which stay
 * bounded to enums, buckets and path keys.
 */

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 3;
export const MAX_ELEMENTS = 500;
export const MAX_POINTS_PER_INK = 2000;

export const ELEMENT_TYPES = ['text', 'sticky', 'ink', 'shape', 'image', 'pdf-page', 'table', 'link'];
export const SHAPE_KINDS = ['rect', 'ellipse', 'arrow'];
export const INK_STYLES = ['pen', 'highlighter'];

/** PDF page backdrop layout: A4-ish pages stacked vertically on the canvas. */
export const PDF_PAGE_W = 760;
export const PDF_PAGE_H = Math.round(760 * 842 / 595); // 1075
export const PDF_PAGE_GAP = 40;

/** Reader annotation colour names -> hex (see ANNOTATION_COLORS consumers). */
export const ANNOTATION_COLORS = {
  yellow: '#ffd60a',
  green: '#34c759',
  blue: '#0a84ff',
  pink: '#ff375f',
};

export const DEFAULT_STICKY_COLOR = '#ffd60a';
export const DEFAULT_SHAPE_COLOR = '#0a84ff';
export const DEFAULT_INK_COLOR = '#14251f';

/** Palette offered by the workspace toolbar (French labels live in the UI). */
export const ELEMENT_COLORS = ['#ffd60a', '#34c759', '#0a84ff', '#ff375f', '#bf5af2', '#8e8e93'];

let idCounter = 0;

function generateElementId() {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
    try {
      return cryptoObject.randomUUID();
    } catch {
      // Fall through to the timestamp/counter fallback below.
    }
  }
  idCounter += 1;
  return `el-${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Clamp a zoom factor to [0.25, 3]; non-finite input falls back to 1. */
export function clampZoom(zoom) {
  if (typeof zoom !== 'number' || !Number.isFinite(zoom)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

function readScreenPoint(point) {
  if (!point || typeof point !== 'object') return { sx: 0, sy: 0 };
  return {
    sx: finiteOr(point.sx ?? point.x, 0),
    sy: finiteOr(point.sy ?? point.y, 0),
  };
}

function readCanvasPoint(point) {
  if (!point || typeof point !== 'object') return { x: 0, y: 0 };
  return {
    x: finiteOr(point.x ?? point.sx, 0),
    y: finiteOr(point.y ?? point.sy, 0),
  };
}

function readView(view) {
  const pan = view?.pan && typeof view.pan === 'object' ? view.pan : {};
  return {
    pan: { x: finiteOr(pan.x, 0), y: finiteOr(pan.y, 0) },
    zoom: clampZoom(view?.zoom),
  };
}

/**
 * Viewport pixels -> canvas units.
 * Accepts {sx, sy} (or {x, y}) and a view {pan: {x, y}, zoom}.
 */
export function screenToCanvas(point, view) {
  const { sx, sy } = readScreenPoint(point);
  const { pan, zoom } = readView(view);
  return { x: (sx - pan.x) / zoom, y: (sy - pan.y) / zoom };
}

/** Canvas units -> viewport pixels. Exact inverse of screenToCanvas. */
export function canvasToScreen(point, view) {
  const { x, y } = readCanvasPoint(point);
  const { pan, zoom } = readView(view);
  return { sx: x * zoom + pan.x, sy: y * zoom + pan.y };
}

/** Next z above every existing element; 1 for an empty canvas. */
export function nextZ(elements) {
  if (!Array.isArray(elements) || elements.length === 0) return 1;
  let max = 0;
  for (const element of elements) {
    if (element && typeof element.z === 'number' && Number.isFinite(element.z) && element.z > max) {
      max = element.z;
    }
  }
  return max + 1;
}

/** Elements sorted for painting (lowest z first). Input is not mutated. */
export function sortByZ(elements) {
  const list = Array.isArray(elements) ? [...elements] : [];
  return list.sort((a, b) => finiteOr(a?.z, 0) - finiteOr(b?.z, 0));
}

/** Bounding box of ink points, or a zero box for an empty list. */
export function inkBoundingBox(points) {
  const valid = (Array.isArray(points) ? points : []).filter(
    (point) => point && Number.isFinite(point.x) && Number.isFinite(point.y),
  );
  if (valid.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of valid) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  return { x: minX, y: minY, w: Math.max(maxX - minX, 0), h: Math.max(maxY - minY, 0) };
}

const FACTORY_DEFAULTS = {
  text: { w: 220, h: 64 },
  sticky: { w: 180, h: 180 },
  shape: { w: 160, h: 110 },
  ink: { w: 0, h: 0 },
  image: { w: 220, h: 160 },
  'pdf-page': { w: PDF_PAGE_W, h: PDF_PAGE_H },
  table: { w: 360, h: 140 },
  link: { w: 280, h: 76 },
};

function runeLength(value) {
  return [...String(value ?? '')].length;
}

function defaultTableRows() {
  return [['', '', ''], ['', '', '']];
}

function cloneTableRows(rows) {
  if (!Array.isArray(rows)) return defaultTableRows();
  return rows.map((row) => (Array.isArray(row)
    ? row.map((cell) => (typeof cell === 'string' ? cell : ''))
    : []));
}

/**
 * Create a new element of the given type at a canvas point.
 * Unknown types fall back to a text element. `options` may carry
 * {id, z, color, shapeKind, text, src, caption, points, inkStyle,
 * rows, url, title} overrides; callers usually pass z from
 * nextZ(elements).
 */
export function createElement(type, point = {}, options = {}) {
  const kind = ELEMENT_TYPES.includes(type) ? type : 'text';
  const x = finiteOr(point.x ?? point.sx, 0);
  const y = finiteOr(point.y ?? point.sy, 0);
  const defaults = FACTORY_DEFAULTS[kind];
  const element = {
    id: options.id != null && options.id !== '' ? String(options.id) : generateElementId(),
    type: kind,
    x,
    y,
    w: defaults.w,
    h: defaults.h,
    z: finiteOr(options.z, 1),
  };

  if (kind === 'text' || kind === 'sticky') {
    element.text = typeof options.text === 'string' ? options.text : '';
  }
  if (kind === 'sticky') {
    element.color = options.color || DEFAULT_STICKY_COLOR;
  }
  if (kind === 'text' && options.color) {
    element.color = options.color;
  }
  if (kind === 'shape') {
    element.shapeKind = SHAPE_KINDS.includes(options.shapeKind) ? options.shapeKind : 'rect';
    element.color = options.color || DEFAULT_SHAPE_COLOR;
  }
  if (kind === 'ink') {
    const points = (Array.isArray(options.points) ? options.points : [])
      .filter((item) => item && Number.isFinite(item.x) && Number.isFinite(item.y))
      .map((item) => ({ x: item.x, y: item.y }));
    element.points = points;
    element.color = options.color || DEFAULT_INK_COLOR;
    if (INK_STYLES.includes(options.inkStyle)) {
      element.inkStyle = options.inkStyle;
    }
    // Ink geometry is defined by its points: x/y/w/h describe the bbox.
    const box = inkBoundingBox(points);
    element.x = box.x;
    element.y = box.y;
    element.w = box.w;
    element.h = box.h;
  }
  if (kind === 'image') {
    element.src = typeof options.src === 'string' ? options.src : '';
    if (options.caption != null) element.caption = String(options.caption);
    if (options.color) element.color = options.color;
  }
  if (kind === 'pdf-page') {
    element.pageIndex = Number.isInteger(options.pageIndex) && options.pageIndex >= 0
      ? options.pageIndex
      : 0;
    // Page images are rendered on demand and never persisted (see
    // stripPdfPageImages); the persisted form always carries src: null.
    element.src = typeof options.src === 'string' ? options.src : null;
    element.locked = options.locked != null ? Boolean(options.locked) : true;
  }
  if (kind === 'table') {
    element.rows = cloneTableRows(options.rows);
  }
  if (kind === 'link') {
    element.url = typeof options.url === 'string' ? options.url : 'https://';
    element.title = typeof options.title === 'string' ? options.title : '';
  }
  return element;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Validate elements against the backend caps before saving:
 * at most 500 elements, known types, finite x/y/w/h and ink points,
 * known shapeKind when present. Returns {ok, errors} with one
 * human-readable entry per problem (never throws).
 */
export function validateElements(elements) {
  const errors = [];
  if (!Array.isArray(elements)) {
    return { ok: false, errors: ['elements must be an array'] };
  }
  if (elements.length > MAX_ELEMENTS) {
    errors.push(`elements exceeds the ${MAX_ELEMENTS} element cap (${elements.length})`);
  }
  elements.forEach((element, index) => {
    const label = `elements[${index}]${element?.id ? ` (${element.id})` : ''}`;
    if (!element || typeof element !== 'object') {
      errors.push(`${label}: element must be an object`);
      return;
    }
    if (!ELEMENT_TYPES.includes(element.type)) {
      errors.push(`${label}: unknown type ${JSON.stringify(element.type)}`);
    }
    for (const field of ['x', 'y', 'w', 'h']) {
      if (!isFiniteNumber(element[field])) {
        errors.push(`${label}: ${field} must be a finite number`);
      }
    }
    if (element.z != null && !isFiniteNumber(element.z)) {
      errors.push(`${label}: z must be a finite number`);
    }
    if (element.type === 'shape' && element.shapeKind != null && !SHAPE_KINDS.includes(element.shapeKind)) {
      errors.push(`${label}: unknown shapeKind ${JSON.stringify(element.shapeKind)}`);
    }
    if (element.type === 'pdf-page') {
      if (!Number.isInteger(element.pageIndex) || element.pageIndex < 0) {
        errors.push(`${label}: pageIndex must be an integer >= 0`);
      }
      if (element.locked != null && typeof element.locked !== 'boolean') {
        errors.push(`${label}: locked must be a boolean`);
      }
    }
    for (const field of ['text', 'color', 'src', 'caption']) {
      if (element[field] != null && typeof element[field] !== 'string') {
        errors.push(`${label}: ${field} must be a string`);
      }
    }
    if (element.inkStyle != null && !INK_STYLES.includes(element.inkStyle)) {
      errors.push(`${label}: unknown inkStyle ${JSON.stringify(element.inkStyle)}`);
    }
    if (element.tags != null) {
      if (!Array.isArray(element.tags) || element.tags.length > 10) {
        errors.push(`${label}: tags must be an array of at most 10 strings`);
      } else {
        element.tags.forEach((tag, tagIndex) => {
          if (typeof tag !== 'string' || runeLength(tag) > 32) {
            errors.push(`${label}.tags[${tagIndex}]: tag must be a string of at most 32 characters`);
          }
        });
      }
    }
    if (element.type === 'table') {
      if (!Array.isArray(element.rows) || element.rows.length < 1 || element.rows.length > 20) {
        errors.push(`${label}: table rows must be an array of 1 to 20 rows`);
      } else {
        element.rows.forEach((row, rowIndex) => {
          if (!Array.isArray(row) || row.length < 1 || row.length > 10) {
            errors.push(`${label}.rows[${rowIndex}]: row must be an array of 1 to 10 cells`);
            return;
          }
          row.forEach((cell, cellIndex) => {
            if (typeof cell !== 'string' || runeLength(cell) > 500) {
              errors.push(`${label}.rows[${rowIndex}][${cellIndex}]: cell must be a string of at most 500 characters`);
            }
          });
        });
      }
    }
    if (element.type === 'link') {
      // Scheme safety is sanitize's job; the validator only checks shape.
      if (element.url != null && (typeof element.url !== 'string' || runeLength(element.url) > 2000)) {
        errors.push(`${label}: url must be a string of at most 2000 characters`);
      }
      if (element.title != null && (typeof element.title !== 'string' || runeLength(element.title) > 200)) {
        errors.push(`${label}: title must be a string of at most 200 characters`);
      }
    }
    if (element.type === 'ink') {
      if (!Array.isArray(element.points)) {
        errors.push(`${label}: ink points must be an array`);
      } else {
        if (element.points.length > MAX_POINTS_PER_INK) {
          errors.push(`${label}: ink points exceeds the ${MAX_POINTS_PER_INK} point cap`);
        }
        element.points.forEach((point, pointIndex) => {
          if (!point || !isFiniteNumber(point.x) || !isFiniteNumber(point.y)) {
            errors.push(`${label}.points[${pointIndex}]: x and y must be finite numbers`);
          }
        });
      }
    }
  });
  return { ok: errors.length === 0, errors };
}

/**
 * Defensive load-time cleanup: a poisoned or legacy canvas (bad points,
 * object-valued text, unknown types) must never crash CanvasWorkspace.
 * Invalid entries are dropped; invalid optional fields are removed.
 */
export function sanitizeElements(elements) {
  if (!Array.isArray(elements)) return [];
  const clean = [];
  for (const element of elements) {
    if (!element || typeof element !== 'object' || Array.isArray(element)) continue;
    if (typeof element.id !== 'string' || !element.id) continue;
    if (!ELEMENT_TYPES.includes(element.type)) continue;
    if (!isFiniteNumber(element.x) || !isFiniteNumber(element.y)) continue;
    // A pdf-page without a usable page index can neither render nor be
    // re-rendered on demand, so the whole element is dropped.
    if (element.type === 'pdf-page'
      && (!Number.isInteger(element.pageIndex) || element.pageIndex < 0)) continue;
    const next = { ...element };
    for (const field of ['w', 'h']) {
      if (next[field] != null && (!isFiniteNumber(next[field]) || next[field] < 0)) delete next[field];
    }
    if (next.z != null && !isFiniteNumber(next.z)) delete next.z;
    for (const field of ['text', 'color', 'src', 'caption']) {
      if (next[field] != null && typeof next[field] !== 'string') delete next[field];
    }
    if (next.type === 'shape' && next.shapeKind != null && !SHAPE_KINDS.includes(next.shapeKind)) {
      next.shapeKind = 'rect';
    }
    if (next.type === 'pdf-page') {
      // src is display-only (rendered on demand): keep a string or null,
      // drop anything else. locked is coerced so the flag is always a bool.
      if ('src' in next && next.src !== null && typeof next.src !== 'string') delete next.src;
      next.locked = Boolean(next.locked);
    }
    if (next.type === 'ink') {
      const points = (Array.isArray(next.points) ? next.points : [])
        .filter((p) => p && isFiniteNumber(p.x) && isFiniteNumber(p.y))
        .map((p) => ({ x: p.x, y: p.y }))
        .slice(0, MAX_POINTS_PER_INK);
      if (points.length < 2) continue;
      next.points = points;
    } else if ('points' in next) {
      delete next.points;
    }
    if ('inkStyle' in next && !INK_STYLES.includes(next.inkStyle)) {
      // 'pen' is the implicit default, so an invalid style is just dropped.
      delete next.inkStyle;
    }
    if ('tags' in next) {
      if (!Array.isArray(next.tags)) {
        delete next.tags;
      } else {
        next.tags = next.tags
          .filter((tag) => typeof tag === 'string' && runeLength(tag) <= 32)
          .slice(0, 10);
      }
    }
    if (next.type === 'table') {
      const rows = (Array.isArray(next.rows) ? next.rows : [])
        .filter((row) => Array.isArray(row))
        .slice(0, 20)
        .map((row) => row.slice(0, 10).map((cell) => (typeof cell === 'string' ? cell : '')));
      if (rows.length === 0) continue;
      next.rows = rows;
    }
    if (next.type === 'link') {
      if ('url' in next
        && (typeof next.url !== 'string' || !/^(?:https?:\/\/|mailto:)/i.test(next.url))) {
        delete next.url;
      }
      if ('title' in next && typeof next.title !== 'string') {
        delete next.title;
      }
    }
    clean.push(next);
  }
  return clean;
}

/**
 * PDF page backdrops and annotation fusion (pure helpers).
 *
 * A pdf-page element is a locked, non-interactive backdrop stacked
 * vertically at x=0. Its image is rendered on demand by the workspace
 * and must never be persisted: the backend caps a canvas at 500
 * elements / 512000 serialized runes, so stripPdfPageImages is applied
 * before every save (and inside serializeCanvas as a safety net).
 *
 * Normalized `rel` coordinates are relative to the containing page,
 * in [0, 1] on both axes. Annotation pageView coordinates are mapped
 * with the shared-spec formula (coord - origin) / size, treating the
 * pageView plane as top-left-origin; rotation/flip handling stays with
 * the reader's viewport conversion and is out of scope here.
 */

function clamp01(value) {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/** Layout position for a page index, used when no page element is supplied. */
function fallbackPageElement(pageIndex) {
  return {
    id: `pdf-page-${pageIndex}`,
    type: 'pdf-page',
    pageIndex,
    x: 0,
    y: pageIndex * (PDF_PAGE_H + PDF_PAGE_GAP),
    w: PDF_PAGE_W,
    h: PDF_PAGE_H,
    z: 0,
    locked: true,
    src: null,
  };
}

/**
 * Stacked pdf-page backdrops for `pageCount` pages (clamped to
 * 0..500, matching the backend element cap). Non-finite counts give [].
 */
export function layoutPdfPages(pageCount) {
  const count = Number.isFinite(pageCount)
    ? Math.min(MAX_ELEMENTS, Math.max(0, Math.trunc(pageCount)))
    : 0;
  return Array.from({ length: count }, (_, index) => fallbackPageElement(index));
}

/**
 * Copy of the elements with every pdf-page image removed (src: null).
 * Non-pdf-page elements pass through untouched; the input is not mutated.
 */
export function stripPdfPageImages(elements) {
  if (!Array.isArray(elements)) return [];
  return elements.map((element) => (
    element && typeof element === 'object' && element.type === 'pdf-page'
      ? { ...element, src: null }
      : element
  ));
}

function isUsablePageElement(element) {
  return Boolean(element && typeof element === 'object'
    && isFiniteNumber(element.x) && isFiniteNumber(element.y)
    && isFiniteNumber(element.w) && element.w > 0
    && isFiniteNumber(element.h) && element.h > 0);
}

/**
 * The pdf-page element containing a canvas point, or null. Pages never
 * overlap in a valid layout; if bad data makes them overlap, the page
 * with the highest pageIndex wins. The right/bottom edges are excluded,
 * so the gap between pages hit-tests to no page.
 */
export function pageAtPoint(elements, point) {
  if (!Array.isArray(elements)) return null;
  const px = point?.x ?? point?.sx;
  const py = point?.y ?? point?.sy;
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  let best = null;
  for (const element of elements) {
    if (!element || element.type !== 'pdf-page' || !isUsablePageElement(element)) continue;
    if (px < element.x || px >= element.x + element.w
      || py < element.y || py >= element.y + element.h) continue;
    const index = Number.isInteger(element.pageIndex) ? element.pageIndex : 0;
    if (!best || index > (Number.isInteger(best.pageIndex) ? best.pageIndex : 0)) best = element;
  }
  return best;
}

/** Normalized point within a page element, clamped to [0, 1] on both axes. */
/** Pan that centers an element in the viewport at the given zoom. */
export function panToCenterElement({ viewport, zoom, element } = {}) {
  const vw = viewport?.w ?? viewport?.width;
  const vh = viewport?.h ?? viewport?.height;
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) return null;
  if (!Number.isFinite(zoom) || zoom <= 0 || !element) return null;
  if (![element.x, element.y, element.w, element.h].every(Number.isFinite)) return null;
  return {
    x: vw / 2 - (element.x + element.w / 2) * zoom,
    y: vh / 2 - (element.y + element.h / 2) * zoom,
  };
}

/**
 * Index of the PDF page nearest the viewport center (the page under the
 * center when inside one, otherwise the closest page by vertical distance).
 */
export function currentPageIndexAtCenter(pdfPages, pan, zoom, viewport) {
  if (!Array.isArray(pdfPages) || !pdfPages.length) return null;
  const vw = viewport?.w ?? viewport?.width;
  const vh = viewport?.h ?? viewport?.height;
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) return null;
  if (!pan || !Number.isFinite(zoom) || zoom <= 0) return null;
  const center = screenToCanvas({ x: vw / 2, y: vh / 2 }, { pan, zoom });
  const hit = pageAtPoint(pdfPages, center);
  if (hit) return hit.pageIndex;
  let best = null;
  let bestDistance = Infinity;
  for (const page of pdfPages) {
    const top = page.y;
    const bottom = page.y + page.h;
    const distance = center.y < top ? top - center.y : center.y > bottom ? center.y - bottom : 0;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = page.pageIndex;
    }
  }
  return best;
}

export function pageRelForPoint(pageEl, point) {
  if (!isUsablePageElement(pageEl)) return { x: 0, y: 0 };
  const px = point?.x ?? point?.sx;
  const py = point?.y ?? point?.sy;
  return {
    x: clamp01((finiteOr(px, pageEl.x) - pageEl.x) / pageEl.w),
    y: clamp01((finiteOr(py, pageEl.y) - pageEl.y) / pageEl.h),
  };
}

/** Normalized rect within a page element, clamped to the page bounds. */
export function pageRelRect(pageEl, rectCanvas) {
  if (!isUsablePageElement(pageEl) || !rectCanvas || typeof rectCanvas !== 'object') {
    return { x: 0, y: 0, w: 0, h: 0 };
  }
  const x1 = clamp01((finiteOr(rectCanvas.x, pageEl.x) - pageEl.x) / pageEl.w);
  const y1 = clamp01((finiteOr(rectCanvas.y, pageEl.y) - pageEl.y) / pageEl.h);
  const x2 = clamp01((finiteOr(rectCanvas.x, pageEl.x) + finiteOr(rectCanvas.w, 0) - pageEl.x) / pageEl.w);
  const y2 = clamp01((finiteOr(rectCanvas.y, pageEl.y) + finiteOr(rectCanvas.h, 0) - pageEl.y) / pageEl.h);
  return { x: x1, y: y1, w: Math.max(0, x2 - x1), h: Math.max(0, y2 - y1) };
}

/**
 * Resolve the page element for a 0-based page index from a Map, an
 * array indexed by pageIndex, or a plain object keyed by pageIndex.
 * Missing/invalid entries fall back to the layout position, so the
 * conversion stays usable before the parent has built the layout.
 */
function resolvePageElement(pagesByIndex, pageIndex) {
  let candidate = null;
  if (pagesByIndex instanceof Map) {
    candidate = pagesByIndex.get(pageIndex) ?? pagesByIndex.get(String(pageIndex)) ?? null;
  } else if (Array.isArray(pagesByIndex)) {
    const direct = pagesByIndex[pageIndex];
    candidate = direct && (direct.pageIndex == null || direct.pageIndex === pageIndex)
      ? direct
      : (pagesByIndex.find((el) => el?.pageIndex === pageIndex) ?? null);
  } else if (pagesByIndex && typeof pagesByIndex === 'object') {
    candidate = pagesByIndex[pageIndex] ?? pagesByIndex[String(pageIndex)] ?? null;
  }
  return isUsablePageElement(candidate) ? candidate : fallbackPageElement(pageIndex);
}

/** Reader annotation pages are 1-based; canvas page indexes are 0-based. */
function pageIndexFromOneBased(value) {
  const page = Number(value);
  return Number.isInteger(page) && page >= 1 ? page - 1 : null;
}

function annotationColorHex(color) {
  if (typeof color === 'string' && ANNOTATION_COLORS[color]) return ANNOTATION_COLORS[color];
  if (typeof color === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color)) return color;
  return ANNOTATION_COLORS.yellow;
}

function readPdfPoint(raw) {
  if (Array.isArray(raw) && raw.length >= 2 && Number.isFinite(raw[0]) && Number.isFinite(raw[1])) {
    return { x: raw[0], y: raw[1] };
  }
  if (raw && typeof raw === 'object' && Number.isFinite(raw.x) && Number.isFinite(raw.y)) {
    return { x: raw.x, y: raw.y };
  }
  return null;
}

/** pageView [x0, y0, x1, y1] -> normalized bounds, or null when degenerate. */
function pageViewBounds(pageView) {
  if (!Array.isArray(pageView) || pageView.length !== 4 || !pageView.every(Number.isFinite)) return null;
  const x0 = Math.min(pageView[0], pageView[2]);
  const x1 = Math.max(pageView[0], pageView[2]);
  const y0 = Math.min(pageView[1], pageView[3]);
  const y1 = Math.max(pageView[1], pageView[3]);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
}

/**
 * Bbox in PDF user-space coords -> page-normalized rel rect, clamped.
 * PDF user space is bottom-origin (Y up, see viewport.convertToPdfPoint
 * in selectionAnchor.js), while canvas rel coords are top-origin: flip Y
 * so imported highlights land on the same visual spot as in the reader.
 */
function normalizePageViewBbox(box, view) {
  const x1 = clamp01((box.minX - view.x0) / view.w);
  const x2 = clamp01((box.maxX - view.x0) / view.w);
  const yTop = clamp01((view.y1 - box.maxY) / view.h);
  const yBottom = clamp01((view.y1 - box.minY) / view.h);
  return { x: x1, y: yTop, w: Math.max(0, x2 - x1), h: Math.max(0, yBottom - yTop) };
}

/**
 * Convert one reader annotation into movable canvas elements.
 *
 * Accepted input shapes (all defensive; anything unusable yields []):
 * - server/pending items: {id, color, body, status, anchor: {...}}
 * - DocumentWorkspace highlights: {annotationId, color, segments,
 *   geometry, rects, page} (anchor fields lifted to the top level)
 * Sources, in precedence order so a highlight never renders twice:
 * anchor.segments quads, then anchor.geometry, then anchor.rects.
 * Element ids are deterministic: `${sourceAnnotationId}#${seq}` in
 * conversion order, with the body-note sticky named `${id}-note`.
 * Imported elements carry sourceAnnotationId, pdfPageIndex, a
 * normalized rel (rect for shapes/ink, point for the note sticky) and
 * status ('active' | 'needs-review', dimmed by the renderer).
 */
export function pdfAnnotationToElements(annotation, pagesByIndex) {
  if (!annotation || typeof annotation !== 'object' || Array.isArray(annotation)) return [];
  const rawId = annotation.id ?? annotation.annotationId ?? annotation.sourceAnnotationId;
  if (rawId == null || String(rawId) === '') return [];
  const sourceAnnotationId = String(rawId);

  const anchor = annotation.anchor && typeof annotation.anchor === 'object' && !Array.isArray(annotation.anchor)
    ? annotation.anchor
    : {};
  const segments = Array.isArray(anchor.segments) ? anchor.segments
    : (Array.isArray(annotation.segments) ? annotation.segments : []);
  const geometry = anchor.geometry && typeof anchor.geometry === 'object' ? anchor.geometry
    : (annotation.geometry && typeof annotation.geometry === 'object' ? annotation.geometry : null);
  const rects = Array.isArray(anchor.rects) ? anchor.rects
    : (Array.isArray(annotation.rects) ? annotation.rects : []);

  const color = annotationColorHex(annotation.color);
  const status = annotation.status === 'needs-review' ? 'needs-review' : 'active';
  const bodyText = typeof annotation.body === 'string' ? annotation.body.trim() : '';

  const elements = [];
  let seq = 0;
  let noteAnchor = null; // {page, pageIndex, bbox, fromGeometry, fallbackSpot}

  const fallbackPageIndex = () => {
    const fromPage = pageIndexFromOneBased(annotation.page ?? anchor.page);
    if (fromPage != null) return fromPage;
    return Number.isInteger(annotation.pdfPageIndex) && annotation.pdfPageIndex >= 0
      ? annotation.pdfPageIndex
      : null;
  };

  function pushShape(page, pageIndex, rel) {
    if (!(rel.w > 0 && rel.h > 0)) return null;
    const element = {
      id: `${sourceAnnotationId}#${seq}`,
      type: 'shape',
      shapeKind: 'rect',
      x: page.x + rel.x * page.w,
      y: page.y + rel.y * page.h,
      w: rel.w * page.w,
      h: rel.h * page.h,
      z: 1,
      locked: false,
      color,
      fillOpacity: 0.35,
      sourceAnnotationId,
      pdfPageIndex: pageIndex,
      rel: { ...rel },
      status,
    };
    seq += 1;
    elements.push(element);
    if (!noteAnchor) {
      noteAnchor = {
        page,
        pageIndex,
        bbox: { x: element.x, y: element.y, w: element.w, h: element.h },
        fromGeometry: false,
        fallbackSpot: false,
      };
    }
    return element;
  }

  // 1. Text-selection segments: one highlight rect per quad.
  for (const segment of segments) {
    if (!segment || typeof segment !== 'object') continue;
    const view = pageViewBounds(segment.pageView);
    if (!view) continue;
    const pageIndex = pageIndexFromOneBased(segment.page) ?? fallbackPageIndex();
    if (pageIndex == null) continue;
    const page = resolvePageElement(pagesByIndex, pageIndex);
    const quads = Array.isArray(segment.quads) ? segment.quads : [];
    for (const quad of quads) {
      if (!Array.isArray(quad) || quad.length < 8 || !quad.slice(0, 8).every(Number.isFinite)) continue;
      const xs = [quad[0], quad[2], quad[4], quad[6]];
      const ys = [quad[1], quad[3], quad[5], quad[7]];
      const rel = normalizePageViewBbox(
        { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) },
        view,
      );
      pushShape(page, pageIndex, rel);
    }
  }

  // 2. Freehand/geometry annotations: rect bbox or ink polyline.
  if (geometry && elements.length === 0) {
    const view = pageViewBounds(geometry.pageView);
    const points = (Array.isArray(geometry.points) ? geometry.points : [])
      .map(readPdfPoint)
      .filter(Boolean)
      .slice(0, MAX_POINTS_PER_INK);
    const pageIndex = pageIndexFromOneBased(geometry.page ?? annotation.page ?? anchor.page)
      ?? fallbackPageIndex();
    if (view && pageIndex != null && points.length > 0) {
      const page = resolvePageElement(pagesByIndex, pageIndex);
      if (geometry.shape === 'ink') {
        if (points.length >= 2) {
          const canvasPoints = points.map((point) => ({
            x: page.x + clamp01((point.x - view.x0) / view.w) * page.w,
            // PDF user space Y-up -> canvas top-origin flip (see above).
            y: page.y + (1 - clamp01((point.y - view.y0) / view.h)) * page.h,
          }));
          const box = inkBoundingBox(canvasPoints);
          const element = {
            id: `${sourceAnnotationId}#${seq}`,
            type: 'ink',
            x: box.x,
            y: box.y,
            w: box.w,
            h: box.h,
            z: 1,
            locked: false,
            points: canvasPoints,
            color,
            sourceAnnotationId,
            pdfPageIndex: pageIndex,
            rel: pageRelRect(page, box),
            status,
          };
          seq += 1;
          elements.push(element);
          noteAnchor = { page, pageIndex, bbox: box, fromGeometry: true, fallbackSpot: false };
        }
      } else {
        const xs = points.map((point) => point.x);
        const ys = points.map((point) => point.y);
        const rel = normalizePageViewBbox(
          { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) },
          view,
        );
        const element = pushShape(page, pageIndex, rel);
        if (element) {
          noteAnchor = {
            page,
            pageIndex,
            bbox: { x: element.x, y: element.y, w: element.w, h: element.h },
            fromGeometry: true,
            fallbackSpot: false,
          };
        }
      }
    }
  }

  // 3. Legacy structured rects: already normalized 0..1 within the page.
  if (elements.length === 0 && rects.length > 0) {
    const pageIndex = fallbackPageIndex();
    if (pageIndex != null) {
      const page = resolvePageElement(pagesByIndex, pageIndex);
      for (const rect of rects) {
        if (!rect || typeof rect !== 'object') continue;
        const rx = Number(rect.x);
        const ry = Number(rect.y);
        const rw = Number(rect.w);
        const rh = Number(rect.h);
        if (![rx, ry, rw, rh].every(Number.isFinite)) continue;
        const x = clamp01(rx);
        const y = clamp01(ry);
        const rel = {
          x,
          y,
          w: Math.max(0, clamp01(rx + rw) - x),
          h: Math.max(0, clamp01(ry + rh) - y),
        };
        pushShape(page, pageIndex, rel);
      }
    }
  }

  // Body note: a sticky beside the first converted bbox. Near the right
  // page edge it is clamped back inside the page (except after geometry,
  // whose placement follows the shared spec literally). Without any
  // bbox a lone note lands at the page top-left corner.
  if (bodyText) {
    let target = noteAnchor;
    if (!target) {
      const pageIndex = fallbackPageIndex();
      if (pageIndex != null) {
        const page = resolvePageElement(pagesByIndex, pageIndex);
        target = {
          page,
          pageIndex,
          bbox: { x: page.x + 16, y: page.y + 16, w: 0, h: 0 },
          fromGeometry: false,
          fallbackSpot: true,
        };
      }
    }
    if (target) {
      const { page, pageIndex, bbox } = target;
      let stickyX = bbox.x + bbox.w + 16;
      if (!target.fromGeometry && !target.fallbackSpot) {
        stickyX = Math.max(page.x, Math.min(stickyX, page.x + page.w - 190));
      }
      if (target.fallbackSpot) stickyX = bbox.x;
      const stickyY = bbox.y;
      elements.push({
        id: `${sourceAnnotationId}-note`,
        type: 'sticky',
        x: stickyX,
        y: stickyY,
        w: 180,
        h: 180,
        z: 1,
        locked: false,
        color,
        text: bodyText,
        sourceAnnotationId,
        pdfPageIndex: pageIndex,
        rel: {
          x: clamp01((stickyX - page.x) / page.w),
          y: clamp01((stickyY - page.y) / page.h),
        },
        status,
      });
    }
  }

  return elements;
}

/**
 * Minimal serializable payload for PUT /api/canvases/:id:
 * keeps the title and a deep copy of the elements only.
 */
export function serializeCanvas(canvas) {
  const source = canvas && typeof canvas === 'object' ? canvas : {};
  return {
    title: typeof source.title === 'string' ? source.title : '',
    // pdf-page images are display-only: never serialize a dataURL.
    elements: stripPdfPageImages(Array.isArray(source.elements) ? source.elements : []).map((element) => (
      element && typeof element === 'object' ? JSON.parse(JSON.stringify(element)) : element
    )),
  };
}

/**
 * Hashtags in a text, in order of first appearance, without '#'.
 * Matches /#([\p{L}\p{N}_-]{1,32})/gu; at most 10 unique tags.
 */
export function extractTags(text) {
  if (typeof text !== 'string') return [];
  const tags = [];
  const seen = new Set();
  for (const match of text.matchAll(/#([\p{L}\p{N}_-]{1,32})/gu)) {
    const tag = match[1];
    if (seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
    if (tags.length >= 10) break;
  }
  return tags;
}

/**
 * Copy of a text/sticky element with `tags` refreshed from its text
 * (call before save). Other element types are copied unchanged.
 */
export function withTags(element) {
  if (!element || typeof element !== 'object') return element;
  if (element.type !== 'text' && element.type !== 'sticky') return { ...element };
  return { ...element, tags: extractTags(element.text || '') };
}

function idSet(ids) {
  if (!ids) return new Set();
  if (ids instanceof Set) return ids;
  if (typeof ids === 'string') return new Set([ids]);
  return new Set(ids);
}

function elementCenter(element, axis) {
  return axis === 'y'
    ? finiteOr(element?.y, 0) + finiteOr(element?.h, 0) / 2
    : finiteOr(element?.x, 0) + finiteOr(element?.w, 0) / 2;
}

/**
 * New array with the targeted elements aligned: mode 'left' sets every
 * targeted x to the smallest targeted x, mode 'top' likewise for y.
 * Non-targeted elements keep their identity (same references).
 */
export function alignElements(elements, ids, mode = 'left') {
  if (!Array.isArray(elements)) return [];
  if (mode !== 'left' && mode !== 'top') return [...elements];
  const targeted = idSet(ids);
  const field = mode === 'left' ? 'x' : 'y';
  let min = Infinity;
  for (const element of elements) {
    if (!element || !targeted.has(element.id) || !isFiniteNumber(element[field])) continue;
    min = Math.min(min, element[field]);
  }
  if (!Number.isFinite(min)) return [...elements];
  return elements.map((element) => (
    element && targeted.has(element.id) && isFiniteNumber(element[field])
      ? { ...element, [field]: min }
      : element
  ));
}

/**
 * New array with the targeted elements evenly distributed along `axis`
 * ('x' by default): targeted centers are spaced between the first and
 * last targeted centers, in center order. Fewer than 3 targeted
 * elements is a no-op copy. Non-targeted elements keep their identity.
 */
export function distributeElements(elements, ids, axis = 'x') {
  if (!Array.isArray(elements)) return [];
  const effectiveAxis = axis === 'y' ? 'y' : 'x';
  const targeted = idSet(ids);
  const entries = [];
  elements.forEach((element, index) => {
    if (element && targeted.has(element.id)) {
      entries.push({ element, index, center: elementCenter(element, effectiveAxis) });
    }
  });
  if (entries.length < 3) return [...elements];
  const sorted = [...entries].sort((a, b) => a.center - b.center || a.index - b.index);
  const first = sorted[0].center;
  const last = sorted[sorted.length - 1].center;
  const step = (last - first) / (sorted.length - 1);
  const replacementByIndex = new Map();
  sorted.forEach((entry, rank) => {
    const center = first + rank * step;
    const size = effectiveAxis === 'y' ? finiteOr(entry.element.h, 0) : finiteOr(entry.element.w, 0);
    const position = center - size / 2;
    replacementByIndex.set(entry.index, effectiveAxis === 'y'
      ? { ...entry.element, y: position }
      : { ...entry.element, x: position });
  });
  return elements.map((element, index) => replacementByIndex.get(index) ?? element);
}

/**
 * Deep copies of the targeted elements (in array order), offset by
 * (+30, +30), with fresh ids from `makeId()` and z values above the
 * current maximum. Returns {elements, newIds}: the originals (same
 * references) followed by the copies.
 */
export function duplicateElements(elements, ids, makeId) {
  if (!Array.isArray(elements)) return { elements: [], newIds: [] };
  const targeted = idSet(ids);
  const make = typeof makeId === 'function' ? makeId : generateElementId;
  let z = nextZ(elements);
  const copies = [];
  const newIds = [];
  for (const element of elements) {
    if (!element || !targeted.has(element.id)) continue;
    let copy;
    try {
      copy = JSON.parse(JSON.stringify(element));
    } catch {
      copy = { ...element };
    }
    const id = String(make());
    copy.id = id;
    copy.x = finiteOr(copy.x, 0) + 30;
    copy.y = finiteOr(copy.y, 0) + 30;
    copy.z = z;
    z += 1;
    copies.push(copy);
    newIds.push(id);
  }
  return { elements: [...elements, ...copies], newIds };
}

/**
 * Starter layouts built with createElement so the workspace only has
 * to place them. `idFactory`, when given, supplies the element ids in
 * creation order. Unknown kinds (and 'blank') give [].
 */
export function applyTemplate(kind, { idFactory } = {}) {
  const makeId = typeof idFactory === 'function' ? idFactory : null;
  let z = 0;
  const make = (type, point, options = {}) => {
    z += 1;
    return createElement(type, point, {
      ...options,
      id: makeId ? makeId() : options.id,
      z: options.z ?? z,
    });
  };
  const title = (options = {}) => make('text', { x: 80, y: 80 }, { text: 'Titre', ...options });

  switch (kind) {
    case 'blank':
      return [];
    case 'lined': {
      const elements = [title()];
      for (let index = 0; index < 6; index += 1) {
        const line = make('shape', { x: 80, y: 180 + index * 64 }, { shapeKind: 'rect' });
        line.w = 600;
        line.h = 2;
        elements.push(line);
      }
      return elements;
    }
    case 'cornell': {
      const heading = title();
      const divider = make('shape', { x: 280, y: 160 }, { shapeKind: 'rect' });
      divider.w = 2;
      divider.h = 600;
      const cue = make('sticky', { x: 80, y: 160 }, { text: '' });
      cue.w = 170;
      const notes = make('text', { x: 300, y: 160 }, { text: '' });
      notes.w = 420;
      return [heading, divider, cue, notes];
    }
    case 'meeting': {
      const heading = title();
      const date = make('text', { x: 80, y: 160 }, { text: '' });
      const agenda = make('text', { x: 80, y: 220 }, {
        text: '- [ ] Tâche 1\n- [ ] Tâche 2\n- [ ] Tâche 3',
      });
      agenda.w = 420;
      agenda.h = 120;
      const notes = make('text', { x: 80, y: 360 }, { text: '' });
      notes.w = 420;
      return [heading, date, agenda, notes];
    }
    default:
      return [];
  }
}

/**
 * Ids (in array order) of elements whose text, caption, title
 * (link.title included) or table cells contain `query`,
 * case-insensitively. An empty query matches nothing.
 */
export function findInCanvas(elements, query) {
  if (!Array.isArray(elements) || typeof query !== 'string') return [];
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches = [];
  for (const element of elements) {
    if (!element || typeof element !== 'object') continue;
    const fields = [element.text, element.caption, element.title];
    if (element.type === 'table' && Array.isArray(element.rows)) {
      for (const row of element.rows) {
        if (Array.isArray(row)) fields.push(...row);
      }
    }
    const hit = fields.some(
      (field) => typeof field === 'string' && field.toLowerCase().includes(needle),
    );
    if (hit && element.id != null) matches.push(element.id);
  }
  return matches;
}
