// 运营后台编辑 Category 参数 e2e（#180，票面 Browser check）：普通运营
// operator-2 打开 Category 列表 → 进 Plumbing 编辑页 → 改 Call-out Fee 保存
// → 列表显示新值；再提交负数 → 留在编辑页、字段下报错、值回填、不写库。
//
// 数据隔离：本场景会把 Plumbing 的 Call-out Fee 改成 NZ$90.00，而 Plumbing
// 是其他场景（发布 Job 等）可能依赖的预置 Category；复用库模式
// （E2E_REUSE_DB=1）下 categories 表还不会被清空。所以开场把 Plumbing
// 重置成迁移预置值（保证初始值是 80.00），收场再恢复，不把改动漏给
// 后面的场景或下一次运行。
import { expect, test } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { repo } from "./support/db";
import { login } from "./support/login";

const presetPlumbing = PRESET_CATEGORIES.find((c) => c.id === "plumbing");
if (!presetPlumbing) {
  throw new Error("PRESET_CATEGORIES 里没有 plumbing");
}
const plumbing = presetPlumbing;

test.describe.serial("运营后台编辑 Category", () => {
  test.beforeAll(async () => {
    await repo.saveCategory(plumbing);
  });

  test.afterAll(async () => {
    await repo.saveCategory(plumbing);
  });

  test("operator-2 改 Plumbing 的 Call-out Fee：合法值保存、负数被挡", async ({
    page,
  }) => {
    await login(page, "+64210000005", "/operator/categories");

    const plumbingRow = page.getByRole("row", { name: /Plumbing/ });
    const editLink = plumbingRow.getByRole("link", { name: "Edit" });
    await expect(editLink).toHaveAttribute("href", "/operator/categories/plumbing");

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
  });
});
