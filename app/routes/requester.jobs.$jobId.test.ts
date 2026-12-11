// /requester/jobs/:jobId 的 loader / action 契约（#143 loader 门禁 + #239
// 验收）：未登录 302 到 /login、Worker 403（布局 loader 与页面 loader 并行
// 跑，本页 loader 自己挡）；本人的单正常返回（Service Fee 取账本 FEE
// 金额），别人的单与不存在的 id 走同一个 404，响应里不带该单的任何内容。
// #239：待验收（evidenceSubmitted）时 loader 下发验收数据（照片 src、
// 定位、完工说明、Worker 应付）；accept action 成功 → accepted，状态不对
// → 409（不回显 Core 的英文 message），别人的单 / 不存在的 id → 404，
// 跨站 POST → 403 且不动状态。repository.server / marketplace.server 都
// 换成内存 fake，夹具复用 app/test/worker-routes.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Marketplace } from "../core/marketplace";
import type { InMemoryRepository } from "../core/fakes";
import type { Route } from "./+types/requester.jobs.$jobId";
import { controlChars } from "../test/malicious-inputs";
import {
  catchThrown,
  resetWorkerRouteState,
  seedOpenJob,
  seedWorkerRouteUsers,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

async function loadRoutes() {
  vi.resetModules();
  const requesterJobDetail = await import("./requester.jobs.$jobId");
  const { commitLogin } = await import("../auth/session.server");
  const { getServerMarketplace } = await import("../core/marketplace.server");
  return { requesterJobDetail, commitLogin, marketplace: getServerMarketplace() };
}

function getDetailLoaderArgs(
  jobId: string,
  headers: Record<string, string> = {},
): Route.LoaderArgs {
  return {
    request: new Request(`http://x/requester/jobs/${jobId}`, { headers }),
    params: { jobId },
    context: {},
  } as Route.LoaderArgs;
}

beforeEach(() => {
  resetWorkerRouteState();
});

/** requester-1 的测试单 + 一条 FEE 账本条目；返回建好的 Job。 */
async function seedMyJob(repo: InMemoryRepository) {
  await repo.createUser({
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
  });
  const mine = await repo.saveJob({
    requesterId: "requester-1",
    title: "Garden tidy-up",
    description: { text: "Mow the lawn", lang: "en" },
    price: 12000,
    timeWindow: {
      start: new Date("2027-01-08T20:00:00Z"),
      end: new Date("2027-01-08T22:00:00Z"),
    },
    status: "open",
    publishedAt: new Date("2027-01-01T00:00:00Z"),
  });
  // 发布时收的 Service Fee：900 分进 FEE 账户（ADR 0004 价格透明）。
  await repo.appendLedgerEntry({
    at: new Date("2027-01-01T00:00:00Z"),
    from: "REQUESTER:requester-1",
    to: "FEE",
    amount: 900,
    jobId: mine.id,
    memo: "Service fee on publish",
  });
  return mine;
}

/** 签到定位（#165 原生字段，normalizeGeoFix 校验；FakeClock 是 2027-01-10T08:00Z）。 */
const CHECK_IN_LOCATION = {
  lat: -36.8485,
  lng: 174.7633,
  accuracyM: 25,
  capturedAt: new Date("2027-01-10T07:00:00Z"),
};

/** 完工凭证定位（晚于签到、早于服务端时钟）。 */
const EVIDENCE_LOCATION = {
  lat: -36.8491,
  lng: 174.764,
  accuracyM: 30,
  capturedAt: new Date("2027-01-10T07:30:00Z"),
};

/**
 * requester-1 的单推进到待验收（#239）：worker-1 抢单、签到（带定位）、
 * 提交完工凭证（两张照片 + 说明 + 定位）。推进写法同
 * worker.assignments.$assignmentId.test.ts 的 seedAcceptedAssignment。
 */
async function seedEvidenceSubmitted(marketplace: Marketplace) {
  await seedWorkerRouteUsers(workerRouteState.repo!);
  const job = await seedOpenJob(workerRouteState.repo!);
  const grabbed = await marketplace.grab("worker-1", job.id);
  await marketplace.checkIn("worker-1", grabbed.id, {
    beforePhoto: new Uint8Array([1]),
    location: CHECK_IN_LOCATION,
  });
  const assignment = await marketplace.submitCompletionEvidence(
    "worker-1",
    grabbed.id,
    {
      photos: [new Uint8Array([2]), new Uint8Array([3])],
      note: { text: "All done.", lang: "en" },
      location: EVIDENCE_LOCATION,
    },
  );
  return { job, assignment };
}

/** action 的参数（POST 本路由；默认同站 Origin，写法同 worker 端）。 */
function acceptActionArgs(
  jobId: string,
  headers: Record<string, string> = {},
): Route.ActionArgs {
  return {
    request: new Request(`http://x/requester/jobs/${jobId}`, {
      method: "post",
      headers: { Origin: "http://x", ...headers },
    }),
    params: { jobId },
    context: {},
  } as Route.ActionArgs;
}

/** 直读仓库里 Assignment 的状态（不经过被测路由）。 */
async function assignmentStatus(assignmentId: string): Promise<string> {
  const found = await workerRouteState.repo!.getAssignment(assignmentId);
  expect(found).toBeDefined();
  return found!.status;
}

describe("/requester/jobs/:jobId loader：角色门禁", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { requesterJobDetail } = await loadRoutes();

    const caught = await catchThrown(() =>
      requesterJobDetail.loader(getDetailLoaderArgs("job-1")),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/requester/jobs/job-1"),
    );
  });

  it("Worker 登录：403", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await workerRouteState.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.loader(getDetailLoaderArgs("job-1", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });
});

describe("/requester/jobs/:jobId loader：本人的单", () => {
  it("正常返回：标题、描述、状态、格式化时间窗口、Job 价格与账本 FEE 的 Service Fee", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const mine = await seedMyJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(mine.id, { Cookie: cookie }),
    )) as {
      title: string;
      description: { text: string; lang: string };
      status: string;
      timeWindowText: string;
      jobPriceCents: number;
      serviceFeeCents: number;
    };

    expect(data.title).toBe("Garden tidy-up");
    expect(data.description).toEqual({ text: "Mow the lawn", lang: "en" });
    expect(data.status).toBe("open");
    // 新西兰本地时间（Pacific/Auckland，1 月是 NZDT +13）：9 Jan 2027 9:00–11:00。
    expect(data.timeWindowText).toBe("9 Jan 2027, 9:00 am – 11:00 am");
    expect(data.jobPriceCents).toBe(12000);
    expect(data.serviceFeeCents).toBe(900);
  });

  it("状态取 Assignment 的 status（有 Assignment 时优先于 Job.status）", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    const mine = await seedMyJob(workerRouteState.repo!);
    await workerRouteState.repo!.claimJob(
      mine.id,
      "worker-9",
      new Date("2027-01-02T00:00:00Z"),
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = (await requesterJobDetail.loader(
      getDetailLoaderArgs(mine.id, { Cookie: cookie }),
    )) as { status: string };

    expect(data.status).toBe("grabbed");
  });
});

describe("/requester/jobs/:jobId loader：404", () => {
  it("别人的单：404，抛出的值里不含该单标题", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await workerRouteState.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await workerRouteState.repo!.saveJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs(theirs.id, { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    // 404 是 data(null, ...)：整个抛出值序列化后都不该出现该单的内容。
    expect(JSON.stringify(caught)).not.toContain("Someone else's job");
    expect(JSON.stringify(caught)).not.toContain("Not yours");
  });

  it("不存在的 jobId：同样 404（jobs.id 是 text，任意字符串只是查不到）", async () => {
    const { requesterJobDetail, commitLogin } = await loadRoutes();
    await seedMyJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.loader(
        getDetailLoaderArgs("nonexistent", { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  // 含 NUL 等控制字符的 id 在 PG 侧是 invalid byte sequence 的 500（#325），
  // repository 层按「不存在」挡下后应与上面走同一个 404；页面请求与
  // .data 请求走的是同一个 loader。
  it.each(controlChars)(
    "控制字符的 jobId（$label）：同样 404",
    async ({ value }) => {
      const { requesterJobDetail, commitLogin } = await loadRoutes();
      await seedMyJob(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const caught = await catchThrown(() =>
        requesterJobDetail.loader(
          getDetailLoaderArgs(value, { Cookie: cookie }),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    },
  );
});

/** loader 下发的验收数据形状（#239；GeoFix 的 capturedAt 已转 ISO 字符串）。 */
type AcceptanceData = {
  beforePhotoSrcs: string[];
  checkInLocation:
    | { lat: number; lng: number; accuracyM: number; capturedAt: string }
    | null;
  evidencePhotoSrcs: string[];
  noteText: string;
  evidenceLocation:
    | { lat: number; lng: number; accuracyM: number; capturedAt: string }
    | null;
  payableCents: number;
};

describe("/requester/jobs/:jobId loader：待验收数据（#239）", () => {
  it("evidenceSubmitted：下发照片 src、定位（ISO 字符串）、完工说明与 Worker 应付", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { acceptance: AcceptanceData | null };

    expect(result.acceptance).not.toBeNull();
    const acceptance = result.acceptance!;
    // Check-in 照片两列合并（#407）：checkIn 只写旧列时就是那 1 张。
    expect(acceptance.beforePhotoSrcs).toEqual([
      `/photos/${assignment.beforePhotoRef}`,
    ]);
    // 定位要过 JSON 序列化：capturedAt 是 ISO 字符串，不是 Date。
    expect(acceptance.checkInLocation).toEqual({
      ...CHECK_IN_LOCATION,
      capturedAt: "2027-01-10T07:00:00.000Z",
    });
    expect(acceptance.evidencePhotoSrcs).toEqual(
      assignment.evidence!.photoRefs.map((ref) => `/photos/${ref}`),
    );
    expect(acceptance.noteText).toBe("All done.");
    expect(acceptance.evidenceLocation).toEqual({
      ...EVIDENCE_LOCATION,
      capturedAt: "2027-01-10T07:30:00.000Z",
    });
    expect(acceptance.payableCents).toBe(12000);
  });

  it("Check-in 照片合并读取（#407）：新列 2 张时 beforePhotoSrcs 有 2 项", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    // 写入命令在后续票接入，先直接写新列、清掉旧列（#20 决定 3-B）。
    await workerRouteState.repo!.transitionAssignment(
      {
        ...assignment,
        beforePhotoRef: undefined,
        beforePhotoRefs: ["before-multi-1", "before-multi-2"],
      },
      { status: "evidenceSubmitted", rejections: assignment.rejections.length, variations: 0, variationPending: false },
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { acceptance: AcceptanceData | null };

    expect(result.acceptance).not.toBeNull();
    expect(result.acceptance!.beforePhotoSrcs).toEqual([
      "/photos/before-multi-1",
      "/photos/before-multi-2",
    ]);
  });

  it("带已批准 Variation 时 payableCents 计入（Job 价格 + 已批准金额）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    // 审批 Variation 的流程在后续票（#18 拆票），直接写进仓库模拟已批准
    //（写法同 marketplace.test.ts「带已批准 Variation 时 Acceptance 记账」）。
    const NOW = new Date("2026-12-08T08:00:00.000Z");
    await workerRouteState.repo!.transitionAssignment(
      {
        ...assignment,
        variations: [
          {
            amount: 2500,
            status: "approved",
            note: { text: "Stairs", lang: "en" },
            proposedAt: NOW,
            respondedAt: NOW,
          },
          {
            amount: 999,
            status: "pending",
            note: { text: "Second mover", lang: "en" },
            proposedAt: NOW,
          },
        ],
      },
      {
        status: "evidenceSubmitted",
        rejections: assignment.rejections.length,
        variations: 0,
        variationPending: false,
      },
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { acceptance: AcceptanceData | null };

    expect(result.acceptance!.payableCents).toBe(14500);
  });

  it("非待验收（grabbed）：acceptance 为 null", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", job.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await requesterJobDetail.loader(
      getDetailLoaderArgs(job.id, { Cookie: cookie }),
    )) as { acceptance: AcceptanceData | null };

    expect(result.acceptance).toBeNull();
  });
});

describe("/requester/jobs/:jobId action：确认验收（#239）", () => {
  it("确认后 302 回本页，Assignment 推进到 accepted，账本记 Acceptance", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await requesterJobDetail.action(
      acceptActionArgs(job.id, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
    expect(await assignmentStatus(assignment.id)).toBe("accepted");
    // accept 只记一笔 SECURED→PAYABLE（ADR 0004，不扣 Retention）。
    const acceptance = (await workerRouteState.repo!.listLedgerEntries()).filter(
      (entry) => entry.memo === "Acceptance",
    );
    expect(acceptance).toHaveLength(1);
    expect(acceptance[0]).toMatchObject({
      from: `SECURED:${job.id}`,
      to: "PAYABLE:worker-1",
      amount: 12000,
    });
  });

  it("重复验收：返回 409（conflict），不回显 Core 的英文 message", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    await requesterJobDetail.action(
      acceptActionArgs(job.id, { Cookie: cookie }),
    );

    const result = (await requesterJobDetail.action(
      acceptActionArgs(job.id, { Cookie: cookie }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    expect(JSON.stringify(result)).not.toContain("cannot");
    expect(await assignmentStatus(assignment.id)).toBe("accepted");
  });

  it("别人的单：抛出 404（与 loader 同一个门）", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedEvidenceSubmitted(marketplace);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await workerRouteState.repo!.saveJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        acceptActionArgs(theirs.id, { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(JSON.stringify(caught)).not.toContain("Someone else's job");
  });

  it("不存在的 jobId：同样抛出 404", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        acceptActionArgs("nonexistent", { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  it("跨站 POST（外站 Origin）：抛出 403，状态不推进", async () => {
    const { requesterJobDetail, commitLogin, marketplace } = await loadRoutes();
    const { job, assignment } = await seedEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 403 是 throw 给 ErrorBoundary 的（#226），不是 return。
    const caught = await catchThrown(() =>
      requesterJobDetail.action(
        acceptActionArgs(job.id, {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await assignmentStatus(assignment.id)).toBe("evidenceSubmitted");
    // 失败路径无副作用：没记账。
    expect(
      (await workerRouteState.repo!.listLedgerEntries()).filter(
        (entry) => entry.memo === "Acceptance",
      ),
    ).toEqual([]);
  });
});
