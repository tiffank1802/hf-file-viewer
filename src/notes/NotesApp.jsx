import { useCallback, useEffect, useRef, useState } from 'react';
import { FiFileText, FiHome, FiPlus, FiSearch, FiTrash2 } from 'react-icons/fi';
import { useAuth } from '../hooks/useAuth.js';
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

function routeFromLocation() {
  const match = window.location.pathname.match(/^\/notes(?:\/([^/]+))?/);
  const id = match?.[1] ? decodeURIComponent(match[1]) : null;
  const documentPath = new URLSearchParams(window.location.search).get('path');
  return { id, documentPath };
}

function sortByUpdatedAtDesc(items) {
  return [...items].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
}

function formatDate(value) {
  const date = new Date(value || '');
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('fr-FR');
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

  const saveTimerRef = useRef(null);
  const scheduledForRef = useRef(null);
  const currentCanvasRef = useRef(null);
  const previousAuthenticatedRef = useRef(false);
  const noticeTimerRef = useRef(null);
  const openRequestRef = useRef(0);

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

  const navigateToCanvas = useCallback((id, { replace = false } = {}) => {
    const target = id ? `/notes/${encodeURIComponent(id)}` : '/notes';
    if (replace) window.history.replaceState({}, '', target);
    else window.history.pushState({}, '', target);
    setRoute({ id: id || null, documentPath: null });
  }, []);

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
    try {
      const result = await saveCanvasSmart(snapshot, { isAuthenticated, userId });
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
      writeLocalCanvas(snapshot);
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

  function applyCanvasSnapshot(snapshot) {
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
  }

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
    return !query || String(item.title || '').toLowerCase().includes(query);
  });

  const saveLabel = saveState === 'saved'
    ? 'Enregistré'
    : saveState === 'local'
      ? 'Sur cet appareil'
      : saveState === 'pending'
        ? 'En attente…'
        : '';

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
                  <span className="notes-item-meta">
                    {formatDate(item.updatedAt)}
                    {item.local ? ' · Sur cet appareil' : ''}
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
            {notice ? (
              <p className="notes-notice" role="status">{notice}</p>
            ) : null}
            <CanvasWorkspace
              canvas={currentCanvas}
              onChange={handleElementsChange}
              onNotice={showNotice}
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
