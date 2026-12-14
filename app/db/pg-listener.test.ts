import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import type { ListenerClient, ListenerTimers } from "./pg-listener";
import { createPgListener } from "./pg-listener";

// createPgListener 的断线分支（#1167 审查）：用假 Client 和手动定时器，
// 不连库、不靠真实等待。真实 PG 的全链路在 postgres-repository.test.ts。

class FakeClient extends EventEmitter implements ListenerClient {
  endCalls = 0;
  queries: string[] = [];
  constructor(private readonly failListen: boolean) {
    super();
  }
  connect(): Promise<unknown> {
    return Promise.resolve();
  }
  query(sql: string): Promise<unknown> {
    this.queries.push(sql);
    return this.failListen
      ? Promise.reject(new Error("permission denied"))
      : Promise.resolve();
  }
  /** 同真实 pg：end() 之后连接发 end 事件（只发一次）。 */
  end(): Promise<void> {
    this.endCalls += 1;
    if (this.endCalls === 1) queueMicrotask(() => this.emit("end"));
    return Promise.resolve();
  }
}

/** 手动定时器：记下挂起的回调，由测试决定何时触发。 */
function manualTimers() {
  const pending = new Map<number, () => void>();
  let nextId = 0;
  const timers: ListenerTimers = {
    setTimeout(callback) {
      nextId += 1;
      pending.set(nextId, callback);
      return nextId;
    },
    clearTimeout(handle) {
      pending.delete(handle as number);
    },
  };
  function runAll(): void {
    const callbacks = [...pending.values()];
    pending.clear();
    for (const callback of callbacks) callback();
  }
  return { timers, pending, runAll };
}

function setup(failListen: (index: number) => boolean = () => false) {
  const clients: FakeClient[] = [];
  const { timers, pending, runAll } = manualTimers();
  const logs: string[] = [];
  let notifies = 0;
  const listener = createPgListener({
    connectionString: "postgres://example.invalid/db",
    channel: "job_opened",
    onNotify: () => {
      notifies += 1;
    },
    log: (line) => logs.push(line),
    createClient: () => {
      const client = new FakeClient(failListen(clients.length));
      clients.push(client);
      return client;
    },
    timers,
  });
  return {
    listener,
    clients,
    pending,
    runAll,
    logs,
    notifies: () => notifies,
  };
}

/** 等 openConnection 里的 await 链走完（假 Client 全是已 resolve 的 promise）。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

describe("createPgListener 断线处理（#1167）", () => {
  it("只发 error 不发 end：end 旧连接，只排一次重连，重连后补发一次信号", async () => {
    const t = setup();
    await t.listener.ready;
    const [first] = t.clients;
    first.emit("error", new Error("terminating connection"));
    // 旧连接被主动关掉：不关的话重连后叠出两条监听。
    expect(first.endCalls).toBe(1);
    expect(t.pending.size).toBe(1);
    // 随后真的来了 end：不重复关、不重复排重连。
    first.emit("end");
    expect(first.endCalls).toBe(1);
    expect(t.pending.size).toBe(1);

    t.runAll();
    await flush();
    expect(t.clients).toHaveLength(2);
    expect(t.clients[1].queries).toEqual(['LISTEN "job_opened"']);
    expect(t.notifies()).toBe(1);
    await t.listener.stop();
  });

  it("LISTEN 语句失败：end 这条连接，ready reject，排一次重连", async () => {
    const t = setup((index) => index === 0);
    await expect(t.listener.ready).rejects.toThrow("permission denied");
    expect(t.clients[0].endCalls).toBe(1);
    expect(t.pending.size).toBe(1);
    await t.listener.stop();
  });

  it("stop 关掉当前连接，随后到的 end 不排重连", async () => {
    const t = setup();
    await t.listener.ready;
    await t.listener.stop();
    await flush();
    expect(t.clients[0].endCalls).toBe(1);
    expect(t.pending.size).toBe(0);
    expect(t.clients).toHaveLength(1);
  });

  it("stop 清掉已排的重连，之后断线也不再排重连", async () => {
    const t = setup();
    await t.listener.ready;
    t.clients[0].emit("error", new Error("terminating connection"));
    expect(t.pending.size).toBe(1);
    await t.listener.stop();
    expect(t.pending.size).toBe(0);
    t.clients[0].emit("end");
    expect(t.pending.size).toBe(0);
    expect(t.clients).toHaveLength(1);
  });
});
