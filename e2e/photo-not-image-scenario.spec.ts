// #3211 场景走通（#3255，3/3）：伪装成图片的文件在 Worker 的两个照片
// 入口都被魔数校验挡下、给出明确文案（#3254 定的 notImage 键）。
// Worker 从「我」页的「My credentials」进入 /worker/credentials，上传
// 内容是纯文本、声明 image/jpeg 的证件照片 → 400，页面显示 "The file
// must be a JPG, PNG, WebP or HEIC image." 且没有新增 Credential；再从
// 主导航 Assignments 进同一 Worker 的 checkedIn Assignment 详情，完工
// 证据附同样的文件 → 同一文案、Assignment 状态仍是 checkedIn。
//
// 走通检查约束（#1634）：除 /login 与登录落点外不许直接输网址——
// login 的重定向落点在装 forbidDirectNavigation 之前，之后只走外壳导航
// 与页面链接。
//
// 账号专用号段 +642132550xx（e2e 里已占用的号段见各 spec 头注释），整场
// 只登录一次；建号前查重（超时重启 worker 后 beforeAll 重跑不撞主键），
// 用例开头删掉本 Worker 的 Credential 残留（重试自洁）。造数走 flow.ts
// 夹具（publishE2eJob + grabAndCheckIn），完工证据不提交成功（400 挡下），
// 不动账本、不产生 Payout。
import { expect, test, type Page } from "@playwright/test";

import { pool, repo } from "./support/db";
import { grabAndCheckIn, publishE2eJob } from "./support/flow";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";

const WORKER_ID = "worker-3255";
const WORKER_PHONE = "+64213255001";
const REQUESTER_ID = "requester-3255";
const REQUESTER_PHONE = "+64213255002";

const JOB_TITLE = "E2E photo not image scenario job";
// 执照号只许字母、数字、空格和连字符（页面校验）。
const LICENCE = "E2E-3255-PUB";

/** notImage 的新文案（en 界面，#3254 定稿）。 */
const NOT_IMAGE = "The file must be a JPG, PNG, WebP or HEIC image.";

/** 内容是纯文本、声明 image/jpeg 的伪装图片（ACC-015 的场景输入）。 */
const FAKE_IMAGE = {
  name: "x.jpg",
  mimeType: "image/jpeg",
  buffer: Buffer.from("this is plain text, not an image\n"),
};

/** 本 Worker 的 Credential 申请行数（"没有新增 Credential" 的断言）。 */
async function credentialCount(): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    "select count(*)::int as n from worker_credentials where worker_id = $1",
    [WORKER_ID],
  );
  return rows[0]!.n;
}

/**
 * 只拦指定 .data 的 POST：等待它会 400。单 fetch 的 action POST 落在
 * `<路径>.data`（成功 redirect 的 202 也在这里，main-flow 同款写法）。
 */
function waitForPost(page: Page, pathname: string): Promise<{ status(): number }> {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === pathname,
  );
}

test.describe.serial("伪装图片场景（#3211 3/3）", () => {
  test.beforeAll(async () => {
    // 建号查重再插（写法同 credential-reject-reason-scenario）。
    if ((await repo.getUser(WORKER_ID)) === undefined) {
      await repo.createUser({
        id: WORKER_ID,
        phone: WORKER_PHONE,
        role: "worker",
      });
    }
    if ((await repo.getUser(REQUESTER_ID)) === undefined) {
      await repo.createUser({
        id: REQUESTER_ID,
        phone: REQUESTER_PHONE,
        role: "requester",
      });
    }
  });

  test("Credential 与完工证据上传伪装图片：同一文案，无新增记录、状态不变", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    // 用例开头清理本 spec 的数据（重试自洁）：本 Worker 的 Credential
    // 申请。Job / Assignment 不删——每次运行各造一张新单，别处按自己的
    // 标题 / id 断言，不数总数。
    await pool.query("delete from worker_credentials where worker_id = $1", [
      WORKER_ID,
    ]);

    const job = await publishE2eJob(REQUESTER_ID, JOB_TITLE);
    const assignment = await grabAndCheckIn(WORKER_ID, job.id);

    await login(page, WORKER_PHONE, "/worker/me");
    forbidDirectNavigation(page);

    // 1. Credential：Me → My credentials → 上传伪装图片 → 400 + 新文案，
    //    worker_credentials 没有新增行。
    await clickNav(page, /^Worker main navigation$/, /^Me$/);
    await expect(page).toHaveURL(/\/worker\/me$/);
    await page
      .getByRole("link", { name: "My credentials", exact: true })
      .click();
    await expect(page).toHaveURL(/\/worker\/credentials$/);

    await expect(credentialCount()).resolves.toBe(0);
    await page.getByLabel("Credential type").selectOption("public-liability");
    await page.getByLabel("Licence number", { exact: true }).fill(LICENCE);
    await page.locator('input[name="photo"]').setInputFiles([FAKE_IMAGE]);
    const credentialPost = waitForPost(page, "/worker/credentials.data");
    await page.getByRole("button", { name: "Submit application" }).click();
    expect((await credentialPost).status()).toBe(400);
    // 新文案存在且唯一（否定断言不空过，#1101）。
    const credentialError = page.getByText(NOT_IMAGE, { exact: true });
    await expect(credentialError).toHaveCount(1);
    await expect(credentialError).toBeVisible();
    // 篡改码 invalid 的旧文案不出现。
    await expect(
      page.getByText("The photo field is invalid.", { exact: true }),
    ).toHaveCount(0);
    await expect(credentialCount()).resolves.toBe(0);

    // 2. 完工证据：主导航 Assignments → 点进详情 → 照片字段附同样的
    //    文件 → 400 + 同一文案，Assignment 状态仍是 checkedIn。
    await clickNav(page, /^Worker main navigation$/, /^Assignments$/);
    await expect(page).toHaveURL(/\/worker\/assignments$/);
    const card = page.locator(`a[href="/worker/assignments/${assignment.id}"]`);
    await expect(card).toHaveCount(1);
    await card.click();
    await expect(page).toHaveURL(
      new RegExp(`/worker/assignments/${assignment.id}$`),
    );

    await page.locator('textarea[name="note"]').fill("Photos are attached.");
    await page.locator('input[name="photos"]').setInputFiles([FAKE_IMAGE]);
    const evidencePost = waitForPost(
      page,
      `/worker/assignments/${assignment.id}.data`,
    );
    await page.getByRole("button", { name: "Submit evidence" }).click();
    expect((await evidencePost).status()).toBe(400);
    const evidenceError = page.getByText(NOT_IMAGE, { exact: true });
    await expect(evidenceError).toHaveCount(1);
    await expect(evidenceError).toBeVisible();
    await expect(
      page.getByText("The photo field is invalid.", { exact: true }),
    ).toHaveCount(0);

    const { rows } = await pool.query<{ status: string }>(
      "select status from assignments where id = $1",
      [assignment.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("checkedIn");
  });
});
