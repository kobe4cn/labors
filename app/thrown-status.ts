// 路由 action 的 catch 里判断「已经带着 HTTP 状态的错误」（#2179 抽出）。
// 两种形状：本 action 或命令层抛出的 Response（302 / 403），以及 data()
// 生成的 DataWithResponseInit（400 / 403 / 404 / 409）。状态已定好；是否
// 原样抛出、还是转成留在本页的提示，由各路由的 catch 决定。
// 首次写在 requester.organizations.$orgId.payment-method（#1923）。

/** Response 或 data() 生成的 DataWithResponseInit 返回 true；其他值 false。 */
export function isErrorResponse(error: unknown): boolean {
  return (
    error instanceof Response ||
    (typeof error === "object" &&
      error !== null &&
      "type" in error &&
      error.type === "DataWithResponseInit")
  );
}

/** 命令层 data() 抛出的 HTTP 状态；Response 或普通错误不是这个形状，undefined。 */
export function thrownDataStatus(error: unknown): number | undefined {
  if (
    isErrorResponse(error) &&
    !(error instanceof Response) &&
    typeof error === "object" &&
    error !== null &&
    "init" in error
  ) {
    const init = error.init;
    if (typeof init === "object" && init !== null && "status" in init) {
      return typeof init.status === "number" ? init.status : undefined;
    }
  }
  return undefined;
}
