// operator-create-main.ts 的单元测试：mainOperatorCreate 注入记录式的
// out / err 与 InMemoryRepository 子类（测试可以 import core/fakes，照
// create-operator.test.ts 的 BrokenRepository），不连库。锁住的是入口的
// 兜底：未知异常（连不上库、约束报错）不外抛成未捕获 rejection、不输出
// error.message / stack / PG detail——异常 message 里带号码时输出里也不
// 许出现号码（#1709 验收的补充口径），成功路径则原样转写 runOperatorCreate
// 的输出。
import { describe, expect, it } from "vitest";

import { InMemoryRepository } from "../core/fakes";
import type { User, UserRepository } from "../core/ports";
import { runOperatorCreate } from "./create-operator";
import {
  mainOperatorCreate,
  OPERATOR_CREATE_UNEXPECTED_FAILURE,
} from "./operator-create-main";

type CreateUserInput = Parameters<UserRepository["createUser"]>[0];

/** 合法参数（虚构号码）；走哪个报错路径由注入的 Repository 决定。 */
const FINANCE_ARGV = ["+64210000086", "E2E 财务", "finance"] as const;

/** 记录注入依赖的调用：断言次数与完整文案（#1096 的口径）。 */
function recordingDeps(repo: UserRepository, closeError?: Error) {
  const out: string[] = [];
  const err: string[] = [];
  let closeCalls = 0;
  return {
    deps: {
      getRepo: () => repo,
      close: async () => {
        closeCalls += 1;
        if (closeError !== undefined) throw closeError;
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
    closeCalls: () => closeCalls,
  };
}

/** getUserByPhone 抛未知异常：message 与 PG 风格的 detail（cause）都带号码。 */
class PhoneLookupFails extends InMemoryRepository {
  override async getUserByPhone(_phone: string): Promise<User | undefined> {
    throw new Error('查询 users 失败：where phone = \'+64210000086\'', {
      cause: new Error('detail: Key (phone)=(+64210000086) 已存在（0210000086）'),
    });
  }
}

describe("mainOperatorCreate：未知异常的固定兜底", () => {
  it("getUserByPhone 抛 message 带号码的异常：退出码 1，err 恰好一次等于完整固定文案，out 未调用，输出不含号码", async () => {
    const { deps, out, err, closeCalls } = recordingDeps(new PhoneLookupFails());

    const exitCode = await mainOperatorCreate(FINANCE_ARGV, deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([OPERATOR_CREATE_UNEXPECTED_FAILURE]);
    expect(out).toEqual([]);
    expect(closeCalls()).toBe(1);
    // 异常 message、cause 的 detail 里的两种号码写法都不出现在任何输出。
    const combined = out.join("") + err.join("");
    expect(combined).not.toContain("+64210000086");
    expect(combined).not.toContain("0210000086");
  });

  it("getRepo 本身抛错（未设 DATABASE_URL）：同样的固定文案，close 仍被调用", async () => {
    const out: string[] = [];
    const err: string[] = [];
    let closeCalls = 0;

    const exitCode = await mainOperatorCreate(FINANCE_ARGV, {
      getRepo: () => {
        throw new Error("未设置 DATABASE_URL：请配置 PostgreSQL 连接串（本地写在 .env）");
      },
      close: async () => {
        closeCalls += 1;
      },
      out: (s: string) => {
        out.push(s);
      },
      err: (s: string) => {
        err.push(s);
      },
    });

    expect(exitCode).toBe(1);
    expect(err).toEqual([OPERATOR_CREATE_UNEXPECTED_FAILURE]);
    expect(out).toEqual([]);
    expect(closeCalls).toBe(1);
  });

  it("close 抛错：不 reject，退出码不变，也不追加输出", async () => {
    const { deps, out, err } = recordingDeps(
      new FixedUserRepository(),
      new Error("关连接池失败：pool 已 end"),
    );

    const exitCode = await mainOperatorCreate(FINANCE_ARGV, deps);

    expect(exitCode).toBe(0);
    expect(out).toEqual([runOperatorCreateSuccessStdout()]);
    expect(err).toEqual([]);
  });
});

/** 成功路径的固定 stdout（FixedUserRepository 的 id 与权限都不变）。 */
function runOperatorCreateSuccessStdout(): string {
  return "已创建 Operator：id=operator-fixed 权限=finance\n";
}

/** createUser 不落库、返回固定 user：让 runOperatorCreate 与入口的两次运行输出可精确比较。 */
class FixedUserRepository extends InMemoryRepository {
  override async createUser(input: CreateUserInput): Promise<User> {
    return {
      id: "operator-fixed",
      phone: input.phone,
      role: input.role,
      ...(input.operatorPermission === undefined
        ? {}
        : { operatorPermission: input.operatorPermission }),
      ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
      sessionVersion: 0,
      createdAt: new Date(),
    };
  }
}

describe("mainOperatorCreate：成功路径", () => {
  it("退出码 0，out 原样写出 runOperatorCreate 的 stdout，err 不写", async () => {
    const direct = await runOperatorCreate(FINANCE_ARGV, new FixedUserRepository());
    const { deps, out, err, closeCalls } = recordingDeps(new FixedUserRepository());

    const exitCode = await mainOperatorCreate(FINANCE_ARGV, deps);

    expect(direct.exitCode).toBe(0);
    expect(exitCode).toBe(0);
    expect(out).toEqual([direct.stdout]);
    expect(out[0]).toBe(runOperatorCreateSuccessStdout());
    expect(err).toEqual([]);
    expect(closeCalls()).toBe(1);
  });
});
