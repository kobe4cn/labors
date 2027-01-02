// /operator/bonus-candidates（页面）与 /operator/bonus-candidates/csv
// （导出）的路由契约（#2871，UAT 第四轮 Q5）：
// - 财务门禁（ADR 0006）：未登录 302 到登录页，Worker / Requester /
//   general Operator / 权限为空或脏值的 Operator 403，页面与 .data 请求
//   都挡，CSV 路由同样挡。
// - 月份接线：不传或非法（含恶意输入类别的样例、超范围）回落默认月份
//   （NZ 上一个自然月），合法月份透传给 loadBonusCandidates；CSV 对非法
//   月份与多值 month 返回 400 且不查数据（失败路径无副作用）。
// loadBonusCandidates 整体 mock（#2818 已测它自己的计算；夹具的
// payoutRouteMarketplaceModule 只有 getServerMarketplace，撑不起它的默认
// sources，见票面 Watch out）：这里只测路由的接线与门禁。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.bonus-candidates";
import type { Route as CsvRoute } from "./+types/operator.bonus-candidates.csv";
// 夹具要排在其余模块前面 import：vi.mock 提升到文件最前面，下面的
// lang.server → session.server → repository.server 一 import 就会触发
// mock 工厂（写法同 operator.payouts.test.ts）。
import {
  catchThrown,
  createOperator,
  dirtyOperatorPermission,
  DIRTY_PERMISSIONS,
  PAYOUT_ROUTE_NOW as NOW,
  payoutRouteRepositoryModule,
  payoutRouteState as state,
  resetPayoutRouteState,
} from "../test/payout-routes";
import type { BonusCandidatesResult } from "../core/bonus-candidates";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

vi.mock("../db/repository.server", () => payoutRouteRepositoryModule());
vi.mock("../operator/bonus-candidates.server", () => ({
  loadBonusCandidates: vi.fn(),
}));

// NZ 2026-12-15：当月 2026-12，默认（上一个自然月）2026-11，可选最早
// 2025-12。
const MONTH = "2026-12";
const DEFAULT_MONTH = "2026-11";
const PAGE_URL = "http://x/operator/bonus-candidates";
const DATA_URL = "http://x/operator/bonus-candidates.data";
const CSV_URL = "http://x/operator/bonus-candidates/csv";

const MOCK_RESULT: BonusCandidatesResult = {
  rows: [
    {
      workerId: "worker-1",
      displayName: "Worker 1",
      tier: "senior",
      reliabilityScore: 90,
      completedCount: 2,
      jobPriceTotal: 20_000,
      serviceFeeTotal: 1_000,
    },
  ],
  totals: {
    workers: 1,
    completedCount: 2,
    jobPriceTotal: 20_000,
    serviceFeeTotal: 1_000,
  },
};

beforeEach(() => {
  resetPayoutRouteState();
  // loader 里 new Date() 取「现在」：固定到 NOW，默认月份的断言才确定。
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

async function loadRoutes() {
  vi.resetModules();
  const page = await import("./operator.bonus-candidates");
  const csv = await import("./operator.bonus-candidates.csv");
  const { loadBonusCandidates } = await import(
    "../operator/bonus-candidates.server"
  );
  const { commitLogin } = await import("../auth/session.server");
  return {
    page,
    csv,
    loadBonusCandidates: vi.mocked(loadBonusCandidates),
    commitLogin,
  };
}

function rawLoaderArgs(headers: Record<string, string>, url: string) {
  return {
    request: new Request(url, { headers }),
    params: {},
    context: {},
  };
}

/** 页面路由的 loader 参数（.data 请求同 loader）。 */
function pageLoaderArgs(
  headers: Record<string, string> = {},
  url = PAGE_URL,
): Route.LoaderArgs {
  return rawLoaderArgs(headers, url) as Route.LoaderArgs;
}

/** CSV 路由的 loader 参数：两个路由的 loaderData 形状不同，类型分开。 */
function csvLoaderArgs(
  headers: Record<string, string> = {},
  url = CSV_URL,
): CsvRoute.LoaderArgs {
  return rawLoaderArgs(headers, url) as CsvRoute.LoaderArgs;
}

/** 财务 Operator 的会话 cookie。 */
async function financeCookie(): Promise<string> {
  return createOperator("operator-1", "+64210000004", "finance");
}

// 冷导入与转译挪到这里（#4007）：用例里 vi.resetModules() 后再 import 时
// 转译结果已缓存，单条用例不再承担冷导入耗时；这里不调 helper，避免 reset 与状态副作用。
beforeAll(async () => {
  await import("./operator.bonus-candidates");
  await import("./operator.bonus-candidates.csv");
  await import("../auth/session.server");
  await import("../operator/bonus-candidates.server");
}, 60_000);

describe("页面与 CSV loader：财务门禁", () => {
  let routes: Awaited<ReturnType<typeof loadRoutes>>;

  beforeEach(async () => {
    routes = await loadRoutes();
    routes.loadBonusCandidates.mockResolvedValue(MOCK_RESULT);
  });

  it("未登录访问页面：302 到 /login?redirectTo=%2Foperator%2Fbonus-candidates", async () => {
    const caught = await catchThrown(() =>
      routes.page.loader(pageLoaderArgs()),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fbonus-candidates",
    );
  });

  it("未登录访问 CSV：同样 302，Location 指向 CSV 路径", async () => {
    const caught = await catchThrown(() =>
      routes.csv.loader(csvLoaderArgs({}, CSV_URL)),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fbonus-candidates%2Fcsv",
    );
  });

  it("Worker / Requester 登录：页面与 .data 都 403", async () => {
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
      const cookie = await routes.commitLogin(new Request("http://x/"), userId);
      for (const url of [PAGE_URL, DATA_URL]) {
        const caught = await catchThrown(() =>
          routes.page.loader(pageLoaderArgs({ Cookie: cookie }, url)),
        );
        expect((caught as { init?: ResponseInit }).init?.status, `${userId} ${url}`).toBe(403);
      }
      // CSV 路由同样挡。
      const caught = await catchThrown(() =>
        routes.csv.loader(csvLoaderArgs({ Cookie: cookie }, CSV_URL)),
      );
      expect((caught as { init?: ResponseInit }).init?.status, `${userId} csv`).toBe(403);
    }
  });

  it("general Operator：页面、.data 与 CSV 都 403（名单只归财务，ADR 0006）", async () => {
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    for (const url of [PAGE_URL, DATA_URL]) {
      const caught = await catchThrown(() =>
        routes.page.loader(pageLoaderArgs({ Cookie: cookie }, url)),
      );
      expect((caught as { init?: ResponseInit }).init?.status, url).toBe(403);
    }
    const caught = await catchThrown(() =>
      routes.csv.loader(csvLoaderArgs({ Cookie: cookie }, CSV_URL)),
    );
    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("未设权限的 Operator：同样 403（按最小权限处理）", async () => {
    const cookie = await createOperator("operator-none", "+64219941099");

    const caught = await catchThrown(() =>
      routes.page.loader(pageLoaderArgs({ Cookie: cookie })),
    );
    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    const csvCaught = await catchThrown(() =>
      routes.csv.loader(csvLoaderArgs({ Cookie: cookie }, CSV_URL)),
    );
    expect((csvCaught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 权限列脏值：createUser 的 fail-closed 校验造不进，绕过它——建一个
  // 不带权限的 Operator 登录，再让 getUser 返回脏值（模拟库里已有的脏
  // 数据）。requireOperator 严格比较 "finance"，脏值一律 403。
  it.each(
    DIRTY_PERMISSIONS.flatMap(([label, permission]) =>
      [
        ["页面", PAGE_URL],
        [".data", DATA_URL],
        ["CSV", CSV_URL],
      ].map(([kind, url]) => [label, kind, url, permission] as const),
    ),
  )(
    "权限列为 %s 的 Operator 请求%s：403",
    async (_label, _kind, url, permission) => {
      const cookie = await createOperator("operator-dirty", "+64219941098");
      dirtyOperatorPermission(state.repo!, permission);

      const caught = await catchThrown(() =>
        url === CSV_URL
          ? routes.csv.loader(csvLoaderArgs({ Cookie: cookie }, url))
          : routes.page.loader(pageLoaderArgs({ Cookie: cookie }, url)),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    },
  );

  it("财务 Operator：页面放行，名单行、合计与 loadBonusCandidates 的结果一致", async () => {
    const cookie = await financeCookie();

    const data = await routes.page.loader(pageLoaderArgs({ Cookie: cookie }));

    expect(data.rows).toEqual(MOCK_RESULT.rows);
    expect(data.totals).toEqual(MOCK_RESULT.totals);
  });

  it("财务 Operator：CSV 放行，响应是 CSV 附件且 no-store", async () => {
    const cookie = await financeCookie();

    const response = await routes.csv.loader(csvLoaderArgs({ Cookie: cookie }, CSV_URL));

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(200);
    expect((response as Response).headers.get("Content-Type")).toBe(
      "text/csv; charset=utf-8",
    );
    expect((response as Response).headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("页面 loader：月份接线", () => {
  let routes: Awaited<ReturnType<typeof loadRoutes>>;

  beforeEach(async () => {
    routes = await loadRoutes();
    routes.loadBonusCandidates.mockResolvedValue(MOCK_RESULT);
  });

  it("不传 month：查默认月份（NZ 上一个自然月），下发 13 个选项", async () => {
    const cookie = await financeCookie();

    const data = await routes.page.loader(pageLoaderArgs({ Cookie: cookie }));

    expect(data.month).toBe(DEFAULT_MONTH);
    expect(routes.loadBonusCandidates).toHaveBeenCalledTimes(1);
    expect(routes.loadBonusCandidates.mock.calls[0]?.[0]).toBe(DEFAULT_MONTH);
    expect(routes.loadBonusCandidates.mock.calls[0]?.[2]).toBe("en");
    expect(data.options).toHaveLength(13);
    expect(data.options[0]).toBe(MONTH);
    expect(data.options[12]).toBe("2025-12");
  });

  it("合法月份：透传给 loadBonusCandidates 并下发", async () => {
    const cookie = await financeCookie();

    const data = await routes.page.loader(
      pageLoaderArgs({ Cookie: cookie }, `${PAGE_URL}?month=${MONTH}`),
    );

    expect(data.month).toBe(MONTH);
    expect(routes.loadBonusCandidates.mock.calls[0]?.[0]).toBe(MONTH);
  });

  // 查询参数永远是字符串，nonStrings 类别进不来 URL；其余类别各取样例，
  // 外加格式对但超范围的月份。一律回落默认月份，页面不报错。
  it.each(
    [
      ...controlChars.slice(0, 2),
      ...slashBackslash.slice(0, 2),
      ...nonAsciiLookalikes.slice(0, 2),
      ...protocolAndAt.slice(0, 2),
      ...emptyAndLong.slice(0, 2),
    ].map(({ label, value }) => ({ label, value })),
  )("恶意 month（$label）：回落默认月份", async ({ value }) => {
    const cookie = await financeCookie();

    const data = await routes.page.loader(
      pageLoaderArgs(
        { Cookie: cookie },
        `${PAGE_URL}?month=${encodeURIComponent(value)}`,
      ),
    );

    expect(data.month).toBe(DEFAULT_MONTH);
    expect(routes.loadBonusCandidates.mock.calls[0]?.[0]).toBe(DEFAULT_MONTH);
  });

  it.each([
    ["往前 13 个月", "2025-11"],
    ["未来的月份", "2027-01"],
    ["月份越界", "2026-13"],
    ["缺个位月份", "2026-1"],
    ["整串日期", "2026-12-01"],
  ])("格式对但超范围的 month（%s）：回落默认月份", async (_label, value) => {
    const cookie = await financeCookie();

    const data = await routes.page.loader(
      pageLoaderArgs({ Cookie: cookie }, `${PAGE_URL}?month=${value}`),
    );

    expect(data.month).toBe(DEFAULT_MONTH);
    expect(routes.loadBonusCandidates.mock.calls[0]?.[0]).toBe(DEFAULT_MONTH);
  });
});

describe("CSV loader：month 参数", () => {
  let routes: Awaited<ReturnType<typeof loadRoutes>>;

  beforeEach(async () => {
    routes = await loadRoutes();
    routes.loadBonusCandidates.mockResolvedValue(MOCK_RESULT);
  });

  it("缺省 month：用默认月份，文件名带上月份", async () => {
    const cookie = await financeCookie();

    const response = await routes.csv.loader(
      csvLoaderArgs({ Cookie: cookie }, CSV_URL),
    );

    expect((response as Response).status).toBe(200);
    expect((response as Response).headers.get("Content-Disposition")).toBe(
      `attachment; filename="bonus-candidates-${DEFAULT_MONTH}.csv"`,
    );
    expect(routes.loadBonusCandidates.mock.calls[0]?.[0]).toBe(DEFAULT_MONTH);
  });

  it("合法 month：透传", async () => {
    const cookie = await financeCookie();

    const response = await routes.csv.loader(
      csvLoaderArgs({ Cookie: cookie }, `${CSV_URL}?month=${MONTH}`),
    );

    expect((response as Response).status).toBe(200);
    expect(routes.loadBonusCandidates.mock.calls[0]?.[0]).toBe(MONTH);
  });

  it("非法 month：400，不查数据（失败路径无副作用）", async () => {
    const cookie = await financeCookie();

    const response = await routes.csv.loader(
      csvLoaderArgs({ Cookie: cookie }, `${CSV_URL}?month=2025-11`),
    );

    expect((response as Response).status).toBe(400);
    expect(routes.loadBonusCandidates).not.toHaveBeenCalled();
  });

  it.each([
    ...controlChars.slice(0, 1),
    ...slashBackslash.slice(0, 1),
    ...nonAsciiLookalikes.slice(0, 1),
    ...emptyAndLong.slice(0, 1),
  ] as ReadonlyArray<{ label: string; value: string }>)(
    "恶意 month（$label）：400 且不查数据",
    async ({ value }) => {
      const cookie = await financeCookie();

      const response = await routes.csv.loader(
        csvLoaderArgs(
          { Cookie: cookie },
          `${CSV_URL}?month=${encodeURIComponent(value)}`,
        ),
      );

      expect((response as Response).status).toBe(400);
      expect(routes.loadBonusCandidates).not.toHaveBeenCalled();
    },
  );

  it("month 多于一个值：400，不查数据", async () => {
    const cookie = await financeCookie();

    const response = await routes.csv.loader(
      csvLoaderArgs(
        { Cookie: cookie },
        `${CSV_URL}?month=${MONTH}&month=${DEFAULT_MONTH}`,
      ),
    );

    expect((response as Response).status).toBe(400);
    expect(routes.loadBonusCandidates).not.toHaveBeenCalled();
  });
});
