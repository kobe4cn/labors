#!/usr/bin/env bash
# Open the dev component gallery and the discard-draft dialog.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_run
OUT="$EVIDENCE/dev-ui"
mkdir -p "$OUT"
exec > >(tee -a "$OUT/drive.log") 2>&1
set -x

curl -sS -D "$OUT/ui.hdr" -o "$OUT/ui.html" -w '%{http_code}\n' "$BASE/dev/ui" | tee "$OUT/ui.status"
node "$REPO/.cursor/skills/verify-labors/scripts/browser.mjs" --state "$STATE" open --name ui --url "$BASE/dev/ui" >"$OUT/open.json"
node "$REPO/.cursor/skills/verify-labors/scripts/browser.mjs" --state "$STATE" click-text --name ui --text "Discard draft" --wait "Discard this draft?" --out "$OUT/dialog.json"
node "$REPO/.cursor/skills/verify-labors/scripts/browser.mjs" --state "$STATE" screenshot --name ui --path "$OUT/dialog.png"

assert_file_contains "$OUT/ui.status" "200"
assert_file_contains "$OUT/ui.html" "UI components"
assert_json "$OUT/open.json" 'data.h1 === "UI components" && data.text.includes("Grab")'
assert_json "$OUT/dialog.json" 'data.h2 === "Discard this draft?" && data.text.includes("Your changes will be lost.")'
test -s "$OUT/dialog.png"
echo "drive dev-ui ok"
