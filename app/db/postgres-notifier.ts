import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import type { Notification, NotificationEvent, Notifier } from "../core/ports";
import { assertNotificationPageLimit } from "../core/ports";
import * as schema from "./schema";

/**
 * Notifier 的 PostgreSQL 适配器（#538）：站内通知落库，重启后仍在。
 * 事件拆成 kind 和 params 两列存，读回时按 kind 挑回字段拼成事件；
 * 坏行（字段不对或 kind 认不出）不编造半截事件，跳过这一行并记一条
 * 日志，不拖垮整个列表（#653）。行为对齐 FakeNotifier：listFor 按
 * seq 倒序（新的在前），支持 limit 与 before 游标分页（#653）。不在
 * 进程里缓存通知——多实例部署（安全与部署约定），每次读写都走
 * 数据库。
 */

type Db = NodePgDatabase<typeof schema>;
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
      return typeof assignmentId === "string"
        ? { ok: true, event: { kind: row.kind, assignmentId } }
        : { ok: false, reason: "badParams" };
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
  private readonly db: Db;
  private readonly now: () => Date;

  constructor(pool: Pool, now: () => Date = () => new Date()) {
    this.db = drizzle(pool, { schema });
    this.now = now;
  }

  async publish(userId: string, event: NotificationEvent): Promise<void> {
    const { kind, ...params } = event;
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
    // before 的 seq 要从本人的通知里找（user_id = $userId）：别人的 id
    // 或不存在时子查询为 NULL，比较结果为 NULL，一行都不会返回——不能
    // 退化成「忽略 before 返回首页」，否则别人的通知会被当游标用。
    const beforeSeq =
      page.before === undefined
        ? undefined
        : sql`(select ${schema.notifications.seq} from ${schema.notifications} where ${schema.notifications.id} = ${page.before} and ${schema.notifications.userId} = ${userId})`;
    const rows = await this.db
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
      .limit(page.limit);
    return notificationsFromRows(rows);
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
    const rows = await this.db
      .select({ total: sql<string>`count(*)` })
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.userId, userId),
          isNull(schema.notifications.readAt),
        ),
      );
    return Number(rows[0].total);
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
