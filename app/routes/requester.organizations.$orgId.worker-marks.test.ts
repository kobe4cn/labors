// /requester/organizations/:orgId/worker-marks 的 loader 与页面契约（#3918，
// #3711 拆 1）：Org Admin 只读地查看本 Organization 名下的 Favorite / Block。
// 1. 门禁（页面与 .data 请求）：未登录 302 到 /login；普通 Member、非成员、
//    别的 Organization 的管理员、Worker、Operator（finance / general / 空
//    权限 / 脏权限）、不存在的 orgId、恶意 orgId 都是 403（不区分不存在与
//    无权），不读标记。
// 2. 内容：成员在企业单上做的标记各一行——类型、标记人（显示名，没设的
//    显示「未设置名称」）、标记时间、认出这位 Worker 的企业单标题；做标记
//    的成员之后被移出企业，这一行照常在、标记人照常显示；个人单上的标记
//    （owner 是成员本人）不在列表里；认不出人的行（这位 Worker 在本企业
//    没有未放弃的企业单）企业单一栏是占位、不带链接；标记人查不到显示
//    占位、不报错。loader 数据与页面都不带 workerId（ADR 0013）。
// 3. 查库次数固定：门禁、标记、标记人、认人的企业单各一次，2 条与 5 条
//    标记时相同；响应头 private, no-store。
import { randomUUID } from "node:crypto";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { OperatorPermission, User } from "../core/ports";
import type { RequesterMarkKind } from "../core/ports/open-phase";
import {
  allMaliciousStrings,
  type MaliciousCase,
} from "../test/malicious-inputs";
import {
  headingTagsByName,
  linkHrefsByName,
  unescapeEntities,
} from "../test/markup";
import {
  catchThrown,
  resetWorkerRouteState,
  seedOpenJob,
  seedWorkerRouteUsers,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";
import type { Route } from "./+types/requester.organizations.$orgId.worker-marks";

import { commandsFor } from "../auth/commands";
import { commitLogin } from "../auth/session.server";
import {
  getServerMarketplace,
  getServerOrganizations,
} from "../core/marketplace.server";
import * as route from "./requester.organizations.$orgId.worker-marks";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

beforeEach(() => {
  resetWorkerRouteState();
});

afterEach(() => {
  vi.useRealTimers();
});

async function loadRoute() {
  return {
    loader: route.loader,
    commitLogin,
  };
}

function loaderArgs(
  orgId: string,
  headers: Record<string, string> = {},
  options: { dataRequest?: boolean } = {},
): Route.LoaderArgs {
  const suffix = options.dataRequest ? ".data" : "";
  const encoded = encodeURIComponent(orgId);
  return {
    request: new Request(
      `http://x/requester/organizations/${encoded}/worker-marks${suffix}`,
      { headers },
    ),
    params: { orgId },
    context: {},
  } as Route.LoaderArgs;
}

/**
 * 建演示数据：requester-1 是 org 的管理员（没设显示名），requester-member
 * 是 org 的普通 Member（设了显示名「有名字的成员」）；另有非成员、别的
 * Organization 的管理员（members.test 的 seedOrgActors 没有这一类，这里补）。
 */
async function seedOrgActors() {
  const repo = workerRouteState.repo!;
  await seedWorkerRouteUsers(repo);
  await repo.createUser({
    id: "operator-2",
    phone: "+64210000005",
    role: "operator",
    operatorPermission: "general",
  });
  const member = await repo.createUser({
    id: "requester-member",
    phone: "+64210000011",
    role: "requester",
    displayName: "有名字的成员",
  });
  await repo.createUser({
    id: "requester-outsider",
    phone: "+64210000012",
    role: "requester",
  });
  const otherAdmin = await repo.createUser({
    id: "requester-other-admin",
    phone: "+64210000013",
    role: "requester",
  });
  const org = await repo.createOrganizationWithAdmin(
    {
      name: "Harbour Trades Ltd",
      nzbn: "9429035681278",
      createdAt: new Date("2026-06-01T08:00:00Z"),
    },
    "requester-1",
  );
  await repo.addOrganizationMember({
    orgId: org.id,
    userId: member.id,
    role: "member",
  });
  const otherOrg = await repo.createOrganizationWithAdmin(
    {
      name: "Other Ltd",
      nzbn: "9429035681279",
      createdAt: new Date("2026-06-01T08:00:00Z"),
    },
    otherAdmin.id,
  );
  return { org, member, otherOrg, otherAdmin };
}

/** 在指定时刻执行 fn：仓库用 new Date() 记标记时间，拨钟才能造出先后。 */
async function at<T>(moment: string, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(moment));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

/**
 * actor 在 moment 这一刻给 workerId 打标记，走真实命令；给了 orgId 是以
 * 企业名义（#3708：企业单上的标记记在企业名下、标记人是操作者），不给是
 * 个人名义（记在本人名下）。
 */
async function markAs(
  actor: User,
  workerId: string,
  kind: RequesterMarkKind,
  moment: string,
  orgId?: string,
): Promise<void> {
  await at(moment, () =>
    commandsFor(
      actor,
      getServerMarketplace(),
      getServerOrganizations(),
    ).markWorker(
      workerId,
      kind,
      orgId === undefined ? undefined : { onBehalfOf: orgId },
    ),
  );
}

/**
 * ownerId 名下、已被 workerId 接下（未放弃）的一张 Job：仓库层 claim，不走
 * 抢单校验。ownerId 传成员本人是个人单；传 orgId 并带 publishedBy（发布的
 * 成员）是企业单——管理页靠它认人（#3662 已拍板：用这位 Worker 在本企业
 * 最近的一张企业单认人，不下发 workerId）。
 */
async function seedJobDoneBy(
  ownerId: string,
  workerId: string,
  title: string,
  slot: number,
  publishedBy?: string,
): Promise<string> {
  const repo = workerRouteState.repo!;
  const job = await seedOpenJob(repo, undefined, {
    slot,
    requesterId: ownerId,
    ...(publishedBy === undefined ? {} : { publishedBy }),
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

type LoaderData = Awaited<ReturnType<typeof route.loader>>;

function renderPage(orgId: string, hydration: LoaderData): string {
  const Stub = createRoutesStub([
    {
      id: "page",
      path: "/requester/organizations/:orgId/worker-marks",
      Component: route.default as ComponentType,
    },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: [
        `/requester/organizations/${encodeURIComponent(orgId)}/worker-marks`,
      ],
      hydrationData: { loaderData: { page: hydration } },
    }),
  );
}

// #3305 起双布局：同一份列表在表格（hidden md:block）与手机卡片
//（md:hidden）各渲染一次——表格断言用 tablePart（卡片列表之前的段落），
// 卡片断言用 cardList（列表不存在时断言失败，不会空过）。

/** 卡片列表（md:hidden）之前的整段 HTML：PageHeader 与表格容器。 */
function tablePart(html: string): string {
  return html.split('<ul class="flex flex-col gap-3 md:hidden">')[0]!;
}

/** 手机卡片列表的内部 HTML。 */
function cardList(html: string): string {
  const ul = /<ul class="flex flex-col gap-3 md:hidden">([\s\S]*?)<\/ul>/.exec(
    html,
  );
  expect(ul, "md:hidden 卡片列表存在").not.toBeNull();
  return ul![1]!;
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
    [...tr[1]!.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((td) => ({
      text: textOf(td[1]!),
      links: [...td[1]!.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(
        (a) => ({
          href: /href="([^"]*)"/.exec(a[1]!)?.[1] ?? "",
          text: textOf(a[2]!),
        }),
      ),
    })),
  );
}

/** 表头四列（en）。 */
const EN_HEADERS = ["Mark", "Marked by", "Marked on", "Organization job"];

/** loader 一次读取经过的仓库方法（门禁、标记、标记人、认人的企业单）。 */
const QUERY_METHODS = [
  "getOrganizationMember",
  "listRequesterMarks",
  "getUsersByIds",
  "listLatestJobsForWorkers",
] as const;

describe("/requester/organizations/:orgId/worker-marks loader：门禁", () => {
  it.each([
    { label: "页面请求", dataRequest: false },
    { label: ".data 请求", dataRequest: true },
  ])(
    "未登录（$label）：302 到 /login，Location 带回跳地址",
    async ({ dataRequest }) => {
      const { loader } = await loadRoute();
      const { org } = await seedOrgActors();

      const caught = await catchThrown(() =>
        loader(loaderArgs(org.id, {}, { dataRequest })),
      );

      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(/^\/login/);
      expect(response.headers.get("Location")).toContain(
        encodeURIComponent(`/requester/organizations/${org.id}/worker-marks`),
      );
    },
  );

  it.each([
    { label: "普通成员（非管理员）", userId: "requester-member" },
    { label: "非成员 Requester", userId: "requester-outsider" },
    { label: "别的 Organization 的管理员", userId: "requester-other-admin" },
    { label: "Worker", userId: "worker-1" },
    { label: "Operator（finance）", userId: "operator-1" },
    { label: "Operator（general）", userId: "operator-2" },
  ])("$label：页面请求与 .data 请求都是 403，不读标记", async ({ userId }) => {
    const { loader, commitLogin } = await loadRoute();
    const { org, member } = await seedOrgActors();
    // 企业名下有一条标记：门禁失守时它会被带出去。
    await markAs(member, "worker-1", "block", "2027-01-08T09:30:00.000Z", org.id);
    const cookie = await commitLogin(new Request("http://x/"), userId);
    const listMarks = vi.spyOn(workerRouteState.repo!, "listRequesterMarks");

    for (const dataRequest of [false, true]) {
      const caught = await catchThrown(() =>
        loader(loaderArgs(org.id, { Cookie: cookie }, { dataRequest })),
      );

      expect(
        (caught as { init?: ResponseInit }).init?.status,
        `${userId} dataRequest=${String(dataRequest)}`,
      ).toBe(403);
    }
    expect(listMarks).not.toHaveBeenCalled();
  });

  it("Operator 权限列为空值或脏值（大小写 / 空格 / 未知值）：页面与 .data 请求均为 403", async () => {
    const { loader, commitLogin } = await loadRoute();
    const { org } = await seedOrgActors();
    const repo = workerRouteState.repo!;
    await repo.createUser({
      id: "op-empty",
      phone: "+64210000021",
      role: "operator",
    });
    const emptyCookie = await commitLogin(new Request("http://x/"), "op-empty");
    for (const dataRequest of [false, true]) {
      const caught = await catchThrown(() =>
        loader(loaderArgs(org.id, { Cookie: emptyCookie }, { dataRequest })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }

    // 模拟数据库存在绕过校验的脏权限列值（大小写不同 / 带空格 / 未知值）。
    const baseOp = (await repo.getUser("operator-1"))!;
    const opCookie = await commitLogin(new Request("http://x/"), "operator-1");
    for (const dirty of ["FINANCE", " finance ", "superadmin"]) {
      const spy = vi.spyOn(repo, "getUser").mockResolvedValue({
        ...baseOp,
        operatorPermission: dirty as OperatorPermission,
      });
      try {
        for (const dataRequest of [false, true]) {
          const caught = await catchThrown(() =>
            loader(loaderArgs(org.id, { Cookie: opCookie }, { dataRequest })),
          );
          expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
        }
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("不存在的 orgId（合法 UUID）：管理员请求页面与 .data 均为 403", async () => {
    const { loader, commitLogin } = await loadRoute();
    await seedOrgActors();
    const missingId = randomUUID();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    for (const dataRequest of [false, true]) {
      const caught = await catchThrown(() =>
        loader(loaderArgs(missingId, { Cookie: cookie }, { dataRequest })),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  it.each(allMaliciousStrings)(
    "恶意 orgId $label：403 且不碰库（不查成员关系、不读标记）",
    async ({ value }: MaliciousCase<string>) => {
      const { loader, commitLogin } = await loadRoute();
      await seedOrgActors();
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const repo = workerRouteState.repo!;
      const getMember = vi.spyOn(repo, "getOrganizationMember");
      const listMarks = vi.spyOn(repo, "listRequesterMarks");

      const caught = await catchThrown(() =>
        loader(loaderArgs(value, { Cookie: cookie })),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect(getMember).not.toHaveBeenCalled();
      expect(listMarks).not.toHaveBeenCalled();
    },
  );
});

describe("/requester/organizations/:orgId/worker-marks：名单内容", () => {
  it("成员在企业单上拉黑工人后，管理员打开管理页看到这一行：标记类型、标记人、标记时间与企业单标题", async () => {
    const { loader, commitLogin } = await loadRoute();
    const { org, member } = await seedOrgActors();
    const jobId = await seedJobDoneBy(
      org.id,
      "worker-1",
      "Move a fridge",
      0,
      member.id,
    );
    await markAs(member, "worker-1", "block", "2027-01-08T09:30:00.000Z", org.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));

    // 标记时间按界面语言在服务端格式化（奥克兰时间，UTC 09:30 = 22:30）。
    // 行只带类型、标记时间、标记人的显示名与认人的企业单的 id 和标题。
    expect(data).toEqual({
      lang: "en",
      marks: [
        {
          kind: "block",
          markedAt: "8 Jan 2027, 10:30 pm",
          markedByUser: { displayName: "有名字的成员" },
          jobId,
          jobTitle: "Move a fridge",
        },
      ],
    });
    // .data 请求与页面请求带同一份数据。
    expect(
      await loader(loaderArgs(org.id, { Cookie: cookie }, { dataRequest: true })),
    ).toEqual(data);
    // 浏览器标签页标题随界面语言。
    expect(route.meta({ loaderData: data } as never)).toEqual([
      { title: "Worker marks · Worko" },
    ]);

    const html = renderPage(org.id, data);

    // 页面标题（h1）与四列表头按元素断言（#1101）。
    expect(headingTagsByName(html, 1, "Worker marks")).toHaveLength(1);
    for (const header of EN_HEADERS) {
      expect(tablePart(html), header).toContain(`>${header}</th>`);
    }
    // 表格正文恰好一行、四个单元格；企业单标题链到工单详情页。
    expect(bodyRows(tablePart(html))).toEqual([
      [
        { text: "Block", links: [] },
        { text: "有名字的成员", links: [] },
        { text: "8 Jan 2027, 10:30 pm", links: [] },
        {
          text: "Move a fridge",
          links: [
            { href: `/requester/jobs/${jobId}`, text: "Move a fridge" },
          ],
        },
      ],
    ]);
    // 手机卡片（md:hidden）同一行的四个字段。
    const card = cardList(html);
    expect(card.match(/<li\b/g)).toHaveLength(1);
    for (const text of [
      "Block",
      "有名字的成员",
      "8 Jan 2027, 10:30 pm",
      "Move a fridge",
    ]) {
      expect(card, text).toContain(text);
    }
    expect(linkHrefsByName(card, "Move a fridge")).toEqual([
      `/requester/jobs/${jobId}`,
    ]);

    // 不下发 workerId（ADR 0013、#739）：上面已证明这一行认出的企业单就是
    // worker-1 接的那张；loader 数据与整页 HTML 里都没有这位 Worker 的账号 id。
    expect(JSON.stringify(data)).not.toContain("worker-1");
    expect(html).not.toContain("worker-1");
  });

  it("把做标记的成员移出企业后，这一行仍然显示，标记人照常显示", async () => {
    const { loader, commitLogin } = await loadRoute();
    const repo = workerRouteState.repo!;
    const { org, member } = await seedOrgActors();
    const jobId = await seedJobDoneBy(
      org.id,
      "worker-1",
      "Move a fridge",
      0,
      member.id,
    );
    await markAs(member, "worker-1", "block", "2027-01-08T09:30:00.000Z", org.id);
    const admin = (await repo.getUser("requester-1"))!;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const row = {
      kind: "block",
      markedAt: "8 Jan 2027, 10:30 pm",
      markedByUser: { displayName: "有名字的成员" },
      jobId,
      jobTitle: "Move a fridge",
    };
    const before = await loader(loaderArgs(org.id, { Cookie: cookie }));
    expect(before.marks).toEqual([row]);

    // 管理员把这位成员移出企业（走真实命令：只删成员关系那一行，标记上
    // 记下的标记人没有外键、不跟着删）。
    await commandsFor(
      admin,
      getServerMarketplace(),
      getServerOrganizations(),
    ).removeOrganizationMember(org.id, member.id);
    expect(await repo.getOrganizationMember(org.id, member.id)).toBeUndefined();

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));
    expect(data.marks).toEqual([row]);

    const html = renderPage(org.id, data);
    const cells = bodyRows(tablePart(html));
    expect(cells).toHaveLength(1);
    expect(cells[0]).toEqual([
      { text: "Block", links: [] },
      { text: "有名字的成员", links: [] },
      { text: "8 Jan 2027, 10:30 pm", links: [] },
      {
        text: "Move a fridge",
        links: [{ href: `/requester/jobs/${jobId}`, text: "Move a fridge" }],
      },
    ]);
  });

  it("个人单上的标记（owner 是成员本人）不出现在列表里", async () => {
    const { loader, commitLogin } = await loadRoute();
    const repo = workerRouteState.repo!;
    const { org, member } = await seedOrgActors();
    const admin = (await repo.getUser("requester-1"))!;
    // 成员与管理员各在自己的个人单上标了 worker-2（都记在本人名下），
    // 时间比企业标记晚——列表按时间倒序，混进来的话会排在最前面。
    await seedJobDoneBy(member.id, "worker-2", "Personal move", 0);
    await markAs(member, "worker-2", "favorite", "2027-01-09T09:30:00.000Z");
    await seedJobDoneBy(admin.id, "worker-2", "Personal move", 1);
    await markAs(admin, "worker-2", "block", "2027-01-09T10:30:00.000Z");
    // 对照：成员以企业名义在企业单上标的一条（更早）。
    await seedJobDoneBy(org.id, "worker-1", "Move a fridge", 2, member.id);
    await markAs(member, "worker-1", "block", "2027-01-08T09:30:00.000Z", org.id);
    // 对照组成立：两条个人标记确实各自记在本人名下。
    expect((await repo.listRequesterMarks(member.id)).map((m) => m.kind)).toEqual(
      ["favorite"],
    );
    expect((await repo.listRequesterMarks(admin.id)).map((m) => m.kind)).toEqual([
      "block",
    ]);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));

    expect(
      data.marks.map((row) => [
        row.kind,
        row.markedByUser?.displayName,
        row.jobTitle,
      ]),
    ).toEqual([["block", "有名字的成员", "Move a fridge"]]);
    const html = renderPage(org.id, data);
    const cells = bodyRows(tablePart(html));
    expect(cells).toHaveLength(1);
    expect(cells[0]!.map((cell) => cell.text)).toEqual([
      "Block",
      "有名字的成员",
      "8 Jan 2027, 10:30 pm",
      "Move a fridge",
    ]);
    expect(cardList(html).match(/<li\b/g)).toHaveLength(1);
  });

  it("认不出人的行（这位 Worker 在本企业没有未放弃的企业单）：企业单一栏显示占位、不带链接", async () => {
    const { loader, commitLogin } = await loadRoute();
    const { org, member } = await seedOrgActors();
    // worker-2 有企业标记，但名下没有本企业的 Job（例如接的那张之后放弃了）。
    await markAs(member, "worker-2", "favorite", "2027-01-08T09:30:00.000Z", org.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));

    expect(data.marks).toEqual([
      {
        kind: "favorite",
        markedAt: "8 Jan 2027, 10:30 pm",
        markedByUser: { displayName: "有名字的成员" },
        jobId: null,
        jobTitle: null,
      },
    ]);

    const html = renderPage(org.id, data);
    // 类型、标记人、标记时间照常；企业单一栏是固定文案、没有链接。
    expect(bodyRows(tablePart(html))).toEqual([
      [
        { text: "Favorite", links: [] },
        { text: "有名字的成员", links: [] },
        { text: "8 Jan 2027, 10:30 pm", links: [] },
        { text: "No organization job to show", links: [] },
      ],
    ]);
    const card = cardList(html);
    expect(card.match(/<li\b/g)).toHaveLength(1);
    expect(textOf(card)).toContain("No organization job to show");
    expect(linkHrefsByName(html, "No organization job to show")).toEqual([]);
  });

  it("标记人：没设显示名的显示「未设置名称」；查不到标记人（早期行没记、账号已不存在）显示「未知成员」、不报错；新标的在前", async () => {
    const { loader, commitLogin } = await loadRoute();
    const repo = workerRouteState.repo!;
    const { org, member } = await seedOrgActors();
    const admin = (await repo.getUser("requester-1"))!;
    await repo.createUser({
      id: "worker-3",
      phone: "+64210000006",
      role: "worker",
    });
    // 按时间先后写三条：
    // ① #3707 之前写入的行：没有记标记人。
    await at("2027-01-06T09:30:00.000Z", () =>
      repo.setRequesterMark(org.id, "worker-1", "block", null),
    );
    // ② 做标记的账号已经不存在。
    await at("2027-01-07T09:30:00.000Z", () =>
      repo.setRequesterMark(org.id, "worker-2", "favorite", "requester-gone"),
    );
    // ③ 管理员自己标的（requester-1 没设显示名）。
    await markAs(admin, "worker-3", "block", "2027-01-08T09:30:00.000Z", org.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));

    // 倒序：③ ② ①。
    expect(
      data.marks.map((row) => [
        row.kind,
        row.markedByUser === null ? "unknown" : row.markedByUser.displayName,
        row.markedAt,
      ]),
    ).toEqual([
      ["block", undefined, "8 Jan 2027, 10:30 pm"],
      ["favorite", "unknown", "7 Jan 2027, 10:30 pm"],
      ["block", "unknown", "6 Jan 2027, 10:30 pm"],
    ]);

    const html = renderPage(org.id, data);
    expect(
      bodyRows(tablePart(html)).map((cells) => cells.map((cell) => cell.text)),
    ).toEqual([
      ["Block", "No name set", "8 Jan 2027, 10:30 pm", "No organization job to show"],
      ["Favorite", "Unknown member", "7 Jan 2027, 10:30 pm", "No organization job to show"],
      ["Block", "Unknown member", "6 Jan 2027, 10:30 pm", "No organization job to show"],
    ]);
    const card = cardList(html);
    expect(card.match(/<li\b/g)).toHaveLength(3);
    expect(textOf(card)).toContain("No name set");
    expect(textOf(card).split("Unknown member")).toHaveLength(3);
  });

  it("没有标记时显示空状态：标题与说明，没有表格与卡片", async () => {
    const { loader, commitLogin } = await loadRoute();
    const { org } = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));
    expect(data.marks).toEqual([]);

    const html = renderPage(org.id, data);
    expect(headingTagsByName(html, 1, "Worker marks")).toHaveLength(1);
    // 空状态的标题与说明各是一个段落元素（说明里的撇号渲染时被转义）。
    expect(html).toContain(">No worker marks yet</p>");
    expect(unescapeEntities(html)).toContain(
      "<p class=\"text-sm text-muted-foreground\">Marks that members make on this Organization's jobs will show up here.</p>",
    );
    expect(html).not.toContain("<table");
    expect(html).not.toContain("<ul");
  });

  it("中文界面：页面标题、列名、类型与两处占位都是中文，标记时间按中文格式", async () => {
    const { loader, commitLogin } = await loadRoute();
    const repo = workerRouteState.repo!;
    const { org, member } = await seedOrgActors();
    await repo.updateUserLang("requester-1", "zh-CN");
    await seedJobDoneBy(org.id, "worker-1", "Move a fridge", 0, member.id);
    await markAs(member, "worker-1", "block", "2027-01-08T09:30:00.000Z", org.id);
    await markAs((await repo.getUser("requester-1"))!, "worker-2", "favorite", "2027-01-07T09:30:00.000Z", org.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));

    expect(data.lang).toBe("zh-CN");
    const html = renderPage(org.id, data);
    expect(headingTagsByName(html, 1, "工人标记")).toHaveLength(1);
    for (const header of ["标记", "标记人", "标记时间", "企业单"]) {
      expect(tablePart(html), header).toContain(`>${header}</th>`);
    }
    expect(bodyRows(tablePart(html)).map((cells) => cells.map((cell) => cell.text))).toEqual([
      ["拉黑", "有名字的成员", "2027年1月8日 22:30", "Move a fridge"],
      ["收藏", "未设置名称", "2027年1月7日 22:30", "没有可显示的企业单"],
    ]);
    expect(route.meta({ loaderData: data } as never)).toEqual([
      { title: "工人标记 · Worko" },
    ]);
  });
});

describe("/requester/organizations/:orgId/worker-marks：查库次数固定", () => {
  it("2 条与 5 条标记时，门禁、标记、标记人与认人的企业单各只查一次", async () => {
    const { loader, commitLogin } = await loadRoute();
    const { org, member, otherOrg, otherAdmin } = await seedOrgActors();
    const repo = workerRouteState.repo!;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    let seeded = 0;

    for (const total of [2, 5]) {
      // 补到 total 条：每条换一位 Worker（同一企业对同一位 Worker 只留
      // 一条标记），标记人在成员与管理员之间交替；两轮之间再放几张别的
      // 企业与个人的标记，证明次数不随全表数据量增长。
      while (seeded < total) {
        seeded += 1;
        const workerId = `worker-extra-${seeded}`;
        await repo.createUser({
          id: workerId,
          phone: `+642100000${30 + seeded}`,
          role: "worker",
        });
        await repo.setRequesterMark(
          org.id,
          workerId,
          seeded % 2 === 0 ? "favorite" : "block",
          seeded % 3 === 0 ? member.id : "requester-1",
        );
      }
      await repo.setRequesterMark(
        otherOrg.id,
        "worker-1",
        "block",
        otherAdmin.id,
      );
      await repo.setRequesterMark(member.id, "worker-2", "favorite", member.id);

      const spies = QUERY_METHODS.map((name) => vi.spyOn(repo, name));
      try {
        const data = await loader(loaderArgs(org.id, { Cookie: cookie }));
        expect(data.marks).toHaveLength(total);
        for (const [index, spy] of spies.entries()) {
          expect(
            spy.mock.calls,
            `${String(total)} 条标记时 ${QUERY_METHODS[index]} 的调用`,
          ).toHaveLength(1);
        }
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    }
  });
});

describe("工人标记页响应头", () => {
  it("页面下发成员显示名：headers 声明 private, no-store", async () => {
    expect(route.headers()).toEqual({ "Cache-Control": "private, no-store" });
  });
});
