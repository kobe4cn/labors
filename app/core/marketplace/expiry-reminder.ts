// 过期前 24 小时的加价提醒（#392）：Time Window 开始前仍无人 Grab 的
// open Job 给 Requester 发一条短信，提醒快过期、可以加价。内置规则，
// advanceToNow 在剩 12 小时验收提醒之后、注入的 dueRules 之前执行——
// 同一轮里即使注册了 #391 的 jobExpiryRule（Time Window 开始的自动
// 过期），也是先提醒再过期。规则在 exclusive("advance") 锁里跑，
// 内部不能再调 repo.exclusive。

import type { Lang } from "../../i18n";
import { formatDateTime } from "../../i18n/datetime";
import type { MarketplaceContext } from "./context";
import {
  EXPIRY_REMINDER_MAX_ATTEMPTS,
  expiryReminderRetryDue,
} from "./expiry-reminder-backoff";
import { sendSmsToRequesterSide } from "./shared";

// 上限常量挪进了 expiry-reminder-backoff.ts（退避判定要用，放那边避免
// 循环引用）；这里重新导出保持既有 import 路径不变。
export { EXPIRY_REMINDER_MAX_ATTEMPTS } from "./expiry-reminder-backoff";

/**
 * 各语言的固定文案（#16 人的决定，G3 JOB-050）：不带链接、Job 标题、
 * 地址、电话（隐私红线：短信文本会离开平台，泄露面最小），也不带
 * Job id——id 只在站内有意义，收件人按「打开 Worko」从自己的列表找
 * 这一单。时间由调用方用 formatDateTime 换算成收件人语言的奥克兰
 * 本地时间（与页面同一格式函数）。
 */
const EXPIRY_REMINDER_SMS: Record<Lang, (at: string) => string> = {
  en: (at) =>
    `No worker has grabbed your job yet. It expires at ${at}; you can raise the price to attract workers. Open Worko to check details.`,
  "zh-CN": (at) =>
    `你的工单还没有人抢，将于 ${at} 过期，可以加价吸引工人。打开 Worko 查看详情。`,
};

/** 提前量：距 Time Window 开始不足这个毫秒数时提醒（#11 agent 代拍板）。 */
export const EXPIRY_REMINDER_LEAD_MS = 24 * 3600_000;

/**
 * 与 remindDue（acceptance.ts）同一套骨架：先发短信，至少一条送达才记
 * expiryReminderSentAt——一条都没送达（收件人查不到手机号或全部失败）
 * 时不记，下次推进仍在窗口内、且距上次尝试满退避间隔（#3756，见
 * expiry-reminder-backoff.ts）就重试。记时间用条件更新
 * transitionOpenJobWithEntries：被并发的 Grab / 取消 / 改价抢先时返回
 * undefined，静默跳过；先发后记意味着短信已发出而条件更新失败（存储
 * 故障）时下次推进会重发，提醒按「至少一次」送达，可接受。单个 Job
 * 的任何一步失败只跳过这个 Job，绝不能让整次 advanceToNow 抛错，
 * 否则会卡住其他提醒、注入的 dueRules（过期退款等动钱的规则）和
 * 推进时间的保存（安全与部署约定）。
 *
 * 尝试次数上限与退避（#1775、#3756）：一条都没送达（包括「没有手机号」）
 * 也把 expiryReminderAttempts 加 1 并记 expiryReminderLastAttemptAt，
 * 连续达到上限记为「已放弃」——之后的推进在筛选处直接跳过，所以放弃
 * 日志自然只打一次；未达上限的按上次尝试时间退避，不足间隔的推进轮次
 * 在筛选处跳过，不调 sendSms（QA 把 ADVANCE_INTERVAL_MS 调小后 3 次在
 * 几秒内发完的问题就在这里挡住）。成功时不清零次数。次数与时间戳一样
 * 经 transitionOpenJobWithEntries 整行覆盖写回，条件只比 status 与
 * price：改价、取消、新单推送等路径若在提醒之前读到旧对象，写回时可能
 * 把次数带回旧值，最坏的后果是多发一轮提醒，与 expiryReminderSentAt /
 * newJobPushedAt 是同一个模式，可接受，不在这里修。
 */
export async function remindExpiryDue(
  ctx: MarketplaceContext,
  now: Date,
): Promise<void> {
  const { repo } = ctx;
  // 窄读（#3618）：只取「open 且 start ≤ now + 提前量」的候选，不把全表
  // 读进内存再过滤。窗口的左边界（start − 提前量 ≤ now）与越过 start
  // 的不提醒留在 JS 里判。
  const due = (
    await repo.listOpenJobsStartingBy(
      new Date(now.getTime() + EXPIRY_REMINDER_LEAD_MS),
    )
  ).filter(
    (job) =>
      job.status === "open" &&
      job.expiryReminderSentAt === undefined &&
      // 已达尝试上限的 Job 放弃，不再发送（次数见下方没送达分支）；
      // 未达上限的按上次尝试时间退避，不足间隔的推进轮次跳过（#3756）
      (job.expiryReminderAttempts ?? 0) < EXPIRY_REMINDER_MAX_ATTEMPTS &&
      expiryReminderRetryDue(
        job.expiryReminderAttempts ?? 0,
        job.expiryReminderLastAttemptAt,
        now,
      ) &&
      // 一次推进直接越过 start 的 Job 不提醒（那时已交给过期规则）
      now.getTime() < job.timeWindow.start.getTime() &&
      job.timeWindow.start.getTime() - EXPIRY_REMINDER_LEAD_MS <=
        now.getTime(),
  );
  for (const job of due) {
    try {
      // 隐私红线（#16）：正文是按收件人语言的固定文案，开始时间是
      // 奥克兰本地时间；不带 Job id、标题、地址、手机号等个人数据
      const sentAny = await sendSmsToRequesterSide(
        ctx,
        job.requesterId,
        job.id,
        (lang) =>
          EXPIRY_REMINDER_SMS[lang](
            formatDateTime(job.timeWindow.start, lang),
          ),
        `expiry reminder send failed for job ${job.id}`,
      );
      if (!sentAny) {
        // 一条都没送达也计一次尝试：连续达到上限记为「已放弃」。放弃
        // 日志只在记下上限的这一轮打——之后轮次筛选直接跳过这个 Job，
        // 不会重复打。
        const attempts = (job.expiryReminderAttempts ?? 0) + 1;
        const updated = await repo.transitionOpenJobWithEntries(
          {
            ...job,
            expiryReminderAttempts: attempts,
            expiryReminderLastAttemptAt: now,
          },
          { status: "open", price: job.price },
          [],
        );
        // 被 Grab / 取消 / 改价抢先（返回 undefined）：不给已不 open 的
        // Job 计数，也不打放弃日志
        if (
          updated !== undefined &&
          attempts === EXPIRY_REMINDER_MAX_ATTEMPTS
        ) {
          // 只写 job id 与次数：不带手机号（隐私红线）
          console.error(
            `expiry reminder given up for job ${job.id} after ${EXPIRY_REMINDER_MAX_ATTEMPTS} attempts`,
          );
        }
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
