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

// #2854：偏好大区。AddressFinder 的 region_code 是过滤不是排序，所以有
// 偏好大区时并发「带 region_code」和「不带」两次请求，合并时本大区排前、
// 按 pxid 去重、总数不超过 10。fetchMock 按 URL 里有没有 region_code
// 分别回应，不按调用顺序——两次请求是并发的，先后不该影响结果。
describe("createAddressFinderLookup · suggest 的偏好大区（#2854）", () => {
  const REGION_CODE = "1";

  /** 按 URL 里有没有 region_code 选响应体。 */
  function fetchByRegionCode(
    withRegion: () => Response,
    withoutRegion: () => Response,
  ) {
    return vi.fn(async (url: string, _init: RequestInit) =>
      new URL(url).searchParams.has("region_code")
        ? withRegion()
        : withoutRegion(),
    );
  }

  function completion(pxid: string): unknown {
    return { a: `Street ${pxid}, Bayswater, Auckland 0620`, pxid };
  }

  function suggestion(pxid: string) {
    return { id: pxid, label: `Street ${pxid}, Bayswater, Auckland 0620` };
  }

  it("传 regionCode：并发两次请求，带 region_code 的请求参数正确，本大区候选排前、重复 pxid 只出现一次", async () => {
    const fetchMock = fetchByRegionCode(
      () =>
        completionsResponse(
          {
            a: "1 Bayswater Lane, Bayswater, Auckland 0620",
            pxid: "pxid-1",
          },
          completion("pxid-2"),
        ),
      () => completionsResponse(completion("pxid-2"), completion("pxid-3")),
    );
    const lookup = createLookup(fetchMock);

    const result = await lookup.suggest("bay", { regionCode: REGION_CODE });

    expect(result).toEqual({
      ok: true,
      suggestions: [
        { id: "pxid-1", label: "1 Bayswater Lane, Bayswater, Auckland 0620" },
        suggestion("pxid-2"),
        suggestion("pxid-3"),
      ],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const parsed = fetchMock.mock.calls.map(([url]) => new URL(url));
    const withRegion = parsed.find((u) => u.searchParams.has("region_code"));
    const withoutRegion = parsed.find(
      (u) => !u.searchParams.has("region_code"),
    );
    expect(withRegion).toBeDefined();
    expect(withoutRegion).toBeDefined();
    expect(withRegion?.searchParams.get("region_code")).toBe(REGION_CODE);
    expect(withRegion?.searchParams.get("q")).toBe("bay");
    expect(withoutRegion?.searchParams.has("region_code")).toBe(false);
    expect(withoutRegion?.searchParams.get("q")).toBe("bay");
    // 返回值里不能带凭据。
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("两边合计超过 10 条：截到 10 条，带 region 的在前", async () => {
    const fetchMock = fetchByRegionCode(
      () =>
        completionsResponse(
          ...Array.from({ length: 7 }, (_, i) => completion(`p-${i}`)),
        ),
      () =>
        completionsResponse(
          ...Array.from({ length: 7 }, (_, i) => completion(`q-${i}`)),
        ),
    );
    const lookup = createLookup(fetchMock);

    const result = await lookup.suggest("bay", { regionCode: REGION_CODE });

    expect(result).toEqual({
      ok: true,
      suggestions: [
        ...Array.from({ length: 7 }, (_, i) => suggestion(`p-${i}`)),
        ...Array.from({ length: 3 }, (_, i) => suggestion(`q-${i}`)),
      ],
    });
  });

  it("不带 regionCode：只发一次请求，URL 不带 region_code；候选超过 10 条也截到 10", async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      completionsResponse(
        ...Array.from({ length: 12 }, (_, i) => completion(`pxid-${i}`)),
      ),
    );
    const lookup = createLookup(fetchMock);

    const result = await lookup.suggest("bay");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0];
    expect(new URL(url).searchParams.has("region_code")).toBe(false);
    expect(result).toEqual({
      ok: true,
      suggestions: Array.from({ length: 10 }, (_, i) =>
        suggestion(`pxid-${i}`),
      ),
    });
  });

  it("带 region 的那次失败（非 2xx）：退回不带 region 的结果", async () => {
    const fetchMock = fetchByRegionCode(
      () => new Response("upstream error", { status: 500 }),
      () => completionsResponse(completion("pxid-1")),
    );
    const lookup = createLookup(fetchMock);

    await expect(
      lookup.suggest("bay", { regionCode: REGION_CODE }),
    ).resolves.toEqual({
      ok: true,
      suggestions: [suggestion("pxid-1")],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("带 region 的那次失败（响应结构不对）：同样退回不带 region 的结果", async () => {
    const fetchMock = fetchByRegionCode(
      () => new Response("[]", { status: 200 }),
      () => completionsResponse(completion("pxid-1")),
    );
    const lookup = createLookup(fetchMock);

    await expect(
      lookup.suggest("bay", { regionCode: REGION_CODE }),
    ).resolves.toEqual({
      ok: true,
      suggestions: [suggestion("pxid-1")],
    });
  });

  it("不带 region 的那次失败、带 region 的成功：用带 region 的结果", async () => {
    const fetchMock = fetchByRegionCode(
      () => completionsResponse(completion("pxid-1"), completion("pxid-2")),
      () => new Response("upstream error", { status: 500 }),
    );
    const lookup = createLookup(fetchMock);

    await expect(
      lookup.suggest("bay", { regionCode: REGION_CODE }),
    ).resolves.toEqual({
      ok: true,
      suggestions: [suggestion("pxid-1"), suggestion("pxid-2")],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("两次都失败：{ ok: false }，和没有偏好大区时一样", async () => {
    const fetchMock = fetchByRegionCode(
      () => new Response("upstream error", { status: 500 }),
      () => new Response("upstream error", { status: 500 }),
    );
    const lookup = createLookup(fetchMock);

    await expect(
      lookup.suggest("bay", { regionCode: REGION_CODE }),
    ).resolves.toEqual({ ok: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("空白 query 带 regionCode：不打上游，直接返回空候选", async () => {
    const fetchMock = fetchByRegionCode(
      () => completionsResponse(completion("pxid-1")),
      () => completionsResponse(completion("pxid-1")),
    );
    const lookup = createLookup(fetchMock);

    await expect(
      lookup.suggest("  ", { regionCode: REGION_CODE }),
    ).resolves.toEqual({ ok: true, suggestions: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("偏好大区路径（合并、退回、都失败、结构不对）不写 console：query 原文、Key、Secret 不进日志", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (method) => vi.spyOn(console, method).mockImplementation(() => {}),
    );
    try {
      const query = "bay private-query-marker";
      // 每种场景按 URL 里有没有 region_code 回应。
      const scenarios: Array<(url: string) => Response> = [
        // 合并成功。
        (url) =>
          new URL(url).searchParams.has("region_code")
            ? completionsResponse(completion("pxid-1"))
            : completionsResponse(completion("pxid-2")),
        // 带 region 的失败，退回不带 region 的。
        (url) =>
          new URL(url).searchParams.has("region_code")
            ? new Response(`upstream echo ${query}`, { status: 500 })
            : completionsResponse(completion("pxid-2")),
        // 两次都失败：错误体故意带上 query 和凭据。
        () => new Response(`error ${query} ${KEY} ${SECRET}`, { status: 500 }),
        // 2xx 但结构不对。
        () => new Response("not json", { status: 200 }),
      ];
      for (const respond of scenarios) {
        const lookup = createLookup(
          vi.fn(async (url: string) => respond(url)),
        );
        await lookup.suggest(query, { regionCode: REGION_CODE });
      }
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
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

// #1832：metadata 的坐标解析成 AddressDetails.coordinates。上游文档
// （addressfinder.nz/docs/address_metadata_api）定义 x = 经度、y = 纬度，
// WGS84，字段类型 String。坐标是隐私数据：坏输入时不带 coordinates、
// 地址照常返回——补全是增强，不能因坐标退化（ADR 0011）。
describe("createAddressFinderLookup · details 的坐标（#1832）", () => {
  const ADDRESS_FIELDS = {
    a: "1 Bayswater Lane, Bayswater, Auckland 0620",
    suburb: "Bayswater",
    city: "Auckland",
    postcode: "0620",
  };
  const ADDRESS_ONLY = {
    street: "1 Bayswater Lane",
    suburb: "Bayswater",
    city: "Auckland",
    postcode: "0620",
  };

  it("x / y 是数字字符串：解析成 { lat: y, lng: x }（上游文档的类型是 String）", async () => {
    const fetchMock = vi.fn(async () =>
      metadataResponse({ ...ADDRESS_FIELDS, x: "174.76", y: "-36.85" }),
    );
    const lookup = createLookup(fetchMock);

    await expect(lookup.details("pxid-1")).resolves.toEqual({
      ok: true,
      address: { ...ADDRESS_ONLY, coordinates: { lat: -36.85, lng: 174.76 } },
    });
  });

  it("x / y 是数字：同样解析", async () => {
    const fetchMock = vi.fn(async () =>
      metadataResponse({ ...ADDRESS_FIELDS, x: 174.76, y: -36.85 }),
    );
    const lookup = createLookup(fetchMock);

    await expect(lookup.details("pxid-1")).resolves.toEqual({
      ok: true,
      address: { ...ADDRESS_ONLY, coordinates: { lat: -36.85, lng: 174.76 } },
    });
  });

  it("Chatham Islands（经度 -176.55，跨过反子午线的西半球段）：解析成负经度", async () => {
    const fetchMock = vi.fn(async () =>
      metadataResponse({ ...ADDRESS_FIELDS, x: "-176.55", y: "-43.95" }),
    );
    const lookup = createLookup(fetchMock);

    await expect(lookup.details("pxid-1")).resolves.toEqual({
      ok: true,
      address: { ...ADDRESS_ONLY, coordinates: { lat: -43.95, lng: -176.55 } },
    });
  });

  it.each([
    ["纬度下界 -53", "174.76", "-53"],
    ["纬度上界 -29", "174.76", "-29"],
    ["经度下界 165", "165", "-36.85"],
    ["经度上界 180", "180", "-36.85"],
    ["Chatham 经度 -180", "-180", "-36.85"],
    ["Chatham 经度 -175", "-175", "-36.85"],
  ])("范围边界值放行（端点含在范围内）：%s", async (_label, x, y) => {
    const fetchMock = vi.fn(async () =>
      metadataResponse({ ...ADDRESS_FIELDS, x, y }),
    );
    const lookup = createLookup(fetchMock);

    await expect(lookup.details("pxid-1")).resolves.toEqual({
      ok: true,
      address: {
        ...ADDRESS_ONLY,
        coordinates: { lat: Number(y), lng: Number(x) },
      },
    });
  });

  it.each([
    ["缺 x", { y: "-36.85" }],
    ["缺 y", { x: "174.76" }],
    ["x 是空串", { x: "", y: "-36.85" }],
    ["x 不是数字字符串", { x: "east", y: "-36.85" }],
    ["x 是 NaN", { x: Number.NaN, y: "-36.85" }],
    ["x 是 Infinity", { x: Number.POSITIVE_INFINITY, y: "-36.85" }],
    ["x 超出经度范围（180 以东）", { x: "184.76", y: "-36.85" }],
    ["x 落在两段经度范围的空隙", { x: "-100", y: "-36.85" }],
    ["y 不是数字字符串", { x: "174.76", y: "north" }],
    ["y 是 NaN", { x: "174.76", y: Number.NaN }],
    ["y 是 Infinity", { x: "174.76", y: Number.NEGATIVE_INFINITY }],
    ["y 超出纬度范围（南边）", { x: "174.76", y: "-60" }],
    ["y 超出纬度范围（北半球）", { x: "174.76", y: "36.85" }],
    ["x / y 交换（交换后两个都出范围）", { x: "-36.85", y: "174.76" }],
  ])("坏输入（%s）：不带 coordinates，地址照常 { ok: true }", async (_label, fields) => {
    const fetchMock = vi.fn(async () =>
      metadataResponse({ ...ADDRESS_FIELDS, ...fields }),
    );
    const lookup = createLookup(fetchMock);

    await expect(lookup.details("pxid-1")).resolves.toEqual({
      ok: true,
      address: ADDRESS_ONLY,
    });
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
        async () =>
          metadataResponse({
            a: "1 Bayswater Lane, Bayswater, Auckland 0620",
            suburb: "Bayswater",
            city: "Auckland",
            postcode: "0620",
            x: "174.76",
            y: "-36.85",
          }),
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

// #1358（#1302 的 E2）：可选的上游地址 apiBase——e2e / smoke 把上游指到
// 本地桩用。配了就把 autocomplete / metadata 请求发到「apiBase + 原来的
// 路径」，路径、查询参数、请求头都不变；不传（含显式 undefined）仍是
// 官方地址。值本身合不合规由接线处的 parseApiBaseUrl 把关
// （app/address/address-lookup.server.test.ts）。
describe("createAddressFinderLookup · 可选的上游地址 apiBase（#1358）", () => {
  const API_BASE = new URL("http://127.0.0.1:4010");
  /** 一份响应体同时带候选和地址详情：suggest / details 都能解析成功。 */
  const BODY = {
    completions: [{ a: "1 Bayswater Lane, Bayswater, Auckland 0620", pxid: "pxid-1" }],
    a: "1 Bayswater Lane, Bayswater, Auckland 0620",
    suburb: "Bayswater",
    city: "Auckland",
    postcode: "0620",
  };

  /** 两种上游：配了本机地址，和没配（显式传 undefined）。 */
  const bases = [
    { label: "配了 apiBase", apiBase: API_BASE, origin: "http://127.0.0.1:4010" },
    {
      label: "不传（undefined）",
      apiBase: undefined,
      origin: "https://api.addressfinder.nz",
    },
  ];

  function lookupWith(
    fetchMock: (input: string, init: RequestInit) => Promise<Response>,
    apiBase: URL | undefined,
  ) {
    return createAddressFinderLookup({
      key: KEY,
      secret: SECRET,
      fetch: fetchMock,
      apiBase,
    });
  }

  /** 注入的 fetch 只用来记 URL 和请求头：响应体固定是 BODY。 */
  function recordingFetch() {
    return vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response(JSON.stringify(BODY), { status: 200 }),
    );
  }

  it.each(bases)(
    "$label：suggest 打到 $origin/api/nz/address/autocomplete，查询参数和请求头不变",
    async ({ apiBase, origin }) => {
      const fetchMock = recordingFetch();
      const lookup = lookupWith(fetchMock, apiBase);

      const result = await lookup.suggest("1 bays");

      expect(result).toEqual({
        ok: true,
        suggestions: [
          { id: "pxid-1", label: "1 Bayswater Lane, Bayswater, Auckland 0620" },
        ],
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      const parsed = new URL(url);
      expect(parsed.origin + parsed.pathname).toBe(
        `${origin}/api/nz/address/autocomplete`,
      );
      expect(parsed.searchParams.get("q")).toBe("1 bays");
      expect(parsed.searchParams.get("format")).toBe("json");
      expect(parsed.searchParams.get("key")).toBe(KEY);
      expect(parsed.searchParams.has("secret")).toBe(false);
      expect(url).not.toContain(SECRET);
      expect(new Headers(init.headers).get("Authorization")).toBe(SECRET);
    },
  );

  it.each(bases)(
    "$label：details 打到 $origin/api/nz/address/metadata，查询参数和请求头不变",
    async ({ apiBase, origin }) => {
      const fetchMock = recordingFetch();
      const lookup = lookupWith(fetchMock, apiBase);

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
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      const parsed = new URL(url);
      expect(parsed.origin + parsed.pathname).toBe(
        `${origin}/api/nz/address/metadata`,
      );
      expect(parsed.searchParams.get("pxid")).toBe("pxid-1");
      expect(parsed.searchParams.get("format")).toBe("json");
      expect(parsed.searchParams.get("key")).toBe(KEY);
      expect(parsed.searchParams.has("secret")).toBe(false);
      expect(url).not.toContain(SECRET);
      expect(new Headers(init.headers).get("Authorization")).toBe(SECRET);
    },
  );

  it("apiBase 自带路径时也只用它的协议、主机、端口：路径仍是原来的，不拼在它后面", async () => {
    const fetchMock = recordingFetch();
    const lookup = lookupWith(
      fetchMock,
      // 接线处的 parseApiBaseUrl 不会放行带路径的值；这里是适配器自己的契约。
      new URL("http://127.0.0.1:4010/some/prefix"),
    );

    await lookup.suggest("1 bays");
    await lookup.details("pxid-1");

    const urls = fetchMock.mock.calls.map(([url]) => {
      const parsed = new URL(url);
      return parsed.origin + parsed.pathname;
    });
    expect(urls).toEqual([
      "http://127.0.0.1:4010/api/nz/address/autocomplete",
      "http://127.0.0.1:4010/api/nz/address/metadata",
    ]);
  });

  it("上游 503（本地桩的默认响应）：立即返回 { ok: false }、不抛错，响应体只取消不读", async () => {
    // 每个响应的 body.cancel 各记一次调用：只断言「被调过」的话，第二次
    // 调用漏掉也不会红。
    const cancels: Array<ReturnType<typeof vi.spyOn>> = [];
    const fetchMock = vi.fn(async () => {
      const response = new Response("stub: upstream unavailable", { status: 503 });
      if (response.body === null) {
        throw new Error("期望 503 响应带 body");
      }
      cancels.push(vi.spyOn(response.body, "cancel"));
      return response;
    });
    const lookup = lookupWith(fetchMock, API_BASE);

    await expect(lookup.suggest("1 Queen")).resolves.toEqual({ ok: false });
    await expect(lookup.details("pxid-1")).resolves.toEqual({ ok: false });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cancels).toHaveLength(2);
    for (const cancel of cancels) {
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  });
});
