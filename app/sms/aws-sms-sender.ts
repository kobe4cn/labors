import {
  PinpointSMSVoiceV2Client,
  SendTextMessageCommand,
} from "@aws-sdk/client-pinpoint-sms-voice-v2";

import { SMS_FAILURE_REASON_PATTERN } from "../core/sms-failure-label";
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
 * AWS 短信发送失败：只带 SDK 错误的 name、HTTP 状态码和 Reason 枚举，
 * 不带原 message 和 cause——app/entry.server.tsx 的 handleError 会
 * 原样打印非 Drizzle 错误的 message 和 stack，而 SDK 的错误信息可能
 * 回显手机号或短信内容（验证码）。Reason 是 AWS 定义的固定枚举（沙盒
 * 未验证号码、月度花费上限等），由 toSmsSendError 过正则后才传入。
 */
function describeFailure(
  sdkErrorName: string,
  httpStatusCode?: number,
  reason?: string,
): string {
  const details: string[] = [];
  if (httpStatusCode !== undefined) {
    details.push(`HTTP ${httpStatusCode}`);
  }
  if (reason !== undefined) {
    details.push(reason);
  }
  return details.length === 0
    ? `AWS 短信发送失败：${sdkErrorName}`
    : `AWS 短信发送失败：${sdkErrorName}（${details.join("，")}）`;
}

export class SmsSendError extends Error {
  constructor(
    readonly sdkErrorName: string,
    readonly httpStatusCode?: number,
    readonly reason?: string,
  ) {
    super(describeFailure(sdkErrorName, httpStatusCode, reason));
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

/**
 * 从未知形状的 SDK 错误里只提取 name、$metadata.httpStatusCode 和
 * Reason。Reason 通过 SMS_FAILURE_REASON_PATTERN 才带上；message、
 * ResourceId、Fields[].Message 等字段可能回显号码或验证码，一律不读。
 */
function toSmsSendError(err: unknown): SmsSendError {
  let sdkErrorName = "UnknownError";
  let httpStatusCode: number | undefined;
  let reason: string | undefined;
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
    const reasonValue: unknown = (err as { Reason?: unknown }).Reason;
    if (
      typeof reasonValue === "string" &&
      SMS_FAILURE_REASON_PATTERN.test(reasonValue)
    ) {
      reason = reasonValue;
    }
  }
  return new SmsSendError(sdkErrorName, httpStatusCode, reason);
}
