// InMemoryRepository：按聚合分层的内存仓库继承链的顶层，补上 exclusive 互斥段（#466 从 fakes.ts 拆出）。

import type { Repository } from "../../ports";
import { currentInMemoryAmbient } from "../../in-memory-ambient";
import { InMemoryOpenPhaseStore } from "./open-phase";

/**
 * #466：各聚合的方法分在 ./ledger、./category、./job、./assignment、
 * ./payout、./system、./user、./organization、./worker-profile、./otp、
 * ./open-phase 的类里，按这个顺序单线继承、共用同一个实例上的状态；
 * 方法都在原型链上，子类 override 与 vi.spyOn 行为同拆分前。
 * 新增方法加到对应聚合的类里。
 */
/** 全内存 Repository：保存顺序即列表顺序。 */
export class InMemoryRepository extends InMemoryOpenPhaseStore implements Repository {
  /** 每个 key 一条 promise 链：同一 key 串行，不同 key 互不影响。 */
  private readonly exclusiveTurns = new Map<
    "payout" | "advance",
    Promise<unknown>
  >();

  exclusive<T>(
    key: "payout" | "advance",
    fn: () => Promise<T>,
  ): Promise<T> {
    // runAudited 的内存环境作用域里与 PG 环境事务对齐（#3267、#3270）：
    // 同 key 重入直接执行（排队会自己等自己），换 key 抛与 PG 逐字相同
    // 的错误（一个事务只拿一把锁）；首次拿锁登记进作用域后照常排队。
    // 作用域外没有这些约束，照旧只排队。
    const ambient = currentInMemoryAmbient();
    if (ambient !== undefined) {
      const held = ambient.exclusiveKey;
      if (held === undefined) {
        ambient.exclusiveKey = key;
      } else if (held === key) {
        return fn();
      } else {
        throw new Error(
          `同一环境事务只能拿一把 exclusive 锁：已持有 ${held}，又请求 ${key}`,
        );
      }
    }
    const run = (this.exclusiveTurns.get(key) ?? Promise.resolve()).then(fn);
    // 无论成败都放行下一次排队；调用方拿到的是原始结果 / 原始异常
    this.exclusiveTurns.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }
}
