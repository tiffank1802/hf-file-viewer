-- Aggregate indexes for the recommendation groups queries (same-module,
-- cohort and explore popularity over type/date windows). Without these,
-- the 30/90-day aggregations scan the whole reco_events window.
CREATE INDEX idx_reco_type_time_path
  ON reco_events (type, created_at, path_key, file_path, user_id);
CREATE INDEX idx_reco_type_filepath_time
  ON reco_events (type, file_path, created_at, path_key, user_id);
