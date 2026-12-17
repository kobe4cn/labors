// db:refund-backfill 的命令主体（#1826，父票 #1806）：把 refund-backfill.ts
// 的补录事务接到可注入的 I/O 与连接池依赖上，进程接线在
// app/refund-backfill-cli.ts，打包与直跑见 vite.scheduler.config.ts。
//
// 连接串只用环境变量 DATABASE_URL（ECS 任务定义的 secrets 注入；授权
// 方案人已定为直接用任务注入的 DATABASE_URL，不建只读角色、不加
// --host 之类的改写参数，见 #1806）。连接串含密码，任何输出
//（stdout / stderr）都不回显连接串；连不上库、查询出错时 pg 的错误
// message 可能带主机名与连接参数，也一律只打固定文案。参数校验全部
// 在建池之前：坏参数不读环境变量、不建池、不留任何副作用。
import { isPlausibleId } from "../core/ids";
import type {
  BackfillResult,
  RefundBackfillInput,
  RefundBackfillPool,
} from "./refund-backfill";
import {
  backfillRefund,
  REFUND_BACKFILL_REJECTION_MESSAGES,
} from "./refund-backfill";

/** 用法（stderr 固定文案；不回显任何输入）。 */
export const REFUND_BACKFILL_USAGE =
  "用法：db:refund-backfill --ledger-entry <分录 id> --refund <re_…> --amount <正整数，分> --refunded-at <ISO 时间> [--confirm]";

/** DATABASE_URL 缺失或解析不了的固定文案：连接串只从环境变量取。 */
export const REFUND_BACKFILL_BAD_DATABASE_URL =
  "未设置 DATABASE_URL 或连接串不合法：连接串从任务定义的 secrets 注入环境变量，请检查后重试";

/** 连不上库、查询出错的固定兜底文案：不回显 error.message。 */
export const REFUND_BACKFILL_UNEXPECTED_FAILURE =
  "补录失败：数据库操作出错（请确认 DATABASE_URL 的账号密码正确、库可达后重试）";

/** mainRefundBackfill 注入的进程 I/O 与连接池依赖（测试换假实现）。 */
export interface RefundBackfillMainDeps {
  env: { DATABASE_URL?: string };
  createPool(url: string): RefundBackfillPool;
  out(s: string): void;
  err(s: string): void;
}

/** 解析出的合法参数。 */
interface RefundBackfillArgs {
  ledgerEntryId: string;
  refundId: string;
  amount: number;
  refundedAt: Date;
  confirm: boolean;
}

/**
 * Stripe 退款 id：re_ 前缀 + ASCII 字母数字。照票面给定
 * ^re_[A-Za-z0-9]+$，另加 64 位长度上限——超长串也在恶意输入类别里，
 * 而 Stripe 的退款 id 远短于此。
 */
const REFUND_ID_PATTERN = /^re_[A-Za-z0-9]{1,64}$/;

/**
 * ISO 8601 日时刻（带秒，UTC Z 或数值时区偏移）：退款时间要原样落库，
 * 不收「2026-12-17」这类日期或 Unix 秒。正则只保证位数不保证数值，
 * 分量的范围在 parseIsoTime 里再查。
 */
const ISO_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

/** 该年该月的天数（month 1–12）。 */
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * 正整数（amount 是分，要和 bigint 的金额比较，限 18 位内避免超出
 * bigint；解析成 JS number 后还要求是安全整数，超过 2^53 会丢精度）。
 */
const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]{0,17}$/;

function parsePositiveInteger(value: string): number | undefined {
  if (!POSITIVE_INTEGER_PATTERN.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * 合法 ISO 日时刻才收：正则过关后逐分量查范围——月份 1–12、日期不超
 * 过当月天数（V8 对 2026-02-30 会静默滚成 3 月 2 日，不查就会把拼错
 * 的退款时间落库）、时分秒在范围内——最后 new Date 解析成时刻。
 */
function parseIsoTime(value: string): Date | undefined {
  const match = ISO_TIME_PATTERN.exec(value);
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7];
  if (month < 1 || month > 12) return undefined;
  if (day < 1 || day > daysInMonth(year, month)) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

/**
 * 解析并校验参数：四个带值 flag 必填且恰好一次，--confirm 是不带值的
 * 开关、至多一次。任何不合式（未知 flag、缺值、重复、金额非正整数、
 * 退款 id 不合式、时间非 ISO、分录 id 形状非法、非字符串）都返回
 * undefined，由调用方打用法文案——校验全部通过之前不读环境变量、
 * 不建连接池，坏参数不留任何副作用。
 */
function parseRefundBackfillArgs(
  argv: readonly unknown[],
): RefundBackfillArgs | undefined {
  let ledgerEntryId: string | undefined;
  let refundId: string | undefined;
  let amount: number | undefined;
  let refundedAt: Date | undefined;
  let confirm = false;

  for (let i = 0; i < argv.length; ) {
    const flag = argv[i];
    if (typeof flag !== "string") return undefined;
    if (flag === "--confirm") {
      // 开关不带值：只占一个位置。
      if (confirm) return undefined;
      confirm = true;
      i += 1;
      continue;
    }
    const value = argv[i + 1];
    if (typeof value !== "string") return undefined;
    switch (flag) {
      case "--ledger-entry":
        // 分录 id 是仓库 crypto.randomUUID() 生成的 UUID（isPlausibleId
        // 的同一字符集）；形状非法（控制字符、斜杠、近形字符、超长串）
        // 在这里挡下，不进连接池。
        if (ledgerEntryId !== undefined) return undefined;
        if (!isPlausibleId(value)) return undefined;
        ledgerEntryId = value;
        break;
      case "--refund":
        if (refundId !== undefined) return undefined;
        if (!REFUND_ID_PATTERN.test(value)) return undefined;
        refundId = value;
        break;
      case "--amount":
        if (amount !== undefined) return undefined;
        amount = parsePositiveInteger(value);
        if (amount === undefined) return undefined;
        break;
      case "--refunded-at":
        if (refundedAt !== undefined) return undefined;
        refundedAt = parseIsoTime(value);
        if (refundedAt === undefined) return undefined;
        break;
      default:
        return undefined;
    }
    i += 2;
  }

  if (
    ledgerEntryId === undefined ||
    refundId === undefined ||
    amount === undefined ||
    refundedAt === undefined
  ) {
    return undefined;
  }
  return { ledgerEntryId, refundId, amount, refundedAt, confirm };
}

/** 成功结果按表逐行打成 JSON（列名与表一致，时间 ISO 字符串）。 */
function resultLines(result: Extract<BackfillResult, { ok: true }>): string[] {
  const header = result.dryRun
    ? "预演，未写入。将写入的行："
    : "已提交。写入的行：";
  const lines = [
    header,
    JSON.stringify({
      table: "gateway_refunds",
      ledger_entry_id: result.refund.ledgerEntryId,
      job_id: result.refund.jobId,
      payment_intent_id: result.refund.paymentIntentId,
      amount: result.refund.amount,
      reference: result.refund.reference,
      created_at: result.refund.createdAt.toISOString(),
    }),
  ];
  if (result.shortfall !== undefined) {
    lines.push(
      JSON.stringify({
        table: "gateway_refund_shortfalls",
        ledger_entry_id: result.shortfall.ledgerEntryId,
        job_id: result.shortfall.jobId,
        payment_intent_id: result.shortfall.paymentIntentId,
        entry_amount: result.shortfall.entryAmount,
        refunded_amount: result.shortfall.refundedAmount,
        shortfall: result.shortfall.shortfall,
        created_at: result.shortfall.createdAt.toISOString(),
      }),
    );
  }
  return lines;
}

/**
 * db:refund-backfill 的一次运行：解析参数 → 从环境变量取连接串 →
 * backfillRefund 校验并（confirm 时）写入 → 按行打到 stdout，拒绝原因
 * 打到 stderr。返回退出码（调用方设 process.exitCode，本函数不碰
 * 进程）。参数非法与 DATABASE_URL 缺失 / 不合法各有固定文案；之后任何
 * 一步抛错（建池、连接、查询、提交）都落同一条固定兜底文案、退出码 1。
 * 结束时关池——关池失败的报错可能带连接串，吞掉、不外抛成未捕获的
 * rejection，也不改变退出码。
 */
export async function mainRefundBackfill(
  argv: readonly unknown[],
  deps: RefundBackfillMainDeps,
): Promise<number> {
  const args = parseRefundBackfillArgs(argv);
  if (args === undefined) {
    deps.err(`${REFUND_BACKFILL_USAGE}\n`);
    return 1;
  }

  let url: URL;
  try {
    url = new URL(deps.env.DATABASE_URL ?? "");
  } catch {
    deps.err(`${REFUND_BACKFILL_BAD_DATABASE_URL}\n`);
    return 1;
  }

  const input: RefundBackfillInput = {
    ledgerEntryId: args.ledgerEntryId,
    refundId: args.refundId,
    amount: args.amount,
    refundedAt: args.refundedAt,
  };

  let exitCode = 1;
  let pool: RefundBackfillPool | undefined;
  try {
    pool = deps.createPool(url.toString());
    const result = await backfillRefund(pool, input, { confirm: args.confirm });
    if (!result.ok) {
      deps.err(`${REFUND_BACKFILL_REJECTION_MESSAGES[result.reason]}\n`);
    } else {
      for (const line of resultLines(result)) {
        deps.out(`${line}\n`);
      }
      exitCode = 0;
    }
  } catch {
    // 不绑定 error：pg 的 message / detail 可能带主机名与连接参数。
    deps.err(`${REFUND_BACKFILL_UNEXPECTED_FAILURE}\n`);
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
