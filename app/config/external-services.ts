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
// - 短信白名单 SMS_ALLOWLIST（#2470）：只给开发和验收用的开关（名单外
//   号码不发短信，运行时在 app/sms/sms-allowlist.ts），生产环境设了任何
//   非空值都拒绝启动（同 Q1 的方向：设了就违规）。
// - D2：开发和生产的差别只在 key——非生产环境遇到 Stripe 正式 key
//   （STRIPE_SECRET_KEY 以 sk_live_ 或受限正式 key 的 rk_live_ 开头、
//   STRIPE_PUBLISHABLE_KEY 以 pk_live_ 开头）拒绝启动，和 #1118「生产拒绝
//   测试密钥」对称。
//   （Q1、D2 是 #1302 的决定。）
// - 银行账号加密密钥 BANK_ACCOUNT_ENCRYPTION_KEYS（#1380）：生产未配置、
//   格式不对、等于开发回退密钥都拒绝启动；非生产未配置时放行（运行时
//   回退到开发回退密钥）。规则表外的单独一段，见 evaluateExternalServices。
//   调度进程走的是同一个判定：它本身不读写银行账号，生产也必须配这个变量。
// - STRIPE_API_BASE（#1451）：Stripe SDK 的请求地址，可选。开发和生产都查：
//   配了但不合规（不是 https:// 地址，也不是本机 http 地址；或带了路径、
//   查询、片段、userinfo）拒绝启动；没配、空串放行（用 SDK 的官方地址）。
//   判定和文案都来自 api-base-url.ts 的 parseApiBaseUrl——运行时建 Stripe
//   网关读这个变量用的是同一个函数，启动放行的值运行时不会抛错。
// - Stripe 的 3 个必填项（#1452，#1302 的 D3、E4）：STRIPE_SECRET_KEY、
//   STRIPE_PUBLISHABLE_KEY、STRIPE_WEBHOOK_SECRET 开发和生产都必须配——
//   除了 Vitest 用 PAYMENT_GATEWAY=fake 选 Fake，dev 和生产走同一个 Stripe
//   适配器。PAYMENT_GATEWAY=fake 时不查这三项（生产设这个开关已由 Q1 拒绝）。
// - AWS 短信的 3 个必填项（#1454，#1302 的 D3）：AWS_SMS_REGION、
//   AWS_SMS_ACCESS_KEY_ID、AWS_SMS_SECRET_ACCESS_KEY 开发和生产都必须配，
//   缺任何一个都拒绝启动，没有只给开发的退路（dev 不再把验证码打印到
//   日志）。AWS_SMS_ORIGINATION_IDENTITY 可选，不在这里查。报错里的
//   「缺：<变量名>。」这一段 scripts/smoke-prod.ts 按它匹配，不要改格式。
// - 地址补全的上游地址 ADDRESSFINDER_API_BASE（#1358、#1360，#1302 的 E2）：
//   可选，规则和 STRIPE_API_BASE 完全一样（同一个工厂出）——带密钥的请求
//   不能发到没校验过的地址。
// - 地址补全的 2 个凭据（#1360，#1302 的 D3，ADR 0016）：
//   ADDRESSFINDER_KEY、ADDRESSFINDER_SECRET 开发和生产都必须配，缺任何
//   一个都拒绝启动——没有「全不配就关闭补全」的退路（它取代了 ADR 0011
//   对「生产环境缺配置就失败」的例外），发布页的补全恒开启。
//   PAYMENT_GATEWAY=fake 时照样查：支付替身和地址补全无关。
// - 照片存储的 4 个必填项（#1357，#1302 的 D3、E1）：S3_ENDPOINT、
//   S3_BUCKET、S3_ACCESS_KEY_ID、S3_SECRET_ACCESS_KEY 开发和生产都必须
//   配，缺任何一个都拒绝启动。照片只走 S3 兼容存储，没有存本地磁盘的
//   退路（Web 服务多实例，照片不能落在某一台的本机盘）。S3_REGION 可选，
//   不在这里查。报错格式同短信。
// - 翻译的 Key（#1361，#1302 的 D3、E3，ADR 0016）：
//   GOOGLE_TRANSLATE_API_KEY 开发和生产都必须配，缺了就拒绝启动——没有
//   「没配 Key 就显示原文」的退路（它取代了 #28 对「生产环境缺配置就
//   失败」的例外）。配了 Key 但上游调用失败时才由运行时显示原文、记错误
//   日志（app/core/translation.ts）。PAYMENT_GATEWAY=fake 时照样查。
// - 翻译的上游地址 GOOGLE_TRANSLATE_API_BASE（#1359、#1361，#1302 的 E2）：
//   可选，规则和 STRIPE_API_BASE 完全一样（同一个工厂出）。
// - Web 核心配置 DATABASE_URL、SESSION_SECRET、APP_ORIGIN（#1711，#1422 拆
//   1/2）：只查生产 Web（input.web 为 true，只有 entry.server 传）；vite
//   dev 和调度进程不传 web，行为不变。DATABASE_URL 没配（空串、只有空白按
//   没配算）拒绝；SESSION_SECRET 没配、或等于开发回退密钥
//   DEV_SESSION_SECRET（app/auth/dev-session-secret.ts，不 import
//   secret.server.ts——见下面的注释）拒绝；APP_ORIGIN 没配、或不是纯
//   origin（带路径、查询或 userinfo）拒绝。调度进程不需要后两项，缺
//   DATABASE_URL 由它自己的组装报（repository.server.ts）。规则表外的单独
//   一段，见 evaluateExternalServices。
//
// 报错只写变量名和规则，绝不带变量的值：报错会进启动日志，而值是密钥
//（照片的 bucket、endpoint 也算——Worker 的证件照片存在那里）。

// 带 .ts 扩展名、引用只依赖 node 内置模块的密钥规则文件和地址校验文件：本
// 文件被 vite.config.ts 引用，Vite 8 对配置文件里不带扩展名的相对导入会打
// 兼容性警告（#1352）。不要改成从 bank-account-crypto.server 引用——它一路
// import 仓库里不带扩展名的模块（env、ids……），警告会回来。同理不能 import
// app/sms/*、app/photos/*：那会把 AWS SDK 拉进 vite 配置。同理不能 import
// app/address/*、app/translate/*。短信、照片存储、地址补全、翻译的变量名
// 和文案定义在这里，由 app/sms/sms-sender.server.ts、
// app/photos/photo-store.server.ts、app/address/address-lookup.server.ts、
// app/translate/translator.server.ts import（方向只能是这样）。
import { apiBaseUrlRequirement, parseApiBaseUrl } from "./api-base-url.ts";
import { DEV_SESSION_SECRET } from "../auth/dev-session-secret.ts";
import { bankAccountKeysProblem } from "../worker/bank-account-encryption-keys.ts";

export type ExternalServicesInput = {
  /** 是否生产环境：调用方用 isProduction() 判好传进来。 */
  production: boolean;
  /**
   * 是否 Web 进程（#1711）：只有生产 Web 才查 DATABASE_URL、SESSION_SECRET、
   * APP_ORIGIN（entry.server 传 true）。vite dev 和调度进程不传，那三项不查。
   */
  web?: boolean;
  /** 环境变量（生产取 process.env；vite dev 取 loadEnv 的结果）。 */
  env: Record<string, string | undefined>;
};

export type ExternalServicesVerdict =
  { ok: true } | { ok: false; errors: string[] };

type Scope = "production" | "development";

interface Rule {
  /** 只在这个环境检查。 */
  scope: Scope;
  /** 出问题的变量：从这里取值，报错文案也点名它。 */
  variable: string;
  /** 拒绝启动的条件；入参已归一（见 configured）。 */
  violated: (value: string | undefined) => boolean;
  /** 整份 env 满足这个条件时跳过本规则（入参是原始 env，自行用 configured 归一）。 */
  skipWhen?: (env: Record<string, string | undefined>) => boolean;
  /** 固定文案：只写变量名和规则，不拼接变量的值。 */
  message: string;
}

function isSet(value: string | undefined): boolean {
  return value !== undefined;
}

/**
 * AWS 短信的 3 个必填变量（#1454）。开发和生产同一条规则，运行时组装
 *（app/sms/sms-sender.server.ts 的 getServerSmsSender）从这里 import 名单：
 * 启动判定和组装报的是同一组变量。
 */
export const SMS_REQUIRED_ENV_VARS = [
  "AWS_SMS_REGION",
  "AWS_SMS_ACCESS_KEY_ID",
  "AWS_SMS_SECRET_ACCESS_KEY",
] as const;

/**
 * 短信白名单的变量名（#2470）：可选，只给开发和验收环境用。运行时读取
 *（app/sms/sms-sender.server.ts 组装时经 app/sms/sms-allowlist.ts 的
 * smsAllowlistFromEnv）和启动判定（生产设了就违规，见 RULES）都用这一个
 * 名字；由 sms 模块 import，本文件不反向 import app/sms/*（见文件头注释）。
 */
export const SMS_ALLOWLIST_ENV_VAR = "SMS_ALLOWLIST";

/** 短信必填项的规则：没配就拒绝（入参已过 configured()，空串、只有空白都是 undefined）。 */
function smsRequiredRule(variable: string, scope: Scope): Rule {
  return {
    scope,
    variable,
    violated: (value) => value === undefined,
    message: `AWS 短信配置缺：${variable}。开发和生产都必须配 3 个必填项（AWS_SMS_ORIGINATION_IDENTITY 可选）`,
  };
}

/**
 * 地址补全（AddressFinder）的 2 个凭据变量（#1360）。开发和生产同一条
 * 规则，运行时组装（app/address/address-lookup.server.ts 的
 * getServerAddressLookup）从这里 import 名单：启动判定和组装报的是同一组
 * 变量。
 */
export const ADDRESS_LOOKUP_ENV_VARS = [
  "ADDRESSFINDER_KEY",
  "ADDRESSFINDER_SECRET",
] as const;

/** 地址补全凭据的规则：没配就拒绝（入参已过 configured()，空串、只有空白都是 undefined）。 */
function addressRequiredRule(variable: string, scope: Scope): Rule {
  return {
    scope,
    variable,
    violated: (value) => value === undefined,
    message: `地址补全配置缺：${variable}。开发和生产都必须配 ADDRESSFINDER_KEY、ADDRESSFINDER_SECRET`,
  };
}

/**
 * 照片存储（S3 兼容对象存储）的 4 个必填变量（#1357，#1302 的 D3、E1）。
 * 开发和生产同一条规则，没有存本地磁盘的退路；S3_REGION 可选，不在名单
 * 里。运行时组装（app/photos/photo-store.server.ts 的 getServerPhotoStore）
 * 从这里 import 名单：启动判定和组装查的是同一组变量。
 */
export const S3_REQUIRED_ENV_VARS = [
  "S3_ENDPOINT",
  "S3_BUCKET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
] as const;

/** 照片必填项的报错文案：启动规则和运行时组装共用同一句，只写变量名。 */
export function s3RequiredMessage(variable: string): string {
  return `S3 照片存储配置缺：${variable}。开发和生产都必须配 4 个必填项（S3_REGION 可选）`;
}

/** 照片必填项的规则：没配就拒绝（入参已过 configured()，空串、只有空白都是 undefined）。 */
function s3RequiredRule(variable: string, scope: Scope): Rule {
  return {
    scope,
    variable,
    violated: (value) => value === undefined,
    message: s3RequiredMessage(variable),
  };
}

/**
 * 翻译（Google）的 Key（#1361）。开发和生产同一条规则，运行时组装
 *（app/translate/translator.server.ts 的 getServerTranslator）从这里 import
 * 变量名和文案：启动判定和组装报的是同一句。
 */
export const TRANSLATE_REQUIRED_ENV_VAR = "GOOGLE_TRANSLATE_API_KEY";

/** 翻译 Key 的报错文案：启动规则和运行时组装共用同一句，只写变量名。 */
export function translateRequiredMessage(variable: string): string {
  return `翻译配置缺：${variable}。开发和生产都必须配 GOOGLE_TRANSLATE_API_KEY（GOOGLE_TRANSLATE_API_BASE 可选）`;
}

/** 翻译 Key 的规则：没配就拒绝（入参已过 configured()，空串、只有空白都是 undefined）。 */
function translateRequiredRule(variable: string, scope: Scope): Rule {
  return {
    scope,
    variable,
    violated: (value) => value === undefined,
    message: translateRequiredMessage(variable),
  };
}

/**
 * Stripe 的 3 个必填变量（#1452，#1302 的 D3、E4）。dev 和生产走同一个
 * Stripe 适配器，缺任何一个都拒绝启动。导出给生产配置清单的覆盖测试
 *（app/env-production-example.test.ts，#1422）：模板名单从这里取。
 */
export const STRIPE_REQUIRED_ENV_VARS = [
  "STRIPE_SECRET_KEY",
  "STRIPE_PUBLISHABLE_KEY",
  "STRIPE_WEBHOOK_SECRET",
] as const;

/**
 * 是否选了支付替身（#1452）：只认 PAYMENT_GATEWAY 去掉首尾空白后等于
 * "fake"。启动判定和 marketplace.server.ts 的网关选择共用这一个判定，
 * 保证启动放行的配置运行时不会因缺 Stripe key 抛错。
 */
export function selectsFakePaymentGateway(value: string | undefined): boolean {
  return value?.trim() === "fake";
}

/**
 * Stripe 必填项的规则：没配就拒绝；选了支付替身（PAYMENT_GATEWAY=fake）时
 * 跳过——只有 Vitest 会这样设，生产设了由 Q1 那条拒绝，不再重复报缺 key。
 */
function stripeRequiredRule(variable: string, scope: Scope): Rule {
  return {
    scope,
    variable,
    violated: (value) => value === undefined,
    skipWhen: (env) => selectsFakePaymentGateway(env.PAYMENT_GATEWAY),
    message:
      `Stripe 配置缺：${variable}。开发和生产都必须配 STRIPE_SECRET_KEY、STRIPE_PUBLISHABLE_KEY、` +
      "STRIPE_WEBHOOK_SECRET（只有自动化测试用 PAYMENT_GATEWAY 选支付替身时不查）",
  };
}

/** 值以 prefix 开头即拒绝（没配不算）。 */
function hasPrefix(prefix: string) {
  return (value: string | undefined): boolean =>
    value !== undefined && value.startsWith(prefix);
}

// #1451、#1360、#1361：外部服务的上游地址变量（STRIPE_API_BASE、
// ADDRESSFINDER_API_BASE、GOOGLE_TRANSLATE_API_BASE）。开发和生产都查，
// 所以规则表里两种环境各一条
//（Rule.scope 只认一种环境），共用这一份判定和文案。入参已经过
// configured()：空串、只有空白是 undefined（放行），所以 parseApiBaseUrl
// 只会在「配了但不合规」时抛错。
function apiBaseUrlRule(variable: string): Pick<Rule, "variable" | "violated" | "message"> {
  return {
    variable,
    violated: (value) => {
      if (value === undefined) return false;
      try {
        parseApiBaseUrl(variable, value);
        return false;
      } catch {
        return true;
      }
    },
    message: apiBaseUrlRequirement(variable),
  };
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
    scope: "production",
    variable: SMS_ALLOWLIST_ENV_VAR,
    violated: isSet,
    message:
      "生产环境不允许设置 SMS_ALLOWLIST：短信白名单是开发和验收用的开关" +
      "（名单外号码不发短信），设了任何非空值都拒绝启动。",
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
    variable: "STRIPE_SECRET_KEY",
    violated: hasPrefix("rk_live_"),
    message:
      "非生产环境不允许 STRIPE_SECRET_KEY 以 rk_live_ 开头：" +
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
  { scope: "production", ...apiBaseUrlRule("STRIPE_API_BASE") },
  { scope: "development", ...apiBaseUrlRule("STRIPE_API_BASE") },
  ...STRIPE_REQUIRED_ENV_VARS.flatMap((variable) => [
    stripeRequiredRule(variable, "production"),
    stripeRequiredRule(variable, "development"),
  ]),
  ...SMS_REQUIRED_ENV_VARS.flatMap((variable) => [
    smsRequiredRule(variable, "production"),
    smsRequiredRule(variable, "development"),
  ]),
  { scope: "production", ...apiBaseUrlRule("ADDRESSFINDER_API_BASE") },
  { scope: "development", ...apiBaseUrlRule("ADDRESSFINDER_API_BASE") },
  ...ADDRESS_LOOKUP_ENV_VARS.flatMap((variable) => [
    addressRequiredRule(variable, "production"),
    addressRequiredRule(variable, "development"),
  ]),
  ...S3_REQUIRED_ENV_VARS.flatMap((variable) => [
    s3RequiredRule(variable, "production"),
    s3RequiredRule(variable, "development"),
  ]),
  translateRequiredRule(TRANSLATE_REQUIRED_ENV_VAR, "production"),
  translateRequiredRule(TRANSLATE_REQUIRED_ENV_VAR, "development"),
  { scope: "production", ...apiBaseUrlRule("GOOGLE_TRANSLATE_API_BASE") },
  { scope: "development", ...apiBaseUrlRule("GOOGLE_TRANSLATE_API_BASE") },
];

/**
 * 「配了没有」的统一定义：空串和只有空白按「没配」算（undefined）；其余
 * 去掉首尾空白后使用。运行时组装必填项时（如 getServerPhotoStore）也用
 * 它，和启动判定对同一个值给出同一个结论。
 */
export function configured(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.trim() || undefined;
}

/**
 * APP_ORIGIN 的纯 origin 判定（#1711）：与 app/http.server.ts 的
 * readAppOrigin 同口径（new URL 后比对 origin），但不 import 它——那会把
 * node 专有依赖拉进 vite 配置（见文件头注释）。必须拿原始值：trim 后再判
 * 会出现「 https://host 」启动放行、运行时每个请求都报错（readAppOrigin
 * 不 trim）。
 */
function isPureOrigin(value: string): boolean {
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

export function evaluateExternalServices(
  input: ExternalServicesInput,
): ExternalServicesVerdict {
  const { production, env } = input;
  const scope: Scope = production ? "production" : "development";
  const errors: string[] = [];
  for (const rule of RULES) {
    if (rule.scope !== scope) continue;
    if (rule.skipWhen?.(env)) continue;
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
    const problem = bankAccountKeysProblem(
      env.BANK_ACCOUNT_ENCRYPTION_KEYS,
      true,
    );
    if (problem !== undefined) errors.push(problem);
  }
  // Web 核心配置（#1711，#1422 拆 1/2）。没进规则表：原因同银行密钥——
  // SESSION_SECRET 要区分「没配」和「用了开发回退密钥」，APP_ORIGIN 要区分
  // 「没配」和「不是纯 origin」，Rule 的固定文案表达不了。只在生产 Web 判
  //（web 只有 entry.server 传）；SESSION_SECRET 走 configured()（空白按没配
  // 算），运行时 readSessionSecret 的判定只会更宽（空白串原样当密钥用），
  // 不会出现启动拒了、运行时却放行的错位。APP_ORIGIN 拿原始值，理由见
  // isPureOrigin。报错只点名变量、绝不带值：DATABASE_URL 含密码，
  // SESSION_SECRET 是密钥，APP_ORIGIN 的原值不进日志。
  if (production && input.web) {
    if (configured(env.DATABASE_URL) === undefined) {
      errors.push("未设置 DATABASE_URL：生产 Web 必须配置 PostgreSQL 连接串");
    }
    const sessionSecret = configured(env.SESSION_SECRET);
    if (sessionSecret === undefined) {
      errors.push("未设置 SESSION_SECRET：生产 Web 必须配置登录会话的签名密钥");
    } else if (sessionSecret === DEV_SESSION_SECRET) {
      errors.push(
        "SESSION_SECRET 不能使用开发回退密钥：生产 Web 必须配置独立的签名密钥",
      );
    }
    const appOrigin = env.APP_ORIGIN;
    if (appOrigin === undefined || appOrigin === "") {
      errors.push(
        "未设置 APP_ORIGIN：生产 Web 必须配置站点的公网来源，形如 https://host",
      );
    } else if (!isPureOrigin(appOrigin)) {
      errors.push(
        "APP_ORIGIN 必须是不带路径、查询或 userinfo 的 origin（形如 https://host）",
      );
    }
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
