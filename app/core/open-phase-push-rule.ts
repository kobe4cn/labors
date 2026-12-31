// 开放阶段推进的推送规则（#652 拆 2/3，#1230；#3151 改成按边界标记续
// 推）：开放阶段只靠时间推进（job_open_phases 只存截止时刻，没有「当
// 前阶段」列），数据库里没有写入，检测只能放在 npm run scheduler 的到
// 期规则里（#649 推送只在调度轮里做），Web 进程不起定时器。每轮把
// 「open 且已推过（newJobPushedAt 有值，首轮推送归 newJobPushRule）」
// 的 Job 里、有「待推边界」的挑出来，经 pushNewJob 的 newlyOpenSince
// 只推「新获得资格」的 Worker：待推 = 边界 ≤ now、晚于首轮推送（发布
// 时就跳过的阶段截止时刻等于前一个时刻或发布时刻，#15，当作已推）且
// 对应 pushed_at 为空。上一阶段已有资格的人（含首轮因免打扰被跳过的，
// #16）不补推，免打扰与每日上限在 pushNewJob 里照常生效（#650）。
//
// 每轮发送额度与续推（#3151，SYS-016 同款）：单轮占 advance 锁的时间
// 约为「限额 × 短信延迟」，默认复用 NEW_JOB_PUSH_MAX_PUBLISHES_PER_ROUND
// （规则参数可覆盖），在本轮待推的 Job 之间均分（#3150 同款）。额度截
// 断的 Job 不写标记、不调回调，剩下的 Worker 下一轮接着推——判断待推
// 不能靠 lastAdvancedAt 窗口（截断后下一轮窗口已经过去，会漏推），靠
// job_open_phases 的 favorite_pushed_at / priority_pushed_at：一批推完
// （本单份额没用完）才把这张单所有 ≤ now 的待推边界一起写标记，再调
// 一次 onPhaseAdvanced。一次推进跨过两个边界时取最早的 b0，两阶段的
// 新受众并成一批，每人至多补推一条（claimJobPush 按 (Job, Worker) 再
// 兜一层）。
//
// onPhaseAdvanced（#652 拆 3/3，#1231）：只在推完写标记的那轮调——它
// 会发 NOTIFY、调度器被再触发一轮，续推的中间轮次调它会让调度器空转
// 到下一轮。给停着抢单列表页的 Worker 发「列表有变化」NOTIFY 用。core
// 层不碰 PG，由接线（marketplace.server.ts）注入；回调抛错只记日志，
// 不影响已完成的推送和同一轮的其他 Job。
//
// 本文件静态引入 new-job-push（连带 worker-visibility 的 nz-suburbs 约
// 234KB 数据表）：只能被测试与调度接线（marketplace.server.ts）引用，
// 不能从 app/core/marketplace/*、app/core/marketplace.ts 或路由引用
// （那些会打进前端包，约束同 new-job-push.ts 的头注释）。规则跑在
// advanceToNow 的 exclusive("advance") 锁里，内部不能再调 repo.exclusive，
// 否则死锁。单张 Job 出错只记 jobId 与错误类型（message 可能含隐私），
// 不拖垮同一轮的其他 Job（安全与部署约定）。
import type { Clock, Notifier, Repository } from "./ports";
import type { JobOpenPhase } from "./ports/open-phase";
import { NEW_JOB_PUSH_MAX_PUBLISHES_PER_ROUND } from "./new-job-push-rule";
import { pushNewJob, type VerifiedWorkers } from "./new-job-push";

/**
 * 一张 Job 在 now 时刻的待推边界，从早到晚（favoriteUntil ≤
 * priorityUntil，顺序检查即从早到晚）：边界 ≤ now（已跨过）、晚于首轮
 * 推送（发布时就跳过的阶段不补推，#15）且对应 pushed_at 还没写（额度
 * 截断的留给本轮续推）。没有阶段记录的 Job（旧 Job、发布时算阶段出错
 * 降级）返回空数组——按直接公开处理，永远没有边界。#745 加价重开会把
 * favoriteUntil 覆盖成改价时刻（同时清掉旧标记），同样是一个边界：差
 * 集判定 + claimJobPush 去重保证不多发，见 open-phase-push-rule.test.ts
 * 的固定用例。
 */
export function unpushedOpenPhaseBoundaries(input: {
  phase: JobOpenPhase | undefined;
  pushedAt: Date;
  now: Date;
}): Date[] {
  const { phase, pushedAt, now } = input;
  if (phase === undefined) return [];
  const boundaries: Date[] = [];
  for (const boundary of [phase.favoriteUntil, phase.priorityUntil]) {
    const marked =
      boundary === phase.favoriteUntil
        ? phase.favoritePushedAt
        : phase.priorityPushedAt;
    if (
      marked === undefined &&
      boundary.getTime() > pushedAt.getTime() &&
      boundary.getTime() <= now.getTime()
    ) {
      boundaries.push(boundary);
    }
  }
  return boundaries;
}

export function openPhasePushRule(deps: {
  repo: Repository;
  notifier: Notifier;
  clock: Clock;
  /** 跨过边界的 Job 在推送完成后的信号回调（#1231），可省（测试纯推送）。 */
  onPhaseAdvanced?: (jobId: string) => Promise<void>;
  /** 短信白名单的谓词（#2471），可省；原样透传 pushNewJob。 */
  smsAllows?: (phone: string) => boolean;
  /** 身份核验门禁的谓词（#2567），可省；原样透传 pushNewJob。 */
  verifiedWorkers?: VerifiedWorkers;
  /** 单轮发送上限（#3151），省略时用 NEW_JOB_PUSH_MAX_PUBLISHES_PER_ROUND。 */
  maxPublishesPerRound?: number;
}): (now: Date) => Promise<void> {
  return async (now: Date) => {
    // 额度对象每轮新建：跨轮共享会把上一轮的用量带到下一轮。
    const budget = {
      remaining:
        deps.maxPublishesPerRound ?? NEW_JOB_PUSH_MAX_PUBLISHES_PER_ROUND,
    };
    // 待推候选：open（listOpenJobs 只回 open 单）且已首轮推送——
    // newJobPushedAt 的过滤留在规则端（listOpenJobs 不做这层）。一次
    // listOpenJobs + 一次 listJobOpenPhases（#2077，#1101：查库次数
    // 是常数，不随 open Job 数增长）。
    const pushed = (await deps.repo.listOpenJobs()).flatMap((job) =>
      job.newJobPushedAt !== undefined
        ? [{ job, pushedAt: job.newJobPushedAt }]
        : [],
    );
    const phases = await deps.repo.listJobOpenPhases(
      pushed.map(({ job }) => job.id),
    );
    // 本轮真正待推的单：有待推边界才进轮转，按 newJobPushedAt 从早到
    // 晚（#3150；同刻发布的保持 seq 顺序，sort 稳定）。
    const due = pushed
      .flatMap(({ job, pushedAt }) => {
        const phase = phases.get(job.id);
        const boundaries = unpushedOpenPhaseBoundaries({
          phase,
          pushedAt,
          now,
        });
        return boundaries.length > 0 ? [{ job, phase, boundaries, pushedAt }] : [];
      })
      .sort((a, b) => a.pushedAt.getTime() - b.pushedAt.getTime());
    for (const [index, { job, phase, boundaries }] of due.entries()) {
      // 总额度用完：本轮到此为止，剩下的 Job 与 Worker 留给下一轮续推。
      if (budget.remaining <= 0) break;
      // 每轮额度在待推 Job 之间均分（#3150 同款）：本轮份额 = 剩余额度
      // ÷ 剩余待推单数（向上取整，至少 1），某张单没用完的份额留给后面
      // 的单。额度不限（Infinity，测试或旧行为）时不均分：每张单份额都
      // 是 Infinity、事后不扣总额度（Infinity - Infinity 是 NaN）。
      const unlimited = !Number.isFinite(budget.remaining);
      const share = unlimited
        ? Infinity
        : Math.max(1, Math.ceil(budget.remaining / (due.length - index)));
      const perJob = { remaining: share };
      try {
        // newlyOpenSince 取最早的待推边界 b0：两阶段的新受众并成一批。
        await pushNewJob(deps, job, {
          newlyOpenSince: boundaries[0],
          budget: perJob,
        });
        // 本单份额没用完说明合格 Worker 已全部 claim 过（推完）：把
        // 这张单所有待推边界一起写标记，再调一次回调。额度恰好用完时
        // 不能确定是否还有剩余 Worker，不写、不调——剩下的留到下一轮
        // （下一轮 claim 全部落空、发 0 条后再补标记，同 newJobPush
        // Rule）。标记带边界值条件（markJobOpenPhasePushed 内部比对），
        // 并发改价换新边界时不误标。
        if (perJob.remaining > 0 && phase !== undefined) {
          await deps.repo.markJobOpenPhasePushed(
            job.id,
            {
              favoriteUntil: boundaries.includes(phase.favoriteUntil)
                ? phase.favoriteUntil
                : undefined,
              priorityUntil: boundaries.includes(phase.priorityUntil)
                ? phase.priorityUntil
                : undefined,
            },
            now,
          );
          if (deps.onPhaseAdvanced) await deps.onPhaseAdvanced(job.id);
        }
      } catch (error) {
        // 只写 job id 与错误类型：message 可能含手机号、推送正文等隐私
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(
          `open phase push failed for job ${job.id}: ${errorName}`,
        );
      }
      // 实际用掉的份额从总额度扣（出错提前停、推完有余，都留给后面的
      // 单）；扣到 0 后下一轮循环开头 break。不限额时不扣。
      if (!unlimited) budget.remaining -= share - perJob.remaining;
    }
  };
}
