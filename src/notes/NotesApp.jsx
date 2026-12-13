import { useCallback, useEffect, useRef, useState } from 'react';
import { FiChevronDown, FiChevronRight, FiFileText, FiFolder, FiHome, FiPlus, FiSearch, FiTrash2, FiX } from 'react-icons/fi';
import { FileTypeIcon } from '../components/Icons.jsx';
import { useAuth } from '../hooks/useAuth.js';
import { canOpenStructuredReader } from '../reader/route.js';
import { pendingAnnotationItems } from '../reader/useReaderAnnotations.js';
import { listPDFAnnotations } from '../services/annotations.js';
import { fileProxyUrl } from '../services/api.js';
import {
  CANVASES_CHANGED_EVENT,
  createCanvas,
  createLocalCanvas,
  deleteCanvas,
  deleteLocalCanvas,
  flushCanvasQueue,
  getCanvas,
  getOrCreateCanvasForDocument,
  isLocalCanvasId,
  listCanvases,
  readLocalCanvas,
  readLocalCanvases,
  saveCanvasSmart,
  writeLocalCanvas,
} from '../services/canvasesApi.js';
import { readPendingMutations, removeMutation } from '../services/mutationQueue.js';
import { fetchPDFRevision, hashPDFBytes } from '../services/reader.js';
import { getExtension, normalizeBucketItem } from '../utils/files.js';
import { apiCredentials, apiUrl, isTauriRuntime } from '../utils/runtime.js';
import { layoutPdfPages, pdfAnnotationToElements, stripPdfPageImages } from './canvasModel.js';
import CanvasWorkspace from './CanvasWorkspace.jsx';

/**
 * Notes route shell (/notes, /notes/:id, /notes?path=<documentPath>).
 *
 * Authenticated users sync to their account D1 via /api/canvases;
 * guests (and any server-unavailable fallback) keep full canvases in
 * the local mirror and queue 'canvas.upsert' ops that flush on the
 * guest -> authenticated transition. Note bodies never leave to any
 * other pipeline (privacy contract, architecture study §1).
 */

const SAVE_DEBOUNCE_MS = 800;

/**
 * Direct bucket tree fetch for the Documents sidebar section. This mirrors
 * the Explorer pipeline exactly (useFolder -> folderReader -> services/api
 * fetchTree -> getJson): apiUrl(...) + apiCredentials() + Accept header,
 * with items normalized by normalizeBucketItem. Unlike folderReader there
 * is no offline-fallback swap here: failures throw so the section can show
 * its error row + retry instead of silently rendered fallback data.
 * Endpoint: GET /api/tree?prefix=<encoded> (prefix omitted at the root,
 * exactly as services/api fetchTree does).
 */
async function fetchTree(prefix = '', signal) {
  const query = prefix ? `?prefix=${encodeURIComponent(prefix)}` : '';
  const response = await fetch(apiUrl(`/api/tree${query}`), {
    signal,
    credentials: apiCredentials(),
    headers: { Accept: 'application/json' },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload?.error || 'Documents indisponibles pour le moment.');
    error.status = response.status;
    throw error;
  }
  return {
    ...payload,
    items: Array.isArray(payload?.items) ? payload.items.map(normalizeBucketItem) : [],
  };
}

/** Directories first, then the French numeric name order Explorer uses. */
function sortTreeItems(items) {
  return [...items].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return String(a.name || '').localeCompare(String(b.name || ''), 'fr', { numeric: true, sensitivity: 'base' });
  });
}

/** Basename of a bucket path, for document-linked canvas subtitles. */
function documentBasename(path) {
  return String(path || '').split('/').filter(Boolean).at(-1) || String(path || '');
}

/** Inline indentation for a tree row at `depth` (root rows: depth 0). */
function treeRowStyle(depth) {
  return { paddingLeft: `calc(6px + ${depth} * 16px)` };
}

/**
 * ?page= deep links (/notes?path=<doc>&page=<n>) are accepted in the URL
 * but deliberately not threaded into the canvas here: CanvasWorkspace
 * owns pan/zoom internally (reset to {32, 32} per canvas) and exposes no
 * initial-page/initial-pan prop — goToPdfPage is internal to it. Until
 * that prop exists, a ?page= link opens the document canvas at page 1.
 */
function routeFromLocation() {
  const match = window.location.pathname.match(/^\/notes(?:\/([^/]+))?/);
  const id = match?.[1] ? decodeURIComponent(match[1]) : null;
  const params = new URLSearchParams(window.location.search);
  const documentPath = params.get('path');
  const page = Number.parseInt(params.get('page') || '', 10) || 0;
  return { id, documentPath, page };
}

function sortByUpdatedAtDesc(items) {
  return [...items].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
}

function formatDate(value) {
  const date = new Date(value || '');
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('fr-FR');
}

/**
 * Source annotation id carried by a converted canvas element. The
 * pdfAnnotationToElements contract exposes it as element metadata, so
 * accept the top-level field as well as the nested meta spellings.
 */
function sourceAnnotationIdOf(element) {
  if (!element || typeof element !== 'object') return '';
  const value = element.sourceAnnotationId
    ?? element.meta?.sourceAnnotationId
    ?? element.pdfAnnotation?.sourceAnnotationId
    ?? element.annotationId;
  return value == null || value === '' ? '' : String(value);
}

function sameElements(left, right) {
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

export default function NotesApp() {
  const auth = useAuth();
  const isAuthenticated = auth.isAuthenticated;
  const authStatus = auth.status;
  const userId = auth.user?.id || auth.user?.$id || null;

  const [route, setRoute] = useState(() => routeFromLocation());
  const [canvases, setCanvases] = useState([]);
  const [currentCanvas, setCurrentCanvas] = useState(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingCanvas, setLoadingCanvas] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [saveState, setSaveState] = useState('idle'); // idle | pending | saved | local
  const [notice, setNotice] = useState('');
  const [armedDeleteId, setArmedDeleteId] = useState(null);
  // Documents (direct bucket browser) sidebar section: its own expand
  // state (expanded by default), the expanded folder paths, and a
  // per-prefix cache (prefix -> { status, items }) so re-expanding a
  // folder never refetches it. The search filter does not apply here.
  const [documentsExpanded, setDocumentsExpanded] = useState(true);
  const [expandedFolders, setExpandedFolders] = useState(() => new Set());
  const [treeCache, setTreeCache] = useState(() => new Map());
  const [openingDocumentPath, setOpeningDocumentPath] = useState('');
  // PDF integration state, all keyed by canvas/document so a stale result
  // from a previous canvas can never render under a newly opened one.
  const [pdfPageLoaderState, setPdfPageLoaderState] = useState({ documentPath: '', loader: null });
  const [pdfUnavailableFor, setPdfUnavailableFor] = useState({ canvasId: null, documentPath: '', unavailable: false });
  const [importedBanner, setImportedBanner] = useState({ canvasId: null, documentPath: '', count: 0 });
  const [importBannerDismissed, setImportBannerDismissed] = useState(false);

  const saveTimerRef = useRef(null);
  const scheduledForRef = useRef(null);
  const currentCanvasRef = useRef(null);
  const previousAuthenticatedRef = useRef(false);
  const noticeTimerRef = useRef(null);
  const openRequestRef = useRef(0);
  // Pdf.js proxies cached per documentPath for the whole session: switching
  // away from a document and back must not reload its PDF bytes.
  const pdfProxyCacheRef = useRef(new Map());
  const pdfPageImageCacheRef = useRef(new Map());
  const pdfContextRef = useRef('');
  const treeControllersRef = useRef(new Map());

  useEffect(() => {
    currentCanvasRef.current = currentCanvas;
  }, [currentCanvas]);

  useEffect(() => {
    const onPopState = () => setRoute(routeFromLocation());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => () => {
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
  }, []);

  useEffect(() => () => {
    for (const controller of treeControllersRef.current.values()) controller.abort();
    treeControllersRef.current.clear();
  }, []);

  const showNotice = useCallback((message) => {
    setNotice(message);
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(''), 4000);
  }, []);

  /** Id remapped by a guest->server flush: follow it in the URL + editor. */
  useEffect(() => {
    const onChanged = (event) => {
      const detail = event?.detail ?? {};
      const current = currentCanvasRef.current;
      if (!detail.oldId || !detail.newId) return;
      if (current && String(current.id) === String(detail.oldId) && detail.canvas) {
        currentCanvasRef.current = detail.canvas;
        setCurrentCanvas((previous) => (
          previous && String(previous.id) === String(detail.oldId)
            ? { ...detail.canvas, title: previous.title ?? detail.canvas.title, elements: previous.elements ?? detail.canvas.elements }
            : previous
        ));
      }
      setCanvases((previous) => previous.map((item) => (
        String(item.id) === String(detail.oldId)
          ? { ...item, ...(detail.canvas ?? {}), id: detail.newId, local: false }
          : item
      )));
      setRoute((previous) => {
        if (previous.id && String(previous.id) === String(detail.oldId)) {
          window.history.replaceState({}, '', `/notes/${encodeURIComponent(detail.newId)}`);
          return { ...previous, id: detail.newId, documentPath: null };
        }
        return previous;
      });
    };
    window.addEventListener(CANVASES_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(CANVASES_CHANGED_EVENT, onChanged);
  }, []);

  const loadList = useCallback(async () => {
    if (authStatus === 'loading') return;
    setLoadingList(true);
    try {
      if (!isAuthenticated) {
        setCanvases(sortByUpdatedAtDesc(readLocalCanvases().map((item) => ({ ...item, local: true }))));
        return;
      }
      let serverCanvases = [];
      try {
        const payload = await listCanvases();
        serverCanvases = Array.isArray(payload?.canvases) ? payload.canvases : [];
      } catch {
        // 404/501 from the Go proxy (or offline): local mirror wins.
        setCanvases(sortByUpdatedAtDesc(readLocalCanvases()));
        return;
      }
      const serverIds = new Set(serverCanvases.map((item) => String(item.id)));
      const localOnly = readLocalCanvases()
        .filter((item) => !serverIds.has(String(item.id)))
        .map((item) => ({ ...item, local: true }));
      const merged = [
        ...serverCanvases.map((item) => ({ ...item, local: false })),
        ...localOnly,
      ];
      setCanvases(sortByUpdatedAtDesc(merged));
    } finally {
      setLoadingList(false);
    }
  }, [authStatus, isAuthenticated]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  // Guest -> authenticated: flush queued upserts, then reload the list
  // (flush remaps local-* ids; the change listener above follows them).
  useEffect(() => {
    const wasAuthenticated = previousAuthenticatedRef.current;
    previousAuthenticatedRef.current = isAuthenticated;
    if (isAuthenticated && !wasAuthenticated && authStatus === 'authenticated') {
      void flushCanvasQueue(userId).then(() => loadList()).catch(() => loadList());
    }
  }, [authStatus, isAuthenticated, loadList, userId]);

  const navigateToCanvas = useCallback((id, { replace = false, documentPath = null } = {}) => {
    const target = id ? `/notes/${encodeURIComponent(id)}` : '/notes';
    if (replace) window.history.replaceState({}, '', target);
    else window.history.pushState({}, '', target);
    setRoute({ id: id || null, documentPath: documentPath || null });
  }, []);

  /**
   * Load one tree prefix into the cache (root '' included). Cached and
   * in-flight prefixes are skipped unless `force` (the error-row retry);
   * a forced retry aborts the previous request for that prefix, and a
   * stale controller can never overwrite a newer result.
   */
  const loadTreePrefix = useCallback(async (prefix = '', { force = false } = {}) => {
    const cached = treeCache.get(prefix);
    if (!force && cached && cached.status !== 'error') return;
    if (!force && treeControllersRef.current.has(prefix)) return;
    treeControllersRef.current.get(prefix)?.abort();
    const controller = new AbortController();
    treeControllersRef.current.set(prefix, controller);
    setTreeCache((previous) => new Map(previous).set(prefix, {
      status: 'loading',
      items: previous.get(prefix)?.items ?? [],
    }));
    try {
      const payload = await fetchTree(prefix, controller.signal);
      if (treeControllersRef.current.get(prefix) !== controller) return;
      const items = Array.isArray(payload?.items) ? payload.items : [];
      setTreeCache((previous) => new Map(previous).set(prefix, { status: 'loaded', items }));
    } catch (error) {
      if (error?.name === 'AbortError') return;
      if (treeControllersRef.current.get(prefix) !== controller) return;
      setTreeCache((previous) => new Map(previous).set(prefix, { status: 'error', items: [] }));
    } finally {
      if (treeControllersRef.current.get(prefix) === controller) {
        treeControllersRef.current.delete(prefix);
      }
    }
  }, [treeCache]);

  // Lazy root fetch: on mount (the section starts expanded) and again when
  // re-expanded after a collapse — but never twice for a cached prefix.
  useEffect(() => {
    if (documentsExpanded && !treeCache.has('')) void loadTreePrefix('');
  }, [documentsExpanded, loadTreePrefix, treeCache]);

  function toggleFolder(path) {
    const wasOpen = expandedFolders.has(path);
    if (!wasOpen && !treeCache.has(path)) void loadTreePrefix(path);
    setExpandedFolders((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  /**
   * PDF row click: open (find-or-create) the document's canvas. Server
   * canvases navigate to their canonical /notes/<id> URL carrying the
   * documentPath so the ?path effect resolves them; local-* canvases and
   * any lookup failure go through /notes?path=<doc> instead, which the
   * existing find-or-create flow knows how to canonicalize.
   */
  async function handleOpenDocumentCanvas(path) {
    if (!path || openingDocumentPath === path) return;
    setOpeningDocumentPath(path);
    try {
      let canvas = null;
      try {
        canvas = await getOrCreateCanvasForDocument(path);
      } catch {
        canvas = null;
      }
      // Already editing this document's canvas: stay put instead of
      // refetching it through the ?path effect and clobbering the
      // in-flight debounced edits with the server copy.
      if (canvas?.id && currentCanvasRef.current
        && String(currentCanvasRef.current.id) === String(canvas.id)) {
        return;
      }
      if (!canvas?.id) {
        window.history.pushState({}, '', `/notes?path=${encodeURIComponent(path)}`);
        setRoute({ id: null, documentPath: path });
        return;
      }
      if (!isLocalCanvasId(canvas.id)) {
        navigateToCanvas(canvas.id, { documentPath: path });
      } else {
        window.history.pushState({}, '', `/notes?path=${encodeURIComponent(path)}`);
        setRoute({ id: null, documentPath: path });
      }
    } finally {
      setOpeningDocumentPath((previous) => (previous === path ? '' : previous));
    }
  }

  const openCanvasById = useCallback(async (id) => {
    if (!id) {
      setCurrentCanvas(null);
      return;
    }
    const requestId = ++openRequestRef.current;
    setLoadingCanvas(true);
    try {
      const local = readLocalCanvas(id);
      const hasPendingUpsert = local && readPendingMutations().some(
        (op) => op.type === 'canvas.upsert' && String(op.payload?.canvas?.id) === String(id),
      );
      if (hasPendingUpsert && local) {
        // Local snapshot is newer than the server copy (guest edits
        // queued for the next flush): open it instead of clobbering.
        if (openRequestRef.current === requestId) setCurrentCanvas(local);
        return;
      }
      if (isLocalCanvasId(id) || !isAuthenticated) {
        if (local) {
          if (openRequestRef.current === requestId) setCurrentCanvas(local);
          return;
        }
        if (isLocalCanvasId(id)) {
          if (openRequestRef.current === requestId) {
            setCurrentCanvas(null);
            showNotice('Note introuvable sur cet appareil.');
          }
          return;
        }
      }
      try {
        const full = await getCanvas(id);
        if (openRequestRef.current !== requestId) return;
        const normalized = {
          ...full,
          elements: Array.isArray(full.elements) ? full.elements : [],
        };
        writeLocalCanvas(normalized);
        setCurrentCanvas(normalized);
      } catch {
        if (openRequestRef.current !== requestId) return;
        if (local) setCurrentCanvas(local);
        else {
          setCurrentCanvas(null);
          showNotice('Note introuvable sur cet appareil.');
        }
      }
    } finally {
      if (openRequestRef.current === requestId) setLoadingCanvas(false);
    }
  }, [isAuthenticated, showNotice]);

  // ?path=<documentPath>: find-or-create that document's canvas, then
  // swap the query for the canonical /notes/<id> URL.
  useEffect(() => {
    let cancelled = false;
    if (!route.documentPath || authStatus === 'loading') return undefined;
    void (async () => {
      const canvas = await getOrCreateCanvasForDocument(route.documentPath);
      if (cancelled || !canvas?.id) return;
      window.history.replaceState({}, '', `/notes/${encodeURIComponent(canvas.id)}`);
      setRoute({ id: canvas.id, documentPath: null });
      setCurrentCanvas({
        ...canvas,
        elements: Array.isArray(canvas.elements) ? canvas.elements : [],
      });
      void loadList();
    })();
    return () => { cancelled = true; };
  }, [authStatus, loadList, route.documentPath]);

  // Canonical /notes/<id> routes load their canvas when it changes.
  useEffect(() => {
    if (route.documentPath || !route.id) return undefined;
    if (currentCanvasRef.current && String(currentCanvasRef.current.id) === String(route.id)) {
      return undefined;
    }
    void openCanvasById(route.id);
    return undefined;
  }, [openCanvasById, route.documentPath, route.id]);

  const persistCanvas = useCallback(async (snapshot) => {
    if (!snapshot?.id) return;
    // Rendered PDF page data URLs are session-only: persisted canvases keep
    // pdf-page placeholders with src=null so page images never reach the
    // server payload, the queued upsert, or the local mirror.
    const strippedSnapshot = {
      ...snapshot,
      elements: stripPdfPageImages(Array.isArray(snapshot.elements) ? snapshot.elements : []),
    };
    try {
      const result = await saveCanvasSmart(strippedSnapshot, { isAuthenticated, userId });
      if (result?.queued) {
        setSaveState('local');
      } else {
        setSaveState('saved');
        const serverCanvas = result?.canvas;
        if (serverCanvas?.id) {
          // Adopt server metadata without clobbering newer local edits.
          setCurrentCanvas((previous) => (
            previous && String(previous.id) === String(snapshot.id)
              ? { ...serverCanvas, title: previous.title, elements: previous.elements }
              : previous
          ));
          setCanvases((previous) => previous.map((item) => (
            String(item.id) === String(snapshot.id)
              ? { ...item, title: serverCanvas.title ?? item.title, updatedAt: serverCanvas.updatedAt ?? item.updatedAt, local: false }
              : item
          )));
        }
      }
    } catch {
      // saveCanvasSmart already queues on server failure; this is a
      // last-resort guard so a surprise throw never loses the mirror.
      writeLocalCanvas(strippedSnapshot);
      setSaveState('local');
    }
  }, [isAuthenticated, userId]);

  const scheduleSave = useCallback((snapshot) => {
    setSaveState('pending');
    scheduledForRef.current = snapshot?.id ?? null;
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      scheduledForRef.current = null;
      void persistCanvas(snapshot);
    }, SAVE_DEBOUNCE_MS);
  }, [persistCanvas]);

  const applyCanvasSnapshot = useCallback((snapshot) => {
    currentCanvasRef.current = snapshot;
    setCurrentCanvas(snapshot);
    setCanvases((previous) => {
      const exists = previous.some((item) => String(item.id) === String(snapshot.id));
      if (!exists) return sortByUpdatedAtDesc([snapshot, ...previous]);
      return sortByUpdatedAtDesc(previous.map((item) => (
        String(item.id) === String(snapshot.id)
          ? { ...item, title: snapshot.title, updatedAt: snapshot.updatedAt }
          : item
      )));
    });
    scheduleSave(snapshot);
  }, [scheduleSave]);

  const currentCanvasId = currentCanvas?.id ?? null;
  const currentDocumentPath = currentCanvas?.documentPath || null;

  /**
   * Lazily load the pdf.js proxy for a document and cache the promise per
   * documentPath for the session. The pdfPages module is imported
   * dynamically so /notes without a document never pulls in pdf.js.
   * Failures are evicted from the cache so a later open can retry.
   */
  const loadPdfProxyCached = useCallback((documentPath) => {
    const cached = pdfProxyCacheRef.current.get(documentPath);
    if (cached) return cached;
    let promise;
    promise = (async () => {
      const pdfPages = await import('./pdfPages.js');
      const proxy = await pdfPages.loadPdfProxy(fileProxyUrl(documentPath), { isTauri: isTauriRuntime() });
      if (!proxy) {
        if (pdfProxyCacheRef.current.get(documentPath) === promise) {
          pdfProxyCacheRef.current.delete(documentPath);
        }
        return null;
      }
      return { pdfPages, proxy };
    })();
    pdfProxyCacheRef.current.set(documentPath, promise);
    promise.catch(() => {
      if (pdfProxyCacheRef.current.get(documentPath) === promise) {
        pdfProxyCacheRef.current.delete(documentPath);
      }
    });
    return promise;
  }, []);

  /**
   * Rendered page images are cached per document, not globally: the
   * pdfPages cache key is only pageIndex@scale, so sharing one Map across
   * documents would serve the previous PDF's pages after a document switch.
   */
  const pageImageCacheFor = useCallback((documentPath) => {
    let cache = pdfPageImageCacheRef.current.get(documentPath);
    if (!cache) {
      cache = new Map();
      pdfPageImageCacheRef.current.set(documentPath, cache);
    }
    return cache;
  }, []);

  /**
   * PDF-backed canvases: resolve the source revision (strong ETag first,
   * SHA-256 of the proxy bytes as fallback, mirroring DocumentWorkspace /
   * PreviewModal), merge the PDF page placeholders under the user's
   * elements once the proxy reports its page count, then import reader
   * annotations idempotently. Everything is best-effort and async: the
   * canvas stays fully editable before (and even if) the PDF never loads.
   * The effect is keyed by canvas id + documentPath (+ auth), never by the
   * elements array, so user edits do not retrigger it — but switching away
   * and back re-checks for new reader annotations, deduped by
   * sourceAnnotationId.
   */
  useEffect(() => {
    const contextKey = `${currentCanvasId ?? ''}|${currentDocumentPath ?? ''}`;
    if (pdfContextRef.current !== contextKey) {
      pdfContextRef.current = contextKey;
      setPdfPageLoaderState({ documentPath: '', loader: null });
      setPdfUnavailableFor({ canvasId: currentCanvasId, documentPath: currentDocumentPath || '', unavailable: false });
      setImportedBanner({ canvasId: currentCanvasId, documentPath: currentDocumentPath || '', count: 0 });
      setImportBannerDismissed(false);
    }
    if (!currentCanvasId || !currentDocumentPath || authStatus === 'loading') return undefined;

    let cancelled = false;
    const controller = new AbortController();
    const contextCanvasId = currentCanvasId;
    const contextDocumentPath = currentDocumentPath;
    const contextIsAuthenticated = isAuthenticated;

    void (async () => {
      // Start loading the proxy right away: it feeds both the SHA-256
      // fallback hash and the page layout below.
      const proxyPromise = loadPdfProxyCached(contextDocumentPath).catch(() => null);

      let identity = null;
      let revisionFailed = false;
      try {
        identity = await fetchPDFRevision(contextDocumentPath, controller.signal);
      } catch (error) {
        if (error?.name === 'AbortError') return;
        revisionFailed = true;
      }
      if (cancelled) return;

      const proxyInfo = await proxyPromise;
      if (cancelled) return;
      const proxy = proxyInfo?.proxy ?? null;
      const pdfPages = proxyInfo?.pdfPages ?? null;

      let sourceRevision = '';
      if (identity?.strategy === 'strong-etag') {
        sourceRevision = identity.revision || '';
      } else if (identity?.strategy === 'sha256' && proxy) {
        const maxHashBytes = Number(identity.maxHashBytes) || 64 * 1024 * 1024;
        if (Number(identity.size) > maxHashBytes) {
          revisionFailed = true;
        } else {
          try {
            sourceRevision = await hashPDFBytes(proxy, maxHashBytes);
          } catch {
            revisionFailed = true;
            sourceRevision = '';
          }
        }
      } else {
        revisionFailed = true;
      }
      if (!sourceRevision) revisionFailed = true;
      if (cancelled) return;

      setPdfUnavailableFor({
        canvasId: contextCanvasId,
        documentPath: contextDocumentPath,
        unavailable: !proxy || revisionFailed,
      });
      // Per spec, a failed revision (or PDF load) imports no pages: the
      // canvas remains fully usable and the subtle notice above explains
      // why no preview appears. Annotation import needs the revision too.
      if (!proxy || revisionFailed) return;

      const numPages = Number(proxy?.numPages);
      const pagesByIndex = Number.isFinite(numPages) && numPages > 0 ? layoutPdfPages(numPages) : [];
      if (pagesByIndex.length === 0) {
        setPdfUnavailableFor({ canvasId: contextCanvasId, documentPath: contextDocumentPath, unavailable: true });
      }
      if (proxy && typeof pdfPages?.renderPdfPageImage === 'function') {
        const pageImageCache = pageImageCacheFor(contextDocumentPath);
        setPdfPageLoaderState({
          documentPath: contextDocumentPath,
          loader: (pageIndex) => pdfPages.renderPdfPageImage(proxy, pageIndex, { cache: pageImageCache }),
        });
      }
      // Without a page layout there is nothing to merge or position
      // annotations against; any pdf-page elements already in the canvas
      // are left untouched rather than stripped on a transient failure.
      if (pagesByIndex.length === 0) return;

      let annotationItems = [];
      if (sourceRevision) {
        if (contextIsAuthenticated) {
          try {
            const payload = await listPDFAnnotations(contextDocumentPath, sourceRevision, controller.signal);
            if (Array.isArray(payload?.items)) annotationItems.push(...payload.items);
          } catch (error) {
            if (cancelled || error?.name === 'AbortError') return;
            // Pages stay usable; the server list is retried on next open.
          }
        }
        if (cancelled) return;
        // Queued guest creates (and authenticated users' still-queued
        // creates) import too, but only against a known revision: with an
        // empty identity pendingAnnotationItems would match nothing.
        try {
          const pending = pendingAnnotationItems(readPendingMutations(), {
            sourcePath: contextDocumentPath,
            annotationIdentity: sourceRevision,
            pdfMode: true,
          });
          if (Array.isArray(pending)) annotationItems.push(...pending);
        } catch {
          // An unreadable queue must not block the server items above.
        }
      }
      if (cancelled) return;

      // Merge against the latest snapshot so edits made while the PDF was
      // loading are preserved verbatim (user elements win).
      const latest = currentCanvasRef.current;
      if (!latest || String(latest.id) !== String(contextCanvasId) || latest.documentPath !== contextDocumentPath) return;
      const existing = Array.isArray(latest.elements) ? latest.elements : [];
      const userElements = existing.filter((element) => element?.type !== 'pdf-page');
      const existingSourceIds = new Set(userElements.map(sourceAnnotationIdOf).filter(Boolean));
      const seenAnnotationIds = new Set();
      const importedIds = new Set();
      const convertedElements = [];
      let convertedItemCount = 0;
      for (const item of annotationItems) {
        const rawAnnotationId = item?.id ?? item?.annotationId ?? item?.sourceAnnotationId;
        const annotationId = rawAnnotationId == null || rawAnnotationId === '' ? '' : String(rawAnnotationId);
        if (annotationId && (existingSourceIds.has(annotationId) || seenAnnotationIds.has(annotationId))) continue;
        if (annotationId) seenAnnotationIds.add(annotationId);
        let converted = [];
        try {
          converted = pdfAnnotationToElements(item, pagesByIndex) || [];
        } catch {
          converted = [];
        }
        if (!Array.isArray(converted) || converted.length === 0) continue;
        const fresh = converted.filter((element) => (
          element
          && typeof element === 'object'
          && element.type !== 'pdf-page'
          && !existingSourceIds.has(sourceAnnotationIdOf(element))
        ));
        if (fresh.length === 0) continue;
        convertedElements.push(...fresh);
        convertedItemCount += 1;
        if (annotationId) {
          importedIds.add(annotationId);
        } else {
          for (const element of fresh) {
            const sourceId = sourceAnnotationIdOf(element);
            if (sourceId) importedIds.add(sourceId);
          }
        }
      }

      const mergedElements = [...pagesByIndex, ...userElements, ...convertedElements];
      if (sameElements(existing, mergedElements)) return;
      const importedCount = importedIds.size > 0 ? importedIds.size : convertedItemCount;
      // Goes through the normal autosave path, which strips pdf-page
      // images before persisting (see persistCanvas).
      applyCanvasSnapshot({
        ...latest,
        elements: mergedElements,
        updatedAt: new Date().toISOString(),
      });
      if (importedCount > 0) {
        setImportedBanner({ canvasId: contextCanvasId, documentPath: contextDocumentPath, count: importedCount });
        setImportBannerDismissed(false);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [applyCanvasSnapshot, authStatus, currentCanvasId, currentDocumentPath, isAuthenticated, loadPdfProxyCached, pageImageCacheFor]);

  function handleElementsChange(nextElements) {
    const current = currentCanvasRef.current;
    if (!current) return;
    applyCanvasSnapshot({
      ...current,
      elements: nextElements,
      updatedAt: new Date().toISOString(),
    });
  }

  function handleTitleChange(title) {
    const current = currentCanvasRef.current;
    if (!current) return;
    applyCanvasSnapshot({ ...current, title, updatedAt: new Date().toISOString() });
  }

  async function handleCreate() {
    let canvas = null;
    if (isAuthenticated) {
      try {
        const created = await createCanvas({ title: '' });
        canvas = { ...created, elements: Array.isArray(created.elements) ? created.elements : [] };
        writeLocalCanvas(canvas);
      } catch {
        canvas = createLocalCanvas({ title: '' });
      }
    } else {
      canvas = createLocalCanvas({ title: '' });
    }
    setCanvases((previous) => sortByUpdatedAtDesc([canvas, ...previous]));
    setSaveState('idle');
    navigateToCanvas(canvas.id);
    setCurrentCanvas(canvas);
    currentCanvasRef.current = canvas;
  }

  function handleSelectCanvas(id) {
    setArmedDeleteId(null);
    if (route.id && String(route.id) === String(id)) return;
    navigateToCanvas(id);
  }

  async function handleDelete(item) {
    if (armedDeleteId !== item.id) {
      setArmedDeleteId(item.id);
      window.setTimeout(() => {
        setArmedDeleteId((current) => (current === item.id ? null : current));
      }, 3000);
      return;
    }
    setArmedDeleteId(null);
    // A pending debounced save for this canvas must not resurrect it.
    if (saveTimerRef.current && scheduledForRef.current != null && String(scheduledForRef.current) === String(item.id)) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      scheduledForRef.current = null;
    }
    // Drop any queued guest upsert for a canvas being deleted locally.
    for (const op of readPendingMutations()) {
      if (op.type === 'canvas.upsert' && String(op.payload?.canvas?.id) === String(item.id)) {
        removeMutation(op.id);
      }
    }
    if (isAuthenticated && !isLocalCanvasId(item.id)) {
      try {
        await deleteCanvas(item.id);
      } catch {
        // Server unavailable: the local deletion below still applies.
      }
    }
    deleteLocalCanvas(item.id);
    setCanvases((previous) => previous.filter((entry) => String(entry.id) !== String(item.id)));
    if (currentCanvasRef.current && String(currentCanvasRef.current.id) === String(item.id)) {
      setCurrentCanvas(null);
      currentCanvasRef.current = null;
      navigateToCanvas(null, { replace: true });
    }
  }

  const visibleCanvases = canvases.filter((item) => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return true;
    // Notes list only (the Documents tree stays unfiltered); document-
    // linked canvases also match on their documentPath so the list works
    // as a recent-documents history.
    return String(item.title || '').toLowerCase().includes(query)
      || String(item.documentPath || '').toLowerCase().includes(query);
  });

  const saveLabel = saveState === 'saved'
    ? 'Enregistré'
    : saveState === 'local'
      ? 'Sur cet appareil'
      : saveState === 'pending'
        ? 'En attente…'
        : '';

  const showPdfUnavailable = Boolean(
    currentCanvas?.documentPath
    && pdfUnavailableFor.unavailable
    && String(pdfUnavailableFor.canvasId) === String(currentCanvas.id)
    && pdfUnavailableFor.documentPath === currentCanvas.documentPath,
  );
  const importedCountForCurrent = (
    importedBanner.count > 0
    && String(importedBanner.canvasId) === String(currentCanvas?.id)
    && importedBanner.documentPath === currentCanvas?.documentPath
  ) ? importedBanner.count : 0;
  const loadPdfPageImageForCurrent = (
    currentCanvas?.documentPath
    && pdfPageLoaderState.documentPath === currentCanvas.documentPath
    && typeof pdfPageLoaderState.loader === 'function'
  ) ? pdfPageLoaderState.loader : null;

  function renderTreeItems(prefix, depth) {
    const entry = treeCache.get(prefix);
    if (!entry || entry.status === 'loading') {
      return (
        <p className="notes-tree-status" style={treeRowStyle(depth)} role="status">
          Chargement…
        </p>
      );
    }
    if (entry.status === 'error') {
      return (
        <div className="notes-tree-status is-error" style={treeRowStyle(depth)} role="alert">
          <span>Documents indisponibles pour le moment</span>
          <button
            type="button"
            className="notes-tree-retry"
            onClick={() => void loadTreePrefix(prefix, { force: true })}
          >
            Réessayer
          </button>
        </div>
      );
    }
    if (entry.items.length === 0) {
      return (
        <p className="notes-tree-status" style={treeRowStyle(depth)}>
          Aucun élément
        </p>
      );
    }
    return sortTreeItems(entry.items).map((item) => renderTreeItem(item, depth));
  }

  function renderTreeItem(item, depth) {
    const path = String(item.path || '');
    if (!path) return null;
    const name = item.name || documentBasename(path);
    const rowStyle = treeRowStyle(depth);

    if (item.type === 'directory') {
      const open = expandedFolders.has(path);
      return (
        <div key={path}>
          <div className="notes-tree-row" style={rowStyle}>
            <button
              type="button"
              className={`notes-tree-toggle${open ? ' is-open' : ''}`}
              aria-expanded={open}
              aria-label={`${open ? 'Replier' : 'Déplier'} ${name}`}
              onClick={() => toggleFolder(path)}
            >
              <FiChevronRight aria-hidden="true" />
            </button>
            <button
              type="button"
              className="notes-tree-folder"
              aria-expanded={open}
              title={path}
              onClick={() => toggleFolder(path)}
            >
              <FiFolder aria-hidden="true" />
              <span className="notes-tree-name">{name}</span>
            </button>
          </div>
          {open ? <div className="notes-tree-children">{renderTreeItems(path, depth + 1)}</div> : null}
        </div>
      );
    }

    const icon = <FileTypeIcon kind={item.kind || 'file'} size={16} />;
    const isPdf = getExtension(path) === 'pdf' || item.kind === 'pdf';
    if (isPdf) {
      return (
        <button
          key={path}
          type="button"
          className="notes-tree-row notes-tree-file"
          style={rowStyle}
          title={path}
          disabled={openingDocumentPath === path}
          onClick={() => void handleOpenDocumentCanvas(path)}
        >
          {icon}
          <span className="notes-tree-name">{name}</span>
        </button>
      );
    }
    if (canOpenStructuredReader(path)) {
      return (
        <a
          key={path}
          className="notes-tree-row notes-tree-file"
          style={rowStyle}
          title={path}
          href={`/read?path=${encodeURIComponent(path)}`}
        >
          {icon}
          <span className="notes-tree-name">{name}</span>
        </a>
      );
    }
    return (
      <div
        key={path}
        className="notes-tree-row notes-tree-file is-muted"
        style={rowStyle}
        title={path}
        aria-disabled="true"
      >
        {icon}
        <span className="notes-tree-name">{name}</span>
      </div>
    );
  }

  return (
    <div className="notes-app">
      <aside className="notes-sidebar">
        <div className="notes-sidebar-head">
          <h1>Mes notes</h1>
          <a className="notes-home-link" href="/" aria-label="Retour à l’accueil">
            <FiHome aria-hidden="true" />
          </a>
        </div>

        {!isAuthenticated && authStatus !== 'loading' ? (
          <p className="notes-guest-banner" role="note">
            Hors connexion / invité : notes gardées sur cet appareil, synchronisées après connexion.
          </p>
        ) : null}

        <label className="notes-search">
          <FiSearch aria-hidden="true" />
          <span className="sr-only">Rechercher une note</span>
          <input
            type="search"
            value={searchQuery}
            placeholder="Rechercher une note"
            onChange={(event) => setSearchQuery(event.target.value)}
          />
        </label>

        <button type="button" className="notes-new-button" onClick={() => void handleCreate()}>
          <FiPlus aria-hidden="true" /> Nouvelle note
        </button>

        <section className="notes-documents" aria-label="Documents">
          <h2 className="notes-sidebar-heading">
            <button
              type="button"
              className="notes-documents-toggle"
              aria-expanded={documentsExpanded}
              onClick={() => setDocumentsExpanded((previous) => !previous)}
            >
              <FiFolder aria-hidden="true" />
              <span>Documents</span>
              <FiChevronDown aria-hidden="true" className={documentsExpanded ? 'is-open' : ''} />
            </button>
          </h2>
          {documentsExpanded ? (
            <div className="notes-tree">{renderTreeItems('', 0)}</div>
          ) : null}
        </section>

        <h2 className="notes-sidebar-heading">Mes notes</h2>

        <ul className="notes-list">
          {visibleCanvases.map((item) => {
            const active = currentCanvas && String(currentCanvas.id) === String(item.id);
            const armed = armedDeleteId === item.id;
            return (
              <li key={item.id} className={`notes-item${active ? ' is-active' : ''}`}>
                <button
                  type="button"
                  className="notes-item-main"
                  aria-current={active ? 'true' : undefined}
                  onClick={() => handleSelectCanvas(item.id)}
                >
                  <span className="notes-item-title">{item.title || 'Sans titre'}</span>
                  <span className="notes-item-meta" title={item.documentPath || undefined}>
                    {formatDate(item.updatedAt)}
                    {item.local ? ' · Sur cet appareil' : ''}
                    {item.documentPath ? ` · ${documentBasename(item.documentPath)}` : ''}
                  </span>
                </button>
                {item.documentPath ? (
                  <a
                    className="notes-item-badge"
                    href={`/read?path=${encodeURIComponent(item.documentPath)}`}
                    title="Ouvrir le PDF associé"
                    aria-label={`Ouvrir le PDF associé à ${item.title || 'Sans titre'}`}
                    onClick={(event) => event.stopPropagation()}
                  >
                    <FiFileText aria-hidden="true" />
                  </a>
                ) : null}
                <button
                  type="button"
                  className={`notes-item-delete${armed ? ' is-armed' : ''}`}
                  aria-label={armed ? 'Confirmer la suppression' : 'Supprimer la note'}
                  title={armed ? 'Confirmer ?' : 'Supprimer'}
                  onClick={() => void handleDelete(item)}
                >
                  {armed ? <span>Confirmer ?</span> : <FiTrash2 aria-hidden="true" />}
                </button>
              </li>
            );
          })}
        </ul>
        {loadingList ? <p className="notes-list-status">Chargement…</p> : null}
      </aside>

      <main className="notes-main">
        {currentCanvas ? (
          <>
            <div className="notes-editor-head">
              <input
                className="notes-title-input"
                value={currentCanvas.title || ''}
                placeholder="Sans titre"
                aria-label="Titre de la note"
                onChange={(event) => handleTitleChange(event.target.value)}
              />
              {saveLabel ? (
                <span className="notes-save-status" role="status">{saveLabel}</span>
              ) : null}
              {currentCanvas.documentPath ? (
                <a
                  className="notes-doc-chip"
                  href={`/read?path=${encodeURIComponent(currentCanvas.documentPath)}`}
                >
                  <FiFileText aria-hidden="true" /> Ouvrir le PDF
                </a>
              ) : null}
            </div>
            {importedCountForCurrent > 0 && !importBannerDismissed ? (
              <p className="notes-notice" role="status">
                {`${importedCountForCurrent} annotation(s) du PDF importée(s) dans ce canvas`}
                <button
                  type="button"
                  className="notes-notice-dismiss"
                  aria-label="Fermer"
                  title="Fermer"
                  onClick={() => setImportBannerDismissed(true)}
                >
                  <FiX aria-hidden="true" />
                </button>
              </p>
            ) : null}
            {showPdfUnavailable ? (
              <p className="notes-notice" role="status">
                Aperçu PDF indisponible — tes éléments de notes restent modifiables.
              </p>
            ) : null}
            {notice ? (
              <p className="notes-notice" role="status">{notice}</p>
            ) : null}
            <CanvasWorkspace
              canvas={currentCanvas}
              onChange={handleElementsChange}
              onNotice={showNotice}
              loadPdfPageImage={loadPdfPageImageForCurrent || undefined}
              initialPdfPageIndex={route.page || 0}
            />
          </>
        ) : (
          <div className="notes-empty">
            {loadingCanvas || loadingList ? (
              <p>Chargement…</p>
            ) : canvases.length === 0 ? (
              <>
                <h2>Aucune note pour le moment</h2>
                <button type="button" className="notes-new-button" onClick={() => void handleCreate()}>
                  <FiPlus aria-hidden="true" /> Nouvelle note
                </button>
              </>
            ) : (
              <>
                <h2>Sélectionne une note dans la liste.</h2>
                <button type="button" className="notes-new-button" onClick={() => void handleCreate()}>
                  <FiPlus aria-hidden="true" /> Nouvelle note
                </button>
              </>
            )}
            {notice ? <p className="notes-notice" role="status">{notice}</p> : null}
          </div>
        )}
      </main>
    </div>
  );
}
