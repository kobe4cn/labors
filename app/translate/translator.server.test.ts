// getServerTranslator 的配置解析契约（#805；#1361，ADR 0016）：
// GOOGLE_TRANSLATE_API_KEY 配了（trim 后非空）返回 GoogleTranslator，
// 没配或只有空白都抛错、逐字点名变量——开发和生产是同一条规则，没有
// 「没配 Key 就显示原文」的退路（取代 #28 的决定）；文案和启动判定
//（app/config/external-services.ts）逐字相同。缺 Key 的进程在启动挂点
// 就起不来，这里再查一遍是给不经启动挂点的调用方（测试、脚本）兜底。
// #1359：配了 Key 时另读可选的 GOOGLE_TRANSLATE_API_BASE（上游地址），
// 经 parseApiBaseUrl 校验；它不参与「配没配」的判定。stubEnv 写法同
// app/sms/sms-sender.server.test.ts，地址接线用例同
// app/address/address-lookup.server.test.ts。
import { afterEach, describe, expect, it, vi } from "vitest";

import { allMaliciousStrings, emptyAndLong } from "~/test/malicious-inputs";
import { GoogleTranslator } from "./google-translator";
import {
  closeServerTranslator,
  getServerTranslator,
} from "./translator.server";

// 本文件不读宿主机 .env：「undefined」用例会走到 loadEnvFile 分支，
// 本机 .env 填了真 Key 时用例会失败、断言 diff 还会打印出 Key（PR #915
// 审查）；顺带也不把 .env 里的 DATABASE_URL 等变量灌进测试进程。
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) =>
      path === ".env" ? false : actual.existsSync(path),
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  closeServerTranslator();
});

// 配了 Key 的用例把上游地址也显式 stub 成 ""（按没配算，#1359）：留
// undefined 的话，跑测试的 shell 里导出的 GOOGLE_TRANSLATE_API_BASE 会混进来。
function stubConfiguredTranslateEnv(): void {
  vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", "fake-google-key");
  vi.stubEnv("GOOGLE_TRANSLATE_API_BASE", "");
}

/** 缺 Key 时抛错的完整固定文案：在这里写死，不从实现 import——否则等值比较是空过。 */
const MISSING_KEY_MESSAGE =
  "翻译配置缺：GOOGLE_TRANSLATE_API_KEY。开发和生产都必须配 GOOGLE_TRANSLATE_API_KEY" +
  "（GOOGLE_TRANSLATE_API_BASE 可选）";

/**
 * 调 getServerTranslator，断言抛出 Error、文案逐字等于 MISSING_KEY_MESSAGE
 *（点名变量、不带值），且没有请求发出去。
 */
function assembleAndExpectMissingKey(): void {
  const fetchMock = upstreamFetchMock();
  vi.stubGlobal("fetch", fetchMock);
  let caught: unknown;
  try {
    getServerTranslator();
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof Error)) {
    throw new Error("期望组装翻译服务时抛出 Error");
  }
  expect(caught.message).toBe(MISSING_KEY_MESSAGE);
  expect(fetchMock).not.toHaveBeenCalled();
}

/** 全局 fetch 的桩：回一条合法译文。 */
function upstreamFetchMock() {
  return vi.fn(
    async (_url: string, _init: RequestInit): Promise<Response> =>
      new Response(
        JSON.stringify({
          data: { translations: [{ translatedText: "你好" }] },
        }),
        { status: 200 },
      ),
  );
}

/** 组装 translator 并翻译一段，返回那一次上游请求的完整 URL（地址 + 路径）。 */
async function requestedUpstreamUrl(
  fetchMock: ReturnType<typeof upstreamFetchMock>,
): Promise<string> {
  const translator = getServerTranslator();
  await translator.translate("hello", "zh-CN");
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
  return url;
}

describe("getServerTranslator", () => {
  it("配了 GOOGLE_TRANSLATE_API_KEY 时返回 GoogleTranslator（只构造，不发请求）", () => {
    stubConfiguredTranslateEnv();

    expect(getServerTranslator()).toBeInstanceOf(GoogleTranslator);
  });

  it("没配（空字符串）时抛错、逐字点名变量：开发环境", () => {
    vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", "");

    assembleAndExpectMissingKey();
  });

  it("没配（空字符串）时同样抛错、文案相同：生产环境也一样（开发和生产同一条规则）", () => {
    vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", "");
    vi.stubEnv("NODE_ENV", "production");

    assembleAndExpectMissingKey();
  });

  it("没配（undefined，模拟连 .env 都没有）时同样抛错", () => {
    // 显式删掉变量（CI 或宿主机环境里可能设了）；.env 已被上面的 mock 屏蔽。
    vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", undefined);

    assembleAndExpectMissingKey();
  });

  it("配了 Key 时不再抛错、返回 GoogleTranslator：缺 Key 抛错后不留半成品单例，不用 close 就能重新组装", () => {
    vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", "  \t ");
    assembleAndExpectMissingKey();

    stubConfiguredTranslateEnv();

    expect(getServerTranslator()).toBeInstanceOf(GoogleTranslator);
  });

  it("同一进程内是单例，close 后再取是新实例", () => {
    stubConfiguredTranslateEnv();

    const first = getServerTranslator();
    expect(getServerTranslator()).toBe(first);

    closeServerTranslator();
    expect(getServerTranslator()).not.toBe(first);
  });

  it("值前后带空白时用 trim 后的值构造", async () => {
    vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", "  fake-google-key  ");
    vi.stubEnv("GOOGLE_TRANSLATE_API_BASE", "");
    const fetchMock = upstreamFetchMock();
    vi.stubGlobal("fetch", fetchMock);

    const translator = getServerTranslator();
    await translator.translate("hello", "zh-CN");

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)["X-goog-api-key"]).toBe(
      "fake-google-key",
    );
    // 上游地址没配：请求仍发到官方地址。
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://translation.googleapis.com/language/translate/v2");
  });

  // 只有空白（空格、TAB 等）按没配处理：emptyAndLong 里 trim 后为空
  // 的用例（超长串对 env 是合法值，不在「按没配」之列）。
  const blankValues = emptyAndLong.filter((c) => c.value.trim() === "");

  it.each(blankValues)(
    "GOOGLE_TRANSLATE_API_KEY 为「$label」时按没配处理：抛错、逐字点名变量",
    ({ value }) => {
      vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", value);

      assembleAndExpectMissingKey();
    },
  );

  // 共用恶意输入用例集：空串和只有空白按没配抛错，报错是固定文案（值被
  // 回显就变红）；其余值不查格式，配了就算、组装不抛错，也不发请求
  //（Key 的格式只有上游知道）。NUL 例外：process.env 存不下 NUL，Node 在
  // NUL 处截断，实现读到的已经是截断后的值——期望值按截断后的值算
  //（单独一个 NUL 读回来是空串）。
  it.each(allMaliciousStrings.map((c) => [c.label, c.value] as const))(
    "GOOGLE_TRANSLATE_API_KEY 是「$label」：空白的抛错点名它，其余配了就算",
    (_label, value) => {
      vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", value);

      if (value.split("\u0000")[0].trim() === "") {
        assembleAndExpectMissingKey();
      } else {
        const fetchMock = upstreamFetchMock();
        vi.stubGlobal("fetch", fetchMock);
        expect(getServerTranslator()).toBeInstanceOf(GoogleTranslator);
        expect(fetchMock).not.toHaveBeenCalled();
      }
    },
  );
});

// #1359（#1302 的 E2）：配了 Key 时读可选的 GOOGLE_TRANSLATE_API_BASE，经
// parseApiBaseUrl（app/config/api-base-url.ts）校验后作为 apiBase 传给
// GoogleTranslator（写法同 app/address/address-lookup.server.test.ts 的
// ADDRESSFINDER_API_BASE）。它不参与「配没配」的判定：不配用官方地址，
// 不合规时组装就抛错——带密钥的请求不能发到没校验过的地址。
describe("GOOGLE_TRANSLATE_API_BASE 的接线（#1359）", () => {
  /** 报错的完整固定文案：在这里写死，不从实现 import——否则等值比较是空过。 */
  const REQUIREMENT =
    "GOOGLE_TRANSLATE_API_BASE 必须是 https:// 地址或本机 http 地址" +
    "（http://127.0.0.1 或 http://localhost），不带路径、查询、片段和用户名";
  /** 不合规用例的值里的标记：出现在报错里就算回显。 */
  const MARKER = "api-base-marker-1359.example";
  const OFFICIAL = "https://translation.googleapis.com";
  const TRANSLATE_PATH = "/language/translate/v2";

  /** 调 getServerTranslator，断言抛出 Error 且文案逐字是固定文案、不含标记。 */
  function assembleAndExpectRejection(): void {
    let caught: unknown;
    try {
      getServerTranslator();
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof Error)) {
      throw new Error("期望组装翻译服务时抛出 Error");
    }
    expect(caught.message).toBe(REQUIREMENT);
    expect(caught.message).not.toContain(MARKER);
  }

  /** 配上 Key 和不合规的地址：组装必须抛错，且一个请求都没发出去。 */
  function expectRejectedWithoutRequests(raw: string): void {
    stubConfiguredTranslateEnv();
    const fetchMock = upstreamFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("GOOGLE_TRANSLATE_API_BASE", raw);

    assembleAndExpectRejection();

    expect(fetchMock).not.toHaveBeenCalled();
  }

  it.each([
    ["https 地址", "https://translate.example"],
    ["本机 127.0.0.1 带端口", "http://127.0.0.1:4010"],
    ["本机 localhost 带端口", "http://localhost:4010"],
  ])(
    "配了 %s：值先去掉首尾空白、经 parseApiBaseUrl 校验后作为上游地址，请求发到「它 + 原来的路径」",
    async (_label, raw) => {
      stubConfiguredTranslateEnv();
      const fetchMock = upstreamFetchMock();
      vi.stubGlobal("fetch", fetchMock);
      // 首尾带空白：运行时读取先去空白再校验，带空白的值才是合法的配置写法。
      vi.stubEnv("GOOGLE_TRANSLATE_API_BASE", ` ${raw}\n`);

      expect(await requestedUpstreamUrl(fetchMock)).toBe(
        `${raw}${TRANSLATE_PATH}`,
      );
    },
  );

  it.each([
    ["空串", ""],
    ["只有空白", "  \n\t "],
    ["没配（undefined）", undefined],
  ])("%s：按没配算，请求仍发到官方地址", async (_label, raw) => {
    stubConfiguredTranslateEnv();
    const fetchMock = upstreamFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("GOOGLE_TRANSLATE_API_BASE", raw);

    expect(await requestedUpstreamUrl(fetchMock)).toBe(
      `${OFFICIAL}${TRANSLATE_PATH}`,
    );
  });

  it.each([
    ["非本机的 http 地址", `http://${MARKER}`],
    ["带路径", `https://${MARKER}${TRANSLATE_PATH}`],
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
    "GOOGLE_TRANSLATE_API_BASE 是「$label」：组装抛错，文案逐字是固定文案、不回显值",
    ({ value }) => {
      expectRejectedWithoutRequests(value);
    },
  );

  it("生产环境配了不合规的地址：同样抛错、文案相同（开发和生产都校验）", () => {
    vi.stubEnv("NODE_ENV", "production");

    expectRejectedWithoutRequests(`http://${MARKER}`);
  });

  it("抛错后不留半成品单例：改成合法地址后不用 close 就能重新组装，请求打到改后的地址", async () => {
    stubConfiguredTranslateEnv();
    const fetchMock = upstreamFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("GOOGLE_TRANSLATE_API_BASE", `http://${MARKER}`);
    assembleAndExpectRejection();
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubEnv("GOOGLE_TRANSLATE_API_BASE", "http://127.0.0.1:4010");

    expect(await requestedUpstreamUrl(fetchMock)).toBe(
      `http://127.0.0.1:4010${TRANSLATE_PATH}`,
    );
  });

  // 缺 Key 在前、地址在后（#1361）：两个都有问题时报错点名 Key，地址那条
  // 不出现（两个都有问题由启动判定一次列全，见
  // app/config/external-services.test.ts）。
  it("没配 Key 时先报缺 Key：地址不合规也不报地址的错，没有请求发出去", () => {
    vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", "");
    vi.stubEnv("GOOGLE_TRANSLATE_API_BASE", `http://${MARKER}`);

    assembleAndExpectMissingKey();
  });
});
