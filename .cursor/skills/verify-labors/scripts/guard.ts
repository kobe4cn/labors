import type { Pool } from "pg";

/**
 * Refuse anything except the loopback database launch.sh created.
 * Do not read .env. A missing DATABASE_URL is a failure.
 */
export function assertVerifyDatabaseUrl(url: string | undefined): string {
  if (url === undefined || url === "") {
    throw new Error(
      "DATABASE_URL is unset. Run launch.sh. This script does not read .env.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("DATABASE_URL is not a URL");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`refusing database protocol ${parsed.protocol}`);
  }
  const host = parsed.hostname;
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw new Error(`refusing non-local database host ${host}`);
  }
  const db = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!/^labors_verify($|_)/.test(db)) {
    throw new Error(`refusing database name ${db}`);
  }
  return url;
}

export async function assertConnectedDatabase(pool: Pool): Promise<string> {
  const result = await pool.query<{ db: string; addr: string | null }>(
    "SELECT current_database() AS db, inet_server_addr()::text AS addr",
  );
  const row = result.rows[0];
  if (row === undefined || !/^labors_verify($|_)/.test(row.db)) {
    throw new Error(`connected to unexpected database ${row?.db}`);
  }
  // PostgreSQL reports the listener as 127.0.0.1/32 for a TCP connection to loopback.
  const addr = row.addr ?? "";
  const loopback =
    addr === "127.0.0.1" ||
    addr.startsWith("127.0.0.1/") ||
    addr === "::1" ||
    addr.startsWith("::1/");
  if (!loopback) {
    throw new Error(`connected to unexpected server address ${row.addr}`);
  }
  return row.db;
}
