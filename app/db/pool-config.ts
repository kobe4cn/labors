// pg 连接池参数的解析（#2463）：PG_POOL_MAX / PG_CONNECTION_TIMEOUT_MS
// 都是可选——未设或去空白后为空串时用默认值（与既有 createServerPool 的
// 现状一致：max 10、建连超时 5000ms）。解析零依赖、入参是 env 形状的
// 记录：不直接读 process.env，读取点在 repository.server.ts 的
// getServerPool() 里（该文件顶层不许读 env，build 时路由模块会被静态
// 执行）。
//
// 非法值抛错、不静默回落：配错的池参数要么在第一次取连接时暴露，要么
// 一直按错的跑，后者更难排查。错误信息只写变量名和规则、不回显原值
//（环境变量可能带敏感字符，也不给探测回显渠道），写法照
// parseAdvanceIntervalMs。
//
// 超时上限 7000 来自调度进程连库检查的预算：建连超时 + SELECT 1 的 2 秒
// （SCHEDULER_DB_CHECK_TIMEOUT_MS）要小于 ECS 健康检查的 10 秒
//（infra/ecs.tf），所以解析时强制拒绝更大的值。

/** 池上限未设时的默认值：pg 连接池默认 10，保持现状（容量估算见 runbook）。 */
export const DEFAULT_POOL_MAX = 10;

/** 建连超时未设时的默认值：网络黑洞时 5 秒内失败，请求拿到 500 而不是挂起。 */
export const DEFAULT_CONNECTION_TIMEOUT_MS = 5000;

/** 建连超时的上限：调度连库检查「建连 + SELECT 1 的 2 秒」要小于 ECS 健康检查的 10 秒。 */
export const MAX_CONNECTION_TIMEOUT_MS = 7000;

export type PoolConfig = {
  max: number;
  connectionTimeoutMillis: number;
};

// 只认十进制正整数字面量：无符号、无空白、无小数点、无前导零、无科学计数。
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;

function parseOptionalPositiveInt(
  name: string,
  rule: string,
  raw: unknown,
): number | undefined {
  if (raw === undefined) return undefined;
  // env 按类型只有 string | undefined；运行时仍挡一下非字符串，防止被
  // 强转后放行（如数组 ["10"]）。
  if (typeof raw !== "string") {
    throw new Error(`${name} 非法：必须是${rule}`);
  }
  const trimmed = raw.trim();
  // 去空白后为空串当没配：编排平台注入的 secret 可能只剩空白。
  if (trimmed === "") return undefined;
  if (!POSITIVE_INT_PATTERN.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
    throw new Error(`${name} 非法：必须是${rule}`);
  }
  return Number(trimmed);
}

/**
 * 解析连接池参数：`PG_POOL_MAX` → max、`PG_CONNECTION_TIMEOUT_MS` →
 * connectionTimeoutMillis。超时超过 MAX_CONNECTION_TIMEOUT_MS 抛错
 *（会破坏调度进程的健康检查预算，见文件头注释）。
 */
export function parsePoolConfig(
  env: Record<string, string | undefined>,
): PoolConfig {
  const max = parseOptionalPositiveInt(
    "PG_POOL_MAX",
    "十进制正整数（每个进程的连接池上限）",
    env.PG_POOL_MAX,
  );
  const timeout = parseOptionalPositiveInt(
    "PG_CONNECTION_TIMEOUT_MS",
    "十进制正整数（毫秒）",
    env.PG_CONNECTION_TIMEOUT_MS,
  );
  const resolvedTimeout = timeout ?? DEFAULT_CONNECTION_TIMEOUT_MS;
  if (resolvedTimeout > MAX_CONNECTION_TIMEOUT_MS) {
    throw new Error(
      `PG_CONNECTION_TIMEOUT_MS 非法：不能超过 ${MAX_CONNECTION_TIMEOUT_MS}（毫秒）——建连超时加上 SELECT 1 的 2 秒要小于 ECS 健康检查的 10 秒`,
    );
  }
  return {
    max: max ?? DEFAULT_POOL_MAX,
    connectionTimeoutMillis: resolvedTimeout,
  };
}
