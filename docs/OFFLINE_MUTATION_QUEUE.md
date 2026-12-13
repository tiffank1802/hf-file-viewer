# Offline mutation queue (guest edits → sync after login)

Implemented 2026-12-13. Scope: **favorites** and **reader annotations**
made while logged out. Everything else (profile, password, chat history,
explorer tags/recents) keeps its current behavior — tags and recents are
already device-local by design and are not synced.

## Behavior

- While logged out, toggling a favorite, editing its note, creating a
  highlight/note/geometry annotation, or editing/deleting a pending
  annotation applies **locally and immediately** (no more "connecte-toi
  pour épingler" dead end), and queues the net operation.
- After login, the queue is flushed **before** reading server state:
  favorites flush inside `useFavorites.sync()` (then list + legacy
  import), annotations flush in `useReaderAnnotations` when the document
  becomes ready/authenticated (then reload, replacing pending items with
  server items). Favorites and annotations flushes are serialized on a
  module chain and only execute their own op types — neither blocks the
  other.
- Pending annotations render in the panel with an **« En attente »**
  badge and behave like normal items (highlight on page, open, edit,
  delete) until synced.
- An unauthenticated banner in the app shows the pending count with a
  **« Effacer les modifications en attente »** button that wipes the
  queue and the guest favorites mirror on this device.

## Storage and lifecycle (`src/services/mutationQueue.js`)

- Key `enise-pending-mutations-v1` in `localStorage` (in-memory fallback
  when storage is unavailable/blocked). Ops: `{id, type, payload,
  ownerUserId, createdAt, attempts}`.
- **Expiry:** ops older than 7 days are purged on read. The guest
  favorites mirror (`enise-guest-favorites-v1`, `{savedAt, items}`) has
  the same 7-day TTL.
- **Cap:** 200 ops; beyond that, new ops are dropped (annotations surface
  an inline error; the guest item may still display locally but will not
  sync).
- **Coalescing:** the queue stores the net effect, not the history —
  add↔remove pairs cancel, note edits merge into a pending add, annotation
  edits merge into a pending create (patch allowlist `body|color|status`
  only), deleting a pending annotation cancels its create.
- **Flush failures:** sequential, `attempts` incremented per failure,
  flush stops at the first failing op (order preserved); an op is
  dropped (and counted in `result.dropped`, surfaced in UI) after
  5 attempts. Server-side validation (anchor bounds, sizes) applies
  unchanged when the op finally executes.
- **Owner stamp:** ops enqueued with an `ownerUserId` are discarded —
  never executed — when flushed under a different account. Guest ops are
  unstamped by design (they are meant for the next login on this
  browser).

## Shared-browser warning

Queued annotation bodies and favorite notes are stored **in plaintext in
this browser's `localStorage` for up to 7 days**, and anything queued
while logged out will be sent to **the account of the next login on this
browser**. On a shared school machine: use *Effacer les modifications en
attente* (banner) or clear site data before leaving. Cross-tab double
flush can duplicate an annotation create (the server has no idempotency
key for it) — acceptable in MVP, noted as a known limitation.

## Out of scope (unchanged)

- Explorer tags/recents/pinned folders: device-local by design, never
  queued.
- Chat questions, selections, profile/password changes: still require a
  session, nothing is queued.
- Server-side changes: none. The queue only replays existing
  authenticated APIs (`/api/favorites*`, `/api/annotations*`) after
  login, under the login's own permissions.
