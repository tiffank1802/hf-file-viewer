// Pure derivation of the reader header's save status.
//
// Precedence (highest first): saving > error > pending > saved > idle.
// - `saving` wins over everything: an in-flight write is the freshest fact.
// - `error` surfaces next, even when the queue still retains ops (a failed
//   flush keeps them queued) and even for authenticated direct-API failures,
//   so the user is never left believing a failed write was saved.
// - Pending queued ops beat `saved`: guest edits are safe on this device
//   but not yet on the account (`pending-guest`), while an authenticated
//   session with a non-empty queue is merely waiting to synchronize.
// - `saved` requires a numeric `lastSavedAt` timestamp from the hook.
// - `idle` means nothing was modified in this session. The header renders
//   nothing for `idle` (cleaner than a permanent "no changes" pill), so the
//   derivation still returns it explicitly instead of returning null.
//
// `now` is accepted so callers/tests can pin the current time without this
// module depending on the wall clock; the fixed labels do not use relative
// times, so it currently does not affect the result.
export function deriveSaveStatus({
  authenticated = false,
  saving = false,
  error = '',
  pendingCount = 0,
  lastSavedAt = null,
  now = Date.now(),
} = {}) {
  void now;
  if (saving) {
    return { kind: 'saving', label: 'Enregistrement…' };
  }
  if (error) {
    return { kind: 'error', label: 'Échec de sauvegarde — réessaie' };
  }
  if (Number(pendingCount) > 0) {
    return authenticated
      ? { kind: 'pending', label: 'Synchronisation en attente…' }
      : { kind: 'pending-guest', label: 'Modifications en attente — connecte-toi pour les sauvegarder' };
  }
  if (typeof lastSavedAt === 'number' && Number.isFinite(lastSavedAt)) {
    return { kind: 'saved', label: 'Modifications enregistrées' };
  }
  return { kind: 'idle', label: 'Aucune modification' };
}
