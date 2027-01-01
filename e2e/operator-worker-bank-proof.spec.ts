// Operator Worker 详情页的银行账户卡片与工作权利证明文件（#2825，UAT R4
// Q2 1/2）：造两个 Worker——一个有银行账户（只存掩码）+ 未删的证明图，
// 一个没填银行账户 + 证明已删。Operator（general）从 /operator/workers
// 点进详情：银行卡片显示户名 / 掩码 / 更新时间，整页不出现完整账号与其中
// 间段（ADR 0015：完整账号只在财务 Payout 页面）；身份核验区块显示证明
// <img>（src 是 /photos/<ref>），Operator 请求该图 200，Requester 用同一
// URL 请求 404（与证件照同一套访问控制：只有 Operator 能打开）；空
// Worker 显示「未填写银行账户」与「工作权利证明已删除」。
// 有账户的 Worker 另造一有效一过期两条 Credential（#2827，UAT R4 Q2
// 2/2）：「资质」区块恰好两行，状态徽章 en「Verified / Expired」、
// zh-CN「已核验 / 已过期」，整页不含执照号；空 Worker 显示「尚未提交
// Credential」。
//
// 截图（#2825 验收标准）：有账户 Worker 的详情页 iPhone 15（393×852）截
// en、Pixel 8（412×915）截 zh-CN，整页（fullPageScreenshot，写法照
// #2650 / #2820），断言宽等于机型视口宽——整页图不比视口宽就是没有横向
// 溢出；再断言证明图的 boundingBox 宽不超过身份区块卡片宽（size-40 +
// object-contain 的图不撑破布局）。
//
// 单点行为（loader 契约、掩码口径、ref 形状与「已删除」判定、文案按元
// 素）由 operator.workers.$id.test.ts 覆盖，这里只串场景。
//
// 造数不走 UI：核验记录照 app/db/seed-identity.ts 的 ensureSeedVerified
// 直写（submit + review + markIdPhotoDeleted），review 要的法定姓名 /
// 证件号码密文用形状对齐的假密文（不 import seed-identity 的私有常量，
// 写法同那条注释的说明）；证明图用 zlib 现生成的彩色 PNG 放进 S3 桩
//（e2ePhotoStore，写法照 operator-worker-identity-hold 的照片夹具）。
//
// 账号（号段 +6421000283xx，不与别的文件共用）整场各登录一次：发码有
// 60 秒限频，too_soon 等出窗口重试（复用 e2e/support/login.ts 的
// loginSoon）；换 context 用 storageState。
import crypto from "node:crypto";
import { deflateSync } from "node:zlib";

import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type TestInfo,
} from "@playwright/test";

import { pgSeedIdentity } from "../app/db/seed-identity";

import { e2ePhotoStore, pool, rawRepo } from "./support/db";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { loginSoon } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";
import { isoDateYearsAhead } from "./support/dates";

/** 本文件专用账号（新号段，避开既有场景的号段）。 */
const WORKER_ID = "worker-2825";
const WORKER_PHONE = "+642100028301";
const WORKER_NAME = "Bank Target 2825";
const EMPTY_WORKER_ID = "worker-2825-empty";
const EMPTY_WORKER_PHONE = "+642100028302";
const EMPTY_WORKER_NAME = "No Bank 2825";
const REQUESTER_ID = "requester-2825";
const REQUESTER_PHONE = "+642100028303";
const OPERATOR_ID = "operator-2825";
const OPERATOR_PHONE = "+642100028304";

/** 银行账户造数：完整号一眼是假的；中间段「7712584」不出现在掩码里，
 * 否定断言（整页没有完整号 / 中间段）才不空过。 */
const ACCOUNT_NAME = "E2E Bank 2825";
const ACCOUNT_NUMBER = "01-0084-7712584-026";
const ACCOUNT_MASKED = "01-••••-•••••84-26";

/** Credential 造数的执照号（#2827）：页面只显示类型名、状态、到期日，
 * 执照号不该出现——否定断言整页不含这两个串。 */
const CREDENTIAL_LICENCE_VALID = "LIC-2827-VALID";
const CREDENTIAL_LICENCE_EXPIRED = "LIC-2827-EXPIRED";

/**
 * 已删证明 Worker 的证明 ref：UUID 形状合法（行会渲染成「已删除」），
 * 但不往照片存储放对象——已删的图从不发起请求，放不放都读不到。
 */
const EMPTY_PROOF_REF = "3f2b1c9a-7d4e-4c8a-9b1f-2a3d4e5f6a7b";

// review 要的两项假密文（不是真实姓名 / 证件号码）：形状对齐
// bank-account-crypto 的 `v<版本>:<iv>:<tag>:<data>`（#2531 起 review 缺
// 形状会拒）。app/db/seed-identity.ts 的 SEED_*_ENC 是私有常量，这里按
// 同一理由（测试造数、非真实个人信息）抄同样的字面值。
const LEGAL_NAME_ENC =
  "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:U2VlZExlZ2FsTmFtZUNpcGhlcnRleHQ=";
const ID_NUMBER_ENC =
  "v2:CCCCCCCCCCCCCCCC:DDDDDDDDDDDDDDDDDDDDDD==:U2VlZElkTnVtYmVyQ2lwaGVydGV4dA==";

/** 证件有效期（写法照 operator-worker-identity-hold：三年后的 6 月 30 日）。 */
const EXPIRES_ON = isoDateYearsAhead(3, "06-30");

const DETAIL_PATH = `/operator/workers/${WORKER_ID}`;
const EMPTY_DETAIL_PATH = `/operator/workers/${EMPTY_WORKER_ID}`;

/** 票面指定的两台手机（写法同 operator-worker-reliability）。 */
const IPHONE_15: Viewport = { width: 393, height: 852 };
const PIXEL_8: Viewport = { width: 412, height: 915 };

type Viewport = { width: number; height: number };

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

// ---- 照片夹具：zlib 现生成的「有内容」PNG（写法照
// operator-worker-identity-hold.spec.ts，1×1 灰图看不出照片真的显示了）----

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

/** 工作权利证明：绿色系（teal→emerald），与证件照 / 自拍的冷暖色区分。 */
const PROOF = {
  name: "work-rights-proof.png",
  mimeType: "image/png",
  buffer: renderPhoto([15, 118, 110], [167, 243, 208]),
} as const;

// ---- 造数与登录辅助 ----

/** 建号先按手机号查重（写法同 operator-worker-reliability 的 ensureUser）。
 * 全走 rawRepo：Worker 的核验记录由本文件自己造（带证明 ref），不让
 * support/db.ts 的自动核验先插一条种子记录。 */
async function ensureUser(input: {
  id?: string;
  phone: string;
  role: "worker" | "requester" | "operator";
  displayName?: string;
  operatorPermission?: "general" | "finance";
}): Promise<void> {
  const existing = await rawRepo.getUserByPhone(input.phone);
  if (existing !== undefined) {
    return;
  }
  await rawRepo.createUser(input);
}

/**
 * 造一条 verified 且带证明 ref 的核验记录（写法照 app/db/seed-identity.ts
 * 的 ensureSeedVerified）：证明 ref 是真实放进了 S3 桩的图（要删的 Worker
 * 只给合法形状的 ref，见 EMPTY_PROOF_REF）；证件照 / 自拍用非 UUID 占位
 *（同 seed 的理由：UUID 形状会被访问控制当真实照片去取）。删证明走
 * Store 端口的 markWorkRightsProofDeleted（与保留期调度同一个接口）。
 */
async function seedVerifiedWithProof(input: {
  workerId: string;
  workRightsProofRef: string;
  deleteProof: boolean;
}): Promise<void> {
  const { store, markIdPhotoDeleted } = pgSeedIdentity(pool);
  const id = crypto.randomUUID();
  const now = new Date();
  const submission: Parameters<typeof store.submit>[0] = {
    id,
    workerId: input.workerId,
    documentType: "nz_driver_licence",
    expiresOn: EXPIRES_ON,
    idPhotoRef: `seed-id-photo-${input.workerId}`,
    selfieRef: `seed-selfie-${input.workerId}`,
    submittedAt: now,
    workRightsType: "citizen",
  };
  submission.workRightsProofRef = input.workRightsProofRef;
  const submitted = await store.submit(submission);
  if (!submitted.ok) {
    throw new Error(
      `seed 核验记录提交失败：worker=${input.workerId} error=${submitted.error}`,
    );
  }
  const reviewed = await store.review(id, {
    verified: true,
    reviewerId: OPERATOR_ID,
    at: now,
    legalNameEnc: LEGAL_NAME_ENC,
    idNumberEnc: ID_NUMBER_ENC,
  });
  if (!reviewed.ok) {
    throw new Error(
      `seed 核验审核失败：worker=${input.workerId} error=${reviewed.error}`,
    );
  }
  if (input.deleteProof) {
    await store.markWorkRightsProofDeleted(id, now);
  }
  // 证件照占位 ref 置已删（同 seed：占位照片指向不存在的对象）。
  await markIdPhotoDeleted(id, now);
}

/** 每个账号整场只登录一次：登录后存 storageState 给后面的 context 用。 */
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

/** 身份核验区块（Card：h2 标题往上两级到卡片根，写法照
    operator-worker-reliability 的 reliabilitySection）。 */
function identitySection(page: Page) {
  return page
    .getByRole("heading", {
      level: 2,
      name: "Identity verification",
      exact: true,
    })
    .locator("../..");
}

/** 整页截图存 test-results，断言宽是机型视口宽（横向不溢出，写法照
    operator-worker-reliability 的 takeShot）。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
): Promise<void> {
  const file = testInfo.outputPath(name);
  await fullPageScreenshot(page, file);
  const size = await pngSize(file);
  expect(size.width, name).toBe(viewport.width);
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

let proofRef: string;
let operatorState: StorageState;
let requesterState: StorageState;

test.describe.serial("Operator Worker 详情页银行账户与工作权利证明", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    await ensureUser({
      id: WORKER_ID,
      phone: WORKER_PHONE,
      role: "worker",
      displayName: WORKER_NAME,
    });
    await ensureUser({
      id: EMPTY_WORKER_ID,
      phone: EMPTY_WORKER_PHONE,
      role: "worker",
      displayName: EMPTY_WORKER_NAME,
    });
    await ensureUser({
      id: REQUESTER_ID,
      phone: REQUESTER_PHONE,
      role: "requester",
    });
    await ensureUser({
      id: OPERATOR_ID,
      phone: OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });

    // 证明图放进 S3 桩（与服务端同一个 bucket，服务端读得到）。
    proofRef = await e2ePhotoStore().put(PROOF.buffer, PROOF.mimeType);
    // 银行账户走 Repository 端口（完整号进库只存掩码，loader 读掩码）。
    await rawRepo.saveWorkerBankAccount(
      {
        userId: WORKER_ID,
        accountName: ACCOUNT_NAME,
        accountNumber: ACCOUNT_NUMBER,
      },
      new Date(),
    );
    // Credential 区块（#2827，UAT R4 Q2 2/2）造数：一条有效（一年后到期，
    // 30 天提醒窗口外）、一条已过期。执照号故意可识别，断言整页不显示；
    // 证书照片照 submitE2eCredential 的写法放 S3 桩（本页不显示照片，
    // ref 形状合法即可被 /photos 访问控制接管）。worker_credentials 每
    // 轮开跑被 TRUNCATE（见 support/flow.ts 的说明），固定 id 不撞行。
    await rawRepo.createWorkerCredential({
      id: "cred-e2e-2827-valid",
      workerId: WORKER_ID,
      typeId: "electrician",
      licenceNumber: CREDENTIAL_LICENCE_VALID,
      photoRef: await e2ePhotoStore().put(PROOF.buffer, PROOF.mimeType),
      status: "verified",
      expiresAt: new Date(Date.now() + 365 * 24 * 3600_000),
      submittedAt: new Date(),
    });
    await rawRepo.createWorkerCredential({
      id: "cred-e2e-2827-expired",
      workerId: WORKER_ID,
      typeId: "plumber",
      licenceNumber: CREDENTIAL_LICENCE_EXPIRED,
      photoRef: await e2ePhotoStore().put(PROOF.buffer, PROOF.mimeType),
      status: "verified",
      expiresAt: new Date(Date.now() - 24 * 3600_000),
      submittedAt: new Date(),
    });
    await seedVerifiedWithProof({
      workerId: WORKER_ID,
      workRightsProofRef: proofRef,
      deleteProof: false,
    });
    await seedVerifiedWithProof({
      workerId: EMPTY_WORKER_ID,
      workRightsProofRef: EMPTY_PROOF_REF,
      deleteProof: true,
    });

    operatorState = await loginAndSaveState(
      browser,
      OPERATOR_PHONE,
      "/operator/workers",
    );
    requesterState = await loginAndSaveState(
      browser,
      REQUESTER_PHONE,
      "/requester/jobs",
    );
  });

  // 场景上半场（验收标准 1、2、4）：银行卡片（户名 / 掩码 / 更新时间，
  // 整页没有完整号）、证明图可见且 Operator 能打开、图不撑破卡片；iPhone
  // 15 截 en、Pixel 8 截 zh-CN。Requester 请求同一图 URL 是 404（验收
  // 标准 3：与证件照同一套访问控制）。
  test("Operator 看到银行卡片与证明图，Requester 请求图片 404（中英截图）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    const context = await browser.newContext({
      viewport: IPHONE_15,
      storageState: operatorState,
    });
    try {
      const page = await context.newPage();
      await page.goto(DETAIL_PATH);
      // 语言存进 users.lang、跨用例生效：先显式钉回 en 再断言 en。
      await switchLang(page, "en", DETAIL_PATH);

      // 银行卡片：户名 / 掩码 / 更新时间各一处；整页没有完整号与中间段。
      const bankNumber = page.getByTestId("operator-worker-bank-account-number");
      await expect(bankNumber).toHaveCount(1);
      await expect(bankNumber).toHaveText(ACCOUNT_MASKED);
      await expect(
        page.getByTestId("operator-worker-bank-account-name"),
      ).toHaveText(ACCOUNT_NAME);
      const updatedAt = page.getByTestId("operator-worker-bank-account-updated-at");
      await expect(updatedAt).toHaveCount(1);
      await expect(updatedAt).toContainText(/\d/);
      const body = page.locator("body");
      await expect(body).not.toContainText(ACCOUNT_NUMBER);
      await expect(body).not.toContainText("7712584");

      // 证明图在身份区块里：src 指向 /photos/<ref>，Operator 能打开（200，
      // PNG）。
      const img = page.getByTestId("operator-worker-identity-work-rights-proof");
      await expect(img).toHaveCount(1);
      await expect(img).toHaveAttribute("src", `/photos/${proofRef}`);
      const proofResponse = await page.request.get(`/photos/${proofRef}`);
      expect(proofResponse.status()).toBe(200);
      expect(proofResponse.headers()["content-type"]).toBe("image/png");

      // 图片宽度不超过身份区块卡片宽（size-40 + object-contain 不撑破布局）。
      const imgBox = await img.boundingBox();
      const cardBox = await identitySection(page).boundingBox();
      expect(imgBox, "证明图没有渲染出尺寸").not.toBeNull();
      expect(cardBox, "身份区块没有渲染出尺寸").not.toBeNull();
      expect(
        imgBox!.width,
        "证明图比身份区块卡片还宽（撑破了布局）",
      ).toBeLessThanOrEqual(cardBox!.width);

      // Credential 区块（#2827）：恰好两行——有效电工（Verified 徽章）与
      // 已过期水管工（Expired 徽章），行内执照号不显示；先断言行存在
      //（目标唯一），否定断言整页不含执照号才不空过。
      const validRow = page.getByRole("row", { name: /Licensed Electrician/ });
      await expect(validRow).toHaveCount(1);
      await expect(validRow).toContainText("Verified");
      const expiredRow = page.getByRole("row", { name: /Licensed Plumber/ });
      await expect(expiredRow).toHaveCount(1);
      await expect(expiredRow).toContainText("Expired");
      await expect(
        page.getByTestId("operator-worker-credential-state-valid"),
      ).toHaveCount(1);
      await expect(
        page.getByTestId("operator-worker-credential-state-expired"),
      ).toHaveCount(1);
      await expect(body).not.toContainText(CREDENTIAL_LICENCE_VALID);
      await expect(body).not.toContainText(CREDENTIAL_LICENCE_EXPIRED);

      await takeShot(testInfo, "2825-bank-proof-iphone15-en.png", page, IPHONE_15);

      // 切中文 + 换 Pixel 8 视口：卡片文案是中文、掩码不变、证明图还在。
      await switchLang(page, "zh-CN", DETAIL_PATH);
      await page.setViewportSize(PIXEL_8);
      await page.goto(DETAIL_PATH);
      await expect(
        page.getByTestId("operator-worker-bank-account-name"),
      ).toHaveText(ACCOUNT_NAME);
      await expect(bankNumber).toHaveText(ACCOUNT_MASKED);
      await expect(
        page.getByTestId("operator-worker-identity-work-rights-proof"),
      ).toHaveCount(1);
      await expect(body).not.toContainText(ACCOUNT_NUMBER);
      // Credential 区块（#2827）：中文状态徽章与类型名（截进 Pixel 8 图）。
      const zhValidRow = page.getByRole("row", { name: /持牌电工/ });
      await expect(zhValidRow).toHaveCount(1);
      await expect(zhValidRow).toContainText("已核验");
      const zhExpiredRow = page.getByRole("row", { name: /持牌水管工/ });
      await expect(zhExpiredRow).toHaveCount(1);
      await expect(zhExpiredRow).toContainText("已过期");
      await expect(body).not.toContainText(CREDENTIAL_LICENCE_VALID);
      await takeShot(testInfo, "2825-bank-proof-pixel8-zh-CN.png", page, PIXEL_8);
    } finally {
      await context.close();
    }

    // Requester 用同一 URL 请求证明图：404（访问控制对所有非 Operator
    // 一视同仁，上传者本人也不例外）。
    const requesterContext = await browser.newContext({
      viewport: IPHONE_15,
      storageState: requesterState,
    });
    try {
      const requesterPage = await requesterContext.newPage();
      const response = await requesterPage.request.get(`/photos/${proofRef}`);
      expect(response.status()).toBe(404);
    } finally {
      await requesterContext.close();
    }
  });

  // 场景下半场（验收标准 2 的空侧）：没填银行账户显示「未填写银行账户」
  //（en：No bank account on file），没有账号行；证明已删显示「已删除」，
  // 没有证明 <img>。
  test("没填银行账户、证明已删的 Worker：空文案与已删除（中英）", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const context = await browser.newContext({
      viewport: IPHONE_15,
      storageState: operatorState,
    });
    try {
      const page = await context.newPage();
      await page.goto(EMPTY_DETAIL_PATH);
      await switchLang(page, "en", EMPTY_DETAIL_PATH);

      await expect(
        page.getByTestId("operator-worker-bank-account-empty"),
      ).toHaveText("No bank account on file");
      await expect(page.getByTestId("operator-worker-bank-account")).toHaveCount(0);
      await expect(
        page.getByTestId("operator-worker-identity-work-rights-proof-deleted"),
      ).toHaveText("Work rights proof deleted");
      await expect(
        page.getByTestId("operator-worker-identity-work-rights-proof"),
      ).toHaveCount(0);

      // Credential 区块（#2827）：没有任何 Credential 时显示空状态文案，
      // 状态徽章一个都不出现。
      await expect(
        page.getByTestId("operator-worker-credentials-empty"),
      ).toHaveText("No credentials submitted yet.");
      await expect(
        page.getByTestId("operator-worker-credential-state-valid"),
      ).toHaveCount(0);

      // 中文：同一套 testid，文案换中文。
      await switchLang(page, "zh-CN", EMPTY_DETAIL_PATH);
      await expect(
        page.getByTestId("operator-worker-bank-account-empty"),
      ).toHaveText("未填写银行账户");
      await expect(
        page.getByTestId("operator-worker-identity-work-rights-proof-deleted"),
      ).toHaveText("工作权利证明已删除");
      await expect(
        page.getByTestId("operator-worker-credentials-empty"),
      ).toHaveText("尚未提交 Credential");
    } finally {
      await context.close();
    }
  });
});
