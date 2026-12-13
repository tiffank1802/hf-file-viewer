import { apiCredentials, apiUrl } from '../utils/runtime.js';

// Recommendation events carry bounded metadata only (see
// docs/RECOMMENDATION_READER_UI_ARCHITECTURE.md §1.2): no free text — no
// question, selection, note body or searched query ever leaves the client.
export const RECO_OPT_OUT_KEY = 'enise-reco-optout';
export const RECO_COHORT_KEY = 'enise-reco-cohort';

const RECO_EVENT_TYPES = new Set([
  'doc_open',
  'doc_progress',
  'selection_created',
  'annotation_created',
  'citation_opened',
  'assistant_asked',
  'favorite_added',
  'favorite_removed',
  'search_clicked',
  'preview_opened',
  'reco_impression',
  'reco_clicked',
  'reco_dismissed',
]);

// Kept in sync with the profile enums in services/authApi.js (the only
// import allowed here is utils/runtime, so the lists are duplicated).
const PROMOTIONS = new Set(['3A', '4A', '5A', 'Alumni', 'Staff']);
const FILIERES = new Set(['GM', 'GC', 'GP', 'Autre']);

// Auth state noted by the rail (the only component that knows the profile):
// emissions are dropped when signed out, and the cached cohort is only
// reused for the exact user it was cached for (shared-browser safety).
let recoAuthUserId = null;
let recoAuthenticated = null;

function clearCohortCache() {
  try {
    resolveStorage()?.removeItem(RECO_COHORT_KEY);
  } catch {
    // Private mode / quota: nothing to clear.
  }
}

export function noteRecoAuthState(authenticated, userId) {
  recoAuthenticated = authenticated ? true : false;
  recoAuthUserId = authenticated ? userId || null : null;
  if (!authenticated) clearCohortCache();
}

function resolveStorage() {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    // Private mode / blocked storage: recommendation features stay off.
    return null;
  }
}

export function isRecoOptedOut() {
  try {
    return resolveStorage()?.getItem(RECO_OPT_OUT_KEY) === '1';
  } catch {
    // Unreadable storage: treat as not opted out, emission stays best-effort.
    return false;
  }
}

export function setRecoOptedOut(optedOut) {
  try {
    const storage = resolveStorage();
    if (!storage) return;
    if (optedOut) storage.setItem(RECO_OPT_OUT_KEY, '1');
    else storage.removeItem(RECO_OPT_OUT_KEY);
  } catch {
    // Private mode / quota: the preference simply does not persist.
  }
}

function sanitizeCohort(value) {
  if (!value || typeof value !== 'object') return {};
  const cohort = {};
  if (PROMOTIONS.has(value.promotion)) cohort.promotion = value.promotion;
  if (FILIERES.has(value.filiere)) cohort.filiere = value.filiere;
  return cohort;
}

/**
 * Cache the signed-in profile cohort so reader events (which have no
 * profile handy) can still be tagged. Only enum-shaped values are kept.
 */
export function cacheCohort(profile, userId) {
  const cohort = sanitizeCohort(profile);
  if (userId !== undefined) recoAuthUserId = userId || null;
  try {
    resolveStorage()?.setItem(
      RECO_COHORT_KEY,
      JSON.stringify({ userId: userId ?? recoAuthUserId, ...cohort }),
    );
  } catch {
    // Private mode / quota: events will simply be sent without a cohort.
  }
  return cohort;
}

function readCachedCohort() {
  try {
    const raw = resolveStorage()?.getItem(RECO_COHORT_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    const cachedUserId = parsed?.userId || null;
    // Never tag another user's events with a stale cohort from a shared browser.
    if (cachedUserId && cachedUserId !== recoAuthUserId) return {};
    return sanitizeCohort(parsed);
  } catch {
    return {};
  }
}

function cleanToken(value, max = 48) {
  const normalized = String(value ?? '').trim();
  if (!normalized || normalized.length > max || !/^[A-Za-z0-9][A-Za-z0-9+_.:-]*$/.test(normalized)) return '';
  return normalized;
}

function cleanCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  return Math.min(Math.round(number), 1_000_000);
}

/**
 * Fire-and-forget emission of one bounded recommendation event. Unknown
 * types, free-text fields and invalid cohort values are dropped here, so
 * callers cannot leak content through this channel by mistake.
 */
export function emitRecoEvent(event, options = {}) {
  if (!event || typeof event !== 'object') return false;
  if (isRecoOptedOut()) return false;
  if (typeof fetch !== 'function') return false;
  // Signed-out emissions only burn the shared IP rate-limit bucket (401s):
  // callers that know the auth state pass it; the rail notes it globally.
  if (options?.authenticated === false) return false;
  if (recoAuthenticated === false && options?.authenticated !== true) return false;

  const type = cleanToken(event.type);
  if (!RECO_EVENT_TYPES.has(type)) return false;

  const filePath = String(event.filePath || '').trim();
  if (!filePath || filePath.length > 2048) return false;

  const cohort = { ...readCachedCohort(), ...sanitizeCohort(event) };
  const payload = { type, filePath };
  for (const key of ['kind', 'action', 'bucket', 'recoGroup']) {
    const value = cleanToken(event[key]);
    if (value) payload[key] = value;
  }
  for (const key of ['page', 'recoRank']) {
    const value = cleanCount(event[key]);
    if (value !== null) payload[key] = value;
  }
  if (cohort.promotion) payload.promotion = cohort.promotion;
  if (cohort.filiere) payload.filiere = cohort.filiere;

  try {
    const result = fetch(apiUrl('/api/recommendations/events'), {
      method: 'POST',
      credentials: apiCredentials(),
      keepalive: true,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    void Promise.resolve(result).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

async function request(path, { method = 'GET', signal } = {}) {
  const response = await fetch(apiUrl(path), {
    method,
    credentials: apiCredentials(),
    headers: {
      Accept: 'application/json',
      // Worker CSRF guard requires JSON content type on mutations (incl. DELETE).
      ...(method !== 'GET' && method !== 'HEAD' ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(signal ? { signal } : {}),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || 'Recommandations indisponibles.');
    error.status = response.status;
    throw error;
  }
  return payload;
}

export function fetchRecommendations(signal) {
  return request('/api/recommendations', { signal });
}

export function deleteMyRecoEvents() {
  return request('/api/recommendations/events', { method: 'DELETE' });
}
