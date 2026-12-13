-- Fresh Cloudflare D1 user database (step 1: schema only).
--
-- Mirrors the Appwrite model in scripts/appwrite-spec.js (database
-- `enise_docs`: profiles, favorites, conversations, messages, annotations,
-- pdf_annotations_v2) plus a minimal `users` identity table.
--
-- Deliberately NOT included yet:
--   * No password column. Authentication still lives in Appwrite Auth;
--     `users.id` and every `user_id` below hold the Appwrite user id until
--     a future Auth migration backfills this table.
--   * No foreign keys to `users` (the table starts empty, so a constraint
--     would reject rows keyed by existing Appwrite ids).
--   * Appwrite's fulltext index on favorites(title, note) is not ported;
--     search favorites with LIKE until an FTS5 table is justified.
--
-- Appwrite system columns map as: $id -> id, $createdAt -> created_at,
-- $updatedAt -> updated_at (maintained by the triggers at the bottom).

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  last_seen_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  promotion TEXT NOT NULL DEFAULT '3A' CHECK (promotion IN ('3A', '4A', '5A', 'Alumni', 'Staff')),
  filiere TEXT NOT NULL DEFAULT 'GM' CHECK (filiere IN ('GM', 'GC', 'GP', 'Autre')),
  bio TEXT NOT NULL DEFAULT '',
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  last_seen_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX uniq_profile_user ON profiles (user_id);
CREATE INDEX idx_profile_promotion ON profiles (promotion);

CREATE TABLE favorites (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  path_key TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'file' CHECK (kind IN ('file', 'folder')),
  title TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX uniq_favorite_user_path ON favorites (user_id, path_key);
CREATE INDEX idx_favorite_user_created ON favorites (user_id, created_at);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  preview TEXT NOT NULL DEFAULT '',
  context_path TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_chat_user_updated ON conversations (user_id, updated_at);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'assistant')),
  seq INTEGER NOT NULL CHECK (seq >= 0 AND seq <= 100000),
  body TEXT NOT NULL DEFAULT '',
  sources TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_msg_convo_seq ON messages (conversation_id, seq);

CREATE TABLE annotations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  document_key TEXT NOT NULL,
  source_path TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  block_id TEXT NOT NULL DEFAULT '',
  page INTEGER CHECK (page IS NULL OR (page >= 0 AND page <= 100000)),
  anchor_json TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'highlight' CHECK (kind IN ('highlight', 'note', 'question', 'bookmark')),
  color TEXT NOT NULL DEFAULT 'yellow' CHECK (color IN ('yellow', 'green', 'blue', 'pink')),
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'needs-review', 'archived')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_annotation_document ON annotations (document_key, updated_at);
CREATE INDEX idx_annotation_revision ON annotations (document_key, artifact_id, updated_at);
CREATE INDEX idx_annotation_user ON annotations (user_id, updated_at);

CREATE TABLE pdf_annotations_v2 (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  document_key TEXT NOT NULL,
  source_path TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  artifact_id TEXT NOT NULL DEFAULT '',
  block_id TEXT NOT NULL DEFAULT '',
  page INTEGER CHECK (page IS NULL OR (page >= 0 AND page <= 100000)),
  anchor_json TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'highlight' CHECK (kind IN ('highlight', 'note', 'question', 'bookmark')),
  color TEXT NOT NULL DEFAULT 'yellow' CHECK (color IN ('yellow', 'green', 'blue', 'pink')),
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'needs-review', 'archived')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_pdf_annot_document ON pdf_annotations_v2 (document_key, updated_at);
CREATE INDEX idx_pdf_annot_revision ON pdf_annotations_v2 (document_key, source_revision, updated_at);
CREATE INDEX idx_pdf_annot_user ON pdf_annotations_v2 (user_id, updated_at);

CREATE TRIGGER trg_users_updated AFTER UPDATE ON users BEGIN
  UPDATE users SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
END;
CREATE TRIGGER trg_profiles_updated AFTER UPDATE ON profiles BEGIN
  UPDATE profiles SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
END;
CREATE TRIGGER trg_favorites_updated AFTER UPDATE ON favorites BEGIN
  UPDATE favorites SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
END;
CREATE TRIGGER trg_conversations_updated AFTER UPDATE ON conversations BEGIN
  UPDATE conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
END;
CREATE TRIGGER trg_messages_updated AFTER UPDATE ON messages BEGIN
  UPDATE messages SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
END;
CREATE TRIGGER trg_annotations_updated AFTER UPDATE ON annotations BEGIN
  UPDATE annotations SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
END;
CREATE TRIGGER trg_pdf_annotations_v2_updated AFTER UPDATE ON pdf_annotations_v2 BEGIN
  UPDATE pdf_annotations_v2 SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
END;
