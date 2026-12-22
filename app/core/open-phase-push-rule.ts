// 开放阶段推进的推送规则（#652 拆 2/3，#1230）：开放阶段只靠时间推进
// （job_open_phases 只存截止时刻，没有「当前阶段」列），数据库里没有
// 写入，检测只能放在 npm run scheduler 的到期规则里（#649 推送只在调
// 度轮里做），Web 进程不起定时器。advanceToNow 每一轮把「open 且已推
// 过（newJobPushedAt 有值，首轮推送归 newJobPushRule）」的 Job 里、
// 这一轮刚跨过阶段边界（Favorite 专属期 → Priority Window → 公开）的
// 挑出来，经 pushNewJob 的 newlyOpenSince 只推「新获得资格」的匹配
// Worker：上一阶段已有资格的人（含首轮因免打扰被跳过的，#16）不补推，
// 免打扰与每日上限在 pushNewJob 里照常生效（#650）。
//
// 时间窗的 from = max(上一轮 lastAdvancedAt, newJobPushedAt)：上一轮
// 已经处理过更早的边界；首轮推送之前的边界（被跳过的阶段截止时刻等于
// 前一个时刻或发布时刻，#15）已由首轮按当时的阶段筛过。满足
// from < b ≤ now 的边界取最早的一个 b0——一次推进跨过两个边界时，差
// 集按「b0 前一刻是否有资格」算，两个阶段的新受众并成一批，每人至多
// 补推一条（claimJobPush 按 (Job, Worker) 再兜一层）。
//
// onPhaseAdvanced（#652 拆 3/3，#1231）：每张跨过边界的 Job 在推送后
// 调一次，给停着抢单列表页的 Worker 发「列表有变化」NOTIFY 用。core
// 层不碰 PG，由接线（marketplace.server.ts）注入；回调抛错只记日志，
// 不影响已完成的推送和同一轮的其他 Job。
//
// 本文件静态引入 new-job-push（连带 worker-visibility 的 nz-suburbs 约
// 234KB 数据表）：只能被测试与调度接线（marketplace.server.ts）引用，
// 不能从 app/core/marketplace/*、app/core/marketplace.ts 或路由引用
// （那些会打进前端包，约束同 new-job-push.ts 的头注释）。规则跑在
// advanceToNow 的 exclusive("advance") 锁里、saveSystemState 之前执行
// （读到的 lastAdvancedAt 是上一轮的值），内部不能再调 repo.exclusive，
// 否则死锁。单张 Job 出错只记 jobId 与错误类型（message 可能含隐私），
// 不拖垮同一轮的其他 Job（安全与部署约定）。
import type { Clock, Notifier, Repository } from "./ports";
import type { JobOpenPhase } from "./ports/open-phase";
import { pushNewJob } from "./new-job-push";

/**
 * 一张 Job 在这一轮 (from, now] 里最早跨过的阶段边界，没有返回
 * undefined。from 由上一轮推进时刻与首轮推送时刻取较晚者；被跳过的
 * 阶段截止时刻等于前一个时刻（#15），一定不晚于 from，自然落在窗外，
 * 不用特判。#745 加价重开 Priority Window 会把 favoriteUntil 覆盖成
 * 改价时刻，同样是一个边界：差集判定 + claimJobPush 去重保证不多发，
 * 见 open-phase-push-rule.test.ts 的固定用例。没有阶段记录的 Job（旧
 * Job、发布时算阶段出错降级）按直接公开处理，永远没有边界。
 */
export function crossedOpenPhaseBoundary(input: {
  phase: JobOpenPhase | undefined;
  from: Date;
  now: Date;
}): Date | undefined {
  const { phase, from, now } = input;
  if (phase === undefined) return undefined;
  // favoriteUntil ≤ priorityUntil（priority 顺接 favorite 顺接发布），
  // 顺序检查即从早到晚，命中即返回。
  for (const boundary of [phase.favoriteUntil, phase.priorityUntil]) {
    const at = boundary.getTime();
    if (at > from.getTime() && at <= now.getTime()) {
      return boundary;
    }
  }
  return undefined;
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
  verifiedWorkers?: (
    ids: readonly string[],
    today: string,
  ) => Promise<ReadonlySet<string>>;
}): (now: Date) => Promise<void> {
  return async (now: Date) => {
    // 在 exclusive("advance") 锁里、saveSystemState 之前执行：读到的
    // lastAdvancedAt 是上一轮的值。没有记录说明首轮推送（newJobPush
    // Rule）都还没跑过，无从谈「下一阶段」，本轮不处理。
    const state = await deps.repo.getSystemState();
    if (state === undefined) return;
    const pushed = (await deps.repo.listJobs()).flatMap((job) =>
      job.status === "open" && job.newJobPushedAt !== undefined
        ? [{ job, pushedAt: job.newJobPushedAt }]
        : [],
    );
    // 一次批量读出本批 Job 的阶段（#2077）：查库次数是常数，不随 open
    // Job 数增长。
    const phases = await deps.repo.listJobOpenPhases(
      pushed.map(({ job }) => job.id),
    );
    for (const { job, pushedAt } of pushed) {
      try {
        const from = laterOf(state.lastAdvancedAt, pushedAt);
        const boundary = crossedOpenPhaseBoundary({
          phase: phases.get(job.id),
          from,
          now,
        });
        if (boundary === undefined) continue;
        await pushNewJob(deps, job, { newlyOpenSince: boundary });
        if (deps.onPhaseAdvanced) await deps.onPhaseAdvanced(job.id);
      } catch (error) {
        // 只写 job id 与错误类型：message 可能含手机号、推送正文等隐私
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(
          `open phase push failed for job ${job.id}: ${errorName}`,
        );
      }
    }
  };
}

function laterOf(a: Date, b: Date): Date {
  return b.getTime() > a.getTime() ? b : a;
}
