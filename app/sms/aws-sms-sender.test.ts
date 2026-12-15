import { SendTextMessageCommand } from "@aws-sdk/client-pinpoint-sms-voice-v2";
import { describe, expect, it } from "vitest";

import {
  AWS_SMS_CLIENT_LIMITS,
  AwsSmsSender,
  SmsSendError,
  createAwsSmsClient,
  type SmsLikeClient,
} from "./aws-sms-sender";

/**
 * 假 SDK 客户端：记录收到的命令，不连 AWS（#668：沙箱里连不到
 * 真实服务，适配器测试只断言交给 SendTextMessageCommand 的参数）。
 */
class FakeSmsClient implements SmsLikeClient {
  readonly commands: SendTextMessageCommand[] = [];

  send(command: SendTextMessageCommand): Promise<unknown> {
    this.commands.push(command);
    return Promise.resolve({ MessageId: "fake-message-id" });
  }
}

describe("AwsSmsSender", () => {
  it("sendSms 发 SendTextMessageCommand：带手机号、内容、号码池和 TRANSACTIONAL", async () => {
    const client = new FakeSmsClient();
    const sender = new AwsSmsSender(client, "pool-076d");

    await sender.sendSms(
      "+64211234567",
      "Your Labors verification code is 123456",
    );

    expect(client.commands).toHaveLength(1);
    expect(client.commands[0]).toBeInstanceOf(SendTextMessageCommand);
    expect(client.commands[0]!.input).toEqual({
      DestinationPhoneNumber: "+64211234567",
      MessageBody: "Your Labors verification code is 123456",
      OriginationIdentity: "pool-076d",
      MessageType: "TRANSACTIONAL",
    });
  });

  // #1454：origination identity 可选（新西兰只用短代码，沙箱阶段没有专用的
  // origination identity）。「没传」要单独用 in 查键：toEqual 忽略值为
  // undefined 的键，实现改成 OriginationIdentity: undefined 时它照样绿。
  it("没传 origination identity：请求参数里没有 OriginationIdentity 这个键（走共享池），其余参数照常", async () => {
    const client = new FakeSmsClient();
    const sender = new AwsSmsSender(client);

    await sender.sendSms("+64211234567", "code 123456");

    expect(client.commands).toHaveLength(1);
    expect(client.commands[0]).toBeInstanceOf(SendTextMessageCommand);
    expect("OriginationIdentity" in client.commands[0]!.input).toBe(false);
    expect(client.commands[0]!.input).toEqual({
      DestinationPhoneNumber: "+64211234567",
      MessageBody: "code 123456",
      MessageType: "TRANSACTIONAL",
    });
  });

  it("传了 origination identity：请求参数 OriginationIdentity 等于传入的值", async () => {
    const client = new FakeSmsClient();
    const sender = new AwsSmsSender(client, "pool-076d");

    await sender.sendSms("+64211234567", "code 123456");

    expect(client.commands).toHaveLength(1);
    expect("OriginationIdentity" in client.commands[0]!.input).toBe(true);
    expect(client.commands[0]!.input).toEqual({
      DestinationPhoneNumber: "+64211234567",
      MessageBody: "code 123456",
      OriginationIdentity: "pool-076d",
      MessageType: "TRANSACTIONAL",
    });
  });

  it("SDK 抛错时抛 SmsSendError：只带 name 和 httpStatusCode，不含手机号和短信内容", async () => {
    const phone = "+64211234567";
    const message = "Your Labors verification code is 123456";
    // SDK 的错误 message 可能回显请求参数：故意把手机号和内容放进去，
    // 断言包装后不会带出来（handleError 会原样打印错误的 message）。
    const sdkError = Object.assign(
      new Error(`ValidationException: ${phone} ${message}`),
      { $metadata: { httpStatusCode: 400 } },
    );
    sdkError.name = "ValidationException";
    const client = new FakeSmsClient();
    client.send = () => Promise.reject(sdkError);
    const sender = new AwsSmsSender(client, "pool-076d");

    let caught: unknown;
    try {
      await sender.sendSms(phone, message);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SmsSendError);
    const smsError = caught as SmsSendError;
    expect(smsError.sdkErrorName).toBe("ValidationException");
    expect(smsError.httpStatusCode).toBe(400);
    expect(smsError.message).not.toContain(phone);
    expect(smsError.message).not.toContain(message);
    expect(smsError.message).not.toContain("123456");
    // 不带原错误（cause 里也藏着回显的内容）。
    expect((smsError as { cause?: unknown }).cause).toBeUndefined();
  });

  it("SDK 错误没带 name 或 $metadata.httpStatusCode 时回落到占位名 / undefined", async () => {
    // 普通 Error（name 是 "Error"，没有 $metadata）。
    const client = new FakeSmsClient();
    client.send = () => Promise.reject(new Error("plain"));
    const sender = new AwsSmsSender(client, "pool-076d");

    let caught: unknown;
    try {
      await sender.sendSms("+64211234567", "code 123456");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SmsSendError);
    const smsError = caught as SmsSendError;
    expect(smsError.sdkErrorName).toBe("Error");
    expect(smsError.httpStatusCode).toBeUndefined();

    // 抛的根本不是 Error（比如字符串）也不冒出去。
    const throwingString = new FakeSmsClient();
    throwingString.send = () => Promise.reject("boom");
    await expect(
      new AwsSmsSender(throwingString, "pool-076d").sendSms(
        "+64211234567",
        "code 123456",
      ),
    ).rejects.toBeInstanceOf(SmsSendError);
  });
});

describe("createAwsSmsClient", () => {
  it("返回可直接注入 AwsSmsSender 的客户端，不发任何请求", () => {
    // 只构造不发请求：PinpointSMSVoiceV2Client 建实例不做网络 I/O。
    const client: SmsLikeClient = createAwsSmsClient({
      region: "ap-southeast-2",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
    });
    expect(typeof client.send).toBe("function");
  });

  it("带请求超时和重试上限：构造参数用 AWS_SMS_CLIENT_LIMITS 的值", async () => {
    const client = createAwsSmsClient({
      region: "ap-southeast-2",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
    });

    // 常量值即验收标准：连接超时 3 秒、请求超时 5 秒、最多尝试 2 次
    //（SDK 默认不超时、最多 3 次，短信在登录的同步路径上会一直挂着）。
    expect(AWS_SMS_CLIENT_LIMITS).toEqual({
      connectionTimeout: 3000,
      requestTimeout: 5000,
      throwOnRequestTimeout: true,
      maxAttempts: 2,
    });
    // maxAttempts 与超时都从客户端配置读回：实现里去掉任何一项，这里
    // 就能发现。httpHandlerConfigs() 第一次请求前返回 {}（见 #795 探
    // 索），超时要走 requestHandler 的 configProvider（SDK 未暴露类型，
    // 读回后立刻用 expect 验证形状）。
    await expect(client.config.maxAttempts()).resolves.toBe(
      AWS_SMS_CLIENT_LIMITS.maxAttempts,
    );
    const handler = client.config.requestHandler as unknown as {
      configProvider: Promise<{
        connectionTimeout?: unknown;
        requestTimeout?: unknown;
        throwOnRequestTimeout?: unknown;
      }>;
    };
    await expect(handler.configProvider).resolves.toEqual(
      expect.objectContaining({
        connectionTimeout: AWS_SMS_CLIENT_LIMITS.connectionTimeout,
        requestTimeout: AWS_SMS_CLIENT_LIMITS.requestTimeout,
        // 不设它，请求超时到点只打警告、请求照样挂着（#795 审查）。
        throwOnRequestTimeout: true,
      }),
    );
  });
});
