#!/usr/bin/env bash
# Drive /login in Chrome and with curl. Requires the dev server launch.sh started.
# The number below is not one of the four db:seed accounts. A fresh verify
# database has no row for it, so the page asks for a role.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_run
OUT="$EVIDENCE/phone-otp"
mkdir -p "$OUT"
exec > >(tee -a "$OUT/drive.log") 2>&1
set -x

PHONE="021 000 0091"
E164="+64210000091"
OP_PHONE="021 000 0092"
OP_E164="+64210000092"

existing="$("$PG_BIN/psql" "$DATABASE_URL" -v ON_ERROR_STOP=1 -At -c \
  "SELECT count(*) FROM users WHERE phone IN ('${E164}', '${OP_E164}');")"
if [[ "$existing" != "0" ]]; then
  echo "drive-otp: ${E164} or ${OP_E164} is already registered. Use a fresh labors_verify database." >&2
  exit 1
fi

code="$(curl -sS -o "$OUT/login.html" -w '%{http_code}' "$BASE/login")"
printf '%s\n' "$code" | tee "$OUT/login.status"

node "$REPO/.cursor/skills/verify-labors/scripts/drive-login-page.mjs" \
  --state "$STATE" --out "$OUT" --phone "$PHONE"

# Invalid number, resend cooldown, and a crafted operator role. These are the
# same dev server the browser just used.
curl -sS -D "$OUT/invalid.hdr" -o "$OUT/invalid.html" -w '%{http_code}\n' \
  -X POST "$BASE/login" \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -H "Origin: $BASE" \
  -H "Referer: $BASE/login" \
  --data-urlencode 'intent=request' \
  --data-urlencode 'phone=123' | tee "$OUT/invalid.status"

curl -sS -D "$OUT/resend-1.hdr" -o "$OUT/resend-1.html" -w '%{http_code}\n' \
  -X POST "$BASE/login" \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -H "Origin: $BASE" \
  -H "Referer: $BASE/login" \
  --data-urlencode 'intent=request' \
  --data-urlencode "phone=${OP_PHONE}" | tee "$OUT/resend-1.status"
curl -sS -D "$OUT/resend-2.hdr" -o "$OUT/resend-2.html" -w '%{http_code}\n' \
  -X POST "$BASE/login" \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -H "Origin: $BASE" \
  -H "Referer: $BASE/login" \
  --data-urlencode 'intent=request' \
  --data-urlencode "phone=${OP_PHONE}" | tee "$OUT/resend-2.status"

# Count the operator-number [sms] lines only after the second resend request:
# exactly one proves the too_soon refusal did not send a second SMS. Zero
# lines gets a short retry (the log write can lag the response); two or more
# fails at once, because waiting cannot make the count go back down.
# Trace stays off from here until after the operator post: the sms line, the
# extracted code, and the code form value must not reach drive.log, and a
# failing check must not print operator.html either (it repeats the code in
# a hidden input).
set +x
count_op_sms() {
  grep -a '\[sms\]' "$STATE/dev.log" | grep -c '092 Your' || true
}
OP_SMS_LINES="$(count_op_sms)"
op_sms_waits=0
while [[ "$OP_SMS_LINES" == "0" && "$op_sms_waits" -lt 5 ]]; do
  sleep 1
  op_sms_waits=$((op_sms_waits + 1))
  OP_SMS_LINES="$(count_op_sms)"
done
if [[ "$OP_SMS_LINES" -ge 2 ]]; then
  echo "drive-otp: expected exactly 1 [sms] line for 092 after the resend, found ${OP_SMS_LINES}" >&2
  exit 1
fi
if [[ "$OP_SMS_LINES" -eq 0 ]]; then
  echo "drive-otp: no [sms] line for 092 in the dev log after ${op_sms_waits} retries" >&2
  exit 1
fi
OP_LINE="$(grep -a '\[sms\]' "$STATE/dev.log" | grep '092 Your' | tail -n 1)"
printf '%s\n' "$OP_LINE" >"$OUT/operator-sms.txt"
OP_CODE="$(printf '%s\n' "$OP_LINE" | grep -oE '[0-9]{6}$')"
curl -sS -D "$OUT/operator.hdr" -o "$OUT/operator.html" -w '%{http_code}\n' \
  -X POST "$BASE/login" \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -H "Origin: $BASE" \
  -H "Referer: $BASE/login" \
  --data-urlencode 'intent=verify' \
  --data-urlencode "phone=${OP_PHONE}" \
  --data-urlencode "code=${OP_CODE}" \
  --data-urlencode 'role=operator' | tee "$OUT/operator.status"
set -x

"$PG_BIN/psql" "$DATABASE_URL" -v ON_ERROR_STOP=1 -c \
  "SELECT phone, role FROM users WHERE phone IN ('${E164}', '${OP_E164}') ORDER BY phone;" \
  | tee "$OUT/users.txt"

assert_file_contains "$OUT/login.status" "200"
assert_file_contains "$OUT/login.html" "Log in"
assert_json "$OUT/result.json" 'data.opened.h1 === "Log in" && data.codeStep.textHasPhone === true && data.wrong.textHasError === true && data.role.h2 === "Choose your role" && data.home.href.endsWith("/") && data.loggedOut.h1 === "Log in" && data.cookie.httpOnly === true && data.cookie.secure === false && data.cookie.sameSite === "Lax" && data.documentCookieEmpty === true'
assert_file_contains "$OUT/sms.txt" "[sms] *********091 "
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const line = readFileSync(process.argv[1], "utf8");
  if (line.includes("0210000091") || line.includes("+64210000091") || !/\[sms\] \*{9}091 Your Labors verification code is \d{6}/.test(line)) {
    console.error(line);
    process.exit(1);
  }
' "$OUT/sms.txt"
assert_file_contains "$OUT/invalid.status" "400"
assert_file_contains "$OUT/invalid.html" "Enter a valid mobile number"
assert_file_contains "$OUT/resend-1.status" "200"
assert_file_contains "$OUT/resend-2.status" "400"
assert_file_contains "$OUT/resend-2.html" "A code was just sent"
assert_file_contains "$OUT/operator.status" "400"
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const hdr = readFileSync(process.argv[1], "utf8");
  if (/labors_session=ey/.test(hdr)) {
    console.error("operator post set a session cookie");
    process.exit(1);
  }
' "$OUT/operator.hdr"
assert_file_contains "$OUT/operator.html" "Choose your role"
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const body = readFileSync(process.argv[1], "utf8");
  if (body.includes(process.argv[2])) {
    console.error("operator page shows the wrong-code copy:", process.argv[2]);
    process.exit(1);
  }
' "$OUT/operator.html" "That code is incorrect"
assert_file_contains "$OUT/users.txt" "$E164"
assert_file_contains "$OUT/users.txt" "worker"
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const text = readFileSync(process.argv[1], "utf8");
  if (text.includes(process.argv[2])) {
    console.error("operator phone was registered");
    process.exit(1);
  }
' "$OUT/users.txt" "$OP_E164"
for shot in 01-login-phone.png 02-code-step.png 03-wrong-code.png 04-role-choice.png 05-home.png 06-after-logout.png; do
  test -s "$OUT/$shot"
done
echo "drive phone-otp ok"
