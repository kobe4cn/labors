// 银行账号加密模块的测试（#1376，#1329 拆 1/5）：密钥配置的读取与校验、
// AES-256-GCM 往返、解密失败时的固定文案与不泄漏。
//
// 测试用密钥是 32 个相同字节的 base64（app/test/bank-account-keys.ts 的
// testBankAccountKey），一眼能认出是哪一把，也
// 不会和开发回退密钥混淆。断言错误时比对完整的固定文案（不是只查被调用
// 过），并逐个检查 message / stack / cause 里没有明文、密文片段和密钥。
import { execFileSync } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { testBankAccountKey as testKey } from "../test/bank-account-keys";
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
  bankAccountKeysProblem,
  ciphertextKeyVersion,
  decryptBankAccountNumber,
  decryptSensitiveText,
  encryptBankAccountNumber,
  encryptSensitiveText,
  readBankAccountKeys,
  type SensitiveTextField,
} from "./bank-account-crypto.server";
import { isBankAccountCiphertextShape } from "./bank-account-ciphertext";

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

// 要比对「密文 / 错误里不含某个片段」的用例把 iv 固定住：密文可复现，比对
// 结果不会随随机 iv 偶发撞上（stack 里的文件名也是 base64 字符，明文里的
// 4 位数字也可能碰巧出现在 base64 里）。没固定（undefined）时用真的
// randomBytes，「每次加密都换 iv」的用例靠它。
const randomSource = vi.hoisted(() => ({ iv: undefined as Buffer | undefined }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomBytes: (size: number) =>
      randomSource.iv ? Buffer.from(randomSource.iv) : actual.randomBytes(size),
  };
});

const ENV = "BANK_ACCOUNT_ENCRYPTION_KEYS";
/** 环境变量里放不进 NUL（操作系统层面就不允许）：当变量值的用例跳过它。 */
const asEnvValue = (cases: readonly { label: string; value: string }[]) =>
  cases.filter(({ value }) => !value.includes("\u0000"));

/** 测试用密钥：版本 1、2 各一把（testKey 来自共用的夹具）。 */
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
  randomSource.iv = undefined;
});

// ---- 加解密用例共用的东西 --------------------------------------------------

/** 「所有校验都必须拒」的五个字符串类别（allMaliciousStrings 就是它们的合并）。 */
const STRING_CATEGORIES = [
  ["controlChars", controlChars],
  ["slashBackslash", slashBackslash],
  ["protocolAndAt", protocolAndAt],
  ["nonAsciiLookalikes", nonAsciiLookalikes],
  ["emptyAndLong", emptyAndLong],
] as const;

/** nonStrings 之外再加一条「只有一个合法值的数组」，合法值由各用例给。 */
const nonStringsPlus = (valid: unknown) => [
  ...nonStrings,
  { label: "只有一个合法值的数组", value: [valid] },
] as const;

/** 用例里的密钥（字节形态）：testKey 的两把测试密钥，加开发回退密钥。 */
const KEY_BYTES = {
  v1: Buffer.from(KEY_V1.slice(2), "base64"),
  v2: Buffer.from(KEY_V2.slice(2), "base64"),
  dev: Buffer.from(DEV_BANK_ACCOUNT_ENCRYPTION_KEYS.slice(2), "base64"),
};
/** 密钥的几种写法：出现在任何加解密错误里都算泄漏。 */
const KEY_SPELLINGS = Object.values(KEY_BYTES).flatMap((key) => [
  key.toString("base64"),
  key.toString("hex"),
]);

const USER_AAD = Buffer.from(USER, "utf8");

/**
 * 按票面写法手工造一份密文（AES-256-GCM、iv 12 字节、tag 16 字节、AAD）：
 * 用来对照模块的输出，或造「格式合法、但不是用这把密钥 / 这个 userId 加
 * 出来的」输入。
 */
function forgeCiphertext(options: {
  key: Buffer;
  plaintext: string;
  aad?: Buffer;
  iv?: Buffer;
  version?: number;
}): string {
  const iv = options.iv ?? Buffer.alloc(12, 0xab);
  const cipher = createCipheriv("aes-256-gcm", options.key, iv, {
    authTagLength: 16,
  });
  if (options.aad) cipher.setAAD(options.aad);
  const data = Buffer.concat([
    cipher.update(options.plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `v${options.version ?? 1}:${iv.toString("base64")}:${tag.toString("base64")}:${data.toString("base64")}`;
}

/** 固定 iv：固定后密文可复现，片段比对不会随随机 iv 偶发失败。 */
const FIXED_IV = Buffer.from("0123456789ab");
/** 一份格式合法的 v1 密文：用测试密钥 v1、给 USER 加密 ACCOUNT。 */
const VALID_V1 = forgeCiphertext({
  key: KEY_BYTES.v1,
  plaintext: ACCOUNT,
  aad: USER_AAD,
});

/** 开发环境 + 指定的密钥配置。 */
function useKeys(keys: string): void {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv(ENV, keys);
}

/** 加解密失败的错误里不该出现的东西：明文、这份密文、密钥的几种写法。 */
const secretsOf = (ciphertext: string): string[] => [
  ACCOUNT,
  ciphertext,
  ...KEY_SPELLINGS,
];

/** 跑 run，断言它抛的正是这段固定文案（没有 cause），且不带 secrets 的片段。 */
function expectCryptoError(
  run: () => unknown,
  message: string,
  secrets: readonly string[],
): void {
  const error = expectFixedError(run, message);
  expectNoFragments("错误", errorDump(error), secrets);
}

/** 把 text 的第 index 个字符换成字母表里另一个字符。 */
function replaceAt(text: string, index: number, replacement: string): string {
  return text.slice(0, index) + replacement + text.slice(index + 1);
}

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

// #1380：启动判定（bankAccountKeysProblem，app/config/external-services.ts 用它）
// 和运行时读取（readBankAccountKeys）必须是同一份判定——启动时放行的配置
// 运行时才能用，启动时拦下的运行时也拦，文案逐字相同。两边各改各的都会变红。
describe.each(["production", "development"] as const)(
  "bankAccountKeysProblem 与 readBankAccountKeys 是同一份判定（%s，#1380）",
  (nodeEnv) => {
    /** 配置的种类：能用（ok）、格式不对（format）、没配（fallback）、用了开发回退密钥（devKey）。 */
    type Outcome = "ok" | "format" | "fallback" | "devKey";
    const CONFIGS: readonly { label: string; value: string | undefined; outcome: Outcome }[] = [
      { label: "没配", value: undefined, outcome: "fallback" },
      { label: "空串", value: "", outcome: "fallback" },
      { label: "只有空格", value: "   ", outcome: "format" },
      { label: "合法的单把密钥", value: KEY_V1, outcome: "ok" },
      { label: "合法的轮换列表", value: `${KEY_V2},${KEY_V1}`, outcome: "ok" },
      { label: "首尾带空格", value: ` ${KEY_V1} `, outcome: "format" },
      { label: "缺冒号", value: "not-a-key", outcome: "format" },
      { label: "末尾多一个逗号", value: `${KEY_V1},`, outcome: "format" },
      { label: "版本重复", value: `${KEY_V1},${KEY_V1}`, outcome: "format" },
      { label: "等于开发回退密钥", value: DEV_BANK_ACCOUNT_ENCRYPTION_KEYS, outcome: "devKey" },
      {
        label: "开发回退密钥排在第二项",
        value: `${KEY_V2},${DEV_BANK_ACCOUNT_ENCRYPTION_KEYS}`,
        outcome: "devKey",
      },
    ];

    /** 这个环境下该有的结论：undefined（能用）、一段固定文案，或「格式不对」这一族。 */
    function expectedProblem(outcome: Outcome): string | undefined | "format" {
      switch (outcome) {
        case "ok":
          return undefined;
        case "format":
          return "format";
        case "fallback":
          return nodeEnv === "production" ? MISSING_IN_PRODUCTION : undefined;
        case "devKey":
          return nodeEnv === "production" ? DEV_IN_PRODUCTION : undefined;
      }
    }

    it.each(CONFIGS)("$label：启动判定的结论和文案就是运行时读取的", ({ value, outcome }) => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      const check = () => {
        let runtime: string | undefined;
        try {
          readBankAccountKeys();
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          runtime = error.message;
        }
        const startup = bankAccountKeysProblem(process.env[ENV], nodeEnv === "production");

        const expected = expectedProblem(outcome);
        if (expected === "format") {
          expect(isFormatError(String(runtime))).toBe(true);
          expect(isFormatError(String(startup))).toBe(true);
        } else {
          expect(runtime).toBe(expected);
          expect(startup).toBe(expected);
        }
      };
      if (value === undefined) {
        withEnvUnset(check);
      } else {
        vi.stubEnv(ENV, value);
        check();
      }
    });

    it("只看传进来的值，不读 process.env（判定用的 env 由调用方给，可能是 loadEnv 或 .env 合并的结果）", () => {
      const production = nodeEnv === "production";
      if (production) {
        // process.env 里没配（运行时读取会抛「未设置」），传进来的值合法：放行。
        withEnvUnset(() => {
          expect(bankAccountKeysProblem(KEY_V1, true)).toBeUndefined();
        });
        // process.env 里配了合法密钥，传进来的值是开发回退密钥：照样拒绝。
        vi.stubEnv(ENV, KEY_V1);
        expect(bankAccountKeysProblem(DEV_BANK_ACCOUNT_ENCRYPTION_KEYS, true)).toBe(
          DEV_IN_PRODUCTION,
        );
      } else {
        withEnvUnset(() => {
          expect(bankAccountKeysProblem("", false)).toBeUndefined();
          expect(bankAccountKeysProblem("not-a-key", false)).toBe(
            `${formatError("第 1 项不是 <版本>:<密钥>")}`,
          );
        });
      }
    });
  },
);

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
  describe.each(STRING_CATEGORIES)("%s", (_category, cases) => {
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

describe("encryptBankAccountNumber / decryptBankAccountNumber：往返与密文格式（验收标准 2）", () => {
  const ACCOUNTS = [
    "12-3456-7890123-456",
    "03-1234-1234567-000",
    "99-9999-9999999-999",
  ];

  it.each(ACCOUNTS)("账号 %s：加密后再解密，得到同一个账号", (account) => {
    useKeys(KEY_V1);
    const ciphertext = encryptBankAccountNumber(USER, account);
    expect(ciphertextKeyVersion(ciphertext)).toBe(1);
    expect(decryptBankAccountNumber(USER, ciphertext)).toBe(account);
  });

  it("不同 userId 各自加密的密文，用自己的 userId 都解得回", () => {
    useKeys(KEY_V1);
    for (const userId of [USER, "worker-2", "Worker_1", "a", "x".repeat(128)]) {
      const ciphertext = encryptBankAccountNumber(userId, ACCOUNT);
      expect(
        decryptBankAccountNumber(userId, ciphertext),
        `userId=${userId}`,
      ).toBe(ACCOUNT);
    }
  });

  it("密文是 v<版本>:<iv>:<tag>:<密文>：版本是第一项密钥的版本，iv 12 字节、tag 16 字节、密文与明文等长，各段都是规范的 base64", () => {
    useKeys(`${KEY_V2},${KEY_V1}`);
    const parts = encryptBankAccountNumber(USER, ACCOUNT).split(":");
    expect(parts).toHaveLength(4);
    const [prefix = "", ivText = "", tagText = "", dataText = ""] = parts;
    expect(prefix).toBe("v2");
    const expected: readonly [string, number][] = [
      [ivText, 12],
      [tagText, 16],
      [dataText, Buffer.byteLength(ACCOUNT)],
    ];
    for (const [text, bytes] of expected) {
      const decoded = Buffer.from(text, "base64");
      expect(decoded).toHaveLength(bytes);
      expect(decoded.toString("base64")).toBe(text);
    }
  });

  it("密文与按票面写法手工算出的一致（AES-256-GCM、AAD 是 userId），手工造的密文也解得回", () => {
    useKeys(KEY_V1);
    randomSource.iv = FIXED_IV;
    const expected = forgeCiphertext({
      key: KEY_BYTES.v1,
      plaintext: ACCOUNT,
      aad: USER_AAD,
      iv: FIXED_IV,
    });
    expect(encryptBankAccountNumber(USER, ACCOUNT)).toBe(expected);
    expect(decryptBankAccountNumber(USER, expected)).toBe(ACCOUNT);
  });

  it("每次加密都换 iv：同一账号、同一 userId 加密 100 次，密文两两不同，且都解得回", () => {
    useKeys(KEY_V1);
    const ciphertexts = new Set(
      Array.from({ length: 100 }, () => encryptBankAccountNumber(USER, ACCOUNT)),
    );
    expect(ciphertexts.size).toBe(100);
    const ivs = new Set(
      [...ciphertexts].map((ciphertext) => ciphertext.split(":")[1]),
    );
    expect(ivs.size).toBe(100);
    for (const ciphertext of ciphertexts) {
      expect(decryptBankAccountNumber(USER, ciphertext)).toBe(ACCOUNT);
    }
  });

  it("密文里不含明文的任一 4 位以上片段", () => {
    useKeys(KEY_V1);
    randomSource.iv = FIXED_IV;
    for (const account of ACCOUNTS) {
      expectNoFragments(
        "密文",
        encryptBankAccountNumber(USER, account),
        [account],
      );
    }
  });
});

describe("decryptBankAccountNumber：按密文前缀的版本号挑密钥（验收标准 2）", () => {
  it("轮换后，旧版本的密文用排在后面的旧密钥解，新密文带新版本号", () => {
    useKeys(KEY_V1);
    const before = encryptBankAccountNumber(USER, ACCOUNT);
    // 轮换：新密钥 v2 放第一项，旧的 v1 留在后面只用于解密。之后每次调用
    // 重新读配置，不会还在用上一次读到的密钥。
    useKeys(`${KEY_V2},${KEY_V1}`);
    const after = encryptBankAccountNumber(USER, ACCOUNT);
    expect(ciphertextKeyVersion(before)).toBe(1);
    expect(ciphertextKeyVersion(after)).toBe(2);
    expect(decryptBankAccountNumber(USER, before)).toBe(ACCOUNT);
    expect(decryptBankAccountNumber(USER, after)).toBe(ACCOUNT);
  });

  it("只按版本号找密钥：版本号不等于排位，第一项即使是更小的版本号也是当前密钥", () => {
    useKeys(`${KEY_V1},${KEY_V2}`);
    expect(
      ciphertextKeyVersion(encryptBankAccountNumber(USER, ACCOUNT)),
    ).toBe(1);
    const v2 = forgeCiphertext({
      key: KEY_BYTES.v2,
      plaintext: ACCOUNT,
      aad: USER_AAD,
      version: 2,
    });
    expect(decryptBankAccountNumber(USER, v2)).toBe(ACCOUNT);
  });

  it("ciphertextKeyVersion 只看格式，不管那个版本有没有配置", () => {
    useKeys(KEY_V2);
    expect(ciphertextKeyVersion(VALID_V1)).toBe(1);
    expect(ciphertextKeyVersion(`v7:${VALID_V1.slice(3)}`)).toBe(7);
  });
});

describe("解密失败一律抛固定文案，不带明文、密文、密钥（验收标准 3）", () => {
  it("密钥不对：同一个版本号换了一把密钥，旧密文解不开", () => {
    useKeys(KEY_V1);
    randomSource.iv = FIXED_IV;
    const ciphertext = encryptBankAccountNumber(USER, ACCOUNT);
    useKeys(testKey(1, 0x33));
    expectCryptoError(
      () => decryptBankAccountNumber(USER, ciphertext),
      AUTH_FAILED,
      secretsOf(ciphertext),
    );
  });

  it("版本未配置：旧密钥已经从配置里删掉，或版本号从来没配过", () => {
    useKeys(KEY_V1);
    randomSource.iv = FIXED_IV;
    const old = encryptBankAccountNumber(USER, ACCOUNT);
    expect(old.startsWith("v1:")).toBe(true);
    useKeys(KEY_V2);
    for (const missing of [
      old,
      `v7:${old.slice(3)}`,
      `v9007199254740991:${old.slice(3)}`,
    ]) {
      expectCryptoError(
        () => decryptBankAccountNumber(USER, missing),
        UNKNOWN_KEY_VERSION,
        secretsOf(old),
      );
    }
  });

  it("userId 不匹配：密文换到别人的行上解不开，前后缀、大小写不同的 userId 也不行", () => {
    useKeys(KEY_V1);
    randomSource.iv = FIXED_IV;
    const pairs = [
      ["worker-1", "worker-2"],
      ["worker-2", "worker-1"],
      ["worker-1", "worker-10"],
      ["worker-10", "worker-1"],
      ["worker-1", "Worker-1"],
    ] as const;
    for (const [owner, other] of pairs) {
      const ciphertext = encryptBankAccountNumber(owner, ACCOUNT);
      expect(decryptBankAccountNumber(owner, ciphertext)).toBe(ACCOUNT);
      expectCryptoError(
        () => decryptBankAccountNumber(other, ciphertext),
        AUTH_FAILED,
        secretsOf(ciphertext),
      );
    }
  });

  it("密文绑定 userId：不带 AAD、或带别的 AAD 加出来的密文，密钥对也解不开", () => {
    useKeys(KEY_V1);
    const others = [
      undefined,
      Buffer.from("worker-2"),
      Buffer.from("worker-10"),
      Buffer.from("Worker-1"),
    ];
    for (const aad of others) {
      const forged = forgeCiphertext({
        key: KEY_BYTES.v1,
        plaintext: ACCOUNT,
        aad,
      });
      expect(ciphertextKeyVersion(forged)).toBe(1);
      expectCryptoError(
        () => decryptBankAccountNumber(USER, forged),
        AUTH_FAILED,
        secretsOf(forged),
      );
    }
  });

  it("密文被篡改：iv、tag、密文三段各改一个字符，或换掉一段，格式仍合法但认证不过", () => {
    useKeys(KEY_V1);
    randomSource.iv = FIXED_IV;
    const ciphertext = encryptBankAccountNumber(USER, ACCOUNT);
    const [prefix = "", iv = "", tag = "", data = ""] = ciphertext.split(":");
    /** 第 at 个字符换成 A（原本是 A 就换成 B）。 */
    const flip = (part: string, at: number) =>
      replaceAt(part, at, part[at] === "A" ? "B" : "A");
    const otherIv = VALID_V1.split(":")[1] ?? "";
    const tampered = [
      `${prefix}:${flip(iv, 0)}:${tag}:${data}`,
      `${prefix}:${flip(iv, 15)}:${tag}:${data}`,
      `${prefix}:${iv}:${flip(tag, 0)}:${data}`,
      `${prefix}:${iv}:${flip(tag, 20)}:${data}`,
      `${prefix}:${iv}:${tag}:${flip(data, 0)}`,
      `${prefix}:${iv}:${tag}:${flip(data, 13)}`,
      `${prefix}:${otherIv}:${tag}:${data}`,
    ];
    for (const bad of tampered) {
      expect(bad, "篡改后的密文应当和原来不同").not.toBe(ciphertext);
      expect(ciphertextKeyVersion(bad), bad).toBe(1);
      expectCryptoError(
        () => decryptBankAccountNumber(USER, bad),
        AUTH_FAILED,
        secretsOf(ciphertext),
      );
    }
  });
});

describe("加解密时才读取并校验密钥配置（验收标准 1）", () => {
  const encryptCall = () => encryptBankAccountNumber(USER, ACCOUNT);
  const decryptCall = () => decryptBankAccountNumber(USER, VALID_V1);

  it("生产环境没配密钥：加密、解密调用时抛「未设置」，不会用开发回退密钥", () => {
    vi.stubEnv("NODE_ENV", "production");
    withEnvUnset(() => {
      expectFixedError(encryptCall, MISSING_IN_PRODUCTION);
      expectFixedError(decryptCall, MISSING_IN_PRODUCTION);
    });
  });

  it("生产环境配了开发回退密钥：调用时抛错，错误里不带密钥", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv(ENV, DEV_BANK_ACCOUNT_ENCRYPTION_KEYS);
    for (const run of [encryptCall, decryptCall]) {
      const error = expectFixedError(run, DEV_IN_PRODUCTION);
      expectNoFragments("错误", errorDump(error), [DEV_KEYS_LITERAL.slice(2)]);
    }
  });

  it("密钥配置格式不对：开发环境的调用也抛错，不悄悄回退到开发密钥", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv(ENV, `1:${KEY_V1.slice(2)},`);
    for (const run of [encryptCall, decryptCall]) {
      const error = catchError(run);
      expect(isFormatError(error.message)).toBe(true);
    }
  });

  it("开发环境没配密钥：加解密用开发回退密钥（版本 1），用开发回退密钥手工造的密文也解得开", () => {
    vi.stubEnv("NODE_ENV", "development");
    withEnvUnset(() => {
      const ciphertext = encryptBankAccountNumber(USER, ACCOUNT);
      expect(ciphertext.startsWith("v1:")).toBe(true);
      expect(decryptBankAccountNumber(USER, ciphertext)).toBe(ACCOUNT);
      const byDevKey = forgeCiphertext({
        key: KEY_BYTES.dev,
        plaintext: ACCOUNT,
        aad: USER_AAD,
      });
      expect(decryptBankAccountNumber(USER, byDevKey)).toBe(ACCOUNT);
    });
  });
});

describe("密文格式：结构上差一点都不认", () => {
  /** 一份真密文的各段：保证每一段本身是对的，差的只是被改动的那一处。 */
  const [PREFIX = "", IV = "", TAG = "", DATA = ""] = VALID_V1.split(":");
  const whole = (iv: string, tag: string, data: string) =>
    `${PREFIX}:${iv}:${tag}:${data}`;

  it("先确认各段取对了：原样拼回去就是那份能解的密文", () => {
    useKeys(KEY_V1);
    expect(whole(IV, TAG, DATA)).toBe(VALID_V1);
    expect(decryptBankAccountNumber(USER, VALID_V1)).toBe(ACCOUNT);
  });

  it.each([
    { label: "空串", value: "" },
    { label: "只有版本前缀", value: `${PREFIX}:` },
    { label: "缺密文段", value: `${PREFIX}:${IV}:${TAG}` },
    { label: "密文段为空", value: `${PREFIX}:${IV}:${TAG}:` },
    { label: "缺 iv 段", value: `${PREFIX}::${TAG}:${DATA}` },
    { label: "缺 tag 段", value: `${PREFIX}:${IV}::${DATA}` },
    { label: "缺版本前缀", value: `${IV}:${TAG}:${DATA}` },
    { label: "版本前缀没有 v", value: `1:${IV}:${TAG}:${DATA}` },
    { label: "版本前缀大写", value: `V1:${IV}:${TAG}:${DATA}` },
    { label: "版本号带前导零", value: `v01:${IV}:${TAG}:${DATA}` },
    { label: "版本号是 0", value: `v0:${IV}:${TAG}:${DATA}` },
    { label: "版本号是负数", value: `v-1:${IV}:${TAG}:${DATA}` },
    { label: "版本号是小数", value: `v1.0:${IV}:${TAG}:${DATA}` },
    { label: "版本号超出安全整数", value: `v9007199254740993:${IV}:${TAG}:${DATA}` },
    { label: "多一段", value: `${VALID_V1}:${DATA}` },
    { label: "末尾多一个冒号", value: `${VALID_V1}:` },
    { label: "末尾换行", value: `${VALID_V1}\n` },
    { label: "末尾空格", value: `${VALID_V1} ` },
    { label: "开头空格", value: ` ${VALID_V1}` },
    { label: "iv 段少一个字符", value: whole(IV.slice(1), TAG, DATA) },
    { label: "iv 段多一个字符", value: whole(`${IV}A`, TAG, DATA) },
    { label: "tag 段少一个字符", value: whole(IV, TAG.slice(1), DATA) },
    { label: "tag 段多一个字符", value: whole(IV, `${TAG}A`, DATA) },
    { label: "iv 段用 base64url 的连字符", value: whole(replaceAt(IV, 0, "-"), TAG, DATA) },
    { label: "tag 段用 base64url 的下划线", value: whole(IV, replaceAt(TAG, 0, "_"), DATA) },
    { label: "tag 段没有补位", value: whole(IV, TAG.replace("==", ""), DATA) },
    { label: "密文段没有补位", value: whole(IV, TAG, DATA.replace("=", "")) },
    { label: "明文原样放进密文段", value: whole(IV, TAG, ACCOUNT) },
    { label: "密文段有 base64 之外的字符", value: whole(IV, TAG, `${DATA}!`) },
  ])("$label：解密抛「密文格式不对」，ciphertextKeyVersion 返回 undefined", ({ value }) => {
    useKeys(KEY_V1);
    expectCryptoError(
      () => decryptBankAccountNumber(USER, value),
      MALFORMED_CIPHERTEXT,
      secretsOf(VALID_V1),
    );
    expect(ciphertextKeyVersion(value)).toBeUndefined();
  });

  it("同一段 base64 的另一种拼写（尾部填充比特不是 0）也不认：解码出的字节一样，照样拒", () => {
    useKeys(KEY_V1);
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    // 每段的最后一个有效字符带着尾部填充比特；tag 段 2 位、密文段 4 位。
    const segments = [
      { part: TAG, respelled: (part: string) => whole(IV, part, DATA) },
      { part: DATA, respelled: (part: string) => whole(IV, TAG, part) },
    ];
    for (const { part, respelled } of segments) {
      const last = part.indexOf("=") - 1;
      const index = alphabet.indexOf(part[last] ?? "");
      const other = replaceAt(part, last, alphabet[index ^ 1] ?? "");
      // 只是拼写不同、字节相同：解析器要是认了它，就能原样解出明文。
      expect(other).not.toBe(part);
      expect(Buffer.from(other, "base64").equals(Buffer.from(part, "base64"))).toBe(
        true,
      );
      const value = respelled(other);
      expectCryptoError(
        () => decryptBankAccountNumber(USER, value),
        MALFORMED_CIPHERTEXT,
        secretsOf(VALID_V1),
      );
      expect(ciphertextKeyVersion(value)).toBeUndefined();
    }
  });
});

describe("decryptBankAccountNumber × 恶意输入用例集（密文）", () => {
  describe.each(STRING_CATEGORIES)("%s", (_category, cases) => {
    it.each(cases)("$label：一律抛「密文格式不对」，错误里不带这段输入", ({ value }) => {
      useKeys(KEY_V1);
      expectCryptoError(
        () => decryptBankAccountNumber(USER, value),
        MALFORMED_CIPHERTEXT,
        [value],
      );
    });
  });

  it.each(nonStringsPlus(VALID_V1))(
    "$label：一律抛「密文格式不对」，不会被转成字符串放行",
    ({ value }) => {
      useKeys(KEY_V1);
      expectFixedError(
        () => decryptBankAccountNumber(USER, asString(value)),
        MALFORMED_CIPHERTEXT,
      );
    },
  );
});

describe("ciphertextKeyVersion × 恶意输入用例集（密文）", () => {
  describe.each(STRING_CATEGORIES)("%s", (_category, cases) => {
    it.each(cases)("$label：一律返回 undefined，不抛错", ({ value }) => {
      expect(ciphertextKeyVersion(value)).toBeUndefined();
    });
  });

  it.each(nonStringsPlus(VALID_V1))("$label：一律返回 undefined，不抛错", ({ value }) => {
    expect(ciphertextKeyVersion(asString(value))).toBeUndefined();
  });
});

describe("encryptBankAccountNumber × 恶意输入用例集（明文）", () => {
  describe.each(STRING_CATEGORIES)("%s", (_category, cases) => {
    it.each(cases)(
      "$label：一律抛「明文不是规范化的新西兰银行账号」，错误里不带这段输入",
      ({ value }) => {
        useKeys(KEY_V1);
        expectCryptoError(
          () => encryptBankAccountNumber(USER, value),
          REJECTED_PLAINTEXT,
          [value],
        );
      },
    );
  });

  it.each(nonStringsPlus(ACCOUNT))(
    "$label：一律抛「明文不是规范化的新西兰银行账号」，不会被转成字符串放行",
    ({ value }) => {
      useKeys(KEY_V1);
      expectFixedError(
        () => encryptBankAccountNumber(USER, asString(value)),
        REJECTED_PLAINTEXT,
      );
    },
  );

  it.each([
    { label: "连续 16 位、没有分隔符", value: "1234567890123456" },
    { label: "用空格分隔", value: "12 3456 7890123 456" },
    { label: "没有后缀（规范化时会补成 -000）", value: "12-3456-7890123" },
    { label: "后缀只有 2 位（规范化时会补成 3 位）", value: "12-3456-7890123-45" },
    { label: "前后带空格", value: ` ${ACCOUNT} ` },
    { label: "末尾换行", value: `${ACCOUNT}\n` },
    { label: "全角数字", value: "１２-３４５６-７８９０１２３-４５６" },
  ])("$label：能认出是账号，但不是规范化后的写法，拒绝加密", ({ value }) => {
    useKeys(KEY_V1);
    expectCryptoError(
      () => encryptBankAccountNumber(USER, value),
      REJECTED_PLAINTEXT,
      [value],
    );
  });
});

// 文案逐字比对、没有 cause，已经说明错误里带不出 userId；这里不再做片段
// 比对：固定文案里的「userId」和用例里的 user 字样会碰巧撞上。
describe("userId 不是合法的用户 id：加密、解密都抛固定文案", () => {
  describe.each(STRING_CATEGORIES)("%s", (_category, cases) => {
    it.each(cases)("加密 $label：抛「userId 不是合法的用户 id」", ({ value }) => {
      useKeys(KEY_V1);
      expectFixedError(
        () => encryptBankAccountNumber(value, ACCOUNT),
        BAD_USER_ID,
      );
    });

    it.each(cases)("解密 $label：抛「userId 不是合法的用户 id」", ({ value }) => {
      useKeys(KEY_V1);
      expectFixedError(
        () => decryptBankAccountNumber(value, VALID_V1),
        BAD_USER_ID,
      );
    });
  });

  it.each(nonStringsPlus(USER))(
    "$label：加密、解密都抛「userId 不是合法的用户 id」",
    ({ value }) => {
      useKeys(KEY_V1);
      expectFixedError(
        () => encryptBankAccountNumber(asString(value), ACCOUNT),
        BAD_USER_ID,
      );
      expectFixedError(
        () => decryptBankAccountNumber(asString(value), VALID_V1),
        BAD_USER_ID,
      );
    },
  );
});

// ---- 敏感文本通用加解密（#2591）------------------------------------------
// 法定姓名、证件号一类的敏感文本走与银行账号同一套密钥和密文格式，但 AAD
// 带字段域（#2608：identity:legal_name:<userId> / identity:id_number:<userId>；
// #2751 起还有 identity:visa_number:<userId>），明文不限于银行账号：只挡
// 非字符串、trim 后为空和超过上限。
// 报错文案单独一族（语义上不是银行账号），同样固定、不带明文、没有 cause。

const SENSITIVE_BAD_USER_ID = "敏感文本加解密失败：userId 不是合法的用户 id";
const SENSITIVE_REJECTED_PLAINTEXT =
  "敏感文本加密失败：明文必须是 1 到 200 字符的文本，纯空白也不行";
const SENSITIVE_MALFORMED_CIPHERTEXT = "敏感文本解密失败：密文格式不对";
const SENSITIVE_UNKNOWN_KEY_VERSION =
  "敏感文本解密失败：密文用的密钥版本没有配置";
const SENSITIVE_AUTH_FAILED =
  "敏感文本解密失败：密钥不对、密文被篡改，或不属于这个用户";
const SENSITIVE_UNKNOWN_FIELD =
  "敏感文本加解密失败：字段域只能是 legalName、idNumber 或 visaNumber";
/** 法定姓名密文的 AAD 字节（#2608）：域前缀 + userId。 */
const LEGAL_NAME_AAD = Buffer.from(`identity:legal_name:${USER}`, "utf8");
const ID_NUMBER_AAD = Buffer.from(`identity:id_number:${USER}`, "utf8");
/** 签证号密文的 AAD 字节（#2751）：域前缀 + userId。 */
const VISA_NUMBER_AAD = Buffer.from(`identity:visa_number:${USER}`, "utf8");

/** 测试里模拟调用方在运行时传进非法字段域（类型系统挡不住的 JS 调用、脏数据）。 */
function asField(value: unknown): SensitiveTextField {
  return value as SensitiveTextField;
}

const NAME_PLAINTEXT = "Jane Doe";
const ID_PLAINTEXT = "ZL123456";
const VISA_PLAINTEXT = "VZ123456";
const SENSITIVE_TEXTS = [NAME_PLAINTEXT, "李四", ID_PLAINTEXT];
/** 一份格式合法的 v1 敏感文本密文：用测试密钥 v1、给 USER 加密 NAME_PLAINTEXT。 */
const VALID_SENSITIVE_V1 = forgeCiphertext({
  key: KEY_BYTES.v1,
  plaintext: NAME_PLAINTEXT,
  aad: LEGAL_NAME_AAD,
});

describe("encryptSensitiveText / decryptSensitiveText：往返与密文格式（#2591 验收标准 1）", () => {
  it.each(SENSITIVE_TEXTS)("文本 %s：加密后再解密，得到原文", (text) => {
    useKeys(KEY_V1);
    const ciphertext = encryptSensitiveText("legalName", USER, text);
    expect(ciphertextKeyVersion(ciphertext)).toBe(1);
    expect(decryptSensitiveText("legalName", USER, ciphertext)).toBe(text);
  });

  it("手工造的敏感文本密文（同一格式、同一 AAD）也解得回", () => {
    useKeys(KEY_V1);
    expect(decryptSensitiveText("legalName", USER, VALID_SENSITIVE_V1)).toBe(NAME_PLAINTEXT);
  });

  it("轮换后用新密钥加密：密文带新版本号，旧密文仍用排在后面的旧密钥解", () => {
    useKeys(KEY_V1);
    const before = encryptSensitiveText("legalName", USER, NAME_PLAINTEXT);
    useKeys(`${KEY_V2},${KEY_V1}`);
    const after = encryptSensitiveText("legalName", USER, ID_PLAINTEXT);
    expect(ciphertextKeyVersion(after)).toBe(2);
    expect(decryptSensitiveText("legalName", USER, before)).toBe(NAME_PLAINTEXT);
    expect(decryptSensitiveText("legalName", USER, after)).toBe(ID_PLAINTEXT);
  });

  it("密文与银行账号同一格式：iv 12 字节、tag 16 字节、密文段与明文等长（UTF-8 字节），各段都是规范的 base64", () => {
    useKeys(`${KEY_V2},${KEY_V1}`);
    const text = "李四"; // 多字节文本：等长按 UTF-8 字节算
    const parts = encryptSensitiveText("legalName", USER, text).split(":");
    expect(parts).toHaveLength(4);
    const [prefix = "", ivText = "", tagText = "", dataText = ""] = parts;
    expect(prefix).toBe("v2");
    const expected: readonly [string, number][] = [
      [ivText, 12],
      [tagText, 16],
      [dataText, Buffer.byteLength(text)],
    ];
    for (const [segment, bytes] of expected) {
      const decoded = Buffer.from(segment, "base64");
      expect(decoded).toHaveLength(bytes);
      expect(decoded.toString("base64")).toBe(segment);
    }
  });

  it("密文里不含明文的任一 4 位以上片段", () => {
    useKeys(KEY_V1);
    randomSource.iv = FIXED_IV;
    for (const text of SENSITIVE_TEXTS) {
      expectNoFragments("密文", encryptSensitiveText("legalName", USER, text), [text]);
    }
  });

  it("换 userId（AAD）解密失败：抛固定文案，错误里不带明文和密文", () => {
    useKeys(KEY_V1);
    randomSource.iv = FIXED_IV; // 片段比对要可复现（见文件开头 randomSource 的说明）
    const ciphertext = encryptSensitiveText("legalName", USER, NAME_PLAINTEXT);
    expectCryptoError(
      () => decryptSensitiveText("legalName", "worker-2", ciphertext),
      SENSITIVE_AUTH_FAILED,
      [NAME_PLAINTEXT, ciphertext],
    );
  });

  it("密文被篡改：tag、密文段各改一个字符，解密都失败且错误里不带明文", () => {
    useKeys(KEY_V1);
    // 固定 iv：随机 iv 时密文的 4 位片段约千分之一会碰巧撞上 stack 里的
    // 行列号或函数名（如「1:15」「tchE」），片段比对偶发误报。
    randomSource.iv = FIXED_IV;
    const ciphertext = encryptSensitiveText("legalName", USER, NAME_PLAINTEXT);
    const [prefix = "", iv = "", tag = "", data = ""] = ciphertext.split(":");
    const others = ["A", "B", "C"];
    const swap = (text: string) =>
      replaceAt(text, 0, others.find((ch) => ch !== text[0]) ?? "X");
    for (const tampered of [
      `${prefix}:${iv}:${swap(tag)}:${data}`,
      `${prefix}:${iv}:${tag}:${swap(data)}`,
    ]) {
      expectCryptoError(
        () => decryptSensitiveText("legalName", USER, tampered),
        SENSITIVE_AUTH_FAILED,
        [NAME_PLAINTEXT, ciphertext],
      );
    }
  });

  it("明文 200 字符（上限）能往返，201 字符被拒且错误里不带这段输入", () => {
    useKeys(KEY_V1);
    const atLimit = "a".repeat(200);
    const ciphertext = encryptSensitiveText("legalName", USER, atLimit);
    expect(decryptSensitiveText("legalName", USER, ciphertext)).toBe(atLimit);
    const overLimit = `${atLimit}a`;
    expectCryptoError(
      () => encryptSensitiveText("legalName", USER, overLimit),
      SENSITIVE_REJECTED_PLAINTEXT,
      [overLimit],
    );
  });

  it("敏感文本的密文过得了 missingCiphertextOf 的形状检查：银行账号密文格式正则认它", () => {
    useKeys(KEY_V1);
    expect(isBankAccountCiphertextShape(encryptSensitiveText("legalName", USER, NAME_PLAINTEXT))).toBe(
      true,
    );
  });

  it("别的类别不当恶意输入拦：只有 trim 后为空的（如单个换行）被拒，其余照样往返（字段级校验在调用方）", () => {
    useKeys(KEY_V1);
    const validButOdd = [
      ...controlChars,
      ...slashBackslash,
      ...protocolAndAt,
      ...nonAsciiLookalikes,
    ];
    for (const { label, value } of validButOdd) {
      if (value.trim() === "") {
        expectCryptoError(
          () => encryptSensitiveText("legalName", USER, value),
          SENSITIVE_REJECTED_PLAINTEXT,
          [value],
        );
        continue;
      }
      const ciphertext = encryptSensitiveText("legalName", USER, value);
      expect(decryptSensitiveText("legalName", USER, ciphertext), label).toBe(value);
    }
  });
});

describe("敏感文本加解密 × 字段域（#2608 验收标准 1）", () => {
  it("伪造的密文以 identity:legal_name:<userId> 作 AAD，能被 legalName 解出：AAD 字节就是这个格式", () => {
    useKeys(KEY_V1);
    expect(decryptSensitiveText("legalName", USER, VALID_SENSITIVE_V1)).toBe(
      NAME_PLAINTEXT,
    );
  });

  it("伪造的密文以 identity:id_number:<userId> 作 AAD，能被 idNumber 解出、legalName 解不出", () => {
    useKeys(KEY_V1);
    const forged = forgeCiphertext({
      key: KEY_BYTES.v1,
      plaintext: ID_PLAINTEXT,
      aad: ID_NUMBER_AAD,
    });
    expect(decryptSensitiveText("idNumber", USER, forged)).toBe(ID_PLAINTEXT);
    expectCryptoError(
      () => decryptSensitiveText("legalName", USER, forged),
      SENSITIVE_AUTH_FAILED,
      [ID_PLAINTEXT, forged],
    );
  });

  it("只用 userId 作 AAD 的密文（旧格式 / 银行账号格式）三个域都解不出", () => {
    useKeys(KEY_V1);
    const userOnly = forgeCiphertext({
      key: KEY_BYTES.v1,
      plaintext: NAME_PLAINTEXT,
      aad: USER_AAD,
    });
    for (const field of ["legalName", "idNumber", "visaNumber"] as const) {
      expectCryptoError(
        () => decryptSensitiveText(field, USER, userOnly),
        SENSITIVE_AUTH_FAILED,
        [NAME_PLAINTEXT, userOnly],
      );
    }
  });

  it("同一用户的银行账号密文拿去当法定姓名、证件号、签证号解：抛固定文案，错误里不带账号和密文", () => {
    useKeys(KEY_V1);
    randomSource.iv = FIXED_IV; // 片段比对要可复现（见文件开头 randomSource 的说明）
    const bankCiphertext = encryptBankAccountNumber(USER, ACCOUNT);
    for (const field of ["legalName", "idNumber", "visaNumber"] as const) {
      expectCryptoError(
        () => decryptSensitiveText(field, USER, bankCiphertext),
        SENSITIVE_AUTH_FAILED,
        [ACCOUNT, bankCiphertext],
      );
    }
  });

  it("legalName 的密文用 idNumber 解、idNumber 的密文用 legalName 解：都抛固定文案", () => {
    useKeys(KEY_V1);
    randomSource.iv = FIXED_IV; // 片段比对要可复现（见文件开头 randomSource 的说明）
    const name = encryptSensitiveText("legalName", USER, NAME_PLAINTEXT);
    const id = encryptSensitiveText("idNumber", USER, ID_PLAINTEXT);
    expect(decryptSensitiveText("idNumber", USER, id)).toBe(ID_PLAINTEXT);
    expectCryptoError(
      () => decryptSensitiveText("idNumber", USER, name),
      SENSITIVE_AUTH_FAILED,
      [NAME_PLAINTEXT, name],
    );
    expectCryptoError(
      () => decryptSensitiveText("legalName", USER, id),
      SENSITIVE_AUTH_FAILED,
      [ID_PLAINTEXT, id],
    );
  });

  it("visaNumber 的密文往返；用 idNumber、legalName 解都抛固定文案（#2751）", () => {
    useKeys(KEY_V1);
    randomSource.iv = FIXED_IV; // 片段比对要可复现（见文件开头 randomSource 的说明）
    const visa = encryptSensitiveText("visaNumber", USER, VISA_PLAINTEXT);
    expect(ciphertextKeyVersion(visa)).toBe(1);
    expect(decryptSensitiveText("visaNumber", USER, visa)).toBe(VISA_PLAINTEXT);
    for (const field of ["idNumber", "legalName"] as const) {
      expectCryptoError(
        () => decryptSensitiveText(field, USER, visa),
        SENSITIVE_AUTH_FAILED,
        [VISA_PLAINTEXT, visa],
      );
    }
  });

  it("伪造的密文以 identity:visa_number:<userId> 作 AAD，能被 visaNumber 解出、legalName 解不出（#2751）", () => {
    useKeys(KEY_V1);
    const forged = forgeCiphertext({
      key: KEY_BYTES.v1,
      plaintext: VISA_PLAINTEXT,
      aad: VISA_NUMBER_AAD,
    });
    expect(decryptSensitiveText("visaNumber", USER, forged)).toBe(VISA_PLAINTEXT);
    expectCryptoError(
      () => decryptSensitiveText("legalName", USER, forged),
      SENSITIVE_AUTH_FAILED,
      [VISA_PLAINTEXT, forged],
    );
  });

  it("legalName、idNumber 的密文用 visaNumber 解：都抛固定文案（#2751）", () => {
    useKeys(KEY_V1);
    randomSource.iv = FIXED_IV; // 片段比对要可复现（见文件开头 randomSource 的说明）
    const name = encryptSensitiveText("legalName", USER, NAME_PLAINTEXT);
    const id = encryptSensitiveText("idNumber", USER, ID_PLAINTEXT);
    expectCryptoError(
      () => decryptSensitiveText("visaNumber", USER, name),
      SENSITIVE_AUTH_FAILED,
      [NAME_PLAINTEXT, name],
    );
    expectCryptoError(
      () => decryptSensitiveText("visaNumber", USER, id),
      SENSITIVE_AUTH_FAILED,
      [ID_PLAINTEXT, id],
    );
  });

  it("敏感文本的密文不能当银行账号解（银行账号 AAD 仍只用 userId）", () => {
    useKeys(KEY_V1);
    randomSource.iv = FIXED_IV; // 片段比对要可复现（见文件开头 randomSource 的说明）
    const name = encryptSensitiveText("legalName", USER, NAME_PLAINTEXT);
    expectCryptoError(() => decryptBankAccountNumber(USER, name), AUTH_FAILED, [
      NAME_PLAINTEXT,
      name,
    ]);
  });

  const unknownFields: readonly { label: string; value: unknown }[] = [
    { label: "bankAccount", value: "bankAccount" },
    { label: "空串", value: "" },
    { label: "大小写不同 LegalName", value: "LegalName" },
    { label: "带空格", value: " legalName" },
    { label: "蛇形 legal_name", value: "legal_name" },
    { label: "蛇形 visa_number", value: "visa_number" },
    { label: "undefined", value: undefined },
    { label: "null", value: null },
    { label: "数字", value: 1 },
    { label: "数组", value: ["legalName"] },
    { label: "对象", value: { toString: () => "legalName" } },
    // 原型链上的键（#2618 评审）：查表若用普通对象 + in / 下标会误放行。
    { label: "toString", value: "toString" },
    { label: "__proto__", value: "__proto__" },
    { label: "constructor", value: "constructor" },
  ];

  it.each(unknownFields)(
    "未知字段域（$label）：加密、解密都抛固定文案，错误里不带 userId、明文和密文",
    ({ value }) => {
      useKeys(KEY_V1);
      const encryptError = expectFixedError(
        () => encryptSensitiveText(asField(value), USER, NAME_PLAINTEXT),
        SENSITIVE_UNKNOWN_FIELD,
      );
      expectNoFragments("错误", errorDump(encryptError), [NAME_PLAINTEXT]);
      const decryptError = expectFixedError(
        () => decryptSensitiveText(asField(value), USER, VALID_SENSITIVE_V1),
        SENSITIVE_UNKNOWN_FIELD,
      );
      expectNoFragments("错误", errorDump(decryptError), [
        NAME_PLAINTEXT,
        VALID_SENSITIVE_V1,
      ]);
    },
  );
});

describe("encryptSensitiveText × 恶意输入用例集（明文，#2591 验收标准 1）", () => {
  it.each(emptyAndLong)(
    "$label：一律抛固定文案，错误里不带这段输入",
    ({ value }) => {
      useKeys(KEY_V1);
      expectCryptoError(
        () => encryptSensitiveText("legalName", USER, value),
        SENSITIVE_REJECTED_PLAINTEXT,
        [value],
      );
    },
  );

  it.each(nonStringsPlus(NAME_PLAINTEXT))(
    "$label：一律抛固定文案，不会被转成字符串放行",
    ({ value }) => {
      useKeys(KEY_V1);
      expectFixedError(
        () => encryptSensitiveText("legalName", USER, asString(value)),
        SENSITIVE_REJECTED_PLAINTEXT,
      );
    },
  );
});

describe("decryptSensitiveText × 恶意输入用例集（密文）", () => {
  describe.each(STRING_CATEGORIES)("%s", (_category, cases) => {
    it.each(cases)("$label：一律抛「密文格式不对」，错误里不带这段输入", ({ value }) => {
      useKeys(KEY_V1);
      expectCryptoError(
        () => decryptSensitiveText("legalName", USER, value),
        SENSITIVE_MALFORMED_CIPHERTEXT,
        [value],
      );
    });
  });

  it.each(nonStringsPlus(VALID_SENSITIVE_V1))(
    "$label：一律抛「密文格式不对」，不会被转成字符串放行",
    ({ value }) => {
      useKeys(KEY_V1);
      expectFixedError(
        () => decryptSensitiveText("legalName", USER, asString(value)),
        SENSITIVE_MALFORMED_CIPHERTEXT,
      );
    },
  );

  it("版本号合法但没配置：抛固定文案，不是「密文格式不对」", () => {
    useKeys(KEY_V1);
    const future = forgeCiphertext({
      key: KEY_BYTES.v1,
      plaintext: NAME_PLAINTEXT,
      aad: LEGAL_NAME_AAD,
      version: 9,
    });
    expectCryptoError(
      () => decryptSensitiveText("legalName", USER, future),
      SENSITIVE_UNKNOWN_KEY_VERSION,
      [NAME_PLAINTEXT, future],
    );
  });
});

describe("敏感文本加解密 × userId 不是合法的用户 id", () => {
  const runs = [
    ["加密", (userId: string) => encryptSensitiveText("legalName", userId, NAME_PLAINTEXT)],
    ["解密", (userId: string) => decryptSensitiveText("legalName", userId, VALID_SENSITIVE_V1)],
  ] as const;

  describe.each(STRING_CATEGORIES)("%s", (_category, cases) => {
    for (const [verb, run] of runs) {
      it.each(cases)(`${verb} $label：抛「userId 不是合法的用户 id」`, ({ value }) => {
        useKeys(KEY_V1);
        expectFixedError(() => run(value), SENSITIVE_BAD_USER_ID);
      });
    }
  });

  it.each(nonStringsPlus(USER))(
    "$label：加密、解密都抛「userId 不是合法的用户 id」",
    ({ value }) => {
      useKeys(KEY_V1);
      expectFixedError(
        () => encryptSensitiveText("legalName", asString(value), NAME_PLAINTEXT),
        SENSITIVE_BAD_USER_ID,
      );
      expectFixedError(
        () => decryptSensitiveText("legalName", asString(value), VALID_SENSITIVE_V1),
        SENSITIVE_BAD_USER_ID,
      );
    },
  );
});

describe(".env.example 的写法（验收标准 1）", () => {
  /** 变量上方那段注释，和注释里写的生成命令跑出来的值。 */
  function documented(): { comments: string; generated: string } {
    const lines = readFileSync(
      new URL("../../.env.example", import.meta.url),
      "utf8",
    ).split("\n");
    // 先断言这一行和上面的注释都在，后面的查找才不是空过。
    const at = lines.indexOf("BANK_ACCOUNT_ENCRYPTION_KEYS=");
    expect(at, ".env.example 里没有 BANK_ACCOUNT_ENCRYPTION_KEYS=").toBeGreaterThan(0);
    const comments: string[] = [];
    for (
      let i = at - 1;
      i >= 0 && (lines[i] ?? "").startsWith("#");
      i -= 1
    ) {
      comments.unshift(lines[i] ?? "");
    }
    expect(comments.length).toBeGreaterThan(0);
    const text = comments.join("\n");
    const command = /node -e "([^"]+)"/.exec(text)?.[1];
    expect(command, "注释里没有写生成命令").toBeDefined();
    const generated = execFileSync(process.execPath, ["-e", command ?? ""], {
      encoding: "utf8",
    }).trim();
    return { comments: text, generated };
  }

  it("注释写明生产必填和轮换时的写法，生成命令输出一行能直接用的 <版本>:<密钥>", () => {
    const first = documented();
    expect(first.comments).toContain("生产必填");
    expect(first.comments).toContain("db:reencrypt-bank-accounts");
    useKeys(first.generated);
    const { current, all } = readBankAccountKeys();
    expect(current.version).toBe(1);
    expect(current.key).toHaveLength(32);
    expect([...all.keys()]).toEqual([1]);
    // 每次生成的是新的随机密钥
    expect(documented().generated).not.toBe(first.generated);
  });

  it("注释写明生产没配、格式不对、等于开发回退密钥都拒绝启动，调度进程也一样（#1380）", () => {
    const text = documented().comments;
    expect(text).toContain("没配、格式不对、等于开发回退密钥都拒绝启动");
    expect(text).toContain("调度进程");
  });
});
