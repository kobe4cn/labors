// 发放 Bonus 表单的预填解析 × 共用恶意输入用例集（#2872）：名单页链接
// 带来的 workerId / reason 查询参数是不可信输入，形状不合法一律回落空串
//（表单保持空白，财务手填；金额不预填，ADR 0004 边界 2），页面不 400。
// 写法照 app/operator/bad-faith-reason.test.ts：每个函数一个 describe、
// 每个类别一个 it.each。
import { describe, expect, it } from "vitest";

import { MAX_ADDITIONAL_BONUS_REASON_LENGTH } from "../core/additional-bonus";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  bonusPrefillFrom,
  prefillReason,
  prefillWorkerId,
} from "./bonus-prefill";

describe("prefillWorkerId × 恶意输入用例集", () => {
  it.each(controlChars)("$label：不预填", ({ value }) => {
    expect(prefillWorkerId(value)).toBe("");
  });

  it.each(slashBackslash)("$label：不预填", ({ value }) => {
    expect(prefillWorkerId(value)).toBe("");
  });

  it.each(protocolAndAt)("$label：不预填", ({ value }) => {
    expect(prefillWorkerId(value)).toBe("");
  });

  it.each(nonAsciiLookalikes)("$label：不预填", ({ value }) => {
    expect(prefillWorkerId(value)).toBe("");
  });

  it.each(emptyAndLong)("$label：不预填", ({ value }) => {
    expect(prefillWorkerId(value)).toBe("");
  });

  // 非字符串在 URLSearchParams 里造不出来（值都是字符串），直接打在
  // prefillWorkerId 上——这正是它接受 unknown 的原因；合法 id 一例放行
  //（形状同种子账号 worker-1）。
  it.each(nonStrings)("$label：不预填", ({ value }) => {
    expect(prefillWorkerId(value)).toBe("");
  });

  it("合法的 Worker id 原样放行", () => {
    expect(prefillWorkerId("worker-1")).toBe("worker-1");
  });
});

describe("prefillReason × 恶意输入用例集", () => {
  // 验收标准「原因含控制字符一律不预填」：比 action 的 parseFreeText 严
  // 一档（TAB/LF/CR 也清空）——预填只能来自名单页自己生成的单行文案，
  // URL 里出现换行就是手拼的地址。空串 / 只有空白 / 超长同样回落空串。
  it.each(controlChars)("$label：不预填", ({ value }) => {
    expect(prefillReason(value)).toBe("");
  });

  it.each(emptyAndLong)("$label：不预填", ({ value }) => {
    expect(prefillReason(value)).toBe("");
  });

  it.each(nonStrings)("$label：不预填", ({ value }) => {
    expect(prefillReason(value)).toBe("");
  });

  // 斜杠、@、非 ASCII 近形字符在原因里是正常文本：照原样放行（action
  // 也收，只是预填这一层不额外拒）。
  it.each([...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
    "$label：正常文本，照原样放行",
    ({ value }) => {
      expect(prefillReason(value)).toBe(value);
    },
  );

  it(`超长上限取 MAX_ADDITIONAL_BONUS_REASON_LENGTH（${MAX_ADDITIONAL_BONUS_REASON_LENGTH} 字放行、${MAX_ADDITIONAL_BONUS_REASON_LENGTH + 1} 字不预填）`, () => {
    const ok = "x".repeat(MAX_ADDITIONAL_BONUS_REASON_LENGTH);
    expect(prefillReason(ok)).toBe(ok);
    expect(prefillReason(ok + "x")).toBe("");
  });
});

describe("bonusPrefillFrom", () => {
  it("合法的 workerId 与 reason 都预填", () => {
    expect(
      bonusPrefillFrom(
        new URLSearchParams({
          workerId: "worker-1",
          reason: "2026-12 monthly performance bonus",
        }),
      ),
    ).toEqual({
      workerId: "worker-1",
      reason: "2026-12 monthly performance bonus",
    });
  });

  it("重复键那一项不预填，另一项保留", () => {
    expect(
      bonusPrefillFrom(
        new URLSearchParams([
          ["workerId", "worker-1"],
          ["workerId", "worker-2"],
        ]),
      ),
    ).toEqual({ workerId: "", reason: "" });
    expect(
      bonusPrefillFrom(
        new URLSearchParams([
          ["workerId", "worker-1"],
          ["reason", "a"],
          ["reason", "b"],
        ]),
      ),
    ).toEqual({ workerId: "worker-1", reason: "" });
  });

  it("原因含 LF（%0A）只清原因，Worker 保留", () => {
    expect(
      bonusPrefillFrom(
        new URLSearchParams({ workerId: "worker-1", reason: "a\nb" }),
      ),
    ).toEqual({ workerId: "worker-1", reason: "" });
  });
});
