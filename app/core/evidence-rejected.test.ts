// EvidenceRejectedError / isEvidenceRejectedError（#404）：照片证据被拒的
// 固定错误码与类型守卫。后面的票（完工张数、Check-in 张数、拍摄时间
// 核对）由 Core 命令抛这个错误类，路由按守卫返回 400——守卫必须挡住
// 三类输入：真实例（instanceof）、resetModules 后同 name 的实例（兜底）、
// 以及绝不误判的无关错误与非 Error 值。
import { describe, expect, it } from "vitest";

import {
  EvidenceRejectedError,
  isEvidenceRejectedError,
  type EvidenceRejectedCode,
} from "./evidence-rejected";

describe("EvidenceRejectedError", () => {
  it.each([
    "tooFewPhotos",
    "capturedOutOfWindow",
    "capturedAtMissing",
  ] as const satisfies EvidenceRejectedCode[])(
    "错误码 %s：守卫认出，code 原样保留",
    (code) => {
      const error = new EvidenceRejectedError(code);
      expect(isEvidenceRejectedError(error)).toBe(true);
      expect(error.code).toBe(code);
      // 错误文案是固定集合里的英文诊断，不拼任何提交值。
      expect(error.message).toMatch(/\S/);
    },
  );

  it("name 是全仓唯一的 EvidenceRejectedError", () => {
    expect(new EvidenceRejectedError("tooFewPhotos").name).toBe(
      "EvidenceRejectedError",
    );
  });
});

describe("isEvidenceRejectedError：instanceof 失效时按 name 兜底", () => {
  it("同 name 的普通 Error（vi.resetModules 后跨模块实例的场景）", () => {
    const error = new Error("photo count is below the category minimum");
    error.name = "EvidenceRejectedError";
    expect(isEvidenceRejectedError(error)).toBe(true);
  });

  it.each([
    ["无关错误", new Error("boom")],
    ["同名前缀的其他错误类", named("EvidenceRejectedErrorTypo")],
    ["非 Error 字符串", "EvidenceRejectedError"],
    ["数字", 42],
    ["null", null],
    ["undefined", undefined],
    ["空对象", {}],
  ])("%s：不是照片证据被拒", (_label, error) => {
    expect(isEvidenceRejectedError(error)).toBe(false);
  });
});

/** 造一个带指定 name 的普通 Error（错误文案无关紧要）。 */
function named(name: string): Error {
  const error = new Error("unrelated");
  error.name = name;
  return error;
}
