// 生产模式冒烟测试（#110，覆盖 #89 的验收标准 1、2）：模拟「反向代理终止
// HTTPS + react-router-serve 只监听 HTTP」的生产部署，验证同源与 CSRF：
//   1. 带测试用 APP_ORIGIN=https://app.example 构建（公网 host 写进产物
//      的 allowedActionOrigins）；
//   2. NODE_ENV=production 在随机空闲端口起两个服务：APP_ORIGIN 正常的、
//      显式设为空串的；
//   3. 用 Host: app.example、X-Forwarded-Proto: https、Origin 头模拟代理
//      转发来的浏览器请求（服务端不信任 X-Forwarded-*，这里只为还原场景）。
//
// 不需要数据库也能跑：没有 DATABASE_URL 时跳过 /login 的短信日志断言
// （那次的 500 来自「未设置 DATABASE_URL」），仍断言不是 400/403。
//
// 环境变量的「不设」必须用显式空串模拟：http.server.ts 等模块只在变量为
// undefined 时才 loadEnvFile(".env")，宿主机 .env 不能混进子进程。请求用
// node:http 而不是内置 fetch：undici 不一定允许覆盖 Host 头。
// 结束时无论成败都关掉服务；失败时打印每条断言和服务端日志。
import { spawn, type ChildProcess } from "node:child_process";
import { randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** 模拟的公网来源：代理后面的站点对外是 https://app.example。 */
const APP_ORIGIN = "https://app.example";
/** 模拟代理改写后的 Host 头。 */
const HOST_HEADER = "app.example";
/** 写死的测试密钥：不能等于 secret.server.ts 的开发回退值（生产会拒绝）。 */
const SMOKE_SESSION_SECRET = "smoke-prod-test-session-secret";

const failures: string[] = [];
const servers: ProdServer[] = [];

function check(label: string, ok: boolean, detail: string): void {
  if (ok) {
    console.log(`  ✓ ${label}`);
    return;
  }
  console.log(`  ✗ ${label}`);
  console.log(`    ${detail}`);
  failures.push(`${label}\n    ${detail}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 拿一个当前空闲的 TCP 端口（listen(0) 后关掉再复用；竞态窗口极小）。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** 跑一个子命令并收集输出，退出码 0 算成功。 */
function run(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    if (child.stdout) {
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk;
      });
    }
    if (child.stderr) {
      child.stderr.on("data", (chunk: Buffer) => {
        output += chunk;
      });
    }
    child.on("error", (error) => resolve({ ok: false, output: `${output}${String(error)}` }));
    child.on("exit", (code) => resolve({ ok: code === 0, output }));
  });
}

/** GET / 有任何响应（含 500）就算服务起来了；连接失败返回 false 继续轮询。 */
function ping(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path: "/", method: "GET", timeout: 2000 },
      (res) => {
        res.resume();
        res.on("close", () => resolve(true));
      },
    );
    // destroy 必须带 Error，否则不触发 error 事件，这次轮询会永远挂住。
    req.on("timeout", () => req.destroy(new Error(`GET / ${port} 2 秒没响应`)));
    req.on("error", () => resolve(false));
    req.end();
  });
}

/** 一个 react-router-serve 生产服务：捕获日志、等就绪、保证能关掉。 */
class ProdServer {
  private readonly child: ChildProcess;
  private output = "";
  private exited = false;

  private constructor(
    readonly name: string,
    child: ChildProcess,
  ) {
    this.child = child;
    if (child.stdout) {
      child.stdout.on("data", (chunk: Buffer) => {
        this.output += chunk;
      });
    }
    if (child.stderr) {
      child.stderr.on("data", (chunk: Buffer) => {
        this.output += chunk;
      });
    }
    child.on("exit", () => {
      this.exited = true;
    });
  }

  static async start(name: string, port: number, appOrigin: string): Promise<ProdServer> {
    // 显式构造子进程 env：「不设」用空串占位（变量为 undefined 时那些模块
    // 才会去读宿主机 .env），受控变量逐一赋值，其余按当前环境原样传。
    const child = spawn(
      process.execPath,
      [
        join(ROOT, "node_modules", "@react-router", "serve", "bin.cjs"),
        "./build/server/index.js",
      ],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          NODE_ENV: "production",
          HOST: "127.0.0.1",
          PORT: String(port),
          APP_ORIGIN: appOrigin,
          SESSION_SECRET: SMOKE_SESSION_SECRET,
          DATABASE_URL: process.env.DATABASE_URL ?? "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const server = new ProdServer(name, child);
    servers.push(server);
    for (let i = 0; i < 120; i++) {
      if (server.exited) {
        throw new Error(`${name} 启动后立即退出，服务端日志：\n${server.output}`);
      }
      if (await ping(port)) {
        return server;
      }
      await sleep(250);
    }
    throw new Error(`${name} 30 秒内未就绪，服务端日志：\n${server.output}`);
  }

  /** 服务端 stdout/stderr 里是否已出现指定文字。 */
  hasLogged(text: string): boolean {
    return this.output.includes(text);
  }

  log(): string {
    return this.output.trim() || "(没有输出)";
  }

  async stop(): Promise<void> {
    if (this.exited) {
      return;
    }
    const exited = new Promise<void>((resolve) => {
      this.child.once("exit", () => resolve());
    });
    this.child.kill("SIGTERM");
    const graceful = await Promise.race([
      exited.then(() => true),
      sleep(5000).then(() => false),
    ]);
    if (!graceful) {
      this.child.kill("SIGKILL");
      await exited;
    }
  }
}

interface PostResult {
  status: number;
  setCookies: string[];
  location: string | null;
  body: string;
}

/** 模拟反向代理转发来的表单 POST：Host 改成公网 host，带 X-Forwarded-Proto。 */
function postForm(
  port: number,
  path: string,
  headers: Record<string, string>,
  body = "",
): Promise<PostResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          Host: HOST_HEADER,
          "X-Forwarded-Proto": "https",
          "Content-Length": String(Buffer.byteLength(body)),
          ...headers,
        },
        timeout: 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const location = res.headers.location;
          resolve({
            status: res.statusCode ?? 0,
            setCookies: res.headers["set-cookie"] ?? [],
            location: typeof location === "string" ? location : null,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`POST ${path} 15 秒超时`)));
    req.on("error", reject);
    req.end(body);
  });
}

/** 一条 POST /logout 的「4xx 且无 Set-Cookie」断言（跨站 / Origin:null / 外站 Referer 共用）。 */
async function checkRejected(label: string, port: number, headers: Record<string, string>) {
  const result = await postForm(port, "/logout", headers);
  check(
    label,
    result.status >= 400 && result.status < 500 && result.setCookies.length === 0,
    `期望 4xx 且没有 Set-Cookie，实际 ${result.status}，Set-Cookie ${JSON.stringify(result.setCookies)}`,
  );
}

async function main(): Promise<void> {
  const hasDatabase = Boolean(process.env.DATABASE_URL);

  console.log("[1/4] npm run build（APP_ORIGIN=https://app.example）");
  const build = await run("npm", ["run", "build"], { ...process.env, APP_ORIGIN });
  if (!build.ok) {
    failures.push(`构建失败（退出码非 0）：\n${build.output}`);
    return;
  }

  console.log("[2/4] 检查构建产物的 allowedActionOrigins");
  const bundle = await readFile(join(ROOT, "build", "server", "index.js"), "utf8");
  check(
    "构建产物导出的 allowedActionOrigins 包含 app.example",
    /allowedActionOrigins\s*=\s*\[[^\]]*"app\.example"/.test(bundle),
    '产物里没有 allowedActionOrigins = ["app.example"]；构建时 APP_ORIGIN 大概率没设置，'
      + "这种产物配上运行时设置的 APP_ORIGIN 会让同站 POST /login 被框架 CSRF 检查以 400 拒绝",
  );

  console.log(`[3/4] APP_ORIGIN 正常的服务（${hasDatabase ? "带 DATABASE_URL" : "没有 DATABASE_URL"}）`);
  const port = await freePort();
  const normal = await ProdServer.start("server(APP_ORIGIN=https://app.example)", port, APP_ORIGIN);

  const sameSite = await postForm(port, "/logout", { Origin: APP_ORIGIN });
  check(
    "同站 POST /logout → 302，并带清除 labors_session 的 Set-Cookie",
    sameSite.status === 302 &&
      sameSite.setCookies.some((cookie) => /^labors_session=;/.test(cookie)),
    `期望 302 与清空 cookie 的 Set-Cookie，实际 ${sameSite.status}，`
      + `Set-Cookie ${JSON.stringify(sameSite.setCookies)}，Location ${sameSite.location ?? "(无)"}`,
  );

  await checkRejected("跨站 Origin 的 POST /logout → 4xx 且没有 Set-Cookie", port, {
    Origin: "https://evil.example",
  });
  await checkRejected("Origin: null 的 POST /logout → 4xx 且没有 Set-Cookie", port, {
    Origin: "null",
  });
  await checkRejected("只带外站 Referer 的 POST /logout → 4xx 且没有 Set-Cookie", port, {
    Referer: "https://evil.example/attack",
  });

  // 发码同一号码 60 秒限一次、手机号格式不对也是 400——都会把「被 CSRF 挡下」
  // 误判成业务失败，所以每次用随机号码，400 时把响应体打出来便于区分。
  const phone = `+6421${String(randomInt(10_000_000)).padStart(7, "0")}`;
  const login = await postForm(
    port,
    "/login",
    { Origin: APP_ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
    `intent=request&phone=${encodeURIComponent(phone)}`,
  );
  check(
    "同站 POST /login（intent=request、合法手机号）→ 不是 400/403",
    login.status !== 400 && login.status !== 403,
    `实际 ${login.status}，响应体开头 ${JSON.stringify(login.body.slice(0, 300))}`,
  );
  if (hasDatabase) {
    check(
      "同站 POST /login → 500（生产的 ConsoleSmsSender 抛「短信服务商尚未接入」）",
      login.status === 500,
      `实际 ${login.status}，响应体开头 ${JSON.stringify(login.body.slice(0, 300))}`,
    );
    check(
      "服务端日志里出现「短信服务商尚未接入」",
      normal.hasLogged("短信服务商尚未接入"),
      normal.log(),
    );
    check(
      "生产 500 响应体渲染错误页文案，不含内部报错文案与堆栈（#154）",
      login.body.includes("Something went wrong") &&
        !login.body.includes("短信服务商尚未接入") &&
        !login.body.includes("    at "),
      `响应体开头 ${JSON.stringify(login.body.slice(0, 300))}`,
    );
  } else {
    check(
      "生产 500 响应体渲染错误页文案，不含内部报错文案与堆栈（#154）",
      login.body.includes("Something went wrong") &&
        !login.body.includes("DATABASE_URL") &&
        !login.body.includes("    at "),
      `响应体开头 ${JSON.stringify(login.body.slice(0, 300))}`,
    );
    console.log("  （本环境没有 DATABASE_URL：跳过 500 与短信日志两条细化断言，本次 500 来自「未设置 DATABASE_URL」）");
  }

  console.log('[4/4] APP_ORIGIN 为空串的服务');
  const emptyPort = await freePort();
  const empty = await ProdServer.start('server(APP_ORIGIN="")', emptyPort, "");
  const logoutNoAppOrigin = await postForm(emptyPort, "/logout", { Origin: APP_ORIGIN });
  check(
    'APP_ORIGIN="" 时同站 POST /logout → 5xx',
    logoutNoAppOrigin.status >= 500,
    `期望 500（readAppOrigin 在请求时抛「未设置 APP_ORIGIN」），实际 ${logoutNoAppOrigin.status}`,
  );
  check(
    "该服务的日志里出现「未设置 APP_ORIGIN」",
    empty.hasLogged("未设置 APP_ORIGIN"),
    empty.log(),
  );
}

try {
  await main();
} catch (error) {
  failures.push(`冒烟没有跑完：${String(error)}`);
} finally {
  // 含失败路径：断言挂了也要把服务关掉，日志留到汇总时打印。
  for (const server of servers) {
    await server.stop();
  }
}

if (failures.length > 0) {
  console.error(`\n冒烟失败，${failures.length} 条没过：`);
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  for (const server of servers) {
    console.error(`\n===== ${server.name} 的服务端日志 =====`);
    console.error(server.log());
  }
  process.exitCode = 1;
} else {
  console.log("\n生产冒烟全部通过。");
}
