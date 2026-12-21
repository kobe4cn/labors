import { existsSync } from "node:fs";

import {
  SMS_ALLOWLIST_ENV_VAR,
  SMS_REQUIRED_ENV_VARS,
} from "../config/external-services";
import type { SmsSender } from "../core/ports";
import { isProduction } from "../env.server";
import { AwsSmsSender, createAwsSmsClient } from "./aws-sms-sender";
import { AllowlistSmsSender, smsAllowlistFromEnv } from "./sms-allowlist";

/**
 * 服务端短信出口单例（#668）：页面统一从这里拿 SmsSender。
 * 开发和生产是同一条规则（#1454，#1302 的 D3）：3 个必填的 AWS_SMS_*
 *（名单 SMS_REQUIRED_ENV_VARS，启动判定在 app/config/external-services.ts）
 * 缺任何一个都抛错、点名缺的变量，没有日志退路——验证码不进日志。
 * AWS_SMS_ORIGINATION_IDENTITY 可选：没配（空串、只有空白）时请求里不带
 * OriginationIdentity，走共享池；配了传 trim 后的值。
 * 非生产环境还可配 SMS_ALLOWLIST（#2470，逗号分隔的号码）：配了它，名单
 * 外的号码不调 AWS、按「未发送」抛错（sms-allowlist.ts），名单内仍走真实
 * AWS；没配时行为不变，生产配了它由启动判定拒绝、这里也不生效。
 *
 * 顶层不读环境变量、不建客户端：路由模块在 `npm run build` 时会被静态
 * 执行（collect exports），建客户端的话没配 AWS_SMS 连 build 都过不了
 * （写法同 app/photos/photo-store.server.ts）。
 */

// 空字符串和只有空白（空格、TAB 等）都按「没配」算：读值时统一 trim，
// 值前后带空白时用 trim 后的值构造（#795，防 .env 里手滑多敲空格
// 把凭据或号码池 ID 弄成「配了一半」或带空格的值）。
export const SMS_ENV_VARS = [
  ...SMS_REQUIRED_ENV_VARS,
  "AWS_SMS_ORIGINATION_IDENTITY",
] as const;

/** 必填的 3 个变量：名单只有一份（启动判定也用它），这里再导出给调用方和测试。 */
export { SMS_REQUIRED_ENV_VARS };

let singleton: SmsSender | undefined;
let singletonClient: ReturnType<typeof createAwsSmsClient> | undefined;

/** 读一个 AWS_SMS_* 变量并 trim：undefined 还是 undefined，空白的值 trim 成空串。 */
function trimSmsEnv(name: (typeof SMS_ENV_VARS)[number]): string | undefined {
  const value = process.env[name];
  return value === undefined ? undefined : value.trim();
}

export function getServerSmsSender(): SmsSender {
  if (singleton) {
    return singleton;
  }
  // Vite dev 不把非 VITE_ 前缀的变量放进 process.env，本地开发从 .env 读
  //（写法同 photo-store.server.ts）。只看 3 个必填项、只在 undefined 时读：
  // origination 平时就不配，不能因为它去读 .env；测试把值 stub 成 "" 时
  // 不能被本地 .env 覆盖。非生产时 SMS_ALLOWLIST 为 undefined 也要读
  //（#2470）：AWS 变量在 shell 里 export、名单只写在 .env 时，不读的话
  // 名单悄悄失效、照常发给任意号码。loadEnvFile 不覆盖已有的键。
  const missingRequired = SMS_REQUIRED_ENV_VARS.some(
    (name) => process.env[name] === undefined,
  );
  const missingAllowlist =
    !isProduction() && process.env[SMS_ALLOWLIST_ENV_VAR] === undefined;
  if ((missingRequired || missingAllowlist) && existsSync(".env")) {
    process.loadEnvFile(".env");
  }
  const region = trimSmsEnv("AWS_SMS_REGION");
  const accessKeyId = trimSmsEnv("AWS_SMS_ACCESS_KEY_ID");
  const secretAccessKey = trimSmsEnv("AWS_SMS_SECRET_ACCESS_KEY");
  const originationIdentity = trimSmsEnv("AWS_SMS_ORIGINATION_IDENTITY");
  if (!region || !accessKeyId || !secretAccessKey) {
    // 报错只列变量名，不带任何变量的值（凭据、号码池 ID 都不进日志）。
    const missing = SMS_REQUIRED_ENV_VARS.filter((name) => !trimSmsEnv(name));
    throw new Error(
      `AWS 短信配置缺：${missing.join(", ")}。开发和生产都必须配 3 个必填项（AWS_SMS_ORIGINATION_IDENTITY 可选）`,
    );
  }
  singletonClient = createAwsSmsClient({
    region,
    accessKeyId,
    secretAccessKey,
  });
  // 没配（trim 后为空）传 undefined：AwsSmsSender 这时请求里不带
  // OriginationIdentity 这个键。
  const awsSender = new AwsSmsSender(
    singletonClient,
    originationIdentity || undefined,
  );
  // 短信白名单（#2470）：非生产配了 SMS_ALLOWLIST 时包一层，名单外的
  // 号码不调 AWS。要在上面的 loadEnvFile 之后取（名单只写在 .env、AWS
  // 变量也在 .env 时靠它读到）；生产 smsAllowlistFromEnv 返回 undefined
  //（生产配了这个变量由 app/config/external-services.ts 的启动判定拒绝），
  // 不在模块顶层读、不单独缓存，close 后重新组装才反映新的 env。
  const allowlist = smsAllowlistFromEnv();
  singleton =
    allowlist === undefined ? awsSender : new AllowlistSmsSender(awsSender, allowlist);
  return singleton;
}

export async function closeServerSmsSender(): Promise<void> {
  const closingClient = singletonClient;
  // 先清单例引用，SDK 客户端顺手销毁（断开连接）。
  singleton = undefined;
  singletonClient = undefined;
  await closingClient?.destroy();
}
