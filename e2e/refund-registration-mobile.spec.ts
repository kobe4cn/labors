// 退款登记页手机窄屏 e2e：#2992 审核发现登记页在手机窄屏下金额列被截断，
// 当时的修法是金额不折行、溢出交给 DataTable 自己的 overflow-auto 容器横滚。
// #3305 起手机改用卡片布局（md:hidden 的 <ul>，每条分录一张卡，金额与
// 「登记退款」按钮直接可见，不再横滚表格），桌面保留同一张 DataTable，
// #2992 的断言只留在桌面基线（1280×800）：表格容器不横滚、金额直接可见。
// 手机断言两台验收机型（393×852 DPR 3、412×915 DPR 2.625，机型表与截图
// 写法同 refund-notification 的 DEVICES + takeShot）：每条分录的卡片里金额
// 与「登记退款」按钮完整可见（toBeInViewport ratio 1），页面本身（main 与
// 外壳层）不横向滚动。表格断言不能拿到手机上跑：hidden md:block 后表格
// display:none，getByRole 匹配不到。
//
// 造数据与登录照 refund-registration-scenario 的 #2197 用例：
// publishE2eJob + cancelE2eJob（Grab 前取消）得到工单价格、平台服务费、
// 支付手续费三条待登记分录；登记页 loader/action 都是
// requireOperator(request, "finance")，普通运营 403，账号必须 finance，
// 直开登记页 URL。整场 e2e 共用一个库：operator 的 id 与手机号、Job
// 标题都用本场独有的值。
import { randomUUID } from "node:crypto";

import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

import { assertCents } from "../app/core/money";

import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { loginSoon } from "./support/login";

// 发码 60 秒限频：本账号整场只登录一次，桌面与两台手机复用 storageState。
// 号段 +64210000243 起，不与别的 spec 共用；#3340 的失败退款用例、#3345
// 的线下转账用例与 #3451 的空态用例各用一个号（下一场还各自 storageState，
// 避免同一账号并发登录会话互踢）。
const FINANCE_OPERATOR_PHONE = "+64210000243";
const REFUND_FAILED_OPERATOR_PHONE = "+64210000244";
const OFFLINE_TRANSFER_OPERATOR_PHONE = "+64210000246";
const EMPTY_FAILED_REFUNDS_OPERATOR_PHONE = "+64210000247";

// 标题整套 e2e 唯一。
const JOB_TITLE = "E2E refund registration mobile layout job";

/** #2992 验收的两台手机（写法同 refund-notification）。 */
type Viewport = { width: number; height: number };
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

/** 待登记的三条分录（来源标签，en 界面）。 */
const ENTRY_LABELS = ["Job price", "Service Fee", "Payment Fee"];

/** 元素的横向溢出量（scrollWidth − clientWidth，溢出为正）。 */
const overflowOf = (locator: Locator) =>
  locator.evaluate((el) => el.scrollWidth - el.clientWidth);

/** 手机视口截图（写法同 refund-notification 的 takeShot）：按机型命名存进
 * test-results 并挂成附件，断言尺寸是机型视口对应的物理像素。focus 是
 * 最后一张卡片的「登记退款」按钮——页面滚动发生在 main 里
 * （window.scrollY 恒为 0），先 scrollIntoViewIfNeeded 让按钮进视口再截。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  dpr: number,
  focus: Locator,
): Promise<void> {
  const file = testInfo.outputPath(name);
  await focus.scrollIntoViewIfNeeded();
  await expect(focus).toBeInViewport();
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  // 物理像素 = 视口 × DPR（同 refund-notification）。
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBe(Math.round(viewport.height * dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/** 桌面基线（#2992）：断言登记表金额不截断。每条待登记分录的金额格存在
 * 且唯一、未被裁切（scrollWidth ≤ clientWidth）、直接在视口里；桌面表格
 * 容器无横向溢出（≤ 0）。返回登记表容器。 */
async function assertAmountsVisible(page: Page): Promise<Locator> {
  await expect(
    page.getByRole("heading", {
      name: "External refund registration",
      exact: true,
    }),
  ).toBeVisible();

  // 登记表容器（页面上还有失败退款表，按内容挑出待登记这张）。
  const tableWrap = page
    .locator("div.overflow-auto.rounded-control.border.border-border")
    .filter({ hasText: "Job price" });
  await expect(tableWrap).toHaveCount(1);

  for (const label of ENTRY_LABELS) {
    const row = page.getByRole("row").filter({ hasText: label });
    await expect(row).toHaveCount(1);
    // 金额格：行内恰好一个含 NZ$ 的 td。
    const amountCell = row.locator("td").filter({ hasText: "NZ$" });
    await expect(amountCell).toHaveCount(1);
    // 金额内容未被裁切：nowrap 后单元格不小于内容（scrollWidth ≤ clientWidth）。
    expect(await overflowOf(amountCell)).toBeLessThanOrEqual(0);
    // 金额直接在视口内（桌面无需滚动表格）。
    await expect(amountCell).toBeInViewport();
  }

  // 表格容器自身也不横滚。
  expect(await overflowOf(tableWrap)).toBeLessThanOrEqual(0);

  return tableWrap;
}

/** 手机卡片布局（#3305）：断言每条分录的卡片里金额与「登记退款」按钮
 * 完整可见（ratio 1），页面本身（main 与外壳层）不横滚。返回卡片列表。 */
async function assertCardsVisible(page: Page): Promise<Locator> {
  // 标题断言限定在 main（外壳顶栏另有同名 h1 的页面要防 strict mode 撞两）。
  await expect(
    page.locator("main").getByRole("heading", {
      name: "External refund registration",
      exact: true,
    }),
  ).toBeVisible();

  // 卡片列表：md:hidden 的 <ul>（class 里的冒号不能直接进 CSS 选择器，
  // 用 [class~=…] 按 token 匹配），每条待登记分录一张卡。
  const cards = page.locator('ul[class~="md:hidden"] > li');
  await expect(cards).toHaveCount(3);

  for (const label of ENTRY_LABELS) {
    const card = cards.filter({ hasText: label });
    await expect(card).toHaveCount(1);
    // 金额：卡片里含 NZ$ 的加粗串（来源标签也是 font-semibold，按 NZ$
    // 再筛一次才唯一），整串都在视口内（不被裁切）。
    const amount = card.locator("span.font-semibold").filter({ hasText: "NZ$" });
    await expect(amount).toHaveCount(1);
    await amount.scrollIntoViewIfNeeded();
    await expect(amount).toBeInViewport({ ratio: 1 });
    // 「登记退款」按钮完整可见（ratio 1，#3305 验收口径）；按钮在金额
    // 下方，卡片长出视口时先滚进来再断言。
    const button = card.getByRole("button", { name: "Register refund" });
    await expect(button).toHaveCount(1);
    await button.scrollIntoViewIfNeeded();
    await expect(button).toBeInViewport({ ratio: 1 });
  }

  // 页面不横滚按 main-flow #814 的分层断言：main 与 root.tsx 的外包层都
  // 是 overflow-y-auto，x 方向也被算成 auto，溢出只在这两层内部滚，
  // document.scrollingElement 查不出来，所以两层分别断言。
  await expect
    .poll(() => overflowOf(page.locator("main")))
    .toBeLessThanOrEqual(0);
  const rootWrap = page.locator("body > div.flex.min-h-0");
  await expect.poll(() => overflowOf(rootWrap)).toBeLessThanOrEqual(0);

  return cards;
}

test("退款登记页：手机卡片金额与按钮完整可见、页面不横滚；桌面表格不横滚（#2992、#3305）", async ({
  page,
  browser,
}, testInfo) => {
  // 付款后、Grab 前取消：三条退款分录停在待登记列表。
  const job = await publishE2eJob("requester-1", JOB_TITLE);
  await cancelE2eJob("requester-1", job.id);
  await repo.createUser({
    id: "operator-2992-finance",
    phone: FINANCE_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });
  const refundsUrl = `/operator/jobs/${job.id}/refunds`;
  await loginSoon(page, FINANCE_OPERATOR_PHONE, refundsUrl);
  const storageState = await page.context().storageState();

  // 桌面基线（1280×800）在前，两台验收机型在后，共用同一登录态。
  for (const device of [
    { key: "desktop", viewport: { width: 1280, height: 800 }, dpr: 1 },
    ...DEVICES,
  ]) {
    const context = await browser.newContext({
      viewport: device.viewport,
      deviceScaleFactor: device.dpr,
      storageState,
    });
    try {
      const page = await context.newPage();
      await page.goto(refundsUrl);

      if (device.key === "desktop") {
        // 桌面：表格布局（#2992 基线），金额直接可见、容器不横滚。
        await assertAmountsVisible(page);
      } else {
        // 手机：卡片布局（#3305），金额与按钮完整可见，两台机型各截
        // 一张（附图）。focus 用最后一张卡片的按钮。
        const cards = await assertCardsVisible(page);
        const focus = cards
          .last()
          .getByRole("button", { name: "Register refund" });
        await takeShot(
          testInfo,
          `refund-registration-3305-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          focus,
        );
      }
    } finally {
      await context.close();
    }
  }
});

// #3340：失败退款区块的手机卡片。给 Job price 分录（SECURED 出账）造一条
// 25 小时前的 failed 网关退款（写法同 guarantee-offline-transfer-notification
// 的 recordGatewayRefund + recordGatewayRefundEvent，createdAt/at 倒回 25
// 小时）：该分录已有未作废网关退款 → 离开待登记列表（登记卡片 3→2）；退款
// 进失败退款列表且满 24 小时 → 卡片里的「作废并重新派发」按钮可直接点到
// （验收标准 2 的 e2e 断言）。
test("退款登记页：失败退款的手机卡片金额与作废按钮完整可见、满 24 小时可直接点（#3340）", async ({
  page,
  browser,
}, testInfo) => {
  // 标题整套 e2e 唯一（与上面的 #3305 用例分开，失败退款挂在自己的 Job 上）。
  const job = await publishE2eJob(
    "requester-1",
    "E2E refund registration mobile failed refund job",
  );
  await cancelE2eJob("requester-1", job.id);
  await repo.createUser({
    id: "operator-3340-refund-finance",
    phone: REFUND_FAILED_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });

  // Job price 分录：取消流的退款分录里 SECURED 出账那条（工单价格）。
  const entry = (await repo.listLedgerEntries()).find(
    (candidate) =>
      candidate.jobId === job.id && candidate.from.startsWith("SECURED:"),
  );
  expect(entry, "取消流产生了 Job price 分录").toBeDefined();

  // 25 小时前的 failed 网关退款：满 24 小时可作废（服务端按 createdAt 算
  // voidable 下发，页面只管渲染）。
  const createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000);
  const reference = `re_e2e_3340_${randomUUID()}`;
  const paymentIntentId =
    (await repo.getJobPayment(job.id))?.paymentIntentId ??
    `pi_e2e_3340_${job.id}`;
  await repo.recordGatewayRefund({
    ledgerEntryId: entry!.id,
    jobId: job.id,
    paymentIntentId,
    amount: assertCents(entry!.amount),
    reference,
    createdAt,
  });
  await repo.recordGatewayRefundEvent({
    refundId: reference,
    paymentIntentId,
    amount: assertCents(entry!.amount),
    origin: "platform",
    status: "failed",
    at: createdAt,
  });

  const refundsUrl = `/operator/jobs/${job.id}/refunds`;
  await loginSoon(page, REFUND_FAILED_OPERATOR_PHONE, refundsUrl);
  const storageState = await page.context().storageState();

  for (const device of [
    { key: "desktop", viewport: { width: 1280, height: 800 }, dpr: 1 },
    ...DEVICES,
  ]) {
    const context = await browser.newContext({
      viewport: device.viewport,
      deviceScaleFactor: device.dpr,
      storageState,
    });
    try {
      const page = await context.newPage();
      await page.goto(refundsUrl);

      if (device.key === "desktop") {
        // 桌面：失败退款表的那一行在、按钮可用（双布局的桌面基线）。
        const failedRow = page
          .getByRole("row")
          .filter({ hasText: reference });
        await expect(failedRow).toHaveCount(1);
        await expect(
          failedRow.getByRole("button", { name: "Void and re-dispatch" }),
        ).toBeEnabled();
      } else {
        // 待登记卡片 3→2：Job price 分录已有网关退款，离开待登记列表。
        const registrationCards = page
          .locator('ul[class~="md:hidden"] > li')
          .filter({ hasText: "Register refund" });
        await expect(registrationCards).toHaveCount(2);

        // 失败退款卡片：按退款号定位，恰好一张；金额 dd 与作废按钮整串
        // 可见（ratio 1），满 24 小时按钮可直接点（enabled、无时刻提示）。
        const failedCard = page
          .locator('ul[class~="md:hidden"] > li')
          .filter({ hasText: reference });
        await expect(failedCard).toHaveCount(1);
        const amount = failedCard.locator("dd").filter({ hasText: "NZ$" });
        await expect(amount).toHaveCount(1);
        await amount.scrollIntoViewIfNeeded();
        await expect(amount).toBeInViewport({ ratio: 1 });
        const voidButton = failedCard.getByRole("button", {
          name: "Void and re-dispatch",
        });
        await expect(voidButton).toHaveCount(1);
        await expect(voidButton).toBeEnabled();
        await voidButton.scrollIntoViewIfNeeded();
        await expect(voidButton).toBeInViewport({ ratio: 1 });
        await expect(failedCard).not.toContainText("less than 24 hours ago");

        // 页面本身不横滚（main 与外壳层两层，同 #3305 的分层断言）。
        await expect
          .poll(() => overflowOf(page.locator("main")))
          .toBeLessThanOrEqual(0);
        await expect
          .poll(() => overflowOf(page.locator("body > div.flex.min-h-0")))
          .toBeLessThanOrEqual(0);

        // 两台机型各截一张（附图），focus 用作废按钮。
        await takeShot(
          testInfo,
          `refund-registration-3340-failed-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          voidButton,
        );
      }
    } finally {
      await context.close();
    }
  }
});

test("退款登记页：线下转账登记的手机卡片金额完整可见、页面不横滚（#3345）", async ({
  page,
  browser,
}, testInfo) => {
  // 标题整套 e2e 唯一（与上面两个用例分开，线下转账登记挂在自己的 Job 上）。
  const job = await publishE2eJob(
    "requester-1",
    "E2E refund registration mobile offline transfer job",
  );
  await cancelE2eJob("requester-1", job.id);
  await repo.createUser({
    id: "operator-3345-offline-finance",
    phone: OFFLINE_TRANSFER_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });

  // 线下转账登记记录（#3055）：仓库层不校验分录形状（校验在命令层），
  // 直接挂到本 Job 的一条分录上，区块按 jobId 查出展示；不用挂了失败
  // 退款的那条分录——登记会让失败退款不再可作废，与上面的用例互不影响。
  const entry = (await repo.listLedgerEntries()).find(
    (candidate) => candidate.jobId === job.id,
  );
  expect(entry, "取消流产生了分录").toBeDefined();
  const bankReference = `GT-E2E-3345-${randomUUID()}`;
  await repo.recordGuaranteeOfflineTransfer({
    ledgerEntryId: entry!.id,
    jobId: job.id,
    amount: assertCents(entry!.amount),
    // 转账日期取一个与登记时间（当天）不相同的值：卡片断言按它定位，
    // 不会撞上登记时间串。
    transferDate: "2026-11-08",
    bankReference,
    note: "Paid via bank branch (e2e)",
    operatorId: "operator-3345-offline-finance",
    at: new Date(),
  });

  const refundsUrl = `/operator/jobs/${job.id}/refunds`;
  await loginSoon(page, OFFLINE_TRANSFER_OPERATOR_PHONE, refundsUrl);
  const storageState = await page.context().storageState();

  for (const device of [
    { key: "desktop", viewport: { width: 1280, height: 800 }, dpr: 1 },
    ...DEVICES,
  ]) {
    const context = await browser.newContext({
      viewport: device.viewport,
      deviceScaleFactor: device.dpr,
      storageState,
    });
    try {
      const page = await context.newPage();
      await page.goto(refundsUrl);

      if (device.key === "desktop") {
        // 桌面：登记记录还是表格，那一行在（双布局的桌面基线）。
        const row = page.getByRole("row").filter({ hasText: bankReference });
        await expect(row).toHaveCount(1);
        await expect(row).toContainText("NZ$");
      } else {
        // 手机：线下转账登记卡片按流水号定位，恰好一张；金额 dd 与转账
        // 日期整串可见（ratio 1），不再随表头横滚被裁。
        const card = page
          .locator('ul[class~="md:hidden"] > li')
          .filter({ hasText: bankReference });
        await expect(card).toHaveCount(1);
        const amount = card.locator("dd").filter({ hasText: "NZ$" });
        await expect(amount).toHaveCount(1);
        await amount.scrollIntoViewIfNeeded();
        await expect(amount).toBeInViewport({ ratio: 1 });
        const transferDate = card
          .locator("span")
          .filter({ hasText: "2026-11-08" });
        await expect(transferDate).toHaveCount(1);
        await expect(transferDate).toBeInViewport({ ratio: 1 });

        // 页面本身不横滚（main 与外壳层两层，同 #3305 的分层断言）。
        await expect
          .poll(() => overflowOf(page.locator("main")))
          .toBeLessThanOrEqual(0);
        await expect
          .poll(() => overflowOf(page.locator("body > div.flex.min-h-0")))
          .toBeLessThanOrEqual(0);

        // 两台机型各截一张（附图），focus 用金额 dd。
        await takeShot(
          testInfo,
          `refund-registration-3345-offline-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          amount,
        );
      }
    } finally {
      await context.close();
    }
  }
});

// #3451：没有失败退款时手机上不再渲染空表格。改前空态放进 DataTable 的
// colSpan 单元格，393 / 412 宽下仍是一张空表：Status 表头被裁、Actions 要
// 横滑才能看到、空态图标也不居中；改后空表直接显示 EmptyState（写法同
// OfflineTransfersSection 的 #3340）。能变红的断言是「区块内 table 数量为
// 0」——改前 main 不横滚的断言就能过（横滚发生在 DataTable 自己的
// overflow-auto 容器里）。
test("退款登记页：没有失败退款时手机上不渲染空表格、空态居中、页面不横滚（#3451）", async ({
  page,
  browser,
}, testInfo) => {
  // 标题整套 e2e 唯一（与上面三个用例分开）。种子里没有网关退款：
  // publishE2eJob + cancelE2eJob 后失败退款区块为空（分录停在待登记列表）。
  const job = await publishE2eJob(
    "requester-1",
    "E2E refund registration mobile empty failed refunds job",
  );
  await cancelE2eJob("requester-1", job.id);
  await repo.createUser({
    id: "operator-3451-empty-finance",
    phone: EMPTY_FAILED_REFUNDS_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });

  const refundsUrl = `/operator/jobs/${job.id}/refunds`;
  await loginSoon(page, EMPTY_FAILED_REFUNDS_OPERATOR_PHONE, refundsUrl);
  const storageState = await page.context().storageState();

  /** 一个手机视口下的空态断言：无表格、空态可见且水平居中、页面不横滚。 */
  const assertEmptyState = async (
    page: Page,
    texts: { heading: string; empty: string },
  ) => {
    // 否定断言前先按元素确认区块标题唯一（#1101：定位不到时否定断言空过）。
    const failedHeading = page
      .locator("main")
      .getByRole("heading", { level: 2, name: texts.heading });
    await expect(failedHeading).toHaveCount(1);
    const failedSection = failedHeading.locator("..");
    // 改前空态是 tbody 的一行、整张空表照渲染，这条能变红。
    await expect(failedSection.locator("table")).toHaveCount(0);
    const empty = failedSection.getByText(texts.empty, { exact: true });
    await expect(empty).toHaveCount(1);
    await empty.scrollIntoViewIfNeeded();
    await expect(empty).toBeVisible();

    // 空态图标与标题的水平中心和区块卡片中心相差 ≤ 2px（Card 对称内边距）。
    const cardBox = await failedSection.boundingBox();
    expect(cardBox, "区块卡片有 boundingBox").not.toBeNull();
    const cardCenter = cardBox!.x + cardBox!.width / 2;
    const iconBox = await failedSection.locator("svg").boundingBox();
    expect(iconBox, "空态图标有 boundingBox").not.toBeNull();
    expect(
      Math.abs(iconBox!.x + iconBox!.width / 2 - cardCenter),
      "空态图标水平居中",
    ).toBeLessThanOrEqual(2);
    const titleBox = await empty.boundingBox();
    expect(titleBox, "空态标题有 boundingBox").not.toBeNull();
    expect(
      Math.abs(titleBox!.x + titleBox!.width / 2 - cardCenter),
      "空态标题水平居中",
    ).toBeLessThanOrEqual(2);

    // 页面不横滚（main 与外壳层两层，同 #3305 的分层断言）。
    await expect
      .poll(() => overflowOf(page.locator("main")))
      .toBeLessThanOrEqual(0);
    await expect
      .poll(() => overflowOf(page.locator("body > div.flex.min-h-0")))
      .toBeLessThanOrEqual(0);

    return empty;
  };

  // 393 / 412 两台验收机型共用同一登录态，先都按英文断言，iPhone 15 拍
  // en 截图。
  for (const device of DEVICES) {
    const context = await browser.newContext({
      viewport: device.viewport,
      deviceScaleFactor: device.dpr,
      storageState,
    });
    try {
      const page = await context.newPage();
      await page.goto(refundsUrl);
      const empty = await assertEmptyState(page, {
        heading: "Failed refunds",
        empty: "No failed refunds",
      });
      if (device.key === "iphone15") {
        await takeShot(
          testInfo,
          "refund-registration-3451-iphone-15-en.png",
          page,
          device.viewport,
          device.dpr,
          empty,
        );
      }
    } finally {
      await context.close();
    }
  }

  // switchLang 写库里的 users.lang，多机型共用账号：中文放最后拍，拍完
  // 切回英文。
  await switchLang(page, "zh-CN", refundsUrl);
  const zhContext = await browser.newContext({
    viewport: DEVICES[0].viewport,
    deviceScaleFactor: DEVICES[0].dpr,
    storageState,
  });
  try {
    const zhPage = await zhContext.newPage();
    await zhPage.goto(refundsUrl);
    const empty = await assertEmptyState(zhPage, {
      heading: "失败的退款",
      empty: "没有失败的退款",
    });
    await takeShot(
      testInfo,
      "refund-registration-3451-iphone-15-zh.png",
      zhPage,
      DEVICES[0].viewport,
      DEVICES[0].dpr,
      empty,
    );
  } finally {
    await zhContext.close();
  }
  await switchLang(page, "en", refundsUrl);
});
