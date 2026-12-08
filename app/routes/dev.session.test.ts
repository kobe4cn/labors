import { describe, expect, it } from "vitest";
import type { Route } from "./+types/dev.session";

import { action } from "./dev.session";
import { devSessionCookie, serializeDevSession } from "../dev-session.server";

function postForm(
  body: URLSearchParams,
  headers: Record<string, string> = {},
): Route.ActionArgs {
  return {
    request: new Request("http://x/dev/session", { method: "POST", body, headers }),
    params: {},
    context: {},
  } as Route.ActionArgs;
}

describe("dev/session action", () => {
  it("提交合法 userId 和 lang 后 302 并写入 cookie", async () => {
    const response = await action(
      postForm(new URLSearchParams({ userId: "worker-1", lang: "zh-CN" })),
    );

    expect(response!.status).toBe(302);
    expect(response!.headers.get("Location")).toBe("/dev");
    const cookie = await devSessionCookie.parse(response!.headers.get("Set-Cookie"));
    expect(cookie).toEqual({ userId: "worker-1", lang: "zh-CN" });
  });

  it("带 Referer 时跳回来源页", async () => {
    const response = await action(
      postForm(new URLSearchParams({ userId: "worker-1", lang: "en" }), {
        Referer: "http://x/dev",
      }),
    );

    expect(response!.headers.get("Location")).toBe("http://x/dev");
  });

  it("非法 userId 保留原有会话用户", async () => {
    const existing = await serializeDevSession({ userId: "operator-1", lang: "en" });
    const response = await action(
      postForm(new URLSearchParams({ userId: "nobody", lang: "en" }), {
        Cookie: existing,
      }),
    );

    const cookie = await devSessionCookie.parse(response!.headers.get("Set-Cookie"));
    expect(cookie).toEqual({ userId: "operator-1", lang: "en" });
  });

  it("非法 lang 回落到 en", async () => {
    const response = await action(
      postForm(new URLSearchParams({ userId: "worker-2", lang: "fr" })),
    );

    const cookie = await devSessionCookie.parse(response!.headers.get("Set-Cookie"));
    expect(cookie).toEqual({ userId: "worker-2", lang: "en" });
  });
});
