import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyPassword } from '../worker/auth.js';
import {
  PBKDF2_ITERATIONS,
  buildUpdateSql,
  computeStoredHash,
  validateEmailArg,
} from '../scripts/set-d1-user-password.mjs';

const PASSWORD = 'correct-horse-12';

test('computeStoredHash emits the exact worker/auth.js stored format', async () => {
  const salt = Buffer.alloc(16, 7);
  const stored = computeStoredHash(PASSWORD, { iterations: 1000, salt });
  assert.match(stored, /^pbkdf2-sha256\$1000\$[A-Za-z0-9+/]+={0,2}\$[A-Za-z0-9+/]+={0,2}$/);
  const parts = stored.split('$');
  assert.equal(parts[2], salt.toString('base64'));
  assert.equal(Buffer.from(parts[3], 'base64').byteLength, 32);

  // Cross-verifies with the Worker's own verifier (WebCrypto side).
  assert.equal(await verifyPassword(PASSWORD, stored), true);
  assert.equal(await verifyPassword('wrong-password-1', stored), false);
});

test('computeStoredHash defaults to 600,000 iterations with a random salt', async () => {
  assert.equal(PBKDF2_ITERATIONS, 600000);
  const first = computeStoredHash(PASSWORD);
  const second = computeStoredHash(PASSWORD);
  assert.match(first, /^pbkdf2-sha256\$600000\$/);
  assert.notEqual(first, second, 'salts differ between calls');
  assert.equal(await verifyPassword(PASSWORD, first), true);
});

test('buildUpdateSql lowercases the email and targets must_reset_password=1', () => {
  const sql = buildUpdateSql(' Alice@Example.COM ', 'pbkdf2-sha256$600000$AA==$BB==');
  assert.equal(
    sql,
    "UPDATE users SET password_hash='pbkdf2-sha256$600000$AA==$BB==', must_reset_password=1 WHERE email='alice@example.com';",
  );
});

test('buildUpdateSql doubles single quotes in literals (defense in depth)', () => {
  const sql = buildUpdateSql('alice@example.com', "a'b");
  assert.ok(sql.includes("password_hash='a''b'"), sql);
});

test('validateEmailArg normalizes and rejects quotes/invalid addresses', () => {
  assert.equal(validateEmailArg('  Alice@Example.com '), 'alice@example.com');
  assert.throws(() => validateEmailArg("a'b@example.com"), /guillemet/);
  assert.throws(() => buildUpdateSql("a'b@example.com", 'hash'), /guillemet/);
  assert.throws(() => validateEmailArg('alice@localhost'), /Adresse email incomplète\./);
  assert.throws(() => validateEmailArg('not-an-email'), /Adresse email incomplète\./);
  assert.throws(() => validateEmailArg(''), /Indique une adresse email\./);
  assert.throws(() => buildUpdateSql('alice@localhost', 'hash'), /Adresse email incomplète\./);
});
