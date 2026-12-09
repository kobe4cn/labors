#!/usr/bin/env bash
# Read-only check: is the instance launch.sh started worth driving?
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_run
mkdir -p "$EVIDENCE"
exec > >(tee -a "$EVIDENCE/doctor.log") 2>&1

fail() {
  echo "doctor fail: $*" >&2
  exit 1
}

dev_pid="$(<"$STATE/dev.pid")"
listen_pid="$(<"$STATE/listen.pid")"
pg_pid="$(<"$STATE/pg.pid")"
chrome_listen="$(<"$STATE/chrome-listen.pid")"
kill -0 "$dev_pid" || fail "dev pid $dev_pid is not running"
kill -0 "$listen_pid" || fail "listen pid $listen_pid is not running"
kill -0 "$pg_pid" || fail "postgres pid $pg_pid is not running"
kill -0 "$chrome_listen" || fail "chrome pid $chrome_listen is not running"

current_listen="$(lsof -nP -iTCP:"$(<"$STATE/port")" -sTCP:LISTEN -t || true)"
[[ "$current_listen" == "$listen_pid" ]] || fail "port $(<"$STATE/port") is owned by [$current_listen], not $listen_pid"
current_pg="$(lsof -nP -iTCP:"$(<"$STATE/pg-port")" -sTCP:LISTEN -t || true)"
[[ "$current_pg" == "$pg_pid" ]] || fail "postgres port is owned by [$current_pg], not $pg_pid"
current_chrome="$(lsof -nP -iTCP:"$(<"$STATE/cdp-port")" -sTCP:LISTEN -t || true)"
[[ "$current_chrome" == "$chrome_listen" ]] || fail "Chrome port is owned by [$current_chrome], not $chrome_listen"

case "$DATABASE_URL" in
  postgres://labors@127.0.0.1:*/labors_verify|postgresql://labors@127.0.0.1:*/labors_verify) ;;
  *) fail "DATABASE_URL is not the local labors_verify database: $DATABASE_URL" ;;
esac

code="$(curl -sS -o "$EVIDENCE/doctor-home.html" -w '%{http_code}' "$BASE/")"
[[ "$code" == "200" ]] || fail "GET / returned $code"
assert_file_contains "$EVIDENCE/doctor-home.html" "<title>Labors</title>"

code="$(curl -sS -o "$EVIDENCE/doctor-dev.html" -w '%{http_code}' "$BASE/dev")"
[[ "$code" == "200" ]] || fail "GET /dev returned $code"
assert_file_contains "$EVIDENCE/doctor-dev.html" "Dev home"

code="$(curl -sS -o "$EVIDENCE/doctor-ui.html" -w '%{http_code}' "$BASE/dev/ui")"
[[ "$code" == "200" ]] || fail "GET /dev/ui returned $code"
assert_file_contains "$EVIDENCE/doctor-ui.html" "UI components"

curl -sS -D "$EVIDENCE/doctor-session.hdr" -o /dev/null "$BASE/dev/session"
assert_file_contains "$EVIDENCE/doctor-session.hdr" "302"
# loader throws redirect("/dev"). curl stores the header with CR LF, so match the line after stripping CR.
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const lines = readFileSync(process.argv[1], "utf8").replaceAll("\r", "").split("\n");
  if (!lines.includes("location: /dev")) {
    console.error(lines);
    process.exit(1);
  }
' "$EVIDENCE/doctor-session.hdr" || fail "GET /dev/session did not redirect to /dev"

code="$(curl -sS -o "$EVIDENCE/doctor-login.html" -w '%{http_code}' "$BASE/login")"
[[ "$code" == "200" ]] || fail "GET /login returned $code, expected 200"
assert_file_contains "$EVIDENCE/doctor-login.html" "Log in"

code="$(curl -sS -o /dev/null -w '%{http_code}' "$BASE/dev/requester")"
[[ "$code" == "404" ]] || fail "GET /dev/requester returned $code, expected 404"

"$PG_BIN/psql" "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "SELECT current_database(), inet_server_addr();" >"$EVIDENCE/doctor-db.txt"
"$PG_BIN/psql" "$DATABASE_URL" -v ON_ERROR_STOP=1 -At -c "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1" >"$EVIDENCE/doctor-tables.txt"
for table in assignments jobs ledger_entries otp_challenges payouts system_state users; do
  grep -qx "$table" "$EVIDENCE/doctor-tables.txt" || fail "missing table $table"
done

curl -sf "http://127.0.0.1:$(<"$STATE/cdp-port")/json/version" >"$EVIDENCE/doctor-chrome.json"
node -v | tee "$EVIDENCE/doctor-node.txt"
echo "doctor ok $BASE"
