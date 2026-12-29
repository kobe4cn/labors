// 发布页字段错误即时清除与送货字段格式提示 e2e（#2424，第三轮 UAT 的反馈）：
// 送货类发单页的提货单号 / 尺寸 / 重量各带「必填 + 格式」提示；提交被拒
// （400）后改某个字段，这个字段的红框和错误文案立即消失，别的字段的错误
// 还在；地址组任一列改动清掉同组四列。
//
// 提交被拒用「非空但非法」的值（送达 postcode 填 abc、重量填 5kg、标题
// 超长 121 字符）：
// e2e 的生产构建没有支付网关，合法值会一路走到发布（503），走不到
// 400 那条路；不带 submitter 的 requestSubmit() 没有 intent，跳过
// 支付开关直接表单校验（写法同 job-photos-scenario）。400 不写库，
// 用种子 requester-1 不留数据。
//
// 号段：共用种子 requester-1（+64210000001）整场只登录一次。字母序紧挨
// 在前面的 requester-payment-refund-scenario 也登录这个号，撞上 60 秒发
// 码限频时等满窗口重试一次（login 在发码阶段就抛错，还没碰浏览器）。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { fullPageScreenshot } from "./support/screenshot";
import { switchLang } from "./support/lang";
import { login } from "./support/login";

const MOBILE = { width: 375, height: 812 };
const SHOTS = "test-results";

// 三个送货字段的格式提示（en 字典，与 app/i18n/en/requester.ts 一致）。
const PICKUP_REFERENCE_HELP_EN =
  "Required. Letters, numbers, spaces and . _ # - only (up to 64).";
const CARGO_SIZE_HELP_EN = "Required. Up to 100 characters.";
const CARGO_WEIGHT_HELP_EN =
  "Required. Whole kilograms, 1–10000 (digits only, e.g. 5).";
// 两个送货错误码共用这条文案（requester.postJob.error.deliveryFieldInvalid）。
const DELIVERY_INVALID_EN = "Enter a valid value for this field.";

const DROPOFF_INPUT_NAMES = [
  "dropoffStreet",
  "dropoffSuburb",
  "dropoffCity",
  "dropoffPostcode",
] as const;

let context: BrowserContext;
let page: Page;

test.beforeAll(async ({ browser }) => {
  context = await browser.newContext({ viewport: MOBILE });
  page = await context.newPage();
});

test.afterAll(async () => {
  await context.close();
});

/** 从 aria-describedby 里取出 `${id}-error`（有 help 时 describedby 还带
 * `-help` 段）；没有错误关联时返回 undefined。 */
async function errorIdOf(name: string): Promise<string | undefined> {
  const input = page.locator(`input[name="${name}"]`);
  // getAttribute 不自动重试：400 回来后页面可能还没重渲染出错误段落
  // （#3301）。先等 aria-describedby 带上 -error——渲染前 weight/title
  // 就已有 -help，只断言属性存在等不到重渲染。
  await expect(input).toHaveAttribute("aria-describedby", /-error$/);
  const describedBy = await input.getAttribute("aria-describedby");
  return describedBy?.split(" ").find((part) => part.endsWith("-error"));
}

test("发单页：送货字段格式提示；提交被拒后修改字段，红框和错误文案立即消失（#2424）", async () => {
  // 一次 e2e 里要填表、提交、改字段，默认 30 秒不够（撞限频重试还要 60 秒）。
  test.setTimeout(180_000);

  try {
    await login(page, "+64210000001", "/");
  } catch {
    await page.waitForTimeout(60_500);
    await login(page, "+64210000001", "/");
  }
  // 本用例断言英文文案；requester-1 的语言可能被别的 spec 切过，走真实的
  // /lang action 切回英文，直接跳到发单页（写法同 main-flow）：先跳回 /
  // 再 goto 会撞上首页的二次跳转（CI 两次 net::ERR_ABORTED）。
  await switchLang(page, "en", "/requester/jobs/new");
  await page.waitForLoadState("networkidle");
  await page
    .locator('select[name="categoryId"]')
    .selectOption("delivery");
  // 选完断言值（#3461）：已等过水合，只补兜底断言——水合若仍把受控
  // select 重置成空，当场红。
  await expect(page.locator('select[name="categoryId"]')).toHaveValue(
    "delivery",
  );

  // ---- 格式提示：三个送货字段各一条「必填 + 格式」，按文案断言且各只有
  // 一条（名称含 Required，必填标记写进 help 前缀——票上的 decided）。----
  for (const help of [
    PICKUP_REFERENCE_HELP_EN,
    CARGO_SIZE_HELP_EN,
    CARGO_WEIGHT_HELP_EN,
  ]) {
    const helpText = page.getByText(help, { exact: true });
    await expect(helpText).toHaveCount(1);
    await expect(helpText).toBeVisible();
  }
  await fullPageScreenshot(page, `${SHOTS}/requester-2424-help-375-en.png`);

  // ---- 填表提交：除标题（超长）、送达 postcode（abc）与重量（5kg）外全部
  // 合法，400 只挂这三个字段。 ----
  // 标题填 121 个字符（超过 MAX_TITLE_LENGTH = 120，输入框没有 maxLength），
  // 让 title 也挂上 tooLong，验证非送货字段的改动同样清错（review 第 1 条）。
  await page.locator('input[name="title"]').fill("T".repeat(121));
  await page
    .locator('textarea[name="description"]')
    .fill("Submit with two invalid delivery fields, then fix them.");
  await page.locator('input[name="addressStreet"]').fill("128 Ponsonby Road");
  await page.locator('input[name="addressSuburb"]').fill("Ponsonby");
  await page.locator('input[name="addressCity"]').fill("Auckland");
  await page.locator('input[name="addressPostcode"]').fill("1062");
  await page.locator('input[name="dropoffStreet"]').fill("1 Queen Street");
  await page.locator('input[name="dropoffSuburb"]').fill("Ponsonby");
  await page.locator('input[name="dropoffCity"]').fill("Auckland");
  await page.locator('input[name="dropoffPostcode"]').fill("abc");
  await page.locator('input[name="pickupReference"]').fill("PM-1");
  await page.locator('input[name="cargoSize"]').fill("2 boxes");
  await page.locator('input[name="cargoWeightKg"]').fill("5kg");
  await page.locator('input[name="price"]').fill("150");
  const submitted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
  );
  await page
    .locator('form:has(input[name="price"])')
    .evaluate((form) => (form as HTMLFormElement).requestSubmit());
  expect((await submitted).status()).toBe(400);
  await page.waitForLoadState("networkidle");

  // ---- 被拒后：标题（超长）、送达 postcode（非法值）与重量（5kg）各有红框
  // 和错误文案；合法的字段保持现状（送达另外三列没有错误）。----
  // 先记下错误段落 id（存在且有 -error 关联），改完字段后按 id 断言段落
  // 消失——否定断言先立存在（#1101）。
  const postcodeErrorId = await errorIdOf("dropoffPostcode");
  expect(postcodeErrorId, "dropoffPostcode 应有错误段落关联").toBeDefined();
  const postcodeInput = page.locator('input[name="dropoffPostcode"]');
  await expect(postcodeInput).toHaveAttribute("aria-invalid", "true");
  const postcodeError = page.locator(`p[id="${postcodeErrorId}"]`);
  await expect(postcodeError).toHaveCount(1);
  await expect(postcodeError).toHaveText(DELIVERY_INVALID_EN);
  const weightErrorId = await errorIdOf("cargoWeightKg");
  expect(weightErrorId, "cargoWeightKg 应有错误段落关联").toBeDefined();
  const weightInput = page.locator('input[name="cargoWeightKg"]');
  await expect(weightInput).toHaveAttribute("aria-invalid", "true");
  const weightError = page.locator(`p[id="${weightErrorId}"]`);
  await expect(weightError).toHaveCount(1);
  await expect(weightError).toHaveText(DELIVERY_INVALID_EN);
  const titleErrorId = await errorIdOf("title");
  expect(titleErrorId, "title 应有错误段落关联").toBeDefined();
  const titleInput = page.locator('input[name="title"]');
  await expect(titleInput).toHaveAttribute("aria-invalid", "true");
  const titleError = page.locator(`p[id="${titleErrorId}"]`);
  await expect(titleError).toHaveCount(1);
  for (const name of ["dropoffStreet", "dropoffSuburb", "dropoffCity"] as const) {
    await expect(
      page.locator(`input[name="${name}"]`),
      `${name} 是合法值，不应有红框`,
    ).not.toHaveAttribute("aria-invalid", "true");
  }

  // ---- 改送达街道：street 这一列的改动清掉整组四列——挂在 postcode
  //（另一列）上的红框与错误文案也消失，重量的错误还在。----
  await page.locator('input[name="dropoffStreet"]').fill("256 Ponsonby Road");
  for (const name of DROPOFF_INPUT_NAMES) {
    await expect(
      page.locator(`input[name="${name}"]`),
      `${name} 的红框应在送达列改动后消失`,
    ).not.toHaveAttribute("aria-invalid", "true");
  }
  await expect(postcodeError).toHaveCount(0);
  await expect(weightInput).toHaveAttribute("aria-invalid", "true");
  await expect(weightError).toHaveCount(1);
  await expect(titleInput).toHaveAttribute("aria-invalid", "true");
  await expect(titleError).toHaveCount(1);

  // ---- 改标题：标题的红框和错误文案消失，重量的错误还在。 ----
  await titleInput.fill("E2E field error clearing");
  await expect(titleInput).not.toHaveAttribute("aria-invalid", "true");
  await expect(titleError).toHaveCount(0);
  await expect(weightInput).toHaveAttribute("aria-invalid", "true");
  await expect(weightError).toHaveCount(1);

  // ---- 改重量为合法值 5：重量错误也消失。 ----
  await page.locator('input[name="cargoWeightKg"]').fill("5");
  await expect(weightInput).not.toHaveAttribute("aria-invalid", "true");
  await expect(page.locator(`p[id="${weightErrorId}"]`)).toHaveCount(0);
  await fullPageScreenshot(
    page,
    `${SHOTS}/requester-2424-cleared-375-en.png`,
  );
});
