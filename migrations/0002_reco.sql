-- Recommendation events (H1 MVP, study §1.4).
--
-- Raw events retention is operational: purge rows older than 180 days with
--   DELETE FROM reco_events WHERE created_at < date('now','-180 days');
-- (run on a schedule outside this migration). Full deletion on request is
--   DELETE FROM reco_events WHERE user_id = ?;
-- Daily rollups, co-occurrence, and document features are deferred to v1.5:
-- no reco_doc_daily / reco_cooccur / reco_doc_features tables in the MVP.

CREATE TABLE reco_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN (
    'doc_open','doc_progress','selection_created','annotation_created',
    'citation_opened','assistant_asked','favorite_added','favorite_removed',
    'search_clicked','preview_opened','reco_impression','reco_clicked','reco_dismissed')),
  path_key TEXT NOT NULL DEFAULT '',
  file_path TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',
  page INTEGER NOT NULL DEFAULT 0,
  bucket TEXT NOT NULL DEFAULT '',
  promotion TEXT NOT NULL DEFAULT '' CHECK (promotion IN ('','3A','4A','5A','Alumni','Staff')),
  filiere TEXT NOT NULL DEFAULT '' CHECK (filiere IN ('','GM','GC','GP','Autre')),
  reco_group TEXT NOT NULL DEFAULT '',
  reco_rank INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_reco_user_time ON reco_events(user_id, created_at);
CREATE INDEX idx_reco_path_time ON reco_events(path_key, created_at);
CREATE INDEX idx_reco_cohort ON reco_events(filiere, promotion, created_at);
