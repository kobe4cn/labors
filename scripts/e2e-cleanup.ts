// e2e 运行器的中断清理原语（#230，#195 2b）：e2e/run.ts 顶层直接执行
// main()，测试没法 import 它，可测的逻辑放本文件（和 scripts/e2e-guard.ts
// 同样的理由），由 run.ts 使用、由 scripts/e2e-cleanup.test.ts 直接测。
//
// - once：把「开始清理」收敛成同一个 Promise。Ctrl-C 时 serve、playwright
//   子进程和编排进程在同一个进程组，runInherit 会返回非 0，main 的 finally
//   和信号处理器可能同时开始清理，靠它保证清理只真正执行一次。
// - createSignalHandler：第一次收到信号先跑完清理再退出（SIGINT 130、
//   SIGTERM 143，即 128 + 信号编号）；清理期间再收到信号直接 exit(1) 强退
//   （DROP 可能没跑完，会留下残留，README 里写明了这一点）。清理失败也不
//   能挂着进程，照样退出。

/**
 * 记住第一次调用返回的 Promise，之后的每次调用都返回它：fn 只在第一次
 * 被执行。main 的 finally 和信号处理器共用同一个清理入口时，靠它保证
 * 停服务、DROP 临时库这些动作不重复执行。
 */
export function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let memoized: Promise<T> | undefined;
  return () => {
    memoized ??= fn();
    return memoized;
  };
}

/**
 * 造一个信号处理器：第一次收到信号时 await cleanup 再以 128 + 信号编号
 * 退出（SIGINT → 130，SIGTERM → 143）；cleanup 完成前不退出（否则 DROP
 * 临时库不会执行）；期间再收到信号立即 exit(1) 强退。cleanup 抛错也要
 * 退出，不能让进程挂着。exit 通过参数注入，测试里用记录函数代替
 * process.exit。
 */
export function createSignalHandler(
  cleanup: () => Promise<unknown>,
  exit: (code: number) => void,
): (signal: NodeJS.Signals) => void {
  let interrupted = false;
  let exited = false;
  // 第二次信号已经 exit(1) 强退后，第一次信号挂着的 cleanup 链完成时不再
  // exit 第二次（真实 process.exit 下无害，但保证行为就是「只退一次」）。
  const exitOnce = (code: number) => {
    if (!exited) {
      exited = true;
      exit(code);
    }
  };
  return (signal) => {
    if (interrupted) {
      exitOnce(1);
      return;
    }
    interrupted = true;
    const code = signal === "SIGTERM" ? 143 : 130;
    void cleanup().then(
      () => exitOnce(code),
      () => exitOnce(code),
    );
  };
}
