import { describe, expect, it } from "vitest";
import type { Route } from "./+types/dev";

import { loader, meta } from "./dev";
import { serializeDevSession } from "../dev-session.server";

function requestWithCookie(cookie?: string): Route.LoaderArgs {
  return {
    request: new Request("http://x/dev", {
      headers: cookie === undefined ? {} : { Cookie: cookie },
    }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

describe("dev 首页 loader", () => {
  it("默认用户 requester-1 时返回 /dev/requester 入口", async () => {
    const data = await loader(requestWithCookie());

    expect(data.user.id).toBe("requester-1");
    expect(data.user.role).toBe("requester");
    expect(data.entry.to).toBe("/dev/requester");
    expect(data.lang).toBe("en");
  });

  it("worker-2 时返回 /dev/worker 入口", async () => {
    const cookie = await serializeDevSession({ userId: "worker-2", lang: "en" });
    const data = await loader(requestWithCookie(cookie));

    expect(data.user.id).toBe("worker-2");
    expect(data.entry.to).toBe("/dev/worker");
  });

  it("operator-1 时返回 /dev/operator 入口", async () => {
    const cookie = await serializeDevSession({ userId: "operator-1", lang: "en" });
    const data = await loader(requestWithCookie(cookie));

    expect(data.entry.to).toBe("/dev/operator");
  });

  it("语言随会话返回", async () => {
    const cookie = await serializeDevSession({ userId: "requester-1", lang: "zh-CN" });
    const data = await loader(requestWithCookie(cookie));

    expect(data.lang).toBe("zh-CN");
  });
});

describe("dev 首页 meta", () => {
  it("标题来自字典", async () => {
    const data = await loader(requestWithCookie());
    const metas = meta({ loaderData: data } as Route.MetaArgs);

    expect(metas).toContainEqual({ title: "Dev home · Labors" });
  });
});
