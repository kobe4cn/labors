#!/usr/bin/env bash
# Phone OTP has no page. This drives createOtpService against the local verify database.
# SMS is captured in memory: the repo has no SMS provider.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_run
OUT="$EVIDENCE/phone-otp"
mkdir -p "$OUT"
exec > >(tee -a "$OUT/drive.log") 2>&1
set -x

code="$(curl -sS -o "$OUT/login.html" -w '%{http_code}' "$BASE/login")"
printf '%s\n' "$code" | tee "$OUT/login.status"

"$REPO/node_modules/.bin/tsx" "$REPO/.cursor/skills/verify-labors/scripts/drive-otp.ts" --out "$OUT/result.json"

"$PG_BIN/psql" "$DATABASE_URL" -v ON_ERROR_STOP=1 -c \
  "SELECT phone, role FROM users WHERE phone IN ('+64210000001', '+64210000002') ORDER BY phone;" \
  | tee "$OUT/users.txt"
"$PG_BIN/psql" "$DATABASE_URL" -v ON_ERROR_STOP=1 -c \
  "SELECT phone, attempts FROM otp_challenges WHERE phone IN ('+64210000001', '+64210000002') ORDER BY phone;" \
  | tee "$OUT/challenges.txt"

assert_file_contains "$OUT/login.status" "404"
assert_json "$OUT/result.json" 'data.invalidPhone.reason === "invalid_phone" && data.resend.reason === "too_soon" && data.users.length === 1 && data.users[0].phone === "+64210000001" && data.users[0].role === "worker" && data.challenges.every((row) => row.phone !== "+64210000001")'
assert_file_contains "$OUT/users.txt" "+64210000001"
assert_file_contains "$OUT/users.txt" "worker"
echo "drive phone-otp ok"
