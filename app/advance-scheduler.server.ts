import { formatErrorForLog } from "./db/db-error-log";

/**
 * 到期规则的定时调度器核心（#559，父票 #511）。
 *
 * 只负责三件事：按固定间隔调用 advance；同一进程内不重入（上一轮没结束
 * 就跳过这次 tick，不排队不叠加）；单轮失败只记一条经 formatErrorForLog
 * 脱敏的日志，不影响后续轮次。跑在哪个进程、怎么接信号由调用方决定：
 * #560 的独立调度进程 import 本模块保持常驻；Web 进程按项目约定（多实例
 * 部署）不启动任何定时器，也不引用本模块。
 *
 * import 时零副作用（不注册定时器）；intervalMs <= 0 时 start() 即关闭
 * 开关。setInterval 不调 .unref()——独立调度进程靠这个定时器保持事件
 * 循环不退出（#560）。
 */
export interface AdvanceScheduler {
  /** 启动定时器；intervalMs <= 0 时什么都不做。重复调用不新建第二个 interval。 */
  start(): void;
  /** 停止定时器，并等当前在飞的那一轮结束（那一轮出错也 resolve，不 reject）。 */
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

  function tick(): void {
    if (inFlight !== undefined) return;
    // 清空 inFlight 必须晚于赋值：advance 同步抛错时 runRound 会同步跑完，
    // 若在 runRound 内部 finally 清空，随后的赋值会把已结束的 promise 写回
    // inFlight，调度器从此永久跳过。.finally 回调总在微任务里执行，晚于赋值。
    // runRound 自身已兜住所有异常，.finally 返回的 promise 不会 reject。
    inFlight = runRound().finally(() => {
      inFlight = undefined;
    });
  }

  return {
    start() {
      if (timer !== undefined || opts.intervalMs <= 0) return;
      timer = setInterval(tick, opts.intervalMs);
    },
    async stop() {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      // inFlight 的构造已兜住所有异常，这里再 catch 一次保证 stop 永不 reject。
      await inFlight?.catch(() => {});
    },
    isRunning() {
      return timer !== undefined;
    },
  };
}
