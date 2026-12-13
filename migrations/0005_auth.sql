-- D1 authentication (step 5): password hashes and opaque sessions.
--
-- Password storage format (worker/auth.js):
--   pbkdf2-sha256$<iterations>$<saltB64>$<hashB64>
-- using PBKDF2-HMAC-SHA256 (600,000 iterations for new hashes in
-- production), a 16-byte random salt, and a 32-byte derived key; the
-- salt and hash are standard base64. Plaintext passwords are never
-- stored. Verification re-derives with the stored parameters and
-- compares in constant time.
--
-- Backfilled users (rows copied from Appwrite before D1 auth existed)
-- have no D1 password: password_hash stays NULL (Worker login stays
-- generic 401 — there is no password to verify) and the UPDATE below
-- flags them must_reset_password = 1. An operator sets a temporary
-- hash (scripts/set-d1-user-password.mjs, must_reset stays 1); the
-- first login then mints a restricted session whose only powers are
-- reaching the password-change UI. The column DEFAULT 0 only covers
-- rows inserted without the flag set explicitly (Worker always sets it).
--
-- password_resets is RESERVED: v1 sends no email, so no reset token
-- is ever issued yet. The table exists only so a future
-- email-sending flow does not need another migration to add it.
--
-- Sessions are opaque: the cookie carries the raw token
-- (`d1_` + base64url), the row stores only its SHA-256 hex hash.
-- expires_at/created_at use SQLite CURRENT_TIMESTAMP format
-- ('YYYY-MM-DD HH:MM:SS', UTC) so string compares stay consistent.
--
-- restricted = 1 marks a must-reset session: login with a correct
-- password on a must_reset_password account mints one so the user
-- can reach the password-change UI; favorites/recommendations only
-- accept full sessions (restricted = 0), and profile edits are
-- refused (403) until the password is rotated, which clears
-- must_reset_password and mints a fresh full session.

ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN must_reset_password INTEGER NOT NULL DEFAULT 0 CHECK (must_reset_password IN (0, 1));
UPDATE users SET must_reset_password = 1 WHERE password_hash IS NULL;

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL,
  restricted INTEGER NOT NULL DEFAULT 0 CHECK (restricted IN (0, 1))
);
CREATE INDEX idx_sessions_user ON sessions (user_id);
CREATE INDEX idx_sessions_expires ON sessions (expires_at);

CREATE TABLE password_resets (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
