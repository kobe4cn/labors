#!/usr/bin/env bash
# Stop the processes and delete the scratch database this run started.
# Does not delete $LABORS_VERIFY_ROOT/evidence.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

kill_group() {
  local pgid_file="$1"
  if [[ ! -f "$pgid_file" ]]; then
    return
  fi
  local pgid
  pgid="$(tr -d ' ' <"$pgid_file")"
  if [[ -z "$pgid" || "$pgid" == "1" || "$pgid" == "0" ]]; then
    echo "cleanup: refusing to signal process group $pgid" >&2
    return
  fi
  kill -- "-$pgid" 2>/dev/null || true
  sleep 0.5
  kill -9 -- "-$pgid" 2>/dev/null || true
}

if [[ -f "$STATE/dev.pgid" ]]; then
  kill_group "$STATE/dev.pgid"
fi
if [[ -f "$STATE/listen.pid" ]]; then
  kill "$(<"$STATE/listen.pid")" 2>/dev/null || true
fi
if [[ -f "$STATE/chrome.pgid" ]]; then
  kill_group "$STATE/chrome.pgid"
fi
if [[ -f "$STATE/chrome-listen.pid" ]]; then
  kill "$(<"$STATE/chrome-listen.pid")" 2>/dev/null || true
fi
if [[ -f "$STATE/pg-bin" && -d "$STATE/pgdata" ]]; then
  "$(<"$STATE/pg-bin")/pg_ctl" -D "$STATE/pgdata" -m fast -w stop || true
fi

evidence_root="$VERIFY_ROOT/evidence"
rm -rf "$STATE"
if [[ -d "$evidence_root" ]]; then
  echo "cleanup done. evidence kept at $evidence_root"
  find "$evidence_root" -type f | sort
else
  echo "cleanup done. no evidence directory"
fi
