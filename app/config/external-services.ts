// 外部服务配置的统一启动判定（#1352，#1302 拆 1/11）：「环境 × 环境变量」
// 能不能启动，只在这里判。纯函数——是否生产、环境变量都由调用方传进来，
// 模块顶层不读 env，也不缓存判定结果（conventions：NODE_ENV 只在
// env.server.ts 读；Web 服务多实例，进程里不保存跨请求状态）。
//
// 启动挂点，判定失败即进程起不来：生产 Web 在 app/entry.server.tsx 加载时，
// 调度进程在 app/scheduler-cli.ts 的 main 里，vite dev server 在
// vite.config.ts 的 configureServer 里。各外部服务的子票往 RULES 里加本
// 服务的规则（缺 key、错 key 等），不要在别处另写启动校验（#1302 第 5 条
// 「适配器选择收口到一处」）。
//
// 目前的规则：
// - Q1：PAYMENT_GATEWAY 是只给自动化测试（Vitest，由 vite.config.ts 的
//   test.env 统一设）用的支付替身开关，生产环境设了任何非空值都拒绝启动。
// - D2：开发和生产的差别只在 key——非生产环境遇到 Stripe 正式 key
//   （STRIPE_SECRET_KEY 以 sk_live_ 开头、STRIPE_PUBLISHABLE_KEY 以
//   pk_live_ 开头）拒绝启动，和 #1118「生产拒绝测试密钥」对称。
//   （Q1、D2 是 #1302 的决定。）
// - 银行账号加密密钥 BANK_ACCOUNT_ENCRYPTION_KEYS（#1380）：生产未配置、
//   格式不对、等于开发回退密钥都拒绝启动；非生产未配置时放行（运行时
//   回退到开发回退密钥）。规则表外的单独一段，见 evaluateExternalServices。
//   调度进程走的是同一个判定：它本身不读写银行账号，生产也必须配这个变量。
//
// 报错只写变量名和规则，绝不带变量的值：报错会进启动日志，而值是密钥。

// 带 .ts 扩展名、引用只依赖 node 内置模块的密钥规则文件：本文件被
// vite.config.ts 引用，Vite 8 对配置文件里不带扩展名的相对导入会打兼容性
// 警告（#1352）。不要改成从 bank-account-crypto.server 引用——它一路 import
// 仓库里不带扩展名的模块（env、ids……），警告会回来。
import { bankAccountKeysProblem } from "../worker/bank-account-encryption-keys.ts";

export type ExternalServicesInput = {
  /** 是否生产环境：调用方用 isProduction() 判好传进来。 */
  production: boolean;
  /** 环境变量（生产取 process.env；vite dev 取 loadEnv 的结果）。 */
  env: Record<string, string | undefined>;
};

export type ExternalServicesVerdict =
  | { ok: true }
  | { ok: false; errors: string[] };

type Scope = "production" | "development";

interface Rule {
  /** 只在这个环境检查。 */
  scope: Scope;
  /** 出问题的变量：从这里取值，报错文案也点名它。 */
  variable: string;
  /** 拒绝启动的条件；入参已归一（见 configured）。 */
  violated: (value: string | undefined) => boolean;
  /** 固定文案：只写变量名和规则，不拼接变量的值。 */
  message: string;
}

function isSet(value: string | undefined): boolean {
  return value !== undefined;
}

/** 值以 prefix 开头即拒绝（没配不算）。 */
function hasPrefix(prefix: string) {
  return (value: string | undefined): boolean =>
    value !== undefined && value.startsWith(prefix);
}

const RULES: readonly Rule[] = [
  {
    scope: "production",
    variable: "PAYMENT_GATEWAY",
    violated: isSet,
    message:
      "生产环境不允许设置 PAYMENT_GATEWAY：它是只给自动化测试（Vitest）用的支付替身开关，" +
      "设了任何非空值都拒绝启动。",
  },
  {
    scope: "development",
    variable: "STRIPE_SECRET_KEY",
    violated: hasPrefix("sk_live_"),
    message:
      "非生产环境不允许 STRIPE_SECRET_KEY 以 sk_live_ 开头：" +
      "开发环境只能用 Stripe 测试 key（sk_test_ 前缀），正式 key 只能用在生产环境。",
  },
  {
    scope: "development",
    variable: "STRIPE_PUBLISHABLE_KEY",
    violated: hasPrefix("pk_live_"),
    message:
      "非生产环境不允许 STRIPE_PUBLISHABLE_KEY 以 pk_live_ 开头：" +
      "开发环境只能用 Stripe 测试 key（pk_test_ 前缀），正式 key 只能用在生产环境。",
  },
];

/** 空串和只有空白按「没配」算；其余去掉首尾空白后使用。 */
function configured(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.trim() || undefined;
}

export function evaluateExternalServices(
  input: ExternalServicesInput,
): ExternalServicesVerdict {
  const { production, env } = input;
  const scope: Scope = production ? "production" : "development";
  const errors: string[] = [];
  for (const rule of RULES) {
    if (rule.scope !== scope) continue;
    if (rule.violated(configured(env[rule.variable]))) {
      errors.push(rule.message);
    }
  }
  // 银行账号加密密钥（#1380）。没进规则表：它的原因随配置而变（未设置、
  // 第几项格式不对、用了开发回退密钥），Rule 的固定文案表达不了；解析规则
  // 和文案都在 crypto 模块（#1376），运行时读取用的是同一份。只在生产判，
  // 且必须拿原始值——configured() 会去掉首尾空白、把空白串当成没配，而
  // 运行时的解析不 trim、含空白就拒绝：过了 configured()，「␠1:密钥␠」启动
  // 能过、第一次加解密才报错；「␠␠␠」启动时报「未设置」、运行时却报
  // 「格式不对」。
  if (production) {
    const problem = bankAccountKeysProblem(env.BANK_ACCOUNT_ENCRYPTION_KEYS, true);
    if (problem !== undefined) errors.push(problem);
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

/** 判定不通过就抛错，让启动挂点所在的进程起不来；错误信息逐行列出全部问题。 */
export function assertExternalServices(input: ExternalServicesInput): void {
  const verdict = evaluateExternalServices(input);
  if (verdict.ok) return;
  throw new Error(
    `外部服务配置校验不通过，拒绝启动：\n${verdict.errors.map((error) => `- ${error}`).join("\n")}`,
  );
}
