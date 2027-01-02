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
//    一条标记一行，行带 scope（#3708、#3710）：企业标记记在企业名下，只
//    挂本人在该 Organization 名下发布的最近 Job；个人标记挂这位 Worker 的
//    最近 Job，个人单或本人发布的企业单都算——同一 Worker 的个人标记和
//    企业标记可能挂同一张 Job，各一行、各有按钮。
//    两种「最近」各取各的（#3896）：企业标记挂的是这位 Worker 在该
//    Organization 下最近的一张，个人标记挂的是全局最近的一张；Worker 先
//    被打企业标记、之后又接了本人的个人单时，企业标记这一行照样在、
//    照样可撤销，个人标记不受影响。
// 3. 查库次数固定：个人标记一次、所属 Organization 一次、每个所属
//    Organization 的企业标记与成员行各一次、最近 Job 两次（全局最近一
//    张、按所属方各取最近一张）；不随标记数与全表 Job / 用户数增长。
//    action 的页面过期预检：企业行、个人行各只调对应的一个读法一次。
// 4. 撤销 action（#2307，#2261 拆 3b）：表单只带 jobId 与 scope，服务端
//    按这张 Job 在用的 Assignment 找 Worker、按 scope 选个人还是企业名义
//    再撤销（夹带的 workerId 被忽略）；不带 scope 按这张 Job 的所属方，
//    scope 出现但不是 "personal" / "org" 400；非法 / 别人的 / 本人无权
//    撤销的 Organization 名下的 jobId（其他 Member 发布、已被移出，#2263）
//    404，没有在用的 Assignment 409，页面过期（接单的人在这一方没有
//    标记，或按这一行的口径算的最近 Job 已不是这张：个人行看全局最近
//    一张，企业行看该 Organization 下最近一张）409，均不改标记；跨站
//    POST 与非 Requester 角色 403。
// 5. 拉黑 action（#3311）：表单带 intent=block 时把这位 Worker 的标记
//    覆盖为 block；当前标记不是 favorite（已是拉黑）409；intent 出现但
//    不是 "block" 400（缺省才算撤销，不误删标记）。
// 6. 审计（#3710）：以企业名义拉黑 / 撤销各写一条（执行人本人、主体是
//    Worker、对象是当前 Assignment、范围是该 Job 的 Organization）；个人
//    标记不写，被 403 拒绝的也不写。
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
import { InMemoryAuditLog } from "../core/audit-log";
import type { AuditEntry, AuditLogListResult } from "../core/audit-log";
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

// #3710：本文件的 repository mock 不导出 getServerPool，审计断言换内存
// 实现（写法同 requester.jobs.$jobId.test.ts 的 vi.hoisted state）。tick
// 递进让每条记录发生时刻互不相同。
const auditState = vi.hoisted(() => {
  const NOW_MS = Date.parse("2026-12-27T05:00:00Z");
  return {
    nowMs: NOW_MS,
    audit: undefined as InstanceType<typeof InMemoryAuditLog> | undefined,
    tick: 0,
  };
});

vi.mock("../core/audit-log.server", async () => {
  const { InMemoryAuditLog } = await import("../core/audit-log");
  return {
    getServerAuditLog: () =>
      (auditState.audit ??= new InMemoryAuditLog({
        now: () => new Date(auditState.nowMs + auditState.tick++ * 1000),
      })),
  };
});

beforeEach(() => {
  resetWorkerRouteState();
  // #3710：每个用例一份全新审计（单例不能等 getServerAuditLog 首次调用
  // 才创建，mock 里的 ??= 与这里共用同一份）。
  auditState.tick = 0;
  auditState.audit = new InMemoryAuditLog({
    now: () => new Date(auditState.nowMs + auditState.tick++ * 1000),
  });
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

/** 渲染结果里每个 <form> 提交的字段（jobId、scope、intent）与按钮文字
 *  （vitest 没有 DOM，按标记切）。#3311（表单只带 jobId、不带 workerId）
 *  与 #3710（表单带 scope）的断言共用。 */
function formInfos(html: string) {
  return [...html.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/g)].map(
    ([, body]) => {
      const inputs = [...body.matchAll(/<input\b([^>]*)>/g)].map((m) => m[1]);
      for (const input of inputs) {
        expect(input).toMatch(/type="hidden"/);
      }
      const values = (name: string) =>
        inputs
          .map(
            (input) =>
              new RegExp(`name="${name}" value="([^"]*)"`).exec(input)?.[1],
          )
          .filter((v) => v !== undefined);
      const buttons = [...body.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)];
      return {
        jobIds: values("jobId"),
        scopes: values("scope"),
        intents: values("intent"),
        button: buttons.map((b) => textOf(b[1])).join(""),
      };
    },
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
      { scope: "personal", kind: "block", markedAt: expect.any(String) },
      {
        scope: "personal",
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
        scope: "org",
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

    expect(data.rows).toEqual([
      { scope: "personal", kind: "favorite", markedAt: expect.any(String) },
    ]);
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
        scope: "org",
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
        scope: "org",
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
        scope: "org",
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
        scope: "org",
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
        scope: "org",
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
          expect.arrayContaining(["kind", "markedAt", "scope"]),
        );
        for (const key of Object.keys(row)) {
          expect(["kind", "markedAt", "scope", "jobId", "title"]).toContain(
            key,
          );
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
  it("有 jobId 的个人行返回该 jobId；企业行带 o- 前缀；没有 jobId 的行返回带 i- 前缀的下标", () => {
    expect(
      route.workerMarkRowKey(
        {
          scope: "personal",
          kind: "favorite",
          markedAt: "12 Jan 2027",
          jobId: "job-1",
          title: "Fence repair",
        },
        0,
      ),
    ).toBe("job-1");
    expect(
      route.workerMarkRowKey(
        {
          scope: "org",
          kind: "favorite",
          markedAt: "12 Jan 2027",
          jobId: "job-1",
          title: "Fence repair",
        },
        0,
      ),
    ).toBe("o-job-1");
    expect(
      route.workerMarkRowKey(
        { scope: "org", kind: "block", markedAt: "13 Jan 2027" },
        2,
      ),
    ).toBe("i-2");
  });

  it("同一组混合行的 key 两两不同：下标 key 与 jobId 不会撞在一起", () => {
    const rows = [
      { scope: "personal", kind: "block", markedAt: "a" },
      {
        scope: "personal",
        kind: "favorite",
        markedAt: "b",
        jobId: "job-x",
        title: "X",
      },
      { scope: "org", kind: "block", markedAt: "c" },
      { scope: "org", kind: "favorite", markedAt: "d", jobId: "job-y", title: "Y" },
    ] as const;

    const keys = rows.map((row, index) => route.workerMarkRowKey(row, index));

    expect(keys).toEqual(["i-0", "job-x", "i-2", "o-job-y"]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  // #3710：同一 Worker 的个人标记和企业标记是两行，最近一张是本人发布的
  // 企业单时挂同一张 Job——key 不带所属方会撞。
  it("同一 Worker 的个人行与企业行挂同一张 Job：key 不相同", () => {
    const rows = [
      {
        scope: "personal",
        kind: "block",
        markedAt: "a",
        jobId: "job-same",
        title: "Same",
      },
      {
        scope: "org",
        kind: "favorite",
        markedAt: "b",
        jobId: "job-same",
        title: "Same",
      },
    ] as const;

    const keys = rows.map((row, index) => route.workerMarkRowKey(row, index));

    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
  });
});

// 查库次数（#1101、#3710）：个人标记一次、所属 Organization 一次、每个
// 所属 Organization 的企业标记与成员行各一次、最近 Job 一次。次数只随所属
// Organization 数增长，不随标记数、全表 Job / 用户数增长。
describe("/requester/workers：查库次数固定", () => {
  /** 盯住仓库的这几个读法（用完 mockRestore）。 */
  function spyReads(names: string[]) {
    const repo = workerRouteState.repo!;
    return names.map((name) =>
      vi.spyOn(repo as unknown as Record<string, () => unknown>, name),
    );
  }

  /** requester-1 的个人标记补到 total 条：多出来的每位 Worker 各有一张
   *  本人的个人单（算「最近 Job」）。 */
  async function topUpPersonalMarks(total: number) {
    const repo = workerRouteState.repo!;
    for (
      let i = (await repo.listRequesterMarks("requester-1")).length;
      i < total;
      i += 1
    ) {
      const id = `worker-extra-${i}`;
      await repo.createUser({
        id,
        phone: `+6421000010${i}`,
        role: "worker",
      });
      await repo.setRequesterMark("requester-1", id, "block");
      await seedJobDoneBy(id, i + 1, `Extra job ${i}`);
    }
  }

  /** 前置：worker-1 接了本人一张个人单、被本人收藏（第一条个人标记）。 */
  async function seedFirstPersonalMark() {
    const repo = workerRouteState.repo!;
    await seedJobDoneBy("worker-1", 0, "Fence repair");
    await repo.setRequesterMark("requester-1", "worker-1", "favorite");
  }

  const READS = [
    "listRequesterMarks",
    "getOrganizationMember",
    "listOrganizationsForUser",
    "listLatestJobsForWorkers",
    "listLatestJobsForWorkersByOwner",
  ];

  /** 跑一次 loader：先断言行数（数据确实进了名单），再断言 READS 里
   *  每个读法各调了几次（期望按 READS 的顺序）。 */
  async function expectReads(cookie: string, rows: number, times: number[]) {
    const spies = spyReads(READS);
    try {
      const data = await route.loader(loaderArgs({ Cookie: cookie }));
      expect(data.rows).toHaveLength(rows);
      expect(spies.map((spy) => spy.mock.calls.length)).toEqual(times);
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  }

  it("不属于任何 Organization：1 条与 5 条个人标记时，listRequesterMarks、listOrganizationsForUser、listLatestJobsForWorkers、listLatestJobsForWorkersByOwner 都只调一次，不查成员行", async () => {
    await seedActors();
    const cookie = await requesterCookie();
    await seedFirstPersonalMark();

    for (const total of [1, 5]) {
      await topUpPersonalMarks(total);
      await expectReads(cookie, total, [1, 0, 1, 1, 1]);
    }
  });

  // 本人属于 orgCount 个 Organization（都是 admin）：每个里面本人发布的
  // Job 上各有 1 → 5 位接单的 Worker 被以企业名义收藏（一条标记一行），
  // 个人标记也是 1 → 5 条。最后再塞一批与本人无关的数据——别人的个人
  // 单与标记、本人不在的 Organization 的企业单与企业标记、本人没标记过
  // 的接单 Worker——读法次数都不变。
  it.each([{ orgCount: 1 }, { orgCount: 2 }])(
    "属于 $orgCount 个 Organization：listRequesterMarks 1 + $orgCount 次、getOrganizationMember $orgCount 次、listOrganizationsForUser、listLatestJobsForWorkers 与 listLatestJobsForWorkersByOwner 各 1 次",
    async ({ orgCount }) => {
      await seedActors();
      const repo = workerRouteState.repo!;
      const cookie = await requesterCookie();
      await seedFirstPersonalMark();
      const orgIds: string[] = [];
      for (let n = 0; n < orgCount; n += 1) {
        orgIds.push((await seedOrganization(repo, `Org ${n}`)).id);
      }
      /** 第 n 个 Organization 的企业标记补到 total 条：多出来的每位
       *  Worker 各接一张本人在这个 Organization 名下发布的 Job。 */
      async function topUpOrgMarks(n: number, total: number) {
        for (
          let i = (await repo.listRequesterMarks(orgIds[n])).length;
          i < total;
          i += 1
        ) {
          const workerId = `worker-org-${n}-${i}`;
          const job = await seedOpenJob(repo, undefined, {
            requesterId: orgIds[n],
            publishedBy: "requester-1",
            slot: i,
          });
          await repo.createUser({
            id: workerId,
            phone: `+642100003${n}${i}`,
            role: "worker",
          });
          expect(
            await repo.claimJob(
              job.id,
              workerId,
              new Date("2027-01-10T09:00:00Z"),
            ),
          ).toBeDefined();
          await repo.setRequesterMark(
            orgIds[n],
            workerId,
            "favorite",
            "requester-1",
          );
        }
      }

      for (const total of [1, 5]) {
        await topUpPersonalMarks(total);
        for (let n = 0; n < orgCount; n += 1) {
          await topUpOrgMarks(n, total);
        }
        await expectReads(cookie, total * (1 + orgCount), [
          1 + orgCount,
          orgCount,
          1,
          1,
          1,
        ]);
      }

      // 无关数据（20 位 Worker，量比本人的数据大）：别人的个人单与
      // 标记、本人不在的 Organization、本人没标记过的接单 Worker——都不
      // 进本人的名单，也不该让哪个读法多调一次。
      await repo.createUser({
        id: "requester-9",
        phone: "+64210000990",
        role: "requester",
      });
      const foreignOrg = await repo.createOrganization({
        name: "Someone else Ltd",
        nzbn: "9429035681999",
        createdAt: new Date("2026-01-05T08:00:00Z"),
      });
      for (let i = 0; i < 20; i += 1) {
        const workerId = `worker-unrelated-${i}`;
        await repo.createUser({
          id: workerId,
          phone: `+642100008${i}`,
          role: "worker",
        });
        // 同一位 Worker 接的单时间窗要错开（slot），否则仓库层 Grab 会拒。
        // 别人的个人单与别人的个人标记。
        const foreignJob = await seedOpenJob(repo, undefined, {
          requesterId: "requester-9",
          slot: i,
        });
        expect(
          await repo.claimJob(
            foreignJob.id,
            workerId,
            new Date("2027-01-10T09:00:00Z"),
          ),
        ).toBeDefined();
        await repo.setRequesterMark("requester-9", workerId, "block");
        // 本人不在的 Organization 的企业单与企业标记。
        const foreignOrgJob = await seedOpenJob(repo, undefined, {
          requesterId: foreignOrg.id,
          publishedBy: "requester-9",
          slot: 20 + i,
        });
        expect(
          await repo.claimJob(
            foreignOrgJob.id,
            workerId,
            new Date("2027-01-10T12:00:00Z"),
          ),
        ).toBeDefined();
        await repo.setRequesterMark(foreignOrg.id, workerId, "favorite", "requester-9");
        // 本人没标记过的接单 Worker（本人的个人单）。
        await seedJobDoneBy(workerId, 40 + i, `Unmarked job ${i}`);
      }

      // 行数与读法次数都与加这批数据之前一样。
      await expectReads(cookie, 5 * (1 + orgCount), [
        1 + orgCount,
        orgCount,
        1,
        1,
        1,
      ]);
    },
  );

  // action 的页面过期预检（#3896）：企业行比「这位 Worker 在这张 Job 的
  // Organization 下最近一张」，只调 listLatestJobsForWorkersByOwner；个人
  // 行比全局最近一张，只调 listLatestJobsForWorkers。各一次，名单与无关
  // 数据变多也不变。
  it("action：企业行只调 listLatestJobsForWorkersByOwner 一次、个人行只调 listLatestJobsForWorkers 一次，不随数据量增长", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    // worker-1：本人企业单上的企业收藏标记 + 本人个人单上的个人收藏标记
    //（个人单更晚，是全局最近一张）。
    const { orgId, jobId } = await seedOrgJobForMarks("admin");
    const personalJob = await seedOpenJob(repo, undefined, { slot: 1 });
    expect(
      await repo.claimJob(
        personalJob.id,
        "worker-1",
        new Date("2027-01-10T10:00:00Z"),
      ),
    ).toBeDefined();
    await repo.setRequesterMark(orgId, "worker-1", "favorite", "requester-1");
    await repo.setRequesterMark("requester-1", "worker-1", "favorite");
    const cookie = await requesterCookie();
    const LATEST_READS = [
      "listLatestJobsForWorkers",
      "listLatestJobsForWorkersByOwner",
    ];

    /** 提交一次（断言 302），返回 LATEST_READS 里两个读法各调了几次。 */
    async function actionReads(body: Record<string, string>): Promise<number[]> {
      const spies = spyReads(LATEST_READS);
      try {
        const result = await route.action(
          actionArgs(new URLSearchParams(body), { Cookie: cookie }),
        );
        expect(statusOf(result)).toBe(302);
        return spies.map((spy) => spy.mock.calls.length);
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    }

    // 数据少时：企业行（拉黑，标记还在）、个人行（拉黑，标记还在）。
    expect(
      await actionReads({ jobId, scope: "org", intent: "block" }),
    ).toEqual([0, 1]);
    expect(
      await actionReads({ jobId: personalJob.id, scope: "personal", intent: "block" }),
    ).toEqual([1, 0]);

    // 两边的名单都变长（个人标记多 10 条；另有 10 位 Worker 各接一张本人
    // 在该 Organization 名下发布的 Job 并被企业收藏，时间窗与各人的个人
    // 单错开）：次数不变。
    await topUpPersonalMarks(11);
    const extraIds = Array.from({ length: 10 }, (_, k) => `worker-extra-${k + 1}`);
    for (const workerId of extraIds) {
      const job = await seedOpenJob(repo, undefined, {
        requesterId: orgId,
        publishedBy: "requester-1",
        slot: 20,
      });
      expect(
        await repo.claimJob(
          job.id,
          workerId,
          new Date("2027-01-10T09:00:00Z"),
        ),
      ).toBeDefined();
      await repo.setRequesterMark(orgId, workerId, "favorite", "requester-1");
    }
    expect(await actionReads({ jobId, scope: "org" })).toEqual([0, 1]);
    expect(
      await actionReads({ jobId: personalJob.id, scope: "personal" }),
    ).toEqual([1, 0]);
    // 两次都撤销成功：两边都不再有 worker-1 的标记，其余 10 位的不动。
    const extraIdsSorted = [...extraIds].sort();
    expect(Object.keys(await marksSnapshot(orgId)).sort()).toEqual(
      extraIdsSorted,
    );
    expect(Object.keys(await marksSnapshot()).sort()).toEqual(
      extraIdsSorted,
    );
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

/** 全部审计（首页 50 条，本文件的用例条数远不到）。#3710 的审计断言
 *  共用。 */
function auditList() {
  return auditState.audit!.list({}, { page: 1, pageSize: 50 });
}

type AuditSnapshot = AuditLogListResult;

/** after 比 before 多出来的审计行（按 id 比，不依赖 list 的倒序位置）。 */
function addedAuditRows(
  before: AuditSnapshot,
  after: AuditSnapshot,
): AuditSnapshot["rows"] {
  const beforeIds = new Set(before.rows.map((row) => row.id));
  return after.rows.filter((row) => !beforeIds.has(row.id));
}

/** 审计恰好多一条 entry：总数 +1，多出来的只有一行且整行相符（只有
 *  id 与发生时刻由存储分配）。不补写 → 0 行，变红；多写 → 2 行，变红；
 *  字段错（执行人、范围、对象）→ 整行比对，变红。 */
async function expectOneMoreAudit(
  before: AuditSnapshot,
  entry: AuditEntry,
): Promise<void> {
  const after = await auditList();
  expect(after.total).toBe(before.total + 1);
  const added = addedAuditRows(before, after);
  expect(added).toHaveLength(1);
  expect(added[0]).toEqual({
    ...entry,
    id: expect.any(String),
    occurredAt: expect.any(Date),
  });
}

/** 审计条数不变（个人名义、被拒的请求）：一行不多、一行不少。 */
async function expectAuditUnchanged(before: AuditSnapshot): Promise<void> {
  const after = await auditList();
  expect(after.total).toBe(before.total);
  expect(addedAuditRows(before, after)).toEqual([]);
  expect(addedAuditRows(after, before)).toEqual([]);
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
        scope: "personal",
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
    // #3708：企业单上的标记在企业名下。表单不带 scope（#3710 之前渲染
    // 的旧页面）：按 Job 所属方撤的是企业标记，同一 Worker 的个人标记
    //（最近一张也是这张企业单，#3710 起挂在同一张 Job 上）不受影响。
    await markAt(
      "worker-1",
      "block",
      "2027-01-12T01:00:00Z",
      org.id,
      "requester-1",
    );
    await markAt("worker-1", "favorite", "2027-01-13T01:00:00Z");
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
    expect(await marksSnapshot()).toEqual({ "worker-1": "favorite" });
    // 名单页：企业标记那一行随之消失，个人标记那一行还在。
    const data = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(data.rows).toEqual([
      {
        scope: "personal",
        kind: "favorite",
        markedAt: expect.any(String),
        jobId: orgJob.id,
        title: "Garden tidy-up",
      },
    ]);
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

  // #3896 改口径：企业行的页面过期按所属方判——org1 的标记挂的是 org1
  // 里最近的那张，另一个 Organization 里更新的单不算过期（原用例按全局
  // 最近一张判 409）。个人行照旧按全局最近一张判，#2263 的「判定要带
  // 全部所属 Organization」由个人行这一半守着。企业行在同一个
  // Organization 里有更晚的单才 409，见「企业标记不随本人个人单消失
  //（#3896）」。
  it("企业行不因另一个 Organization 里更新的 Job 而页面过期：org1 的标记挂 org1 里最近的那张，用它的 jobId 撤销 302，org2 的标记不动（#2263，#3896）", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    // 同一个 requester-1 在两个 Organization 里发布的 Org Job，都接给了
    // worker-1。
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
    // #3708：企业单上的标记在企业名下，两个 Organization 各一条。
    await markAt(
      "worker-1",
      "block",
      "2027-01-12T01:00:00Z",
      org1.id,
      "requester-1",
    );
    await markAt(
      "worker-1",
      "favorite",
      "2027-01-13T01:00:00Z",
      org2.id,
      "requester-1",
    );
    // 个人标记（#3710）挂全局最近一张，即 org2 里后接的那张企业单。
    await markAt("worker-1", "block", "2027-01-14T01:00:00Z");
    const cookie = await requesterCookie();
    // 前提：worker-1 的全局最近一张是 org2 里后接的那张。
    const latest = await repo.listLatestJobsForWorkers(
      "requester-1",
      ["worker-1"],
      [org1.id, org2.id],
    );
    expect(latest.get("worker-1")?.jobId).toBe(newer.id);
    // 名单页：个人行挂全局最近那张，两行企业标记各挂各自 Organization
    // 里的那张。
    const data = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(data.rows).toEqual([
      {
        scope: "personal",
        kind: "block",
        markedAt: expect.any(String),
        jobId: newer.id,
        title: "Garden tidy-up",
      },
      {
        scope: "org",
        kind: "favorite",
        markedAt: expect.any(String),
        jobId: newer.id,
        title: "Garden tidy-up",
      },
      {
        scope: "org",
        kind: "block",
        markedAt: expect.any(String),
        jobId: older.id,
        title: "Fence repair",
      },
    ]);

    // 个人行照旧按全局最近一张判，且要带全部所属 Organization（#2263）：
    // 拿 org1 的旧单提交 scope=personal 是过期。只传这张 Job 的 orgId 时
    // org2 里更新的那张会被漏掉，这里就会误判成没过期。
    const personalStale = await route.action(
      actionArgs(
        new URLSearchParams({ jobId: older.id, scope: "personal" }),
        { Cookie: cookie },
      ),
    );
    expect(statusOf(personalStale)).toBe(409);
    expect(await marksSnapshot()).toEqual({ "worker-1": "block" });

    // 企业行按所属方判：org1 的标记挂 org1 里最近的这张，不算过期，撤销
    // 的是 org1 名下的标记（旧口径按全局最近一张在这里 409）。
    const result = await route.action(
      actionArgs(new URLSearchParams({ jobId: older.id }), { Cookie: cookie }),
    );

    expect(statusOf(result)).toBe(302);
    expect(await marksSnapshot(org1.id)).toEqual({});
    expect(await marksSnapshot(org2.id)).toEqual({ "worker-1": "favorite" });
    expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
    // 名单页只剩个人行与 org2 的那一行。
    expect((await route.loader(loaderArgs({ Cookie: cookie }))).rows).toEqual(
      data.rows.slice(0, 2),
    );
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
    // #3710：每个表单还带一个 scope（个人行 personal），仍只提交 jobId。
    const infos = formInfos(html);
    expect(infos).toHaveLength(6);
    expect(infos).toEqual([
      { jobIds: [blockJob], scopes: ["personal"], intents: [], button: "Remove" },
      { jobIds: [favoriteJob], scopes: ["personal"], intents: [], button: "Remove" },
      {
        jobIds: [favoriteJob],
        scopes: ["personal"],
        intents: ["block"],
        button: "Block",
      },
      { jobIds: [blockJob], scopes: ["personal"], intents: [], button: "Remove" },
      { jobIds: [favoriteJob], scopes: ["personal"], intents: [], button: "Remove" },
      {
        jobIds: [favoriteJob],
        scopes: ["personal"],
        intents: ["block"],
        button: "Block",
      },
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
        scope: "personal",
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

// 企业单上以企业名义拉黑 / 撤销 Worker，与 #3709 工单页同口径补审计
//（#3710）：执行人是当前登录的用户，主体是接单的 Worker，对象是这张
// Job 在用的 Assignment，范围是该 Job 的 Organization，与命令同事务
//（命令抛错即不写）。个人名义不写；被 403 拒绝的请求也不写。
describe("/requester/workers action：拉黑 / 撤销 Worker 的审计（#3710）", () => {
  /** 固定前置：本人（requester-1）发布的企业单上，本人以企业名义做的
   * 收藏标记（撤销、拉黑都从它出发）。返回这张 Job 的 orgId、在用的
   * Assignment id（审计条目的对象）与 cookie。 */
  async function seedOwnOrgFavorite() {
    await seedActors();
    const { orgId, jobId } = await seedOrgJobForMarks("member");
    await markAt(
      "worker-1",
      "favorite",
      "2027-01-12T01:00:00Z",
      orgId,
      "requester-1",
    );
    const assignments = await workerRouteState.repo!.listAssignmentsForJobs([
      jobId,
    ]);
    expect(assignments).toHaveLength(1);
    return {
      orgId,
      jobId,
      assignmentId: assignments[0].id,
      cookie: await requesterCookie(),
    };
  }

  /** 本人（requester-1）以企业名义对 worker-1 的一次操作应落的审计。 */
  function orgMarkAudit(
    action: AuditEntry["action"],
    orgId: string,
    assignmentId: string,
  ): AuditEntry {
    return {
      actor: { kind: "user", userId: "requester-1" },
      action,
      subject: { type: "user", id: "worker-1" },
      object: { type: "assignment", id: assignmentId },
      scopeOrganizationId: orgId,
      reason: null,
    };
  }

  // fields 照页面企业行的表单：撤销只带 scope=org，拉黑再带 intent=block。
  it.each([
    {
      label: "撤销",
      intent: undefined,
      action: "requesterMark.remove",
      after: {},
    },
    {
      label: "拉黑",
      intent: "block",
      action: "requesterMark.set",
      after: { "worker-1": "block" },
    },
  ] as const)("本人发布的企业单：$label → 302，审计恰好多一条 $action（执行人本人、主体是 Worker、对象是当前 Assignment、范围是该 Job 的 orgId）", async ({
    intent,
    action,
    after,
  }) => {
    const { orgId, jobId, assignmentId, cookie } = await seedOwnOrgFavorite();
    const before = await auditList();
    expect(before.total).toBe(0);

    const body = new URLSearchParams({ jobId, scope: "org" });
    if (intent !== undefined) {
      body.set("intent", intent);
    }
    const result = await route.action(actionArgs(body, { Cookie: cookie }));

    expect(statusOf(result)).toBe(302);
    expect(await marksSnapshot(orgId)).toEqual(after);
    await expectOneMoreAudit(before, orgMarkAudit(action, orgId, assignmentId));
  });

  it("本人属于两个 Organization：审计范围是这张 Job 的 orgId，不是本人所属 Organization 列表里的第一个", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    // 先加入的另一个 Organization（与这张 Job 无关）。
    const other = await seedOrganization(repo);
    const { orgId, jobId } = await seedOrgJobForMarks("member");
    await markAt(
      "worker-1",
      "favorite",
      "2027-01-12T01:00:00Z",
      orgId,
      "requester-1",
    );
    const assignments = await repo.listAssignmentsForJobs([jobId]);
    expect(assignments).toHaveLength(1);
    // 前提：与这张 Job 无关的 Organization 排在本人所属列表的第一位。
    const orgs = await repo.listOrganizationsForUser("requester-1");
    expect(orgs.map((org) => org.id)).toEqual([other.id, orgId]);
    const cookie = await requesterCookie();
    const before = await auditList();

    // 不带 scope：#3710 之前渲染的旧表单，按这张 Job 的所属方走企业名义，
    // 同样写审计。
    const result = await route.action(
      actionArgs(new URLSearchParams({ jobId }), { Cookie: cookie }),
    );

    expect(statusOf(result)).toBe(302);
    expect(await marksSnapshot(orgId)).toEqual({});
    await expectOneMoreAudit(
      before,
      orgMarkAudit("requesterMark.remove", orgId, assignments[0].id),
    );
  });

  it("Org Admin 撤销别的 Member 做的企业标记：302，审计的执行人是本人", async () => {
    await seedActors();
    const { orgId, jobId } = await seedOrgJobForMarks("admin");
    await markAt(
      "worker-1",
      "block",
      "2027-01-12T01:00:00Z",
      orgId,
      "requester-2",
    );
    const assignments = await workerRouteState.repo!.listAssignmentsForJobs([
      jobId,
    ]);
    expect(assignments).toHaveLength(1);
    const cookie = await requesterCookie();
    const before = await auditList();

    const result = await route.action(
      actionArgs(
        new URLSearchParams({ jobId, scope: "org" }),
        { Cookie: cookie },
      ),
    );

    expect(statusOf(result)).toBe(302);
    expect(await marksSnapshot(orgId)).toEqual({});
    await expectOneMoreAudit(
      before,
      orgMarkAudit("requesterMark.remove", orgId, assignments[0].id),
    );
  });

  // body 照页面个人行的表单：撤销只带 jobId + scope=personal，拉黑再带
  // intent=block。
  it.each([
    { label: "撤销", intent: undefined, after: {} },
    {
      label: "拉黑",
      intent: "block",
      after: { "worker-1": "block" },
    },
  ] as const)("个人单上的 Worker：$label → 302，不写审计（条数不变）", async ({
    intent,
    after,
  }) => {
    await seedActors();
    const jobId = await seedJobDoneBy("worker-1", 0, "Fence repair");
    await markAt("worker-1", "favorite", "2027-01-12T01:00:00Z");
    const cookie = await requesterCookie();
    const before = await auditList();
    expect(before.total).toBe(0);

    const body = new URLSearchParams({ jobId, scope: "personal" });
    if (intent !== undefined) {
      body.set("intent", intent);
    }
    const result = await route.action(actionArgs(body, { Cookie: cookie }));

    expect(statusOf(result)).toBe(302);
    expect(await marksSnapshot()).toEqual(after);
    await expectAuditUnchanged(before);
  });

  it("企业单上别的 Member 做的企业标记：普通 Member POST 撤销 / 拉黑被 403，不写审计", async () => {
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
    const before = await auditList();

    for (const body of [
      new URLSearchParams({ jobId, scope: "org" }),
      new URLSearchParams({ jobId, scope: "org", intent: "block" }),
    ]) {
      const caught = await catchThrown(() =>
        route.action(actionArgs(body, { Cookie: cookie })),
      );
      expect(statusOf(caught)).toBe(403);
    }
    expect(await marksSnapshot(orgId)).toEqual({ "worker-1": "favorite" });
    await expectAuditUnchanged(before);
  });

  it("本人发布的企业单上的个人标记：scope=personal 撤销 → 302，不写审计（Job 是企业单也按个人名义算）", async () => {
    const { orgId, jobId, cookie } = await seedOwnOrgFavorite();
    await markAt("worker-1", "block", "2027-01-13T01:00:00Z");
    const before = await auditList();

    const result = await route.action(
      actionArgs(new URLSearchParams({ jobId, scope: "personal" }), {
        Cookie: cookie,
      }),
    );

    expect(statusOf(result)).toBe(302);
    expect(await marksSnapshot()).toEqual({});
    await expectAuditUnchanged(before);
  });
});

// #3710 回归：个人标记不再要求 Worker 的最近一张是个人单——最近一张是
// 本人发布的企业单时（个人拉黑后 Worker 接不到个人单，或 #3708 之前在
// 企业单上记在个人名下的旧行），这一行照样挂上这张 Job、可撤销 / 拉黑；
// 之前按「最近一张是个人单」才挂 Job，这一行永远没有按钮。表单用 scope
// 说明改的是哪一方的标记（个人行 personal、企业行 org），action 按它
// 读写，不再按 Job 所属方去猜（会把个人行撤到企业标记头上）。
describe("/requester/workers：个人标记挂在本人发布的企业单上（#3710）", () => {
  /** 个人、企业各一条标记，worker-1 的最近一张是本人发布的企业单：
   *  企业标记更早、个人标记更新（名单里个人行在前）。 */
  async function seedPersonalAndOrgMark(
    personal: "favorite" | "block",
    org: "favorite" | "block",
  ) {
    await seedActors();
    const { orgId, jobId } = await seedOrgJobForMarks("member");
    await markAt("worker-1", org, "2027-01-12T01:00:00Z", orgId, "requester-1");
    await markAt("worker-1", personal, "2027-01-13T01:00:00Z");
    return { orgId, jobId, cookie: await requesterCookie() };
  }

  const ORG_FAVORITE_ROW = (jobId: string) => ({
    scope: "org",
    kind: "favorite",
    markedAt: expect.any(String),
    jobId,
    title: "Garden tidy-up",
  });

  it("名单页：个人标记这一行挂上这张企业单、带撤销按钮；POST scope=personal 撤销后个人标记消失、企业标记不受影响", async () => {
    const { orgId, jobId, cookie } =
      await seedPersonalAndOrgMark("block", "favorite");

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    // 先断言两行都在：个人行（新，在前）与企业行都挂这张 Job。
    expect(data.rows).toEqual([
      {
        scope: "personal",
        kind: "block",
        markedAt: expect.any(String),
        jobId,
        title: "Garden tidy-up",
      },
      ORG_FAVORITE_ROW(jobId),
    ]);
    // 再断言按钮：个人行是拉黑，只有撤销；企业行是收藏，撤销 + 拉黑。
    const html = renderPage(data);
    const rows = bodyRows(html);
    expect(rows).toHaveLength(2);
    expect(rows[0][2].links).toEqual([
      { href: `/requester/jobs/${jobId}`, text: "Garden tidy-up" },
    ]);
    expect(rows[0][3].text).toBe("Remove");
    expect(rows[1][3].text).toBe("RemoveBlock");
    // 手机卡片同款：两行各一个撤销按钮。
    expect(html.split(">Remove</button>").length - 1).toBe(4);

    const result = await route.action(
      actionArgs(new URLSearchParams({ jobId, scope: "personal" }), {
        Cookie: cookie,
      }),
    );

    expect(statusOf(result)).toBe(302);
    expect(await marksSnapshot()).toEqual({});
    expect(await marksSnapshot(orgId)).toEqual({ "worker-1": "favorite" });
    // 名单页只剩企业标记那一行，仍可撤销、拉黑。
    const after = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(after.rows).toEqual([ORG_FAVORITE_ROW(jobId)]);
    expect(bodyRows(renderPage(after))[0][3].text).toBe("RemoveBlock");
  });

  it("表单带的 scope：个人行 personal、企业行 org；仍只带 jobId、不带 workerId（#739）", async () => {
    const { jobId, cookie } =
      await seedPersonalAndOrgMark("favorite", "favorite");

    const html = renderPage(await route.loader(loaderArgs({ Cookie: cookie })));

    // 表格两行（个人行、企业行各有 Remove / Block）后接手机卡片同款四份。
    const tableForms = [
      { jobIds: [jobId], scopes: ["personal"], intents: [], button: "Remove" },
      {
        jobIds: [jobId],
        scopes: ["personal"],
        intents: ["block"],
        button: "Block",
      },
      { jobIds: [jobId], scopes: ["org"], intents: [], button: "Remove" },
      { jobIds: [jobId], scopes: ["org"], intents: ["block"], button: "Block" },
    ];
    const infos = formInfos(html);
    expect(infos).toHaveLength(8);
    expect(infos).toEqual([...tableForms, ...tableForms]);
    expect(html).not.toContain('name="workerId"');
  });

  it("收藏的个人标记拉黑（scope=personal）：个人标记覆盖为 block，企业标记不变", async () => {
    const { orgId, jobId, cookie } =
      await seedPersonalAndOrgMark("favorite", "block");

    const data = await route.loader(loaderArgs({ Cookie: cookie }));
    expect(data.rows[0]).toEqual({
      scope: "personal",
      kind: "favorite",
      markedAt: expect.any(String),
      jobId,
      title: "Garden tidy-up",
    });
    expect(bodyRows(renderPage(data))[0][3].text).toBe("RemoveBlock");

    const result = await route.action(
      actionArgs(
        new URLSearchParams({ jobId, scope: "personal", intent: "block" }),
        { Cookie: cookie },
      ),
    );

    expect(statusOf(result)).toBe(302);
    expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
    expect(await marksSnapshot(orgId)).toEqual({ "worker-1": "block" });
  });

  it("这位 Worker 只有企业标记：POST scope=personal 撤销 / 拉黑 409，企业标记不变", async () => {
    await seedActors();
    const { orgId, jobId } = await seedOrgJobForMarks("member");
    await markAt(
      "worker-1",
      "favorite",
      "2027-01-12T01:00:00Z",
      orgId,
      "requester-1",
    );
    const cookie = await requesterCookie();

    for (const body of [
      new URLSearchParams({ jobId, scope: "personal" }),
      new URLSearchParams({ jobId, scope: "personal", intent: "block" }),
    ]) {
      const result = await route.action(
        actionArgs(body, { Cookie: cookie }),
      );
      expect(statusOf(result)).toBe(409);
    }
    expect(await marksSnapshot(orgId)).toEqual({ "worker-1": "favorite" });
    expect(await marksSnapshot()).toEqual({});
  });

  it("这位 Worker 只有个人标记、没有企业标记（#3708 之前记在个人名下的旧行）：这一行照样挂上本人企业单、可撤销", async () => {
    await seedActors();
    const { orgId, jobId } = await seedOrgJobForMarks("member");
    await markAt("worker-1", "favorite", "2027-01-13T01:00:00Z");
    const cookie = await requesterCookie();

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    // 先断言这一行挂上了 Job，再断言按钮（之前按查不到 Job 显示、没有
    // 按钮）。
    expect(data.rows).toEqual([
      {
        scope: "personal",
        kind: "favorite",
        markedAt: expect.any(String),
        jobId,
        title: "Garden tidy-up",
      },
    ]);
    expect(bodyRows(renderPage(data))[0][3].text).toBe("RemoveBlock");

    const result = await route.action(
      actionArgs(new URLSearchParams({ jobId, scope: "personal" }), {
        Cookie: cookie,
      }),
    );

    expect(statusOf(result)).toBe(302);
    expect(await marksSnapshot()).toEqual({});
    expect(await marksSnapshot(orgId)).toEqual({});
    expect((await route.loader(loaderArgs({ Cookie: cookie }))).rows).toEqual(
      [],
    );
  });

  it("这位 Worker 只有个人标记（挂本人企业单）：不带 scope / scope=org 的撤销 409，撤不到个人标记头上", async () => {
    await seedActors();
    const { orgId, jobId } = await seedOrgJobForMarks("member");
    await markAt("worker-1", "favorite", "2027-01-13T01:00:00Z");
    const cookie = await requesterCookie();

    for (const body of [
      new URLSearchParams({ jobId }),
      new URLSearchParams({ jobId, scope: "org" }),
    ]) {
      const result = await route.action(
        actionArgs(body, { Cookie: cookie }),
      );
      expect(statusOf(result)).toBe(409);
    }
    expect(await marksSnapshot()).toEqual({ "worker-1": "favorite" });
    expect(await marksSnapshot(orgId)).toEqual({});
  });

  describe("scope 出现但不是 \"personal\" / \"org\"：400，两边的标记都不变", () => {
    /** 固定前置：挂本人企业单的个人收藏标记 + 企业收藏标记；提交
     *  makeBody(jobId) 得到的表单，断言 400 且两边的标记都不变。 */
    async function expect400(
      makeBody: (jobId: string) => URLSearchParams | FormData,
    ) {
      const { orgId, jobId, cookie } =
        await seedPersonalAndOrgMark("favorite", "favorite");

      const caught = await catchThrown(() =>
        route.action(actionArgs(makeBody(jobId), { Cookie: cookie })),
      );

      expect(statusOf(caught)).toBe(400);
      expect(await marksSnapshot()).toEqual({ "worker-1": "favorite" });
      expect(await marksSnapshot(orgId)).toEqual({ "worker-1": "favorite" });
    }

    it.each([
      { label: "大写 PERSONAL", value: "PERSONAL" },
      { label: "首字母大写的 Personal", value: "Personal" },
      { label: "首带空格的 personal", value: " personal" },
      { label: "尾随空格的 org", value: "org " },
      { label: "尾随 CRLF 的 org", value: "org\r\n" },
      { label: "夹 NUL 的 org", value: "or\u0000g" },
      { label: "全角 ｐｅｒｓｏｎａｌ", value: "ｐｅｒｓｏｎａｌ" },
      { label: "别的所属方名字 organization", value: "organization" },
    ])(`近形值：$label`, async ({ value }) => {
      await expect400(
        (jobId) => new URLSearchParams({ jobId, scope: value }),
      );
    });

    it.each(allMaliciousStrings)(
      "恶意字符串：$label",
      async ({ value }) => {
        await expect400(
          (jobId) => new URLSearchParams({ jobId, scope: value }),
        );
      },
    );

    it.each([
      { label: "两个都是 \"personal\"", values: ["personal", "personal"] },
      { label: "一个 personal 一个 org", values: ["personal", "org"] },
    ])("重复的 scope 字段（$label）", async ({ values }) => {
      await expect400((jobId) => {
        const body = new URLSearchParams({ jobId });
        for (const value of values) {
          body.append("scope", value);
        }
        return body;
      });
    });

    it("scope 以文件形式提交（File）", async () => {
      await expect400((jobId) => {
        const form = new FormData();
        form.append("jobId", jobId);
        form.append("scope", new File(["personal"], "scope"));
        return form;
      });
    });

    it.each(nonStrings)("非字符串：$label", async ({ value }) => {
      // 表单字段只能是字符串或 File：数组按多个同名字段提交（重复，本来
      // 就是 400），null / undefined 按缺字段（下一条用例），其余按浏览器
      // 的字符串化提交。
      if (Array.isArray(value)) {
        await expect400((jobId) => {
          const form = new FormData();
          form.append("jobId", jobId);
          for (const item of value) {
            form.append("scope", String(item));
          }
          return form;
        });
      } else if (value !== null && value !== undefined) {
        const text = String(value);
        await expect400(
          (jobId) => new URLSearchParams({ jobId, scope: text }),
        );
      }
    });

    it("缺 scope 字段：按这张 Job 的所属方处理（#3710 之前渲染的旧表单）", async () => {
      // 旧表单里个人行只挂个人单，挂这张企业单的行只能是企业标记行——
      // 按企业名义撤销，不碰个人标记。
      const { orgId, jobId, cookie } =
        await seedPersonalAndOrgMark("favorite", "favorite");

      const result = await route.action(
        actionArgs(new URLSearchParams({ jobId }), { Cookie: cookie }),
      );

      expect(statusOf(result)).toBe(302);
      expect(await marksSnapshot()).toEqual({ "worker-1": "favorite" });
      expect(await marksSnapshot(orgId)).toEqual({});
    });
  });

  // #3896：企业标记挂的是「本人在该 Organization 名下发布的最近一张」，
  // 按 (Worker, 所属方) 各取，不再随这位 Worker 的全局最近一张走——
  // Worker 先被打企业标记、之后又接了本人的个人单时，企业标记这一行
  // 不能消失，也不能因此撤不掉。
  describe("企业标记不随本人个人单消失（#3896）", () => {
    /** worker-1 接一张本人的个人单（slot 1，与 seedOrgJobForMarks 的企业单
     *  时间窗错开），Grab 时刻晚于那张企业单（09:00）。 */
    async function seedLaterPersonalJob(): Promise<string> {
      const repo = workerRouteState.repo!;
      const job = await seedOpenJob(repo, undefined, {
        slot: 1,
        content: { title: "Gutter clean", text: "Mow the lawn", lang: "en" },
      });
      expect(
        await repo.claimJob(
          job.id,
          "worker-1",
          new Date("2027-01-10T10:00:00Z"),
        ),
      ).toBeDefined();
      return job.id;
    }

    /** 企业标记在前，之后 worker-1 又接了本人的个人单，再打个人标记
     *  （个人标记更新，名单里个人行在前）。本人在该 Organization 是
     *  Admin，企业行可以撤销。 */
    async function seedOrgMarkThenPersonalJob(
      personal: "favorite" | "block",
      org: "favorite" | "block",
    ) {
      await seedActors();
      const { orgId, jobId } = await seedOrgJobForMarks("admin");
      await markAt(
        "worker-1",
        org,
        "2027-01-12T01:00:00Z",
        orgId,
        "requester-1",
      );
      const personalJobId = await seedLaterPersonalJob();
      await markAt("worker-1", personal, "2027-01-14T01:00:00Z");
      return { orgId, jobId, personalJobId, cookie: await requesterCookie() };
    }

    /** 名单页的两行：个人行挂个人单、企业行挂企业单（各按 kind）。 */
    function expectedRows(
      personal: "favorite" | "block",
      org: "favorite" | "block",
      personalJobId: string,
      jobId: string,
    ) {
      return [
        {
          scope: "personal",
          kind: personal,
          markedAt: expect.any(String),
          jobId: personalJobId,
          title: "Gutter clean",
        },
        {
          scope: "org",
          kind: org,
          markedAt: expect.any(String),
          jobId,
          title: "Garden tidy-up",
        },
      ];
    }

    it("Worker 先被打企业标记、后接本人个人单：企业标记这一行仍在，挂企业单、带撤销按钮（#3896）", async () => {
      const { orgId, jobId, personalJobId, cookie } =
        await seedOrgMarkThenPersonalJob("block", "favorite");
      // 前提：这位 Worker 全局最近一张已是后接的个人单——拿全局最近
      // 一张比 orgId 的旧口径下，企业标记整条不进名单。
      const repo = workerRouteState.repo!;
      expect(
        (await repo.listLatestJobsForWorkers("requester-1", ["worker-1"], [orgId]))
          .get("worker-1")?.jobId,
      ).toBe(personalJobId);

      const data = await route.loader(loaderArgs({ Cookie: cookie }));

      expect(data.rows).toEqual(
        expectedRows("block", "favorite", personalJobId, jobId),
      );
      // 渲染：先断言企业标记这一行存在且唯一（按它链到的企业单找），再
      // 断言它的标题链接与撤销、拉黑按钮。
      const html = renderPage(data);
      const rows = bodyRows(html);
      expect(rows).toHaveLength(2);
      const orgRows = rows.filter((cells) =>
        cells[2].links.some((link) => link.href === `/requester/jobs/${jobId}`),
      );
      expect(orgRows).toHaveLength(1);
      expect(orgRows[0][2].links).toEqual([
        { href: `/requester/jobs/${jobId}`, text: "Garden tidy-up" },
      ]);
      expect(orgRows[0][3].text).toBe("RemoveBlock");
      // 个人行挂个人单、只有撤销（拉黑行没有拉黑按钮）。
      expect(rows[0][2].links).toEqual([
        { href: `/requester/jobs/${personalJobId}`, text: "Gutter clean" },
      ]);
      expect(rows[0][3].text).toBe("Remove");
      // 企业行的表单（表格 + 手机卡片各一份撤销、一份拉黑）：jobId 是
      // 企业单、scope 是 org。
      const orgForms = formInfos(html).filter((form) =>
        form.jobIds.includes(jobId),
      );
      expect(orgForms).toEqual([
        { jobIds: [jobId], scopes: ["org"], intents: [], button: "Remove" },
        { jobIds: [jobId], scopes: ["org"], intents: ["block"], button: "Block" },
        { jobIds: [jobId], scopes: ["org"], intents: [], button: "Remove" },
        { jobIds: [jobId], scopes: ["org"], intents: ["block"], button: "Block" },
      ]);
    });

    it("撤销这一行企业标记（scope=org）：302，企业标记被删、审计多一条；个人标记不受影响（#3896）", async () => {
      const { orgId, jobId, personalJobId, cookie } =
        await seedOrgMarkThenPersonalJob("block", "favorite");
      const assignments = await workerRouteState.repo!.listAssignmentsForJobs([
        jobId,
      ]);
      expect(assignments).toHaveLength(1);
      const before = await auditList();

      const result = await route.action(
        actionArgs(new URLSearchParams({ jobId, scope: "org" }), {
          Cookie: cookie,
        }),
      );

      expect(statusOf(result)).toBe(302);
      expect(await marksSnapshot(orgId)).toEqual({});
      expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
      await expectOneMoreAudit(before, {
        actor: { kind: "user", userId: "requester-1" },
        action: "requesterMark.remove",
        subject: { type: "user", id: "worker-1" },
        object: { type: "assignment", id: assignments[0].id },
        scopeOrganizationId: orgId,
        reason: null,
      });
      // 名单页只剩个人标记这一行，仍挂个人单、仍可撤销。
      const after = await route.loader(loaderArgs({ Cookie: cookie }));
      expect(after.rows).toEqual([
        expectedRows("block", "favorite", personalJobId, jobId)[0],
      ]);
      const rowsAfter = bodyRows(renderPage(after));
      expect(rowsAfter).toHaveLength(1);
      expect(rowsAfter[0][3].text).toBe("Remove");
    });

    // #3710 之前渲染的旧表单不带 scope：这张 Job 是企业单，按企业名义撤。
    it("不带 scope 提交企业单：撤销的也是企业标记，302，个人标记不受影响", async () => {
      const { orgId, jobId, personalJobId, cookie } =
        await seedOrgMarkThenPersonalJob("favorite", "block");

      const result = await route.action(
        actionArgs(new URLSearchParams({ jobId }), { Cookie: cookie }),
      );

      expect(statusOf(result)).toBe(302);
      expect(await marksSnapshot(orgId)).toEqual({});
      expect(await marksSnapshot()).toEqual({ "worker-1": "favorite" });
      expect(
        (await route.loader(loaderArgs({ Cookie: cookie }))).rows,
      ).toEqual([expectedRows("favorite", "block", personalJobId, jobId)[0]]);
    });

    it("企业标记挂在企业单上时收藏行拉黑（scope=org）：企业标记覆盖为 block，个人标记不变", async () => {
      const { orgId, jobId, cookie } =
        await seedOrgMarkThenPersonalJob("block", "favorite");

      const result = await route.action(
        actionArgs(
          new URLSearchParams({ jobId, scope: "org", intent: "block" }),
          { Cookie: cookie },
        ),
      );

      expect(statusOf(result)).toBe(302);
      expect(await marksSnapshot(orgId)).toEqual({ "worker-1": "block" });
      expect(await marksSnapshot()).toEqual({ "worker-1": "block" });
    });

    // 页面过期的判定同口径：企业行比的是「这位 Worker 在该 Organization
    // 下最近一张」，不是全局最近一张（个人单更新不算过期）。
    it("页面过期（企业行）：同一 Organization 里这位 Worker 后来又接了本人发布的更晚的企业单，用旧 jobId 提交 409，两边的标记都不变", async () => {
      const { orgId, jobId: olderJobId, personalJobId, cookie } =
        await seedOrgMarkThenPersonalJob("favorite", "block");
      const repo = workerRouteState.repo!;
      const newer = await seedOpenJob(repo, undefined, {
        requesterId: orgId,
        publishedBy: "requester-1",
        slot: 2,
      });
      expect(
        await repo.claimJob(
          newer.id,
          "worker-1",
          new Date("2027-01-10T13:00:00Z"),
        ),
      ).toBeDefined();
      // 前提：名单页企业行挂的是同一 Organization 里更晚的那张企业单；个人
      // 行挂全局最近一张，现在也是这张企业单（#3710），两行靠 scope 区分。
      const rows = [
        {
          scope: "personal",
          kind: "favorite",
          markedAt: expect.any(String),
          jobId: newer.id,
          title: "Garden tidy-up",
        },
        {
          scope: "org",
          kind: "block",
          markedAt: expect.any(String),
          jobId: newer.id,
          title: "Garden tidy-up",
        },
      ];
      expect((await route.loader(loaderArgs({ Cookie: cookie }))).rows).toEqual(
        rows,
      );

      // 企业行用旧的企业单 jobId 提交（带、不带 scope）都过期；个人行照旧
      // 按全局最近一张判：它之前挂的个人单已不是最近一张，同样过期。
      for (const body of [
        new URLSearchParams({ jobId: olderJobId, scope: "org" }),
        new URLSearchParams({ jobId: olderJobId }),
        new URLSearchParams({ jobId: personalJobId, scope: "personal" }),
      ]) {
        const result = await route.action(
          actionArgs(body, { Cookie: cookie }),
        );
        expect(statusOf(result)).toBe(409);
        expect((result as { data?: unknown }).data).toEqual({
          conflict: true,
        });
      }
      expect(await marksSnapshot(orgId)).toEqual({ "worker-1": "block" });
      expect(await marksSnapshot()).toEqual({ "worker-1": "favorite" });
      // 用页面上那一行挂的 jobId 提交才撤销得掉，个人标记不受影响。
      const ok = await route.action(
        actionArgs(new URLSearchParams({ jobId: newer.id, scope: "org" }), {
          Cookie: cookie,
        }),
      );
      expect(statusOf(ok)).toBe(302);
      expect(await marksSnapshot(orgId)).toEqual({});
      expect(await marksSnapshot()).toEqual({ "worker-1": "favorite" });
      // 名单页只剩个人标记这一行，仍挂这张企业单、仍可撤销、可拉黑（#3710）。
      const after = await route.loader(loaderArgs({ Cookie: cookie }));
      expect(after.rows).toEqual([rows[0]]);
      const rowsAfter = bodyRows(renderPage(after));
      expect(rowsAfter).toHaveLength(1);
      expect(rowsAfter[0][3].text).toBe("RemoveBlock");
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
      scope: "personal",
      jobId: "job-3033-a",
      title: "Fence repair",
    },
    {
      kind: "block",
      markedAt: "2027-01-13, 09:30",
      scope: "personal",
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
