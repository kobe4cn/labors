// 恶意发起理由字段的共用解析 × 共用恶意输入用例集（#2175）：理由是
// 单行文本，parseStrictText 在路由层一步拒掉 TAB / LF / CR 与其他控制
// 字符并按错误码给字段错误，core 的 parseBadFaithReason 只作兜底。写法
// 照 app/requester/reject-form.test.ts：每个校验一个 describe、每个类别
// 一个 it.each。反斜杠、`//` 开头、全角字符与中文是正常文本，照原样放行。
import { describe, expect, it } from "vitest";

import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import type { TextErrorCode } from "../core/text-fields";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  badFaithReasonErrorKey,
  parseBadFaithReasonField,
} from "./bad-faith-reason";

type ParseResult = { text?: string; error?: TextErrorCode };

function errorOf(raw: unknown): TextErrorCode {
  const parsed = parseBadFaithReasonField(raw);
  expect(parsed).toHaveProperty("error");
  return (parsed as { error: TextErrorCode }).error;
}

describe("parseBadFaithReasonField × 恶意输入用例集", () => {
  it.each(controlChars)(
    "$label：夹在文本中间回 invalidCharacters",
    ({ value }) => {
      // 单独的 TAB / LF / CR trim 后是空串，走 required（见下）；夹在
      // 文本中间才能测出「控制字符本身被拒」。
      expect(errorOf(`a${value}b`)).toBe("invalidCharacters");
    },
  );

  it.each(controlChars.filter((c) => ["\t", "\n", "\r"].includes(c.value)))(
    "单独的 $label：trim 后是空串，回 required",
    ({ value }) => {
      expect(errorOf(value)).toBe("required");
    },
  );

  it.each(emptyAndLong)("$label：required / tooLong", ({ value }) => {
    expect(errorOf(value)).toBe(value.trim() === "" ? "required" : "tooLong");
  });

  // 非字符串按 required 处理：formData.get 拿到 File（篡改的请求体）
  // 或键缺失时 singleString 给 null，其余形态到不了解析层，直接传进来
  // 也一样拒，不做类型强转。
  it.each(nonStrings)("$label：非字符串回 required", ({ value }) => {
    expect(errorOf(value)).toBe("required");
  });

  // 反斜杠、`//` 开头、全角 / 近形斜杠与中文在理由里是正常文本：照原样
  // 放行（前两类取共用用例集，不在这里另抄一份）。
  it.each([
    ...slashBackslash,
    ...nonAsciiLookalikes,
    { label: "中文理由", value: "角落没打扫干净" },
  ])("$label：正常文本，照原样放行", ({ value }) => {
    const parsed = parseBadFaithReasonField(value);
    expect(parsed).toEqual({ text: value });
  });

  it(`超长上限取 MAX_REJECTION_REASON_LENGTH（${MAX_REJECTION_REASON_LENGTH + 1} 字回 tooLong，恰好 ${MAX_REJECTION_REASON_LENGTH} 字放行）`, () => {
    expect(errorOf("x".repeat(MAX_REJECTION_REASON_LENGTH + 1))).toBe(
      "tooLong",
    );
    expect(
      parseBadFaithReasonField("x".repeat(MAX_REJECTION_REASON_LENGTH)),
    ).toEqual({ text: "x".repeat(MAX_REJECTION_REASON_LENGTH) });
  });
});

describe("badFaithReasonErrorKey", () => {
  // 三个错误码各映射到对应键：裁决表单与撤销表单共用同一组文案键，
  // 缺键或写错键是编译错误（MessageKey），这里锁运行时的对应关系。
  it.each([
    ["required", "operator.disputeEvidence.badFaithReason.error.required"],
    [
      "invalidCharacters",
      "operator.disputeEvidence.badFaithReason.error.invalidCharacters",
    ],
    ["tooLong", "operator.disputeEvidence.badFaithReason.error.tooLong"],
  ] as const)("错误码 %s 映射到文案键 %s", (code, key) => {
    expect(badFaithReasonErrorKey(code)).toBe(key);
  });
});
