// 「我的可工作时间」场景 e2e（#3164，父议题 #3111 的场景验收）：Worker
// 登录 → 底栏「Me」→「我的」页的「My availability」链接进
// /worker/me/availability → 周一加 08:00–12:00、13:00–17:00，周六加
// 18:00–21:00 → 保存 → 刷新后三段按周一在前原样显示、库里 weekly 正好
// 这三条、unavailableDates 保持原值（空）→ 删掉周一第二段再保存 → 刷新
// 后只剩两段、库里两条。写法照 e2e/auto-grab-rule.spec.ts；发码有 60 秒
// 限频，号码（…321）不与别的文件共用。页面错误文案的显示位置（对应那天
// 下方）与保存不写库由 app/routes/worker.me.availability.test.ts 覆盖。
import { expect, test, type Page } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";

const PHONE = "+64210000321";

/** 手机宽视口（#3111 验收标准：390 宽）。 */
const MOBILE = { width: 390, height: 844 };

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

/** 等页面真正渲染好再断言七天顺序：Monday 第一个 legend、Sunday 最后。 */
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

test(
  "Worker 从「我的」进可工作时间：周一两段加周六一段保存、删周一第二段再保存（#3164）",
  async ({ page }) => {
    const user = await repo.createUser({ phone: PHONE, role: "worker" });
    await page.setViewportSize(MOBILE);
    await login(page, PHONE, "/");
    await expect(page).toHaveURL("/worker/jobs");
    await openAvailability(page);
    await expectDayOrder(page);
    // 未设置：说明写明不设置不限制（说明整句还带时区前缀，用子串匹配）。
    await expect(
      page.getByText("If nothing is set, there is no limit."),
    ).toBeVisible();

    // 周一第一段用页面已有的空行，第二段点「Add a time range」加出来；
    // 周六用空行。一天最多 6 段的上限渲染由单测覆盖。
    const mondayRow0 = page.locator('[data-testid="slot-1-0"]');
    await mondayRow0.getByLabel("Start", { exact: true }).fill("08:00");
    await mondayRow0.getByLabel("End", { exact: true }).fill("12:00");
    const monday = page.locator("fieldset").filter({ hasText: "Monday" });
    await monday
      .getByRole("button", { name: "Add a time range" })
      .click();
    const mondayRow1 = page.locator('[data-testid="slot-1-1"]');
    await mondayRow1.getByLabel("Start", { exact: true }).fill("13:00");
    await mondayRow1.getByLabel("End", { exact: true }).fill("17:00");
    const saturdayRow0 = page.locator('[data-testid="slot-6-0"]');
    await saturdayRow0.getByLabel("Start", { exact: true }).fill("18:00");
    await saturdayRow0.getByLabel("End", { exact: true }).fill("21:00");

    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page).toHaveURL(/\/worker\/me\/availability\?saved=1$/);
    await expect(page.getByRole("status")).toHaveText("Availability saved.");

    // 刷新后三段原样显示（周一排第一、周日排最后），库里 weekly 正好这
    // 三条、unavailableDates 保持原值（本来没设置，是空）。
    await page.reload();
    await expectDayOrder(page);
    const reloadedMondayRow0 = page.locator('[data-testid="slot-1-0"]');
    await expect(
      reloadedMondayRow0.getByLabel("Start", { exact: true }),
    ).toHaveValue("08:00");
    await expect(
      reloadedMondayRow0.getByLabel("End", { exact: true }),
    ).toHaveValue("12:00");
    const reloadedMondayRow1 = page.locator('[data-testid="slot-1-1"]');
    await expect(
      reloadedMondayRow1.getByLabel("Start", { exact: true }),
    ).toHaveValue("13:00");
    await expect(
      reloadedMondayRow1.getByLabel("End", { exact: true }),
    ).toHaveValue("17:00");
    const reloadedSaturdayRow0 = page.locator('[data-testid="slot-6-0"]');
    await expect(
      reloadedSaturdayRow0.getByLabel("Start", { exact: true }),
    ).toHaveValue("18:00");
    await expect(
      reloadedSaturdayRow0.getByLabel("End", { exact: true }),
    ).toHaveValue("21:00");
    // 周日（最后一天）没存过：仍是空行。
    await expect(
      page
        .locator('[data-testid="slot-0-0"]')
        .getByLabel("Start", { exact: true }),
    ).toHaveValue("");
    const availability = await repo.getWorkerAvailability(user.id);
    expect(availability?.weekly).toEqual([
      { day: 1, start: "08:00", end: "12:00" },
      { day: 1, start: "13:00", end: "17:00" },
      { day: 6, start: "18:00", end: "21:00" },
    ]);
    expect(availability?.unavailableDates).toEqual([]);

    // 删掉周一第二段再保存：刷新后周一只剩 08:00–12:00，库里两条。
    await reloadedMondayRow1
      .getByRole("button", { name: "Remove", exact: true })
      .click();
    // 这次保存后 URL 不变（本来就是 ?saved=1），toHaveURL 会立刻空过——
    // 先等 POST 响应（action 已写完库）再刷新，避免 reload 截断在途保存。
    const saveResponse = page.waitForResponse(
      (resp) =>
        resp.request().method() === "POST" &&
        resp.url().includes("/worker/me/availability"),
    );
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await saveResponse;
    await page.reload();
    await expectDayOrder(page);
    await expect(
      page
        .locator('[data-testid="slot-1-0"]')
        .getByLabel("Start", { exact: true }),
    ).toHaveValue("08:00");
    // 周一只剩一段：第二行的输入框不再渲染（只有没时段的天才补一行空行）。
    await expect(page.locator('[data-testid="slot-1-1"]')).toHaveCount(0);
    const afterRemove = await repo.getWorkerAvailability(user.id);
    expect(afterRemove?.weekly).toEqual([
      { day: 1, start: "08:00", end: "12:00" },
      { day: 6, start: "18:00", end: "21:00" },
    ]);
    expect(afterRemove?.unavailableDates).toEqual([]);

    // 校验失败（Browser check 最后一步）：周一填 13:00–12:00 保存 → 周一
    // 那张卡片里出现「开始须早于结束」的错误，库里不变，刷新后仍是上一
    // 次保存的时段。
    const mondayRow = page.locator('[data-testid="slot-1-0"]');
    await mondayRow.getByLabel("Start", { exact: true }).fill("13:00");
    await mondayRow.getByLabel("End", { exact: true }).fill("12:00");
    const invalidResponse = page.waitForResponse(
      (resp) =>
        resp.request().method() === "POST" &&
        resp.url().includes("/worker/me/availability"),
    );
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect((await invalidResponse).status()).toBe(400);
    await expect(
      page
        .locator("fieldset")
        .filter({ hasText: "Monday" })
        .getByText("The start time must be earlier than the end time."),
    ).toBeVisible();
    await expect(page.getByRole("status")).toHaveCount(0);
    expect((await repo.getWorkerAvailability(user.id))?.weekly).toEqual(
      afterRemove?.weekly,
    );
    await page.reload();
    await expectDayOrder(page);
    await expect(
      page
        .locator('[data-testid="slot-1-0"]')
        .getByLabel("Start", { exact: true }),
    ).toHaveValue("08:00");
    await expect(
      page
        .locator('[data-testid="slot-1-0"]')
        .getByLabel("End", { exact: true }),
    ).toHaveValue("12:00");
  },
);
