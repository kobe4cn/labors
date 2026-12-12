// getServerAddressLookup 的配置解析契约（#828，ADR 0011）：
// ADDRESSFINDER_KEY / ADDRESSFINDER_SECRET 要么全配（AddressFinder
// 适配器）、要么全不配（「不可用」实现——开发和生产都一样，不抛错，
// 发布页退回手动输入），只配一部分直接报错且只报缺的变量名。
// stubEnv 写法同 app/sms/sms-sender.server.test.ts，生产模拟同
// app/translate/translator.server.test.ts。
import { afterEach, describe, expect, it, vi } from "vitest";

import { emptyAndLong } from "~/test/malicious-inputs";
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

// 两个变量都要 stub 成非 undefined：留 undefined 的话
// getServerAddressLookup 会从宿主机 .env 读进值（设成 ""，空字符串按
// 「没配」处理）。
function stubEmptyAddressEnv(): void {
  vi.stubEnv("ADDRESSFINDER_KEY", "");
  vi.stubEnv("ADDRESSFINDER_SECRET", "");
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
