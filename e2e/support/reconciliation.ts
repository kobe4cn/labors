// 对账页 Guarantee 组两列（#3335 之二）的 e2e 读数 helper：refund
// walkthrough（#3040）、offline-transfer walkthrough（#3060）和 main-flow
// 都要在对账页读「已退成功 / 处理中 / 失败」的金额、按差值断言。
import { expect, type Locator, type Page } from "@playwright/test";

import type { Lang } from "../../app/i18n";
import { NZD_PREFIX, parseNzdToCents } from "../../app/i18n/money";

// 两列的标签（字典键 operator.reconciliation.guarantee.refundedToRequesters
// / pendingToRequesters，app/i18n/{en,zh-CN}/operator-reconciliation.ts）。
// 页面上的顺序固定：已退成功在前、处理中 / 失败在后。
const LABELS: Record<Lang, { refunded: string; pending: string }> = {
  en: { refunded: "Refunded", pending: "Processing or failed" },
  "zh-CN": { refunded: "已退成功", pending: "处理中 / 失败" },
};

/** 读到的两列金额（分）：refunded = 已退成功，pending = 处理中 / 失败。
 *  两列之和恒等于库里 GUARANTEE → REQUESTER:* 的合计（已赔付口径）。 */
export interface GuaranteeReconColumns {
  refunded: number;
  pending: number;
}

/** 对账页 Guarantee 组卡片：main 里按组标题（h2）filter 出的那张
 *  rounded-card。调用方先自行断言 toHaveCount(1) 再交给读数 helper。 */
export function guaranteeReconCard(page: Page): Locator {
  return page
    .locator("main div.rounded-card")
    .filter({
      has: page.getByRole("heading", {
        level: 2,
        name: "Guarantee",
        exact: true,
      }),
    });
}

/** 读 Guarantee 卡表格下面的两列金额。<dt> 没有可访问名称（Playwright 的
 *  term 角色没有 accessible name，按名字匹配恒为 0），在
 *  dl:not(ul.md\:hidden dl) 下按 dt 文本过滤行；dd 文本剥掉 NZ$ 前缀后
 *  按 parseNzdToCents 解析成分。 */
export async function guaranteeColumnCents(
  guaranteeCard: Locator,
  lang: Lang,
): Promise<GuaranteeReconColumns> {
  const dl = guaranteeCard.locator("dl:not(ul.md\\:hidden dl)");
  await expect(dl).toHaveCount(1);
  const labels = LABELS[lang];
  const centsOf = async (label: string): Promise<number> => {
    const row = dl.locator("div").filter({ hasText: label });
    // 行不存在或不唯一时这里先红，下面的读数不会空过（#1101）。
    await expect(row).toHaveCount(1);
    await expect(row.locator("dt")).toHaveText(label);
    const raw = (await row.locator("dd").textContent()) ?? "";
    const cents = parseNzdToCents(raw.replace(NZD_PREFIX, ""));
    if (cents === null) {
      throw new Error(`对账页 Guarantee「${label}」金额解析失败：${raw}`);
    }
    return cents;
  };
  return {
    refunded: await centsOf(labels.refunded),
    pending: await centsOf(labels.pending),
  };
}
