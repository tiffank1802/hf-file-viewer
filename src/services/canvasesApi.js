/**
 * Canvases (infinite-canvas notes) API + local mirror.
 *
 * Server contract (Worker, D1-backed; only `d1_` sessions are served,
 * other cookies get a Go-proxy 404):
 *   GET    /api/canvases      -> {ok, enabled, canvases:[metadata]}
 *   POST   /api/canvases      -> 201 {ok, canvas:{...,elements:[]}}
 *   GET    /api/canvases/:id  -> {ok, canvas:{...,elements:[...]}}
 *   PUT    /api/canvases/:id  -> {ok, canvas}
 *   DELETE /api/canvases/:id  -> {ok:true}
 *
 * A 404/501 (or `enabled:false`) means "server unavailable": callers
 * fall back to the local mirror seamlessly. Canvases are the user's
 * private content: the mirror lives only on their device and sync
 * targets only their own account.
 */

import { apiCredentials, apiUrl } from '../utils/runtime.js';
import { sanitizeElements } from '../notes/canvasModel.js';
import { enqueueMutation, flushPendingMutations } from './mutationQueue.js';

export const CANVASES_CACHE_KEY = 'enise-canvases-cache-v1';
export const CANVASES_CHANGED_EVENT = 'enise-canvases-changed';
export const MAX_LOCAL_CANVASES = 20;
export const MAX_LOCAL_CACHE_BYTES = 1.5 * 1024 * 1024;

let memoryCache = null;
let storageBroken = false;

async function request(path, { method = 'GET', body, signal } = {}) {
  const response = await fetch(apiUrl(path), {
    method,
    credentials: apiCredentials(),
    headers: {
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || 'Notes indisponibles.');
    error.status = response.status;
    throw error;
  }
  if (payload && payload.enabled === false) {
    const error = new Error(payload.error || 'Notes indisponibles sur ce serveur.');
    error.status = 501;
    throw error;
  }
  return payload;
}

/** True when the response says the canvases server is not available here. */
export function isServerUnavailableError(error) {
  return Boolean(error && (error.status === 404 || error.status === 501));
}

export function isLocalCanvasId(id) {
  return typeof id === 'string' && id.startsWith('local-');
}

export function listCanvases(signal) {
  return request('/api/canvases', { signal });
}

export async function getCanvas(id) {
  const payload = await request(`/api/canvases/${encodeURIComponent(id)}`);
  const canvas = payload.canvas;
  return canvas && typeof canvas === 'object'
    ? { ...canvas, elements: sanitizeElements(canvas.elements) }
    : canvas;
}

export async function createCanvas({ title, documentPath, background, section } = {}) {
  const payload = await request('/api/canvases', {
    method: 'POST',
    body: {
      ...(title != null ? { title } : {}),
      ...(documentPath != null ? { documentPath } : {}),
      ...(background != null ? { background } : {}),
      ...(section != null ? { section } : {}),
    },
  });
  return payload.canvas;
}

export async function saveCanvas(id, { title, elements, background, section } = {}) {
  const payload = await request(`/api/canvases/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: {
      ...(title != null ? { title } : {}),
      elements: Array.isArray(elements) ? elements : [],
      ...(background != null ? { background } : {}),
      ...(section != null ? { section } : {}),
    },
  });
  return payload.canvas;
}

export async function deleteCanvas(id) {
  return request(`/api/canvases/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// -- Local mirror -------------------------------------------------------

function getStorage() {
  if (storageBroken) return null;
  try {
    const storage = typeof window !== 'undefined' ? window.localStorage : globalThis.localStorage;
    return storage ?? null;
  } catch {
    storageBroken = true;
    return null;
  }
}

function cloneCanvas(canvas) {
  try {
    return JSON.parse(JSON.stringify(canvas));
  } catch {
    return { ...(canvas ?? {}) };
  }
}

function notifyCanvasesChanged(detail = {}) {
  if (typeof window === 'undefined' || !window || typeof window.dispatchEvent !== 'function') return;
  try {
    if (typeof globalThis.CustomEvent === 'function') {
      window.dispatchEvent(new globalThis.CustomEvent(CANVASES_CHANGED_EVENT, { detail }));
    }
  } catch {
    // Consumers without a working CustomEvent still re-read the mirror.
  }
}

/**
 * Full canvas objects mirrored on this device, oldest last.
 * Returns [] when storage is unavailable or unreadable.
 */
const LOCAL_CANVAS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function isExpiredMirrorEntry(canvas) {
  let at = Date.parse(String(canvas?.updatedAt || ''));
  if (Number.isNaN(at) && String(canvas?.updatedAt || '').includes(' ')) {
    at = Date.parse(`${String(canvas.updatedAt).replace(' ', 'T')}Z`);
  }
  return Number.isFinite(at) && Date.now() - at > LOCAL_CANVAS_TTL_MS;
}

export function readLocalCanvases() {
  const clean = (list) => (Array.isArray(list) ? list : [])
    .filter((canvas) => canvas && typeof canvas === 'object' && canvas.id != null && !isExpiredMirrorEntry(canvas))
    .map((canvas) => ({ ...canvas, id: String(canvas.id), elements: sanitizeElements(canvas.elements) }));
  const storage = getStorage();
  if (!storage) return memoryCache ? clean(memoryCache.canvases.map(cloneCanvas)) : [];
  try {
    const raw = storage.getItem(CANVASES_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.canvases)) return [];
    return clean(parsed.canvases);
  } catch {
    storageBroken = true;
    return memoryCache ? clean(memoryCache.canvases.map(cloneCanvas)) : [];
  }
}

export function readLocalCanvas(id) {
  if (id == null) return null;
  return readLocalCanvases().find((canvas) => String(canvas.id) === String(id)) ?? null;
}

function writeCache(canvases) {
  const cache = { savedAt: new Date().toISOString(), canvases };
  memoryCache = cache;
  const serialized = JSON.stringify(cache);
  // Cap policy: keep at most 20 canvases (oldest by updatedAt dropped).
  // Past ~1.5MB we keep everything but warn: silently trimming private
  // note content would be worse than a console warning.
  if (serialized.length > MAX_LOCAL_CACHE_BYTES) {
    console.warn(
      `[canvasesApi] Local canvas mirror exceeds ${MAX_LOCAL_CACHE_BYTES} bytes; keeping all canvases (no silent trim).`,
    );
  }
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(CANVASES_CACHE_KEY, serialized);
  } catch {
    // Quota or blocked storage: the in-memory mirror above takes over.
    storageBroken = true;
  }
}

/** Upsert one full canvas in the mirror (newest snapshot wins). */
export function writeLocalCanvas(canvas) {
  if (!canvas || canvas.id == null) return null;
  const stored = {
    ...cloneCanvas(canvas),
    id: String(canvas.id),
    title: typeof canvas.title === 'string' ? canvas.title : '',
    documentPath: canvas.documentPath ?? null,
    elements: Array.isArray(canvas.elements) ? canvas.elements : [],
    updatedAt: canvas.updatedAt || new Date().toISOString(),
    createdAt: canvas.createdAt || canvas.updatedAt || new Date().toISOString(),
  };
  let canvases = readLocalCanvases().filter((item) => String(item.id) !== stored.id);
  canvases.unshift(stored);
  // Drop the oldest beyond the cap (list is most-recent-first here, but
  // sort defensively by updatedAt so the cap always drops real oldest).
  if (canvases.length > MAX_LOCAL_CANVASES) {
    canvases = [...canvases]
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      .slice(0, MAX_LOCAL_CANVASES);
  }
  writeCache(canvases);
  return stored;
}

export function deleteLocalCanvas(id) {
  if (id == null) return false;
  const canvases = readLocalCanvases().filter((canvas) => String(canvas.id) !== String(id));
  writeCache(canvases);
  return true;
}

function generateLocalId() {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
    try {
      return `local-${cryptoObject.randomUUID()}`;
    } catch {
      // Fall through to the timestamp fallback below.
    }
  }
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function titleFromDocumentPath(documentPath) {
  const base = String(documentPath || '').split('/').filter(Boolean).at(-1) || '';
  return base.replace(/\.[^.]+$/, '');
}

/** Create a guest canvas persisted only in the local mirror. */
export function createLocalCanvas({ title = '', documentPath = null } = {}) {
  const now = new Date().toISOString();
  const canvas = {
    id: generateLocalId(),
    title,
    documentPath,
    elements: [],
    createdAt: now,
    updatedAt: now,
    local: true,
  };
  writeLocalCanvas(canvas);
  return cloneCanvas(canvas);
}

/** Replace a local-* id with the server canvas after a successful sync. */
export function remapLocalCanvas(oldId, serverCanvas) {
  if (!serverCanvas?.id) return null;
  deleteLocalCanvas(oldId);
  const stored = writeLocalCanvas({ ...serverCanvas, local: false });
  notifyCanvasesChanged({ oldId: String(oldId), newId: String(serverCanvas.id), canvas: cloneCanvas(stored) });
  return stored;
}

// -- Smart save / document lookup ---------------------------------------

/**
 * Push one canvas to the server. Local (guest-created) canvases are
 * POSTed first, then PUT with their elements, then remapped in the
 * mirror. For document-linked canvases a retry after a partial sync
 * reuses the server canvas found by documentPath instead of creating
 * a duplicate. Throws when the server is unavailable.
 */
async function syncCanvasToServer(canvas) {
  const snapshot = cloneCanvas(canvas) ?? {};
  let serverCanvas = null;
  if (isLocalCanvasId(snapshot.id)) {
    if (snapshot.documentPath) {
      try {
        const { canvases = [] } = await listCanvases();
        const existing = canvases.find((item) => item.documentPath === snapshot.documentPath);
        if (existing) serverCanvas = existing;
      } catch {
        // Lookup is best-effort; creation below is the fallback.
      }
    }
    if (!serverCanvas) {
      serverCanvas = await createCanvas({
        title: snapshot.title ?? '',
        documentPath: snapshot.documentPath ?? undefined,
        background: snapshot.background ?? undefined,
        section: snapshot.section ?? undefined,
      });
    }
    const saved = await saveCanvas(serverCanvas.id, {
      title: snapshot.title ?? '',
      elements: Array.isArray(snapshot.elements) ? snapshot.elements : [],
      background: snapshot.background ?? undefined,
      section: snapshot.section ?? undefined,
    });
    const merged = saved && typeof saved === 'object' ? saved : { ...serverCanvas, ...snapshot, id: serverCanvas.id };
    return remapLocalCanvas(snapshot.id, merged) ?? merged;
  }
  const saved = await saveCanvas(snapshot.id, {
    title: snapshot.title ?? '',
    elements: Array.isArray(snapshot.elements) ? snapshot.elements : [],
    background: snapshot.background ?? undefined,
    section: snapshot.section ?? undefined,
  });
  const merged = saved && typeof saved === 'object'
    ? saved
    : { ...snapshot };
  writeLocalCanvas({ ...merged, elements: Array.isArray(merged.elements) ? merged.elements : snapshot.elements });
  return merged;
}

function queueCanvasUpsert(canvas, userId) {
  const stored = writeLocalCanvas({ ...cloneCanvas(canvas), local: isLocalCanvasId(canvas?.id) ? true : canvas?.local });
  enqueueMutation('canvas.upsert', { canvas: cloneCanvas(stored) }, { ownerUserId: userId || null });
  return stored;
}

/**
 * Save a canvas, server-first when authenticated. On any failure (or
 * for guests) the canvas is mirrored locally and queued as
 * 'canvas.upsert' for the next login flush; returns {queued:true}.
 */
export async function saveCanvasSmart(canvas, { isAuthenticated = false, userId = null } = {}) {
  if (!canvas || canvas.id == null) return { queued: false, canvas: null };
  if (isAuthenticated) {
    try {
      const saved = await syncCanvasToServer(canvas);
      return { queued: false, canvas: saved };
    } catch {
      // Server unavailable (404/501, offline...): local-first fallback.
    }
  }
  const stored = queueCanvasUpsert(canvas, userId);
  return { queued: true, canvas: stored };
}

/**
 * Flush queued 'canvas.upsert' ops (guest -> authenticated transition).
 * The local-* POST-then-PUT + remap logic lives in syncCanvasToServer,
 * not in the generic queue executors.
 */
export function flushCanvasQueue(userId = null) {
  return flushPendingMutations({
    'canvas.upsert': async (payload) => {
      const canvas = payload?.canvas;
      if (!canvas || canvas.id == null) return;
      await syncCanvasToServer(canvas);
    },
  }, { ownerUserId: userId || null });
}

/**
 * Find (or create) the canvas attached to a document. Tries the server
 * first (list, then create); on any server failure falls back to the
 * local mirror, creating a local-* canvas there. Used by the PDF
 * viewer's notes button. Always resolves to a full canvas object.
 */
export async function getOrCreateCanvasForDocument(documentPath) {
  const targetPath = documentPath ? String(documentPath) : null;
  if (targetPath) {
    try {
      const { canvases = [] } = await listCanvases();
      const existing = canvases.find((item) => item.documentPath === targetPath);
      if (existing) {
        let full = existing;
        try {
          full = await getCanvas(existing.id);
        } catch {
          full = { ...existing, elements: [] };
        }
        writeLocalCanvas({ ...full, elements: Array.isArray(full.elements) ? full.elements : [] });
        return { ...full, elements: Array.isArray(full.elements) ? full.elements : [] };
      }
      const created = await createCanvas({
        title: titleFromDocumentPath(targetPath),
        documentPath: targetPath,
      });
      const full = { ...created, elements: Array.isArray(created.elements) ? created.elements : [] };
      writeLocalCanvas(full);
      return full;
    } catch {
      // Server unavailable: local mirror is authoritative.
    }
    const localExisting = readLocalCanvases().find((canvas) => canvas.documentPath === targetPath);
    if (localExisting) return { ...localExisting, elements: Array.isArray(localExisting.elements) ? localExisting.elements : [] };
  }
  return createLocalCanvas({
    title: targetPath ? titleFromDocumentPath(targetPath) : '',
    documentPath: targetPath,
  });
}
