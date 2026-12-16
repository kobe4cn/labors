import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  checkAdvanceHealth,
  formatHealthLine,
  parseStaleAfterMs,
} from "./scheduler-health";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "./test/malicious-inputs";

// 调度进程健康检查（#790，父票 #567/#560）纯函数部分的单元测试：阈值变量
// 解析规则 + checkAdvanceHealth 的判定（滞后、时钟超前两个方向和从未推进）
// + formatHealthLine 只含数字和固定文字。CLI 入口（scheduler-health-cli.ts）
// 有顶层副作用不能在测试进程里 import，行为由「手工验证」覆盖；它的
// 语句超时常量（#1742）按值和用法读源码断言。Web 的 /healthz 路由
// （app/routes/healthz.ts，#791）复用本模块。

/** 断言解析抛错，且错误信息含变量名、不回显原值。 */
function expectRejectedStale(raw: unknown, echoed: string) {
  let message = "";
  try {
    parseStaleAfterMs(raw);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message, `输入 ${echoed} 应抛错`).toMatch(/ADVANCE_STALE_AFTER_MS/);
  // 空串是任何串的子串，跳过回显检查（抛错 + 变量名已覆盖）。
  if (echoed !== "") {
    expect(message).not.toContain(echoed);
  }
}

describe("parseStaleAfterMs", () => {
  it("未设置（undefined）返回默认 600000", () => {
    expect(parseStaleAfterMs(undefined)).toBe(600000);
  });

  it.each([
    { label: "默认值写法 600000", raw: "600000" },
    { label: "最小正整数 1", raw: "1" },
    // 与 ADVANCE_INTERVAL_MS 不同：这里不起定时器，没有 2^31-1 上限，
    // 只受安全整数范围约束。
    { label: "超出定时器上限的 2147483648 也合法", raw: "2147483648" },
    { label: "最大安全整数 9007199254740991", raw: "9007199254740991" },
  ])("合法值 $label：解析成毫秒数", ({ raw }) => {
    expect(parseStaleAfterMs(raw)).toBe(Number(raw));
  });

  it.each([
    { label: "负数 -1", raw: "-1" },
    { label: "小数 1.5", raw: "1.5" },
    { label: "0（已决定算非法）", raw: "0" },
    { label: "非数字 abc", raw: "abc" },
    { label: "空串", raw: "" },
    { label: "带空白「 600000」", raw: " 600000" },
    { label: "科学计数 1e3", raw: "1e3" },
    { label: "超出安全整数范围 99999999999999999999", raw: "99999999999999999999" },
    { label: "前导零 0600000", raw: "0600000" },
    { label: "带加号 +600000", raw: "+600000" },
  ])("$label：抛错且错误信息只含变量名、不回显原值", ({ raw }) => {
    expectRejectedStale(raw, raw);
  });

  // 票里点名的两种非字符串：数字 600000、数组 ["600000"]（Number 强转后
  // 正好是合法值，最容易被误放行）。
  it.each([
    { label: "数字 600000", value: 600000 as unknown },
    { label: '数组 ["600000"]', value: ["600000"] as unknown },
  ])("$label：非字符串一律抛错", ({ value }) => {
    expectRejectedStale(value, "600000");
  });

  // 以下复用共用恶意输入用例集（#119），只断言抛错：环境变量理应是
  // string，但解析函数不做类型检查就会把这些值强转后放行。
  it.each(controlChars)("$label：一律抛错", ({ value }) => {
    expectRejectedStale(value, value);
  });

  // 反斜杠 / 非 ASCII 近形字符（全角数字等）同样过不了 ASCII 数字正则。
  it.each(slashBackslash)("$label：一律抛错", ({ value }) => {
    expectRejectedStale(value, value);
  });

  // 协议和 @ 形式（//user@evil.com 等）同样过不了 ASCII 数字正则。
  it.each(protocolAndAt)("$label：一律抛错", ({ value }) => {
    expectRejectedStale(value, value);
  });

  it.each(nonAsciiLookalikes)("$label：一律抛错", ({ value }) => {
    expectRejectedStale(value, value);
  });

  it.each(emptyAndLong)("$label：一律抛错", ({ value }) => {
    expectRejectedStale(value, value);
  });

  // nonStrings 里的 undefined 是「未设置」，走默认值分支（上面已单独测），
  // 这里剔除后断言其余非字符串一律抛错、不抛 TypeError。
  it.each(nonStrings.filter(({ value }) => value !== undefined))(
    "$label：一律抛错，不抛 TypeError",
    ({ value }) => {
      expectRejectedStale(value, String(value));
    },
  );
});

describe("checkAdvanceHealth", () => {
  const now = new Date("2026-12-12T00:00:00Z");

  it("刚推进（lag 0）：健康，lagSeconds 0", () => {
    expect(checkAdvanceHealth(now, now, 600000)).toEqual({
      ok: true,
      lagSeconds: 0,
    });
  });

  it("距上次推进不足一秒：lagSeconds 向下取整为 0", () => {
    expect(
      checkAdvanceHealth(new Date(now.getTime() - 999), now, 600000),
    ).toEqual({ ok: true, lagSeconds: 0 });
  });

  it("正好到阈值：算健康（边界含等于）", () => {
    expect(
      checkAdvanceHealth(new Date(now.getTime() - 600000), now, 600000),
    ).toEqual({ ok: true, lagSeconds: 600 });
  });

  it("超过阈值 1 毫秒：不健康", () => {
    expect(
      checkAdvanceHealth(new Date(now.getTime() - 600001), now, 600000),
    ).toEqual({ ok: false, lagSeconds: 600 });
  });

  it("从未推进（undefined）：不健康，lagSeconds null", () => {
    expect(checkAdvanceHealth(undefined, now, 600000)).toEqual({
      ok: false,
      lagSeconds: null,
    });
  });

  // 时钟超前（#895）：lastAdvancedAt 由调度机器的时钟写，比 now 还晚。小幅
  // 超前是两台机器的时钟差，算健康；超前超过阈值说明调度机器的时钟走快后
  // 被校回——此后每轮 advanceToNow 都抛 clock moved backwards，
  // last_advanced_at 停在那个未来值上不再更新，推进其实是停的。
  it("时钟小幅超前 5 秒（读的机器时钟比调度机器慢）：lag 钳到 0、算健康", () => {
    expect(
      checkAdvanceHealth(new Date(now.getTime() + 5000), now, 600000),
    ).toEqual({ ok: true, lagSeconds: 0 });
  });

  it("时钟超前正好到阈值（超前 600000 毫秒）：算健康（边界含等于）", () => {
    expect(
      checkAdvanceHealth(new Date(now.getTime() + 600000), now, 600000),
    ).toEqual({ ok: true, lagSeconds: 0 });
  });

  it("时钟超前超过阈值 1 毫秒（超前 600001 毫秒）：不健康，lagSeconds 仍钳到 0", () => {
    expect(
      checkAdvanceHealth(new Date(now.getTime() + 600001), now, 600000),
    ).toEqual({ ok: false, lagSeconds: 0 });
  });
});

describe("checkAdvanceHealth 的结果喂给 formatHealthLine（CLI 的输出行）", () => {
  const now = new Date("2026-12-12T00:00:00Z");

  // runbook「以退出码为准」的依据：不健康的两种边界，输出行看不出异常。
  it("滞后超过阈值 1 毫秒：输出与正好到阈值（健康）时一字不差，只有 ok 不同", () => {
    const atThreshold = checkAdvanceHealth(
      new Date(now.getTime() - 600000),
      now,
      600000,
    );
    const over = checkAdvanceHealth(
      new Date(now.getTime() - 600001),
      now,
      600000,
    );

    expect(atThreshold.ok).toBe(true);
    expect(over.ok).toBe(false);
    expect(formatHealthLine(atThreshold, 600000)).toBe(
      "距上次推进 600 秒 / 阈值 600 秒",
    );
    expect(formatHealthLine(over, 600000)).toBe(
      "距上次推进 600 秒 / 阈值 600 秒",
    );
  });

  it("时钟超前超过阈值：显示「距上次推进 0 秒」，单看文字看不出不健康", () => {
    const ahead = checkAdvanceHealth(
      new Date(now.getTime() + 600001),
      now,
      600000,
    );

    expect(ahead.ok).toBe(false);
    expect(formatHealthLine(ahead, 600000)).toBe(
      "距上次推进 0 秒 / 阈值 600 秒",
    );
  });
});

describe("formatHealthLine", () => {
  it("有推进记录：一行「距上次推进 N 秒 / 阈值 M 秒」", () => {
    expect(formatHealthLine({ ok: true, lagSeconds: 600 }, 600000)).toBe(
      "距上次推进 600 秒 / 阈值 600 秒",
    );
  });

  it("不健康时同一格式（退出码之外单看文字分不出健康与否）", () => {
    expect(formatHealthLine({ ok: false, lagSeconds: 721 }, 600000)).toBe(
      "距上次推进 721 秒 / 阈值 600 秒",
    );
  });

  it("阈值不是整秒：阈值秒数向下取整（1500ms 显示 1 秒，判定仍以毫秒为准）", () => {
    expect(formatHealthLine({ ok: true, lagSeconds: 1 }, 1500)).toBe(
      "距上次推进 1 秒 / 阈值 1 秒",
    );
  });

  it("从未推进：「从未推进 / 阈值 M 秒」", () => {
    expect(formatHealthLine({ ok: false, lagSeconds: null }, 600000)).toBe(
      "从未推进 / 阈值 600 秒",
    );
  });

  it("只有数字和固定文字：不含业务数据、不含变量原值", () => {
    const line = formatHealthLine({ ok: false, lagSeconds: 9 }, 30000);
    // 只允许中文、数字、空格、斜杠——出现其他字符（字母、标点）即失败。
    expect(line).toMatch(/^[一-龥\d /]+$/);
    expect(line).toBe("距上次推进 9 秒 / 阈值 30 秒");
  });
});

describe("scheduler-health-cli 的语句超时常量（#1742）", () => {
  // CLI 入口顶层有副作用（读库、设退出码），不能在测试进程里 import：
  // 读源码断言常量的值和用法（照 infra-conventions.test.ts 读源码的写法）。
  const cli = readFileSync(new URL("scheduler-health-cli.ts", import.meta.url), "utf8");

  it("读 system_state 传 statementTimeoutMs，值小于 ECS healthCheck 的 10 秒", () => {
    const defined = /SCHEDULER_HEALTH_STATEMENT_TIMEOUT_MS = (\d+)/.exec(cli);
    expect(defined).not.toBeNull();
    const timeoutMs = Number(defined?.[1]);
    expect(timeoutMs).toBeGreaterThan(0);
    // infra/ecs.tf 的 healthCheck timeout = 10 秒：CLI 整个进程（建连
    // connectionTimeoutMillis 5 秒 + 这条查询超时）必须在内返回。
    expect(timeoutMs).toBeLessThan(10000);
    // 常量确实用在读 system_state 的那次查询上，删掉传参会让这里变红。
    expect(cli).toContain(
      "getSystemState({\n    statementTimeoutMs: SCHEDULER_HEALTH_STATEMENT_TIMEOUT_MS,\n  })",
    );
  });
});
