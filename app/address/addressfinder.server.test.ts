// createAddressFinderLookup 的适配器契约（#828）：Key 走查询参数、
// Secret 走 Authorization 请求头（上游文档的 API key + secret 方式，
// #938 验收），URL 里仍带 Key——任何报错不能带 URL，返回值和 JSON.stringify / inspect 的结果里不能出现 Key / Secret。
// 超时、非 2xx、返回 JSON 结构不对一律 { ok: false }，不抛错。沙箱连不
// 到 AddressFinder，fetch 全部注入假实现（写法同
// app/translate/google-translator.test.ts，只是断言的是 { ok: false }）。
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAddressFinderLookup } from "./addressfinder.server";

// 测试里的 Key / Secret 用明显的假值：一旦哪条路径把它们漏进返回值
// 或日志，断言能看出来。
const KEY = "fake-addressfinder-key-DO-NOT-LEAK";
const SECRET = "fake-addressfinder-secret-DO-NOT-LEAK";

function createLookup(
  fetchMock: (input: string, init: RequestInit) => Promise<Response>,
  timeoutMs?: number,
) {
  return createAddressFinderLookup({
    key: KEY,
    secret: SECRET,
    fetch: fetchMock,
    timeoutMs,
  });
}

function completionsResponse(...completions: unknown[]): Response {
  return new Response(JSON.stringify({ completions }), { status: 200 });
}

function metadataResponse(fields: Record<string, unknown>): Response {
  return new Response(JSON.stringify(fields), { status: 200 });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createAddressFinderLookup · suggest", () => {
  it("正常路径：GET autocomplete，q / format / key 在查询参数里、secret 在 Authorization 头，completions 映射成 { id, label }", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) =>
        completionsResponse(
          { a: "1 Bayswater Lane, Bayswater, Auckland 0620", pxid: "pxid-1" },
          { a: "11 Bayswater Lane, Bayswater, Auckland 0620", pxid: "pxid-2" },
        ),
    );
    const lookup = createLookup(fetchMock);

    const result = await lookup.suggest("1 bays");

    expect(result).toEqual({
      ok: true,
      suggestions: [
        { id: "pxid-1", label: "1 Bayswater Lane, Bayswater, Auckland 0620" },
        { id: "pxid-2", label: "11 Bayswater Lane, Bayswater, Auckland 0620" },
      ],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe(
      "https://api.addressfinder.nz/api/nz/address/autocomplete",
    );
    expect(parsed.searchParams.get("q")).toBe("1 bays");
    expect(parsed.searchParams.get("format")).toBe("json");
    // Key 在查询参数里；Secret 只在 Authorization 头，不进 URL。
    expect(parsed.searchParams.get("key")).toBe(KEY);
    expect(parsed.searchParams.has("secret")).toBe(false);
    expect(url).not.toContain(SECRET);
    expect(new Headers(init.headers).get("Authorization")).toBe(SECRET);
    expect(init.method).toBeUndefined();
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal?.aborted).toBe(false);
    // 返回值里不能带凭据。
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("空白 query：不打上游，直接返回空候选", async () => {
    const fetchMock = vi.fn(async () => completionsResponse());
    const lookup = createLookup(fetchMock);

    await expect(lookup.suggest("  \t ")).resolves.toEqual({
      ok: true,
      suggestions: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("timeoutMs 传 1 时信号很快触发中止：{ ok: false }，不抛错", async () => {
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(
              Object.assign(new Error("The operation was aborted"), {
                name: "TimeoutError",
              }),
            ),
          );
        }),
    );
    const lookup = createLookup(fetchMock, 1);

    await expect(lookup.suggest("1 bays")).resolves.toEqual({ ok: false });
  });

  it("fetch 抛 AbortError / TimeoutError（网络错误）时返回 { ok: false }：原错误信息不带走", async () => {
    for (const name of ["AbortError", "TimeoutError", "Error"]) {
      const fetchMock = vi.fn(() =>
        Promise.reject(
          // fetch 的错误可能带整个 URL——Key / Secret 在查询参数里。
          Object.assign(
            new Error(`fetch failed for https://api.addressfinder.nz/?key=${KEY}&secret=${SECRET}`),
            { name },
          ),
        ),
      );
      const lookup = createLookup(fetchMock);

      await expect(lookup.suggest("1 bays")).resolves.toEqual({ ok: false });
    }
  });

  it("非 2xx 响应返回 { ok: false }：错误体可能回显凭据，不读它", async () => {
    const fetchMock = vi.fn(
      async () =>
        // 上游错误体可能回显 Key，故意放进去。
        new Response(`{"error":"invalid ${KEY} / ${SECRET}"}`, { status: 500 }),
    );
    const lookup = createLookup(fetchMock);

    const result = await lookup.suggest("1 bays");

    expect(result).toEqual({ ok: false });
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it.each([
    ["响应体不是 JSON", () => new Response("not-json{", { status: 200 })],
    ["响应体是数组", () => new Response("[]", { status: 200 })],
    ["缺 completions", () => new Response("{}", { status: 200 })],
    ["completions 不是数组", () =>
      new Response(JSON.stringify({ completions: "nope" }), { status: 200 })],
    ["completions 条目不是对象", () =>
      completionsResponse("1 Bayswater Lane")],
    ["completions 条目缺 pxid", () =>
      completionsResponse({ a: "1 Bayswater Lane, Auckland 0620" })],
    ["completions 条目缺 a", () => completionsResponse({ pxid: "pxid-1" })],
    ["completions 条目的 pxid 是数字", () =>
      completionsResponse({ a: "1 Bayswater Lane, Auckland 0620", pxid: 1 })],
  ])("2xx 但结构不对（%s）：返回 { ok: false }，不抛错", async (_label, respond) => {
    const fetchMock = vi.fn(async () => respond());
    const lookup = createLookup(fetchMock);

    await expect(lookup.suggest("1 bays")).resolves.toEqual({ ok: false });
  });
});

describe("createAddressFinderLookup · details", () => {
  it("正常路径：GET metadata，pxid / format / key 在查询参数里、secret 在 Authorization 头；street 取 a 剥掉末尾城市段 / suburb 段后的部分，suburb / city / postcode 取对应字段", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) =>
        metadataResponse({
          pxid: "pxid-1",
          a: "1 Bayswater Lane, Bayswater, Auckland 0620",
          suburb: "Bayswater",
          city: "Auckland",
          postcode: "0620",
        }),
    );
    const lookup = createLookup(fetchMock);

    const result = await lookup.details("pxid-1");

    expect(result).toEqual({
      ok: true,
      address: {
        street: "1 Bayswater Lane",
        suburb: "Bayswater",
        city: "Auckland",
        postcode: "0620",
      },
    });
    const [url, init] = fetchMock.mock.calls[0];
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe(
      "https://api.addressfinder.nz/api/nz/address/metadata",
    );
    expect(parsed.searchParams.get("pxid")).toBe("pxid-1");
    expect(parsed.searchParams.get("key")).toBe(KEY);
    expect(parsed.searchParams.has("secret")).toBe(false);
    expect(url).not.toContain(SECRET);
    expect(new Headers(init.headers).get("Authorization")).toBe(SECRET);
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("缺 suburb / city / postcode 字段（乡村地址等）按空串，street 仍取得到", async () => {
    const fetchMock = vi.fn(
      async () => metadataResponse({ a: "123 Some Road, RD 1, Kaeo 0496" }),
    );
    const lookup = createLookup(fetchMock);

    await expect(lookup.details("pxid-rd")).resolves.toEqual({
      ok: true,
      address: { street: "123 Some Road", suburb: "", city: "", postcode: "" },
    });
  });

  it.each([
    [
      "带单元号：保留单元号段，剥掉 suburb 和城市段",
      { a: "Flat 2, 10 Smith Street, Mount Eden, Auckland 1024", suburb: "Mount Eden" },
      "Flat 2, 10 Smith Street",
    ],
    [
      "suburb 名不同于城市",
      { a: "1 Queen Street, Auckland Central, Auckland 1010", suburb: "Auckland Central" },
      "1 Queen Street",
    ],
    [
      "乡村投递段 RD n，没有 suburb 字段",
      { a: "123 Some Road, RD 1, Kaeo 0496" },
      "123 Some Road",
    ],
    [
      "正常路径",
      { a: "1 Bayswater Lane, Bayswater, Auckland 0620", suburb: "Bayswater" },
      "1 Bayswater Lane",
    ],
    [
      "suburb 比较不区分大小写",
      { a: "1 Bayswater Lane, BAYSWATER, Auckland 0620", suburb: "Bayswater" },
      "1 Bayswater Lane",
    ],
  ])("street 从 a 末尾剥掉非街道段（%s）", async (_label, fields, street) => {
    const fetchMock = vi.fn(async () => metadataResponse(fields));
    const lookup = createLookup(fetchMock);

    const result = await lookup.details("pxid-1");

    expect(result).toMatchObject({ ok: true, address: { street } });
  });

  it("空白 id：不打上游，返回 { ok: false }", async () => {
    const fetchMock = vi.fn(async () => metadataResponse({}));
    const lookup = createLookup(fetchMock);

    await expect(lookup.details("  ")).resolves.toEqual({ ok: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("timeoutMs 传 1 时信号很快触发中止：{ ok: false }，不抛错", async () => {
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(
              Object.assign(new Error("The operation was aborted"), {
                name: "TimeoutError",
              }),
            ),
          );
        }),
    );
    const lookup = createLookup(fetchMock, 1);

    await expect(lookup.details("pxid-1")).resolves.toEqual({ ok: false });
  });

  it("非 2xx 响应返回 { ok: false }：错误体可能回显凭据，不读它", async () => {
    const fetchMock = vi.fn(
      async () => new Response(`{"error":"invalid ${KEY}"}`, { status: 403 }),
    );
    const lookup = createLookup(fetchMock);

    const result = await lookup.details("pxid-1");

    expect(result).toEqual({ ok: false });
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it.each([
    ["响应体不是 JSON", () => new Response("<html>", { status: 200 })],
    ["缺 a", () => metadataResponse({ suburb: "Bayswater", city: "Auckland" })],
    ["a 不是字符串", () => metadataResponse({ a: 42 })],
    ["a 没有逗号（分不出街道部分）", () => metadataResponse({ a: "1 Bayswater Lane" })],
    ["a 只有 suburb 和城市段（剥完是空串）", () => metadataResponse({ a: "Bayswater, Auckland 0620", suburb: "Bayswater" })],
    ["a 的街道部分是空白", () => metadataResponse({ a: "  , Bayswater, Auckland 0620", suburb: "Bayswater" })],
  ])("2xx 但结构不对（%s）：返回 { ok: false }，不抛错", async (_label, respond) => {
    const fetchMock = vi.fn(async () => respond());
    const lookup = createLookup(fetchMock);

    await expect(lookup.details("pxid-1")).resolves.toEqual({ ok: false });
  });
});

describe("createAddressFinderLookup · 凭据不泄露", () => {
  it("Key / Secret 不出现在实例的 inspect / JSON 里（断言 diff、日志打印对象时不泄露）", async () => {
    const { inspect } = await import("node:util");
    const fetchMock = vi.fn(
      async () =>
        metadataResponse({
          a: "1 Bayswater Lane, Bayswater, Auckland 0620",
          suburb: "Bayswater",
          city: "Auckland",
          postcode: "0620",
        }),
    );
    const lookup = createLookup(fetchMock);

    // 闭包持有凭据：对象自身（含 inspect 的 getter 链）打印不出来。
    expect(inspect(lookup, { showHidden: true, depth: 5 })).not.toContain(KEY);
    expect(inspect(lookup, { showHidden: true, depth: 5 })).not.toContain(SECRET);
    expect(JSON.stringify(lookup)).not.toContain(KEY);
    expect(JSON.stringify(lookup)).not.toContain(SECRET);
  });
});

describe("createAddressFinderLookup · 查询编码与日志（#938 验收补测）", () => {
  it("query 含 & # % + = 等字符：q 原样编码进一个参数，不会拆出或覆盖 key / format", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      completionsResponse(),
    );
    const lookup = createLookup(fetchMock);
    const query = "1 a&key=evil&format=xml#frag 50% + b";

    await lookup.suggest(query);

    const [url] = fetchMock.mock.calls[0];
    const parsed = new URL(url);
    expect(parsed.hash).toBe("");
    expect(parsed.searchParams.get("q")).toBe(query);
    expect(parsed.searchParams.getAll("key")).toEqual([KEY]);
    expect(parsed.searchParams.getAll("format")).toEqual(["json"]);
  });

  it("成功和各种失败路径都不写 console：地址原文、Key、Secret 不进日志", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (method) => vi.spyOn(console, method).mockImplementation(() => {}),
    );
    try {
      const query = "1 Bayswater Lane private-address-marker";
      const responses: Array<() => Promise<Response>> = [
        async () => completionsResponse({ a: "1 Bayswater Lane", pxid: "p" }),
        async () => new Response("upstream echo", { status: 500 }),
        async () => new Response("not json", { status: 200 }),
        async () => {
          throw new Error(`fetch failed ?key=${KEY} ${SECRET} ${query}`);
        },
      ];
      for (const respond of responses) {
        const lookup = createLookup(vi.fn(respond));
        await lookup.suggest(query);
        await lookup.details("pxid-1");
      }
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
