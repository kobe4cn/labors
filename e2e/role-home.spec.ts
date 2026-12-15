// 首页按角色进入的 e2e（#1524，#1480 拆 1）：登录不带目标（redirectTo 是 /）
// 落到角色首页，已登录访问 / 也去角色首页；未登录访问 / 还是介绍页；角色值
// 是白名单外的脏值（users.role 是没有 CHECK 的 text 列）时 / 照常 200，
// 和 /login 之间不成重定向死循环。
//
// 账号在 spec 里现建：发码有 60 秒限频，一场 e2e 每个号码只能登录一次，
// 种子的 5 个号码和 +6421000009x 里 94–99 都被别的 spec 占了，这里用
// 没人用的 91–93。
import { expect, test } from "@playwright/test";

import { pool, repo } from "./support/db";
import { login } from "./support/login";

const REQUESTER_PHONE = "+64210000092";
const WORKER_PHONE = "+64210000093";
const DIRTY_ROLE_PHONE = "+64210000091";

test("Worker：登录不带目标落到 /worker/jobs，再开 / 和 /login 都回 /worker/jobs", async ({
  page,
}) => {
  await repo.createUser({ phone: WORKER_PHONE, role: "worker" });

  await login(page, WORKER_PHONE, "/");
  await expect(page).toHaveURL("/worker/jobs");

  // 已登录访问 /：302 到角色首页（断言的是跟随重定向后的最终地址）。
  await page.goto("/");
  await expect(page).toHaveURL("/worker/jobs");

  // 已登录再打开 /login（不带 redirectTo）：不再看登录页，直接去角色首页。
  await page.goto("/login");
  await expect(page).toHaveURL("/worker/jobs");
});

test("Requester：登录不带目标落到 /requester/jobs，再开 / 仍回 /requester/jobs", async ({
  page,
}) => {
  await repo.createUser({ phone: REQUESTER_PHONE, role: "requester" });

  await login(page, REQUESTER_PHONE, "/");
  await expect(page).toHaveURL("/requester/jobs");
  await expect(page.getByRole("heading", { name: "My jobs" })).toBeVisible();

  await page.goto("/");
  await expect(page).toHaveURL("/requester/jobs");
  await expect(page.getByRole("heading", { name: "My jobs" })).toBeVisible();
});

test("未登录访问 /：200 介绍页，登录链接去 /login", async ({ page }) => {
  const home = await page.goto("/");
  expect(home?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Welcome to Labors",
  );
  await expect(page.getByRole("link", { name: "Log in" })).toHaveAttribute(
    "href",
    "/login",
  );
});

test("角色值是白名单外的脏值：登录落回 /，/ 是 200 介绍页，和 /login 不成重定向死循环", async ({
  page,
}) => {
  // 脏值只能用 SQL 直写：repo.createUser 的类型只收 UserRole。
  await pool.query(
    `INSERT INTO users (id, phone, role, created_at) VALUES ($1, $2, $3, now())`,
    ["e2e-dirty-role", DIRTY_ROLE_PHONE, "supervisor"],
  );
  try {
    // 登录成功但没有目标：这个角色没有首页，落回 /（第四个参数覆盖默认的
    // 角色首页断言）。
    await login(page, DIRTY_ROLE_PHONE, "/", "/");

    const home = await page.goto("/");
    expect(home?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Welcome to Labors",
    );
    await expect(page.getByRole("link", { name: "Log in" })).toHaveAttribute(
      "href",
      "/login",
    );

    // 已登录（脏角色）再打开 /login（不带 redirectTo）：回 / 的介绍页。
    // 成了环的话这一步会以 ERR_TOO_MANY_REDIRECTS 失败。
    await page.goto("/login");
    await expect(page).toHaveURL("/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Welcome to Labors",
    );
  } finally {
    await pool.query(`DELETE FROM users WHERE id = $1`, ["e2e-dirty-role"]);
  }
});
