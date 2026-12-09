// 共用恶意输入用例集（#119）对 4 个不可信输入校验函数的接线验证：
// 每个函数一个 describe、每个类别一个 it.each，断言「回落到安全值或
// 校验失败」，不抛未处理异常、不原样放行。session.server 会连带 import
// repository.server，这里照 app/auth/session.server.test.ts 的写法先
// mock 再动态 import，避免真去连 PostgreSQL。
import { beforeEach, describe, expect, it, vi } from "vitest";

import { normalizePhone } from "../auth/otp";
import { InMemoryRepository } from "../core/fakes";
import { resolveLang } from "../i18n";
import { isValidPhotoRef } from "../photos/disk-photo-store";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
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

  // 控制字符类：TAB/LF/CR/VT/FF 属于 \s，会被规范化先剥掉（"021\t1234567"
  // 是合法输入），所以断言写成「返回 undefined，或返回值只含数字和 +、
  // 不含任何控制字符」；NUL、DEL 不是 \s，规范化剥不掉，必须 undefined。
  it.each(controlChars)(
    "$label：undefined，或只含数字和 + 且不含任何控制字符",
    ({ label, value }) => {
      const result = normalizePhone(value);
      if (label.startsWith("NUL") || label.startsWith("DEL")) {
        expect(result).toBeUndefined();
        return;
      }
      if (result !== undefined) {
        expect(result).toMatch(/^[0-9+]+$/);
        expect(/[\u0000-\u001f\u007f]/.test(result)).toBe(false);
      }
    },
  );
});
