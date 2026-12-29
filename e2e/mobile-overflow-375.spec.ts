// 375 宽手机视口的横向溢出验收（#3305）：四个在窄屏下被长内容撑破页面的
// 页面各断言一遍——document 宽度不超过视口（scrollWidth ≤ clientWidth），
// main 与 root 外包层也不横向溢出（#814 的分层断言：这两层是
// overflow-y-auto，x 方向也被算成 auto，内容超宽时在层内滚，document 查
// 不出来，所以三层分别断言）：
//
//   1. Worker Credential 页（CRED-029）：64 位无空格执照号在卡片内断行；
//   2. 企业成员页（LAY-011）：手机卡片列表里「Set limit」按钮完整可见
//      （toBeInViewport ratio 1）且可点，输 1234.56 提交后显示 NZ$1,234.56；
//   3. 退款登记页（REF-034）：每条分录卡片的金额与「登记退款」按钮完整
//      可见（ratio 1）；
//   4. 聊天页（EXE-017）：2000 字无空格消息在气泡内断行，气泡自身不横向
//      溢出（恰好等于 MAX_CHAT_BODY_LENGTH，超一个字会被 400 拒掉）。
//
// 账号都用本场专用号段（+6421000034x 起，整场 e2e 不与别的 spec 共用；
// 发码 60 秒限频，每个账号只登录一次，聊天复用 Worker 的 storageState）。
// 造数走真实仓库/夹具：Credential 用 submitE2eCredential、Organization 用
// createOrganizationWithAdmin + addOrganizationMember（admin 之外要有一个
// 普通成员，成员卡片才有 Set limit 表单）、退款分录用 publishE2eJob +
// cancelE2eJob（Grab 前取消得工单价格、平台服务费、支付手续费三条）、
// 聊天用 publishE2eJob + grab。
import { expect, test, type Locator, type Page } from "@playwright/test";

import { repo } from "./support/db";
import {
  cancelE2eJob,
  grab,
  publishE2eJob,
  submitE2eCredential,
} from "./support/flow";
import { loginSoon } from "./support/login";

const VIEWPORT = { width: 375, height: 812 };

// 专用号段（+6421000034x），整场 e2e 唯一。
const WORKER_PHONE = "+64210000341";
const ADMIN_PHONE = "+64210000342";
const MEMBER_PHONE = "+64210000343";
const OPERATOR_PHONE = "+64210000344";

// 64 位无空格执照号（CRED-029 的触发条件）；前缀本场唯一。
const LICENCE_64 = `E2E3305${"X".repeat(57)}`;

// 标题整套 e2e 唯一。
const REFUND_JOB_TITLE = "E2E 3305 mobile overflow refund job";
const CHAT_JOB_TITLE = "E2E 3305 mobile overflow chat job";
const ORG_NAME = "E2E 3305 mobile overflow org Ltd";

// 待登记的三条分录（来源标签，en 界面，同 refund-registration-mobile）。
const ENTRY_LABELS = ["Job price", "Service Fee", "Payment Fee"];

// 恰好等于 MAX_CHAT_BODY_LENGTH 的无空格消息（再长会被 validateChatBody
// 400 拒掉）。
const CHAT_MESSAGE = "X".repeat(2000);
const CHAT_MESSAGE_HEAD = CHAT_MESSAGE.slice(0, 40);

/** 元素的横向溢出量（scrollWidth − clientWidth，溢出为正）。 */
const overflowOf = (locator: Locator) =>
  locator.evaluate((el) => el.scrollWidth - el.clientWidth);

/** #3305 的验收口径：document 宽度不超过视口；再补滚动容器的分层断言
 * （内容超宽时在层内滚，document 查不出来）。三个外壳的内容区都带
 * data-scroll-reset（worker 外壳是 div、requester / operator 是 main），
 * root 的外包层 body > div.flex.min-h-0 也带，全部逐层断言、不按外壳写死
 * （#814 同款的分层思路）。 */
async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    )
    .toBe(true);
  const layers = page.locator("[data-scroll-reset]");
  const layerCount = await layers.count();
  expect(layerCount, "滚动容器层（root 外包层 + 外壳内容区）").toBeGreaterThanOrEqual(
    2,
  );
  for (let i = 0; i < layerCount; i++) {
    await expect.poll(() => overflowOf(layers.nth(i))).toBeLessThanOrEqual(0);
  }
}

test("375 宽视口：四个页面无横向溢出，成员页 Set limit 可点，退款金额与按钮完整可见（#3305）", async ({
  browser,
}) => {
  test.setTimeout(300_000);

  // ── 造数（测试进程直调真实仓库/夹具，不点 UI）─────────────────────
  // Worker：带一条 64 位无空格执照号的 Credential；稍后 Grab 一张单发
  // 2000 字聊天消息（同一账号覆盖 CRED-029 与 EXE-017 两页）。
  await repo.createUser({ id: "worker-3305", phone: WORKER_PHONE, role: "worker" });
  await submitE2eCredential("worker-3305", "police-vetting", LICENCE_64);

  // Organization：admin 之外加一个普通成员——成员卡片才有 Set limit 表单
  // （admin 卡片没有，本用例点的是成员卡片）。
  await repo.createUser({
    id: "requester-3305-admin",
    phone: ADMIN_PHONE,
    role: "requester",
  });
  await repo.createUser({
    id: "requester-3305-member",
    phone: MEMBER_PHONE,
    role: "requester",
  });
  const org = await repo.createOrganizationWithAdmin(
    { name: ORG_NAME, nzbn: "9429039990013", createdAt: new Date() },
    "requester-3305-admin",
  );
  await repo.addOrganizationMember({
    orgId: org.id,
    userId: "requester-3305-member",
    role: "member",
  });

  // 退款登记页：付款后、Grab 前取消 → 三条待登记分录。
  const refundJob = await publishE2eJob("requester-1", REFUND_JOB_TITLE);
  await cancelE2eJob("requester-1", refundJob.id);
  await repo.createUser({
    id: "operator-3305-finance",
    phone: OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });

  // 聊天：Worker Grab 后成为当事人，可发消息。
  const chatJob = await publishE2eJob("requester-1", CHAT_JOB_TITLE);
  const assignment = await grab("worker-3305", chatJob.id);

  // ── 1. Worker Credential 页（CRED-029）──────────────────────────
  const workerContext = await browser.newContext({ viewport: VIEWPORT });
  // 登录态先取出来存住（context 关掉后 storageState() 不能再调），聊天段
  // 复用，Worker 不用二次登录（发码 60 秒限频）。
  let workerStorage: Awaited<
    ReturnType<typeof workerContext.storageState>
  > | null = null;
  try {
    const page = await workerContext.newPage();
    await loginSoon(page, WORKER_PHONE, "/worker/credentials");
    workerStorage = await workerContext.storageState();
    // 页面就位用执照号断言（worker 外壳顶栏与正文各有一个同名 h1，整页找
    // 标题会 strict mode 撞两个，外壳也没有 main 可限定）。
    const licence = page.getByText(LICENCE_64);
    await expect(licence).toHaveCount(1);
    await expect(licence).toBeVisible();
    // 执照号在卡片内断行：执照号格自身不横向溢出，页面也没有横向滚动。
    await expect.poll(() => overflowOf(licence)).toBeLessThanOrEqual(0);
    await assertNoHorizontalOverflow(page);
  } finally {
    await workerContext.close();
  }

  // ── 2. 企业成员页（LAY-011）─────────────────────────────────────
  const adminContext = await browser.newContext({ viewport: VIEWPORT });
  try {
    const page = await adminContext.newPage();
    const membersUrl = `/requester/organizations/${org.id}/members`;
    await loginSoon(page, ADMIN_PHONE, membersUrl);
    await expect(
      page
        .locator("main")
        .getByRole("heading", { name: "Organization members", exact: true }),
    ).toBeVisible();

    // 手机卡片列表（md:hidden）：admin + 成员两张卡。
    const cards = page.locator('ul[class~="md:hidden"] > li');
    await expect(cards).toHaveCount(2);
    const memberCard = cards.filter({ hasText: MEMBER_PHONE });
    await expect(memberCard).toHaveCount(1);

    // 「Set limit」按钮完整可见（ratio 1，验收标准 2），点击能提交：
    // 输 1234.56 → 提交 → 上限标签显示 NZ$1,234.56（123456 分）。
    const setLimit = memberCard.getByRole("button", { name: "Set limit" });
    await setLimit.scrollIntoViewIfNeeded();
    await expect(setLimit).toBeInViewport({ ratio: 1 });
    await memberCard
      .getByLabel("Payment limit per job (NZD)")
      .fill("1234.56");
    await setLimit.click();
    // 上限标签显示 NZ$1,234.56（123456 分）；断言限定在手机卡片列表——
    // 双布局下桌面表格（tbody）里还有一份，整页找会 strict mode 撞两个。
    await expect(
      page.locator('ul[class~="md:hidden"] [data-payment-limit="123456"]'),
    ).toBeVisible();

    await assertNoHorizontalOverflow(page);
  } finally {
    await adminContext.close();
  }

  // ── 3. 退款登记页（REF-034）─────────────────────────────────────
  const operatorContext = await browser.newContext({ viewport: VIEWPORT });
  try {
    const page = await operatorContext.newPage();
    const refundJobUrl = `/operator/jobs/${refundJob.id}/refunds`;
    await loginSoon(page, OPERATOR_PHONE, refundJobUrl);
    await expect(
      page.locator("main").getByRole("heading", {
        name: "External refund registration",
        exact: true,
      }),
    ).toBeVisible();

    // 手机卡片列表：三条分录各一张卡，金额与「登记退款」按钮完整可见
    // （ratio 1，验收标准 3）；页面不横滚。
    const cards = page.locator('ul[class~="md:hidden"] > li');
    await expect(cards).toHaveCount(3);
    for (const label of ENTRY_LABELS) {
      const card = cards.filter({ hasText: label });
      await expect(card).toHaveCount(1);
      // 金额：卡片里含 NZ$ 的加粗串（来源标签也是 font-semibold，按 NZ$
      // 再筛一次才唯一）。
      const amount = card
        .locator("span.font-semibold")
        .filter({ hasText: "NZ$" });
      await expect(amount).toHaveCount(1);
      await amount.scrollIntoViewIfNeeded();
      await expect(amount).toBeInViewport({ ratio: 1 });
      const button = card.getByRole("button", { name: "Register refund" });
      // 按钮在金额下方，卡片长出视口时要先滚进来再断言完整可见。
      await button.scrollIntoViewIfNeeded();
      await expect(button).toBeInViewport({ ratio: 1 });
    }

    await assertNoHorizontalOverflow(page);
  } finally {
    await operatorContext.close();
  }

  // ── 4. 聊天页（EXE-017）：复用 Worker 登录态─────────────────────
  if (workerStorage === null) {
    throw new Error("Worker 登录态没取到，聊天段无法复用");
  }
  const chatContext = await browser.newContext({
    viewport: VIEWPORT,
    storageState: workerStorage,
  });
  try {
    const page = await chatContext.newPage();
    await page.goto(`/assignments/${assignment.id}/chat`);
    const body = page.getByPlaceholder("Type a message");
    await expect(body).toBeVisible();

    await body.fill(CHAT_MESSAGE);
    await page.getByRole("button", { name: "Send" }).click();
    // POST 后 redirect 回本页：消息出现（li 过滤用前 40 字，整串太长）。
    const sent = page.locator("li").filter({ hasText: CHAT_MESSAGE_HEAD });
    await expect(sent).toHaveCount(1);

    // 无空格长串在气泡内断行：气泡 div 自身不横向溢出，页面也没有横向
    // 滚动（验收标准 1 的聊天页部分）。
    const bubble = sent
      .locator("div")
      .filter({ hasText: CHAT_MESSAGE_HEAD })
      .first();
    await expect.poll(() => overflowOf(bubble)).toBeLessThanOrEqual(0);
    await assertNoHorizontalOverflow(page);
  } finally {
    await chatContext.close();
  }
});
