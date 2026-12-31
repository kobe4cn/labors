// rejectCrossSitePost 的站点来源（#74 review 第 2 轮）：生产在反向代理后面，
// request.url 是 http://<Host>，站点来源必须取 APP_ORIGIN；生产缺值或值
// 不是纯 origin（带路径、查询、userinfo）时直接抛错，不静默回退。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { rejectCrossSitePost } from "./http.server";

function post(url: string, origin: string): Request {
  return new Request(url, { method: "POST", headers: { Origin: origin } });
}

/** 任意头的 POST：无 Origin / Referer、Sec-Fetch-Site 组合的用例用。 */
function postWithHeaders(url: string, headers: Record<string, string>): Request {
  return new Request(url, { method: "POST", headers });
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
    // 空串按没配算；不 stub 成 undefined：那样会读宿主机 .env 补回真值（#1551）。
    vi.stubEnv("APP_ORIGIN", "");
    expect(rejectCrossSitePost(post("http://x/login", "http://x"))).toBeUndefined();
    expect(rejectCrossSitePost(post("http://x/login", "https://evil.example"))?.status).toBe(403);
  });

  it("生产环境没设 APP_ORIGIN：抛错", () => {
    vi.stubEnv("PROD", true);
    // 空串按没配算；不 stub 成 undefined：那样会读宿主机 .env 补回真值（#1551）。
    vi.stubEnv("APP_ORIGIN", "");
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

// #1067：修改类 POST「拿不到同源证据就拒绝」——两个头都没有时只有
// Sec-Fetch-Site: same-origin（浏览器明确声明同源）才放行。
// 开发 / 测试没设 APP_ORIGIN：本站回退到 request.url 的 origin（http://x）。
describe("无 Origin/Referer 时的判定", () => {
  beforeEach(() => {
    // 空串按没配算；不 stub 成 undefined：那样会读宿主机 .env 补回真值（#1551）。
    vi.stubEnv("APP_ORIGIN", "");
  });

  it("无 Origin、无 Referer → 403", () => {
    expect(rejectCrossSitePost(postWithHeaders("http://x/login", {}))?.status).toBe(403);
  });

  it("无 Origin、无 Referer、Sec-Fetch-Site: same-origin → 放行", () => {
    expect(
      rejectCrossSitePost(
        postWithHeaders("http://x/login", { "Sec-Fetch-Site": "same-origin" }),
      ),
    ).toBeUndefined();
  });

  it.each(["cross-site", "same-site", "none"])(
    "Sec-Fetch-Site: %s 且无 Origin、无 Referer → 403",
    (value) => {
      expect(
        rejectCrossSitePost(
          postWithHeaders("http://x/login", { "Sec-Fetch-Site": value }),
        )?.status,
      ).toBe(403);
    },
  );

  it("外站 Origin + Sec-Fetch-Site: same-origin → 403（Sec-Fetch-Site 不能覆盖 Origin）", () => {
    expect(
      rejectCrossSitePost(
        postWithHeaders("http://x/login", {
          Origin: "https://evil.example",
          "Sec-Fetch-Site": "same-origin",
        }),
      )?.status,
    ).toBe(403);
  });

  it('Origin: ""（存在但为空）→ 403，不落到 Referer', () => {
    expect(
      rejectCrossSitePost(
        postWithHeaders("http://x/login", { Origin: "", Referer: "http://x/page" }),
      )?.status,
    ).toBe(403);
  });

  it("Origin 无法解析 + 同站 Referer → 403（Origin 存在时不回退看 Referer）", () => {
    expect(
      rejectCrossSitePost(
        postWithHeaders("http://x/login", { Origin: "null", Referer: "http://x/page" }),
      )?.status,
    ).toBe(403);
  });

  it("Referer 无法解析 + Sec-Fetch-Site: same-origin → 403（Referer 存在时不看 Sec-Fetch-Site）", () => {
    expect(
      rejectCrossSitePost(
        postWithHeaders("http://x/login", {
          Referer: "not a url",
          "Sec-Fetch-Site": "same-origin",
        }),
      )?.status,
    ).toBe(403);
  });
});

// #3637：资源路由（/lang、/logout）传 crossOriginStatus: 400，与 React Router
// 对 UI 路由 action 的 CSRF 检查回 400 一致（PERM-040、#3632）。只有「有
// Origin 且能证明是跨站」（null、解析成功但不同）用传入的拒绝码；拿不到
// 同源证据（空串、解析不了的 Origin、外站 Referer、两头都无）仍 403，
// 不放宽任何拒绝条件。
describe("crossOriginStatus: 400（资源路由）", () => {
  beforeEach(() => {
    // 空串按没配算；不 stub 成 undefined：那样会读宿主机 .env 补回真值（#1551）。
    vi.stubEnv("APP_ORIGIN", "");
  });

  function reject400(request: Request): Response | undefined {
    return rejectCrossSitePost(request, { crossOriginStatus: 400 });
  }

  it("外站 Origin → 400，空响应体", async () => {
    const rejected = reject400(post("http://x/lang", "https://evil.example"));
    expect(rejected?.status).toBe(400);
    expect(await rejected?.text()).toBe("");
  });

  it('Origin: null → 400', () => {
    expect(reject400(postWithHeaders("http://x/lang", { Origin: "null" }))?.status).toBe(400);
  });

  it("同源 Origin → 放行", () => {
    expect(reject400(post("http://x/lang", "http://x"))).toBeUndefined();
  });

  it("外站 Referer（无 Origin）→ 仍 403", () => {
    expect(
      reject400(postWithHeaders("http://x/lang", { Referer: "https://evil.example/page" }))
        ?.status,
    ).toBe(403);
  });

  it("无 Origin、无 Referer → 仍 403", () => {
    expect(reject400(postWithHeaders("http://x/lang", {}))?.status).toBe(403);
  });

  it('Origin: ""（存在但为空）→ 仍 403', () => {
    expect(reject400(postWithHeaders("http://x/lang", { Origin: "" }))?.status).toBe(403);
  });

  it("Origin 无法解析 → 仍 403", () => {
    expect(reject400(postWithHeaders("http://x/lang", { Origin: "not a url" }))?.status).toBe(403);
  });

  it("不传参数：外站 Origin 与 Origin: null 仍 403（默认行为不变）", () => {
    expect(rejectCrossSitePost(post("http://x/lang", "https://evil.example"))?.status).toBe(403);
    expect(
      rejectCrossSitePost(postWithHeaders("http://x/lang", { Origin: "null" }))?.status,
    ).toBe(403);
  });
});
