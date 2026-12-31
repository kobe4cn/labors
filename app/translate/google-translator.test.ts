// GoogleTranslator 的适配器契约（#805）：Key 只出现在 X-goog-api-key 头，
// 不进 URL、请求体、报错信息；超时和非 2xx 都抛只带状态信息的
// TranslateError。沙箱连不到 Google，fetch 全部 stub（写法同
// app/sms/aws-sms-sender.test.ts 的假 SDK 客户端）。
import { afterEach, describe, expect, it, vi } from "vitest";

import { GoogleTranslator, TranslateError } from "./google-translator";

// 测试里的 Key 用明显的假值：一旦哪条路径把它漏进 URL / 日志，
// 断言能看出来。
const API_KEY = "fake-google-key-DO-NOT-LEAK";

function okResponse(translatedText: string): Response {
  return new Response(
    JSON.stringify({ data: { translations: [{ translatedText }] } }),
    { status: 200 },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GoogleTranslator", () => {
  it("translate 发 POST：带 X-goog-api-key 头和 text 格式，URL 与请求体不含 Key", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit): Promise<Response> =>
        okResponse("搬一台冰箱下楼"),
    );
    vi.stubGlobal("fetch", fetchMock);
    const translator = new GoogleTranslator({ apiKey: API_KEY });

    const translated = await translator.translate(
      "Move a fridge downstairs",
      "zh-CN",
    );

    expect(translated).toBe("搬一台冰箱下楼");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "https://translation.googleapis.com/language/translate/v2",
    );
    expect(url).not.toContain(API_KEY);
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-goog-api-key"]).toBe(API_KEY);
    expect(headers["content-type"]).toBe("application/json");
    expect(init.body).toBe(
      JSON.stringify({ q: "Move a fridge downstairs", target: "zh-CN", format: "text" }),
    );
    expect(String(init.body)).not.toContain(API_KEY);
    // 默认超时 5 秒的信号挂在请求上（advisory lock 期间只占这么久）。
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal?.aborted).toBe(false);
  });

  // #3303（G2 I18N-017 / G3 VAR-005）：原文命中术语表时按 html 格式送翻，
  // 术语先包成 translate="no" 的 span（带固定译法）；返回后去掉 span 再
  // 返回——缓存与页面拿到的是纯文本。
  it("原文含领域术语（en→zh）：html 格式发送、术语包成 span，返回值是去掉 span 的纯文本", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit): Promise<Response> =>
        // Google 原样保留 span、只翻其余部分——桩回一段带 span 的译文。
        okResponse(
          '<span translate="no">抢单</span>这份工作要去' +
            '<span translate="no">割草</span>和<span translate="no">修剪</span>' +
            "草坪，周日上午<span translate=\"no\">开放看房</span>",
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const translator = new GoogleTranslator({ apiKey: API_KEY });

    const translated = await translator.translate(
      "Grab this job to mow and trim the lawn, open home on Sunday",
      "zh-CN",
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as {
      q: string;
      format: string;
    };
    expect(body.format).toBe("html");
    expect(body.q).toContain('<span translate="no">抢单</span>');
    expect(body.q).toContain('<span translate="no">割草</span>');
    expect(body.q).toContain('<span translate="no">修剪</span>');
    expect(body.q).toContain('<span translate="no">开放看房</span>');
    // 返回结果按术语表处理：span 已去掉（缓存里不能留 HTML）。
    expect(translated).toBe("抢单这份工作要去割草和修剪草坪，周日上午开放看房");
    expect(translated).not.toContain("<span");
    expect(translated).not.toContain("&");
  });

  // #3676：送翻带 source（原文语言）——命中术语按 html 送翻时 span 里是
  // 中文固定译法，不带 source 的话 Google 会把整段判成中文、英文部分原样
  // 返回；带上 source 后整句仍翻成目标语言。
  it("传 fromLang 时请求体带 source=en、format=html，返回完整中文", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit): Promise<Response> =>
        // 桩回一段带 span 的完整中文译文（Google 原样保留 span、翻其余部分）。
        okResponse(
          '<span translate="no">修剪</span>树篱并<span translate="no">割草</span>后院草坪',
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const translator = new GoogleTranslator({ apiKey: API_KEY });

    const translated = await translator.translate(
      "Trim the hedge and mow the back lawn",
      "zh-CN",
      "en",
    );

    expect(translated).toBe("修剪树篱并割草后院草坪");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as {
      q: string;
      target: string;
      source?: string;
      format: string;
    };
    expect(body.source).toBe("en");
    expect(body.target).toBe("zh-CN");
    expect(body.format).toBe("html");
  });

  it("传 fromLang、原文没命中术语时按 text 格式送翻，source 仍带上", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit): Promise<Response> =>
        okResponse("搬一台冰箱下楼"),
    );
    vi.stubGlobal("fetch", fetchMock);
    const translator = new GoogleTranslator({ apiKey: API_KEY });

    const translated = await translator.translate(
      "Move a fridge downstairs",
      "zh-CN",
      "en",
    );

    expect(translated).toBe("搬一台冰箱下楼");
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.body).toBe(
      JSON.stringify({
        q: "Move a fridge downstairs",
        target: "zh-CN",
        format: "text",
        source: "en",
      }),
    );
  });

  it("原文含金额与术语（zh→en，VAR-005）：五十元保护成 NZ$50、割草带固定译法 mow", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit): Promise<Response> =>
        okResponse('<span translate="no">NZ$50</span>, <span translate="no">mow</span>'),
    );
    vi.stubGlobal("fetch", fetchMock);
    const translator = new GoogleTranslator({ apiKey: API_KEY });

    const translated = await translator.translate("五十元，割草", "en");

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as {
      q: string;
      format: string;
    };
    expect(body.format).toBe("html");
    expect(body.q).toContain('<span translate="no">NZ$50</span>');
    expect(body.q).toContain('<span translate="no">mow</span>');
    expect(translated).toBe("NZ$50, mow");
  });

  it("html 格式返回的 <br> 还原成换行（review：HTML 格式下 Google 不保留 \\n）", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit): Promise<Response> =>
        okResponse(
          '<span translate="no">割草</span><br><span translate="no">修剪</span>',
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const translator = new GoogleTranslator({ apiKey: API_KEY });

    const translated = await translator.translate("mow\ntrim", "zh-CN");

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as {
      q: string;
      format: string;
    };
    expect(body.format).toBe("html");
    expect(body.q).toContain("<br>");
    expect(translated).toBe("割草\n修剪");
  });

  // #1359（#1302 的 E2）：上游地址可配，e2e / smoke 把它指向本机的桩。
  // 不传 apiBase 时发到官方地址由上面第一例断言。
  it("传 apiBase 时请求发到「apiBase + 原来的路径」，Key 仍只在请求头里", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit): Promise<Response> =>
        okResponse("搬一台冰箱下楼"),
    );
    vi.stubGlobal("fetch", fetchMock);
    const translator = new GoogleTranslator({
      apiKey: API_KEY,
      apiBase: new URL("http://127.0.0.1:9999"),
    });

    const translated = await translator.translate(
      "Move a fridge downstairs",
      "zh-CN",
    );

    expect(translated).toBe("搬一台冰箱下楼");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9999/language/translate/v2");
    expect(url).not.toContain(API_KEY);
    const headers = init.headers as Record<string, string>;
    expect(headers["X-goog-api-key"]).toBe(API_KEY);
    expect(headers["content-type"]).toBe("application/json");
  });

  it("timeoutMs 传 1 时信号很快触发中止", async () => {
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
    vi.stubGlobal("fetch", fetchMock);
    const translator = new GoogleTranslator({ apiKey: API_KEY, timeoutMs: 1 });

    await expect(translator.translate("hello", "zh-CN")).rejects.toBeInstanceOf(
      TranslateError,
    );
  });

  it("非 2xx 响应抛 TranslateError：只带 HTTP 状态码，message 不含 Key 和正文", async () => {
    const fetchMock = vi.fn(
      async () =>
        // Google 的错误体可能回显请求内容，故意放进去。
        new Response(`{"error":{"message":"API key ${API_KEY} invalid for 搬冰箱"}}`, {
          status: 403,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const translator = new GoogleTranslator({ apiKey: API_KEY });

    let caught: unknown;
    try {
      await translator.translate("搬冰箱", "en");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TranslateError);
    const error = caught as TranslateError;
    expect(error.status).toBe(403);
    expect(error.message).toBe("Google 翻译请求失败：HTTP 403");
    expect(error.message).not.toContain(API_KEY);
    expect(error.message).not.toContain("搬冰箱");
    expect((error as { cause?: unknown }).cause).toBeUndefined();
  });

  it("fetch 抛 AbortError / TimeoutError 时抛 TranslateError：status 为 timeout，message 不含 Key", async () => {
    for (const name of ["AbortError", "TimeoutError"]) {
      const fetchMock = vi.fn(() =>
        Promise.reject(
          Object.assign(new Error(`aborted ${API_KEY} 搬冰箱`), { name }),
        ),
      );
      vi.stubGlobal("fetch", fetchMock);
      const translator = new GoogleTranslator({ apiKey: API_KEY });

      let caught: unknown;
      try {
        await translator.translate("搬冰箱", "en");
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(TranslateError);
      const error = caught as TranslateError;
      expect(error.status).toBe("timeout");
      expect(error.message).not.toContain(API_KEY);
      expect(error.message).not.toContain("搬冰箱");
      // 原错误不能挂在 cause 上：它的 message 回显了 Key 和正文。
      expect((error as { cause?: unknown }).cause).toBeUndefined();
    }
  });

  it("Key 不出现在实例的 inspect / JSON 里（断言 diff、日志打印对象时不泄露）", async () => {
    const { inspect } = await import("node:util");
    const translator = new GoogleTranslator({ apiKey: API_KEY });

    expect(inspect(translator, { showHidden: true, depth: 5 })).not.toContain(
      API_KEY,
    );
    expect(JSON.stringify(translator)).not.toContain(API_KEY);
  });

  it("2xx 但响应体缺 data.translations[0].translatedText 时抛 TranslateError", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const translator = new GoogleTranslator({ apiKey: API_KEY });

    await expect(translator.translate("搬冰箱", "en")).rejects.toBeInstanceOf(
      TranslateError,
    );
  });
});
