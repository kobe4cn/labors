// Variation 提出被拒的错误类（#642，规则定于 #530）：同一 Assignment
// 已批准 + 待批准 + 本笔的追加金额（只算 Job 价格部分，不含 Service
// Fee——ADR 0004 价格分列）超过该 Job 的 Job 价格时，由 Core 命令
// proposeVariation 在写库前抛出。#931 起多一种拒绝：说明原文不是英文、
// 又没有非空的英文译文 noteEn 时，抛 englishVersionUnavailable（有约束力
// 的版本拿不到，#809 决定 A）。错误码固定、不拼任何提交值——金额
// 与说明是用户内容，错误响应与日志都不得回显。Worker 页面的提示
// （目前经 conflictOrRethrow 变 500）在 #530 拆出的页面票处理。

/** Variation 提出被拒的错误码（GLOSSARY：Variation）。 */
export type VariationRejectedCode =
  | "cumulativeCapExceeded"
  | "englishVersionUnavailable";

const VARIATION_REJECT_MESSAGES: Record<VariationRejectedCode, string> = {
  cumulativeCapExceeded: "cumulative variation amount exceeds the job price",
  englishVersionUnavailable: "english version of the note is unavailable",
};

/**
 * Variation 提出不满足规则时抛给调用方：带固定错误码，调用方用
 * isVariationRejectedError 判断，不要匹配错误文案。
 */
export class VariationRejectedError extends Error {
  readonly code: VariationRejectedCode;

  constructor(code: VariationRejectedCode) {
    super(VARIATION_REJECT_MESSAGES[code]);
    this.name = "VariationRejectedError";
    this.code = code;
  }
}

/**
 * 判断是否 Variation 提出被拒：优先 instanceof；路由测试的
 * vi.resetModules() 会让 mock 里注入的错误与路由模块各持一份
 * variation-rejected.ts 实例（class 不是同一个），instanceof 失效时
 * 按 name 兜底——构造函数保证带 code，且 name 全仓唯一。
 */
export function isVariationRejectedError(
  error: unknown,
): error is VariationRejectedError {
  if (error instanceof VariationRejectedError) {
    return true;
  }
  return error instanceof Error && error.name === "VariationRejectedError";
}
