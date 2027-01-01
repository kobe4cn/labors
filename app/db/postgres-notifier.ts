import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import type {
  Notification,
  NotificationEvent,
  NotificationPage,
  Notifier,
} from "../core/ports";
import {
  assertNotificationPageLimit,
  isValidDayKey,
  pickNotificationEvent,
} from "../core/ports";
import { currentAmbientTx, type Db } from "./ambient-transaction";
import * as schema from "./schema";

/**
 * Notifier 的 PostgreSQL 适配器（#538）：站内通知落库，重启后仍在。
 * 事件拆成 kind 和 params 两列存，读回时按 kind 挑回字段拼成事件；
 * 坏行（字段不对或 kind 认不出）不编造半截事件，跳过这一行并记一条
 * 日志，不拖垮整个列表（#653）。行为对齐 FakeNotifier：listFor 按
 * seq 倒序（新的在前），支持 limit 与 before 游标分页（#653）；翻页版
 * listPageFor 的 nextCursor 按原始行窗口算，坏行不吞掉游标（#992）。不在
 * 进程里缓存通知——多实例部署（安全与部署约定），每次读写都走
 * 数据库。
 */

type NotificationRow = typeof schema.notifications.$inferSelect;

/** 坏行的原因类别（#653）：日志只记行 id 和它，不外泄 params 内容。 */
type BadRowReason = "badParams" | "unknownKind";

/** 行解析结果：坏行只给原因类别，不给半截事件。 */
type RowParse =
  | { ok: true; event: NotificationEvent }
  | { ok: false; reason: BadRowReason };

function eventFromRow(row: NotificationRow): RowParse {
  switch (row.kind) {
    case "jobGrabbed": {
      const jobId = row.params.jobId;
      return typeof jobId === "string"
        ? { ok: true, event: { kind: row.kind, jobId } }
        : { ok: false, reason: "badParams" };
    }
    case "newJobAvailable": {
      const jobId = row.params.jobId;
      return typeof jobId === "string"
        ? { ok: true, event: { kind: row.kind, jobId } }
        : { ok: false, reason: "badParams" };
    }
    case "evidenceSubmitted": {
      const { jobId, assignmentId } = row.params;
      const valid =
        typeof jobId === "string" && typeof assignmentId === "string";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, assignmentId } }
        : { ok: false, reason: "badParams" };
    }
    case "jobAccepted": {
      const { jobId, assignmentId, auto } = row.params;
      const valid =
        typeof jobId === "string" &&
        typeof assignmentId === "string" &&
        typeof auto === "boolean";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, assignmentId, auto } }
        : { ok: false, reason: "badParams" };
    }
    case "chatMessage": {
      const assignmentId = row.params.assignmentId;
      if (typeof assignmentId !== "string") {
        return { ok: false, reason: "badParams" };
      }
      // jobId 是 #1785 起的可选字段（存量 kind）：旧行没有它，类型错也
      // 只当没有，不当 badParams 丢掉。
      const { jobId } = row.params;
      return typeof jobId === "string"
        ? { ok: true, event: { kind: row.kind, assignmentId, jobId } }
        : { ok: true, event: { kind: row.kind, assignmentId } };
    }
    case "jobPaymentFailed": {
      const jobId = row.params.jobId;
      return typeof jobId === "string"
        ? { ok: true, event: { kind: row.kind, jobId } }
        : { ok: false, reason: "badParams" };
    }
    case "jobPaymentSucceeded": {
      const jobId = row.params.jobId;
      return typeof jobId === "string"
        ? { ok: true, event: { kind: row.kind, jobId } }
        : { ok: false, reason: "badParams" };
    }
    case "jobRefunded": {
      // 退款已原路退回（#2885）：读回校验与写入侧（pickNotificationEvent
      // 的 requireString）对称，params 里缺 jobId 或不是字符串按坏行跳过。
      const jobId = row.params.jobId;
      return typeof jobId === "string"
        ? { ok: true, event: { kind: row.kind, jobId } }
        : { ok: false, reason: "badParams" };
    }
    case "jobNoShowAutoCancelled": {
      // No-show 自动取消（#2897）：读回校验与写入侧（pickNotificationEvent
      // 的 requireString）对称，params 里缺 jobId 或不是字符串按坏行跳过。
      const jobId = row.params.jobId;
      return typeof jobId === "string"
        ? { ok: true, event: { kind: row.kind, jobId } }
        : { ok: false, reason: "badParams" };
    }
    case "jobExpiredUnclaimed": {
      // 无人抢单过期（#3313）：读回校验与写入侧（pickNotificationEvent
      // 的 requireString）对称，params 里缺 jobId 或不是字符串按坏行跳过。
      const jobId = row.params.jobId;
      return typeof jobId === "string"
        ? { ok: true, event: { kind: row.kind, jobId } }
        : { ok: false, reason: "badParams" };
    }
    case "jobExpiringSoon": {
      // 过期前 24 小时加价提醒（#3757）：读回校验与写入侧
      // （pickNotificationEvent 的 requireString）对称，params 里缺
      // jobId 或不是字符串按坏行跳过。
      const jobId = row.params.jobId;
      return typeof jobId === "string"
        ? { ok: true, event: { kind: row.kind, jobId } }
        : { ok: false, reason: "badParams" };
    }
    case "jobRefundedOffline": {
      // Guarantee 线下转账已退款（#3195）：读回校验与写入侧
      // （pickNotificationEvent 的 requireString）对称，params 里缺
      // jobId 或不是字符串按坏行跳过。
      const jobId = row.params.jobId;
      return typeof jobId === "string"
        ? { ok: true, event: { kind: row.kind, jobId } }
        : { ok: false, reason: "badParams" };
    }
    case "jobCancelledByRequester": {
      // 发单方取消（#3026）：读回校验与写入侧（pickNotificationEvent 的
      // requireString / requireBoolean）对称，params 缺字段或类型不对
      // 按坏行跳过，不编造半截事件。
      const { jobId, assignmentId, callOutPaid } = row.params;
      const valid =
        typeof jobId === "string" &&
        typeof assignmentId === "string" &&
        typeof callOutPaid === "boolean";
      return valid
        ? {
            ok: true,
            event: { kind: row.kind, jobId, assignmentId, callOutPaid },
          }
        : { ok: false, reason: "badParams" };
    }
    case "evidenceRejected": {
      const { jobId, assignmentId, disputed } = row.params;
      const valid =
        typeof jobId === "string" &&
        typeof assignmentId === "string" &&
        typeof disputed === "boolean";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, assignmentId, disputed } }
        : { ok: false, reason: "badParams" };
    }
    case "paymentVerificationRequired": {
      // orgId 决定点击后跳到哪个 Organization 的付款方式页（#1449）：
      // 缺了就没有跳转目标，和缺 jobId 一样按坏行跳过，不编造半截事件。
      const { jobId, orgId } = row.params;
      const valid = typeof jobId === "string" && typeof orgId === "string";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, orgId } }
        : { ok: false, reason: "badParams" };
    }
    // 以下六类是站内通知基建票（#1778）加的：读回校验与写入侧
    // （pickNotificationEvent 的 requireString / requireBoolean）对称，
    // params 不合法按坏行跳过，不编造半截事件。
    case "variationProposed": {
      const { jobId, assignmentId } = row.params;
      const valid =
        typeof jobId === "string" && typeof assignmentId === "string";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, assignmentId } }
        : { ok: false, reason: "badParams" };
    }
    case "variationResponded": {
      const { jobId, assignmentId, approved } = row.params;
      const valid =
        typeof jobId === "string" &&
        typeof assignmentId === "string" &&
        typeof approved === "boolean";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, assignmentId, approved } }
        : { ok: false, reason: "badParams" };
    }
    // 到期未付款的两个 kind（VAR-009，#3688 拆 1）：读回校验与写入侧
    // （pickNotificationEvent 的 requireString）对称——id 缺了或不是
    // 字符串就没有可信的跳转目标，按坏行跳过，不编造半截事件。
    case "variationExpiredUnpaidRequester":
    case "variationExpiredUnpaidWorker": {
      const { jobId, assignmentId } = row.params;
      const valid =
        typeof jobId === "string" && typeof assignmentId === "string";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, assignmentId } }
        : { ok: false, reason: "badParams" };
    }
    case "disputeOpened": {
      const { jobId, assignmentId } = row.params;
      const valid =
        typeof jobId === "string" && typeof assignmentId === "string";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, assignmentId } }
        : { ok: false, reason: "badParams" };
    }
    case "disputeResolved": {
      const { jobId, assignmentId } = row.params;
      const valid =
        typeof jobId === "string" && typeof assignmentId === "string";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, assignmentId } }
        : { ok: false, reason: "badParams" };
    }
    case "credentialReviewed": {
      // credentialId 决定收件人回资质页后能看到哪条的状态，缺了就没有
      // 可信的详情；类型名、执照号、照片本来就不进事件（#27 的红线）。
      const { credentialId, verified } = row.params;
      const valid =
        typeof credentialId === "string" && typeof verified === "boolean";
      return valid
        ? { ok: true, event: { kind: row.kind, credentialId, verified } }
        : { ok: false, reason: "badParams" };
    }
    case "identityVerificationReviewed": {
      // verificationId 对的是哪次身份核验提交，缺了就没有可信的详情；
      // 驳回理由、证件信息本来就不进事件（#27 的红线，#2516），理由在
      // 核验页上看。
      const { verificationId, verified } = row.params;
      const valid =
        typeof verificationId === "string" && typeof verified === "boolean";
      return valid
        ? {
            ok: true,
            event: { kind: row.kind, verificationId, verified },
          }
        : { ok: false, reason: "badParams" };
    }
    case "assignmentAbandoned": {
      const { jobId, assignmentId } = row.params;
      const valid =
        typeof jobId === "string" && typeof assignmentId === "string";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, assignmentId } }
        : { ok: false, reason: "badParams" };
    }
    case "assignmentAbandonedExpired":
    // No-show 的两个 kind（#2612）与放弃同形：只有 jobId 与 assignmentId。
    case "assignmentNoShowWorker":
    case "assignmentNoShow": {
      const { jobId, assignmentId } = row.params;
      const valid =
        typeof jobId === "string" && typeof assignmentId === "string";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, assignmentId } }
        : { ok: false, reason: "badParams" };
    }
    // No-show 申诉裁定的两个 kind（#2732）：读回校验与写入侧
    // （pickNotificationEvent 的 requireString / requireBoolean）对称。
    case "noShowAppealResolved": {
      // overturned 决定文案取「申诉成立」还是「No-show 维持」，缺了或
      // 不是布尔就没有可信的结果，按坏行跳过，不编造半截事件。
      const { jobId, assignmentId, overturned } = row.params;
      const valid =
        typeof jobId === "string" &&
        typeof assignmentId === "string" &&
        typeof overturned === "boolean";
      return valid
        ? {
            ok: true,
            event: { kind: row.kind, jobId, assignmentId, overturned },
          }
        : { ok: false, reason: "badParams" };
    }
    // 两个 Requester 一侧的裁定通知（#2732、#3312 的 noShowUpheldRequester）
    // 同形同校验。
    case "noShowOverturnedRequester":
    case "noShowUpheldRequester": {
      // jobId 决定 Requester 点开后回哪个 Job 详情，缺了就没有可信的
      // 详情，按坏行跳过。
      const { jobId, assignmentId } = row.params;
      const valid =
        typeof jobId === "string" && typeof assignmentId === "string";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, assignmentId } }
        : { ok: false, reason: "badParams" };
    }
    // 自动抢单的两个 kind（#1951）：读回校验与写入侧
    // （pickNotificationEvent 的 requireString）对称。
    case "autoGrabbed": {
      // jobId 与 assignmentId 决定点击后跳到哪张 Assignment，缺了就没有
      // 可信的详情，按坏行跳过，不编造半截事件。
      const { jobId, assignmentId } = row.params;
      const valid =
        typeof jobId === "string" && typeof assignmentId === "string";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, assignmentId } }
        : { ok: false, reason: "badParams" };
    }
    case "autoGrabPaused":
      // 没有 params（不带 Reliability 分数等业务数据，#1951），直接 ok。
      return { ok: true, event: { kind: row.kind } };
    // Ban 的两个 kind（#2011）：读回校验与写入侧（pickNotificationEvent）
    // 对称，没有 params（理由、到期日不进通知，#27 的红线），直接 ok。
    case "workerBanned":
      return { ok: true, event: { kind: row.kind } };
    case "workerUnbanned":
      return { ok: true, event: { kind: row.kind } };
    // 工作权利到期（#2752）：读回校验与写入侧（pickNotificationEvent 的
    // requireDayKey）对称——不存在的日期（2027-02-30）按坏行跳过，
    // 不编造半截事件（formatDayKey 拿到会抛 RangeError）。
    case "workRightsExpired":
      return isValidDayKey(row.params.visaExpiresOn)
        ? {
            ok: true,
            event: {
              kind: row.kind,
              visaExpiresOn: row.params.visaExpiresOn,
            },
          }
        : { ok: false, reason: "badParams" };
    // 收入已转账（#2829 1/2，ADR 0015）：读回校验与写入侧
    // （pickNotificationEvent 的 requireString）对称——payoutLineId
    // 不是字符串的行按坏行跳过，不编造半截事件。
    case "payoutTransferred":
      return typeof row.params.payoutLineId === "string"
        ? {
            ok: true,
            event: {
              kind: row.kind,
              payoutLineId: row.params.payoutLineId,
            },
          }
        : { ok: false, reason: "badParams" };
    // 打款失败（#2919，ADR 0015）：读回校验与写入侧
    // （pickNotificationEvent 的 requireString / requireCents）对称——
    // payoutLineId 不是字符串、amount 不是非负整数（字符串、负数、
    // 小数）的行按坏行跳过，不编造半截事件。
    case "payoutFailed": {
      const { payoutLineId, amount } = row.params;
      const valid =
        typeof payoutLineId === "string" &&
        typeof amount === "number" &&
        Number.isInteger(amount) &&
        amount >= 0;
      return valid
        ? { ok: true, event: { kind: row.kind, payoutLineId, amount } }
        : { ok: false, reason: "badParams" };
    }
    // Warranty Claim 的四个 kind（#2850）：读回校验与写入侧
    // （pickNotificationEvent 的 requireString / requireBoolean）对称，
    // 布尔字段不是 boolean 的行按坏行跳过，不编造半截事件。
    case "warrantyClaimRaised": {
      const { jobId, assignmentId, claimId } = row.params;
      const valid =
        typeof jobId === "string" &&
        typeof assignmentId === "string" &&
        typeof claimId === "string";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, assignmentId, claimId } }
        : { ok: false, reason: "badParams" };
    }
    case "warrantyClaimResponded": {
      // accepted 决定文案取「已接受」还是「已拒绝」，缺了或不是布尔就
      // 没有可信的结果，按坏行跳过。
      const { jobId, claimId, accepted } = row.params;
      const valid =
        typeof jobId === "string" &&
        typeof claimId === "string" &&
        typeof accepted === "boolean";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, claimId, accepted } }
        : { ok: false, reason: "badParams" };
    }
    // 返修提交（#2850）与另派返修（WAR-046，#3663）同形：读回校验与
    // 写入侧（pickNotificationEvent 的 requireString）对称，共用自己的
    // case——id 缺了或不是字符串就没有可信的跳转目标，按坏行跳过。
    case "warrantyRepairSubmitted":
    case "warrantyRepairReassigned": {
      const { jobId, claimId } = row.params;
      const valid = typeof jobId === "string" && typeof claimId === "string";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, claimId } }
        : { ok: false, reason: "badParams" };
    }
    case "warrantyClaimClosed": {
      // assignedRepair 决定跳返修单详情还是 Assignment 详情，缺了或不是
      // 布尔就没有可信的跳转目标，按坏行跳过。
      const { jobId, assignmentId, claimId, assignedRepair } = row.params;
      const valid =
        typeof jobId === "string" &&
        typeof assignmentId === "string" &&
        typeof claimId === "string" &&
        typeof assignedRepair === "boolean";
      return valid
        ? {
            ok: true,
            event: { kind: row.kind, jobId, assignmentId, claimId, assignedRepair },
          }
        : { ok: false, reason: "badParams" };
    }
    // Recovery 已记录（WAR-038，#3328）：读回校验与写入侧
    // （pickNotificationEvent 的 requireString）对称——三个 id 缺了或不是
    // 字符串就没有可信的跳转目标，按坏行跳过。
    case "warrantyRecoveryRecorded": {
      const { jobId, assignmentId, claimId } = row.params;
      const valid =
        typeof jobId === "string" &&
        typeof assignmentId === "string" &&
        typeof claimId === "string";
      return valid
        ? { ok: true, event: { kind: row.kind, jobId, assignmentId, claimId } }
        : { ok: false, reason: "badParams" };
    }
    // 72 小时自动验收（R5-02）：读回校验与写入侧（pickNotificationEvent）
    // 对称——warrantyEndsOn 是合法 dayKey 或 null（无质保期），jobId /
    // assignmentId 不是字符串、日期不合法的行按坏行跳过，不编造半截
    // 事件（formatDayKey 拿到非法日期会抛 RangeError）。
    case "jobAutoAcceptedRequester": {
      const { jobId, assignmentId, warrantyEndsOn } = row.params;
      const valid =
        typeof jobId === "string" &&
        typeof assignmentId === "string" &&
        (warrantyEndsOn === null || isValidDayKey(warrantyEndsOn));
      return valid
        ? {
            ok: true,
            event: { kind: row.kind, jobId, assignmentId, warrantyEndsOn },
          }
        : { ok: false, reason: "badParams" };
    }
    default:
      // 库里的 kind 不受 TS 约束（滚动发布时新版本可能先写入新
      // kind）：认不出就是坏行，跳过并记日志，不静默返回 undefined 事件。
      return { ok: false, reason: "unknownKind" };
  }
}

/**
 * 行转通知，坏行跳过并记一条日志（写法对齐 core/chat.ts 的口径：
 * 只记行 id 和原因类别，不打 params——那里面可能有 jobId 一类的数据）。
 */
function notificationsFromRows(rows: NotificationRow[]): Notification[] {
  return rows.flatMap((row) => {
    const parsed = eventFromRow(row);
    if (!parsed.ok) {
      console.error(`notification row ${row.id}: ${parsed.reason}`);
      return [];
    }
    return [
      {
        id: row.id,
        userId: row.userId,
        event: parsed.event,
        createdAt: row.createdAt,
        readAt: row.readAt,
      },
    ];
  });
}

export class PostgresNotifier implements Notifier {
  /** 没有环境事务时的执行器；有环境事务时经下面的 getter 转入 tx。 */
  private readonly baseDb: Db;
  private readonly now: () => Date;

  constructor(pool: Pool, now: () => Date = () => new Date()) {
    this.baseDb = drizzle(pool, { schema });
    this.now = now;
  }

  /**
   * 同 PostgresDisputeStore 的 getter（#3175）：站内通知和业务写在同一个
   * 环境事务里（ADR 0027「存储」），业务回滚时不留通知；不在环境事务里
   * 时行为不变。局限同 PostgresRepository.db 的注释：环境事务里捕获写库
   * 错误再继续写同事务的路径不能用（tx 已 aborted）。
   */
  private get db(): Db {
    return currentAmbientTx() ?? this.baseDb;
  }

  async publish(userId: string, event: NotificationEvent): Promise<void> {
    // 写入前按 kind 白名单挑字段（#1053）：多余字段不落库，和读回时的
    // eventFromRow 校验对称。
    const { kind, ...params } = pickNotificationEvent(event);
    await this.db.insert(schema.notifications).values({
      id: crypto.randomUUID(),
      userId,
      kind,
      params,
      createdAt: this.now(),
    });
  }

  async listFor(
    userId: string,
    page: { limit: number; before?: string },
  ): Promise<Notification[]> {
    assertNotificationPageLimit(page.limit);
    return notificationsFromRows(
      await this.rawRows(userId, page.before, page.limit),
    );
  }

  async listPageFor(
    userId: string,
    page: { limit: number; before?: string },
  ): Promise<NotificationPage> {
    // 入口只校验调用方传进来的 limit；limit+1 只是内部判断「还有没有
    // 更早」的探测行数，不走校验（limit=100 时 101 不该抛 RangeError）。
    assertNotificationPageLimit(page.limit);
    // 查 limit+1 条原始行（坏行也算）：原始行数大于 limit 时 nextCursor
    // 取本页原始窗口的最后一行（第 limit 行，可能是坏行——rawRows 的
    // before 子查询按 id 找 seq，坏行也能当游标，#992）；不能取第
    // limit+1 行，before 是严格小于，用它会把那一行漏掉。items 是前
    // limit 条原始行里能解析的那些，坏行被跳过后 items 可能少于 limit，
    // 但不代表没有下一页。
    const rows = await this.rawRows(userId, page.before, page.limit + 1);
    if (rows.length <= page.limit) {
      return { items: notificationsFromRows(rows), nextCursor: null };
    }
    return {
      items: notificationsFromRows(rows.slice(0, page.limit)),
      nextCursor: rows[page.limit - 1].id,
    };
  }

  /**
   * 查原始行（不解析，坏行也在内）：本人 notification 新的在前、最多
   * n 条、before 之前（严格更早）。listFor 传 n=limit，listPageFor 传
   * n=limit+1（探测还有没有更早的）。
   */
  private async rawRows(
    userId: string,
    before: string | undefined,
    n: number,
  ): Promise<NotificationRow[]> {
    // before 的 seq 要从本人的通知里找（user_id = $userId）：别人的 id
    // 或不存在时子查询为 NULL，比较结果为 NULL，一行都不会返回——不能
    // 退化成「忽略 before 返回首页」，否则别人的通知会被当游标用。
    const beforeSeq =
      before === undefined
        ? undefined
        : sql`(select ${schema.notifications.seq} from ${schema.notifications} where ${schema.notifications.id} = ${before} and ${schema.notifications.userId} = ${userId})`;
    return this.db
      .select()
      .from(schema.notifications)
      .where(
        beforeSeq === undefined
          ? eq(schema.notifications.userId, userId)
          : and(
              eq(schema.notifications.userId, userId),
              sql`${schema.notifications.seq} < ${beforeSeq}`,
            ),
      )
      .orderBy(desc(schema.notifications.seq))
      .limit(n);
  }

  async findFor(userId: string, id: string): Promise<Notification | undefined> {
    const rows = await this.db
      .select()
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.id, id),
          eq(schema.notifications.userId, userId),
        ),
      );
    return notificationsFromRows(rows)[0];
  }

  async unreadCount(userId: string): Promise<number> {
    // 未读数和列表走同一套行校验（eventFromRow，#1795）：坏行用户看不
    // 到也点不了，单条标记已读永远清不掉，不能让它一直顶着角标。SQL
    // 侧没法复用 TS 校验，取出本人的未读行在 TS 里过滤后计数；未读行
    // 很少（已读的不取），仍是一条按 user_id 限定的查询，不随全表增长。
    // 不走 notificationsFromRows：它会对坏行 console.error，而 layout
    // loader 每次请求都算未读数，会反复打日志。
    const rows = await this.db
      .select()
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.userId, userId),
          isNull(schema.notifications.readAt),
        ),
      );
    return rows.filter((row) => eventFromRow(row).ok).length;
  }

  async markRead(userId: string, id: string): Promise<boolean> {
    // COALESCE 保住第一次已读的时间：本人的通知再标一次不算新已读。
    const rows = await this.db
      .update(schema.notifications)
      .set({
        readAt: sql`coalesce(${schema.notifications.readAt}, ${this.now()})`,
      })
      .where(
        and(
          eq(schema.notifications.id, id),
          eq(schema.notifications.userId, userId),
        ),
      )
      .returning({ id: schema.notifications.id });
    return rows.length > 0;
  }
}
