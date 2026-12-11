// Rating 的核心规则（#480，GLOSSARY「Rating」）：Assignment 进入
// accepted 后，Worker 与 Requester 各能给对方打一次 1–5 的整数分，
// 提交后不能改。本模块只做规则与校验，不判断 Organization 成员资格
// （Requester 方的 raterId 由接命令的票按 requesterIdFor 解析好再传入，
// 见 app/auth/commands.ts）。界面与 Tier 计算在后续子票。

import type {
  AssignmentRepository,
  NewRating,
  Rating,
  RatingSide,
} from "./ports";
import { RatingAlreadyExistsError } from "./ports";

/** Rating 被拒的错误码（固定文案，不拼提交的值）。 */
export type RatingRejectedCode =
  | "notFound"
  | "notAccepted"
  | "notParty"
  | "alreadyRated"
  | "invalidScore";

const RATING_REJECT_MESSAGES: Record<RatingRejectedCode, string> = {
  notFound: "assignment not found",
  notAccepted: "assignment is not accepted yet",
  notParty: "rater is not a party of this assignment",
  alreadyRated: "this side has already rated the assignment",
  invalidScore: "score must be an integer between 1 and 5",
};

/**
 * Rating 请求被拒时抛给调用方：带固定错误码，调用方用
 * isRatingRejectedError 判断，不要匹配错误文案。
 */
export class RatingRejectedError extends Error {
  readonly code: RatingRejectedCode;

  constructor(code: RatingRejectedCode) {
    super(RATING_REJECT_MESSAGES[code]);
    this.name = "RatingRejectedError";
    this.code = code;
  }
}

/**
 * 判断是否 Rating 被拒：优先 instanceof；路由测试的 vi.resetModules()
 * 会让 mock 里注入的错误与路由模块各持一份 rating.ts 实例（class 不是
 * 同一个），instanceof 失效时按 name 兜底——构造函数保证带 code，
 * 且 name 全仓唯一（写法照 evidence-rejected.ts）。
 */
export function isRatingRejectedError(
  error: unknown,
): error is RatingRejectedError {
  if (error instanceof RatingRejectedError) {
    return true;
  }
  return error instanceof Error && error.name === "RatingRejectedError";
}

const MIN_SCORE = 1;
const MAX_SCORE = 5;

/**
 * 解析并校验评分（外部输入）：必须是 1–5 的整数（number）。小数、
 * 越界、NaN、字符串等其他类型一律抛 RatingRejectedError（code
 * invalidScore）。写法照 dispute.ts 的 parseWorkerBps。
 */
export function parseRatingScore(input: unknown): number {
  if (typeof input !== "number" || !Number.isInteger(input)) {
    throw new RatingRejectedError("invalidScore");
  }
  if (input < MIN_SCORE || input > MAX_SCORE) {
    throw new RatingRejectedError("invalidScore");
  }
  return input;
}

/** rateAssignment 的输入；raterId 是已解析好的一方 id（用户 id 或 orgId）。 */
export interface RateAssignmentInput {
  raterId: string;
  side: RatingSide;
  assignmentId: string;
  score: unknown;
}

/**
 * 给 Assignment 的对方评分（#480）：只有 accepted 的 Assignment、只有
 * 该 Assignment 的 Worker（side=worker，评 Requester 一方）或该 Job 的
 * Requester（side=requester，评 Worker）能评；同一方重复评分被拒
 * （仓库的唯一约束兜底，并发下也只成功一次）。分数先过
 * parseRatingScore。被评方：Worker 方评时记到 Assignment 的
 * requesterId（Organization 名下的 Job 就是 orgId）名下，Requester
 * 方评时记到 workerId 名下。
 */
export async function rateAssignment(
  repo: AssignmentRepository,
  input: RateAssignmentInput,
): Promise<Rating> {
  const score = parseRatingScore(input.score);
  const current = await repo.getAssignment(input.assignmentId);
  if (current === undefined) {
    throw new RatingRejectedError("notFound");
  }
  if (current.status !== "accepted") {
    throw new RatingRejectedError("notAccepted");
  }
  // 一方比对写法照 marketplace/acceptance.ts 的 accept：Worker 方比
  // workerId，Requester 方比 requesterId（Grab 时从 Job 复制过来）。
  const raterMatches =
    input.side === "worker"
      ? current.workerId === input.raterId
      : current.requesterId === input.raterId;
  if (!raterMatches) {
    throw new RatingRejectedError("notParty");
  }
  const rateeId =
    input.side === "worker" ? current.requesterId : current.workerId;
  const rating: NewRating = {
    assignmentId: current.id,
    raterSide: input.side,
    raterId: input.raterId,
    rateeId,
    score,
    createdAt: new Date(),
  };
  try {
    return await repo.saveRating(rating);
  } catch (error) {
    // 同一方重复评分：仓库（Fake 同步段 / PG 唯一约束）转成的
    // RatingAlreadyExistsError 在这里换成带错误码的领域错误。
    if (error instanceof RatingAlreadyExistsError) {
      throw new RatingRejectedError("alreadyRated");
    }
    throw error;
  }
}
