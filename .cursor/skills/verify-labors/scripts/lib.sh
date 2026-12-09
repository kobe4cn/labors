# Shared paths for verify-labors. Source this; do not execute it.
_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$_LIB_DIR/../../../.." && pwd)"
VERIFY_ROOT="${LABORS_VERIFY_ROOT:-/tmp/labors-verify}"
STATE="$VERIFY_ROOT/state"

load_run() {
  if [[ ! -f "$STATE/run-id" ]]; then
    echo "verify-labors: no instance in $STATE. Run scripts/launch.sh first." >&2
    exit 1
  fi
  RUN_ID="$(<"$STATE/run-id")"
  EVIDENCE="$VERIFY_ROOT/evidence/$RUN_ID"
  BASE="http://127.0.0.1:$(<"$STATE/port")"
  DATABASE_URL="$(<"$STATE/database-url")"
  export DATABASE_URL
  PG_BIN="$(<"$STATE/pg-bin")"
}

assert_json() {
  local file="$1"
  local expr="$2"
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const data = JSON.parse(readFileSync(process.argv[1], "utf8"));
    const ok = Function("data", "return (" + process.argv[2] + ");")(data);
    if (!ok) {
      console.error("assertion failed:", process.argv[2]);
      console.error(JSON.stringify(data).slice(0, 2000));
      process.exit(1);
    }
  ' "$file" "$expr"
}

assert_file_contains() {
  local file="$1"
  local text="$2"
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const body = readFileSync(process.argv[1], "utf8");
    if (!body.includes(process.argv[2])) {
      console.error("missing text in", process.argv[1], ":", process.argv[2]);
      process.exit(1);
    }
  ' "$file" "$text"
}
