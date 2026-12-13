/**
 * PDF loading and page rendering for the notes canvas backdrops.
 *
 * The parent (NotesApp) owns the PDF proxy: it calls loadPdfProxy once
 * per document, derives the backdrop layout with layoutPdfPages, and
 * hands CanvasWorkspace a loadPdfPageImage(pageIndex) callback backed
 * by renderPdfPageImage. Rendered JPEG dataURLs are display-only —
 * canvasModel.stripPdfPageImages guarantees they never reach storage.
 *
 * Loading mirrors PdfReader.jsx: the bundled pdf.js worker, and on
 * Tauri the range transport from reader/tauriPdfRange.js so a large
 * PDF is never buffered through the native gateway in one response.
 */
import { GlobalWorkerOptions, PDFDataRangeTransport, getDocument } from 'pdfjs-dist';
import workerSource from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { createTauriPDFSource, PDF_RANGE_CHUNK_SIZE } from '../reader/tauriPdfRange.js';
import { isTauriRuntime } from '../utils/runtime.js';

/** Largest width/height (px) allowed for a rendered page image. */
export const MAX_PAGE_IMAGE_DIMENSION = 1600;
const DEFAULT_PAGE_SCALE = 1.6;
const PAGE_IMAGE_QUALITY = 0.82;

/** Point the pdf.js worker at the bundled build, unless already set. */
export function initPdfWorker() {
  if (!GlobalWorkerOptions.workerSrc) {
    GlobalWorkerOptions.workerSrc = workerSource;
  }
  return GlobalWorkerOptions.workerSrc;
}

const pageImageCache = new Map();

/** Drop every cached page image (call when the document changes). */
export function clearPdfPageCache(cache) {
  (cache instanceof Map ? cache : pageImageCache).clear();
}

/**
 * Load a PDF and resolve with the pdf.js document proxy (the caller
 * owns it and should call destroy() when done). `isTauri` defaults to
 * runtime detection; `signal`/`onError` are forwarded to the Tauri
 * range transport. On the web the document is fetched by URL.
 */
export async function loadPdfProxy(url, options = {}) {
  const target = typeof url === 'string' ? url.trim() : '';
  if (!target) throw new Error('URL du PDF manquante.');
  const opts = options && typeof options === 'object' ? options : {};
  const tauri = typeof options === 'boolean' ? options : (opts.isTauri ?? isTauriRuntime());
  initPdfWorker();

  const source = tauri
    ? await createTauriPDFSource(target, {
      signal: opts.signal,
      onError: opts.onError,
      RangeTransport: PDFDataRangeTransport,
    })
    : { url: target };
  const task = getDocument({
    ...source,
    withCredentials: !tauri,
    disableAutoFetch: true,
    disableStream: true,
    rangeChunkSize: PDF_RANGE_CHUNK_SIZE,
  });
  return task.promise;
}

/**
 * Render one page (0-based index, matching layoutPdfPages) to a JPEG
 * dataURL. The effective scale is reduced so neither dimension exceeds
 * MAX_PAGE_IMAGE_DIMENSION. Results are cached in a Map keyed
 * `${pageIndex}@${scaleBucket}` (promises, so concurrent loads of the
 * same page share one render); pass `cache` to use a caller-owned Map.
 */
export async function renderPdfPageImage(pdfProxy, pageIndex, options = {}) {
  if (!pdfProxy || typeof pdfProxy.getPage !== 'function') {
    throw new Error('Document PDF indisponible.');
  }
  if (!Number.isInteger(pageIndex) || pageIndex < 0) {
    throw new Error('Index de page invalide.');
  }
  if (typeof document === 'undefined') {
    throw new Error('Canvas indisponible.');
  }
  const opts = options && typeof options === 'object' ? options : {};
  const requestedScale = Number.isFinite(opts.scale) && opts.scale > 0 ? opts.scale : DEFAULT_PAGE_SCALE;
  const scaleBucket = Math.round(requestedScale * 100) / 100;
  const cache = opts.cache instanceof Map ? opts.cache : pageImageCache;
  const key = `${pageIndex}@${scaleBucket}`;
  if (cache.has(key)) return cache.get(key);

  const pending = (async () => {
    const page = await pdfProxy.getPage(pageIndex + 1);
    try {
      let viewport = page.getViewport({ scale: requestedScale });
      const largest = Math.max(viewport.width, viewport.height);
      if (largest > MAX_PAGE_IMAGE_DIMENSION) {
        viewport = page.getViewport({ scale: requestedScale * (MAX_PAGE_IMAGE_DIMENSION / largest) });
      }
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      const context = canvas.getContext('2d', { alpha: false });
      if (!context) throw new Error('Canvas indisponible.');
      await page.render({ canvasContext: context, viewport }).promise;
      return canvas.toDataURL('image/jpeg', PAGE_IMAGE_QUALITY);
    } finally {
      page.cleanup?.();
    }
  })();
  cache.set(key, pending);
  try {
    return await pending;
  } catch (error) {
    // A failed render must not poison the cache: the next attempt retries.
    if (cache.get(key) === pending) cache.delete(key);
    throw error;
  }
}
