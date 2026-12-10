// e2e 运行器中断清理的单元测试（#230，#195 2b）：once 与
// createSignalHandler 是纯逻辑，直接测；不 import e2e/run.ts（它顶层就执行
// main()，和 scripts/e2e-guard.test.ts 同样的理由）。
// 「第二次信号立即 exit(1)、不等 cleanup」是「去掉记忆化就变红」的哨兵：
// 强退一旦退化成继续等第一次的清理，中断清理就会卡住无法脱身。
import { describe, expect, it } from "vitest";

import { createSignalHandler, once } from "./e2e-cleanup";

/** 等一个宏任务，让信号处理器里 cleanup().then(...) 的 exit 有机会跑。 */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 断言顺序用的手动 Promise：resolve 前一直挂着。 */
function manualPromise(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("once：并发调用两次只执行一次", () => {
  it("同时调用两次，fn 只执行一次", async () => {
    let calls = 0;
    const fn = once(async () => {
      calls += 1;
      return calls;
    });
    const [first, second] = await Promise.all([fn(), fn()]);
    expect(calls).toBe(1);
    expect(first).toBe(1);
    expect(second).toBe(1);
  });

  it("第一次完成后再调用，返回同一个结果、不重新执行", async () => {
    let calls = 0;
    const fn = once(async () => {
      calls += 1;
    });
    await fn();
    await fn();
    expect(calls).toBe(1);
  });
});

describe("createSignalHandler：第一次 SIGINT → cleanup 完成后才 exit(130)", () => {
  it("cleanup 挂着时不 exit，resolve 后才 exit(130)", async () => {
    const cleanup = manualPromise();
    const exits: number[] = [];
    const handler = createSignalHandler(
      () => cleanup.promise,
      (code) => exits.push(code),
    );
    handler("SIGINT");
    expect(exits).toEqual([]);
    cleanup.resolve();
    await tick();
    expect(exits).toEqual([130]);
  });
});

describe("createSignalHandler：SIGTERM → exit(143)", () => {
  it("cleanup 完成后 exit(143) 而不是 130", async () => {
    const exits: number[] = [];
    const handler = createSignalHandler(
      () => Promise.resolve(),
      (code) => exits.push(code),
    );
    handler("SIGTERM");
    await tick();
    expect(exits).toEqual([143]);
  });
});

describe("createSignalHandler：cleanup 期间收到第二次信号 → 立即 exit(1)", () => {
  it("不等 cleanup 就 exit(1)，cleanup 结束后也不再 exit(130)", async () => {
    const cleanup = manualPromise();
    const exits: number[] = [];
    const handler = createSignalHandler(
      () => cleanup.promise,
      (code) => exits.push(code),
    );
    handler("SIGINT");
    handler("SIGTERM");
    expect(exits).toEqual([1]);
    cleanup.resolve();
    await tick();
    expect(exits).toEqual([1]);
  });
});

describe("createSignalHandler：cleanup 抛错也要 exit(130)", () => {
  it("cleanup reject 后仍然退出，进程不挂着", async () => {
    const exits: number[] = [];
    const handler = createSignalHandler(
      () => Promise.reject(new Error("DROP 失败")),
      (code) => exits.push(code),
    );
    handler("SIGINT");
    await tick();
    expect(exits).toEqual([130]);
  });
});
