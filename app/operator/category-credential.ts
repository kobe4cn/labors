// Category 编辑页「接单所需 Credential」提交值的校验（#719）：纯函数，
// 路由 action 与测试直接调。categories 表的这一列是没有外键、没有
// CHECK 的 text（drizzle/0035），非法值只能在应用层挡：先过 CATEGORY_ID
// 形状（与 Category / Credential 类型的 id 同一条规则），再查是否在
// 调用方给的集合里——路由侧组装集合时把启用中的 id 加上该 Category
// 当前已存的值（当前值引用的类型停用时允许原样保留，#719 decided
// 第 2 条）。空串是合法的「不要求」；不 trim，只有空白也算失败。
import { CATEGORY_ID } from "../core/marketplace/jobs";

/**
 * @param raw 表单提交值（单个 FormDataEntryValue 或重复键时的整个数组）。
 * @param activeIds 启用中的类型 id 集合，加上当前已存的值（如果有）。
 */
export function parseRequiredCredential(
  raw: unknown,
  activeIds: ReadonlySet<string>,
): { ok: true; value: string | undefined } | { ok: false } {
  if (typeof raw !== "string") {
    return { ok: false };
  }
  if (raw === "") {
    return { ok: true, value: undefined };
  }
  if (!CATEGORY_ID.test(raw) || !activeIds.has(raw)) {
    return { ok: false };
  }
  return { ok: true, value: raw };
}
