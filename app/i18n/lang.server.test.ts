// getLang 的语言来源契约（#76）：已登录用用户偏好（users.lang，换浏览器
// 登录仍生效），未登录用 lang cookie，都没有回落默认英文。走公开的
// getLang / serializeLangCookie 接口，不连 PostgreSQL——repository.server
// 换成内存 fake（写法同 app/routes/login.test.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import { InMemoryRepository } from "../core/fakes";
import type { Lang } from "./index";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

async function loadModules() {
  vi.resetModules();
  const { getLang, serializeLangCookie } = await import("./lang.server");
  const { commitLogin } = await import("../auth/session.server");
  return { getLang, serializeLangCookie, commitLogin };
}

// 框架的 cookie 值是 base64(JSON) 编码（react-router createCookie 的默认
// 行为），cookie 头统一用 serializeLangCookie 构造，不手写字面量。
async function langCookieHeader(lang: Lang): Promise<string> {
  const { serializeLangCookie } = await loadModules();
  return serializeLangCookie(lang);
}

function requestWithCookie(cookie?: string): Request {
  return new Request("http://x/", {
    headers: cookie === undefined ? {} : { Cookie: cookie },
  });
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
});

describe("getLang：语言来源优先级", () => {
  it("已登录且用户偏好 zh-CN：优先于 lang=en 的 cookie", async () => {
    const { getLang, commitLogin } = await loadModules();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      lang: "zh-CN",
    });
    const session = await commitLogin(requestWithCookie(), saved.id);

    const lang = await getLang(
      requestWithCookie(`${await langCookieHeader("en")}; ${session}`),
    );

    expect(lang).toBe("zh-CN");
  });

  it("已登录且用户偏好旧值 zh-TW：优先于 lang=en 的 cookie，按 zh-CN 显示（#584）", async () => {
    const { getLang, commitLogin } = await loadModules();
    // zh-TW 已不在 Lang 里，但库里还有迁移前的存量行：读取这一侧把旧值
    // 映射掉（zh-TW as unknown as Lang 模拟无约束 text 列里的旧值）。
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      lang: "zh-TW" as unknown as Lang,
    });
    const session = await commitLogin(requestWithCookie(), saved.id);

    const lang = await getLang(
      requestWithCookie(`${await langCookieHeader("en")}; ${session}`),
    );

    expect(lang).toBe("zh-CN");
  });

  it("已登录但用户没存偏好：用 lang cookie", async () => {
    const { getLang, commitLogin } = await loadModules();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const session = await commitLogin(requestWithCookie(), saved.id);

    const lang = await getLang(
      requestWithCookie(`${await langCookieHeader("zh-CN")}; ${session}`),
    );

    expect(lang).toBe("zh-CN");
  });

  it("未登录：用 lang cookie", async () => {
    const { getLang } = await loadModules();

    expect(
      await getLang(requestWithCookie(await langCookieHeader("zh-CN"))),
    ).toBe("zh-CN");
  });

  it("未登录：用 lang cookie（旧值 zh-TW）按 zh-CN 显示（#584）", async () => {
    const { getLang } = await loadModules();

    expect(
      await getLang(
        requestWithCookie(await langCookieHeader("zh-TW" as unknown as Lang)),
      ),
    ).toBe("zh-CN");
  });

  it("未登录且没有 cookie：默认 en", async () => {
    const { getLang } = await loadModules();

    expect(await getLang(requestWithCookie())).toBe("en");
  });

  it("cookie 值不受支持：回落 en", async () => {
    const { getLang } = await loadModules();

    expect(await getLang(requestWithCookie("lang=oops"))).toBe("en");
  });

  it("传入已取到的 user（偏好 zh-CN）：优先于 lang=en 的 cookie，且不再读库", async () => {
    const { getLang, commitLogin } = await loadModules();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      lang: "zh-CN",
    });
    const session = await commitLogin(requestWithCookie(), saved.id);
    const getUser = vi.spyOn(state.repo!, "getUser");

    const lang = await getLang(
      requestWithCookie(`${await langCookieHeader("en")}; ${session}`),
      { user: saved },
    );

    expect(lang).toBe("zh-CN");
    expect(getUser).not.toHaveBeenCalled();
  });

  it("传入已取到的 user（无偏好）：用 lang cookie，且不再读库", async () => {
    const { getLang, commitLogin } = await loadModules();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const session = await commitLogin(requestWithCookie(), saved.id);
    const getUser = vi.spyOn(state.repo!, "getUser");

    const lang = await getLang(
      requestWithCookie(`${await langCookieHeader("zh-CN")}; ${session}`),
      { user: saved },
    );

    expect(lang).toBe("zh-CN");
    expect(getUser).not.toHaveBeenCalled();
  });

  it("传入 { user: undefined }（已查过、未登录）：不重读库，无 lang cookie 默认 en", async () => {
    const { getLang, commitLogin } = await loadModules();
    // 请求带着有效会话，但调用方已查明未登录（如会话版本已作废）：
    // getLang 信任传入的结果，不重读库，也不用该用户的语言偏好。
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      lang: "zh-CN",
    });
    const session = await commitLogin(requestWithCookie(), saved.id);
    const getUser = vi.spyOn(state.repo!, "getUser");

    const lang = await getLang(requestWithCookie(session), {
      user: undefined,
    });

    expect(lang).toBe("en");
    expect(getUser).not.toHaveBeenCalled();
  });

  it.each(["ZH-cn", " zh-CN", "fr", ""])(
    "users.lang 存脏值 %j：回落 en，不把脏值原样传给页面（#504）",
    async (lang) => {
      const { getLang } = await loadModules();
      // users.lang 是无约束的 text 列，库里可能存白名单外的脏值；user.lang
      // 有值时优先于 cookie，所以 zh-CN 的 cookie 也不能把结果拽回去。
      const saved = await state.repo!.createUser({
        id: "worker-1",
        phone: "+64210000002",
        role: "worker",
      });

      const result = await getLang(
        requestWithCookie(await langCookieHeader("zh-CN")),
        { user: { ...saved, lang: lang as Lang } },
      );

      expect(result).toBe("en");
    },
  );
});

describe("serializeLangCookie", () => {
  it("写入 HttpOnly / SameSite=Lax / 一年 Max-Age，getLang 能读回", async () => {
    const { getLang, serializeLangCookie } = await loadModules();
    const setCookie = await serializeLangCookie("zh-CN");

    expect(setCookie).toContain("lang=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Max-Age=31536000");

    expect(await getLang(requestWithCookie(setCookie))).toBe("zh-CN");
  });
});
