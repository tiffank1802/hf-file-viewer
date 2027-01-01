import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FiBookOpen,
  FiCheck,
  FiDownload,
  FiEdit3,
  FiExternalLink,
  FiHeart,
  FiShare2,
  FiX,
} from 'react-icons/fi';
import { useAuth } from '../hooks/useAuth';
import AnnotationComposer from '../reader/AnnotationComposer';
import { canOpenStructuredReader } from '../reader/route';
import { pendingAnnotationItems } from '../reader/useReaderAnnotations';
import { createAnnotation, listPDFAnnotations } from '../services/annotations';
import { fileProxyUrl, huggingFaceFileUrl, mediaFileUrl } from '../services/api';
import { getOrCreateCanvasForDocument } from '../services/canvasesApi.js';
import { enqueueMutation, readPendingMutations, subscribePendingMutations } from '../services/mutationQueue';
import { getOfflineBlobUrl, getOfflineFileResponse } from '../services/offlineStore';
import { fetchPDFRevision, hashPDFBytes } from '../services/reader';
import { formatBytes, getExtension } from '../utils/files';
import { isAndroidRuntime, isTauriRuntime } from '../utils/runtime';
import { FileTypeIcon } from './Icons';
import ModelViewer from './ModelViewer';
import OfficeViewer from './OfficeViewer';

const PdfReader = lazy(() => import('../reader/PdfReader'));

const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;

// Reading the guest queue must never break the preview (blocked storage,
// private mode): fall back to an empty snapshot, like useReaderAnnotations.
function safeReadPendingMutations() {
  try {
    const ops = readPendingMutations();
    return Array.isArray(ops) ? ops : [];
  } catch {
    return [];
  }
}

// Same local id scheme as useReaderAnnotations for queued guest creates.
function createLocalId() {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (typeof uuid === 'string' && uuid) return `local-${uuid}`;
  } catch {
    // Fall through to the timestamp fallback below.
  }
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// Mirror of DocumentWorkspace's annotationHighlights mapping, plus the
// pending flag passthrough (PdfReader only reads the geometry fields).
function toAnnotationHighlight(item) {
  return {
    annotationId: item.id,
    page: Number(item.page || item.anchor?.page) || 1,
    blockId: item.blockId || item.anchor?.blockId || '',
    rects: item.anchor?.rects || [],
    segments: item.anchor?.segments || [],
    geometry: item.anchor?.geometry,
    kind: 'annotation',
    color: item.color || 'yellow',
    ...(item.pending ? { pending: true } : {}),
  };
}

// Mirror of DocumentWorkspace's active-annotation filter for the PDF mode:
// only active items pinned to the current revision (never legacy ones).
function isActiveForRevision(item, sourceRevision) {
  return item?.status === 'active' && item.sourceRevision === sourceRevision && !item.legacy;
}

function DownloadPrompt({ file }) {
  return (
    <div className="download-prompt">
      <span className={`download-prompt-icon kind-${file.kind}`}><FileTypeIcon kind={file.kind} size={34} /></span>
      <h3>Aperçu non disponible</h3>
      <p>Ce format s’ouvre mieux dans son application d’origine. Téléchargez le document pour le consulter.</p>
      <a href={fileProxyUrl(file.path, true)} download>
        <FiDownload aria-hidden="true" /> Télécharger · {formatBytes(file.size)}
      </a>
    </div>
  );
}

export default function PreviewModal({ file, onClose, favorite, onToggleFavorite, onStudy, onRead }) {
  const auth = useAuth();
  const authenticated = Boolean(auth.isAuthenticated);
  const [textContent, setTextContent] = useState('');
  const [textLoading, setTextLoading] = useState(false);
  const [textError, setTextError] = useState('');
  const [shared, setShared] = useState(false);
  const closeRef = useRef(null);
  const noteAnchorRef = useRef(null);
  const annoterInFlightRef = useRef(false);

  // Persistent in-PDF editing, for the embedded PdfReader branch only (the
  // iframe fallback is the browser's own viewer and cannot be persisted).
  // Revision resolution mirrors DocumentWorkspace: the identity comes from
  // fetchPDFRevision, and a revision is only exposed once the loaded PDF
  // document matches the expected URL (strong-etag first, SHA-256 hash of
  // the bytes as the fallback when the origin sends no strong ETag).
  const pdfPath = file?.path || '';
  const [offlineUrl, setOfflineUrl] = useState('');
  const [offlinePath, setOfflinePath] = useState('');
  const activeOfflineUrl = pdfPath && offlinePath === pdfPath ? offlineUrl : '';
  const embeddedPdfReader = Boolean(
    file && file.kind === 'pdf' && (file.chatPDFPreview || isTauriRuntime() || isAndroidRuntime()),
  );
  const expectedPdfUrl = pdfPath ? (activeOfflineUrl || fileProxyUrl(pdfPath)) : '';

  useEffect(() => {
    if (!pdfPath) return undefined;
    let cancelled = false;
    let created = '';
    getOfflineBlobUrl(pdfPath)
      .then((blobUrl) => {
        if (!blobUrl) return;
        if (cancelled) {
          URL.revokeObjectURL(blobUrl);
          return;
        }
        created = blobUrl;
        setOfflinePath(pdfPath);
        setOfflineUrl(blobUrl);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [pdfPath]);
  const [pdfProxy, setPdfProxy] = useState(null);
  const [pdfProxyUrl, setPdfProxyUrl] = useState('');
  const [pdfIdentity, setPdfIdentity] = useState({ strategy: '', revision: '', size: 0, maxHashBytes: 0 });
  const [pdfHash, setPdfHash] = useState('');
  const [serverItems, setServerItems] = useState([]);
  const [pendingOps, setPendingOps] = useState(() => safeReadPendingMutations());
  const [geometryMode, setGeometryMode] = useState('');
  const [noteAnchor, setNoteAnchor] = useState(null);
  const [saveNotice, setSaveNotice] = useState(null);
  const [saving, setSaving] = useState(false);

  const currentPdf = embeddedPdfReader && pdfProxy && pdfProxyUrl === expectedPdfUrl ? pdfProxy : null;
  const sourceRevision = currentPdf
    ? (pdfIdentity.strategy === 'strong-etag' ? pdfIdentity.revision || '' : pdfIdentity.strategy === 'sha256' ? pdfHash : '')
    : '';

  // Stable callbacks: PdfReader reloads its document whenever the
  // onDocument identity changes, so these must never be recreated.
  const handleDocument = useCallback((pdf, url) => {
    setPdfProxy(pdf);
    setPdfProxyUrl(url || '');
  }, []);
  const toggleGeometry = useCallback((shape) => {
    setGeometryMode((current) => (current === shape ? '' : shape));
  }, []);
  const handleGeometry = useCallback((anchor) => {
    // Mirror DocumentWorkspace: drawing ends as soon as the composer opens.
    setGeometryMode('');
    setSaveNotice((current) => (current?.kind === 'error' ? null : current));
    setNoteAnchor(anchor);
  }, []);
  const closeComposer = useCallback(() => {
    setNoteAnchor(null);
    setGeometryMode('');
  }, []);

  // Annoter entry point (mirrors DocumentWorkspace): open this
  // document's notes canvas, resolving the server canvas when
  // possible. A local id or a failure falls back to /notes?path=…,
  // where the notes app creates the canvas on open. The in-flight
  // guard absorbs double clicks.
  const openAnnoter = useCallback(async () => {
    if (!pdfPath || annoterInFlightRef.current) return;
    annoterInFlightRef.current = true;
    try {
      const canvas = await getOrCreateCanvasForDocument(pdfPath).catch(() => null);
      const target = canvas?.id && !String(canvas.id).startsWith('local-')
        ? `/notes/${canvas.id}`
        : `/notes?path=${encodeURIComponent(pdfPath)}`;
      window.location.assign(target);
    } finally {
      annoterInFlightRef.current = false;
    }
  }, [pdfPath]);

  const handleSaveAnnotation = useCallback(async ({ body, color }) => {
    if (!noteAnchor || !sourceRevision || !pdfPath) {
      setSaveNotice({ kind: 'error', text: 'Version du document pas encore vérifiée' });
      return;
    }
    const payload = {
      sourcePath: pdfPath,
      sourceRevision,
      anchor: noteAnchor,
      kind: body ? 'note' : 'highlight',
      color,
      body,
    };
    setSaveNotice((current) => (current?.kind === 'error' ? null : current));
    if (!authenticated) {
      // Guest path: queue locally; the subscription below turns the queued
      // op into an optimistic highlight. The composer stays open on failure.
      const localId = createLocalId();
      let queued;
      try {
        queued = enqueueMutation('annotation.create', { ...payload, localId });
      } catch (error) {
        setSaveNotice({ kind: 'error', text: error?.message || 'Enregistrement impossible' });
        return;
      }
      if (!queued) {
        setSaveNotice({ kind: 'error', text: 'File de modifications pleine sur cet appareil.' });
        return;
      }
      setPendingOps(safeReadPendingMutations());
      setSaveNotice({ kind: 'pending', text: 'Enregistrée sur cet appareil — synchronisée après connexion' });
      setNoteAnchor(null);
      setGeometryMode('');
      return;
    }
    setSaving(true);
    try {
      const result = await createAnnotation(payload);
      const item = result?.item;
      if (item?.id) {
        setServerItems((current) => [item, ...current.filter((entry) => entry.id !== item.id)]);
      } else {
        // Defensive: a response without the created item is re-read from
        // the server so the highlight still appears (and never duplicates).
        try {
          const listed = await listPDFAnnotations(pdfPath, sourceRevision);
          if (Array.isArray(listed?.items)) setServerItems(listed.items);
        } catch {
          // The create itself succeeded; the next open re-reads the list.
        }
      }
      setSaveNotice({ kind: 'saved', text: 'Modification enregistrée' });
      setNoteAnchor(null);
      setGeometryMode('');
    } catch (error) {
      // Keep the composer open so the user can retry, like DocumentWorkspace.
      setSaveNotice({ kind: 'error', text: error?.message || 'Enregistrement impossible' });
    } finally {
      setSaving(false);
    }
  }, [authenticated, noteAnchor, pdfPath, sourceRevision]);

  const serverHighlights = useMemo(
    () => serverItems.filter((item) => isActiveForRevision(item, sourceRevision)).map(toAnnotationHighlight),
    [serverItems, sourceRevision],
  );
  const pendingItems = useMemo(
    () => pendingAnnotationItems(pendingOps, { sourcePath: pdfPath, annotationIdentity: sourceRevision, pdfMode: true }),
    [pdfPath, pendingOps, sourceRevision],
  );
  const pendingHighlights = useMemo(
    () => pendingItems.filter((item) => isActiveForRevision(item, sourceRevision)).map(toAnnotationHighlight),
    [pendingItems, sourceRevision],
  );
  // Server items win over pending locals when an id appears in both (the
  // queue entry disappears once the server copy has been flushed).
  const highlights = useMemo(() => {
    const seen = new Set();
    const merged = [];
    for (const highlight of [...serverHighlights, ...pendingHighlights]) {
      const id = highlight.annotationId;
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      merged.push(highlight);
    }
    return merged;
  }, [pendingHighlights, serverHighlights]);

  // Keep a ref mirror so the modal Escape handler can let the composer
  // consume Escape first without re-running the focus effect below.
  useEffect(() => {
    noteAnchorRef.current = noteAnchor;
  }, [noteAnchor]);

  // A new file starts from a clean editing state (the URL correlation above
  // already hides the previous document until the new one is loaded).
  useEffect(() => {
    setPdfProxy(null);
    setPdfProxyUrl('');
    setPdfIdentity({ strategy: '', revision: '', size: 0, maxHashBytes: 0 });
    setPdfHash('');
    setServerItems([]);
    setGeometryMode('');
    setNoteAnchor(null);
    setSaveNotice(null);
    setSaving(false);
  }, [pdfPath]);

  // Live snapshot of the guest queue: queued creates become pending
  // highlights immediately, and disappear once flushed after login.
  useEffect(() => {
    if (!embeddedPdfReader) return undefined;
    setPendingOps(safeReadPendingMutations());
    if (typeof subscribePendingMutations !== 'function') return undefined;
    const unsubscribe = subscribePendingMutations((snapshot) => {
      setPendingOps(Array.isArray(snapshot) ? snapshot : safeReadPendingMutations());
    });
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [embeddedPdfReader]);

  // PDF revision identity (strong-etag or SHA-256 fallback). Failures leave
  // the revision empty: preview works, editing tools stay disabled.
  useEffect(() => {
    if (!embeddedPdfReader || !pdfPath) return undefined;
    const controller = new AbortController();
    let cancelled = false;
    setPdfIdentity({ strategy: '', revision: '', size: 0, maxHashBytes: 0 });
    fetchPDFRevision(pdfPath, controller.signal)
      .then((identity) => {
        if (cancelled || controller.signal.aborted) return;
        if (identity.strategy !== 'strong-etag' && identity.strategy !== 'sha256') {
          setPdfIdentity({ strategy: '', revision: '', size: 0, maxHashBytes: 0 });
          return;
        }
        setPdfIdentity({
          strategy: identity.strategy,
          revision: identity.revision || '',
          size: identity.size,
          maxHashBytes: identity.maxHashBytes,
        });
      })
      .catch((error) => {
        if (!cancelled && error.name !== 'AbortError') {
          setPdfIdentity({ strategy: '', revision: '', size: 0, maxHashBytes: 0 });
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [embeddedPdfReader, pdfPath]);

  // SHA-256 fallback, mirroring DocumentWorkspace: hash the loaded PDF
  // bytes (bounded) and expose the digest as the revision.
  useEffect(() => {
    if (!embeddedPdfReader || !currentPdf || pdfIdentity.strategy !== 'sha256') return undefined;
    let cancelled = false;
    setPdfHash('');
    const maxBytes = Number(pdfIdentity.maxHashBytes) || 64 * 1024 * 1024;
    if (Number(pdfIdentity.size) > maxBytes) {
      return () => { cancelled = true; };
    }
    hashPDFBytes(currentPdf, maxBytes)
      .then((revision) => { if (!cancelled) setPdfHash(revision); })
      .catch(() => { if (!cancelled) setPdfHash(''); });
    return () => { cancelled = true; };
  }, [currentPdf, embeddedPdfReader, pdfIdentity]);

  // Server annotations for the resolved revision. Guests hold no server
  // items: their pending locals come from the queue subscription instead.
  useEffect(() => {
    if (!embeddedPdfReader || !authenticated || !sourceRevision || !pdfPath) {
      setServerItems([]);
      return undefined;
    }
    const controller = new AbortController();
    let cancelled = false;
    setServerItems([]);
    listPDFAnnotations(pdfPath, sourceRevision, controller.signal)
      .then((payload) => {
        if (cancelled || controller.signal.aborted) return;
        setServerItems(Array.isArray(payload?.items) ? payload.items : []);
      })
      .catch((error) => {
        if (cancelled || error.name === 'AbortError') return;
        setServerItems([]);
        setSaveNotice({ kind: 'error', text: error?.message || 'Annotations indisponibles.' });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [authenticated, embeddedPdfReader, pdfPath, sourceRevision]);

  useEffect(() => {
    if (!file) return undefined;
    const previousActiveElement = document.activeElement;
    document.body.classList.add('modal-open');
    closeRef.current?.focus();

    const onKeyDown = (event) => {
      // The annotation composer consumes Escape first (it closes the
      // composer, not the whole preview).
      if (event.key === 'Escape' && !noteAnchorRef.current) onClose();
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      document.body.classList.remove('modal-open');
      window.removeEventListener('keydown', onKeyDown);
      previousActiveElement?.focus?.();
    };
  }, [file, onClose]);

  useEffect(() => {
    setTextContent('');
    setTextError('');
    setShared(false);
    if (!file || file.kind !== 'text') return undefined;
    if (file.size > MAX_TEXT_PREVIEW_BYTES) {
      setTextError('Ce fichier est trop volumineux pour un aperçu texte.');
      return undefined;
    }

    const controller = new AbortController();
    setTextLoading(true);
    getOfflineFileResponse(file.path)
      .catch(() => null)
      .then((cached) => {
        if (cached) return cached;
        return fetch(fileProxyUrl(file.path), { signal: controller.signal });
      })
      .then((response) => {
        if (!response.ok) throw new Error('Aperçu indisponible.');
        return response.text();
      })
      .then((text) => {
        if (getExtension(file.path) === 'json') {
          try {
            setTextContent(JSON.stringify(JSON.parse(text), null, 2));
            return;
          } catch {
            // Le JSON invalide est tout de même affiché comme texte brut.
          }
        }
        setTextContent(text);
      })
      .catch((error) => {
        if (error.name !== 'AbortError') setTextError(error.message);
      })
      .finally(() => setTextLoading(false));

    return () => controller.abort();
  }, [file]);

  if (!file) return null;

  const proxyUrl = activeOfflineUrl || fileProxyUrl(file.path);
  const mediaUrl = activeOfflineUrl || mediaFileUrl(file.path);
  const extension = getExtension(file.path).toUpperCase() || 'FICHIER';
  const canStudy = ['pdf', 'office', 'text', 'image'].includes(file.kind);
  const canOpenReader = canOpenStructuredReader(file.path);

  const shareFile = async () => {
    const shareUrl = huggingFaceFileUrl(file.path);
    try {
      if (navigator.share) {
        await navigator.share({ title: file.name, text: `Ressource ENISE Docs : ${file.name}`, url: shareUrl });
      } else {
        await navigator.clipboard.writeText(shareUrl);
      }
      setShared(true);
      window.setTimeout(() => setShared(false), 1800);
    } catch (error) {
      if (error.name !== 'AbortError') setShared(false);
    }
  };

  const renderPreview = () => {
    if (file.kind === 'pdf') {
      const page = Number(file.previewPage);
      if (embeddedPdfReader) {
        return (
          <Suspense fallback={<div className="preview-loader"><span /><p>Chargement du PDF…</p></div>}>
            <div className="pdf-frame pdf-reader-modal-host">
              <div className="pdf-preview-tools" role="group" aria-label="Annotations graphiques">
                <button
                  type="button"
                  aria-pressed={geometryMode === 'rect'}
                  disabled={!sourceRevision}
                  title={!sourceRevision ? 'Version du document pas encore vérifiée' : undefined}
                  onClick={() => toggleGeometry('rect')}
                >
                  Zone
                </button>
                <button
                  type="button"
                  aria-pressed={geometryMode === 'ink'}
                  disabled={!sourceRevision}
                  title={!sourceRevision ? 'Version du document pas encore vérifiée' : undefined}
                  onClick={() => toggleGeometry('ink')}
                >
                  Tracer
                </button>
                <button
                  type="button"
                  onClick={() => void openAnnoter()}
                  aria-label="Annoter dans mes notes"
                  title="Ouvrir mes notes pour ce document"
                >
                  <FiEdit3 aria-hidden="true" /> Annoter
                </button>
                {saveNotice && (
                  <span className={`pdf-preview-save-notice is-${saveNotice.kind}`} role="status">
                    {saveNotice.text}
                  </span>
                )}
              </div>
              <PdfReader
                url={proxyUrl}
                targetPage={page > 0 ? page : 1}
                highlights={highlights}
                geometryMode={geometryMode}
                sourceRevision={sourceRevision}
                onGeometry={handleGeometry}
                onDocument={handleDocument}
              />
            </div>
          </Suspense>
        );
      }
      const source = page > 0 ? `${proxyUrl}#page=${page}` : proxyUrl;
      return (
        <div className="pdf-preview-iframe-wrap">
          <div className="pdf-preview-tools">
            <span>Les annotations du navigateur ne sont pas sauvegardées ici.</span>
            {(canStudy || canOpenReader) && (onStudy || (canOpenReader && onRead)) && (
              <button
                type="button"
                onClick={() => (canOpenReader && onRead ? onRead(file) : onStudy?.(file))}
              >
                Annoter dans le lecteur
              </button>
            )}
          </div>
          <iframe className="pdf-frame" src={source} title={`Aperçu de ${file.name}`} />
        </div>
      );
    }
    if (file.kind === 'image') {
      return <div className="image-preview"><img src={proxyUrl} alt={file.name} /></div>;
    }
    if (file.kind === 'video') {
      return <div className="media-preview"><video src={mediaUrl} controls preload="metadata" /></div>;
    }
    if (file.kind === 'audio') {
      return (
        <div className="audio-preview">
          <span><FileTypeIcon kind="audio" size={42} /></span>
          <h3>{file.name}</h3>
          <p>Ressource audio · {formatBytes(file.size)}</p>
          <audio src={mediaUrl} controls preload="metadata" />
        </div>
      );
    }
    if (file.kind === 'text') {
      if (textLoading) return <div className="preview-loader"><span /><p>Chargement de l’aperçu…</p></div>;
      if (textError) return <DownloadPrompt file={file} />;
      return <pre className="text-preview"><code>{textContent}</code></pre>;
    }
    if (file.kind === 'office') {
      return <OfficeViewer file={file} />;
    }
    if (file.kind === 'model') {
      return <ModelViewer file={file} />;
    }
    return <DownloadPrompt file={file} />;
  };

  return (
    <div className={`modal-backdrop${file.chatPDFPreview ? ' chat-pdf-backdrop' : ''}`} role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="preview-modal" role="dialog" aria-modal="true" aria-labelledby="preview-title">
        <header className="preview-header">
          <div className="preview-file-heading">
            <span className={`preview-file-icon kind-${file.kind}`}><FileTypeIcon kind={file.kind} size={22} /></span>
            <div>
              <h2 id="preview-title">{file.name}</h2>
              <p>{extension} · {formatBytes(file.size)} · <span>Bibliothèque ENISE</span></p>
            </div>
          </div>
          <div className="preview-actions">
            {(canStudy || canOpenReader) && (onStudy || (canOpenReader && onRead)) && (
              <button
                type="button"
                className="preview-study"
                onClick={() => (canOpenReader && onRead ? onRead(file) : onStudy?.(file))}
                aria-label={canOpenReader ? 'Ouvrir ce document dans le canvas infini' : 'Étudier ce document avec l’IA'}
                title={canOpenReader ? 'Canvas infini' : 'Étudier avec l’IA'}
              >
                <FiBookOpen aria-hidden="true" /><span>{canOpenReader ? 'Ouvrir dans le canvas' : 'Étudier'}</span>
              </button>
            )}
            <button
              type="button"
              className={favorite ? 'is-favorite' : ''}
              onClick={() => onToggleFavorite(file)}
              aria-label={favorite ? 'Retirer des favoris' : 'Ajouter aux favoris'}
              title={favorite ? 'Retirer des favoris' : 'Ajouter aux favoris'}
            >
              <FiHeart aria-hidden="true" />
            </button>
            <button type="button" onClick={shareFile} aria-label="Partager" title="Partager">
              {shared ? <FiCheck aria-hidden="true" /> : <FiShare2 aria-hidden="true" />}
            </button>
            <a href={huggingFaceFileUrl(file.path)} target="_blank" rel="noreferrer" aria-label="Ouvrir la source" title="Ouvrir la source">
              <FiExternalLink aria-hidden="true" />
            </a>
            <a className="preview-download" href={fileProxyUrl(file.path, true)} download>
              <FiDownload aria-hidden="true" /><span>Télécharger</span>
            </a>
            <button ref={closeRef} className="preview-close" type="button" onClick={onClose} aria-label="Fermer l’aperçu">
              <FiX aria-hidden="true" />
            </button>
          </div>
        </header>
        <div className={`preview-body preview-${file.kind}`}>{renderPreview()}</div>
        <footer className="preview-footer">
          <span>{file.path}</span>
          <span><i /> Servi via Cloudflare</span>
        </footer>
      </section>
      {noteAnchor && (
        <AnnotationComposer
          selection={{ anchor: noteAnchor }}
          saving={saving}
          error={saveNotice?.kind === 'error' ? saveNotice.text : ''}
          onSave={handleSaveAnnotation}
          onClose={closeComposer}
        />
      )}
    </div>
  );
}
