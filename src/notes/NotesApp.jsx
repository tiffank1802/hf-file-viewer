import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FiChevronDown, FiFileText, FiHome, FiMessageCircle, FiMoreHorizontal, FiPlus, FiSearch, FiTrash2, FiX } from 'react-icons/fi';
import { useAuth } from '../hooks/useAuth.js';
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
import { isTauriRuntime } from '../utils/runtime.js';
// Namespace import (not named) so this file still builds against a
// canvasModel that predates applyTemplate (parallel workstream): the
// template helpers below read it optionally and degrade to blank pages
// when it is absent.
import * as canvasModel from './canvasModel.js';
import CanvasWorkspace from './CanvasWorkspace.jsx';
import FloatingAssistant from './FloatingAssistant.jsx';

const { layoutPdfPages, pdfAnnotationToElements, stripPdfPageImages } = canvasModel;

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

// Resizable chrome (sidebar width, editor title-bar height), persisted.
const SIDEBAR_WIDTH_KEY = 'enise-notes-sidebar-width';
const HEAD_HEIGHT_KEY = 'enise-notes-head-height';
const SIDEBAR_MIN = 220;
const SIDEBAR_MAX = 520;
const HEAD_MIN = 44;
const HEAD_MAX = 160;

function readStoredSize(key, fallback, min, max) {
  try {
    const value = Number(window.localStorage.getItem(key));
    if (!Number.isFinite(value) || value < min || value > max) return fallback;
    return value;
  } catch {
    return fallback;
  }
}

/** Remember the current notes URL so the reader can offer a way back. */
function rememberReaderReturn() {
  try {
    window.sessionStorage.setItem('enise-reader-return', `${window.location.pathname}${window.location.search}`);
  } catch {
    // Storage unavailable: no return link, the reader still works.
  }
}

function storeSize(key, value) {
  try {
    window.localStorage.setItem(key, String(Math.round(value)));
  } catch {
    // Blocked storage: the size simply does not persist.
  }
}

const DEFAULT_SECTION = 'Notes';
const DEFAULT_BACKGROUND = 'dots';
const NOTES_SECTIONS_STORAGE_KEY = 'enise-notes-sections';

/** Page background choices (CanvasWorkspace `background` prop values). */
const BACKGROUND_CHOICES = [
  ['blank', 'Aucun'],
  ['dots', 'Points'],
  ['grid', 'Grille'],
  ['lines', 'Lignes'],
];

/** Template menu entries: [canvasModel template kind, French label]. */
const TEMPLATE_CHOICES = [
  ['lined', 'Page lignée'],
  ['cornell', 'Cornell'],
  ['meeting', 'Réunion'],
  ['blank', 'Page blanche'],
];

/** Direct template shortcuts shown in the empty state. */
const EMPTY_STATE_TEMPLATE_CHOICES = [
  ['lined', 'Lignée'],
  ['cornell', 'Cornell'],
  ['meeting', 'Réunion'],
];

/**
 * Section label for a canvas: a missing/blank section and any casing of
 * the default fall back to the canonical 'Notes' tab, so server values
 * like 'notes' never produce a duplicate tab.
 */
function canonicalSection(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.toLowerCase() === DEFAULT_SECTION.toLowerCase()) return DEFAULT_SECTION;
  return name;
}

/**
 * Empty sections created in-session (no canvas in them yet) persist only
 * as a plain name list; sections that carry canvases are derived from
 * the canvases list itself, so this list is just the union's extra part.
 */
function loadKnownSections() {
  try {
    const raw = window.localStorage.getItem(NOTES_SECTIONS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    const names = [];
    for (const entry of parsed) {
      if (typeof entry !== 'string') continue;
      const name = entry.trim().slice(0, 60);
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(name);
      if (names.length >= 100) break;
    }
    return names;
  } catch {
    // Blocked/unavailable storage: known sections simply stay in-session.
    return [];
  }
}

let templateIdCounter = 0;

/** Unique element id handed to canvasModel templates as idFactory. */
function makeTemplateElementId() {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
    try {
      return cryptoObject.randomUUID();
    } catch {
      // Fall through to the timestamp/counter fallback below.
    }
  }
  templateIdCounter += 1;
  return `el-${Date.now().toString(36)}-${templateIdCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Elements for a template kind, or [] for a blank page / a canvasModel
 * without applyTemplate yet (parallel workstream): template creation
 * then degrades to a plain blank canvas instead of failing.
 */
function templateElementsFor(kind) {
  if (!kind || kind === 'blank') return [];
  const applyTemplate = canvasModel.applyTemplate;
  if (typeof applyTemplate !== 'function') return [];
  try {
    const elements = applyTemplate(kind, { idFactory: makeTemplateElementId });
    return Array.isArray(elements) ? elements : [];
  } catch {
    return [];
  }
}

/** Basename of a bucket path, for document-linked canvas subtitles. */
function documentBasename(path) {
  return String(path || '').split('/').filter(Boolean).at(-1) || String(path || '');
}

/**
 * ?page= deep links (/notes?path=<doc>&page=<n>) thread into
 * CanvasWorkspace via initialPdfPageIndex (1-based; the workspace
 * centers that page once the pdf-page layout exists).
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
  // PDF integration state, all keyed by canvas/document so a stale result
  // from a previous canvas can never render under a newly opened one.
  const [pdfPageLoaderState, setPdfPageLoaderState] = useState({ documentPath: '', loader: null });
  const [pdfUnavailableFor, setPdfUnavailableFor] = useState({ canvasId: null, documentPath: '', unavailable: false });
  // Revision resolved for the current canvas's PDF pages (see the PDF
  // integration effect below): the floating assistant scopes its chat to
  // the linked document with this revision when it is known.
  const [pdfRevisionState, setPdfRevisionState] = useState({ canvasId: null, documentPath: '', revision: '' });
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [importedBanner, setImportedBanner] = useState({ canvasId: null, documentPath: '', count: 0 });
  const [importBannerDismissed, setImportBannerDismissed] = useState(false);
  const [notesMenuOpen, setNotesMenuOpen] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(() => readStoredSize(SIDEBAR_WIDTH_KEY, 280, SIDEBAR_MIN, SIDEBAR_MAX));
  const [headHeight, setHeadHeight] = useState(() => readStoredSize(HEAD_HEIGHT_KEY, HEAD_MIN, HEAD_MIN, HEAD_MAX));

  // Pointer-driven resize for the notes sidebar (vertical) and the editor
  // title bar (horizontal), clamped and persisted on pointerup.
  const beginResize = (event, { axis, start, min, max, apply, persist }) => {
    event.preventDefault();
    const startCoord = axis === 'x' ? event.clientX : event.clientY;
    const startValue = start;
    const target = event.currentTarget;
    target.setPointerCapture?.(event.pointerId);
    // Track the latest value locally: state inside this closure is stale
    // by the time pointerup persists it.
    let latest = startValue;
    const onMove = (moveEvent) => {
      const delta = (axis === 'x' ? moveEvent.clientX : moveEvent.clientY) - startCoord;
      latest = Math.min(max, Math.max(min, startValue + delta));
      apply(latest);
    };
    const onUp = () => {
      target.releasePointerCapture?.(event.pointerId);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      persist(latest);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const beginSidebarResize = (event) => beginResize(event, {
    axis: 'x',
    start: sidebarWidth,
    min: SIDEBAR_MIN,
    max: SIDEBAR_MAX,
    apply: setSidebarWidth,
    persist: (value) => storeSize(SIDEBAR_WIDTH_KEY, value),
  });

  const beginHeadResize = (event) => beginResize(event, {
    axis: 'y',
    start: headHeight,
    min: HEAD_MIN,
    max: HEAD_MAX,
    apply: setHeadHeight,
    persist: (value) => storeSize(HEAD_HEIGHT_KEY, value),
  });
  const [notesMenuDeleteArmed, setNotesMenuDeleteArmed] = useState(false);
  const notesMenuRef = useRef(null);
  // Sections (OneNote-style tabs): knownSections holds names created
  // locally that may carry no canvas yet; the full tab list is derived
  // below from canvases ∪ knownSections. newSectionDraft is null when
  // the inline input is hidden, otherwise its current text (mirrored
  // into a ref so Enter/Escape can settle it synchronously before the
  // blur commit fires).
  const [knownSections, setKnownSections] = useState(loadKnownSections);
  const [activeSection, setActiveSection] = useState(DEFAULT_SECTION);
  const [newSectionDraft, setNewSectionDraft] = useState(null);
  const [templateMenuOpen, setTemplateMenuOpen] = useState(false);
  const newSectionDraftRef = useRef(null);
  const templateMenuRef = useRef(null);

  useEffect(() => {
    if (!notesMenuOpen) return undefined;
    const onPointerDown = (event) => {
      if (!notesMenuRef.current?.contains(event.target)) {
        setNotesMenuOpen(false);
        setNotesMenuDeleteArmed(false);
      }
    };
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setNotesMenuOpen(false);
      setNotesMenuDeleteArmed(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [notesMenuOpen]);

  // Same outside-click / Escape pattern as the note menu above.
  useEffect(() => {
    if (!templateMenuOpen) return undefined;
    const onPointerDown = (event) => {
      if (!templateMenuRef.current?.contains(event.target)) {
        setTemplateMenuOpen(false);
      }
    };
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setTemplateMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [templateMenuOpen]);

  useEffect(() => {
    setNotesMenuOpen(false);
    setNotesMenuDeleteArmed(false);
    setTemplateMenuOpen(false);
    setAssistantOpen(false);
  }, [currentCanvas?.id]);

  useEffect(() => {
    try {
      window.localStorage.setItem(NOTES_SECTIONS_STORAGE_KEY, JSON.stringify(knownSections));
    } catch {
      // Blocked/unavailable storage: known sections stay in-session only.
    }
  }, [knownSections]);

  /**
   * Tab list: 'Notes' always first, then canvas-carrying sections by
   * most recent updatedAt desc, then locally-known empty sections in
   * creation order. Canvas sections dedupe exactly (server casing is
   * preserved); known names dedupe case-insensitively against the tabs
   * already present.
   */
  const sections = useMemo(() => {
    const latestBySection = new Map();
    for (const item of canvases) {
      const name = canonicalSection(item.section);
      const at = Date.parse(item.updatedAt) || 0;
      if (at > (latestBySection.get(name) || 0)) latestBySection.set(name, at);
      else if (!latestBySection.has(name)) latestBySection.set(name, at);
    }
    const derived = [...latestBySection.entries()]
      .filter(([name]) => name !== DEFAULT_SECTION)
      .sort((a, b) => b[1] - a[1])
      .map(([name]) => name);
    const union = [DEFAULT_SECTION, ...derived];
    for (const name of knownSections) {
      const canonical = canonicalSection(name);
      if (!union.some((section) => section.toLowerCase() === canonical.toLowerCase())) {
        union.push(canonical);
      }
    }
    return union;
  }, [canvases, knownSections]);

  const effectiveActiveSection = sections.includes(activeSection) ? activeSection : DEFAULT_SECTION;

  function setNewSectionDraftValue(value) {
    newSectionDraftRef.current = value;
    setNewSectionDraft(value);
  }

  /**
   * Commit the inline new-section input (Enter or blur): trimmed,
   * non-empty and at most 60 chars; a case-insensitive duplicate just
   * activates the existing tab instead of creating a second one.
   */
  function commitNewSection() {
    const raw = newSectionDraftRef.current;
    if (raw == null) return;
    setNewSectionDraftValue(null);
    const name = String(raw).trim().slice(0, 60);
    if (!name) return;
    const existing = sections.find((section) => section.toLowerCase() === name.toLowerCase());
    if (existing) {
      setActiveSection(existing);
      return;
    }
    setKnownSections((previous) => (
      previous.some((section) => section.toLowerCase() === name.toLowerCase())
        ? previous
        : [...previous, name]
    ));
    setActiveSection(name);
  }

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
            ? {
              ...detail.canvas,
              title: previous.title ?? detail.canvas.title,
              elements: previous.elements ?? detail.canvas.elements,
              // A remapped server canvas may not echo section/background
              // yet: keep the values the local snapshot already carried.
              section: previous.section ?? detail.canvas.section,
              background: previous.background ?? detail.canvas.background,
            }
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
   * PDF row click: open (find-or-create) the document's canvas. Server
   * canvases navigate to their canonical /notes/<id> URL carrying the
   * documentPath so the ?path effect resolves them; local-* canvases and
   * any lookup failure go through /notes?path=<doc> instead, which the
   * existing find-or-create flow knows how to canonicalize.
   */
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
              ? {
                ...serverCanvas,
                title: previous.title,
                elements: previous.elements,
                // The snapshot is authoritative for these fields: older
                // servers/canvas APIs may not echo them back yet.
                section: snapshot.section ?? serverCanvas.section,
                background: snapshot.background ?? serverCanvas.background,
              }
              : previous
          ));
          setCanvases((previous) => previous.map((item) => (
            String(item.id) === String(snapshot.id)
              ? {
                ...item,
                title: serverCanvas.title ?? item.title,
                updatedAt: serverCanvas.updatedAt ?? item.updatedAt,
                section: snapshot.section ?? serverCanvas.section ?? item.section,
                background: snapshot.background ?? serverCanvas.background ?? item.background,
                local: false,
              }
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
          ? {
            ...item,
            title: snapshot.title,
            updatedAt: snapshot.updatedAt,
            // Snapshots spread the full canvas, so section/background ride
            // along on every autosave; mirror them into the list row too.
            section: snapshot.section ?? item.section,
            background: snapshot.background ?? item.background,
          }
          : item
      )));
    });
    scheduleSave(snapshot);
  }, [scheduleSave]);

  const currentCanvasId = currentCanvas?.id ?? null;
  const currentDocumentPath = currentCanvas?.documentPath || null;

  // Opening a canvas (list click, deep link, ?path=) activates its
  // section tab. Keyed by canvas id only: manually switching tabs while
  // a canvas stays open must not bounce back, and moving the open
  // canvas to another section sets the tab explicitly in that handler.
  useEffect(() => {
    if (!currentCanvasId) return;
    setActiveSection(canonicalSection(currentCanvasRef.current?.section));
  }, [currentCanvasId]);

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
      setPdfRevisionState({ canvasId: currentCanvasId, documentPath: currentDocumentPath || '', revision: '' });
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
      setPdfRevisionState({
        canvasId: contextCanvasId,
        documentPath: contextDocumentPath,
        revision: sourceRevision || '',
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

  /**
   * Move the open canvas to another section. Goes through persistCanvas
   * (which saves a PDF-stripped copy via saveCanvasSmart carrying the
   * section field) rather than a bare saveCanvasSmart call, so loaded
   * pdf-page images never reach the payload.
   */
  async function handleSectionChange(section) {
    const current = currentCanvasRef.current;
    if (!current) return;
    const nextSection = canonicalSection(section);
    const snapshot = { ...current, section: nextSection, updatedAt: new Date().toISOString() };
    currentCanvasRef.current = snapshot;
    setCurrentCanvas(snapshot);
    setCanvases((previous) => previous.map((item) => (
      String(item.id) === String(snapshot.id)
        ? { ...item, section: nextSection, updatedAt: snapshot.updatedAt }
        : item
    )));
    setActiveSection(nextSection);
    setSaveState('pending');
    await persistCanvas(snapshot);
  }

  /** Page background choice from the note menu; persisted like a move. */
  async function handleBackgroundChange(background) {
    const current = currentCanvasRef.current;
    if (!current) return;
    const snapshot = { ...current, background, updatedAt: new Date().toISOString() };
    currentCanvasRef.current = snapshot;
    setCurrentCanvas(snapshot);
    setCanvases((previous) => previous.map((item) => (
      String(item.id) === String(snapshot.id)
        ? { ...item, background, updatedAt: snapshot.updatedAt }
        : item
    )));
    setSaveState('pending');
    await persistCanvas(snapshot);
  }

  /**
   * Create a canvas in the active section, optionally from a template
   * kind ('blank' from the main button; see TEMPLATE_CHOICES). The
   * section/background are passed to createCanvas and stamped onto the
   * returned object (and thus the local mirror) unconditionally:
   * current canvasesApi generations ignore them on create (parallel
   * workstream adds them), and the requested values — already canonical
   * tab names — are authoritative for a brand-new canvas either way.
   * Template elements replace the new canvas's elements and are saved
   * immediately through the normal persist path.
   */
  async function handleCreate(templateKind = 'blank') {
    const section = effectiveActiveSection;
    const templateElements = templateElementsFor(templateKind);
    let canvas = null;
    if (isAuthenticated) {
      try {
        const created = await createCanvas({ title: '', section, background: DEFAULT_BACKGROUND });
        canvas = {
          ...created,
          section,
          background: DEFAULT_BACKGROUND,
          elements: Array.isArray(created.elements) && created.elements.length > 0
            ? created.elements
            : templateElements,
        };
        writeLocalCanvas(canvas);
      } catch {
        canvas = { ...createLocalCanvas({ title: '' }), section, background: DEFAULT_BACKGROUND, elements: templateElements };
        writeLocalCanvas(canvas);
      }
    } else {
      canvas = { ...createLocalCanvas({ title: '' }), section, background: DEFAULT_BACKGROUND, elements: templateElements };
      writeLocalCanvas(canvas);
    }
    setCanvases((previous) => sortByUpdatedAtDesc([canvas, ...previous]));
    setSaveState('idle');
    navigateToCanvas(canvas.id);
    setCurrentCanvas(canvas);
    currentCanvasRef.current = canvas;
    if (templateElements.length > 0) {
      void persistCanvas({ ...canvas, elements: templateElements, updatedAt: new Date().toISOString() });
    }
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

  const sectionCanvases = canvases.filter((item) => canonicalSection(item.section) === effectiveActiveSection);
  const sectionCounts = new Map();
  for (const item of canvases) {
    const name = canonicalSection(item.section);
    sectionCounts.set(name, (sectionCounts.get(name) || 0) + 1);
  }

  const visibleCanvases = sectionCanvases.filter((item) => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return true;
    // Within the active section: match title and documentPath (so the
    // list doubles as a recent-documents history), plus tags when a
    // canvas summary ever carries them. Summaries have no elements, so
    // note bodies stay out of search by construction.
    return String(item.title || '').toLowerCase().includes(query)
      || String(item.documentPath || '').toLowerCase().includes(query)
      || String(item.tags || '').toLowerCase().includes(query);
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
  const currentSourceRevision = (
    currentCanvas?.documentPath
    && pdfRevisionState.documentPath === currentCanvas.documentPath
    && String(pdfRevisionState.canvasId) === String(currentCanvas.id)
  ) ? (pdfRevisionState.revision || '') : '';
  const currentSection = canonicalSection(currentCanvas?.section);
  // A canvas opened by deep link may not be in the canvases list yet:
  // offer its own section as an extra option so the select never shows
  // a value with no matching option.
  const sectionOptions = currentCanvas && !sections.includes(currentSection)
    ? [...sections, currentSection]
    : sections;
  const currentBackground = currentCanvas?.background || DEFAULT_BACKGROUND;

  return (
    <div className="notes-app">
      <aside
        className="notes-sidebar"
        style={{ width: sidebarWidth, flexBasis: sidebarWidth }}
      >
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

        <div className="notes-menu-wrap" ref={templateMenuRef}>
          <button type="button" className="notes-new-button" onClick={() => void handleCreate()}>
            <FiPlus aria-hidden="true" /> Nouvelle note
          </button>
          <button
            type="button"
            className="notes-new-button notes-new-chevron"
            aria-label="Nouvelle note depuis un modèle"
            aria-haspopup="menu"
            aria-expanded={templateMenuOpen}
            onClick={() => setTemplateMenuOpen((open) => !open)}
          >
            <FiChevronDown aria-hidden="true" />
          </button>
          {templateMenuOpen ? (
            <div className="notes-template-menu" role="menu" aria-label="Modèles de note">
              {TEMPLATE_CHOICES.map(([kind, label]) => (
                <button
                  key={kind}
                  type="button"
                  role="menuitem"
                  className="notes-template-item"
                  onClick={() => {
                    setTemplateMenuOpen(false);
                    void handleCreate(kind);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : null}
        </div>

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
                    onClick={(event) => {
                      event.stopPropagation();
                      rememberReaderReturn();
                    }}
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
        <div
          className="notes-sidebar-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label="Redimensionner la liste des notes"
          title="Glisser pour redimensionner"
          onPointerDown={beginSidebarResize}
        />
      </aside>

      <nav className="notes-sections" aria-label="Sections">
        {sections.map((section) => {
          const isActive = section === effectiveActiveSection;
          return (
            <button
              key={section}
              type="button"
              className={`notes-section-tab${isActive ? ' is-active' : ''}`}
              aria-current={isActive ? 'true' : undefined}
              onClick={() => setActiveSection(section)}
            >
              {`${section} (${sectionCounts.get(section) || 0})`}
            </button>
          );
        })}
        {newSectionDraft !== null ? (
          <input
            className="notes-section-input"
            type="text"
            value={newSectionDraft}
            placeholder="Nom de la section"
            aria-label="Nom de la nouvelle section"
            maxLength={60}
            autoFocus
            onChange={(event) => setNewSectionDraftValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                commitNewSection();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setNewSectionDraftValue(null);
              }
            }}
            onBlur={() => commitNewSection()}
          />
        ) : (
          <button
            type="button"
            className="notes-section-new"
            aria-label="Nouvelle section"
            title="Nouvelle section"
            onClick={() => setNewSectionDraftValue('')}
          >
            <FiPlus aria-hidden="true" />
          </button>
        )}
      </nav>

      <main className="notes-main">
        {currentCanvas ? (
          <>
            <div className="notes-editor-head" style={{ minHeight: headHeight }}>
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
              <select
                className="notes-section-select"
                aria-label="Section de la note"
                value={currentSection}
                onChange={(event) => void handleSectionChange(event.target.value)}
              >
                {sectionOptions.map((section) => (
                  <option key={section} value={section}>{section}</option>
                ))}
              </select>
              <div className="notes-menu-wrap" ref={notesMenuRef}>
                <button
                  type="button"
                  className="notes-menu-toggle"
                  aria-haspopup="true"
                  aria-expanded={notesMenuOpen}
                  aria-label="Menu de la note"
                  onClick={() => {
                    setNotesMenuOpen((open) => !open);
                    setNotesMenuDeleteArmed(false);
                  }}
                >
                  <FiMoreHorizontal aria-hidden="true" /><span>Menu</span>
                </button>
                {notesMenuOpen ? (
                  <div className="notes-menu" aria-label="Menu de la note">
                    <div>
                      <span>Fond de page</span>
                      {BACKGROUND_CHOICES.map(([value, label]) => (
                        <button
                          key={value}
                          type="button"
                          className="notes-bg-choice"
                          aria-pressed={currentBackground === value}
                          onClick={() => void handleBackgroundChange(value)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    {currentCanvas.documentPath ? (
                      <a
                        className="notes-menu-canvas"
                        href={`/read?path=${encodeURIComponent(currentCanvas.documentPath)}`}
                        onClick={() => rememberReaderReturn()}
                      >
                        <FiFileText aria-hidden="true" /> Ouvrir le PDF
                      </a>
                    ) : null}
                    <button
                      type="button"
                      className="notes-menu-item is-danger"
                      onClick={() => {
                        if (!notesMenuDeleteArmed) {
                          setNotesMenuDeleteArmed(true);
                          return;
                        }
                        setNotesMenuDeleteArmed(false);
                        setNotesMenuOpen(false);
                        void handleDelete(currentCanvas);
                      }}
                    >
                      {notesMenuDeleteArmed ? (
                        <><FiTrash2 aria-hidden="true" /> Confirmer la suppression ?</>
                      ) : (
                        <><FiTrash2 aria-hidden="true" /> Supprimer la note</>
                      )}
                    </button>
                  </div>
                ) : null}
              </div>
              <div
                className="notes-head-resize"
                role="separator"
                aria-orientation="horizontal"
                aria-label="Redimensionner la barre de titre"
                title="Glisser pour redimensionner"
                onPointerDown={beginHeadResize}
              />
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
              background={currentBackground}
              onChange={handleElementsChange}
              onNotice={showNotice}
              loadPdfPageImage={loadPdfPageImageForCurrent || undefined}
              initialPdfPageIndex={route.page || 0}
            />
            <FloatingAssistant
              open={assistantOpen}
              onClose={() => setAssistantOpen(false)}
              documentPath={currentCanvas.documentPath || ''}
              sourceRevision={currentSourceRevision}
              canvasId={currentCanvas.id}
              canvasTitle={currentCanvas.title || ''}
              authenticated={isAuthenticated}
            />
            <button
              type="button"
              className="notes-assistant-fab"
              aria-label="Ouvrir l’assistant"
              aria-expanded={assistantOpen}
              onClick={() => setAssistantOpen((value) => !value)}
            >
              <FiMessageCircle aria-hidden="true" />
            </button>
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
            {!loadingCanvas && !loadingList && sectionCanvases.length === 0 ? (
              <div className="notes-templates-row">
                <span>Commencer avec un modèle :</span>
                {EMPTY_STATE_TEMPLATE_CHOICES.map(([kind, label]) => (
                  <button
                    key={kind}
                    type="button"
                    className="notes-template-item"
                    onClick={() => void handleCreate(kind)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : null}
            {notice ? <p className="notes-notice" role="status">{notice}</p> : null}
          </div>
        )}
      </main>
    </div>
  );
}
