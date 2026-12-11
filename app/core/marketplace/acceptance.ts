// 验收（手动 Acceptance、打回）命令，以及 72 小时自动验收、剩 12 小时验收提醒两条到期规则（#466 从 marketplace.ts 拆出）。

import {
  ACCEPTANCE_WINDOW_MS,
  isAcceptanceDue,
  isReminderDue,
  nextAfterRejection,
  validateRejection,
} from "../acceptance";
import type { Assignment, LocalizedText } from "../ports";
import type { MarketplaceContext } from "./context";
import { completeAcceptance, preconditionOf, recipientsFor } from "./shared";

/** 验收相关命令（#466）。 */
export interface AcceptanceCommands {
  /** 该 Job 的 Requester 验收：evidenceSubmitted → accepted。 */
  accept(requesterId: string, assignmentId: string): Promise<Assignment>;
  /**
   * 该 Job 的 Requester 打回完工（#102）：evidenceSubmitted → rejected，
   * 第二次打回 → disputed。理由必填、照片至少一张；不碰账本。
   */
  reject(
    requesterId: string,
    assignmentId: string,
    input: { reason: LocalizedText; photos: (Uint8Array | string)[] },
  ): Promise<Assignment>;
}

/**
 * reject 的前置检查：Assignment 必须存在、仍为 evidenceSubmitted、
 * 且属于该 Requester。reject 读到快照后要上传照片，落地前会再读一次
 * 并重查，所以抽成一个函数供两处共用。
 */
function ensureRejectable(
  assignment: Assignment | undefined,
  assignmentId: string,
  requesterId: string,
): asserts assignment is Assignment {
  if (assignment === undefined) {
    throw new Error(`assignment ${assignmentId} not found`);
  }
  if (
    assignment.status !== "evidenceSubmitted" ||
    assignment.requesterId !== requesterId
  ) {
    throw new Error(
      `assignment ${assignmentId} in status ${assignment.status} cannot be rejected by requester ${requesterId}`,
    );
  }
}

/**
 * 72 小时自动 Acceptance（#99）：advanceToNow 内置规则，在注入的
 * dueRules 之前执行。completeAcceptance 返回 undefined 说明并发下
 * 已被别人验收（手动或另一次推进），跳过而不是抛错中断整个推进。
 */
export async function autoAcceptDue(
  ctx: MarketplaceContext,
  now: Date,
): Promise<void> {
  const { repo } = ctx;
  for (const current of await repo.listAssignments()) {
    if (!isAcceptanceDue(current, now)) {
      continue;
    }
    await completeAcceptance(
      ctx,
      current,
      now,
      `job ${current.jobId} automatically accepted ${ACCEPTANCE_WINDOW_MS / 3600_000}h after completion evidence was submitted`,
    );
  }
}

/**
 * 剩 12 小时验收提醒（#104）：advanceToNow 内置规则，在 autoDisputeDue
 * 之后、注入的 dueRules 之前执行。给 72 小时窗口只剩 12 小时仍未处理
 * 的 Assignment 的 Requester 发一条短信，每次提交各发一次；收件人按
 * recipientsFor 解析（Organization 名下 Job 发 Member，#187）。
 * 先发短信后记 reminderSentAt：transitionAssignment 返回 undefined
 * 说明并发下已被别人推进（打回、重交等），跳过不抛错。先发后记意味
 * 着短信已发出而条件更新失败（存储故障）时，下次推进会重发——提醒
 * 按「至少一次」送达，可接受。
 * 提醒是尽力送达：某一条 sendSms 抛错（渠道故障、拒收、限流）只跳过
 * 这一条——不记 reminderSentAt，下次推进仍在窗口内就重试；绝不能让
 * 整次 advanceToNow 抛错，否则会卡住其他提醒、注入的 dueRules
 * （Time Window 过期退款等动钱的规则）和推进时间的保存。
 */
export async function remindDue(
  ctx: MarketplaceContext,
  now: Date,
): Promise<void> {
  const { repo, sms } = ctx;
  for (const current of await repo.listAssignments()) {
    const submittedAt = current.evidence?.submittedAt;
    if (submittedAt === undefined || !isReminderDue(current, now)) {
      continue;
    }
    // 隐私红线：正文只写 job id 与截止时间，不带手机号等个人数据
    const dueAt = new Date(submittedAt.getTime() + ACCEPTANCE_WINDOW_MS);
    const recipients = await recipientsFor(
      ctx,
      current.requesterId,
      current.jobId,
    );
    let sentAny = false;
    for (const userId of recipients) {
      const requester = await repo.getUser(userId);
      // 收件人用户或手机号不存在：跳过这个收件人，不改发（#187 决定：
      // 与个人 Requester 行为一致）、不抛错（不中断其他规则）
      if (requester === undefined || requester.phone === "") {
        continue;
      }
      try {
        await sms.sendSms(
          requester.phone,
          `job ${current.jobId}: accept or reject the completion evidence by ${dueAt.toISOString()}, or it will be accepted automatically`,
        );
      } catch (error) {
        // 日志只写 job / assignment id 与错误类型，不写手机号（隐私红线）。
        // 不打印 error.message：短信服务商的错误文本常带收件号码。
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(
          `acceptance reminder send failed for job ${current.jobId} (assignment ${current.id}): ${errorName}`,
        );
        continue;
      }
      sentAny = true;
    }
    // 至少一条送达才记 reminderSentAt（#187 决定）：一条都没发出去
    // （收件人都查不到手机号或全部失败）时不记，下次推进仍在窗口内
    // 就重试。
    if (!sentAny) {
      continue;
    }
    await repo.transitionAssignment(
      { ...current, reminderSentAt: now },
      preconditionOf("evidenceSubmitted", current),
    );
  }
}

export function createAcceptanceCommands(ctx: MarketplaceContext): AcceptanceCommands {
  const { clock, repo, photos } = ctx;

  return {
    async accept(requesterId, assignmentId) {
      const current = await repo.getAssignment(assignmentId);
      if (current === undefined) {
        throw new Error(`assignment ${assignmentId} not found`);
      }
      if (
        current.status !== "evidenceSubmitted" ||
        current.requesterId !== requesterId
      ) {
        throw new Error(
          `assignment ${assignmentId} in status ${current.status} cannot be accepted by requester ${requesterId}`,
        );
      }
      const next = await completeAcceptance(
        ctx,
        current,
        clock.now(),
        `requester ${requesterId} accepted job ${current.jobId}`,
      );
      if (next === undefined) {
        throw new Error(
          `assignment ${assignmentId} is no longer evidenceSubmitted`,
        );
      }
      return next;
    },

    async reject(requesterId, assignmentId, input) {
      const current = await repo.getAssignment(assignmentId);
      ensureRejectable(current, assignmentId, requesterId);
      // 先校验完输入（纯函数）再上传照片：被挡下时不留任何写入
      validateRejection(input);
      const photoRefs: string[] = [];
      for (const photo of input.photos) {
        photoRefs.push(await photos.put(photo));
      }
      // 上传可能耗时：期间 Assignment 可能被打回又重交（Rework 让状态能
      // 转一圈回到 evidenceSubmitted），重读最新数据计算下一状态；
      // 条件更新还比 rejections 条数，兜住重读到落库之间的剩余窗口，
      // 旧快照推不动（#102 review：ABA）。
      const latest = await repo.getAssignment(assignmentId);
      ensureRejectable(latest, assignmentId, requesterId);
      const now = clock.now();
      const next = await repo.transitionAssignment(
        nextAfterRejection(
          latest,
          {
            reason: input.reason,
            photoRefs,
            rejectedAt: now,
            // 打回时快照当时的完工照片（#321）：重交会整个覆盖 evidence，
            // 拷贝一份 ref，不和 evidence 共用数组
            evidencePhotoRefs: [...(latest.evidence?.photoRefs ?? [])],
          },
          now,
        ),
        preconditionOf("evidenceSubmitted", latest),
      );
      if (next === undefined) {
        throw new Error(
          `assignment ${assignmentId} is no longer evidenceSubmitted`,
        );
      }
      // 打回不碰账本：钱只在 Acceptance 时从 SECURED 转 PAYABLE（ADR 0004）
      return next;
    },
  };
}
