-- Infinite-canvas notes for D1 sessions (worker/canvases.js).
--
-- One row per canvas owned by a `users.id` (D1 session user_id, as in
-- 0001). `elements_json` stores the serialized canvas elements array
-- ('[]' on creation); the shape/count/size bounds are enforced by the
-- Worker handler, not by SQL. `updated_at` is written explicitly by
-- the handler (`updated_at=CURRENT_TIMESTAMP`) on every PUT, so no
-- update trigger is needed here.
--
-- Additive only: no existing table is altered. Conversations and
-- messages already exist since 0001.

CREATE TABLE canvases (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  document_path TEXT NOT NULL DEFAULT '',
  elements_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_canvas_user_updated ON canvases (user_id, updated_at);
CREATE INDEX idx_canvas_user_document ON canvases (user_id, document_path);
