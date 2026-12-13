# Cloudflare user database (D1)

A fresh Cloudflare D1 database for user data was provisioned directly in
Cloudflare on 2026-12-13. Schema and binding first; a favorites runtime slice
has since been added behind an opt-in flag (see below). The flag is **not**
set in `wrangler.jsonc`, so production behavior is unchanged.

## Provisioned resources

| Item | Value |
| --- | --- |
| Database name | `enise-users` |
| Database ID | `e8598017-3ffd-465c-a0c3-6f75b82330fa` |
| Jurisdiction | EU |
| Worker binding | `USER_DB` (`env.USER_DB`) |
| Migrations directory | `migrations/` |
| Applied migration | `0001_users_schema.sql` (applied with `--remote`) |

The binding is declared in `wrangler.jsonc` under `d1_databases`. The
pre-existing empty D1 database named `tongue` is unrelated and was not
modified.

## Schema

`migrations/0001_users_schema.sql` mirrors the Appwrite model defined in
`scripts/appwrite-spec.js`:

| D1 table | Appwrite source |
| --- | --- |
| `users` | New minimal identity table (Appwrite Auth has no table) |
| `profiles` | `profiles` |
| `favorites` | `favorites` |
| `conversations` | `conversations` |
| `messages` | `messages` |
| `annotations` | `annotations` |
| `pdf_annotations_v2` | `pdf_annotations_v2` |

Mapping rules and deliberate omissions:

- Appwrite `$id` / `$createdAt` / `$updatedAt` become `id` / `created_at` /
  `updated_at`; `updated_at` is maintained by triggers.
- `user_id` holds the Appwrite user ID for now. There is intentionally **no
  password column**: authentication still lives in Appwrite Auth.
- No foreign key to `users` yet, because the table starts empty while
  existing rows are keyed by Appwrite IDs.
- Appwrite enums become `CHECK` constraints, booleans become `0`/`1`
  integers, and the fulltext index on `favorites(title, note)` is not
  ported (use `LIKE` until an FTS5 table is justified).

All tables were verified empty after applying the migration, then probed with
one inserted user/profile/favorite/PDF annotation that was deleted again.

## Current state

- New accounts (email, password, name) are created in **D1** by the
  Worker auth slice (see *D1 authentication* below, enabled
  2026-12-13). Legacy Appwrite accounts keep working through the Go
  proxy fallback while their session cookies are Appwrite-issued —
  currently blocked by the Appwrite project pause (see below).
- Profiles still live in the Appwrite database `enise_docs`, accessed
  by the Go API, for legacy accounts. D1-native profiles, annotations
  (`annotations`, `pdf_annotations_v2`), assistant conversation history
  (`conversations`, `messages` — saved by the client after each streamed
  exchange; generation itself stays in Go) and infinite-canvas notes
  (`canvases`, migration `0006`) live in D1. Legacy Appwrite
  conversations remain Go/Appwrite-owned until backfilled.
- Favorites slice implemented in `worker/favorites.js`, wired in
  `worker/index.js`, same JSON contract as Go `/api/favorites*`, rows
  scoped by `user_id` in SQL. **Enabled 2026-12-13**
  (`USER_DB_FAVORITES_ENABLED=1`): D1 sessions are validated locally,
  Appwrite sessions still validate against Appwrite `/account` and
  read/write the D1 table under the Appwrite user id.

## Enabling favorites on D1 (procedure, was not done by default)

Enabled on 2026-12-13 together with D1 auth (Appwrite project paused,
so legacy favorites cannot be backfilled until it is restored). The
checklist below remains the reference for the remaining gaps
(WAF/list limiting evidence, backfill set-equality for legacy rows).

0. **Confirm the flag is off before deploying this code:** the `USER_DB`
   binding is already in the production config, so check the Cloudflare
   dashboard (and `wrangler.jsonc`) has **no**
   `USER_DB_FAVORITES_ENABLED=1` before deploying Worker code that reads
   it. Deploying with the flag unset is fine; flipping it is not.
   **Warning:** the public `GO_API_ORIGIN` lets any session holder call
   the Go API directly, bypassing this gate entirely — a known
   split-brain source (writes can land in Appwrite while the Worker
   serves D1) until Cloud Run ingress is restricted.
1. **Backfill** favorites from Appwrite `enise_docs` into D1, preserving
   row ids as the D1 `id` and user ids as `user_id`. Verify by sorted
   `(user_id,path_key,id)` SET equality between Appwrite and D1 — not by
   counts alone, which can hide swapped or missing rows. Run a final
   delta-sync in a low-traffic window immediately before the flip so
   rows written to Appwrite after the bulk backfill are not stranded.
2. **Set the flag:** add `"USER_DB_FAVORITES_ENABLED": "1"` to `vars` in
   `wrangler.jsonc` and deploy the Worker (`npx wrangler deploy`), or set
   it in the Cloudflare dashboard under the Worker's variables. (The
   legacy `wrangler vars put` flow is deprecated in Wrangler 4; prefer the
   config/dashboard route.) This is a plain flag, not a secret.
3. **Smoke test** with two test accounts: add / list / remove / note on
   favorites, and confirm cross-account isolation (each account only sees
   its own rows).
4. **Rollback:** unset `USER_DB_FAVORITES_ENABLED` and redeploy. Go/Appwrite
   rows are untouched during the slice because writes go to D1 only when
   enabled — **warn:** favorites created while the flag was enabled live
   only in D1, so rollback loses visibility of those until they are
   backfilled back to Appwrite.

## Known gaps

- Rate limiting: mutation limiter binding implemented fail-closed
  (10/min/IP, mirroring Go's `authHits`) — without the binding,
  mutations return `503` instead of calling Appwrite. The list (`GET`)
  path is limited by the same binding when present (it is deployed);
  a dedicated WAF rule for the list path remains recommended hardening.
  The favorites flag was enabled on 2026-12-13 together with D1 auth
  (below) after the Appwrite project paused (signup/login 403
  `project_paused`); Appwrite-side favorites of legacy users remain
  invisible until those accounts are restored/backfilled.
- Remove is always `200` (idempotent, Go parity), even when the row is
  already gone or belongs to someone else. Only the note update `404`s
  on an unknown or foreign row — a deliberate deviation from the Go
  contract, kept because it avoids confirming nothing to other users.
- Profiles still run on Appwrite/Go for legacy accounts. Favorites,
  annotations, conversation history and canvases have Worker/D1 slices
  for D1 sessions (chat *generation* stays in Go; the client persists
  completed exchanges to D1 afterwards, and guest exchanges are cached
  on-device then flushed after login — see `docs/OFFLINE_MUTATION_QUEUE.md`
  for the analogous queue rules).

## D1 authentication (enabled 2026-12-13)

Accounts are now created **directly in Cloudflare D1** by the Worker
(`USER_DB_AUTH_ENABLED=1` in `wrangler.jsonc` vars, with
`USER_DB_FAVORITES_ENABLED=1`): `POST /api/auth/signup|login|logout|
profile|password` and `GET /api/auth/session` are handled by
`worker/auth.js` when the `enise_session` cookie is a D1 token (`d1_…`);
all other cookies (legacy Appwrite sessions, verify/recover) still fall
through to the Go proxy. Passwords are PBKDF2-HMAC-SHA256 (600k
iterations total, per-user salt, format `pbkdf2-sha256$…` in
`users.password_hash`); derivation is chained in ≤100k-iteration rounds
because remote workerd rejects a single `deriveBits` call above 100000
iterations (verified live 2026-12-13 — local workerd accepts 600k,
which hid the bug until production smoke). Sessions are 30-day tokens stored SHA-256-hashed
in `sessions`. Migration `0005_auth.sql` was applied remotely before
enabling. Rate limiting: `AUTH_LIMITER` binding (10/min/IP, namespace
`2103`), fail-closed on signup/login/profile/password.

Migration semantics for pre-existing Appwrite users:

- Their Appwrite passwords cannot be migrated (not exportable). A
  backfilled D1 row has `password_hash = NULL` + `must_reset_password
  = 1`; an operator sets a temporary hash with
  `scripts/set-d1-user-password.mjs --email <email> --apply`
  (`D1_TEMP_PASSWORD` env var), the user logs in once (restricted
  session, `mustReset: true`), and changes the password in the existing
  profile UI — rotation revokes all prior sessions.
- While the Appwrite project is paused, legacy logins fail (403
  `project_paused`) regardless of D1; restore the project in the
  Appwrite console to backfill its data (profiles/favorites/
  conversations/messages/annotations) into D1.
- Email verification/recovery still proxy to Go/Appwrite and are
  unavailable while paused; `password_resets` exists for the future
  email provider.
- Reader annotations for D1 sessions are served by the Worker slice
  (`worker/annotations.js`, deployed 2026-12-13, gated by the same
  `USER_DB_AUTH_ENABLED` flag): every create/edit/delete from the
  reader is written straight to D1 (`annotations` /
  `pdf_annotations_v2`). Documented deviations vs Go: legacy creates
  skip Docling artifact verification (bounds only, own private rows),
  and `sha256:` PDF revisions are format-checked only (`etag-sha256:`
  is verified via the Go pdf-revision endpoint). Legacy Appwrite
  sessions still proxy to Go. Remaining Appwrite couplings: chat
  history persistence (Go), email flows, and legacy data backfill.

Rollback: unset `USER_DB_AUTH_ENABLED` (and favorites) in
`wrangler.jsonc` vars and redeploy the Worker. D1-native sessions stop
validating (users re-login via Go/Appwrite once restored); D1 rows are
kept.

## Recommendation events (same D1, separate flag)

Migration `0002_reco.sql` (`reco_events`) was applied remotely to an
empty table on 2026-12-13, followed by `0003_reco_indexes.sql`
(aggregate indexes) and `0004_reco_features.sql` (`reco_doc_features`,
still empty until an operator runs the offline sidecar
`node scripts/reco-features.mjs --manifest <docs.json> --sql-out
features.sql` then loads it via `wrangler d1 execute enise-users
--remote --file=features.sql`). The Worker slice lives in
`worker/recommendations.js` (events POST, groups GET, own-events DELETE),
gated by its own flag `USER_DB_RECO_ENABLED` — **not set** in
`wrangler.jsonc`, independent of the favorites flag. Rate limiting uses
the `RECO_EVENT_LIMITER` binding (60/min, namespace `2102`), fail-closed
on writes. The home rail and reader emissions stay invisible/no-op while
the flag is off (the Worker falls back to the Go proxy, which 404s, and
the frontend hides the rail). Cross-user groups (same-module/cohort/
explore) only surface a path once **≥5 distinct other users** opened it
(minimum-support threshold against tiny-cohort inference), aggregate
queries are backed by `0003_reco_indexes.sql`, raw events are purged
after 180 days by the daily cron `scheduled` handler (03:00 UTC), and
rail opt-out fires the DELETE purge for the caller's own events.
Cohort (`promotion`/`filiere`) is currently client-supplied (enum-checked
only) — accepted for MVP **with** the threshold above; server-derived
cohorts remain a pre-enable item. Enabling recommendations follows its
own checklist (dashboard flag check, cohort-disclosure assessment,
tiny-cohort live smoke) — see
`docs/RECOMMENDATION_READER_UI_ARCHITECTURE.md` §1.

## Commands

```bash
npm run db:migrations:list   # pending migrations (remote)
npm run db:migrate           # apply migrations (remote)
npx wrangler d1 execute enise-users --remote --command "SELECT ..."
```

## Next steps (not done here)

1. Backfill `users` from Appwrite Auth (`id`, `email`, `name`,
   `email_verified`), keeping Appwrite user IDs as `users.id`.
2. D1 is read from the Worker only (bindings are Worker-only; the Go
   backend cannot use `env.USER_DB` directly). Favorites and
   recommendation events already follow this pattern.
3. Migrate data table by table (profiles, favorites, conversations,
   messages, annotations), verify with two accounts, then switch reads and
   writes before decommissioning the Appwrite tables.
