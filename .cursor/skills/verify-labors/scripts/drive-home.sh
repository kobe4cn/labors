#!/usr/bin/env bash
# Open the home page in Chrome and with curl.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_run
OUT="$EVIDENCE/home"
mkdir -p "$OUT"
exec > >(tee -a "$OUT/drive.log") 2>&1
set -x

curl -sS -D "$OUT/home.hdr" -o "$OUT/home.html" -w '%{http_code}\n' "$BASE/" | tee "$OUT/home.status"
node "$REPO/.cursor/skills/verify-labors/scripts/browser.mjs" --state "$STATE" open --name home --url "$BASE/" >"$OUT/open.json"
node "$REPO/.cursor/skills/verify-labors/scripts/browser.mjs" --state "$STATE" screenshot --name home --path "$OUT/home.png"

assert_file_contains "$OUT/home.status" "200"
assert_file_contains "$OUT/home.html" "<title>Labors</title>"
assert_file_contains "$OUT/home.html" "What&#x27;s next?"
assert_json "$OUT/open.json" "data.title === \"Labors\" && data.h1 === \"\" && data.text.includes(\"What's next?\") && data.text.includes(\"React Router Docs\") && data.user === \"requester-1\""
test -s "$OUT/home.png"
echo "drive home ok"
