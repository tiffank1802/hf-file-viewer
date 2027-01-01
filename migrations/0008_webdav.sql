-- WebDAV overlay storage in Cloudflare D1 (USER_DB).
-- Common read-only library remains in Hugging Face bucket (ktongue/ENISE-SITE).
-- Only per-user tokens and per-user file overrides (metadata + tombstones) live here;
-- modified file binaries are stored in the private Hugging Face bucket.

CREATE TABLE IF NOT EXISTS dav_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_dav_tokens_user ON dav_tokens (user_id, created_at);

CREATE TABLE IF NOT EXISTS user_file_overrides (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  path_key TEXT NOT NULL,
  file_path TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'override' CHECK (action IN ('override', 'created', 'deleted')),
  storage_key TEXT NOT NULL DEFAULT '',
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size INTEGER NOT NULL DEFAULT 0,
  etag TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (user_id, path_key)
);
CREATE INDEX IF NOT EXISTS idx_user_file_overrides_user ON user_file_overrides (user_id, updated_at);
