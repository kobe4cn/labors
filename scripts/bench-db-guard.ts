// 压测脚本的数据库主机护栏（#3900，#3897 审核发现）：bench-grab、
// bench-worker-jobs、bench-requester-lists、bench-scheduler-bonus 拿到管理
// 连接串后会 CREATE DATABASE、跑 migration、插入成批的测试数据，结束时
// DROP 临时库或清空当前库的业务表。连接串只从环境变量（E2E_DATABASE_URL
// / DATABASE_URL）读，误把生产实例（如 RDS 主账号）的连接串放进去，这一
// 套就会跑到生产实例上。所以连库之前先看主机：只放行本机（localhost、
// 127.0.0.1、::1、unix socket）和流水线沙箱里的容器服务名，其余一律拒
// 绝、不建连接。
//
// 纯函数、无副作用：四个脚本在 new Client 之前调用，由
// scripts/bench-db-guard.test.ts 直接测（脚本自己的 main() 测试里调不了）。

import { inSandbox } from "./e2e-guard";

interface BenchDbEnv {
  PGHOST?: string;
  SANDCASTLE_PROFILE?: string;
  SANDCASTLE_RUN_ID?: string;
}

/** 议题点名的本机地址；127.0.0.0/8 的其余地址不放行（#3900 代拍板）。 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * 容器服务名（如 postgres）：单个 DNS 标签。RDS 等托管数据库是多段域名或
 * IP，带点号、冒号的不算；百分号编码的主机 pg 会先解码再连，这里不猜，
 * 同样不算。
 */
const SERVICE_HOSTNAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * 长得像 IPv4 的单标签（#3913，#3926 审核发现）：纯数字（134744072）或 0x
 * 开头的十六进制（0x08080808）。系统解析不查 DNS，直接把它们当 IPv4 地
 * 址——这两个都是 8.8.8.8——所以同样是单个标签也不算服务名，沙箱里拒绝。
 * 带点号的写法（8.8.8.8、127.1）本来就过不了 SERVICE_HOSTNAME。
 *
 * 只判纯数字和 0x 开头两种：以数字开头、后面带字母的（1postgres）系统解析
 * 当域名查，是合法的服务名，照旧放行。判的是转小写后的主机，i 标志只是保险。
 */
const IPV4_LABEL = /^(?:\d+|0x[0-9a-f]+)$/i;

const CONSEQUENCE =
  "压测会在连到的实例上建临时库或清空当前库、跑 migration、插入成批的测试数据，只允许连本机（localhost、127.0.0.1、::1、unix socket）或沙箱里的数据库服务主机。";

/**
 * pg-connection-string 解析前会先改写连接串的条件（照抄它的判断）：含空
 * 格，或有 % 后面不是两位十六进制。改写（encodeURI）会把已有的百分号编码
 * 再编码一次，%2Fvar%2Frun 变成字面的 "%2Fvar%2Frun"、制表符留在主机里，
 * pg 实际连的主机和按原串算出来的不是同一个。护栏不去复刻这次改写，这样
 * 的串一律拒绝。
 */
const PG_REWRITES_BEFORE_PARSE = / |%[^a-f0-9]|%[a-f0-9][^a-f0-9]/i;

/**
 * pg 实际会连的主机。取法照 pg-connection-string 的 parse（它只是 pg 的
 * 间接依赖，这里不能 import）：socket: 形式取路径；否则查询参数 host 优先
 * （给多次时后者覆盖前者），没有才取 URL 主机；都为空时 pg 读 PGHOST，
 * 再没有就是默认的 localhost。
 */
function pgHost(parsed: URL, env: BenchDbEnv): string {
  if (parsed.protocol === "socket:") {
    // 没写路径（socket:?db=x）时主机是空的，pg 同样退回 PGHOST。
    return decodeURI(parsed.pathname) || env.PGHOST || "";
  }
  const queryHosts = parsed.searchParams.getAll("host");
  const queryHost = queryHosts[queryHosts.length - 1];
  if (queryHost) {
    return queryHost;
  }
  // URL 的 IPv6 主机带方括号（[::1]），pg 去掉方括号再连。
  const hostname = parsed.hostname.replace(/^\[(.+)\]$/, "$1");
  return hostname || env.PGHOST || "";
}

/**
 * 压测脚本能不能连这个管理连接串：放行返回 undefined，拒绝返回打印用的
 * 原因（只带主机名，不带连接串里的账号密码）。
 *
 * 解析不了的连接串（键值对形式、空串等）一律拒绝：看不出主机就不连。
 * pg 解析前会先改写的连接串同理（见 PG_REWRITES_BEFORE_PARSE）。
 */
export function benchDbHostDenied(
  url: string,
  env: BenchDbEnv,
): string | undefined {
  let host: string;
  try {
    host = pgHost(new URL(url), env);
  } catch {
    return [
      "拒绝运行压测：数据库连接串不是合法的 URL，看不出它连的是哪台主机。",
      CONSEQUENCE,
      "把 E2E_DATABASE_URL 或 DATABASE_URL 换成形如 postgres://用户:密码@localhost:5432/库名 的本地连接串再跑（#3900）。",
    ].join("\n");
  }
  // 排在「不是合法的 URL」之后：键值对形式（host=… dbname=…）带空格，先
  // 提示换成 URL 写法更有用；它和这里的串一样都是拒绝。
  if (PG_REWRITES_BEFORE_PARSE.test(url)) {
    return [
      "拒绝运行压测：数据库连接串里有空格或不完整的百分号编码（% 后面不是两位十六进制），pg 解析前会先改写这样的连接串，看不出它实际连的是哪台主机。",
      CONSEQUENCE,
      "把 E2E_DATABASE_URL 或 DATABASE_URL 里的空格等特殊字符写成百分号编码（空格是 %20）再跑（#3900）。",
    ].join("\n");
  }
  // 没有主机（pg 连默认的 localhost）或主机是 socket 路径：都在本机。
  if (host === "" || host.startsWith("/")) {
    return undefined;
  }
  // postgres: 不是 URL 规范里的「特殊协议」，主机不会自动转小写，这里自己转。
  const normalized = host.toLowerCase();
  if (LOCAL_HOSTS.has(normalized)) {
    return undefined;
  }
  if (
    inSandbox(env) &&
    SERVICE_HOSTNAME.test(normalized) &&
    !IPV4_LABEL.test(normalized)
  ) {
    return undefined;
  }
  // 主机按 JSON 的写法打印（两头带双引号）：主机里夹着回车、换行这类控制字
  // 符时显示成 \r、\n，不会被它在终端里改写这一行。
  return [
    `拒绝运行压测：数据库连接串的主机是 ${JSON.stringify(host)}，不是本机地址，也不是沙箱里的数据库服务主机。`,
    CONSEQUENCE,
    "把 E2E_DATABASE_URL 或 DATABASE_URL 换成本地 Postgres 的连接串再跑（#3900）。",
  ].join("\n");
}
