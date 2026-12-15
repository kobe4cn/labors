// e2e 的整页截图（#1490 从 main-flow.spec.ts 的两份内联 fullScreenshot 抽出，
// #1182、#1177 是最早的两处）：body 是 h-dvh、内容在内层滚动容器（main）里
// 滚，单靠 fullPage 只截到视口高。截图前把视口临时拉高「最大溢出量」，让
// 标题、状态徽章和下方各区块都在图里，截完恢复原视口。
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import type { Page } from "@playwright/test";

export async function fullPageScreenshot(
  page: Page,
  path: string,
): Promise<void> {
  const original = page.viewportSize();
  if (!original) {
    throw new Error("fullPageScreenshot 需要固定视口：page.viewportSize() 为空");
  }
  const height = await page.evaluate(() => {
    let overflow = 0;
    for (const el of document.querySelectorAll("*")) {
      overflow = Math.max(overflow, el.scrollHeight - el.clientHeight);
    }
    return Math.ceil(window.innerHeight + overflow);
  });
  await page.setViewportSize({
    width: original.width,
    height: Math.max(height, original.height),
  });
  try {
    await mkdir(dirname(path), { recursive: true });
    await page.screenshot({ path, fullPage: true });
  } finally {
    await page.setViewportSize(original);
  }
}
