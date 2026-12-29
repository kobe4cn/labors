// requesterStatusKey 的纯函数单测（#159）：Requester 列表 / 详情的状态徽章
// 不再用 Worker 视角的说法（open / grabbed / withdrawn 三个状态换成
// Requester 视角的新 key），其余状态沿用 common.status.*；送货类的
// checkedIn 换取货文案（#958 拆 3）。每个 BadgeStatus 都必须映射到两本
// 字典里都存在的 key——漏加 key 时 t 会静默回退英文，只有在这里先拦住。
// 内存断言即可，不走 describePg。
import { describe, expect, it } from "vitest";

import { dictionaries, t } from "../i18n";
import type { CommonBadgeStatus } from "../ui/status-badge";
import { requesterStatusKey } from "./status-label";

// 与 app/ui/status-badge.tsx 的 CommonBadgeStatus 并集一致（14 个；
// 资金徽章 funds* 不在 Requester 页面出现，见 status-badge.tsx）。
const ALL_STATUSES: CommonBadgeStatus[] = [
  "open",
  "grabbed",
  "checkedIn",
  "evidenceSubmitted",
  "accepted",
  "paidOut",
  "cancelled",
  "expired",
  "rejected",
  "disputed",
  "withdrawn",
  "pendingPayment",
  "paymentFailed",
  "disputeResolved",
];

describe("requesterStatusKey", () => {
  it("每个 BadgeStatus 都映射到两本字典里都有非空文案的 key", () => {
    for (const status of ALL_STATUSES) {
      const key = requesterStatusKey(status, false);
      // 字典的 key 集合由 zhCN 的 Record 类型在编译期保证一致，这里
      // 再查运行时兜底（t 的 #504 回退会让缺 key 静默变成英文）。
      for (const lang of ["en", "zh-CN"] as const) {
        const text = dictionaries[lang][key];
        expect(text, `${lang} 缺 key ${key}`).toBeTruthy();
      }
      // orgCharge 变体（#2809）：只有 pendingPayment 换 key，其余回落，
      // 两本字典同样都得有非空文案。
      const orgKey = requesterStatusKey(status, false, { orgCharge: true });
      for (const lang of ["en", "zh-CN"] as const) {
        expect(dictionaries[lang][orgKey], `${lang} 缺 key ${orgKey}`).toBeTruthy();
      }
    }
  });

  it("open / grabbed / withdrawn 映射到 requester.status.*（Requester 视角）", () => {
    expect(requesterStatusKey("open", false)).toBe("requester.status.open");
    expect(requesterStatusKey("grabbed", false)).toBe(
      "requester.status.grabbed",
    );
    expect(requesterStatusKey("withdrawn", false)).toBe(
      "requester.status.withdrawn",
    );
  });

  it("其余状态沿用 common.status.<status>（与 Worker 端一致）", () => {
    for (const status of ALL_STATUSES.filter(
      (s) => s !== "open" && s !== "grabbed" && s !== "withdrawn",
    )) {
      expect(requesterStatusKey(status, false)).toBe(
        `common.status.${status}`,
      );
    }
  });

  it("pendingPayment 带 orgCharge 换成 requester.status.processingPayment（#2809）", () => {
    expect(
      requesterStatusKey("pendingPayment", false, { orgCharge: true }),
    ).toBe("requester.status.processingPayment");
    expect(
      requesterStatusKey("pendingPayment", false, { orgCharge: false }),
    ).toBe("common.status.pendingPayment");
    expect(requesterStatusKey("pendingPayment", false)).toBe(
      "common.status.pendingPayment",
    );
  });

  it("orgCharge 只影响 pendingPayment：其余状态照旧", () => {
    expect(requesterStatusKey("open", false, { orgCharge: true })).toBe(
      "requester.status.open",
    );
    expect(requesterStatusKey("grabbed", false, { orgCharge: true })).toBe(
      "requester.status.grabbed",
    );
    expect(requesterStatusKey("cancelled", false, { orgCharge: true })).toBe(
      "common.status.cancelled",
    );
  });

  it("pendingPayment 带 confirming 换成 requester.status.confirmingPayment（#3406），优先于 orgCharge", () => {
    expect(
      requesterStatusKey("pendingPayment", false, { confirming: true }),
    ).toBe("requester.status.confirmingPayment");
    // confirming 优先（实际两者互斥：orgCharge 的单 canPay 为 false，
    // 不查付款记录、不会进入确认中）。
    expect(
      requesterStatusKey("pendingPayment", false, {
        orgCharge: true,
        confirming: true,
      }),
    ).toBe("requester.status.confirmingPayment");
    expect(
      requesterStatusKey("pendingPayment", false, { confirming: false }),
    ).toBe("common.status.pendingPayment");
    expect(requesterStatusKey("pendingPayment", false)).toBe(
      "common.status.pendingPayment",
    );
  });

  it("confirming 只影响 pendingPayment：其余状态照旧", () => {
    expect(requesterStatusKey("open", false, { confirming: true })).toBe(
      "requester.status.open",
    );
    expect(requesterStatusKey("grabbed", false, { confirming: true })).toBe(
      "requester.status.grabbed",
    );
    expect(requesterStatusKey("cancelled", false, { confirming: true })).toBe(
      "common.status.cancelled",
    );
  });

  it("中英文下 confirming 的 pendingPayment 是「Confirming payment / 付款确认中」，且不是「Awaiting payment」", () => {
    const key = requesterStatusKey("pendingPayment", false, {
      confirming: true,
    });
    expect(t("en", key)).toBe("Confirming payment");
    expect(t("zh-CN", key)).toBe("付款确认中");
    expect(t("en", key)).not.toBe(t("en", "common.status.pendingPayment"));
    expect(t("zh-CN", key)).not.toBe(
      t("zh-CN", "common.status.pendingPayment"),
    );
  });

  it("中英文下 orgCharge 的 pendingPayment 是「Processing payment / 付款处理中」，且不是「Awaiting payment」", () => {
    const key = requesterStatusKey("pendingPayment", false, {
      orgCharge: true,
    });
    expect(t("en", key)).toBe("Processing payment");
    expect(t("zh-CN", key)).toBe("付款处理中");
    expect(t("en", key)).not.toBe(t("en", "common.status.pendingPayment"));
    expect(t("zh-CN", key)).not.toBe(t("zh-CN", "common.status.pendingPayment"));
  });

  it("送货类 checkedIn 换成取货文案 common.status.pickedUp（#958 拆 3）", () => {
    // 送货类的 Check-in 就是取货（GLOSSARY「Check-in」），与 Worker
    // 详情页（#1060）同一批 key。
    expect(requesterStatusKey("checkedIn", true)).toBe(
      "common.status.pickedUp",
    );
  });

  it("非送货类 checkedIn 仍是签到文案 common.status.checkedIn", () => {
    expect(requesterStatusKey("checkedIn", false)).toBe(
      "common.status.checkedIn",
    );
  });

  it("送货类只有 checkedIn 换文案，其余状态照旧（grabbed / evidenceSubmitted）", () => {
    expect(requesterStatusKey("grabbed", true)).toBe(
      "requester.status.grabbed",
    );
    expect(requesterStatusKey("evidenceSubmitted", true)).toBe(
      "common.status.evidenceSubmitted",
    );
  });

  it("中英文下送货类 checkedIn 是「已取货 / Picked up」", () => {
    expect(t("zh-CN", requesterStatusKey("checkedIn", true))).toBe("已取货");
    expect(t("en", requesterStatusKey("checkedIn", true))).toBe("Picked up");
  });

  it("中英文下 open 的文字不再是「可抢」/「Open」", () => {
    expect(t("zh-CN", requesterStatusKey("open", false))).not.toBe(
      t("zh-CN", "common.status.open"),
    );
    expect(t("zh-CN", requesterStatusKey("open", false))).not.toBe("可抢");
    expect(t("en", requesterStatusKey("open", false))).not.toBe(
      t("en", "common.status.open"),
    );
    expect(t("en", requesterStatusKey("open", false))).not.toBe("Open");
  });
});
