// Worker 资料完整度（#1535）：接单列表（/worker/jobs）的引导提示按它
// 判断——资料决定可见性过滤（Category、Equipment、距离，ADR 0009），
// 没填全的 Worker 什么 Job 都看不到，列表顶部要提示先去 /worker/me 填。
// Equipment 不计入（票面口径：提示只看 suburb 与 Category）。
import type { WorkerProfile } from "../core/ports/worker-profile";

/**
 * 资料是否填全：有资料行、常驻 suburb 非空白（trim 后）、且至少勾了
 * 一个 Category。radiusKm / equipment 不计入——radius 是表单必填项，
 * 资料行存在即合法；Equipment 只是可见性过滤的另一个条件，不在票面
 * 口径里。
 */
export function isWorkerProfileComplete(
  profile: WorkerProfile | undefined,
): boolean {
  if (profile === undefined) {
    return false;
  }
  if (profile.homeSuburb.trim() === "") {
    return false;
  }
  return profile.categoryIds.length > 0;
}
