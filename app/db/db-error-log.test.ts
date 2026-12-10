import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";

import { formatErrorForLog } from "./db-error-log";
import { PostgresRepository } from "./postgres-repository";
import { createServerPool } from "./repository.server";
import { controlChars } from "../test/malicious-inputs";

// 与 seed 的 worker-1 同号段（app/db/seed.ts）；只用于断言「不进日志」。
const PHONE = "+64210000002";
const PHONE_LOCAL = "0210000002";

/** 模拟 PG 回显参数原值的错误（如 22P02 的 `invalid input syntax …: "<原值>"`）。 */
function echoValueError(value: string): Error {
  return Object.assign(new Error(`invalid input syntax for type text: "${value}"`), {
    code: "22P02",
  });
}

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
    // 真实的 pg DatabaseError 带 constraint / table / column 标识符字段。
    const cause = Object.assign(
      new Error('duplicate key value violates unique constraint "users_phone_key"'),
      {
        code: "23505",
        constraint: "users_phone_key",
        table: "users",
        column: "phone",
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
    // detail / message 全文不打，只留 code 和标识符字段。
    expect(logged).not.toContain("already exists");
    expect(logged).toContain("23505");
    expect(logged).toContain("constraint=users_phone_key");
    expect(logged).toContain("table=users");
    expect(logged).toContain("column=phone");
    expect(logged).toContain("$1");
  });

  // #327：部分 PG 错误的 cause.message 会回显参数原值，message 也不能打。
  it("参数含 NUL、cause 为 22021：输出不含 \\x00，仍保留 SQL 模板和 22021", () => {
    const error = new DrizzleQueryError(
      "select ... from \"chat_messages\" where body = $1",
      ["\u0000"],
      Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00'), {
        code: "22021",
      }),
    );

    const logged = formatErrorForLog(error);
    // 三种查看方式都看不到控制字符（JSON / inspect 会转义，但原串必须本来就没有）。
    expect(logged).not.toContain("\u0000");
    expect(JSON.stringify(logged)).not.toContain("\u0000");
    expect(inspect(logged)).not.toContain("\u0000");
    expect(logged).toContain("$1");
    expect(logged).toContain("22021");
  });

  it("cause 为 22P02、message 带原值：输出不含原值", () => {
    const cause = Object.assign(
      new Error('invalid input syntax for type uuid: "secret-value"'),
      { code: "22P02" },
    );
    const error = new DrizzleQueryError(
      "select ... from \"jobs\" where id = $1",
      ["secret-value"],
      cause,
    );

    const logged = formatErrorForLog(error);
    expect(logged).not.toContain("secret-value");
    expect(logged).toContain("22P02");
    expect(logged).toContain("$1");
  });

  // 每个控制字符都可能成为查询参数，cause.message 也模拟 PG 回显它。
  it.each(controlChars)(
    "$label：作为参数（cause.message 回显）时不出现在输出里",
    ({ value }) => {
      const query = "select ... from \"users\" where note = $1";
      // 有的用例是夹在路径里的控制字符：先确认 value 不是 SQL 模板的子串，
      // 断言才有意义。
      expect(query.includes(value)).toBe(false);
      const error = new DrizzleQueryError(query, [value], echoValueError(value));

      const logged = formatErrorForLog(error);
      expect(logged).toContain("$1");
      expect(logged).toContain("22P02");
      expect(logged).not.toContain(value);
    },
  );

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
    expect(formatErrorForLog(42)).toContain("number");
    expect(formatErrorForLog({ secret: PHONE })).not.toContain(PHONE);
  });
});
