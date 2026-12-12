// /worker/assignments（Worker「我的工单」列表，#300）的 loader 契约：
// 未登录 302 到 /login、Requester / Operator 403（布局 loader 与页面
// loader 并行跑，本页必须自己挡，app/routes.ts 注释；页面与 .data 请求
// 都测）；只列本人的 Assignment 并按进行中 / 已完成分组，行字段逐个
// 下发（id / title / status，不带 evidence 里的照片 ref、备注与定位），
// 两组各自按 grabbedAt 倒序。#334：另下发本人的未结 Recovery 余额
//（recoveryOutstanding，只这一个数字，不下发账本条目或余额表）。
// mock 夹具见 app/test/worker-routes.ts，
// 状态推进走 marketplace 命令（grab → checkIn → evidence → accept）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/worker.assignments";
import {
  catchThrown,
  resetWorkerRouteState,
  seedOpenJob,
  seedWorkerRouteUsers,
  workerRouteRepositoryModule,
  workerRouteMarketplaceModule,
  workerRouteState,
} from "../test/worker-routes";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

beforeEach(() => {
  resetWorkerRouteState();
});

/** 列表页 loader + 登录（worker.assignments 与 session.server 同一轮）。 */
async function loadAssignments() {
  vi.resetModules();
  const { loader } = await import("./worker.assignments");
  const { commitLogin } = await import("../auth/session.server");
  const { getServerMarketplace } = await import("../core/marketplace.server");
  return { loader, commitLogin, marketplace: getServerMarketplace() };
}

function loaderArgs(
  headers: Record<string, string> = {},
  query = "",
): Route.LoaderArgs {
  return {
    request: new Request(`http://x/worker/assignments${query}`, { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** 一张 1×1 占位照片（Before Photo / 完工照片走真实校验路径）。 */
const PHOTO = new Uint8Array([1, 2, 3]);

/**
 * 一张走到 Accepted 的单（worker 抢 + 全程推进，requester 验收）：
 * 返回 Assignment id。同一用例里还有别的被抢单时传 slot 错开时间段
 *（#479：同一 Worker 抢重叠单会被拦截）。
 */
async function seedAcceptedAssignment(
  marketplace: Awaited<ReturnType<typeof loadAssignments>>["marketplace"],
  title: string,
  slot = 0,
): Promise<string> {
  const job = await seedOpenJob(workerRouteState.repo!, undefined, { slot });
  await workerRouteState.repo!.updateJob({ ...job, title });
  const grabbed = await marketplace.grab("worker-1", job.id);
  const checkedIn = await marketplace.checkIn("worker-1", grabbed.id, {
    beforePhotos: [PHOTO],
  });
  const submitted = await marketplace.submitCompletionEvidence(
    "worker-1",
    checkedIn.id,
    { photos: [PHOTO, PHOTO], note: { text: "All done", lang: "en" } },
  );
  const accepted = await marketplace.accept("requester-1", submitted.id);
  return accepted.id;
}

describe("/worker/assignments loader：角色门禁", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { loader } = await loadAssignments();

    const caught = await catchThrown(() => loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/worker/assignments"),
    );
  });

  it("Requester 登录：403", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Operator 登录：同样 403", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const caught = await catchThrown(() =>
      loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester / Operator 用 .data 请求：同样 403", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);

    for (const userId of ["requester-1", "operator-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const args = {
        request: new Request("http://x/worker/assignments.data", {
          headers: { Cookie: cookie },
        }),
        params: {},
        context: {},
      } as Route.LoaderArgs;

      const caught = await catchThrown(() => loader(args));

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/worker/assignments loader：本人的分组列表", () => {
  it("worker-1：grabbed 在进行中、accepted 在已完成，行只有 id / title / status", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", open.id);
    const acceptedId = await seedAcceptedAssignment(
      marketplace,
      "House cleaning",
      1,
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as unknown as {
      inProgress: Array<Record<string, unknown>>;
      completed: Array<Record<string, unknown>>;
    };

    expect(result.inProgress).toHaveLength(1);
    expect(result.inProgress[0].id).not.toBe(acceptedId);
    expect(result.inProgress[0].title).toBe("Garden tidy-up");
    expect(result.inProgress[0].status).toBe("grabbed");
    expect(Object.keys(result.inProgress[0]).sort()).toEqual([
      "id",
      "status",
      "title",
    ]);

    expect(result.completed).toHaveLength(1);
    expect(result.completed[0].id).toBe(acceptedId);
    expect(result.completed[0].title).toBe("House cleaning");
    expect(result.completed[0].status).toBe("accepted");
  });

  it("worker-2：看不到 worker-1 的单，两组都为空", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", open.id);
    await seedAcceptedAssignment(marketplace, "House cleaning", 1);
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      inProgress: unknown[];
      completed: unknown[];
    };

    expect(result.inProgress).toEqual([]);
    expect(result.completed).toEqual([]);
  });

  it("两组各自按 grabbedAt 倒序（最新抢的在最前）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // marketplace 的 clock 固定，改不了 grabbedAt：直接用 claimJob 指定
    // 抢单时刻，第一张先抢、第二张后抢，倒序后第二张在前。
    const first = await seedOpenJob(workerRouteState.repo!);
    const firstAssignment = await workerRouteState.repo!.claimJob(
      first.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    const second = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 1,
    });
    const secondAssignment = await workerRouteState.repo!.claimJob(
      second.id,
      "worker-1",
      new Date("2027-01-10T10:00:00Z"),
    );
    expect(firstAssignment).toBeDefined();
    expect(secondAssignment).toBeDefined();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      inProgress: Array<{ id: string }>;
      completed: unknown[];
    };

    expect(result.inProgress.map((row) => row.id)).toEqual([
      secondAssignment!.id,
      firstAssignment!.id,
    ]);
    expect(result.completed).toEqual([]);
  });
});

/**
 * 直接记一条 workerId 的 Recovery 产生账（写法照 marketplace.test.ts
 * 的 oweRecovery）：loader 的余额按账本科目算，不需要走完整 Claim 流程。
 */
async function oweRecovery(workerId: string, amount: number) {
  await workerRouteState.repo!.appendLedgerEntry({
    at: new Date("2027-01-10T08:00:00Z"),
    from: `RECOVERY:${workerId}`,
    to: "GUARANTEE",
    amount,
    memo: "Recovery for warranty claim (test fixture)",
  });
}

describe("/worker/assignments loader：未结 Recovery 余额（#334）", () => {
  it("无欠款：recoveryOutstanding 为 0", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", open.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      recoveryOutstanding: number;
    };

    expect(result.recoveryOutstanding).toBe(0);
  });

  it("worker-1 欠 8_000 时本人看到 8_000，worker-2 仍是 0（不泄露别人的欠款）", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await oweRecovery("worker-1", 8_000);

    const cases: Array<[string, number]> = [
      ["worker-1", 8_000],
      ["worker-2", 0],
    ];
    for (const [userId, expected] of cases) {
      const cookie = await commitLogin(new Request("http://x/"), userId);

      const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
        recoveryOutstanding: number;
      };

      expect(result.recoveryOutstanding).toBe(expected);
    }
  });

  it("loader 返回的 key 只多 recoveryOutstanding 一个数字字段，不下发账本条目或余额表", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await oweRecovery("worker-1", 8_000);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as Record<
      string,
      unknown
    >;

    expect(Object.keys(result).sort()).toEqual([
      "abandoned",
      "completed",
      "inProgress",
      "lang",
      "recoveryOutstanding",
    ]);
    expect(typeof result.recoveryOutstanding).toBe("number");
  });

  it("Payout 扣回一部分后余额同步减少：欠 8_000、应付 12_000，扣回 6_000 后剩 2_000（验收 3）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await oweRecovery("worker-1", 8_000);
    await seedAcceptedAssignment(marketplace, "House cleaning");
    const payout = await marketplace.runPayout("operator-1");
    // 扣减额 = min(8_000, floor(12_000 / 2)) = 6_000（#333）；实付 6_000
    expect(payout.lines).toHaveLength(1);
    expect(payout.lines[0]).toMatchObject({
      workerId: "worker-1",
      amount: 6_000,
      recovered: 6_000,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      recoveryOutstanding: number;
    };

    expect(result.recoveryOutstanding).toBe(2_000);
  });
});

describe("/worker/assignments loader：放弃成功提示参数（#631 6/9）", () => {
  // 参数只当开关用（严格等于 "1" 才亮提示），值不回显、不落库，别的值
  // 一律视同没有——含空串与超长串。
  it.each([
    ["?abandoned=1", "1", true],
    ["缺参数", undefined, false],
    ["?abandoned=0", "0", false],
    ["?abandoned=（空串）", "", false],
    ["?abandoned=true", "true", false],
    ["?abandoned=（超长串）", "x".repeat(300), false],
  ] as const)("%s：loader 下发 abandoned=%s", async (_label, value, expected) => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const query =
      value === undefined ? "" : `?abandoned=${encodeURIComponent(value)}`;

    const result = (await loader(
      loaderArgs({ Cookie: cookie }, query),
    )) as { abandoned: boolean };

    expect(result.abandoned).toBe(expected);
  });
});
