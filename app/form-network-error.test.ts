// form-network-error 的契约（#3082，R6 IDV-012）：浏览器 fetch 网络中断
// 抛 TypeError（Chromium「Failed to fetch」/ Safari「Load failed」，文案
// 各不相同，只认类型不认 message）；服务端返回的错误（Response，含 403
// 与 302 redirect）和普通 Error 原样抛出，不能当网络错误吞掉；正常返回值
// 原样透传（同一个引用）。
import { describe, expect, it } from "vitest";

import {
  isNetworkError,
  isNetworkErrorResult,
  withNetworkError,
} from "./form-network-error";

describe("isNetworkError", () => {
  it("TypeError（含 fetch 失败的两种典型文案）返回 true", () => {
    expect(isNetworkError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isNetworkError(new TypeError("Load failed"))).toBe(true);
  });

  it("非 TypeError 返回 false：普通 Error、Response（含 redirect）、非对象", () => {
    expect(isNetworkError(new Error("boom"))).toBe(false);
    expect(isNetworkError(new Response("forbidden", { status: 403 }))).toBe(
      false,
    );
    expect(
      isNetworkError(
        new Response(null, { status: 302, headers: { Location: "/x" } }),
      ),
    ).toBe(false);
    expect(isNetworkError(undefined)).toBe(false);
    expect(isNetworkError("TypeError")).toBe(false);
  });
});

describe("withNetworkError", () => {
  it("网络错误解析成 { networkError: true }", async () => {
    await expect(
      withNetworkError(async () => {
        throw new TypeError("Failed to fetch");
      }),
    ).resolves.toEqual({ networkError: true });
    await expect(
      withNetworkError(async () => {
        throw new TypeError("Load failed");
      }),
    ).resolves.toEqual({ networkError: true });
  });

  it("Response 与普通 Error 原样抛出（同一对象）", async () => {
    const forbidden = new Response("forbidden", { status: 403 });
    await expect(
      withNetworkError(async () => {
        throw forbidden;
      }),
    ).rejects.toBe(forbidden);
    const redirect = new Response(null, {
      status: 302,
      headers: { Location: "/worker/identity" },
    });
    await expect(
      withNetworkError(async () => {
        throw redirect;
      }),
    ).rejects.toBe(redirect);
    const boom = new Error("boom");
    await expect(
      withNetworkError(async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
  });

  it("正常返回值原样透传", async () => {
    const value = { errors: { form: "alreadyPending" } };
    await expect(withNetworkError(async () => value)).resolves.toBe(value);
  });
});

// 路由 shouldRevalidate 靠它认中断结果（返回 false 不重跑 loader）。
describe("isNetworkErrorResult", () => {
  it("{ networkError: true } 返回 true", () => {
    expect(isNetworkErrorResult({ networkError: true })).toBe(true);
  });

  it("undefined、\"\"、校验错误结果返回 false", () => {
    expect(isNetworkErrorResult(undefined)).toBe(false);
    expect(isNetworkErrorResult("")).toBe(false);
    expect(
      isNetworkErrorResult({ errors: { form: "alreadyPending" } }),
    ).toBe(false);
  });
});
