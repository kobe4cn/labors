import { netForJob, refundEntriesForJob } from "./job-refund";
import type { Job, Repository } from "./ports";

function expiresAt(job: Job): Date {
  return job.reopenedAt === undefined ? job.timeWindow.start : job.timeWindow.end;
}

/**
 * Time Window 开始仍无人 Grab 的 Job 自动过期（#391）；重新放出的 Job
 * （reopenedAt 有值，#2556）开始早已过去，改为到（可能延长后的）Time
 * Window 结束仍无人 Grab 才过期，退款同样整单含 Service Fee。status 变
 * expired，Job 价格连同 Service Fee 按账本净额整单退还（网关接入 #24
 * 前只记账；#11 人的决定 A：过期整单退含 Service Fee）。注入
 * createMarketplace 的 dueRules，在 advanceToNow 的
 * exclusive("advance") 锁里执行——规则内部不能再调 repo.exclusive，
 * 否则死锁。
 *
 * 并发：cancelJob / changeJobPrice 不拿 advance 锁，与过期规则并发时
 * 只靠条件写裁决——transitionOpenJobWithEntries 带 { status, price }
 * 条件，被 Grab / 取消 / 改价抢先时返回 undefined，静默跳过（下一次
 * 推进时 Job 已不是 open，不会再退）。条件写只比 {status, price}，
 * 价格能改回原值（A→B→A），所以写之前先内联 ABA 检查：读到的托管
 * 净额不等于读到的 job.price 就按并发修改跳过本轮（与 marketplace
 * 私有的 assertSecuredMatchesPrice 同义；不导出它以控制本票的改动
 * 面，见 #391 的 sandcastle:decided）。账本为空（发布时记账失败）
 * 的 Job 同样不满足、跳过，不在不一致的账上退款。
 */
export function jobExpiryRule(deps: {
  repo: Repository;
}): (now: Date) => Promise<void> {
  return async (now: Date) => {
    const due = (await deps.repo.listJobs()).filter(
      (job) =>
        job.status === "open" &&
        now.getTime() >= expiresAt(job).getTime(),
    );
    if (due.length === 0) {
      return;
    }
    // 账本在锁内读一次，这一轮所有到期的 Job 共用同一份快照
    const ledger = await deps.repo.listLedgerEntries();
    for (const job of due) {
      // 每个 Job 单独兜住：一个失败（仓库抛错、ABA 检查不过）不拖垮
      // 同一轮其他 Job（安全与部署约定）。失败的 Job 留在 open，下一
      // 次推进重试；ABA 不过的会被并发方推进，不会卡住。
      try {
        const net = netForJob(job.id, ledger);
        if (net.securedNet !== job.price) {
          throw new Error(
            `job ${job.id} was modified concurrently (secured amount does not match price)`,
          );
        }
        const refund = refundEntriesForJob(job, job.requesterId, ledger, now);
        // 返回 undefined 说明被 Grab / 取消 / 改价抢先，静默跳过
        await deps.repo.transitionOpenJobWithEntries(
          { ...job, status: "expired" },
          { status: "open", price: job.price },
          refund,
        );
      } catch (error) {
        // 只写 job id 与错误类型：message、价格、地址可能含隐私
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(`job expiry failed for job ${job.id}: ${errorName}`);
      }
    }
  };
}
