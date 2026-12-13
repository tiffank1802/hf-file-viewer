import { apiCredentials, apiUrl } from '../utils/runtime.js';
import { emitRecoEvent } from './recommendationsApi.js';

async function request(path, { method = 'GET', body } = {}) {
  const response = await fetch(apiUrl(path), {
    method,
    credentials: apiCredentials(),
    headers: {
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || 'Favoris indisponibles.');
    error.status = response.status;
    throw error;
  }
  return payload;
}

export function listFavorites() {
  return request('/api/favorites');
}

export async function addFavorite(item) {
  const payload = await request('/api/favorites', { method: 'POST', body: item });
  emitRecoEvent({ type: 'favorite_added', filePath: item?.path }, { authenticated: true });
  return payload;
}

export async function removeFavorite(item) {
  const payload = await request('/api/favorites/remove', { method: 'POST', body: item });
  emitRecoEvent({ type: 'favorite_removed', filePath: item?.path }, { authenticated: true });
  return payload;
}

export function setFavoriteNote(rowId, note) {
  return request('/api/favorites/note', { method: 'POST', body: { rowId, note } });
}

export function importFavorites(items) {
  return request('/api/favorites/import', { method: 'POST', body: { items } });
}
