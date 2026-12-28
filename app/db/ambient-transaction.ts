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
 *
 * 提交后回调（#3237）：离开平台的动作（短信等）不能在事务里做——事务
 * 回滚后撤不回来，用户会收到「操作成功」的短信但操作实际没发生。用
 * afterCommit(fn) 注册，runAudited 在事务提交成功后逐个执行；事务抛错
 * 回滚则整队丢弃。不在环境事务里注册时立即执行并返回执行的 Promise，
 * 由调用方 await 到回调跑完，行为与没有环境事务时一致（不能
 * fire-and-forget：Web 进程不能有跨请求的后台任务，scheduler 优雅退出
 * 也只等 await 链上的工作）。已知边界：事务里的 store 会再开
 * savepoint（如 PostgresRepository 的 pg_notify 包一层那种），在 savepoint 里注册的回调即使 savepoint
 * 回滚、外层提交也照样执行——可接受，注册方自己保证回调在 savepoint
 * 回滚时无害。
 */

/** 池上的 Drizzle 执行器（PostgresRepository 等适配器持有的 db）。 */
export type Db = NodePgDatabase<typeof schema>;

/** 事务里的 Drizzle 执行器（transaction 回调的参数）。 */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** 提交后回调：执行方会 await 它，返回的 Promise 抛错只记日志。 */
export type AfterCommitCallback = () => Promise<void> | void;

interface AmbientStore {
  tx: Db;
  callbacks: AfterCommitCallback[];
  /**
   * 本事务已登记的 exclusive 锁 key（#3267）：exclusive 在环境事务里改取
   * 事务级 advisory lock，一个事务只登记一把——同 key 再拿直接执行
   * （pg_advisory_xact_lock 事务内可重入，不必再发锁语句），换 key 抛错
   * （两把事务级锁交叉等待会互相卡死）。事务结束 store 随 ALS 丢弃，
   * 不需要显式释放。
   */
  exclusiveKey?: "payout" | "advance";
}

const storage = new AsyncLocalStorage<AmbientStore>();

/** 在环境事务里跑 fn：执行期间（含 fn 的整条异步链路）currentAmbientTx() 返回 tx。 */
export async function runInAmbientTransaction<T>(
  tx: Tx,
  callbacks: AfterCommitCallback[],
  fn: () => Promise<T>,
): Promise<T> {
  // tx 与 Db 的类型差只有 $client（tx 没有）和 rollback()（tx 才有），
  // 调用方都不用 $client：两种执行器统一按 Db 用，断言集中在这里做一次
  return storage.run({ tx: tx as Db, callbacks }, fn);
}

/** 当前环境事务的执行器；不在事务里时返回 undefined。 */
export function currentAmbientTx(): Db | undefined {
  return storage.getStore()?.tx;
}

/**
 * 在环境事务里登记 exclusive 的锁 key（#3267，只给 PostgresRepository 的
 * exclusive 用，且必须在 currentAmbientTx() 非 undefined 时调用）：
 * 首次登记返回 "fresh"，调用方在事务连接上取 pg_advisory_xact_lock；
 * 同 key 再次登记返回 "reentrant"，调用方直接跑 fn、不再发锁语句；
 * 换了 key 抛错，文案固定（用例逐字比对），错误冒出调用方、整个环境
 * 事务回滚。
 */
export function claimAmbientExclusive(
  key: "payout" | "advance",
): "fresh" | "reentrant" {
  const store = storage.getStore();
  if (store === undefined) {
    throw new Error("claimAmbientExclusive 只能在环境事务里调用");
  }
  if (store.exclusiveKey === undefined) {
    store.exclusiveKey = key;
    return "fresh";
  }
  if (store.exclusiveKey === key) {
    return "reentrant";
  }
  throw new Error(
    `同一环境事务只能拿一把 exclusive 锁：已持有 ${store.exclusiveKey}，又请求 ${key}`,
  );
}

/**
 * 注册事务提交后执行的回调：在环境事务里就入队（由 runAudited 在提交
 * 成功后执行），返回已 resolve 的 Promise；不在环境事务里就立即执行，
 * 返回的 Promise 在回调跑完后才 resolve，调用方必须 await 它——不能
 * fire-and-forget（Web 进程不能有跨请求的后台任务）。错误一律只记日志
 * （错误名），返回的 Promise 不会 reject：通知类失败不冒给调用方，也
 * 不能反过来拖垮已提交的业务结果。
 */
export function afterCommit(fn: AfterCommitCallback): Promise<void> {
  const store = storage.getStore();
  if (store === undefined) {
    // 不在环境事务里：立即执行，交给调用方 await 到回调跑完
    return runAfterCommitCallbacks([fn]);
  }
  store.callbacks.push(fn);
  return Promise.resolve();
}

/**
 * 依次执行提交后回调：逐个 await、单独兜错，一个失败不影响其余。
 * 只给两处用：runAudited 在事务提交成功之后、ALS 作用域之外调用；
 * afterCommit 的立即执行路径。不能放进 storage.run 里执行——回调用的
 * tx 那时已经提交 / 回滚。
 */
export async function runAfterCommitCallbacks(
  callbacks: readonly AfterCommitCallback[],
): Promise<void> {
  for (const callback of callbacks) {
    try {
      await callback();
    } catch (error) {
      logAfterCommitError(error);
    }
  }
}

/** 只打错误名：回调的错误文本可能带收件号码等敏感数据，不进日志。 */
function logAfterCommitError(error: unknown): void {
  const name = error instanceof Error ? error.name : "unknown";
  console.error(`afterCommit callback failed: ${name}`);
}
