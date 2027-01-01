// 驳回待确认裁决的原因字段 × 共用恶意输入用例集（#3814，#3673 拆 2/3）：
// 原因必填，是单行文本。路由层这一份与 core 的 parseVerdictRejectionReason
//（app/core/dispute.ts）保持同一条规则（#3673 决定 A）：C0 控制字符与
// DEL 在 trim 之前的原串上就拒（单独一个 TAB / LF / CR 回
// invalidCharacters，不是 required），再走 parseStrictText。这一点比指引
// 写的「照抄 parseBadFaithReasonField」多一道 trim 之前的检查：core 对
// "原因\n" 这样的原串直接拒，路由层若先 trim 再查就会放行，同一个输入
// 经页面和直调 core 得到两种结果；取舍已在 issue 上留 decided 评论。
// 必填只能在路由层挡：core 把 undefined 当「不带原因」放行。写法照
// app/operator/bad-faith-reason.test.ts：每个校验一个 describe、每个类别
// 一个 it.each。反斜杠、`//` 开头、全角字符与中文是正常文本，照原样放行。
import { describe, expect, it } from "vitest";

import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import type { TextErrorCode } from "../core/text-fields";
import type { MaliciousCase } from "../test/malicious-inputs";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  parseVerdictRejectionReasonField,
  verdictRejectionReasonErrorKey,
  verdictRejectionReasonGate,
} from "./verdict-rejection-reason";

function errorOf(raw: unknown): TextErrorCode {
  const parsed = parseVerdictRejectionReasonField(raw);
  expect(parsed).toHaveProperty("error");
  return (parsed as { error: TextErrorCode }).error;
}

/** 共用用例集里三条的预期错误码（按 label 取，不从输入推）。 */
const EMPTY_AND_LONG_EXPECTED: Record<string, TextErrorCode> = {
  空串: "required",
  // 「只有空白」是 " \t "，带 TAB：控制字符先于判空。
  只有空白: "invalidCharacters",
  "超长串（10k 字符）": "tooLong",
};

const BLANK_ONLY: readonly MaliciousCase<string>[] = [
  { label: "只有空格", value: "   " },
  { label: "只有不间断空格", value: "  " },
  { label: "只有全角空格", value: "　　" },
  { label: "空格夹全角空格", value: " 　" },
];

describe("parseVerdictRejectionReasonField × 恶意输入用例集", () => {
  it.each(controlChars)("$label：回 invalidCharacters", ({ value }) => {
    // 单独一个 TAB / LF / CR 也报控制字符（同 core：控制字符在 trim 之前
    // 的原串上挡），不按 required。
    expect(errorOf(value)).toBe("invalidCharacters");
    expect(errorOf(`证据${value}不足`)).toBe("invalidCharacters");
  });

  it.each(controlChars.filter((c) => ["\t", "\n", "\r"].includes(c.value)))(
    "$label 落在首尾：trim 掉也不放行，回 invalidCharacters",
    ({ value }) => {
      expect(errorOf(`证据不足${value}`)).toBe("invalidCharacters");
      expect(errorOf(`${value}证据不足`)).toBe("invalidCharacters");
    },
  );

  it.each(emptyAndLong)("$label：回对应错误码", ({ label, value }) => {
    expect(errorOf(value)).toBe(EMPTY_AND_LONG_EXPECTED[label]);
  });

  it.each(BLANK_ONLY)("$label：trim 后是空串，回 required", ({ value }) => {
    expect(errorOf(value)).toBe("required");
  });

  // 非字符串按 required 处理：formData 里键缺失（singleString 给 null）、
  // 重复键或 File（篡改的请求体）都到不了字符串分支，不做类型强转。
  it.each(nonStrings)("$label：非字符串回 required", ({ value }) => {
    expect(errorOf(value)).toBe("required");
  });

  // 反斜杠、`//` 开头、协议、全角 / 近形斜杠与中文在原因里是正常文本：
  // 照原样放行（前几类取共用用例集，不在这里另抄一份）。
  it.each([
    ...slashBackslash,
    ...protocolAndAt,
    ...nonAsciiLookalikes,
    { label: "中文原因", value: "证据不足，需补充照片" },
  ])("$label：正常文本，照原样放行", ({ value }) => {
    expect(parseVerdictRejectionReasonField(value)).toEqual({ text: value });
  });

  it("去掉首尾空白后入库：前后各带空格的原因返回 trim 后的文本", () => {
    expect(parseVerdictRejectionReasonField("  证据不足  ")).toEqual({
      text: "证据不足",
    });
  });

  it(`超长上限取 MAX_REJECTION_REASON_LENGTH（${MAX_REJECTION_REASON_LENGTH + 1} 字回 tooLong，恰好 ${MAX_REJECTION_REASON_LENGTH} 字放行）`, () => {
    expect(errorOf("x".repeat(MAX_REJECTION_REASON_LENGTH + 1))).toBe(
      "tooLong",
    );
    expect(
      parseVerdictRejectionReasonField("x".repeat(MAX_REJECTION_REASON_LENGTH)),
    ).toEqual({ text: "x".repeat(MAX_REJECTION_REASON_LENGTH) });
    // 首尾空白不计入长度：原串 502 字、trim 后恰好 500，放行。
    expect(
      parseVerdictRejectionReasonField(
        `  ${"x".repeat(MAX_REJECTION_REASON_LENGTH)}  `,
      ),
    ).toEqual({ text: "x".repeat(MAX_REJECTION_REASON_LENGTH) });
  });
});

describe("verdictRejectionReasonGate（前端计数与按钮禁用口径）", () => {
  it.each(BLANK_ONLY.filter((c) => !c.value.includes("　")))(
    "$label：计数 0，按 empty 挡下",
    ({ value }) => {
      expect(verdictRejectionReasonGate(value)).toEqual({
        count: 0,
        blockedBy: "empty",
      });
    },
  );

  it("只有换行：trim 后长度 0，同样按 empty 挡下", () => {
    expect(verdictRejectionReasonGate("\n\n")).toEqual({
      count: 0,
      blockedBy: "empty",
    });
  });

  it("计数按 trim 后的长度：首尾空白不计", () => {
    expect(verdictRejectionReasonGate("  证据不足  ")).toEqual({
      count: 4,
      blockedBy: undefined,
    });
  });

  it(`恰好 ${MAX_REJECTION_REASON_LENGTH} 字放行，${MAX_REJECTION_REASON_LENGTH + 1} 字按 tooLong 挡下`, () => {
    expect(
      verdictRejectionReasonGate("x".repeat(MAX_REJECTION_REASON_LENGTH)),
    ).toEqual({ count: MAX_REJECTION_REASON_LENGTH, blockedBy: undefined });
    expect(
      verdictRejectionReasonGate("x".repeat(MAX_REJECTION_REASON_LENGTH + 1)),
    ).toEqual({
      count: MAX_REJECTION_REASON_LENGTH + 1,
      blockedBy: "tooLong",
    });
  });

  // 与服务端的 tooLong 同一口径：原串 502 字、trim 后恰好 500，前端不能挡。
  it(`原串 ${MAX_REJECTION_REASON_LENGTH + 2} 字、trim 后恰好 ${MAX_REJECTION_REASON_LENGTH}：放行`, () => {
    expect(
      verdictRejectionReasonGate(
        `  ${"x".repeat(MAX_REJECTION_REASON_LENGTH)}  `,
      ),
    ).toEqual({ count: MAX_REJECTION_REASON_LENGTH, blockedBy: undefined });
  });

  // 计数按 JS 字符串长度（UTF-16 码元，同 parseStrictText 的 tooLong）：
  // 251 个 emoji 是 502 个码元，与服务端一样按超长挡下。
  it("emoji 等增补平面字符每个算 2：251 个 emoji 按超长挡下", () => {
    expect(verdictRejectionReasonGate("😀".repeat(251))).toEqual({
      count: 502,
      blockedBy: "tooLong",
    });
  });
});

describe("verdictRejectionReasonErrorKey", () => {
  // 三个错误码各映射到对应键：缺键或写错键是编译错误（MessageKey），
  // 这里锁运行时的对应关系。
  it.each([
    [
      "required",
      "operator.disputeEvidence.confirm.rejectReason.error.required",
    ],
    [
      "invalidCharacters",
      "operator.disputeEvidence.confirm.rejectReason.error.invalidCharacters",
    ],
    [
      "tooLong",
      "operator.disputeEvidence.confirm.rejectReason.error.tooLong",
    ],
  ] as const)("错误码 %s 映射到文案键 %s", (code, key) => {
    expect(verdictRejectionReasonErrorKey(code)).toBe(key);
  });
});
