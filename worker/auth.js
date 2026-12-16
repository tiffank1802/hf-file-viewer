// D1 authentication endpoints (opt-in).
// Opt-in only: the caller falls back to the Go proxy unless USER_DB is
// bound and USER_DB_AUTH_ENABLED is exactly '1'. New accounts are then
// created directly in D1 (`enise-users`); existing Appwrite sessions
// keep working because non-D1 cookies return null here and the caller
// proxies the request to Go/Appwrite unchanged. Passwords are hashed
// with PBKDF2-HMAC-SHA256 via WebCrypto; session tokens are opaque
// (`d1_` + base64url) and only their SHA-256 hash is stored.
// Mirrors the Go contract in backend/internal/api/auth.go (French
// messages, payload shapes) and the Worker guard patterns in
// worker/favorites.js (CSRF guard, fail-closed limiter, capped body).

export const PBKDF2_ITERATIONS = 600000;

const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const MAX_AUTH_BODY_BYTES = 8 * 1024;
const MIN_PASSWORD_BYTES = 12;
const MAX_PASSWORD_BYTES = 256;
const MAX_EMAIL_BYTES = 320;
const SALT_BYTES = 16;
const DERIVED_BYTES = 32;
const TOKEN_BYTES = 32;
const MAX_STORED_ITERATIONS = 5000000;

const PROMOTIONS = ['3A', '4A', '5A', 'Alumni', 'Staff'];
const FILIERES = ['GM', 'GC', 'GP', 'Autre'];

const TAURI_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

const UNAVAILABLE_MESSAGE = 'Le service de compte est indisponible.';
const NOT_CONFIGURED_MESSAGE = 'Service de compte non configuré.';
const UNREADABLE_MESSAGE = 'Requête illisible.';
const GENERIC_CREDENTIALS_MESSAGE = 'Email ou mot de passe incorrect.';
const D1_SECRET_RE = /^d1_[A-Za-z0-9_-]{20,}$/;

const SQL_SELECT_USER_BY_EMAIL =
  'SELECT id,email,name,email_verified,password_hash,must_reset_password,last_seen_at,created_at,updated_at FROM users WHERE email=? LIMIT 1';
const SQL_SELECT_USER_BY_ID =
  'SELECT id,email,name,email_verified,password_hash,must_reset_password,last_seen_at,created_at,updated_at FROM users WHERE id=? LIMIT 1';
const SQL_SELECT_PROFILE_BY_USER =
  'SELECT id,user_id,display_name,promotion,filiere,bio,email_verified,last_seen_at,created_at,updated_at FROM profiles WHERE user_id=? LIMIT 1';
const SQL_INSERT_USER =
  'INSERT INTO users (id,email,name,email_verified,password_hash,must_reset_password) VALUES (?,?,?,?,?,?)';
const SQL_INSERT_PROFILE =
  'INSERT INTO profiles (id,user_id,display_name,promotion,filiere,bio) VALUES (?,?,?,?,?,?)';
const SQL_UPSERT_PROFILE =
  'INSERT INTO profiles (id,user_id,display_name,promotion,filiere,bio) VALUES (?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET display_name=excluded.display_name,promotion=excluded.promotion,filiere=excluded.filiere,bio=excluded.bio';
const SQL_UPDATE_USER_NAME = 'UPDATE users SET name=? WHERE id=?';
const SQL_UPDATE_PASSWORD = 'UPDATE users SET password_hash=?,must_reset_password=0 WHERE id=?';
const SQL_TOUCH_USER = 'UPDATE users SET last_seen_at=? WHERE id=?';
const SQL_INSERT_SESSION =
  'INSERT INTO sessions (id,token_hash,user_id,created_at,expires_at,restricted) VALUES (?,?,?,?,?,?)';
const SQL_SELECT_SESSION_BY_HASH =
  'SELECT id,token_hash,user_id,created_at,expires_at,restricted FROM sessions WHERE token_hash=? AND expires_at>? LIMIT 1';
const SQL_DELETE_SESSION_BY_HASH = 'DELETE FROM sessions WHERE token_hash=?';
const SQL_DELETE_ALL_SESSIONS = 'DELETE FROM sessions WHERE user_id=?';

/** Expected, safe-to-echo failures. Only instances cross to the client. */
export class AuthHttpError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.name = 'AuthHttpError';
    this.status = status;
    this.headers = headers;
  }
}

/**
 * Serves /api/auth/{signup,login,logout,profile,password,session} from
 * D1 when enabled, otherwise returns null so the caller can fall back
 * to the Go proxy. Always returns null for /api/auth/{verify,recover}
 * (email flows stay on Go/Appwrite), for unknown auth subpaths, for
 * method mismatches (the caller asserts methods on the proxied path),
 * and for non-D1 session cookies on session/profile/password/logout.
 */
export async function handleAuthRequest(request, env, deps = {}) {
  const pathname = requestPathname(request);
  if (!pathname || !pathname.startsWith('/api/auth/')) return null;
  if (!env?.USER_DB || env.USER_DB_AUTH_ENABLED !== '1') return null;
  if (pathname === '/api/auth/verify' || pathname === '/api/auth/recover') return null;

  const route = pathname.slice('/api/auth/'.length);
  const known = ['session', 'signup', 'login', 'logout', 'profile', 'password'];
  if (!known.includes(route)) return null;

  const method = String(request?.method || '').toUpperCase();
  if (route === 'session' ? method !== 'GET' : method !== 'POST') return null;

  const db = env.USER_DB;
  const iterations = resolveIterations(deps);
  const randomId = typeof deps?.randomId === 'function' ? deps.randomId : () => crypto.randomUUID();
  // deps.rateLimiter wins when present (even null); otherwise the binding.
  const rateLimiter =
    deps && Object.prototype.hasOwnProperty.call(deps, 'rateLimiter')
      ? deps.rateLimiter
      : env?.AUTH_LIMITER;
  const ctx = { env, db, iterations, randomId, rateLimiter, pathname };

  try {
    if (route === 'session') return await handleSession(request, ctx);
    if (route === 'signup') return await handleSignup(request, ctx);
    if (route === 'login') return await handleLogin(request, ctx);
    if (route === 'logout') return await handleLogout(request, ctx);
    if (route === 'profile') return await handleProfile(request, ctx);
    return await handlePassword(request, ctx);
  } catch (error) {
    if (error instanceof AuthHttpError) {
      return errorResponse(error.status, error.message, error.headers);
    }
    console.error('auth:unhandled', error?.name, pathname);
    return errorResponse(503, UNAVAILABLE_MESSAGE);
  }
}

// ---------------------------------------------------------------------------
// Password hashing (PBKDF2-HMAC-SHA256)
// ---------------------------------------------------------------------------

function resolveIterations(deps) {
  const fallback = PBKDF2_ITERATIONS;
  if (typeof deps === 'number') return sanitizeIterations(deps, fallback);
  const value = deps?.pbkdf2Iterations;
  return value === undefined ? fallback : sanitizeIterations(value, fallback);
}

function sanitizeIterations(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  // Clamp the deps override (tests only) to the stored-hash ceiling.
  return Math.min(MAX_STORED_ITERATIONS, Math.max(1, Math.floor(number)));
}

/**
 * Hashes a password as `pbkdf2-sha256$<iterations>$<saltB64>$<hashB64>`
 * (standard base64). `deps.pbkdf2Iterations` overrides the production
 * 600,000 iterations for tests only.
 */
export async function hashPassword(password, deps) {
  const iterations = resolveIterations(deps);
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const derived = await deriveBits(String(password ?? ''), salt, iterations);
  return `pbkdf2-sha256$${iterations}$${bytesToBase64(salt)}$${bytesToBase64(derived)}`;
}

/**
 * Verifies a password against a stored hash produced by hashPassword().
 * Derives with the stored parameters, then constant-time compares.
 * Malformed stored values simply return false.
 */
export async function verifyPassword(password, stored) {
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;
  const derived = await deriveBits(String(password ?? ''), parsed.salt, parsed.iterations);
  return constantTimeEqual(derived, parsed.hash);
}

function parseStoredHash(stored) {
  if (typeof stored !== 'string') return null;
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return null;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_STORED_ITERATIONS) {
    return null;
  }
  let salt;
  let hash;
  try {
    salt = base64ToBytes(parts[2]);
    hash = base64ToBytes(parts[3]);
  } catch {
    return null;
  }
  if (!salt || salt.byteLength < 8 || salt.byteLength > 64) return null;
  if (!hash || hash.byteLength !== DERIVED_BYTES) return null;
  return { iterations, salt, hash };
}

// Remote workerd rejects PBKDF2 above 100000 iterations per deriveBits
// call ("iteration counts above 100000 are not supported", verified live
// 2026-12-13; local workerd accepts 600000). Derive in <=100000-iteration
// rounds chained by feeding each round's output as the next round's key
// material: the same PBKDF2 primitive, the same total work factor
// (600000 by default), and stored hashes stay verifiable everywhere.
const PBKDF2_CHUNK_ITERATIONS = 100000;

async function deriveBits(password, salt, iterations) {
  let material = new TextEncoder().encode(String(password ?? ''));
  let derived = null;
  for (let remaining = iterations; remaining > 0; remaining -= PBKDF2_CHUNK_ITERATIONS) {
    const key = await crypto.subtle.importKey('raw', material, 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: Math.min(PBKDF2_CHUNK_ITERATIONS, remaining) },
      key,
      DERIVED_BYTES * 8,
    );
    derived = new Uint8Array(bits);
    material = derived;
  }
  return derived;
}

function constantTimeEqual(a, b) {
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * A fixed dummy stored hash (16 zero salt bytes, 32 zero hash bytes)
 * built with the effective iteration count. Unknown-email logins run
 * one real derive+compare against it so the response time does not
 * reveal whether the account exists.
 */
function dummyStoredHash(iterations) {
  const salt = bytesToBase64(new Uint8Array(SALT_BYTES));
  const hash = bytesToBase64(new Uint8Array(DERIVED_BYTES));
  return `pbkdf2-sha256$${iterations}$${salt}$${hash}`;
}

// ---------------------------------------------------------------------------
// Session tokens
// ---------------------------------------------------------------------------

/** Hex SHA-256 of the full cookie value (`d1_<token>`), as stored. */
export async function hashSessionToken(secret) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(secret)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Formats a Date as SQLite CURRENT_TIMESTAMP text ('YYYY-MM-DD HH:MM:SS'
 * UTC) — the single format used for sessions.created_at/expires_at so
 * string compares and the scheduled purge stay consistent.
 */
export function toSqliteTime(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Mints a session and returns the cookie value (`d1_<token>`).
 * `restricted: 1` sessions are must-reset-only: auth routes accept
 * them (session GET, password POST) but resolveD1SessionUserId and
 * profile edits do not.
 */
async function createSession(db, userId, randomId, { restricted = 0 } = {}) {
  const cookieValue = `d1_${randomToken()}`;
  const tokenHash = await hashSessionToken(cookieValue);
  const now = new Date();
  const createdAt = toSqliteTime(now);
  const expiresAt = toSqliteTime(new Date(now.getTime() + SESSION_MAX_AGE_SECONDS * 1000));
  await db
    .prepare(SQL_INSERT_SESSION)
    .bind(String(randomId()), tokenHash, userId, createdAt, expiresAt, restricted ? 1 : 0)
    .run();
  return cookieValue;
}

/** Resolves the session row for a D1 secret, or null (invalid/expired). */
async function resolveSessionRow(db, secret) {
  if (!db || typeof secret !== 'string' || !D1_SECRET_RE.test(secret)) return null;
  const tokenHash = await hashSessionToken(secret);
  const nowSqlite = toSqliteTime(new Date());
  const row = await db
    .prepare(SQL_SELECT_SESSION_BY_HASH)
    .bind(tokenHash, nowSqlite)
    .first();
  if (!row || !row.user_id) return null;
  // expires_at is stored in the same SQLite format, so the bound
  // string compare in SQL (and this re-check) is exact.
  if (!(String(row.expires_at || '') > nowSqlite)) return null;
  return row;
}

/**
 * Resolves a D1 session cookie value to its user_id, or null when the
 * secret is malformed, unknown, expired, or restricted (must-reset
 * sessions unlock nothing outside the auth routes). Used by the
 * favorites and recommendations handlers so D1 sessions work without
 * Appwrite.
 */
export async function resolveD1SessionUserId(db, secret) {
  const row = await resolveSessionRow(db, secret);
  if (!row || Number(row.restricted || 0) === 1) return null;
  return String(row.user_id);
}

/**
 * Resolves the request's D1 session for the auth routes themselves:
 * {userId, restricted, userRow, profileRow, sessionRow} or null when
 * there is no single valid D1 cookie (callers handle the duplicate /
 * non-D1 fallbacks before calling). Restricted sessions resolve here
 * so session GET and password POST can act on them.
 */
export async function resolveAuthSession(request, db) {
  // Accept either a D1 binding or an env carrying one as USER_DB.
  const database = db && typeof db.prepare === 'function' ? db : db?.USER_DB;
  const info = sessionCookieInfo(request);
  if (info.count !== 1 || !info.first.startsWith('d1_')) return null;
  const row = await resolveSessionRow(database, info.first);
  if (!row) return null;
  const userRow = await getUserById(database, String(row.user_id));
  if (!userRow) return null;
  const profileRow = await getProfileByUserId(database, String(userRow.id));
  return {
    userId: String(userRow.id),
    restricted: Number(row.restricted || 0) === 1,
    userRow,
    profileRow,
    sessionRow: row,
  };
}

// ---------------------------------------------------------------------------
// Row helpers / public shapes (mirror Go publicUser/publicProfile)
// ---------------------------------------------------------------------------

/** Fetches one users row by id, or null. */
export async function getUserById(db, userId) {
  if (!db || !userId) return null;
  const row = await db.prepare(SQL_SELECT_USER_BY_ID).bind(userId).first();
  return row || null;
}

async function getUserByEmail(db, email) {
  const row = await db.prepare(SQL_SELECT_USER_BY_EMAIL).bind(email).first();
  return row || null;
}

async function getProfileByUserId(db, userId) {
  const row = await db.prepare(SQL_SELECT_PROFILE_BY_USER).bind(userId).first();
  return row || null;
}

/** Mirrors Go publicUser: {id,email,name,emailVerification}. */
export function publicUser(row) {
  if (!row) return null;
  return {
    id: String(row.id ?? ''),
    email: String(row.email ?? ''),
    name: String(row.name ?? ''),
    emailVerification: !!row.email_verified,
  };
}

/** Mirrors Go publicProfile, or null when there is no profile row. */
export function publicProfile(row) {
  if (!row) return null;
  return {
    displayName: String(row.display_name ?? ''),
    promotion: String(row.promotion ?? ''),
    filiere: String(row.filiere ?? ''),
    bio: String(row.bio ?? ''),
    emailVerified: !!row.email_verified,
  };
}

function writeAuthState(userRow, profileRow, { mustReset = false } = {}) {
  const payload = {
    configured: true,
    authenticated: !!userRow,
    user: publicUser(userRow),
    profile: publicProfile(profileRow),
    profileTable: true,
    // Additive marker (the Go payload has no such field): tells the
    // frontend this session lives in D1, not Appwrite, so account
    // storage goes through the Worker conversations API.
    storage: 'd1',
  };
  // Restricted (must-reset) sessions only: full sessions keep the Go
  // shape byte-identical by omitting the field entirely.
  if (mustReset) payload.mustReset = true;
  return payload;
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleSignup(request, ctx) {
  const csrf = csrfGuardResponse(request, ctx);
  if (csrf) return csrf;
  const limited = await checkRateLimit(request, ctx, { failClosed: true, keyPrefix: 'auth' });
  if (limited) return limited;

  const body = await readJsonBody(request);
  const { email, error: emailError } = normalizeEmail(body.email);
  if (emailError) throw httpError(400, emailError);
  const passwordIssue = validatePassword(body.password, body.confirm);
  if (passwordIssue) throw httpError(400, passwordIssue);
  const name = clip(body.name, 128);
  if (name === '') throw httpError(400, 'Indique un prénom ou un nom.');
  const promotion = defaultChoice(body.promotion, PROMOTIONS);
  const filiere = defaultChoice(body.filiere, FILIERES);
  if (!PROMOTIONS.includes(promotion) || !FILIERES.includes(filiere)) {
    throw httpError(400, 'Promotion ou filière inconnue.');
  }
  const bio = clip(body.bio, 280);

  const userId = String(ctx.randomId());
  const passwordHash = await hashPassword(body.password, { pbkdf2Iterations: ctx.iterations });

  // Coexistence note: an address that exists only in Appwrite Auth is
  // unknown to D1, so signup here creates a fresh D1 account with that
  // email. The two identities stay separate until an operator merges
  // them; the Appwrite account itself is untouched.
  try {
    await ctx.db
      .prepare(SQL_INSERT_USER)
      .bind(userId, email, name, 0, passwordHash, 0)
      .run();
  } catch (error) {
    if (/unique|constraint/i.test(String(error?.message || error || ''))) {
      throw httpError(409, 'Un compte existe déjà avec cet email.');
    }
    throw httpError(503, UNAVAILABLE_MESSAGE);
  }

  try {
    await ctx.db
      .prepare(SQL_INSERT_PROFILE)
      .bind(String(ctx.randomId()), userId, name, promotion, filiere, bio)
      .run();
  } catch {
    throw httpError(503, UNAVAILABLE_MESSAGE);
  }

  const cookieValue = await createSession(ctx.db, userId, ctx.randomId);
  const userRow = { id: userId, email, name, email_verified: 0 };
  const profileRow = {
    display_name: name,
    promotion,
    filiere,
    bio,
    email_verified: 0,
  };
  return jsonResponse(
    {
      ok: true,
      user: publicUser(userRow),
      profile: publicProfile(profileRow),
      verification: 'skipped',
      notice: 'Compte créé.',
    },
    { status: 201, headers: { 'Set-Cookie': sessionCookieValue(request, cookieValue) } },
  );
}

async function handleLogin(request, ctx) {
  const csrf = csrfGuardResponse(request, ctx);
  if (csrf) return csrf;
  const limited = await checkRateLimit(request, ctx, { failClosed: true, keyPrefix: 'auth' });
  if (limited) return limited;

  const body = await readJsonBody(request);
  const { email, error: emailError } = normalizeEmail(body.email);
  if (emailError) throw httpError(400, emailError);
  const password = asString(body.password);
  if (password === '' || byteLength(password) > MAX_PASSWORD_BYTES) {
    throw httpError(400, GENERIC_CREDENTIALS_MESSAGE);
  }

  const user = await getUserByEmail(ctx.db, email);
  if (!user || !user.password_hash) {
    // Timing softening: spend one derivation before the generic 401.
    await verifyPassword(password, dummyStoredHash(ctx.iterations));
    throw httpError(401, GENERIC_CREDENTIALS_MESSAGE);
  }
  const verified = await verifyPassword(password, user.password_hash);
  if (!verified) throw httpError(401, GENERIC_CREDENTIALS_MESSAGE);
  // Only a caller who proved the current password learns the account
  // must reset. They still get a session — but restricted: it reaches
  // session GET and the password-change UI, nothing else. The 403
  // makes the frontend surface the error while the browser keeps the
  // cookie, so the next session refresh lands on the profile screen.
  const mustReset = Number(user.must_reset_password) === 1;
  const cookieValue = await createSession(ctx.db, String(user.id), ctx.randomId, {
    restricted: mustReset ? 1 : 0,
  });
  const cookieHeaders = { 'Set-Cookie': sessionCookieValue(request, cookieValue) };
  if (mustReset) {
    return jsonResponse(
      { error: 'Réinitialise ton mot de passe pour continuer.', mustReset: true },
      { status: 403, headers: cookieHeaders },
    );
  }
  const profile = await getProfileByUserId(ctx.db, String(user.id));
  return jsonResponse(writeAuthState(user, profile), { headers: cookieHeaders });
}

/** Parses a stored DB timestamp (SQLite or ISO text) to epoch ms. */
function parseDbTime(value) {
  if (typeof value !== 'string' || value === '') return NaN;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    return Date.parse(`${trimmed.replace(' ', 'T')}Z`);
  }
  return Date.parse(trimmed);
}

async function handleSession(request, ctx) {
  const info = sessionCookieInfo(request);
  if (!info.anyD1) return null;

  const clearHeaders = { 'Set-Cookie': clearSessionCookieValue(request) };
  // Duplicate D1 cookies are an invalid session (favorites pattern):
  // anonymous shape + clear, resolved without touching the DB.
  if (info.count > 1) {
    return jsonResponse(writeAuthState(null, null), { headers: clearHeaders });
  }

  const limited = await checkRateLimit(request, ctx, {
    failClosed: false,
    keyPrefix: 'auth-session',
  });
  if (limited) return limited;

  const auth = await resolveAuthSession(request, ctx.db);
  if (!auth) {
    return jsonResponse(writeAuthState(null, null), { headers: clearHeaders });
  }
  // Touch last_seen_at at most hourly: session GETs are frequent and
  // the column only feeds "recently active" displays.
  const now = new Date();
  const lastSeenMs = parseDbTime(auth.userRow.last_seen_at);
  if (!Number.isFinite(lastSeenMs) || now.getTime() - lastSeenMs > 3600_000) {
    try {
      await ctx.db
        .prepare(SQL_TOUCH_USER)
        .bind(toSqliteTime(now), String(auth.userRow.id))
        .run();
    } catch {
      // Best-effort: a failed touch never fails the session read.
    }
  }
  return jsonResponse(writeAuthState(auth.userRow, auth.profileRow, { mustReset: auth.restricted }));
}

async function handleLogout(request, ctx) {
  const info = sessionCookieInfo(request);
  if (!info.anyD1) return null;

  const cleared = () =>
    jsonResponse(
      { ok: true, authenticated: false },
      { headers: { 'Set-Cookie': clearSessionCookieValue(request) } },
    );
  // Duplicate D1 cookies: ambiguous which session to delete — the
  // browser drops the cookie either way, so just clear and succeed.
  if (info.count > 1) return cleared();

  // Logout has no body to guard (Go reads none) and never fails closed:
  // the limiter applies only when present and reachable.
  const limited = await checkRateLimit(request, ctx, { failClosed: false, keyPrefix: 'auth' });
  if (limited) return limited;

  const secret = info.first;
  if (D1_SECRET_RE.test(secret)) {
    try {
      const tokenHash = await hashSessionToken(secret);
      await ctx.db.prepare(SQL_DELETE_SESSION_BY_HASH).bind(tokenHash).run();
    } catch (error) {
      console.error('auth:unhandled', error?.name, ctx.pathname);
    }
  }
  return cleared();
}

async function handleProfile(request, ctx) {
  const info = sessionCookieInfo(request);
  if (!info.anyD1) return null;

  const unauthorized = () =>
    httpError(401, 'Connecte-toi pour modifier ton profil.', {
      'Set-Cookie': clearSessionCookieValue(request),
    });
  // Duplicate D1 cookies are an invalid session, before any guard.
  if (info.count > 1) throw unauthorized();

  const csrf = csrfGuardResponse(request, ctx);
  if (csrf) return csrf;
  const limited = await checkRateLimit(request, ctx, { failClosed: true, keyPrefix: 'auth' });
  if (limited) return limited;

  const auth = await resolveAuthSession(request, ctx.db);
  if (!auth) throw unauthorized();
  // A restricted session may only change the password (below), never
  // the profile. The cookie stays: the session is valid, just limited.
  if (auth.restricted) {
    throw httpError(403, 'Réinitialise ton mot de passe avant de modifier ton profil.');
  }
  const user = auth.userRow;

  const body = await readJsonBody(request);
  const promotionInput = asString(body.promotion);
  if (promotionInput !== '' && !PROMOTIONS.includes(promotionInput)) {
    throw httpError(400, 'Promotion inconnue.');
  }
  const filiereInput = asString(body.filiere);
  if (filiereInput !== '' && !FILIERES.includes(filiereInput)) {
    throw httpError(400, 'Filière inconnue.');
  }

  const name = clip(body.name, 128);
  // Bio is always overwritten (Go semantics): an empty bio clears it.
  const bio = clip(body.bio, 280);
  const existing = auth.profileRow;
  const promotion =
    promotionInput !== '' ? promotionInput : existing?.promotion || PROMOTIONS[0];
  const filiere = filiereInput !== '' ? filiereInput : existing?.filiere || FILIERES[0];
  const displayName =
    name !== '' ? name : existing ? String(existing.display_name ?? '') : String(user.name ?? '');

  await ctx.db
    .prepare(SQL_UPSERT_PROFILE)
    .bind(String(ctx.randomId()), String(user.id), displayName, promotion, filiere, bio)
    .run();

  const userRow = { ...user };
  if (name !== '') {
    await ctx.db.prepare(SQL_UPDATE_USER_NAME).bind(name, String(user.id)).run();
    userRow.name = name;
  }

  const profile =
    (await getProfileByUserId(ctx.db, String(user.id))) || {
      display_name: displayName,
      promotion,
      filiere,
      bio,
      email_verified: existing?.email_verified ?? 0,
    };
  return jsonResponse({
    ok: true,
    user: publicUser(userRow),
    profile: publicProfile(profile),
    notice: 'Profil mis à jour.',
  });
}

async function handlePassword(request, ctx) {
  const info = sessionCookieInfo(request);
  if (!info.anyD1) return null;

  const unauthorized = () =>
    httpError(401, 'Connecte-toi pour changer le mot de passe.', {
      'Set-Cookie': clearSessionCookieValue(request),
    });
  // Duplicate D1 cookies are an invalid session, before any guard.
  if (info.count > 1) throw unauthorized();

  const csrf = csrfGuardResponse(request, ctx);
  if (csrf) return csrf;
  const limited = await checkRateLimit(request, ctx, { failClosed: true, keyPrefix: 'auth' });
  if (limited) return limited;

  // Restricted sessions are accepted here — rotating the password is
  // exactly what they exist for (and it clears must_reset_password).
  const auth = await resolveAuthSession(request, ctx.db);
  if (!auth) throw unauthorized();
  const user = auth.userRow;

  const body = await readJsonBody(request);
  // Go authBody fields: {current, next, confirm}.
  const next = asString(body.next);
  const issue = validatePassword(next, asString(body.confirm));
  if (issue) throw httpError(400, issue);

  // The Go handler delegates to Appwrite UpdatePassword, whose
  // authFail() French message depends on the Appwrite error. The
  // Worker verifies locally, so a wrong current password gets this
  // explicit message instead.
  const current = asString(body.current);
  let verified = false;
  if (user.password_hash) {
    verified = await verifyPassword(current, user.password_hash);
  } else {
    await verifyPassword(current, dummyStoredHash(ctx.iterations));
  }
  if (!verified) throw httpError(401, 'Mot de passe actuel incorrect.');

  const passwordHash = await hashPassword(next, { pbkdf2Iterations: ctx.iterations });
  await ctx.db.prepare(SQL_UPDATE_PASSWORD).bind(passwordHash, String(user.id)).run();
  // Rotate on every password change: ALL sessions for the user die
  // (including the current one, restricted or not), then a fresh full
  // session is minted and returned in Set-Cookie. The old token stops
  // resolving immediately.
  await ctx.db.prepare(SQL_DELETE_ALL_SESSIONS).bind(String(user.id)).run();
  const cookieValue = await createSession(ctx.db, String(user.id), ctx.randomId, {
    restricted: 0,
  });
  return jsonResponse(
    { ok: true, notice: 'Mot de passe mis à jour.' },
    { headers: { 'Set-Cookie': sessionCookieValue(request, cookieValue) } },
  );
}

// ---------------------------------------------------------------------------
// Guards, body, cookies (mirrors worker/favorites.js)
// ---------------------------------------------------------------------------

/**
 * CSRF pre-flight for body routes (signup/login/profile/password):
 * JSON content type, then a same-origin / Tauri / allow-listed Origin.
 * Logout is exempt: it carries no body (Go reads none either).
 */
function csrfGuardResponse(request, ctx) {
  const contentType = getHeader(request, 'Content-Type')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (contentType !== 'application/json') {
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
 * Rate limiting before any body parse. Fail-closed routes (every POST
 * except logout) answer 503 without the limiter; optional routes
 * (session GET, logout) proceed without one. A throwing limiter is
 * treated like a missing one; `success !== true` is always a 429.
 */
async function checkRateLimit(request, ctx, { failClosed, keyPrefix }) {
  const rateLimiter = ctx.rateLimiter;
  if (!rateLimiter || typeof rateLimiter.limit !== 'function') {
    return failClosed ? errorResponse(503, NOT_CONFIGURED_MESSAGE) : null;
  }

  let result;
  try {
    result = await rateLimiter.limit({ key: `${keyPrefix}:${clientIp(request)}` });
  } catch (error) {
    console.error('auth:unhandled', error?.name, ctx.pathname);
    return failClosed ? errorResponse(503, NOT_CONFIGURED_MESSAGE) : null;
  }
  if (!result || result.success !== true) {
    return errorResponse(429, 'Trop de tentatives. Réessaie dans une minute.', {
      'Retry-After': '60',
    });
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

/** Reads at most 8 KiB from the request body, then parses a JSON object. */
async function readJsonBody(request) {
  const declaredLength = getHeader(request, 'Content-Length').trim();
  if (declaredLength !== '') {
    const declared = Number(declaredLength);
    if (Number.isFinite(declared) && declared > MAX_AUTH_BODY_BYTES) {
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
        if (total > MAX_AUTH_BODY_BYTES) throw httpError(400, UNREADABLE_MESSAGE);
        chunks.push(value);
      }
    } catch (error) {
      try {
        await reader.cancel();
      } catch {
        // Stream already closed: nothing to cancel.
      }
      if (error instanceof AuthHttpError) throw error;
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
    if (byteLength(text) > MAX_AUTH_BODY_BYTES) {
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

function isSecureRequest(request) {
  try {
    return new URL(request?.url).protocol === 'https:';
  } catch {
    return false;
  }
}

function sessionCookieValue(request, cookieValue) {
  return `enise_session=${cookieValue}; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax${isSecureRequest(request) ? '; Secure' : ''}`;
}

function clearSessionCookieValue(request) {
  return `enise_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${isSecureRequest(request) ? '; Secure' : ''}`;
}

/** All enise_session cookie values in order (quotes stripped). */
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

/** How many enise_session cookies the request carries (favorites pattern). */
function countSessionCookies(request) {
  return sessionCookieValues(request).length;
}

/**
 * Cookie snapshot for the D1 routes. Duplicate decision: count > 1 is
 * only an invalid D1 session when at least one value starts with
 * `d1_`; purely Appwrite duplicates keep falling through to Go
 * (return null) because this Worker must not hijack Appwrite flows.
 */
function sessionCookieInfo(request) {
  const values = sessionCookieValues(request);
  return {
    values,
    count: countSessionCookies(request),
    first: values[0] || '',
    anyD1: values.some((value) => value.startsWith('d1_')),
  };
}

// ---------------------------------------------------------------------------
// Validation helpers (mirror backend/internal/api/auth.go)
// ---------------------------------------------------------------------------

function byteLength(value) {
  return new TextEncoder().encode(value).byteLength;
}

/** Mirrors Go normalizeEmail. Returns {email} or {error} (French). */
export function normalizeEmail(value) {
  const email = trimGoSpace(String(value ?? '')).toLowerCase();
  if (email === '') return { email: '', error: 'Indique une adresse email.' };
  if (byteLength(email) > MAX_EMAIL_BYTES || /[ \t\r\n]/.test(email)) {
    return { email: '', error: 'Adresse email incomplète.' };
  }
  const at = email.lastIndexOf('@');
  if (at < 1 || at > email.length - 4 || email.slice(0, at).includes('@')) {
    return { email: '', error: 'Adresse email incomplète.' };
  }
  const domain = email.slice(at + 1);
  if (!domain.includes('.') || domain.startsWith('.') || domain.endsWith('.')) {
    return { email: '', error: 'Adresse email incomplète.' };
  }
  return { email, error: '' };
}

/** Mirrors Go validatePassword. Lengths are byte lengths, as in Go. */
export function validatePassword(password, confirm) {
  const value = asString(password);
  const confirmation = asString(confirm);
  const length = byteLength(value);
  if (length < MIN_PASSWORD_BYTES) {
    return 'Mot de passe trop court : 12 caractères minimum.';
  }
  if (length > MAX_PASSWORD_BYTES) {
    return 'Mot de passe trop long : 256 caractères maximum.';
  }
  if (confirmation !== '' && value !== confirmation) {
    return 'Les deux mots de passe diffèrent.';
  }
  if (confirmation === '') {
    return 'Confirme le mot de passe.';
  }
  return '';
}

function defaultChoice(value, choices) {
  const trimmed = trimGoSpace(asString(value));
  return trimmed === '' ? choices[0] : trimmed;
}

/**
 * Go strings.TrimSpace set (Unicode White_Space; JS trim() misses
 * U+0085, and includes U+FEFF which Go keeps — excluded here on purpose).
 */
function trimGoSpace(value) {
  return String(value ?? '')
    .replace(/^[\t\n\v\f\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/, '')
    .replace(/[\t\n\v\f\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+$/, '');
}

/** Mirrors Go clipText: TrimSpace, then at most max runes. */
function clip(value, maxChars) {
  const trimmed = trimGoSpace(asString(value));
  const runes = [...trimmed];
  return runes.length <= maxChars ? trimmed : runes.slice(0, maxChars).join('');
}

function asString(value) {
  return typeof value === 'string' ? value : '';
}

function httpError(status, message, headers) {
  return new AuthHttpError(status, message, headers);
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

function requestPathname(request) {
  try {
    return new URL(request?.url).pathname;
  } catch {
    const raw = String(request?.url || '');
    return raw.startsWith('/') ? raw.split('?')[0] : '';
  }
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
