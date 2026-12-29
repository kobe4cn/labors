// 新 Job 短信推送的到期规则（#825，#649 拆 3a/5）：advanceToNow 每一轮
// 找出「status 为 open、还没推送过（newJobPushedAt 缺键）」的 Job，逐个
// 调 pushNewJob（Category / Equipment / Service Area 的可见性判定、免
// 打扰时段、每日上限、按 Worker 去重都在那），推完经
// transitionOpenJobWithEntries 条件写入 newJobPushedAt——entries 为空、
// 不动账本；条件写带上 { status, price }，被并发 Grab / 取消 / 改价抢先
// 时返回 undefined、静默跳过（改价的 Job 下一轮会重推，claimJobPush 按
// (Worker, Job) 去重，不会重复发）。没有匹配 Worker 的 Job 也标记：一
// 个 Job 只推一轮，不为「换个 Worker 注册」反复重试。推送不在发布请求
// 里执行（#649 的决定）：单个 Job 推送抛错只记日志，不标记、下一轮
// 重试，不拖垮同一轮的其他 Job（安全与部署约定）。
//
// #3090（SYS-016）起每轮设发送上限（NEW_JOB_PUSH_MAX_PUBLISHES_PER_ROUND，
// deps.maxPublishesPerRound 可覆盖）：额度用完的本轮不写 newJobPushedAt
// 就结束，剩下的 Job 与 Worker 留给下一轮续推（claimJobPush 按 (Job,
// Worker) 去重，不重复也不漏）。#3150 起每轮额度在待推 Job 之间均分
//（按发布时间从早到晚轮转，每张单份额 = 剩余额度 ÷ 剩余待推单数向上
// 取整）：后发的单不再排在整轮额度之后、等前面的单推完才开始。单轮
// 占 exclusive("advance") 锁的时间上限约为「限额 × 短信延迟」，不再
// 长时间卡住排在推送之后的规则、整个下一轮和拿同一把锁的手工退款
// 登记与作废。
//
// 规则只挑「open 且未推过」的 Job。推送对象的开放阶段筛选（Favorite
// 专属期、Priority Window，#741）在 pushNewJob 里做（#652 拆 1/3，
// #1229）：首轮只推推送时刻所处阶段里有资格 Grab 的 Worker，公开阶段
// 或没有阶段记录的照旧推所有匹配 Worker；进入下一阶段后给新获得资格
// 的人补推在 #1230。
//
// #3322：待推单数超过额度时（额度不够分到每张单），每轮都从最早发布
// 的单起分会让排在后面的单一直分不到。游标记上一轮最后一张实际分到
// 额度的单，下一轮从它之后开始轮换——后发的单也能进入本轮。
//
// 本文件静态引入 new-job-push（连带 worker-visibility 的 nz-suburbs 约
// 234KB 数据表）：只能被测试与调度接线（#826 的 marketplace.server.ts）
// 引用，不能从 app/core/marketplace/*、app/core/marketplace.ts 或路由
// 引用（那些会打进前端包）。规则跑在 exclusive("advance") 锁里，内部
// 不能再调 repo.exclusive，否则死锁；pushNewJob 里的 claimJobPush 用
// 另一个 advisory 命名空间，没有问题。
import type { Clock, Notifier, Repository } from "./ports";
import { pushNewJob, type VerifiedWorkers } from "./new-job-push";

/**
 * 每轮发送上限（SYS-016）：单轮占 advance 锁的时间约为「限额 × 短信
 * 延迟」，G6 压测的 100ms 延迟下默认 100 约 10s。没推完的 Job 不写
 * newJobPushedAt，下一轮续推。
 */
export const NEW_JOB_PUSH_MAX_PUBLISHES_PER_ROUND = 100;

export function newJobPushRule(deps: {
  repo: Repository;
  notifier: Notifier;
  clock: Clock;
  /** 短信白名单的谓词（#2471），可省；原样透传 pushNewJob。 */
  smsAllows?: (phone: string) => boolean;
  /** 身份核验门禁的谓词（#2567），可省；原样透传 pushNewJob。 */
  verifiedWorkers?: VerifiedWorkers;
  /** 单轮发送上限（SYS-016），省略时用 NEW_JOB_PUSH_MAX_PUBLISHES_PER_ROUND。 */
  maxPublishesPerRound?: number;
}): (now: Date) => Promise<void> {
  // 轮换游标（#3322）：只存在规则闭包里（进程内存），不落库——调度
  // 进程重启后从最早发布的单重新开始，最坏多等一轮，可接受。
  // lastServedPublishedAt 用于游标单已不在 due（推完 / 被 Grab）时，
  // 按发布时间定位下一轮的起点。
  let lastServedJobId: string | undefined;
  let lastServedPublishedAt = 0;
  return async (now: Date) => {
    // 额度对象每轮新建：跨轮共享会把上一轮的用量带到下一轮。
    const budget = {
      remaining:
        deps.maxPublishesPerRound ?? NEW_JOB_PUSH_MAX_PUBLISHES_PER_ROUND,
    };
    let due = (await deps.repo.listJobs())
      .filter((job) => job.status === "open" && job.newJobPushedAt === undefined)
      // 按发布时间从早到晚轮转（#3150）；同刻发布的保持 listJobs 的
      // 插入顺序（两个仓库实现都按插入序返回，sort 稳定）。
      .sort((a, b) => a.publishedAt.getTime() - b.publishedAt.getTime());
    // 轮换起点（#3322）：游标单还在 due 时，把它之后的单转到队首（游
    // 标及之前的单垫后）；游标单已不在（推完 / 被 Grab）时，从发布时
    // 间晚于它的第一张开始；没有游标（首轮）或游标之后没有更晚的单
    // 时保持原顺序（从最早发布的开始）。轮换只改顺序：份额均分公式
    // 与「份额恰好用完不写 newJobPushedAt」的判定都不受影响。
    if (lastServedJobId !== undefined) {
      const served = due.findIndex((job) => job.id === lastServedJobId);
      if (served >= 0) {
        due = [...due.slice(served + 1), ...due.slice(0, served + 1)];
      } else {
        const next = due.findIndex(
          (job) => job.publishedAt.getTime() > lastServedPublishedAt,
        );
        if (next > 0) due = [...due.slice(next), ...due.slice(0, next)];
      }
    }
    for (const [index, job] of due.entries()) {
      // 总额度用完（SYS-016）：本轮到此为止，剩下的 Job 与 Worker
      // 留给下一轮续推。
      if (budget.remaining <= 0) break;
      // 这张单分到了份额、即将进入推送：更新游标，下一轮从它之后
      // 开始（#3322）。进推送就更新、不等推送结果——推送抛错的单
      // 每轮仍会随轮换被重试，且不会因它卡住后面单的起点。
      lastServedJobId = job.id;
      lastServedPublishedAt = job.publishedAt.getTime();
      // 每轮额度在待推 Job 之间均分（#3150）：本轮份额 = 剩余额度 ÷
      // 剩余待推单数（向上取整，至少 1），某张单没用完的份额留给后面
      // 的单——后发的单不再排在整轮额度之后长时间等前一张推完。额度
      // 不限（Infinity，旧行为）时不均分：每张单份额都是 Infinity、事后
      // 不扣总额度（Infinity - Infinity 是 NaN，会让后面的单照发却不写
      // 标记）。
      const unlimited = !Number.isFinite(budget.remaining);
      const share = unlimited
        ? Infinity
        : Math.max(1, Math.ceil(budget.remaining / (due.length - index)));
      const perJob = { remaining: share };
      try {
        // 先推再标记：推送抛错（如 listWorkerProfiles 失败）时不标记，
        // 下一轮重试；pushNewJob 内部已按 Worker 去重，重试不会重复发。
        await pushNewJob(deps, job, { budget: perJob });
        // 本单份额没用完说明合格 Worker 已全部 claim 过（推完）：写
        // newJobPushedAt。份额恰好用完时不能确定是否还有剩余 Worker，
        // 不写标记、留到下一轮（下一轮 claim 全部落空、发 0 条后再补
        // 标记）。条件更新而不是 updateJob：后者整行无条件覆盖，会冲掉
        // 并发的 Grab 或取消。返回 undefined 说明被抢先，不处理。
        if (perJob.remaining > 0) {
          await deps.repo.transitionOpenJobWithEntries(
            { ...job, newJobPushedAt: now },
            { status: "open", price: job.price },
            [],
          );
        }
      } catch (error) {
        // 只写 job id 与错误类型：message 可能含手机号、推送正文等隐私
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(`new job push failed for job ${job.id}: ${errorName}`);
      }
      // 实际用掉的份额从总额度扣（出错提前停、推完有余，都留给后面
      // 的单）；扣到 0 后下一轮循环开头 break。不限额时不扣。
      if (!unlimited) budget.remaining -= share - perJob.remaining;
    }
  };
}
