import { useEffect, useRef, useState } from 'react';
import { FiArrowUp, FiLoader, FiMessageCircle, FiRefreshCw, FiSquare, FiTrash2, FiX } from 'react-icons/fi';
import { AssistantMessageBody } from '../reader/markdownText.jsx';
import {
  appendExchange,
  deleteHistoryForDocument,
  loadHistoryForDocument,
  sanitizeHistoryError,
} from '../services/chatHistory.js';
import { CHAT_SURFACE, streamStudyChat } from '../services/studyStream.js';
import {
  FLOAT_DEFAULT,
  clampFloatRect,
  defaultFloatRect,
  dragFloatRect,
  readFloatRect,
  resizeFloatRect,
  writeFloatRect,
} from './floatModel.js';

// Floating assistant over the infinite canvas. It reuses the reader chat
// transport (streamStudyChat on the READER surface) and history store, but
// scoped differently: when the canvas is linked to a document the scope is
// that document (with the revision resolved by NotesApp for the imported
// PDF pages), otherwise the chat is general with no document scope.

const MAX_INPUT_LENGTH = 4000;
// Restored conversations show at most their last 20 turns in the log.
const RESTORED_LIMIT = 20;

// Primed (not auto-sent) by the per-answer "Graphe" button: asks the
// assistant to re-express its previous answer as a chart or schema.
const GRAPH_REQUEST_PROMPT = 'Représente ta réponse précédente sous forme de graphe : un artefact ```chart (JSON {type,title,data:[{label,value}]}) si elle contient des chiffres, sinon un ```svg de schéma structurel (max 8 nœuds, texte court). Réponds brièvement.';

function documentBasename(path) {
  return String(path || '').split('/').filter(Boolean).at(-1) || String(path || '');
}

function safeLocalStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function windowViewport() {
  if (typeof window === 'undefined') return { w: FLOAT_DEFAULT.w, h: FLOAT_DEFAULT.h };
  return {
    w: window.innerWidth || FLOAT_DEFAULT.w,
    h: window.innerHeight || FLOAT_DEFAULT.h,
  };
}

function sameRect(a, b) {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

// Citation chips cannot navigate the canvas from here (this component has
// no CanvasWorkspace handle), so clicking a chip only surfaces its locator
// as a small line under the answer instead of jumping to the page.
function citationInfoText(citation) {
  const id = citation?.citationId ? `[${citation.citationId}]` : '';
  const page = Number(citation?.page);
  const locator = Number.isFinite(page) && page > 0
    ? `page ${page}`
    : String(citation?.label || citation?.title || '').trim();
  const detail = [id, locator].filter(Boolean).join(' ');
  return detail ? `Citation : ${detail}` : 'Citation';
}

export default function FloatingAssistant({
  open,
  onClose,
  documentPath = '',
  sourceRevision = '',
  canvasId,
  canvasTitle = '',
  authenticated = false,
}) {
  const storageKey = `enise-float-assistant:${canvasId}`;
  // History is keyed by the linked document when there is one, else by the
  // canvas itself, mirroring loadHistoryForDocument's per-path store.
  const historySourcePath = documentPath || (canvasId ? `canvas:${canvasId}` : '');
  const subtitle = documentPath ? documentBasename(documentPath) : 'Canvas libre';

  const [rect, setRect] = useState(() => readFloatRect(safeLocalStorage(), storageKey, windowViewport()));
  const [maximized, setMaximized] = useState(false);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [historyState, setHistoryState] = useState('empty'); // empty | server | local | error
  const [historyError, setHistoryError] = useState(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [lastError, setLastError] = useState(null); // { text, question } for the retry bar
  const [citationInfo, setCitationInfo] = useState({}); // messageId -> locator line

  const panelRef = useRef(null);
  const logRef = useRef(null);
  const inputRef = useRef(null);
  const abortRef = useRef(null);
  const idRef = useRef(0);
  const conversationIdRef = useRef(null);
  const historyKeyRef = useRef('');
  const dragRef = useRef(null);
  const resizeRef = useRef(null);
  const maximizedRectRef = useRef(null);
  const clearGenerationRef = useRef(0);
  const persistedExchangeIdsRef = useRef(new Set());
  const clearConfirmTimerRef = useRef(null);

  // The window is absolutely positioned inside .notes-main, so the usable
  // viewport is the parent shell when measurable, else the browser window.
  function currentViewport() {
    const parent = panelRef.current?.parentElement;
    const w = parent?.clientWidth;
    const h = parent?.clientHeight;
    if (w > 0 && h > 0) return { w, h };
    return windowViewport();
  }

  // Reload the persisted rect whenever the canvas (its storage key) changes.
  useEffect(() => {
    maximizedRectRef.current = null;
    setMaximized(false);
    setRect(readFloatRect(safeLocalStorage(), storageKey, windowViewport()));
  }, [storageKey]);

  // Clamp into the shell on open, then keep it inside on shell/window resize.
  useEffect(() => {
    if (!open) return undefined;
    const clampToViewport = () => {
      setRect((previous) => {
        const next = clampFloatRect(previous, currentViewport());
        return sameRect(previous, next) ? previous : next;
      });
    };
    clampToViewport();
    const parent = panelRef.current?.parentElement;
    let observer = null;
    if (parent && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(clampToViewport);
      observer.observe(parent);
    }
    window.addEventListener('resize', clampToViewport);
    return () => {
      window.removeEventListener('resize', clampToViewport);
      observer?.disconnect();
    };
  }, [open, storageKey]);

  // Restore this canvas/document history into an empty log (last 20 turns).
  // A history-source change starts a fresh context so turns from another
  // canvas can never leak into this log.
  useEffect(() => {
    if (!open || !historySourcePath) return undefined;
    if (historyKeyRef.current !== historySourcePath) {
      historyKeyRef.current = historySourcePath;
      conversationIdRef.current = null;
      setMessages([]);
      setInput('');
      setLastError(null);
      setCitationInfo({});
      setHistoryState('empty');
      setHistoryError(null);
      setConfirmClear(false);
      if (clearConfirmTimerRef.current) {
        clearTimeout(clearConfirmTimerRef.current);
        clearConfirmTimerRef.current = null;
      }
    }
    const controller = new AbortController();
    loadHistoryForDocument({ sourcePath: historySourcePath, authenticated, signal: controller.signal })
      .then((restored) => {
        if (controller.signal.aborted || !restored) return;
        if (restored.conversationId) conversationIdRef.current = restored.conversationId;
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
        if (!restored.messages?.length) return;
        const restoredMessages = restored.messages.slice(-RESTORED_LIMIT).map((message, index) => ({
          id: message.id || `restored-${index}`,
          role: message.role === 'assistant' ? 'assistant' : 'user',
          text: String(message.text ?? message.body ?? message.content ?? ''),
          citations: Array.isArray(message.citations) ? message.citations : [],
          pending: false,
        }));
        // Live turns always win over the restored history.
        setMessages((current) => (current.length ? current : restoredMessages));
      })
      .catch(() => {
        // History is best-effort: the live conversation still works.
      });
    return () => controller.abort();
  }, [open, historySourcePath, authenticated]);

  useEffect(() => {
    if (open && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [messages, open]);

  useEffect(() => {
    if (open) inputRef.current?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => () => {
    abortRef.current?.abort();
    if (clearConfirmTimerRef.current) clearTimeout(clearConfirmTimerRef.current);
  }, []);

  const historyStatusLabel = historyState === 'server'
    ? 'Historique enregistré'
    : historyState === 'local'
      ? 'Sur cet appareil'
      : historyState === 'error'
        ? 'Historique indisponible'
        : '';

  function handleCitation(messageId, citation) {
    setCitationInfo((previous) => ({ ...previous, [messageId]: citationInfoText(citation) }));
  }

  // Two-step clear, mirroring ReaderAssistant: the first click arms the
  // button for 3 seconds, the second deletes the stored history (server +
  // device cache) and empties the log. The generation bump keeps an
  // exchange still in flight from being persisted after the clear.
  function clearHistory() {
    if (!messages.length) return;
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
    setLastError(null);
    setCitationInfo({});
    setHistoryState('empty');
    setHistoryError(null);
    if (!historySourcePath) return;
    void deleteHistoryForDocument({ sourcePath: historySourcePath, authenticated, conversationId })
      .catch(() => {});
  }

  async function sendQuestion(rawQuestion, { fromForm = false } = {}) {
    const text = Array.from(String(rawQuestion || '').trim()).slice(0, MAX_INPUT_LENGTH).join('');
    if (!text || busy || abortRef.current) return;
    setLastError(null);
    idRef.current += 1;
    const userId = `float-user-${idRef.current}`;
    idRef.current += 1;
    const assistantId = `float-assistant-${idRef.current}`;
    // Captured at submit time: completion handlers only receive deltas.
    const exchangeSourcePath = historySourcePath;
    const generation = clearGenerationRef.current;
    const history = messages
      .filter((message) => (message.role === 'user' || message.role === 'assistant')
        && message.text && message.text.trim() && !message.pending && !message.error)
      .slice(-6)
      .map((message) => ({ role: message.role, content: message.text }));
    const scope = documentPath
      ? {
        type: 'document',
        sourcePath: documentPath,
        sourceRevision: sourceRevision || undefined,
      }
      : undefined;
    setMessages((current) => [
      ...current,
      { id: userId, role: 'user', text },
      { id: assistantId, role: 'assistant', text: '', pending: true, citations: [] },
    ]);
    if (fromForm) setInput('');
    setBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;
    const patch = (recipe) => {
      setMessages((current) => current.map((message) => (
        message.id === assistantId ? recipe(message) : message
      )));
    };
    let answerText = '';
    let citationTable = [];
    let sawDone = false;
    let sawError = false;

    // Persist exactly once per completed exchange (see ReaderAssistant):
    // cancelled/failed exchanges never store partial text, so a retry
    // stays the single stored copy.
    const persistCompletedExchange = (finalText, finalCitations) => {
      if (!exchangeSourcePath) return;
      if (generation !== clearGenerationRef.current) return;
      if (persistedExchangeIdsRef.current.has(assistantId)) return;
      if (!String(finalText || '').trim()) return;
      persistedExchangeIdsRef.current.add(assistantId);
      void appendExchange({
        sourcePath: exchangeSourcePath,
        authenticated,
        conversationId: conversationIdRef.current,
        userText: text,
        assistantText: finalText,
        citations: finalCitations || [],
        clientIds: { userId, assistantId },
        userId: null,
      }).then((result) => {
        const { conversationId, stored, error } = result || {};
        const stillCurrent = historyKeyRef.current === exchangeSourcePath
          && generation === clearGenerationRef.current;
        if (conversationId && stillCurrent) conversationIdRef.current = conversationId;
        if (!stillCurrent) return;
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
      }).catch((error) => {
        if (historyKeyRef.current === exchangeSourcePath
          && generation === clearGenerationRef.current) {
          setHistoryState('error');
          setHistoryError(sanitizeHistoryError(error));
        }
      });
    };

    const failWith = (errorText) => {
      const messageText = String(errorText || 'L’assistant n’a pas pu répondre.');
      patch((message) => ({
        ...message,
        text: message.text && message.text.trim() ? message.text : messageText,
        pending: false,
        error: true,
      }));
      setLastError({ text: messageText, question: text });
      setAnnouncement('La réponse a échoué. Vous pouvez réessayer.');
    };

    try {
      await streamStudyChat({
        surface: CHAT_SURFACE.READER,
        message: text,
        intent: 'explain',
        ...(scope ? { scope } : {}),
        history,
        signal: controller.signal,
        onEvent: ({ kind, citations: nextCitations, text: deltaText, result, data }) => {
          if (controller.signal.aborted) return;
          if (kind === 'citations') {
            citationTable = Array.isArray(nextCitations) ? nextCitations : [];
            patch((message) => ({ ...message, citations: citationTable }));
          }
          if (kind === 'delta') {
            answerText += deltaText || '';
            patch((message) => ({ ...message, text: `${message.text}${deltaText || ''}` }));
          }
          if (kind === 'done') {
            sawDone = true;
            const finalText = (typeof result?.answer === 'string' && result.answer) || answerText;
            const finalCitations = Array.isArray(result?.citations) && result.citations.length
              ? result.citations
              : citationTable;
            setAnnouncement('La réponse de l’assistant est prête.');
            patch((message) => ({
              ...message,
              text: finalText || message.text,
              citations: finalCitations,
              pending: false,
              error: false,
            }));
            persistCompletedExchange(finalText, finalCitations);
          }
          if (kind === 'error') {
            sawError = true;
            failWith(data?.error);
          }
        },
      });
      // Safety net: a stream that ends cleanly without a done event (and
      // without an error) still has its final answer in the accumulator.
      if (!sawDone && !sawError && !controller.signal.aborted) {
        persistCompletedExchange(answerText, citationTable);
      }
      if (controller.signal.aborted) {
        setAnnouncement('Réponse arrêtée.');
        patch((message) => ({
          ...message,
          text: message.text && message.text.trim() ? message.text : 'Réponse arrêtée.',
          pending: false,
        }));
      } else {
        patch((message) => (message.pending ? { ...message, pending: false } : message));
      }
    } catch (error) {
      if (error?.name === 'AbortError' || controller.signal.aborted) {
        setAnnouncement('Réponse arrêtée.');
        patch((message) => ({
          ...message,
          text: message.text && message.text.trim() ? message.text : 'Réponse arrêtée.',
          pending: false,
        }));
      } else {
        failWith(error?.message);
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setBusy(false);
      }
    }
  }

  // --- Dragging (header, excluding buttons) -------------------------------

  function onHeaderPointerDown(event) {
    if (event.button !== 0) return;
    if (event.target.closest?.('button')) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origin: rect,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort; moves outside may then be missed.
    }
  }

  function onHeaderPointerMove(event) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setRect(dragFloatRect(drag.origin, {
      dx: event.clientX - drag.startX,
      dy: event.clientY - drag.startY,
    }, currentViewport()));
  }

  function finishDrag(event) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    const finalRect = dragFloatRect(drag.origin, {
      dx: event.clientX - drag.startX,
      dy: event.clientY - drag.startY,
    }, currentViewport());
    setRect(finalRect);
    writeFloatRect(safeLocalStorage(), storageKey, finalRect);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Already released.
    }
  }

  // --- Resizing (south-east handle) ---------------------------------------

  function onResizePointerDown(event) {
    if (event.button !== 0) return;
    event.stopPropagation();
    resizeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origin: rect,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort; moves outside may then be missed.
    }
  }

  function onResizePointerMove(event) {
    const resize = resizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    setRect(resizeFloatRect(resize.origin, {
      dx: event.clientX - resize.startX,
      dy: event.clientY - resize.startY,
    }, currentViewport(), 'se'));
  }

  function finishResize(event) {
    const resize = resizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    resizeRef.current = null;
    const finalRect = resizeFloatRect(resize.origin, {
      dx: event.clientX - resize.startX,
      dy: event.clientY - resize.startY,
    }, currentViewport(), 'se');
    setRect(finalRect);
    writeFloatRect(safeLocalStorage(), storageKey, finalRect);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Already released.
    }
  }

  // --- Maximize (double-click on the header) ------------------------------

  function toggleMaximized(event) {
    if (event.target.closest?.('button')) return;
    const viewport = currentViewport();
    if (!maximized) {
      maximizedRectRef.current = rect;
      setRect(clampFloatRect({ x: 0, y: 0, w: viewport.w, h: viewport.h }, viewport));
      setMaximized(true);
    } else {
      setRect(clampFloatRect(maximizedRectRef.current || defaultFloatRect(viewport), viewport));
      setMaximized(false);
    }
  }

  if (!open) return null;

  return (
    <section
      ref={panelRef}
      className="notes-float-assistant"
      role="dialog"
      aria-label="Assistant du canvas"
      aria-modal="false"
      style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose?.();
        }
      }}
    >
      <header
        className="notes-float-head"
        onPointerDown={onHeaderPointerDown}
        onPointerMove={onHeaderPointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onDoubleClick={toggleMaximized}
      >
        <FiMessageCircle aria-hidden="true" />
        <span className="notes-float-head-text" title={historyError || canvasTitle || undefined}>
          <strong>Assistant</strong>
          <small>
            {subtitle}
            {historyStatusLabel ? ` · ${historyStatusLabel}` : ''}
          </small>
        </span>
        {messages.length > 0 ? (
          <button
            type="button"
            className="notes-float-head-button"
            onClick={clearHistory}
            aria-label={confirmClear ? 'Confirmer ?' : 'Effacer l’historique de cette conversation'}
            title={confirmClear ? 'Confirmer ?' : 'Effacer l’historique de cette conversation'}
          >
            {confirmClear ? <span>Confirmer ?</span> : <FiTrash2 aria-hidden="true" />}
          </button>
        ) : null}
        <button
          type="button"
          className="notes-float-head-button"
          onClick={() => onClose?.()}
          aria-label="Fermer l’assistant"
          title="Fermer l’assistant"
        >
          <FiX aria-hidden="true" />
        </button>
        <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</p>
      </header>

      <div className="notes-float-log" ref={logRef}>
        {messages.length === 0 ? (
          <div className="notes-float-empty">
            <strong>Posez votre question</strong>
            <p>{documentPath
              ? 'Les réponses sont ancrées dans le PDF associé à ce canvas, avec des citations.'
              : 'Canvas libre : l’assistant répond sans document associé.'}
            </p>
          </div>
        ) : null}
        {messages.map((message) => (
          <article
            key={message.id}
            className={`reader-message ${message.role}${message.error ? ' error' : ''}`}
          >
            {message.role === 'assistant' ? (
              message.text ? (
                <AssistantMessageBody
                  message={message}
                  citations={message.citations}
                  onCitation={(citation) => handleCitation(message.id, citation)}
                  onRequestGraph={!message.pending ? () => {
                    setInput(GRAPH_REQUEST_PROMPT);
                    inputRef.current?.focus({ preventScroll: true });
                  } : undefined}
                />
              ) : message.pending ? (
                <span className="notes-float-thinking">
                  <FiLoader aria-hidden="true" /> Recherche des preuves…
                </span>
              ) : null
            ) : (
              <p>{message.text}</p>
            )}
            {citationInfo[message.id] ? (
              <small className="notes-float-citation-info">{citationInfo[message.id]}</small>
            ) : null}
          </article>
        ))}
      </div>

      {lastError ? (
        <div className="notes-float-error" role="alert">
          <span>{lastError.text}</span>
          <button
            type="button"
            disabled={busy}
            onClick={() => void sendQuestion(lastError.question)}
          >
            <FiRefreshCw aria-hidden="true" /> Réessayer
          </button>
        </div>
      ) : null}

      <form
        className="notes-float-form"
        onSubmit={(event) => {
          event.preventDefault();
          void sendQuestion(input, { fromForm: true });
        }}
      >
        <textarea
          ref={inputRef}
          rows={2}
          maxLength={MAX_INPUT_LENGTH}
          aria-label="Question à l’assistant du canvas"
          value={input}
          placeholder={documentPath ? 'Posez une question sur ce document…' : 'Posez une question…'}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        {busy ? (
          <button
            type="button"
            className="notes-float-stop"
            onClick={() => abortRef.current?.abort()}
            aria-label="Arrêter la réponse"
            title="Arrêter"
          >
            <FiSquare aria-hidden="true" />
          </button>
        ) : (
          <button
            type="submit"
            disabled={!input.trim()}
            aria-label="Envoyer la question"
            title="Envoyer la question"
          >
            <FiArrowUp aria-hidden="true" />
          </button>
        )}
      </form>

      <div
        className="notes-float-resize"
        aria-hidden="true"
        onPointerDown={onResizePointerDown}
        onPointerMove={onResizePointerMove}
        onPointerUp={finishResize}
        onPointerCancel={finishResize}
      />
    </section>
  );
}
