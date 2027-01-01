// e2e 复用库模式的库名护栏（#229，#195 2a）：角色没有 CREATEDB 时
// e2e/run.ts 会退回「复用连接串指向的当前库并清空全部业务表」，这一步
// 是真实的 TRUNCATE，连接串指到真实库就会把数据清掉。所以只有库名匹配
// /(test|e2e|sandbox)/i，或 E2E_REUSE_DB 的值精确等于库名（明确点名要清
// 的库）时才放行；其余一律拒绝运行（#195 上 sandcastle:decided 的选项 C）。
//
// 纯函数、无副作用：e2e/run.ts 顶层直接执行 main()，测试不能 import 它，
// 判定逻辑放本文件，由 run.ts 调用、由 scripts/e2e-guard.test.ts 直接测。
// 用法说明见 e2e/README.md。流水线沙箱的判定 inSandbox 另被压测脚本的主机
// 护栏（scripts/bench-db-guard.ts，#3900）复用。

/** 库名里出现这些片段（不区分大小写）即视为非真实库。 */
const REUSABLE_DB_NAME = /(test|e2e|sandbox)/i;

/**
 * sandpipe 给每张票建的测试库：库名形如 sp_<项目哈希>_<票号>_<时间>_<随机>，
 * 角色没有 CREATEDB。只在流水线沙箱里（有 SANDCASTLE_PROFILE 或
 * SANDCASTLE_RUN_ID）才认这个形状。
 */
const SANDPIPE_DB_NAME = /^sp_[0-9a-f]+_/;

/**
 * 是否在流水线沙箱里：SANDCASTLE_PROFILE 或 SANDCASTLE_RUN_ID 任一非空
 * 即是。只看环境变量、不看主机——沙箱里数据库等服务用容器服务名做主机名。
 */
export function inSandbox(
  env: { SANDCASTLE_PROFILE?: string; SANDCASTLE_RUN_ID?: string },
): boolean {
  return Boolean(env.SANDCASTLE_PROFILE || env.SANDCASTLE_RUN_ID);
}

/**
 * 流水线沙箱里自动点名复用当前库：库名是 sandpipe 的每票测试库时返回库名
 * （相当于 E2E_REUSE_DB=<库名>），否则 undefined。agent 不用再自己摸索
 * 「建库 42501 → 设 E2E_REUSE_DB → 库名过不了护栏 → 改成库名」这一圈。
 */
export function sandboxReuseValue(
  dbName: string,
  env: { SANDCASTLE_PROFILE?: string; SANDCASTLE_RUN_ID?: string },
): string | undefined {
  return inSandbox(env) && SANDPIPE_DB_NAME.test(dbName) ? dbName : undefined;
}

/**
 * 复用模式是否允许清空这个库。fail-closed：库名为空串（连接串没写库）、
 * E2E_REUSE_DB 未设置时都拒绝——宁可让运行方多设一次变量，也不冒险
 * TRUNCATE 一个没被明确点名的库。
 */
export function reuseDbAllowed(
  dbName: string,
  reuseValue: string | undefined,
): boolean {
  if (dbName === "" || !reuseValue) {
    return false;
  }
  return reuseValue === dbName || REUSABLE_DB_NAME.test(dbName);
}

/** 拒绝时打印的原因：说清后果、规则和自救办法（run.ts 里 console.error）。 */
export function reuseDbDeniedReason(dbName: string): string {
  return [
    `拒绝复用当前库 "${dbName}"：复用模式会清空目标库的全部数据（categories 除外）。`,
    `库名须匹配 /(test|e2e|sandbox)/i，或 E2E_REUSE_DB 的值等于库名，当前两条都不满足。`,
    `确要清空这个库时，把 E2E_REUSE_DB 设成库名本身（E2E_REUSE_DB=${dbName}）再跑。`,
    `详见 e2e/README.md。`,
  ].join("\n");
}
