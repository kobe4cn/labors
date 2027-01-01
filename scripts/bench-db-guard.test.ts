// 压测脚本数据库主机护栏 benchDbHostDenied 的单元测试（#3900，#3897 审核
// 发现）：纯函数直接测，不连数据库。两个哨兵：「生产样式主机被拒」——
// 去掉主机检查就变红；「沙箱里只放行容器服务名」——把沙箱判定改成沙箱里
// 全放行就变红。
//
// 连接串来自运行环境，不是表单字段：护栏是主机白名单，不是「恶意输入一律
// 拒」（没有主机的串 pg 连默认 unix socket，放行才对），所以不整份套
// app/test/malicious-inputs，只挑可能绕过白名单的形态。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { benchDbHostDenied } from "./bench-db-guard";

const PROD = "labors-prod.abc123xyz7cai.ap-southeast-2.rds.amazonaws.com";
const SANDBOX = { SANDCASTLE_PROFILE: "glm" };

type Env = Parameters<typeof benchDbHostDenied>[1];

const CONSEQUENCE =
  "压测会在连到的实例上建临时库或清空当前库、跑 migration、插入上百个用户，只允许连本机（localhost、127.0.0.1、::1、unix socket）或沙箱里的数据库服务主机。";

/** 拒绝原因：完整的固定文案，三行，带出被拒的主机名。 */
const deniedHost = (host: string): string =>
  [
    `拒绝运行压测：数据库连接串的主机是 "${host}"，不是本机地址，也不是沙箱里的数据库服务主机。`,
    CONSEQUENCE,
    "把 E2E_DATABASE_URL 或 DATABASE_URL 换成本地 Postgres 的连接串再跑（#3900）。",
  ].join("\n");

const DENIED_UNPARSEABLE = [
  "拒绝运行压测：数据库连接串不是合法的 URL，看不出它连的是哪台主机。",
  CONSEQUENCE,
  "把 E2E_DATABASE_URL 或 DATABASE_URL 换成形如 postgres://用户:密码@localhost:5432/库名 的本地连接串再跑（#3900）。",
].join("\n");

describe("benchDbHostDenied：非本地主机 → 拒绝，原因是带主机名的完整文案", () => {
  it.each([
    [
      "生产样式主机（RDS 域名）",
      `postgres://admin:secret@${PROD}:5432/postgres`,
      {},
      PROD,
    ],
    [
      "同一主机带沙箱环境变量（沙箱里也不放行多段域名）",
      `postgres://admin:secret@${PROD}:5432/postgres`,
      SANDBOX,
      PROD,
    ],
    [
      "localhost.evil.com",
      "postgres://u@localhost.evil.com/db",
      {},
      "localhost.evil.com",
    ],
    [
      "127.0.0.2（127.0.0.0/8 只放行 127.0.0.1）",
      "postgres://u@127.0.0.2:5432/db",
      {},
      "127.0.0.2",
    ],
    ["公网 IP", "postgres://u@203.0.113.10/db", {}, "203.0.113.10"],
    ["内网 IP", "postgres://u@10.1.2.3/db", {}, "10.1.2.3"],
    ["单标签主机但不在沙箱", "postgres://u@postgres/db", {}, "postgres"],
    [
      "沙箱变量是空串时不算沙箱",
      "postgres://u@postgres/db",
      { SANDCASTLE_PROFILE: "", SANDCASTLE_RUN_ID: "" },
      "postgres",
    ],
    ["沙箱里的多段域名", "postgres://u@db.internal/db", SANDBOX, "db.internal"],
    [
      "查询参数 host 覆盖 URL 里的 localhost",
      "postgres://u@localhost/db?host=prod.rds.amazonaws.com",
      {},
      "prod.rds.amazonaws.com",
    ],
    [
      "查询参数 host 给多次时后者生效（pg 也是后者覆盖前者）",
      "postgres://u@localhost/db?host=localhost&host=prod.rds.amazonaws.com",
      {},
      "prod.rds.amazonaws.com",
    ],
    [
      "查询参数 host 是空串时看 URL 主机",
      "postgres://u@prod.rds.amazonaws.com/db?host=",
      {},
      "prod.rds.amazonaws.com",
    ],
    [
      "URL 没写主机时 PGHOST 指向生产",
      "postgres:///db",
      { PGHOST: "prod.rds.amazonaws.com" },
      "prod.rds.amazonaws.com",
    ],
    [
      "socket: 形式的主机是远程域名",
      "socket:prod.rds.amazonaws.com?db=postgres",
      {},
      "prod.rds.amazonaws.com",
    ],
    ["主机带尾点", "postgres://u@localhost./db", {}, "localhost."],
    ["127.1 这种简写不当作 127.0.0.1", "postgres://u@127.1/db", {}, "127.1"],
    [
      "IPv4 映射地址不当作 ::1",
      "postgres://u@[::ffff:127.0.0.1]/db",
      {},
      "::ffff:7f00:1",
    ],
    // ---- 可能绕过白名单的形态 ----
    [
      "控制字符：查询参数 host 里的换行不让它变成 localhost",
      "postgres://u@localhost/db?host=localhost%0A",
      {},
      "localhost\n",
    ],
    [
      "反斜杠：userinfo 里的反斜杠挡不住后面的主机",
      "postgres://u@localhost\\@prod.rds.amazonaws.com/db",
      {},
      "prod.rds.amazonaws.com",
    ],
    [
      "非 ASCII 近形字符：全角数字的 127.0.0.1",
      "postgres://u@１２７.０.０.１/db",
      {},
      "%EF%BC%91%EF%BC%92%EF%BC%97.%EF%BC%90.%EF%BC%90.%EF%BC%91",
    ],
    [
      "非 ASCII 近形字符：全角句点",
      "postgres://u@localhost。evil.com/db",
      {},
      "localhost%E3%80%82evil.com",
    ],
    [
      "沙箱里带西里尔字母的服务名",
      "postgres://u@pоstgres/db",
      SANDBOX,
      "p%D0%BEstgres",
    ],
    [
      "百分号编码的域名：pg 解码后连的是多段域名，沙箱里也不放行",
      "postgres://u@prod%2Erds%2Eamazonaws%2Ecom/db",
      SANDBOX,
      "prod%2Erds%2Eamazonaws%2Ecom",
    ],
    [
      "沙箱里带下划线、空格的不是服务名",
      "postgres://u@post%20gres/db",
      SANDBOX,
      "post%20gres",
    ],
    [
      "超长主机",
      `postgres://u@${"a".repeat(10_000)}.rds.amazonaws.com/db`,
      {},
      `${"a".repeat(10_000)}.rds.amazonaws.com`,
    ],
  ] as const satisfies readonly (readonly [string, string, Env, string])[])(
    "%s",
    (_name, url, env, host) => {
      expect(benchDbHostDenied(url, env)).toBe(deniedHost(host));
    },
  );

  it("原因只带主机名，不带出连接串里的密码", () => {
    const reason = benchDbHostDenied(
      "postgres://admin:s3cret-password@203.0.113.10/db",
      {},
    );
    expect(reason).toBe(deniedHost("203.0.113.10"));
    expect(reason).not.toContain("s3cret-password");
  });
});

describe("benchDbHostDenied：连接串解析不了 → 拒绝（看不出主机就不连）", () => {
  it.each([
    ["键值对形式的连接串", "host=prod.rds.amazonaws.com dbname=postgres"],
    ["只有主机名", PROD],
    ["协议相对形式", "//prod.rds.amazonaws.com/db"],
    ["空串", ""],
    ["只有空白", "   "],
    [
      "主机里有 NUL",
      "postgres://u@prod\x00.rds.amazonaws.com/db",
    ],
  ])("%s", (_name, url) => {
    expect(benchDbHostDenied(url, {})).toBe(DENIED_UNPARSEABLE);
  });

  it("键值对形式即使在沙箱里、主机是服务名也拒绝（脚本后面的 new URL 会直接抛错）", () => {
    expect(benchDbHostDenied("host=postgres dbname=labors", SANDBOX)).toBe(
      DENIED_UNPARSEABLE,
    );
  });
});

describe("benchDbHostDenied：本机或沙箱服务主机 → 放行（返回 undefined）", () => {
  it.each([
    ["localhost", "postgres://admin:secret@localhost:5432/labors", {}],
    ["主机不分大小写：LOCALHOST", "postgres://u@LOCALHOST:5432/db", {}],
    ["127.0.0.1", "postgres://u@127.0.0.1:5432/db", {}],
    ["[::1]", "postgres://u@[::1]:5432/db", {}],
    [
      "IPv6 回环的完整写法（URL 解析后就是 ::1）",
      "postgres://u@[0:0:0:0:0:0:0:1]/db",
      {},
    ],
    [
      "查询参数 host 是 unix socket 路径",
      "postgres://u@localhost:5432/db?host=/var/run/postgresql",
      {},
    ],
    [
      "查询参数 host 是百分号编码的 socket 路径",
      "postgres://u@localhost/db?host=%2Fvar%2Frun%2Fpostgresql",
      {},
    ],
    ["socket: 形式的 unix socket 路径", "socket:/var/run/postgresql?db=labors", {}],
    [
      "没写主机也没设 PGHOST：pg 连默认 unix socket",
      "postgres:///db",
      {},
    ],
    ["没写主机，PGHOST 是 localhost", "postgres:///db", { PGHOST: "localhost" }],
    [
      "没写主机，PGHOST 是 socket 路径",
      "postgres:///db",
      { PGHOST: "/var/run/postgresql" },
    ],
    [
      "URL 主机写了就不看 PGHOST（pg 只认连接串里的主机）",
      "postgres://u@localhost/db",
      { PGHOST: PROD },
    ],
    [
      "查询参数 host 是本机时 pg 只连它",
      `postgres://u@${PROD}/db?host=localhost`,
      {},
    ],
    [
      "沙箱里的容器服务名",
      "postgres://u@postgres:5432/sp_1ffa4d_3900_20270101074505_da4b",
      SANDBOX,
    ],
    [
      "沙箱判定只看 SANDCASTLE_RUN_ID 也算",
      "postgres://u@postgres:5432/sp_1ffa4d_3900_20270101074505_da4b",
      { SANDCASTLE_RUN_ID: "3900" },
    ],
    ["沙箱里带连字符、数字的服务名", "postgres://u@PostgreSQL-1/db", SANDBOX],
    ["沙箱里的本机地址照旧放行", "postgres://u@127.0.0.1/db", SANDBOX],
  ] as const satisfies readonly (readonly [string, string, Env])[])(
    "%s",
    (_name, url, env) => {
      expect(benchDbHostDenied(url, env)).toBeUndefined();
    },
  );
});

// ---- 两个压测脚本都走这条检查（#3900 验收标准 1 的后半句）-----------------
//
// main() 不能在测试里调用（会真的起服务、建库），所以读源码：两个脚本都
// import 了 benchDbHostDenied，并且拿到管理连接串后先过护栏、被拒时打印
// 原因返回 1——这一整段要出现在第一个 new Client( 之前，才是「不连库」。

const GUARD_CALL =
  /const denied = benchDbHostDenied\(adminUrl, process\.env\);\s+if \(denied\) \{\s+console\.error\(denied\);\s+return 1;\s+\}/;

describe("bench-grab.ts 与 bench-worker-jobs.ts 都走主机护栏，且在 new Client 之前", () => {
  it.each(["scripts/bench-grab.ts", "scripts/bench-worker-jobs.ts"])(
    "%s",
    (file) => {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      expect(source).toContain('from "./bench-db-guard"');
      const guard = source.search(GUARD_CALL);
      expect(guard, `${file} 里没有「过护栏、被拒返回 1」这一段`).toBeGreaterThan(-1);
      const firstClient = source.indexOf("new Client(");
      expect(firstClient, `${file} 里找不到 new Client(`).toBeGreaterThan(-1);
      expect(guard, `${file} 的主机护栏要排在第一个 new Client( 之前`).toBeLessThan(
        firstClient,
      );
    },
  );

  it("脚本里的连接串只有过了护栏的 adminUrl 和由它派生的 databaseUrl（没有别的连库口）", () => {
    for (const file of [
      "scripts/bench-grab.ts",
      "scripts/bench-worker-jobs.ts",
    ]) {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      const used = [...source.matchAll(/connectionString: (\w+)/g)].map(
        (match) => match[1] ?? "",
      );
      expect(used.length, file).toBeGreaterThan(0);
      expect([...new Set(used)].sort(), file).toEqual([
        "adminUrl",
        "databaseUrl",
      ]);
    }
  });
});
