// 质保期纯函数的测试（#329）：到期日 = Acceptance 的 NZ 本地日期 + N 天
//（日历日，不是 N×24 小时——跨夏令时两种算法差一天）；到期日当天 NZ
// 23:59:59 仍在期内、次日 00:00 过期；N = 0 与没有快照都算无质保。
// 时刻都用假 UTC 串写死，预期值按 Pacific/Auckland 换算核对：
// - 2027-01 / 02 / 03 / 10 月：NZDT（+13）；04-04 拨回后到 09-25：NZST（+12）。
import { describe, expect, it } from "vitest";

import { isWithinWarranty, warrantyEndsAt } from "./warranty";

describe("warrantyEndsAt：到期日", () => {
  it("N = 7：到期日是 Acceptance 的 NZ 本地日期 + 7 天", () => {
    // 2027-01-10T08:00Z 在奥克兰（NZDT +13）是 10 Jan 21:00，本地日期 01-10。
    expect(warrantyEndsAt(new Date("2027-01-10T08:00:00Z"), 7)).toBe(
      "2027-01-17",
    );
  });

  it("按 NZ 日期而不是 UTC 日期起算：UTC 已跨日、NZ 还在前一天时以前者为准", () => {
    // 2027-01-17T11:30Z 的 UTC 日期还是 01-17，NZ（+13）已是 18 Jan 00:30：
    // 按 NZ 的 01-18 起算到 01-25；按 UTC 起算会得到 01-24。
    expect(warrantyEndsAt(new Date("2027-01-17T11:30:00Z"), 7)).toBe(
      "2027-01-25",
    );
  });

  it("跨夏令时拨快（NZST→NZDT，2027-09-26 02:00）：按日历日加，不是 7×24 小时", () => {
    // 25 Sep 23:30 NZST 起算：日历日到 02 Oct；按 168 小时加会落到
    // 03 Oct 00:30（NZDT），多出一天。
    expect(warrantyEndsAt(new Date("2027-09-25T11:30:00Z"), 7)).toBe(
      "2027-10-02",
    );
  });

  it("跨夏令时拨回（NZDT→NZST，2027-04-04 03:00）：同样按日历日加", () => {
    // 29 Mar 00:30 NZDT 起算：日历日到 05 Apr；按 168 小时加会落到
    // 04 Apr 23:30（NZST），少一天。
    expect(warrantyEndsAt(new Date("2027-03-28T11:30:00Z"), 7)).toBe(
      "2027-04-05",
    );
  });

  it("N = 0 的 Category：无质保（null）", () => {
    expect(warrantyEndsAt(new Date("2027-01-10T08:00:00Z"), 0)).toBe(null);
  });

  it("发布时没有 Category 快照（warrantyDays undefined）：无质保（null）", () => {
    expect(warrantyEndsAt(new Date("2027-01-10T08:00:00Z"), undefined)).toBe(
      null,
    );
  });
});

describe("isWithinWarranty：期内判定", () => {
  it("到期日当天 NZ 23:59:59 仍在期内；次日 NZ 00:00 已过期", () => {
    // 10 Jan NZ 验收（2027-01-10T08:00Z），到期 2027-01-17（NZDT +13）：
    // 17 Jan 23:59:59 NZ = 10:59:59Z，18 Jan 00:00 NZ = 11:00:00Z。
    const acceptedAt = new Date("2027-01-10T08:00:00Z");
    expect(
      isWithinWarranty(acceptedAt, 7, new Date("2027-01-17T10:59:59Z")),
    ).toBe(true);
    expect(
      isWithinWarranty(acceptedAt, 7, new Date("2027-01-17T11:00:00Z")),
    ).toBe(false);
  });

  it("期内中间某天与验收当天都在期内、到期两天后不在", () => {
    const acceptedAt = new Date("2027-01-10T08:00:00Z");
    expect(
      isWithinWarranty(acceptedAt, 7, new Date("2027-01-12T20:00:00Z")),
    ).toBe(true);
    expect(
      isWithinWarranty(acceptedAt, 7, new Date("2027-01-10T08:00:00Z")),
    ).toBe(true);
    expect(
      isWithinWarranty(acceptedAt, 7, new Date("2027-01-19T00:00:00Z")),
    ).toBe(false);
  });

  it("到期日紧邻夏令时拨回（04-04）之后：边界仍是当天 23:59:59 / 次日 00:00（NZ）", () => {
    // 29 Mar 00:30 NZDT 验收，到期 05 Apr，此时 NZ 已拨回 NZST（+12）：
    // 05 Apr 23:59:59 NZ = 11:59:59Z，06 Apr 00:00 NZ = 12:00:00Z。
    const acceptedAt = new Date("2027-03-28T11:30:00Z");
    expect(
      isWithinWarranty(acceptedAt, 7, new Date("2027-04-05T11:59:59Z")),
    ).toBe(true);
    expect(
      isWithinWarranty(acceptedAt, 7, new Date("2027-04-05T12:00:00Z")),
    ).toBe(false);
  });

  it("到期日紧邻夏令时拨快（09-26）之后：边界同样是当天 23:59:59 / 次日 00:00（NZ）", () => {
    // 25 Sep 23:30 NZST 验收，到期 02 Oct，此时 NZ 已拨快到 NZDT（+13）：
    // 02 Oct 23:59:59 NZ = 10:59:59Z，03 Oct 00:00 NZ = 11:00:00Z。
    const acceptedAt = new Date("2027-09-25T11:30:00Z");
    expect(
      isWithinWarranty(acceptedAt, 7, new Date("2027-10-02T10:59:59Z")),
    ).toBe(true);
    expect(
      isWithinWarranty(acceptedAt, 7, new Date("2027-10-02T11:00:00Z")),
    ).toBe(false);
  });

  it("N = 0：恒为 false", () => {
    expect(
      isWithinWarranty(new Date("2027-01-10T08:00:00Z"), 0, new Date(
        "2027-01-10T08:00:00Z",
      )),
    ).toBe(false);
  });

  it("没有 Category 快照：恒为 false", () => {
    expect(
      isWithinWarranty(
        new Date("2027-01-10T08:00:00Z"),
        undefined,
        new Date("2027-01-10T08:00:00Z"),
      ),
    ).toBe(false);
  });
});
