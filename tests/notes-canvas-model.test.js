/**
 * Pure canvas-model helpers for the notes workspace: zoom clamping,
 * screen<->canvas round-trips, z ordering, element factories and the
 * backend-mirroring validation caps.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ELEMENT_TYPES,
  canvasToScreen,
  clampZoom,
  createElement,
  nextZ,
  sanitizeElements,
  screenToCanvas,
  serializeCanvas,
  validateElements,
} from '../src/notes/canvasModel.js';

test('clampZoom bounds to [0.25, 3] and falls back to 1 when invalid', () => {
  assert.equal(clampZoom(0), 0.25);
  assert.equal(clampZoom(0.01), 0.25);
  assert.equal(clampZoom(0.25), 0.25);
  assert.equal(clampZoom(1), 1);
  assert.equal(clampZoom(2.5), 2.5);
  assert.equal(clampZoom(3), 3);
  assert.equal(clampZoom(99), 3);
  assert.equal(clampZoom(Number.NaN), 1);
  assert.equal(clampZoom(Infinity), 1);
  assert.equal(clampZoom('2'), 1);
  assert.equal(clampZoom(undefined), 1);
});

test('screenToCanvas matches canvas * zoom + pan', () => {
  const view = { pan: { x: 100, y: -40 }, zoom: 2 };
  assert.deepEqual(screenToCanvas({ sx: 100, sy: -40 }, view), { x: 0, y: 0 });
  assert.deepEqual(screenToCanvas({ sx: 300, sy: 60 }, view), { x: 100, y: 50 });
  assert.deepEqual(canvasToScreen({ x: 100, y: 50 }, view), { sx: 300, sy: 60 });
});

test('screen<->canvas round-trips with pan and zoom != 1', () => {
  for (const zoom of [0.25, 0.5, 1, 1.7, 3]) {
    const view = { pan: { x: -37.5, y: 123.25 }, zoom };
    const canvasPoint = { x: 42.5, y: -88.75 };
    const screenPoint = canvasToScreen(canvasPoint, view);
    const roundTripped = screenToCanvas(screenPoint, view);
    assert.ok(Math.abs(roundTripped.x - canvasPoint.x) < 1e-9, `x at zoom ${zoom}`);
    assert.ok(Math.abs(roundTripped.y - canvasPoint.y) < 1e-9, `y at zoom ${zoom}`);
    assert.deepEqual(screenToCanvas(canvasToScreen(roundTripped, view), view), roundTripped);
  }
  // {x, y}-shaped screen points are accepted too.
  const view = { pan: { x: 10, y: 20 }, zoom: 1 };
  assert.deepEqual(screenToCanvas({ x: 10, y: 20 }, view), { x: 0, y: 0 });
});

test('nextZ is max(z)+1 and 1 for an empty canvas', () => {
  assert.equal(nextZ([]), 1);
  assert.equal(nextZ(null), 1);
  assert.equal(nextZ(undefined), 1);
  assert.equal(nextZ([{ z: 1 }, { z: 7 }, { z: 3 }]), 8);
  assert.equal(nextZ([{ z: 0 }]), 1);
  assert.equal(nextZ([{ id: 'no-z' }, { z: Number.NaN }]), 1);
});

test('factories apply the documented defaults per type', () => {
  const text = createElement('text', { x: 10, y: 20 }, { z: 3 });
  assert.equal(text.type, 'text');
  assert.equal(text.w, 220);
  assert.equal(text.h, 64);
  assert.equal(text.x, 10);
  assert.equal(text.y, 20);
  assert.equal(text.z, 3);
  assert.equal(text.text, '');
  assert.ok(text.id, 'an id is generated');

  const sticky = createElement('sticky', { x: 0, y: 0 }, { z: 1 });
  assert.equal(sticky.w, 180);
  assert.equal(sticky.h, 180);
  assert.equal(sticky.color, '#ffd60a', 'sticky defaults to yellow');
  const stickyPink = createElement('sticky', { x: 0, y: 0 }, { color: '#ff375f' });
  assert.equal(stickyPink.color, '#ff375f');

  const shape = createElement('shape', { x: 5, y: 6 }, {});
  assert.equal(shape.w, 160);
  assert.equal(shape.h, 110);
  assert.equal(shape.shapeKind, 'rect');
  const arrow = createElement('shape', { x: 0, y: 0 }, { shapeKind: 'arrow' });
  assert.equal(arrow.shapeKind, 'arrow');
  const badShape = createElement('shape', { x: 0, y: 0 }, { shapeKind: 'star' });
  assert.equal(badShape.shapeKind, 'rect', 'unknown shapeKind falls back to rect');

  const ink = createElement('ink', { x: 0, y: 0 }, {
    points: [{ x: 10, y: 20 }, { x: 40, y: 5 }, { x: 25, y: 60 }],
  });
  assert.equal(ink.type, 'ink');
  assert.deepEqual(ink.points, [{ x: 10, y: 20 }, { x: 40, y: 5 }, { x: 25, y: 60 }]);
  assert.deepEqual(
    { x: ink.x, y: ink.y, w: ink.w, h: ink.h },
    { x: 10, y: 5, w: 30, h: 55 },
    'ink x/y/w/h describe the points bounding box',
  );

  const emptyInk = createElement('ink', { x: 9, y: 9 }, {});
  assert.deepEqual(emptyInk.points, []);

  const image = createElement('image', { x: 1, y: 2 }, { src: 'data:image/png;base64,xx' });
  assert.equal(image.type, 'image');
  assert.equal(image.src, 'data:image/png;base64,xx');

  const unknown = createElement('video', { x: 0, y: 0 }, {});
  assert.equal(unknown.type, 'text', 'unknown types fall back to text');
  assert.ok(ELEMENT_TYPES.includes(unknown.type));
});

test('validateElements passes a valid canvas', () => {
  const valid = [
    createElement('text', { x: 0, y: 0 }, { z: 1, text: 'bonjour' }),
    createElement('sticky', { x: 300, y: 0 }, { z: 2 }),
    createElement('shape', { x: 0, y: 300 }, { z: 3, shapeKind: 'ellipse' }),
    createElement('ink', { x: 0, y: 0 }, { z: 4, points: [{ x: 0, y: 0 }, { x: 9, y: 9 }] }),
    createElement('image', { x: 500, y: 0 }, { z: 5, src: 'https://example.test/a.png' }),
  ];
  assert.deepEqual(validateElements(valid), { ok: true, errors: [] });
  assert.deepEqual(validateElements([]), { ok: true, errors: [] });
});

test('validateElements rejects more than 500 elements', () => {
  const tooMany = Array.from({ length: 501 }, (_, index) => (
    createElement('text', { x: index, y: 0 }, { z: index + 1 })
  ));
  const result = validateElements(tooMany);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes('500')));
  // Exactly 500 still passes the cap.
  assert.equal(validateElements(tooMany.slice(0, 500)).ok, true);
});

test('validateElements rejects non-finite numbers', () => {
  const badX = [{ id: 'a', type: 'text', x: Number.NaN, y: 0, w: 100, h: 40, z: 1, text: '' }];
  const result = validateElements(badX);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes('x must be a finite number')));

  const badPoint = [{
    id: 'b', type: 'ink', x: 0, y: 0, w: 10, h: 10, z: 1,
    points: [{ x: 0, y: 0 }, { x: Infinity, y: 1 }],
  }];
  const inkResult = validateElements(badPoint);
  assert.equal(inkResult.ok, false);
  assert.ok(inkResult.errors.some((error) => error.includes('points[1]')));
});

test('validateElements rejects unknown types and shape kinds', () => {
  const badType = [{ id: 'a', type: 'video', x: 0, y: 0, w: 10, h: 10, z: 1 }];
  const typeResult = validateElements(badType);
  assert.equal(typeResult.ok, false);
  assert.ok(typeResult.errors.some((error) => error.includes('unknown type')));

  const badShape = [{ id: 'b', type: 'shape', shapeKind: 'star', x: 0, y: 0, w: 10, h: 10, z: 1 }];
  const shapeResult = validateElements(badShape);
  assert.equal(shapeResult.ok, false);
  assert.ok(shapeResult.errors.some((error) => error.includes('shapeKind')));

  assert.equal(validateElements('nope').ok, false);
  assert.equal(validateElements(null).ok, false);
});

test('serializeCanvas keeps title + a deep copy of elements only', () => {
  const canvas = {
    id: 'c1',
    title: 'Titre',
    documentPath: 'GM/a.pdf',
    local: true,
    elements: [createElement('text', { x: 1, y: 2 }, { text: 'salut' })],
  };
  const serialized = serializeCanvas(canvas);
  assert.deepEqual(Object.keys(serialized).sort(), ['elements', 'title']);
  assert.equal(serialized.title, 'Titre');
  assert.equal(serialized.elements[0].text, 'salut');
  serialized.elements[0].text = 'mutated';
  assert.equal(canvas.elements[0].text, 'salut', 'serialization is a deep copy');
  assert.deepEqual(serializeCanvas(null), { title: '', elements: [] });
});

test('sanitizeElements drops poisoned entries and strips invalid fields', () => {
  const clean = sanitizeElements([
    { id: 'a', type: 'text', x: 1, y: 2, text: { evil: true }, color: 42 },
    { id: 'b', type: 'ink', x: 0, y: 0, points: [{ x: 1, y: 2 }, null, { x: Number.NaN, y: 3 }, { x: 4, y: 5 }] },
    { id: 'c', type: 'ink', x: 0, y: 0, points: [{ x: 'bad', y: 1 }] },
    { id: 'd', type: 'unknown-type', x: 0, y: 0 },
    { id: 'e', type: 'shape', x: 0, y: 0, shapeKind: 'bogus' },
    null,
    { type: 'text', x: 0, y: 0 },
  ]);
  assert.deepEqual(clean.map((el) => el.id), ['a', 'b', 'e']);
  assert.equal('text' in clean[0], false);
  assert.equal('color' in clean[0], false);
  assert.deepEqual(clean[1].points, [{ x: 1, y: 2 }, { x: 4, y: 5 }]);
  assert.equal(clean[2].shapeKind, 'rect');
  assert.deepEqual(sanitizeElements('nope'), []);
});
