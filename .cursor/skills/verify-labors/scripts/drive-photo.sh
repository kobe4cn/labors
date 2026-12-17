#!/usr/bin/env bash
# Put a photo through the in-process S3 stub and read it back with a second
# S3PhotoStore instance. The second view GETs the stub directly.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_run
OUT="$EVIDENCE/photo-store"
mkdir -p "$OUT"
exec > >(tee -a "$OUT/drive.log") 2>&1
set -x

"$REPO/node_modules/.bin/tsx" \
  "$REPO/.cursor/skills/verify-labors/scripts/drive-photo.ts" \
  --out "$OUT/result.json"

assert_json "$OUT/result.json" 'data.refValid === true && data.contentType === "image/png" && data.text === "labors-verify-photo" && data.byteLength === 19 && data.readbackBytesMatch === true && data.traversalReturned === null && data.directGet.status === 200 && data.directGet.contentType === "image/png" && data.directGet.bytesMatch === true'
sha256sum "$OUT/photo.bin" | tee "$OUT/sha256.txt"
# The bytes are the UTF-8 of "labors-verify-photo".
printf 'labors-verify-photo' | sha256sum | tee "$OUT/sha256-expected.txt"

expected="$(awk '{print $1}' "$OUT/sha256-expected.txt")"
actual="$(awk '{print $1}' "$OUT/sha256.txt")"
[[ "$expected" == "$actual" ]]
echo "drive photo-store ok"
