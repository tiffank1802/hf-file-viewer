import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  clearAllOffline,
  getOfflineStorageStats,
  listOfflineFiles,
  reconcileOfflineFolder,
  removeOfflineFile,
  saveFileOffline,
  saveFolderOffline,
} from '../services/offlineStore.js';

export function useOfflineFiles() {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [offlineItems, setOfflineItems] = useState([]);
  const [stats, setStats] = useState({ count: 0, offlineBytes: 0, usage: 0, quota: 0, ratio: 0, quotaWarning: false });
  const [busyPaths, setBusyPaths] = useState(() => new Set());
  const [notice, setNotice] = useState('');

  const refresh = useCallback(async () => {
    try {
      const [items, nextStats] = await Promise.all([listOfflineFiles(), getOfflineStorageStats()]);
      setOfflineItems(items);
      setStats(nextStats);
    } catch {
      // Navigateur sans IndexedDB / Cache API
    }
  }, []);

  useEffect(() => {
    refresh();
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [refresh]);

  const offlinePaths = useMemo(() => new Set(offlineItems.map((item) => item.path)), [offlineItems]);

  const markBusy = (path, busy) => {
    setBusyPaths((prev) => {
      const next = new Set(prev);
      if (busy) next.add(path);
      else next.delete(path);
      return next;
    });
  };

  const saveFile = useCallback(async (item) => {
    if (!item?.path) return false;
    setNotice('');
    markBusy(item.path, true);
    try {
      const { stats: nextStats } = await saveFileOffline(item);
      if (nextStats.quotaWarning) {
        setNotice('Attention : le stockage local dépasse 80 % du quota du navigateur.');
      }
      await refresh();
      return true;
    } catch (error) {
      setNotice(error?.message || 'Impossible d’enregistrer ce fichier hors ligne.');
      return false;
    } finally {
      markBusy(item.path, false);
    }
  }, [refresh]);

  const saveFolder = useCallback(async (folderPath, items) => {
    setNotice('');
    const result = await saveFolderOffline(folderPath, items, {
      onProgress: ({ path }) => markBusy(path, true),
    });
    for (const item of items || []) {
      if (item?.path) markBusy(item.path, false);
    }
    if (result.skipped.length || result.failed.length) {
      const parts = [];
      if (result.saved.length) parts.push(`${result.saved.length} enregistré(s)`);
      if (result.skipped.length) parts.push(`${result.skipped.length} ignoré(s) (> 100 Mo)`);
      if (result.failed.length) parts.push(`${result.failed.length} échec(s)`);
      setNotice(parts.join(' · '));
    }
    await refresh();
    return result;
  }, [refresh]);

  const removeFile = useCallback(async (filePath) => {
    setNotice('');
    await removeOfflineFile(filePath);
    await refresh();
  }, [refresh]);

  const clearAll = useCallback(async () => {
    setNotice('');
    await clearAllOffline();
    await refresh();
  }, [refresh]);

  const reconcileFolder = useCallback(async (folderPath, liveItems) => {
    try {
      const purged = await reconcileOfflineFolder(folderPath, liveItems);
      if (purged.length) await refresh();
    } catch {
      // Ignore si IndexedDB indisponible
    }
  }, [refresh]);

  return {
    online,
    offlineItems,
    offlinePaths,
    busyPaths,
    stats,
    notice,
    setNotice,
    saveFile,
    saveFolder,
    removeFile,
    clearAll,
    reconcileFolder,
    refresh,
  };
}
