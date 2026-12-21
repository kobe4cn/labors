// getServerSmsSender 的配置解析契约（#668，#1454 改）：开发和生产是同一条
// 规则——3 个必填的 AWS_SMS_*（名单 SMS_REQUIRED_ENV_VARS）缺任何一个都
// 抛错，报错只点名缺的变量、不带已配变量的值；没有日志退路
// （ConsoleSmsSender 已删，验证码不进日志）。AWS_SMS_ORIGINATION_IDENTITY
// 可选：没配（空串、只有空白）时请求里没有 OriginationIdentity 这个键，配了
// 传 trim 后的值。stubEnv 写法同 app/photos/photo-store.server.test.ts。
import {
  PinpointSMSVoiceV2Client,
  SendTextMessageCommand,
  type SendTextMessageCommandInput,
} from "@aws-sdk/client-pinpoint-sms-voice-v2";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SmsSender } from "../core/ports";
import { emptyAndLong } from "~/test/malicious-inputs";
import { AwsSmsSender } from "./aws-sms-sender";
import {
  AllowlistSmsSender,
  SmsNotAllowlistedError,
} from "./sms-allowlist";
import {
  SMS_ENV_VARS,
  SMS_REQUIRED_ENV_VARS,
  closeServerSmsSender,
  getServerSmsSender,
} from "./sms-sender.server";

// 让 cwd 下的 .env「存在」：getServerSmsSender 只在 .env 存在时才读它，而
// CI 里没有这个文件——不替换的话下面「读不读 .env」的两条用例在 CI 里怎么
// 改都不会红。其余路径照旧交给真的 existsSync（AWS SDK 也 import node:fs）。
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) =>
      path === ".env" || actual.existsSync(path),
  };
});

// 3 个必填项的假值：报错里出现任何一个就算泄漏（凭据不进日志、不进错误信息）。
const REQUIRED_FAKE_VALUES = {
  AWS_SMS_REGION: "ap-southeast-2",
  AWS_SMS_ACCESS_KEY_ID: "AKID-value-xyzzy",
  AWS_SMS_SECRET_ACCESS_KEY: "SECRET-value-xyzzy",
} as const;
const ORIGINATION = "pool-076d";

// 4 个变量和 SMS_ALLOWLIST 都要 stub 成非 undefined：留 undefined 的话
// getServerSmsSender 会从宿主机 .env 读进值（设成 ""，空字符串按「没配」处理；
// 非生产时 SMS_ALLOWLIST 为 undefined 也会触发读 .env，#2470）。
function stubEmptySmsEnv(): void {
  for (const name of SMS_ENV_VARS) {
    vi.stubEnv(name, "");
  }
  vi.stubEnv("SMS_ALLOWLIST", "");
}

/**
 * 3 个必填项给假值；origination 默认空串（可选，按没配处理）。SMS_ALLOWLIST
 * 设成 ""（没配）：留 undefined 的话非生产会去读宿主机 .env 里的名单。
 */
function stubConfiguredSmsEnv(originationIdentity: string = ""): void {
  for (const [name, value] of Object.entries(REQUIRED_FAKE_VALUES)) {
    vi.stubEnv(name, value);
  }
  vi.stubEnv("AWS_SMS_ORIGINATION_IDENTITY", originationIdentity);
  vi.stubEnv("SMS_ALLOWLIST", "");
}

/** 调 getServerSmsSender，返回抛出的错误（没抛则用例直接失败）。 */
function thrownByGet(): Error {
  let caught: unknown;
  try {
    getServerSmsSender();
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof Error)) {
    throw new Error("期望 getServerSmsSender 抛出 Error");
  }
  return caught;
}

/**
 * 报错里「缺：」到「。」之间的变量列表。只认这一段：文案还会提到别的变量名
 * （可选的 AWS_SMS_ORIGINATION_IDENTITY），单查变量名查不出 missing 判断错。
 */
function missingVariables(message: string): string[] {
  const match = /缺：([^。]*)。/.exec(message);
  if (match === null) {
    throw new Error(`报错里没有「缺：…。」这一段：${message}`);
  }
  return match[1].split(", ");
}

/** 发一条短信，截获 SDK 客户端的 send（不发真实请求），返回命令里带的参数。 */
async function sendAndCaptureInput(
  sender: SmsSender,
): Promise<SendTextMessageCommandInput> {
  const inputs: SendTextMessageCommandInput[] = [];
  const send = vi
    .spyOn(PinpointSMSVoiceV2Client.prototype, "send")
    .mockImplementation(function (command: unknown) {
      if (!(command instanceof SendTextMessageCommand)) {
        throw new Error("期望 SendTextMessageCommand");
      }
      inputs.push(command.input);
      return Promise.resolve({});
    } as never);
  try {
    await sender.sendSms("+64210000002", "x");
  } finally {
    send.mockRestore();
  }
  expect(inputs).toHaveLength(1);
  return inputs[0];
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await closeServerSmsSender();
});

// 只有空白（空格、TAB、换行、全角空格）按没配处理：emptyAndLong 里 trim 后
// 为空的用例（超长串对 env 是合法值，不在「按没配」之列），加上另两种空白。
const BLANK_VALUES: readonly { label: string; value: string }[] = [
  ...emptyAndLong.filter((c) => c.value.trim() === ""),
  { label: "只有换行", value: "\n" },
  { label: "只有全角空格", value: "　" },
];

describe("getServerSmsSender", () => {
  it("3 个必填项和 origination 都配了时返回 AwsSmsSender（只构造，不发请求）", () => {
    stubEmptySmsEnv();
    stubConfiguredSmsEnv(ORIGINATION);

    expect(getServerSmsSender()).toBeInstanceOf(AwsSmsSender);
  });

  // 「没传」要单独用 in 查键：toEqual 忽略值为 undefined 的键，实现改成
  // OriginationIdentity: undefined 时其余断言照样绿。
  it.each<readonly [string, string]>([
    ["空串", ""],
    ...BLANK_VALUES.map((c) => [c.label, c.value] as const),
  ])(
    "只配 3 个必填项、origination 为「$label」：返回 AwsSmsSender，请求参数里没有 OriginationIdentity 这个键",
    async (_label, value) => {
      stubConfiguredSmsEnv(value);

      const input = await sendAndCaptureInput(getServerSmsSender());

      expect("OriginationIdentity" in input).toBe(false);
      expect(input).toEqual({
        DestinationPhoneNumber: "+64210000002",
        MessageBody: "x",
        MessageType: "TRANSACTIONAL",
      });
    },
  );

  it("origination 没配（必填项都在）：不因为它去读 .env，请求参数里同样没有 OriginationIdentity", async () => {
    stubConfiguredSmsEnv();
    // 等价于 shell 和 .env 里都没有这个键。
    vi.stubEnv("AWS_SMS_ORIGINATION_IDENTITY", undefined);
    const loadEnvFile = vi.spyOn(process, "loadEnvFile").mockImplementation(() => {});

    const input = await sendAndCaptureInput(getServerSmsSender());

    expect(loadEnvFile).not.toHaveBeenCalled();
    expect("OriginationIdentity" in input).toBe(false);
  });

  it("必填项没配：先读一次 .env 再判定（本地开发靠它读 .env 里的值），读不到还是报缺", () => {
    stubConfiguredSmsEnv();
    vi.stubEnv("AWS_SMS_REGION", undefined);
    const loadEnvFile = vi.spyOn(process, "loadEnvFile").mockImplementation(() => {});

    expect(missingVariables(thrownByGet().message)).toEqual(["AWS_SMS_REGION"]);
    expect(loadEnvFile).toHaveBeenCalledOnce();
    expect(loadEnvFile).toHaveBeenCalledWith(".env");
  });

  it("origination 带首尾空白：请求参数里 OriginationIdentity 是 trim 后的值", async () => {
    stubConfiguredSmsEnv(` \t${ORIGINATION} \n`);

    const input = await sendAndCaptureInput(getServerSmsSender());

    expect(input.OriginationIdentity).toBe(ORIGINATION);
  });

  // 开发和生产同一条规则（#1302 的 D3）：缺任何一个必填项都抛错，报错只
  // 点名缺的那一个，已配变量的值一个都不出现。
  describe.each([
    ["开发环境", "development"],
    ["生产环境", "production"],
  ] as const)("%s缺必填项", (_label, nodeEnv) => {
    it.each(SMS_REQUIRED_ENV_VARS)("缺 %s：抛错，只报缺它", (missing) => {
      stubConfiguredSmsEnv();
      vi.stubEnv("NODE_ENV", nodeEnv);
      vi.stubEnv(missing, "");

      const message = thrownByGet().message;

      expect(missingVariables(message)).toEqual([missing]);
      expect(message).not.toContain("AKID-value-xyzzy");
      expect(message).not.toContain("SECRET-value-xyzzy");
      expect(message).not.toContain("ap-southeast-2");
    });

    it("全不配：抛错，按固定顺序点名 3 个必填项", () => {
      stubEmptySmsEnv();
      vi.stubEnv("NODE_ENV", nodeEnv);

      expect(missingVariables(thrownByGet().message)).toEqual([
        "AWS_SMS_REGION",
        "AWS_SMS_ACCESS_KEY_ID",
        "AWS_SMS_SECRET_ACCESS_KEY",
      ]);
    });

    // 文案逐字比较：缺哪几个只差「缺：…。」这一段，其余不许随环境变。
    it("全不配的报错全文（开发和生产同一句）", () => {
      stubEmptySmsEnv();
      vi.stubEnv("NODE_ENV", nodeEnv);

      expect(thrownByGet().message).toBe(
        "AWS 短信配置缺：AWS_SMS_REGION, AWS_SMS_ACCESS_KEY_ID, AWS_SMS_SECRET_ACCESS_KEY。" +
          "开发和生产都必须配 3 个必填项（AWS_SMS_ORIGINATION_IDENTITY 可选）",
      );
    });
  });

  // 两种环境报的是同一句话：上面逐字比较过，这里再钉一次两边相等。
  it("dev 和生产缺同一组变量时报错完全相同（没有只给开发的退路）", () => {
    stubEmptySmsEnv();
    const development = thrownByGet().message;
    vi.stubEnv("NODE_ENV", "production");
    expect(thrownByGet().message).toBe(development);
  });

  it("抛错后不缓存：补齐配置再取，返回 AwsSmsSender", () => {
    stubEmptySmsEnv();
    thrownByGet();

    stubConfiguredSmsEnv();

    expect(getServerSmsSender()).toBeInstanceOf(AwsSmsSender);
  });

  it("同一进程内是单例，close 后再取是新实例", () => {
    stubConfiguredSmsEnv();

    const first = getServerSmsSender();
    expect(getServerSmsSender()).toBe(first);

    return closeServerSmsSender().then(() => {
      expect(getServerSmsSender()).not.toBe(first);
    });
  });

  // 短信白名单（#2470）：非生产配了 SMS_ALLOWLIST 时包一层 AllowlistSmsSender，
  // 名单外的号码在这里就被拦下，不调 AWS；没配时行为不变。
  it("配了 SMS_ALLOWLIST（非生产）：返回包了一层的 AllowlistSmsSender，名单外号码不调 AWS", async () => {
    stubConfiguredSmsEnv();
    vi.stubEnv("SMS_ALLOWLIST", "+64210000001");

    const sender = getServerSmsSender();
    expect(sender).toBeInstanceOf(AllowlistSmsSender);

    vi.spyOn(console, "warn").mockImplementation(() => {});
    const send = vi
      .spyOn(PinpointSMSVoiceV2Client.prototype, "send")
      .mockImplementation(async () => ({}) as never);
    try {
      await expect(
        sender.sendSms("+64210000002", "x"),
      ).rejects.toBeInstanceOf(SmsNotAllowlistedError);
      expect(send).not.toHaveBeenCalled();
      // 名单内照常交给内层（走真实 AWS 适配器）。
      await sender.sendSms("+64210000001", "x");
      expect(send).toHaveBeenCalledOnce();
    } finally {
      send.mockRestore();
    }
  });

  it("没配 SMS_ALLOWLIST：返回原样的 AwsSmsSender（行为不变）", () => {
    stubConfiguredSmsEnv();

    expect(getServerSmsSender()).toBeInstanceOf(AwsSmsSender);
  });

  it("SMS_ALLOWLIST 只写在 .env（AWS 变量也在 .env）：loadEnvFile 之后才读名单，不漏读", () => {
    // AWS 必填项留一个 undefined 触发读 .env；loadEnvFile 模拟 .env 同时
    // 提供 AWS_SMS_REGION 和 SMS_ALLOWLIST（真实环境只有 shell 变量时，
    // 名单只写在 .env 也要能读到）。
    stubConfiguredSmsEnv();
    vi.stubEnv("AWS_SMS_REGION", undefined);
    const loadEnvFile = vi.spyOn(process, "loadEnvFile").mockImplementation(() => {
      vi.stubEnv("AWS_SMS_REGION", REQUIRED_FAKE_VALUES.AWS_SMS_REGION);
      vi.stubEnv("SMS_ALLOWLIST", "+64210000001");
    });

    try {
      expect(getServerSmsSender()).toBeInstanceOf(AllowlistSmsSender);
    } finally {
      loadEnvFile.mockRestore();
    }
  });

  it("AWS 3 个必填项都在 process.env、SMS_ALLOWLIST 只在 .env：仍然读到名单，返回 AllowlistSmsSender", async () => {
    // 开发者在 shell 里 export 了 AWS_SMS_*，名单只写在 .env：不能因为
    // AWS 变量齐了就不读 .env，否则名单悄悄失效、照常发给任意号码。
    stubConfiguredSmsEnv();
    vi.stubEnv("SMS_ALLOWLIST", undefined);
    const loadEnvFile = vi.spyOn(process, "loadEnvFile").mockImplementation(() => {
      vi.stubEnv("SMS_ALLOWLIST", "+64210000001");
    });

    const sender = getServerSmsSender();
    expect(loadEnvFile).toHaveBeenCalledWith(".env");
    expect(sender).toBeInstanceOf(AllowlistSmsSender);

    vi.spyOn(console, "warn").mockImplementation(() => {});
    const send = vi
      .spyOn(PinpointSMSVoiceV2Client.prototype, "send")
      .mockImplementation(async () => ({}) as never);
    await expect(sender.sendSms("+64210000002", "x")).rejects.toBeInstanceOf(
      SmsNotAllowlistedError,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("生产环境：即使配了 SMS_ALLOWLIST 也不包白名单（启动判定在 config 层拒绝）", () => {
    stubConfiguredSmsEnv();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SMS_ALLOWLIST", "+64210000001");

    expect(getServerSmsSender()).toBeInstanceOf(AwsSmsSender);
  });

  it.each(
    SMS_REQUIRED_ENV_VARS.flatMap((name) =>
      BLANK_VALUES.map((c) => [name, c.label, c.value] as const),
    ),
  )("必填项 %s 为「%s」时按没配处理：抛错，只报缺它", (name, _label, value) => {
    stubConfiguredSmsEnv();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv(name, value);

    const message = thrownByGet().message;

    expect(missingVariables(message)).toEqual([name]);
    expect(message).not.toContain("AKID-value-xyzzy");
    expect(message).not.toContain("SECRET-value-xyzzy");
    expect(message).not.toContain("ap-southeast-2");
  });

  it("4 个值都带前后空白时用 trim 后的值构造，仍返回 AwsSmsSender", async () => {
    stubEmptySmsEnv();
    vi.stubEnv("AWS_SMS_REGION", "  ap-southeast-2\t");
    vi.stubEnv("AWS_SMS_ACCESS_KEY_ID", " test-key ");
    vi.stubEnv("AWS_SMS_SECRET_ACCESS_KEY", "\ttest-secret ");
    vi.stubEnv("AWS_SMS_ORIGINATION_IDENTITY", " pool-076d ");
    // 截获 send、不发真实请求：从命令和客户端配置读回构造时用的值。
    const seen: {
      originationIdentity?: string;
      region?: string;
      accessKeyId?: string;
      secretAccessKey?: string;
    } = {};
    const send = vi
      .spyOn(PinpointSMSVoiceV2Client.prototype, "send")
      .mockImplementation(async function (
        this: PinpointSMSVoiceV2Client,
        command: unknown,
      ) {
        const input = (command as SendTextMessageCommand).input;
        seen.originationIdentity = input.OriginationIdentity;
        seen.region = await this.config.region();
        const credentials = await this.config.credentials();
        seen.accessKeyId = credentials.accessKeyId;
        seen.secretAccessKey = credentials.secretAccessKey;
        return {};
      } as never);

    try {
      const sender = getServerSmsSender();
      expect(sender).toBeInstanceOf(AwsSmsSender);
      await sender.sendSms("+64210000002", "x");
      expect(send).toHaveBeenCalledOnce();
    } finally {
      send.mockRestore();
    }

    expect(seen).toEqual({
      originationIdentity: "pool-076d",
      region: "ap-southeast-2",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
    });
  });
});
