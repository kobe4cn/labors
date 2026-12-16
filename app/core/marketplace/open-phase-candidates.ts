// 开放阶段的候选判定与发布时的阶段计算（#741，#15 的口径见其
// sandcastle:decided 评论第 2 条，选项 A）：发布时按「有没有符合条件
// 的人」决定跳过哪段（computeOpenPhases）。候选 = 这张 Job 对其可见
// （isJobVisibleToWorker：Category / Equipment / Service Area 都通过）
// 的 Worker——Favorite 阶段看该 owner（job.requesterId，ADR 0007：可能
// 是 userId 也可能是 orgId）标为 favorite 的人，Priority 阶段看 Tier
// 为 senior / certified 且未被该 owner 标 block 的人。
//
// 本模块静态 import worker-visibility（连带 nz-suburbs 约 234KB 数据
// 表）：会打进前端包的模块（app/core/marketplace/jobs.ts 经
// core/marketplace）不要静态 import 本模块，接线（publishJob）用动态
// import（约束同 new-job-push.ts 的头注释）。

import { isCredentialValid } from "../credential";
import { computeOpenPhases } from "../open-phase";
import type { JobOpenPhase } from "../ports/open-phase";
import type { Job, Repository } from "../ports";
import { tierOf } from "../tier";
import {
  isJobVisibleToWorker,
  type VisibilityJob,
} from "../worker-visibility";

/**
 * 候选判定实际用到的 Job 字段子集（#1612）：发布前的确认步骤用表单值
 * 拼——只有 categoryId，没有 CategorySnapshot 快照，地址只有 suburb /
 * city 两字段被用到。完整 Job 结构兼容（Job 满足本接口），发布路径
 * （openPhaseForNewJob / openPhaseForReprice）照传完整 Job。
 */
export type CandidateJob = VisibilityJob & { requesterId: string };

/**
 * 有没有 Favorite 候选（#15 的口径）：owner（job.requesterId）标为
 * favorite、且这张 Job 对其可见的 Worker。同一 (owner, worker) 只留
 * 一条标记（#735 的存储约束）：标了 favorite 的人不会被同一 owner 再
 * 标 block，这里不用排除 block。查到一个就停，Profile 按标记逐个读。
 * job 收窄成 CandidateJob（#1612）：发布前的确认步骤只有表单值。
 */
export async function hasFavoriteCandidates(
  repo: Pick<Repository, "listRequesterMarks" | "getWorkerProfile">,
  job: CandidateJob,
): Promise<boolean> {
  const marks = await repo.listRequesterMarks(job.requesterId);
  const favoriteMarked = marks.filter((mark) => mark.kind === "favorite");
  for (const mark of favoriteMarked) {
    const profile = await repo.getWorkerProfile(mark.workerId);
    if (isJobVisibleToWorker(profile, job)) return true;
  }
  return false;
}

/**
 * 有没有 Priority 候选（#15 的口径）：这张 Job 对其可见、未被该
 * owner 标 block、Tier 为 senior / certified 的 Worker。Job 的
 * Requester 自己不算（照 pushNewJob 的口径，哪怕资料匹配）。可见性
 * 与 block 是纯内存筛。Tier 输入（统计与 Credential）用
 * listWorkerTierInputs 一次取全部（#1611）：查库次数固定、不随 Worker
 * 数增长，不逐人读 workerTierStats / listWorkerCredentials。Credential
 * 有效性跟 now 有关，在这里判（isCredentialValid），不下推成 SQL。job
 * 收窄成 CandidateJob（#1612）：发布前的确认步骤只有表单值。
 */
export async function hasPriorityCandidates(
  repo: Pick<
    Repository,
    | "listWorkerProfiles"
    | "listWorkerTierInputs"
    | "listRequesterMarks"
    | "listTierRules"
  >,
  job: CandidateJob,
  now: Date,
): Promise<boolean> {
  const [profiles, tierInputs, marks, rules] = await Promise.all([
    repo.listWorkerProfiles(),
    repo.listWorkerTierInputs(),
    repo.listRequesterMarks(job.requesterId),
    repo.listTierRules(),
  ]);
  const blocked = new Set(
    marks.filter((mark) => mark.kind === "block").map((mark) => mark.workerId),
  );
  const tierInputByUser = new Map(
    tierInputs.map((input) => [input.userId, input]),
  );
  for (const profile of profiles) {
    if (profile.userId === job.requesterId) continue;
    if (!isJobVisibleToWorker(profile, job)) continue;
    if (blocked.has(profile.userId)) continue;
    // 资料与 Tier 输入是两条查询、不是同一份数据快照：两次读取之间才
    // 存下资料的人只在 profiles 里，按零统计、没有 Credential 判（逐人
    // 读对他的返回）。
    const input = tierInputByUser.get(profile.userId) ?? {
      userId: profile.userId,
      stats: { completedJobs: 0, averageRating: null, ratingCount: 0 },
      credentials: [],
    };
    const hasCredential = input.credentials.some((credential) =>
      isCredentialValid(credential, now),
    );
    const { tier } = tierOf(input.stats, rules, hasCredential);
    if (tier === "senior" || tier === "certified") return true;
  }
  return false;
}

/**
 * 发布时算一张 Job 的开放阶段（#741）：配置读发布当时的
 * （getOpenPhaseConfig，每次读库不缓存，Operator 之后改配置只影响
 * 新发布的 Job），publishedAt 由调用方传（publishJob 的发布时刻，即
 * job.publishedAt）。算出的截止时刻由调用方存库（saveJobOpenPhase，
 * upsert），读取方与当前时刻比较，不起定时器（多实例约束）。
 */
export async function openPhaseForNewJob(
  repo: Pick<
    Repository,
    | "getOpenPhaseConfig"
    | "listRequesterMarks"
    | "getWorkerProfile"
    | "listWorkerProfiles"
    | "listWorkerTierInputs"
    | "listTierRules"
  >,
  job: Job,
  now: Date,
): Promise<JobOpenPhase> {
  const [config, hasFavorite, hasPriority] = await Promise.all([
    repo.getOpenPhaseConfig(),
    hasFavoriteCandidates(repo, job),
    hasPriorityCandidates(repo, job, now),
  ]);
  return computeOpenPhases({
    publishedAt: now,
    timeWindowStart: job.timeWindow.start,
    config,
    hasFavoriteCandidates: hasFavorite,
    hasPriorityCandidates: hasPriority,
  });
}

/**
 * 加价重开 Priority Window（#745）时的阶段计算：以改价时刻为起点重新
 * 起算，但只开 Priority Window——Favorite 专属期不再有
 * （hasFavoriteCandidates 固定 false，favoriteUntil 因此等于改价时刻，
 * 原来的专属期没结束也提前结束，票面决定），Priority Window 按
 * computeOpenPhases 照常压缩（离 Time Window 开始不足 1 小时直接公开，
 * 不足 10 分钟缩到 lead − 1 小时）；没有 Priority 候选时 priorityUntil
 * 也等于改价时刻（阶段即结束，重开不出窗口）。配置读改价当时的，每次读
 * 库不缓存（多实例约束）。
 */
export async function openPhaseForReprice(
  repo: Pick<
    Repository,
    | "getOpenPhaseConfig"
    | "listWorkerProfiles"
    | "listWorkerTierInputs"
    | "listRequesterMarks"
    | "listTierRules"
  >,
  job: Job,
  now: Date,
): Promise<JobOpenPhase> {
  const [config, hasPriority] = await Promise.all([
    repo.getOpenPhaseConfig(),
    hasPriorityCandidates(repo, job, now),
  ]);
  return computeOpenPhases({
    publishedAt: now,
    timeWindowStart: job.timeWindow.start,
    config,
    hasFavoriteCandidates: false,
    hasPriorityCandidates: hasPriority,
  });
}
