-- Canvas v2 sections and page backgrounds (worker/canvases.js).
--
-- Additive only: existing canvases get the 'dots' background and the
-- 'Notes' section by column default. The background enum is enforced
-- by the CHECK constraint (and validated by the Worker handler before
-- insert/update); section is a free-form label, clipped to 160 runes
-- by the handler. The new index serves the section-grouped list query
-- (user canvases ordered by section, then most recently updated).

ALTER TABLE canvases ADD COLUMN background TEXT NOT NULL DEFAULT 'dots' CHECK (background IN ('blank', 'dots', 'grid', 'lines'));
ALTER TABLE canvases ADD COLUMN section TEXT NOT NULL DEFAULT 'Notes';
CREATE INDEX idx_canvases_user_section ON canvases(user_id, section, updated_at DESC);
