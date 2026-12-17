// migrate-main.ts 的单元测试：runMigrateMain 注入记录式的 out / err 与假
// 连接池，不连库。锁住的是入口的边界（#1750 验收）：DATABASE_URL 缺失或
// 为空只打完整固定文案、不建连接池（先校验后副作用）；建池 / 迁移抛错只
// 打固定兜底文案，不回显 error.message（pg 错误可能带主机名与连接参数）；
// 成功打一行成功文案并关池；关池报错被吞掉、不改变退出码。
import { describe, expect, it } from "vitest";

import {
  MIGRATE_BAD_DATABASE_URL,
  type MigratePool,
  MIGRATE_SUCCESS,
  MIGRATE_UNEXPECTED_FAILURE,
  runMigrateMain,
} from "./migrate-main";

/** 断言里要认出的原库连接串：密码与主机名取固定值。 */
const ORIGINAL_URL =
  "postgres://mig_user:mig-secret-pw@prod-db.internal:5432/labors?sslmode=no-verify";

/** 记录 end 次数的假池；end 可选择抛错（错误消息里带连接串）。 */
class RecordingPool implements MigratePool {
  endCalls = 0;

  constructor(private readonly failEnd = false) {}

  async end(): Promise<void> {
    this.endCalls += 1;
    if (this.failEnd) {
      throw new Error(
        `关池失败：${ORIGINAL_URL}（这个消息不许出现在任何输出里）`,
      );
    }
  }
}

/** 记录注入依赖：createPool 记下传入的连接串并返回注入的池，migrate 记下拿到的池。 */
function recordingDeps(
  pool: MigratePool,
  env: Record<string, string | undefined> = { DATABASE_URL: ORIGINAL_URL },
  migrateImpl: (pool: MigratePool) => Promise<void> = async () => {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const poolUrls: string[] = [];
  const migratedPools: MigratePool[] = [];
  let createPoolCalls = 0;
  return {
    deps: {
      env,
      createPool: (url: string) => {
        createPoolCalls += 1;
        poolUrls.push(url);
        return pool;
      },
      migrate: (migratePool: MigratePool) => {
        migratedPools.push(migratePool);
        return migrateImpl(migratePool);
      },
      out: (s: string) => {
        out.push(s);
      },
      err: (s: string) => {
        err.push(s);
      },
    },
    out,
    err,
    poolUrls,
    migratedPools,
    createPoolCalls: () => createPoolCalls,
  };
}

describe("runMigrateMain：DATABASE_URL（先校验后副作用，坏配置不建池）", () => {
  it.each<[string, Record<string, string | undefined>]>([
    ["未设置", {}],
    ["空字符串", { DATABASE_URL: "" }],
    ["只有空白", { DATABASE_URL: "  \t" }],
  ])("：%s → 退出码 1，stderr 恰好一条固定文案，不建池", async (_label, env) => {
    const { deps, out, err, poolUrls, createPoolCalls } = recordingDeps(
      new RecordingPool(),
      env,
    );

    const exitCode = await runMigrateMain(deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${MIGRATE_BAD_DATABASE_URL}\n`]);
    expect(out).toEqual([]);
    expect(poolUrls).toEqual([]);
    expect(createPoolCalls()).toBe(0);
  });
});

describe("runMigrateMain：成功路径", () => {
  it("连接串原样传给 createPool，迁移拿到建出的池：退出码 0，stdout 恰好一条成功文案", async () => {
    const pool = new RecordingPool();
    const { deps, out, err, poolUrls, migratedPools } = recordingDeps(pool);

    const exitCode = await runMigrateMain(deps);

    expect(exitCode).toBe(0);
    expect(poolUrls).toEqual([ORIGINAL_URL]);
    expect(migratedPools).toEqual([pool]);
    expect(out).toEqual([`${MIGRATE_SUCCESS}\n`]);
    expect(err).toEqual([]);
  });

  it("迁移完成后关池恰好一次", async () => {
    const pool = new RecordingPool();
    const { deps } = recordingDeps(pool);

    await runMigrateMain(deps);

    expect(pool.endCalls).toBe(1);
  });
});

describe("runMigrateMain：失败路径的固定兜底", () => {
  it("迁移抛错（消息带主机名与密码）：退出码 1，stderr 恰好一条固定文案，不回显错误；池仍关闭且关池报错被吞掉", async () => {
    const failingPool = new RecordingPool(true);
    const { deps, out, err, poolUrls } = recordingDeps(
      failingPool,
      { DATABASE_URL: ORIGINAL_URL },
      async () => {
        throw new Error(
          `migration 0006 failed: password authentication failed for user "mig_user"（主机 prod-db.internal，密码 mig-secret-pw）`,
        );
      },
    );

    const exitCode = await runMigrateMain(deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${MIGRATE_UNEXPECTED_FAILURE}\n`]);
    expect(out).toEqual([]);
    expect(poolUrls).toEqual([ORIGINAL_URL]);
    expect(failingPool.endCalls).toBe(1);
    const combined = out.join("") + err.join("");
    expect(combined).not.toContain("prod-db.internal");
    expect(combined).not.toContain("mig-secret-pw");
    expect(combined).not.toContain("migration 0006");
  });

  it("createPool 本身抛错（消息带连接串）：退出码 1，固定文案，不崩成未捕获 rejection", async () => {
    const out: string[] = [];
    const err: string[] = [];

    const exitCode = await runMigrateMain({
      env: { DATABASE_URL: ORIGINAL_URL },
      createPool: (url: string) => {
        throw new Error(`建池失败（连接串 ${url} 里带着密码 mig-secret-pw）`);
      },
      migrate: async () => {},
      out: (s: string) => {
        out.push(s);
      },
      err: (s: string) => {
        err.push(s);
      },
    });

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${MIGRATE_UNEXPECTED_FAILURE}\n`]);
    expect(out).toEqual([]);
    expect((out.join("") + err.join("")).includes("mig-secret-pw")).toBe(false);
  });
});
