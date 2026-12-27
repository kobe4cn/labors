// 费率测试夹具（#2959）：首次付款真正收支付手续费后，默认初始排期
//（270/30）会让所有发布用例的 PaymentIntent 从 price + fee 变成三项
// 合计、账本从两笔变三笔。只需要「Service Fee 5%、支付手续费 0」旧行为
// 的用例在这里追加一条支付手续费为 0 的全局排期——排期只追加（ADR 0033），
// effectiveFrom 与初始行同为 epoch、createdAt 更晚，effectiveFeeRates
// 同刻取 createdAt 最晚的一条，所以它压过初始行；Service Fee 保持 500/0，
// 已有的 Service Fee 断言不变。不要给断言快照 270/30 或自己排期的用例
// 调它（见各用例旁注释）。

import type { Repository } from "../core/ports";

/**
 * 追加一条「支付手续费 0/0、Service Fee 500/0」的全局排期：之后发布的
 * Job 快照支付手续费 0/0、paymentFee 为 0、不记 PAYMENT_FEE 分录。
 * 只对内存仓库（单元测试）用；PG 测试追加的排期不用按行清理——排期
 * 只追加（#3138）后 UPDATE / DELETE 被触发器拒绝，清理由 reuse-db 的
 * resetFeeRateSchedules（TRUNCATE，不触发行级触发器）统一完成。
 */
export async function useZeroPaymentFee(repo: Repository): Promise<void> {
  await repo.appendFeeRateSchedule({
    effectiveFrom: new Date("1970-01-01T00:00:00.000Z"),
    rates: { serviceFee: { bps: 500, fixed: 0 }, paymentFee: { bps: 0, fixed: 0 } },
    createdAt: new Date("1970-01-01T00:01:00.000Z"),
  });
}
