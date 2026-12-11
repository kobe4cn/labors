// 定位保存期限（GLOSSARY：Check-in / Completion Evidence；#40 决定
// 「定位保存期限选 A」、父票 #212）：定位是隐私数据，Acceptance 后
// 满一定期限就清空，照片和水印不动。本模块是 Acceptance 分支：
// 把 acceptedAt 已满 90 天的 Assignment 的两组定位（Check-in 的
// checkInLocation 与 Completion Evidence 的 evidence.location，存储里
// 共 8 列）清掉。Dispute 结案分支在 #463，脚本入口与日志在 #464。

import type { Repository } from "./ports";

/** Acceptance 后定位再保留多久：满 90 天清空（按毫秒，不按日历天）。 */
export const LOCATION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * 定位保存期限是否已到：距 Acceptance 满 90 天（含）为真，
 * 差 1ms 仍为假。
 */
export function isLocationExpired(acceptedAt: Date, now: Date): boolean {
  return now.getTime() - acceptedAt.getTime() >= LOCATION_RETENTION_MS;
}

/**
 * 清掉保存期限已到的定位：筛出 acceptedAt 已设置、已到期、且至少有
 * 一组定位的 Assignment，把它们的两组定位交给仓库清空，返回清掉
 * 的条数（原来没有定位的不算，所以重复执行返回 0）。只动定位，
 * 照片、状态、金额、acceptedAt 等一概不动。
 */
export async function purgeExpiredLocations(
  deps: { repo: Repository },
  now: Date,
): Promise<number> {
  const assignments = await deps.repo.listAssignments();
  const expiredIds = assignments
    .filter(
      (assignment) =>
        assignment.acceptedAt !== undefined &&
        isLocationExpired(assignment.acceptedAt, now) &&
        (assignment.checkInLocation !== undefined ||
          assignment.evidence?.location !== undefined),
    )
    .map((assignment) => assignment.id);
  return deps.repo.clearAssignmentLocations(expiredIds);
}
