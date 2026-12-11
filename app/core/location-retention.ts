// 定位保存期限（GLOSSARY：Check-in / Completion Evidence；#40 决定
// 「定位保存期限选 A」、父票 #212）：定位是隐私数据，Acceptance 后或
// Dispute 结案后满一定期限就清空，照片和水印不动。本模块判断两条
// 分支（#462 Acceptance、#463 Dispute 结案），把到期 Assignment 的
// 两组定位（Check-in 的 checkInLocation 与 Completion Evidence 的
// evidence.location，存储里共 8 列）清掉。脚本入口与日志在 #464。

import type { DisputeStore } from "./dispute";
import type { Repository } from "./ports";

/** 期限起点（Acceptance 或 Dispute 结案）之后定位再保留多久：满 90 天
 * 清空（按毫秒，不按日历天）。 */
export const LOCATION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * 定位保存期限是否已到：距起点（Acceptance 或 Dispute 结案）满 90 天
 * （含）为真，差 1ms 仍为假。
 */
export function isLocationExpired(since: Date, now: Date): boolean {
  return now.getTime() - since.getTime() >= LOCATION_RETENTION_MS;
}

/**
 * 清掉保存期限已到的定位：Acceptance（acceptedAt）已到期、或 Dispute
 * 已结案（resolvedAt）满 90 天，且至少有一组定位的 Assignment，把它们的
 * 两组定位交给仓库清空，返回清掉的条数（原来没有定位的不算，所以重复
 * 执行返回 0）。两条分支命中同一个 Assignment 时也只算一条；只动定位，
 * 照片、状态、金额、acceptedAt 等一概不动。
 */
export async function purgeExpiredLocations(
  deps: { repo: Repository; disputes: DisputeStore },
  now: Date,
): Promise<number> {
  const disputeResolvedExpiredIds = new Set(
    (await deps.disputes.listAll())
      .filter(
        (dispute) =>
          dispute.resolvedAt !== undefined &&
          isLocationExpired(dispute.resolvedAt, now),
      )
      .map((dispute) => dispute.assignmentId),
  );
  const assignments = await deps.repo.listAssignments();
  const expiredIds = assignments
    .filter((assignment) => {
      const acceptanceExpired =
        assignment.acceptedAt !== undefined &&
        isLocationExpired(assignment.acceptedAt, now);
      return (
        (acceptanceExpired ||
          disputeResolvedExpiredIds.has(assignment.id)) &&
        (assignment.checkInLocation !== undefined ||
          assignment.evidence?.location !== undefined)
      );
    })
    .map((assignment) => assignment.id);
  return deps.repo.clearAssignmentLocations(expiredIds);
}

/**
 * 手动清理入口（#464 的 npm script）共用的包装：执行
 * purgeExpiredLocations，日志只打清理条数一行——不含坐标、Assignment /
 * Job 的 id 等任何明细（#40 决定 3：地址和定位不进日志）。日志格式只在
 * 这一处定义，调用方只挑输出通道（CLI 用 console.log）。
 */
export async function runLocationPurge(
  deps: { repo: Repository; disputes: DisputeStore },
  now: Date,
  log: (line: string) => void,
): Promise<number> {
  const count = await purgeExpiredLocations(deps, now);
  log(`已清空 ${count} 条 Assignment 的定位`);
  return count;
}
