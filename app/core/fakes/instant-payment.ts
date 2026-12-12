/**
 * withInstantPayment（#693）：Fake 网关下模拟支付 webhook 的 marketplace
 * 包装——调用 publishJob 后立即调 confirmJobPayment，返回 getJob 读到的
 * Job。现在的 publishJob 直接发布成 open、confirm 是 no-op，包不包行为
 * 一样；下一张票把 publishJob 改成落 pendingPayment 后，包过的组装点
 * （dev 服务、seed-demo、smoke:prod、e2e、测试）不用再动。
 *
 * 正式代码（marketplace.server.ts、smoke-prod.ts）引用本文件由
 * no-fakes-in-production 的允许名单点名放行。生产网关由 webhook 推进，
 * 绝不能包。包装是无状态函数（多实例约束）：不缓存任何东西；方法在
 * 调用时才取 inner 上的引用，桩用例可以先替换 inner 的方法再调用。
 */

import type { Marketplace, PublishJobInput } from "../marketplace";
import type { Job } from "../ports";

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
  };
}
