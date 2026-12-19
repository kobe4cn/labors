// 单个 open Job 对 Worker 的可见判断（#2267，#1492 拆 4/6）：对一张
// Job 复刻 visibleOpenJobsForWorker（app/auth/commands.ts）的可见性
// 过滤口径——Category / Service Area（isJobVisibleToWorker）、
// Credential（missingCredentials）、Requester 的 Block（#874，ADR
// 0009：被 Block 的 Requester 的 Job 按不存在处理）、开放阶段（#742：
// hidden 即不可见；waiting / open 都可见，Tier 只区分这两者，所以不
// 查 Tier）。列表命令是全表过滤，这里只判一张：查库次数固定（最多
// 4 次：资料、有效 Credential 集合——仅 Job 要求 Credential 时、
// 标记、阶段记录），不调用会列出全部开放 Job 的 visibleOpenJobsForWorker。
// 条件与顺序（先可见性 → Credential → 先 Block 再阶段）跟 commands.ts
// 的过滤保持一致，两边要一起改。
import { validCredentialTypeIdsFor } from "./credential";
import { missingCredentials } from "./credential-requirement";
import { openPhaseAccess } from "./open-phase-access";
import type { Job, Repository } from "./ports";

/**
 * workerId 此刻能否按抢单列表的口径看到这张 open Job（#2267）。
 * 只处理 open：其他状态由调用方先挡（photos 的 canViewJobPhoto 在
 * Worker 分支先看 status）。
 */
export async function workerCanSeeOpenJob(
  repo: Repository,
  job: Job,
  workerId: string,
  now: Date,
): Promise<boolean> {
  if (job.status !== "open") {
    return false;
  }
  // worker-visibility 带 nz-suburbs 中心点大表，照 commands.ts 的写法
  // 动态 import，不拖进每个引到本模块的入口。
  const { isJobVisibleToWorker } = await import("./worker-visibility");
  const profile = await repo.getWorkerProfile(workerId);
  // 没有资料、Job 没有 Category 快照、不在 Service Area 都不可见。
  if (!isJobVisibleToWorker(profile, job)) {
    return false;
  }
  // 不要求 Credential（旧 Job / 快照没写）时不查有效集合，省一次库查。
  if ((job.requiredCredentials?.length ?? 0) > 0) {
    const valid = await validCredentialTypeIdsFor(repo, workerId, now);
    if (missingCredentials(job.requiredCredentials, valid).length > 0) {
      return false;
    }
  }
  // 标记按 job.requesterId 查（Org 单就是 orgId，ADR 0007）：Block 是
  // Requester 拉黑 Worker，先 Block 再阶段（#742），block 不查阶段记录。
  const mark = await repo.getRequesterMark(job.requesterId, workerId);
  if (mark === "block") {
    return false;
  }
  const phase = await repo.getJobOpenPhase(job.id);
  const access = openPhaseAccess(phase, now, {
    isFavorite: mark === "favorite",
    tierAllowsPriority: false,
  });
  return access.kind !== "hidden";
}
