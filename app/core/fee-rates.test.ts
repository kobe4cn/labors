// 全局费率纯函数的测试（#2883，ADR 0033）：生效解析与排期校验。
import { describe, expect, it } from "vitest";

import {
  DEFAULT_FEE_RATES,
  MAX_FEE_RATE_BPS,
  MAX_FEE_RATE_FIXED_CENTS,
  effectiveFeeRates,
  feeRateScheduleErrors,
  groupFeeRateSchedules,
  validateFeeRateSchedule,
} from "./fee-rates";
import type { FeeRateSchedule, FeeRates } from "./ports";

/** 一份与初始值不同的费率，断言「新值」时用它，避免和默认值撞数。 */
const OTHER_RATES: FeeRates = {
  serviceFee: { bps: 100, fixed: 5 },
  paymentFee: { bps: 200, fixed: 6 },
};

function schedule(
  overrides: Partial<FeeRateSchedule> & { effectiveFrom: Date },
): FeeRateSchedule {
  return {
    id: "schedule-1",
    rates: OTHER_RATES,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

describe("effectiveFeeRates", () => {
  it("空排期返回默认费率的副本（与迁移初始行一致）", () => {
    expect(effectiveFeeRates([], new Date("2026-12-25T00:00:00.000Z"))).toEqual(
      DEFAULT_FEE_RATES,
    );
    expect(DEFAULT_FEE_RATES).toEqual({
      serviceFee: { bps: 500, fixed: 0 },
      paymentFee: { bps: 270, fixed: 30 },
    });
  });

  it("生效时刻前 1 ms 返回旧值，正好在生效时刻返回新值", () => {
    const at = new Date("2026-03-01T12:00:00.000Z");
    const schedules = [schedule({ effectiveFrom: at })];
    expect(
      effectiveFeeRates(schedules, new Date(at.getTime() - 1)),
    ).toEqual(DEFAULT_FEE_RATES);
    expect(effectiveFeeRates(schedules, at)).toEqual(OTHER_RATES);
  });

  it("多条排期取 effectiveFrom ≤ at 中最晚的一条", () => {
    const first = schedule({ effectiveFrom: new Date("2026-01-01T00:00:00.000Z") });
    const second = schedule({
      effectiveFrom: new Date("2026-02-01T00:00:00.000Z"),
      rates: { serviceFee: { bps: 111, fixed: 1 }, paymentFee: { bps: 222, fixed: 2 } },
    });
    const future = schedule({ effectiveFrom: new Date("2026-06-01T00:00:00.000Z") });
    const schedules = [first, second, future];
    // first 生效期内：只有 first ≤ at。
    expect(
      effectiveFeeRates(schedules, new Date("2026-01-15T00:00:00.000Z")),
    ).toEqual(OTHER_RATES);
    // second 生效期内：取 effectiveFrom 最晚且已生效的 second。
    expect(
      effectiveFeeRates(schedules, new Date("2026-03-01T00:00:00.000Z")),
    ).toEqual(second.rates);
  });

  it("同一生效时刻有多条时取 createdAt 最晚的一条", () => {
    const at = new Date("2026-04-01T00:00:00.000Z");
    const earlier = schedule({
      effectiveFrom: at,
      rates: { serviceFee: { bps: 111, fixed: 1 }, paymentFee: { bps: 222, fixed: 2 } },
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    const latest = schedule({
      effectiveFrom: at,
      rates: { serviceFee: { bps: 333, fixed: 3 }, paymentFee: { bps: 444, fixed: 4 } },
      createdAt: new Date("2026-01-02T00:00:00.000Z"),
    });
    const schedules = [earlier, latest];
    expect(effectiveFeeRates(schedules, at)).toEqual(latest.rates);
    // 与数组次序无关：倒序传入结果相同。
    expect(effectiveFeeRates([latest, earlier], at)).toEqual(latest.rates);
  });

  it("同一生效时刻 createdAt 相同的多条并列：恒取列表中最后一条，与传入顺序无关", () => {
    const at = new Date("2027-04-01T00:00:00.000Z");
    // 并发追加的 createdAt 落在同一毫秒（FEE-012）：排序键只剩列表顺序。
    const createdAt = new Date("2026-12-01T00:00:00.000Z");
    const rates = (bps: number): FeeRates => ({
      serviceFee: { bps, fixed: bps },
      paymentFee: { bps, fixed: bps },
    });
    const first = schedule({ effectiveFrom: at, rates: rates(520), createdAt });
    const second = schedule({ effectiveFrom: at, rates: rates(540), createdAt });
    const third = schedule({ effectiveFrom: at, rates: rates(530), createdAt });
    // 换三种顺序传入，各自恒取列表中最后的一条。
    expect(effectiveFeeRates([first, second, third], at)).toEqual(rates(530));
    expect(effectiveFeeRates([third, first, second], at)).toEqual(rates(540));
    expect(effectiveFeeRates([second, third, first], at)).toEqual(rates(520));
  });

  it("返回副本：改结果不动排期里的 rates", () => {
    const at = new Date("2026-03-01T12:00:00.000Z");
    const entry = schedule({ effectiveFrom: at });
    const rates = effectiveFeeRates([entry], at);
    rates.serviceFee.bps = 999;
    expect(entry.rates.serviceFee.bps).toBe(100);
    // 默认值同样不能被改到。
    const fallback = effectiveFeeRates([], at);
    fallback.paymentFee.fixed = 999;
    expect(DEFAULT_FEE_RATES.paymentFee.fixed).toBe(30);
  });
});

/** 排期校验两个 describe（validateFeeRateSchedule、feeRateScheduleErrors）
 *  共用的「现在」。 */
const VALIDATE_NOW = new Date("2026-12-25T00:00:00.000Z");

/** 有效基准输入：各字段都在允许范围内。 */
function validInput(): Omit<FeeRateSchedule, "id"> {
  return {
    effectiveFrom: new Date("2027-01-01T00:00:00.000Z"),
    rates: {
      serviceFee: { bps: 500, fixed: 0 },
      paymentFee: { bps: 270, fixed: 30 },
    },
    createdBy: "operator-1",
    createdAt: VALIDATE_NOW,
  };
}

describe("validateFeeRateSchedule", () => {
  const now = VALIDATE_NOW;

  it("上限内（含边界）通过：bps 3000、固定额 1000 分、effectiveFrom = now / now + 366 天", () => {
    expect(validateFeeRateSchedule(validInput(), now)).toEqual({ ok: true });
    expect(
      validateFeeRateSchedule(
        {
          ...validInput(),
          effectiveFrom: now,
          rates: {
            serviceFee: { bps: MAX_FEE_RATE_BPS, fixed: MAX_FEE_RATE_FIXED_CENTS },
            paymentFee: { bps: MAX_FEE_RATE_BPS, fixed: MAX_FEE_RATE_FIXED_CENTS },
          },
        },
        now,
      ),
    ).toEqual({ ok: true });
    expect(
      validateFeeRateSchedule(
        { ...validInput(), effectiveFrom: new Date(now.getTime() + 366 * 86_400_000) },
        now,
      ),
    ).toEqual({ ok: true });
  });

  it.each([-1, 3001, 0.5, NaN, Infinity, "500", null, undefined])(
    "serviceFee.bps 非法值 %p 拒绝（不是整数或超出 0–3000）",
    (bps) => {
      const result = validateFeeRateSchedule(
        { ...validInput(), rates: { serviceFee: { bps: bps as number, fixed: 0 }, paymentFee: { bps: 270, fixed: 30 } } },
        now,
      );
      expect(result).toEqual({ ok: false, field: "serviceFee.bps", code: expect.any(String) });
    },
  );

  it.each([-1, 3001])(
    "serviceFee.bps 越界 %p 返回 out-of-range",
    (bps) => {
      const result = validateFeeRateSchedule(
        { ...validInput(), rates: { serviceFee: { bps, fixed: 0 }, paymentFee: { bps: 270, fixed: 30 } } },
        now,
      );
      expect(result).toEqual({ ok: false, field: "serviceFee.bps", code: "out-of-range" });
    },
  );

  it.each([-1, 1001])(
    "paymentFee.fixed 越界 %p 返回 out-of-range",
    (fixed) => {
      const result = validateFeeRateSchedule(
        { ...validInput(), rates: { serviceFee: { bps: 500, fixed: 0 }, paymentFee: { bps: 270, fixed } } },
        now,
      );
      expect(result).toEqual({ ok: false, field: "paymentFee.fixed", code: "out-of-range" });
    },
  );

  it("paymentFee.bps 与 serviceFee.fixed 各自校验（小数、负数、非数值都拒绝）", () => {
    expect(
      validateFeeRateSchedule(
        { ...validInput(), rates: { serviceFee: { bps: 500, fixed: 0 }, paymentFee: { bps: 1.5, fixed: 30 } } },
        now,
      ),
    ).toEqual({ ok: false, field: "paymentFee.bps", code: "not-integer" });
    expect(
      validateFeeRateSchedule(
        { ...validInput(), rates: { serviceFee: { bps: 500, fixed: -30 }, paymentFee: { bps: 270, fixed: 30 } } },
        now,
      ),
    ).toEqual({ ok: false, field: "serviceFee.fixed", code: "out-of-range" });
    expect(
      validateFeeRateSchedule(
        { ...validInput(), rates: { serviceFee: { bps: 500, fixed: 0 }, paymentFee: { bps: 270, fixed: "30" as unknown as number } } },
        now,
      ),
    ).toEqual({ ok: false, field: "paymentFee.fixed", code: "not-integer" });
  });

  it("effectiveFrom 早于 now 返回 in-the-past（≥ now 允许）", () => {
    const result = validateFeeRateSchedule(
      { ...validInput(), effectiveFrom: new Date(now.getTime() - 1) },
      now,
    );
    expect(result).toEqual({ ok: false, field: "effectiveFrom", code: "in-the-past" });
  });

  it("effectiveFrom 晚于 now + 366 天返回 too-far-future", () => {
    const result = validateFeeRateSchedule(
      { ...validInput(), effectiveFrom: new Date(now.getTime() + 366 * 86_400_000 + 1) },
      now,
    );
    expect(result).toEqual({ ok: false, field: "effectiveFrom", code: "too-far-future" });
  });

  it.each([
    ["非法 Date（Invalid Date）", new Date("not-a-date")],
    ["非 Date 值", "2027-01-01" as unknown as Date],
    ["null", null as unknown as Date],
  ])("effectiveFrom 为%p 返回 not-date", (_label, value) => {
    const result = validateFeeRateSchedule({ ...validInput(), effectiveFrom: value }, now);
    expect(result).toEqual({ ok: false, field: "effectiveFrom", code: "not-date" });
  });

  it("rates 缺键或整体不是对象时按对应字段拒绝", () => {
    const missingBps = validateFeeRateSchedule(
      { ...validInput(), rates: { serviceFee: {} as FeeRates["serviceFee"], paymentFee: { bps: 270, fixed: 30 } } },
      now,
    );
    expect(missingBps).toEqual({ ok: false, field: "serviceFee.bps", code: "not-integer" });
    const ratesMissing = validateFeeRateSchedule(
      { ...validInput(), rates: undefined as unknown as FeeRates },
      now,
    );
    expect(ratesMissing).toEqual({ ok: false, field: "serviceFee.bps", code: "not-integer" });
  });
});

describe("feeRateScheduleErrors（#3810，FEE-028：一次报出全部非法字段）", () => {
  const now = VALIDATE_NOW;

  it("全部合法返回空数组", () => {
    expect(feeRateScheduleErrors(validInput(), now)).toEqual([]);
  });

  it("五个字段同时非法：每个字段一条，顺序固定（时刻 → Service Fee 比例 / 固定额 → 支付手续费比例 / 固定额）", () => {
    const input = {
      ...validInput(),
      effectiveFrom: new Date(now.getTime() - 1),
      rates: {
        serviceFee: { bps: MAX_FEE_RATE_BPS + 1, fixed: -1 },
        paymentFee: { bps: 1.5, fixed: MAX_FEE_RATE_FIXED_CENTS + 1 },
      },
    };
    expect(feeRateScheduleErrors(input, now)).toEqual([
      { field: "effectiveFrom", code: "in-the-past" },
      { field: "serviceFee.bps", code: "out-of-range" },
      { field: "serviceFee.fixed", code: "out-of-range" },
      { field: "paymentFee.bps", code: "not-integer" },
      { field: "paymentFee.fixed", code: "out-of-range" },
    ]);
    // validateFeeRateSchedule 取其中第一条：签名与结果都不变。
    expect(validateFeeRateSchedule(input, now)).toEqual({
      ok: false,
      field: "effectiveFrom",
      code: "in-the-past",
    });
  });

  it("合法的字段不因别处非法被连带报错：只报真正非法的那一项", () => {
    const input = {
      ...validInput(),
      rates: {
        serviceFee: { bps: 500, fixed: 0 },
        paymentFee: { bps: MAX_FEE_RATE_BPS + 1, fixed: 30 },
      },
    };
    expect(feeRateScheduleErrors(input, now)).toEqual([
      { field: "paymentFee.bps", code: "out-of-range" },
    ]);
  });

  it.each([
    [-1, "out-of-range"],
    [3001, "out-of-range"],
    [0.5, "not-integer"],
    [NaN, "not-integer"],
    [Infinity, "not-integer"],
    ["500", "not-integer"],
    [null, "not-integer"],
    [undefined, "not-integer"],
  ])("serviceFee.bps 非法值 %p：恰为一条 %s，同一字段不再连带报另一种原因", (bps, code) => {
    expect(
      feeRateScheduleErrors(
        { ...validInput(), rates: { serviceFee: { bps: bps as number, fixed: 0 }, paymentFee: { bps: 270, fixed: 30 } } },
        now,
      ),
    ).toEqual([{ field: "serviceFee.bps", code }]);
  });

  it.each([
    ["非法 Date（Invalid Date）", new Date("not-a-date")],
    ["非 Date 值", "2027-01-01" as unknown as Date],
    ["null", null as unknown as Date],
  ])("effectiveFrom 为%s：恰为一条 not-date，四个费率照常各自检查", (_label, value) => {
    expect(
      feeRateScheduleErrors(
        {
          ...validInput(),
          effectiveFrom: value,
          rates: {
            serviceFee: { bps: MAX_FEE_RATE_BPS + 1, fixed: 0 },
            paymentFee: { bps: 270, fixed: 30 },
          },
        },
        now,
      ),
    ).toEqual([
      { field: "effectiveFrom", code: "not-date" },
      { field: "serviceFee.bps", code: "out-of-range" },
    ]);
  });

  it("rates 缺键或整体不是对象：缺的费率字段各报 not-integer，时刻与其余字段不受牵连", () => {
    expect(
      feeRateScheduleErrors(
        { ...validInput(), rates: undefined as unknown as FeeRates },
        now,
      ),
    ).toEqual([
      { field: "serviceFee.bps", code: "not-integer" },
      { field: "serviceFee.fixed", code: "not-integer" },
      { field: "paymentFee.bps", code: "not-integer" },
      { field: "paymentFee.fixed", code: "not-integer" },
    ]);
    expect(
      feeRateScheduleErrors(
        { ...validInput(), rates: { serviceFee: {} as FeeRates["serviceFee"], paymentFee: { bps: 270, fixed: 30 } } },
        now,
      ),
    ).toEqual([
      { field: "serviceFee.bps", code: "not-integer" },
      { field: "serviceFee.fixed", code: "not-integer" },
    ]);
  });

  it("整条输入不是对象（null）：五个字段各报一条，不抛异常", () => {
    expect(
      feeRateScheduleErrors(null as unknown as Omit<FeeRateSchedule, "id">, now),
    ).toEqual([
      { field: "effectiveFrom", code: "not-date" },
      { field: "serviceFee.bps", code: "not-integer" },
      { field: "serviceFee.fixed", code: "not-integer" },
      { field: "paymentFee.bps", code: "not-integer" },
      { field: "paymentFee.fixed", code: "not-integer" },
    ]);
  });
});

describe("groupFeeRateSchedules", () => {
  const at = new Date("2026-12-25T00:00:00.000Z");

  it("空排期分组为空", () => {
    expect(groupFeeRateSchedules([], at)).toEqual({ pending: [], history: [] });
  });

  it("effectiveFrom 晚于 at 的进待生效，其余（含当前生效）进历史，保持传入顺序", () => {
    const past = schedule({ effectiveFrom: new Date("2026-01-01T00:00:00.000Z") });
    const current = schedule({
      effectiveFrom: new Date("2026-12-25T00:00:00.000Z"),
    });
    const future = schedule({
      effectiveFrom: new Date("2027-06-01T00:00:00.000Z"),
    });
    const groups = groupFeeRateSchedules([past, current, future], at);
    // 恰好在 at 生效的一条算已生效（effectiveFeeRates 同一口径）。
    expect(groups.history.map((row) => row.id)).toEqual([past.id, current.id]);
    expect(groups.pending.map((row) => row.id)).toEqual([future.id]);
    expect(groups.history.every((row) => !row.superseded)).toBe(true);
    expect(groups.pending.every((row) => !row.superseded)).toBe(true);
  });

  it("同一生效时刻后来又追加了一条：前一条标「已被替代」，与是否已生效无关", () => {
    const effectiveFrom = new Date("2027-03-01T00:00:00.000Z");
    const earlier = schedule({
      effectiveFrom,
      rates: { serviceFee: { bps: 111, fixed: 1 }, paymentFee: { bps: 222, fixed: 2 } },
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
    });
    const latest = schedule({
      effectiveFrom,
      rates: { serviceFee: { bps: 333, fixed: 3 }, paymentFee: { bps: 444, fixed: 4 } },
      createdAt: new Date("2026-12-02T00:00:00.000Z"),
    });
    // 待生效组：同刻追加是在撤销未生效排期（ADR 0033），原排期同样标出。
    const pending = groupFeeRateSchedules([earlier, latest], at);
    expect(pending.pending.map((row) => row.superseded)).toEqual([true, false]);
    // 已生效组：同一口径。
    const history = groupFeeRateSchedules(
      [earlier, latest],
      new Date("2027-06-01T00:00:00.000Z"),
    );
    expect(history.history.map((row) => row.superseded)).toEqual([true, false]);
    // 生效时刻不同不互标。
    const unrelated = schedule({ effectiveFrom: new Date("2027-09-01T00:00:00.000Z") });
    const mixed = groupFeeRateSchedules([latest, unrelated], at);
    expect(mixed.pending.map((row) => row.superseded)).toEqual([false, false]);
  });

  it("同一生效时刻 createdAt 相同的并列：只有列表中最后一条不标「已被替代」，其余不给撤销依据", () => {
    const effectiveFrom = new Date("2027-03-01T00:00:00.000Z");
    const createdAt = new Date("2026-12-01T00:00:00.000Z");
    const first = schedule({ effectiveFrom, createdAt, id: "tie-1" });
    const second = schedule({ effectiveFrom, createdAt, id: "tie-2" });
    const third = schedule({ effectiveFrom, createdAt, id: "tie-3" });
    // 并列三条：只有最后一条 superseded: false，前两条都标出（待生效与
    // 已生效同一口径）。
    expect(
      groupFeeRateSchedules([first, second, third], at).pending.map(
        (row) => row.superseded,
      ),
    ).toEqual([true, true, false]);
    const historyAt = new Date("2027-06-01T00:00:00.000Z");
    expect(
      groupFeeRateSchedules([first, second, third], historyAt).history.map(
        (row) => row.superseded,
      ),
    ).toEqual([true, true, false]);
    // 换顺序传入同样只有列表最后一条不标。
    expect(
      groupFeeRateSchedules([third, first, second], at).pending.map(
        (row) => row.superseded,
      ),
    ).toEqual([true, true, false]);
    // createdAt 更晚的行即使在列表前面也照样把并列行标出：并列只在
    // createdAt 相同时才按列表下标打破（不能只按列表下标）。
    const newer = schedule({
      effectiveFrom,
      createdAt: new Date("2026-12-02T00:00:00.000Z"),
      id: "tie-newer",
    });
    expect(
      groupFeeRateSchedules([newer, first, second], at).pending.map(
        (row) => row.superseded,
      ),
    ).toEqual([false, true, true]);
  });

  it("返回副本：改结果不动排期", () => {
    const entry = schedule({ effectiveFrom: new Date("2027-01-01T00:00:00.000Z") });
    const { pending } = groupFeeRateSchedules([entry], at);
    pending[0].rates.serviceFee.bps = 999;
    pending[0].superseded = true;
    expect(entry.rates.serviceFee.bps).toBe(100);
    // 往返回行上新加的标记不会写回传入的排期。
    expect(Object.hasOwn(entry, "superseded")).toBe(false);
  });
});
