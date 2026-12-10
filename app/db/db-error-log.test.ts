import { describe, expect, it } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";

import { formatErrorForLog } from "./db-error-log";
import { PostgresRepository } from "./postgres-repository";
import { createServerPool } from "./repository.server";

// 与 seed 的 worker-1 同号段（app/db/seed.ts）；只用于断言「不进日志」。
const PHONE = "+64210000002";
const PHONE_LOCAL = "0210000002";

/**
 * #257：数据库错误日志不能带查询参数。DrizzleQueryError 的 message /
 * stack 自带 `Failed query: …\nparams: …`，OTP / 登录查询失败时手机号
 * 就在 params 里。这里用连不上的端口拿真实的 DrizzleQueryError（不需要
 * 数据库，也不用 describePg），断言 formatErrorForLog 的输出安全。
 */
describe("formatErrorForLog", () => {
  it("登录查询（getUserByPhone）失败：输出 SQL 模板与错误码，不输出手机号", async () => {
    const pool = createServerPool("postgres://u:p@127.0.0.1:1/x");
    const repo = new PostgresRepository(pool);
    try {
      let caught: unknown;
      try {
        await repo.getUserByPhone(PHONE);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DrizzleQueryError);

      const logged = formatErrorForLog(caught);
      expect(logged).not.toContain(PHONE);
      expect(logged).not.toContain(PHONE_LOCAL);
      expect(logged).not.toContain("params:");
      // SQL 模板（占位符）和底层错误码要保留，否则排查不了。
      expect(logged).toContain("$1");
      expect(logged).toContain("ECONNREFUSED");
    } finally {
      await pool.end();
    }
  });

  it("OTP 查询（getOtpChallenge）失败：输出不含手机号", async () => {
    const pool = createServerPool("postgres://u:p@127.0.0.1:1/x");
    const repo = new PostgresRepository(pool);
    try {
      let caught: unknown;
      try {
        await repo.getOtpChallenge(PHONE);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DrizzleQueryError);

      const logged = formatErrorForLog(caught);
      expect(logged).not.toContain(PHONE);
      expect(logged).toContain("$1");
      expect(logged).toContain("ECONNREFUSED");
    } finally {
      await pool.end();
    }
  });

  it("cause 的 detail 可能带手机号（pg 唯一约束冲突），不打 detail", () => {
    const cause = Object.assign(
      new Error('duplicate key value violates unique constraint "users_phone_key"'),
      {
        code: "23505",
        detail: `Key (phone)=(${PHONE}) already exists`,
      },
    );
    const error = new DrizzleQueryError(
      "insert into \"users\" ... values ($1) ... returning ...",
      [PHONE],
      cause,
    );

    const logged = formatErrorForLog(error);
    expect(logged).not.toContain(PHONE);
    // detail 全文不打，只留 code 和 message。
    expect(logged).not.toContain("already exists");
    expect(logged).toContain("23505");
    expect(logged).toContain("users_phone_key");
    expect(logged).toContain("$1");
  });

  it("cause 是 AggregateError 时也能取出底层错误码", () => {
    const inner = Object.assign(
      new Error("connect ECONNREFUSED 127.0.0.1:1"),
      { code: "ECONNREFUSED" },
    );
    const error = new DrizzleQueryError(
      "select ... where phone = $1",
      [PHONE],
      new AggregateError([inner], ""),
    );

    const logged = formatErrorForLog(error);
    expect(logged).not.toContain(PHONE);
    expect(logged).toContain("ECONNREFUSED");
  });

  it("普通错误：截掉 message/stack 里 \\nparams: 及之后的内容（兜底）", () => {
    const error = new Error(`Failed query: select ... where phone = $1\nparams: ${PHONE}`);

    const logged = formatErrorForLog(error);
    expect(logged).not.toContain(PHONE);
    expect(logged).not.toContain("params:");
    expect(logged).toContain("Failed query");
  });

  it("非 Error 的值：只输出类型，不整只打印", () => {
    expect(formatErrorForLog(undefined)).not.toBe("");
    expect(formatErrorForLog({ secret: PHONE })).not.toContain(PHONE);
  });
});
