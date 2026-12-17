/**
 * 返修单的门牌地址下发规则（#1596，ADR 0017「返修单被指派人」）：
 * 「成交后给接单 Worker」扩展到质保 Claim 另派的返修单——返修要上门，
 * 被指派的 Worker 在 assigned / submitted 时能看到 Job 主地址；返修单
 * 结束（completed / timedOut / cancelled）后收回，只剩城区。
 * 纯函数：资格判定在这里，路由只照结果下发，不自己拼规则。
 *
 * 隐私（ADR 0009 / #40）：地址和拼出的地图链接不进日志。送货类 Job 的
 * 送达地址（dropoff*）按同一条规则经 repairDropoffFor 另行下发（#1682）。
 * 地址已按 90 天保留期清除（Job 地址的
 * 清空尚未实现，见 ADR 0017「保存期限」；清空后 PG 读出来没有
 * addressStreet 键）时返回 "purged"，页面提示联系运营——被另派的
 * Worker 和 Requester 之间没有聊天，联系不上 Requester。
 */

import {
  ACTIVE_WARRANTY_REPAIR_STATUSES,
  type WarrantyRepair,
} from "./warranty-claim";
import type { Job } from "./ports/job";

/** 下发给返修单被指派 Worker 的主地址；street 一定有值，其余可选。 */
export type RepairAddress = {
  street: string;
  suburb?: string;
  city?: string;
  postcode?: string;
};

export function repairAddressFor(
  repair: Pick<WarrantyRepair, "status" | "workerId">,
  viewerId: string,
  job: Pick<
    Job,
    "addressStreet" | "addressSuburb" | "addressCity" | "addressPostcode"
  >,
): RepairAddress | "purged" | null {
  // 不是这张返修单的被指派 Worker（含原 Worker、别的 Worker），或返修单
  // 已结束：不下发，调用方按自己的门禁处理（路由是 404 / 不带键）。
  if (
    repair.workerId !== viewerId ||
    !ACTIVE_WARRANTY_REPAIR_STATUSES.includes(repair.status)
  ) {
    return null;
  }
  // 地址已按保留期清除：只给城区，页面提示联系运营。
  if (job.addressStreet === undefined) {
    return "purged";
  }
  return {
    street: job.addressStreet,
    suburb: job.addressSuburb,
    city: job.addressCity,
    postcode: job.addressPostcode,
  };
}

/**
 * 送货类 Job 的送达地址（#1682，ADR 0017「返修单被指派人」）：货送坏了的
 * 返修多半要去送达地址，资格判定与 repairAddressFor 同一条规则（assigned /
 * submitted 时下发给被指派的 Worker，结束后收回）。判别送货类只看
 * dropoffStreet 是否存在，不用 evidenceType（moving 也是 pickup-delivery
 * 但不存 dropoff*）。主地址已按保留期清除时一并不下发——页面已按主地址的
 * "purged" 提示联系运营，不另加提示；非送货类（没有 dropoffStreet）同样
 * 不下发。返回值形状与 RepairAddress 相同，路由照 repairAddressFor 的
 * 写法下发。
 */
export function repairDropoffFor(
  repair: Pick<WarrantyRepair, "status" | "workerId">,
  viewerId: string,
  job: Pick<
    Job,
    | "addressStreet"
    | "dropoffStreet"
    | "dropoffSuburb"
    | "dropoffCity"
    | "dropoffPostcode"
  >,
): RepairAddress | null {
  if (
    repair.workerId !== viewerId ||
    !ACTIVE_WARRANTY_REPAIR_STATUSES.includes(repair.status)
  ) {
    return null;
  }
  if (job.addressStreet === undefined || job.dropoffStreet === undefined) {
    return null;
  }
  return {
    street: job.dropoffStreet,
    suburb: job.dropoffSuburb,
    city: job.dropoffCity,
    postcode: job.dropoffPostcode,
  };
}
