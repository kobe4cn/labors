// db:check-drift 判定逻辑的单元测试（#217，#199 1/2）：detectDrift /
// diffDirs 是纯函数，这里不跑 drizzle-kit、不碰仓库的 drizzle/ 目录。
// 「输出含 No schema changes 但 changedFiles 非空 → 失败」一条是
// 「去掉检查就变红」的哨兵：删掉 detectDrift 里的 changedFiles 分支，
// 这条用的输入会回到 ok，测试随之变红。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { detectDrift, diffDirs } from "./check-drift";

/** 本文件建过的临时目录，afterEach 统一清掉。 */
const scratch: string[] = [];

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "check-drift-test-"));
  scratch.push(dir);
  return dir;
}

/** 造一个形如 drizzle/ 的最小目录树：一个迁移 SQL + meta/ 下两个文件。 */
function makeTree(root: string): void {
  mkdirSync(join(root, "meta"), { recursive: true });
  writeFileSync(join(root, "0000_bumpy_speedball.sql"), "-- bumpy\n");
  writeFileSync(join(root, "meta", "_journal.json"), '{ "entries": [] }\n');
  writeFileSync(join(root, "meta", "0000_snapshot.json"), '{ "id": 0 }\n');
}

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("detectDrift", () => {
  it("一致：退出码 0、输出含 No schema changes、无改动文件 → ok", () => {
    expect(detectDrift("No schema changes, nothing to migrate 😴", [], 0)).toEqual({
      ok: true,
    });
  });

  it("输出带 ANSI 颜色和 emoji 的真实输出也认得 No schema changes → ok", () => {
    const output =
      "\u001b[36m11 tables\u001b[39m\n\u001b[32mNo schema changes\u001b[39m, nothing to migrate 😴\n";
    expect(detectDrift(output, [], 0)).toEqual({ ok: true });
  });

  it("输出不含 No schema changes（generate 生成了新迁移）→ 失败", () => {
    const result = detectDrift(
      "[✓] Your SQL migration file ➜ drizzle/0010_bold_lion.sql 🚀",
      [],
      0,
    );
    expect(result.ok).toBe(false);
  });

  it("输出含 No schema changes 但有改动文件 → 失败（去掉文件比较这条就变红）", () => {
    const result = detectDrift("No schema changes, nothing to migrate 😴", [
      "drizzle/meta/0010_snapshot.json",
    ], 0);
    expect(result.ok).toBe(false);
  });

  it.each([[1], [130]])("退出码非 0（%i）→ 失败", (exitCode) => {
    expect(detectDrift("No schema changes, nothing to migrate 😴", [], exitCode).ok).toBe(false);
  });

  it("退出码 null（超时或没能启动）→ 失败", () => {
    expect(detectDrift("", [], null).ok).toBe(false);
  });

  it("失败时 reason 说明原因（非空）", () => {
    expect(detectDrift("...", [], 1).reason ?? "").not.toBe("");
    expect(detectDrift("No schema changes", ["drizzle/0010_bold_lion.sql"], 0).reason ?? "").not.toBe("");
    expect(detectDrift("", [], null).reason ?? "").not.toBe("");
  });
});

describe("diffDirs", () => {
  it("两个目录完全一致 → 空", () => {
    const a = scratchDir();
    const b = scratchDir();
    makeTree(a);
    makeTree(b);
    expect(diffDirs(a, b)).toEqual([]);
  });

  it("b 里新增文件 → 报出该文件（相对路径）", () => {
    const a = scratchDir();
    const b = scratchDir();
    makeTree(a);
    makeTree(b);
    writeFileSync(join(b, "meta", "0010_snapshot.json"), '{ "id": 10 }\n');
    expect(diffDirs(a, b)).toEqual(["meta/0010_snapshot.json"]);
  });

  it("同名文件内容被改 → 报出该文件", () => {
    const a = scratchDir();
    const b = scratchDir();
    makeTree(a);
    makeTree(b);
    writeFileSync(join(b, "meta", "_journal.json"), '{ "entries": [1] }\n');
    expect(diffDirs(a, b)).toEqual(["meta/_journal.json"]);
  });

  it("b 里少了文件（快照被删）→ 也报出差异", () => {
    const a = scratchDir();
    const b = scratchDir();
    makeTree(a);
    makeTree(b);
    rmSync(join(b, "meta", "0000_snapshot.json"));
    expect(diffDirs(a, b)).toEqual(["meta/0000_snapshot.json"]);
  });
});
