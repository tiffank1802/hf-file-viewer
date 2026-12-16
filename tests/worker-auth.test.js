import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';
import {
  PBKDF2_ITERATIONS,
  handleAuthRequest,
  hashPassword,
  resolveD1SessionUserId,
  validatePassword,
  verifyPassword,
} from '../worker/auth.js';
import { handleFavoritesRequest } from '../worker/favorites.js';

const PASSWORD = 'correct-horse-12';
const NEW_PASSWORD = 'brand-new-pass-34';

// Minimal in-memory D1 fake over users/profiles/sessions/favorites:
// prepare(sql).bind(...params).all()/first()/run() dispatching on the
// SQL shapes worker/auth.js and worker/favorites.js emit.
class FakeD1Statement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.params = [];
  }

  bind(...params) {
    this.params = params;
    return this;
  }

  async all() {
    return { success: true, results: this.db.selectRows(this.sql, this.params), meta: {} };
  }

  async first() {
    return this.db.selectRows(this.sql, this.params)[0] ?? null;
  }

  async run() {
    return this.db.execute(this.sql, this.params);
  }
}

class FakeD1Database {
  constructor() {
    this.users = [];
    this.profiles = [];
    this.sessions = [];
    this.favorites = [];
    this.recoEvents = [];
    this.log = [];
    this.counter = 0;
  }

  nowSqlite() {
    return new Date().toISOString().slice(0, 19).replace('T', ' ');
  }

  stamp() {
    this.counter += 1;
    return `2026-01-01T00:00:${String(this.counter).padStart(2, '0')}.000Z`;
  }

  prepare(sql) {
    this.log.push(sql);
    return new FakeD1Statement(this, sql);
  }

  selectRows(sql, params) {
    const normalized = sql.toUpperCase();
    if (!normalized.startsWith('SELECT')) throw new Error(`Unexpected SELECT: ${sql}`);

    if (normalized.includes('FROM USERS') && normalized.includes('WHERE EMAIL')) {
      const row = this.users.find((entry) => entry.email === params[0]);
      return row ? [{ ...row }] : [];
    }
    if (normalized.includes('FROM USERS') && normalized.includes('WHERE ID')) {
      const row = this.users.find((entry) => entry.id === params[0]);
      return row ? [{ ...row }] : [];
    }
    if (normalized.includes('FROM PROFILES') && normalized.includes('WHERE USER_ID')) {
      const row = this.profiles.find((entry) => entry.user_id === params[0]);
      return row ? [{ ...row }] : [];
    }
    if (normalized.includes('FROM SESSIONS') && normalized.includes('WHERE TOKEN_HASH')) {
      // params[1] is the bound JS-generated now (SQLite format) when
      // the SELECT carries the expires_at>? guard (worker/auth.js).
      const row = this.sessions.find(
        (entry) =>
          entry.token_hash === params[0] &&
          (params[1] === undefined || entry.expires_at > params[1]),
      );
      return row ? [{ ...row }] : [];
    }
    if (normalized.includes('FROM FAVORITES')) {
      if (normalized.includes('ORDER BY CREATED_AT')) {
        const [userId] = params;
        return this.favorites
          .filter((row) => row.user_id === userId)
          .sort((a, b) => {
            if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
            return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
          })
          .slice(0, 100)
          .map((row) => ({ ...row }));
      }
      if (normalized.includes('PATH_KEY')) {
        const [userId, pathKey] = params;
        const row = this.favorites.find(
          (entry) => entry.user_id === userId && entry.path_key === pathKey,
        );
        return row ? [{ ...row }] : [];
      }
    }
    throw new Error(`Unhandled SELECT: ${sql}`);
  }

  execute(sql, params) {
    const normalized = sql.toUpperCase();

    if (normalized.startsWith('INSERT INTO USERS')) {
      const [id, email, name, emailVerified, passwordHash, mustReset] = params;
      if (this.users.some((row) => row.email === email)) {
        throw new Error('UNIQUE constraint failed: users.email');
      }
      if (this.users.some((row) => row.id === id)) {
        throw new Error('UNIQUE constraint failed: users.id');
      }
      const stamp = this.stamp();
      this.users.push({
        id,
        email,
        name,
        email_verified: emailVerified,
        password_hash: passwordHash,
        must_reset_password: mustReset,
        last_seen_at: null,
        created_at: stamp,
        updated_at: stamp,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.startsWith('INSERT INTO PROFILES')) {
      const [id, userId, displayName, promotion, filiere, bio] = params;
      const existing = this.profiles.find((row) => row.user_id === userId);
      if (normalized.includes('ON CONFLICT')) {
        if (existing) {
          existing.display_name = displayName;
          existing.promotion = promotion;
          existing.filiere = filiere;
          existing.bio = bio;
          return { success: true, meta: { changes: 1 } };
        }
      } else if (existing) {
        throw new Error('UNIQUE constraint failed: profiles.user_id');
      }
      if (this.profiles.some((row) => row.id === id)) {
        throw new Error('UNIQUE constraint failed: profiles.id');
      }
      const stamp = this.stamp();
      this.profiles.push({
        id,
        user_id: userId,
        display_name: displayName,
        promotion,
        filiere,
        bio,
        email_verified: 0,
        last_seen_at: null,
        created_at: stamp,
        updated_at: stamp,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.startsWith('INSERT INTO SESSIONS')) {
      // Column order mirrors SQL_INSERT_SESSION in worker/auth.js:
      // (id, token_hash, user_id, created_at, expires_at, restricted).
      const [id, tokenHash, userId, createdAt, expiresAt, restricted] = params;
      if (this.sessions.some((row) => row.token_hash === tokenHash)) {
        throw new Error('UNIQUE constraint failed: sessions.token_hash');
      }
      if (this.sessions.some((row) => row.id === id)) {
        throw new Error('UNIQUE constraint failed: sessions.id');
      }
      this.sessions.push({
        id,
        token_hash: tokenHash,
        user_id: userId,
        created_at: createdAt,
        expires_at: expiresAt,
        restricted: restricted ?? 0,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.startsWith('INSERT INTO FAVORITES')) {
      const [id, userId, filePath, pathKey, kind, title, note] = params;
      if (this.favorites.some((row) => row.user_id === userId && row.path_key === pathKey)) {
        throw new Error('UNIQUE constraint failed: favorites.user_id, favorites.path_key');
      }
      if (this.favorites.some((row) => row.id === id)) {
        throw new Error('UNIQUE constraint failed: favorites.id');
      }
      const stamp = this.stamp();
      this.favorites.push({
        id,
        user_id: userId,
        file_path: filePath,
        path_key: pathKey,
        kind,
        title,
        note,
        created_at: stamp,
        updated_at: stamp,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.startsWith('UPDATE USERS')) {
      if (normalized.includes('SET PASSWORD_HASH')) {
        const [passwordHash, id] = params;
        const row = this.users.find((entry) => entry.id === id);
        if (!row) return { success: true, meta: { changes: 0 } };
        row.password_hash = passwordHash;
        row.must_reset_password = 0;
        return { success: true, meta: { changes: 1 } };
      }
      if (normalized.includes('SET LAST_SEEN_AT')) {
        const [stamp, id] = params;
        const row = this.users.find((entry) => entry.id === id);
        if (!row) return { success: true, meta: { changes: 0 } };
        row.last_seen_at = stamp;
        return { success: true, meta: { changes: 1 } };
      }
      if (normalized.includes('SET NAME=')) {
        const [name, id] = params;
        const row = this.users.find((entry) => entry.id === id);
        if (!row) return { success: true, meta: { changes: 0 } };
        row.name = name;
        return { success: true, meta: { changes: 1 } };
      }
    }

    if (normalized.startsWith('UPDATE FAVORITES')) {
      const [note, id, userId] = params;
      const row = this.favorites.find((entry) => entry.id === id && entry.user_id === userId);
      if (!row) return { success: true, meta: { changes: 0 } };
      row.note = note;
      return { success: true, meta: { changes: 1 } };
    }

    if (normalized.startsWith('DELETE FROM RECO_EVENTS')) {
      const cutoff = new Date(Date.now() - 180 * 24 * 3600 * 1000)
        .toISOString()
        .slice(0, 19)
        .replace('T', ' ');
      const before = this.recoEvents.length;
      this.recoEvents = this.recoEvents.filter((row) => !(row.created_at < cutoff));
      return { success: true, meta: { changes: before - this.recoEvents.length } };
    }

    if (normalized.startsWith('DELETE FROM SESSIONS')) {
      const before = this.sessions.length;
      if (normalized.includes('EXPIRES_AT')) {
        // Scheduled purge: DELETE ... WHERE expires_at < datetime('now').
        const now = this.nowSqlite();
        this.sessions = this.sessions.filter((row) => !(row.expires_at < now));
      } else if (normalized.includes('ID<>')) {
        const [userId, sessionId] = params;
        this.sessions = this.sessions.filter(
          (row) => !(row.user_id === userId && row.id !== sessionId),
        );
      } else if (normalized.includes('WHERE USER_ID')) {
        const [userId] = params;
        this.sessions = this.sessions.filter((row) => row.user_id !== userId);
      } else {
        const [tokenHash] = params;
        this.sessions = this.sessions.filter((row) => row.token_hash !== tokenHash);
      }
      return { success: true, meta: { changes: before - this.sessions.length } };
    }

    if (normalized.startsWith('DELETE FROM FAVORITES')) {
      const before = this.favorites.length;
      if (normalized.includes('PATH_KEY')) {
        const [userId, pathKey] = params;
        this.favorites = this.favorites.filter(
          (row) => !(row.user_id === userId && row.path_key === pathKey),
        );
      } else {
        const [id, userId] = params;
        this.favorites = this.favorites.filter((row) => !(row.id === id && row.user_id === userId));
      }
      return { success: true, meta: { changes: before - this.favorites.length } };
    }

    throw new Error(`Unhandled statement: ${sql}`);
  }
}

class FakeRateLimiter {
  constructor(limitValue = 1000) {
    this.limitValue = limitValue;
    this.counts = new Map();
    this.keys = [];
  }

  async limit({ key }) {
    this.keys.push(key);
    const next = (this.counts.get(key) || 0) + 1;
    this.counts.set(key, next);
    return { success: next <= this.limitValue };
  }
}

function createHarness({ db, limiter, envOverrides = {}, useDepsLimiter = false } = {}) {
  const database = db || new FakeD1Database();
  const rateLimiter = limiter ?? new FakeRateLimiter();
  let sequence = 0;
  const env = {
    USER_DB: database,
    USER_DB_AUTH_ENABLED: '1',
    AUTH_LIMITER: rateLimiter,
    ...envOverrides,
  };
  const deps = {
    pbkdf2Iterations: 1000,
    randomId: () => `id-${String(++sequence).padStart(4, '0')}`,
    ...(useDepsLimiter ? { rateLimiter } : {}),
  };
  return { db: database, env, deps, limiter: rateLimiter };
}

function makeRequest(
  pathname,
  { method = 'GET', cookie, body, rawBody, contentType, origin, ip } = {},
) {
  const headers = {};
  if (cookie !== undefined) headers.Cookie = cookie;
  if (origin !== undefined) headers.Origin = origin;
  if (ip !== undefined) headers['CF-Connecting-IP'] = ip;
  let payload = rawBody;
  if (body !== undefined) payload = JSON.stringify(body);
  if (payload !== undefined) {
    headers['Content-Type'] = contentType ?? 'application/json';
    return new Request(`https://example.test${pathname}`, { method, headers, body: payload });
  }
  return new Request(`https://example.test${pathname}`, { method, headers });
}

async function call(harness, pathname, options = {}) {
  return handleAuthRequest(makeRequest(pathname, options), harness.env, harness.deps);
}

function setCookieOf(response) {
  if (typeof response.headers.getSetCookie === 'function') {
    return response.headers.getSetCookie().join('; ');
  }
  return response.headers.get('set-cookie') || '';
}

function cookieValueOf(response) {
  const match = setCookieOf(response).match(/enise_session=([^;]*)/);
  return match ? match[1] : '';
}

function cookieHeaderOf(response) {
  return `enise_session=${cookieValueOf(response)}`;
}

function signupBody(overrides = {}) {
  return {
    email: 'alice@example.com',
    password: PASSWORD,
    confirm: PASSWORD,
    name: 'Alice Dupont',
    promotion: '4A',
    filiere: 'GC',
    bio: 'Étudiante',
    ...overrides,
  };
}

async function signupOk(harness, overrides = {}) {
  const response = await call(harness, '/api/auth/signup', {
    method: 'POST',
    body: signupBody(overrides),
  });
  assert.equal(response.status, 201, await response.clone().text());
  return response;
}

test('gate off, missing binding, verify/recover, and wrong method return null', async () => {
  const harness = createHarness();
  const body = signupBody();

  assert.equal(
    await handleAuthRequest(makeRequest('/api/auth/signup', { method: 'POST', body }), {
      ...harness.env,
      USER_DB_AUTH_ENABLED: '0',
    }, harness.deps),
    null,
  );
  assert.equal(
    await handleAuthRequest(makeRequest('/api/auth/signup', { method: 'POST', body }), {
      USER_DB_AUTH_ENABLED: '1',
    }, harness.deps),
    null,
  );
  // verify/recover always fall through to the Go proxy.
  assert.equal(await call(harness, '/api/auth/verify', { method: 'POST', body: {} }), null);
  assert.equal(await call(harness, '/api/auth/recover', { method: 'POST', body: {} }), null);
  // Wrong method: the caller (worker/index.js) asserts it on the proxy path.
  assert.equal(await call(harness, '/api/auth/session', { method: 'POST', body: {} }), null);
  assert.equal(await call(harness, '/api/auth/signup', {}), null);
  assert.equal(await call(harness, '/api/tree', {}), null);
  assert.equal(harness.db.users.length, 0);
});

test('signup creates user, profile and session with a PBKDF2 hash', async () => {
  const harness = createHarness();
  const response = await signupOk(harness, {
    email: ' Alice@Example.com ',
    name: '  Alice Dupont  ',
    bio: '  Étudiante  ',
  });

  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.user, {
    id: 'id-0001',
    email: 'alice@example.com',
    name: 'Alice Dupont',
    emailVerification: false,
  });
  assert.deepEqual(payload.profile, {
    displayName: 'Alice Dupont',
    promotion: '4A',
    filiere: 'GC',
    bio: 'Étudiante',
    emailVerified: false,
  });
  assert.equal(payload.verification, 'skipped');
  assert.equal(payload.notice, 'Compte créé.');

  assert.equal(harness.db.users.length, 1);
  const user = harness.db.users[0];
  assert.equal(user.email, 'alice@example.com');
  assert.equal(user.email_verified, 0);
  assert.equal(user.must_reset_password, 0);
  assert.match(user.password_hash, /^pbkdf2-sha256\$1000\$/);
  assert.ok(!user.password_hash.includes(PASSWORD));
  assert.equal(await verifyPassword(PASSWORD, user.password_hash), true);
  assert.equal(await verifyPassword('wrong-password-1', user.password_hash), false);

  assert.equal(harness.db.profiles.length, 1);
  assert.equal(harness.db.profiles[0].user_id, user.id);
  assert.equal(harness.db.profiles[0].display_name, 'Alice Dupont');

  assert.equal(harness.db.sessions.length, 1);
  const session = harness.db.sessions[0];
  assert.match(session.token_hash, /^[0-9a-f]{64}$/);
  assert.equal(session.user_id, user.id);
  assert.equal(session.restricted, 0);
  assert.match(session.created_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.match(session.expires_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

  const setCookie = setCookieOf(response);
  const cookieValue = cookieValueOf(response);
  assert.match(cookieValue, /^d1_[A-Za-z0-9_-]{20,}$/);
  assert.notEqual(session.token_hash, cookieValue);
  assert.ok(setCookie.includes('Path=/'), setCookie);
  assert.ok(setCookie.includes('Max-Age=2592000'), setCookie);
  assert.ok(setCookie.includes('HttpOnly'), setCookie);
  assert.ok(setCookie.includes('SameSite=Lax'), setCookie);
  assert.ok(setCookie.includes('Secure'), setCookie);
  assert.equal(await resolveD1SessionUserId(harness.db, cookieValue), user.id);
});

test('duplicate email is 409, weak/mismatched passwords and bad emails are 400', async () => {
  const harness = createHarness();
  await signupOk(harness);

  const duplicate = await call(harness, '/api/auth/signup', {
    method: 'POST',
    body: signupBody({ email: 'ALICE@example.com', password: NEW_PASSWORD, confirm: NEW_PASSWORD }),
  });
  assert.equal(duplicate.status, 409);
  assert.deepEqual(await duplicate.json(), {
    error: 'Un compte existe déjà avec cet email.',
  });
  assert.equal(harness.db.users.length, 1);

  const weak = await call(harness, '/api/auth/signup', {
    method: 'POST',
    body: signupBody({ email: 'bob@example.com', password: 'short', confirm: 'short' }),
  });
  assert.equal(weak.status, 400);
  assert.deepEqual(await weak.json(), {
    error: 'Mot de passe trop court : 12 caractères minimum.',
  });

  const mismatch = await call(harness, '/api/auth/signup', {
    method: 'POST',
    body: signupBody({ email: 'bob@example.com', confirm: 'different-pass-1' }),
  });
  assert.equal(mismatch.status, 400);
  assert.deepEqual(await mismatch.json(), { error: 'Les deux mots de passe diffèrent.' });

  const badEmail = await call(harness, '/api/auth/signup', {
    method: 'POST',
    body: signupBody({ email: 'alice@localhost' }),
  });
  assert.equal(badEmail.status, 400);
  assert.deepEqual(await badEmail.json(), { error: 'Adresse email incomplète.' });

  const emptyEmail = await call(harness, '/api/auth/signup', {
    method: 'POST',
    body: signupBody({ email: '   ' }),
  });
  assert.equal(emptyEmail.status, 400);
  assert.deepEqual(await emptyEmail.json(), { error: 'Indique une adresse email.' });

  const badPromotion = await call(harness, '/api/auth/signup', {
    method: 'POST',
    body: signupBody({ email: 'bob@example.com', promotion: '2A' }),
  });
  assert.equal(badPromotion.status, 400);
  assert.deepEqual(await badPromotion.json(), { error: 'Promotion ou filière inconnue.' });

  const noName = await call(harness, '/api/auth/signup', {
    method: 'POST',
    body: signupBody({ email: 'bob@example.com', name: '   ' }),
  });
  assert.equal(noName.status, 400);
  assert.deepEqual(await noName.json(), { error: 'Indique un prénom ou un nom.' });
});

test('password validation uses byte lengths like Go', async () => {
  // 6 runes of 'é' = 12 UTF-8 bytes: long enough, as Go len() counts.
  assert.equal(validatePassword('éééééé', 'éééééé'), '');
  assert.equal(
    validatePassword('é'.repeat(129), 'é'.repeat(129)),
    'Mot de passe trop long : 256 caractères maximum.',
  );
  assert.equal(validatePassword(PASSWORD, ''), 'Confirme le mot de passe.');

  const stored = await hashPassword(PASSWORD, { pbkdf2Iterations: 1000 });
  assert.match(stored, /^pbkdf2-sha256\$1000\$/);
  assert.equal(await verifyPassword(PASSWORD, stored), true);
  assert.equal(await verifyPassword('nope-nope-nope', stored), false);
  assert.equal(await verifyPassword(PASSWORD, 'not-a-stored-hash'), false);
  assert.equal(await verifyPassword(PASSWORD, null), false);
  assert.equal(PBKDF2_ITERATIONS, 600000);
  // Non-positive overrides fall back to the production iteration count.
  const fallbackHash = await hashPassword(PASSWORD, { pbkdf2Iterations: 0 });
  assert.match(fallbackHash, /^pbkdf2-sha256\$600000\$/);
});

test('hashPassword chains >100000 iterations across deriveBits rounds (remote workerd cap)', async () => {
  const stored = await hashPassword(PASSWORD, { pbkdf2Iterations: 250000 });
  assert.match(stored, /^pbkdf2-sha256\$250000\$/);
  assert.equal(await verifyPassword(PASSWORD, stored), true);
  assert.equal(await verifyPassword('nope-nope-nope', stored), false);
});

test('login: wrong password, unknown email and NULL hash are generic 401; must_reset is 403', async () => {
  const harness = createHarness();
  await signupOk(harness);

  const wrong = await call(harness, '/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'wrong-password-1' },
  });
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), { error: 'Email ou mot de passe incorrect.' });

  const unknown = await call(harness, '/api/auth/login', {
    method: 'POST',
    body: { email: 'nobody@example.com', password: PASSWORD },
  });
  assert.equal(unknown.status, 401);
  assert.deepEqual(await unknown.json(), { error: 'Email ou mot de passe incorrect.' });

  const emptyPassword = await call(harness, '/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: '' },
  });
  assert.equal(emptyPassword.status, 400);
  assert.deepEqual(await emptyPassword.json(), { error: 'Email ou mot de passe incorrect.' });

  // Backfilled Appwrite account: no D1 hash yet, so login stays generic.
  harness.db.users.push({
    id: 'backfilled1',
    email: 'old@example.com',
    name: 'Old',
    email_verified: 1,
    password_hash: null,
    must_reset_password: 1,
    last_seen_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  });
  const backfilled = await call(harness, '/api/auth/login', {
    method: 'POST',
    body: { email: 'old@example.com', password: PASSWORD },
  });
  assert.equal(backfilled.status, 401);
  assert.deepEqual(await backfilled.json(), { error: 'Email ou mot de passe incorrect.' });

  harness.db.users[0].must_reset_password = 1;
  const sessionsBefore = harness.db.sessions.length;
  const mustReset = await call(harness, '/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: PASSWORD },
  });
  assert.equal(mustReset.status, 403);
  assert.deepEqual(await mustReset.json(), {
    error: 'Réinitialise ton mot de passe pour continuer.',
    mustReset: true,
  });
  // A restricted session is minted (not a full one): it unlocks the
  // password-change flow but nothing else (see the dedicated test).
  assert.equal(harness.db.sessions.length, sessionsBefore + 1);
  assert.equal(harness.db.sessions.at(-1).restricted, 1);
  assert.equal(await resolveD1SessionUserId(harness.db, cookieValueOf(mustReset)), null);
});

test('login ok returns the auth-state shape and round-trips through GET session', async () => {
  const harness = createHarness();
  await signupOk(harness);

  const login = await call(harness, '/api/auth/login', {
    method: 'POST',
    body: { email: ' Alice@Example.com', password: PASSWORD },
  });
  assert.equal(login.status, 200);
  const payload = await login.json();
  assert.deepEqual(payload, {
    configured: true,
    authenticated: true,
    user: {
      id: 'id-0001',
      email: 'alice@example.com',
      name: 'Alice Dupont',
      emailVerification: false,
    },
    profile: {
      displayName: 'Alice Dupont',
      promotion: '4A',
      filiere: 'GC',
      bio: 'Étudiante',
      emailVerified: false,
    },
    profileTable: true,
    storage: 'd1',
  });

  const session = await call(harness, '/api/auth/session', { cookie: cookieHeaderOf(login) });
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), payload);
  assert.ok(harness.db.users[0].last_seen_at, 'session GET touches last_seen_at');

  // No D1 cookie (or an Appwrite one): the caller proxies to Go.
  assert.equal(await call(harness, '/api/auth/session', {}), null);
  assert.equal(
    await call(harness, '/api/auth/session', { cookie: 'enise_session=appwrite-secret-1' }),
    null,
  );
});

test('logout deletes the D1 session and clears the cookie', async () => {
  const harness = createHarness();
  const signup = await signupOk(harness);
  assert.equal(harness.db.sessions.length, 1);

  const logout = await call(harness, '/api/auth/logout', {
    method: 'POST',
    cookie: cookieHeaderOf(signup),
    body: {},
  });
  assert.equal(logout.status, 200);
  assert.deepEqual(await logout.json(), { ok: true, authenticated: false });
  const setCookie = setCookieOf(logout);
  assert.ok(setCookie.includes('enise_session=;'), setCookie);
  assert.ok(setCookie.includes('Max-Age=0'), setCookie);
  assert.equal(harness.db.sessions.length, 0);

  // Non-D1 logout still falls through to Go/Appwrite.
  assert.equal(
    await call(harness, '/api/auth/logout', {
      method: 'POST',
      cookie: 'enise_session=appwrite-secret-1',
      body: {},
    }),
    null,
  );
  assert.equal(await call(harness, '/api/auth/logout', { method: 'POST', body: {} }), null);
});

test('logout proceeds without a limiter (never fail-closed)', async () => {
  const harness = createHarness();
  const signup = await signupOk(harness);

  const noLimiterEnv = { ...harness.env, AUTH_LIMITER: undefined };
  const logout = await handleAuthRequest(
    makeRequest('/api/auth/logout', {
      method: 'POST',
      cookie: cookieHeaderOf(signup),
      body: {},
    }),
    noLimiterEnv,
    { pbkdf2Iterations: 1000 },
  );
  assert.equal(logout.status, 200);
  assert.deepEqual(await logout.json(), { ok: true, authenticated: false });
  assert.equal(harness.db.sessions.length, 0);
});

test('expired or unknown D1 sessions read as anonymous and clear the cookie', async () => {
  const harness = createHarness();
  const signup = await signupOk(harness);
  const cookieValue = cookieValueOf(signup);
  harness.db.sessions[0].expires_at = '2000-01-01 00:00:00';

  assert.equal(await resolveD1SessionUserId(harness.db, cookieValue), null);
  assert.equal(await resolveD1SessionUserId(harness.db, 'd1_short'), null);
  assert.equal(await resolveD1SessionUserId(harness.db, 'appwrite-secret-1'), null);
  assert.equal(await resolveD1SessionUserId(null, cookieValue), null);

  const session = await call(harness, '/api/auth/session', { cookie: cookieHeaderOf(signup) });
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), {
    configured: true,
    authenticated: false,
    user: null,
    profile: null,
    profileTable: true,
    storage: 'd1',
  });
  const setCookie = setCookieOf(session);
  assert.ok(setCookie.includes('enise_session=;'), setCookie);
  assert.ok(setCookie.includes('Max-Age=0'), setCookie);
});

test('profile update persists, syncs the name, and mirrors Go merge semantics', async () => {
  const harness = createHarness();
  const signup = await signupOk(harness);
  const cookie = cookieHeaderOf(signup);
  const profileId = harness.db.profiles[0].id;

  const updated = await call(harness, '/api/auth/profile', {
    method: 'POST',
    cookie,
    body: { name: ' Alice Martin ', promotion: '5A', filiere: 'GP', bio: '  Nouvelle bio  ' },
  });
  assert.equal(updated.status, 200);
  const payload = await updated.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.notice, 'Profil mis à jour.');
  assert.equal(payload.user.name, 'Alice Martin');
  assert.deepEqual(payload.profile, {
    displayName: 'Alice Martin',
    promotion: '5A',
    filiere: 'GP',
    bio: 'Nouvelle bio',
    emailVerified: false,
  });
  assert.equal(harness.db.users[0].name, 'Alice Martin');
  assert.equal(harness.db.profiles.length, 1);
  assert.equal(harness.db.profiles[0].id, profileId);
  assert.equal(harness.db.profiles[0].bio, 'Nouvelle bio');

  // Empty promotion/filiere keep the stored values; empty bio clears (Go).
  const cleared = await call(harness, '/api/auth/profile', {
    method: 'POST',
    cookie,
    body: { name: '', promotion: '', filiere: '', bio: '' },
  });
  assert.equal(cleared.status, 200);
  const clearedPayload = await cleared.json();
  assert.equal(clearedPayload.profile.promotion, '5A');
  assert.equal(clearedPayload.profile.filiere, 'GP');
  assert.equal(clearedPayload.profile.bio, '');
  assert.equal(clearedPayload.profile.displayName, 'Alice Martin');
  assert.equal(harness.db.users[0].name, 'Alice Martin');

  const badPromotion = await call(harness, '/api/auth/profile', {
    method: 'POST',
    cookie,
    body: { name: 'Alice', promotion: '2A', filiere: 'GM', bio: '' },
  });
  assert.equal(badPromotion.status, 400);
  assert.deepEqual(await badPromotion.json(), { error: 'Promotion inconnue.' });

  const badFiliere = await call(harness, '/api/auth/profile', {
    method: 'POST',
    cookie,
    body: { name: 'Alice', promotion: '3A', filiere: 'XX', bio: '' },
  });
  assert.equal(badFiliere.status, 400);
  assert.deepEqual(await badFiliere.json(), { error: 'Filière inconnue.' });

  // Invalid D1 cookie: 401 with the Go profile message (no proxy).
  const invalid = await call(harness, '/api/auth/profile', {
    method: 'POST',
    cookie: `enise_session=d1_${'x'.repeat(43)}`,
    body: { name: 'Alice', promotion: '3A', filiere: 'GM', bio: '' },
  });
  assert.equal(invalid.status, 401);
  assert.deepEqual(await invalid.json(), { error: 'Connecte-toi pour modifier ton profil.' });

  // Non-D1 cookie: proxy to Go.
  assert.equal(
    await call(harness, '/api/auth/profile', {
      method: 'POST',
      cookie: 'enise_session=appwrite-secret-1',
      body: { name: 'Alice', promotion: '3A', filiere: 'GM', bio: '' },
    }),
    null,
  );
});

test('password change verifies the current password and rotates all sessions', async () => {
  const harness = createHarness();
  const signup = await signupOk(harness);
  const cookieA = cookieHeaderOf(signup);
  const valueA = cookieValueOf(signup);

  const login = await call(harness, '/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: PASSWORD },
  });
  assert.equal(login.status, 200);
  const valueB = cookieValueOf(login);
  assert.equal(harness.db.sessions.length, 2);

  const weakNext = await call(harness, '/api/auth/password', {
    method: 'POST',
    cookie: cookieA,
    body: { current: 'wrong-current-1', next: 'short', confirm: 'short' },
  });
  assert.equal(weakNext.status, 400);
  assert.deepEqual(await weakNext.json(), {
    error: 'Mot de passe trop court : 12 caractères minimum.',
  });

  const wrongCurrent = await call(harness, '/api/auth/password', {
    method: 'POST',
    cookie: cookieA,
    body: { current: 'wrong-current-1', next: NEW_PASSWORD, confirm: NEW_PASSWORD },
  });
  assert.equal(wrongCurrent.status, 401);
  assert.deepEqual(await wrongCurrent.json(), { error: 'Mot de passe actuel incorrect.' });
  assert.equal(harness.db.sessions.length, 2);

  const changed = await call(harness, '/api/auth/password', {
    method: 'POST',
    cookie: cookieA,
    body: { current: PASSWORD, next: NEW_PASSWORD, confirm: NEW_PASSWORD },
  });
  assert.equal(changed.status, 200);
  assert.deepEqual(await changed.json(), { ok: true, notice: 'Mot de passe mis à jour.' });

  // Rotation: every pre-change session (current included) is dead; the
  // fresh full session from Set-Cookie is the only one left.
  assert.equal(harness.db.sessions.length, 1);
  assert.equal(harness.db.sessions[0].restricted, 0);
  assert.equal(await resolveD1SessionUserId(harness.db, valueA), null);
  assert.equal(await resolveD1SessionUserId(harness.db, valueB), null);
  const rotatedValue = cookieValueOf(changed);
  assert.match(rotatedValue, /^d1_/);
  assert.notEqual(rotatedValue, valueA);
  assert.equal(await resolveD1SessionUserId(harness.db, rotatedValue), 'id-0001');

  const staleSession = await call(harness, '/api/auth/session', { cookie: cookieA });
  assert.equal((await staleSession.json()).authenticated, false);

  const oldLogin = await call(harness, '/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: PASSWORD },
  });
  assert.equal(oldLogin.status, 401);

  const newLogin = await call(harness, '/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: NEW_PASSWORD },
  });
  assert.equal(newLogin.status, 200);
  assert.equal((await newLogin.json()).authenticated, true);
});

test('limiter absent or throwing fails closed with 503 before any DB lookup; denied is 429', async () => {
  const harness = createHarness();
  await signupOk(harness);
  const userQueryCount = () =>
    harness.db.log.filter((sql) => sql.toUpperCase().includes('FROM USERS')).length;

  const queriesBefore = userQueryCount();
  const missing = await handleAuthRequest(
    makeRequest('/api/auth/login', {
      method: 'POST',
      body: { email: 'alice@example.com', password: PASSWORD },
    }),
    { ...harness.env, AUTH_LIMITER: undefined },
    { pbkdf2Iterations: 1000 },
  );
  assert.equal(missing.status, 503);
  assert.deepEqual(await missing.json(), { error: 'Service de compte non configuré.' });
  assert.equal(userQueryCount(), queriesBefore);

  const throwing = createHarness({
    db: harness.db,
    limiter: {
      limit: async () => {
        throw new Error('limiter down');
      },
    },
  });
  const thrown = await call(throwing, '/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: PASSWORD },
  });
  assert.equal(thrown.status, 503);
  assert.deepEqual(await thrown.json(), { error: 'Service de compte non configuré.' });
  assert.equal(userQueryCount(), queriesBefore);

  const denied = createHarness({ db: harness.db, limiter: new FakeRateLimiter(0) });
  const blocked = await call(denied, '/api/auth/signup', {
    method: 'POST',
    body: signupBody({ email: 'bob@example.com' }),
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '60');
  assert.deepEqual(await blocked.json(), {
    error: 'Trop de tentatives. Réessaie dans une minute.',
  });
  assert.equal(harness.db.users.length, 1);
});

test('deps.rateLimiter wins over the env binding, including explicit null', async () => {
  const harness = createHarness({ useDepsLimiter: true, limiter: new FakeRateLimiter(0) });
  const blocked = await call(harness, '/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: PASSWORD },
  });
  assert.equal(blocked.status, 429);

  const nullDeps = createHarness({ envOverrides: {} });
  const failedClosed = await handleAuthRequest(
    makeRequest('/api/auth/login', {
      method: 'POST',
      body: { email: 'alice@example.com', password: PASSWORD },
    }),
    nullDeps.env,
    { pbkdf2Iterations: 1000, rateLimiter: null },
  );
  assert.equal(failedClosed.status, 503);
});

test('CSRF guard rejects non-JSON content types and foreign origins before auth', async () => {
  const harness = createHarness();

  const plain = await call(harness, '/api/auth/login', {
    method: 'POST',
    contentType: 'text/plain',
    body: { email: 'alice@example.com', password: PASSWORD },
  });
  assert.equal(plain.status, 415);
  assert.deepEqual(await plain.json(), { error: 'Content-Type JSON requis.' });
  assert.equal(harness.limiter.keys.length, 0);

  const crossSite = await call(harness, '/api/auth/signup', {
    method: 'POST',
    origin: 'https://evil.example',
    body: signupBody(),
  });
  assert.equal(crossSite.status, 403);
  assert.deepEqual(await crossSite.json(), { error: 'Origine non autorisée.' });
  assert.equal(harness.db.users.length, 0);

  const unreadable = await call(harness, '/api/auth/login', {
    method: 'POST',
    rawBody: '{not json',
  });
  assert.equal(unreadable.status, 400);
  assert.deepEqual(await unreadable.json(), { error: 'Requête illisible.' });
});

test('favorites handler accepts a D1 session without any Appwrite config', async () => {
  const harness = createHarness();
  const signup = await signupOk(harness);
  const cookie = cookieHeaderOf(signup);
  const userId = harness.db.users[0].id;

  let appwriteCalls = 0;
  const favEnv = {
    USER_DB: harness.db,
    USER_DB_FAVORITES_ENABLED: '1',
    FAVORITES_MUTATION_LIMITER: harness.limiter,
    // Deliberately no APPWRITE_PROJECT_ID / APPWRITE_ENDPOINT.
  };
  const favDeps = {
    fetchImpl: async () => {
      appwriteCalls += 1;
      throw new Error('Appwrite must not be called for D1 sessions');
    },
    randomId: () => 'fav-row-1',
  };

  const list = await handleFavoritesRequest(
    makeRequest('/api/favorites', { cookie }),
    favEnv,
    favDeps,
  );
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), { ok: true, enabled: true, items: [] });

  const added = await handleFavoritesRequest(
    makeRequest('/api/favorites', {
      method: 'POST',
      cookie,
      body: { path: 'docs/a.pdf', name: 'A', type: 'file', note: '' },
    }),
    favEnv,
    favDeps,
  );
  assert.equal(added.status, 200);
  assert.equal((await added.json()).item.rowId, 'fav-row-1');
  assert.equal(harness.db.favorites.length, 1);
  assert.equal(harness.db.favorites[0].user_id, userId);
  assert.equal(appwriteCalls, 0);

  const invalid = await handleFavoritesRequest(
    makeRequest('/api/favorites', { cookie: `enise_session=d1_${'x'.repeat(43)}` }),
    favEnv,
    favDeps,
  );
  assert.equal(invalid.status, 401);
  assert.deepEqual(await invalid.json(), { error: 'Session expirée. Reconnecte-toi.' });
  assert.ok(setCookieOf(invalid).includes('Max-Age=0'), setCookieOf(invalid));
});

test('index wiring serves D1 sessions and leaves method assertions to the proxy path', async () => {
  const harness = createHarness();
  const signup = await signupOk(harness);
  const env = {
    ...harness.env,
    ASSETS: { fetch: async () => new Response('assets') },
  };

  const session = await worker.fetch(
    new Request('https://example.test/api/auth/session', {
      headers: { Cookie: cookieHeaderOf(signup) },
    }),
    env,
    { waitUntil() {} },
  );
  assert.equal(session.status, 200);
  const payload = await session.json();
  assert.equal(payload.authenticated, true);
  assert.equal(payload.user.id, 'id-0001');
  assert.equal(payload.profileTable, true);
  assert.equal(payload.storage, 'd1');

  // POST on the GET session route: handleAuthRequest returns null and
  // the existing assertMethod on the proxied branch fires (405).
  const wrongMethod = await worker.fetch(
    new Request('https://example.test/api/auth/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }),
    env,
    { waitUntil() {} },
  );
  assert.equal(wrongMethod.status, 405);
  assert.deepEqual(await wrongMethod.json(), { error: 'Méthode POST non autorisée.' });
});

test('must-reset login mints a restricted session that only unlocks password change', async () => {
  const harness = createHarness();
  await signupOk(harness);
  harness.db.users[0].must_reset_password = 1;

  // Wrong password: generic 401, no session minted (no state leak).
  const wrong = await call(harness, '/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'wrong-password-1' },
  });
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), { error: 'Email ou mot de passe incorrect.' });
  assert.equal(harness.db.sessions.length, 1);

  // Correct password: 403 mustReset + restricted cookie.
  const login = await call(harness, '/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: PASSWORD },
  });
  assert.equal(login.status, 403);
  assert.deepEqual(await login.json(), {
    error: 'Réinitialise ton mot de passe pour continuer.',
    mustReset: true,
  });
  const restrictedCookie = cookieHeaderOf(login);
  const restrictedValue = cookieValueOf(login);
  assert.equal(harness.db.sessions.length, 2);
  assert.equal(harness.db.sessions.at(-1).restricted, 1);
  assert.equal(await resolveD1SessionUserId(harness.db, restrictedValue), null);

  // Favorites rejects the restricted session like an expired one.
  let appwriteCalls = 0;
  const favEnv = {
    USER_DB: harness.db,
    USER_DB_FAVORITES_ENABLED: '1',
    FAVORITES_MUTATION_LIMITER: harness.limiter,
  };
  const favDeps = {
    fetchImpl: async () => {
      appwriteCalls += 1;
      throw new Error('Appwrite must not be called for D1 sessions');
    },
    randomId: () => 'fav-row-1',
  };
  const favorites = await handleFavoritesRequest(
    makeRequest('/api/favorites', { cookie: restrictedCookie }),
    favEnv,
    favDeps,
  );
  assert.equal(favorites.status, 401);
  assert.deepEqual(await favorites.json(), { error: 'Session expirée. Reconnecte-toi.' });
  assert.ok(setCookieOf(favorites).includes('Max-Age=0'), setCookieOf(favorites));
  assert.equal(appwriteCalls, 0);

  // Session GET accepts it and flags mustReset.
  const session = await call(harness, '/api/auth/session', { cookie: restrictedCookie });
  assert.equal(session.status, 200);
  const sessionPayload = await session.json();
  assert.equal(sessionPayload.authenticated, true);
  assert.equal(sessionPayload.mustReset, true);
  assert.equal(sessionPayload.user.id, 'id-0001');
  assert.equal(sessionPayload.profile.displayName, 'Alice Dupont');
  assert.equal(sessionPayload.profileTable, true);

  // Profile POST is refused (403, cookie kept), profile untouched.
  const profile = await call(harness, '/api/auth/profile', {
    method: 'POST',
    cookie: restrictedCookie,
    body: { name: 'Alice Martin', promotion: '5A', filiere: 'GP', bio: 'x' },
  });
  assert.equal(profile.status, 403);
  assert.deepEqual(await profile.json(), {
    error: 'Réinitialise ton mot de passe avant de modifier ton profil.',
  });
  assert.ok(!setCookieOf(profile).includes('Max-Age=0'), setCookieOf(profile));
  assert.equal(harness.db.profiles[0].display_name, 'Alice Dupont');
  assert.equal(harness.db.users[0].name, 'Alice Dupont');

  // Password POST accepts the restricted session, rotates to full.
  const changed = await call(harness, '/api/auth/password', {
    method: 'POST',
    cookie: restrictedCookie,
    body: { current: PASSWORD, next: NEW_PASSWORD, confirm: NEW_PASSWORD },
  });
  assert.equal(changed.status, 200);
  assert.deepEqual(await changed.json(), { ok: true, notice: 'Mot de passe mis à jour.' });
  assert.equal(harness.db.users[0].must_reset_password, 0);

  // The old restricted token is dead (rotation deletes every session).
  const stale = await call(harness, '/api/auth/session', { cookie: restrictedCookie });
  assert.equal((await stale.json()).authenticated, false);

  // The rotated cookie is a full session: no mustReset field (Go shape
  // byte-identical), favorites accepts it.
  const rotatedCookie = cookieHeaderOf(changed);
  const rotatedSession = await call(harness, '/api/auth/session', { cookie: rotatedCookie });
  const rotatedPayload = await rotatedSession.json();
  assert.equal(rotatedPayload.authenticated, true);
  assert.equal('mustReset' in rotatedPayload, false);
  assert.equal(
    await resolveD1SessionUserId(harness.db, cookieValueOf(changed)),
    'id-0001',
  );

  const favoritesAfter = await handleFavoritesRequest(
    makeRequest('/api/favorites', { cookie: rotatedCookie }),
    favEnv,
    favDeps,
  );
  assert.equal(favoritesAfter.status, 200);
  assert.equal(appwriteCalls, 0);
});

test('duplicate D1 cookies are an invalid session; Appwrite duplicates still fall through', async () => {
  const harness = createHarness();
  const signup = await signupOk(harness);
  const value = cookieValueOf(signup);
  const duplicate = `enise_session=${value}; enise_session=${value}`;
  const sessionQueryCount = () =>
    harness.db.log.filter((sql) => sql.toUpperCase().includes('FROM SESSIONS')).length;

  const queriesBefore = sessionQueryCount();
  const session = await call(harness, '/api/auth/session', { cookie: duplicate });
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), {
    configured: true,
    authenticated: false,
    user: null,
    profile: null,
    profileTable: true,
    storage: 'd1',
  });
  assert.ok(setCookieOf(session).includes('Max-Age=0'), setCookieOf(session));
  assert.equal(sessionQueryCount(), queriesBefore, 'no session row resolved for duplicates');

  const profile = await call(harness, '/api/auth/profile', {
    method: 'POST',
    cookie: duplicate,
    body: { name: 'Alice', promotion: '3A', filiere: 'GM', bio: '' },
  });
  assert.equal(profile.status, 401);
  assert.deepEqual(await profile.json(), { error: 'Connecte-toi pour modifier ton profil.' });

  const password = await call(harness, '/api/auth/password', {
    method: 'POST',
    cookie: duplicate,
    body: { current: PASSWORD, next: NEW_PASSWORD, confirm: NEW_PASSWORD },
  });
  assert.equal(password.status, 401);
  assert.deepEqual(await password.json(), {
    error: 'Connecte-toi pour changer le mot de passe.',
  });

  const logout = await call(harness, '/api/auth/logout', {
    method: 'POST',
    cookie: duplicate,
    body: {},
  });
  assert.equal(logout.status, 200);
  assert.deepEqual(await logout.json(), { ok: true, authenticated: false });
  assert.ok(setCookieOf(logout).includes('Max-Age=0'), setCookieOf(logout));

  // Pure Appwrite duplicates are not this Worker's business: proxy.
  assert.equal(
    await call(harness, '/api/auth/session', {
      cookie: 'enise_session=appwrite-secret-1; enise_session=appwrite-secret-2',
    }),
    null,
  );
});

test('session GET touches last_seen_at at most hourly', async () => {
  const harness = createHarness();
  const signup = await signupOk(harness);
  const cookie = cookieHeaderOf(signup);

  const recent = harness.db.nowSqlite();
  harness.db.users[0].last_seen_at = recent;
  const fresh = await call(harness, '/api/auth/session', { cookie });
  assert.equal(fresh.status, 200);
  assert.equal(harness.db.users[0].last_seen_at, recent);

  harness.db.users[0].last_seen_at = '2000-01-01 00:00:00';
  const stale = await call(harness, '/api/auth/session', { cookie });
  assert.equal(stale.status, 200);
  assert.notEqual(harness.db.users[0].last_seen_at, '2000-01-01 00:00:00');
  assert.match(harness.db.users[0].last_seen_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test('scheduled handler purges expired sessions alongside reco events', async () => {
  const harness = createHarness();
  await signupOk(harness);
  const liveSessionId = harness.db.sessions[0].id;
  harness.db.sessions.push({
    id: 'sess-old',
    token_hash: 'old-token-hash',
    user_id: 'id-0001',
    created_at: '2000-01-01 00:00:00',
    expires_at: '2000-01-01 00:00:00',
    restricted: 0,
  });
  harness.db.recoEvents.push(
    { id: 'reco-old', created_at: '2000-01-01 00:00:00' },
    { id: 'reco-recent', created_at: harness.db.nowSqlite() },
  );

  await worker.scheduled({}, { USER_DB: harness.db }, { waitUntil() {} });

  assert.deepEqual(
    harness.db.sessions.map((row) => row.id),
    [liveSessionId],
  );
  assert.deepEqual(
    harness.db.recoEvents.map((row) => row.id),
    ['reco-recent'],
  );
});
