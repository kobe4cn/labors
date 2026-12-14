import {
  PinpointSMSVoiceV2Client,
  SendTextMessageCommand,
} from "@aws-sdk/client-pinpoint-sms-voice-v2";

import type { SmsSender } from "../core/ports";

/**
 * AwsSmsSender 依赖的 SDK 客户端子集：只用到 send，
 * 测试注入假客户端（app/sms/aws-sms-sender.test.ts），
 * 生产传 createAwsSmsClient 的返回值（#668）。
 */
export interface SmsLikeClient {
  send(command: unknown): Promise<unknown>;
}

export interface AwsSmsClientOptions {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * 客户端的超时与重试上限（毫秒 / 次）：SDK 默认不超时（requestTimeout=0）
 * 且最多发 3 次。短信在登录的同步路径上，AWS 不响应时请求会一直挂着，
 * 重试还可能重复发短信，所以收紧成连接 3 秒、单次请求 5 秒、最多 2 次
 *（#795）。throwOnRequestTimeout 必须为 true：@smithy/node-http-handler
 * 默认在 requestTimeout 到点时只打一条警告、请求照样挂着，不会失败。
 */
export const AWS_SMS_CLIENT_LIMITS = {
  connectionTimeout: 3000,
  requestTimeout: 5000,
  throwOnRequestTimeout: true,
  maxAttempts: 2,
} as const;

/**
 * 建 AWS Pinpoint SMS Voice v2 客户端：只构造不发请求。
 * 只在服务端装配时调用，不要在模块顶层建实例（npm run build 会静态
 * 执行模块，写法同 app/photos/s3-photo-store.ts 的 createS3Client）。
 * 凭据显式传入、不用 SDK 默认凭据链：避免它静默读标准 AWS_* 变量
 * （配置用 AWS_SMS_* 前缀的原因，见 #575 的决定）。
 */
export function createAwsSmsClient(
  options: AwsSmsClientOptions,
): PinpointSMSVoiceV2Client {
  return new PinpointSMSVoiceV2Client({
    region: options.region,
    credentials: {
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
    },
    requestHandler: {
      connectionTimeout: AWS_SMS_CLIENT_LIMITS.connectionTimeout,
      requestTimeout: AWS_SMS_CLIENT_LIMITS.requestTimeout,
      throwOnRequestTimeout: AWS_SMS_CLIENT_LIMITS.throwOnRequestTimeout,
    },
    maxAttempts: AWS_SMS_CLIENT_LIMITS.maxAttempts,
  });
}

/**
 * AWS 短信发送失败：只带 SDK 错误的 name 和 HTTP 状态码，不带原
 * message 和 cause——app/entry.server.tsx 的 handleError 会原样打印
 * 非 Drizzle 错误的 message 和 stack，而 SDK 的错误信息可能回显
 * 手机号或短信内容（验证码）。
 */
export class SmsSendError extends Error {
  constructor(
    readonly sdkErrorName: string,
    readonly httpStatusCode?: number,
  ) {
    super(
      `AWS 短信发送失败：${sdkErrorName}` +
        (httpStatusCode === undefined ? "" : `（HTTP ${httpStatusCode}）`),
    );
    this.name = "SmsSendError";
  }
}

/**
 * AWS 短信适配器（#668）：验证码一类的事务短信用 TRANSACTIONAL 优先级。
 * phone 由调用方保证是 E.164。
 * originationIdentity 可选（#1454，#1302）：新西兰只能用短代码，沙箱阶段
 * 没有专用的 origination identity，所以没配 AWS_SMS_ORIGINATION_IDENTITY 时
 * 请求里不带 OriginationIdentity 这个键（不是传 undefined），走共享池；
 * 配了就照传。trim 由组装方（getServerSmsSender）做。
 * 不打日志：号码和内容（验证码）不进日志。
 */
export class AwsSmsSender implements SmsSender {
  constructor(
    private readonly client: SmsLikeClient,
    private readonly originationIdentity?: string,
  ) {}

  async sendSms(phone: string, message: string): Promise<void> {
    try {
      await this.client.send(
        new SendTextMessageCommand({
          DestinationPhoneNumber: phone,
          MessageBody: message,
          ...(this.originationIdentity === undefined
            ? {}
            : { OriginationIdentity: this.originationIdentity }),
          MessageType: "TRANSACTIONAL",
        }),
      );
    } catch (err) {
      throw toSmsSendError(err);
    }
  }
}

/** 从未知形状的 SDK 错误里只提取 name 和 $metadata.httpStatusCode。 */
function toSmsSendError(err: unknown): SmsSendError {
  let sdkErrorName = "UnknownError";
  let httpStatusCode: number | undefined;
  if (typeof err === "object" && err !== null) {
    const name: unknown = (err as { name?: unknown }).name;
    if (typeof name === "string" && name !== "") {
      sdkErrorName = name;
    }
    const metadata: unknown = (err as { $metadata?: unknown }).$metadata;
    if (typeof metadata === "object" && metadata !== null) {
      const status: unknown = (
        metadata as { httpStatusCode?: unknown }
      ).httpStatusCode;
      if (typeof status === "number") {
        httpStatusCode = status;
      }
    }
  }
  return new SmsSendError(sdkErrorName, httpStatusCode);
}
