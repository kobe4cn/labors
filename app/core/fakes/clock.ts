// 可设定、可拨动的假时钟（#466 从 fakes.ts 拆出）。

import type { Clock } from "../ports";

/** 可设定、可拨动的假时钟。 */
export class FakeClock implements Clock {
  private current: Date;

  constructor(initial: Date) {
    this.current = initial;
  }

  now(): Date {
    // 返回副本，避免调用方改到时钟内部状态
    return new Date(this.current);
  }

  set(d: Date): void {
    this.current = new Date(d);
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}
