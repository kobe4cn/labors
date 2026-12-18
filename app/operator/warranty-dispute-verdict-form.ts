// 质保期 Dispute 证据页裁决表单的纯函数（#2107，#1338 拆 2/4）：裁决
// 种类的白名单（parseWarrantyVerdictKind）、退款金额字段的读取
//（readAmountField，只做「是字符串」检查——金额格式与上限交给 core 的
// parseGuaranteeAmount，上限 jobCapFor 未导出，路由拿不到）与命令层
// 错误的页面映射（warrantyVerdictErrorOf）。错误按 error.name 判断、
// 不用 instanceof：路由测试 resetModules 后 class 不是同一个（写法同
// operator.warranty-claims.$claimId 的 commandErrorOf）。路由接线与
// 权限门禁在 app/routes/operator.disputes.warranty.$claimId.tsx。
/** 裁决种类：退款（带金额）或驳回（不带金额）。 */
export type WarrantyVerdictKind = "refund" | "reject";

/**
 * 裁决种类的白名单：只认恰好这两个字符串——不 trim、不改大小写，
 * 带空白的变体、大小写变体、File 与重复键都不是种类。命令层与 core
 * 还有同样的白名单，路由层先挡是为了让种类错以 400 字段错误出现，
 * 不走进命令层。
 */
export function parseWarrantyVerdictKind(
  value: unknown,
): WarrantyVerdictKind | undefined {
  return value === "refund" || value === "reject" ? value : undefined;
}

/**
 * 退款金额字段只做「是字符串」检查、原样透传（File、重复键在这里已经
 * 变成 undefined）：格式（两位小数的 ASCII 数字）、≤0 与超过 Job 上限
 * 都由 core 的 parseGuaranteeAmount 判，这里不做第二套解析。
 */
export function readAmountField(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** 字段错误的落点：金额与种类。 */
export type WarrantyVerdictFormField = "amount" | "kind";

/**
 * 命令层错误的页面映射：金额错与种类错是字段错误 400；已提交过或已
 * 结案（含并发落败）是 409；Claim 不存在或不可达与 loader 同一个
 * 404。「没有 Dispute」也按 404 处理——由路由在进命令层之前预检
 *（getDisputeByClaim，#2108 拆 5c-1，与 loader 口径一致），core 的
 * WarrantyDisputeVerdictStateError("has no dispute") 仍在、只是路由已
 * 先挡掉，这里的 409 映射不负责它。其余（命令层的 403 Response 等）
 * 返回 undefined，由调用方原样抛出。
 */
export type WarrantyVerdictErrorInfo =
  | { status: 400; field: WarrantyVerdictFormField }
  | { status: 409; field?: undefined }
  | { status: 404; field?: undefined };

export function warrantyVerdictErrorOf(
  error: unknown,
): WarrantyVerdictErrorInfo | undefined {
  const name = error instanceof Error ? error.name : undefined;
  switch (name) {
    case "GuaranteeAmountError":
      return { status: 400, field: "amount" };
    case "DisputeVerdictError":
      return { status: 400, field: "kind" };
    case "WarrantyDisputeVerdictStateError":
      return { status: 409 };
    case "WarrantyClaimAccessError":
      return { status: 404 };
    default:
      return undefined;
  }
}
