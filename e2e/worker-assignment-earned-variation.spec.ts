// 派工详情「到手金额」与已批准 Variation 保留的 e2e（#3735）：
// 造一张「已验收、含一个已批准 Variation」的单（测试进程直调真实命令，
// 写法照 top-up-variation-scenario 的 setupCheckedInJobWithVariation：
// publishE2eJob → grabAndCheckIn → proposeVariation → approveVariationE2e，
// 批准经 withInstantPayment 的 fake 网关当场到账，不需要收款实例），接着
// submitEvidence + acceptAssignment 走到 accepted。Worker 打开详情页：
// 「到手金额」卡合计 = 工单价格 + Variation（与 Earnings 同一账本口径，
// 同源相等由 worker.assignments.$assignmentId.test.ts 逐状态覆盖，这里只
// 串场景），已批准卡片只读保留（卡里没有按钮 / 表单）。最后 iPhone 15
//（393×852@3）与 Pixel 8（412×915@2.625）中英各截实得金额卡（验收标准 3）。
import { expect, test } from "@playwright/test";
import type { Locator, Page, TestInfo } from "@playwright/test";

import { repo } from "./support/db";
import {
  acceptAssignment,
  approveVariationE2e,
  cancelE2eJob,
  grabAndCheckIn,
  proposeVariation,
  publishE2eJob,
  submitEvidence,
} from "./support/flow";
import { login } from "./support/login";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";

/** 本文件专用账号（号段不与别的文件共用；发码 60 秒限频，各登录一次）。 */
const REQUESTER = {
  phone: "+642100037101",
  role: "requester",
  displayName: "E2E Earned Variation Requester 37101",
} as const;
const WORKER = {
  phone: "+642100037102",
  role: "worker",
  displayName: "E2E Earned Variation Worker 37102",
} as const;

const JOB_TITLE = "E2E worker earned variation job";
const VARIATION_NOTE = "Tap replacement, parts included.";

// publishE2eJob 固定价格 12000 分（NZ$120.00）；Variation 追加 2500 分
//（NZ$25.00）。验收写账本 workerPayableOnAcceptance = 14500 分。
const TOTAL_TEXT = "NZ$145.00";
const JOB_PRICE_TEXT = "NZ$120.00";
const VARIATION_AMOUNT_TEXT = "NZ$25.00";

/** 票面指定的 iPhone 15 视口。 */
const IPHONE_15 = { width: 393, height: 852 } as const;

/** 截图机型：每台新开带 deviceScaleFactor 的 context（写法同
 *  refund-notification），出图尺寸断言为视口 × DPR。 */
const DEVICES = [
  { key: "iphone15", viewport: IPHONE_15, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

/** 把实得金额卡滚进视口截图，断言物理像素 = 视口 × DPR 并挂成附件。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: { width: number; height: number },
  dpr: number,
  focus: Locator,
): Promise<void> {
  const file = testInfo.outputPath(name);
  await focus.evaluate((el) =>
    el.scrollIntoView({ block: "start", inline: "nearest" }),
  );
  await expect(focus).toBeInViewport();
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBe(Math.round(viewport.height * dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

test.use({ viewport: IPHONE_15 });

test("场景：验收后详情显示到手金额与构成、已批准 Variation 卡片只读保留（#3735）", async ({
  page,
  browser,
}, testInfo) => {
  // 建号查重再插：用例超时 Playwright 会重启 worker、对同一个共享库重跑，
  // 直接插会撞 users 手机号唯一约束（写法同 top-up-variation-scenario）。
  if ((await repo.getUserByPhone(REQUESTER.phone)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  const requester = (await repo.getUserByPhone(REQUESTER.phone))!;
  if ((await repo.getUserByPhone(WORKER.phone)) === undefined) {
    await repo.createUser(WORKER);
  }
  const worker = (await repo.getUserByPhone(WORKER.phone))!;

  let jobId: string | undefined;
  // finally 里的还原（含失败时）：失败只记日志，不顶掉 try 里原本的失败。
  try {
    // ---- 备状态：签到 → 提出并批准 Variation → 交证据 → 验收 ----
    const job = await publishE2eJob(requester.id, JOB_TITLE);
    jobId = job.id;
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await proposeVariation(worker.id, assignment.id, {
      amount: 2500,
      note: VARIATION_NOTE,
    });
    await approveVariationE2e(requester.id, assignment.id);
    await submitEvidence(worker.id, assignment.id);
    const accepted = await acceptAssignment(requester.id, assignment.id);
    expect(accepted.status).toBe("accepted");

    // ---- Worker 登录直达详情页 ----
    await login(page, WORKER.phone, `/worker/assignments/${assignment.id}`);

    // 到手金额卡：合计 = 工单价格 + Variation 两行分项，其余分项不出现。
    const earnedCard = page
      .locator("div.bg-card")
      .filter({ hasText: "Amount to you" });
    await expect(earnedCard).toHaveCount(1);
    await expect(earnedCard).toContainText(TOTAL_TEXT);
    await expect(earnedCard.getByTestId("earned-breakdown-jobPrice")).toContainText(
      JOB_PRICE_TEXT,
    );
    await expect(
      earnedCard.getByTestId("earned-breakdown-variation"),
    ).toContainText(VARIATION_AMOUNT_TEXT);
    for (const absent of ["callOutFee", "repairFee", "dispute", "other"]) {
      await expect(
        earnedCard.getByTestId(`earned-breakdown-${absent}`),
      ).toHaveCount(0);
    }

    // 已批准 Variation 卡片只读保留：金额与说明还在，卡里没有按钮 / 表单。
    const approvedCard = page
      .locator("div.bg-card")
      .filter({ hasText: "Variation approved" });
    await expect(approvedCard).toHaveCount(1);
    await expect(approvedCard).toContainText(VARIATION_AMOUNT_TEXT);
    await expect(approvedCard).toContainText(VARIATION_NOTE);
    await expect(approvedCard.getByRole("button")).toHaveCount(0);
    await expect(approvedCard.locator("form")).toHaveCount(0);

    // 验收标准 3：手机视口（带 DPR）截实得金额卡，中英各一张。
    const detailUrl = `/worker/assignments/${assignment.id}`;
    const titles = { en: "Amount to you", "zh-CN": "到手金额" } as const;
    for (const lang of ["en", "zh-CN"] as const) {
      if (lang !== "en") {
        await switchLang(page, lang, detailUrl);
      }
      const storageState = await page.context().storageState();
      for (const device of DEVICES) {
        const context = await browser.newContext({
          viewport: device.viewport,
          deviceScaleFactor: device.dpr,
          storageState,
        });
        try {
          const shotPage = await context.newPage();
          await shotPage.goto(detailUrl);
          const card = shotPage
            .locator("div.bg-card")
            .filter({ hasText: titles[lang] });
          await expect(card).toHaveCount(1);
          await expect(card).toContainText(TOTAL_TEXT);
          await takeShot(
            testInfo,
            `worker-earned-3735-${lang}-${device.key}.png`,
            shotPage,
            device.viewport,
            device.dpr,
            card,
          );
        } finally {
          await context.close();
        }
      }
    }
    // 切回 en，不把语言偏好漏给后面的用例。
    await switchLang(page, "en", detailUrl);
  } finally {
    // 失败时可能停在 open（写法同 top-up-variation-scenario 的 cancelIfStillOpen）。
    if (jobId !== undefined) {
      try {
        const current = await repo.getJob(jobId);
        if (current?.status === "open") {
          await cancelE2eJob(requester.id, jobId);
        }
      } catch (error) {
        console.error(`还原 Job 失败：${String(error)}`);
      }
    }
  }
});
