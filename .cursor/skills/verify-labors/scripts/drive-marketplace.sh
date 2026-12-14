#!/usr/bin/env bash
# Publish a Job and Grab it through createMarketplace. There is no post-job page.
# Payment is FakePaymentGateway: this does not contact a payment network.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_run
OUT="$EVIDENCE/marketplace"
mkdir -p "$OUT"
exec > >(tee -a "$OUT/drive.log") 2>&1
set -x

code="$(curl -sS -o "$OUT/requester.html" -w '%{http_code}' "$BASE/dev/requester")"
printf '%s\n' "$code" | tee "$OUT/requester.status"

"$REPO/node_modules/.bin/tsx" \
  "$REPO/.cursor/skills/verify-labors/scripts/drive-marketplace.ts" \
  --out "$OUT/result.json" \
  --photo-dir "$STATE/marketplace-photos"

job_id="$(node --input-type=module -e 'import { readFileSync } from "node:fs"; process.stdout.write(JSON.parse(readFileSync(process.argv[1], "utf8")).jobId);' "$OUT/result.json")"
"$PG_BIN/psql" "$DATABASE_URL" -v ON_ERROR_STOP=1 -c \
  "SELECT id, status, title, price FROM jobs WHERE id = '${job_id}';" \
  | tee "$OUT/job.txt"
"$PG_BIN/psql" "$DATABASE_URL" -v ON_ERROR_STOP=1 -c \
  "SELECT job_id, worker_id, status FROM assignments WHERE job_id = '${job_id}';" \
  | tee "$OUT/assignment.txt"
"$PG_BIN/psql" "$DATABASE_URL" -v ON_ERROR_STOP=1 -c \
  "SELECT from_account, to_account, amount, memo FROM ledger_entries WHERE job_id = '${job_id}' ORDER BY seq;" \
  | tee "$OUT/ledger.txt"

assert_file_contains "$OUT/requester.status" "404"
assert_json "$OUT/result.json" 'data.categoryId === "house-cleaning" && data.serviceFeeRate.bps > 0 && data.serviceFeeRate.fixed > 0 && data.serviceFee > 0 && data.jobStatus === "grabbed" && data.secondGrab.includes("no longer open") && data.paymentIntent.jobId === data.jobId && data.paymentIntent.amount === 10000 + data.serviceFee && data.charges.length === 0 && data.payouts.length === 0 && data.ledger.some((entry) => entry.memo === "Secured Amount" && entry.amount === 10000) && data.ledger.some((entry) => entry.memo === "Service Fee" && entry.amount === data.serviceFee)'
assert_file_contains "$OUT/job.txt" "grabbed"
assert_file_contains "$OUT/job.txt" "Verify fridge move"
assert_file_contains "$OUT/assignment.txt" "worker-verify"
assert_file_contains "$OUT/ledger.txt" "Secured Amount"
assert_file_contains "$OUT/ledger.txt" "Service Fee"
echo "drive marketplace ok"
