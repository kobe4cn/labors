// /requester/address-lookup 的 action 契约（#829，#441 拆 2/3）：走公开的
// 表单接口，repository.server 换内存 fake，address-lookup.server 换
// FakeAddressLookup（记录调用参数，供「不调上游」断言）。写法照
// app/routes/requester.jobs.new.test.ts；门禁用例照
// app/routes/operator.categories.test.ts。凭据配置的用例（真模块 +
// vi.stubEnv）单独放在 requester.address-lookup.config.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import { isRouteErrorResponse } from "react-router";

import type { Route } from "./+types/requester.address-lookup";
import { FakeAddressLookup, InMemoryRepository } from "../core/fakes";
import type { AddressDetails, AddressSuggestion } from "../core/ports";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  lookup: undefined as FakeAddressLookup | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

vi.mock("../address/address-lookup.server", async () => {
  const { FakeAddressLookup } = await import("../core/fakes");
  return {
    getServerAddressLookup: () =>
      (state.lookup ??= new FakeAddressLookup()),
  };
});

async function loadRoutes() {
  vi.resetModules();
  const route = await import("./requester.address-lookup");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

function actionArgs(
  body: BodyInit,
  headers: Record<string, string> = {},
  options: { url?: string; omitOrigin?: boolean } = {},
): Route.ActionArgs {
  // Origin 默认带上（同站 http://x）；跨站用例经 headers 覆盖成别站。
  // omitOrigin 用于「三个来源头都不带」「只有 Referer」的用例：不能靠传
  // undefined 覆盖，那样默认值会留在请求里。
  const originHeaders: Record<string, string> = options.omitOrigin
    ? {}
    : { Origin: "http://x" };
  return {
    request: new Request(options.url ?? "http://x/requester/address-lookup", {
      method: "post",
      body,
      headers: { ...originHeaders, ...headers },
    }),
    context: {},
  } as Route.ActionArgs;
}

const LOOKUP_URL = "http://x/requester/address-lookup";
const LOOKUP_DATA_URL = "http://x/requester/address-lookup.data";

function lookupForm(fields: Record<string, string>): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    form.set(name, value);
  }
  return form;
}

/** action 里 data() 的返回（DataWithResponseInit），写法同 login.test.ts。 */
type ActionResult = { data: unknown; init: ResponseInit };

/** 抛出的重定向与 403 捕下来，返回抛出的值。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

async function loginRequester() {
  const { route, commitLogin } = await loadRoutes();
  await state.repo!.createUser({
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
  });
  const cookie = await commitLogin(new Request("http://x/"), "requester-1");
  return { route, commitLogin, cookie };
}

/** 候选与详情 fixture：Mount Wellington 映射用例的数据（nz-suburbs 193 行）。
 *  id 可换（#1899 用带 $ 的 pxid 验证放行），默认原值。 */
function mountWellingtonFixture(id = "pxid-1") {
  const suggestions: AddressSuggestion[] = [
    { id, label: "2/15 Queen St, Mount Wellington, Auckland 1062" },
  ];
  const addresses: Record<string, AddressDetails> = {
    [id]: {
      street: "2/15 Queen St",
      suburb: "Mt Wellington",
      city: "auckland",
      postcode: "1062",
    },
  };
  return new FakeAddressLookup(suggestions, addresses);
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
  state.lookup = new FakeAddressLookup();
});

describe("/requester/address-lookup action：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Frequester%2Faddress-lookup", async () => {
    const { route } = await loadRoutes();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(lookupForm({ intent: "suggest", q: "Queen St" })),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Frequester%2Faddress-lookup",
    );
    expect(state.lookup!.suggestQueries).toEqual([]);
  });

  it("未登录的 .data 请求：同样 302，redirectTo 剥掉 .data 后缀", async () => {
    const { route } = await loadRoutes();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(lookupForm({ intent: "resolve", id: "pxid-1" }), {}, {
          url: LOOKUP_DATA_URL,
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Frequester%2Faddress-lookup",
    );
  });

  // 门禁不能只挡页面：Worker 与两档 Operator 直接请求、.data 请求都 403。
  it.each([
    { label: "Worker", id: "worker-1", phone: "+64210000002", role: "worker" as const },
    {
      label: "Operator（general）",
      id: "operator-2",
      phone: "+64210000005",
      role: "operator" as const,
      operatorPermission: "general" as const,
    },
    {
      label: "Operator（finance）",
      id: "operator-1",
      phone: "+64210000004",
      role: "operator" as const,
      operatorPermission: "finance" as const,
    },
  ])(
    "$label：直接请求与 .data 请求都 403，不调上游",
    async ({ id, phone, role, operatorPermission }) => {
      const { route, commitLogin } = await loadRoutes();
      await state.repo!.createUser({
        id,
        phone,
        role,
        ...(operatorPermission === undefined ? {} : { operatorPermission }),
      });
      const cookie = await commitLogin(new Request("http://x/"), id);

      for (const url of [LOOKUP_URL, LOOKUP_DATA_URL]) {
        const caught = await catchThrown(() =>
          route.action(
            actionArgs(lookupForm({ intent: "suggest", q: "Queen St" }), {
              Cookie: cookie,
            }, { url }),
          ),
        );

        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      }
      expect(state.lookup!.suggestQueries).toEqual([]);
      expect(state.lookup!.detailsIds).toEqual([]);
    },
  );

  // 跨站 Origin / Origin: null 的拒绝码是 400（与 React Router 对 UI 路由
  // action 的 CSRF 检查一致，#3632）；外站 Referer、无来源头属「拿不到
  // 同源证据」，不随 crossOriginStatus 放宽，仍 403。
  const crossSiteCases: {
    label: string;
    headers: Record<string, string>;
    omitOrigin: boolean;
    expectedStatus: number;
  }[] = [
    {
      label: "Origin 是别站",
      headers: { Origin: "https://evil.example" },
      omitOrigin: false,
      expectedStatus: 400,
    },
    {
      label: "Origin: null",
      headers: { Origin: "null" },
      omitOrigin: false,
      expectedStatus: 400,
    },
    {
      label: "只有外站 Referer",
      headers: { Referer: "https://evil.example/page" },
      omitOrigin: true,
      expectedStatus: 403,
    },
    {
      label: "不带任何来源头",
      headers: {},
      omitOrigin: true,
      expectedStatus: 403,
    },
  ];
  it.each(crossSiteCases)(
    "跨站 POST（$label）：$expectedStatus，响应体为空，不调上游",
    async ({ headers, omitOrigin, expectedStatus }) => {
      const { route, cookie } = await loginRequester();

      const response = (await route.action(
        actionArgs(lookupForm({ intent: "suggest", q: "Queen St" }), {
          Cookie: cookie,
          ...headers,
        }, { omitOrigin }),
      )) as Response;

      expect(response.status).toBe(expectedStatus);
      expect(await response.text()).toBe("");
      expect(state.lookup!.suggestQueries).toEqual([]);
      expect(state.lookup!.detailsIds).toEqual([]);
    },
  );
});

describe("/requester/address-lookup action：suggest", () => {
  /** 造一张已发布 Job（#2856）：address 省略时不带地址字段；给了就带
   *  全四个字段（Job 的地址要么都有、要么都没有）。Hamilton Central 在
   *  Waikato，regionCodeFor 推出 E（app/address/region-code.test.ts）。 */
  function saveSeedJob(
    requesterId: string,
    address?: { suburb: string; city: string },
  ) {
    return state.repo!.saveJob({
      requesterId,
      title: `Seed job for ${requesterId}`,
      description: { text: "desc", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
      ...(address === undefined
        ? {}
        : {
            addressStreet: "1 Seed Street",
            addressSuburb: address.suburb,
            addressCity: address.city,
            addressPostcode: "3216",
          }),
    });
  }

  async function suggestAs(
    route: { action: (args: Route.ActionArgs) => unknown },
    cookie: string,
    q = "Queen",
  ) {
    return (await route.action(
      actionArgs(lookupForm({ intent: "suggest", q }), { Cookie: cookie }),
    )) as unknown as ActionResult;
  }

  it("Requester 查询：200，返回候选列表，q 以 trim 后的串发给上游", async () => {
    const { route, cookie } = await loginRequester();
    state.lookup = mountWellingtonFixture();

    const result = (await route.action(
      actionArgs(lookupForm({ intent: "suggest", q: "  Queen  " }), {
        Cookie: cookie,
      }),
    )) as unknown as ActionResult;

    expect(result.init.status).toBe(200);
    expect(result.data).toEqual({
      status: "ok",
      suggestions: [
        { id: "pxid-1", label: "2/15 Queen St, Mount Wellington, Auckland 1062" },
      ],
    });
    expect(state.lookup!.suggestQueries).toEqual(["Queen"]);
  });

  it("q 缺失：空候选（200），不调上游", async () => {
    const { route, cookie } = await loginRequester();

    const result = (await route.action(
      actionArgs(lookupForm({ intent: "suggest" }), { Cookie: cookie }),
    )) as unknown as ActionResult;

    expect(result.init.status).toBe(200);
    expect(result.data).toEqual({ status: "ok", suggestions: [] });
    expect(state.lookup!.suggestQueries).toEqual([]);
  });

  it("本人最近一张已发布 Job 在 Hamilton：suggest 带 regionCode E", async () => {
    const { route, cookie } = await loginRequester();
    await saveSeedJob("requester-1", { suburb: "Hamilton Central", city: "Hamilton" });

    const result = await suggestAs(route, cookie);

    expect(result.init.status).toBe(200);
    expect(state.lookup!.suggestQueries).toEqual(["Queen"]);
    expect(state.lookup!.suggestRegionCodes).toEqual(["E"]);
  });

  it("没有历史 Job：不带 regionCode（行为同 #2856 之前）", async () => {
    const { route, cookie } = await loginRequester();

    const result = await suggestAs(route, cookie);

    expect(result.init.status).toBe(200);
    expect(state.lookup!.suggestRegionCodes).toEqual([undefined]);
  });

  it("最近一张 Job 没有地址字段：不带 regionCode", async () => {
    const { route, cookie } = await loginRequester();
    await saveSeedJob("requester-1");

    const result = await suggestAs(route, cookie);

    expect(result.init.status).toBe(200);
    expect(state.lookup!.suggestRegionCodes).toEqual([undefined]);
  });

  it("最近一张 Job 的 suburb 查不到大区：不带 regionCode", async () => {
    const { route, cookie } = await loginRequester();
    await saveSeedJob("requester-1", { suburb: "Atlantis", city: "Pacific" });

    const result = await suggestAs(route, cookie);

    expect(result.init.status).toBe(200);
    expect(state.lookup!.suggestRegionCodes).toEqual([undefined]);
  });

  it("别的 Requester 有 Hamilton Job、本人没有：不带 regionCode", async () => {
    const { route, cookie } = await loginRequester();
    await state.repo!.createUser({
      id: "requester-2",
      phone: "+64210000011",
      role: "requester",
    });
    await saveSeedJob("requester-2", { suburb: "Hamilton Central", city: "Hamilton" });

    const result = await suggestAs(route, cookie);

    expect(result.init.status).toBe(200);
    expect(state.lookup!.suggestRegionCodes).toEqual([undefined]);
  });

  it("无效 q：空候选（200），不查库、不打上游", async () => {
    const { route, cookie } = await loginRequester();
    await saveSeedJob("requester-1", { suburb: "Hamilton Central", city: "Hamilton" });

    const result = await suggestAs(route, cookie, "Queen//St");

    expect(result.init.status).toBe(200);
    expect(result.data).toEqual({ status: "ok", suggestions: [] });
    expect(state.lookup!.suggestQueries).toEqual([]);
    expect(state.lookup!.suggestRegionCodes).toEqual([]);
  });

  it("regionCode 不下发浏览器：响应 JSON 不含 regionCode 键，也不含值 E", async () => {
    const { route, cookie } = await loginRequester();
    await saveSeedJob("requester-1", { suburb: "Hamilton Central", city: "Hamilton" });
    state.lookup = mountWellingtonFixture();

    const result = await suggestAs(route, cookie);

    expect(result.init.status).toBe(200);
    expect(result.data).toEqual({
      status: "ok",
      suggestions: [
        { id: "pxid-1", label: "2/15 Queen St, Mount Wellington, Auckland 1062" },
      ],
    });
    expect(JSON.stringify(result.data)).not.toContain("regionCode");
    expect(JSON.stringify(result.data)).not.toContain('"E"');
  });
});

describe("/requester/address-lookup action：resolve", () => {
  it("上游详情映射到 LINZ 规范名：Mt Wellington + auckland → Mount Wellington + Auckland", async () => {
    const { route, cookie } = await loginRequester();
    state.lookup = mountWellingtonFixture();

    const result = (await route.action(
      actionArgs(lookupForm({ intent: "resolve", id: "pxid-1" }), {
        Cookie: cookie,
      }),
    )) as unknown as ActionResult;

    expect(result.init.status).toBe(200);
    expect(result.data).toEqual({
      status: "ok",
      address: {
        street: "2/15 Queen St",
        suburb: "Mount Wellington",
        city: "Auckland",
        postcode: "1062",
      },
    });
    expect(state.lookup!.detailsIds).toEqual(["pxid-1"]);
  });

  it("带 $ 的 pxid（#1899）：不在入口 unmatched，走到 details 并映射回 street / postcode", async () => {
    const id = "2-.1.6.m.V$H";
    const { route, cookie } = await loginRequester();
    state.lookup = mountWellingtonFixture(id);

    const result = (await route.action(
      actionArgs(lookupForm({ intent: "resolve", id }), {
        Cookie: cookie,
      }),
    )) as unknown as ActionResult;

    expect(result.init.status).toBe(200);
    expect(result.data).toEqual({
      status: "ok",
      address: {
        street: "2/15 Queen St",
        suburb: "Mount Wellington",
        city: "Auckland",
        postcode: "1062",
      },
    });
    expect(state.lookup!.detailsIds).toEqual([id]);
  });

  it("suburb 为空（乡村地址）：unmatched 带上游街道和邮编，suburb / city 不回上游原名", async () => {
    const { route, cookie } = await loginRequester();
    state.lookup = new FakeAddressLookup(
      [{ id: "pxid-rural", label: "123 Rural Rd, Whanganui 4471" }],
      {
        "pxid-rural": {
          street: "123 Rural Rd",
          suburb: "",
          city: "Whanganui",
          postcode: "4471",
        },
      },
    );

    const result = (await route.action(
      actionArgs(lookupForm({ intent: "resolve", id: "pxid-rural" }), {
        Cookie: cookie,
      }),
    )) as unknown as ActionResult;

    expect(result.init.status).toBe(200);
    // #969 部分 2（原 #955）：unmatched 也带 street / postcode 给页面
    // 回填街道和邮编；suburb / city 的键和上游原值都不出现在响应里
    // （查不到的 suburb 填进表单会发布出 Service Area 外的 Job，ADR 0009）。
    expect(result.data).toEqual({
      status: "unmatched",
      street: "123 Rural Rd",
      postcode: "4471",
    });
    expect(result.data).not.toHaveProperty("suburb");
    expect(result.data).not.toHaveProperty("city");
    expect(JSON.stringify(result.data)).not.toContain("Whanganui");
    expect(state.lookup!.detailsIds).toEqual(["pxid-rural"]);
  });

  it("suburb 在 LINZ 表查不到：unmatched 带上游街道和邮编，suburb / city 不回上游原名", async () => {
    const { route, cookie } = await loginRequester();
    // street 与 suburb / city 原名不共用字面，序列化断言才查得出泄漏。
    state.lookup = new FakeAddressLookup(
      [{ id: "pxid-x", label: "1 Unmapped St, Nowhere, Auckland 1062" }],
      {
        "pxid-x": {
          street: "1 Unmapped St",
          suburb: "Nowhere",
          city: "Auckland",
          postcode: "1062",
        },
      },
    );

    const result = (await route.action(
      actionArgs(lookupForm({ intent: "resolve", id: "pxid-x" }), {
        Cookie: cookie,
      }),
    )) as unknown as ActionResult;

    expect(result.init.status).toBe(200);
    expect(result.data).toEqual({
      status: "unmatched",
      street: "1 Unmapped St",
      postcode: "1062",
    });
    expect(result.data).not.toHaveProperty("suburb");
    expect(result.data).not.toHaveProperty("city");
    expect(JSON.stringify(result.data)).not.toContain("Nowhere");
    expect(JSON.stringify(result.data)).not.toContain("Auckland");
  });

  // #1832（ADR 0017）：坐标是隐私数据，不下发浏览器。resolve 的响应逐
  // 字段拼（不展开 result.address），替身带坐标时两条路径（映射 ok /
  // unmatched）的响应体都没有 coordinates 键，也没有 lat / lng 的值。
  it("替身详情带坐标：ok 与 unmatched 的响应体都不含 coordinates、lat / lng 值", async () => {
    const { route, cookie } = await loginRequester();
    state.lookup = new FakeAddressLookup(
      [
        { id: "pxid-ok", label: "2/15 Queen St, Mount Wellington, Auckland 1062" },
        { id: "pxid-x", label: "1 Unmapped St, Nowhere, Auckland 1062" },
      ],
      {
        "pxid-ok": {
          street: "2/15 Queen St",
          suburb: "Mt Wellington",
          city: "auckland",
          postcode: "1062",
          coordinates: { lat: -36.85, lng: 174.76 },
        },
        "pxid-x": {
          street: "1 Unmapped St",
          suburb: "Nowhere",
          city: "Auckland",
          postcode: "1062",
          coordinates: { lat: -36.85, lng: 174.76 },
        },
      },
    );

    const ok = (await route.action(
      actionArgs(lookupForm({ intent: "resolve", id: "pxid-ok" }), {
        Cookie: cookie,
      }),
    )) as unknown as ActionResult;
    const unmatched = (await route.action(
      actionArgs(lookupForm({ intent: "resolve", id: "pxid-x" }), {
        Cookie: cookie,
      }),
    )) as unknown as ActionResult;

    expect(ok.data).toMatchObject({ status: "ok" });
    expect(unmatched.data).toMatchObject({ status: "unmatched" });
    for (const result of [ok, unmatched]) {
      expect(result.init.status).toBe(200);
      expect(result.data).not.toHaveProperty("coordinates");
      expect(result.data).not.toHaveProperty("address.coordinates");
      const serialized = JSON.stringify(result.data);
      expect(serialized).not.toContain("coordinates");
      expect(serialized).not.toContain("-36.85");
      expect(serialized).not.toContain("174.76");
    }
  });
});

describe("/requester/address-lookup action：Cache-Control", () => {
  // 直接 POST 资源路由时 React Router 不走 headers() 导出，只有 .data
  // 请求经过它：action 的每个 data() 都要自带 no-store。
  it("suggest ok / unavailable、resolve ok / unmatched 的 init.headers 都带 private, no-store", async () => {
    const { route, cookie } = await loginRequester();
    const call = async (fields: Record<string, string>) =>
      (await route.action(
        actionArgs(lookupForm(fields), { Cookie: cookie }),
      )) as unknown as ActionResult;
    const cacheControl = (result: ActionResult) =>
      new Headers(result.init.headers).get("Cache-Control");

    state.lookup = mountWellingtonFixture();
    const suggestOk = await call({ intent: "suggest", q: "Queen" });
    const resolveOk = await call({ intent: "resolve", id: "pxid-1" });
    state.lookup.setUnavailable();
    const suggestUnavailable = await call({ intent: "suggest", q: "Queen" });

    expect(suggestOk.data).toMatchObject({ status: "ok" });
    expect(suggestUnavailable.data).toEqual({ status: "unavailable" });
    expect(resolveOk.data).toMatchObject({ status: "ok" });
    for (const result of [suggestOk, suggestUnavailable, resolveOk]) {
      expect(cacheControl(result)).toBe("private, no-store");
    }

    // resolve unmatched：用 LINZ 表查不到的 suburb。
    state.lookup = new FakeAddressLookup([], {
      "pxid-x": {
        street: "1 Nowhere St",
        suburb: "Nowhere",
        city: "Auckland",
        postcode: "1062",
      },
    });
    const unmatched = await call({ intent: "resolve", id: "pxid-x" });
    // #969 部分 2：unmatched 也带 street / postcode。
    expect(unmatched.data).toEqual({
      status: "unmatched",
      street: "1 Nowhere St",
      postcode: "1062",
    });
    expect(cacheControl(unmatched)).toBe("private, no-store");
  });
});

describe("/requester/address-lookup action：服务不可用", () => {
  it("suggest 与 resolve 都返回 {status:\"unavailable\"}（200）", async () => {
    const { route, cookie } = await loginRequester();
    state.lookup = mountWellingtonFixture();
    state.lookup.setUnavailable();

    const suggest = (await route.action(
      actionArgs(lookupForm({ intent: "suggest", q: "Queen" }), {
        Cookie: cookie,
      }),
    )) as unknown as ActionResult;
    const resolve = (await route.action(
      actionArgs(lookupForm({ intent: "resolve", id: "pxid-1" }), {
        Cookie: cookie,
      }),
    )) as unknown as ActionResult;

    expect(suggest.init.status).toBe(200);
    expect(suggest.data).toEqual({ status: "unavailable" });
    expect(resolve.init.status).toBe(200);
    expect(resolve.data).toEqual({ status: "unavailable" });
  });
});

describe("/requester/address-lookup action：intent", () => {
  it("未知 intent：400 {status:\"invalid\"}，不调上游", async () => {
    const { route, cookie } = await loginRequester();

    const result = (await route.action(
      actionArgs(lookupForm({ intent: "delete", q: "Queen St" }), {
        Cookie: cookie,
      }),
    )) as unknown as ActionResult;

    expect(result.init.status).toBe(400);
    expect(result.data).toEqual({ status: "invalid" });
    expect(state.lookup!.suggestQueries).toEqual([]);
    expect(state.lookup!.detailsIds).toEqual([]);
  });

  it("intent 缺失或为 File（非字符串）：同样 400", async () => {
    const { route, cookie } = await loginRequester();
    const noIntent = new FormData();
    const fileIntent = new FormData();
    fileIntent.set("intent", new File(["x"], "intent.txt"));

    for (const form of [noIntent, fileIntent]) {
      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as ActionResult;

      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({ status: "invalid" });
    }
    expect(state.lookup!.suggestQueries).toEqual([]);
  });
});

describe("/requester/address-lookup action：q 的长度边界（trim 后）", () => {
  /** 登录一次、多次查询：同一测试里反复登录会撞手机号唯一约束。 */
  async function loggedInSuggest() {
    const { route, cookie } = await loginRequester();
    return async (q: string): Promise<ActionResult & { calls: number }> => {
      const result = (await route.action(
        actionArgs(lookupForm({ intent: "suggest", q }), { Cookie: cookie }),
      )) as unknown as ActionResult;
      return { ...result, calls: state.lookup!.suggestQueries.length };
    };
  }

  it("2 个字符：空候选，不调上游", async () => {
    const suggest = await loggedInSuggest();
    const result = await suggest("ab");
    expect(result.init.status).toBe(200);
    expect(result.data).toEqual({ status: "ok", suggestions: [] });
    expect(result.calls).toBe(0);
  });

  it("101 个字符：空候选，不调上游", async () => {
    const suggest = await loggedInSuggest();
    const result = await suggest("a".repeat(101));
    expect(result.data).toEqual({ status: "ok", suggestions: [] });
    expect(result.calls).toBe(0);
  });

  it("3 个与 100 个字符：放行，调用上游", async () => {
    const suggest = await loggedInSuggest();
    const min = await suggest("abc");
    expect(min.data).toEqual({ status: "ok", suggestions: [] });
    expect(min.calls).toBe(1);

    const max = await suggest("a".repeat(100));
    expect(max.data).toEqual({ status: "ok", suggestions: [] });
    expect(max.calls).toBe(2);
  });

  // 原串长度上限 200 在 trim 之前检查：101 个前导空格 + 100 个字母，
  // trim 后正好 100（长度合法），靠原串上限挡下（去掉它这条会变红）。
  it("原串 201 个字符（trim 后 100）：空候选，不调上游", async () => {
    const suggest = await loggedInSuggest();
    const result = await suggest(" ".repeat(101) + "a".repeat(100));
    expect(result.data).toEqual({ status: "ok", suggestions: [] });
    expect(result.calls).toBe(0);
  });

  it("合法的 \"2/15 Queen St\" 与 \"Ōtāhuhu\"：放行，调用上游", async () => {
    const suggest = await loggedInSuggest();
    const slash = await suggest("2/15 Queen St");
    expect(slash.calls).toBe(1);
    const macron = await suggest("Ōtāhuhu");
    expect(macron.calls).toBe(2);
  });
});

// #949 验收补测：单独锁住票面的三条 q 规则。恶意输入集里带 / 或 // 的串
// 总会先被别的检查（白名单外字符、长度）挡下，删掉其中任何一条规则测试
// 仍然全绿，所以这里用只违反一条规则、其余都合法的串逐条测。
describe("/requester/address-lookup action：q 的单条规则（#949 验收补测）", () => {
  async function loggedInSuggest() {
    const { route, cookie } = await loginRequester();
    return async (q: string): Promise<ActionResult & { calls: number }> => {
      const result = (await route.action(
        actionArgs(lookupForm({ intent: "suggest", q }), { Cookie: cookie }),
      )) as unknown as ActionResult;
      return { ...result, calls: state.lookup!.suggestQueries.length };
    };
  }

  it.each([
    ["开头是 /", "/evil.com"],
    ["trim 后开头是 /", " /evil.com"],
    ["开头是 //", "//evil.com"],
    ["中间含 //", "Queen//St"],
  ])("%s（%j）：空候选，不调上游", async (_name, q) => {
    const suggest = await loggedInSuggest();
    const result = await suggest(q);
    expect(result.init.status).toBe(200);
    expect(result.data).toEqual({ status: "ok", suggestions: [] });
    expect(result.calls).toBe(0);
  });

  // 白名单查 trim 之前的原串：首尾的 TAB、LF、BOM 会被 trim 去掉，
  // 改成查 trim 之后的串这几条会变红。
  it.each([
    ["首部 TAB", "\tQueen St"],
    ["尾部 LF", "Queen St\n"],
    ["首部 BOM", "\uFEFFQueen St"],
  ])("%s：空候选，不调上游", async (_name, q) => {
    const suggest = await loggedInSuggest();
    const result = await suggest(q);
    expect(result.data).toEqual({ status: "ok", suggestions: [] });
    expect(result.calls).toBe(0);
  });

  it("白名单内的 ’ 与 &：放行，调用上游", async () => {
    const suggest = await loggedInSuggest();
    expect((await suggest("O’Brien St")).calls).toBe(1);
    expect((await suggest("Smith & Sons Rd")).calls).toBe(2);
  });
});

describe("/requester/address-lookup action：恶意输入（app/test/malicious-inputs）", () => {
  // 各类别的串都过不了白名单 / 长度 / 形状检查：结果是空候选或
  // unmatched（与打错字行为一致，不泄露校验细节），并且不打上游。
  const stringCategories = [
    controlChars,
    slashBackslash,
    protocolAndAt,
    nonAsciiLookalikes,
    emptyAndLong,
  ].flat();

  it.each(stringCategories.map(({ label, value }) => ({ label, value })))(
    "suggest：q=$label → 空候选（200），不调上游",
    async ({ value }) => {
      const { route, cookie } = await loginRequester();

      const result = (await route.action(
        actionArgs(lookupForm({ intent: "suggest", q: value }), {
          Cookie: cookie,
        }),
      )) as unknown as ActionResult;

      expect(result.init.status).toBe(200);
      expect(result.data).toEqual({ status: "ok", suggestions: [] });
      expect(state.lookup!.suggestQueries).toEqual([]);
    },
  );

  // #1899 拆类别：控制字符、非 ASCII、空白/超长仍在入口拦下（不调上
  // 游）；斜杠/协议/@ 放宽后是合法形状，走下面「可打印 ASCII」一组。
  const idStillRejected = [controlChars, nonAsciiLookalikes, emptyAndLong].flat();

  it.each(idStillRejected.map(({ label, value }) => ({ label, value })))(
    "resolve：id=$label → unmatched（200），不调上游",
    async ({ value }) => {
      const { route, cookie } = await loginRequester();

      const result = (await route.action(
        actionArgs(lookupForm({ intent: "resolve", id: value }), {
          Cookie: cookie,
        }),
      )) as unknown as ActionResult;

      expect(result.init.status).toBe(200);
      expect(result.data).toEqual({ status: "unmatched" });
      expect(state.lookup!.detailsIds).toEqual([]);
    },
  );

  // #1899 放宽：斜杠 / 协议 / @ 全是 64 位内的可打印 ASCII，会走到
  // details；替身没配这些 id，回 unavailable（不是入口的 unmatched）。
  it.each(
    [slashBackslash, protocolAndAt]
      .flat()
      .map(({ label, value }) => ({ label, value })),
  )(
    "resolve：id=$label（可打印 ASCII）→ 调一次 details → unavailable（200）",
    async ({ value }) => {
      const { route, cookie } = await loginRequester();

      const result = (await route.action(
        actionArgs(lookupForm({ intent: "resolve", id: value }), {
          Cookie: cookie,
        }),
      )) as unknown as ActionResult;

      expect(result.init.status).toBe(200);
      expect(result.data).toEqual({ status: "unavailable" });
      expect(state.lookup!.detailsIds).toEqual([value]);
    },
  );

  // FormData 里能出现的非字符串字段值是 File：与 nonStrings 同口径，
  // 校验函数自己拒（不靠 form.get 的类型巧合）。
  it("q / id 为 File（非字符串字段值）：空候选 / unmatched，不调上游", async () => {
    const { route, cookie } = await loginRequester();
    const qForm = lookupForm({});
    qForm.set("intent", "suggest");
    qForm.set("q", new File(["x"], "q.txt"));
    const idForm = lookupForm({});
    idForm.set("intent", "resolve");
    idForm.set("id", new File(["x"], "id.txt"));

    const suggest = (await route.action(
      actionArgs(qForm, { Cookie: cookie }),
    )) as unknown as ActionResult;
    const resolve = (await route.action(
      actionArgs(idForm, { Cookie: cookie }),
    )) as unknown as ActionResult;

    expect(suggest.data).toEqual({ status: "ok", suggestions: [] });
    expect(resolve.data).toEqual({ status: "unmatched" });
    expect(state.lookup!.suggestQueries).toEqual([]);
    expect(state.lookup!.detailsIds).toEqual([]);
  });
});

describe("parseLookupQuery × 恶意输入用例集", () => {
  it.each(
    [controlChars, slashBackslash, protocolAndAt, nonAsciiLookalikes, emptyAndLong]
      .flat()
      .map(({ label, value }) => ({ label, value })),
  )("$label：一律返回 undefined", async ({ value }) => {
    const { route } = await loadRoutes();
    expect(route.parseLookupQuery(value)).toBeUndefined();
  });

  it.each(nonStrings)("$label：一律返回 undefined，不抛错", async ({ value }) => {
    const { route } = await loadRoutes();
    expect(route.parseLookupQuery(value)).toBeUndefined();
  });
});

describe("parseLookupId × 恶意输入用例集", () => {
  it.each(
    [controlChars, nonAsciiLookalikes, emptyAndLong]
      .flat()
      .map(({ label, value }) => ({ label, value })),
  )("$label：一律返回 undefined", async ({ value }) => {
    const { route } = await loadRoutes();
    expect(route.parseLookupId(value)).toBeUndefined();
  });

  // #1899 放宽：斜杠 / 协议 / @ 是 64 位内的可打印 ASCII，原样放行
  // （同 app/address/lookup-id.test.ts，pxid 只进上游查询串的查询参数）。
  it.each(
    [slashBackslash, protocolAndAt]
      .flat()
      .map(({ label, value }) => ({ label, value })),
  )("$label：可打印 ASCII，原样返回", async ({ value }) => {
    const { route } = await loadRoutes();
    expect(route.parseLookupId(value)).toBe(value);
  });

  it.each(nonStrings)("$label：一律返回 undefined，不抛错", async ({ value }) => {
    const { route } = await loadRoutes();
    expect(route.parseLookupId(value)).toBeUndefined();
  });

  it("合法 pxid 放行：可打印 ASCII（含 $）的 1–64 位；65 位与带空白的拒（不 trim）", async () => {
    const { route } = await loadRoutes();
    expect(route.parseLookupId("2-.F.1W.p.0Bnrq")).toBe("2-.F.1W.p.0Bnrq");
    expect(route.parseLookupId("2-.1.6.m.V$H")).toBe("2-.1.6.m.V$H");
    expect(route.parseLookupId("a")).toBe("a");
    expect(route.parseLookupId("A".repeat(64))).toBe("A".repeat(64));
    expect(route.parseLookupId("A".repeat(65))).toBeUndefined();
    expect(route.parseLookupId(" pxid-1 ")).toBeUndefined();
  });
});

describe("地址片段不写进 console（#441 决定 3 同款）", () => {
  function spyConsole() {
    return (["log", "error", "warn", "info", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
  }

  it("suggest 与 resolve 的全部调用参数不含地址片段与详情", async () => {
    const { route, cookie } = await loginRequester();
    state.lookup = mountWellingtonFixture();
    // 「去掉检查就变红」：action 里加一句 console.log(q) 会让这里变红。
    const secrets = ["Queen", "2/15 Queen St", "Mt Wellington", "auckland"];
    const spies = spyConsole();

    try {
      const suggest = (await route.action(
        actionArgs(lookupForm({ intent: "suggest", q: "Queen" }), {
          Cookie: cookie,
        }),
      )) as unknown as ActionResult;
      const resolve = (await route.action(
        actionArgs(lookupForm({ intent: "resolve", id: "pxid-1" }), {
          Cookie: cookie,
        }),
      )) as unknown as ActionResult;

      expect(suggest.init.status).toBe(200);
      expect(resolve.init.status).toBe(200);
      for (const spy of spies) {
        const output = JSON.stringify(spy.mock.calls);
        for (const secret of secrets) {
          expect(output).not.toContain(secret);
        }
      }
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });

  it("Hamilton Job 场景（会推 regionCode）：console.* 调用 0 次", async () => {
    const { route, cookie } = await loginRequester();
    // 会推出 regionCode 的前提（Hamilton Central 在 Waikato → E）：地址
    // 是隐私数据（ADR 0017），推算失败退回不带 region 也不打日志。
    await state.repo!.saveJob({
      requesterId: "requester-1",
      title: "Seed job",
      description: { text: "desc", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
      addressStreet: "1 Seed Street",
      addressSuburb: "Hamilton Central",
      addressCity: "Hamilton",
      addressPostcode: "3216",
    });
    const spies = spyConsole();

    try {
      const suggest = (await route.action(
        actionArgs(lookupForm({ intent: "suggest", q: "Queen" }), {
          Cookie: cookie,
        }),
      )) as unknown as ActionResult;

      expect(suggest.init.status).toBe(200);
      expect(state.lookup!.suggestRegionCodes).toEqual(["E"]);
      // 「去掉检查就变红」：action 里补一句 console.*（哪怕只打大区码）
      // 会让这里变红。
      for (const spy of spies) {
        expect(spy.mock.calls).toEqual([]);
      }
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });
});

// clientAction（#3133，R6 JOB-017）：fetcher 提交的 fetch 失败要按
// unavailable 降级（无候选、可手填），整页不跳 500。断网（TypeError）、
// 网关 5xx 的 HTML 解码失败（普通 Error）与上游网关 5xx（status≥500 的
// Response）都转；服务端的正常结果——400 invalid、400/403、409——原样
// 返回或抛出，行为不变。
describe("/requester/address-lookup clientAction：网络失败按 unavailable 降级", () => {
  async function loadClientAction() {
    const { route } = await loadRoutes();
    return route.clientAction;
  }

  function clientArgs(
    serverAction: () => Promise<unknown>,
  ): Route.ClientActionArgs {
    return { serverAction } as unknown as Route.ClientActionArgs;
  }

  /** unavailable 回包的形状与服务端降级一致：data.status、init 200。 */
  function expectUnavailable(result: unknown) {
    const actionResult = result as ActionResult;
    expect(actionResult.init.status).toBe(200);
    expect(actionResult.data).toEqual({ status: "unavailable" });
  }

  it("serverAction 抛 TypeError（断网）：返回 unavailable", async () => {
    const clientAction = await loadClientAction();
    const result = await clientAction(
      clientArgs(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    expectUnavailable(result);
  });

  it("serverAction 抛 503 Response（网关 5xx）：返回 unavailable", async () => {
    const clientAction = await loadClientAction();
    const result = await clientAction(
      clientArgs(async () => {
        throw new Response("Bad Gateway", { status: 503 });
      }),
    );
    expectUnavailable(result);
  });

  it("serverAction 抛普通 Error（5xx HTML 解码失败）：返回 unavailable", async () => {
    const clientAction = await loadClientAction();
    const result = await clientAction(
      clientArgs(async () => {
        throw new Error("Unable to decode turbostream response");
      }),
    );
    expectUnavailable(result);
  });

  // RR 对 .data 响应 status≥400 且没有 X-Remix-Response 头时抛的是
  // ErrorResponseImpl（fetchAndDecodeViaTurboStream）：有 status /
  // statusText / internal / data 字段但既不继承 Error 也不继承 Response，
  // 上面的 instanceof 分支都接不住，要用 isRouteErrorResponse 判。网关把
  // 503 的 HTML 页当响应体回来就是这条路。
  function routeError(status: number): unknown {
    return {
      status,
      statusText: status === 503 ? "Service Unavailable" : "Not Found",
      internal: false,
      data: "<html>gateway error page</html>",
    };
  }

  it("serverAction 抛 route error 形 503（ErrorResponseImpl）：返回 unavailable", async () => {
    const shape = routeError(503);
    // 锁形状与 RR 的判定一致：isRouteErrorResponse 认这个对象。
    expect(isRouteErrorResponse(shape)).toBe(true);
    const clientAction = await loadClientAction();
    const result = await clientAction(
      clientArgs(async () => {
        throw shape;
      }),
    );
    expectUnavailable(result);
  });

  it("serverAction 抛 route error 形 4xx（404）：原样抛出，不转 unavailable", async () => {
    const shape = routeError(404);
    expect(isRouteErrorResponse(shape)).toBe(true);
    const clientAction = await loadClientAction();
    const thrown = await catchThrown(() =>
      clientAction(
        clientArgs(async () => {
          throw shape;
        }),
      ),
    );
    expect(thrown).toBe(shape);
  });

  it("serverAction 返回 400 invalid：原样返回，不转 unavailable", async () => {
    const clientAction = await loadClientAction();
    const invalid = {
      data: { status: "invalid" },
      init: { status: 400, headers: { "Cache-Control": "private, no-store" } },
    };
    const result = await clientAction(clientArgs(async () => invalid));
    expect(result).toBe(invalid);
  });

  it("serverAction 抛 403 Response（跨站）：原样抛出，不转 unavailable", async () => {
    const clientAction = await loadClientAction();
    const thrown = await catchThrown(() =>
      clientAction(
        clientArgs(async () => {
          throw new Response(null, { status: 403 });
        }),
      ),
    );
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(403);
  });

  it("serverAction 抛 data 形 409：原样抛出，不转 unavailable", async () => {
    const clientAction = await loadClientAction();
    const conflict = { data: null, init: { status: 409 } };
    const thrown = await catchThrown(() =>
      clientAction(
        clientArgs(async () => {
          throw conflict;
        }),
      ),
    );
    expect(thrown).toBe(conflict);
  });

  it("serverAction 抛 4xx Response（404）：原样抛出，不转 unavailable", async () => {
    const clientAction = await loadClientAction();
    const thrown = await catchThrown(() =>
      clientAction(
        clientArgs(async () => {
          throw new Response(null, { status: 404 });
        }),
      ),
    );
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(404);
  });
});
