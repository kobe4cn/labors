// 运营 Workers 列表的搜索走通（#3806，#3736 拆 3/3 / WRK-036 的场景）：
// 专用 general Operator 登录后从侧栏「Workers」进入 /operator/workers →
// 页顶搜索框输入显示名片段提交 → URL 带 ?q=、表格只剩匹配的那一行、
// 输入框回显搜索词 → 新开 page（同一 context，同一份登录态）直接打开
// 这个 URL，行数与行名相同（分享链接可复现）→ 换手机号后缀再搜，还是
// 只有这一行、行里不出现手机号，输入时多带的空白不回显 → 不存在的词
// 显示空态 → 清空后提交恢复全部 → 再按显示名搜回那一行，点名字进详情：
// Ban 历史的 Unban 行到期列是「—」，Reliability 扣分记录里已撤销的
// No-show 行带「Overturned」徽章并弱化。截图按 1440×900 桌面视口写进
// test output（testInfo.outputPath + 附件），中英文各一套：带搜索词的
// 列表一张（takeShot 整页，这页正好一屏）；详情页比一屏高，Ban 历史、
// 扣分记录两个区块各一张 1440×900 的视口图（takeSectionShot）。
//
// 种子里没有带显示名的 Worker、没有已撤销扣分，本 spec 自己造：Worker
//（下 Ban 再解除，仓库层写法同 main-flow 的 Ban 夹具）、一条已撤销的
// No-show（grab 后把 Assignment 设成 withdrawn + noShowAt，再走申诉裁决
// noShowOverturned，同 main-flow 的 #3804 用例）。账号用专用号段
// …3860–3862（发码 60 秒限频按号码算，别和别的文件撞号）；发单用本文件
// 专用的 Requester（e2e 约定：不占共享种子 Requester）。走通约束：登录后
// 不许直接输网址，只走导航和页面点击；「直接打开分享链接」「中文截图」
// 另开 page（新 page 不带这条约束）。
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import { formatDayKey, localDayKey } from "../app/i18n/datetime";
import { preconditionOf } from "../app/core/marketplace/shared";
import { parseExpiryDate } from "../app/operator/credential-review-form";
import { PostgresDisputeStore } from "../app/db/postgres-dispute-store";

import { disputes, pool, repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { DESKTOP, takeShot } from "./support/wide-table";

/** 本文件专用账号（新号段，避开既有场景的号段）。 */
const WORKER_ID = "worker-3806";
const WORKER_PHONE = "+64210003860";
const WORKER_NAME = "Search Target 3806";
const OPERATOR_ID = "operator-3806";
const OPERATOR_PHONE = "+64210003861";
const OPERATOR_NAME = "Search Operator 3806";
const REQUESTER_ID = "requester-3806";
const REQUESTER_PHONE = "+64210003862";

/** 显示名片段：大小写与显示名不同、带空格（URL 里编码成 +）。 */
const NAME_TERM = "target 3806";
/** Worker 手机号的后 6 位（≥ 3 位才算手机号后缀）。 */
const PHONE_SUFFIX = "003860";
/** 输入时首尾多带空格：URL 照原样带出去，输入框只回显规范化后的值。 */
const PHONE_SUFFIX_PADDED = `  ${PHONE_SUFFIX}  `;
/** 库里没有的词：有搜索词而没有匹配行。 */
const NO_MATCH_TERM = "nobody-3806";

const BAN_REASON = "Ban scenario #3806";
const UNBAN_REASON = "Unban scenario #3806";

function listTable(page: Page) {
  return page.getByRole("main").getByRole("table");
}

/** 列表的数据行（空态时 DataTable 渲染一格文案，不算数据行）。 */
function listRows(page: Page) {
  return listTable(page).locator("tbody tr");
}

function searchBox(page: Page, label = "Search workers") {
  return page.getByRole("searchbox", { name: label, exact: true });
}

/** 各数据行的行名（行里唯一的链接就是姓名链到详情）。 */
async function rowNames(page: Page): Promise<string[]> {
  return listRows(page).getByRole("link").allTextContents();
}

/** 在搜索框输入 term 并提交，等整页跳转完成后断言 URL 的 q 就是它。 */
async function search(page: Page, term: string): Promise<void> {
  await searchBox(page).fill(term);
  // 搜索是原生 GET 表单（不是 React Router 的 <Form>），提交是整页跳转：
  // 等 load 再断言，不靠 URL 先变。
  await Promise.all([
    page.waitForEvent("load"),
    page.getByRole("button", { name: "Search", exact: true }).click(),
  ]);
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/operator/workers" && url.searchParams.get("q") === term,
  );
}

/**
 * 造本 spec 要的数据，返回 Ban 的到期日（详情 Ban 历史第一行的到期列）。
 * 写库的几步都断言真的写进去了：Ban 撞状态返回 false，会静默测成没有。
 */
async function seedScenario(): Promise<string> {
  await repo.createUser({
    id: WORKER_ID,
    phone: WORKER_PHONE,
    role: "worker",
    displayName: WORKER_NAME,
  });
  await repo.createUser({
    id: OPERATOR_ID,
    phone: OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "general",
    displayName: OPERATOR_NAME,
  });
  await repo.createUser({
    id: REQUESTER_ID,
    phone: REQUESTER_PHONE,
    role: "requester",
  });

  // 下 Ban（NZ 七天后到期，与列表页同一套「表单日 → 到期时刻」换算）再
  // 解除：Ban 历史两条，第二条是 Unban。
  const [y, m, d] = localDayKey(new Date()).split("-").map(Number);
  const banDay = new Date(Date.UTC(y!, m! - 1, d! + 7))
    .toISOString()
    .slice(0, 10);
  const expiresAt = parseExpiryDate(banDay, new Date());
  if (expiresAt === null) {
    throw new Error(`造数用的 Ban 到期日不合法：${banDay}`);
  }
  expect(
    await repo.banWorker({
      workerId: WORKER_ID,
      operatorId: OPERATOR_ID,
      reason: BAN_REASON,
      expiresAt,
      at: new Date(),
    }),
  ).toBe(true);
  expect(
    await repo.unbanWorker({
      workerId: WORKER_ID,
      operatorId: OPERATOR_ID,
      reason: UNBAN_REASON,
      at: new Date(),
    }),
  ).toBe(true);

  // 一条已撤销的 No-show 扣分：抢单后直接把 Assignment 判成 No-show，由
  // Worker 申诉、裁定误判成立（命令层造数，不发通知，本 spec 不断言通知）。
  const job = await publishE2eJob(
    REQUESTER_ID,
    "E2E workers search overturned no-show job",
  );
  const assignment = await grab(WORKER_ID, job.id);
  await repo.transitionAssignment(
    { ...assignment, status: "withdrawn", noShowAt: new Date() },
    preconditionOf("grabbed", assignment),
  );
  await disputes().openNoShowAppeal(WORKER_ID, assignment.id, {
    text: "I was there on time.",
    lang: "en",
  });
  const resolved = await new PostgresDisputeStore(pool).resolveNoShowAppeal(
    assignment.id,
    { verdict: "noShowOverturned", operatorId: OPERATOR_ID, at: new Date() },
  );
  expect(resolved?.noShowVerdict).toBe("noShowOverturned");

  return banDay;
}

test("Operator 从导航进 Workers：搜索显示名只剩匹配行、URL 带 ?q= → 直接打开同一 URL 结果相同 → 详情 Unban 行到期列「—」、已撤销扣分行带「Overturned」徽章（#3806）", async ({
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  const banDay = await seedScenario();

  // 桌面视口 1440×900（票面截图尺寸）；登录落到 Operator 首页，再从
  // 导航「Workers」进列表。登录后装走通约束：不许直接输网址。
  const context = await browser.newContext({ viewport: DESKTOP });
  try {
    const page = await context.newPage();
    await login(page, OPERATOR_PHONE, "/operator/jobs");
    forbidDirectNavigation(page);

    // 1. 入口：搜索框可见、回显为空，列表列出全部 Worker（专用 Worker 一行）。
    await clickNav(page, /^Operator main navigation$/, /^Workers$/);
    await expect(page).toHaveURL(/\/operator\/workers$/);
    await expect(searchBox(page)).toBeVisible();
    await expect(searchBox(page)).toHaveValue("");
    await expect
      .poll(() => listRows(page).count(), { message: "未搜索时列出全部 Worker" })
      .toBeGreaterThan(1);
    const allRowCount = await listRows(page).count();
    await expect(
      page.getByRole("row", { name: /^Search Target 3806\b/ }),
    ).toHaveCount(1);

    // 2. 输入显示名片段提交：URL 带 ?q=，表格只剩匹配的这一行，行里
    //    没有手机号，搜索框回显搜索词。
    await search(page, NAME_TERM);
    await expect(listRows(page)).toHaveCount(1);
    await expect(
      listRows(page).getByRole("link", { name: WORKER_NAME }),
    ).toHaveCount(1);
    await expect(listRows(page)).not.toContainText(WORKER_PHONE);
    await expect(listRows(page)).not.toContainText(PHONE_SUFFIX);
    await expect(searchBox(page)).toHaveValue(NAME_TERM);
    await expect(
      listRows(page).getByRole("cell").nth(1),
    ).toHaveText("Not banned");
    await takeShot(testInfo, "3806-workers-search-desktop-en.png", page);

    // 3. 分享链接可复现：新开 page（同一 context，带同一份登录态）直接
    //    打开这个 URL，行数与行名相同，搜索框照常回显。
    const shareUrl = page.url();
    const sharePath = `${new URL(shareUrl).pathname}${new URL(shareUrl).search}`;
    const sharedPage = await context.newPage();
    try {
      await sharedPage.goto(shareUrl);
      await expect(sharedPage).toHaveURL(shareUrl);
      await expect(listRows(sharedPage)).toHaveCount(
        await listRows(page).count(),
      );
      await expect(searchBox(sharedPage)).toHaveValue(NAME_TERM);
      const sharedNames = await rowNames(sharedPage);
      expect(sharedNames).toEqual([WORKER_NAME]);
      expect(sharedNames).toEqual(await rowNames(page));
    } finally {
      await sharedPage.close();
    }

    // 4. 换手机号后缀搜（首尾多带空格）：还是只有这一行，行里不出现
    //    手机号；URL 带的是输入的原样，输入框只回显规范化后的值。
    await search(page, PHONE_SUFFIX_PADDED);
    await expect(listRows(page)).toHaveCount(1);
    await expect(
      listRows(page).getByRole("link", { name: WORKER_NAME }),
    ).toHaveCount(1);
    await expect(listRows(page)).not.toContainText(WORKER_PHONE);
    await expect(listRows(page)).not.toContainText(PHONE_SUFFIX);
    await expect(searchBox(page)).toHaveValue(PHONE_SUFFIX);

    // 5. 不存在的词：没有数据行，显示空态文案。
    await search(page, NO_MATCH_TERM);
    await expect(listTable(page)).toHaveCount(1);
    await expect(listTable(page)).toContainText("No matching workers");
    await expect(listTable(page).getByRole("link")).toHaveCount(0);
    await expect(
      listTable(page).locator("tbody tr").getByRole("cell"),
    ).toHaveCount(1);

    // 6. 清空搜索框提交（URL 是 ?q=）：列表恢复全部。
    await search(page, "");
    await expect(searchBox(page)).toHaveValue("");
    await expect
      .poll(() => listRows(page).count(), { message: "清空搜索词后恢复全部" })
      .toBe(allRowCount);

    // 7. 再按显示名搜回这一行，点名字进详情。
    await search(page, NAME_TERM);
    await expect(listRows(page)).toHaveCount(1);
    await listRows(page).getByRole("link", { name: WORKER_NAME }).click();
    await expect(page).toHaveURL(new RegExp(`/operator/workers/${WORKER_ID}$`));
    await expect(
      page.getByRole("heading", { name: WORKER_NAME, level: 1 }),
    ).toBeVisible();

    // 8. Ban 历史：Ban（所填到期日）→ Unban，Unban 行不设到期，到期列是「—」。
    const history = banHistoryRows(page, "Ban history");
    await expect(history).toHaveCount(2);
    const banCells = history.nth(0).getByRole("cell");
    await expect(banCells.nth(0)).toHaveText("Ban");
    await expect(banCells.nth(1)).toHaveText(OPERATOR_NAME);
    await expect(banCells.nth(3)).toHaveText(BAN_REASON);
    await expect(banCells.nth(4)).toHaveText(banDay);
    const unbanCells = history.nth(1).getByRole("cell");
    await expect(unbanCells.nth(0)).toHaveText("Unban");
    await expect(unbanCells.nth(1)).toHaveText(OPERATOR_NAME);
    await expect(unbanCells.nth(3)).toHaveText(UNBAN_REASON);
    await expect(unbanCells.nth(4)).toHaveText("—");

    // 9. 扣分记录：恰好一行已撤销的 No-show，种类格带「Overturned」徽章，
    //    整行弱化，分值处是已还分而不是 −40。
    const reliabilityRows = sectionOf(page, "Reliability")
      .getByRole("table")
      .locator("tbody tr");
    await expect(reliabilityRows).toHaveCount(1);
    const overturnedCells = reliabilityRows.nth(0).getByRole("cell");
    await expect(overturnedCells.nth(0)).toContainText("No-show");
    await expect(
      overturnedCells.nth(0).getByText("Overturned", { exact: true }),
    ).toHaveCount(1);
    for (const index of [0, 1, 2]) {
      await expect(
        overturnedCells.nth(index).locator(":scope > .text-muted-foreground"),
      ).toHaveCount(1);
    }
    await expect(overturnedCells.nth(1)).toHaveText(
      formatDayKey(localDayKey(new Date()), "en"),
    );
    await expect(overturnedCells.nth(2)).toHaveText(
      "Overturned, 40 points refunded",
    );
    // 详情页比一屏高：takeShot 的整页图是 1440×1495，不是票面的 1440×900。
    // Ban 历史、扣分记录两个区块各对准截一张 1440×900 的视口图。
    await takeSectionShot(
      testInfo,
      "3806-worker-detail-ban-history-desktop-en.png",
      page,
      sectionOf(page, "Ban history"),
    );
    await takeSectionShot(
      testInfo,
      "3806-worker-detail-reliability-desktop-en.png",
      page,
      sectionOf(page, "Reliability"),
    );

    // 10. 中文各截一张（MASTER.md 第 10 节：改页面的票中英文各一张）：
    //     另开 page 切到 zh-CN 后打开同一个分享链接，再点进详情。
    const zhPage = await context.newPage();
    try {
      // switchLang 先等当前文档水合完才提交，新 page 是 about:blank、
      // 永远等不到：先让它打开一个文档（这个 page 没装禁止直接输网址）。
      await zhPage.goto(shareUrl);
      await switchLang(zhPage, "zh-CN", sharePath);
      await expect(zhPage).toHaveURL(shareUrl);
      await expect(listRows(zhPage)).toHaveCount(1);
      await expect(searchBox(zhPage, "搜索工人")).toHaveValue(NAME_TERM);
      await takeShot(testInfo, "3806-workers-search-desktop-zh-CN.png", zhPage);

      await listRows(zhPage).getByRole("link", { name: WORKER_NAME }).click();
      await expect(zhPage).toHaveURL(new RegExp(`/operator/workers/${WORKER_ID}$`));
      const zhHistory = banHistoryRows(zhPage, "Ban 历史");
      await expect(zhHistory).toHaveCount(2);
      await expect(
        zhHistory.nth(1).getByRole("cell").nth(4),
      ).toHaveText("—");
      await expect(zhPage.getByText("已撤销", { exact: true })).toHaveCount(1);
      await expect(
        zhPage.getByText("已撤销，已还 40 分", { exact: true }),
      ).toHaveCount(1);
      await takeSectionShot(
        testInfo,
        "3806-worker-detail-ban-history-desktop-zh-CN.png",
        zhPage,
        sectionOf(zhPage, "Ban 历史"),
      );
      await takeSectionShot(
        testInfo,
        "3806-worker-detail-reliability-desktop-zh-CN.png",
        zhPage,
        sectionOf(zhPage, "Reliability"),
      );
    } finally {
      await zhPage.close();
    }
  } finally {
    await context.close();
  }
});

/**
 * 详情页上「二级标题 + 它下面那张表」的区块容器（#2820 起详情页上还有
 * Reliability 明细表，行要按区块数，不能数全页 tbody tr）。
 */
function sectionOf(page: Page, title: string) {
  return page
    .locator("div")
    .filter({ has: page.getByRole("heading", { name: title, level: 2 }) })
    .filter({ has: page.getByRole("table") })
    .last();
}

/** Ban 历史区块里的行。 */
function banHistoryRows(page: Page, title: string) {
  return sectionOf(page, title).locator("tbody tr");
}

/**
 * 区块视口截图：票面的 1440×900 指视口尺寸。takeShot 会把视口拉高截
 * 整页（详情页 1440×1495），这里不拉高——先把区块滚进视口，截当前视口，
 * 断言区块整个落在视口里、图片正好 1440×900（截成整页、或区块还在视口外
 * 都会红），再挂成附件。
 */
async function takeSectionShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  section: Locator,
): Promise<void> {
  await section.scrollIntoViewIfNeeded();
  const box = await section.boundingBox();
  expect(box, `${name}：区块量不到`).not.toBeNull();
  expect(box!.y, `${name}：区块顶 ${box!.y} 应在视口内`).toBeGreaterThanOrEqual(
    0,
  );
  expect(
    box!.y + box!.height,
    `${name}：区块底 ${box!.y + box!.height} 应 ≤ 视口高 ${DESKTOP.height}`,
  ).toBeLessThanOrEqual(DESKTOP.height);
  const file = testInfo.outputPath(name);
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  expect(size, name).toEqual(DESKTOP);
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}
