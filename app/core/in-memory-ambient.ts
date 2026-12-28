/**
 * 内存实现的环境作用域（#3270）：InMemoryAuditLog.runAudited 在里面跑
 * 业务回调，InMemoryRepository.exclusive 读它判断「是否在 runAudited
 * 里、已持哪把锁」，行为与 PG 环境事务对齐（app/db/ambient-transaction.ts
 * 的 claimAmbientExclusive）：同 key 重入照常执行，换 key 抛同样文案的
 * 错误（一个事务只拿一把锁）。作用域基于 AsyncLocalStorage，跟着异步
 * 调用链走——并发的多轮 runAudited 互不串，不是进程级全局变量。
 *
 * 单独成文件且不静态 import "node:async_hooks"：audit-log.ts 会被
 * operator.audit-log.tsx 等路由按值 import，可能进客户端包，内置模块
 * 在首次调用时经 process.getBuiltinModule 懒加载（Node ≥ 22 可用）。
 * ALS 实例只是工具对象、不存业务状态，缓存在模块里。
 */
import type { AsyncLocalStorage } from "node:async_hooks";

interface InMemoryAmbientScope {
  /** 本轮 runAudited 已持有的 exclusive key；undefined = 还没拿过锁。 */
  exclusiveKey?: "payout" | "advance";
}

let storage: AsyncLocalStorage<InMemoryAmbientScope> | undefined;

function ambientStorage(): AsyncLocalStorage<InMemoryAmbientScope> {
  if (storage === undefined) {
    const { AsyncLocalStorage: ALS } = process.getBuiltinModule(
      "node:async_hooks",
    );
    storage = new ALS<InMemoryAmbientScope>();
  }
  return storage;
}

/** 新开一个作用域跑 fn：只有 fn 这条异步链上读得到，返回后作用域消失。 */
export function runInMemoryAmbient<T>(fn: () => Promise<T>): Promise<T> {
  return ambientStorage().run({}, fn);
}

/** 读当前作用域；不在 runAudited 里时返回 undefined（此时不开 ALS）。 */
export function currentInMemoryAmbient(): InMemoryAmbientScope | undefined {
  return storage?.getStore();
}
