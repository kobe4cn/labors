// gate-e2e 收尾逻辑的单元测试：输入是 Playwright dot / list reporter 的真实
// 输出片段（从本地跑出来的样例裁剪），不跑 e2e。每条断言锁住的改坏：
// 认不出失败 spec（fix 会话拿不到文件）、GATE_FLAKY 前没逐行列文件
// （sandpipe 开不了 flaky 议题）、重跑仍失败却返回 0（坏改动被合进 main）。
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  E2E_SHARDS,
  MAX_RERUN_FILES,
  buildEnv,
  childEnv,
  createLinePrefixer,
  failedSpecFiles,
  failureSummary,
  finishAfterRerun,
  planAfterFirstRun,
  rerunEnv,
  shardEnv,
  specFromHeader,
} from "./gate-e2e.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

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

describe("buildEnv", () => {
  it("APP_ORIGIN 显式给空串：盖掉外面的值，react-router.config.ts 也就不去读 .env（公网 origin 不写进门槛的产物）", () => {
    expect(buildEnv({ APP_ORIGIN: "https://jobs.example", NO_COLOR: "1", DATABASE_URL: "x" })).toEqual({
      APP_ORIGIN: "",
      DATABASE_URL: "x",
    });
    expect(buildEnv({}).APP_ORIGIN).toBe("");
  });
});

describe("shardEnv", () => {
  it("带 E2E_SKIP_BUILD=1：分片复用门槛开头的构建，不在 run.ts 里再 build", () => {
    expect(shardEnv({}, 1).E2E_SKIP_BUILD).toBe("1");
  });

  it("Playwright 输出目录和 html 报告目录按片分开，盖掉外面传入的同名变量", () => {
    expect(
      shardEnv(
        { DATABASE_URL: "x", E2E_OUTPUT_DIR: "test-results", E2E_REPORT_DIR: "playwright-report" },
        2,
      ),
    ).toEqual({
      DATABASE_URL: "x",
      E2E_SKIP_BUILD: "1",
      E2E_OUTPUT_DIR: "test-results/shard-2",
      E2E_REPORT_DIR: "playwright-report/shard-2",
    });
  });

  it("4 片的目录两两不同：Playwright 开跑会清空 outputDir，目录相同上一片的 trace 就没了", () => {
    const envs = Array.from({ length: E2E_SHARDS }, (_, i) => shardEnv({}, i + 1));
    expect(new Set(envs.map((env) => env.E2E_OUTPUT_DIR))).toEqual(
      new Set(["test-results/shard-1", "test-results/shard-2", "test-results/shard-3", "test-results/shard-4"]),
    );
    expect(new Set(envs.map((env) => env.E2E_REPORT_DIR))).toEqual(
      new Set([
        "playwright-report/shard-1",
        "playwright-report/shard-2",
        "playwright-report/shard-3",
        "playwright-report/shard-4",
      ]),
    );
  });
});

describe("rerunEnv", () => {
  it("重跑落在单独的 rerun 目录（不冲掉分片的 trace），同样跳过构建", () => {
    expect(
      rerunEnv({ E2E_OUTPUT_DIR: "test-results/shard-2", E2E_REPORT_DIR: "playwright-report/shard-2" }),
    ).toEqual({
      E2E_SKIP_BUILD: "1",
      E2E_OUTPUT_DIR: "test-results/rerun",
      E2E_REPORT_DIR: "playwright-report/rerun",
    });
  });
});

describe("createLinePrefixer", () => {
  it("整行加前缀；chunk 末尾的半行先不输出，等下一个 chunk 凑成整行", () => {
    const written = [];
    const prefixer = createLinePrefixer("[shard 1/4] ", (text) => written.push(text));
    prefixer.push("Running 744 tests\n···");
    expect(written).toEqual(["[shard 1/4] Running 744 tests\n"]);
    prefixer.push("F°\n\n  1) [Desktop Chrome] › e2e/x.spec.ts");
    // 空行也带前缀，不丢行；每次交给 write 的都是整行
    expect(written).toEqual([
      "[shard 1/4] Running 744 tests\n",
      "[shard 1/4] ···F°\n",
      "[shard 1/4] \n",
    ]);
    prefixer.flush();
    expect(written).toEqual([
      "[shard 1/4] Running 744 tests\n",
      "[shard 1/4] ···F°\n",
      "[shard 1/4] \n",
      "[shard 1/4]   1) [Desktop Chrome] › e2e/x.spec.ts\n",
    ]);
  });

  it("流结束才 flush：余下的半行补上换行、只冲一次；没有半行时什么都不写", () => {
    const written = [];
    const prefixer = createLinePrefixer("[shard 2/4] ", (text) => written.push(text));
    prefixer.push("  9 passed\n");
    prefixer.flush();
    expect(written).toEqual(["[shard 2/4]   9 passed\n"]);
    prefixer.push("Error: npm run build 失败");
    prefixer.flush();
    prefixer.flush();
    expect(written).toEqual(["[shard 2/4]   9 passed\n", "[shard 2/4] Error: npm run build 失败\n"]);
  });
});

/** 演练失败时假 npm 回放的 Playwright 输出（dot reporter 的失败详情）。 */
const FAILING_OUTPUT = `
  1) [Desktop Chrome] › e2e/drill.spec.ts:3:3 › 演练 ───

    Error: 人为失败

  1 failed
`;

/**
 * 放进 PATH 的假 npm：记下每次被调用的参数和门槛传给它的环境变量，再回放
 * 一点输出。按 gate-e2e 传的参数区分构建、分片（--shard=i/N）和重跑。
 */
const FAKE_NPM = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(
  process.env.FAKE_NPM_CALLS,
  JSON.stringify({
    args,
    appOrigin: process.env.APP_ORIGIN,
    skipBuild: process.env.E2E_SKIP_BUILD,
    outputDir: process.env.E2E_OUTPUT_DIR,
    reportDir: process.env.E2E_REPORT_DIR,
  }) + "\\n",
);
if (args[1] === "build") {
  console.log("fake build ok");
  process.exit(Number(process.env.FAKE_BUILD_EXIT || 0));
}
const shard = /--shard=(\\d)\\/\\d$/.exec(args.at(-1) ?? "");
process.stdout.write("分片 " + (shard ? shard[1] : "rerun") + " 上半");
process.stdout.write("下半\\n");
const failing = shard ? process.env.FAKE_FAIL_SHARD === shard[1] : process.env.FAKE_RERUN_EXIT === "1";
if (failing) {
  console.log(${JSON.stringify(FAILING_OUTPUT)});
  process.exit(1);
}
process.exit(0);
`;

// 整个编排的演练：真的起 node scripts/gate-e2e.mjs，只是 PATH 上的 npm 换成
// 上面的假货，不构建、不跑 e2e。每条断言锁住的改坏：构建没排在分片前面
//（构建坏了还要跑完 4 片才报）、分片没带 E2E_SKIP_BUILD（又构建 4 次）、
// 解析用了带前缀的输出（认不出失败 spec、不重跑）。
describe("main 编排（PATH 上放假 npm）", () => {
  let dir;
  let callsFile;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gate-e2e-"));
    callsFile = join(dir, "calls.jsonl");
    writeFileSync(join(dir, "npm"), FAKE_NPM, { mode: 0o755 });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function runGate(extraEnv = {}) {
    const result = spawnSync(process.execPath, [join("scripts", "gate-e2e.mjs")], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        FAKE_NPM_CALLS: callsFile,
        APP_ORIGIN: "https://jobs.example",
        ...extraEnv,
      },
    });
    const calls = existsSync(callsFile)
      ? readFileSync(callsFile, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
    return { exitCode: result.status, output: `${result.stdout}${result.stderr}`, calls };
  }

  it("先构建一次（APP_ORIGIN 给空串），再 4 片依次跑、每片都带 E2E_SKIP_BUILD=1", () => {
    const { exitCode, calls } = runGate();
    expect(exitCode).toBe(0);
    expect(calls.map((call) => call.args.join(" "))).toEqual([
      "run build",
      "run e2e -- --shard=1/4",
      "run e2e -- --shard=2/4",
      "run e2e -- --shard=3/4",
      "run e2e -- --shard=4/4",
    ]);
    expect(calls[0].appOrigin).toBe("");
    for (const [index, call] of calls.slice(1).entries()) {
      expect(call).toMatchObject({
        skipBuild: "1",
        outputDir: `test-results/shard-${index + 1}`,
        reportDir: `playwright-report/shard-${index + 1}`,
      });
    }
  });

  it("子进程输出逐行带前缀（半行攒到换行再写），构建和每片各输出「退出码、用时」一行，末尾输出总用时", () => {
    const { output } = runGate();
    const lines = output.split("\n");
    expect(lines).toContain("[build] fake build ok");
    expect(output).toMatch(/^gate-e2e: 构建 退出码 0，用时 \d+s$/m);
    expect(output).toMatch(/^gate-e2e: 总用时 \d+s$/m);
    for (let shard = 1; shard <= E2E_SHARDS; shard++) {
      // 假 npm 分两次 write 打出「上半」「下半」，中间没有换行
      expect(lines).toContain(`[shard ${shard}/4] 分片 ${shard} 上半下半`);
      expect(output).toMatch(new RegExp(`^gate-e2e: 分片 ${shard}/4 退出码 0，用时 \\d+s$`, "m"));
    }
  });

  it("某片失败：只把失败的 spec 重跑一次，重跑用 rerun 目录、输出带 [rerun] 前缀；重跑通过输出 GATE_FLAKY、退出码 0", () => {
    const { exitCode, output, calls } = runGate({ FAKE_FAIL_SHARD: "2" });
    expect(exitCode).toBe(0);
    // 认得出失败 spec、会重跑：解析用的是不带前缀的原样输出
    expect(calls).toHaveLength(E2E_SHARDS + 2);
    expect(calls.at(-1)).toMatchObject({
      args: ["run", "e2e", "--", "e2e/drill.spec.ts"],
      skipBuild: "1",
      outputDir: "test-results/rerun",
      reportDir: "playwright-report/rerun",
    });
    expect(output.split("\n")).toContain("[rerun] 分片 rerun 上半下半");
    expect(output).toContain("GATE_FLAKY");
  });

  it("重跑仍失败：退出码非 0、没有 GATE_FLAKY，逐行列出 spec 路径", () => {
    const { exitCode, output } = runGate({ FAKE_FAIL_SHARD: "2", FAKE_RERUN_EXIT: "1" });
    expect(exitCode).toBe(1);
    expect(output).not.toContain("GATE_FLAKY");
    expect(output.split("\n")).toContain("e2e/drill.spec.ts");
  });

  it("构建失败：输出构建的退出码后停下，一片都不跑", () => {
    const { exitCode, output, calls } = runGate({ FAKE_BUILD_EXIT: "3" });
    expect(exitCode).toBe(3);
    expect(output).toMatch(/gate-e2e: 构建 退出码 3，用时 \d+s/);
    expect(calls.map((call) => call.args.join(" "))).toEqual(["run build"]);
  });
});
