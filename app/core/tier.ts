// Tier 的核心规则（#481，GLOSSARY「Tier」）：Worker 的 Tier 是条件全部
// 满足的最高一档（newcomer 恒满足）。规则存在数据库 tier_rules 表里
//（迁移写入默认值，Operator 之后可在配置页改），本模块只做默认常量、
// 输入校验与纯计算，不碰存储；并发上限的执行在后续子票。
// certified 档要求持有有效 Credential（#491 接入，isCredentialValid），
// 有效性在读取时按判定时刻算，不改写记录。

import { isCredentialValid } from "./credential";
import type {
  AssignmentRepository,
  Tier,
  TierRule,
  WorkerProfileRepository,
  WorkerTierStats,
} from "./ports";

/** 四档 Tier，按从低到高排列（tierOf 与两个仓库实现都依赖这个顺序）。 */
export const TIERS: readonly Tier[] = [
  "newcomer",
  "skilled",
  "senior",
  "certified",
];

/**
 * 默认的四档规则（#481）：迁移（drizzle/0025）写入同样的数值，内存
 * fake 构造时装入同一份常量，保证两个实现行为一致（同 PRESET_CATEGORIES
 * 的约定）。改这里的数值要连迁移一起改。
 */
export const DEFAULT_TIER_RULES: readonly TierRule[] = [
  {
    tier: "newcomer",
    minCompletedJobs: 0,
    minAverageRating: null,
    requiresCredential: false,
    maxConcurrentAssignments: 3,
  },
  {
    tier: "skilled",
    minCompletedJobs: 10,
    minAverageRating: 4.0,
    requiresCredential: false,
    maxConcurrentAssignments: 5,
  },
  {
    tier: "senior",
    minCompletedJobs: 50,
    minAverageRating: 4.5,
    requiresCredential: false,
    maxConcurrentAssignments: 8,
  },
  {
    tier: "certified",
    minCompletedJobs: 50,
    minAverageRating: 4.5,
    requiresCredential: true,
    maxConcurrentAssignments: 10,
  },
];

/**
 * Tier 规则输入非法（saveTierRules 的调用方用它判断）：四档缺失或
 * 重复、数值类型或范围不对、高一档门槛低于低一档（含 Credential
 * 要求从有降为无）、newcomer 设了门槛。文案固定，不拼提交的值。
 */
export class TierRulesInvalidError extends Error {
  constructor() {
    super(
      "tier rules must cover the four tiers exactly once with monotone thresholds",
    );
    this.name = "TierRulesInvalidError";
  }
}

/**
 * 校验并归一化 Tier 规则输入（外部输入，Operator 配置页在后续子票）：
 * 必须恰好覆盖四档各一条（顺序不限，返回按档位从低到高排列的新数组）；
 * minCompletedJobs 是 ≥0 的整数，maxConcurrentAssignments 是 ≥1 的整数，
 * minAverageRating 是 null 或 1–5 的一位小数（列是 numeric(2,1)，两位
 * 小数在 PG 会被静默四舍五入、内存 fake 原样存，两边会分叉，校验层
 * 直接挡掉）；高一档的完成单数、平均分门槛都不能低于低一档——低一档
 * 设了平均分门槛而高一档是 null 同样算降低（null 是「不设门槛」）；
 * requiresCredential 也单调不减（低一档要求 Credential 而高一档不要求
 * 是降低门槛）；newcomer 是兜底档（tierOf 一档都不满足时按它），门槛
 * 必须全空：完成单数 0、不设平均分、不要求 Credential。非法输入抛
 * TierRulesInvalidError，不返回部分结果。
 */
export function validateTierRules(input: unknown): TierRule[] {
  if (!Array.isArray(input) || input.length !== TIERS.length) {
    throw new TierRulesInvalidError();
  }
  const byTier = new Map<string, TierRule>();
  for (const item of input) {
    if (typeof item !== "object" || item === null) {
      throw new TierRulesInvalidError();
    }
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.tier !== "string" ||
      !TIERS.includes(candidate.tier as Tier) ||
      byTier.has(candidate.tier)
    ) {
      throw new TierRulesInvalidError();
    }
    if (!isNonNegativeInteger(candidate.minCompletedJobs)) {
      throw new TierRulesInvalidError();
    }
    if (!isValidAverageRating(candidate.minAverageRating)) {
      throw new TierRulesInvalidError();
    }
    if (typeof candidate.requiresCredential !== "boolean") {
      throw new TierRulesInvalidError();
    }
    if (
      typeof candidate.maxConcurrentAssignments !== "number" ||
      !Number.isInteger(candidate.maxConcurrentAssignments) ||
      candidate.maxConcurrentAssignments < 1 ||
      candidate.maxConcurrentAssignments > PG_INT_MAX
    ) {
      throw new TierRulesInvalidError();
    }
    byTier.set(candidate.tier, {
      tier: candidate.tier as Tier,
      minCompletedJobs: candidate.minCompletedJobs,
      minAverageRating: candidate.minAverageRating,
      requiresCredential: candidate.requiresCredential,
      maxConcurrentAssignments: candidate.maxConcurrentAssignments,
    });
  }
  // 长度与档位都查过（四档各一条），这里只是取回；再查一次 undefined
  // 是让类型收窄，不需要断言。
  const sorted = TIERS.map((tier) => {
    const rule = byTier.get(tier);
    if (rule === undefined) {
      throw new TierRulesInvalidError();
    }
    return rule;
  });
  // 完成单数、平均分、Credential 要求都单调不减：null 只能出现在低一档
  // 也没设门槛时（低设高不设是降低门槛，拒绝），相等允许（certified 与
  // senior 的默认完成单数同为 50）。
  for (let i = 1; i < sorted.length; i += 1) {
    const lower = sorted[i - 1]!;
    const higher = sorted[i]!;
    if (higher.minCompletedJobs < lower.minCompletedJobs) {
      throw new TierRulesInvalidError();
    }
    if (lower.minAverageRating !== null) {
      if (
        higher.minAverageRating === null ||
        higher.minAverageRating < lower.minAverageRating
      ) {
        throw new TierRulesInvalidError();
      }
    }
    if (lower.requiresCredential && !higher.requiresCredential) {
      throw new TierRulesInvalidError();
    }
  }
  // newcomer 是兜底档（tierOf 一档都不满足时按它），门槛必须全空：
  // 设了门槛会出现没有任何 Worker 满足、也没有兜底可退的配置。
  const newcomer = sorted[0]!;
  if (
    newcomer.minCompletedJobs !== 0 ||
    newcomer.minAverageRating !== null ||
    newcomer.requiresCredential
  ) {
    throw new TierRulesInvalidError();
  }
  return sorted;
}

/**
 * PG integer 列是 int32，超出写库会报错（Fake 不会），两边都在这里拦。
 * 表单解析（app/operator/tier-form.ts）共用同一个上限，错误落在具体字段。
 */
export const PG_INT_MAX = 2147483647;

function isNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= PG_INT_MAX
  );
}

function isValidAverageRating(value: unknown): value is number | null {
  if (value === null) {
    return true;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return false;
  }
  return value >= 1 && value <= 5 && Math.round(value * 10) / 10 === value;
}

/** tierOf 的结果：Tier、所用统计与下一档的晋升条件（供界面展示）。 */
export interface TierAssessment {
  tier: Tier;
  stats: WorkerTierStats;
  /**
   * 比 tier 高一档的条件；已是最高档（certified）时无此键。
   * 不含并发上限——那是档位的权益，不是晋升条件。
   */
  next?: {
    tier: Tier;
    minCompletedJobs: number;
    minAverageRating: number | null;
    requiresCredential: boolean;
  };
}

/**
 * 判定 Worker 的 Tier（纯计算）：条件全部满足的最高一档；一档都不
 * 满足时按 newcomer 兜底（newcomer 恒满足是领域规则，不看配置的门槛）。
 * rules 用 listTierRules 的返回（已按档位从低到高），这里再排一次序，
 * 乱序传入也能算。平均分为 null 时只能拿到不要求平均分的档。
 */
export function tierOf(
  stats: WorkerTierStats,
  rules: readonly TierRule[],
  hasCredential: boolean,
): TierAssessment {
  const sorted = [...rules].sort(
    (a, b) => TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier),
  );
  let tier: Tier = "newcomer";
  for (const rule of sorted) {
    const jobsReached = stats.completedJobs >= rule.minCompletedJobs;
    const ratingReached =
      rule.minAverageRating === null ||
      (stats.averageRating !== null &&
        stats.averageRating >= rule.minAverageRating);
    const credentialReached = !rule.requiresCredential || hasCredential;
    if (jobsReached && ratingReached && credentialReached) {
      tier = rule.tier;
    }
  }
  const assessment: TierAssessment = { tier, stats };
  const nextRule = sorted.find(
    (rule) => TIERS.indexOf(rule.tier) === TIERS.indexOf(tier) + 1,
  );
  if (nextRule !== undefined) {
    assessment.next = {
      tier: nextRule.tier,
      minCompletedJobs: nextRule.minCompletedJobs,
      minAverageRating: nextRule.minAverageRating,
      requiresCredential: nextRule.requiresCredential,
    };
  }
  return assessment;
}

/** tierForWorker 需要的仓库读取（规则、统计、Credential）。 */
export type TierRepository = Pick<
  AssignmentRepository & WorkerProfileRepository,
  "listTierRules" | "workerTierStats" | "listWorkerCredentials"
>;

/**
 * 从仓库取规则、统计与 Credential，判定 Worker 的 Tier（#481，写法照
 * rating.ts 的 rateAssignment）。hasCredential 是持有任一条有效
 * Credential（isCredentialValid：verified 且 now 早于 expiresAt），不按
 * 类型过滤——已停用类型下已核验、未过期的记录照常有效（#14 的决定）。
 * Credential 记录里的 licenceNumber、photoRef 是隐私数据，这里只折叠成
 * 布尔值，不进返回值。多实例部署下不缓存，每次调用现读。
 * #978：顺带返回当前档的规则（rule），调用方（如 Grab 的并发上限）不用
 * 再单独读一次 listTierRules；仓库里缺当前档时为 undefined，由调用方
 * 决定兜底。规则缺失不影响判档：tierOf 的 newcomer 兜底与排序不要求
 * 四档齐全。
 */
export async function tierForWorker(
  repo: TierRepository,
  workerId: string,
  now: Date,
): Promise<TierAssessment & { rule: TierRule | undefined }> {
  const [rules, stats, credentials] = await Promise.all([
    repo.listTierRules(),
    repo.workerTierStats(workerId),
    repo.listWorkerCredentials(workerId),
  ]);
  const hasCredential = credentials.some((credential) =>
    isCredentialValid(credential, now),
  );
  const assessment = tierOf(stats, rules, hasCredential);
  return { ...assessment, rule: rules.find((item) => item.tier === assessment.tier) };
}

/**
 * 请求内的 Tier 缓存格（#1050）：一个请求（一次可抢列表、一次 Grab）
 * 里 tierForWorker 最多算一次。current 存 Promise 而不是结果——同一
 * 请求里的并发调用共用同一次查询；格子由命令函数局部新建，不跨请求、
 * 不放模块级或进程级变量（多实例约束：规则 / Credential 改动要立即
 * 生效）。判档按第一次调用时的时刻算，同一请求内不再重算。
 * 一个格子只对应一个 Worker：格子里不记 workerId，复用时也不核对，
 * 把同一个格子传给两个 Worker 会静默用错 Tier。
 */
export type TierMemo = {
  current?: Promise<TierAssessment & { rule: TierRule | undefined }>;
};

/**
 * tierForWorker 的请求内记忆化包装（#1050）：memo?.current 已有值就
 * 复用，否则调 tierForWorker 并把 Promise 存进格子。不传 memo 时等同
 * tierForWorker，现有调用方行为不变。算挂了格子留在同一个被拒的
 * Promise 上，同一请求的后续调用拿到同一个失败，不重复查库。
 */
export async function tierForWorkerOnce(
  repo: TierRepository,
  workerId: string,
  now: Date,
  memo?: TierMemo,
): Promise<TierAssessment & { rule: TierRule | undefined }> {
  if (memo === undefined) {
    return tierForWorker(repo, workerId, now);
  }
  memo.current ??= tierForWorker(repo, workerId, now);
  return memo.current;
}
