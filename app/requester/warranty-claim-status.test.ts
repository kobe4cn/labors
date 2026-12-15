// warrantyClaimStatusText 的纯函数单测（#1542，#1484 拆 1/2）：工单详情页
// 质保区块的 Claim 状态显示名。九种 WarrantyClaimStatus 都必须映射到两本
// 字典里都有非空文案的 key——漏加 key 时 t 会静默回退英文，只有在这里
// 先拦住（写法同 status-label.test.ts）。内存断言即可，不走 describePg。
import { describe, expect, it } from "vitest";

import type { WarrantyClaimStatus } from "../core/warranty-claim";
import { dictionaries, t } from "../i18n";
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

describe("warrantyClaimStatusText", () => {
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

  it("刚发起（open）：en「Waiting for Worker response」、zh-CN「等待工人回应」（票里定下的说法）", () => {
    expect(t("en", WARRANTY_CLAIM_STATUS_KEYS.open)).toBe(
      "Waiting for Worker response",
    );
    expect(t("zh-CN", WARRANTY_CLAIM_STATUS_KEYS.open)).toBe("等待工人回应");
  });
});
