// 已取消（Grab 前）单的「发布时金额」（#695 拆 4d-4，#1412）：详情页
// 「发布时金额」卡两行的数字。有付款记录时取它的 price / fee——没有任何
// 接口改写付款记录的金额（changeJobPrice 只改 job.price），它就是发布时
// 收的钱；没走过待付款流程的单回落账本：confirmJobPayment 写的
// "Secured Amount"（to SECURED:<jobId>）与 "Service Fee"（to FEE）各取
// 第一条。改价 / 加价会再写同 memo 的差额分录（先按 jobId 过滤，loader
// 的 ledger 是全表），第一条才是发布时的。找不到（如只有
// "Service fee on publish" 这类别的 memo、或分录是别的 Job 的）返回
// null，调用方不渲染这张卡。调用方必须先确认是「Grab 前取消」（#783：
// 已取消的单不出现合计应付，这里只出两行，不给合计）。
import type { LedgerEntry } from "../core/ledger";
import type { Cents } from "../core/money";
import type { JobPayment } from "../core/ports";

/** 发布那一刻的 Job 价格（Worker 到手）与 Service Fee（平台收）。 */
export interface OriginalAmounts {
  readonly jobPriceCents: Cents;
  readonly serviceFeeCents: Cents;
}

export function originalAmountsFor(
  jobId: string,
  payment: JobPayment | undefined,
  ledger: readonly LedgerEntry[],
): OriginalAmounts | null {
  if (payment !== undefined) {
    return { jobPriceCents: payment.price, serviceFeeCents: payment.fee };
  }
  const secured = ledger.find(
    (entry) => entry.jobId === jobId && entry.memo === "Secured Amount",
  );
  const fee = ledger.find(
    (entry) =>
      entry.jobId === jobId && entry.memo === "Service Fee" && entry.to === "FEE",
  );
  if (secured === undefined || fee === undefined) {
    return null;
  }
  return { jobPriceCents: secured.amount, serviceFeeCents: fee.amount };
}
