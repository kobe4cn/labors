// 共用恶意输入用例集（#119）对 5 个不可信输入校验函数的接线验证：
// 每个函数一个 describe、每个类别一个 it.each，断言「回落到安全值或
// 校验失败」，不抛未处理异常、不原样放行。session.server 会连带 import
// repository.server，这里照 app/auth/session.server.test.ts 的写法先
// mock 再动态 import，避免真去连 PostgreSQL。
import { beforeEach, describe, expect, it, vi } from "vitest";

import { normalizePhone } from "../auth/otp";
import {
  AdditionalBonusInputError,
  isAdditionalBonusInputError,
  MAX_ADDITIONAL_BONUS_CENTS,
  MAX_ADDITIONAL_BONUS_IDEMPOTENCY_KEY_LENGTH,
  parseAdditionalBonusAmount,
  parseAdditionalBonusIdempotencyKey,
  validateAdditionalBonusReason,
} from "../core/additional-bonus";
import { EQUIPMENT_IDS, isEquipmentId } from "../core/equipment";
import { FakePaymentGateway, InMemoryRepository } from "../core/fakes";
import {
  parseDisplayName,
  type ParsedDisplayName,
} from "../core/display-name";
import {
  isPlausibleId,
  isPlausibleSetupIntentId,
  isPlausibleUserId,
  isValidOrgId,
} from "../core/ids";
import {
  MAX_BANK_REFERENCE_LENGTH,
  PayoutResultInputError,
  isPayoutResultInputError,
  parseBankReference,
  parsePayoutFailureReason,
} from "../core/payout-result";
import {
  isValidGstNumber,
  isValidNzbn,
  isValidOrganizationName,
} from "../core/organization";
import { resolveLang } from "../i18n";
import { isInQuietHours } from "../core/quiet-hours";
import { parseExpiryDate } from "../operator/credential-review-form";
import { parseWorkerSearch } from "../operator/worker-search";
import {
  parseClaimView,
  supportedLang,
} from "../operator/warranty-claims";
import { isValidPhotoRef } from "../photos/photo-ref";
import {
  bankEchoValue,
  parseBankAccountName,
  parseNzBankAccount,
  MAX_BANK_INPUT_ECHO_LENGTH,
} from "../worker/bank-account";
import { isBankAccountCiphertextShape } from "../worker/bank-account-ciphertext";
import { isRegisteredNzBankBranch } from "../worker/nz-bank-branches";
import {
  parseIdentityDocumentType,
  parseIdentityExpiresOn,
  parsePassportCountry,
  parseWorkRightsType,
} from "../worker/identity-form";
import { parseFreeText, parseStrictText } from "../form-text";
import {
  DisputeVerdictError,
  parseBadFaithReason,
} from "../core/dispute";
import {
  GuaranteeAmountError,
  parseGuaranteeAmount,
} from "../core/warranty-claim";
import {
  isRatingRejectedError,
  parseRatingScore,
  RatingRejectedError,
} from "../core/rating";
import { csvField } from "../operator/payout-file";
import { parseUnavailableDate } from "../worker/unavailable-dates";
import { assertWorkerSearchQuery } from "../core/ports";
import { escapeLikePattern } from "../db/like-pattern";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  invisibleFormatting,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "./malicious-inputs";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

async function loadSessionServer() {
  vi.resetModules();
  return await import("../auth/session.server");
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
});

describe("safeRedirectTo × 恶意输入用例集", () => {
  it.each(allMaliciousStrings)("$label：一律回落 /", async ({ value }) => {
    const { safeRedirectTo } = await loadSessionServer();
    expect(safeRedirectTo(value)).toBe("/");
  });

  it.each(nonStrings)("$label：一律回落 /", async ({ value }) => {
    const { safeRedirectTo } = await loadSessionServer();
    expect(safeRedirectTo(value)).toBe("/");
  });
});

describe("pageLocationFor × 恶意输入用例集", () => {
  // #270：requireUser 里 `new URL(request.url)` 之后才轮到 pageLocationFor，
  // 它只剥 .data 后缀与单次请求参数、透传 URL 解析出的 pathname（如
  // /@evil），安全仍由 safeRedirectTo 把关。把用例当 request.url 解析
  // （当不成 URL 的根本进不了 requireUser），输出再过 safeRedirectTo 必须
  // 仍是 / 或站内相对路径——剥后缀逻辑不能把外站地址漏出来。
  function isSiteRelativePath(value: string): boolean {
    return (
      value.startsWith("/") &&
      !value.startsWith("//") &&
      !value.includes("\\") &&
      !value.includes("@")
    );
  }

  it.each(allMaliciousStrings)(
    "$label：输出再过 safeRedirectTo 后仍是 / 或站内路径",
    async ({ value }) => {
      const { pageLocationFor, safeRedirectTo } = await loadSessionServer();
      let location: string;
      try {
        location = pageLocationFor(new URL(value, "https://x.invalid"));
      } catch {
        // 当不成 URL 的串构造 Request 时就抛，进不了 requireUser。
        return;
      }
      const safe = safeRedirectTo(location);
      expect(safe === "/" || isSiteRelativePath(safe)).toBe(true);
    },
  );

  // 非字符串当不成 request.url（requireUser 读的是 Request.url，恒为
  // string）：URL 构造函数会把它们强转成字符串，这里断言强转后输出同样
  // 出不了站。
  it.each(nonStrings)(
    "$label：强转后当 request.url，输出再过 safeRedirectTo 后仍是 / 或站内路径",
    async ({ value }) => {
      const { pageLocationFor, safeRedirectTo } = await loadSessionServer();
      const location = pageLocationFor(
        new URL(String(value), "https://x.invalid"),
      );
      const safe = safeRedirectTo(location);
      expect(safe === "/" || isSiteRelativePath(safe)).toBe(true);
    },
  );
});

describe("resolveLang × 恶意输入用例集", () => {
  it.each(allMaliciousStrings)("$label：一律回落 en", ({ value }) => {
    expect(resolveLang(value)).toBe("en");
  });

  it.each(nonStrings)("$label：一律回落 en", ({ value }) => {
    expect(resolveLang(value)).toBe("en");
  });
});

describe("isValidPhotoRef × 恶意输入用例集", () => {
  it.each(allMaliciousStrings)("$label：一律返回 false", ({ value }) => {
    expect(isValidPhotoRef(value)).toBe(false);
  });

  // RegExp.test 会把 [uuid] 强转成字符串、对 Symbol 抛 TypeError，
  // 必须先过 typeof 关卡再跑正则。
  it.each(nonStrings)("$label：一律返回 false，不抛错", ({ value }) => {
    expect(isValidPhotoRef(value)).toBe(false);
  });
});

describe("isBankAccountCiphertextShape × 恶意输入用例集", () => {
  // 银行账号密文形状（#2531）：core 的 missingCiphertextOf 靠它挡明文，
  // 每个 base64 段的长度与字符集都写死在正则里，恶意输入一律 false。
  it.each(allMaliciousStrings)("$label：一律返回 false", ({ value }) => {
    expect(isBankAccountCiphertextShape(value)).toBe(false);
  });

  it.each(nonStrings)("$label：一律返回 false，不抛错", ({ value }) => {
    expect(isBankAccountCiphertextShape(value)).toBe(false);
  });
});

describe("isValidNzbn × 恶意输入用例集", () => {
  // 全角数字是数字近形字符：正则只认 ASCII 数字，必须先挡非 ASCII。
  it.each([...allMaliciousStrings, ...fullWidthDigits])("$label：一律返回 false", ({ value }) => {
    expect(isValidNzbn(value)).toBe(false);
  });

  it.each(nonStrings)("$label：一律返回 false，不抛错", ({ value }) => {
    expect(isValidNzbn(value)).toBe(false);
  });
});

describe("isValidGstNumber × 恶意输入用例集", () => {
  it.each([...allMaliciousStrings, ...fullWidthDigits])("$label：一律返回 false", ({ value }) => {
    expect(isValidGstNumber(value)).toBe(false);
  });

  it.each(nonStrings)("$label：一律返回 false，不抛错", ({ value }) => {
    expect(isValidGstNumber(value)).toBe(false);
  });
});

describe("isValidOrganizationName × 恶意输入用例集", () => {
  it.each(controlChars)("$label：一律返回 false", ({ value }) => {
    expect(isValidOrganizationName(value)).toBe(false);
  });

  it.each(emptyAndLong)("$label：一律返回 false", ({ value }) => {
    expect(isValidOrganizationName(value)).toBe(false);
  });

  // #249：名称必须拒 C0 / DEL 之外肉眼审查会漏的字符；U+FEFF 会被
  // trim 当空白去掉，所以用例集里有一条放在名称开头（"\uFEFFAcme"）。
  it.each(invisibleAndBidi)("$label：一律返回 false", ({ value }) => {
    expect(isValidOrganizationName(value)).toBe(false);
  });

  // #310：名称对不可见格式字符与零宽连接符一律拒绝，没有「夹在中间」
  // 例外（发布表单才有），名称不放行任何零宽 / 双向字符。
  it.each(invisibleFormatting)("$label：一律返回 false", ({ value }) => {
    expect(isValidOrganizationName(value)).toBe(false);
  });

  // 防正则写错误伤：字母 u 与成对代理字符（🥝）的正常名称照常放行。
  it("含字母 u 和成对代理字符（🥝）的正常名称放行", () => {
    expect(isValidOrganizationName("Juicy \u{1F95D} fruit Ltd")).toBe(true);
  });

  it.each(nonStrings)("$label：一律返回 false，不抛错", ({ value }) => {
    expect(isValidOrganizationName(value)).toBe(false);
  });
});

describe("parseDisplayName × 恶意输入用例集", () => {
  // 账号姓名（#1029，ADR 0013）：字符规则与 Organization 名称同一套
  // （不可见 / 控制字符在 trim 之前的原串上查），差别只在空串是合法
  // 的清空（返回 { value: null }；不含控制字符的纯空白按非法处理报
  // blank，#3696，不当成清空）。
  it.each(controlChars)("$label：一律 error: invalidCharacters", ({ value }) => {
    expect(parseDisplayName(value)).toEqual({ error: "invalidCharacters" });
  });

  it.each(invisibleAndBidi)("$label：一律 error: invalidCharacters", ({ value }) => {
    expect(parseDisplayName(value)).toEqual({ error: "invalidCharacters" });
  });

  // 与 Organization 名称一致：软连字符、不可见算符、谚文填充、行 /
  // 段分隔符、位置非法的零宽连接符一律拒绝（夹在中间也不放行）。
  it.each(invisibleFormatting)("$label：一律 error: invalidCharacters", ({ value }) => {
    expect(parseDisplayName(value)).toEqual({ error: "invalidCharacters" });
  });

  // 防正则写错误伤（tag 片段用代理对拼，写错会误伤正常文字）：含字母
  // u 与成对代理字符（🥝）的正常姓名照常放行。
  it("含字母 u 和成对代理字符（🥝）的正常姓名放行", () => {
    expect(parseDisplayName("Juicy \u{1F95D} fruit")).toEqual({
      value: "Juicy \u{1F95D} fruit",
    });
  });

  it.each(nonStrings)("$label：一律 error: invalid，不抛错", ({ value }) => {
    expect(parseDisplayName(value)).toEqual({ error: "invalid" });
  });

  // emptyAndLong 每条按 label 写死预期；新增用例而没在这里写预期时测试
  // 直接失败，不会被悄悄漏掉。
  const emptyAndLongExpected: Record<string, ParsedDisplayName> = {
    // 清空语义：空串 → { value: null }。
    空串: { value: null },
    // decided 评论选项 A：共用用例集的「只有空白」是 " \t "，TAB 属于
    // NAME_INVISIBLE，在 trim 之前就被拦下（与 Credential 类型名称的
    // validateName 同一顺序），所以是 invalidCharacters 而不是清空。
    只有空白: { error: "invalidCharacters" },
    "超长串（10k 字符）": { error: "tooLong" },
  };

  it.each(emptyAndLong)("$label：按 label 写死的预期", ({ label, value }) => {
    const expected = emptyAndLongExpected[label];
    expect(expected).toBeDefined();
    expect(parseDisplayName(value)).toEqual(expected);
  });

  it("不含控制字符的纯空格：报 blank，不再当成清空（#3696）", () => {
    expect(parseDisplayName("   ")).toEqual({ error: "blank" });
  });

  // 姓名是纯文本展示（React 转义后的文本，不当链接、路径或跳转地址
  // 用）：斜杠、反斜杠、协议与 @、全角近形字符一律作为文本放行，
  // 值等于 trim 后的输入（与 Organization 名称的规则一致）。
  it.each([...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
    "$label：作为纯文本放行",
    ({ value }) => {
      expect(parseDisplayName(value)).toEqual({ value: value.trim() });
    },
  );
});

describe("parseWorkerSearch × 恶意输入用例集", () => {
  // 运营 Workers 列表的 ?q=（#3805，#3736 拆 2/3）：非法值一律回落
  // null（= 不筛选，路由改调 listWorkersWithBan），不抛错——路由不会
  // 因此 500。控制字符在 trim 之前的原串上查（同 parseDisplayName）。
  it.each(controlChars)("$label：一律回落 null", ({ value }) => {
    expect(parseWorkerSearch(value)).toBeNull();
  });

  // 每条按 label 写死预期：新增用例而没在这里写预期时测试直接失败，不会
  // 被悄悄漏掉。
  const emptyAndLongExpected: Record<string, null> = {
    空串: null,
    // " \t " 含 TAB，在 trim 之前就被拦下；就算去掉 TAB，trim 之后也是空串。
    只有空白: null,
    "超长串（10k 字符）": null,
  };

  it.each(emptyAndLong)("$label：回落 null（不筛选）", ({ label, value }) => {
    const expected = emptyAndLongExpected[label];
    expect(expected).toBeDefined();
    expect(parseWorkerSearch(value)).toBe(expected);
  });

  it.each(nonStrings)("nonStrings $label：回落 null，不抛错", ({ value }) => {
    expect(parseWorkerSearch(value)).toBeNull();
  });

  // 搜索词只用来匹配显示名与手机号后缀（不当路径或链接用）：斜杠、
  // 反斜杠、协议与 @、非 ASCII 近形字符都是普通的字面量搜索词，值等于
  // trim 后的输入。
  it.each([...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
    "$label：作为字面量搜索词放行",
    ({ value }) => {
      expect(parseWorkerSearch(value)).toBe(value.trim());
    },
  );

  it("合法输入：trim 之后返回", () => {
    expect(parseWorkerSearch("  Aroha Ngata  ")).toBe("Aroha Ngata");
  });
});

describe("assertWorkerSearchQuery × 恶意输入用例集", () => {
  // searchWorkersWithBan 的搜索词（#3805）：仓库边界上的最后一道校验，
  // InMemory 与 PostgreSQL 两个实现查库之前都先过它——含 NUL 的串到不了
  // PostgreSQL（会冒成 500）。路由侧先过 parseWorkerSearch，被它回落成
  // null（不筛选）的取值根本不会走到这里。
  it.each(controlChars)("$label：一律抛 RangeError", ({ value }) => {
    expect(() => assertWorkerSearchQuery(value)).toThrow(RangeError);
  });

  it.each(emptyAndLong)("$label：一律抛 RangeError", ({ value }) => {
    expect(() => assertWorkerSearchQuery(value)).toThrow(RangeError);
  });

  // 先过 typeof 关卡再做字符串运算：Symbol 隐式转字符串会抛 TypeError。
  it.each(nonStrings)("nonStrings $label：一律抛 RangeError，不抛 TypeError", ({ value }) => {
    expect(() => assertWorkerSearchQuery(value as string)).toThrow(RangeError);
  });

  // 搜索词只用来匹配显示名与手机号后缀（不当路径或链接用）：斜杠、
  // 反斜杠、协议与 @、非 ASCII 近形字符都是普通的字面量搜索词。
  it.each([...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
    "$label：作为字面量搜索词放行，不抛错",
    ({ value }) => {
      expect(() => assertWorkerSearchQuery(value)).not.toThrow();
    },
  );

  // 与 parseWorkerSearch 的衔接：?q= 的任何取值要么被它回落成 null
  // （路由改调 listWorkersWithBan，不会带着它查库），要么 trim 之后过得了
  // 这道校验——规范化之后的搜索词不会到了存储层才抛 RangeError。
  it.each(allMaliciousStrings)(
    "恶意输入 $label：parseWorkerSearch 不抛错；结果要么 null、要么过得了 assertWorkerSearchQuery",
    ({ value }) => {
      const parsed = parseWorkerSearch(value);
      expect(parsed === null || parsed === value.trim()).toBe(true);
      if (parsed !== null) {
        expect(() => assertWorkerSearchQuery(parsed)).not.toThrow();
      }
    },
  );
});

describe("escapeLikePattern × 恶意输入用例集", () => {
  // 它不是校验：没有输入会被拒。断言的是不抛错，并且只给 %、_、\ 加
  // 转义——撤掉转义能还原成原串（转义多了或少了都会变红）。
  const roundTrips = ({ value }: { value: string }) => {
    const escaped = escapeLikePattern(value);
    // 去掉转义符之后与原串相同：除三种通配符外没有字符被改动
    expect(escaped.replace(/\\(.)/gs, "$1")).toBe(value);
    // 每个 % / _ 前面都是转义符（含出现在开头的）
    expect(escaped.match(/[^\\][%_]|^[%_]/g)).toBeNull();
  };

  it.each(controlChars)("$label：不抛错，撤掉转义还原成原串", roundTrips);
  it.each(slashBackslash)("$label：不抛错，撤掉转义还原成原串", roundTrips);
  it.each(protocolAndAt)("$label：不抛错，撤掉转义还原成原串", roundTrips);
  it.each(nonAsciiLookalikes)("$label：不抛错，撤掉转义还原成原串", roundTrips);
  it.each(emptyAndLong)("$label：不抛错，撤掉转义还原成原串", roundTrips);
});

describe("parseNzBankAccount × 恶意输入用例集", () => {
  // 新西兰银行账号（#1305，ADR 0015）只认 ASCII 数字，分隔符只认连字符
  // 和空格，整串必须匹配 2-4-7-2/3 的写法。失败结果不带原始输入
  //（完整账号不进日志 / 错误信息）。
  it.each(controlChars)("$label：一律校验失败", ({ value }) => {
    expect(parseNzBankAccount(value)).toEqual({ ok: false });
  });

  it.each(slashBackslash)("$label：一律校验失败", ({ value }) => {
    expect(parseNzBankAccount(value)).toEqual({ ok: false });
  });

  it.each(protocolAndAt)("$label：一律校验失败", ({ value }) => {
    expect(parseNzBankAccount(value)).toEqual({ ok: false });
  });

  it.each(nonAsciiLookalikes)("$label：一律校验失败", ({ value }) => {
    expect(parseNzBankAccount(value)).toEqual({ ok: false });
  });

  it.each(emptyAndLong)("$label：一律校验失败", ({ value }) => {
    expect(parseNzBankAccount(value)).toEqual({ ok: false });
  });

  // 全角数字是数字近形字符：正则只认 ASCII 数字，必须挡下。
  it.each(fullWidthDigits)("$label：一律校验失败", ({ value }) => {
    expect(parseNzBankAccount(value)).toEqual({ ok: false });
  });

  // 先过 typeof 关卡再跑正则 / replace：数组会被强转成字符串放行，
  // Symbol 强转会抛 TypeError。
  it.each(nonStrings)("$label：一律校验失败，不抛错", ({ value }) => {
    expect(parseNzBankAccount(value)).toEqual({ ok: false });
  });
});

describe("isRegisteredNzBankBranch × 恶意输入用例集", () => {
  // 银行 / 支行号范围校验（#1604）只认 parseNzBankAccount 之后的规范形
  // BB-bbbb-AAAAAAA-SSS：正则整串匹配，其余一律 false、不抛错（先过
  // typeof 关卡再跑正则：数组、String 包装对象会被强转成字符串放行）。
  it.each(controlChars)("$label：一律 false", ({ value }) => {
    expect(isRegisteredNzBankBranch(value)).toBe(false);
  });

  it.each(slashBackslash)("$label：一律 false", ({ value }) => {
    expect(isRegisteredNzBankBranch(value)).toBe(false);
  });

  it.each(protocolAndAt)("$label：一律 false", ({ value }) => {
    expect(isRegisteredNzBankBranch(value)).toBe(false);
  });

  it.each(nonAsciiLookalikes)("$label：一律 false", ({ value }) => {
    expect(isRegisteredNzBankBranch(value)).toBe(false);
  });

  it.each(emptyAndLong)("$label：一律 false", ({ value }) => {
    expect(isRegisteredNzBankBranch(value)).toBe(false);
  });

  // 全角数字是数字近形字符：正则只认 ASCII 数字，必须挡下。
  it.each(fullWidthDigits)("$label：一律 false", ({ value }) => {
    expect(isRegisteredNzBankBranch(value)).toBe(false);
  });

  // 签名只收 string：这里强转是为了验运行时的 typeof 关卡。
  it.each(nonStrings)("$label：一律 false，不抛错", ({ value }) => {
    expect(isRegisteredNzBankBranch(value as never)).toBe(false);
  });
});

describe("parseBankAccountName × 恶意输入用例集", () => {
  // 收款户名（#1305）：字符规则与账号姓名同一套（parseDisplayName），
  // 户名必填——trim 后为空串是校验失败。
  it.each(controlChars)("$label：一律校验失败", ({ value }) => {
    expect(parseBankAccountName(value)).toEqual({ ok: false });
  });

  // #249：户名是给财务照着转账的名称，C0 / DEL 之外肉眼审查会漏的字符
  // 同样要拒（双向控制符能把户名显示成另一个样子）；U+FEFF 会被 trim
  // 当空白去掉，所以必须在 trim 之前的原串上查。
  it.each(invisibleAndBidi)("$label：一律校验失败", ({ value }) => {
    expect(parseBankAccountName(value)).toEqual({ ok: false });
  });

  // #310：不可见格式字符与零宽连接符一律拒绝，夹在中间也不放行。
  it.each(invisibleFormatting)("$label：一律校验失败", ({ value }) => {
    expect(parseBankAccountName(value)).toEqual({ ok: false });
  });

  // 防正则写错误伤（tag 片段用代理对拼，写错会误伤正常文字）：含字母
  // u 与成对代理字符（🥝）的正常户名照常放行。
  it("含字母 u 和成对代理字符（🥝）的正常户名放行", () => {
    expect(parseBankAccountName("Juicy \u{1F95D} fruit")).toEqual({
      ok: true,
      value: "Juicy \u{1F95D} fruit",
    });
  });

  // 户名是纯文本展示（财务照着转账），不当链接、路径或跳转地址用：
  // 斜杠、反斜杠、协议与 @、全角近形字符作为文本放行。
  it.each(slashBackslash)("$label：作为纯文本放行", ({ value }) => {
    expect(parseBankAccountName(value)).toEqual({ ok: true, value });
  });

  it.each(protocolAndAt)("$label：作为纯文本放行", ({ value }) => {
    expect(parseBankAccountName(value)).toEqual({ ok: true, value });
  });

  it.each(nonAsciiLookalikes)("$label：作为纯文本放行", ({ value }) => {
    expect(parseBankAccountName(value)).toEqual({ ok: true, value });
  });

  it.each(fullWidthDigits)("$label：作为纯文本放行", ({ value }) => {
    expect(parseBankAccountName(value)).toEqual({ ok: true, value });
  });

  it.each(emptyAndLong)("$label：一律校验失败", ({ value }) => {
    expect(parseBankAccountName(value)).toEqual({ ok: false });
  });

  it.each(nonStrings)("$label：一律校验失败，不抛错", ({ value }) => {
    expect(parseBankAccountName(value)).toEqual({ ok: false });
  });
});

describe("bankEchoValue × 恶意输入用例集", () => {
  // 回填进「我的」页输入框的值（#1613）：不是校验，安全的结果是「一定是
  // 字符串、不超过回填上限」——它随 actionData 序列化进 HTML。字符串
  // 原样回到输入框（下次提交再过一遍 parse*，所以不在这里 trim 或改写）。
  const expectBounded = (value: unknown): string => {
    const echoed = bankEchoValue(value);
    expect(typeof echoed).toBe("string");
    expect(echoed!.length).toBeLessThanOrEqual(MAX_BANK_INPUT_ECHO_LENGTH);
    return echoed as string;
  };

  it.each(controlChars)("$label：原样回填，不抛错", ({ value }) => {
    expect(expectBounded(value)).toBe(value);
  });

  it.each(slashBackslash)("$label：原样回填，不抛错", ({ value }) => {
    expect(expectBounded(value)).toBe(value);
  });

  it.each(protocolAndAt)("$label：原样回填，不抛错", ({ value }) => {
    expect(expectBounded(value)).toBe(value);
  });

  it.each(nonAsciiLookalikes)("$label：原样回填，不抛错", ({ value }) => {
    expect(expectBounded(value)).toBe(value);
  });

  it.each(emptyAndLong)("$label：回填值是字符串、不超过回填上限", ({ value }) => {
    const echoed = expectBounded(value);
    if (value.length > MAX_BANK_INPUT_ECHO_LENGTH) {
      // 超长串截断：只回到上限，且是原串的前缀。
      expect(echoed).toHaveLength(MAX_BANK_INPUT_ECHO_LENGTH);
      expect(value.startsWith(echoed)).toBe(true);
    } else {
      expect(echoed).toBe(value);
    }
  });

  it.each(nonStrings)("$label：回填空串，不抛 TypeError", ({ value }) => {
    expect(expectBounded(value)).toBe("");
  });
});

describe("parseStrictText × 恶意输入用例集", () => {
  // #310 第 1 项 A：不可见格式字符（软连字符、不可见算符、谚文填充、
  // 行 / 段分隔符）一律报 invalidCharacters，不加进判空剥离集（决定 1a：
  // 只剩它们时不按 required）；决定 2a：U+200C / U+200D 只有前后都紧
  // 挨可见字符才放行，开头 / 结尾 / 挨着空白一律拒绝。
  it.each(invisibleFormatting)("$label：一律 error: invalidCharacters", ({ value }) => {
    expect(parseStrictText(value, 80)).toEqual({ error: "invalidCharacters" });
  });

  // emoji 变体选择符 U+FE0F 不在拒绝集里（#1676 特意不用 U+FE00–U+FE0F
  // 区间，避免误伤 U+FE0F）：带它的 emoji 照常放行、原样返回。
  it("带 U+FE0F 的 emoji（I + 变体选择符 + NZ）放行且原样保留", () => {
    expect(parseStrictText("I \u2764\uFE0F NZ", 80)).toEqual({
      text: "I \u2764\uFE0F NZ",
    });
  });

  // 防正则写错误伤：tag 字符用代理对片段拼——正则写错（如把不带 u 标志
  // 的 \u{...} 当成能命中 tag 字符的写法，实际命中字母 u）时，含字母 u
  // 与成对代理字符的正常文字会被误拒。
  it("含字母 u 和成对代理字符（🥝）的正常文字放行且原样保留", () => {
    expect(parseStrictText("Juicy \u{1F95D} fruit", 80)).toEqual({
      text: "Juicy \u{1F95D} fruit",
    });
  });

  // tag 片段只拦 U+E0001 与 U+E0020–U+E007F：同一前导代理下的区间外
  // 邻居（U+E0000、U+E0080）和表意文字变体选择符（U+E0100）照常放行，
  // 防有人把整个 \udb40 塞进字符类或把区间写宽。
  it.each([
    ["U+E0000", "a\u{E0000}b"],
    ["U+E0080", "a\u{E0080}b"],
    ["表意文字变体选择符 U+E0100", "葛\u{E0100}"],
  ])("%s 不在 tag 区间里：放行且原样保留", (_label, value) => {
    expect(parseStrictText(value, 80)).toEqual({ text: value });
  });
});

describe("parseFreeText × 恶意输入用例集", () => {
  // 自由文本（描述、完工说明）与单行文本同一份不可见字符判定，只差
  // TAB / LF / CR 的去留（#320），invisibleFormatting 里的字符不属于
  // 那三个，两边结果一致。
  it.each(invisibleFormatting)("$label：一律 error: invalidCharacters", ({ value }) => {
    expect(parseFreeText(value, 1000)).toEqual({ error: "invalidCharacters" });
  });
});

describe("isValidOrgId × 恶意输入用例集", () => {
  // org id 是仓库 crypto.randomUUID() 生成的小写 UUID：形状不对一律按
  // 「不存在」处理（#250），含 NUL 的串绝不能进 PostgreSQL。
  it.each(allMaliciousStrings)("$label：一律返回 false", ({ value }) => {
    expect(isValidOrgId(value)).toBe(false);
  });

  // 先过 typeof 关卡再跑正则（同 isValidPhotoRef）。
  it.each(nonStrings)("$label：一律返回 false，不抛错", ({ value }) => {
    expect(isValidOrgId(value)).toBe(false);
  });
});

describe("isPlausibleUserId × 恶意输入用例集", () => {
  // 种子用户 id 形如 requester-1（不是 UUID），只放行 [A-Za-z0-9_-]；
  // 命令层用它把非法 userId 挡在仓库之外（#250）。
  it.each(allMaliciousStrings)("$label：一律返回 false", ({ value }) => {
    expect(isPlausibleUserId(value)).toBe(false);
  });

  it.each(nonStrings)("$label：一律返回 false，不抛错", ({ value }) => {
    expect(isPlausibleUserId(value)).toBe(false);
  });
});

describe("isPlausibleId × 恶意输入用例集", () => {
  // 仓库读路径的通用 id 形状检查（#325）：job / assignment 的 id 是
  // randomUUID()，category 是 kebab 形式，都在 [A-Za-z0-9_-]{1,128} 里；
  // PostgresRepository 的 get* 靠它把含 NUL 的路由 id 挡在数据库之外。
  it.each(allMaliciousStrings)("$label：一律返回 false", ({ value }) => {
    expect(isPlausibleId(value)).toBe(false);
  });

  it.each(nonStrings)("$label：一律返回 false，不抛错", ({ value }) => {
    expect(isPlausibleId(value)).toBe(false);
  });
});

describe("isPlausibleSetupIntentId × 恶意输入用例集", () => {
  // SetupIntent id（#1243）：网关侧以 seti_ 前缀起（Fake 是
  // seti_fake_<uuid>，字符集含连字符），命令层用它把非法
  // setupIntentId 挡在网关之外。每个恶意输入类别一个 it.each，去掉任
  // 一类检查对应的用例会变红。
  it.each(controlChars)("$label：一律返回 false", ({ value }) => {
    expect(isPlausibleSetupIntentId(value)).toBe(false);
  });

  it.each(slashBackslash)("$label：一律返回 false", ({ value }) => {
    expect(isPlausibleSetupIntentId(value)).toBe(false);
  });

  it.each(protocolAndAt)("$label：一律返回 false", ({ value }) => {
    expect(isPlausibleSetupIntentId(value)).toBe(false);
  });

  it.each(nonAsciiLookalikes)("$label：一律返回 false", ({ value }) => {
    expect(isPlausibleSetupIntentId(value)).toBe(false);
  });

  it.each(emptyAndLong)("$label：一律返回 false", ({ value }) => {
    expect(isPlausibleSetupIntentId(value)).toBe(false);
  });

  it.each(nonStrings)("$label：一律返回 false，不抛错", ({ value }) => {
    expect(isPlausibleSetupIntentId(value)).toBe(false);
  });

  it("合法形状：Fake 实际生成的 id（seti_fake_<uuid>，含连字符）与 seti_1Abc 返回 true", async () => {
    const gateway = new FakePaymentGateway();
    const { customerId } = await gateway.createCustomer({
      organizationId: "org-1",
    });
    const { id } = await gateway.createSetupIntent(customerId);
    expect(id).toContain("-");
    expect(isPlausibleSetupIntentId(id)).toBe(true);
    expect(isPlausibleSetupIntentId("seti_1Abc")).toBe(true);
    expect(isPlausibleSetupIntentId("seti_")).toBe(false);
  });
});

describe("parseGuaranteeAmount × 恶意输入用例集", () => {
  // Guarantee 退款金额（#331）：Operator 填写的「元」十进制字符串，先过
  // typeof / 长度 / 控制字符关卡再解析，非法一律 GuaranteeAmountError。
  const CAP = 10_000;

  it.each(controlChars)("$label：一律抛 GuaranteeAmountError", ({ value }) => {
    expect(() => parseGuaranteeAmount(value, CAP)).toThrow(GuaranteeAmountError);
  });

  it.each(nonAsciiLookalikes)("$label：一律抛 GuaranteeAmountError", ({ value }) => {
    expect(() => parseGuaranteeAmount(value, CAP)).toThrow(GuaranteeAmountError);
  });

  it.each(emptyAndLong)("$label：一律抛 GuaranteeAmountError", ({ value }) => {
    expect(() => parseGuaranteeAmount(value, CAP)).toThrow(GuaranteeAmountError);
  });

  it.each(nonStrings)("$label：一律抛 GuaranteeAmountError，不抛 TypeError", ({
    value,
  }) => {
    expect(() => parseGuaranteeAmount(value, CAP)).toThrow(GuaranteeAmountError);
  });
});

describe("parseRatingScore × 恶意输入用例集", () => {
  // Rating 分数（#480）：外部输入必须是 1–5 的整数（number），其余
  // 类型与取值一律 RatingRejectedError（code invalidScore），错误码
  // 固定、不回显提交的值。
  function expectInvalidScore(input: unknown) {
    let caught: unknown;
    try {
      parseRatingScore(input);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RatingRejectedError);
    expect(isRatingRejectedError(caught)).toBe(true);
    expect((caught as RatingRejectedError).code).toBe("invalidScore");
  }

  it.each(controlChars)("$label：一律抛 invalidScore", ({ value }) => {
    expectInvalidScore(value);
  });

  it.each(slashBackslash)("$label：一律抛 invalidScore", ({ value }) => {
    expectInvalidScore(value);
  });

  it.each(protocolAndAt)("$label：一律抛 invalidScore", ({ value }) => {
    expectInvalidScore(value);
  });

  it.each(nonAsciiLookalikes)("$label：一律抛 invalidScore", ({ value }) => {
    expectInvalidScore(value);
  });

  it.each(emptyAndLong)("$label：一律抛 invalidScore", ({ value }) => {
    expectInvalidScore(value);
  });

  // nonStrings 里的数字 42 是 number 但不在 1–5 里，同样拒绝。
  it.each(nonStrings)("$label：一律抛 invalidScore，不抛 TypeError", ({
    value,
  }) => {
    expectInvalidScore(value);
  });

  it.each([
    { label: "0（低于下限）", value: 0 },
    { label: "6（高于上限）", value: 6 },
    { label: "3.5（小数）", value: 3.5 },
    { label: '"3"（字符串）', value: "3" },
    { label: "NaN", value: Number.NaN },
  ])("数值与类型越界：$label", ({ value }) => {
    expectInvalidScore(value);
  });

  it("放行 1 和 5（闭区间两端）", () => {
    expect(parseRatingScore(1)).toBe(1);
    expect(parseRatingScore(5)).toBe(5);
  });
});

describe("isEquipmentId × 恶意输入用例集", () => {
  // Equipment 白名单（#378，GLOSSARY「Equipment」）：Worker 资料里的
  // equipment 列表来自表单提交，只有四个预置 id 合法，其余一律 false。
  it.each(allMaliciousStrings)("$label：一律返回 false", ({ value }) => {
    expect(isEquipmentId(value)).toBe(false);
  });

  it.each(nonStrings)("$label：一律返回 false，不抛错", ({ value }) => {
    expect(isEquipmentId(value)).toBe(false);
  });

  it("白名单内的四个 id 返回 true；大小写不同、加了空白都不放行", () => {
    for (const id of EQUIPMENT_IDS) {
      expect(isEquipmentId(id)).toBe(true);
    }
    expect(isEquipmentId("CAR")).toBe(false);
    expect(isEquipmentId(" car ")).toBe(false);
    expect(isEquipmentId("car,van")).toBe(false);
  });
});

describe("normalizePhone × 恶意输入用例集", () => {
  it.each(nonStrings)("$label：返回 undefined，不抛 TypeError", ({ value }) => {
    expect(normalizePhone(value)).toBeUndefined();
  });

  it.each([...emptyAndLong, ...protocolAndAt, ...slashBackslash, ...nonAsciiLookalikes])(
    "$label：返回 undefined",
    ({ value }) => {
      expect(normalizePhone(value)).toBeUndefined();
    },
  );

  // 控制字符类：#114 起规范化只去掉 U+0020 普通空格，TAB/LF/CR/VT/FF
  // 和 NUL、DEL 一样留在串里过不了号码正则，一律拒绝。
  it.each(controlChars)("$label：返回 undefined", ({ value }) => {
    expect(normalizePhone(value)).toBeUndefined();
  });
});

describe("parseExpiryDate × 恶意输入用例集", () => {
  // Operator 审核页的到期日（#497）：必须整串匹配 YYYY-MM-DD 且晚于
  // NZ 今天，其余一律 null（action 据此 400），不抛未处理异常。
  const now = new Date("2026-12-11T05:00:00Z"); // NZ 2026-12-11（NZDT）

  it.each(allMaliciousStrings)("$label：返回 null", ({ value }) => {
    expect(parseExpiryDate(value, now)).toBeNull();
  });

  it.each(nonStrings)("$label：返回 null，不抛错", ({ value }) => {
    expect(parseExpiryDate(value, now)).toBeNull();
  });

  it.each([{ label: "全角数字", value: "２０２７-０１-０１" }])(
    "$label：返回 null（ASCII 之外的近形数字不放行）",
    ({ value }) => {
      expect(parseExpiryDate(value, now)).toBeNull();
    },
  );
});

describe("isInQuietHours × 恶意输入用例集", () => {
  // 免打扰偏好（#650）存 worker_profiles 的 text 列：表单校验在 #651
  // 才有，存量 / 手工写入可能是脏值。白名单正则只放行合法 HH:MM，
  // 其余一律回落到「不设免打扰」（false），不抛未处理异常。
  const now = new Date("2026-12-08T08:00:00.000Z"); // Auckland 21:00

  it.each(allMaliciousStrings)("$label：作开始或结束都视为不设免打扰", ({ value }) => {
    // 两头各测一次，端点挑「字符串比较下容易落进区间」的值，保证
    // 删掉白名单校验这些用例会变红。
    expect(isInQuietHours(now, value, "23:00")).toBe(false);
    expect(isInQuietHours(now, "07:00", value)).toBe(false);
  });
});

describe("parseAdditionalBonusAmount × 恶意输入用例集", () => {
  // Additional Bonus 发放金额（#1018）：Operator 填写的「元」十进制
  // 字符串，0 < 金额 ≤ 上限（NZ$1,000）。解析复用 parseGuaranteeAmount
  //（warranty-claim.ts），错误换发 AdditionalBonusInputError——金额
  // 对所有恶意类别一律校验失败，不回落安全值（发钱没有安全默认值）。
  it.each(controlChars)("$label：抛 AdditionalBonusInputError", ({ value }) => {
    expect(() => parseAdditionalBonusAmount(value)).toThrow(
      AdditionalBonusInputError,
    );
  });

  it.each(slashBackslash)(
    "$label：抛 AdditionalBonusInputError",
    ({ value }) => {
      expect(() => parseAdditionalBonusAmount(value)).toThrow(
        AdditionalBonusInputError,
      );
    },
  );

  it.each(protocolAndAt)(
    "$label：抛 AdditionalBonusInputError",
    ({ value }) => {
      expect(() => parseAdditionalBonusAmount(value)).toThrow(
        AdditionalBonusInputError,
      );
    },
  );

  it.each(nonAsciiLookalikes)(
    "$label：抛 AdditionalBonusInputError",
    ({ value }) => {
      expect(() => parseAdditionalBonusAmount(value)).toThrow(
        AdditionalBonusInputError,
      );
    },
  );

  it.each(emptyAndLong)("$label：抛 AdditionalBonusInputError", ({ value }) => {
    expect(() => parseAdditionalBonusAmount(value)).toThrow(
      AdditionalBonusInputError,
    );
  });

  it.each(nonStrings)(
    "$label：抛 AdditionalBonusInputError，不抛 TypeError",
    ({ value }) => {
      expect(() => parseAdditionalBonusAmount(value)).toThrow(
        AdditionalBonusInputError,
      );
    },
  );

  it("边界：0 与负数拒绝，上限恰好放行，超出拒绝；错误带 code amount", () => {
    let caught: unknown;
    try {
      parseAdditionalBonusAmount("0");
    } catch (error) {
      caught = error;
    }
    expect(isAdditionalBonusInputError(caught)).toBe(true);
    expect((caught as AdditionalBonusInputError).code).toBe("amount");
    expect(() => parseAdditionalBonusAmount("-1")).toThrow(
      AdditionalBonusInputError,
    );
    expect(parseAdditionalBonusAmount("1000.00")).toBe(
      MAX_ADDITIONAL_BONUS_CENTS,
    );
    expect(() => parseAdditionalBonusAmount("1000.01")).toThrow(
      AdditionalBonusInputError,
    );
    // trim 后解析：两端空白容忍，值按入库口径去空白
    expect(parseAdditionalBonusAmount(" 25.50 ")).toBe(2550);
  });
});

describe("parseAdditionalBonusIdempotencyKey × 恶意输入用例集", () => {
  // 发放表单的幂等键（#1282）：表单隐藏字段带来的 nonce，只放行
  // ^[A-Za-z0-9-]{1,100}$（crypto.randomUUID 的字符集）。其余一律抛
  // AdditionalBonusInputError（code "idempotencyKey"），不回落安全值
  // ——键非法宁可拒绝发放，也不能让两笔 Bonus 共用一个键。
  it.each(controlChars)("$label：抛 AdditionalBonusInputError", ({ value }) => {
    expect(() => parseAdditionalBonusIdempotencyKey(value)).toThrow(
      AdditionalBonusInputError,
    );
  });

  it.each(slashBackslash)(
    "$label：抛 AdditionalBonusInputError",
    ({ value }) => {
      expect(() => parseAdditionalBonusIdempotencyKey(value)).toThrow(
        AdditionalBonusInputError,
      );
    },
  );

  it.each(protocolAndAt)(
    "$label：抛 AdditionalBonusInputError",
    ({ value }) => {
      expect(() => parseAdditionalBonusIdempotencyKey(value)).toThrow(
        AdditionalBonusInputError,
      );
    },
  );

  it.each(nonAsciiLookalikes)(
    "$label：抛 AdditionalBonusInputError",
    ({ value }) => {
      expect(() => parseAdditionalBonusIdempotencyKey(value)).toThrow(
        AdditionalBonusInputError,
      );
    },
  );

  it.each(emptyAndLong)("$label：抛 AdditionalBonusInputError", ({ value }) => {
    expect(() => parseAdditionalBonusIdempotencyKey(value)).toThrow(
      AdditionalBonusInputError,
    );
  });

  it.each(nonStrings)(
    "$label：抛 AdditionalBonusInputError，不抛 TypeError",
    ({ value }) => {
      expect(() => parseAdditionalBonusIdempotencyKey(value)).toThrow(
        AdditionalBonusInputError,
      );
    },
  );

  it("边界：randomUUID 放行；100 字符放行、101 字符拒绝；错误带 code idempotencyKey", () => {
    expect(parseAdditionalBonusIdempotencyKey("01234567-89ab-cdef-0123-456789abcdef")).toBe(
      "01234567-89ab-cdef-0123-456789abcdef",
    );
    const max = "a".repeat(MAX_ADDITIONAL_BONUS_IDEMPOTENCY_KEY_LENGTH);
    expect(parseAdditionalBonusIdempotencyKey(max)).toBe(max);
    expect(() =>
      parseAdditionalBonusIdempotencyKey(`${max}a`),
    ).toThrow(AdditionalBonusInputError);
    let caught: unknown;
    try {
      parseAdditionalBonusIdempotencyKey("");
    } catch (error) {
      caught = error;
    }
    expect(isAdditionalBonusInputError(caught)).toBe(true);
    expect((caught as AdditionalBonusInputError).code).toBe("idempotencyKey");
  });
});

describe("validateAdditionalBonusReason × 恶意输入用例集", () => {
  // 发放原因（#1018）：自由文本，规则与表单层 parseFreeText 同向（core
  // 不能比表单严）：trim 后非空、≤ 500、不含 TAB/LF/CR 以外的控制字符。
  // TAB/LF/CR 是表单层保留的缩进与换行，只含它们的可见文本合法、原样
  // 保留（trim 后入库）；用例按同一口径拆成「拒」与「放行」两组。
  const REASON_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
  const legalFreeText = (value: string) =>
    value.trim() !== "" && !REASON_CONTROL.test(value.trim());

  it.each(controlChars.filter(({ value }) => !legalFreeText(value)))(
    "控制字符 $label：抛 AdditionalBonusInputError",
    ({ value }) => {
      expect(() => validateAdditionalBonusReason(value)).toThrow(
        AdditionalBonusInputError,
      );
    },
  );

  it.each(controlChars.filter(({ value }) => legalFreeText(value)))(
    "控制字符 $label：TAB/LF/CR 保留，trim 后原样放行",
    ({ value }) => {
      expect(validateAdditionalBonusReason(value)).toBe(value.trim());
    },
  );

  // 反斜杠 / 斜杠 / 协议 / @ / 全角近形字符都是可见文本：原因是自由
  // 文本，不是地址或标识符，一律放行且不被改写。
  it.each([...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
    "$label：放行且原样保留（trim 后）",
    ({ value }) => {
      expect(validateAdditionalBonusReason(value)).toBe(value.trim());
    },
  );

  it.each(emptyAndLong)("$label：抛 AdditionalBonusInputError", ({ value }) => {
    expect(() => validateAdditionalBonusReason(value)).toThrow(
      AdditionalBonusInputError,
    );
  });

  it.each(nonStrings)(
    "$label：抛 AdditionalBonusInputError，不抛 TypeError",
    ({ value }) => {
      expect(() => validateAdditionalBonusReason(value)).toThrow(
        AdditionalBonusInputError,
      );
    },
  );

  it("501 字抛错、500 字放行；TAB/LF/CR 原样保留在返回值里（两端空白 trim）", () => {
    expect(() => validateAdditionalBonusReason("あ".repeat(501))).toThrow(
      AdditionalBonusInputError,
    );
    expect(validateAdditionalBonusReason("あ".repeat(500))).toHaveLength(500);
    const withNewlines = "第一行\n第二行\t缩进\r\n";
    // 首尾空白（含结尾的 CRLF）按入库口径 trim，中间的 TAB/LF/CR 保留
    expect(validateAdditionalBonusReason(withNewlines)).toBe(
      "第一行\n第二行\t缩进",
    );
  });

  it("错误带 code reason，供路由映射 400", () => {
    let caught: unknown;
    try {
      validateAdditionalBonusReason("");
    } catch (error) {
      caught = error;
    }
    expect(isAdditionalBonusInputError(caught)).toBe(true);
    expect((caught as AdditionalBonusInputError).code).toBe("reason");
  });
});

describe("parsePayoutFailureReason × 恶意输入用例集", () => {
  // 打款失败原因（#1311）：单行自由文本，比打回理由更严——所有 C0 控制
  // 字符（含 TAB/LF/CR）与 DEL 都拒（写法对齐 parseRecoveryReason，
  // NUL 进 PostgreSQL 的 text 会直接抛错）。
  it.each(controlChars)(
    "控制字符 $label：抛 PayoutResultInputError",
    ({ value }) => {
      expect(() => parsePayoutFailureReason(value)).toThrow(
        PayoutResultInputError,
      );
    },
  );

  // 反斜杠 / 斜杠 / 协议 / @ / 全角近形字符都是可见文本：原因是自由
  // 文本，不是地址或标识符，一律放行且不被改写。
  it.each([...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
    "$label：放行且原样保留（trim 后）",
    ({ value }) => {
      expect(parsePayoutFailureReason(value)).toBe(value.trim());
    },
  );

  it.each(emptyAndLong)("$label：抛 PayoutResultInputError", ({ value }) => {
    expect(() => parsePayoutFailureReason(value)).toThrow(
      PayoutResultInputError,
    );
  });

  it.each(nonStrings)(
    "$label：抛 PayoutResultInputError，不抛 TypeError",
    ({ value }) => {
      expect(() => parsePayoutFailureReason(value)).toThrow(
        PayoutResultInputError,
      );
    },
  );

  it("501 字抛错、500 字放行；错误带 code invalid_reason，供路由映射 400", () => {
    expect(() => parsePayoutFailureReason("あ".repeat(501))).toThrow(
      PayoutResultInputError,
    );
    expect(parsePayoutFailureReason("あ".repeat(500))).toHaveLength(500);
    expect(parsePayoutFailureReason("  Account closed  ")).toBe(
      "Account closed",
    );

    let caught: unknown;
    try {
      parsePayoutFailureReason("");
    } catch (error) {
      caught = error;
    }
    expect(isPayoutResultInputError(caught)).toBe(true);
    expect((caught as PayoutResultInputError).code).toBe("invalid_reason");
    // 错误信息是固定文案，不带原文
    expect((caught as PayoutResultInputError).message).toBe(
      "invalid payout result invalid_reason: reason must not be empty or blank",
    );
  });
});

describe("parseBankReference × 恶意输入用例集", () => {
  // 银行流水号（#1311，选填）：先挡控制字符再判空白——只有 undefined 与
  // 不含控制字符的空白串算「没填」，回落到 undefined；其余校验失败。
  it.each(controlChars)(
    "控制字符 $label：抛 PayoutResultInputError",
    ({ value }) => {
      expect(() => parseBankReference(value)).toThrow(PayoutResultInputError);
    },
  );

  // 不可见 / 双向控制字符、单独代理字符与不可见格式字符（#1393）：流水
  // 号是财务对账用的审计字段，看不见的字符一律拒，没有 text-fields 那
  // 种「夹在中间放行」的例外。
  it.each(invisibleAndBidi)(
    "不可见 / 双向字符 $label：抛 PayoutResultInputError",
    ({ value }) => {
      expect(() => parseBankReference(value)).toThrow(PayoutResultInputError);
    },
  );

  it.each(invisibleFormatting)(
    "不可见格式字符 $label：抛 PayoutResultInputError",
    ({ value }) => {
      expect(() => parseBankReference(value)).toThrow(PayoutResultInputError);
    },
  );

  // 防正则写错误伤：字母 u 与成对的代理字符（emoji）照常放行。
  it("含字母 u 和成对代理字符（🥝）的流水号放行且原样保留", () => {
    expect(parseBankReference("TRF-u-\u{1F95D}-1")).toBe("TRF-u-\u{1F95D}-1");
  });

  // U+FEFF、U+2028 / U+2029 会被 JS trim 当空白剥掉：放在首尾时 trim 之后
  // 的值看着干净，必须在 trim 之前的原串上拦，不能落库一个肉眼分不出的
  // 流水号。
  it.each([
    { label: "开头的 BOM \\uFEFFTRF-1", value: "\uFEFFTRF-1" },
    { label: "结尾的 BOM TRF-1\\uFEFF", value: "TRF-1\uFEFF" },
    { label: "开头的行分隔符 \\u2028TRF-1", value: "\u2028TRF-1" },
    { label: "结尾的段分隔符 TRF-1\\u2029", value: "TRF-1\u2029" },
  ])(
    "首尾的不可见字符 $label：抛 PayoutResultInputError（trim 之前拦）",
    ({ value }) => {
      expect(() => parseBankReference(value)).toThrow(PayoutResultInputError);
    },
  );

  it("不可见字符的错误：code = invalid_bank_reference，信息是固定文案、不带原文", () => {
    for (const input of ["TRF\u202E123", "\uFEFFTRF-1", "TRF-\uD800123"]) {
      let caught: unknown;
      try {
        parseBankReference(input);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({
        name: "PayoutResultInputError",
        code: "invalid_bank_reference",
        message:
          "invalid payout result invalid_bank_reference: bank reference must not contain control or invisible characters",
      });
    }
  });

  // 挡的是单独的代理字符：成对的（emoji 一类可见字符）照常放行。
  it("成对的代理字符（emoji）放行且原样保留", () => {
    expect(parseBankReference("TRF-\u{1F600}-1")).toBe("TRF-\u{1F600}-1");
  });

  it.each([...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
    "$label：放行且原样保留（trim 后）",
    ({ value }) => {
      expect(parseBankReference(value)).toBe(value.trim());
    },
  );

  // 空串是没填；「只有空白」那条带 TAB，按控制字符拒，不当成没填；
  // 超长串超过 50 字符的上限。
  it("空串：回落到 undefined（选填）", () => {
    expect(parseBankReference("")).toBeUndefined();
    expect(parseBankReference("   ")).toBeUndefined();
  });

  it.each(emptyAndLong.slice(1))(
    "$label：抛 PayoutResultInputError（带 TAB 的空白是脏输入，不当成没填）",
    ({ value }) => {
      expect(() => parseBankReference(value)).toThrow(PayoutResultInputError);
    },
  );

  // undefined 是没填；其余非字符串都校验失败
  it("undefined：回落到 undefined（选填）", () => {
    expect(parseBankReference(undefined)).toBeUndefined();
  });

  it.each(nonStrings.filter(({ value }) => value !== undefined))(
    "$label：抛 PayoutResultInputError，不抛 TypeError",
    ({ value }) => {
      expect(() => parseBankReference(value)).toThrow(PayoutResultInputError);
    },
  );

  it("51 字抛错、50 字放行；错误带 code invalid_bank_reference，供路由映射 400", () => {
    expect(() => parseBankReference("a".repeat(MAX_BANK_REFERENCE_LENGTH + 1))).toThrow(
      PayoutResultInputError,
    );
    expect(parseBankReference("a".repeat(MAX_BANK_REFERENCE_LENGTH))).toHaveLength(
      MAX_BANK_REFERENCE_LENGTH,
    );

    let caught: unknown;
    try {
      parseBankReference("a".repeat(MAX_BANK_REFERENCE_LENGTH + 1));
    } catch (error) {
      caught = error;
    }
    expect(isPayoutResultInputError(caught)).toBe(true);
    expect((caught as PayoutResultInputError).code).toBe(
      "invalid_bank_reference",
    );
  });
});

describe("parseBadFaithReason × 恶意输入用例集", () => {
  // Bad-faith 标记 / 撤销的理由（#1322，#438 拆 1/3）：Operator 写的单行
  // 自由文本，是审计记录。非字符串、空、只有空白、超过 500 字符、含任何
  // C0 控制字符（TAB / LF / CR 也不留）或 DEL 一律拒绝——理由照原文
  // 保存，不 trim、不做换行规范化；NUL 进 PostgreSQL 的 text 会直接
  // 抛错。曾经与 parseRecoveryReason 同口径；#3125 起那边复用
  // parseStrictText、加挡不可见字符，这里仍是 #438 定下的较宽口径。
  it.each(controlChars)("$label：抛 DisputeVerdictError", ({ value }) => {
    expect(() => parseBadFaithReason(value)).toThrow(DisputeVerdictError);
  });

  // 反斜杠 / 斜杠 / 协议 / @ / 非 ASCII 近形字符都是可见文本：理由是
  // 自由文本，不当地址或标识符用，一律放行且原样保留、不被改写。
  it.each(slashBackslash)("$label：放行且原样保留", ({ value }) => {
    expect(parseBadFaithReason(value)).toBe(value);
  });

  it.each(protocolAndAt)("$label：放行且原样保留", ({ value }) => {
    expect(parseBadFaithReason(value)).toBe(value);
  });

  it.each(nonAsciiLookalikes)("$label：放行且原样保留", ({ value }) => {
    expect(parseBadFaithReason(value)).toBe(value);
  });

  it.each(emptyAndLong)("$label：抛 DisputeVerdictError", ({ value }) => {
    expect(() => parseBadFaithReason(value)).toThrow(DisputeVerdictError);
  });

  it.each(nonStrings)(
    "$label：抛 DisputeVerdictError，不抛 TypeError",
    ({ value }) => {
      expect(() => parseBadFaithReason(value)).toThrow(DisputeVerdictError);
    },
  );

  it("501 字符拒绝、500 字符放行；两端的空白照原样保留（不 trim），夹在文字中间的控制字符照样拒", () => {
    expect(() => parseBadFaithReason("あ".repeat(501))).toThrow(
      DisputeVerdictError,
    );
    expect(parseBadFaithReason("あ".repeat(500))).toHaveLength(500);
    // 理由是审计记录：入库口径不做 trim，两端空白也是 Operator 写的原文
    expect(parseBadFaithReason("  Dodges payment on purpose ／  ")).toBe(
      "  Dodges payment on purpose ／  ",
    );
    // 空白检查用 trim()：只有空白才拒，不能把「两端有空白的正常理由」也拒了
    for (const blank of ["", " ", "   ", "　", "\n", " \t "]) {
      expect(() => parseBadFaithReason(blank)).toThrow(DisputeVerdictError);
    }
  });
});

describe("csvField × 恶意输入用例集", () => {
  // 户名、账号快照来自 Worker 输入，付款文件（#1310）里每一格都过 csvField。
  // 把输出当成 CSV 的一格读回来：返回去掉引号的格子内容；裸字段里出现
  // , " CR LF、引号没成对、没有整格包住，都算格式不对，返回 undefined。
  function csvCell(output: string): string | undefined {
    if (!output.startsWith('"')) {
      return /["",\r\n]/.test(output) ? undefined : output;
    }
    if (output.length < 2 || !output.endsWith('"')) {
      return undefined;
    }
    let cell = "";
    for (let i = 1; i < output.length - 1; i += 1) {
      if (output[i] !== '"') {
        cell += output[i];
        continue;
      }
      // 落单的引号：后面不是另一个引号，或者恰好是收尾那个。
      if (i + 1 >= output.length - 1 || output[i + 1] !== '"') {
        return undefined;
      }
      cell += '"';
      i += 1;
    }
    return cell;
  }

  function expectEscaped(value: string) {
    const cell = csvCell(csvField(value));
    expect(cell).toBeDefined();
    // 读回来的内容是原值，或前面多一个 ' 的原值：没有丢字符、没有多出列或行。
    expect(cell === value || cell === `'${value}`).toBe(true);
    // 去掉引号后的首字符不是表格软件会当公式算的字符。
    expect(cell !== undefined && /^[=+\-@\t\r]/.test(cell)).toBe(false);
  }

  it.each(controlChars)("$label：输出是合法的一格 CSV，内容不丢，首位不是公式前缀", ({ value }) => {
    expectEscaped(value);
  });

  it.each(slashBackslash)("$label：输出是合法的一格 CSV，内容不丢，首位不是公式前缀", ({ value }) => {
    expectEscaped(value);
  });

  it.each(protocolAndAt)("$label：输出是合法的一格 CSV，内容不丢，首位不是公式前缀", ({ value }) => {
    expectEscaped(value);
  });

  it.each(nonAsciiLookalikes)("$label：输出是合法的一格 CSV，内容不丢，首位不是公式前缀", ({ value }) => {
    expectEscaped(value);
  });

  it.each(emptyAndLong)("$label：输出是合法的一格 CSV，内容不丢，首位不是公式前缀", ({ value }) => {
    expectEscaped(value);
  });

  it.each(nonStrings)("$label：输出空串，不抛 TypeError", ({ value }) => {
    expect(csvField(value)).toBe("");
  });
});

describe("supportedLang × 恶意输入用例集", () => {
  // Warranty Claim 说明的原文语言（#1544）是用户提交的任意串：只认 en /
  // zh-CN，其余返回 undefined——详情页既不标语言、也不回显原串（与
  // resolveLang 不同，不回落 en）。
  it.each(allMaliciousStrings)("$label：一律返回 undefined，不回落 en", ({
    value,
  }) => {
    expect(supportedLang(value)).toBeUndefined();
  });

  it.each(nonStrings)("$label：一律返回 undefined，不抛错", ({ value }) => {
    expect(supportedLang(value)).toBeUndefined();
  });

  it("只有 en / zh-CN 放行", () => {
    expect(supportedLang("en")).toBe("en");
    expect(supportedLang("zh-CN")).toBe("zh-CN");
  });
});

describe("parseClaimView × 恶意输入用例集", () => {
  // /operator/warranty-claims 的 ?view=（#2950）与详情页的 ?from=（#2983）
  // 共用这个解析：只认字符串 "all"，其余（控制字符、反斜杠、近形字符、
  // 空串、超长串、非字符串）一律回落默认队列，页面照常展示、不回 400。
  it.each(controlChars)("$label：回落 queue", ({ value }) => {
    expect(parseClaimView(value)).toBe("queue");
  });

  it.each(slashBackslash)("$label：回落 queue", ({ value }) => {
    expect(parseClaimView(value)).toBe("queue");
  });

  it.each(protocolAndAt)("$label：回落 queue", ({ value }) => {
    expect(parseClaimView(value)).toBe("queue");
  });

  it.each(nonAsciiLookalikes)("$label：回落 queue", ({ value }) => {
    expect(parseClaimView(value)).toBe("queue");
  });

  it.each(emptyAndLong)("$label：回落 queue", ({ value }) => {
    expect(parseClaimView(value)).toBe("queue");
  });

  it.each(nonStrings)("$label：回落 queue，不抛 TypeError", ({ value }) => {
    expect(parseClaimView(value)).toBe("queue");
  });

  it("只有字符串 \"all\" 放行", () => {
    expect(parseClaimView("all")).toBe("all");
    expect(parseClaimView("queue")).toBe("queue");
  });
});

describe("地区旗 emoji 被拒（#1513）", () => {
  // 英格兰旗 = 黑旗 U+1F3F4 + tag 序列（gbeng）+ 结尾 U+E007F：夹带的
  // 是 tag 字符（落在 INVISIBLE_TAG_CHARS 的 U+E0020–U+E007F 区间），五
  // 类接这份清单的文字校验一律拒——这是 #1513 的决定（tag 字符一律拒，
  // 不为旗帜 emoji 开例外，见 invisible-chars.ts 的注释），不是 bug。
  const ENGLAND_FLAG =
    "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";

  it("表单文字：parseStrictText 报 invalidCharacters", () => {
    expect(parseStrictText(ENGLAND_FLAG, 80)).toEqual({
      error: "invalidCharacters",
    });
  });

  it("表单文字：parseFreeText 报 invalidCharacters", () => {
    expect(parseFreeText(ENGLAND_FLAG, 1000)).toEqual({
      error: "invalidCharacters",
    });
  });

  it("Organization 名称：返回 false", () => {
    expect(isValidOrganizationName(ENGLAND_FLAG)).toBe(false);
  });

  it("银行流水号：抛 PayoutResultInputError", () => {
    expect(() => parseBankReference(ENGLAND_FLAG)).toThrow(
      PayoutResultInputError,
    );
  });

  it("显示名：报 invalidCharacters", () => {
    expect(parseDisplayName(ENGLAND_FLAG)).toEqual({
      error: "invalidCharacters",
    });
  });

  it("收款账户名：校验失败", () => {
    expect(parseBankAccountName(ENGLAND_FLAG)).toEqual({ ok: false });
  });

  // 区域指示符旗帜（🇳🇿，U+1F1F3 U+1F1FF）不含 tag 字符，不在拒绝集
  // 里：含它的正常文字五类照常放行（防正则写宽误伤，照「🥝」放行用例
  // 的写法）。
  const NZ_FLAG = "\u{1F1F3}\u{1F1FF}";

  it("放行：含 🇳🇿 的表单文字（strict 与 free）原样保留", () => {
    const value = `Job in ${NZ_FLAG} Christchurch`;
    expect(parseStrictText(value, 80)).toEqual({ text: value });
    expect(parseFreeText(value, 1000)).toEqual({ text: value });
  });

  it("放行：含 🇳🇿 的 Organization 名称", () => {
    expect(isValidOrganizationName(`Kiwi ${NZ_FLAG} Ltd`)).toBe(true);
  });

  it("放行：含 🇳🇿 的银行流水号原样保留", () => {
    expect(parseBankReference(`TRF-${NZ_FLAG}-1`)).toBe(`TRF-${NZ_FLAG}-1`);
  });

  it("放行：含 🇳🇿 的显示名", () => {
    expect(parseDisplayName(`Aotearoa ${NZ_FLAG}`)).toEqual({
      value: `Aotearoa ${NZ_FLAG}`,
    });
  });

  it("放行：含 🇳🇿 的收款账户名", () => {
    expect(parseBankAccountName(`Kiwi ${NZ_FLAG} fruit`)).toEqual({
      ok: true,
      value: `Kiwi ${NZ_FLAG} fruit`,
    });
  });
});

// Worker 身份核验表单（#2542）：证件类型只认两个取值整串，有效期只认
// 晚于 NZ 今天的 YYYY-MM-DD 整串。除了用例集原值，每类再把恶意片段拼在
// 合法值前后——单看原值时「整串匹配」碰巧就会挡住，拼上合法值才能证明
// 不 trim、不做前缀 / 包含匹配（去掉整串检查这些用例会变红）。
const identityCategories = [
  ["controlChars", controlChars],
  ["slashBackslash", slashBackslash],
  ["protocolAndAt", protocolAndAt],
  ["nonAsciiLookalikes", nonAsciiLookalikes],
  ["emptyAndLong", emptyAndLong],
] as const;

function aroundValid(valid: string, cases: readonly { label: string; value: unknown }[]) {
  // 空串拼上合法值就是合法值本身，只测原值。
  return cases.flatMap(({ label, value }) =>
    value === ""
      ? [{ label, value }]
      : [
          { label, value },
          { label: `${label}（拼在合法值后）`, value: `${valid}${String(value)}` },
          { label: `${label}（拼在合法值前）`, value: `${String(value)}${valid}` },
        ],
  );
}

describe("parseIdentityDocumentType × 恶意输入用例集", () => {
  it("合法值原样通过（对照组）", () => {
    expect(parseIdentityDocumentType("nz_driver_licence")).toBe("nz_driver_licence");
    expect(parseIdentityDocumentType("passport")).toBe("passport");
  });

  describe.each(identityCategories)("%s", (_name, cases) => {
    it.each(aroundValid("passport", cases))("$label：校验失败", ({ value }) => {
      expect(parseIdentityDocumentType(value)).toBeNull();
    });
  });

  it.each(nonStrings)("nonStrings $label：校验失败，不抛错", ({ value }) => {
    expect(parseIdentityDocumentType(value)).toBeNull();
  });

  it.each([
    { label: "大小写不同", value: "Passport" },
    { label: "全角字母", value: "ｐａｓｓｐｏｒｔ" },
    { label: "合法值数组", value: ["passport"] },
  ])("$label：校验失败", ({ value }) => {
    expect(parseIdentityDocumentType(value)).toBeNull();
  });
});

describe("parseIdentityExpiresOn × 恶意输入用例集", () => {
  const now = new Date("2026-12-11T05:00:00Z"); // NZ 2026-12-11（NZDT）

  it("晚于今天的合法日期原样返回；今天与更早校验失败（对照组）", () => {
    expect(parseIdentityExpiresOn("2027-01-01", now)).toBe("2027-01-01");
    expect(parseIdentityExpiresOn("2026-12-11", now)).toBeNull();
    expect(parseIdentityExpiresOn("2026-12-10", now)).toBeNull();
  });

  describe.each(identityCategories)("%s", (_name, cases) => {
    it.each(aroundValid("2027-01-01", cases))("$label：校验失败", ({ value }) => {
      expect(parseIdentityExpiresOn(value, now)).toBeNull();
    });
  });

  it.each(nonStrings)("nonStrings $label：校验失败，不抛错", ({ value }) => {
    expect(parseIdentityExpiresOn(value, now)).toBeNull();
  });

  it.each([
    { label: "全角数字", value: "２０２７-０１-０１" },
    { label: "不存在的日期", value: "2027-02-30" },
    { label: "斜杠分隔", value: "2027/01/01" },
  ])("$label：校验失败", ({ value }) => {
    expect(parseIdentityExpiresOn(value, now)).toBeNull();
  });
});

// 工作权利类型与护照签发国（#2753）：只认白名单值的整串原样匹配，
// other_visa 是合法输入但被业务拒绝（unsupported），与校验失败分开。
// 拼合法值的写法与上面 identityCategories 的口径一致。
describe("parseWorkRightsType × 恶意输入用例集", () => {
  it("合法值原样通过（对照组）；other_visa 走业务拒绝不在这里", () => {
    expect(parseWorkRightsType("citizen")).toBe("citizen");
    expect(parseWorkRightsType("resident_visa")).toBe("resident_visa");
    expect(parseWorkRightsType("open_work_visa")).toBe("open_work_visa");
    expect(parseWorkRightsType("other_visa")).toBe("other_visa");
  });

  describe.each(identityCategories)("%s", (_name, cases) => {
    it.each(aroundValid("citizen", cases))("$label：校验失败", ({ value }) => {
      expect(parseWorkRightsType(value)).toBeNull();
    });
  });

  it.each(nonStrings)("nonStrings $label：校验失败，不抛错", ({ value }) => {
    expect(parseWorkRightsType(value)).toBeNull();
  });

  it.each([
    { label: "大小写不同", value: "Citizen" },
    { label: "合法值数组", value: ["citizen"] },
    { label: "other_visa 拼接", value: "other_visaextra" },
  ])("$label：校验失败", ({ value }) => {
    expect(parseWorkRightsType(value)).toBeNull();
  });
});

describe("parsePassportCountry × 恶意输入用例集", () => {
  it("合法值原样通过（对照组）", () => {
    expect(parsePassportCountry("nz")).toBe("nz");
    expect(parsePassportCountry("au")).toBe("au");
    expect(parsePassportCountry("other")).toBe("other");
  });

  describe.each(identityCategories)("%s", (_name, cases) => {
    it.each(aroundValid("nz", cases))("$label：校验失败", ({ value }) => {
      expect(parsePassportCountry(value)).toBeNull();
    });
  });

  it.each(nonStrings)("nonStrings $label：校验失败，不抛错", ({ value }) => {
    expect(parsePassportCountry(value)).toBeNull();
  });

  it.each([
    { label: "大小写不同", value: "NZ" },
    { label: "全角字母", value: "ｎｚ" },
    { label: "合法值数组", value: ["nz"] },
  ])("$label：校验失败", ({ value }) => {
    expect(parsePassportCountry(value)).toBeNull();
  });
});

// 临时不可用日期（#3112）：格式校验先挡控制字符、非 ASCII 近形、空 /
// 超长与非法类型，再由范围检查（today ≤ date ≤ today+365）挡语义。
// 合法值的对照组与边界（今天 / 第 365 天 / 昨天 / 第 366 天）在
// app/worker/unavailable-dates.test.ts。
describe("parseUnavailableDate × 恶意输入用例集", () => {
  const today = "2027-01-13";

  it("合法日期原样通过（对照组）", () => {
    expect(parseUnavailableDate("2027-01-13", today)).toEqual({
      ok: true,
      date: "2027-01-13",
    });
    expect(parseUnavailableDate("2028-01-12", today)).toEqual({
      ok: true,
      date: "2028-01-12",
    });
  });

  it.each(controlChars)("controlChars $label：校验失败，不抛错", ({ value }) => {
    expect(parseUnavailableDate(value, today)).toEqual({
      ok: false,
      error: "format",
    });
  });

  it.each(nonAsciiLookalikes)(
    "nonAsciiLookalikes $label：校验失败，不抛错",
    ({ value }) => {
      expect(parseUnavailableDate(value, today)).toEqual({
        ok: false,
        error: "format",
      });
    },
  );

  it.each(emptyAndLong)("emptyAndLong $label：校验失败，不抛错", ({ value }) => {
    expect(parseUnavailableDate(value, today)).toEqual({
      ok: false,
      error: "format",
    });
  });

  it.each(nonStrings)("nonStrings $label：校验失败，不抛错", ({ value }) => {
    expect(parseUnavailableDate(value, today)).toEqual({
      ok: false,
      error: "format",
    });
  });

  it.each([
    { label: "全角数字", value: "２０２７-０１-１３" },
    { label: "不存在的日期", value: "2027-02-30" },
    { label: "斜杠分隔", value: "2027/01/13" },
    { label: "日期部分越界", value: "2027-13-01" },
  ])("$label：校验失败", ({ value }) => {
    expect(parseUnavailableDate(value, today)).toEqual({
      ok: false,
      error: "format",
    });
  });

  it("反斜杠与协议形式：格式非法", () => {
    for (const { value } of [...slashBackslash, ...protocolAndAt]) {
      expect(parseUnavailableDate(value, today)).toEqual({
        ok: false,
        error: "format",
      });
    }
  });
});
