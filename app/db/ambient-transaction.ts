import { AsyncLocalStorage } from "node:async_hooks";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import * as schema from "./schema";

/**
 * 环境事务（ambient transaction，#3173）：Drizzle 事务回调的执行器放进
 * AsyncLocalStorage，业务侧（store / 适配器）不接 tx 参数，用
 * currentAmbientTx() 取「当前正在跑的事务」往上写——runAudited 包住的
 * 业务写和审计行因此落在同一个 PG 事务里（ADR 0027「存储」：业务写成功
 * 了，审计就一定在）。
 *
 * AsyncLocalStorage 的作用域是单次调用的异步链路，不跨请求：不算进程内
 * 跨请求业务状态，符合多实例约定（2026-12-11）。包进 runAudited 的业务
 * 回调不要发起不 await 的异步调用：它们会继承环境事务，事务提交 / 回滚
 * 之后可能还在用这个 tx。
 */

/** 池上的 Drizzle 执行器（PostgresRepository 等适配器持有的 db）。 */
export type Db = NodePgDatabase<typeof schema>;

/** 事务里的 Drizzle 执行器（transaction 回调的参数）。 */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const storage = new AsyncLocalStorage<Db>();

/** 在环境事务里跑 fn：执行期间（含 fn 的整条异步链路）currentAmbientTx() 返回 tx。 */
export async function runInAmbientTransaction<T>(
  tx: Tx,
  fn: () => Promise<T>,
): Promise<T> {
  // tx 与 Db 的类型差只有 $client（tx 没有）和 rollback()（tx 才有），
  // 调用方都不用 $client：两种执行器统一按 Db 用，断言集中在这里做一次
  return storage.run(tx as Db, fn);
}

/** 当前环境事务的执行器；不在事务里时返回 undefined。 */
export function currentAmbientTx(): Db | undefined {
  return storage.getStore();
}
