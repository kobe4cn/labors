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
// 每天上限与两单最小间隔已在筛候选时核对（#1998，ADR 0014「上限和间
// 隔怎么算」）：同一 Worker 每成交一张就重新核对，超出的跳过、换下一
// 位候选；只数自动成交的单（手动 Grab 没有 autoGrabbedAt，天然不计）。
// 放弃过这张 Job 的 Worker 也不再自动派（#1999，ADR 0014「放弃后回到
// 可抢」）：他本人手动 Grab 不受限，每轮多 1 次查询。dueRules 的接线
// 由 marketplace.server.ts 注入（#2000），排在十条规则的最后。每轮批量
// 读数据每样一次（open Job 的开放阶段也是一次批量查出，#2077）；每张
// open Job 另查 1 次 Requester 标记，Reliability 只对筛完剩下的候选逐个
// 查，且同一轮里同一个 Worker 只算一次（本轮 RoundData 内复用，#2076）。
// 没有启用的规则时整轮提前返回，连全表 Job 都不读（#2076）。单张 Job
// 兜住异常只记日志：一条失败不拖垮同一轮的其他 Job（安全与部署约定）。
//
// 身份核验没通过的 Worker 不自动派（#2568，ADR 0021）：自动成交直接调
// settle().grab，不经过命令层的核验门槛，所以必须在这里筛。可选
// deps.verifiedWorkers 每轮按全部规则的 Worker 批量查一次；没注入时不
// 过滤（只给不关心核验的测试用，生产接线必注入）。
//
// 签证到期日早于 Time Window 结束日的 Job 也不派（#2758，ADR 0023）：
// 生产接线改注 deps.workRights（与 verifiedWorkers 二选一，每轮仍只查
// 一次，currentWorkRights 的口径已含身份核验），筛候选时用与手动 Grab
// 同一个 visaCoversJob（按新西兰当地日比）跳过晚于签证到期日的 Job。

import { localDayKey } from "../i18n/datetime";
import { autoGrabEligibility } from "./auto-grab-eligibility";
import { autoGrabLimitReached } from "./auto-grab-limits";
import { autoGrabRuleMatches } from "./auto-grab-match";
import {
  defaultRandom,
  orderAutoGrabCandidates,
  type AutoGrabCandidate,
} from "./auto-grab-order";
import { qualifiedCategoryIds } from "./auto-grab-rule-categories";
import { isCredentialValid } from "./credential";
import { jobDistancesKm } from "./job-distance";
import type { VerifiedWorkers } from "./new-job-push";
import { isGrabRejectedError } from "./marketplace/assignments";
import type { Marketplace } from "./marketplace";
import { openPhaseAccess } from "./open-phase-access";
import { visaCoversJob } from "./work-rights";
import type {
  Assignment,
  AutoGrabRule,
  Category,
  Job,
  Notifier,
  Repository,
  TierRule,
  WorkerAvailability,
  WorkerProfile,
  WorkerTierInput,
} from "./ports";
import type { AutoGrabConfig, JobOpenPhase } from "./ports/open-phase";
import { tierOf } from "./tier";

const MINUTE_MS = 60_000;
// 自动成交的回看窗口下限：本地一天最长 25 小时（夏令时切换日），当天
// 已成交的单最早在 now − 25h；有效间隔上限可能更长，取更早者。
const DAY_LOOKBACK_MS = 25 * 60 * MINUTE_MS;

/**
 * 一张 Job 当前所在开放阶段的开始时刻（ADR 0014 的手动时段从当前阶段
 * 起算）：没有阶段记录取发布时刻；在 Favorite 专属期内取阶段起点
 * startsAt（付款晚于发布、转 open 时重算阶段才有，#2070），没有就取
 * 发布时刻；Priority
 * Window 内取 favoriteUntil；之后取 priorityUntil。阶段被压缩得比
 * manualGrabMinutes 还短时，开始时刻随阶段顺延，这个阶段里自然到不了
 * 点（宁可少抢，不特判）。
 */
export function autoGrabPhaseStartAt(
  phase: JobOpenPhase | undefined,
  job: Pick<Job, "publishedAt">,
  now: Date,
): Date {
  if (phase === undefined) {
    return job.publishedAt;
  }
  if (now < phase.favoriteUntil) {
    return phase.startsAt ?? job.publishedAt;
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
  /** 本轮核验通过的 Worker（#2568）；undefined 表示没注入谓词、不过滤。 */
  verified: ReadonlySet<string> | undefined;
  /**
   * 本轮有当前有效工作权利的 Worker 的签证到期日（#2758）：null = 公民 /
   * 居民签证，没有到期日；undefined 表示没注入 workRights、不按到期日
   * 过滤（只注入 verifiedWorkers 的旧测试）。keys 与 verified 一致。
   */
  visaExpiry: ReadonlyMap<string, string | null> | undefined;
  profileByUser: ReadonlyMap<string, WorkerProfile>;
  tierInputByUser: ReadonlyMap<string, WorkerTierInput>;
  tierRules: TierRule[];
  categories: Category[];
  /**
   * workerId → 本轮回看窗口内的自动成交时刻（升序，含已放弃的单）。
   * 只在本轮内存里用：成交后追加、跨 Job 共享，让同一 Worker 每成交
   * 一张就重新核对上限与间隔（ADR 0014）；不跨轮缓存（多实例约定），
   * 下一轮从仓库重新读。
   */
  autoGrabs: Map<string, Date[]>;
  /**
   * workerId → 本轮已发起的 Reliability 计算（#2076）：同一轮里同一个
   * Worker 是多张到期 Job 的候选时只算一次，后面的 Job 直接复用。存
   * Promise 让首个调用处与后续复用处等式一致；失败的不留缓存，同一轮
   * 后面的 Job 重新查。不跨轮缓存（多实例约定），下一轮重新计算——
   * 成交会改 Tier 相关统计，但 Reliability 在同一轮里不会变，缓存安全。
   */
  reliabilityByWorker: Map<string, Promise<number>>;
  /**
   * workerId → 可工作时间（#3113）：slotMode availability 的规则给
   * autoGrabRuleMatches 判 slot 用。没存过的 Worker 不在 Map 里（等价
   * 不限制）。一轮开头随其他数据批量读一次，不随规则数增长。
   */
  availabilityByWorker: Map<string, WorkerAvailability>;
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
  /**
   * 身份核验门禁（#2568）：按规则的 Worker id 批量返回核验通过的集合，
   * today 是 localDayKey(now) 的奥克兰本地日。不注入就不过滤。
   */
  verifiedWorkers?: VerifiedWorkers;
  /**
   * 工作权利门禁（#2758）：与 verifiedWorkers 二选一——注入了本项就只
   * 调它（currentWorkRights 的口径已含身份核验，keys 即核验名单），不再
   * 调 verifiedWorkers；只注入 verifiedWorkers 时保持旧行为、不按到期日
   * 过滤。today 是 localDayKey(now) 的奥克兰本地日。
   */
  workRights?: (
    ids: readonly string[],
    today: string,
  ) => Promise<ReadonlyMap<string, { visaExpiresOn: string | null }>>;
}): (now: Date) => Promise<void> {
  const random = deps.random ?? defaultRandom;
  return async (now: Date) => {
    // config 与规则先读：每天上限 / 两单间隔的有效值要夹到平台值
    //（#1954 决定 1），自动成交的回看窗口取决于全轮最大的有效间隔，
    // 这一条依赖前两条的结果，不能与其余批量读并行。总量仍是每样一次。
    const config = await deps.repo.getAutoGrabConfig();
    const rules = await deps.repo.listEnabledAutoGrabRules();
    // 没有启用的规则时整轮直接返回：没有要成交的东西，不读全表 Job、
    // 不逐张查开放阶段（#2076）。
    if (rules.length === 0) return;
    const since = new Date(
      now.getTime() -
        Math.max(
          DAY_LOOKBACK_MS,
          Math.max(
            config.minIntervalMinutes,
            ...rules.map((rule) => rule.minIntervalMinutes),
          ) * MINUTE_MS,
        ),
    );
    // 批量读数据，每样每轮只查一次（查库次数不随数据量增长）。
    const ruleWorkerIds = rules.map((rule) => rule.workerId);
    const [
      jobs,
      profiles,
      tierInputs,
      tierRules,
      categories,
      workersWithBan,
      autoGrabRecords,
      availabilities,
      gate,
    ] = await Promise.all([
      deps.repo.listJobs(),
      deps.repo.listWorkerProfiles(),
      deps.repo.listWorkerTierInputs(),
      deps.repo.listTierRules(),
      deps.repo.listCategories(),
      deps.repo.listWorkersWithBan(now),
      deps.repo.listAutoGrabsSince(since),
      deps.repo.listWorkerAvailabilities(),
      // 工作权利（#2758）与身份核验（#2568）的门禁二选一：注入了
      // workRights 就只调它，不再调 verifiedWorkers；两条路都归一成
      // { verified, visaExpiry }，只注入 verifiedWorkers 时 visaExpiry
      // 为 undefined、不按到期日过滤。
      deps.workRights !== undefined
        ? deps.workRights(ruleWorkerIds, localDayKey(now)).then((rights) => ({
            verified: new Set(rights.keys()),
            visaExpiry: new Map(
              [...rights].map(([workerId, right]) => [
                workerId,
                right.visaExpiresOn,
              ]),
            ),
          }))
        : Promise.resolve(
            deps.verifiedWorkers?.(ruleWorkerIds, localDayKey(now)),
          ).then((verified) => ({ verified, visaExpiry: undefined })),
    ]);
    // listAutoGrabsSince 按成交时刻升序返回，追加建组保持升序。
    const autoGrabs = new Map<string, Date[]>();
    for (const record of autoGrabRecords) {
      const grabs = autoGrabs.get(record.workerId);
      if (grabs === undefined) {
        autoGrabs.set(record.workerId, [record.autoGrabbedAt]);
      } else {
        grabs.push(record.autoGrabbedAt);
      }
    }
    const data: RoundData = {
      config,
      rules,
      banned: new Set(
        workersWithBan
          .filter((worker) => worker.ban !== null)
          .map((worker) => worker.id),
      ),
      verified: gate.verified,
      visaExpiry: gate.visaExpiry,
      profileByUser: new Map(profiles.map((profile) => [profile.userId, profile])),
      tierInputByUser: new Map(tierInputs.map((input) => [input.userId, input])),
      tierRules,
      categories,
      autoGrabs,
      reliabilityByWorker: new Map(),
      availabilityByWorker: new Map(
        availabilities.map((availability) => [availability.workerId, availability]),
      ),
    };

    // 算每张 open Job 当前阶段的开始时刻，过了手动时段的才处理；阶段
    // 记录留给 openPhaseAccess 用，不再二次查库。listJobs 是全表查询，
    // 状态在这里筛（仓库没有按状态查的方法）。开放阶段一次批量查出
    //（#2077，#1101：查库次数不随 open Job 数增长），没存过的 Job
    // 不在 Map 里，autoGrabPhaseStartAt 按 undefined 处理。批量调用与
    // 其他每轮批量读一样在单张 try/catch 之外：失败则整轮失败（语义
    // 不变）。按开始时刻升序处理。
    const manualUntilMs = config.manualGrabMinutes * MINUTE_MS;
    const openJobs = jobs.filter((job) => job.status === "open");
    const phases = await deps.repo.listJobOpenPhases(
      openJobs.map((job) => job.id),
    );
    const due: DueJob[] = [];
    for (const job of openJobs) {
      const phase = phases.get(job.id);
      const startedAt = autoGrabPhaseStartAt(phase, job, now);
      if (now.getTime() >= startedAt.getTime() + manualUntilMs) {
        due.push({ job, phase, startedAt });
      }
    }
    // 开放时刻相同时按发布时刻、再按 id 排：顺序确定，不依赖仓库的
    // 返回顺序（多实现一致）。
    due.sort(
      (a, b) =>
        a.startedAt.getTime() - b.startedAt.getTime() ||
        a.job.publishedAt.getTime() - b.job.publishedAt.getTime() ||
        a.job.id.localeCompare(b.job.id),
    );

    // 放弃过这些 Job 的 Worker（#1999）：只对 due Job 一次查出（早于
    // due 计算的批量读不知道哪些 Job 到点，全部 open Job 的 id 会多查）。
    // 放弃不删行，abandonedAt 有值即可，不按 status 筛。
    const abandonedByJob = new Map<string, Set<string>>();
    const abandoned = await deps.repo.listAbandonedWorkers(
      due.map((d) => d.job.id),
    );
    for (const { jobId, workerId } of abandoned) {
      let workers = abandonedByJob.get(jobId);
      if (workers === undefined) {
        workers = new Set();
        abandonedByJob.set(jobId, workers);
      }
      workers.add(workerId);
    }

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
          abandonedWorkers: abandonedByJob.get(job.id) ?? new Set<string>(),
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

/** 本轮内复用 Reliability（#2076，data.reliabilityByWorker 的取用逻辑）：
    同一 Worker 第一次算、之后直接复用；失败的不留缓存，错误照旧冒给
    单张 Job 的 try/catch。 */
function reliabilityScore(
  data: RoundData,
  workerId: string,
  settle: () => Pick<Marketplace, "getReliability">,
): Promise<number> {
  const cached = data.reliabilityByWorker.get(workerId);
  if (cached !== undefined) return cached;
  const pending = settle().getReliability(workerId).then(
    (assessment) => assessment.score,
    (error: unknown) => {
      data.reliabilityByWorker.delete(workerId);
      throw error;
    },
  );
  data.reliabilityByWorker.set(workerId, pending);
  return pending;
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
  /** 在这张 Job 上放弃过的 Worker（#1999）：自动分配跳过，grab 不改。 */
  abandonedWorkers: ReadonlySet<string>;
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
    // 核验没通过的不派（#2568）：在查 Reliability、调 grab 之前挡掉。
    if (data.verified !== undefined && !data.verified.has(workerId)) continue;
    // Time Window 结束日（新西兰当地日）晚于签证到期日的 Job 不派
    // （#2758，ADR 0023）：与手动 Grab 同一个 visaCoversJob（null 放行、
    // 到期当天算覆盖）。keys 与 verified 同源，走到这里的一定在
    // visaExpiry 里，`?? null` 只是类型兜底。
    if (
      data.visaExpiry !== undefined &&
      !visaCoversJob(data.visaExpiry.get(workerId) ?? null, job.timeWindow.end)
    ) {
      continue;
    }
    if (workerId === job.requesterId) continue;
    // 放弃过这张 Job 的不再自动派（#1999，ADR 0014「放弃后回到可抢」）：
    // 放弃可能是想退出这张单，派回去等于没收他的放弃；手动 Grab 走
    // grab、不经这里，不受影响。只排除在这张 Job 上放弃过的人。
    if (input.abandonedWorkers.has(workerId)) continue;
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
        availability: data.availabilityByWorker.get(workerId),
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
    // 每天上限与两单最小间隔（#1998，ADR 0014）：记录批量读好，这里
    // 纯内存核对，超限的先跳过、不查 Reliability（查询预算）。
    if (
      autoGrabLimitReached({
        grabs: data.autoGrabs.get(workerId) ?? [],
        now,
        rule,
        config: data.config,
      })
    ) {
      continue;
    }
    const score = await reliabilityScore(data, workerId, input.settle);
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
    let assignment: Assignment;
    try {
      assignment = await input.settle().grab(candidate.workerId, job.id, {
        expectedPrice: job.price,
        // 自动成交记来源（#1998）：Assignment.autoGrabbedAt = 成交时刻，
        // 每天上限与两单间隔只数有这个时刻的单。
        auto: true,
      });
    } catch (error) {
      if (isGrabRejectedError(error)) {
        // 时间窗重叠、Tier 并发上限等：换下一位候选。
        continue;
      }
      // Job 已被抢走等：停止处理这张 Job（冒给上层按 Job 兜住）。
      throw error;
    }
    // 每成交一张就把这次成交加进该 Worker 的记录，同一轮里后面的 Job
    // 重新核对上限与间隔（ADR 0014「每抢到一张，就重新核对」）。grab
    // 内部以 clock.now() 为成交时刻，与规则的 now 可能差一点，以返回
    // 值为准；auto: true 下缺键到不了，兜底退回规则的 now。
    const grabbedAt = assignment.autoGrabbedAt ?? now;
    const grabs = data.autoGrabs.get(candidate.workerId);
    if (grabs === undefined) {
      data.autoGrabs.set(candidate.workerId, [grabbedAt]);
    } else {
      grabs.push(grabbedAt);
      grabs.sort((a, b) => a.getTime() - b.getTime());
    }
    try {
      await input.notifier.publish(candidate.workerId, {
        kind: "autoGrabbed",
        jobId: job.id,
        assignmentId: assignment.id,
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
