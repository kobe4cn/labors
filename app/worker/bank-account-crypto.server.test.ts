// 银行账号加密模块的测试（#1376，#1329 拆 1/5）：密钥配置的读取与校验、
// AES-256-GCM 往返、解密失败时的固定文案与不泄漏。
//
// 测试用密钥是 32 个相同字节的 base64（testKey），一眼能认出是哪一把，也
// 不会和开发回退密钥混淆。断言错误时比对完整的固定文案（不是只查被调用
// 过），并逐个检查 message / stack / cause 里没有明文、密文片段和密钥。
import { createCipheriv } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  DEV_BANK_ACCOUNT_ENCRYPTION_KEYS,
  ciphertextKeyVersion,
  decryptBankAccountNumber,
  encryptBankAccountNumber,
  readBankAccountKeys,
} from "./bank-account-crypto.server";

// 本文件不读宿主机 .env：「未配置」用例会走到 loadEnvFile 分支，本机 .env
// 填了真密钥时用例会失败、断言 diff 还会打印出密钥（写法同
// app/translate/translator.server.test.ts）；顺带也不把 .env 里的
// DATABASE_URL 等变量灌进测试进程。
const envFile = vi.hoisted(() => ({ present: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) =>
      path === ".env" ? envFile.present : actual.existsSync(path),
  };
});

const ENV = "BANK_ACCOUNT_ENCRYPTION_KEYS";
/** 环境变量里放不进 NUL（操作系统层面就不允许）：当变量值的用例跳过它。 */
const asEnvValue = (cases: readonly { label: string; value: string }[]) =>
  cases.filter(({ value }) => !value.includes("\u0000"));

/** 测试用密钥：32 个相同的字节。 */
function testKey(version: number, fill: number): string {
  return `${version}:${Buffer.alloc(32, fill).toString("base64")}`;
}
const KEY_V1 = testKey(1, 0x11);
const KEY_V2 = testKey(2, 0x22);

/** 开发回退密钥的固定值：改了它，本地库里已加密的账号就解不开。 */
const DEV_KEYS_LITERAL =
  "1:iHbc6gXEzjU4B4hgPpoECjQl+R6OE+zA60noCgUoP24=";

const USER = "worker-1";
const ACCOUNT = "12-3456-7890123-456";

// ---- 固定文案（与实现逐字对应）------------------------------------------
const MISSING_IN_PRODUCTION =
  "未设置 BANK_ACCOUNT_ENCRYPTION_KEYS：生产环境必须配置银行账号加密密钥";
const SPEC =
  "应为逗号分隔的 <版本>:<32 字节 base64>，第一项是当前加密用的密钥，其余项只用于解密";
function formatError(reason: string): string {
  return `BANK_ACCOUNT_ENCRYPTION_KEYS 格式不对：${reason}。${SPEC}`;
}
/** 文案是不是「变量名 + 原因 + 格式说明」这一族（原因里带第几项 / 哪个版本，不逐字比对）。 */
function isFormatError(message: string): boolean {
  return (
    message.startsWith("BANK_ACCOUNT_ENCRYPTION_KEYS 格式不对：") &&
    message.endsWith(`。${SPEC}`)
  );
}
const DISALLOWED_CHARS = "含空白、控制字符或 base64 之外的字符";
const EXTRA_COMMAS = "多了逗号（前后多余或连续出现，切出了空项）";
const DEV_IN_PRODUCTION =
  "BANK_ACCOUNT_ENCRYPTION_KEYS 不能使用开发回退密钥：生产环境必须配置独立的银行账号加密密钥";
const BAD_USER_ID = "银行账号加解密失败：userId 不是合法的用户 id";
const REJECTED_PLAINTEXT = "银行账号加密失败：明文不是规范化的新西兰银行账号";
const MALFORMED_CIPHERTEXT = "银行账号解密失败：密文格式不对";
const UNKNOWN_KEY_VERSION = "银行账号解密失败：密文用的密钥版本没有配置";
const AUTH_FAILED =
  "银行账号解密失败：密钥不对、密文被篡改，或不属于这个 Worker";

// ---- 断言用的辅助函数 ----------------------------------------------------
/** 签名写的是 string，运行时却可能对不上：故意绕过类型检查，模拟库里或请求里的脏值。 */
function asString(value: unknown): string {
  return value as string;
}

/**
 * text 里出现了 secrets 的哪些 4 位片段：任何更长的片段都包含某个 4 位
 * 窗口，所以逐个查 4 位窗口即可（超长串也只按线性扫一遍）。
 */
function leakedFragments(text: string, secrets: readonly string[]): string[] {
  const leaked = new Set<string>();
  for (const secret of secrets) {
    for (let start = 0; start + 4 <= secret.length; start += 1) {
      const fragment = secret.slice(start, start + 4);
      if (text.includes(fragment)) leaked.add(fragment);
    }
  }
  return [...leaked];
}

/** text 里不能出现 secrets 的任一 4 位以上片段。 */
function expectNoFragments(
  what: string,
  text: string,
  secrets: readonly string[],
): void {
  expect(
    leakedFragments(text, secrets),
    `${what} 里出现了不该出现的片段`,
  ).toEqual([]);
}

/** 跑 run，断言它抛了 Error，把错误交回调用方继续断言。 */
function catchError(run: () => unknown): Error {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof Error)) {
    throw new Error("应当抛 Error");
  }
  return caught;
}

/** 跑 run，断言它抛出的 Error 的 message 正是这段固定文案，且没有 cause。 */
function expectFixedError(run: () => unknown, message: string): Error {
  const error = catchError(run);
  expect(error.message).toBe(message);
  expect(error.cause).toBeUndefined();
  return error;
}

/** 错误的全文：message、stack、cause 都算（日志和错误响应可能带上它们）。 */
function errorDump(error: Error): string {
  return `${String(error)}\n${error.stack ?? ""}\n${JSON.stringify(error.cause ?? null)}`;
}

/** 让 process.env 里真的没有这个变量，跑完后恢复原值。 */
function withEnvUnset(run: () => void): void {
  const original = process.env[ENV];
  delete process.env[ENV];
  try {
    run();
  } finally {
    if (original === undefined) {
      delete process.env[ENV];
    } else {
      process.env[ENV] = original;
    }
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  envFile.present = false;
});

describe("辅助断言自己能失败", () => {
  it("expectNoFragments：文本里出现 secret 的片段时报错，片段会列出来", () => {
    expect(() =>
      expectNoFragments("消息", `x ${ACCOUNT} y`, [ACCOUNT]),
    ).toThrow(/不该出现的片段/);
    // 真漏了的时候， leakedFragments 要把漏出的片段报出来（断言才说得出漏了什么）。
    expect(leakedFragments(`x ${ACCOUNT} y`, [ACCOUNT])).toContain("3456");
    expect(leakedFragments("含 ERER 片段", [KEY_V1])).toContain("ERER");
    expect(() =>
      expectNoFragments("消息", "含 ERER 片段", [KEY_V1]),
    ).toThrow(/不该出现的片段/);
    expectNoFragments("消息", "没有片段", [ACCOUNT, KEY_V1]);
  });

  it("expectFixedError：不抛、文案不同、带 cause 都报错", () => {
    expect(() => expectFixedError(() => 1, "x")).toThrow("应当抛 Error");
    expect(() =>
      expectFixedError(() => { throw new Error("a"); }, "b"),
    ).toThrow();
    expect(() =>
      expectFixedError(
        () => { throw new Error("a", { cause: "泄露" }); },
        "a",
      ),
    ).toThrow();
  });
});

describe("readBankAccountKeys：非生产环境", () => {
  it("DEV 常量是固定值（改了它，本地库里已加密的账号就解不开）", () => {
    expect(DEV_BANK_ACCOUNT_ENCRYPTION_KEYS).toBe(DEV_KEYS_LITERAL);
  });

  it("未配置（undefined）时回退到 DEV 常量：版本 1，密钥是 DEV 常量里那一把", () => {
    withEnvUnset(() => {
      const keys = readBankAccountKeys();
      expect(keys.current.version).toBe(1);
      expect(keys.current.key.toString("base64")).toBe(
        DEV_KEYS_LITERAL.slice(2),
      );
      expect([...keys.all.keys()]).toEqual([1]);
      expect(keys.all.get(1)?.equals(keys.current.key)).toBe(true);
    });
  });

  it("配成空串按未配置算，同样回退到 DEV 常量", () => {
    vi.stubEnv(ENV, "");
    expect(readBankAccountKeys().current.key.toString("base64")).toBe(
      DEV_KEYS_LITERAL.slice(2),
    );
  });

  it("配置了就用配置的：第一项是当前密钥，all 带全部版本", () => {
    vi.stubEnv(ENV, `${KEY_V2},${KEY_V1}`);
    const keys = readBankAccountKeys();
    expect(keys.current.version).toBe(2);
    expect(keys.current.key.equals(Buffer.alloc(32, 0x22))).toBe(true);
    expect([...keys.all.keys()].sort()).toEqual([1, 2]);
    expect(keys.all.get(1)?.equals(Buffer.alloc(32, 0x11))).toBe(true);
    expect(keys.all.get(2)?.equals(keys.current.key)).toBe(true);
    expect(keys.all.get(3)).toBeUndefined();
  });

  it("process.env 里没有时从 .env 读（写法同 readSessionSecret）", () => {
    envFile.present = true;
    const loadEnvFile = vi
      .spyOn(process, "loadEnvFile")
      .mockImplementation((path?: Parameters<typeof process.loadEnvFile>[0]) => {
        if (String(path) === ".env") process.env[ENV] = KEY_V2;
      });
    try {
      withEnvUnset(() => {
        expect(readBankAccountKeys().current.version).toBe(2);
        expect(loadEnvFile).toHaveBeenCalledTimes(1);
        expect(String(loadEnvFile.mock.calls[0]?.[0])).toBe(".env");
      });
    } finally {
      loadEnvFile.mockRestore();
    }
  });

  it("已经在 process.env 里时不去读 .env", () => {
    envFile.present = true;
    const loadEnvFile = vi.spyOn(process, "loadEnvFile");
    vi.stubEnv(ENV, KEY_V1);
    try {
      expect(readBankAccountKeys().current.version).toBe(1);
      expect(loadEnvFile).not.toHaveBeenCalled();
    } finally {
      loadEnvFile.mockRestore();
    }
  });

  it("每次调用都重新读 env，不缓存（Web 服务多实例，进程里不存跨请求状态）", () => {
    vi.stubEnv(ENV, KEY_V1);
    expect(readBankAccountKeys().current.version).toBe(1);
    vi.stubEnv(ENV, KEY_V2);
    expect(readBankAccountKeys().current.version).toBe(2);
    vi.stubEnv(ENV, "");
    expect(readBankAccountKeys().current.key.toString("base64")).toBe(
      DEV_KEYS_LITERAL.slice(2),
    );
  });

  it("每次返回的 Map 和 Buffer 都是新的：调用方改了它，不影响下一次读取", () => {
    vi.stubEnv(ENV, `${KEY_V1},${KEY_V2}`);
    const first = readBankAccountKeys();
    first.all.set(9, Buffer.alloc(32));
    first.all.delete(2);
    first.current.key.fill(0);
    const second = readBankAccountKeys();
    expect([...second.all.keys()].sort()).toEqual([1, 2]);
    expect(second.all.has(9)).toBe(false);
    expect(second.current.key.equals(Buffer.alloc(32, 0x11))).toBe(true);
  });
});

describe("readBankAccountKeys：生产环境", () => {
  const inProduction = () => vi.stubEnv("NODE_ENV", "production");

  it.each([
    { label: "未配置（undefined）", stubEmpty: false },
    { label: "配成空串", stubEmpty: true },
  ])("$label：读取即抛错，文案写出变量名、不带密钥", ({ stubEmpty }) => {
    inProduction();
    const read = () => {
      if (stubEmpty) vi.stubEnv(ENV, "");
      const error = expectFixedError(
        () => readBankAccountKeys(),
        MISSING_IN_PRODUCTION,
      );
      expect(error.message.startsWith("未设置 BANK_ACCOUNT_ENCRYPTION_KEYS：")).toBe(true);
      expectNoFragments("错误", errorDump(error), [DEV_KEYS_LITERAL]);
    };
    if (stubEmpty) {
      read();
    } else {
      withEnvUnset(read);
    }
  });

  it("配了独立的合法密钥：返回它", () => {
    inProduction();
    vi.stubEnv(ENV, `${KEY_V2},${KEY_V1}`);
    const keys = readBankAccountKeys();
    expect(keys.current.version).toBe(2);
    expect(keys.current.key.equals(Buffer.alloc(32, 0x22))).toBe(true);
    expect([...keys.all.keys()].sort()).toEqual([1, 2]);
  });

  it("等于 DEV 常量：抛错（仓库里公开的开发密钥谁都能拿到）", () => {
    inProduction();
    vi.stubEnv(ENV, DEV_BANK_ACCOUNT_ENCRYPTION_KEYS);
    const error = expectFixedError(
      () => readBankAccountKeys(),
      DEV_IN_PRODUCTION,
    );
    expectNoFragments("错误", errorDump(error), [DEV_KEYS_LITERAL]);
  });

  it("DEV 密钥排在后面（只用于解密）同样抛错", () => {
    inProduction();
    vi.stubEnv(ENV, `${KEY_V2},${DEV_BANK_ACCOUNT_ENCRYPTION_KEYS}`);
    expectFixedError(() => readBankAccountKeys(), DEV_IN_PRODUCTION);
  });

  it("开发环境里等于 DEV 常量不报错", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv(ENV, DEV_BANK_ACCOUNT_ENCRYPTION_KEYS);
    expect(readBankAccountKeys().current.version).toBe(1);
  });
});

// 格式不对的值在生产、开发下都要抛错：开发下悄悄回退到 DEV 密钥的话，
// 开发者以为自己配了密钥、修好拼写之后之前写的数据就解不开了。
describe.each(["development", "production"])(
  "readBankAccountKeys × 格式不对（%s 环境同样抛错，文案写出变量名和原因）",
  (nodeEnv) => {
    it("只有空白", () => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      vi.stubEnv(ENV, " \t ");
      expectFixedError(
        () => readBankAccountKeys(),
        formatError(DISALLOWED_CHARS),
      );
    });

    it("只有逗号", () => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      vi.stubEnv(ENV, ",");
      expectFixedError(() => readBankAccountKeys(), formatError(EXTRA_COMMAS));
    });

    it.each([
      { label: "前面多一个逗号", value: () => `,${KEY_V1}` },
      { label: "后面多一个逗号", value: () => `${KEY_V1},` },
      { label: "前后各多一个逗号", value: () => `,${KEY_V1},` },
      { label: "中间连续两个逗号", value: () => `${KEY_V1},,${KEY_V2}` },
    ])("$label", ({ value }) => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      vi.stubEnv(ENV, value());
      expectFixedError(() => readBankAccountKeys(), formatError(EXTRA_COMMAS));
    });

    it.each([
      { label: "没有冒号", value: "abcdef" },
      { label: "冒号多于一个", value: `${KEY_V1}:${KEY_V2}` },
    ])("$label", ({ value }) => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      vi.stubEnv(ENV, value);
      expectFixedError(
        () => readBankAccountKeys(),
        formatError("第 1 项不是 <版本>:<密钥>"),
      );
    });

    it("后面的项不合格：文案点出是第几项", () => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      vi.stubEnv(ENV, `${KEY_V1},abcdef`);
      expectFixedError(
        () => readBankAccountKeys(),
        formatError("第 2 项不是 <版本>:<密钥>"),
      );
      vi.stubEnv(ENV, `${KEY_V1},${KEY_V2},3`);
      expectFixedError(
        () => readBankAccountKeys(),
        formatError("第 3 项不是 <版本>:<密钥>"),
      );
    });

    it.each([
      { label: "0", version: "0" },
      { label: "负数 -1", version: "-1" },
      { label: "小数 1.5", version: "1.5" },
      { label: "前导零 01", version: "01" },
      { label: "带加号 +1", version: "+1" },
      { label: "指数 1e3", version: "1e3" },
      { label: "字母 a", version: "a" },
      { label: "空串", version: "" },
      { label: "超出安全整数范围", version: "99999999999999999999" },
    ])("版本 $label：不是正整数", ({ version }) => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      vi.stubEnv(ENV, `${version}:${KEY_V1.slice(2)}`);
      expectFixedError(
        () => readBankAccountKeys(),
        formatError("第 1 项的版本不是正整数"),
      );
    });

    it.each([
      {
        label: "夹一个 !",
        key: `${KEY_V1.slice(2, 22)}!${KEY_V1.slice(23)}`,
      },
      {
        label: "换成 base64url 的 -",
        key: `${KEY_V1.slice(2, 22)}-${KEY_V1.slice(23)}`,
      },
      { label: "缺结尾的 =", key: KEY_V1.slice(2, -1) },
      { label: "补位写成 ==", key: `${KEY_V1.slice(2, -2)}==` },
      {
        label: "末尾多余比特不规范（E 写成 F）",
        key: `${KEY_V1.slice(2, -2)}F=`,
      },
      { label: "空串", key: "" },
    ])("密钥 $label：不是合法的 base64", ({ key }) => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      vi.stubEnv(ENV, `1:${key}`);
      expectFixedError(
        () => readBankAccountKeys(),
        formatError("第 1 项的密钥不是合法的 base64"),
      );
    });

    it.each([
      { label: "16 字节", bytes: 16 },
      { label: "31 字节", bytes: 31 },
      { label: "33 字节", bytes: 33 },
      { label: "48 字节", bytes: 48 },
      { label: "64 字节", bytes: 64 },
    ])("密钥 $label：解码后不是 32 字节", ({ bytes }) => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      vi.stubEnv(ENV, `1:${Buffer.alloc(bytes, 0x11).toString("base64")}`);
      expectFixedError(
        () => readBankAccountKeys(),
        formatError("第 1 项的密钥解码后不是 32 字节"),
      );
    });

    it("密钥写成 64 位十六进制：字符都在 base64 字母表里，解码出来 48 字节，同样不合格", () => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      vi.stubEnv(ENV, `1:${"0123456789abcdef".repeat(4)}`);
      expectFixedError(
        () => readBankAccountKeys(),
        formatError("第 1 项的密钥解码后不是 32 字节"),
      );
    });

    it.each([
      { label: "紧挨着重复", value: `${KEY_V1},${KEY_V1}` },
      {
        label: "隔着另一项重复",
        value: `${KEY_V1},${KEY_V2},${testKey(1, 0x33)}`,
      },
    ])("版本$label", ({ value }) => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      vi.stubEnv(ENV, value);
      expectFixedError(() => readBankAccountKeys(), formatError("版本 1 重复"));
    });

    it("控制字符夹在合法列表的各个位置都算不合格", () => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      const placements = [
        (ch: string) => `${ch}${KEY_V1}`,
        (ch: string) => `${KEY_V1.slice(0, 2)}${ch}${KEY_V1.slice(2)}`,
        (ch: string) => `${KEY_V1}${ch}`,
        (ch: string) => `${KEY_V1}${ch}${KEY_V2}`,
      ];
      for (const { label, value } of asEnvValue(controlChars)) {
        for (const place of placements) {
          vi.stubEnv(ENV, place(value));
          expect(
            () => readBankAccountKeys(),
            `${label} 放进密钥列表后不该解析成功`,
          ).toThrow(formatError(DISALLOWED_CHARS));
        }
      }
    });

    it("密钥值不进错误信息：错误里没有密钥的 base64 / base64url / 十六进制片段", () => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      const secrets = [
        KEY_V1.slice(2),
        KEY_V1.slice(2).replace(/\+/g, "-").replace(/\//g, "_"),
        Buffer.alloc(32, 0x11).toString("hex"),
      ];
      for (const bad of [
        `${KEY_V1},${testKey(1, 0x22)}`,
        `x:${KEY_V1.slice(2)}`,
        `1:${KEY_V1.slice(2, -1)}`,
        `01:${KEY_V1.slice(2)}`,
        `${KEY_V1},${KEY_V2},3`,
      ]) {
        vi.stubEnv(ENV, bad);
        const error = catchError(() => readBankAccountKeys());
        expect(isFormatError(error.message)).toBe(true);
        expect(error.cause).toBeUndefined();
        expectNoFragments("错误", errorDump(error), secrets);
      }
    });
  },
);

describe("readBankAccountKeys × 恶意输入用例集（整串当变量值）", () => {
  describe.each([
    ["controlChars", controlChars],
    ["slashBackslash", slashBackslash],
    ["protocolAndAt", protocolAndAt],
    ["nonAsciiLookalikes", nonAsciiLookalikes],
    ["emptyAndLong", emptyAndLong],
  ] as const)("%s", (_category, cases) => {
    it.each(asEnvValue(cases))("生产环境 $label：抛错，文案以变量名开头、不带变量的值", ({ value }) => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv(ENV, value);
      const error = catchError(() => readBankAccountKeys());
      expect(
        value === ""
          ? error.message === MISSING_IN_PRODUCTION
          : isFormatError(error.message),
        `错误文案应以变量名开头并写出原因，实际：${error.message}`,
      ).toBe(true);
      expect(error.cause).toBeUndefined();
      expectNoFragments("错误", errorDump(error), [value]);
    });

    it.each(asEnvValue(cases))("开发环境 $label：空串回退 DEV 常量，其余抛错", ({ value }) => {
      vi.stubEnv("NODE_ENV", "development");
      vi.stubEnv(ENV, value);
      if (value === "") {
        expect(readBankAccountKeys().current.key.toString("base64")).toBe(
          DEV_KEYS_LITERAL.slice(2),
        );
        return;
      }
      const error = catchError(() => readBankAccountKeys());
      expect(isFormatError(error.message)).toBe(true);
      expect(error.cause).toBeUndefined();
      expectNoFragments("错误", errorDump(error), [value]);
    });
  });
});
