#!/usr/bin/env bash
# Run from the retained workspace. The adapter owns access, receipts and output.
set -euo pipefail
umask 077

usage() {
  printf '%s\n' 'Usage: bash consumers/scheduled-listener.sh SLOT_UTC CADENCE_SECONDS -- ADAPTER [ARGS...]' >&2
  exit 64
}
(( $# >= 4 )) && [[ "$3" == -- ]] || usage
[[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || usage
[[ "$2" =~ ^[1-9][0-9]{0,5}$ ]] || usage
slot=$(date -u -d "$1" +%s) || usage
cadence=$2
shift 3

# Give the scheduler and result collection 10 seconds, with a further four
# seconds for TERM -> KILL. The first 30 seconds never become more listen time.
max_wait=270
end=$((slot + cadence - 10))
grace=4
now=$(date +%s)
(( now >= slot - 15 )) || usage
if (( now < slot )); then sleep "$((slot - now))"; now=$(date +%s); fi
# Longer backoff intervals never lengthen the worker’s runtime budget.
if (( end > now + 290 )); then end=$((now + 290)); fi
(( end - grace - now >= 10 )) || exit 75

# Serialize the workspace, including fallback, before starting its participant.
# The kernel releases this lock after an interrupted or crashed invocation.
mkdir -p .tendriller
exec 9>.tendriller/scheduled-listener.lock
flock -n -E 75 9 || exit "$?"
export TENDRIL_LISTENER_DEADLINE_EPOCH=$((end - grace))
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

run() {
  local mode=$1 seconds=$2 budget
  budget=$((TENDRIL_LISTENER_DEADLINE_EPOCH - $(date +%s)))
  (( budget >= 10 )) || return 75
  # Cap even a misbehaving adapter and its ordinary child processes. Start
  # each attempt in a timeout-managed process group; never daemonize in it.
  timeout --kill-after="${grace}s" "${budget}s" bash -c 'exec 9>&-; exec "$@"' listener-adapter     "${adapter[@]}" "$mode" "$seconds" >"$tmp/result"
}

adapter=("$@")
available=$((TENDRIL_LISTENER_DEADLINE_EPOCH - $(date +%s) - 6))
if (( available < 4 )); then exit 75; fi
if (( available < max_wait )); then max_wait=$available; fi
if run wait "$max_wait"; then
  cat -- "$tmp/result"
else
  rc=$?
  # Retry one quick read if the adapter failed before the slot deadline.
  # Buffer results so incomplete output cannot be mistaken for a receipt.
  if (( rc == 77 || rc == 124 || rc == 137 )); then exit "$rc"; fi
  if run check 0; then cat -- "$tmp/result"; else exit "$?"; fi
fi
