import { and, eq, or } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import {
  cacheKeyOf,
  type TranslationCache,
  type TranslationCacheKey,
} from "../core/translation";
import * as schema from "./schema";

/**
 * TranslationCache 的 PostgreSQL 适配器（#805，ADR 0005：Drizzle 只在
 * app/db/）。#2475 起只读写数据：每条语句直接走连接池，不开事务、不加锁，
 * 调用方（createContentTranslator）在两次查库之间调翻译，翻译请求期间
 * 不占数据库连接。并发写同一键时由 on conflict do nothing 兜底，先写的
 * 为准。app/db/postgres-repository.test.ts 的约定测试守着本文件不再出现
 * 事务和锁。
 */
export class PostgresTranslationCache implements TranslationCache {
  private readonly db: NodePgDatabase<typeof schema>;

  constructor(pool: Pool) {
    this.db = drizzle(pool, { schema });
  }

  async getMany(
    keys: ReadonlyArray<TranslationCacheKey>,
  ): Promise<Map<string, string>> {
    const hits = new Map<string, string>();
    if (keys.length === 0) {
      return hits;
    }
    const t = schema.contentTranslations;
    const rows = await this.db
      .select({
        sourceHash: t.sourceHash,
        targetLang: t.targetLang,
        translated: t.translated,
      })
      .from(t)
      .where(
        or(
          ...keys.map(({ sourceHash, targetLang }) =>
            and(eq(t.sourceHash, sourceHash), eq(t.targetLang, targetLang)),
          ),
        ),
      );
    for (const row of rows) {
      hits.set(cacheKeyOf(row.sourceHash, row.targetLang), row.translated);
    }
    return hits;
  }

  async put(
    sourceHash: string,
    targetLang: string,
    translated: string,
  ): Promise<void> {
    await this.db
      .insert(schema.contentTranslations)
      // createdAt 显式传（同 postgres-repository 的既有写法：at() 不带
      // defaultNow，全仓的 createdAt 都在插入时给值）。
      .values({ sourceHash, targetLang, translated, createdAt: new Date() })
      .onConflictDoNothing();
  }
}
