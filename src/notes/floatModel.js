/**
 * Pure geometry model for the floating canvas assistant window.
 *
 * Rects are { x, y, w, h } in CSS pixels relative to the positioning
 * parent (the notes shell). Every helper clamps into the viewport so a
 * restored rect can never render off-canvas, and tolerates missing or
 * non-finite input by falling back to the defaults.
 */

export const FLOAT_MIN = Object.freeze({ w: 300, h: 260 });
export const FLOAT_DEFAULT = Object.freeze({ w: 380, h: 420 });

function finiteOr(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function normalizeViewport(viewport) {
  const w = finiteOr(viewport?.w, FLOAT_DEFAULT.w);
  const h = finiteOr(viewport?.h, FLOAT_DEFAULT.h);
  return {
    w: w > 0 ? w : FLOAT_DEFAULT.w,
    h: h > 0 ? h : FLOAT_DEFAULT.h,
  };
}

function normalizeMin(min) {
  const source = min && typeof min === 'object' ? min : FLOAT_MIN;
  const w = finiteOr(source.w, FLOAT_MIN.w);
  const h = finiteOr(source.h, FLOAT_MIN.h);
  return {
    w: w > 0 ? w : FLOAT_MIN.w,
    h: h > 0 ? h : FLOAT_MIN.h,
  };
}

/**
 * Clamp a rect inside the viewport: w/h at least `min` (unless the
 * viewport itself is smaller, in which case the viewport wins) and at
 * most the viewport, x/y pulled back so the rect stays fully visible.
 * Non-finite fields fall back to FLOAT_DEFAULT sizes and a 0 origin.
 */
export function clampFloatRect(rect, viewport, min = FLOAT_MIN) {
  const { w: vw, h: vh } = normalizeViewport(viewport);
  const { w: minW, h: minH } = normalizeMin(min);
  const width = clamp(finiteOr(rect?.w, FLOAT_DEFAULT.w), Math.min(minW, vw), vw);
  const height = clamp(finiteOr(rect?.h, FLOAT_DEFAULT.h), Math.min(minH, vh), vh);
  const x = clamp(finiteOr(rect?.x, 0), 0, vw - width);
  const y = clamp(finiteOr(rect?.y, 0), 0, vh - height);
  return { x, y, w: width, h: height };
}

/** Bottom-right anchored default rect (16px margin), clamped. */
export function defaultFloatRect(viewport) {
  const { w: vw, h: vh } = normalizeViewport(viewport);
  return clampFloatRect(
    {
      x: vw - FLOAT_DEFAULT.w - 16,
      y: vh - FLOAT_DEFAULT.h - 16,
      w: FLOAT_DEFAULT.w,
      h: FLOAT_DEFAULT.h,
    },
    viewport,
  );
}

/** Move a rect by a delta, then clamp it back inside the viewport. */
export function dragFloatRect(rect, delta, viewport) {
  const base = clampFloatRect(rect, viewport);
  const dx = finiteOr(delta?.dx, 0);
  const dy = finiteOr(delta?.dy, 0);
  return clampFloatRect({ ...base, x: base.x + dx, y: base.y + dy }, viewport);
}

/**
 * Resize from a corner handle. Only the south-east corner ('se') is
 * supported: the opposite (north-west) corner stays anchored and the
 * size is clamped to the minimum and to the space left in the viewport.
 * Any other corner returns the clamped rect unchanged.
 */
export function resizeFloatRect(rect, delta, viewport, corner = 'se') {
  const base = clampFloatRect(rect, viewport);
  if (corner !== 'se') return base;
  const { w: vw, h: vh } = normalizeViewport(viewport);
  const dx = finiteOr(delta?.dx, 0);
  const dy = finiteOr(delta?.dy, 0);
  const maxW = vw - base.x;
  const maxH = vh - base.y;
  return {
    x: base.x,
    y: base.y,
    w: clamp(base.w + dx, Math.min(FLOAT_MIN.w, maxW), maxW),
    h: clamp(base.h + dy, Math.min(FLOAT_MIN.h, maxH), maxH),
  };
}

/**
 * Read a persisted rect from a Storage-like object ({ getItem }). Any
 * failure — missing key, corrupt JSON, throwing storage, null storage —
 * falls back to the default rect for the viewport.
 */
export function readFloatRect(storage, key, viewport) {
  try {
    const raw = storage?.getItem?.(key);
    if (typeof raw !== 'string' || !raw) return defaultFloatRect(viewport);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return defaultFloatRect(viewport);
    }
    return clampFloatRect(parsed, viewport);
  } catch {
    return defaultFloatRect(viewport);
  }
}

/**
 * Persist a rect to a Storage-like object ({ setItem }). Returns false
 * instead of throwing when storage is unavailable or refuses the write
 * (private mode, quota), so callers can ignore persistence failures.
 */
export function writeFloatRect(storage, key, rect) {
  try {
    if (!storage || typeof storage.setItem !== 'function') return false;
    const plain = {
      x: finiteOr(rect?.x, 0),
      y: finiteOr(rect?.y, 0),
      w: finiteOr(rect?.w, FLOAT_DEFAULT.w),
      h: finiteOr(rect?.h, FLOAT_DEFAULT.h),
    };
    storage.setItem(key, JSON.stringify(plain));
    return true;
  } catch {
    return false;
  }
}
