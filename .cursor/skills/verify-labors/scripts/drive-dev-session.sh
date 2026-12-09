#!/usr/bin/env bash
# Switch the dev session from the default Requester to Worker 1 in 简体中文.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_run
OUT="$EVIDENCE/dev-session"
mkdir -p "$OUT"
exec > >(tee -a "$OUT/drive.log") 2>&1
set -x

curl -sS -D "$OUT/dev-default.hdr" -o "$OUT/dev-default.html" -w '%{http_code}\n' "$BASE/dev" | tee "$OUT/dev-default.status"
node "$REPO/.cursor/skills/verify-labors/scripts/browser.mjs" --state "$STATE" open --name dev --url "$BASE/dev" >"$OUT/before-open.json"
node "$REPO/.cursor/skills/verify-labors/scripts/browser.mjs" --state "$STATE" screenshot --name dev --path "$OUT/before.png"
node "$REPO/.cursor/skills/verify-labors/scripts/browser.mjs" --state "$STATE" read --name dev --out "$OUT/before.json" >"$OUT/before-read.json"
node "$REPO/.cursor/skills/verify-labors/scripts/browser.mjs" --state "$STATE" submit-dev-session --name dev --user worker-1 --lang zh-CN --expect-h1 "开发首页" --out "$OUT/after.json"
node "$REPO/.cursor/skills/verify-labors/scripts/browser.mjs" --state "$STATE" screenshot --name dev --path "$OUT/after.png"

curl -sS -D "$OUT/post.hdr" -o "$OUT/post.body" -c "$OUT/cookies" \
  -X POST "$BASE/dev/session" \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -H "Referer: $BASE/dev" \
  --data 'userId=worker-1&lang=zh-CN'
curl -sS -b "$OUT/cookies" -D "$OUT/dev-zh.hdr" -o "$OUT/dev-zh.html" -w '%{http_code}\n' "$BASE/dev" | tee "$OUT/dev-zh.status"

curl -sS -D "$OUT/post-invalid.hdr" -o "$OUT/post-invalid.body" -b "$OUT/cookies" -c "$OUT/cookies-invalid" \
  -X POST "$BASE/dev/session" \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -H "Referer: $BASE/dev" \
  --data 'userId=nobody&lang=en'
curl -sS -b "$OUT/cookies-invalid" -o "$OUT/dev-invalid.html" -w '%{http_code}\n' "$BASE/dev" | tee "$OUT/dev-invalid.status"

code="$(curl -sS -o /dev/null -w '%{http_code}' -b "$OUT/cookies-invalid" "$BASE/dev/worker")"
printf '%s\n' "$code" >"$OUT/worker-route.status"

assert_file_contains "$OUT/dev-default.status" "200"
assert_file_contains "$OUT/dev-default.html" "Dev home"
assert_file_contains "$OUT/dev-default.html" "Requester 1"
assert_json "$OUT/before.json" 'data.h1 === "Dev home" && data.lang === "en" && data.user === "requester-1" && data.links.includes("Requester page")'
assert_json "$OUT/after.json" 'data.h1 === "开发首页" && data.title === "开发首页 · Labors" && data.lang === "zh-CN" && data.user === "worker-1" && data.langSelect === "zh-CN" && data.text.includes("工人 1（工人）") && data.links.includes("工人页面")'
assert_file_contains "$OUT/post.hdr" "302"
assert_file_contains "$OUT/post.hdr" "labors_dev="
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const hdr = readFileSync(process.argv[1], "utf8");
  const match = hdr.match(/labors_dev=([^;\s]+)/);
  if (!match) process.exit(1);
  const value = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"));
  if (value.userId !== "worker-1" || value.lang !== "zh-CN") {
    console.error(value);
    process.exit(1);
  }
' "$OUT/post.hdr"
assert_file_contains "$OUT/dev-zh.status" "200"
assert_file_contains "$OUT/dev-zh.html" "开发首页"
# SSR puts <!-- --> between the name, the fullwidth parenthesis, and the role.
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const html = readFileSync(process.argv[1], "utf8").replaceAll("<!-- -->", "");
  if (!html.includes("工人 1（工人）")) {
    console.error("missing 工人 1（工人） after removing SSR comments");
    process.exit(1);
  }
' "$OUT/dev-zh.html"
assert_file_contains "$OUT/dev-invalid.html" "Dev home"
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const html = readFileSync(process.argv[1], "utf8").replaceAll("<!-- -->", "");
  if (!html.includes("Worker 1 (Worker)")) {
    console.error("missing Worker 1 (Worker) after removing SSR comments");
    process.exit(1);
  }
' "$OUT/dev-invalid.html"
assert_file_contains "$OUT/worker-route.status" "404"
test -s "$OUT/before.png"
test -s "$OUT/after.png"
echo "drive dev-session ok"
