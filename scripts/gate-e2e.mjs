// 门槛里跑全量 e2e（sandpipe gate.script 的最后一步）：和 CI 一样按
// E2E_SHARDS 个分片依次跑（`npm run e2e -- --shard=i/N`，每个分片 run.ts 都
// 重新清库、迁移、seed、构建）；有失败时只把失败的 spec 文件再跑一次
// （`npm run e2e -- <文件…>`），按 sandpipe 门槛输出约定收尾
// （node_modules/sandpipe/docs/config.zh-CN.md「门槛」一节）：
//
// - 重跑全过：退出码 0，先逐行列出重跑过的文件（整行就是路径，sandpipe
//   按 gate.testFile 整行匹配认文件），再输出一行 GATE_FLAKY，后面是第一次
//   失败的摘要（` FAIL <文件>` 加首条错误，sandpipe 拿它当偶发签名）。
//   流水线会为这些文件开 flaky 议题。
// - 重跑仍失败：退出码非 0，末尾列出仍失败的 spec 路径和首条错误，fix 会话
//   直接看得到该修哪个文件。
// - 没认出失败的 spec（迁移、构建、起服务等编排阶段出错）：不重跑，原样
//   返回退出码；失败文件太多（超过 MAX_RERUN_FILES）也不重跑——大面积
//   失败几乎不会是偶发，重跑只是白等。
//
// 为什么分片而不是一次跑完：CI 每个分片一份全新的库，spec 之间的数据残留
// 只在同一分片内累积。沙箱里一次跑完全部 spec 时，main-flow 前面十几个
// spec 留下的数据会让它中途超时（2027-01-01 在沙箱镜像里实测：Bonus 候选
// 名单用例 30s 超时，串行组后面 123 条没跑，再级联出 4 个 NZBN 撞号），
// 而同一提交 CI 是绿的。分片和 CI 对齐，门槛红了 CI 也会红，反之亦然。
// 分片数改了要同步 .github/workflows/ci.yml 的 matrix.shard（有测试对齐）。
//
// 子进程去掉 NO_COLOR / FORCE_COLOR：sandpipe 门槛默认设 NO_COLOR=1、FORCE_COLOR=0，
// Playwright 又会给 worker 进程设 FORCE_COLOR；NO_COLOR 和 FORCE_COLOR 同时在时
// node 每起一个进程就往 stderr 打一行「The 'NO_COLOR' env is ignored」Warning，
// 断言 CLI stderr 为空的 spec（worker-ban-walkthrough 流程 2）会因此稳定失败
// （沙箱镜像实测）。CI 两个都不设，这里与 CI 对齐。子进程的 stdout 是管道，
// Playwright reporter 本来就不上色，解析前也会去掉 ANSI 码。
//
// 识别失败 spec 靠 Playwright list / dot reporter 的失败详情标题行
// （`  1) [Desktop Chrome] › e2e/xxx.spec.ts:12:3 › 标题 ───`），两种 reporter
// 格式相同（playwright.config.ts 在沙箱里用 dot）。
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 分片数，与 .github/workflows/ci.yml 的 e2e matrix.shard 一致。 */
export const E2E_SHARDS = 4;

/** 失败 spec 超过这个数就不重跑，直接判失败。 */
export const MAX_RERUN_FILES = 8;

/** 摘要里每个失败用例最多保留的行数，免得撑大 fix 会话的上下文。 */
const SUMMARY_LINES_PER_FAILURE = 12;

const FAILURE_HEADER = /^\s*\d+\) \[[^\]]*\] › (\S+?):\d+:\d+(?: › |\s|$)/;

/** 失败详情标题行里的 spec 路径；不是标题行返回 undefined。缺 e2e/ 前缀时补上。 */
export function specFromHeader(line) {
  const match = FAILURE_HEADER.exec(line);
  if (!match) return undefined;
  const file = match[1];
  return file.startsWith("e2e/") ? file : `e2e/${file}`;
}

/** 从 Playwright 输出里按出现顺序取失败的 spec 文件（去重）。 */
export function failedSpecFiles(output) {
  const files = [];
  for (const line of stripAnsi(output).split("\n")) {
    const file = specFromHeader(line);
    if (file && !files.includes(file)) files.push(file);
  }
  return files;
}

/**
 * 每个失败用例的首条错误：[{ file, title, error, lines }]。error 是标题行之后
 * 第一行以 Error 开头（或含 Error:）的文字，找不到时取第一行非空文字；
 * lines 是截断后的详情，给人和 fix 会话看。
 */
export function failureDetails(output) {
  const lines = stripAnsi(output).split("\n");
  const details = [];
  for (let i = 0; i < lines.length; i++) {
    const file = specFromHeader(lines[i]);
    if (!file) continue;
    const title = lines[i].trim().replace(/\s*─+\s*$/, "");
    const body = [];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (specFromHeader(line) || /^\s+\d+ (failed|flaky|passed|skipped|did not run)\b/.test(line)) break;
      body.push(line);
    }
    const nonEmpty = body.map((line) => line.trim()).filter((line) => line !== "");
    const error = nonEmpty.find((line) => /^\w*Error\b|Error:/.test(line)) ?? nonEmpty[0] ?? "";
    details.push({
      file,
      title,
      error,
      lines: trimBlankEdges(body).slice(0, SUMMARY_LINES_PER_FAILURE),
    });
  }
  return details;
}

/**
 * 第一次失败的摘要：每个失败文件一段，首行 ` FAIL <文件>`、次行首条错误
 * （sandpipe 取 FAIL 行后第一行非空文字当偶发签名），再跟标题和截断的详情。
 */
export function failureSummary(output) {
  const seen = new Set();
  const blocks = [];
  for (const detail of failureDetails(output)) {
    if (seen.has(detail.file)) continue;
    seen.add(detail.file);
    blocks.push([` FAIL ${detail.file}`, detail.error || "(没有取到错误信息)", detail.title, ...detail.lines].join("\n"));
  }
  return blocks.join("\n\n");
}

/**
 * 根据两次运行的结果决定怎么收尾（纯函数，main 只负责跑命令和打印）。
 * 返回 { exitCode, rerun?: string[], text }：rerun 非空表示要先重跑这些文件，
 * 再用 rerun 的结果调 finish。
 */
export function planAfterFirstRun(firstExit, firstOutput) {
  if (firstExit === 0) return { exitCode: 0, text: "" };
  const files = failedSpecFiles(firstOutput);
  if (files.length === 0) {
    return {
      exitCode: firstExit,
      text: `gate-e2e: e2e 退出码 ${firstExit}，输出里没认出失败的 spec（编排阶段出错？见上面的输出），不重跑。`,
    };
  }
  if (files.length > MAX_RERUN_FILES) {
    return {
      exitCode: firstExit,
      text: [
        `gate-e2e: ${files.length} 个 spec 失败（超过 ${MAX_RERUN_FILES} 个不重跑），失败的 spec：`,
        ...files,
        "",
        failureSummary(firstOutput),
      ].join("\n"),
    };
  }
  return { exitCode: firstExit, rerun: files, text: "" };
}

/** 重跑之后的收尾文字与退出码。 */
export function finishAfterRerun(rerunFiles, firstOutput, rerunExit, rerunOutput) {
  if (rerunExit === 0) {
    return {
      exitCode: 0,
      text: [
        "gate-e2e: 失败的 spec 单独重跑后通过（偶发），重跑过的文件：",
        ...rerunFiles,
        "GATE_FLAKY",
        "第一次失败的摘要：",
        failureSummary(firstOutput),
      ].join("\n"),
    };
  }
  const stillFailing = failedSpecFiles(rerunOutput);
  const summary = failureSummary(rerunOutput);
  return {
    exitCode: rerunExit,
    text: [
      "gate-e2e: 失败的 spec 单独重跑后仍失败，仍失败的 spec：",
      ...(stillFailing.length > 0 ? stillFailing : rerunFiles),
      "",
      summary || `（重跑退出码 ${rerunExit}，输出里没认出失败用例，见上面重跑的输出）`,
    ].join("\n"),
  };
}

/** 传给 e2e 子进程的环境：去掉 NO_COLOR 和 FORCE_COLOR（见文件头）。 */
export function childEnv(env) {
  const next = { ...env };
  delete next.NO_COLOR;
  delete next.FORCE_COLOR;
  return next;
}

function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

function trimBlankEdges(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === "") start++;
  while (end > start && lines[end - 1].trim() === "") end--;
  return lines.slice(start, end);
}

/** 跑 `npm run e2e [-- 参数…]`：输出原样转给终端，同时收集下来给解析用。 */
function runE2e(extraArgs) {
  const args = ["run", "e2e", ...(extraArgs.length > 0 ? ["--", ...extraArgs] : [])];
  console.log(`gate-e2e: npm ${args.join(" ")}`);
  return new Promise((resolvePromise) => {
    const child = spawn("npm", args, { stdio: ["ignore", "pipe", "pipe"], env: childEnv(process.env) });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
      process.stderr.write(chunk);
    });
    child.on("error", (error) => {
      output += `\n${error.message}\n`;
      resolvePromise({ exitCode: 1, output });
    });
    child.on("close", (code, signal) => {
      resolvePromise({ exitCode: code ?? (signal ? 1 : 0), output });
    });
  });
}

async function main() {
  // 分片依次跑完（一个分片红了也接着跑，一次拿到全部失败），输出拼起来当「第一次」。
  let firstExit = 0;
  let firstOutput = "";
  for (let shard = 1; shard <= E2E_SHARDS; shard++) {
    const started = Date.now();
    const run = await runE2e([`--shard=${shard}/${E2E_SHARDS}`]);
    console.log(
      `gate-e2e: 分片 ${shard}/${E2E_SHARDS} 退出码 ${run.exitCode}，用时 ${Math.round((Date.now() - started) / 1000)}s`,
    );
    if (run.exitCode !== 0 && firstExit === 0) firstExit = run.exitCode;
    firstOutput += `${run.output}\n`;
  }
  const first = { exitCode: firstExit, output: firstOutput };
  const plan = planAfterFirstRun(first.exitCode, first.output);
  if (!plan.rerun) {
    if (plan.text) console.log(`\n${plan.text}`);
    process.exit(plan.exitCode);
  }
  console.log(`\ngate-e2e: ${plan.rerun.length} 个 spec 失败，单独重跑一次：${plan.rerun.join(" ")}`);
  const rerun = await runE2e(plan.rerun);
  const result = finishAfterRerun(plan.rerun, first.output, rerun.exitCode, rerun.output);
  console.log(`\n${result.text}`);
  process.exit(result.exitCode);
}

/** 只有直接 `node scripts/gate-e2e.mjs` 时才跑，被测试 import 时不跑。 */
function isDirectRun(argv1) {
  if (!argv1) return false;
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun(process.argv[1])) main();
