// 时钟端口（#466 从 ports.ts 拆出）。

/** 时钟：所有时间判断与记账时间都通过它拿，测试里用 FakeClock 固定。 */
export interface Clock {
  now(): Date;
}
