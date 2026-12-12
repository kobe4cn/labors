import { SendTextMessageCommand } from "@aws-sdk/client-pinpoint-sms-voice-v2";
import { describe, expect, it } from "vitest";

import {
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
});
