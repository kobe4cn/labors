// 定位保存期限（GLOSSARY：Check-in / Completion Evidence；#40 决定
// 「定位保存期限选 A」、父票 #212）：定位是隐私数据，Acceptance 后或
// Dispute 结案后满一定期限就清空，照片和水印不动。本模块判断两条
// 分支（#462 Acceptance、#463 Dispute 结案），把到期 Assignment 的
// 两组定位（Check-in 的 checkInLocation 与 Completion Evidence 的
// evidence.location，存储里共 8 列）连同对应 Job 的取货/送达坐标
// （#1831，ADR 0017）清掉；清理时按当时还存着的坐标把距离档算好
// 落库（#3325 第 7 项，distanceBandOf），让「清理过」和「从未提供」
// 分得开。脚本入口与日志在 #464。

import type { DisputeStore } from "./dispute";
import type { LatLng } from "./geo";
import { distanceBandOf, locationCheckTarget } from "./location-check";
import type { LocationCheckPhase } from "./location-check";
import type { DistanceBand, Job, Repository } from "./ports";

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
 * 一相的距离档（#3325 第 7 项）：有精确坐标（locationCheckTarget 的
 * target）就按当时还存着的两边坐标算真实档位；没有（suburb 中心点
 * 估算 / unknown、Job 找不到、Job 坐标已在先前清理中被清）按 ADR 0017
 * 不做判定，记 unavailable。fix 是清理前的定位（DistanceBand 落库后
 * 坐标即被清掉，不回传给调用方，也不进日志）。
 */
function distanceBandForPhase(
  job: Job | undefined,
  phase: LocationCheckPhase,
  fix: LatLng,
): DistanceBand {
  if (job === undefined) return "unavailable";
  const { target } = locationCheckTarget(job, phase);
  if (target === undefined) return "unavailable";
  return distanceBandOf(target, fix);
}

/**
 * 清掉保存期限已到的定位：Acceptance（acceptedAt）已到期、或 Dispute
 * 已结案（resolvedAt）满 90 天的 Assignment，把它们的两组定位交给仓库
 * 清空；对应 Job 的取货/送达坐标（#1831，发布时写入一次）一并清空。
 * 清理前先按当时还存着的坐标算好每相的距离档（#3325 第 7 项），随
 * 清理写入——坐标清掉之后就再也算不出来了。返回清掉的条数——
 * Assignment 条数与 Job 条数之和，原来没有定位 / 坐标的不算，所以重复
 * 执行返回 0。两条分支命中同一个 Assignment 时也只算一条；同一张 Job
 * 的多条到期 Assignment 去重后只清一次。只动定位、坐标与距离档，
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
  // 读取走窄查询（#3542，端口见 #3540）：时间一侧的截止恰好
  // now − 90 天——isLocationExpired 是「now − acceptedAt >= 期限
  // （含）」，等价于 acceptedAt <= now − 期限，所以到期行一条不漏；
  // ids 一侧收结案 Dispute 引用的行，不受时间限制。下面的过滤原样
  // 保留作二次过滤，不做整表读。
  const assignments = await deps.repo.listAssignmentsAcceptedBeforeOrIds(
    new Date(now.getTime() - LOCATION_RETENTION_MS),
    [...disputeResolvedExpiredIds],
  );
  // 「到期」集合不带「有定位」条件：Job 坐标跟着 jobId 清（#1831），
  // Assignment 自己两组定位都没有时，Job 的坐标仍可能要清。
  const expired = assignments.filter((assignment) => {
    const acceptanceExpired =
      assignment.acceptedAt !== undefined &&
      isLocationExpired(assignment.acceptedAt, now);
    return (
      acceptanceExpired || disputeResolvedExpiredIds.has(assignment.id)
    );
  });
  // Assignment 的两组定位仍只清「到期且有定位」的；距离档只给确实
  // 有定位的相（Worker 从没给定位的相保持「未提供」）。
  const clearable = expired.filter(
    (assignment) =>
      assignment.checkInLocation !== undefined ||
      assignment.evidence?.location !== undefined,
  );
  // 距离档必须在清 Job 坐标（clearJobCoordinates）之前算：对比点就
  // 是 Job 上还存着的坐标。只在确实有带定位的到期记录时读一次全表
  // Job 建 Map（查询次数固定，不逐条 getJob）。
  const bands = new Map<
    string,
    { checkIn?: DistanceBand; evidence?: DistanceBand }
  >();
  if (clearable.length > 0) {
    const jobs = new Map(
      (await deps.repo.listJobs()).map((job) => [job.id, job]),
    );
    for (const assignment of clearable) {
      const job = jobs.get(assignment.jobId);
      const band: { checkIn?: DistanceBand; evidence?: DistanceBand } = {};
      if (assignment.checkInLocation !== undefined) {
        band.checkIn = distanceBandForPhase(
          job,
          "checkIn",
          assignment.checkInLocation,
        );
      }
      if (assignment.evidence?.location !== undefined) {
        band.evidence = distanceBandForPhase(
          job,
          "evidence",
          assignment.evidence.location,
        );
      }
      bands.set(assignment.id, band);
    }
  }
  // 先清 Assignment 定位（距离档同一条 UPDATE 写入），再清 Job 坐标：
  // 两步不在一个事务里，若反过来、中途失败，重跑时 Job 坐标已空，
  // 距离档只能记 unavailable；按这个顺序中途失败，重跑只剩 Job 坐标
  // 要清，已写的距离档不受影响。
  const clearedAssignments = await deps.repo.clearAssignmentLocations(
    clearable.map((assignment) => assignment.id),
    bands,
  );
  // Job 坐标按 jobId 一次清完（不随全表 Job 数量增长）；同一张 Job 的
  // 多条到期 Assignment 只清一次。
  const jobIds = [...new Set(expired.map((assignment) => assignment.jobId))];
  const clearedJobs = await deps.repo.clearJobCoordinates(jobIds);
  return clearedAssignments + clearedJobs;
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
  // #1831 起一并清 Job 坐标：措辞不只说 Assignment，仍只打条数。
  log(`已清空 ${count} 条定位（Assignment 定位与 Job 坐标）`);
  return count;
}
