import { JOB_OPENED_CHANNEL } from "../db/job-events";
import {
  createPgListener,
  type ListenerTimers,
  type PgListener,
} from "../db/pg-listener";
import { getDatabaseUrl } from "../db/repository.server";

/**
 * Worker 抢单列表实时更新的推送中枢（#2192，#1108 拆 2/5）：登记本实例
 * 当前开着的 SSE 连接，收到「Job 进入可抢」的 NOTIFY 就给每条连接发一条
 * 固定的变化信号。
 *
 * 边界（PROJECT.md「安全与部署 → 推送连接」，2026-12-13 人已决定，审查按
 * 阻断处理超出项）：
 * - 登记里只放连接句柄和 userId，不缓存 Category、Service Area、开放阶段
 *   等任何可见性条件，不在服务端按 Job 过滤——事件只是变化信号，不带
 *   Job id、价格、地址等业务数据，谁能看到什么仍由列表 loader 判断。
 * - 每个实例最多一条 LISTEN（createPgListener 自己的独立连接，不从业务
 *   连接池借），第一次 connect 时才建；模块加载时不开任何连接或定时器。
 * - 定时器只有两种：每条连接自己的心跳（连接关闭时 clear）和 LISTEN 的
 *   重连退避（在 createPgListener 里）。服务端不做防抖、不定期扫描登记。
 * - 登记不是事实来源：丢了不影响正确性，页面重连后重新加载数据就补齐，
 *   所以 LISTEN 失败 / 断开时 SSE 连接照常保持，只记一条日志。
 *
 * 单例挂在 globalThis 上（开发模式热更新会重新执行模块，挂在模块顶层会
 * 重复建 LISTEN），路由层经 getJobListHub() 取用。
 */

/** NOTIFY 到来时发给每条连接的完整一帧：只有变化信号，没有任何业务数据。 */
export const CHANGE_FRAME = "data: changed\n\n";
/** 心跳用注释帧：不触发 EventSource 的事件，只防中间层掐空闲连接。 */
export const HEARTBEAT_FRAME = ": heartbeat\n\n";
/** 心跳间隔（毫秒）。 */
export const HEARTBEAT_MS = 25_000;

/** hub 用到的那部分定时器（与 pg-listener 的 ListenerTimers 同一契约）。 */
export type HubTimers = ListenerTimers;

/** 可注入的 LISTEN 工厂（测试用假的；生产经 createPgListener 连真库）。 */
export type CreatePgListener = () => PgListener;

export interface JobListHub {
  /**
   * 登记一条 SSE 连接并返回它的流：signal abort、流被下游 cancel 或写入
   * 出错时删登记、清心跳定时器。不给流写初始帧——内容为空不是异常。
   */
  connect(userId: string, signal: AbortSignal): ReadableStream<Uint8Array>;
  /** 本实例当前登记的连接总数（测试断言清理用）。 */
  connectionCount(): number;
  /** 收到 NOTIFY（或 LISTEN 重连补发）时给每条已登记连接发一帧变化信号。 */
  broadcast(): void;
}

/** 一条已登记的连接：句柄（流 controller、心跳定时器）加身份（userId）。 */
interface HubConnection {
  userId: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
  heartbeat: unknown;
  closed: boolean;
  /** 摘掉挂在 request.signal 上的 abort 监听（三路清理共用）。 */
  detach: () => void;
}

const defaultTimers: HubTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createJobListHub(
  opts: {
    /** 测试注入：造 LISTEN 监听器；断言「N 条连接只建一条」数调用次数。 */
    createListener?: CreatePgListener;
    /** 测试注入：心跳定时器，默认全局 setTimeout / clearTimeout。 */
    timers?: HubTimers;
    /** 日志（LISTEN 首连失败等），默认 console.error。 */
    log?: (line: string) => void;
  } = {},
): JobListHub {
  const log = opts.log ?? ((line: string) => console.error(line));
  const timers = opts.timers ?? defaultTimers;
  const createListener = opts.createListener;
  const encoder = new TextEncoder();
  /** 本实例登记的连接：userId → 该用户的连接集合。 */
  const byUser = new Map<string, Set<HubConnection>>();
  let listener: PgListener | undefined;

  /** 同一种失败只用一种错误类型：照 pg-listener 的 logLoss 只拼 message
   * 与稳定错误码，不打整个错误对象（连接串含密码）。 */
  function logListenerLoss(error: unknown): void {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    const suffix =
      typeof code === "string" && code !== "" ? `（code: ${code}）` : "";
    const message = error instanceof Error ? error.message : String(error);
    log(
      `[job-list-events] LISTEN 连接失败，已开的 SSE 连接保持但收不到变化信号（重连由监听器自己退避）：${message}${suffix}`,
    );
  }

  /** 第一条连接才建 LISTEN；ready 首连失败会 reject，不接住就是未处理
   * 的 rejection、整个进程退出——SSE 连接照常保持（登记不是事实来源），
   * 只记日志。之后的断线重连由 createPgListener 自己退避，重连成功它会
   * 再调一次 onNotify（补上断开期间漏掉的信号）。 */
  function ensureListener(): void {
    if (listener !== undefined) return;
    listener = (createListener ?? defaultCreateListener)();
    listener.ready.catch(logListenerLoss);
  }

  function defaultCreateListener(): PgListener {
    return createPgListener({
      connectionString: getDatabaseUrl(),
      channel: JOB_OPENED_CHANNEL,
      onNotify: () => broadcast(),
      log,
    });
  }

  function register(connection: HubConnection): void {
    const connections = byUser.get(connection.userId);
    if (connections !== undefined) {
      connections.add(connection);
      return;
    }
    byUser.set(connection.userId, new Set([connection]));
  }

  function unregister(connection: HubConnection): void {
    const connections = byUser.get(connection.userId);
    if (connections === undefined) return;
    connections.delete(connection);
    if (connections.size === 0) byUser.delete(connection.userId);
  }

  /** 幂等清理：删登记、清心跳定时器。abort / cancel / 写入出错三路共用。 */
  function close(connection: HubConnection): void {
    if (connection.closed) return;
    connection.closed = true;
    connection.detach();
    if (connection.heartbeat !== undefined) {
      timers.clearTimeout(connection.heartbeat);
      connection.heartbeat = undefined;
    }
    unregister(connection);
  }

  /** 单帧写入；流已被 cancel / 关闭时 enqueue 抛错——这里兜住转成清理
   * （下游断开是常态，不记日志），不让它冒成未处理异常。 */
  function write(connection: HubConnection, frame: string): void {
    try {
      connection.controller.enqueue(encoder.encode(frame));
    } catch {
      close(connection);
    }
  }

  /** 心跳用一次性定时器到点重排（不是 setInterval）：句柄随连接清，
   * 连接关掉后不会再排下一轮。 */
  function scheduleHeartbeat(connection: HubConnection): void {
    connection.heartbeat = timers.setTimeout(() => {
      connection.heartbeat = undefined;
      write(connection, HEARTBEAT_FRAME);
      if (!connection.closed) scheduleHeartbeat(connection);
    }, HEARTBEAT_MS);
  }

  /** 给每条已登记连接发一帧变化信号。write 可能边写边删登记：遍历集合
   * 的副本，不边遍历边改。 */
  function broadcast(): void {
    for (const connections of [...byUser.values()]) {
      for (const connection of [...connections]) {
        write(connection, CHANGE_FRAME);
      }
    }
  }

  function connect(
    userId: string,
    signal: AbortSignal,
  ): ReadableStream<Uint8Array> {
    ensureListener();
    const connection: HubConnection = {
      userId,
      // start 在构造 ReadableStream 时同步执行，返回前必然已赋值。
      controller:
        undefined as unknown as ReadableStreamDefaultController<Uint8Array>,
      heartbeat: undefined,
      closed: false,
      detach: () => signal.removeEventListener("abort", onAbort),
    };
    register(connection);
    function onAbort() {
      close(connection);
    }
    signal.addEventListener("abort", onAbort, { once: true });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        connection.controller = controller;
        scheduleHeartbeat(connection);
      },
      cancel() {
        close(connection);
      },
    });
    // connect 时客户端已掐断（aborted 的 signal 不再补发 abort 事件）：
    // 当场清掉，不留孤儿登记。
    if (signal.aborted) onAbort();
    return stream;
  }

  function connectionCount(): number {
    let count = 0;
    for (const connections of byUser.values()) count += connections.size;
    return count;
  }

  return { connect, connectionCount, broadcast };
}

type HubGlobal = typeof globalThis & {
  __laborsJobListHub?: JobListHub;
};

/**
 * 进程级单例（挂在 globalThis 上：开发模式热更新不重复建 LISTEN）。
 * 只创建中枢对象，不开连接、不开定时器——LISTEN 在第一次 connect 才建。
 */
export function getJobListHub(): JobListHub {
  const hubGlobal = globalThis as HubGlobal;
  if (hubGlobal.__laborsJobListHub === undefined) {
    hubGlobal.__laborsJobListHub = createJobListHub();
  }
  return hubGlobal.__laborsJobListHub;
}
