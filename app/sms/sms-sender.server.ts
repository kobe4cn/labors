import { existsSync } from "node:fs";

import type { SmsSender } from "../core/ports";
import { isProduction } from "../env.server";
import { AwsSmsSender, createAwsSmsClient } from "./aws-sms-sender";
import { ConsoleSmsSender } from "./console-sms-sender";

/**
 * 服务端短信出口单例（#668）：页面统一从这里拿 SmsSender。
 * 4 个 AWS_SMS_* 变量都配了用 AwsSmsSender，开发环境全不配退回
 * ConsoleSmsSender（打印到日志），生产环境全不配直接抛错；
 * 只配一部分直接报错，不让「配了一半静默落到日志」溜过去。
 *
 * 顶层不读环境变量、不建客户端：路由模块在 `npm run build` 时会被静态
 * 执行（collect exports），建客户端的话没配 AWS_SMS 连 build 都过不了
 * （写法同 app/photos/photo-store.server.ts）。
 */

// 空字符串按「没配」算。
export const SMS_ENV_VARS = [
  "AWS_SMS_REGION",
  "AWS_SMS_ACCESS_KEY_ID",
  "AWS_SMS_SECRET_ACCESS_KEY",
  "AWS_SMS_ORIGINATION_IDENTITY",
] as const;

let singleton: SmsSender | undefined;
let singletonClient: ReturnType<typeof createAwsSmsClient> | undefined;

export function getServerSmsSender(): SmsSender {
  if (singleton) {
    return singleton;
  }
  // Vite dev 不把非 VITE_ 前缀的变量放进 process.env，本地开发从 .env 读
  //（写法同 photo-store.server.ts）。只在 undefined 时读：测试把值 stub
  // 成 "" 时不能被本地 .env 覆盖。
  if (
    SMS_ENV_VARS.some((name) => process.env[name] === undefined) &&
    existsSync(".env")
  ) {
    process.loadEnvFile(".env");
  }
  const region = process.env.AWS_SMS_REGION;
  const accessKeyId = process.env.AWS_SMS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SMS_SECRET_ACCESS_KEY;
  const originationIdentity = process.env.AWS_SMS_ORIGINATION_IDENTITY;
  // 报错只列变量名，不带任何变量的值（凭据、号码池 ID 都不进日志）。
  const missing = SMS_ENV_VARS.filter((name) => !process.env[name]);
  if (region && accessKeyId && secretAccessKey && originationIdentity) {
    singletonClient = createAwsSmsClient({
      region,
      accessKeyId,
      secretAccessKey,
    });
    singleton = new AwsSmsSender(singletonClient, originationIdentity);
    return singleton;
  }
  if (missing.length === SMS_ENV_VARS.length) {
    if (isProduction()) {
      throw new Error(
        `生产环境缺 AWS 短信配置，缺：${missing.join(", ")}。生产必须 4 个全配（${SMS_ENV_VARS.join("、")}），全不配只允许在开发环境（此时短信打印到服务器日志）`,
      );
    }
    singleton = new ConsoleSmsSender();
  } else {
    throw new Error(
      `AWS_SMS_* 环境变量只配了一部分，缺：${missing.join(", ")}。4 个要么全配（${SMS_ENV_VARS.join("、")}），要么全不配（开发环境不配时短信打印到服务器日志；生产环境必须 4 个全配）`,
    );
  }
  return singleton;
}

export async function closeServerSmsSender(): Promise<void> {
  const closingClient = singletonClient;
  // 先清单例引用，SDK 客户端顺手销毁（断开连接）。
  singleton = undefined;
  singletonClient = undefined;
  await closingClient?.destroy();
}
