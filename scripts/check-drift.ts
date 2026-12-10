// db:check-drift（#217，#199 1/2）：本地检查 app/db/schema.ts 与 drizzle/
// 迁移快照是否一致——schema 改了没跑 db:generate、或快照被手改时，以非零
// 码退出并提示修复办法。做法：把 drizzle/ 复制到系统临时目录，对副本跑
// 一次 drizzle-kit generate，再比较副本与工作区（CI 接入在后续子票）。
//
// 不连接、不改动任何数据库，也不往工作区写文件：generate 本身只读 schema
// 和快照做本地 diff；子进程的 DATABASE_URL 一律盖成占位值（CLI 参数模式
// 下 drizzle-kit 不读 drizzle.config.ts，占位值是防止将来改读时连真实库）。
//
// 三个信号任一命中即判漂移：退出码非 0、输出不含 "No schema changes"、
// 副本里出现新增或改动文件（drizzle-kit generate 无论有没有变化退出码都
// 是 0，只能靠后两个信号）。
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** 判定不一致时输出的修复提示（验收标准 1 的文案）。 */
const FIX_HINT = "schema 与迁移快照不一致，请运行 npm run db:generate";

/** 占位连接串：绝不能把真实 DATABASE_URL 传给检查子进程。 */
const PLACEHOLDER_DATABASE_URL = "postgres://placeholder@localhost:5432/placeholder";

export type DriftResult = { ok: boolean; reason?: string };

/**
 * 漂移判定的纯函数：`ok` 只在 drizzle-kit generate 退出码为 0、输出
 * includes("No schema changes")、且 changedFiles 为空时成立。changedFiles
 * 是 generate 之后副本相对工作区新增 / 改动的文件列表（相对 drizzle/ 的
 * 路径，带 `drizzle/` 前缀）。
 */
export function detectDrift(
  output: string,
  changedFiles: readonly string[],
  exitCode: number | null,
): DriftResult {
  if (exitCode === null) {
    return { ok: false, reason: "drizzle-kit generate 没有正常退出（超时或没能启动）" };
  }
  if (exitCode !== 0) {
    return { ok: false, reason: `drizzle-kit generate 退出码 ${exitCode}` };
  }
  if (!output.includes("No schema changes")) {
    return {
      ok: false,
      reason: '输出里没有 "No schema changes"，说明 schema 有未生成迁移的改动',
    };
  }
  if (changedFiles.length > 0) {
    return {
      ok: false,
      reason: `迁移目录出现新增或改动的文件：${changedFiles.join("、")}`,
    };
  }
  return { ok: true };
}

/** 递归列出 dir 下所有文件的相对路径（子目录用 / 分隔）。 */
function listFiles(dir: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...listFiles(join(dir, entry.name), rel));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files;
}

/**
 * 比较两个目录，返回 b 相对 a 新增、改动（字节不同）或少了的文件相对
 * 路径，按字典序排序。
 */
export function diffDirs(a: string, b: string): string[] {
  const inA = new Set(listFiles(a));
  const inB = new Set(listFiles(b));
  const changed: string[] = [];
  for (const rel of inB) {
    if (
      !inA.has(rel) ||
      !readFileSync(join(a, rel)).equals(readFileSync(join(b, rel)))
    ) {
      changed.push(rel);
    }
  }
  for (const rel of inA) {
    if (!inB.has(rel)) changed.push(rel);
  }
  return changed.sort();
}

function main(): void {
  const tmp = mkdtempSync(join(tmpdir(), "labors-drift-"));
  try {
    cpSync(join(ROOT, "drizzle"), tmp, { recursive: true });
    // drizzle-kit 的 --out 只认相对 cwd 的路径：绝对路径会被加 "./" 前缀
    // 后按 cwd 解析，指向不存在的位置（实测 0.31.11），所以先换算。
    const out = relative(ROOT, tmp);
    const proc = spawnSync(
      join(ROOT, "node_modules", ".bin", "drizzle-kit"),
      [
        "generate",
        "--dialect",
        "postgresql",
        "--schema",
        "./app/db/schema.ts",
        "--out",
        out,
      ],
      {
        cwd: ROOT,
        // stdin 必须 ignore：遇到删列 / 改名这类歧义变更时 drizzle-kit 会
        // 弹交互式选择，不 ignore 会一直挂着等到超时。
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
        encoding: "utf8",
        env: { ...process.env, DATABASE_URL: PLACEHOLDER_DATABASE_URL },
      },
    );
    const output = `${proc.stdout ?? ""}\n${proc.stderr ?? ""}`;
    const changed = diffDirs(join(ROOT, "drizzle"), tmp).map(
      (rel) => `drizzle/${rel}`,
    );
    const result = detectDrift(output, changed, proc.status);
    if (result.ok) {
      console.log("schema 与迁移快照一致（No schema changes，迁移目录无新增或改动文件）");
      return;
    }
    console.error(FIX_HINT);
    console.error(`原因：${result.reason}`);
    if (proc.error) console.error(proc.error);
    process.exitCode = 1;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** 只有直接 `tsx scripts/check-drift.ts` 时才执行检查，被测试 import 时不跑。 */
function isDirectRun(argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun(process.argv[1])) {
  main();
}
