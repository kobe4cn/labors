// 照片证据被拒的错误类（#404，规则定于 #372）：完工张数、Check-in 张数、
// 拍摄时间核对不满足要求时由 Core 命令抛出，HTTP 层用
// isEvidenceRejectedError 判断后返回 400 并回填照片字段错误。错误码固定、
// 不拼任何提交值——照片元数据（拍摄时间）与定位同样是隐私数据（#49 /
// #40 的定位隐私约定），错误响应与日志都不得回显。各错误码都已由对应
// 的 Core 命令检查：完工张数（#405）、Check-in 张数（#408）、拍摄时间
//（#409）。

/** 照片证据被拒的错误码（GLOSSARY 的 Check-in / Completion Evidence 词条）。 */
export type EvidenceRejectedCode =
  | "tooFewPhotos"
  | "capturedOutOfWindow"
  | "capturedAtMissing";

const EVIDENCE_REJECT_MESSAGES: Record<EvidenceRejectedCode, string> = {
  tooFewPhotos: "photo count is below the category minimum",
  capturedOutOfWindow: "photo capture time is outside the allowed window",
  capturedAtMissing: "photo capture time is missing",
};

/**
 * 照片证据不满足要求时抛给调用方：带固定错误码，调用方用
 * isEvidenceRejectedError 判断，不要匹配错误文案。
 */
export class EvidenceRejectedError extends Error {
  readonly code: EvidenceRejectedCode;

  constructor(code: EvidenceRejectedCode) {
    super(EVIDENCE_REJECT_MESSAGES[code]);
    this.name = "EvidenceRejectedError";
    this.code = code;
  }
}

/**
 * 判断是否照片证据被拒：优先 instanceof；路由测试的 vi.resetModules()
 * 会让 mock 里注入的错误与路由模块各持一份 evidence-rejected.ts 实例
 * （class 不是同一个），instanceof 失效时按 name 兜底——构造函数保证带
 * code，且 name 全仓唯一。
 */
export function isEvidenceRejectedError(
  error: unknown,
): error is EvidenceRejectedError {
  if (error instanceof EvidenceRejectedError) {
    return true;
  }
  return error instanceof Error && error.name === "EvidenceRejectedError";
}
