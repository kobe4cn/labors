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
      // #3621 起输出按验收标准附最多 15 行栈帧、必然多行，单独一个 LF
      // 必然是子串，只有这一条不比整段；其余照旧比整段输出。另对每条
      // 都核对：帧行恰好是真实 stack 头部之后的前 15 帧（参数里的内容
      // 没有混进帧），首行（SQL 模板 + cause）不含原值。
      if (value !== "\n") {
        expect(logged).not.toContain(value);
      }
      const [headLine, ...frameLines] = logged.split("\n");
      expect(headLine).not.toContain(value);
      const realFrames = (error.stack ?? "")
        .slice(`${error.name}: ${error.message}`.length)
        .split("\n")
        .filter((line) => /^\s+at /.test(line))
        .slice(0, 15);
      expect(frameLines.length).toBeGreaterThan(0);
      expect(frameLines).toEqual(realFrames);
      expect(logged).not.toContain("params:");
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

  // #3621：DrizzleQueryError 的日志带上调用栈帧（不带查询参数）——
  // 压测的 500 只有 SQL 模板和 cause 时没有栈可查。stack 头部是
  // `${name}: ${message}`（message 自带 params），截掉整段头部再取帧。
  it("DrizzleQueryError 附上最多 15 行栈帧：完整输出固定比对，第 16 帧与 params 里的手机号不出现", () => {
    const query = 'select ... from "users" where phone = $1';
    const error = new DrizzleQueryError(
      query,
      [PHONE],
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
        code: "ECONNREFUSED",
      }),
    );
    // 手动给固定 stack：第一行是 `${name}: ${message}`（真实形状，
    // drizzle 不改 name、仍是 "Error"，手机号在 params 里），后面 20 行
    // 栈帧。
    const frames = Array.from(
      { length: 20 },
      (_, i) => `    at handler${i + 1} (/app/src/file${i + 1}.ts:${i + 1}:1)`,
    );
    error.stack = `${error.name}: ${error.message}\n${frames.join("\n")}`;

    const logged = formatErrorForLog(error);
    // 完整输出固定比对：原有那行（SQL 模板 + cause）+ 前 15 帧。
    const expected =
      `[db] 查询失败：${query}（ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:1）` +
      "\n" +
      frames.slice(0, 15).join("\n");
    expect(logged).toBe(expected);
    // 栈帧有了，但 stack 头部（params）与第 16 帧不能带出来。
    expect(logged).not.toContain(PHONE);
    expect(logged).not.toContain("params:");
    expect(logged).not.toContain("handler16");
  });

  // 参数（用户自由文本）可以伪造 `\n    at …` 行：它在 message / stack
  // 头部里，截前缀时整段去掉，只有真帧留下。
  it("参数里伪造的栈帧行不进日志：截掉 stack 头部整段，只留真帧", () => {
    const poisoned = `${PHONE}\n    at fakeFrame (/evil/injected.ts:1:1)`;
    const error = new DrizzleQueryError(
      'select ... from "users" where note = $1',
      [poisoned],
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
        code: "ECONNREFUSED",
      }),
    );
    error.stack = `${error.name}: ${error.message}\n    at realFrame (/app/src/real.ts:1:1)`;

    const logged = formatErrorForLog(error);
    expect(logged).toBe(
      `[db] 查询失败：select ... from "users" where note = $1（ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:1）` +
        "\n    at realFrame (/app/src/real.ts:1:1)",
    );
    expect(logged).not.toContain(PHONE);
    expect(logged).not.toContain("fakeFrame");
  });

  // stack 与 `${name}: ${message}` 对不上（被改写等）就不附任何帧：
  // 宁缺勿泄（fail-closed）。
  it("stack 头部对不上时不附栈帧；stack 缺省也不附", () => {
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
      code: "ECONNREFUSED",
    });
    const mismatched = new DrizzleQueryError("select ... where phone = $1", [PHONE], cause);
    mismatched.stack = "DrizzleQueryError: (rewritten)\n    at suspicious (/x.ts:1:1)";
    expect(formatErrorForLog(mismatched)).toBe(
      "[db] 查询失败：select ... where phone = $1（ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:1）",
    );

    const withoutStack = new DrizzleQueryError("select ... where phone = $1", [PHONE], cause);
    withoutStack.stack = undefined;
    expect(formatErrorForLog(withoutStack)).toBe(
      "[db] 查询失败：select ... where phone = $1（ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:1）",
    );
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
