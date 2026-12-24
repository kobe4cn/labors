// Operator 标记与取消「调查中，暂停删除」场景走通（#2650，15c/15，
// Scenario 照 #2527）：Operator 登录 → /operator/workers 列表点进已审核
// 通过的 Worker 详情 → 身份核验区块填原因点「标记调查中」→ 显示「调查中，
// 暂停删除」+ 标记人 + 时间 + 原因 → 「取消标记」→ 恢复未标记。
//
// 「已审核通过」要先走真实的提交与审核：种子 Worker 的 legalNameEnc /
// idNumberEnc 是占位密文解不开（#2649），所以这里现建专用 Worker、走真实
// 的提交 action 与审核通过（写法照 identity-verification-scenario.spec.ts，
// 照片用 zlib 现生成的彩色 PNG，理由见那边的文件头注释）。空原因提交被
// 挡（原因必填）也在场景里走一遍。标记后的状态只存在到点「取消标记」
// 前：标记后的中英文整页截图在取消前截。
//
// 截图（#2650 验收标准 2）：1280 宽桌面视口，en 与 zh-CN 各一张整页
// （内容为详情页身份核验区块的「调查中，暂停删除」标记显示），存
// test-results，断言宽为 1280。单点行为（校验矩阵、门禁顺序、不进日志）
// 由 operator.workers.$id.test.ts 与 retention-hold-reason.test.ts 覆盖，
// 这里只串场景，不重复断言。
//
// 账号（号段 +6421000265xx，不与别的文件共用）整场各登录一次：发码有
// 60 秒限频，too_soon 等出窗口重试（loginSoon，写法照
// identity-verification-scenario.spec.ts）；换 context 用 storageState。
import { deflateSync } from "node:zlib";

import { expect, test, type Browser, type BrowserContext, type Page, type TestInfo } from "@playwright/test";

import { pool, rawRepo, repo } from "./support/db";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

const WORKER_ID = "worker-2650";
const WORKER_PHONE = "+642100026501";
const WORKER_NAME = "Hold Target 2650";
const OPERATOR_ID = "operator-2650";
const OPERATOR_PHONE = "+642100026502";
const OPERATOR_NAME = "Hold Operator 2650";

/** Worker 提交的证件有效期与审核时填的法定姓名 / 证件号码（本文件专用）。 */
const EXPIRES_ON = `${new Date().getFullYear() + 3}-06-30`;
const LEGAL_NAME = "Aroha Hold E2E";
const ID_NUMBER = "ZX2650E2E";
const HOLD_REASON = "Police request, keep the photos — e2e #2650";

/** 票面要求的 1280 宽桌面视口。 */
const DESKTOP = { width: 1280, height: 800 } as const;

// ---- 照片夹具：zlib 现生成的「有内容」PNG（写法照
// identity-verification-scenario.spec.ts，1×1 灰图看不出照片真的显示了）----

type Rgb = readonly [number, number, number];

/** PNG 块的 CRC32（查表法，PNG 标准多项式）。 */
const CRC_TABLE: number[] = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let bit = 0; bit < 8; bit += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
}

/** 生成 240×320 的 PNG：上下渐变底色，中间一块白色「卡片」。 */
function renderPhoto(top: Rgb, bottom: Rgb): Buffer {
  const width = 240;
  const height = 320;
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const t = y / (height - 1);
    const row = y * (1 + width * 3);
    raw[row] = 0; // 滤波类型 None
    for (let x = 0; x < width; x += 1) {
      const pixel = row + 1 + x * 3;
      const inCard = x >= 60 && x < 180 && y >= 90 && y < 230;
      if (inCard) {
        raw[pixel] = 255;
        raw[pixel + 1] = 255;
        raw[pixel + 2] = 255;
      } else {
        raw[pixel] = Math.round(top[0] + (bottom[0] - top[0]) * t);
        raw[pixel + 1] = Math.round(top[1] + (bottom[1] - top[1]) * t);
        raw[pixel + 2] = Math.round(top[2] + (bottom[2] - top[2]) * t);
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 位深
  ihdr[9] = 2; // 颜色类型 RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

/** 证件照：冷色（靛蓝→淡蓝）。 */
const ID_PHOTO = {
  name: "id-photo.png",
  mimeType: "image/png",
  buffer: renderPhoto([55, 48, 163], [165, 180, 252]),
} as const;

/** 自拍：暖色（琥珀→桃色）。 */
const SELFIE = {
  name: "selfie.png",
  mimeType: "image/png",
  buffer: renderPhoto([180, 83, 9], [253, 230, 138]),
} as const;

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/**
 * login 的一层兜底（写法照 identity-verification-scenario.spec.ts）：发码
 * 有 60 秒限频，用例重试会撞上上一轮的 lastSentAt 返回 too_soon；
 * too_soon 没写挑战、没发短信，等出窗口重试一次即可，其余错误原样抛。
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

/** 每个账号整场只登录一次：登录后存 storageState 给后面的 context 用。 */
async function loginAndSaveState(
  browser: Browser,
  phone: string,
  redirectTo: string,
): Promise<StorageState> {
  const context = await browser.newContext({ viewport: DESKTOP });
  try {
    const page = await context.newPage();
    await loginSoon(page, phone, redirectTo);
    return await context.storageState();
  } finally {
    await context.close();
  }
}

/** 整页截图存 test-results，断言宽是 1280（票面验收标准 2）。 */
async function takeShot(testInfo: TestInfo, name: string, page: Page): Promise<void> {
  const file = testInfo.outputPath(name);
  await fullPageScreenshot(page, file);
  const size = await pngSize(file);
  expect(size.width, name).toBe(DESKTOP.width);
  expect(size.height, name).toBeGreaterThanOrEqual(DESKTOP.height);
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

let workerState: StorageState;
let operatorState: StorageState;

test.describe.serial("Operator 标记与取消「调查中，暂停删除」", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    // 建号查重再插（写法同 identity-verification-scenario）：用例重试会让
    // beforeAll 对同一个共享库重跑，直接插会撞 users 主键。Worker 用
    // rawRepo（不带自动核验记录，#2526），Operator 用 repo。
    if ((await rawRepo.getUser(WORKER_ID)) === undefined) {
      await rawRepo.createUser({
        id: WORKER_ID,
        phone: WORKER_PHONE,
        role: "worker",
        displayName: WORKER_NAME,
      });
    }
    if ((await repo.getUser(OPERATOR_ID)) === undefined) {
      await repo.createUser({
        id: OPERATOR_ID,
        phone: OPERATOR_PHONE,
        role: "operator",
        displayName: OPERATOR_NAME,
        operatorPermission: "general",
      });
    }
    // 场景前提是「已通过、未标记」：重跑可能留下上一轮的核验记录与标记，
    // 删掉本 Worker 的这两类行再走（专用账号，删的是本文件自己造的数据）。
    await pool.query(
      "delete from worker_identity_verifications where worker_id = $1",
      [WORKER_ID],
    );
    await pool.query(
      "delete from worker_identity_retention_holds where worker_id = $1",
      [WORKER_ID],
    );
    workerState = await loginAndSaveState(browser, WORKER_PHONE, "/worker/identity");
    operatorState = await loginAndSaveState(
      browser,
      OPERATOR_PHONE,
      "/operator/workers",
    );
  });

  // 场景前提（#2527）：Worker 真实提交核验、Operator 审核通过——种子
  // Worker 的密文解不开，详情页的「已审核通过」必须自己造（#2649）。
  test("Worker 真实提交核验，Operator 在队列审核通过", async ({ browser }) => {
    test.setTimeout(180_000);
    const context = await browser.newContext({
      viewport: DESKTOP,
      storageState: workerState,
    });
    try {
      const page = await context.newPage();
      await page.goto("/worker/identity");
      await switchLang(page, "en", "/worker/identity");
      // #2753：工作权利必选。新西兰护照加公民免交证明，最省一步。
      await page.getByLabel("Document type").selectOption("passport");
      await page.getByLabel("Passport issuing country").selectOption("nz");
      await page.getByLabel("Citizen of New Zealand or Australia").check();
      await page.getByLabel("ID expiry date").fill(EXPIRES_ON);
      await page.locator('input[name="idPhoto"]').setInputFiles(ID_PHOTO);
      await page.locator('input[name="selfie"]').setInputFiles(SELFIE);
      await page.getByRole("button", { name: "Submit for review" }).click();
      await expect(page.getByTestId("identity-status")).toHaveText(
        "Under review",
      );
    } finally {
      await context.close();
    }

    // Operator 在审核队列找到这条记录，填法定姓名与证件号码通过。
    const operatorContext = await browser.newContext({
      viewport: DESKTOP,
      storageState: operatorState,
    });
    try {
      const page = await operatorContext.newPage();
      await page.goto("/operator/identity");
      await switchLang(page, "en", "/operator/identity");
      // 队列里可能有别的用例留下的待审记录：按 Worker 显示名定位到这一条
      // （写法同 identity-verification-scenario，那边按 id 过滤是因为其
      // Worker 没有显示名；这里列表与队列都显示 displayName）。
      const row = page
        .locator("main")
        .locator("div")
        .filter({ has: page.getByRole("button", { name: "Approve" }) })
        .filter({ hasText: WORKER_NAME })
        .last();
      await expect(row).toHaveCount(1);
      // #2754：通过必须确认工作权利类型（种子记录没提交类型），选公民。
      await row
        .getByLabel("Work rights type", { exact: true })
        .selectOption("citizen");
      await row.getByLabel("Legal name on ID").fill(LEGAL_NAME);
      await row.getByLabel("ID number").fill(ID_NUMBER);
      await row.getByRole("button", { name: "Approve" }).click();
      await expect(page.locator("main").getByText(WORKER_NAME)).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  // 场景主体（#2650 验收标准 1、2）：列表点进详情 → 空原因被挡 → 填原因
  // 标记 → 显示标记人、时间、原因（中英文截图 1280 宽）→ 取消 → 恢复
  // 未标记。标记后的状态只存在到点「取消标记」前，截图都在取消前截。
  test("列表点进详情：空原因被挡，标记后显示标记人时间原因（1280 截图），取消后恢复未标记", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    // 用例重试时 beforeAll 不会重跑：先清掉上一轮可能留下的标记，保证
    // 「未标记」的场景前提（删的是本文件自己造的数据）。
    await pool.query(
      "delete from worker_identity_retention_holds where worker_id = $1",
      [WORKER_ID],
    );
    const context = await browser.newContext({
      viewport: DESKTOP,
      storageState: operatorState,
    });
    try {
      const page = await context.newPage();
      // 入口：/operator/workers 列表（登录时 redirectTo 已落到这里）。
      // 先钉回 en：上一轮用例失败重试时，账号的界面语言可能停在中途切到
      // 的 zh-CN（/lang 写 users.lang），不钉回去下面的英文断言会空过。
      await page.goto("/operator/workers");
      await switchLang(page, "en", "/operator/workers");
      // 点 Worker 名字进详情（Scenario：从列表点进）。
      const row = page.getByRole("row", { name: /^Hold Target 2650\b/ });
      await expect(row).toHaveCount(1);
      await row.getByRole("link", { name: WORKER_NAME }).click();
      await expect(page).toHaveURL(
        new RegExp(`/operator/workers/${WORKER_ID}$`),
      );

      // 已审核通过的 Worker：身份核验区块显示「已通过」，未标记时是标记
      // 表单（原因必填）。
      await expect(
        page.getByRole("heading", { level: 2, name: "Identity verification" }),
      ).toBeVisible();
      await expect(page.getByTestId("operator-worker-identity-status")).toHaveText(
        "Verified",
      );
      const markButton = page.getByRole("button", {
        name: "Mark under investigation",
      });
      await expect(markButton).toBeVisible();

      // 空原因提交被挡：400 回到表单、原因字段显示必填错误，hold 没建
      //（验收标准 1：原因必填）。
      await markButton.click();
      await expect(
        page.getByText("Enter a reason to mark this worker."),
      ).toBeVisible();
      await expect(page.getByTestId("operator-worker-identity-hold")).toHaveCount(0);
      await expect(markButton).toBeVisible();

      // 填原因标记：显示「调查中，暂停删除」横幅、标记人、标记时间、
      // 原文原因（验收标准 1：标记后显示标记人、时间、原因）。
      await page.getByLabel("Reason").fill(HOLD_REASON);
      await markButton.click();
      const hold = page.getByTestId("operator-worker-identity-hold");
      await expect(hold).toBeVisible();
      await expect(
        hold.getByText("Under investigation: photo deletion paused"),
      ).toBeVisible();
      await expect(hold).toContainText("Set by");
      await expect(hold).toContainText(OPERATOR_NAME);
      await expect(hold).toContainText("Set at");
      await expect(hold).toContainText(/\d{1,2} [A-Z][a-z]{2} \d{4}, \d{1,2}:\d{2} [ap]m/);
      await expect(hold).toContainText(HOLD_REASON);
      await takeShot(testInfo, "2650-hold-desktop-en.png", page);

      // 切中文：横幅与标签是中文（验收标准 2：中英文案齐全），再截一张。
      await switchLang(page, "zh-CN", `/operator/workers/${WORKER_ID}`);
      const holdZh = page.getByTestId("operator-worker-identity-hold");
      await expect(holdZh).toBeVisible();
      await expect(holdZh.getByText("调查中，暂停删除")).toBeVisible();
      await expect(holdZh).toContainText("标记人");
      await expect(holdZh).toContainText(OPERATOR_NAME);
      await expect(holdZh).toContainText("标记时间");
      await expect(holdZh).toContainText(/\d{4}年\d{1,2}月\d{1,2}日 \d{2}:\d{2}/);
      await expect(holdZh).toContainText(HOLD_REASON);
      await takeShot(testInfo, "2650-hold-desktop-zh-CN.png", page);

      // 取消标记：回到未标记的标记表单（验收标准 1：取消后恢复未标记）。
      await holdZh.getByRole("button", { name: "取消标记" }).click();
      await expect(page.getByTestId("operator-worker-identity-hold")).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "标记调查中" }),
      ).toBeVisible();
      await expect(page.getByLabel("原因")).toHaveValue("");
    } finally {
      await context.close();
    }
  });
});
