import { STATUS_CODES } from "node:http";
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
import type { Lang } from "./i18n";
import { getLang } from "./i18n/lang.server";

// #1352、#901：生产环境启动时就做配置校验，不通过直接拒绝启动——
// Web 入口（app/web-server-cli.ts，#3987 前是 react-router-serve）加载
// build 时这里抛错、进程以退出码 1 退出，而不是等第一次请求才报错。校验
// 是外部服务配置的统一判定（设了支付替身开关 PAYMENT_GATEWAY 就拒绝；
// 各服务的缺 key / 错 key 规则都收在那个函数里），短信的 3 个必填项也在
// 里面（#901 的校验并入，#1454）：缺任何一项拒绝。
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

// #3304、#3665：langForFrameworkError 补写 lang（403 另把 statusText 改成
// Forbidden）后抛回给框架重渲染的错误标记。框架接住它后立刻二次渲染（见下），
// 不是需要留痕的服务端错误，handleError 对它不打日志。不可枚举：混进
// hydration 数据序列化时会漏掉非枚举属性。
const LOCALIZED_FRAMEWORK_ERROR = "localizedFrameworkError";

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
  if (
    (error as Record<string, unknown> | null)?.[LOCALIZED_FRAMEWORK_ERROR] ===
    true
  ) {
    return;
  }
  let toLog: unknown = error;
  if (isRouteErrorResponse(error) && "error" in error && error.error) {
    toLog = error.error;
  }
  console.error(formatErrorForLog(toLog));
}

// 框架对「已有路由没有 action」的写请求自己生成 405 ErrorResponse（不走
// not-found 的 action，#3304 / PERM-055）：它的 data 是内部 Error 转成的
// 字符串，不带 lang，错误页语言只能回落英文。#3665：requireRole /
// requireOperator 在 action 里抛的 403（data(null, { status: 403 })）同样
// 不带 lang——action 出错时 root loader 不跑，root 的 Layout /
// ErrorBoundary 读不到 loader 下发的语言（issue 220），中文用户看到英文
// 403 页。这里在渲染前给这两类错误补上 data.lang：只补 403 / 405 且
// data.lang 缺失的错误，不动别的状态码、不改写错误内容；getLang 连库读
// 用户偏好（会话 → users.lang，否则 lang cookie），失败（数据库不可用等）
// 回落英文——错误页不能因为取不到语言就变成 5xx。
//
// 403 另把 statusText 改成 Forbidden：data() 没带 statusText 时框架填的
// 默认值是 "Internal Server Error"（与状态码无关，dataWithResponseInit
// 转 ErrorResponse 的固定兜底），错误对象与错误页响应的状态行不该带着与
// 403 无关的原因短语。
//
// 补写完必须把错误抛回给框架，不能只改完就渲染（#3304）：hydration 用的
// 数据在框架调 handleRequest 之前就已按 errors 的当时内容定稿（turbo-stream
// 的 ReadableStream 在构造时同步编码整个 state），这里改 data 只救得了
// SSR——服务端渲染出中文页，客户端 hydration 按补写前的错误数据重渲染，
// 整页翻转回英文。抛出后框架走 handleDocumentRequest 的重渲染路径：重建
// entryContext 并按补写后的 errors 重新编码 state，SSR 与客户端拿到一致的
// lang；getStaticContextFromError 保住 statusCode（仍 403 / 405）并把错误
// 放回 root 边界，页面与状态码都不变。二次调用里 data.lang 已在，直接渲染，
// 不会循环。not-found 的 action 抛的 405 自带 lang，不走这条路径。
export async function langForFrameworkError(
  request: Request,
  routerContext: EntryContext,
): Promise<void> {
  const errors = routerContext.staticHandlerContext.errors;
  const missing = Object.values(errors ?? {}).filter(
    (error) =>
      isRouteErrorResponse(error) &&
      (error.status === 403 || error.status === 405) &&
      (error.data as { lang?: unknown } | undefined)?.lang === undefined,
  );
  if (missing.length === 0) {
    return;
  }
  let lang: Lang = "en";
  try {
    lang = await getLang(request);
  } catch {
    lang = "en";
  }
  for (const error of missing) {
    if (error.status === 405) {
      // 405 的 data 是内部 Error 转成的字符串，错误页只读 lang，直接覆盖。
      error.data = { lang };
    } else {
      // 403 的 data 是 data(null, { status: 403 }) 的 null；是对象时展开
      // 保留，路由将来在 data 里带别的字段时不会被抹掉。字符串等非对象
      // （thrown Response 的正文）不展开，免得拆成按下标的字符字段。
      const base =
        typeof error.data === "object" && error.data !== null ? error.data : {};
      error.data = { ...base, lang };
      error.statusText = "Forbidden";
    }
  }
  Object.defineProperty(missing[0], LOCALIZED_FRAMEWORK_ERROR, { value: true });
  throw missing[0];
}

export default async function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  routerContext: EntryContext,
  loadContext: RouterContextProvider,
) {
  // #3665：文档响应的状态行显式带上标准原因短语（STATUS_CODES[403] 即
  // "Forbidden"）。不写 statusText 时生产与 dev 上线不一致：生产
  // （@react-router/express）把 res.statusMessage 设成 Response.statusText
  // （""）后由 Node 隐式写默认短语，dev（node-fetch-server）writeHead 时
  // 原样写 ""。显式化后两边一致；langForFrameworkError 给 403 错误对象
  // 改写的 statusText 也与之对齐。
  // https://httpwg.org/specs/rfc9110.html#HEAD
  if (request.method.toUpperCase() === "HEAD") {
    return new Response(null, {
      status: responseStatusCode,
      statusText: STATUS_CODES[responseStatusCode] ?? "",
      headers: responseHeaders,
    });
  }

  // 可能抛出补写完 lang 的 405，让框架重建 hydration 数据后二次渲染（#3304）。
  await langForFrameworkError(request, routerContext);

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
              statusText: STATUS_CODES[responseStatusCode] ?? "",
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
