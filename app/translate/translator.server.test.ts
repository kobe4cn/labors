// getServerTranslator 的配置解析契约（#805）：GOOGLE_TRANSLATE_API_KEY
// 配了（trim 后非空）返回 GoogleTranslator，没配或只有空白返回 null
// ——开发和生产一样，缺配置不抛错（#28 人的决定）。stubEnv 写法同
// app/sms/sms-sender.server.test.ts。
import { afterEach, describe, expect, it, vi } from "vitest";

import { emptyAndLong } from "~/test/malicious-inputs";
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

describe("getServerTranslator", () => {
  it("配了 GOOGLE_TRANSLATE_API_KEY 时返回 GoogleTranslator（只构造，不发请求）", () => {
    vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", "fake-google-key");

    expect(getServerTranslator()).toBeInstanceOf(GoogleTranslator);
  });

  it("没配（空字符串）时返回 null：开发环境", () => {
    vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", "");

    expect(getServerTranslator()).toBeNull();
  });

  it("没配（空字符串）时返回 null：生产环境也一样，不抛错", () => {
    vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", "");
    vi.stubEnv("NODE_ENV", "production");

    expect(getServerTranslator()).toBeNull();
  });

  it("没配（undefined，模拟连 .env 都没有）时返回 null", () => {
    // 显式删掉变量（CI 或宿主机环境里可能设了）；.env 已被上面的 mock 屏蔽。
    vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", undefined);

    expect(getServerTranslator()).toBeNull();
  });

  it("同一进程内是单例，close 后再取是新实例", () => {
    vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", "fake-google-key");

    const first = getServerTranslator();
    expect(getServerTranslator()).toBe(first);

    closeServerTranslator();
    expect(getServerTranslator()).not.toBe(first);
  });

  it("值前后带空白时用 trim 后的值构造", async () => {
    vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", "  fake-google-key  ");
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit): Promise<Response> =>
        new Response(
          JSON.stringify({
            data: { translations: [{ translatedText: "你好" }] },
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const translator = getServerTranslator();
    if (translator === null) {
      throw new Error("配了 Key 不应返回 null");
    }
    await translator.translate("hello", "zh-CN");

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)["X-goog-api-key"]).toBe(
      "fake-google-key",
    );
  });

  // 只有空白（空格、TAB 等）按没配处理：emptyAndLong 里 trim 后为空
  // 的用例（超长串对 env 是合法值，不在「按没配」之列）。
  const blankValues = emptyAndLong.filter((c) => c.value.trim() === "");

  it.each(blankValues)(
    "GOOGLE_TRANSLATE_API_KEY 为「$label」时按没配处理：返回 null",
    ({ value }) => {
      vi.stubEnv("GOOGLE_TRANSLATE_API_KEY", value);

      expect(getServerTranslator()).toBeNull();
    },
  );
});
