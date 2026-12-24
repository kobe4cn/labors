// 身份核验场景走通（#2647，父票 #2510 的 Scenario，#2526 拆出的最后一张）：
// 新 Worker（rawRepo 建，不带核验记录）登录 → 抢单列表看到「先完成身份核
// 验」横幅，点链接进核验页 → 上传驾照照与自拍、填有效期提交（待审核）→
// Operator 在 /operator/identity 队列并排看到证件照与自拍，填法定姓名与
// 证件号码通过 → Worker 收到已通过通知，回抢单列表横幅消失，从界面 Grab
// 一张单 → 夹具推进到已验收（Check-in 与提交完工走真实命令；验收用 SQL
// 推状态、不记账，原因见该测试内注释），Requester 在 /requester/jobs/:id
// 的「This worker」区块看到头像（核验通过的那张自拍）→ accepted_at 回拨
// 8 天后刷新，头像消失，直接请求头像地址 404（/photos 窗口外一律 404，
// #2515）。
//
// 截图（#2510 验收标准 10）：iPhone 15（393×852）与 Pixel 8（412×915）各
// 一组，内容为 Worker 提交页、未核验横幅、Operator 审核页、Requester 看到
// 的头像，zh-CN 与 en 各至少一张；文件名带机型、语言、页面，挂成测试附件
// 供 PR 的 Browser check 引用。每个状态只存在一段时间：横幅与提交页在提
// 交前截、审核页在通过前截、头像在回拨验收前截（票面 Watch out）。
//
// 单点行为（Grab 门禁文案、横幅文案矩阵、审核字段校验、加密入库、照片路
// 由的窗口）由 main-flow 的 #2519 / #2520 / #2592 / #2593 / #2522 用例与
// 对应路由测试覆盖，这里只串场景，不重复断言。账号（号段 +64210002526x）
// 与 Job 都归本文件专用；发码 60 秒限频，每个账号整场只登录一次，换视口
// 用 storageState 新建 context，不重新登录。
//
// 上传的照片不用 support/flow.ts 的 PLACEHOLDER_PHOTO（那是 1×1 纯灰图，
// 渲染出来就是一块灰，截图看不出「照片真的显示了」）：本文件用 zlib 现
// 生成两张颜色可区分的照片（证件照冷色、自拍暖色，中间一块白「卡片」），
// 审核页两张照片一对比就能看出是两张不同的图、头像不是灰块；若生成器产
// 出无效 PNG，naturalWidth 断言会当场红。
import { deflateSync } from "node:zlib";

import { expect, test, type Browser, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import type { Job } from "../app/core/ports";

import { pool, rawRepo, repo } from "./support/db";
import { checkIn, publishE2eJob, submitEvidence } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

/** 本文件专用账号（新号段，避开 main-flow 的 IV_* 号段）。 */
const WORKER_ID = "worker-2647";
const WORKER_PHONE = "+642100025261";
const REQUESTER_ID = "requester-2647";
const REQUESTER_PHONE = "+642100025262";
const OPERATOR_ID = "operator-2647";
const OPERATOR_PHONE = "+642100025263";

const JOB_TITLE = "E2E identity scenario job";
/** Worker 提交的证件有效期；通过时 Operator 保留不改（改值是 #2593 的事）。 */
const EXPIRES_ON = `${new Date().getFullYear() + 3}-06-30`;
const LEGAL_NAME = "Aroha Scenario E2E";
const ID_NUMBER = "ZX2647E2E";

type Viewport = { width: number; height: number };

/** 票面指定的两台手机（#2510 验收标准 10）。 */
const IPHONE_15: Viewport = { width: 393, height: 852 };
const PIXEL_8: Viewport = { width: 412, height: 915 };
const DEVICES = [
  { key: "iphone15", viewport: IPHONE_15 },
  { key: "pixel8", viewport: PIXEL_8 },
] as const;

const LANGS = ["en", "zh-CN"] as const;

// ---- 照片夹具：zlib 现生成的「有内容」PNG（理由见文件头注释）----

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

/**
 * 生成 240×320 的 PNG：上下渐变底色，中间一块白色「卡片」，放大到审核页
 * 也能一眼看出是张有内容的图（不是纯色块），两张不同底色的照片并排可区分。
 */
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

/** 自拍：暖色（琥珀→桃色）；Requester 看到的头像就是这张。 */
const SELFIE = {
  name: "selfie.png",
  mimeType: "image/png",
  buffer: renderPhoto([180, 83, 9], [253, 230, 138]),
} as const;

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/**
 * 手机视口截图：按机型、语言、页面命名存进 test-results 并挂成附件（
 * outputPath + attach 写法照 support/job-map.ts 的 takeShot）。full 为
 * true 时用 support/screenshot.ts 的整页截图（核验表单与审核行比手机视
 * 口高），截图断言宽对得上机型、高不小于视口；否则先把 focus 滚进视口、
 * 断言 focus 与 alsoVisible 都在视口里再截，断言尺寸就是机型视口。
 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  options: { full?: boolean; focus?: Locator; alsoVisible?: Locator[] } = {},
): Promise<void> {
  const file = testInfo.outputPath(name);
  if (options.full === true) {
    await fullPageScreenshot(page, file);
  } else {
    if (options.focus !== undefined) {
      await options.focus.scrollIntoViewIfNeeded();
    }
    for (const locator of [options.focus, ...(options.alsoVisible ?? [])]) {
      if (locator !== undefined) {
        await expect(locator).toBeInViewport();
      }
    }
    await page.screenshot({ path: file });
  }
  const size = await pngSize(file);
  expect(size.width, name).toBe(viewport.width);
  if (options.full === true) {
    expect(size.height, name).toBeGreaterThanOrEqual(viewport.height);
  } else {
    expect(size.height, name).toBe(viewport.height);
  }
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/**
 * login 的一层兜底：发码有 60 秒限频（RESEND_INTERVAL_MS），用例重试会让
 * beforeAll 对同一号码再次发码、撞上上一轮的 lastSentAt 返回 too_soon。
 * too_soon 没写挑战、没发短信，等出窗口重试一次即可；其余错误原样抛。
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

/** 每个账号整场只登录一次：登录后存 storageState 给换视口的 context 用。 */
async function loginAndSaveState(
  browser: Browser,
  phone: string,
  redirectTo: string,
): Promise<StorageState> {
  const context = await browser.newContext({ viewport: IPHONE_15 });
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
let requesterState: StorageState;
let job: Job | undefined;
let assignmentId = "";
let selfieRef = "";

test.describe.serial("身份核验场景", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    // 建号查重再插（写法同 job-photos-scenario）：测试超时会让 Playwright
    // 重启 worker、beforeAll 对同一个共享库重跑，直接插会撞 users 主键。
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
    if ((await repo.getUser(REQUESTER_ID)) === undefined) {
      await repo.createUser({
        id: REQUESTER_ID,
        phone: REQUESTER_PHONE,
        role: "requester",
      });
    }
    if ((await repo.getUser(OPERATOR_ID)) === undefined) {
      await repo.createUser({
        id: OPERATOR_ID,
        phone: OPERATOR_PHONE,
        role: "operator",
        operatorPermission: "general",
      });
    }
    job = await publishE2eJob(REQUESTER_ID, JOB_TITLE);

    workerState = await loginAndSaveState(browser, WORKER_PHONE, "/worker/jobs");
    operatorState = await loginAndSaveState(
      browser,
      OPERATOR_PHONE,
      "/operator/jobs",
    );
    requesterState = await loginAndSaveState(
      browser,
      REQUESTER_PHONE,
      "/requester/jobs",
    );
  });

  // 场景第 1–2 步（#2510 Scenario）：未核验 Worker 在抢单列表看到横幅，
  // 点链接进核验页；两种机型两种语言把横幅与提交页截完再提交（状态窗口：
  // 提交后横幅文案与提交表单都变了），提交后状态「待审核」。
  test("未核验 Worker：横幅链到核验页，两种机型两种语言截图后提交核验，状态待审核（#2647）", async ({
    browser,
  }, testInfo) => {
    // #2681 起本用例多覆盖待审核横幅的 4 个机型 × 语言 context，放宽超时。
    test.setTimeout(300_000);
    for (const device of DEVICES) {
      for (const lang of LANGS) {
        const context = await browser.newContext({
          viewport: device.viewport,
          storageState: workerState,
        });
        try {
          const page = await context.newPage();
          await page.goto("/worker/jobs");
          await switchLang(page, lang, "/worker/jobs");
          await expect(page.locator("html")).toHaveAttribute("lang", lang);
          // 横幅存在且唯一，再断言文案与链接（否定断言先锚定，#1101）。
          const banner = page.locator("#identity");
          await expect(banner).toHaveCount(1);
          await expect(banner).toBeVisible();
          await expect(banner).toContainText(
            lang === "en"
              ? "Verify your identity to start grabbing jobs."
              : "完成身份核验后即可抢单。",
          );
          const verifyNow = banner.getByRole("link", {
            name: lang === "en" ? "Verify now" : "去核验",
          });
          await expect(verifyNow).toHaveCount(1);
          await expect(verifyNow).toHaveAttribute("href", "/worker/identity");
          await takeShot(
            testInfo,
            `iv-2647-${device.key}-${lang}-banner.png`,
            page,
            device.viewport,
            { focus: banner },
          );

          // 点横幅链接进入核验页（票面 Scenario「点链接进入核验页」）。
          await verifyNow.click();
          await expect(page).toHaveURL(/\/worker\/identity$/);
          await expect(page.getByTestId("identity-status")).toHaveText(
            lang === "en" ? "Not submitted" : "未提交",
          );
          await expect(
            page.getByRole("heading", {
              name: lang === "en" ? "Submit your ID" : "提交证件",
            }),
          ).toBeVisible();
          // 提交页用整页截图：表单比手机视口高。
          await takeShot(
            testInfo,
            `iv-2647-${device.key}-${lang}-submit.png`,
            page,
            device.viewport,
            { full: true },
          );
        } finally {
          await context.close();
        }
      }
    }

    // 截完两种视口两种语言再提交：走真实的提交 action，状态翻「待审核」。
    const context = await browser.newContext({
      viewport: IPHONE_15,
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

    // #2681：待审核时横幅链接改为「查看进度 / View status」（目标仍是
    // 核验页），旧文案「Verify now / 去核验」不再出现；链接带 nowrap、只占
    // 一个行盒（#2645 口径）。两种机型两种语言各截一张待审核横幅；复用
    // workerState，不重新登录（发码 60 秒限频）。
    for (const device of DEVICES) {
      for (const lang of LANGS) {
        const context = await browser.newContext({
          viewport: device.viewport,
          storageState: workerState,
        });
        try {
          const page = await context.newPage();
          await page.goto("/worker/jobs");
          await switchLang(page, lang, "/worker/jobs");
          await expect(page.locator("html")).toHaveAttribute("lang", lang);
          const banner = page.locator("#identity");
          await expect(banner).toHaveCount(1);
          await expect(banner).toBeVisible();
          await expect(banner).toContainText(
            lang === "en"
              ? "Your identity verification is under review."
              : "你的身份核验正在审核，通过后即可抢单。",
          );
          const viewStatus = banner.getByRole("link", {
            name: lang === "en" ? "View status" : "查看进度",
          });
          await expect(viewStatus).toHaveCount(1);
          await expect(viewStatus).toHaveAttribute("href", "/worker/identity");
          // 否定断言先锚定新链接，再断言旧文案的链接没了。
          await expect(
            banner.getByRole("link", {
              name: lang === "en" ? "Verify now" : "去核验",
            }),
          ).toHaveCount(0);
          await expect(viewStatus).toHaveCSS("white-space", "nowrap");
          expect(
            await viewStatus.evaluate((element) => element.getClientRects().length),
          ).toBe(1);
          await takeShot(
            testInfo,
            `iv-2681-${device.key}-${lang}-banner-pending.png`,
            page,
            device.viewport,
            { focus: banner },
          );
        } finally {
          await context.close();
        }
      }
    }
  });

  // 场景第 3 步：Operator 在审核队列并排看到两张照片，两种机型两种语言
  // 截完审核页再通过（状态窗口：通过后行离开队列）。
  test("Operator 审核队列：并排两张照片加载，两种机型两种语言截图后填姓名证件号通过（#2647）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    for (const device of DEVICES) {
      for (const lang of LANGS) {
        const context = await browser.newContext({
          viewport: device.viewport,
          storageState: operatorState,
        });
        try {
          const page = await context.newPage();
          await page.goto("/operator/identity");
          await switchLang(page, lang, "/operator/identity");
          // 队列里可能有别的用例留下的待审记录：按 Worker（没有显示名时
          // 显示 id）定位到这一条（写法同 main-flow 的 #2593）。
          const row = page
            .locator("main")
            .locator("div")
            .filter({
              has: page.getByRole("button", {
                name: lang === "en" ? "Approve" : "通过",
              }),
            })
            .filter({ hasText: WORKER_ID })
            .last();
          await expect(row).toHaveCount(1);
          const idPhoto = row.getByRole("img", {
            name:
              lang === "en"
                ? "ID photo submitted by the Worker"
                : "工人提交的证件照",
          });
          const selfie = row.getByRole("img", {
            name:
              lang === "en"
                ? "Selfie submitted by the Worker"
                : "工人提交的自拍",
          });
          for (const image of [idPhoto, selfie]) {
            await expect
              .poll(() =>
                image.evaluate(
                  (element: HTMLImageElement) =>
                    element.complete && element.naturalWidth,
                ),
              )
              .toBeGreaterThan(0);
          }
          // 并排（ADR 0021 的人工审核）：两张图的行盒在同一水平位置。
          const idBox = await idPhoto.boundingBox();
          const selfieBox = await selfie.boundingBox();
          expect(idBox, "证件照有位置").not.toBeNull();
          expect(selfieBox, "自拍有位置").not.toBeNull();
          expect(Math.abs(idBox!.y - selfieBox!.y), "两张照片并排").toBeLessThan(
            8,
          );
          // 审核页用整页截图：审核行（两张照片 + 通过表单）比手机视口高。
          await takeShot(
            testInfo,
            `iv-2647-${device.key}-${lang}-review.png`,
            page,
            device.viewport,
            { full: true },
          );
        } finally {
          await context.close();
        }
      }
    }

    // 截完再通过：有效期默认是 Worker 填的值，填法定姓名与证件号码。
    const context = await browser.newContext({
      viewport: IPHONE_15,
      storageState: operatorState,
    });
    try {
      const page = await context.newPage();
      await page.goto("/operator/identity");
      await switchLang(page, "en", "/operator/identity");
      const row = page
        .locator("main")
        .locator("div")
        .filter({ has: page.getByRole("button", { name: "Approve" }) })
        .filter({ hasText: WORKER_ID })
        .last();
      await expect(row).toHaveCount(1);
      await expect(row.getByLabel("Expiry date", { exact: true })).toHaveValue(
        EXPIRES_ON,
      );
      // #2754：通过必须确认工作权利类型（种子记录没提交类型，不选会
      // 400），场景选公民。
      await row
        .getByLabel("Work rights type", { exact: true })
        .selectOption("citizen");
      await row.getByLabel("Legal name on ID").fill(LEGAL_NAME);
      await row.getByLabel("ID number").fill(ID_NUMBER);
      await row.getByRole("button", { name: "Approve" }).click();
      await expect(page.locator("main").getByText(WORKER_ID)).toHaveCount(0);
      await expect(
        page.getByRole("heading", { level: 1, name: "Identity verification" }),
      ).toBeVisible();
    } finally {
      await context.close();
    }
  });

  // 场景第 4–5 步：Worker 收到已通过通知，回到抢单列表横幅消失，从界面
  // Grab 一张单并跳到 Assignment 详情。
  test("Worker 收到已通过通知，抢单列表横幅消失，从界面 Grab 成功跳到 Assignment 详情（#2647）", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const context = await browser.newContext({
      viewport: IPHONE_15,
      storageState: workerState,
    });
    try {
      const page = await context.newPage();
      await page.goto("/worker/notifications");
      await switchLang(page, "en", "/worker/notifications");
      await expect(
        page.getByText("Your identity verification has been approved."),
      ).toHaveCount(1);

      // 先断言列表区存在，再断言横幅数量为 0（否定断言先锚定，#1101）。
      await page.goto("/worker/jobs");
      await expect(
        page.getByRole("heading", { level: 1, name: "Jobs" }),
      ).toBeVisible();
      await expect(page.locator("#identity")).toHaveCount(0);

      await page.goto(`/worker/jobs/${job!.id}`);
      const grab = page.getByRole("button", { name: "Grab this job" });
      await expect(grab).toBeVisible();
      await grab.click();
      await expect(page).toHaveURL(/\/worker\/assignments\/[0-9a-f-]+$/);
      assignmentId = new URL(page.url()).pathname.split("/").pop()!;
      await expect(
        page.getByRole("heading", { name: JOB_TITLE }),
      ).toBeVisible();
      await expect(
        page
          .getByRole("heading", { level: 1 })
          .locator("span", { hasText: /^Grabbed$/ }),
      ).toBeVisible();
    } finally {
      await context.close();
    }
  });

  // 场景第 6–7 步：推进到已验收后，Requester 在详情的「This worker」区块
  // 看到头像（两种机型两种语言截完），accepted_at 回拨 8 天（窗口 7 天）
  // 后刷新：区块仍在、头像消失，直接请求头像地址 404。
  test("Requester 窗口内看到头像（截图），验收第 8 天头像消失、直接请求照片地址 404（#2647）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    // 夹具推进：Check-in → 提交完工证据走真实命令；验收不调 accept——
    // 域命令会记一条 SECURED:<job> → PAYABLE:<w> 的 Acceptance 账本行
    // （ledger_entries 是 append-only，记了就删不掉），留下一笔应付会把
    // main-flow 的两处全局断言打红（#374 对账页「缺银行账户的待付」恰好
    // worker-1 一行加合计、#375 Run payout 弹窗恰好 1 个 Worker——本文件
    // 按字母序排在 main-flow 前面）。页面上的「This worker」与头像只读
    // assignment 的 status 与 accepted_at（本用例最后的 8 天回拨同样是直
    // 接 SQL 改 accepted_at，db.ts 没有回拨 helper），所以这里用带前置状
    // 态守卫的 SQL 把单推到 accepted——落点与域命令在库里的写法一致，只
    // 少记账与通知，这两面由 main-flow 的验收单点用例覆盖。发单时记的
    // SECURED / Service Fee 两行与所有 publishE2eJob 夹具同款，保留。
    await checkIn(WORKER_ID, assignmentId);
    await submitEvidence(WORKER_ID, assignmentId);
    const accepted = await pool.query(
      "update assignments set status = 'accepted', accepted_at = now() where id = $1 and status = 'evidenceSubmitted'",
      [assignmentId],
    );
    expect(accepted.rowCount).toBe(1);

    for (const device of DEVICES) {
      for (const lang of LANGS) {
        const context = await browser.newContext({
          viewport: device.viewport,
          storageState: requesterState,
        });
        try {
          const page = await context.newPage();
          await page.goto(`/requester/jobs/${job!.id}`);
          await switchLang(page, lang, `/requester/jobs/${job!.id}`);
          const section = page.getByRole("heading", {
            level: 2,
            name: lang === "en" ? "This worker" : "这位工人",
          });
          await expect(section).toHaveCount(1);
          // 头像在「This worker」区块里：与区块标题同处一个容器（照 #2522）。
          const block = section.locator("..");
          const avatar = block.getByRole("img", {
            name: lang === "en" ? "Worker profile photo" : "工人头像",
          });
          await expect(avatar).toHaveCount(1);
          await expect(avatar).toHaveAttribute(
            "src",
            /^\/photos\/[0-9a-f-]{36}$/,
          );
          if (selfieRef === "") {
            selfieRef = (await avatar.getAttribute("src"))!;
            // 窗口内直接请求头像地址放行（#2515），对照下面的窗口外 404。
            const response = await page.request.get(selfieRef);
            expect(response.status()).toBe(200);
          }
          await expect
            .poll(() =>
              avatar.evaluate(
                (element: HTMLImageElement) => element.naturalWidth,
              ),
            )
            .toBeGreaterThan(0);
          await takeShot(
            testInfo,
            `iv-2647-${device.key}-${lang}-avatar.png`,
            page,
            device.viewport,
            { focus: section, alsoVisible: [avatar] },
          );
        } finally {
          await context.close();
        }
      }
    }

    // 回拨验收时间到 8 天前（不还原：专用单，后续无人依赖这张单的时间）。
    const moved = await pool.query(
      "update assignments set accepted_at = now() - interval '8 days' where id = $1",
      [assignmentId],
    );
    expect(moved.rowCount).toBe(1);
    const context = await browser.newContext({
      viewport: IPHONE_15,
      storageState: requesterState,
    });
    try {
      const page = await context.newPage();
      await page.goto(`/requester/jobs/${job!.id}`);
      await switchLang(page, "en", `/requester/jobs/${job!.id}`);
      const heading = page.getByRole("heading", {
        level: 2,
        name: "This worker",
      });
      await expect(heading).toHaveCount(1);
      await expect(
        heading
          .locator("..")
          .getByRole("img", { name: "Worker profile photo" }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("img", { name: "Worker profile photo" }),
      ).toHaveCount(0);
      const outside = await page.request.get(selfieRef);
      expect(outside.status()).toBe(404);
    } finally {
      await context.close();
    }
  });
});
