// Ban 3e（#2012，#1504 拆 5/5）：Operator 下 Ban / 解除各给 Worker 发一条
// 站内通知（不发短信），Worker 从通知点进「我的」页的暂停提示区块，解除后
// 提示消失。下 Ban / 解除页面走不到（Operator 命令），由测试进程直调
// marketplaceWithInbox() 的生产组装（通知落库、短信出口是 FakeSmsSender，
// 一并断言「没发短信」）。专用 Worker（playwright workers=1、共享库，
// 不能 Ban 共享的 worker-1 / worker-2），解除在同一用例里做完。桌面与 390
// 宽各一套截图存 test-results/worker-ban/（#1493 决定 Q9）。到期场景 e2e
// 拨不了服务端时钟，由 #2009 / #2010 的单元测试覆盖，这里只走解除。
import { expect, test } from "@playwright/test";

import { formatDayKey, localDayKey } from "../app/i18n/datetime";
import { marketplaceWithInbox, repo } from "./support/db";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

const WORKER_PHONE = "+64212012001";
const BAN_REASON = "Repeated no-shows";

// 解除通知文案（app/i18n/en/notifications.ts，#2011 定稿，不改）。
const UNBANNED_NOTICE =
  "You can grab new jobs again. The platform has lifted the pause.";

/** Ban 通知文案（#3314，NOTI-029）：带到期日与理由，通知页渲染时读当前
 *  Ban 状态拼出来（下着 Ban 看就是这条；解除后回落不带理由的旧文案）。
 *  到期日与页面同源：core 的 banWorker 原样存 expiresAt，渲染用
 *  最后生效的 NZ 本地日（expiresAt 前 1ms，含当天，同「我的」页）。 */
function bannedNoticeText(reason: string, expiresAt: Date): string {
  return `The platform has paused you from grabbing new jobs until ${formatDayKey(localDayKey(new Date(expiresAt.getTime() - 1)), "en")} (inclusive). Reason: ${reason}. You can grab again automatically after that date; see Me for details.`;
}

/** 手机宽视口（#2012 验收标准：390 宽截图）。 */
const MOBILE = { width: 390, height: 844 };

test(
  "下 Ban / 解除各发一条站内通知，不发短信；点进说明页，解除后提示消失（#2012）",
  async ({ page }) => {
    const worker = await repo.createUser({ phone: WORKER_PHONE, role: "worker" });
    const { commands, sms } = marketplaceWithInbox();

    // Operator 下 Ban（理由 7 天后到期）。expiresAt 原样入库（core 只校验
    // 不改写），通知文案里的到期日由它算出（最后生效日）。
    const banExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60_000);
    await commands.banWorker({
      workerId: worker.id,
      operatorId: "operator-2",
      reason: BAN_REASON,
      expiresAt: banExpiresAt,
    });
    expect(sms.sent.filter((s) => s.phone === WORKER_PHONE)).toHaveLength(0);

    await login(page, WORKER_PHONE, "/");
    const desktopViewport = page.viewportSize();
    if (!desktopViewport) {
      throw new Error("worker-ban 截图需要固定视口：viewportSize() 为空");
    }

    // 通知页恰好一条 banned 通知按钮（#3314：文案带到期日与理由）。
    await page.goto("/worker/notifications");
    const noticeText = bannedNoticeText(BAN_REASON, banExpiresAt);
    const bannedNotice = page.getByRole("button", { name: noticeText });
    await expect(bannedNotice).toHaveCount(1);
    await expect(bannedNotice).toBeVisible();
    await fullPageScreenshot(
      page,
      "test-results/worker-ban/notifications-banned-desktop.png",
    );

    // 点开 → 「我的」页 #ban 区块：标题、到期日、理由。
    await bannedNotice.click();
    await expect(page).toHaveURL(/\/worker\/me#ban$/);
    const banBlock = page.locator("#ban");
    await expect(banBlock).toHaveCount(1);
    const banAlert = banBlock.getByRole("alert");
    await expect(
      banAlert.getByText("Paused from grabbing new jobs", { exact: true }),
    ).toHaveCount(1);
    await expect(banAlert.getByText(/^Until /)).toHaveCount(1);
    await expect(
      banAlert.getByText(`Reason: ${BAN_REASON}`, { exact: true }),
    ).toHaveCount(1);
    await fullPageScreenshot(page, "test-results/worker-ban/me-ban-desktop.png");

    // 接单列表顶部（#2010 复用同一组件）：同一份标题与理由。
    await page.goto("/worker/jobs");
    const jobsBan = page.locator("#ban");
    await expect(jobsBan).toHaveCount(1);
    await expect(
      jobsBan.getByText("Paused from grabbing new jobs", { exact: true }),
    ).toHaveCount(1);
    await expect(
      jobsBan.getByText(`Reason: ${BAN_REASON}`, { exact: true }),
    ).toHaveCount(1);
    await fullPageScreenshot(page, "test-results/worker-ban/jobs-ban-desktop.png");

    // 390 宽一套：同样的三个页面。
    await page.setViewportSize(MOBILE);
    await page.goto("/worker/notifications");
    await expect(page.getByRole("button", { name: noticeText })).toHaveCount(1);
    await fullPageScreenshot(
      page,
      "test-results/worker-ban/notifications-banned-390.png",
    );
    await page.goto("/worker/me");
    await expect(page.locator("#ban")).toHaveCount(1);
    await fullPageScreenshot(page, "test-results/worker-ban/me-ban-390.png");
    await page.goto("/worker/jobs");
    await expect(page.locator("#ban")).toHaveCount(1);
    await fullPageScreenshot(page, "test-results/worker-ban/jobs-ban-390.png");
    await page.setViewportSize(desktopViewport);

    // 解除：unbanned 通知、点进「我的」页提示消失；仍然不发短信。
    await commands.unbanWorker({
      workerId: worker.id,
      operatorId: "operator-2",
      reason: "Appeal accepted",
    });
    expect(sms.sent.filter((s) => s.phone === WORKER_PHONE)).toHaveLength(0);

    await page.goto("/worker/notifications");
    const unbannedNotice = page.getByRole("button", { name: UNBANNED_NOTICE });
    await expect(unbannedNotice).toHaveCount(1);
    await unbannedNotice.click();
    await expect(page).toHaveURL(/\/worker\/me$/);
    // 先断言页面已加载（「我的」页有两个 My settings，按 #2009 用例用
    // 「My credentials」链接判断），再断言提示区块没了。
    const credentials = page.getByRole("link", { name: "My credentials" });
    await expect(credentials).toHaveCount(1);
    await expect(page.locator("#ban")).toHaveCount(0);
    expect(sms.sent.filter((s) => s.phone === WORKER_PHONE)).toHaveLength(0);
  },
);
