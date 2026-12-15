// getServerPhotoStore 的配置解析契约（#79，#1357 改）：开发和生产是同一条
// 规则——4 个必填的 S3_*（名单 S3_REQUIRED_ENV_VARS，启动判定在
// app/config/external-services.ts）缺任何一个都抛错，报错点名缺的变量、
// 逐条用启动判定同一句文案、不带已配变量的值；没有存本地磁盘的退路
//（DiskPhotoStore 已删，#1302 的 D3、E1）。S3_REGION 可选：没配（空串、
// 只有空白）时客户端用默认 region。stubEnv 写法同 app/sms/sms-sender.server.test.ts。
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import {
  S3_REQUIRED_ENV_VARS,
  s3RequiredMessage,
} from "../config/external-services";
import { emptyAndLong } from "~/test/malicious-inputs";
import { S3PhotoStore } from "./s3-photo-store";
import { closeServerPhotoStore, getServerPhotoStore } from "./photo-store.server";
import { s3Env, startS3Stub, type S3Stub } from "../../scripts/s3-stub";

// 4 个必填项的假值：报错里出现任何一个就算泄漏（密钥、bucket、endpoint
// 都不进错误信息）。
const FAKE_VALUES: Record<(typeof S3_REQUIRED_ENV_VARS)[number], string> = {
  S3_ENDPOINT: "https://photos-marker.example",
  S3_BUCKET: "marker-bucket-xyzzy",
  S3_ACCESS_KEY_ID: "marker-key-id-xyzzy",
  S3_SECRET_ACCESS_KEY: "marker-secret-xyzzy",
};

// 5 个变量都要 stub 成非 undefined：留 undefined 的话 getServerPhotoStore 会
// 从宿主机 .env 读进值（设成 ""，空字符串按「没配」处理）。
const S3_ENV_VARS = [...S3_REQUIRED_ENV_VARS, "S3_REGION"] as const;

/** 4 个必填项给假值；S3_REGION 默认空串（可选，按没配处理）。overrides 覆盖单个变量。 */
function stubConfiguredEnv(
  overrides: Partial<Record<(typeof S3_ENV_VARS)[number], string>> = {},
): void {
  for (const name of S3_REQUIRED_ENV_VARS) {
    vi.stubEnv(name, FAKE_VALUES[name]);
  }
  vi.stubEnv("S3_REGION", "");
  for (const [name, value] of Object.entries(overrides)) {
    vi.stubEnv(name, value);
  }
}

/** 4 个必填项全不配（空串）；S3_REGION 也给空串，别去读宿主机 .env。 */
function stubEmptyEnv(): void {
  for (const name of S3_ENV_VARS) {
    vi.stubEnv(name, "");
  }
}

/** 调 getServerPhotoStore，返回抛出的错误（没抛则用例直接失败）。 */
function thrownByGet(): Error {
  let caught: unknown;
  try {
    getServerPhotoStore();
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof Error)) {
    throw new Error("期望 getServerPhotoStore 抛出 Error");
  }
  return caught;
}

/**
 * 报错里每个「缺：」到「。」之间的变量名（每个缺的变量一条）。只认这一段：
 * 文案还会提到可选的 S3_REGION，单查变量名查不出 missing 判断错。
 */
function reportedMissing(message: string): string[] {
  const reported = [...message.matchAll(/缺：([^。]*)。/g)].map(
    (match) => match[1],
  );
  if (reported.length === 0) {
    throw new Error(`报错里没有「缺：…。」这一段：${message}`);
  }
  return reported;
}

/** 启动判定那一句的逐字文案（external-services.ts 的规则也用它），前面带列表符。 */
function missingLine(variable: string): string {
  return `- ${s3RequiredMessage(variable)}`;
}

const HEADER = "照片存储配置不完整，无法组装 PhotoStore：";

// 只有空白（空格、TAB、换行、全角空格）按没配处理：emptyAndLong 里 trim 后
// 为空的用例（超长串对 env 是合法值，不在「按没配」之列），加上另两种空白。
const BLANK_VALUES: readonly { label: string; value: string }[] = [
  ...emptyAndLong.filter((c) => c.value.trim() === ""),
  { label: "只有换行", value: "\n" },
  { label: "只有全角空格", value: "　" },
];

let stub: S3Stub | undefined;

afterAll(async () => {
  await stub?.close();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeServerPhotoStore();
});

describe("getServerPhotoStore：4 个必填项缺任何一个都抛错（#1357）", () => {
  it.each([
    ["没配", ""],
    ["只有空白", " \t "],
    ["配了", "ap-southeast-2"],
  ])("4 个必填项都在、S3_REGION %s：返回 S3PhotoStore（只构造，不发请求）", (_label, region) => {
    stubConfiguredEnv({ S3_REGION: region });

    expect(getServerPhotoStore()).toBeInstanceOf(S3PhotoStore);
  });

  it.each(S3_REQUIRED_ENV_VARS)(
    "只缺 %s：抛错，报错只有点名它的一条，不含已配变量的值",
    (missing) => {
      stubConfiguredEnv({ [missing]: "" });
      // 对照：另外 3 个值确实配了，下面「不回显值」的断言不是空过。
      const others = Object.entries(FAKE_VALUES).filter(
        ([name]) => name !== missing,
      );
      for (const [name, value] of others) {
        expect(process.env[name]).toBe(value);
      }

      const message = thrownByGet().message;

      expect(reportedMissing(message)).toEqual([missing]);
      expect(message).toBe([HEADER, missingLine(missing)].join("\n"));
      for (const value of others.map(([, value]) => value)) {
        expect(message).not.toContain(value);
      }
    },
  );

  it("全不配：抛错，按名单顺序列出 4 个变量，每个一条", () => {
    stubEmptyEnv();

    const message = thrownByGet().message;

    expect(reportedMissing(message)).toEqual([...S3_REQUIRED_ENV_VARS]);
    expect(message).toBe(
      [
        HEADER,
        ...S3_REQUIRED_ENV_VARS.map((variable) => missingLine(variable)),
      ].join("\n"),
    );
  });

  it.each(
    S3_REQUIRED_ENV_VARS.flatMap((name) =>
      BLANK_VALUES.map((c) => [name, c.label, c.value] as const),
    ),
  )("%s 是「%s」：按没配处理，报错只有点名它的一条", (name, _label, value) => {
    stubConfiguredEnv({ [name]: value });

    const message = thrownByGet().message;

    expect(reportedMissing(message)).toEqual([name]);
    expect(message).toBe([HEADER, missingLine(name)].join("\n"));
  });

  it("缺两项：两条都列出，顺序同名单", () => {
    stubConfiguredEnv({ S3_BUCKET: "", S3_SECRET_ACCESS_KEY: " \t " });

    const message = thrownByGet().message;

    expect(reportedMissing(message)).toEqual(["S3_BUCKET", "S3_SECRET_ACCESS_KEY"]);
    expect(message).toBe(
      [HEADER, missingLine("S3_BUCKET"), missingLine("S3_SECRET_ACCESS_KEY")].join(
        "\n",
      ),
    );
  });
});

describe("getServerPhotoStore：连进程内 S3 桩", () => {
  async function startStubOnce(): Promise<S3Stub> {
    stub ??= await startS3Stub();
    return stub;
  }

  it("按 s3Env 配好后返回 S3PhotoStore，能对桩往返", async () => {
    const running = await startStubOnce();
    for (const [name, value] of Object.entries(s3Env(running))) {
      vi.stubEnv(name, value);
    }

    const store = getServerPhotoStore();
    expect(store).toBeInstanceOf(S3PhotoStore);

    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    const ref = await store.put(bytes, "image/png");
    const photo = await store.get(ref);
    expect(photo?.data).toEqual(bytes);
    expect(photo?.contentType).toBe("image/png");
  });

  it("值前后带空白时用 trim 后的值组装（与启动判定的 configured() 一致）", async () => {
    const running = await startStubOnce();
    for (const [name, value] of Object.entries(s3Env(running))) {
      // 带空白的 endpoint 拼不出合法地址：没 trim 的话下面的 put 直接失败。
      vi.stubEnv(name, `  ${value}  `);
    }

    const store = getServerPhotoStore();
    expect(store).toBeInstanceOf(S3PhotoStore);

    const ref = await store.put("trimmed", "text/plain");
    const photo = await store.get(ref);
    expect(photo?.data).toEqual(new TextEncoder().encode("trimmed"));
    expect(photo?.contentType).toBe("text/plain");
  });

  it("同一进程内是单例，close 后再取是新实例，仍能读到之前 put 的 ref", async () => {
    const running = await startStubOnce();
    for (const [name, value] of Object.entries(s3Env(running))) {
      vi.stubEnv(name, value);
    }

    const first = getServerPhotoStore();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const ref = await first.put(bytes, "image/png");
    expect(getServerPhotoStore()).toBe(first);

    await closeServerPhotoStore();
    const second = getServerPhotoStore();
    expect(second).not.toBe(first);

    const photo = await second.get(ref);
    expect(photo?.data).toEqual(bytes);
    expect(photo?.contentType).toBe("image/png");
  });
});
