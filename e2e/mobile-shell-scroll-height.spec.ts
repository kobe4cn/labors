// 手机外壳滚动高度 e2e（#2507）：Worker 手机布局的滚动容器（shell-worker
// 的 min-h-0 flex-1 overflow-y-auto）没有定位时，页面里 legend.sr-only 等
// 绝对定位元素的定位祖先落到滚动容器外，位置按内容高度算，把 html 的
// scrollHeight 撑过视口——整页能往下拖出一片空白，底部 TabBar 跟着外层
// 滚动被推离屏幕。锁两件事：Worker 资料页（两个 sr-only 复选框组）与
// 已验收未评分的 Assignment 详情页（评分单选组的 sr-only legend 只在
// accepted 且未评分时渲染）在 iPhone 15 / Pixel 8 两个视口下 html
// scrollHeight 都不超过视口高度、滚到底没有外层滚动，各留整页截图给
// PR 的 Browser check。
//
// 号码 25071 / 25072（发码 60 秒 / 号码限频，每账号整场只登录一次；e2e 里
// 已占用的号段见各 spec 头注释）。只登录 Worker：Requester 的发布与验收
// 走 flow.ts 夹具（测试进程直调命令门面），不开浏览器。评分组的存在性
// 先断言再测高度，页面没渲染出来时高度断言不许空过；scrollHeight 断言
// 在 fullPageScreenshot 之前做——截图会临时拉高视口，先截图就测不出了。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { repo } from "./support/db";
import {
  acceptAssignment,
  checkIn,
  grab,
  publishE2eJob,
  submitEvidence,
} from "./support/flow";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

// 票面指定的两种真机视口：iPhone 15 与 Pixel 8。
const IPHONE_15 = { width: 393, height: 852 };
const PIXEL_8 = { width: 412, height: 915 };

const ACCOUNTS = {
  requester: { id: "requester-2507", phone: "+64210025072", role: "requester" },
  worker: { id: "worker-2507", phone: "+64210025071", role: "worker" },
} as const;

const JOB_TITLE = "E2E mobile shell scroll height job";
const SCREENSHOT_DIR = "test-results/2507";

let worker: Page;
let context: BrowserContext;
let assignmentId: string;

test.beforeAll(async ({ browser }) => {
  // 建号查重再插：测试超时会让 Playwright 重启 worker、beforeAll 对同一个
  // 共享库重跑，直接插会撞 users 主键（写法同 mobile-input-zoom）。
  for (const account of [ACCOUNTS.requester, ACCOUNTS.worker]) {
    if ((await repo.getUser(account.id)) === undefined) {
      await repo.createUser(account);
    }
  }
  context = await browser.newContext({ viewport: IPHONE_15 });
  worker = await context.newPage();
  await login(worker, ACCOUNTS.worker.phone, "/");

  // 流转到 accepted 且未评分：评分单选组（sr-only legend）才会渲染。
  const job = await publishE2eJob(ACCOUNTS.requester.id, JOB_TITLE);
  const assignment = await grab(ACCOUNTS.worker.id, job.id);
  await checkIn(ACCOUNTS.worker.id, assignment.id);
  await submitEvidence(ACCOUNTS.worker.id, assignment.id);
  await acceptAssignment(ACCOUNTS.requester.id, assignment.id);
  assignmentId = assignment.id;
});

test.afterAll(async () => {
  await context.close();
});

/**
 * 断言整页（html）没有超出视口的可滚动高度、滚到底也没有外层滚动：
 * scrollHeight 是布局测量值，用 expect.poll 等布局稳定再断言；失败时把
 * 两个测量值一起报出来，定位是撑高了多少。断言在 fullPageScreenshot
 * 之前做——截图会临时拉高视口，先截图就测不出了。
 */
async function expectNoOuterScroll(page: Page): Promise<void> {
  const measured = { scrollHeight: 0, viewportHeight: 0 };
  await expect
    .poll(async () => {
      const m = await page.evaluate(() => ({
        scrollHeight: document.documentElement.scrollHeight,
        viewportHeight: window.innerHeight,
      }));
      measured.scrollHeight = m.scrollHeight;
      measured.viewportHeight = m.viewportHeight;
      return m.scrollHeight <= m.viewportHeight;
    })
    .toBe(true);
  expect(measured.scrollHeight).toBeLessThanOrEqual(measured.viewportHeight);
  // 外层没有可滚高度时 window 滚动停在 0：TabBar 不会被推出屏幕。
  const scrolled = await page.evaluate(() => {
    window.scrollTo(0, document.documentElement.scrollHeight);
    return window.scrollY;
  });
  expect(scrolled).toBe(0);
}

/** 两个视口各断言一次并截整页图（视口切换写法同 mobile-input-zoom）。 */
async function expectNoOuterScrollAtBothPhones(
  page: Page,
  screenshotStem: string,
): Promise<void> {
  for (const [viewport, name] of [
    [IPHONE_15, "iphone15"],
    [PIXEL_8, "pixel8"],
  ] as const) {
    await page.setViewportSize(viewport);
    await expectNoOuterScroll(page);
    await fullPageScreenshot(page, `${SCREENSHOT_DIR}/${screenshotStem}-${name}.png`);
  }
}

test("Worker 资料页在 iPhone 15 / Pixel 8 下 html 不超出视口高度（#2507）", async () => {
  await worker.goto("/worker/me");
  // 页面上的三个 sr-only legend（技能 / 设备 / 会说的语言复选框组，#2814）
  // 就是撑高外层页面的元素：先证明它们在页面上，高度断言才不空过。
  await expect(worker.locator("legend.sr-only")).toHaveCount(3);
  await expectNoOuterScrollAtBothPhones(worker, "worker-me");
});

test("已验收未评分的 Assignment 详情页在两个视口下 html 不超出视口高度（#2507）", async () => {
  await worker.goto(`/worker/assignments/${assignmentId}`);
  // 评分单选组只在 accepted 且未评分时渲染：先断言它存在且唯一（页面
  // 没渲染出来就失败），高度断言才不是在短页面上空过。
  await expect(worker.locator("legend.sr-only")).toHaveCount(1);
  await expectNoOuterScrollAtBothPhones(worker, "assignment");
});
