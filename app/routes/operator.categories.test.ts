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
    feeFollowsGlobal: boolean;
    serviceFeeOff: boolean;
    paymentFee: string;
    paymentFeeMode: "global" | "custom" | "off";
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
    // plumbing 跟随全局（迁移 0102 后预置都跟随）：费率取全局当前生效值
    //（初始排期 5% + NZ$0.00），不是库里残留的 5% + NZ$0.30（#3028）。
    expect(plumbing!.serviceFee).toBe("5% + NZ$0.00");
    expect(plumbing!.feeFollowsGlobal).toBe(true);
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

  describe("跟随全局的 Service Fee（#3028）", () => {
    /**
     * 复现议题里的残留场景：把 plumbing 先设成单独 0%（feeFollowsGlobal
     * 键去掉、列值存 0% + NZ$0.00），再切回跟随全局——现有设计有意保留
     * 旧列值供以后切回单独设置时回填，库里 serviceFeeRate 留着
     * 0% + NZ$0.00。
     */
    async function leaveStaleRateOnFollowGlobal(): Promise<void> {
      const plumbing = (await state.repo!.getCategory("plumbing"))!;
      // 先设单独 0%：不带 feeFollowsGlobal 键 = 单独设置。
      const { feeFollowsGlobal: _follows, ...separate } = plumbing;
      await state.repo!.saveCategory({
        ...separate,
        serviceFeeRate: { bps: 0, fixed: 0 },
      });
      // 再切回跟随全局：列值不清（category-form 保留旧值回填）。
      await state.repo!.saveCategory({
        ...separate,
        serviceFeeRate: { bps: 0, fixed: 0 },
        feeFollowsGlobal: true,
      });
    }

    it("跟随全局的 Category：下发全局当前生效费率与跟随标记，不读库里残留的列值", async () => {
      await leaveStaleRateOnFollowGlobal();
      const rows = await loadAsOperator("general");
      const plumbing = rows.find((row) => row.id === "plumbing");

      // 全局当前生效的是初始排期 5% + NZ$0.00；残留列值 0% + NZ$0.00 不能透出。
      expect(plumbing!.serviceFee).toBe("5% + NZ$0.00");
      expect(plumbing!.feeFollowsGlobal).toBe(true);
      // 跟随全局的行不是「不收」（#3480）：哪怕残留列值是 0/0。
      expect(plumbing!.serviceFeeOff).toBe(false);
    });

    it("单独设置的 Category：照旧显示自己的费率", async () => {
      const plumbing = (await state.repo!.getCategory("plumbing"))!;
      const { feeFollowsGlobal: _follows, ...separate } = plumbing;
      await state.repo!.saveCategory({
        ...separate,
        serviceFeeRate: { bps: 300, fixed: 0 },
      });
      const rows = await loadAsOperator("general");
      const plumbingRow = rows.find((row) => row.id === "plumbing");

      expect(plumbingRow!.serviceFee).toBe("3% + NZ$0.00");
      expect(plumbingRow!.feeFollowsGlobal).toBe(false);
    });

    it("全局费率排期生效前后：未生效的排期不影响当前值，到点后取最新生效的一条", async () => {
      // 未生效的排期（一年后 1% + NZ$0.05）：当前仍显示 5% + NZ$0.00。
      await state.repo!.appendFeeRateSchedule({
        effectiveFrom: new Date(Date.now() + 365 * 86_400_000),
        rates: {
          serviceFee: { bps: 100, fixed: 5 },
          paymentFee: { bps: 270, fixed: 30 },
        },
        createdBy: "operator-test",
        createdAt: new Date(),
      });
      let rows = await loadAsOperator("general");
      let plumbing = rows.find((row) => row.id === "plumbing");
      expect(plumbing!.serviceFee).toBe("5% + NZ$0.00");
      expect(plumbing!.feeFollowsGlobal).toBe(true);

      // 已生效的排期（1 秒前 1% + NZ$0.05）：列表立即取它。
      await state.repo!.appendFeeRateSchedule({
        effectiveFrom: new Date(Date.now() - 1_000),
        rates: {
          serviceFee: { bps: 100, fixed: 5 },
          paymentFee: { bps: 270, fixed: 30 },
        },
        createdBy: "operator-test",
        createdAt: new Date(),
      });
      rows = await loadAsOperator("general");
      plumbing = rows.find((row) => row.id === "plumbing");
      expect(plumbing!.serviceFee).toBe("1% + NZ$0.05");
      expect(plumbing!.feeFollowsGlobal).toBe(true);
    });
  });

  // 「不收」（#3480，#3426 方案 A）：loader 只下发 serviceFeeOff 标记，
  // 显示串仍是格式化费率（渲染层按标记换成「不收」文案）。口径是
  // 「单独设置（无跟随标记）且 0/0」——手填「自定义 0%」存的也是这个
  // 形态，两者显示一致、计费一致。
  describe("不收的服务费列（#3480）", () => {
    it("单独设置 0/0：serviceFeeOff 为 true，serviceFee 仍是 0% + NZ$0.00；其他跟随全局的行不受影响", async () => {
      const plumbing = (await state.repo!.getCategory("plumbing"))!;
      const { feeFollowsGlobal: _follows, ...separate } = plumbing;
      await state.repo!.saveCategory({
        ...separate,
        serviceFeeRate: { bps: 0, fixed: 0 },
      });
      const rows = await loadAsOperator("general");
      const plumbingRow = rows.find((row) => row.id === "plumbing");

      expect(plumbingRow!.serviceFeeOff).toBe(true);
      expect(plumbingRow!.serviceFee).toBe("0% + NZ$0.00");
      expect(plumbingRow!.feeFollowsGlobal).toBe(false);
      // 否定断言前置：其他跟随全局的行不是「不收」，不是整列都换文案。
      expect(rows.find((row) => row.id === "delivery")!.serviceFeeOff).toBe(
        false,
      );
    });

    it("跟随全局且全局本身 0/0：仍按跟随全局下发，serviceFeeOff 为 false", async () => {
      await state.repo!.appendFeeRateSchedule({
        effectiveFrom: new Date(Date.now() - 1_000),
        rates: {
          serviceFee: { bps: 0, fixed: 0 },
          paymentFee: { bps: 270, fixed: 30 },
        },
        createdBy: "operator-test",
        createdAt: new Date(),
      });
      const rows = await loadAsOperator("general");
      const plumbing = rows.find((row) => row.id === "plumbing");

      expect(plumbing!.serviceFee).toBe("0% + NZ$0.00");
      expect(plumbing!.feeFollowsGlobal).toBe(true);
      expect(plumbing!.serviceFeeOff).toBe(false);
    });
  });

  describe("支付手续费列（#3046）：下发实际生效的支付手续费", () => {
    it("跟随全局：paymentFee 取全局当前生效值（初始排期 2.7% + NZ$0.30），paymentFeeMode 为 global", async () => {
      const rows = await loadAsOperator("general");
      const plumbing = rows.find((row) => row.id === "plumbing");

      expect(plumbing!.paymentFee).toBe("2.7% + NZ$0.30");
      expect(plumbing!.paymentFeeMode).toBe("global");
    });

    it("custom：下发 Category 自己的费率，paymentFeeMode 为 custom", async () => {
      const plumbing = (await state.repo!.getCategory("plumbing"))!;
      await state.repo!.saveCategory({
        ...plumbing,
        paymentFeeMode: "custom",
        paymentFeeRate: { bps: 300, fixed: 50 },
      });
      const rows = await loadAsOperator("general");
      const plumbingRow = rows.find((row) => row.id === "plumbing");

      expect(plumbingRow!.paymentFee).toBe("3% + NZ$0.50");
      expect(plumbingRow!.paymentFeeMode).toBe("custom");
    });

    it("off：显示 0% + NZ$0.00，不读残留的 paymentFeeRate，paymentFeeMode 为 off", async () => {
      const plumbing = (await state.repo!.getCategory("plumbing"))!;
      // 再造「残留」：先存 custom 带费率，切 off 时把费率原样传回去（旧
      // 表单不清费率的提交形态）。仓库契约把非 custom 模式的费率归一掉
      //（contract #3042），行值仍是 0% + NZ$0.00——只可能来自模式判断，
      // 不可能来自列值（off 直接读 paymentFeeRate 的写法这里必红）。
      await state.repo!.saveCategory({
        ...plumbing,
        paymentFeeMode: "custom",
        paymentFeeRate: { bps: 300, fixed: 50 },
      });
      await state.repo!.saveCategory({
        ...plumbing,
        paymentFeeMode: "off",
        paymentFeeRate: { bps: 300, fixed: 50 },
      });
      const rows = await loadAsOperator("general");
      const plumbingRow = rows.find((row) => row.id === "plumbing");

      expect(plumbingRow!.paymentFee).toBe("0% + NZ$0.00");
      expect(plumbingRow!.paymentFeeMode).toBe("off");
    });

    it("全局排期生效前后：跟随全局的行取已生效那条的支付手续费，不取未来那条，且不影响 Service Fee", async () => {
      // 未来排期（一年后支付手续费 3.5% + NZ$0.40，Service Fee 不动）：
      // 当前仍显示初始的 2.7% + NZ$0.30。
      await state.repo!.appendFeeRateSchedule({
        effectiveFrom: new Date(Date.now() + 365 * 86_400_000),
        rates: {
          serviceFee: { bps: 500, fixed: 0 },
          paymentFee: { bps: 350, fixed: 40 },
        },
        createdBy: "operator-test",
        createdAt: new Date(),
      });
      let rows = await loadAsOperator("general");
      let plumbing = rows.find((row) => row.id === "plumbing");
      expect(plumbing!.paymentFee).toBe("2.7% + NZ$0.30");
      expect(plumbing!.paymentFeeMode).toBe("global");

      // 已生效排期（1 秒前，Service Fee 不动）：支付手续费立即取它；
      // Service Fee 列不受这条排期影响（两列各取各的生效值）。
      await state.repo!.appendFeeRateSchedule({
        effectiveFrom: new Date(Date.now() - 1_000),
        rates: {
          serviceFee: { bps: 500, fixed: 0 },
          paymentFee: { bps: 350, fixed: 40 },
        },
        createdBy: "operator-test",
        createdAt: new Date(),
      });
      rows = await loadAsOperator("general");
      plumbing = rows.find((row) => row.id === "plumbing");
      expect(plumbing!.paymentFee).toBe("3.5% + NZ$0.40");
      expect(plumbing!.paymentFeeMode).toBe("global");
      expect(plumbing!.serviceFee).toBe("5% + NZ$0.00");
    });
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
    expect(t("zh-CN", "operator.categories.metaTitle")).toBe("Category · Worko");
    expect(t("zh-CN", "operator.categories.title")).toBe("Category");
    expect(t("zh-CN", "operator.categories.column.name")).toBe("Category");
    expect(t("zh-CN", "operator.categories.empty")).toBe("还没有 Category。");
    expect(t("zh-CN", "operator.categories.description")).toBe(
      "平台维护的工单 Category，按列表顺序展示。",
    );
  });
});
