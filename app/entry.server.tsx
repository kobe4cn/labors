import { PassThrough } from "node:stream";

import type { EntryContext, RouterContextProvider } from "react-router";
import { createReadableStreamFromReadable } from "@react-router/node";
import { ServerRouter, isRouteErrorResponse } from "react-router";
import { isbot } from "isbot";
import type { RenderToPipeableStreamOptions } from "react-dom/server";
import { renderToPipeableStream } from "react-dom/server";

import { assertExternalServices } from "./config/external-services";
import { startupEnv } from "./config/startup-env.server";
import { formatErrorForLog } from "./db/db-error-log";
import { isProduction } from "./env.server";

// #1352、#901：生产环境启动时就做配置校验，不通过直接拒绝启动——
// react-router-serve 加载 build 时这里抛错、进程以退出码 1 退出，而不是等
// 第一次请求才报错。校验是外部服务配置的统一判定（设了支付替身开关
// PAYMENT_GATEWAY 就拒绝；各服务的缺 key / 错 key 规则都收在那个函数里），
// 短信的 3 个必填项也在里面（#901 的校验并入，#1454）：缺任何一项拒绝。
// Web 核心配置（DATABASE_URL、SESSION_SECRET、APP_ORIGIN，#1711）也在同一
// 个判定里：web: true 才查，缺了或给了开发回退密钥、非纯 origin 同样启动
// 即失败。vite dev 的启动判定在 vite.config.ts（dev 下 entry.server 要到
// 第一次请求才加载）。
// 不保存跨请求状态、不开定时器。这是有意的启动校验，是 PROJECT.md
// 「判断生产环境只用 isProduction()（不在模块加载时读）」的例外：目的不是
// 缓存环境判断，而是让进程在加载时就失败。
if (isProduction()) {
  assertExternalServices({ production: true, web: true, env: startupEnv() });
}

export const streamTimeout = 5_000;

// #257：框架捕获的服务端错误默认整只 console.error，DrizzleQueryError 的
// message / stack 自带查询参数（手机号等个人信息），先经 formatErrorForLog
// 脱敏再打。行为对齐默认实现：请求被中断不打；路由错误响应先解出内部错误
// （ErrorResponse 的 error 字段不在公开类型里，用 in 收窄后取）。
export function handleError(
  error: unknown,
  { request }: { request: Request },
): void {
  if (request.signal.aborted) {
    return;
  }
  let toLog: unknown = error;
  if (isRouteErrorResponse(error) && "error" in error && error.error) {
    toLog = error.error;
  }
  console.error(formatErrorForLog(toLog));
}

export default function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  routerContext: EntryContext,
  loadContext: RouterContextProvider,
) {
  // https://httpwg.org/specs/rfc9110.html#HEAD
  if (request.method.toUpperCase() === "HEAD") {
    return new Response(null, {
      status: responseStatusCode,
      headers: responseHeaders,
    });
  }

  return new Promise((resolve, reject) => {
    let shellRendered = false;
    let userAgent = request.headers.get("user-agent");

    // Ensure requests from bots and SPA Mode renders wait for all content to load before responding
    // https://react.dev/reference/react-dom/server/renderToPipeableStream#waiting-for-all-content-to-load-for-crawlers-and-static-generation
    let readyOption: keyof RenderToPipeableStreamOptions =
      (userAgent && isbot(userAgent)) || routerContext.isSpaMode
        ? "onAllReady"
        : "onShellReady";

    // Abort the rendering stream after the `streamTimeout` so it has time to
    // flush down the rejected boundaries
    let timeoutId: ReturnType<typeof setTimeout> | undefined = setTimeout(
      () => abort(),
      streamTimeout + 1000,
    );

    const { pipe, abort } = renderToPipeableStream(
      <ServerRouter context={routerContext} url={request.url} />,
      {
        [readyOption]() {
          shellRendered = true;
          const body = new PassThrough({
            final(callback) {
              // Clear the timeout to prevent retaining the closure and memory leak
              clearTimeout(timeoutId);
              timeoutId = undefined;
              callback();
            },
          });
          const stream = createReadableStreamFromReadable(body);

          responseHeaders.set("Content-Type", "text/html");

          pipe(body);

          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: responseStatusCode,
            }),
          );
        },
        onShellError(error: unknown) {
          reject(error);
        },
        onError(error: unknown) {
          responseStatusCode = 500;
          // Log streaming rendering errors from inside the shell.  Don't log
          // errors encountered during initial shell rendering since they'll
          // reject and get logged in handleDocumentRequest.
          if (shellRendered) {
            // 同 handleError：数据库错误的 message/stack 带查询参数，先脱敏。
            console.error(formatErrorForLog(error));
          }
        },
      },
    );
  });
}
