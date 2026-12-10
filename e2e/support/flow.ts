// 主链路 e2e 的业务夹具（#231）：UI 走不通的步骤由测试进程直调真实
// Marketplace 命令补数据。发布走 publishJob（真实扣款经 fake 网关、真实
// 账本 SECURED + FEE 两条），不直接写 jobs 表——列表页 / 详情页的
// Service Fee 取账本里的 FEE 条目，绕过 publishJob 的单查不到费。发布页
// 的 UI 发布要等在线支付网关（spec 里是 test.fixme），主链路的 Job 都从
// 这里来。下一张子票在本文件里继续加推进函数。
import type { Job } from "../../app/core/ports";

import { marketplace } from "./db";

/**
 * 以 requesterId 发布主链路用的 Job：价格 NZ$120.00，Service Fee 按
 * e2eServiceFee（价格 10% 向下取整）是 NZ$12.00。时间窗 start 取明天、
 * end 再过 2 小时——publishJob 要求 start 不早于现在、不晚于 60 天后
 * （app/core/marketplace.ts 的 MAX_PUBLISH_LEAD_MS）。
 */
export async function publishE2eJob(requesterId: string): Promise<Job> {
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
  return marketplace().publishJob({
    requesterId,
    title: "E2E main flow job",
    description: {
      text: "Job published by the e2e main-flow fixture.",
      lang: "en",
    },
    price: 12000,
    timeWindow: { start, end: new Date(start.getTime() + 2 * 60 * 60 * 1000) },
  });
}
