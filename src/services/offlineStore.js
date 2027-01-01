import { fileProxyUrl } from './api.js';
import { parentPath } from '../utils/files.js';

export const OFFLINE_CACHE_NAME = 'enise-offline-files-v1';
export const OFFLINE_DB_NAME = 'enise-offline-meta-v1';
export const OFFLINE_STORE_NAME = 'files';
export const MAX_OFFLINE_FILE_BYTES = 100 * 1024 * 1024; // 100 Mio / fichier
export const QUOTA_WARNING_RATIO = 0.8;

function cacheKeyFor(filePath) {
  return `https://enise-offline.local/file?path=${encodeURIComponent(filePath)}`;
}

function defaultOpenDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB indisponible dans ce navigateur.'));
      return;
    }
    const req = indexedDB.open(OFFLINE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(OFFLINE_STORE_NAME)) {
        const store = db.createObjectStore(OFFLINE_STORE_NAME, { keyPath: 'path' });
        store.createIndex('parentPath', 'parentPath', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Ouverture IndexedDB impossible.'));
  });
}

function defaultMetaAdapter() {
  const run = async (mode, fn) => {
    const db = await defaultOpenDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(OFFLINE_STORE_NAME, mode);
        const store = tx.objectStore(OFFLINE_STORE_NAME);
        const req = fn(store);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };
  return {
    get: (path) => run('readonly', (s) => s.get(path)),
    put: (record) => run('readwrite', (s) => s.put(record)),
    delete: (path) => run('readwrite', (s) => s.delete(path)),
    getAll: () => run('readonly', (s) => s.getAll()),
    clear: () => run('readwrite', (s) => s.clear()),
  };
}

async function defaultOpenCache() {
  if (typeof caches === 'undefined') {
    throw new Error('Cache API indisponible dans ce navigateur.');
  }
  return caches.open(OFFLINE_CACHE_NAME);
}

function resolveDeps(deps = {}) {
  return {
    meta: deps.meta || defaultMetaAdapter(),
    openCache: deps.openCache || defaultOpenCache,
    fetchFn: deps.fetchFn || ((...args) => globalThis.fetch(...args)),
    estimateStorage: deps.estimateStorage || (async () => {
      if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
        return navigator.storage.estimate();
      }
      return { usage: 0, quota: 0 };
    }),
  };
}

export async function listOfflineFiles(deps = {}) {
  const { meta } = resolveDeps(deps);
  const items = await meta.getAll();
  return Array.isArray(items)
    ? items.sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')))
    : [];
}

export async function getOfflineStorageStats(deps = {}) {
  const { meta, estimateStorage } = resolveDeps(deps);
  const items = await meta.getAll().catch(() => []);
  const offlineBytes = (items || []).reduce((sum, item) => sum + Number(item?.size || 0), 0);
  let usage = offlineBytes;
  let quota = 0;
  try {
    const est = await estimateStorage();
    if (Number.isFinite(est?.usage)) usage = est.usage;
    if (Number.isFinite(est?.quota)) quota = est.quota;
  } catch {
    // Fallback offlineBytes
  }
  const ratio = quota > 0 ? usage / quota : 0;
  return {
    count: (items || []).length,
    offlineBytes,
    usage,
    quota,
    ratio,
    quotaWarning: quota > 0 && ratio >= QUOTA_WARNING_RATIO,
  };
}

export async function saveFileOffline(item, options = {}) {
  const { signal, maxBytes = MAX_OFFLINE_FILE_BYTES } = options;
  const { meta, openCache, fetchFn } = resolveDeps(options.deps);
  if (!item?.path || item.type === 'directory') {
    throw new Error('Seuls les fichiers peuvent être enregistrés hors ligne.');
  }
  if (Number(item.size) > maxBytes) {
    throw new Error(`Ce fichier dépasse la limite hors ligne (${Math.round(maxBytes / (1024 * 1024))} Mo).`);
  }

  const statsBefore = await getOfflineStorageStats(options.deps);
  if (statsBefore.quota > 0 && item.size > 0 && statsBefore.usage + item.size > statsBefore.quota * 0.95) {
    throw new Error('Espace de stockage navigateur insuffisant pour enregistrer ce fichier.');
  }

  const res = await fetchFn(fileProxyUrl(item.path, false), { signal });
  if (!res.ok) {
    throw new Error(`Impossible de télécharger « ${item.name || item.path} » (${res.status}).`);
  }

  const blob = await res.blob();
  if (blob.size > maxBytes) {
    throw new Error(`Ce fichier dépasse la limite hors ligne (${Math.round(maxBytes / (1024 * 1024))} Mo).`);
  }
  if (statsBefore.quota > 0 && statsBefore.usage + blob.size > statsBefore.quota * 0.95) {
    throw new Error('Espace de stockage navigateur insuffisant pour enregistrer ce fichier.');
  }

  const contentType = res.headers.get('Content-Type') || blob.type || 'application/octet-stream';
  const cache = await openCache();
  await cache.put(
    cacheKeyFor(item.path),
    new Response(blob, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(blob.size),
      },
    }),
  );

  const record = {
    path: item.path,
    name: item.name || item.path.split('/').pop() || item.path,
    kind: item.kind || 'file',
    size: blob.size,
    contentType,
    etag: res.headers.get('ETag') || item.etag || '',
    mtime: item.mtime || '',
    parentPath: parentPath(item.path),
    savedAt: new Date().toISOString(),
  };
  await meta.put(record);
  const stats = await getOfflineStorageStats(options.deps);
  return { record, stats };
}

export async function saveFolderOffline(folderPath, items, options = {}) {
  const { signal, onProgress, maxBytes = MAX_OFFLINE_FILE_BYTES } = options;
  const files = (items || []).filter((item) => item && item.type !== 'directory');
  const saved = [];
  const skipped = [];
  const failed = [];

  for (let i = 0; i < files.length; i += 1) {
    if (signal?.aborted) break;
    const item = files[i];
    onProgress?.({ current: i + 1, total: files.length, path: item.path, name: item.name });
    if (Number(item.size) > maxBytes) {
      skipped.push({ path: item.path, reason: 'size-limit' });
      continue;
    }
    try {
      const result = await saveFileOffline(item, options);
      saved.push(result.record);
    } catch (error) {
      failed.push({ path: item.path, reason: error?.message || 'Erreur' });
    }
  }
  return { folderPath, saved, skipped, failed };
}

export async function removeOfflineFile(filePath, deps = {}) {
  const { meta, openCache } = resolveDeps(deps);
  const cache = await openCache().catch(() => null);
  if (cache) await cache.delete(cacheKeyFor(filePath)).catch(() => {});
  await meta.delete(filePath);
}

export async function clearAllOffline(deps = {}) {
  const { meta, openCache } = resolveDeps(deps);
  const cache = await openCache().catch(() => null);
  if (cache) {
    const keys = await cache.keys().catch(() => []);
    for (const key of keys) {
      await cache.delete(key).catch(() => {});
    }
  }
  await meta.clear();
}

export async function getOfflineFileResponse(filePath, deps = {}) {
  const { openCache } = resolveDeps(deps);
  const cache = await openCache().catch(() => null);
  if (!cache) return null;
  const match = await cache.match(cacheKeyFor(filePath));
  return match || null;
}

export async function getOfflineBlobUrl(filePath, deps = {}) {
  const response = await getOfflineFileResponse(filePath, deps);
  if (!response) return null;
  const blob = await response.blob();
  return URL.createObjectURL(blob);
}

/**
 * Purge les copies fantômes : supprime tout fichier enregistré hors ligne
 * dont le dossier parent correspond à `folderPath` mais qui n'existe plus
 * dans la liste renvoyée par le serveur.
 */
export async function reconcileOfflineFolder(folderPath, liveItems, deps = {}) {
  const { meta, openCache } = resolveDeps(deps);
  const cleanFolder = String(folderPath || '').replace(/^\/+|\/+$/g, '');
  const liveFilePaths = new Set(
    (liveItems || [])
      .filter((item) => item && item.type !== 'directory')
      .map((item) => item.path),
  );
  const all = await meta.getAll().catch(() => []);
  const purged = [];
  const cache = await openCache().catch(() => null);

  for (const record of all || []) {
    const recParent = String(record.parentPath ?? parentPath(record.path)).replace(/^\/+|\/+$/g, '');
    if (recParent !== cleanFolder) continue;
    if (!liveFilePaths.has(record.path)) {
      if (cache) await cache.delete(cacheKeyFor(record.path)).catch(() => {});
      await meta.delete(record.path).catch(() => {});
      purged.push(record.path);
    }
  }
  return purged;
}
