# Cloudflare user database (D1)

A fresh Cloudflare D1 database for user data was provisioned directly in
Cloudflare on 2026-12-13. This is step 1 only: schema and binding. No runtime
code reads it yet.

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

## Current state (unchanged runtime)

- Accounts (email, password, name) still live in **Appwrite Auth**.
- Profiles, favorites, conversations, messages and annotations still live
  in the Appwrite database `enise_docs`, accessed by the Go API.
- The Cloudflare Worker only proxies `/api/*` to the Go API and serves
  static assets; nothing reads `env.USER_DB` yet.

## Commands

```bash
npm run db:migrations:list   # pending migrations (remote)
npm run db:migrate           # apply migrations (remote)
npx wrangler d1 execute enise-users --remote --command "SELECT ..."
```

## Next steps (not done here)

1. Backfill `users` from Appwrite Auth (`id`, `email`, `name`,
   `email_verified`), keeping Appwrite user IDs as `users.id`.
2. Decide where D1 is read from: the Worker (new `/api/*` routes in
   `worker/index.js`) or the Go API. D1 bindings are only available inside
   Workers, so the Go backend cannot use `env.USER_DB` directly.
3. Migrate data table by table (profiles, favorites, conversations,
   messages, annotations), verify with two accounts, then switch reads and
   writes before decommissioning the Appwrite tables.
