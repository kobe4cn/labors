import { existsSync } from "node:fs";
import { Pool } from "pg";

import {
  DEFAULT_CONNECTION_TIMEOUT_MS,
  DEFAULT_POOL_MAX,
  parsePoolConfig,
} from "./pool-config";
import { PostgresRepository } from "./postgres-repository";

/**
 * 服务端连 PostgreSQL 的 Repository 单例（#66）：页面（#48 起）统一从
 * 这里拿 Repository。没设 DATABASE_URL 时直接报错说明原因，不回退
 * 内存 fake——fake 只留给测试（ADR 0005、#6 的决定）。
 *
 * 顶层不读环境变量、不建连接池：路由模块在 `npm run build` 时会被
 * 静态执行（collect exports），顶层建池的话没设 DATABASE_URL 连
 * build 都过不了；真正连库是 loader 运行时的事。
 */

let singleton: PostgresRepository | undefined;
let singletonPool: Pool | undefined;

/**
 * 服务端用的连接池（#210）：空闲连接被服务端断开（数据库重启、主从切换、
 * 空闲回收）等情况下 pg 会向池发 error 事件，没有监听就是未处理异常，
 * 整个 react-router-serve 进程直接退出。监听里只记一行日志：连接串含
 * 密码，不能打印整个错误对象、pool.options 或 url。文案用中性表述
 * （#257）：error 事件不保证有 code，也不一定真是空闲连接断开，缺省时
 * 不拼「unknown」、不断言原因，避免误导排查。
 *
 * 池参数（#2463）：不传 opts 时保持默认 max 10、建连超时 5000。生产按
 * 「实例数 × max + LISTEN + 调度 ≤ RDS max_connections」的容量估算调
 * （docs/runbook.md「pg 连接池容量估算」），走环境变量经 getServerPool
 * 传入；直连入口（迁移、恢复演练、退款补录等 CLI）不传 opts，用默认值。
 */
export function createServerPool(
  url: string,
  opts?: { max?: number; connectionTimeoutMillis?: number },
): Pool {
  const pool = new Pool({
    connectionString: url,
    max: opts?.max ?? DEFAULT_POOL_MAX,
    // 网络黑洞（防火墙丢包等）时取连接在超时内失败，请求拿到 500 而不是挂起。
    connectionTimeoutMillis:
      opts?.connectionTimeoutMillis ?? DEFAULT_CONNECTION_TIMEOUT_MS,
  });
  pool.on("error", (err: Error & { code?: string }) => {
    const suffix =
      typeof err.code === "string" && err.code !== "" ? `（code: ${err.code}）` : "";
    console.error(`[db] 连接池出错：${err.message}${suffix}`);
  });
  return pool;
}

/**
 * 服务端的 PostgreSQL 连接池单例（#356 抽出）：Repository 和
 * WarrantyClaim store 等入口都从这里拿池——全进程共享一个连接池，
 * 不要各自 createServerPool 再建第二个。同样懒加载：不读 env、
 * 不建池，直到第一次调用。
 */
/**
 * 服务端的 PostgreSQL 连接串（DATABASE_URL）：连接池与实时推送的 LISTEN
 * 连接（app/realtime/job-list-events.server.ts）共用同一份读取逻辑。
 * Vite dev 不把非 VITE_ 前缀的变量放进 process.env，本地开发从 .env 读
 *（写法同 drizzle.config.ts）。只在 undefined 时读：测试把值 stub 成
 * "" 时不能被本地 .env 覆盖。没设置时抛错；连接串含密码，不能进错误信息。
 */
export function getDatabaseUrl(): string {
  if (process.env.DATABASE_URL === undefined && existsSync(".env")) {
    process.loadEnvFile(".env");
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "未设置 DATABASE_URL：请配置 PostgreSQL 连接串（本地写在 .env），并先跑 npm run db:migrate 建表",
    );
  }
  return url;
}

export function getServerPool(): Pool {
  if (singletonPool) {
    return singletonPool;
  }
  // 池参数从环境变量解析（#2463）：先 getDatabaseUrl()（没设 DATABASE_URL
  // 且本地有 .env 时会把 .env 载入 process.env），再读这两个可选变量，本
  // 地开发写在 .env 里同样生效。非法值在第一次 getServerPool() 时抛错。
  // 变量必须写成 env 访问的字面量：app/env-production-example.test.ts
  // 靠扫描这些字面量对清单，漏一个就是上线少配一个。
  const url = getDatabaseUrl();
  const poolConfig = parsePoolConfig({
    PG_POOL_MAX: process.env.PG_POOL_MAX,
    PG_CONNECTION_TIMEOUT_MS: process.env.PG_CONNECTION_TIMEOUT_MS,
  });
  singletonPool = createServerPool(url, poolConfig);
  return singletonPool;
}

export function getServerRepository(): PostgresRepository {
  if (singleton) {
    return singleton;
  }
  singleton = new PostgresRepository(getServerPool());
  return singleton;
}

export async function closeServerRepository(): Promise<void> {
  const closing = singletonPool;
  // 先清单例再关池：对已 end() 的 Pool 再操作会抛错，被关掉的实例必须先断开引用。
  singleton = undefined;
  singletonPool = undefined;
  await closing?.end();
}