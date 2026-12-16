// operator:create 建出的号码能走 /login 进 Operator 后台（#1710，父票
// #1421）：用生产构建产物 node build/scheduler/operator-create-cli.js 真建
// finance / general 两个 Operator（run.ts 编排里已先 npm run build；
// DATABASE_URL、SESSION_SECRET、S3_* 由 run.ts 注入本进程，spawnSync 的
// env 原样带上），再用 support/login.ts 的 login() 走真实 /login action
// 登录，断言落点与打款页的权限门禁（finance 200、general 403）。同号码
// 重复执行是故意的：命令要报「已注册」且不回显号码。
//
// 号码用没人用的 086–087（占用情况见各 spec 头注释；#1709 的单测用了 009，
// 不连库的 app/operator-create-cli.test.ts 用 088）。run.ts 每场 e2e 开场
// TRUNCATE users（不在 PRESERVED_TABLES 里），workers 固定 1、本 spec 内
// 串行，「首次建号」用例之间不会竞争同一号码。
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

import { login } from "./support/login";

const CLI = fileURLToPath(
  new URL("../build/scheduler/operator-create-cli.js", import.meta.url),
);
const FINANCE_PHONE = "+64210000086";
const GENERAL_PHONE = "+64210000087";
const PHONE_TAKEN_MESSAGE =
  "该手机号已注册：一个手机号只对应一个账号（任意角色）";

/** 跑一次生产构建产物，返回退出码、stdout 和 stderr。 */
function runOperatorCreateCli(
  args: readonly string[],
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("node", [CLI, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: process.env,
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

test("operator:create 建 finance Operator：号码能登录进 Operator 后台，打款页 200", async ({
  page,
}) => {
  const created = runOperatorCreateCli([FINANCE_PHONE, "E2E 财务", "finance"]);
  expect(created.status).toBe(0);
  // 成功输出只带 user id 与权限（ADR 0013）：不含号码与显示名。
  expect(created.stderr).toBe("");
  expect(created.stdout).toMatch(/^已创建 Operator：id=\S+ 权限=finance\n$/);
  expect(created.stdout).not.toContain(FINANCE_PHONE);
  expect(created.stdout).not.toContain("E2E 财务");

  // 建出的号码走真实的 /login action（验证码由测试进程直调发码服务取得）。
  await login(page, FINANCE_PHONE, "/");
  await expect(page).toHaveURL("/operator/jobs");

  // finance 权限能开打款页（requireOperator(request, "finance") 放行）。
  const payouts = await page.goto("/operator/payouts");
  expect(payouts?.status()).toBe(200);
});

test("operator:create 建 general Operator：同样登录进后台，打款页 403", async ({
  page,
}) => {
  const created = runOperatorCreateCli([GENERAL_PHONE, "E2E 普通", "general"]);
  expect(created.status).toBe(0);
  expect(created.stdout).toMatch(/^已创建 Operator：id=\S+ 权限=general\n$/);
  expect(created.stdout).not.toContain(GENERAL_PHONE);

  await login(page, GENERAL_PHONE, "/");
  await expect(page).toHaveURL("/operator/jobs");

  const payouts = await page.goto("/operator/payouts");
  expect(payouts?.status()).toBe(403);
  await expect(
    page.getByRole("heading", { name: "You don't have access to this page" }),
  ).toBeVisible();
  // 403 页没有发放表单（页面级门禁，不是只藏按钮）。
  await expect(
    page.getByRole("heading", { name: "Grant Additional Bonus" }),
  ).toHaveCount(0);
});

test("已存在的号码再跑一次 operator:create：退出码 1，固定文案、不回显号码", () => {
  const rerun = runOperatorCreateCli([FINANCE_PHONE, "E2E 财务", "finance"]);

  expect(rerun.status).toBe(1);
  expect(rerun.stdout).toBe("");
  expect(rerun.stderr).toBe(`${PHONE_TAKEN_MESSAGE}\n`);
  expect(rerun.stderr).not.toContain(FINANCE_PHONE);
  expect(rerun.stderr).not.toContain("0210000086");
  expect(rerun.stderr).not.toContain("E2E 财务");
});
