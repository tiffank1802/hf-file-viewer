/**
 * Pure geometry helpers for the floating canvas assistant window:
 * clamping, bottom-right default, drag/resize behaviour and the
 * localStorage round-trip (corrupt or hostile storage included).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FLOAT_DEFAULT,
  FLOAT_MIN,
  clampFloatRect,
  defaultFloatRect,
  dragFloatRect,
  readFloatRect,
  resizeFloatRect,
  writeFloatRect,
} from '../src/notes/floatModel.js';

const VIEWPORT = { w: 1000, h: 800 };

function fakeStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    getItem(key) {
      return key in data ? data[key] : null;
    },
    setItem(key, value) {
      data[key] = String(value);
    },
  };
}

test('FLOAT_MIN and FLOAT_DEFAULT expose the agreed sizes', () => {
  assert.deepEqual(FLOAT_MIN, { w: 300, h: 260 });
  assert.deepEqual(FLOAT_DEFAULT, { w: 380, h: 420 });
});

test('clampFloatRect keeps an inside rect untouched (and unmutated)', () => {
  const rect = { x: 120, y: 90, w: 380, h: 420 };
  assert.deepEqual(clampFloatRect(rect, VIEWPORT), rect);
  assert.deepEqual(rect, { x: 120, y: 90, w: 380, h: 420 }, 'input untouched');
  assert.notEqual(clampFloatRect(rect, VIEWPORT), rect, 'returns a copy');
});

test('clampFloatRect enforces the minimum size', () => {
  assert.deepEqual(
    clampFloatRect({ x: 10, y: 10, w: 100, h: 80 }, VIEWPORT),
    { x: 10, y: 10, w: FLOAT_MIN.w, h: FLOAT_MIN.h },
  );
});

test('clampFloatRect caps the size at the viewport', () => {
  assert.deepEqual(
    clampFloatRect({ x: 0, y: 0, w: 5000, h: 5000 }, VIEWPORT),
    { x: 0, y: 0, w: VIEWPORT.w, h: VIEWPORT.h },
  );
});

test('clampFloatRect pulls the origin back inside every edge', () => {
  assert.deepEqual(
    clampFloatRect({ x: -40, y: -30, w: 380, h: 420 }, VIEWPORT),
    { x: 0, y: 0, w: 380, h: 420 },
  );
  // Overflow on the right/bottom: the far edge lands on the viewport edge.
  assert.deepEqual(
    clampFloatRect({ x: 900, y: 700, w: 380, h: 420 }, VIEWPORT),
    { x: VIEWPORT.w - 380, y: VIEWPORT.h - 420, w: 380, h: 420 },
  );
});

test('clampFloatRect falls back to defaults for non-finite fields', () => {
  assert.deepEqual(
    clampFloatRect({ x: NaN, y: Infinity, w: 'oops', h: undefined }, VIEWPORT),
    { x: 0, y: 0, w: FLOAT_DEFAULT.w, h: FLOAT_DEFAULT.h },
  );
  assert.deepEqual(
    clampFloatRect(null, VIEWPORT),
    { x: 0, y: 0, w: FLOAT_DEFAULT.w, h: FLOAT_DEFAULT.h },
  );
  assert.deepEqual(
    clampFloatRect(undefined, VIEWPORT),
    { x: 0, y: 0, w: FLOAT_DEFAULT.w, h: FLOAT_DEFAULT.h },
  );
});

test('clampFloatRect lets a viewport smaller than the minimum win', () => {
  assert.deepEqual(
    clampFloatRect({ x: 50, y: 40, w: 380, h: 420 }, { w: 200, h: 180 }),
    { x: 0, y: 0, w: 200, h: 180 },
  );
});

test('clampFloatRect accepts a custom minimum', () => {
  assert.deepEqual(
    clampFloatRect({ x: 0, y: 0, w: 10, h: 10 }, VIEWPORT, { w: 150, h: 120 }),
    { x: 0, y: 0, w: 150, h: 120 },
  );
});

test('defaultFloatRect anchors bottom-right with a 16px margin', () => {
  assert.deepEqual(defaultFloatRect(VIEWPORT), {
    x: VIEWPORT.w - FLOAT_DEFAULT.w - 16,
    y: VIEWPORT.h - FLOAT_DEFAULT.h - 16,
    w: FLOAT_DEFAULT.w,
    h: FLOAT_DEFAULT.h,
  });
});

test('defaultFloatRect clamps into a tiny viewport', () => {
  assert.deepEqual(defaultFloatRect({ w: 320, h: 300 }), { x: 0, y: 0, w: 320, h: 300 });
});

test('dragFloatRect moves by the delta then clamps at every edge', () => {
  const rect = { x: 100, y: 100, w: 380, h: 420 };
  assert.deepEqual(dragFloatRect(rect, { dx: 25, dy: -10 }, VIEWPORT), { ...rect, x: 125, y: 90 });
  assert.deepEqual(
    dragFloatRect(rect, { dx: -500, dy: -500 }, VIEWPORT),
    { x: 0, y: 0, w: 380, h: 420 },
  );
  assert.deepEqual(
    dragFloatRect(rect, { dx: 5000, dy: 5000 }, VIEWPORT),
    { x: VIEWPORT.w - 380, y: VIEWPORT.h - 420, w: 380, h: 420 },
  );
  assert.deepEqual(dragFloatRect(rect, {}, VIEWPORT), rect);
  assert.deepEqual(dragFloatRect(rect, null, VIEWPORT), rect);
});

test('resizeFloatRect grows from the south-east corner, anchor fixed', () => {
  const rect = { x: 100, y: 100, w: 380, h: 420 };
  assert.deepEqual(
    resizeFloatRect(rect, { dx: 120, dy: 60 }, VIEWPORT, 'se'),
    { x: 100, y: 100, w: 500, h: 480 },
  );
  // Default corner is 'se'.
  assert.deepEqual(resizeFloatRect(rect, { dx: 120, dy: 60 }, VIEWPORT), { x: 100, y: 100, w: 500, h: 480 });
});

test('resizeFloatRect never shrinks below the minimum', () => {
  const rect = { x: 100, y: 100, w: 380, h: 420 };
  assert.deepEqual(
    resizeFloatRect(rect, { dx: -9999, dy: -9999 }, VIEWPORT, 'se'),
    { x: 100, y: 100, w: FLOAT_MIN.w, h: FLOAT_MIN.h },
  );
});

test('resizeFloatRect never grows past the viewport edge', () => {
  const rect = { x: 800, y: 600, w: 200, h: 200 };
  // Clamped on input to at least the minimum, then growth is capped by
  // the space remaining from the anchored corner.
  const base = clampFloatRect(rect, VIEWPORT);
  const grown = resizeFloatRect(base, { dx: 9999, dy: 9999 }, VIEWPORT, 'se');
  assert.deepEqual(grown, {
    x: base.x,
    y: base.y,
    w: VIEWPORT.w - base.x,
    h: VIEWPORT.h - base.y,
  });
  // A mid-size growth is capped per axis, not by the full viewport.
  assert.deepEqual(
    resizeFloatRect({ x: 100, y: 100, w: 380, h: 420 }, { dx: 9999, dy: 10 }, VIEWPORT, 'se'),
    { x: 100, y: 100, w: VIEWPORT.w - 100, h: 430 },
  );
});

test('resizeFloatRect leaves unsupported corners unchanged (clamped)', () => {
  const rect = { x: -10, y: 100, w: 380, h: 420 };
  const clamped = clampFloatRect(rect, VIEWPORT);
  for (const corner of ['nw', 'ne', 'sw']) {
    assert.deepEqual(resizeFloatRect(rect, { dx: 50, dy: 50 }, VIEWPORT, corner), clamped);
  }
  // An omitted corner defaults to 'se' and does resize.
  assert.deepEqual(
    resizeFloatRect(rect, { dx: 50, dy: 50 }, VIEWPORT),
    { ...clamped, w: clamped.w + 50, h: clamped.h + 50 },
  );
});

test('writeFloatRect/readFloatRect round-trip through fake storage', () => {
  const storage = fakeStorage();
  const rect = { x: 222, y: 111, w: 400, h: 300 };
  assert.equal(writeFloatRect(storage, 'float-key', rect), true);
  assert.deepEqual(readFloatRect(storage, 'float-key', VIEWPORT), rect);
  // A persisted rect is re-clamped against a smaller viewport on read.
  assert.deepEqual(
    readFloatRect(storage, 'float-key', { w: 500, h: 400 }),
    { x: 100, y: 100, w: 400, h: 300 },
  );
});

test('readFloatRect falls back to the default for missing/corrupt data', () => {
  const expected = defaultFloatRect(VIEWPORT);
  assert.deepEqual(readFloatRect(fakeStorage(), 'absent', VIEWPORT), expected);
  assert.deepEqual(readFloatRect(fakeStorage({ k: 'not json' }), 'k', VIEWPORT), expected);
  assert.deepEqual(readFloatRect(fakeStorage({ k: '[1,2]' }), 'k', VIEWPORT), expected);
  assert.deepEqual(readFloatRect(fakeStorage({ k: '"text"' }), 'k', VIEWPORT), expected);
  assert.deepEqual(readFloatRect(fakeStorage({ k: 'null' }), 'k', VIEWPORT), expected);
  assert.deepEqual(readFloatRect(null, 'k', VIEWPORT), expected);
  assert.deepEqual(readFloatRect(undefined, 'k', VIEWPORT), expected);
});

test('readFloatRect clamps a stored out-of-viewport rect', () => {
  const storage = fakeStorage({ k: JSON.stringify({ x: 9999, y: -5, w: 10, h: 10 }) });
  assert.deepEqual(readFloatRect(storage, 'k', VIEWPORT), {
    x: VIEWPORT.w - FLOAT_MIN.w,
    y: 0,
    w: FLOAT_MIN.w,
    h: FLOAT_MIN.h,
  });
});

test('storage helpers tolerate hostile storage without throwing', () => {
  const hostile = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
  };
  assert.deepEqual(readFloatRect(hostile, 'k', VIEWPORT), defaultFloatRect(VIEWPORT));
  assert.equal(writeFloatRect(hostile, 'k', { x: 0, y: 0, w: 380, h: 420 }), false);
  assert.equal(writeFloatRect(null, 'k', { x: 0, y: 0, w: 380, h: 420 }), false);
  assert.equal(writeFloatRect(undefined, 'k', { x: 0, y: 0, w: 380, h: 420 }), false);
});
