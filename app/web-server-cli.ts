// Web 服务的自带入口（#3987，#3886 拆出来的 1/3）：起生产 Web 进程时替换
// @react-router/serve（npm run start，Dockerfile 的 CMD 经它启动）。Express
// 应用照 @react-router/serve 8.5.3 的 cli.js 搭——压缩、三处静态目录、morgan
// tiny 访问日志、最后交给 React Router 的请求处理——响应行为和它一致（拿
// 同一份构建逐项对照的断言在 scripts/smoke-prod.ts 的 [4/12]）。不同的只有
// 服务参数是显式的：keepAliveTimeout、headersTimeout、backlog 是下面三个
// 常量。以后升级 @react-router/serve 时要对比一次它的 cli.js，行为跟它走。
//
// 用法：node build/scheduler/web-server-cli.js ./build/server/index.js
// 监听地址读 PORT（没配用 3000）和 HOST（没配监听所有网卡），配错了报错
// 退出。收到 SIGTERM / SIGINT 时关掉 server、进程自己退出——
// app/realtime/job-list-events.server.ts 的 SSE 收尾依赖这一点。
// 信号得送到本进程才管用：生产镜像的 CMD 是 npm run start，npm 只把信号
// 转发给它的直接子进程（sh）；在 node:24-alpine 的镜像里能不能一路传到
// 本进程还没确认（见 #4023）。
//
// 多实例约束：没有跨请求状态、不开定时器，本地磁盘只读镜像里的静态产物。
// 被别的模块 import（测试，#3886 后续子票取常量）时不产生副作用：只有直接
// 运行才起服务。
import { realpathSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createRequestHandler } from "@react-router/express";
import compression from "compression";
import express, { type Express } from "express";
import morgan from "morgan";
import type { ServerBuild } from "react-router";

/**
 * keep-alive 空闲超时（毫秒）。Node 默认 5000：连接空闲约 6 秒就关（另加
 * keepAliveTimeoutBuffer 默认的 1 秒），比 ALB 的 idle_timeout（默认 60 秒）
 * 短得多——ALB 还留着这条连接准备复用，实例这边已经关了，复用的请求在
 * 连接阶段被重置（#3752 定位到的 keep-alive 窗口）。设得比 ALB 的
 * idle_timeout 长，让 ALB 先关。响应头跟着变成 Keep-Alive: timeout=75。
 * 只管两次请求之间的空闲，进行中的响应（SSE）不受影响。
 */
export const KEEP_ALIVE_TIMEOUT_MS = 75_000;

/**
 * 收完请求头的超时（毫秒）。必须大于 keepAliveTimeout（Node 的要求：否则
 * 空闲连接可能在 keep-alive 到期之前先被 headersTimeout 关掉）。
 */
export const HEADERS_TIMEOUT_MS = 80_000;

/**
 * listen 的 accept 队列长度。取 Node 的默认值 511——实测它远没有成为瓶颈，
 * 没有理由改：默认值下 200 个请求同时建连，accept 队列的采样峰值最高只有
 * 53，多数轮次是 0，离 511 很远（数据见 runbook「抢单高并发参数
 * （#3684）」）。写成常量是为了让这个值有一处明确的来源、可以连同
 * keepAliveTimeout 一起对照和调整，而不是藏在 Node 的默认值里。内核的
 * net.core.somaxconn 更小时取小的。
 */
export const SERVER_BACKLOG = 511;

/** PORT 没配（或配成空白）时用的端口。 */
const DEFAULT_PORT = 3000;

/**
 * PORT 只认十进制的数字字面量：无符号、无首尾空白、无科学计数、无十六
 * 进制，最多 5 位，范围另查。不靠 Number() 的宽松转换——它会放行
 * "0x10"、"1e3"、" 3000 "，非字符串也会被强转。
 */
const PORT_PATTERN = /^\d{1,5}$/;

/**
 * HOST 只认可见 ASCII（不含空白、控制字符、非 ASCII），是不是真有这个地址
 * 交给 listen 判断。不拦非 ASCII 的话，全角数字这类近形字符会被系统的
 * 域名解析按 IDNA 转成另一个地址（"１２７.０.０.１" 绑到 127.0.0.1），
 * 肉眼看到的和实际绑定的对不上。
 */
const HOST_PATTERN = /^[\x21-\x7E]+$/;

/** PORT / HOST 不合法时的报错：只点名变量，不回显值。 */
const PORT_ERROR = "PORT 必须是 0–65535 的整数";
const HOST_ERROR = "HOST 必须是主机名或 IP 地址（可见 ASCII）";

/** 用法（stderr 固定文案）。 */
export const WEB_SERVER_USAGE =
  "用法：node build/scheduler/web-server-cli.js <服务端产物路径>（例如 ./build/server/index.js）";

/** 让进程关 server 的信号，和 cli.js 相同。 */
const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT"] as const;

/** 读 PORT / HOST 的结果；host 为 undefined 表示监听所有网卡。 */
export interface ListenConfig {
  port: number;
  host: string | undefined;
}

/**
 * 读 PORT：没配（undefined）或是空白用 3000；"0" 表示让系统挑端口；其余
 * 必须是 0–65535 的十进制整数字面量，不是字符串也一样，否则抛错。cli.js
 * 遇到不合法的值是退回 3000，这里直接报错退出——配错了就该启动失败。
 */
export function parsePort(raw: unknown): number {
  if (raw === undefined || (typeof raw === "string" && raw.trim() === "")) {
    return DEFAULT_PORT;
  }
  if (typeof raw !== "string" || !PORT_PATTERN.test(raw)) {
    throw new Error(PORT_ERROR);
  }
  const port = Number(raw);
  if (port > 65535) throw new Error(PORT_ERROR);
  return port;
}

/**
 * 读 HOST：没配或是空串时不绑定具体地址（监听所有网卡）；其余必须是
 * 可见 ASCII，原样交给 listen，不 trim（同 cli.js——HOST 配错了监听会报错
 * 退出，不会悄悄改成监听所有网卡）。非字符串一律报错：listen 把 null、0
 * 这类假值当成「没给 host」，等于悄悄改成监听所有网卡。
 */
export function parseHost(raw: unknown): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string" || !HOST_PATTERN.test(raw)) {
    throw new Error(HOST_ERROR);
  }
  return raw;
}

/**
 * 读监听配置：PORT 见 parsePort，HOST 见 parseHost。和 cli.js 不同，端口
 * 被占不另找空闲端口，直接报错退出——容器里端口被占就该启动失败，不该
 * 悄悄换一个。
 */
export function readListenConfig(env: NodeJS.ProcessEnv): ListenConfig {
  return { port: parsePort(env.PORT), host: parseHost(env.HOST) };
}

/**
 * build 的 publicPath 换成 Express 的挂载路径，照 cli.js 的 getExpressPath：
 * 是完整 URL（如 https://cdn.example/assets/）就取路径部分，否则原样当路径
 * 用，开头补 /。
 */
function expressPublicPath(publicPath: string): string {
  let pathname: string;
  try {
    pathname = new URL(publicPath).pathname;
  } catch {
    pathname = publicPath;
  }
  return pathname.startsWith("/") ? pathname : `/${pathname}`;
}

/**
 * build 里的 assetsBuildDirectory 可以是相对 cwd 的路径（react-router build
 * 的产物就是 "build/client"），运行时按 cwd 换成绝对路径；绝对路径原样
 * 返回。cwd 只是给测试注入的。
 */
export function resolveAssetsBuildDirectory(
  assetsBuildDirectory: string,
  cwd: string = process.cwd(),
): string {
  return resolve(cwd, assetsBuildDirectory);
}

/**
 * 服务端产物是不是本项目用的形态（ssr: true 的普通构建）：必填字段齐全。
 * 做成类型守卫，把 import 拿到的未知值收窄成 ServerBuild，不做类型断言。
 */
export function isServerBuild(value: unknown): value is ServerBuild {
  return (
    isRecord(value) &&
    isRecord(value.entry) &&
    isRecord(value.entry.module) &&
    typeof value.entry.module.default === "function" &&
    isRecord(value.routes) &&
    isRecord(value.assets) &&
    typeof value.publicPath === "string" &&
    typeof value.assetsBuildDirectory === "string" &&
    isRecord(value.future) &&
    typeof value.ssr === "boolean" &&
    typeof value.isSpaMode === "boolean" &&
    Array.isArray(value.prerender) &&
    isRecord(value.routeDiscovery)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * 把 import 拿到的模块当成服务端产物，形态不对就带着明确的理由抛错（进程
 * 以退出码 1 退出）。cli.js 还支持 RSC 构建和 API-only / SPA 构建，本项目
 * 都不是：这里直接拒绝，免得带着错的产物监听成功、到第一个请求才 500。
 */
export function toServerBuild(module: unknown): ServerBuild {
  if (isRecord(module) && isRecord(module.default) && typeof module.default.fetch === "function") {
    throw new Error(
      "服务端产物是 RSC 形态（模块默认导出带 fetch），本入口只支持 ssr: true 的普通构建",
    );
  }
  if (!isServerBuild(module)) {
    throw new Error("服务端产物不是 React Router 的服务端构建（必填字段不全）");
  }
  if (module.unstable_apiOnly === true) {
    throw new Error("服务端产物是 API-only 构建，本入口不支持");
  }
  return module;
}

/**
 * 照 cli.js 搭 Express 应用，中间件的顺序和选项都和它一致：
 * compression → /assets（缓存一年、immutable）→ build/client（按 publicPath
 * 挂）→ public（缓存一小时）→ /.well-known → morgan tiny → React Router 的
 * 请求处理。publicDirectory 是 cwd 相对的第三处静态目录，测试指向临时目录。
 *
 * 生产镜像里没有 public/（Dockerfile 只拷 build、node_modules 等），第三处
 * 实际不上场：public/ 的文件构建时都拷进了 build/client，由第二处返回
 * （cache-control: public, max-age=0）。照搬它只为和 cli.js 一致。
 */
export function createWebApp(
  build: ServerBuild,
  assetsBuildDirectory: string,
  publicDirectory = "public",
): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(compression());
  const publicPath = expressPublicPath(build.publicPath);
  app.use(
    posix.join(publicPath, "assets"),
    express.static(join(assetsBuildDirectory, "assets"), { immutable: true, maxAge: "1y" }),
  );
  app.use(publicPath, express.static(assetsBuildDirectory));
  app.use(express.static(publicDirectory, { maxAge: "1h" }));
  app.use("/.well-known", express.static(join(assetsBuildDirectory, ".well-known")));
  app.use(morgan("tiny"));
  // mode 不传：库的默认值就是运行时的 NODE_ENV，和 cli.js 显式传它是同一个
  // 值。入口不读 NODE_ENV（仓库只在 app/env.server.ts 读）。
  app.all("/{*splat}", createRequestHandler({ build }));
  return app;
}

/** 能注册一次性信号监听的最小接口：生产传 process，测试传假的。 */
export interface SignalTarget {
  once(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
}

/**
 * 收到 SIGTERM / SIGINT 时关 server，之后进程没有别的句柄就自己退出。
 * 和 cli.js 一样用 once：收尾期间再收到一次信号，退回 Node 的默认处理
 * （立刻终止），不会卡在收尾上。
 *
 * 比 cli.js 多做一步（见 startWebServer）：关停时没有进行中请求的连接当场
 * 关掉，关停期间结束的响应所在的连接也立刻关掉，不让进程为了等超时而晚退出。
 */
export function installShutdownHandlers(
  server: Pick<Server, "close">,
  target: SignalTarget = process,
): void {
  for (const signal of SHUTDOWN_SIGNALS) {
    target.once(signal, () => {
      server.close((error) => {
        if (error) console.error(error);
      });
    });
  }
}

export interface WebServerOptions {
  build: ServerBuild;
  /** 客户端构建产物目录，绝对路径（build 里的相对路径先经 resolveAssetsBuildDirectory）。 */
  assetsBuildDirectory: string;
  /** 0 表示让系统挑端口，实际端口见返回值。 */
  port: number;
  /** 省略时监听所有网卡。 */
  host?: string;
  /** 见 createWebApp；省略时是 cwd 下的 public/。 */
  publicDirectory?: string;
  /** 注册信号监听的对象；省略时不注册（测试里不往 vitest 进程上挂信号处理）。 */
  signals?: SignalTarget;
}

export interface WebServer {
  server: Server;
  /** 实际监听的端口（port 传 0 时是系统挑的那个）。 */
  port: number;
}

/**
 * 起服务：keepAliveTimeout、headersTimeout 在建 server 时设，backlog 在
 * listen 时传（Node 不把它存在 server 上，只能从 listen 的参数看）。端口
 * 被占等监听错误走 reject。
 */
export function startWebServer(options: WebServerOptions): Promise<WebServer> {
  const { build, assetsBuildDirectory, port, host, publicDirectory, signals } = options;
  const app = createWebApp(build, assetsBuildDirectory, publicDirectory);
  const server = createServer(
    { keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS, headersTimeout: HEADERS_TIMEOUT_MS },
    app,
  );
  // 关停时把没有进行中请求的连接都关掉，之后每个响应一结束就关它所在的
  // 连接，不让进程为了等超时而晚退出（超出 Fargate 的 stopTimeout 就是被
  // 强杀）。server.close() 自己只关「请求处理完、空闲着」的连接，漏两种：
  // - 正忙的连接（比如进行中的 SSE）：响应写完才空闲，之后不会再被关，要等
  //   keep-alive 超时（调长后是 76 秒）；
  // - 建好了但一个请求都还没发过的连接（浏览器打开页面时预先建的备用连接）：
  //   Node 把它算作正在等请求头，要 headersTimeout（80 秒）才断。
  // 两种连接在关停后都会被浏览器拿来发新请求：EventSource 被关流后约 3 秒
  // 重连，借一条开着的连接重新开流（每个响应结束关一条，要好几轮才关完；
  // react-router-serve 上是一直不退出）。所以自己记下每条连接上进行中的
  // 请求数——响应触发 close 时 response.socket 已经被摘掉了，先记下请求
  // 所在的连接。
  let shuttingDown = false;
  const inFlight = new Map<Socket, number>();
  server.on("connection", (socket: Socket) => {
    inFlight.set(socket, 0);
    socket.once("close", () => inFlight.delete(socket));
  });
  server.on("request", (request, response) => {
    const socket = request.socket;
    inFlight.set(socket, (inFlight.get(socket) ?? 0) + 1);
    response.once("close", () => {
      const remaining = (inFlight.get(socket) ?? 1) - 1;
      if (inFlight.has(socket)) inFlight.set(socket, remaining);
      if (shuttingDown && remaining <= 0) socket.destroy();
    });
  });
  function closeConnectionsWithoutRequests(): void {
    for (const [socket, count] of inFlight) {
      if (count <= 0) socket.destroy();
    }
  }
  // 先注册信号再 listen（同 cli.js）：监听过程中收到信号也能关掉 server。
  if (signals) {
    installShutdownHandlers(
      {
        close: (callback) => {
          shuttingDown = true;
          const result = server.close(callback);
          closeConnectionsWithoutRequests();
          return result;
        },
      },
      signals,
    );
  }
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    const listenOptions = { port, backlog: SERVER_BACKLOG };
    server.listen(host === undefined ? listenOptions : { ...listenOptions, host }, () => {
      server.off("error", reject);
      const address = server.address();
      resolve({
        server,
        port: address !== null && typeof address === "object" ? address.port : port,
      });
    });
  });
}

/**
 * 启动行：和 cli.js 同样的形状（localhost 加一个实际绑定的地址），只换了
 * 前缀。
 */
function startupLine(port: number, host: string | undefined): string {
  let address = host;
  if (!address) {
    outer: for (const interfaces of Object.values(networkInterfaces())) {
      for (const item of interfaces ?? []) {
        if (item.family === "IPv4" && !item.internal) {
          address = item.address;
          break outer;
        }
      }
    }
  }
  return `[web-server] http://localhost:${port}${address ? ` (http://${address}:${port})` : ""}`;
}

/**
 * 命令行主程序：读监听配置、加载服务端产物、起服务。返回退出码，由调用方
 * 设 process.exitCode——不调 process.exit，避免截断还在写的输出（同
 * app/scheduler-cli.ts）。监听配置先校验再加载产物：PORT / HOST 配错了时
 * 什么模块都还没执行。加载失败（比如 app/entry.server.tsx 的启动校验
 * 拒绝启动）在这里抛出，进程同样以退出码 1 退出。
 */
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const [buildPath, ...extra] = argv;
  if (buildPath === undefined || buildPath === "" || extra.length > 0) {
    console.error(WEB_SERVER_USAGE);
    return 1;
  }
  const { port, host } = readListenConfig(env);
  // 服务端产物在运行时才知道路径：按文件 URL 动态 import（支持带空格、# 等
  // 字符的路径），不参与打包。
  const build = toServerBuild(await import(pathToFileURL(resolve(buildPath)).href));
  const { port: actualPort } = await startWebServer({
    build,
    assetsBuildDirectory: resolveAssetsBuildDirectory(build.assetsBuildDirectory),
    port,
    host,
    signals: process,
  });
  console.log(startupLine(actualPort, host));
  return 0;
}

/**
 * 是不是被直接运行（node build/scheduler/web-server-cli.js，或 tsx 直跑源码）：
 * 只有这样才起服务，被 import 时不跑。比 realpath 是因为两边可能一边是
 * 符号链接路径（同 scripts/check-drift.ts）。
 */
function isDirectRun(argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun(process.argv[1])) {
  try {
    process.exitCode = await main(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
