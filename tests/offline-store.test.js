import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clearAllOffline,
  getOfflineFileResponse,
  getOfflineStorageStats,
  listOfflineFiles,
  MAX_OFFLINE_FILE_BYTES,
  reconcileOfflineFolder,
  removeOfflineFile,
  saveFileOffline,
  saveFolderOffline,
} from '../src/services/offlineStore.js';

function createMocks({ quota = 1024 * 1024 * 1024, usageBase = 0 } = {}) {
  const metaMap = new Map();
  const cacheMap = new Map();
  const meta = {
    async get(key) { return metaMap.get(key) ?? null; },
    async put(record) { metaMap.set(record.path, record); },
    async delete(key) { metaMap.delete(key); },
    async getAll() { return Array.from(metaMap.values()); },
    async clear() { metaMap.clear(); },
  };
  const cache = {
    async put(key, response) { cacheMap.set(key, response); },
    async match(key) { return cacheMap.get(key) ?? undefined; },
    async delete(key) { return cacheMap.delete(key); },
    async keys() { return Array.from(cacheMap.keys()); },
  };
  const deps = {
    meta,
    openCache: async () => cache,
    fetchFn: async () => new Response('contenu-hors-ligne', {
      status: 200,
      headers: { 'Content-Type': 'text/plain', ETag: '"e1"' },
    }),
    estimateStorage: async () => ({
      usage: usageBase + Array.from(metaMap.values()).reduce((s, r) => s + r.size, 0),
      quota,
    }),
  };
  return { deps, metaMap, cacheMap };
}

test('saveFileOffline stocke le fichier, expose getOfflineFileResponse et removeOfflineFile', async () => {
  const { deps, metaMap, cacheMap } = createMocks();
  const { record, stats } = await saveFileOffline(
    { path: 'GM/cours.txt', name: 'cours.txt', type: 'file', size: 18 },
    { deps },
  );
  assert.equal(record.parentPath, 'GM');
  assert.equal(stats.count, 1);
  assert.equal(metaMap.size, 1);
  assert.equal(cacheMap.size, 1);

  const cached = await getOfflineFileResponse('GM/cours.txt', deps);
  assert.equal(await cached.text(), 'contenu-hors-ligne');

  await removeOfflineFile('GM/cours.txt', deps);
  assert.equal((await listOfflineFiles(deps)).length, 0);
  assert.equal(cacheMap.size, 0);
});

test('saveFileOffline refuse les fichiers > 100 Mo', async () => {
  const { deps } = createMocks();
  await assert.rejects(
    () => saveFileOffline(
      { path: 'GM/huge.zip', name: 'huge.zip', type: 'file', size: MAX_OFFLINE_FILE_BYTES + 1 },
      { deps },
    ),
    /limite hors ligne/,
  );
});

test('getOfflineStorageStats lève quotaWarning >= 80 % et refuse quand plein', async () => {
  const { deps } = createMocks({ quota: 1000, usageBase: 850 });
  const stats = await getOfflineStorageStats(deps);
  assert.equal(stats.quotaWarning, true);

  await assert.rejects(
    () => saveFileOffline({ path: 'GM/big.txt', name: 'big.txt', type: 'file', size: 200 }, { deps }),
    /insuffisant/,
  );
});

test('saveFolderOffline ignore les fichiers > 100 Mo et compte les réussites', async () => {
  const { deps } = createMocks();
  const res = await saveFolderOffline('GM', [
    { path: 'GM/a.txt', name: 'a.txt', type: 'file', size: 10 },
    { path: 'GM/dir', name: 'dir', type: 'directory' },
    { path: 'GM/huge.iso', name: 'huge.iso', type: 'file', size: MAX_OFFLINE_FILE_BYTES + 10 },
  ], { deps });
  assert.equal(res.saved.length, 1);
  assert.equal(res.skipped.length, 1);
  assert.equal(res.failed.length, 0);
});

test('reconcileOfflineFolder purge les copies fantômes supprimées côté serveur', async () => {
  const { deps, metaMap, cacheMap } = createMocks();
  await saveFileOffline({ path: 'GM/keep.txt', name: 'keep.txt', type: 'file', size: 10 }, { deps });
  await saveFileOffline({ path: 'GM/ghost.txt', name: 'ghost.txt', type: 'file', size: 10 }, { deps });
  await saveFileOffline({ path: 'GC/other.txt', name: 'other.txt', type: 'file', size: 10 }, { deps });

  const purged = await reconcileOfflineFolder('GM', [{ path: 'GM/keep.txt', type: 'file' }], deps);
  assert.deepEqual(purged, ['GM/ghost.txt']);
  assert.equal(metaMap.has('GM/keep.txt'), true);
  assert.equal(metaMap.has('GM/ghost.txt'), false);
  assert.equal(metaMap.has('GC/other.txt'), true);
  assert.equal(cacheMap.size, 2);

  await clearAllOffline(deps);
  assert.equal(metaMap.size, 0);
  assert.equal(cacheMap.size, 0);
});
