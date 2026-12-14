// 种子账号手机号的环境变量覆盖（#1455）：applySeedPhoneOverrides 的纯函数
// 契约——SEED_PHONE_<账号> 没配、空串、只有空白时用原号码；配了合法号码
// 就写成 normalizePhone 之后的 E.164；调用前后 ACCOUNTS 与入参都不变；
// 不合法、覆盖后重复时抛错，错误信息只写变量名（或账号 id）。
// 号码一律用 021 000 000x 这类虚构号码（真实号码只写在本地 .env，不进仓库）。
import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

import { ACCOUNTS, type SeedAccount } from "./seed";
import {
  applySeedPhoneOverrides,
  readSeedPhoneOverride,
  seedPhoneEnvVar,
} from "./seed-phone-overrides";

// ACCOUNTS 的原值（虚构号码，浏览器验收和 e2e 都靠它登录）：每次调用覆盖
// 函数后都要深等于它——覆盖只对返回值生效，不能改 ACCOUNTS 本身。
const ORIGINAL_ACCOUNTS: readonly SeedAccount[] = [
  { id: "requester-1", phone: "+64210000001", role: "requester" },
  { id: "worker-1", phone: "+64210000002", role: "worker" },
  { id: "worker-2", phone: "+64210000003", role: "worker" },
  {
    id: "operator-1",
    phone: "+64210000004",
    role: "operator",
    operatorPermission: "finance",
  },
  {
    id: "operator-2",
    phone: "+64210000005",
    role: "operator",
    operatorPermission: "general",
  },
];
const ORIGINAL_PHONES = ORIGINAL_ACCOUNTS.map((account) => account.phone);

/** 取覆盖后的账号列表里每个账号的号码，按传入顺序。 */
function phonesOf(accounts: readonly SeedAccount[]): (string | undefined)[] {
  return accounts.map((account) => account.phone);
}

describe("seedPhoneEnvVar", () => {
  it("账号 id 转大写、- 换成 _：worker-1 → SEED_PHONE_WORKER_1", () => {
    expect(seedPhoneEnvVar("worker-1")).toBe("SEED_PHONE_WORKER_1");
  });

  it("ACCOUNTS 里的每个账号都有自己的变量名", () => {
    expect(ACCOUNTS.map((account) => seedPhoneEnvVar(account.id))).toEqual([
      "SEED_PHONE_REQUESTER_1",
      "SEED_PHONE_WORKER_1",
      "SEED_PHONE_WORKER_2",
      "SEED_PHONE_OPERATOR_1",
      "SEED_PHONE_OPERATOR_2",
    ]);
  });
});

describe("readSeedPhoneOverride", () => {
  it("没配、空串、只有空白都算没覆盖，返回 undefined", () => {
    const cases: (string | undefined)[] = [undefined, "", " ", " \t ", "\t"];
    for (const value of cases) {
      expect(readSeedPhoneOverride({ SEED_PHONE_WORKER_1: value }, "worker-1"), String(value)).toBeUndefined();
    }
  });

  it("配了就原样返回（规范化交给 applySeedPhoneOverrides）", () => {
    expect(readSeedPhoneOverride({ SEED_PHONE_WORKER_1: " 021 000 0009 " }, "worker-1")).toBe(
      " 021 000 0009 ",
    );
  });

  it("只认这个账号自己的变量名，别的账号的变量不影响它", () => {
    expect(readSeedPhoneOverride({ SEED_PHONE_WORKER_2: "0210000009" }, "worker-1")).toBeUndefined();
  });
});

describe("applySeedPhoneOverrides：没配就用原号码", () => {
  it("一个 SEED_PHONE_* 都没配：五个账号都是原来的虚构号码", () => {
    expect(phonesOf(applySeedPhoneOverrides(ACCOUNTS, {}))).toEqual(ORIGINAL_PHONES);
  });

  // 验收第 1 条：空串、只有空白都算没配。用例取共用用例集 emptyAndLong 里
  // 的这两条；超长串不在此列（要报错），见「不合法」那组。
  const blankCases = emptyAndLong.filter(({ value }) => value.trim() === "");

  it("用例集的拆分符合预期：emptyAndLong 里恰好两条是空串 / 只有空白", () => {
    expect(blankCases.map(({ label }) => label)).toEqual(["空串", "只有空白"]);
  });

  it.each(blankCases)("SEED_PHONE_WORKER_1=$label：用原号码", ({ value }) => {
    expect(phonesOf(applySeedPhoneOverrides(ACCOUNTS, { SEED_PHONE_WORKER_1: value }))).toEqual(
      ORIGINAL_PHONES,
    );
  });

  it.each([
    { label: "只有 TAB", value: "\t" },
    { label: "只有换行", value: "\n" },
    { label: "只有不换行空格 U+00A0", value: "\u00A0" },
  ])("只有空白的其他写法（$label）同样算没配", ({ value }) => {
    expect(phonesOf(applySeedPhoneOverrides(ACCOUNTS, { SEED_PHONE_OPERATOR_1: value }))).toEqual(
      ORIGINAL_PHONES,
    );
  });

  it("和种子账号对不上的 SEED_PHONE_*（比如拼错的变量名）不读也不报错", () => {
    const env = {
      SEED_PHONE_WORKER_9: "not-a-phone",
      SEED_PHONE_REQUESTER: "not-a-phone",
      SEED_PHONE_OPERATOR: "not-a-phone",
    };

    expect(phonesOf(applySeedPhoneOverrides(ACCOUNTS, env))).toEqual(ORIGINAL_PHONES);
  });
});

describe("applySeedPhoneOverrides：合法覆盖写成 E.164", () => {
  it.each([
    { label: "本地写法，不带空格", value: "0210000009" },
    { label: "本地写法，带空格", value: "021 000 0009" },
    { label: "E.164 写法", value: "+64210000009" },
  ])("SEED_PHONE_WORKER_1=$label：写成 +64210000009，其余账号不变", ({ value }) => {
    const accounts = applySeedPhoneOverrides(ACCOUNTS, { SEED_PHONE_WORKER_1: value });

    expect(phonesOf(accounts)).toEqual([
      "+64210000001",
      "+64210000009",
      "+64210000003",
      "+64210000004",
      "+64210000005",
    ]);
  });

  it("五个账号可以各自覆盖；角色和 Operator 权限原样带回", () => {
    const accounts = applySeedPhoneOverrides(ACCOUNTS, {
      SEED_PHONE_REQUESTER_1: "021 000 0006",
      SEED_PHONE_WORKER_1: "021 000 0007",
      SEED_PHONE_WORKER_2: "021 000 0008",
      SEED_PHONE_OPERATOR_1: "021 000 0009",
      SEED_PHONE_OPERATOR_2: "+64210000010",
    });

    expect(accounts).toEqual([
      { id: "requester-1", phone: "+64210000006", role: "requester" },
      { id: "worker-1", phone: "+64210000007", role: "worker" },
      { id: "worker-2", phone: "+64210000008", role: "worker" },
      {
        id: "operator-1",
        phone: "+64210000009",
        role: "operator",
        operatorPermission: "finance",
      },
      {
        id: "operator-2",
        phone: "+64210000010",
        role: "operator",
        operatorPermission: "general",
      },
    ]);
  });
});

describe("applySeedPhoneOverrides：调用前后数据不变", () => {
  const env = {
    SEED_PHONE_WORKER_1: "021 000 0009",
    SEED_PHONE_OPERATOR_2: "021 000 0007",
  };

  it("调用后 ACCOUNTS 深等于原值；返回的是新数组，被覆盖的账号是新对象", () => {
    const accounts = applySeedPhoneOverrides(ACCOUNTS, env);

    expect(ACCOUNTS).toEqual(ORIGINAL_ACCOUNTS);
    expect(accounts).not.toBe(ACCOUNTS);
    expect(accounts).toHaveLength(ACCOUNTS.length);
    expect(accounts[1]).not.toBe(ACCOUNTS[1]);
    expect(accounts[4]).not.toBe(ACCOUNTS[4]);
    // 没被覆盖的账号号码也没被改写。
    expect(phonesOf(accounts)).toEqual([
      "+64210000001",
      "+64210000009",
      "+64210000003",
      "+64210000004",
      "+64210000007",
    ]);
  });

  it("入参数组不被修改：冻结的副本传进去也不报错，调用后仍等于原值", () => {
    const copy: SeedAccount[] = ORIGINAL_ACCOUNTS.map((account) => ({ ...account }));
    Object.freeze(copy);
    for (const account of copy) {
      Object.freeze(account);
    }

    applySeedPhoneOverrides(copy, env);

    expect(copy).toEqual(ORIGINAL_ACCOUNTS);
  });
});

// ---- 验收标准 2：不合法、覆盖后重复时报错，错误信息不回显号码 ----

/** 报错的完整文案里跟在变量名（或「A 与 B」）后面的固定部分。 */
const INVALID_SUFFIX =
  "不是合法的手机号：只认 0 开头的本地号码或 + 开头的 E.164 号码，改好或删掉这个变量再跑";
const DUPLICATE_SUFFIX = "是同一个号码：每个种子账号要各用一个号码";

/** 跑一次覆盖，返回抛出的错误；没抛错（或抛的不是 Error）就让用例失败。 */
function thrownBy(env: Record<string, string | undefined>): Error {
  try {
    applySeedPhoneOverrides(ACCOUNTS, env);
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
    throw new Error(`抛出的不是 Error：${String(error)}`);
  }
  throw new Error("应当报错，却没有");
}

/** 断言「不合法」的报错：完整文案只含变量名，不含填进去的任何一个写法。 */
function expectInvalid(error: Error, varName: string, ...values: string[]) {
  expect(error.message).toBe(`${varName} ${INVALID_SUFFIX}`);
  for (const value of values) {
    expect(error.message, `错误信息不含 ${JSON.stringify(value)}`).not.toContain(value);
  }
}

describe("applySeedPhoneOverrides：不合法时报错，不回显号码", () => {
  it.each(ACCOUNTS)("只给 $id 配了不合法的值：报错点名它的变量名", (account) => {
    const varName = seedPhoneEnvVar(account.id);

    expectInvalid(thrownBy({ [varName]: "0210000" }), varName, "0210000");
  });

  // 手滑写错的最常见形态：位数不对、少了 0、混进字母。
  it.each([
    { label: "字母 abc", value: "abc" },
    { label: "位数不够 12345", value: "12345" },
    { label: "本地号码只有 7 位 0210000", value: "0210000" },
    { label: "不以 0 开头 211234567", value: "211234567" },
    { label: "只有国家码 +64", value: "+64" },
    { label: "号码后面多一个字母 0210000009a", value: "0210000009a" },
  ])("不合法的输入（$label）：报错，错误信息不含输入值", ({ value }) => {
    expectInvalid(thrownBy({ SEED_PHONE_WORKER_1: value }), "SEED_PHONE_WORKER_1", value);
  });

  // 控制字符类分两组。只有 TAB / LF / CR / VT / FF 的值算「只有空白」，按
  // 验收第 1 条回落到原号码——用例集 emptyAndLong 的「只有空白」就是 " \t "，
  // 即 TAB 属于空白，单独一个 TAB 没有理由不算；回落的也是安全的原号码。
  // 其余（NUL、DEL，以及夹在路径或合法号码中间的控制字符）一律报错。
  const whitespaceOnly = controlChars.filter(({ value }) => value.trim() === "");
  const rejectedControls = controlChars.filter(({ value }) => value.trim() !== "");

  it("控制字符用例集的拆分符合预期：5 条只有空白，其余都报错", () => {
    expect(whitespaceOnly.map(({ label }) => label)).toEqual([
      "TAB（单独）",
      "LF（单独）",
      "CR（单独）",
      "VT（单独）",
      "FF（单独）",
    ]);
    expect(rejectedControls).toHaveLength(controlChars.length - whitespaceOnly.length);
    expect(rejectedControls.length).toBeGreaterThan(0);
  });

  it.each(whitespaceOnly)("$label：只有空白，回落到原号码", ({ value }) => {
    expect(
      phonesOf(applySeedPhoneOverrides(ACCOUNTS, { SEED_PHONE_WORKER_1: value })),
    ).toEqual(ORIGINAL_PHONES);
  });

  it.each(rejectedControls)("$label：报错，错误信息不含输入值", ({ value }) => {
    expectInvalid(thrownBy({ SEED_PHONE_WORKER_1: value }), "SEED_PHONE_WORKER_1", value);
  });

  it.each(slashBackslash)("$label：报错，错误信息不含输入值", ({ value }) => {
    expectInvalid(thrownBy({ SEED_PHONE_WORKER_1: value }), "SEED_PHONE_WORKER_1", value);
  });

  it.each(protocolAndAt)("$label：报错，错误信息不含输入值", ({ value }) => {
    expectInvalid(thrownBy({ SEED_PHONE_WORKER_1: value }), "SEED_PHONE_WORKER_1", value);
  });

  it.each(nonAsciiLookalikes)("$label：报错，错误信息不含输入值", ({ value }) => {
    expectInvalid(thrownBy({ SEED_PHONE_WORKER_1: value }), "SEED_PHONE_WORKER_1", value);
  });

  // 票面点名「全角数字等」：肉眼像号码、但不是 ASCII 数字，normalizePhone 不认。
  it.each(fullWidthDigits)("$label：报错，错误信息不含输入值", ({ value }) => {
    expectInvalid(thrownBy({ SEED_PHONE_WORKER_1: value }), "SEED_PHONE_WORKER_1", value);
  });

  // emptyAndLong 里除空串、只有空白之外的那条（超长串）。
  const tooLong = emptyAndLong.filter(({ value }) => value.trim() !== "");

  it("超长串用例恰好一条：emptyAndLong 里除空串、只有空白之外的都报错", () => {
    expect(tooLong.map(({ label }) => label)).toEqual(["超长串（10k 字符）"]);
  });

  it.each(tooLong)("$label：报错，错误信息不含输入值", ({ value }) => {
    expectInvalid(thrownBy({ SEED_PHONE_WORKER_1: value }), "SEED_PHONE_WORKER_1", value);
  });

  it("恶意输入夹在合法号码两头也不行：报错，错误信息不含输入值", () => {
    // 去掉首尾 TAB / 反斜杠再校验的实现会放行这两条，写进库的号码带着杂质。
    const values = ["\t0210000009", "0210000009\\", "/+64210000009", "0210000009\u0000"];
    for (const value of values) {
      expectInvalid(thrownBy({ SEED_PHONE_WORKER_1: value }), "SEED_PHONE_WORKER_1", value);
    }
  });
});

describe("applySeedPhoneOverrides：覆盖后号码重复也报错", () => {
  /** 一个号码的两种写法，规范化后都是 +64210000009。 */
  const SAME_NUMBER = ["021 000 0009", "+64210000009"];

  it("两个账号覆盖成同一个号码（写法不同）：报错点名两个变量，不含号码", () => {
    const error = thrownBy({
      SEED_PHONE_WORKER_1: SAME_NUMBER[0],
      SEED_PHONE_WORKER_2: SAME_NUMBER[1],
    });

    expect(error.message).toBe(
      `SEED_PHONE_WORKER_1 与 SEED_PHONE_WORKER_2 ${DUPLICATE_SUFFIX}`,
    );
    for (const value of [...SAME_NUMBER, "0210000009"]) {
      expect(error.message).not.toContain(value);
    }
  });

  it("覆盖成别的账号的原号码（那个账号没被覆盖）：报错点名变量和账号 id，不含号码", () => {
    const error = thrownBy({ SEED_PHONE_WORKER_1: "021 000 0003" });

    expect(error.message).toBe(
      `SEED_PHONE_WORKER_1 与 账号 worker-2 的原号码 ${DUPLICATE_SUFFIX}`,
    );
    expect(error.message).not.toContain("021 000 0003");
    expect(error.message).not.toContain("+64210000003");
  });

  it("排在后面的账号覆盖成前面账号的原号码：同样报错", () => {
    const error = thrownBy({ SEED_PHONE_OPERATOR_2: "021 000 0001" });

    expect(error.message).toBe(
      `账号 requester-1 的原号码 与 SEED_PHONE_OPERATOR_2 ${DUPLICATE_SUFFIX}`,
    );
  });

  it("三个账号覆盖成同一个号码：报第一对", () => {
    const error = thrownBy({
      SEED_PHONE_WORKER_1: "0210000009",
      SEED_PHONE_WORKER_2: SAME_NUMBER[0],
      SEED_PHONE_OPERATOR_1: SAME_NUMBER[1],
    });

    expect(error.message).toBe(
      `SEED_PHONE_WORKER_1 与 SEED_PHONE_WORKER_2 ${DUPLICATE_SUFFIX}`,
    );
  });

  it("覆盖成本账号自己的原号码不算重复", () => {
    expect(
      phonesOf(applySeedPhoneOverrides(ACCOUNTS, { SEED_PHONE_WORKER_1: "021 000 0002" })),
    ).toEqual(ORIGINAL_PHONES);
  });

  it("报错时同样不动 ACCOUNTS", () => {
    thrownBy({ SEED_PHONE_WORKER_1: SAME_NUMBER[0], SEED_PHONE_WORKER_2: SAME_NUMBER[1] });
    thrownBy({ SEED_PHONE_WORKER_1: "abc" });

    expect(ACCOUNTS).toEqual(ORIGINAL_ACCOUNTS);
  });
});
