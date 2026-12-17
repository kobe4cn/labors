// 数据库迁移命令的主体（#1750，父票 #1424）：把 runMigrations 接到可注入
// 的连接池依赖上，等价于 drizzle-kit migrate（同一张迁移表、同一个相对
// 路径 drizzle），进程接线在 app/db/migrate-cli.ts，打包与直跑见
// vite.scheduler.config.ts。生产镜像不带 devDependencies，没有 drizzle-kit，
// 部署流水线的一次性迁移任务跑的是这个产物（runbook 由 #1753 改）。
//
// 连接串从环境变量 DATABASE_URL 读，不经命令行；本命令没有参数。连接串
// 含密码，任何输出（stdout / stderr）都不回显连接串；连不上库、迁移出错
// 时 pg 的错误 message 可能带主机名与连接参数，也一律只打固定文案——
// 排查先看任务日志里的连接错误码，连接串本身怎么配见 #1716。
/** DATABASE_URL 缺失或为空的固定文案：连接串只从环境变量取。 */
export const MIGRATE_BAD_DATABASE_URL =
  "未设置 DATABASE_URL：连接串从任务定义的 secrets 注入环境变量，请检查后重试";

/** 建池、迁移、关池失败的固定兜底文案：不回显 error.message。 */
export const MIGRATE_UNEXPECTED_FAILURE =
  "迁移失败：数据库操作出错（请确认 DATABASE_URL 指向的库可达、账号密码正确后重试）";

/** 迁移成功的固定文案（stdout 一行）。 */
export const MIGRATE_SUCCESS = "迁移完成：未跑的迁移已全部执行";

/**
 * 命令主体对连接池的最小要求：主体只负责结束后关池，查询都走注入的
 * migrate。真实实现是 pg 的 Pool（结构上满足本接口），测试换假实现。
 */
export interface MigratePool {
  end(): Promise<void>;
}

/** runMigrateMain 注入的进程 I/O 与连接池依赖（测试换假实现）。 */
export interface MigrateMainDeps<Pool extends MigratePool = MigratePool> {
  env: Record<string, string | undefined>;
  createPool(url: string): Pool;
  migrate(pool: Pool): Promise<void>;
  out(s: string): void;
  err(s: string): void;
}

/**
 * 数据库迁移的一次运行：从环境变量取连接串 → 建池 → 执行全部未跑的
 * 迁移 → 打一行成功文案。返回退出码（调用方设 process.exitCode，本函数
 * 不碰进程）。DATABASE_URL 缺失或为空打固定文案、不建池；之后任何一步
 * 抛错（建池、连接、迁移）都落同一条固定兜底文案、退出码 1。结束时关池
 * ——关池失败的报错可能带连接串，吞掉、不外抛成未捕获的 rejection，
 * 也不改变退出码。
 */
export async function runMigrateMain<Pool extends MigratePool>(
  deps: MigrateMainDeps<Pool>,
): Promise<number> {
  const url = deps.env.DATABASE_URL;
  if (url === undefined || url.trim() === "") {
    deps.err(`${MIGRATE_BAD_DATABASE_URL}\n`);
    return 1;
  }

  let exitCode = 1;
  let pool: Pool | undefined;
  try {
    pool = deps.createPool(url);
    await deps.migrate(pool);
    deps.out(`${MIGRATE_SUCCESS}\n`);
    exitCode = 0;
  } catch {
    // 不绑定 error：pg 的 message / detail 可能带主机名与连接参数。
    deps.err(`${MIGRATE_UNEXPECTED_FAILURE}\n`);
    exitCode = 1;
  } finally {
    if (pool !== undefined) {
      try {
        await pool.end();
      } catch {
        // 退出码以业务结果为准；原因按任务日志排查，不打到 stderr。
      }
    }
  }
  return exitCode;
}
