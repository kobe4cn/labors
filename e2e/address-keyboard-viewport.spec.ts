// 手机键盘下的地址候选可见性（#2452）：软键盘弹出后可见区域只剩上半屏，
// 候选下拉会落到键盘下面——实现把街道框滚到可视区上方（键盘用 390×450
// 视口近似），焦点留在街道框。取货、送达两组各断言一次并截视口截图；
// 再照 #2443 的 Scenario 从底部 TabBar 的「Post」进发单页，依次看到
// 街道框帮助文案、输入商家名的「没有找到」提示（桩的 BUSINESS_QUERY，
// 上游 ok 但 0 条——别的陌生查询回 503、不显示提示）、可见的候选，
// 选中后四栏回填。
//
// 真机效果（键盘真的顶起 visualViewport）Headless 测不出，这里断言的是
// TabBar 遮挡这条路径：可见底边取 visualViewport 底边与内层 main 底边
// 较小者，450 高下帮助文案把列表推出 main 底边，滚动确实发生。生产构建
// 发单页发不了（无支付网关 503），本文件不点发布。
//
// 号码 24521（发码 60 秒限频，每账号整场只登录一次；e2e 里已占用的号段
// 见各 spec 头注释）。整场共用一个 390×450 的已登录 context/page，
// test.describe.serial 保证顺序。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import {
  BUSINESS_QUERY,
  KEYBOARD_CANDIDATES,
  KEYBOARD_QUERY,
} from "./support/address-candidate";
import { repo } from "./support/db";
import { login } from "./support/login";

// 帮助文案 / 「没有找到」提示的完整英文（与 app/i18n/en/requester.ts
// 对齐，改动文案时这里同步）。
const STREET_HELP_EN =
  "Type the street number and name, e.g. 120 Great South Road, then pick from the list. Business names aren't supported.";
const NO_MATCH_EN =
  "No matching address found. Try a different spelling, or fill in the fields below manually.";

const VIEWPORT = { width: 390, height: 450 };
const ACCOUNT = {
  id: "requester-2452",
  phone: "+64210024521",
  role: "requester",
} as const;
const SCREENSHOT_DIR = "test-results/2452";

/** 第一条候选的盒子要完整落在近似键盘的视口（0–VIEWPORT.height）内。
 *  用 expect.poll 轮询：滚动发生在 React passive effect（paint 之后），
 *  一次性读 box 可能读到滚动前的位置；去掉实现时条件恒 false、poll 超时
 *  变红，不会空过。 */
async function expectFirstOptionInViewport(
  page: Page,
  listboxName: string,
): Promise<void> {
  const options = page
    .getByRole("listbox", { name: listboxName, includeHidden: true })
    .getByRole("option");
  await expect(options).toHaveCount(2);
  const first = options.nth(0);
  await expect(first).toBeVisible();
  await expect
    .poll(async () => {
      const box = await first.boundingBox();
      if (box === null) return false;
      return box.y >= 0 && box.y + box.height <= VIEWPORT.height;
    })
    .toBe(true);
}

let page: Page;
let context: BrowserContext;

test.describe.serial("发单页地址候选在手机键盘视口内可见（#2452）", () => {
  test.beforeAll(async ({ browser }) => {
    // 建号查重再插：超时重跑 beforeAll 会撞 users 主键（写法同
    // mobile-input-zoom）。
    if ((await repo.getUser(ACCOUNT.id)) === undefined) {
      await repo.createUser(ACCOUNT);
    }
    context = await browser.newContext({ viewport: VIEWPORT });
    page = await context.newPage();
    await login(page, ACCOUNT.phone, "/");
  });

  test.afterAll(async () => {
    await context.close();
  });

  // 验收标准 1：390×450 下输入后，第一条候选落在视口内、焦点仍在街道框，
  // 取货、送达各截一张视口截图。
  test("取货、送达输入后第一条候选落在视口内，焦点留在街道框（#2452）", async () => {
    await page.goto("/requester/jobs/new");

    const pickupStreet = page.getByRole("combobox", {
      name: "Street address",
      exact: true,
    });
    await pickupStreet.fill(KEYBOARD_QUERY);
    // fill 的 CDP 聚焦路径下焦点可能没真的落进框里（工具怪癖，见
    // main-flow 键盘用例）：真实点击落焦点，再断言一次。
    await pickupStreet.click();
    await expect(pickupStreet).toBeFocused();
    await expectFirstOptionInViewport(page, "Address suggestions");
    // 视口截图（不是整页）：验收看的就是 450 高里候选是否可见。
    await page.screenshot({ path: `${SCREENSHOT_DIR}/pickup.png` });

    // 前面取货街道候选已出现（客户端组件渲染的），说明已水合，可直接选。
    await page.getByLabel("Category").selectOption("delivery");
    // 兜底：受控 select 若被水合重置，这里当场红。
    const categorySelect = page.getByLabel("Category");
    await expect(categorySelect).toHaveValue("delivery");
    const dropoffStreet = page.getByRole("combobox", {
      name: "Drop-off street address",
    });
    await dropoffStreet.fill(KEYBOARD_QUERY);
    await dropoffStreet.click();
    await expect(dropoffStreet).toBeFocused();
    await expectFirstOptionInViewport(page, "Drop-off suggestions");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/dropoff.png` });
  });

  // 验收标准 3：照 #2443 Scenario 从底部 TabBar 的「Post」入口走到结果。
  test("场景：Post 入口进发单页，帮助文案、商家名「没有找到」、选中候选回填四栏（#2452）", async () => {
    // 390 宽下顶栏 nav 隐藏（lg: 起才显示），入口在底部 TabBar。
    await page.goto("/requester");
    const mobileNav = page.getByRole("navigation", {
      name: "Requester mobile navigation",
    });
    await mobileNav.getByRole("link", { name: "Post" }).click();
    await expect(page).toHaveURL(/\/requester\/jobs\/new$/);

    // 街道框帮助文案（#2450）完整可见。
    await expect(page.getByText(STREET_HELP_EN)).toBeVisible();

    // 输入商家名：streetHelp 写明商家名不支持，桩对 BUSINESS_QUERY 回
    // 上游 ok 但 0 条，街道框下出现「没有找到」。先锁 status 的定位，
    // 不然取货、送达两组各一个时会断错。
    const street = page.getByRole("combobox", {
      name: "Street address",
      exact: true,
    });
    const status = page.locator('p[role="status"]');
    await expect(status).toHaveCount(1);
    await street.fill(BUSINESS_QUERY);
    await expect(status).toHaveText(NO_MATCH_EN);

    // 改输街道地址：候选第一条落在视口内，选中后四栏回填（resolve 异步，
    // toHaveValue 轮询等）。
    await street.fill(KEYBOARD_QUERY);
    await expect(status).toHaveText("");
    await expectFirstOptionInViewport(page, "Address suggestions");
    const first = KEYBOARD_CANDIDATES[0];
    await page
      .getByRole("option", { name: first.label, exact: true })
      .click();
    await expect(street).toHaveValue(first.street);
    await expect(page.getByLabel("Suburb", { exact: true })).toHaveValue(
      first.suburb,
    );
    await expect(page.getByLabel("City", { exact: true })).toHaveValue(
      first.city,
    );
    await expect(page.getByLabel("Postcode", { exact: true })).toHaveValue(
      first.postcode,
    );
  });
});
