// 页面横向溢出断言（#3669 从 mobile-overflow-375.spec.ts 抽出共用）：
// #3305 的验收口径是 document 宽度不超过视口；再补滚动容器的分层断言
// （内容超宽时在层内滚，document 查不出来）。三个外壳的内容区都带
// data-scroll-reset（worker 外壳是 div、requester / operator 是 main），
// root 的外包层 body > div.flex.min-h-0 也带，全部逐层断言、不按外壳写死
// （#814 同款的分层思路）。
import { expect, type Locator, type Page } from "@playwright/test";

/** 元素的横向溢出量（scrollWidth − clientWidth，溢出为正）。 */
export const overflowOf = (locator: Locator) =>
  locator.evaluate((el) => el.scrollWidth - el.clientWidth);

export async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    )
    .toBe(true);
  const layers = page.locator("[data-scroll-reset]");
  const layerCount = await layers.count();
  expect(layerCount, "滚动容器层（root 外包层 + 外壳内容区）").toBeGreaterThanOrEqual(
    2,
  );
  for (let i = 0; i < layerCount; i++) {
    await expect.poll(() => overflowOf(layers.nth(i))).toBeLessThanOrEqual(0);
  }
}
