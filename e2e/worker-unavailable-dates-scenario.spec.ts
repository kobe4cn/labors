// 「我的可工作时间」临时不可用日期场景 e2e（#3112，父议题 #3111 的场景
// 验收）：Worker 登录 → 先存一条每周时段 → 从「我的」页进
// /worker/me/availability → 加下周六、下周三（NZ 当天日期动态算，真时
// 钟）→ 列表按日期升序两条 → 刷新仍在 → 删周三只剩周六 → 每次加删后查
// 库断言 weekly 前后相同。写法照 e2e/worker-availability-scenario.spec.ts；
// 发码有 60 秒限频，号码（…323）不与别的文件共用。校验失败 400 不写库、
// 过期日期在下次保存时被删、权限门禁由
// app/routes/worker.me.availability.test.ts 覆盖。
import { expect, test, type Page } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";

const PHONE = "+64210000323";

/** 手机宽视口（同 #3111 的 390 宽）。 */
const MOBILE = { width: 390, height: 844 };

/** 今天的 Pacific/Auckland 本地日（YYYY-MM-DD，localDayKey 同口径）。 */
function nzToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Pacific/Auckland",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** YYYY-MM-DD 加 N 天（UTC 日期算术，无夏令时进位问题）。 */
function addDays(dayKey: string, days: number): string {
  const [year, month, day] = dayKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days))
    .toISOString()
    .slice(0, 10);
}

/** 本地日 → 下一个星期几（0=周日…6=周六）：当天就是该几时取下周的同几。 */
function nextDow(dayKey: string, dow: number): string {
  const [year, month, day] = dayKey.split("-").map(Number);
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const diff = (dow - dayOfWeek + 7) % 7;
  return addDays(dayKey, diff === 0 ? 7 : diff);
}

test.describe.configure({ mode: "serial" });

/** #3111 Scenario 的入口：底栏「Me」→「我的」页的「My availability」链接。 */
async function openAvailability(page: Page): Promise<void> {
  const tabBar = page.locator('nav[aria-label="Worker main navigation"]');
  await expect(tabBar).toBeVisible();
  await tabBar.getByRole("link", { name: "Me", exact: true }).click();
  await expect(page).toHaveURL("/worker/me");
  const link = page.getByRole("link", { name: "My availability", exact: true });
  await expect(link).toHaveAttribute("href", "/worker/me/availability");
  await link.click();
  await expect(page).toHaveURL(/\/worker\/me\/availability$/);
}

/** 等页面真正渲染好再断言七天顺序（新卡片不用 fieldset/legend，不打乱）。 */
async function expectDayOrder(page: Page): Promise<void> {
  await expect(
    page.getByRole("heading", { name: "My availability", exact: true }),
  ).toBeVisible();
  const dayNames = await page.locator("fieldset legend").allTextContents();
  expect(dayNames).toEqual([
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
  ]);
}

/** 不可用日期列表（按 data-testid 前缀找行，避开每周时段的 Remove）。 */
function unavailableItems(page: Page) {
  return page.locator('li[data-testid^="unavailable-"]');
}

test(
  "Worker 加临时不可用日期：升序显示、刷新仍在、删一条、weekly 不变（#3112）",
  async ({ page }) => {
    const user = await repo.createUser({ phone: PHONE, role: "worker" });
    const sat = nextDow(nzToday(), 6); // 下周六
    const wed = nextDow(nzToday(), 3); // 下周三
    expect(sat).not.toBe(wed);
    const [first, second] = [sat, wed].sort();

    await page.setViewportSize(MOBILE);
    await login(page, PHONE, "/");
    await expect(page).toHaveURL("/worker/jobs");
    await openAvailability(page);
    await expectDayOrder(page);

    // 先存一条每周时段（周一 08:00–12:00），后面的加删都不能动它。
    const mondayRow = page.locator('[data-testid="slot-1-0"]');
    await mondayRow.getByLabel("Start", { exact: true }).fill("08:00");
    await mondayRow.getByLabel("End", { exact: true }).fill("12:00");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page).toHaveURL(/\/worker\/me\/availability\?saved=1$/);
    await expect(page.getByRole("status")).toHaveText("Availability saved.");
    await page.reload();
    await expectDayOrder(page);

    // 未加过：卡片标题 + 空列表说明。
    await expect(
      page.getByRole("heading", { name: "Days I'm unavailable" }),
    ).toBeVisible();
    await expect(
      page.getByText("No unavailable days yet", { exact: false }),
    ).toBeVisible();

    // 加下周六、下周三：URL 本来就是 ?saved=1，redirect 后不变（toHaveURL
    // 会空过）——先等 POST 响应（action 已写完库）再刷新，避免 reload
    // 截断在途保存（写法同 e2e/worker-availability-scenario.spec.ts）。
    for (const day of [sat, wed]) {
      await page.getByLabel("Date", { exact: true }).fill(day);
      const addResponse = page.waitForResponse(
        (resp) =>
          resp.request().method() === "POST" &&
          resp.url().includes("/worker/me/availability"),
      );
      await page.getByRole("button", { name: "Add", exact: true }).click();
      await addResponse;
      await page.reload();
      await expectDayOrder(page);
    }

    // 两条按日期升序（先到的日期在前），每行带星期与删除按钮。
    const items = unavailableItems(page);
    await expect(items).toHaveCount(2);
    expect(await items.nth(0).getAttribute("data-testid")).toBe(
      `unavailable-${first}`,
    );
    expect(await items.nth(1).getAttribute("data-testid")).toBe(
      `unavailable-${second}`,
    );
    await expect(items.getByRole("button", { name: "Remove", exact: true }))
      .toHaveCount(2);

    // 刷新后仍在、顺序不变。
    await page.reload();
    await expectDayOrder(page);
    await expect(unavailableItems(page)).toHaveCount(2);
    expect(
      await unavailableItems(page).nth(0).getAttribute("data-testid"),
    ).toBe(`unavailable-${first}`);

    // 加完查库：weekly 还是那一条，unavailableDates 正好两条。
    const afterAdd = await repo.getWorkerAvailability(user.id);
    expect(afterAdd?.weekly).toEqual([
      { day: 1, start: "08:00", end: "12:00" },
    ]);
    expect(afterAdd?.unavailableDates).toEqual([first, second]);

    // 删掉周三：URL 已是 ?saved=1，先等 POST 响应（action 已写完库）再刷新。
    const wedItem = page.locator(`li[data-testid="unavailable-${wed}"]`);
    const removeResponse = page.waitForResponse(
      (resp) =>
        resp.request().method() === "POST" &&
        resp.url().includes("/worker/me/availability"),
    );
    await wedItem.getByRole("button", { name: "Remove", exact: true }).click();
    await removeResponse;
    await page.reload();
    await expectDayOrder(page);
    await expect(unavailableItems(page)).toHaveCount(1);
    expect(
      await unavailableItems(page).nth(0).getAttribute("data-testid"),
    ).toBe(`unavailable-${sat}`);

    // 删完查库：weekly 仍原样，unavailableDates 只剩周六。
    const afterRemove = await repo.getWorkerAvailability(user.id);
    expect(afterRemove?.weekly).toEqual([
      { day: 1, start: "08:00", end: "12:00" },
    ]);
    expect(afterRemove?.unavailableDates).toEqual([sat]);

    // 校验失败（昨天）：卡片内出现错误文案，库里不变。
    const yesterday = addDays(nzToday(), -1);
    await page.getByLabel("Date", { exact: true }).fill(yesterday);
    const invalidResponse = page.waitForResponse(
      (resp) =>
        resp.request().method() === "POST" &&
        resp.url().includes("/worker/me/availability"),
    );
    await page.getByRole("button", { name: "Add", exact: true }).click();
    expect((await invalidResponse).status()).toBe(400);
    await expect(
      page.getByText("That date has already passed", { exact: false }),
    ).toBeVisible();
    expect((await repo.getWorkerAvailability(user.id))?.unavailableDates).toEqual(
      [sat],
    );
  },
);
