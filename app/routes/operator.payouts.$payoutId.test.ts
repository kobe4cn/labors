// /operator/payouts/:payoutId（批次明细页）与 /operator/payouts/:payoutId/csv
//（付款文件）的 loader 契约（#1310，ADR 0015）。两个入口都下发完整银行
// 账号：财务门禁（ADR 0006——未登录 302 到登录页，Worker / Requester /
// general Operator / 未设权限 / 权限列脏值一律 403，页面与 .data 请求都挡）
// 必须排在 404 之前，否则非财务角色能凭 403 / 404 探测批次是否存在。
// 放行后断言：明细页按行号列出建批时的户名、完整账号、金额、Reference
// 与状态（建批后 Worker 改绑账户也不变）；CSV 的响应头与内容；旧批次
//（没有批次行）的空态；不存在的批次与非法形状的 id 都是 404。#1605
// 起 loader 按批次行的账号快照逐行算 branchUnregistered（银行 / 支行号
// 不在登记范围内的历史账号），打开页面不改、不删这些账号。
// 夹具（mock、共享 state、账号 / 批次数据）在 app/test/payout-routes.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route as PageRoute } from "./+types/operator.payouts.$payoutId";
import type { Route as CsvRoute } from "./+types/operator.payouts.$payoutId.csv";
// 夹具要排在其余模块前面 import：vi.mock 提升到文件最前面，后面的模块
// 一 import 就会触发 mock 工厂，那时夹具必须已经初始化。
import {
  acceptedJob,
  bankedWorker,
  catchThrown,
  createOperator,
  createUserAndLogin,
  dirtyOperatorPermission,
  DIRTY_PERMISSIONS,
  PAYOUT_ROUTE_NOW,
  payoutRouteAuditLogModule,
  payoutRouteMarketplaceModule,
  payoutRouteRepositoryModule,
  payoutRouteState as state,
  resetPayoutRouteState,
} from "../test/payout-routes";
import {
  controlChars,
  emptyAndLong,
  nonStrings,
  type MaliciousCase,
} from "../test/malicious-inputs";
import type { Payout } from "../core/ports";
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import { formatDateTime } from "../i18n/datetime";
import { formatNzd } from "../i18n/money";
import { countingProxy } from "../test/counting-proxy";
import { withoutIds } from "../test/without-ids";
import { workerEarnings } from "../worker/earnings";

vi.mock("../db/repository.server", () => payoutRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => payoutRouteMarketplaceModule());
// 审计用共享的 InMemoryAuditLog（#3281）：不加这个 mock，runAudited 会去
// 连真实 PG（写法同 operator.payouts.test.ts）。
vi.mock("../core/audit-log.server", () => payoutRouteAuditLogModule());

beforeEach(resetPayoutRouteState);

async function loadRoutes() {
  vi.resetModules();
  const batchPage = await import("./operator.payouts.$payoutId");
  const payoutCsv = await import("./operator.payouts.$payoutId.csv");
  const { getServerMarketplace } = await import("../core/marketplace.server");
  return { batchPage, payoutCsv, getServerMarketplace };
}

type Routes = Awaited<ReturnType<typeof loadRoutes>>;

/** 形状合法但不存在的批次 id。 */
const MISSING_ID = "00000000-0000-0000-0000-000000000000";

function pageArgs(
  payoutId: string,
  cookie?: string,
  data = false,
): PageRoute.LoaderArgs {
  return {
    request: new Request(
      `http://x/operator/payouts/${payoutId}${data ? ".data" : ""}`,
      { headers: cookie === undefined ? {} : { Cookie: cookie } },
    ),
    params: { payoutId },
    context: {},
  } as PageRoute.LoaderArgs;
}

function csvArgs(
  payoutId: string,
  cookie?: string,
  data = false,
): CsvRoute.LoaderArgs {
  return {
    request: new Request(
      `http://x/operator/payouts/${payoutId}/csv${data ? ".data" : ""}`,
      { headers: cookie === undefined ? {} : { Cookie: cookie } },
    ),
    params: { payoutId },
    context: {},
  } as CsvRoute.LoaderArgs;
}

type Entrance = {
  name: string;
  /** 不带 .data 后缀的地址：未登录跳登录页后要回来的位置。 */
  path: (payoutId: string) => string;
  /** data 为 true 时用框架的 .data 地址请求。 */
  run: (
    routes: Routes,
    cookie: string | undefined,
    payoutId: string,
    data: boolean,
  ) => Promise<unknown>;
};

const ENTRANCES: readonly Entrance[] = [
  {
    name: "明细页",
    path: (payoutId) => `/operator/payouts/${payoutId}`,
    run: (routes, cookie, payoutId, data) =>
      routes.batchPage.loader(pageArgs(payoutId, cookie, data)),
  },
  {
    name: "付款文件 CSV",
    path: (payoutId) => `/operator/payouts/${payoutId}/csv`,
    run: (routes, cookie, payoutId, data) =>
      routes.payoutCsv.loader(csvArgs(payoutId, cookie, data)),
  },
];

function statusOf(caught: unknown): number | undefined {
  // requireOperator 的 403 与路由抛的 data(null, { status: 404 }) 都是
  // DataWithResponseInit，状态在 init 上；未登录的 302 是 Response。
  if (caught instanceof Response) {
    return caught.status;
  }
  return (caught as { init?: ResponseInit }).init?.status;
}

/** 不该进财务页面的角色（loader 与逐行登记的 action 共用）：各登录一次，
 *  拿到 cookie。 */
const DENIED: ReadonlyArray<readonly [string, () => Promise<string>]> = [
  [
    "Worker",
    () => createUserAndLogin("worker-9", "+64210000092", "worker"),
  ],
  [
    "Requester",
    () => createUserAndLogin("requester-1", "+64210000001", "requester"),
  ],
  [
    "general Operator",
    () => createOperator("operator-2", "+64210000005", "general"),
  ],
  [
    "未设权限的 Operator",
    () => createOperator("operator-3", "+64210000015"),
  ],
];

/** 形状非法的批次 id（loader 与逐行登记的 action 共用）：门禁排在它前面，
 *  所以同一组 id 还要拿来验证「非财务角色是 403，不是 404」。 */
const BAD_PAYOUT_IDS: ReadonlyArray<readonly [string, string]> = [
  ["路径穿越 ../1", "../1"],
  ["全角字母", "ａ"],
  ["空串", ""],
];

describe.each(ENTRANCES)("$name：财务门禁", (entrance) => {
  // 这一组都不建批次：请求的是不存在的批次，非财务角色仍必须得到 403
  //（404 判断在门禁之后）。
  async function rejected(cookie: string | undefined, payoutId = MISSING_ID) {
    const routes = await loadRoutes();
    const thrown: unknown[] = [];
    for (const data of [false, true]) {
      thrown.push(
        await catchThrown(() => entrance.run(routes, cookie, payoutId, data)),
      );
    }
    return thrown;
  }

  it("未登录：302 到登录页，redirectTo 带原地址（.data 请求也回到页面地址）", async () => {
    for (const caught of await rejected(undefined)) {
      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(
        `/login?redirectTo=${encodeURIComponent(entrance.path(MISSING_ID))}`,
      );
    }
  });

  it.each(DENIED)("%s：403", async (_name, login) => {
    for (const caught of await rejected(await login())) {
      expect(statusOf(caught)).toBe(403);
    }
    // 门禁在写敏感读审计之前（#3106）：被拒的打开一条不落。
    expect((await auditRows()).total).toBe(0);
  });

  it.each(DIRTY_PERMISSIONS)("权限列是 %s：按最小权限处理，403", async (_label, permission) => {
    const cookie = await createOperator("operator-4", "+64210000016");
    dirtyOperatorPermission(state.repo!, permission);

    for (const caught of await rejected(cookie)) {
      expect(statusOf(caught)).toBe(403);
    }
  });

  // 门禁排在 id 形状检查之前：非法形状的 id 对财务是 404，对非财务角色
  // 必须还是 403，否则顺序调换后测试不会变红。
  it.each(BAD_PAYOUT_IDS)("id %s（形状非法）：非财务角色是 403，不是 404", async (_label, payoutId) => {
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    for (const caught of await rejected(cookie, payoutId)) {
      expect(statusOf(caught)).toBe(403);
    }
  });

  it("批次存在时：非财务角色仍然 403（不能凭 403 / 404 探测批次是否存在）", async () => {
    const { cookie: finance } = await createFinanceOperator();
    const payoutId = await runBatch(finance, [10_000]);
    for (const cookie of [
      await createUserAndLogin("worker-9", "+64210000092", "worker"),
      await createOperator("operator-2", "+64210000005", "general"),
    ]) {
      for (const caught of await rejected(cookie, payoutId)) {
        expect(statusOf(caught)).toBe(403);
      }
    }
    // 批次存在、403 拒绝：同样一条敏感读审计都不写（#3106）。
    expect((await auditRows()).total).toBe(0);
  });
});

async function createFinanceOperator() {
  const cookie = await createOperator(
    "operator-1",
    "+64210000004",
    "finance",
  );
  return { cookie };
}

/**
 * 建一批：每位 Worker 一单已验收的 Job（金额按入参顺序，有银行账户才
 * 入批），然后执行 runPayout。返回批次 id。
 */
async function runBatch(financeCookie: string, amounts: number[]) {
  const routes = await loadRoutes();
  const marketplace = routes.getServerMarketplace();
  for (const [index, amount] of amounts.entries()) {
    const workerId = `batch-worker-${index + 1}`;
    await bankedWorker(workerId, `+6421000007${index}`);
    await acceptedJob(marketplace, workerId, amount);
  }
  await marketplace.runPayout("operator-1");
  const payouts = await state.repo!.listPayouts();
  if (payouts.length !== 1) {
    throw new Error(`runPayout 应建出 1 个批次，实际 ${payouts.length}`);
  }
  return payouts[0]!.id;
}

/** 两位 Worker 的批次：worker-1 户名是夹具默认的，worker-2 的户名带逗号
 *  （CSV 里必须整格加引号）。 */
async function seedTwoLineBatch() {
  const cookie = await createOperator(
    "operator-1",
    "+64210000004",
    "finance",
  );
  await bankedWorker("worker-1", "+64210000012");
  await state.repo!.createUser({
    id: "worker-2",
    phone: "+64210000013",
    role: "worker",
  });
  await state.repo!.saveWorkerBankAccount(
    {
      userId: "worker-2",
      accountName: "Li, Ming",
      accountNumber: "12-3456-0000002-000",
    },
    PAYOUT_ROUTE_NOW,
  );
  const routes = await loadRoutes();
  await acceptedJob(routes.getServerMarketplace(), "worker-1", 10_000);
  await acceptedJob(routes.getServerMarketplace(), "worker-2", 5_500);
  await routes.getServerMarketplace().runPayout("operator-1");
  const payouts = await state.repo!.listPayouts();
  const payout = payouts[0];
  if (payout === undefined) {
    throw new Error("runPayout 没有建出批次");
  }
  const batch = await routes.getServerMarketplace().getPayoutBatch(payout.id);
  if (batch === undefined) {
    throw new Error("刚建的批次读不回来");
  }
  return { cookie, ...routes, payout, batch };
}

const CSV_HEADER =
  "Payee name,Account number,Amount,Particulars,Code,Reference";

/**
 * 读 CSV 响应的正文：按字节读再解码。Response.text() 和默认的 TextDecoder
 * 都会按 spec 剥掉开头的 BOM，那样测不到文件有没有 BOM；ignoreBOM 的
 * 意思是「保留 BOM」。返回字节和带 BOM 的正文。
 */
async function readCsv(response: Response) {
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    bytes,
    body: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes),
  };
}

/** CSV 的行：去掉 BOM 后按 CRLF 切开，最后一个是空串（文件以 CRLF 结尾）。 */
function csvRows(body: string): string[] {
  return body.slice(1).split("\r\n");
}

describe("/operator/payouts/:payoutId 明细页：财务", () => {
  it("按行号列出每行的户名、完整账号、金额、Reference 与状态，与批次行逐一对应", async () => {
    const { cookie, batchPage, payout, batch } = await seedTwoLineBatch();

    const data = await batchPage.loader(pageArgs(payout.id, cookie));

    expect(data.lang).toBe("en");
    expect(data.seq).toBe(1);
    expect(data.at).toBe(formatDateTime(PAYOUT_ROUTE_NOW, "en"));
    expect(data.lines).toHaveLength(batch.lines.length);
    for (const [index, line] of data.lines.entries()) {
      const source = batch.lines[index]!;
      expect(line.id).toBe(source.id);
      expect(line.lineNo).toBe(index + 1);
      // 户名与完整账号是建批时存的快照
      expect(line.accountName).toBe(source.accountName);
      expect(line.accountNumber).toBe(source.accountNumber);
      expect(line.amount).toBe(formatNzd(source.amount, "en"));
      expect(line.reference).toBe(`P${payout.seq}-${source.lineNo}`);
      expect(line.statusLabel).toBe("Pending transfer");
    }
    // 具体值：两位 Worker 各一行
    expect(
      data.lines.map((line) => [
        line.lineNo,
        line.accountName,
        line.accountNumber,
        line.amount,
        line.reference,
      ]),
    ).toEqual([
      [1, "Worker worker-1", "12-3456-0000001-000", "NZ$100.00", "P1-1"],
      [2, "Li, Ming", "12-3456-0000002-000", "NZ$55.00", "P1-2"],
    ]);
  });

  it("建批后 Worker 改绑银行账户：明细页仍是建批时的快照", async () => {
    const { cookie, batchPage, payout } = await seedTwoLineBatch();
    await state.repo!.saveWorkerBankAccount(
      {
        userId: "worker-1",
        accountName: "Renamed Worker",
        accountNumber: "99-8888-7777777-000",
      },
      new Date("2026-12-08T09:00:00.000Z"),
    );

    const data = await batchPage.loader(pageArgs(payout.id, cookie));

    expect(data.lines).toHaveLength(2);
    expect(data.lines[0]).toMatchObject({
      accountName: "Worker worker-1",
      accountNumber: "12-3456-0000001-000",
    });
  });

  it("历史账号的银行 / 支行号不在登记范围内（#1605）：这些行标出 branchUnregistered，范围内的行不标；打开明细页不改、不删 Worker 账号和批次行快照", async () => {
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    // 历史账号直接写库（仓库不校验账号，建批时原样抄进批次行快照）：
    // worker-2 的银行 99 不在范围表里，worker-3 的银行 12 在表里但支行号
    // 9999 不在它的任何区间内；worker-1 用夹具默认的 12-3456（范围内）。
    await bankedWorker("worker-1", "+64210000012");
    await state.repo!.createUser({
      id: "worker-2",
      phone: "+64210000013",
      role: "worker",
    });
    await state.repo!.saveWorkerBankAccount(
      {
        userId: "worker-2",
        accountName: "Li, Ming",
        accountNumber: "99-8888-7777777-000",
      },
      PAYOUT_ROUTE_NOW,
    );
    await state.repo!.createUser({
      id: "worker-3",
      phone: "+64210000014",
      role: "worker",
    });
    await state.repo!.saveWorkerBankAccount(
      {
        userId: "worker-3",
        accountName: "Wang, Lei",
        accountNumber: "12-9999-0000003-000",
      },
      PAYOUT_ROUTE_NOW,
    );
    const routes = await loadRoutes();
    await acceptedJob(routes.getServerMarketplace(), "worker-1", 10_000);
    await acceptedJob(routes.getServerMarketplace(), "worker-2", 5_500);
    await acceptedJob(routes.getServerMarketplace(), "worker-3", 3_300);
    await routes.getServerMarketplace().runPayout("operator-1");
    const payout = (await state.repo!.listPayouts())[0];
    if (payout === undefined) {
      throw new Error("runPayout 没有建出批次");
    }
    // 仓库里的 Worker 账号（完整账号走解密入口，#1463）与批次行快照
    // （顺序不做保证，排序后比）。
    const storedAccounts = async () =>
      (await state.repo!.listWorkerBankAccountsForPayout())
        .map((account) => [account.userId, account.accountNumber] as const)
        .sort();
    const batchAccounts = async () => {
      const batch = await routes.getServerMarketplace().getPayoutBatch(payout.id);
      if (batch === undefined) {
        throw new Error("刚建的批次读不回来");
      }
      return batch.lines
        .map((line) => [line.lineNo, line.accountNumber] as const)
        .sort();
    };
    const accountsBefore = await storedAccounts();
    const batchBefore = await batchAccounts();
    expect(accountsBefore).toEqual([
      ["worker-1", "12-3456-0000001-000"],
      ["worker-2", "99-8888-7777777-000"],
      ["worker-3", "12-9999-0000003-000"],
    ]);
    expect(batchBefore).toEqual([
      [1, "12-3456-0000001-000"],
      [2, "99-8888-7777777-000"],
      [3, "12-9999-0000003-000"],
    ]);

    const data = await routes.batchPage.loader(pageArgs(payout.id, cookie));

    expect(data.lines).toHaveLength(3);
    expect(
      data.lines
        .map((line) => [line.accountNumber, line.branchUnregistered] as const)
        .sort(),
    ).toEqual([
      ["12-3456-0000001-000", false],
      ["12-9999-0000003-000", true],
      ["99-8888-7777777-000", true],
    ]);
    // 打开页面只是读：仓库里的 Worker 账号行、批次行快照都原样保留
    //（不自动改掉、不删）。
    expect(await storedAccounts()).toEqual(accountsBefore);
    expect(await batchAccounts()).toEqual(batchBefore);

    // 付款文件 CSV 不受标记影响（#1605 验收补）：范围外的行与范围内的行
    // 一样只有六列，不带提示文字，账号原样输出。
    const { body } = await readCsv(
      await routes.payoutCsv.loader(csvArgs(payout.id, cookie)),
    );
    expect(csvRows(body)).toEqual([
      CSV_HEADER,
      "Worker worker-1,12-3456-0000001-000,100.00,Worko,Payout,P1-1",
      '"Li, Ming",99-8888-7777777-000,55.00,Worko,Payout,P1-2',
      '"Wang, Lei",12-9999-0000003-000,33.00,Worko,Payout,P1-3',
      "",
    ]);
  });

  it("旧批次（只有 jsonb lines、没有批次行）：lines 为空", async () => {
    const { cookie, batchPage } = await seedTwoLineBatch();
    const legacy = await state.repo!.savePayout({
      at: new Date("2026-12-08T10:00:00.000Z"),
      operatorId: "operator-1",
      lines: [{ workerId: "worker-1", amount: 1_000, reference: "payout-old" }],
    });

    const data = await batchPage.loader(pageArgs(legacy.id, cookie));

    expect(data.lines).toEqual([]);
  });
});

describe("/operator/payouts/:payoutId/csv 付款文件：财务", () => {
  it("响应头：text/csv、附件文件名 payout-P<seq>.csv、不缓存", async () => {
    const { cookie, payoutCsv, payout } = await seedTwoLineBatch();

    const response = await payoutCsv.loader(csvArgs(payout.id, cookie));

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(
      "text/csv; charset=utf-8",
    );
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="payout-P1.csv"',
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("UTF-8 带 BOM，表头之后每行对应一批次行：户名、完整账号、两位小数金额、Worko、Payout、P<seq>-<行号>", async () => {
    const { cookie, payoutCsv, payout, batch } = await seedTwoLineBatch();

    const { bytes, body } = await readCsv(
      await payoutCsv.loader(csvArgs(payout.id, cookie)),
    );

    // 文件开头是 UTF-8 BOM 的三个字节（Excel 靠它认出 UTF-8）。
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(body.startsWith("﻿")).toBe(true);
    const rows = csvRows(body);
    expect(rows).toHaveLength(batch.lines.length + 2);
    expect(rows[0]).toBe(CSV_HEADER);
    expect(rows.at(-1)).toBe("");
    // 逐行与批次行对应（行按 lineNo 升序）
    expect(rows.slice(1, -1)).toEqual(
      batch.lines.map((line) =>
        [
          line.accountName === "Li, Ming" ? '"Li, Ming"' : line.accountName,
          line.accountNumber,
          formatNzd(line.amount, "en").slice("NZ$".length),
          "Worko",
          "Payout",
          `P${payout.seq}-${line.lineNo}`,
        ].join(","),
      ),
    );
    expect([...rows.slice(1, -1)].sort()).toEqual(
      [
        '"Li, Ming",12-3456-0000002-000,55.00,Worko,Payout,P1-2',
        "Worker worker-1,12-3456-0000001-000,100.00,Worko,Payout,P1-1",
      ].sort(),
    );
  });

  it("建批后 Worker 改绑银行账户：CSV 仍是建批时的快照", async () => {
    const { cookie, payoutCsv, payout } = await seedTwoLineBatch();
    await state.repo!.saveWorkerBankAccount(
      {
        userId: "worker-2",
        accountName: "Renamed Worker",
        accountNumber: "99-8888-7777777-000",
      },
      new Date("2026-12-08T09:00:00.000Z"),
    );

    const { body } = await readCsv(
      await payoutCsv.loader(csvArgs(payout.id, cookie)),
    );
    const rows = csvRows(body);

    expect(rows).toHaveLength(4);
    expect(rows[2]).toContain('"Li, Ming",12-3456-0000002-000,55.00,');
    expect(rows.join("\n")).not.toContain("Renamed Worker");
    expect(rows.join("\n")).not.toContain("99-8888-7777777-000");
  });

  it("第二批：文件名与 Reference 用批次序号 P2-<行号>", async () => {
    const { cookie } = await createFinanceOperator();
    const first = await runBatch(cookie, [3_000]);
    const routes = await loadRoutes();
    await acceptedJob(routes.getServerMarketplace(), "batch-worker-1", 7_000);
    await routes.getServerMarketplace().runPayout("operator-1");
    const second = (await state.repo!.listPayouts()).find(
      (payout) => payout.id !== first,
    );
    if (second === undefined) {
      throw new Error("第二批没有建出来");
    }

    const response = await routes.payoutCsv.loader(csvArgs(second.id, cookie));

    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="payout-P2.csv"',
    );
    expect(csvRows((await readCsv(response)).body)).toEqual([
      CSV_HEADER,
      "Worker batch-worker-1,12-3456-0000001-000,70.00,Worko,Payout,P2-1",
      "",
    ]);
  });

  it("旧批次（没有批次行）：只有 BOM 和表头", async () => {
    const { cookie, payoutCsv } = await seedTwoLineBatch();
    const legacy = await state.repo!.savePayout({
      at: new Date("2026-12-08T10:00:00.000Z"),
      operatorId: "operator-1",
      lines: [{ workerId: "worker-1", amount: 1_000, reference: "payout-old" }],
    });

    const { bytes, body } = await readCsv(
      await payoutCsv.loader(csvArgs(legacy.id, cookie)),
    );

    expect([...bytes]).toEqual([
      0xef, 0xbb, 0xbf,
      ...[...CSV_HEADER].map((char) => char.charCodeAt(0)),
      0x0d, 0x0a,
    ]);
    expect(body).toBe(`﻿${CSV_HEADER}\r\n`);
  });
});

describe("行上带 Recovery 扣回：明细页与 CSV 都是行金额（扣回后的净额）", () => {
  it("应付 NZ$100.00、未结 Recovery NZ$12.34：明细页、合计与 CSV 都写 87.66，不写扣回前的 100.00（审查补）", async () => {
    const { cookie } = await createFinanceOperator();
    await bankedWorker("worker-1", "+64210000012");
    const routes = await loadRoutes();
    const marketplace = routes.getServerMarketplace();
    await acceptedJob(marketplace, "worker-1", 10_000);
    await state.repo!.appendLedgerEntry({
      at: PAYOUT_ROUTE_NOW,
      from: "RECOVERY:worker-1",
      to: "GUARANTEE",
      amount: 1_234,
      memo: "Guarantee refund recovery",
    });
    await marketplace.runPayout("operator-1");
    const payout = (await state.repo!.listPayouts())[0]!;
    const batch = (await marketplace.getPayoutBatch(payout.id))!;
    expect(batch.lines.map((line) => [line.amount, line.recovered])).toEqual([
      [8_766, 1_234],
    ]);

    const data = await routes.batchPage.loader(pageArgs(payout.id, cookie));
    expect(data.lines.map((line) => line.amount)).toEqual(["NZ$87.66"]);
    expect(JSON.stringify(data)).not.toContain("100.00");

    const { body } = await readCsv(
      await routes.payoutCsv.loader(csvArgs(payout.id, cookie)),
    );
    const rows = csvRows(body);
    expect(rows).toHaveLength(3);
    expect(rows[1]!.split(",")[2]).toBe("87.66");
  });
});

describe("不存在的批次与非法 id：404", () => {
  it("形状合法但不存在的批次：明细页与 CSV（含 .data）都是 404", async () => {
    const { cookie } = await createFinanceOperator();
    const routes = await loadRoutes();

    for (const entrance of ENTRANCES) {
      for (const data of [false, true]) {
        const caught = await catchThrown(() =>
          entrance.run(routes, cookie, MISSING_ID, data),
        );
        expect(statusOf(caught)).toBe(404);
      }
    }
  });

  it.each([
    ["含 NUL", "ab\u0000cd"],
    ["路径穿越 ../1", "../1"],
    ["带斜杠 a/b", "a/b"],
    ["空串", ""],
    ["129 个字符", "a".repeat(129)],
    ["全角字母", "ａ"],
  ])("id %s：404，不拿它查库（PG 遇到 NUL 会报错变 500）", async (_label, payoutId) => {
    const { cookie } = await createFinanceOperator();
    const routes = await loadRoutes();
    const getPayoutBatch = vi.spyOn(state.repo!, "getPayoutBatch");

    for (const entrance of ENTRANCES) {
      const caught = await catchThrown(() =>
        entrance.run(routes, cookie, payoutId, false),
      );
      expect(statusOf(caught)).toBe(404);
    }
    expect(getPayoutBatch).not.toHaveBeenCalled();
  });
});

// ---- 逐行登记转账结果（#1441，ADR 0015）：action 契约 --------------------
// 检查顺序：跨站 → 财务门禁 → 批次 id 形状 → 表单 → core。放行后登记成功；
// 被拒的提交（400 / 404 / 409 / 403）批次行、账本分录、登记记录都不变。

type RecordEntrance = {
  name: string;
  /** 不带 .data 后缀的地址：未登录跳登录页后要回来的位置。 */
  path: (payoutId: string) => string;
  url: (payoutId: string) => string;
};

const RECORD_ENTRANCES: readonly RecordEntrance[] = [
  {
    name: "明细页 POST",
    path: (payoutId) => `/operator/payouts/${payoutId}`,
    url: (payoutId) => `http://x/operator/payouts/${payoutId}`,
  },
  {
    name: "明细页 .data POST",
    path: (payoutId) => `/operator/payouts/${payoutId}`,
    url: (payoutId) => `http://x/operator/payouts/${payoutId}.data`,
  },
];

/** action 的请求参数（写法同 operator.payouts.test.ts 的 actionArgs）：
 *  POST，Origin 默认同站，noOrigin 供「只带外站 Referer」的用例去掉它。
 *  payoutId 单独收：形状非法、非字符串的用例要原样塞进 params。 */
function recordArgs(
  payoutId: unknown,
  headers: Record<string, string> = {},
  options: { url?: string; noOrigin?: boolean; body?: BodyInit } = {},
): PageRoute.ActionArgs {
  const base: Record<string, string> = options.noOrigin
    ? {}
    : { Origin: "http://x" };
  return {
    request: new Request(
      options.url ?? `http://x/operator/payouts/${String(payoutId)}`,
      {
        method: "post",
        headers: { ...base, ...headers },
        ...(options.body === undefined ? {} : { body: options.body }),
      },
    ),
    params: { payoutId },
    context: {},
  } as PageRoute.ActionArgs;
}

/** 逐行登记的表单体（multipart，Request 构造器自动设 Content-Type）。
 *  键值对按顺序追加：重复键直接写两遍，非字符串值传 File。 */
function recordForm(...entries: [string, string | File][]): FormData {
  const form = new FormData();
  for (const [key, value] of entries) {
    form.append(key, value);
  }
  return form;
}

/** action 成功时返回的是 data(null)（DataWithResponseInit）：取它的 data。 */
function actionDataOf(result: unknown): unknown {
  return (result as { data: unknown }).data;
}

/** Worker 的「已打款累计」：收入页 workerEarnings 的同一份计算
 *  （PAIDOUT 余额）。 */
async function paidTotalOf(workerId: string): Promise<number> {
  const repo = state.repo!;
  const earnings = workerEarnings(
    workerId,
    await repo.listAssignments(),
    await repo.listLedgerEntries(),
    await repo.listPayouts(),
    [],
  );
  return earnings.paidTotal;
}

/** 一次取齐「不该变」的三样：全部批次行（含状态）、账本分录、登记记录。 */
async function payoutSnapshot(): Promise<string> {
  const repo = state.repo!;
  const [lines, ledger, results] = await Promise.all([
    repo.listPayoutLines(),
    repo.listLedgerEntries(),
    repo.listPayoutLineResults(),
  ]);
  return JSON.stringify({ lines, ledger, results });
}

/** 再建一批（seedTwoLineBatch 之后）：给 worker-2 再入一单并执行 Payout。 */
async function secondBatch(): Promise<Payout> {
  const routes = await loadRoutes();
  await acceptedJob(routes.getServerMarketplace(), "worker-2", 3_000);
  await routes.getServerMarketplace().runPayout("operator-1");
  const second = (await state.repo!.listPayouts()).find(
    (payout) => payout.seq === 2,
  );
  if (second === undefined) {
    throw new Error("第二批没有建出来");
  }
  return second;
}

describe("/operator/payouts/:payoutId 逐行登记：财务登记成功", () => {
  it("已转账（带流水号）：该行变已转账，账本记 PAYOUT_PENDING → PAIDOUT，登记记录带操作人与流水号，该 Worker 的已打款累计增加这一行的金额", async () => {
    const { cookie, batchPage, getServerMarketplace, payout, batch } =
      await seedTwoLineBatch();
    const line = batch.lines[0]!;
    expect(line.status).toBe("pending");
    expect(await paidTotalOf("worker-1")).toBe(0);

    const result = await batchPage.action(
      recordArgs(
        payout.id,
        { Cookie: cookie },
        { body: recordForm(["intent", "line-paid"], ["lineId", line.id], ["reference", "  TX123  "]) },
      ),
    );

    expect(actionDataOf(result)).toBeNull();
    const after = (await getServerMarketplace().getPayoutBatch(payout.id))!;
    expect(after.lines.map((row) => row.status)).toEqual(["paid", "pending"]);
    expect(await state.repo!.listPayoutLineResults()).toEqual([
      {
        id: expect.any(String),
        payoutLineId: line.id,
        outcome: "paid",
        bankReference: "TX123",
        operatorId: "operator-1",
        at: PAYOUT_ROUTE_NOW,
      },
    ]);
    // 账本：这一行的 PAYOUT_PENDING 转成 PAIDOUT，金额 = 行金额；没有别的分录。
    expect(
      (await state.repo!.listLedgerEntries()).slice(-1),
    ).toEqual([
      expect.objectContaining({
        from: "PAYOUT_PENDING:worker-1",
        to: "PAIDOUT:worker-1",
        amount: line.amount,
        at: PAYOUT_ROUTE_NOW,
      }),
    ]);
    expect(await paidTotalOf("worker-1")).toBe(line.amount);
    expect(await paidTotalOf("worker-2")).toBe(0);

    // 明细页：已登记的行下发登记信息（操作人、时间、流水号），待转账的行没有。
    const data = await batchPage.loader(pageArgs(payout.id, cookie));
    expect(data.lines.map((row) => [row.status, row.statusLabel])).toEqual([
      ["paid", "Transferred"],
      ["pending", "Pending transfer"],
    ]);
    expect(data.lines[0]!.record).toEqual({
      outcome: "paid",
      operatorName: "Operator 1",
      at: formatDateTime(PAYOUT_ROUTE_NOW, "en"),
      bankReference: "TX123",
    });
    expect(data.lines[1]).not.toHaveProperty("record");
  });

  it("已转账不带流水号：照样登记成功，登记记录上没有 bankReference 键", async () => {
    const { cookie, batchPage, payout, batch } = await seedTwoLineBatch();

    const result = await batchPage.action(
      recordArgs(payout.id, { Cookie: cookie }, { body: recordForm(["intent", "line-paid"], ["lineId", batch.lines[1]!.id]) }),
    );

    expect(actionDataOf(result)).toBeNull();
    const stored = (await state.repo!.listPayoutLineResults())[0]!;
    expect(stored).toMatchObject({
      payoutLineId: batch.lines[1]!.id,
      outcome: "paid",
      operatorId: "operator-1",
    });
    expect(stored).not.toHaveProperty("bankReference");
    expect(stored).not.toHaveProperty("reason");
    expect(await paidTotalOf("worker-2")).toBe(batch.lines[1]!.amount);
    expect(await paidTotalOf("worker-1")).toBe(0);
  });

  it("转账失败（带原因）：该行变转账失败，账本记 PAYOUT_PENDING → PAYABLE 退回应付，登记记录带原因，已打款累计不变", async () => {
    const { cookie, batchPage, getServerMarketplace, payout, batch } =
      await seedTwoLineBatch();
    const line = batch.lines[0]!;

    const result = await batchPage.action(
      recordArgs(
        payout.id,
        { Cookie: cookie },
        { body: recordForm(["intent", "line-failed"], ["lineId", line.id], ["reason", "  Account closed  "]) },
      ),
    );

    expect(actionDataOf(result)).toBeNull();
    const after = (await getServerMarketplace().getPayoutBatch(payout.id))!;
    expect(after.lines.map((row) => row.status)).toEqual(["failed", "pending"]);
    expect(await state.repo!.listPayoutLineResults()).toEqual([
      {
        id: expect.any(String),
        payoutLineId: line.id,
        outcome: "failed",
        reason: "Account closed",
        operatorId: "operator-1",
        at: PAYOUT_ROUTE_NOW,
      },
    ]);
    expect(
      (await state.repo!.listLedgerEntries()).slice(-1),
    ).toEqual([
      expect.objectContaining({
        from: "PAYOUT_PENDING:worker-1",
        to: "PAYABLE:worker-1",
        amount: line.amount,
        at: PAYOUT_ROUTE_NOW,
      }),
    ]);
    // 失败不是打款：已打款累计仍是 0。
    expect(await paidTotalOf("worker-1")).toBe(0);

    const data = await batchPage.loader(pageArgs(payout.id, cookie));
    // en 的行状态文案不动（票只改 zh-CN 的「失败」→「转账失败」）。
    expect(data.lines[0]!.statusLabel).toBe("Failed");
    expect(data.lines[0]!.record).toEqual({
      outcome: "failed",
      operatorName: "Operator 1",
      at: formatDateTime(PAYOUT_ROUTE_NOW, "en"),
      reason: "Account closed",
    });
  });

  it(".data 请求与页面请求行为一致：登记成功", async () => {
    const { cookie, batchPage, payout, batch } = await seedTwoLineBatch();
    const data = RECORD_ENTRANCES[1]!;

    const result = await batchPage.action(
      recordArgs(
        payout.id,
        { Cookie: cookie },
        { url: data.url(payout.id), body: recordForm(["intent", "line-paid"], ["lineId", batch.lines[0]!.id]) },
      ),
    );

    expect(actionDataOf(result)).toBeNull();
    expect(await paidTotalOf("worker-1")).toBe(batch.lines[0]!.amount);
  });
});

// 名字口径（#1690）：登记记录的「操作人」按 displayName → 种子预置名 →
// id 本身取，helper 是 app/operator/user-names.ts 的 loadUserNames（同
// credentials 页 #1689、打款列表页 #1396）。
describe("/operator/payouts/:payoutId 明细页：登记记录的操作人名字口径（#1690）", () => {
  /** 建一个财务 Operator（可选设 displayName）并登录，返回 Cookie。 */
  async function financeOperator(
    id: string,
    displayName?: string,
  ): Promise<string> {
    const cookie = await createOperator(id, "+64210000017", "finance");
    if (displayName !== undefined) {
      await state.repo!.updateUserDisplayName(id, displayName);
    }
    return cookie;
  }

  /** 登记一行「已转账」后读明细页，返回第一行的登记记录。 */
  async function recordOneLineAs(cookie: string) {
    const { batchPage, payout, batch } = await seedTwoLineBatch();
    const result = await batchPage.action(
      recordArgs(
        payout.id,
        { Cookie: cookie },
        {
          body: recordForm([
            "intent",
            "line-paid",
          ], ["lineId", batch.lines[0]!.id]),
        },
      ),
    );
    expect(actionDataOf(result)).toBeNull();

    const data = await batchPage.loader(pageArgs(payout.id, cookie));
    return data.lines[0]!.record;
  }

  it("有 displayName 的财务：操作人显示 displayName，不再是种子预置名", async () => {
    const cookie = await financeOperator("operator-fd", "Fiona");

    expect(await recordOneLineAs(cookie)).toMatchObject({
      operatorName: "Fiona",
    });
  });

  it("非种子账号没有 displayName：操作人显示 id 本身，不显示「Unknown user」", async () => {
    const cookie = await financeOperator("operator-plain");

    const record = await recordOneLineAs(cookie);

    expect(record).toMatchObject({ operatorName: "operator-plain" });
    expect(JSON.stringify(record)).not.toContain("Unknown user");
  });

  it("查库次数固定：操作人 id 去重后一次批量取回，getUsersByIds 只调 1 次（#1690）", async () => {
    const cookie = await financeOperator("operator-plain");
    const { batchPage, payout, batch } = await seedTwoLineBatch();
    // 两行各登记一次（不同财务也行，这里同一人）：明细页要显示两个操作人。
    for (const line of batch.lines) {
      const result = await batchPage.action(
        recordArgs(
          payout.id,
          { Cookie: cookie },
          {
            body: recordForm(
              ["intent", "line-paid"],
              ["lineId", line.id],
            ),
          },
        ),
      );
      expect(actionDataOf(result)).toBeNull();
    }

    // 造数的调用不计入：跑 loader 之前换上 proxy，跑完断言调用表。
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;

    const data = await batchPage.loader(pageArgs(payout.id, cookie));

    expect(data.lines.map((line) => line.record?.operatorName)).toEqual([
      "operator-plain",
      "operator-plain",
    ]);
    expect(counted.calls.getUsersByIds).toBe(1);
  });
});

// ---- 逐行登记：被拒的提交不改状态、不写账本（验收标准 2）----------------
// 400（没填原因、恶意输入、intent 不合法）/ 404（行不属于这个批次、批次或
// 行的 id 不合法）/ 409（已登记过的行）都断言三样不变：批次行（含状态）、
// 账本分录、登记记录。流水号与原因的内容校验在 core（payout-result.ts），
// 这里只验证路由把 core 的拒绝原样映射成 400、拒绝前后没有写库。

type RecordCall = { status: number | undefined; data: unknown };

/** 调一次 action，返回与抛出都收进来（catchThrown 只收抛出的）：状态码
 *  取返回值的 init.status，或抛出的 Response / DataWithResponseInit 上的。 */
async function callRecord(args: PageRoute.ActionArgs): Promise<RecordCall> {
  const { batchPage } = await loadRoutes();
  let returned: unknown;
  let thrown: unknown;
  try {
    returned = await batchPage.action(args);
  } catch (error) {
    thrown = error;
  }
  if (thrown !== undefined) {
    return { status: statusOf(thrown), data: undefined };
  }
  const result = returned as { data: unknown; init?: ResponseInit };
  return { status: result.init?.status ?? 200, data: result.data };
}

/** 被拒的登记提交（400 / 404 / 409 / 403 共用）：跑前跑后比对快照，
 *  批次行（含状态）、账本分录、登记记录都不变。 */
async function rejectedRecord(
  args: PageRoute.ActionArgs,
): Promise<RecordCall> {
  const before = await payoutSnapshot();
  const call = await callRecord(args);
  expect(await payoutSnapshot()).toBe(before);
  return call;
}

/** 批次各行的状态，按行号。 */
async function lineStatusesOf(payoutId: string): Promise<string[]> {
  const routes = await loadRoutes();
  const batch = await routes.getServerMarketplace().getPayoutBatch(payoutId);
  if (batch === undefined) {
    throw new Error("批次读不回来");
  }
  return batch.lines.map((line) => line.status);
}

/** seedTwoLineBatch 的两行都还是「待转账」，且没有任何登记记录。 */
async function expectNothingRecorded(payoutId: string): Promise<void> {
  expect(await lineStatusesOf(payoutId)).toEqual(["pending", "pending"]);
  expect(await state.repo!.listPayoutLineResults()).toEqual([]);
}

/** 共享 InMemoryAuditLog 里的全部记录（审计断言直读，不算查库；写法同
 *  operator.payouts.test.ts）。 */
function auditRows() {
  return state.auditLog!.list({}, { page: 1, pageSize: 50 });
}

/** 审计记录的 id 形状（写法同 operator.payouts.test.ts）。 */
const AUDIT_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type RecordIntent = "line-paid" | "line-failed";

/** 行内两个表单各自带的字段：「已转账」只带流水号，「转账失败」只带原因
 *  （已转账带原因 core 判 400，所以两个表单互不放对方的字段）。 */
function recordFormFor(intent: RecordIntent, lineId: string): FormData {
  return intent === "line-paid"
    ? recordForm(
        ["intent", intent],
        ["lineId", lineId],
        ["reference", "TX123"],
      )
    : recordForm(
        ["intent", intent],
        ["lineId", lineId],
        ["reason", "Account closed"],
      );
}

type BatchIntent = "batch-paid" | "batch-failed";

/** 全批 intent（#1442）：和逐行 intent 走同一个 action，但表单不带 lineId。 */
function isBatchIntent(intent: RecordIntent | BatchIntent): intent is BatchIntent {
  return intent.startsWith("batch-");
}

/** 登记提交的表单体（逐行与全批共用）：逐行 intent 带 lineId，全批 intent
 *  不带；其余键值对按顺序追加。 */
function recordSubmit(
  intent: RecordIntent | BatchIntent,
  lineId: string,
  ...entries: [string, string | File][]
): FormData {
  const own: [string, string | File][] = isBatchIntent(intent)
    ? []
    : [["lineId", lineId]];
  return recordForm(["intent", intent], ...own, ...entries);
}

/** 全批表单：只带自己的那个字段（value 为 undefined 时不带）——流水号只属于
 *  「全批已转账」，原因只属于「全批转账失败」。 */
function batchForm(intent: BatchIntent, value?: string): FormData {
  const form = recordForm(["intent", intent]);
  if (value !== undefined) {
    form.set(intent === "batch-paid" ? "reference" : "reason", value);
  }
  return form;
}

/** 字段都填对的全批表单：给「表单没问题、只看门禁」的用例用。 */
function validBatchForm(intent: BatchIntent): FormData {
  return batchForm(intent, intent === "batch-paid" ? "TX123" : "Account closed");
}

/** 原因没填时的错误码：逐行与全批各一句文案，键不同。 */
function reasonRequiredErrorOf(intent: RecordIntent | BatchIntent): string {
  return intent === "batch-failed" ? "batchReasonRequired" : "reasonRequired";
}

describe.each([
  ["逐行登记", "line-failed"],
  ["全批登记", "batch-failed"],
] as const)("/operator/payouts/:payoutId %s：转账失败不填原因", (_shape, intent) => {
  it.each([
    ["没带 reason 字段", undefined],
    ["空串", ""],
    ["只有空白", "   "],
  ])("%s：400 并提示原因必填，行仍是待转账，不写账本、不写登记记录", async (_label, reason) => {
    const { cookie, payout, batch } = await seedTwoLineBatch();
    const form = recordSubmit(intent, batch.lines[0]!.id);
    if (reason !== undefined) {
      form.set("reason", reason);
    }

    const call = await rejectedRecord(
      recordArgs(payout.id, { Cookie: cookie }, { body: form }),
    );

    expect(call).toEqual({
      status: 400,
      data: { error: reasonRequiredErrorOf(intent) },
    });
    await expectNothingRecorded(payout.id);
  });
});

/** 流水号选填：纯空串 trim 后算「没填」（core 的 parseBankReference），
 *  是合法的「已转账不带流水号」，所以必须拒绝的用例里去掉它；带 TAB 的
 *  「只有空白」含控制字符，照拒。 */
const HOSTILE_REFERENCE: readonly MaliciousCase<string>[] = [
  ...controlChars,
  ...emptyAndLong.filter((testCase) => testCase.value !== ""),
];

/** 原因必填：空串与空白都要拒，带 TAB 的「只有空白」含控制字符，照拒。 */
const HOSTILE_REASON: readonly MaliciousCase<string>[] = [
  ...controlChars,
  ...emptyAndLong,
];

/** 原因被拒时的错误码：只有空白的按「没填原因」提示，超长的按专用字段
 *  错误 reasonTooLong 提示（POUT-022），其余是输入不合法。口径与 action
 *  的 isOverlongReason 一致：trim 后的长度。 */
function reasonErrorOf(
  value: string,
  intent: RecordIntent | BatchIntent,
): string {
  if (value.trim() === "") {
    return reasonRequiredErrorOf(intent);
  }
  return value.trim().length > MAX_REJECTION_REASON_LENGTH
    ? "reasonTooLong"
    : "invalidInput";
}

describe.each([
  { shape: "逐行登记", field: "reference", intent: "line-paid", cases: HOSTILE_REFERENCE },
  { shape: "逐行登记", field: "reason", intent: "line-failed", cases: HOSTILE_REASON },
  { shape: "全批登记", field: "reference", intent: "batch-paid", cases: HOSTILE_REFERENCE },
  { shape: "全批登记", field: "reason", intent: "batch-failed", cases: HOSTILE_REASON },
] as const)("/operator/payouts/:payoutId $shape：$field 是恶意输入", ({ field, intent, cases }) => {
  it.each(cases)("「$label」：400，一行都不登记，不写账本、不写登记记录", async (testCase) => {
    const { cookie, payout, batch } = await seedTwoLineBatch();
    const lineId = batch.lines[1]!.id;

    const call = await rejectedRecord(
      recordArgs(
        payout.id,
        { Cookie: cookie },
        { body: recordSubmit(intent, lineId, [field, testCase.value]) },
      ),
    );

    expect(call).toEqual({
      status: 400,
      data: {
        error: field === "reason" ? reasonErrorOf(testCase.value, intent) : "invalidInput",
      },
    });
    await expectNothingRecorded(payout.id);
  });
});

/** 原因长度边界（POUT-022，第八轮）：超长在调命令前拒，回专用字段错误
 *  reasonTooLong（不再回泛化 invalidInput），一行都不登记；恰好上限的字
 *  照常登记成功。口径与前端计数一致：trim 后的长度。 */
describe.each([
  ["逐行登记", "line-failed"],
  ["全批登记", "batch-failed"],
] as const)("/operator/payouts/:payoutId %s：原因长度边界（POUT-022）", (_shape, intent) => {
  it(`恰好 ${MAX_REJECTION_REASON_LENGTH + 1} 字：400 reasonTooLong，一行都不登记，不写账本、不写登记记录（去掉长度检查这条会变红）`, async () => {
    const { cookie, payout, batch } = await seedTwoLineBatch();
    const form = recordSubmit(
      intent,
      batch.lines[0]!.id,
      ["reason", "a".repeat(MAX_REJECTION_REASON_LENGTH + 1)],
    );

    const call = await rejectedRecord(
      recordArgs(payout.id, { Cookie: cookie }, { body: form }),
    );

    expect(call).toEqual({ status: 400, data: { error: "reasonTooLong" } });
    await expectNothingRecorded(payout.id);
  });

  it(`恰好 ${MAX_REJECTION_REASON_LENGTH} 字：照常登记成功，登记记录带完整原因`, async () => {
    const { cookie, batchPage, payout, batch } = await seedTwoLineBatch();
    const reason = "a".repeat(MAX_REJECTION_REASON_LENGTH);

    const result = await batchPage.action(
      recordArgs(
        payout.id,
        { Cookie: cookie },
        { body: recordSubmit(intent, batch.lines[0]!.id, ["reason", reason]) },
      ),
    );

    if (isBatchIntent(intent)) {
      expect(actionDataOf(result)).toEqual({
        batchResult: { recorded: 2, skipped: 0 },
      });
      expect(await lineStatusesOf(payout.id)).toEqual(["failed", "failed"]);
      expect(
        (await state.repo!.listPayoutLineResults()).map((row) => row.reason),
      ).toEqual([reason, reason]);
    } else {
      expect(actionDataOf(result)).toBeNull();
      expect(await lineStatusesOf(payout.id)).toEqual(["failed", "pending"]);
      const stored = (await state.repo!.listPayoutLineResults())[0]!;
      expect(stored.payoutLineId).toBe(batch.lines[0]!.id);
      expect(stored.reason).toBe(reason);
    }
  });
});

describe("/operator/payouts/:payoutId 逐行登记：500 字加尾随空格按 trim 后的长度放行（POUT-022）", () => {
  it("原串 501 字、trim 后 500：照常登记成功，入库 trim 后的原因（与前端计数同口径）", async () => {
    const { cookie, batchPage, payout, batch } = await seedTwoLineBatch();
    // 原串 501 字、trim 后恰好 500：不能被超长检查挡下，入库 trim 后的原因。
    const reason = `${"a".repeat(MAX_REJECTION_REASON_LENGTH)} `;

    const result = await batchPage.action(
      recordArgs(
        payout.id,
        { Cookie: cookie },
        {
          body: recordSubmit("line-failed", batch.lines[0]!.id, ["reason", reason]),
        },
      ),
    );

    expect(actionDataOf(result)).toBeNull();
    expect(await lineStatusesOf(payout.id)).toEqual(["failed", "pending"]);
    const stored = (await state.repo!.listPayoutLineResults())[0]!;
    expect(stored.reason).toBe("a".repeat(MAX_REJECTION_REASON_LENGTH));
  });
});

describe.each([
  { shape: "逐行登记", field: "reference", intent: "line-paid" },
  { shape: "逐行登记", field: "reason", intent: "line-failed" },
  { shape: "逐行登记", field: "lineId", intent: "line-paid" },
  { shape: "全批登记", field: "reference", intent: "batch-paid" },
  { shape: "全批登记", field: "reason", intent: "batch-failed" },
] as const)("/operator/payouts/:payoutId $shape：$field 不是恰好一个字符串值", ({ field, intent }) => {
  /** 提交一次：被测字段按 make 取值，其余字段合法。 */
  async function submit(
    make: (lineId: string) => [string, string | File][],
  ): Promise<void> {
    const { cookie, payout, batch } = await seedTwoLineBatch();
    const lineId = batch.lines[0]!.id;
    const entries: [string, string | File][] = [["intent", intent]];
    // 被测字段就是 lineId 时由 make 提供；全批登记的表单不带 lineId。
    if (field !== "lineId" && !isBatchIntent(intent)) {
      entries.push(["lineId", lineId]);
    }
    entries.push(...make(lineId));

    const call = await rejectedRecord(
      recordArgs(payout.id, { Cookie: cookie }, { body: recordForm(...entries) }),
    );

    expect(call).toEqual({ status: 400, data: { error: "invalidInput" } });
    await expectNothingRecorded(payout.id);
  }

  // 表单编码里的非字符串只有 File 一种形态（FormData 的值只有 string 与
  // File）：nonStrings 的每个用例都以 File 提交。不能当成「没填」放行，
  // 否则流水号传 File 会登记成不带流水号的已转账。
  it.each(nonStrings)("是 $label（以 File 提交）：400，行仍是待转账，不写账本、不写登记记录", async () => {
    await submit(() => [[field, new File(["evil"], "evil.txt")]]);
  });

  it("同名字段重复提交（数组形态）：400，行仍是待转账，不写账本、不写登记记录", async () => {
    await submit((lineId) => [
      [field, lineId],
      [field, lineId],
    ]);
  });

  it("请求体是 JSON（字段不是表单编码）：400，行仍是待转账，不写账本、不写登记记录", async () => {
    const { cookie, payout, batch } = await seedTwoLineBatch();

    const call = await rejectedRecord(
      recordArgs(
        payout.id,
        { Cookie: cookie, "Content-Type": "application/json" },
        {
          body: JSON.stringify({
            intent,
            lineId: batch.lines[0]!.id,
            [field]: field === "lineId" ? [batch.lines[0]!.id] : 42,
          }),
        },
      ),
    );

    expect(call).toEqual({ status: 400, data: undefined });
    await expectNothingRecorded(payout.id);
  });
});

const BAD_INTENTS: ReadonlyArray<
  readonly [string, [string, string | File][]]
> = [
  ["没带 intent", []],
  ["空串", [["intent", ""]]],
  ["Line-Paid（大小写变体）", [["intent", "Line-Paid"]]],
  ["LINE-FAILED（大小写变体）", [["intent", "LINE-FAILED"]]],
  ["line-paid 两边带空白", [["intent", " line-paid "]]],
  ["没登记过的值", [["intent", "delete-everything"]]],
  ["重复键 line-paid + line-paid", [["intent", "line-paid"], ["intent", "line-paid"]]],
  ["重复键 line-paid + line-failed", [["intent", "line-paid"], ["intent", "line-failed"]]],
  ["File", [["intent", new File(["line-paid"], "evil.txt")]]],
];

describe("/operator/payouts/:payoutId 逐行登记：intent 不合法", () => {
  it.each(BAD_INTENTS)("intent %s：400，行仍是待转账，不写账本、不写登记记录", async (_label, entries) => {
    const { cookie, payout, batch } = await seedTwoLineBatch();

    const call = await rejectedRecord(
      recordArgs(
        payout.id,
        { Cookie: cookie },
        { body: recordForm(["lineId", batch.lines[0]!.id], ...entries) },
      ),
    );

    expect(call).toEqual({ status: 400, data: { error: "invalidInput" } });
    await expectNothingRecorded(payout.id);
  });
});

/** 全批 intent 的变体：和逐行一样严格取值（恰好一个值且完全相等）。大小写
 *  变体、空白、重复键、File 都不能当成全批登记——那会一次登记整批。 */
const BAD_BATCH_INTENTS: ReadonlyArray<
  readonly [string, [string, string | File][]]
> = [
  ["Batch-Paid（大小写变体）", [["intent", "Batch-Paid"]]],
  ["BATCH-FAILED（大小写变体）", [["intent", "BATCH-FAILED"]]],
  ["batch-paid 两边带空白", [["intent", " batch-paid "]]],
  ["batch-paid 后面跟 NUL 字节", [["intent", "batch-paid\u0000"]]],
  ["重复键 batch-paid + batch-failed", [["intent", "batch-paid"], ["intent", "batch-failed"]]],
  ["重复键 batch-paid + line-paid", [["intent", "batch-paid"], ["intent", "line-paid"]]],
  ["File", [["intent", new File(["batch-paid"], "evil.txt")]]],
];

describe("/operator/payouts/:payoutId 全批登记：intent 不合法", () => {
  it.each(BAD_BATCH_INTENTS)("intent %s：400，行仍是待转账，不写账本、不写登记记录", async (_label, entries) => {
    const { cookie, payout } = await seedTwoLineBatch();

    const call = await rejectedRecord(
      recordArgs(payout.id, { Cookie: cookie }, { body: recordForm(...entries) }),
    );

    expect(call).toEqual({ status: 400, data: { error: "invalidInput" } });
    await expectNothingRecorded(payout.id);
  });
});

describe("/operator/payouts/:payoutId 逐行登记：行不属于 URL 里的批次、批次或行的 id 不合法", () => {
  it("lineId 属于别的批次（或 URL 里的批次不存在）：404，两边的行都还是待转账，不写账本、不写登记记录", async () => {
    const { cookie, payout, batch } = await seedTwoLineBatch();
    const other = await secondBatch();
    const ownLine = batch.lines[0]!;
    const foreignLine = (await state.repo!.listPayoutLines()).find(
      (line) => line.payoutId === other.id,
    );
    if (foreignLine === undefined) {
      throw new Error("第二批没有批次行");
    }

    const directions: readonly (readonly [string, string])[] = [
      // URL 是第一批，登记的是第二批的行；反过来；URL 是不存在的批次。
      [payout.id, foreignLine.id],
      [other.id, ownLine.id],
      [MISSING_ID, ownLine.id],
    ];
    for (const [urlPayoutId, lineId] of directions) {
      const call = await rejectedRecord(
        recordArgs(
          urlPayoutId,
          { Cookie: cookie },
          { body: recordFormFor("line-paid", lineId) },
        ),
      );
      expect(call, `URL 批次 ${urlPayoutId}、行 ${lineId}`).toEqual({
        status: 404,
        data: undefined,
      });
    }

    const lines = await state.repo!.listPayoutLines();
    expect(lines.map((line) => line.status)).toEqual(lines.map(() => "pending"));
    expect(await state.repo!.listPayoutLineResults()).toEqual([]);
  });

  it.each([
    ["没带 lineId", undefined],
    ["空串", ""],
    ["形状不对（../1）", "../1"],
    ["全角字母", "ａ"],
  ])("lineId %s：400，行仍是待转账，不写账本、不写登记记录", async (_label, lineId) => {
    const { cookie, payout, batch } = await seedTwoLineBatch();
    const form = recordForm(["intent", "line-paid"]);
    if (lineId !== undefined) {
      form.set("lineId", lineId);
    }

    const call = await rejectedRecord(
      recordArgs(payout.id, { Cookie: cookie }, { body: form }),
    );

    expect(call).toEqual({ status: 400, data: { error: "invalidInput" } });
    await expectNothingRecorded(payout.id);
  });

  it("lineId 形状合法但不存在：404，行仍是待转账，不写账本、不写登记记录", async () => {
    const { cookie, payout, batch } = await seedTwoLineBatch();

    const call = await rejectedRecord(
      recordArgs(
        payout.id,
        { Cookie: cookie },
        { body: recordFormFor("line-paid", MISSING_ID) },
      ),
    );

    expect(call).toEqual({ status: 404, data: undefined });
    expect(batch.lines.map((line) => line.id)).not.toContain(MISSING_ID);
    await expectNothingRecorded(payout.id);
  });

  // 形状非法的字符串之外，路由参数还可能不是字符串：数字、数组、缺失。
  const NOT_A_PAYOUT_ID: ReadonlyArray<readonly [string, unknown]> = [
    ...BAD_PAYOUT_IDS,
    ["数字 123", 123],
    ["数组 [id]", [MISSING_ID]],
    ["undefined（路由参数缺失）", undefined],
  ];

  it.each(NOT_A_PAYOUT_ID)("payoutId %s：404，不查库、不上锁、不写库", async (_label, payoutId) => {
    const { cookie, payout, batch } = await seedTwoLineBatch();
    const exclusive = vi.spyOn(state.repo!, "exclusive");
    const getPayoutBatch = vi.spyOn(state.repo!, "getPayoutBatch");
    const before = await payoutSnapshot();

    const call = await callRecord(
      recordArgs(
        payoutId,
        { Cookie: cookie },
        { body: recordFormFor("line-paid", batch.lines[0]!.id) },
      ),
    );

    expect(call).toEqual({ status: 404, data: undefined });
    // core 的登记在 exclusive("payout") 里做；没进临界区就不可能读行、写库。
    expect(exclusive).not.toHaveBeenCalled();
    expect(getPayoutBatch).not.toHaveBeenCalled();
    expect(await payoutSnapshot()).toBe(before);
    await expectNothingRecorded(payout.id);
  });
});

describe("/operator/payouts/:payoutId 逐行登记：已登记过的行再提交", () => {
  it.each([
    ["已转账后再登记已转账", "line-paid", "line-paid"],
    ["已转账后再登记转账失败", "line-paid", "line-failed"],
    ["转账失败后再登记已转账", "line-failed", "line-paid"],
    ["转账失败后再登记转账失败", "line-failed", "line-failed"],
  ] as const)("%s：409，行状态、账本分录、登记记录都不再变", async (_label, first, second) => {
    const { cookie, payout, batch } = await seedTwoLineBatch();
    const line = batch.lines[0]!;
    const submit = (intent: RecordIntent) =>
      recordArgs(
        payout.id,
        { Cookie: cookie },
        { body: recordFormFor(intent, line.id) },
      );

    expect((await callRecord(submit(first))).status).toBe(200);
    const settled = await payoutSnapshot();
    const statusAfterFirst = first === "line-paid" ? "paid" : "failed";
    expect(await lineStatusesOf(payout.id)).toEqual([statusAfterFirst, "pending"]);

    const call = await rejectedRecord(submit(second));

    expect(call).toEqual({ status: 409, data: { error: "alreadyRecorded" } });
    expect(await lineStatusesOf(payout.id)).toEqual([statusAfterFirst, "pending"]);
    expect(await payoutSnapshot()).toBe(settled);
  });
});

// ---- 登记转账结果：只有财务能登记（#1441 验收标准 3、#1442 验收标准 3）----
// 检查顺序：跨站 → 财务门禁 → 批次 id 形状。逐行与全批共用 action 开头的
// 同一段（门禁排在 intent 解析之前），所以每个入口 × 每种登记提交都走一遍。
// 被拒的请求带着合法的表单和真实的待转账批次：门禁一旦失守就会写库，所以
// 每条都比对快照。

/** 门禁用例覆盖的登记提交：逐行登记带第一行的 id，全批登记不带 lineId；
 *  statuses 是放行后两行的状态。 */
const GATE_SUBMISSIONS = [
  {
    name: "逐行登记 line-paid",
    form: (lineId: string) => recordFormFor("line-paid", lineId),
    statuses: ["paid", "pending"],
  },
  {
    name: "全批登记 batch-paid",
    form: () => validBatchForm("batch-paid"),
    statuses: ["paid", "paid"],
  },
  {
    name: "全批登记 batch-failed",
    form: () => validBatchForm("batch-failed"),
    statuses: ["failed", "failed"],
  },
] as const;

describe.each(RECORD_ENTRANCES)("$name：登记转账结果的财务门禁", (entrance) => {
  describe.each(GATE_SUBMISSIONS)("$name", (submission) => {
    /** 带合法表单的登记提交；cookie 为 undefined 表示未登录。 */
    function args(
      cookie: string | undefined,
      payoutId: unknown,
      lineId: string,
      headers: Record<string, string> = {},
      options: { noOrigin?: boolean } = {},
    ): PageRoute.ActionArgs {
      return recordArgs(
        payoutId,
        cookie === undefined ? headers : { Cookie: cookie, ...headers },
        {
          url: entrance.url(String(payoutId)),
          noOrigin: options.noOrigin,
          body: submission.form(lineId),
        },
      );
    }

    it("未登录：302 到登录页，redirectTo 带页面地址（.data 请求也回到页面地址），不写库", async () => {
      const { batchPage } = await loadRoutes();
      const { payout, batch } = await seedTwoLineBatch();
      const before = await payoutSnapshot();

      const caught = await catchThrown(() =>
        batchPage.action(args(undefined, payout.id, batch.lines[0]!.id)),
      );

      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(
        `/login?redirectTo=${encodeURIComponent(entrance.path(payout.id))}`,
      );
      expect(await payoutSnapshot()).toBe(before);
      await expectNothingRecorded(payout.id);
    });

    it.each(DENIED)("%s：403，不写库", async (_name, login) => {
      const { payout, batch } = await seedTwoLineBatch();

      const call = await rejectedRecord(
        args(await login(), payout.id, batch.lines[0]!.id),
      );

      expect(call).toEqual({ status: 403, data: undefined });
      await expectNothingRecorded(payout.id);
      // 门禁拒绝发生在写审计之前：审计为空（#3281）。
      expect((await auditRows()).total).toBe(0);
    });

    it.each(DIRTY_PERMISSIONS)("权限列是 %s：按最小权限处理，403，不写库", async (_label, permission) => {
      const { payout, batch } = await seedTwoLineBatch();
      const cookie = await createOperator("operator-4", "+64210000016");
      dirtyOperatorPermission(state.repo!, permission);

      const call = await rejectedRecord(
        args(cookie, payout.id, batch.lines[0]!.id),
      );

      expect(call).toEqual({ status: 403, data: undefined });
      await expectNothingRecorded(payout.id);
      expect((await auditRows()).total).toBe(0);
    });

    // 门禁排在 id 形状检查之前：非法形状的 id 对财务是 404，对非财务角色
    // 必须还是 403，否则顺序调换后测试不会变红。
    it.each(BAD_PAYOUT_IDS)("id %s（形状非法）：非财务角色是 403，不是 404", async (_label, payoutId) => {
      const { payout, batch } = await seedTwoLineBatch();
      const cookie = await createOperator("operator-2", "+64210000005", "general");

      const call = await rejectedRecord(args(cookie, payoutId, batch.lines[0]!.id));

      expect(call).toEqual({ status: 403, data: undefined });
      await expectNothingRecorded(payout.id);
      expect((await auditRows()).total).toBe(0);
    });

    /** 跨站的五种形态（rejectCrossSitePost 的口径）：有 Origin 就只比 Origin；
     *  没有 Origin 才看 Referer；两个都没有只认 Sec-Fetch-Site: same-origin。
     *  第三项为 true 表示去掉默认的同站 Origin。 */
    const CROSS_SITE: ReadonlyArray<
      readonly [string, Record<string, string>, boolean]
    > = [
      ["外站 Origin", { Origin: "https://evil.example" }, false],
      ["Origin: null", { Origin: "null" }, false],
      ["只带外站 Referer（无 Origin）", { Referer: "https://evil.example/x" }, true],
      ["不带任何来源头", {}, true],
      ["Sec-Fetch-Site: cross-site", { "Sec-Fetch-Site": "cross-site" }, true],
    ];

    it.each(CROSS_SITE)("跨站 POST（%s）：财务和未登录都是抛出 403，不写库", async (_label, headers, noOrigin) => {
      const { cookie, payout, batch } = await seedTwoLineBatch();
      const lineId = batch.lines[0]!.id;

      // 跨站检查排在登录判断之前：未登录的跨站 POST 是 403，不是 302。
      for (const who of [cookie, undefined]) {
        const call = await rejectedRecord(
          args(who, payout.id, lineId, headers, { noOrigin }),
        );
        expect(call, who === undefined ? "未登录" : "财务").toEqual({
          status: 403,
          data: undefined,
        });
      }
      await expectNothingRecorded(payout.id);
    });

    it("同源证据齐全（Sec-Fetch-Site: same-origin，没有 Origin / Referer）：放行，登记成功", async () => {
      const { cookie, payout, batch } = await seedTwoLineBatch();
      const lineId = batch.lines[0]!.id;

      const call = await callRecord(
        args(
          cookie,
          payout.id,
          lineId,
          { "Sec-Fetch-Site": "same-origin" },
          { noOrigin: true },
        ),
      );

      expect(call.status).toBe(200);
      expect(await lineStatusesOf(payout.id)).toEqual(submission.statuses);
    });
  });
});

// ---- 全批登记转账结果（#1442，ADR 0015）：action 契约 ----------------------
// batch-paid / batch-failed 不读 lineId：流水号只属于「全批已转账」，原因
// 只属于「全批转账失败」。路由只调一次 recordPayoutBatchResult，登记数与
// 跳过数原样返回给页面；已登记过的行状态与登记记录都不变。

/** 批次各行的登记记录，按行号（每行至多一条；没有时是 undefined）。 */
async function resultsOf(payoutId: string) {
  const routes = await loadRoutes();
  const batch = await routes.getServerMarketplace().getPayoutBatch(payoutId);
  if (batch === undefined) {
    throw new Error("批次读不回来");
  }
  const results = await state.repo!.listPayoutLineResults();
  return batch.lines.map((line) => {
    const own = results.filter((result) => result.payoutLineId === line.id);
    expect(own.length).toBeLessThanOrEqual(1);
    return own[0];
  });
}

/** 三行的批次（runBatch 只能在还没有批次时建）。 */
async function seedThreeLineBatch() {
  const { cookie } = await createFinanceOperator();
  const payoutId = await runBatch(cookie, [1_000, 2_000, 3_000]);
  const routes = await loadRoutes();
  const batch = (await routes.getServerMarketplace().getPayoutBatch(payoutId))!;
  return { cookie, payoutId, batchPage: routes.batchPage, lines: batch.lines };
}

describe("/operator/payouts/:payoutId 全批登记：财务登记成功", () => {
  it("先逐行登记一行，再全批已转账（带流水号）：登记 2 行、跳过 1 行；待转账的两行变已转账并各记这个流水号，先登记那一行的状态与登记记录完全不变", async () => {
    const { cookie, payoutId, batchPage, lines } = await seedThreeLineBatch();
    const first = lines[0]!;
    const second = lines[1]!;
    const third = lines[2]!;
    expect(
      (
        await callRecord(
          recordArgs(
            payoutId,
            { Cookie: cookie },
            { body: recordForm(["intent", "line-failed"], ["lineId", first.id], ["reason", "Account closed"]) },
          ),
        )
      ).status,
    ).toBe(200);
    const settledFirst = (await resultsOf(payoutId))[0];
    expect(settledFirst).toMatchObject({
      payoutLineId: first.id,
      outcome: "failed",
      reason: "Account closed",
    });

    const ledgerBefore = (await state.repo!.listLedgerEntries()).length;

    const result = await batchPage.action(
      recordArgs(
        payoutId,
        { Cookie: cookie },
        { body: batchForm("batch-paid", "  TX-BATCH  ") },
      ),
    );

    expect(actionDataOf(result)).toEqual({
      batchResult: { recorded: 2, skipped: 1 },
    });
    expect(await lineStatusesOf(payoutId)).toEqual(["failed", "paid", "paid"]);
    const after = await resultsOf(payoutId);
    // 先登记的那一行：状态与登记记录前后完全一样（不是被重新登记）。
    expect(after[0]).toEqual(settledFirst);
    expect(after.slice(1)).toEqual([
      {
        id: expect.any(String),
        payoutLineId: second.id,
        outcome: "paid",
        bankReference: "TX-BATCH",
        operatorId: "operator-1",
        at: PAYOUT_ROUTE_NOW,
      },
      {
        id: expect.any(String),
        payoutLineId: third.id,
        outcome: "paid",
        bankReference: "TX-BATCH",
        operatorId: "operator-1",
        at: PAYOUT_ROUTE_NOW,
      },
    ]);
    // 账本：登记的两行各记一笔 PAYOUT_PENDING → PAIDOUT（金额 = 行金额），
    // 跳过的那一行没有新分录；已打款累计随之增加。
    const ledger = await state.repo!.listLedgerEntries();
    expect(ledger).toHaveLength(ledgerBefore + 2);
    expect(ledger.slice(-2)).toEqual([
      expect.objectContaining({
        from: "PAYOUT_PENDING:batch-worker-2",
        to: "PAIDOUT:batch-worker-2",
        amount: 2_000,
      }),
      expect.objectContaining({
        from: "PAYOUT_PENDING:batch-worker-3",
        to: "PAIDOUT:batch-worker-3",
        amount: 3_000,
      }),
    ]);
    expect(await paidTotalOf("batch-worker-2")).toBe(2_000);
    expect(await paidTotalOf("batch-worker-3")).toBe(3_000);
    expect(await paidTotalOf("batch-worker-1")).toBe(0);

    // 明细页下发登记后的状态与登记信息。
    const page = await batchPage.loader(pageArgs(payoutId, cookie));
    expect(page.lines.map((row) => [row.status, row.record?.bankReference])).toEqual([
      ["failed", undefined],
      ["paid", "TX-BATCH"],
      ["paid", "TX-BATCH"],
    ]);
  });

  it("全批转账失败（一个原因）：待转账的三行都变转账失败、各记同一个原因，账本各记一笔 PAYOUT_PENDING → PAYABLE，已打款累计不变", async () => {
    const { cookie, payoutId, batchPage, lines } = await seedThreeLineBatch();

    const ledgerBefore = (await state.repo!.listLedgerEntries()).length;

    const result = await batchPage.action(
      recordArgs(
        payoutId,
        { Cookie: cookie },
        { body: batchForm("batch-failed", "Bank rejected the batch") },
      ),
    );

    expect(actionDataOf(result)).toEqual({
      batchResult: { recorded: 3, skipped: 0 },
    });
    expect(await lineStatusesOf(payoutId)).toEqual(["failed", "failed", "failed"]);
    expect(await resultsOf(payoutId)).toEqual(
      lines.map((line) => ({
        id: expect.any(String),
        payoutLineId: line.id,
        outcome: "failed",
        reason: "Bank rejected the batch",
        operatorId: "operator-1",
        at: PAYOUT_ROUTE_NOW,
      })),
    );
    const ledger = await state.repo!.listLedgerEntries();
    expect(ledger).toHaveLength(ledgerBefore + 3);
    expect(ledger.slice(-3)).toEqual(
      ["batch-worker-1", "batch-worker-2", "batch-worker-3"].map((workerId) =>
        expect.objectContaining({
          from: `PAYOUT_PENDING:${workerId}`,
          to: `PAYABLE:${workerId}`,
          at: PAYOUT_ROUTE_NOW,
        }),
      ),
    );
    expect(await paidTotalOf("batch-worker-1")).toBe(0);
    expect(await paidTotalOf("batch-worker-2")).toBe(0);
    expect(await paidTotalOf("batch-worker-3")).toBe(0);
  });

  it("全批已转账不带流水号：登记成功，登记记录上没有 bankReference 键", async () => {
    const { cookie, payoutId, batchPage } = await seedThreeLineBatch();

    const result = await batchPage.action(
      recordArgs(payoutId, { Cookie: cookie }, { body: batchForm("batch-paid", "") }),
    );

    expect(actionDataOf(result)).toEqual({
      batchResult: { recorded: 3, skipped: 0 },
    });
    for (const stored of await state.repo!.listPayoutLineResults()) {
      expect(stored).not.toHaveProperty("bankReference");
      expect(stored).not.toHaveProperty("reason");
    }
    expect(await lineStatusesOf(payoutId)).toEqual(["paid", "paid", "paid"]);
  });

  it(".data 请求与页面请求行为一致：全批登记成功", async () => {
    const { cookie, payoutId, batchPage } = await seedThreeLineBatch();
    const data = RECORD_ENTRANCES[1]!;

    const result = await batchPage.action(
      recordArgs(
        payoutId,
        { Cookie: cookie },
        { url: data.url(payoutId), body: batchForm("batch-failed", "Account closed") },
      ),
    );

    expect(actionDataOf(result)).toEqual({
      batchResult: { recorded: 3, skipped: 0 },
    });
    expect(await lineStatusesOf(payoutId)).toEqual(["failed", "failed", "failed"]);
  });

  it("全部登记过再全批一次：登记 0 行、跳过 3 行 → 409 batchAlreadyRecorded，批次行、账本分录、登记记录都不变", async () => {
    const { cookie, payoutId, batchPage } = await seedThreeLineBatch();
    const submit = (intent: BatchIntent) =>
      recordArgs(payoutId, { Cookie: cookie }, { body: batchForm(intent) });

    expect((await callRecord(submit("batch-paid"))).status).toBe(200);
    // 首次全批：每位 Worker 一条整批审计（#3281）。
    const afterFirst = await auditRows();
    expect(afterFirst.total).toBe(3);
    const settled = await payoutSnapshot();

    const call = await callRecord(submit("batch-paid"));

    // 一行都没登记、全部跳过：并发落败（整批已被他人登记），不再回
    // 200 + batchResult，让页面显示「已被他人登记」的固定提示（#3317）。
    expect(call).toEqual({
      status: 409,
      data: { error: "batchAlreadyRecorded" },
    });
    expect(await payoutSnapshot()).toBe(settled);
    expect(await lineStatusesOf(payoutId)).toEqual(["paid", "paid", "paid"]);
    // 全部跳过：本次没有实际登记的行，一条审计都不补。
    expect((await auditRows()).total).toBe(3);
  });
});

// 409（整批已被他人登记 batchAlreadyRecorded、这一行已登记 alreadyRecorded）
// 说明数据已被别人改过：React Router 对 4xx 默认不重跑 loader，表格会停在
// 「待转账」。409 强制重读，让运营直接看到各行最新状态（#3317）。
describe("/operator/payouts/:payoutId shouldRevalidate：409 重读（#3317）", () => {
  const base = {
    defaultShouldRevalidate: false,
  } as Parameters<
    typeof import("./operator.payouts.$payoutId").shouldRevalidate
  >[0];

  it("409（整批已被登记）重读", async () => {
    const { shouldRevalidate } = await import("./operator.payouts.$payoutId");

    expect(
      shouldRevalidate({
        ...base,
        actionResult: { error: "batchAlreadyRecorded" },
        actionStatus: 409,
      }),
    ).toBe(true);
  });

  it("其余情况照默认（400 不重读、表单留在原地）", async () => {
    const { shouldRevalidate } = await import("./operator.payouts.$payoutId");

    expect(shouldRevalidate({ ...base, actionStatus: 400 })).toBe(false);
    expect(
      shouldRevalidate({
        ...base,
        actionStatus: 200,
        defaultShouldRevalidate: true,
      }),
    ).toBe(true);
  });
});

describe("/operator/payouts/:payoutId 全批登记：批次不存在或 id 不合法", () => {
  /** 门禁之后的 id 检查对全批 intent 同样生效：形状非法是 404（不是 400），
   *  形状合法但不存在的批次也是 404。 */
  const MISSING_OR_BAD: ReadonlyArray<readonly [string, string]> = [
    ...BAD_PAYOUT_IDS,
    ["形状合法但不存在", MISSING_ID],
  ];

  it.each(MISSING_OR_BAD)("批次 id %s：两个全批 intent 都是 404，不写账本、不写登记记录", async (_label, payoutId) => {
    const { cookie, payout } = await seedTwoLineBatch();
    const batches: readonly BatchIntent[] = ["batch-paid", "batch-failed"];

    for (const intent of batches) {
      const call = await rejectedRecord(
        recordArgs(
          payoutId,
          { Cookie: cookie },
          { body: validBatchForm(intent) },
        ),
      );
      expect(call, intent).toEqual({ status: 404, data: undefined });
    }
    await expectNothingRecorded(payout.id);
  });
});

// ---- 登记补写审计（#3281，ADR 0027）：逐行 / 整批与业务写同一事务 ----
describe("/operator/payouts/:payoutId 登记：补写审计（#3281，ADR 0027）", () => {
  it("逐行登记成功：恰好 1 条审计，操作人、主体（该行 Worker）、对象（payoutLine / lineId）、平台范围、理由 null，逐字段核对；金额与流水号不进审计", async () => {
    const { cookie, batchPage, payout, batch } = await seedTwoLineBatch();
    const line = batch.lines[0]!;

    const result = await batchPage.action(
      recordArgs(payout.id, { Cookie: cookie }, {
        body: recordFormFor("line-paid", line.id),
      }),
    );
    expect(actionDataOf(result)).toBeNull();

    const { rows, total } = await auditRows();
    expect(total).toBe(1);
    const { id, ...rest } = rows[0]!;
    expect(id).toMatch(AUDIT_ID_RE);
    // 整条记录逐字段断言：多写 / 少写字段、金额或流水号混进来都会变红。
    expect(rest).toEqual({
      actor: { kind: "user", userId: "operator-1" },
      action: "payoutLine.recordResult",
      subject: { type: "user", id: "worker-1" },
      object: { type: "payoutLine", id: line.id },
      scopeOrganizationId: null,
      reason: null,
      occurredAt: new Date(PAYOUT_ROUTE_NOW.getTime()),
    });
    // 审计只放 ID（#27 红线）：行金额（10000 分）与银行流水号不出现。
    // 行里有随机 id（audit id、line id），先去掉再查，否则 id 碰巧含
    // 同样数字会误报（#3853）。
    const dumped = withoutIds(JSON.stringify(rows), id, line.id);
    expect(dumped).not.toContain("10000");
    expect(dumped).not.toContain("TX123");
  });

  it("整批登记成功：只给本次实际登记的行写——事先登记那行被跳过、不写整批条目；batchResult 仍只有 {recorded, skipped}，不带 workerId 列表", async () => {
    const { cookie, batchPage, payout, batch } = await seedTwoLineBatch();
    const payoutId = payout.id;
    const [w1Line] = batch.lines;
    // 事先逐行登记 worker-1 的行：整批时它被跳过，审计不给它写整批条目。
    const pre = await batchPage.action(
      recordArgs(payoutId, { Cookie: cookie }, {
        body: recordFormFor("line-paid", w1Line!.id),
      }),
    );
    expect(actionDataOf(pre)).toBeNull();
    expect((await auditRows()).total).toBe(1);

    const result = await batchPage.action(
      recordArgs(payoutId, { Cookie: cookie }, {
        body: batchForm("batch-paid", "TX-BATCH"),
      }),
    );

    // 返回给客户端的只有计数：toEqual 连键一起核对，多出 workerId 列表就红。
    expect(actionDataOf(result)).toEqual({
      batchResult: { recorded: 1, skipped: 1 },
    });
    expect(JSON.stringify(actionDataOf(result))).not.toContain("worker-");

    const { rows, total } = await auditRows();
    expect(total).toBe(2);
    const lineRows = rows.filter(
      (row) => row.action === "payoutLine.recordResult",
    );
    const batchRows = rows.filter(
      (row) => row.action === "payoutBatch.recordResult",
    );
    // 逐行只有事先登记那一条；整批只有本次登记的 worker-2 一条——被
    // 跳过的 worker-1 不补整批条目（多条审计同刻发生，按 action 过滤，
    // 不按位置切）。
    expect(lineRows).toHaveLength(1);
    expect(lineRows[0]!.object).toEqual({
      type: "payoutLine",
      id: w1Line!.id,
    });
    expect(lineRows[0]!.subject).toEqual({ type: "user", id: "worker-1" });
    expect(batchRows).toHaveLength(1);
    const { id, ...rest } = batchRows[0]!;
    expect(id).toMatch(AUDIT_ID_RE);
    expect(rest).toEqual({
      actor: { kind: "user", userId: "operator-1" },
      action: "payoutBatch.recordResult",
      subject: { type: "user", id: "worker-2" },
      object: { type: "payout", id: payoutId },
      scopeOrganizationId: null,
      reason: null,
      occurredAt: new Date(PAYOUT_ROUTE_NOW.getTime()),
    });
    // 审计只放 ID：银行流水号不进审计。
    expect(JSON.stringify(rows)).not.toContain("TX-BATCH");
  });

  it("整批按 Worker 去重：同一 Worker 多行只写一条审计", async () => {
    const { cookie, batchPage, payout } = await seedTwoLineBatch();
    const payoutId = payout.id;
    // 真实批次一人一行（planPayout 按 PAYABLE 余额汇总，#1307），造不出
    // 「同一 Worker 两行」：包一层 getPayoutBatchMasked，把 worker-1 的行
    // 复制一份、行 id 借用 worker-2 的（内存 repo 按 id 找行，登记成功），
    // 整批的 recordedLines 就有同一 Worker 的两行——去重漏了会写出两条。
    const repo = state.repo!;
    const realMasked = repo.getPayoutBatchMasked.bind(repo);
    const maskedSpy = vi
      .spyOn(repo, "getPayoutBatchMasked")
      .mockImplementation(async (id) => {
        const masked = await realMasked(id);
        if (masked === undefined || masked.lines.length !== 2) return masked;
        const [w1, w2] = masked.lines;
        return { ...masked, lines: [w1, { ...w1, id: w2.id }, w2] };
      });

    const result = await batchPage.action(
      recordArgs(payoutId, { Cookie: cookie }, {
        body: batchForm("batch-paid", "TX-BATCH"),
      }),
    );
    maskedSpy.mockRestore();

    // 三行里登记了两行（worker-1 的原行 + 借 id 那行），worker-2 的行被
    // 借用后已不 pending、跳过。
    expect(actionDataOf(result)).toEqual({
      batchResult: { recorded: 2, skipped: 1 },
    });

    const { rows, total } = await auditRows();
    // 同一 Worker 两行只写一条：漏了去重这里就是 2。
    expect(total).toBe(1);
    const { id, ...rest } = rows[0]!;
    expect(id).toMatch(AUDIT_ID_RE);
    expect(rest).toEqual({
      actor: { kind: "user", userId: "operator-1" },
      action: "payoutBatch.recordResult",
      subject: { type: "user", id: "worker-1" },
      object: { type: "payout", id: payoutId },
      scopeOrganizationId: null,
      reason: null,
      occurredAt: new Date(PAYOUT_ROUTE_NOW.getTime()),
    });
    // 审计只放 ID：银行流水号不进审计。
    expect(JSON.stringify(rows)).not.toContain("TX-BATCH");
  });

  it("命令被拒：审计不写——逐行重复登记 409 不新增，全批对不存在的批次 404 一条不落", async () => {
    const { cookie, batchPage, payout, batch } = await seedTwoLineBatch();
    const body = recordFormFor("line-paid", batch.lines[0]!.id);

    expect(
      (await callRecord(recordArgs(payout.id, { Cookie: cookie }, { body })))
        .status,
    ).toBe(200);
    expect((await auditRows()).total).toBe(1);

    const second = await callRecord(
      recordArgs(payout.id, { Cookie: cookie }, { body }),
    );
    expect(second).toEqual({
      status: 409,
      data: { error: "alreadyRecorded" },
    });
    // 第二次整笔拒绝：审计仍是第一次那一条。
    expect((await auditRows()).total).toBe(1);

    const missing = await callRecord(
      recordArgs(MISSING_ID, { Cookie: cookie }, {
        body: validBatchForm("batch-paid"),
      }),
    );
    expect(missing).toEqual({ status: 404, data: undefined });
    expect((await auditRows()).total).toBe(1);
  });
});

// ---- 敏感读审计（#3106，ADR 0027）：财务打开明细页（页面 / .data）与
// 下载付款文件，按批次里的 Worker 各记一条；general 被拒、审计写失败时
// 都不下发账号或文件。#3333 起明细页走 recordView（10 分钟窗口内同一
// 运营对同一 Worker 只记一条），CSV 导出保持 record 逐次记录。 ----
describe("/operator/payouts/:payoutId 敏感读审计（#3106，ADR 0027）", () => {
  /** 按 Worker 对号取那一行（同刻写入的行按随机 id 倒序，顺序不稳定）。 */
  function rowByWorker(
    rows: Awaited<ReturnType<typeof auditRows>>["rows"],
    workerId: string,
  ) {
    const hit = rows.filter((row) => row.subject?.id === workerId);
    expect(hit).toHaveLength(1);
    return hit[0]!;
  }

  it("财务打开明细页：按批次里的 Worker 各写一条 bankAccount.view，逐字段核对", async () => {
    const { cookie, batchPage, payout } = await seedTwoLineBatch();

    await batchPage.loader(pageArgs(payout.id, cookie));

    const { rows, total } = await auditRows();
    expect(total).toBe(2);
    for (const workerId of ["worker-1", "worker-2"]) {
      const { id, ...rest } = rowByWorker(rows, workerId);
      expect(id).toMatch(AUDIT_ID_RE);
      expect(rest).toEqual({
        actor: { kind: "user", userId: "operator-1" },
        action: "bankAccount.view",
        subject: { type: "user", id: workerId },
        object: { type: "payout", id: payout.id },
        scopeOrganizationId: null,
        reason: null,
        occurredAt: new Date(PAYOUT_ROUTE_NOW.getTime()),
      });
    }
    // 审计只放 ID（#27 红线）：完整账号不出现。
    expect(JSON.stringify(rows)).not.toContain("12-3456-0000001-000");
    expect(JSON.stringify(rows)).not.toContain("12-3456-0000002-000");
  });

  it(".data 请求打开明细页：同样各写一条（门禁不能只挡页面请求）", async () => {
    const { cookie, batchPage, payout } = await seedTwoLineBatch();

    await batchPage.loader(pageArgs(payout.id, cookie, true));

    const { rows, total } = await auditRows();
    expect(total).toBe(2);
    for (const row of rows) {
      const { id, subject, ...rest } = row;
      expect(id).toMatch(AUDIT_ID_RE);
      expect(rest).toEqual({
        actor: { kind: "user", userId: "operator-1" },
        action: "bankAccount.view",
        object: { type: "payout", id: payout.id },
        scopeOrganizationId: null,
        reason: null,
        occurredAt: new Date(PAYOUT_ROUTE_NOW.getTime()),
      });
      expect(subject).toEqual({
        type: "user",
        id: expect.stringMatching(/^(worker-1|worker-2)$/),
      });
    }
  });

  it("同一 Worker 多行只写一条 bankAccount.view（按 Worker 去重，写法照整批登记的用例）", async () => {
    const { cookie, batchPage, payout } = await seedTwoLineBatch();
    const payoutId = payout.id;
    // 真实批次一人一行（planPayout 按 PAYABLE 余额汇总，#1307），造不出
    // 「同一 Worker 两行」：包一层 getPayoutBatch，把 worker-1 的行复制
    // 一份、行 id 借用 worker-2 的，loader 读到的就是同一 Worker 的两行
    // ——去重漏了会写出三条。
    const repo = state.repo!;
    const realBatch = repo.getPayoutBatch.bind(repo);
    const batchSpy = vi
      .spyOn(repo, "getPayoutBatch")
      .mockImplementation(async (id) => {
        const loaded = await realBatch(id);
        if (loaded === undefined || loaded.lines.length !== 2) return loaded;
        const [w1, w2] = loaded.lines;
        return { ...loaded, lines: [w1, { ...w1, id: w2.id }, w2] };
      });

    await batchPage.loader(pageArgs(payoutId, cookie));
    batchSpy.mockRestore();

    const { rows, total } = await auditRows();
    expect(total).toBe(2);
    // worker-1 两行只写一条，worker-2 一行一条，没有第三条。
    expect(rows.filter((row) => row.subject?.id === "worker-1")).toHaveLength(
      1,
    );
    expect(rows.filter((row) => row.subject?.id === "worker-2")).toHaveLength(
      1,
    );
  });

  it("财务下载付款文件 CSV：按批次里的 Worker 各写一条 payoutFile.export", async () => {
    const { cookie, payoutCsv, payout } = await seedTwoLineBatch();

    const response = await payoutCsv.loader(csvArgs(payout.id, cookie));
    expect(response.status).toBe(200);

    const { rows, total } = await auditRows();
    expect(total).toBe(2);
    for (const workerId of ["worker-1", "worker-2"]) {
      const { id, ...rest } = rowByWorker(rows, workerId);
      expect(id).toMatch(AUDIT_ID_RE);
      expect(rest).toEqual({
        actor: { kind: "user", userId: "operator-1" },
        action: "payoutFile.export",
        subject: { type: "user", id: workerId },
        object: { type: "payout", id: payout.id },
        scopeOrganizationId: null,
        reason: null,
        occurredAt: new Date(PAYOUT_ROUTE_NOW.getTime()),
      });
    }
    // 审计只放 ID（#27 红线）：完整账号不出现。
    expect(JSON.stringify(rows)).not.toContain("12-3456-0000001-000");
    expect(JSON.stringify(rows)).not.toContain("12-3456-0000002-000");
  });

  it("明细页审计 recordView 抛错：错误冒出（框架按 500 返回），页面数据不下发", async () => {
    const { cookie, batchPage, payout } = await seedTwoLineBatch();
    const recordViewSpy = vi
      .spyOn(state.auditLog!, "recordView")
      .mockRejectedValue(new Error("audit store down"));

    await expect(
      batchPage.loader(pageArgs(payout.id, cookie)),
    ).rejects.toThrow("audit store down");
    recordViewSpy.mockRestore();
  });

  it("反复刷新明细页：10 分钟窗口内仍每个 Worker 一条；恰好满 10 分钟后再打开，各新记一条（#3333）", async () => {
    const { cookie, batchPage, payout } = await seedTwoLineBatch();

    // 页面 + .data 连开三次，同键（同运营、同动作、同 Worker 同批次）
    // 窗口内只留第一轮的两条
    await batchPage.loader(pageArgs(payout.id, cookie));
    await batchPage.loader(pageArgs(payout.id, cookie, true));
    const first = await auditRows();
    expect(first.total).toBe(2);
    for (const workerId of ["worker-1", "worker-2"]) {
      expect(first.rows.filter((row) => row.subject?.id === workerId)).toHaveLength(1);
    }

    // 恰好推满 10 分钟：距今「严格小于 10 分钟」才在窗口内，恰好 10
    // 分钟的旧记录不拦新写入
    state.clock!.advance(10 * 60 * 1000);
    await batchPage.loader(pageArgs(payout.id, cookie));
    const second = await auditRows();
    expect(second.total).toBe(4);
    for (const workerId of ["worker-1", "worker-2"]) {
      const rows = second.rows.filter((row) => row.subject?.id === workerId);
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.occurredAt.getTime())).toEqual([
        PAYOUT_ROUTE_NOW.getTime() + 10 * 60 * 1000,
        PAYOUT_ROUTE_NOW.getTime(),
      ]);
    }
  });

  it("CSV 审计 record 抛错：错误冒出（资源路由按 500 返回），文件不下发（导出保持逐次记录，不走 #3333 的 recordView）", async () => {
    const { cookie, payoutCsv, payout } = await seedTwoLineBatch();
    const recordSpy = vi
      .spyOn(state.auditLog!, "record")
      .mockRejectedValue(new Error("audit store down"));

    await expect(
      payoutCsv.loader(csvArgs(payout.id, cookie)),
    ).rejects.toThrow("audit store down");
    recordSpy.mockRestore();
  });
});
