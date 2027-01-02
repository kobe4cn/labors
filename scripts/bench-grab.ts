// 抢单高并发压测（#3684、#3752）：起生产构建，先让 1 个 Worker 抢单，空闲
// --idle-ms（默认 6000）后让 N 个 Worker（默认 200）同时 POST
// /worker/jobs/<id>.data 抢同一张新单，逐个分类响应并判定：恰好 1 个成功、
// 0 个 500、0 个连接重置，其余只能是 409 taken 或 503 busy（#3751 起落败方
// 拿到的两种结果）。结束时查库核对每张单恰好 1 条 Assignment。
//
// 「先单人、再并发」是 #3684 在 UAT 里出现「连接阶段被重置」的时序。Node
// 的 HTTP server 响应头写 Keep-Alive: timeout=5，实际在约 6 秒关闭空闲连接
// （keepAliveTimeout 5s 加 keepAliveTimeoutBuffer 1s）；请求恰好赶在关闭
// 的那一刻发到这条连接上就被丢，客户端收到 RST。默认（--keep-alive off，
// 修正后的客户端）每个请求新建连接，是验收用的跑法；--keep-alive on 时
// 后一轮复用前一轮的空闲连接，配 --idle-ms 6000 用来复现重置。每个请求
// 记录自己有没有落在复用的连接上，两种模式、不同 --idle-ms 对照着跑，就
// 能分清重置来自连接复用还是来自同时建连（accept 队列 / somaxconn）。
// 结论见 runbook「抢单高并发参数」。
//
// --servers N 起 N 个服务进程模拟多实例（默认 2，即生产的 web_min_tasks），
// 请求按序号轮流发；每个进程的 PG_POOL_MAX 用 --pool-max 给（默认沿用环境
// 变量或 10），PG_CONNECTION_TIMEOUT_MS 用 --conn-timeout-ms 给。抢单的
// lock_timeout 是代码常量 GRAB_LOCK_TIMEOUT_MS（3s），这里不给开关：压测
// 的是线上默认值，改它得出的数字没有意义。
//
// 压测期间每 50ms 采样两样（峰值是下限）：用脚本自己的连接池查
// pg_stat_activity（只看本库），wait_event_type='Lock' 的行数（落败方在
// FOR UPDATE 上排队）和 state='active' 的行数（正在执行语句的连接，不是
// 池占用；含采样自己那一条）；读 /proc/net/tcp 看各服务进程 accept 队列
// 的长度（ss 没装；沙箱里 somaxconn 4096、Node 默认 backlog 511）。
//
// 数据库照 bench-worker-jobs：用 DATABASE_URL（或 E2E_DATABASE_URL）的管理
// 连接 CREATE DATABASE 一个临时库，结束 DROP（WITH (FORCE)）；角色没有
// CREATEDB 时退回复用当前库并清空全部业务表（护栏 scripts/e2e-guard.ts）。
// 连库之前先过主机护栏（scripts/bench-db-guard.ts，#3900）：连接串的主机不是
// 本机或沙箱里的数据库服务时，打印原因、退出码 1，不建连接。
// 服务端子进程的环境变量同那个脚本的 main：假凭据过启动校验，S3 与地址
// 补全 / 翻译指向本进程的桩，不连外网、不读宿主机 .env。
//
// --target <url>（#3989，#3886 拆 3/3）：不构建、不起服务进程，全部抢单
// 请求改打指定地址，这样能经过一层代理或负载均衡压（只收 http:// 或
// https:// 开头、只到主机和端口的绝对地址；和 --servers、--pool-max、
// --conn-timeout-ms 同时给报错，后两个只作用于本脚本起的进程）。种数据
// 和签会话照旧在本地做，所以目标服务必须和脚本连同一个库（直接用
// DATABASE_URL，不建临时库；开始和结束时都会清空它）、用同一个
// SESSION_SECRET（从环境变量读，缺了退出码 1）、APP_ORIGIN 等于目标的
// origin。本脚本的 accept 队列采样在 --target 模式下做不了（读的是本机
// 进程的 /proc/net/tcp），不采样；连接重置的统计和判定不变。
//
// 用法：npx tsx scripts/bench-grab.ts [--workers 200] [--servers 2]
//   [--pool-max 10] [--conn-timeout-ms 5000] [--idle-ms 6000]
//   [--keep-alive off|on] [--rounds 1]
// 打指定地址：npx tsx scripts/bench-grab.ts --target http://127.0.0.1:3000
//   --rounds 3 --keep-alive on --idle-ms 6000
// 复现连接重置：npx tsx scripts/bench-grab.ts --keep-alive on --rounds 3
// 脚本自己先跑 npm run build（--target 模式除外）。数字只打印，不提交结果
// 文件；压测本身不进 CI。退出码：每一轮都判定通过、且每张单恰好 1 条
// Assignment 才是 0。
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import type { Agent, AgentOptions as HttpAgentOptions } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { Client, Pool } from "pg";

import { commitLogin } from "../app/auth/session.server";
import { PRESET_CATEGORIES, snapshotOf } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { runMigrations } from "../app/db/migrate";
import {
  DEFAULT_CONNECTION_TIMEOUT_MS,
  DEFAULT_POOL_MAX,
  MAX_CONNECTION_TIMEOUT_MS,
} from "../app/db/pool-config";
import { PostgresRepository } from "../app/db/postgres-repository";
import { closeServerRepository } from "../app/db/repository.server";
import { ensureSeedVerified, pgSeedIdentity } from "../app/db/seed-identity";
import { PRODUCTION_BANK_ACCOUNT_KEYS } from "../app/test/bank-account-keys";
import { benchDbHostDenied } from "./bench-db-guard";
import {
  ProdServer,
  REQUEST_TIMEOUT_MS,
  collectResults,
  databaseNameFromUrl,
  formatStatusCounts,
  freePort,
  poolMaxFromEnv,
  run,
  sleep,
  startSampler,
  summarize,
  withDatabase,
  type RequestResult,
} from "./bench-worker-jobs";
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
import { isPgErrorCode, truncateAllTables } from "./reuse-db";
import { s3Env, startS3Stub, type S3Stub } from "./s3-stub";

/** 每张压测单的价格（整数分，Worker 到手）；表单的 expectedPrice 与它相等。 */
const JOB_PRICE_CENTS = 12_000;

/** 压测单时间窗的时长，以及相邻两张单起点之间的间隔。 */
const JOB_WINDOW_MS = 24 * 60 * 60 * 1000;
const JOB_WINDOW_GAP_MS = 48 * 60 * 60 * 1000;

/** accept 队列的采样间隔，和 pg_stat_activity 采样一样是 50ms。 */
const ACCEPT_SAMPLE_INTERVAL_MS = 50;

/**
 * 第 index 轮那张单的时间窗（从 now 起算，index 从 0 起）。各轮的窗口互不
 * 重叠、中间留一整个窗口的空隙：Worker 手里有进行中的 Assignment 时不允许
 * 再抢时间窗重叠的单（#3118，409 grabRejected: timeWindowOverlap）。前一轮
 * 的赢家也在后一轮的并发里，窗口重叠的话他拿到的是 grabRejected 而不是
 * taken，落败方的构成就不纯了。
 */
export function benchJobWindow(index: number, now: Date): {
  start: Date;
  end: Date;
} {
  const start = new Date(now.getTime() + 60 * 60 * 1000 + index * JOB_WINDOW_GAP_MS);
  return { start, end: new Date(start.getTime() + JOB_WINDOW_MS) };
}

/**
 * 一类结果。HTTP 类按状态码分，网络层失败（状态码 0）按错误码分；
 * unexpected 是「状态码或键名对不上任何已知分支」，必须单独列出——
 * 归进已知类别会让判定空过。
 */
export const GRAB_OUTCOMES = [
  "success",
  "taken",
  "grabRejected",
  "unavailable",
  "busy",
  "invalidPrice",
  "forbidden",
  "serverError",
  "econnreset",
  "timeout",
  "otherNetwork",
  "unexpected",
] as const;

export type GrabOutcome = (typeof GRAB_OUTCOMES)[number];

const OUTCOME_LABELS: Record<GrabOutcome, string> = {
  success: "抢单成功（202）",
  taken: "已被抢（409 taken）",
  grabRejected: "抢单被拒（409 grabRejected）",
  unavailable: "无法抢单（409 unavailable）",
  busy: "系统繁忙（503 busy）",
  invalidPrice: "价格不符（400）",
  forbidden: "来源校验未过（403）",
  serverError: "服务器错误（500）",
  econnreset: "连接重置（ECONNRESET）",
  timeout: "超时",
  otherNetwork: "其他网络错误",
  unexpected: "预期外的响应",
};

/** 判定通过时，除唯一的 success 以外允许出现的结果。 */
const ALLOWED_LOSER_OUTCOMES: readonly GrabOutcome[] = ["taken", "busy"];

/**
 * 按状态码和响应体里的键名分类。.data 的响应体是 turbo-stream 编码、不是
 * JSON，所以只在原文里找键名；键名在编码里是单独一个 JSON 字符串，连双
 * 引号一起找，别处出现的同一个词（转义后嵌在字符串里的、原因文案里的）
 * 就冒充不了。三个 409 的键名互不包含。状态码优先：键名对但状态码不对算
 * unexpected。
 */
export function classifyGrabResponse(response: {
  status: number;
  body: string;
  errorCode?: string;
}): GrabOutcome {
  const { status, body, errorCode } = response;
  if (status === 0) {
    if (errorCode === "ECONNRESET") {
      return "econnreset";
    }
    if (errorCode === "timeout" || errorCode === "ETIMEDOUT") {
      return "timeout";
    }
    return "otherNetwork";
  }
  switch (status) {
    case 202:
      return body.includes("/worker/assignments/") ? "success" : "unexpected";
    case 409:
      if (body.includes('"taken"')) {
        return "taken";
      }
      if (body.includes('"grabRejected"')) {
        return "grabRejected";
      }
      if (body.includes('"unavailable"')) {
        return "unavailable";
      }
      return "unexpected";
    case 503:
      return body.includes('"busy"') ? "busy" : "unexpected";
    case 400:
      return "invalidPrice";
    case 403:
      return "forbidden";
    case 500:
      return "serverError";
    default:
      return "unexpected";
  }
}

/** 单个抢单请求的结果：在 bench-worker-jobs 的 RequestResult 上加分类和定位用的两项。 */
export interface GrabRequest extends RequestResult {
  outcome: GrabOutcome;
  /** 是否落在之前用过的连接上（keep-alive 复用）。 */
  reusedSocket: boolean;
  /** 服务端响应头 Keep-Alive 的值（没有响应时是空串）。 */
  keepAliveHeader: string;
}

/** 一轮的计数汇总与判定；failures 为空即通过。 */
export interface GrabTally {
  /** 每类结果的个数，没出现的是 0。 */
  counts: Record<GrabOutcome, number>;
  passed: boolean;
  /** 不通过的原因，按结果类别逐条列出。 */
  failures: string[];
}

function emptyCounts(): Record<GrabOutcome, number> {
  return {
    success: 0,
    taken: 0,
    grabRejected: 0,
    unavailable: 0,
    busy: 0,
    invalidPrice: 0,
    forbidden: 0,
    serverError: 0,
    econnreset: 0,
    timeout: 0,
    otherNetwork: 0,
    unexpected: 0,
  };
}

/**
 * 通过 = 恰好 1 个 success，其余全部是 taken 或 busy。任何一个 500、连接
 * 重置、超时、其他网络错误都让这一轮不通过；grabRejected / unavailable
 * 虽然也是带原因的 409，但说明造数或时序不对（落败方本该是 taken），同样
 * 不通过。
 */
export function tallyGrabResults(outcomes: readonly GrabOutcome[]): GrabTally {
  const counts = emptyCounts();
  for (const outcome of outcomes) {
    counts[outcome] += 1;
  }
  const failures: string[] = [];
  if (counts.success !== 1) {
    failures.push(`抢单成功 ${counts.success} 个（应恰好 1 个）`);
  }
  for (const outcome of GRAB_OUTCOMES) {
    if (
      outcome !== "success" &&
      !ALLOWED_LOSER_OUTCOMES.includes(outcome) &&
      counts[outcome] > 0
    ) {
      failures.push(`${OUTCOME_LABELS[outcome]} ${counts[outcome]} 个`);
    }
  }
  return { counts, passed: failures.length === 0, failures };
}

/**
 * 连接重置落在哪类连接上。全落在复用的空闲连接上，是服务端关闭 keep-alive
 * 连接的窗口（客户端问题）；出现在这一轮新建的连接上，才是服务端或内核
 * （accept 队列、somaxconn）的问题。
 */
export function locateResets(
  requests: readonly Pick<GrabRequest, "outcome" | "reusedSocket">[],
): { onReused: number; onNew: number } {
  let onReused = 0;
  let onNew = 0;
  for (const request of requests) {
    if (request.outcome !== "econnreset") continue;
    if (request.reusedSocket) onReused += 1;
    else onNew += 1;
  }
  return { onReused, onNew };
}

/** 一个监听端口某一刻的 accept 队列长度。 */
export interface ListenQueue {
  port: number;
  /** accept 队列里还没被服务进程 accept 的连接数（ss -lnt 的 Recv-Q）。 */
  queued: number;
}

/** /proc/net/tcp 里 TCP_LISTEN 的状态码。 */
const TCP_LISTEN_HEX = "0A";
// 内核把端口、队列长度写成定长的大写十六进制（%04X、%08X）。多一个字符就
// 不是这份文件里的行：端口对不上就整行跳过，队列按 0 计，不从半截乱码里
// 凑数字（parseInt 认前半截，「9C13ZZ」会被当成要的端口）。
const PORT_HEX_PATTERN = /^[0-9A-F]{4}$/;
const QUEUE_HEX_PATTERN = /^[0-9A-F]{8}$/;

/**
 * 从 /proc/net/tcp 里挑出给定端口的 LISTEN 行。LISTEN 行的 tx_queue:rx_queue
 * 里 rx_queue 就是 accept 队列长度（ss -lnt 的 Recv-Q 读的也是它）。沙箱里
 * 没装 ss，所以直接读这份文件；只认 IPv4，服务进程监听的是 127.0.0.1。
 */
export function parseListenQueues(
  procNetTcp: string,
  ports: readonly number[],
): ListenQueue[] {
  const wanted = new Set(ports);
  const queues: ListenQueue[] = [];
  for (const line of procNetTcp.split("\n")) {
    // 列依次是 sl、local_address、rem_address、st、tx_queue:rx_queue……
    const [, localAddress, , state, queuePair] = line.trim().split(/\s+/);
    if (state !== TCP_LISTEN_HEX || localAddress === undefined) continue;
    const portHex = localAddress.slice(localAddress.indexOf(":") + 1);
    if (!PORT_HEX_PATTERN.test(portHex)) continue;
    const port = Number.parseInt(portHex, 16);
    if (!wanted.has(port)) continue;
    const rxQueue = queuePair?.slice(queuePair.indexOf(":") + 1) ?? "";
    queues.push({
      port,
      queued: QUEUE_HEX_PATTERN.test(rxQueue) ? Number.parseInt(rxQueue, 16) : 0,
    });
  }
  return queues;
}

/** 各服务进程 accept 队列的峰值；读不到 /proc/net/tcp（非 Linux）时 available 为 false。 */
interface AcceptQueuePeak {
  available: boolean;
  /** 按服务进程的顺序；只有 1 个请求的第 1 轮也会采样，值是 0 或 1。 */
  peaks: number[];
}

/** accept 队列每 50ms 采一次样：200 个请求同时建连只持续几百毫秒，采稀了看不到峰值。 */
function startAcceptQueueSampler(ports: readonly number[]): {
  peak: AcceptQueuePeak;
  stop(): Promise<void>;
} {
  const peak: AcceptQueuePeak = { available: true, peaks: ports.map(() => 0) };
  const inFlight = new Set<Promise<void>>();
  const sample = () => {
    const pending = readFile("/proc/net/tcp", "utf8")
      .then((content) => {
        for (const { port, queued } of parseListenQueues(content, ports)) {
          const index = ports.indexOf(port);
          peak.peaks[index] = Math.max(peak.peaks[index] ?? 0, queued);
        }
      })
      .catch(() => {
        peak.available = false;
      });
    inFlight.add(pending);
    void pending.finally(() => inFlight.delete(pending));
  };
  sample();
  const timer = setInterval(sample, ACCEPT_SAMPLE_INTERVAL_MS);
  return {
    peak,
    stop: async () => {
      clearInterval(timer);
      await Promise.allSettled([...inFlight]);
    },
  };
}

/**
 * 一轮输出里 accept 队列那一行。accept 为 undefined 是 --target 模式：目标
 * 服务不是本脚本起的，采样做不了（读的是本机进程的 /proc/net/tcp），写
 * 「不采样」；不借 available: false，那会打印误导的「读不到 /proc」。
 */
export function acceptQueueLine(
  accept: AcceptQueuePeak | undefined,
  somaxconn: string | undefined,
): string {
  if (accept === undefined) {
    return "  accept 队列：--target 模式不采样";
  }
  if (!accept.available) {
    return "  accept 队列：读不到 /proc/net/tcp，未采样";
  }
  return `  accept 队列峰值（各服务进程，/proc/net/tcp）：${accept.peaks.join(" / ")}（上限：Node 默认 backlog 511，net.core.somaxconn ${somaxconn}）`;
}

export interface GrabArgs {
  /** 同时抢同一张单的 Worker 数。 */
  workers: number;
  /** 服务进程数（模拟多实例）。 */
  servers: number;
  /** 每个服务进程的 PG_POOL_MAX。 */
  poolMax: number;
  /** 每个服务进程的 PG_CONNECTION_TIMEOUT_MS。 */
  connTimeoutMs: number;
  /** 上一轮结束到下一轮开始之间的空闲毫秒数。 */
  idleMs: number;
  /** 后一轮是否复用前一轮的空闲连接。 */
  keepAlive: boolean;
  /** 单人那轮之后，并发抢单的轮数（每轮一张新单）。 */
  rounds: number;
  /** --target：全部请求打向的地址；给了就不构建、不起服务进程。 */
  target?: URL;
}

const KNOWN_FLAGS = new Set([
  "-w",
  "--workers",
  "--servers",
  "--pool-max",
  "--conn-timeout-ms",
  "--idle-ms",
  "--keep-alive",
  "--rounds",
  "--target",
]);

// 同一个参数的两种写法（键 → 另一种写法）。参数按「原样」记进 options，
// 所以「同一个写法给两次」和「两种写法各给一次」在这里分开查。
const FLAG_ALIASES = new Map([
  ["-w", "--workers"],
  ["--workers", "-w"],
]);

/** 两种写法各给一次时的报错文案：和写的先后无关，固定这一句。 */
const WORKERS_CONFLICT_MESSAGE =
  "参数 -w 和 --workers 不能同时给：-w 是 --workers 的短写，后面一次会静默覆盖前面，只保留一个";

// 只认十进制正整数字面量：无符号、无空白、无小数点、无前导零、无科学计数。
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;

/** --target 不合法时的报错：固定一句、不回显值（地址里可能带着账号密码，报错会进日志）。 */
const TARGET_ERROR =
  "参数 --target 必须是 http:// 或 https:// 开头的绝对地址，只到主机和端口，不带路径、查询、片段或账号密码，也只能有可见 ASCII 字符";

/**
 * 可见 ASCII（U+0021–U+007E），空串也不匹配。先于 URL 解析自己拒绝：
 * WHATWG URL 会悄悄剥掉首尾空白、删掉中间的 TAB/LF/CR，把全角数字这类
 * 近形字符按 IDNA 转成 ASCII（http://１２７.０.０.１ 连的是 127.0.0.1），
 * 肉眼看到的和实际打的地址对不上。写法同 app/web-server-cli.ts 的
 * HOST_PATTERN。
 */
const VISIBLE_ASCII_PATTERN = /^[\x21-\x7E]+$/;

/**
 * 必须字面写出 //：省略时 WHATWG 照样解析，但「http:3000」的主机是 3000
 * （IPv4 数字 3000 即 0.0.11.184）。有它就不必再查协议：只可能是 http / https。
 */
const ABSOLUTE_HTTP_URL_PATTERN = /^https?:\/\//i;

/** --target 互斥的参数及其原因：它们只对本脚本起的进程有意义。 */
const TARGET_EXCLUSIVES: ReadonlyMap<string, string> = new Map([
  ["--servers", "--target 模式不起服务进程，请求全部打向目标地址"],
  ["--pool-max", "--pool-max 只作用于本脚本起的服务进程"],
  ["--conn-timeout-ms", "--conn-timeout-ms 只作用于本脚本起的服务进程"],
]);

/** 和 --target 互斥的参数名：runbook 的「经代理或负载均衡压测」逐个点名，测试对照。 */
export const TARGET_EXCLUSIVE_FLAGS: readonly string[] = [
  ...TARGET_EXCLUSIVES.keys(),
];

/**
 * --target 的值 → URL。只用 origin：请求的路径由脚本自己拼，带了路径、
 * 查询或片段是抄错了地址，拒掉；带账号密码的也拒（目标地址会进日志）。
 */
function parseGrabTarget(raw: string): URL {
  if (
    !VISIBLE_ASCII_PATTERN.test(raw) ||
    !ABSOLUTE_HTTP_URL_PATTERN.test(raw)
  ) {
    throw new Error(TARGET_ERROR);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(TARGET_ERROR);
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error(TARGET_ERROR);
  }
  // 没写路径时 pathname 就是 "/"；空查询、空片段（"?"、"#" 后面没内容）
  // 被解析器丢掉，不会出现在 search / hash 里。
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new Error(TARGET_ERROR);
  }
  return url;
}

/**
 * 解析命令行参数。数量类参数必须是正整数；--conn-timeout-ms 的上限与服务端
 * 解析一致（超过 7000 服务会拒绝启动，不如在这里就说清楚）。
 */
export function parseGrabArgs(
  argv: readonly string[],
  envPoolMax: string | undefined,
): GrabArgs {
  const options = new Map<string, string>();
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index] ?? "";
    const value = argv[index + 1];
    if (!KNOWN_FLAGS.has(flag)) {
      throw new Error(
        `不认识的参数：${flag}（只支持 --workers/-w、--servers、--pool-max、--conn-timeout-ms、--idle-ms、--keep-alive、--rounds、--target）`,
      );
    }
    if (value === undefined || value.startsWith("-")) {
      throw new Error(`参数 ${flag} 缺少值`);
    }
    // 重复给了不静默覆盖（#3900）：-w 10 --workers 20 以前按写的先后悄悄
    // 取后一个，压测跑的并发数和操作者以为的不一样。
    if (options.has(flag)) {
      throw new Error(
        `参数 ${flag} 给了多次：后面一次会静默覆盖前面，只保留一个`,
      );
    }
    const alias = FLAG_ALIASES.get(flag);
    if (alias !== undefined && options.has(alias)) {
      throw new Error(WORKERS_CONFLICT_MESSAGE);
    }
    options.set(flag, value);
    index++;
  }
  const positiveInt = (flag: string, fallback: number): number => {
    const raw = options.get(flag);
    if (raw === undefined) {
      return fallback;
    }
    if (!POSITIVE_INT_PATTERN.test(raw) || !Number.isSafeInteger(Number(raw))) {
      throw new Error(`参数 ${flag} 必须是正整数，收到 ${raw}`);
    }
    return Number(raw);
  };
  const keepAliveRaw = options.get("--keep-alive");
  if (
    keepAliveRaw !== undefined &&
    keepAliveRaw !== "on" &&
    keepAliveRaw !== "off"
  ) {
    throw new Error(`参数 --keep-alive 只认 on / off，收到 ${keepAliveRaw}`);
  }
  const connTimeoutMs = positiveInt(
    "--conn-timeout-ms",
    DEFAULT_CONNECTION_TIMEOUT_MS,
  );
  if (connTimeoutMs > MAX_CONNECTION_TIMEOUT_MS) {
    throw new Error(
      `参数 --conn-timeout-ms 不能超过 ${MAX_CONNECTION_TIMEOUT_MS}（服务端 PG_CONNECTION_TIMEOUT_MS 的上限），收到 ${connTimeoutMs}`,
    );
  }
  const targetRaw = options.get("--target");
  const target = targetRaw === undefined ? undefined : parseGrabTarget(targetRaw);
  // 先确认 --target 自己合法，再查互斥：和写的先后无关，固定一句。
  if (target !== undefined) {
    for (const [flag, reason] of TARGET_EXCLUSIVES) {
      if (options.has(flag)) {
        throw new Error(`参数 --target 和 ${flag} 不能同时给：${reason}`);
      }
    }
  }
  return {
    workers: positiveInt(
      options.has("--workers") ? "--workers" : "-w",
      200,
    ),
    servers: positiveInt("--servers", 2),
    poolMax: options.has("--pool-max")
      ? positiveInt("--pool-max", DEFAULT_POOL_MAX)
      : poolMaxFromEnv(envPoolMax),
    connTimeoutMs,
    idleMs: positiveInt("--idle-ms", 6000),
    keepAlive: keepAliveRaw === "on",
    rounds: positiveInt("--rounds", 1),
    // 没给 --target 时不带这一项：结果和加这个参数之前一字不差。
    ...(target === undefined ? {} : { target }),
  };
}

/** 一个抢单请求打向哪里。 */
export interface GrabRequestTarget {
  protocol: "http:" | "https:";
  /** 主机；IPv6 不带方括号（node 的 request 要裸地址）。 */
  hostname: string;
  port: number;
}

/**
 * 请求打向哪里：给了 --target 就打目标（没写端口按协议补 80 / 443），否则
 * 打本脚本起的服务进程 127.0.0.1:<port>。
 */
export function grabRequestTarget(
  target: URL | undefined,
  port: number,
): GrabRequestTarget {
  if (target === undefined) {
    return { protocol: "http:", hostname: "127.0.0.1", port };
  }
  const https = target.protocol === "https:";
  let targetPort: number;
  if (target.port !== "") {
    targetPort = Number(target.port);
  } else if (https) {
    targetPort = 443;
  } else {
    targetPort = 80;
  }
  return {
    protocol: https ? "https:" : "http:",
    hostname: target.hostname.replace(/^\[(.*)\]$/, "$1"),
    port: targetPort,
  };
}

/** http 和 https 的 Agent、request 不通用，各一套，按目标协议取。 */
interface GrabTransport {
  agent: Agent;
  request: typeof httpRequest;
}

type GrabTransports = Record<GrabRequestTarget["protocol"], GrabTransport>;

/**
 * 以某个 Worker 的会话 POST 一次抢单，带 Origin（同源校验要求）和期望价格。
 * 复用与否在 socket 事件上记：同一个 socket 之前用过就是复用。
 */
function postGrab(
  transport: GrabTransport,
  target: GrabRequestTarget,
  jobId: string,
  cookie: string,
  appOrigin: string,
  seenSockets: WeakSet<Socket>,
): Promise<GrabRequest> {
  return new Promise((resolve) => {
    const form = `expectedPrice=${JOB_PRICE_CENTS}`;
    const startedAt = performance.now();
    let reusedSocket = false;
    const elapsed = () => Math.round(performance.now() - startedAt);
    const networkFailure = (error: NodeJS.ErrnoException): GrabRequest => ({
      latencyMs: elapsed(),
      ok: false,
      problem: `${error.code ?? "ERR"} ${error.message}`,
      bytes: 0,
      status: 0,
      body: "",
      outcome: classifyGrabResponse({
        status: 0,
        body: "",
        errorCode: error.code,
      }),
      reusedSocket,
      keepAliveHeader: "",
    });
    const req = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: `/worker/jobs/${jobId}.data`,
        method: "POST",
        agent: transport.agent,
        headers: {
          Cookie: cookie,
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: appOrigin,
          "Content-Length": Buffer.byteLength(form),
        },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        // 响应中途连接断开时错误落在 res 上，不在 req 上。
        res.on("error", (error: NodeJS.ErrnoException) =>
          resolve(networkFailure(error)),
        );
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          const body = Buffer.concat(chunks).toString("utf8");
          const outcome = classifyGrabResponse({ status, body });
          const keepAliveHeader = res.headers["keep-alive"];
          resolve({
            latencyMs: elapsed(),
            ok: outcome === "success",
            problem: "",
            bytes: Buffer.byteLength(body),
            status,
            body,
            outcome,
            reusedSocket,
            keepAliveHeader: Array.isArray(keepAliveHeader)
              ? keepAliveHeader.join(", ")
              : (keepAliveHeader ?? ""),
          });
        });
      },
    );
    req.on("socket", (socket) => {
      reusedSocket = seenSockets.has(socket);
      seenSockets.add(socket);
    });
    req.on("timeout", () => {
      req.destroy(
        Object.assign(new Error(`${REQUEST_TIMEOUT_MS}ms 内没有完整响应`), {
          code: "timeout",
        }),
      );
    });
    req.on("error", (error: NodeJS.ErrnoException) =>
      resolve(networkFailure(error)),
    );
    req.end(form);
  });
}

/**
 * N 个 Worker 同时抢同一张单：按序号轮流发给 targets 里的各个地址（本地
 * 起多个服务进程时每个进程一项；--target 时只有目标这一项，全部打向它）。
 */
async function fireGrabRound(
  transports: GrabTransports,
  targets: readonly GrabRequestTarget[],
  jobId: string,
  cookies: readonly string[],
  appOrigin: string,
  seenSockets: WeakSet<Socket>,
): Promise<GrabRequest[]> {
  // map 同步建好全部请求再 Promise.all，才是真同时发。
  const pending = cookies.map((cookie, index) => {
    const target = targets[index % targets.length];
    if (target === undefined) {
      throw new Error("没有抢单请求可以打的地址：targets 是空数组");
    }
    return postGrab(
      transports[target.protocol],
      target,
      jobId,
      cookie,
      appOrigin,
      seenSockets,
    );
  });
  return Promise.all(pending);
}

/**
 * 打印一轮的结果并返回判定：分类计数、状态码、耗时（有 HTTP 响应的请求，
 * 落败方也算——他们等多久正是要看的数字）、复用连接数、采样峰值。
 * accept 为 undefined 是 --target 模式（不采样，见 acceptQueueLine）。
 */
function printRound(
  label: string,
  results: readonly GrabRequest[],
  idleBeforeMs: number | undefined,
  peaks: { lockWaits: number; active: number },
  accept: AcceptQueuePeak | undefined,
  somaxconn: string | undefined,
): GrabTally {
  const tally = tallyGrabResults(results.map((result) => result.outcome));
  const { statusCounts } = collectResults(results);
  const samples = results
    .filter((result) => result.status !== 0)
    .map((result) => result.latencyMs);
  const summary = summarize(samples, results.length - samples.length);
  const reused = results.filter((result) => result.reusedSocket).length;
  console.log(
    [
      `${label}（${results.length} 个请求${
        idleBeforeMs === undefined
          ? ""
          : `；上一轮结束后空闲 ${idleBeforeMs}ms`
      }）`,
      `  结果：${GRAB_OUTCOMES.filter((outcome) => tally.counts[outcome] > 0)
        .map(
          (outcome) =>
            `${OUTCOME_LABELS[outcome]}×${tally.counts[outcome]}`,
        )
        .join("、")}`,
      `  状态码：${formatStatusCounts(statusCounts)}`,
      `  耗时（有 HTTP 响应的 ${samples.length} 个请求）：p50 ${summary.p50 ?? "-"}ms、p95 ${summary.p95 ?? "-"}ms、最大 ${summary.max ?? "-"}ms；网络失败 ${summary.errors}`,
      `  落在复用连接上的请求：${reused} 个`,
      `  pg_stat_activity 峰值：锁等待 ${peaks.lockWaits}、active ${peaks.active}（含本脚本采样 1 条）`,
      acceptQueueLine(accept, somaxconn),
      `  判定：${tally.passed ? "通过" : `不通过（${tally.failures.join("；")}）`}`,
    ].join("\n"),
  );
  // 每类结果打一条响应体示例（turbo-stream 编码，分类按键名，留档核对）。
  for (const outcome of GRAB_OUTCOMES) {
    const sample = results.find(
      (result) => result.outcome === outcome && result.body.length > 0,
    );
    if (sample !== undefined) {
      console.log(
        `  响应体示例（${OUTCOME_LABELS[outcome]}）：${JSON.stringify(sample.body.slice(0, 160))}`,
      );
    }
  }
  // 连接重置落在哪类连接上：全在复用的空闲连接上是 keep-alive 关闭窗口，
  // 出现在新连接上才是服务端 / 内核（accept 队列、somaxconn）的问题。
  const resets = locateResets(results);
  if (resets.onReused + resets.onNew > 0) {
    console.log(
      `  连接重置落在：复用的空闲连接 ${resets.onReused} 个、新连接 ${resets.onNew} 个`,
    );
    if (resets.onNew === 0) {
      console.log(
        "  → 重置全部落在复用的空闲连接上：服务端关闭 keep-alive 连接的窗口，客户端复用了正被关闭的连接。定位见 runbook「抢单高并发参数（#3684）」",
      );
    }
  }
  // 网络失败逐条列出并注明是否落在复用的连接上，定位用（最多 10 条）。
  const networkFailures = results.filter((result) => result.status === 0);
  for (const failure of networkFailures.slice(0, 10)) {
    console.log(
      `  网络失败：${failure.problem}（复用连接：${failure.reusedSocket ? "是" : "否"}；${failure.latencyMs}ms）`,
    );
  }
  return tally;
}

/** 轮次不通过时打印各服务进程日志的末尾（500 的堆栈在这里）。 */
function printServerLogs(servers: readonly ProdServer[]): void {
  if (servers.length === 0) {
    console.log(
      "  --target 模式：服务端日志不在本脚本手里，去目标服务那边看（500 的堆栈在那里）",
    );
    return;
  }
  for (const [index, server] of servers.entries()) {
    const lines = server.log().split("\n");
    console.log(
      `  服务进程 ${index + 1} 日志（末 ${Math.min(lines.length, 40)} 行）：\n${lines.slice(-40).join("\n")}`,
    );
  }
}

async function assignmentCount(pool: Pool, jobId: string): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(
    "SELECT count(*) AS n FROM assignments WHERE job_id = $1",
    [jobId],
  );
  return Number(rows[0]?.n ?? 0);
}

/** --target 预检拿到的东西：状态码和跳转地址（不跟随跳转）。 */
export interface TargetProbe {
  status: number;
  location: string;
}

/**
 * --target 预检的问题说明；能继续返回 undefined。密钥或库不一致时服务端对
 * .data 的 POST 回的是 202 加重定向载荷（不是 302），classifyGrabResponse
 * 会归成 unexpected、看不出原因，所以开跑前先用一次 GET 问清楚。
 */
export function probeProblem(probe: TargetProbe): string | undefined {
  if (probe.status === 200) {
    return undefined;
  }
  // Location 可能是相对路径，也可能是完整地址。
  const path = probe.location.replace(/^https?:\/\/[^/]+/i, "");
  if (probe.status >= 300 && probe.status < 400 && path.startsWith("/login")) {
    return "--target 预检不过：目标服务把脚本签的会话当成未登录（GET /worker/jobs 跳向 /login）。目标服务要和脚本连同一个库（DATABASE_URL）、用同一个 SESSION_SECRET";
  }
  // 应用对这个 GET 只在「已登录但角色不是 Worker」时回 403（同源校验只管
  // POST）；其余 403 来自目标前面的代理或访问控制。
  if (probe.status === 403) {
    return "--target 预检不过：目标对 GET /worker/jobs 返回 403。脚本签的会话在目标那边不是 Worker（两边不是同一个库），或者是目标前面的代理拦了这个请求";
  }
  const location = probe.location === "" ? "" : `（Location: ${probe.location}）`;
  return `--target 预检不过：目标服务对 GET /worker/jobs 返回 ${probe.status}${location}`;
}

/**
 * --target 模式下轮次不通过时，按出现过的状态码给定位提示。403 是目标服务
 * 运行时的 APP_ORIGIN 和目标的 origin 对不上；400 是目标服务在代理或
 * 负载均衡后面、构建时的 APP_ORIGIN 对不上（它看到的请求来源是
 * http://主机，和脚本发的 Origin 不一致，React Router 的来源检查就要求
 * Origin 的主机在构建时的名单里）。本地起服务时这几个值一直是同一个，
 * 不会出现。
 */
export function targetHints(
  statuses: Iterable<number>,
  origin: string,
): string[] {
  const seen = new Set(statuses);
  const hints: string[] = [];
  if (seen.has(403)) {
    hints.push(
      `  → 403：目标服务的 APP_ORIGIN 要等于 ${origin}（同源校验在运行时读它，对不上就拒绝 POST）`,
    );
  }
  if (seen.has(400)) {
    hints.push(
      `  → 400：目标在代理或负载均衡后面时，它看到的请求来源和脚本发的 Origin 对不上，React Router 的来源检查要求 Origin 的主机在构建时的名单里：目标服务的构建要用 APP_ORIGIN=${origin}。直连本机的目标不触发这一条`,
    );
  }
  return hints;
}

/** 按协议建 Agent：http 和 https 的 Agent 不通用。 */
function newAgent(https: boolean, options: HttpAgentOptions): Agent {
  return https ? new HttpsAgent(options) : new HttpAgent(options);
}

/**
 * --target 预检：带第一个 Worker 的 cookie GET 一次目标的 /worker/jobs，不
 * 跟随跳转。agent 要单独给一条一次性的（开跑前 destroy）：用抢单那个
 * keep-alive agent 的话，这条连接会被第一轮复用，连接重置的统计就不准了。
 */
function probeTarget(
  transport: GrabTransport,
  agent: Agent,
  target: GrabRequestTarget,
  cookie: string,
): Promise<TargetProbe> {
  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: "/worker/jobs",
        method: "GET",
        agent,
        headers: { Cookie: cookie },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        res.resume();
        // 响应中途连接断开时错误落在 res 上，不在 req 上。
        res.on("error", reject);
        res.on("end", () => {
          const location = res.headers.location;
          resolve({
            status: res.statusCode ?? 0,
            location: Array.isArray(location) ? (location[0] ?? "") : (location ?? ""),
          });
        });
      },
    );
    req.on("timeout", () =>
      req.destroy(new Error(`${REQUEST_TIMEOUT_MS}ms 内没有完整响应`)),
    );
    req.on("error", reject);
    req.end();
  });
}

/** 复用当前库的许可：显式的 E2E_REUSE_DB，或沙箱里流水线给这张票建的库。 */
function reusePermissionOf(dbName: string): string | undefined {
  return process.env.E2E_REUSE_DB || sandboxReuseValue(dbName, process.env);
}

async function main(): Promise<number> {
  const args = parseGrabArgs(process.argv.slice(2), process.env.PG_POOL_MAX);
  const target = args.target;
  const clientLine = args.keepAlive
    ? "keep-alive 开（后一轮复用前一轮的空闲连接，复现用）"
    : "每个请求新建连接";
  // 「服务」那一行按模式输出。地址打的是解析后的 origin，不是原样回显参数。
  let serviceLine: string;
  if (target === undefined) {
    serviceLine = `服务：${args.servers === 1 ? "单进程" : `${args.servers} 进程`}、PG_POOL_MAX=${args.poolMax}、PG_CONNECTION_TIMEOUT_MS=${args.connTimeoutMs}`;
  } else {
    serviceLine = `服务：--target ${target.origin}（不构建、不起服务进程，请求全部打向它；accept 队列不采样）`;
  }
  console.log(
    [
      `抢单压测（#3684、#3752）：先 1 个 Worker 抢单，空闲 ${args.idleMs}ms 后 ${args.workers} 个 Worker 同时抢同一张新单，共 ${args.rounds} 轮`,
      `机器：${os.platform()} ${os.arch()}（${os.cpus().length} 核）、Node ${process.version}`,
      `${serviceLine}、客户端 ${clientLine}`,
    ].join("\n"),
  );

  // --target 模式：目标服务用它验会话，脚本签 cookie 必须用同一把，从环境
  // 变量读，缺了就停（不自己造一把，那样目标认不出会话）。排在连库之前：
  // 这时退出还没有碰任何库。
  let sessionSecret = randomBytes(24).toString("hex");
  if (target !== undefined) {
    const secret = process.env.SESSION_SECRET ?? "";
    if (secret.trim() === "") {
      console.error(
        "--target 模式要求环境变量 SESSION_SECRET：脚本用它签会话 cookie，要和目标服务的相同",
      );
      return 1;
    }
    sessionSecret = secret;
  }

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

  let databaseUrl: string;
  let createdDb: string | undefined;
  if (target === undefined) {
    // 建临时库（角色没有 CREATEDB 时退回复用当前库并清空，护栏见 e2e-guard.ts）。
    const dbName = `labors_grab_${randomBytes(4).toString("hex")}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
      databaseUrl = withDatabase(adminUrl, dbName);
      createdDb = dbName;
      console.log(`已建临时库：${dbName}`);
    } catch (error) {
      const currentDb = databaseNameFromUrl(adminUrl);
      const reuseValue = reusePermissionOf(currentDb);
      if (!isPgErrorCode(error, "42501") || !reuseValue) {
        await admin.end().catch(() => {});
        throw error;
      }
      if (!reuseDbAllowed(currentDb, reuseValue)) {
        await admin.end().catch(() => {});
        console.error(reuseDbDeniedReason(currentDb));
        return 1;
      }
      databaseUrl = adminUrl;
      console.log(`没有 CREATEDB 权限：复用当前库 ${currentDb}，先清空全部表`);
    } finally {
      await admin.end().catch(() => {});
    }
  } else {
    // --target 模式不建临时库：目标服务连的是现有库，脚本必须连同一个，
    // 直接用连接串。照样跑迁移、开始和结束时清空它，所以同样过清库护栏
    // （见 e2e-guard.ts），不点名这个库就不跑。
    const currentDb = databaseNameFromUrl(adminUrl);
    if (!reuseDbAllowed(currentDb, reusePermissionOf(currentDb))) {
      console.error(reuseDbDeniedReason(currentDb));
      return 1;
    }
    databaseUrl = adminUrl;
    console.log(
      `--target 模式：不建临时库，直接用连接串里的库 ${currentDb}（开始和结束时都会清空它）`,
    );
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
    if (createdDb !== undefined) {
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
    const benchPool = new Pool({ connectionString: databaseUrl });
    pool = benchPool;
    await runMigrations(benchPool);
    if (createdDb === undefined) {
      await truncateAllTables(benchPool);
    }
    const repo = new PostgresRepository(benchPool);
    const datname = databaseNameFromUrl(databaseUrl);

    // 会话签发与服务端用同一把密钥、同一个库：先写进 process.env 再调
    // commitLogin（它走 getServerRepository 的单例池，结束统一关）。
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
    const identity = pgSeedIdentity(benchPool);
    const cookies: string[] = [];
    const seededAt = new Date();
    for (let index = 1; index <= args.workers; index++) {
      const worker = await repo.createUser({
        phone: phoneOf(index),
        role: "worker",
      });
      // 资料照 smoke-prod 的口径：常驻 Ōtāhuhu、半径 50km、全部 Category
      // 与 Equipment，否则 Service Area / 类目不可见，抢单返回 404。
      await repo.saveWorkerProfile({
        userId: worker.id,
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
        categoryIds: PRESET_CATEGORIES.map((category) => category.id),
        equipment: [...EQUIPMENT_IDS],
      });
      // 抢单要求身份核验通过（否则 409 grabRejected: identityUnverified）。
      await ensureSeedVerified(identity, worker.id, seededAt);
      cookies.push(
        (await commitLogin(new Request("http://localhost/"), worker.id)).split(
          ";",
        )[0] ?? "",
      );
    }
    // 每轮新建一张 open 的单：不带 requiredCredentials，不走付款流程。
    const seededAtDate = new Date();
    const newOpenJob = (title: string, index: number) => {
      const { start, end } = benchJobWindow(index, seededAtDate);
      return repo.saveJob({
        requesterId: requester.id,
        title,
        description: { text: "Garden tidy up, weeds and lawn edges.", lang: "en" },
        price: JOB_PRICE_CENTS,
        timeWindow: { start, end },
        status: "open",
        publishedAt: new Date(),
        addressSuburb: "Ōtāhuhu",
        addressCity: "Auckland",
        category: snapshotOf(gardening),
      });
    };

    // ---- 起服务（--target 模式整段跳过：不构建、不起进程）----------------
    const ports: number[] = [];
    // 请求带的 Origin：目标是哪一个地址就是哪个 origin（同源校验拿它和
    // 目标服务的 APP_ORIGIN 比）。
    let appOrigin: string;
    if (target === undefined) {
      for (let index = 0; index < args.servers; index++) {
        ports.push(await freePort());
      }
      appOrigin = `http://127.0.0.1:${ports[0] ?? 0}`;
      // 桩要在起服务进程之前起好：子进程的环境变量指向它们（--target 模式
      // 不起服务进程，也就不起桩）。
      s3Stub = await startS3Stub();
      apiStub = await startExternalApiStub();
      console.log(`npm run build（APP_ORIGIN=${appOrigin}）……`);
      const build = await run("npm", ["run", "build"], {
        ...process.env,
        APP_ORIGIN: appOrigin,
      });
      if (!build.ok) {
        console.error(build.output);
        throw new Error("npm run build 失败");
      }
      console.log(`生产构建完成，正在起 ${args.servers} 个服务进程……`);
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
            // 地址补全与翻译的上游指向本进程的桩（假凭据打到桩，不连外网，
            // 也不读宿主机 .env）。
            ...addressFinderEnv(apiStub),
            ...googleTranslateEnv(apiStub),
            // Stripe 必填项给测试假值（缺了拒绝启动）；本压测不走收款路径。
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
            PG_POOL_MAX: String(args.poolMax),
            PG_CONNECTION_TIMEOUT_MS: String(args.connTimeoutMs),
          }),
        );
      }
      console.log(
        `生产服务就绪：${ports.map((port) => `http://127.0.0.1:${port}`).join("、")}`,
      );
    } else {
      appOrigin = target.origin;
    }

    // 每个请求打向哪里：本地起的每个服务进程一项（按序号轮流）；--target
    // 时只有目标这一项，全部打向它。
    const targets: readonly GrabRequestTarget[] = target === undefined
      ? ports.map((port) => grabRequestTarget(undefined, port))
      : [grabRequestTarget(target, 0)];

    // keep-alive 开（复现用）：socket 上限等于并发数，后一轮复用前一轮的
    // 空闲连接；关（默认）：每个请求新建连接（Connection: close）。
    const agentOptions = args.keepAlive
      ? {
          keepAlive: true,
          maxSockets: args.workers,
          maxFreeSockets: args.workers,
        }
      : { keepAlive: false, maxSockets: Infinity };
    const transports: GrabTransports = {
      "http:": { agent: newAgent(false, agentOptions), request: httpRequest },
      "https:": { agent: newAgent(true, agentOptions), request: httpsRequest },
    };
    const seenSockets = new WeakSet<Socket>();

    // accept 队列只在本地起服务时才看得到；--target 模式不采样，也不读 somaxconn。
    const somaxconn = target === undefined
      ? await readFile("/proc/sys/net/core/somaxconn", "utf8")
          .then((text) => text.trim())
          .catch(() => "未知")
      : undefined;
    // 负载在开跑前一刻读：脚本自己刚跑完构建，启动时读到的只是它自己。
    const loadavg = () =>
      os.loadavg().map((value) => value.toFixed(2)).join(" / ");
    console.log(`开跑前负载（1 / 5 / 15 分钟）：${loadavg()}`);

    let allPassed = true;
    let jobIndex = 0;
    let lastRoundEndedAt: number | undefined;
    const runRound = async (
      label: string,
      roundCookies: readonly string[],
    ): Promise<void> => {
      const job = await newOpenJob(label, jobIndex++);
      // 空闲从前一轮最后一个响应算起（建单的几毫秒扣掉），时序才准。
      if (lastRoundEndedAt !== undefined) {
        const remaining = args.idleMs - (performance.now() - lastRoundEndedAt);
        if (remaining > 0) {
          await sleep(remaining);
        }
      }
      const idleBeforeMs =
        lastRoundEndedAt === undefined
          ? undefined
          : Math.round(performance.now() - lastRoundEndedAt);
      const sampler = startSampler(benchPool, datname);
      // accept 队列读的是本机进程的 /proc/net/tcp，--target 模式做不了。
      const acceptSampler = target === undefined
        ? startAcceptQueueSampler(ports)
        : undefined;
      const results = await fireGrabRound(
        transports,
        targets,
        job.id,
        roundCookies,
        appOrigin,
        seenSockets,
      );
      lastRoundEndedAt = performance.now();
      await Promise.all([sampler.stop(), acceptSampler?.stop()]);
      const tally = printRound(
        label,
        results,
        idleBeforeMs,
        sampler.peaks,
        acceptSampler?.peak,
        somaxconn,
      );
      const keepAliveHeader = results.find(
        (result) => result.keepAliveHeader !== "",
      )?.keepAliveHeader;
      if (keepAliveHeader !== undefined) {
        console.log(`  服务端响应头 Keep-Alive：${keepAliveHeader}`);
      }
      const assignments = await assignmentCount(benchPool, job.id);
      const assignmentOk = assignments === 1;
      if (!assignmentOk) {
        allPassed = false;
      }
      console.log(
        `  这张单的 Assignment：${assignments} 条（应恰好 1 条）${assignmentOk ? "" : " ← 不符"}`,
      );
      if (!tally.passed) {
        allPassed = false;
        // 轮次不通过就按出现过的状态码给提示：403 / 400 是目标服务的
        // APP_ORIGIN 对不上（运行时的 / 构建时的，见 targetHints）；本地起
        // 的服务不会出这两种。
        if (target !== undefined) {
          for (const hint of targetHints(
            results.map((result) => result.status),
            appOrigin,
          )) {
            console.log(hint);
          }
        }
        // 500 和预期外的响应要看服务端日志；只是复用连接被重置时日志里没有东西。
        if (tally.counts.serverError > 0 || tally.counts.unexpected > 0) {
          printServerLogs(servers);
        }
      }
    };

    // --target 预检：种完数据、签好 cookie 之后、第一轮之前，带第一个
    // Worker 的会话 GET 一次目标的 /worker/jobs。不用抢单的 POST 探（那会
    // 真抢掉一张单）；不过就带着原因退出，不然库或密钥对不上时只会看到一排
    // 说不清的 unexpected。
    if (target !== undefined) {
      const address = grabRequestTarget(target, 0);
      const probeAgent = newAgent(address.protocol === "https:", {
        keepAlive: false,
      });
      let probe: TargetProbe;
      try {
        probe = await probeTarget(
          transports[address.protocol],
          probeAgent,
          address,
          cookies[0] ?? "",
        );
      } catch (error) {
        console.error(
          `--target 预检：目标连不上（${error instanceof Error ? error.message : String(error)}）。先确认目标服务已经起好，--target 的地址和端口对得上`,
        );
        return 1;
      } finally {
        void probeAgent.destroy();
      }
      const problem = probeProblem(probe);
      if (problem !== undefined) {
        console.error(problem);
        return 1;
      }
      console.log(`--target 预检通过：GET ${target.origin}/worker/jobs 返回 200`);
    }

    await runRound("第 1 轮 · 单人抢单", [cookies[0] ?? ""]);
    for (let round = 1; round <= args.rounds; round++) {
      await runRound(
        `第 ${round + 1} 轮 · ${args.workers} 个 Worker 同时抢同一张单`,
        cookies,
      );
    }

    for (const transport of Object.values(transports)) {
      void transport.agent.destroy();
    }
    console.log(
      `结束：${allPassed ? "全部轮次通过" : "有不通过的轮次"}（退出码 ${allPassed ? 0 : 1}）；结束时负载（1 / 5 / 15 分钟）：${loadavg()}`,
    );
    return allPassed ? 0 : 1;
  } catch (error) {
    console.error(String(error));
    return 1;
  } finally {
    await cleanup();
  }
}

// 直接运行才执行压测：测试 import 本文件只拿纯函数，不能顺带起服务、建库。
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
