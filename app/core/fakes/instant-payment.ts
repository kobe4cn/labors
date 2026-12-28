/**
 * withInstantPayment（#693）：Fake 网关下模拟支付 webhook 的 marketplace
 * 包装——调用 publishJob 后立即调 confirmJobPayment，返回 getJob 读到的
 * Job。publishJob（#694）只落 pendingPayment 并创建 PaymentIntent，这里
 * 由 confirm 把账记上、转成 open，不包的话 Job 停在 pendingPayment。
 * changeJobPrice 加价（#2041）只记 pending 的 Top-up 并返回 topUpPending，
 * 这里立即调 confirmTopUp 改价记账，再读 Job 返回 changed；降价原样透传。
 * approveVariation（#2186）同样只记 pending 的 Top-up 并返回 topUpPending，
 * 这里立即调 confirmTopUp 让补付到账生效（Variation 被批准、账本记账、
 * Worker 收到批准通知），重读 Assignment 返回 approved。
 *
 * 正式代码（marketplace.server.ts、smoke-prod.ts）引用本文件由
 * no-fakes-in-production 的允许名单点名放行。生产网关由 webhook 推进，
 * 绝不能包。包装是无状态函数（多实例约束）：不缓存任何东西；方法在
 * 调用时才取 inner 上的引用，桩用例可以先替换 inner 的方法再调用。
 */

import type { ApproveVariationResult } from "../marketplace/acceptance";
import type { Marketplace, PublishJobInput } from "../marketplace";
import type { ChangeJobPriceResult } from "../marketplace/jobs";
import type { Cents } from "../money";
import type { Assignment, Job } from "../ports";
import { hasPendingVariation } from "../variation";

export function withInstantPayment(inner: Marketplace): Marketplace {
  return {
    ...inner,
    async publishJob(input: PublishJobInput): Promise<Job> {
      const job = await inner.publishJob(input);
      await inner.confirmJobPayment(job.id);
      const confirmed = await inner.getJob(job.id);
      if (confirmed === undefined) {
        throw new Error(`job ${job.id} missing after payment confirmation`);
      }
      return confirmed;
    },
    async changeJobPrice(
      requesterId: string,
      jobId: string,
      newPrice: Cents,
      paymentLimitCents?: Cents,
      expectedPrice?: Cents,
    ): Promise<ChangeJobPriceResult> {
      const result = await inner.changeJobPrice(
        requesterId,
        jobId,
        newPrice,
        paymentLimitCents,
        expectedPrice,
      );
      if (result.kind !== "topUpPending") {
        return result;
      }
      const { topUp } = result;
      if (topUp.paymentIntentId === undefined) {
        throw new Error(`top-up ${topUp.id} has no payment intent`);
      }
      await inner.confirmTopUp(topUp.id, topUp.paymentIntentId);
      const changed = await inner.getJob(jobId);
      if (changed === undefined || changed.price !== newPrice) {
        throw new Error(`job ${jobId} not repriced after top-up confirmation`);
      }
      return { kind: "changed", job: changed };
    },
    async approveVariation(
      requesterId: string,
      assignmentId: string,
    ): Promise<ApproveVariationResult> {
      const result = await inner.approveVariation(requesterId, assignmentId);
      if (result.kind !== "topUpPending") {
        return result;
      }
      const { topUp } = result;
      if (topUp.paymentIntentId === undefined) {
        throw new Error(`top-up ${topUp.id} has no payment intent`);
      }
      // 不调网关的 succeed：confirmTopUp 不查网关状态，批准由它落库——
      // 写法照 changeJobPrice 的包装（#2041 起）。到账被退回（校验不过
      // 转 refunded）时批准没发生，重读能看出来，抛错不让调用方误以为
      // 批准成功。
      await inner.confirmTopUp(topUp.id, topUp.paymentIntentId);
      const next = await inner.getAssignment(assignmentId);
      if (
        next === undefined ||
        hasPendingVariation(next) ||
        next.variations[next.variations.length - 1].status !== "approved"
      ) {
        throw new Error(
          `variation on assignment ${assignmentId} not approved after top-up confirmation`,
        );
      }
      return { kind: "approved", assignment: next };
    },
  };
}
