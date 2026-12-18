// 自动抢单的调度规则（#1953，ADR 0014）：手动时段（每个开放阶段开始后
// 留给手动 Grab 的 manualGrabMinutes）过后，按资格与顺序替启用规则的
// Worker 原子成交仍 open 的 Job。与手动 Grab 走同一个 grab（claimJob
// 原子段：比价、时间窗重叠、Tier 并发上限都在里面），成交后给 Worker
// 发 autoGrabbed；一人成交即停，被拒（GrabRejectedError：时间窗重叠、
// Tier 并发上限、Credential、Reliability、价格变动）换下一位候选，
// 其他错误（Job 已被抢走等）停止处理这张 Job、继续下一张。
//
// 本文件静态引入 auto-grab-match 与 job-distance（连带 worker-visibility
// / nz-suburbs 约 234KB 数据表）：只能被测试与调度接线引用，不能从
// app/core/marketplace/*、app/core/marketplace.ts 或路由引用（那些会
// 打进前端包）。规则跑在 advanceToNow 的 exclusive("advance") 锁里，
// 内部不能再调 repo.exclusive，否则死锁；grab / claimJob 只拿
// hashtext(workerId) 的 advisory lock，不会死锁。
//
// 本票不接 dueRules（#1114 的上限子票先做每天上限与两单最小间隔）：
// 接线前同一轮里一个 Worker 可以被自动抢到多张，接上限子票时收紧。
// 每轮批量读数据每样一次；每张 open Job 另查 2 次（阶段、Requester
// 标记），Reliability 只对筛完剩下的候选逐个查。单张 Job 兜住异常只记
// 日志：一条失败不拖垮同一轮的其他 Job（安全与部署约定）。

import { autoGrabEligibility } from "./auto-grab-eligibility";
import { autoGrabRuleMatches } from "./auto-grab-match";
import {
  defaultRandom,
  orderAutoGrabCandidates,
  type AutoGrabCandidate,
} from "./auto-grab-order";
import { qualifiedCategoryIds } from "./auto-grab-rule-categories";
import { isCredentialValid } from "./credential";
import { jobDistancesKm } from "./job-distance";
import { isGrabRejectedError } from "./marketplace/assignments";
import type { Marketplace } from "./marketplace";
import { openPhaseAccess } from "./open-phase-access";
import type {
  AutoGrabRule,
  Category,
  Job,
  Notifier,
  Repository,
  TierRule,
  WorkerProfile,
  WorkerTierInput,
} from "./ports";
import type { AutoGrabConfig, JobOpenPhase } from "./ports/open-phase";
import { tierOf } from "./tier";

/**
 * 一张 Job 当前所在开放阶段的开始时刻（ADR 0014 的手动时段从当前阶段
 * 起算）：没有阶段记录、或在 Favorite 专属期内取发布时刻；Priority
 * Window 内取 favoriteUntil；之后取 priorityUntil。阶段被压缩得比
 * manualGrabMinutes 还短时，开始时刻随阶段顺延，这个阶段里自然到不了
 * 点（宁可少抢，不特判）。
 */
export function autoGrabPhaseStartAt(
  phase: JobOpenPhase | undefined,
  job: Pick<Job, "publishedAt">,
  now: Date,
): Date {
  if (phase === undefined || now < phase.favoriteUntil) {
    return job.publishedAt;
  }
  if (now < phase.priorityUntil) {
    return phase.favoriteUntil;
  }
  return phase.priorityUntil;
}

/** 过了手动时段的 open Job：按开始时刻升序处理。 */
interface DueJob {
  job: Job;
  phase: JobOpenPhase | undefined;
  startedAt: Date;
}

/** 每轮开头一次批量读出的数据，候选判定全在内存里做，不再逐人查库。 */
interface RoundData {
  config: AutoGrabConfig;
  rules: AutoGrabRule[];
  banned: ReadonlySet<string>;
  profileByUser: ReadonlyMap<string, WorkerProfile>;
  tierInputByUser: ReadonlyMap<string, WorkerTierInput>;
  tierRules: TierRule[];
  categories: Category[];
}

export function autoGrabRule(deps: {
  repo: Repository;
  notifier: Notifier;
  /**
   * 懒取 Marketplace（写法照 payment-reconcile.ts）：成交走手动 Grab
   * 同一个 grab，资格判定用它的 getReliability。不直接拿实例是让生产
   * 接线能闭包引用组装结果，避开「单例在组装完成前被引用」的时序。
   */
  settle: () => Pick<Marketplace, "grab" | "getReliability">;
  /** 注入固定随机源得到确定顺序（测试用）；缺省 Math.random。 */
  random?: () => number;
}): (now: Date) => Promise<void> {
  const random = deps.random ?? defaultRandom;
  return async (now: Date) => {
    // 批量读数据，每样每轮只查一次（查库次数不随数据量增长）。
    const [config, jobs, rules, profiles, tierInputs, tierRules, categories, workersWithBan] =
      await Promise.all([
        deps.repo.getAutoGrabConfig(),
        deps.repo.listJobs(),
        deps.repo.listEnabledAutoGrabRules(),
        deps.repo.listWorkerProfiles(),
        deps.repo.listWorkerTierInputs(),
        deps.repo.listTierRules(),
        deps.repo.listCategories(),
        deps.repo.listWorkersWithBan(now),
      ]);
    const data: RoundData = {
      config,
      rules,
      banned: new Set(
        workersWithBan
          .filter((worker) => worker.ban !== null)
          .map((worker) => worker.id),
      ),
      profileByUser: new Map(profiles.map((profile) => [profile.userId, profile])),
      tierInputByUser: new Map(tierInputs.map((input) => [input.userId, input])),
      tierRules,
      categories,
    };

    // 算每张 open Job 当前阶段的开始时刻，过了手动时段的才处理；阶段
    // 记录留给 openPhaseAccess 用，不再二次查库。listJobs 是全表查询，
    // 状态在这里筛（仓库没有按状态查的方法）。按开始时刻升序处理。
    const manualUntilMs = config.manualGrabMinutes * 60_000;
    const due: DueJob[] = [];
    for (const job of jobs) {
      if (job.status !== "open") continue;
      const phase = await deps.repo.getJobOpenPhase(job.id);
      const startedAt = autoGrabPhaseStartAt(phase, job, now);
      if (now.getTime() >= startedAt.getTime() + manualUntilMs) {
        due.push({ job, phase, startedAt });
      }
    }
    due.sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());

    for (const { job, phase } of due) {
      try {
        await autoGrabJob({
          repo: deps.repo,
          notifier: deps.notifier,
          settle: deps.settle,
          random,
          data,
          job,
          phase,
          now,
        });
      } catch (error) {
        // 单张 Job 兜住：不标记、不重试，同一轮的其他 Job 照常处理。
        // 只写 job id 与错误类型，message 可能带地址等隐私。
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(`auto grab failed for job ${job.id}: ${errorName}`);
      }
    }
  };
}

/** 处理一张过了手动时段的 open Job：筛候选、按顺序排、依次尝试成交。 */
async function autoGrabJob(input: {
  repo: Repository;
  notifier: Notifier;
  settle: () => Pick<Marketplace, "grab" | "getReliability">;
  random: () => number;
  data: RoundData;
  job: Job;
  phase: JobOpenPhase | undefined;
  now: Date;
}): Promise<void> {
  const { repo, data, job, phase, now } = input;
  // Requester 标记每张 Job 查一次，Block 与 Favorite 从同一份结果拿
  //（先 Block 再阶段，#1050：被 Block 的不进阶段判定）。
  const marks = await repo.listRequesterMarks(job.requesterId);
  const markByWorker = new Map(marks.map((mark) => [mark.workerId, mark]));

  const candidates: AutoGrabCandidate[] = [];
  for (const rule of data.rules) {
    const workerId = rule.workerId;
    if (data.banned.has(workerId)) continue;
    if (workerId === job.requesterId) continue;
    const profile = data.profileByUser.get(workerId);
    // 资料与 Tier 输入是两条查询、不是同一份快照（同
    // hasPriorityCandidates 的口径）：只有资料的人按零统计、没有
    // Credential 判。
    const tierInput = data.tierInputByUser.get(workerId) ?? {
      userId: workerId,
      stats: { completedJobs: 0, averageRating: null, ratingCount: 0 },
      credentials: [],
    };
    const validCredentialTypeIds = new Set(
      tierInput.credentials
        .filter((credential) => isCredentialValid(credential, now))
        .map((credential) => credential.typeId),
    );
    const hasCredential = validCredentialTypeIds.size > 0;
    const { tier } = tierOf(tierInput.stats, data.tierRules, hasCredential);
    // newcomer 连启用资格都没有（autoGrabEligibility 的 newcomer 分支），
    // 先挡掉，不为他们查 Reliability。
    if (tier === "newcomer") continue;
    const distanceKm = jobDistancesKm(profile, job).toJobKm;
    if (
      !autoGrabRuleMatches(rule, job, {
        profile,
        qualifiedCategoryIds: qualifiedCategoryIds(
          data.categories,
          validCredentialTypeIds,
        ),
        distanceKm,
      }).ok
    ) {
      continue;
    }
    const mark = markByWorker.get(workerId);
    if (mark?.kind === "block") continue;
    // 开放阶段访问判定（#742 的核心纯函数，与命令层同一口径）：
    // hidden（Favorite 专属期的非 Favorite）与 waiting（Priority Window
    // 内 Tier 不够）都不算候选。Tier 已批量算好，这里不再逐人查库。
    const access = openPhaseAccess(phase, now, {
      isFavorite: mark?.kind === "favorite",
      tierAllowsPriority: tier === "senior" || tier === "certified",
    });
    if (access.kind !== "open") continue;
    const { score } = await input.settle().getReliability(workerId);
    if (
      !autoGrabEligibility(
        // 被 Ban 的 Worker 在循环开头已按 data.banned（批量
        // listWorkersWithBan）跳过，这里不再逐人查 Ban。
        { tier, reliability: score, banned: false },
        data.config.minReliability,
      ).ok
    ) {
      continue;
    }
    candidates.push({
      workerId,
      isFavorite: mark?.kind === "favorite",
      tier,
      reliability: score,
      distanceKm,
    });
  }

  for (const candidate of orderAutoGrabCandidates(candidates, input.random)) {
    let assignmentId: string;
    try {
      const assignment = await input.settle().grab(candidate.workerId, job.id, {
        expectedPrice: job.price,
      });
      assignmentId = assignment.id;
    } catch (error) {
      if (isGrabRejectedError(error)) {
        // 时间窗重叠、Tier 并发上限等：换下一位候选。
        continue;
      }
      // Job 已被抢走等：停止处理这张 Job（冒给上层按 Job 兜住）。
      throw error;
    }
    try {
      await input.notifier.publish(candidate.workerId, {
        kind: "autoGrabbed",
        jobId: job.id,
        assignmentId,
      });
    } catch (error) {
      // 通知失败不影响成交结果：只记日志（同 grab 里 jobGrabbed 的口径）。
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(`notification autoGrabbed ${job.id}: ${errorName}`);
    }
    // 一人成交即停，不把这张 Job 给后面的候选。
    return;
  }
}
