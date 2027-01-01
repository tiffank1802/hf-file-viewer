import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { FiArrowDown, FiBookOpen, FiMessageCircle, FiSend, FiX } from 'react-icons/fi';
import { catalogHint, fetchChatStatus, listConversations, loadConversation } from '../services/chat';
import { appendLibraryExchange } from '../services/chatHistory';
import { CHAT_SURFACE, streamStudyChat } from '../services/studyStream';
import { useAuth } from '../hooks/useAuth';
import { parseD1Timestamp } from '../reader/historyEntries';
import { AssistantMessageBody } from '../reader/markdownText';
import { adaptLibraryMessage, documentsNotReferencedInText, mergeSessionEntries } from '../library/chatMarkdown';
import { getFileKind, normalizeBucketItem, parentPath } from '../utils/files';
import CitationLink from './CitationLink';

const SUGGESTIONS = [
  'Où sont les polys de mécanique en 3A ?',
  'Je cherche les tutos SolidWorks',
  'Quels documents pour le TOEIC ?',
  'Résume un cours d’anglais',
];

const STUDY_ACTIONS = [
  { label: 'Résumer le document', intent: 'summary', question: 'Résume ce document en couvrant toutes les sections représentées.' },
  { label: 'Faire une fiche de révision', intent: 'study-guide', question: 'Crée une fiche de révision structurée de ce document, avec notions, définitions et méthodes importantes.' },
  { label: 'Afficher le plan', intent: 'outline', question: 'Présente le plan détaillé du document et explique brièvement le rôle de chaque partie.' },
  { label: 'Notions essentielles', intent: 'explain', question: 'Quelles sont les notions essentielles à comprendre dans ce document ?' },
];

const KIND_LABEL = {
  folder: 'Dossier',
  pdf: 'PDF',
  office: 'Office',
  text: 'Texte',
  image: 'Image',
  audio: 'Audio',
  video: 'Vidéo',
  model: '3D',
  archive: 'Archive',
  file: 'Fichier',
};

export default function LibraryChat({
  path = '',
  catalog,
  onNavigate,
  onOpenFile,
  onOpenAuth,
  studyDocument,
  onClearStudy,
}) {
  const auth = useAuth();
  const userId = auth.user?.id ?? null;
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('');
  const [messages, setMessages] = useState([]);
  const [conversationId, setConversationId] = useState('');
  const [conversations, setConversations] = useState([]);
  const [historyVersion, setHistoryVersion] = useState(0);
  const [pane, setPane] = useState('chat');
  const [historyNote, setHistoryNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [sessionReady, setSessionReady] = useState(false);
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState('');
  const [activeDocument, setActiveDocument] = useState(null);
  const [scopeStatus, setScopeStatus] = useState(null);
  const [selectedProvider, setSelectedProvider] = useState(() => {
    try {
      return window.localStorage.getItem('enise-chat-provider') || '';
    } catch {
      return '';
    }
  });
  const [selectedModel, setSelectedModel] = useState(() => {
    try {
      return window.localStorage.getItem('enise-chat-model') || '';
    } catch {
      return '';
    }
  });
  const conversationRef = useRef('');
  // D1 conversation for this session (separate from the Go/Appwrite id):
  // reused across turns so one conversation = one history entry.
  const d1ConversationRef = useRef(null);
  // Bumped on every session reset (fresh study, account change, "Nouvelle
  // session", opening another conversation) so an append queued by a
  // previous session cannot overwrite the new session's D1 id.
  const d1GenerationRef = useRef(0);
  // Serializes appendLibraryExchange calls: each queued append reads the
  // D1 id at execution time, so a fast follow-up turn reuses the id the
  // previous append just created instead of creating a second session.
  const appendChainRef = useRef(Promise.resolve());
  const inputRef = useRef(null);
  const logRef = useRef(null);
  const followRef = useRef(true);
  const readingTopRef = useRef(0);
  const logInstanceRef = useRef(null);
  const [following, setFollowing] = useState(true);
  const abortRef = useRef(null);
  const idRef = useRef(0);
  const panelId = useId();
  const titleId = useId();
  const inputId = useId();

  const updateFollowing = useCallback((next) => {
    if (followRef.current === next) return;
    followRef.current = next;
    setFollowing(next);
  }, []);

  const followLatest = useCallback(() => {
    updateFollowing(true);
    const log = logRef.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [updateFollowing]);

  useEffect(() => () => abortRef.current?.abort(), []);
  useEffect(() => { conversationRef.current = conversationId; }, [conversationId]);

  useEffect(() => {
    if (!studyDocument?.path) return;
    const item = normalizeBucketItem(studyDocument);
    if (!item.path || item.type === 'directory') return;
    abortRef.current?.abort();
    conversationRef.current = '';
    setActiveDocument(item);
    setScopeStatus(null);
    setConversationId('');
    d1GenerationRef.current += 1;
    d1ConversationRef.current = null;
    setMessages([]);
    setHistoryNote('');
    setPane('chat');
    setBusy(false);
    setOpen(true);
  }, [studyDocument]);

  useEffect(() => {
    conversationRef.current = '';
    followLatest();
    setMessages([]);
    setConversationId('');
    d1GenerationRef.current += 1;
    d1ConversationRef.current = null;
    setConversations([]);
    setHistoryNote('');
    setPane('chat');
    setSessionReady(false);
  }, [followLatest, userId]);

  useEffect(() => {
    if (!open || !userId || sessionReady) return undefined;
    setSessionReady(true);
    const stored = readStoredSession(userId);
    if (!stored) return undefined;
    void openStored(stored);
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, userId, sessionReady]);

  useEffect(() => {
    if (!open || status || statusError) return undefined;
    const controller = new AbortController();
    fetchChatStatus(controller.signal)
      .then(setStatus)
      .catch((error) => {
        if (error.name === 'AbortError') return;
        setStatusError(error.message || 'Assistant indisponible.');
      });
    return () => controller.abort();
  }, [open, status, statusError]);

  useEffect(() => {
    if (!open) return undefined;
    inputRef.current?.focus();
    const onKey = (event) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  useLayoutEffect(() => {
    if (!open || pane !== 'chat' || !logRef.current) {
      logInstanceRef.current = null;
      return;
    }
    const log = logRef.current;
    if (followRef.current) log.scrollTop = log.scrollHeight;
    else if (log !== logInstanceRef.current) log.scrollTop = readingTopRef.current;
    logInstanceRef.current = log;
  }, [messages, open, pane, busy, historyNote, statusError]);

  useEffect(() => {
    if (!open || !userId) return undefined;
    const controller = new AbortController();
    listConversations(controller.signal)
      .then((payload) => {
        if (payload.unprovisioned) {
          setHistoryNote(payload.error || 'Contacte l’administrateur pour vérifier le stockage des conversations.');
          return;
        }
        // Both backends name the list `items` (Worker/D1 and Go);
        // accept a `conversations` alias from any proxy that renames it.
        const items = Array.isArray(payload.items)
          ? payload.items
          : Array.isArray(payload.conversations)
            ? payload.conversations
            : [];
        // Dedupe by id so one stored conversation can never list twice.
        setConversations(mergeSessionEntries(items));
      })
      .catch((error) => {
        if (error.name === 'AbortError') return;
        if (error.status !== 401) setHistoryNote(error.message || 'Historique illisible.');
      });
    return () => controller.abort();
  }, [open, userId, historyVersion]);

  function trackReadingPosition(event) {
    const { scrollHeight, clientHeight, scrollTop } = event.currentTarget;
    const distance = scrollHeight - clientHeight - scrollTop;
    // Moving up from the bottom should detach immediately, even if the
    // movement was only a few pixels. Returning near the end reattaches.
    const movingUp = scrollTop < readingTopRef.current - 1;
    readingTopRef.current = scrollTop;
    updateFollowing(distance <= 3 || (!movingUp && distance <= 36));
  }

  function startFresh() {
    abortRef.current?.abort();
    followLatest();
    clearStoredSession(userId);
    setConversationId('');
    d1GenerationRef.current += 1;
    d1ConversationRef.current = null;
    setMessages([]);
    setHistoryNote('');
    setScopeStatus(null);
    setBusy(false);
    setPane('chat');
  }

  function leaveDocumentStudy() {
    startFresh();
    setActiveDocument(null);
    onClearStudy?.();
  }

  async function openStored(id) {
    if (!id || busy) return;
    setActiveDocument(null);
    setScopeStatus(null);
    onClearStudy?.();
    setHistoryNote('');
    setBusy(true);
    try {
      const loaded = await loadConversation(id);
      rememberSession(userId, id);
      // The opened entry is a conversations-API id: seed it as this
      // session's D1 id so the next turns append to the conversation
      // that was opened instead of silently starting a new one.
      d1GenerationRef.current += 1;
      d1ConversationRef.current = id;
      setConversationId(id);
      followLatest();
      setMessages(messagesFromPayload(loaded.messages));
      setPane('chat');
    } catch (error) {
      clearStoredSession(userId);
      setHistoryNote(error.message || 'Session illisible.');
    } finally {
      setBusy(false);
    }
  }

  function openDocument(doc, citation) {
    const item = normalizeBucketItem(doc);
    if (!item.path) return;
    if (item.type === 'directory') {
      onNavigate(item.path);
      return;
    }
    const page = Number(citation?.page);
    onNavigate(parentPath(item.path));
    onOpenFile({
      ...item,
      ...(item.kind === 'pdf' ? { chatPDFPreview: true } : {}),
      ...(page > 0 ? { previewPage: page, citationBlockId: citation?.blockIds?.[0] || '' } : {}),
    });
  }

  function openCitation(citation) {
    const doc = activeDocument
      || (citation?.sourcePath && { path: citation.sourcePath, type: 'file', name: citation.sourcePath.split('/').pop() });
    if (doc) openDocument(doc, citation);
  }

  async function ask(text, intent = '') {
    const question = text.trim();
    if (!question || busy) return;
    const history = messages
      .filter((item) => item.text && !item.pending)
      .slice(-6)
      .map((item) => ({ role: item.role, content: item.text }));
    const currentConversation = conversationRef.current;
    followLatest();
    idRef.current += 1;
    const userMessageId = `m${idRef.current}`;
    idRef.current += 1;
    const assistantId = `m${idRef.current}`;
    setMessages((current) => [
      ...current,
      { id: userMessageId, role: 'user', text: question },
      { id: assistantId, role: 'assistant', text: '', documents: [], pending: true, question },
    ]);
    setInput('');
    setBusy(true);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const patch = (recipe) => {
      setMessages((current) => current.map((item) => (item.id === assistantId ? recipe(item) : item)));
    };
    // Streamed assistant text, accumulated alongside the rendered
    // patches so the done handler can persist the exchange even when
    // the final result carries no `answer`.
    let streamedText = '';
    try {
      await streamStudyChat({
        surface: CHAT_SURFACE.LIBRARY,
        message: question,
        intent,
        scope: activeDocument ? {
          type: 'document',
          sourcePath: activeDocument.path,
          artifactId: scopeStatus?.artifactId || undefined,
        } : undefined,
        history,
        conversationId: currentConversation,
        contextPath: activeDocument ? parentPath(activeDocument.path) : path,
        provider: activeOption?.id || selectedProvider,
        model: selectedModel || activeOption?.model || '',
        catalog: catalogHint(catalog, status),
        signal: controller.signal,
        onEvent: ({ kind, scope: nextScope, citations: nextCitations, coverage: nextCoverage, text: deltaText, result, data }) => {
          if (kind === 'scope') {
            setScopeStatus(nextScope);
            patch((item) => ({ ...item, scope: nextScope }));
          }
          if (kind === 'sources') patch((item) => ({ ...item, documents: data.documents || [] }));
          if (kind === 'citations') patch((item) => ({
            ...item,
            citations: nextCitations,
            coverage: nextCoverage,
          }));
          if (kind === 'thinking') patch((item) => ({ ...item, thinking: true }));
          if (kind === 'delta') {
            streamedText += deltaText || '';
            patch((item) => ({ ...item, text: `${item.text}${deltaText || ''}` }));
          }
          if (kind === 'done') {
            if (result.scope) setScopeStatus(result.scope);
            if (result.conversationId) {
              rememberSession(userId, result.conversationId);
              setConversationId(result.conversationId);
              // Synchronous ref sync: the next turn must pass this stream
              // id back even if it fires before the effect below re-runs.
              conversationRef.current = result.conversationId;
              // No optimistic history entry here: the stream id belongs
              // to the Go/Appwrite store, while the history list is fed
              // by the conversations API (D1) below. Injecting the stream
              // id into that list made one logical conversation appear
              // as two entries (stream id + D1 id) until the refetch.
            }
            // Persist the exchange through the conversations API: the
            // Go backend cannot store D1 sessions (its saveError is a
            // legacy Appwrite-path artifact), so the Worker/D1 path —
            // or the device cache for guests — is the durable copy.
            // The raw saveError is never shown once this lands.
            // Appends are queued on appendChainRef and read the D1 id at
            // execution time: the previous fire-and-forget append let a
            // fast follow-up turn observe a still-null D1 id and create
            // a second D1 conversation for the same open session.
            const saveError = result.saveError || '';
            const assistantText = result.answer || streamedText;
            const authenticated = Boolean(auth.user?.id || auth.user?.$id);
            const authorId = auth.user?.id || auth.user?.$id || null;
            const generation = d1GenerationRef.current;
            const capturedConversationId = d1ConversationRef.current;
            const runAppend = async () => {
              let appended = { conversationId: null, stored: 'none' };
              try {
                appended = await appendLibraryExchange({
                  authenticated,
                  userText: question,
                  assistantText,
                  citations: result.citations,
                  userId: authorId,
                  conversationId: generation === d1GenerationRef.current
                    ? d1ConversationRef.current
                    : capturedConversationId,
                }) || appended;
              } catch {
                // appendExchange already falls back internally; an
                // unexpected throw must not break the queue or the UI.
              }
              const isCurrentSession = generation === d1GenerationRef.current;
              if (appended.conversationId && isCurrentSession) {
                d1ConversationRef.current = appended.conversationId;
                // Optimistic entry under the D1 id (never the stream
                // id): mergeSessionEntries dedupes by id, so the
                // refetch below replaces it with the server row.
                setConversations((current) => mergeSessionEntries(current, {
                  id: appended.conversationId,
                  title: question.slice(0, 80),
                  preview: question.slice(0, 80),
                  updatedAt: new Date().toISOString(),
                }));
              }
              if (appended.stored === 'server') setHistoryVersion((version) => version + 1);
              if (!isCurrentSession) return;
              if (!saveError) {
                setHistoryNote('');
                return;
              }
              if (appended.stored === 'server') {
                setHistoryNote('Conversation enregistrée dans ton compte.');
              } else if (appended.stored === 'local') {
                setHistoryNote('Conversation gardée sur cet appareil (synchronisation après connexion).');
              } else {
                setHistoryNote('La conversation n’a pas pu être enregistrée.');
              }
            };
            appendChainRef.current = appendChainRef.current.then(runAppend).catch(() => {});
            patch((item) => ({
              ...item,
              text: result.answer || item.text,
              documents: result.documents || item.documents,
              engine: result.engine,
              model: result.model || '',
              attempted: result.attempted || '',
              notice: result.notice || '',
              degraded: Boolean(result.degraded),
              scope: result.scope || item.scope,
              citations: result.citations || item.citations || [],
              coverage: result.coverage || item.coverage || null,
              knowledgeSource: result.knowledgeSource || item.knowledgeSource || '',
              thinking: false,
              pending: false,
            }));
          }
          if (kind === 'error') {
            patch((item) => ({ ...item, text: data.error || item.text, pending: false, error: true }));
          }
        },
      });
      patch((item) => (item.pending ? { ...item, pending: false } : item));
    } catch (error) {
      if (error.name === 'AbortError') return;
      patch((item) => ({
        ...item,
        text: error.message || 'L’assistant n’a pas pu répondre.',
        pending: false,
        error: true,
      }));
    } finally {
      setBusy(false);
    }
  }

  const providers = Array.isArray(status?.providers) ? status.providers : [];
  const enabledProviders = providers.filter((item) => item.enabled);
  const activeOption = enabledProviders.find((item) => item.id === selectedProvider)
    || enabledProviders[0]
    || null;
  const modelOptions = enabledProviders.flatMap((provider) => {
    const models = Array.isArray(provider.models) ? provider.models : [];
    const defaultModel = provider.model
      ? [{ id: provider.model, label: `${provider.model} · par défaut`, free: false, reasoning: false }]
      : [];
    const seen = new Set();
    return [...models, ...defaultModel]
      .filter((model) => {
        if (!model?.id || seen.has(model.id)) return false;
        seen.add(model.id);
        return true;
      })
      .map((model) => ({ ...model, providerId: provider.id, providerLabel: provider.label }));
  });
  const currentModelId = selectedModel
    || modelOptions.find((item) => item.providerId === activeOption?.id && !item.reasoning)?.id
    || modelOptions.find((item) => item.providerId === activeOption?.id)?.id
    || '';
  const currentModel = modelOptions.find((item) => item.id === currentModelId && item.providerId === activeOption?.id)
    || modelOptions.find((item) => item.id === currentModelId)
    || null;
  const engineName = (id) => providers.find((item) => item.id === id)?.label || id || 'le moteur';
  const modelName = (id) => modelOptions.find((item) => item.id === id)?.label || id;

  return (
    <>
      <button
        type="button"
        className={`library-chat-launcher ${open ? 'open' : ''}`}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((current) => !current)}
      >
        <FiMessageCircle aria-hidden="true" />
        <span>{open ? 'Fermer' : 'Assistant'}</span>
        <i aria-hidden="true" />
      </button>

      {open && (
        <section className="library-chat-panel" id={panelId} role="dialog" aria-labelledby={titleId}>
          <header className="library-chat-head">
            <div>
              <strong id={titleId}>{activeDocument ? 'Étudier avec l’IA' : 'Assistant bibliothèque'}</strong>
              <p>{activeDocument?.name || (path ? `Dossier ouvert : ${path}` : 'Toute la bibliothèque')}</p>
            </div>
            {statusError ? (
              <span className="library-chat-pill">Hors ligne</span>
            ) : (
              <div className="library-chat-mode-wrap">
                <div className="library-chat-mode-toggle" role="group" aria-label="Mode de réponse">
                  {(() => {
                    const fastOption = modelOptions.find((item) => !item.reasoning) || modelOptions[0];
                    const deepOption = modelOptions.find((item) => item.reasoning) || modelOptions[modelOptions.length - 1];
                    const isDeep = Boolean(currentModel?.reasoning) || (deepOption && fastOption && deepOption.id !== fastOption.id && currentModel?.id === deepOption.id);
                    const applyOption = (opt) => {
                      if (!opt) return;
                      setSelectedProvider(opt.providerId);
                      setSelectedModel(opt.id);
                      try {
                        window.localStorage.setItem('enise-chat-provider', opt.providerId);
                        window.localStorage.setItem('enise-chat-model', opt.id);
                      } catch {
                        // stockage indisponible
                      }
                    };
                    return (
                      <>
                        <button type="button" aria-pressed={!isDeep} disabled={busy || !fastOption} onClick={() => applyOption(fastOption)}>Rapide</button>
                        <button type="button" aria-pressed={isDeep} disabled={busy || !deepOption} onClick={() => applyOption(deepOption)}>Détaillé</button>
                      </>
                    );
                  })()}
                </div>
                {modelOptions.length > 0 && (
                  <details className="library-chat-advanced">
                    <summary>Avancé</summary>
                    <label className="library-chat-model">
                      <span className="sr-only">Modèle avancé</span>
                      <select
                        value={currentModel ? `${currentModel.providerId}|${currentModel.id}` : ''}
                        disabled={busy}
                        onChange={(event) => {
                          const raw = event.target.value;
                          const sep = raw.indexOf('|');
                          if (sep < 1) return;
                          const providerId = raw.slice(0, sep);
                          const modelId = raw.slice(sep + 1);
                          if (!providerId || !modelId) return;
                          setSelectedProvider(providerId);
                          setSelectedModel(modelId);
                          try {
                            window.localStorage.setItem('enise-chat-provider', providerId);
                            window.localStorage.setItem('enise-chat-model', modelId);
                          } catch {
                            // stockage indisponible
                          }
                        }}
                      >
                        {enabledProviders.length === 0 && <option value="">Bibliothèque</option>}
                        {enabledProviders.map((provider) => (
                          <optgroup key={provider.id} label={provider.label}>
                            {modelOptions
                              .filter((item) => item.providerId === provider.id)
                              .map((item) => (
                                <option key={`${provider.id}|${item.id}`} value={`${provider.id}|${item.id}`}>
                                  {item.label}
                                </option>
                              ))}
                          </optgroup>
                        ))}
                      </select>
                    </label>
                  </details>
                )}
              </div>
            )}
            <button type="button" onClick={() => setOpen(false)} aria-label="Fermer l’assistant">
              <FiX aria-hidden="true" />
            </button>
          </header>

          <div className="library-chat-tabs" role="tablist" aria-label="Assistant">
            <button type="button" role="tab" aria-selected={pane === 'chat'} className={pane === 'chat' ? 'active' : ''} onClick={() => setPane('chat')}>
              Discussion
            </button>
            <button type="button" role="tab" aria-selected={pane === 'history'} className={pane === 'history' ? 'active' : ''} onClick={() => setPane('history')}>
              Historique
              {conversations.length > 0 && <span>{conversations.length}</span>}
            </button>
          </div>
          {historyNote && <p className="library-chat-note">{historyNote}</p>}

          {pane === 'history' ? (
            <div className="library-chat-history" role="tabpanel">
              {!userId && (
                <div className="library-chat-empty">
                  <p>Connecte-toi pour retrouver les conversations de ton compte.</p>
                  {onOpenAuth && <button type="button" onClick={() => onOpenAuth('signin')}>Se connecter</button>}
                </div>
              )}
              {userId && (
                <button type="button" className="library-chat-new" onClick={startFresh} disabled={busy}>Nouvelle session</button>
              )}
              {userId && conversations.length === 0 && (
                <p className="library-chat-empty">Aucune session enregistrée pour le moment.</p>
              )}
              {userId && sessionGroups(conversations).map((group) => (
                <section key={group.label} className="library-chat-group">
                  <h4>{group.label}</h4>
                  {group.items.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={`library-chat-thread${item.id === conversationId ? ' current' : ''}`}
                      disabled={busy}
                      onClick={() => void openStored(item.id)}
                    >
                      <strong>{item.title || item.preview || 'Session'}</strong>
                      <span>Session · {formatChatDate(item.updatedAt) || 'à l’instant'}</span>
                    </button>
                  ))}
                </section>
              ))}
            </div>
          ) : (
          <>
          {activeDocument && (
            <div className="library-chat-scope">
              <FiBookOpen aria-hidden="true" />
              <div>
                <strong>{activeDocument.name}</strong>
                <span>{scopeStatusLabel(scopeStatus)}</span>
              </div>
              <button type="button" onClick={leaveDocumentStudy} disabled={busy}>Quitter</button>
            </div>
          )}
          {conversationId && (
            <div className="library-chat-session-bar">
              <span>Session en cours</span>
              <strong>{activeSessionTitle(conversations, conversationId)}</strong>
              <button type="button" onClick={startFresh} disabled={busy}>Nouvelle</button>
            </div>
          )}
          <div className="library-chat-log" ref={logRef} role="tabpanel" aria-label="Discussion" aria-live="polite" tabIndex={0}
            onScroll={trackReadingPosition}
            onWheel={(event) => {
              if (event.deltaY < 0 && event.currentTarget.scrollTop > 0) updateFollowing(false);
            }}>
            {messages.length === 0 && (
              <article className="library-chat-bubble assistant">
                <AnswerText
                  message={{ text: activeDocument
                    ? `Je vais étudier **${activeDocument.name}**. Si sa structure est prête, mes réponses utiliseront ses sections, pages, tableaux et citations ; sinon je signalerai une lecture partielle.`
                    : 'Je parcours la bibliothèque pour te proposer un document, le résumer et t’y emmener. Pose une question sur un cours, une année ou TOEIC.' }}
                  onCitation={openCitation}
                />
              </article>
            )}
            {statusError && <p className="library-chat-note">{statusError}</p>}
            {messages.length === 0 && (
              <div className="library-chat-suggestions">
                {activeDocument
                  ? STUDY_ACTIONS.map((action) => (
                    <button key={action.intent} type="button" disabled={busy} onClick={() => ask(action.question, action.intent)}>
                      {action.label}
                    </button>
                  ))
                  : SUGGESTIONS.map((suggestion) => (
                    <button key={suggestion} type="button" disabled={busy} onClick={() => ask(suggestion)}>
                      {suggestion}
                    </button>
                  ))}
              </div>
            )}
            {messages.map((message) => (
              <article key={message.id} className={`library-chat-bubble ${message.role}${message.error ? ' error' : ''}`}>
                {message.role === 'assistant' && message.pending && !message.text && (
                  <span className="library-chat-pending" aria-label="Recherche en cours"><i /><i /><i /></span>
                )}
                {message.role === 'assistant' && message.pending && !message.text && message.thinking && (
                  <p className="library-chat-engine">Le modèle réfléchit…</p>
                )}
                {message.role === 'assistant' && message.pending && !message.text && !message.thinking && message.documents?.length > 0 && (
                  <p className="library-chat-engine">Lecture des documents…</p>
                )}
                {message.text && (
                  <AnswerText message={message} onCitation={openCitation} />
                )}
                {message.citations?.length > 0 && (
                  <div className="library-chat-citations" aria-label="Citations du document">
                    {message.citations.map((citation) => (
                      <CitationLink key={citation.citationId} citation={citation} onOpen={openCitation} />
                    ))}
                  </div>
                )}
                <ExtraDocuments message={message} onOpen={openDocument} />
                {message.engine && !message.pending && (
                  <p className="library-chat-engine">
                    {message.engine === 'local'
                      ? (message.degraded && message.attempted
                        ? `Rédaction automatique indisponible avec ${engineName(message.attempted)} · ${modelName(message.model)}.`
                        : 'Recherche dans la bibliothèque.')
                      : `Rédigé avec ${engineName(message.engine)}, à partir ${message.knowledgeSource === 'docling' ? 'de la structure du document et des citations' : 'des documents de la bibliothèque'}.`}
                    {!message.degraded && message.model ? ` Modèle : ${modelName(message.model)}.` : ''}
                  </p>
                )}
                {!message.pending && (message.error || message.degraded) && message.question && (
                  <button
                    type="button"
                    className="library-chat-retry"
                    disabled={busy}
                    onClick={() => ask(message.question)}
                  >
                    Relancer la rédaction
                  </button>
                )}
              </article>
            ))}
          </div>
          {!following && <button type="button" className="library-chat-jump" onClick={() => {
            logRef.current?.focus({ preventScroll: true });
            followLatest();
          }}><FiArrowDown aria-hidden="true" /> Derniers messages</button>}
          </>
          )}

          {pane === 'chat' && (
          <>
          <form
            className="library-chat-form"
            onSubmit={(event) => {
              event.preventDefault();
              ask(input);
            }}
          >
            <label className="sr-only" htmlFor={inputId}>Question à l’assistant</label>
            <textarea
              id={inputId}
              ref={inputRef}
              rows={2}
              maxLength={2000}
              value={input}
              placeholder={activeDocument ? 'Une question sur ce document…' : 'Un cours, une année, un examen…'}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <button type="submit" disabled={busy || !input.trim()} aria-label="Envoyer">
              <FiSend aria-hidden="true" />
            </button>
          </form>
          <p className="library-chat-trust">
            {userId
              ? 'Cette session est enregistrée dans ton compte.'
              : 'Connecte-toi pour garder cette session dans ton compte.'}
            {' '}{activeDocument ? 'Les réponses structurées indiquent leurs pages et blocs sources.' : 'Les cartes viennent de la bibliothèque.'}
          </p>
          </>
          )}
        </section>
      )}
    </>
  );
}

function scopeStatusLabel(scope) {
  switch (scope?.status) {
    case 'structured-ready':
      return 'Analyse structurée';
    case 'artifact-failed':
      return 'Conversion structurée en échec · lecture partielle';
    case 'artifact-oversized':
      return 'Document lourd · lecture partielle';
    case 'artifact-unavailable':
      return 'Artefact indisponible · lecture partielle';
    case 'conversion-pending':
      return 'Conversion en préparation · lecture partielle';
    default:
      return 'Vérification de la version structurée…';
  }
}

function sessionKeyFor(userId) {
  return userId ? `enise-chat-session:${userId}` : '';
}

function rememberSession(userId, id) {
  const key = sessionKeyFor(userId);
  if (!key) return;
  try {
    if (id) window.localStorage.setItem(key, id);
    else window.localStorage.removeItem(key);
  } catch {
    // stockage indisponible
  }
}

function clearStoredSession(userId) {
  rememberSession(userId, '');
}

function readStoredSession(userId) {
  const key = sessionKeyFor(userId);
  if (!key) return '';
  try {
    return window.localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function activeSessionTitle(items, id) {
  const found = items.find((item) => item.id === id);
  return found?.title || found?.preview || 'Discussion';
}

function sessionGroups(items) {
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 86400000;
  const startWeek = startToday - 6 * 86400000;
  const groups = [
    { label: 'Aujourd’hui', items: [] },
    { label: 'Hier', items: [] },
    { label: 'Cette semaine', items: [] },
    { label: 'Plus tôt', items: [] },
  ];
  for (const item of items) {
    // D1 `updatedAt` is SQLite UTC ("YYYY-MM-DD HH:MM:SS"): parse it
    // explicitly instead of relying on engine-specific Date.parse.
    const at = parseD1Timestamp(item.updatedAt);
    if (Number.isNaN(at)) groups[0].items.push(item);
    else if (at >= startToday) groups[0].items.push(item);
    else if (at >= startYesterday) groups[1].items.push(item);
    else if (at >= startWeek) groups[2].items.push(item);
    else groups[3].items.push(item);
  }
  return groups.filter((group) => group.items.length > 0);
}

function formatChatDate(value) {
  const at = parseD1Timestamp(value);
  if (Number.isNaN(at)) return '';
  return new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(at));
}

function messagesFromPayload(list) {
  return (Array.isArray(list) ? list : []).map((item, index) => ({
    id: item.id || `stored-${index}`,
    role: item.role === 'assistant' ? 'assistant' : 'user',
    // Go rows call it `text`; the D1 contract calls it `body` (the
    // Worker emits both aliases, this keeps either restore readable).
    text: item.text || item.body || item.content || '',
    documents: Array.isArray(item.documents) ? item.documents : [],
  }));
}

// Documents cards for files the answer text did not already reference as
// inline file chips (no duplicate listing of the same document).
function ExtraDocuments({ message, onOpen }) {
  const docs = documentsNotReferencedInText(message?.documents, message?.text);
  if (!docs.length) return null;
  return (
    <div className="library-chat-docs">
      {docs.map((doc) => (
        <DocumentCard key={doc.path} doc={doc} onOpen={onOpen} />
      ))}
    </div>
  );
}

function DocumentCard({ doc, onOpen }) {
  const kind = getFileKind(doc.path, doc.type || 'file');
  return (
    <button type="button" className="library-chat-doc" onClick={() => onOpen(doc)}>
      <span>{KIND_LABEL[kind] || 'Fichier'}</span>
      <strong>{doc.name || doc.path}</strong>
      <em>{doc.path}</em>
      {doc.reason && <small>{doc.reason}</small>}
      {doc.excerpt && <p>{doc.excerpt}</p>}
      <b>Ouvrir</b>
    </button>
  );
}

// Shared markdown engine (the reader surface): fenced code, headings,
// lists and task items, blockquotes, safe links, file chips and
// chart/svg/html artifacts, plus [Sn] markers rendered as compact
// citation chips through onCitation. The clickable citation list and
// the document cards stay rendered by LibraryChat below the answer.
function AnswerText({ message, onCitation }) {
  const adapted = adaptLibraryMessage(message);
  return (
    <AssistantMessageBody
      message={adapted.text}
      citations={adapted.citations}
      onCitation={onCitation}
    />
  );
}
