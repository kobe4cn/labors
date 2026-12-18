// refund-backfill-main.ts 的单元测试：mainRefundBackfill 注入记录式的
// out / err 与假连接池，不连库。锁住的是入口的边界（#1826 验收）：参数
// 非法只打完整用法文案、不建连接池（先校验后副作用）；--ledger-entry 与
// --refund 的恶意输入每个类别都拒；连接串、密码不出现在任何输出；拒绝
// 与失败路径只打各自的固定文案，不回显输入与 pg 错误；--confirm 才
// COMMIT，否则 ROLLBACK（两表行数不变）。
import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  invisibleFormatting,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import type { MaliciousCase } from "../test/malicious-inputs";
import {
  REFUND_BACKFILL_REJECTION_MESSAGES,
} from "./refund-backfill";
import type { RefundBackfillPool } from "./refund-backfill";
import {
  mainRefundBackfill,
  REFUND_BACKFILL_BAD_DATABASE_URL,
  REFUND_BACKFILL_UNEXPECTED_FAILURE,
  REFUND_BACKFILL_USAGE,
} from "./refund-backfill-main";

const LEDGER_ENTRY = "0c1e5b2a-1111-4222-8333-444455556666";
const ISO_TIME = "2026-12-17T03:04:05Z";

/** 合法参数（连不上库也没关系：参数校验在碰池之前）。 */
const GOOD_ARGV = [
  "--ledger-entry",
  LEDGER_ENTRY,
  "--refund",
  "re_test123",
  "--amount",
  "6000",
  "--refunded-at",
  ISO_TIME,
];

/** 原库的连接串：密码与主机名取断言里认得出的固定值。 */
const DATABASE_URL =
  "postgres://rb_user:rb-secret-pw@prod-db.internal:5432/labors?sslmode=no-verify";

/** 合法参数里换掉一个 flag 的值（其余保持合法）。 */
function argvWith(flag: string, value: unknown): unknown[] {
  return GOOD_ARGV.map((v, i) => (GOOD_ARGV[i - 1] === flag ? value : v));
}

/** 一条可补录分录与付款记录的 canned 行。 */
const CANNED_ENTRY = {
  id: LEDGER_ENTRY,
  job_id: "rb-j1",
  amount: "11000",
  from_account: "SECURED:rb-j1",
  to_account: "REQUESTER:rb-r1",
};
const CANNED_PAYMENT = { payment_intent_id: "pi_rb_1" };

/**
 * 假 client：事务语句记录不回放；SELECT 按表回放 canned 行；INSERT
 * 记录参数，用于断言写入的列与值、以及 ROLLBACK / COMMIT 的次序。
 */
class FakeBackfillClient {
  readonly calls: { sql: string; values: unknown[] }[] = [];
  released = 0;

  constructor(
    private readonly entryRows: Record<string, unknown>[] = [CANNED_ENTRY],
    private readonly paymentRows: Record<string, unknown>[] = [CANNED_PAYMENT],
  ) {}

  async query(
    sql: string,
    values: unknown[] = [],
  ): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ sql, values });
    const statement = sql.trim().toUpperCase();
    if (
      statement === "BEGIN" ||
      statement === "COMMIT" ||
      statement === "ROLLBACK"
    ) {
      return { rows: [] };
    }
    if (sql.includes("FROM ledger_entries")) return { rows: this.entryRows };
    if (sql.includes("FROM gateway_refund_shortfalls")) return { rows: [] };
    if (sql.includes("FROM gateway_refund_parts")) return { rows: [] };
    if (sql.includes("FROM top_ups")) return { rows: [] };
    if (sql.includes("FROM gateway_refunds")) return { rows: [] };
    if (sql.includes("FROM job_payments")) return { rows: this.paymentRows };
    if (sql.startsWith("INSERT INTO")) return { rows: [] };
    throw new Error(`canned client 收到多余查询：${sql.slice(0, 40)}`);
  }

  release(): void {
    this.released += 1;
  }

  inserts(): { sql: string; values: unknown[] }[] {
    return this.calls.filter((call) => call.sql.startsWith("INSERT INTO"));
  }

  statements(): string[] {
    return this.calls.map((call) => call.sql.trim().toUpperCase());
  }
}

/** 记录 connect / end 次数的假池。 */
class RecordingPool implements RefundBackfillPool {
  connectCalls = 0;
  endCalls = 0;

  constructor(private readonly client: FakeBackfillClient) {}

  async connect(): Promise<FakeBackfillClient> {
    this.connectCalls += 1;
    return this.client;
  }

  async end(): Promise<void> {
    this.endCalls += 1;
  }
}

/** connect 直接失败的假池（连不上库）；end 也抛，出口必须吞掉。 */
class UnconnectablePool implements RefundBackfillPool {
  endCalls = 0;

  async connect(): Promise<FakeBackfillClient> {
    throw new Error(
      "connect ECONNREFUSED prod-db.internal:5432（密码 rb-secret-pw 在消息里）",
    );
  }

  async end(): Promise<void> {
    this.endCalls += 1;
    throw new Error(
      "关池失败：postgres://rb_user:rb-secret-pw@prod-db.internal",
    );
  }
}

/** 记录注入依赖：createPool 记下传入的连接串并返回注入的池。 */
function recordingDeps(pool: RefundBackfillPool, env: { DATABASE_URL?: string } = { DATABASE_URL }) {
  const out: string[] = [];
  const err: string[] = [];
  const poolUrls: string[] = [];
  let createPoolCalls = 0;
  return {
    deps: {
      env,
      createPool: (url: string) => {
        createPoolCalls += 1;
        poolUrls.push(url);
        return pool;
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
    createPoolCalls: () => createPoolCalls,
  };
}

/** 通用断言：退出码 1、stderr 恰好一条完整用法文案、stdout 空、没建池。 */
async function expectUsage(argv: readonly unknown[]) {
  const { deps, out, err, poolUrls, createPoolCalls } = recordingDeps(
    new RecordingPool(new FakeBackfillClient()),
  );
  const exitCode = await mainRefundBackfill(argv, deps);
  expect(exitCode).toBe(1);
  expect(err).toEqual([`${REFUND_BACKFILL_USAGE}\n`]);
  expect(out).toEqual([]);
  expect(poolUrls).toEqual([]);
  expect(createPoolCalls()).toBe(0);
}

describe("mainRefundBackfill：参数校验（先校验后副作用，坏参数不建池）", () => {
  it.each([
    ["一个参数都没有", []],
    [
      "缺 --ledger-entry",
      ["--refund", "re_x", "--amount", "1", "--refunded-at", ISO_TIME],
    ],
    [
      "缺 --refund",
      ["--ledger-entry", LEDGER_ENTRY, "--amount", "1", "--refunded-at", ISO_TIME],
    ],
    [
      "缺 --amount",
      ["--ledger-entry", LEDGER_ENTRY, "--refund", "re_x", "--refunded-at", ISO_TIME],
    ],
    [
      "缺 --refunded-at",
      ["--ledger-entry", LEDGER_ENTRY, "--refund", "re_x", "--amount", "1"],
    ],
    ["未知 flag", [...GOOD_ARGV, "--verbose"]],
    ["--ledger-entry 重复", [...GOOD_ARGV, "--ledger-entry", "other-id"]],
    ["--refund 重复", [...GOOD_ARGV, "--refund", "re_y"]],
    ["--amount 重复", [...GOOD_ARGV, "--amount", "2"]],
    ["--refunded-at 重复", [...GOOD_ARGV, "--refunded-at", "2026-12-18T03:04:05Z"]],
    ["--confirm 重复", [...GOOD_ARGV, "--confirm", "--confirm"]],
    ["--ledger-entry 缺值", ["--ledger-entry"]],
    ["--refund 缺值", ["--refund"]],
    ["--amount 缺值", ["--amount"]],
    ["--refunded-at 缺值", ["--refunded-at"]],
    ["--refund 不带 re_ 前缀", argvWith("--refund", "refund_123")],
    ["--refund 全大写前缀 RE_", argvWith("--refund", "RE_abc")],
    ["--refund 空前缀 re_", argvWith("--refund", "re_")],
    ["--refund 带连字符", argvWith("--refund", "re_abc-def")],
    ["--refund 超过 64 位", argvWith("--refund", `re_${"a".repeat(65)}`)],
    ["--amount 为 0", argvWith("--amount", "0")],
    ["--amount 负数", argvWith("--amount", "-1")],
    ["--amount 小数", argvWith("--amount", "1.5")],
    ["--amount 非数字", argvWith("--amount", "abc")],
    ["--amount 全角数字", argvWith("--amount", "６０００")],
    ["--amount 超过 2^53（会丢精度）", argvWith("--amount", "123456789012345678")],
    ["--refunded-at 只有日期", argvWith("--refunded-at", "2026-12-17")],
    ["--refunded-at 无时区", argvWith("--refunded-at", "2026-12-17T03:04:05")],
    ["--refunded-at Unix 秒", argvWith("--refunded-at", "1765948800")],
    ["--refunded-at 月份越界", argvWith("--refunded-at", "2026-13-01T00:00:00Z")],
    ["--refunded-at 日期越界", argvWith("--refunded-at", "2026-02-30T00:00:00Z")],
    ["--refunded-at 自由文本", argvWith("--refunded-at", "not-a-date")],
  ] as const)("%s：退出码 1，stderr 恰好一条完整用法文案，stdout 空，不建池", async (_name, argv) => {
    await expectUsage(argv);
  });

  // 恶意输入按 malicious-inputs.ts 的类别逐个 it.each（票里的要求）：
  // 某个类别被漏掉或改名时，这里的报告能直接看出是哪一类。
  const maliciousCategories: readonly (readonly [string, readonly MaliciousCase<string>[]])[] = [
    ["controlChars", controlChars],
    ["slashBackslash", slashBackslash],
    ["protocolAndAt", protocolAndAt],
    ["nonAsciiLookalikes", nonAsciiLookalikes],
    ["fullWidthDigits", fullWidthDigits],
    ["invisibleAndBidi", invisibleAndBidi],
    ["invisibleFormatting", invisibleFormatting],
    ["emptyAndLong", emptyAndLong],
  ];
  for (const flag of ["--ledger-entry", "--refund"] as const) {
    for (const [category, cases] of maliciousCategories) {
      it.each(cases)(
        `${flag} 恶意输入 ${category}（$label）：只打用法文案，不建池`,
        async ({ value }) => {
          await expectUsage(argvWith(flag, value));
        },
      );
    }
  }

  it.each(nonStrings)(
    "--ledger-entry 与 --refund 非字符串（$label）：只打用法文案",
    async ({ value }) => {
      await expectUsage([
        "--ledger-entry",
        value,
        "--refund",
        value,
        "--amount",
        "1",
        "--refunded-at",
        ISO_TIME,
      ]);
    },
  );

  it("--amount 与 --refunded-at 非字符串：只打用法文案", async () => {
    await expectUsage([
      "--ledger-entry",
      LEDGER_ENTRY,
      "--refund",
      "re_x",
      "--amount",
      42,
      "--refunded-at",
      null,
    ]);
  });
});

describe("mainRefundBackfill：DATABASE_URL", () => {
  it("未设置：退出码 1，stderr 恰好一条固定文案，不建池", async () => {
    const { deps, out, err, poolUrls, createPoolCalls } = recordingDeps(
      new RecordingPool(new FakeBackfillClient()),
      {},
    );

    const exitCode = await mainRefundBackfill(GOOD_ARGV, deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${REFUND_BACKFILL_BAD_DATABASE_URL}\n`]);
    expect(out).toEqual([]);
    expect(poolUrls).toEqual([]);
    expect(createPoolCalls()).toBe(0);
  });

  it("不是合法 URL：同样的固定文案，不回显原值", async () => {
    const { deps, out, err } = recordingDeps(
      new RecordingPool(new FakeBackfillClient()),
      { DATABASE_URL: "not-a-url" },
    );

    const exitCode = await mainRefundBackfill(GOOD_ARGV, deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${REFUND_BACKFILL_BAD_DATABASE_URL}\n`]);
    expect(out).toEqual([]);
    expect(out.join("") + err.join("")).not.toContain("not-a-url");
  });
});

describe("mainRefundBackfill：成功路径（假池）", () => {
  it("不带 --confirm 预演：BEGIN→校验→ROLLBACK，stdout 注明预演且带将写入的两行", async () => {
    const client = new FakeBackfillClient();
    const pool = new RecordingPool(client);
    const { deps, out, err } = recordingDeps(pool);

    // amount 6000 < 分录 11000：部分退款，两行都进预演输出。
    const exitCode = await mainRefundBackfill(GOOD_ARGV, deps);

    expect(exitCode).toBe(0);
    expect(client.statements()).toEqual([
      "BEGIN",
      expect.stringContaining("SELECT"),
      expect.stringContaining("SELECT"),
      expect.stringContaining("SELECT"),
      expect.stringContaining("SELECT"),
      expect.stringContaining("SELECT"),
      expect.stringContaining("SELECT"),
      expect.stringContaining("INSERT INTO GATEWAY_REFUNDS"),
      expect.stringContaining("INSERT INTO GATEWAY_REFUND_SHORTFALLS"),
      "ROLLBACK",
    ]);
    expect(client.inserts()[0].values).toEqual([
      LEDGER_ENTRY,
      "rb-j1",
      "pi_rb_1",
      6000,
      "re_test123",
      new Date(ISO_TIME),
    ]);
    expect(client.inserts()[1].values).toEqual([
      LEDGER_ENTRY,
      "rb-j1",
      "pi_rb_1",
      11000,
      6000,
      5000,
      new Date(ISO_TIME),
    ]);
    expect(out).toEqual([
      "预演，未写入。将写入的行：\n",
      expect.stringContaining('"table":"gateway_refunds"'),
      expect.stringContaining('"table":"gateway_refund_shortfalls"'),
    ]);
    expect(out.join("")).toContain("6000");
    expect(err).toEqual([]);
    expect(pool.endCalls).toBe(1);
    expect(client.released).toBe(1);
  });

  it("带 --confirm：同一事务最后 COMMIT，stdout 注明已提交", async () => {
    const client = new FakeBackfillClient();
    const pool = new RecordingPool(client);
    const { deps, out } = recordingDeps(pool);

    const exitCode = await mainRefundBackfill([...GOOD_ARGV, "--confirm"], deps);

    expect(exitCode).toBe(0);
    expect(client.statements()[client.statements().length - 1]).toBe("COMMIT");
    expect(out[0]).toBe("已提交。写入的行：\n");
  });

  it("金额等于分录金额（全额）：只 INSERT gateway_refunds 一行", async () => {
    const client = new FakeBackfillClient();
    const pool = new RecordingPool(client);
    const { deps, out } = recordingDeps(pool);

    const exitCode = await mainRefundBackfill(
      argvWith("--amount", "11000").concat("--confirm"),
      deps,
    );

    expect(exitCode).toBe(0);
    expect(client.inserts()).toHaveLength(1);
    expect(client.inserts()[0].sql).toContain("gateway_refunds");
    expect(out).toHaveLength(2);
    expect(out[1]).not.toContain("gateway_refund_shortfalls");
  });
});

describe("mainRefundBackfill：拒绝路径", () => {
  it("分录不是退款分录：退出码 1，stderr 恰好一条固定文案，事务回滚、无 INSERT、池关闭", async () => {
    const bad = new FakeBackfillClient([
      { ...CANNED_ENTRY, to_account: "PAYABLE:rb-w1" },
    ]);
    const pool = new RecordingPool(bad);
    const { deps, out, err } = recordingDeps(pool);

    const exitCode = await mainRefundBackfill([...GOOD_ARGV, "--confirm"], deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${REFUND_BACKFILL_REJECTION_MESSAGES.notRefundEntry}\n`]);
    expect(out).toEqual([]);
    expect(bad.inserts()).toHaveLength(0);
    expect(bad.statements()[bad.statements().length - 1]).toBe("ROLLBACK");
    expect(pool.endCalls).toBe(1);
  });

  it("分录不存在：退出码 1，固定文案，池仍关闭", async () => {
    const client = new FakeBackfillClient([]);
    const pool = new RecordingPool(client);
    const { deps, err } = recordingDeps(pool);

    const exitCode = await mainRefundBackfill(GOOD_ARGV, deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${REFUND_BACKFILL_REJECTION_MESSAGES.entryNotFound}\n`]);
    expect(pool.endCalls).toBe(1);
  });

  it("付款记录的 payment_intent_id 是空串：按没有 intent 拒绝，事务回滚、无 INSERT", async () => {
    const client = new FakeBackfillClient(
      [CANNED_ENTRY],
      [{ payment_intent_id: "" }],
    );
    const pool = new RecordingPool(client);
    const { deps, err } = recordingDeps(pool);

    const exitCode = await mainRefundBackfill(
      [...GOOD_ARGV, "--confirm"],
      deps,
    );

    expect(exitCode).toBe(1);
    expect(err).toEqual([
      `${REFUND_BACKFILL_REJECTION_MESSAGES.paymentIntentMissing}\n`,
    ]);
    expect(client.inserts()).toHaveLength(0);
    expect(client.statements()[client.statements().length - 1]).toBe(
      "ROLLBACK",
    );
  });

  it("读分录时加行锁（SELECT … FOR UPDATE），并发补录同一分录时串行", async () => {
    const client = new FakeBackfillClient();
    const pool = new RecordingPool(client);
    const { deps } = recordingDeps(pool);

    await mainRefundBackfill(GOOD_ARGV, deps);

    const entryRead = client.calls.find((call) =>
      call.sql.includes("FROM ledger_entries"),
    );
    expect(entryRead?.sql).toMatch(/FOR UPDATE\s*$/);
  });

  it("事务中途查询抛错：先 ROLLBACK 再走兜底文案，不把连接留在 aborted 事务里", async () => {
    const client = new FakeBackfillClient();
    const original = client.query.bind(client);
    client.query = async (sql: string, values: unknown[] = []) => {
      if (sql.includes("FROM job_payments")) {
        client.calls.push({ sql, values });
        throw new Error("查询失败：host prod-db.internal（密码 rb-secret-pw）");
      }
      return original(sql, values);
    };
    const pool = new RecordingPool(client);
    const { deps, err } = recordingDeps(pool);

    const exitCode = await mainRefundBackfill(
      [...GOOD_ARGV, "--confirm"],
      deps,
    );

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${REFUND_BACKFILL_UNEXPECTED_FAILURE}\n`]);
    expect(client.statements()[client.statements().length - 1]).toBe(
      "ROLLBACK",
    );
    expect(client.statements()).not.toContain("COMMIT");
    expect(client.released).toBe(1);
  });
});

describe("mainRefundBackfill：失败路径的固定兜底", () => {
  it("连不上库：退出码 1，stderr 恰好一条固定文案；错误消息里的主机名与密码不进任何输出；池仍关闭且关池报错被吞掉", async () => {
    const failingPool = new UnconnectablePool();
    const { deps, out, err, poolUrls } = recordingDeps(failingPool);

    const exitCode = await mainRefundBackfill([...GOOD_ARGV, "--confirm"], deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${REFUND_BACKFILL_UNEXPECTED_FAILURE}\n`]);
    expect(out).toEqual([]);
    expect(failingPool.endCalls).toBe(1);
    expect(poolUrls).toEqual([
      "postgres://rb_user:rb-secret-pw@prod-db.internal:5432/labors?sslmode=no-verify",
    ]);
    const combined = out.join("") + err.join("");
    expect(combined).not.toContain("prod-db.internal");
    expect(combined).not.toContain("rb-secret-pw");
    expect(combined).not.toContain("ECONNREFUSED");
  });

  it("查询抛错（消息带主机名与密码）：退出码 1，固定文案，client 释放、池关闭", async () => {
    const client = new FakeBackfillClient();
    client.query = async (): Promise<{ rows: Record<string, unknown>[] }> => {
      throw new Error("查询失败：host prod-db.internal（密码 rb-secret-pw）");
    };
    const pool = new RecordingPool(client);
    const { deps, out, err } = recordingDeps(pool);

    const exitCode = await mainRefundBackfill(GOOD_ARGV, deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${REFUND_BACKFILL_UNEXPECTED_FAILURE}\n`]);
    expect(out).toEqual([]);
    expect(client.released).toBe(1);
    expect(pool.endCalls).toBe(1);
    const combined = out.join("") + err.join("");
    expect(combined).not.toContain("prod-db.internal");
    expect(combined).not.toContain("rb-secret-pw");
  });

  it("createPool 本身抛错：退出码 1，固定文案，不崩成未捕获 rejection", async () => {
    const out: string[] = [];
    const err: string[] = [];

    const exitCode = await mainRefundBackfill(GOOD_ARGV, {
      env: { DATABASE_URL },
      createPool: () => {
        throw new Error(
          "建池失败：postgres://rb_user:rb-secret-pw@prod-db.internal",
        );
      },
      out: (s: string) => {
        out.push(s);
      },
      err: (s: string) => {
        err.push(s);
      },
    });

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${REFUND_BACKFILL_UNEXPECTED_FAILURE}\n`]);
    expect(out).toEqual([]);
    expect((out.join("") + err.join("")).includes("rb-secret-pw")).toBe(false);
  });
});
