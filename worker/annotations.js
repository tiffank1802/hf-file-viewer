// Private reader annotations backed by Cloudflare D1.
// Opt-in only: the caller falls back to the Go proxy unless USER_DB is
// bound and USER_DB_AUTH_ENABLED is exactly '1'. Only D1 sessions
// (`d1_` cookie prefix, worker/auth.js) are served here; legacy
// Appwrite session cookies return null so the Go/Appwrite path keeps
// owning them unchanged. Mirrors the Go contract in
// backend/internal/api/annotations.go, pdf_annotations.go,
// pdf_geometry.go and pdf_study.go (validatePDFAnchor): same French
// messages, same bounds, same payload shapes, bound SQL scoped by
// user_id on tables `annotations` / `pdf_annotations_v2`.
//
// Documented deviations from Go (both confined to the handlers below):
// 1. Legacy creates skip the Docling study verification
//    (prepareDocumentStudy / AnchorVerified): only the anchor bounds
//    are checked. Rows are account-private, so a client-supplied
//    anchor can only ever annotate its owner's own documents.
// 2. `sha256:` PDF revisions are accepted on format only: the hash is
//    computed by the client over the bytes it displayed. (Go actually
//    re-hashes server-side for this strategy — accepting the format
//    here is a deliberate, own-rows-only weakening; list-time demotion
//    still flags revision mismatches for the owner.) `etag-sha256:`
//    revisions are verified server-side through the
//    Go pdf-revision endpoint. The Worker also skips the Go
//    library-index existence check (readerSourcePath): path shape and
//    bounds are still enforced exactly.

import { resolveD1SessionUserId } from './auth.js';

const ANNOTATIONS_PATH = '/api/annotations';
const MAX_BODY_BYTES = 32 * 1024; // Go maxAnnotationJSON (32 << 10)
const MAX_ANCHOR_JSON_BYTES = 16000;
const MAX_PATH_RUNES = 1024;
const MAX_RUNES = 1500; // Go catalog.MaxPathLength (UTF-16 length)
const MAX_ANNOTATION_BODY = 4000;
const PDF_REVISION_RE = /^(etag-sha256|sha256):[0-9a-f]{64}$/;
const PDF_GEOMETRY_SCHEMA = 'pdf-geometry/v1';
const PDF_ANCHOR_SCHEMA = 'pdf-anchor/v1';
const PDF_ID_PREFIX = 'pdfv2:';
const TAURI_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

const UNAVAILABLE_MESSAGE = 'Le service est momentanément indisponible.';
const UNREADABLE_MESSAGE = 'Requête illisible.';
const NOT_CONFIGURED_MESSAGE = 'Annotations privées non configurées.';
const TOO_MANY_MESSAGE = 'Trop de modifications. Réessaie dans une minute.';
const NOT_FOUND_MESSAGE = 'Annotation introuvable.';
const NO_SESSION_MESSAGE = 'Connecte-toi pour utiliser tes annotations privées.';
const EXPIRED_MESSAGE = 'Session expirée. Reconnecte-toi.';

const ANNOTATION_KINDS = new Set(['highlight', 'note', 'question', 'bookmark']);
const ANNOTATION_COLORS = new Set(['yellow', 'green', 'blue', 'pink']);

const LEGACY_COLUMNS =
  'id,user_id,document_key,source_path,artifact_id,block_id,page,anchor_json,kind,color,body,status,created_at,updated_at';
const PDF_COLUMNS =
  'id,user_id,document_key,source_path,source_revision,artifact_id,block_id,page,anchor_json,kind,color,body,status,created_at,updated_at';
// Go lists with orderDesc("$updatedAt") (appwrite/annotations.go);
// mirrored as updated_at DESC with id as a deterministic tie-break.
const SQL_LIST_LEGACY = `SELECT ${LEGACY_COLUMNS} FROM annotations WHERE user_id=? AND document_key=? ORDER BY updated_at DESC, id ASC LIMIT 1000`;
const SQL_LIST_PDF = `SELECT ${PDF_COLUMNS} FROM pdf_annotations_v2 WHERE user_id=? AND document_key=? ORDER BY updated_at DESC, id ASC LIMIT 1000`;
const SQL_SELECT_LEGACY_BY_ID = `SELECT ${LEGACY_COLUMNS} FROM annotations WHERE id=? AND user_id=? LIMIT 1`;
const SQL_SELECT_PDF_BY_ID = `SELECT ${PDF_COLUMNS} FROM pdf_annotations_v2 WHERE id=? AND user_id=? LIMIT 1`;
const SQL_INSERT_LEGACY =
  'INSERT INTO annotations (id,user_id,document_key,source_path,artifact_id,block_id,page,anchor_json,kind,color,body,status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)';
const SQL_INSERT_PDF =
  'INSERT INTO pdf_annotations_v2 (id,user_id,document_key,source_path,source_revision,artifact_id,block_id,page,anchor_json,kind,color,body,status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)';
const SQL_DELETE_LEGACY = 'DELETE FROM annotations WHERE id=? AND user_id=?';
const SQL_DELETE_PDF = 'DELETE FROM pdf_annotations_v2 WHERE id=? AND user_id=?';

/** Expected, safe-to-echo failures. Only instances cross to the client. */
export class AnnotationsHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'AnnotationsHttpError';
    this.status = status;
  }
}

/**
 * Serves /api/annotations* from D1 when enabled, otherwise returns null
 * so the caller can fall back to the Go proxy. Also returns null for
 * any path outside /api/annotations*, and for requests carrying a
 * non-D1 (legacy Appwrite) session cookie. Method validation is
 * mirrored here (405) as a safety net; worker/index.js asserts the
 * methods per route before calling, like favorites/recommendations.
 */
export async function handleAnnotationsRequest(request, env, url, deps = {}) {
  // Tolerate the favorites-style (request, env, deps) call shape.
  if (url && typeof url === 'object' && !(url instanceof URL) && typeof url.pathname !== 'string') {
    deps = url;
    url = undefined;
  }
  const parsedUrl = resolveUrl(request, url);
  const pathname = parsedUrl?.pathname || requestPathname(request) || '';
  if (!pathname || (pathname !== ANNOTATIONS_PATH && !pathname.startsWith(`${ANNOTATIONS_PATH}/`))) {
    return null;
  }
  if (!env?.USER_DB || env.USER_DB_AUTH_ENABLED !== '1') {
    return null;
  }

  // Legacy Appwrite sessions keep the Go path untouched.
  const cookieInfo = sessionCookieInfo(request);
  if (cookieInfo.count > 0 && !cookieInfo.anyD1) {
    return null;
  }

  const fetchImpl =
    deps?.fetchImpl || deps?.fetch || ((...args) => globalThis.fetch(...args));
  const randomId = typeof deps?.randomId === 'function' ? deps.randomId : () => crypto.randomUUID();
  // deps.rateLimiter wins when present (even null); otherwise the binding.
  const rateLimiter =
    deps && Object.prototype.hasOwnProperty.call(deps, 'rateLimiter')
      ? deps.rateLimiter
      : env?.ANNOTATIONS_LIMITER;
  const db = env.USER_DB;
  const method = String(request?.method || '').toUpperCase();
  const ctx = { env, db, fetchImpl, randomId, rateLimiter, pathname, parsedUrl, method };

  try {
    if (pathname === ANNOTATIONS_PATH) {
      if (method === 'GET') {
        const limited = await checkRateLimit(request, ctx, 'ann-list', false);
        if (limited) return limited;
        return await handleList(request, ctx);
      }
      if (method === 'POST') {
        const guard = await mutationGuard(request, ctx);
        if (guard) return guard;
        return await handleCreate(request, ctx);
      }
      return methodNotAllowed(method);
    }

    // Mirrors Go handleAnnotations: the id shape is validated (404)
    // before the method switch.
    const id = decodePathSegment(pathname.slice(ANNOTATIONS_PATH.length + 1));
    const pdf = id.startsWith(PDF_ID_PREFIX);
    const rowId = pdf ? id.slice(PDF_ID_PREFIX.length) : id;
    if (rowId === '' || rowId.includes('/') || !isValidId(rowId)) {
      return errorResponse(404, NOT_FOUND_MESSAGE);
    }
    if (method !== 'PATCH' && method !== 'DELETE') return methodNotAllowed(method);

    const guard = await mutationGuard(request, ctx);
    if (guard) return guard;
    if (method === 'PATCH') return await handleUpdate(request, ctx, { rowId, pdf });
    return await handleDelete(request, ctx, { rowId, pdf });
  } catch (error) {
    if (error instanceof AnnotationsHttpError) {
      return errorResponse(error.status, error.message);
    }
    console.error('annotations:unhandled', error?.name, pathname);
    return errorResponse(503, UNAVAILABLE_MESSAGE);
  }
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleList(request, ctx) {
  const auth = await authenticate(request, ctx);
  if (auth.response) return auth.response;

  const query = ctx.parsedUrl?.searchParams;
  const revision = trimGoSpace(String(query?.get('sourceRevision') ?? ''));
  if (revision !== '') {
    return handlePdfList(ctx, auth.userId, revision);
  }

  const sourcePath = normalizeSourcePath(String(query?.get('path') ?? ''));
  if (runeLength(sourcePath) > MAX_PATH_RUNES) {
    throw httpError(400, 'Le chemin du document est trop long pour les annotations.');
  }
  const artifactId = trimGoSpace(String(query?.get('artifactId') ?? ''));
  if (artifactId === '' || runeLength(artifactId) > 160) {
    throw httpError(400, 'La révision Docling est requise pour charger les annotations.');
  }
  const documentKey = await documentKeyOf(sourcePath);
  const rows = await listRows(ctx.db, SQL_LIST_LEGACY, auth.userId, documentKey, ctx.pathname);
  return jsonResponse({
    ok: true,
    enabled: true,
    artifactId,
    items: rows.map((row) => publicLegacy(row, artifactId)),
  });
}

async function handlePdfList(ctx, userId, revision) {
  const query = ctx.parsedUrl?.searchParams;
  const sourcePath = normalizeSourcePath(String(query?.get('path') ?? ''));
  if (runeLength(sourcePath) > MAX_PATH_RUNES) {
    throw httpError(400, 'Le chemin du document est trop long pour les annotations.');
  }
  await verifyRevision(ctx, sourcePath, revision);
  const documentKey = await documentKeyOf(sourcePath);
  const legacyRows = await listRows(ctx.db, SQL_LIST_LEGACY, userId, documentKey, ctx.pathname);
  const pdfRows = await listRows(ctx.db, SQL_LIST_PDF, userId, documentKey, ctx.pathname);

  const items = [];
  for (const row of legacyRows) {
    const item = publicLegacy(row, '');
    // A Docling artefact identifies a pipeline version, not the source
    // PDF: never present its old rectangles as current (Go parity).
    if (item.status === 'active') item.status = 'needs-review';
    item.legacy = true;
    items.push(item);
  }
  for (const row of pdfRows) {
    items.push(publicPdf(row, revision));
  }
  // Stable descending sort on updatedAt, as in Go.
  items.sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : 0));
  return jsonResponse({
    ok: true,
    enabled: true,
    sourceRevision: revision,
    items,
    storageAvailable: true,
  });
}

async function handleCreate(request, ctx) {
  const auth = await authenticate(request, ctx);
  if (auth.response) return auth.response;

  const body = await readJsonBody(request);
  const anchor = plainObject(body.anchor) ?? {};
  const sourceRevision = asString(body.sourceRevision);

  if (sourceRevision !== '' || anchor.schemaVersion === PDF_ANCHOR_SCHEMA) {
    return createPdfAnnotation(ctx, auth.userId, body, anchor, sourceRevision);
  }
  return createLegacyAnnotation(ctx, auth.userId, body, anchor);
}

/** Mirrors Go handlePDFAnnotationCreate (minus the index existence check). */
async function createPdfAnnotation(ctx, userId, body, anchor, sourceRevision) {
  const sourcePath = normalizeSourcePath(asString(body.sourcePath));
  if (runeLength(sourcePath) > MAX_PATH_RUNES) {
    throw httpError(400, 'Le chemin du document est trop long pour les annotations.');
  }
  validatePDFAnnotationAnchor(anchor, sourceRevision);
  const { kind, color, body: note } = normalizeAnnotationFields(
    asString(body.kind),
    asString(body.color),
    asString(body.body),
  );
  const anchorJson = anchorStorageJson(anchor);
  await verifyRevision(ctx, sourcePath, sourceRevision);

  const id = String(ctx.randomId());
  const documentKey = await documentKeyOf(sourcePath);
  await runWrite(
    ctx.db.prepare(SQL_INSERT_PDF).bind(
      id,
      userId,
      documentKey,
      sourcePath,
      sourceRevision,
      '',
      '',
      anchorPage(anchor),
      anchorJson,
      kind,
      color,
      note,
      'active',
    ),
    ctx.pathname,
  );
  const created = await selectById(ctx.db, SQL_SELECT_PDF_BY_ID, id, userId, ctx.pathname);
  if (!created) throw httpError(503, UNAVAILABLE_MESSAGE);
  return jsonResponse({ ok: true, item: publicPdf(created, sourceRevision) }, { status: 201 });
}

/** Mirrors Go handleAnnotationCreate for legacy (Docling) annotations. */
async function createLegacyAnnotation(ctx, userId, body, anchor) {
  const sourcePath = normalizeSourcePath(asString(body.sourcePath));
  if (runeLength(sourcePath) > MAX_PATH_RUNES) {
    throw httpError(400, 'Le chemin du document est trop long pour les annotations.');
  }
  validateAnnotationAnchor(anchor, isPdfPath(sourcePath));
  const artifactId = trimGoSpace(asString(body.artifactId));
  if (artifactId === '' || runeLength(artifactId) > 160) {
    throw httpError(400, 'La révision Docling de l’annotation est requise.');
  }
  const { kind, color, body: note } = normalizeAnnotationFields(
    asString(body.kind),
    asString(body.color),
    asString(body.body),
  );
  // Deviation (see file header): no Docling artifact/quote-content
  // verification in the Worker — bounds only.
  const anchorJson = anchorStorageJson(anchor);

  const id = String(ctx.randomId());
  const documentKey = await documentKeyOf(sourcePath);
  await runWrite(
    ctx.db.prepare(SQL_INSERT_LEGACY).bind(
      id,
      userId,
      documentKey,
      sourcePath,
      artifactId,
      asString(anchor.blockId),
      anchorPage(anchor),
      anchorJson,
      kind,
      color,
      note,
      'active',
    ),
    ctx.pathname,
  );
  const created = await selectById(ctx.db, SQL_SELECT_LEGACY_BY_ID, id, userId, ctx.pathname);
  if (!created) throw httpError(503, UNAVAILABLE_MESSAGE);
  return jsonResponse({ ok: true, item: publicLegacy(created, artifactId) }, { status: 201 });
}

/** Mirrors Go handleAnnotationUpdate (allowlisted patch fields only). */
async function handleUpdate(request, ctx, { rowId, pdf }) {
  const auth = await authenticate(request, ctx);
  if (auth.response) return auth.response;

  const body = await readJsonBody(request);
  const patch = {};
  if (Object.prototype.hasOwnProperty.call(body, 'body')) {
    const value = trimGoSpace(asString(body.body));
    if (runeLength(value) > MAX_ANNOTATION_BODY) {
      throw httpError(400, 'La note dépasse 4 000 caractères.');
    }
    patch.body = value;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'color')) {
    const value = trimGoSpace(asString(body.color)).toLowerCase();
    if (!ANNOTATION_COLORS.has(value)) {
      throw httpError(400, 'Couleur d’annotation invalide.');
    }
    patch.color = value;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'status')) {
    const value = trimGoSpace(asString(body.status)).toLowerCase();
    if (value !== 'active' && value !== 'archived') {
      throw httpError(400, 'Statut d’annotation invalide.');
    }
    patch.status = value;
  }
  if (Object.keys(patch).length === 0) {
    // Go: appwrite.UpdateAnnotation rejects an empty patch (400
    // general_argument_invalid -> "Information refusée.").
    throw httpError(400, 'Information refusée.');
  }

  const table = pdf ? 'pdf_annotations_v2' : 'annotations';
  const selectSql = pdf ? SQL_SELECT_PDF_BY_ID : SQL_SELECT_LEGACY_BY_ID;
  const existing = await selectById(ctx.db, selectSql, rowId, auth.userId, ctx.pathname);
  if (!existing) throw httpError(404, NOT_FOUND_MESSAGE);

  // Column names come from the fixed `patch` allowlist above, never
  // from client input; every value is a bound parameter.
  const columns = Object.keys(patch);
  const setClause = columns.map((column) => `${column}=?`).join(', ');
  await runWrite(
    ctx.db
      .prepare(`UPDATE ${table} SET ${setClause} WHERE id=? AND user_id=?`)
      .bind(...columns.map((column) => patch[column]), rowId, auth.userId),
    ctx.pathname,
  );
  const updated = await selectById(ctx.db, selectSql, rowId, auth.userId, ctx.pathname);
  const row = updated || existing;
  return jsonResponse({
    ok: true,
    item: pdf ? publicPdf(row, asString(row.source_revision)) : publicLegacy(row, asString(row.artifact_id)),
  });
}

/**
 * Mirrors Go handleAnnotationDelete: the row is loaded first
 * (getOwnedAnnotation), so a missing or foreign id fails before the
 * DELETE. Only a row vanishing between the load and the DELETE is
 * tolerated in Go (isMissingRow); here a delete that removes nothing
 * is therefore a 404.
 */
async function handleDelete(request, ctx, { rowId, pdf }) {
  const auth = await authenticate(request, ctx);
  if (auth.response) return auth.response;
  const sql = pdf ? SQL_DELETE_PDF : SQL_DELETE_LEGACY;
  const result = await runWrite(
    ctx.db.prepare(sql).bind(rowId, auth.userId),
    ctx.pathname,
  );
  const changes = result?.meta?.changes ?? result?.changes;
  if (changes === 0) throw httpError(404, NOT_FOUND_MESSAGE);
  return jsonResponse({ ok: true });
}

// ---------------------------------------------------------------------------
// Guards and authentication (mirrors worker/favorites.js)
// ---------------------------------------------------------------------------

/**
 * Mutation pre-flight, in order: CSRF guard (content type + origin),
 * then the fail-closed rate limiter. Both run before auth and body
 * parsing, as in favorites; Go runs its limiter inside
 * annotationUser for the same effect.
 */
async function mutationGuard(request, ctx) {
  const csrf = csrfGuardResponse(request, ctx);
  if (csrf) return csrf;
  return checkRateLimit(request, ctx, 'ann', true);
}

function csrfGuardResponse(request, ctx) {
  const contentType = getHeader(request, 'Content-Type').split(';')[0].trim().toLowerCase();
  // The reader's DELETE sends no body and no Content-Type
  // (src/services/annotations.js); requiring JSON there would break
  // deletes. POST/PATCH always require it; DELETE only rejects a
  // present-but-wrong Content-Type. The Origin check below applies
  // to every mutation regardless.
  const requiresJson = ctx.method === 'POST' || ctx.method === 'PATCH';
  if (contentType !== 'application/json' && (requiresJson || contentType !== '')) {
    return errorResponse(415, 'Content-Type JSON requis.');
  }

  const origin = getHeader(request, 'Origin').trim();
  if (!origin) return null;
  if (origin === 'null') return errorResponse(403, 'Origine non autorisée.');

  let requestOrigin = '';
  try {
    requestOrigin = new URL(request?.url).origin;
  } catch {
    requestOrigin = '';
  }
  if (requestOrigin && origin === requestOrigin) return null;
  if (TAURI_ORIGINS.has(origin)) return null;

  const extra = String(ctx.env?.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (extra.includes(origin)) return null;
  return errorResponse(403, 'Origine non autorisée.');
}

/**
 * Mutations fail closed without a limiter (503); the list proceeds
 * without one but is still 429 when a present limiter denies.
 * A throwing limiter is treated like a missing one.
 */
async function checkRateLimit(request, ctx, keyPrefix, failClosed) {
  const rateLimiter = ctx.rateLimiter;
  if (!rateLimiter || typeof rateLimiter.limit !== 'function') {
    return failClosed ? errorResponse(503, NOT_CONFIGURED_MESSAGE) : null;
  }

  let result;
  try {
    result = await rateLimiter.limit({ key: `${keyPrefix}:${clientIp(request)}` });
  } catch (error) {
    console.error('annotations:unhandled', error?.name, ctx.pathname);
    return failClosed ? errorResponse(503, NOT_CONFIGURED_MESSAGE) : null;
  }
  if (!result || result.success !== true) {
    return errorResponse(429, TOO_MANY_MESSAGE, { 'Retry-After': '60' });
  }
  return null;
}

function clientIp(request) {
  const ip = getHeader(request, 'CF-Connecting-IP').trim();
  if (!/^[0-9a-fA-F:.]+$/.test(ip) || ip.length > 64) return 'unknown';
  // Bucket IPv6 by /64 network so privacy-extension rotations share a key.
  return ip.includes(':') ? ipv6Network64(ip) : ip;
}

function ipv6Network64(ip) {
  let value = ip.toLowerCase().split('%')[0];
  const v4 = value.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const nums = v4.slice(1).map(Number);
    if (nums.every((n) => n <= 255)) {
      const hi = ((nums[0] << 8) | nums[1]).toString(16);
      const lo = ((nums[2] << 8) | nums[3]).toString(16);
      value = `${value.slice(0, v4.index)}${hi}:${lo}`;
    }
  }
  const halves = value.split('::');
  if (halves.length > 2) return 'unknown';
  const head = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  if (halves.length === 1 && head.length !== 8) return value;
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return 'unknown';
  const groups = [...head, ...Array(missing).fill('0'), ...tail].map(
    (g) => g.replace(/^0+(?=.)/, '') || '0',
  );
  return groups.slice(0, 4).join(':');
}

/**
 * Resolves the D1 session cookie to a user_id. The gate above has
 * already diverted non-D1 cookies to the Go proxy, so reaching here
 * means: no cookie (401 login message), duplicate cookies (401), or
 * a `d1_` cookie (DB lookup; invalid/expired -> 401 + clear cookie,
 * mirroring Go annotationUser).
 */
async function authenticate(request, ctx) {
  const info = sessionCookieInfo(request);
  if (info.count === 0 || info.count > 1) {
    return { response: errorResponse(401, NO_SESSION_MESSAGE) };
  }
  if (!info.first.startsWith('d1_')) {
    // Unreachable through the gate, kept fail-safe.
    return { response: errorResponse(401, NO_SESSION_MESSAGE) };
  }
  let userId = null;
  try {
    userId = await resolveD1SessionUserId(ctx.db, info.first);
  } catch (error) {
    console.error('annotations:unhandled', error?.name, ctx.pathname);
    return { response: errorResponse(503, UNAVAILABLE_MESSAGE) };
  }
  if (userId) return { userId };
  return {
    response: errorResponse(401, EXPIRED_MESSAGE, {
      'Set-Cookie': clearSessionCookieValue(request),
    }),
  };
}

// ---------------------------------------------------------------------------
// PDF revision verification
// ---------------------------------------------------------------------------

export function validPDFRevision(revision) {
  return typeof revision === 'string' && PDF_REVISION_RE.test(revision);
}

/**
 * Mirrors Go verifyPDFRevision, with the documented sha256 deviation:
 * `etag-sha256:` revisions are checked against the Go
 * /api/reader/pdf-revision endpoint; `sha256:` revisions (hash of
 * the bytes the browser displayed) are accepted on format only.
 */
async function verifyRevision(ctx, sourcePath, revision) {
  if (!validPDFRevision(revision) || !isPdfPath(sourcePath)) {
    throw httpError(400, 'La révision fiable du PDF est requise.');
  }
  if (revision.startsWith('sha256:')) {
    // Format-only acceptance: see the deviation note in the header.
    return;
  }

  const origin = String(ctx.env?.GO_API_ORIGIN || '').trim().replace(/\/+$/, '');
  if (!origin) throw httpError(503, UNAVAILABLE_MESSAGE);
  const target = `${origin}/api/reader/pdf-revision?path=${encodeURIComponent(sourcePath)}`;
  const init = {
    method: 'GET',
    headers: { Accept: 'application/json' },
    redirect: 'manual',
  };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    try {
      init.signal = AbortSignal.timeout(10000);
    } catch {
      // Timeout unsupported in this runtime: proceed without a signal.
    }
  }

  let upstream;
  try {
    upstream = await ctx.fetchImpl(target, init);
  } catch (error) {
    console.error('annotations:unhandled', error?.name, ctx.pathname);
    throw httpError(503, UNAVAILABLE_MESSAGE);
  }
  if (upstream?.status === 404) {
    throw httpError(404, 'PDF introuvable.');
  }
  const ok =
    typeof upstream?.ok === 'boolean'
      ? upstream.ok
      : typeof upstream?.status === 'number'
        ? upstream.status >= 200 && upstream.status < 300
        : false;
  if (!ok) throw httpError(503, UNAVAILABLE_MESSAGE);

  let payload;
  try {
    if (typeof upstream.arrayBuffer === 'function') {
      const buffer = await upstream.arrayBuffer();
      if (buffer?.byteLength > 64 * 1024) throw new Error('oversized');
      payload = JSON.parse(new TextDecoder('utf-8').decode(buffer));
    } else if (typeof upstream.json === 'function') {
      payload = await upstream.json();
    } else {
      throw new Error('unreadable');
    }
  } catch {
    throw httpError(503, UNAVAILABLE_MESSAGE);
  }
  if (payload?.revision !== revision) {
    throw httpError(
      409,
      'Le PDF a changé ou sa version ne peut plus être vérifiée. Rouvre le document.',
    );
  }
}

// ---------------------------------------------------------------------------
// Validation (mirrors Go validateAnnotationAnchor / validatePDFAnchor /
// validatePDFAnnotationAnchor / normalizeAnnotationFields)
// ---------------------------------------------------------------------------

function validateAnnotationAnchor(anchor, requirePdfPosition) {
  if (anchor === null || anchor === undefined) {
    throw httpError(400, 'L’ancre de sélection est requise.');
  }
  const quote = joinGoFields(asString(anchor.quote));
  anchor.quote = quote; // Go mutates the anchor the same way.
  const quoteRunes = runeLength(quote);
  if (quoteRunes < 2 || quoteRunes > 2000) {
    throw httpError(400, 'Le passage sélectionné doit contenir entre 2 et 2 000 caractères.');
  }
  if (
    runeLength(asString(anchor.blockId)) > 160 ||
    runeLength(asString(anchor.prefix)) > 500 ||
    runeLength(asString(anchor.suffix)) > 500
  ) {
    throw httpError(400, 'Le contexte de l’ancre est trop volumineux.');
  }
  const page = anchorInt(anchor.page);
  const start = anchorInt(anchor.start);
  const end = anchorInt(anchor.end);
  if (
    page < 0 ||
    page > 100000 ||
    start < 0 ||
    end <= start ||
    end > 10_000_000 ||
    (requirePdfPosition && page < 1)
  ) {
    throw httpError(400, 'La page ou les offsets de l’ancre sont invalides.');
  }
  const rects = Array.isArray(anchor.rects) ? anchor.rects : [];
  if (rects.length > 32 || (requirePdfPosition && rects.length === 0)) {
    throw httpError(400, 'Le nombre de rectangles de l’ancre est invalide.');
  }
  for (const rect of rects) {
    const values = [rect?.x, rect?.y, rect?.w, rect?.h];
    for (const value of values) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
        throw httpError(400, 'Un rectangle de l’ancre est invalide.');
      }
    }
    if (rect.w <= 0 || rect.h <= 0 || rect.x + rect.w > 1.001 || rect.y + rect.h > 1.001) {
      throw httpError(400, 'Un rectangle de l’ancre déborde de la page.');
    }
  }
}

function validatePDFAnchor(anchor, revision) {
  if (
    anchor === null ||
    anchor === undefined ||
    anchor.geometry != null ||
    anchor.schemaVersion !== PDF_ANCHOR_SCHEMA ||
    anchor.sourceRevision !== revision ||
    !validPDFRevision(revision)
  ) {
    throw httpError(400, 'La version ou le format de l’ancre PDF est invalide.');
  }
  if (anchor.origin !== 'pdf-text' && anchor.origin !== 'ocr') {
    throw httpError(400, 'L’origine du texte PDF est invalide.');
  }
  validateAnnotationAnchor(anchor, false);

  const segments = Array.isArray(anchor.segments) ? anchor.segments : [];
  if (segments.length === 0 || segments.length > 8 || anchorInt(anchor.page) !== anchorInt(segments[0]?.page)) {
    throw httpError(400, 'Les pages de la sélection PDF sont invalides.');
  }
  let zones = 0;
  let previousPage = 0;
  for (const segment of segments) {
    const page = anchorInt(segment?.page);
    const pageView = Array.isArray(segment?.pageView) ? segment.pageView : [];
    const quads = Array.isArray(segment?.quads) ? segment.quads : [];
    if (page < 1 || page > 100000 || page <= previousPage || pageView.length !== 4 || quads.length === 0) {
      throw httpError(400, 'La géométrie de sélection PDF est invalide.');
    }
    previousPage = page;
    for (const value of pageView) {
      if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1_000_000) {
        throw httpError(400, 'Le cadre de la page PDF est invalide.');
      }
    }
    const [x0, y0, x1, y1] = pageView;
    if (x1 <= x0 || y1 <= y0) {
      throw httpError(400, 'Le cadre de la page PDF est vide.');
    }
    zones += quads.length;
    for (const quad of quads) {
      if (!Array.isArray(quad) || quad.length !== 8) {
        throw httpError(400, 'Un quadrilatère PDF est invalide.');
      }
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < 8; i += 2) {
        const x = quad[i];
        const y = quad[i + 1];
        if (
          typeof x !== 'number' ||
          typeof y !== 'number' ||
          !Number.isFinite(x) ||
          !Number.isFinite(y) ||
          x < x0 - 0.1 ||
          x > x1 + 0.1 ||
          y < y0 - 0.1 ||
          y > y1 + 0.1
        ) {
          throw httpError(400, 'Une zone de sélection déborde de la page PDF.');
        }
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
      if (maxX - minX < 0.01 || maxY - minY < 0.01) {
        throw httpError(400, 'Une zone de sélection PDF est vide.');
      }
    }
  }
  if (zones > 32) {
    throw httpError(400, 'La sélection contient plus de 32 zones. Sélectionne un passage plus court.');
  }
}

/** Dispatcher mirroring Go validatePDFAnnotationAnchor. */
function validatePDFAnnotationAnchor(anchor, revision) {
  if (anchor === null || anchor === undefined || anchor.schemaVersion !== PDF_GEOMETRY_SCHEMA) {
    validatePDFAnchor(anchor, revision);
    return;
  }
  const invalid = () =>
    httpError(400, 'La zone ou le tracé est invalide ou hors de la page PDF.');
  const g = plainObject(anchor.geometry);
  const pageView = g && Array.isArray(g.pageView) ? g.pageView : [];
  const points = g && Array.isArray(g.points) ? g.points : [];
  const segments = Array.isArray(anchor.segments) ? anchor.segments : [];
  const rects = Array.isArray(anchor.rects) ? anchor.rects : [];
  if (
    anchor.sourceRevision !== revision ||
    !validPDFRevision(revision) ||
    anchorInt(anchor.page) < 1 ||
    anchorInt(anchor.page) > 100000 ||
    asString(anchor.quote) !== '' ||
    asString(anchor.origin) !== '' ||
    asString(anchor.prefix) !== '' ||
    asString(anchor.suffix) !== '' ||
    anchorInt(anchor.start) !== 0 ||
    anchorInt(anchor.end) !== 0 ||
    asString(anchor.blockId) !== '' ||
    segments.length !== 0 ||
    rects.length !== 0 ||
    !g ||
    pageView.length !== 4 ||
    points.length < 2 ||
    points.length > 160 ||
    (g.shape !== 'rect' && g.shape !== 'ink') ||
    (g.shape === 'rect' && points.length !== 2)
  ) {
    throw invalid();
  }
  const [x0, y0, x1, y1] = pageView;
  for (const value of pageView) {
    if (typeof value !== 'number' || Number.isNaN(value) || Math.abs(value) > 1000000) {
      throw invalid();
    }
  }
  if (x1 <= x0 || y1 <= y0) throw invalid();
  for (const point of points) {
    if (
      !Array.isArray(point) ||
      point.length !== 2 ||
      typeof point[0] !== 'number' ||
      typeof point[1] !== 'number' ||
      Number.isNaN(point[0]) ||
      Number.isNaN(point[1]) ||
      point[0] < x0 ||
      point[0] > x1 ||
      point[1] < y0 ||
      point[1] > y1
    ) {
      throw invalid();
    }
  }
  const first = points[0];
  if (
    g.shape === 'rect' &&
    (Math.abs(first[0] - points[1][0]) < 0.01 || Math.abs(first[1] - points[1][1]) < 0.01)
  ) {
    throw invalid();
  }
  for (const point of points.slice(1)) {
    if (Math.hypot(first[0] - point[0], first[1] - point[1]) >= 0.01) return;
  }
  throw invalid();
}

function normalizeAnnotationFields(kind, color, body) {
  let normalizedKind = trimGoSpace(kind).toLowerCase();
  if (normalizedKind === '') normalizedKind = 'highlight';
  if (!ANNOTATION_KINDS.has(normalizedKind)) {
    throw httpError(400, 'Type d’annotation invalide.');
  }
  let normalizedColor = trimGoSpace(color).toLowerCase();
  if (normalizedColor === '') normalizedColor = 'yellow';
  if (!ANNOTATION_COLORS.has(normalizedColor)) {
    throw httpError(400, 'Couleur d’annotation invalide.');
  }
  const note = trimGoSpace(body);
  if (runeLength(note) > MAX_ANNOTATION_BODY) {
    throw httpError(400, 'La note dépasse 4 000 caractères.');
  }
  if (normalizedKind === 'note' && note === '') {
    throw httpError(400, 'Écris une note avant de l’enregistrer.');
  }
  return { kind: normalizedKind, color: normalizedColor, body: note };
}

/**
 * Mirrors Go catalog.NormalizeFilePath + validatePath: trimmed,
 * leading slashes removed, UTF-16 length <= 1500 (MaxPathLength),
 * no control characters, no `..` segment. Callers then apply the
 * annotation-specific 1024-rune cap.
 */
export function normalizeSourcePath(value) {
  const raw = typeof value === 'string' ? value : '';
  if (trimGoSpace(raw) === '') {
    throw httpError(400, 'Le chemin du document est obligatoire.');
  }
  const filePath = trimGoSpace(raw).replace(/^\/+/, '');
  if (filePath === '' || filePath.length > MAX_RUNES) {
    throw httpError(400, 'Chemin de document invalide.');
  }
  for (const char of filePath) {
    const code = char.codePointAt(0);
    if (code < 32 || code === 127) {
      throw httpError(400, 'Chemin de document invalide.');
    }
  }
  if (filePath.split('/').includes('..')) {
    throw httpError(400, 'Chemin de document invalide.');
  }
  return filePath;
}

// ---------------------------------------------------------------------------
// Public shapes (mirror Go publicAnnotation / publicPDFAnnotation)
// ---------------------------------------------------------------------------

function publicLegacy(row, currentArtifactId) {
  let status = asString(row?.status) || 'active';
  let anchor = {};
  const parsed = parseAnchorJson(row?.anchor_json);
  if (parsed === null) {
    status = 'needs-review';
  } else {
    anchor = parsed;
  }
  const artifactId = asString(row?.artifact_id);
  if (artifactId !== '' && currentArtifactId && artifactId !== currentArtifactId && status === 'active') {
    status = 'needs-review';
  }
  return {
    id: asString(row?.id),
    sourcePath: asString(row?.source_path),
    artifactId,
    blockId: asString(row?.block_id),
    page: anchorInt(row?.page),
    anchor,
    kind: asString(row?.kind) || 'highlight',
    color: asString(row?.color) || 'yellow',
    body: asString(row?.body),
    status,
    createdAt: asString(row?.created_at),
    updatedAt: asString(row?.updated_at),
  };
}

function publicPdf(row, currentRevision) {
  const out = publicLegacy(row, '');
  out.id = `${PDF_ID_PREFIX}${asString(row?.id)}`;
  out.sourceRevision = asString(row?.source_revision);
  let invalid = false;
  try {
    validatePDFAnnotationAnchor(out.anchor, asString(row?.source_revision));
  } catch {
    invalid = true;
  }
  if (invalid || (currentRevision && asString(row?.source_revision) !== currentRevision)) {
    if (out.status === 'active') out.status = 'needs-review';
  }
  return out;
}

function parseAnchorJson(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    const parsed = JSON.parse(raw);
    return plainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// DB helpers (bound parameters everywhere)
// ---------------------------------------------------------------------------

async function listRows(db, sql, userId, documentKey, pathname) {
  let result;
  try {
    result = await db.prepare(sql).bind(userId, documentKey).all();
  } catch (error) {
    console.error('annotations:unhandled', error?.name, pathname);
    throw httpError(503, UNAVAILABLE_MESSAGE);
  }
  return Array.isArray(result?.results) ? result.results : [];
}

async function selectById(db, sql, id, userId, pathname) {
  let row;
  try {
    row = await db.prepare(sql).bind(id, userId).first();
  } catch (error) {
    console.error('annotations:unhandled', error?.name, pathname);
    throw httpError(503, UNAVAILABLE_MESSAGE);
  }
  return row || null;
}

async function runWrite(statement, pathname) {
  try {
    return await statement.run();
  } catch (error) {
    console.error('annotations:unhandled', error?.name, pathname);
    throw httpError(503, UNAVAILABLE_MESSAGE);
  }
}

// ---------------------------------------------------------------------------
// Small helpers (mirrors worker/favorites.js)
// ---------------------------------------------------------------------------

/** Hex SHA-256 of the trimmed source path, as in Go DocumentKey. */
async function documentKeyOf(sourcePath) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(trimGoSpace(sourcePath)),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function isPdfPath(sourcePath) {
  const name = sourcePath.slice(sourcePath.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot >= 0 && name.slice(dot + 1).toLowerCase() === 'pdf';
}

function anchorStorageJson(anchor) {
  let json;
  try {
    json = JSON.stringify(anchor);
  } catch {
    throw httpError(400, 'L’ancre de sélection est trop volumineuse.');
  }
  if (typeof json !== 'string' || new TextEncoder().encode(json).byteLength > MAX_ANCHOR_JSON_BYTES) {
    throw httpError(400, 'L’ancre de sélection est trop volumineuse.');
  }
  return json;
}

function anchorPage(anchor) {
  return anchorInt(anchor?.page);
}

/** Go int fields: missing/null -> 0; non-numbers -> 0 (already rejected upstream by shape checks where it matters). */
function anchorInt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.trunc(value);
}

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/** Go rune slices: code points, not UTF-16 units. */
function runeLength(value) {
  return [...String(value ?? '')].length;
}

/** Go strings.Fields + Join(" "): split on Unicode space, single-space join. */
function joinGoFields(value) {
  const fields = String(value ?? '')
    .split(/[\t\n\v\f\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/)
    .filter(Boolean);
  return fields.join(' ');
}

/**
 * Go strings.TrimSpace set (Unicode White_Space; JS trim() misses
 * U+0085, and includes U+FEFF which Go keeps — excluded here on purpose).
 */
export function trimGoSpace(value) {
  return String(value ?? '')
    .replace(/^[\t\n\v\f\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/, '')
    .replace(/[\t\n\v\f\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+$/, '');
}

/** Mirrors backend ValidID: 1-36 chars, first char not _ . - */
export function isValidId(value) {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 36 &&
    /^[A-Za-z0-9_.-]+$/.test(value) &&
    !'_.-'.includes(value[0])
  );
}

function asString(value) {
  return typeof value === 'string' ? value : '';
}

function httpError(status, message) {
  return new AnnotationsHttpError(status, message);
}

function methodNotAllowed(method) {
  return errorResponse(405, `Méthode ${method} non autorisée.`);
}

function errorResponse(status, message, headers = {}) {
  return jsonResponse({ error: message }, { status, headers });
}

function jsonResponse(payload, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...headers,
      // Hardening headers last: callers cannot override them.
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
      'X-Robots-Tag': 'noindex, nofollow',
      Vary: 'Cookie, Origin',
    },
  });
}

/** Reads at most maxBytes from the request body, then parses a JSON object. */
async function readJsonBody(request) {
  const declaredLength = getHeader(request, 'Content-Length').trim();
  if (declaredLength !== '') {
    const declared = Number(declaredLength);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      throw httpError(400, UNREADABLE_MESSAGE);
    }
  }

  let text = '';
  if (request?.body && typeof request.body.getReader === 'function') {
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_BODY_BYTES) throw httpError(400, UNREADABLE_MESSAGE);
        chunks.push(value);
      }
    } catch (error) {
      try {
        await reader.cancel();
      } catch {
        // Stream already closed: nothing to cancel.
      }
      if (error instanceof AnnotationsHttpError) throw error;
      throw httpError(400, UNREADABLE_MESSAGE);
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Reader already released.
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder('utf-8').decode(merged);
  } else if (typeof request?.body === 'string') {
    text = request.body;
    if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
      throw httpError(400, UNREADABLE_MESSAGE);
    }
  } else {
    throw httpError(400, UNREADABLE_MESSAGE);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw httpError(400, UNREADABLE_MESSAGE);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, UNREADABLE_MESSAGE);
  }
  return parsed;
}

function resolveUrl(request, url) {
  if (url && typeof url === 'object' && typeof url.pathname === 'string') return url;
  try {
    return new URL(request?.url);
  } catch {
    return null;
  }
}

function requestPathname(request) {
  try {
    return new URL(request?.url).pathname;
  } catch {
    const raw = String(request?.url || '');
    return raw.startsWith('/') ? raw.split('?')[0] : '';
  }
}

function decodePathSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function sessionCookieValues(request) {
  const header = getHeader(request, 'Cookie');
  if (!header) return [];
  const values = [];
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    if (trimmed.slice(0, eq).trim() !== 'enise_session') continue;
    let value = trimmed.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    values.push(value);
  }
  return values;
}

/**
 * Cookie snapshot for the gate. A request is only diverted to the Go
 * proxy when it carries session cookie(s) and none of them is a D1
 * (`d1_`-prefixed) one; duplicate cookies containing a D1 value are
 * an invalid D1 session (favorites/auth pattern), handled in
 * authenticate().
 */
function sessionCookieInfo(request) {
  const values = sessionCookieValues(request);
  return {
    values,
    count: values.length,
    first: values[0] || '',
    anyD1: values.some((value) => value.startsWith('d1_')),
  };
}

function clearSessionCookieValue(request) {
  let secure = false;
  try {
    secure = new URL(request?.url).protocol === 'https:';
  } catch {
    secure = false;
  }
  return `enise_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

function getHeader(request, name) {
  const headers = request?.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return String(headers[key] || '');
  }
  return '';
}
