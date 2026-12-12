// 新 Job 短信推送（#648 拆 2/5，GLOSSARY「Service Area」「Grab 门禁」）：
// 一个已发布的 Job，按 #387 的可见性判定（Category、Equipment、
// Service Area 三项都满足）挑出匹配的 Worker，每人发一条 newJobAvailable。
// 去重靠 claimJobPush 落库（同一 Worker 对同一 Job 至多一条），生产
// Notifier 是短信渠道（#647），重复推送直接花短信钱，所以先抢到
// 推送名额再 publish。接线到发布流程在 3/5；本模块不判断 job.status，
// 调用方保证 Job 已发布。
//
// 本模块静态 import worker-visibility（连带 nz-suburbs 约 234KB 数据表）：
// 会打进前端包的模块（app/core/marketplace/jobs.ts 等）不要静态 import
// 本模块——3/5 接线用动态 import 或注入钩子（先例：app/auth/commands.ts）。
import { localDayKey } from "../i18n/datetime";
import type { Clock, Job, Notifier, Repository } from "./ports";
import { isJobVisibleToWorker } from "./worker-visibility";

/**
 * 给一个已发布的 Job 推送新 Job 通知：可见性判定通过的 Worker 每人
 * 一条 newJobAvailable。返回实际发出的条数（去重、失败跳过的不计）。
 */
export async function pushNewJob(
  deps: { repo: Repository; notifier: Notifier; clock: Clock },
  job: Job,
): Promise<number> {
  const profiles = await deps.repo.listWorkerProfiles();
  let sent = 0;
  for (const profile of profiles) {
    // Job 的 Requester 自己不推（哪怕资料匹配）。
    if (profile.userId === job.requesterId) continue;
    if (!isJobVisibleToWorker(profile, job)) continue;
    try {
      const now = deps.clock.now();
      const claimed = await deps.repo.claimJobPush({
        jobId: job.id,
        workerId: profile.userId,
        dayKey: localDayKey(now),
        sentAt: now,
      });
      if (!claimed) continue;
      await deps.notifier.publish(profile.userId, {
        kind: "newJobAvailable",
        jobId: job.id,
      });
      sent += 1;
    } catch (error) {
      // 单个 Worker 失败（写库、短信渠道）不拖垮整轮推送：到期推进
      // 同一约定（一条失败不拖垮其他规则，记日志）。下次不会重复推：抢到
      // 名额即已落库，publish 失败的这 Worker 对本 Job 不再重试。
      // 日志只写 id 与错误类型：message 可能带手机号等隐私。
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(
        `newJobAvailable push failed for job ${job.id} worker ${profile.userId}: ${errorName}`,
      );
    }
  }
  return sent;
}
