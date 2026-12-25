// Operator 的 Worker 导航入口与 Ban 场景走通（#1940，#1503 拆 4/4）：
// 专用 general Operator 登录后从侧栏「Workers」进入 /operator/workers，
// 给专用 Worker 下 Ban（带到期日）→ 列表显示状态与到期日 → 点名字进
// Ban 历史详情 → 返回列表解除 → 再进详情看两条历史。照
// warranty-walkthrough 的走通检查写法：登录后不许直接输网址，只走导航
// 和页面点击（入口就是本票要接的导航项）。发码有 60 秒 / 号码的限频，
// 种子 operator-1 / operator-2 在别的 spec 已用过，本 spec 现建专用账号
//（号段 …1940/1941，不与别的文件共用）；不 Ban 共享种子 worker-1 /
// worker-2。桌面宽度一套截图（下 Ban、列表显示、解除、历史）附 PR。
import { expect, test, type Page } from "@playwright/test";

import { localDayKey } from "../app/i18n/datetime";
import { repo } from "./support/db";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const WORKER_PHONE = "+64210001940";
const OPERATOR_PHONE = "+64210001941";
const WORKER_NAME = "Ban Target 1940";
const OPERATOR_NAME = "Ban Operator 1940";
const BAN_REASON = "Ban 1d scenario #1940";
const UNBAN_REASON = "Unban scenario #1940";

/** 侧栏「Workers」项：点导航进列表页，workers 项高亮。 */
async function openWorkersViaNav(page: Page): Promise<void> {
  await clickNav(page, /^Operator main navigation$/, /^Workers$/);
  await expect(page).toHaveURL(/\/operator\/workers$/);
  // 外壳导航是普通 <a>，clickNav 已等 load；这里按元素断言当前项。
  const item = page
    .getByRole("navigation", { name: "Operator main navigation" })
    .getByRole("link", { name: "Workers", exact: true });
  await expect(item).toHaveCount(1);
  await expect(item).toHaveAttribute("aria-current", "page");
}

/** 详情页的导航「Workers」项仍高亮（/operator/workers 前缀覆盖详情页）。 */
async function expectNavWorkersCurrent(page: Page): Promise<void> {
  const item = page
    .getByRole("navigation", { name: "Operator main navigation" })
    .getByRole("link", { name: "Workers", exact: true });
  await expect(item).toHaveCount(1);
  await expect(item).toHaveAttribute("aria-current", "page");
}

test("Operator 从导航「Workers」进入：下 Ban（带到期日）→ 列表显示 → 详情历史 → 解除 → 两条历史（#1940）", async ({
  page,
}) => {
  await repo.createUser({
    phone: WORKER_PHONE,
    role: "worker",
    displayName: WORKER_NAME,
  });
  await repo.createUser({
    phone: OPERATOR_PHONE,
    role: "operator",
    displayName: OPERATOR_NAME,
  });
  const banWorker = await repo.getUserByPhone(WORKER_PHONE);
  expect(banWorker).toBeDefined();

  // 登录落到 Operator 首页，再从导航「Workers」进列表（票面场景）。
  await login(page, OPERATOR_PHONE, "/operator/jobs");
  forbidDirectNavigation(page);

  // 1. 列表：专用 Worker 一行，未 Ban、无到期日。
  await openWorkersViaNav(page);
  const row = page.getByRole("row", { name: /^Ban Target 1940\b/ });
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("cell").nth(1)).toHaveText("Not banned");
  await expect(row.getByRole("cell").nth(2)).toHaveText("—");

  // 2. 理由 + NZ 后天下 Ban：该行显示已被 Ban、到期日是所填的那天。
  const [y, m, d] = localDayKey(new Date()).split("-").map(Number);
  // 到期日取 NZ 后天、不取明天（#2299）：取值和提交之间跨过 NZ 午夜
  // 时，「明天」变成今天，服务端按「必须晚于今天」挡成 400
  const tomorrowNz = new Date(Date.UTC(y!, m! - 1, d! + 2))
    .toISOString()
    .slice(0, 10);
  await row.getByLabel("Reason").fill(BAN_REASON);
  await row.getByLabel("Expiry date (optional)").fill(tomorrowNz);
  await row.getByRole("button", { name: "Ban", exact: true }).click();
  await expect(row.getByRole("cell").nth(1)).toHaveText("Banned");
  await expect(row.getByRole("cell").nth(2)).toHaveText(tomorrowNz);
  await fullPageScreenshot(page, "test-results/1940-ban-desktop-en.png");
  await fullPageScreenshot(page, "test-results/1940-list-desktop-en.png");

  // 3. 点名字进 Ban 历史详情：一条历史（Ban / 本票 Operator / 所填理由），
  //    导航 workers 项仍高亮。
  await row.getByRole("link", { name: WORKER_NAME }).click();
  await expect(page).toHaveURL(
    new RegExp(`/operator/workers/${banWorker!.id}$`),
  );
  // #2699：h1 是 Worker 名字，「Ban history」降为 h2 区块标题。
  await expect(
    page.getByRole("heading", { name: WORKER_NAME, level: 1 }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Ban history", level: 2 }),
  ).toBeVisible();
  await expectNavWorkersCurrent(page);
  const historyRows = banHistoryRows(page);
  await expect(historyRows).toHaveCount(1);
  const first = historyRows.nth(0).getByRole("cell");
  await expect(first.nth(0)).toHaveText("Ban");
  await expect(first.nth(1)).toHaveText(OPERATOR_NAME);
  await expect(first.nth(3)).toHaveText(BAN_REASON);
  await expect(first.nth(4)).toHaveText(tomorrowNz);

  // 4. 「Back to workers」回列表，填理由解除：该行回到未被 Ban。
  await page.getByRole("link", { name: "Back to workers" }).click();
  await expect(page).toHaveURL(/\/operator\/workers$/);
  const rowAfter = page.getByRole("row", { name: /^Ban Target 1940\b/ });
  await expect(rowAfter).toHaveCount(1);
  await rowAfter.getByLabel("Reason").fill(UNBAN_REASON);
  await rowAfter.getByRole("button", { name: "Unban", exact: true }).click();
  await expect(rowAfter.getByRole("cell").nth(1)).toHaveText("Not banned");
  await fullPageScreenshot(page, "test-results/1940-unban-desktop-en.png");

  // 5. 再进详情：两条历史按顺序，第二条是解除、无到期日。
  await rowAfter.getByRole("link", { name: WORKER_NAME }).click();
  await expect(page).toHaveURL(
    new RegExp(`/operator/workers/${banWorker!.id}$`),
  );
  // #2699：h1 是 Worker 名字，「Ban history」降为 h2 区块标题。
  await expect(
    page.getByRole("heading", { name: WORKER_NAME, level: 1 }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Ban history", level: 2 }),
  ).toBeVisible();
  const allRows = banHistoryRows(page);
  await expect(allRows).toHaveCount(2);
  const second = allRows.nth(1).getByRole("cell");
  await expect(second.nth(0)).toHaveText("Unban");
  await expect(second.nth(1)).toHaveText(OPERATOR_NAME);
  await expect(second.nth(3)).toHaveText(UNBAN_REASON);
  await expect(second.nth(4)).toHaveText("No expiry");
  await fullPageScreenshot(page, "test-results/1940-history-desktop-en.png");
});

/** Ban 历史区块里的行（#2820 起详情页上还有 Reliability 明细表，不能数全页 tbody tr）。 */
function banHistoryRows(page: Page) {
  return page
    .locator("div")
    .filter({ has: page.getByRole("heading", { name: "Ban history", level: 2 }) })
    .filter({ has: page.getByRole("table") })
    .last()
    .locator("tbody tr");
}
