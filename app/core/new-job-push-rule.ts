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
// Worker) 去重，不重复也不漏）。单轮占 exclusive("advance") 锁的时间
// 上限约为「限额 × 短信延迟」，不再长时间卡住排在推送之后的规则、整个
// 下一轮和拿同一把锁的手工退款登记与作废。
//
// 规则只挑「open 且未推过」的 Job。推送对象的开放阶段筛选（Favorite
// 专属期、Priority Window，#741）在 pushNewJob 里做（#652 拆 1/3，
// #1229）：首轮只推推送时刻所处阶段里有资格 Grab 的 Worker，公开阶段
// 或没有阶段记录的照旧推所有匹配 Worker；进入下一阶段后给新获得资格
// 的人补推在 #1230。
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
  return async (now: Date) => {
    // 额度对象每轮新建：跨轮共享会把上一轮的用量带到下一轮。
    const budget = {
      remaining:
        deps.maxPublishesPerRound ?? NEW_JOB_PUSH_MAX_PUBLISHES_PER_ROUND,
    };
    const due = (await deps.repo.listJobs()).filter(
      (job) => job.status === "open" && job.newJobPushedAt === undefined,
    );
    for (const job of due) {
      try {
        // 先推再标记：推送抛错（如 listWorkerProfiles 失败）时不标记，
        // 下一轮重试；pushNewJob 内部已按 Worker 去重，重试不会重复发。
        await pushNewJob(deps, job, { budget });
        // 额度用完（SYS-016）：本轮到此为止，这张 Job 不写
        // newJobPushedAt（哪怕额度恰好用在它的最后一个 Worker 上——
        // 下一轮 claim 全部落空、发 0 条后再补标记），剩下的 Job 与
        // Worker 留给下一轮续推。
        if (budget.remaining <= 0) break;
        // 条件更新而不是 updateJob：后者整行无条件覆盖，会冲掉并发的
        // Grab 或取消。返回 undefined 说明被抢先，不处理。
        await deps.repo.transitionOpenJobWithEntries(
          { ...job, newJobPushedAt: now },
          { status: "open", price: job.price },
          [],
        );
      } catch (error) {
        // 只写 job id 与错误类型：message 可能含手机号、推送正文等隐私
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(`new job push failed for job ${job.id}: ${errorName}`);
      }
    }
  };
}
