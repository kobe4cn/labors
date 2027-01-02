import { JOB_OPENED_CHANNEL } from "../db/job-events";
import {
  createPgListener,
  type ListenerTimers,
  type PgListener,
} from "../db/pg-listener";
import { getDatabaseUrl } from "../db/repository.server";
import { isProduction } from "../env.server";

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
 * - 每个用户最多 MAX_CONNECTIONS_PER_USER 条（#2193）：浏览器走 HTTP/1.1
 *   时同一域名只有约 6 条连接，开太多标签页会卡住普通页面跳转；超了关
 *   最旧的一条（Set 的插入顺序就是新旧顺序）。被关的那条先收到
 *   EVICTED_RETRY_FRAME 再关流（#2251）：浏览器隔 60 秒才重连，同时开 4 个
 *   以上可见窗口时不会互相挤来挤去高频轮转。retry 帧只在挤掉时写，abort /
 *   cancel / 写入出错 / 退出走的 close 不写。不用定时器延迟关流：enqueue
 *   后立刻 close，ReadableStream 会把已入队的帧送完。
 * - 实例退出（SIGTERM / SIGINT）时主动关掉所有 SSE 流和 LISTEN（#2193）：
 *   生产入口（app/web-server-cli.ts，#3987 前是 react-router-serve）收到
 *   信号只 server.close()，开着的 SSE 不断它就一直等到被强杀。退出处理在
 *   第一次建 LISTEN 时注册一次，不按连接注册。
 *
 * 单例挂在 globalThis 上（开发模式热更新会重新执行模块，挂在模块顶层会
 * 重复建 LISTEN），路由层经 getJobListHub() 取用。
 */

/** NOTIFY 到来时发给每条连接的完整一帧：只有变化信号，没有任何业务数据。 */
export const CHANGE_FRAME = "data: changed\n\n";
/** 连接建立时立即写的注释帧（#2193）：不带业务数据、不触发 EventSource
 * 事件，只为让开发服务器和中间层马上发出响应头——否则要等第一帧心跳。 */
export const CONNECTED_FRAME = ": connected\n\n";
/** 心跳用注释帧：不触发 EventSource 的事件，只防中间层掐空闲连接。 */
export const HEARTBEAT_FRAME = ": heartbeat\n\n";
/** 心跳间隔（毫秒）。 */
export const HEARTBEAT_MS = 25_000;
/** 每个用户同时登记的 SSE 连接上限（#1108 有写权限的人的评论定的 3）。 */
export const MAX_CONNECTIONS_PER_USER = 3;
/** 挤掉最旧连接时关流前写的一帧（#2251）：SSE 协议的 retry 字段，不带业务
 * 数据，让被挤掉的 EventSource 隔 60 秒再重连。这个值会留在该 EventSource
 * 实例上，它之后的普通断线也按 60 秒重连。 */
export const EVICTED_RETRY_FRAME = "retry: 60000\n\n";

/** hub 用到的那部分定时器（与 pg-listener 的 ListenerTimers 同一契约）。 */
export type HubTimers = ListenerTimers;

/**
 * 可注入的 LISTEN 工厂（测试用假的；生产经 createPgListener 连真库）。
 * onNotify 由 hub 给出（接到 broadcast），工厂只管建连接；log 是 hub 的
 * 日志出口，首连失败的那条日志由监听器经它记（hub 不再另记，免得双份）。
 */
export type CreatePgListener = (opts: {
  onNotify: () => void;
  log: (line: string) => void;
}) => PgListener;

/** 可注入的退出信号注册：handler 在实例退出时被调用（至多一次生效）。 */
export type OnExit = (handler: () => void) => void;

/**
 * 只在生产注册（调用时读 isProduction()）：生产里 Web 入口
 * （app/web-server-cli.ts，#3987 前是 react-router-serve）已经自己接管了
 * SIGTERM / SIGINT（收到就 server.close()），多挂一个监听不改变退出行为，
 * 只是先把 SSE 和 LISTEN 关掉。开发（npm run dev）下 vite 只处理
 * SIGTERM、没人处理 SIGINT：一旦挂上监听，Node 就不再按默认行为在 Ctrl-C
 * 时退出，第一次 Ctrl-C 只关了 SSE，开发服务器还占着端口。所以非生产什么
 * 都不注册，交给默认信号行为或 vite。
 */
const defaultOnExit: OnExit = (handler) => {
  if (!isProduction()) return;
  process.once("SIGTERM", handler);
  process.once("SIGINT", handler);
};

function defaultCreateListener(opts: {
  onNotify: () => void;
  log: (line: string) => void;
}): PgListener {
  return createPgListener({
    connectionString: getDatabaseUrl(),
    channel: JOB_OPENED_CHANNEL,
    onNotify: opts.onNotify,
    log: opts.log,
  });
}

export interface JobListHub {
  /**
   * 登记一条 SSE 连接并返回它的流：先写一帧 CONNECTED_FRAME；signal
   * abort、流被下游 cancel、写入出错、被同一用户的新连接挤掉或实例退出
   * 时关流、删登记、清心跳定时器。
   */
  connect(userId: string, signal: AbortSignal): ReadableStream<Uint8Array>;
  /** 本实例当前登记的连接数（测试断言清理用）；给 userId 时只数这个用户的。 */
  connectionCount(userId?: string): number;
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
    /** 测试注入：退出信号注册，默认 SIGTERM / SIGINT 各 process.once。 */
    onExit?: OnExit;
    /** 测试注入：心跳定时器，默认全局 setTimeout / clearTimeout。 */
    timers?: HubTimers;
    /** 日志（LISTEN 首连失败等），默认 console.error。 */
    log?: (line: string) => void;
  } = {},
): JobListHub {
  const log = opts.log ?? ((line: string) => console.error(line));
  const timers = opts.timers ?? defaultTimers;
  const createListener = opts.createListener ?? defaultCreateListener;
  const onExit = opts.onExit ?? defaultOnExit;
  const encoder = new TextEncoder();
  /** 本实例登记的连接：userId → 该用户的连接集合。 */
  const byUser = new Map<string, Set<HubConnection>>();
  let listener: PgListener | undefined;
  let exiting = false;

  /** 第一条连接才建 LISTEN，同时注册一次退出处理。ready 首连失败会
   * reject，不接住就是未处理的 rejection、整个进程退出——这里只接住：
   * 失败原因监听器已经经 log 记过一条（不再记第二条），SSE 连接照常保持
   * （登记不是事实来源）。之后的断线重连由 createPgListener 自己退避，
   * 重连成功它会再调一次 onNotify，即给所有连接补发一次变化信号。 */
  function ensureListener(): void {
    if (listener !== undefined) return;
    listener = createListener({ onNotify: () => broadcast(), log });
    listener.ready.catch(() => {});
    onExit(shutdown);
  }

  /** 退出处理：关掉所有 SSE 流、停掉 LISTEN。SIGTERM 与 SIGINT 各注册了
   * 一次，两个都来也只做一次。 */
  function shutdown(): void {
    if (exiting) return;
    exiting = true;
    for (const connections of [...byUser.values()]) {
      for (const connection of [...connections]) close(connection);
    }
    listener?.stop().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      log(`[job-list-events] 退出时停止 LISTEN 出错：${message}`);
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

  /** 幂等清理：关流、删登记、清心跳定时器。abort / cancel / 写入出错 /
   * 被挤掉 / 退出共用。流已被 cancel 或出错时 controller.close() 会抛错，
   * 兜住即可（流本来就结束了）。 */
  function close(connection: HubConnection): void {
    if (connection.closed) return;
    connection.closed = true;
    connection.detach();
    try {
      connection.controller.close();
    } catch {
      // 流已结束（下游 cancel / 写入出错），无需再关。
    }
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
    // 退出中不再接新连接：给一条立刻结束的流，浏览器自动重连到别的实例。
    if (exiting) {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
    }
    ensureListener();
    evictOldest(userId);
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
        controller.enqueue(encoder.encode(CONNECTED_FRAME));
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

  /** 新连接登记前：这个用户已满 MAX_CONNECTIONS_PER_USER 条就关最早登记
   * 的（Set 按插入顺序迭代），只动这个用户的连接；关之前先写 retry 帧。 */
  function evictOldest(userId: string): void {
    const connections = byUser.get(userId);
    if (connections === undefined) return;
    while (connections.size >= MAX_CONNECTIONS_PER_USER) {
      const oldest = connections.values().next().value;
      if (oldest === undefined) return;
      // 写失败时 write 已经调过 close，这里再调一次也无害（幂等）。
      write(oldest, EVICTED_RETRY_FRAME);
      close(oldest);
    }
  }

  function connectionCount(userId?: string): number {
    if (userId !== undefined) return byUser.get(userId)?.size ?? 0;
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
