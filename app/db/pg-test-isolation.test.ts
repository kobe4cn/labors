// 守卫（#129）：连测试库的用例只能放在 app/db/postgres-repository.test.ts——
// Vitest 多个测试文件并行，连同一个库的用例散在多个文件里会互相 TRUNCATE
// 掉对方正在用的数据，门槛偶发失败。判定标记是 test-db.ts 导出的 pgTestUrl /
// truncateAll（test-db.ts 是定义处、不是测试文件，不在扫描范围）；本文件
// 自己的源码不能出现这两个标记的字面调用，假文件内容用字符串拼接。
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/** 连测试库的调用：命中即说明这个测试文件绕开了唯一允许的 PG 测试文件。 */
const PG_DB_USAGE = /\b(pgTestUrl|truncateAll)\(/;

const ALLOWED_FILE = "db/postgres-repository.test.ts";

/**
 * 找出调用了 pgTestUrl / truncateAll 的测试文件，返回 `相对 app/ 的路径:行号`。
 * postgres-repository.test.ts 是唯一允许连测试库的文件，直接跳过。
 */
export function findPgDbUsage(
  files: { path: string; text: string }[],
): string[] {
  const violations: string[] = [];
  for (const file of files) {
    if (file.path === ALLOWED_FILE) {
      continue;
    }
    file.text.split("\n").forEach((line, index) => {
      if (PG_DB_USAGE.test(line)) {
        violations.push(`${file.path}:${index + 1}`);
      }
    });
  }
  return violations;
}

const dir = new URL("../", import.meta.url);
const appDir = fileURLToPath(dir);

function listTestFiles(): { path: string; text: string }[] {
  return readdirSync(dir, { encoding: "utf8", recursive: true })
    .filter((entry) => /\.(test|spec)\.tsx?$/.test(entry))
    .map((entry) => {
      const absolute = fileURLToPath(new URL(entry, dir));
      return {
        path: relative(appDir, absolute).split(sep).join("/"),
        text: readFileSync(absolute, "utf8"),
      };
    });
}

describe("守卫：连测试库的用例只放在 postgres-repository.test.ts", () => {
  it("扫描 app/ 下所有测试文件，只有 postgres-repository.test.ts 连测试库", () => {
    expect(findPgDbUsage(listTestFiles())).toEqual([]);
  });

  it("别的测试文件调用 pgTestUrl / truncateAll 会被找出来", () => {
    // 字面量拆开拼接，避免守卫自己的源码命中自己。
    const TRUNCATE_CALL = "  await " + "truncateAll" + "(pool);";
    const PG_URL_CALL =
      "  pool = new Pool({ connectionString: " + "pgTestUrl" + "() });";

    expect(
      findPgDbUsage([{ path: "db/seed.test.ts", text: TRUNCATE_CALL }]),
    ).toEqual(["db/seed.test.ts:1"]);
    expect(
      findPgDbUsage([{ path: "db/other.test.ts", text: PG_URL_CALL }]),
    ).toEqual(["db/other.test.ts:1"]);
    // 同样的内容放进唯一允许的文件不算违规：PG 用例挪回去本身不会变红，
    // 变红靠上面两条（守卫去掉检查、或别的文件重新连库时）。
    expect(
      findPgDbUsage([
        { path: ALLOWED_FILE, text: `${TRUNCATE_CALL}\n${PG_URL_CALL}` },
      ]),
    ).toEqual([]);
  });
});
