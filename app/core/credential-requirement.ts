// Job 的 Credential 要求与 Worker 持有集合的差集（#624，#499 拆 2/2）：
// 纯函数，grab 的拦截（app/core/marketplace/assignments.ts）与 #183 的
// 可见性过滤共用；不在 credential.ts 里加是为了不动那个模块。

/**
 * 按要求的顺序返回 Worker 缺少的 Credential 类型 id（#624）：
 * required 缺键（旧 Job）或空数组都表示不要求，返回空数组；valid 是
 * Worker 当前有效（verified 且未过期）的类型集合，来自
 * validCredentialTypeIdsFor。返回空数组即「不缺」，可以 Grab。
 */
export function missingCredentials(
  required: readonly string[] | undefined,
  valid: ReadonlySet<string>,
): string[] {
  if (required === undefined) {
    return [];
  }
  const missing: string[] = [];
  for (const typeId of required) {
    if (!valid.has(typeId) && !missing.includes(typeId)) {
      missing.push(typeId);
    }
  }
  return missing;
}
