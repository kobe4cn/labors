// 系统状态（advanceToNow 推进时间）与互斥锁端口（#466 从 ports.ts 拆出）。

/**
 * 系统状态：目前只有上次 advanceToNow 的推进时间，
 * 用于幂等（时钟不动时不重跑规则）与检测时钟回拨。
 */
export interface SystemState {
  lastAdvancedAt: Date;
}

/** 系统状态的持久化（#466 从 Repository 拆出）。 */
export interface SystemStateRepository {
  /** 系统状态；从未 advanceToNow 过时为 undefined。 */
  getSystemState(): Promise<SystemState | undefined>;
  saveSystemState(state: SystemState): Promise<void>;
}

/** 跨进程互斥段（#466 从 Repository 拆出）。 */
export interface ExclusiveRepository {
  /**
   * 互斥段：同一 key 的调用串行执行（上一次结束——无论成败——后
   * 才开始下一次），跨进程有效（PostgreSQL 用 advisory lock）；
   * 不同 key 互不阻塞。不要在 fn 内再调另一个 key 的 exclusive，
   * 避免两把锁交叉等待。
   *
   * 在环境事务里（runAudited，#3267）调用时语义分两条分支：改在环境
   * 事务连接上取事务级 advisory lock，fn 的业务写与审计随该事务一起
   * 提交或回滚，锁随事务结束释放；同一环境事务只拿一把锁——同 key
   * 再拿直接执行，换 key 抛错。环境事务外调用走独立锁连接，fn 的写
   * 在池上各自自动提交（runPayout 依赖这一点：中途失败时已转账的
   * 账目要留下，不能被一起回滚）。
   */
  exclusive<T>(
    key: "payout" | "advance",
    fn: () => Promise<T>,
  ): Promise<T>;
}
