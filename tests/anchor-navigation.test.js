import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANCHOR_WAIT_TIMEOUT_MS,
  anchorScrollOffset,
  anchorViewportPoint,
  createPageRenderTracker,
  waitForPageRender,
} from '../src/reader/anchorNavigation.js';

function viewport(scale) {
  return {
    width: 612 * scale,
    height: 792 * scale,
    convertToViewportPoint(x, y) {
      return [x * scale, y * scale];
    },
  };
}

const quad = [100, 200, 200, 200, 200, 220, 100, 220];

function frameRect() {
  return { left: 20, top: 60, width: 900, height: 700 };
}

test('the same stored quad is brought back to the same viewport place after zoom', () => {
  const targets = [1.15, 2.2].map((scale) => {
    const view = viewport(scale);
    const point = anchorViewportPoint({ quads: [quad], viewport: view });
    assert.ok(point);
    const pageRect = { left: frameRect().left, top: frameRect().top - 180 * scale, width: view.width, height: view.height };
    const offset = anchorScrollOffset({
      point,
      pageRect,
      frameRect: frameRect(),
      scrollTop: 0,
      scrollLeft: 0,
      viewHeight: frameRect().height,
      viewWidth: frameRect().width,
    });
    assert.ok(offset && Number.isFinite(offset.top) && Number.isFinite(offset.left));
    return {
      quadY: pageRect.top - frameRect().top + point.y - offset.top,
      quadX: pageRect.left - frameRect().left + point.x - offset.left,
    };
  });
  const margin = Math.min(70, frameRect().height / 6);
  assert.deepEqual(targets.map((target) => Math.round(target.quadY)), targets.map(() => Math.round(margin)));
  assert.ok(targets.every((target) => target.quadX >= 0 && target.quadX <= frameRect().width - 24));
});

test('geometry points and quads both resolve to a finite viewport point', () => {
  const view = viewport(1.5);
  const point = anchorViewportPoint({
    quads: [quad],
    geometry: { points: [[40, 30], [90, 60]] },
    viewport: view,
  });
  assert.deepEqual(point, { x: 60, y: 45 });
  assert.equal(anchorViewportPoint({ quads: [], viewport: view }), null);
  assert.equal(anchorViewportPoint({ quads: [[1, 2]], viewport: view }), null);
});

test('horizontal scroll only happens when the target quad is outside the viewport', () => {
  const point = { x: 300, y: 200 };
  const offset = anchorScrollOffset({
    point,
    pageRect: { left: 20, top: 60, width: 700, height: 900 },
    frameRect: frameRect(),
    scrollTop: 500,
    scrollLeft: 80,
    viewHeight: frameRect().height,
    viewWidth: frameRect().width,
  });
  assert.equal(offset.left, 80);
  assert.equal(offset.top, 500 + 200 - Math.min(70, frameRect().height / 6));

  const outside = anchorScrollOffset({
    point: { x: 950, y: 200 },
    pageRect: { left: 20, top: 60, width: 1100, height: 900 },
    frameRect: frameRect(),
    scrollTop: 500,
    scrollLeft: 80,
    viewHeight: frameRect().height,
    viewWidth: frameRect().width,
    margin: 0,
  });
  assert.equal(outside.top, 700);
  assert.equal(outside.left, 80 + 950 - 24);
});

test('a page render wait resolves with the completed render and can be aborted', async () => {
  const tracker = createPageRenderTracker();
  const controller = new AbortController();
  const waiting = waitForPageRender(tracker, 4, { signal: controller.signal });
  let settled = false;
  void waiting.then(() => { settled = true; }, () => { settled = true; });

  const seq = tracker.begin(4);
  tracker.complete(4, seq, 1.15);
  assert.deepEqual(await waiting, { seq, zoom: 1.15 });
  assert.equal(settled, true);

  const cancelled = new AbortController();
  const pending = waitForPageRender(tracker, 9, { signal: cancelled.signal });
  cancelled.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError');
});

test('a page render wait times out and survives an unrelated page update', async () => {
  const tracker = createPageRenderTracker();
  const seq = tracker.begin(2);
  tracker.complete(2, seq, 1);
  tracker.clear(2);
  const deadline = waitForPageRender(tracker, 2, { timeoutMs: 5 });
  const other = tracker.begin(3);
  tracker.complete(3, other, 1);
  await assert.rejects(deadline, (error) => error.name === 'TimeoutError');
  assert.equal(ANCHOR_WAIT_TIMEOUT_MS > 5, true);
});

// Regression: an anchor navigation starts at zoom 1.15, a zoom change cancels
// that render, and zoom 2 becomes the final render. The old zoom-equality wait
// kept waiting for 1.15 and timed out; the sequence-based wait must ignore the
// cancelled render and resolve with the replacement's zoom instead.
test('a cancelled zoom render is ignored and the replacement render resolves the wait', async () => {
  const tracker = createPageRenderTracker();
  const controller = new AbortController();
  const waiting = waitForPageRender(tracker, 7, { signal: controller.signal, timeoutMs: 100 });

  const cancelled = tracker.begin(7);
  tracker.clear(7); // renderTask.cancel() from the zoom change invalidates it
  tracker.complete(7, cancelled, 1.15); // a late completion must not count

  let settled = false;
  void waiting.then(() => { settled = true; }, () => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false, 'a cancelled render must not resolve the navigation');

  const replacement = tracker.begin(7);
  tracker.complete(7, replacement, 2);
  assert.deepEqual(await waiting, { seq: replacement, zoom: 2 });
});
