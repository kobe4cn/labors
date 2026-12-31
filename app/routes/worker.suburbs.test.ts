import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/worker.suburbs";
import { InMemoryRepository } from "../core/fakes";
import { NZ_SUBURB_CENTROIDS } from "../core/nz-suburbs";
import { allMaliciousStrings, nonStrings } from "../test/malicious-inputs";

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

async function loadRoute() {
  vi.resetModules();
  return import("./worker.suburbs");
}

const SUBURBS_URL = "http://x/worker/suburbs";
const SUBURBS_DATA_URL = "http://x/worker/suburbs.data";

function actionArgs(
  body: BodyInit,
  headers: Record<string, string> = {},
  options: { url?: string; omitOrigin?: boolean } = {},
): Route.ActionArgs {
  // Origin 默认带上（同站 http://x）；跨站用例经 headers 覆盖成别站。
  // omitOrigin 用于「三个来源头都不带」的用例：不能靠传 undefined 覆盖，
  // 那样默认值会留在请求里。
  const originHeaders: Record<string, string> = options.omitOrigin
    ? {}
    : { Origin: "http://x" };
  return {
    request: new Request(options.url ?? SUBURBS_URL, {
      method: "post",
      body,
      headers: { ...originHeaders, ...headers },
    }),
    context: {},
  } as Route.ActionArgs;
}

function cityForm(city?: string): FormData {
  const form = new FormData();
  if (city !== undefined) {
    form.set("city", city);
  }
  return form;
}

/** action 抛出的 Response（401 / 403）与返回值都捕下来。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

/** action 直接调用的返回形状（data() 的 TypedResponse）。 */
type ActionResult = {
  data: { suburbs?: string[] } | undefined;
  init?: ResponseInit;
};

async function createUser(
  id: string,
  phone: string,
  role: "worker" | "requester" | "operator",
  operatorPermission?: "general" | "finance",
) {
  await state.repo!.createUser({
    id,
    phone,
    role,
    ...(operatorPermission === undefined ? {} : { operatorPermission }),
  });
  const { commitLogin } = await import("../auth/session.server");
  return commitLogin(new Request("http://x/"), id);
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
});

/** 从内置表派生 Auckland 的期望城区名单（去重、按字母排序，只含名称）。 */
function expectedAucklandSuburbs(): string[] {
  return [
    ...new Set(
      NZ_SUBURB_CENTROIDS
        .filter((entry) => entry.city === "Auckland")
        .map((entry) => entry.suburb),
    ),
  ].sort();
}

describe("/worker/suburbs action：权限门禁", () => {
  it("未登录：直接请求与 .data 请求都 401", async () => {
    const route = await loadRoute();

    for (const url of [SUBURBS_URL, SUBURBS_DATA_URL]) {
      const caught = await catchThrown(() =>
        route.action(actionArgs(cityForm("Auckland"), {}, { url })),
      );

      expect(caught).toBeInstanceOf(Response);
      expect((caught as Response).status).toBe(401);
    }
  });

  it.each([
    { label: "Requester", id: "requester-1", phone: "+64210000003", role: "requester" as const },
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
    "$label：直接请求与 .data 请求都 403",
    async ({ id, phone, role, operatorPermission }) => {
      const route = await loadRoute();
      const cookie = await createUser(id, phone, role, operatorPermission);

      for (const url of [SUBURBS_URL, SUBURBS_DATA_URL]) {
        const caught = await catchThrown(() =>
          route.action(
            actionArgs(cityForm("Auckland"), { Cookie: cookie }, { url }),
          ),
        );

        expect((caught as Response).status).toBe(403);
      }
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
    { label: "不带任何来源头", headers: {}, omitOrigin: true, expectedStatus: 403 },
  ];
  it.each(crossSiteCases)(
    "跨站 POST（$label）：$expectedStatus，不返回名单",
    async ({ headers, omitOrigin, expectedStatus }) => {
    const route = await loadRoute();
    const cookie = await createUser("worker-1", "+64210000002", "worker");

    // rejectCrossSitePost 的拒绝是 return 不是 throw（写法同
    // requester.address-lookup 的跨站用例）。
    const response = (await route.action(
      actionArgs(cityForm("Auckland"), { Cookie: cookie, ...headers }, {
        omitOrigin,
      }),
    )) as Response;

    expect(response.status).toBe(expectedStatus);
    expect(await response.text()).toBe("");
    expect(response.headers.get("Cache-Control")).toBeNull();
  });
});

describe("/worker/suburbs action：Worker 查询", () => {
  it("city=Auckland：200，返回该城市完整的 LINZ 城区名（去重、排序、只含名称），no-store", async () => {
    const route = await loadRoute();
    const cookie = await createUser("worker-1", "+64210000002", "worker");

    const result = (await route.action(
      actionArgs(cityForm("Auckland"), { Cookie: cookie }),
    )) as unknown as ActionResult;

    expect(result.init?.status).toBe(200);
    expect(result.data).toEqual({ suburbs: expectedAucklandSuburbs() });
    expect(result.data?.suburbs).toContain("Manukau City Centre");
    // Conifer Grove 的所属城镇是 Takanini：不在 Auckland 名单里。
    expect(result.data?.suburbs).not.toContain("Conifer Grove");
    // 名单只含名称，不带坐标。
    expect(result.data?.suburbs?.every((name) => typeof name === "string")).toBe(
      true,
    );
    expect(new Headers(result.init?.headers).get("Cache-Control")).toBe(
      "private, no-store",
    );
  });

  it("归一化匹配：auckland / AUCKLAND / 首尾带空白同 Auckland", async () => {
    const route = await loadRoute();
    const cookie = await createUser("worker-1", "+64210000002", "worker");

    for (const city of ["auckland", "AUCKLAND", "  Auckland  "]) {
      const result = (await route.action(
        actionArgs(cityForm(city), { Cookie: cookie }),
      )) as unknown as ActionResult;
      expect(result.data).toEqual({ suburbs: expectedAucklandSuburbs() });
    }
  });

  it("city 缺失：200 空名单", async () => {
    const route = await loadRoute();
    const cookie = await createUser("worker-1", "+64210000002", "worker");

    const result = (await route.action(
      actionArgs(cityForm(), { Cookie: cookie }),
    )) as unknown as ActionResult;

    expect(result.init?.status).toBe(200);
    expect(result.data).toEqual({ suburbs: [] });
  });

  it.each(nonStrings.concat(allMaliciousStrings))(
    "city 传 $label：200 空名单",
    async ({ value }) => {
      const route = await loadRoute();
      const cookie = await createUser("worker-1", "+64210000002", "worker");

      const form = new FormData();
      // 非字符串值直接塞 File（formData.get 只会回字符串或 File）；
      // 字符串值原样塞。
      form.set("city", typeof value === "string" ? value : new File([], "x"));

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as unknown as ActionResult;

      expect(result.init?.status).toBe(200);
      expect(result.data).toEqual({ suburbs: [] });
    },
  );
});
