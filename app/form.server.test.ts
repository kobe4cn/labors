// readFormData 的契约（#326，#281 拆 2/4）：request.formData() 对畸形
// multipart、Content-Type: application/json 等请求体抛 TypeError，冒出
// action 就是 500。读表单的 action 共用这一个 helper，把解析失败收口成
// 400——全仓只有一份（同 safeRedirectTo、rejectCrossSitePost 的约定）。
import { describe, expect, it } from "vitest";

import { readFormData } from "./form.server";

/** action 抛出的值捕下来，返回抛出的值（写法同各路由测试）。 */
async function catchThrown(fn: () => Promise<unknown>): Promise<unknown> {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

function postRequest(body: BodyInit, headers: Record<string, string>): Request {
  return new Request("http://x/lang", { method: "post", body, headers });
}

describe("readFormData：合法请求体", () => {
  it("urlencoded 与 multipart 表单原样返回，字段照常可读", async () => {
    const urlencoded = await readFormData(
      postRequest(new URLSearchParams({ lang: "zh-CN" }), {}),
    );
    expect(urlencoded.get("lang")).toBe("zh-CN");

    const form = new FormData();
    form.set("lang", "en");
    const multipart = await readFormData(postRequest(form, {}));
    expect(multipart.get("lang")).toBe("en");
  });
});

describe("readFormData：畸形请求体抛 400", () => {
  // 抛出的 data(null, { status: 400 }) 是 DataWithResponseInit，状态在
  // init.status 上（同路由测试里 403 / 404 的断言写法）。
  it("multipart 的 boundary 与请求体不符：抛 400，不再冒成 500", async () => {
    const caught = await catchThrown(() =>
      readFormData(
        postRequest("not a multipart body", {
          "Content-Type": "multipart/form-data; boundary=x",
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
  });

  it("Content-Type: application/json：抛 400", async () => {
    const caught = await catchThrown(() =>
      readFormData(
        postRequest('{"lang":"zh-CN"}', { "Content-Type": "application/json" }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
  });
});
