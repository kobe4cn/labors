/**
 * Job 对 Worker 的可见性判定（#386，ADR 0009，GLOSSARY「Service Area」）。
 * 纯函数，接入命令层（listOpenJobs 过滤）在 #387。
 *
 * 三个条件全满足才可见：
 * 1. Category 匹配：Job 的 category.categoryId 在 Worker 的 categoryIds 里；
 * 2. Equipment 满足：Worker 拥有 Job 要求的全部 Equipment，Job 不要求
 *    （undefined 或空数组）视为满足；
 * 3. 在 Service Area 内：Job 的 suburb 与 Worker 的常驻 suburb 都能在
 *    中心点表里查到，且两点 haversine 距离不超过半径（正好等于半径算
 *    可见，ADR 0009）。
 *
 * Reliability 限制的是 Grab，不参与可见性判定（GLOSSARY
 * 「Reliability」）。Credential 的可抢列表过滤（#718）也不在这里：
 * 在命令层的 visibleOpenJobsForWorker（app/auth/commands.ts），本函数
 * 本身不看 Credential——getJob 与 grab 前的可见性预检共用它，塞进来
 * 详情页会变 404、grab 的 credentialMissing 变 404。不判断
 * job.status：调用方（listOpenJobs）已按 open 过滤。常驻 suburb 属于
 * 位置隐私数据（ports.ts），不写进日志或错误信息。
 */
import { haversineKm } from "./geo";
import { lookupSuburb } from "./nz-suburbs";
import type { EquipmentId } from "./equipment";
import type { WorkerProfile } from "./ports";

/**
 * 可见性判定实际用到的 Job 字段子集（#1612）：调用方可能还没有完整
 * Job——发单页确认步骤的候选判定在发布前用表单值拼，只有 categoryId、
 * 没有完整 CategorySnapshot。完整 Job 结构兼容（Job 满足本接口）。
 */
export interface VisibilityJob {
  /** 判定只看 categoryId，不需要完整 CategorySnapshot。 */
  category?: { categoryId: string };
  /** 旧 Job / 表单阶段没有该键时视为不要求（判定同 Job 上的注释）。 */
  requiredEquipment?: EquipmentId[];
  addressSuburb?: string;
  addressCity?: string;
}

export function isJobVisibleToWorker(
  profile: WorkerProfile | undefined,
  job: VisibilityJob,
): boolean {
  // Worker 没填资料：所有 Job 都不可见。
  if (profile === undefined) return false;
  // #173 之前的旧 Job 没有 Category 快照，显式判断，不靠 includes(undefined)。
  if (job.category === undefined) return false;
  if (!profile.categoryIds.includes(job.category.categoryId)) return false;
  const requiredEquipment = job.requiredEquipment ?? [];
  if (!requiredEquipment.every((e) => profile.equipment.includes(e))) {
    return false;
  }
  const jobCenter = lookupSuburb(job.addressSuburb, job.addressCity);
  const homeCenter = lookupSuburb(profile.homeSuburb, profile.homeCity);
  // 任一 suburb 查不到都不可见：不降级到城市中心点（ADR 0009）。
  if (jobCenter === undefined || homeCenter === undefined) return false;
  return haversineKm(homeCenter, jobCenter) <= profile.radiusKm;
}
