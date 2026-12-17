// migrate-cli.ts 有顶层 await（import 即执行），不能在测试进程里 import；
// 照 restore-check-cli.test.ts 的做法用 tsx 子进程真实运行，断言退出码和
// stdout / stderr 的完整文案（固定文案在这里逐字锁住：改文案的 PR 必须
// 有意改测试）。
//
// 失败用例的子进程不连可用库：连接串端口取 1（没有服务，连接立刻被拒，
// 不依赖外部 DNS），走「迁移失败」的兜底文案；DATABASE_URL 校验在碰连接
// 池之前，所以缺配置用例同样不连库。成功用例连 PG 测试库：这个入口就是
// 给生产 oneoff 任务用的，要在真库上验证跑通且幂等（再跑一次仍是 0）。
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { describePg, pgTestUrl } from "./test-db";

// 仓库根：迁移目录按相对路径 drizzle 读，子进程必须以仓库根为 cwd。
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(ROOT, "app", "db", "migrate-cli.ts");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

const SUCCESS = "迁移完成：未跑的迁移已全部执行";
const BAD_DATABASE_URL =
  "未设置 DATABASE_URL：连接串从任务定义的 secrets 注入环境变量，请检查后重试";
const UNEXPECTED_FAILURE =
  "迁移失败：数据库操作出错（请确认 DATABASE_URL 指向的库可达、账号密码正确后重试）";

// PATH / HOME 之外的环境变量一概不继承：连接串显式给值（带可认出的假
// 密码），不读宿主机的 .env、不连沙箱里的库。
const CHILD_BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
};

/** 跑一次 CLI，返回退出码、stdout 和 stderr（子进程起不来或被杀掉都会让用例失败）。 */
function runCli(
  env: Record<string, string>,
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(TSX, [CLI], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...CHILD_BASE_ENV, ...env },
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

describe("migrate-cli：DATABASE_URL 校验在碰连接池之前", () => {
  it("未设置：退出码 1，stdout 空，stderr 只有一条固定文案，不连库", () => {
    const run = runCli({});

    expect(run).toEqual({ status: 1, stdout: "", stderr: `${BAD_DATABASE_URL}\n` });
  });
});

describe("migrate-cli：连不上数据库", () => {
  it(
    "端口 1：退出码 1，stdout 空，stderr 只有一条固定兜底文案，不回显主机、密码与 pg 错误",
    () => {
      const run = runCli({
        DATABASE_URL:
          "postgres://mig_user:mig-pw-1750-secret@prod-db.internal:1/labors",
      });

      expect(run).toEqual({
        status: 1,
        stdout: "",
        stderr: `${UNEXPECTED_FAILURE}\n`,
      });
      expect((run.stdout + run.stderr).includes("mig-pw-1750-secret")).toBe(false);
      expect((run.stdout + run.stderr).includes("prod-db.internal")).toBe(false);
    },
    // 连接串带 5 秒连接超时，端口 1 通常立刻被拒；放宽以防环境抖动。
    30_000,
  );

  it(
    "DATABASE_URL 不是连接串：退出码 1，固定兜底文案，不回显原值",
    () => {
      const run = runCli({ DATABASE_URL: "not-a-connection-string" });

      expect(run.status).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toBe(`${UNEXPECTED_FAILURE}\n`);
      expect(
        (run.stdout + run.stderr).includes("not-a-connection-string"),
      ).toBe(false);
    },
    30_000,
  );
});

describePg("migrate-cli：连上测试库跑迁移", () => {
  it(
    "第一次退出码 0，stdout 恰好一条成功文案；再跑一次仍是 0（幂等）",
    () => {
      const databaseUrl = pgTestUrl() ?? "";

      const first = runCli({ DATABASE_URL: databaseUrl });
      expect(first).toEqual({
        status: 0,
        stdout: `${SUCCESS}\n`,
        stderr: "",
      });

      const second = runCli({ DATABASE_URL: databaseUrl });
      expect(second).toEqual({
        status: 0,
        stdout: `${SUCCESS}\n`,
        stderr: "",
      });
    },
    // 真库上跑两遍迁移（第二遍是空跑），加 advisory lock 排队的余量。
    120_000,
  );
});
