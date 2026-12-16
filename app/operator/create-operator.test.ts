// 建 Operator 的内部命令核心逻辑（#1709）的单元测试。runOperatorCreate 不碰
// 进程 I/O（CLI 入口在后续子票接上），Repository 用 InMemoryRepository，不连库。
// 恶意输入照 PROJECT.md「测试」接 app/test/malicious-inputs.ts：手机号、显示名、
// 权限三个参数各自接全部类别，每个类别一个 it.each。
import { describe, expect, it, vi } from "vitest";

import { normalizePhone } from "../auth/otp";
import { InMemoryRepository } from "../core/fakes";
import { PhoneAlreadyRegisteredError } from "../core/ports";
import type { User, UserRepository } from "../core/ports";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  invisibleFormatting,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { OPERATOR_CREATE_USAGE, runOperatorCreate } from "./create-operator";

/** 同一个测试账号的两种写法（虚构号码）。 */
const LOCAL_PHONE = "021 000 0009";
const E164_PHONE = "+64210000009";
const DISPLAY_NAME = "王操作";

// 固定文案在这里逐字锁住：改文案的 PR 必须有意改测试（#1096 的口径）。
const INVALID_PHONE_MESSAGE =
  "手机号不合法：只接受 0 开头的本地号码或 + 开头的 E.164 号码";
const INVALID_PERMISSION_MESSAGE = "运营权限不合法：只接受 finance 或 general";
const MISSING_DISPLAY_NAME_MESSAGE = "显示名必填：不能为空或只有空白";
const INVALID_DISPLAY_NAME_MESSAGE =
  "显示名不合法：含不可见字符，或超过 80 个字符";
const PHONE_TAKEN_MESSAGE =
  "该手机号已注册：一个手机号只对应一个账号（任意角色）";

type CreateUserInput = Parameters<UserRepository["createUser"]>[0];

/** 记下 createUser 的入参：断言「同一次写入」与「校验失败不写库」不靠猜。 */
class CountingRepository extends InMemoryRepository {
  readonly createUserCalls: CreateUserInput[] = [];

  override async createUser(input: CreateUserInput): Promise<User> {
    this.createUserCalls.push(input);
    return super.createUser(input);
  }

  userCount(): number {
    return this.users.size;
  }
}

/** getUserByPhone 查不到但 createUser 撞唯一约束（先查后插在并发下漏掉的那种）。 */
class PhoneTakenRepository extends InMemoryRepository {
  override async createUser(_input: CreateUserInput): Promise<User> {
    throw new PhoneAlreadyRegisteredError();
  }
}

/** createUser 抛业务错误以外的异常：未知异常要原样交给调用方，不被吞掉。 */
class BrokenRepository extends InMemoryRepository {
  readonly failure = new Error("连不上数据库");

  override async createUser(_input: CreateUserInput): Promise<User> {
    throw this.failure;
  }
}

/**
 * 输出（stdout + stderr 合起来查）不许回显输入：字符串输入查原始写法，
 * 手机号再查一遍 normalizePhone 之后的写法（如去掉空格的 E.164）。输入是
 * 固定文案的子串时子串检查不适用（如权限值 finance 与文案里的 finance、
 * 空串是任何输出的子串）——expectRejectedRun 对 stderr 的精确等值断言
 * 已经锁住不回显，这里直接跳过。
 */
function expectNotEchoed(
  output: { stdout: string; stderr: string },
  value: unknown,
  fixedStderr: string,
): void {
  if (typeof value !== "string" || fixedStderr.includes(value)) {
    return;
  }
  const combined = output.stdout + output.stderr;
  expect(combined).not.toContain(value);
  const normalizedPhone = normalizePhone(value);
  if (normalizedPhone !== undefined && !fixedStderr.includes(normalizedPhone)) {
    expect(combined).not.toContain(normalizedPhone);
  }
}

/** 断言一次失败运行：非零退出、stdout 为空、没调 createUser、库里没多用户、不回显输入。 */
async function expectRejectedRun(
  argv: readonly unknown[],
  expectedStderr: string,
): Promise<void> {
  const repo = new CountingRepository();

  const result = await runOperatorCreate(argv, repo);

  expect(result).toEqual({ exitCode: 1, stdout: "", stderr: expectedStderr });
  expect(repo.createUserCalls).toEqual([]);
  expect(repo.userCount()).toBe(0);
  for (const value of argv) {
    expectNotEchoed(result, value, expectedStderr);
  }
}

/**
 * 显示名按共用姓名规则放行为纯文本（slashBackslash / protocolAndAt /
 * nonAsciiLookalikes 类别）：命令成功，名字 trim 后原样入库，输出里只有
 * id 与权限、不回显名字。
 */
async function expectAcceptedDisplayName(value: string): Promise<void> {
  const repo = new CountingRepository();

  const result = await runOperatorCreate([LOCAL_PHONE, value, "finance"], repo);

  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  const saved = await repo.getUserByPhone(E164_PHONE);
  expect(saved?.displayName).toBe(value.trim());
  expect(result.stdout).toBe(`已创建 Operator：id=${saved?.id} 权限=finance\n`);
  expectNotEchoed(result, value, "");
  expect(repo.userCount()).toBe(1);
}

describe("runOperatorCreate：成功建 Operator", () => {
  it.each(["finance", "general"] as const)(
    "权限 %s：exitCode 0，stdout 只含 user id 与权限，role / 权限 / 显示名在同一次 createUser 写入",
    async (permission) => {
      const repo = new CountingRepository();

      const result = await runOperatorCreate(
        [LOCAL_PHONE, DISPLAY_NAME, permission],
        repo,
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      const saved = await repo.getUserByPhone(E164_PHONE);
      expect(saved).toMatchObject({
        role: "operator",
        operatorPermission: permission,
        displayName: DISPLAY_NAME,
      });
      // stdout 精确到只有 id 与权限两样：手机号与显示名想混进来都过不去。
      expect(result.stdout).toBe(
        `已创建 Operator：id=${saved?.id} 权限=${permission}\n`,
      );
      // 本地号码归一化成 E.164；恰好一次 createUser、一次写完（不先建再改名）。
      expect(repo.createUserCalls).toEqual([
        {
          phone: E164_PHONE,
          role: "operator",
          operatorPermission: permission,
          displayName: DISPLAY_NAME,
        },
      ]);
      expect(repo.userCount()).toBe(1);
    },
  );

  it("成功输出不含手机号（规范化前后两种写法）与显示名", async () => {
    const repo = new CountingRepository();

    const result = await runOperatorCreate(
      [LOCAL_PHONE, DISPLAY_NAME, "finance"],
      repo,
    );

    expect(result.exitCode).toBe(0);
    const combined = result.stdout + result.stderr;
    expect(combined).not.toContain(LOCAL_PHONE);
    expect(combined).not.toContain(E164_PHONE);
    expect(combined).not.toContain(DISPLAY_NAME);
  });
});

describe("runOperatorCreate：参数个数", () => {
  it.each([
    { name: "不带参数", argv: [] },
    { name: "只有手机号", argv: [LOCAL_PHONE] },
    { name: "缺权限", argv: [LOCAL_PHONE, DISPLAY_NAME] },
    {
      name: "带多余参数",
      argv: [LOCAL_PHONE, DISPLAY_NAME, "finance", "多余"],
    },
  ])("$name：只输出用法、exitCode 1、不写任何用户", async ({ argv }) => {
    const repo = new CountingRepository();

    const result = await runOperatorCreate(argv, repo);

    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: `${OPERATOR_CREATE_USAGE}\n`,
    });
    expect(repo.createUserCalls).toEqual([]);
    expect(repo.userCount()).toBe(0);
  });
});

describe("runOperatorCreate：号码已存在（任意角色）", () => {
  it.each([
    ["worker", undefined],
    ["requester", undefined],
    ["operator", "finance"],
  ] as const)(
    "已有 %s 占用该号码：报错退出，原用户 role / 权限不变，不留新用户",
    async (existingRole, existingPermission) => {
      const repo = new CountingRepository();
      const existing = await repo.createUser({
        phone: E164_PHONE,
        role: existingRole,
        ...(existingPermission === undefined
          ? {}
          : { operatorPermission: existingPermission }),
      });
      // 占用检查要真的发生（先查后插的「查」）：删掉这个前置检查，命令
      // 会落到 createUser 的唯一约束兜底、输出碰巧相同——这条断言让它变红。
      const lookupSpy = vi.spyOn(repo, "getUserByPhone");

      const result = await runOperatorCreate(
        [LOCAL_PHONE, DISPLAY_NAME, "general"],
        repo,
      );

      expect(lookupSpy).toHaveBeenCalledExactlyOnceWith(E164_PHONE);
      expect(result).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: `${PHONE_TAKEN_MESSAGE}\n`,
      });
      // 原用户原样：role 与权限都没被改，也没建出第二个账号。
      const after = await repo.getUserByPhone(E164_PHONE);
      expect(after?.id).toBe(existing.id);
      expect(after?.role).toBe(existingRole);
      expect(after?.operatorPermission).toBe(existingPermission);
      expect(after?.displayName).toBeUndefined();
      expect(repo.userCount()).toBe(1);
      // 输入的手机号（原始与规范化写法）都不出现在输出里。
      expectNotEchoed(result, LOCAL_PHONE, PHONE_TAKEN_MESSAGE);
    },
  );
});

describe("runOperatorCreate：并发撞号与未知异常", () => {
  it("getUserByPhone 没查到但 createUser 撞唯一约束：同样报「已注册」退出", async () => {
    const repo = new PhoneTakenRepository();

    const result = await runOperatorCreate(
      [LOCAL_PHONE, DISPLAY_NAME, "finance"],
      repo,
    );

    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: `${PHONE_TAKEN_MESSAGE}\n`,
    });
    expect(await repo.getUserByPhone(E164_PHONE)).toBeUndefined();
    expectNotEchoed(result, LOCAL_PHONE, `${PHONE_TAKEN_MESSAGE}\n`);
    expectNotEchoed(result, DISPLAY_NAME, `${PHONE_TAKEN_MESSAGE}\n`);
  });

  it("createUser 抛其他异常：原样抛给调用方（不转成退出码，也不打印 message）", async () => {
    const repo = new BrokenRepository();

    await expect(
      runOperatorCreate([LOCAL_PHONE, DISPLAY_NAME, "finance"], repo),
    ).rejects.toBe(repo.failure);
  });
});

describe("runOperatorCreate：权限值不做大小写 / 空白转换", () => {
  it.each([
    { label: "大写 Finance", value: "Finance" },
    { label: "全大写 FINANCE", value: "FINANCE" },
    { label: "带前导空格 finance", value: " finance" },
    { label: "带尾随空格 finance", value: "finance " },
    { label: "内部带空格 gen eral", value: "gen eral" },
    { label: "未知值 admin", value: "admin" },
    { label: "未知值 operator", value: "operator" },
    { label: "空串", value: "" },
  ])("$label：报错退出、不写用户、输出不回显输入", async ({ value }) => {
    await expectRejectedRun(
      [LOCAL_PHONE, DISPLAY_NAME, value],
      `${INVALID_PERMISSION_MESSAGE}\n`,
    );
  });
});

describe("runOperatorCreate：显示名必填", () => {
  it.each([
    { label: "空串", value: "" },
    { label: "只有空格", value: "   " },
    { label: "只有全角空格", value: "　" },
  ])("$label：报「显示名必填」，不写用户", async ({ value }) => {
    await expectRejectedRun(
      [LOCAL_PHONE, value, "finance"],
      `${MISSING_DISPLAY_NAME_MESSAGE}\n`,
    );
  });

  it.each([
    { label: "夹控制字符 TAB", value: "王\t操作" },
    { label: "超长串（81 个字符）", value: "王".repeat(81) },
    { label: "非字符串（数字 42）", value: 42 },
  ])("$label：报「显示名不合法」，不写用户", async ({ value }) => {
    await expectRejectedRun(
      [LOCAL_PHONE, value, "finance"],
      `${INVALID_DISPLAY_NAME_MESSAGE}\n`,
    );
  });
});

// 每个类别一个 it.each：一律非零退出、stdout 为空、没调 createUser、库里没有
// 用户、输出（含手机号规范化后的写法）不回显输入。
describe("runOperatorCreate：手机号 × 恶意输入用例集", () => {
  it.each(controlChars)(
    "$label：非零退出，不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [value, DISPLAY_NAME, "finance"],
        `${INVALID_PHONE_MESSAGE}\n`,
      );
    },
  );

  it.each(slashBackslash)(
    "$label：非零退出，不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [value, DISPLAY_NAME, "finance"],
        `${INVALID_PHONE_MESSAGE}\n`,
      );
    },
  );

  it.each(protocolAndAt)(
    "$label：非零退出，不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [value, DISPLAY_NAME, "finance"],
        `${INVALID_PHONE_MESSAGE}\n`,
      );
    },
  );

  it.each(nonAsciiLookalikes)(
    "$label：非零退出，不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [value, DISPLAY_NAME, "finance"],
        `${INVALID_PHONE_MESSAGE}\n`,
      );
    },
  );

  it.each(emptyAndLong)(
    "$label：非零退出，不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [value, DISPLAY_NAME, "finance"],
        `${INVALID_PHONE_MESSAGE}\n`,
      );
    },
  );

  it.each(nonStrings)(
    "$label：非零退出、不抛错，不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [value, DISPLAY_NAME, "finance"],
        `${INVALID_PHONE_MESSAGE}\n`,
      );
    },
  );

  it.each(fullWidthDigits)(
    "$label：非零退出，不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [value, DISPLAY_NAME, "finance"],
        `${INVALID_PHONE_MESSAGE}\n`,
      );
    },
  );

  // +640… 写法拒绝（#1730）：新西兰号码的国际格式里 +64 后不会出现 0，
  // 放行会和 0… 写法注册出两个账号；00… 前缀换算后同样落在 +640…。
  it.each([
    {
      label: "+64 后紧跟本地号码的前导 0（+640210000009）",
      value: "+640210000009",
    },
    { label: "+64 与 0 之间夹空格（+64 0210000009）", value: "+64 0210000009" },
    {
      label: "00 国际前缀换算后落在 +640（00210000009）",
      value: "00210000009",
    },
  ])("$label：报「手机号不合法」，不写用户", async ({ value }) => {
    await expectRejectedRun(
      [value, DISPLAY_NAME, "finance"],
      `${INVALID_PHONE_MESSAGE}\n`,
    );
  });
});

describe("runOperatorCreate：显示名 × 恶意输入用例集", () => {
  // 显示名走共用的 parseDisplayName（ADR 0013）：斜杠、@、全角近形字符
  // 作为纯文本放行——姓名只做转义后的文本展示，不当链接 / 路径用，且
  // updateUserDisplayName 是同一条规则，建号时单独挡也挡不住之后改名。
  // 见本票的 sandcastle:decided 评论。
  it.each(slashBackslash)(
    "$label：按共用姓名规则放行为纯文本，建号成功且名字不进输出",
    async ({ value }) => {
      await expectAcceptedDisplayName(value);
    },
  );

  it.each(protocolAndAt)(
    "$label：按共用姓名规则放行为纯文本，建号成功且名字不进输出",
    async ({ value }) => {
      await expectAcceptedDisplayName(value);
    },
  );

  it.each(nonAsciiLookalikes)(
    "$label：按共用姓名规则放行为纯文本，建号成功且名字不进输出",
    async ({ value }) => {
      await expectAcceptedDisplayName(value);
    },
  );

  it.each(invisibleAndBidi)(
    "$label：拒（含不可见字符），不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [LOCAL_PHONE, value, "finance"],
        `${INVALID_DISPLAY_NAME_MESSAGE}\n`,
      );
    },
  );

  it.each(invisibleFormatting)(
    "$label：拒（含不可见字符），不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [LOCAL_PHONE, value, "finance"],
        `${INVALID_DISPLAY_NAME_MESSAGE}\n`,
      );
    },
  );

  // 控制字符（C0 与 DEL）、非字符串一律拒；空串与只有空白报「必填」。
  it.each(controlChars)(
    "$label：拒（含不可见字符），不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [LOCAL_PHONE, value, "finance"],
        `${INVALID_DISPLAY_NAME_MESSAGE}\n`,
      );
    },
  );

  it.each(nonStrings)(
    "$label：非零退出、不抛错，不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [LOCAL_PHONE, value, "finance"],
        `${INVALID_DISPLAY_NAME_MESSAGE}\n`,
      );
    },
  );

  it.each(emptyAndLong)(
    "$label：非零退出，不留用户，输出不回显",
    async ({ label, value }) => {
      // 空串走必填文案；「只有空白」夹着 TAB，parseDisplayName 在 trim 前先查
      // 控制字符，走不合法；超长串同样走不合法。
      const expected =
        label === "空串"
          ? `${MISSING_DISPLAY_NAME_MESSAGE}\n`
          : `${INVALID_DISPLAY_NAME_MESSAGE}\n`;
      await expectRejectedRun([LOCAL_PHONE, value, "finance"], expected);
    },
  );
});

describe("runOperatorCreate：权限 × 恶意输入用例集", () => {
  it.each(controlChars)(
    "$label：非零退出，不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [LOCAL_PHONE, DISPLAY_NAME, value],
        `${INVALID_PERMISSION_MESSAGE}\n`,
      );
    },
  );

  it.each(slashBackslash)(
    "$label：非零退出，不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [LOCAL_PHONE, DISPLAY_NAME, value],
        `${INVALID_PERMISSION_MESSAGE}\n`,
      );
    },
  );

  it.each(protocolAndAt)(
    "$label：非零退出，不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [LOCAL_PHONE, DISPLAY_NAME, value],
        `${INVALID_PERMISSION_MESSAGE}\n`,
      );
    },
  );

  it.each(nonAsciiLookalikes)(
    "$label：非零退出，不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [LOCAL_PHONE, DISPLAY_NAME, value],
        `${INVALID_PERMISSION_MESSAGE}\n`,
      );
    },
  );

  it.each(emptyAndLong)(
    "$label：非零退出，不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [LOCAL_PHONE, DISPLAY_NAME, value],
        `${INVALID_PERMISSION_MESSAGE}\n`,
      );
    },
  );

  it.each(nonStrings)(
    "$label：非零退出、不抛错，不留用户，输出不回显",
    async ({ value }) => {
      await expectRejectedRun(
        [LOCAL_PHONE, DISPLAY_NAME, value],
        `${INVALID_PERMISSION_MESSAGE}\n`,
      );
    },
  );
});

// 票面要求：非字符串类别包含「只有一个合法值的数组」——数组里包着合法值也
// 不能被当成字符串放行（String(["finance"]) === "finance"）。
describe("runOperatorCreate：只有一个合法值的数组", () => {
  it.each([
    {
      label: "手机号",
      argv: [[LOCAL_PHONE], DISPLAY_NAME, "finance"],
      message: INVALID_PHONE_MESSAGE,
    },
    {
      label: "显示名",
      argv: [LOCAL_PHONE, [DISPLAY_NAME], "finance"],
      message: INVALID_DISPLAY_NAME_MESSAGE,
    },
    {
      label: "权限",
      argv: [LOCAL_PHONE, DISPLAY_NAME, ["finance"]],
      message: INVALID_PERMISSION_MESSAGE,
    },
  ])("$label 传成数组：非零退出，不留用户", async ({ argv, message }) => {
    await expectRejectedRun(argv, `${message}\n`);
  });
});
