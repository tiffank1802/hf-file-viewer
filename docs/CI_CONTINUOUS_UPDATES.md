# Continuous updates: Docling sync and Go API on Cloud Run

## Scope

Automated after this change:

- Docling: every 6 hours (UTC, minute 17) a cron calls `POST /api/sync` on the
  Space, wakes it if needed, then polls `/api/status` until the run finishes.
- Go API: every validated push to `main`/`master` (or the configured arena
  branch) deploys a new Cloud Run revision to the `staging` service.
- Production Go API: `workflow_dispatch` only, gated by the `production`
  GitHub Environment (required reviewers).
- `pdf-reader-checks.yml` now has a cancellation group; the existing Cloudflare
  Worker deployment job in `enise-build.yml` is unchanged.

Still manual and deliberately not automated: rebuilding/pruning the Hugging
Face Space (`scripts/deploy-space.js` performs a destructive prune and waits up
to 10 minutes for `RUNNING`), Appwrite provisioning/schema migrations, GCP
Workload Identity Federation setup, GitHub Environment creation, custom domain
mapping, releases, and any change to Cloud Run cost settings.

## Prerequisites before enabling the workflows

- The staging and production Cloud Run services already exist and have their
  complete environment (AI keys, Appwrite settings, Secret Manager references)
  configured manually. The first CI revision only swaps the image; it does not
  create an environment from scratch.
- A stable HTTPS origin (`GO_API_ORIGIN`) is mapped to each Go service and set
  in the corresponding Worker.
- The Docling Space has a `SYNC_TOKEN` secret and `HF_TOKEN` with write access
  to the derived bucket.

## Why CI does not call `scripts/deploy-cloudrun.js`

That script builds from `backend/Dockerfile`, but it also:

1. rewrites `GO_API_ORIGIN` in `wrangler.jsonc` unless `--no-origin` is passed;
2. passes `--env-vars-file` built from ~25 fixed keys (`FORWARDED_KEYS`,
   `FIXED_ENV`). A runner does not have those values, so replaying that list
   would erase the AI/Appwrite configuration and Secret Manager references
   already attached to the Cloud Run service.

CI instead runs `gcloud run deploy <service> --source backend --region ...`
with **no environment flags and no origin write**. Cloud Run updates the image
and keeps every existing variable and secret reference. This is the safer
option: an unintended configuration reset is a silent, high-impact failure,
whereas a stale env value is visible and can be fixed in the console.

Prerequisite: `GO_API_ORIGIN` must be a **stable HTTPS origin** (a custom domain
mapped to the Cloud Run service, with no path). The value currently committed
in `wrangler.jsonc` is a `*.run.app` service URL: it survives normal revision
updates but changes if the service is recreated. Map the custom domain before
relying on unattended production deployments. A new image behind a stable
origin needs no Worker redeploy.

## Health checks

- `GET /api/health` on the Worker is a **Cloudflare** health response; it does
  not test Go.
- The reusable workflow checks the Cloud Run service URL directly and requires
  `{"ok": true, "backend": "go"}`. It allows 12 x 60 s attempts (cold start with
  `--min-instances 0` can exceed the 20 s used elsewhere). Keeping a warm
  instance (`--min-instances >= 1`) is recommended but is a cost decision left
  to a human.
- It then checks `GET /api/chat/status` through the Worker and requires
  `backend=go`, which proves `GO_API_ORIGIN` still reaches the new revision.

## GitHub configuration (human step — do not automate)

### Workload Identity Federation in GCP

Run once per project/environment in your own terminal, with real IDs (no keys
are created or downloaded):

1. Enable `iam.googleapis.com`, `cloudresourcemanager.googleapis.com`,
   `sts.googleapis.com`, `iamcredentials.googleapis.com`,
   `run.googleapis.com`, `cloudbuild.googleapis.com`,
   `artifactregistry.googleapis.com`.
2. Create a Workload Identity Pool and an OIDC provider; restrict the provider
   to `google.subject` / `attribute.repository` = `tiffank1802/hf-file-viewer`.
   Do not accept any repository.
3. Create a dedicated deploy service account; grant it `roles/run.admin`,
   `roles/iam.serviceAccountUser` on the Cloud Run runtime service account,
   `roles/cloudbuild.builds.builder` on the Cloud Build service account,
   `roles/artifactregistry.writer` and `roles/serviceusage.serviceUsageConsumer`.
   Validate this least-privilege set with the project IAM owner.
4. Bind the pool principal to the deploy service account with
   `roles/iam.workloadIdentityUser`.
5. Record the full provider resource name
   (`projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>`)
   and the service account email.

### GitHub Environments

Create `staging` (no reviewers) and `production` (required reviewers, branch
restriction to `main`/`master`). Environment variables override repository
variables with the same name, which is how to use a different GCP project per
environment. Never store a GCP JSON key: OIDC is the only authentication path.

### Variables and secrets

Names only; never paste values into workflows or logs.

| Kind | Name | Used by |
| --- | --- | --- |
| variable | `WIF_PROVIDER` | Go deploys (full provider resource name) |
| variable | `GCP_SERVICE_ACCOUNT` | Go deploys (deploy SA email) |
| variable | `GOOGLE_CLOUD_PROJECT` | Go deploys (can be scoped per environment) |
| variable | `GCP_REGION` (default `europe-west1`) | Go deploys |
| variable | `GO_STAGING_SERVICE`, `GO_PRODUCTION_SERVICE` | Target Cloud Run service names |
| variable | `CLOUDFLARE_STAGING_URL`, `CLOUDFLARE_PRODUCTION_URL` | Worker proxy checks; the latter is already used by `enise-build.yml` |
| variable | `DOCLING_SPACE_URL` | Docling cron (HTTPS Space origin) |
| variable | `DOCLING_POLL_TIMEOUT_SECONDS` (default `5400`) | Docling cron |
| secret | `SYNC_TOKEN` | Docling cron only; must match the Space secret |
| secret | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | Existing Worker deployment |
| secret | `HF_TOKEN` | Manual `deploy:space` only (write on the derived bucket) |

`permissions: contents: read` is used everywhere; `id-token: write` is added
only where WIF is needed. Secrets are injected only into the jobs that use them.

## Rotation

- `SYNC_TOKEN`: set the new value in the Space first, then in the GitHub secret.
  A mismatched value returns 401 and fails loudly; rerun the cron manually.
  Update the Space secret with `SYNC_TOKEN=<new> HF_TOKEN=<write-token> npm run
  deploy:space -- --skip-files --skip-hf-token-secret` (secret-only update: it
  still waits up to 10 minutes for `RUNNING` but skips the destructive prune).
- `HF_TOKEN`: needs write access to `ktongue/ENISE-SITE-DERIVED`; rotate it in
  the Space via `deploy:space`, and in any Worker/Go secret that reads a now
  private source bucket. `--skip-files` also avoids the prune here.
- `CLOUDFLARE_API_TOKEN`: needs Workers Scripts:Edit for `wrangler deploy` and
  Workers AI:Read for the assistant. Rotate as a GitHub secret; no code change.
- Never put any of these in repository variables.

## Operations and rollback

- Cloud Run: list revisions with `gcloud run revisions list --service ...` and
  move traffic back with `gcloud run services update-traffic --to-revisions
  <REVISION>=100`. Rollback is a human action.
- Worker: revert the commit or redeploy the previous tested artifact. Do not
  change `GO_API_ORIGIN` as a rollback trick.
- Docling: no rollback is needed; artifacts are immutable and the manifest is
  published last. `POST /api/stop` (with `SYNC_TOKEN`) stops an in-flight run.
- A 409 means another run holds the lock. The cron treats it as conditional
  success only if a new `runId`/`runFinishedAt` appears with a healthy phase;
  a lock with no progress fails after a 5-minute grace period.

## Verification and hand-off

Local checks: parse every workflow with a YAML parser, `bash -n
scripts/ci-docling-sync.sh`, run `npm run check`, and inspect `git diff --stat`.

**Pushing is human-only.** Run `carter push` yourself, in your terminal or as
`!carter push` in OpenCode — not through an agent. The agent has prepared the
files locally and has not committed, pushed or created any remote resource.
