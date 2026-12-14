// 调度进程健康检查（#790，父票 #567/#560）的纯函数部分：解析
// ADVANCE_STALE_AFTER_MS 阈值变量、按 system_state.last_advanced_at 距今
// 判定调度进程是否还在推进。CLI（scheduler-health-cli.ts，npm run
// scheduler:health）和 Web 的 /healthz 路由（app/routes/healthz.ts，#791）
// 都复用这里。
//
// 注意：本模块会被 app/routes/ 引用，不能 import scheduler.server
// （conventions.test.ts 禁止 Web 入口引用调度器），也不能起 setInterval；
// 与调度器共用的「正整数解析」正则在这里各留一份。

/** 阈值未设置时的默认值：10 分钟（默认推进间隔 60 秒的 10 倍）。 */
export const DEFAULT_STALE_AFTER_MS = 600000;

// 只认十进制正整数字面量（无符号、无空白、无前导零、无科学计数），
// 再用 Number.isSafeInteger 挡超出安全整数范围的超长数字串。
// 不起定时器，没有 ADVANCE_INTERVAL_MS 那样的 2^31-1 上限。
const STALE_PATTERN = /^[1-9]\d*$/;

/**
 * 解析健康检查阈值 ADVANCE_STALE_AFTER_MS：未设置（undefined）返回默认
 * 600000；否则必须是正整数字符串（毫秒）。非法值一律抛错，错误信息
 * 只写变量名、不回显原值（环境变量可能带敏感字符，也不给攻击者探测
 * 回显渠道）。
 */
export function parseStaleAfterMs(raw: unknown): number {
  if (raw === undefined) {
    return DEFAULT_STALE_AFTER_MS;
  }
  if (typeof raw !== "string" || !STALE_PATTERN.test(raw)) {
    throw new Error("ADVANCE_STALE_AFTER_MS 非法：必须是正整数（毫秒）");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error("ADVANCE_STALE_AFTER_MS 非法：超出安全整数范围");
  }
  return value;
}

/** checkAdvanceHealth 的判定结果；lagSeconds 为 null 表示从未推进过。 */
export interface AdvanceHealth {
  ok: boolean;
  lagSeconds: number | null;
}

/**
 * 判定调度进程是否健康：从未推进，或 lastAdvancedAt 与 now 的距离超过
 * staleAfterMs，就不健康；落后、超前两个方向都比，正好等于阈值算健康。
 * 超前也要比（#895）：lastAdvancedAt 比当前时间晚很多，是调度机器的时钟
 * 走快后被校回——此后每轮 advanceToNow 都抛 clock moved backwards，
 * last_advanced_at 停在那个未来值上不再更新，推进其实是停的。只小幅超前
 * （两台机器的时钟差）仍算健康。
 * lagSeconds 按毫秒差向下取整；超前时钳到 0，不出现负数。
 */
export function checkAdvanceHealth(
  lastAdvancedAt: Date | undefined,
  now: Date,
  staleAfterMs: number,
): AdvanceHealth {
  if (lastAdvancedAt === undefined) {
    return { ok: false, lagSeconds: null };
  }
  // ok 用没钳过的带符号差判：钳到 0 之后就看不出时钟超前超过阈值。
  const diffMs = now.getTime() - lastAdvancedAt.getTime();
  return {
    ok: diffMs <= staleAfterMs && diffMs >= -staleAfterMs,
    lagSeconds: Math.floor(Math.max(diffMs, 0) / 1000),
  };
}

/**
 * 一行健康检查输出（stdout，给部署平台的健康检查读）：只含距上次推进的
 * 秒数和阈值秒数，不含任何业务数据。
 */
export function formatHealthLine(result: AdvanceHealth, staleAfterMs: number): string {
  const thresholdSeconds = Math.floor(staleAfterMs / 1000);
  if (result.lagSeconds === null) {
    return `从未推进 / 阈值 ${thresholdSeconds} 秒`;
  }
  return `距上次推进 ${result.lagSeconds} 秒 / 阈值 ${thresholdSeconds} 秒`;
}
