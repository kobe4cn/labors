// 手机端输入控件 e2e（#2423）：输入控件手机宽度 16px（text-base sm:text-sm）
// 防 iOS Safari 聚焦 <16px 输入框自动放大；原生日期 / 时间框在 375px 不撑出
// 卡片（appearance-none + min-w-0，样式见 app.css 的 base 层）。
// 锁三件事：登录页 / 发单页 / Worker 派单页 375 宽无横向滚动（scrollWidth
// 不超过视口）并留整页截图；发单页 3 个原生日期时间框的右边界都在所在
// Card 内、computed font-size 16px；桌面 1280 日期框回落 14px（sm:text-sm）。
//
// Chromium 测不出 iOS 给 date / time 的固有最小宽度，这些断言只能防回归，
// 真机效果（iPhone Safari 聚焦不放大、日期框不溢出）要人在 PR 的 Browser
// check 里确认。发单页在生产构建里发布不了（无支付网关 503），本文件只
// 渲染不点发布。视口切换都在 finally 恢复。
//
// 号码 24231 / 24232（发码 60 秒 / 号码限频，每账号整场只登录一次；e2e 里
// 已占用的号段见各 spec 头注释）。Worker 的单走 flow.ts 夹具发布 + Grab，
// 不占 Worker 列表的共用种子链。
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

type Viewport = { width: number; height: number };

import { repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

const MOBILE: Viewport = { width: 375, height: 812 };
const DESKTOP: Viewport = { width: 1280, height: 800 };

const ACCOUNTS = {
  requester: { id: "requester-2423", phone: "+64210024231", role: "requester" },
  worker: { id: "worker-2423", phone: "+64210024232", role: "worker" },
} as const;

const JOB_TITLE = "E2E mobile input zoom job";
const SCREENSHOT_DIR = "test-results/2423";

let requester: Page;
let worker: Page;
let assignmentId: string;
const contexts: BrowserContext[] = [];

test.beforeAll(async ({ browser }) => {
  // 建号查重再插：测试超时会让 Playwright 重启 worker、beforeAll 对同一个
  // 共享库重跑，直接插会撞 users 主键（写法同 job-photos-scenario）。
  for (const account of [ACCOUNTS.requester, ACCOUNTS.worker]) {
    if ((await repo.getUser(account.id)) === undefined) {
      await repo.createUser(account);
    }
  }
  const open = async (
    account: (typeof ACCOUNTS)[keyof typeof ACCOUNTS],
    viewport: Viewport,
  ): Promise<Page> => {
    const context = await browser.newContext({ viewport });
    contexts.push(context);
    const page = await context.newPage();
    await login(page, account.phone, "/");
    return page;
  };
  requester = await open(ACCOUNTS.requester, DESKTOP);
  worker = await open(ACCOUNTS.worker, MOBILE);

  const job = await publishE2eJob(ACCOUNTS.requester.id, JOB_TITLE);
  assignmentId = (await grab(ACCOUNTS.worker.id, job.id)).id;
});

test.afterAll(async () => {
  for (const context of contexts) {
    await context.close();
  }
});

/** 临时切 375 宽：等 visible 里的元素可见、断言页面没有横向滚动后截整页
 * 图（视口在 finally 恢复；写法同 location-mismatch-scenario 的
 * screenshotAt375，#1901 / #1902 的两处内联）。 */
async function screenshotAt375(
  page: Page,
  name: string,
  visible: Locator[],
): Promise<void> {
  const original = page.viewportSize();
  if (!original) {
    throw new Error("screenshotAt375 需要固定视口：viewportSize() 为空");
  }
  await page.setViewportSize(MOBILE);
  try {
    for (const locator of visible) {
      await expect(locator).toBeVisible();
    }
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await fullPageScreenshot(page, `${SCREENSHOT_DIR}/${name}-375.png`);
  } finally {
    await page.setViewportSize(original);
  }
}

const fontSizeOf = (locator: Locator): Promise<string> =>
  locator.evaluate((el) => getComputedStyle(el).fontSize);

/** 控件右边界不超出所在 Card（rounded-card）的右边界。 */
async function expectInsideCard(input: Locator): Promise<void> {
  const box = await input.boundingBox();
  expect(box).not.toBeNull();
  const card = input.locator(
    "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' rounded-card ')][1]",
  );
  const cardBox = await card.boundingBox();
  expect(cardBox).not.toBeNull();
  expect(box!.x + box!.width).toBeLessThanOrEqual(
    cardBox!.x + cardBox!.width + 0.5,
  );
}

test("登录页 375：手机号输入框可见、16px、无横向滚动（#2423）", async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: MOBILE });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto("/login");

  const phone = page.getByLabel("Mobile number");
  await expect(phone).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  // 聚焦自动放大的根因就是 <16px：锁 computed font-size。
  expect(await fontSizeOf(phone)).toBe("16px");
  await fullPageScreenshot(page, `${SCREENSHOT_DIR}/login-375.png`);
});

test("发单页 375：送货字段出现、日期时间行不溢出、日期时间框 16px（#2423）", async () => {
  const original = requester.viewportSize();
  expect(original).not.toBeNull();
  await requester.setViewportSize(MOBILE);
  try {
    await requester.goto("/requester/jobs/new");
    // networkidle 等 JS 加载完、水合结束（写法同 #3460）：水合前选的
    // Category 会被受控 select 重置成空——load 事件只等资源加载完，水合
    // 渲染在慢机上可能更晚完成（#3391 的 CI 偶发根因）。
    await requester.waitForLoadState("networkidle");
    const categorySelect = requester.getByLabel("Category");
    await categorySelect.selectOption("delivery");
    // 水合完成的兜底证据：React 接管受控 select 后若仍把值重置，这里当场红。
    await expect(categorySelect).toHaveValue("delivery");
    await expect(
      requester.getByText("Pickup address", { exact: true }),
    ).toBeVisible();
    await expect(requester.getByText("Drop-off address")).toBeVisible();

    expect(
      await requester.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);

    // 原生日期时间框全页正好 3 个（1 date + 2 time）：先锁数量再逐个查，
    // 不然定位不到时逐个断言会空过（#1101）。
    const dateOrTime = requester.locator('input[type="date"], input[type="time"]');
    await expect(dateOrTime).toHaveCount(3);
    for (const input of await dateOrTime.all()) {
      expect(await fontSizeOf(input)).toBe("16px");
      await expectInsideCard(input);
    }

    await fullPageScreenshot(requester, `${SCREENSHOT_DIR}/jobs-new-375.png`);
  } finally {
    await requester.setViewportSize(original!);
  }
});

test("Worker 派单页 375：无横向滚动（#2423）", async () => {
  await worker.goto(`/worker/assignments/${assignmentId}`);
  const heading = worker.getByRole("heading", { name: JOB_TITLE });
  await expect(heading).toBeVisible();
  await screenshotAt375(worker, "worker-assignment", [heading]);
});

test("桌面 1280：日期框回落 14px（sm:text-sm，#2423）", async () => {
  const original = requester.viewportSize();
  expect(original).not.toBeNull();
  await requester.setViewportSize(DESKTOP);
  try {
    await requester.goto("/requester/jobs/new");
    const date = requester.locator('input[name="date"]');
    await expect(date).toHaveCount(1);
    expect(await fontSizeOf(date)).toBe("14px");
  } finally {
    await requester.setViewportSize(original!);
  }
});
