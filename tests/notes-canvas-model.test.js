/**
 * Pure canvas-model helpers for the notes workspace: zoom clamping,
 * screen<->canvas round-trips, z ordering, element factories and the
 * backend-mirroring validation caps.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ANNOTATION_COLORS,
  ELEMENT_TYPES,
  PDF_PAGE_GAP,
  PDF_PAGE_H,
  PDF_PAGE_W,
  SHAPE_KINDS,
  alignElements,
  applyTemplate,
  canvasToScreen,
  clampZoom,
  createElement,
  currentPageIndexAtCenter,
  distributeElements,
  duplicateElements,
  extractTags,
  findInCanvas,
  layoutPdfPages,
  panToCenterElement,
  nextZ,
  pageAtPoint,
  pageRelForPoint,
  pageRelRect,
  pdfAnnotationToElements,
  sanitizeElements,
  screenToCanvas,
  serializeCanvas,
  stripPdfPageImages,
  validateElements,
  withTags,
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

function closeTo(actual, expected, tolerance = 1e-9) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} should be close to ${expected}`);
}

test('PDF page constants and annotation colour map follow the shared spec', () => {
  assert.equal(PDF_PAGE_W, 760);
  assert.equal(PDF_PAGE_H, 1075);
  assert.equal(PDF_PAGE_H, Math.round(760 * 842 / 595));
  assert.equal(PDF_PAGE_GAP, 40);
  assert.deepEqual(ANNOTATION_COLORS, {
    yellow: '#ffd60a',
    green: '#34c759',
    blue: '#0a84ff',
    pink: '#ff375f',
  });
  assert.ok(ELEMENT_TYPES.includes('pdf-page'));
});

test('layoutPdfPages stacks pages with the gap and clamps the count', () => {
  const pages = layoutPdfPages(3);
  assert.equal(pages.length, 3);
  assert.deepEqual(pages[0], {
    id: 'pdf-page-0', type: 'pdf-page', pageIndex: 0,
    x: 0, y: 0, w: 760, h: PDF_PAGE_H, z: 0, locked: true, src: null,
  });
  assert.equal(pages[1].id, 'pdf-page-1');
  assert.equal(pages[1].pageIndex, 1);
  assert.equal(pages[1].y, PDF_PAGE_H + PDF_PAGE_GAP);
  assert.equal(pages[2].y, 2 * (PDF_PAGE_H + PDF_PAGE_GAP));
  assert.equal(layoutPdfPages(600).length, 500, 'clamped to the 500 element cap');
  assert.deepEqual(layoutPdfPages(-3), []);
  assert.deepEqual(layoutPdfPages(Number.NaN), []);
  assert.equal(layoutPdfPages(2.9).length, 2);
  assert.deepEqual(layoutPdfPages(0), []);
});

test('pageAtPoint hits pages, misses the gap and the outside', () => {
  const pages = layoutPdfPages(3);
  assert.equal(pageAtPoint(pages, { x: 0, y: 0 }).pageIndex, 0);
  assert.equal(pageAtPoint(pages, { x: 380, y: PDF_PAGE_H + PDF_PAGE_GAP + 10 }).pageIndex, 1);
  assert.equal(pageAtPoint(pages, { x: 10, y: PDF_PAGE_H + 20 }), null, 'the gap is no page');
  assert.equal(pageAtPoint(pages, { x: PDF_PAGE_W + 1, y: 10 }), null);
  assert.equal(pageAtPoint(pages, { x: -1, y: 10 }), null);
  assert.equal(pageAtPoint(null, { x: 0, y: 0 }), null);
  assert.equal(pageAtPoint(pages, { x: Number.NaN, y: 0 }), null);
  assert.equal(pageAtPoint(pages, null), null);
});

test('pageRelForPoint and pageRelRect normalize and clamp', () => {
  const pages = layoutPdfPages(2);
  const page = pages[1];
  const y1 = page.y;
  assert.deepEqual(
    pageRelForPoint(page, { x: PDF_PAGE_W / 2, y: y1 + PDF_PAGE_H / 2 }),
    { x: 0.5, y: 0.5 },
  );
  assert.deepEqual(pageRelForPoint(page, { x: 99999, y: y1 - 50 }), { x: 1, y: 0 });
  assert.deepEqual(pageRelForPoint(null, { x: 1, y: 1 }), { x: 0, y: 0 });

  const rel = pageRelRect(pages[0], { x: 190, y: PDF_PAGE_H / 4, w: 380, h: PDF_PAGE_H / 2 });
  assert.deepEqual(rel, { x: 0.25, y: 0.25, w: 0.5, h: 0.5 });
  const clamped = pageRelRect(pages[0], { x: -100, y: -100, w: 200, h: 200 });
  assert.equal(clamped.x, 0);
  assert.equal(clamped.y, 0);
  closeTo(clamped.w, 100 / PDF_PAGE_W);
  assert.deepEqual(pageRelRect(null, { x: 0, y: 0, w: 10, h: 10 }), { x: 0, y: 0, w: 0, h: 0 });
});

test('pdfAnnotationToElements converts segment quads to highlight shapes', () => {
  const pages = layoutPdfPages(2);
  const [shape] = pdfAnnotationToElements({
    id: 'ann1',
    color: 'blue',
    status: 'needs-review',
    body: '',
    anchor: {
      page: 1,
      segments: [{
        page: 1,
        pageView: [0, 0, 612, 792],
        quads: [[61.2, 79.2, 306, 79.2, 306, 118.8, 61.2, 118.8]],
      }],
    },
  }, pages);
  assert.equal(shape.id, 'ann1#0');
  assert.equal(shape.type, 'shape');
  assert.equal(shape.shapeKind, 'rect');
  assert.equal(shape.color, '#0a84ff');
  assert.equal(shape.fillOpacity, 0.35);
  assert.equal(shape.z, 1);
  assert.equal(shape.locked, false);
  assert.equal(shape.sourceAnnotationId, 'ann1');
  assert.equal(shape.pdfPageIndex, 0);
  assert.equal(shape.status, 'needs-review');
  closeTo(shape.rel.x, 0.1);
  // Stored quads are PDF user space (Y up): y 79.2..118.8 of 792 is near
  // the printed bottom, i.e. rel.y 0.85 in top-origin canvas coords.
  closeTo(shape.rel.y, 0.85);
  closeTo(shape.rel.w, 0.4);
  closeTo(shape.rel.h, 0.05);
  closeTo(shape.x, 0.1 * PDF_PAGE_W);
  closeTo(shape.y, 0.85 * PDF_PAGE_H);
  closeTo(shape.w, 0.4 * PDF_PAGE_W);
  closeTo(shape.h, 0.05 * PDF_PAGE_H);
});

test('pdfAnnotationToElements spans segment pages and honours a Map of pages', () => {
  const pages = layoutPdfPages(2);
  const elements = pdfAnnotationToElements({
    annotationId: 'multi',
    color: 'pink',
    anchor: {
      segments: [
        { page: 1, pageView: [0, 0, 100, 100], quads: [[0, 0, 50, 0, 50, 50, 0, 50]] },
        { page: 2, pageView: [0, 0, 100, 100], quads: [[50, 50, 100, 50, 100, 100, 50, 100]] },
      ],
    },
  }, pages);
  assert.equal(elements.length, 2);
  assert.deepEqual(elements.map((el) => el.id), ['multi#0', 'multi#1']);
  assert.deepEqual(elements.map((el) => el.pdfPageIndex), [0, 1]);
  assert.deepEqual(elements.map((el) => el.color), ['#ff375f', '#ff375f']);
  assert.equal(elements[1].x, pages[1].x + 0.5 * PDF_PAGE_W);
  // User-space quad y 50..100 (top of printed page) -> rel.y 0 after flip.
  assert.equal(elements[1].y, pages[1].y);

  // A Map keyed by pageIndex with a custom offset wins over the layout.
  const custom = {
    id: 'pdf-page-0', type: 'pdf-page', pageIndex: 0,
    x: 1000, y: 2000, w: PDF_PAGE_W, h: PDF_PAGE_H, z: 0, locked: true, src: null,
  };
  const [mapped] = pdfAnnotationToElements({
    id: 'mapped',
    anchor: { segments: [{ page: 1, pageView: [0, 0, 100, 100], quads: [[25, 25, 75, 25, 75, 75, 25, 75]] }] },
  }, new Map([[0, custom]]));
  assert.equal(mapped.x, 1000 + 0.25 * PDF_PAGE_W);
  assert.equal(mapped.y, 2000 + 0.25 * PDF_PAGE_H);
});

test('pdfAnnotationToElements converts a geometry rect and its body note', () => {
  const pages = layoutPdfPages(2);
  const elements = pdfAnnotationToElements({
    id: 'g1',
    color: 'green',
    body: 'Zone à vérifier',
    anchor: {
      page: 2,
      geometry: { shape: 'rect', pageView: [0, 0, 612, 792], points: [[61.2, 79.2], [306, 237.6]] },
    },
  }, pages);
  assert.equal(elements.length, 2);
  const [shape, sticky] = elements;
  assert.equal(shape.type, 'shape');
  assert.equal(shape.pdfPageIndex, 1);
  assert.equal(shape.color, '#34c759');
  assert.equal(shape.status, 'active');
  closeTo(shape.rel.x, 0.1);
  // User-space y 79.2..237.6 of 792 -> flipped rel.y = (792-237.6)/792.
  closeTo(shape.rel.y, 0.7);
  closeTo(shape.rel.w, 0.4);
  closeTo(shape.rel.h, 0.2);
  assert.equal(sticky.id, 'g1-note');
  assert.equal(sticky.type, 'sticky');
  assert.equal(sticky.text, 'Zone à vérifier');
  assert.equal(sticky.sourceAnnotationId, 'g1');
  assert.equal(sticky.pdfPageIndex, 1);
  closeTo(sticky.x, shape.x + shape.w + 16);
  closeTo(sticky.y, shape.y);
  closeTo(sticky.rel.x, (sticky.x - pages[1].x) / PDF_PAGE_W);
});

test('pdfAnnotationToElements offsets geometry ink points onto the page', () => {
  const pages = layoutPdfPages(1);
  const [ink] = pdfAnnotationToElements({
    id: 'ink1',
    color: 'yellow',
    anchor: {
      page: 1,
      geometry: { shape: 'ink', pageView: [0, 0, 100, 200], points: [[10, 20], [50, 60], [90, 20]] },
    },
  }, pages);
  assert.equal(ink.type, 'ink');
  assert.equal(ink.id, 'ink1#0');
  assert.equal(ink.color, '#ffd60a');
  // Y flipped (PDF user space -> canvas top-origin): y=20 -> 0.9*H, y=60 -> 0.7*H.
  assert.deepEqual(ink.points, [
    { x: 76, y: 967.5 },
    { x: 380, y: 752.5 },
    { x: 684, y: 967.5 },
  ]);
  assert.deepEqual(
    { x: ink.x, y: ink.y, w: ink.w, h: ink.h },
    { x: 76, y: 752.5, w: 608, h: 215 },
  );
  closeTo(ink.rel.x, 0.1);
  // Ink bbox top in canvas coords is 752.5 (user-space y=60 flipped).
  closeTo(ink.rel.y, 0.7);
  closeTo(ink.rel.w, 0.8);
  closeTo(ink.rel.h, 0.2);
  assert.equal(ink.pdfPageIndex, 0);
});

test('pdfAnnotationToElements converts legacy rects with the default colour', () => {
  const pages = layoutPdfPages(1);
  const [shape] = pdfAnnotationToElements({
    id: 'r1',
    color: 'inconnue',
    anchor: { page: 1, rects: [{ x: 0.25, y: 0.5, w: 0.5, h: 0.25 }] },
  }, pages);
  assert.equal(shape.color, '#ffd60a', 'unknown colour names fall back to yellow');
  assert.deepEqual(shape.rel, { x: 0.25, y: 0.5, w: 0.5, h: 0.25 });
  assert.equal(shape.x, 190);
  assert.equal(shape.y, PDF_PAGE_H * 0.5);
  assert.equal(shape.w, 380);
  assert.equal(shape.h, PDF_PAGE_H * 0.25);
});

test('pdfAnnotationToElements clamps a segment body sticky inside the page', () => {
  const pages = layoutPdfPages(1);
  const elements = pdfAnnotationToElements({
    id: 'b1',
    color: 'pink',
    body: 'Remarque',
    anchor: {
      segments: [{
        page: 1,
        pageView: [0, 0, 612, 792],
        quads: [[306, 79.2, 612, 79.2, 612, 118.8, 306, 118.8]],
      }],
    },
  }, pages);
  assert.equal(elements.length, 2);
  const sticky = elements[1];
  assert.equal(sticky.id, 'b1-note');
  assert.equal(sticky.type, 'sticky');
  assert.equal(sticky.text, 'Remarque');
  assert.equal(sticky.x, PDF_PAGE_W - 190, 'clamped inside the page width');
  closeTo(sticky.y, 0.85 * PDF_PAGE_H);
});

test('pdfAnnotationToElements returns [] for bad annotations', () => {
  const pages = layoutPdfPages(1);
  assert.deepEqual(pdfAnnotationToElements(null, pages), []);
  assert.deepEqual(pdfAnnotationToElements(undefined, pages), []);
  assert.deepEqual(pdfAnnotationToElements({}, pages), []);
  assert.deepEqual(pdfAnnotationToElements({ id: 'x' }, pages), []);
  assert.deepEqual(pdfAnnotationToElements({ id: 'x', anchor: { segments: 'bad' } }, pages), []);
  assert.deepEqual(pdfAnnotationToElements({
    anchor: { segments: [{ page: 1, pageView: [0, 0, 100, 100], quads: [[0, 0, 10, 0, 10, 10, 0, 10]] }] },
  }, pages), [], 'no id, no elements');
  assert.deepEqual(pdfAnnotationToElements({
    id: 'x',
    anchor: { segments: [{ page: 1, pageView: [0, 0, 0, 100], quads: [[0, 0, 10, 0, 10, 10, 0, 10]] }] },
  }, pages), [], 'degenerate pageView');
  assert.deepEqual(pdfAnnotationToElements({
    id: 'x',
    anchor: { page: 1, geometry: { shape: 'rect', pageView: [0, 0, 100, 100], points: [[10, 10]] } },
  }, pages), [], 'a single geometry point is not a rect');
});

test('stripPdfPageImages nulls only pdf-page src and does not mutate', () => {
  const page = { ...layoutPdfPages(1)[0], src: 'data:image/jpeg;base64,xxx' };
  const image = { id: 'img', type: 'image', x: 0, y: 0, w: 10, h: 10, z: 1, src: 'data:image/png;base64,yyy' };
  const text = { id: 't', type: 'text', x: 0, y: 0, w: 10, h: 10, z: 2, text: 'salut' };
  const stripped = stripPdfPageImages([page, image, text]);
  assert.equal(stripped[0].src, null);
  assert.notEqual(stripped[0], page);
  assert.equal(page.src, 'data:image/jpeg;base64,xxx', 'input untouched');
  assert.equal(stripped[1], image, 'non-pdf elements pass through');
  assert.equal(stripped[2], text);
  assert.deepEqual(stripPdfPageImages('nope'), []);
});

test('sanitizeElements keeps valid pdf-pages and drops bad pageIndex', () => {
  const clean = sanitizeElements([
    { ...layoutPdfPages(1)[0] },
    { id: 'pdf-page-1', type: 'pdf-page', pageIndex: 1, x: 0, y: 1115, w: 760, h: 1075, z: 0, src: 'data:image/jpeg;base64,a', locked: 'oui' },
    { id: 'bad-neg', type: 'pdf-page', pageIndex: -1, x: 0, y: 0, w: 760, h: 1075 },
    { id: 'bad-float', type: 'pdf-page', pageIndex: 1.5, x: 0, y: 0, w: 760, h: 1075 },
    { id: 'bad-type', type: 'pdf-page', pageIndex: '0', x: 0, y: 0, w: 760, h: 1075 },
    { id: 'bad-src', type: 'pdf-page', pageIndex: 2, x: 0, y: 2230, w: 760, h: 1075, src: 42 },
  ]);
  assert.deepEqual(clean.map((el) => el.id), ['pdf-page-0', 'pdf-page-1', 'bad-src']);
  assert.equal(clean[0].locked, true);
  assert.equal(clean[0].src, null);
  assert.equal(clean[1].src, 'data:image/jpeg;base64,a', 'string src is kept');
  assert.equal(clean[1].locked, true, 'locked is coerced to boolean');
  assert.equal('src' in clean[2], false, 'non-string src is deleted');
  assert.equal(clean[2].locked, false, 'missing locked coerces to false');
});

test('validateElements accepts pdf-page layouts and rejects bad pageIndex', () => {
  assert.deepEqual(validateElements(layoutPdfPages(2)), { ok: true, errors: [] });
  const bad = [{ id: 'p', type: 'pdf-page', pageIndex: -1, x: 0, y: 0, w: 760, h: 1075, z: 0, src: null, locked: true }];
  const result = validateElements(bad);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes('pageIndex')));
});

test('serializeCanvas never persists pdf-page images', () => {
  const page = { ...layoutPdfPages(1)[0], src: 'data:image/jpeg;base64,xxx' };
  const serialized = serializeCanvas({ title: 'T', elements: [page] });
  assert.equal(serialized.elements[0].src, null);
  assert.equal(page.src, 'data:image/jpeg;base64,xxx', 'source element untouched');
});

test('panToCenterElement centers a page in the viewport', () => {
  const pages = layoutPdfPages(2);
  const pan = panToCenterElement({ viewport: { w: 800, h: 600 }, zoom: 2, element: pages[1] });
  assert.deepEqual(pan, { x: 400 - 380 * 2, y: 300 - (1115 + PDF_PAGE_H / 2) * 2 });
  assert.equal(panToCenterElement({ viewport: { w: 0, h: 600 }, zoom: 1, element: pages[0] }), null);
  assert.equal(panToCenterElement({ viewport: { w: 800, h: 600 }, zoom: 1, element: null }), null);
});

test('currentPageIndexAtCenter follows the viewport center, nearest page in gaps', () => {
  const pages = layoutPdfPages(2);
  const viewport = { w: 800, h: 600 };
  const centered = panToCenterElement({ viewport, zoom: 1, element: pages[1] });
  assert.equal(currentPageIndexAtCenter(pages, centered, 1, viewport), 1);
  // Center in the 40px gap between pages: nearest page wins.
  const gapPan = { x: 0, y: 300 - (PDF_PAGE_H + 30) };
  assert.equal(currentPageIndexAtCenter(pages, gapPan, 1, viewport), 1);
  assert.equal(currentPageIndexAtCenter(pages, centered, 1, { w: 0, h: 0 }), null);
  assert.equal(currentPageIndexAtCenter([], centered, 1, viewport), null);
});

test('v2 factories: table and link defaults, inkStyle option', () => {
  assert.ok(ELEMENT_TYPES.includes('table'));
  assert.ok(ELEMENT_TYPES.includes('link'));
  assert.deepEqual(SHAPE_KINDS, ['rect', 'ellipse', 'arrow']);

  const table = createElement('table', { x: 10, y: 20 }, { z: 9 });
  assert.equal(table.type, 'table');
  assert.equal(table.w, 360);
  assert.equal(table.h, 140);
  assert.deepEqual(table.rows, [['', '', ''], ['', '', '']]);
  table.rows[0][0] = 'mutated';
  const freshTable = createElement('table', { x: 0, y: 0 }, {});
  assert.equal(freshTable.rows[0][0], '', 'default rows are not shared between elements');
  const customTable = createElement('table', { x: 0, y: 0 }, { rows: [['a', 42], 'not-a-row'] });
  assert.deepEqual(customTable.rows, [['a', ''], []]);

  const link = createElement('link', { x: 5, y: 6 }, {});
  assert.equal(link.w, 280);
  assert.equal(link.h, 76);
  assert.equal(link.url, 'https://');
  assert.equal(link.title, '');
  const customLink = createElement('link', { x: 0, y: 0 }, { url: 'https://example.test', title: 'Docs' });
  assert.equal(customLink.url, 'https://example.test');
  assert.equal(customLink.title, 'Docs');

  const pen = createElement('ink', { x: 0, y: 0 }, {
    points: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
    inkStyle: 'highlighter',
  });
  assert.equal(pen.inkStyle, 'highlighter');
  const defaultInk = createElement('ink', { x: 0, y: 0 }, {
    points: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
    inkStyle: 'spray',
  });
  assert.equal('inkStyle' in defaultInk, false, 'invalid inkStyle is omitted by the factory');
});

test('validateElements covers table, link, inkStyle and tags', () => {
  const valid = [
    createElement('table', { x: 0, y: 0 }, { rows: [['a', 'b'], ['c', 'd']] }),
    createElement('link', { x: 0, y: 200 }, { url: 'https://example.test', title: 'Docs' }),
    { ...createElement('ink', { x: 0, y: 0 }, { points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }), inkStyle: 'pen' },
    { ...createElement('text', { x: 0, y: 0 }, { text: '#maths' }), tags: ['maths'] },
  ];
  assert.deepEqual(validateElements(valid), { ok: true, errors: [] });

  const base = { id: 'x', x: 0, y: 0, w: 100, h: 40, z: 1 };
  const invalidCases = [
    { ...base, type: 'table', rows: [] },
    { ...base, type: 'table', rows: Array.from({ length: 21 }, () => ['a']) },
    { ...base, type: 'table', rows: [[]] },
    { ...base, type: 'table', rows: [Array.from({ length: 11 }, () => 'a')] },
    { ...base, type: 'table', rows: [[42]] },
    { ...base, type: 'table', rows: [['x'.repeat(501)]] },
    { ...base, type: 'table' },
    { ...base, type: 'table', rows: 'nope' },
    { ...base, type: 'link', url: 42 },
    { ...base, type: 'link', url: `https://${'x'.repeat(2000)}` },
    { ...base, type: 'link', url: 'https://example.test', title: 42 },
    { ...base, type: 'link', url: 'https://example.test', title: 'x'.repeat(201) },
    { ...base, type: 'ink', points: [{ x: 0, y: 0 }, { x: 1, y: 1 }], inkStyle: 'spray' },
    { ...base, type: 'text', text: '', tags: 'maths' },
    { ...base, type: 'text', text: '', tags: Array.from({ length: 11 }, (_, i) => `t${i}`) },
    { ...base, type: 'text', text: '', tags: [42] },
    { ...base, type: 'text', text: '', tags: ['x'.repeat(33)] },
  ];
  for (const element of invalidCases) {
    const result = validateElements([element]);
    assert.equal(result.ok, false, JSON.stringify(element).slice(0, 120));
    assert.ok(result.errors.length > 0);
  }
  // Scheme safety is deferred to sanitize: any string url validates.
  assert.equal(validateElements([{ ...base, type: 'link', url: 'javascript:alert(1)' }]).ok, true);
});

test('sanitizeElements coerces table/link/inkStyle/tags', () => {
  const clean = sanitizeElements([
    {
      id: 't1', type: 'table', x: 0, y: 0, w: 360, h: 140,
      rows: [
        ['a', 42, null], 'not-a-row', ...Array.from({ length: 25 }, () => ['x', 'y', 'z', 'w', 'v', 'u', 't', 's', 'r', 'q', 'extra']),
      ],
    },
    { id: 't2', type: 'table', x: 0, y: 0, rows: [] },
    { id: 't3', type: 'table', x: 0, y: 0 },
    { id: 'l1', type: 'link', x: 0, y: 0, url: 'https://example.test', title: 'Docs' },
    { id: 'l2', type: 'link', x: 0, y: 0, url: 'javascript:alert(1)', title: 42 },
    { id: 'l3', type: 'link', x: 0, y: 0, url: 'mailto:someone@example.test', title: 'Mail' },
    { id: 'l4', type: 'link', x: 0, y: 0, url: 'HTTP://EXAMPLE.TEST', title: '' },
    { id: 'l5', type: 'link', x: 0, y: 0, url: null, title: null },
    { id: 'i1', type: 'ink', x: 0, y: 0, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }], inkStyle: 'spray' },
    { id: 'i2', type: 'ink', x: 0, y: 0, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }], inkStyle: 'highlighter' },
    { id: 's1', type: 'text', x: 0, y: 0, text: 'hi', tags: ['ok', 42, 'x'.repeat(33), 'fine'] },
    { id: 's2', type: 'text', x: 0, y: 0, text: 'hi', tags: 'maths' },
    {
      id: 's3', type: 'sticky', x: 0, y: 0, text: 'hi',
      tags: Array.from({ length: 15 }, (_, index) => `t${index}`),
    },
    { id: 's4', type: 'text', x: 0, y: 0, text: 'hi', tags: null },
  ]);
  const byId = new Map(clean.map((el) => [el.id, el]));
  assert.deepEqual([...byId.keys()], ['t1', 'l1', 'l2', 'l3', 'l4', 'l5', 'i1', 'i2', 's1', 's2', 's3', 's4']);
  assert.equal(byId.get('t1').rows.length, 20, 'rows clamped to 20');
  assert.deepEqual(byId.get('t1').rows[0], ['a', '', '']);
  assert.equal(byId.get('t1').rows[1].length, 10, 'cells clamped to 10');
  assert.equal(byId.has('t2'), false, 'empty rows drop the table');
  assert.equal(byId.has('t3'), false, 'missing rows drop the table');
  assert.equal(byId.get('l1').url, 'https://example.test');
  assert.equal('url' in byId.get('l2'), false, 'unsafe scheme deletes url, element kept');
  assert.equal('title' in byId.get('l2'), false, 'non-string title deleted');
  assert.equal(byId.get('l3').url, 'mailto:someone@example.test');
  assert.equal(byId.get('l4').url, 'HTTP://EXAMPLE.TEST');
  assert.equal('url' in byId.get('l5'), false, 'null url deleted, placeholder kept');
  assert.equal('title' in byId.get('l5'), false, 'null title deleted');
  assert.equal('inkStyle' in byId.get('i1'), false, 'invalid inkStyle deleted (pen default)');
  assert.equal(byId.get('i2').inkStyle, 'highlighter');
  assert.deepEqual(byId.get('s1').tags, ['ok', 'fine']);
  assert.equal('tags' in byId.get('s2'), false, 'non-array tags deleted');
  assert.equal('tags' in byId.get('s4'), false, 'null tags deleted');
  assert.deepEqual(byId.get('s3').tags, Array.from({ length: 10 }, (_, index) => `t${index}`));
});

test('extractTags finds unicode hashtags, dedupes in order, caps at 10', () => {
  assert.deepEqual(extractTags('Révisions #maths et #Physique-2 #maths #révisions_2026'),
    ['maths', 'Physique-2', 'révisions_2026']);
  assert.deepEqual(extractTags('#2026 #a_b #a-b'), ['2026', 'a_b', 'a-b']);
  assert.deepEqual(extractTags('no tags, just #'), []);
  assert.deepEqual(extractTags(''), []);
  assert.deepEqual(extractTags(null), []);
  assert.deepEqual(extractTags(42), []);
  const many = Array.from({ length: 15 }, (_, index) => `#tag${index}`).join(' ');
  const tags = extractTags(many);
  assert.equal(tags.length, 10);
  assert.equal(tags[0], 'tag0');
  assert.equal(tags[9], 'tag9');
});

test('withTags refreshes tags on text/sticky copies only', () => {
  const textEl = { id: 'a', type: 'text', x: 0, y: 0, text: 'Idées #idée #test', tags: ['stale'] };
  const tagged = withTags(textEl);
  assert.deepEqual(tagged.tags, ['idée', 'test']);
  assert.deepEqual(textEl.tags, ['stale'], 'input untouched');
  assert.notEqual(tagged, textEl);
  const sticky = withTags({ id: 'b', type: 'sticky', x: 0, y: 0, text: '#colle' });
  assert.deepEqual(sticky.tags, ['colle']);
  const shape = { id: 'c', type: 'shape', shapeKind: 'rect', x: 0, y: 0, tags: ['keep'] };
  const shapeCopy = withTags(shape);
  assert.deepEqual(shapeCopy, shape);
  assert.notEqual(shapeCopy, shape);
  assert.deepEqual(withTags({ id: 'd', type: 'text', x: 0, y: 0 }).tags, []);
});

test('alignElements aligns left/top and keeps other references', () => {
  const a = { id: 'a', type: 'text', x: 50, y: 10, w: 100, h: 40 };
  const b = { id: 'b', type: 'text', x: 20, y: 80, w: 100, h: 40 };
  const c = { id: 'c', type: 'text', x: 90, y: 30, w: 100, h: 40 };
  const elements = [a, b, c];
  const left = alignElements(elements, ['a', 'c'], 'left');
  assert.notEqual(left, elements);
  assert.equal(left[0].x, 50);
  assert.equal(left[2].x, 50);
  assert.notEqual(left[0], a);
  assert.equal(left[1], b, 'non-targeted keeps its reference');
  // Input untouched.
  assert.equal(a.x, 50);
  assert.equal(c.x, 90);
  const top = alignElements(elements, new Set(['a', 'b']), 'top');
  assert.equal(top[0].y, 10);
  assert.equal(top[1].y, 10);
  assert.equal(top[2], c);
  assert.deepEqual(alignElements(elements, ['missing'], 'left'), elements);
  assert.deepEqual(alignElements(null, ['a'], 'left'), []);
});

test('distributeElements spaces centers evenly along x and y', () => {
  const mk = (id, x, y) => ({ id, type: 'text', x, y, w: 100, h: 40 });
  const a = mk('a', 0, 0);
  const b = mk('b', 200, 0);
  const c = mk('c', 600, 0);
  const other = mk('other', 999, 999);
  const elements = [c, a, other, b];
  const spaced = distributeElements(elements, ['a', 'b', 'c'], 'x');
  // Centers 50, 250, 650 -> evenly spaced 50, 350, 650.
  const byId = new Map(spaced.map((el) => [el.id, el]));
  assert.equal(byId.get('a').x, 0);
  assert.equal(byId.get('b').x, 300);
  assert.equal(byId.get('c').x, 600);
  assert.equal(spaced[2], other, 'non-targeted keeps its reference, order preserved');
  assert.equal(b.x, 200, 'input untouched');

  const vertical = distributeElements(
    [mk('a', 0, 0), mk('b', 0, 100), mk('c', 0, 500)],
    ['a', 'b', 'c'],
    'y',
  );
  assert.deepEqual(vertical.map((el) => el.y), [0, 250, 500]);

  const noop = distributeElements(elements, ['a', 'b'], 'x');
  assert.notEqual(noop, elements, 'no-op still returns a copy');
  assert.deepEqual(noop, elements);
  assert.equal(noop[0], c);
  assert.deepEqual(distributeElements(null, [], 'x'), []);
});

test('duplicateElements deep-copies with offset, fresh ids and z above max', () => {
  const a = { id: 'a', type: 'text', x: 10, y: 20, w: 100, h: 40, z: 3, text: 'one' };
  const b = { id: 'b', type: 'table', x: 0, y: 0, w: 360, h: 140, z: 7, rows: [['x']] };
  const c = { id: 'c', type: 'text', x: 5, y: 5, w: 10, h: 10, z: 1, text: 'three' };
  let counter = 0;
  const { elements, newIds } = duplicateElements([a, b, c], ['c', 'a'], () => `copy-${++counter}`);
  assert.deepEqual(newIds, ['copy-1', 'copy-2'], 'copies follow array order, not ids order');
  assert.equal(elements.length, 5);
  assert.equal(elements[0], a);
  assert.equal(elements[3].id, 'copy-1');
  assert.deepEqual({ x: elements[3].x, y: elements[3].y }, { x: 40, y: 50 });
  assert.equal(elements[4].id, 'copy-2');
  assert.ok(elements[3].z > 7 && elements[4].z > elements[3].z, 'z stacks above the max');
  elements[4].rows = [['mutated']];
  // Deep clone: mutating a table copy never leaks into the source.
  const tableDup = duplicateElements([a, b], ['b'], () => 'copy-t');
  tableDup.elements[2].rows[0][0] = 'mutated';
  assert.equal(b.rows[0][0], 'x');
  assert.deepEqual(duplicateElements([a], [], () => 'unused').newIds, []);
  assert.deepEqual(duplicateElements(null, ['a'], () => 'x'), { elements: [], newIds: [] });
});

test('applyTemplate builds blank, lined, cornell and meeting layouts', () => {
  assert.deepEqual(applyTemplate('blank'), []);
  assert.deepEqual(applyTemplate('unknown'), []);
  assert.deepEqual(applyTemplate(), []);

  const lined = applyTemplate('lined');
  assert.equal(lined.length, 7);
  assert.equal(lined[0].type, 'text');
  assert.equal(lined[0].text, 'Titre');
  assert.deepEqual({ x: lined[0].x, y: lined[0].y }, { x: 80, y: 80 });
  const lines = lined.slice(1);
  assert.ok(lines.every((el) => el.type === 'shape' && el.shapeKind === 'rect' && el.w === 600 && el.h === 2));
  for (let index = 1; index < lines.length; index += 1) {
    assert.equal(lines[index].y - lines[index - 1].y, 64, 'lines spaced 64 apart');
  }
  assert.deepEqual(validateElements(lined), { ok: true, errors: [] });

  const cornell = applyTemplate('cornell');
  assert.deepEqual(cornell.map((el) => el.type), ['text', 'shape', 'sticky', 'text']);
  assert.equal(cornell[0].text, 'Titre');
  assert.deepEqual({ x: cornell[1].x, w: cornell[1].w, h: cornell[1].h }, { x: 280, w: 2, h: 600 });
  assert.equal(cornell[1].shapeKind, 'rect');
  assert.deepEqual({ x: cornell[2].x, w: cornell[2].w }, { x: 80, w: 170 });
  assert.deepEqual({ x: cornell[3].x, w: cornell[3].w }, { x: 300, w: 420 });

  let counter = 0;
  const meeting = applyTemplate('meeting', { idFactory: () => `tpl-${++counter}` });
  assert.deepEqual(meeting.map((el) => el.id), ['tpl-1', 'tpl-2', 'tpl-3', 'tpl-4']);
  assert.deepEqual(meeting.map((el) => el.z), [1, 2, 3, 4]);
  assert.equal(meeting[0].text, 'Titre');
  assert.equal(meeting[1].type, 'text', 'date placeholder');
  assert.equal(meeting[2].type, 'text');
  assert.equal(meeting[2].text.split('\n').filter((line) => line.startsWith('- [ ] ')).length, 3);
  assert.equal(meeting[3].type, 'text', 'notes');
  assert.deepEqual(validateElements(meeting), { ok: true, errors: [] });
});

test('findInCanvas searches text, caption, title and table cells', () => {
  const elements = [
    { id: 't1', type: 'text', x: 0, y: 0, text: 'Révisions de Physique' },
    { id: 's1', type: 'sticky', x: 0, y: 0, text: 'rien à voir' },
    { id: 'i1', type: 'image', x: 0, y: 0, src: 'x', caption: 'Schéma de chimie' },
    { id: 'l1', type: 'link', x: 0, y: 0, url: 'https://example.test', title: 'Cours de PHYSIQUE' },
    { id: 'tb1', type: 'table', x: 0, y: 0, rows: [['Nom', 'Note'], ['physique', '12']] },
    { id: 'tb2', type: 'table', x: 0, y: 0, rows: [['', ''], ['maths', '9']] },
  ];
  assert.deepEqual(findInCanvas(elements, 'physique'), ['t1', 'l1', 'tb1']);
  assert.deepEqual(findInCanvas(elements, 'SCHÉMA'), ['i1']);
  assert.deepEqual(findInCanvas(elements, '12'), ['tb1']);
  assert.deepEqual(findInCanvas(elements, 'absent'), []);
  assert.deepEqual(findInCanvas(elements, ''), []);
  assert.deepEqual(findInCanvas(elements, '   '), []);
  assert.deepEqual(findInCanvas(elements, null), []);
  assert.deepEqual(findInCanvas(null, 'physique'), []);
});
