// /requester/jobs/:jobId 的 loader 契约（#143）：未登录 302 到 /login、
// Worker 403（布局 loader 与页面 loader 并行跑，本页 loader 自己挡）；
// 本人的单正常返回（Service Fee 取账本 FEE 金额），别人的单与不存在的
// id 走同一个 404，响应里不带该单的任何内容。repository.server 换成内存
// fake，写法同 app/routes/requester.jobs.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/requester.jobs.$jobId";
import { InMemoryRepository } from "../core/fakes";
import { controlChars } from "../test/malicious-inputs";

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
  const requesterJobDetail = await import("./requester.jobs.$jobId");
  const { commitLogin } = await import("../auth/session.server");
  return { requesterJobDetail, commitLogin };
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

/** 把 loader 抛出的重定向 / 403 / 404 捕下来，返回抛出的值。 */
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
    await state.repo!.createUser({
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
    const mine = await seedMyJob(state.repo!);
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
    const mine = await seedMyJob(state.repo!);
    await state.repo!.claimJob(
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
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await state.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const theirs = await state.repo!.saveJob({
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
    await seedMyJob(state.repo!);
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
      await seedMyJob(state.repo!);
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
