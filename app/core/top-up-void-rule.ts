// 来源已失效的 pending Top-up 由调度规则作废（#2328 拆 3、#2296 拆
// 4、#2348，ADR 0018「Job 状态一变就作废」）：Price Change 的待补付
// 在 Job 被 Grab、取消、过期后、Variation 的待补付在所属 Assignment
// 不再 checkedIn（被拒、提交凭证、放弃）或那条 Variation 不再 pending
// （批准 / 拒绝）后——Job 状态不再参与，放弃后被重新 Grab 也作废——
// 都不再能生效，由调度进程统一「取消 PI 再作废」。不在 Grab / 取消命
// 令里同步调网关：Web 是多实例、进程里不能起定时器或后台任务（安全
// 与部署约定），作废统一放进 npm run scheduler 的 dueRules。接线在
// marketplace.server.ts，排在 Job 过期规则之后——同一轮里刚过期的
// Job，它的 Top-up 当轮就作废。规则跑在 advanceToNow 的
// exclusive("advance") 锁里，内部不能再调 repo.exclusive
//（cancelAndVoidTopUp 不调，不会死锁）。

import { cancelAndVoidTopUp } from "./marketplace/top-up-void";
import { opsAlert } from "./ops-alert";
import type { PaymentGateway, Repository } from "./ports";

/**
 * 作废来源已失效的 pending Top-up（#2328 拆 3、#2296 拆 4、#2348）：
 * 只调一次 listPendingTopUpsForInactiveJobs 拿候选（一条查询，不随
 * 全表 Job 数增长），逐笔走 cancelAndVoidTopUp。Variation 与 Price
 * Change 共用 cancelAndVoidTopUp；Variation 的候选在所属 Assignment
 * 仍 checkedIn 且那条 Variation 仍 pending 时不进结果（还能到账生效）。
 *
 * cancelAndVoidTopUp 的三种返回都不告警：
 * - "voided"：已作废。
 * - "paid"：网关说 PI 已扣款成功（Requester 正在付款的竞态），不作
 *   废，Top-up 留 pending，晚到的钱由 confirmTopUp / confirmVariationTopUp
 *   全额退回（Job 状态已变，不会再生效）（ADR 0018「到账不能生效就
 *   退回」）。已知行为：网关已扣款、webhook 却一直不来的那笔，每一
 *   轮都会被选中、再调一次网关（不告警），本票不处理。
 * - "stale"：到手快照已过时（同价改价沿用了这笔、到账转 applied，
 *   或已被别处作废 / 退款），当没这回事。
 *
 * 每笔单独兜错：调网关或写库抛错时打一条 ops 告警后继续下一笔，整
 * 条规则不抛——整轮抛错的话 saveSystemState 不落库，下一轮全部重跑。
 * 告警带 kind（Variation 另带 assignmentId / variationIndex）与错误
 * 名，不带错误 message（可能含隐私）。候选列表查询本身抛错不兜，
 * 直接上抛（本轮推进不落库、下一轮重跑），与其他规则一致。
 */
export function topUpVoidRule(deps: {
  repo: Repository;
  payments: PaymentGateway;
}): (now: Date) => Promise<void> {
  return async () => {
    const pending = await deps.repo.listPendingTopUpsForInactiveJobs();
    for (const topUp of pending) {
      try {
        await cancelAndVoidTopUp(deps, topUp);
      } catch (error) {
        const errorName = error instanceof Error ? error.name : typeof error;
        const fields: Record<string, string> = {
          topUpId: topUp.id,
          kind: topUp.kind,
        };
        if (topUp.kind === "variation") {
          fields.assignmentId = topUp.assignmentId;
          fields.variationIndex = String(topUp.variationIndex);
        }
        if (topUp.paymentIntentId !== undefined) {
          fields.intentId = topUp.paymentIntentId;
        }
        fields.error = errorName;
        opsAlert("topup-void-failed", fields);
      }
    }
  };
}
