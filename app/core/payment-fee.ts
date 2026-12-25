// 支付手续费的金额口径（#2958，GLOSSARY「Payment Fee」，ADR 0033）：
// 费率算法与 Service Fee 共用 serviceFeeFor（ADR 0033 §1），基数由调用方
// 给出——Job 付款的基数是 Job 价格 + Service Fee，Top-up 的基数是该笔
// 补收的价格加对应 Service Fee（ADR 0033 §6）。本票只统一「PaymentIntent
// 实收 / 退款 / 可退余额」的核对口径（三项合计）；发单时按费率算出
// paymentFee 与记账科目 PAYMENT_FEE 随接入票 #2959 引入，这里没有记账点。
// 纯 TS，不 import 数据库（ADR 0005）。

import { serviceFeeFor } from "./category";
import type { Cents } from "./money";
import type { ServiceFeeRate } from "./ports";

/**
 * 按费率算支付手续费（ADR 0033 §6）：算法与 serviceFeeFor 完全一致
 * （百分比部分四舍五入到分再加固定额，x.5 进位）。rate 为 undefined
 * 时按 0 处理——ADR 0033 §5 定下旧 Job 的发布快照没有 paymentFeeRate
 * 键，读取按 0、不追溯；非法费率与脏金额照 serviceFeeFor 抛错。
 */
export function paymentFeeFor(
  base: Cents,
  rate: ServiceFeeRate | undefined,
): Cents {
  if (rate === undefined) {
    return 0;
  }
  return serviceFeeFor(base, rate);
}

/**
 * PaymentIntent 的实收口径（#2958）：Job 价格 + Service Fee + 支付
 * 手续费的三项合计。webhook 兜底核对、失败后到账判断、自动全额退款、
 * 付款对账、扣款重放与可退余额都用它比对，不再各自写两相加。
 */
export function paymentTotal(p: {
  price: Cents;
  fee: Cents;
  paymentFee: Cents;
}): Cents {
  return p.price + p.fee + p.paymentFee;
}
