#!/usr/bin/env bash
# Start an isolated loopback Postgres, migrate it, and start the dev server
# plus headless Chrome. Evidence goes to $LABORS_VERIFY_ROOT/evidence/$RUN_ID
# and is not deleted by cleanup.sh.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

if [[ -f "$STATE/dev.pid" ]] && kill -0 "$(<"$STATE/dev.pid")" 2>/dev/null; then
  echo "verify-labors: an instance is already running in $STATE. Run cleanup.sh or set LABORS_VERIFY_ROOT." >&2
  exit 1
fi

if [[ ! -x "$REPO/node_modules/.bin/react-router" ]]; then
  echo "verify-labors: dependencies are missing. From $REPO run: npm ci" >&2
  exit 1
fi

shopt -s nullglob
pg_bins=(/usr/lib/postgresql/*/bin)
shopt -u nullglob
if [[ ${#pg_bins[@]} -eq 0 ]]; then
  echo "verify-labors: no /usr/lib/postgresql/*/bin. Install the distro postgresql package. This script does not start Docker." >&2
  exit 1
fi
PG_BIN="${pg_bins[$((${#pg_bins[@]} - 1))]}"

if ! command -v google-chrome >/dev/null; then
  echo "verify-labors: google-chrome is not on PATH." >&2
  exit 1
fi

free_port() {
  node -e 'const net = require("net"); const server = net.createServer(); server.listen(0, "127.0.0.1", () => { console.log(server.address().port); server.close(); });'
}

RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
EVIDENCE="$VERIFY_ROOT/evidence/$RUN_ID"
mkdir -p "$STATE" "$EVIDENCE"
exec > >(tee -a "$EVIDENCE/launch.log") 2>&1

echo "$RUN_ID" >"$STATE/run-id"
echo "$PG_BIN" >"$STATE/pg-bin"
APP_PORT="$(free_port)"
PG_PORT="$(free_port)"
CDP_PORT="$(free_port)"
echo "$APP_PORT" >"$STATE/port"
echo "$PG_PORT" >"$STATE/pg-port"
echo "$CDP_PORT" >"$STATE/cdp-port"

PGDATA="$STATE/pgdata"
"$PG_BIN/initdb" -D "$PGDATA" --username=labors --auth=trust --encoding=UTF8 --locale=C --no-instructions
printf "listen_addresses = '127.0.0.1'\nport = %s\nunix_socket_directories = '%s'\n" "$PG_PORT" "$STATE" >>"$PGDATA/postgresql.conf"
"$PG_BIN/pg_ctl" -D "$PGDATA" -l "$STATE/postgres.log" -w start
PG_PID="$(head -n 1 "$PGDATA/postmaster.pid")"
echo "$PG_PID" >"$STATE/pg.pid"

"$PG_BIN/createdb" -h 127.0.0.1 -p "$PG_PORT" -U labors labors_verify
DATABASE_URL="postgres://labors@127.0.0.1:${PG_PORT}/labors_verify"
echo "$DATABASE_URL" >"$STATE/database-url"
export DATABASE_URL

# drizzle.config.ts does not override an existing DATABASE_URL when .env exists.
(cd "$REPO" && npm run db:migrate)

set -m
(
  cd "$REPO"
  # The dev server refuses to start without the external-service variables
  # (#1357, #1452, #1360, #1361). This proof has no real external service:
  # inline placeholder values, the same string .sandcastle/PROJECT.md uses.
  # No stub process is started here; drives that need one start their own
  # in-process stub (drive-photo.sh uses scripts/s3-stub.ts).
  S3_ENDPOINT=http://127.0.0.1:9000 \
  S3_BUCKET=labors-test-photos \
  S3_ACCESS_KEY_ID=s3-stub \
  S3_SECRET_ACCESS_KEY=s3-stub-secret \
  AWS_SMS_REGION=ap-southeast-2 \
  AWS_SMS_ACCESS_KEY_ID=dev-fake \
  AWS_SMS_SECRET_ACCESS_KEY=dev-fake \
  AWS_SMS_ORIGINATION_IDENTITY=dev-fake \
  STRIPE_SECRET_KEY=sk_test_dev-fake \
  STRIPE_PUBLISHABLE_KEY=pk_test_dev-fake \
  STRIPE_WEBHOOK_SECRET=whsec_dev-fake \
  ADDRESSFINDER_KEY=dev-fake \
  ADDRESSFINDER_SECRET=dev-fake \
  GOOGLE_TRANSLATE_API_KEY=dev-fake \
  exec npm run dev -- --host 127.0.0.1 --port "$APP_PORT" --strictPort
) >"$STATE/dev.log" 2>&1 &
DEV_PID=$!
echo "$DEV_PID" >"$STATE/dev.pid"
ps -o pgid= -p "$DEV_PID" | tr -d ' ' >"$STATE/dev.pgid"

ready=0
for _ in $(seq 1 60); do
  code="$(curl -sS -o "$EVIDENCE/launch-home.html" -w '%{http_code}' "http://127.0.0.1:${APP_PORT}/" || true)"
  if [[ "$code" == "200" ]] && grep -q '<title>Labors</title>' "$EVIDENCE/launch-home.html"; then
    ready=1
    break
  fi
  sleep 1
done
if [[ "$ready" != "1" ]]; then
  echo "verify-labors: dev server did not become ready. See $STATE/dev.log" >&2
  exit 1
fi
if ! grep -F -q "http://127.0.0.1:${APP_PORT}/" "$STATE/dev.log"; then
  echo "verify-labors: dev log is missing the Local URL for port ${APP_PORT}" >&2
  exit 1
fi
lsof -nP -iTCP:"$APP_PORT" -sTCP:LISTEN -t >"$STATE/listen.pid"
# lsof prints one pid per listener. Keep the first line if a child also shows up.
listen_first="$(head -n 1 "$STATE/listen.pid")"
printf '%s\n' "$listen_first" >"$STATE/listen.pid"

google-chrome \
  --headless=new \
  --disable-gpu \
  --no-sandbox \
  --disable-dev-shm-usage \
  --remote-debugging-port="$CDP_PORT" \
  --user-data-dir="$STATE/chrome" \
  about:blank >"$STATE/chrome.log" 2>&1 &
CHROME_PID=$!
echo "$CHROME_PID" >"$STATE/chrome.pid"
ps -o pgid= -p "$CHROME_PID" | tr -d ' ' >"$STATE/chrome.pgid"

chrome_ready=0
for _ in $(seq 1 40); do
  if curl -sf "http://127.0.0.1:${CDP_PORT}/json/version" >"$EVIDENCE/chrome-version.json"; then
    chrome_ready=1
    break
  fi
  sleep 0.25
done
if [[ "$chrome_ready" != "1" ]]; then
  echo "verify-labors: Chrome DevTools port ${CDP_PORT} did not open. See $STATE/chrome.log" >&2
  exit 1
fi
lsof -nP -iTCP:"$CDP_PORT" -sTCP:LISTEN -t >"$STATE/chrome-listen.pid"
chrome_first="$(head -n 1 "$STATE/chrome-listen.pid")"
printf '%s\n' "$chrome_first" >"$STATE/chrome-listen.pid"

{
  echo "node $(node -v)"
  echo "$("$PG_BIN/postgres" -V)"
  echo "$(google-chrome --version)"
  echo "DATABASE_URL=$DATABASE_URL"
  echo "APP=http://127.0.0.1:${APP_PORT}/"
} | tee "$EVIDENCE/versions.txt"

echo "launch ready http://127.0.0.1:${APP_PORT}/ evidence=$EVIDENCE"
