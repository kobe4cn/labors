import { and, eq, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import type { TranslationCache } from "../core/translation";
import * as schema from "./schema";

/**
 * TranslationCache 的 PostgreSQL 适配器（#805，ADR 0005：Drizzle 只在
 * app/db/）。同一 (sourceHash, targetLang) 的「加锁 → 查缓存 → 翻译 →
 * 写入」放进一个事务：事务级 advisory lock 把并发下的同键请求串行化，
 * 后到的在锁释放后读到刚提交的行， Translator 对同一段内容只被调用一次。
 */

/** 双 int 形式 advisory lock 的命名空间（"TRNS" 的 ASCII 字节，int4 内）。 */
const TRANSLATION_LOCK_NAMESPACE = 0x5452_4e53;

export class PostgresTranslationCache implements TranslationCache {
  private readonly db: NodePgDatabase<typeof schema>;

  constructor(pool: Pool) {
    this.db = drizzle(pool, { schema });
  }

  async getOrCreate(
    sourceHash: string,
    targetLang: string,
    produce: () => Promise<string>,
  ): Promise<string> {
    return this.db.transaction(async (tx) => {
      // 事务级锁，事务结束自动释放（写法同 claimJobPush 的每日计数）。
      // 锁住期间会调用外部 HTTP（翻译），调用方的超时要短（5 秒），
      // 不然别的实例会在数据库连接上排队等锁。
      await tx.execute(
        // 键里加冒号分隔（不能写成 $2:$3：冒号跟在参数后是语法错误）。
        sql`select pg_advisory_xact_lock(${TRANSLATION_LOCK_NAMESPACE}, hashtext(${sourceHash} || ':' || ${targetLang}))`,
      );
      const rows = await tx
        .select({
          translated: schema.contentTranslations.translated,
        })
        .from(schema.contentTranslations)
        .where(
          and(
            eq(schema.contentTranslations.sourceHash, sourceHash),
            eq(schema.contentTranslations.targetLang, targetLang),
          ),
        );
      const hit = rows[0]?.translated;
      if (hit !== undefined) {
        return hit;
      }
      const translated = await produce();
      // produce 抛错时事务回滚，自然不写缓存。锁已串行化同键写入，
      // 冲突子句只是多实例下键空间意外重叠时的兜底。
      await tx
        .insert(schema.contentTranslations)
        // createdAt 显式传（同 postgres-repository 的既有写法：at() 不带
        // defaultNow，全仓的 createdAt 都在插入时给值）。
        .values({
          sourceHash,
          targetLang,
          translated,
          createdAt: new Date(),
        })
        .onConflictDoNothing();
      return translated;
    });
  }
}
