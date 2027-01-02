// e2e 编排（#194）：npm run e2e 一条命令完成——建临时 PostgreSQL 库 → 迁移
// → seed → 生产构建 → 起自带入口的 Web 服务 → 跑 e2e/ 下的 Playwright 场景
// → 清理（停服务、DROP 临时库、关 S3 桩），失败也要清理且退出码
// 不为 0。Ctrl-C / SIGTERM 中断后同样清理（第二次中断直接强退，可能留下
// 残留）；测试失败时把服务端日志打印到 stderr 方便定位。用法详见
// e2e/README.md；本地第一次跑之前先执行
// npx playwright install --only-shell chromium。
//
// 复用库模式（角色没有 CREATEDB 时设 E2E_REUSE_DB）：会清空目标库的全部
// 数据（categories 除外），不是「不会 DROP 当前库」就没风险；库名必须
// 匹配 /(test|e2e|sandbox)/i，或 E2E_REUSE_DB 的值等于库名（护栏在
// scripts/e2e-guard.ts），否则拒绝运行、不 TRUNCATE 任何表。
//
// 跳过构建（E2E_SKIP_BUILD=1，门槛用，#3925）：不在本进程 npm run build，直接
// 起已有的构建——服务端入口 build/server/index.js 和起它的 Web 入口
// build/scheduler/web-server-cli.js（#3987 起它也是构建出来的；哪个不在就
// 报错退出，这时还没连库、没清数据）。门槛先构建一次、各分片复用：产物里
// 唯一和实例有关的是 allowedActionOrigins（构建时的 APP_ORIGIN），而同源
// POST 不靠它放行——收款实例（#1994）一直跑在构建时不知道的端口上。
//
// 全程不读本地 .env（验收标准 2）：本脚本不走 drizzle.config.ts（它会
// loadEnvFile），传给 build 与服务进程的 APP_ORIGIN、S3_* 等变量逐个
// 显式给值（AWS_SMS_* 给假值，生产组装要求 3 个必填项，#796）——下游模块
// 只在变量为 undefined 时才回落读 .env，显式给值后一条都不会触发。
//
// 照片存储（#1356，#1302 的 E1）：本进程起一个进程内 S3 桩
// （scripts/s3-stub.ts），构建、服务进程、测试进程的 S3_* 都指向它，生产
// 组装走真实的 S3PhotoStore——CI 和沙箱不需要 docker / MinIO。测试进程
// 预置的照片传到同一个桩、同一个 bucket，服务端的 /photos/:ref 才读得到。
//
// 地址补全（#1358，#1302 的 E2）：本进程另起一个进程内外部服务桩
// （scripts/external-api-stub.ts），服务进程的 ADDRESSFINDER_* 显式给假
// 凭据、ADDRESSFINDER_API_BASE 指向它——补全在 e2e 里是开启的，带假凭据
// 的请求全部打到桩（一律 503），不连外网、也不会读到本地 .env 里的真
// Key。桩地址经 EXTERNAL_API_STUB_URL 传给测试进程，spec 通过桩的控制
// 路由读请求记录。
//
// 翻译（#1359，#1302 的 E2）也指向同一个桩：服务进程的 GOOGLE_TRANSLATE_*
// 显式给假 Key 和指向桩的上游地址，翻译在 e2e 里是开启的，请求打到桩
//（一律 503）后显示原文——各页面「只显示原文」的结论和凭据没配时一样，
// 不会读到本地 .env 里的真 Key。spec 同样读桩的请求记录来断言没出外网。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Pool } from "pg";

import { runMigrations } from "../app/db/migrate";
import { seed } from "../app/db/seed";
import { pgSeedIdentity } from "../app/db/seed-identity";
import { DEFAULT_TIER_RULES } from "../app/core/tier";
import type { TierRule } from "../app/core/ports";
import { DEFAULT_OPEN_PHASE_CONFIG } from "../app/core/ports/open-phase";
import { PostgresRepository } from "../app/db/postgres-repository";
import { PRODUCTION_BANK_ACCOUNT_KEYS } from "../app/test/bank-account-keys";
import { createSignalHandler, once } from "../scripts/e2e-cleanup";
import {
  reuseDbAllowed,
  reuseDbDeniedReason,
  sandboxReuseValue,
} from "../scripts/e2e-guard";
import {
  addressFinderEnv,
  googleTranslateEnv,
  routeStripePaymentIntents,
  routeStripeRefunds,
  startExternalApiStub,
  type ExternalApiStub,
} from "../scripts/external-api-stub";
import { s3Env, startS3Stub, type S3Stub } from "../scripts/s3-stub";
import { isPgErrorCode, truncateAllTables } from "../scripts/reuse-db";
import { routeLookupIdCandidate } from "./support/address-candidate";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// 失败时终端只打服务端日志的最后 SERVER_LOG_TAIL 行，完整日志写进
// <E2E_OUTPUT_DIR>/server.log（CI 失败时随 test-results/ 一起上传）。整份
// 日志打到终端会一次撑大沙箱 agent 的上下文，定位问题通常只要最后一段。
const SERVER_LOG_TAIL = 80;
// 和 playwright.config.ts 的 outputDir 读同一个变量（不设时同一个默认值）：
// 门槛按分片给不同的目录，服务端日志跟着落在各片自己的目录里。
const E2E_OUTPUT_DIR = process.env.E2E_OUTPUT_DIR || "test-results";
const SERVER_LOG_FILE = join(E2E_OUTPUT_DIR, "server.log");
// 生产构建的服务端入口（相对仓库根）。E2E_SKIP_BUILD=1 时复用它，必须已经在。
const BUILD_ENTRY = join("build", "server", "index.js");
// 起服务的 Web 入口（app/web-server-cli.ts 的构建产物）。#3987 起它不在
// node_modules 里、也是 npm run build 打出来的，跳过构建时和服务端入口
// 一起查；起它的 spawn（ProdServer.start）写的是同一个路径。
const WEB_SERVER_ENTRY = join("build", "scheduler", "web-server-cli.js");

function tailServerLog(log: string): string {
  const lines = log.split("\n");
  if (lines.length <= SERVER_LOG_TAIL) return log;
  try {
    mkdirSync(E2E_OUTPUT_DIR, { recursive: true });
    writeFileSync(SERVER_LOG_FILE, log);
  } catch {
    return log;
  }
  return `（共 ${lines.length} 行，只显示最后 ${SERVER_LOG_TAIL} 行，完整日志见 ${SERVER_LOG_FILE}）\n${lines.slice(-SERVER_LOG_TAIL).join("\n")}`;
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
): Promise<{ ok: boolean; code: number; output: string }> {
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
      resolve({ ok: false, code: 1, output: `${output}${String(error)}` }),
    );
    child.on("exit", (code) =>
      resolve({ ok: code === 0, code: code ?? 1, output }),
    );
  });
}

/** 跑一个子命令并实时透传输出（Playwright 要在终端上看到进度）。 */
function runInherit(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      env,
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.on("error", (error) => {
      console.error(String(error));
      resolve(1);
    });
    child.on("exit", (code) => resolve(code ?? 1));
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

/** 一个生产 Web 服务（自带入口 build/scheduler/web-server-cli.js）：捕获日志、等就绪、保证能关掉。 */
class ProdServer {
  private readonly child: ChildProcess;
  private output = "";
  private exited = false;

  private constructor(child: ChildProcess) {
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

  static async start(
    name: string,
    port: number,
    env: NodeJS.ProcessEnv,
  ): Promise<ProdServer> {
    const child = spawn(
      process.execPath,
      [
        join(ROOT, "build", "scheduler", "web-server-cli.js"),
        "./build/server/index.js",
      ],
      { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const server = new ProdServer(child);
    for (let i = 0; i < 120; i++) {
      if (server.exited) {
        throw new Error(
          `${name} 启动后立即退出，服务端日志：\n${server.output}`,
        );
      }
      if (await ping(port)) {
        return server;
      }
      await sleep(250);
    }
    throw new Error(`${name} 30 秒内未就绪，服务端日志：\n${server.output}`);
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

/** 换掉连接串里的库名，其余（凭据、host、参数）原样保留。 */
function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/**
 * 从连接串取库名（pathname 去掉开头的 /，解码百分号编码）。解码失败
 * （编码不合法）时按原样参与护栏判定：匹配不上就被拒，不在这里崩出
 * 一个和库名无关的 URIError。
 */
function databaseNameFromUrl(url: string): string {
  const raw = new URL(url).pathname.slice(1);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

async function main(): Promise<number> {
  // 连接串只从环境变量来：本地 .env 一律不读。
  const adminUrl = process.env.E2E_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!adminUrl) {
    console.error("缺少数据库连接串：设置 E2E_DATABASE_URL 或 DATABASE_URL");
    return 1;
  }

  // 复用构建的入口要在连库之前就查：缺了直接报错退出，不留任何副作用
  //（不建临时库、不清表）。服务端入口和起它的 Web 入口都查：只缺后者时
  // 服务进程启动即退出，而那时库已经连过、迁移过、复用库的表也清过了。
  const reuseBuild = process.env.E2E_SKIP_BUILD === "1";
  const missingBuildEntry = reuseBuild
    ? [BUILD_ENTRY, WEB_SERVER_ENTRY].find((entry) => !existsSync(entry))
    : undefined;
  if (missingBuildEntry !== undefined) {
    console.error(`E2E_SKIP_BUILD=1 但找不到 ${missingBuildEntry}：先 npm run build`);
    return 1;
  }

  // 尝试建临时库；沙箱角色没有 CREATEDB（42501）且 E2E_REUSE_DB 有值时，
  // 退回直接用当前库并清空（#190 的决定：门槛环境每票独立库，清空安全）。
  // 清空不可逆，先过库名护栏（scripts/e2e-guard.ts，#229）：库名不匹配
  // /(test|e2e|sandbox)/i 且 E2E_REUSE_DB 的值不等于库名时拒绝运行，
  // 绝不 TRUNCATE 一个没被明确点名的库。
  const dbName = `labors_e2e_${randomBytes(4).toString("hex")}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  let databaseUrl: string;
  let createdDb: string | undefined;
  // 复用库的 tier_rules 起场快照：在后面放宽 newcomer 并发上限之前取，
  // cleanup 按它恢复（库里可能有非默认的自定义规则）；放宽前就失败时
  // 一直是 undefined，cleanup 退回 DEFAULT_TIER_RULES。
  let tierRulesSnapshot: TierRule[] | undefined;
  try {
    await admin.query(`CREATE DATABASE ${dbName}`);
    databaseUrl = withDatabase(adminUrl, dbName);
    createdDb = dbName;
    console.log(`已建临时库：${dbName}`);
  } catch (error) {
    const currentDb = databaseNameFromUrl(adminUrl);
    // 空串按没设：沙箱里这个变量常被透传成空串。流水线沙箱的每票测试库
    // 自动点名复用，不用 agent 手设。
    const reuseValue =
      process.env.E2E_REUSE_DB || sandboxReuseValue(currentDb, process.env);
    if (!isPgErrorCode(error, "42501") || !reuseValue) {
      throw error;
    }
    if (!reuseDbAllowed(currentDb, reuseValue)) {
      console.error(reuseDbDeniedReason(currentDb));
      return 1;
    }
    databaseUrl = adminUrl;
    console.log(`没有 CREATEDB 权限：复用当前库 ${currentDb}，先清空全部表`);
  } finally {
    await admin.end();
  }

  // 这几步也可能失败（连不上库、S3 桩 / 外部服务桩起不来、端口探测出错），
  // 失败时同样要清理：DROP 刚建的临时库、关掉已经起好的两个桩。所以都放进
  // try/finally，用 let + undefined 让 cleanup 判空。
  let pool: Pool | undefined;
  let s3Stub: S3Stub | undefined;
  let apiStub: ExternalApiStub | undefined;
  let port: number | undefined;
  let server: ProdServer | undefined;
  // 收款打开的第二个实例（#1994，#1491 决定 A）：主服务一个字不改，Top-up
  // 走通的 e2e 跑在它上面。
  let paymentPort: number | undefined;
  let paymentServer: ProdServer | undefined;
  let exitCode = 1;

  // 清理只跑一次（once）：Ctrl-C 时 serve / playwright 子进程和本进程同
  // 一个进程组，runInherit 会返回非 0，main 的 finally 和信号处理器会同时
  // 开始清理。顺序：停两个服务 → 断开连接池 → 只在本次新建库时 DROP（复用库
  // 不删）→ 关 S3 桩。信号处理器通过模块级 runCleanup 拿到它。
  const cleanup = once(async () => {
    await server?.stop();
    await paymentServer?.stop();
    // try 中段（迁移 seed 完成后）可能已经 end 过一次，再调会 reject，
    // 必须带 catch。
    await pool?.end().catch(() => {});
    if (createdDb) {
      const drop = new Client({ connectionString: adminUrl });
      try {
        await drop.connect();
        // WITH (FORCE)：万一还有残留连接（比如服务进程刚退出没释放）也能删。
        await drop.query(`DROP DATABASE ${createdDb} WITH (FORCE)`);
        console.log(`已删除临时库：${createdDb}`);
      } catch (error) {
        console.error(`清理临时库失败：${String(error)}`);
      } finally {
        await drop.end().catch(() => {});
      }
    } else {
      // 复用库：seed 后放宽过 newcomer 并发上限（#482 决定 A），收场恢复
      // 起场放宽前的快照（tier_rules 在 PRESERVED_TABLES 里，清表不清它，
      // 库里可能有复用方留下的自定义规则，写回默认会覆盖掉）；没取到
      // 快照（放宽前就失败）才退回默认（临时库走上面的 DROP，不用恢复）。
      // 主 pool 可能已 end，另开一个短命连接池。
      const restore = new Pool({ connectionString: adminUrl });
      try {
        await new PostgresRepository(restore).saveTierRules(
          tierRulesSnapshot
            ? tierRulesSnapshot.map((rule) => ({ ...rule }))
            : [...DEFAULT_TIER_RULES],
        );
        console.log(
          tierRulesSnapshot
            ? "已按起场快照恢复 tier_rules"
            : "未取到快照，已写回默认 tier_rules",
        );
      } catch (error) {
        console.error(`恢复 tier_rules 失败：${String(error)}`);
      } finally {
        await restore.end().catch(() => {});
      }
    }
    // 放在最后：服务进程、测试进程都是桩的客户端，都停了再关。关失败只
    // 记日志——桩随本进程退出，不能让它把已经跑完的结果改成失败退出。
    if (s3Stub) {
      await s3Stub.close().catch((error: unknown) => {
        console.error(`关闭 S3 桩失败：${String(error)}`);
      });
    }
    if (apiStub) {
      await apiStub.close().catch((error: unknown) => {
        console.error(`关闭外部服务桩失败：${String(error)}`);
      });
    }
  });
  runCleanup = cleanup;

  try {
    pool = new Pool({ connectionString: databaseUrl });
    s3Stub = await startS3Stub();
    apiStub = await startExternalApiStub();
    // 退款的 e2e（#1573）靠测试进程的 advanceRefunds() 把退款发到桩上；
    // 不注册时桩对 /v1/refunds 回 503，派发规则只记日志、用例读不到请求。
    routeStripeRefunds(apiStub);
    // 发布页选中候选的 e2e（#1833）：只对专用查询 / 专用 pxid 应答，其余
    // 请求照旧 503，「上游 503」那几个用例不受影响。
    routeLookupIdCandidate(apiStub);
    // PaymentIntent 的创建与按号查（#1994）：收款实例上的加价 action 建
    // intent、付款页 loader 查 intent。主服务收款关着，走不到这条路径。
    routeStripePaymentIntents(apiStub);
    port = await freePort();
    // baseURL 必须是 localhost（Chromium 只对 localhost 放宽 Secure cookie），
    // APP_ORIGIN 构建时写进 allowedActionOrigins，所以先定端口再构建。
    const appOrigin = `http://localhost:${port}`;
    // 随机密钥：不能等于 secret.server.ts 的开发回退值（生产会拒绝）。
    const sessionSecret = randomBytes(24).toString("hex");
    if (!createdDb) {
      await truncateAllTables(pool);
      console.log("已清空复用库的全部表");
    }
    await runMigrations(pool);
    const seedRepo = new PostgresRepository(pool);
    // 种子 Worker 置成已核验（#2518）：抢单门槛（#2519）上线后 e2e 的
    // worker-1 / worker-2 照常能抢。
    await seed(seedRepo, undefined, pgSeedIdentity(pool));
    // 放宽前先拍快照（必须在 runMigrations 之后：迁移才建出四档默认行；
    // seed 不写 tier_rules，前后取都一样），复用库的 cleanup 按它恢复，
    // 没取到才写回默认。
    tierRulesSnapshot = await seedRepo.listTierRules();
    // 放宽 newcomer 的并发上限（#482 决定 A，见 #482 的 sandcastle:decided
    // 评论）：main-flow 里 worker-1 同时进行中的单最多 5 张，默认上限 3
    // 会在中途抛 concurrencyLimit。只放宽 e2e 编排这一份库；复用库
    //（tier_rules 在 PRESERVED_TABLES 里，清表不清它）在 cleanup 恢复
    // 起场快照（没取到才写默认），临时库会被 DROP 不用恢复。
    await seedRepo.saveTierRules(
      DEFAULT_TIER_RULES.map((rule) =>
        rule.tier === "newcomer"
          ? { ...rule, maxConcurrentAssignments: 10 }
          : rule,
      ),
    );
    // open_phase_config 写回默认（#3368）：几个场景 spec 临时把两段清零、
    // 靠 afterAll / finally 还原，上一轮被中途打断时 afterAll 没跑，残留的
    // 0/0 会带进下一轮，主链路默认的 30/10 前提失效。不照 tier_rules 拍
    // 快照：e2e 要的就是迁移写入的这份默认值。必须在迁移之后（旧复用库
    // 可能还没有这张表）、pool.end() 之前。
    await seedRepo.saveOpenPhaseConfig({ ...DEFAULT_OPEN_PHASE_CONFIG });
    console.log("迁移与 seed 完成");
    // 编排进程的连接到此为止：后续查询都走服务进程与测试进程自己的池，
    // 也让 finally 里的 DROP 不被本进程的连接挡住。
    await pool.end();

    if (reuseBuild) {
      console.log(`复用已有构建 ${BUILD_ENTRY}（E2E_SKIP_BUILD=1，不重新 build）`);
    } else {
      const build = await run("npm", ["run", "build"], {
        ...process.env,
        APP_ORIGIN: appOrigin,
        ...s3Env(s3Stub),
      });
      if (!build.ok) {
        console.error(build.output);
        throw new Error("npm run build 失败");
      }
      console.log(`生产构建完成（APP_ORIGIN=${appOrigin}）`);
    }

    // 主服务的环境：下面的收款实例（#1994）照抄这份，只改 PORT、APP_ORIGIN
    // 和 STRIPE_ALLOW_TEST_KEYS 三处，其余逐项共用——同一个库、同一把
    // SESSION_SECRET、同一个 S3 桩。
    const serverEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: String(port),
      APP_ORIGIN: appOrigin,
      SESSION_SECRET: sessionSecret,
      DATABASE_URL: databaseUrl,
      // 照片走真实的 S3PhotoStore，指向本进程起的桩（与下面的测试进程同一份）。
      ...s3Env(s3Stub),
      // AWS_SMS_* 给假值（#796）：生产要求 3 个必填项，假凭据让启动时的配置
      // 校验通过（#901）、不需要真实 AWS。现在 Web 上唯一会发短信的路径是
      // 页面上发验证码（POST /login；pushNewJob 还没接到发布流程上）。真
      // 走到发短信也只是被 AWS 拒绝——/login 的发码返回 503 并提示（#900；
      // 登录辅助绕开发码直调 createOtpService，见 support/login.ts），不会
      // 真发出短信。
      AWS_SMS_REGION: "ap-southeast-2",
      AWS_SMS_ACCESS_KEY_ID: "e2e-fake",
      AWS_SMS_SECRET_ACCESS_KEY: "e2e-fake-secret",
      AWS_SMS_ORIGINATION_IDENTITY: "e2e-fake-pool",
      // 地址补全开启（#1358，#1302 的 E2），上游指向本进程起的外部服务桩：
      // 三个变量都显式给值——readAddressEnv 在变量缺键时会读本地 .env，配了
      // 真 Key 时测试会真打 AddressFinder（违反 #441「测试和 CI 用 fake、不
      // 依赖外部网络」）。凭据是假的，请求全部打到桩（一律 503），补全返回
      // unavailable：候选为 0，手填地址照常往下走。
      ...addressFinderEnv(apiStub),
      // 翻译同理（#1359，#1302 的 E2）：两个变量都显式给值——translator.server
      // 在 Key 为 undefined 时读本地 .env，配了真 Key 时测试会真调 Google
      // 翻译（同样违反 #441），Job 标题被译掉，断言英文原文的用例就挂。
      // Key 是假的，请求全部打到桩（一律 503）：每次翻译失败服务端日志多
      // 一条「内容翻译失败，显示原文」的 console.error，属预期；失败不写缓存，所以
      // 不对桩收到的翻译请求数做精确断言。
      ...googleTranslateEnv(apiStub),
      // STRIPE_* 同理显式给值（#1319 验收、#1452）：readStripeEnv 缺键时也读
      // 本地 .env，配了真密钥时管理员 intent=start 会真去 Stripe 建
      // Customer / SetupIntent。三个必填项启动判定要求配（#1452），给测试
      // 前缀的假值；STRIPE_ALLOW_TEST_KEYS 置空 = 生产不放行测试 key，收款
      // 开关关闭：发布 503、付款页「暂时无法付款」、start 得 503，收款开关
      // 拦住的路径不向 Stripe 发请求。每次发布被拒会多一条
      // stripe-collection-disabled 告警日志，属预期。STRIPE_API_BASE 指向
      // 外部服务桩（#2197）：getRefund（运营端「登记网关外退款」按退款号
      // 核对）不受收款开关限制，登记会向桩发 GET /v1/refunds/<id>——桩上
      // 这条路由由 spec 经控制路由 POST /__stub/stripe-refunds 登记，未登记
      // 的退款号回 404 resource_missing（网关映射成「退款不存在」）。另有几条
      // 路径也不看收款开关：webhook 触发的退款（refundFailedJobPayment、
      // refundTopUp）和付款方式页的 intent=remove（detach）；现有 e2e 都
      // 走不到，将来走到的话 POST /v1/refunds 会被 routeStripeRefunds 的
      // 桩接住（默认回 succeeded，控制路由登记过的 PaymentIntent 回
      // pending，#2977），其余接口回 503，都不会打到真 Stripe。
      STRIPE_SECRET_KEY: "sk_test_e2e",
      STRIPE_PUBLISHABLE_KEY: "pk_test_e2e",
      STRIPE_WEBHOOK_SECRET: "whsec_e2e",
      STRIPE_ALLOW_TEST_KEYS: "",
      STRIPE_API_BASE: apiStub.baseUrl,
      // PAYMENT_GATEWAY 显式置空（#1352，#1302 的 D1）：它是只给 Vitest 的
      // 支付替身开关（由 vite.config.ts 的 test.env 设），e2e 起的是生产
      // 服务，设了任何非空值都拒绝启动。置空后不受跑 e2e 的 shell 里有没有
      // 导出它的影响。
      PAYMENT_GATEWAY: "",
      // 银行账号加密密钥（#1380）：生产必填，没配、格式不对、等于开发回退
      // 密钥都拒绝启动。显式给一把合法的测试密钥，跑 e2e 的 shell 里导出的
      // 值混不进来。
      BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
      // 抢单页地图底图 key（#2575 review）：固定给一个假值，门槛和 CI 跑
      // e2e 时地图视图走 Leaflet 分支（聚合点、弹出卡片、半径断言真的跑
      // 到），不再因没配 key 落到降级提示。显式给值后 readBasemapKey 不读
      // 本地 .env。瓦片请求由用到地图的 spec 用 page.route 挡掉，不连外网。
      LINZ_BASEMAPS_API_KEY: "e2e-test-key",
    };
    server = await ProdServer.start("labors-e2e", port, serverEnv);
    console.log(`生产服务就绪：${appOrigin}`);

    // 收款打开的第二个实例（#1994，#1491 决定 A）：主服务不动（main-flow
    // 的「生产构建没有支付网关」靠它），Top-up 走通的 e2e（E2E_PAYMENT_
    // BASE_URL）用它加价、付款、Worker 看新价。只改三处：PORT、APP_ORIGIN、
    // STRIPE_ALLOW_TEST_KEYS="true"——测试 key 显式放行后
    // isPaymentCollectionAvailable 为真，加价才走得到建 PI；PAYMENT_GATEWAY
    // 仍置空、STRIPE_API_BASE 仍指向桩，到账由测试进程调 confirmTopUp 模拟
    // webhook，不连外网。不用重新 build：同源 POST 本来就过，allowedAction
    // Origins 只是额外放行（构建时写的是主服务的 origin）。
    paymentPort = await freePort();
    const paymentAppOrigin = `http://localhost:${paymentPort}`;
    paymentServer = await ProdServer.start(
      "labors-e2e-payment",
      paymentPort,
      {
        ...serverEnv,
        PORT: String(paymentPort),
        APP_ORIGIN: paymentAppOrigin,
        STRIPE_ALLOW_TEST_KEYS: "true",
      },
    );
    console.log(`收款实例就绪：${paymentAppOrigin}`);

    // 测试进程要拿同一套 SESSION_SECRET / DATABASE_URL / S3_*：
    // SESSION_SECRET 在 import app/auth/* 之前就必须就位，验证码哈希才与
    // 服务端一致；S3_* 让 support/db.ts 的照片存储和服务端指向同一个桩、
    // 同一个 bucket。EXTERNAL_API_STUB_URL 让 spec 能读外部服务桩的请求
    // 记录（GET /__stub/requests），断言上游请求确实打到了桩上。
    // BANK_ACCOUNT_ENCRYPTION_KEYS（#1461）：spec 直接调 repo.saveWorkerBankAccount
    // 写库，加密要用和服务进程同一把密钥，否则服务端解密会失败。
    // E2E_PAYMENT_BASE_URL（#1994）：收款实例的地址，Top-up 走通的 spec
    // 用它当 baseURL。
    exitCode = await runInherit(
      "npx",
      ["playwright", "test", ...process.argv.slice(2)],
      {
        ...process.env,
        E2E_BASE_URL: appOrigin,
        E2E_PAYMENT_BASE_URL: paymentAppOrigin,
        SESSION_SECRET: sessionSecret,
        DATABASE_URL: databaseUrl,
        ...s3Env(s3Stub),
        EXTERNAL_API_STUB_URL: apiStub.baseUrl,
        BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
      },
    );
    if (exitCode !== 0 && server) {
      process.stderr.write(
        `\n服务端日志（playwright 退出码 ${exitCode}）：\n${tailServerLog(server.log())}\n`,
      );
      // 收款实例是 Top-up 用例的 baseURL，它的日志一并给出（主服务日志
      // 常常与失败无关——用例可能全程没碰主服务）。
      if (paymentServer) {
        process.stderr.write(
          `\n收款实例日志：\n${tailServerLog(paymentServer.log())}\n`,
        );
      }
    }
    return exitCode;
  } catch (error) {
    // ProdServer.start 抛错时 server 还没赋值，跳过打印（start 的错误信息
    // 里已经带了服务端日志）。
    if (server) {
      process.stderr.write(
        `\n服务端日志（编排出错）：\n${tailServerLog(server.log())}\n`,
      );
    }
    throw error;
  } finally {
    await cleanup();
  }
}

// 信号处理器要用的清理入口：main 里把真正的 cleanup 登记到这里。信号可能
// 在 main 开始前或建库段就到，那时还没有资源要清理，初始值是空清理。
let runCleanup: () => Promise<void> = () => Promise.resolve();

// 注册信号处理器后，Node 默认的「收到信号就退出」不再生效，必须自己
// exit，且不能在 cleanup 完成前 exit（否则 DROP 临时库不会执行）。
const onSignal = createSignalHandler(
  () => runCleanup(),
  (code) => process.exit(code),
);
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
