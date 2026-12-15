import { describe, expect, it } from "vitest";

import { isValidPhotoRef } from "./photo-ref";

// isValidPhotoRef 挡恶意输入的用例集在 app/test/malicious-inputs.test.ts；
// 这里只测形状本身。
describe("isValidPhotoRef", () => {
  it("randomUUID 生成的 ref 合法；路径穿越、旧格式、大写都不合法", () => {
    expect(isValidPhotoRef(crypto.randomUUID())).toBe(true);
    expect(isValidPhotoRef("../x")).toBe(false);
    expect(isValidPhotoRef("photo-1")).toBe(false);
    expect(isValidPhotoRef(crypto.randomUUID().toUpperCase())).toBe(false);
    // 长度对但不是十六进制：也不合法（只挡形状，不查内容）
    expect(isValidPhotoRef("zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz")).toBe(false);
  });
});
