// 记录调用的假支付网关（#466 从 fakes.ts 拆出）。

import type { Cents } from "../money";
import type { PaymentGateway } from "../ports";

export interface ChargeCall {
  requesterId: string;
  amount: Cents;
}

export interface PayoutCall {
  workerId: string;
  amount: Cents;
}

/** 记录调用、可配置让下一次 charge 失败的假支付网关。 */
export class FakePaymentGateway implements PaymentGateway {
  readonly charges: ChargeCall[] = [];
  readonly payouts: PayoutCall[] = [];
  private shouldFailNextCharge = false;
  private nextReference = 1;

  /** 让下一次 charge 抛错，用于测失败路径。 */
  failNextCharge(): void {
    this.shouldFailNextCharge = true;
  }

  async charge(
    requesterId: string,
    amount: Cents,
  ): Promise<{ reference: string }> {
    if (this.shouldFailNextCharge) {
      this.shouldFailNextCharge = false;
      throw new Error("payment gateway charge failed");
    }
    this.charges.push({ requesterId, amount });
    return { reference: `charge-${this.nextReference++}` };
  }

  async payout(
    workerId: string,
    amount: Cents,
  ): Promise<{ reference: string }> {
    this.payouts.push({ workerId, amount });
    return { reference: `payout-${this.nextReference++}` };
  }
}
