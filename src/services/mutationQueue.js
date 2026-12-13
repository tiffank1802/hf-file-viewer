/**
 * Offline mutation queue for changes made while logged out.
 *
 * Ops are persisted in localStorage so guest favorites (and, via the
 * reader hook, annotations) survive a reload and can be flushed to the
 * account after login. This is separate from recommendation events:
 * those carry bounded metadata only, while a queued op carries the
 * user's own content destined for their own account — exactly what
 * they would have sent while logged in.
 *
 * Op shape: { id, type, payload, createdAt (ISO), attempts }.
 * Types: 'favorite.add' (payload = item {path,name,type,note}),
 * 'favorite.remove' ({path}), 'favorite.note' ({path,note}),
 * 'annotation.create' ({sourcePath, sourceRevision?, artifactId?,
 * anchor, kind, color, body, localId}), 'annotation.update'
 * ({id, patch}), 'annotation.delete' ({id}).
 */

import { normalizeFavoritePath } from '../utils/favoritesEntry.js';

export const PENDING_MUTATIONS_KEY = 'enise-pending-mutations-v1';
export const MUTATIONS_CHANGED_EVENT = 'enise-mutations-changed';
export const MAX_PENDING_MUTATIONS = 200;

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 5;

let memoryOps = [];
let storageBroken = false;
let idCounter = 0;
let dispatchingSelf = false;
let flushChain = Promise.resolve();
const listeners = new Set();

function clone(value) {
  if (value == null || typeof value !== 'object') return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return Array.isArray(value) ? [...value] : { ...value };
  }
}

function cloneOp(op) {
  return { ...op, payload: clone(op.payload ?? {}) };
}

function generateMutationId() {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
    try {
      return cryptoObject.randomUUID();
    } catch {
      // Fall through to the timestamp/counter fallback below.
    }
  }
  idCounter += 1;
  return `${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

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

function normalizeLoadedOp(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.type !== 'string' || !raw.type) return null;
  let createdAt = '';
  if (typeof raw.createdAt === 'string') createdAt = raw.createdAt;
  else if (typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)) {
    createdAt = new Date(raw.createdAt).toISOString();
  }
  const attempts = Number(raw.attempts);
  return {
    id: raw.id != null && raw.id !== '' ? String(raw.id) : generateMutationId(),
    type: raw.type,
    payload: raw.payload && typeof raw.payload === 'object' ? clone(raw.payload) : {},
    createdAt,
    attempts: Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 0,
  };
}

/** Raw stored ops, with no expiry applied. Falls back to memory when needed. */
function loadRawOps() {
  const storage = getStorage();
  if (!storage) return memoryOps.map(cloneOp);
  try {
    const raw = storage.getItem(PENDING_MUTATIONS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalizeLoadedOp).filter(Boolean);
  } catch {
    // Unreadable storage (quota, private mode): keep serving the mirror.
    storageBroken = true;
    return memoryOps.map(cloneOp);
  }
}

function isExpired(op, now = Date.now()) {
  const createdAt = Date.parse(op.createdAt);
  if (Number.isNaN(createdAt)) return true;
  return now - createdAt > RETENTION_MS;
}

/** Stored ops with anything older than 7 days already dropped. */
function loadPendingOps() {
  const now = Date.now();
  return loadRawOps().filter((op) => !isExpired(op, now));
}

function notifyChanged(snapshotOps) {
  const snapshot = (snapshotOps ?? loadPendingOps()).map(cloneOp);
  for (const listener of [...listeners]) {
    try {
      listener(snapshot.map(cloneOp));
    } catch {
      // A broken subscriber must not break the queue.
    }
  }
  if (typeof window === 'undefined' || !window || typeof window.dispatchEvent !== 'function') return;
  dispatchingSelf = true;
  try {
    if (typeof globalThis.CustomEvent === 'function') {
      window.dispatchEvent(new globalThis.CustomEvent(MUTATIONS_CHANGED_EVENT, {
        detail: { count: snapshot.length },
      }));
    }
  } catch {
    // Consumers without a working CustomEvent still get the Set call above.
  } finally {
    dispatchingSelf = false;
  }
}

function writeOps(ops, { notifyChange = true } = {}) {
  const snapshot = ops.map(cloneOp);
  memoryOps = snapshot.map(cloneOp);
  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(PENDING_MUTATIONS_KEY, JSON.stringify(snapshot));
    } catch {
      // Quota or blocked storage: the in-memory mirror above takes over.
      storageBroken = true;
    }
  }
  if (notifyChange) notifyChanged(snapshot);
}

/**
 * Pending ops in insertion order. Reading purges ops older than
 * 7 days; the purge is written back silently (no notification).
 */
export function readPendingMutations() {
  const raw = loadRawOps();
  const now = Date.now();
  const fresh = raw.filter((op) => !isExpired(op, now));
  if (fresh.length !== raw.length) writeOps(fresh, { notifyChange: false });
  return fresh.map(cloneOp);
}

export function pendingCount() {
  return readPendingMutations().length;
}

export function removeMutation(id) {
  if (id == null) return false;
  const ops = loadPendingOps();
  const index = ops.findIndex((op) => String(op.id) === String(id));
  if (index < 0) return false;
  ops.splice(index, 1);
  writeOps(ops);
  return true;
}

export function clearPendingMutations() {
  writeOps([]);
}

/**
 * Test seam: replace the whole queue without notifying subscribers.
 * Ops are normalized (id/createdAt/attempts filled when missing) but
 * expiry is left to the next read, so tests can seed stale ops.
 */
export function __setPendingMutationsForTests(ops = []) {
  const seeded = (Array.isArray(ops) ? ops : []).map((raw) => {
    const normalized = normalizeLoadedOp(raw) ?? {
      id: generateMutationId(),
      type: 'unknown',
      payload: {},
      createdAt: new Date().toISOString(),
      attempts: 0,
    };
    if (!normalized.createdAt) normalized.createdAt = new Date().toISOString();
    return normalized;
  });
  writeOps(seeded, { notifyChange: false });
}

/**
 * Listen to queue changes in this tab (direct calls plus the
 * 'enise-mutations-changed' window event for manual dispatches) and
 * to 'storage' events for cross-tab changes. Returns unsubscribe.
 * The listener receives a snapshot of the pending ops.
 */
export function subscribePendingMutations(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  const call = () => {
    try {
      listener(readPendingMutations());
    } catch {
      // A broken subscriber must not break the queue.
    }
  };
  let customHandler = null;
  let storageHandler = null;
  if (typeof window !== 'undefined' && window && typeof window.addEventListener === 'function') {
    customHandler = () => {
      // Our own dispatch already notified the Set above; skip the echo.
      if (dispatchingSelf) return;
      call();
    };
    storageHandler = (event) => {
      if (event?.key != null && event.key !== PENDING_MUTATIONS_KEY) return;
      memoryOps = loadRawOps().map(cloneOp);
      call();
    };
    try {
      window.addEventListener(MUTATIONS_CHANGED_EVENT, customHandler);
      window.addEventListener('storage', storageHandler);
    } catch {
      customHandler = null;
      storageHandler = null;
    }
  }
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined' && window && typeof window.removeEventListener === 'function') {
      try {
        if (customHandler) window.removeEventListener(MUTATIONS_CHANGED_EVENT, customHandler);
        if (storageHandler) window.removeEventListener('storage', storageHandler);
      } catch {
        // Nothing sensible to do when teardown itself is refused.
      }
    }
  };
}

function favoritePathOf(payload) {
  if (!payload || typeof payload !== 'object') return '';
  return normalizeFavoritePath(payload.path ?? payload.item?.path ?? '');
}

function sameId(a, b) {
  return a != null && b != null && String(a) === String(b);
}

function mergeAddPayload(existingPayload, incomingPayload) {
  const incomingItem = incomingPayload?.item && typeof incomingPayload.item === 'object'
    ? incomingPayload.item
    : incomingPayload;
  if (existingPayload?.item && typeof existingPayload.item === 'object') {
    existingPayload.item = { ...existingPayload.item, ...clone(incomingItem ?? {}) };
    return existingPayload;
  }
  return { ...(existingPayload ?? {}), ...clone(incomingItem ?? {}) };
}

function setAddNote(payload, note) {
  if (payload?.item && typeof payload.item === 'object') payload.item = { ...payload.item, note };
  else if (payload && typeof payload === 'object') payload.note = note;
  return payload;
}

/**
 * Queue a mutation, coalescing with what is already pending so the
 * guest queue stays the net effect, not the keystroke history.
 * Returns the queued (or merged-into) op, or null when the op was
 * cancelled by coalescing or dropped because the queue is full.
 */
const ANNOTATION_PATCH_KEYS = ['body', 'color', 'status'];

export function enqueueMutation(type, payload, options = {}) {
  if (typeof type !== 'string' || !type) {
    console.warn('[mutationQueue] enqueueMutation called without a type; dropping.');
    return null;
  }
  let ops = loadPendingOps();
  const incoming = clone(payload ?? {});

  const pushOp = () => {
    if (ops.length >= MAX_PENDING_MUTATIONS) {
      console.warn(`[mutationQueue] Pending mutation cap (${MAX_PENDING_MUTATIONS}) reached; dropping new ${type} operation.`);
      return null;
    }
    const op = {
      id: generateMutationId(),
      type,
      payload: clone(incoming),
      // Set only when enqueued by an authenticated context; flushes for a
      // different account discard mismatched stamped ops (shared-browser
      // safety). Guest ops stay null (inheritable by the next login).
      ownerUserId: options?.ownerUserId || null,
      createdAt: new Date().toISOString(),
      attempts: 0,
    };
    ops.push(op);
    writeOps(ops);
    return cloneOp(op);
  };

  if (type === 'favorite.add') {
    const path = favoritePathOf(incoming);
    if (!path) {
      console.warn('[mutationQueue] favorite.add without a path; dropping.');
      return null;
    }
    // Re-adding cancels a pending removal: in the guest queue the two
    // ops refer to the same local-only item, so the pair nets out.
    const removeIndex = ops.findIndex(
      (op) => op.type === 'favorite.remove' && favoritePathOf(op.payload) === path,
    );
    if (removeIndex >= 0) {
      ops.splice(removeIndex, 1);
      ops = ops.filter(
        (op) => !(op.type === 'favorite.note' && favoritePathOf(op.payload) === path),
      );
      writeOps(ops);
      return null;
    }
    const addIndex = ops.findIndex(
      (op) => op.type === 'favorite.add' && favoritePathOf(op.payload) === path,
    );
    if (addIndex >= 0) {
      const existing = ops[addIndex];
      existing.payload = mergeAddPayload(existing.payload, incoming);
      writeOps(ops);
      return cloneOp(existing);
    }
    return pushOp();
  }

  if (type === 'favorite.remove') {
    const path = favoritePathOf(incoming);
    if (!path) {
      console.warn('[mutationQueue] favorite.remove without a path; dropping.');
      return null;
    }
    const addIndex = ops.findIndex(
      (op) => op.type === 'favorite.add' && favoritePathOf(op.payload) === path,
    );
    if (addIndex >= 0) {
      // Never reached the server: dropping the pending add is enough.
      ops.splice(addIndex, 1);
      ops = ops.filter(
        (op) => !(op.type === 'favorite.note' && favoritePathOf(op.payload) === path),
      );
      writeOps(ops);
      return null;
    }
    ops = ops.filter(
      (op) => !(op.type === 'favorite.note' && favoritePathOf(op.payload) === path),
    );
    const existingRemove = ops.find(
      (op) => op.type === 'favorite.remove' && favoritePathOf(op.payload) === path,
    );
    if (existingRemove) {
      writeOps(ops);
      return cloneOp(existingRemove);
    }
    return pushOp();
  }

  if (type === 'favorite.note') {
    const path = favoritePathOf(incoming);
    if (!path) {
      console.warn('[mutationQueue] favorite.note without a path; dropping.');
      return null;
    }
    const note = incoming.note ?? incoming.item?.note ?? '';
    const addIndex = ops.findIndex(
      (op) => op.type === 'favorite.add' && favoritePathOf(op.payload) === path,
    );
    if (addIndex >= 0) {
      const existing = ops[addIndex];
      existing.payload = setAddNote(existing.payload, note);
      writeOps(ops);
      return cloneOp(existing);
    }
    const noteIndex = ops.findIndex(
      (op) => op.type === 'favorite.note' && favoritePathOf(op.payload) === path,
    );
    if (noteIndex >= 0) {
      const existing = ops[noteIndex];
      existing.payload = { ...existing.payload, path, note };
      writeOps(ops);
      return cloneOp(existing);
    }
    return pushOp();
  }

  if (type === 'annotation.create') {
    const localId = incoming.localId;
    if (localId != null && localId !== '') {
      const existing = ops.find(
        (op) => op.type === 'annotation.create' && sameId(op.payload?.localId, localId),
      );
      if (existing) return cloneOp(existing);
    }
    return pushOp();
  }

  if (type === 'annotation.update') {
    const targetId = incoming.id;
    const rawPatch = incoming.patch && typeof incoming.patch === 'object' ? incoming.patch : {};
    // Allowlist patch keys (mirrors the Go update struct): a patch must
    // never overwrite sourcePath/identity/anchor of a queued create.
    const patch = {};
    for (const key of ANNOTATION_PATCH_KEYS) {
      if (key in rawPatch) patch[key] = clone(rawPatch[key]);
    }
    if (targetId != null) {
      const createIndex = ops.findIndex(
        (op) => op.type === 'annotation.create' && sameId(op.payload?.localId, targetId),
      );
      if (createIndex >= 0) {
        const existing = ops[createIndex];
        for (const [key, value] of Object.entries(patch)) {
          if (key === 'id' || key === 'localId') continue;
          existing.payload[key] = clone(value);
        }
        writeOps(ops);
        return cloneOp(existing);
      }
      const updateIndex = ops.findIndex(
        (op) => op.type === 'annotation.update' && sameId(op.payload?.id, targetId),
      );
      if (updateIndex >= 0) {
        const existing = ops[updateIndex];
        const previousPatch = existing.payload?.patch && typeof existing.payload.patch === 'object'
          ? existing.payload.patch
          : {};
        existing.payload = {
          ...existing.payload,
          patch: { ...previousPatch, ...clone(patch) },
        };
        writeOps(ops);
        return cloneOp(existing);
      }
    }
    return pushOp();
  }

  if (type === 'annotation.delete') {
    const targetId = incoming.id;
    if (targetId != null) {
      const createIndex = ops.findIndex(
        (op) => op.type === 'annotation.create' && sameId(op.payload?.localId, targetId),
      );
      if (createIndex >= 0) {
        ops.splice(createIndex, 1);
        ops = ops.filter(
          (op) => !(op.type === 'annotation.update' && sameId(op.payload?.id, targetId)),
        );
        writeOps(ops);
        return null;
      }
      ops = ops.filter(
        (op) => !(op.type === 'annotation.update' && sameId(op.payload?.id, targetId)),
      );
      const existingDelete = ops.find(
        (op) => op.type === 'annotation.delete' && sameId(op.payload?.id, targetId),
      );
      if (existingDelete) {
        writeOps(ops);
        return cloneOp(existingDelete);
      }
    }
    return pushOp();
  }

  if (type === 'canvas.upsert') {
    // Notes canvases: one pending snapshot per canvas id; the newest
    // snapshot replaces the queued payload instead of stacking upserts.
    const canvasId = incoming.canvas?.id;
    if (canvasId != null && canvasId !== '') {
      const existingIndex = ops.findIndex(
        (op) => op.type === 'canvas.upsert' && sameId(op.payload?.canvas?.id, canvasId),
      );
      if (existingIndex >= 0) {
        ops[existingIndex].payload = clone(incoming);
        writeOps(ops);
        return cloneOp(ops[existingIndex]);
      }
    }
    return pushOp();
  }

  return pushOp();
}

/**
 * Flush queued ops through the given executors, sequentially and in
 * createdAt order. Only ops whose type has an executor are handled;
 * other types (e.g. annotations during the favorites flush) are
 * skipped untouched and never block the handled ones.
 *
 * A failed op gets attempts++ persisted. Below MAX_ATTEMPTS the flush
 * stops and returns { flushed, remaining, error }; at MAX_ATTEMPTS the
 * op is dropped (console.error) and the flush continues. `remaining`
 * counts every op still queued, handled types or not.
 */
async function flushPendingMutationsInternal(executors = {}, options = {}) {
  let ops = loadPendingOps();
  const ordered = ops
    .map((op, index) => ({ op, index }))
    .sort((a, b) => {
      const timeA = Date.parse(a.op.createdAt) || 0;
      const timeB = Date.parse(b.op.createdAt) || 0;
      return timeA - timeB || a.index - b.index;
    })
    .map((entry) => entry.op);

  let flushed = 0;
  let dropped = 0;
  for (const snapshotOp of ordered) {
    const executor = executors?.[snapshotOp.type];
    if (typeof executor !== 'function') continue;
    // Reload before each step so changes queued while a previous
    // executor was awaiting are merged instead of overwritten.
    ops = loadPendingOps();
    const index = ops.findIndex((op) => String(op.id) === String(snapshotOp.id));
    if (index < 0) continue;
    const current = ops[index];
    // Owner-stamped ops never execute under a different account.
    if (options?.ownerUserId && current.ownerUserId && current.ownerUserId !== options.ownerUserId) {
      ops.splice(index, 1);
      writeOps(ops);
      dropped += 1;
      continue;
    }
    try {
      await executor(clone(current.payload), cloneOp(current));
    } catch (error) {
      const fresh = loadPendingOps();
      const failureIndex = fresh.findIndex((op) => String(op.id) === String(current.id));
      if (failureIndex < 0) {
        ops = fresh;
        continue;
      }
      const attempts = (Number(fresh[failureIndex].attempts) || 0) + 1;
      if (attempts >= MAX_ATTEMPTS) {
        fresh.splice(failureIndex, 1);
        ops = fresh;
        dropped += 1;
        writeOps(ops);
        console.error(
          `[mutationQueue] Dropping ${current.type} operation ${current.id} after ${attempts} failed attempts.`,
          error,
        );
        continue;
      }
      fresh[failureIndex] = { ...fresh[failureIndex], attempts };
      ops = fresh;
      writeOps(ops);
      return { flushed, dropped, remaining: ops.length, error };
    }
    ops = loadPendingOps().filter((op) => String(op.id) !== String(current.id));
    flushed += 1;
    writeOps(ops);
  }
  return { flushed, dropped, remaining: loadPendingOps().length, error: null };
}

/**
 * Public flush entry point. Calls are serialized on a module chain
 * (favorites on login must not race the reader's annotation flush):
 * a second flush waits for the first, then reloads the queue, so
 * neither can resurrect ops the other already removed.
 */
export function flushPendingMutations(executors = {}, options = {}) {
  const run = () => flushPendingMutationsInternal(executors, options);
  const result = flushChain.then(run, run);
  flushChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}
