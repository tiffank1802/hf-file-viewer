// Operator runbook: set a temporary D1 password for a backfilled
// (NULL password_hash) user, flagged must_reset_password=1. The user
// then logs in once, receives a restricted session, and must rotate
// the password through the normal password-change flow.
//
// Usage:
//   D1_TEMP_PASSWORD='<temp password>' \
//     node scripts/set-d1-user-password.mjs --email user@example.com [--apply]
//
// Without --apply only the SQL is printed. With --apply it runs via
// `npx wrangler d1 execute enise-users --remote --command <sql>`.
// The password is read from the environment only — never argv — and
// is never printed; only the hash inside the emitted SQL appears.

import { execFileSync } from 'node:child_process';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PBKDF2_ITERATIONS = 600000;
const SALT_BYTES = 16;
const DERIVED_BYTES = 32;
const MAX_EMAIL_BYTES = 320;

/**
 * Computes a stored password hash in the exact worker/auth.js format:
 * `pbkdf2-sha256$<iterations>$<saltB64>$<hashB64>` (standard base64,
 * PBKDF2-HMAC-SHA256, 32-byte key). `salt` may be a Buffer/Uint8Array
 * (tests); a fresh 16-byte random salt is generated when omitted.
 */
// Must mirror worker/auth.js deriveBits exactly: remote workerd caps a
// single deriveBits call at 100000 iterations, so both sides derive in
// <=100000-iteration rounds chained by output (600000 total by default).
const PBKDF2_CHUNK_ITERATIONS = 100000;

export function computeStoredHash(password, { iterations = PBKDF2_ITERATIONS, salt } = {}) {
  const saltBytes = salt === undefined ? randomBytes(SALT_BYTES) : Buffer.from(salt);
  let material = Buffer.from(String(password ?? ''), 'utf8');
  let derived = null;
  for (let remaining = iterations; remaining > 0; remaining -= PBKDF2_CHUNK_ITERATIONS) {
    derived = pbkdf2Sync(material, saltBytes, Math.min(PBKDF2_CHUNK_ITERATIONS, remaining), DERIVED_BYTES, 'sha256');
    material = derived;
  }
  return `pbkdf2-sha256$${iterations}$${saltBytes.toString('base64')}$${derived.toString('base64')}`;
}

/**
 * Validates and normalizes an operator-supplied email (trim +
 * lowercase, Go normalizeEmail rules). Quotes are rejected outright
 * rather than escaped, so the emitted SQL never carries a raw '
 * from this argument.
 */
export function validateEmailArg(value) {
  const raw = String(value ?? '');
  if (raw.includes("'")) {
    throw new Error('Adresse email invalide : guillemet simple interdit.');
  }
  const email = raw.trim().toLowerCase();
  if (email === '') {
    throw new Error('Indique une adresse email.');
  }
  if (Buffer.byteLength(email, 'utf8') > MAX_EMAIL_BYTES || /[ \t\r\n]/.test(email)) {
    throw new Error('Adresse email incomplète.');
  }
  const at = email.lastIndexOf('@');
  if (at < 1 || at > email.length - 4 || email.slice(0, at).includes('@')) {
    throw new Error('Adresse email incomplète.');
  }
  const domain = email.slice(at + 1);
  if (!domain.includes('.') || domain.startsWith('.') || domain.endsWith('.')) {
    throw new Error('Adresse email incomplète.');
  }
  return email;
}

/** Escapes a value for a single-quoted SQL literal (doubling '). */
function sqlQuote(value) {
  return String(value).replace(/'/g, "''");
}

/** Builds the exact UPDATE statement for a validated email + hash. */
export function buildUpdateSql(email, hash) {
  const normalized = validateEmailArg(email);
  return (
    `UPDATE users SET password_hash='${sqlQuote(hash)}', must_reset_password=1 ` +
    `WHERE email='${sqlQuote(normalized)}';`
  );
}

export function main(argv = process.argv.slice(2), env = process.env) {
  let emailArg;
  let apply = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--email') {
      emailArg = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--apply') {
      apply = true;
    } else {
      console.error(`Argument inconnu : ${argv[i]}`);
      console.error('Usage : node scripts/set-d1-user-password.mjs --email <email> [--apply]');
      return 2;
    }
  }
  if (!emailArg) {
    console.error('Usage : node scripts/set-d1-user-password.mjs --email <email> [--apply]');
    return 2;
  }

  let email;
  try {
    email = validateEmailArg(emailArg);
  } catch (error) {
    console.error(error.message);
    return 1;
  }

  const password = env?.D1_TEMP_PASSWORD;
  if (typeof password !== 'string' || password === '') {
    console.error('Définis D1_TEMP_PASSWORD dans l’environnement (jamais en argument).');
    return 1;
  }
  const passwordBytes = Buffer.byteLength(password, 'utf8');
  if (passwordBytes < 12) {
    console.error('Mot de passe trop court : 12 caractères minimum.');
    return 1;
  }
  if (passwordBytes > 256) {
    console.error('Mot de passe trop long : 256 caractères maximum.');
    return 1;
  }

  const sql = buildUpdateSql(email, computeStoredHash(password));

  if (!apply) {
    console.log(sql);
    console.log(
      '-- Dry run : rien appliqué. Relance avec --apply, ou : ' +
        'npx wrangler d1 execute enise-users --remote --command "<sql>"',
    );
    return 0;
  }

  try {
    execFileSync('npx', ['wrangler', 'd1', 'execute', 'enise-users', '--remote', '--command', sql], {
      stdio: 'inherit',
    });
  } catch (error) {
    console.error('wrangler d1 execute a échoué', error?.name);
    return 1;
  }
  return 0;
}

const isMain =
  typeof process.argv[1] === 'string' && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = main();
}
