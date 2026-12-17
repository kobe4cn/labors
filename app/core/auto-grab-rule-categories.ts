// Auto-Grab Rule 可选的 Category（#1906，ADR 0014）：「Worker 已获资格
// 的 Category」= active 且 Credential 门槛已满足（#1113 的 decided
// 评论），不额外要求在 profile.categoryIds 里。纯函数，路由 action 与
// 自动抢单的可见性判断直接调。不查库、不读时钟：Worker 当前有效的
// Credential 类型集合由调用方用 validCredentialTypeIdsFor
//（app/core/credential.ts）按当前时刻算好传进来，Credential 已过期就
// 不在集合里，在这里等价于「没有这张证」。写法同
// credential-requirement.ts 的 missingCredentials（#624）。

import type { Category } from "./ports/category";

/**
 * 按 categories 原顺序返回 Worker 已获资格的 Category id：跳过停用的；
 * requiredCredential 未设的直接合格，设了的要求该类型 id 在有效集合里。
 */
export function qualifiedCategoryIds(
  categories: readonly Category[],
  validCredentialTypeIds: ReadonlySet<string>,
): string[] {
  const ids: string[] = [];
  for (const category of categories) {
    if (!category.active) {
      continue;
    }
    if (
      category.requiredCredential !== undefined &&
      !validCredentialTypeIds.has(category.requiredCredential)
    ) {
      continue;
    }
    ids.push(category.id);
  }
  return ids;
}
