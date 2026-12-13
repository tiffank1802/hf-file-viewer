import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addFavorite,
  importFavorites,
  listFavorites,
  removeFavorite,
  setFavoriteNote,
} from '../services/favoritesApi.js';
import { drainLegacyFavorites, readLegacyFavorites } from '../services/favoritesLegacy.js';
import {
  clearPendingMutations,
  enqueueMutation,
  flushPendingMutations,
  pendingCount as countPendingMutations,
  readPendingMutations,
  subscribePendingMutations,
} from '../services/mutationQueue.js';
import {
  MAX_FAVORITE_NOTE,
  normalizeFavorite,
  normalizeFavoriteList,
  normalizeFavoritePath,
  planImport,
} from '../utils/favoritesEntry.js';

export const GUEST_FAVORITES_KEY = 'enise-guest-favorites-v1';

/**
 * Account favorites are read and written through the API and remain
 * the only source of truth once logged in. While logged out, edits
 * are kept on this device instead: the guest list below mirrors what
 * the user sees, and every change is also queued in the offline
 * mutation queue so it can be sent to the account after login.
 */

function guestStorage() {
  try {
    return typeof window !== 'undefined' ? window.localStorage : globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

const GUEST_FAVORITES_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function readGuestFavorites() {
  try {
    const raw = guestStorage()?.getItem(GUEST_FAVORITES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    // New format {savedAt, items}; plain arrays are pre-TTL mirrors and are
    // upgraded on next persist. Expired mirrors purge with the queue (7d).
    if (Array.isArray(parsed)) return normalizeFavoriteList(parsed);
    if (parsed && typeof parsed === 'object') {
      const savedAt = Date.parse(parsed.savedAt || '');
      if (!Number.isFinite(savedAt) || Date.now() - savedAt > GUEST_FAVORITES_TTL_MS) {
        clearGuestFavoritesStorage();
        return [];
      }
      return normalizeFavoriteList(Array.isArray(parsed.items) ? parsed.items : []);
    }
    return [];
  } catch {
    return [];
  }
}

function persistGuestFavorites(items) {
  const list = normalizeFavoriteList(items);
  try {
    const storage = guestStorage();
    if (!storage) return;
    if (list.length) {
      storage.setItem(
        GUEST_FAVORITES_KEY,
        JSON.stringify({ savedAt: new Date().toISOString(), items: list }),
      );
    } else storage.removeItem(GUEST_FAVORITES_KEY);
  } catch {
    // Blocked or full storage: the queue still holds the net changes.
  }
}

function clearGuestFavoritesStorage() {
  try {
    guestStorage()?.removeItem(GUEST_FAVORITES_KEY);
  } catch {
    // Nothing sensible to do when storage refuses the cleanup.
  }
}

export function useFavorites(user) {
  const userId = user?.id ?? null;
  const [serverItems, setServerItems] = useState([]);
  const [guestItems, setGuestItems] = useState(() => (userId ? [] : readGuestFavorites()));
  const [syncState, setSyncState] = useState(userId ? 'loading' : 'anonymous');
  const [syncError, setSyncError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [pendingCountState, setPendingCountState] = useState(() => countPendingMutations());
  const serverItemsRef = useRef(serverItems);
  const guestItemsRef = useRef(guestItems);
  const busyRef = useRef(false);

  const items = userId ? serverItems : guestItems;

  useEffect(() => { serverItemsRef.current = serverItems; }, [serverItems]);
  useEffect(() => { guestItemsRef.current = guestItems; }, [guestItems]);

  // Identity generation: a sync started for account A must never apply
  // its results (or drain guest storage) once the session switched to B.
  const generationRef = useRef(0);
  const pendingSyncRef = useRef(false);
  const syncRef = useRef(null);
  useEffect(() => { generationRef.current += 1; }, [userId]);

  useEffect(() => {
    setServerItems([]);
    serverItemsRef.current = [];
    setSyncError(null);
    setActionError(null);
    setSyncState(userId ? 'loading' : 'anonymous');
    if (!userId) {
      const guest = readGuestFavorites();
      guestItemsRef.current = guest;
      setGuestItems(guest);
    }
  }, [userId]);

  useEffect(() => {
    setPendingCountState(countPendingMutations());
    return subscribePendingMutations(() => {
      setPendingCountState(countPendingMutations());
    });
  }, []);

  const applyGuestItems = useCallback((next) => {
    guestItemsRef.current = next;
    setGuestItems(next);
    persistGuestFavorites(next);
  }, []);

  const sync = useCallback(async () => {
    if (!userId) return;
    if (busyRef.current) {
      // Identity may have changed mid-flight: re-run the latest sync after.
      pendingSyncRef.current = true;
      return;
    }
    const myGeneration = generationRef.current;
    const isStale = () => generationRef.current !== myGeneration;
    busyRef.current = true;
    setSyncState('loading');
    setSyncError(null);
    setActionError(null);
    try {
      // Flush only favorite types, before reading the account list, so
      // the list below already includes anything queued while logged
      // out. Annotation ops have no executor here: they stay queued
      // untouched for the reader hook instead of blocking favorites.
      const flushResult = await flushPendingMutations({
        'favorite.add': (payload) => addFavorite(payload),
        'favorite.remove': (payload) => removeFavorite({ path: payload.path }),
        'favorite.note': async (payload) => {
          const list = await listFavorites();
          if (list.unprovisioned || list.enabled === false) {
            throw new Error(list.error || 'Favoris indisponibles.');
          }
          const found = normalizeFavoriteList(list.items)
            .find((item) => item.path === normalizeFavoritePath(payload.path));
          if (!found) return;
          // normalizeFavoriteList drops rowId; recover it from the raw row.
          const raw = (Array.isArray(list.items) ? list.items : [])
            .find((item) => normalizeFavoritePath(item.path ?? item.filePath) === found.path);
          const rowId = raw?.rowId ?? raw?.$id ?? null;
          if (!rowId) return;
          await setFavoriteNote(rowId, payload.note);
        },
      });
      const favoriteRemaining = readPendingMutations()
        .filter((op) => typeof op.type === 'string' && op.type.startsWith('favorite.')).length;
      if (isStale()) return;

      const payload = await listFavorites();
      if (isStale()) return;
      if (payload.unprovisioned) {
        setServerItems([]);
        setSyncState('unprovisioned');
        setSyncError(payload.error || 'La table favorites est absente. Contacte l’administrateur pour vérifier le stockage.');
        return;
      }
      if (payload.enabled === false) {
        setServerItems([]);
        setSyncState('disabled');
        setSyncError(payload.error || 'Favoris du compte non configurés.');
        return;
      }
      let cloud = normalizeFavoriteList(payload.items);
      const legacy = readLegacyFavorites();
      const plan = planImport({ cloud, legacy });
      let remaining = [];
      if (plan.pending.length) {
        const pushed = await importFavorites(plan.pending);
        const saved = normalizeFavoriteList(pushed.saved);
        cloud = normalizeFavoriteList([...cloud, ...saved]);
        const failed = new Set((pushed.failed || []).map((item) => normalizeFavoritePath(item.path)));
        remaining = plan.pending.filter((entry) => failed.has(entry.path));
      }
      if (isStale()) return;
      if (legacy.length) drainLegacyFavorites(remaining);
      setServerItems(cloud);
      const pendingMessages = [];
      if (remaining.length) {
        pendingMessages.push(`${remaining.length} favori(s) de cet appareil n’ont pas rejoint le compte.`);
      }
      if (favoriteRemaining > 0) {
        pendingMessages.push(`${favoriteRemaining} modification(s) en attente de synchronisation.`);
      }
      if (flushResult.dropped > 0) {
        pendingMessages.push(`${flushResult.dropped} modification(s) n’ont pas pu être synchronisées et ont été abandonnées.`);
      }
      if (pendingMessages.length) {
        setSyncState('import');
        setSyncError(pendingMessages.join(' '));
      } else {
        setSyncState('synced');
      }
      // Drain the guest mirror only once no favorite op is left: the
      // account list now carries those favorites, and a failed flush
      // keeps the guest copy for the next attempt.
      if (!flushResult.error && favoriteRemaining === 0) {
        clearGuestFavoritesStorage();
        guestItemsRef.current = [];
        setGuestItems([]);
      }
    } catch (error) {
      if (!isStale()) {
        setSyncState(error?.status === 401 ? 'anonymous' : 'read-failed');
        setSyncError(error?.message || 'Lecture des favoris impossible.');
      }
    } finally {
      busyRef.current = false;
      if (pendingSyncRef.current) {
        pendingSyncRef.current = false;
        if (syncRef.current) void syncRef.current();
      }
    }
  }, [userId]);

  useEffect(() => { syncRef.current = sync; }, [sync]);

  useEffect(() => {
    if (!userId) return undefined;
    void sync();
    return undefined;
  }, [sync, userId]);

  const clearPendingLocal = useCallback(() => {
    clearPendingMutations();
    clearGuestFavoritesStorage();
    guestItemsRef.current = [];
    setGuestItems([]);
    setPendingCountState(0);
  }, []);

  const toggle = useCallback((entry) => {
    const path = normalizeFavoritePath(entry?.path);
    if (!path) return;
    if (!userId) {
      const known = guestItemsRef.current.find((item) => item.path === path);
      let draft = null;
      let next;
      if (known) {
        next = guestItemsRef.current.filter((item) => item.path !== path);
      } else {
        draft = normalizeFavorite({ ...entry, path });
        if (!draft) return;
        next = [...guestItemsRef.current, draft];
      }
      applyGuestItems(next);
      if (known) {
        enqueueMutation('favorite.remove', { path });
      } else {
        enqueueMutation('favorite.add', {
          path: draft.path,
          name: draft.name,
          type: draft.type,
          note: draft.note,
        });
      }
      setSyncState('anonymous');
      setActionError(null);
      return;
    }
    const known = serverItemsRef.current.find((item) => item.path === path);
    setActionError(null);
    if (known) {
      setServerItems((current) => current.filter((item) => item.path !== path));
      removeFavorite({ rowId: known.rowId, path })
        .catch((error) => {
          setServerItems((current) => (current.some((item) => item.path === path) ? current : [known, ...current]));
          setSyncState('write-failed');
          setActionError(error?.message || 'Suppression refusée.');
        });
      return;
    }
    const draft = normalizeFavorite({ ...entry, path });
    setServerItems((current) => [...current, draft]);
    addFavorite(draft)
      .then((payload) => {
        const saved = payload.item ? { ...draft, ...payload.item } : draft;
        setServerItems((current) => current.map((item) => (item.path === path ? saved : item)));
        setSyncState('synced');
      })
      .catch((error) => {
        setServerItems((current) => current.filter((item) => item.path !== path));
        setSyncState('write-failed');
        setActionError(error?.message || 'Enregistrement du favori refusé.');
      });
  }, [userId, applyGuestItems]);

  const setNote = useCallback(async (path, note) => {
    const normalizedPath = normalizeFavoritePath(path);
    if (!normalizedPath) return;
    const next = String(note ?? '').slice(0, MAX_FAVORITE_NOTE);
    if (!userId) {
      const target = guestItemsRef.current.find((item) => item.path === normalizedPath);
      if (!target) return;
      applyGuestItems(
        guestItemsRef.current.map((item) => (item.path === target.path ? { ...item, note: next } : item)),
      );
      enqueueMutation('favorite.note', { path: target.path, note: next });
      setActionError(null);
      return;
    }
    const target = serverItemsRef.current.find((item) => item.path === normalizedPath);
    if (!target?.rowId) return;
    const previous = target.note ?? '';
    setServerItems((current) => current.map((item) => (item.path === target.path ? { ...item, note: next } : item)));
    try {
      await setFavoriteNote(target.rowId, next);
    } catch (error) {
      setServerItems((current) => current.map((item) => (item.path === target.path ? { ...item, note: previous } : item)));
      setSyncState('write-failed');
      setActionError(error?.message || 'Note non enregistrée.');
    }
  }, [userId, applyGuestItems]);

  const paths = useMemo(() => items.map((item) => item.path), [items]);

  return {
    items,
    paths,
    toggle,
    setNote,
    clearPendingLocal,
    pendingCount: pendingCountState,
    sync: {
      state: syncState,
      error: syncError,
      actionError,
      clearActionError: () => setActionError(null),
      retry: sync,
    },
  };
}
