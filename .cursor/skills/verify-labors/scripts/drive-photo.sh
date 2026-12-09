#!/usr/bin/env bash
# Put a photo on local disk and read it back with a new DiskPhotoStore.
# S3 is not called.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_run
OUT="$EVIDENCE/photo-store"
mkdir -p "$OUT"
PHOTO_DIR="$STATE/photos"
exec > >(tee -a "$OUT/drive.log") 2>&1
set -x

"$REPO/node_modules/.bin/tsx" \
  "$REPO/.cursor/skills/verify-labors/scripts/drive-photo.ts" \
  --out "$OUT/result.json" \
  --photo-dir "$PHOTO_DIR"

ref="$(node --input-type=module -e 'import { readFileSync } from "node:fs"; process.stdout.write(JSON.parse(readFileSync(process.argv[1], "utf8")).ref);' "$OUT/result.json")"
test -f "$PHOTO_DIR/$ref"
test -f "$PHOTO_DIR/$ref.json"
test ! -e "$PHOTO_DIR/../x"
cp "$PHOTO_DIR/$ref" "$OUT/photo.bin"
cp "$PHOTO_DIR/$ref.json" "$OUT/photo.json"
sha256sum "$OUT/photo.bin" | tee "$OUT/sha256.txt"
# The bytes are the UTF-8 of "labors-verify-photo".
printf 'labors-verify-photo' | sha256sum | tee "$OUT/sha256-expected.txt"

assert_json "$OUT/result.json" 'data.contentType === "image/png" && data.text === "labors-verify-photo" && data.byteLength === 19 && data.traversalReturned === null && data.files.includes(data.ref)'
expected="$(awk '{print $1}' "$OUT/sha256-expected.txt")"
actual="$(awk '{print $1}' "$OUT/sha256.txt")"
[[ "$expected" == "$actual" ]]
echo "drive photo-store ok"
