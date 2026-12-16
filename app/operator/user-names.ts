// Operator 页面的账号名显示口径（#1396 在打款页定下，#1689 抽成共用）：
// displayName → 种子账号的预置名（userNameKey 的静态映射）→ 用户 id 本身。
// 非种子账号又没有姓名时显示 id，不显示「Unknown user」；手机号不下发
//（ADR 0013：账号姓名只给 Operator 和本人看，用这个 helper 的页面都只有
// Operator 能进）。
import { t, userNameKey, type Lang } from "../i18n";
import type { UserRepository } from "../core/ports/user";

/**
 * 一个用户的显示名：displayName 非空时原样（空串不算名字，照打款页
 * #1396 的写法回落）；否则种子账号显示预置名，非种子账号显示 id 本身。
 */
export function userDisplayName(
  lang: Lang,
  id: string,
  displayName?: string,
): string {
  if (displayName !== undefined && displayName.length > 0) {
    return displayName;
  }
  const key = userNameKey(id);
  return key === "common.user.unknown" ? id : t(lang, key);
}

/**
 * 一页要显示的名字：把用到的 id 合并去重后调一次 getUsersByIds 批量取回
 *（查库次数不随行数与人数增长，#1396），返回取名函数。空集合也可以直接
 * 调（fake / PG 都返回空 Map）。仓库按「不存在」口径漏掉的 id（不存在或
 * 形状非法）取不到 displayName，取名时按 userDisplayName 回落到 id 本身。
 */
export async function loadUserNames(
  repo: Pick<UserRepository, "getUsersByIds">,
  ids: Iterable<string>,
  lang: Lang,
): Promise<(id: string) => string> {
  const users = await repo.getUsersByIds([...new Set(ids)]);
  return (id: string) => userDisplayName(lang, id, users.get(id)?.displayName);
}
