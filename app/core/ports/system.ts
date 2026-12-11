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
   */
  exclusive<T>(
    key: "payout" | "advance",
    fn: () => Promise<T>,
  ): Promise<T>;
}
