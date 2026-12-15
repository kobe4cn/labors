// getServerAddressLookup 的配置解析契约（#828，ADR 0011）：
// ADDRESSFINDER_KEY / ADDRESSFINDER_SECRET 要么全配（AddressFinder
// 适配器）、要么全不配（「不可用」实现——开发和生产都一样，不抛错，
// 发布页退回手动输入），只配一部分直接报错且只报缺的变量名。
// #1358：两个都配了时另读可选的 ADDRESSFINDER_API_BASE（上游地址），
// 经 parseApiBaseUrl 校验；它不参与「全配 / 全不配」的判定。
// stubEnv 写法同 app/sms/sms-sender.server.test.ts，生产模拟同
// app/translate/translator.server.test.ts。
import { afterEach, describe, expect, it, vi } from "vitest";

import { allMaliciousStrings, emptyAndLong } from "~/test/malicious-inputs";
import {
  ADDRESS_LOOKUP_ENV_VARS,
  closeServerAddressLookup,
  getServerAddressLookup,
  isAddressLookupConfigured,
  unavailableAddressLookup,
} from "./address-lookup.server";

// 本文件不读宿主机 .env：「undefined」用例会走到 loadEnvFile 分支，
// 本机 .env 填了真 Key 时用例会失败、断言 diff 还会打印出 Key（写法同
// app/translate/translator.server.test.ts）；顺带也不把 .env 里的
// DATABASE_URL 等变量灌进测试进程。
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) =>
      path === ".env" ? false : actual.existsSync(path),
  };
});

// 三个变量都显式 stub（#1358 起多了 ADDRESSFINDER_API_BASE）：留 undefined
// 的话会从宿主机 .env 读进值，跑测试的 shell 里导出的值也会混进来
//（设成 ""，空字符串按「没配」处理）。
function stubEmptyAddressEnv(): void {
  vi.stubEnv("ADDRESSFINDER_KEY", "");
  vi.stubEnv("ADDRESSFINDER_SECRET", "");
  vi.stubEnv("ADDRESSFINDER_API_BASE", "");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  closeServerAddressLookup();
});

describe("getServerAddressLookup", () => {
  it("两个都配了时返回 AddressFinder 适配器（stub 全局 fetch 验证确实发到上游）", async () => {
    stubEmptyAddressEnv();
    vi.stubEnv("ADDRESSFINDER_KEY", "fake-addressfinder-key");
    vi.stubEnv("ADDRESSFINDER_SECRET", "fake-addressfinder-secret");
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            completions: [
              { a: "1 Bayswater Lane, Bayswater, Auckland 0620", pxid: "pxid-1" },
            ],
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const lookup = getServerAddressLookup();
    await expect(lookup.suggest("1 bays")).resolves.toEqual({
      ok: true,
      suggestions: [
        { id: "pxid-1", label: "1 Bayswater Lane, Bayswater, Auckland 0620" },
      ],
    });
    expect(lookup).not.toBe(unavailableAddressLookup);
  });

  it("全不配（空字符串）时返回不可用实现：开发环境", async () => {
    stubEmptyAddressEnv();

    const lookup = getServerAddressLookup();

    expect(lookup).toBe(unavailableAddressLookup);
    await expect(lookup.suggest("1 bays")).resolves.toEqual({ ok: false });
    await expect(lookup.details("pxid-1")).resolves.toEqual({ ok: false });
  });

  it("全不配（空字符串）时返回不可用实现：生产环境也一样，不抛错（ADR 0011 的例外）", () => {
    stubEmptyAddressEnv();
    vi.stubEnv("NODE_ENV", "production");

    expect(getServerAddressLookup()).toBe(unavailableAddressLookup);
  });

  it("全不配（undefined，模拟连 .env 都没有）时返回不可用实现", () => {
    vi.stubEnv("ADDRESSFINDER_KEY", undefined);
    vi.stubEnv("ADDRESSFINDER_SECRET", undefined);
    vi.stubEnv("ADDRESSFINDER_API_BASE", undefined);

    expect(getServerAddressLookup()).toBe(unavailableAddressLookup);
  });

  it("只配了一部分时抛错：信息列出缺的变量名，不含已配变量的值", () => {
    stubEmptyAddressEnv();
    vi.stubEnv("ADDRESSFINDER_KEY", "KEY-value-xyzzy");
    // ADDRESSFINDER_SECRET 留空：缺的就是它。

    let caught: unknown;
    try {
      getServerAddressLookup();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    // 「缺：」后面的列表只能是这一个变量（文案会列出全部变量名，单查
    // 变量名查不出 missing 判断错）。
    expect(message).toContain("缺：ADDRESSFINDER_SECRET。");
    // 已配变量的值一个都不能出现（凭据不进日志、不进错误信息）。
    expect(message).not.toContain("KEY-value-xyzzy");
  });

  it("只配了一部分时生产环境也抛错：信息列出缺的变量名，不含已配变量的值", () => {
    stubEmptyAddressEnv();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ADDRESSFINDER_KEY", "KEY-value-xyzzy");

    let caught: unknown;
    try {
      getServerAddressLookup();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("缺：ADDRESSFINDER_SECRET。");
    expect(message).not.toContain("KEY-value-xyzzy");
  });

  // 只有空白（空格、TAB 等）按没配处理：emptyAndLong 里 trim 后为空
  // 的用例（超长串对 env 是合法值，不在「按没配」之列）。
  const blankValues = emptyAndLong.filter((c) => c.value.trim() === "");

  it.each(blankValues)(
    "ADDRESSFINDER_KEY 为「$label」时按没配处理：报缺它，不含已配变量的值",
    ({ value }) => {
      stubEmptyAddressEnv();
      vi.stubEnv("ADDRESSFINDER_KEY", value);
      vi.stubEnv("ADDRESSFINDER_SECRET", "SECRET-value-xyzzy");

      let caught: unknown;
      try {
        getServerAddressLookup();
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toContain("缺：ADDRESSFINDER_KEY。");
      expect(message).not.toContain("SECRET-value-xyzzy");
    },
  );

  it("值前后带空白时用 trim 后的值构造", async () => {
    stubEmptyAddressEnv();
    vi.stubEnv("ADDRESSFINDER_KEY", "  fake-key  ");
    vi.stubEnv("ADDRESSFINDER_SECRET", "\tfake-secret\t");
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response(JSON.stringify({ completions: [] }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await getServerAddressLookup().suggest("1 bays");

    const [url, init] = fetchMock.mock.calls[0];
    const parsed = new URL(url);
    expect(parsed.searchParams.get("key")).toBe("fake-key");
    // Secret 走 Authorization 头（#938 验收）。
    expect(new Headers(init.headers).get("Authorization")).toBe("fake-secret");
  });

  it("同一进程内是单例，close 后再取是新实例", () => {
    stubEmptyAddressEnv();
    vi.stubEnv("ADDRESSFINDER_KEY", "fake-key");
    vi.stubEnv("ADDRESSFINDER_SECRET", "fake-secret");

    const first = getServerAddressLookup();
    expect(getServerAddressLookup()).toBe(first);

    closeServerAddressLookup();
    expect(getServerAddressLookup()).not.toBe(first);
  });
});

describe("isAddressLookupConfigured", () => {
  it("两个都配了返回 true", () => {
    stubEmptyAddressEnv();
    vi.stubEnv("ADDRESSFINDER_KEY", "fake-key");
    vi.stubEnv("ADDRESSFINDER_SECRET", "fake-secret");

    expect(isAddressLookupConfigured()).toBe(true);
  });

  it("全不配返回 false", () => {
    stubEmptyAddressEnv();

    expect(isAddressLookupConfigured()).toBe(false);
  });

  it("只配一个返回 false（此时 getServerAddressLookup 会抛错）", () => {
    stubEmptyAddressEnv();
    vi.stubEnv("ADDRESSFINDER_KEY", "fake-key");

    expect(isAddressLookupConfigured()).toBe(false);
  });

  it("变量名常量列出两个 ADDRESSFINDER_* 名字", () => {
    expect([...ADDRESS_LOOKUP_ENV_VARS]).toEqual([
      "ADDRESSFINDER_KEY",
      "ADDRESSFINDER_SECRET",
    ]);
  });
});

// #1358（#1302 的 E2）：Key / Secret 都配了时读可选的 ADDRESSFINDER_API_BASE，
// 经 parseApiBaseUrl（app/config/api-base-url.ts）校验后作为 apiBase 传给
// createAddressFinderLookup（写法同 app/core/marketplace.server.test.ts 的
// STRIPE_API_BASE）。它不参与「全配 / 全不配」的判定：不配用官方地址，
// 不合规时组装就抛错——带密钥的请求不能发到没校验过的地址。
describe("ADDRESSFINDER_API_BASE 的接线（#1358）", () => {
  /** 报错的完整固定文案：在这里写死，不从实现 import——否则等值比较是空过。 */
  const REQUIREMENT =
    "ADDRESSFINDER_API_BASE 必须是 https:// 地址或本机 http 地址" +
    "（http://127.0.0.1 或 http://localhost），不带路径、查询、片段和用户名";
  /** 不合规用例的值里的标记：出现在报错里就算回显。 */
  const MARKER = "api-base-marker-1358.example";
  const OFFICIAL = "https://api.addressfinder.nz";

  function stubConfiguredAddressEnv(): void {
    vi.stubEnv("ADDRESSFINDER_KEY", "fake-addressfinder-key");
    vi.stubEnv("ADDRESSFINDER_SECRET", "fake-addressfinder-secret");
  }

  type FetchMock = ReturnType<typeof upstreamFetchMock>;

  /**
   * 组装后的地址补全各调一次 suggest / details，返回两个上游请求的
   * 「协议、主机、端口 + 路径」。
   */
  async function requestedUpstreamUrls(
    fetchMock: FetchMock,
  ): Promise<string[]> {
    const lookup = getServerAddressLookup();
    await lookup.suggest("1 bays");
    await lookup.details("pxid-1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    return fetchMock.mock.calls.map(([url]) => {
      const parsed = new URL(url);
      return parsed.origin + parsed.pathname;
    });
  }

  /** 全局 fetch 的桩：响应体同时带候选和地址详情，suggest / details 都解析成功。 */
  function upstreamFetchMock() {
    return vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response(
          JSON.stringify({
            completions: [
              { a: "1 Bayswater Lane, Bayswater, Auckland 0620", pxid: "pxid-1" },
            ],
            a: "1 Bayswater Lane, Bayswater, Auckland 0620",
            suburb: "Bayswater",
            city: "Auckland",
            postcode: "0620",
          }),
          { status: 200 },
        ),
    );
  }

  /** 调 getServerAddressLookup，断言抛出 Error 且文案逐字是固定文案、不含标记；返回它。 */
  function assembleAndExpectRejection(): Error {
    let caught: unknown;
    try {
      getServerAddressLookup();
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof Error)) {
      throw new Error("期望组装地址补全时抛出 Error");
    }
    expect(caught.message).toBe(REQUIREMENT);
    expect(caught.message).not.toContain(MARKER);
    return caught;
  }

  /** 配上 Key / Secret 和不合规的地址：组装必须抛错，且一个请求都没发出去。 */
  function expectRejectedWithoutRequests(raw: string): void {
    stubEmptyAddressEnv();
    stubConfiguredAddressEnv();
    const fetchMock = upstreamFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("ADDRESSFINDER_API_BASE", raw);

    assembleAndExpectRejection();

    expect(fetchMock).not.toHaveBeenCalled();
  }

  it.each([
    ["https 地址", "https://addressfinder.example"],
    ["本机 127.0.0.1 带端口", "http://127.0.0.1:4010"],
    ["本机 localhost 带端口", "http://localhost:4010"],
  ])(
    "配了 %s：值先去掉首尾空白、经 parseApiBaseUrl 校验后作为上游地址，autocomplete / metadata 都发到「它 + 原来的路径」",
    async (_label, raw) => {
      stubEmptyAddressEnv();
      stubConfiguredAddressEnv();
      const fetchMock = upstreamFetchMock();
      vi.stubGlobal("fetch", fetchMock);
      // 首尾带空白：运行时读取先去空白再校验，带空白的值才是合法的配置写法。
      vi.stubEnv("ADDRESSFINDER_API_BASE", ` ${raw}\n`);

      expect(await requestedUpstreamUrls(fetchMock)).toEqual([
        `${raw}/api/nz/address/autocomplete`,
        `${raw}/api/nz/address/metadata`,
      ]);
    },
  );

  it.each([
    ["空串", ""],
    ["只有空白", "  \n\t "],
    ["没配（undefined）", undefined],
  ])("%s：按没配算，autocomplete / metadata 仍发到官方地址", async (_label, raw) => {
    stubEmptyAddressEnv();
    stubConfiguredAddressEnv();
    const fetchMock = upstreamFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("ADDRESSFINDER_API_BASE", raw);

    expect(await requestedUpstreamUrls(fetchMock)).toEqual([
      `${OFFICIAL}/api/nz/address/autocomplete`,
      `${OFFICIAL}/api/nz/address/metadata`,
    ]);
  });

  it.each([
    ["非本机的 http 地址", `http://${MARKER}`],
    ["带路径", `https://${MARKER}/api/nz/address/autocomplete`],
    ["带查询串", `https://${MARKER}?key=evil`],
    ["带片段", `https://${MARKER}#frag`],
    ["带 userinfo", `https://user@${MARKER}`],
  ])(
    "配了不合规的地址（%s）：组装抛错，文案逐字是固定文案（点名变量、不回显值），没有请求发出去",
    (_label, raw) => {
      expectRejectedWithoutRequests(raw);
    },
  );

  // 环境变量只会是字符串，非字符串那一类（nonStrings）到不了这里；只有
  // 空白的值在上面按「没配」算，单独的 NUL 赋给 process.env 时被运行时
  // 截成空串、同样到不了校验（夹在中间的 NUL 截断后照样不合规，保留）。
  // 其余每一类恶意输入都必须在组装时被 parseApiBaseUrl 挡下——文案与
  // app/config/api-base-url.test.ts 的一致。
  it.each(
    allMaliciousStrings.filter(
      ({ value }) => value.trim() !== "" && value.trim() !== "\u0000",
    ),
  )(
    "ADDRESSFINDER_API_BASE 是「$label」：组装抛错，文案逐字是固定文案、不回显值",
    ({ value }) => {
      expectRejectedWithoutRequests(value);
    },
  );

  it("生产环境配了不合规的地址：同样抛错、文案相同（开发和生产都校验）", () => {
    vi.stubEnv("NODE_ENV", "production");

    expectRejectedWithoutRequests(`http://${MARKER}`);
  });

  it("抛错后不留半成品单例：改成合法地址后不用 close 就能重新组装，请求打到改后的地址", async () => {
    stubEmptyAddressEnv();
    stubConfiguredAddressEnv();
    const fetchMock = upstreamFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("ADDRESSFINDER_API_BASE", `http://${MARKER}`);
    assembleAndExpectRejection();
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubEnv("ADDRESSFINDER_API_BASE", "http://127.0.0.1:4010");

    expect(await requestedUpstreamUrls(fetchMock)).toEqual([
      "http://127.0.0.1:4010/api/nz/address/autocomplete",
      "http://127.0.0.1:4010/api/nz/address/metadata",
    ]);
  });

  it("不参与「全配 / 全不配」的判定：Key / Secret 全不配时，配了不合规的地址也照常是「不可用」实现、不抛错", () => {
    stubEmptyAddressEnv();
    vi.stubEnv("ADDRESSFINDER_API_BASE", `http://${MARKER}`);

    expect(getServerAddressLookup()).toBe(unavailableAddressLookup);
    expect(isAddressLookupConfigured()).toBe(false);
  });
});
