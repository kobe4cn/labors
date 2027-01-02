// app/web-server-cli.ts 的守护测试（#3987，#3886 拆出来的 1/3）。
//
// 入口替换 @react-router/serve 起生产 Web 进程。响应行为和 react-router-serve
// 拿同一份真实构建逐项对照的断言在 scripts/smoke-prod.ts 的 [4/12]；这里用
// 一份假的最小服务端产物守入口自己的逻辑：
// - keepAliveTimeout / headersTimeout / backlog 是常量、各只有一处定义，真的
//   设到了 server 上（起一个 port 0 的服务直接读）；
// - 连接空闲超过旧的 6 秒（serve 的 keep-alive 5 秒加 1 秒缓冲）后还能复用，
//   响应头是 Keep-Alive: timeout=75；
// - Express 应用的中间件行为（压缩、三处静态目录的缓存头、没有
//   x-powered-by、morgan tiny 访问日志）和命令行行为（PORT 没配用 3000、
//   SIGTERM / SIGINT 后进程自己退出）；
// - PORT / HOST 的解析复用共用的恶意输入用例集（app/test/malicious-inputs.ts）：
//   配错了只报错，不悄悄放行，也不悄悄改成监听所有网卡。
//
// 命令行用例直接用 node 加载 tsx 起子进程，不经 tsx 的包装进程（理由同
// scripts/s3-stub.test.ts：包装进程收到信号时未必转发给子进程）。
import { type ChildProcess, spawn } from "node:child_process";
import dns from "node:dns";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { Agent, Server, createServer, request } from "node:http";
import { type Socket, connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { ServerBuild } from "react-router";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "./test/malicious-inputs";
import { stripComments } from "./ui/raw-colors";
import {
  HEADERS_TIMEOUT_MS,
  KEEP_ALIVE_TIMEOUT_MS,
  SERVER_BACKLOG,
  WEB_SERVER_USAGE,
  installShutdownHandlers,
  parseHost,
  parsePort,
  readListenConfig,
  resolveAssetsBuildDirectory,
  startWebServer,
  toServerBuild,
  type WebServer,
  type WebServerOptions,
} from "./web-server-cli";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENTRY = join(ROOT, "app", "web-server-cli.ts");

/** 超过 compression 阈值（1 KB）的 js 产物，正文全是可压缩的重复字符。 */
const JS_ASSET = `console.log("${"x".repeat(2000)}");\n`;

/** 假产物里管信号的开关：只在命令行子进程里打开，测试进程自己不挂信号处理。 */
const FAKE_SIGNALS_ENV = "WEB_SERVER_CLI_TEST_HANDLE_SIGNALS";

/**
 * 假的最小服务端产物：命名导出和真实的 build/server/index.js 一致（没有默认
 * 导出），根路由下挂 page、sse、big 三个子路由。/sse 是一条一直开着的
 * 事件流，收到 SIGTERM / SIGINT 才收尾——和
 * app/realtime/job-list-events.server.ts 依赖的前提相同：入口收到信号后关
 * server，应用自己把流收掉。
 */
function fakeBuildSource(assetsBuildDirectory: string): string {
  return `
import { TextEncoder } from "node:util";

// 带 default（组件）才是页面路由：只有 loader 的路由会被当成服务端路由，
// 直接返回 loader 的数据。
const page = { loader: () => ({ ok: true }), default: () => null };
export const assets = { url: "/assets/", entryExports: {}, routes: {}, nonRouteModules: {}, version: "test" };
export const assetsBuildDirectory = ${JSON.stringify(assetsBuildDirectory)};
export const basename = "/";
export const entry = { module: { default: handleDocumentRequest } };
export const future = {};
export const isSpaMode = false;
export const prerender = [];
export const publicPath = "/";
export const routeDiscovery = { mode: "lazy", manifestPath: "/__manifest" };
export const routes = {
  root: { caseSensitive: false, id: "root", path: "", parentId: undefined, module: page },
  "routes/page": { caseSensitive: false, id: "routes/page", path: "page", parentId: "root", module: page },
  "routes/sse": { caseSensitive: false, id: "routes/sse", path: "sse", parentId: "root", module: page },
  "routes/big": { caseSensitive: false, id: "routes/big", path: "big", parentId: "root", module: page },
};
export const ssr = true;

let endStream = () => {};
// 退出处理在第一次开事件流时注册一次（同 job-list-events.server.ts）：这时
// 入口的信号监听已经在了，两个监听触发的先后顺序和生产一致。
let exitHandlersInstalled = false;
function installExitHandlers() {
  if (exitHandlersInstalled) return;
  exitHandlersInstalled = true;
  if (process.env.${FAKE_SIGNALS_ENV} !== "1") return;
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => endStream());
  }
}

function handleDocumentRequest(request, responseStatusCode, responseHeaders) {
  const { pathname } = new URL(request.url);
  if (pathname === "/sse") {
    installExitHandlers();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: hello\\n\\n"));
        endStream = () => controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    });
  }
  if (pathname === "/big") {
    return new Response("x".repeat(5000), { status: 200, headers: { "content-type": "text/plain" } });
  }
  return new Response("rendered " + pathname, { status: responseStatusCode, headers: responseHeaders });
}
`;
}

let tmp: string;
let buildPath: string;
let clientDir: string;
let publicDir: string;
let build: ServerBuild;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "web-server-cli-"));
  clientDir = join(tmp, "build", "client");
  publicDir = join(tmp, "public");
  buildPath = join(tmp, "build", "server", "index.mjs");
  // 镜像里的布局：build/client 里有 assets/、.well-known/ 和构建时拷进去的
  // 图标；public/ 里只有没被拷进 build/client 的文件。
  mkdirSync(join(clientDir, "assets"), { recursive: true });
  mkdirSync(join(clientDir, ".well-known"), { recursive: true });
  mkdirSync(publicDir, { recursive: true });
  mkdirSync(dirname(buildPath), { recursive: true });
  writeFileSync(join(clientDir, "assets", "app-abc123.js"), JS_ASSET);
  writeFileSync(
    join(clientDir, "favicon.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
  );
  writeFileSync(
    join(clientDir, ".well-known", "security.txt"),
    "Contact: mailto:security@example.invalid\n",
  );
  writeFileSync(
    join(publicDir, "favicon.ico"),
    Buffer.from([0, 0, 1, 0, 1, 0, 0, 0]),
  );
  writeFileSync(buildPath, fakeBuildSource(clientDir));
  build = toServerBuild(
    await import(/* @vite-ignore */ pathToFileURL(buildPath).href),
  );
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// morgan 默认写 process.stdout：整个文件都截下来，测试输出里不混进访问日志
// （命令行用例的子进程 stdio 是管道，不受影响）；访问日志用例再断言它。
let writes: string[] = [];
beforeEach(() => {
  writes = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** 先让系统挑一个空闲端口再关掉，给命令行用。 */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => resolve());
  });
  const address = probe.address();
  if (address === null || typeof address === "string") {
    throw new Error("探测端口拿不到地址");
  }
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return address.port;
}

/** 127.0.0.1 上这个端口现在能不能监听（默认端口用例用它判断要不要跳过）。 */
async function canListen(port: number): Promise<boolean> {
  const probe = createServer();
  const free = await new Promise<boolean>((resolve) => {
    probe.once("error", () => resolve(false));
    probe.listen({ port, host: "127.0.0.1", exclusive: true }, () => resolve(true));
  });
  if (free) await new Promise<void>((resolve) => probe.close(() => resolve()));
  return free;
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

function get(
  port: number,
  path: string,
  options: { headers?: Record<string, string>; agent?: Agent } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers: options.headers,
        agent: options.agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * 开一条事件流：started 在收到第一段数据后兑现。连接用调用方给的 agent，
 * 不设客户端这边的超时——全局 agent 默认 5 秒就断空闲连接，会把「服务端
 * 关停后连接迟迟不断」的问题盖住。
 */
function openStream(port: number, path: string, agent: Agent): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", agent }, (res) => {
      res.once("data", () => resolve());
      res.on("error", reject);
      res.on("close", () => resolve());
    });
    req.on("error", reject);
    req.end();
  });
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * startWebServer 的基础参数，端口传 0 让系统挑。每次现取：build 要等
 * beforeAll 导入完才有值，describe 的函数体在收集阶段就执行。
 */
function baseOptions(): WebServerOptions {
  return {
    build,
    assetsBuildDirectory: clientDir,
    publicDirectory: publicDir,
    port: 0,
  };
}

/** 一次解析或监听的结果。 */
type Outcome =
  | { kind: "unset" }
  | { kind: "listening" }
  | { kind: "rejected"; name: string; message: string };

/** 入口自己的那一种错：Error、文案固定。 */
const PORT_ERROR = "PORT 必须是 0–65535 的整数";
const HOST_ERROR = "HOST 必须是主机名或 IP 地址（可见 ASCII）";
/** dns.lookup 桩回的错：listen 的报错文案就是它，据此认出报错来自桩而不是真实 DNS。 */
const DNS_STUB_ENOTFOUND = "dns.lookup 桩：ENOTFOUND";

function ourError(message: string): Outcome {
  return { kind: "rejected", name: "Error", message };
}

function rejected(error: unknown): Outcome {
  if (!(error instanceof Error)) return { kind: "rejected", name: typeof error, message: "" };
  return { kind: "rejected", name: error.name, message: error.message };
}

/** parsePort 对一个输入的处理：返回的端口，或者报错。 */
function portOutcome(raw: unknown): number | Outcome {
  try {
    return parsePort(raw);
  } catch (error) {
    return rejected(error);
  }
}

/**
 * 从读 HOST 到监听走一遍（同 main：parseHost → startWebServer）。HOST 配错
 * 了只允许一种结局：报错——不能悄悄监听成功。真监听成功了就把 server 关掉。
 */
async function listenWithHost(raw: unknown): Promise<Outcome> {
  let host: string | undefined;
  try {
    host = parseHost(raw);
  } catch (error) {
    return rejected(error);
  }
  if (host === undefined) return { kind: "unset" };
  let started: WebServer;
  try {
    started = await startWebServer({ ...baseOptions(), host });
  } catch (error) {
    return rejected(error);
  }
  await closeServer(started.server);
  return { kind: "listening" };
}

/** dns.lookup 出错时只带 err 调回调。 */
type LookupErrorCallback = (err: NodeJS.ErrnoException) => void;

function isLookupErrorCallback(value: unknown): value is LookupErrorCallback {
  return typeof value === "function";
}

/**
 * 给 dns.lookup 装桩：只对 host 这一个名字回 ENOTFOUND，别的名字照旧转调真实
 * 实现。server.listen 对非 IP 的 host 靠 dns.lookup 解析，真实解析要等系统
 * DNS（有的开发机上解析 `//` 这类名字约 5 秒才回 ENOTFOUND，超过 vitest
 * 默认的 5 秒超时）；而用例要证明的只是「listen 报错」，不该取决于网络和
 * DNS 快慢。补丁必须打在默认导出上：具名导入只是 ESM 包装对象上的一份，
 * 改它不影响 net 内部 require("dns") 调的那个。
 */
function stubDnsLookupFor(host: string) {
  const realLookup = dns.lookup;
  return vi.spyOn(dns, "lookup").mockImplementation((hostname: unknown, ...args: unknown[]) => {
    // 原函数带重载，这里参数已经收成 unknown，只能整包原样转调。
    if (hostname !== host) {
      Reflect.apply(realLookup, dns, [hostname, ...args]);
      return;
    }
    // 回调是最后一个参数：net 调的是 lookup(host, { all: true }, cb)，选项在回调前面。
    const callback = args.at(-1);
    if (!isLookupErrorCallback(callback)) throw new Error("dns.lookup 桩没收到回调");
    const error = Object.assign(new Error(DNS_STUB_ENOTFOUND), { code: "ENOTFOUND" });
    // 同真实的 lookup：不同步回调。
    process.nextTick(() => callback(error));
  });
}

/** 单独出现时算「空白」的控制字符：PORT 当没配，用 3000。 */
const BLANK_CONTROL_CHARS = new Set(["\t", "\n", "\r", "\u000B", "\u000C"]);

/** 递归列出 dir 下的源码文件（不含测试文件）。 */
function listSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return listSources(path);
    const isSource =
      /\.(ts|tsx|mjs|js)$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name);
    return isSource ? [path] : [];
  });
}

describe("常量", () => {
  const entrySource = readFileSync(ENTRY, "utf8");

  it("keepAliveTimeout 75000ms、backlog 511；headersTimeout 大于 keepAliveTimeout", () => {
    expect(KEEP_ALIVE_TIMEOUT_MS).toBe(75_000);
    expect(SERVER_BACKLOG).toBe(511);
    expect(HEADERS_TIMEOUT_MS).toBeGreaterThan(KEEP_ALIVE_TIMEOUT_MS);
  });

  it("三个常量只在 app/web-server-cli.ts 里各定义一处；源码里没有另写的数值", () => {
    const definitions: string[] = [];
    const numeric: string[] = [];
    for (const dir of ["app", "scripts", "e2e"]) {
      for (const file of listSources(join(ROOT, dir))) {
        const code = stripComments(readFileSync(file, "utf8"));
        const names = /\b(KEEP_ALIVE_TIMEOUT_MS|HEADERS_TIMEOUT_MS|SERVER_BACKLOG)\s*=/g;
        for (const match of code.matchAll(names)) definitions.push(`${file}: ${match[1]}`);
        const values = /\b(keepAliveTimeout|headersTimeout|backlog)\s*[:=]\s*\d/g;
        for (const match of code.matchAll(values)) numeric.push(`${file}: ${match[0]}`);
      }
    }
    expect(definitions).toEqual([
      `${ENTRY}: KEEP_ALIVE_TIMEOUT_MS`,
      `${ENTRY}: HEADERS_TIMEOUT_MS`,
      `${ENTRY}: SERVER_BACKLOG`,
    ]);
    expect(numeric).toEqual([]);
  });

  it("backlog 的注释写了理由：沿用 Node 默认的 511，依据是 runbook 的采样数据", () => {
    const definition = entrySource.indexOf("export const SERVER_BACKLOG =");
    expect(definition).toBeGreaterThan(-1);
    const comment = entrySource.slice(
      entrySource.lastIndexOf("/**", definition),
      definition,
    );
    expect(comment).toContain("511");
    expect(comment).toContain("53");
    expect(comment).toContain("#3684");
  });
});

describe("parsePort：读 PORT", () => {
  it("没配（undefined）或是空白时用 3000", () => {
    expect(parsePort(undefined)).toBe(3000);
    for (const blank of ["", " ", "\t\n "]) {
      expect(portOutcome(blank), JSON.stringify(blank)).toBe(3000);
    }
  });

  it("0–65535 的十进制整数字面量照用，\"0\" 是让系统挑端口", () => {
    expect(parsePort("3001")).toBe(3001);
    expect(parsePort("0")).toBe(0);
    expect(parsePort("65535")).toBe(65535);
  });

  // Number() 的宽松转换会放行的几种写法：只认 ASCII 十进制数字，不靠它。
  it.each([
    { label: "超出范围 65536", value: "65536" },
    { label: "负数 -1", value: "-1" },
    { label: "小数 3.5", value: "3.5" },
    { label: "写成小数的整数 3.0（Number() 转成 3）", value: "3.0" },
    { label: "科学计数 1e3（Number() 转成 1000）", value: "1e3" },
    { label: "十六进制 0x10（Number() 转成 16）", value: "0x10" },
    { label: "带正号 +3000（Number() 转成 3000）", value: "+3000" },
    { label: "带首尾空白（Number() 转成 3000）", value: " 3000 " },
    { label: "带换行（Number() 转成 3000）", value: "3000\n" },
    { label: "带字母 3001x", value: "3001x" },
    { label: "NaN", value: "NaN" },
    { label: "Infinity", value: "Infinity" },
  ])("$label：报错只点名 PORT、不回显值", ({ value }) => {
    expect(portOutcome(value)).toEqual(ourError(PORT_ERROR));
  });

  // 以下复用共用恶意输入用例集（#119）：环境变量理应是 string，但解析函数
  // 不做类型检查就会把这些值强转后放行。
  it.each(controlChars)("$label：空白当没配用 3000，其余一律报错", ({ value }) => {
    expect(portOutcome(value)).toEqual(
      BLANK_CONTROL_CHARS.has(value) ? 3000 : ourError(PORT_ERROR),
    );
  });

  it.each(slashBackslash)("$label：一律报错", ({ value }) => {
    expect(portOutcome(value)).toEqual(ourError(PORT_ERROR));
  });

  it.each(protocolAndAt)("$label：一律报错", ({ value }) => {
    expect(portOutcome(value)).toEqual(ourError(PORT_ERROR));
  });

  // 只认 ASCII 数字：非 ASCII 近形字符（全角数字、不可见字符）过不了。
  it.each([...nonAsciiLookalikes, ...fullWidthDigits, ...invisibleAndBidi])(
    "$label：一律报错",
    ({ value }) => {
      expect(portOutcome(value)).toEqual(ourError(PORT_ERROR));
    },
  );

  it.each(emptyAndLong)("$label：空串和空白当没配用 3000，超长串报错", ({ value }) => {
    expect(portOutcome(value)).toEqual(value === "a".repeat(10_000) ? ourError(PORT_ERROR) : 3000);
  });

  it.each(nonStrings.filter(({ value }) => value !== undefined))(
    "$label：非字符串一律报错，不抛 TypeError",
    ({ value }) => {
      expect(portOutcome(value)).toEqual(ourError(PORT_ERROR));
    },
  );

  // Number() 强转后正好是合法值的两种非字符串，最容易被误放行。
  it.each([
    { label: "数字 3000", value: 3000 as unknown },
    { label: '数组 ["3000"]', value: ["3000"] as unknown },
  ])("$label：非字符串一律报错", ({ value }) => {
    expect(portOutcome(value)).toEqual(ourError(PORT_ERROR));
  });

  it("readListenConfig 把 PORT 和 HOST 接起来", () => {
    expect(readListenConfig({})).toEqual({ port: 3000, host: undefined });
    expect(readListenConfig({ PORT: "", HOST: "" })).toEqual({ port: 3000, host: undefined });
    expect(readListenConfig({ PORT: "3001", HOST: "127.0.0.1" })).toEqual({
      port: 3001,
      host: "127.0.0.1",
    });
  });
});

describe("parseHost：读 HOST", () => {
  it("没配或是空串时不绑定具体地址；配了原样照用（不 trim，同 cli.js）", () => {
    expect(parseHost(undefined)).toBeUndefined();
    expect(parseHost("")).toBeUndefined();
    expect(parseHost("127.0.0.1")).toBe("127.0.0.1");
    expect(parseHost("localhost")).toBe("localhost");
    expect(parseHost("::")).toBe("::");
  });

  // 不是可见 ASCII 的由入口自己拦：控制字符、空白、非 ASCII 近形字符。全角
  // 数字不拦的话，系统的域名解析会按 IDNA 把它转成另一个地址。
  it.each([
    ...controlChars,
    ...nonAsciiLookalikes,
    ...fullWidthDigits,
    ...invisibleAndBidi,
    { label: "只有空白", value: " \t " },
    { label: "全角数字的回环地址 １２７.０.０.１", value: "１２７.０.０.１" },
  ])("$label：入口自己报错，文案固定、不回显值", async ({ value }) => {
    expect(await listenWithHost(value)).toEqual(ourError(HOST_ERROR));
  });

  // 可见 ASCII 原样交给 listen，由它拒：不会悄悄监听成功。listen 的报错由
  // dns.lookup 桩给出，不等真实 DNS。
  it.each([...slashBackslash, ...protocolAndAt, { label: "超长串（10k 字符）", value: "a".repeat(10_000) }])(
    "$label：listen 报错，不监听",
    async ({ value }) => {
      const lookup = stubDnsLookupFor(value);
      const outcome = await listenWithHost(value);
      expect(outcome).toEqual({ kind: "rejected", name: "Error", message: DNS_STUB_ENOTFOUND });
      expect(lookup.mock.calls.map(([hostname]) => hostname)).toEqual([value]);
    },
    1000,
  );

  // listen 把假值当成「没给 host」，等于悄悄改成监听所有网卡。
  it.each([
    { label: "null", value: null as unknown },
    { label: "数字 0", value: 0 as unknown },
    { label: "false", value: false as unknown },
  ])("$label：listen 会当成没给 host，入口一律报错", async ({ value }) => {
    expect(await listenWithHost(value)).toEqual(ourError(HOST_ERROR));
  });

  it.each(nonStrings.filter(({ value }) => value !== undefined))(
    "$label：非字符串一律报错，不抛 TypeError",
    async ({ value }) => {
      expect(await listenWithHost(value)).toEqual(ourError(HOST_ERROR));
    },
  );
});

describe("服务端产物路径和形态", () => {
  it("assetsBuildDirectory 是相对路径时按 cwd 换成绝对路径，绝对路径原样返回", () => {
    expect(resolveAssetsBuildDirectory("build/client", tmp)).toBe(
      join(tmp, "build", "client"),
    );
    expect(resolveAssetsBuildDirectory(clientDir, tmp)).toBe(clientDir);
  });

  it("toServerBuild：字段不全或形态不对（RSC、API-only）时带着理由抛错", () => {
    expect(() => toServerBuild({})).toThrowError("服务端产物不是 React Router 的服务端构建");
    expect(() => toServerBuild({ default: { fetch: () => new Response() } })).toThrowError(
      "RSC",
    );
    const apiOnly = { ...build, unstable_apiOnly: true };
    expect(() => toServerBuild(apiOnly)).toThrowError("API-only");
    expect(toServerBuild(build)).toBe(build);
  });
});

describe("Express 应用（createWebApp），经 startWebServer 起在 port 0", () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    ({ server, port } = await startWebServer({
      build,
      assetsBuildDirectory: clientDir,
      publicDirectory: publicDir,
      port: 0,
    }));
  });

  afterAll(async () => {
    await closeServer(server);
  });

  it("应用路由交给 React Router 的请求处理", async () => {
    const reply = await get(port, "/page");
    expect(reply.status).toBe(200);
    expect(reply.text).toBe("rendered /page");
  });

  it("/assets/* 缓存一年并带 immutable", async () => {
    const reply = await get(port, "/assets/app-abc123.js");
    expect(reply.status).toBe(200);
    expect(reply.headers["cache-control"]).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(reply.headers["content-type"]).toContain("text/javascript");
    expect(reply.text).toBe(JS_ASSET);
  });

  it("build/client 根上的文件（如 /favicon.svg）也静态返回，用默认的协商缓存", async () => {
    const reply = await get(port, "/favicon.svg");
    expect(reply.status).toBe(200);
    expect(reply.headers["cache-control"]).toBe("public, max-age=0");
  });

  it("public 静态文件（如 /favicon.ico）缓存一小时", async () => {
    const reply = await get(port, "/favicon.ico");
    expect(reply.status).toBe(200);
    expect(reply.headers["cache-control"]).toBe("public, max-age=3600");
  });

  it("/.well-known/* 从 build/client/.well-known 取", async () => {
    const reply = await get(port, "/.well-known/security.txt");
    expect(reply.status).toBe(200);
    expect(reply.text).toContain("Contact: mailto:security@example.invalid");
  });

  it("应用响应和静态文件都没有 x-powered-by", async () => {
    for (const path of ["/page", "/assets/app-abc123.js", "/favicon.ico"]) {
      expect((await get(port, path)).headers["x-powered-by"], path).toBeUndefined();
    }
  });

  it("带 Accept-Encoding: gzip 时，超过阈值的响应是 gzip 压缩的", async () => {
    const headers = { "accept-encoding": "gzip" };
    const big = await get(port, "/big", { headers });
    expect(big.headers["content-encoding"]).toBe("gzip");
    expect(big.headers.vary).toBe("Accept-Encoding");
    const asset = await get(port, "/assets/app-abc123.js", { headers });
    expect(asset.headers["content-encoding"]).toBe("gzip");
  });

  it("访问日志是 morgan tiny：应用请求每个一行，静态文件不记", async () => {
    writes.length = 0;
    await get(port, "/page");
    await get(port, "/assets/app-abc123.js");
    await get(port, "/favicon.ico");
    const tiny = /^GET \/page 200 - - \d+(?:\.\d+)? ms$/;
    const lines = writes.flatMap((write) => write.split("\n")).filter((line) =>
      /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) /.test(line),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(tiny);
  });
});

describe("startWebServer：keepAliveTimeout / headersTimeout / backlog", () => {
  const options = baseOptions;

  it("keepAliveTimeout 75000ms、headersTimeout 80000ms 设到了 server 上", async () => {
    const { server } = await startWebServer(options());
    try {
      expect(server.keepAliveTimeout).toBe(75_000);
      expect(server.headersTimeout).toBe(80_000);
    } finally {
      await closeServer(server);
    }
  });

  it("listen 时带 backlog 511（有没有 host 都带）", async () => {
    const listen = vi.spyOn(Server.prototype, "listen");
    try {
      const plain = await startWebServer(options());
      const bound = await startWebServer({ ...options(), host: "127.0.0.1" });
      await Promise.all([closeServer(plain.server), closeServer(bound.server)]);
      expect(listen.mock.calls.map(([argument]) => argument)).toEqual([
        { port: 0, backlog: 511 },
        { port: 0, host: "127.0.0.1", backlog: 511 },
      ]);
    } finally {
      listen.mockRestore();
    }
  });

  it("publicPath 不是 / 时，客户端产物按它挂（同 cli.js 的 getExpressPath）", async () => {
    const { server, port } = await startWebServer({
      ...options(),
      build: { ...build, publicPath: "/base/" },
    });
    try {
      const asset = await get(port, "/base/assets/app-abc123.js");
      expect(asset.status).toBe(200);
      expect(asset.headers["cache-control"]).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(asset.text).toBe(JS_ASSET);
      // 不带前缀的路径静态目录不接，落到 React Router 的请求处理。
      const unprefixed = await get(port, "/assets/app-abc123.js");
      expect(unprefixed.text).toBe("rendered /assets/app-abc123.js");
    } finally {
      await closeServer(server);
    }
  });

  it("同一条连接空闲超过旧的 6 秒后仍能复用，响应头是 Keep-Alive: timeout=75", async () => {
    const { server, port } = await startWebServer(options());
    const sockets: Socket[] = [];
    server.on("connection", (socket) => sockets.push(socket));
    const agent = new Agent({ keepAlive: true });
    try {
      const first = await get(port, "/page", { agent });
      expect(first.headers["keep-alive"]).toBe("timeout=75");
      // 默认值（keepAliveTimeout 5 秒加 1 秒缓冲）下，空闲连接在第 6 秒
      // 就被关了。
      await sleep(7_000);
      const second = await get(port, "/page", { agent });
      expect(second.status).toBe(200);
      expect(second.text).toBe("rendered /page");
      expect(sockets).toHaveLength(1);
      expect(sockets[0]?.destroyed).toBe(false);
    } finally {
      agent.destroy();
      await closeServer(server);
    }
  }, 20_000);
});

describe("installShutdownHandlers", () => {
  it("只给 SIGTERM 和 SIGINT 各注册一个一次性监听，收到时关 server", () => {
    const handlers = new Map<string, () => void>();
    // 用真的 server 对象（不监听）看 close 被调了几次：接口就是 Server 自己
    // 的。close 换成只记录的替身——没监听的 server 真去 close 会报错。
    const server = createServer();
    const close = vi.spyOn(server, "close").mockReturnValue(server);
    installShutdownHandlers(server, {
      once: (event, listener) => handlers.set(event, listener),
    });
    expect([...handlers.keys()]).toEqual(["SIGTERM", "SIGINT"]);
    handlers.get("SIGTERM")?.();
    expect(close).toHaveBeenCalledTimes(1);
    handlers.get("SIGINT")?.();
    expect(close).toHaveBeenCalledTimes(2);
  });
});

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface Cli {
  child: ChildProcess;
  /** close 事件（stdio 流都关了）之后兑现，这时输出已经读全。 */
  exited: Promise<Exit>;
  out(): string;
  err(): string;
}

function runCli(args: readonly string[], env: NodeJS.ProcessEnv): Cli {
  const child = spawn(process.execPath, ["--import", "tsx", ENTRY, ...args], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (stdout += chunk));
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  const exited = new Promise<Exit>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  return { child, exited, out: () => stdout, err: () => stderr };
}

/** 子进程的环境只给 PATH、HOME 和显式传入的变量（不继承 PORT、HOST）。 */
function cliEnv(values: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME };
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** 等启动行；入口提前退出时直接带着 stderr 失败，不干等。 */
async function waitUntilReady(cli: Cli, port: number): Promise<void> {
  await Promise.race([
    vi
      .waitFor(() => expect(cli.out()).toContain(`[web-server] http://localhost:${port}`), {
        timeout: 20_000,
        interval: 50,
      })
      .then(() => undefined),
    cli.exited.then((exit) => {
      throw new Error(`入口提前退出：${JSON.stringify(exit)}\n${cli.err()}`);
    }),
  ]);
}

/** 测试收尾：发 SIGTERM 让入口自己退出；还赖着不死就强杀，不留子进程。 */
async function stop(cli: Cli): Promise<void> {
  if (cli.child.exitCode === null && cli.child.signalCode === null) {
    cli.child.kill("SIGTERM");
  }
  const exited = await Promise.race([cli.exited, sleep(10_000).then(() => null)]);
  if (exited === null) {
    cli.child.kill("SIGKILL");
    await cli.exited;
  }
}

describe(
  "命令行",
  { timeout: 40_000 },
  () => {
    it("不带参数：退出码 1，stderr 是用法，stdout 空", async () => {
      const cli = runCli([], cliEnv({}));
      expect(await cli.exited).toEqual({ code: 1, signal: null });
      expect(cli.err()).toBe(`${WEB_SERVER_USAGE}\n`);
      expect(cli.out()).toBe("");
    });

    it("服务端产物加载时抛错（启动校验拒绝启动）：退出码 1，stderr 带产物的报错", async () => {
      const broken = join(tmp, "build", "server", "broken.mjs");
      writeFileSync(
        broken,
        'throw new Error("启动校验失败：未设置 APP_ORIGIN");\n',
      );
      const cli = runCli([broken], cliEnv({ PORT: String(await freePort()) }));
      expect(await cli.exited).toEqual({ code: 1, signal: null });
      expect(cli.err()).toContain("Error: 启动校验失败：未设置 APP_ORIGIN");
      expect(cli.out()).toBe("");
    });

    it("PORT 不合法：退出码 1，报错只点名 PORT、不回显值；校验在加载产物之前，不起服务", async () => {
      // 产物一加载就抛错：stderr 里没有它的报错，说明还没走到加载那一步。
      const guarded = join(tmp, "build", "server", "guarded.mjs");
      writeFileSync(guarded, 'throw new Error("产物不该被加载");\n');
      const cli = runCli([guarded], cliEnv({ PORT: "not-a-port" }));
      expect(await cli.exited).toEqual({ code: 1, signal: null });
      expect(cli.err()).toContain("PORT 必须是 0–65535 的整数");
      expect(cli.err()).not.toContain("not-a-port");
      expect(cli.err()).not.toContain("产物不该被加载");
      expect(cli.out()).toBe("");
    });

    it.each([
      // 全角数字不拦的话，域名解析会把它当成 127.0.0.1，进程就正常起来了。
      { label: "全角数字的 １２７.０.０.１", host: "１２７.０.０.１", stderr: HOST_ERROR },
      { label: "路径 /\\evil.com", host: "/\\evil.com", stderr: "getaddrinfo" },
    ])("HOST 是 $label：退出码 1，stderr 带报错，不起服务", async ({ host, stderr }) => {
      const cli = runCli([buildPath], cliEnv({ PORT: String(await freePort()), HOST: host }));
      try {
        const exit = await Promise.race([cli.exited, sleep(15_000).then(() => null)]);
        expect(exit).toEqual({ code: 1, signal: null });
        expect(cli.err()).toContain(stderr);
        expect(cli.out()).toBe("");
      } finally {
        await stop(cli);
      }
    });

    it("PORT 被占：退出码 1，stderr 带监听错误，不另找空闲端口", async () => {
      const blocker = createServer();
      const occupied = await new Promise<number>((resolve, reject) => {
        blocker.once("error", reject);
        blocker.listen(0, "127.0.0.1", () => {
          const address = blocker.address();
          if (address === null || typeof address === "string") {
            reject(new Error("占位的 server 拿不到地址"));
          } else {
            resolve(address.port);
          }
        });
      });
      try {
        const cli = runCli([buildPath], cliEnv({ PORT: String(occupied), HOST: "127.0.0.1" }));
        expect(await cli.exited).toEqual({ code: 1, signal: null });
        expect(cli.err()).toContain("EADDRINUSE");
        expect(cli.out()).toBe("");
      } finally {
        await new Promise<void>((resolve) => blocker.close(() => resolve()));
      }
    });

    it("监听 PORT 指定的端口，启动行是 [web-server] http://localhost:<端口> 加绑定地址；访问日志是 morgan tiny", async () => {
      const port = await freePort();
      const cli = runCli([buildPath], cliEnv({ PORT: String(port), HOST: "127.0.0.1" }));
      try {
        await waitUntilReady(cli, port);
        const page = await get(port, "/page");
        expect(page.status).toBe(200);
        expect(page.text).toBe("rendered /page");
        expect(page.headers["keep-alive"]).toBe("timeout=75");
        // 静态文件不记访问日志。
        expect((await get(port, "/assets/app-abc123.js")).status).toBe(200);
      } finally {
        await stop(cli);
      }
      expect(await cli.exited).toEqual({ code: 0, signal: null });
      expect(cli.err()).toBe("");
      expect(cli.out().split("\n")).toEqual([
        `[web-server] http://localhost:${port} (http://127.0.0.1:${port})`,
        expect.stringMatching(/^GET \/page 200 - - \d+(?:\.\d+)? ms$/),
        "",
      ]);
    });

    it("PORT 没配时用 3000", async (ctx) => {
      if (!(await canListen(3000))) return ctx.skip();
      const cli = runCli([buildPath], cliEnv({ HOST: "127.0.0.1" }));
      try {
        await waitUntilReady(cli, 3000);
        expect((await get(3000, "/page")).status).toBe(200);
      } finally {
        await stop(cli);
      }
      expect(await cli.exited).toEqual({ code: 0, signal: null });
    });

    it.each(["SIGTERM", "SIGINT"] as const)(
      "%s：进行中的事件流收尾后进程立刻以退出码 0 退出，不等 keep-alive 超时",
      async (signal) => {
        const port = await freePort();
        const cli = runCli(
          [buildPath],
          cliEnv({ PORT: String(port), HOST: "127.0.0.1", [FAKE_SIGNALS_ENV]: "1" }),
        );
        const agent = new Agent({ keepAlive: true });
        try {
          await waitUntilReady(cli, port);
          await openStream(port, "/sse", agent);
          // 另一条 keep-alive 连接：请求完就空闲着。
          expect((await get(port, "/page", { agent })).status).toBe(200);
          const sentAt = Date.now();
          cli.child.kill(signal);
          expect(await cli.exited).toEqual({ code: 0, signal: null });
          // 关停那一刻事件流还在忙，server.close() 关不到它；应用把流收掉、
          // 响应写完后连接变空闲，要由入口随手关掉，否则得等 75 秒的
          // keep-alive 超时（react-router-serve 是 6 秒），超过 ECS 的
          // stopTimeout。
          expect(Date.now() - sentAt).toBeLessThan(5_000);
        } finally {
          agent.destroy();
          await stop(cli);
        }
      },
    );

    it.each(["SIGTERM", "SIGINT"] as const)(
      "%s：建好了但还没发过请求的连接也当场关掉，事件流不能借它重连拖住退出",
      async (signal) => {
        const port = await freePort();
        const cli = runCli(
          [buildPath],
          cliEnv({ PORT: String(port), HOST: "127.0.0.1", [FAKE_SIGNALS_ENV]: "1" }),
        );
        const agent = new Agent({ keepAlive: true });
        // 浏览器打开页面时会预先多建几条连接备用，建好了不一定马上发请求。
        // server.close() 只关「请求处理完、空闲着」的连接，这种一个请求都
        // 没发过的连接它不关（Node 把它算作正在等请求头，要 headersTimeout
        // 80 秒才断）；EventSource 被关流后约 3 秒重连，正好借它重新开流，
        // 一轮一轮地拖住退出（react-router-serve 上是一直不退出）。
        let spare: Socket | undefined;
        try {
          await waitUntilReady(cli, port);
          const socket = connect({ host: "127.0.0.1", port });
          spare = socket;
          await new Promise<void>((resolve, reject) => {
            socket.once("connect", () => resolve());
            socket.once("error", reject);
          });
          const spareClosed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
          await openStream(port, "/sse", agent);
          const sentAt = Date.now();
          cli.child.kill(signal);
          const exited = await Promise.race([cli.exited, sleep(5_000).then(() => null)]);
          expect(exited).toEqual({ code: 0, signal: null });
          expect(Date.now() - sentAt).toBeLessThan(5_000);
          await spareClosed;
        } finally {
          spare?.destroy();
          agent.destroy();
          await stop(cli);
        }
      },
    );
  },
);

describe("接线：npm run start（Dockerfile 的 CMD）起的就是这个入口", () => {
  const packageJson = readFileSync(new URL("../package.json", import.meta.url), "utf8");

  it("package.json 的 start 是 node build/scheduler/web-server-cli.js ./build/server/index.js", () => {
    expect(packageJson).toContain(
      '"start": "node build/scheduler/web-server-cli.js ./build/server/index.js"',
    );
  });

  it("@react-router/express 锁死 8.5.3，express、compression、morgan 是直接依赖", () => {
    const dependencies = packageJson.slice(
      packageJson.indexOf('"dependencies": {'),
      packageJson.indexOf('"devDependencies": {'),
    );
    for (const entry of [
      '"@react-router/express": "8.5.3"',
      '"compression": ',
      '"express": ',
      '"morgan": ',
    ]) {
      expect(dependencies, entry).toContain(entry);
    }
  });

  it("vite.scheduler.config.ts 把 app/web-server-cli.ts 打成 build/scheduler/web-server-cli.js", () => {
    const config = readFileSync(new URL("../vite.scheduler.config.ts", import.meta.url), "utf8");
    expect(config).toContain('"web-server-cli": "app/web-server-cli.ts"');
  });

  it("Dockerfile 运行阶段的 CMD 是 npm run start", () => {
    const lines = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8").split("\n");
    const lastFrom = lines.reduce((last, line, i) => (line.startsWith("FROM ") ? i : last), -1);
    expect(lines.slice(lastFrom)).toContain('CMD ["npm", "run", "start"]');
  });
});
