// e2e 里「卡片 + 明细行」页面的取值（#1490 从 main-flow.spec.ts 的内联定义
// 抽出，#1546、#1593、#1595 是最早的三处）：Operator 的 Dispute / Warranty
// Claim 详情、Worker 的返修单页都是这个骨架——卡片标题是 h2，值在直接挂在
// 卡片下的 <dl> 里，一行是一对 <dt>（标签）/ <dd>（值）。
import type { Locator, Page } from "@playwright/test";

/** 标题为 title 的卡片：标题的父元素。标题恰好一个由调用方断言。 */
export function cardOf(page: Page, title: string): Locator {
  return page.getByRole("heading", { name: title, exact: true }).locator("..");
}

/**
 * 卡片里的明细：只取直接挂在卡片下的 <dl>。不能整卡找 <dt>——弹窗（关着的
 * <dialog> 不进可访问性树，但 DOM 在卡里）里还有同名的行。
 */
export function rowsOf(card: Locator): Locator {
  return card.locator(":scope > dl");
}

/**
 * 明细行按标签取值。标签用整串比对（「Assigned」是「Reassigned」的子串，
 * 子串比对分不出另派前后）。
 */
export function cell(rows: Locator, label: string): Locator {
  return rows
    .locator("dt", { hasText: new RegExp(`^${label}$`) })
    .locator("..")
    .locator("dd");
}
