// 表单提交的网络中断处理（#3082，R6 IDV-012）：clientAction 里调
// withNetworkError(serverAction)，浏览器 fetch 因断网抛 TypeError 时把
// 中断转成 { networkError: true } 结果留在原页面（已填字段与已选文件
// 保留），路由的 shouldRevalidate 对该结果返回 false（中断还在时重跑
// loader 的 .data GET 也会失败，整页就跳 500 了）。服务端的正常返回——
// 包括 403 throw 与 redirect 以 Response 抛出的情况——原样抛出，服务端
// 行为不变。只认 TypeError 不认 message：Chromium / Firefox / Safari
// 的失败文案各不相同。纯函数、无依赖，路由组件与单测直接用。
export function isNetworkError(error: unknown): boolean {
  return error instanceof TypeError;
}

/** run 成功原样返回；网络中断转成 { networkError: true }；其余原样抛出。 */
export async function withNetworkError<T>(
  run: () => Promise<T>,
): Promise<T | { networkError: true }> {
  try {
    return await run();
  } catch (error) {
    if (isNetworkError(error)) {
      return { networkError: true };
    }
    throw error;
  }
}

/**
 * actionResult 是不是 withNetworkError 转出的中断结果。路由的
 * shouldRevalidate 用它：中断结果返回 false，不重跑 loader。actionResult
 * 运行时可能是任意值（undefined、""、校验错误对象），用 in 收窄、不做断言。
 */
export function isNetworkErrorResult(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "networkError" in result &&
    result.networkError === true
  );
}
