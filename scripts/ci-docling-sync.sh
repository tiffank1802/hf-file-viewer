#!/usr/bin/env bash
# Trigger one Docling sync on the Hugging Face Space and wait for that run to
# finish. Called only by .github/workflows/docling-sync.yml.
#
# Contract (space-huggingface/app.py):
#   POST /api/sync -> 202 accepted, 409 another run holds the lock,
#                     401 token rejected (configuration error),
#                     503 application configuration error (JSON "detail"),
#                     502/503 from the Hub proxy while the Space is asleep.
#   GET  /api/status -> running, phase, runId, runFinishedAt, lastError.
# No secret value is ever printed: only HTTP status codes and state names.
set -euo pipefail

fail() {
  echo "::error::$1"
  exit 1
}

base="${DOCLING_SPACE_URL%/}"
token="${SYNC_TOKEN:-}"
poll_timeout="${POLL_TIMEOUT_SECONDS:-5400}"
retry_failed="${RETRY_FAILED:-false}"
status_file="${RUNNER_TEMP:-/tmp}/docling-status.json"
sync_file="${RUNNER_TEMP:-/tmp}/docling-sync.json"
health_file="${RUNNER_TEMP:-/tmp}/docling-health.json"

[ -n "$base" ] || fail 'DOCLING_SPACE_URL is required.'
case "$base" in
  https://*) ;;
  *) fail 'DOCLING_SPACE_URL must be an HTTPS origin.' ;;
esac
[ -n "$token" ] || fail 'SYNC_TOKEN is empty. Update the GitHub Actions secret.'
case "$poll_timeout" in
  ''|*[!0-9]*) fail 'POLL_TIMEOUT_SECONDS must be a positive integer.' ;;
esac
case "$retry_failed" in
  true|false) ;;
  *) fail 'RETRY_FAILED must be true or false.' ;;
esac

# Returns the HTTP status on stdout; 000 means transport failure.
request() {
  local output="$1"
  shift
  curl -sS -o "$output" -w '%{http_code}' --max-time 45 "$@" || printf '000'
}

wake_space() {
  local attempt=1 code
  while [ "$attempt" -le 12 ]; do
    code="$(request "$health_file" "${base}/api/health")"
    if [ "$code" = "200" ]; then
      return 0
    fi
    echo "::notice::Space not ready (HTTP ${code}); wake attempt ${attempt}/12."
    sleep $(( attempt < 6 ? 15 : 30 ))
    attempt=$((attempt + 1))
  done
  return 1
}

# Read the pre-trigger run markers so a stale status snapshot cannot be
# mistaken for completion of the run we just requested.
code="$(request "$status_file" "${base}/api/status")"
[ "$code" = "200" ] || fail "Cannot read /api/status (HTTP ${code})."
baseline_finished="$(jq -r '.runFinishedAt // ""' "$status_file")"

trigger_code=''
attempt=1
while [ "$attempt" -le 4 ]; do
  code="$(request "$sync_file" -X POST \
    -H "Authorization: Bearer ${token}" \
    "${base}/api/sync?retry_failed=${retry_failed}")"
  case "$code" in
    202)
      trigger_code=202
      break
      ;;
    409)
      # Conditional success: another sync owns the lock. Its phase and
      # runFinishedAt are checked below; a stuck lock never stays silent.
      trigger_code=409
      break
      ;;
    401)
      fail 'POST /api/sync returned 401: SYNC_TOKEN differs from the Space secret.'
      ;;
    502|503)
      if jq -e 'type == "object" and has("detail")' "$sync_file" >/dev/null 2>&1; then
        fail "POST /api/sync returned an application configuration error (HTTP ${code})."
      fi
      echo "::notice::Space proxy returned HTTP ${code}; waking and retrying (${attempt}/4)."
      wake_space || fail 'Space did not become ready during wake retries.'
      attempt=$((attempt + 1))
      ;;
    *)
      fail "POST /api/sync returned unexpected HTTP ${code}."
      ;;
  esac
done
[ -n "$trigger_code" ] || fail 'POST /api/sync never returned 202 or 409.'

echo "::notice::Sync trigger accepted (HTTP ${trigger_code}); polling /api/status."
deadline=$(( $(date +%s) + poll_timeout ))
grace_deadline=$(( $(date +%s) + 300 ))
seen_running=0

while [ "$(date +%s)" -lt "$deadline" ]; do
  code="$(request "$status_file" "${base}/api/status")"
  case "$code" in
    200) ;;
    502|503|000)
      echo "::notice::Status check got HTTP ${code}; waiting for the Space."
      wake_space || true
      sleep 30
      continue
      ;;
    *)
      fail "Unexpected /api/status HTTP ${code}."
      ;;
  esac

  running="$(jq -r '.running' "$status_file")"
  phase="$(jq -r '.phase // "unknown"' "$status_file")"
  run_finished="$(jq -r '.runFinishedAt // ""' "$status_file")"
  run_id="$(jq -r '.runId // ""' "$status_file")"
  if [ "$running" = "true" ]; then
    seen_running=1
  fi

  if [ "$running" = "false" ] && [ -n "$run_finished" ] && [ "$run_finished" != "$baseline_finished" ]; then
    case "$phase" in
      error|configuration-error|configuration-required|stopping)
        fail "Docling run finished with phase '${phase}'. Inspect /api/status."
        ;;
    esac
    # A non-empty lastError with phase=idle is a per-document failure; the
    # pipeline deliberately continues and publishes the other artifacts.
    echo "Docling run finished (phase=${phase}, runId=${run_id})."
    exit 0
  fi

  if [ "$running" = "false" ] && [ "$seen_running" -eq 0 ] \
    && [ "$run_finished" = "$baseline_finished" ] \
    && [ "$(date +%s)" -gt "$grace_deadline" ]; then
    fail "No new run observed after HTTP ${trigger_code}: stale lock or sleeping Space."
  fi
  sleep 20
done

fail "Timed out after ${poll_timeout}s waiting for the Docling run."
