// 自动抢单 2e（#1909，#1113 拆 5/5，ADR 0014）：照 #1113 的 Scenario 从
// 入口走到结果的 e2e——Worker 登录 → 底栏「Me」→「我的」页的「Auto-Grab
// Rule」链接进 /worker/me/auto-grab；newcomer 不能启用（原因恰一条、开关
// 禁用），有资格的 Worker（开场把 skilled 门槛临时降到 0，新号 0 完成单、
// 没有评分也达标）勾「Moving」、填最低价格、打开开关保存，看到成功提示并
// 回显；每天上限超平台上限时字段下报错、成功提示不再出现。三种状态各一张
// 390 宽整页截图存 test-results/（先设宽度再登录）。写法照
// operator-auto-grab-config.spec.ts 的 finally 还原与截图命名；默认值与
// 种子 newcomer 的显示已由 main-flow.spec.ts「Worker Auto-Grab Rule 设置页」
// （#1907）覆盖，本票重点是 Scenario 入口与启用。发码有 60 秒限频，两个
// 号码（…195 有资格、…196 newcomer）不与别的文件共用。tier_rules 不进
// truncateAll（run.ts PRESERVED_TABLES）：finally 把开场快照原样写回，
// 不能写回 DEFAULT_TIER_RULES（run.ts 已把 newcomer 并发上限放宽）。
// newcomer 用例必须在改规则的用例之前跑（skilled 降到 0 后所有 Worker 都
// 达标）：serial 保证顺序，前面的用例失败就跳过后面的。
import { expect, test, type Page } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

const ELIGIBLE_PHONE = "+64210000195";
const NEWCOMER_PHONE = "+64210000196";

/** 手机宽视口（#1113 验收标准：390 宽截图）。 */
const MOBILE = { width: 390, height: 844 };

test.describe.configure({ mode: "serial" });

/** #1113 Scenario 的入口：底栏「Me」→「我的」页的「Auto-Grab Rule」链接。 */
async function openAutoGrabRule(page: Page): Promise<void> {
  const tabBar = page.locator('nav[aria-label="Worker main navigation"]');
  await expect(tabBar).toBeVisible();
  await tabBar.getByRole("link", { name: "Me", exact: true }).click();
  await expect(page).toHaveURL("/worker/me");
  const link = page.getByRole("link", { name: "Auto-Grab Rule", exact: true });
  await expect(link).toHaveAttribute("href", "/worker/me/auto-grab");
  await link.click();
  await expect(page).toHaveURL(/\/worker\/me\/auto-grab$/);
}

test(
  "newcomer Worker 从「我的」进入 Auto-Grab Rule：开关禁用且显示原因（#1909）",
  async ({ page }) => {
    await repo.createUser({ phone: NEWCOMER_PHONE, role: "worker" });
    await page.setViewportSize(MOBILE);
    await login(page, NEWCOMER_PHONE, "/");
    await expect(page).toHaveURL("/worker/jobs");
    await openAutoGrabRule(page);

    // newcomer 不能启用：开关禁用且未勾选，原因文案恰一条。
    const enableToggle = page.getByRole("checkbox", {
      name: "Enable Auto-Grab Rule",
      exact: true,
    });
    await expect(enableToggle).toBeDisabled();
    await expect(enableToggle).not.toBeChecked();
    const reason = page.getByText(
      "Newcomers cannot enable Auto-Grab yet: complete Jobs to reach a higher tier first.",
      { exact: true },
    );
    await expect(reason).toHaveCount(1);
    await expect(reason).toBeVisible();

    await fullPageScreenshot(
      page,
      "test-results/auto-grab-rule/not-eligible-390.png",
    );
  },
);

test(
  "有资格的 Worker 启用 Auto-Grab Rule：保存成功回显、超平台上限字段报错（#1909）",
  async ({ page }) => {
    await repo.createUser({ phone: ELIGIBLE_PHONE, role: "worker" });
    // 资格 = 非 newcomer 且 Reliability 不低于门槛（新号 Reliability 是
    // 满分）。把 skilled 的门槛临时降到 0 / 不看平均分：新号没有评分，
    // 只改完成数过不了（均分是 null 比不过 4.0）；senior 仍要 50 单，
    // 不会升到更高档。
    const snapshot = await repo.listTierRules();
    try {
      await repo.saveTierRules(
        snapshot.map((rule) =>
          rule.tier === "skilled"
            ? { ...rule, minCompletedJobs: 0, minAverageRating: null }
            : rule,
        ),
      );
      await page.setViewportSize(MOBILE);
      await login(page, ELIGIBLE_PHONE, "/");
      await expect(page).toHaveURL("/worker/jobs");
      await openAutoGrabRule(page);

      // 有资格：开关可操作，也没有 newcomer 原因文案。
      const enableToggle = page.getByRole("checkbox", {
        name: "Enable Auto-Grab Rule",
        exact: true,
      });
      await expect(enableToggle).toBeEnabled();
      await expect(
        page.getByText(
          "Newcomers cannot enable Auto-Grab yet: complete Jobs to reach a higher tier first.",
          { exact: true },
        ),
      ).toHaveCount(0);

      // 勾「Moving」（无 Credential 门槛的预置 Category）、最低价格 50、
      // 打开开关保存：?saved=1、成功提示、开关选中、最低价格回显。
      const moving = page.getByRole("checkbox", {
        name: "Moving",
        exact: true,
      });
      await expect(moving).toHaveCount(1);
      await moving.check();
      const minPrice = page.getByLabel("Minimum Job price (NZ$)");
      await minPrice.fill("50");
      await enableToggle.check();
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page).toHaveURL(/\/worker\/me\/auto-grab\?saved=1$/);
      const status = page.getByRole("status");
      await expect(status).toHaveCount(1);
      await expect(status).toHaveText("Auto-Grab Rule saved.");
      await expect(enableToggle).toBeChecked();
      await expect(minPrice).toHaveValue("50");
      await fullPageScreenshot(
        page,
        "test-results/auto-grab-rule/saved-390.png",
      );

      // 每天上限填成超平台上限的值再保存：字段下报错（aria-invalid +
      // accessible description），成功提示不再出现，最低价格保留。
      // 判断保存结果不用 URL：400 后仍带 ?saved=1。
      const config = await repo.getAutoGrabConfig();
      const dailyCap = page.getByLabel("Daily auto-grab cap");
      await dailyCap.fill(String(config.dailyCap + 1));
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(dailyCap).toHaveAttribute("aria-invalid", "true");
      await expect(dailyCap).toHaveAccessibleDescription(
        /The daily cap cannot exceed the platform limit\./,
      );
      await expect(dailyCap).toHaveValue(String(config.dailyCap + 1));
      await expect(minPrice).toHaveValue("50");
      await expect(page.getByRole("status")).toHaveCount(0);
      await fullPageScreenshot(
        page,
        "test-results/auto-grab-rule/field-error-390.png",
      );
    } finally {
      // 恢复失败不能把 try 里原本的失败信息顶掉，只记日志不抛。
      try {
        await repo.saveTierRules(snapshot);
      } catch (error) {
        console.error(`恢复 tier_rules 失败：${String(error)}`);
      }
    }
  },
);
