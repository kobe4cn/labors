// gate-e2e 收尾逻辑的单元测试：输入是 Playwright dot / list reporter 的真实
// 输出片段（从本地跑出来的样例裁剪），不跑 e2e。每条断言锁住的改坏：
// 认不出失败 spec（fix 会话拿不到文件）、GATE_FLAKY 前没逐行列文件
// （sandpipe 开不了 flaky 议题）、重跑仍失败却返回 0（坏改动被合进 main）。
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  E2E_SHARDS,
  MAX_RERUN_FILES,
  childEnv,
  failedSpecFiles,
  failureSummary,
  finishAfterRerun,
  planAfterFirstRun,
  specFromHeader,
} from "./gate-e2e.mjs";

const DOT_OUTPUT = `
Running 744 tests using 1 worker
··F°·F

  1) [Desktop Chrome] › e2e/main-flow.spec.ts:37200:3 › 主链路 › Category 与费率的运营命令补写审计 ───────────

    Error: expect(locator).toBeVisible() failed

    Locator: getByText('The percentage can be at most 30%.')
    Expected: visible
    Timeout: 5000ms

      at /home/agent/workspace/e2e/main-flow.spec.ts:37287:67

    Error Context: test-results/main-flow-主链路/error-context.md

  2) [Desktop Chrome] › e2e/requester-tables-mobile.spec.ts:94:1 › Favorites 名单与 Organization 工单页手机窄屏 ──

    OrganizationNzbnTakenError: createOrganization: nzbn is already registered

        at PostgresRepository.createOrganization (/home/agent/workspace/app/db/postgres-repository.ts:5819:13)

  3) [Desktop Chrome] › e2e/main-flow.spec.ts:37400:3 › 主链路 › 后一个也失败 ──────────

    Error: boom

  3 failed
    [Desktop Chrome] › e2e/main-flow.spec.ts:37200:3 › 主链路 › Category 与费率的运营命令补写审计 ─────
    [Desktop Chrome] › e2e/requester-tables-mobile.spec.ts:94:1 › Favorites 名单与 Organization 工单页手机窄屏
    [Desktop Chrome] › e2e/main-flow.spec.ts:37400:3 › 主链路 › 后一个也失败
  5 did not run
  732 passed (16.7m)
`;

const LIST_PASS_LINES = `
  ✓  1 [Desktop Chrome] › e2e/a-flow.spec.ts:3:3 › 主链路 › one (2ms)
  ✘  2 [Desktop Chrome] › e2e/a-flow.spec.ts:4:3 › 主链路 › two fails (1ms)
  -  3 [Desktop Chrome] › e2e/a-flow.spec.ts:5:3 › 主链路 › three
`;

/** sandpipe 认偶发文件的办法（dist 里的同一段逻辑）：最后一个 GATE_FLAKY 之前、整行匹配 gate.testFile 的行。 */
function sandpipeFlakyFiles(output) {
  const testFile = /\S+\.(test|spec)\.[cm]?[jt]sx?/;
  const before = output.split("GATE_FLAKY").slice(0, -1).join("\n");
  return [...new Set(before.match(new RegExp(`^${testFile.source}$`, "gm")) ?? [])];
}

describe("specFromHeader", () => {
  it("认失败详情标题行，缺 e2e/ 前缀时补上", () => {
    expect(specFromHeader("  1) [Desktop Chrome] › e2e/x.spec.ts:12:3 › t ───")).toBe("e2e/x.spec.ts");
    expect(specFromHeader("  12) [Desktop Chrome] › x.spec.ts:1:1 › t")).toBe("e2e/x.spec.ts");
  });

  it("list reporter 的逐条结果行和汇总行不算失败标题", () => {
    for (const line of LIST_PASS_LINES.split("\n")) expect(specFromHeader(line)).toBeUndefined();
    expect(specFromHeader("    [Desktop Chrome] › e2e/x.spec.ts:12:3 › t")).toBeUndefined();
  });
});

describe("failedSpecFiles", () => {
  it("按出现顺序去重取失败的 spec 文件", () => {
    expect(failedSpecFiles(DOT_OUTPUT)).toEqual([
      "e2e/main-flow.spec.ts",
      "e2e/requester-tables-mobile.spec.ts",
    ]);
  });

  it("带 ANSI 颜色码也认得出", () => {
    expect(failedSpecFiles("\u001b[31m  1) [Desktop Chrome] › e2e/x.spec.ts:1:1 › t\u001b[39m")).toEqual([
      "e2e/x.spec.ts",
    ]);
  });

  it("全过或只有 list 的通过行时为空", () => {
    expect(failedSpecFiles(`${LIST_PASS_LINES}\n  3 passed (1s)`)).toEqual([]);
  });
});

describe("failureSummary", () => {
  it("每个文件一段：FAIL 行的下一行是首条错误（sandpipe 的偶发签名）", () => {
    const summary = failureSummary(DOT_OUTPUT);
    const lines = summary.split("\n");
    expect(lines[0]).toBe(" FAIL e2e/main-flow.spec.ts");
    expect(lines[1]).toBe("Error: expect(locator).toBeVisible() failed");
    const mobile = lines.indexOf(" FAIL e2e/requester-tables-mobile.spec.ts");
    expect(lines[mobile + 1]).toBe(
      "OrganizationNzbnTakenError: createOrganization: nzbn is already registered",
    );
    // 同一文件的第二个失败不再单列一段
    expect(summary.match(/ FAIL e2e\/main-flow\.spec\.ts/g)).toHaveLength(1);
    // 详情在汇总行之前截止
    expect(summary).not.toContain("732 passed");
  });
});

describe("planAfterFirstRun", () => {
  it("全过直接 0，不重跑", () => {
    expect(planAfterFirstRun(0, "  744 passed")).toEqual({ exitCode: 0, text: "" });
  });

  it("有失败 spec 时要求只重跑这些文件", () => {
    expect(planAfterFirstRun(1, DOT_OUTPUT).rerun).toEqual([
      "e2e/main-flow.spec.ts",
      "e2e/requester-tables-mobile.spec.ts",
    ]);
  });

  it("没认出失败 spec（编排阶段出错）时不重跑，保留原退出码", () => {
    const plan = planAfterFirstRun(1, "Error: npm run build 失败");
    expect(plan.rerun).toBeUndefined();
    expect(plan.exitCode).toBe(1);
  });

  it("失败文件超过上限不重跑，退出码非 0 且逐行列出文件", () => {
    const many = Array.from(
      { length: MAX_RERUN_FILES + 1 },
      (_, i) => `  ${i + 1}) [Desktop Chrome] › e2e/f${i}.spec.ts:1:1 › t\n\n    Error: x${i}\n`,
    ).join("\n");
    const plan = planAfterFirstRun(1, many);
    expect(plan.rerun).toBeUndefined();
    expect(plan.exitCode).toBe(1);
    expect(plan.text.split("\n")).toContain("e2e/f0.spec.ts");
    expect(plan.text).not.toContain("GATE_FLAKY");
  });
});

describe("finishAfterRerun", () => {
  const files = ["e2e/main-flow.spec.ts", "e2e/requester-tables-mobile.spec.ts"];

  it("重跑通过：退出码 0，GATE_FLAKY 前逐行列出重跑过的文件，后面是第一次失败摘要", () => {
    const result = finishAfterRerun(files, DOT_OUTPUT, 0, "  400 passed");
    expect(result.exitCode).toBe(0);
    const [before, after] = result.text.split("GATE_FLAKY");
    expect(sandpipeFlakyFiles(result.text)).toEqual(files);
    expect(before).not.toContain(" FAIL ");
    expect(after).toContain(" FAIL e2e/main-flow.spec.ts\nError: expect(locator).toBeVisible() failed");
  });

  it("重跑仍失败：退出码非 0、不带 GATE_FLAKY，列出仍失败的 spec 与首条错误", () => {
    const rerunOutput = `
  1) [Desktop Chrome] › e2e/main-flow.spec.ts:37200:3 › 主链路 › 费率 ───

    Error: expect(locator).toBeVisible() failed

  1 failed
`;
    const result = finishAfterRerun(files, DOT_OUTPUT, 1, rerunOutput);
    expect(result.exitCode).toBe(1);
    expect(result.text).not.toContain("GATE_FLAKY");
    const lines = result.text.split("\n");
    expect(lines).toContain("e2e/main-flow.spec.ts");
    expect(lines).not.toContain("e2e/requester-tables-mobile.spec.ts");
    expect(result.text).toContain("Error: expect(locator).toBeVisible() failed");
  });

  it("重跑失败但认不出用例（比如重跑时构建挂了）：退出码非 0，列出重跑的文件", () => {
    const result = finishAfterRerun(files, DOT_OUTPUT, 1, "Error: npm run build 失败");
    expect(result.exitCode).toBe(1);
    expect(result.text.split("\n")).toEqual(expect.arrayContaining(files));
  });
});

describe("与 CI 对齐", () => {
  it("分片数等于 ci.yml e2e 作业的 matrix.shard 个数", () => {
    const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    const match = /^\s+shard: \[([^\]]*)\]/m.exec(ci);
    expect(match).not.toBeNull();
    expect(match[1].split(",").map((s) => s.trim())).toHaveLength(E2E_SHARDS);
  });
});

describe("childEnv", () => {
  it("去掉 NO_COLOR 和 FORCE_COLOR（Playwright 会给 worker 设 FORCE_COLOR，两个同时在 node 会往 stderr 打警告），其余变量原样保留", () => {
    expect(childEnv({ NO_COLOR: "1", FORCE_COLOR: "0", DATABASE_URL: "x" })).toEqual({
      DATABASE_URL: "x",
    });
  });
});
