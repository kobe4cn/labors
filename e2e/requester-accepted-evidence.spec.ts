// 已验收后 Requester 端的只读完工凭证（#2438，#2436 拆分 2/2 的场景
// e2e）：390 宽手机视口下，发单方打开已验收工单的详情页，「Completion
// evidence」块完工后一栏仍能看到 Worker 提交的 2 张完工照片（图片真的
// 解码出来），验收区已随 acceptance 为 null 消失——没有「Confirm
// acceptance」按钮。造已验收单的 4 步照 warranty-walkthrough 的
// acceptedJob 内联（那是那个文件的私有函数、依赖文件内常量，不 import）：
// Worker 全程走命令不登录，Requester 整场只登录一次（发码 60 秒限频）。
// 判断只读块靠 h2「Completion evidence」而不是两栏：验收卡里也有同名的
// Before / After completion 两栏（#2437），必须先断言 h2 唯一再做其他断
// 言。截图存 test-results/requester-accepted-evidence/。
import { expect, test } from "@playwright/test";

import { repo } from "./support/db";
import {
  acceptAssignment,
  grabAndCheckIn,
  publishE2eJob,
  submitEvidence,
} from "./support/flow";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

const REQUESTER_PHONE = "+64212438001";
const WORKER_PHONE = "+64212438002";
const JOB_TITLE = "E2E accepted evidence job";
const MOBILE = { width: 390, height: 844 };
const SHOTS = "test-results/requester-accepted-evidence";

test("390 宽下发单方在已验收工单详情页仍能看到完工照片，没有确认验收按钮，页面不横向溢出（#2438）", async ({
  page,
}) => {
  // 命令造一张已验收单：publish → Grab + Check-in（1 张 Before）→
  // submitEvidence（2 张完工照片、默认英文说明）→ accept。
  const requester = await repo.createUser({
    phone: REQUESTER_PHONE,
    role: "requester",
  });
  const worker = await repo.createUser({ phone: WORKER_PHONE, role: "worker" });
  const job = await publishE2eJob(requester.id, JOB_TITLE);
  const assignment = await grabAndCheckIn(worker.id, job.id);
  await submitEvidence(worker.id, assignment.id);
  await acceptAssignment(requester.id, assignment.id);

  // 390 宽手机视口（Playwright 默认 1280×720）：登录（整场一次）直接落到详情页。
  await page.setViewportSize(MOBILE);
  await login(page, REQUESTER_PHONE, `/requester/jobs/${job.id}`);

  // 只读块存在且唯一：先断言 h2（验收卡也有同名的两栏，只有 h2 能区分
  // 只读块），后面的否定断言才不会空过（#1101）。
  const evidenceHeading = page.getByRole("heading", {
    level: 2,
    name: "Completion evidence",
  });
  await expect(evidenceHeading).toHaveCount(1);
  await expect(evidenceHeading).toBeVisible();

  // 完工后一栏只此一处，里面 2 张完工照片都可见且真的解码出来（不是撕图占位）。
  const afterSection = page.getByRole("region", {
    name: "After completion",
    exact: true,
  });
  await expect(afterSection).toHaveCount(1);
  const afterPhotos = afterSection.locator("img");
  await expect(afterPhotos).toHaveCount(2);
  for (const photo of await afterPhotos.all()) {
    await expect(photo).toBeVisible();
    await expect
      .poll(() =>
        photo.evaluate((el) => (el as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
  }

  // 已验收：没有「Confirm acceptance」按钮。
  await expect(
    page.getByRole("button", { name: "Confirm acceptance" }),
  ).toHaveCount(0);

  // 390 宽无横向溢出，截整页图。
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(MOBILE.width);
  await fullPageScreenshot(page, `${SHOTS}/accepted-evidence-390-en.png`);
});
