// /operator/categories 与 /operator 的 loader 契约（#179）：未登录 302 到
// /login?redirectTo=<原路径>（.data 请求剥后缀，#270），Requester / Worker
// 403（页面与 .data 请求都挡，#339），Operator 放行且返回全部 15 个预置
// Category（含停用，按 sortOrder 升序），展示串在服务端拼好。
// repository.server 换成内存 fake（写法同 app/routes/requester.jobs.test.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.categories";
import type { Route as IndexRoute } from "./+types/operator.index";
import { InMemoryRepository } from "../core/fakes";
import { serializeLangCookie } from "../i18n/lang.server";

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

async function loadRoutes() {
  vi.resetModules();
  const operatorCategories = await import("./operator.categories");
  const operatorIndex = await import("./operator.index");
  const { commitLogin } = await import("../auth/session.server");
  return { operatorCategories, operatorIndex, commitLogin };
}

function getCategoriesLoaderArgs(
  headers: Record<string, string> = {},
  url = "http://x/operator/categories",
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

function getIndexLoaderArgs(
  headers: Record<string, string> = {},
): IndexRoute.LoaderArgs {
  return {
    request: new Request("http://x/operator", { headers }),
    params: {},
    context: {},
  } as IndexRoute.LoaderArgs;
}

/** 把 loader 抛出的重定向 / 403 捕下来。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
});

describe("/operator/categories loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fcategories", async () => {
    const { operatorCategories } = await loadRoutes();

    const caught = await catchThrown(() =>
      operatorCategories.loader(getCategoriesLoaderArgs()),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fcategories",
    );
  });

  // #270：未登录的 .data 请求同样 302，且 redirectTo 要剥掉 .data 后缀，
  // 登录后回到页面地址而不是 turbo-stream 原始数据。
  it("未登录的 .data 请求：302 到 /login?redirectTo=%2Foperator%2Fcategories", async () => {
    const { operatorCategories } = await loadRoutes();

    const caught = await catchThrown(() =>
      operatorCategories.loader(
        getCategoriesLoaderArgs({}, "http://x/operator/categories.data"),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fcategories",
    );
  });

  it("Worker 登录：403", async () => {
    const { operatorCategories, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      operatorCategories.loader(getCategoriesLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：同样 403", async () => {
    const { operatorCategories, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      operatorCategories.loader(getCategoriesLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Worker / Requester 用 .data 请求：同样 403", async () => {
    const { operatorCategories, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        operatorCategories.loader(
          getCategoriesLoaderArgs(
            { Cookie: cookie },
            "http://x/operator/categories.data",
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/operator/categories loader：列表内容", () => {
  /** loader 下发给组件的行（展示串已在服务端拼好）。 */
  type Row = {
    id: string;
    sortOrder: number;
    name: string;
    callOutFee: string;
    minPhotos: number;
    warrantyDays: number;
    serviceFee: string;
    evidenceType: string;
    priceGuide: string;
    status: string;
  };

  async function loadAsOperator(
    operatorPermission?: "general" | "finance",
    lang?: "zh-CN",
  ): Promise<Row[]> {
    const { operatorCategories, commitLogin } = await loadRoutes();
    // 幂等：同一测试里换语言再调一次时，用户已建过（手机号唯一）。
    if ((await state.repo!.getUser("operator-test")) === undefined) {
      await state.repo!.createUser({
        id: "operator-test",
        phone: "+64210000005",
        role: "operator",
        ...(operatorPermission === undefined ? {} : { operatorPermission }),
      });
    }
    const cookie = await commitLogin(new Request("http://x/"), "operator-test");
    const cookieHeader =
      lang === undefined
        ? cookie
        : `${cookie}; ${await serializeLangCookie(lang)}`;
    const data = (await operatorCategories.loader(
      getCategoriesLoaderArgs({ Cookie: cookieHeader }),
    )) as { rows: Row[] };
    return data.rows;
  }

  it("general Operator：返回 15 个 Category，按 sortOrder 升序", async () => {
    const rows = await loadAsOperator("general");

    expect(rows).toHaveLength(15);
    const sortOrders = rows.map((row) => row.sortOrder);
    expect([...sortOrders].sort((a, b) => a - b)).toEqual(sortOrders);
    expect(rows[0]!.id).toBe("delivery");
    expect(rows[14]!.id).toBe("gasfitting");
  });

  it("finance Operator：同样放行（Category 配置不区分权限）", async () => {
    const rows = await loadAsOperator("finance");

    expect(rows).toHaveLength(15);
  });

  it("每行字段拼好：plumbing 的名称 / 上门费 / 质保期 / 费率 / Price Guide / 状态", async () => {
    const rows = await loadAsOperator("general");
    const plumbing = rows.find((row) => row.id === "plumbing");

    expect(plumbing).toBeDefined();
    expect(plumbing!.name).toBe("Plumbing");
    expect(plumbing!.callOutFee).toBe("NZ$80.00");
    expect(plumbing!.minPhotos).toBe(2);
    expect(plumbing!.warrantyDays).toBe(90);
    expect(plumbing!.serviceFee).toBe("5% + NZ$0.30");
    expect(plumbing!.evidenceType).toBe("Before / after photos");
    // Price Guide 占位为空（预置数据不带区间）。
    expect(plumbing!.priceGuide).toBe("—");
    expect(plumbing!.status).toBe("Active");
  });

  it("delivery 的证据类型是取货 + 送达照片", async () => {
    const rows = await loadAsOperator("general");
    const delivery = rows.find((row) => row.id === "delivery");

    expect(delivery!.evidenceType).toBe("Pickup + delivery photos");
  });

  it("后台新增的 test- 类目：名称按语言取 names，缺的语言回落另一种（#362）", async () => {
    const plumbing = (await state.repo!.getCategory("plumbing"))!;
    await state.repo!.saveCategory({
      ...plumbing,
      id: "test-hvac",
      names: { en: "HVAC", "zh-CN": "暖通空调" },
    });
    await state.repo!.saveCategory({
      ...plumbing,
      id: "test-painting",
      names: { "zh-CN": "油漆粉刷" },
    });

    // en：两种语言都有时用 en，只有 zh-CN 时用 zh-CN（不显示裸 key）。
    const en = await loadAsOperator("general");
    expect(en.find((row) => row.id === "test-hvac")!.name).toBe("HVAC");
    expect(en.find((row) => row.id === "test-painting")!.name).toBe("油漆粉刷");

    // zh-CN 界面：按 names 里的中文名。
    const zh = await loadAsOperator("general", "zh-CN");
    expect(zh.find((row) => row.id === "test-hvac")!.name).toBe("暖通空调");
    expect(zh.find((row) => row.id === "test-painting")!.name).toBe("油漆粉刷");
  });
});

describe("/operator loader：入口 302 到 /operator/categories", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator", async () => {
    const { operatorIndex } = await loadRoutes();

    const caught = await catchThrown(() =>
      operatorIndex.loader(getIndexLoaderArgs()),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator",
    );
  });

  it("Operator 登录：302 到 /operator/categories", async () => {
    const { operatorIndex, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "operator-1",
      phone: "+64210000004",
      role: "operator",
    });
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    // 权限相符时 loader 正常返回 redirect() 的 Response（不抛出）。
    const response = (await operatorIndex.loader(
      getIndexLoaderArgs({ Cookie: cookie }),
    )) as Response;

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/operator/categories");
  });
});

describe("zh-CN 字典：Category 按术语表当专有词保留英文", () => {
  it("operator.categories.* 不把 Category 译成「类目」", async () => {
    const { t } = await import("../i18n");
    expect(t("zh-CN", "operator.categories.metaTitle")).toBe("Category · Labors");
    expect(t("zh-CN", "operator.categories.title")).toBe("Category");
    expect(t("zh-CN", "operator.categories.column.name")).toBe("Category");
    expect(t("zh-CN", "operator.categories.empty")).toBe("还没有 Category。");
    expect(t("zh-CN", "operator.categories.description")).toBe(
      "平台维护的 Job Category，按列表顺序展示。",
    );
  });
});
