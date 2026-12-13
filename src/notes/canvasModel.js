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

export const ELEMENT_TYPES = ['text', 'sticky', 'ink', 'shape', 'image'];
export const SHAPE_KINDS = ['rect', 'ellipse', 'arrow'];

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
};

/**
 * Create a new element of the given type at a canvas point.
 * Unknown types fall back to a text element. `options` may carry
 * {id, z, color, shapeKind, text, src, caption, points} overrides;
 * callers usually pass z from nextZ(elements).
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
    for (const field of ['text', 'color', 'src', 'caption']) {
      if (element[field] != null && typeof element[field] !== 'string') {
        errors.push(`${label}: ${field} must be a string`);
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
    clean.push(next);
  }
  return clean;
}

/**
 * Minimal serializable payload for PUT /api/canvases/:id:
 * keeps the title and a deep copy of the elements only.
 */
export function serializeCanvas(canvas) {
  const source = canvas && typeof canvas === 'object' ? canvas : {};
  return {
    title: typeof source.title === 'string' ? source.title : '',
    elements: (Array.isArray(source.elements) ? source.elements : []).map((element) => (
      element && typeof element === 'object' ? JSON.parse(JSON.stringify(element)) : element
    )),
  };
}
