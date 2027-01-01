// 财务在 Operator 的 Dispute 证据页驳回待确认裁决（#3814）：原因必填，
// 「Reject ruling」在原因（trim 后）为空或超过 500 字时禁用。四份 spec 都
// 从页面入口点驳回，填原因的写法抽在这里；为空 / 超限时的页面状态由
// dispute-reject-verdict.spec.ts 单独断言。
import { expect, type Locator, type Page } from "@playwright/test";

import { waitForHydration } from "./navigation";

/** 原因输入框：Field 的 label 与 textarea 关联，按可访问名取。 */
export function rejectionReasonInput(rulingCard: Locator): Locator {
  return rulingCard.getByRole("textbox", { name: "Rejection reason" });
}

/**
 * 填原因后点「Reject ruling」。先等水合：原因是受控输入，整页跳转（login
 * 之后又 reload、goto 过）还没水合时填的值会被水合改回空串（#3507），而
 * 「待财务确认」是服务端渲染的，看到它不代表能填表单。填完先断言按钮可
 * 点再点：原因为空或超限时按钮禁用，直接 click 只会等到超时。
 */
export async function rejectRulingWithReason(
  page: Page,
  rulingCard: Locator,
  reason: string,
): Promise<void> {
  await waitForHydration(page);
  const trigger = rulingCard.getByRole("button", { name: "Reject ruling" });
  await expect(trigger).toHaveCount(1);
  await rejectionReasonInput(rulingCard).fill(reason);
  await expect(trigger).toBeEnabled();
  await trigger.click();
}
