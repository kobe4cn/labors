import { formatErrorForLog } from "./db/db-error-log";

/**
 * 到期规则的定时调度器核心（#559，父票 #511）。
 *
 * 只负责四件事：按固定间隔调用 advance；外部信号 trigger() 立即开一轮、
 * 连续多次合并成一次补跑（#1107）；同一进程内不重入（上一轮没结束就跳过
 * 这次 tick，不排队不叠加，任何时候最多一轮在跑）；单轮失败只记一条经
 * formatErrorForLog 脱敏的日志，不影响后续轮次。跑在哪个进程、怎么接信号
 * 由调用方决定：#560 的独立调度进程 import 本模块保持常驻；Web 进程按项目
 * 约定（多实例部署）不启动任何定时器，也不引用本模块。
 *
 * import 时零副作用（不注册定时器）；intervalMs <= 0 时 start() 即关闭
 * 开关。setInterval 不调 .unref()——独立调度进程靠这个定时器保持事件
 * 循环不退出（#560）。
 */
export interface AdvanceScheduler {
  /** 启动定时器；intervalMs <= 0 时什么都不做。重复调用不新建第二个 interval。 */
  start(): void;
  /**
   * 外部信号（如「有新 Job」的推送通知，#1107）要求立即推进时调用：空闲时
   * 立即开一轮；已有轮次在跑时只记一个 pending，本轮结束后补跑恰好一轮，
   * 期间来多少次都合并。stop() 之后调用是空操作。
   */
  trigger(): void;
  /** 停止定时器，并等当前在飞的那一轮（含 trigger 的补跑）结束（那一轮出错也 resolve，不 reject）。 */
  stop(): Promise<void>;
  /** 定时器已启动且未被 stop() 停掉。 */
  isRunning(): boolean;
}

export function createAdvanceScheduler(opts: {
  advance: () => Promise<void>;
  intervalMs: number;
  log?: (line: string) => void;
}): AdvanceScheduler {
  const log = opts.log ?? ((line: string) => console.error(line));
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight: Promise<void> | undefined;
  /** 有轮次在跑时来了 trigger：本轮结束后补跑一轮，连续多次只记一次。 */
  let pending = false;
  /** stop() 是终态：之后 trigger 不再开轮，pending 也不再补跑。 */
  let stopped = false;

  async function runRound(): Promise<void> {
    try {
      await opts.advance();
    } catch (error) {
      try {
        log(`[advance] 定时推进失败：${formatErrorForLog(error)}`);
      } catch {
        // 日志通道自身抛错也不能让这轮变成 unhandled rejection 拖垮进程。
      }
    }
  }

  function startRound(): void {
    // 清空 inFlight 必须晚于赋值：advance 同步抛错时 runRound 会同步跑完，
    // 若在 runRound 内部 finally 清空，随后的赋值会把已结束的 promise 写回
    // inFlight，调度器从此永久跳过。.finally 回调总在微任务里执行，晚于赋值。
    // runRound 自身已兜住所有异常，.finally 返回的 promise 不会 reject。
    inFlight = runRound().finally(() => {
      inFlight = undefined;
      // 补跑只能在这里发起：此刻本条的 finally 已把 inFlight 清空；若在
      // startRound 的同步段里补跑，会把还没清掉的上一条 promise 覆盖掉，
      // 两轮并发。stop 已置位就不再补跑。
      if (pending && !stopped) {
        pending = false;
        startRound();
      }
    });
  }

  function tick(): void {
    if (inFlight !== undefined) return;
    startRound();
  }

  return {
    start() {
      if (timer !== undefined || opts.intervalMs <= 0) return;
      timer = setInterval(tick, opts.intervalMs);
    },
    trigger() {
      if (stopped) return;
      if (inFlight !== undefined) {
        pending = true;
        return;
      }
      startRound();
    },
    async stop() {
      stopped = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      // 循环等到在飞清空：stop 之前置上的 pending 不补跑（stopped 已挡），
      // 但 stop 之前已经补跑出去的那一轮要等它结束。inFlight 的构造已兜住
      // 所有异常，这里再 catch 一次保证 stop 永不 reject。
      while (inFlight !== undefined) {
        await inFlight.catch(() => {});
      }
    },
    isRunning() {
      return timer !== undefined;
    },
  };
}
