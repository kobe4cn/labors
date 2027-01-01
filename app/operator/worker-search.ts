// 运营 Workers 列表搜索的 ?q= 规范化（#3805，#3736 拆 2/3）：搜索框提交
// 上来的 query 参数不可信，这里解析成存储层 searchWorkersWithBan 的搜索
// 词（入口 /operator/workers?q= 与搜索框由 #3806 接线）。纯函数：非法值
// 一律回落 null（= 不筛选，路由改调 listWorkersWithBan），不抛错——路由
// 不会因此 500。模块级不存任何状态（Web 多实例约定）。匹配规则本身
// （显示名子串 / 手机号后缀、通配符转义）在存储层，这里只做规范化。
import { MAX_WORKER_SEARCH_QUERY_LENGTH } from "../core/ports";
import { CONTROL_CHARS } from "../core/text-fields";

/**
 * 把 ?q= 的原始取值规范化成搜索词；不合法时返回 null（不筛选）。
 * - 非字符串（没带 q 时 URLSearchParams.get 给 null）→ null。
 * - 含控制字符（C0 与 DEL）→ null。照 parseDisplayName 的约定在 trim
 *   之前的原串上查：首尾的 TAB / 换行不会被当成空白悄悄去掉。
 * - trim 之后为空、或超过 MAX_WORKER_SEARCH_QUERY_LENGTH → null。长度
 *   按 trim 之后的值算，与存储层的 assertWorkerSearchQuery 同一口径：
 *   返回的非 null 值一定过得了它（不会到了存储层才抛 RangeError）。
 * 斜杠、反斜杠、协议、@、非 ASCII 字符都是普通的字面量搜索词——搜索词
 * 只用来匹配显示名与手机号后缀，不当路径或链接用。
 */
export function parseWorkerSearch(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (CONTROL_CHARS.test(raw)) return null;
  const query = raw.trim();
  if (query === "" || query.length > MAX_WORKER_SEARCH_QUERY_LENGTH) {
    return null;
  }
  return query;
}
