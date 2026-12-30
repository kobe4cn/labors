/**
 * 列表卡片的大约距离（#1828，ADR 0009 / ADR 0017）：Job 所在 suburb
 * 的中心点到 Worker 常驻 suburb 的中心点，haversine 大圆距离，原始
 * km（取整与文案在展示层，见 distance-rounding.ts / i18n/distance-format.ts）。
 *
 * 送货单的「约到取货点」距离与可见性判定用同一个点（取货地址即 Job
 * 的 address 四字段，ADR 0009 / #12 决定 2）；另算「取货到送达」的
 * 估算，两个 suburb 中心点。不显示精确坐标对应的距离（ADR 0017：
 * Grab 前只按 suburb 中心点算）。
 *
 * 只用 suburb 级数据，调用方不能从这里拿到 street / postcode / 门牌级
 * 坐标——本函数在裁剪前、服务端调用，往返回值里只写数字（ADR 0019 起
 * 送达 suburb / city 在浏览开放 Job 时对 Worker 可见，但街道门牌、
 * 邮编、Pickup Reference 仍是 restricted，见 app/core/job-view.ts）。
 *
 * 本模块带着 nz-suburbs 大表，只能在服务端动态 import()（app/auth/
 * commands.ts 的 visibleOpenJobsForWorker）；路由和 i18n 只引用
 * distance-rounding.ts。
 */
import { haversineKm } from "./geo";
import { lookupSuburb } from "./nz-suburbs";
import type { Job, WorkerProfile } from "./ports";

export interface JobDistances {
  /** Job（送货单即取货点）suburb 中心点到 Worker 常驻 suburb 中心点。 */
  toJobKm?: number;
  /** 送货单：取货 suburb 中心点到送达 suburb 中心点的估算。 */
  pickupToDropoffKm?: number;
}

/**
 * 算一张 Job 的两个距离。各键独立：自己那两个 suburb 都查得到中心点
 * 才写键（任一查不到就不写，宁可少展示，ADR 0009 不降级到城市中心
 * 点）；非送货单不写 pickupToDropoffKm。调用方在 jobViewFor 裁剪前
 * 调（拿到的是完整 Job），只把数字带出。入参只要求地址四字段和
 * categoryId（#3365）：抢单列表在只读快照事务里对窄列候选
 *（OpenJobCandidate）逐张算，完整 Job 结构兼容。
 */
export function jobDistancesKm(
  profile: WorkerProfile | undefined,
  job: Pick<Job, "addressSuburb" | "addressCity" | "dropoffSuburb" | "dropoffCity"> & {
    category?: { categoryId: string };
  },
): JobDistances {
  const result: JobDistances = {};
  const pickupCenter = lookupSuburb(job.addressSuburb, job.addressCity);
  if (pickupCenter === undefined) return result;
  const homeCenter =
    profile === undefined
      ? undefined
      : lookupSuburb(profile.homeSuburb, profile.homeCity);
  if (homeCenter !== undefined) {
    result.toJobKm = haversineKm(homeCenter, pickupCenter);
  }
  // 送货单才有「取货到送达」（别的 Category 没有送达地址字段，#474）。
  if (job.category?.categoryId !== "delivery") return result;
  const dropoffCenter = lookupSuburb(job.dropoffSuburb, job.dropoffCity);
  if (dropoffCenter !== undefined) {
    result.pickupToDropoffKm = haversineKm(pickupCenter, dropoffCenter);
  }
  return result;
}
