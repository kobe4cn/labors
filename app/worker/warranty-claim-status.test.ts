// Worker 视角 Warranty Claim 状态显示名的单测（#1569，#1486 拆 2/3）：
// Assignment 详情页返修区块。九种 WarrantyClaimStatus 都必须映射到两本
// 字典里都有非空文案的 key——漏加 key 时 t 会静默回退英文，只有在这里
// 先拦住（写法同 app/requester/warranty-claim-status.test.ts）。
// Worker 视角与 Requester 视角的主语不同（「等待你回应」对「等待工人
// 回应」），这里另断言两者不是同一张表。内存断言即可，不走 describePg。
import { describe, expect, it } from "vitest";

import type { WarrantyClaimStatus } from "../core/warranty-claim";
import { dictionaries, t } from "../i18n";
import {
  WARRANTY_CLAIM_STATUS_KEYS as REQUESTER_KEYS,
  warrantyClaimStatusText as requesterStatusText,
} from "../requester/warranty-claim-status";
import {
  WARRANTY_CLAIM_STATUS_KEYS,
  warrantyClaimStatusText,
} from "./warranty-claim-status";

// 与 Core 的 WarrantyClaimStatus 联合一致（9 个）；数组写成
// satisfies，少列或多列都是编译错误。
const ALL_STATUSES = [
  "open",
  "accepted",
  "repairSubmitted",
  "closed",
  "refused",
  "timedOut",
  "guaranteed",
  "recoveryEscalated",
  "reassigned",
] as const satisfies readonly WarrantyClaimStatus[];

describe("warrantyClaimStatusText（Worker 视角）", () => {
  it("九种状态各映射到两本字典里都有非空文案的 key，且互不相同", () => {
    for (const status of ALL_STATUSES) {
      const key = WARRANTY_CLAIM_STATUS_KEYS[status];
      for (const lang of ["en", "zh-CN"] as const) {
        const text = dictionaries[lang][key];
        expect(text, `${lang} 缺 key ${key}`).toBeTruthy();
      }
    }
    for (const lang of ["en", "zh-CN"] as const) {
      const texts = ALL_STATUSES.map((status) =>
        warrantyClaimStatusText(lang, status),
      );
      expect(new Set(texts).size).toBe(ALL_STATUSES.length);
    }
  });

  it("九种状态的键都在 worker.assignment.warranty 区，不借用 Requester 的键", () => {
    for (const status of ALL_STATUSES) {
      const key = WARRANTY_CLAIM_STATUS_KEYS[status];
      expect(key).toMatch(/^worker\.assignment\.warranty\.status\./);
      expect(key).not.toBe(REQUESTER_KEYS[status]);
    }
  });

  it.each([
    ["open", "Waiting for your response", "等待你回应"],
    ["accepted", "Repair in progress", "返修中"],
    ["refused", "Warranty Claim refused", "已拒绝返修"],
  ] as const satisfies readonly [WarrantyClaimStatus, string, string][])(
    "%s：en「%s」、zh-CN「%s」（票里定下的说法）",
    (status, en, zhCN) => {
      expect(t("en", WARRANTY_CLAIM_STATUS_KEYS[status])).toBe(en);
      expect(t("zh-CN", WARRANTY_CLAIM_STATUS_KEYS[status])).toBe(zhCN);
    },
  );

  it("Worker 视角与 Requester 视角是两张不同的表（主语不同）", () => {
    expect(WARRANTY_CLAIM_STATUS_KEYS).not.toBe(REQUESTER_KEYS);
    expect(warrantyClaimStatusText("en", "open")).not.toBe(
      requesterStatusText("en", "open"),
    );
    expect(warrantyClaimStatusText("en", "accepted")).not.toBe(
      requesterStatusText("en", "accepted"),
    );
    expect(warrantyClaimStatusText("en", "refused")).not.toBe(
      requesterStatusText("en", "refused"),
    );
  });
});
