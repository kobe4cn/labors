// Dispute 后续 C（#439，GLOSSARY「Bad-faith Flag」）：Requester 标记中时，
// Worker 在 Job 详情页抢单按钮上方看到一条中性提示，不含次数、理由、
// Operator；撤销后提示消失，没被标记的 Requester 的单不显示。Operator 端
// 还没有打标记的页面，标记由测试进程直接 INSERT 进 bad_faith_flag_events
//（表只允许插入），撤销走真实门面 disputes().revokeBadFaithFlag。专用
// Requester / Worker（共享库、workers=1：不能标记共享的 requester-1，也
// 不重复登录 worker-1 撞 60 秒限频），撤销在同一用例里做完，不影响别的
// spec 的详情页。桌面与 390 宽截图存 test-results/requester-dispute-notice/。
import { expect, test } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { disputes, pool, repo } from "./support/db";
import { publishE2eJob } from "./support/flow";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

const FLAGGED_REQUESTER_PHONE = "+64212439001";
const PLAIN_REQUESTER_PHONE = "+64212439002";
const WORKER_PHONE = "+64212439003";
const FLAG_REASON = "E2E bad-faith reason 439";
const FLAG_OPERATOR = "operator-e2e-439";

// 提示文案（app/i18n/*/worker.ts 的 worker.jobDetail.requesterDisputeNotice）。
const NOTICE_EN =
  "This requester has a dispute record. Please confirm the requirements before grabbing.";
const NOTICE_ZH = "该发单方有 Dispute 记录，请确认要求后再抢单";

const MOBILE = { width: 390, height: 844 };
const SHOTS = "test-results/requester-dispute-notice";

test(
  "被标记的 Requester 的单显示中性提示（中英文、390 宽不溢出），撤销后消失，未标记的单不显示（#439）",
  async ({ page }) => {
    const flagged = await repo.createUser({
      phone: FLAGGED_REQUESTER_PHONE,
      role: "requester",
    });
    const plain = await repo.createUser({
      phone: PLAIN_REQUESTER_PHONE,
      role: "requester",
    });
    const worker = await repo.createUser({ phone: WORKER_PHONE, role: "worker" });
    await repo.saveWorkerProfile({
      userId: worker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    const flaggedJob = await publishE2eJob(flagged.id, "E2E flagged requester job");
    const plainJob = await publishE2eJob(plain.id, "E2E plain requester job");
    await pool.query(
      `INSERT INTO bad_faith_flag_events
         (requester_id, action, assignment_id, operator_id, reason, at)
       VALUES ($1, 'flag', NULL, $2, $3, now())`,
      [flagged.id, FLAG_OPERATOR, FLAG_REASON],
    );

    await login(page, WORKER_PHONE, "/");
    const desktopViewport = page.viewportSize();
    if (!desktopViewport) {
      throw new Error("requester-dispute-notice 截图需要固定视口：viewportSize() 为空");
    }
    const grabButton = page.getByRole("button", { name: "Grab this job" });

    // 英文：抢单按钮上方恰好一条完整提示；页面不含理由、Operator、次数。
    await page.goto(`/worker/jobs/${flaggedJob.id}`);
    await expect(grabButton).toBeVisible();
    const notice = page.getByText(NOTICE_EN, { exact: true });
    await expect(notice).toHaveCount(1);
    await expect(notice).toBeVisible();
    const noticeBox = await notice.boundingBox();
    const grabBox = await grabButton.boundingBox();
    expect(noticeBox).not.toBeNull();
    expect(grabBox).not.toBeNull();
    expect(noticeBox!.y + noticeBox!.height).toBeLessThanOrEqual(grabBox!.y);
    const html = await page.content();
    expect(html).not.toContain(FLAG_REASON);
    expect(html).not.toContain(FLAG_OPERATOR);
    await fullPageScreenshot(page, `${SHOTS}/notice-en-desktop.png`);

    // 390 宽：提示整行可见，没有横向溢出。
    await page.setViewportSize(MOBILE);
    await page.goto(`/worker/jobs/${flaggedJob.id}`);
    await expect(page.getByText(NOTICE_EN, { exact: true })).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(MOBILE.width);
    await fullPageScreenshot(page, `${SHOTS}/notice-en-390.png`);

    // 中文：同一位置出现中文提示（390 宽与桌面各一张）。
    await switchLang(page, "zh-CN", `/worker/jobs/${flaggedJob.id}`);
    const noticeZh = page.getByText(NOTICE_ZH, { exact: true });
    await expect(noticeZh).toHaveCount(1);
    await expect(noticeZh).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(MOBILE.width);
    await fullPageScreenshot(page, `${SHOTS}/notice-zh-390.png`);
    await page.setViewportSize(desktopViewport);
    await page.goto(`/worker/jobs/${flaggedJob.id}`);
    await expect(page.getByText(NOTICE_ZH, { exact: true })).toBeVisible();
    await fullPageScreenshot(page, `${SHOTS}/notice-zh-desktop.png`);
    await switchLang(page, "en", `/worker/jobs/${flaggedJob.id}`);
    await expect(grabButton).toBeVisible();

    // 没被标记的 Requester 的单：抢单按钮在，没有提示。
    await page.goto(`/worker/jobs/${plainJob.id}`);
    await expect(grabButton).toBeVisible();
    await expect(page.getByText(NOTICE_EN, { exact: true })).toHaveCount(0);

    // 撤销后刷新：提示消失，抢单按钮仍在。
    await disputes().revokeBadFaithFlag(
      FLAG_OPERATOR,
      flagged.id,
      "E2E revoke reason 439",
    );
    await page.goto(`/worker/jobs/${flaggedJob.id}`);
    await expect(grabButton).toBeVisible();
    await expect(page.getByText(NOTICE_EN, { exact: true })).toHaveCount(0);
  },
);
