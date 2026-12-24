import type { IdentityVerificationStore } from "./identity-verification";
import type { PhotoStore } from "./ports";

/**
 * 证件照与工作权利证明文件的保留规则（#2524、#2755，ADR 0021 / 0023）：
 * Worker 最后一次活动满 12 个月后，调度进程（advanceToNow 的
 * exclusive("advance") 锁内）删除该 Worker 的全部证件照与工作权利证明
 * 文件——只删照片对象并写下删除时刻，核验结果、证件类型、有效期、
 * 法定姓名 / 证件号码密文、工作权利类型与到期日、审核记录都保留，
 * 自拍（头像）不删。删除时机上线前需律师确认（#512）；「最后一次活动」
 * 与「不删」的排除口径在 idPhotoPurgeDueWorkerIds 的两个实现里。
 *
 * 顺序：先删照片对象、全部成功后再写删除时刻——中途失败时照片已不在、
 * 但删除时刻没写，下一轮 undeletedIdPhotosFor / undeletedWorkRightsProofsFor
 * 仍查得到、能补上标记（反过来的顺序会留下「标记已写、照片还在」的悬空
 * 引用）。每个 Worker 单独兜住异常：一个失败不影响同一轮其他 Worker，
 * 失败者下一轮重试；日志只写 workerId 与错误类型——ref 与错误 message
 * 可能含隐私，不进日志。候选查询抛错同样只记日志后返回，不能把错误抛出
 * 规则（会中断 advanceToNow 同一轮里排在后面的规则）。
 */

/** 每轮最多处理的 Worker 数：候选查询一条 SQL 按 workerId 升序截断。 */
const BATCH_SIZE = 200;

/**
 * 「满 12 个月」的 cutoff：now 往前 12 个 UTC 日历月。2 月 29 日回退一年
 * 时前一年没有 2 月 29 日，JS setUTCFullYear 会溢出到 3 月 1 日——那会让
 * cutoff 变晚、删除提前一天，所以溢出时退回到 2 月 28 日（只会晚删）。
 */
export function idPhotoPurgeCutoff(now: Date): Date {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
  if (cutoff.getUTCMonth() !== now.getUTCMonth()) cutoff.setUTCDate(0);
  return cutoff;
}

export function identityPhotoPurgeRule(deps: {
  store: IdentityVerificationStore;
  photos: PhotoStore;
}): (now: Date) => Promise<void> {
  return async (now: Date) => {
    let dueWorkerIds: string[];
    try {
      dueWorkerIds = await deps.store.idPhotoPurgeDueWorkerIds(
        idPhotoPurgeCutoff(now),
        BATCH_SIZE,
      );
    } catch (error) {
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(`identity photo purge candidate query failed: ${errorName}`);
      return;
    }
    for (const workerId of dueWorkerIds) {
      try {
        const undeleted = await deps.store.undeletedIdPhotosFor(workerId);
        for (const { idPhotoRef } of undeleted) {
          await deps.photos.delete(idPhotoRef);
        }
        for (const { id } of undeleted) {
          await deps.store.markIdPhotoDeleted(id, now);
        }
        // 工作权利证明与证件照同一套删除顺序（#2755）：先删对象、后写
        // 标记；证件照已删、证明未删的 Worker 靠放宽后的候选查询进本轮。
        const proofs = await deps.store.undeletedWorkRightsProofsFor(workerId);
        for (const { workRightsProofRef } of proofs) {
          await deps.photos.delete(workRightsProofRef);
        }
        for (const { id } of proofs) {
          await deps.store.markWorkRightsProofDeleted(id, now);
        }
      } catch (error) {
        // 只写 workerId 与错误类型：ref、错误 message 可能含隐私。
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(`identity photo purge failed for worker ${workerId}: ${errorName}`);
      }
    }
  };
}
