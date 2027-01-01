import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { FiArrowUp, FiClock, FiLoader, FiMessageCircle, FiRefreshCw, FiTrash2, FiX } from 'react-icons/fi';
import CitationLink from '../components/CitationLink';
import { useAuth } from '../hooks/useAuth';
import {
  appendExchange,
  deleteHistoryForDocument,
  flushGuestHistory,
  guestHistoryEntryFor,
  listConversationsRaw,
  loadHistoryForDocument,
  sanitizeHistoryError,
} from '../services/chatHistory';
import { CHAT_SURFACE, streamStudyChat } from '../services/studyStream';
import { formatHistoryDate, historyEntriesForAssistant, loadHistoryEntry } from './historyEntries';
import { AssistantMessageBody } from './markdownText';
import ReaderHistoryPanel from './ReaderHistoryPanel';
import { emitReaderMetric } from './readerMetrics';
import SuggestionPanel from './SuggestionPanel';
import { newlyStreamedCitations } from './streamCitations';
import { useSuggestions } from './useSuggestions';

// Document-scope presets (summary tab, whole-block fallback) keep their
// intent on submit instead of collapsing to the generic 'explain'.
const DOCUMENT_PRESET_INTENTS = new Set(['summary', 'explain-block']);

// History entries kept for this document: the inline strip shows the
// first 5, the full panel receives all 20 (its historical cap).
const HISTORY_STRIP_LIMIT = 5;
const HISTORY_PANEL_LIMIT = 20;

const ReaderAssistant = forwardRef(function ReaderAssistant({
  document,
  selection,
  askRequest,
  onAskHandled,
  stale = false,
  pdfIndex,
  getPDFContext,
  onCitation,
  onStreamCitation,
  onSuggestionOpen,
  onClose,
  onShowNotes,
  open = true,
  currentPage,
  authenticated = false,
}, ref) {
  const auth = useAuth();
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState(null);
  const [coverage, setCoverage] = useState(null);
  const [announcement, setAnnouncement] = useState('');
  const [presetIntent, setPresetIntent] = useState('');
  const [scopeChoice, setScopeChoice] = useState('');
  const [attachedAnchor, setAttachedAnchor] = useState(null);
  const [following, setFollowing] = useState(true);
  const [confirmClear, setConfirmClear] = useState(false);
  // Where the visible history actually lives: 'server' (account),
  // 'local' (this device only), 'error' (unavailable, see historyError)
  // or 'empty' (nothing shown yet). Surfaced as a compact header status
  // so a silent server fallback is visible to the reader.
  const [historyState, setHistoryState] = useState('empty');
  const [historyError, setHistoryError] = useState(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  // Entries for the inline history strip (and, passed through, the
  // full panel): fetched once per document/auth change below. The
  // refresh tick re-fetches after starting a new conversation so a
  // just-persisted thread appears when the log is emptied again.
  const [historyEntries, setHistoryEntries] = useState([]);
  const [historyEntriesRefresh, setHistoryEntriesRefresh] = useState(0);
  const [stripLoadingId, setStripLoadingId] = useState(null);
  const [suggestionFor, setSuggestionFor] = useState(null);
  const logRef = useRef(null);
  const inputRef = useRef(null);
  const abortRef = useRef(null);
  const idRef = useRef(0);
  // History persistence (services/chatHistory): the server conversation id
  // (null while guest/cache-only), a token guarding stale async loads
  // after a document change, the in-flight exchange captured at submit
  // time, and the set of assistant ids already persisted so a replayed
  // completion cannot store the same exchange twice.
  const conversationIdRef = useRef(null);
  const historyLoadTokenRef = useRef(0);
  const sourcePathRef = useRef(document?.sourcePath || '');
  const messagesRef = useRef([]);
  const pendingExchangeRef = useRef(null);
  const persistedExchangeIdsRef = useRef(new Set());
  const appendInFlightRef = useRef(null);
  const clearGenerationRef = useRef(0);
  const clearConfirmTimerRef = useRef(null);
  const wasAuthenticatedRef = useRef(undefined);
  const pdfMode = Boolean(document?.pdfMode);
  const ready = !stale && (pdfMode ? Boolean(document?.sourceRevision) : document?.status === 'structured-ready');
  const {
    suggestions,
    loading: suggestionsLoading,
    error: suggestionsError,
    load: loadSuggestions,
    clear: clearSuggestions,
  } = useSuggestions({
    sourceRevision: pdfMode ? (document?.sourceRevision || '') : '',
    artifactId: pdfMode ? '' : (document?.artifactId || ''),
  });

  const anchorForComposer = selection?.anchor || attachedAnchor;
  const composerScope = scopeChoice === 'selection' && !anchorForComposer ? 'document' : scopeChoice || (anchorForComposer ? 'selection' : 'document');

  const ask = useCallback(async (question, intent = 'explain-selection', anchor, requestedPage) => {
    const text = String(question || '').trim();
    if (!text || busy || abortRef.current || !ready || !document?.sourcePath) return;
    const startedAt = performance.now();
    setFollowing(true);
    setCoverage(null);
    setScope(null);
    clearSuggestions();
    setSuggestionFor(null);
    const sentScope = anchor ? selectionLabel(anchor) : requestedPage ? `Page ${requestedPage}` : 'Document';
    setAnnouncement('Recherche des preuves dans le document.');
    idRef.current += 1;
    const userID = `reader-user-${idRef.current}`;
    idRef.current += 1;
    const assistantID = `reader-assistant-${idRef.current}`;
    const history = pdfMode ? [] : messages
      .filter((message) => message.text && !message.pending)
      .slice(-6)
      .map((message) => ({ role: message.role, content: message.text }));
    setMessages((current) => [
      ...current,
      { id: userID, role: 'user', text, selection: anchor?.quote || '', sentScope },
      { id: assistantID, role: 'assistant', text: '', pending: true, citations: [] },
    ]);
    // Captured at submit time: completion handlers only receive assistant
    // deltas, so the user text/ids live here until the exchange completes.
    pendingExchangeRef.current = {
      userText: text,
      userId: userID,
      assistantId: assistantID,
      sourcePath: document.sourcePath,
      generation: clearGenerationRef.current,
    };
    setInput('');
    setBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;
    const patch = (recipe) => {
      setMessages((current) => current.map((message) => (
        message.id === assistantID ? recipe(message) : message
      )));
    };
    // Citations are surfaced as their [Sn] marker appears in the text, not
    // only on click. The accumulator survives a split or late citation packet,
    // and the Set keeps one answer from replaying the same evidence forever.
    let answerText = '';
    let citationTable = [];
    let sawDone = false;
    let sawStreamError = false;
    let lastStreamedCitation = null;
    const emittedCitations = new Set();
    const publishCitations = (value, table) => {
      for (const citation of newlyStreamedCitations(value, table, emittedCitations)) {
        lastStreamedCitation = citation;
        onStreamCitation?.(citation);
      }
    };
    // A preview is transient while the answer streams. Once done arrives, the
    // same evidence is replayed as final so the highlight stops being temporary.
    const finalizeCitation = (citation) => {
      if (!citation) return;
      const finalCitation = { ...citation };
      delete finalCitation.source;
      onStreamCitation?.(finalCitation, { final: true });
    };
    // Persist exactly once per completed exchange: the done event is the
    // authoritative completion point, and the persisted-id guard makes a
    // replayed done (or the clean-stream-end safety net below) harmless.
    // Cancelled and failed exchanges never persist — neither the partial
    // assistant text nor its user question — so a retry stays the single
    // stored copy of the exchange.
    const persistCompletedExchange = (finalText, finalCitations) => {
      const exchange = pendingExchangeRef.current;
      if (!exchange || exchange.assistantId !== assistantID) return;
      // A clear-history click between submit and completion wins: the
      // exchange that finishes afterwards is not stored.
      if (exchange.generation !== clearGenerationRef.current) return;
      if (persistedExchangeIdsRef.current.has(exchange.assistantId)) return;
      if (!String(finalText || '').trim()) return;
      persistedExchangeIdsRef.current.add(exchange.assistantId);
      const appendPromise = appendExchange({
        sourcePath: exchange.sourcePath,
        authenticated,
        conversationId: conversationIdRef.current,
        userText: exchange.userText,
        assistantText: finalText,
        citations: finalCitations || [],
        clientIds: { userId: exchange.userId, assistantId: exchange.assistantId },
        userId: auth.user?.id || auth.user?.$id || null,
      }).then((result) => {
        const { conversationId, stored, error } = result || {};
        const stillCurrent = sourcePathRef.current === exchange.sourcePath
          && exchange.generation === clearGenerationRef.current;
        if (conversationId && stillCurrent) {
          conversationIdRef.current = conversationId;
        }
        if (stillCurrent) {
          // Surface where the exchange landed instead of failing
          // silently into the device cache.
          if (stored === 'server') {
            setHistoryState('server');
            setHistoryError(null);
          } else if (stored === 'local') {
            setHistoryState('local');
            setHistoryError(error ? sanitizeHistoryError(error) : null);
          } else if (stored === 'none') {
            setHistoryState('error');
            setHistoryError(sanitizeHistoryError(error || 'Historique indisponible.'));
          }
        }
        return result;
      }).catch((error) => {
        // appendExchange already falls back to the guest cache when the
        // server refuses; a cache failure must never break the exchange.
        if (sourcePathRef.current === exchange.sourcePath
          && exchange.generation === clearGenerationRef.current) {
          setHistoryState('error');
          setHistoryError(sanitizeHistoryError(error));
        }
        return { conversationId: null, stored: 'none' };
      });
      appendInFlightRef.current = appendPromise;
      void appendPromise.finally(() => {
        if (appendInFlightRef.current === appendPromise) appendInFlightRef.current = null;
      });
    };
    try {
      const pdfContext = pdfMode && !anchor ? await getPDFContext?.(text, requestedPage) : undefined;
      if (controller.signal.aborted) return;
      await streamStudyChat({
        surface: CHAT_SURFACE.READER,
        message: text,
        intent,
        scope: {
          type: 'document',
          sourcePath: document.sourcePath,
          artifactId: pdfMode ? undefined : document.artifactId || undefined,
          sourceRevision: pdfMode ? document.sourceRevision : undefined,
          pdfContext,
          page: pdfMode && !anchor ? requestedPage : undefined,
          anchor: anchor ? (pdfMode ? { ...anchor, prefix: undefined, suffix: undefined } : anchor) : undefined,
        },
        history,
        contextPath: document.sourcePath.split('/').slice(0, -1).join('/'),
        signal: controller.signal,
        onEvent: ({ kind, scope: nextScope, citations: nextCitations, coverage: nextCoverage, text: deltaText, result, data }) => {
          if (controller.signal.aborted) return;
          if (kind === 'scope') {
            setScope(nextScope);
            patch((message) => ({ ...message, scope: nextScope }));
          }
          if (kind === 'citations') {
            citationTable = Array.isArray(nextCitations) ? nextCitations : [];
            publishCitations(answerText, citationTable);
            if (nextCoverage) setCoverage(nextCoverage);
            patch((message) => ({ ...message, citations: nextCitations, coverage: nextCoverage }));
          }
          if (kind === 'thinking') patch((message) => ({ ...message, thinking: true }));
          if (kind === 'delta') {
            answerText += deltaText || '';
            publishCitations(answerText, citationTable);
            patch((message) => ({ ...message, text: `${message.text}${deltaText || ''}`, thinking: false }));
          }
          if (kind === 'done') {
            sawDone = true;
            // A local fallback sends its evidence only in the done payload;
            // replay the final text against that late table as well.
            const finalTable = Array.isArray(result.citations) ? result.citations : citationTable;
            publishCitations(result.answer || answerText, finalTable);
            if (lastStreamedCitation && finalTable.some((item) => item?.citationId === lastStreamedCitation.citationId)) {
              finalizeCitation(lastStreamedCitation);
            }
            if (result.scope) setScope(result.scope);
            if (result.coverage) setCoverage(result.coverage);
            setAnnouncement('La réponse de l’assistant est prête.');
            emitReaderMetric('assistant', {
              action: intent,
              outcome: 'success',
              durationMs: performance.now() - startedAt,
            });
            patch((message) => ({
              ...message,
              text: result.answer || message.text,
              citations: result.citations || message.citations || [],
              coverage: result.coverage || message.coverage,
              pending: false,
              thinking: false,
              error: false,
              suggest: { question: text, anchor, requestedPage, messageId: assistantID },
            }));
            persistCompletedExchange(result.answer || answerText, result.citations || citationTable);
          }
          if (kind === 'error') {
            sawStreamError = true;
            onStreamCitation?.(null);
            setAnnouncement('La réponse a échoué. Vous pouvez réessayer.');
            emitReaderMetric('assistant', {
              action: intent,
              outcome: 'error',
              durationMs: performance.now() - startedAt,
            });
            patch((message) => ({
              ...message,
              text: data.error || 'L’assistant n’a pas pu répondre.',
              pending: false,
              thinking: false,
              error: true,
              retry: { question: text, intent, anchor, requestedPage },
            }));
          }
        },
      });
      // Safety net: a stream that ends cleanly without a done event (and
      // without an error) still has its final answer in the accumulator.
      // The persisted-id guard keeps this from duplicating the done path.
      if (!sawDone && !sawStreamError && !controller.signal.aborted) {
        persistCompletedExchange(answerText, citationTable);
      }
      patch((message) => (message.pending ? { ...message, pending: false } : message));
    } catch (error) {
      if (error.name === 'AbortError') {
        // Cancelled exchanges are deliberately not persisted (see
        // persistCompletedExchange): no partial assistant text is stored.
        onStreamCitation?.(null);
        setAnnouncement('Demande annulée.');
        patch((message) => ({ ...message, text: message.text || 'Demande annulée.', pending: false, thinking: false }));
      } else {
        onStreamCitation?.(null);
        setAnnouncement('La réponse a échoué. Vous pouvez réessayer.');
        emitReaderMetric('assistant', {
          action: intent,
          outcome: 'error',
          durationMs: performance.now() - startedAt,
        });
        patch((message) => ({
          ...message,
          text: error.message || 'L’assistant n’a pas pu répondre.',
          pending: false,
          thinking: false,
          error: true,
          retry: { question: text, intent, anchor, requestedPage },
        }));
      }
    } finally {
      if (pendingExchangeRef.current?.assistantId === assistantID) {
        pendingExchangeRef.current = null;
      }
      if (abortRef.current === controller) {
        abortRef.current = null;
        setBusy(false);
      }
    }
  }, [authenticated, busy, clearSuggestions, document, getPDFContext, messages, onStreamCitation, pdfMode, ready, auth.user?.$id, auth.user?.id]);

  useImperativeHandle(ref, () => ({ ask }), [ask]);

  // A single explicit action keeps the extra model call optional. The scope is
  // rebuilt from the same allowlist as the answer, never from chat history.
  const suggestPassages = useCallback(async (request) => {
    if (!ready || stale || !document?.sourcePath) return;
    setSuggestionFor(request.messageId);
    const pdfContext = pdfMode && !request.anchor
      ? await getPDFContext?.(request.question, request.requestedPage)
      : undefined;
    await loadSuggestions({
      question: request.question,
      sourcePath: document.sourcePath,
      sourceRevision: pdfMode ? document.sourceRevision : undefined,
      artifactId: pdfMode ? undefined : document.artifactId,
      page: pdfMode && !request.anchor ? request.requestedPage : undefined,
      anchor: request.anchor,
      pdfContext,
    });
  }, [document?.sourcePath, document?.sourceRevision, document?.artifactId, getPDFContext, loadSuggestions, pdfMode, ready, stale]);

  useEffect(() => {
    if (!stale) return;
    clearSuggestions();
    setSuggestionFor(null);
  }, [clearSuggestions, stale]);

  const sourcePath = document?.sourcePath || '';

  // Mirror for async completions (the guest flush below) that must
  // never clobber turns already on screen.
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  // Map a loadHistoryForDocument result onto the header status: a
  // server failure that still restored the device cache shows 'local'
  // with the sanitized reason as the status title; with no cache to
  // show it becomes 'error' ("Historique indisponible").
  const applyRestoredHistoryState = useCallback((restored) => {
    if (!restored) return;
    if (restored.source === 'server') {
      setHistoryState('server');
      setHistoryError(null);
    } else if (restored.error) {
      setHistoryError(sanitizeHistoryError(restored.error));
      setHistoryState(restored.messages?.length ? 'local' : 'error');
    } else if (restored.source === 'local') {
      setHistoryState('local');
      setHistoryError(null);
    } else {
      setHistoryState('empty');
      setHistoryError(null);
    }
  }, []);

  // Restore this document's history (account conversation, or the
  // device cache when signed out / the server refuses) whenever the
  // document or auth state changes. The token and abort guard any
  // stale completion after a fast document switch, and restored
  // messages only fill an empty log — live turns always win.
  useEffect(() => {
    sourcePathRef.current = sourcePath;
    if (!sourcePath) return undefined;
    const token = historyLoadTokenRef.current + 1;
    historyLoadTokenRef.current = token;
    // A document (or auth) change starts a fresh history context: drop
    // the previous conversation id and status, and close the panel.
    conversationIdRef.current = null;
    setHistoryState('empty');
    setHistoryError(null);
    setHistoryOpen(false);
    setConfirmClear(false);
    if (clearConfirmTimerRef.current) {
      clearTimeout(clearConfirmTimerRef.current);
      clearConfirmTimerRef.current = null;
    }
    const controller = new AbortController();
    loadHistoryForDocument({ sourcePath, authenticated, signal: controller.signal })
      .then((restored) => {
        if (controller.signal.aborted || historyLoadTokenRef.current !== token) return;
        if (restored.conversationId) conversationIdRef.current = restored.conversationId;
        applyRestoredHistoryState(restored);
        if (!restored.messages?.length) return;
        setMessages((current) => (current.length ? current : restored.messages));
      })
      .catch(() => {
        // History is best-effort: the live conversation still works.
      });
    return () => controller.abort();
  }, [sourcePath, authenticated, applyRestoredHistoryState]);

  // Inline history strip entries: one list fetch per document/auth
  // change (abort-guarded), shared with the full panel via the
  // `entries` prop so opening the panel adds no second fetch. The
  // restore effect above also lists conversations to pick the latest
  // thread's messages — that call returns messages, not the list, so
  // it cannot feed the strip; the duplication is one list request.
  // A failed list still shows the device-cache entry, if any.
  useEffect(() => {
    if (!sourcePath) {
      setHistoryEntries([]);
      return undefined;
    }
    let cancelled = false;
    const controller = new AbortController();
    const localEntry = () => guestHistoryEntryFor(sourcePath);
    if (!authenticated) {
      setHistoryEntries(historyEntriesForAssistant(null, sourcePath, localEntry(), HISTORY_PANEL_LIMIT));
      return () => {
        cancelled = true;
        controller.abort();
      };
    }
    listConversationsRaw(controller.signal)
      .then((payload) => {
        if (cancelled || controller.signal.aborted) return;
        setHistoryEntries(historyEntriesForAssistant(payload, sourcePath, localEntry(), HISTORY_PANEL_LIMIT));
      })
      .catch((error) => {
        if (cancelled || controller.signal.aborted || error?.name === 'AbortError') return;
        setHistoryEntries(historyEntriesForAssistant(null, sourcePath, localEntry(), HISTORY_PANEL_LIMIT));
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [authenticated, sourcePath, historyEntriesRefresh]);

  // Guest -> authenticated transition (including mounting already
  // signed in): flush the device cache to the account once. Flushed
  // turns are already on screen when they came from the cache, so only
  // the new conversation id is adopted; the server history is reloaded
  // only while the log is still empty.
  useEffect(() => {
    if (!authenticated) {
      wasAuthenticatedRef.current = false;
      return undefined;
    }
    if (wasAuthenticatedRef.current) return undefined;
    wasAuthenticatedRef.current = true;
    const pathAtFlush = sourcePath;
    let cancelled = false;
    void (async () => {
      const flushed = await flushGuestHistory({ userId: auth.user?.id || auth.user?.$id || null }).catch(() => null);
      if (cancelled || !flushed) return;
      const flushedId = pathAtFlush ? flushed.conversationsByPath?.[pathAtFlush] : null;
      if (flushedId && sourcePathRef.current === pathAtFlush) {
        conversationIdRef.current = flushedId;
        setHistoryState('server');
        setHistoryError(null);
      }
      if (!pathAtFlush || messagesRef.current.length) return;
      const restored = await loadHistoryForDocument({ sourcePath: pathAtFlush, authenticated: true })
        .catch(() => null);
      if (cancelled || !restored || sourcePathRef.current !== pathAtFlush) return;
      if (restored.conversationId) conversationIdRef.current = restored.conversationId;
      applyRestoredHistoryState(restored);
      if (restored.messages?.length) {
        setMessages((current) => (current.length ? current : restored.messages));
      }
    })();
    return () => { cancelled = true; };
  }, [authenticated, sourcePath, auth.user, applyRestoredHistoryState]);

  // A selection action is delivered as an event, not pulled through a timer.
  // The anchor survives sending because it stays the active session anchor.
  // A document-scope request (e.g. summary) carries no anchor: the composer
  // must not force the selection scope onto it.
  useEffect(() => {
    if (!askRequest) return;
    if (askRequest.action?.scope === 'document') {
      setAttachedAnchor(null);
      setScopeChoice('document');
    } else {
      setAttachedAnchor(askRequest.anchor);
      setScopeChoice('selection');
    }
    setInput(askRequest.action?.question || '');
    setPresetIntent(askRequest.action?.intent || '');
    inputRef.current?.focus({ preventScroll: true });
    onAskHandled?.();
  }, [askRequest, onAskHandled]);

  useLayoutEffect(() => {
    if (open && following && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [following, messages, open]);

  useEffect(() => () => {
    abortRef.current?.abort();
    if (clearConfirmTimerRef.current) clearTimeout(clearConfirmTimerRef.current);
  }, []);

  const submitIntent = composerScope === 'selection'
    ? presetIntent || 'explain-selection'
    : composerScope === 'document' && DOCUMENT_PRESET_INTENTS.has(presetIntent)
      ? presetIntent
      : 'explain';

  // Two-step clear: the first click arms the button for 3 seconds, the
  // second deletes the stored history (server + device cache) and
  // empties the log. The next exchange starts a fresh conversation.
  const clearHistory = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      if (clearConfirmTimerRef.current) clearTimeout(clearConfirmTimerRef.current);
      clearConfirmTimerRef.current = setTimeout(() => setConfirmClear(false), 3000);
      return;
    }
    if (clearConfirmTimerRef.current) {
      clearTimeout(clearConfirmTimerRef.current);
      clearConfirmTimerRef.current = null;
    }
    setConfirmClear(false);
    clearGenerationRef.current += 1;
    const conversationId = conversationIdRef.current;
    conversationIdRef.current = null;
    setMessages([]);
    setHistoryState('empty');
    setHistoryError(null);
    setHistoryOpen(false);
    // Empty the strip immediately: a refetch now could race the
    // delete below and resurrect the just-cleared conversation.
    setHistoryEntries([]);
    const sourcePathAtClear = document?.sourcePath || '';
    const inFlight = appendInFlightRef.current;
    void (async () => {
      // Let an append already in flight settle first, then delete by the
      // id it resolved to — otherwise a late create could resurrect the
      // just-cleared history on the next load.
      let targetId = conversationId;
      if (inFlight) {
        const settled = await inFlight.catch(() => null);
        if (settled?.conversationId) targetId = settled.conversationId;
      }
      await deleteHistoryForDocument({
        sourcePath: sourcePathAtClear,
        authenticated,
        conversationId: targetId,
      });
    })().catch(() => {});
  };

  // History panel: selecting a past conversation replaces the log and
  // adopts its id (or the device cache for guests); a new conversation
  // clears both so the next exchange starts a fresh thread. Switching
  // threads bumps the clear generation so an exchange still in flight
  // cannot persist into the thread the reader just left/entered.
  const selectHistoryConversation = ({ conversationId, messages: restoredMessages, source }) => {
    clearGenerationRef.current += 1;
    conversationIdRef.current = conversationId || null;
    setMessages(restoredMessages || []);
    setHistoryState(source === 'server' ? 'server' : source === 'local' ? 'local' : 'empty');
    setHistoryError(null);
    setHistoryOpen(false);
  };

  const startNewHistoryConversation = () => {
    clearGenerationRef.current += 1;
    conversationIdRef.current = null;
    setMessages([]);
    setHistoryState('empty');
    setHistoryError(null);
    setHistoryOpen(false);
    // The log is empty again, so the strip becomes visible: refresh
    // the list so the thread just left (persisted on completion)
    // appears in it.
    setHistoryEntriesRefresh((tick) => tick + 1);
  };

  // The panel already removed the entry from its list; when the
  // deleted conversation is the one on screen, clear the log too so
  // the next exchange does not append to a deleted id.
  const handleHistoryConversationDeleted = (deletedId) => {
    if (!deletedId) return;
    // Keep the strip in sync even when another conversation is shown.
    setHistoryEntries((current) => current.filter((entry) => entry.id !== deletedId));
    if (deletedId !== conversationIdRef.current) return;
    clearGenerationRef.current += 1;
    conversationIdRef.current = null;
    setMessages([]);
    setHistoryState('empty');
    setHistoryError(null);
  };

  // Strip selection reuses the panel's path: the shared loader plus
  // selectHistoryConversation above.
  const selectStripEntry = async (entry) => {
    if (!entry || stripLoadingId) return;
    setStripLoadingId(entry.id || 'local');
    try {
      selectHistoryConversation(await loadHistoryEntry(entry, sourcePath));
    } catch {
      setAnnouncement('Impossible de charger cette conversation.');
    } finally {
      setStripLoadingId(null);
    }
  };

  const historyStatusLabel = historyState === 'server'
    ? 'Historique enregistré'
    : historyState === 'local'
      ? 'Sur cet appareil'
      : historyState === 'error'
        ? 'Historique indisponible'
        : '';

  // The strip is the discoverable face of the history panel: visible
  // only while the full panel is closed, the log is empty and at
  // least one conversation (account or device) exists for the
  // document. 'Tout voir' opens the full panel.
  const showHistoryStrip = !historyOpen && messages.length === 0 && historyEntries.length > 0;
  const stripEntries = historyEntries.slice(0, HISTORY_STRIP_LIMIT);

  return (
    <aside id="reader-assistant-panel" className="reader-assistant" hidden={!open} aria-label="Assistant du document">
      <header className="reader-assistant-head">
        <div><FiMessageCircle aria-hidden="true" /></div>
        <span>
          <strong>Assistant du document</strong>
          <small>{scopeLabel(scope, ready, pdfMode)}</small>
          {historyStatusLabel && (
            <small title={historyError || undefined}>{historyStatusLabel}</small>
          )}
        </span>
        {messages.length > 0 && (
          <button
            type="button"
            className="reader-assistant-clear"
            onClick={clearHistory}
            aria-label={confirmClear ? 'Confirmer ?' : 'Effacer l’historique de cette conversation'}
            title={confirmClear ? 'Confirmer ?' : 'Effacer l’historique de cette conversation'}
          >
            {confirmClear ? <span>Confirmer ?</span> : <FiTrash2 aria-hidden="true" />}
          </button>
        )}
        <button
          type="button"
          className="reader-assistant-clear reader-history-toggle"
          onClick={() => setHistoryOpen((current) => !current)}
          aria-expanded={historyOpen}
          aria-label="Historique des conversations"
          title="Historique des conversations"
        >
          <FiClock aria-hidden="true" />
        </button>
        <button type="button" className="reader-dock-tab" onClick={onShowNotes}>Notes</button>
        <button type="button" className="reader-panel-close" onClick={onClose} aria-label="Fermer l’assistant">
          <FiX aria-hidden="true" />
        </button>
        <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</p>
      </header>
      <div className="reader-assistant-context">
        <label>Périmètre de la question
          <select value={composerScope} onChange={(event) => setScopeChoice(event.target.value)}>
            <option value="document">Document</option>
            {pdfMode && <option value="page">Page {currentPage || 1}</option>}
            {anchorForComposer && <option value="selection">Sélection</option>}
          </select>
        </label>
        {composerScope === 'selection' && anchorForComposer?.quote && <div className="reader-selection-card">
          <span>{selectionLabel(anchorForComposer)}</span>
          <blockquote>{anchorForComposer.quote}</blockquote>
        </div>}
      </div>
      {showHistoryStrip && (
        <div className="reader-history-strip" role="group" aria-label="Conversations précédentes pour ce document">
          {stripEntries.map((entry) => (
            <button
              key={entry.id || 'local'}
              type="button"
              onClick={() => void selectStripEntry(entry)}
              disabled={stripLoadingId !== null}
              aria-busy={stripLoadingId === (entry.id || 'local') || undefined}
            >
              <span className="reader-history-strip-title">
                {entry.title || entry.preview || 'Conversation sans titre'}
              </span>
              <span className="reader-history-strip-meta">
                {formatHistoryDate(entry.updatedAt)}
                {entry.local && <span className="reader-history-badge">Sur cet appareil</span>}
                {stripLoadingId === (entry.id || 'local') && ' · Chargement…'}
              </span>
            </button>
          ))}
          <button
            type="button"
            className="reader-history-more"
            onClick={() => setHistoryOpen(true)}
          >
            Tout voir
          </button>
        </div>
      )}
      {historyOpen ? (
        <ReaderHistoryPanel
          sourcePath={sourcePath}
          authenticated={authenticated}
          entries={historyEntries}
          currentConversationId={conversationIdRef.current}
          onClose={() => setHistoryOpen(false)}
          onSelectConversation={selectHistoryConversation}
          onNewConversation={startNewHistoryConversation}
          onConversationDeleted={handleHistoryConversationDeleted}
        />
      ) : (
      <div className="reader-assistant-log" ref={logRef} onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        setFollowing(scrollHeight - scrollTop - clientHeight < 48);
      }}>
        {pdfMode && (
          <p className="reader-assistant-disclosure">
            {pdfIndex?.totalPages > 0 ? `Index local : ${pdfIndex.indexedPages}/${pdfIndex.totalPages} pages${pdfIndex.complete ? '' : ' (incomplet)'}. ` : ''}
            La question et les extraits retenus sont transmis au service IA lors de l’envoi. Les extraits non structurés ne sont pas vérifiés par le serveur.
            {coverage && coverage.kind !== 'whole-document' && ' Les passages fournis ne constituent pas une lecture exhaustive.'}
            {pdfIndex?.error && ` ${pdfIndex.error}`}
          </p>
        )}
        {messages.length === 0 && (
          <div className="reader-assistant-empty">
            <strong>{ready ? 'Posez votre question' : 'Assistant indisponible'}</strong>
            <p>{pdfMode
              ? (ready ? 'Sélectionnez un passage dans le PDF ou posez une question sur les pages indexées.' : 'La version du PDF doit être vérifiée avant l’envoi.')
              : (ready ? 'Demandez une explication ancrée dans les sections et pages structurées.' : 'La structure de ce document doit être disponible avant l’envoi.')}</p>
          </div>
        )}
        {messages.map((message) => (
          <article key={message.id} className={`reader-message ${message.role}${message.error ? ' error' : ''}`}>
            {message.sentScope && <small>{message.sentScope}{message.selection && ` · « ${clip(message.selection, 100)} »`}</small>}
            {message.text ? (
              <AssistantMessageBody
                message={message}
                citations={message.citations}
                onCitation={onCitation}
              />
            ) : message.pending ? (
              <span className="reader-thinking"><FiLoader aria-hidden="true" /> {message.thinking ? 'Le modèle réfléchit…' : 'Recherche des preuves…'}</span>
            ) : null}
            {pdfMode && message.coverage?.selectedChunks > 0 && (
              <small className="reader-citation-coverage">{message.coverage.selectedChunks} extrait{message.coverage.selectedChunks > 1 ? 's' : ''} utilisé{message.coverage.selectedChunks > 1 ? 's' : ''} · couverture non exhaustive</small>
            )}
            {message.citations?.length > 0 && (
              <div className="reader-answer-citations">
                {message.citations.map((citation) => (
                  <CitationLink key={citation.citationId} citation={citation} onOpen={onCitation} />
                ))}
              </div>
            )}
            {message.retry && (
              <button
                type="button"
                className="reader-assistant-retry"
                disabled={busy}
                onClick={() => void ask(message.retry.question, message.retry.intent, message.retry.anchor, message.retry.requestedPage)}
              >
                <FiRefreshCw aria-hidden="true" /> Réessayer
              </button>
            )}
            {message.suggest && !message.error && (
              <button
                type="button"
                className="reader-assistant-suggest"
                disabled={busy || stale || suggestionsLoading}
                onClick={() => void suggestPassages(message.suggest)}
              >
                Proposer des passages
              </button>
            )}
            {suggestionFor === message.id && (
              <SuggestionPanel
                suggestions={suggestions}
                loading={suggestionsLoading}
                error={suggestionsError}
                onOpen={onSuggestionOpen}
                onClose={() => { clearSuggestions(); setSuggestionFor(null); }}
              />
            )}
          </article>
        ))}
      </div>
      )}
      <div className="reader-assistant-compose">
        {!following && <button type="button" className="reader-assistant-retry reader-jump-latest" onClick={() => setFollowing(true)}>Derniers messages</button>}
        <form
          className="reader-assistant-form"
          onSubmit={(event) => {
            event.preventDefault();
            void ask(input, submitIntent,
              composerScope === 'selection' ? anchorForComposer : undefined, composerScope === 'page' ? currentPage : undefined);
          }}
        >
          <textarea
            ref={inputRef}
            rows={2}
            maxLength={2000}
            aria-label="Question à l’assistant du document"
            value={input}
            disabled={!ready}
            placeholder={stale ? 'Vérifiez la sélection après changement de version…' : !ready ? (pdfMode ? 'Vérification du PDF…' : 'Structure requise') : (composerScope === 'selection' ? 'Posez une question sur la sélection…' : composerScope === 'page' ? 'Posez une question sur cette page…' : 'Posez une question sur ce document…')}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          {busy ? (
            <button type="button" onClick={() => abortRef.current?.abort()} aria-label="Annuler la réponse"><FiX aria-hidden="true" /></button>
          ) : (
            <button type="submit" disabled={!ready || !input.trim()} aria-label="Envoyer la question"><FiArrowUp aria-hidden="true" /></button>
          )}
        </form>
      </div>
    </aside>
  );
});

function selectionLabel(anchor) {
  const end = anchor.segments?.at(-1)?.page;
  if (end > anchor.page) return `Sélection · pages ${anchor.page}–${end}`;
  return anchor.page > 0 ? `Sélection · page ${anchor.page}` : 'Sélection · passage structuré';
}

function scopeLabel(scope, ready, pdfMode) {
  if (pdfMode) {
    if (!ready) return 'Vérification du PDF';
    if (scope?.knowledgeSource === 'docling') return 'Structure · révision du PDF vérifiée';
    if (scope?.knowledgeSource === 'pdf-reader') return 'Extraits non vérifiés';
    return 'PDF original · sélection, page ou document';
  }
  if (scope?.anchor?.verified) return 'Sélection vérifiée';
  if (scope?.status === 'structured-ready' || ready) return 'Structure prête';
  if (scope?.knowledgeSource === 'source-fallback') return 'Lecture source partielle';
  return 'Sélection et citations vérifiables';
}

function clip(value, max) {
  const chars = Array.from(String(value || ''));
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max).join('')}…`;
}

export default ReaderAssistant;
