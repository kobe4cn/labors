// #339：users.operator_permission 为空值 / 脏值的 Operator 按 general 对待
// （读回 fail-closed，见 postgres-repository.ts 的 userFromRow），Category
// 两个路由（requireOperator 不传 permission）都放行且正常返回数据。用真
// PostgreSQL 造脏值：CHECK 约束只是兜底，先 DROP 再直插，loader 断言完
// 在 finally 里删掉脏行、把约束加回去（ADD 校验全表，脏行在场加不回）；
// NULL 走 createUser，不用去约束。
//
// 隔离：vitest 按文件并行跑，postgres-repository.test.ts 与本文件共用测
// 试库且每个用例前 TRUNCATE 共享表，直接共用表的话本文件的行会被并行
// 文件清掉（实测必挂）。所以本文件把用到的两张表复制进自己独用的
// schema（角色没有 CREATEDB 建不了独立库，但库属 current_user，可以
// CREATE SCHEMA）：LIKE INCLUDING ALL 带走列、CHECK、唯一约束，不带走
// 外键——不会反过来挡住并行文件的 TRUNCATE；预置 Category 从公共表复
// 制（truncateAll 两边都不清 categories）。进程被杀留下残留 schema 也
// 无害（没有外键），下次运行开头 DROP 掉重建。
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import type { Route as CategoriesRoute } from "./+types/operator.categories";
import type { Route as CategoryRoute } from "./+types/operator.categories.$categoryId";
import { commitLogin } from "../auth/session.server";
import { PostgresRepository } from "../db/postgres-repository";
import { describePg, pgTestUrl } from "../db/test-db";

/** 本文件独用的 schema：users / categories 的副本都在里面。 */
const SCHEMA = "op_categories_gate_test";

const state = vi.hoisted(() => ({
  repo: undefined as PostgresRepository | undefined,
}));

vi.mock("../db/repository.server", () => ({
  // 池在 beforeAll 里建好前不会有 loader 调进来（用例都在 describePg 里）。
  getServerRepository: () => {
    if (!state.repo) {
      throw new Error("PostgreSQL repository 未初始化");
    }
    return state.repo;
  },
  closeServerRepository: async () => {},
}));

/** 脏权限值：CHECK 约束挡不住的存量行（约束被 DROP 后塞进去的）。 */
const permissionCases = [
  { label: "NULL（未设权限）", permission: null },
  { label: "Finance（大小写不同）", permission: "Finance" },
  { label: "空格开头（' finance'）", permission: " finance" },
  { label: "admin（白名单外）", permission: "admin" },
] as const;

describePg("Category 路由门禁：权限列空值 / 脏值按 general 放行", () => {
  let pool: Pool;
  let categoriesLoader: typeof import("./operator.categories").loader;
  let categoryLoader: typeof import("./operator.categories.$categoryId").loader;

  beforeAll(async () => {
    pool = new Pool({
      connectionString: pgTestUrl(),
      // 本文件所有不加 schema 前缀的表名都解析到自己的 schema。
      options: `-c search_path=${SCHEMA}`,
    });
    // 上次运行被杀时可能残留（进程中断跳不过 afterAll），先清干净。
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    await pool.query(`CREATE TABLE users (LIKE public.users INCLUDING ALL)`);
    await pool.query(
      `CREATE TABLE categories (LIKE public.categories INCLUDING ALL)`,
    );
    await pool.query(`INSERT INTO categories SELECT * FROM public.categories`);
    state.repo = new PostgresRepository(pool);
    // 路由模块只加载一次：mock 的 getServerRepository 动态读 state.repo，
    // 不需要 resetModules。
    const operatorCategories = await import("./operator.categories");
    const operatorCategory = await import("./operator.categories.$categoryId");
    categoriesLoader = operatorCategories.loader;
    categoryLoader = operatorCategory.loader;
  });

  beforeEach(async () => {
    // 只清自己 schema 里的 users（search_path 解析；categories 的预置行
    // 要留着，不能整库 truncate）。
    await pool.query(`TRUNCATE users`);
  });

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.end();
    state.repo = undefined;
  });

  /** 登录后调两个 loader，断言都放行且返回了数据。 */
  async function assertBothLoadersAllow(cookie: string): Promise<void> {
    const list = (await categoriesLoader({
      request: new Request("http://x/operator/categories", {
        headers: { Cookie: cookie },
      }),
      params: {},
      context: {},
    } as CategoriesRoute.LoaderArgs)) as { rows: { id: string }[] };

    // 公共库的 categories 不清库，可能比迁移预置的 15 条多，只锁「有
    // plumbing、至少 15 条」。
    expect(list.rows.map((row) => row.id)).toContain("plumbing");
    expect(list.rows.length).toBeGreaterThanOrEqual(15);

    const detail = (await categoryLoader({
      request: new Request("http://x/operator/categories/plumbing", {
        headers: { Cookie: cookie },
      }),
      params: { categoryId: "plumbing" },
      context: {},
    } as CategoryRoute.LoaderArgs)) as {
      id: string;
      values: Record<string, string>;
    };

    // 本票测门禁，参数值只锁形状（cents 转两位小数的表单串）不锁具体值。
    expect(detail.id).toBe("plumbing");
    expect(detail.values.callOutFee).toMatch(/^\d+\.\d{2}$/);
  }

  it.each(permissionCases)(
    "权限值 $label：列表页与详情页都放行并返回数据",
    async ({ permission }) => {
      const id = "op-cat-pg";
      const phone = "+64219933801";
      if (permission === null) {
        await state.repo!.createUser({ id, phone, role: "operator" });
        const cookie = await commitLogin(new Request("http://x/"), id);
        await assertBothLoadersAllow(cookie);
        return;
      }
      // 断言要在窗口里跑：ADD CONSTRAINT 会校验全表，脏行必须在场测完
      // loader、在加回约束前删掉（写法同 postgres-repository.test.ts 的
      // 「读回 fail-closed」）。
      await pool.query(
        `ALTER TABLE users DROP CONSTRAINT users_operator_permission_check`,
      );
      try {
        await pool.query(
          `INSERT INTO users (id, phone, role, operator_permission, created_at)
           VALUES ($1, $2, 'operator', $3, now())`,
          [id, phone, permission],
        );
        const cookie = await commitLogin(new Request("http://x/"), id);
        await assertBothLoadersAllow(cookie);
      } finally {
        // 删掉本用例的脏行再把约束加回去：ADD 会校验全表，脏行在场加不回。
        await pool.query(`DELETE FROM users WHERE id = $1`, [id]);
        await pool.query(
          `ALTER TABLE users ADD CONSTRAINT users_operator_permission_check
           CHECK (operator_permission IS NULL OR operator_permission IN ('general', 'finance'))`,
        );
      }
    },
  );
});
