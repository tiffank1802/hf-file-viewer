import { useEffect, useRef, useState } from 'react';
import { FiLoader, FiPlus, FiTrash2, FiX } from 'react-icons/fi';
import {
  deleteConversation,
  guestHistoryEntryFor,
  listConversationsRaw,
  sanitizeHistoryError,
} from '../services/chatHistory';
import {
  formatHistoryDate,
  historyEntriesForAssistant,
  loadHistoryEntry,
} from './historyEntries';

// Past conversations for the current document. ReaderAssistant
// normally pre-fetches the entries for its inline strip and passes
// them in via the `entries` prop; without it this panel loads lazily
// on open, never on reader mount. Authenticated readers get the
// account conversations whose contextPath is this document (newest
// first); selecting one loads its stored messages and replaces the
// assistant log. Guests get their single device-cache entry,
// read-only. All dynamic text is rendered as React text (never
// HTML), so stored titles/previews cannot inject markup.
export default function ReaderHistoryPanel({
  sourcePath,
  authenticated = false,
  currentConversationId = null,
  // Entries pre-fetched by ReaderAssistant for its inline strip. When
  // provided (even empty), the panel skips its own lazy fetch — the
  // parent's single list call feeds both surfaces.
  entries: externalEntries = null,
  onClose,
  onSelectConversation,
  onNewConversation,
  onConversationDeleted,
}) {
  const [entries, setEntries] = useState([]);
  const [status, setStatus] = useState('loading');
  const [errorMessage, setErrorMessage] = useState('');
  const [actionError, setActionError] = useState('');
  const [loadingId, setLoadingId] = useState(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [reloadTick, setReloadTick] = useState(0);
  const deleteTimerRef = useRef(null);

  useEffect(() => () => {
    if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current);
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Parent-provided entries (ReaderAssistant strip fetch): no fetch
    // here. Deletes still work — the parent filters its own list via
    // onConversationDeleted and the new array flows back in.
    if (Array.isArray(externalEntries)) {
      setEntries(externalEntries);
      setStatus('ready');
      setErrorMessage('');
      return undefined;
    }
    if (!sourcePath) {
      setEntries([]);
      setStatus('ready');
      return undefined;
    }
    if (!authenticated) {
      setEntries(historyEntriesForAssistant(null, sourcePath, guestHistoryEntryFor(sourcePath), 20));
      setStatus('ready');
      return undefined;
    }
    setStatus('loading');
    setErrorMessage('');
    const controller = new AbortController();
    listConversationsRaw(controller.signal)
      .then((payload) => {
        if (cancelled) return;
        setEntries(historyEntriesForAssistant(payload, sourcePath, null, 20));
        setStatus('ready');
      })
      .catch((error) => {
        if (cancelled || error?.name === 'AbortError') return;
        setEntries([]);
        setErrorMessage(sanitizeHistoryError(error));
        setStatus('error');
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [authenticated, externalEntries, reloadTick, sourcePath]);

  const selectEntry = async (entry) => {
    if (loadingId) return;
    setActionError('');
    setLoadingId(entry.id || 'local');
    try {
      onSelectConversation?.(await loadHistoryEntry(entry, sourcePath));
    } catch (error) {
      setActionError(sanitizeHistoryError(error));
    } finally {
      setLoadingId(null);
    }
  };

  // Two-step delete, mirroring the clear-history button in
  // ReaderAssistant: the first click arms the button for three
  // seconds, the second deletes on the server and drops the entry.
  const requestDelete = async (entry) => {
    if (confirmDeleteId !== entry.id) {
      setConfirmDeleteId(entry.id);
      if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current);
      deleteTimerRef.current = setTimeout(() => setConfirmDeleteId(null), 3000);
      return;
    }
    if (deleteTimerRef.current) {
      clearTimeout(deleteTimerRef.current);
      deleteTimerRef.current = null;
    }
    setConfirmDeleteId(null);
    setActionError('');
    try {
      await deleteConversation(entry.id);
      setEntries((current) => current.filter((item) => item.id !== entry.id));
      onConversationDeleted?.(entry.id);
    } catch (error) {
      setActionError(sanitizeHistoryError(error));
    }
  };

  return (
    <section className="reader-history-panel" aria-label="Historique des conversations">
      <div className="reader-history-actions">
        <button
          type="button"
          onClick={() => onNewConversation?.()}
        >
          <FiPlus aria-hidden="true" /> Nouvelle conversation
        </button>
        <button type="button" onClick={onClose} aria-label="Fermer l’historique">
          <FiX aria-hidden="true" />
        </button>
      </div>
      {status === 'loading' && (
        <p className="reader-history-state"><FiLoader aria-hidden="true" /> Chargement de l’historique…</p>
      )}
      {status === 'error' && (
        <div className="reader-history-state">
          <p title={errorMessage || undefined}>Historique indisponible</p>
          <button type="button" onClick={() => setReloadTick((tick) => tick + 1)}>Réessayer</button>
        </div>
      )}
      {status === 'ready' && entries.length === 0 && (
        <p className="reader-history-state">Aucune conversation pour ce document.</p>
      )}
      {actionError && (
        <p className="reader-history-state" title={actionError}>L’action a échoué. Réessayez.</p>
      )}
      {entries.map((entry) => (
        <div key={entry.id || 'local'} className="reader-history-item">
          <button
            type="button"
            onClick={() => void selectEntry(entry)}
            disabled={loadingId === (entry.id || 'local')}
            aria-current={entry.id && entry.id === currentConversationId ? 'true' : undefined}
          >
            <strong>{entry.title || 'Conversation sans titre'}</strong>
            {entry.preview && <small>{entry.preview}</small>}
            <small>
              {formatHistoryDate(entry.updatedAt)}
              {entry.local && <span className="reader-history-badge">Sur cet appareil</span>}
              {loadingId === (entry.id || 'local') && ' · Chargement…'}
            </small>
          </button>
          {authenticated && !entry.local && (
            <button
              type="button"
              className="reader-history-delete"
              onClick={() => void requestDelete(entry)}
              aria-label={confirmDeleteId === entry.id ? 'Confirmer la suppression' : `Supprimer la conversation : ${entry.title}`}
              title={confirmDeleteId === entry.id ? 'Confirmer la suppression' : 'Supprimer cette conversation'}
            >
              {confirmDeleteId === entry.id ? <span>Confirmer ?</span> : <FiTrash2 aria-hidden="true" />}
            </button>
          )}
        </div>
      ))}
    </section>
  );
}
