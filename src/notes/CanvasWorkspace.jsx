import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FiArrowRight,
  FiChevronDown,
  FiChevronUp,
  FiCircle,
  FiImage,
  FiMaximize,
  FiMousePointer,
  FiMove,
  FiPenTool,
  FiSquare,
  FiTrash2,
  FiType,
  FiZoomIn,
  FiZoomOut,
} from 'react-icons/fi';
import {
  clampZoom,
  createElement,
  currentPageIndexAtCenter,
  nextZ,
  pageAtPoint,
  pageRelForPoint,
  pageRelRect,
  panToCenterElement,
  screenToCanvas,
  sortByZ,
  stripPdfPageImages,
} from './canvasModel.js';

/**
 * Infinite-canvas workspace.
 *
 * Interaction model:
 * - World div is transformed with translate(pan) scale(zoom); the dot
 *   grid is a viewport background whose size/position derive from
 *   zoom/pan (no backdrop-filter on the world, study §3.2).
 * - Pan: hand tool, space held, or middle mouse button on the empty
 *   world. Plain wheel pans (scrolls through PDF pages); Ctrl/Cmd+wheel
 *   or pinch zooms to the cursor (non-passive listener).
 * - Pinch: a basic two-pointer gesture (distance ratio zooms around
 *   the start midpoint's canvas point; midpoint drift pans). It is
 *   intentionally minimal — no rotation anywhere in this MVP.
 * - Elements drag by their body, resize by the bottom-right handle
 *   (min 40), delete with Delete/Backspace or the eraser tool,
 *   double-click edits text/sticky.
 *
 * Props: canvas {id,title,documentPath,elements}, onChange(elements)
 * (parent applies state immediately and debounces persistence),
 * onNotice?(message), readOnly?, loadPdfPageImage?(pageIndex) ->
 * Promise<dataURL>. pdf-page elements merged into canvas.elements by
 * the parent render here as locked backdrops (pointer-events: none,
 * loaded lazily near the viewport); every onChange emission strips
 * their images via stripPdfPageImages so dataURLs are never persisted.
 * All rendering is plain React text — no innerHTML.
 */

const WORLD_SIZE = 8000;
const MAX_IMAGE_BYTES = 256 * 1024;
const SHAPE_KINDS_ORDER = ['rect', 'ellipse', 'arrow'];
const SHAPE_LABELS = { rect: 'rectangle', ellipse: 'ellipse', arrow: 'flèche' };
const COLOR_CHOICES = [
  ['#ffd60a', 'Jaune'],
  ['#34c759', 'Vert'],
  ['#0a84ff', 'Bleu'],
  ['#ff375f', 'Rose'],
  ['#bf5af2', 'Violet'],
  ['#8e8e93', 'Gris'],
];

function withAlpha(hex, alpha) {
  if (typeof hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(hex)) return hex;
  const value = Math.round(alpha * 255).toString(16).padStart(2, '0');
  return `${hex}${value}`;
}

function positiveMod(value, size) {
  return ((value % size) + size) % size;
}

/**
 * Locked PDF page backdrop. The page image loads only when the page
 * nears the viewport (600px margin around the viewport element);
 * until then a white placeholder shows the French page label. The
 * whole backdrop ignores pointer events, so drawing/selecting works
 * straight over the page. Rendered before the ink layer in the world
 * so strokes paint above the paper.
 */
function PdfPageImage({ element, style, loadPdfPageImage, viewportRef }) {
  const hostRef = useRef(null);
  const loadedForRef = useRef(null);
  const pageIndex = Number.isInteger(element.pageIndex) && element.pageIndex >= 0
    ? element.pageIndex
    : 0;
  const [nearViewport, setNearViewport] = useState(false);
  const [src, setSrc] = useState(
    typeof element.src === 'string' && element.src ? element.src : null,
  );

  useEffect(() => {
    if (typeof element.src === 'string' && element.src) setSrc(element.src);
  }, [element.src]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof IntersectionObserver === 'undefined') {
      setNearViewport(true);
      return undefined;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        setNearViewport(true);
        observer.disconnect();
      }
    }, { root: viewportRef?.current ?? null, rootMargin: '600px', threshold: 0 });
    observer.observe(host);
    return () => observer.disconnect();
  }, [pageIndex, viewportRef]);

  useEffect(() => {
    if (!nearViewport) return undefined;
    const loader = loadPdfPageImage;
    if (typeof loader !== 'function') return undefined;
    if (loadedForRef.current?.pageIndex === pageIndex && loadedForRef.current?.loader === loader) {
      return undefined;
    }
    loadedForRef.current = { pageIndex, loader };
    let active = true;
    Promise.resolve()
      .then(() => loader(pageIndex))
      .then((url) => {
        if (active && typeof url === 'string' && url) setSrc(url);
      })
      .catch(() => {
        // Keep the placeholder; clearing the marker allows a retry
        // the next time the loader identity or visibility changes.
        if (active) loadedForRef.current = null;
      });
    return () => {
      active = false;
    };
  }, [loadPdfPageImage, nearViewport, pageIndex]);

  return (
    <div
      ref={hostRef}
      className="pdf-page-element"
      style={{ ...style, pointerEvents: 'none' }}
      aria-label={`Page ${pageIndex + 1}`}
    >
      {src ? (
        <img src={src} alt="" draggable={false} />
      ) : (
        <div className="pdf-page-label">{`Page ${pageIndex + 1}`}</div>
      )}
    </div>
  );
}

export default function CanvasWorkspace({
  canvas, onChange, onNotice, readOnly = false, loadPdfPageImage, initialPdfPageIndex = 0,
}) {
  const viewportRef = useRef(null);
  const fileInputRef = useRef(null);
  const dragRef = useRef(null);
  const pointersRef = useRef(new Map());
  const pinchRef = useRef(null);
  const panRef = useRef({ x: 32, y: 32 });
  const zoomRef = useRef(1);
  const elementsRef = useRef(Array.isArray(canvas?.elements) ? canvas.elements : []);

  const [tool, setTool] = useState('select');
  const [shapeKind, setShapeKind] = useState('rect');
  const [color, setColor] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const [pan, setPan] = useState({ x: 32, y: 32 });
  const [zoom, setZoom] = useState(1);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [panning, setPanning] = useState(false);
  const [draftPoints, setDraftPoints] = useState(null);
  const [viewportSize, setViewportSize] = useState({ w: 0, h: 0 });

  const canvasId = canvas?.id ?? null;
  const elements = useMemo(
    () => (Array.isArray(canvas?.elements) ? canvas.elements : []),
    [canvas],
  );
  // Backdrop pages ride inside the merged elements array (the parent
  // owns the layout); creation handlers tag new elements with the
  // page they were created on.
  const pdfPages = useMemo(
    () => elements.filter((element) => element?.type === 'pdf-page'),
    [elements],
  );

  useEffect(() => {
    elementsRef.current = elements;
  }, [elements]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === 'undefined') return undefined;
    const update = () => setViewportSize({ w: viewport.clientWidth, h: viewport.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  const currentPdfPageIndex = useMemo(
    () => currentPageIndexAtCenter(pdfPages, pan, zoom, viewportSize),
    [pdfPages, pan, zoom, viewportSize],
  );

  // Central emit point: every mutation funnels through here, so
  // pdf-page images are stripped before the parent can persist them.
  const updateElements = useCallback((next) => {
    const stripped = stripPdfPageImages(next);
    elementsRef.current = stripped;
    onChange?.(stripped);
  }, [onChange]);

  const updateElement = useCallback((id, patch) => {
    updateElements(elementsRef.current.map((item) => (
      item.id === id ? { ...item, ...patch } : item
    )));
  }, [updateElements]);

  const deleteElement = useCallback((id) => {
    // Backdrop pages are locked: they can never be deleted from here.
    if (elementsRef.current.some((item) => item?.id === id && item.type === 'pdf-page')) return;
    updateElements(elementsRef.current.filter((item) => item.id !== id));
    setSelectedId((current) => (current === id ? null : current));
    setEditingId((current) => (current === id ? null : current));
  }, [updateElements]);

  /**
   * Tag a freshly created element with its containing PDF page:
   * {pdfPageIndex, rel} where rel is the normalized point, or the
   * normalized rect when a final bbox (shape/ink) is supplied.
   * Elements created off-page keep no page metadata.
   */
  function withCreationPageMeta(element, rectCanvas = null) {
    const anchorPoint = rectCanvas
      ? { x: rectCanvas.x, y: rectCanvas.y }
      : { x: element.x, y: element.y };
    const page = pageAtPoint(pdfPages, anchorPoint);
    if (!page || !Number.isInteger(page.pageIndex) || page.pageIndex < 0) return element;
    return {
      ...element,
      pdfPageIndex: page.pageIndex,
      rel: rectCanvas ? pageRelRect(page, rectCanvas) : pageRelForPoint(page, anchorPoint),
    };
  }

  // A new canvas starts from a fresh view with nothing selected.
  useEffect(() => {
    panRef.current = { x: 32, y: 32 };
    zoomRef.current = 1;
    dragRef.current = null;
    pinchRef.current = null;
    pointersRef.current.clear();
    setPan({ x: 32, y: 32 });
    setZoom(1);
    setSelectedId(null);
    setEditingId(null);
    setDraftPoints(null);
    setPanning(false);
  }, [canvasId]);

  const applyView = useCallback((nextPan, nextZoom) => {
    panRef.current = nextPan;
    zoomRef.current = nextZoom;
    setPan(nextPan);
    setZoom(nextZoom);
  }, []);

  /** Zoom keeping the canvas point under `screenPoint` fixed on screen. */
  const zoomAtPoint = useCallback((screenPoint, nextZoom, basePan, baseZoom) => {
    const fromPan = basePan ?? panRef.current;
    const fromZoom = baseZoom ?? zoomRef.current;
    const clamped = clampZoom(nextZoom);
    const canvasPoint = screenToCanvas(screenPoint, { pan: fromPan, zoom: fromZoom });
    applyView({
      x: screenPoint.x - canvasPoint.x * clamped,
      y: screenPoint.y - canvasPoint.y * clamped,
    }, clamped);
  }, [applyView]);

  const goToPdfPage = useCallback((index) => {
    if (!pdfPages.length) return;
    const clamped = Math.min(pdfPages.length - 1, Math.max(0, Math.round(index)));
    const page = pdfPages.find((el) => el.pageIndex === clamped) || pdfPages[clamped];
    const viewport = viewportRef.current;
    if (!page || !viewport) return;
    const nextPan = panToCenterElement({
      viewport: { w: viewport.clientWidth, h: viewport.clientHeight },
      zoom: zoomRef.current,
      element: page,
    });
    if (nextPan) applyView(nextPan, zoomRef.current);
  }, [applyView, pdfPages]);

  // Deep-link ?page=N: center that page once the layout exists (once per
  // canvas+page target; later pan/zoom stays user-controlled).
  const initialPageAppliedRef = useRef(null);
  useEffect(() => {
    const target = Math.round(initialPdfPageIndex) - 1;
    if (!(target > 0) || !pdfPages.length) return;
    const key = `${canvasId}:${target}`;
    if (initialPageAppliedRef.current === key) return;
    initialPageAppliedRef.current = key;
    goToPdfPage(target);
  }, [canvasId, goToPdfPage, initialPdfPageIndex, pdfPages.length]);

  // Plain wheel pans the world (this is how PDF pages scroll by);
  // Ctrl/Cmd+wheel (incl. trackpad pinch) zooms to the cursor.
  // Non-passive so the page itself never scrolls instead.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return undefined;
    const onWheel = (event) => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey) {
        const screenPoint = { x: event.clientX - rect.left, y: event.clientY - rect.top };
        const factor = Math.exp(-event.deltaY * 0.0015);
        zoomAtPoint(screenPoint, zoomRef.current * factor);
        return;
      }
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      applyView({
        x: panRef.current.x - event.deltaX * unit,
        y: panRef.current.y - event.deltaY * unit,
      }, zoomRef.current);
    };
    viewport.addEventListener('wheel', onWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', onWheel);
  }, [applyView, zoomAtPoint]);

  useEffect(() => {
    const isTypingTarget = (target) => target instanceof HTMLElement && (
      target.matches('input, textarea, select') || target.isContentEditable
    );
    const onKeyDown = (event) => {
      if (event.code === 'Space' && !isTypingTarget(event.target)) {
        event.preventDefault();
        setSpaceHeld(true);
        return;
      }
      if (isTypingTarget(event.target) || editingId) return;
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedId && !readOnly && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        deleteElement(selectedId);
        return;
      }
      if (event.key === 'PageDown' || event.key === 'PageUp') {
        const pages = elementsRef.current.filter((el) => el?.type === 'pdf-page');
        if (pages.length) {
          event.preventDefault();
          const vp = viewportRef.current;
          const current = vp
            ? currentPageIndexAtCenter(pages, panRef.current, zoomRef.current, { w: vp.clientWidth, h: vp.clientHeight })
            : null;
          goToPdfPage((current ?? -1) + (event.key === 'PageDown' ? 1 : -1));
        }
        return;
      }
      if (event.key === 'Escape') {
        setSelectedId(null);
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'v') setTool('select');
      else if (key === 'h') setTool('hand');
      else if (key === 't' && !readOnly) setTool('text');
      else if (key === 'd' && !readOnly) setTool('ink');
    };
    const onKeyUp = (event) => {
      if (event.code === 'Space') setSpaceHeld(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [deleteElement, editingId, goToPdfPage, readOnly, selectedId]);

  function viewportPoint(event) {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function canvasCenterPoint() {
    const rect = viewportRef.current?.getBoundingClientRect();
    const screenPoint = rect
      ? { x: rect.width / 2, y: rect.height / 2 }
      : { x: 0, y: 0 };
    return screenToCanvas(screenPoint, { pan: panRef.current, zoom: zoomRef.current });
  }

  function capturePointer(event, target = event.currentTarget) {
    try {
      target?.setPointerCapture?.(event.pointerId);
    } catch {
      // Pointer already released; drag tracking simply ends sooner.
    }
  }

  function beginPinch() {
    const points = [...pointersRef.current.values()];
    const center = {
      x: (points[0].x + points[1].x) / 2,
      y: (points[0].y + points[1].y) / 2,
    };
    pinchRef.current = {
      startDistance: Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y) || 1,
      startZoom: zoomRef.current,
      startPan: { ...panRef.current },
      centerCanvas: screenToCanvas(center, { pan: panRef.current, zoom: zoomRef.current }),
    };
    dragRef.current = null;
    setDraftPoints(null);
    setPanning(false);
  }

  function updatePinch() {
    const pinch = pinchRef.current;
    const points = [...pointersRef.current.values()];
    if (!pinch || points.length < 2) return;
    const center = {
      x: (points[0].x + points[1].x) / 2,
      y: (points[0].y + points[1].y) / 2,
    };
    const distance = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y) || 1;
    const nextZoom = clampZoom(pinch.startZoom * (distance / pinch.startDistance));
    applyView({
      x: center.x - pinch.centerCanvas.x * nextZoom,
      y: center.y - pinch.centerCanvas.y * nextZoom,
    }, nextZoom);
  }

  function onViewportPointerDown(event) {
    const screenPoint = viewportPoint(event);
    pointersRef.current.set(event.pointerId, screenPoint);
    if (pointersRef.current.size >= 2) {
      event.preventDefault();
      capturePointer(event);
      beginPinch();
      return;
    }

    const wantsPan = event.button === 1 || tool === 'hand' || spaceHeld;
    if (wantsPan) {
      dragRef.current = {
        kind: 'pan',
        pointerId: event.pointerId,
        startScreen: screenPoint,
        startPan: { ...panRef.current },
      };
      setPanning(true);
      capturePointer(event);
      return;
    }
    if (readOnly) return;

    const canvasPoint = screenToCanvas(screenPoint, { pan: panRef.current, zoom: zoomRef.current });

    if (tool === 'ink') {
      const points = [{ x: canvasPoint.x, y: canvasPoint.y }];
      dragRef.current = { kind: 'ink', pointerId: event.pointerId, points };
      setDraftPoints(points);
      capturePointer(event);
      return;
    }

    if (tool === 'text' || tool === 'sticky' || tool === 'shape') {
      const created = createElement(tool, canvasPoint, {
        z: nextZ(elementsRef.current),
        ...(color ? { color } : {}),
        ...(tool === 'shape' ? { shapeKind } : {}),
      });
      const element = tool === 'shape'
        ? withCreationPageMeta(created, { x: created.x, y: created.y, w: created.w, h: created.h })
        : withCreationPageMeta(created);
      updateElements([...elementsRef.current, element]);
      setSelectedId(element.id);
      setTool('select');
      if (tool === 'text' || tool === 'sticky') setEditingId(element.id);
      return;
    }

    // Select tool on empty world: plain click deselects.
    setSelectedId(null);
  }

  function onElementPointerDown(event, element) {
    if (readOnly) return;
    // Hand tool / space pan even when the gesture starts on an element:
    // let the viewport handler own it (it also registers the pointer
    // for pinch tracking).
    if (tool === 'hand' || spaceHeld) return;
    pointersRef.current.set(event.pointerId, viewportPoint(event));
    event.stopPropagation();
    if (pointersRef.current.size >= 2) {
      event.preventDefault();
      capturePointer(event);
      beginPinch();
      return;
    }
    setSelectedId(element.id);
    if (tool === 'eraser') {
      deleteElement(element.id);
      return;
    }
    // Creation/drawing tools only place new content on the empty world.
    if (tool !== 'select') return;
    if (editingId === element.id) return;
    dragRef.current = {
      kind: 'move',
      pointerId: event.pointerId,
      id: element.id,
      startScreen: viewportPoint(event),
      origX: element.x,
      origY: element.y,
    };
    capturePointer(event);
  }

  function onResizePointerDown(event, element) {
    if (readOnly) return;
    pointersRef.current.set(event.pointerId, viewportPoint(event));
    event.stopPropagation();
    event.preventDefault();
    if (pointersRef.current.size >= 2) {
      capturePointer(event);
      beginPinch();
      return;
    }
    setSelectedId(element.id);
    dragRef.current = {
      kind: 'resize',
      pointerId: event.pointerId,
      id: element.id,
      startScreen: viewportPoint(event),
      origW: element.w,
      origH: element.h,
    };
    capturePointer(event);
  }

  function onViewportPointerMove(event) {
    const screenPoint = viewportPoint(event);
    if (pointersRef.current.has(event.pointerId)) {
      pointersRef.current.set(event.pointerId, screenPoint);
    }
    if (pinchRef.current && pointersRef.current.size >= 2) {
      updatePinch();
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;

    if (drag.kind === 'pan') {
      applyView({
        x: drag.startPan.x + (screenPoint.x - drag.startScreen.x),
        y: drag.startPan.y + (screenPoint.y - drag.startScreen.y),
      }, zoomRef.current);
      return;
    }
    if (drag.kind === 'move') {
      const zoomNow = zoomRef.current;
      updateElement(drag.id, {
        x: drag.origX + (screenPoint.x - drag.startScreen.x) / zoomNow,
        y: drag.origY + (screenPoint.y - drag.startScreen.y) / zoomNow,
      });
      return;
    }
    if (drag.kind === 'resize') {
      const zoomNow = zoomRef.current;
      updateElement(drag.id, {
        w: Math.max(40, drag.origW + (screenPoint.x - drag.startScreen.x) / zoomNow),
        h: Math.max(40, drag.origH + (screenPoint.y - drag.startScreen.y) / zoomNow),
      });
      return;
    }
    if (drag.kind === 'ink') {
      const point = screenToCanvas(screenPoint, { pan: panRef.current, zoom: zoomRef.current });
      const last = drag.points.at(-1);
      if (!last || Math.hypot(point.x - last.x, point.y - last.y) > 2) {
        drag.points = [...drag.points, { x: point.x, y: point.y }];
        setDraftPoints(drag.points);
      }
    }
  }

  function endPointer(event) {
    pointersRef.current.delete(event.pointerId);
    if (pinchRef.current) {
      if (pointersRef.current.size < 2) pinchRef.current = null;
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (drag.kind === 'pan') setPanning(false);
    if (drag.kind === 'ink') {
      setDraftPoints(null);
      if (drag.points.length >= 2 && !readOnly) {
        const created = createElement('ink', drag.points[0], {
          points: drag.points,
          z: nextZ(elementsRef.current),
          ...(color ? { color } : {}),
        });
        const element = withCreationPageMeta(created, {
          x: created.x, y: created.y, w: created.w, h: created.h,
        });
        updateElements([...elementsRef.current, element]);
        setSelectedId(element.id);
      }
    }
  }

  function onElementDoubleClick(event, element) {
    if (readOnly) return;
    if (element.type !== 'text' && element.type !== 'sticky') return;
    event.stopPropagation();
    setSelectedId(element.id);
    setTool('select');
    setEditingId(element.id);
  }

  function onTextChange(element, text) {
    updateElement(element.id, { text });
  }

  function handleImageFile(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || readOnly) return;
    const center = canvasCenterPoint();
    if (file.size >= MAX_IMAGE_BYTES) {
      const created = createElement('text', center, {
        z: nextZ(elementsRef.current),
        text: 'Image trop volumineuse',
      });
      const element = withCreationPageMeta(created);
      updateElements([...elementsRef.current, element]);
      setSelectedId(element.id);
      onNotice?.('Image trop volumineuse : 256 Ko maximum. Une note a été ajoutée à la place.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const created = createElement('image', {
        x: center.x - 110,
        y: center.y - 80,
      }, {
        z: nextZ(elementsRef.current),
        src: String(reader.result || ''),
      });
      const element = withCreationPageMeta(created);
      updateElements([...elementsRef.current, element]);
      setSelectedId(element.id);
      setTool('select');
    };
    reader.readAsDataURL(file);
  }

  function pickColor(nextColor) {
    setColor(nextColor);
    if (readOnly || !selectedId) return;
    updateElement(selectedId, { color: nextColor });
  }

  function activateShapeTool() {
    if (tool === 'shape') {
      const index = SHAPE_KINDS_ORDER.indexOf(shapeKind);
      setShapeKind(SHAPE_KINDS_ORDER[(index + 1) % SHAPE_KINDS_ORDER.length]);
    } else {
      setTool('shape');
    }
  }

  const zoomByFactor = useCallback((factor) => {
    const rect = viewportRef.current?.getBoundingClientRect();
    const center = rect ? { x: rect.width / 2, y: rect.height / 2 } : { x: 0, y: 0 };
    zoomAtPoint(center, zoomRef.current * factor);
  }, [zoomAtPoint]);

  const resetView = useCallback(() => {
    applyView({ x: 32, y: 32 }, 1);
  }, [applyView]);

  const openImagePicker = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleZoom100 = useCallback(() => {
    zoomByFactor(1 / zoomRef.current);
  }, [zoomByFactor]);

  const selectedElement = elements.find((item) => item.id === selectedId) ?? null;
  const activeColor = selectedElement?.color ?? color;
  const gridStep = Math.max(24 * zoom, 1);
  const inkStroke = color || '#14251f';
  const sorted = sortByZ(elements);

  function renderElementBody(element) {
    const isEditing = editingId === element.id && !readOnly;
    if (element.type === 'text' || element.type === 'sticky') {
      if (isEditing) {
        return (
          <textarea
            className="notes-element-textarea"
            value={element.text || ''}
            placeholder="Écrire…"
            aria-label={element.type === 'sticky' ? 'Contenu du post-it' : 'Contenu du texte'}
            autoFocus
            onChange={(event) => onTextChange(element, event.target.value)}
            onPointerDown={(event) => event.stopPropagation()}
            onBlur={() => setEditingId(null)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') event.currentTarget.blur();
            }}
          />
        );
      }
      return (
        <div className="notes-element-text">
          {element.text || <span className="notes-element-placeholder">Texte…</span>}
        </div>
      );
    }
    if (element.type === 'shape' && element.shapeKind === 'arrow') {
      const stroke = element.color || '#0a84ff';
      const midY = Math.max(element.h / 2, 1);
      return (
        <svg
          className="notes-shape-arrow"
          width="100%"
          height="100%"
          viewBox={`0 0 ${Math.max(element.w, 1)} ${Math.max(element.h, 1)}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <line x1="4" y1={midY} x2={Math.max(element.w - 14, 5)} y2={midY} stroke={stroke} strokeWidth="3" strokeLinecap="round" />
          <polyline
            points={`${Math.max(element.w - 16, 4)},${Math.max(midY - 8, 1)} ${Math.max(element.w - 2, 6)},${midY} ${Math.max(element.w - 16, 4)},${Math.min(midY + 8, Math.max(element.h - 1, 2))}`}
            fill="none"
            stroke={stroke}
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    }
    if (element.type === 'shape') {
      return null;
    }
    if (element.type === 'image') {
      return (
        <figure className="notes-element-figure">
          {element.src ? <img src={element.src} alt={element.caption || ''} draggable={false} /> : null}
          {element.caption ? <figcaption>{element.caption}</figcaption> : null}
        </figure>
      );
    }
    return null;
  }

  function elementStyle(element) {
    const style = {
      left: element.x,
      top: element.y,
      width: Math.max(element.w || 0, element.type === 'ink' ? 0 : 1),
      height: Math.max(element.h || 0, element.type === 'ink' ? 0 : 1),
      zIndex: element.z || 0,
    };
    if (element.type === 'sticky') {
      style.backgroundColor = element.color || '#ffd60a';
    }
    if (element.type === 'text' && element.color) {
      style.color = element.color;
    }
    if (element.type === 'shape' && element.shapeKind !== 'arrow') {
      const stroke = element.color || '#0a84ff';
      style.border = `2px solid ${stroke}`;
      // Imported highlights carry fillOpacity (0.35); plain shapes keep
      // the historical 0.18 wash.
      const fillOpacity = Number.isFinite(element.fillOpacity)
        ? Math.min(1, Math.max(0, element.fillOpacity))
        : 0.18;
      style.backgroundColor = withAlpha(stroke, fillOpacity);
    }
    if (element.status === 'needs-review') {
      style.opacity = 0.55;
    }
    return style;
  }

  const ShapeIcon = shapeKind === 'ellipse' ? FiCircle : shapeKind === 'arrow' ? FiArrowRight : FiSquare;

  return (
    <div className="notes-canvas-shell">
      <div
        ref={viewportRef}
        className="notes-canvas-viewport"
        role="region"
        aria-label="Canvas de notes"
        data-tool={tool}
        data-panning={panning || undefined}
        onPointerDown={onViewportPointerDown}
        onPointerMove={onViewportPointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        style={{
          backgroundImage: 'radial-gradient(circle, var(--notes-dot, rgba(20, 37, 31, 0.18)) 1px, transparent 1.5px)',
          backgroundSize: `${gridStep}px ${gridStep}px`,
          backgroundPosition: `${positiveMod(pan.x, gridStep)}px ${positiveMod(pan.y, gridStep)}px`,
        }}
      >
        <div
          className="notes-world"
          style={{
            width: WORLD_SIZE,
            height: WORLD_SIZE,
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
          }}
        >
          {sorted.filter((element) => element.type === 'pdf-page').map((element) => (
            <PdfPageImage
              key={element.id}
              element={element}
              style={elementStyle(element)}
              loadPdfPageImage={loadPdfPageImage}
              viewportRef={viewportRef}
            />
          ))}

          <svg
            className="notes-ink-layer"
            width={WORLD_SIZE}
            height={WORLD_SIZE}
            viewBox={`0 0 ${WORLD_SIZE} ${WORLD_SIZE}`}
            aria-hidden="true"
          >
            {sorted.filter((element) => element.type === 'ink').map((element) => {
              const points = Array.isArray(element.points) ? element.points : [];
              const isSelected = selectedId === element.id;
              return (
                <g key={element.id}>
                  <polyline
                    points={points.map((point) => `${point.x},${point.y}`).join(' ')}
                    fill="none"
                    stroke={element.color || '#14251f'}
                    strokeWidth={isSelected ? 4 : 3}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    style={{
                      pointerEvents: 'stroke',
                      cursor: readOnly ? 'default' : 'pointer',
                      opacity: element.status === 'needs-review' ? 0.55 : undefined,
                    }}
                    onPointerDown={(event) => onElementPointerDown(event, element)}
                  />
                  {points.length === 1 ? (
                    <circle cx={points[0].x} cy={points[0].y} r={2} fill={element.color || '#14251f'} />
                  ) : null}
                </g>
              );
            })}
            {draftPoints && draftPoints.length > 0 ? (
              <polyline
                points={draftPoints.map((point) => `${point.x},${point.y}`).join(' ')}
                fill="none"
                stroke={inkStroke}
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ) : null}
          </svg>

          {sorted.filter((element) => element.type !== 'ink' && element.type !== 'pdf-page').map((element) => {
            const isSelected = selectedId === element.id;
            const className = [
              'notes-element',
              `notes-element--${element.type}`,
              element.type === 'shape' ? `notes-element--shape-${element.shapeKind || 'rect'}` : '',
              isSelected ? 'is-selected' : '',
            ].filter(Boolean).join(' ');
            return (
              <div
                key={element.id}
                className={className}
                style={elementStyle(element)}
                onPointerDown={(event) => onElementPointerDown(event, element)}
                onDoubleClick={(event) => onElementDoubleClick(event, element)}
              >
                {renderElementBody(element)}
                {isSelected && !readOnly ? (
                  <button
                    type="button"
                    className="notes-resize-handle"
                    aria-label="Redimensionner l’élément"
                    title="Redimensionner"
                    onPointerDown={(event) => onResizePointerDown(event, element)}
                    onClick={(event) => event.stopPropagation()}
                    onDoubleClick={(event) => event.stopPropagation()}
                  />
                ) : null}
              </div>
            );
          })}

          {selectedElement?.type === 'ink' ? (
            <div
              className="notes-ink-selection"
              aria-hidden="true"
              style={{
                left: selectedElement.x,
                top: selectedElement.y,
                width: Math.max(selectedElement.w, 1),
                height: Math.max(selectedElement.h, 1),
                zIndex: (selectedElement.z || 0) + 1,
              }}
            />
          ) : null}
        </div>

        {pdfPages.length > 0 && (
          <div className="notes-page-rail" aria-label="Pages du PDF">
            <button
              type="button"
              aria-label="Page précédente"
              title="Page précédente"
              disabled={(currentPdfPageIndex ?? 0) <= 0}
              onClick={() => goToPdfPage((currentPdfPageIndex ?? 0) - 1)}
            >
              <FiChevronUp aria-hidden="true" />
            </button>
            <span className="notes-page-rail-label">
              {(currentPdfPageIndex ?? 0) + 1} / {pdfPages.length}
            </span>
            <button
              type="button"
              aria-label="Page suivante"
              title="Page suivante"
              disabled={(currentPdfPageIndex ?? 0) >= pdfPages.length - 1}
              onClick={() => goToPdfPage((currentPdfPageIndex ?? 0) + 1)}
            >
              <FiChevronDown aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      <div className="notes-toolbar" role="toolbar" aria-label="Outils de notes">
        <button type="button" className="notes-tool-button" aria-pressed={tool === 'select'} aria-label="Sélection" title="Sélection" onClick={() => setTool('select')}>
          <FiMousePointer aria-hidden="true" />
        </button>
        <button type="button" className="notes-tool-button" aria-pressed={tool === 'hand'} aria-label="Déplacer" title="Déplacer" onClick={() => setTool('hand')}>
          <FiMove aria-hidden="true" />
        </button>
        <button type="button" className="notes-tool-button" aria-pressed={tool === 'text'} aria-label="Texte" title="Texte" disabled={readOnly} onClick={() => setTool('text')}>
          <FiType aria-hidden="true" />
        </button>
        <button type="button" className="notes-tool-button" aria-pressed={tool === 'sticky'} aria-label="Post-it" title="Post-it" disabled={readOnly} onClick={() => setTool('sticky')}>
          <FiSquare aria-hidden="true" />
        </button>
        <button type="button" className="notes-tool-button" aria-pressed={tool === 'shape'} aria-label={`Forme : ${SHAPE_LABELS[shapeKind]}`} title={`Forme : ${SHAPE_LABELS[shapeKind]}`} disabled={readOnly} onClick={activateShapeTool}>
          <ShapeIcon aria-hidden="true" />
        </button>
        <button type="button" className="notes-tool-button" aria-pressed={tool === 'ink'} aria-label="Dessin" title="Dessin" disabled={readOnly} onClick={() => setTool('ink')}>
          <FiPenTool aria-hidden="true" />
        </button>
        <button type="button" className="notes-tool-button" aria-label="Image" title="Image" disabled={readOnly} onClick={openImagePicker}>
          <FiImage aria-hidden="true" />
        </button>
        <button type="button" className="notes-tool-button" aria-pressed={tool === 'eraser'} aria-label="Gomme" title="Gomme" disabled={readOnly} onClick={() => setTool('eraser')}>
          <FiTrash2 aria-hidden="true" />
        </button>
        <div className="notes-palette" role="group" aria-label="Couleurs">
          {COLOR_CHOICES.map(([value, name]) => (
            <button
              key={value}
              type="button"
              className="notes-color-dot"
              style={{ backgroundColor: value }}
              aria-label={name}
              aria-pressed={activeColor === value}
              title={name}
              disabled={readOnly}
              onClick={() => pickColor(value)}
            />
          ))}
        </div>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="notes-file-input"
        aria-hidden="true"
        tabIndex={-1}
        onChange={handleImageFile}
      />

      <div className="notes-zoom-controls" aria-label="Zoom du canvas">
        <button type="button" aria-label="Zoomer moins" title="Zoomer moins" onClick={() => zoomByFactor(1 / 1.2)}>
          <FiZoomOut aria-hidden="true" />
        </button>
        <button
          type="button"
          className="notes-zoom-level"
          aria-label="Zoom à 100 %"
          title="Zoom à 100 %"
          onClick={handleZoom100}
        >
          {Math.round(zoom * 100)} %
        </button>
        <button type="button" aria-label="Zoomer plus" title="Zoomer plus" onClick={() => zoomByFactor(1.2)}>
          <FiZoomIn aria-hidden="true" />
        </button>
        <button type="button" aria-label="Réinitialiser la vue" title="Réinitialiser la vue" onClick={resetView}>
          <FiMaximize aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
