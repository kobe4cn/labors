// 生产模式冒烟测试（#110，覆盖 #89 的验收标准 1、2）：模拟「反向代理终止
// HTTPS + Web 服务只监听 HTTP」的生产部署，验证同源与 CSRF：
//   1. 带测试用 APP_ORIGIN=https://app.example 构建（公网 host 写进产物
//      的 allowedActionOrigins）；
//   2. NODE_ENV=production 在随机空闲端口起两个正常服务：APP_ORIGIN 正常
//      的、显式设为空串的；另验证 AWS_SMS_* 缺一项的服务启动即退出
//      （#901），S3_* 缺一项、全不配的服务同样启动即退出（#1357，照片没有
//      存本地磁盘的退路），生产设了支付替身开关 PAYMENT_GATEWAY 的服务
//      同样启动即退出（#1352），生产银行账号加密密钥 BANK_ACCOUNT_ENCRYPTION_KEYS
//      没配、格式不对、等于开发回退密钥的服务也一样（#1380，日志只点名
//      变量和原因、不带密钥）；服务都配假 AWS_SMS_* 凭据（#796 生产要求
//      配齐 3 个必填项）和一把合法的测试用银行密钥，CI 不需要真实 AWS 凭据，也不会
//      真发短信；
//   3. 用 Host: app.example、X-Forwarded-Proto: https、Origin 头模拟代理
//      转发来的浏览器请求（服务端不信任 X-Forwarded-*，这里只为还原场景）。
//
// 带 DATABASE_URL 时另做地址泄露检查（#203，#510 起也查 requester 电话）：
// 发布一单带特征街道 / 邮编的 Job，用另一个 Worker 的会话请求全部已注册
// 路由的 HTML 与 .data，Grab 前后各查一次，断言响应里不含特征串与电话；
// 该 Worker 的 getJobContact 也必须是 undefined；Grab 后换 Requester 会话
// 再查一遍（两个会话都额外请求真实 Assignment 的页与 .data；Requester
// 自己的详情页按 #1911 显示取货地址，只查电话并正向断言地址在），并用本单
// Worker 的 getJobContact 做正向对照，证明特征识别本身有效（#802）。
//
// 兜底路由断言（#222）：静态资源（/assets/*.js、/favicon.ico）不被 splat
// 兜底路由吞掉；未匹配地址 GET 返回 404 且错误页跟随界面语言（zh-CN
// cookie）；同站 POST 返回 405、跨站 POST 返回 4xx，两者都不是 5xx 也
// 不设 cookie。
//
// %00 id 与畸形请求体断言（#281 的验收 4）：带 %00（NUL 字节）的 id 路由
// 用对应角色的会话访问（页面 GET、.data GET、同站 POST），都得到 404 /
// 405 而不是 5xx（#325 后仓库层把非 [A-Za-z0-9_-] 的 id 当作不存在），
// 服务端日志也不回显参数原值；未登录向 /login、/lang 发畸形请求体
// （multipart 缺 boundary、application/json）得到 400（readFormData
// 收口，#326）。
//
// 发布页收款分支断言（#1010，#520 从 #169 转来）：服务配假 Stripe 密钥
// （收款可用），requester 会话 POST 发布页带不存在的 categoryId 得到
// 400（不是 503 / 500）、错误落在 categoryId 字段、库里不新增 Job。
//
// 不需要数据库也能跑：宿主机没有 DATABASE_URL 时，起的服务进程拿到占位
// 连接串（见 PLACEHOLDER_DATABASE_URL，#1711 起 Web 核心配置缺了启动即拒，
// 不能给空串），/login 的 POST 得到 500（占位串连不上库），跳过地址泄露、
// %00 id 两个带库的检查，仍断言 500 错误页与畸形请求体 400。
// AWS_SMS_* 缺配置的服务（第 5 步）不依赖数据库：启动时就校验短信配置，
// 缺配置直接拒绝启动。
//
// 环境变量的「不设」必须用显式空串模拟：http.server.ts 等模块只在变量为
// undefined 时才 loadEnvFile(".env")，宿主机 .env 不能混进子进程。请求用
// node:http 而不是内置 fetch：undici 不一定允许覆盖 Host 头。
//
// 照片存储（#1356，#1302 的 E1）：本进程起一个进程内 S3 桩
// （scripts/s3-stub.ts），起的服务进程和本进程预置照片用的照片存储都指向
// 它，生产构建走真实的 S3PhotoStore——CI 和沙箱不需要 docker / MinIO，
// 沙箱也连不到宿主机上的对象存储。桩在文件底部的顶层 try 里先于一切
// 服务起，finally 里停完服务后关（含失败路径）。
//
// 地址补全（#1358，#1302 的 E2）：同一个位置另起一个进程内外部服务桩
// （scripts/external-api-stub.ts），起的服务进程 ADDRESSFINDER_* 显式给
// 假凭据、ADDRESSFINDER_API_BASE 指向它——补全是开启的，带假凭据的请求
// 全部打到桩（一律 503），不连外网，也不会读到本地 .env 里的真 Key。
// 翻译（#1359）同理：GOOGLE_TRANSLATE_* 给假 Key、GOOGLE_TRANSLATE_API_BASE
// 指向同一个桩，请求打到桩（一律 503）后显示原文。
// 结束时无论成败都关掉服务和两个桩；失败时打印每条断言和服务端日志。
//
// Web 入口（#3987）：生产入口是自带的 app/web-server-cli.ts（npm run
// start），冒烟起的服务默认也跑它。[3/12] 查接线（start 脚本、Dockerfile
// 的 CMD、入口的构建产物）；[4/12] 另起一个旧入口 @react-router-serve
// （同一份构建、同样的环境变量）做对照，逐项比较响应——新入口的 Express
// 应用是照它的 cli.js 搭的，换入口后生产行为不变。
import { spawn, type ChildProcess } from "node:child_process";
import { randomInt } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGunzip, constants as zlibConstants } from "node:zlib";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

import { commandsFor } from "../app/auth/commands";
import { createOtpService } from "../app/auth/otp-service";
import { OPERATOR_CREATE_USAGE } from "../app/operator/create-operator";
import {
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
} from "../app/core/fakes";
import { withInstantPayment } from "../app/core/fakes/instant-payment";
import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { createMarketplace } from "../app/core/marketplace";
import { createDisputes } from "../app/core/dispute";
import type { User } from "../app/core/ports";
import { PostgresDisputeStore } from "../app/db/postgres-dispute-store";
import { PostgresRepository } from "../app/db/postgres-repository";
import { JOB_OPENED_CHANNEL } from "../app/db/job-events";
import { runMigrations } from "../app/db/migrate";
import { createS3Client, S3PhotoStore } from "../app/photos/s3-photo-store";
import { PRODUCTION_BANK_ACCOUNT_KEYS } from "../app/test/bank-account-keys";
import { DEV_BANK_ACCOUNT_ENCRYPTION_KEYS } from "../app/worker/bank-account-crypto.server";
import {
  addressFinderEnv,
  googleTranslateEnv,
  startExternalApiStub,
  type ExternalApiStub,
} from "./external-api-stub";
import { findSuburbTableLeaks } from "./client-bundle-leak";
import { s3Env, startS3Stub, type S3Stub } from "./s3-stub";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * 生产 Web 服务的入口（#3987）：npm run start 跑的就是这份构建产物
 * （Dockerfile 的 CMD 经 npm run start 启动），冒烟起的服务默认也跑它。
 */
const WEB_SERVER_ENTRY = join(ROOT, "build", "scheduler", "web-server-cli.js");
/** 服务端产物（react-router build 的输出）相对 cwd 的路径，新旧入口共用。 */
const SERVER_BUILD = "./build/server/index.js";
/**
 * 旧入口 @react-router/serve：生产不再用它，只在 [4/12] 的对照里起
 * （同一份构建、同样的环境变量），新入口的响应要和它逐项一致。
 */
const REACT_ROUTER_SERVE = join(ROOT, "node_modules", "@react-router", "serve", "bin.cjs");

/** 模拟的公网来源：代理后面的站点对外是 https://app.example。 */
const APP_ORIGIN = "https://app.example";
/** 模拟的攻击者来源：跨站 POST 检查拿它当 Origin / Referer。 */
const EVIL_ORIGIN = "https://evil.example";
/** 模拟代理改写后的 Host 头。 */
const HOST_HEADER = "app.example";
/** 写死的测试密钥：不能等于 secret.server.ts 的开发回退值（生产会拒绝）。 */
const SMOKE_SESSION_SECRET = "smoke-prod-test-session-secret";
/**
 * 占位连接串（#1711，写法同 scripts/check-drift.ts 的 PLACEHOLDER_DATABASE_URL）：
 * 宿主机没配 DATABASE_URL 时给子进程这个格式合法但连不上的值——Web 核心配置
 * 的启动判定（#1711）放行、/login 的 POST 才连库失败。不能给空串：空串会让
 * 所有 startExpectingExit 用例的报错清单多出「未设置 DATABASE_URL」一条。
 */
const PLACEHOLDER_DATABASE_URL =
  "postgres://placeholder@localhost:5432/placeholder";
/**
 * 实际传给子进程的连接串：宿主机配了（含 CI 的真实库）就用它，没配或是空串
 * 就用占位串。口径同 [4/12] 的 hasDatabase（Boolean），日志泄露检查也查它。
 */
const SMOKE_DATABASE_URL = process.env.DATABASE_URL || PLACEHOLDER_DATABASE_URL;
/** [7/12] 给生产服务设的支付替身开关的值：带标记，断言日志不回显它。 */
const SMOKE_FAKE_GATEWAY_MARKER = "smoke-payment-gateway-marker";
/** [7/12] 给生产服务设的、格式不对的银行账号加密密钥：带标记，断言日志不回显它。 */
const SMOKE_BAD_BANK_KEYS_MARKER = "smoke-bank-keys-marker";
/**
 * [6/12] 照片存储的 4 个必填 S3 变量（#1357），按启动判定列出的顺序；
 * 「只缺密钥」那台服务上已配的是另外三个。不 import 名单：冒烟是对构建
 * 产物的黑盒检查。
 */
const S3_REQUIRED_NAMES = [
  "S3_ENDPOINT",
  "S3_BUCKET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
] as const;
const S3_CONFIGURED_NAMES = S3_REQUIRED_NAMES.filter(
  (name) => name !== "S3_SECRET_ACCESS_KEY",
);

/**
 * 本进程的 S3 桩（#1356）：顶层 try 里最先起、finally 里最后关，中间经
 * stub() 取——那时还没起是编排顺序写错了，直接抛错。
 */
let s3Stub: S3Stub | undefined;

// 本进程共用的 S3 客户端：地址泄露检查里 marketplace 与 disputes 各取一份
// 照片存储，各建客户端的话每个都留一条到桩的 keep-alive 连接。本进程不是
// Web 进程，不受「Web 进程不保存跨请求状态」的约束。
let photoClient: ReturnType<typeof createS3Client> | undefined;

function stub(): S3Stub {
  if (s3Stub === undefined) {
    throw new Error("S3 桩还没起：startS3Stub() 必须先于起任何服务、预置任何照片");
  }
  return s3Stub;
}

/**
 * 本进程的外部服务桩（#1358），起停顺序同 S3 桩：经 apiStub() 取，那时
 * 还没起是编排顺序写错了，直接抛错，不回落到官方上游地址。
 */
let externalApiStub: ExternalApiStub | undefined;

function apiStub(): ExternalApiStub {
  if (externalApiStub === undefined) {
    throw new Error("外部服务桩还没起：startExternalApiStub() 必须先于起任何服务");
  }
  return externalApiStub;
}

/**
 * 冒烟进程自己的照片存储：与服务进程同一个桩、同一个 bucket（服务进程的
 * S3_* 由 spawnServer 从同一个桩摊出来），预置的照片服务端才读得到。
 */
function photoStore(): S3PhotoStore {
  photoClient ??= createS3Client(stub());
  return new S3PhotoStore({ client: photoClient, bucket: stub().bucket });
}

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
): Promise<{ ok: boolean; exitCode: number | null; output: string }> {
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
    child.on("error", (error) =>
      resolve({ ok: false, exitCode: null, output: `${output}${String(error)}` }),
    );
    child.on("exit", (code) => resolve({ ok: code === 0, exitCode: code, output }));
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

/**
 * 调度产物里非相对 import / 动态 import / export from 的说明符（机器生成
 * 的 ESM，按语法匹配；多行未压缩的产物与压成一行的都兼容）。说明符来源
 * 只有这三处语法：`import … from "…"` / `import "…"`（裸副作用导入）、
 * `import("…")`、`export … from "…"`——代码里出现的 import / export /
 * from 字样若不是这三种形状（如字符串里的文本），`\bfrom\s*["']` 要求
 * 引号紧跟 from，不会误报。
 */
const EXTERNAL_IMPORT_PATTERN =
  /\bimport\s*\(\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\b(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/g;

/** 说明符是否是生产镜像能解析的模块：node: 内置，或 dependencies 里的包。 */
function isAllowedExternalSpecifier(
  specifier: string,
  dependencies: Set<string>,
): boolean {
  if (specifier.startsWith("node:")) return true;
  const pkg = specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];
  return dependencies.has(pkg);
}

/**
 * [3/12] 调度产物直跑检查（#1710）：build/scheduler/ 下全部 .js（多入口会
 * 拆共享 chunk 到 assets/）里非相对的 import 说明符只能是 node: 内置模块
 * 或 package.json dependencies 里的包——产物在 node 上直跑（operator:create
 * 是部署后手动执行的一次性命令），生产镜像没有 devDependencies，打到 tsx、
 * vite 之类的包就直接跑不起来。operator-create-cli.js 不存在也算失败。
 */
async function checkSchedulerBuildImports(): Promise<void> {
  const dir = join(ROOT, "build", "scheduler");
  const dependencies = new Set(
    Object.keys(
      (JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
      }).dependencies ?? {},
    ),
  );

  let files: string[] = [];
  try {
    files = (await readdir(dir, { recursive: true })).filter((name) =>
      name.endsWith(".js"),
    );
  } catch {
    check(
      "build/scheduler/ 产物目录存在",
      false,
      `${dir} 不存在：npm run build 没有产出调度产物`,
    );
    return;
  }
  check(
    "build/scheduler/operator-create-cli.js 存在",
    files.includes("operator-create-cli.js"),
    `build/scheduler/ 下的 .js：${files.join("、") || "（无）"}`,
  );
  // 银行账号密钥轮换的一次性任务直接跑这个产物（#1805，docs/runbook.md），
  // 入口被误删时生产就没有执行通路。
  check(
    "build/scheduler/reencrypt-bank-accounts-cli.js 存在",
    files.includes("reencrypt-bank-accounts-cli.js"),
    `build/scheduler/ 下的 .js：${files.join("、") || "（无）"}`,
  );
  // 一次性迁移任务直接跑这个产物（#1750）：生产镜像没有 drizzle-kit，
  // 入口被误删时部署流水线就没有执行迁移的通路。
  check(
    "build/scheduler/migrate-cli.js 存在",
    files.includes("migrate-cli.js"),
    `build/scheduler/ 下的 .js：${files.join("、") || "（无）"}`,
  );
  // 资金对账补录的一次性任务直接跑这个产物（#1806，#1826）：入口被误删
  // 时事故切换后就没有执行退款补录的通路。
  check(
    "build/scheduler/refund-backfill-cli.js 存在",
    files.includes("refund-backfill-cli.js"),
    `build/scheduler/ 下的 .js：${files.join("、") || "（无）"}`,
  );
  // 生产 Web 服务的入口（#3987）：npm run start 直接跑这个产物，Dockerfile
  // 的 CMD 经 npm run start 启动的也是它；下面的外部 import 检查一并覆盖
  // 它（express 等必须在 dependencies 里）。
  check(
    "build/scheduler/web-server-cli.js 存在",
    files.includes("web-server-cli.js"),
    `build/scheduler/ 下的 .js：${files.join("、") || "（无）"}`,
  );

  const offenders: string[] = [];
  const specifiers = new Set<string>();
  for (const file of files) {
    const source = await readFile(join(dir, file), "utf8");
    for (const match of source.matchAll(EXTERNAL_IMPORT_PATTERN)) {
      const specifier = match[1] ?? match[2] ?? match[3];
      if (specifier === undefined || specifier.startsWith(".")) continue;
      specifiers.add(specifier);
      if (!isAllowedExternalSpecifier(specifier, dependencies)) {
        offenders.push(`${file}: ${specifier}`);
      }
    }
  }
  check(
    "调度产物的外部 import 只有 node: 内置模块与 dependencies 里的包",
    offenders.length === 0,
    `以下说明符不在 dependencies，生产镜像（没有 devDependencies）解析不了：`
      + `${offenders.join("；")}；扫到的外部说明符：${[...specifiers].sort().join("、")}`,
  );
}

/**
 * [3/12] Web 入口的接线（#3987）：生产镜像是用 npm run start 起服务的
 * （Dockerfile 的 CMD）。start 的期望值直接写字面量（app/web-server-cli.test.ts
 * 守的是源码，这里对着刚构建的仓库再验一遍）；再确认冒烟起服务用的入口
 * 和产物路径就是 start 里的两个参数——生产怎么起，冒烟就怎么起。
 */
async function checkWebServerWiring(): Promise<void> {
  const packageJson = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const start = packageJson.scripts?.start;
  check(
    "package.json 的 start 是 node build/scheduler/web-server-cli.js ./build/server/index.js（#3987 换掉了 react-router-serve）",
    start === "node build/scheduler/web-server-cli.js ./build/server/index.js",
    `实际 ${JSON.stringify(start ?? null)}`,
  );
  const [runner, entry, buildPath] = start?.split(" ") ?? [];
  check(
    "冒烟起服务用的入口和服务端产物就是 start 命令里的两个参数",
    runner === "node" && entry !== undefined && join(ROOT, entry) === WEB_SERVER_ENTRY
      && buildPath === SERVER_BUILD,
    `start ${JSON.stringify(start ?? null)}；冒烟用的是 `
      + `${JSON.stringify(WEB_SERVER_ENTRY)} 和 ${JSON.stringify(SERVER_BUILD)}`,
  );
  const dockerfile = await readFile(join(ROOT, "Dockerfile"), "utf8");
  const commands = dockerfile.split("\n").filter((line) => line.startsWith("CMD "));
  check(
    "Dockerfile 的 CMD 是 npm run start（经上面的 start 起新入口）",
    commands.length === 1 && commands[0] === 'CMD ["npm", "run", "start"]',
    `Dockerfile 里的 CMD 行：${JSON.stringify(commands)}`,
  );
}

/** 起一个生产服务的方式；都不传就是生产镜像里的启动方式（仓库根目录下 npm run start 的那条命令）。 */
interface ProdServerLaunch {
  /** 入口脚本；省略时是新入口 WEB_SERVER_ENTRY（#3987）。 */
  entry?: string;
  /** 子进程的 cwd；省略时是仓库根目录。 */
  cwd?: string;
  /** 入口的唯一参数（服务端产物），相对 cwd 解析；省略时是 SERVER_BUILD。 */
  buildPath?: string;
}

/**
 * 一个生产 Web 服务：捕获日志、等就绪、保证能关掉。默认是 npm run start
 * 起的新入口（#3987）；[4/12] 的对照用 launch 另起旧入口 react-router-serve。
 */
class ProdServer {
  private readonly child: ChildProcess;
  private output = "";
  private exited = false;
  // stdio 关闭（close 事件）：exit 先于 stdout/stderr 读完触发，要读退出前
  // 打的日志得等到 close。
  private closed = false;
  /** 进程退出码（exit 事件的 code）：还在跑是 null，被信号杀死也是 null。 */
  exitCode: number | null = null;

  private constructor(
    readonly name: string,
    /** 传给子进程的端口（PORT）：对照用例要拿它分别请求两个入口。 */
    readonly port: number,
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
    child.on("exit", (code) => {
      this.exited = true;
      this.exitCode = code;
    });
    child.on("close", () => {
      this.closed = true;
    });
  }

  // 显式构造子进程 env：「不设」用空串占位（变量为 undefined 时那些模块
  // 才会去读宿主机 .env），受控变量逐一赋值，其余按当前环境原样传。
  // AWS_SMS_* 给假值（#796）：生产要求 3 个必填项，假凭据让启动校验通过、
  // CI 不需要真实 AWS 凭据，也不会真发出短信；缺配置的服务用
  // envOverrides 把个别变量显式改回空串。
  // 入口默认是新入口 WEB_SERVER_ENTRY（#3987）；对照用例经 launch 换成旧
  // 入口 react-router-serve，两个入口的环境变量由同一份代码给出。
  private static spawnServer(
    port: number,
    appOrigin: string,
    envOverrides: Record<string, string>,
    launch: ProdServerLaunch,
  ): ChildProcess {
    return spawn(
      process.execPath,
      [launch.entry ?? WEB_SERVER_ENTRY, launch.buildPath ?? SERVER_BUILD],
      {
        cwd: launch.cwd ?? ROOT,
        env: {
          ...process.env,
          NODE_ENV: "production",
          HOST: "127.0.0.1",
          PORT: String(port),
          APP_ORIGIN: appOrigin,
          SESSION_SECRET: SMOKE_SESSION_SECRET,
          // 宿主机没配 DATABASE_URL 时给占位连接串（#1711）：Web 核心配置的
          // 启动判定要查它，空串会让服务启动即退出。
          DATABASE_URL: SMOKE_DATABASE_URL,
          AWS_SMS_REGION: "ap-southeast-2",
          AWS_SMS_ACCESS_KEY_ID: "smoke-fake",
          AWS_SMS_SECRET_ACCESS_KEY: "smoke-fake-secret",
          AWS_SMS_ORIGINATION_IDENTITY: "smoke-fake-pool",
          // 地址补全开启（#1358，#1302 的 E2），上游指向本进程起的外部服务桩：
          // 三个变量都显式给值——readAddressEnv 在变量缺键时会读本地 .env，
          // 配了真 Key 时测试会真打 AddressFinder（违反 #441「测试和 CI 用
          // fake、不依赖外部网络」）。凭据是假的，请求全部打到桩（一律 503）。
          // 冒烟没有用例打地址查询，不对桩收到的请求数断言。
          ...addressFinderEnv(apiStub()),
          // 翻译同理（#1359，#1302 的 E2）：GOOGLE_TRANSLATE_* 两个变量都显式给
          // 假 Key 和指向桩的上游地址——translator.server 在 Key 为 undefined 时
          // 读本地 .env，配了真 Key 时服务会真调 Google 翻译（违反 #441）。
          // 冒烟不断言桩收到的翻译请求（可能一条都收不到）。
          ...googleTranslateEnv(apiStub()),
          // Stripe 密钥配假值（#1010、#1179 验收）：不能留 undefined——
          // marketplace.server 的 readStripeEnv 在缺键时会读本地 .env；
          // 配了假值（sk_test_/pk_test_ 测试密钥）生产发布要能走收款分支，
          // 必须同时给 STRIPE_ALLOW_TEST_KEYS=true 显式放行测试密钥并配
          // STRIPE_WEBHOOK_SECRET，否则 #1179 起发布会 503，[10/12] / [11/12]
          // 期望 400 的用例全挂。假密钥只会被 [10/12] / [11/12] 的 400 用例
          // 碰到，两条分别在 Core 的 Category 校验和表单层的字符校验就被
          // 拒，不会真连 Stripe。
          STRIPE_SECRET_KEY: "sk_test_smoke_fake",
          STRIPE_PUBLISHABLE_KEY: "pk_test_smoke_fake",
          STRIPE_ALLOW_TEST_KEYS: "true",
          STRIPE_WEBHOOK_SECRET: "whsec_smoke_fake",
          // PAYMENT_GATEWAY 显式置空（#1352，#1302 的 D1）：它是只给 Vitest 的
          // 支付替身开关，生产设了任何非空值都拒绝启动。置空后冒烟结果不受
          // 开发者 shell 里有没有导出它的影响；[7/12] 用 envOverrides 显式设。
          PAYMENT_GATEWAY: "",
          // 银行账号加密密钥（#1380）：生产必填，没配、格式不对、等于开发回退
          // 密钥都拒绝启动。显式给一把合法的测试密钥，宿主机 shell 里导出的
          // 值混不进来。
          BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
          // 照片走真实的 S3PhotoStore，指向本进程起的 S3 桩（#1356）：4 个
          // S3_* 是必填项（#1357，没有磁盘退路），不给的话服务进程拒绝启动；
          // S3_REGION 显式给空串，宿主机 shell 里导出的值混不进来。与本进程
          // 预置照片用的是同一个桩。
          ...s3Env(stub()),
          ...envOverrides,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  }

  static async start(
    name: string,
    port: number,
    appOrigin: string,
    envOverrides: Record<string, string> = {},
    launch: ProdServerLaunch = {},
  ): Promise<ProdServer> {
    const child = ProdServer.spawnServer(port, appOrigin, envOverrides, launch);
    const server = new ProdServer(name, port, child);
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

  /** 起一个预期启动即退出的服务（#901 缺配置）：轮询到进程退出且日志读完才返回。 */
  static async startExpectingExit(
    name: string,
    port: number,
    appOrigin: string,
    envOverrides: Record<string, string> = {},
    launch: ProdServerLaunch = {},
  ): Promise<ProdServer> {
    const child = ProdServer.spawnServer(port, appOrigin, envOverrides, launch);
    const server = new ProdServer(name, port, child);
    // 也要登记：万一没退出（配置校验失效），收尾的 stop 才关得掉它、失败时
    // 才打印它的日志。
    servers.push(server);
    for (let i = 0; i < 120; i++) {
      if (server.closed) {
        return server;
      }
      await sleep(250);
    }
    throw new Error(
      `${name} 30 秒内未退出（缺配置应启动即退出），服务端日志：\n${server.output}`,
    );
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

/** 一条 POST /logout 的「4xx 且无 Set-Cookie」断言（跨站 / Origin:null /
 * 外站 Referer / 不带任何来源头共用，#1067 起无来源头也会被拒）。 */
// exact：框架必然放行、只会由 rejectCrossSitePost 拦下的请求传 403，
// 区分「被谁拦下」；其余只断言 4xx（可能先被框架 CSRF 挡下）。
async function checkRejected(
  label: string,
  port: number,
  headers: Record<string, string>,
  exact?: number,
) {
  const result = await postForm(port, "/logout", headers);
  const statusOk =
    exact === undefined
      ? result.status >= 400 && result.status < 500
      : result.status === exact;
  check(
    label,
    statusOk && result.setCookies.length === 0,
    `期望 ${exact ?? "4xx"} 且没有 Set-Cookie，实际 ${result.status}，Set-Cookie ${JSON.stringify(result.setCookies)}`,
  );
}

interface GetResult {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** 模拟反向代理转发来的 GET：带会话 cookie / lang cookie 请求页面或 .data。 */
function getUrl(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<GetResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers: {
          Host: HOST_HEADER,
          "X-Forwarded-Proto": "https",
          ...headers,
        },
        timeout: 15_000,
      },
      (res) => {
        // SSE（#2192 Worker 抢单列表的推送接口）：响应不会 end（连接保持
        // 等变化信号），等 end 会挂到 15 秒超时、整个冒烟失败。响应头一到
        // 就按已收到的 body（此刻为空串）结算并掐断请求；泄露检查只比对
        // 内容，空串照常走。其他响应行为不变。
        if (
          (res.headers["content-type"] ?? "").startsWith("text/event-stream")
        ) {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: "",
          });
          req.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`GET ${path} 15 秒超时`)));
    req.on("error", reject);
    req.end();
  });
}

/** 泄露检查用的特征地址（#203）：结果里只比对、不打印（手机号与完整地址不进日志）。 */
const LEAK_STREET = "Smokeleak Street 4242";
const LEAK_POSTCODE = "9876";

/**
 * 响应 / 返回值里是否出现特征地址或 requester 电话（#510）。邮编只有 4 位
 * 数字、电话的国内写法只有 10 位，都会偶然出现在 UUID（十六进制）、资源
 * 哈希或时间戳里，误报成泄露（#307 的门槛曾因此偶发失败）：两者只在前后
 * 都不是十六进制字符和连字符时才算命中。街道串与 E.164 电话（带 + 前缀，
 * 电话按 E.164 存储、app 里没有格式化显示的代码）足够独特，照旧子串比对。
 * 国内写法是 0 + 后 9 位（+64210000001 ↔ 0210000001）。
 */
function containsLeakMarker(text: string, phone: string): boolean {
  return containsAddressMarker(text) || containsPhoneMarker(text, phone);
}

/** 只查特征地址（街道串或边界内的邮编），规则同 containsLeakMarker。 */
function containsAddressMarker(text: string): boolean {
  return (
    text.includes(LEAK_STREET)
    || new RegExp(`(?<![0-9A-Fa-f-])${LEAK_POSTCODE}(?![0-9A-Fa-f-])`).test(text)
  );
}

/** 只查 requester 电话（E.164 子串或边界内的国内写法），规则同 containsLeakMarker。 */
function containsPhoneMarker(text: string, phone: string): boolean {
  const domestic = `0${phone.slice(-9)}`;
  return (
    text.includes(phone)
    || new RegExp(`(?<![0-9A-Fa-f-])${domestic}(?![0-9A-Fa-f-])`).test(text)
  );
}

/**
 * 发码并以 intent=verify 登录，返回可直接用作 Cookie 头的 labors_session
 * 串（地址泄露与 %00 id 检查共用）。失败时记一条失败并返回 undefined，
 * 调用方别再往下测。发码只能走 fake 短信直调 core（生产服务配的是假
 * AWS_SMS_* 凭据，页面上发码会真连 AWS 被拒、SDK 还会重试）；
 * 验证码哈希的 HMAC 密钥从 SESSION_SECRET 派生，先对齐服务端的
 * SMOKE_SESSION_SECRET 再发码。
 */
async function loginAs(
  port: number,
  repo: PostgresRepository,
  user: User,
): Promise<string | undefined> {
  process.env.SESSION_SECRET = SMOKE_SESSION_SECRET;
  const sms = new FakeSmsSender();
  const otp = createOtpService({ repo, clock: { now: () => new Date() }, sms });
  const requested = await otp.requestCode(user.phone);
  if (!requested.ok) {
    failures.push(`给 ${user.role} 发码失败（${requested.reason}），没往下登录`);
    return undefined;
  }
  const code = sms.sent.at(-1)?.message.match(/(\d{6})/)?.[1];
  if (code === undefined) {
    failures.push(`fake 短信里取不出 ${user.role} 的 6 位验证码，没往下登录`);
    return undefined;
  }
  // verify 表单不带 role 字段：已存在的 Operator 补传 role=operator 会被拒
  //（app/auth/otp-service.ts 的 SELF_SIGNUP_ROLES 不含 operator）。
  const login = await postForm(
    port,
    "/login",
    { Origin: APP_ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
    `intent=verify&phone=${encodeURIComponent(user.phone)}&code=${code}&redirectTo=${encodeURIComponent("/")}`,
  );
  const session = login.setCookies
    .find((cookie) => /^labors_session=[^;]/.test(cookie))
    ?.split(";")[0];
  check(
    `${user.role} 以验证码登录 → 302 且签发 labors_session`,
    login.status === 302 && session !== undefined,
    `期望 302 与会话 cookie，实际 ${login.status}，Location ${login.location ?? "(无)"}`,
  );
  return session;
}

/**
 * 地址泄露检查（#203，#510 起也查电话）：发布一单带特征街道 / 邮编的
 * Job，以另一个 Worker 的会话请求全部已注册路由（HTML 与 .data 两种
 * 形式），断言响应里不含特征串与 requester 电话；Grab 前后各查一遍。
 * 没有 DATABASE_URL 时跳过。
 */
async function checkAddressLeak(port: number): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.log("  （没有 DATABASE_URL：跳过地址泄露检查）");
    return;
  }
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    // CI 里 npm test 可能已清空表：先补迁移再建号。不用 seed()——它在生产
    // 环境抛错，固定 id / 手机号也会撞上库里已有数据。
    await runMigrations(pool);
    const repo = new PostgresRepository(pool);
    const randomPhone = () => `+6421${String(randomInt(10_000_000)).padStart(7, "0")}`;
    const requester = await repo.createUser({ phone: randomPhone(), role: "requester" });
    const workerA = await repo.createUser({ phone: randomPhone(), role: "worker" });
    const workerB = await repo.createUser({ phone: randomPhone(), role: "worker" });
    // Worker B 的资料（#387）：可见性过滤接进命令层后，没资料的 Worker
    // listOpenJobs 全空、getJob 全 undefined，下面的泄露检查会空过——
    // 资料给全部 Category / Equipment、常驻 Ōtāhuhu（Job 的 suburb）、
    // 半径 50km，Worker B 确实看得到这张单。
    await repo.saveWorkerProfile({
      userId: workerB.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });

    // 生产构建下页面发码会真连 AWS（假凭据被拒）打出错误；发布页 action
    // #1010 起配了 Stripe 密钥不再 503、但会真连 Stripe（假密钥被拒）——
    // #1179 起 spawnServer 还要配 STRIPE_ALLOW_TEST_KEYS=true 和回调密钥，
    // 测试密钥才放得行、发布才不会 503。
    // 所以发布与发码都直调 core（fake 网关，与服务端共用同一个库）；
    // #693：withInstantPayment 在 Fake 网关下模拟支付 webhook。
    const marketplace = withInstantPayment(
      createMarketplace({
        clock: { now: () => new Date() },
        repo,
        payments: new FakePaymentGateway(),
        notifier: new FakeNotifier(),
        photos: photoStore(),
        sms: new FakeSmsSender(),
      }),
    );
    const now = Date.now();
    const job = await marketplace.publishJob({
      requesterId: requester.id,
      title: "Smoke leak check",
      description: { text: "Address leak check job", lang: "en" },
      price: 10_000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date(now + 60 * 60 * 1000),
        end: new Date(now + 2 * 60 * 60 * 1000),
      },
      address: {
        street: LEAK_STREET,
        suburb: "Ōtāhuhu",
        city: "Auckland",
        postcode: LEAK_POSTCODE,
      },
    });

    // 路由清单与 app/routes.ts 对齐（下面另有断言）：漏了新路由会失败。
    const leakPaths = [
      "/",
      "/login",
      "/lang",
      "/logout",
      // 只读健康检查（#791）：资源路由，响应体不含业务数据。
      "/healthz",
      "/dev/ui",
      "/photos/x",
      "/requester",
      "/requester/jobs",
      "/requester/jobs/new",
      `/requester/jobs/${job.id}`,
      // 个人 Requester 的付款页（#1011）：smoke 的 Job 发布即 open，
      // Requester 得 302 回详情、别人得 404，都不会泄露。
      `/requester/jobs/${job.id}/pay`,
      // Requester 的通知列表页（#654）。
      "/requester/notifications",
      // Requester 的「我的 Organization」列表（#2177）：门禁挡非 requester 与未登录。
      "/requester/organizations",
      // 注册 Organization 页（#2178）：门禁同列表页。
      "/requester/organizations/new",
      // Organization 管理员的付款方式页（#1316）：门禁挡非管理员与未登录，生产未配 Stripe 返回 503。
      "/requester/organizations/x/payment-method",
      // Organization 名下的 Job 列表页（#2182）：门禁挡非成员与未登录。
      "/requester/organizations/x/jobs",
      // Organization 管理员的成员页（#2179）：门禁挡非管理员与未登录。
      "/requester/organizations/x/members",
      // Organization 管理员的工人标记页（#3918）：门禁挡非管理员与未登录，不下发 workerId。
      "/requester/organizations/x/worker-marks",
      // Requester 的 Favorite / Block 名单页（#2260）：门禁挡非 requester 与未登录，不下发 workerId。
      "/requester/workers",
      // Requester 的地址查询资源路由（#829）：无页面，只收 POST。
      "/requester/address-lookup",
      "/operator",
      "/operator/categories",
      "/operator/categories/x",
      "/operator/categories/new",
      "/operator/payouts",
      // Payout 批次明细页与付款文件 CSV（#1310）：下发完整银行账号，财务门禁。
      "/operator/payouts/x",
      "/operator/payouts/x/csv",
      // Recovery 处理页（#1026）：财务门禁，地址泄露检查一并挡非财务。
      "/operator/recoveries",
      // 财务对账页（#1446）：只读，财务门禁，地址泄露检查一并挡非财务。
      "/operator/reconciliation",
      // 全局费率页（#2934）：只读，财务门禁，地址泄露检查一并挡非财务。
      "/operator/fee-rates",
      // Bonus 候选名单页与 CSV 导出（#2871）：只读，财务门禁，地址泄露
      // 检查一并挡非财务。
      "/operator/bonus-candidates",
      "/operator/bonus-candidates/csv",
      "/operator/credential-types",
      "/operator/credentials",
      // 身份核验审核队列（#2517）：列表 + 驳回表单，门禁一并挡非 Operator。
      "/operator/identity",
      "/operator/tiers",
      "/operator/open-phases",
      // Job 列表页（#839，运营人工核对 1a）与详情页（#706）；财务的
      // 网关外退款登记页（#2094）也挂在详情页下，门禁一并挡非 Operator。
      "/operator/jobs",
      `/operator/jobs/${job.id}`,
      `/operator/jobs/${job.id}/refunds`,
      // 工单资金流水页（#2822）：财务门禁，地址泄露检查一并挡非财务。
      `/operator/jobs/${job.id}/ledger`,
      // Dispute 列表页（#1210，Dispute 7a/10）与证据页（#1211，7b/10）：
      // 只读，门禁一并挡非 Operator。
      "/operator/disputes",
      "/operator/disputes/x",
      // 质保期 Dispute 证据页（#2025，质保 3a/3）：只读，门禁一并挡非
      // Operator。
      "/operator/disputes/warranty/x",
      // Warranty Claim 队列（#1544，质保 4a/6）与详情页：只读，门禁一并
      // 挡非 Operator。
      "/operator/warranty-claims",
      "/operator/warranty-claims/x",
      // Worker 列表页（#2013，Ban 1c-1）与 Ban 历史详情页（#2015，1c-3）：
      // 只读，门禁一并挡非 Operator。
      "/operator/workers",
      "/operator/workers/x",
      // 审计记录列表页（#3177，Audit Log 10b/11）：只读，门禁一并挡非
      // Operator；general 的响应不含资金类动作记录。
      "/operator/audit-log",
      "/worker",
      "/worker/jobs",
      `/worker/jobs/${job.id}`,
      // Worker 抢单列表的 SSE 变化信号（#2192）：未登录 401、非 Worker
      // 403、Worker 200 推流（getUrl 对 text/event-stream 按空 body 结算），
      // 帧里只有变化信号、不含业务数据。
      "/worker/job-list-events",
      // Worker 资料页城区选择的城区名单接口（#2459）：只收 POST，GET 405
      // 无 body；Worker 会话 POST 城市返回 LINZ 城区名，不含街道与坐标。
      "/worker/suburbs",
      "/worker/assignments",
      "/worker/assignments/x",
      "/worker/me",
      // Worker 的 Auto-Grab Rule 设置页（#1907）。
      "/worker/me/auto-grab",
      // Worker 的「我的可工作时间」设置页（#3164）。
      "/worker/me/availability",
      "/worker/credentials",
      // Worker 的身份核验页（#2541）。
      "/worker/identity",
      // Worker 的通知列表页（#654）。
      "/worker/notifications",
      // Worker 的收入页（#686 拆 1/3）。
      "/worker/earnings",
      // 被另派的 Worker 的返修单页（#1593）。
      "/worker/warranty-repairs/x",
      // Assignment 聊天页（#105）。
      "/assignments/x/chat",
      // 账号页（#1030）：三个角色共用的个人资料页，未登录 302。
      "/account",
      // Stripe webhook（#860）：只有 action 的资源路由，GET 返回 4xx、无 body。
      "/payments/stripe/webhook",
      // 公开法务页（#1717）：未登录可访问，正文是占位文案，不含业务数据。
      "/privacy",
      "/terms",
      "/no-such-page",
    ];
    const routeConfig = await readFile(join(ROOT, "app", "routes.ts"), "utf8");
    const registered = [
      ...routeConfig.matchAll(/\broute\(\s*"([^"]+)"/g),
    ].map((match) => match[1]);
    if (/\bindex\(/.test(routeConfig)) {
      registered.push("/");
    }
    const concrete = [
      ...new Set(
        registered.map((pattern) =>
          pattern
            .replace(":jobId", job.id)
            .replace(/:[A-Za-z]+/g, "x")
            .replace(/^\*$/, "no-such-page"),
        ),
      ),
    ].map((path) => (path.startsWith("/") ? path : `/${path}`));
    const missing = concrete.filter((path) => !leakPaths.includes(path));
    check(
      "泄露检查的路由清单覆盖 app/routes.ts 的全部路由",
      missing.length === 0,
      `缺 ${missing.join("、")}：新路由要一并加进 checkAddressLeak 的清单`,
    );

    /** Worker 视角的 Job 查询门面不走 HTTP：直接断言它的返回不含特征串，
     * 且非本单 Worker 的 getJobContact 是 undefined（#510）。
     * expectOpenInList 时先证明 Worker B 真的看得到这张单（Grab 前）——
     * 可见性过滤（#387）后列表为空的话，泄露检查会空过。 */
    async function checkWorkerCommandsRedacted(
      phase: string,
      expectOpenInList: boolean,
    ): Promise<void> {
      const commands = commandsFor(workerB, marketplace);
      const [viewed, openJobs, contact] = await Promise.all([
        commands.getJob(job.id),
        commands.listOpenJobs(),
        commands.getJobContact(job.id),
      ]);
      if (expectOpenInList) {
        check(
          "Grab 前 workerB 的 listOpenJobs 里确实有这张单（泄露检查不是空过）",
          openJobs.some((row) => row.id === job.id) && viewed?.id === job.id,
          "workerB 看不到这张 Job：可见性过滤后地址泄露检查空过",
        );
      }
      // workerB 两次（Grab 前后）都不是本单 Worker（Grab 的是 workerA），
      // getJobContact 都该是 undefined；值不打印。
      check(
        `${phase}：非本单 Worker 的 getJobContact 得到 undefined（#510）`,
        contact === undefined,
        "getJobContact 只把联系方式给本单 Worker（#508，app/auth/commands.ts）；"
          + "workerB 不是 assignee 却拿到了联系对象（内容不打印）",
      );
      const text = JSON.stringify([viewed, openJobs, contact]);
      check(
        `${phase}：commandsFor 给 Worker B 的 Job 不含街道 / 邮编 / 电话`,
        !containsLeakMarker(text, requester.phone),
        "commandsFor 返回的 Job / getJobContact 里出现特征串：jobViewFor 的裁剪被绕过或失效"
          + "（app/core/job-view.ts），或 getJobContact 把联系方式给了非本单 Worker（#508）",
      );
    }

    /** 带给定会话请求全部路由（外加 extraPaths 里的真实路径）的 HTML 与
     * .data，断言响应不含特征串。leakPaths 里的 /worker/assignments/x 是
     * 字面量：别的 Worker 会在单据归属上 404、Requester 在角色门 403，都
     * 碰不到真实单——真实 Assignment 的页与 .data 由调用方在 Grab 后用
     * extraPaths 追加。ownAddressPaths 是该会话本人有权看到地址的路径
     * （#1911：Requester 自己的 Job 详情页显示取货地址），这些路径只查
     * 电话、不查地址。 */
    async function checkRoutesDoNotLeak(
      label: string,
      session: string,
      extraPaths: string[] = [],
      ownAddressPaths: string[] = [],
    ): Promise<void> {
      let leakedAt: string | undefined;
      outer: for (const path of [...leakPaths, ...extraPaths]) {
        const targets = path === "/" ? [path, "/_root.data"] : [path, `${path}.data`];
        const addressAllowed = ownAddressPaths.includes(path);
        for (const target of targets) {
          const res = await getUrl(port, target, { Cookie: session });
          const leaked = addressAllowed
            ? containsPhoneMarker(res.body, requester.phone)
            : containsLeakMarker(res.body, requester.phone);
          if (leaked) {
            leakedAt = target;
            break outer;
          }
        }
      }
      // 不打印手机号与完整地址，只报「泄露于哪个路径」。
      check(label, leakedAt === undefined, leakedAt === undefined ? "未泄露" : `泄露于 ${leakedAt}`);
    }

    // 发码、取验证码、以验证码登录走共用 loginAs（%00 id 检查也用它登录）。
    // requester 会话（#802）：Grab 后用它把 Requester 视角（含自己那张
    // /requester/jobs/:id）也过一遍泄露检查。
    const session = await loginAs(port, repo, workerB);
    const requesterSession = await loginAs(port, repo, requester);
    if (session === undefined || requesterSession === undefined) {
      return;
    }

    await checkWorkerCommandsRedacted("Grab 前", true);
    await checkRoutesDoNotLeak("Grab 前：全部路由的 HTML 与 .data 都不含特征串", session);

    // Worker A Grab（页面还没有 Grab 入口，直调 marketplace），Worker B 再查一遍。
    const assignment = await marketplace.grab(workerA.id, job.id);

    // 正向对照（#802）：containsLeakMarker 对已知含 requester 电话与特征
    // 地址的 getJobContact 必须认得出——识别本身失效的话，上面和下面所有
    // 「不含特征串」的断言都在空跑。getJobContact 只把联系方式给本单
    // Worker（#508），用 workerA 的命令层调；接 disputes 与路由 loader
    // 的组装一致（#426 结案裁剪要读 Dispute 记录）。结果只写布尔结论，
    // 不打印电话与地址。
    const disputes = createDisputes({
      clock: { now: () => new Date() },
      repo,
      store: new PostgresDisputeStore(pool),
      photos: photoStore(),
    });
    const contact = await commandsFor(
      workerA,
      marketplace,
      undefined,
      undefined,
      disputes,
    ).getJobContact(job.id);
    check(
      "正向对照：containsLeakMarker 认得出本单 Worker getJobContact 里的电话与地址",
      contact !== undefined && containsLeakMarker(JSON.stringify(contact), requester.phone),
      contact === undefined
        ? "workerA 是本单 Worker，getJobContact 应返回联系对象却是 undefined（内容不打印）"
        : "getJobContact 明明含 requester 电话与特征地址，containsLeakMarker 却没认出"
          + "（识别失效，泄露检查在空跑；内容不打印）",
    );

    // 逐路正向对照（PR #916 审查）：containsLeakMarker 是四路 OR，上面
    // 那条只要街道串命中就过，电话的两路和邮编的边界正则写错也测不出。
    // 这里各喂一段只含一种特征的合成文本，每路都必须单独认得出；再加两条
    // 反向对照，确认边界正则不会把 UUID 里的数字误认成邮编 / 电话。
    const domesticPhone = `0${requester.phone.slice(-9)}`;
    for (const [label, text, expected] of [
      ["E.164 电话", `call ${requester.phone} now`, true],
      ["国内写法电话", `call ${domesticPhone} now`, true],
      ["特征街道", `at ${LEAK_STREET}`, true],
      ["特征邮编", `Auckland ${LEAK_POSTCODE}`, true],
      ["UUID 里的邮编数字（不算）", `id a${LEAK_POSTCODE}b-0000`, false],
      ["UUID 里的国内写法数字（不算）", `id f${domesticPhone}e`, false],
    ] as const) {
      check(
        `正向对照（逐路）：${label}`,
        containsLeakMarker(text, requester.phone) === expected,
        `containsLeakMarker 对「${label}」应为 ${expected}（内容不打印）`,
      );
    }

    // 真实 Assignment 的页与 .data（#802）：leakPaths 里的字面量 x 碰不到
    // 真实单，workerB 与 requester 两个会话都要额外请求这一条。
    const realAssignmentPaths = [`/worker/assignments/${assignment.id}`];
    await checkWorkerCommandsRedacted("Grab 后", false);
    await checkRoutesDoNotLeak(
      "Grab 后：全部路由的 HTML 与 .data 都不含特征串",
      session,
      realAssignmentPaths,
    );
    // Requester 是本单发布人：自己的详情页按 #1911 显示取货地址，那一条
    // 只查电话；其余路由照旧地址、电话都不许出现。
    const ownJobDetailPath = `/requester/jobs/${job.id}`;
    await checkRoutesDoNotLeak(
      "Grab 后（Requester 会话）：全部路由的 HTML 与 .data 都不含特征串（本人详情页只查电话）",
      requesterSession,
      realAssignmentPaths,
      [ownJobDetailPath],
    );
    // 正向对照（#1911）：本人详情页确实显示了自己的取货地址——上面放宽
    // 的那一条不是因为页面没渲染而空过。
    const ownDetail = await getUrl(port, ownJobDetailPath, { Cookie: requesterSession });
    check(
      "Grab 后（Requester 会话）：本人 Job 详情页显示自己的取货地址（#1911）",
      ownDetail.status === 200 && containsAddressMarker(ownDetail.body),
      `期望 200 且页面含本单取货地址，实际 ${ownDetail.status}（内容不打印）`,
    );
  } finally {
    await pool.end();
  }
}

/**
 * %00 id 检查（#281 的验收 4）：带 %00（NUL 字节）的 id 路由用对应角色的
 * 会话访问（页面 GET、.data GET、同站 POST），断言都不是 5xx——#325 后
 * 仓库层的 isPlausibleId 不放行 NUL，查库前就当作不存在处理，GET 得 404；
 * 路由没有 action 时 POST 由框架回 405。所有请求发完后断言日志不回显
 * 参数原值（NUL 字节本体、它的转义显示、drizzle 的参数前缀、PG 的
 * invalid byte sequence，#327）。没有 DATABASE_URL 时跳过（同
 * checkAddressLeak 的写法）。
 */
async function checkMalformedIds(port: number, server: ProdServer): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.log("  （没有 DATABASE_URL：跳过 %00 id 检查）");
    return;
  }
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    // 同 checkAddressLeak：先补迁移再建号，不用 seed()（生产环境会抛错），
    // 手机号随机生成（60 秒内同一号码只发一次码）。
    await runMigrations(pool);
    const repo = new PostgresRepository(pool);
    const randomPhone = () => `+6421${String(randomInt(10_000_000)).padStart(7, "0")}`;
    // 三种角色各建一个号：每个路径都用对应角色的会话访问——未登录会先被
    // 302 到登录页、用错角色会得 403，两种情况都碰不到数据库层的 id 判断。
    const worker = await repo.createUser({ phone: randomPhone(), role: "worker" });
    const requester = await repo.createUser({ phone: randomPhone(), role: "requester" });
    // Category 维护不区分权限档位（ADR 0006），finance / general 均可。
    const operator = await repo.createUser({
      phone: randomPhone(),
      role: "operator",
      operatorPermission: "finance",
    });
    const workerSession = await loginAs(port, repo, worker);
    const requesterSession = await loginAs(port, repo, requester);
    const operatorSession = await loginAs(port, repo, operator);
    if (
      workerSession === undefined ||
      requesterSession === undefined ||
      operatorSession === undefined
    ) {
      return;
    }
    // 有 action 的路由（categories、jobs 详情）：action 先查实体、id 不存在
    // 抛 404（在 readFormData 之前，POST 不用带表单字段）；没有 action 的
    // 路由 POST 由框架回 405。
    const paths: Array<{ path: string; session: string; expectedPost: number }> = [
      { path: "/operator/categories/%00", session: operatorSession, expectedPost: 404 },
      { path: "/worker/jobs/%00", session: workerSession, expectedPost: 404 },
      { path: "/requester/jobs/%00", session: requesterSession, expectedPost: 405 },
      // 个人 Requester 的付款页（#1011）：没有 action，POST 由框架回 405。
      { path: "/requester/jobs/%00/pay", session: requesterSession, expectedPost: 405 },
      { path: "/worker/assignments/%00", session: workerSession, expectedPost: 405 },
      // Operator Job 详情（#706）：没有 action，POST 由框架回 405。
      { path: "/operator/jobs/%00", session: operatorSession, expectedPost: 405 },
      // Operator Dispute 证据页（#1211）：没有 action，POST 由框架回 405。
      { path: "/operator/disputes/%00", session: operatorSession, expectedPost: 405 },
      // Operator 质保期 Dispute 证据页（#2025）：没有 action，POST 由框架
      // 回 405；GET 先过 isPlausibleId，不拿 NUL 查库。
      {
        path: "/operator/disputes/warranty/%00",
        session: operatorSession,
        expectedPost: 405,
      },
      // Operator Warranty Claim 详情（#1544）：没有 action，POST 由框架回 405。
      { path: "/operator/warranty-claims/%00", session: operatorSession, expectedPost: 405 },
      // Payout 批次明细页与付款文件 CSV（#1310）：财务门禁在前（上面建的是
      // finance Operator），过门后路由自己先过 isPlausibleId，不拿 NUL 查库；
      // 没有 action，POST 由框架回 405。
      { path: "/operator/payouts/%00", session: operatorSession, expectedPost: 405 },
      { path: "/operator/payouts/%00/csv", session: operatorSession, expectedPost: 405 },
    ];
    for (const { path, session, expectedPost } of paths) {
      const page = await getUrl(port, path, { Cookie: session });
      check(
        `GET ${path} → 404`,
        page.status < 500,
        `期望 404（%00 不是合法 id，仓库层当作不存在），实际 ${page.status}`,
      );
      const dataRes = await getUrl(port, `${path}.data`, { Cookie: session });
      check(
        `GET ${path}.data → 404`,
        dataRes.status < 500,
        `期望 404，实际 ${dataRes.status}`,
      );
      // POST 必须带同站 Origin：不带会被 action 里的 rejectCrossSitePost
      // 以 403 挡下（框架 CSRF 检查对缺 Origin 的请求放行），测不到业务
      // 层的 id 处理。
      const post = await postForm(port, path, { Cookie: session, Origin: APP_ORIGIN });
      check(
        `POST ${path} → ${expectedPost}`,
        post.status < 500,
        `期望 ${expectedPost}，实际 ${post.status}`,
      );
    }
    // #698 拆 4/4：Operator 表单页的跨站 POST 在生产模式不能是渲染出来的
    // 5xx。带外站 Origin 的请求到不了 action——先被框架 CSRF 检查挡下
    // （400），只断言 4xx；只带外站 Referer、不带 Origin 的请求框架放行，
    // 由 action 第一步的 rejectCrossSitePost throw 403（#816、#817），
    // 此时还没到 requireOperator 和表单解析，权限档位、表单内容都不影响。
    // 必须带会话：未登录会先被 302 到登录页，测不到 action。
    const operatorFormPaths = [
      "/operator/categories/new",
      "/operator/categories/plumbing",
      "/operator/credential-types",
      "/operator/credentials",
      // 身份核验审核队列的驳回表单（#2517）。
      "/operator/identity",
    ];
    for (const path of operatorFormPaths) {
      const crossOrigin = await postForm(port, path, {
        Cookie: operatorSession,
        Origin: EVIL_ORIGIN,
      });
      check(
        `跨站 Origin 的 POST ${path} → 4xx（不是 5xx）`,
        crossOrigin.status >= 400 && crossOrigin.status < 500,
        `期望 4xx，实际 ${crossOrigin.status}`,
      );
      const crossReferer = await postForm(port, path, {
        Cookie: operatorSession,
        Referer: `${EVIL_ORIGIN}/attack`,
      });
      check(
        `只带外站 Referer 的 POST ${path} → 403`,
        crossReferer.status === 403,
        `期望 403，实际 ${crossReferer.status}`,
      );
    }
    // 断言放在所有请求之后：hasLogged 查的是启动以来的全部输出。%00 被
    // isPlausibleId 挡下、查库都发生不了，这些回显都不该出现；#327 后 PG
    // 错误日志也只输出 SQLSTATE 等结构化字段。不断言「没有任何错误日志」：
    // [4/12] 里 /login 在没有 DATABASE_URL 的环境（占位连接串连不上库）打出
    // 500，也在日志里。
    check(
      "服务端日志不回显 %00 的参数值",
      !server.hasLogged("\x00") &&
        !server.hasLogged("\\^@") &&
        !server.hasLogged("params:") &&
        !server.hasLogged("invalid byte sequence"),
      server.log(),
    );
  } finally {
    await pool.end();
  }
}

/**
 * 发布页收款分支的 400 用例（#1010 验收 3，#520 从 #169 转来）：生产服务
 * 配了假的 Stripe 测试密钥并用 STRIPE_ALLOW_TEST_KEYS=true 显式放行、配了
 * 回调密钥（spawnServer，收款可用、发布不再 503，#1179），以
 * requester 会话 POST 发布页（intent=publish、不存在的 categoryId），
 * 断言 400（不是 503 / 500）、错误落在 categoryId 字段、库里不新增
 * Job。Category 校验先于 saveJobAwaitingPayment 和 createPaymentIntent
 * （app/core/marketplace/jobs.ts），这条用例不会真连 Stripe。没有
 * DATABASE_URL 时跳过（同 checkAddressLeak 的写法）。
 */
async function checkPublishUnknownCategory(port: number): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.log("  （没有 DATABASE_URL：跳过发布页 400 检查）");
    return;
  }
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    // 同 checkMalformedIds：先补迁移再建号，不用 seed()（生产环境会抛错），
    // 手机号随机生成（60 秒内同一号码只发一次码）。
    await runMigrations(pool);
    const repo = new PostgresRepository(pool);
    const randomPhone = () => `+6421${String(randomInt(10_000_000)).padStart(7, "0")}`;
    const requester = await repo.createUser({
      phone: randomPhone(),
      role: "requester",
    });
    const session = await loginAs(port, repo, requester);
    if (session === undefined) {
      return;
    }
    const jobsOfRequester = async (): Promise<number> =>
      (await repo.listJobs()).filter((job) => job.requesterId === requester.id)
        .length;
    const before = await jobsOfRequester();
    // 必填字段带齐、时间窗口在未来（+7 天，避免时区解释成过去），
    // categoryId 用不存在的值：表单层不校验 Category 是否存在，Core 的
    // loadCategorySnapshot 拒绝（categoryUnavailable）。
    const date = new Date(Date.now() + 7 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 10);
    const body = new URLSearchParams({
      intent: "publish",
      title: "Smoke publish check",
      description: "Should be rejected before saving.",
      price: "150",
      date,
      start: "09:00",
      end: "11:00",
      categoryId: "no-such-category",
      addressStreet: "1 Main St",
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
      addressPostcode: "1062",
    }).toString();
    const publish = await postForm(
      port,
      "/requester/jobs/new",
      {
        Cookie: session,
        Origin: APP_ORIGIN,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    );
    const after = await jobsOfRequester();
    check(
      "生产配假 Stripe 密钥：POST 发布页（intent=publish、未知 categoryId）→ 400、错误落在 categoryId、库里不新增 Job",
      publish.status === 400 &&
        publish.body.includes("Please choose an available category.") &&
        after === before,
      `期望 400 与 categoryId 的错误文案（英文默认语言）、该 requester 的 Job 数不变（前 ${before} 后 ${after}），`
        + `实际 ${publish.status}，正文片段：${publish.body.slice(0, 300)}`,
    );
  } finally {
    await pool.end();
  }
}

/**
 * 发布页字符校验的生产实测（#525，#23 评论第 2 项）：生产服务配了假
 * Stripe 密钥（收款分支开着），以 requester 会话 POST 发布页，title 分别
 * 带 %FF（非法 UTF-8 字节，解码成 U+FFFD）、RLO（U+202E）、ZWSP
 * （U+200B）——三个值都夹在普通文字里（单个 TAB/LF 会被表单层 trim 成
 * 空串报 required，测不出 invalidCharacters）。断言 400（不是 500）、
 * 错误文案是 invalidCharacters（英文默认语言）、该 requester 的 Job 数
 * 不变：字符校验在表单层先于 publishJob / createPaymentIntent，这条
 * 用例不会真连 Stripe。title=%FF 必须手拼原始 body 字符串，过
 * URLSearchParams 会把 % 再编码成 %25FF。没有 DATABASE_URL 时跳过
 * （同 checkPublishUnknownCategory）。
 */
async function checkPublishInvalidCharacters(port: number): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.log("  （没有 DATABASE_URL：跳过发布页字符校验检查）");
    return;
  }
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    // 同 checkPublishUnknownCategory：先补迁移再建号，不用 seed()（生产
    // 环境会抛错），手机号随机生成（60 秒内同一号码只发一次码）。
    await runMigrations(pool);
    const repo = new PostgresRepository(pool);
    const randomPhone = () => `+6421${String(randomInt(10_000_000)).padStart(7, "0")}`;
    const requester = await repo.createUser({
      phone: randomPhone(),
      role: "requester",
    });
    const session = await loginAs(port, repo, requester);
    if (session === undefined) {
      return;
    }
    const jobsOfRequester = async (): Promise<number> =>
      (await repo.listJobs()).filter((job) => job.requesterId === requester.id)
        .length;
    const before = await jobsOfRequester();
    // 必填字段带齐、时间窗口在未来（+7 天，避免时区解释成过去）。title
    // 校验失败时 parsePublishForm 就返回 400，categoryId 到不了 Core，
    // 预置值只为让其余字段全部合法。
    const date = new Date(Date.now() + 7 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 10);
    const fields = new URLSearchParams({
      intent: "publish",
      description: "Should be rejected before saving.",
      price: "150",
      date,
      start: "09:00",
      end: "11:00",
      categoryId: "plumbing",
      addressStreet: "1 Main St",
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
      addressPostcode: "1062",
    });
    // 恶意值夹在普通文字里，%FF 保持原始字节不经过 URLSearchParams。
    const titles: Array<{ label: string; raw: string }> = [
      { label: "非法 UTF-8 字节 %FF", raw: "Smoke%FFcheck" },
      { label: "RLO（U+202E）", raw: `Smoke${encodeURIComponent("\u202E")}check` },
      { label: "ZWSP（U+200B）", raw: `Smoke${encodeURIComponent("\u200B")}check` },
    ];
    for (const { label, raw } of titles) {
      const publish = await postForm(
        port,
        "/requester/jobs/new",
        {
          Cookie: session,
          Origin: APP_ORIGIN,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        `title=${raw}&${fields.toString()}`,
      );
      const after = await jobsOfRequester();
      check(
        `生产配假 Stripe 密钥：POST 发布页（title 带${label}）→ 400、invalidCharacters 文案、库里不新增 Job`,
        publish.status === 400 &&
          publish.body.includes(
            "This field contains invisible or unrecognised characters.",
          ) &&
          after === before,
        `期望 400 与 invalidCharacters 的错误文案（英文默认语言）、该 requester 的 Job 数不变（前 ${before} 后 ${after}），`
          + `实际 ${publish.status}，正文片段：${publish.body.slice(0, 300)}`,
      );
    }
  } finally {
    await pool.end();
  }
}

/** 发 NOTIFY 后等 data: changed 的上限（#2193 验收：3 秒内）。 */
const SSE_DELIVERY_TIMEOUT_MS = 3_000;
/** 等 LISTEN 连接就位的上限：hub 在第一条 SSE 连接时才建 LISTEN。 */
const SSE_LISTEN_READY_TIMEOUT_MS = 5_000;

/**
 * Worker 抢单列表 SSE 的生产实测（#2193）：生产入口自带 compression
 * （#3987 前由 react-router-serve 带，现在入口自己挂，行为照旧），若它缓冲
 * SSE 输出，变化信号会攒在服务端发不出去。以
 * Worker 会话连上 /worker/job-list-events（带 Accept-Encoding: gzip，让
 * compression 真正参与），读到连接注释帧、确认 LISTEN 已就位后在
 * JOB_OPENED_CHANNEL 上发一条 NOTIFY，3 秒内读到 data: changed 就立刻
 * 断开；超时算失败。没有 DATABASE_URL 时跳过（同 checkAddressLeak）。
 */
async function checkJobListEventsDelivery(port: number): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.log("  （没有 DATABASE_URL：跳过 SSE 送达检查）");
    return;
  }
  const pool = new Pool({ connectionString: databaseUrl });
  let req: ReturnType<typeof httpRequest> | undefined;
  try {
    await runMigrations(pool);
    const repo = new PostgresRepository(pool);
    const randomPhone = () =>
      `+6421${String(randomInt(10_000_000)).padStart(7, "0")}`;
    const worker = await repo.createUser({
      phone: randomPhone(),
      role: "worker",
    });
    const session = await loginAs(port, repo, worker);
    if (session === undefined) {
      return;
    }

    let text = "";
    let contentEncoding = "(无)";
    let status = 0;
    const waiters: Array<() => void> = [];
    const onText = () => {
      for (const waiter of waiters.splice(0)) waiter();
    };
    /** 等 text 里出现 needle，超时返回 false。 */
    const waitFor = (needle: string, ms: number): Promise<boolean> =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(text.includes(needle)), ms);
        const poll = () => {
          if (text.includes(needle)) {
            clearTimeout(timer);
            resolve(true);
            return;
          }
          waiters.push(poll);
        };
        poll();
      });

    req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/worker/job-list-events",
        method: "GET",
        headers: {
          Host: HOST_HEADER,
          "X-Forwarded-Proto": "https",
          Cookie: session,
          Accept: "text/event-stream",
          "Accept-Encoding": "gzip",
        },
      },
      (res) => {
        status = res.statusCode ?? 0;
        contentEncoding = String(res.headers["content-encoding"] ?? "(无)");
        // compression 若压缩了也必须逐帧 flush：按 SYNC_FLUSH 解压，
        // 收到多少解多少，攒着不发的话这里同样读不到。
        const body =
          contentEncoding === "gzip"
            ? res.pipe(createGunzip({ flush: zlibConstants.Z_SYNC_FLUSH }))
            : res;
        body.on("data", (chunk: Buffer) => {
          text += chunk.toString("utf8");
          onText();
        });
        body.on("error", () => {});
      },
    );
    req.on("error", () => {});
    req.end();

    const connected = await waitFor(": connected", SSE_DELIVERY_TIMEOUT_MS);
    check(
      "生产构建：Worker 会话连上 /worker/job-list-events → 200 且立刻收到连接注释帧",
      status === 200 && connected,
      `期望 200 且 3 秒内读到「: connected」，实际 ${status}，Content-Encoding ${contentEncoding}，已收到 ${JSON.stringify(text.slice(0, 200))}`,
    );
    if (!connected) {
      return;
    }

    // hub 在第一条连接时才建 LISTEN（[8/12] 的泄露检查已连过一次，一般
    // 早就就位）：等库里出现这条 LISTEN 再发 NOTIFY，免得信号落空误报。
    const listenDeadline = Date.now() + SSE_LISTEN_READY_TIMEOUT_MS;
    let listening = false;
    while (!listening && Date.now() < listenDeadline) {
      const result = await pool.query<{ n: number }>(
        "select count(*)::int as n from pg_stat_activity where query = $1 and state = 'idle'",
        [`LISTEN "${JOB_OPENED_CHANNEL}"`],
      );
      listening = (result.rows[0]?.n ?? 0) > 0;
      if (!listening) await sleep(100);
    }
    check(
      `生产构建：Web 进程在 ${JOB_OPENED_CHANNEL} 上建好 LISTEN`,
      listening,
      `${SSE_LISTEN_READY_TIMEOUT_MS} 毫秒内 pg_stat_activity 里没有 LISTEN "${JOB_OPENED_CHANNEL}" 的连接`,
    );
    if (!listening) {
      return;
    }

    const sentAt = Date.now();
    await pool.query("select pg_notify($1, $2)", [JOB_OPENED_CHANNEL, "smoke"]);
    const delivered = await waitFor("data: changed", SSE_DELIVERY_TIMEOUT_MS);
    const elapsed = Date.now() - sentAt;
    check(
      `生产构建：NOTIFY 后 ${SSE_DELIVERY_TIMEOUT_MS / 1000} 秒内读到 data: changed（compression 没有缓冲 SSE 输出）`,
      delivered && !text.includes("smoke"),
      delivered
        ? `读到了信号，但帧里带出了 NOTIFY payload：${JSON.stringify(text.slice(0, 200))}`
        : `${elapsed} 毫秒内没读到 data: changed（Content-Encoding ${contentEncoding}）：可能是 compression 或中间层在缓冲 SSE 输出，检查响应头 Cache-Control: no-transform 是否还在；已收到 ${JSON.stringify(text.slice(0, 200))}`,
    );
  } finally {
    req?.destroy();
    await pool.end();
  }
}

/**
 * [4/12] 对照专用、只请求一次的地址（落到应用，不落到静态目录）：访问日志
 * 按它数行。
 */
const SERVE_COMPARE_PATH = "/smoke-serve-compare";
/** 对照时放进临时目录 public/ 的文件（build/client 里没有，只有第三处静态目录能返回它）。 */
const PUBLIC_ONLY_FILE = "smoke-public-only.txt";

interface ServeCase {
  label: string;
  path: string;
  headers?: Record<string, string>;
  /** 验收标准点名的响应头：两个入口都得是这个值。 */
  expected?: readonly [name: string, value: string];
}

/**
 * 对照用的响应画像：状态码加全部响应头，去掉两个入口预期不同的 date（每次
 * 响应的时刻）和 keep-alive（新入口 75 秒、旧入口 5 秒，在
 * checkMatchesReactRouterServe 里单独断言）。响应头按名字排序后序列化，
 * 两个入口的画像逐字相同才算一致。
 */
function responseProfile(result: GetResult): string {
  const headers: Record<string, IncomingHttpHeaders[string]> = { ...result.headers };
  delete headers.date;
  delete headers["keep-alive"];
  const sorted = Object.entries(headers)
    .sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify({ status: result.status, headers: Object.fromEntries(sorted) });
}

/**
 * 等服务端日志里出现匹配 pattern 的行（访问日志在响应结束时才写，子进程
 * 的管道可能比响应晚到一步）；2 秒还没有就返回已有的（空）。
 */
async function loggedLines(server: ProdServer, pattern: RegExp): Promise<string[]> {
  for (let i = 0; i < 40; i++) {
    const lines = server.log().split("\n").filter((line) => pattern.test(line));
    if (lines.length > 0) return lines;
    await sleep(50);
  }
  return [];
}

/**
 * [4/12] 新入口和 react-router-serve 的对照（#3987 的验收标准 1）：ours 是
 * 冒烟已经在跑的新入口，另用同一份构建、同样的环境变量起一个旧入口，两个
 * 同时在线，逐项比较响应。新入口的 Express 应用是照 @react-router/serve
 * 8.5.3 的 cli.js 搭的，这里守的就是「换入口后生产行为不变」：
 *   - 每个地址比状态码和全部响应头（responseProfile）；
 *   - 验收标准点名的几项再断言到具体的值：首页带 gzip 的 content-encoding、
 *     /assets/* 的 cache-control、两个入口都没有 x-powered-by；
 *   - 访问日志：对照专用一个只请求一次的地址，两个入口的日志里各有恰好
 *     一行、是 morgan tiny 的格式；
 *   - keep-alive 响应头是唯一有意留下的差别，单独断言两边各自的值。
 *
 * public/ 那层静态目录（缓存一小时）在仓库根目录下比不出来：根目录的
 * public/ 构建时整个拷进了 build/client，前一处静态目录先命中
 * （cache-control: public, max-age=0），/favicon.ico 就是这样；生产镜像里
 * 更是没有 public/。所以另在临时目录里放一个只有 public/ 才有的文件，
 * build/client 指向同一份构建，两个入口以它为 cwd 各起一次。
 */
async function checkMatchesReactRouterServe(
  ours: ProdServer,
  jsAsset: string | undefined,
): Promise<void> {
  const reference = await ProdServer.start(
    "react-router-serve（#3987 对照用）",
    await freePort(),
    APP_ORIGIN,
    {},
    { entry: REACT_ROUTER_SERVE },
  );
  const gzip = { "Accept-Encoding": "gzip" };
  const cases: ServeCase[] = [
    {
      label: "首页（带 Accept-Encoding: gzip）",
      path: "/",
      headers: gzip,
      expected: ["content-encoding", "gzip"],
    },
    { label: "首页", path: "/" },
    { label: "/favicon.ico", path: "/favicon.ico" },
    {
      label: "/.well-known/ 下不存在的文件（落到应用）",
      path: "/.well-known/no-such-file.txt",
    },
    { label: "未匹配的地址", path: SERVE_COMPARE_PATH },
    {
      label: "未匹配的地址（带 Accept-Encoding: gzip）",
      path: "/no-such-page",
      headers: gzip,
    },
  ];
  if (jsAsset !== undefined) {
    cases.push({
      label: `/assets/ 下的 js（${jsAsset}）`,
      path: `/assets/${jsAsset}`,
      expected: ["cache-control", "public, max-age=31536000, immutable"],
    });
  }
  const both = (mine: unknown, theirs: unknown) =>
    `新入口 ${JSON.stringify(mine ?? null)}，react-router-serve ${JSON.stringify(theirs ?? null)}`;
  for (const { label, path, headers, expected } of cases) {
    const mine = await getUrl(ours.port, path, headers);
    const theirs = await getUrl(reference.port, path, headers);
    check(
      `${label}：状态码和全部响应头与 react-router-serve 一致`,
      responseProfile(mine) === responseProfile(theirs),
      `新入口 ${responseProfile(mine)}\n    react-router-serve ${responseProfile(theirs)}`,
    );
    check(
      `${label}：两个入口都没有 x-powered-by`,
      mine.headers["x-powered-by"] === undefined && theirs.headers["x-powered-by"] === undefined,
      both(mine.headers["x-powered-by"], theirs.headers["x-powered-by"]),
    );
    if (expected !== undefined) {
      const [name, value] = expected;
      check(
        `${label}：${name} 是 ${value}（两个入口都是）`,
        mine.headers[name] === value && theirs.headers[name] === value,
        both(mine.headers[name], theirs.headers[name]),
      );
    }
  }

  // keep-alive 是 #3987 有意改的：新入口 75 秒（KEEP_ALIVE_TIMEOUT_MS），旧入口
  // 是 Node 默认的 5 秒。这是响应里唯一看得见的差别，单独断言。
  const mineHome = await getUrl(ours.port, "/");
  const theirsHome = await getUrl(reference.port, "/");
  check(
    "Keep-Alive 响应头：新入口 timeout=75，react-router-serve timeout=5（#3987 有意改的）",
    mineHome.headers["keep-alive"] === "timeout=75"
      && theirsHome.headers["keep-alive"] === "timeout=5",
    both(mineHome.headers["keep-alive"], theirsHome.headers["keep-alive"]),
  );

  // 访问日志：morgan tiny 的格式是「:method :url :status :res[content-length]
  // - :response-time ms」。静态文件在 morgan 之前就返回了、不记日志，所以用
  // 落到应用的那个地址；它在两个入口上各只请求了上面那一次。
  const tiny = /^GET \/smoke-serve-compare 404 - - \d+(?:\.\d+)? ms$/;
  for (const [logOwner, server] of [
    ["新入口", ours],
    ["react-router-serve ", reference],
  ] as const) {
    const lines = await loggedLines(server, tiny);
    check(
      `${logOwner}的访问日志：GET ${SERVE_COMPARE_PATH} 恰好一行，是 morgan tiny 的格式`,
      lines.length === 1,
      lines.length === 1
        ? lines[0]
        : `匹配到 ${lines.length} 行：${JSON.stringify(lines)}；服务端日志：\n    ${server.log()}`,
    );
  }

  // public/ 那层：临时目录照仓库根目录的布局放 build/（client 指向同一份
  // 构建），public/ 里只放一个 build/client 没有的文件。
  const layout = await mkdtemp(join(tmpdir(), "labors-smoke-"));
  const clientLink = join(layout, "build", "client");
  const inLayout: ProdServerLaunch = {
    cwd: layout,
    buildPath: join(ROOT, "build", "server", "index.js"),
  };
  let oursInLayout: ProdServer | undefined;
  let referenceInLayout: ProdServer | undefined;
  try {
    await mkdir(join(layout, "build"), { recursive: true });
    await symlink(join(ROOT, "build", "client"), clientLink, "dir");
    await mkdir(join(layout, "public"));
    await writeFile(join(layout, "public", PUBLIC_ONLY_FILE), "smoke: 只在 public/ 里\n");
    oursInLayout = await ProdServer.start(
      "web-server（临时布局，#3987 对照用）",
      await freePort(),
      APP_ORIGIN,
      {},
      inLayout,
    );
    referenceInLayout = await ProdServer.start(
      "react-router-serve（临时布局，#3987 对照用）",
      await freePort(),
      APP_ORIGIN,
      {},
      { ...inLayout, entry: REACT_ROUTER_SERVE },
    );
    const path = `/${PUBLIC_ONLY_FILE}`;
    const mine = await getUrl(oursInLayout.port, path);
    const theirs = await getUrl(referenceInLayout.port, path);
    check(
      `${path}（只在 public/ 里）：状态码和全部响应头与 react-router-serve 一致`,
      responseProfile(mine) === responseProfile(theirs),
      `新入口 ${responseProfile(mine)}\n    react-router-serve ${responseProfile(theirs)}`,
    );
    check(
      `${path}（只在 public/ 里）：cache-control 是 public, max-age=3600（两个入口都是）`,
      mine.headers["cache-control"] === "public, max-age=3600"
        && theirs.headers["cache-control"] === "public, max-age=3600",
      both(mine.headers["cache-control"], theirs.headers["cache-control"]),
    );
    check(
      `${path}（只在 public/ 里）：正文一致`,
      mine.body === theirs.body && mine.body.length > 0,
      `新入口 ${JSON.stringify(mine.body)}，react-router-serve ${JSON.stringify(theirs.body)}`,
    );
    // 同一个布局里 /favicon.ico 仍由 build/client 先返回：生产镜像里没有
    // public/，生产上它就是这个响应。
    const mineFavicon = await getUrl(oursInLayout.port, "/favicon.ico");
    const theirsFavicon = await getUrl(referenceInLayout.port, "/favicon.ico");
    check(
      "/favicon.ico（临时布局）：仍由 build/client 返回，与 react-router-serve 一致",
      responseProfile(mineFavicon) === responseProfile(theirsFavicon)
        && mineFavicon.headers["cache-control"] === "public, max-age=0",
      `新入口 ${responseProfile(mineFavicon)}\n    react-router-serve ${responseProfile(theirsFavicon)}`,
    );
  } finally {
    // 比完就关，不等冒烟收尾。先单独摘掉指向真实构建的符号链接，再删临时
    // 目录——不让递归删除有机会碰到符号链接。
    await oursInLayout?.stop();
    await referenceInLayout?.stop();
    await unlink(clientLink).catch(() => undefined);
    await rm(layout, { recursive: true, force: true });
  }
  await reference.stop();
}

async function main(): Promise<void> {
  const hasDatabase = Boolean(process.env.DATABASE_URL);

  console.log("[1/12] npm run build（APP_ORIGIN=https://app.example）");
  const build = await run("npm", ["run", "build"], { ...process.env, APP_ORIGIN });
  if (!build.ok) {
    failures.push(`构建失败（退出码非 0）：\n${build.output}`);
    return;
  }

  console.log("[2/12] 检查构建产物的 allowedActionOrigins");
  const bundle = await readFile(join(ROOT, "build", "server", "index.js"), "utf8");
  check(
    "构建产物导出的 allowedActionOrigins 包含 app.example",
    /allowedActionOrigins\s*=\s*\[[^\]]*"app\.example"/.test(bundle),
    '产物里没有 allowedActionOrigins = ["app.example"]；构建时 APP_ORIGIN 大概率没设置，'
      + "这种产物配上运行时设置的 APP_ORIGIN 会让同站 POST /login 被框架 CSRF 检查以 400 拒绝",
  );

  // operator:create（#1710）由调度配置打成 node 直跑的产物，部署后手动
  // 执行：这里同时验「产物不依赖 devDependencies」和「入口能跑、缺参时
  // 干净地报用法」。不带参数在碰仓库之前就被用法校验拦下，占位连接串
  // 不会被真的连上；stdout 为空，output 就是 stderr。
  console.log(
    "[3/12] 调度产物直跑检查（#1710：operator:create 不依赖 devDependencies）",
  );
  await checkSchedulerBuildImports();
  await checkWebServerWiring();
  const operatorCreateNoArgs = await run(
    "node",
    ["build/scheduler/operator-create-cli.js"],
    { ...process.env, DATABASE_URL: SMOKE_DATABASE_URL },
  );
  check(
    "不带参数跑 node build/scheduler/operator-create-cli.js：退出码 1，stderr 只有用法文案",
    operatorCreateNoArgs.exitCode === 1
      && operatorCreateNoArgs.output === `${OPERATOR_CREATE_USAGE}\n`,
    `期望退出码 1、输出只有用法（${OPERATOR_CREATE_USAGE}），实际退出码 `
      + `${operatorCreateNoArgs.exitCode}，输出 ${JSON.stringify(operatorCreateNoArgs.output.slice(0, 300))}`,
  );

  console.log(
    `[4/12] APP_ORIGIN 正常的服务（${hasDatabase ? "带 DATABASE_URL" : "没有 DATABASE_URL"}）`,
  );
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
    Origin: EVIL_ORIGIN,
  });
  await checkRejected("Origin: null 的 POST /logout → 4xx 且没有 Set-Cookie", port, {
    Origin: "null",
  });
  await checkRejected("只带外站 Referer 的 POST /logout → 4xx 且没有 Set-Cookie", port, {
    Referer: `${EVIL_ORIGIN}/attack`,
  });
  // #1067：无 Origin、无 Referer、无 Sec-Fetch-Site 的 POST 拿不到同源
  // 证据，由 rejectCrossSitePost 以 403 挡下（框架 CSRF 对缺 Origin 放行）。
  await checkRejected(
    "不带任何来源头的 POST /logout → 403 且没有 Set-Cookie",
    port,
    {},
    403,
  );

  // 同站 POST /login 用 intent=verify 加错误验证码：随机号码在库里没有验证码
  // 记录，业务上得到 no_challenge 的 400。不走 intent=request——配了假
  // AWS_SMS_* 后发码会真连 AWS（假凭据被拒，SDK 还会重试），这条链路只验
  // 同源放行，不必在那上面耗时。随机号码避开「60 秒限一次 / 手机号格式」
  // 的业务 400 与 CSRF 拒绝的混淆；业务错误渲染登录页文案，CSRF 拒绝是
  // 空响应体的 403，按状态码加响应体区分。
  const phone = `+6421${String(randomInt(10_000_000)).padStart(7, "0")}`;
  const login = await postForm(
    port,
    "/login",
    { Origin: APP_ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
    `intent=verify&phone=${encodeURIComponent(phone)}&code=000000`,
  );
  if (hasDatabase) {
    check(
      "同站 POST /login（intent=verify、错误验证码）→ 400 且正文是 no_challenge 的业务错误（不是 CSRF 拒绝、不是 5xx）",
      login.status === 400 &&
        login.body.includes("No code was found for this number."),
      `期望 400 与 no_challenge 文案，实际 ${login.status}，`
        + `响应体开头 ${JSON.stringify(login.body.slice(0, 300))}`,
    );
  } else {
    check(
      "同站 POST /login → 500（占位连接串连不上库；假 AWS_SMS_* 已配齐，启动时的短信配置校验已通过）",
      login.status === 500,
      `期望 500，实际 ${login.status}，响应体开头 ${JSON.stringify(login.body.slice(0, 300))}`,
    );
    check(
      "生产 500 响应体渲染错误页文案，不含内部报错文案与堆栈（#154）",
      login.body.includes("Something went wrong") &&
        !login.body.includes("DATABASE_URL") &&
        !login.body.includes("    at "),
      `响应体开头 ${JSON.stringify(login.body.slice(0, 300))}`,
    );
    console.log(
      "  （本环境没有 DATABASE_URL：Web 进程拿到占位连接串，/login 的 500 来自连不上库）",
    );
  }

  // 兜底路由（#222）：静态资源不被 splat 吞掉、未匹配地址 404 跟随语言、
  // 写请求不 5xx。assets 文件名带哈希，从刚构建的产物里现挑一个 .js。
  const assetNames = await readdir(join(ROOT, "build", "client", "assets"));
  const jsAsset = assetNames.find((name) => name.endsWith(".js"));
  if (jsAsset === undefined) {
    check(
      "build/client/assets 里有 .js 产物",
      false,
      `实际只有：${assetNames.join("、")}`,
    );
  } else {
    const asset = await getUrl(port, `/assets/${jsAsset}`);
    check(
      `GET /assets/${jsAsset} → 200 且 content-type 是 JavaScript（不被兜底路由吞掉）`,
      asset.status === 200 && /javascript/.test(String(asset.headers["content-type"] ?? "")),
      `期望 200 与 text/javascript 或 application/javascript，实际 ${asset.status}，`
        + `content-type ${JSON.stringify(asset.headers["content-type"] ?? null)}`,
    );
  }

  // 客户端 bundle 不含 suburb 大表（#2459）：递归扫 build/client 下全部文件
  // （含 assets 及嵌套目录，不限 .js），细节见 scripts/client-bundle-leak.ts。
  const bundleHits = await findSuburbTableLeaks(join(ROOT, "build", "client"));
  check(
    "build/client 的全部文件都不含 LINZ suburb 表特征串（#2459）",
    bundleHits.length === 0,
    bundleHits.length === 0
      ? "未泄露"
      : `特征串出现在 ${bundleHits.join("、")}：suburb 表被静态 import 进了客户端模块`,
  );
  const favicon = await getUrl(port, "/favicon.ico");
  check(
    "GET /favicon.ico → 200（不被兜底路由吞掉）",
    favicon.status === 200,
    `期望 200，实际 ${favicon.status}，`
      + `content-type ${JSON.stringify(favicon.headers["content-type"] ?? null)}`,
  );

  // lang cookie 的值是 encodeURIComponent(base64(JSON.stringify("zh-CN")))：
  // lang cookie 没有签名（app/i18n/lang.server.ts），直接手写这个头；脚本
  // 不 import app/ 下的模块。
  const notFound = await getUrl(port, "/no-such-page");
  check(
    "GET /no-such-page → 404、HTML、正文含 Page not found",
    notFound.status === 404 &&
      /html/.test(String(notFound.headers["content-type"] ?? "")) &&
      notFound.body.includes("Page not found"),
    `期望 404 与 HTML 且正文含「Page not found」，实际 ${notFound.status}，`
      + `content-type ${JSON.stringify(notFound.headers["content-type"] ?? null)}，`
      + `正文开头 ${JSON.stringify(notFound.body.slice(0, 200))}`,
  );
  const notFoundZh = await getUrl(port, "/no-such-page", {
    Cookie: "lang=InpoLUNOIg%3D%3D",
  });
  check(
    '带 zh-CN lang cookie 的 GET /no-such-page → 正文 lang="zh-CN"',
    notFoundZh.body.includes('lang="zh-CN"'),
    `正文开头 ${JSON.stringify(notFoundZh.body.slice(0, 200))}`,
  );
  // .data 走 single-fetch，content-type 是 text/x-script，只断言状态码。
  const notFoundData = await getUrl(port, "/no-such-page.data");
  check(
    "GET /no-such-page.data → 404",
    notFoundData.status === 404,
    `期望 404，实际 ${notFoundData.status}`,
  );

  // 同站 POST 过框架 CSRF 后由 not-found 的 action 抛 405；跨站 POST 被
  // 框架 CSRF 检查挡下（400，text/plain），只断言 4xx，不写死状态码。
  const notFoundPost = await postForm(port, "/no-such-page", { Origin: APP_ORIGIN });
  check(
    "同站 POST /no-such-page → 405、无 Set-Cookie",
    notFoundPost.status === 405 && notFoundPost.setCookies.length === 0,
    `期望 405 且没有 Set-Cookie，实际 ${notFoundPost.status}，`
      + `Set-Cookie ${JSON.stringify(notFoundPost.setCookies)}`,
  );
  const notFoundCrossSite = await postForm(port, "/no-such-page", {
    Origin: EVIL_ORIGIN,
  });
  check(
    "跨站 POST /no-such-page → 4xx 且无 Set-Cookie（不是 5xx）",
    notFoundCrossSite.status >= 400 &&
      notFoundCrossSite.status < 500 &&
      notFoundCrossSite.setCookies.length === 0,
    `期望 4xx 且没有 Set-Cookie，实际 ${notFoundCrossSite.status}，`
      + `Set-Cookie ${JSON.stringify(notFoundCrossSite.setCookies)}`,
  );

  // /login 不带会话做同样的两组检查（#698 拆 4/4，login CSRF）：带外站
  // Origin 的由框架 CSRF 检查挡下（400，只断言 4xx）；只带外站 Referer
  // 的能到 action，第一步的 rejectCrossSitePost 直接 return 403，发生在
  // 读表单之前，空请求体也能测。
  const loginCrossOrigin = await postForm(port, "/login", { Origin: EVIL_ORIGIN });
  check(
    "跨站 Origin 的 POST /login → 4xx（不是 5xx）",
    loginCrossOrigin.status >= 400 && loginCrossOrigin.status < 500,
    `期望 4xx，实际 ${loginCrossOrigin.status}`,
  );
  const loginCrossReferer = await postForm(port, "/login", {
    Referer: `${EVIL_ORIGIN}/attack`,
  });
  check(
    "只带外站 Referer 的 POST /login → 403",
    loginCrossReferer.status === 403,
    `期望 403，实际 ${loginCrossReferer.status}`,
  );

  // 未登录发畸形请求体（#281 的验收 4）：boundary 与请求体不符的
  // multipart、以及 application/json 的请求体，都会让 request.formData()
  // 抛 TypeError；会读表单的 action 共用 readFormData 把解析失败收口成
  // 400（#326），发生在碰库 / 发短信之前，这段不依赖数据库。POST 带
  // 同站 Origin：不带会被 rejectCrossSitePost 以 403 挡下（框架 CSRF
  // 检查对缺 Origin 的请求放行），测不到 formData 解析。
  const malformedBodies = [
    {
      label: "multipart 声明的 boundary 与请求体不符",
      contentType: "multipart/form-data; boundary=x",
      body: "not a multipart body",
    },
    {
      label: "Content-Type: application/json",
      contentType: "application/json",
      body: '{"a":1}',
    },
  ];
  for (const path of ["/login", "/lang"]) {
    for (const { label, contentType, body } of malformedBodies) {
      const malformed = await postForm(port, path, {
        Origin: APP_ORIGIN,
        "Content-Type": contentType,
      }, body);
      check(
        `同站 POST ${path}（${label}）→ 400`,
        malformed.status < 500,
        `期望 400（readFormData 收口，#326），实际 ${malformed.status}，`
          + `响应体开头 ${JSON.stringify(malformed.body.slice(0, 200))}`,
      );
    }
  }

  // 换入口后的对照（#3987）：同一份构建另起一个 react-router-serve，逐项
  // 比响应。
  console.log("  [4/12] 新入口和 react-router-serve 的对照（#3987）");
  await checkMatchesReactRouterServe(normal, jsAsset);

  // Web 核心配置缺了启动即退出（#1711）：APP_ORIGIN、SESSION_SECRET 缺了
  // 不再是「先启动、第一个请求才 500」，而是 Web 入口加载 build 时统一
  // 判定就抛错、进程以退出码 1 退出。
  console.log(
    "[5/12] APP_ORIGIN 为空串的服务（#1711：Web 核心配置缺了启动即退出）",
  );
  const emptyOrigin = await ProdServer.startExpectingExit(
    'server(APP_ORIGIN="")',
    await freePort(),
    "",
  );
  check(
    'APP_ORIGIN="" 时 Web 服务启动即退出（退出码非 0，#1711）',
    emptyOrigin.exitCode !== null && emptyOrigin.exitCode !== 0,
    `期望非 0 退出码，实际 ${emptyOrigin.exitCode}`,
  );
  check(
    "该服务的日志里出现「未设置 APP_ORIGIN」",
    emptyOrigin.hasLogged("未设置 APP_ORIGIN"),
    emptyOrigin.log(),
  );
  check(
    "日志不含任何已配变量的值（SESSION_SECRET、DATABASE_URL）",
    !emptyOrigin.hasLogged(SMOKE_SESSION_SECRET) &&
      !emptyOrigin.hasLogged(SMOKE_DATABASE_URL),
    emptyOrigin.log(),
  );

  console.log("[5/12] SESSION_SECRET 为空串的服务（#1711）");
  const emptySecret = await ProdServer.startExpectingExit(
    'server(SESSION_SECRET="")',
    await freePort(),
    APP_ORIGIN,
    // 其余配置用 spawnServer 里的值，只把密钥显式改回空串（不能删掉：变量为
    // undefined 时各模块会去读宿主机 .env）。
    { SESSION_SECRET: "" },
  );
  check(
    'SESSION_SECRET="" 时 Web 服务启动即退出（退出码非 0，#1711）',
    emptySecret.exitCode !== null && emptySecret.exitCode !== 0,
    `期望非 0 退出码，实际 ${emptySecret.exitCode}`,
  );
  check(
    "该服务的日志里出现「未设置 SESSION_SECRET」",
    emptySecret.hasLogged("未设置 SESSION_SECRET"),
    emptySecret.log(),
  );
  check(
    "日志不含已配的 APP_ORIGIN",
    !emptySecret.hasLogged(APP_ORIGIN),
    emptySecret.log(),
  );

  console.log("[6/12] AWS 短信缺一项配置的服务（#901：缺配置启动即退出）");
  const missingSmsPort = await freePort();
  const missingSms = await ProdServer.startExpectingExit(
    'server(AWS_SMS_SECRET_ACCESS_KEY="")',
    missingSmsPort,
    APP_ORIGIN,
    // 其余三项用 spawnServer 里的假值，只把密钥显式改回空串（不能删掉：
    // 变量为 undefined 时会去读宿主机 .env）。
    { AWS_SMS_SECRET_ACCESS_KEY: "" },
  );
  check(
    "AWS_SMS_* 缺一项时 Web 服务启动即退出（退出码非 0，#901）",
    missingSms.exitCode !== null && missingSms.exitCode !== 0,
    `期望非 0 退出码，实际 ${missingSms.exitCode}`,
  );
  check(
    // 只有一种错误文案、末尾只列缺的那个变量（再固定点名 AWS_SMS_ORIGINATION_IDENTITY
    // 为可选）；要匹配「缺：<变量名>。」这一段才抓得住缺项判断错。
    "该服务的日志里出现「缺：AWS_SMS_SECRET_ACCESS_KEY。」（只列缺的变量名）",
    missingSms.hasLogged("缺：AWS_SMS_SECRET_ACCESS_KEY。"),
    missingSms.log(),
  );
  check(
    "日志不含任何已配变量的值（smoke-fake、smoke-fake-pool、ap-southeast-2）",
    !missingSms.hasLogged("smoke-fake") &&
      !missingSms.hasLogged("smoke-fake-pool") &&
      !missingSms.hasLogged("ap-southeast-2"),
    missingSms.log(),
  );

  // 照片存储（#1357，#1302 的 D3）：照片只剩 S3 一条路、没有存本地磁盘的
  // 退路，生产缺配置和短信同一个形状——启动判定里就拦下，不是等第一次
  // 读 /photos/:ref 才 500。变量名在这里写死不 import：冒烟是对构建产物的
  // 黑盒检查。
  console.log("[6/12] 照片存储缺配置的服务（#1357：缺配置启动即退出）");
  const missingS3 = await ProdServer.startExpectingExit(
    'server(S3_SECRET_ACCESS_KEY="")',
    await freePort(),
    APP_ORIGIN,
    // 其余三项用 spawnServer 里指向桩的值，只把密钥显式改回空串（不能删掉：
    // 变量为 undefined 时会去读宿主机 .env）。
    { S3_SECRET_ACCESS_KEY: "" },
  );
  check(
    "S3_* 缺一项时 Web 服务启动即退出（退出码非 0，#1357）",
    missingS3.exitCode !== null && missingS3.exitCode !== 0,
    `期望非 0 退出码，实际 ${missingS3.exitCode}`,
  );
  check(
    // 文案末尾会提到可选的 S3_REGION，只匹配变量名抓不住缺项判断错；要匹配
    // 「缺：<变量名>。」这一段。
    "该服务的日志里出现「缺：S3_SECRET_ACCESS_KEY。」（只列缺的变量名）",
    missingS3.hasLogged("缺：S3_SECRET_ACCESS_KEY。"),
    missingS3.log(),
  );
  check(
    "日志不列已配的三个 S3 变量，也不含它们的值（桩的 endpoint、bucket、access key）",
    !S3_CONFIGURED_NAMES.some((name) => missingS3.hasLogged(`缺：${name}。`)) &&
      !missingS3.hasLogged(stub().endpoint) &&
      !missingS3.hasLogged(stub().bucket) &&
      !missingS3.hasLogged(stub().accessKeyId),
    missingS3.log(),
  );
  const missingAllS3 = await ProdServer.startExpectingExit(
    "server(S3_* 全不配)",
    await freePort(),
    APP_ORIGIN,
    { S3_ENDPOINT: "", S3_BUCKET: "", S3_ACCESS_KEY_ID: "", S3_SECRET_ACCESS_KEY: "" },
  );
  const missingPositions = S3_REQUIRED_NAMES.map((name) =>
    missingAllS3.log().indexOf(`缺：${name}。`),
  );
  check(
    "S3_* 全不配：Web 服务启动即退出（退出码非 0），日志按顺序列出 4 个变量",
    missingAllS3.exitCode !== null && missingAllS3.exitCode !== 0 &&
      missingPositions.every((position, index) =>
        position > (index === 0 ? -1 : missingPositions[index - 1]),
      ),
    missingAllS3.log(),
  );

  console.log(
    "[7/12] 生产设了支付替身开关的服务（#1352：设了 PAYMENT_GATEWAY 启动即退出）",
  );
  const fakeGatewayPort = await freePort();
  const fakeGateway = await ProdServer.startExpectingExit(
    `server(PAYMENT_GATEWAY="${SMOKE_FAKE_GATEWAY_MARKER}")`,
    fakeGatewayPort,
    APP_ORIGIN,
    // 其余配置都是能正常启动的假值，只多设支付替身开关。
    { PAYMENT_GATEWAY: SMOKE_FAKE_GATEWAY_MARKER },
  );
  check(
    "生产设了 PAYMENT_GATEWAY 时 Web 服务启动即退出（退出码非 0，#1352）",
    fakeGateway.exitCode !== null && fakeGateway.exitCode !== 0,
    `期望非 0 退出码，实际 ${fakeGateway.exitCode}`,
  );
  check(
    "该服务的日志里点名 PAYMENT_GATEWAY",
    fakeGateway.hasLogged("生产环境不允许设置 PAYMENT_GATEWAY"),
    fakeGateway.log(),
  );
  check(
    "日志不含开关的值",
    !fakeGateway.hasLogged(SMOKE_FAKE_GATEWAY_MARKER),
    fakeGateway.log(),
  );

  console.log(
    "[7/12] 生产银行账号加密密钥配错的服务（#1380：没配、格式不对、等于开发回退密钥都启动即退出）",
  );
  // 三种坏配置各起一个服务，其余配置都是能正常启动的值。secret 是这个值
  // 里不能进日志的那一段：没配时值是空串，没有可泄漏的内容，不查。
  const badBankKeys: { label: string; value: string; reason: string; secret?: string }[] = [
    {
      label: 'server(BANK_ACCOUNT_ENCRYPTION_KEYS="")',
      value: "",
      reason: "未设置 BANK_ACCOUNT_ENCRYPTION_KEYS",
    },
    {
      label: `server(BANK_ACCOUNT_ENCRYPTION_KEYS="${SMOKE_BAD_BANK_KEYS_MARKER}")`,
      value: SMOKE_BAD_BANK_KEYS_MARKER,
      reason: "BANK_ACCOUNT_ENCRYPTION_KEYS 格式不对：第 1 项不是 <版本>:<密钥>",
      secret: SMOKE_BAD_BANK_KEYS_MARKER,
    },
    {
      label: "server(BANK_ACCOUNT_ENCRYPTION_KEYS=开发回退密钥)",
      value: DEV_BANK_ACCOUNT_ENCRYPTION_KEYS,
      reason: "BANK_ACCOUNT_ENCRYPTION_KEYS 不能使用开发回退密钥",
      secret: DEV_BANK_ACCOUNT_ENCRYPTION_KEYS.slice(2),
    },
  ];
  for (const { label, value, reason, secret } of badBankKeys) {
    const badKeys = await ProdServer.startExpectingExit(
      label,
      await freePort(),
      APP_ORIGIN,
      { BANK_ACCOUNT_ENCRYPTION_KEYS: value },
    );
    check(
      `${label}：Web 服务启动即退出（退出码非 0，#1380）`,
      badKeys.exitCode !== null && badKeys.exitCode !== 0,
      `期望非 0 退出码，实际 ${badKeys.exitCode}`,
    );
    check(
      `${label}：日志点名变量并写出原因`,
      badKeys.hasLogged(reason),
      badKeys.log(),
    );
    if (secret !== undefined) {
      check(`${label}：日志不含密钥的值`, !badKeys.hasLogged(secret), badKeys.log());
    }
  }

  console.log("[8/12] 地址泄露检查（#203，Grab 前后各一遍）");
  await checkAddressLeak(port);

  console.log("[9/12] %00 id 检查（#281 的验收 4）");
  await checkMalformedIds(port, normal);

  console.log("[10/12] 发布页 400 检查（#1010：生产配了假 Stripe 密钥）");
  await checkPublishUnknownCategory(port);

  console.log("[11/12] 发布页字符校验检查（#525：%FF / RLO / ZWSP）");
  await checkPublishInvalidCharacters(port);

  console.log("[12/12] Worker 抢单列表 SSE 在生产构建下及时送达（#2193）");
  await checkJobListEventsDelivery(port);
}

try {
  // 先于一切服务起：起不来就进 catch 记成失败，这时还没有服务要停。
  s3Stub = await startS3Stub();
  externalApiStub = await startExternalApiStub();
  await main();
} catch (error) {
  failures.push(`冒烟没有跑完：${String(error)}`);
} finally {
  // 含失败路径：断言挂了也要把服务关掉，日志留到汇总时打印。
  for (const server of servers) {
    await server.stop();
  }
  // 服务进程和本进程都是桩的客户端，都停了再关桩。关失败只记日志：桩随
  // 本进程退出，不能让它把已经跑完的结果换成一条栈追踪、盖掉断言汇总。
  photoClient?.destroy();
  await s3Stub?.close().catch((error: unknown) => {
    console.error(`关闭 S3 桩失败：${String(error)}`);
  });
  await externalApiStub?.close().catch((error: unknown) => {
    console.error(`关闭外部服务桩失败：${String(error)}`);
  });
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
