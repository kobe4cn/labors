// /worker/assignments/:assignmentId 的 loader 契约（#235 最小详情 + #301
// Timeline）：未登录 302 到 /login、Requester / Operator 403（页面与
// .data 请求都测）；getAssignment 对所有登录用户开放、不校验本人
// （#236），「不是本人的 Assignment」由本路由挡成 404，与不存在的 id
// 走同一个响应（不带该单内容）；本人打开显示工单标题（Assignment 上
// 没有标题，取 jobId 的 Job）、状态徽章、时间窗与 5 节点 Timeline
//（app/worker/assignment-timeline.ts 的纯函数，服务端格式化时间）。
// mock 夹具见 app/test/worker-routes.ts（写法源自
// requester.jobs.$jobId.test.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Marketplace } from "../core/marketplace";
import type { Route } from "./+types/worker.assignments.$assignmentId";
import { controlChars } from "../test/malicious-inputs";
import {
  catchThrown,
  resetWorkerRouteState,
  seedOpenJob,
  seedWorkerRouteUsers,
  snapshotOfPreset,
  workerRouteRepositoryModule,
  workerRouteMarketplaceModule,
  workerRouteState,
} from "../test/worker-routes";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

beforeEach(() => {
  resetWorkerRouteState();
});

/** loader 返回值里 Timeline 的形状（state 用宽串，断言写起来短）。 */
type TimelineData = Array<{ label: string; state: string; time?: string }>;

async function loadAssignment() {
  vi.resetModules();
  const { loader } = await import("./worker.assignments.$assignmentId");
  const { commitLogin } = await import("../auth/session.server");
  const { getServerMarketplace } = await import("../core/marketplace.server");
  // checkedIn 的推进走 marketplace 命令（grab → checkIn），与列表页测试同构。
  return { loader, commitLogin, marketplace: getServerMarketplace() };
}

function assignmentLoaderArgs(
  assignmentId: string,
  headers: Record<string, string> = {},
): Route.LoaderArgs {
  return {
    request: new Request(`http://x/worker/assignments/${assignmentId}`, {
      headers,
    }),
    params: { assignmentId },
    context: {},
  } as Route.LoaderArgs;
}

/** worker-1 已抢走的单（直接走 repo.claimJob）：返回 {job, assignment}。 */
async function seedGrabbedAssignment() {
  const job = await seedOpenJob(workerRouteState.repo!);
  const assignment = await workerRouteState.repo!.claimJob(
    job.id,
    "worker-1",
    new Date("2027-01-10T09:00:00Z"),
  );
  expect(assignment).toBeDefined();
  return { job, assignment: assignment! };
}

/**
 * 走真实命令推进到 accepted（#329 质保到期日取自 Acceptance 时刻）：
 * Job 带 moving 快照（7 天质保），每一步都发生在 FakeClock 的
 * 2027-01-10T08:00:00Z（NZ 本地 10 Jan 21:00，NZDT +13）。
 */
async function seedAcceptedAssignment(marketplace: Marketplace) {
  const job = await seedOpenJob(workerRouteState.repo!, snapshotOfPreset("moving"));
  const grabbed = await marketplace.grab("worker-1", job.id);
  await marketplace.checkIn("worker-1", grabbed.id, {
    beforePhoto: new Uint8Array([1]),
  });
  await marketplace.submitCompletionEvidence("worker-1", grabbed.id, {
    photos: [new Uint8Array([1]), new Uint8Array([2])],
    note: { text: "All done.", lang: "en" },
  });
  return marketplace.accept("requester-1", grabbed.id);
}

describe("/worker/assignments/:assignmentId loader：角色门禁", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { loader } = await loadAssignment();

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs("a-1")),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/worker/assignments/a-1"),
    );
  });

  it("Requester 登录：403", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs("a-1", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Operator 登录：同样 403", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs("a-1", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester / Operator 用 .data 请求：同样 403", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);

    for (const userId of ["requester-1", "operator-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const args = {
        request: new Request("http://x/worker/assignments/a-1.data", {
          headers: { Cookie: cookie },
        }),
        params: { assignmentId: "a-1" },
        context: {},
      } as Route.LoaderArgs;

      const caught = await catchThrown(() => loader(args));

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/worker/assignments/:assignmentId loader：本人的单", () => {
  it("显示工单标题（取自 Job）、grabbed 状态、Job 的时间窗", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { title: string; status: string; timeWindowText: string };

    expect(result.title).toBe("Garden tidy-up");
    // 状态徽章的 key：common.status.grabbed（zh-CN「已抢单」）。
    expect(result.status).toBe("grabbed");
    // 新西兰本地时间（Pacific/Auckland，NZDT +13）：12 Jan 2027 9:00–11:00。
    expect(result.timeWindowText).toBe("12 Jan 2027, 9:00 am – 11:00 am");
  });

  it("grabbed：Timeline 已抢单 done 带时间、已签到 current，其余 upcoming", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { timeline: TimelineData };

    expect(result.timeline.map((item) => item.state)).toEqual([
      "done",
      "current",
      "upcoming",
      "upcoming",
      "upcoming",
    ]);
    expect(result.timeline.map((item) => item.label)).toEqual([
      "Grabbed",
      "Checked in",
      "Evidence submitted",
      "Accepted",
      "Paid out",
    ]);
    // claimJob 指定的抢单时刻 2027-01-10T09:00Z：奥克兰本地（NZDT +13）
    // 是同一天 22:00；current 节点不带时间。
    expect(result.timeline[0].time).toBe("10 Jan 2027, 10:00 pm");
    expect(result.timeline[1].time).toBeUndefined();
  });

  it("checkedIn：前两步 done 带时间、已提交完工凭证 current", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    const checkedIn = await marketplace.checkIn("worker-1", grabbed.id, {
      beforePhoto: new Uint8Array([1, 2, 3]),
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as { timeline: TimelineData };

    expect(result.timeline.map((item) => item.state)).toEqual([
      "done",
      "done",
      "current",
      "upcoming",
      "upcoming",
    ]);
    // FakeClock 固定在 2027-01-10T08:00Z：grab / checkIn 同一时刻，
    // 奥克兰本地（NZDT +13）是同一天 21:00。
    expect(result.timeline[0].time).toBe("10 Jan 2027, 9:00 pm");
    expect(result.timeline[1].time).toBe("10 Jan 2027, 9:00 pm");
    expect(result.timeline[2].time).toBeUndefined();
  });
});

describe("/worker/assignments/:assignmentId loader：质保到期日（#329）", () => {
  it("accepted：下发质保到期日 = Acceptance 的 NZ 本地日期 + 快照天数（moving 7 天）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as { status: string; warrantyEndDate: string | null };

    expect(result.status).toBe("accepted");
    // accept 发生在 FakeClock 的 2027-01-10T08:00Z（NZ 10 Jan 21:00，
    // NZDT +13）：NZ 本地日期 2027-01-10 + 7 天 = 2027-01-17。
    expect(result.warrantyEndDate).toBe("2027-01-17");
  });

  it("未 accepted（grabbed）：不下发质保到期日（null，页面不显示）", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { status: string; warrantyEndDate: string | null };

    expect(result.status).toBe("grabbed");
    expect(result.warrantyEndDate).toBe(null);
  });
});

describe("/worker/assignments/:assignmentId loader：404", () => {
  it("不存在的 assignmentId：404", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs("nonexistent", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  // 含 NUL 等控制字符的 id 在 PG 侧是 invalid byte sequence 的 500（#325），
  // repository 层按「不存在」挡下后应与上面走同一个 404；页面请求与
  // .data 请求走的是同一个 loader。
  it.each(controlChars)(
    "控制字符的 assignmentId（$label）：同样 404",
    async ({ value }) => {
      const { loader, commitLogin } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const caught = await catchThrown(() =>
        loader(assignmentLoaderArgs(value, { Cookie: cookie })),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    },
  );

  it("别的 Worker 的 Assignment：同样 404，响应不带该单内容", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs(assignment.id, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    // 404 是 data(null, ...)：整个抛出值序列化后都不该出现该单的内容。
    expect(JSON.stringify(caught)).not.toContain("Garden tidy-up");
    expect(JSON.stringify(caught)).not.toContain("Mow the lawn");
  });
});