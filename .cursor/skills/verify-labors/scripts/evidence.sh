#!/usr/bin/env bash
# List proof files. Does not start or stop anything.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_run
if [[ ! -d "$EVIDENCE" ]]; then
  echo "no evidence at $EVIDENCE" >&2
  exit 1
fi
find "$EVIDENCE" -type f | sort | tee "$EVIDENCE/manifest.txt"
echo "evidence $EVIDENCE"
