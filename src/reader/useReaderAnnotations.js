import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createAnnotation,
  deleteAnnotation,
  listAnnotations,
  listPDFAnnotations,
  updateAnnotation,
} from '../services/annotations.js';
import {
  enqueueMutation,
  flushPendingMutations,
  readPendingMutations,
  subscribePendingMutations,
} from '../services/mutationQueue.js';

function opType(op) {
  return op?.type || op?.payload?.type || '';
}

function opPayload(op) {
  if (!op || typeof op !== 'object') return {};
  if (op.payload && typeof op.payload === 'object') return op.payload;
  return op;
}

function isAnnotationOp(op) {
  return String(opType(op)).startsWith('annotation.');
}

function safeReadPendingMutations() {
  try {
    const ops = readPendingMutations();
    return Array.isArray(ops) ? ops : [];
  } catch {
    return [];
  }
}

function createLocalId() {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (typeof uuid === 'string' && uuid) return `local-${uuid}`;
  } catch {
    // Fall through to the timestamp fallback below.
  }
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function opLocalId(op) {
  const payload = opPayload(op);
  if (payload.localId) return payload.localId;
  if (op?.localId) return op.localId;
  return typeof op?.id === 'string' && op.id.startsWith('local-') ? op.id : '';
}

function pendingCreatePayload(ops, localId) {
  if (!Array.isArray(ops)) return null;
  for (const op of ops) {
    if (opType(op) !== 'annotation.create') continue;
    if (opLocalId(op) !== localId) continue;
    return opPayload(op);
  }
  return null;
}

/** Mirror of the Go update allowlist: patches can only touch these fields. */
function pickAnnotationPatch(patch) {
  const picked = {};
  if (!patch || typeof patch !== 'object') return picked;
  for (const key of ['body', 'color', 'status']) {
    if (key in patch) picked[key] = patch[key];
  }
  return picked;
}

// Pure mapping from queued annotation.create ops to the item shape consumed
// by AnnotationPanel / DocumentWorkspace highlights. Ops for other sources
// or identities, and non-create ops, are ignored.
export function pendingAnnotationItems(ops, { sourcePath, annotationIdentity, pdfMode = false } = {}) {
  if (!Array.isArray(ops) || !sourcePath) return [];
  const items = [];
  for (const op of ops) {
    if (opType(op) !== 'annotation.create') continue;
    const payload = opPayload(op);
    if (payload.sourcePath !== sourcePath) continue;
    const identityMatches = pdfMode
      ? payload.sourceRevision === annotationIdentity
      : payload.artifactId === annotationIdentity;
    if (!identityMatches) continue;
    const anchor = payload.anchor;
    items.push({
      id: payload.localId || opLocalId(op),
      pending: true,
      sourcePath,
      ...(pdfMode ? { sourceRevision: payload.sourceRevision } : { artifactId: payload.artifactId }),
      anchor,
      kind: payload.kind || 'highlight',
      color: payload.color || 'yellow',
      body: payload.body || '',
      status: 'active',
      page: anchor?.page,
      blockId: anchor?.blockId || '',
    });
  }
  return items;
}

export function useReaderAnnotations({ sourcePath, artifactId, sourceRevision = '', pdfMode = false, ready, authenticated, onRequireAuth }) {
  const [serverItems, setServerItems] = useState([]);
  const [pendingOps, setPendingOps] = useState(() => safeReadPendingMutations());
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  // Timestamp (ms) of the last successful save for this context: a direct
  // API write, a guest enqueue, or a queue flush that reached the server.
  const [lastSavedAt, setLastSavedAt] = useState(null);
  const contextGeneration = useRef(0);
  const loadSequence = useRef(0);
  const mutationVersion = useRef(0);
  const activeWrite = useRef(null);
  const flushInFlight = useRef(null);
  // Docling metadata can arrive after the PDF is interactive. In PDF mode it
  // must not invalidate an in-flight write tied to the PDF revision instead.
  const annotationIdentity = pdfMode ? sourceRevision : artifactId;

  // Keep a live snapshot of the offline queue. Guests see their queued
  // creates immediately; after login the same snapshot drives the flush.
  useEffect(() => {
    setPendingOps(safeReadPendingMutations());
    if (typeof subscribePendingMutations !== 'function') return undefined;
    const unsubscribe = subscribePendingMutations((snapshot) => {
      if (Array.isArray(snapshot)) {
        setPendingOps(snapshot);
        return;
      }
      setPendingOps(safeReadPendingMutations());
    });
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, []);

  useEffect(() => {
    contextGeneration.current += 1;
    activeWrite.current = null;
    setSaving(false);
    // A new document/revision starts with no save to report.
    setLastSavedAt(null);
    return () => {
      contextGeneration.current += 1;
      activeWrite.current = null;
    };
  }, [annotationIdentity, authenticated, pdfMode, ready, sourcePath]);

  const pendingItems = useMemo(
    () => pendingAnnotationItems(pendingOps, { sourcePath, annotationIdentity, pdfMode }),
    [annotationIdentity, pdfMode, pendingOps, sourcePath],
  );

  const items = useMemo(() => {
    const seen = new Set();
    const merged = [];
    for (const item of [...serverItems, ...pendingItems]) {
      const id = item?.id;
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      merged.push(item);
    }
    return merged;
  }, [pendingItems, serverItems]);

  // Queued annotation ops for THIS context, for the header save status.
  // Creates are counted via pendingItems (already filtered by sourcePath +
  // identity). Update/delete payloads carry no sourcePath, so they only
  // count when their target belongs to this context: a pending local create
  // or a loaded server item. (The queue normally coalesces updates into
  // the pending create and cancels creates on delete, so the net count
  // stays truthful without cross-document leakage.)
  const pendingCount = useMemo(() => {
    const pendingIds = new Set(pendingItems.map((item) => item.id).filter(Boolean));
    const serverIds = new Set(serverItems.map((item) => item.id).filter(Boolean));
    let count = pendingItems.length;
    for (const op of pendingOps) {
      const type = opType(op);
      if (type !== 'annotation.update' && type !== 'annotation.delete') continue;
      const targetId = opPayload(op).id;
      if (targetId && (pendingIds.has(targetId) || serverIds.has(targetId))) count += 1;
    }
    return count;
  }, [pendingItems, pendingOps, serverItems]);

  const beginWrite = useCallback(() => {
    // React may not have committed the disabled state before a second click.
    if (activeWrite.current) return null;
    const token = { generation: contextGeneration.current };
    activeWrite.current = token;
    setSaving(true);
    setError('');
    return token;
  }, []);

  const finishWrite = useCallback((token) => {
    if (activeWrite.current !== token) return;
    activeWrite.current = null;
    setSaving(false);
  }, []);

  const load = useCallback(async function loadAnnotations(signal, preserveItems = false) {
    const generation = contextGeneration.current;
    const sequence = ++loadSequence.current;
    const version = mutationVersion.current;
    const current = () => generation === contextGeneration.current && sequence === loadSequence.current && !signal?.aborted;
    if (!ready || !sourcePath || !annotationIdentity || !authenticated) {
      // Server items are private, but queued guest items stay visible via
      // pendingItems (derived from the queue, not from serverItems).
      setServerItems([]);
      setLoading(false);
      setError('');
      return;
    }
    if (!preserveItems) setServerItems([]);
    setLoading(true);
    setError('');
    // A list requested before a successful write can be stale by the time it
    // arrives. Reload after that write instead of erasing the local result.
    const refreshAfterMutation = () => {
      if (!current() || version === mutationVersion.current) return false;
      void loadAnnotations(signal, true);
      return true;
    };
    try {
      const payload = pdfMode
        ? await listPDFAnnotations(sourcePath, annotationIdentity, signal)
        : await listAnnotations(sourcePath, annotationIdentity, signal);
      if (current() && !refreshAfterMutation()) {
        setServerItems(Array.isArray(payload.items) ? payload.items : []);
        if (payload.warning) setError(payload.warning);
      }
    } catch (reason) {
      if (current() && !refreshAfterMutation() && reason.name !== 'AbortError') setError(reason.message || 'Annotations indisponibles.');
    } finally {
      if (current()) setLoading(false);
    }
  }, [annotationIdentity, authenticated, pdfMode, ready, sourcePath]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  // Flush queued annotation ops (favorites and other types are skipped by
  // the queue because they have no executor here). Concurrent callers share
  // the in-flight flush instead of starting a second one.
  const flushPending = useCallback(async ({ reloadAfterFlush = false } = {}) => {
    // Nothing queued: flushing and reloading would only add a redundant
    // GET /api/annotations. The Go limiter caps annotation calls at
    // 10/min/IP including lists, shared across accounts on one address.
    if (!safeReadPendingMutations().some(isAnnotationOp)) return 0;
    const generation = contextGeneration.current;
    let inFlight = flushInFlight.current;
    if (!inFlight) {
      inFlight = (async () => flushPendingMutations({
        'annotation.create': (payload) => createAnnotation(payload),
        'annotation.update': (payload) => updateAnnotation(payload.id, payload.patch),
        'annotation.delete': (payload) => deleteAnnotation(payload.id),
      }))();
      flushInFlight.current = inFlight;
    }
    let flushOutcome = null;
    try {
      flushOutcome = await inFlight;
    } catch {
      // The queue stops on failure instead of throwing; the remaining-ops
      // check below surfaces the pending-sync state either way.
    } finally {
      if (flushInFlight.current === inFlight) flushInFlight.current = null;
    }
    if (reloadAfterFlush) await load(undefined, true);
    const remaining = safeReadPendingMutations().filter(isAnnotationOp);
    if (generation === contextGeneration.current && flushOutcome?.flushed > 0) {
      setLastSavedAt(Date.now());
    }
    if (generation === contextGeneration.current && flushOutcome?.dropped > 0) {
      setError(`${flushOutcome.dropped} modification(s) en attente n’ont pas pu être synchronisées et ont été abandonnées.`);
    } else if (remaining.length > 0 && generation === contextGeneration.current) {
      setError('Annotations en attente de synchronisation.');
    }
    return remaining.length;
  }, [load]);

  // Coming online as authenticated: replay the guest queue, then reload so
  // pending locals are replaced by their server counterparts.
  useEffect(() => {
    if (!authenticated || !ready || !annotationIdentity) return undefined;
    void flushPending({ reloadAfterFlush: true });
    return undefined;
  }, [annotationIdentity, authenticated, flushPending, ready]);

  const create = useCallback(async ({ anchor, kind = 'highlight', color = 'yellow', body = '' }) => {
    if (!ready || !annotationIdentity || !anchor) return null;
    if (!authenticated) {
      // Guest path: queue locally and return the pending item immediately,
      // without the direct-write token (so `saving` never blocks guests).
      const localId = createLocalId();
      const payload = {
        sourcePath,
        ...(pdfMode ? { sourceRevision: annotationIdentity } : { artifactId: annotationIdentity }),
        anchor,
        kind,
        color,
        body,
        localId,
      };
      try {
        if (!enqueueMutation('annotation.create', payload)) {
          setError('File de modifications pleine sur cet appareil : annotation non enregistrée.');
          return null;
        }
      } catch (reason) {
        setError(reason.message || 'Annotation non enregistrée.');
        return null;
      }
      // Saved on this device; the pending count still wins in the header.
      setLastSavedAt(Date.now());
      const [pendingItem] = pendingAnnotationItems(
        [{ type: 'annotation.create', payload }],
        { sourcePath, annotationIdentity, pdfMode },
      );
      return pendingItem || {
        id: localId,
        pending: true,
        sourcePath,
        ...(pdfMode ? { sourceRevision: annotationIdentity } : { artifactId: annotationIdentity }),
        anchor,
        kind,
        color,
        body,
        status: 'active',
        page: anchor?.page,
        blockId: anchor?.blockId || '',
      };
    }
    // Authenticated: replay anything queued for this context first, so a
    // direct create never overtakes a still-pending guest create.
    if (pendingAnnotationItems(safeReadPendingMutations(), { sourcePath, annotationIdentity, pdfMode }).length > 0) {
      const generationBeforeFlush = contextGeneration.current;
      await flushPending({ reloadAfterFlush: true });
      if (generationBeforeFlush !== contextGeneration.current) return null;
    }
    const token = beginWrite();
    if (!token) return null;
    const { generation } = token;
    try {
      const payload = await createAnnotation({
        sourcePath,
        ...(pdfMode ? { sourceRevision: annotationIdentity } : { artifactId: annotationIdentity }),
        anchor,
        kind,
        color,
        body,
      });
      if (generation !== contextGeneration.current) return null;
      setLastSavedAt(Date.now());
      const item = payload.item;
      if (item?.id) {
        mutationVersion.current += 1;
        setServerItems((current) => [item, ...current.filter((entry) => entry.id !== item.id)]);
      }
      return item || null;
    } catch (reason) {
      if (generation !== contextGeneration.current) return null;
      if (reason.status === 401) onRequireAuth?.();
      setError(reason.message || 'Annotation non enregistrée.');
      return null;
    } finally {
      finishWrite(token);
    }
  }, [annotationIdentity, authenticated, beginWrite, finishWrite, flushPending, onRequireAuth, pdfMode, ready, sourcePath]);

  const update = useCallback(async (id, patch) => {
    const safePatch = pickAnnotationPatch(patch);
    if (typeof id === 'string' && id.startsWith('local-')) {
      // Pending local: the queue coalesces this patch into the pending
      // create. Build the merged item from the queued payload + patch.
      const queuedPayload = pendingCreatePayload(safeReadPendingMutations(), id)
        || pendingCreatePayload(pendingOps, id);
      const [mergedItem] = queuedPayload
        ? pendingAnnotationItems(
          [{ type: 'annotation.create', payload: { ...queuedPayload, ...safePatch } }],
          {
            sourcePath: queuedPayload.sourcePath || sourcePath,
            annotationIdentity: pdfMode
              ? (queuedPayload.sourceRevision ?? annotationIdentity)
              : (queuedPayload.artifactId ?? annotationIdentity),
            pdfMode,
          },
        )
        : [];
      try {
        enqueueMutation('annotation.update', { id, patch: safePatch });
      } catch (reason) {
        setError(reason.message || 'Annotation non modifiée.');
        return null;
      }
      setLastSavedAt(Date.now());
      if (mergedItem) return mergedItem;
      const existing = items.find((entry) => entry.id === id);
      return existing ? { ...existing, ...safePatch } : { id, ...safePatch, pending: true, status: 'active' };
    }
    if (!authenticated) {
      // Guest editing a server id (unusual, guests hold no server items):
      // queue the patch and apply it optimistically to the local copy.
      const existing = serverItems.find((entry) => entry.id === id);
      try {
        enqueueMutation('annotation.update', { id, patch: safePatch });
      } catch (reason) {
        setError(reason.message || 'Annotation non modifiée.');
        return null;
      }
      setLastSavedAt(Date.now());
      if (existing) {
        setServerItems((current) => current.map((entry) => (entry.id === id ? { ...entry, ...safePatch } : entry)));
        return { ...existing, ...safePatch };
      }
      return { id, ...safePatch };
    }
    const token = beginWrite();
    if (!token) return null;
    const { generation } = token;
    try {
      const payload = await updateAnnotation(id, patch);
      if (generation !== contextGeneration.current) return null;
      setLastSavedAt(Date.now());
      const item = payload.item;
      if (item?.id) {
        mutationVersion.current += 1;
        setServerItems((current) => current.map((entry) => {
          if (entry.id !== id) return entry;
          const stillNeedsReview = entry.status === 'needs-review' && (
            pdfMode ? (entry.legacy || entry.sourceRevision !== annotationIdentity) : entry.artifactId !== annotationIdentity
          );
          const status = stillNeedsReview ? 'needs-review' : item.status;
          return { ...entry, ...item, status };
        }));
      }
      return item || null;
    } catch (reason) {
      if (generation !== contextGeneration.current) return null;
      if (reason.status === 401) onRequireAuth?.();
      setError(reason.message || 'Annotation non modifiée.');
      return null;
    } finally {
      finishWrite(token);
    }
  }, [annotationIdentity, authenticated, beginWrite, finishWrite, items, onRequireAuth, pdfMode, pendingOps, serverItems, sourcePath]);

  const remove = useCallback(async (id) => {
    if (typeof id === 'string' && id.startsWith('local-')) {
      // Pending local: the queue cancels the pending create, and the item
      // disappears through the pending-ops subscription.
      try {
        enqueueMutation('annotation.delete', { id });
      } catch (reason) {
        setError(reason.message || 'Annotation non supprimée.');
        return false;
      }
      setLastSavedAt(Date.now());
      return true;
    }
    if (!authenticated) {
      try {
        enqueueMutation('annotation.delete', { id });
      } catch (reason) {
        setError(reason.message || 'Annotation non supprimée.');
        return false;
      }
      setLastSavedAt(Date.now());
      setServerItems((current) => current.filter((entry) => entry.id !== id));
      return true;
    }
    const token = beginWrite();
    if (!token) return false;
    const { generation } = token;
    try {
      await deleteAnnotation(id);
      if (generation !== contextGeneration.current) return false;
      setLastSavedAt(Date.now());
      mutationVersion.current += 1;
      setServerItems((current) => current.filter((entry) => entry.id !== id));
      return true;
    } catch (reason) {
      if (generation !== contextGeneration.current) return false;
      if (reason.status === 401) onRequireAuth?.();
      setError(reason.message || 'Annotation non supprimée.');
      return false;
    } finally {
      finishWrite(token);
    }
  }, [authenticated, beginWrite, finishWrite, onRequireAuth]);

  const reload = useCallback(() => load(undefined, true), [load]);

  return { items, loading, saving, error, create, update, remove, reload, lastSavedAt, pendingCount };
}
