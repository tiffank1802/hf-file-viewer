import { useCallback, useEffect, useRef, useState } from 'react';
import { apiCredentials, apiUrl } from '../utils/runtime';
import { normalizeSuggestions, suggestionRequest } from './suggestionContract';

const IDLE = { items: [], loading: false, error: '', engine: '' };

/**
 * Loads server-resolved passage proposals for one reader question. The request
 * is built from an allowlist and the response is validated against the current
 * revision: nothing from the model or an older document can become a target.
 */
export function useSuggestions({ sourceRevision = '', artifactId = '' } = {}) {
  const [state, setState] = useState(IDLE);
  const controllerRef = useRef(null);
  const generationRef = useRef(0);

  const clear = useCallback(() => {
    generationRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
    setState(IDLE);
  }, []);

  const load = useCallback(async (context) => {
    const payload = suggestionRequest(context);
    if (!payload.message || !payload.scope.sourcePath) return [];
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const generation = ++generationRef.current;
    setState({ items: [], loading: true, error: '', engine: '' });
    try {
      const response = await fetch(apiUrl('/api/chat/suggestions'), {
        method: 'POST',
        credentials: apiCredentials(),
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
      });
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      if (!response.ok) throw new Error(body?.error || 'Les passages proposés sont indisponibles.');
      const items = normalizeSuggestions(body?.suggestions, { sourceRevision, artifactId });
      if (generation !== generationRef.current) return [];
      setState({
        items,
        loading: false,
        error: items.length ? '' : 'Aucun passage fiable à proposer pour cette question.',
        engine: typeof body?.engine === 'string' ? body.engine : '',
      });
      return items;
    } catch (error) {
      if (error.name === 'AbortError' || generation !== generationRef.current) return [];
      setState({ items: [], loading: false, error: error.message || 'Les passages proposés sont indisponibles.', engine: '' });
      return [];
    } finally {
      if (generation === generationRef.current) controllerRef.current = null;
    }
  }, [artifactId, sourceRevision]);

  useEffect(() => () => {
    generationRef.current += 1;
    controllerRef.current?.abort();
  }, []);

  return {
    suggestions: state.items,
    loading: state.loading,
    error: state.error,
    engine: state.engine,
    load,
    clear,
  };
}

export default useSuggestions;
