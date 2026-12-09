import { existsSync } from "node:fs";
import { Pool } from "pg";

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

export function getServerRepository(): PostgresRepository {
  if (singleton) {
    return singleton;
  }
  // Vite dev 不把非 VITE_ 前缀的变量放进 process.env，本地开发从 .env 读
  //（写法同 drizzle.config.ts）。只在 undefined 时读：测试把值 stub 成
  // "" 时不能被本地 .env 覆盖。
  if (process.env.DATABASE_URL === undefined && existsSync(".env")) {
    process.loadEnvFile(".env");
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    // 连接串含密码，不能进错误信息。
    throw new Error(
      "未设置 DATABASE_URL：请配置 PostgreSQL 连接串（本地写在 .env），并先跑 npm run db:migrate 建表",
    );
  }
  singletonPool = new Pool({ connectionString: url });
  singleton = new PostgresRepository(singletonPool);
  return singleton;
}

export async function closeServerRepository(): Promise<void> {
  const closing = singletonPool;
  // 先清单例再关池：对已 end() 的 Pool 再操作会抛错，被关掉的实例必须先断开引用。
  singleton = undefined;
  singletonPool = undefined;
  await closing?.end();
}