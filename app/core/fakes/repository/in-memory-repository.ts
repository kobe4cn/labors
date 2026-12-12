// InMemoryRepository：按聚合分层的内存仓库继承链的顶层，补上 exclusive 互斥段（#466 从 fakes.ts 拆出）。

import type { Repository } from "../../ports";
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
