# Recommendation, AlphaXiv-style reader, and Liquid Glass — architecture study

**Status:** study (2026-12-13) with **H1 and H2 implemented the same day**
(flags still **off**): opt-in recommendation events + groups endpoint
(`worker/recommendations.js`, migrations `0002`–`0004` applied remotely
to empty tables), home rail + reader emissions, light/dark/system theme
with tokens and Liquid Glass guardrails; H2 adds the offline TF-IDF
sidecar (`scripts/reco-features.mjs` → `reco_doc_features`), `content`
and `also-read` groups (≥5-other-readers threshold preserved), CTR group
suppression, the reader Summary tab (coverage-labeled, document-scope
summary ask), figure/table explain actions in the structured view, and
same-module sidebar backlinks. H3 (embeddings, threaded discussions,
dark structured paper) is **not** started. Hypotheses `[Hn]` are
collected at the end; enabling any D1 flag remains governed by
`docs/CLOUDFLARE_USER_DB.md`.

Sources grounded in the current code: `docs/ALPHAXIV_INTERACTIVE_READER_PLAN.md`
(R0–R6 implemented), `docs/PARCOURS_LECTURE_ALPHAXIV.md`,
`docs/PDF_UNIFIED_READER.md`, `src/reader/*`, `src/services/readerMetrics.js`,
`worker/favorites.js`, `migrations/0001_users_schema.sql`,
`docs/CLOUDFLARE_USER_DB.md`, `backend/internal/appwrite/favorites.go`,
`space-huggingface/reader_pipeline.py`, `src/index.css`.

## 1. Recommendation and dynamic grouping from learning history

### 1.1 Signals that exist today vs signals to add

| Signal | Exists? | Reusable for recommendations? |
|---|---|---|
| Reader opens, first page, PDF errors, selection/assistant/citation/annotation **metrics** | Yes, **anonymized only** (`emitReaderMetric` → `POST /api/reader/metrics`, strict allowlist, no path, no user, no text) | No, as-is. The pattern is reusable; the data is not, and the endpoint must not be bent to carry identity. |
| Favorites add/remove/note | Yes, per account (Appwrite in prod; D1 slice in `worker/favorites.js` behind an **off** flag) | Yes, strong signal (see [H1] for the source decision while the D1 flag is off). |
| Annotations created (highlight/note/zone/trace) | Yes, per account (`pdf_annotations_v2` via Go, private rows) | Yes, as **counters by kind only** — never the body. |
| Library conversations/messages | Yes, per account (library chat persisted; the PDF-thread is **not** persisted, `history = []` in PDF mode) | Intent metadata only; never chat content. |
| Recents (≤30), personal tags, pinned folders | Yes, **local only** (`useExplorerPersonal`, `localStorage` per account/guest) | Guest cold-start on-device; not aggregatable. |
| Profile cohort (`promotion` 3A/4A/5A/Alumni/Staff × `filiere` GM/GC/GP/Autre) | Yes (Appwrite via `/api/auth/profile`); the D1 `profiles` mirror is still empty | Yes: explicit, auditable cold-start prior. |
| Reading progress / page reached / dwell | Ephemeral only (`session.setPage`, URL `?page=`) | No. To add, bucketed (below). |

New events to add on a **separate, account-scoped** pipeline:
`doc_open`, `doc_progress` (bucketed page ratio + dwell bucket),
`selection_created` (bucketed outcome only), `annotation_created`
(kind/color enum), `citation_opened` (target `path_key`),
`assistant_asked` (intent + scope enum), `favorite_added/removed`,
`search_clicked` (the clicked path, never the query text),
`preview_opened`, plus the feedback loop
`reco_impression / reco_clicked / reco_dismissed`.

### 1.2 Privacy contract (non-negotiable, already in the code)

1. Private notes never enter the AI context (« L'assistant ne reçoit ni
   notes, ni zones, ni tracés »). By extension: annotation bodies,
   selected text and asked questions must never enter the recommendation
   pipeline either. Emit only bounded metadata (enums, buckets,
   counters) — the same discipline as `readerMetrics.js` allowlists.
2. The existing metrics channel carries no path/text/user/question/note
   by design. The recommendation channel is separate: account-scoped,
   but with the same content hygiene (`path_key` + enums, no free text).
3. No silent relocation, and recommendations must be explainable from
   path keys (« même module que … »), never by quoting a user's (or a
   third party's) annotated content.

### 1.3 Storage: D1 in the Worker, not Appwrite

Recommendation is a SQL problem (per-`path_key` aggregates, 7d/30d
windows, decay, item–item co-occurrence `GROUP BY`). D1 does it in one
query; Appwrite row-permission access from Go would be N+1 application
work. The proven pattern already exists in `worker/favorites.js`:
`authenticate()` validates `enise_session` against Appwrite `/account`,
every statement binds `user_id` from the validated account, and there is
no Appwrite service key in the browser.

Explicit limits:

- The favorites flag (`USER_DB_FAVORITES_ENABLED`) is **off** and enabling
  it is NO-GO until the checklist in `docs/CLOUDFLARE_USER_DB.md` closes.
  Recommendations need their **own** flag (`USER_DB_RECO_ENABLED='1'`,
  same null-fallback pattern) and must never be enabled *because*
  favorites are. Decouple the two enablements.
- Go on Cloud Run **cannot read D1** (Worker binding only). Recommendation
  reads/writes live in the Worker only; no ranking in Go.
- [H1] Favorites-as-signal source while the D1 favorites flag is off:
  read best-effort through the existing Go API, or omit favorites from
  the MVP. Decide before coding.

### 1.4 Event schema and derived tables (proposed migration `0002_reco.sql`)

Client event (bounded, no free text):

```json
{ "v": 1, "type": "doc_progress", "pathKey": "<sha256(path)[0:32]>",
  "page": 14, "pageRatioBucket": "0.4-0.6", "dwellBucket": "30-120s",
  "kind": "pdf", "cohort": { "promotion": "3A", "filiere": "GM" } }
```

```sql
CREATE TABLE reco_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,               -- Appwrite id, like favorites.user_id
  type TEXT NOT NULL CHECK (type IN (
    'doc_open','doc_progress','selection_created','annotation_created',
    'citation_opened','assistant_asked','favorite_added','favorite_removed',
    'search_clicked','preview_opened','reco_impression','reco_clicked','reco_dismissed')),
  path_key TEXT NOT NULL DEFAULT '',   -- same derivation as favoritePathKey()
  file_path TEXT NOT NULL DEFAULT '',  -- display + module prefix
  kind TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',     -- intent/kind/color enum, never text
  page INTEGER NOT NULL DEFAULT 0,
  bucket TEXT NOT NULL DEFAULT '',     -- pageRatioBucket / dwellBucket / selectionLengthBucket
  promotion TEXT NOT NULL DEFAULT '' CHECK (promotion IN ('','3A','4A','5A','Alumni','Staff')),
  filiere  TEXT NOT NULL DEFAULT '' CHECK (filiere IN ('','GM','GC','GP','Autre')),
  reco_group TEXT NOT NULL DEFAULT '',
  reco_rank INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_reco_user_time ON reco_events(user_id, created_at);
CREATE INDEX idx_reco_path_time ON reco_events(path_key, created_at);
CREATE INDEX idx_reco_cohort    ON reco_events(filiere, promotion, created_at);

-- Daily rollups (SQL on demand in MVP, materialized later)
CREATE TABLE reco_doc_daily (
  path_key TEXT NOT NULL, file_path TEXT NOT NULL, day TEXT NOT NULL,
  opens INTEGER NOT NULL DEFAULT 0, annotations INTEGER NOT NULL DEFAULT 0,
  assistant INTEGER NOT NULL DEFAULT 0, favorites INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (path_key, day)
);

-- Item-item co-occurrence (v1.5, support threshold)
CREATE TABLE reco_cooccur (
  a_key TEXT NOT NULL, b_key TEXT NOT NULL, support INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (a_key, b_key)
);

-- Document descriptors for TF-IDF/clusters (filled offline, §1.7)
CREATE TABLE reco_doc_features (
  path_key TEXT PRIMARY KEY, file_path TEXT NOT NULL,
  terms_json TEXT NOT NULL DEFAULT '{}',  -- top-40 terms -> weights, title>headings>text
  cluster_id TEXT NOT NULL DEFAULT '', module_key TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

Retention [H2]: purge raw `reco_events` after 180 days (daily rollups
survive, anonymized by aggregation); full deletion on request is
`DELETE FROM reco_events WHERE user_id = ?`. Opt-out is client-side:
the user stops emitting (and sends an empty cohort), no `profiles`
column is needed while the D1 mirror is empty.

### 1.5 Candidates, ranking, groups

Four candidate sources, all computable in SQL/Worker at this scale:

1. **Path rules (strongest here):** the bucket path already encodes the
   curriculum (`GM/3A GM/S5/Transmission de puissance/…`). Ancestors,
   siblings and cousins of the last opened module are direct candidates
   with zero ML.
2. **Cohort popularity:** decayed popularity of `path_key`s in the same
   `(filiere, promotion)` over 30 days, deduplicated by distinct users.
3. **Content (TF-IDF):** cosine similarity between the seed document
   (last opened / favorited) and `terms_json`.
4. **Item–item co-occurrence:** « readers of A opened B », with a minimum
   support threshold (§1.7).

Ranking is a normalized, explainable linear blend, re-weighted later by
the feedback loop:

```text
score = 0.35·sim_tfidf + 0.25·pop_cohort_decay + 0.20·same_module
      + 0.10·cooccur + 0.10·own_recency − recent_impression_penalty
```

with `exp(-age_days/14)` decay `[H2: verify math functions exist in D1,
else fetch daily aggregates and decay in JS]`, then MMR diversity
(no two items of the same cluster in the first 3 of a group) and
ε-greedy exploration at 15% [H2: tune on measured CTR]. Every item
returns a server-generated natural-language `reason` built from path
keys, never from annotated content. Dynamic grouping is delivered as
named groups, not one flat feed:

```json
{ "groups": [
  { "id": "continue",    "title": "Reprendre",                 "items": ["…"] },
  { "id": "same-module", "title": "Même module que …",          "items": ["…"] },
  { "id": "cohort",      "title": "Populaire en 3A GM (7 j)",   "items": ["…"] },
  { "id": "explore",     "title": "À explorer",                 "items": ["…"] } ] }
```

### 1.6 Pipeline

```text
CLIENT (React)                                WORKER (Cloudflare)              D1 (enise-users)
──────────────                                ───────────────────              ────────────────
useLibrary / reader / chat
  │  bounded events (enums, buckets,     ┌──► POST /api/recommendations/events ──► reco_events
  │  path_key — NO free text)            │    (Appwrite auth, fail-closed rate limit,
  │                                      │     favorites.js pattern: authenticate(),
  │                                      │     capped JSON body, prepare/bind)
  ├─ doc_open/progress/annotation ─────►│    SQL: 7d/30d rollups, decay,
  │    (never body/quote/question)       │    same-module (file_path prefix),
  │                                      │    co-occurrence (support threshold)
  │        GET /api/recommendations      │◄── reco_doc_features (offline TF-IDF)
  │◄── groups[] + reasons + ranks ───────┤    reco_doc_daily / reco_cooccur
  │                                      │
  ├─ reco_impression/click/dismiss ─────►│    → re-weighting (v1.5)
  │                                      └──────────────────────────────────────► feedback

OFFLINE BATCH: space-huggingface/reader_pipeline.py
  document.json + chunks.jsonl ──► TF-IDF top-40 (title, headings, text)
                                 ──► reco/v1/features.jsonl (derived bucket)
                                 ──► loaded by the Worker read-only (KV/free, TTL)
```

The handler follows `handleFavoritesRequest` exactly: return `null`
(flag off → caller falls back to today's static sections), CSRF guard +
fail-closed limiter on writes, `authenticate()` first, every statement
scoped by `user_id`, `Cache-Control: no-store` on the GET.

```js
// worker/recommendations.js — skeleton aligned on favorites.js (excerpt)
export async function handleRecommendationsRequest(request, env, deps = {}) {
  const pathname = requestPathname(request);
  if (!pathname?.startsWith('/api/recommendations')) return null;
  if (!env?.USER_DB || env.USER_DB_RECO_ENABLED !== '1') return null; // same gate as favorites.js
  // POST /events: CSRF guard + fail-closed limiter, authenticate(), then
  const SQL_INSERT_EVENT =
    'INSERT INTO reco_events (id,user_id,type,path_key,file_path,kind,action,page,bucket,promotion,filiere,reco_group,reco_rank) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)';
  // GET /: authenticate(), bounded SQL candidates, MMR, reasons, no-store
}
```

```sql
-- Recent cohort popularity, deduplicated (decay in JS if D1 math is unavailable)
SELECT path_key, file_path, day, COUNT(DISTINCT user_id) AS readers
FROM reco_events
WHERE promotion = ?1 AND filiere = ?2 AND day >= date('now','-30 days')
GROUP BY path_key, day ORDER BY day DESC LIMIT 60;
```

### 1.7 Algorithms compared — and where embeddings can live in this stack

| Approach | Data needed | Cost here | Verdict |
|---|---|---|---|
| Path rules + cohort popularity | Events + prefixes | ~Zero, pure SQL | **MVP.** The corpus is already taxonomized by path; most reliable signal at small N. |
| TF-IDF cosine (document) | Existing Docling `document.json`/`chunks.jsonl` | Deterministic batch | **v1.5.** Go already has FR stopwords + light BM25-style scoring (`retrieve.go`); tokenization is solved in-repo. |
| Document-level embeddings | Title + outline (not chunks) | Low via Workers AI | **v2, conditional** (below). |
| Chunk-level embeddings + Vectorize | Every chunk of the corpus | Index to maintain | **Non-goal for MVP/v1.5:** recommendation is document-level; the AI plan already excluded a corpus-wide embedding campaign. |
| User–user CF / matrix factorization | Dense-ish matrix | — | **Rejected.** At ENISE cohort scale (rollout measured in hundreds of opens), users are too few and too correlated with promotion; "similar users" would risk identifying a 3A GM student — a leak, not a feature. The meaningful user clusters are explicit: `(filiere, promotion)`. |
| Item–item co-occurrence | Aggregated events | SQL `GROUP BY` | **v1.5**, with minimum support (e.g. ≥5 distinct users, else no candidate) and smoothing. Defensible item-centered CF at small N. |
| Offline document clustering | TF-IDF or embeddings | Batch | **Yes** (group labels). Offline **user** clustering: **no** — explicit cohorts suffice and are auditable. |

Embedding locations in this stack (none exists for this need today):

1. **Worker + `env.AI` binding** (preferred if ever needed): `wrangler.jsonc`
   declares no AI binding today (KV, D1, ratelimit only). Add
   `"ai": {"binding": "AI"}` and call a `@cf/baai/bge-m3`-class model
   [H3: verify catalog/pricing/limits at integration time]. Unique
   advantage: co-located with D1 (and Vectorize if chunk search is ever
   justified). Go cannot use it.
2. **Go → Workers AI REST:** the pattern exists (`chat.go`,
   `workersAIEndpoint`), but Go cannot read D1, so vectors would have to
   transit through the derived bucket — longer chain, zero gain at
   document level. Never for recommendations.
3. **Docling pipeline (Python Space):** artifacts are produced there in
   batch, but adding an embedding model to the free Space is the riskiest
   option for the smallest gain [H4: free-tier RAM/time unknown; the
   pipeline README already warns the corpus may need faster hardware].

Firm recommendation: deterministic TF-IDF batch (location 3 reduced to
lexical computation, no new model) for v1.5; document-level embeddings
via location 1 in v2 **only if** measured reco recall shows a TF-IDF
ceiling.

### 1.8 Cold start, diversity, feedback

- **Anonymous:** no account events. Fallback = existing static curriculum
  groups (`config.js`: 3A/4A/5A GM cards, SolidWorks) + on-device local
  recents (`useExplorerPersonal`, ≤30). No cross-device identification.
- **New account:** prior = profile `(filiere, promotion)` if present,
  else derived from the first opened path prefix (`GM/3A GM/…` reveals
  the cohort without asking). Most robust cold start here; needs no D1
  `profiles` mirror.
- **New document:** TF-IDF similarity to module siblings + "recently
  added to bucket" boost (the Worker already knows index `mtime`s).
- **Diversity/serendipity:** MMR across groups + an ε exploration slot
  filtered by filière only, never by promotion — an explicit
  anti-lock-in measure.
- **Feedback:** `reco_impression` (with group + rank), `reco_clicked`,
  `reco_dismissed` from the home UI. v1: anti-repetition suppression.
  v1.5: per-source weights adjusted by CTR per group (no per-user
  learning — insufficient data, and unnecessary).

### 1.9 Phasing

- **MVP (S):** opt-in D1 events + groups endpoint (path rules + cohort +
  resume), home rail above `CategoryGrid` (which stays the cold-start
  fallback), opt-out + purge.
- **v1.5 (M):** TF-IDF sidecar + clusters + thresholded co-occurrence +
  CTR-weighted feedback.
- **v2 (M, conditional):** document-level Worker embeddings only if the
  recall metric justifies it. Nothing else is bought before that proof.

## 2. AlphaXiv-style reader: verified inventory, options, recommendation

### 2.1 What already exists (verified in code)

| AlphaXiv-like capability | Real state | Evidence |
|---|---|---|
| Full-screen 3-pane reading space | **Yes** | `DocumentWorkspace.jsx`: 246px / flexible / 380px grid, exclusive mobile drawers, 60dvh assistant bottom sheet |
| PDF.js + selectable text layer | **Yes** | `PdfReader.jsx`: canvas + `TextLayer`, same-origin worker, Range transport |
| Page virtualization | **Yes, at render level** | IntersectionObserver `rootMargin 1100px`, DPR caps (1.5 mobile / 2 desktop), `contain` + `content-visibility`. Nuance: all page shells are mounted in DOM (`Array.from(numPages)`) — a 2000-page PDF remains a risk [H5: unmeasured]. |
| Verified metadata overlay | **Yes, strict** | `pdfTextOverlay.js`: **unique** match required on the page, else navigation stops at the page; "verified" = matching source revision (strong ETag or SHA-256 ≤64 MiB) + unique match |
| Margin annotations | **Partial** | Sidebar list with colored edge (`AnnotationPanel`); no AlphaXiv-style margin glyphs on the PDF page |
| Highlight + private notes, geometry | **Yes** | `pdf-anchor/v1` (PDF-space segments, bounded), `pdf-geometry/v1` zone/trace ≤160 pts, separate `pdf_annotations_v2`, `needs-review` status with no silent relocation, JSON export |
| Streaming AI assistant + clickable citations | **Yes** | SSE, transient stream previews → final citations, click = page + exact segments when present, explicit selection/page/document scope |
| Outline | **Yes** | Docling outline filtered to `page ≤ pageCount` |
| Structured Docling view | **Yes for non-PDF** (PDF = PDF-only by decision) | `BlockRenderer`: hierarchical headings, scrollable tables, lazy figures, formulas as `<code role="math">` — **no KaTeX/MathML** |
| Local text index + honest coverage | **Yes** | ≤600 pages / 6M chars, excerpts ≤6, "non exhaustif" labeling, scanned-PDF signaling |

### 2.2 What is missing vs AlphaXiv

- **Threaded margin discussions:** absent. No thread table, no shared
  visibility.
- **Shared/public annotations, author profiles, subscriptions,
  notifications:** absent **by contract** (initial plan §18 excludes the
  social layer; `PARCOURS_LECTURE_ALPHAXIV.md` defers it explicitly).
  This is a decision to reverse knowingly — with moderation — not a lag.
- **Persistent summaries:** no `study/v1` artifact served as a tab yet
  (library-assistant `summary` intent + Go sampling exist; the
  map-reduce per-section summary with coverage report is specified in
  the AI study plan, not delivered).
- **Interactive figures:** `FigureBlock` is a static `<img>` + caption.
  No zoom/pin, no "ask about this figure", no figure→text anchoring
  beyond the block.
- **Interactive tables:** parsing + 2D scroll only. No cell selection,
  no sort, no per-cell AI action.
- **Backlinks / document graph:** absent beyond intra-document citations.

### 2.3 Options and recommendation

| Criterion | A. Full rewrite | B. Modular overlay (current trajectory) | C. Hybrid |
|---|---|---|---|
| `pdf-anchor/v1` + verified revision | **Lost/rebuilt** | Preserved as-is | Preserved (PDF) |
| Tauri transport (256 KiB Range, strong ETag, 409) | To re-prove per WebView | Unchanged | Unchanged (PDF) |
| Low-end school performance | Unknown, regression risk | Already tuned (DPR, render cancellation, 1100px margin) | Same as B |
| Test surface | Everything rewritten (the 3-engine Playwright PDF integration suite is an asset) | Existing tests reused | Same as B |
| Time to first gain | Weeks with no deliverable | Incremental gains | Incremental |
| Lock-in | New framework (EmbedPDF was already evaluated and set aside in `PARCOURS…`) | No new reader dependency | Isolated structured widgets only |

**Recommendation: B, with a C bounded to the structured view only.** The
PDF.js reader + anchors + revision verification is this repo's
differentiating asset; rewriting it would buy margin discussions at the
price of the only thing that makes citations and annotations *trustworthy*
here. Concretely, still modular:

- **Summaries:** serve `study/v1` (map-reduce from the AI study plan) in
  a `ReaderSidebar` tab, rendered with existing citations — zero anchor
  changes.
- **Interactive figures/tables:** add actions to existing blocks
  (`FigureBlock`/`TableBlock`: "Expliquer cette figure" via assistant
  scope + `blockId`, cell selection → structured anchor). This is the
  bounded hybrid part, limited to `structured/`.
- **Backlinks:** recommendation clusters (§1) provide a light doc→doc
  graph (« same module continues » in the sidebar), no graph engine.
- **Threads:** only after a governance decision (§2.2). If ever: a new
  `annotation_threads` table referencing `(document_key, anchor)` with
  `visibility IN ('private','cohort')` — current anchors/permissions stay
  the foundation; shared visibility is an addition, not a migration.

## 3. "Liquid Glass 2027" design direction for this application

### 3.1 Verified current state (neither virgin nor dark-ready)

- Already very "glass" in light mode: `--glass: rgba(255,255,255,.76)`,
  `.glass-panel` blur 24px saturate 145%, scrolled header blur 22px,
  reader `--reader-glass .88` blur 18px. The code comment already
  assumes light glass and forbids blurring the PDF behind the assistant.
- **No dark theme:** `index.html` declares `color-scheme: light`, reader
  fields force `color-scheme: only light` (to stay readable in dark
  WebViews), and surfaces are hard-coded hex throughout `index.css`.
  No `[data-theme]`, no `prefers-color-scheme`.
- Accessibility present but partial: `prefers-reduced-motion` (global +
  reader + structured), `prefers-contrast: more` and `forced-colors`
  **for the reader only**. `prefers-reduced-transparency`: **absent**.

Conclusion: Liquid Glass here is not a restyle. It is (1) a semantic
token layer light/dark/system, and (2) a placement discipline for glass.
Both fit the current approach (single layered `index.css`, custom
properties on `:root` and `.document-workspace`).

### 3.2 Placement rules (the core of the proposal)

| Surface | Glass? | Reason |
|---|---|---|
| PDF page (`.reader-pdf-page`, canvas + text layer + `multiply` highlights) | **Forbidden** | Reading surface; any blur/alpha degrades text contrast and highlight rendering. The page stays **white paper in dark theme too** (fidelity to the original document — an explicit decision, §3.3). |
| Document scroll container (`.reader-document`) and structured view (`.structured-document`) | **Forbidden** | Large scrolling surfaces: `backdrop-filter` repaints per scrolled pixel. On low-end school laptops and Tauri WebViews this is the fastest route to jank. |
| Long-list cards (`.category-card`, future reco cards, search results) | **No** (opaque tint) | Glass only makes sense on small floating chrome. A grid scrolling with the page must not pay one blur per card. |
| Scrolled site header, reader header (`.reader-header::before`), selection toolbar, mobile drawers/bottom-sheets, popovers | **Yes, bounded** | Small areas over a static or slowly-moving background. Exactly the current usage — keep it. |
| Desktop sidebar/assistant (adjacent columns, not overlays) | Near-opaque tint suffices | Blur there blurs nothing that moves: cost without benefit. Keep real glass only for the mobile overlay (already capped at 12px ≤760px). |
| Modals/backdrops | **Yes, small radius** | Transient surface, no continuous scrolling behind it. |

Implementation rule: `backdrop-filter` only on elements with **no
scrolling ancestor** between them and the backdrop, radius ≤18px
desktop / ≤12px mobile, never on an element containing long scrolling
text.

### 3.3 Semantic tokens (light/dark) — validate measured contrast before shipping

Dark hex values below are **starting points**; every text/background
pair must measure ≥4.5:1 (body text) and ≥3:1 (large text/UI) before
delivery [H6: ratios are not certified by hand — a tooled audit is an
acceptance criterion].

| Token | Light (existing) | Dark (new) | Usage |
|---|---|---|---|
| `--bg` | `#f5f8f4` | `#0c1713` | page background |
| `--surface` | `#ffffff` | `#14241d` | cards, opaque panels |
| `--surface-translucent` | `rgba(255,255,255,.76)` (current `--glass`) | `rgba(20,36,29,.78)` | glass chrome only (§3.2) |
| `--reader-glass` | `rgba(252,255,254,.88)` | `rgba(18,32,26,.88)` | reader panels |
| `--ink` / `--ink-soft` / `--ink-faint` | `#14251f / #5c6b65 / #84908b` | `#e9f4ee / #a9c2b5 / #7d968a` | text |
| `--accent` (`--green`) | `#007a5e` | `#57c79d` (lightened for dark) | actions, focus |
| `--line` / `--reader-edge` | `rgba(29,71,58,.11)` / `.23` | `rgba(190,230,210,.18)` | borders |
| `--paper` | `#ffffff` | `#ffffff` **unchanged** | PDF page + structured paper v1 |
| `--shadow-sm/md/lg` | existing | existing (alpha raised) | elevation |
| `--radius-sm/md/lg` | `12 / 20 / 28px` | unchanged | geometry |
| `--blur-chrome` | `18px saturate(145%)` | unchanged | sole `backdrop-filter` value |

```css
/* src/index.css — theme layer in @layer base, after existing :root */
:root { color-scheme: light; }
:root[data-theme="dark"] {
  color-scheme: dark;
  --ink:#e9f4ee; --ink-soft:#a9c2b5; --ink-faint:#7d968a;
  --green:#57c79d; --green-dark:#8fe3c3; --green-deep:#0e3b2d; --green-pale:#173128;
  --line:rgba(190,230,210,.16); --glass:rgba(20,36,29,.78);
}
:root[data-theme="dark"] body { background:#0c1713; }
:root[data-theme="dark"] .document-workspace {
  --reader-glass:rgba(18,32,26,.88); --reader-edge:rgba(190,230,210,.20);
}
/* Fields stop forcing "only light": they inherit the resolved theme.
   The PDF page stays --paper white in both themes. */
.reader-page-controls input,
:is(.library-chat-form,.reader-assistant-form,.reader-note-composer) textarea {
  color-scheme: inherit; background-color: var(--surface); color: var(--ink);
}
@media (prefers-reduced-transparency: reduce) {
  :is(.glass-panel,.site-header.is-scrolled,.reader-sidebar,.reader-assistant,
      .reader-header::before,.reader-selection-toolbar,.modal-backdrop) {
    backdrop-filter:none; -webkit-backdrop-filter:none;
    background:var(--surface);
  }
}
@media (prefers-contrast: more) { /* extend the existing reader-only block to all chrome */
  :is(.glass-panel,.reader-sidebar,.reader-assistant,.site-header.is-scrolled) {
    background:var(--surface); border-width:2px;
  }
}
```

Theme resolver (light/dark/system), applied before first paint to avoid
FOUC. The inline copy in `index.html` duplicates 4 lines **on purpose**
(anti-FOUC); `main.jsx` is the source of truth for later changes:

```js
// index.html inline (before the module) + main.jsx
const stored = localStorage.getItem('enise-theme'); // 'light' | 'dark' | 'system' | null
const resolve = (pref) =>
  pref === 'light' || pref === 'dark' ? pref
  : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
function applyTheme() {
  document.documentElement.dataset.theme = resolve(stored ?? 'system');
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
}
```

In Tauri WebViews, `matchMedia('(prefers-color-scheme: dark)')` follows
the OS setting — no extra native channel needed [H7: confirm per target
WebView (macOS/iOS/Android/Windows); current code already relies only on
`matchMedia` for mobile detection].

### 3.4 Components (snippets compatible with existing classes)

No new class names are needed: re-theme existing surfaces.

```css
/* Reader header: existing ::before pattern, value driven by theme token */
.reader-header::before { background: var(--reader-glass); backdrop-filter: blur(var(--blur-chrome)); }
/* Desktop sidebar/assistant: opaque tint (no blur over static background) */
@media (min-width: 761px) {
  .reader-sidebar, .reader-assistant { background: var(--surface); backdrop-filter: none; }
}
/* Cards (categories, reco): opaque, never glass in a scrolling list */
.category-card, .reco-card { background: var(--surface); backdrop-filter: none; }
/* Mobile: glass stays, capped, never on the PDF zone */
@media (max-width: 760px) {
  .reader-assistant { backdrop-filter: blur(12px) saturate(135%); } /* already the case */
  .reader-document, .reader-pdf-page { backdrop-filter: none; }      /* explicit guardrail */
}
```

Pre-existing perf debt found in the code: `.page-aurora span { filter:
blur(10px) }` keeps three permanently blurred halos behind the scrolling
page — treat in the same lot (replace with plain gradients without
`filter`, or mask under `prefers-reduced-transparency`).

## 4. Prioritized roadmap (3 horizons)

| Horizon | Deliverables | Effort / risk | Exit condition |
|---|---|---|---|
| **H1 — Safe foundations** | (a) Opt-in D1 reco events + groups endpoint (path rules + cohort + resume), home rail, opt-out + purge; (b) light/dark/system theme middleware + tokens + generalized `prefers-reduced-transparency`; (c) glass guardrails (§3.2: remove desktop-column blur, aurora) | (a) M / **medium** risk (D1 activation already NO-GO in `CLOUDFLARE_USER_DB.md`: reco inherits a separate flag); (b) S–M / low; (c) S / low | Reco flag off by default; measured contrast; 2-account isolation test like favorites |
| **H2 — Relevance** | (a) TF-IDF sidecar + clusters + thresholded co-occurrence + CTR feedback; (b) reader: `study/v1` summary tab, AI actions on structured figures/tables, "same module" backlinks in sidebar | (a) M / medium (sidecar quality, thresholds); (b) M / low (modular, anchors unchanged) | Measured reco recall ≥ rules baseline; summaries always labeled partial when coverage < 100% |
| **H3 — Conditional** | (a) Document-level Worker embeddings (+Vectorize only if chunk need proven); (b) threaded discussions **iff** governance decision (visibility, moderation); (c) dark structured paper | (a) M / cost to re-verify [H3]; (b) L / **high** risk (governance, not tech); (c) S / medium (formula contrast) | Each item needs its prior proof; default = do nothing |

## 5. Explicit non-goals

- No social network, feed, public profiles, subscriptions or
  notifications (restates AlphaXiv plan §18).
- No public/shared annotations before a separate governance decision;
  "private by default, never into the AI" remains the norm.
- No user–user collaborative filtering or matrix factorization at this
  scale.
- No chunk-level embeddings or Vectorize in H1/H2; no embedding call
  from Go for recommendations.
- No visitor-triggered Docling conversion, no on-demand OCR (unchanged).
- No PDF reader rewrite and no new PDF framework; no changes to
  `pdf-anchor/v1` / `pdf-geometry/v1` schemas or `pdf_annotations_v2`.
- No dark PDF paper (the page stays white); no glass on reading,
  scrolling, card-list, or 3D-canvas surfaces.
- No anonymous cross-device tracking; guest recents stay on-device.
- No D1 activation (favorites or reco) until the
  `CLOUDFLARE_USER_DB.md` checklist (list limiting/WAF, set-equality
  backfill, 2-account test) is closed.

## 6. Hypotheses to verify before implementation

- **[H1]** Favorites-signal source for reco while the D1 switch is off
  (Go best-effort read vs MVP omission).
- **[H2]** Constants (180-day retention, co-occurrence support, ε
  exploration, 14-day half-life): starting values, tune on measurements.
- **[H3]** Workers AI catalog/pricing/limits for an embedding model (no
  AI binding in `wrangler.jsonc` today).
- **[H4]** Free Space capacity for extra compute in `reader_pipeline.py`
  (lexical TF-IDF presumed safe; an embedding model is not).
- **[H5]** DOM cost of very large PDFs (all page shells mounted) on
  low-end hardware.
- **[H6]** Real contrast ratios of the proposed dark pairs (§3.3).
- **[H7]** `prefers-color-scheme` behavior in each target Tauri WebView.
