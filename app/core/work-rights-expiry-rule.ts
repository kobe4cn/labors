import { localDayKey } from "../i18n/datetime";
import type { IdentityVerificationStore } from "./identity-verification";
import type { Notifier } from "./ports";

/**
 * 签证到期通知规则（#2759，ADR 0023）：调度进程（advanceToNow 的
 * exclusive("advance") 锁内）给签证已过期的 Worker 发一条
 * workRightsExpired 站内通知，提醒重新提交。门槛本身读时判定
 *（currentWorkRights 不含过期记录，#2756），本规则只负责通知。
 *
 * 顺序：先发通知、成功后再条件写 work_rights_expiry_notified_at——发送
 * 失败不写标记，失败者下一轮重试（票面验收标准 2）。规则在锁内顺序
 * 执行，多实例不会并发跑同一轮（advance.ts）；条件更新只作并发兜底。
 * 每个 Worker 单独兜住异常，候选查询抛错也只记日志后整轮返回——规则
 * 抛错会中断 advanceToNow 同一轮里排在后面的规则。日志只写 workerId
 * 与错误类型：签证号不读不传（#27 的红线），到期日与错误 message 可能
 * 含隐私，不进日志；通知 payload 只带 visaExpiresOn。
 */
export function workRightsExpiryRule(deps: {
  store: Pick<
    IdentityVerificationStore,
    "expiredWorkRightsToNotify" | "markWorkRightsExpiryNotified"
  >;
  notifier: Notifier;
}): (now: Date) => Promise<void> {
  return async (now: Date) => {
    const today = localDayKey(now);
    let candidates: { id: string; workerId: string; visaExpiresOn: string }[];
    try {
      candidates = await deps.store.expiredWorkRightsToNotify(today);
    } catch (error) {
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(`workRightsExpiryRule: candidate query failed: ${errorName}`);
      return;
    }
    for (const candidate of candidates) {
      try {
        await deps.notifier.publish(candidate.workerId, {
          kind: "workRightsExpired",
          visaExpiresOn: candidate.visaExpiresOn,
        });
        await deps.store.markWorkRightsExpiryNotified(candidate.id, now);
      } catch (error) {
        // 只写 workerId 与错误类型：到期日、错误 message 可能含隐私。
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(
          `workRightsExpiryRule: notify failed for worker ${candidate.workerId}: ${errorName}`,
        );
      }
    }
  };
}
