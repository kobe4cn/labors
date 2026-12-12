// 调度进程入口（#662，父票 #560/#511）的纯函数部分：解析 ADVANCE_INTERVAL_MS
// 环境变量、组装并启动 #559 的 createAdvanceScheduler。定时、不重入、单轮失败
// 兜底都在 advance-scheduler.server.ts 里，这里只做接线和变量校验。
//
// import 时零副作用（不开定时器、不连库）；副作用入口在同目录的
// scheduler-cli.ts（npm run scheduler 的构建产物），测试只 import 本模块。

import { createAdvanceScheduler } from "./advance-scheduler.server";
import type { AdvanceScheduler } from "./advance-scheduler.server";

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
