// 支付网关端口（#466 从 ports.ts 拆出）。

import type { Cents } from "../money";

/** 支付网关：真实实现涉及真实资金，红线外另票处理；Core 只面对接口。 */
export interface PaymentGateway {
  charge(requesterId: string, amount: Cents): Promise<{ reference: string }>;
  payout(workerId: string, amount: Cents): Promise<{ reference: string }>;
}
