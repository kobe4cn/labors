// restore-check-main.ts 的单元测试：mainRestoreCheck 注入记录式的 out /
// err 与假连接池，不连库。锁住的是入口的边界（#1803 验收）：--host 只换
// 连接串的主机名（用户名、密码、端口、查询参数原样保留）；连接串、密码
// 与原主机名不出现在任何输出；参数非法只打完整用法文案、不建连接池
//（先校验后副作用）；连不上库 / 查询抛错只打固定兜底文案，不回显
// error.message（pg 错误可能带主机名）。
import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  mainRestoreCheck,
  RESTORE_CHECK_BAD_DATABASE_URL,
  RESTORE_CHECK_UNEXPECTED_FAILURE,
  RESTORE_CHECK_USAGE,
} from "./restore-check-main";
import type { RestoreCheckClient, RestoreCheckPool, RestoreCheckRow } from "./restore-check";

/** 原库的连接串：密码与主机名取断言里认得出的固定值。 */
const ORIGINAL_URL =
  "postgres://rc_user:rc-secret-pw@old-db.example.com:5432/labors?sslmode=no-verify";
const NEW_HOST = "drill-db.example.com";
const HOST_ONLY_ARGV = ["--host", NEW_HOST];

/** 按调用次序回放 canned 行的假 client：事务语句不占 canned 结果。 */
class CannedClient {
  readonly calls: { sql: string; values: unknown[] }[] = [];
  released = 0;
  private sectionQueries = 0;

  constructor(private readonly results: { rows: RestoreCheckRow[] }[]) {}

  async query(
    sql: string,
    values: unknown[] = [],
  ): Promise<{ rows: RestoreCheckRow[] }> {
    this.calls.push({ sql, values });
    const statement = sql.trim().toUpperCase();
    if (statement === "BEGIN READ ONLY" || statement === "ROLLBACK") {
      return { rows: [] };
    }
    const result = this.results[this.sectionQueries];
    this.sectionQueries += 1;
    if (result === undefined) {
      throw new Error(`canned client 收到多余查询：${sql.slice(0, 40)}`);
    }
    return result;
  }

  release(): void {
    this.released += 1;
  }
}

/** 去掉 BEGIN / ROLLBACK，只留各节的查询调用。 */
function sectionCalls(client: CannedClient) {
  return client.calls.filter((call) => {
    const statement = call.sql.trim().toUpperCase();
    return statement !== "BEGIN READ ONLY" && statement !== "ROLLBACK";
  });
}

/** 记录 connect / end 次数的假池。 */
class RecordingPool implements RestoreCheckPool {
  connectCalls = 0;
  endCalls = 0;

  constructor(private readonly client: RestoreCheckClient) {}

  async connect(): Promise<RestoreCheckClient> {
    this.connectCalls += 1;
    return this.client;
  }

  async end(): Promise<void> {
    this.endCalls += 1;
  }
}

/** connect 直接失败的假池（连不上库）；end 也抛，出口必须吞掉。 */
class UnconnectablePool implements RestoreCheckPool {
  endCalls = 0;

  async connect(): Promise<RestoreCheckClient> {
    throw new Error(
      "connect ECONNREFUSED old-db.example.com:5432（密码 rc-secret-pw 在消息里）",
    );
  }

  async end(): Promise<void> {
    this.endCalls += 1;
    throw new Error("关池失败：postgres://rc_user:rc-secret-pw@old-db.example.com");
  }
}

/** 查询抛错（消息带原主机名）的假 client。 */
class ExplodingClient implements RestoreCheckClient {
  released = 0;

  async query(): Promise<{ rows: RestoreCheckRow[] }> {
    throw new Error("查询失败：host old-db.example.com 未解析");
  }

  release(): void {
    this.released += 1;
  }
}

/** 四节的 canned 行：每行带可认出的哨兵值，验证按序打到 stdout。 */
function cannedResults(): { rows: RestoreCheckRow[] }[] {
  return [
    { rows: [{ t: "sentinel-counts", count: "1" }] },
    { rows: [{ max_seq: "9", entry_count: "9", amount_sum: "100" }] },
    { rows: [{ account: "FEE", balance: "100" }] },
    { rows: [] },
  ];
}

/** 记录注入依赖：createPool 记下传入的连接串并返回注入的池。 */
function recordingDeps(
  pool: RestoreCheckPool,
  env: { DATABASE_URL?: string } = { DATABASE_URL: ORIGINAL_URL },
) {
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

describe("mainRestoreCheck：参数校验（先校验后副作用，坏参数不建池）", () => {
  it.each([
    ["缺 --host", []],
    ["--host 缺值", ["--host"]],
    ["未知 flag", ["--host", NEW_HOST, "--verbose"]],
    ["--host 重复", ["--host", NEW_HOST, "--host", "other.example.com"]],
    ["--max-seq 为 0", ["--host", NEW_HOST, "--max-seq", "0"]],
    ["--max-seq 负数", ["--host", NEW_HOST, "--max-seq", "-1"]],
    ["--max-seq 小数", ["--host", NEW_HOST, "--max-seq", "1.5"]],
    ["--max-seq 非数字", ["--host", NEW_HOST, "--max-seq", "abc"]],
    ["--max-seq 缺值", ["--host", NEW_HOST, "--max-seq"]],
    ["--max-seq 超过 18 位", ["--host", NEW_HOST, "--max-seq", "10000000000000000000"]],
    ["--max-seq 超过 2^53（会丢精度）", ["--host", NEW_HOST, "--max-seq", "123456789012345678"]],
    ["--key-version 为 0", ["--host", NEW_HOST, "--key-version", "0"]],
    ["--key-version 缺值", ["--host", NEW_HOST, "--key-version"]],
  ] as const)("%s：退出码 1，stderr 恰好一条完整用法文案，stdout 空，不建池", async (_name, argv) => {
    const { deps, out, err, poolUrls, createPoolCalls } = recordingDeps(
      new RecordingPool(new CannedClient(cannedResults())),
    );

    const exitCode = await mainRestoreCheck(argv, deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${RESTORE_CHECK_USAGE}\n`]);
    expect(out).toEqual([]);
    expect(poolUrls).toEqual([]);
    expect(createPoolCalls()).toBe(0);
  });

  it.each([
    // 共用恶意输入用例集（app/test/malicious-inputs.ts）：控制字符（含
    // TAB/LF/CR/NUL/DEL）、反斜杠与斜杠组合、协议与 @ 形式、非 ASCII
    // 近形字符（全角斜杠等）、空串 / 只有空白 / 超长串——主机名只认
    // RFC 1123 的 ASCII 字母数字与连字符，这些全部要挡。
    ...controlChars,
    ...slashBackslash,
    ...protocolAndAt,
    ...nonAsciiLookalikes,
    ...emptyAndLong,
    // 主机名结构性的坏值：端口、路径、空格、@、空标签、连字符开头 /
    // 结尾点、超过 253 字符。
    { label: "带端口", value: `${NEW_HOST}:5432` },
    { label: "带路径", value: `${NEW_HOST}/db` },
    { label: "带空格", value: "db host.example.com" },
    { label: "带 @", value: `u@${NEW_HOST}` },
    { label: "空标签（两点连写）", value: "a..b.example.com" },
    { label: "连字符开头", value: "-db.example.com" },
    { label: "结尾点", value: `${NEW_HOST}.` },
    {
      label: "超过 253 字符",
      value: `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.example.com`,
    },
  ])("--host 不合式（$label）：退出码 1，只打用法文案，不建池", async ({ value }) => {
    const { deps, out, err, poolUrls, createPoolCalls } = recordingDeps(
      new RecordingPool(new CannedClient(cannedResults())),
    );

    const exitCode = await mainRestoreCheck(["--host", value], deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${RESTORE_CHECK_USAGE}\n`]);
    expect(out).toEqual([]);
    expect(poolUrls).toEqual([]);
    expect(createPoolCalls()).toBe(0);
  });

  it.each([
    // 非字符串同样拒绝（不做类型检查的校验会把它们强转成字符串放行）。
    { label: "数字 42", value: 42 },
    { label: "null", value: null },
    { label: "对象", value: {} },
    { label: "只有一个合法主机名的数组", value: ["drill-db.example.com"] },
    { label: "Symbol", value: Symbol("evil") },
  ])("--host 不是字符串（$label）：退出码 1，只打用法文案", async ({ value }) => {
    const { deps, out, err, poolUrls, createPoolCalls } = recordingDeps(
      new RecordingPool(new CannedClient(cannedResults())),
    );

    const exitCode = await mainRestoreCheck(["--host", value], deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${RESTORE_CHECK_USAGE}\n`]);
    expect(out).toEqual([]);
    expect(poolUrls).toEqual([]);
    expect(createPoolCalls()).toBe(0);
  });
});

describe("mainRestoreCheck：DATABASE_URL", () => {
  it("未设置：退出码 1，stderr 恰好一条固定文案，不建池", async () => {
    const { deps, out, err, poolUrls, createPoolCalls } = recordingDeps(
      new RecordingPool(new CannedClient(cannedResults())),
      {},
    );

    const exitCode = await mainRestoreCheck(HOST_ONLY_ARGV, deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${RESTORE_CHECK_BAD_DATABASE_URL}\n`]);
    expect(out).toEqual([]);
    expect(poolUrls).toEqual([]);
    expect(createPoolCalls()).toBe(0);
  });

  it("不是合法 URL：同样的固定文案，不回显原值", async () => {
    const { deps, out, err, poolUrls } = recordingDeps(
      new RecordingPool(new CannedClient(cannedResults())),
      { DATABASE_URL: "not-a-url" },
    );

    const exitCode = await mainRestoreCheck(HOST_ONLY_ARGV, deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${RESTORE_CHECK_BAD_DATABASE_URL}\n`]);
    expect(out).toEqual([]);
    expect(poolUrls).toEqual([]);
    expect(out.join("") + err.join("")).not.toContain("not-a-url");
  });
});

describe("mainRestoreCheck：--host 换不进连接串", () => {
  it("非层级形式的连接串（hostname 赋值不生效）：退出码 1，固定文案，不建池、不连原主机", async () => {
    const { deps, out, err, poolUrls, createPoolCalls } = recordingDeps(
      new RecordingPool(new CannedClient(cannedResults())),
      { DATABASE_URL: "postgres:prod-db.internal/labors" },
    );

    const exitCode = await mainRestoreCheck(HOST_ONLY_ARGV, deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${RESTORE_CHECK_BAD_DATABASE_URL}\n`]);
    expect(out).toEqual([]);
    expect(poolUrls).toEqual([]);
    expect(createPoolCalls()).toBe(0);
  });
});

describe("mainRestoreCheck：成功路径", () => {
  it("--host 只换主机名：用户名、密码、端口、查询参数原样保留，输出按节打印", async () => {
    const client = new CannedClient(cannedResults());
    const { deps, out, err, poolUrls } = recordingDeps(new RecordingPool(client));

    const exitCode = await mainRestoreCheck(HOST_ONLY_ARGV, deps);

    expect(exitCode).toBe(0);
    expect(poolUrls).toEqual([
      "postgres://rc_user:rc-secret-pw@drill-db.example.com:5432/labors?sslmode=no-verify",
    ]);

    // stdout 按节：标题行 + 每行一条 JSON（无行的节只有标题）。
    expect(out).toEqual([
      "== 行数核对 ==\n",
      '{"t":"sentinel-counts","count":"1"}\n',
      "== 账本前缀 ==\n",
      '{"max_seq":"9","entry_count":"9","amount_sum":"100"}\n',
      "== 账户余额 ==\n",
      '{"account":"FEE","balance":"100"}\n',
      "== 待派发退款 ==\n",
    ]);
    expect(err).toEqual([]);
  });

  it("跑完关池、归还连接；不带 --key-version 时不跑旧版本查询", async () => {
    const client = new CannedClient(cannedResults());
    const pool = new RecordingPool(client);
    const { deps } = recordingDeps(pool);

    const exitCode = await mainRestoreCheck(HOST_ONLY_ARGV, deps);

    expect(exitCode).toBe(0);
    expect(pool.endCalls).toBe(1);
    expect(client.released).toBe(1);
    expect(sectionCalls(client)).toHaveLength(4);
    // 行数核对本来就会查 worker_bank_accounts，判别旧版本查询要按密文列。
    expect(
      sectionCalls(client).some((call) => call.sql.includes("account_number_ciphertext")),
    ).toBe(false);
  });

  it("--max-seq 与 --key-version 作为查询参数传进对应查询", async () => {
    const client = new CannedClient([
      { rows: [] },
      { rows: [] },
      { rows: [] },
      { rows: [] },
      { rows: [{ t: "worker_bank_accounts", count: "0" }, { t: "payout_lines", count: "1" }] },
    ]);
    const { deps, out } = recordingDeps(new RecordingPool(client));

    const exitCode = await mainRestoreCheck(
      ["--host", NEW_HOST, "--max-seq", "123", "--key-version", "3"],
      deps,
    );

    expect(exitCode).toBe(0);
    // 调用顺序：BEGIN、行数、账本前缀、余额、待派发退款、旧版本、ROLLBACK。
    // 账本前缀与账户余额两节都带 [123]；余额的 CTE 两个分支都用同一个参数。
    expect(client.calls[0].sql).toBe("BEGIN READ ONLY");
    expect(client.calls[2].values).toEqual([123]);
    expect(client.calls[2].sql).toContain("WHERE seq <= $1");
    expect(client.calls[3].values).toEqual([123]);
    expect(client.calls[3].sql.split("WHERE seq <= $1")).toHaveLength(3);
    expect(client.calls[4].values).toEqual([]);
    // 旧版本查询的 LIKE 前缀走参数，payout_lines 带 IS NULL 兜底。
    expect(client.calls[5].values).toEqual(["3"]);
    expect(client.calls[5].sql).toContain("'v' || $1::text || ':%'");
    expect(client.calls[5].sql).toContain("account_number_ciphertext IS NULL");
    expect(client.calls[6].sql).toBe("ROLLBACK");
    expect(out[out.length - 1]).toBe('{"t":"payout_lines","count":"1"}\n');
  });
});

describe("mainRestoreCheck：失败路径的固定兜底", () => {
  it("连不上库：退出码 1，stderr 恰好一条固定文案；错误消息里的主机名与密码不进任何输出；池仍关闭且关池报错被吞掉", async () => {
    const failingPool = new UnconnectablePool();
    const { deps, out, err, poolUrls } = recordingDeps(failingPool);

    const exitCode = await mainRestoreCheck(HOST_ONLY_ARGV, deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${RESTORE_CHECK_UNEXPECTED_FAILURE}\n`]);
    expect(out).toEqual([]);
    expect(failingPool.endCalls).toBe(1);
    expect(poolUrls).toEqual(["postgres://rc_user:rc-secret-pw@drill-db.example.com:5432/labors?sslmode=no-verify"]);
    const combined = out.join("") + err.join("");
    expect(combined).not.toContain("old-db.example.com");
    expect(combined).not.toContain("rc-secret-pw");
    expect(combined).not.toContain("ECONNREFUSED");
  });

  it("查询抛错（消息带原主机名）：退出码 1，固定文案，client 释放、池关闭", async () => {
    const client = new ExplodingClient();
    const pool = new RecordingPool(client);
    const { deps, out, err } = recordingDeps(pool);

    const exitCode = await mainRestoreCheck(HOST_ONLY_ARGV, deps);

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${RESTORE_CHECK_UNEXPECTED_FAILURE}\n`]);
    expect(out).toEqual([]);
    expect(client.released).toBe(1);
    expect(pool.endCalls).toBe(1);
    expect((out.join("") + err.join("")).includes("old-db.example.com")).toBe(false);
  });

  it("createPool 本身抛错：退出码 1，固定文案，不崩成未捕获 rejection", async () => {
    const out: string[] = [];
    const err: string[] = [];

    const exitCode = await mainRestoreCheck(HOST_ONLY_ARGV, {
      env: { DATABASE_URL: ORIGINAL_URL },
      createPool: () => {
        throw new Error("建池失败：postgres://rc_user:rc-secret-pw@old-db.example.com");
      },
      out: (s: string) => {
        out.push(s);
      },
      err: (s: string) => {
        err.push(s);
      },
    });

    expect(exitCode).toBe(1);
    expect(err).toEqual([`${RESTORE_CHECK_UNEXPECTED_FAILURE}\n`]);
    expect(out).toEqual([]);
    expect((out.join("") + err.join("")).includes("rc-secret-pw")).toBe(false);
  });
});
