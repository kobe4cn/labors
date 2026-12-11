// 验收（手动 Acceptance、打回）命令，以及 72 小时自动验收、剩 12 小时验收提醒两条到期规则（#466 从 marketplace.ts 拆出）。

import {
  ACCEPTANCE_WINDOW_MS,
  isAcceptanceDue,
  isReminderDue,
  nextAfterRejection,
  validateRejection,
} from "../acceptance";
import type { NewLedgerEntry } from "../ledger";
import { assertCents } from "../money";
import type { Assignment, LocalizedText } from "../ports";
import {
  hasPendingVariation,
  isVariationExpired,
  respondToLatestVariation,
  variationServiceFee,
} from "../variation";
import type { MarketplaceContext } from "./context";
import {
  completeAcceptance,
  preconditionOf,
  sendSmsToRequesterSide,
} from "./shared";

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
  /**
   * 该 Job 的 Requester 批准待批准的 Variation（#400 拆 1/2）：补付
   * （追加金额记入 SECURED:<jobId>）与追加的 Service Fee 两笔账本
   * 一次原子写入，扣款一笔收「追加金额 + 追加的 Service Fee」。
   * 追加的 Service Fee 按发布时快照的同一费率只收比例部分、不收
   * 固定部分（#18 的决定），零费率也照写一笔 0 元的 FEE。追加金额
   * 的累计上不设上限（上限规则另开票）。越权、状态不对、没有
   * Category 快照的旧 Job（费率无从取）都在扣款之前抛错：不扣款、
   * 不记账。2 小时未回应由 advanceToNow 的 autoRejectVariationDue
   * 视为拒绝（#400 拆 2/2）。
   */
  approveVariation(
    requesterId: string,
    assignmentId: string,
  ): Promise<Assignment>;
  /**
   * 该 Job 的 Requester 拒绝待批准的 Variation（#400 拆 1/2）：不扣款、
   * 不记账、不退 Service Fee（Grab 之后一律不退，ADR 0004），没有
   * Category 快照的旧 Job 也可以拒绝。
   */
  rejectVariation(
    requesterId: string,
    assignmentId: string,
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
 * 批准 / 拒绝 Variation 的前置检查（#400 拆 1/2）：Assignment 必须存在、
 * 属于该 Requester、仍是 checkedIn（审批只在 Check-in 之后、提交完工
 * 之前进行），且最后一条 Variation 是 pending。越权 / 状态不对都在
 * 扣款之前抛错，不会扣款或记账。
 */
function ensureVariationRespondable(
  assignment: Assignment | undefined,
  assignmentId: string,
  requesterId: string,
): asserts assignment is Assignment {
  if (assignment === undefined) {
    throw new Error(`assignment ${assignmentId} not found`);
  }
  if (
    assignment.requesterId !== requesterId ||
    assignment.status !== "checkedIn" ||
    !hasPendingVariation(assignment)
  ) {
    throw new Error(
      `assignment ${assignmentId} in status ${assignment.status} cannot have its variation responded to by requester ${requesterId}`,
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
  const { repo } = ctx;
  for (const current of await repo.listAssignments()) {
    const submittedAt = current.evidence?.submittedAt;
    if (submittedAt === undefined || !isReminderDue(current, now)) {
      continue;
    }
    // 隐私红线：正文只写 job id 与截止时间，不带手机号等个人数据
    const dueAt = new Date(submittedAt.getTime() + ACCEPTANCE_WINDOW_MS);
    const sentAny = await sendSmsToRequesterSide(
      ctx,
      current.requesterId,
      current.jobId,
      `job ${current.jobId}: accept or reject the completion evidence by ${dueAt.toISOString()}, or it will be accepted automatically`,
      `acceptance reminder send failed for job ${current.jobId} (assignment ${current.id})`,
    );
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

/**
 * 2 小时未回应视为拒绝（#400 拆 2/2）：advanceToNow 内置规则，在
 * 剩 12 小时验收提醒（remindDue）之后、过期前 24 小时加价提醒
 * （remindExpiryDue）之前执行。超时拒绝与手动拒绝同一口径：不调
 * payments、不写账本、不发通知——拒绝（含超时拒绝）不退 Service
 * Fee（ADR 0004），0 元的「拒绝」账目也不写（#18 的决定），
 * respondedAt 记推进时刻。transitionAssignment 返回 undefined 说明
 * 并发下已被 Requester 先回应（批准 / 拒绝）或提交完工抢先落库，
 * 跳过而不是抛错中断整个推进。
 */
export async function autoRejectVariationDue(
  ctx: MarketplaceContext,
  now: Date,
): Promise<void> {
  const { repo } = ctx;
  for (const current of await repo.listAssignments()) {
    if (!isVariationExpired(current, now)) {
      continue;
    }
    // 单条失败不拖垮其他规则：吞掉异常、继续下一条。到期判定只看时间，
    // 下次推进自然重试。
    try {
      await repo.transitionAssignment(
        respondToLatestVariation(current, "rejected", now),
        preconditionOf("checkedIn", current),
      );
    } catch (error) {
      // 只写 assignment id 与错误类型：message 可能含隐私
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(
        `variation auto-reject failed for assignment ${current.id}: ${errorName}`,
      );
    }
  }
}

export function createAcceptanceCommands(ctx: MarketplaceContext): AcceptanceCommands {
  const { clock, repo, photos, payments } = ctx;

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

    async approveVariation(requesterId, assignmentId) {
      const current = await repo.getAssignment(assignmentId);
      ensureVariationRespondable(current, assignmentId, requesterId);
      // 满 2 小时未回应已视为拒绝（#529），即使推进还没跑到也不能再批准：
      // 在扣款之前拒掉，把「批准扣款中被超时拒绝抢先落库」的窗口收窄到
      // 「截止前发起、扣款途中跨过截止点且推进恰好落在这几秒」。
      if (isVariationExpired(current, clock.now())) {
        throw new Error(
          `variation on assignment ${assignmentId} has expired and counts as rejected`,
        );
      }
      // 追加的 Service Fee 按发布时快照的同一费率，所以没有快照的旧 Job
      // （#265 之前发布）不能批准：费率无从取，按默认费率重算可能和发布
      // 时不一致、多收或少退（人的决定，同 changeJobPrice）。这类 Job
      // 仍可以拒绝（rejectVariation 不读 Job）或等超时。
      const job = await repo.getJob(current.jobId);
      if (job === undefined) {
        throw new Error(`job ${current.jobId} not found`);
      }
      if (job.category === undefined) {
        throw new Error(
          `job ${current.jobId} has no category snapshot to approve a variation`,
        );
      }
      // 追加金额是提出时校验过的正整数分；追加的 Service Fee 只收
      // 比例部分、不收固定部分（#18 的决定），零费率 Category 为 0
      //（也照写一笔 0 元的 FEE，与 changeJobPrice「差额为 0 不写」不同）。
      const amount = current.variations[current.variations.length - 1].amount;
      const fee = variationServiceFee(amount, job.category.serviceFeeRate);
      const at = clock.now();
      // 两笔一次原子写入（transitionAssignmentWithEntries 的同一事务）：
      // 补付进 SECURED:<jobId>，追加的 Service Fee 进 FEE
      const entries: NewLedgerEntry[] = [
        {
          at,
          from: `REQUESTER:${requesterId}`,
          to: `SECURED:${current.jobId}`,
          amount: assertCents(amount),
          jobId: job.id,
          memo: "Variation",
        },
        {
          at,
          from: `REQUESTER:${requesterId}`,
          to: "FEE",
          amount: fee,
          jobId: job.id,
          memo: "Variation Service Fee",
        },
      ];
      // 先扣款后转移，顺序照 changeJobPrice（jobs.ts）。已知缺口：
      // charge 成功但下面的条件更新返回 undefined（并发被拒绝抢先
      // 落库）时钱已扣、未记账、不退款——charge 只返回 reference，网关的
      // refund 需要 PaymentIntent、退不了这笔，接入后由
      // #24 处理，本票与 changeJobPrice 同一口径。金额与费率都在安全
      // 整数内，过 assertCents 只是兜底（不把非整数交给网关）。
      const chargeAmount = assertCents(amount + fee);
      await payments.charge(requesterId, chargeAmount);
      // 条件更新带 variations 条数与 pending 标志（preconditionOf）：
      // 与并发的拒绝 / 提交完工互斥，恰好一方成功。
      const next = await repo.transitionAssignmentWithEntries(
        respondToLatestVariation(current, "approved", at),
        preconditionOf("checkedIn", current),
        entries,
      );
      if (next === undefined) {
        throw new Error(
          `assignment ${assignmentId} is no longer checkedIn with a pending variation`,
        );
      }
      return next;
    },

    async rejectVariation(requesterId, assignmentId) {
      const current = await repo.getAssignment(assignmentId);
      ensureVariationRespondable(current, assignmentId, requesterId);
      // 拒绝不读 Job（没有 Category 快照的旧 Job 也能拒绝）、不碰
      // payments、不写账本：Grab 之后 Service Fee 一律不退（ADR 0004），
      // 0 元的「拒绝」账目也不写（#18 的决定）。
      const now = clock.now();
      const next = await repo.transitionAssignment(
        respondToLatestVariation(current, "rejected", now),
        preconditionOf("checkedIn", current),
      );
      if (next === undefined) {
        throw new Error(
          `assignment ${assignmentId} is no longer checkedIn with a pending variation`,
        );
      }
      return next;
    },
  };
}
