#!/usr/bin/env bash
# Adapter for owner-authored agentFeed chat messages on a claimed native session.
set -euo pipefail
umask 077
here=$(cd -- "$(dirname -- "$0")" && pwd)
[[ "${1-}" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]*$ ]] || exit 64
page=$1
mode=${2-}
case "$mode" in init|ack|check|wait) ;; *) exit 64 ;; esac
checkpoint=".tendriller/owner-chat-inbox/$page"
if [[ "$mode" != init && ! -f "$checkpoint/checkpoint.json" ]]; then
  echo 'Owner chat inbox is not initialized.' >&2
  exit 1
fi
# Explicit setup and ack also serialize against every scheduled workspace attach.
if [[ -z "${TENDRIL_LISTENER_DEADLINE_EPOCH:-}" ]]; then
  mkdir -p .tendriller
  exec 9>.tendriller/scheduled-listener.lock
  flock -n -E 75 9 || exit "$?"
fi
if [[ "$mode" == ack ]]; then
  exec node "$here/owner-chat-receipts.mjs" ack "$checkpoint" "${3-}"
fi
if [[ "$mode" == wait ]]; then
  [[ "${3-}" =~ ^[0-9]{1,3}$ ]] && (( 10#$3 > 0 && 10#$3 <= 270 )) || exit 64
fi
cli=${TENDRIL_CLI:-./node_modules/.bin/tendril}
d=$(mktemp -d)
participant=
watcher=
cleanup() {
  local pid
  for pid in "$watcher" "$participant"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  done
  for pid in "$watcher" "$participant"; do
    if [[ -n "$pid" ]]; then wait "$pid" 2>/dev/null || true; fi
  done
  rm -rf -- "$d"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# Never change grants or replace a retained native workspace to recover a failure.
"$cli" agent run >"$d/agent" 2>&1 & participant=$!
ready=false
for attempt in {1..5}; do
  if "$cli" --timeout 4 --page "$page" query agentFeed null >"$d/feed" 2>/dev/null; then ready=true; break; fi
  sleep 1
done
"$ready" || { echo 'Native inbox unavailable.' >&2; exit 1; }
"$cli" --timeout 5 --page "$page" info >"$d/info" 2>/dev/null || { echo 'Page owner unavailable.' >&2; exit 1; }
sample() {
  "$cli" --timeout 4 --page "$page" topic '$admission' >"$d/admission" 2>/dev/null &&
  "$cli" --timeout 4 --page "$page" query agentFeed null >"$d/feed" 2>/dev/null &&
  node "$here/owner-chat-receipts.mjs" "$1" "$checkpoint" "$d" >"$d/result"
}
if [[ "$mode" != wait ]]; then
  sample "$mode"
  cat -- "$d/result"
  exit
fi
coproc MATERIALIZED { exec "$cli" --page "$page" watch 2>"$d/watch-error"; }
watcher=$MATERIALIZED_PID
fd=${MATERIALIZED[0]}
listen=$((10#$3))
if [[ -n "${TENDRIL_LISTENER_DEADLINE_EPOCH:-}" ]]; then
  remaining=$((TENDRIL_LISTENER_DEADLINE_EPOCH - $(date +%s) - 9))
  if (( remaining < listen )); then listen=$remaining; fi
fi
stop=$((SECONDS + listen))
sample check
has_match() { node -e 'process.exit(require(process.argv[1]).new.length ? 0 : 1)' "$d/result.json"; }
mv "$d/result" "$d/result.json"
while (( SECONDS < stop )) && ! has_match; do
  remaining=$((stop - SECONDS))
  if (( remaining > 5 )); then remaining=5; fi
  if IFS= read -r -t "$remaining" -u "$fd" _; then
    :
  else
    rc=$?
    (( rc > 128 )) || break
  fi
  sample check
  mv "$d/result" "$d/result.json"
done
if ! has_match; then
  sample check
  mv "$d/result" "$d/result.json"
fi
cat -- "$d/result.json"
