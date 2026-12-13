-- Document features for content-based recommendations (v1.5, study §1.4).
--
-- This table is filled offline by scripts/reco-features.mjs; the operator
-- loads the generated SQL with:
--   npx wrangler d1 execute enise-users --remote --file=<generated.sql>
-- Co-occurrence ("readers of A also read B") is computed on demand in the
-- Worker (see SQL_ALSO_READ in worker/recommendations.js); there is no
-- stored co-occurrence table in v1.5.

CREATE TABLE reco_doc_features (
  path_key TEXT PRIMARY KEY, file_path TEXT NOT NULL,
  terms_json TEXT NOT NULL DEFAULT '{}',  -- top-40 terms -> weights, title>headings>text
  cluster_id TEXT NOT NULL DEFAULT '', module_key TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
