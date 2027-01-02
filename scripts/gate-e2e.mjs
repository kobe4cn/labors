// 门槛里跑全量 e2e（sandpipe gate.script 的最后一步）：先构建一次，再和 CI
// 一样按 E2E_SHARDS 个分片依次跑（`npm run e2e -- --shard=i/N`，每个分片
// run.ts 照旧清库、迁移、seed，但带 E2E_SKIP_BUILD=1 复用这份构建）；有失败
// 时只把失败的 spec 文件再跑一次（`npm run e2e -- <文件…>`），按 sandpipe
// 门槛输出约定收尾（node_modules/sandpipe/docs/config.zh-CN.md「门槛」一节）：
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
// 为什么只构建一次（#3925）：run.ts 自己的构建只为把 APP_ORIGIN（随机端口）
// 写进 allowedActionOrigins，而同源 POST 不靠它放行（收款实例 #1994 起就跑在
// 构建时不知道的端口上），所以门槛先 `APP_ORIGIN="" npm run build` 一次，各片
// 和重跑都复用 build/。APP_ORIGIN 显式给空串：不设时 react-router.config.ts
// 会读本地 .env，可能把公网 origin 写进产物。
//
// 每片的 Playwright 输出、html 报告和服务端日志（run.ts 的 server.log）落在
// test-results/shard-<i>/、playwright-report/shard-<i>/，重跑在 …/rerun/：
// Playwright 开跑会清空 outputDir，各片共用一个目录的话上一片的 trace、
// 截图就没了。html 报告不能放进 outputDir 里面（Playwright 报目录冲突）。
// 子进程输出逐行带 `[shard i/4] ` 前缀（半行攒到换行再写），日志里看得出
// 哪一片打的；解析失败 spec 用的原样输出不带前缀。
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

/** 传给子进程的环境：去掉 NO_COLOR 和 FORCE_COLOR（见文件头）。 */
export function childEnv(env) {
  const next = { ...env };
  delete next.NO_COLOR;
  delete next.FORCE_COLOR;
  return next;
}

/** 传给 `npm run build` 子进程的环境：APP_ORIGIN 显式给空串（见文件头）。 */
export function buildEnv(env) {
  return { ...childEnv(env), APP_ORIGIN: "" };
}

function e2eEnv(env, outputDir, reportDir) {
  return { ...childEnv(env), E2E_SKIP_BUILD: "1", E2E_OUTPUT_DIR: outputDir, E2E_REPORT_DIR: reportDir };
}

/** 传给第 shard 片子进程的环境：跳过构建，输出目录按片分开（见文件头）。 */
export function shardEnv(env, shard) {
  return e2eEnv(env, `test-results/shard-${shard}`, `playwright-report/shard-${shard}`);
}

/** 传给重跑子进程的环境：目录换成单独的 rerun，不冲掉分片的 trace。 */
export function rerunEnv(env) {
  return e2eEnv(env, "test-results/rerun", "playwright-report/rerun");
}

/**
 * 给一条流的输出逐行加前缀：push 收 chunk，攒到换行才把整行交给 write，
 * chunk 末尾的半行留给下一个 chunk；流结束时 flush 把余下的半行冲掉
 * （补上换行）。stdout、stderr 各用一个，写出去的每次都是整行。
 */
export function createLinePrefixer(prefix, write) {
  let pending = "";
  return {
    push(text) {
      pending += text;
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        write(`${prefix}${pending.slice(0, newline)}\n`);
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
    },
    flush() {
      if (pending === "") return;
      write(`${prefix}${pending}\n`);
      pending = "";
    },
  };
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

/**
 * 跑一条子命令：输出逐行带 `[<label>] ` 前缀转给终端，同时收集不带前缀的
 * 原样输出给解析用（FAILURE_HEADER 匹配的是行首缩进，带前缀就认不出）。
 */
function runCommand(command, args, { env, label }) {
  console.log(`gate-e2e: ${command} ${args.join(" ")}`);
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env });
    let output = "";
    const prefix = `[${label}] `;
    const forward = (stream, to) => {
      // setEncoding 后 chunk 是字符串：UTF-8 多字节字符被 chunk 边界切开也不会解码成乱码。
      stream.setEncoding("utf8");
      const prefixer = createLinePrefixer(prefix, (line) => to.write(line));
      stream.on("data", (chunk) => {
        output += chunk;
        prefixer.push(chunk);
      });
      return prefixer;
    };
    const out = forward(child.stdout, process.stdout);
    const err = forward(child.stderr, process.stderr);
    const finish = (exitCode) => {
      out.flush();
      err.flush();
      resolvePromise({ exitCode, output });
    };
    child.on("error", (error) => {
      output += `\n${error.message}\n`;
      finish(1);
    });
    child.on("close", (code, signal) => finish(code ?? (signal ? 1 : 0)));
  });
}

/** 跑 `npm run e2e [-- 参数…]`。 */
function runE2e(extraArgs, options) {
  const args = ["run", "e2e", ...(extraArgs.length > 0 ? ["--", ...extraArgs] : [])];
  return runCommand("npm", args, options);
}

/** 把第一次失败的 spec 单独重跑一次，换成重跑后的收尾（退出码与文字）。 */
async function rerunFailed(rerunFiles, firstOutput) {
  console.log(`\ngate-e2e: ${rerunFiles.length} 个 spec 失败，单独重跑一次：${rerunFiles.join(" ")}`);
  const rerun = await runE2e(rerunFiles, { env: rerunEnv(process.env), label: "rerun" });
  return finishAfterRerun(rerunFiles, firstOutput, rerun.exitCode, rerun.output);
}

function secondsSince(started) {
  return `${Math.round((Date.now() - started) / 1000)}s`;
}

async function main() {
  const gateStarted = Date.now();
  const buildStarted = Date.now();
  const build = await runCommand("npm", ["run", "build"], {
    env: buildEnv(process.env),
    label: "build",
  });
  console.log(`gate-e2e: 构建 退出码 ${build.exitCode}，用时 ${secondsSince(buildStarted)}`);
  if (build.exitCode !== 0) {
    console.log("gate-e2e: 构建失败，不跑分片");
    process.exitCode = build.exitCode;
    return;
  }

  // 分片依次跑完（一个分片红了也接着跑，一次拿到全部失败），输出拼起来当「第一次」。
  let firstExit = 0;
  let firstOutput = "";
  for (let shard = 1; shard <= E2E_SHARDS; shard++) {
    const started = Date.now();
    const run = await runE2e([`--shard=${shard}/${E2E_SHARDS}`], {
      env: shardEnv(process.env, shard),
      label: `shard ${shard}/${E2E_SHARDS}`,
    });
    console.log(
      `gate-e2e: 分片 ${shard}/${E2E_SHARDS} 退出码 ${run.exitCode}，用时 ${secondsSince(started)}`,
    );
    if (run.exitCode !== 0 && firstExit === 0) firstExit = run.exitCode;
    firstOutput += `${run.output}\n`;
  }
  const plan = planAfterFirstRun(firstExit, firstOutput);
  const outcome = plan.rerun ? await rerunFailed(plan.rerun, firstOutput) : plan;
  // 总用时打在收尾文字之前：重跑仍失败时，末尾仍是 spec 列表和首条错误。
  console.log(`gate-e2e: 总用时 ${secondsSince(gateStarted)}`);
  if (outcome.text) console.log(`\n${outcome.text}`);
  // 不调 process.exit()：stdout 是管道时写入是异步的，立即退出会截掉末尾的输出。
  process.exitCode = outcome.exitCode;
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
