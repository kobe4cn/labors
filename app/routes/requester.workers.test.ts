// /requester/workers 的 loader / 页面契约（#2260，#1479 拆 2/4）：
// 1. 门禁（页面与 .data 请求）：未登录 302 到 /login；Worker、Operator
//    （finance / general）都是 403。
// 2. 名单：每个标记一行（类型、标记时间、最近那张 Job 的标题链到
//    /requester/jobs/<jobId>），新标的在前；查不到 Job 的标记照样一行，
//    标题处显示「没有可显示的 Job」、不带链接；没有标记时显示空状态。
//    最近那张也算本人发布的 Organization Job（requesterId 是本人所属的
//    Organization 且 publishedBy 是本人，#2263）；别的 Member 发布的、
//    本人已被移出的都不算。loader 数据里不出现 workerId（ADR 0013、
//    #739）。
// 3. 查库次数固定：1 条与 5 条标记时，listRequesterMarks、
//    listOrganizationsForUser 与 listLatestJobsForWorkers 都只调一次。
// 4. 撤销 action（#2307，#2261 拆 3b）：表单只带 jobId，服务端按这张 Job
//    在用的 Assignment 找 Worker 再撤销（夹带的 workerId 被忽略）；非法 /
//    别人的 / 本人无权撤销的 Organization 名下的 jobId（其他 Member
//    发布、已被移出，#2263）404，没有在用的 Assignment 409，页面过期
//    （接单的人没被标记或最近 Job 已不是这张）409，均不改标记；跨站
//    POST 与非 Requester 角色 403。
// 5. 拉黑 action（#3311）：表单带 intent=block（同样只带 jobId）时把这位
//    Worker 的标记覆盖为 block；当前标记不是 favorite（已是拉黑）409；
//    intent 出现但不是 "block" 400（缺省才算撤销，不误删标记）。
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  catchThrown,
  resetWorkerRouteState,
  seedOpenJob,
  seedOrganization,
  seedWorkerRouteUsers,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";
import type { Route } from "./+types/requester.workers";

import { commitLogin } from "../auth/session.server";
import { commandsFor } from "../auth/commands";
import {
  getServerMarketplace,
  getServerOrganizations,
} from "../core/marketplace.server";
import {
  allMaliciousStrings,
  emptyAndLong,
  nonStrings,
} from "../test/malicious-inputs";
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

/** 企业单夹具（#3708）：requester-1 发布、worker-1 已接单的 Org Job；
 * roleOfRequester1 = "member" 时另建 requester-3 当 admin，再把
 * requester-1 降成普通 Member（移出后按 member 重新加入）。另建
 * requester-2 当普通 Member，供「别人做的企业标记」用。 */
async function seedOrgJobForMarks(
  roleOfRequester1: "admin" | "member",
): Promise<{ orgId: string; jobId: string }> {
  const repo = workerRouteState.repo!;
  const org = await seedOrganization(repo);
  for (const [id, phone] of [
    ["requester-2", "+64210000006"],
    ["requester-3", "+64210000007"],
  ] as const) {
    await repo.createUser({ id, phone, role: "requester" });
  }
  await repo.addOrganizationMember({
    orgId: org.id,
    userId: "requester-3",
    role: "admin",
  });
  await repo.addOrganizationMember({
    orgId: org.id,
    userId: "requester-2",
    role: "member",
  });
  if (roleOfRequester1 === "member") {
    expect(await repo.removeOrganizationMember(org.id, "requester-1")).toBe(
      "removed",
    );
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "requester-1",
      role: "member",
    });
  }
  const orgJob = await seedOpenJob(repo, undefined, {
    requesterId: org.id,
    publishedBy: "requester-1",
  });
  await repo.claimJob(orgJob.id, "worker-1", new Date("2027-01-10T09:00:00Z"));
  return { orgId: org.id, jobId: orgJob.id };
}

/** 在指定时刻设一条标记（仓库用 new Date() 记 createdAt）：默认是
 * requester-1 的个人标记；企业标记传 ownerId = orgId 与标记人（#3708）。 */
async function markAt(
  workerId: string,
  kind: "favorite" | "block",
  at: string,
  ownerId = "requester-1",
  markedBy?: string,
): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(at));
  try {
    await workerRouteState.repo!.setRequesterMark(
      ownerId,
      workerId,
      kind,
      markedBy,
    );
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
      "",
    ]);
    expect(rows[0][2].links).toEqual([]);
    // 第二行：Favorite，标题链到 /requester/jobs/<jobId>；操作格有
    // Remove + Block 两个按钮（#3311 收藏行可拉黑）。
    expect(rows[1].map((cell) => cell.text)).toEqual([
      "Favorite",
      data.rows[1].markedAt,
      "Fence repair",
      "RemoveBlock",
    ]);
    expect(rows[1][2].links).toEqual([
      { href: `/requester/jobs/${jobId}`, text: "Fence repair" },
    ]);
  });

  // #2263：本人发布的 Organization Job（requesterId 是本人所属的
  // Organization、publishedBy 是本人）也算最近那张，和个人 Job 一样
  // 显示标题、链接与撤销按钮。#3708 起这张单上的标记记在企业名下
  // （owner = orgId、marked_by = 本人），名单页读的是这条企业标记。
  it("本人发布的 Organization Job：这一行显示该 Job 标题、链到详情页并带撤销按钮（#2263）", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    const org = await seedOrganization(repo);
    const orgJob = await seedOpenJob(repo, undefined, {
      requesterId: org.id,
      publishedBy: "requester-1",
    });
    await repo.claimJob(orgJob.id, "worker-1", new Date("2027-01-10T09:00:00Z"));
    await markAt(
      "worker-1",
      "favorite",
      "2027-01-12T01:00:00Z",
      org.id,
      "requester-1",
    );
    const cookie = await requesterCookie();

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(data.rows).toEqual([
      {
        kind: "favorite",
        markedAt: expect.any(String),
        jobId: orgJob.id,
        title: "Garden tidy-up",
      },
    ]);
    const rows = bodyRows(renderPage(data));
    expect(rows).toHaveLength(1);
    expect(rows[0][2].links).toEqual([
      { href: `/requester/jobs/${orgJob.id}`, text: "Garden tidy-up" },
    ]);
    // 收藏行的操作格：Remove + Block（#3311）。
    expect(rows[0][3].text).toBe("RemoveBlock");
  });

  it("Organization 名下但其他 Member 发布的 Job：显示「没有可显示的 Job」、没有撤销按钮（#2263）", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    await repo.createUser({
      id: "requester-2",
      phone: "+64210000006",
      role: "requester",
    });
    const org = await seedOrganization(repo);
    const orgJob = await seedOpenJob(repo, undefined, {
      requesterId: org.id,
      publishedBy: "requester-2",
    });
    await repo.claimJob(orgJob.id, "worker-1", new Date("2027-01-10T09:00:00Z"));
    await markAt("worker-1", "favorite", "2027-01-12T01:00:00Z");
    const cookie = await requesterCookie();

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(data.rows).toEqual([{ kind: "favorite", markedAt: expect.any(String) }]);
    const rows = bodyRows(renderPage(data));
    expect(rows).toHaveLength(1);
    expect(rows[0][2].text).toBe("No job to show");
    expect(rows[0][2].links).toEqual([]);
    expect(rows[0][3].text).toBe("");
  });

  it("被移出 Organization 后：这条企业标记的行不再显示（标记在企业名下保留）；重新加入后恢复（#2263，#3708）", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    const org = await seedOrganization(repo);
    // requester-1 是 seedOrganization 里的唯一 admin：先加第二个 admin，
    // 否则 removeOrganizationMember 按 lastAdmin 拒绝。
    await repo.createUser({
      id: "requester-3",
      phone: "+64210000007",
      role: "requester",
    });
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "requester-3",
      role: "admin",
    });
    const orgJob = await seedOpenJob(repo, undefined, {
      requesterId: org.id,
      publishedBy: "requester-1",
    });
    await repo.claimJob(orgJob.id, "worker-1", new Date("2027-01-10T09:00:00Z"));
    await markAt(
      "worker-1",
      "favorite",
      "2027-01-12T01:00:00Z",
      org.id,
      "requester-1",
    );
    const cookie = await requesterCookie();
    // 前提：还是成员时这一行显示该 Org Job。
    const before = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(before.rows).toEqual([
      {
        kind: "favorite",
        markedAt: expect.any(String),
        jobId: orgJob.id,
        title: "Garden tidy-up",
      },
    ]);

    expect(await repo.removeOrganizationMember(org.id, "requester-1")).toBe(
      "removed",
    );
    const after = await route.loader(loaderArgs({ Cookie: cookie }));

    // #3708 起这条标记归企业（owner = orgId），不再是 requester-1 的个人
    // 标记：被移出后企业标记随成员关系一起看不到（ADR 0007），名单页
    // 没有这一行；标记本身在企业名下保留。
    expect(after.rows).toEqual([]);
    expect(bodyRows(renderPage(after))).toHaveLength(0);
    expect(await marksSnapshot(org.id)).toEqual({ "worker-1": "favorite" });
    expect(await marksSnapshot()).toEqual({});

    // 重新加入后恢复显示（本票 Decisions 第 2 条）：标记一直保留，
    // 成员关系现查，不需要重新打标记。
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "requester-1",
      role: "member",
    });
    const rejoined = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(rejoined.rows).toEqual([
      {
        kind: "favorite",
        markedAt: expect.any(String),
        jobId: orgJob.id,
        title: "Garden tidy-up",
      },
    ]);
  });

  // #3708 回归（e2e #2263 用例）：工单页以企业名义打的标记（命令层
  // markWorker + onBehalfOf，owner = orgId、marked_by = 本人）要出现在
  // 名单页、带该 Job 与撤销按钮——之前名单页只读个人标记，这一行丢了。
  it("本人在自己发布的企业单上以企业名义打的标记：名单页显示该 Job 并可撤销、拉黑（#3708 回归）", async () => {
    await seedActors();
    const { orgId, jobId } = await seedOrgJobForMarks("member");
    const user = await workerRouteState.repo!.getUser("requester-1");
    await commandsFor(
      user!,
      getServerMarketplace(),
      getServerOrganizations(),
    ).markWorker("worker-1", "favorite", { onBehalfOf: orgId });
    // 前提：标记在企业名下、个人名下没有。
    expect(await marksSnapshot(orgId)).toEqual({ "worker-1": "favorite" });
    expect(await marksSnapshot()).toEqual({});
    const cookie = await requesterCookie();

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(data.rows).toEqual([
      {
        kind: "favorite",
        markedAt: expect.any(String),
        jobId,
        title: "Garden tidy-up",
      },
    ]);
    const rows = bodyRows(renderPage(data));
    expect(rows).toHaveLength(1);
    expect(rows[0][3].text).toBe("RemoveBlock");
  });

  it("本人发布的企业单上别的 Member 做的企业标记：普通 Member 看得到这一行但没有撤销 / 拉黑，Org Admin 有（#3708）", async () => {
    await seedActors();
    const { orgId, jobId } = await seedOrgJobForMarks("member");
    await markAt(
      "worker-1",
      "favorite",
      "2027-01-12T01:00:00Z",
      orgId,
      "requester-2",
    );
    const cookie = await requesterCookie();

    const asMember = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(asMember.rows).toEqual([
      {
        kind: "favorite",
        markedAt: expect.any(String),
        jobId,
        title: "Garden tidy-up",
        readOnly: true,
      },
    ]);
    const memberRows = bodyRows(renderPage(asMember));
    expect(memberRows).toHaveLength(1);
    expect(memberRows[0][2].links).toEqual([
      { href: `/requester/jobs/${jobId}`, text: "Garden tidy-up" },
    ]);
    expect(memberRows[0][3].text).toBe("");
    // 手机卡片同样没有按钮。
    expect(renderPage(asMember)).not.toContain(">Remove</button>");

    // 升成 Org Admin（移出后按 admin 重新加入）：同一行带撤销与拉黑。
    const repo = workerRouteState.repo!;
    expect(await repo.removeOrganizationMember(orgId, "requester-1")).toBe(
      "removed",
    );
    await repo.addOrganizationMember({
      orgId,
      userId: "requester-1",
      role: "admin",
    });
    const asAdmin = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(asAdmin.rows).toEqual([
      {
        kind: "favorite",
        markedAt: expect.any(String),
        jobId,
        title: "Garden tidy-up",
      },
    ]);
    expect(bodyRows(renderPage(asAdmin))[0][3].text).toBe("RemoveBlock");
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

// h1 与 meta title（#2317，#2262 拆 4a）：与导航入口一致的用词。
// renderToStaticMarkup 会把 `&` 转义成 `&amp;`（写法照 dev.ui.test.tsx），
// h1 恰好一个（存在且唯一，#1101）。
describe("/requester/workers：h1 与 meta title（#2317）", () => {
  function h1s(html: string): string[] {
    return [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g)].map((m) =>
      textOf(m[1]),
    );
  }

  it("英文界面：h1 是「Favorites & blocks」", async () => {
    await seedActors();
    const cookie = await requesterCookie();
    const data = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(h1s(renderPage(data))).toEqual(["Favorites &amp; blocks"]);
  });

  it("中文界面：h1 是「收藏与拉黑」", async () => {
    await seedActors();
    await workerRouteState.repo!.updateUserLang("requester-1", "zh-CN");
    const cookie = await requesterCookie();
    const data = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(h1s(renderPage(data))).toEqual(["收藏与拉黑"]);
  });

  it("meta title：en「Favorites & blocks · Worko」，zh-CN「收藏与拉黑 · Worko」", () => {
    const metasOf = (lang: "en" | "zh-CN") =>
      route.meta({
        loaderData: { lang, rows: [] },
        matches: [],
      } as unknown as Route.MetaArgs);
    expect(metasOf("en")).toEqual([{ title: "Favorites & blocks · Worko" }]);
    expect(metasOf("zh-CN")).toEqual([{ title: "收藏与拉黑 · Worko" }]);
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
  it("1 条与 5 条标记时，listRequesterMarks、listOrganizationsForUser 与 listLatestJobsForWorkers 都只调一次", async () => {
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

      const spies = [
        "listRequesterMarks",
        "listOrganizationsForUser",
        "listLatestJobsForWorkers",
      ].map((name) =>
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

/** 撤销 action 的参数：urlencoded（或给定的 FormData）请求体，默认带同源
 * Origin；.data 请求把 URL 换成 /requester/workers.data。 */
function actionArgs(
  body: URLSearchParams | FormData,
  headers: Record<string, string> = {},
  options: { dataRequest?: boolean } = {},
): Route.ActionArgs {
  const suffix = options.dataRequest ? ".data" : "";
  return {
    request: new Request(`http://x/requester/workers${suffix}`, {
      method: "post",
      headers: { Origin: "http://x", ...headers },
      body,
    }),
    params: {},
    context: {},
  } as Route.ActionArgs;
}

/** requester-1 的全部标记（workerId → kind），断言「标记不变」用。 */
async function marksSnapshot(
  ownerId = "requester-1",
): Promise<Record<string, string>> {
  const marks = await workerRouteState.repo!.listRequesterMarks(ownerId);
  return Object.fromEntries(marks.map((mark) => [mark.workerId, mark.kind]));
}

/** worker-1 抢到 requester-1 的单后放弃、worker-2 重新 Grab（写法同
 * requester.jobs.$jobId.test.ts 的 seedAbandonedAndRegrabbed）。 */
async function seedAbandonedAndRegrabbed(): Promise<string> {
  const marketplace = getServerMarketplace();
  const job = await seedOpenJob(workerRouteState.repo!);
  const abandoned = await marketplace.grab("worker-1", job.id);
  await marketplace.abandon("worker-1", abandoned.id);
  await marketplace.grab("worker-2", job.id);
  return job.id;
}

function statusOf(result: unknown): number | undefined {
  if (result instanceof Response) {
    return result.status;
  }
  return (result as { init?: ResponseInit } | undefined)?.init?.status;
}

describe("/requester/workers action：按 jobId 撤销标记", () => {
  it("撤销某一行：这条标记被删除，302 回 /requester/workers，别的行不受影响", async () => {
    await seedActors();
    const job1 = await seedJobDoneBy("worker-1", 0, "Fence repair");
    const job2 = await seedJobDoneBy("worker-2", 1, "Gutter clean");
    await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
    await markAt("worker-2", "favorite", "2027-01-13T01:00:00Z");
    const cookie = await requesterCookie();

    const result = await route.action(
      actionArgs(new URLSearchParams({ jobId: job1 }), { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      "/requester/workers",
    );
    expect(await marksSnapshot()).toEqual({ "worker-2": "favorite" });
    const data = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(data.rows).toEqual([
      {
        kind: "favorite",
        markedAt: expect.any(String),
        jobId: job2,
        title: "Gutter clean",
      },
    ]);
  });

  it("夹带别的 Worker 的 workerId 被忽略：撤销的仍是这张 Job 的接单 Worker", async () => {
    await seedActors();
    const job1 = await seedJobDoneBy("worker-1", 0, "Fence repair");
    await seedJobDoneBy("worker-2", 1, "Gutter clean");
    await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
    await markAt("worker-2", "favorite", "2027-01-13T01:00:00Z");
    const cookie = await requesterCookie();

    const result = await route.action(
      actionArgs(new URLSearchParams({ jobId: job1, workerId: "worker-2" }), {
        Cookie: cookie,
      }),
    );

    expect(statusOf(result)).toBe(302);
    expect(await marksSnapshot()).toEqual({ "worker-2": "favorite" });
  });

  describe("非法 jobId：404，标记不变", () => {
    async function expect404(body: URLSearchParams | FormData) {
      await seedActors();
      await seedJobDoneBy("worker-1", 0, "Fence repair");
      await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
      const cookie = await requesterCookie();
      const before = await marksSnapshot();
      expect(before).toEqual({ "worker-1": "block" });

      const caught = await catchThrown(() =>
        route.action(actionArgs(body, { Cookie: cookie })),
      );

      expect(statusOf(caught)).toBe(404);
      expect(await marksSnapshot()).toEqual(before);
    }

    it.each(emptyAndLong)("空串与超长串：$label", async ({ value }) => {
      await expect404(new URLSearchParams({ jobId: value }));
    });

    it.each(nonStrings)("非字符串：$label", async ({ value }) => {
      // 表单字段只能是字符串或 File：数组按多个同名字段提交，null /
      // undefined 按缺字段，其余按浏览器的字符串化提交。
      const form = new FormData();
      if (Array.isArray(value)) {
        for (const item of value) {
          form.append("jobId", String(item));
        }
      } else if (value !== null && value !== undefined) {
        form.append("jobId", String(value));
      }
      await expect404(form);
    });

    it("jobId 以文件形式提交（File）", async () => {
      await seedActors();
      const jobId = await seedJobDoneBy("worker-1", 0, "Fence repair");
      await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
      const cookie = await requesterCookie();
      const form = new FormData();
      form.append("jobId", new File([jobId], jobId));

      const caught = await catchThrown(() =>
        route.action(actionArgs(form, { Cookie: cookie })),
      );

      expect(statusOf(caught)).toBe(404);
      expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
    });

    it("重复的 jobId 字段（两个都是本人这张合法的 Job）", async () => {
      await seedActors();
      const jobId = await seedJobDoneBy("worker-1", 0, "Fence repair");
      await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
      const cookie = await requesterCookie();
      const body = new URLSearchParams();
      body.append("jobId", jobId);
      body.append("jobId", jobId);

      const caught = await catchThrown(() =>
        route.action(actionArgs(body, { Cookie: cookie })),
      );

      expect(statusOf(caught)).toBe(404);
      expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
    });

    it("没有请求体、没有 content-type 的空 POST", async () => {
      await seedActors();
      await seedJobDoneBy("worker-1", 0, "Fence repair");
      await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
      const cookie = await requesterCookie();

      const caught = await catchThrown(() =>
        route.action({
          request: new Request("http://x/requester/workers", {
            method: "post",
            headers: { Origin: "http://x", Cookie: cookie },
          }),
          params: {},
          context: {},
        } as Route.ActionArgs),
      );

      expect(statusOf(caught)).toBe(404);
      expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
    });

    it("不存在的 jobId", async () => {
      await expect404(new URLSearchParams({ jobId: "job-does-not-exist" }));
    });

    it("别的 Requester 的 Job（接单的 Worker 正被本人标记）", async () => {
      await seedActors();
      const repo = workerRouteState.repo!;
      await repo.createUser({
        id: "requester-2",
        phone: "+64210000006",
        role: "requester",
      });
      const other = await seedOpenJob(repo, undefined, {
        requesterId: "requester-2",
      });
      await repo.claimJob(other.id, "worker-1", new Date("2027-01-10T09:00:00Z"));
      await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
      const cookie = await requesterCookie();

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(new URLSearchParams({ jobId: other.id }), {
            Cookie: cookie,
          }),
        ),
      );

      expect(statusOf(caught)).toBe(404);
      expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
    });

    it("Organization 名下但其他 Member 发布的 Job：404，标记不变（#2263）", async () => {
      await seedActors();
      const repo = workerRouteState.repo!;
      await repo.createUser({
        id: "requester-2",
        phone: "+64210000006",
        role: "requester",
      });
      const org = await seedOrganization(repo);
      const orgJob = await seedOpenJob(repo, undefined, {
        requesterId: org.id,
        publishedBy: "requester-2",
      });
      await repo.claimJob(orgJob.id, "worker-1", new Date("2027-01-10T09:00:00Z"));
      await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
      const cookie = await requesterCookie();

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(new URLSearchParams({ jobId: orgJob.id }), {
            Cookie: cookie,
          }),
        ),
      );

      expect(statusOf(caught)).toBe(404);
      expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
    });

    it("Organization 名下、本人发布但已被移出：404，标记不变（#2263）", async () => {
      await seedActors();
      const repo = workerRouteState.repo!;
      const org = await seedOrganization(repo);
      // requester-1 是 seedOrganization 里的唯一 admin：先加第二个 admin，
      // 否则 removeOrganizationMember 按 lastAdmin 拒绝。
      await repo.createUser({
        id: "requester-3",
        phone: "+64210000007",
        role: "requester",
      });
      await repo.addOrganizationMember({
        orgId: org.id,
        userId: "requester-3",
        role: "admin",
      });
      const orgJob = await seedOpenJob(repo, undefined, {
        requesterId: org.id,
        publishedBy: "requester-1",
      });
      await repo.claimJob(orgJob.id, "worker-1", new Date("2027-01-10T09:00:00Z"));
      await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
      const cookie = await requesterCookie();
      expect(await repo.removeOrganizationMember(org.id, "requester-1")).toBe(
        "removed",
      );

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(new URLSearchParams({ jobId: orgJob.id }), {
            Cookie: cookie,
          }),
        ),
      );

      expect(statusOf(caught)).toBe(404);
      expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
    });
  });

  it("本人发布的 Organization 名下的 Job：撤销成功 302，标记被删（#2263）", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    const org = await seedOrganization(repo);
    const orgJob = await seedOpenJob(repo, undefined, {
      requesterId: org.id,
      publishedBy: "requester-1",
    });
    await repo.claimJob(orgJob.id, "worker-1", new Date("2027-01-10T09:00:00Z"));
    // #3708：企业单上的标记在企业名下；同一 Worker 的个人标记不受影响。
    await markAt(
      "worker-1",
      "block",
      "2027-01-12T01:00:00Z",
      org.id,
      "requester-1",
    );
    const cookie = await requesterCookie();

    const result = await route.action(
      actionArgs(new URLSearchParams({ jobId: orgJob.id }), { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      "/requester/workers",
    );
    expect(await marksSnapshot(org.id)).toEqual({});
    // 名单页这一行随之消失。
    const data = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(data.rows).toEqual([]);
  });

  it("企业单上别的 Member 做的企业标记：普通 Member POST 撤销 / 拉黑 403，标记与标记人不变（#3708）", async () => {
    await seedActors();
    const { orgId, jobId } = await seedOrgJobForMarks("member");
    await markAt(
      "worker-1",
      "favorite",
      "2027-01-12T01:00:00Z",
      orgId,
      "requester-2",
    );
    const cookie = await requesterCookie();

    for (const body of [
      new URLSearchParams({ jobId }),
      new URLSearchParams({ jobId, intent: "block" }),
    ]) {
      const caught = await catchThrown(() =>
        route.action(actionArgs(body, { Cookie: cookie })),
      );
      expect(statusOf(caught)).toBe(403);
    }
    expect(await marksSnapshot(orgId)).toEqual({ "worker-1": "favorite" });
    expect(
      (await workerRouteState.repo!.getRequesterMarkDetail(orgId, "worker-1"))
        ?.markedBy,
    ).toBe("requester-2");
    expect(await marksSnapshot()).toEqual({});
  });

  it("这张 Job 没有在用的 Assignment：409，标记不变", async () => {
    await seedActors();
    const marketplace = getServerMarketplace();
    const job = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", job.id);
    await marketplace.abandon("worker-1", grabbed.id);
    await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
    const cookie = await requesterCookie();

    const result = await route.action(
      actionArgs(new URLSearchParams({ jobId: job.id }), { Cookie: cookie }),
    );

    expect(statusOf(result)).toBe(409);
    expect((result as { data?: unknown }).data).toEqual({ conflict: true });
    expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
  });

  it("页面过期：原 Worker 放弃、没被标记的 worker-2 接单后用旧 jobId 提交，409，两人的标记都不变", async () => {
    await seedActors();
    await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
    const jobId = await seedAbandonedAndRegrabbed();
    const cookie = await requesterCookie();

    const result = await route.action(
      actionArgs(new URLSearchParams({ jobId }), { Cookie: cookie }),
    );

    expect(statusOf(result)).toBe(409);
    expect((result as { data?: unknown }).data).toEqual({ conflict: true });
    expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
  });

  it("页面过期：接单的 Worker 被标记，但他的最近一张 Job 已不是表单里的 jobId，409，标记不变", async () => {
    await seedActors();
    const older = await seedJobDoneBy("worker-1", 0, "Fence repair");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-11T01:00:00Z"));
    let newer: string;
    try {
      const job = await seedOpenJob(workerRouteState.repo!, undefined, {
        slot: 1,
        content: { title: "Gutter clean", text: "Clean", lang: "en" },
      });
      await workerRouteState.repo!.claimJob(
        job.id,
        "worker-1",
        new Date("2027-01-11T09:00:00Z"),
      );
      newer = job.id;
    } finally {
      vi.useRealTimers();
    }
    await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
    const cookie = await requesterCookie();
    const latest = await workerRouteState.repo!.listLatestJobsForWorkers(
      "requester-1",
      ["worker-1"],
    );
    // 前提：worker-1 的最近 Job 是后接的那张，旧 jobId 已过期。
    expect(latest.get("worker-1")?.jobId).toBe(newer);
    expect(newer).not.toBe(older);

    const result = await route.action(
      actionArgs(new URLSearchParams({ jobId: older }), { Cookie: cookie }),
    );

    expect(statusOf(result)).toBe(409);
    expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
  });

  it("页面过期（Organization Job）：最近一张已是另一个 Organization 里更新的那张，用旧 jobId 提交 409，标记不变（#2263）", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    // 同一个 requester-1 在两个 Organization 里发布的 Org Job：409 判定
    // 要带全部所属 orgId，只传旧 Job 的 orgId 会漏判 org2 里更新的那张。
    const org1 = await seedOrganization(repo, "Org One Ltd");
    const org2 = await seedOrganization(repo, "Org Two Ltd");
    const older = await seedOpenJob(repo, undefined, {
      requesterId: org1.id,
      publishedBy: "requester-1",
      content: { title: "Fence repair", text: "Mow the lawn", lang: "en" },
    });
    const newer = await seedOpenJob(repo, undefined, {
      requesterId: org2.id,
      publishedBy: "requester-1",
      slot: 1,
    });
    await repo.claimJob(older.id, "worker-1", new Date("2027-01-10T09:00:00Z"));
    await repo.claimJob(newer.id, "worker-1", new Date("2027-01-11T09:00:00Z"));
    // #3708：org1 单上的标记在 org1 名下。
    await markAt(
      "worker-1",
      "block",
      "2027-01-12T01:00:00Z",
      org1.id,
      "requester-1",
    );
    const cookie = await requesterCookie();
    // 前提：worker-1 的最近一张是 org2 里后接的那张。
    const latest = await repo.listLatestJobsForWorkers(
      "requester-1",
      ["worker-1"],
      [org1.id, org2.id],
    );
    expect(latest.get("worker-1")?.jobId).toBe(newer.id);

    const result = await route.action(
      actionArgs(new URLSearchParams({ jobId: older.id }), { Cookie: cookie }),
    );

    expect(statusOf(result)).toBe(409);
    expect((result as { data?: unknown }).data).toEqual({ conflict: true });
    expect(await marksSnapshot(org1.id)).toEqual({ "worker-1": "block" });
  });

  it("放弃后换人接单、新接单的 worker-2 被标记：撤销的是 worker-2（跳过放弃的旧 Assignment），worker-1 的标记不动", async () => {
    await seedActors();
    await markAt("worker-1", "favorite", "2027-01-12T01:00:00Z");
    const jobId = await seedAbandonedAndRegrabbed();
    await markAt("worker-2", "block", "2027-01-13T01:00:00Z");
    const cookie = await requesterCookie();

    const result = await route.action(
      actionArgs(new URLSearchParams({ jobId }), { Cookie: cookie }),
    );

    expect(statusOf(result)).toBe(302);
    expect(await marksSnapshot()).toEqual({ "worker-1": "favorite" });
  });

  it("409 后页面显示过期提示（英文 / 中文）", async () => {
    await seedActors();
    await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
    const cookie = await requesterCookie();
    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    for (const [lang, text] of [
      ["en", "This list has changed since you opened it. Check the refreshed list and try again."],
      ["zh-CN", "名单在你打开页面后有变化，请查看刷新后的名单再操作。"],
    ] as const) {
      const Stub = createRoutesStub([
        {
          id: "page",
          path: "/requester/workers",
          Component: route.default as ComponentType,
        },
      ]);
      const html = renderToStaticMarkup(
        createElement(Stub, {
          initialEntries: ["/requester/workers"],
          hydrationData: {
            loaderData: { page: { ...data, lang } },
            actionData: { page: { conflict: true } },
          },
        }),
      );
      const alerts = [
        ...html.matchAll(/<div[^>]*role="alert"[^>]*>([\s\S]*?)<\/div><\/div>/g),
      ].map((m) => textOf(m[1]));
      expect(alerts).toEqual([text]);
    }
    // 没有 actionData 时不显示。
    expect(renderPage(data)).not.toContain('role="alert"');
  });

  it("页面上的操作按钮：撤销只给有 jobId 的行，拉黑只给收藏行，表单都不带 workerId（#3311）", async () => {
    await seedActors();
    const favoriteJob = await seedJobDoneBy("worker-1", 0, "Fence repair");
    const blockJob = await seedJobDoneBy("worker-2", 1, "Gutter clean");
    await markAt("worker-1", "favorite", "2027-01-12T01:00:00Z");
    await markAt("worker-2", "block", "2027-01-13T01:00:00Z");
    const cookie = await requesterCookie();
    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    const html = renderPage(data);
    // #3033：同一份名单在表格（md: 以上）与手机卡片（md:hidden）各渲染
    // 一次。#3311：收藏行有 Remove + Block 两个表单，拉黑行只有 Remove；
    // 每个表单都只提交 jobId（#739），Block 表单多带一个 intent=block。
    // 表格与卡片共 6 个表单，DOM 顺序：表格三行操作（拉黑行 Remove →
    // 收藏行 Remove → 收藏行 Block）后接卡片同款三份。
    const forms = [...html.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/g)];
    expect(forms).toHaveLength(6);
    const formInfos = forms.map(([, body]) => {
      const inputs = [...body.matchAll(/<input\b([^>]*)>/g)].map((m) => m[1]);
      for (const input of inputs) {
        expect(input).toMatch(/type="hidden"/);
      }
      const buttons = [...body.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)];
      return {
        jobIds: inputs
          .map((input) => /name="jobId" value="([^"]*)"/.exec(input)?.[1])
          .filter((v) => v !== undefined),
        intents: inputs
          .map((input) => /name="intent" value="([^"]*)"/.exec(input)?.[1])
          .filter((v) => v !== undefined),
        button: buttons.map((b) => textOf(b[1])).join(""),
      };
    });
    expect(formInfos).toEqual([
      { jobIds: [blockJob], intents: [], button: "Remove" },
      { jobIds: [favoriteJob], intents: [], button: "Remove" },
      { jobIds: [favoriteJob], intents: ["block"], button: "Block" },
      { jobIds: [blockJob], intents: [], button: "Remove" },
      { jobIds: [favoriteJob], intents: [], button: "Remove" },
      { jobIds: [favoriteJob], intents: ["block"], button: "Block" },
    ]);
    // 表格里任何地方都不出现 workerId（#739）。
    expect(html).not.toContain('name="workerId"');
    // 卡片列表同款：两个 Remove、一个 Block（只在收藏卡片）。
    const ul = /<ul class="flex flex-col gap-3 md:hidden">([\s\S]*?)<\/ul>/.exec(
      html,
    );
    expect(ul, "md:hidden 卡片列表存在").not.toBeNull();
    expect(ul![1].split(">Remove</button>").length - 1).toBe(2);
    expect(ul![1].split(">Block</button>").length - 1).toBe(1);
  });

  it("中文界面：拉黑按钮按元素出现且只给收藏行（#3311）", async () => {
    await seedActors();
    await seedJobDoneBy("worker-1", 0, "Fence repair");
    await seedJobDoneBy("worker-2", 1, "Gutter clean");
    await markAt("worker-1", "favorite", "2027-01-12T01:00:00Z");
    await markAt("worker-2", "block", "2027-01-13T01:00:00Z");
    const cookie = await requesterCookie();
    const data = await route.loader(
      loaderArgs({ Cookie: cookie }),
    );
    const html = renderPage({ ...data, lang: "zh-CN" });

    const blockButtons = [
      ...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g),
    ].filter((b) => textOf(b[1]) === "拉黑");
    // 恰好一个「拉黑」按钮（收藏行表格 + 卡片各一个 → 共两个）。
    expect(blockButtons).toHaveLength(2);
    // 「撤销」按钮：收藏行、拉黑行的表格与卡片各一个 → 共四个。
    const unmarkButtons = [
      ...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g),
    ].filter((b) => textOf(b[1]) === "撤销");
    expect(unmarkButtons).toHaveLength(4);
  });

  describe("门禁：标记不变", () => {
    it.each([
      { label: "跨站 Origin", headers: { Origin: "https://evil.example" } },
      { label: "Origin: null", headers: { Origin: "null" } },
    ])("跨站 POST（$label）：403", async ({ headers }) => {
      await seedActors();
      const jobId = await seedJobDoneBy("worker-1", 0, "Fence repair");
      await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
      const cookie = await requesterCookie();

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(new URLSearchParams({ jobId }), {
            Cookie: cookie,
            ...headers,
          }),
        ),
      );

      expect(statusOf(caught)).toBe(403);
      expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
    });

    it.each([
      { label: "Worker", userId: "worker-1" },
      { label: "Operator（finance）", userId: "operator-1" },
      { label: "Operator（general）", userId: "operator-2" },
    ])("$label：页面请求与 .data 请求都是 403", async ({ userId }) => {
      await seedActors();
      const jobId = await seedJobDoneBy("worker-1", 0, "Fence repair");
      await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
      const cookie = await commitLogin(new Request("http://x/"), userId);

      for (const dataRequest of [false, true]) {
        const caught = await catchThrown(() =>
          route.action(
            actionArgs(
              new URLSearchParams({ jobId }),
              { Cookie: cookie },
              { dataRequest },
            ),
          ),
        );

        expect(
          statusOf(caught),
          `${userId} dataRequest=${String(dataRequest)}`,
        ).toBe(403);
      }
      expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
    });
  });
});

describe("/requester/workers action：intent=block 拉黑（#3311）", () => {
  it("收藏行提交 intent=block：标记覆盖为 block（不新增一行），302 回名单，行类型变拉黑", async () => {
    await seedActors();
    const jobId = await seedJobDoneBy("worker-1", 0, "Fence repair");
    await markAt("worker-1", "favorite", "2027-01-12T01:00:00Z");
    const cookie = await requesterCookie();

    const result = await route.action(
      actionArgs(new URLSearchParams({ jobId, intent: "block" }), {
        Cookie: cookie,
      }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      "/requester/workers",
    );
    // 同一 owner/worker 后写覆盖：仍只有一条标记，kind 从 favorite 变 block。
    expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
    const data = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(data.rows).toEqual([
      {
        kind: "block",
        markedAt: expect.any(String),
        jobId,
        title: "Fence repair",
      },
    ]);
  });

  it("拉黑行提交 intent=block：409，标记不变", async () => {
    await seedActors();
    const jobId = await seedJobDoneBy("worker-1", 0, "Fence repair");
    await markAt("worker-1", "block", "2027-01-12T01:00:00Z");
    const cookie = await requesterCookie();

    const result = await route.action(
      actionArgs(new URLSearchParams({ jobId, intent: "block" }), {
        Cookie: cookie,
      }),
    );

    expect(statusOf(result)).toBe(409);
    expect((result as { data?: unknown }).data).toEqual({ conflict: true });
    expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
  });

  it("本人发布的 Organization 名下的 Job：intent=block 同样放行，标记覆盖为 block（#2263 复用同一分支）", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    const org = await seedOrganization(repo);
    const orgJob = await seedOpenJob(repo, undefined, {
      requesterId: org.id,
      publishedBy: "requester-1",
    });
    await repo.claimJob(orgJob.id, "worker-1", new Date("2027-01-10T09:00:00Z"));
    await markAt(
      "worker-1",
      "favorite",
      "2027-01-12T01:00:00Z",
      org.id,
      "requester-1",
    );
    const cookie = await requesterCookie();

    const result = await route.action(
      actionArgs(
        new URLSearchParams({ jobId: orgJob.id, intent: "block" }),
        { Cookie: cookie },
      ),
    );

    expect(statusOf(result)).toBe(302);
    expect(await marksSnapshot(org.id)).toEqual({ "worker-1": "block" });
    // 企业名义覆盖时记下标记人（#3708），个人名下没有新行。
    expect(
      (await repo.getRequesterMarkDetail(org.id, "worker-1"))?.markedBy,
    ).toBe("requester-1");
    expect(await marksSnapshot()).toEqual({});
  });

  it("跨站 POST 带 intent=block：403，标记不变（拉黑分支同过同源检查）", async () => {
    await seedActors();
    const jobId = await seedJobDoneBy("worker-1", 0, "Fence repair");
    await markAt("worker-1", "favorite", "2027-01-12T01:00:00Z");
    const cookie = await requesterCookie();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(new URLSearchParams({ jobId, intent: "block" }), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(statusOf(caught)).toBe(403);
    expect(await marksSnapshot()).toEqual({ "worker-1": "favorite" });
  });

  describe("intent 出现但不是 \"block\"：400，标记不变（缺省才算撤销）", () => {
    /** 固定前置：收藏标记 + cookie，断言 400 且标记不变。 */
    async function expect400(body: URLSearchParams | FormData) {
      await seedActors();
      await seedJobDoneBy("worker-1", 0, "Fence repair");
      await markAt("worker-1", "favorite", "2027-01-12T01:00:00Z");
      const cookie = await requesterCookie();
      const before = await marksSnapshot();

      const caught = await catchThrown(() =>
        route.action(actionArgs(body, { Cookie: cookie })),
      );

      expect(statusOf(caught)).toBe(400);
      expect(await marksSnapshot()).toEqual(before);
    }

    it.each([
      { label: "大写 BLOCK", value: "BLOCK" },
      { label: "尾随空格的 block", value: "block " },
      { label: "尾随 CRLF 的 block", value: "block\r\n" },
      { label: "夹 NUL 的 block", value: "block\u0000" },
    ])(`近形值：$label`, async ({ value }) => {
      await expect400(new URLSearchParams({ intent: value }));
    });

    it.each(allMaliciousStrings)(
      "恶意字符串：$label",
      async ({ value }) => {
        await expect400(new URLSearchParams({ intent: value }));
      },
    );

    it.each(nonStrings)("非字符串：$label", async ({ value }) => {
      // 表单字段只能是字符串或 File：数组按多个同名字段提交（本来就是
      // 400），null / undefined 按缺字段（走撤销分支，这里只收非空形态），
      // 其余按浏览器的字符串化提交。
      const form = new FormData();
      if (Array.isArray(value)) {
        for (const item of value) {
          form.append("intent", String(item));
        }
        await expect400(form);
      } else if (value !== null && value !== undefined) {
        await expect400(
          new URLSearchParams({ intent: String(value) }),
        );
      }
    });

    it("intent 以文件形式提交（File）", async () => {
      await seedActors();
      const jobId = await seedJobDoneBy("worker-1", 0, "Fence repair");
      await markAt("worker-1", "favorite", "2027-01-12T01:00:00Z");
      const cookie = await requesterCookie();
      const form = new FormData();
      form.append("jobId", jobId);
      form.append("intent", new File(["block"], "intent"));

      const caught = await catchThrown(() =>
        route.action(actionArgs(form, { Cookie: cookie })),
      );

      expect(statusOf(caught)).toBe(400);
      expect(await marksSnapshot()).toEqual({ "worker-1": "favorite" });
    });

    it("重复的 intent 字段（两个都是 \"block\"）", async () => {
      await seedActors();
      const jobId = await seedJobDoneBy("worker-1", 0, "Fence repair");
      await markAt("worker-1", "favorite", "2027-01-12T01:00:00Z");
      const cookie = await requesterCookie();
      const body = new URLSearchParams();
      body.append("jobId", jobId);
      body.append("intent", "block");
      body.append("intent", "block");

      const caught = await catchThrown(() =>
        route.action(actionArgs(body, { Cookie: cookie })),
      );

      expect(statusOf(caught)).toBe(400);
      expect(await marksSnapshot()).toEqual({ "worker-1": "favorite" });
    });
  });
});

describe("/requester/workers shouldRevalidate：409 时强制重读名单（#2314 代理验收）", () => {
  it("409（页面过期）重跑 loader，其余按默认", () => {
    const base = {
      defaultShouldRevalidate: false,
    } as Parameters<typeof route.shouldRevalidate>[0];
    expect(route.shouldRevalidate({ ...base, actionStatus: 409 })).toBe(true);
    expect(route.shouldRevalidate({ ...base, actionStatus: 404 })).toBe(false);
    expect(
      route.shouldRevalidate({
        ...base,
        actionStatus: 200,
        defaultShouldRevalidate: true,
      }),
    ).toBe(true);
  });
});

// 手机卡片列表与桌面表格两种布局（#3033，R5-16）：renderToStaticMarkup
// 不算媒体查询，两种布局都渲染、可见性由 CSS 类控制——断言 md: 以上
// 的表格包在 hidden md:block 里、md:hidden 的卡片列表存在，且卡片含
// 原表格各列的内容（类型、标记时间、最近 Job、撤销按钮）。
describe("/requester/workers：手机卡片列表与桌面表格（#3033）", () => {
  const CARD_ROWS: LoaderData["rows"] = [
    {
      kind: "favorite",
      markedAt: "2027-01-12, 13:00",
      jobId: "job-3033-a",
      title: "Fence repair",
    },
    {
      kind: "block",
      markedAt: "2027-01-13, 09:30",
    },
  ];

  /** md:hidden 卡片列表的内容；列表不存在时断言失败。 */
  function cardList(html: string): string {
    const ul =
      /<ul class="flex flex-col gap-3 md:hidden">([\s\S]*?)<\/ul>/.exec(html);
    expect(ul, "md:hidden 卡片列表存在").not.toBeNull();
    return ul![1];
  }

  it("两种布局都渲染：表格包在 hidden md:block 里，卡片列表是 md:hidden", () => {
    const html = renderPage({ lang: "en", rows: CARD_ROWS });
    expect(html).toContain('<div class="hidden md:block">');
    expect(html).toContain("<table");
    expect(html).toContain('<ul class="flex flex-col gap-3 md:hidden">');
  });

  it("有 jobId 的卡片：类型、标记时间、Job 标题链到详情页、撤销按钮都在", () => {
    const html = renderPage({ lang: "en", rows: CARD_ROWS });
    const list = cardList(html);
    expect(list).toContain("Favorite");
    expect(list).toContain("2027-01-12, 13:00");
    expect(list).toContain('href="/requester/jobs/job-3033-a"');
    expect(list).toContain(">Fence repair</a>");
    // 撤销表单只提交这张 Job 的 jobId（不带 workerId，#739）。
    expect(list).toContain('name="jobId" value="job-3033-a"');
    expect(list).toContain(">Remove</button>");
    expect(list).not.toContain('name="workerId"');
  });

  it("查不到 Job 的卡片：类型与标记时间在、显示「No job to show」、没有撤销按钮", () => {
    const html = renderPage({ lang: "en", rows: CARD_ROWS });
    const list = cardList(html);
    expect(list).toContain("Block");
    expect(list).toContain("2027-01-13, 09:30");
    expect(list).toContain("No job to show");
    // 恰好一张卡片带撤销按钮：另一张没有 jobId，不给操作。
    expect(list.split(">Remove</button>").length - 1).toBe(1);
  });

  it("zh-CN：卡片类型文案与表格同源（收藏 / 拉黑）", () => {
    const html = renderPage({ lang: "zh-CN", rows: CARD_ROWS });
    const list = cardList(html);
    expect(list).toContain("收藏");
    expect(list).toContain("拉黑");
    expect(list).toContain("没有可显示的工单");
    expect(list).toContain(">撤销</button>");
  });
});
