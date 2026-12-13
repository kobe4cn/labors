// Rating 的核心规则（#480、#582，GLOSSARY「Rating」）：Assignment
// Acceptance 通过（accepted）或 Dispute 结案（财务确认裁决、
// resolvedAt 已设，Assignment 停在 disputed）后，Worker 与 Requester
// 各能给对方打一次 1–5 的整数分，提交后不能改。本模块只做规则与
// 校验，不判断 Organization 成员资格（Requester 方的 raterId 由接
// 命令的票按 requesterIdFor 解析好再传入，见 app/auth/commands.ts）。
// 界面与 Tier 计算在后续子票。

import type { DisputeRecord, DisputeStore } from "./dispute";
import type {
  Assignment,
  AssignmentRepository,
  Clock,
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
  notAccepted: "assignment is not accepted and its dispute is not resolved",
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

/**
 * 判断是否仓库的「该方已评过」错误：instanceof 之外按 name 兜底——
 * 路由测试的共享夹具（app/test/worker-routes.ts）里，repo 来自测试文件
 * 顶部静态 import 的 fakes，而本模块在 vi.resetModules() 之后加载，
 * 两边拿到的 RatingAlreadyExistsError 不是同一个 class（现象同
 * isRatingRejectedError），只按 instanceof 会把已评过的错误冒成 500。
 */
function isRatingAlreadyExistsError(
  error: unknown,
): error is RatingAlreadyExistsError {
  if (error instanceof RatingAlreadyExistsError) {
    return true;
  }
  return error instanceof Error && error.name === "RatingAlreadyExistsError";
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
 * 该 Assignment 现在能否被评分（#582）：accepted（Acceptance 通过）
 * 可评；disputed 时要看 Dispute 记录——只有结案（财务确认裁决、
 * resolvedAt 已设）才可评，只提交裁决不算（口径同 #426 / #577，
 * 进了 Dispute 的 Assignment 一直停在 disputed，不再变 accepted）。
 * 其余状态一律不可评。dispute 只在 status 是 disputed 时被读取。
 */
export function isRatable(
  assignment: Pick<Assignment, "status">,
  dispute?: DisputeRecord,
): boolean {
  if (assignment.status === "accepted") {
    return true;
  }
  return (
    assignment.status === "disputed" && dispute?.resolvedAt !== undefined
  );
}

/**
 * 给 Assignment 的对方评分（#480、#582）：只有可评状态（见
 * isRatable：accepted，或 disputed 且 Dispute 已结案）的 Assignment、
 * 只有该 Assignment 的 Worker（side=worker，评 Requester 一方）或
 * 该 Job 的 Requester（side=requester，评 Worker）能评；同一方重复
 * 评分被拒（仓库的唯一约束兜底，并发下也只成功一次）。分数先过
 * parseRatingScore。被评方：Worker 方评时记到 Assignment 的
 * requesterId（Organization 名下的 Job 就是 orgId）名下，Requester
 * 方评时记到 workerId 名下。评分时间走注入的 Clock（#977），测试里
 * 用 FakeClock 固定，不读系统时间。
 */
export async function rateAssignment(
  repo: AssignmentRepository,
  disputes: Pick<DisputeStore, "get">,
  clock: Pick<Clock, "now">,
  input: RateAssignmentInput,
): Promise<Rating> {
  const score = parseRatingScore(input.score);
  const current = await repo.getAssignment(input.assignmentId);
  if (current === undefined) {
    throw new RatingRejectedError("notFound");
  }
  const dispute =
    current.status === "disputed"
      ? await disputes.get(current.id)
      : undefined;
  if (!isRatable(current, dispute)) {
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
    createdAt: clock.now(),
  };
  try {
    return await repo.saveRating(rating);
  } catch (error) {
    // 同一方重复评分：仓库（Fake 同步段 / PG 唯一约束）转成的
    // RatingAlreadyExistsError 在这里换成带错误码的领域错误（判断带
    // name 兜底，见 isRatingAlreadyExistsError）。
    if (isRatingAlreadyExistsError(error)) {
      throw new RatingRejectedError("alreadyRated");
    }
    throw error;
  }
}

/**
 * 判断是否合法的评分方（#588）：只接受严格等于 "worker" / "requester"
 * 的值——大小写不同、带空格、空串、非字符串一律 false。getRating 的
 * 两个实现共用：不过的按「无评分」返回 undefined，PG 不发查询。
 */
export function isRatingSide(v: unknown): v is RatingSide {
  return v === "worker" || v === "requester";
}
