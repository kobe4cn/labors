// 主链路 e2e 场景（#194，1/3）：跑在生产构建 + 临时库上，由 npm run e2e
// （e2e/run.ts）编排。serial：步骤之间共享同一个临时库与登录态，必须按
// 顺序走。本票只放第一步「Requester 登录」，发布 Job、Grab 等由子票补。
import { expect, test } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { repo } from "./support/db";
import { login } from "./support/login";

const presetPlumbing = PRESET_CATEGORIES.find((c) => c.id === "plumbing");
if (!presetPlumbing) {
  throw new Error("PRESET_CATEGORIES 里没有 plumbing");
}
const plumbing = presetPlumbing;

test.describe.serial("主链路", () => {
  test("Requester 登录：未登录跳登录页，登录后看到「我的工单」空状态", async ({
    page,
  }) => {
    // 未登录：requireRole 跳 /login?redirectTo=%2Frequester%2Fjobs。
    await page.goto("/requester/jobs");
    await expect(page).toHaveURL(/\/login\?redirectTo=%2Frequester%2Fjobs$/);

    await login(page, "+64210000001", "/requester/jobs");

    await expect(page).toHaveURL(/\/requester\/jobs$/);
    await expect(page.getByRole("heading", { name: "My jobs" })).toBeVisible();
    await expect(page.getByText("No jobs yet")).toBeVisible();
  });

  // 运营后台编辑 Category 参数（#180，票面 Browser check）：普通运营
  // operator-2 打开 Category 列表 → 进 Plumbing 编辑页 → 改 Call-out Fee
  // 保存 → 列表显示新值；再提交负数 → 留在编辑页、字段下报错、值回填、
  // 不写库。
  //
  // 数据隔离：本步会把 Plumbing 的 Call-out Fee 改成 NZ$90.00，而 Plumbing
  // 是主链路其他步骤（发布 Job 等）可能依赖的预置 Category；复用库模式
  // （E2E_REUSE_DB=1）下 categories 表还不会被清空。所以开场把 Plumbing
  // 重置成迁移预置值（保证初始值是 80.00），收场（finally）再恢复，不把
  // 改动漏给后面的步骤或下一次运行。
  test("Operator 编辑 Category：改 Plumbing 的 Call-out Fee，合法值保存、负数被挡", async ({
    page,
  }) => {
    await repo.saveCategory(plumbing);
    try {
      await login(page, "+64210000005", "/operator/categories");

      const plumbingRow = page.getByRole("row", { name: /Plumbing/ });
      const editLink = plumbingRow.getByRole("link", { name: "Edit" });
      await expect(editLink).toHaveAttribute(
        "href",
        "/operator/categories/plumbing",
      );

      // 进编辑页：初始值是预置的 NZ$80.00。
      await editLink.click();
      await expect(page).toHaveURL(/\/operator\/categories\/plumbing$/);
      const callOutFee = page.getByLabel("Call-out Fee");
      await expect(callOutFee).toHaveValue("80.00");

      // 改成 90 保存：跳回列表，Plumbing 行显示 NZ$90.00。
      await callOutFee.fill("90");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page).toHaveURL(/\/operator\/categories$/);
      await expect(
        plumbingRow.getByRole("cell", { name: "NZ$90.00", exact: true }),
      ).toBeVisible();

      // 再进编辑页填负数：留在编辑页，字段下报错，输入框回填 -5。
      await plumbingRow.getByRole("link", { name: "Edit" }).click();
      await expect(page).toHaveURL(/\/operator\/categories\/plumbing$/);
      await expect(callOutFee).toHaveValue("90.00");
      await callOutFee.fill("-5");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page.getByText("Enter a valid value.")).toBeVisible();
      await expect(page).toHaveURL(/\/operator\/categories\/plumbing$/);
      await expect(callOutFee).toHaveValue("-5");

      // 回列表：没有写库，Plumbing 仍是 NZ$90.00。
      await page.goto("/operator/categories");
      await expect(
        plumbingRow.getByRole("cell", { name: "NZ$90.00", exact: true }),
      ).toBeVisible();
    } finally {
      await repo.saveCategory(plumbing);
    }
  });
});
