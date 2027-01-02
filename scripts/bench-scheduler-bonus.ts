// 调度空闲轮与奖金候选页压测（#3622，#3615 拆 6 的复测工具）：在独立的
// 临时库里按第八轮量级造数，测两项——
//   ① 调度空闲一轮：advanceToNow() 连跑 N 轮（默认 5），打印每轮耗时与
//      中位数。目标：中位数 < 1 秒（#3618–#3621 把到期规则全部改成窄读
//      后的复测数字）。
//   ② 奖金候选页：loadBonusCandidates 用默认连接池（DEFAULT_POOL_MAX，
//      不设 PG_POOL_MAX）并发 N 次（默认 60），打印 p50 / p95 / 最大值 /
//      错误数。目标：p95 < 2 秒、0 错误（#3620、#3621 拆 5 的窄读与批量
//      读之后）。错误单独计数，p50 / p95 只统计成功的调用（同 #3299 的
//      教训：500 不能当作「很快」）。并发之前那次串行预检带逐方法计时：
//      数据源（repo / disputes / marketplace）每个方法的调用次数与累计
//      耗时，按耗时降序（#3860，#3789 拆 1）；后面的子议题拿它逐条对照。
//
// 造数口径（第八轮量级，#3615 正文）：jobs 约 5.8 万（约 2900 张 open，
// 其余按 g 散列分给 expired / cancelled / grabbed 三种历史状态）、
// assignments 约 5 万（完成单一单一条 accepted + 3000 张历史单各叠 10 条
// withdrawn 放弃）、ledger_entries 约 20 万（按单生命周期铺：完成单 5 条、
// expired / cancelled 单 3 条，GUARANTEE 出资退款占完成单的 1/3、其中
// 1/90 落在候选月份——奖金数据若全不落在候选月份、不带 GUARANTEE 分录，
// 窄读结果永远是空的、测不出耗时；当月赔付又会让 Worker 落选，比例
// 太高候选就只剩个位数）。100 个 Requester、400 个 Worker 轮流
// 拥有单；约 1/3 的 accepted Assignment 落在候选月份（每个 Worker 约
// 15 条，是名单的真实候选量）。
//
// 「完成单」的领域口径：JobStatus 没有 completed——Requester 验收后 Job
// 停在 grabbed，履约看 Assignment；AssignmentStatus 里表示完成的是
// accepted（monthFactsOf 只认 accepted + acceptedAt）。accepted 行补齐
// 真实验收路径会写的列：checked_in_at、evidence（jsonb，含 submittedAt）、
// accepted_at、acceptance_method，时刻依次递增。造数之后、并发压测之前
// 先串行调一次 loadBonusCandidates，候选为 0 行直接抛错退出（防空过：
// 候选名单空了，getReliabilities 那条路径就没跑到，数字不可信）。
//
// 「空闲」的保证（测到的是窄读耗时，不是过期 / 推送 / 对账的写）：
//   - open 单的 Time Window 放在 now() + 3 天（不过期）；
//   - 全部 open 单预先写好 new_job_pushed_at（推送规则查不到待推单）；
//   - open 单的开放阶段行预先写好 favorite_pushed_at / priority_pushed_at
//     （推送规则查不到未推边界）；
//   - 不造 pendingPayment 单（对账规则查不到待对账单）；
//   - 不造自动抢单规则（规则入口直接返回）与可推送的 Worker 用户。
//
// 时刻口径：历史数据锚在固定基准 HISTORY_BASE（编号固定，多次运行
// 可比）；open 单的 Time Window、开放阶段边界与候选月份的数据必须相对
// 真实时钟 / 真实候选月份——可见性与月份筛选拿真实时钟比较，固定时刻
// 会失效（同 bench-worker-jobs seedRealistic ⑤ 的教训）。
//
// 数据库照 e2e/run.ts：用 DATABASE_URL（或 E2E_DATABASE_URL）的管理连接
// CREATE DATABASE 一个临时库，结束 DROP（WITH (FORCE)）；角色没有
// CREATEDB（42501）时退回复用当前库并清空全部业务表（护栏
// scripts/e2e-guard.ts，只在沙箱的每票测试库里放行）。连库之前先过主机护栏
// （scripts/bench-db-guard.ts，#3913）：连接串的主机不是本机或沙箱里的数据
// 库服务时，打印原因、退出码 1，不建连接。不用 seed()：它在
// 生产环境抛错且不建 Job。
//
// 造数照 bench-worker-jobs 的 seedRealistic：先走正常发布路径种一张模板
// Job（publishJob + confirmJobPayment，PAYMENT_GATEWAY=fake 时网关是
// Fake——本脚本不 import core/fakes，替身由 marketplace.server 按 env 选），
// 再按 information_schema 的列清单 INSERT … SELECT 复制；账本直接
// INSERT … SELECT（append-only 触发器只挡 UPDATE / DELETE，INSERT 放行）。
//
// 本进程的 env（照 bench-worker-jobs 的服务端子进程口径）：AWS_SMS_* 假
// 凭据、S3_* 指向本进程起的 S3 桩、PAYMENT_GATEWAY=fake；不想要的变量
// （STRIPE_*、SMS_ALLOWLIST）显式置空串——值为 undefined 时会去读宿主机
// 的 .env。不设 PG_POOL_MAX：奖金候选页要用默认池上限（DEFAULT_POOL_MAX
// = 10）测并发。调度直接调 getServerMarketplace().advanceToNow()，不走
// app/scheduler-cli.ts（它在启动时 assertExternalServices，会去连外部
// 服务）。结束 closeServerRepository() 关掉单例池再 DROP 临时库。
//
// 用法：npm run bench:scheduler-bonus [-- --rounds 5 --concurrency 60]
// 目标没达标时退出码 1（按 #3622 验收标准 2：实测数字写进 #3615 评论、
// 另开后续议题，不在本票改业务代码）。数字只打印，结果文件不提交；本
// 脚本不进 CI。
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { DrizzleQueryError } from "drizzle-orm";
import { Client, Pool } from "pg";

import { defaultBonusMonth } from "../app/core/bonus-candidates";
import {
  getServerDisputes,
  getServerMarketplace,
} from "../app/core/marketplace.server";
import { formatErrorForLog } from "../app/db/db-error-log";
import { runMigrations } from "../app/db/migrate";
import {
  closeServerRepository,
  getServerPool,
  getServerRepository,
} from "../app/db/repository.server";
import { nzLocalToUtc } from "../app/i18n/nz-time";
import { loadBonusCandidates } from "../app/operator/bonus-candidates.server";
import { benchDbHostDenied } from "./bench-db-guard";
import { percentile, summarize, type RoundSummary } from "./bench-worker-jobs";
import { createSignalHandler, once } from "./e2e-cleanup";
import {
  reuseDbAllowed,
  reuseDbDeniedReason,
  sandboxReuseValue,
} from "./e2e-guard";
import { s3Env, startS3Stub, type S3Stub } from "./s3-stub";
import { isPgErrorCode, truncateAllTables } from "./reuse-db";

/** 复制的 Job 行数：加模板行约 5.8 万张（g % 20 = 0 → 约 2900 open）。 */
const JOB_COPY_COUNT = 57_999;

/** Requester 轮换池（含 repo 建的模板 Requester）。 */
const REQUESTER_COUNT = 100;

/** Worker 轮换池（含 repo 建的那名 Worker）：奖金候选的真实人数口径。 */
const WORKER_COUNT = 400;

/** 叠放弃行的历史单数 × 每单 10 条 withdrawn ≈ 3 万条。 */
const WITHDRAWN_JOBS = 3_000;
const WITHDRAWN_PER_JOB = 10;

// 账本按单生命周期铺（≈ 20 万条）：完成单（Job grabbed + Assignment
// accepted）5 条（托管进账、支付手续费、验收转应付、Service Fee、打款），
// expired / cancelled 单 3 条（托管进账、支付手续费、全额退款），GUARANTEE
// 出资退款只占完成单的 1/3、其中 1/90 落在候选月份——奖金页窄读与 GUARANTEE
// 退款分录按月窄读（#3863）的读入量都按真实比例来，不人为加压。

/** 历史数据的固定基准时刻（同 bench-worker-jobs 的 REALISTIC_BASE）。 */
const HISTORY_BASE = new Date("2026-06-01T00:00:00.000Z");

/** 阅读目标（#3622 验收标准 2）：空闲一轮中位数 < 1 秒、p95 < 2 秒、0 错误。 */
const SCHEDULER_MEDIAN_TARGET_MS = 1_000;
const BONUS_P95_TARGET_MS = 2_000;

export interface BenchArgs {
  rounds: number;
  concurrency: number;
}

/** 只认十进制正整数字面量：无符号、无空白、无小数点、无前导零。 */
function positiveIntFlag(flag: string, raw: string): number {
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`参数 ${flag} 要正整数，收到 ${JSON.stringify(raw)}`);
  }
  return Number(raw);
}

/** 解析命令行参数：--rounds（默认 5）、--concurrency（默认 60）。 */
export function parseBenchArgs(argv: readonly string[]): BenchArgs {
  let rounds = 5;
  let concurrency = 60;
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
      case "--rounds":
        rounds = positiveIntFlag(flag, take());
        break;
      case "--concurrency":
        concurrency = positiveIntFlag(flag, take());
        break;
      default:
        throw new Error(`未知参数 ${flag}（支持 --rounds / --concurrency）`);
    }
  }
  return { rounds, concurrency };
}

/** 目标核对结果：pass 为 false 时 problems 逐条说明差多少。 */
export interface BenchVerdict {
  pass: boolean;
  problems: string[];
}

/**
 * 对照 #3622 的目标核对两项实测：空闲一轮中位数 < 1 秒、奖金候选页
 * p95 < 2 秒且 0 错误。纯函数，单测锁边界（正好等于目标值算不达标）。
 */
export function evaluateTargets(
  schedulerMedianMs: number | undefined,
  bonus: RoundSummary,
): BenchVerdict {
  const problems: string[] = [];
  if (schedulerMedianMs === undefined) {
    problems.push("调度空闲一轮没有样本（--rounds 至少 1）");
  } else if (schedulerMedianMs >= SCHEDULER_MEDIAN_TARGET_MS) {
    problems.push(
      `调度空闲一轮中位数 ${schedulerMedianMs.toFixed(0)}ms，未达到 < ${SCHEDULER_MEDIAN_TARGET_MS}ms`,
    );
  }
  if (bonus.p95 === undefined) {
    problems.push("奖金候选页没有成功样本，算不出 p95");
  } else if (bonus.p95 >= BONUS_P95_TARGET_MS) {
    problems.push(
      `奖金候选页 p95 ${bonus.p95.toFixed(0)}ms，未达到 < ${BONUS_P95_TARGET_MS}ms`,
    );
  }
  if (bonus.errors !== 0) {
    problems.push(`奖金候选页有 ${bonus.errors} 次错误，要求 0 错误`);
  }
  return { pass: problems.length === 0, problems };
}

/**
 * 防空过（review 意见 1）：造数之后先串行跑一次奖金候选页，候选 0 行就
 * 抛错中止——候选名单为空时 getReliabilities([]) 不查库，测出来的耗时
 * 不代表真实路径，不能打印「达标 / 未达标」。
 */
export function assertBonusCandidatesPresent(rowCount: number): void {
  if (rowCount <= 0) {
    throw new Error(
      "奖金候选名单为 0 行：造数没让任何 Worker 成为候选，奖金页的耗时测不到 getReliabilities 那条路径，压测中止",
    );
  }
}

/** 一个数据源方法在串行预检里的调用次数与累计耗时（ms）。 */
export interface MethodTiming {
  readonly source: string;
  readonly method: string;
  calls: number;
  ms: number;
}

function addMethodTiming(
  stats: MethodTiming[],
  source: string,
  method: string,
  ms: number,
): void {
  const found = stats.find(
    (entry) => entry.source === source && entry.method === method,
  );
  if (found === undefined) {
    stats.push({ source, method, calls: 1, ms });
    return;
  }
  found.calls += 1;
  found.ms += ms;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

/**
 * 逐方法计时代理（#3860，#3789 拆 1）：包住 loadBonusCandidates 的数据源
 * （repo / disputes / marketplace），按「数据源.方法」把每次调用从进到
 * promise 落定的耗时（含连接池排队、数据库执行与网络）累加进 stats，
 * 失败的那次也计时；只记 loadBonusCandidates 直接调的那一层，方法内部
 * 再查库算在它自己头上。写法照 app/test/counting-proxy.ts 的
 * countingProxy，但不能 import：本脚本是 scripts/ 的正式代码，不引用
 * app/test/ 与 core/fakes（app/no-fakes-in-production.test.ts）。只认函数
 * 类型的属性，别的属性原样读；方法一律以原对象为 this 调用（this 不是
 * 代理，私有字段照常可用），同步方法照常同步返回。now 可注入，单测用
 * 假时钟。
 */
export function timingProxy<T extends object>(
  source: string,
  target: T,
  stats: MethodTiming[],
  // 默认时钟写成箭头函数：直接传 performance.now 会脱离 performance 调
  // 用，Node 抛 ERR_INVALID_THIS（真跑时踩到过，单测另有一条不注入时钟）。
  now: () => number = () => performance.now(),
): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver) as unknown;
      if (typeof value !== "function") {
        return value;
      }
      const method = String(property);
      return (...args: unknown[]) => {
        const started = now();
        const done = () => addMethodTiming(stats, source, method, now() - started);
        let result: unknown;
        try {
          result = (value as (...args: unknown[]) => unknown).apply(object, args);
          if (!isPromiseLike(result)) {
            done();
            return result;
          }
        } catch (error) {
          done();
          throw error;
        }
        return result.then(
          (value: unknown) => {
            done();
            return value;
          },
          (error: unknown) => {
            done();
            throw error;
          },
        );
      };
    },
  });
}

/**
 * 逐方法计时表：每行一个「数据源.方法」，调用次数与累计耗时（一位
 * 小数），按累计耗时降序——耗时相同按「数据源.方法」排，输出稳定。
 */
export function formatMethodTimings(stats: readonly MethodTiming[]): string {
  return [...stats]
    .sort(
      (a, b) =>
        b.ms - a.ms ||
        `${a.source}.${a.method}`.localeCompare(`${b.source}.${b.method}`),
    )
    .map(
      (entry) =>
        `  ${entry.source}.${entry.method}：${entry.calls} 次，累计 ${entry.ms.toFixed(1)}ms`,
    )
    .join("\n");
}

/** 数据库连接串里的库名（与 bench-worker-jobs、e2e/run.ts 同式）。 */
function databaseNameFromUrl(url: string): string {
  return new URL(url).pathname.replace(/^\//, "");
}

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/**
 * 首个错误的报告（review 意见 2，#3622 验收标准 2「有 500 时记下日志
 * 栈帧」）：走服务端日志同一个格式化 formatErrorForLog（#3621：
 * DrizzleQueryError 只出 SQL 模板 + 脱敏 cause + 栈帧，不带查询参数）。
 * 非 Drizzle 错误的 formatErrorForLog 不展开 cause，这里补一行原因链
 * （每段同样截掉 `\nparams:` 之后的内容）。
 */
export function firstErrorReport(error: unknown): string {
  const log = formatErrorForLog(error);
  if (error instanceof DrizzleQueryError || !(error instanceof Error)) {
    return log;
  }
  const causes: string[] = [];
  let cause: unknown = error.cause;
  while (cause !== undefined && cause !== null) {
    const text = cause instanceof Error ? cause.message : `非 Error 值（${typeof cause}）`;
    const at = text.indexOf("\nparams:");
    causes.push(at >= 0 ? text.slice(0, at) : text);
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return causes.length === 0 ? log : `${log}\n原因链：${causes.join(" ← ")}`;
}

/** 候选月份的 [from, to)（NZ 本地半开区间，与 loadBonusCandidates 同口径）。 */
function bonusMonthWindow(now: Date): { from: Date; to: Date; key: string } {
  const key = defaultBonusMonth(now);
  const from = nzLocalToUtc(`${key}-01`, "00:00");
  if (from === null) {
    throw new Error(`候选月份 ${key} 解析不出 NZ 本地月首，造数中止`);
  }
  // 月份键的下一个月（12 月进次年 1 月）：Date.UTC 的月份溢出自动进位。
  const year = Number(key.slice(0, 4));
  const month = Number(key.slice(5, 7));
  const next = new Date(Date.UTC(year, month, 1));
  const nextKey = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}`;
  const to = nzLocalToUtc(`${nextKey}-01`, "00:00");
  if (to === null) {
    throw new Error(`候选月份 ${key} 的下一个月解析不出 NZ 本地月首，造数中止`);
  }
  return { from, to, key };
}

/**
 * 第八轮量级造数。先 repo 建模板 Requester / Worker（正常注册路径），
 * 再 SQL 复制出其余用户；模板 Job 走 publishJob + confirmJobPayment
 * （Fake 网关，形状与生产一致、job_payments 已引用它），其余 Job 按
 * information_schema 列清单 INSERT … SELECT 复制；Assignment 与
 * ledger_entries 直接 INSERT … SELECT（append-only 触发器只挡改删）。
 */
async function seed(): Promise<void> {
  const pool = getServerPool();
  const repo = getServerRepository();

  // ---- ① 模板用户 + 复制 --------------------------------------------
  const requester = await repo.createUser({
    phone: "+64210000001",
    role: "requester",
  });
  await repo.createUser({ phone: "+64210000002", role: "worker" });
  await pool.query(
    `INSERT INTO users (id, phone, role, display_name, created_at)
     SELECT 'bench-req-' || gs,
            'bench-phone-r-' || gs,
            'requester',
            'Bench Requester ' || gs,
            $1::timestamptz
     FROM generate_series(1, $2) AS gs`,
    [HISTORY_BASE, REQUESTER_COUNT - 1],
  );
  await pool.query(
    `INSERT INTO users (id, phone, role, display_name, created_at)
     SELECT 'bench-wkr-' || gs,
            'bench-phone-w-' || gs,
            'worker',
            'Bench Worker ' || gs,
            $1::timestamptz
     FROM generate_series(1, $2) AS gs`,
    [HISTORY_BASE, WORKER_COUNT - 1],
  );

  // ---- ② 模板 Job：正常发布 + 确认支付（形状与生产一致）--------------
  const marketplace = getServerMarketplace();
  const now0 = Date.now();
  const template = await marketplace.publishJob({
    requesterId: requester.id,
    title: "Bench scheduler bonus job 00000",
    description: { text: "Garden tidy up, weeds and lawn edges.", lang: "en" },
    price: 12_000,
    categoryId: "gardening",
    timeWindow: {
      start: new Date(now0 + 3 * 24 * 60 * 60 * 1000),
      end: new Date(now0 + 4 * 24 * 60 * 60 * 1000),
    },
    address: {
      street: "12 Bench Lane",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      postcode: "1062",
    },
  });
  await marketplace.confirmJobPayment(template.id);

  // 模板行固定编号字段：open、Time Window 在未来、已推送（复制行继承）。
  // Time Window 必须相对真实 now()，固定基准会真的过期。
  await pool.query(
    `UPDATE jobs
     SET status = 'open',
         published_at = $1::timestamptz,
         time_window_start = now() + interval '3 days',
         time_window_end = now() + interval '4 days',
         new_job_pushed_at = $1::timestamptz
     WHERE id = $2`,
    [HISTORY_BASE, template.id],
  );
  // 支付确认写的开放阶段行补上已推标记（否则模板单是唯一的待推边界）。
  await pool.query(
    `UPDATE job_open_phases
     SET favorite_pushed_at = $1::timestamptz, priority_pushed_at = $1::timestamptz
     WHERE job_id = $2`,
    [HISTORY_BASE, template.id],
  );

  // ---- ③ 复制 Job：列清单跳过 generated / identity / nextval 列 ------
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
  // 状态分布：g % 20 = 0 → open（约 2900 张），其余轮转
  // expired / cancelled / grabbed（各约 1.84 万；grabbed 是验收完成后
  // Job 停留的状态，JobStatus 没有 completed，履约看 Assignment）。
  // 时刻：published_at 固定基准递减；历史单的 Time Window 一年内错开；
  // open 单的 Time Window 相对真实 now()（放在未来，过期规则无事可做）。
  const selectOf: Record<string, string> = {
    id: `'bench-' || lpad(g::text, 5, '0')`,
    title: `title || ' #' || g`,
    status: `CASE WHEN g % 20 = 0 THEN 'open'
                  WHEN g % 3 = 0 THEN 'expired'
                  WHEN g % 3 = 1 THEN 'cancelled'
                  ELSE 'grabbed' END`,
    published_at: `$1::timestamptz - g * interval '1 minute'`,
    time_window_start: `CASE WHEN g % 20 = 0 THEN now() + interval '3 days'
                             ELSE $1::timestamptz - (g % 525600) * interval '1 minute' END`,
    time_window_end: `CASE WHEN g % 20 = 0 THEN now() + interval '4 days'
                           ELSE $1::timestamptz - (g % 525600) * interval '1 minute' + interval '24 hours' END`,
  };
  if (names.includes("submission_token")) {
    // 提交令牌带部分唯一索引：复制行不需要令牌，显式置空免得撞唯一。
    selectOf.submission_token = "NULL";
  }
  await pool.query(
    `INSERT INTO jobs (${names.map((name) => `"${name}"`).join(", ")})
     SELECT ${names.map((name) => selectOf[name] ?? name).join(", ")}
     FROM jobs, generate_series(1, ${JOB_COPY_COUNT}) AS g
     WHERE jobs.id = $2`,
    [HISTORY_BASE, template.id],
  );

  // Requester 轮换：100 个 Requester 轮流拥有全部复制行（模板行显式归
  // repo 建的那位）。id 固定，两次运行分到同一批。
  await pool.query(
    `UPDATE jobs
     SET requester_id = 'bench-req-' || (1 + abs(hashtext(id)::bigint) % $1)
     WHERE id LIKE 'bench-%'`,
    [REQUESTER_COUNT - 1],
  );

  // ---- ④ open 单的开放阶段行：边界在未来、已推标记齐全（空闲）-------
  await pool.query(
    `INSERT INTO job_open_phases (job_id, favorite_until, priority_until, starts_at, favorite_pushed_at, priority_pushed_at)
     SELECT id, now() + interval '1 day', now() + interval '2 days', now() - interval '1 hour',
            $1::timestamptz, $1::timestamptz
     FROM jobs
     WHERE status = 'open' AND id LIKE 'bench-%' AND id <> $2`,
    [HISTORY_BASE, template.id],
  );

  // ---- ⑤ 候选月份窗口（与 loadBonusCandidates 同一口径）--------------
  const now = new Date();
  const { from, to, key } = bonusMonthWindow(now);
  const monthHours = Math.max(
    1,
    Math.floor((to.getTime() - from.getTime()) / (60 * 60 * 1000)),
  );

  // ---- ⑥ Assignment：完成单一单一条 accepted + withdrawn 叠放弃 -----
  // 约 1/3 的完成单落在候选月份（散列抽取），其余一年内错开；
  // Worker 按 job id 散列轮换（400 人都有月份完成单，是名单的真实候选量）。
  // accepted 行照真实验收路径补齐列（assignmentFromRow 读出合法的
  // accepted 行）：grabbed_at < checked_in_at < evidence.submittedAt <
  // accepted_at，acceptance_method 为 manual。accepted_at 锚在月份内
  // [from, to)，其余时刻往前推，免得月末最后一小时溢出到下个月。
  const acceptedAtExpr =
    `CASE WHEN abs(hashtext(j.id || 'm')::bigint) % 3 = 0 ` +
    `THEN $2::timestamptz + (abs(hashtext(j.id)::bigint) % $3) * interval '1 hour' ` +
    `ELSE $4::timestamptz - (abs(hashtext(j.id)::bigint) % 365) * interval '1 day' END`;
  await pool.query(
    `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at, checked_in_at, evidence, accepted_at, acceptance_method)
     SELECT 'bench-a-' || j.id,
            j.id,
            'bench-wkr-' || (1 + abs(hashtext(j.id || 'w')::bigint) % $1),
            j.requester_id,
            'accepted',
            (${acceptedAtExpr}) - interval '1 hour',
            (${acceptedAtExpr}) - interval '30 minutes',
            jsonb_build_object(
              'photoRefs', jsonb_build_array('bench-evidence-' || j.id),
              'note', jsonb_build_object('text', 'Done, all tidy.', 'lang', 'en'),
              'submittedAt', to_jsonb((${acceptedAtExpr}) - interval '15 minutes')
            ),
            ${acceptedAtExpr},
            'manual'
     FROM jobs j
     WHERE j.status = 'grabbed' AND j.id LIKE 'bench-%'`,
    [WORKER_COUNT - 1, from, monthHours, HISTORY_BASE],
  );
  // 放弃行：3000 张 expired / cancelled 历史单各叠 10 条 withdrawn。
  // withdrawn 行带 abandoned_at，不受在岗唯一索引
  // （WHERE abandoned_at IS NULL AND no_show_at IS NULL）约束。
  await pool.query(
    `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at, abandoned_at)
     SELECT 'bench-b-' || j.id || ':' || gs,
            j.id,
            'bench-wkr-' || (1 + abs(hashtext(j.id || ':' || gs || 'w')::bigint) % $1),
            j.requester_id,
            'withdrawn',
            $2::timestamptz - interval '30 days',
            $2::timestamptz - interval '29 days'
     FROM (
       SELECT id, requester_id FROM jobs
       WHERE status IN ('expired', 'cancelled') AND id LIKE 'bench-%'
       ORDER BY id LIMIT $3
     ) j,
     generate_series(1, $4) AS gs`,
    [WORKER_COUNT - 1, HISTORY_BASE, WITHDRAWN_JOBS, WITHDRAWN_PER_JOB],
  );

  // ---- ⑦ 账本：按单生命周期铺，合计约 20 万条 -------------------------
  // append-only 触发器只挡 UPDATE / DELETE，INSERT … SELECT 放行；
  // seq 是 bigserial 默认值，不进列清单、按插入顺序生成。
  // 完成单 = Job grabbed 且带 accepted Assignment（复制出的 grabbed 单
  // 全是完成单，⑥ 一单一条 accepted）。
  const completed = await pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM assignments
     WHERE status = 'accepted' AND id LIKE 'bench-a-%'`,
  );
  const completedCount = Number(completed.rows[0]?.n ?? 0);
  if (completedCount === 0) {
    throw new Error("复制出的完成单（accepted Assignment）为 0，账本造数中止");
  }
  const workerExpr = `'bench-wkr-' || (1 + abs(hashtext(j.id || 'w')::bigint) % ${WORKER_COUNT - 1})`;
  const monthAtExpr = `$1::timestamptz + (abs(hashtext(j.id)::bigint) % $3) * interval '1 hour'`;
  const historyAtExpr = `$2::timestamptz - (abs(hashtext(j.id)::bigint) % 365) * interval '1 day'`;
  const completedJobs = `FROM jobs j WHERE j.status = 'grabbed' AND j.id LIKE 'bench-%'`;
  const terminatedJobs = `FROM jobs j WHERE j.status IN ('expired', 'cancelled') AND j.id LIKE 'bench-%'`;
  // 只用历史时刻、不带月份参数：参数清单收窄到 $1，免得 pg 推不出
  // 未引用参数的类型（42P18）。
  const historyAtOnly = `$1::timestamptz - (abs(hashtext(j.id)::bigint) % 365) * interval '1 day'`;
  // 时刻与 Assignment 对齐：1/3 的完成单落在候选月份——月份内的
  // 单连着自己的分录一起被奖金窄读带出来，其余分录在一年内错开。
  const completedAt =
    `CASE WHEN abs(hashtext(j.id || 'm')::bigint) % 3 = 0 ` +
    `THEN ${monthAtExpr} ELSE ${historyAtExpr} END`;
  // 完成单 5 条：托管进账、支付手续费（ADR 0033 的 PAYMENT_FEE）、
  // 验收转应付、Service Fee、打款。
  const completedEntries: Array<[string, string, number, string, string]> = [
    ["'REQUESTER:' || j.requester_id", "'SECURED:' || j.id", 12000, "j.id", "bench secured in"],
    ["'SECURED:' || j.id", "'PAYMENT_FEE'", 360, "j.id", "bench payment fee"],
    ["'SECURED:' || j.id", "'PAYABLE:' || " + workerExpr, 12000, "j.id", "bench payable on acceptance"],
    ["'SECURED:' || j.id", "'FEE'", 1200, "j.id", "bench service fee"],
    ["'PAYABLE:' || " + workerExpr, "'PAIDOUT:' || " + workerExpr, 10800, "NULL", "bench payout"],
  ];
  for (const [i, [fromAccount, toAccount, amount, jobId, memo]] of completedEntries.entries()) {
    await pool.query(
      `INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo)
       SELECT 'bench-c${i}-' || j.id, ${completedAt},
              ${fromAccount}, ${toAccount}, ${amount}, ${jobId}, '${memo}'
       ${completedJobs}`,
      [from, HISTORY_BASE, monthHours],
    );
  }
  // expired / cancelled 单 3 条：托管进账、支付手续费、全额退款，全在历史。
  await pool.query(
    `INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo)
     SELECT 'bench-t0-' || j.id, ${historyAtOnly},
            'REQUESTER:' || j.requester_id, 'SECURED:' || j.id,
            12000, j.id, 'bench secured in'
     ${terminatedJobs}`,
    [HISTORY_BASE],
  );
  await pool.query(
    `INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo)
     SELECT 'bench-t1-' || j.id, ${historyAtOnly},
            'SECURED:' || j.id, 'PAYMENT_FEE',
            360, j.id, 'bench payment fee'
     ${terminatedJobs}`,
    [HISTORY_BASE],
  );
  await pool.query(
    `INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo)
     SELECT 'bench-t2-' || j.id, ${historyAtOnly},
            'SECURED:' || j.id, 'REQUESTER:' || j.requester_id,
            12000, j.id, 'bench expiry refund'
     ${terminatedJobs}`,
    [HISTORY_BASE],
  );
  // GUARANTEE 出资退款（奖金页按月窄读 listGuaranteeRefundEntriesBetween
  // 沿 from 账户索引要过的条目数，#3863）：完成单的 1/3。只有月份内
  // 完成单里约 1/30 的赔付记在候选月份（喂进奖金窄读的 jobIds），其余
  // 记在历史：当月 GUARANTEE 赔付会让该单的 Worker 落选（条件 4），
  // 月份内 1/3 都赔的话 400 人几乎全被排除、候选只剩个位数，
  // getReliabilities 测不到真实候选量。
  const guaranteeAt =
    `CASE WHEN abs(hashtext(j.id || 'm')::bigint) % 3 = 0 ` +
    `AND abs(hashtext(j.id || 'g')::bigint) % 30 = 0 ` +
    `THEN ${monthAtExpr} ELSE ${historyAtExpr} END`;
  await pool.query(
    `INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo)
     SELECT 'bench-g-' || j.id, ${guaranteeAt},
            'GUARANTEE', 'REQUESTER:' || j.requester_id,
            500, j.id, 'bench guarantee refund'
     ${completedJobs}
       AND abs(hashtext(j.id || 'g')::bigint) % 3 = 0`,
    [from, HISTORY_BASE, monthHours],
  );
  const ledgerCount = await pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM ledger_entries`,
  );
  const guaranteeCount = await pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM ledger_entries WHERE from_account = 'GUARANTEE'`,
  );

  // ---- ⑧ 刷新统计信息：让计划器看到第八轮量级的真实分布 --------------
  for (const table of ["jobs", "assignments", "ledger_entries", "users", "job_open_phases"]) {
    await pool.query(`ANALYZE ${table}`);
  }
  console.log(
    `造数完成：候选月份 ${key}，jobs ≈ ${JOB_COPY_COUNT + 1}、assignments ≈ ${completedCount + WITHDRAWN_JOBS * WITHDRAWN_PER_JOB}、ledger_entries = ${Number(ledgerCount.rows[0]?.n ?? 0)}（GUARANTEE ${Number(guaranteeCount.rows[0]?.n ?? 0)} 条）`,
  );
}

async function main(): Promise<number> {
  const args = parseBenchArgs(process.argv.slice(2));

  console.log(
    [
      `调度空闲轮 + 奖金候选页压测（#3622）：jobs ≈ ${(JOB_COPY_COUNT + 1).toLocaleString()}（open ≈ ${Math.floor(JOB_COPY_COUNT / 20).toLocaleString()}）、assignments ≈ 5 万、ledger_entries ≈ 20 万`,
      `advanceToNow 连跑 ${args.rounds} 轮；奖金候选页默认连接池并发 ${args.concurrency} 次`,
      `机器：${process.platform} ${process.arch}、Node ${process.version}`,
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
  let s3Stub: S3Stub | undefined;
  const cleanup = once(async () => {
    // 复用库时把压测种的数据清掉：这是共享的测试库，留下的几万行会混进
    // 后面的测试。临时库直接 DROP，不用清。
    if (createdDb === undefined) {
      await truncateAllTables(getServerPool()).catch((error: unknown) => {
        console.error(`清理压测数据失败：${String(error)}`);
      });
    }
    // 本进程的单例池（seeding 与两个被测入口共用），先于 DROP 关掉。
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
        await drop.end();
      }
    }
    await s3Stub?.close().catch((error: unknown) => {
      console.error(`关闭 S3 桩失败：${String(error)}`);
    });
  });
  const onSignal = createSignalHandler(cleanup, (code) => process.exit(code));
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    // 桩最先起：marketplace 组装（照片存储）与发布都要指向它。
    s3Stub = await startS3Stub();

    // 本进程 env：先设 DATABASE_URL（getDatabaseUrl 不再去读宿主机 .env），
    // 再给 marketplace 组装要的假凭据；不想要的变量显式置空串，防 .env
    // 补缺。PG_POOL_MAX 不设：奖金候选页按默认池上限（DEFAULT_POOL_MAX）测。
    process.env.DATABASE_URL = databaseUrl;
    process.env.PAYMENT_GATEWAY = "fake";
    process.env.AWS_SMS_REGION = "ap-southeast-2";
    process.env.AWS_SMS_ACCESS_KEY_ID = "bench-fake";
    process.env.AWS_SMS_SECRET_ACCESS_KEY = "bench-fake-secret";
    process.env.AWS_SMS_ORIGINATION_IDENTITY = "bench-fake-pool";
    process.env.SMS_ALLOWLIST = "";
    Object.assign(process.env, s3Env(s3Stub));
    for (const name of [
      "STRIPE_SECRET_KEY",
      "STRIPE_PUBLISHABLE_KEY",
      "STRIPE_WEBHOOK_SECRET",
      "STRIPE_ALLOW_TEST_KEYS",
      "STRIPE_API_BASE",
    ]) {
      process.env[name] = "";
    }

    // 迁移用自己的临时池（advisory 锁 + 断开即释放），业务走单例池。
    const migratePool = new Pool({ connectionString: databaseUrl });
    await runMigrations(migratePool);
    if (createdDb === undefined) {
      await truncateAllTables(migratePool);
    }
    await migratePool.end();

    await seed();

    // ---- 防空过：串行跑一次奖金候选页，候选 0 行直接中止 --------------
    // 放在调度轮之前：空名单时连调度数字也不打印，免得误读成有效复测。
    {
      const preflightNow = new Date();
      const started = performance.now();
      // 逐方法计时（#3860，#3789 拆 1）：数据源换成计时代理包住的默认
      // 单例（走的还是生产同一条路），记每个方法的调用次数与累计耗时，
      // 后面的子议题拿它逐条对照。只在串行预检这一包：计时代理的开销
      // 不混进下面并发阶段的 p95。
      const timings: MethodTiming[] = [];
      const preflight = await loadBonusCandidates(
        defaultBonusMonth(preflightNow),
        preflightNow,
        "en",
        {
          repo: timingProxy("repo", getServerRepository(), timings),
          disputes: timingProxy("disputes", getServerDisputes(), timings),
          marketplace: timingProxy(
            "marketplace",
            getServerMarketplace(),
            timings,
          ),
        },
      );
      // 串行单次耗时：并发数字的对照基线（单次就慢是查询本身慢，单次快
      // 并发慢是连接池排队）。
      const preflightMs = performance.now() - started;
      console.log(
        `奖金候选预检：候选 ${preflight.rows.length} 人，串行单次 ${preflightMs.toFixed(0)}ms`,
      );
      // 各方法并发执行（loadBonusCandidates 里是 Promise.all），耗时互相
      // 重叠：各行加起来会超过整次耗时，不能拿合计跟串行单次比。
      console.log(
        `  逐方法计时（按累计耗时降序；方法并发执行、耗时互相重叠，各行加起来不等于整次的 ${preflightMs.toFixed(0)}ms）：\n${formatMethodTimings(timings)}`,
      );
      assertBonusCandidatesPresent(preflight.rows.length);
    }

    // ---- ① 调度空闲轮：advanceToNow 连跑 N 轮 ------------------------
    const marketplace = getServerMarketplace();
    const schedulerSamples: number[] = [];
    for (let round = 1; round <= args.rounds; round++) {
      const started = performance.now();
      await marketplace.advanceToNow();
      const ms = performance.now() - started;
      schedulerSamples.push(ms);
      console.log(`调度空闲第 ${round} 轮 advanceToNow：${ms.toFixed(0)}ms`);
    }
    const schedulerMedian = percentile(schedulerSamples, 50);
    console.log(
      `调度空闲一轮中位数：${schedulerMedian?.toFixed(0) ?? "—"}ms（目标 < ${SCHEDULER_MEDIAN_TARGET_MS}ms）`,
    );

    // ---- ② 奖金候选页：默认连接池并发 N 次 ----------------------------
    const bonusNow = new Date();
    const month = defaultBonusMonth(bonusNow);
    let errors = 0;
    let firstError: string | undefined;
    const bonusTasks = Array.from({ length: args.concurrency }, () =>
      (async () => {
        const started = performance.now();
        try {
          // 不传 sources：走服务端单例（生产同一条路，池上限 DEFAULT_POOL_MAX）。
          await loadBonusCandidates(month, bonusNow, "en");
          return performance.now() - started;
        } catch (error) {
          errors += 1;
          // 只记首个：formatErrorForLog 带栈帧、不带查询参数（记到 #3615
          // 的栈帧以这段输出为准）。
          firstError ??= firstErrorReport(error);
          return undefined;
        }
      })(),
    );
    const settled = await Promise.all(bonusTasks);
    const bonusSamples = settled.filter((ms): ms is number => ms !== undefined);
    const bonus = summarize(bonusSamples, errors);
    console.log(
      [
        `奖金候选页（${month}，并发 ${args.concurrency}）：`,
        `  成功 ${bonusSamples.length}、错误 ${errors}`,
        `  p50 ${bonus.p50?.toFixed(0) ?? "—"}ms、p95 ${bonus.p95?.toFixed(0) ?? "—"}ms、max ${bonus.max?.toFixed(0) ?? "—"}ms（目标 p95 < ${BONUS_P95_TARGET_MS}ms）`,
      ].join("\n"),
    );
    if (firstError !== undefined) {
      console.log(`首个错误（formatErrorForLog，带栈帧、不带参数）：\n${firstError}`);
    }

    // ---- ③ 目标核对 ----------------------------------------------------
    const verdict = evaluateTargets(schedulerMedian, bonus);
    if (verdict.pass) {
      console.log("达标：空闲一轮中位数 < 1 秒、p95 < 2 秒、0 错误。");
    } else {
      console.log("未达标（按 #3622：数字写进 #3615 评论，另开后续议题）：");
      for (const problem of verdict.problems) {
        console.log(`  - ${problem}`);
      }
    }
    return verdict.pass ? 0 : 1;
  } finally {
    await cleanup();
  }
}

// 直接运行才执行压测（npm run bench:scheduler-bonus）：测试 import 本文件
// 只拿纯函数（parseBenchArgs / evaluateTargets），不能顺带建库、造数。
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
