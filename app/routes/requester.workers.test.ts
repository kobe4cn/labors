// /requester/workers 的 loader / 页面契约（#2260，#1479 拆 2/4）：
// 1. 门禁（页面与 .data 请求）：未登录 302 到 /login；Worker、Operator
//    （finance / general）都是 403。
// 2. 名单：每个标记一行（类型、标记时间、最近那张 Job 的标题链到
//    /requester/jobs/<jobId>），新标的在前；查不到 Job 的标记照样一行，
//    标题处显示「没有可显示的 Job」、不带链接；没有标记时显示空状态。
//    loader 数据里不出现 workerId（ADR 0013、#739）。
// 3. 查库次数固定：1 条与 5 条标记时，listRequesterMarks 与
//    listLatestJobsForWorkers 都只调一次。
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  catchThrown,
  resetWorkerRouteState,
  seedOpenJob,
  seedWorkerRouteUsers,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";
import type { Route } from "./+types/requester.workers";

import { commitLogin } from "../auth/session.server";
import * as route from "./requester.workers";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

beforeEach(() => {
  resetWorkerRouteState();
});

afterEach(() => {
  vi.useRealTimers();
});

function loaderArgs(
  headers: Record<string, string> = {},
  options: { dataRequest?: boolean } = {},
): Route.LoaderArgs {
  const suffix = options.dataRequest ? ".data" : "";
  return {
    request: new Request(`http://x/requester/workers${suffix}`, { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

async function seedActors() {
  const repo = workerRouteState.repo!;
  await seedWorkerRouteUsers(repo);
  await repo.createUser({
    id: "operator-2",
    phone: "+64210000005",
    role: "operator",
    operatorPermission: "general",
  });
}

async function requesterCookie(): Promise<string> {
  return commitLogin(new Request("http://x/"), "requester-1");
}

/** requester-1 的一张 Job 被 workerId 接下（仓库层 claim，不走 Grab 校验）。 */
async function seedJobDoneBy(
  workerId: string,
  slot: number,
  title: string,
): Promise<string> {
  const repo = workerRouteState.repo!;
  const job = await seedOpenJob(repo, undefined, {
    slot,
    content: { title, text: "Mow the lawn", lang: "en" },
  });
  const claimed = await repo.claimJob(
    job.id,
    workerId,
    new Date("2027-01-10T09:00:00Z"),
  );
  if (claimed === undefined) {
    throw new Error(`claimJob(${job.id}, ${workerId}) 意外返回 undefined`);
  }
  return job.id;
}

/** 在指定时刻给 requester-1 设一条标记（仓库用 new Date() 记 createdAt）。 */
async function markAt(
  workerId: string,
  kind: "favorite" | "block",
  at: string,
): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(at));
  try {
    await workerRouteState.repo!.setRequesterMark("requester-1", workerId, kind);
  } finally {
    vi.useRealTimers();
  }
}

type LoaderData = Awaited<ReturnType<typeof route.loader>>;

function renderPage(hydration: LoaderData): string {
  const Stub = createRoutesStub([
    {
      id: "page",
      path: "/requester/workers",
      Component: route.default as ComponentType,
    },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: ["/requester/workers"],
      hydrationData: { loaderData: { page: hydration } },
    }),
  );
}

/** 单元格：去掉标签后的文字与其中的链接（href、文字）。 */
type Cell = { text: string; links: { href: string; text: string }[] };

function textOf(fragment: string): string {
  return fragment.replace(/<[^>]+>/g, "").trim();
}

/** 渲染结果里 tbody 的各行（vitest 没有 DOM，按标记切 <tr> / <td>）。 */
function bodyRows(html: string): Cell[][] {
  const tbody = /<tbody[^>]*>([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? "";
  return [...tbody.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].map((tr) =>
    [...tr[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((td) => ({
      text: textOf(td[1]),
      links: [...td[1].matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(
        (a) => ({
          href: /href="([^"]*)"/.exec(a[1])?.[1] ?? "",
          text: textOf(a[2]),
        }),
      ),
    })),
  );
}

describe("/requester/workers loader：门禁", () => {
  it.each([
    { label: "页面请求", dataRequest: false },
    { label: ".data 请求", dataRequest: true },
  ])(
    "未登录（$label）：302 到 /login，Location 带回跳地址",
    async ({ dataRequest }) => {
      await seedActors();

      const caught = await catchThrown(() =>
        route.loader(loaderArgs({}, { dataRequest })),
      );

      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(/^\/login/);
      expect(response.headers.get("Location")).toContain(
        encodeURIComponent("/requester/workers"),
      );
    },
  );

  it.each([
    { label: "Worker", userId: "worker-1" },
    { label: "Operator（finance）", userId: "operator-1" },
    { label: "Operator（general）", userId: "operator-2" },
  ])("$label：页面请求与 .data 请求都是 403", async ({ userId }) => {
    await seedActors();
    const cookie = await commitLogin(new Request("http://x/"), userId);

    for (const dataRequest of [false, true]) {
      const caught = await catchThrown(() =>
        route.loader(loaderArgs({ Cookie: cookie }, { dataRequest })),
      );

      expect(
        (caught as { init?: ResponseInit }).init?.status,
        `${userId} dataRequest=${String(dataRequest)}`,
      ).toBe(403);
    }
  });
});

describe("/requester/workers：名单", () => {
  it("每个标记一行：类型、标记时间、最近 Job 标题链到详情页；新标的在前；查不到 Job 的显示「没有可显示的 Job」", async () => {
    await seedActors();
    const jobId = await seedJobDoneBy("worker-1", 0, "Fence repair");
    // worker-1 先标（Favorite），worker-2 后标（Block）且没给 requester-1
    // 做过 Job：按 createdAt 倒序时 worker-2 在前（与 workerId 升序相反）。
    await markAt("worker-1", "favorite", "2027-01-12T01:00:00Z");
    await markAt("worker-2", "block", "2027-01-13T02:30:00Z");
    const cookie = await requesterCookie();

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(data.rows).toEqual([
      { kind: "block", markedAt: expect.any(String) },
      {
        kind: "favorite",
        markedAt: expect.any(String),
        jobId,
        title: "Fence repair",
      },
    ]);

    const rows = bodyRows(renderPage(data));
    expect(rows).toHaveLength(2);
    // 第一行：Block，查不到 Job，标题格是固定文案、不带链接。
    expect(rows[0].map((cell) => cell.text)).toEqual([
      "Block",
      data.rows[0].markedAt,
      "No job to show",
    ]);
    expect(rows[0][2].links).toEqual([]);
    // 第二行：Favorite，标题链到 /requester/jobs/<jobId>。
    expect(rows[1].map((cell) => cell.text)).toEqual([
      "Favorite",
      data.rows[1].markedAt,
      "Fence repair",
    ]);
    expect(rows[1][2].links).toEqual([
      { href: `/requester/jobs/${jobId}`, text: "Fence repair" },
    ]);
  });

  it("标记时间按界面语言在服务端格式化（NZ 时区）", async () => {
    await seedActors();
    await markAt("worker-1", "favorite", "2027-01-12T01:00:00Z");
    const cookie = await requesterCookie();

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(data.rows).toHaveLength(1);
    // 2027-01-12T01:00Z 是新西兰 NZDT 12 Jan 2:00 pm。
    expect(data.rows[0].markedAt).toMatch(/12 Jan 2027/);
    expect(data.rows[0].markedAt).toMatch(/2:00\s?pm/i);
  });

  it("loader 数据（页面与 .data）不含 workerId、姓名和电话", async () => {
    await seedActors();
    await seedJobDoneBy("worker-1", 0, "Fence repair");
    await markAt("worker-1", "favorite", "2027-01-12T01:00:00Z");
    await markAt("worker-2", "block", "2027-01-13T01:00:00Z");
    const cookie = await requesterCookie();
    const worker1 = await workerRouteState.repo!.getUser("worker-1");
    const worker2 = await workerRouteState.repo!.getUser("worker-2");

    for (const dataRequest of [false, true]) {
      const data = await route.loader(
        loaderArgs({ Cookie: cookie }, { dataRequest }),
      );
      // 先确认两行都在，否则下面的否定断言会空过。
      expect(data.rows).toHaveLength(2);
      const json = JSON.stringify(data);
      for (const forbidden of [
        "worker-1",
        "worker-2",
        "workerId",
        worker1!.phone,
        worker2!.phone,
      ]) {
        expect(json).not.toContain(forbidden);
      }
      for (const row of data.rows) {
        expect(Object.keys(row).sort()).toEqual(
          expect.arrayContaining(["kind", "markedAt"]),
        );
        for (const key of Object.keys(row)) {
          expect(["kind", "markedAt", "jobId", "title"]).toContain(key);
        }
      }
    }
  });

  it("没有标记时显示空状态文案，没有表格", async () => {
    await seedActors();
    const cookie = await requesterCookie();

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(data.rows).toEqual([]);
    const html = renderPage(data);
    expect(html).not.toContain("<table");
    const paragraphs = [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)].map(
      (p) => textOf(p[1]),
    );
    expect(
      paragraphs.filter((text) => text === "You have not marked any workers yet."),
    ).toHaveLength(1);
  });

  it("中文界面：类型与「没有可显示的工单」用中文", async () => {
    await seedActors();
    await markAt("worker-2", "block", "2027-01-13T01:00:00Z");
    await workerRouteState.repo!.updateUserLang("requester-1", "zh-CN");
    const cookie = await requesterCookie();

    const data = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(data.lang).toBe("zh-CN");
    const rows = bodyRows(renderPage(data));

    expect(rows).toHaveLength(1);
    expect(rows[0][0].text).toBe("拉黑");
    expect(rows[0][2].text).toBe("没有可显示的工单");
    expect(rows[0][2].links).toEqual([]);
  });
});

describe("/requester/workers：名单行的 React key", () => {
  it("有 jobId 的行返回该 jobId；没有 jobId 的行返回带 i- 前缀的下标", () => {
    expect(
      route.workerMarkRowKey(
        {
          kind: "favorite",
          markedAt: "12 Jan 2027",
          jobId: "job-1",
          title: "Fence repair",
        },
        0,
      ),
    ).toBe("job-1");
    expect(
      route.workerMarkRowKey({ kind: "block", markedAt: "13 Jan 2027" }, 2),
    ).toBe("i-2");
  });

  it("同一组混合行的 key 两两不同：下标 key 与 jobId 不会撞在一起", () => {
    const rows = [
      { kind: "block", markedAt: "a" },
      { kind: "favorite", markedAt: "b", jobId: "job-x", title: "X" },
      { kind: "block", markedAt: "c" },
      { kind: "favorite", markedAt: "d", jobId: "job-y", title: "Y" },
    ] as const;

    const keys = rows.map((row, index) => route.workerMarkRowKey(row, index));

    expect(keys).toEqual(["i-0", "job-x", "i-2", "job-y"]);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("/requester/workers：查库次数固定", () => {
  it("1 条与 5 条标记时，listRequesterMarks 与 listLatestJobsForWorkers 都只调一次", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    const cookie = await requesterCookie();
    await seedJobDoneBy("worker-1", 0, "Fence repair");
    await repo.setRequesterMark("requester-1", "worker-1", "favorite");

    for (const total of [1, 5]) {
      for (let i = (await repo.listRequesterMarks("requester-1")).length; i < total; i++) {
        const id = `worker-extra-${i}`;
        await repo.createUser({
          id,
          phone: `+6421000010${i}`,
          role: "worker",
        });
        await repo.setRequesterMark("requester-1", id, "block");
        await seedJobDoneBy(id, i + 1, `Extra job ${i}`);
      }

      const spies = ["listRequesterMarks", "listLatestJobsForWorkers"].map(
        (name) =>
          vi.spyOn(repo as unknown as Record<string, () => unknown>, name),
      );
      try {
        const data = await route.loader(loaderArgs({ Cookie: cookie }));
        expect(data.rows).toHaveLength(total);
        for (const spy of spies) {
          expect(spy).toHaveBeenCalledTimes(1);
        }
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    }
  });
});
