// 已取消（Grab 前）单的「发布时金额」（#695 拆 4d-4，#1412）：详情页
// 「发布时金额」卡两行的数字。有付款记录时取它的 price / fee——没有任何
// 接口改写付款记录的金额（changeJobPrice 只改 job.price），它就是发布时
// 收的钱；没走过待付款流程的单回落账本：confirmJobPayment 写的
// "Secured Amount"（to SECURED:<jobId>）与 "Service Fee"（to FEE）各取
// 第一条。改价 / 加价会再写同 memo 的差额分录（先按 jobId 过滤，loader
// 的 ledger 是全表），第一条才是发布时的。找不到 Secured Amount（如只有
// "Service fee on publish" 这类别的 memo、或分录是别的 Job 的）返回
// null，调用方不渲染这张卡；Service Fee 分录找不到按 0（零费率单从
// FEE-009 起不写 0 金额的 "Service Fee" 分录），卡照渲染。调用方必须
// 先确认是「Grab 前取消」（#783：已取消的单不出现合计应付，这里只出
// 分项行，不给合计）。
import type { LedgerEntry } from "../core/ledger";
import type { Cents } from "../core/money";
import { PAYMENT_FEE_ACCOUNT } from "../core/payment-fee";
import type { JobPayment } from "../core/ports";

/** 发布那一刻的 Job 价格（Worker 到手）、Service Fee 与 Payment Fee
 *  （支付手续费，ADR 0033 §6，#3020）。 */
export interface OriginalAmounts {
  readonly jobPriceCents: Cents;
  readonly serviceFeeCents: Cents;
  /** 支付手续费：旧快照（平台承担、没记账）为 0，页面不渲染这一行。 */
  readonly paymentFeeCents: Cents;
}

export function originalAmountsFor(
  jobId: string,
  payment: JobPayment | undefined,
  ledger: readonly LedgerEntry[],
): OriginalAmounts | null {
  if (payment !== undefined) {
    return {
      jobPriceCents: payment.price,
      serviceFeeCents: payment.fee,
      paymentFeeCents: payment.paymentFee,
    };
  }
  const secured = ledger.find(
    (entry) => entry.jobId === jobId && entry.memo === "Secured Amount",
  );
  if (secured === undefined) {
    return null;
  }
  const fee = ledger.find(
    (entry) =>
      entry.jobId === jobId && entry.memo === "Service Fee" && entry.to === "FEE",
  );
  // 支付手续费按发布时的那笔取（#3020）：memo 恰为 "Payment Fee" 的
  // 第一条分录——改价 Top-up 也写同名 memo，第一条才是发布时收的。
  // 旧快照没有这条分录（平台承担）按 0，页面不渲染这一行。
  const paymentFee = ledger.find(
    (entry) =>
      entry.jobId === jobId &&
      entry.memo === "Payment Fee" &&
      entry.to === PAYMENT_FEE_ACCOUNT,
  );
  return {
    jobPriceCents: secured.amount,
    // 零费率单没有 "Service Fee" 分录（FEE-009 起为 0 不写）按 0。
    serviceFeeCents: fee?.amount ?? 0,
    paymentFeeCents: paymentFee?.amount ?? 0,
  };
}
