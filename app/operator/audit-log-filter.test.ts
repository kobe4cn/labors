// parseAuditLogFilter × 恶意输入用例集（#3178，Audit Log 10c/11）：URL
// query 全部不可信，非法值一律回落「不筛选」或第 1 页，不抛错（路由不会
// 因此 500）。类别照 app/test/malicious-inputs.ts：每个参数一个 describe、
// 每个类别一个 it.each；nonStrings 用 URLSearchParams 表达不出（值恒为
// 字符串），改测重复参数取第一个、缺参数不筛选。另测：清单外 action 忽略、
// 不存在的日期不筛选、NZ 日界（to 当天包含）、from 晚于 to 时原样传给存储
// （在 InMemoryAuditLog 上断言结果为空）。
import { describe, expect, it } from "vitest";

import { InMemoryAuditLog } from "../core/audit-log";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { nzLocalToUtc } from "../i18n/nz-time";
import { parseAuditLogFilter } from "./audit-log-filter";

/** 字符串类恶意用例（nonStrings 见各参数的「重复参数 / 缺参数」用例）。 */
const STRING_CATEGORIES = [
  ["控制字符", controlChars],
  ["反斜杠与斜杠", slashBackslash],
  ["协议与 @", protocolAndAt],
  ["非 ASCII 近形字符", nonAsciiLookalikes],
  ["空串与超长串", emptyAndLong],
  ["合并用例集", allMaliciousStrings],
] as const;

/** 合法值：user id（种子账号口径）、org id（uuid）、资金类动作码、日期。 */
const ACTOR_OK = "worker-1";
const ORG_ID = "123e4567-e89b-12d3-a456-426614174000";
const ACTION_OK = "payout.run";
const DAY_OK = "2026-12-01";

describe("parseAuditLogFilter：actor", () => {
  for (const [category, cases] of STRING_CATEGORIES) {
    it.each(cases)(`${category} %s：回落为不筛选`, ({ value }) => {
      const parsed = parseAuditLogFilter(
        new URLSearchParams([["actor", value]]),
      );
      expect(parsed.filter.actorUserId).toBeUndefined();
      expect(parsed.active).toEqual({});
    });
  }

  it("合法 user id：采用进 filter 与 active", () => {
    const parsed = parseAuditLogFilter(
      new URLSearchParams({ actor: ACTOR_OK }),
    );
    expect(parsed.filter.actorUserId).toBe(ACTOR_OK);
    expect(parsed.active).toEqual({ actor: ACTOR_OK });
  });

  it("重复参数取 get() 的第一个，行为确定", () => {
    const parsed = parseAuditLogFilter(
      new URLSearchParams([
        ["actor", ACTOR_OK],
        ["actor", "\t"],
      ]),
    );
    expect(parsed.filter.actorUserId).toBe(ACTOR_OK);
  });

  it("缺参数：不筛选", () => {
    const parsed = parseAuditLogFilter(
      new URLSearchParams(`subject=${ORG_ID}`),
    );
    expect(parsed.filter.actorUserId).toBeUndefined();
  });
});

describe("parseAuditLogFilter：subject", () => {
  for (const [category, cases] of STRING_CATEGORIES) {
    it.each(cases)(`${category} %s：回落为不筛选`, ({ value }) => {
      const parsed = parseAuditLogFilter(
        new URLSearchParams([["subject", value]]),
      );
      expect(parsed.filter.subjectId).toBeUndefined();
      expect(parsed.active).toEqual({});
    });
  }

  it("合法 id（org 的 uuid）：采用进 filter 与 active", () => {
    const parsed = parseAuditLogFilter(
      new URLSearchParams({ subject: ORG_ID }),
    );
    expect(parsed.filter.subjectId).toBe(ORG_ID);
    expect(parsed.active).toEqual({ subject: ORG_ID });
  });

  it("重复参数取第一个，缺参数不筛选", () => {
    const first = parseAuditLogFilter(
      new URLSearchParams([
        ["subject", ORG_ID],
        ["subject", "x".repeat(200)],
      ]),
    );
    expect(first.filter.subjectId).toBe(ORG_ID);
    const missing = parseAuditLogFilter(new URLSearchParams("actor=worker-1"));
    expect(missing.filter.subjectId).toBeUndefined();
  });
});

describe("parseAuditLogFilter：action", () => {
  for (const [category, cases] of STRING_CATEGORIES) {
    it.each(cases)(`${category} %s：清单外忽略，回落为不筛选`, ({ value }) => {
      const parsed = parseAuditLogFilter(
        new URLSearchParams([["action", value]]),
      );
      expect(parsed.filter.action).toBeUndefined();
      expect(parsed.active).toEqual({});
    });
  }

  it.each([
    ["清单里没有的码", "nope"],
    ["大小写不同", "PAYOUT.RUN"],
    ["分隔点不对", "payout_run"],
    ["带尾部空白", "payout.run "],
  ])("%s：忽略", (_label, action) => {
    const parsed = parseAuditLogFilter(new URLSearchParams({ action }));
    expect(parsed.filter.action).toBeUndefined();
    expect(parsed.active).toEqual({});
  });

  it("清单里的码（含资金类）：解析层不区分权限，照常采用", () => {
    const parsed = parseAuditLogFilter(new URLSearchParams({ action: ACTION_OK }));
    expect(parsed.filter.action).toBe(ACTION_OK);
    expect(parsed.active).toEqual({ action: ACTION_OK });
  });

  it("重复参数取第一个，缺参数不筛选", () => {
    const parsed = parseAuditLogFilter(
      new URLSearchParams([
        ["action", ACTION_OK],
        ["action", "nope"],
      ]),
    );
    expect(parsed.filter.action).toBe(ACTION_OK);
    const missing = parseAuditLogFilter(new URLSearchParams());
    expect(missing.filter.action).toBeUndefined();
  });
});

describe("parseAuditLogFilter：from / to", () => {
  for (const [name] of [["from"], ["to"]] as const) {
    for (const [category, cases] of STRING_CATEGORIES) {
      it.each(cases)(`${name} ${category} %s：回落为不筛选`, ({ value }) => {
        const parsed = parseAuditLogFilter(
          new URLSearchParams([[name, value]]),
        );
        expect(parsed.filter.from).toBeUndefined();
        expect(parsed.filter.to).toBeUndefined();
        expect(parsed.active).toEqual({});
      });
    }
  }

  it("合法 from：换算成 NZ 当天 00:00 的 UTC", () => {
    const parsed = parseAuditLogFilter(new URLSearchParams({ from: DAY_OK }));
    expect(parsed.filter.from).toEqual(nzLocalToUtc(DAY_OK, "00:00"));
    expect(parsed.filter.to).toBeUndefined();
    expect(parsed.active).toEqual({ from: DAY_OK });
  });

  it.each([
    // 夏令时结束日（25 小时）：起点 NZDT +13，终点次日 NZST +12
    ["2026-04-05", "2026-04-04T11:00:00.000Z", "2026-04-05T12:00:00.000Z"],
    // 夏令时开始日（23 小时）：起点 NZST +12，终点次日 NZDT +13
    ["2026-09-27", "2026-09-26T12:00:00.000Z", "2026-09-27T11:00:00.000Z"],
  ])("夏令时切换日 %s：from / to 按 NZ 日界换算", (day, fromIso, toIso) => {
    const parsed = parseAuditLogFilter(
      new URLSearchParams({ from: day, to: day }),
    );
    expect(parsed.filter.from?.toISOString()).toBe(fromIso);
    expect(parsed.filter.to?.toISOString()).toBe(toIso);
  });

  it("合法 to：换算成 NZ 次日 00:00 的 UTC，to 当天因此包含", () => {
    const parsed = parseAuditLogFilter(new URLSearchParams({ to: DAY_OK }));
    expect(parsed.filter.to).toEqual(nzLocalToUtc("2026-12-02", "00:00"));
    expect(parsed.active).toEqual({ to: DAY_OK });
  });

  it.each([
    ["格式不是 YYYY-MM-DD", "2026-1-1"],
    ["日期不存在（02-30）", "2026-02-30"],
    ["月份越界", "2026-13-01"],
  ])("%s：isValidDayKey 拒掉，不筛选", (_label, day) => {
    const parsed = parseAuditLogFilter(
      new URLSearchParams({ from: day, to: day }),
    );
    expect(parsed.filter.from).toBeUndefined();
    expect(parsed.filter.to).toBeUndefined();
    expect(parsed.active).toEqual({});
  });

  it("重复参数取第一个，缺参数不筛选", () => {
    const parsed = parseAuditLogFilter(
      new URLSearchParams([
        ["from", DAY_OK],
        ["from", "2026-99-99"],
      ]),
    );
    expect(parsed.filter.from).toEqual(nzLocalToUtc(DAY_OK, "00:00"));
    const missing = parseAuditLogFilter(new URLSearchParams());
    expect(missing.filter.from).toBeUndefined();
    expect(missing.filter.to).toBeUndefined();
  });
});

describe("parseAuditLogFilter：page", () => {
  for (const [category, cases] of STRING_CATEGORIES) {
    it.each(cases)(`${category} %s：回落第 1 页`, ({ value }) => {
      const parsed = parseAuditLogFilter(new URLSearchParams({ page: value }));
      expect(parsed.page).toBe(1);
    });
  }

  it.each([
    ["非数字", "abc", 1],
    ["0", "0", 1],
    ["负数", "-3", 1],
    ["小数向下取整", "2.9", 2],
    ["合法页码", "3", 3],
    ["超大值压到上限", "99999", 10000],
  ])("%s（%s）：回落第 1 页或取整", (_label, page, expected) => {
    const parsed = parseAuditLogFilter(new URLSearchParams({ page }));
    expect(parsed.page).toBe(expected);
  });

  it("重复参数取第一个，缺参数第 1 页", () => {
    const parsed = parseAuditLogFilter(
      new URLSearchParams([
        ["page", "2"],
        ["page", "9"],
      ]),
    );
    expect(parsed.page).toBe(2);
    expect(parseAuditLogFilter(new URLSearchParams()).page).toBe(1);
  });
});

/** InMemoryAuditLog：按给定的 UTC 时刻逐条写入记录（clock 逐次取值）。 */
async function auditLogAt(instants: readonly string[]): Promise<InMemoryAuditLog> {
  let index = 0;
  const audit = new InMemoryAuditLog({
    now: () =>
      new Date(Date.parse(instants[Math.min(index, instants.length - 1)]!)),
  });
  for (let i = 0; i < instants.length; i++) {
    index = i;
    await audit.record([
      {
        action: "identity.approve",
        actor: { kind: "system" },
        subject: null,
        object: null,
        scopeOrganizationId: null,
        reason: null,
      },
    ]);
  }
  return audit;
}

describe("parseAuditLogFilter：新西兰日界", () => {
  it("to 当天包含：NZ 12-01 当天最后一刻算内，次日第一刻算外", async () => {
    const audit = await auditLogAt([
      "2026-11-30T10:59:00Z", // NZ 2026-12-01 23:59（当天最后一刻）
      "2026-12-01T11:01:00Z", // NZ 2026-12-02 00:01（次日第一刻）
    ]);
    const { filter } = parseAuditLogFilter(
      new URLSearchParams({ to: "2026-12-01" }),
    );

    const result = await audit.list(filter, { page: 1, pageSize: 50 });

    expect(result.total).toBe(1);
  });

  it("from 当天包含：NZ 12-01 当天第一刻算内，前一天最后一刻算外", async () => {
    const audit = await auditLogAt([
      "2026-11-30T11:00:00Z", // NZ 2026-12-01 00:00（当天第一刻）
      "2026-11-30T10:59:00Z", // NZ 2026-11-30 23:59（前一天最后一刻）
    ]);
    const { filter } = parseAuditLogFilter(
      new URLSearchParams({ from: "2026-12-01" }),
    );

    const result = await audit.list(filter, { page: 1, pageSize: 50 });

    expect(result.total).toBe(1);
  });

  it("from 晚于 to：原样传给存储，结果为空不报错", async () => {
    const audit = await auditLogAt(["2026-12-01T00:00:00Z"]);
    const { filter } = parseAuditLogFilter(
      new URLSearchParams({ from: "2026-12-10", to: "2026-12-01" }),
    );
    expect(filter.from!.getTime()).toBeGreaterThan(filter.to!.getTime());

    const result = await audit.list(filter, { page: 1, pageSize: 50 });

    expect(result.total).toBe(0);
  });

  it("from + to 同给：区间 [from, to) 内的记录返回", async () => {
    const audit = await auditLogAt([
      "2026-11-30T10:00:00Z", // 区间前
      "2026-12-01T05:00:00Z", // 区间内（NZ 12-01 18:00）
      "2026-12-02T00:00:00Z", // 区间后（NZ 12-02 13:00）
    ]);
    const { filter } = parseAuditLogFilter(
      new URLSearchParams({ from: "2026-12-01", to: "2026-12-01" }),
    );

    const result = await audit.list(filter, { page: 1, pageSize: 50 });

    expect(result.total).toBe(1);
  });
});

describe("parseAuditLogFilter：组合", () => {
  it("全部参数合法时 filter 与 active 一一对应，page 独立解析", () => {
    const parsed = parseAuditLogFilter(
      new URLSearchParams({
        actor: ACTOR_OK,
        subject: ORG_ID,
        action: ACTION_OK,
        from: DAY_OK,
        to: DAY_OK,
        page: "2",
      }),
    );
    expect(parsed.filter).toEqual({
      actorUserId: ACTOR_OK,
      subjectId: ORG_ID,
      action: ACTION_OK,
      from: nzLocalToUtc(DAY_OK, "00:00"),
      to: nzLocalToUtc("2026-12-02", "00:00"),
    });
    expect(parsed.active).toEqual({
      actor: ACTOR_OK,
      subject: ORG_ID,
      action: ACTION_OK,
      from: DAY_OK,
      to: DAY_OK,
    });
    expect(parsed.page).toBe(2);
  });
});
