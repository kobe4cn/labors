import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEV_USERS,
  devSessionCookie,
  getDevSession,
  requireDev,
  serializeDevSession,
} from "./dev-session.server";

afterEach(() => {
  vi.unstubAllEnvs();
});

function requestWithCookie(cookie: string | undefined): Request {
  return new Request("http://x/dev", {
    headers: cookie === undefined ? {} : { Cookie: cookie },
  });
}

describe("DEV_USERS", () => {
  it("预置四个用户 requester-1、worker-1、worker-2、operator-1", () => {
    expect(DEV_USERS.map((user) => user.id)).toEqual([
      "requester-1",
      "worker-1",
      "worker-2",
      "operator-1",
    ]);
  });
});

describe("dev session cookie", () => {
  it("序列化后能解析回同一用户和语言", async () => {
    const cookie = await serializeDevSession({ userId: "worker-2", lang: "zh-CN" });
    const session = await getDevSession(requestWithCookie(cookie));

    expect(session.user.id).toBe("worker-2");
    expect(session.user.role).toBe("worker");
    expect(session.lang).toBe("zh-CN");
  });

  it("没有 cookie 时回落到 requester-1 和 en", async () => {
    const session = await getDevSession(requestWithCookie(undefined));

    expect(session.user.id).toBe("requester-1");
    expect(session.lang).toBe("en");
  });

  it("非法 userId 回落到 requester-1", async () => {
    const bad = await devSessionCookie.serialize({ userId: "attacker", lang: "en" });
    const session = await getDevSession(requestWithCookie(bad));

    expect(session.user.id).toBe("requester-1");
  });

  it("非法 lang 回落到 en", async () => {
    const bad = await devSessionCookie.serialize({ userId: "worker-1", lang: "fr" });
    const session = await getDevSession(requestWithCookie(bad));

    expect(session.lang).toBe("en");
  });

  it("cookie 值不是对象时回落到默认值", async () => {
    const session = await getDevSession(requestWithCookie("labors_dev=oops"));

    expect(session.user.id).toBe("requester-1");
    expect(session.lang).toBe("en");
  });
});

describe("requireDev", () => {
  it("生产构建下抛出 status 404", () => {
    vi.stubEnv("PROD", true);

    let caught: unknown;
    try {
      requireDev();
    } catch (error) {
      caught = error;
    }

    expect(caught).not.toBeUndefined();
    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  it("开发构建下不抛出", () => {
    expect(() => requireDev()).not.toThrow();
  });
});
