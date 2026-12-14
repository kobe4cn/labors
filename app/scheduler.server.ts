// 调度进程入口（#662，父票 #560/#511）的纯函数部分：解析 ADVANCE_INTERVAL_MS
// 环境变量、启动前连库检查（#788）、组装并启动 #559 的 createAdvanceScheduler、
// 接 SIGTERM / SIGINT 的优雅退出（#789）。
// 定时、不重入、单轮失败兜底都在 advance-scheduler.server.ts 里，这里只做
// 接线和变量校验。
//
// import 时零副作用（不开定时器、不连库）；副作用入口在同目录的
// scheduler-cli.ts（npm run scheduler 的构建产物），测试只 import 本模块。

import type { Pool } from "pg";

import { createAdvanceScheduler } from "./advance-scheduler.server";
import type { AdvanceScheduler } from "./advance-scheduler.server";
import { formatErrorForLog } from "./db/db-error-log";
import { JOB_OPENED_CHANNEL } from "./db/job-events";
import type { PgListener } from "./db/pg-listener";

/** 间隔未设置时的默认值：每分钟推进一轮。 */
export const DEFAULT_ADVANCE_INTERVAL_MS = 60000;

/**
 * 间隔上限：Node 定时器只接受 ≤ 2^31-1 毫秒（约 24.8 天）。超过时 setInterval
 * 只发 TimeoutOverflowWarning 并改成 1 毫秒，进程变成忙循环（#781 审查实测），
 * 所以这里必须启动失败，而不是只挡安全整数范围。
 */
export const MAX_ADVANCE_INTERVAL_MS = 2_147_483_647;

// 只认十进制正整数字面量（无符号、无空白、无前导零、无科学计数），
// 再用 Number.isSafeInteger 挡超出安全整数范围的超长数字串。
const INTERVAL_PATTERN = /^[1-9]\d*$/;

/**
 * 解析调度间隔 ADVANCE_INTERVAL_MS：未设置（undefined）返回默认 60000；
 * 否则必须是正整数字符串，且不超过定时器上限 MAX_ADVANCE_INTERVAL_MS。非法值一律抛错，错误信息
 * 只写变量名、不回显原值（环境变量可能带敏感字符，也不给攻击者探测
 * 回显渠道）。
 */
export function parseAdvanceIntervalMs(raw: unknown): number {
  if (raw === undefined) {
    return DEFAULT_ADVANCE_INTERVAL_MS;
  }
  if (typeof raw !== "string" || !INTERVAL_PATTERN.test(raw)) {
    throw new Error("ADVANCE_INTERVAL_MS 非法：必须是正整数（毫秒）");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error("ADVANCE_INTERVAL_MS 非法：超出安全整数范围");
  }
  if (value > MAX_ADVANCE_INTERVAL_MS) {
    throw new Error("ADVANCE_INTERVAL_MS 非法：超出定时器上限（2147483647 毫秒）");
  }
  return value;
}

/**
 * 启动调度器：先打一行启动日志（含间隔毫秒数，运维确认生效配置用），
 * 再创建并启动 #559 的调度器。已决定（#560）：启动后过一个间隔才跑
 * 第一轮，不在启动时立即 advance。
 */
export function startScheduler(opts: {
  advance: () => Promise<void>;
  intervalMs: number;
  log?: (line: string) => void;
}): AdvanceScheduler {
  const log = opts.log ?? ((line: string) => console.error(line));
  log(`[scheduler] 定时推进已启动：每 ${opts.intervalMs} 毫秒执行一次 advanceToNow`);
  const scheduler = createAdvanceScheduler({ ...opts, log });
  scheduler.start();
  return scheduler;
}

/**
 * 启动前的连库检查（#788，#781 审查）：执行一次 SELECT 1，连不上
 * （DATABASE_URL 配错：密码错、地址连不上……）返回 false，让调度进程入口
 * 关池、以退出码 1 退出、不启动定时器——否则进程照常驻留，每轮只记一次
 * 认证失败，容器不重启也不告警。成功返回 true，照常启动。
 * 日志走 formatErrorForLog：pg 认证失败的 message 带用户名、不带密码，
 * 但不直接打整个错误对象（stack / pool.options 可能藏连接串）。
 */
export async function checkDatabase(
  pool: Pick<Pool, "query">,
  log: (line: string) => void = (line: string) => console.error(line),
): Promise<boolean> {
  try {
    await pool.query("SELECT 1");
    return true;
  } catch (error) {
    log(`[scheduler] 连库检查失败：${formatErrorForLog(error)}`);
    return false;
  }
}

/**
 * 调度进程启动的分支逻辑（#788）：先连库检查，失败时关连接池、返回退出码 1、
 * 不启动定时器；成功时启动定时器、返回 undefined（进程常驻）。依赖全部注入，
 * scheduler-cli.ts 只负责把真实的连接池、关池函数和 startScheduler 传进来，
 * 并把返回值写进 process.exitCode——这样「失败时退出码为 1、关池、不起定时器」
 * 有测试守着，而不只靠手工验证。
 */
export async function bootScheduler(deps: {
  check: () => Promise<boolean>;
  close: () => Promise<void>;
  start: () => void;
}): Promise<number | undefined> {
  if (!(await deps.check())) {
    await deps.close();
    return 1;
  }
  deps.start();
  return undefined;
}

/**
 * 等首次 LISTEN 完成（#1167）：失败时先停 listener（清掉它已排的重连
 * setTimeout）、停调度器（startScheduler 已起的 setInterval）、关连接池，
 * 再返回退出码 1——否则定时器和重连循环让事件循环一直活着，只设
 * process.exitCode 进程退不出去。成功时返回 undefined（进程常驻）。失败
 * 原因由 listener 自己记日志（只写 channel 和 error.code / message），这里
 * 不再打。依赖全部注入，写法同 bootScheduler。
 */
export async function awaitListenerReady(deps: {
  ready: Promise<void>;
  stopListener: () => Promise<void>;
  stopScheduler: () => Promise<void>;
  close: () => Promise<void>;
}): Promise<number | undefined> {
  try {
    await deps.ready;
    return undefined;
  } catch {
    await deps.stopListener();
    await deps.stopScheduler();
    await deps.close();
    return 1;
  }
}

/** 优雅退出等在飞一轮的上限（#789）：给编排器随后的强制终止留余量。 */
export const SHUTDOWN_TIMEOUT_MS = 25_000;

/**
 * 生成 SIGTERM / SIGINT 的优雅退出处理器（#789）：停表、等在飞的那一轮
 * 结束，按时结束后关连接池、exit(0)；超过 timeoutMs 还没结束，由超时回调
 * 记一行日志（只写信号名和毫秒数，不带业务数据）、exit(1)。超时后不再等
 * close——pool.end() 会等借出去的连接还回来，可能一直挂住；也不能只让
 * 超时 Promise 去 race 后再分支：那样超时定时器 late 触发时只是没人理，
 * 漏掉 clearTimeout 也测不出来。幂等：第二次调用直接返回，所以 CLI 用
 * process.on 注册（once 会让第二个信号落回 Node 默认处理直接杀进程，退出码
 * 143/130）。exit 必须注入：测试不能真调 process.exit。
 */
export function createShutdown(opts: {
  scheduler: Pick<AdvanceScheduler, "stop">;
  close: () => Promise<void>;
  timeoutMs: number;
  exit: (code: number) => void;
  log?: (line: string) => void;
}): (signal: string) => Promise<void> {
  const log = opts.log ?? ((line: string) => console.error(line));
  let stopping = false;
  return async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      try {
        log(`[scheduler] 收到 ${signal}，等待本轮结束超过 ${opts.timeoutMs} 毫秒，强制退出`);
      } catch {
        // 日志通道自身抛错也不能吞掉 exit(1)（照 runRound 的兜法）。
      }
      opts.exit(1);
    }, opts.timeoutMs);
    // stop() 永不 reject（advance-scheduler.server.ts 的契约），不用兜。
    await opts.scheduler.stop();
    if (timedOut) return;
    // 不清的话超时回调还会触发 exit(1)（或在进程里白挂 25 秒）。
    clearTimeout(timeout);
    await opts.close();
    opts.exit(0);
  };
}

/**
 * 调度进程的启动接线（#1167）：连库检查（bootScheduler）→ 按 intervalMs
 * 启动调度器（定时扫描兜底）→ LISTEN JOB_OPENED_CHANNEL，收到 NOTIFY
 * 立即 trigger 一轮推进 → 等首次 LISTEN 完成（awaitListenerReady）→
 * 生成优雅退出处理器，退出时先停 listener（独立 Client，不在 close 关的
 * 池里）再停调度器。启动失败返回 { exitCode }，成功返回 { shutdown }
 * 交给 CLI 注册信号。依赖全部注入：scheduler-cli.ts 只传真实的连接池、
 * createPgListener 和 process.exit，接线有测试守着。
 */
export async function bootSchedulerWithListener(deps: {
  intervalMs: number;
  advance: () => Promise<void>;
  check: () => Promise<boolean>;
  close: () => Promise<void>;
  createListener: (opts: {
    channel: string;
    onNotify: () => void;
  }) => PgListener;
  exit: (code: number) => void;
  timeoutMs?: number;
  startScheduler?: typeof startScheduler;
  log?: (line: string) => void;
}): Promise<
  { exitCode: number } | { shutdown: (signal: string) => Promise<void> }
> {
  const log = deps.log ?? ((line: string) => console.error(line));
  const start = deps.startScheduler ?? startScheduler;
  let scheduler: AdvanceScheduler | undefined;
  const bootExitCode = await bootScheduler({
    check: deps.check,
    close: deps.close,
    start: () => {
      scheduler = start({ advance: deps.advance, intervalMs: deps.intervalMs });
    },
  });
  if (bootExitCode !== undefined) return { exitCode: bootExitCode };
  // bootScheduler 返回 undefined 意味着 start 已执行；再判一次只为收窄类型。
  if (scheduler === undefined) return { exitCode: 1 };
  const runningScheduler = scheduler;
  const listener = deps.createListener({
    channel: JOB_OPENED_CHANNEL,
    onNotify: () => runningScheduler.trigger(),
  });
  // 首次 LISTEN 失败：停 listener 的重连、停调度器的定时器、关池，退出码 1。
  const listenExitCode = await awaitListenerReady({
    ready: listener.ready,
    stopListener: () => listener.stop(),
    stopScheduler: () => runningScheduler.stop(),
    close: deps.close,
  });
  if (listenExitCode !== undefined) return { exitCode: listenExitCode };
  log(
    `[scheduler] 已 LISTEN ${JOB_OPENED_CHANNEL}，新 Job 通知即时触发推进（定时扫描兜底）`,
  );
  const shutdown = createShutdown({
    scheduler: {
      stop: async () => {
        await listener.stop();
        await runningScheduler.stop();
      },
    },
    close: deps.close,
    timeoutMs: deps.timeoutMs ?? SHUTDOWN_TIMEOUT_MS,
    exit: deps.exit,
    log,
  });
  return { shutdown };
}
