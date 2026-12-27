// Auto-Grab Rule 与一张 Job 的符合判断（#1949，ADR 0014）：纯函数，
// #1114 的调度规则子票调用它决定要不要替 Worker Grab。四个条件都满足
// 才符合，按 Category → 地区 → 价格 → 时段的顺序返回第一个不符合的
// 原因，调度与测试都能逐条看。不查库、不读当前时刻、不 import
// job-distance / nz-suburbs：距离由调用方用 jobDistancesKm(profile, job)
// （app/core/job-distance.ts）算好传入，qualify 的 Category 集合由调用方
// 用 qualifiedCategoryIds 算好传入——把 suburb 表留在服务端，前端包里
// 不带。被 Ban（GLOSSARY「Worker Ban」，#1493 决定 6）与规则的
// enabled 开关由调度进程先判断，不在这四个条件里。规则本身的格式
// （"HH:MM"、days 取值等）由命令层校验，这里不重复校验。slotMode
// availability（#3113）时 slot 条件改按可工作时间判：本地换算（星期、
// 时段比较）统一用 worker-availability 的 localWeekday /
// windowFitsAvailability，不在本文件再抄一份。

import { localDayKey } from "../i18n/datetime";
import { localTimeOfDay } from "./quiet-hours";
import type {
  AutoGrabRule,
  Job,
  WorkerAvailability,
  WorkerProfile,
} from "./ports";
import { localWeekday, windowFitsAvailability } from "./worker-availability";
import { isJobVisibleToWorker } from "./worker-visibility";

/** 不符合的原因，按判断顺序：Category / 地区或距离 / 最低价格 / 每周时段。 */
export type AutoGrabMatchReason = "category" | "area" | "price" | "slot";

/** autoGrabRuleMatches 的结果：符合，或不符合及原因。 */
export type AutoGrabMatchResult =
  | { ok: true }
  | { ok: false; reason: AutoGrabMatchReason };

/** 调用方算好传进来的上下文：本函数自己不查库。 */
export interface AutoGrabMatchContext {
  /** Worker 资料；serviceArea 模式交给 isJobVisibleToWorker 判地区。 */
  profile: WorkerProfile | undefined;
  /** Worker 已获资格的 Category id（qualifiedCategoryIds 的结果）。 */
  qualifiedCategoryIds: readonly string[];
  /**
   * Job 取货地址到 Worker 常驻地的距离（km）；地址没有门牌级坐标
   * （ADR 0017 / 0009）算不出来时为 undefined，maxDistance 模式下
   * 不符合，不降级。
   */
  distanceKm: number | undefined;
  /**
   * Worker 的可工作时间（#3113）：slotMode availability 时给
   * windowFitsAvailability 判 slot；没存过（undefined）= 不限制。
   * 调度一轮按全部规则的 Worker 批量读一次后传入（auto-grab-rule），
   * 本函数自己不查库。
   */
  availability?: WorkerAvailability;
}

/**
 * 判定一条 Auto-Grab Rule 是否符合一张 Job。四个条件：
 * 1. Category：Job 的 Category 同时在规则的 categoryIds 和 Worker 已获
 *    资格的集合里——Worker 失去资格后，规则里残留的 Category 不算；
 * 2. 地区：serviceArea 模式复用 isJobVisibleToWorker（含 Equipment 与
 *    Service Area）；maxDistance 模式看传入的距离（等于上限也算符合，
 *    算不出距离就不符合，ADR 0009 不降级），并且同样要求 Worker 拥有 Job
 *    要求的全部 Equipment；
 * 3. 最低价格：job.price >= rule.minPriceCents，等于也算符合；
 * 4. 每周时段：slotMode availability（#3113）按可工作时间判——
 *    windowFitsAvailability（#3110）：没存过 = 不限制，跨本地日与落在
 *    不可用日期不符合，须完整落在当天同一段（两端都含）；跟随时规则
 *    自身的 days / startTime / endTime 不看。custom（缺省，存量行读回
 *    也是 custom）按原来的规则时段判：Time Window 的起止必须在同一个
 *    Pacific/Auckland 本地日，这一天在 days 里（0=周日），且
 *    startTime <= 窗口开始、窗口结束 <= endTime，两端都含。跨本地日的
 *    Time Window 一律不符合（#1114 的 decided 评论：宁可少抢，以后放宽
 *    代价小）。
 */
export function autoGrabRuleMatches(
  rule: AutoGrabRule,
  job: Job,
  ctx: AutoGrabMatchContext,
): AutoGrabMatchResult {
  const categoryId = job.category?.categoryId;
  if (
    categoryId === undefined ||
    !rule.categoryIds.includes(categoryId) ||
    !ctx.qualifiedCategoryIds.includes(categoryId)
  ) {
    return { ok: false, reason: "category" };
  }

  if (rule.areaMode === "serviceArea") {
    if (!isJobVisibleToWorker(ctx.profile, job)) {
      return { ok: false, reason: "area" };
    }
  } else if (
    // maxDistanceKm 在该模式下由命令层保证有值；这里仍显式判缺——
    // 缺键（脏规则）时宁可少抢，不做无校验的断言。
    rule.maxDistanceKm === undefined ||
    ctx.distanceKm === undefined ||
    ctx.distanceKm > rule.maxDistanceKm ||
    // 最大距离只代替 Service Area，不代替 Equipment（GLOSSARY「Equipment」：
    // 缺 Job 要求的任一项连 Job 都看不到）。没有 Profile 视为一项都没有。
    !(job.requiredEquipment ?? []).every((equipment) =>
      (ctx.profile?.equipment ?? []).includes(equipment),
    )
  ) {
    return { ok: false, reason: "area" };
  }

  if (job.price < rule.minPriceCents) {
    return { ok: false, reason: "price" };
  }

  // 跟随可工作时间（#3113）：slot 条件整体换掉，规则自身的
  // days / startTime / endTime 不参与。不符合原因仍是 slot。
  if (rule.slotMode === "availability") {
    return windowFitsAvailability(ctx.availability, job.timeWindow)
      ? { ok: true }
      : { ok: false, reason: "slot" };
  }

  const { start, end } = job.timeWindow;
  if (localDayKey(start) !== localDayKey(end)) {
    return { ok: false, reason: "slot" };
  }
  const weekday = localWeekday(start);
  if (weekday === undefined || !rule.days.includes(weekday)) {
    return { ok: false, reason: "slot" };
  }
  const windowStart = localTimeOfDay(start);
  const windowEnd = localTimeOfDay(end);
  if (windowStart < rule.startTime || windowEnd > rule.endTime) {
    return { ok: false, reason: "slot" };
  }
  return { ok: true };
}
