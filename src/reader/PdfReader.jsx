import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { FiRefreshCw } from 'react-icons/fi';
import { GlobalWorkerOptions, PDFDataRangeTransport, TextLayer, getDocument } from 'pdfjs-dist';
import workerSource from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import 'pdfjs-dist/web/pdf_viewer.css';
import { isTauriRuntime } from '../utils/runtime';
import { anchorScrollOffset, anchorViewportPoint, createPageRenderTracker, waitForPageRender } from './anchorNavigation';
import { findPDFTextRange } from './pdfTextOverlay';
import { PdfGeometryInput, PdfShape } from './PdfGeometryLayer';
import { normalizedQuadsForViewport, pdfQuadsFromClientRects } from './selectionAnchor';
import { createTauriPDFSource, PDF_RANGE_CHUNK_SIZE } from './tauriPdfRange';

GlobalWorkerOptions.workerSrc = workerSource;

const PdfReader = forwardRef(function PdfReader({
  url,
  zoom = 1.2,
  highlights = [],
  indexedPages = new Map(),
  targetPage = 1,
  geometryMode,
  sourceRevision,
  onGeometry,
  onDocument,
  onFirstPage,
  onPageChange,
  onError,
  onRetry,
}, ref) {
  const [pdf, setPdf] = useState(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const pageElements = useRef(new Map());
  const openedAt = useRef(0);
  const firstPageReported = useRef(false);
  const renderTracker = useRef(createPageRenderTracker());
  const navigation = useRef(null);
  const zoomRef = useRef(zoom);
  useLayoutEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);

  useEffect(() => {
    if (!url) return undefined;
    const controller = new AbortController();
    let task;
    let source;
    let active = true;
    let rangeFailed = false;
    const fail = (reason) => {
      if (!active || rangeFailed || reason?.name === 'AbortError') return;
      rangeFailed = true;
      const message = reason?.message || 'Le PDF ne peut pas être chargé.';
      setError(message);
      onError?.(message);
      void task?.destroy();
    };
    openedAt.current = performance.now();
    firstPageReported.current = false;
    setPdf(null);
    setError('');
    void (async () => {
      const tauri = isTauriRuntime();
      source = tauri
        ? await createTauriPDFSource(url, { signal: controller.signal, onError: fail, RangeTransport: PDFDataRangeTransport })
        : { url };
      if (!active) {
        source.range?.abort();
        return;
      }
      task = getDocument({
        ...source,
        withCredentials: !tauri,
        disableAutoFetch: true,
        disableStream: true,
        rangeChunkSize: PDF_RANGE_CHUNK_SIZE,
      });
      const document = await task.promise;
      if (!active || rangeFailed) return;
      setPdf(document);
      onDocument?.(document, url);
    })().catch(fail);
    return () => {
      active = false;
      controller.abort();
      source?.range?.abort();
      void task?.destroy();
    };
  }, [attempt, onDocument, onError, url]);

  const scrollToPage = useCallback((page, behavior = 'smooth') => {
    const element = pageElements.current.get(Number(page));
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    element?.scrollIntoView({ behavior: reduced ? 'auto' : behavior, block: 'start' });
  }, []);
  const registerPage = useCallback((page, element) => {
    if (element) pageElements.current.set(page, element);
    else pageElements.current.delete(page);
  }, []);
  const markFirstPage = useCallback((pageNumber) => {
    if (firstPageReported.current) return;
    firstPageReported.current = true;
    onFirstPage?.({
      page: pageNumber,
      durationMs: Math.max(0, Math.round(performance.now() - openedAt.current)),
    });
  }, [onFirstPage]);
  const beginPageRender = useCallback((renderedPage) => renderTracker.current.begin(renderedPage), []);
  const markPageRendered = useCallback((renderedPage, seq) => renderTracker.current.complete(renderedPage, seq, zoomRef.current), []);
  const clearPageRendered = useCallback((renderedPage) => renderTracker.current.clear(renderedPage), []);
  const highlightsByPage = useMemo(() => {
    const grouped = new Map();
    for (const item of highlights) {
      const pages = item.segments?.length ? item.segments.map((segment) => Number(segment.page)) : [Number(item.page)];
      for (const pageNumber of new Set(pages)) {
        if (!(pageNumber > 0)) continue;
        if (!grouped.has(pageNumber)) grouped.set(pageNumber, []);
        grouped.get(pageNumber).push(item);
      }
    }
    return grouped;
  }, [highlights]);

  useImperativeHandle(ref, () => ({
    scrollToPage,
    async scrollToAnchor(pageNumber, segments, geometry) {
      const target = Number(pageNumber) || 1;
      if (!pdf || (!segments?.length && !geometry)) { scrollToPage(target); return; }
      navigation.current?.abort();
      const controller = new AbortController();
      navigation.current = controller;
      try {
        const element = pageElements.current.get(target);
        if (!element) { scrollToPage(target); return; }
        // The page is virtualized: scrolling it into view is what makes it
        // render. Wait for that render to finish and project against the zoom
        // it actually used, so a zoom change mid-navigation cannot leave the
        // quad centred against a stale viewport.
        element.scrollIntoView({ behavior: 'auto', block: 'start' });
        const rendered = await waitForPageRender(renderTracker.current, target, { signal: controller.signal });
        if (controller.signal.aborted) return;
        const page = await pdf.getPage(target);
        if (controller.signal.aborted) return;
        const point = anchorViewportPoint({
          quads: segments?.find((item) => Number(item.page) === target)?.quads,
          geometry,
          viewport: page.getViewport({ scale: rendered.zoom }),
        });
        if (!point) return;
        const parent = element.closest('.reader-document');
        if (!parent) return;
        const offset = anchorScrollOffset({
          point,
          pageRect: element.getBoundingClientRect(),
          frameRect: parent.getBoundingClientRect(),
          scrollTop: parent.scrollTop,
          scrollLeft: parent.scrollLeft,
          viewHeight: parent.clientHeight,
          viewWidth: parent.clientWidth,
        });
        if (offset && !controller.signal.aborted) parent.scrollTo({ ...offset, behavior: 'auto' });
      } catch (error) {
        if (error.name !== 'AbortError') scrollToPage(target);
      }
    },
    async selectionGeometry(pageNumber, clientRects, pageRect) {
      if (!pdf) return null;
      const page = await pdf.getPage(pageNumber);
      const viewport = page.getViewport({ scale: zoom });
      return {
        page: pageNumber,
        pageView: [...page.view],
        quads: pdfQuadsFromClientRects(clientRects, pageRect, viewport),
      };
    },
  }), [pdf, scrollToPage, zoom]);

  useEffect(() => {
    if (!pdf || targetPage <= 1) return undefined;
    const controller = new AbortController();
    const element = pageElements.current.get(targetPage);
    element?.scrollIntoView({ behavior: 'auto', block: 'start' });
    void waitForPageRender(renderTracker.current, targetPage, { signal: controller.signal }).catch(() => {});
    return () => controller.abort();
  }, [pdf, targetPage]);

  if (error) {
    return (
      <div className="reader-pdf-error" role="alert">
        <strong>Le lecteur PDF interactif est indisponible.</strong>
        <p>{error}</p>
        <span className="reader-recovery-actions">
          <button type="button" onClick={() => {
            onRetry?.();
            setAttempt((value) => value + 1);
          }}>
            <FiRefreshCw aria-hidden="true" /> Réessayer
          </button>
          <a href={url} target="_blank" rel="noreferrer">Ouvrir le PDF original</a>
        </span>
      </div>
    );
  }
  if (!pdf) {
    return <div className="reader-pdf-loading" role="status"><span /><p>Préparation du document interactif…</p></div>;
  }

  return (
    <div className="reader-pdf-pages" aria-label="Document PDF interactif">
      {Array.from({ length: pdf.numPages }, (_, index) => {
        const page = index + 1;
        return (
          <PdfPage
            key={page}
            pdf={pdf}
            pageNumber={page}
            zoom={zoom}
            highlights={highlightsByPage.get(page) || []}
            geometryMode={geometryMode}
            sourceRevision={sourceRevision}
            onGeometry={onGeometry}
            textAvailable={indexedPages.has(page) ? Boolean(indexedPages.get(page)?.trim()) : null}
            register={registerPage}
            onRendered={markFirstPage}
            onPageRenderBegin={beginPageRender}
            onPageRendered={markPageRendered}
            onPageUnrendered={clearPageRendered}
            onVisible={onPageChange}
          />
        );
      })}
    </div>
  );
});

function PdfPage({ pdf, pageNumber, zoom, highlights, textAvailable, register, onRendered, onPageRenderBegin, onPageRendered, onPageUnrendered, onVisible, geometryMode, sourceRevision, onGeometry }) {
  const shellRef = useRef(null);
  const canvasRef = useRef(null);
  const textRef = useRef(null);
  const [nearViewport, setNearViewport] = useState(pageNumber <= 2);
  const [baseSize, setBaseSize] = useState({ width: 700, height: 990 });
  const [pageViewport, setPageViewport] = useState(null);
  const [renderError, setRenderError] = useState('');
  const [renderAttempt, setRenderAttempt] = useState(0);
  const [rendered, setRendered] = useState(false);
  const size = useMemo(() => ({
    width: baseSize.width * zoom,
    height: baseSize.height * zoom,
  }), [baseSize, zoom]);

  useEffect(() => {
    const element = shellRef.current;
    register(pageNumber, element);
    if (!element || typeof IntersectionObserver === 'undefined') {
      setNearViewport(true);
      onVisible?.(pageNumber);
      return () => register(pageNumber, null);
    }
    const root = element.closest('.reader-document');
    const renderObserver = new IntersectionObserver(([entry]) => {
      setNearViewport(entry.isIntersecting);
    }, { root, rootMargin: '1100px 0px', threshold: 0 });
    const currentObserver = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) onVisible?.(pageNumber);
    }, { root, rootMargin: '-42% 0px -42% 0px', threshold: 0 });
    renderObserver.observe(element);
    currentObserver.observe(element);
    return () => {
      renderObserver.disconnect();
      currentObserver.disconnect();
      register(pageNumber, null);
    };
  }, [onVisible, pageNumber, register]);

  useEffect(() => {
    if (!nearViewport) {
      setRendered(false);
      onPageUnrendered?.(pageNumber);
      return undefined;
    }
    let active = true;
    let renderTask;
    let textLayer;
    const seq = onPageRenderBegin?.(pageNumber);
    setRenderError('');
    setRendered(false);
    pdf.getPage(pageNumber).then(async (page) => {
      if (!active) return;
      const viewport = page.getViewport({ scale: zoom });
      setPageViewport(viewport);
      setBaseSize({ width: viewport.width / zoom, height: viewport.height / zoom });
      const canvas = canvasRef.current;
      const textContainer = textRef.current;
      if (!canvas || !textContainer) return;
      const ratio = Math.min(window.devicePixelRatio || 1, window.innerWidth <= 760 ? 1.5 : 2);
      canvas.width = Math.floor(viewport.width * ratio);
      canvas.height = Math.floor(viewport.height * ratio);
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      const context = canvas.getContext('2d', { alpha: false });
      if (!context) throw new Error('Canvas indisponible.');
      renderTask = page.render({
        canvasContext: context,
        viewport,
        transform: ratio === 1 ? null : [ratio, 0, 0, ratio, 0, 0],
      });
      textContainer.replaceChildren();
      textContainer.style.width = `${viewport.width}px`;
      textContainer.style.height = `${viewport.height}px`;
      textLayer = new TextLayer({
        textContentSource: page.streamTextContent({ includeMarkedContent: true }),
        container: textContainer,
        viewport,
      });
      await Promise.all([renderTask.promise, textLayer.render()]);
      if (active) {
        setRendered(true);
        onRendered?.(pageNumber);
        onPageRendered?.(pageNumber, seq);
      }
    }).catch((reason) => {
      if (active && reason?.name !== 'RenderingCancelledException') {
        setRenderError(reason?.message || 'Page illisible.');
      }
    });
    return () => {
      active = false;
      renderTask?.cancel();
      textLayer?.cancel();
      onPageUnrendered?.(pageNumber);
    };
  }, [nearViewport, onPageRenderBegin, onRendered, onPageRendered, onPageUnrendered, pageNumber, pdf, renderAttempt, zoom]);

  const navigation = highlights.findLast((item) => item.matchText);
  const [match, setMatch] = useState(null);
  const positionedNavigation = useRef(null);
  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!rendered || !navigation || !shell || !pageViewport) return;
    const range = findPDFTextRange(textRef.current, navigation.matchText);
    if (!range) return;
    const bounds = shell.getBoundingClientRect();
    const quads = pdfQuadsFromClientRects(range.getClientRects(), bounds, pageViewport);
    if (!quads.length) return;
    setMatch({ id: navigation.navigationId, quads });
    if (positionedNavigation.current === navigation.navigationId) return;
    positionedNavigation.current = navigation.navigationId;
    const container = shell.closest('.reader-document');
    const marker = range.getBoundingClientRect();
    if (!container) return;
    const frame = container.getBoundingClientRect();
    const x = marker.left - frame.left;
    container.scrollTo({
      top: container.scrollTop + marker.top - frame.top - Math.min(70, container.clientHeight / 6),
      left: x >= 0 && x < container.clientWidth - 24 ? container.scrollLeft : container.scrollLeft + x - 24,
      behavior: 'auto',
    });
  }, [navigation, pageViewport, rendered]);

  const positionedHighlights = highlights.flatMap((highlight, highlightIndex) => {
    const segment = highlight.segments?.find((item) => Number(item.page) === pageNumber);
    const matchQuads = highlight.navigationId && match?.id === highlight.navigationId ? match.quads : undefined;
    const pdfRegions = normalizedQuadsForViewport(segment?.quads ?? matchQuads, pageViewport);
    const regions = pdfRegions.length ? pdfRegions : (highlight.rects?.length ? highlight.rects : (highlight.bbox ? [highlight.bbox] : []));
    return regions
      .map((region, rectIndex) => ({
        ...normalizedHighlightRect(region, size, zoom),
        key: `${highlightIndex}-${rectIndex}`,
        kind: highlight.kind || 'selection',
        transient: Boolean(highlight.transient),
        color: highlight.color || '',
      }))
      .filter((region) => region.w > 0 && region.h > 0);
  });

  return (
    <section
      ref={shellRef}
      className="reader-pdf-page"
      data-reader-page={pageNumber}
      aria-label={`Page ${pageNumber}`}
      aria-busy={nearViewport && !rendered && !renderError}
      style={{ width: size.width, minHeight: size.height }}
    >
      {nearViewport && <canvas ref={canvasRef} className="reader-pdf-canvas" aria-hidden="true" />}
      {nearViewport && <div ref={textRef} className="textLayer reader-pdf-text" />}
      <div className="reader-highlight-layer" aria-hidden="true">
        {positionedHighlights.map((region) => (
          <span
            key={region.key}
            className={`reader-highlight ${region.kind}${region.transient ? ' transient' : ''}${region.color ? ` color-${region.color}` : ''}`}
            style={{
              left: `${region.x * 100}%`,
              top: `${region.y * 100}%`,
              width: `${region.w * 100}%`,
              height: `${region.h * 100}%`,
            }}
          />
        ))}
        {highlights.some((highlight) => highlight.kind === 'citation') && positionedHighlights.length === 0 && (
          <span className={`reader-highlight-page citation${highlights.some((highlight) => highlight.transient) ? ' transient' : ''}`} />
        )}
      </div>
      {pageViewport && highlights.some((item) => item.geometry) && (
        <svg className="reader-pdf-geometry" aria-hidden="true" viewBox={`0 0 ${pageViewport.width} ${pageViewport.height}`} preserveAspectRatio="none">
          {highlights.filter((item) => item.geometry).map((item, index) => (
            <PdfShape key={item.annotationId || index} color={item.color} shape={item.geometry.shape}
              points={item.geometry.points.map(([x, y]) => pageViewport.convertToViewportPoint(x, y))} />
          ))}
        </svg>
      )}
      {rendered && geometryMode && sourceRevision && pageViewport && (
        <PdfGeometryInput key={`${geometryMode}:${zoom}:${sourceRevision}`} mode={geometryMode} page={pageNumber}
          viewport={pageViewport} sourceRevision={sourceRevision} onComplete={onGeometry} />
      )}
      <span className="reader-page-number">{pageNumber}</span>
      {nearViewport && rendered && textAvailable === false && (
        <p className="reader-pdf-scan-notice" role="status">Aucun texte sélectionnable détecté sur cette page. Un OCR est nécessaire pour analyser un scan.</p>
      )}
      {renderError && (
        <p className="reader-page-error" role="alert">
          <span>{renderError}</span>
          <button type="button" onClick={() => setRenderAttempt((value) => value + 1)}>Réessayer</button>
        </p>
      )}
    </section>
  );
}

function normalizedHighlightRect(region = {}, pageSize = {}, zoom = 1) {
  if ([region.x, region.y, region.w, region.h].every(Number.isFinite)) {
    return clampRect(region.x, region.y, region.w, region.h);
  }
  const l = Number(region.l);
  const t = Number(region.t);
  const r = Number(region.r);
  const b = Number(region.b);
  if (![l, t, r, b].every(Number.isFinite)) return { x: 0, y: 0, w: 0, h: 0 };
  const scale = Number(zoom) > 0 ? Number(zoom) : 1;
  const pageWidth = Number(pageSize.width) / scale;
  const pageHeight = Number(pageSize.height) / scale;
  if (!(pageWidth > 0) || !(pageHeight > 0)) return { x: 0, y: 0, w: 0, h: 0 };
  const x = Math.min(l, r) / pageWidth;
  const width = Math.abs(r - l) / pageWidth;
  const top = Math.min(t, b);
  const height = Math.abs(t - b) / pageHeight;
  const bottomOrigin = String(region.origin || region.coord_origin || '').toLowerCase().includes('bottom');
  const y = bottomOrigin ? (pageHeight - Math.max(t, b)) / pageHeight : top / pageHeight;
  return clampRect(x, y, width, height);
}

function clampRect(x, y, w, h) {
  const left = Math.max(0, Math.min(1, Number(x) || 0));
  const top = Math.max(0, Math.min(1, Number(y) || 0));
  return {
    x: left,
    y: top,
    w: Math.max(0, Math.min(1 - left, Number(w) || 0)),
    h: Math.max(0, Math.min(1 - top, Number(h) || 0)),
  };
}

export default PdfReader;
