// 抢单列表压测（#2477）：起生产构建，200 个中文 Worker 同时 GET
// /worker/jobs.data，打印 p50 / p95 / 最大值 / 错误数。给 #2475（翻译不再
// 占数据库连接、不再有逐条加锁事务）和 #2476（一页标题译文一次批量读）
// 合并后的数字，与父票 #2462 记录的改前数字对比：
//   中文 p50 818ms、有新标题待翻译时 p50 1.3s、锁等待峰值 9。
//
// 两个场景：
//   ① 200 个中文 Worker 同时刷新，标题译文都已缓存（先预热一轮写缓存，
//      并断言 .data 里出现了译文）；
//   ② 新发一张标题未翻译的单，200 人同时刷新：Google 桩登记延迟 200ms
//      的成功响应。#2462 决定 A：进程内不对翻译去重，桩会收到约 200 次
//      请求，属预期，这里如实打印桩收到的翻译请求数。
//
// 压测期间每 50ms 用脚本自己的连接池采样 pg_stat_activity（只看本库）：
// wait_event_type='Lock' 的行数峰值（锁等待）和 state='active' 的行数峰值
// （池占用，服务端进程的连接池 + 采样自己那一条）。
//
// 数据库照 e2e/run.ts：用 DATABASE_URL（或 E2E_DATABASE_URL）的管理连接
// CREATE DATABASE 一个临时库，结束 DROP（WITH (FORCE)）；角色没有
// CREATEDB（42501）时退回复用当前库并清空全部业务表（护栏
// scripts/e2e-guard.ts，只在沙箱的每票测试库里放行）。不用 seed()：它在
// 生产环境抛错且不建 Job。
//
// 服务端子进程的环境变量照抄 scripts/smoke-prod.ts 的 spawnServer：
// 「不想设」的变量显式给空串——值为 undefined 时服务会去读宿主机的
// .env。SESSION_SECRET 用随机值（不能等于开发回退值），同一个值也写进
// 本进程 process.env 再调 commitLogin 签 cookie，两边签名才对得上；本
// 进程的会话单例池结束时 closeServerRepository() 关掉。
//
// 用法：npm run bench:worker-jobs [-- --workers 200 --jobs 20 --pool-max 10]
// 数字只打印，不提交结果文件；压测脚本本身不跑进 CI。
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Agent, createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import os from "node:os";
import { Client, Pool } from "pg";

import { commitLogin } from "../app/auth/session.server";
import { PRESET_CATEGORIES, snapshotOf } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { runMigrations } from "../app/db/migrate";
import { PostgresRepository } from "../app/db/postgres-repository";
import { closeServerRepository } from "../app/db/repository.server";
import { PRODUCTION_BANK_ACCOUNT_KEYS } from "../app/test/bank-account-keys";
import { createSignalHandler, once } from "./e2e-cleanup";
import {
  reuseDbAllowed,
  reuseDbDeniedReason,
  sandboxReuseValue,
} from "./e2e-guard";
import {
  addressFinderEnv,
  googleTranslateEnv,
  startExternalApiStub,
  type ExternalApiStub,
} from "./external-api-stub";
import { s3Env, startS3Stub, type S3Stub } from "./s3-stub";
import { isPgErrorCode, truncateAllTables } from "./reuse-db";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** 抢单列表的 .data 端点（turbo-stream，会同时跑三个 loader）。 */
const JOBS_DATA_PATH = "/worker/jobs.data";
/** Google 翻译在桩上的路径（写死在 app/translate/google-translator.ts）。 */
const TRANSLATE_PATH = "/language/translate/v2";
/** 场景② 的翻译桩延迟（毫秒）：模拟 Google 的真实往返。 */
const TRANSLATE_DELAY_MS = 200;
/** 单个请求的超时：翻译单次超时上限 5s，串行一页的余量足够。 */
const REQUEST_TIMEOUT_MS = 30_000;
/** 采样间隔（毫秒）：压测期间的 pg_stat_activity 采样。 */
const SAMPLE_INTERVAL_MS = 50;

/** 桩返回的译文：加前缀让 .data 里的译文和原文区分得开。 */
export function translatedOf(text: string): string {
  return `译 ${text}`;
}

/**
 * 分页后 .data 只含第 1 页（#3089，STR-017）：路由每页 30 张。压测的
 * 期望文本按第 1 页取（开始时间升序的前 30 张），不再期望全部标题。
 */
export const BENCH_PAGE_SIZE = 30;

/** 种子单的标题（index 从 0 起）：按开始时间升序的第 index+1 张。 */
export function jobTitleOf(index: number): string {
  return `Bench job ${String(index + 1).padStart(3, "0")}`;
}

/** 第 1 页期望出现的标题：开始时间升序的前 BENCH_PAGE_SIZE 张（不足则全量）。 */
export function firstPageTitles(jobCount: number): string[] {
  return Array.from({ length: Math.min(BENCH_PAGE_SIZE, jobCount) }, (_, i) =>
    jobTitleOf(i),
  );
}

/**
 * 最近秩（nearest-rank）百分位：p∈(0,100]，样本按升序取第
 * ceil(p/100·n) 个。不修改传入数组；空数组返回 undefined。
 */
export function percentile(
  samples: number[],
  p: number,
): number | undefined {
  if (samples.length === 0) {
    return undefined;
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.min(Math.max(Math.ceil((p / 100) * sorted.length), 1), sorted.length);
  return sorted[rank - 1];
}

/** 一轮压测的汇总：请求数、p50 / p95 / 最大值、错误数、响应体字节数。 */
export interface RoundSummary {
  count: number;
  p50: number | undefined;
  p95: number | undefined;
  max: number | undefined;
  errors: number;
  /** 成功响应的字节数 p95 / max（#3089：验收要求单次响应 ≤ 300KB）。 */
  bytesP95: number | undefined;
  bytesMax: number | undefined;
}

/** 把单轮的延迟样本与错误数（及成功响应的字节数）汇总成 RoundSummary。 */
export function summarize(
  samples: number[],
  errors: number,
  bytes: number[] = [],
): RoundSummary {
  return {
    count: samples.length + errors,
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
    max: percentile(samples, 100),
    errors,
    bytesP95: percentile(bytes, 95),
    bytesMax: percentile(bytes, 100),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 拿一个当前空闲的 TCP 端口（listen(0) 后关掉再复用；竞态窗口极小）。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address() as AddressInfo;
      probe.close(() => resolve(address.port));
    });
  });
}

/** 跑一个子命令并收集输出，退出码 0 算成功。 */
function run(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk;
    });
    child.on("error", (error) =>
      resolve({ ok: false, output: `${output}${String(error)}` }),
    );
    child.on("exit", (code) => resolve({ ok: code === 0, output }));
  });
}

/** 生产服务子进程：stdout/stderr 留着给失败时打印，stop 先 SIGTERM 再 SIGKILL。 */
class ProdServer {
  private readonly output: string[] = [];
  private exited = false;

  private constructor(private readonly child: ChildProcess) {
    child.stdout?.on("data", (chunk: Buffer) => {
      this.output.push(chunk.toString("utf8"));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.output.push(chunk.toString("utf8"));
    });
    child.once("exit", () => {
      this.exited = true;
    });
  }

  /** GET / 有任何响应（含 500）就算服务起来了；连接失败继续轮询。 */
  static async ping(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, path: "/", method: "GET", timeout: 2000 },
        (res) => {
          res.resume();
          res.on("close", () => resolve(true));
        },
      );
      // destroy 必须带 Error，否则不触发 error 事件，这次轮询会永远挂住。
      req.on("timeout", () => req.destroy(new Error("GET / 2 秒没响应")));
      req.on("error", () => resolve(false));
      req.end();
    });
  }

  static async start(
    port: number,
    env: NodeJS.ProcessEnv,
  ): Promise<ProdServer> {
    const child = spawn(
      process.execPath,
      [
        join(ROOT, "node_modules", "@react-router", "serve", "bin.cjs"),
        "./build/server/index.js",
      ],
      { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const server = new ProdServer(child);
    for (let i = 0; i < 120; i++) {
      if (server.exited) {
        throw new Error(`生产服务启动后立即退出，日志：\n${server.log()}`);
      }
      if (await ProdServer.ping(port)) {
        return server;
      }
      await sleep(250);
    }
    throw new Error(`生产服务 30 秒内未就绪，日志：\n${server.log()}`);
  }

  log(): string {
    return this.output.join("").trim() || "(没有输出)";
  }

  async stop(): Promise<void> {
    if (this.exited) {
      return;
    }
    const exited = new Promise<void>((resolve) => {
      this.child.once("exit", () => resolve());
    });
    this.child.kill("SIGTERM");
    const graceful = await Promise.race([
      exited.then(() => true),
      sleep(5000).then(() => false),
    ]);
    if (!graceful) {
      this.child.kill("SIGKILL");
      await exited;
    }
  }
}

/** 数据库连接串里的库名（pg_stat_activity 的 datname）。 */
function databaseNameFromUrl(url: string): string {
  return new URL(url).pathname.replace(/^\//, "");
}

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/** pg_stat_activity 采样：本库的锁等待与 active 峰值。 */
interface Sampler {
  readonly peaks: { lockWaits: number; active: number };
  stop(): Promise<void>;
}

function startSampler(pool: Pool, datname: string): Sampler {
  const peaks = { lockWaits: 0, active: 0 };
  const inFlight = new Set<Promise<void>>();
  const timer = setInterval(() => {
    const pending = pool
      .query<{ lock_waits: string; active: string }>(
        `SELECT
           count(*) FILTER (WHERE wait_event_type = 'Lock') AS lock_waits,
           count(*) FILTER (WHERE state = 'active') AS active
         FROM pg_stat_activity
         WHERE datname = $1`,
        [datname],
      )
      .then(({ rows }) => {
        const lockWaits = Number(rows[0]?.lock_waits ?? 0);
        const active = Number(rows[0]?.active ?? 0);
        peaks.lockWaits = Math.max(peaks.lockWaits, lockWaits);
        peaks.active = Math.max(peaks.active, active);
      })
      // 采样失败不拖垮压测：下一轮再试。
      .catch(() => {});
    inFlight.add(pending);
    void pending.finally(() => inFlight.delete(pending));
  }, SAMPLE_INTERVAL_MS);
  return {
    peaks,
    stop: async () => {
      clearInterval(timer);
      await Promise.allSettled([...inFlight]);
    },
  };
}

/** 单个请求的结果：延迟、失败原因（ok 为 false 时 problem 说明原因）、响应体字节数。 */
interface RequestResult {
  latencyMs: number;
  ok: boolean;
  problem: string;
  bytes: number;
}

/**
 * GET /worker/jobs.data 一次：带会话 cookie，算首字节到响应结束的耗时，
 * 状态非 200 或响应体里没有期望文本（标题或译文）算错误。
 * #3089 起顺带记录成功响应的字节数（验收要求单次响应 ≤ 300KB）。
 */
function getJobsData(
  agent: Agent,
  port: number,
  cookie: string,
  expectedTexts: readonly string[],
): Promise<RequestResult> {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: JOBS_DATA_PATH,
        method: "GET",
        agent,
        headers: { Cookie: cookie },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const latencyMs = performance.now() - startedAt;
          const status = res.statusCode ?? 0;
          const bodyBuffer = Buffer.concat(chunks);
          const body = bodyBuffer.toString("utf8");
          const ok =
            status === 200 && expectedTexts.every((text) => body.includes(text));
          let problem: string;
          if (ok) {
            problem = "";
          } else if (status === 200) {
            problem = "响应体里没有期望文本";
          } else {
            problem = `HTTP ${status}`;
          }
          resolve({ latencyMs, ok, problem, bytes: ok ? bodyBuffer.length : 0 });
        });
      },
    );
    req.on("timeout", () =>
      req.destroy(new Error(`${REQUEST_TIMEOUT_MS} 毫秒超时`)),
    );
    req.on("error", (error) => {
      resolve({
        latencyMs: performance.now() - startedAt,
        ok: false,
        problem: error.message,
        bytes: 0,
      });
    });
    req.end();
  });
}

/** 打印一轮的汇总（延迟、响应体字节数）与采样峰值。 */
function printSummary(label: string, summary: RoundSummary, sampler: Sampler): void {
  const ms = (value: number | undefined) =>
    value === undefined ? "-" : `${value.toFixed(0)} ms`;
  const kb = (value: number | undefined) =>
    value === undefined ? "-" : `${(value / 1024).toFixed(0)} KB`;
  console.log(`\n${label}`);
  console.log(
    `  请求数 ${summary.count}（错误 ${summary.errors}）  ` +
      `p50 ${ms(summary.p50)}  p95 ${ms(summary.p95)}  max ${ms(summary.max)}`,
  );
  console.log(
    `  响应体字节数  p95 ${kb(summary.bytesP95)}  max ${kb(summary.bytesMax)}`,
  );
  console.log(
    `  锁等待峰值 ${sampler.peaks.lockWaits}  池占用峰值（本库 active）${sampler.peaks.active}`,
  );
  if (summary.errors > 0) {
    console.log(`  （有错误：结果数字不代表正常路径）`);
  }
}

/** 命令行参数 --name value，缺省用 fallback。 */
function numberArg(names: readonly string[], fallback: number): number {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length - 1; i++) {
    if (names.includes(argv[i])) {
      const value = Number(argv[i + 1]);
      if (Number.isSafeInteger(value) && value > 0) {
        return value;
      }
      throw new Error(`参数 ${argv[i]} 的值必须是正整数，收到 ${argv[i + 1]}`);
    }
  }
  return fallback;
}

/**
 * 环境变量 PG_POOL_MAX → 连接池上限：未设置（或空串）用默认 10；
 * 有值就必须是正整数，否则在建库之前就抛错，不把 NaN / 0 传给服务端。
 */
export function poolMaxFromEnv(raw: string | undefined): number {
  if (raw === undefined || raw === "") {
    return 10;
  }
  const value = Number(raw);
  if (Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  throw new Error(`环境变量 PG_POOL_MAX 不合法：必须是正整数，收到 ${raw}`);
}

async function main(): Promise<number> {
  const workerCount = numberArg(["--workers", "-w"], 200);
  const jobCount = numberArg(["--jobs", "-j"], 20);
  const poolMax = numberArg(
    ["--pool-max"],
    poolMaxFromEnv(process.env.PG_POOL_MAX),
  );

  console.log(
    [
      `抢单列表压测（#2477）：${workerCount} 个中文 Worker 同时 GET ${JOBS_DATA_PATH}`,
      `机器：${os.platform()} ${os.arch()}（${os.cpus().length} 核）、Node ${process.version}`,
      `种子：${workerCount} 个 Worker、${jobCount} 张 open Job；服务单进程、PG_POOL_MAX=${poolMax}`,
    ].join("\n"),
  );

  const adminUrl = process.env.E2E_DATABASE_URL || process.env.DATABASE_URL;
  if (!adminUrl) {
    console.error("缺少数据库连接串：设置 E2E_DATABASE_URL 或 DATABASE_URL");
    return 1;
  }

  // 建临时库（角色没有 CREATEDB 时退回复用当前库并清空，护栏见 e2e-guard.ts）。
  const dbName = `labors_bench_${randomBytes(4).toString("hex")}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  let databaseUrl: string;
  let createdDb: string | undefined;
  try {
    await admin.query(`CREATE DATABASE ${dbName}`);
    databaseUrl = withDatabase(adminUrl, dbName);
    createdDb = dbName;
    console.log(`已建临时库：${dbName}`);
  } catch (error) {
    const currentDb = databaseNameFromUrl(adminUrl);
    const reuseValue =
      process.env.E2E_REUSE_DB || sandboxReuseValue(currentDb, process.env);
    if (!isPgErrorCode(error, "42501") || !reuseValue) {
      throw error;
    }
    if (!reuseDbAllowed(currentDb, reuseValue)) {
      console.error(reuseDbDeniedReason(currentDb));
      return 1;
    }
    databaseUrl = adminUrl;
    console.log(`没有 CREATEDB 权限：复用当前库 ${currentDb}，先清空全部表`);
  } finally {
    await admin.end();
  }

  // 资源登记：cleanup 只跑一次（finally 与信号处理器共用）。
  let pool: Pool | undefined;
  let s3Stub: S3Stub | undefined;
  let apiStub: ExternalApiStub | undefined;
  let server: ProdServer | undefined;
  const cleanup = once(async () => {
    await server?.stop();
    // 复用库时把压测种的数据清掉：这是共享的测试库，留下的 200 个
    // Worker / Job 会混进后面的测试。临时库直接 DROP，不用清。
    if (createdDb === undefined && pool !== undefined) {
      await truncateAllTables(pool).catch((error: unknown) => {
        console.error(`清理压测数据失败：${String(error)}`);
      });
    }
    await pool?.end().catch(() => {});
    // 本进程 commitLogin 起的单例池（签 cookie 用），先于 DROP 关掉。
    await closeServerRepository().catch(() => {});
    if (createdDb) {
      const drop = new Client({ connectionString: adminUrl });
      try {
        await drop.connect();
        // WITH (FORCE)：万一还有残留连接也能删。
        await drop.query(`DROP DATABASE ${createdDb} WITH (FORCE)`);
        console.log(`已删除临时库：${createdDb}`);
      } catch (error) {
        console.error(`清理临时库失败：${String(error)}`);
      } finally {
        await drop.end().catch(() => {});
      }
    }
    // 桩最后关：服务进程和本进程都是它的客户端。
    await s3Stub?.close().catch((error: unknown) => {
      console.error(`关闭 S3 桩失败：${String(error)}`);
    });
    await apiStub?.close().catch((error: unknown) => {
      console.error(`关闭外部服务桩失败：${String(error)}`);
    });
  });
  const onSignal = createSignalHandler(cleanup, (code) => process.exit(code));
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    // 桩最先起：种子、构建、服务进程都要指向它们。
    s3Stub = await startS3Stub();
    apiStub = await startExternalApiStub();
    // 场景①的翻译桩：立即成功的响应（预热把译文写进缓存；失败不写缓存，
    // 所以预热前必须能翻译成功）。场景②开始前换成延迟 200ms 的（route
    // 按 pathname 覆盖登记）。
    registerTranslateRoute(apiStub, 0);

    pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool);
    if (createdDb === undefined) {
      await truncateAllTables(pool);
    }
    const repo = new PostgresRepository(pool);
    const datname = databaseNameFromUrl(databaseUrl);

    // 会话签发与服务端用同一把密钥、同一个库：先写进 process.env 再调
    // commitLogin（它走 getServerRepository 的单例池，结束统一关）。
    const sessionSecret = randomBytes(24).toString("hex");
    process.env.DATABASE_URL = databaseUrl;
    process.env.SESSION_SECRET = sessionSecret;

    // ---- 种数据 ------------------------------------------------------
    const gardening = PRESET_CATEGORIES.find(
      (category) => category.id === "gardening",
    );
    if (gardening === undefined) {
      throw new Error("预置类目里没有 gardening，种数失败");
    }
    const phoneOf = (index: number) =>
      `+6421${String(2_000_000 + index).padStart(7, "0")}`;
    const requester = await repo.createUser({
      phone: phoneOf(0),
      role: "requester",
    });
    const cookies: string[] = [];
    const now = Date.now();
    for (let index = 1; index <= workerCount; index++) {
      const worker = await repo.createUser({
        phone: phoneOf(index),
        role: "worker",
        lang: "zh-CN",
      });
      // 资料照 smoke-prod 的口径：常驻 Ōtāhuhu（Job 的 suburb）、半径 50km、
      // 全部 Category 与 Equipment，200 人都看得到全部种子 Job。
      await repo.saveWorkerProfile({
        userId: worker.id,
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
        categoryIds: PRESET_CATEGORIES.map((category) => category.id),
        equipment: [...EQUIPMENT_IDS],
      });
      cookies.push(
        (await commitLogin(new Request("http://localhost/"), worker.id)).split(
          ";",
        )[0],
      );
    }
    const newJob = async (title: string, start: Date) =>
      repo.saveJob({
        requesterId: requester.id,
        title,
        description: { text: "Garden tidy up, weeds and lawn edges.", lang: "en" },
        price: 12_000,
        timeWindow: {
          start,
          end: new Date(start.getTime() + 24 * 60 * 60 * 1000),
        },
        status: "open",
        publishedAt: new Date(now),
        addressSuburb: "Ōtāhuhu",
        addressCity: "Auckland",
        category: snapshotOf(gardening),
      });
    // 错开每张单的开始时间（#3089）：分页按开始时间升序切页，全部同刻开始时
    // 「第 1 页是哪些单」不确定，期望文本没法写。index 0 最早——jobTitleOf(0)
    // 是第 1 页第 1 张，firstPageTitles 的期望才成立。
    for (let index = 0; index < jobCount; index++) {
      await newJob(
        jobTitleOf(index),
        new Date(now + 60 * 60 * 1000 + index * 60_000),
      );
    }
    console.log(
      `种子完成：1 个 Requester、${workerCount} 个 Worker、${jobCount} 张 open Job`,
    );

    // ---- 构建并起生产服务 ---------------------------------------------
    const port = await freePort();
    const appOrigin = `http://127.0.0.1:${port}`;
    console.log(`npm run build（APP_ORIGIN=${appOrigin}）……`);
    const build = await run("npm", ["run", "build"], {
      ...process.env,
      APP_ORIGIN: appOrigin,
    });
    if (!build.ok) {
      console.error(build.output);
      throw new Error("npm run build 失败");
    }
    console.log("生产构建完成，正在起服务……");
    server = await ProdServer.start(port, {
      ...process.env,
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: String(port),
      APP_ORIGIN: appOrigin,
      SESSION_SECRET: sessionSecret,
      DATABASE_URL: databaseUrl,
      // AWS_SMS_* 假凭据：生产组装要求配齐必填项，不会真发短信。
      AWS_SMS_REGION: "ap-southeast-2",
      AWS_SMS_ACCESS_KEY_ID: "bench-fake",
      AWS_SMS_SECRET_ACCESS_KEY: "bench-fake-secret",
      AWS_SMS_ORIGINATION_IDENTITY: "bench-fake-pool",
      // 地址补全与翻译都开启，上游指向本进程的桩（假凭据打到桩，
      // 不连外网，也不读宿主机 .env）。
      ...addressFinderEnv(apiStub),
      ...googleTranslateEnv(apiStub),
      // Stripe 必填项给测试假值（#1452 起缺了拒绝启动）；本压测只发 GET，
      // 走不到收款路径。
      STRIPE_SECRET_KEY: "sk_test_bench_fake",
      STRIPE_PUBLISHABLE_KEY: "pk_test_bench_fake",
      STRIPE_ALLOW_TEST_KEYS: "true",
      STRIPE_WEBHOOK_SECRET: "whsec_bench_fake",
      // PAYMENT_GATEWAY 是只给 Vitest 的替身开关，生产设非空值拒绝启动，
      // 显式置空不受 shell 影响。
      PAYMENT_GATEWAY: "",
      // 银行账号加密密钥生产必填（#1380）。
      BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
      // 照片走真实 S3PhotoStore，指向本进程的桩。
      ...s3Env(s3Stub),
      PG_POOL_MAX: String(poolMax),
    });
    console.log(`生产服务就绪：${appOrigin}`);

    // keep-alive、socket 上限等于并发数：预热后 200 条连接全部复用，
    // 计时不含建连。map 同步建好全部请求再 Promise.all，才是真同时发。
    const agent = new Agent({
      keepAlive: true,
      maxSockets: workerCount,
      maxFreeSockets: workerCount,
    });

    const fireRound = async (
      expectedTexts: readonly string[],
    ): Promise<{
      samples: number[];
      errors: number;
      bytes: number[];
      problems: string[];
    }> => {
      const pending = cookies.map((cookie) =>
        getJobsData(agent, port, cookie, expectedTexts),
      );
      const results = await Promise.all(pending);
      const samples: number[] = [];
      const bytes: number[] = [];
      const problems: string[] = [];
      for (const result of results) {
        if (result.ok) {
          samples.push(result.latencyMs);
          bytes.push(result.bytes);
        } else {
          problems.push(result.problem);
        }
      }
      return {
        samples,
        errors: results.length - samples.length,
        bytes,
        problems,
      };
    };

    // ---- 场景①：译文已缓存 -------------------------------------------
    // 分页后 .data 只含第 1 页（#3089，STR-017）：期望文本只取第 1 页
    // （开始时间升序的前 30 张）的标题译文，其余 3970 张不下发、不翻译。
    const warmupTitles = firstPageTitles(jobCount).map(translatedOf);
    console.log(
      `\n预热一轮（把第 1 页 ${warmupTitles.length} 个标题的译文写进缓存）……`,
    );
    const warmup = await fireRound(warmupTitles);
    if (warmup.errors > 0) {
      console.warn(
        `预热有 ${warmup.errors} 个失败（如：${warmup.problems[0] ?? "?"}），场景①的缓存前提可能不成立`,
      );
    }
    const sampler1 = startSampler(pool, datname);
    const round1 = await fireRound(warmupTitles);
    await sampler1.stop();
    printSummary(
      `场景① ${workerCount} 人同时刷新（标题译文已缓存）`,
      summarize(round1.samples, round1.errors, round1.bytes),
      sampler1,
    );

    // ---- 场景②：新单标题未翻译 ---------------------------------------
    registerTranslateRoute(apiStub, TRANSLATE_DELAY_MS);
    const coldTitle = `Bench cold job ${String(randomBytes(2).readUInt16BE(0) % 10_000).padStart(4, "0")}`;
    // 冷单的开始时间设为最早（#3089）：分页后只有第 1 页下发，不放进第 1 页
    // 的话这次刷新根本看不到这张单，场景②就不成立了。
    await newJob(coldTitle, new Date(now));
    const beforeTranslate =
      apiStub.requests.filter((path) => path === TRANSLATE_PATH).length;
    const sampler2 = startSampler(pool, datname);
    // 只认译文：翻译失败的响应回落显示原文标题（仍含 coldTitle），
    // 不能算成功，否则场景②的数字会把失败路径当正常路径。
    const round2 = await fireRound([translatedOf(coldTitle)]);
    await sampler2.stop();
    const translateRequests =
      apiStub.requests.filter((path) => path === TRANSLATE_PATH).length -
      beforeTranslate;
    printSummary(
      `场景② 新单「${coldTitle}」未翻译、桩延迟 ${TRANSLATE_DELAY_MS}ms，${workerCount} 人同时刷新`,
      summarize(round2.samples, round2.errors, round2.bytes),
      sampler2,
    );
    console.log(`  桩收到的翻译请求数 ${translateRequests}（#2462 决定 A：不去重，约 ${workerCount} 次属预期）`);

    // 失败样本的前几个原因，帮助定位。
    for (const [label, round] of [["预热", warmup], ["场景①", round1], ["场景②", round2]] as const) {
      if (round.errors > 0) {
        console.log(`${label}错误示例：${[...new Set(round.problems)].slice(0, 3).join("；")}`);
      }
    }

    void agent.destroy();
    return 0;
  } catch (error) {
    console.error(String(error));
    return 1;
  } finally {
    await cleanup();
  }
}

/** 给翻译路径登记一个延迟 delayMs 的成功响应：q 原样进译文加前缀。 */
function registerTranslateRoute(stub: ExternalApiStub, delayMs: number): void {
  stub.route(TRANSLATE_PATH, async (request) => {
    if (delayMs > 0) {
      await sleep(delayMs);
    }
    let q = "";
    try {
      const parsed = JSON.parse(request.body.toString("utf8")) as { q?: unknown };
      if (typeof parsed.q === "string") {
        q = parsed.q;
      }
    } catch {
      q = "";
    }
    return {
      status: 200,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({
        data: { translations: [{ translatedText: translatedOf(q) }] },
      }),
    };
  });
}

// 直接运行才执行压测（npm run bench:worker-jobs）：测试 import 本文件
// 只拿纯函数（percentile 等），不能顺带起服务、建库。
if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main()
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error(error);
      process.exit(1);
    });
}
