// 自动抢单的暂停通知规则（#1956，ADR 0014「Reliability 掉到门槛以下时
// 规则自动暂停」）：advanceToNow 每一轮检查所有启用的 Auto-Grab Rule，
// Worker 的 Reliability 掉到门槛以下（autoGrabEligibility 的原因是
// reliabilityLow）时，规则视为自动暂停，给 Worker 发一次 autoGrabPaused
// 站内通知（#1951）。同一次下跌期间不重复通知：靠 #1955 的「暂停已通
// 知」标记，markAutoGrabPauseNotified 只在标记为空时写入并返回 true，
// 并发下也只有一个调用发出通知。Worker 恢复资格（判定为 ok）后清掉标
// 记，以后再跌时再通知一次。被 Ban 的 Worker 什么都不做、不发也不清
//（#1956 的 decided 评论，选项 A）：被 Ban 不是「恢复资格」，Ban 解除
// 后 Reliability 仍然偏低时标记还在，不会再通知一次。
//
// 「已暂停」本身仍由 enabled 加资格判断实时算出（#1908），本规则不改
// enabled——改了页面会显示「已停用」而不是「已暂停」。暂停期间 #1953
// 的自动抢单规则已经按资格把他排除在外，本规则只负责通知与标记。
//
// newcomer 在查 Reliability 之前跳过：不查、不发、也不清标记（查询预
// 算：每轮 5 次批量读，另外每个启用规则、不是 newcomer、没被 Ban 的
// Worker 各一次 getReliability）。getReliability 走 settle 懒取的组装
// 结果（写法照 auto-grab-rule.ts），按当前时刻现算，恢复靠 90 天窗口
// 在读取时自动生效。单个 Worker 兜住异常只记日志：一条失败不拖垮同一
// 轮的其他 Worker（安全与部署约定）。规则跑在 advanceToNow 的
// exclusive("advance") 锁里，内部不能再调 repo.exclusive，否则死锁。

import { autoGrabEligibility } from "./auto-grab-eligibility";
import { isCredentialValid } from "./credential";
import type { Marketplace } from "./marketplace";
import type { Notifier, Repository } from "./ports";
import { tierOf } from "./tier";

export function autoGrabPauseRule(deps: {
  repo: Repository;
  notifier: Notifier;
  /**
   * 懒取 Marketplace（写法照 auto-grab-rule.ts）：资格判定用它的
   * getReliability。不直接拿实例是让生产接线能闭包引用组装结果，避开
   * 「单例在组装完成前被引用」的时序。
   */
  settle: () => Pick<Marketplace, "getReliability">;
}): (now: Date) => Promise<void> {
  return async (now: Date) => {
    // 批量读，每轮固定次数，不随 Worker 数增长（查库预算）。
    const [config, rules, tierInputs, tierRules, workersWithBan] = await Promise.all([
      deps.repo.getAutoGrabConfig(),
      deps.repo.listEnabledAutoGrabRules(),
      deps.repo.listWorkerTierInputs(),
      deps.repo.listTierRules(),
      deps.repo.listWorkersWithBan(now),
    ]);
    const tierInputByUser = new Map(tierInputs.map((input) => [input.userId, input]));
    const banned = new Set(
      workersWithBan.filter((worker) => worker.ban !== null).map((worker) => worker.id),
    );
    for (const rule of rules) {
      try {
        const workerId = rule.workerId;
        // 资料与 Tier 输入是两条查询、不是同一份快照（同 auto-grab-rule
        // 的口径）：没有 Tier 输入的人按零统计兜底，算 newcomer。
        const tierInput = tierInputByUser.get(workerId) ?? {
          userId: workerId,
          stats: { completedJobs: 0, averageRating: null, ratingCount: 0 },
          credentials: [],
        };
        const hasCredential = tierInput.credentials.some((credential) =>
          isCredentialValid(credential, now),
        );
        const { tier } = tierOf(tierInput.stats, tierRules, hasCredential);
        // newcomer 连启用资格都没有（autoGrabEligibility 的 newcomer 分
        // 支），先挡掉，不为他们查 Reliability：不查、不发、不清标记。
        if (tier === "newcomer") continue;
        // 被 Ban 的也在查 Reliability 之前跳过：不发也不清（decided 选
        // 项 A），下面传给 autoGrabEligibility 的 banned 恒为 false。
        if (banned.has(workerId)) continue;
        const { score } = await deps.settle().getReliability(workerId);
        const eligibility = autoGrabEligibility(
          { tier, reliability: score, banned: false },
          config.minReliability,
        );
        if (eligibility.ok) {
          // 恢复资格：清掉标记，下次再跌时能再通知一次。
          await deps.repo.clearAutoGrabPauseNotified(workerId);
        } else if (eligibility.reason === "reliabilityLow") {
          // 条件写保证同一次下跌只通知一次；publish 失败只记日志，不回
          // 滚标记（下一轮 mark 返回 false，不会重发）。
          const marked = await deps.repo.markAutoGrabPauseNotified(workerId, now);
          if (marked) {
            await deps.notifier.publish(workerId, { kind: "autoGrabPaused" });
          }
        }
      } catch (error) {
        // 只写 worker id 与错误类型：message 可能含手机号等隐私。
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(
          `auto grab pause check failed for worker ${rule.workerId}: ${errorName}`,
        );
      }
    }
  };
}
