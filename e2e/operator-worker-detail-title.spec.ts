// Operator Worker 详情页大标题场景走通（#2699）：h1 是 Worker 名字，
// 「Ban 历史」降为 Ban 历史表格所在区块的 h2 小标题；没有名字的 Worker
// h1 显示兜底标题「Worker details / 工人详情」，id 不作为文本显示。
// 截图（#2699 验收标准 3）：1440 宽桌面视口，en 与 zh-CN 各一张整页
// （内容为有名字 Worker 的详情页），存 test-results，断言宽为 1440。
// 门禁、查库次数等单点行为由 operator.workers.$id.test.ts 与
// operator.workers.$id.render.test.tsx 覆盖，这里只串场景，不重复断言。
//
// 账号（号段 +64210002699x，不与别的文件共用）整场登录一次：Operator
// 从 /operator/workers 列表点名字进详情；没有名字的 Worker 列表里显示
// id，本票只看详情页标题，直接进它的详情地址。用例失败重试时先删掉
// 本文件自己造的账号（无引用，删了不影响别的数据）。
import { expect, test, type Page, type TestInfo } from "@playwright/test";

import { rawRepo, repo } from "./support/db";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

const WORKER_ID = "worker-2699";
const WORKER_NAME = "Ban Target 2699";
const WORKER_PHONE = "+642100026991";
const NO_NAME_ID = "worker-noname-2699";
const NO_NAME_PHONE = "+642100026993";
const OPERATOR_ID = "operator-2699";
const OPERATOR_PHONE = "+642100026992";

/** 票面要求的 1440 宽桌面视口。 */
const DESKTOP = { width: 1440, height: 900 } as const;

/** 整页截图存 test-results，断言宽是 1440（票面验收标准 3）。 */
async function takeShot(testInfo: TestInfo, name: string, page: Page): Promise<void> {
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

test("详情页 h1 是 Worker 名字、「Ban 历史」降为 h2，没有名字时显示兜底标题（1440 中英文截图）", async ({
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  // 建号查重再插（写法照 operator-worker-identity-hold）：用例重试会对
  // 同一个共享库重跑，直接插会撞 users 主键。Worker 用 rawRepo（不带
  // 自动核验记录，#2526），Operator 用 repo。
  if ((await rawRepo.getUser(WORKER_ID)) === undefined) {
    await rawRepo.createUser({
      id: WORKER_ID,
      phone: WORKER_PHONE,
      role: "worker",
      displayName: WORKER_NAME,
    });
  }
  if ((await rawRepo.getUser(NO_NAME_ID)) === undefined) {
    await rawRepo.createUser({
      id: NO_NAME_ID,
      phone: NO_NAME_PHONE,
      role: "worker",
    });
  }
  if ((await repo.getUser(OPERATOR_ID)) === undefined) {
    await repo.createUser({
      id: OPERATOR_ID,
      phone: OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
  }

  const context = await browser.newContext({ viewport: DESKTOP });
  try {
    const page = await context.newPage();
    await login(page, OPERATOR_PHONE, "/operator/workers");
    // 先钉回 en：重试时账号的界面语言可能停在中途切到的 zh-CN。
    await switchLang(page, "en", "/operator/workers");

    // 有名字的 Worker：列表点名字进详情，h1 是名字（en）。
    await page
      .getByRole("row", { name: new RegExp(`^${WORKER_NAME}\\b`) })
      .getByRole("link", { name: WORKER_NAME })
      .click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/workers/${WORKER_ID}$`),
    );
    await expect(
      page.getByRole("heading", { name: WORKER_NAME, level: 1 }),
    ).toBeVisible();
    // 「Ban 历史」降为区块 h2，页面上不再有内容为「Ban 历史」的 h1。
    await expect(
      page.getByRole("heading", { name: "Ban history", level: 2 }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Ban history", level: 1 }),
    ).toHaveCount(0);
    // 返回列表的链接仍在页头。
    await expect(
      page.getByRole("link", { name: "Back to workers" }),
    ).toBeVisible();
    await takeShot(testInfo, "2699-detail-title-desktop-en.png", page);

    // 没有名字的 Worker（en）：h1 是「Worker details」，id 不作为文本显示。
    await page.goto(`/operator/workers/${NO_NAME_ID}`);
    await expect(
      page.getByRole("heading", { name: "Worker details", level: 1 }),
    ).toBeVisible();
    await expect(page.getByText(NO_NAME_ID)).toHaveCount(0);

    // zh-CN：h1 仍是名字，区块标题是「Ban 历史」，同样没有「Ban 历史」h1。
    await switchLang(page, "zh-CN", `/operator/workers/${WORKER_ID}`);
    await expect(
      page.getByRole("heading", { name: WORKER_NAME, level: 1 }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Ban 历史", level: 2 }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Ban 历史", level: 1 }),
    ).toHaveCount(0);
    await takeShot(testInfo, "2699-detail-title-desktop-zh.png", page);

    // 没有名字的 Worker（zh-CN）：h1 是「工人详情」。
    await page.goto(`/operator/workers/${NO_NAME_ID}`);
    await expect(
      page.getByRole("heading", { name: "工人详情", level: 1 }),
    ).toBeVisible();
    await expect(page.getByText(NO_NAME_ID)).toHaveCount(0);
  } finally {
    await context.close();
  }
});
