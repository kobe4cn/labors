import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import type { Notification, NotificationEvent, Notifier } from "../core/ports";
import * as schema from "./schema";

/**
 * Notifier 的 PostgreSQL 适配器（#538）：站内通知落库，重启后仍在。
 * 事件拆成 kind 和 params 两列存，读回时按 kind 挑回字段拼成事件
 * （脏数据缺字段就抛错，不编造半截事件）。行为对齐 FakeNotifier：
 * listFor 按 seq 倒序（新的在前）。不在进程里缓存通知——多实例部署
 * （安全与部署约定），每次读写都走数据库。
 */

type Db = NodePgDatabase<typeof schema>;
type NotificationRow = typeof schema.notifications.$inferSelect;

function paramString(row: NotificationRow, key: string): string {
  const value = row.params[key];
  if (typeof value !== "string") {
    throw new Error(`notifications.id=${row.id} 的 params.${key} 不是字符串`);
  }
  return value;
}

function eventFromRow(row: NotificationRow): NotificationEvent {
  switch (row.kind) {
    case "jobGrabbed":
      return { kind: row.kind, jobId: paramString(row, "jobId") };
    case "newJobAvailable":
      return { kind: row.kind, jobId: paramString(row, "jobId") };
    case "evidenceSubmitted":
      return {
        kind: row.kind,
        jobId: paramString(row, "jobId"),
        assignmentId: paramString(row, "assignmentId"),
      };
    case "jobAccepted": {
      const auto = row.params.auto;
      if (typeof auto !== "boolean") {
        throw new Error(`notifications.id=${row.id} 的 params.auto 不是布尔值`);
      }
      return {
        kind: row.kind,
        jobId: paramString(row, "jobId"),
        assignmentId: paramString(row, "assignmentId"),
        auto,
      };
    }
    case "chatMessage":
      return { kind: row.kind, assignmentId: paramString(row, "assignmentId") };
    default:
      // 库里的 kind 不受 TS 约束（滚动发布时新版本可能先写入新 kind）：
      // 与字段校验同一口径，认不出就抛错，不静默返回 undefined 事件。
      throw new Error(
        `notifications.id=${row.id} 的 kind 无法识别：${String(row.kind)}`,
      );
  }
}

function notificationFromRow(row: NotificationRow): Notification {
  return {
    id: row.id,
    userId: row.userId,
    event: eventFromRow(row),
    createdAt: row.createdAt,
    readAt: row.readAt,
  };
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

  async listFor(userId: string): Promise<Notification[]> {
    const rows = await this.db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.userId, userId))
      .orderBy(desc(schema.notifications.seq));
    return rows.map(notificationFromRow);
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
