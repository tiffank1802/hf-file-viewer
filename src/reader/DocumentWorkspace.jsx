import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  FiFileText,
  FiRefreshCw,
  FiWifiOff,
  FiX,
} from 'react-icons/fi';
import { hashPDFBytes, pdfReaderUrl } from '../services/reader';
import { getOrCreateCanvasForDocument } from '../services/canvasesApi.js';
import { emitRecoEvent } from '../services/recommendationsApi';
import { normalizeBucketItem } from '../utils/files';
import { exportPDFAnnotations, geometryLabel } from './pdfGeometry';
import AnnotationComposer from './AnnotationComposer';
import PdfReader from './PdfReader';
import ReaderAssistant from './ReaderAssistant';
import ReaderHeader from './ReaderHeader';
import ReaderSidebar from './ReaderSidebar';
import { buildStructuredSelectionAnchor } from './selectionAnchor.js';
import { emitReaderMetric, readerViewport } from './readerMetrics';
import StructuredReader from './structured/StructuredReader';
import { usePdfTextIndex } from './usePdfTextIndex';
import { pdfPageContext, pdfPageText, searchPDFIndex } from './pdfTextIndex';
import { deriveSaveStatus } from './saveStatus';
import { useReaderAnnotations } from './useReaderAnnotations';
import { useReaderSession } from './useReaderSession';
import { useReaderSource } from './useReaderSource';
import { useSelectionCapture } from './useSelectionCapture';

const ACTIONS = [
  { label: 'Expliquer', intent: 'explain-selection', question: 'Explique clairement ce passage, son rôle dans la section et les prérequis nécessaires.' },
  { label: 'Simplifier', intent: 'explain-selection', question: 'Reformule ce passage simplement sans perdre les termes techniques importants.' },
  { label: 'Traduire', intent: 'translate-selection', question: 'Traduis ce passage en français s’il est dans une autre langue, sinon en anglais.' },
];

export default function DocumentWorkspace({
  file,
  initialPage = 1,
  authenticated = false,
  onRequireAuth,
  onClose,
  onReturnToCanvas,
}) {
  const documentFile = normalizeBucketItem(file || {});
  const initial = Math.max(1, Number(initialPage) || 1);
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine !== false);
  const [mobile, setMobile] = useState(isMobileReader);
  const [zoom, setZoom] = useState(() => (isMobileReader() ? 0.68 : 1.15));
  const pdfMode = documentFile.kind === 'pdf';
  const viewMode = pdfMode ? 'pdf' : 'structured';
  const [sidebarOpen, setSidebarOpen] = useState(() => typeof window === 'undefined' || window.innerWidth > 1100);
  const [sidebarTab, setSidebarTab] = useState(() => pdfMode ? 'annotations' : 'outline');
  const [assistantOpen, setAssistantOpen] = useState(() => !isMobileReader());
  const [noteSelection, setNoteSelection] = useState(null);
  const [geometryMode, setGeometryMode] = useState('');
  const [aiMenuOpen, setAiMenuOpen] = useState(false);
  const [pdfDocument, setPdfDocument] = useState(null);
  const [pdfTargetPage, setPdfTargetPage] = useState(initial);
  const [pageCount, setPageCount] = useState(0);
  const [pdfHash, setPdfHash] = useState('');
  const [pdfHashError, setPdfHashError] = useState('');
  const [selectionError, setSelectionError] = useState('');
  const [selectionUi, setSelectionUi] = useState(null);
  const pdfRef = useRef(null);
  const structuredRef = useRef(null);
  const selectionToolbarRef = useRef(null);
  const recoOpenedPathRef = useRef('');
  const recoProgressRef = useRef({ path: '', at: 0 });
  const annotateInFlightRef = useRef(false);
  const [sourceRevisionHint, setSourceRevisionHint] = useState('');
  const source = useReaderSource({
    sourcePath: documentFile.path,
    kind: documentFile.kind,
    setPageCount,
    sourceRevision: sourceRevisionHint,
  });
  const { metadata, metadataError, pdfIdentity, retryMetadataIfFailed } = source;
  const [session, sessionActions] = useReaderSession({ sourcePath: documentFile.path, mode: viewMode });
  const structuredReady = metadata?.status === 'structured-ready';
  const pdfUrl = pdfReaderUrl(documentFile.path, pdfIdentity.revision);
  const currentPdf = pdfDocument?.url === pdfUrl ? pdfDocument.pdf : null;
  const pdfRevision = currentPdf
    ? (pdfIdentity.strategy === 'strong-etag' ? pdfIdentity.revision : pdfIdentity.strategy === 'sha256' ? pdfHash : '')
    : '';
  const ready = pdfMode ? Boolean(pdfRevision) : structuredReady;
  useEffect(() => { setSourceRevisionHint(pdfRevision); }, [pdfRevision]);
  const readerMetadata = pdfMode && (!pdfRevision || metadata?.sourcePath !== documentFile.path || metadata?.sourceRevision !== pdfRevision) ? null : metadata;
  const outlineItems = (readerMetadata?.outline || []).filter((item) => !pdfMode || (item.page > 0 && item.page <= pageCount));
  const pdfIndex = usePdfTextIndex(pdfMode ? currentPdf : null, pdfRevision);

  const annotations = useReaderAnnotations({
    sourcePath: documentFile.path,
    artifactId: metadata?.artifactId || '',
    sourceRevision: pdfRevision,
    pdfMode,
    ready,
    authenticated,
    onRequireAuth,
  });
  const derivedSaveStatus = deriveSaveStatus({
    authenticated,
    saving: annotations.saving,
    error: annotations.error,
    pendingCount: annotations.pendingCount,
    lastSavedAt: annotations.lastSavedAt,
  });
  const saveStatus = derivedSaveStatus.kind === 'saved' && typeof annotations.lastSavedAt === 'number'
    ? { ...derivedSaveStatus, title: `Enregistré à ${new Date(annotations.lastSavedAt).toLocaleTimeString('fr-FR')}` }
    : derivedSaveStatus;
  const activeAnnotations = useMemo(() => annotations.items
    .filter((item) => item.status === 'active' && (pdfMode
      ? item.sourceRevision === pdfRevision && !item.legacy
      : item.artifactId === metadata?.artifactId)), [annotations.items, metadata?.artifactId, pdfMode, pdfRevision]);
  const annotationHighlights = useMemo(() => activeAnnotations
    .map((item) => ({
      annotationId: item.id,
      page: Number(item.page || item.anchor?.page) || 1,
      blockId: item.blockId || item.anchor?.blockId || '',
      rects: item.anchor?.rects || [],
      segments: item.anchor?.segments || [],
      geometry: item.anchor?.geometry,
      kind: 'annotation',
      color: item.color || 'yellow',
    })), [activeAnnotations]);
  const activeAnchor = session.activeAnchor;
  const activeCitation = session.activeCitation;
  const sessionHighlights = useMemo(() => {
    const items = [];
    if (activeAnchor) {
      items.push(activeAnchor.schemaVersion === 'pdf-anchor/v1'
        ? { page: activeAnchor.page, segments: activeAnchor.segments, kind: 'selection' }
        : { page: activeAnchor.page || 0, rects: activeAnchor.rects || [], blockId: activeAnchor.blockId, kind: 'selection' });
    }
    if (activeCitation) items.push({
      ...activeCitation,
      kind: 'citation',
      transient: activeCitation.source === 'stream',
    });
    return items;
  }, [activeAnchor, activeCitation]);
  const visibleHighlights = useMemo(
    () => [...annotationHighlights, ...sessionHighlights],
    [annotationHighlights, sessionHighlights],
  );
  const structuredHighlightBlock = activeCitation?.blockId || activeAnchor?.blockId || '';

  const onSelect = useCallback((captured) => {
    if (!captured) {
      sessionActions.clearAnchor();
      setSelectionUi(null);
      return;
    }
    sessionActions.select(captured.anchor);
    setSelectionUi({ position: captured.position, focusToolbar: captured.focusToolbar });
  }, [sessionActions, setSelectionUi]);
  const selectionCapture = useSelectionCapture({
    mode: viewMode,
    pdfRevision,
    pdfRef,
    pdfIndexPages: pdfIndex.pages,
    onSelect,
    onPage: sessionActions.setPage,
  });
  const invalidateCapture = selectionCapture.invalidate;

  // A resolved revision (or artifact) is an event on the session: with an
  // active target it produces an explicit "to verify" state, not a silent drop.
  useEffect(() => {
    sessionActions.setRevision(pdfMode ? pdfRevision : '', pdfMode ? '' : (metadata?.artifactId || ''));
  }, [pdfMode, pdfRevision, metadata?.artifactId, sessionActions]);

  useEffect(() => {
    invalidateCapture();
  }, [documentFile.path, pdfRevision, viewMode, zoom, invalidateCapture]);

  useEffect(() => {
    document.body.classList.add('reader-open');
    emitReaderMetric('open', { kind: documentFile.kind, viewport: readerViewport() });
    return () => document.body.classList.remove('reader-open');
  }, [documentFile.kind]);

  // Recommendation signals: bounded metadata only, never document content.
  useEffect(() => {
    if (!documentFile.path || recoOpenedPathRef.current === documentFile.path) return;
    recoOpenedPathRef.current = documentFile.path;
    emitRecoEvent({ type: 'doc_open', filePath: documentFile.path, kind: documentFile.kind }, { authenticated });
  }, [documentFile.path, documentFile.kind, authenticated]);

  useEffect(() => {
    const path = documentFile.path;
    const page = session.activePage;
    if (!path || !page) return;
    const now = Date.now();
    if (recoProgressRef.current.path === path && now - recoProgressRef.current.at < 30_000) return;
    recoProgressRef.current = { path, at: now };
    let bucket = '';
    if (pageCount > 0) {
      const ratio = Math.min(1, Math.max(0, page / pageCount));
      bucket = ratio < 0.25 ? '0-0.25' : ratio < 0.5 ? '0.25-0.5' : ratio < 0.75 ? '0.5-0.75' : '0.75-1';
    }
    emitRecoEvent({ type: 'doc_progress', filePath: path, page, bucket }, { authenticated });
  }, [documentFile.path, session.activePage, pageCount, authenticated]);

  useEffect(() => {
    const query = window.matchMedia?.('(max-width: 760px)');
    const syncViewport = () => {
      const nextMobile = query?.matches ?? isMobileReader();
      setMobile(nextMobile);
      if (nextMobile) {
        setSidebarOpen(false);
        setAssistantOpen(false);
      }
    };
    const onOnline = () => {
      setOnline(true);
      retryMetadataIfFailed();
      emitReaderMetric('network', { outcome: 'online' });
    };
    const onOffline = () => {
      setOnline(false);
      emitReaderMetric('network', { outcome: 'offline' });
    };
    query?.addEventListener?.('change', syncViewport);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      query?.removeEventListener?.('change', syncViewport);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [retryMetadataIfFailed]);

  useEffect(() => {
    if (!currentPdf || pdfIdentity.strategy !== 'sha256') return undefined;
    let active = true;
    setPdfHash('');
    setPdfHashError('');
    const maxBytes = Number(pdfIdentity.maxHashBytes) || 64 * 1024 * 1024;
    if (Number(pdfIdentity.size) > maxBytes) {
      setPdfHashError('Ce PDF dépasse la limite de 64 Mio sans ETag fort.');
      return () => { active = false; };
    }
    hashPDFBytes(currentPdf, maxBytes)
      .then((revision) => { if (active) setPdfHash(revision); })
      .catch((error) => { if (active) setPdfHashError(error.message || 'Empreinte PDF indisponible.'); });
    return () => { active = false; };
  }, [currentPdf, pdfIdentity]);

  useEffect(() => {

    const params = new URLSearchParams();
    params.set('path', documentFile.path);
    if (session.activePage > 1) params.set('page', String(session.activePage));
    window.history.replaceState({ reader: true }, '', `/read?${params}`);
  }, [documentFile.path, session.activePage]);

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return;
      if (noteSelection) setNoteSelection(null);
      else if (geometryMode) setGeometryMode('');
      else if (activeAnchor) {
        invalidateCapture();
        sessionActions.clearAnchor();
        setSelectionUi(null);
        window.getSelection()?.removeAllRanges();
      } else if (mobile && assistantOpen) setAssistantOpen(false);
      else if (mobile && sidebarOpen) setSidebarOpen(false);
      else onClose?.();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [assistantOpen, geometryMode, mobile, noteSelection, onClose, activeAnchor, sidebarOpen, sessionActions, invalidateCapture]);

  useEffect(() => {
    if (selectionUi?.focusToolbar) selectionToolbarRef.current?.querySelector('button:not([disabled])')?.focus();
  }, [selectionUi]);

  const changePage = useCallback((nextPage) => {
    const target = Math.min(Math.max(1, Number(nextPage) || 1), pageCount || Number.MAX_SAFE_INTEGER);
    sessionActions.setPage(target);
    if (viewMode === 'structured') void structuredRef.current?.scrollToPage(target);
    else {
      setPdfTargetPage(target);
      pdfRef.current?.scrollToPage(target);
    }
  }, [pageCount, viewMode, sessionActions, setPdfTargetPage]);

  const onPdfDocument = useCallback((pdf, url) => {
    setPdfDocument({ pdf, url });
    setPageCount(pdf.numPages);
  }, [setPdfDocument, setPageCount]);

  const onPdfFirstPage = useCallback(({ durationMs }) => {
    emitReaderMetric('first-page', { kind: 'pdf', outcome: 'success', durationMs });
  }, []);

  const onPdfError = useCallback(() => {
    setPdfDocument(null);
    emitReaderMetric('pdf-error', { outcome: 'error' });
  }, [setPdfDocument]);

  const onVisiblePage = useCallback((visiblePage) => sessionActions.setPage(visiblePage), [sessionActions]);
  const onStructuredVisible = useCallback((block) => {
    if (block.page > 0) sessionActions.setPage(block.page);
  }, [sessionActions]);

  const clearSelection = useCallback(() => {
    invalidateCapture();
    setSelectionError('');
    sessionActions.clearAnchor();
    setSelectionUi(null);
    window.getSelection()?.removeAllRanges();
  }, [invalidateCapture, sessionActions, setSelectionError, setSelectionUi]);

  // The anchor stays active when the question is sent; only the UI focus moves.
  const askSelection = useCallback((action) => {
    if (!activeAnchor || session.staleRevision) return;
    sessionActions.ask(action);
    window.getSelection()?.removeAllRanges();
    if (mobile) setSidebarOpen(false);
    setAssistantOpen(true);
  }, [activeAnchor, session.staleRevision, sessionActions, mobile, setSidebarOpen, setAssistantOpen]);

  // Document-scope summary: clearing the anchor first makes the queued ask
  // carry a null anchor, which the assistant renders as a document question.
  const askSummary = useCallback(() => {
    sessionActions.clearAnchor();
    setAssistantOpen(true);
    if (mobile) setSidebarOpen(false);
    sessionActions.ask({
      intent: 'summary',
      question: [
        'Fais un résumé structuré façon NotebookLM de ce document en citant tes sources :',
        '1. ## Vue d’ensemble (synthèse concise en 3-4 phrases)',
        '2. ## Points clés (liste structurée avec définitions et prérequis)',
        '3. ## Tableau récapitulatif (colonnes claires en Markdown GFM)',
        '4. ## Figures & schémas importants (référence les figures du document avec leur URL interne `/api/reader/asset?...` si disponible)',
        '5. Un callout `> [!IMPORTANT]` pour l’essentiel à retenir.',
      ].join('\n'),
      scope: 'document',
    });
  }, [mobile, sessionActions, setAssistantOpen, setSidebarOpen]);

  // Whole-block ask for structured figures/tables. The anchor mirrors the
  // shape buildStructuredSelectionAnchor produces for a DOM selection
  // (selectionAnchor.js): { blockId, quote, prefix, suffix, start, end, page,
  // rects: [] }, with the quote taken from the block caption (or its text /
  // markdown) so it stays verbatim-verifiable against the block.
  const onAskAboutBlock = useCallback((block, kind) => {
    // A block ask is not a text selection: drop any stale selection toolbar
    // positioning so it cannot reappear anchored to a previous passage.
    setSelectionUi(null);
    const blockId = String(block?.id || block?.blockId || '').trim();
    const blockText = [block?.text, block?.markdown, block?.caption].filter(Boolean).join('\n');
    const normalizedBlockText = blockText.replace(/\s+/g, ' ').trim();
    const caption = String(block?.caption || '').replace(/\s+/g, ' ').trim();
    const quoteSource = caption && normalizedBlockText.includes(caption) ? caption : normalizedBlockText;
    const quote = Array.from(quoteSource).slice(0, 2000).join('').trim();
    const anchor = blockId && Array.from(quote).length >= 2
      ? buildStructuredSelectionAnchor({ quote, blockId, blockText, page: Number(block?.page) || 0 })
      : null;
    if (anchor) {
      sessionActions.select(anchor);
      sessionActions.ask({
        intent: 'explain-block',
        question: kind === 'figure'
          ? 'Explique cette figure : ce qu’elle montre et son rôle dans le document.'
          : 'Explique ce tableau : ce qu’il montre, ses colonnes et son rôle dans le document.',
      });
    } else {
      // No verifiable quote in the block text (e.g. an asset-only figure):
      // an empty-quote anchor is rejected server-side, so fall back to a
      // document-scope ask that names the block kind generically.
      sessionActions.clearAnchor();
      sessionActions.ask({
        intent: 'explain-block',
        scope: 'document',
        question: kind === 'figure'
          ? 'Explique la figure de ce document : ce qu’elle montre et son rôle dans le document.'
          : 'Explique le tableau de ce document : ce qu’il montre, ses colonnes et son rôle dans le document.',
      });
    }
    if (mobile) setSidebarOpen(false);
    setAssistantOpen(true);
  }, [mobile, sessionActions, setAssistantOpen, setSidebarOpen, setSelectionUi]);

  const keepHighlight = useCallback(async () => {
    if (!activeAnchor || !ready) return;
    const saved = await annotations.create({ anchor: activeAnchor, kind: 'highlight', color: 'yellow' });
    if (!saved) return;
    emitReaderMetric('annotation', { action: 'highlight', outcome: 'saved' });
    emitRecoEvent({ type: 'annotation_created', filePath: documentFile.path, action: 'highlight' }, { authenticated });
    sessionActions.clearAnchor();
    setSelectionUi(null);
    window.getSelection()?.removeAllRanges();
    if (mobile) setAssistantOpen(false);
    setSidebarOpen(true);
    setSidebarTab('annotations');
  }, [annotations, mobile, ready, activeAnchor, sessionActions, setSelectionUi, setAssistantOpen, setSidebarOpen, setSidebarTab, documentFile.path, authenticated]);

  const startNote = useCallback(() => {
    if (!activeAnchor || !ready) return;
    setNoteSelection({ anchor: activeAnchor });
  }, [ready, activeAnchor, setNoteSelection]);
  const closeNote = useCallback(() => setNoteSelection(null), [setNoteSelection]);
  const saveNote = useCallback(async ({ body, color }) => {
    if (!noteSelection?.anchor) return;
    const saved = await annotations.create({
      anchor: noteSelection.anchor,
      kind: body ? 'note' : 'highlight',
      color,
      body,
    });
    if (!saved) return;
    emitReaderMetric('annotation', { action: 'note', outcome: 'saved' });
    emitRecoEvent({ type: 'annotation_created', filePath: documentFile.path, action: body ? 'note' : 'highlight' }, { authenticated });
    sessionActions.clearAnchor();
    setSelectionUi(null);
    setNoteSelection(null);
    window.getSelection()?.removeAllRanges();
    if (mobile) setAssistantOpen(false);
    setSidebarOpen(true);
    setSidebarTab('annotations');
  }, [annotations, mobile, noteSelection, sessionActions, setSelectionUi, setNoteSelection, setAssistantOpen, setSidebarOpen, setSidebarTab, documentFile.path, authenticated]);

  const openAnnotation = useCallback((annotation) => {
    if (annotation?.status !== 'active' || (pdfMode && (
      annotation?.legacy || annotation?.sourceRevision !== pdfRevision || (annotation?.anchor?.schemaVersion !== 'pdf-anchor/v1' && !geometryLabel(annotation?.anchor))
    ))) {
      setSelectionError('Cette annotation non active ou issue d’une ancienne version doit être vérifiée avant de la positionner sur le document actuel.');
      return;
    }
    const targetPage = Number(annotation?.page || annotation?.anchor?.page) || 0;
    const blockId = annotation?.blockId || annotation?.anchor?.blockId || '';
    if (targetPage > 0) sessionActions.setPage(targetPage);
    if (viewMode === 'structured') void structuredRef.current?.scrollToBlock(blockId);
    else {
      if (targetPage) void pdfRef.current?.scrollToAnchor(targetPage, annotation.anchor?.segments, annotation.anchor?.geometry);
      if (mobile) setSidebarOpen(false);
    }
    sessionActions.cite({
      page: targetPage,
      blockId,
      rects: annotation?.anchor?.rects || [],
      segments: annotation?.anchor?.segments || [],
      geometry: annotation?.anchor?.geometry,
    });
  }, [pdfMode, pdfRevision, viewMode, mobile, sessionActions, setSelectionError, setSidebarOpen]);

  const openOutlineItem = useCallback((item) => {
    if (Number(item?.page) > 0) sessionActions.setPage(Number(item.page));
    if (viewMode === 'structured') void structuredRef.current?.scrollToBlock(item?.blockId, item?.ordinal);
    else if (item.page > 0) {
      pdfRef.current?.scrollToPage(item.page, 'auto');
      sessionActions.cite({ page: item.page, matchText: item.label, navigationId: Symbol() });
      if (mobile) setSidebarOpen(false);
    }
  }, [mobile, viewMode, sessionActions, setSidebarOpen]);

  const openCitation = useCallback((citation) => {
    if (pdfMode && ((citation?.sourcePath && citation.sourcePath !== documentFile.path) || (citation?.sourceRevision && citation.sourceRevision !== pdfRevision))) {
      setSelectionError('Cette citation appartient à une autre version du PDF.');
      return;
    }
    emitReaderMetric('citation-open', { mode: viewMode, outcome: 'opened' });
    const targetPage = Number(citation?.page) || 0;
    const blockId = citation?.blockIds?.[0] || '';
    if (!targetPage && !blockId) return;
    emitRecoEvent({ type: 'citation_opened', filePath: documentFile.path, page: targetPage }, { authenticated });
    if (targetPage > 0) sessionActions.setPage(targetPage);
    if (viewMode === 'structured') void structuredRef.current?.scrollToBlock(blockId);
    else {
      if (!targetPage) return;
      if (citation?.segments?.length) void pdfRef.current?.scrollToAnchor(targetPage, citation.segments);
      else pdfRef.current?.scrollToPage(targetPage, 'auto');
      if (mobile) setAssistantOpen(false);
    }
    sessionActions.cite(citation?.segments?.length
      ? { page: targetPage, segments: citation.segments, sourceRevision: citation?.sourceRevision }
      : {
          page: targetPage,
          blockId,
          bbox: pdfMode ? null : citation?.bbox || null,
          matchText: pdfMode && citation?.origin === 'docling' && citation?.verified === true && citation.sourceRevision === pdfRevision ? citation.text : '',
          navigationId: Symbol(),
          sourceRevision: citation?.sourceRevision,
        });
  }, [pdfMode, pdfRevision, viewMode, mobile, sessionActions, setSelectionError, setAssistantOpen, documentFile.path, authenticated]);

  // A proposal carries no model geometry: its anchor was resolved from the
  // current revision on the server and validated again by the client contract.
  const openSuggestion = useCallback((suggestion) => {
    if (!suggestion || session.staleRevision) return;
    if (pdfMode && suggestion.sourceRevision && suggestion.sourceRevision !== pdfRevision) {
      setSelectionError('Cette suggestion appartient à une autre version du PDF.');
      return;
    }
    const targetPage = Math.max(1, Number(suggestion.page) || 1);
    const suggestionAnchor = suggestion.anchor;
    sessionActions.setPage(targetPage);
    if (viewMode === 'structured') {
      if (suggestionAnchor?.blockId) void structuredRef.current?.scrollToBlock(suggestionAnchor.blockId);
      else void structuredRef.current?.scrollToPage(targetPage);
    } else {
      setPdfTargetPage(targetPage);
      if (suggestionAnchor?.segments?.length) void pdfRef.current?.scrollToAnchor(targetPage, suggestionAnchor.segments);
      else pdfRef.current?.scrollToPage(targetPage);
    }
    sessionActions.select(suggestionAnchor);
    setSelectionUi(null);
    if (mobile) setAssistantOpen(false);
    emitReaderMetric('suggestion-open', { mode: viewMode, outcome: 'success' });
  }, [mobile, pdfMode, pdfRevision, session.staleRevision, sessionActions, setAssistantOpen, setPdfTargetPage, setSelectionError, setSelectionUi, viewMode]);

  // A citation surfaced during generation is a live preview: it updates the
  // session highlight but never scrolls or changes the explicit page target.
  // A null value is the cleanup signal sent on cancellation or stream error;
  // { final: true } marks the last evidence permanent after a normal done.
  const previewCitation = useCallback((citation, options) => {
    if (session.staleRevision) return;
    if (!citation) {
      sessionActions.clearCitation();
      return;
    }
    if (pdfMode && citation.sourceRevision && citation.sourceRevision !== pdfRevision) return;
    sessionActions.cite(options?.final ? citation : { ...citation, source: 'stream' });
  }, [pdfMode, pdfRevision, session.staleRevision, sessionActions]);

  const toggleSidebar = useCallback(() => {
    const next = !sidebarOpen;
    setSidebarOpen(next);
    if (next && window.innerWidth <= 1100) setAssistantOpen(false);
  }, [sidebarOpen, setSidebarOpen, setAssistantOpen]);
  const toggleAssistant = useCallback(() => {
    const next = !assistantOpen;
    setAssistantOpen(next);
    if (next && mobile) setSidebarOpen(false);
  }, [assistantOpen, mobile, setAssistantOpen, setSidebarOpen]);
  const showNotes = useCallback(() => {
    setSidebarOpen(true);
    setSidebarTab('annotations');
    if (window.innerWidth <= 1100) setAssistantOpen(false);
  }, [setSidebarOpen, setSidebarTab, setAssistantOpen]);

  // Annoter entry point: open this document's notes canvas. The canvas
  // service resolves the server canvas when possible and falls back to
  // a local one; a local id (or a complete failure) opens
  // /notes?path=… instead, where the notes app creates the canvas on
  // open. The in-flight guard absorbs double clicks.
  const openAnnoter = useCallback(async () => {
    if (annotateInFlightRef.current || !documentFile.path) return;
    annotateInFlightRef.current = true;
    try {
      const canvas = await getOrCreateCanvasForDocument(documentFile.path).catch(() => null);
      const target = canvas?.id && !String(canvas.id).startsWith('local-')
        ? `/notes/${canvas.id}`
        : `/notes?path=${encodeURIComponent(documentFile.path)}`;
      window.location.assign(target);
    } finally {
      annotateInFlightRef.current = false;
    }
  }, [documentFile.path]);

  const getPDFContext = useCallback(async (question, forPage) => {
    if (!forPage) return pdfIndex.totalPages ? searchPDFIndex(pdfIndex, question) : undefined;
    if (!currentPdf || forPage > currentPdf.numPages) return undefined;
    let text = pdfIndex.pages.get(forPage);
    if (text === undefined) {
      try { text = pdfPageText(await (await currentPdf.getPage(forPage)).getTextContent()); } catch { text = ''; }
    }
    return pdfPageContext({ ...pdfIndex, totalPages: currentPdf.numPages }, forPage, text, question);
  }, [currentPdf, pdfIndex]);

  useLayoutEffect(() => {
    const toolbar = selectionToolbarRef.current;
    if (!toolbar || !selectionUi?.position) return;
    const { center, top, bottom } = selectionUi.position;
    const { offsetWidth: width, offsetHeight: height } = toolbar;
    const header = 58;
    const floor = window.innerHeight - (mobile ? 76 : 8);
    toolbar.style.left = `${Math.max(8, Math.min(window.innerWidth - width - 8, center - width / 2))}px`;
    toolbar.style.top = `${top - height - 8 >= header ? top - height - 8 : bottom + height + 8 <= floor ? bottom + 8 : Math.max(header, floor - height)}px`;
  }, [mobile, selectionUi]);

  const toggleGeometry = (shape) => {
    clearSelection();
    setGeometryMode((current) => current === shape ? '' : shape);
    if (mobile) { setSidebarOpen(false); setAssistantOpen(false); }
  };
  const onGeometry = (anchor) => {
    setGeometryMode('');
    setNoteSelection({ anchor });
  };

  const notice = selectionError || selectionCapture.error || (!noteSelection && annotations.error) || (pdfMode && (pdfIdentity.error || pdfHashError));
  const showRetryPDF = Boolean(pdfIdentity.error || pdfHashError);

  return (
    <div className={`document-workspace${sidebarOpen ? ' sidebar-open' : ''}${assistantOpen ? ' assistant-open' : ''}`}>
      <a className="skip-link reader-skip-link" href="#reader-document-content">Aller au document</a>
      {!online && (
        <div className="reader-network-status" role="status">
          <FiWifiOff aria-hidden="true" /> Hors connexion — la lecture déjà chargée reste disponible.
        </div>
      )}
      {session.staleRevision && (
        <div className="reader-notice" role="status">
          <span>La version du document a changé. Vérifiez la sélection avant de l’utiliser.</span>
          <button type="button" onClick={sessionActions.verify}>Vérifier</button>
        </div>
      )}
      {notice && (
        <div className="reader-notice" role="status">
          <span>{notice}</span>
          {showRetryPDF && <button type="button" onClick={source.retryPDF}>Réessayer</button>}
          {(selectionError || selectionCapture.error) && (
            <button type="button" aria-label="Fermer le message" onClick={() => { setSelectionError(''); selectionCapture.clearError(); }}><FiX aria-hidden="true" /></button>
          )}
        </div>
      )}
      <ReaderHeader
        title={readerMetadata?.title || documentFile.name}
        path={documentFile.path}
        pdfView={viewMode === 'pdf'}
        onReturnToCanvas={onReturnToCanvas}
        page={session.activePage}
        pageCount={pageCount}
        zoom={zoom}
        onZoom={setZoom}
        onPage={changePage}
        sidebarOpen={sidebarOpen}
        assistantOpen={assistantOpen}
        onClose={onClose}
        onToggleSidebar={toggleSidebar}
        onToggleAssistant={toggleAssistant}
        onAnnotate={openAnnoter}
        saveStatus={saveStatus}
      />


      <div className="reader-body">
        {mobile && sidebarOpen && (
          <button
            type="button"
            className="reader-panel-backdrop"
            tabIndex="-1"
            aria-hidden="true"
            onClick={() => { setSidebarOpen(false); setAssistantOpen(false); }}
          />
        )}
        <ReaderSidebar
          open={sidebarOpen}
          ready={ready}
          pdfMode={pdfMode}
          structuredReady={structuredReady}
          statusLabel={readerStatus(metadata, metadataError)}
          metadataError={metadataError}
          online={online}
          authenticated={authenticated}
          onRequireAuth={onRequireAuth}
          outline={outlineItems}
          page={session.activePage}
          annotations={annotations}
          tab={sidebarTab}
          onTabChange={setSidebarTab}
          onClose={() => setSidebarOpen(false)}
          onRetryMetadata={source.retryMetadata}
          onOpenAnnotation={openAnnotation}
          onOpenOutline={openOutlineItem}
          onExportAnnotations={pdfMode ? () => exportPDFAnnotations(annotations.items, documentFile.path, pdfRevision) : undefined}
          title={readerMetadata?.title || documentFile.name}
          readerMetadata={readerMetadata}
          pageCount={pageCount}
          onAskSummary={askSummary}
          currentPath={documentFile.path}
        />

        <main
          id="reader-document-content"
          className="reader-document"
          tabIndex="-1"
          onPointerUp={() => { if (!geometryMode) window.setTimeout(() => void selectionCapture.capture(false), 0); }}
          onKeyUp={(event) => {
            if (!geometryMode && event.shiftKey) window.setTimeout(() => void selectionCapture.capture(true), 0);
          }}
        >
          {pdfMode ? (
            <PdfReader
              ref={pdfRef}
              url={pdfUrl}
              zoom={zoom}
              indexedPages={pdfIndex.pages}
              sourceRevision={pdfRevision}
              geometryMode={geometryMode}
              onGeometry={onGeometry}
              highlights={visibleHighlights}
              targetPage={pdfTargetPage}
              onDocument={onPdfDocument}
              onFirstPage={onPdfFirstPage}
              onPageChange={onVisiblePage}
              onError={onPdfError}
              onRetry={source.retryPDF}
            />
          ) : structuredReady && metadata?.artifactId ? (
            <StructuredReader
              ref={structuredRef}
              sourcePath={documentFile.path}
              artifactId={metadata.artifactId}
              annotations={activeAnnotations}
              highlightBlockId={structuredHighlightBlock}
              onVisibleBlock={onStructuredVisible}
              onAskAboutBlock={onAskAboutBlock}
            />
          ) : !metadata && !metadataError ? (
            <div className="structured-reader-state"><span /><p>Vérification de la structure…</p></div>
          ) : (
            <div className="structured-reader-state error">
              <FiFileText aria-hidden="true" />
              <strong>Lecture structurée indisponible</strong>
              <p>{metadataError || readerStatus(metadata, metadataError)}</p>
              <span className="reader-recovery-actions">
                {metadataError && <button type="button" onClick={source.retryMetadata} disabled={!online}><FiRefreshCw aria-hidden="true" /> Réessayer</button>}
                <button type="button" onClick={onClose}>Revenir à la bibliothèque</button>
              </span>
            </div>
          )}
        </main>

        <ReaderAssistant
          key={`${documentFile.path}:${viewMode}`}
          document={{
            ...readerMetadata,
            sourcePath: documentFile.path,
            pdfMode,
            sourceRevision: pdfRevision,
          }}
          open={assistantOpen}
          authenticated={authenticated}
          onShowNotes={showNotes}
          currentPage={session.activePage}
          pdfIndex={pdfIndex}
          getPDFContext={getPDFContext}
          selection={activeAnchor ? { anchor: activeAnchor } : null}
          askRequest={session.pendingAsk}
          onAskHandled={sessionActions.consumeAsk}
          stale={session.staleRevision}
          onCitation={openCitation}
          onStreamCitation={previewCitation}
          onSuggestionOpen={openSuggestion}
          onClose={() => setAssistantOpen(false)}
        />
      </div>

      {pdfMode && ready && <div className="reader-geometry-tools" role="group" aria-label="Annotations graphiques">
        <button type="button" aria-pressed={geometryMode === 'rect'} onClick={() => toggleGeometry('rect')}>Zone</button>
        <button type="button" aria-pressed={geometryMode === 'ink'} onClick={() => toggleGeometry('ink')}>Tracer</button>
        {geometryMode && <span role="status">Glissez sur une page · Échap pour annuler</span>}
      </div>}
      {activeAnchor && selectionUi && (
        <div
          ref={selectionToolbarRef}
          className="reader-selection-toolbar"
          role="toolbar"
          aria-orientation="horizontal"
          aria-label="Actions sur la sélection"
        >
          <button type="button" disabled={!ready || session.staleRevision || annotations.saving} onClick={() => void keepHighlight()}>Surligner</button>
          <button type="button" aria-label="Ajouter une note" disabled={!ready || session.staleRevision || annotations.saving} onClick={startNote}>Note</button>
          <div className="reader-ai-menu-wrap">
            <button
              type="button"
              aria-label="Actions IA"
              aria-haspopup="menu"
              aria-expanded={aiMenuOpen}
              disabled={!ready || session.staleRevision}
              onClick={() => setAiMenuOpen((open) => !open)}
            >
              IA ▾
            </button>
            {aiMenuOpen && (
              <div className="reader-ai-menu" role="menu" aria-label="Actions IA sur la sélection">
                <button type="button" role="menuitem" onClick={() => { setAiMenuOpen(false); askSelection({}); }}>Poser une question</button>
                {ACTIONS.map((action) => (
                  <button key={action.label} type="button" role="menuitem" onClick={() => { setAiMenuOpen(false); askSelection(action); }}>{action.label}</button>
                ))}
              </div>
            )}
          </div>
          <button type="button" className="close" onClick={clearSelection} aria-label="Fermer les actions de sélection"><FiX aria-hidden="true" /></button>
        </div>
      )}
      {noteSelection && (
        <AnnotationComposer
          selection={noteSelection}
          saving={annotations.saving}
          error={annotations.error}
          onSave={saveNote}
          onClose={closeNote}
        />
      )}
    </div>
  );
}

function isMobileReader() {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(max-width: 760px)').matches);
}

function readerStatus(metadata, error) {
  if (error) return error;
  switch (metadata?.status) {
    case 'structured-ready': return 'Sélection IA et citations vérifiables';
    case 'conversion-pending': return 'Conversion structurée en préparation';
    case 'artifact-failed': return 'Structure indisponible pour ce fichier';
    case 'artifact-unavailable': return 'Service de structuration temporairement indisponible';
    case 'artifact-oversized': return 'Document trop lourd pour la structure actuelle';
    default: return 'Vérification de la structure…';
  }
}
