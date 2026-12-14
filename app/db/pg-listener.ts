import { Client } from "pg";

/**
 * PostgreSQL LISTEN 的通用监听器（#1167）：独立的一条连接（不是从业务
 * 连接池里借），收到 NOTIFY 就调 onNotify 发变化信号。调度进程用它把
 * 「Job 进入可抢」的 NOTIFY 变成立即推进（发布后秒级推送）；#1108 的
 * Web 端 SSE 要的也是同一件事，所以本模块不认识任何调度器概念——只
 * 报告「收到通知 / 断线重连成功」两种信号，业务反应由调用方决定。
 *
 * 连接会断（数据库重启、空闲回收、pg_terminate_backend），所以：
 * - error / end 都挂监听（被服务端断开先出 error 再出 end，不挂 error
 *   就是未处理事件、整个进程直接退出，参考 #373 / #210），用标志去重，
 *   断开只排一次重连；断开的 Client 不能复用，重连 new 一个新的。
 * - 断开（含只发 error 不发 end）或 LISTEN 失败时主动 end 旧连接再排
 *   重连：不关的话旧连接可能还活着，重连后叠出两条监听，一条 NOTIFY
 *   触发两次。
 * - 重连只用 setTimeout 退避（连接失败走同一个退避），不用 setInterval
 *   （PROJECT.md「安全与部署 → 推送连接」）。
 * - 重连成功、LISTEN 完成后补发一次 onNotify：断开期间漏掉的 NOTIFY
 *   由这次补跑兜底（首次连接成功不补，那时没有「漏掉」可言）。
 * - 日志只写 channel 名与 error.code / error.message：连接串含密码，
 *   不能进日志，也不打整个错误对象。
 *
 * 进程退出前要调 stop()（调度进程在 createShutdown 里先停监听再停
 * 调度器），清掉退避定时器、关连接；stop 之后不再重连。
 */

/** 默认重连退避（毫秒）：断线后先等这么久再试，连接失败同款。 */
const DEFAULT_RETRY_MS = 5_000;
/** 与业务连接池同款（app/db/repository.server.ts 的 createServerPool）。 */
const CONNECT_TIMEOUT_MS = 5_000;

export interface PgListener {
  /**
   * 首次 LISTEN 完成时 resolve——调用方在此之前发布的 NOTIFY 收不到，
   * 要等 ready 再发（测试与调度进程启动检查都用它）；首次连接失败时
   * reject。之后的断线重连不再影响它（调用方靠 onNotify 补跑）。
   */
  ready: Promise<void>;
  /** 停止监听：清退避定时器、关当前连接，之后不再重连。可重复调用。 */
  stop(): Promise<void>;
}

/** 监听器用到的那部分 pg Client（测试注入假 Client 用）。 */
export interface ListenerClient {
  connect(): Promise<unknown>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "end" | "notification", listener: () => void): unknown;
}

/** 退避定时器（测试注入，断言「没有挂起的重连」不靠真实等待）。 */
export interface ListenerTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const defaultTimers: ListenerTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createPgListener(opts: {
  connectionString: string;
  /** LISTEN 的 channel 名（标识符加引号后下发，引号会被转义）。 */
  channel: string;
  onNotify: () => void;
  log?: (line: string) => void;
  /** 断线（或连接失败）后的重连退避，毫秒，默认 5000。 */
  retryMs?: number;
  /** 测试注入：造连接，默认 new pg.Client。 */
  createClient?: (config: {
    connectionString: string;
    connectionTimeoutMillis: number;
  }) => ListenerClient;
  /** 测试注入：退避定时器，默认全局 setTimeout / clearTimeout。 */
  timers?: ListenerTimers;
}): PgListener {
  const log = opts.log ?? ((line: string) => console.error(line));
  const retryMs = opts.retryMs ?? DEFAULT_RETRY_MS;
  const createClient = opts.createClient ?? ((config) => new Client(config));
  const timers = opts.timers ?? defaultTimers;
  let stopped = false;
  let connectedOnce = false;
  /** 当前这条连接；断开或 stop 后清空。断开的 Client 不复用。 */
  let client: ListenerClient | undefined;
  let reconnectTimer: unknown;

  let readyResolve!: () => void;
  let readyReject!: (reason: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  function clearReconnectTimer(): void {
    if (reconnectTimer !== undefined) {
      timers.clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  }

  /** 断线（或连接失败）后排一次重连：error 与 end 都会来，只排一次。 */
  function scheduleReconnect(): void {
    if (stopped || reconnectTimer !== undefined) return;
    reconnectTimer = timers.setTimeout(() => {
      reconnectTimer = undefined;
      void openConnection();
    }, retryMs);
  }

  /** error 的 message 里可能带原因细节，code 是稳定的错误码；都不含
   * 连接串。缺 code 时不拼「unknown」，不断言原因（写法同 #210/#257）。 */
  function logLoss(what: string, error: unknown): void {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    const suffix =
      typeof code === "string" && code !== "" ? `（code: ${code}）` : "";
    const message = error instanceof Error ? error.message : String(error);
    log(`[pg-listen] ${opts.channel} ${what}：${message}${suffix}`);
  }

  /** 分发一次信号：onNotify 是调用方的业务反应（如触发一轮推进），
   * 抛错不能变成未处理异常拖垮常驻进程（同单轮失败不拖垮的约定），
   * 记一条日志继续。 */
  function dispatch(): void {
    try {
      opts.onNotify();
    } catch (error) {
      logLoss("onNotify 调用抛错", error);
    }
  }

  async function openConnection(): Promise<void> {
    if (stopped) return;
    const next = createClient({
      connectionString: opts.connectionString,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    });
    client = next;
    // 本次连接最多排一次重连：被 pg_terminate_backend 断开时先出 error
    // （57P01）再出 end，两个都到也不重复排。正常 stop() 也会走到 end，
    // 靠 stopped 挡住。断开时主动 end 旧连接：只发 error 不发 end 的
    // 情况下它可能还活着，不关就会和重连的新连接叠成两条监听。
    let reconnectScheduled = false;
    const markLost = (): void => {
      if (client === next) client = undefined;
      if (reconnectScheduled || stopped) return;
      reconnectScheduled = true;
      next.end().catch(() => {});
      scheduleReconnect();
    };
    let listened = false;
    next.on("error", (error: Error) => {
      markLost();
      // 建连阶段的失败由下面的 catch 统一记日志（connect() 会同时 reject
      // 并发 error 事件，这里再记就是双份）；运行中断开没有人在 await，
      // 只能靠这里记。
      if (listened) logLoss("连接出错，稍后重连", error);
    });
    next.on("end", markLost);
    next.on("notification", () => {
      // 信号不带 payload：本监听器只报「有变化」，业务数据由调用方查库。
      dispatch();
    });

    try {
      await next.connect();
      if (stopped) {
        await next.end().catch(() => {});
        return;
      }
      // channel 是标识符：加引号并转义内部引号后再下发。
      await next.query(`LISTEN "${opts.channel.replace(/"/g, '""')}"`);
      listened = true;
    } catch (error) {
      markLost();
      if (!stopped) {
        logLoss("连接失败，稍后重试", error);
      }
      // 首次连接失败要让启动检查（await ready）立刻失败，配置错了就
      // 以非 0 退出，不常驻空转（写法同 scheduler-cli 的连库检查）。
      if (!connectedOnce) readyReject(error);
      return;
    }
    if (stopped) {
      await next.end().catch(() => {});
      return;
    }
    if (!connectedOnce) {
      connectedOnce = true;
      readyResolve();
      return;
    }
    // 重连成功：补发一次信号，断开期间漏掉的 NOTIFY 由调用方的补跑兜底。
    log(`[pg-listen] ${opts.channel} 断线重连成功，补发一次变化信号`);
    dispatch();
  }

  void openConnection();

  return {
    ready,
    async stop(): Promise<void> {
      stopped = true;
      clearReconnectTimer();
      const current = client;
      client = undefined;
      if (current !== undefined) {
        await current.end().catch(() => {});
      }
      // 还没连上就 stop：把 ready 了结掉，别让 await ready 挂死
      //（已 resolve / reject 过的 promise 再调是无操作）。
      readyResolve();
    },
  };
}
