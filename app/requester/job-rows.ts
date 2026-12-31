// 「我的工单」列表行的纯函数汇总（#142）：从 Repository 的列表数据里
// 拼出每个 Job 的展示行。不在 SQL / Repository 加按 Requester 查询的方法
//（#48 的决定评论），过滤在内存里做。
import type { LedgerEntry } from "../core/ledger";
import type { Cents } from "../core/money";
import { netForJob } from "../core/job-refund";
import { currentAssignmentForRow } from "../core/marketplace/current-assignment-for-row";
import { PAYMENT_FEE_ACCOUNT } from "../core/payment-fee";
import { refundCardAmounts } from "./cancel-settlement";
import type {
  Assignment,
  AssignmentStatus,
  Job,
  JobPayment,
  JobStatus,
  Repository,
  TimeWindow,
} from "../core/ports";

export interface RequesterJobRow {
  id: string;
  title: string;
  /** 展示状态：Job 的 cancelled 优先，否则未放弃 Assignment / Job 的
   *  状态。只是 BadgeStatus 的一部分（资金徽章是 Worker 收入页独有的，
   *  #1706），requesterStatusKey 按这个窄类型回落 common.status.*。 */
  status: JobStatus | AssignmentStatus;
  /** 送货类 Job（按 Category 快照判断）：送货类的 Check-in 是取货，
   *  checkedIn 的徽章换取货文案（#958 拆 3）。 */
  isDelivery: boolean;
  timeWindow: TimeWindow;
  jobPriceCents: Cents;
  serviceFeeCents: Cents;
  /** 支付手续费（#2994，ADR 0033 §6）：口径同上面两格——没记账的待
   *  付款 / 支付失败单取付款记录的 paymentFee；已入账的取账本所有
   *  Payment Fee 分录之和（#3007：首次付款与各笔改价 Top-up 到账都写
   *  同名 memo，求和后等于发单方实付；追加补付的 memo 是 Variation
   *  Payment Fee，降价不退支付手续费、没有从 PAYMENT_FEE 出的分录）。
   *  为 0（旧快照平台承担）时详情页价格区不显示这一行。 */
  paymentFeeCents: Cents;
  /** 只给 loader 用（不下发组件）：决定展示状态的那条当前 Assignment
   *  的 id（#2661 口径，与详情页同）——disputed 行拿它批量查 Dispute
   *  是否已结案（#3651）；没有 Assignment 的行不带。 */
  currentAssignmentId?: string;
}

/**
 * 当前 Requester 的工单行：只保留 requesterId 相符的 Job；状态在 Job 已
 * cancelled 时优先显示 cancelled（Grab 后由 Requester 取消时 Assignment
 * 是 withdrawn，#632；免责退出也一样——#963 起 Job 同事务转 cancelled，
 * 列表行显示 cancelled，不再按 withdrawn 的 Assignment 显示），否则有
 * 未放弃的 Assignment 时取 Assignment 的 status、没有时取 Job 的
 * status（#963 之前免责退出的旧数据 Job 仍停在 grabbed，照旧显示
 * withdrawn；Job 回 open 的重新放出单不算已判 No-show 的旧行，#2661）；
 * Service Fee 取账本里该
 * Job 汇到 FEE 账户的净额（ADR 0004 价格透明——费率以后改了，旧单仍显示
 * 当时实际收的钱，不按当前费率重算；改价 / 取消退掉的差额要从净额里扣，
 * #394：按毛额算会把已退的 Service Fee 显示成还在收）。
 *
 * 待付款、支付失败的单还没记账（#695 决定 Q1=A）：这两格改取付款记录
 * 的 price 和 fee（payments 按 jobId 索引，由调用方一次 getJobPayments
 * 取回），不显示账本净额 NZ$0.00。只看 Job 的状态、不看付款记录的
 * status——乱序 recover 回 open 的单（#859）还留着付款记录，但已经记账，
 * 照旧取账本。这两种状态下查不到付款记录的旧单也照旧取账本。
 *
 * 已付款后 Grab 前取消、没人抢到点过期的单（#1872）：这两格取
 * refundCardAmounts 的两行金额，与详情页「Refunded」区同一口径（显示
 * 当初付的价与费，不是退款后的账本净额 NZ$0.00）；其余状态（Grab 后
 * 取消、开工后放弃而过期等）refundCardAmounts 是 null，照旧取账本净额。
 */
export function requesterJobRows(
  requesterId: string,
  jobs: readonly Job[],
  assignments: readonly Assignment[],
  ledger: readonly LedgerEntry[],
  payments: ReadonlyMap<string, JobPayment> = new Map(),
): RequesterJobRow[] {
  // 不改传入的数组（调用方还会用它）；发布时间相同（同秒）时按 id 稳定排序。
  const mine = [...jobs]
    .filter((job) => job.requesterId === requesterId)
    .sort(
      (a, b) =>
        b.publishedAt.getTime() - a.publishedAt.getTime() ||
        a.id.localeCompare(b.id),
    );
  return mine.map((job) => {
    // #629 之后一张 Job 可能有多条 Assignment：取与详情 loader 同口径的
    // 当前那条（#2661），已放弃的、已判 No-show 且 Job 已重新放出的旧行
    // 都不该再决定展示状态。
    const assignment = currentAssignmentForRow(job, assignments);
    const refundCard = refundCardAmounts(job, assignments, ledger);
    const unpostedPayment = UNPOSTED_STATUSES.has(job.status)
      ? payments.get(job.id)
      : undefined;
    return {
      id: job.id,
      title: job.title,
      status:
        job.status === "cancelled"
          ? "cancelled"
          : (assignment?.status ?? job.status),
      // 与 Worker 详情页同一判断（worker.assignments.$assignmentId）；
      // 迁移前的旧 Job 没有 category 键，按非送货处理。
      isDelivery: job.category?.categoryId === "delivery",
      timeWindow: job.timeWindow,
      jobPriceCents:
        refundCard?.jobPrice.cents ?? unpostedPayment?.price ?? job.price,
      serviceFeeCents:
        refundCard?.serviceFee.cents ??
        unpostedPayment?.fee ??
        serviceFeeCentsFor(job.id, ledger),
      paymentFeeCents:
        unpostedPayment?.paymentFee ?? paymentFeeCollectedCents(job.id, ledger),
      currentAssignmentId: assignment?.id,
    };
  });
}

/** 金额要改取付款记录的 Job 状态（#695 决定 Q1=A）：还没记账的两种单。 */
const UNPOSTED_STATUSES: ReadonlySet<Job["status"]> = new Set([
  "pendingPayment",
  "paymentFailed",
]);

/**
 * 给 requesterJobRows 取付款记录（#695 决定 Q1=A）：只取 requesterId 在
 * requesterIds 里、状态属于待付款类的 Job，一次 getJobPayments 批量取回
 *（#1101：查库次数不随 Job 数量增长，不逐张调 getJobPayment）。没有
 * 候选时不碰 Repository，直接返回空 Map。本模块唯一碰 Repository 的
 * 地方。
 */
export async function paymentsForJobRows(
  repo: Pick<Repository, "getJobPayments">,
  jobs: readonly Job[],
  requesterIds: readonly string[],
): Promise<ReadonlyMap<string, JobPayment>> {
  const jobIds = jobs
    .filter(
      (job) =>
        requesterIds.includes(job.requesterId) &&
        UNPOSTED_STATUSES.has(job.status),
    )
    .map((job) => job.id);
  return jobIds.length === 0 ? new Map() : repo.getJobPayments(jobIds);
}

/** 账本里该 Job 的 Service Fee 净额（to FEE 加、from FEE 减；没有时为 0）。 */
function serviceFeeCentsFor(
  jobId: string,
  ledger: readonly LedgerEntry[],
): Cents {
  return netForJob(jobId, ledger).feeNet;
}

/**
 * 账本里该 Job 实际收取的支付手续费合计（#2994、#3007）：所有 to
 * PAYMENT_FEE_ACCOUNT 且 memo 恰为 "Payment Fee" 的分录金额之和，没有
 * 时为 0。首次付款与各笔改价 Top-up 到账都写同名 memo
 *（marketplace/jobs 的首付款与 Top-up 分录），求和即等于发单方实付
 *（所有成功 PaymentIntent 之和，与运营资金流水「已收款」同口径）；追加
 * 补付写的是 "Variation Payment Fee"（acceptance），精确比对 memo 自然
 * 排除；降价不退支付手续费，没有从 PAYMENT_FEE 出的分录。
 */
function paymentFeeCollectedCents(
  jobId: string,
  ledger: readonly LedgerEntry[],
): Cents {
  return ledger
    .filter(
      (e) =>
        e.jobId === jobId &&
        e.to === PAYMENT_FEE_ACCOUNT &&
        e.memo === "Payment Fee",
    )
    .reduce((sum, e) => sum + e.amount, 0);
}
