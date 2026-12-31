// 运营宽表 1440×900 的共用断言与截图（#3672 从
// operator-wide-tables-1440.spec.ts 抽出）：页面级不横滚用
// e2e/support/overflow.ts 的 assertNoHorizontalOverflow（document 与每层
// [data-scroll-reset]），这里补最后一列表头的视口断言与整页截图。
// 「不横滚」的口径（#3645 评论）：页面级不横滚、最后一列（通常是操作列）
// 可见，表格内部可以横滚。
import { expect, type Page, type TestInfo } from "@playwright/test";

import { pngSize } from "./job-map";
import { fullPageScreenshot } from "./screenshot";

/** 票面要求的 1440 宽桌面视口。playwright 默认 1280×720，宽表断言都要
    用 browser.newContext({ viewport: DESKTOP })。 */
export const DESKTOP = { width: 1440, height: 900 } as const;

/** 整页截图存 test-results，断言宽是 1440。 */
export async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
): Promise<void> {
  const file = testInfo.outputPath(name);
  await fullPageScreenshot(page, file);
  const size = await pngSize(file);
  expect(size.width, name).toBe(DESKTOP.width);
  expect(size.height, name).toBeGreaterThanOrEqual(DESKTOP.height);
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/** 最后一列（表头）的右缘不超出视口：sticky 或不横滚都要守住的一条。 */
export async function expectLastColumnHeaderInViewport(
  page: Page,
): Promise<void> {
  const lastTh = page.getByRole("main").getByRole("columnheader").last();
  await expect(lastTh).toBeVisible();
  const box = await lastTh.boundingBox();
  expect(box, "最后一列表头量不到").not.toBeNull();
  expect(
    box!.x + box!.width,
    `最后一列表头右缘 ${box!.x + box!.width} 应 ≤ 视口宽 ${DESKTOP.width}`,
  ).toBeLessThanOrEqual(DESKTOP.width);
}

/**
 * 多表页面的逐表版本（#3672）：main 里每张表的最后一列表头右缘都要落进
 * 视口。#3669 的单表版只取 main 里最后一个表头，refunds（3 张）、
 * reconciliation（6 张）、fee-rates（2 张）这类一页多表的页面，前面横滚
 * 的表会漏检。隐藏的表（未打开的抽屉、关闭的 dialog）不进可访问性树，
 * 不会混进来。
 *
 * minTables：页面应有的最少表数（默认 1）。整页空态不渲染表的页面
 * （退款登记页没有可登记 / 失败 / 线下转账行时三个区块都不渲染表）传 0，
 * 有表就逐张查、没表不算失败；「应该有表却没有」的页面传默认值 1，
 * 缺表当场红。
 */
export async function expectEveryTableLastColumnInViewport(
  page: Page,
  minTables = 1,
): Promise<void> {
  const tables = page.getByRole("main").getByRole("table");
  // 计数类断言用 expect.poll（编码规范）：表可能还在渲染，一次性读取
  // 读到 0 时 minTables=0 会直接空过。轮询到达下限后再读一次实际张数逐张查。
  await expect
    .poll(() => tables.count(), {
      message: `页面里应有至少 ${minTables} 张表`,
    })
    .toBeGreaterThanOrEqual(minTables);
  const tableCount = await tables.count();
  for (let index = 0; index < tableCount; index += 1) {
    const lastTh = tables.nth(index).getByRole("columnheader").last();
    await expect(lastTh).toBeVisible();
    const box = await lastTh.boundingBox();
    expect(box, `第 ${index + 1} 张表最后一列表头量不到`).not.toBeNull();
    expect(
      box!.x + box!.width,
      `第 ${index + 1} 张表最后一列表头右缘 ${box!.x + box!.width} 应 ≤ 视口宽 ${DESKTOP.width}`,
    ).toBeLessThanOrEqual(DESKTOP.width);
  }
}

/** 一格里截断层（span）真的在截：内容宽超出可见宽，且可见宽 ≤ 上限。 */
export async function expectTruncated(
  span: ReturnType<Page["getByRole"]>,
  maxWidth: number,
) {
  const measured = await span.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(
    measured.scrollWidth,
    "内容应超出可见宽（真的被截断，不是刚好放得下）",
  ).toBeGreaterThan(measured.clientWidth);
  expect(measured.clientWidth, `截断上限 ${maxWidth}px`).toBeLessThanOrEqual(
    maxWidth,
  );
}
