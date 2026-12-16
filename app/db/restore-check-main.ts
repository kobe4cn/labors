// db:restore-check 的命令主体（#1803，父票 #1759）：把 app/db/restore-check.ts
// 的只读核对接到可注入的 I/O 与连接池依赖上，进程接线在
// app/restore-check-cli.ts，打包与直跑见 vite.scheduler.config.ts。
//
// 连接串从环境变量 DATABASE_URL 读，不经命令行；--host 只换主机名
//（用户名、密码、sslmode 等查询参数原样保留），指向演练库 / 旧库时
// 只传 endpoint。连接串含密码，任何输出（stdout / stderr）都不回显
// 连接串与原主机名；连不上库、查询出错时 pg 的错误 message 可能带
// 主机名与连接参数，也一律只打固定文案——排查照 docs/runbook.md
//「恢复后核对清单」与后续子票补进的 runbook 用法一节。
import type {
  RestoreCheckOptions,
  RestoreCheckPool,
} from "./restore-check";
import { runRestoreCheck, withReadOnly } from "./restore-check";

/** 用法（stderr 固定文案；不回显任何输入）。 */
export const RESTORE_CHECK_USAGE =
  "用法：db:restore-check --host <数据库主机名> [--max-seq <正整数>] [--key-version <正整数>]";

/** DATABASE_URL 缺失或解析不了的固定文案：连接串只从环境变量取。 */
export const RESTORE_CHECK_BAD_DATABASE_URL =
  "未设置 DATABASE_URL 或连接串不合法：连接串从任务定义的 secrets 注入环境变量，请检查后重试";

/** 连不上库、查询出错的固定兜底文案：不回显 error.message。 */
export const RESTORE_CHECK_UNEXPECTED_FAILURE =
  "核对失败：数据库操作出错（请确认 --host 指向的库可达、DATABASE_URL 的账号密码正确后重试）";

/** mainRestoreCheck 注入的进程 I/O 与连接池依赖（测试换假实现）。 */
export interface RestoreCheckMainDeps {
  env: { DATABASE_URL?: string };
  createPool(url: string): RestoreCheckPool;
  out(s: string): void;
  err(s: string): void;
}

/** 解析出的合法参数。 */
interface RestoreCheckArgs {
  host: string;
  maxSeq?: number;
  keyVersion?: number;
}

/**
 * 主机名只接受 RFC 1123 形式（字母数字与连字符的点分标签）：--host 会被
 * 拼进连接串，scheme、路径、端口、@、反斜杠、空白、控制字符、全角等
 * 非 ASCII 一律拒绝；不给 URL 构造器任何绕过的机会。
 */
const HOSTNAME_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/**
 * 正整数（maxSeq 要和 bigint 的 seq 比较，限 18 位内避免超出 bigint）。
 * 解析成 JS number 后还要求是安全整数：超过 2^53 的值会静默丢精度，
 * 按错的 seq 统计比报错更危险。
 */
const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]{0,17}$/;

function isValidHost(value: string): boolean {
  return value.length <= 253 && HOSTNAME_PATTERN.test(value);
}

function parsePositiveInteger(value: string): number | undefined {
  if (!POSITIVE_INTEGER_PATTERN.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * 解析并校验参数：--host 必填且恰好一次，--max-seq / --key-version 至多
 * 一次。任何不合式（未知 flag、缺值、重复、非法主机名、非正整数、非
 * 字符串）都返回 undefined，由调用方打用法文案——校验全部通过之前
 * 不读环境变量、不建连接池，坏参数不留任何副作用。
 */
function parseRestoreCheckArgs(
  argv: readonly unknown[],
): RestoreCheckArgs | undefined {
  let host: string | undefined;
  let maxSeq: number | undefined;
  let keyVersion: number | undefined;

  for (let i = 0; i < argv.length; ) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (typeof flag !== "string" || typeof value !== "string") {
      return undefined;
    }
    switch (flag) {
      case "--host":
        if (host !== undefined) return undefined;
        host = value;
        break;
      case "--max-seq":
        if (maxSeq !== undefined) return undefined;
        maxSeq = parsePositiveInteger(value);
        if (maxSeq === undefined) return undefined;
        break;
      case "--key-version":
        if (keyVersion !== undefined) return undefined;
        keyVersion = parsePositiveInteger(value);
        if (keyVersion === undefined) return undefined;
        break;
      default:
        return undefined;
    }
    i += 2;
  }

  if (host === undefined || !isValidHost(host)) return undefined;
  return { host, maxSeq, keyVersion };
}

/**
 * db:restore-check 的一次运行：解析参数 → 从环境变量取连接串、只换
 * 主机名 → 只读事务里跑完全部核对 → 按节打到 stdout。返回退出码
 * （调用方设 process.exitCode，本函数不碰进程）。参数非法与 DATABASE_URL
 * 缺失 / 不合法各有固定文案；之后任何一步抛错（建池、连接、查询、
 * 结束事务）都落同一条固定兜底文案、退出码 1。结束时关池——关池失败
 * 的报错可能带连接串，吞掉、不外抛成未捕获的 rejection，也不改变退出码。
 */
export async function mainRestoreCheck(
  argv: readonly unknown[],
  deps: RestoreCheckMainDeps,
): Promise<number> {
  const args = parseRestoreCheckArgs(argv);
  if (args === undefined) {
    deps.err(`${RESTORE_CHECK_USAGE}\n`);
    return 1;
  }

  let url: URL;
  try {
    url = new URL(deps.env.DATABASE_URL ?? "");
  } catch {
    deps.err(`${RESTORE_CHECK_BAD_DATABASE_URL}\n`);
    return 1;
  }
  // 只换主机名：用户名、密码、端口、sslmode=no-verify 等查询参数原样保留。
  url.hostname = args.host;
  // 非层级形式的连接串（如 postgres:foo）上 hostname 赋值会静默不生效，
  // 命令会照原主机名连库——值班以为连的是演练库，实际连的是生产库。
  // 赋值没落地就按连接串不合法处理（主机名比较不分大小写，setter 会转小写）。
  if (url.hostname !== args.host.toLowerCase()) {
    deps.err(`${RESTORE_CHECK_BAD_DATABASE_URL}\n`);
    return 1;
  }

  let exitCode = 1;
  let pool: RestoreCheckPool | undefined;
  try {
    pool = deps.createPool(url.toString());
    const options: RestoreCheckOptions = {
      maxSeq: args.maxSeq,
      keyVersion: args.keyVersion,
    };
    const sections = await withReadOnly(pool, (client) =>
      runRestoreCheck(client, options),
    );
    for (const section of sections) {
      deps.out(`== ${section.title} ==\n`);
      for (const row of section.rows) {
        deps.out(`${JSON.stringify(row)}\n`);
      }
    }
    exitCode = 0;
  } catch {
    // 不绑定 error：pg 的 message / detail 可能带主机名与连接参数。
    deps.err(`${RESTORE_CHECK_UNEXPECTED_FAILURE}\n`);
    exitCode = 1;
  } finally {
    if (pool !== undefined) {
      try {
        await pool.end();
      } catch {
        // 退出码以业务结果为准；原因按 runbook 排查，不打到 stderr。
      }
    }
  }
  return exitCode;
}
