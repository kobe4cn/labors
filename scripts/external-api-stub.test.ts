// 进程内外部服务桩（#1358，#1302 的 E2）的测试：真连接 127.0.0.1 的桩，
// 走 fetch 断言它的 HTTP 契约；另有一组让真实的接线（getServerAddressLookup）
// 和真实的 AddressFinder 适配器打到桩上，证明 e2e / smoke:prod 配上
// addressFinderEnv(stub) 之后「补全开启、上游一律失败」——这正是 e2e 里
// 「候选为 0、手填地址照常往下走」的前提。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closeServerAddressLookup,
  getServerAddressLookup,
  isAddressLookupConfigured,
  unavailableAddressLookup,
} from "../app/address/address-lookup.server";
import { parseApiBaseUrl } from "../app/config/api-base-url";
import {
  addressFinderEnv,
  type ExternalApiRouteHandler,
  startExternalApiStub,
  type ExternalApiStub,
} from "./external-api-stub";

let stub: ExternalApiStub;

beforeEach(async () => {
  stub = await startExternalApiStub();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  closeServerAddressLookup();
  await stub.close();
});

/** POST / PUT / PATCH 以外不带请求体（fetch 不允许 GET 带体）。 */
function request(
  method: "GET" | "POST" | "PUT",
  pathAndQuery: string,
  body?: string,
): Promise<Response> {
  return fetch(stub.baseUrl + pathAndQuery, {
    method,
    body: method === "GET" ? undefined : body,
  });
}

describe("外部服务桩：没注册路由的请求（上游不可用）", () => {
  it.each([
    ["GET", "/api/nz/address/autocomplete"],
    ["POST", "/language/translate/v2"],
    ["PUT", "/anything/nested"],
  ] as const)("%s 任何路径都回 503，响应体是固定文案", async (method, path) => {
    const response = await request(method, path, "request body");
    expect(response.status).toBe(503);
    expect(await response.text()).toBe(
      "外部服务桩：这个路径没有注册路由，按上游不可用回 503",
    );
  });

  it("响应体不回显查询串：查询参数里有 key 也不带出来", async () => {
    const response = await request(
      "GET",
      "/api/nz/address/autocomplete?key=fake-key&q=1+Queen+St",
    );
    const body = await response.text();
    expect(body).not.toContain("fake-key");
    expect(body).not.toContain("1+Queen");
  });
});

describe("外部服务桩：记录收到的请求", () => {
  it("只记 pathname，不记查询串", async () => {
    await request(
      "GET",
      "/api/nz/address/autocomplete?secret=not-recorded&q=1+Queen",
    );
    await request("GET", "/api/nz/address/metadata?pxid=1");
    expect(stub.requests).toEqual([
      "/api/nz/address/autocomplete",
      "/api/nz/address/metadata",
    ]);
    expect(JSON.stringify(stub.requests)).not.toContain("not-recorded");
  });

  it("控制路由 GET /__stub/requests 返回记录的 JSON 数组", async () => {
    await request("GET", "/api/nz/address/autocomplete?q=1");
    const response = await request("GET", "/__stub/requests");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(await response.json()).toEqual(["/api/nz/address/autocomplete"]);
  });

  it("控制路径下的请求不记录：读多少次记录都不变", async () => {
    await request("GET", "/api/nz/address/autocomplete?q=1");
    await request("GET", "/__stub/requests");
    await request("GET", "/__stub/requests");
    expect(stub.requests).toEqual(["/api/nz/address/autocomplete"]);
  });

  it("控制路径下只认 GET /__stub/requests：别的回 404，同样不记录、不回 503", async () => {
    const postResponse = await request("POST", "/__stub/requests", "{}");
    expect(postResponse.status).toBe(404);
    const unknownResponse = await request("GET", "/__stub/reset");
    expect(unknownResponse.status).toBe(404);
    expect(stub.requests).toEqual([]);
  });
});

describe("外部服务桩：route 注册的路由", () => {
  it("注册后请求交给它处理：状态码、Content-Type、响应体原样返回", async () => {
    stub.route("/api/nz/address/autocomplete", ({ url }) => ({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({ echoed: url.searchParams.get("q") }),
    }));
    const response = await request(
      "GET",
      "/api/nz/address/autocomplete?q=1+Queen+St",
    );
    expect(response.status).toBe(201);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ echoed: "1 Queen St" });
  });

  it("处理函数拿得到方法、查询参数和请求体的字节", async () => {
    const body = new TextEncoder().encode("héllo\u0000");
    const handler = vi.fn<ExternalApiRouteHandler>(() => ({ body: "ok" }));
    stub.route("/language/translate/v2", handler);
    await fetch(stub.baseUrl + "/language/translate/v2?alt=json", {
      method: "POST",
      body,
    });
    expect(handler).toHaveBeenCalledTimes(1);
    const received = handler.mock.calls[0]?.[0];
    expect(received?.method).toBe("POST");
    expect(received?.url.searchParams.get("alt")).toBe("json");
    expect(Buffer.from(received?.body ?? []).equals(Buffer.from(body))).toBe(
      true,
    );
  });

  it("不写 status 时回 200", async () => {
    stub.route("/ok", () => ({ body: "fine" }));
    const response = await request("GET", "/ok");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("fine");
  });

  it("只对注册的那个 pathname 生效：别的路径照旧 503", async () => {
    stub.route("/api/nz/address/autocomplete", () => ({ body: "{}" }));
    expect((await request("GET", "/api/nz/address/autocomplete?q=1")).status).toBe(200);
    expect(
      (await request("GET", "/api/nz/address/autocomplete/extra")).status,
    ).toBe(503);
    expect((await request("GET", "/api/nz/address/metadata?pxid=1")).status).toBe(503);
  });

  it("注册路由的请求同样记入 requests", async () => {
    stub.route("/api/nz/address/autocomplete", () => ({ body: "{}" }));
    await request("GET", "/api/nz/address/autocomplete?q=1");
    expect(stub.requests).toEqual(["/api/nz/address/autocomplete"]);
  });

  it("处理函数抛错时回 500，桩不崩：之后的请求照常处理", async () => {
    stub.route("/boom", () => {
      throw new Error("handler blew up, message must not leak");
    });
    const response = await request("GET", "/boom");
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("外部服务桩：路由处理函数抛错");
    expect(stub.requests).toEqual(["/boom"]);
    expect((await request("GET", "/other")).status).toBe(503);
  });
});

describe("外部服务桩：生命周期", () => {
  it("baseUrl 是 127.0.0.1 上的 http 地址", () => {
    const url = new URL(stub.baseUrl);
    expect(url.protocol).toBe("http:");
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.pathname).toBe("/");
  });

  it("close 可以重复调；关掉后不再监听", async () => {
    await stub.close();
    await expect(stub.close()).resolves.toBeUndefined();
    await expect(request("GET", "/__stub/requests")).rejects.toThrow();
  });
});

describe("addressFinderEnv", () => {
  it("三个值都不是空串（生产组装把空串当成「没配」），上游地址就是桩", () => {
    const env = addressFinderEnv(stub);
    expect(env.ADDRESSFINDER_KEY.length).toBeGreaterThan(0);
    expect(env.ADDRESSFINDER_SECRET.length).toBeGreaterThan(0);
    expect(env.ADDRESSFINDER_SECRET).not.toBe(env.ADDRESSFINDER_KEY);
    expect(env.ADDRESSFINDER_API_BASE).toBe(stub.baseUrl);
    // 接线处原样过 parseApiBaseUrl（先 trim）：桩地址必须被它放行。
    expect(
      parseApiBaseUrl(
        "ADDRESSFINDER_API_BASE",
        env.ADDRESSFINDER_API_BASE.trim(),
      )?.origin,
    ).toBe(stub.baseUrl);
  });

  it("配上这组变量后补全开启：真实适配器打到桩，两个端点都得到 { ok: false }", async () => {
    const env = addressFinderEnv(stub);
    for (const [name, value] of Object.entries(env)) {
      vi.stubEnv(name, value);
    }
    expect(isAddressLookupConfigured()).toBe(true);
    const lookup = getServerAddressLookup();
    expect(lookup).not.toBe(unavailableAddressLookup);
    expect(await lookup.suggest("1 Queen")).toEqual({ ok: false });
    expect(await lookup.details("pxid-1")).toEqual({ ok: false });
    // 桩收到了两个上游请求，记录里没有查询串里的 key 和地址。
    expect(stub.requests).toEqual([
      "/api/nz/address/autocomplete",
      "/api/nz/address/metadata",
    ]);
  });
});
