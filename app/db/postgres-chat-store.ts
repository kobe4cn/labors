import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import type { ChatMessage, ChatStore } from "../core/chat";
import * as schema from "./schema";

/**
 * ChatStore 的 PostgreSQL 适配器（ADR 0005：Drizzle 只出现在 app/db/）。
 * 行为对齐 InMemoryChatStore：listByAssignment 按 seq（插入顺序）返回，
 * 只取该 Assignment 的消息。
 */

type Db = NodePgDatabase<typeof schema>;
type ChatMessageRow = typeof schema.chatMessages.$inferSelect;

function messageFromRow(row: ChatMessageRow): ChatMessage {
  // body 是 jsonb（LocalizedText），里面没有 Date，不需要转回。
  return {
    id: row.id,
    assignmentId: row.assignmentId,
    senderId: row.senderId,
    body: row.body,
    sentAt: row.sentAt,
  };
}

export class PostgresChatStore implements ChatStore {
  private readonly db: Db;

  constructor(pool: Pool) {
    this.db = drizzle(pool, { schema });
  }

  async append(message: Omit<ChatMessage, "id">): Promise<ChatMessage> {
    const rows = await this.db
      .insert(schema.chatMessages)
      .values({
        id: crypto.randomUUID(),
        assignmentId: message.assignmentId,
        senderId: message.senderId,
        body: message.body,
        sentAt: message.sentAt,
      })
      .returning();
    return messageFromRow(rows[0]);
  }

  async listByAssignment(assignmentId: string): Promise<ChatMessage[]> {
    const rows = await this.db
      .select()
      .from(schema.chatMessages)
      .where(eq(schema.chatMessages.assignmentId, assignmentId))
      .orderBy(schema.chatMessages.seq);
    return rows.map(messageFromRow);
  }
}
