// 三个服务端分页列表的量级压测（#3628，父议题 #3616 拆 6 的第八轮复测）：
// 起生产构建，按第八轮压测的量级造数（jobs 约 5.8 万、assignments 约 5 万、
// ledger_entries 约 20 万；一个 Organization 名下 5764 张单；约 1.25 万条
// 待处理 Acceptance Dispute——口径见 app/core/dispute.ts 的
// isPendingAcceptanceDispute，status='disputed' 且无 disputes 行；另造 3 条
// resolved_at 为空的质保 Dispute 让质保段也有数据），然后测：
//   1. 企业 Job 列表 /requester/organizations/:orgId/jobs——单人串行若干次
//      （验收 < 1 秒）+ 5 并发 60 次请求（验收 0 失败）；
//   2. 发单方 Job 列表 /requester/jobs——10 并发 60 次（验收 p95 < 1 秒）；
//   3. 运营 Dispute 列表 /operator/disputes（finance 档）——10 并发 60 次
//      （验收 p95 < 2 秒）。
// 每组打印 p50 / p95 / 最大值 / 错误数 / 状态码计数——错误请求单独计数，
// p95 只统计 200 且含期望文本的响应（#3299 的教训：不能把 500 当「很快」）。
// 全部达标再打判定行；有验收不达标时退出码 1。
//
// 造数照 scripts/bench-worker-jobs.ts 的 seedRealistic：先用
// PostgresRepository.saveJob 正常写一张模板 Job，再按 information_schema
// 的列清单 INSERT … SELECT generate_series 批量复制（逐条走命令慢几个
// 数量级）；不 import core/fakes（app/no-fakes-in-production.test.ts 的
// 白名单不收本脚本），也不调 list* 整表读（app/conventions.test.ts 扫描
// scripts/）。压测只在临时库上跑：照 e2e/run.ts 用 DATABASE_URL（或
// E2E_DATABASE_URL）的管理连接 CREATE DATABASE，结束 DROP（WITH (FORCE)）；
// 角色没有 CREATEDB（42501）时退回复用当前库并清空全部业务表（护栏
// scripts/e2e-guard.ts）。连库之前先过主机护栏（scripts/bench-db-guard.ts，
// #3913）：连接串的主机不是本机或沙箱里的数据库服务时，打印原因、退出
// 码 1，不建连接。
//
// 服务端子进程的环境变量照抄 scripts/bench-worker-jobs.ts：不想设的变量
// 显式给空串或假值——值为 undefined 时服务会去读宿主机的 .env；
// SESSION_SECRET 用随机值，同一个值也写进本进程 process.env 再调
// commitLogin 签 cookie，两边签名才对得上；本进程的会话单例池结束时
// closeServerRepository() 关掉。压测用户 lang 都是 en、内容也是 en，
// 不走翻译路径；外部服务桩照起（服务启动必填项要显式给值），桩上没有
// 请求属预期。
//
// 用法：[PG_POOL_MAX=10] npx tsx scripts/bench-requester-lists.ts
//   服务端连接池上限只读环境变量 PG_POOL_MAX（默认 10），不收命令行参数。
//   需要 E2E_DATABASE_URL 或 DATABASE_URL（管理连接，能 CREATE DATABASE）。
//   数字只打印，不写结果文件；本脚本不进 CI，package.json 不加 script。
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Agent, createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import os from "node:os";
import { Client, Pool } from "pg";

import { commitLogin } from "../app/auth/session.server";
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
import {
  collectResults,
  formatStatusCounts,
  percentile,
  poolMaxFromEnv,
  summarize,
  type RoundSummary,
} from "./bench-worker-jobs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** 单个请求的超时。 */
const REQUEST_TIMEOUT_MS = 30_000;

/** 造数的固定基准时刻：全部业务时刻从它推，两次运行数字可复现。 */
const BASE = Date.UTC(2020, 0, 1);

/** 专用 Organization 名下的 Job 数（含模板行，票面 5764）。 */
const ORG_JOB_COUNT = 5764;
/** 发单方个人名下的 Job 数：总数约 5.8 万 = 5764 + 52236。 */
const PERSONAL_JOB_COUNT = 58_000 - ORG_JOB_COUNT;
/** 待处理 Acceptance Dispute 数（票面约 1.25 万）。 */
const DISPUTED_COUNT = 12_500;
/** accepted（已验收终态）的 Assignment 数（其余两段各 12500，合计 5 万）。 */
const ACCEPTED_COUNT = 25_000;
/** 每张 accepted 单的账本分录数：25000 × 8 = 20 万。 */
const LEDGER_ENTRIES_PER_JOB = 8;
/** 未结案质保 Dispute 数（「少量」）。 */
const WARRANTY_DISPUTE_COUNT = 3;

/** 列表页大小（运营 Dispute 与两个 Job 列表同为 50，Pager 常量）。 */
const PAGE_SIZE = 50;

// 期望的分页摘要（en 文案 "Page {page} of {pages} · {total} total"）：
// 总数 = 造数条数，页数 = ceil(total / 50)。响应体里必须出现，才算是
// 真的列表页而不是错误页。
const ORG_PAGES = Math.ceil(ORG_JOB_COUNT / PAGE_SIZE);
const REQUESTER_PAGES = Math.ceil((ORG_JOB_COUNT + PERSONAL_JOB_COUNT) / PAGE_SIZE);
const DISPUTE_PAGES = Math.ceil((DISPUTED_COUNT + WARRANTY_DISPUTE_COUNT) / PAGE_SIZE);

/** 验收阈值（票面）：企业列表单人 < 1 秒；发单方 10 并发 p95 < 1 秒；
 * 运营 Dispute 10 并发 p95 < 2 秒；企业列表 5 并发 60 次 0 失败。 */
const ORG_SERIAL_LIMIT_MS = 1000;
const REQUESTER_P95_LIMIT_MS = 1000;
const DISPUTES_P95_LIMIT_MS = 2000;

/**
 * collectResults 的入参形状（scripts/bench-worker-jobs.ts 的
 * RequestResult 未导出，按结构兼容传值）。
 */
interface FetchResult {
  latencyMs: number;
  ok: boolean;
  problem: string;
  bytes: number;
  status: number;
  body: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 拿一个当前空闲的 TCP 端口（照抄 bench-worker-jobs 的 freePort）。 */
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

/** 跑一个子命令并收集输出，退出码 0 算成功（照抄 bench-worker-jobs）。 */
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

/** 生产服务子进程：照抄 bench-worker-jobs 的 ProdServer。 */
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

function databaseNameFromUrl(url: string): string {
  return new URL(url).pathname.replace(/^\//, "");
}

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/** GET 一个列表页一次：带会话 cookie，状态 200 且响应体含期望文本算成功。 */
function fetchPage(
  agent: Agent,
  port: number,
  path: string,
  cookie: string,
  expectedTexts: readonly string[],
): Promise<FetchResult> {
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

/** 请求逐个串行发（「单人打开」基线）。 */
async function fireSerialRound(
  agent: Agent,
  port: number,
  path: string,
  cookie: string,
  expectedTexts: readonly string[],
): Promise<ReturnType<typeof collectResults>> {
  const results: FetchResult[] = [];
  for (let i = 0; i < 10; i++) {
    results.push(await fetchPage(agent, port, path, cookie, expectedTexts));
  }
  return collectResults(results);
}

/**
 * 固定并发的一轮：total 个请求按 concurrency 个一批同时发（keep-alive，
 * socket 上限等于并发数），不是一次全部打出去。
 */
async function fireConcurrentRound(
  agent: Agent,
  port: number,
  path: string,
  cookie: string,
  concurrency: number,
  total: number,
  expectedTexts: readonly string[],
): Promise<ReturnType<typeof collectResults>> {
  const results: FetchResult[] = [];
  for (let start = 0; start < total; start += concurrency) {
    const batch = Array.from(
      { length: Math.min(concurrency, total - start) },
      () => fetchPage(agent, port, path, cookie, expectedTexts),
    );
    results.push(...(await Promise.all(batch)));
  }
  return collectResults(results);
}

/** 打印一轮汇总（延迟、错误、状态码计数），不采样 pg_stat_activity。 */
function printSummary(label: string, round: ReturnType<typeof collectResults>): void {
  const summary: RoundSummary = summarize(round.samples, round.errors, round.bytes);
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
  console.log(`  状态码：${formatStatusCounts(round.statusCounts)}`);
  if (summary.errors > 0) {
    console.log(
      `  错误示例：${[...new Set(round.problems)].slice(0, 3).join("；")}`,
    );
  }
  return;
}

/** 判定行：达标 / 不达标都写明阈值与实测值，方便贴进 PR 说明。 */
function printVerdict(label: string, ok: boolean, detail: string): boolean {
  console.log(`  判定 ${ok ? "✅ 达标" : "❌ 不达标"}：${label}——${detail}`);
  return ok;
}

/** 服务进程日志的末尾（有 500 时把服务端栈打出来）。 */
function serverLogTail(server: ProdServer | undefined, maxChars = 4000): string {
  if (server === undefined) {
    return "";
  }
  const log = server.log();
  return log.length > maxChars ? `…${log.slice(-maxChars)}` : log;
}

/**
 * 造数（照 seedRealistic 的两步：模板行走 Repository，其余 INSERT …
 * SELECT 复制）。返回组织 id、发单方与 Operator 的 cookie。
 */
async function seed(options: {
  pool: Pool;
  repo: PostgresRepository;
}): Promise<{ orgId: string; requesterCookie: string; operatorCookie: string }> {
  const { pool, repo } = options;
  // SQL 参数里传 ISO 串（pg 驱动会把数字原样发过去，::timestamptz 不认毫秒数）。
  const baseIso = new Date(BASE).toISOString();
  const requester = await repo.createUser({
    phone: "+64213500001",
    role: "requester",
    lang: "en",
  });
  const operator = await repo.createUser({
    phone: "+64213500004",
    role: "operator",
    operatorPermission: "finance",
    lang: "en",
  });
  const organization = await repo.createOrganizationWithAdmin(
    { name: "Bench Org Ltd", nzbn: "9429000362801", createdAt: new Date() },
    requester.id,
  );

  // 模板 Job：挂 org 名下（requesterId = orgId，ADR 0007），走正常写路径。
  const template = await repo.saveJob({
    requesterId: organization.id,
    title: "Bench template job",
    description: { text: "Garden tidy up, weeds and lawn edges.", lang: "en" },
    price: 5000,
    timeWindow: {
      start: new Date(BASE),
      end: new Date(BASE + 24 * 60 * 60 * 1000),
    },
    status: "cancelled",
    publishedAt: new Date(BASE),
  });

  // ---- ① 列清单：跳过 generated / identity / nextval 默认值的列 -------
  const { rows: columnRows } = await pool.query<{ column_name: string }>(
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
  const selectOf: Record<string, string> = {
    id: `'bench-' || $2::text || '-' || lpad(g::text, 6, '0')`,
    title: `'Bench ' || $2::text || ' job ' || lpad(g::text, 6, '0')`,
    requester_id: `$3`,
    // status 只用 JobStatus 里真实存在的值（open/grabbed/cancelled/
    // expired）：发单方列表把 Job 状态原样交给 StatusBadge，词典里没有的
    // 状态会 500（第一轮压测踩过：'completed' 不是 Job 状态）。
    status: `CASE WHEN g % 4 = 0 THEN 'open'
                   WHEN g % 4 = 1 THEN 'cancelled'
                   WHEN g % 4 = 2 THEN 'expired'
                   ELSE 'grabbed' END`,
    published_at: `$4::timestamptz + ($5 + g) * interval '1 minute'`,
    time_window_start: `$4::timestamptz + ($5 + g) * interval '1 minute'`,
    time_window_end: `$4::timestamptz + ($5 + g) * interval '1 minute' + interval '24 hours'`,
  };
  if (names.includes("submission_token")) {
    // 提交令牌带部分唯一索引：复制行不需要令牌，显式置空。
    selectOf.submission_token = "NULL";
  }
  const copyJobs = async (
    kind: string,
    count: number,
    requesterId: string,
    minuteOffset: number,
  ) =>
    pool.query(
      `INSERT INTO jobs (${names.map((name) => `"${name}"`).join(", ")})
       SELECT ${names.map((name) => selectOf[name] ?? name).join(", ")}
       FROM jobs, generate_series(1, ${count}) AS g
       WHERE jobs.id = $1`,
      [template.id, kind, requesterId, baseIso, minuteOffset],
    );
  // org 名下 5764 张 = 模板 + 5763 张复制；个人名下 52236 张。
  // published_at 逐条错开（#3089 的教训：全部同刻切页不定），org 批在
  // 基准后 1–5763 分钟，个人批从第 10000 分钟起；模板行最后挪到第 6000
  // 分钟，让它成为 org 批里最新的一张（第 1 页能看到）。
  await copyJobs("org", ORG_JOB_COUNT - 1, organization.id, 0);
  await copyJobs("personal", PERSONAL_JOB_COUNT, requester.id, 10_000);
  await pool.query(
    `UPDATE jobs SET published_at = $1::timestamptz + interval '6000 minutes'
     WHERE id = $2`,
    [baseIso, template.id],
  );

  // ---- ② Assignment 约 5 万条：12500 disputed（待处理 Dispute，不写
  // disputes 行）+ 25000 accepted（已验收终态，状态机里没有 'completed'）
  // + 12500 withdrawn（放弃）。id 按 md5 不落区间，三段的 job_id 区间
  // 不重叠。worker_id 用 md5 随机值：表上没有外键，不算到任何真实工人
  // 头上。
  await pool.query(
    `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at, disputed_at)
     SELECT md5('d:' || j.id), j.id, md5('dw:' || j.id), j.requester_id,
            'disputed', $1::timestamptz, $1::timestamptz
     FROM jobs j
     WHERE j.id >= 'bench-personal-000001'
       AND j.id <= 'bench-personal-' || lpad($2::text, 6, '0')`,
    [baseIso, DISPUTED_COUNT],
  );
  await pool.query(
    `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at, accepted_at, checked_in_at)
     SELECT md5('c:' || j.id), j.id, md5('cw:' || j.id), j.requester_id,
            'accepted', $1::timestamptz, $1::timestamptz, $1::timestamptz
     FROM jobs j
     WHERE j.id > 'bench-personal-' || lpad($2::text, 6, '0')
       AND j.id <= 'bench-personal-' || lpad($3::text, 6, '0')`,
    [baseIso, DISPUTED_COUNT, DISPUTED_COUNT + ACCEPTED_COUNT],
  );
  await pool.query(
    `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at, abandoned_at)
     SELECT md5('w:' || j.id), j.id, md5('ww:' || j.id), j.requester_id,
            'withdrawn', $1::timestamptz, $1::timestamptz
     FROM jobs j
     WHERE j.id > 'bench-personal-' || lpad($2::text, 6, '0')
       AND j.id <= 'bench-personal-' || lpad($3::text, 6, '0')`,
    [baseIso, DISPUTED_COUNT + ACCEPTED_COUNT, DISPUTED_COUNT + ACCEPTED_COUNT + 12_500],
  );

  // ---- ③ ledger_entries 约 20 万条：每张 accepted 单 8 条（从
  // REQUESTER 账户到 SECURED 账户的托管分录，金额 5000 分）。
  await pool.query(
    `INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo)
     SELECT md5('l:' || a.id || ':' || gs), $1::timestamptz,
            'REQUESTER:' || a.requester_id, 'SECURED:' || a.job_id,
            5000, a.job_id, 'Bench seed entry ' || gs
     FROM assignments a, generate_series(1, $3) AS gs
     WHERE a.status = 'accepted' AND a.requester_id = $2`,
    [baseIso, requester.id, LEDGER_ENTRIES_PER_JOB],
  );

  // ---- ④ 少量未结案的质保 Dispute（resolved_at 为空）：挂在 accepted
  // Assignment 上（表只要求外键存在），走 SQL 直写。
  const warranty = await pool.query<{ id: string }>(
    `INSERT INTO warranty_claims (id, assignment_id, job_id, requester_id, worker_id, description, status, raised_at)
     SELECT 'bench-wc-' || row_number() OVER (ORDER BY a.id),
            a.id, a.job_id, a.requester_id, a.worker_id,
            '{"text":"Bench warranty claim","lang":"en"}'::jsonb,
            'open', $1::timestamptz
     FROM assignments a
     WHERE a.status = 'accepted' AND a.requester_id = $2
     ORDER BY a.id
     LIMIT $3
     RETURNING id`,
    [baseIso, requester.id, WARRANTY_DISPUTE_COUNT],
  );
  for (const row of warranty.rows) {
    await pool.query(
      `INSERT INTO warranty_disputes (id, claim_id, assignment_id, job_id, raised_by, raised_at, statement)
       SELECT 'bench-wd-' || right(id, 1), id, assignment_id, job_id,
              'requester', $2::timestamptz,
              '{"text":"Bench warranty dispute","lang":"en"}'::jsonb
       FROM warranty_claims WHERE id = $1`,
      [row.id, baseIso],
    );
  }

  // ---- ⑤ 刷新统计信息：让计划器看到 5.8 万张 Job 的真实分布 ---------
  for (const table of [
    "jobs",
    "assignments",
    "ledger_entries",
    "users",
    "organizations",
    "organization_members",
    "warranty_claims",
    "warranty_disputes",
  ]) {
    await pool.query(`ANALYZE ${table}`);
  }

  const rowCounts = await pool.query<{ jobs: string; assignments: string; ledger: string }>(
    `SELECT
       (SELECT count(*) FROM jobs) AS jobs,
       (SELECT count(*) FROM assignments) AS assignments,
       (SELECT count(*) FROM ledger_entries) AS ledger`,
  );
  const counts = rowCounts.rows[0]!;
  console.log(
    `种子完成：jobs ${counts.jobs}、assignments ${counts.assignments}、ledger_entries ${counts.ledger}、` +
      `org 名下 ${ORG_JOB_COUNT}、待处理 Dispute ${DISPUTED_COUNT}、未结案质保 ${warranty.rows.length}`,
  );

  const requesterCookie = (
    await commitLogin(new Request("http://localhost/"), requester.id)
  ).split(";")[0]!;
  const operatorCookie = (
    await commitLogin(new Request("http://localhost/"), operator.id)
  ).split(";")[0]!;
  return { orgId: organization.id, requesterCookie, operatorCookie };
}

async function main(): Promise<number> {
  const poolMax = poolMaxFromEnv(process.env.PG_POOL_MAX);
  console.log(
    [
      "三个分页列表压测（#3628）：企业 Job 列表 / 发单方 Job 列表 / 运营 Dispute 列表",
      `机器：${os.platform()} ${os.arch()}（${os.cpus().length} 核）、Node ${process.version}`,
      `量级：jobs ${ORG_JOB_COUNT + PERSONAL_JOB_COUNT}（org ${ORG_JOB_COUNT} + 个人 ${PERSONAL_JOB_COUNT}）、` +
        `assignments ${DISPUTED_COUNT + ACCEPTED_COUNT + 12_500}、ledger_entries ${ACCEPTED_COUNT * LEDGER_ENTRIES_PER_JOB}、` +
        `待处理 Dispute ${DISPUTED_COUNT} + 质保 ${WARRANTY_DISPUTE_COUNT}`,
      `服务单进程、PG_POOL_MAX=${poolMax}`,
    ].join("\n"),
  );

  const adminUrl = process.env.E2E_DATABASE_URL || process.env.DATABASE_URL;
  if (!adminUrl) {
    console.error("缺少数据库连接串：设置 E2E_DATABASE_URL 或 DATABASE_URL");
    return 1;
  }
  // 主机护栏（#3913）：只连本机或沙箱里的库。必须在 new Client / connect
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
        await drop.query(`DROP DATABASE ${createdDb} WITH (FORCE)`);
        console.log(`已删除临时库：${createdDb}`);
      } catch (error) {
        console.error(`清理临时库失败：${String(error)}`);
      } finally {
        await drop.end().catch(() => {});
      }
    }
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

    pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool);
    if (createdDb === undefined) {
      await truncateAllTables(pool);
    }
    const repo = new PostgresRepository(pool);

    // 会话签发与服务端用同一把密钥、同一个库：先写进 process.env 再调
    // commitLogin（它走 getServerRepository 的单例池，结束统一关）。
    const sessionSecret = randomBytes(24).toString("hex");
    process.env.DATABASE_URL = databaseUrl;
    process.env.SESSION_SECRET = sessionSecret;

    const { orgId, requesterCookie, operatorCookie } = await seed({
      pool,
      repo,
    });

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
    console.log("生产构建完成，正在起服务进程……");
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
        // Stripe 必填项给测试假值；本压测只发 GET，走不到收款路径。
        STRIPE_SECRET_KEY: "sk_test_bench_fake",
        STRIPE_PUBLISHABLE_KEY: "pk_test_bench_fake",
        STRIPE_ALLOW_TEST_KEYS: "true",
        STRIPE_WEBHOOK_SECRET: "whsec_bench_fake",
        // PAYMENT_GATEWAY 是只给 Vitest 的替身开关，显式置空。
        PAYMENT_GATEWAY: "",
        // 银行账号加密密钥生产必填（#1380）。
        BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
        // 照片走真实 S3PhotoStore，指向本进程的桩。
        ...s3Env(s3Stub),
        PG_POOL_MAX: String(poolMax),
      }),
    );
    console.log(`生产服务就绪：http://127.0.0.1:${port}`);

    // keep-alive、socket 上限等于并发数：连接全部复用，计时不含建连。
    const agent = new Agent({
      keepAlive: true,
      maxSockets: 10,
      maxFreeSockets: 10,
    });

    const orgPath = `/requester/organizations/${orgId}/jobs`;
    const orgExpected = [
      "Organization jobs",
      `Page 1 of ${ORG_PAGES} · ${ORG_JOB_COUNT} total`,
      "Bench template job",
    ];
    const requesterExpected = [
      "My jobs",
      `Page 1 of ${REQUESTER_PAGES} · ${ORG_JOB_COUNT + PERSONAL_JOB_COUNT} total`,
    ];
    const disputesExpected = [
      `Page 1 of ${DISPUTE_PAGES} · ${DISPUTED_COUNT + WARRANTY_DISPUTE_COUNT} total`,
    ];

    // 预热：各页面先串行打两次，把 PG 缓存热起来再计时。
    console.log("\n预热（每个列表串行 2 次）……");
    for (const [path, cookie, expected] of [
      [orgPath, requesterCookie, orgExpected],
      ["/requester/jobs", requesterCookie, requesterExpected],
      ["/operator/disputes", operatorCookie, disputesExpected],
    ] as const) {
      for (let i = 0; i < 2; i++) {
        const result = await fetchPage(agent, port, path, cookie, expected);
        if (!result.ok) {
          console.warn(
            `预热 ${path} 有失败（${result.problem}），数字可能不代表正常路径`,
          );
        }
      }
    }

    let allOk = true;

    // ① 企业 Job 列表：单人串行 10 次 + 5 并发 60 次。
    const orgSerial = await fireSerialRound(
      agent,
      port,
      orgPath,
      requesterCookie,
      orgExpected,
    );
    printSummary("① 企业 Job 列表（单人串行 10 次）", orgSerial);
    allOk =
      printVerdict(
        "单人打开 < 1 秒",
        orgSerial.errors === 0 &&
          (percentile(orgSerial.samples, 100) ?? Infinity) < ORG_SERIAL_LIMIT_MS,
        `max ${(percentile(orgSerial.samples, 100) ?? 0).toFixed(0)} ms（阈值 ${ORG_SERIAL_LIMIT_MS} ms）、错误 ${orgSerial.errors}`,
      ) && allOk;
    if (orgSerial.errors > 0) {
      console.log(`服务端日志末尾：\n${serverLogTail(servers[0])}`);
    }
    const orgConcurrent = await fireConcurrentRound(
      agent,
      port,
      orgPath,
      requesterCookie,
      5,
      60,
      orgExpected,
    );
    printSummary("① 企业 Job 列表（5 并发 × 60 次）", orgConcurrent);
    allOk =
      printVerdict(
        "5 并发 60 次请求 0 失败",
        orgConcurrent.errors === 0,
        `错误 ${orgConcurrent.errors}（阈值 0）`,
      ) && allOk;

    // ② 发单方 Job 列表：10 并发 60 次。
    const requesterRound = await fireConcurrentRound(
      agent,
      port,
      "/requester/jobs",
      requesterCookie,
      10,
      60,
      requesterExpected,
    );
    printSummary("② 发单方 Job 列表（10 并发 × 60 次）", requesterRound);
    allOk =
      printVerdict(
        "10 并发 p95 < 1 秒",
        requesterRound.errors === 0 &&
          (percentile(requesterRound.samples, 95) ?? Infinity) <
            REQUESTER_P95_LIMIT_MS,
        `p95 ${(percentile(requesterRound.samples, 95) ?? 0).toFixed(0)} ms（阈值 ${REQUESTER_P95_LIMIT_MS} ms）、错误 ${requesterRound.errors}`,
      ) && allOk;

    // ③ 运营 Dispute 列表：finance 档 Operator，10 并发 60 次。
    const disputesRound = await fireConcurrentRound(
      agent,
      port,
      "/operator/disputes",
      operatorCookie,
      10,
      60,
      disputesExpected,
    );
    printSummary("③ 运营 Dispute 列表（10 并发 × 60 次）", disputesRound);
    allOk =
      printVerdict(
        "10 并发 p95 < 2 秒",
        disputesRound.errors === 0 &&
          (percentile(disputesRound.samples, 95) ?? Infinity) <
            DISPUTES_P95_LIMIT_MS,
        `p95 ${(percentile(disputesRound.samples, 95) ?? 0).toFixed(0)} ms（阈值 ${DISPUTES_P95_LIMIT_MS} ms）、错误 ${disputesRound.errors}`,
      ) && allOk;

    void agent.destroy();
    return allOk ? 0 : 1;
  } catch (error) {
    console.error(String(error));
    return 1;
  } finally {
    await cleanup();
  }
}

// 直接运行才执行压测：import 本文件拿纯函数时不能顺带起服务、建库。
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
