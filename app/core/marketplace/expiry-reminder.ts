// 过期前 24 小时的加价提醒（#392）：Time Window 开始前仍无人 Grab 的
// open Job 给 Requester 发一条短信，提醒快过期、可以加价。内置规则，
// advanceToNow 在剩 12 小时验收提醒之后、注入的 dueRules 之前执行——
// 同一轮里即使注册了 #391 的 jobExpiryRule（Time Window 开始的自动
// 过期），也是先提醒再过期。规则在 exclusive("advance") 锁里跑，
// 内部不能再调 repo.exclusive。

import type { MarketplaceContext } from "./context";
import { sendSmsToRequesterSide } from "./shared";

/** 提前量：距 Time Window 开始不足这个毫秒数时提醒（#11 agent 代拍板）。 */
export const EXPIRY_REMINDER_LEAD_MS = 24 * 3600_000;

/**
 * 与 remindDue（acceptance.ts）同一套骨架：先发短信，至少一条送达才记
 * expiryReminderSentAt——一条都没送达（收件人查不到手机号或全部失败）
 * 时不记，下次推进仍在窗口内就重试。记时间用条件更新
 * transitionOpenJobWithEntries：被并发的 Grab / 取消 / 改价抢先时返回
 * undefined，静默跳过；先发后记意味着短信已发出而条件更新失败（存储
 * 故障）时下次推进会重发，提醒按「至少一次」送达，可接受。单个 Job
 * 的任何一步失败只跳过这个 Job，绝不能让整次 advanceToNow 抛错，
 * 否则会卡住其他提醒、注入的 dueRules（过期退款等动钱的规则）和
 * 推进时间的保存（安全与部署约定）。
 */
export async function remindExpiryDue(
  ctx: MarketplaceContext,
  now: Date,
): Promise<void> {
  const { repo } = ctx;
  const due = (await repo.listJobs()).filter(
    (job) =>
      job.status === "open" &&
      job.expiryReminderSentAt === undefined &&
      // 一次推进直接越过 start 的 Job 不提醒（那时已交给过期规则）
      now.getTime() < job.timeWindow.start.getTime() &&
      job.timeWindow.start.getTime() - EXPIRY_REMINDER_LEAD_MS <=
        now.getTime(),
  );
  for (const job of due) {
    try {
      // 隐私红线：正文只写 job id 与 Time Window 开始时间，不带
      // 标题、地址、手机号等个人数据
      const sentAny = await sendSmsToRequesterSide(
        ctx,
        job.requesterId,
        job.id,
        `job ${job.id}: no worker has grabbed your job yet, it expires at ${job.timeWindow.start.toISOString()}; you can raise the price to attract workers`,
        `expiry reminder send failed for job ${job.id}`,
      );
      if (!sentAny) {
        continue;
      }
      // 条件更新而不是 updateJob：后者整行无条件覆盖，会冲掉并发的
      // Grab 或取消。entries 为空，不动账本。
      await repo.transitionOpenJobWithEntries(
        { ...job, expiryReminderSentAt: now },
        { status: "open", price: job.price },
        [],
      );
    } catch (error) {
      // 只写 job id 与错误类型：message 可能含隐私
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(`expiry reminder failed for job ${job.id}: ${errorName}`);
    }
  }
}
