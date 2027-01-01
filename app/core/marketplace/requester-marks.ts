// 个人 Requester 对 Worker 的 Favorite / Block 标记（#874，GLOSSARY
// 「Favorite」「Block」）。存储与端口在 #735（requester_worker_marks），
// 本模块是命令层：目标是 Worker 账号才写库，不满足不写（fake 的
// setRequesterMark 不查外键，PG 会报 23503，所以必须先 getUser）。
// #742 起还挂开放阶段的读取侧判定（openPhaseAccessFor）：命令层拿不到
// repo 和 clock，所以放在 Marketplace 这里（mark 查询与 Block 判定共用）。

import { isPlausibleUserId } from "../ids";
import { openPhaseAccess, type OpenPhaseAccess } from "../open-phase-access";
import type { Job, Repository } from "../ports";
import type {
  JobOpenPhase,
  RequesterMark,
  RequesterMarkKind,
} from "../ports/open-phase";
import { tierForWorkerOnce, type TierMemo } from "../tier";
import type { MarketplaceContext } from "./context";

/**
 * 标记的目标不是 Worker 账号（#874）：账号不存在（含形状不对的 id）或
 * 角色 Requester / Operator。三种情况同一个错误（写法同
 * WarrantyRepairWorkerError），命令层映射成 404，不写库。
 */
export class RequesterMarkWorkerNotFoundError extends Error {
  constructor(workerId: unknown, reason: string) {
    super(`cannot mark worker ${String(workerId)}: ${reason}`);
    this.name = "RequesterMarkWorkerNotFoundError";
  }
}

/**
 * 目标必须是 Worker 账号：形状先挡（isPlausibleUserId，含 NUL / 斜杠 /
 * 非 ASCII 近形 / 超长的串绝不能进仓库），再查库核对角色。查用户再核对
 * role 的先例见 warranty-claim 的返修被指派者（#458）。
 */
async function requireWorkerAccount(
  repo: Repository,
  workerId: string,
): Promise<void> {
  if (!isPlausibleUserId(workerId)) {
    throw new RequesterMarkWorkerNotFoundError(workerId, "invalid id shape");
  }
  const target = await repo.getUser(workerId);
  if (target === undefined) {
    throw new RequesterMarkWorkerNotFoundError(workerId, "not found");
  }
  if (target.role !== "worker") {
    throw new RequesterMarkWorkerNotFoundError(
      workerId,
      `has role ${target.role}`,
    );
  }
}

/** Requester 对 Worker 的标记命令（#874）。 */
export interface RequesterMarkCommands {
  /**
   * 把 Worker 标为 Favorite 或 Block：同一 (ownerId, workerId) 后写覆盖
   * （含 kind 改变）。目标不是 Worker 账号抛
   * RequesterMarkWorkerNotFoundError，不写库。ownerId 与 jobs.requesterId
   * 同口径（ADR 0007：userId 或 orgId，Organization 的标记谁能改、撤见
   * #3662）。以 Organization 名义标记时传 markedBy（操作者 userId，
   * #3708）；个人名义不传，marked_by 保持 NULL。
   */
  markWorker(
    ownerId: string,
    workerId: string,
    kind: RequesterMarkKind,
    markedBy?: string,
  ): Promise<void>;
  /**
   * 取消标记（没有标记时是 no-op）。目标校验同 markWorker：不是
   * Worker 账号一样抛 RequesterMarkWorkerNotFoundError、不写库。
   */
  unmarkWorker(ownerId: string, workerId: string): Promise<void>;
  /** ownerId 名下的全部标记，按 workerId 升序（端口契约，#873），不再排序。 */
  listWorkerMarks(ownerId: string): Promise<RequesterMark[]>;
  /**
   * worker 被 ownerId 标的标记（#742）：把 favorite / block / 无标记
   * 区分开——命令层先判 block、再把剩下的连同阶段一起交给
   * openPhaseAccessFor（Favorite 专属期判定要知道是不是 favorite），
   * getRequesterMark 直转。
   */
  requesterMarkFor(
    ownerId: string,
    workerId: string,
  ): Promise<RequesterMarkKind | undefined>;
  /**
   * 单条标记全量（#3708）：getRequesterMarkDetail 直转，命令层据此区分
   * 「没有标记」与「别人做的标记」，以及页面判能不能改、撤。
   */
  requesterMarkDetailFor(
    ownerId: string,
    workerId: string,
  ): Promise<RequesterMark | undefined>;
  /**
   * 该 Worker 被各 owner 标的全部标记（#3355，#3299）：ownerId → kind，
   * 一条查询；没有标记的 owner 不在 Map 里。命令层据此一次配好一批
   * Job 的 marks（可抢列表的查库次数不随 Requester 数增长），单张单的
   * 判定仍走 requesterMarkFor。workerId 形状不合法返回空 Map。
   */
  requesterMarksForWorker(
    workerId: string,
  ): Promise<Map<string, RequesterMarkKind>>;
  /**
   * worker 在这张 Job 的开放阶段里处于什么位置（#742）：读
   * job_open_phases（没有记录按直接公开处理，#742 的约定），按当前
   * 时刻折算成 hidden / waiting / open（openPhaseAccess）。mark 是
   * owner（job.requesterId 同口径，ADR 0007）名下的标记，调用方一次
   * 查出后 Block 判定与这里共用，不再单独查库。Tier 只在 Priority
   * Window 内、mark 不是 favorite 时才读（tierForWorker 每次 3 次库
   * 查，可抢列表里每张 Job 都要走这里）；senior / certified 算有
   * Priority 资格。tierMemo（#1050）是调用方命令函数局部新建的请求内
   * 缓存格：同一个请求里多张 Job 共用，Tier 整个请求最多算一次；不传
   * 时每次现算，行为不变。
   */
  openPhaseAccessFor(
    job: Job,
    workerId: string,
    mark: RequesterMarkKind | undefined,
    tierMemo?: TierMemo,
  ): Promise<OpenPhaseAccess>;
  /**
   * 列表批量判定的准备步骤（#3299）：读 listActiveOpenJobPhases(now)
   * （仍生效的 open Job 阶段，一条查询），只在确实存在「now 处于
   * Priority Window」的阶段时算一次 Tier（tierForWorkerOnce，共用
   * tierMemo）。返回的三项交给逐张的 openPhaseAccess
   *（../open-phase-access，纯函数）同步判定：没有阶段记录的单直接判
   * open。与 accessFromPhase 等价——Tier 资格是 Worker 级的，整批共用
   * 一次；openPhaseAccess 只在 Priority Window 分支读 tierAllowsPriority，
   * 读法是 isFavorite || tierAllowsPriority。全量路径
   * openPhaseAccessForJobs 仍走这一步；#3365 的分页快照事务最初也用它，
   * #3568 起改走 openPhaseBrowseContext（开放阶段并入快照，事务外不再
   * 查一次），依赖的「准备与纯函数拆分」不变。
   */
  prepareOpenPhaseAccess(
    workerId: string,
    tierMemo?: TierMemo,
  ): Promise<{
    now: Date;
    phases: ReadonlyMap<string, JobOpenPhase>;
    tierAllowsPriority: boolean;
  }>;
  /**
   * 抢单列表分页版的浏览上下文（#3568）：同步返回当前时刻，不查库——
   * 开放阶段由调用方拿着这个 now 在 browseOpenJobs 的只读快照事务里查
   * （端口已带仍生效阶段的查询），事务外不再预先查一次。Tier 不在这里
   * 算：返回的 tierAllowsPriority 是惰性函数，调用（事务结束后）才照
   * prepareOpenPhaseAccess 的口径算一次 Tier（tierForWorkerOnce，共用
   * tierMemo），senior / certified 返回 true。pick 必须同步（#3360），
   * 事务里一律按「Tier 不放行」判定，本页有 waiting 行时调用方才调
   * tierAllowsPriority 把这些行改回 open——本页没有 waiting 行时 Tier
   * 一次都不算。
   */
  openPhaseBrowseContext(
    workerId: string,
    tierMemo?: TierMemo,
  ): { now: Date; tierAllowsPriority: () => Promise<boolean> };
  /**
   * 批量版（#2474，#3299 起走 prepareOpenPhaseAccess + 同步判定）：
   * 阶段整批读一次（repo.listActiveOpenJobPhases，只取仍生效的，
   * 查库次数是常数、不随开放单数增长；#2077 / #1101），Tier 整批至多
   * 算一次，之后逐张用纯函数 openPhaseAccess 判定（同一个 now，结果
   * 与逐张调单张版一致）。marks 按 requesterId → 标记（调用方批量查好
   * 传入；被 Block 的单在调用方就滤掉，不进 jobs）。没有阶段记录的
   * Job（含阶段已过期的）判 open，同样进返回的 Map（jobId → 结果）。
   */
  openPhaseAccessForJobs(
    jobs: readonly Job[],
    workerId: string,
    marks: ReadonlyMap<string, RequesterMarkKind | undefined>,
    tierMemo?: TierMemo,
  ): Promise<Map<string, OpenPhaseAccess>>;
}

export function createRequesterMarkCommands(
  ctx: MarketplaceContext,
): RequesterMarkCommands {
  const { repo } = ctx;

  // 拿到 phase 之后的判定（#2474 抽出，单张 / 批量共用，两条路结果
  // 一致）：Tier 只在 Priority Window 内、非 Favorite 时参与判定，其余
  // 时段传 false 即可（openPhaseAccess 不会看它），省掉 tierForWorker
  // 的 3 次库查——可抢列表里每张 Job 都要走这里。tierMemo 让同一个
  // 请求里多张 Job 共用一次判定（#1050）。
  async function accessFromPhase(
    phase: JobOpenPhase | undefined,
    now: Date,
    workerId: string,
    mark: RequesterMarkKind | undefined,
    tierMemo?: TierMemo,
  ): Promise<OpenPhaseAccess> {
    if (phase === undefined) {
      return { kind: "open" };
    }
    const inPriorityWindow =
      now >= phase.favoriteUntil && now < phase.priorityUntil;
    let tierAllowsPriority = false;
    if (inPriorityWindow && mark !== "favorite") {
      const { tier } = await tierForWorkerOnce(repo, workerId, now, tierMemo);
      tierAllowsPriority = tier === "senior" || tier === "certified";
    }
    return openPhaseAccess(phase, now, {
      isFavorite: mark === "favorite",
      tierAllowsPriority,
    });
  }

  // 列表批量判定的准备步骤（#3299）：阶段 + Tier 一次配好，之后逐张
  // 用 openPhaseAccess 同步判定。#3365 的只读快照事务复用这一步。
  async function prepareOpenPhaseAccess(
    workerId: string,
    tierMemo?: TierMemo,
  ): Promise<{
    now: Date;
    phases: ReadonlyMap<string, JobOpenPhase>;
    tierAllowsPriority: boolean;
  }> {
    // 仍生效的阶段一条查出（#3299）：行数只随「正在阶段中」的单数
    // 增长，不再把全部可见单的 id 放进 IN 列表。已过期的阶段不在
    // 结果里，逐张判定时等价于没有记录（判 open）。
    const now = ctx.clock.now();
    const phases = await repo.listActiveOpenJobPhases(now);
    // Tier 只在确实存在 Priority Window 中的阶段时算一次（整批共用，
    // 省查口径同 accessFromPhase；tierMemo 照传，#1050）。
    let tierAllowsPriority = false;
    for (const phase of phases.values()) {
      if (now >= phase.favoriteUntil && now < phase.priorityUntil) {
        const { tier } = await tierForWorkerOnce(repo, workerId, now, tierMemo);
        tierAllowsPriority = tier === "senior" || tier === "certified";
        break;
      }
    }
    return { now, phases, tierAllowsPriority };
  }

  // 分页快照路径的浏览上下文（#3568）：只同步取 now，Tier 挪到惰性
  // 函数——调用时（事务结束后）才查库，不调就不算。口径同
  // prepareOpenPhaseAccess：senior / certified 算有 Priority 资格；
  // tierMemo 照传（#1050），一个请求内至多算一次。
  function openPhaseBrowseContext(workerId: string, tierMemo?: TierMemo) {
    const now = ctx.clock.now();
    return {
      now,
      async tierAllowsPriority(): Promise<boolean> {
        const { tier } = await tierForWorkerOnce(repo, workerId, now, tierMemo);
        return tier === "senior" || tier === "certified";
      },
    };
  }

  return {
    async markWorker(ownerId, workerId, kind, markedBy?) {
      await requireWorkerAccount(repo, workerId);
      await repo.setRequesterMark(ownerId, workerId, kind, markedBy);
    },
    async unmarkWorker(ownerId, workerId) {
      await requireWorkerAccount(repo, workerId);
      await repo.removeRequesterMark(ownerId, workerId);
    },
    listWorkerMarks(ownerId) {
      return repo.listRequesterMarks(ownerId);
    },
    requesterMarkFor(ownerId, workerId) {
      return repo.getRequesterMark(ownerId, workerId);
    },
    requesterMarkDetailFor(ownerId, workerId) {
      return repo.getRequesterMarkDetail(ownerId, workerId);
    },
    requesterMarksForWorker(workerId) {
      return repo.listRequesterMarksForWorker(workerId);
    },
    async openPhaseAccessFor(job, workerId, mark, tierMemo) {
      const phase = await repo.getJobOpenPhase(job.id);
      return accessFromPhase(phase, ctx.clock.now(), workerId, mark, tierMemo);
    },
    prepareOpenPhaseAccess,
    openPhaseBrowseContext,
    async openPhaseAccessForJobs(jobs, workerId, marks, tierMemo) {
      // 准备一次（阶段 + Tier），逐张同步判定（#3299）：批量路径里不再
      // 每张单一个 await，15–17ms 的逐张开销没有了。判定本体
      // openPhaseAccess 是纯函数，与 accessFromPhase 等价（见
      // prepareOpenPhaseAccess 的注释）。
      const { now, phases, tierAllowsPriority } =
        await prepareOpenPhaseAccess(workerId, tierMemo);
      const accesses = new Map<string, OpenPhaseAccess>();
      for (const job of jobs) {
        accesses.set(
          job.id,
          openPhaseAccess(phases.get(job.id), now, {
            isFavorite: marks.get(job.requesterId) === "favorite",
            tierAllowsPriority,
          }),
        );
      }
      return accesses;
    },
  };
}
