/**
 * Variation（GLOSSARY：Variation，#18）的纯函数：待批准判断、提出时
 * 的输入校验，以及审批的两块计算——批准时追加的 Service Fee（比例
 * 部分）与批准 / 拒绝对最后一条 pending 的状态改写（#400 拆 1/2；
 * 2 小时超时的票复用 respondToLatestVariation）；还有最后一条被拒后
 * 免责退出时 Call-out Fee 的判定（#402）。说明是用户内容，
 * 口径照 Job 地址的自由文本字段（app/core/job-address.ts）：trim 后
 * 非空、除 TAB/LF/CR 外无控制字符、长度上限内；斜杠、@、非 ASCII 原样放行。
 */
import { serviceFeeFor } from "./category";
import type { Cents } from "./money";
import { MAX_JOB_PRICE_CENTS } from "./money";
import type { Assignment, Job, ServiceFeeRate, Variation } from "./ports";

/** Variation 说明（trim 后）的最大长度（含）。 */
export const MAX_VARIATION_NOTE_LENGTH = 1000;

/**
 * 说明是自由文本（同完工说明、发布页描述）：TAB/LF/CR（缩进与换行）
 * 保留，其余 C0 控制字符和 DEL 拒绝。表单是多行输入框，拒换行会让
 * Worker 按回车后提交失败（#399 验收）。
 */
const NOTE_FORBIDDEN_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/**
 * 该 Assignment 是否有待批准的 Variation：variations 里只有最后一条
 * 可能是 pending（有待批准项时不能再提）。空数组没有待批准项。
 */
export function hasPendingVariation(assignment: Assignment): boolean {
  return assignment.variations[assignment.variations.length - 1]?.status
    === "pending";
}

/** validateVariationInput 的结果：失败只有 ok: false，不区分原因。 */
export type VariationInputValidation =
  | { ok: true; amount: Cents; note: string }
  | { ok: false };

/**
 * 校验 Worker 提出 Variation 的未受信任输入：金额必须是正整数分、
 * 不超过 MAX_JOB_PRICE_CENTS（复用 Job 价格的上限：单笔追加比整张
 * Job 还贵不是合法业务输入；累计上限是另一层，见 variationCapExceeded）；
 * 说明去掉首尾空白后非空、除 TAB/LF/CR 外无控制字符、
 * 长度不超过 MAX_VARIATION_NOTE_LENGTH，返回 trim 后的文本。
 * 纯函数不抛错：不合规返回 { ok: false }，调用方在写库前拒绝。
 */
export function validateVariationInput(
  amount: unknown,
  note: unknown,
): VariationInputValidation {
  if (
    typeof amount !== "number" ||
    !Number.isSafeInteger(amount) ||
    amount <= 0 ||
    amount > MAX_JOB_PRICE_CENTS
  ) {
    return { ok: false };
  }
  if (typeof note !== "string") {
    return { ok: false };
  }
  const trimmed = note.trim();
  if (
    trimmed === "" ||
    trimmed.length > MAX_VARIATION_NOTE_LENGTH ||
    NOTE_FORBIDDEN_CHARS.test(trimmed)
  ) {
    return { ok: false };
  }
  return { ok: true, amount, note: trimmed };
}

/**
 * Variation 累计上限（#530 的决定，#642 落地）：同一 Assignment 的
 * 已批准 + 待批准 + 本笔追加金额（只算 Job 价格部分，不含 Service
 * Fee——ADR 0004 价格分列）不得超过该 Job 的 Job 价格；正好等于
 * 放行，超 1 分即超限。已拒绝的不计入（含没批准就超时、经
 * autoRejectVariationDue 视为拒绝的：到期推进写成 rejected，按 status
 * 判断即可）。到期未付款（expiredUnpaid，VAR-009）同拒绝不计入：业务
 * 处理同拒绝（ADR 0018「期限」），这笔追加不会付款，不占累计。纯函数
 * 不改入参。
 */
export function variationCapExceeded(
  jobPrice: Cents,
  variations: readonly Variation[],
  extra: Cents,
): boolean {
  let cumulative = extra;
  for (const { amount, status } of variations) {
    if (status !== "rejected" && status !== "expiredUnpaid") {
      cumulative += amount;
    }
  }
  return cumulative > jobPrice;
}

/**
 * 批准 Variation 时追加金额对应的 Service Fee（#400 拆 1/2，#18 的
 * 决定）：按发布时 Category 快照的同一费率，只收比例部分、不收固定
 * 部分。调用方不能把快照费率原样传给 serviceFeeFor，必须经它去掉
 * fixed。零费率 Category 返回 0（批准时 Service Fee 为 0 不写 FEE
 * 分录，FEE-009）。
 */
export function variationServiceFee(
  amount: Cents,
  rate: ServiceFeeRate,
): Cents {
  return serviceFeeFor(amount, { bps: rate.bps, fixed: 0 });
}

/**
 * 批准 / 拒绝待批准的 Variation（#400 拆 1/2）：把最后一条 pending
 * （只有最后一条可能是 pending，见 hasPendingVariation）改成给定
 * 状态并写 respondedAt = now；条数、其余字段与 Assignment 状态都不变。
 * approved / rejected 由 Requester 的回应写；expiredUnpaid 由到期推进与
 * 提交完工凭证写（已批准但窗口内没到账的 pending，VAR-009 #3688）。
 * 纯函数不改入参。最后一条不是 pending 是调用方的编程错误（命令层
 * 先过 ensureVariationRespondable），抛错而不是静默改写历史条目。
 */
export function respondToLatestVariation(
  assignment: Assignment,
  status: "approved" | "rejected" | "expiredUnpaid",
  now: Date,
): Assignment {
  const variations = [...assignment.variations];
  const latest = variations[variations.length - 1];
  if (latest === undefined || latest.status !== "pending") {
    throw new Error(
      `assignment has no pending variation to respond to (last status: ${latest?.status ?? "none"})`,
    );
  }
  variations[variations.length - 1] = { ...latest, status, respondedAt: now };
  return { ...assignment, variations };
}

/**
 * Requester 回应 Variation 的窗口：提出后 2 小时未回应，由
 * advanceToNow 的 autoRejectVariationDue 视为拒绝（#400 拆 2/2）；期间
 * 批准了但补付没到账的，同一时刻写成 expiredUnpaid（VAR-009，#3688）。
 */
export const VARIATION_RESPONSE_WINDOW_MS = 2 * 3600_000;

/**
 * 到期判定（#400 拆 2/2）：Assignment 仍是 checkedIn、最后一条
 * Variation 仍是 pending，且距它的 proposedAt 满 2 小时（>=，与
 * 48/72 小时规则一致）。只看最后一条：更早的条目已是终态，不参与
 * 计算（写法照 acceptance.ts 的 isReworkExpired）。
 */
export function isVariationExpired(a: Assignment, now: Date): boolean {
  if (a.status !== "checkedIn" || !hasPendingVariation(a)) {
    return false;
  }
  // hasPendingVariation 已保证最后一条存在且为 pending
  const proposedAt = a.variations[a.variations.length - 1].proposedAt;
  return now.getTime() - proposedAt.getTime() >= VARIATION_RESPONSE_WINDOW_MS;
}

/**
 * 最后一条 Variation 是否算作被拒（#403 拆 1/2 免责退出的前提，口径
 * 照 acceptance.ts 的 ensureWithdrawable）：Assignment 仍是 checkedIn，
 * 且最后一条是 rejected 或 expiredUnpaid（到期未付款同拒绝，ADR 0018
 *「期限」，VAR-009 #3688）——或仍是 pending 但已超时（isVariationExpired
 * 的「视为拒绝」，decided：超时还没被 advanceToNow 推进的也能退）。
 * 没有 Variation、最后一条是 approved、pending 未超时、状态不是
 * checkedIn 都返回 false。路由层 catch Core 的错后用它把失败映射成
 * 409；真正的门在 Core（ensureWithdrawable 在记账之前抛错）。
 */
export function latestVariationCountsAsRejected(
  a: Assignment,
  now: Date,
): boolean {
  if (a.status !== "checkedIn") {
    return false;
  }
  const last = a.variations[a.variations.length - 1];
  return (
    last?.status === "rejected" ||
    last?.status === "expiredUnpaid" ||
    (last?.status === "pending" && isVariationExpired(a, now))
  );
}

/**
 * 免责退出时从 Secured Amount 付给 Worker 的 Call-out Fee（#402，
 * #18 原 AC5）：Worker 在 Time Window 内带定位 Check-in 过的，取该
 * Job 发布时 Category 快照的 callOutFee，上限为 Job 价格（不加已批准
 * 的 Variation——追加金额属于改价，不改变「来一趟」的代价）。
 * 没带定位、没签到、签到不在 [start, end] 内（两端都算在内——与
 * Time Window 半开区间的重叠判定不同，这里是单点时刻的包含），
 * 或没有 Category 快照的旧 Job（#18 人的决定：按 0）都返回 0。
 * checkIn 最早在 Time Window 开始前 1 小时放行（#1618），[start − 1h,
 * start) 内签到也能成功，所以签到是否落在窗口内的判定仍在这里做。
 */
export function callOutFeeFor(job: Job, a: Assignment): Cents {
  if (
    a.checkInLocation === undefined ||
    a.checkedInAt === undefined ||
    a.checkedInAt < job.timeWindow.start ||
    a.checkedInAt > job.timeWindow.end ||
    job.category === undefined
  ) {
    return 0;
  }
  return Math.min(job.category.callOutFee, job.price);
}
