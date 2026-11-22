import { normalizedQuadsForViewport } from './selectionAnchor.js';

export const ANCHOR_WAIT_TIMEOUT_MS = 8000;

/**
 * Tracks the render currently owning each virtualized PDF page. Every render
 * gets a monotonically increasing sequence; only the render whose sequence is
 * still pending may publish a completed record. A cancelled or superseded
 * render therefore never resolves an anchor wait, and a navigation projects
 * against the zoom of the render that actually finished for it - not a zoom
 * captured before a later zoom change.
 */
export function createPageRenderTracker() {
  const pending = new Map(); // page -> sequence of the render in flight
  const completed = new Map(); // page -> { seq, zoom } of the last valid render
  let sequence = 0;
  const listeners = new Set();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  return {
    begin(page) {
      const seq = ++sequence;
      pending.set(page, seq);
      completed.delete(page);
      notify();
      return seq;
    },
    complete(page, seq, zoom) {
      if (pending.get(page) !== seq) return;
      pending.delete(page);
      completed.set(page, { seq, zoom });
      notify();
    },
    clear(page) {
      const removed = pending.delete(page) || completed.delete(page);
      if (removed) notify();
    },
    renderedFor(page) {
      return completed.get(page);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function namedError(name, message) {
  const error = new Error(message);
  error.name = name;
  return error;
}

/**
 * Resolves with the completed render record ({ seq, zoom }) once the requested
 * page has a valid render. It resolves immediately when one already exists;
 * otherwise it waits for the first render to finish. A render cancelled by a
 * zoom change never publishes a record, so it cannot resolve the wait early or
 * falsely. Rejects with AbortError on cancellation, TimeoutError on deadline.
 */
export function waitForPageRender(tracker, page, { signal, timeoutMs = ANCHOR_WAIT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const initial = tracker.renderedFor(page);
    if (initial) {
      resolve(initial);
      return;
    }
    let timer;
    let unsubscribe = () => {};
    const settle = (callback, value) => {
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener?.('abort', onAbort);
      callback(value);
    };
    const onAbort = () => settle(reject, namedError('AbortError', 'Anchor navigation cancelled.'));
    const onChange = () => {
      const rendered = tracker.renderedFor(page);
      if (rendered) settle(resolve, rendered);
    };
    timer = setTimeout(
      () => settle(reject, namedError('TimeoutError', 'Anchor target page was not rendered.')),
      timeoutMs,
    );
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    unsubscribe = tracker.subscribe(onChange);
  });
}

/**
 * Projects stored PDF-space quads or geometry into the active viewport. The
 * same anchor therefore points at the same passage whatever the zoom.
 */
export function anchorViewportPoint({ quads, geometry, viewport }) {
  if (!viewport || !(viewport.width > 0) || !(viewport.height > 0)) return null;
  const points = geometry?.points?.map(([x, y]) => viewport.convertToViewportPoint(x, y));
  const region = normalizedQuadsForViewport(quads, viewport)[0];
  const y = points?.length ? Math.min(...points.map((point) => point[1])) : region?.y * viewport.height;
  const x = points?.length ? Math.min(...points.map((point) => point[0])) : region?.x * viewport.width;
  if (!Number.isFinite(y) || !Number.isFinite(x)) return null;
  return { x, y };
}

/** Converts a point in the page into a scroll offset inside the reader pane. */
export function anchorScrollOffset({
  point,
  pageRect,
  frameRect,
  scrollTop,
  scrollLeft,
  viewHeight,
  viewWidth,
  margin = 70,
}) {
  if (!point || !pageRect || !frameRect) return null;
  const top = pageRect.top - frameRect.top + scrollTop + point.y - Math.min(margin, viewHeight / 6);
  const visibleX = pageRect.left - frameRect.left + point.x;
  const left = visibleX < 0 || visibleX > viewWidth - 24 ? scrollLeft + visibleX - 24 : scrollLeft;
  if (!Number.isFinite(top) || !Number.isFinite(left)) return null;
  return { top, left };
}
