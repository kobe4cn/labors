// 工作权利核验整场场景（#2760，父票 ADR 0023 的收尾 10/10）：新 Worker
// （rawRepo 建，无核验记录）登录 → 在一张 Job 详情页被「先完成身份核验」
// 门槛挡下（#2756）→ 进核验页选开放工签（护照、其他签发国、交工作权利
// 证明）提交（#2753 提交口径）→ general Operator 在 /operator/identity 看
// 到工作权利类型与证明图，通过表单类型预填开放工签，不填签证到期日点通过
// 报 400、补填后通过（#2754 审核口径）→ Worker 回来能抢签证到期日之前
// 结束的单、被到期日之后结束的单挡下并看到原因（#2757）→ Worker 核验页
// 状态「Verified」并显示签证到期日 → Operator Worker 详情页（#2760 本票）
// 同一身份核验区块加显工作权利类型与签证到期日，页面与 .data 都没有签证
// 号明文、密文与 Enc 键（ADR 0023：任何页面不解密回显）。
//
// 单点行为（门槛文案矩阵、Other visa 禁用、缺证明 400、缺到期日 400、
// 加密入库与解密回读、409 错误码）由 main-flow 的 #2753 / #2754 / #2756 /
// #2757 用例与对应路由 / core 测试覆盖，这里只串场景、不重复断言；英文
// 界面跑一遍（中文文案已由各单点用例覆盖）。账号（号段 +64210002768x，
// 避开 main-flow 的 IV_* 与 no-show 用例的 27601–27609）与 Job 都归本
// 文件专用；发码 60 秒限频，每个账号整场只登录一次，用 storageState 新建
// context。不截图：票面验收标准只要求页面显示正确与隐私不泄漏。
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import type { Job } from "../app/core/ports";
import { formatDayKey, localDayKey } from "../app/i18n/datetime";
import { nzLocalToUtc } from "../app/i18n/nz-time";

import { pool, rawRepo, repo } from "./support/db";
import { PLACEHOLDER_PHOTO, publishE2eJobInWindow } from "./support/flow";
import { login } from "./support/login";

/** 本文件专用账号：Worker 与 general Operator。 */
const WORKER_ID = "worker-2760";
const WORKER_PHONE = "+642100027681";
const OPERATOR_ID = "operator-2760";
const OPERATOR_PHONE = "+642100027682";

/** Operator 审核时录入的签证号：整场断言它不出现在任何页面与 .data。 */
const VISA_NUMBER = "VZ2760E2E";
const LEGAL_NAME = "Aroha Work Rights E2E";
const ID_NUMBER = "ZX2760E2E";

/**
 * 签证到期日 D：新西兰当地 20 天后（#2757 同款写法）。提交的护照有效期
 * 另填 `${year + 3}-06-30`，与本票无关。
 */
const visaExpiry = localDayKey(new Date(Date.now() + 20 * 24 * 60 * 60 * 1000));

/** UTC 日历日加减（YYYY-MM-DD 直比口径，不经过时区换算）。 */
const dayKeyShift = (dayKey: string, days: number): string =>
  new Date(Date.parse(`${dayKey}T00:00:00Z`) + days * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);

/** 未核验门槛用的 Job：明天 10:00–12:00（与工作权利无关，只要能进详情页）。 */
const gateDay = dayKeyShift(localDayKey(new Date()), 1);
const GATE_JOB_TITLE = "E2E work rights gate job";
/** 签证到期日之前结束的单：当地 D-1 日 10:00–12:00，Grab 放行。 */
const inWindowDay = dayKeyShift(visaExpiry, -1);
const IN_WINDOW_JOB_TITLE = "E2E work rights in-window job";
/** 结束日晚于签证到期日的单：当地 D+2 日 10:00–12:00，Grab 被挡。 */
const blockedDay = dayKeyShift(visaExpiry, 2);
const BLOCKED_JOB_TITLE = "E2E work rights blocked job";

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/**
 * login 的一层兜底（写法照 identity-verification-scenario.spec.ts）：发码
 * 有 60 秒限频（RESEND_INTERVAL_MS），用例重试会撞 too_soon，等出窗口重试
 * 一次即可；其余错误原样抛。
 */
async function loginSoon(
  page: Page,
  phone: string,
  redirectTo: string,
): Promise<void> {
  try {
    await login(page, phone, redirectTo);
  } catch (error) {
    if (!String(error).includes("too_soon")) {
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 61_000));
    await login(page, phone, redirectTo);
  }
}

/** 每个账号整场只登录一次：登录后存 storageState 给后续 context 用。 */
async function loginAndSaveState(
  browser: Browser,
  phone: string,
  redirectTo: string,
): Promise<StorageState> {
  const context = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  try {
    const page = await context.newPage();
    await loginSoon(page, phone, redirectTo);
    return await context.storageState();
  } finally {
    await context.close();
  }
}

let workerState: StorageState;
let operatorState: StorageState;
let gateJob: Job;
let openPhase: Awaited<ReturnType<typeof repo.getOpenPhaseConfig>>;

test.describe.serial("工作权利核验场景", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    // 建号查重再插（写法同 identity-verification-scenario）：测试超时会让
    // Playwright 重启 worker、beforeAll 对同一个共享库重跑，直接插会撞
    // users 主键。Worker 用 rawRepo（不带自动核验记录），Operator 走 repo。
    if ((await rawRepo.getUser(WORKER_ID)) === undefined) {
      await rawRepo.createUser({
        id: WORKER_ID,
        phone: WORKER_PHONE,
        role: "worker",
      });
    }
    await rawRepo.saveWorkerProfile({
      userId: WORKER_ID,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    // 场景前提是「未提交」：重跑可能留下上一轮的核验记录与通知，删掉本
    // Worker 的这两类行再走（专用账号，删的是本文件自己造的数据）。
    await pool.query(
      "delete from worker_identity_verifications where worker_id = $1",
      [WORKER_ID],
    );
    await pool.query("delete from notifications where user_id = $1", [
      WORKER_ID,
    ]);
    if ((await repo.getUser(OPERATOR_ID)) === undefined) {
      await repo.createUser({
        id: OPERATOR_ID,
        phone: OPERATOR_PHONE,
        role: "operator",
        operatorPermission: "general",
      });
    }
    // 开放阶段清零（Favorite / Priority Window）：新 Worker 要能直接抢，
    // afterAll 还原（写法同 #2757 的用例）。
    openPhase = await repo.getOpenPhaseConfig();
    await repo.saveOpenPhaseConfig({
      ...openPhase,
      favoriteMinutes: 0,
      priorityMinutes: 0,
    });
    gateJob = await publishE2eJobInWindow(
      "requester-1",
      GATE_JOB_TITLE,
      "general-repair",
      {
        start: nzLocalToUtc(gateDay, "10:00")!,
        end: nzLocalToUtc(gateDay, "12:00")!,
      },
    );
    workerState = await loginAndSaveState(browser, WORKER_PHONE, "/worker/jobs");
    operatorState = await loginAndSaveState(
      browser,
      OPERATOR_PHONE,
      "/operator/identity",
    );
  });

  test.afterAll(async () => {
    await repo.saveOpenPhaseConfig(openPhase);
  });

  test("未核验 Worker：Job 详情页被先核验门槛挡下，链接进核验页（#2756）", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      storageState: workerState,
    });
    try {
      const page = await context.newPage();
      await page.goto(`/worker/jobs/${gateJob.id}`);
      const alert = page.getByRole("alert");
      await expect(alert).toHaveCount(1);
      await expect(alert).toContainText(
        "Verify your identity before you grab jobs.",
      );
      const link = alert.getByRole("link", {
        name: "Go to identity verification",
      });
      await expect(link).toHaveCount(1);
      await expect(link).toHaveAttribute("href", "/worker/identity");
      await expect(
        page.getByRole("button", { name: "Grab this job" }),
      ).toBeDisabled();
      await link.click();
      await expect(page).toHaveURL(/\/worker\/identity$/);
      await expect(page.getByTestId("identity-status")).toHaveText(
        "Not submitted",
      );
    } finally {
      await context.close();
    }
  });

  test("Worker 提交开放工签核验：Other visa 禁用提交，护照加其他签发国加证明提交后待审核（#2753）", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      storageState: workerState,
    });
    try {
      const page = await context.newPage();
      await page.goto("/worker/identity");
      await expect(page.getByTestId("identity-status")).toHaveText(
        "Not submitted",
      );
      // Other visa：出「暂不支持」说明，提交按钮禁用。
      await page
        .getByLabel("Other visa (student visa, employer-supported work visa, etc.)")
        .check();
      await expect(page.getByTestId("work-rights-unsupported")).toHaveText(
        "Not supported yet; available once the platform confirms.",
      );
      const submitButton = page.getByRole("button", { name: "Submit for review" });
      await expect(submitButton).toBeDisabled();

      // 改选开放工签：说明消失，护照 + 其他签发国 + 工作权利证明 + 证件照
      // 与自拍，提交后状态「待审核」。
      await page
        .getByLabel("Open work visa that allows self-employment")
        .check();
      await expect(page.getByTestId("work-rights-unsupported")).toHaveCount(0);
      await page.getByLabel("Document type").selectOption("passport");
      await page
        .getByLabel("ID expiry date")
        .fill(`${new Date().getFullYear() + 3}-06-30`);
      await page.getByLabel("Passport issuing country").selectOption("other");
      await page
        .locator('input[name="workRightsProof"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "evisa.png" });
      await page
        .locator('input[name="idPhoto"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "id.png" });
      await page
        .locator('input[name="selfie"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "selfie.png" });
      await submitButton.click();
      await expect(page).toHaveURL(/\/worker\/identity\?submitted=1$/);
      await expect(page.getByTestId("identity-status")).toHaveText(
        "Under review",
      );
      await expect(page.getByTestId("work-rights-type")).toHaveText(
        "Open work visa that allows self-employment",
      );
    } finally {
      await context.close();
    }
  });

  test("Operator 审核：类型预填开放工签，缺签证到期日报 400，补填后通过、响应不含签证号（#2754）", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      storageState: operatorState,
    });
    try {
      const page = await context.newPage();
      await page.goto("/operator/identity");
      const row = page
        .locator("main")
        .locator("div")
        .filter({ has: page.getByRole("button", { name: "Approve" }) })
        .filter({ hasText: WORKER_ID })
        .last();
      await expect(row).toHaveCount(1);

      // 工作权利类型、签发国与三张图（证件照、自拍、工作权利证明）并排。
      await expect(
        row.getByText("Open work visa that allows self-employment").first(),
      ).toBeVisible();
      await expect(row.getByText("Another country")).toBeVisible();
      const photos = [
        row.getByRole("img", { name: "ID photo submitted by the Worker" }),
        row.getByRole("img", { name: "Selfie submitted by the Worker" }),
        row.getByRole("img", {
          name: "Work rights proof submitted by the Worker",
        }),
      ];
      for (const photo of photos) {
        await expect(photo).toBeVisible();
        await expect
          .poll(() =>
            photo.evaluate((img: HTMLImageElement) => img.naturalWidth),
          )
          .toBeGreaterThan(0);
      }

      const type = row.getByLabel("Work rights type", { exact: true });
      const approve = row.getByRole("button", { name: "Approve" });
      await expect(type).toHaveValue("open_work_visa");
      await row.getByLabel("Legal name on ID").fill(LEGAL_NAME);
      await row.getByLabel("ID number").fill(ID_NUMBER);
      await row.getByLabel("Visa number").fill(VISA_NUMBER);

      // 不填签证到期日点通过：400，响应体不含签证号，行内报错、记录仍在。
      const [missingResponse] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.url().includes("/operator/identity") &&
            response.request().method() === "POST",
        ),
        approve.click(),
      ]);
      expect(missingResponse.status()).toBe(400);
      expect(await missingResponse.text()).not.toContain(VISA_NUMBER);
      await expect(
        row.getByText("Enter a valid visa expiry date, today or later."),
      ).toBeVisible();
      await expect(page.locator("main").getByText(WORKER_ID)).toHaveCount(1);

      // 补填到期日后通过：离开队列。
      await row.getByLabel("Visa expiry date").fill(visaExpiry);
      await approve.click();
      await expect(page).toHaveURL(/\/operator\/identity\?done=approved$/);
      await expect(page.getByRole("status")).toHaveText(
        "Verification approved.",
      );
      await expect(page.locator("main").getByText(WORKER_ID)).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test("已核验开放工签 Worker：到期日之前结束的单能抢，之后结束的单被挡并显示原因（#2757）", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const inWindowJob = await publishE2eJobInWindow(
      "requester-1",
      IN_WINDOW_JOB_TITLE,
      "general-repair",
      {
        start: nzLocalToUtc(inWindowDay, "10:00")!,
        end: nzLocalToUtc(inWindowDay, "12:00")!,
      },
    );
    const blockedJob = await publishE2eJobInWindow(
      "requester-1",
      BLOCKED_JOB_TITLE,
      "general-repair",
      {
        start: nzLocalToUtc(blockedDay, "10:00")!,
        end: nzLocalToUtc(blockedDay, "12:00")!,
      },
    );
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      storageState: workerState,
    });
    try {
      const page = await context.newPage();
      // 结束日在签证到期日之前：没有提示，点 Grab 进派单页。
      await page.goto(`/worker/jobs/${inWindowJob.id}`);
      await expect(page.getByRole("alert")).toHaveCount(0);
      await page.getByRole("button", { name: "Grab this job" }).click();
      await expect(page).toHaveURL(/\/worker\/assignments\/[^/]+$/);
      await expect(
        page.getByRole("heading", { level: 1, name: IN_WINDOW_JOB_TITLE }),
      ).toContainText("Grabbed");

      // 结束日晚于签证到期日：提示原因（恰好一条），Grab 禁用。
      await page.goto(`/worker/jobs/${blockedJob.id}`);
      const alert = page.getByRole("alert");
      await expect(alert).toHaveCount(1);
      await expect(alert).toHaveText(
        `Your visa expires on ${formatDayKey(visaExpiry, "en")}, before this job's time window ends.`,
      );
      await expect(
        page.getByRole("button", { name: "Grab this job" }),
      ).toBeDisabled();
    } finally {
      await context.close();
    }
  });

  test("Worker 核验页：状态 Verified，显示签证到期日（#2754 的 Worker 视角）", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      storageState: workerState,
    });
    try {
      const page = await context.newPage();
      await page.goto("/worker/identity");
      await expect(page.getByTestId("work-rights-status")).toHaveText(
        "Verified",
      );
      await expect(page.getByTestId("work-rights-type")).toHaveText(
        "Open work visa that allows self-employment",
      );
      await expect(page.getByTestId("work-rights-visa-expires-on")).toHaveText(
        formatDayKey(visaExpiry, "en"),
      );
    } finally {
      await context.close();
    }
  });

  test("Operator Worker 详情页：身份核验区块显示工作权利类型与签证到期日，页面与 .data 不含签证号（#2760）", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      storageState: operatorState,
    });
    try {
      const page = await context.newPage();
      await page.goto(`/operator/workers/${WORKER_ID}`);
      // 区块标题恰好一个（本票的两行在它下面的 <dl> 里）。
      await expect(
        page.getByRole("heading", { name: "Identity verification" }),
      ).toHaveCount(1);
      const typeRow = page.getByTestId("operator-worker-work-rights-type");
      await expect(typeRow).toHaveCount(1);
      await expect(typeRow).toHaveText(
        "Open work visa that allows self-employment",
      );
      const visaRow = page.getByTestId("operator-worker-visa-expires-on");
      await expect(visaRow).toHaveCount(1);
      await expect(visaRow).toHaveText(formatDayKey(visaExpiry, "en"));
      // 审核时间沿用 details 的 reviewedAt 一行：已通过不再是「尚未审核」。
      await expect(
        page.getByTestId("operator-worker-identity-reviewed-at"),
      ).not.toHaveText("Not reviewed yet");

      // 隐私：渲染出的页面与 .data 都没有签证号明文、Enc 键与密文串。
      const html = await page.content();
      expect(html).not.toContain(VISA_NUMBER);
      const dataResponse = await page.request.get(
        `/operator/workers/${WORKER_ID}.data`,
      );
      expect(dataResponse.status()).toBe(200);
      const body = await dataResponse.text();
      expect(body).not.toContain(VISA_NUMBER);
      expect(body).not.toContain("visaNumberEnc");
      expect(body).not.toMatch(/v\d+:/);
    } finally {
      await context.close();
    }
  });
});
