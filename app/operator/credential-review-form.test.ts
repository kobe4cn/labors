// parseExpiryDate（#497，Credential 6/11）的规则测试：Operator 通过
// Credential 时填的到期日按新西兰日期理解、当天整天有效——入库值是
// 「次日 NZ 00:00」对应的 UTC，且必须晚于今天（按 NZ 日期字符串比较，
// 只看「expiresAt 晚于 now」会把今天也放行）。恶意输入矩阵在
// app/test/malicious-inputs.test.ts，这里只测日期规则本身。
import { describe, expect, it } from "vitest";

import { FakeClock } from "../core/fakes/clock";
import { localDayKey } from "../i18n/datetime";
import { parseExpiryDate } from "./credential-review-form";

describe("parseExpiryDate：合法到期日", () => {
  it("明天：返回后天 NZ 00:00 的 UTC（当天整天有效）", () => {
    // NZ 2026-12-11 18:00（NZDT +13）：今天是 2026-12-11。
    const now = new FakeClock(new Date("2026-12-11T05:00:00Z"));

    expect(parseExpiryDate("2026-12-12", now.now())).toEqual(
      new Date("2026-12-12T11:00:00Z"),
    );
  });

  it.each([
    {
      label: "9 月最后周日（NZST→NZDT 拨快日）的次日",
      now: "2026-09-26T05:00:00Z",
      input: "2026-09-27",
      expected: "2026-09-27T11:00:00Z",
    },
    {
      label: "4 月第一个周日（NZDT→NZST 拨回日）的次日",
      now: "2026-04-04T05:00:00Z",
      input: "2026-04-05",
      expected: "2026-04-05T12:00:00Z",
    },
  ])("$label：次日 NZ 00:00 按 00:00 换算（拨快 / 拨回都在凌晨 2–3 点，不碰 00:00）", ({ now, input, expected }) => {
    const clock = new FakeClock(new Date(now));

    expect(parseExpiryDate(input, clock.now())).toEqual(new Date(expected));
  });
});

describe("parseExpiryDate：非法到期日", () => {
  it("NZ 今天：null（当天或更早都不许通过）", () => {
    const clock = new FakeClock(new Date("2026-12-11T05:00:00Z"));

    expect(parseExpiryDate(localDayKey(clock.now()), clock.now())).toBeNull();
  });

  it("NZ 昨天：null", () => {
    const clock = new FakeClock(new Date("2026-12-11T05:00:00Z"));

    expect(parseExpiryDate("2026-12-10", clock.now())).toBeNull();
  });

  it.each(["2026-13-01", "2026/12/01", "2026-02-30", "2026-12-1", "26-12-01"])(
    "格式错误或不存在的日期（%s）：null",
    (input) => {
      const clock = new FakeClock(new Date("2026-12-11T05:00:00Z"));

      expect(parseExpiryDate(input, clock.now())).toBeNull();
    },
  );

  it("不 trim：带空白的合法日期也 null（表单值按原串整串匹配）", () => {
    const clock = new FakeClock(new Date("2026-12-11T05:00:00Z"));

    expect(parseExpiryDate(" 2026-12-12", clock.now())).toBeNull();
    expect(parseExpiryDate("2026-12-12\n", clock.now())).toBeNull();
  });

  it.each([42, null, undefined, {}, new Date("2027-01-01")])(
    "非字符串：null",
    (input) => {
      expect(parseExpiryDate(input, new Date())).toBeNull();
    },
  );
});
