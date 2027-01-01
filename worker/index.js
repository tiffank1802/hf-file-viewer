import { handleAnnotationsRequest } from './annotations.js';
import { handleAuthRequest } from './auth.js';
import { handleCanvasesRequest } from './canvases.js';
import { handleConversationsRequest } from './conversations.js';
import { handleFavoritesRequest } from './favorites.js';
import { handleRecommendationsRequest } from './recommendations.js';

import { handleWebDavRequest } from './webdav.js';

const HF_ORIGIN = 'https://huggingface.co';
const DEFAULT_BUCKET_ID = 'ktongue/ENISE-SITE';
/**
 * Version des clés de cache (Cache API et Workers KV).
 *
 * Le Cache API des Workers ne se purge pas par URL et n’est pas vidé
 * datacenter par datacenter via cache.delete depuis l’extérieur : pour
 * invalider d’un coup un état périmé (par exemple un index calculé à 0
 * pendant la création du bucket Hugging Face), incrémenter cette version
 * puis redéployer. Les anciennes entrées deviennent orphelines et expirent
 * naturellement selon leur TTL.
 */
const CACHE_KEY_VERSION = 'v2';
/**
 * Fraîcheur des documents d’arborescence et d’index.
 *
 * Un document plus vieux que ce délai est encore servi immédiatement, mais le
 * Worker relit le bucket en arrière-plan : un dossier ajouté dans Hugging Face
 * apparaît donc en quelques minutes, sans déploiement. Garder ces valeurs
 * courtes ne coûte rien au visiteur, qui ne paie jamais la relecture.
 */
const DEFAULT_TREE_TTL = 5 * 60;
const DEFAULT_INDEX_TTL = 10 * 60;
const DEFAULT_FILE_TTL = 7 * 24 * 60 * 60;
const DEFAULT_KV_TTL = 24 * 60 * 60;
/**
 * TTL de l’entrée conservée dans le Cache API.
 *
 * Volontairement long : la fraîcheur est jugée sur l’horodatage du contenu
 * (`storedAt`), pas sur l’expiration de l’entrée. Un document périmé reste
 * ainsi disponible le temps de la relecture en arrière-plan.
 */
const DEFAULT_EDGE_ENTRY_TTL = 24 * 60 * 60;
/** Cache navigateur des documents d’index (1 à 2 minutes). */
const DEFAULT_BROWSER_CACHE_TTL = 120;
/** Délai minimal entre deux rattrapages d’un même document. */
const REFRESH_COOLDOWN_MS = 30_000;
const DEFAULT_MAX_CACHEABLE_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TREE_PAGES = 45;
const MAX_INDEX_ITEMS = 50_000;
const APS_BASE_URL = 'https://developer.api.autodesk.com';
const DEFAULT_APS_CACHE_TTL = 24 * 60 * 60;
const DEFAULT_APS_UPLOAD_BYTES = 100 * 1024 * 1024;
const DEFAULT_OFFICE_PDF_CACHE_TTL = 7 * 24 * 60 * 60;
const DEFAULT_MAX_OFFICE_CONVERT_BYTES = 25 * 1024 * 1024;
const OFFICE_CONVERTIBLE_EXTENSIONS = new Set([
  'doc', 'docx', 'docm', 'xls', 'xlsx', 'xlsm', 'ppt', 'pptx', 'pptm',
  'odt', 'ods', 'odp',
]);
const DEFAULT_LINK_PREVIEW_CACHE_TTL = 24 * 60 * 60;
const LINK_PREVIEW_TIMEOUT_MS = 10_000;
const MAX_LINK_PREVIEW_BYTES = 128 * 1024;
const DEFAULT_MODEL3D_CACHE_TTL = 7 * 24 * 60 * 60;
const DEFAULT_MAX_MODEL3D_BYTES = 25 * 1024 * 1024;
// Le Space ktongue/Rupture est désormais réservé au prétraitement Docling.
// La conversion 3D à la demande reste disponible uniquement si un service
// distinct est explicitement configuré.
const DEFAULT_MODEL3D_CONVERT_URL = '';
const DEFAULT_MAX_SOLIDWORKS_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_SOLIDWORKS_DEPENDENCY_FILES = 64;
const DEFAULT_MAX_SOLIDWORKS_BUNDLE_BYTES = 250 * 1024 * 1024;
const SOLIDWORKS_EXTENSIONS = new Set(['sldprt', 'sldasm']);
const DEFAULT_SOLIDWORKS_OUTPUT_PREFIX = 'derived/step';
const MODEL3D_GLB_EXTENSIONS = new Set(['step', 'stp', 'iges', 'igs', 'stl', 'obj']);
const MODEL3D_QUALITIES = new Set(['draft', 'standard', 'fine']);

const API_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'X-Robots-Tag': 'noindex, nofollow',
};

const TAURI_CORS_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

const CORS_EXPOSE_HEADERS = 'Content-Range, Content-Length, Accept-Ranges, ETag, Last-Modified, X-Cache-Status, X-Model3D-Meta, Retry-After';

export function resolveAllowedCorsOrigin(request, env) {
  const origin = String(request?.headers?.get('Origin') || '').trim();
  if (!origin) return '';
  if (TAURI_CORS_ORIGINS.has(origin)) return origin;
  const extra = String(env?.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return extra.includes(origin) ? origin : '';
}

function withCorsHeaders(response, allowedOrigin) {
  if (!allowedOrigin || !response) return response;
  // Re-wrapping a Response can drop Set-Cookie (forbidden header in
  // some runtimes): capture it first and re-append it on the copy.
  const setCookies =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : response.headers.get('Set-Cookie')
        ? [response.headers.get('Set-Cookie')]
        : [];
  const wrapped = new Response(response.body, response);
  wrapped.headers.delete('Set-Cookie');
  for (const cookie of setCookies) wrapped.headers.append('Set-Cookie', cookie);
  wrapped.headers.set('Access-Control-Allow-Origin', allowedOrigin);
  wrapped.headers.set('Access-Control-Allow-Credentials', 'true');
  wrapped.headers.set('Access-Control-Expose-Headers', CORS_EXPOSE_HEADERS);
  wrapped.headers.append('Vary', 'Origin');
  return wrapped;
}

export default {
  // Daily retention purge (wrangler.jsonc triggers.crons): raw
  // recommendation events older than 180 days are deleted, then expired
  // D1 auth sessions. Aggregates are computed from events on demand,
  // so purging only bounds history depth.
  async scheduled(event, env) {
    if (!env?.USER_DB) return;
    try {
      const result = await env.USER_DB
        .prepare("DELETE FROM reco_events WHERE created_at < datetime('now', '-180 days')")
        .run();
      const sessions = await env.USER_DB
        .prepare("DELETE FROM sessions WHERE expires_at < datetime('now')")
        .run();
      console.log(
        'retention purge: deleted',
        result?.meta?.changes ?? 0,
        'reco events,',
        sessions?.meta?.changes ?? 0,
        'expired sessions',
      );
    } catch (error) {
      console.error('retention purge failed', error?.name);
    }
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/dav' || url.pathname.startsWith('/dav/')) {
      return await handleWebDavRequest(request, url, env, {
        getTree: async (prefix, workerEnv) => {
          const treeReq = new Request(
            `${url.origin}/api/tree?prefix=${encodeURIComponent(prefix || '')}`,
            { method: 'GET' },
          );
          const treeRes = await handleTree(treeReq, workerEnv, ctx);
          if (!treeRes.ok) return [];
          const data = await treeRes.json().catch(() => null);
          return Array.isArray(data?.items) ? data.items : [];
        },
        getFile: async (origReq, filePath, workerEnv) => {
          const headers = new Headers();
          const range = origReq.headers.get('Range');
          if (range) headers.set('Range', range);
          const fileReq = new Request(
            `${url.origin}/api/file?path=${encodeURIComponent(filePath)}`,
            { method: origReq.method, headers },
          );
          return await handleFile(fileReq, workerEnv, ctx);
        },
      });
    }

    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    const allowedOrigin = resolveAllowedCorsOrigin(request, env);

    if (request.method === 'OPTIONS') {
      return withCorsHeaders(
        new Response(null, {
          status: 204,
          headers: {
            ...API_SECURITY_HEADERS,
            Allow: 'GET, HEAD, POST, PATCH, DELETE, OPTIONS',
            'Access-Control-Allow-Methods': 'GET, HEAD, POST, PATCH, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Range, If-Range, Content-Type, Authorization',
            'Access-Control-Max-Age': '86400',
          },
        }),
        allowedOrigin,
      );
    }

    const response = await handleApiRequest(request, url, env, ctx);
    return withCorsHeaders(response, allowedOrigin);
  },
};

async function handleApiRequest(request, url, env, ctx) {
    try {
      if (url.pathname === '/api/health') {
        return handleHealth(env);
      }

      if (url.pathname === '/api/tree') {
        assertMethod(request, ['GET']);
        return await handleTree(request, env, ctx);
      }

      if (url.pathname === '/api/index') {
        assertMethod(request, ['GET']);
        return await handleIndex(request, env, ctx);
      }

      // Le suffixe `/api/file/<...>` expose le vrai nom (et son extension)
      // dans le chemin : ShareCAD détecte le format CAO depuis l’URL et ne
      // gère pas forcément les query strings. Avec `path`, le suffixe est
      // décoratif ; sans `path`, il porte le chemin complet du fichier.
      if (url.pathname === '/api/file' || url.pathname.startsWith('/api/file/')) {
        assertMethod(request, ['GET', 'HEAD']);
        // The reader must not use the path-only edge cache: its PDF ranges
        // are checked against a strong upstream revision by the Go API.
        if (url.searchParams.get('reader') === '1') return await proxyGoChat(request, env, true);
        return await handleFile(request, env, ctx);
      }

      if (url.pathname === '/api/counts') {
        assertMethod(request, ['GET']);
        return await handleCounts(request, env, ctx);
      }

      if (url.pathname === '/api/aps/token') {
        assertMethod(request, ['GET']);
        return await handleApsToken(request, env);
      }

      if (url.pathname === '/api/aps/view') {
        assertMethod(request, ['POST']);
        return await handleApsView(request, env, ctx);
      }

      if (url.pathname === '/api/aps/status') {
        assertMethod(request, ['GET']);
        return await handleApsStatus(request, env, ctx);
      }

      if (url.pathname === '/api/office/status') {
        assertMethod(request, ['GET']);
        return handleOfficeStatus(env);
      }

      if (url.pathname === '/api/office/pdf') {
        assertMethod(request, ['GET']);
        return await handleOfficePdf(request, env, ctx);
      }

      if (url.pathname === '/api/link/preview') {
        assertMethod(request, ['GET']);
        return await handleLinkPreview(request, env, ctx);
      }

      if (url.pathname === '/api/model3d/status') {
        assertMethod(request, ['GET']);
        return handleModel3dStatus(env);
      }

      if (url.pathname === '/api/model3d/glb') {
        assertMethod(request, ['GET']);
        return await handleModel3dGlb(request, env, ctx);
      }

      if (url.pathname === '/api/solidworks/status') {
        assertMethod(request, ['GET']);
        return handleSolidworksStatus(env);
      }

      if (url.pathname === '/api/solidworks/step') {
        assertMethod(request, ['POST']);
        return await handleSolidworksStep(request, env);
      }

      if (url.pathname.startsWith('/api/reader/')) {
        assertMethod(request, url.pathname === '/api/reader/metrics' ? ['POST'] : ['GET']);
        return await proxyGoChat(request, env);
      }

      if (
        url.pathname === '/api/chat/conversations' ||
        url.pathname.startsWith('/api/chat/conversations/')
      ) {
        const root = url.pathname === '/api/chat/conversations';
        assertMethod(request, root ? ['GET', 'POST'] : ['GET', 'POST', 'DELETE']);
        const conversationsResponse = await handleConversationsRequest(request, env);
        return conversationsResponse ?? (await proxyGoChat(request, env));
      }

      if (url.pathname === '/api/chat/status' || url.pathname === '/api/chat') {
        assertMethod(request, url.pathname === '/api/chat' ? ['POST'] : ['GET']);
        return await proxyGoChat(request, env);
      }

      if (url.pathname === '/api/annotations' || url.pathname.startsWith('/api/annotations/')) {
        const root = url.pathname === '/api/annotations';
        assertMethod(request, root ? ['GET', 'POST'] : ['PATCH', 'DELETE']);
        const annotationsResponse = await handleAnnotationsRequest(request, env, url);
        return annotationsResponse ?? (await proxyGoAuth(request, env));
      }

      if (url.pathname === '/api/recommendations' || url.pathname.startsWith('/api/recommendations/')) {
        assertMethod(request, url.pathname === '/api/recommendations' ? ['GET'] : ['POST', 'DELETE']);
        const recommendationsResponse = await handleRecommendationsRequest(request, env);
        return recommendationsResponse ?? (await proxyGoAuth(request, env));
      }

      if (url.pathname === '/api/favorites' || url.pathname.startsWith('/api/favorites/')) {
        assertMethod(request, url.pathname === '/api/favorites' ? ['GET', 'POST'] : ['POST']);
        const favoritesResponse = await handleFavoritesRequest(request, env);
        return favoritesResponse ?? (await proxyGoAuth(request, env));
      }

      if (url.pathname === '/api/canvases' || url.pathname.startsWith('/api/canvases/')) {
        const root = url.pathname === '/api/canvases';
        assertMethod(request, root ? ['GET', 'POST'] : ['GET', 'PUT', 'DELETE']);
        const canvasesResponse = await handleCanvasesRequest(request, env);
        return (
          canvasesResponse ??
          jsonResponse(
            { error: 'Route API introuvable.' },
            { status: 404, cacheControl: 'no-store' },
          )
        );
      }

      if (url.pathname === '/api/auth/dav-tokens' || url.pathname.startsWith('/api/auth/dav-tokens/')) {
        const root = url.pathname === '/api/auth/dav-tokens';
        assertMethod(request, root ? ['GET', 'POST'] : ['DELETE']);
        return await proxyGoAuth(request, env);
      }

      if (url.pathname === '/api/auth/verify-dav-token') {
        assertMethod(request, ['POST']);
        return await proxyGoAuth(request, env);
      }

      if (url.pathname === '/api/dav' || url.pathname.startsWith('/api/dav/')) {
        assertMethod(request, ['GET', 'HEAD', 'PUT', 'DELETE']);
        return await proxyGoDav(request, env);
      }

      if (url.pathname.startsWith('/api/auth/')) {
        const authResponse = await handleAuthRequest(request, env);
        if (authResponse) return authResponse;
      }

      if (url.pathname.startsWith('/api/auth/')) {
        assertMethod(request, url.pathname === '/api/auth/session' ? ['GET'] : ['POST']);
        return await proxyGoAuth(request, env);
      }

      return jsonResponse(
        { error: 'Route API introuvable.' },
        { status: 404, cacheControl: 'no-store' },
      );
    } catch (error) {
      if (error instanceof HttpError) {
        return jsonResponse(
          { error: error.message },
          { status: error.status, cacheControl: 'no-store' },
        );
      }

      console.error('Unhandled Worker error', error);
      return jsonResponse(
        { error: 'Le service documentaire est momentanément indisponible.' },
        { status: 500, cacheControl: 'no-store' },
      );
    }
}

/** Cache navigateur des documents d’index : court, pour voir les nouveautés. */
export function browserCacheControl(env) {
  const seconds = positiveInteger(env?.DOCUMENT_BROWSER_TTL, DEFAULT_BROWSER_CACHE_TTL);
  return `public, max-age=${seconds}, stale-while-revalidate=${seconds * 5}`;
}

/** Enveloppe stockée : corps du document + instant de la relecture du bucket. */
export function encodeCacheEntry(body, storedAt = null) {
  return JSON.stringify({ storedAt, body });
}

/**
 * Relit une entrée de cache.
 *
 * Les entrées écrites avant l’arrivée de l’enveloppe sont des documents
 * bruts : elles restent lisibles mais sans date, donc considérées comme
 * périmées et rafraîchies en arrière-plan.
 */
export function decodeCacheEntry(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && typeof parsed.body === 'string') {
      return {
        body: parsed.body,
        storedAt: typeof parsed.storedAt === 'string' ? parsed.storedAt : null,
      };
    }
  } catch {
    // Corps brut : traité comme une entrée sans horodatage.
  }
  return { body: raw, storedAt: null };
}

/** Âge d’une entrée en millisecondes ; `Infinity` sans horodatage. */
export function entryAgeMs(entry, now = Date.now()) {
  const storedAt = Date.parse(entry?.storedAt ?? '');
  return Number.isFinite(storedAt) ? now - storedAt : Infinity;
}

/** Empreinte du contenu utile d’un document, sans sa date de collecte. */
export function payloadSignature(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      delete parsed.fetchedAt;
      return JSON.stringify(parsed);
    }
  } catch {
    // Corps non JSON : comparé tel quel.
  }
  return String(raw);
}

function edgeEntryTtl(env) {
  return positiveInteger(env?.EDGE_ENTRY_TTL, DEFAULT_EDGE_ENTRY_TTL);
}

function refreshKey({ cacheKey, kvKey }) {
  return kvKey || cacheKey.url;
}

/**
 * Délai minimal entre deux rattrapages du même document.
 *
 * Il n’a d’effet qu’après un échec : une relecture réussie remet l’entrée à
 * l’heure, donc plus aucun rattrapage n’est déclenché avant le TTL suivant.
 */
export function refreshCooldownMs(env) {
  const value = Number.parseInt(env?.REFRESH_COOLDOWN_MS, 10);
  return Number.isFinite(value) && value >= 0 ? value : REFRESH_COOLDOWN_MS;
}

/** Relecture en arrière-plan, sans faire attendre la requête en cours. */
function scheduleRefresh(ctx, env, options) {
  const key = refreshKey(options);
  const now = Date.now();
  if (now - (refreshAttempts.get(key) || 0) < refreshCooldownMs(env)) return;
  refreshAttempts.set(key, now);
  ctx.waitUntil(
    refreshJson(ctx, env, options).catch((error) => {
      console.error('Relecture du bucket impossible', error);
    }),
  );
}

const inflightRefreshes = new Map();
const refreshAttempts = new Map();

/**
 * Relit le bucket puis met à jour le Cache API et Workers KV.
 *
 * Deux précautions ménagent le quota gratuit de Workers KV (1000 écritures
 * par jour) : une seule relecture à la fois par document, et une écriture
 * seulement quand le contenu a réellement changé (la date de collecte
 * `fetchedAt` change à chaque passage et ne compte pas).
 */
async function refreshJson(ctx, env, { cacheKey, kvKey, buildBody }) {
  const key = refreshKey({ cacheKey, kvKey });
  const running = inflightRefreshes.get(key);
  if (running) return running;

  const task = (async () => {
    const body = await buildBody();
    const envelope = encodeCacheEntry(body, new Date().toISOString());
    storeJsonInCache(ctx, caches.default, cacheKey, envelope, edgeEntryTtl(env));
    if (kvKey) {
      const previous = decodeCacheEntry(await readMetadataKv(env, kvKey));
      if (!previous || payloadSignature(previous.body) !== payloadSignature(body)) {
        storeMetadataKv(ctx, env, kvKey, envelope);
      }
    }
    return body;
  })();

  inflightRefreshes.set(key, task);
  const release = () => {
    if (inflightRefreshes.get(key) === task) inflightRefreshes.delete(key);
  };
  task.then(release, release);
  return task;
}

/**
 * Sert un document JSON mis en cache (Cache API → Workers KV → Hugging Face).
 *
 * Un document périmé est renvoyé immédiatement : la relecture du bucket se
 * poursuit en arrière-plan pour les visiteurs suivants. La fraîcheur vient de
 * `storedAt`, ce qui permet de garder l’entrée plus longtemps que son TTL
 * logique sans jamais bloquer une requête sur le parcours du bucket.
 */
async function readCachedJson(ctx, env, { cacheKey, kvKey, ttlMs, buildBody }) {
  const startedAt = Date.now();
  const cache = caches.default;

  const cached = await cache.match(cacheKey);
  if (cached) {
    const entry = decodeCacheEntry(await cached.text());
    if (entry) {
      const stale = entryAgeMs(entry) >= ttlMs;
      if (stale) scheduleRefresh(ctx, env, { cacheKey, kvKey, buildBody });
      return {
        body: entry.body,
        cacheStatus: stale ? 'STALE' : 'HIT',
        timing: stale ? 'edge;desc="cache stale";dur=0' : 'edge;desc="cache hit";dur=0',
      };
    }
  }

  const kvEntry = decodeCacheEntry(await readMetadataKv(env, kvKey));
  if (kvEntry) {
    const stale = entryAgeMs(kvEntry) >= ttlMs;
    storeJsonInCache(
      ctx,
      cache,
      cacheKey,
      encodeCacheEntry(kvEntry.body, kvEntry.storedAt),
      edgeEntryTtl(env),
    );
    if (stale) scheduleRefresh(ctx, env, { cacheKey, kvKey, buildBody });
    return {
      body: kvEntry.body,
      cacheStatus: stale ? 'KV-STALE' : 'KV-HIT',
      timing: 'edge;desc="cache miss", kv;desc="metadata hit"',
    };
  }

  const body = await refreshJson(ctx, env, { cacheKey, kvKey, buildBody });
  return {
    body,
    cacheStatus: 'MISS',
    timing: `edge;desc="cache miss", hf;dur=${Date.now() - startedAt}`,
  };
}

async function handleTree(request, env, ctx) {
  const requestUrl = new URL(request.url);
  const prefix = normalizePrefix(requestUrl.searchParams.get('prefix') ?? '');
  const bucketId = getBucketId(env);
  const ttlMs = positiveInteger(env.TREE_CACHE_TTL, DEFAULT_TREE_TTL) * 1000;
  const cacheKey = makeCacheKey('tree', bucketId, { prefix });
  const kvKey = makeKvKey('tree', bucketId, prefix);

  const { body, cacheStatus, timing } = await readCachedJson(ctx, env, {
    cacheKey,
    kvKey,
    ttlMs,
    buildBody: async () => {
      const { items, complete } = await fetchBucketTree(env, prefix, false);
      return JSON.stringify({
        bucketId,
        prefix,
        items,
        complete,
        fetchedAt: new Date().toISOString(),
      });
    },
  });

  return jsonResponse(body, {
    serialized: true,
    cacheControl: browserCacheControl(env),
    headers: {
      'X-Cache-Status': cacheStatus,
      'Server-Timing': timing,
    },
  });
}

/**
 * Charge le document d’index (Cache API → Workers KV → Hugging Face).
 *
 * Le parcours récursif du bucket n’a lieu qu’au tout premier appel : les
 * effectifs par dossier (`counts`) et le total (`totalFiles`) y sont calculés
 * une seule fois puis stockés dans le JSON mis en cache. Toutes les vues du
 * portail réutilisent ensuite ce même document.
 */
async function loadIndexDocument(env, ctx) {
  const bucketId = getBucketId(env);
  const ttlMs = positiveInteger(env.INDEX_CACHE_TTL, DEFAULT_INDEX_TTL) * 1000;
  const cacheKey = makeCacheKey('index', bucketId);
  const kvKey = makeKvKey('index', bucketId, 'recursive-counts');

  const { body, cacheStatus, timing } = await readCachedJson(ctx, env, {
    cacheKey,
    kvKey,
    ttlMs,
    buildBody: async () => {
      const { items, complete } = await fetchBucketTree(env, '', true);
      const compactItems = items.slice(0, MAX_INDEX_ITEMS).map(compactBucketItem);
      const { counts, totalFiles } = countFilesByDirectory(compactItems);
      return JSON.stringify({
        bucketId,
        items: compactItems,
        counts,
        totalFiles,
        complete: complete && items.length <= MAX_INDEX_ITEMS,
        fetchedAt: new Date().toISOString(),
      });
    },
  });

  return { body, bucketId, cacheStatus, timing };
}

async function handleIndex(request, env, ctx) {
  const { body, cacheStatus, timing } = await loadIndexDocument(env, ctx);

  return jsonResponse(body, {
    serialized: true,
    cacheControl: browserCacheControl(env),
    headers: {
      'X-Cache-Status': cacheStatus,
      'X-Data-Source': 'index-json',
      'Server-Timing': timing,
    },
  });
}

async function handleCounts(request, env, ctx) {
  const requestUrl = new URL(request.url);
  const prefix = normalizePrefix(requestUrl.searchParams.get('prefix') ?? '');
  const { body, bucketId, cacheStatus, timing } = await loadIndexDocument(env, ctx);
  const document = parseIndexDocument(body);
  const { counts, totalFiles } = selectCountsForPrefix(document, prefix);

  return jsonResponse(
    {
      bucketId,
      prefix,
      counts,
      totalFiles,
      complete: document.complete !== false,
      fetchedAt: document.fetchedAt ?? null,
      source: 'index-json',
    },
    {
      cacheControl: browserCacheControl(env),
      headers: {
        'X-Cache-Status': cacheStatus,
        'X-Data-Source': 'index-json',
        'Server-Timing': timing,
      },
    },
  );
}

function parseIndexDocument(body) {
  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(502, 'Index documentaire illisible.');
  }
}

/** Extrait du JSON d’index les effectifs correspondant à un préfixe. */
export function selectCountsForPrefix(document, prefix = '') {
  const base = String(prefix || '').replace(/^\/+|\/+$/g, '');
  const source =
    document && typeof document.counts === 'object' && document.counts ? document.counts : {};

  if (!base) {
    const declaredTotal = Number(document?.totalFiles);
    return {
      counts: { ...source },
      totalFiles: Number.isFinite(declaredTotal) ? declaredTotal : 0,
    };
  }

  const counts = {};
  for (const [path, value] of Object.entries(source)) {
    if (path === base || path.startsWith(`${base}/`)) counts[path] = value;
  }

  const scopedTotal = Number(source[base]);
  return { counts, totalFiles: Number.isFinite(scopedTotal) ? scopedTotal : 0 };
}

async function handleFile(request, env, ctx) {
  const url = new URL(request.url);
  // `path` reste la source de vérité ; à défaut, le suffixe `/api/file/<chemin>`
  // porte le chemin complet (URL « propre », sans query string, pour ShareCAD).
  const suffixedPath = url.pathname.startsWith('/api/file/')
    ? decodeFilePathSuffix(url.pathname.slice('/api/file/'.length))
    : '';
  const filePath = normalizeFilePath(url.searchParams.get('path') || suffixedPath);
  const shouldDownload = url.searchParams.get('download') === '1';
  const bucketId = getBucketId(env);
  const edgeTtl = positiveInteger(env.FILE_CACHE_TTL, DEFAULT_FILE_TTL);
  const maxCacheableBytes = positiveInteger(
    env.MAX_CACHEABLE_FILE_BYTES,
    DEFAULT_MAX_CACHEABLE_FILE_BYTES,
  );
  const cache = caches.default;
  const cacheKey = makeCacheKey('file', bucketId, { path: filePath });
  const range = request.headers.get('Range');

  if (request.method === 'GET') {
    const lookupRequest = range
      ? new Request(cacheKey, { headers: { Range: range } })
      : cacheKey;
    const cached = await cache.match(lookupRequest);

    if (cached) {
      return prepareFileResponse(cached, {
        cacheStatus: 'HIT',
        shouldDownload,
        filePath,
      });
    }
  }

  const upstreamUrl = buildHfFileUrl(bucketId, filePath);
  const upstreamHeaders = buildHfHeaders(env);
  if (range) upstreamHeaders.set('Range', range);
  const ifRange = request.headers.get('If-Range');
  if (ifRange) upstreamHeaders.set('If-Range', ifRange);

  let upstream;
  try {
    upstream = await fetch(upstreamUrl, {
      method: request.method,
      headers: upstreamHeaders,
      redirect: 'follow',
    });
  } catch {
    throw new HttpError(502, 'Connexion au stockage Hugging Face interrompue.');
  }

  if (!upstream.ok && upstream.status !== 206) {
    if (upstream.status === 404) {
      throw new HttpError(404, 'Document introuvable dans le bucket Hugging Face.');
    }
    throw new HttpError(
      upstream.status >= 500 ? 502 : upstream.status,
      'Hugging Face n’a pas pu fournir ce document.',
    );
  }

  const response = prepareFileResponse(upstream, {
    cacheStatus: range || upstream.status === 206 ? 'BYPASS-RANGE' : 'MISS',
    shouldDownload,
    filePath,
  });

  if (request.method === 'HEAD') return response;

  const contentLength = Number(response.headers.get('Content-Length'));
  const cacheable =
    upstream.status === 200 &&
    !range &&
    Number.isFinite(contentLength) &&
    contentLength >= 0 &&
    contentLength <= maxCacheableBytes;

  if (!cacheable) {
    response.headers.set(
      'X-Cache-Status',
      range ? 'BYPASS-RANGE' : 'BYPASS-SIZE',
    );
    return response;
  }

  const edgeResponse = response.clone();
  edgeResponse.headers.set('Cache-Control', `public, max-age=${edgeTtl}`);
  edgeResponse.headers.set('Content-Disposition', contentDisposition(filePath, false));
  edgeResponse.headers.delete('X-Cache-Status');

  ctx.waitUntil(
    cache.put(cacheKey, edgeResponse).catch((error) => {
      console.error('Unable to persist file in Cache API', error);
    }),
  );

  return response;
}

/** Vérifie que les identifiants APS sont présents (jamais côté navigateur). */
export function isApsConfigured(env) {
  return Boolean(String(env.APS_CLIENT_ID || '').trim() && String(env.APS_CLIENT_SECRET || '').trim());
}

/** Construit une clé courte et stable à partir de la source d’un document. */
export function makeApsSourceKey(filePath, size = '', mtime = '') {
  const source = `${String(filePath || '')}|${String(size || '')}|${String(mtime || '')}`;
  return `${hashIdentifier(source)}${hashIdentifier(`aps:${source}`)}`.slice(0, 32);
}

/** Nom d’objet OSS utilisé pour stocker un fichier 3D. */
export function buildApsObjectKey(filePath, sourceKey) {
  const filename = filePath.split('/').pop() || 'document';
  const safeName = filename.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'document';
  return `${sourceKey}-${safeName}`;
}

async function handleApsToken(_request, env) {
  if (!isApsConfigured(env)) {
    return jsonResponse(
      { error: 'Autodesk APS non configuré.', status: 'not-configured' },
      { status: 501, cacheControl: 'no-store' },
    );
  }

  // Jeton public à privilèges minimaux : la visionneuse n'a besoin que de
  // `viewables:read`. Le jeton complet (buckets, écriture) reste côté Worker.
  const { accessToken, expiresIn } = await getApsAccessToken(env, 'viewables:read');
  return jsonResponse(
    { access_token: accessToken, expires_in: expiresIn, token_type: 'Bearer' },
    { cacheControl: 'no-store', headers: { 'X-APS-Status': 'ready' } },
  );
}

async function handleApsStatus(request, env, ctx) {
  if (!isApsConfigured(env)) {
    return jsonResponse(
      { error: 'Autodesk APS non configuré.', status: 'not-configured' },
      { status: 501, cacheControl: 'no-store' },
    );
  }

  const url = new URL(request.url);
  const filePath = normalizeFilePath(url.searchParams.get('path'));
  const size = normalizeNumericSearchParam(url.searchParams.get('size'));
  const mtime = String(url.searchParams.get('mtime') || '');
  const record = await readApsRecord(env, ctx, filePath, size, mtime);

  if (!record || !record.urn) {
    return jsonResponse(
      { status: 'missing', message: 'Aucune traduction 3D enregistrée pour ce fichier.' },
      { cacheControl: 'no-store' },
    );
  }

  const { accessToken } = await getApsAccessToken(env);
  const updated = await refreshApsRecord(env, ctx, filePath, size, mtime, record, accessToken);
  return jsonResponse(updated, { cacheControl: 'no-store' });
}

async function handleApsView(request, env, ctx) {
  if (!isApsConfigured(env)) {
    return jsonResponse(
      { error: 'Autodesk APS non configuré.', status: 'not-configured' },
      { status: 501, cacheControl: 'no-store' },
    );
  }

  const url = new URL(request.url);
  const filePath = normalizeFilePath(url.searchParams.get('path'));
  const size = normalizeNumericSearchParam(url.searchParams.get('size'));
  const mtime = String(url.searchParams.get('mtime') || '');
  const force = url.searchParams.get('force') === '1';
  const existing = await readApsRecord(env, ctx, filePath, size, mtime);
  const { accessToken } = await getApsAccessToken(env);

  if (existing && !force) {
    if (existing.status === 'success' || existing.urn) {
      // Les paniers `transient` expirent après 24 h : un succès en cache
      // n'est réutilisé qu'après vérification du manifeste Autodesk.
      const refreshed = await refreshApsRecord(
        env,
        ctx,
        filePath,
        size,
        mtime,
        existing,
        accessToken,
      );
      // Manifeste disparu (objet expiré) : relancer une traduction complète.
      if (refreshed.status !== 'expired') {
        return jsonResponse(refreshed, { cacheControl: 'no-store' });
      }
    }
  }

  const record = await startApsTranslation(env, ctx, filePath, size, mtime, accessToken, force);
  return jsonResponse(
    { ...stripApsRecordForClient(record), cacheStatus: 'new' },
    { cacheControl: 'no-store' },
  );
}

async function getApsAccessToken(
  env,
  scope = 'bucket:create bucket:read data:read data:write viewables:read',
) {
  if (!isApsConfigured(env)) {
    throw new HttpError(501, 'Autodesk APS non configuré.');
  }

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: String(env.APS_CLIENT_ID || '').trim(),
    client_secret: String(env.APS_CLIENT_SECRET || '').trim(),
    scope,
  });

  let response;
  try {
    response = await fetch(`${APS_BASE_URL}/authentication/v2/token`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    });
  } catch {
    throw new HttpError(502, 'Connexion à Autodesk APS impossible.');
  }

  if (!response.ok) {
    throw await autodeskHttpError(response, 'Authentification Autodesk refusée.');
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new HttpError(502, 'Réponse illisible d’Autodesk APS.');
  }

  if (!payload.access_token) {
    throw new HttpError(502, 'Autodesk APS n’a pas renvoyé de jeton d’accès.');
  }

  return {
    accessToken: String(payload.access_token),
    expiresIn: Math.max(Number(payload.expires_in) || 3600, 60),
  };
}

async function ensureApsBucket(env, accessToken) {
  const bucketKey = getApsBucketKey(env);
  const headers = apsAuthHeaders(accessToken);

  let detail;
  try {
    detail = await fetch(
      `${APS_BASE_URL}/oss/v2/buckets/${encodeURIComponent(bucketKey)}/details`,
      { headers },
    );
  } catch {
    throw new HttpError(502, 'Connexion au stockage Autodesk impossible.');
  }
  if (detail.ok) return bucketKey;

  let created;
  try {
    created = await fetch(`${APS_BASE_URL}/oss/v2/buckets`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bucketKey, policyKey: 'transient' }),
    });
  } catch {
    throw new HttpError(502, 'Création du stockage Autodesk impossible.');
  }

  if (created.ok) return bucketKey;
  if (created.status === 409) {
    detail = await fetch(
      `${APS_BASE_URL}/oss/v2/buckets/${encodeURIComponent(bucketKey)}/details`,
      { headers },
    );
    if (detail.ok) return bucketKey;
    throw new HttpError(502, 'Le panier Autodesk existe déjà et n’appartient pas à cette application.');
  }

  throw await autodeskHttpError(created, 'Création du panier Autodesk refusée.');
}

function getApsBucketKey(env) {
  const configured = String(env.APS_BUCKET_KEY || '').trim().toLowerCase();
  if (configured) return configured;
  const clientId = String(env.APS_CLIENT_ID || '').trim();
  return `enise-docs-3d-${hashIdentifier(clientId).slice(0, 10)}`;
}

async function startApsTranslation(env, ctx, filePath, size, mtime, accessToken, force) {
  const sourceKey = makeApsSourceKey(filePath, size, mtime);
  const bucketKey = await ensureApsBucket(env, accessToken);
  const objectKey = buildApsObjectKey(filePath, sourceKey);
  const objectId = await uploadApsObject(env, accessToken, bucketKey, objectKey, filePath);
  const encodedUrn = base64ToUrlSafe(base64Encode(objectId));

  let jobResponse;
  try {
    jobResponse = await fetch(`${APS_BASE_URL}/modelderivative/v2/designdata/job`, {
      method: 'POST',
      headers: {
        ...apsAuthHeaders(accessToken),
        'Content-Type': 'application/json',
        ...(force ? { 'x-ads-force': 'true' } : {}),
      },
      body: JSON.stringify({
        input: { urn: encodedUrn, compressedUrn: false },
        output: { formats: [{ type: 'svf2', views: ['2d', '3d'] }] },
      }),
    });
  } catch {
    throw new HttpError(502, 'Démarrage de la conversion 3D Autodesk impossible.');
  }

  if (!jobResponse.ok) {
    throw await autodeskHttpError(jobResponse, 'Autodesk a refusé la conversion du fichier.');
  }

  let job;
  try {
    job = await jobResponse.json();
  } catch {
    throw new HttpError(502, 'Réponse de conversion Autodesk illisible.');
  }

  if (!job.urn) {
    throw new HttpError(502, 'Autodesk n’a pas renvoyé d’identifiant de conversion.');
  }

  const record = {
    path: filePath,
    objectKey,
    objectId,
    urn: String(job.urn),
    status: 'inprogress',
    progress: 0,
    message: 'Conversion 3D démarrée.',
    updatedAt: new Date().toISOString(),
  };
  await storeApsRecord(ctx, env, filePath, size, mtime, record);
  return record;
}

async function uploadApsObject(env, accessToken, bucketKey, objectKey, filePath) {
  const bucketId = getBucketId(env);
  const upstreamUrl = buildHfFileUrl(bucketId, filePath);

  let source;
  try {
    source = await fetch(upstreamUrl, buildHfFetchInit(env));
  } catch {
    throw new HttpError(502, 'Connexion au stockage Hugging Face interrompue.');
  }

  if (source.status === 404) {
    throw new HttpError(404, 'Document 3D introuvable dans le bucket Hugging Face.');
  }
  if (!source.ok) {
    throw new HttpError(source.status >= 500 ? 502 : source.status, 'Impossible de lire le fichier 3D pour Autodesk.');
  }

  const contentLength = Number(source.headers.get('Content-Length'));
  const maxBytes = positiveInteger(env.MAX_APS_UPLOAD_BYTES, DEFAULT_APS_UPLOAD_BYTES);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new HttpError(
      413,
      `Ce fichier est trop volumineux pour Autodesk (limite ${Math.round(maxBytes / 1024 / 1024)} Mo).`,
    );
  }

  const uploadPath = `${APS_BASE_URL}/oss/v2/buckets/${encodeURIComponent(bucketKey)}/objects/${encodeURIComponent(objectKey)}/signeds3upload`;
  let signed;
  try {
    signed = await fetch(uploadPath, { headers: apsAuthHeaders(accessToken) });
  } catch {
    throw new HttpError(502, 'Demande d’URL de téléversement Autodesk impossible.');
  }
  if (!signed.ok) throw await autodeskHttpError(signed, 'Autodesk a refusé le téléversement du fichier.');

  let signedPayload;
  try {
    signedPayload = await signed.json();
  } catch {
    throw new HttpError(502, 'Réponse de téléversement Autodesk illisible.');
  }

  const uploadUrls = Array.isArray(signedPayload.urls) ? signedPayload.urls : [];
  const uploadUrl = uploadUrls[0];
  if (!uploadUrl || !signedPayload.uploadKey) {
    throw new HttpError(502, 'Autodesk n’a pas fourni d’URL de téléversement.');
  }

  let uploaded;
  try {
    uploaded = await fetch(uploadUrl, {
      method: 'PUT',
      body: source.body,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
  } catch {
    throw new HttpError(502, 'Téléversement du fichier vers Autodesk impossible.');
  }
  if (!uploaded.ok) throw new HttpError(502, 'Le téléversement du fichier 3D a échoué.');

  let completed;
  try {
    completed = await fetch(
      `${APS_BASE_URL}/oss/v2/buckets/${encodeURIComponent(bucketKey)}/objects/${encodeURIComponent(objectKey)}/signeds3upload`,
      {
        method: 'POST',
        headers: { ...apsAuthHeaders(accessToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadKey: signedPayload.uploadKey }),
      },
    );
  } catch {
    throw new HttpError(502, 'Validation du téléversement Autodesk impossible.');
  }
  if (!completed.ok) throw await autodeskHttpError(completed, 'Autodesk a refusé de valider le fichier.');

  let completedPayload;
  try {
    completedPayload = await completed.json();
  } catch {
    throw new HttpError(502, 'Réponse de fin de téléversement Autodesk illisible.');
  }
  if (!completedPayload.objectId) {
    throw new HttpError(502, 'Autodesk n’a pas confirmé le fichier téléversé.');
  }
  return String(completedPayload.objectId);
}

async function refreshApsRecord(env, ctx, filePath, size, mtime, record, accessToken) {
  if (!record.urn) return stripApsRecordForClient(record);

  let response;
  try {
    response = await fetch(
      `${APS_BASE_URL}/modelderivative/v2/designdata/${encodeURIComponent(record.urn)}/manifest`,
      { headers: apsAuthHeaders(accessToken) },
    );
  } catch {
    throw new HttpError(502, 'Vérification de la conversion Autodesk impossible.');
  }
  if (response.status === 404) {
    // Manifeste absent : soit le job vient d'être posté (traduction pas
    // encore démarrée), soit l'objet a expiré du panier `transient` (24 h).
    if (record.status === 'success') {
      const expired = {
        ...record,
        status: 'expired',
        progress: 0,
        message: 'Conversion 3D expirée côté Autodesk, à relancer.',
        updatedAt: new Date().toISOString(),
      };
      await storeApsRecord(ctx, env, filePath, size, mtime, expired);
      return { ...stripApsRecordForClient(expired), cacheStatus: 'expired' };
    }
    const pending = {
      ...record,
      status: 'inprogress',
      progress: 0,
      message: 'Conversion 3D en attente de démarrage…',
      updatedAt: new Date().toISOString(),
    };
    await storeApsRecord(ctx, env, filePath, size, mtime, pending);
    return { ...stripApsRecordForClient(pending), cacheStatus: 'pending' };
  }
  if (!response.ok) throw await autodeskHttpError(response, 'Autodesk n’a pas pu fournir l’état de conversion.');

  let manifest;
  try {
    manifest = await response.json();
  } catch {
    throw new HttpError(502, 'État de conversion Autodesk illisible.');
  }

  const status = normalizeApsManifestStatus(manifest.status);
  const updated = {
    ...record,
    status,
    progress: clampProgress(manifest.progress, status === 'success' ? 100 : 0),
    message: describeApsManifest(manifest, filePath),
    updatedAt: new Date().toISOString(),
  };

  await storeApsRecord(ctx, env, filePath, size, mtime, updated);
  return { ...stripApsRecordForClient(updated), cacheStatus: 'checked' };
}

async function readApsRecord(env, ctx, filePath, size, mtime) {
  const sourceKey = makeApsSourceKey(filePath, size, mtime);
  const bucketId = getBucketId(env);
  const cache = caches.default;
  const cacheKey = makeCacheKey('aps', bucketId, { file: sourceKey });
  const cached = await cache.match(cacheKey);
  if (cached) {
    try {
      return JSON.parse(await cached.text());
    } catch {
      // Ignore une entrée corrompue et relire la source KV.
    }
  }

  const kvBody = await readMetadataKv(env, makeKvKey('aps', bucketId, sourceKey));
  if (kvBody) {
    try {
      const record = JSON.parse(kvBody);
      storeJsonInCache(
        ctx,
        cache,
        cacheKey,
        kvBody,
        positiveInteger(env.APS_CACHE_TTL, DEFAULT_APS_CACHE_TTL),
      );
      return record;
    } catch {
      // Ignore une entrée KV corrompue.
    }
  }

  return null;
}

async function storeApsRecord(ctx, env, filePath, size, mtime, record) {
  const sourceKey = makeApsSourceKey(filePath, size, mtime);
  const bucketId = getBucketId(env);
  const body = JSON.stringify(record);
  const ttl = positiveInteger(env.APS_CACHE_TTL, DEFAULT_APS_CACHE_TTL);
  storeJsonInCache(ctx, caches.default, makeCacheKey('aps', bucketId, { file: sourceKey }), body, ttl);
  storeMetadataKv(ctx, env, makeKvKey('aps', bucketId, sourceKey), body);
}

function apsAuthHeaders(accessToken) {
  return {
    Accept: 'application/json',
    Authorization: `Bearer ${accessToken}`,
  };
}

export function normalizeApsManifestStatus(status) {
  const value = String(status || '').toLowerCase();
  if (value === 'success' || value === 'complete') return 'success';
  if (value === 'failed' || value === 'timeout' || value === 'canceled' || value === 'cancelled') {
    return 'failed';
  }
  return 'inprogress';
}

function clampProgress(value, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.min(100, Math.round(number)));
}

export function describeApsManifest(manifest, filePath = '') {
  const messages = (manifest.derivatives || [])
    .flatMap((derivative) => derivative.messages || [])
    .filter((message) => message && (message.type === 'error' || message.type === 'warning'))
    .map((message) => String(message.message || ''))
    .filter(Boolean);

  const status = normalizeApsManifestStatus(manifest.status);
  if (status === 'success') return 'Modèle 3D prêt.';
  if (status === 'failed') return describeApsFailure(messages, filePath);
  return manifest && String(manifest.progress || '') ? `Conversion en cours (${clampProgress(manifest.progress)} %).` : 'Conversion en cours…';
}

/** Traduit les erreurs du convertisseur Autodesk en message actionnable. */
export function describeApsFailure(messages = [], filePath = '') {
  const raw = messages.filter(Boolean).join(' · ') || 'La conversion 3D a échoué.';
  const unsupported = /version of the file.{0,30}not supported|not supported|unsupported/i.test(raw);
  if (!unsupported) return raw;

  const extension = String(filePath || '').split('.').pop()?.toUpperCase() || '3D';
  return (
    `La version du fichier ${extension} n’est pas prise en charge par le convertisseur Autodesk. ` +
    `Exportez le modèle en STEP/IGES/OBJ/STL puis réessayez, ou téléchargez le fichier pour l’ouvrir dans son application d’origine. ` +
    `(Autodesk : ${raw})`
  );
}

function stripApsRecordForClient(record) {
  return {
    status: record.status,
    urn: record.urn || null,
    progress: record.progress,
    message: record.message,
    updatedAt: record.updatedAt,
  };
}

function base64Encode(value) {
  return btoa(String(value));
}

function base64ToUrlSafe(value) {
  return String(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function normalizeNumericSearchParam(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : '';
}

async function autodeskHttpError(response, fallback) {
  let detail = fallback;
  try {
    const body = await response.json();
    detail = body.diagnostic || body.developerMessage || body.message || JSON.stringify(body);
  } catch {
    // Le corps n'est pas un JSON lisible, conserver le message générique.
  }
  return new HttpError(response.status >= 500 ? 502 : response.status, `Autodesk APS : ${detail}`);
}

/** Extensions acceptées par un éventuel service Office distinct. */
export function isOfficeConvertibleExtension(extension = '') {
  return OFFICE_CONVERTIBLE_EXTENSIONS.has(String(extension).toLowerCase());
}

/** URL publique du Space de conversion (sans slash final, ou vide). */
export function getOfficeConvertUrl(env) {
  return String(env.OFFICE_CONVERT_URL || '').trim().replace(/\/+$/, '');
}

/** Clé courte et stable identifiant la source d’un document à convertir. */
export function makeOfficeSourceKey(filePath, size = '', mtime = '') {
  const source = `${String(filePath || '')}|${String(size || '')}|${String(mtime || '')}`;
  return `${hashIdentifier(source)}${hashIdentifier(`office-pdf:${source}`)}`.slice(0, 32);
}

function handleOfficeStatus(env) {
  if (!getOfficeConvertUrl(env)) {
    return jsonResponse(
      { status: 'not-configured', error: 'La conversion PDF n’est pas configurée.' },
      { cacheControl: 'public, max-age=300' },
    );
  }
  return jsonResponse({ status: 'ready' }, { cacheControl: 'public, max-age=300' });
}

/**
 * Compatibilité PDF via un éventuel service Office distinct.
 *
 * Ce chemin est désactivé par défaut : le corpus connu doit normalement être
 * préparé par Docling. S'il est configuré, le Worker met encore la réponse du
 * service externe en cache.
 */
async function handleOfficePdf(request, env, ctx) {
  const url = new URL(request.url);
  const filePath = normalizeFilePath(url.searchParams.get('path'));
  const extension = getExtension(filePath);
  if (!isOfficeConvertibleExtension(extension)) {
    throw new HttpError(400, 'Ce format ne peut pas être converti en PDF.');
  }

  const convertBase = getOfficeConvertUrl(env);
  if (!convertBase) {
    return jsonResponse(
      { error: 'La conversion PDF n’est pas configurée sur ce site.', status: 'not-configured' },
      { status: 501, cacheControl: 'no-store' },
    );
  }

  const size = normalizeNumericSearchParam(url.searchParams.get('size'));
  const mtime = String(url.searchParams.get('mtime') || '');
  const sourceKey = makeOfficeSourceKey(filePath, size, mtime);
  const bucketId = getBucketId(env);
  const cache = caches.default;
  const cacheKey = makeCacheKey('office-pdf', bucketId, { file: sourceKey });

  const cached = await cache.match(cacheKey);
  if (cached) {
    const hit = new Response(cached.body, cached);
    hit.headers.set('X-Cache-Status', 'HIT');
    applySecurityHeaders(hit.headers);
    return hit;
  }

  const maxBytes = positiveInteger(env.MAX_OFFICE_CONVERT_BYTES, DEFAULT_MAX_OFFICE_CONVERT_BYTES);
  const edgeTtl = positiveInteger(env.OFFICE_PDF_CACHE_TTL, DEFAULT_OFFICE_PDF_CACHE_TTL);

  const sourceBytes = await downloadConvertibleSource(env, bucketId, filePath, maxBytes);

  const filename = filePath.split('/').pop() || `document.${extension}`;
  const form = new FormData();
  form.append('file', new Blob([sourceBytes], { type: 'application/octet-stream' }), filename);

  let converted;
  try {
    converted = await fetch(`${convertBase}/api/convert-office`, { method: 'POST', body: form });
  } catch {
    throw new HttpError(502, 'Connexion au service de conversion impossible.');
  }
  if (!converted.ok) throw await officeConvertHttpError(converted);

  const pdfBytes = await converted.arrayBuffer();
  const magic = String.fromCharCode(...new Uint8Array(pdfBytes.slice(0, 5)));
  if (magic !== '%PDF-') {
    throw new HttpError(502, 'Le service de conversion n’a pas renvoyé un PDF valide.');
  }

  const pdfName = filename.includes('.') ? `${filename.slice(0, filename.lastIndexOf('.'))}.pdf` : `${filename}.pdf`;
  const response = new Response(pdfBytes, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': contentDisposition(pdfName, false),
      'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
      'X-Cache-Status': 'MISS',
      ...API_SECURITY_HEADERS,
    },
  });

  if (pdfBytes.byteLength <= maxBytes) {
    const edgeResponse = response.clone();
    edgeResponse.headers.set('Cache-Control', `public, max-age=${edgeTtl}`);
    edgeResponse.headers.delete('X-Cache-Status');
    ctx.waitUntil(
      cache.put(cacheKey, edgeResponse).catch((error) => {
        console.error('Unable to persist converted PDF in Cache API', error);
      }),
    );
  }

  return response;
}

async function downloadConvertibleSource(env, bucketId, filePath, maxBytes) {
  let source;
  try {
    source = await fetch(buildHfFileUrl(bucketId, filePath), buildHfFetchInit(env));
  } catch {
    throw new HttpError(502, 'Connexion au stockage Hugging Face interrompue.');
  }

  if (source.status === 404) {
    throw new HttpError(404, 'Document introuvable dans le bucket Hugging Face.');
  }
  if (!source.ok) {
    throw new HttpError(
      source.status >= 500 ? 502 : source.status,
      'Impossible de lire le document à convertir.',
    );
  }

  const declaredLength = Number(source.headers.get('Content-Length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new HttpError(
      413,
      `Ce fichier est trop volumineux pour la conversion (limite ${Math.round(maxBytes / 1024 / 1024)} Mo).`,
    );
  }

  const bytes = await source.arrayBuffer();
  if (bytes.byteLength === 0) {
    throw new HttpError(422, 'Le document à convertir est vide.');
  }
  if (bytes.byteLength > maxBytes) {
    throw new HttpError(
      413,
      `Ce fichier est trop volumineux pour la conversion (limite ${Math.round(maxBytes / 1024 / 1024)} Mo).`,
    );
  }
  return bytes;
}

/**
 * Récupère les pièces/références SolidWorks voisines d’un assemblage.
 *
 * HOOPS résout les références sur disque : le Worker reconstruit donc un
 * petit workspace relatif à l’assemblage au lieu de transmettre uniquement
 * le .sldasm. On reste volontairement dans le dossier source (et ses
 * sous-dossiers) afin de ne jamais deviner des chemins absolus.
 */
async function collectSolidworksDependencies(env, bucketId, filePath, maxBytes, initialBytes = 0) {
  if (getExtension(filePath) !== 'sldasm') return [];

  const segments = filePath.split('/');
  segments.pop();
  const prefix = segments.join('/');
  const maxFiles = positiveInteger(
    env.MAX_SOLIDWORKS_DEPENDENCY_FILES,
    DEFAULT_MAX_SOLIDWORKS_DEPENDENCY_FILES,
  );
  const maxBundleBytes = positiveInteger(
    env.MAX_SOLIDWORKS_BUNDLE_BYTES,
    DEFAULT_MAX_SOLIDWORKS_BUNDLE_BYTES,
  );
  if (Number(initialBytes) > maxBundleBytes) {
    throw new HttpError(
      413,
      `Le fichier de l’assemblage dépasse la limite de ${Math.round(maxBundleBytes / 1024 / 1024)} Mo.`,
    );
  }
  const { items, complete } = await fetchBucketTree(env, prefix, true);
  if (!complete) {
    throw new HttpError(
      413,
      'Le dossier de l’assemblage contient trop de fichiers pour transférer ses dépendances.',
    );
  }

  const candidates = items
    .filter((item) => item && item.type !== 'directory' && item.path)
    .map((item) => String(item.path).replace(/^\/+/, ''))
    .filter((candidate) => (
      candidate !== filePath
      && (!prefix || candidate.startsWith(`${prefix}/`))
      && isSolidworksExtension(getExtension(candidate))
    ))
    .sort((left, right) => left.localeCompare(right, 'fr'));

  if (candidates.length > maxFiles) {
    throw new HttpError(
      413,
      `L’assemblage référence trop de fichiers SolidWorks (limite ${maxFiles}).`,
    );
  }

  const dependencies = [];
  let totalBytes = Number(initialBytes) || 0;
  for (const candidate of candidates) {
    const bytes = await downloadConvertibleSource(env, bucketId, candidate, maxBytes);
    totalBytes += bytes.byteLength;
    if (totalBytes > maxBundleBytes) {
      throw new HttpError(
        413,
        `Les dépendances de l’assemblage dépassent la limite de ${Math.round(maxBundleBytes / 1024 / 1024)} Mo.`,
      );
    }
    const relativePath = prefix
      ? candidate.slice(`${prefix}/`.length)
      : candidate;
    dependencies.push({
      path: relativePath,
      sourcePath: candidate,
      bytes,
      sha256: await sha256Hex(bytes),
    });
  }
  return dependencies;
}

function solidworksDependencyManifest(dependencies) {
  return dependencies.map(({ path, sha256 }) => ({ path, sha256 }));
}

function hasSameSolidworksDependencies(manifest, dependencies) {
  const recorded = Array.isArray(manifest?.dependencies) ? manifest.dependencies : null;
  if (!recorded) return false;
  return JSON.stringify(recorded.map(({ path, sha256 }) => ({ path, sha256 })))
    === JSON.stringify(solidworksDependencyManifest(dependencies));
}

async function officeConvertHttpError(response) {
  let detail = 'La conversion en PDF a échoué.';
  try {
    const body = await response.json();
    detail = body.detail || body.error || body.message || detail;
  } catch {
    // Le service n’a pas renvoyé un JSON lisible, garder le message générique.
  }
  const message = String(detail).slice(0, 300);
  if (response.status === 413) return new HttpError(413, message);
  if (response.status === 400 || response.status === 422) {
    return new HttpError(422, `Document non convertible : ${message}`);
  }
  return new HttpError(response.status >= 500 ? 502 : response.status, `Conversion PDF : ${message}`);
}

const AUTH_WALL_HOSTS = new Set([
  'login.microsoftonline.com',
  'login.live.com',
  'account.live.com',
  'account.microsoft.com',
]);

/**
 * Indique si une URL finale est une page de connexion Microsoft.
 * Les liens OneNote/OneDrive privés y redirigent : leur contenu n’est
 * visible que par le propriétaire connecté, jamais publiquement.
 */
export function isAuthWallUrl(url = '') {
  try {
    return AUTH_WALL_HOSTS.has(new URL(String(url || '')).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Indique si un nom d’hôte est interdit pour l’aperçu de lien.
 *
 * Refuse le localhost, les IP privées/bouclage/lien-local littérales, les
 * IPv6 littérales et les noms sans domaine : l’URL prévisualisée provient
 * d’un fichier du bucket, ce garde-fou anti-SSRF reste volontairement
 * simple (aucune résolution DNS dans un Worker).
 */
export function isBlockedLinkHost(hostname = '') {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host === '::1' || host === '[::1]') return true;
  if (['local', 'localhost', 'internal', 'invalid', 'test', 'example'].includes(host)) return true;
  if (['.local', '.localhost', '.internal', '.invalid', '.test', '.example'].some((suffix) => host.endsWith(suffix))) {
    return true;
  }

  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const parts = ipv4.slice(1).map(Number);
    if (parts.some((part) => part > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a >= 224) return true;
    return false;
  }

  if (host.includes(':')) return true;
  if (!host.includes('.')) return true;
  return false;
}

function decodeHtmlEntities(text = '') {
  return String(text || '')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&#x27;|&apos;/gi, "'")
    .replace(/&#(\d{1,6});/g, (_match, code) => {
      const point = Number(code);
      return Number.isFinite(point) && point > 0 && point <= 0x10FFFF
        ? String.fromCodePoint(point)
        : _match;
    })
    .replace(/&#x([0-9a-f]{1,6});/gi, (_match, code) => {
      const point = Number.parseInt(code, 16);
      return Number.isFinite(point) && point > 0 && point <= 0x10FFFF
        ? String.fromCodePoint(point)
        : _match;
    })
    .replace(/&amp;/gi, '&');
}

function htmlTagAttribute(tag = '', name = '') {
  const match = String(tag || '').match(
    new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'),
  );
  if (!match) return '';
  return (match[2] ?? match[3] ?? match[4] ?? '').trim();
}

function resolveLinkUrl(value = '', base = '') {
  try {
    const resolved = new URL(String(value || '').trim(), base);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return '';
    return resolved.href;
  } catch {
    return '';
  }
}

/**
 * Extrait titre, description et image d’une page HTML (Open Graph puis
 * balises classiques). Fonction pure et synchrone : testée unitairement.
 */
export function extractLinkMeta(html = '', baseUrl = '') {
  const source = String(html || '');
  const clean = (value, max) => decodeHtmlEntities(value).replace(/\s+/g, ' ').trim().slice(0, max);

  let title = '';
  let description = '';
  let image = '';
  let siteName = '';
  let icon = '';

  const titleMatch = source.match(/<title[^>]*>([^<]{1,500})<\/title\s*>/i);
  if (titleMatch) title = clean(titleMatch[1], 200);

  // Les balises Open Graph priment sur `<title>` / `description` classiques.
  for (const tag of source.match(/<meta\s+[^>]*>/gi) || []) {
    const key = (htmlTagAttribute(tag, 'property') || htmlTagAttribute(tag, 'name')).toLowerCase();
    const content = htmlTagAttribute(tag, 'content');
    if (!key || !content) continue;
    if (key === 'og:title') title = clean(content, 200);
    else if (key === 'og:description') description = clean(content, 500);
    else if (key === 'description' && !description) description = clean(content, 500);
    else if (key === 'og:image' && !image) image = content;
    else if (key === 'og:site_name' && !siteName) siteName = clean(content, 120);
  }

  for (const tag of source.match(/<link\s+[^>]*>/gi) || []) {
    const rel = htmlTagAttribute(tag, 'rel').toLowerCase();
    if (!rel.split(/\s+/).some((token) => token === 'icon' || token === 'apple-touch-icon')) continue;
    const href = htmlTagAttribute(tag, 'href');
    if (href) {
      icon = href;
      if (rel.split(/\s+/).includes('icon')) break;
    }
  }

  return {
    title,
    description,
    image: image ? resolveLinkUrl(image, baseUrl) : '',
    siteName,
    icon: icon ? resolveLinkUrl(icon, baseUrl) : '',
  };
}

export async function readCappedText(body, maxBytes) {
  if (!body || typeof body.getReader !== 'function') return '';
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Le flux est déjà fermé ou consommé : rien à annuler.
    }
    reader.releaseLock();
  }

  const merged = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= maxBytes) break;
    const slice = chunk.slice(0, maxBytes - offset);
    merged.set(slice, offset);
    offset += slice.length;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}

/**
 * Aperçu enrichi d’un lien (fichiers `.url`) : suit les redirections, lit le
 * début du HTML et renvoie titre/description/image Open Graph en JSON.
 * Les échecs renvoient `{ ok: false }` (jamais d’erreur HTTP) pour que la
 * carte de lien dégrade gracieusement côté frontend.
 */
async function handleLinkPreview(request, env, ctx) {
  const target = new URL(request.url).searchParams.get('url') || '';
  if (!target || target.length > 2000) {
    throw new HttpError(400, 'Paramètre url manquant ou trop long.');
  }

  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    throw new HttpError(400, 'URL de destination invalide.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'Seules les URL http(s) sont acceptées.');
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'URL de destination invalide.');
  }
  if (isBlockedLinkHost(parsed.hostname)) {
    throw new HttpError(400, 'Cette adresse ne peut pas être prévisualisée.');
  }

  const cache = caches.default;
  const cacheKey = makeCacheKey('link', 'global', { url: hashIdentifier(target) });
  const cached = await cache.match(cacheKey);
  if (cached) {
    return responseFromCache(cached, 'HIT', 'public, max-age=3600, stale-while-revalidate=86400');
  }

  let upstream;
  try {
    upstream = await fetch(target, {
      redirect: 'follow',
      signal: AbortSignal.timeout(LINK_PREVIEW_TIMEOUT_MS),
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': 'enise-docs-link-preview/1.0',
      },
    });
  } catch {
    return jsonResponse(
      { ok: false, reason: 'unreachable', url: target, error: 'La page liée est injoignable.' },
      { cacheControl: 'public, max-age=300' },
    );
  }

  if (!upstream.ok) {
    return jsonResponse(
      { ok: false, reason: 'http-error', url: target, error: `La page liée répond ${upstream.status}.` },
      { cacheControl: 'public, max-age=300' },
    );
  }

  const finalUrl = upstream.url || target;
  if (isAuthWallUrl(finalUrl)) {
    return jsonResponse(
      {
        ok: false,
        reason: 'auth-required',
        url: target,
        error: 'Ce contenu exige une connexion Microsoft.',
      },
      { cacheControl: 'public, max-age=300' },
    );
  }

  const contentType = (upstream.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  const isHtml = contentType === 'text/html' || contentType === 'application/xhtml+xml';
  const meta = isHtml ? extractLinkMeta(await readCappedText(upstream.body, MAX_LINK_PREVIEW_BYTES), finalUrl) : {
    title: '',
    description: '',
    image: '',
    siteName: '',
    icon: '',
  };

  const body = JSON.stringify({ ok: true, url: finalUrl, contentType, ...meta });
  storeJsonInCache(
    ctx,
    cache,
    cacheKey,
    body,
    positiveInteger(env.LINK_PREVIEW_CACHE_TTL, DEFAULT_LINK_PREVIEW_CACHE_TTL),
  );
  return jsonResponse(body, {
    serialized: true,
    cacheControl: 'public, max-age=3600, stale-while-revalidate=86400',
    headers: { 'X-Cache-Status': 'MISS' },
  });
}

/** Extensions SolidWorks convertibles côté serveur par HOOPS Converter. */
export function isSolidworksExtension(extension = '') {
  return SOLIDWORKS_EXTENSIONS.has(String(extension).toLowerCase());
}

/** URL publique du service privé SolidWorks → STEP (vide = désactivé). */
export function getSolidworksConvertUrl(env) {
  return String(env?.SOLIDWORKS_CONVERT_URL || '').trim().replace(/\/+$/, '');
}

/**
 * Chemin stable du STEP dérivé. Le fichier source est conservé et le résultat
 * est regroupé sous `derived/step/` pour éviter les collisions et faciliter
 * le nettoyage du bucket.
 */
export function buildSolidworksStepPath(filePath) {
  const normalized = normalizeFilePath(filePath);
  const parts = normalized.split('/');
  const filename = parts.pop() || 'model.sldprt';
  const stem = filename.replace(/\.[^.]+$/u, '') || 'model';
  const directory = parts.length ? `${parts.join('/')}/` : '';
  return `${DEFAULT_SOLIDWORKS_OUTPUT_PREFIX}/${directory}${stem}.step`;
}

export function buildSolidworksManifestPath(filePath) {
  return `${buildSolidworksStepPath(filePath)}.json`;
}

/** Chemin STEP conservé à côté du source par le script local. */
export function buildSolidworksOriginalStepPath(filePath) {
  const normalized = normalizeFilePath(filePath);
  const parts = normalized.split('/');
  const filename = parts.pop() || 'model.sldprt';
  const stem = filename.replace(/\.[^.]+$/u, '') || 'model';
  const directory = parts.length ? `${parts.join('/')}/` : '';
  return `${directory}${stem}.step`;
}

export function buildSolidworksOriginalManifestPath(filePath) {
  return `${buildSolidworksOriginalStepPath(filePath)}.json`;
}

/** Clé stable d’un source SolidWorks pour les appels de diagnostic/cache. */
export function makeSolidworksSourceKey(filePath, size = '', mtime = '') {
  const source = `${String(filePath || '')}|${String(size || '')}|${String(mtime || '')}`;
  return `${hashIdentifier(source)}${hashIdentifier(`solidworks-step:${source}`)}`.slice(0, 32);
}

/** Empreinte SHA-256 hexadécimale utilisable dans le manifest du bucket. */
export async function sha256Hex(value) {
  const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function readSolidworksManifest(env, manifestPath) {
  let response;
  try {
    response = await fetch(buildHfFileUrl(getBucketId(env), manifestPath), buildHfFetchInit(env));
  } catch {
    return null;
  }
  if (!response.ok) return null;
  try {
    const payload = await response.json();
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

function solidworksDownloadPath(stepPath) {
  const params = new URLSearchParams({ path: stepPath, download: '1' });
  return `/api/file?${params}`;
}

function solidworksAuthHeaders(env) {
  const token = String(env.SOLIDWORKS_CONVERTER_TOKEN || '').trim();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Statut de disponibilité du convertisseur HOOPS sans divulguer ses secrets. */
function handleSolidworksStatus(env) {
  if (!getSolidworksConvertUrl(env)) {
    return jsonResponse(
      { status: 'not-configured', error: 'La conversion SolidWorks → STEP n’est pas configurée.' },
      { cacheControl: 'public, max-age=300' },
    );
  }
  return jsonResponse({ status: 'ready' }, { cacheControl: 'public, max-age=300' });
}

/**
 * Télécharge un SolidWorks, demande sa conversion au service HOOPS et
 * retourne le chemin du STEP réellement écrit dans le bucket.
 *
 * Le résultat est idempotent grâce au manifest SHA-256. `force=1` permet de
 * régénérer explicitement un résultat existant après changement d’options.
 */
async function handleSolidworksStep(request, env) {
  const url = new URL(request.url);
  const filePath = normalizeFilePath(url.searchParams.get('path'));
  const extension = getExtension(filePath);
  if (!isSolidworksExtension(extension)) {
    throw new HttpError(400, 'Seuls les fichiers .sldprt et .sldasm peuvent être exportés en STEP.');
  }

  const convertBase = getSolidworksConvertUrl(env);
  const maxBytes = positiveInteger(env.MAX_SOLIDWORKS_BYTES, DEFAULT_MAX_SOLIDWORKS_BYTES);
  const outputPath = buildSolidworksStepPath(filePath);
  const manifestPath = buildSolidworksManifestPath(filePath);
  const originalOutputPath = buildSolidworksOriginalStepPath(filePath);
  const originalManifestPath = buildSolidworksOriginalManifestPath(filePath);
  const force = url.searchParams.get('force') === '1';
  const bucketId = getBucketId(env);
  const sourceBytes = await downloadConvertibleSource(env, bucketId, filePath, maxBytes);
  const sourceSha256 = await sha256Hex(sourceBytes);
  const dependencies = await collectSolidworksDependencies(
    env,
    bucketId,
    filePath,
    maxBytes,
    sourceBytes.byteLength,
  );
  const dependencyManifest = solidworksDependencyManifest(dependencies);

  if (!force) {
    const cacheCandidates = [
      { stepPath: outputPath, manifestPath },
      { stepPath: originalOutputPath, manifestPath: originalManifestPath },
    ];
    for (const candidate of cacheCandidates) {
      const manifest = await readSolidworksManifest(env, candidate.manifestPath);
      if (
        manifest?.sourceSha256 === sourceSha256
        && hasSameSolidworksDependencies(manifest, dependencies)
      ) {
        return jsonResponse(
          {
            status: 'success',
            cached: true,
            sourcePath: filePath,
            sourceSha256,
            dependencies: dependencyManifest,
            stepPath: candidate.stepPath,
            manifestPath: candidate.manifestPath,
            downloadUrl: solidworksDownloadPath(candidate.stepPath),
            size: Number(manifest.size) || null,
          },
          { cacheControl: 'no-store' },
        );
      }
    }
  }

  if (!convertBase) {
    return jsonResponse(
      { status: 'not-configured', error: 'La conversion SolidWorks → STEP n’est pas configurée sur ce site.' },
      { status: 501, cacheControl: 'no-store' },
    );
  }

  const filename = filePath.split('/').pop() || `model.${extension}`;
  const form = new FormData();
  form.append('file', new Blob([sourceBytes], { type: 'application/octet-stream' }), filename);
  form.append('source_path', filePath);
  form.append('source_sha256', sourceSha256);
  form.append('dependency_manifest', JSON.stringify(dependencyManifest));
  form.append('output_path', outputPath);
  dependencies.forEach((dependency) => {
    form.append(
      'dependencies',
      new Blob([dependency.bytes], { type: 'application/octet-stream' }),
      dependency.path,
    );
  });

  let converted;
  try {
    converted = await fetch(`${convertBase}/api/convert-solidworks-step`, {
      method: 'POST',
      headers: { Accept: 'application/json', ...solidworksAuthHeaders(env) },
      body: form,
    });
  } catch {
    throw new HttpError(502, 'Connexion au service HOOPS SolidWorks impossible.');
  }

  if (!converted.ok) throw await solidworksConvertHttpError(converted);

  let payload;
  try {
    payload = await converted.json();
  } catch {
    throw new HttpError(502, 'Réponse du convertisseur HOOPS illisible.');
  }

  if (payload.status !== 'success' || !payload.stepPath) {
    throw new HttpError(502, 'Le convertisseur HOOPS n’a pas confirmé l’enregistrement du STEP.');
  }

  return jsonResponse(
    {
      ...payload,
      sourcePath: filePath,
      sourceSha256,
      dependencies: dependencyManifest,
      stepPath: payload.stepPath,
      manifestPath: payload.manifestPath || manifestPath,
      downloadUrl: solidworksDownloadPath(payload.stepPath),
      cached: false,
    },
    { cacheControl: 'no-store' },
  );
}

async function solidworksConvertHttpError(response) {
  let detail = 'La conversion SolidWorks → STEP a échoué.';
  try {
    const body = await response.json();
    detail = body.detail || body.error || body.message || detail;
  } catch {
    // Garder le message générique si le service n’a pas répondu en JSON.
  }
  const message = String(detail).slice(0, 500);
  if (response.status === 413) return new HttpError(413, message);
  if (response.status === 501) return new HttpError(501, message);
  if (response.status === 400 || response.status === 422) {
    return new HttpError(422, `Fichier SolidWorks non convertible : ${message}`);
  }
  if (response.status === 504) return new HttpError(504, message);
  return new HttpError(response.status >= 500 ? 502 : response.status, `Conversion SolidWorks : ${message}`);
}

/** Extensions acceptées par un éventuel service GLB distinct. */
export function isModelGlbExtension(extension = '') {
  return MODEL3D_GLB_EXTENSIONS.has(String(extension).toLowerCase());
}

/** Qualités de tessellation acceptées (`?quality=`). */
export function isModel3dQuality(value = '') {
  return MODEL3D_QUALITIES.has(String(value || '').toLowerCase());
}

/**
 * URL d'un éventuel service de conversion 3D distinct (sans slash final).
 * Aucun service n'est activé par défaut : ktongue/Rupture est réservé à
 * Docling. Une valeur vide désactive la conversion à la demande.
 */
export function getModel3dConvertUrl(env) {
  if (env && Object.hasOwn(env, 'MODEL3D_CONVERT_URL')) {
    return String(env.MODEL3D_CONVERT_URL || '').trim().replace(/\/+$/, '');
  }
  return DEFAULT_MODEL3D_CONVERT_URL;
}

/** Clé courte et stable identifiant la source d’un modèle à convertir. */
export function makeModel3dSourceKey(filePath, size = '', mtime = '', quality = 'standard') {
  const source = `${String(filePath || '')}|${String(size || '')}|${String(mtime || '')}|${String(quality || '')}`;
  return `${hashIdentifier(source)}${hashIdentifier(`model3d:${source}`)}`.slice(0, 32);
}

/** Vérifie la signature binaire `glTF` d’un GLB (octets 0-3). */
export function hasGlbMagic(buffer) {
  if (!buffer || buffer.byteLength < 4) return false;
  const magic = String.fromCharCode(...new Uint8Array(buffer.slice(0, 4)));
  return magic === 'glTF';
}

function handleModel3dStatus(env) {
  if (!getModel3dConvertUrl(env)) {
    return jsonResponse(
      { status: 'not-configured', error: 'La conversion 3D n’est pas configurée.' },
      { cacheControl: 'public, max-age=300' },
    );
  }
  return jsonResponse({ status: 'ready' }, { cacheControl: 'public, max-age=300' });
}

/**
 * Compatibilité GLB via un éventuel service 3D distinct.
 *
 * Aucun service n'est activé par défaut. Lorsqu'une URL est explicitement
 * configurée, les métadonnées viewer transitent encore dans l'en-tête
 * `X-Model3D-Meta` (base64url JSON).
 */
async function handleModel3dGlb(request, env, ctx) {
  const url = new URL(request.url);
  const filePath = normalizeFilePath(url.searchParams.get('path'));
  const extension = getExtension(filePath);
  if (!isModelGlbExtension(extension)) {
    throw new HttpError(400, 'Ce format ne peut pas être converti en GLB.');
  }

  const quality = String(url.searchParams.get('quality') || 'standard').toLowerCase();
  if (!isModel3dQuality(quality)) {
    throw new HttpError(400, 'Qualité inconnue (draft, standard ou fine attendue).');
  }

  const convertBase = getModel3dConvertUrl(env);
  if (!convertBase) {
    return jsonResponse(
      { error: 'La conversion 3D n’est pas configurée sur ce site.', status: 'not-configured' },
      { status: 501, cacheControl: 'no-store' },
    );
  }

  const size = normalizeNumericSearchParam(url.searchParams.get('size'));
  const mtime = String(url.searchParams.get('mtime') || '');
  const sourceKey = makeModel3dSourceKey(filePath, size, mtime, quality);
  const bucketId = getBucketId(env);
  const cache = caches.default;
  const cacheKey = makeCacheKey('model3d', bucketId, { file: sourceKey });

  const cached = await cache.match(cacheKey);
  if (cached) {
    const hit = new Response(cached.body, cached);
    hit.headers.set('X-Cache-Status', 'HIT');
    applySecurityHeaders(hit.headers);
    return hit;
  }

  const maxBytes = positiveInteger(env.MAX_MODEL3D_BYTES, DEFAULT_MAX_MODEL3D_BYTES);
  const edgeTtl = positiveInteger(env.MODEL3D_CACHE_TTL, DEFAULT_MODEL3D_CACHE_TTL);

  const sourceBytes = await downloadConvertibleSource(env, bucketId, filePath, maxBytes);

  const filename = filePath.split('/').pop() || `model.${extension}`;
  const form = new FormData();
  form.append('file', new Blob([sourceBytes], { type: 'application/octet-stream' }), filename);
  form.append('quality', quality);

  let converted;
  try {
    converted = await fetch(`${convertBase}/api/convert-3d`, { method: 'POST', body: form });
  } catch {
    throw new HttpError(502, 'Connexion au service de conversion 3D impossible.');
  }
  if (!converted.ok) throw await model3dConvertHttpError(converted);

  const glbBytes = await converted.arrayBuffer();
  if (!hasGlbMagic(glbBytes)) {
    throw new HttpError(502, 'Le service de conversion n’a pas renvoyé un GLB valide.');
  }

  const baseName = filename.includes('.') ? filename.slice(0, filename.lastIndexOf('.')) : filename;
  const headers = {
    'Content-Type': 'model/gltf-binary',
    'Content-Disposition': contentDisposition(`${baseName}.glb`, false),
    'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
    'X-Cache-Status': 'MISS',
    ...API_SECURITY_HEADERS,
  };
  const meta = converted.headers.get('X-Model3D-Meta');
  if (meta) headers['X-Model3D-Meta'] = meta;
  const response = new Response(glbBytes, { headers });

  if (glbBytes.byteLength <= maxBytes) {
    const edgeResponse = response.clone();
    edgeResponse.headers.set('Cache-Control', `public, max-age=${edgeTtl}`);
    edgeResponse.headers.delete('X-Cache-Status');
    ctx.waitUntil(
      cache.put(cacheKey, edgeResponse).catch((error) => {
        console.error('Unable to persist converted GLB in Cache API', error);
      }),
    );
  }

  return response;
}

async function model3dConvertHttpError(response) {
  let detail = 'La conversion en GLB a échoué.';
  try {
    const body = await response.json();
    detail = body.detail || body.error || body.message || detail;
  } catch {
    // Le service n’a pas renvoyé un JSON lisible, garder le message générique.
  }
  const message = String(detail).slice(0, 300);
  if (response.status === 413) return new HttpError(413, message);
  if (response.status === 400 || response.status === 422) {
    return new HttpError(422, `Modèle non convertible : ${message}`);
  }
  return new HttpError(response.status >= 500 ? 502 : response.status, `Conversion 3D : ${message}`);
}

export async function fetchBucketTree(env, prefix = '', recursive = false) {
  const bucketId = getBucketId(env);
  const items = [];
  let nextUrl = buildHfTreeUrl(bucketId, prefix, recursive);
  let pageCount = 0;
  let complete = true;

  while (nextUrl && pageCount < MAX_TREE_PAGES && items.length < MAX_INDEX_ITEMS) {
    let response;
    try {
      response = await fetch(nextUrl, buildHfFetchInit(env));
    } catch {
      throw new HttpError(502, 'Connexion au stockage Hugging Face interrompue.');
    }

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new HttpError(
          502,
          'Le bucket Hugging Face requiert une autorisation côté serveur.',
        );
      }
      if (response.status === 404) {
        throw new HttpError(404, 'Ce dossier n’existe pas dans la bibliothèque.');
      }
      throw new HttpError(502, 'Impossible de joindre le stockage Hugging Face.');
    }

    const data = await response.json();
    const pageItems = Array.isArray(data) ? data : data.items;
    if (!Array.isArray(pageItems)) {
      throw new HttpError(502, 'Réponse inattendue du stockage Hugging Face.');
    }

    items.push(...pageItems);
    nextUrl = getNextLink(response.headers.get('Link'), nextUrl);
    pageCount += 1;
  }

  if (nextUrl || items.length >= MAX_INDEX_ITEMS) complete = false;
  return { items: items.slice(0, MAX_INDEX_ITEMS), complete };
}

export function buildHfTreeUrl(bucketId, prefix = '', recursive = false) {
  const encodedBucket = encodeBucketId(bucketId);
  const encodedPrefix = prefix ? `/${encodeURIComponent(normalizePrefix(prefix))}` : '';
  const url = new URL(`${HF_ORIGIN}/api/buckets/${encodedBucket}/tree${encodedPrefix}`);
  url.searchParams.set('recursive', String(Boolean(recursive)));
  if (recursive) url.searchParams.set('limit', '1000');
  return url.toString();
}

export function buildHfFileUrl(bucketId, filePath) {
  const encodedBucket = encodeBucketId(bucketId);
  const encodedPath = normalizeFilePath(filePath)
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${HF_ORIGIN}/buckets/${encodedBucket}/resolve/${encodedPath}?download=false`;
}

export function getNextLink(linkHeader, currentUrl) {
  if (!linkHeader) return null;

  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>\s*;\s*rel=(?:"next"|next)/i);
    if (match) return new URL(match[1], currentUrl).toString();
  }

  return null;
}

export function normalizePrefix(value) {
  const prefix = String(value ?? '').trim().replace(/^\/+|\/+$/g, '');
  validatePath(prefix, true);
  return prefix;
}

/** Décode le suffixe `/api/file/<chemin>` (400 si le percent-encoding est invalide). */
function decodeFilePathSuffix(suffix) {
  try {
    return decodeURIComponent(suffix);
  } catch {
    throw new HttpError(400, 'Le chemin du document est invalide.');
  }
}

export function normalizeFilePath(value) {
  if (value === null || value === undefined || String(value).trim() === '') {
    throw new HttpError(400, 'Le chemin du document est obligatoire.');
  }
  const filePath = String(value).trim().replace(/^\/+/, '');
  validatePath(filePath, false);
  return filePath;
}

function validatePath(value, allowEmpty) {
  if (!allowEmpty && value.length === 0) {
    throw new HttpError(400, 'Chemin de document invalide.');
  }
  const hasControlCharacter = [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
  if (value.length > 1500 || hasControlCharacter) {
    throw new HttpError(400, 'Chemin de document invalide.');
  }
  if (value.split('/').some((segment) => segment === '..')) {
    throw new HttpError(400, 'Chemin de document invalide.');
  }
}

function getBucketId(env) {
  const value = String(env.HF_BUCKET_ID || DEFAULT_BUCKET_ID).trim();
  if (!/^[\w.-]+\/[\w.-]+$/u.test(value)) {
    throw new HttpError(500, 'Configuration HF_BUCKET_ID invalide.');
  }
  return value;
}

function encodeBucketId(bucketId) {
  return bucketId.split('/').map(encodeURIComponent).join('/');
}

function buildHfHeaders(env) {
  const headers = new Headers({
    Accept: 'application/json, application/octet-stream;q=0.9, */*;q=0.8',
    'User-Agent': 'enise-docs-cloudflare-worker/1.0',
  });
  if (env.HF_TOKEN) headers.set('Authorization', `Bearer ${env.HF_TOKEN}`);
  return headers;
}

export function buildHfFetchInit(env) {
  return {
    headers: buildHfHeaders(env),
    redirect: 'follow',
  };
}

export function countFilesByDirectory(items, prefix = '') {
  const base = String(prefix || '').replace(/^\/+|\/+$/g, '');
  const counts = {};
  let totalFiles = 0;

  for (const item of items) {
    if (!item || item.type === 'directory') continue;
    const path = String(item.path || '').replace(/^\/+/, '');
    if (!path) continue;
    if (base && path !== base && !path.startsWith(`${base}/`)) continue;
    totalFiles += 1;
    const parts = path.split('/').filter(Boolean);
    for (let index = 1; index < parts.length; index += 1) {
      const dirPath = parts.slice(0, index).join('/');
      if (base && (dirPath === base || !dirPath.startsWith(`${base}/`))) continue;
      counts[dirPath] = (counts[dirPath] || 0) + 1;
    }
  }

  return { counts, totalFiles };
}

export function makeCacheKey(kind, bucketId, params = {}) {
  const url = new URL(`https://edge-cache.enise-docs.internal/${CACHE_KEY_VERSION}/${kind}`);
  url.searchParams.set('bucket', bucketId);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, value));
  return new Request(url, { method: 'GET' });
}

function storeJsonInCache(ctx, cache, cacheKey, body, ttl) {
  const response = new Response(body, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=${ttl}`,
      ...API_SECURITY_HEADERS,
    },
  });
  ctx.waitUntil(
    cache.put(cacheKey, response).catch((error) => {
      console.error('Unable to persist JSON in Cache API', error);
    }),
  );
}

async function readMetadataKv(env, key) {
  if (!env.METADATA_KV) return null;
  try {
    return await env.METADATA_KV.get(key);
  } catch (error) {
    console.error('Unable to read metadata from Workers KV', error);
    return null;
  }
}

function storeMetadataKv(ctx, env, key, body) {
  if (!env.METADATA_KV) return;
  const expirationTtl = positiveInteger(env.KV_CACHE_TTL, DEFAULT_KV_TTL);
  ctx.waitUntil(
    env.METADATA_KV.put(key, body, { expirationTtl }).catch((error) => {
      console.error('Unable to persist metadata in Workers KV', error);
    }),
  );
}

function hashIdentifier(value) {
  const source = String(value);
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  return `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
}

export function makeKvKey(kind, bucketId, suffix = '') {
  const value = `${CACHE_KEY_VERSION}:${kind}:${bucketId}:${suffix}`;
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  const digest = [first, second]
    .map((part) => (part >>> 0).toString(16).padStart(8, '0'))
    .join('');
  return `enise-docs:${kind}:${digest}`;
}

function responseFromCache(cached, cacheStatus, cacheControl) {
  const response = new Response(cached.body, cached);
  response.headers.set('Cache-Control', cacheControl);
  response.headers.set('X-Cache-Status', cacheStatus);
  response.headers.set('Server-Timing', 'edge;desc="cache hit";dur=0');
  applySecurityHeaders(response.headers);
  return response;
}

async function proxyGoChat(request, env, pdfFile = false) {
  const origin = String(env?.GO_API_ORIGIN || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(origin)) {
    return jsonResponse(
      {
        status: 'not-configured',
        engine: 'unavailable',
        error: 'L’assistant documentaire est servi par le backend Go. Définissez GO_API_ORIGIN pour le joindre.',
      },
      { status: 501, cacheControl: 'no-store' },
    );
  }
  let target;
  try {
    const incoming = new URL(request.url);
    target = new URL(incoming.pathname + incoming.search, origin);
    if (target.origin === incoming.origin) {
      return jsonResponse(
        { error: 'GO_API_ORIGIN ne doit pas pointer vers le Worker lui-même.' },
        { status: 501, cacheControl: 'no-store' },
      );
    }
  } catch {
    return jsonResponse({ error: 'Origine Go invalide.' }, { status: 501, cacheControl: 'no-store' });
  }
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > 384 * 1024) {
    return jsonResponse({ error: 'Question trop volumineuse.' }, { status: 413, cacheControl: 'no-store' });
  }
  const headers = new Headers();
  headers.set('Accept', request.headers.get('Accept') || 'application/json');
  if (pdfFile) {
    for (const name of ['Range', 'If-Range']) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
  }
  const contentType = request.headers.get('Content-Type');
  if (contentType) headers.set('Content-Type', contentType);
  const cookie = request.headers.get('Cookie');
  if (cookie) headers.set('Cookie', cookie);
  const client = String(request.headers.get('CF-Connecting-IP') || '').trim();
  if (client && !/[\s,]/.test(client)) headers.set('X-Enise-Client', client);
  const init = { method: request.method, headers };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
    init.duplex = 'half';
  }
  let upstream;
  try {
    upstream = await fetch(target, init);
  } catch {
    return jsonResponse(
      { error: 'Le backend Go de l’assistant est injoignable.' },
      { status: 502, cacheControl: 'no-store' },
    );
  }
  const responseHeaders = new Headers();
  const forwardedHeaders = pdfFile
    ? ['content-type', 'cache-control', 'content-length', 'content-range', 'accept-ranges', 'content-disposition', 'etag', 'last-modified']
    : ['content-type', 'cache-control'];
  for (const name of forwardedHeaders) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  responseHeaders.set('Cache-Control', responseHeaders.get('Cache-Control') || 'no-store');
  responseHeaders.set('X-Backend', 'go');
  applySecurityHeaders(responseHeaders);
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}

async function proxyGoAuth(request, env) {
  const origin = String(env?.GO_API_ORIGIN || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(origin)) {
    return jsonResponse(
      {
        configured: false,
        status: 'not-configured',
        error: 'Le compte étudiant est servi par le backend Go. Définissez GO_API_ORIGIN pour le joindre.',
      },
      { status: 501, cacheControl: 'no-store' },
    );
  }
  let target;
  try {
    const incoming = new URL(request.url);
    target = new URL(incoming.pathname + incoming.search, origin);
    if (target.origin === incoming.origin) {
      return jsonResponse(
        { error: 'GO_API_ORIGIN ne doit pas pointer vers le Worker lui-même.' },
        { status: 501, cacheControl: 'no-store' },
      );
    }
  } catch {
    return jsonResponse({ error: 'Origine Go invalide.' }, { status: 501, cacheControl: 'no-store' });
  }
  const declared = Number(request.headers.get('Content-Length') || 0);
  const maxBody = new URL(request.url).pathname.startsWith('/api/annotations') ? 32 * 1024 : 16 * 1024;
  if (declared > maxBody) {
    return jsonResponse({ error: 'Requête de compte trop volumineuse.' }, { status: 413, cacheControl: 'no-store' });
  }
  const headers = new Headers();
  headers.set('Accept', 'application/json');
  const contentType = request.headers.get('Content-Type');
  if (contentType) headers.set('Content-Type', contentType);
  const cookie = request.headers.get('Cookie');
  if (cookie) headers.set('Cookie', cookie);
  const incoming = new URL(request.url);
  headers.set('X-Forwarded-Host', incoming.host);
  headers.set('X-Forwarded-Proto', incoming.protocol.replace(':', ''));
  const client = String(request.headers.get('CF-Connecting-IP') || '').trim();
  if (client && !/[\s,]/.test(client)) headers.set('X-Enise-Client', client);
  const init = { method: request.method, headers };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
    init.duplex = 'half';
  }
  let upstream;
  try {
    upstream = await fetch(target, init);
  } catch {
    return jsonResponse(
      { configured: false, error: 'Le backend Go du compte est injoignable.' },
      { status: 502, cacheControl: 'no-store' },
    );
  }
  const responseHeaders = new Headers();
  responseHeaders.set('Content-Type', upstream.headers.get('content-type') || 'application/json; charset=utf-8');
  responseHeaders.set('Cache-Control', 'no-store');
  responseHeaders.set('X-Backend', 'go');
  const cookies = typeof upstream.headers.getSetCookie === 'function' ? upstream.headers.getSetCookie() : [];
  if (cookies.length) {
    for (const value of cookies) responseHeaders.append('Set-Cookie', value);
  } else {
    const single = upstream.headers.get('set-cookie');
    if (single) responseHeaders.append('Set-Cookie', single);
  }
  applySecurityHeaders(responseHeaders);
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}

async function proxyGoDav(request, env) {
  const origin = String(env?.GO_API_ORIGIN || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(origin)) {
    return jsonResponse(
      { configured: false, error: 'Le stockage personnel WebDAV nécessite GO_API_ORIGIN.' },
      { status: 501, cacheControl: 'no-store' },
    );
  }
  const incoming = new URL(request.url);
  const target = new URL(incoming.pathname + incoming.search, origin);
  const headers = new Headers();
  for (const name of ['Accept', 'Content-Type', 'Cookie', 'Authorization', 'Range']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set('X-Forwarded-Host', incoming.host);
  headers.set('X-Forwarded-Proto', incoming.protocol.replace(':', ''));
  const init = { method: request.method, headers };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
    init.duplex = 'half';
  }
  const upstream = await fetch(target, init);
  const outHeaders = new Headers(upstream.headers);
  outHeaders.set('Cache-Control', 'no-store');
  outHeaders.set('X-Backend', 'go');
  applySecurityHeaders(outHeaders);
  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers: outHeaders,
  });
}

function jsonResponse(value, options = {}) {
  const {
    status = 200,
    headers = {},
    cacheControl = 'no-store',
    serialized = false,
  } = options;
  const body = serialized ? value : JSON.stringify(value);
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
      ...API_SECURITY_HEADERS,
      ...headers,
    },
  });
}

function prepareFileResponse(source, { cacheStatus, shouldDownload, filePath }) {
  const response = new Response(source.body, source);
  response.headers.delete('Set-Cookie');
  response.headers.set('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
  response.headers.set('Content-Disposition', contentDisposition(filePath, shouldDownload));
  response.headers.set('X-Cache-Status', cacheStatus);
  applySecurityHeaders(response.headers);

  const extension = getExtension(filePath);
  if (['html', 'htm', 'xml'].includes(extension)) {
    response.headers.set('Content-Type', 'text/plain; charset=utf-8');
    response.headers.set('Content-Security-Policy', "sandbox; default-src 'none'");
  } else if (extension === 'svg') {
    response.headers.set('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
  }

  return response;
}

function contentDisposition(filePath, shouldDownload) {
  const filename = filePath.split('/').pop() || 'document';
  const encoded = encodeURIComponent(filename).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${shouldDownload ? 'attachment' : 'inline'}; filename*=UTF-8''${encoded}`;
}

function compactBucketItem(item) {
  const compact = {
    type: item.type === 'directory' ? 'directory' : 'file',
    path: String(item.path || ''),
  };
  if (Number.isFinite(item.size)) compact.size = item.size;
  if (item.mtime || item.uploadedAt || item.uploaded_at) {
    compact.mtime = item.mtime || item.uploadedAt || item.uploaded_at;
  }
  if (Number.isFinite(item.numItems)) compact.numItems = item.numItems;
  if (Number.isFinite(item.totalFiles)) compact.totalFiles = item.totalFiles;
  return compact;
}

function positiveInteger(value, fallback) {
  const number = Number.parseInt(value, 10);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function getExtension(filePath) {
  const filename = filePath.split('/').pop() || '';
  return filename.includes('.') ? filename.split('.').pop().toLowerCase() : '';
}

function applySecurityHeaders(headers) {
  Object.entries(API_SECURITY_HEADERS).forEach(([name, value]) => headers.set(name, value));
}

function assertMethod(request, allowedMethods) {
  if (!allowedMethods.includes(request.method)) {
    throw new HttpError(405, `Méthode ${request.method} non autorisée.`);
  }
}

function handleHealth(env) {
  return jsonResponse(
    {
      ok: true,
      service: 'enise-docs',
      bucketId: getBucketId(env),
      cache: 'cloudflare-cache-api',
    },
    { cacheControl: 'no-store' },
  );
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}
