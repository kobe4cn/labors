// rejectCrossSitePost 的站点来源（#74 review 第 2 轮）：生产在反向代理后面，
// request.url 是 http://<Host>，站点来源必须取 APP_ORIGIN；生产缺值或值
// 不是纯 origin（带路径、查询、userinfo）时直接抛错，不静默回退。
import { afterEach, describe, expect, it, vi } from "vitest";

import { rejectCrossSitePost } from "./http.server";

function post(url: string, origin: string): Request {
  return new Request(url, { method: "POST", headers: { Origin: origin } });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("rejectCrossSitePost 的站点来源", () => {
  it("设了 APP_ORIGIN：request.url 是 http、Origin 是 https 的同一 host 时放行", () => {
    vi.stubEnv("APP_ORIGIN", "https://app.example.com");
    expect(
      rejectCrossSitePost(post("http://app.example.com/login", "https://app.example.com")),
    ).toBeUndefined();
  });

  it("设了 APP_ORIGIN：其他 Origin 仍 403", () => {
    vi.stubEnv("APP_ORIGIN", "https://app.example.com");
    expect(
      rejectCrossSitePost(post("http://app.example.com/login", "https://evil.example"))?.status,
    ).toBe(403);
    // 不再信任 request.url：http 来源也不算本站。
    expect(
      rejectCrossSitePost(post("http://app.example.com/login", "http://app.example.com"))?.status,
    ).toBe(403);
  });

  it("开发 / 测试没设 APP_ORIGIN：回退到 request.url 的 origin", () => {
    vi.stubEnv("APP_ORIGIN", undefined);
    expect(rejectCrossSitePost(post("http://x/login", "http://x"))).toBeUndefined();
    expect(rejectCrossSitePost(post("http://x/login", "https://evil.example"))?.status).toBe(403);
  });

  it("生产环境没设 APP_ORIGIN：抛错", () => {
    vi.stubEnv("PROD", true);
    vi.stubEnv("APP_ORIGIN", undefined);
    expect(() =>
      rejectCrossSitePost(post("http://app.example.com/login", "https://app.example.com")),
    ).toThrow(/APP_ORIGIN/);
  });

  it("生产环境 APP_ORIGIN 为空串：抛错", () => {
    vi.stubEnv("PROD", true);
    vi.stubEnv("APP_ORIGIN", "");
    expect(() =>
      rejectCrossSitePost(post("http://app.example.com/login", "https://app.example.com")),
    ).toThrow(/APP_ORIGIN/);
  });

  it.each([
    "https://app.example.com/x",
    "https://app.example.com/",
    "https://app.example.com?a=1",
    "https://user@app.example.com",
    "app.example.com",
  ])("生产环境 APP_ORIGIN 不是纯 origin（%s）：抛错", (value) => {
    vi.stubEnv("PROD", true);
    vi.stubEnv("APP_ORIGIN", value);
    expect(() =>
      rejectCrossSitePost(post("http://app.example.com/login", "https://app.example.com")),
    ).toThrow(/APP_ORIGIN/);
  });
});
