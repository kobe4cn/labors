// 主链路 e2e 场景（#194，2/3 见 #231）：跑在生产构建 + 临时库上，由
// npm run e2e（e2e/run.ts）编排。serial：步骤之间共享同一个临时库与
// 登录态，必须按顺序走。requester-1 / worker-1 各占一个 context（worker
// 必须单独 context，共用会顶掉 requester 的会话 cookie），整场各只登录
// 一次（发码 60 秒限频）。本票做 Requester 侧已有页面的真实断言：发布页
// 无支付入口、列表 / 详情的价格拆分、404 与 403；发布页的 UI 发布是
// test.fixme（需要在线支付网关，尚未开票），Job 由 support/flow 夹具发布。
// Grab 等后续步骤由子票补。
import { expect, test, type Page } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { repo } from "./support/db";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { publishE2eJob } from "./support/flow";

const REQUESTER_PHONE = "+64210000001";
const WORKER_PHONE = "+64210000002";
// seed 只建 requester-1（app/db/seed.ts）：现建第二个 Requester，用来断言
// 「别人的单」对 requester-1 是 404。号码取 E.164 且不在 seed 里。
const OTHER_REQUESTER_PHONE = "+64210000099";

const presetPlumbing = PRESET_CATEGORIES.find((c) => c.id === "plumbing");
if (!presetPlumbing) {
  throw new Error("PRESET_CATEGORIES 里没有 plumbing");
}
const plumbing = presetPlumbing;

test.describe.serial("主链路", () => {
  let requesterPage: Page | undefined;
  let workerPage: Page | undefined;
  /** 夹具发布的 Job id：serial 的用例之间共享。 */
  let jobId = "";

  test.beforeAll(async ({ browser }) => {
    // 手建 context 要自己给 baseURL（config 的 use 只作用于默认 context）。
    requesterPage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    workerPage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
  });

  test.afterAll(async () => {
    await requesterPage?.context().close();
    await workerPage?.context().close();
  });

  test("Requester 登录：未登录跳登录页，登录后看到「我的工单」空状态", async () => {
    const page = requesterPage!;
    // 未登录：requireRole 跳 /login?redirectTo=%2Frequester%2Fjobs。
    await page.goto("/requester/jobs");
    await expect(page).toHaveURL(/\/login\?redirectTo=%2Frequester%2Fjobs$/);

    await login(page, REQUESTER_PHONE, "/requester/jobs");

    await expect(page).toHaveURL(/\/requester\/jobs$/);
    await expect(page.getByRole("heading", { name: "My jobs" })).toBeVisible();
    // 空状态必须排在夹具发布之前：发布后列表不再为空。
    await expect(page.getByText("No jobs yet")).toBeVisible();
  });

  test("发布页：生产构建没有支付网关，显示 Online payments are not available yet", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");
    await expect(
      page.getByText("Online payments are not available yet"),
    ).toBeVisible();
  });

  test.fixme("在发布页填表发布（发布需要在线支付网关，尚未开票）", async () => {});

  test("夹具发布 Job：列表页表格里 Job price 与 Service Fee 各一列", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1");
    jobId = job.id;

    await page.goto("/requester/jobs");
    // 表格（PC）与卡片（手机）同时在 DOM 里：断言限定在表格的行内，
    // 免得 getByText 命中两份金额（strict 违规）。
    const row = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: "E2E main flow job" });
    // 列顺序：标题、状态、Time Window、Job price、Service Fee。
    await expect(row.getByRole("cell").nth(3)).toContainText("NZ$120.00");
    await expect(row.getByRole("cell").nth(4)).toContainText("NZ$12.00");
  });

  test("详情页：Job price、Service Fee、Total due 三行分开", async () => {
    const page = requesterPage!;
    await page.goto(`/requester/jobs/${jobId}`);
    await expect(
      page.getByRole("heading", { name: "E2E main flow job" }),
    ).toBeVisible();
    // 这三个金额在详情页各只出现一次，strict 模式直接断言。
    await expect(page.getByText("NZ$120.00")).toBeVisible();
    await expect(page.getByText("NZ$12.00")).toBeVisible();
    // 价格明细行没有 role：从「Total due」文案向上找一行，断言同行金额。
    await expect(page.getByText("Total due").locator("..")).toContainText(
      "NZ$132.00",
    );
  });

  test("不存在的 jobId 与别的 Requester 的 Job：都是 404 错误页", async () => {
    const page = requesterPage!;
    const missing = await page.goto("/requester/jobs/does-not-exist");
    expect(missing?.status()).toBe(404);
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();

    // 别人的单：现建第二个 Requester 并用夹具给他发一张 Job；对
    // requester-1 必须和不存在的 jobId 一样 404，不带单子内容。
    const other = await repo.createUser({
      phone: OTHER_REQUESTER_PHONE,
      role: "requester",
    });
    const otherJob = await publishE2eJob(other.id);
    const foreign = await page.goto(`/requester/jobs/${otherJob.id}`);
    expect(foreign?.status()).toBe(404);
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
    await expect(page.getByText("E2E main flow job")).toHaveCount(0);
  });

  test("worker-1 访问 /requester/jobs：403 错误页", async () => {
    const page = workerPage!;
    await login(page, WORKER_PHONE, "/");
    // error-pages.spec.ts 按字母序先跑，把 worker-1 的 users.lang 设成了
    // zh-CN；本票断言的是英文 403 文案，先走真实的 /lang action 切回英文
    //（support/lang 的原生表单提交）。
    await switchLang(page, "en");
    await expect(page.getByText("Language", { exact: true })).toBeVisible();

    const response = await page.goto("/requester/jobs");
    expect(response?.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "You don't have access to this page" }),
    ).toBeVisible();
  });

  // 运营后台编辑 Category 参数（#180，票面 Browser check）：普通运营
  // operator-2 打开 Category 列表 → 进 Plumbing 编辑页 → 改 Call-out Fee
  // 保存 → 列表显示新值；再提交负数 → 留在编辑页、字段下报错、值回填、
  // 不写库。
  //
  // 数据隔离：本步会把 Plumbing 的 Call-out Fee 改成 NZ$90.00，而 Plumbing
  // 是主链路其他步骤（发布 Job 等）可能依赖的预置 Category；复用库模式
  // （E2E_REUSE_DB=1）下 categories 表还不会被清空。所以开场把 Plumbing
  // 重置成迁移预置值（保证初始值是 80.00），收场（finally）再恢复，不把
  // 改动漏给后面的步骤或下一次运行。
  test("Operator 编辑 Category：改 Plumbing 的 Call-out Fee，合法值保存、负数被挡", async ({
    page,
  }) => {
    await repo.saveCategory(plumbing);
    try {
      await login(page, "+64210000005", "/operator/categories");

      const plumbingRow = page.getByRole("row", { name: /Plumbing/ });
      const editLink = plumbingRow.getByRole("link", { name: "Edit" });
      await expect(editLink).toHaveAttribute(
        "href",
        "/operator/categories/plumbing",
      );

      // 进编辑页：初始值是预置的 NZ$80.00。
      await editLink.click();
      await expect(page).toHaveURL(/\/operator\/categories\/plumbing$/);
      const callOutFee = page.getByLabel("Call-out Fee");
      await expect(callOutFee).toHaveValue("80.00");

      // 改成 90 保存：跳回列表，Plumbing 行显示 NZ$90.00。
      await callOutFee.fill("90");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page).toHaveURL(/\/operator\/categories$/);
      await expect(
        plumbingRow.getByRole("cell", { name: "NZ$90.00", exact: true }),
      ).toBeVisible();

      // 再进编辑页填负数：留在编辑页，字段下报错，输入框回填 -5。
      await plumbingRow.getByRole("link", { name: "Edit" }).click();
      await expect(page).toHaveURL(/\/operator\/categories\/plumbing$/);
      await expect(callOutFee).toHaveValue("90.00");
      await callOutFee.fill("-5");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page.getByText("Enter a valid value.")).toBeVisible();
      await expect(page).toHaveURL(/\/operator\/categories\/plumbing$/);
      await expect(callOutFee).toHaveValue("-5");

      // 回列表：没有写库，Plumbing 仍是 NZ$90.00。
      await page.goto("/operator/categories");
      await expect(
        plumbingRow.getByRole("cell", { name: "NZ$90.00", exact: true }),
      ).toBeVisible();
    } finally {
      await repo.saveCategory(plumbing);
    }
  });
});
