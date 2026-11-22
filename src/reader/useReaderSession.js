import { useEffect, useMemo, useReducer } from 'react';

export const initialReaderSession = {
  sourcePath: '',
  revision: '',
  artifactId: '',
  mode: 'structured',
  activeAnchor: null,
  activePage: 1,
  activeCitation: null,
  pendingAsk: null,
  staleRevision: false,
  askCount: 0,
};

/**
 * One source of truth for the reader session. Selection, citations and page
 * are events on the session, not parallel states in the workspace. A revision
 * change keeps an active anchor visible but marks it as stale: nothing from a
 * previous PDF revision may be sent or navigated to until it is verified.
 */
export function readerSessionReducer(state, event) {
  switch (event.type) {
    case 'reset': {
      if (state.sourcePath === event.sourcePath && state.mode === event.mode) return state;
      return {
        ...state,
        sourcePath: event.sourcePath,
        mode: event.mode,
        activeAnchor: null,
        activeCitation: null,
        pendingAsk: null,
        staleRevision: false,
      };
    }
    case 'revision': {
      const artifactId = event.artifactId === undefined ? state.artifactId : event.artifactId;
      if (state.revision === event.revision && state.artifactId === artifactId) return state;
      const hasActiveTarget = Boolean(state.activeAnchor || state.activeCitation || state.pendingAsk);
      return {
        ...state,
        revision: event.revision,
        artifactId,
        staleRevision: hasActiveTarget,
      };
    }
    case 'verify':
      if (!state.staleRevision) return state;
      return {
        ...state,
        staleRevision: false,
        activeAnchor: null,
        activeCitation: null,
        pendingAsk: null,
      };
    case 'page':
      if (state.activePage === event.page) return state;
      return { ...state, activePage: event.page };
    case 'select':
      // A fresh selection on a new revision invalidates the previous citation
      // and any queued ask: their anchor no longer exists in this document.
      return {
        ...state,
        activeAnchor: event.anchor,
        activeCitation: state.staleRevision ? null : state.activeCitation,
        pendingAsk: state.staleRevision ? null : state.pendingAsk,
        staleRevision: false,
      };
    case 'clearAnchor':
      if (!state.activeAnchor && !state.pendingAsk) return state;
      return { ...state, activeAnchor: null, pendingAsk: null };
    case 'ask':
      return {
        ...state,
        pendingAsk: { id: state.askCount + 1, anchor: state.activeAnchor, action: event.action || {} },
        askCount: state.askCount + 1,
      };
    case 'consumeAsk':
      if (!state.pendingAsk) return state;
      return { ...state, pendingAsk: null };
    case 'cite':
      if (state.staleRevision) return state;
      // A stream preview only paints evidence; it never moves the page target
      // (the URL and the page field are driven by activePage).
      return {
        ...state,
        activeCitation: event.citation,
        activePage: event.citation?.source === 'stream'
          ? state.activePage
          : Number(event.citation?.page) || state.activePage,
      };
    case 'clearCitation':
      if (!state.activeCitation) return state;
      return { ...state, activeCitation: null };
    default:
      return state;
  }
}

export function useReaderSession({ sourcePath, mode }) {
  const [session, dispatch] = useReducer(readerSessionReducer, {
    ...initialReaderSession,
    sourcePath,
    mode,
  });

  useEffect(() => {
    dispatch({ type: 'reset', sourcePath, mode });
  }, [sourcePath, mode]);

  const actions = useMemo(() => ({
    setRevision: (revision, artifactId) => dispatch({ type: 'revision', revision, artifactId }),
    verify: () => dispatch({ type: 'verify' }),
    setPage: (page) => dispatch({ type: 'page', page }),
    select: (anchor) => dispatch({ type: 'select', anchor }),
    clearAnchor: () => dispatch({ type: 'clearAnchor' }),
    ask: (action) => dispatch({ type: 'ask', action }),
    consumeAsk: () => dispatch({ type: 'consumeAsk' }),
    cite: (citation) => dispatch({ type: 'cite', citation }),
    clearCitation: () => dispatch({ type: 'clearCitation' }),
  }), []);

  return [session, actions];
}
