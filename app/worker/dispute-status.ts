// Worker 工单详情页的 Dispute 裁决状态视图（#1214，#430 拆 2/2）：纯函数
// 从 Assignment、Dispute 记录与 Job 价格算出页面要显示的状态种类与
// Worker 份额，loader 只下发算好的结果（金额在路由层 formatNzd 成串再
// 下发；整条记录不下发——raisedBy、photoRefs、Operator 的 id 都不出
// loader。记录里的说明 statement 不进这个视图：Worker 自己写的那一份由
// 路由另成一个键下发，#1330）。判定顺序不能换：资金类裁决经财务确认后
// Assignment 仍停在 disputed（#22 决定 2A），结案只能看记录的
// resolvedAt（GLOSSARY「Dispute」：裁决为终局），所以 resolved 必须排在
// status 判断之前。
import { disputeSettlementEntries } from "../core/dispute";
import type { DisputeRecord, MoneyVerdictKind } from "../core/dispute";
import type { Assignment, Job } from "../core/ports";

/** 页面要显示的裁决状态；「null」= 没有可显示的裁决信息（没进过
 *  Dispute 的单，发起入口由 canRaiseDispute 控制）。awaiting 的来源：
 *  没有记录的 disputed 单、Rework 后又被打回、资金裁决已提交但财务
 *  还没确认——都不提前露出结果。 */
export type WorkerDisputeView =
  | { readonly kind: "awaiting" }
  | { readonly kind: "rework" }
  | {
      readonly kind: "resolved";
      readonly verdict: MoneyVerdictKind;
      /** Worker 份额（cents）；全退 Requester 时为 0。 */
      readonly workerAmountCents: number;
    };

/** loader 下发给页面的形状：resolved 的金额已在服务端 formatNzd 成串
 *  （组件不格式化；无 Date，除算好的金额外不带记录里的别的字段，写法同
 *  pendingVariation）。 */
export type WorkerDisputeViewData =
  | { readonly kind: "awaiting" }
  | { readonly kind: "rework" }
  | {
      readonly kind: "resolved";
      readonly verdict: MoneyVerdictKind;
      readonly workerAmount: string;
    };

export function workerDisputeView(
  assignment: Assignment,
  record: DisputeRecord | undefined,
  job: Job,
): WorkerDisputeView | null {
  if (record?.resolvedAt !== undefined) {
    // resolvedAt 只由资金类裁决的财务确认写入（Rework 不结案），但
    // verdictKind 的类型上还有 rework：只认资金类，脏值按等待裁决显示。
    const verdict = record.verdictKind;
    if (
      verdict === "payWorker" ||
      verdict === "refundRequester" ||
      verdict === "split"
    ) {
      return {
        kind: "resolved",
        verdict,
        workerAmountCents: workerShareCents(
          assignment,
          verdict,
          record.workerBps,
          job,
          record.resolvedAt,
        ),
      };
    }
    return { kind: "awaiting" };
  }
  if (assignment.status === "disputed") {
    // 没有 Dispute 记录（disputes.get 返回 undefined）也落在这里，不报错。
    return { kind: "awaiting" };
  }
  if (
    assignment.status === "rejected" &&
    record?.reworkOrderedAt !== undefined
  ) {
    // 第一次打回（Requester 拒收）没有 Dispute 记录，走 null。
    return { kind: "rework" };
  }
  return null;
}

/** Worker 份额：disputeSettlementEntries（ADR 0004：拆分基数 =
 * workerPayableOnAcceptance，不含 Service Fee）里汇给本单 Worker 的
 * PAYABLE 分录金额——全付是全额基数、拆分是 Worker 份额、全退没有
 * 这条分录（为 0）。不自己算份额，也不读账本：份额由裁决参数算出，
 * Worker loader 本来就不读账本。 */
function workerShareCents(
  assignment: Assignment,
  verdict: MoneyVerdictKind,
  workerBps: number | undefined,
  job: Job,
  at: Date,
): number {
  const entry = disputeSettlementEntries({
    kind: verdict,
    workerBps,
    job,
    assignment,
    at,
  }).find((candidate) => candidate.to === `PAYABLE:${assignment.workerId}`);
  return entry?.amount ?? 0;
}
