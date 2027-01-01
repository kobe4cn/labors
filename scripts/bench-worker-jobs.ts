// 抢单列表压测（#2477）：起生产构建，200 个中文 Worker 同时 GET
// /worker/jobs.data，打印 p50 / p95 / 最大值 / 错误数。给 #2475（翻译不再
// 占数据库连接、不再有逐条加锁事务）和 #2476（一页标题译文一次批量读）
// 合并后的数字，与父票 #2462 记录的改前数字对比：
//   中文 p50 818ms、有新标题待翻译时 p50 1.3s、锁等待峰值 9。
//
// --scenario realistic 的真实分布场景（#3353）：复测 #3299、#3365 走通票
// 的验收工具。4000 张开放单（约 1 万张 Job）分属 300 个 Requester、
// 10 个 suburb（其中 3 个在 50km 外）、若干工种，约 10% 的开放单处在
// Priority Window；2 万条 Assignment（每个压测工人约 3 次放弃）、
// 8000 条 Block/Favorite 标记、200 名工人（中英文各半）。造数照 #3299
// 排查时跑通的 SQL：先正常发布一张模板 Job，再按 information_schema
// 的列清单 INSERT … SELECT 复制，比逐条走 publishJob 快几个数量级。
// --servers N 起 N 个服务端进程模拟多实例（realistic 默认 2），请求按
// 序号轮流发；PG_POOL_MAX 保持默认值。依次跑：串行 20 次、50 并发、
// 200 并发，各打第 1 页、page=10、available=1 三种视图的 p50 / p95 /
// 错误数 / 状态码计数——错误请求单独计数，p95 只统计 200 响应
// （#3299 排查时曾把 500 误当作「很快」）。
//
// --dump DIR / --compare DIR：把 3 名工人 × 4 种视图（第 1 页、page=10、
// sort=distance&page=3、available=1）的 .data 响应写进 DIR，或与之前
// dump 的结果逐字节比对，做修复前后的一致性校验。比对前把响应里的
// 随机 uuid、ISO 时间戳、毫秒级 epoch 归一成占位符（id 随机、开放阶段
// 的 opensAt 是 now() 相对值，两次运行必然不同，但不该影响一致性
// 判定）；realistic 的造数全部用固定时刻与固定编号，其余内容两次运行
// 逐字节一致。--compare 有差异时退出码 1。结果文件不提交，本脚本不进 CI。
//
// default 场景（#2477 原样，行为与输出不变）的两个场景：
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
// scripts/e2e-guard.ts，只在沙箱的每票测试库里放行）。连库之前先过主机护栏
// （scripts/bench-db-guard.ts，#3900）：连接串的主机不是本机或沙箱里的数据
// 库服务时，打印原因、退出码 1，不建连接。不用 seed()：它在
// 生产环境抛错且不建 Job。
//
// 服务端子进程的环境变量照抄 scripts/smoke-prod.ts 的 spawnServer：
// 「不想设」的变量显式给空串——值为 undefined 时服务会去读宿主机的
// .env。SESSION_SECRET 用随机值（不能等于开发回退值），同一个值也写进
// 本进程 process.env 再调 commitLogin 签 cookie，两边签名才对得上；本
// 进程的会话单例池结束时 closeServerRepository() 关掉。
//
// 用法：npm run bench:worker-jobs [-- --scenario realistic --servers 2
//   --workers 200 --jobs 20 --pool-max 10 --dump DIR --compare DIR]
// 数字只打印，不提交结果文件；压测脚本本身不跑进 CI。
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Agent, createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import os from "node:os";
import { Client, Pool } from "pg";

import { commitLogin } from "../app/auth/session.server";
import {
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
} from "../app/core/fakes";
import { withInstantPayment } from "../app/core/fakes/instant-payment";
import { PRESET_CATEGORIES, snapshotOf } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { createMarketplace, type Marketplace } from "../app/core/marketplace";
import { runMigrations } from "../app/db/migrate";
import { PostgresRepository } from "../app/db/postgres-repository";
import { closeServerRepository } from "../app/db/repository.server";
import { PRODUCTION_BANK_ACCOUNT_KEYS } from "../app/test/bank-account-keys";
import { benchDbHostDenied } from "./bench-db-guard";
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
export const REQUEST_TIMEOUT_MS = 30_000;
/** 采样间隔（毫秒）：压测期间的 pg_stat_activity 采样。 */
const SAMPLE_INTERVAL_MS = 50;

/**
 * 真实分布场景（#3353）的固定基准时刻：造数里所有业务时刻都从它推
 * （不用 Date.now()）——.data 里的 timeWindowText 是按窗口时刻格式化的
 * 绝对串，基准时刻固定才能让 --dump / --compare 两次运行逐字节一致。
 * 取一个离压测当天足够远的过去时刻即可；列表与可见性判定不按窗口
 * 时刻过滤，过去的窗口不影响任何读路径。
 */
const REALISTIC_BASE = new Date("2026-06-01T00:00:00.000Z");
/** 复制的 Job 行数：g % 5 分布出 4000 open / 2000 expired / 2000
 * cancelled / 2000 completed，加模板行约 1 万张。 */
const REALISTIC_COPY_COUNT = 10_000;
/** 真实分布场景的 Requester 数（#3353 票面）。 */
const REALISTIC_REQUESTER_COUNT = 300;
/** 真实分布场景的 suburb 数（suburb / city 成对）；后 3 个在 50km 外。 */
const REALISTIC_SUBURBS: readonly (readonly [suburb: string, city: string])[] = [
  ["Mount Wellington", "Auckland"],
  ["Albany", "Auckland"],
  ["Henderson", "Auckland"],
  ["Manurewa", "Auckland"],
  ["Ponsonby", "Auckland"],
  ["Takapuna", "Auckland"],
  // Papakura 在中心点表里的 city 是 "Papakura"（lookupSuburb 按
  // suburb + city 成对查），照表里的写法填。
  ["Papakura", "Papakura"],
  ["Te Aro", "Wellington"],
  ["Riccarton", "Christchurch"],
  ["Hamilton Central", "Hamilton"],
];
/** 每个压测工人的放弃条数（#3353 票面「约 3 次放弃」）。 */
const REALISTIC_ABANDON_PER_WORKER = 3;
/** dump / compare 的工人数量（#3353 票面「3 名工人 × 4 种视图」）。 */
const DUMP_WORKER_COUNT = 3;

/**
 * dump / compare 覆盖的 4 种视图：slug 进文件名，path 是 .data 请求的
 * 查询串。page=10 覆盖深分页，sort=distance&page=3 覆盖距离排序，
 * available=1 覆盖「只看我有空」的日程过滤。
 */
const DUMP_VIEWS = [
  { slug: "page1", label: "第 1 页", path: JOBS_DATA_PATH },
  { slug: "page10", label: "page=10", path: `${JOBS_DATA_PATH}?page=10` },
  {
    slug: "distance-page3",
    label: "sort=distance&page=3",
    path: `${JOBS_DATA_PATH}?sort=distance&page=3`,
  },
  {
    slug: "available",
    label: "available=1",
    path: `${JOBS_DATA_PATH}?available=1`,
  },
] as const;

/** 真实分布场景压测的三种视图（串行 / 50 / 200 各跑一遍）。 */
const REALISTIC_VIEWS = [
  { label: "第 1 页", path: JOBS_DATA_PATH },
  { label: "page=10", path: `${JOBS_DATA_PATH}?page=10` },
  { label: "available=1", path: `${JOBS_DATA_PATH}?available=1` },
] as const;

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

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 拿一个当前空闲的 TCP 端口（listen(0) 后关掉再复用；竞态窗口极小）。 */
export function freePort(): Promise<number> {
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
export function run(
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
export class ProdServer {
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
export function databaseNameFromUrl(url: string): string {
  return new URL(url).pathname.replace(/^\//, "");
}

export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/** pg_stat_activity 采样：本库的锁等待与 active 峰值。 */
interface Sampler {
  readonly peaks: { lockWaits: number; active: number };
  stop(): Promise<void>;
}

export function startSampler(pool: Pool, datname: string): Sampler {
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

/**
 * 单个请求的结果：延迟、失败原因（ok 为 false 时 problem 说明原因）、
 * 响应体字节数、HTTP 状态码（网络层失败计 0，#3353 起按状态码单独
 * 计数，不混进耗时样本）。
 */
export interface RequestResult {
  latencyMs: number;
  ok: boolean;
  problem: string;
  bytes: number;
  status: number;
  /** 响应体原文（失败时是空串）：--dump 要拿它做一致性比对。 */
  body: string;
}

/**
 * GET 一个 .data 视图一次：带会话 cookie，算首字节到响应结束的耗时，
 * 状态非 200 或响应体里没有期望文本（标题或译文）算错误。
 * #3089 起顺带记录成功响应的字节数（验收要求单次响应 ≤ 300KB）。
 * #3353 起 path 由调用方给（default 场景仍是 JOBS_DATA_PATH，
 * realistic 的 page=10 / available=1 等视图带查询串）。
 */
function getJobsData(
  agent: Agent,
  port: number,
  path: string,
  cookie: string,
  expectedTexts: readonly string[],
): Promise<RequestResult> {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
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
          resolve({
            latencyMs,
            ok,
            problem,
            bytes: ok ? bodyBuffer.length : 0,
            status,
            body: ok ? body : "",
          });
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
        status: 0,
        body: "",
      });
    });
    req.end();
  });
}

/**
 * 打印一轮的汇总（延迟、响应体字节数）与采样峰值。statusCounts 给出时
 * 打印各状态码计数（#3353 的 realistic 轮次必给；default 场景不给，
 * 保持 #2477 起的输出不变）。
 */
function printSummary(
  label: string,
  summary: RoundSummary,
  sampler: Sampler,
  statusCounts?: ReadonlyMap<number, number>,
): void {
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
  if (statusCounts !== undefined) {
    console.log(`  状态码：${formatStatusCounts(statusCounts)}`);
  }
  console.log(
    `  锁等待峰值 ${sampler.peaks.lockWaits}  池占用峰值（本库 active）${sampler.peaks.active}`,
  );
  if (summary.errors > 0) {
    console.log(`  （有错误：结果数字不代表正常路径）`);
  }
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

/** 压测场景：default 照 #2477 原样；realistic 是 #3353 的真实分布场景。 */
export type BenchScenario = "default" | "realistic";

/** 命令行参数解析结果（#3353）：main 与单测共用。 */
export interface BenchArgs {
  workers: number;
  jobs: number;
  poolMax: number;
  scenario: BenchScenario;
  servers: number;
  /** --dump DIR：把 3 名工人 × 4 种视图的 .data 响应写进这个目录。 */
  dumpDir?: string;
  /** --compare DIR：与该目录里之前 dump 的结果逐字节比对。 */
  compareDir?: string;
}

function positiveIntFlag(flag: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`参数 ${flag} 的值必须是正整数，收到 ${raw}`);
  }
  return value;
}

/**
 * 解析命令行参数（#3353）：数字参数必须是正整数，加 --scenario /
 * --servers / --dump / --compare。不认识的参数直接抛错（拼错的场景名
 * 不该被静默忽略、跑成默认场景）；--dump / --compare 只用于 realistic，
 * 且 workers 不能少于 DUMP_WORKER_COUNT。pgPoolMaxRaw 是 PG_POOL_MAX 环境变量
 * 的原始值（--pool-max 没给时用）。
 */
export function parseArgs(
  argv: readonly string[],
  pgPoolMaxRaw: string | undefined,
): BenchArgs {
  let workers = 200;
  let jobs = 20;
  let poolMax: number | undefined;
  let scenario: BenchScenario = "default";
  let servers: number | undefined;
  let dumpDir: string | undefined;
  let compareDir: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const raw = argv[index + 1];
    const take = () => {
      if (raw === undefined || raw.startsWith("--")) {
        throw new Error(`参数 ${flag} 缺少值`);
      }
      index++;
      return raw;
    };
    switch (flag) {
      case "--workers":
      case "-w":
        workers = positiveIntFlag(flag, take());
        break;
      case "--jobs":
      case "-j":
        jobs = positiveIntFlag(flag, take());
        break;
      case "--pool-max":
        poolMax = positiveIntFlag(flag, take());
        break;
      case "--servers":
        servers = positiveIntFlag(flag, take());
        break;
      case "--scenario": {
        const value = take();
        if (value !== "default" && value !== "realistic") {
          throw new Error(
            `参数 --scenario 只认 default 或 realistic，收到 ${value}`,
          );
        }
        scenario = value;
        break;
      }
      case "--dump":
        dumpDir = take();
        break;
      case "--compare":
        compareDir = take();
        break;
      default:
        throw new Error(`不认识的参数 ${flag}`);
    }
  }
  // dump / compare 只在 realistic 分支执行：default 场景照收会静默跳过
  // 比对还以退出码 0 报成功（fail-open），这里直接拒绝。
  if (dumpDir !== undefined || compareDir !== undefined) {
    if (scenario !== "realistic") {
      throw new Error("--dump / --compare 只用于 --scenario realistic");
    }
    if (workers < DUMP_WORKER_COUNT) {
      throw new Error(
        `--dump / --compare 需要前 ${DUMP_WORKER_COUNT} 名工人：--workers 不能少于 ${DUMP_WORKER_COUNT}，收到 ${workers}`,
      );
    }
  }
  return {
    workers,
    jobs,
    poolMax: poolMax ?? poolMaxFromEnv(pgPoolMaxRaw),
    scenario,
    servers: servers ?? (scenario === "realistic" ? 2 : 1),
    ...(dumpDir === undefined ? {} : { dumpDir }),
    ...(compareDir === undefined ? {} : { compareDir }),
  };
}

/** 响应里的随机 uuid（Job id、会话 id）：两次运行必然不同，归一成占位符。 */
const UUID_PATTERN =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
/** ISO 时间戳（opensAt 等 now() 相对值）：归一成占位符。 */
const ISO_TIMESTAMP_PATTERN =
  /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;
/** 毫秒级 epoch（turbo-stream 对 Date 的另一种编码）：归一成占位符。 */
const EPOCH_MS_PATTERN = /\b\d{13}\b/g;

/**
 * 把 .data 响应里两次运行必然不同的值归一成占位符（#3353）：随机
 * uuid、ISO 时间戳、毫秒级 epoch。只动这三类——排序、标题、价格、
 * 距离、页码等业务内容原样保留，修复前后的一致性比对才有效。
 */
export function normalizeDump(body: string): string {
  return body
    .replace(ISO_TIMESTAMP_PATTERN, "<ts>")
    .replace(UUID_PATTERN, "<uuid>")
    .replace(EPOCH_MS_PATTERN, "<ms>");
}

/** 两份 dump 内容的比对差异（逐字符；空数组 = 完全一致）。 */
export function compareDumps(a: string, b: string): string[] {
  if (a === b) {
    return [];
  }
  const diffs: string[] = [];
  if (a.length !== b.length) {
    diffs.push(`长度不同：a ${a.length} 字符、b ${b.length} 字符`);
  }
  let offset = 0;
  const shared = Math.min(a.length, b.length);
  while (offset < shared && a[offset] === b[offset]) {
    offset++;
  }
  const around = (text: string) =>
    text.slice(Math.max(0, offset - 24), offset + 24);
  diffs.push(
    `第 ${offset} 字符起不同：a「${around(a)}」b「${around(b)}」`,
  );
  return diffs;
}

/** 状态码计数的一行文案：非 200 与网络失败（计为 0）都会单独列出。 */
export function formatStatusCounts(counts: ReadonlyMap<number, number>): string {
  return [...counts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([status, count]) =>
      status === 0 ? `网络错误×${count}` : `HTTP ${status}×${count}`,
    )
    .join("、");
}

/** 一轮压测的汇总：成功样本、失败原因、各状态码计数（网络失败计 0）。 */
export interface RoundResult {
  samples: number[];
  errors: number;
  bytes: number[];
  problems: string[];
  statusCounts: Map<number, number>;
}

/**
 * 把一轮请求归并成 RoundResult（#3353 验收标准 3）：延迟样本只收 200
 * 且内容正确的响应（p95 不被 5xx 拉低），错误全部按状态码单独计数，
 * 失败原因原样保留供打印示例。
 */
export function collectResults(results: readonly RequestResult[]): RoundResult {
  const samples: number[] = [];
  const bytes: number[] = [];
  const problems: string[] = [];
  const statusCounts = new Map<number, number>();
  for (const result of results) {
    statusCounts.set(result.status, (statusCounts.get(result.status) ?? 0) + 1);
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
    statusCounts,
  };
}

/** N 个请求同时发：cookie 按序号轮流发给各服务进程（--servers 多实例）。 */
async function fireRound(
  agent: Agent,
  ports: readonly number[],
  path: string,
  cookies: readonly string[],
  expectedTexts: readonly string[],
): Promise<RoundResult> {
  const pending = cookies.map((cookie, index) =>
    getJobsData(agent, ports[index % ports.length], path, cookie, expectedTexts),
  );
  return collectResults(await Promise.all(pending));
}

/** 请求逐个串行发（realistic 的「串行 20 次」基线）。 */
async function fireSerialRound(
  agent: Agent,
  ports: readonly number[],
  path: string,
  cookies: readonly string[],
  expectedTexts: readonly string[],
): Promise<RoundResult> {
  const results: RequestResult[] = [];
  for (const [index, cookie] of cookies.entries()) {
    results.push(
      await getJobsData(
        agent,
        ports[index % ports.length],
        path,
        cookie,
        expectedTexts,
      ),
    );
  }
  return collectResults(results);
}

/** realistic 轮次的三种负载：串行基线、中等并发、峰值并发。 */
const REALISTIC_LOADS = [
  { label: "串行 20 次", serial: true, count: 20 },
  { label: "50 并发", serial: false, count: 50 },
  { label: "200 并发", serial: false, count: 200 },
] as const;

/** dump 文件名：worker-<工人序号>-<视图名>.txt（工人序号从 1 起）。 */
function dumpFileName(workerIndex: number, slug: string): string {
  return `worker-${workerIndex + 1}-${slug}.txt`;
}

/**
 * --dump（#3353 验收标准 2 的前半）：DUMP_WORKER_COUNT 名工人 ×
 * DUMP_VIEWS 四种视图，逐个请求（不并发，保证互不干扰），响应经
 * normalizeDump 归一后写进 dir。返回是否全部成功。
 */
async function dumpViews(
  agent: Agent,
  ports: readonly number[],
  cookies: readonly string[],
  dir: string,
): Promise<boolean> {
  await mkdir(dir, { recursive: true });
  let failed = false;
  for (let workerIndex = 0; workerIndex < DUMP_WORKER_COUNT; workerIndex++) {
    for (const view of DUMP_VIEWS) {
      const result = await getJobsData(
        agent,
        ports[workerIndex % ports.length],
        view.path,
        cookies[workerIndex],
        [],
      );
      if (!result.ok) {
        console.error(
          `--dump ${dumpFileName(workerIndex, view.slug)} 失败：${result.problem}`,
        );
        failed = true;
        continue;
      }
      await writeFile(
        join(dir, dumpFileName(workerIndex, view.slug)),
        normalizeDump(result.body),
        "utf8",
      );
    }
  }
  console.log(
    `--dump：${DUMP_WORKER_COUNT} 名工人 × ${DUMP_VIEWS.length} 种视图已写入 ${dir}（uuid / 时间戳已归一，逐字节可比）`,
  );
  return !failed;
}

/**
 * --compare（#3353 验收标准 2 的后半）：重新请求同样的视图，与 dir 里
 * 上一次 dump 的内容逐字节比对。文件缺失或本次请求失败按不一致算。
 * 返回是否全部一致。
 */
async function compareViews(
  agent: Agent,
  ports: readonly number[],
  cookies: readonly string[],
  dir: string,
): Promise<boolean> {
  const failures: string[] = [];
  let sameCount = 0;
  for (let workerIndex = 0; workerIndex < DUMP_WORKER_COUNT; workerIndex++) {
    for (const view of DUMP_VIEWS) {
      const name = dumpFileName(workerIndex, view.slug);
      const previous = await readFile(
        join(dir, name),
        "utf8",
      ).catch(() => undefined);
      if (previous === undefined) {
        failures.push(`${name}：${dir} 里没有上一次的 dump（先跑 --dump ${dir}）`);
        continue;
      }
      const result = await getJobsData(
        agent,
        ports[workerIndex % ports.length],
        view.path,
        cookies[workerIndex],
        [],
      );
      if (!result.ok) {
        failures.push(`${name}：本次请求失败（${result.problem}）`);
        continue;
      }
      const diffs = compareDumps(previous, normalizeDump(result.body));
      if (diffs.length === 0) {
        sameCount++;
        continue;
      }
      failures.push(`${name}：${diffs.join("；")}`);
    }
  }
  if (failures.length === 0) {
    console.log(`--compare：${sameCount} 份 dump 与 ${dir} 里的基线全部一致`);
    return true;
  }
  console.error(
    `--compare：${failures.length} / ${DUMP_WORKER_COUNT * DUMP_VIEWS.length} 份不一致或失败：`,
  );
  for (const line of failures) {
    console.error(`  ${line}`);
  }
  return false;
}

/**
 * 真实分布场景的造数（#3353）。先走正常发布路径种一张模板 Job（
 * withInstantPayment 立即确认支付，落库形状与生产发布完全一致），再按
 * information_schema 里「非 generated、非 identity、非 nextval 默认值」
 * 的列清单 INSERT … SELECT 复制 REALISTIC_COPY_COUNT 行——1 万行逐条走
 * publishJob 要几分钟，一条 SQL 秒级。
 *
 * 复制行的 id 固定为 'bench-<g>'（不用随机 uuid）：suburb、工种、
 * requester、开放阶段都按 hashtext(id) 散列分配，id 固定两次运行才分到
 * 同一批，--dump / --compare 的响应才逐字节一致。模板行不改 id——
 * withInstantPayment 确认支付后 job_payments 已引用它，改主键会撞外键；
 * 它的散列分配字段（requester、开放阶段）单独显式指定（suburb、工种
 * 保持发布时的 gardening / Ōtāhuhu），时刻对齐到固定基准。
 */
async function seedRealistic(opts: {
  pool: Pool;
  marketplace: Marketplace;
  requesterIds: readonly string[];
  workerIds: readonly string[];
  workerCount: number;
}): Promise<void> {
  const { pool, marketplace, requesterIds, workerIds, workerCount } = opts;
  const now = Date.now();
  const template = await marketplace.publishJob({
    requesterId: requesterIds[0],
    title: "Bench realistic job 00000",
    description: { text: "Garden tidy up, weeds and lawn edges.", lang: "en" },
    price: 12_000,
    categoryId: "gardening",
    timeWindow: {
      start: new Date(now + 60 * 60 * 1000),
      end: new Date(now + 25 * 60 * 60 * 1000),
    },
    address: {
      street: "12 Bench Lane",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      postcode: "1062",
    },
  });

  // ---- ① 列清单：跳过 generated / identity / nextval 默认值的列 -------
  const { rows: columnRows } = await pool.query<{
    column_name: string;
  }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'jobs'
       AND is_generated = 'NEVER' AND is_identity = 'NO'
       AND (column_default IS NULL OR column_default NOT LIKE 'nextval%')
     ORDER BY ordinal_position`,
  );
  const names = columnRows.map((row) => row.column_name);
  if (names.length === 0) {
    throw new Error("information_schema 里查不到 jobs 的列，造数中止");
  }
  // 复制行的覆盖值（其余列原样照抄模板行）：
  // - status 按 g % 5 分布，40% open（票面「约 4000 张 open」）；
  // - published_at 随 g 递减、time_window 随 g 逐分钟错开（#3089 的教训：
  //   全部同刻开始时分页切页不定，错开让每一页的内容确定）。
  const selectOf: Record<string, string> = {
    id: `'bench-' || lpad(g::text, 5, '0')`,
    title: `title || ' #' || g`,
    status: `CASE WHEN g % 5 IN (0, 3) THEN 'open'
                   WHEN g % 5 = 1 THEN 'expired'
                   WHEN g % 5 = 2 THEN 'cancelled'
                   ELSE 'completed' END`,
    published_at: `$2::timestamptz - g * interval '1 minute'`,
    time_window_start: `$2::timestamptz + g * interval '1 minute'`,
    time_window_end: `$2::timestamptz + g * interval '1 minute' + interval '24 hours'`,
  };
  if (names.includes("submission_token")) {
    // 提交令牌带部分唯一索引（WHERE submission_token IS NOT NULL）：
    // 复制行不需要令牌，显式置空免得撞唯一。
    selectOf.submission_token = "NULL";
  }
  await pool.query(
    `INSERT INTO jobs (${names.map((name) => `"${name}"`).join(", ")})
     SELECT ${names.map((name) => selectOf[name] ?? name).join(", ")}
     FROM jobs, generate_series(1, ${REALISTIC_COPY_COUNT}) AS g
     WHERE jobs.id = $1`,
    [template.id, REALISTIC_BASE],
  );
  // 模板行只对齐固定时刻与状态（id 不能改：job_payments 已引用它）。
  await pool.query(
    `UPDATE jobs
     SET status = 'open',
         published_at = $1::timestamptz,
         time_window_start = $1::timestamptz,
         time_window_end = $1::timestamptz + interval '24 hours'
     WHERE id = $2`,
    [REALISTIC_BASE, template.id],
  );

  // ---- ② Requester 分配：300 个 Requester 轮流拥有一批单 --------------
  // #3299 的查询风暴是「每个 requester 单独查一次 mark / 评分」：只有
  // 1 个 requester 时触发不了，摊给 300 个才复现。
  await pool.query(
    `UPDATE jobs
     SET requester_id = ($1::text[])[1 + abs(hashtext(id)::bigint) % $2]
     WHERE requester_id = $3 AND id <> $4`,
    [requesterIds, REALISTIC_REQUESTER_COUNT, requesterIds[0], template.id],
  );
  // 模板行的 id 是随机 uuid，散列两次运行不同：显式归第 1 个 Requester。
  await pool.query(`UPDATE jobs SET requester_id = $1 WHERE id = $2`, [
    requesterIds[0],
    template.id,
  ]);

  // ---- ③ Suburb 分布：10 个 suburb（3 个超出 50km，看不见）-------------
  // 模板行不参与散列，保持发布时的 Ōtāhuhu（距离排序页它在最前面，
  // 内容两次运行一致）。
  const suburbNames = REALISTIC_SUBURBS.map(([suburb]) => suburb);
  const suburbCities = REALISTIC_SUBURBS.map(([, city]) => city);
  await pool.query(
    `UPDATE jobs
     SET address_suburb = ($1::text[])[1 + abs(hashtext(id || 's')::bigint) % $3],
         address_city = ($2::text[])[1 + abs(hashtext(id || 's')::bigint) % $3]
     WHERE id LIKE 'bench-%' AND id <> $4`,
    [suburbNames, suburbCities, REALISTIC_SUBURBS.length, template.id],
  );

  // ---- ④ 工种分布：不带准入证书的预置类目轮流用 ------------------------
  // 模板行同样不参与散列，保持发布时的 gardening（快照已含该 id）。
  const plainCategories = PRESET_CATEGORIES.filter(
    (category) => category.requiredCredential === undefined,
  ).map((category) => category.id);
  await pool.query(
    `UPDATE jobs
     SET category_id = chosen.category,
         category_snapshot = jsonb_set(jobs.category_snapshot, '{categoryId}', to_jsonb(chosen.category))
     FROM (
       SELECT id,
              ($1::text[])[1 + abs(hashtext(id || 'c')::bigint) % $2] AS category
       FROM jobs WHERE id LIKE 'bench-%'
     ) AS chosen
     WHERE jobs.id = chosen.id AND jobs.id <> $3`,
    [plainCategories, plainCategories.length, template.id],
  );

  // ---- ⑤ 开放阶段：约 10% 的 open Job 在 Priority Window ---------------
  // favorite_until / starts_at 已过、priority_until 未到 = Priority Window；
  // 时间必须相对真实 now()：可见性判定拿真实时钟比较，固定时刻会失效。
  await pool.query(
    `INSERT INTO job_open_phases (job_id, favorite_until, priority_until, starts_at)
     SELECT id, now() - interval '1 hour', now() + interval '1 day', now() - interval '2 hours'
     FROM jobs
     WHERE status = 'open'
       AND id <> $1
       AND abs(hashtext(id || 'p')::bigint) % 10 = 0`,
    [template.id],
  );
  // 模板行固定给一个 Priority Window（同样的相对时刻），不靠散列抽取。
  // 支付确认时 reopenPhasesOnPaymentConfirm 已写过一条（favorite_until 是
  // now() 相对值，两次运行不同），所以用 upsert 覆盖成固定相对窗口。
  await pool.query(
    `INSERT INTO job_open_phases (job_id, favorite_until, priority_until, starts_at)
     VALUES ($1, now() - interval '1 hour', now() + interval '1 day', now() - interval '2 hours')
     ON CONFLICT (job_id) DO UPDATE
     SET favorite_until = EXCLUDED.favorite_until,
         priority_until = EXCLUDED.priority_until,
         starts_at = EXCLUDED.starts_at,
         favorite_pushed_at = NULL,
         priority_pushed_at = NULL`,
    [template.id],
  );

  // ---- ⑥ Assignment：2 万条（2000 completed + 18000 withdrawn 放弃）----
  // worker_id 用 md5 随机值：表上没有外键，不会算到任何压测工人头上。
  await pool.query(
    `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at, accepted_at, checked_in_at)
     SELECT md5('a:' || j.id), j.id, md5('w:' || j.id), j.requester_id,
            'completed',
            $1::timestamptz - interval '21 days',
            $1::timestamptz - interval '21 days',
            $1::timestamptz - interval '20 days'
     FROM jobs j
     WHERE j.status = 'completed' AND j.id LIKE 'bench-%'`,
    [REALISTIC_BASE],
  );
  // 18000 条放弃（票面「被抢单但大量放弃」）：withdrawn 行不受在岗唯一
  // 索引约束（WHERE abandoned_at IS NULL AND no_show_at IS NULL），
  // 同一张单可以叠 9 条。
  await pool.query(
    `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at, abandoned_at)
     SELECT md5('b:' || j.id || ':' || gs), j.id, md5('w2:' || j.id || ':' || gs), j.requester_id,
            'withdrawn',
            $1::timestamptz - interval '21 days',
            $1::timestamptz - interval '20 days'
     FROM (
       SELECT id, requester_id FROM jobs
       WHERE status IN ('expired', 'cancelled') AND id LIKE 'bench-%'
       ORDER BY id LIMIT 2000
     ) j,
     generate_series(1, 9) AS gs`,
    [REALISTIC_BASE],
  );
  // 每个压测工人保留约 3 条放弃记录（固定 id 顺序取前 3 × 工人数条，
  // 槽位轮流分给工人），其余行的 md5 worker_id 不属于任何压测工人。
  await pool.query(
    `WITH picked AS (
       SELECT id, (row_number() OVER (ORDER BY id) - 1) % $2 AS slot
       FROM assignments
       WHERE status = 'withdrawn' AND abandoned_at IS NOT NULL
       ORDER BY id
       LIMIT $3
     )
     UPDATE assignments a
     SET worker_id = ($1::text[])[1 + picked.slot]
     FROM picked
     WHERE a.id = picked.id`,
    [workerIds, workerCount, workerCount * REALISTIC_ABANDON_PER_WORKER],
  );

  // ---- ⑦ Block / Favorite：8000 条 ------------------------------------
  // id 是随机 uuid，按 id 取「前 20 个」两次运行会取到不同的人，必须按
  // 固定的 phone 排序圈人（+6422 / +6423 前缀是种数时定下的）。
  await pool.query(
    `INSERT INTO requester_worker_marks (owner_id, worker_id, kind, created_at)
     SELECT r.id, w.id, 'block', $1::timestamptz
     FROM (SELECT id FROM users WHERE phone LIKE '+6422%' ORDER BY phone LIMIT 20) r
     CROSS JOIN (SELECT id FROM users WHERE phone LIKE '+6423%' ORDER BY phone) w`,
    [REALISTIC_BASE],
  );
  await pool.query(
    `INSERT INTO requester_worker_marks (owner_id, worker_id, kind, created_at)
     SELECT r.id, w.id, 'favorite', $1::timestamptz
     FROM (SELECT id FROM users WHERE phone LIKE '+6422%' ORDER BY phone OFFSET 20 LIMIT 20) r
     CROSS JOIN (SELECT id FROM users WHERE phone LIKE '+6423%' ORDER BY phone) w`,
    [REALISTIC_BASE],
  );

  // ---- ⑧ 刷新统计信息：让计划器看到 1 万张 Job 的真实分布 --------------
  await pool.query("ANALYZE jobs");
  await pool.query("ANALYZE assignments");
  await pool.query("ANALYZE requester_worker_marks");
  await pool.query("ANALYZE users");
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), process.env.PG_POOL_MAX);
  const {
    workers: workerCount,
    jobs: jobCount,
    poolMax,
    scenario,
    servers: serverCount,
  } = args;
  const realistic = scenario === "realistic";

  console.log(
    [
      realistic
        ? `抢单列表压测（#3353 真实分布）：${workerCount} 个 Worker（中英文各半）× ${REALISTIC_VIEWS.length} 种视图 × ${REALISTIC_LOADS.length} 种负载`
        : `抢单列表压测（#2477）：${workerCount} 个中文 Worker 同时 GET ${JOBS_DATA_PATH}`,
      `机器：${os.platform()} ${os.arch()}（${os.cpus().length} 核）、Node ${process.version}`,
      `种子：${
        realistic
          ? `${REALISTIC_REQUESTER_COUNT} 个 Requester、${workerCount} 个 Worker、约 1 万张 Job（4000 张 open、约 10% 在 Priority Window）、2 万条 Assignment、8000 条 Block/Favorite`
          : `${workerCount} 个 Worker、${jobCount} 张 open Job`
      }；服务 ${serverCount === 1 ? "单进程" : `${serverCount} 进程`}、PG_POOL_MAX=${poolMax}`,
      ...(args.dumpDir === undefined ? [] : [`--dump：写 3 名工人 × 4 种视图到 ${args.dumpDir}`]),
      ...(args.compareDir === undefined
        ? []
        : [`--compare：与 ${args.compareDir} 里的基线比对（有差异退出码 1）`]),
    ].join("\n"),
  );

  const adminUrl = process.env.E2E_DATABASE_URL || process.env.DATABASE_URL;
  if (!adminUrl) {
    console.error("缺少数据库连接串：设置 E2E_DATABASE_URL 或 DATABASE_URL");
    return 1;
  }
  // 主机护栏（#3900）：只连本机或沙箱里的库。必须在 new Client / connect
  // 之前，被拒时不建连接。
  const denied = benchDbHostDenied(adminUrl, process.env);
  if (denied) {
    console.error(denied);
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
  const servers: ProdServer[] = [];
  const cleanup = once(async () => {
    await Promise.all(
      servers.map((server) =>
        server.stop().catch((error: unknown) => {
          console.error(`停服务进程失败：${String(error)}`);
        }),
      ),
    );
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
    // default 场景的唯一 Requester（realistic 不用它，见下面 +6422 前缀）。
    const requester = await repo.createUser({
      phone: phoneOf(0),
      role: "requester",
    });
    const cookies: string[] = [];
    const workerIds: string[] = [];
    const requesterIds: string[] = [];
    const now = Date.now();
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
    if (realistic) {
      const seededAt = Date.now();
      // 手机号按前缀圈人：种完的用户 id 是随机 uuid，造数 SQL 只能按
      // phone 前缀圈出压测用户（Requester +6422、Worker +6423）。
      for (let index = 0; index < REALISTIC_REQUESTER_COUNT; index++) {
        requesterIds.push(
          (
            await repo.createUser({
              phone: `+6422${String(3_000_000 + index).padStart(7, "0")}`,
              role: "requester",
            })
          ).id,
        );
      }
      for (let index = 1; index <= workerCount; index++) {
        const worker = await repo.createUser({
          phone: `+6423${String(4_000_000 + index).padStart(7, "0")}`,
          role: "worker",
          // 中英文各半：奇数 zh-CN、偶数 en，两条 i18n 路径都压到。
          lang: index % 2 === 1 ? "zh-CN" : "en",
        });
        // 资料照 smoke-prod 的口径：常驻 Ōtāhuhu、半径 50km、全部
        // Category 与 Equipment；suburb 在 50km 外的单看不到（真实分布）。
        await repo.saveWorkerProfile({
          userId: worker.id,
          homeSuburb: "Ōtāhuhu",
          homeCity: "Auckland",
          radiusKm: 50,
          categoryIds: PRESET_CATEGORIES.map((category) => category.id),
          equipment: [...EQUIPMENT_IDS],
        });
        workerIds.push(worker.id);
        cookies.push(
          (await commitLogin(new Request("http://localhost/"), worker.id)).split(
            ";",
          )[0],
        );
      }
      // 模板 Job 走正常发布路径（withInstantPayment 立即确认支付），其余
      // 约 1 万张用 INSERT … SELECT 复制（见 seedRealistic）。
      const marketplace = withInstantPayment(
        createMarketplace({
          clock: { now: () => new Date() },
          repo,
          payments: new FakePaymentGateway(),
          notifier: new FakeNotifier(),
          photos: new InMemoryPhotoStore(),
          sms: new FakeSmsSender(),
        }),
      );
      await seedRealistic({
        pool,
        marketplace,
        requesterIds,
        workerIds,
        workerCount,
      });
      console.log(
        `种子完成（${((Date.now() - seededAt) / 1000).toFixed(1)} 秒）：${REALISTIC_REQUESTER_COUNT} 个 Requester、${workerCount} 个 Worker、约 1 万张 Job（4000 张 open、约 10% 在 Priority Window）、2 万条 Assignment、8000 条 Block/Favorite`,
      );
    } else {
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
    }

    // ---- 构建并起生产服务 ---------------------------------------------
    // --servers N 起 N 个进程（realistic 默认 2，模拟 #3365 验收时的
    // 双实例部署）；请求按序号轮流发。每个进程自己一个 PG 连接池
    // （各 PG_POOL_MAX 条），总连接数 = 进程数 × PG_POOL_MAX。
    const ports: number[] = [];
    for (let index = 0; index < serverCount; index++) {
      ports.push(await freePort());
    }
    const appOrigin = `http://127.0.0.1:${ports[0]}`;
    console.log(`npm run build（APP_ORIGIN=${appOrigin}）……`);
    const build = await run("npm", ["run", "build"], {
      ...process.env,
      APP_ORIGIN: appOrigin,
    });
    if (!build.ok) {
      console.error(build.output);
      throw new Error("npm run build 失败");
    }
    console.log(`生产构建完成，正在起 ${serverCount} 个服务进程……`);
    for (const port of ports) {
      servers.push(
        await ProdServer.start(port, {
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
        }),
      );
    }
    console.log(
      `生产服务就绪：${ports.map((port) => `http://127.0.0.1:${port}`).join("、")}`,
    );

    // keep-alive、socket 上限等于并发数：预热后 200 条连接全部复用，
    // 计时不含建连。map 同步建好全部请求再 Promise.all，才是真同时发。
    const agent = new Agent({
      keepAlive: true,
      maxSockets: workerCount,
      maxFreeSockets: workerCount,
    });

    if (realistic) {
      // dump / compare 先跑（GET 不改数据，跟压测轮次的先后不影响结果；
      // 放在前面是让一致性校验不受压测轮次里任何意外的影响）。
      if (args.dumpDir !== undefined) {
        const dumped = await dumpViews(agent, ports, cookies, args.dumpDir);
        if (!dumped) {
          void agent.destroy();
          return 1;
        }
      }
      let compareOk = true;
      if (args.compareDir !== undefined) {
        compareOk = await compareViews(
          agent,
          ports,
          cookies,
          args.compareDir,
        );
      }
      // 三种视图 × 三种负载：串行 20 次是基线，50 / 200 并发看池占用。
      // expectedTexts 留空：realistic 的内容按 hashtext 散列分布，固定
      // 期望文本写不出来；失败判定靠状态码计数（非 200 单独列出）。
      for (const view of REALISTIC_VIEWS) {
        for (const load of REALISTIC_LOADS) {
          const loadCookies = cookies.slice(
            0,
            Math.min(load.count, cookies.length),
          );
          const sampler = startSampler(pool, datname);
          const round = load.serial
            ? await fireSerialRound(agent, ports, view.path, loadCookies, [])
            : await fireRound(agent, ports, view.path, loadCookies, []);
          await sampler.stop();
          printSummary(
            `realistic ${view.label} · ${load.label}`,
            summarize(round.samples, round.errors, round.bytes),
            sampler,
            round.statusCounts,
          );
          if (round.errors > 0) {
            console.log(
              `  错误示例：${[...new Set(round.problems)].slice(0, 3).join("；")}`,
            );
          }
        }
      }
      void agent.destroy();
      return compareOk ? 0 : 1;
    }

    // ---- 场景①：译文已缓存 -------------------------------------------
    // 分页后 .data 只含第 1 页（#3089，STR-017）：期望文本只取第 1 页
    // （开始时间升序的前 30 张）的标题译文，其余 3970 张不下发、不翻译。
    const warmupTitles = firstPageTitles(jobCount).map(translatedOf);
    console.log(
      `\n预热一轮（把第 1 页 ${warmupTitles.length} 个标题的译文写进缓存）……`,
    );
    const warmup = await fireRound(
      agent,
      ports,
      JOBS_DATA_PATH,
      cookies,
      warmupTitles,
    );
    if (warmup.errors > 0) {
      console.warn(
        `预热有 ${warmup.errors} 个失败（如：${warmup.problems[0] ?? "?"}），场景①的缓存前提可能不成立`,
      );
    }
    const sampler1 = startSampler(pool, datname);
    const round1 = await fireRound(
      agent,
      ports,
      JOBS_DATA_PATH,
      cookies,
      warmupTitles,
    );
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
    const round2 = await fireRound(
      agent,
      ports,
      JOBS_DATA_PATH,
      cookies,
      [translatedOf(coldTitle)],
    );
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
