// Service Fee 费率：占位策略，费率待定（#5 的决定评论）。
// 全仓只在这一处定义——服务端 Marketplace 组装（marketplace.server.ts）
// 与发布页的实时汇总卡共用，组件里不要另写 0.1。纯模块（不带 .server）：
// 页面组件也要 import 它做客户端实时计算。
import type { Cents } from "./money";

/**
 * 占位费率：Job 价格的 10%，向下取整（与验收技能 drive-marketplace.ts 一致）。
 * 真实费率定下来后只改这里。
 */
export function PLACEHOLDER_SERVICE_FEE_POLICY(jobPrice: Cents): Cents {
  return Math.floor(jobPrice * 0.1);
}
