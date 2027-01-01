// validateVariationInput × 共用恶意输入用例集（#18）：每个函数一个
// describe、每个类别一个 it.each，断言「校验失败（说明是自由文本，
// 斜杠、@、非 ASCII 原样放行）」。照 app/core/job-address.test.ts 的
// 口径；金额不是字符串，字符串类输入一律整体拒绝。
import { describe, expect, it } from "vitest";

import { MAX_JOB_PRICE_CENTS } from "./money";
import type { Assignment, Job } from "./ports";
import {
  callOutFeeFor,
  hasPendingVariation,
  isVariationExpired,
  latestVariationCountsAsRejected,
  MAX_VARIATION_NOTE_LENGTH,
  respondToLatestVariation,
  validateVariationInput,
  VARIATION_RESPONSE_WINDOW_MS,
  variationCapExceeded,
  variationServiceFee,
} from "./variation";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

const VALID_NOTE = "Stairs involved, needs a second mover";

describe("validateVariationInput：金额", () => {
  it.each([
    ...controlChars,
    ...slashBackslash,
    ...protocolAndAt,
    ...nonAsciiLookalikes,
    ...emptyAndLong,
  ])("字符串类 $label：金额不是 number，拒绝", ({ value }) => {
    expect(validateVariationInput(value, VALID_NOTE)).toEqual({ ok: false });
  });

  // nonStrings 里的「数字 42」对金额是合法输入（数值边界里另测），
  // 这里只测其余非数值形态。
  it.each(nonStrings.filter((c) => typeof c.value !== "number"))(
    "非字符串 $label：不是 number，拒绝",
    ({ value }) => {
      expect(validateVariationInput(value, VALID_NOTE)).toEqual({ ok: false });
    },
  );

  it.each([
    { label: "0", value: 0 },
    { label: "负数 -1000", value: -1000 },
    { label: "小数 100.5", value: 100.5 },
    { label: "NaN", value: Number.NaN },
    { label: "Infinity", value: Number.POSITIVE_INFINITY },
    {
      label: "超过上限",
      value: MAX_JOB_PRICE_CENTS + 1,
    },
    {
      label: "不安全整数 2^53",
      value: 2 ** 53,
    },
  ])("数值边界 $label：拒绝", ({ value }) => {
    expect(validateVariationInput(value, VALID_NOTE)).toEqual({ ok: false });
  });

  it.each([
    { label: "最小正整数 1 分", value: 1 },
    { label: "1000 元", value: 100_000 },
    { label: "恰好等于上限", value: MAX_JOB_PRICE_CENTS },
  ])("数值边界 $label：放行", ({ value }) => {
    expect(validateVariationInput(value, VALID_NOTE)).toEqual({
      ok: true,
      amount: value,
      note: VALID_NOTE,
    });
  });
});

describe("validateVariationInput：说明", () => {
  // 说明是自由文本：只剩空白（trim 后为空）或含 TAB/LF/CR 之外的 C0、
  // DEL → 拒绝；TAB/LF/CR 夹在文本中间放行（见下面「多行说明」）。
  const NOTE_FORBIDDEN_CHAR = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
  it.each([
    ...controlChars.filter(
      ({ value }) => value.trim() === "" || NOTE_FORBIDDEN_CHAR.test(value),
    ),
    ...emptyAndLong,
    ...nonStrings,
  ])(
    "$label：拒绝",
    ({ value }) => {
      expect(validateVariationInput(2_000, value)).toEqual({ ok: false });
    },
  );

  // 说明是自由文本：斜杠、@、非 ASCII（中文说明）trim 后原样保存，
  // 与 Job 地址的街道 / Suburb / 城市（#163）同一口径。
  it.each([...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
    "$label：trim 后原样保存",
    ({ value }) => {
      expect(validateVariationInput(2_000, value)).toEqual({
        ok: true,
        amount: 2_000,
        note: value.trim(),
      });
    },
  );

  it("多行说明：夹在中间的 TAB/LF/CR 原样保存", () => {
    const note = "Replace tap.\r\n\tAlso a new washer.";
    expect(validateVariationInput(2_000, note)).toEqual({
      ok: true,
      amount: 2_000,
      note,
    });
  });

  it("合法说明 trim 后返回，前后空白去掉", () => {
    expect(validateVariationInput(2_000, `  ${VALID_NOTE}  `)).toEqual({
      ok: true,
      amount: 2_000,
      note: VALID_NOTE,
    });
  });

  it("长度边界：恰好上限放行，多一个字符拒绝", () => {
    const atLimit = "a".repeat(MAX_VARIATION_NOTE_LENGTH);
    expect(validateVariationInput(2_000, atLimit)).toEqual({
      ok: true,
      amount: 2_000,
      note: atLimit,
    });
    expect(
      validateVariationInput(2_000, `${atLimit}a`),
    ).toEqual({ ok: false });
  });
});

describe("hasPendingVariation", () => {
  const PROPOSED_AT = new Date("2026-12-08T10:00:00.000Z");

  function variation(status: "pending" | "approved" | "rejected") {
    return {
      amount: 2_000,
      status,
      note: { text: VALID_NOTE, lang: "en" },
      proposedAt: PROPOSED_AT,
      ...(status === "pending" ? {} : { respondedAt: PROPOSED_AT }),
    };
  }

  function assignmentWith(variations: Assignment["variations"]): Assignment {
    return { variations } as Assignment;
  }

  it("空数组：没有待批准项", () => {
    expect(hasPendingVariation(assignmentWith([]))).toBe(false);
  });

  it("只有最后一条算数：最后一条 pending 才算待批准", () => {
    expect(
      hasPendingVariation(
        assignmentWith([variation("approved"), variation("pending")]),
      ),
    ).toBe(true);
    expect(
      hasPendingVariation(
        assignmentWith([variation("pending"), variation("approved")]),
      ),
    ).toBe(false);
    expect(
      hasPendingVariation(
        assignmentWith([variation("pending"), variation("rejected")]),
      ),
    ).toBe(false);
  });
});

describe("variationCapExceeded（#642，规则定于 #530）", () => {
  const JOB_PRICE = 10_000;

  it("还没有 Variation：本笔正好等于 Job 价格放行，超 1 分超限", () => {
    expect(variationCapExceeded(JOB_PRICE, [], JOB_PRICE)).toBe(false);
    expect(variationCapExceeded(JOB_PRICE, [], JOB_PRICE + 1)).toBe(true);
  });

  it("approved 与 pending 都计入：合计正好等于放行，多 1 分超限", () => {
    const variations = [
      variation("approved", { amount: 3_000 }),
      variation("pending", { amount: 2_000 }),
    ];
    expect(variationCapExceeded(JOB_PRICE, variations, 5_000)).toBe(false);
    expect(variationCapExceeded(JOB_PRICE, variations, 5_001)).toBe(true);
  });

  it("多笔 pending 合计超限也判超（核心只允许最后一条 pending，这里只算账）", () => {
    const variations = [
      variation("pending", { amount: 4_000 }),
      variation("pending", { amount: 4_000 }),
    ];
    expect(variationCapExceeded(JOB_PRICE, variations, 2_000)).toBe(false);
    expect(variationCapExceeded(JOB_PRICE, variations, 2_001)).toBe(true);
  });

  it("rejected 不计入：被拒的金额再大也不占累计", () => {
    const variations = [
      variation("rejected", { amount: 50_000 }),
      variation("rejected", { amount: 9_999 }),
    ];
    expect(variationCapExceeded(JOB_PRICE, variations, JOB_PRICE)).toBe(false);
  });

  // VAR-009（#3688，ADR 0018「期限」）：到期未付款与 rejected 同口径，
  // 不计入累计上限。
  it("expiredUnpaid 不计入（与 rejected 一致）：到期未付款的金额再大也不占累计", () => {
    const variations = [
      variation("expiredUnpaid", { amount: 50_000 }),
      variation("rejected", { amount: 9_999 }),
    ];
    expect(variationCapExceeded(JOB_PRICE, variations, JOB_PRICE)).toBe(false);
    // 仍计入的只有 approved / pending：与 rejected 混在一起时口径相同
    const counted = [
      variation("expiredUnpaid", { amount: 6_000 }),
      variation("approved", { amount: 3_000 }),
    ];
    expect(variationCapExceeded(JOB_PRICE, counted, 7_000)).toBe(false);
    expect(variationCapExceeded(JOB_PRICE, counted, 7_001)).toBe(true);
  });
});

describe("variationServiceFee（#400 拆 1/2）", () => {
  it("只收比例部分：发布时费率的固定额不计入", () => {
    // plumbing 预置 5% + $0.30：发布时收 530，追加时只按比例收 500
    expect(variationServiceFee(10_000, { bps: 500, fixed: 30 })).toBe(500);
  });

  it("比例部分四舍五入到分", () => {
    // 999 × 5% = 49.95 → 50
    expect(variationServiceFee(999, { bps: 500, fixed: 30 })).toBe(50);
    // 989 × 5% = 49.45 → 49
    expect(variationServiceFee(989, { bps: 500, fixed: 30 })).toBe(49);
  });

  it("零费率（零 bps）为 0：批准时 Service Fee 为 0 不写 FEE 分录（FEE-009）", () => {
    expect(variationServiceFee(2_500, { bps: 0, fixed: 0 })).toBe(0);
    // fixed 不计入：给多少都是 0
    expect(variationServiceFee(2_500, { bps: 0, fixed: 999 })).toBe(0);
  });
});

const PROPOSED_AT = new Date("2026-12-08T10:00:00.000Z");

/** 一条 Variation：终态的 respondedAt 取 proposedAt；默认 2_000、PROPOSED_AT。 */
function variation(
  status: "pending" | "approved" | "rejected" | "expiredUnpaid",
  { amount = 2_000, proposedAt = PROPOSED_AT }: {
    amount?: number;
    proposedAt?: Date;
  } = {},
) {
  return {
    amount,
    status,
    note: { text: VALID_NOTE, lang: "en" },
    proposedAt,
    ...(status === "pending" ? {} : { respondedAt: proposedAt }),
  };
}

/** 只带响应 / 到期判定会读到的字段（status + variations）。 */
function assignmentWith(variations: Assignment["variations"]): Assignment {
  return { status: "checkedIn", variations } as Assignment;
}

describe("respondToLatestVariation（#400 拆 1/2）", () => {
  const RESPONDED_AT = new Date("2026-12-08T11:30:00.000Z");

  // expiredUnpaid 是 VAR-009（#3688）加的第三种终态：到期推进与提交完工
  // 凭证把「已批准未付款」的超时 pending 写成它。
  it.each(["approved", "rejected", "expiredUnpaid"] as const)(
    "最后一条 pending 改为 %s 并写 respondedAt：其余字段、之前的条目、条数与 Assignment 状态都不变，不改入参",
    (status) => {
      const assignment = assignmentWith([
        variation("rejected", { amount: 1_000 }),
        variation("pending", { amount: 2_500 }),
      ]);
      const next = respondToLatestVariation(
        assignment,
        status,
        RESPONDED_AT,
      );

      expect(next.status).toBe("checkedIn");
      expect(next.variations).toHaveLength(2);
      // 前一条原样保留
      expect(next.variations[0]).toEqual(variation("rejected", { amount: 1_000 }));
      expect(next.variations[1]).toEqual({
        amount: 2_500,
        status,
        note: { text: VALID_NOTE, lang: "en" },
        proposedAt: PROPOSED_AT,
        respondedAt: RESPONDED_AT,
      });
      // 纯函数不改入参：原对象最后一条仍 pending、无 respondedAt
      expect(assignment.variations[1].status).toBe("pending");
      expect(assignment.variations[1].respondedAt).toBeUndefined();
      expect(assignment.variations[0].respondedAt).toEqual(PROPOSED_AT);
    },
  );

  it("没有待批准项（空数组）时抛错：不产生改写", () => {
    expect(() =>
      respondToLatestVariation(
        assignmentWith([]),
        "approved",
        RESPONDED_AT,
      ),
    ).toThrow(/no pending variation/);
  });

  it("最后一条已是终态时抛错：不改写历史条目的 respondedAt", () => {
    expect(() =>
      respondToLatestVariation(
        assignmentWith([variation("approved")]),
        "rejected",
        RESPONDED_AT,
      ),
    ).toThrow(/no pending variation/);
    expect(() =>
      respondToLatestVariation(
        assignmentWith([variation("pending"), variation("rejected")]),
        "approved",
        RESPONDED_AT,
      ),
    ).toThrow(/no pending variation/);
  });
});

describe("isVariationExpired（#400 拆 2/2）", () => {
  const DUE_AT = new Date(
    PROPOSED_AT.getTime() + VARIATION_RESPONSE_WINDOW_MS,
  );

  it("时限常量是 2 小时", () => {
    expect(VARIATION_RESPONSE_WINDOW_MS).toBe(2 * 3600_000);
  });

  it("距提出差 1ms 不到 2 小时：未到期", () => {
    expect(
      isVariationExpired(
        assignmentWith([variation("pending")]),
        new Date(DUE_AT.getTime() - 1),
      ),
    ).toBe(false);
  });

  it("距提出正好 2 小时：到期（>=，与 48/72 小时规则一致）", () => {
    expect(
      isVariationExpired(assignmentWith([variation("pending")]), DUE_AT),
    ).toBe(true);
  });

  it("距提出超过 2 小时：到期", () => {
    expect(
      isVariationExpired(
        assignmentWith([variation("pending")]),
        new Date(DUE_AT.getTime() + 24 * 3600_000),
      ),
    ).toBe(true);
  });

  it("不是 checkedIn（如 evidenceSubmitted，已提交完工）时：无论距提出多久都不到期", () => {
    const assignment: Assignment = {
      ...assignmentWith([variation("pending")]),
      status: "evidenceSubmitted",
    };
    expect(isVariationExpired(assignment, DUE_AT)).toBe(false);
  });

  it("最后一条不是 pending（已响应）或 variations 为空：不到期", () => {
    expect(
      isVariationExpired(assignmentWith([variation("approved")]), DUE_AT),
    ).toBe(false);
    expect(
      isVariationExpired(assignmentWith([variation("rejected")]), DUE_AT),
    ).toBe(false);
    expect(isVariationExpired(assignmentWith([]), DUE_AT)).toBe(false);
  });

  it("多条 variations 时只看最后一条：早一条超时、最后一条未满 2 小时，仍不到期", () => {
    const earlier = variation("approved", {
      proposedAt: new Date(PROPOSED_AT.getTime() - 24 * 3600_000),
    });
    const assignment = assignmentWith([earlier, variation("pending")]);
    // 只看最后一条：距提出差 1ms，未到期；若错误地取第一条（已超时
    // 24 小时）会误判为到期
    expect(
      isVariationExpired(assignment, new Date(DUE_AT.getTime() - 1)),
    ).toBe(false);
  });
});

describe("latestVariationCountsAsRejected（#403 拆 1/2）", () => {
  const DUE_AT = new Date(
    PROPOSED_AT.getTime() + VARIATION_RESPONSE_WINDOW_MS,
  );

  it("没有 Variation：false（没有可算作被拒的条目）", () => {
    expect(latestVariationCountsAsRejected(assignmentWith([]), DUE_AT)).toBe(
      false,
    );
  });

  it("最后一条 pending 且未超时：false（还不是「视为拒绝」）", () => {
    expect(
      latestVariationCountsAsRejected(
        assignmentWith([variation("pending")]),
        new Date(DUE_AT.getTime() - 1),
      ),
    ).toBe(false);
  });

  it("最后一条 pending 已超时：true（视为拒绝，decided：超时还没被推进的也能退）", () => {
    expect(
      latestVariationCountsAsRejected(assignmentWith([variation("pending")]), DUE_AT),
    ).toBe(true);
  });

  it("最后一条 approved：false（已被批准，不是免责退出的前提）", () => {
    expect(
      latestVariationCountsAsRejected(assignmentWith([variation("approved")]), DUE_AT),
    ).toBe(false);
  });

  it("最后一条 rejected：true", () => {
    expect(
      latestVariationCountsAsRejected(
        assignmentWith([variation("rejected")]),
        DUE_AT,
      ),
    ).toBe(true);
  });

  // VAR-009（#3688）：到期未付款的业务处理同拒绝，Worker 同样可以免责
  // 退出——去掉这个分支、只认 rejected，这里会红（worker 详情页的免责
  // 退出区块也随之不放开）。
  it("最后一条 expiredUnpaid：true（到期未付款同拒绝，#3762）", () => {
    expect(
      latestVariationCountsAsRejected(
        assignmentWith([variation("expiredUnpaid")]),
        DUE_AT,
      ),
    ).toBe(true);
  });

  it("状态不是 checkedIn（如 evidenceSubmitted）：false，即使最后一条是 rejected 或 expiredUnpaid", () => {
    for (const status of ["rejected", "expiredUnpaid"] as const) {
      const assignment: Assignment = {
        ...assignmentWith([variation(status)]),
        status: "evidenceSubmitted",
      };
      expect(latestVariationCountsAsRejected(assignment, DUE_AT)).toBe(false);
    }
  });

  it("多条 variations 只看最后一条：早一条 rejected、最后一条 pending 未超时，false", () => {
    const assignment = assignmentWith([
      variation("rejected"),
      variation("pending"),
    ]);
    expect(
      latestVariationCountsAsRejected(
        assignment,
        new Date(DUE_AT.getTime() - 1),
      ),
    ).toBe(false);
  });
});

describe("callOutFeeFor（#402）", () => {
  const WINDOW_START = new Date("2026-12-09T08:00:00.000Z");
  const WINDOW_END = new Date("2026-12-09T12:00:00.000Z");

  /** 只带 callOutFeeFor 会读到的字段（price、timeWindow、category）。 */
  function jobWith({
    price = 10_000,
    callOutFee = 4_000,
    withCategory = true,
  }: { price?: number; callOutFee?: number; withCategory?: boolean } = {}): Job {
    return {
      price,
      timeWindow: { start: WINDOW_START, end: WINDOW_END },
      ...(withCategory
        ? { category: { callOutFee, serviceFeeRate: { bps: 0, fixed: 0 } } }
        : {}),
    } as Job;
  }

  /** 在给定时刻签到、带定位的 Assignment（其余字段不读）。 */
  function checkedInAt(checkedIn: Date): Assignment {
    return {
      ...assignmentWith([]),
      checkedInAt: checkedIn,
      checkInLocation: {
        lat: -36.8485,
        lng: 174.7633,
        accuracyM: 13,
        capturedAt: checkedIn,
      },
    };
  }

  it("Time Window 内带定位签到：返回该 Category 的 Call-out Fee", () => {
    expect(
      callOutFeeFor(jobWith({ callOutFee: 4_000 }), checkedInAt(WINDOW_START)),
    ).toBe(4_000);
  });

  it("Call-out Fee 大于 Job 价格：封顶到 Job 价格（#18 原 AC5）", () => {
    expect(
      callOutFeeFor(
        jobWith({ price: 2_000, callOutFee: 8_000 }),
        checkedInAt(WINDOW_START),
      ),
    ).toBe(2_000);
  });

  it("签到正好在窗口边界上（start 与 end 两端都算在内）：照付", () => {
    expect(
      callOutFeeFor(jobWith(), checkedInAt(WINDOW_START)),
    ).toBe(4_000);
    expect(callOutFeeFor(jobWith(), checkedInAt(WINDOW_END))).toBe(4_000);
  });

  it.each([
    {
      label: "早于 start（差 1ms）",
      at: new Date(WINDOW_START.getTime() - 1),
    },
    { label: "晚于 end（多 1ms）", at: new Date(WINDOW_END.getTime() + 1) },
  ])("签到在窗口外（$label）：0", ({ at }) => {
    expect(callOutFeeFor(jobWith(), checkedInAt(at))).toBe(0);
  });

  it("没有定位（checkInLocation 缺键）：0", () => {
    const { checkInLocation, ...withoutLocation } = checkedInAt(WINDOW_START);
    expect(checkInLocation).toBeDefined();
    expect(callOutFeeFor(jobWith(), withoutLocation as Assignment)).toBe(0);
  });

  it("没有 checkedInAt（还没 Check-in）：0", () => {
    const { checkedInAt: _omit, ...withoutTime } = checkedInAt(WINDOW_START);
    expect(callOutFeeFor(jobWith(), withoutTime as Assignment)).toBe(0);
  });

  it("没有 Category 的旧 Job（#265 之前发布）：按 0", () => {
    expect(
      callOutFeeFor(jobWith({ withCategory: false }), checkedInAt(WINDOW_START)),
    ).toBe(0);
  });
});
