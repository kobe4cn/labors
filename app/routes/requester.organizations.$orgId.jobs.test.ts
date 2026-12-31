// /requester/organizations/:orgId/jobs 的 loader / 页面契约（#2182，#1478
// 拆 6/7）：
// 1. 门禁（页面与 .data 请求）：未登录 302 到 /login；Worker、Operator
//    （finance / general / 空权限 / 脏权限）、非成员 Requester、不存在的
//    orgId、恶意 orgId 都是 403（不区分不存在与无权）；同一 Organization
//    的管理员和普通 Member 都能打开。
// 2. 列表：只列这个 Organization 名下的 Job（标题、状态、价格、时间窗口），
//    每行标题链到 /requester/jobs/<jobId>；别的组织和个人名下的单不出现；
//    没有 Job 时显示空状态。Organization 名下的单不出现付款链接（付款页
//    对组织单一律 404）。
// 3. 查库次数固定：1 张与 5 张本组织单（另加别的组织的单）时，成员关系与
//    三份列表都只查一次，不随这个组织的 Job 数与全平台 Job 数增长；
//    Assignment 只按本组织的 Job 查一次（#3539），别的组织的单不进 jobIds。
import { randomUUID } from "node:crypto";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { JobStatus, OperatorPermission } from "../core/ports";
import { t } from "../i18n";
import { requesterStatusKey } from "../requester/status-label";
import { countingProxy } from "../test/counting-proxy";
import { allMaliciousStrings } from "../test/malicious-inputs";
import {
  catchThrown,
  resetWorkerRouteState,
  seedWorkerRouteUsers,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";
import type { CommonBadgeStatus } from "../ui/status-badge";
import type { Route } from "./+types/requester.organizations.$orgId.jobs";

import { commitLogin } from "../auth/session.server";
import * as route from "./requester.organizations.$orgId.jobs";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

beforeEach(() => {
  resetWorkerRouteState();
});

async function loadRoute() {
  return { loader: route.loader, Page: route.default, commitLogin };
}

function loaderArgs(
  orgId: string,
  headers: Record<string, string> = {},
  options: { dataRequest?: boolean; search?: string } = {},
): Route.LoaderArgs {
  const suffix = options.dataRequest ? ".data" : "";
  const search = options.search === undefined ? "" : `?${options.search}`;
  const encoded = encodeURIComponent(orgId);
  return {
    request: new Request(
      `http://x/requester/organizations/${encoded}/jobs${suffix}${search}`,
      { headers },
    ),
    params: { orgId },
    context: {},
  } as Route.LoaderArgs;
}

/** 建演示 Organization：requester-1 为 admin，另加一个普通 Member 与一个非成员 Requester。 */
async function seedOrgActors() {
  const repo = workerRouteState.repo!;
  await seedWorkerRouteUsers(repo);
  await repo.createUser({
    id: "operator-2",
    phone: "+64210000005",
    role: "operator",
    operatorPermission: "general",
  });
  await repo.createUser({
    id: "requester-member",
    phone: "+64210000011",
    role: "requester",
  });
  await repo.createUser({
    id: "requester-outsider",
    phone: "+64210000012",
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
    userId: "requester-member",
    role: "member",
  });
  return org;
}

/** Organization 名下的一张 Job（Organization 单的 requesterId 是 orgId）。 */
async function saveOrgJob(
  orgId: string,
  title: string,
  publishedAt: Date,
  status: JobStatus = "open",
): Promise<{ id: string }> {
  return workerRouteState.repo!.saveJob({
    requesterId: orgId,
    title,
    description: { text: "Clear the site", lang: "en" },
    price: 45000,
    timeWindow: {
      start: new Date("2027-01-09T20:00:00Z"),
      end: new Date("2027-01-09T22:00:00Z"),
    },
    status,
    publishedAt,
  });
}

/** 某个用户个人名义的一张 Job（requesterId 是用户 id，不是 orgId）。 */
async function savePersonalJob(
  requesterId: string,
  title: string,
  publishedAt: Date,
): Promise<{ id: string }> {
  return workerRouteState.repo!.saveJob({
    requesterId,
    title,
    description: { text: "Personal errand", lang: "en" },
    price: 9000,
    timeWindow: {
      start: new Date("2027-01-10T20:00:00Z"),
      end: new Date("2027-01-10T22:00:00Z"),
    },
    status: "open",
    publishedAt,
  });
}

/**
 * 本组织名下的 count 张 Job（#3624）：publishedAt 从 2027-01-01T00:00 起
 * 逐分钟错开（返回值按发布时间升序，ids[0] 最早），避免同秒排序歧义让
 * 页内顺序断言不稳。
 */
async function saveTimedOrgJobs(orgId: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (const minute of Array.from({ length: count }, (_, i) => i)) {
    const saved = await saveOrgJob(
      orgId,
      `Org job ${String(minute).padStart(3, "0")}`,
      new Date(Date.UTC(2027, 0, 1, 0, minute, 0)),
    );
    ids.push(saved.id);
  }
  return ids;
}

type LoaderData = Awaited<ReturnType<typeof route.loader>>;

function renderPage(
  orgId: string,
  hydration: LoaderData,
  search = "",
): string {
  const Stub = createRoutesStub([
    {
      id: "page",
      path: "/requester/organizations/:orgId/jobs",
      Component: route.default as ComponentType,
    },
  ]);
  const query = search === "" ? "" : `?${search}`;
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: [
        `/requester/organizations/${encodeURIComponent(orgId)}/jobs${query}`,
      ],
      hydrationData: { loaderData: { page: hydration } },
    }),
  );
}

/** 详情页链接：`<a href="/requester/jobs/<id>">` 的出现次数。 */
function titleLinkCount(html: string, jobId: string): number {
  return html.split(`href="/requester/jobs/${jobId}"`).length - 1;
}

describe("/requester/organizations/:orgId/jobs loader：门禁", () => {
  it.each([
    { label: "页面请求", dataRequest: false },
    { label: ".data 请求", dataRequest: true },
  ])(
    "未登录（$label）：302 到 /login，Location 带回跳地址",
    async ({ dataRequest }) => {
      const { loader } = await loadRoute();
      const org = await seedOrgActors();

      const caught = await catchThrown(() =>
        loader(loaderArgs(org.id, {}, { dataRequest })),
      );

      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(/^\/login/);
      // .data 请求回跳地址会去掉 .data 后缀，登录后回到页面本身。
      expect(response.headers.get("Location")).toContain(
        encodeURIComponent(`/requester/organizations/${org.id}/jobs`),
      );
    },
  );

  it.each([
    { label: "Worker", userId: "worker-1" },
    { label: "Operator（finance）", userId: "operator-1" },
    { label: "Operator（general）", userId: "operator-2" },
    { label: "非成员 Requester", userId: "requester-outsider" },
  ])("$label：页面请求与 .data 请求都是 403", async ({ userId }) => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), userId);

    for (const dataRequest of [false, true]) {
      const caught = await catchThrown(() =>
        loader(loaderArgs(org.id, { Cookie: cookie }, { dataRequest })),
      );

      expect(
        (caught as { init?: ResponseInit }).init?.status,
        `${userId} dataRequest=${String(dataRequest)}`,
      ).toBe(403);
    }
  });

  it("被移出的 Member（#2182 代理验收补充）：移出前能打开，移出后页面与 .data 请求都是 403", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(
      new Request("http://x/"),
      "requester-member",
    );

    const before = await loader(loaderArgs(org.id, { Cookie: cookie }));
    expect(before.rows).toEqual([]);

    // 成员关系每次实时查库（ADR 0007）：同一个会话，移出后立刻 403。
    await workerRouteState.repo!.removeOrganizationMember(
      org.id,
      "requester-member",
    );
    for (const dataRequest of [false, true]) {
      const caught = await catchThrown(() =>
        loader(loaderArgs(org.id, { Cookie: cookie }, { dataRequest })),
      );
      expect(
        (caught as { init?: ResponseInit }).init?.status,
        `dataRequest=${String(dataRequest)}`,
      ).toBe(403);
    }
  });

  it("Operator 权限列为空值或脏值（大小写 / 空格 / 未知值）：页面与 .data 请求均为 403", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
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
    const dirtyValues = ["FINANCE", " finance ", "superadmin"];
    for (const dirty of dirtyValues) {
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

  it("不存在的 orgId（合法 UUID）：Member 请求页面与 .data 均为 403", async () => {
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
    "恶意 orgId（%s）：403 且不查成员关系（碰库前挡下）",
    async ({ value }) => {
      const { loader, commitLogin } = await loadRoute();
      await seedOrgActors();
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const getMember = vi.spyOn(
        workerRouteState.repo!,
        "getOrganizationMember",
      );

      const caught = await catchThrown(() =>
        loader(loaderArgs(value, { Cookie: cookie })),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect(getMember).not.toHaveBeenCalled();
    },
  );

  it("管理员和普通 Member 都能打开：loader 返回行数组", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const orgJob = await saveOrgJob(
      org.id,
      "Site cleanup",
      new Date("2027-01-02T00:00:00Z"),
    );

    for (const userId of ["requester-1", "requester-member"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const data = await loader(loaderArgs(org.id, { Cookie: cookie }));
      expect(data.rows.map((row) => row.id)).toEqual([orgJob.id]);
    }
  });
});

describe("/requester/organizations/:orgId/jobs：列表内容", () => {
  /** 本组织两张单 + 别的组织一张单 + 成员与个人名义各一张单；返回各单 id。 */
  async function seedMixedJobs(orgId: string) {
    const repo = workerRouteState.repo!;
    const otherOrg = await repo.createOrganizationWithAdmin(
      {
        name: "Other Org Ltd",
        nzbn: "9429035681279",
        createdAt: new Date("2026-06-02T08:00:00Z"),
      },
      "requester-outsider",
    );
    // 一张待付款的组织单：列出来，但不给付款链接（付款页对组织单一律
    // 404，ADR 0007）。
    const pending = await saveOrgJob(
      orgId,
      "Pending job",
      new Date("2027-01-02T00:00:00Z"),
      "pendingPayment",
    );
    const first = await saveOrgJob(
      orgId,
      "Site cleanup",
      new Date("2027-01-01T00:00:00Z"),
    );
    const second = await saveOrgJob(
      orgId,
      "Fence repainting",
      new Date("2027-01-03T00:00:00Z"),
    );
    const otherOrgJob = await saveOrgJob(
      otherOrg.id,
      "Other org job",
      new Date("2027-01-04T00:00:00Z"),
    );
    const memberPersonal = await savePersonalJob(
      "requester-member",
      "Member personal job",
      new Date("2027-01-05T00:00:00Z"),
    );
    const adminPersonal = await savePersonalJob(
      "requester-1",
      "Admin personal job",
      new Date("2027-01-06T00:00:00Z"),
    );
    return {
      first,
      second,
      pending,
      otherOrgJob,
      memberPersonal,
      adminPersonal,
    };
  }

  it("管理员：只列本组织名下的 Job，行字段齐全；别的组织和个人名下的单不出现", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const {
      first,
      second,
      pending,
      otherOrgJob,
      memberPersonal,
      adminPersonal,
    } = await seedMixedJobs(org.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));

    // 只剩本组织的三张单，publishedAt 倒序（最新的在最前面）。
    expect(data.rows.map((row) => row.id)).toEqual([
      second.id,
      pending.id,
      first.id,
    ]);
    // 待付款的组织单也在列表里，状态徽章照常显示。
    expect(data.rows[1]).toMatchObject({
      id: pending.id,
      status: "pendingPayment",
    });
    // 行字段：标题、状态、价格（Job 价格与 Service Fee 分开，ADR 0004）、
    // 时间窗口已在服务端格式化成展示串。
    expect(data.rows[2]).toMatchObject({
      id: first.id,
      title: "Site cleanup",
      status: "open",
      isDelivery: false,
      jobPriceCents: 45000,
      serviceFeeCents: 0,
    });
    // 下发字段是白名单，不多不少（#2182 代理验收补充）：loader 改成整行
    // 展开或多带字段时这里变红。
    for (const row of data.rows) {
      expect(Object.keys(row).sort()).toEqual([
        "id",
        "isDelivery",
        "jobPriceCents",
        "serviceFeeCents",
        "status",
        "timeWindow",
        "title",
      ]);
    }
    expect(typeof data.rows[2]!.timeWindow).toBe("string");
    expect(data.rows[2]!.timeWindow).not.toContain("undefined");

    const html = renderPage(org.id, data);
    // 先断言目标行存在且唯一，再断言别的单不存在（#1101）。#3033 起
    // 同一份名单在表格与手机卡片各渲染一次，每张本组织单的标题链接
    // 恰好两个；别的单仍然一个都不能出现。
    expect(titleLinkCount(html, first.id)).toBe(2);
    expect(titleLinkCount(html, second.id)).toBe(2);
    expect(html).toContain("Site cleanup");
    expect(html).toContain("Fence repainting");
    for (const absent of [otherOrgJob, memberPersonal, adminPersonal]) {
      expect(titleLinkCount(html, absent.id)).toBe(0);
    }
    expect(html).not.toContain("Other org job");
    expect(html).not.toContain("Member personal job");
    expect(html).not.toContain("Admin personal job");
    // Organization 名下的单不出现付款链接（付款页对组织单一律 404），
    // 待付款的组织单也一样。
    expect(html).not.toMatch(/\/requester\/jobs\/[a-z0-9-]+\/pay/);
  });

  it("普通 Member：看到的列表与管理员一致", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const {
      first,
      second,
      pending,
      otherOrgJob,
      memberPersonal,
      adminPersonal,
    } = await seedMixedJobs(org.id);
    const cookie = await commitLogin(
      new Request("http://x/"),
      "requester-member",
    );

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));

    expect(data.rows.map((row) => row.id)).toEqual([
      second.id,
      pending.id,
      first.id,
    ]);
    const html = renderPage(org.id, data);
    // #3033：表格与手机卡片各渲染一次标题链接。
    expect(titleLinkCount(html, first.id)).toBe(2);
    expect(titleLinkCount(html, second.id)).toBe(2);
    expect(titleLinkCount(html, pending.id)).toBe(2);
    for (const absent of [otherOrgJob, memberPersonal, adminPersonal]) {
      expect(titleLinkCount(html, absent.id)).toBe(0);
    }
  });

  it.each([
    { lang: "zh-CN" as const, empty: "这个企业还没有工单" },
    { lang: "en" as const, empty: "No jobs in this Organization yet" },
  ])("$lang：没有 Job 时显示空状态，没有表格行", async ({ lang, empty }) => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    await workerRouteState.repo!.updateUserLang("requester-1", lang);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));
    expect(data.rows).toEqual([]);

    const html = renderPage(org.id, data);
    expect(html).toMatch(new RegExp(`<p[^>]*>${empty}</p>`));
    expect(html).not.toContain("<table");
  });
});

describe("/requester/organizations/:orgId/jobs：查库次数固定（#3624）", () => {
  /** 把仓库换上计数代理：门面单例捕获了原仓库，清掉让 loader 重建。 */
  function countRepoCalls() {
    const counted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = counted.proxy;
    workerRouteState.organizations = undefined;
    return counted;
  }

  it("51 张与 120 张本组织单（另加别的 Requester 的单）：整份 repo 调用一致，listRequesterJobsPage 每次请求 1 次、listJobs 0 次", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const repo = workerRouteState.repo!;
    const otherOrg = await repo.createOrganizationWithAdmin(
      {
        name: "Other Org Ltd",
        nzbn: "9429035681279",
        createdAt: new Date("2026-06-02T08:00:00Z"),
      },
      "requester-outsider",
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    await saveTimedOrgJobs(org.id, 51);
    // 别的 Requester（组织与个人）的单也在全表里，全平台 Job 数与本组织
    // 名下单数一起涨。
    await saveOrgJob(
      otherOrg.id,
      "Other org job 1",
      new Date("2027-03-01T00:00:00Z"),
    );
    await savePersonalJob(
      "requester-member",
      "Member personal job 1",
      new Date("2027-03-02T00:00:00Z"),
    );

    const counted = countRepoCalls();
    const run = async () => {
      counted.reset();
      return loader(loaderArgs(org.id, { Cookie: cookie }));
    };

    const first = await run();
    expect(first.rows).toHaveLength(50);
    expect(first.total).toBe(51);
    const few = { ...counted.calls };
    // #3616 拆 2：Job 按 Requester 分页取——整表 listJobs 不再调；
    // 成员关系 1 次，本页 Job、Assignment、账本各 1 次（#3539 / #3573）。
    expect(few.listJobs).toBeUndefined();
    expect(few.listRequesterJobsPage).toBe(1);
    expect(few.listAssignments).toBeUndefined();
    expect(few.listAssignmentsForJobs).toBe(1);
    expect(few.listLedgerEntries).toBeUndefined();
    expect(few.listLedgerEntriesForJobs).toBe(1);

    // 本组织补到 120 张，全平台 Job 数也涨：查库次数不随数据量增长。
    await saveTimedOrgJobs(org.id, 69);
    await saveOrgJob(
      otherOrg.id,
      "Other org job 2",
      new Date("2027-03-03T00:00:00Z"),
    );
    await savePersonalJob(
      "requester-member",
      "Member personal job 2",
      new Date("2027-03-04T00:00:00Z"),
    );

    const second = await run();
    expect(second.rows).toHaveLength(50);
    expect(second.total).toBe(120);
    const many = { ...counted.calls };
    expect(many).toEqual(few);
  });

  it("越界页（?page=99 > 总页数）压回最后一页重取：listRequesterJobsPage 恰好 2 次、listJobs 0 次", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    await saveTimedOrgJobs(org.id, 51);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const counted = countRepoCalls();

    const data = await loader(
      loaderArgs(org.id, { Cookie: cookie }, { search: "page=99" }),
    );

    expect(data.page).toBe(2);
    expect(data.total).toBe(51);
    expect(data.rows).toHaveLength(1);
    expect(counted.calls.listRequesterJobsPage).toBe(2);
    expect(counted.calls.listJobs).toBeUndefined();
  });
});

describe("/requester/organizations/:orgId/jobs：服务端分页（#3624）", () => {
  it("51 张单：第 1 页只有最新 50 张（不含最早那张），?page=2 只有最早那张", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const ids = await saveTimedOrgJobs(org.id, 51);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const first = await loader(loaderArgs(org.id, { Cookie: cookie }));
    expect(first.page).toBe(1);
    expect(first.pageSize).toBe(50);
    expect(first.total).toBe(51);
    expect(first.rows).toHaveLength(50);
    // publishedAt 倒序：最新一张在最前，最早那张不在第 1 页。
    expect(first.rows[0]!.id).toBe(ids[50]);
    expect(first.rows.map((row) => row.id)).not.toContain(ids[0]);
    expect(first.rows.at(-1)!.id).toBe(ids[1]);

    const second = await loader(
      loaderArgs(org.id, { Cookie: cookie }, { search: "page=2" }),
    );
    expect(second.page).toBe(2);
    expect(second.total).toBe(51);
    expect(second.rows.map((row) => row.id)).toEqual([ids[0]]);
  });

  it.each([
    { raw: "0", label: "0", expectedPage: 1 },
    { raw: "-1", label: "负数", expectedPage: 1 },
    { raw: "abc", label: "非数字", expectedPage: 1 },
    { raw: "99", label: "超出总页数", expectedPage: 2 },
  ])("非法 / 越界 ?page=$label 压回第 $expectedPage 页", async ({
    raw,
    expectedPage,
  }) => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const ids = await saveTimedOrgJobs(org.id, 51);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await loader(
      loaderArgs(org.id, { Cookie: cookie }, { search: `page=${raw}` }),
    );

    expect(data.page).toBe(expectedPage);
    expect(data.total).toBe(51);
    const expectedIds =
      expectedPage === 1
        ? // 第 1 页：最新 50 张（ids[50] 到 ids[1]，不含最早的 ids[0]）。
          ids.slice(1).reverse()
        : [ids[0]];
    expect(data.rows.map((row) => row.id)).toEqual(expectedIds);
  });

  it("已隐藏的支付失败单不出现、也不计入 total（#1413）：51 张可见 + 1 张隐藏，分页与 51 张一致", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const ids = await saveTimedOrgJobs(org.id, 51);
    const repo = workerRouteState.repo!;
    // 隐藏的支付失败单发布得最晚：不排除的话会占掉第 1 页最前一位、
    // 把最早那张挤到第 2 页。
    const hidden = await repo.saveJobAwaitingPayment(
      {
        requesterId: org.id,
        title: "Hidden failed job",
        description: { text: "Hidden failed", lang: "en" },
        price: 45_000,
        timeWindow: {
          start: new Date("2027-01-09T20:00:00Z"),
          end: new Date("2027-01-09T22:00:00Z"),
        },
        status: "open",
        publishedAt: new Date(Date.UTC(2027, 0, 1, 2, 0, 0)),
      },
      { price: 45_000, fee: 2_250 },
    );
    await repo.setJobPaymentIntent(hidden.id, "pi_hidden_3624");
    await repo.settleJobPayment(hidden.id, "failed", []);
    await repo.hideFailedJob(hidden.id, new Date("2027-01-06T00:00:00Z"));
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const first = await loader(loaderArgs(org.id, { Cookie: cookie }));
    expect(first.total).toBe(51);
    expect(first.rows).toHaveLength(50);
    expect(first.rows.map((row) => row.id)).not.toContain(hidden.id);

    const second = await loader(
      loaderArgs(org.id, { Cookie: cookie }, { search: "page=2" }),
    );
    expect(second.total).toBe(51);
    expect(second.rows.map((row) => row.id)).toEqual([ids[0]]);
    // 隐藏单确实在库里（被查询口径排除了），不是造数失败导致的空过。
    expect(await repo.getJob(hidden.id)).toBeDefined();
  });

  it("分页条：多页时显示页码与总数；翻页链接从当前 query 复制、只改 page（page=1 不写进 URL）", () => {
    const row: LoaderData["rows"][number] = {
      id: "job-3624",
      title: "Site cleanup",
      status: "open",
      isDelivery: false,
      timeWindow: "1 Feb 2027, 08:00 – 10:00",
      jobPriceCents: 45_000,
      serviceFeeCents: 9_000,
    };
    // 第 1 页（无其余参数）：下一页链接是 ?page=2。
    const first = renderPage(
      "org-3624",
      { lang: "en", rows: [row], page: 1, total: 51, pageSize: 50 },
    );
    expect(first).toContain("Page 1 of 2 · 51 total");
    expect(first).toContain(
      'href="/requester/organizations/org-3624/jobs?page=2"',
    );

    // 第 2 页 + 其余 query 参数（为日后加筛选准备）：上一页保留它们、
    // page 从 URL 里去掉；已是最后一页，下一页只是占位、没有链接。
    const second = renderPage(
      "org-3624",
      { lang: "zh-CN", rows: [row], page: 2, total: 51, pageSize: 50 },
      "foo=bar",
    );
    expect(second).toContain("第 2 / 2 页 · 共 51 条");
    expect(second).toContain(
      'href="/requester/organizations/org-3624/jobs?foo=bar"',
    );
    expect(second).not.toContain("page=1");
    expect(second).not.toContain("page=3");
  });
});

// 手机卡片列表与桌面表格两种布局（#3033，R5-16）：renderToStaticMarkup
// 不算媒体查询，两种布局都渲染、可见性由 CSS 类控制——断言 md: 以上
// 的表格包在 hidden md:block 里、md:hidden 的卡片列表存在，且卡片含
// 原表格各列的内容（标题链接、状态、时间窗口、Job 价格与 Service Fee
// 分开两行，ADR 0004）。
describe("/requester/organizations/:orgId/jobs：手机卡片列表与桌面表格（#3033）", () => {
  const CARD_ROWS: LoaderData["rows"] = [
    {
      id: "job-3033-org",
      title: "Site cleanup",
      status: "open",
      isDelivery: false,
      timeWindow: "1 Feb 2027, 08:00 – 10:00",
      jobPriceCents: 45000,
      serviceFeeCents: 9000,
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
    const html = renderPage("org-3033", { lang: "en", rows: CARD_ROWS, page: 1, total: 1, pageSize: 50 });
    expect(html).toContain('<div class="hidden md:block">');
    expect(html).toContain("<table");
    expect(html).toContain('<ul class="flex flex-col gap-3 md:hidden">');
  });

  it("卡片含原表格全部列：标题链到详情、状态徽章、时间窗口、Job 价格与 Service Fee 分开", () => {
    const html = renderPage("org-3033", { lang: "en", rows: CARD_ROWS, page: 1, total: 1, pageSize: 50 });
    const list = cardList(html);
    // 标题：链到详情页。
    expect(list).toContain('href="/requester/jobs/job-3033-org"');
    expect(list).toContain(">Site cleanup</a>");
    // 状态徽章：Requester 视角文案（open → Waiting for a worker）。
    expect(list).toContain("Waiting for a worker");
    // 时间窗口。
    expect(list).toContain("1 Feb 2027, 08:00 – 10:00");
    // 两笔金额各自带标签行、分开展示（ADR 0004），不合成总价。
    expect(list).toContain("Job price");
    expect(list).toContain("NZ$450.00");
    expect(list).toContain("Service Fee");
    expect(list).toContain("NZ$90.00");
  });

  it("卡片标题独占整行：标题段落里只有标题链接，状态徽章另起一行（浏览器验收：标题不与徽章挤在一行）", () => {
    const html = renderPage("org-3033", { lang: "en", rows: CARD_ROWS, page: 1, total: 1, pageSize: 50 });
    const list = cardList(html);
    // 标题包在自己的段落里，段落里只有这一个链接（徽章不在同一行容器）。
    const titleLine =
      /<p class="[^"]*">(<a [^>]*href="\/requester\/jobs\/job-3033-org"[^>]*>Site cleanup<\/a>)<\/p>/.exec(
        list,
      );
    expect(titleLine, "标题独占一个段落").not.toBeNull();
    // 状态徽章在标题段落之后另起一行。
    const afterTitle = list.slice(list.indexOf(titleLine![0]) + titleLine![0].length);
    expect(afterTitle).toContain("Waiting for a worker");
    // 不再用「标题 + 徽章」左右分布的 flex 行。
    expect(list).not.toContain("flex items-start justify-between gap-3");
  });

  it("zh-CN：卡片状态与金额标签和表格同源", () => {
    const html = renderPage("org-3033", { lang: "zh-CN", rows: CARD_ROWS, page: 1, total: 1, pageSize: 50 });
    const list = cardList(html);
    expect(list).toContain("Site cleanup");
    // zh-CN 下 open 的 Requester 视角文案与金额标签，和表格同一批键。
    expect(list).toContain("等待接单");
    expect(list).toContain("工单价格");
    expect(list).toContain("平台服务费");
    // zh-CN 金额串（formatNzd 按语言格式化，前缀 NZ$）。
    expect(list).toContain("450");
    expect(list).toContain("90");
  });
});

describe("/requester/organizations/:orgId/jobs loader：Dispute 结案徽章（#3652，#3641 拆 2）", () => {
  /**
   * 本组织名下一张 disputed 单 + Dispute 记录；resolved = true 时资金
   * 裁决提交后经财务确认结案（resolvedAt 已设）。造数直接走 store 层
   * （写法同 requester.jobs.test.ts 的 seedDisputedJob）：列表徽章只看
   * 记录，不走命令层的权限判断。Organization 单的 requesterId 是
   * orgId（ADR 0007）。
   */
  async function seedOrgDisputedJob(
    orgId: string,
    title: string,
    resolved: boolean,
  ) {
    const repo = workerRouteState.repo!;
    // 先调一次 getServerDisputes 建出懒加载单例，disputeStore 才有值。
    // 动态 import：顶部的 vi.mock 工厂要等 worker-routes 的绑定初始化
    // 后才能调用，静态导入会在初始化前触发工厂（ReferenceError）。
    const { getServerDisputes } = await import("../core/marketplace.server");
    getServerDisputes();
    const store = workerRouteState.disputeStore!;
    const job = await repo.saveJob({
      requesterId: orgId,
      title,
      description: { text: "Disputed work", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    const claimed = await repo.claimJob(
      job.id,
      "worker-2",
      new Date("2027-01-09T00:00:00Z"),
    );
    if (claimed === undefined) {
      throw new Error("claimJob 意外返回 undefined");
    }
    const disputed = await repo.transitionAssignment(
      {
        ...claimed,
        status: "disputed",
        disputedAt: new Date("2027-01-09T01:00:00Z"),
      },
      // claimJob 刚建出的行：grabbed、没有 rejections / variations、没争议过
      { status: "grabbed", rejections: 0, variations: 0, variationPending: false, disputed: false },
    );
    if (disputed === undefined) {
      throw new Error("transitionAssignment(disputed) 意外返回 undefined");
    }
    await store.create({ assignmentId: claimed.id, jobId: job.id, photoRefs: [] });
    if (resolved) {
      const submittedAt = new Date("2026-12-20T08:00:00.000Z");
      await store.submitVerdict(claimed.id, {
        verdictKind: "refundRequester",
        submittedBy: "operator-1",
        submittedAt,
      });
      const confirmedAt = new Date("2026-12-20T09:00:00.000Z");
      await store.confirmWithEntries(
        claimed.id,
        {
          confirmedBy: "operator-finance",
          confirmedAt,
          resolvedAt: confirmedAt,
          expectedSubmittedAt: submittedAt,
        },
        [],
      );
    }
    return { job, assignmentId: claimed.id };
  }

  it("已结案 disputed 行徽章为 Resolved / 已结案，未结案的仍 In dispute / Dispute 中，与详情页同一口径", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const resolved = await seedOrgDisputedJob(org.id, "Org resolved job", true);
    const unresolved = await seedOrgDisputedJob(
      org.id,
      "Org unresolved job",
      false,
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));

    // 先断言行存在且唯一，再按元素断言状态（#1101）。
    const resolvedRows = data.rows.filter((row) => row.id === resolved.job.id);
    const unresolvedRows = data.rows.filter(
      (row) => row.id === unresolved.job.id,
    );
    expect(resolvedRows).toHaveLength(1);
    expect(unresolvedRows).toHaveLength(1);
    expect(resolvedRows[0]!.status).toBe("disputeResolved");
    expect(unresolvedRows[0]!.status).toBe("disputed");
    // 徽章文案按元素断言（组件渲染 t(lang, requesterStatusKey(status,
    // isDelivery))）：结案行 Resolved、未结案行 In dispute，与详情页
    // common.status.* 同一份文案。
    expect(
      t(
        "en",
        requesterStatusKey(
          resolvedRows[0]!.status as CommonBadgeStatus,
          resolvedRows[0]!.isDelivery,
        ),
      ),
    ).toBe("Resolved");
    expect(
      t(
        "en",
        requesterStatusKey(
          unresolvedRows[0]!.status as CommonBadgeStatus,
          unresolvedRows[0]!.isDelivery,
        ),
      ),
    ).toBe("In dispute");
    // 中文：结案行「已结案」、未结案行「Dispute 中」（本票不改未结案文案）。
    expect(
      t(
        "zh-CN",
        requesterStatusKey(
          resolvedRows[0]!.status as CommonBadgeStatus,
          resolvedRows[0]!.isDelivery,
        ),
      ),
    ).toBe("已结案");
    expect(
      t(
        "zh-CN",
        requesterStatusKey(
          unresolvedRows[0]!.status as CommonBadgeStatus,
          unresolvedRows[0]!.isDelivery,
        ),
      ),
    ).toBe("Dispute 中");
  });

  it("resolvedAssignmentIds 每次请求恰好调 1 次、只传本组织 disputed 行的当前 Assignment id，不随全表 Assignment / Dispute 数增长（#3652）", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const resolved = await seedOrgDisputedJob(org.id, "Org resolved job", true);
    const unresolved = await seedOrgDisputedJob(
      org.id,
      "Org unresolved job",
      false,
    );
    const store = workerRouteState.disputeStore!;
    const spy = vi.spyOn(store, "resolvedAssignmentIds");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const runLoader = async () => {
      spy.mockClear();
      return await loader(loaderArgs(org.id, { Cookie: cookie }));
    };

    const withFew = await runLoader();
    expect(spy).toHaveBeenCalledTimes(1);
    expect([...spy.mock.calls[0]![0]].sort()).toEqual(
      [resolved.assignmentId, unresolved.assignmentId].sort(),
    );
    expect(withFew.rows).toHaveLength(2);

    // 100 张别人的 disputed 单（各自带一条未结案的记录，requesterId 是
    // 个人用户、不属于本组织）：都不在本组织的行里，调用次数与传入 id
    // 都不变（#1101）。
    const repo = workerRouteState.repo!;
    for (const slot of Array.from({ length: 100 }, (_, i) => i + 1)) {
      const job = await repo.saveJob({
        requesterId: "requester-outsider",
        title: `Someone else's job ${slot}`,
        description: { text: "Not yours", lang: "en" },
        price: 9000,
        timeWindow: {
          start: new Date("2027-01-08T20:00:00Z"),
          end: new Date("2027-01-08T22:00:00Z"),
        },
        status: "open",
        publishedAt: new Date("2027-01-02T00:00:00Z"),
      });
      const claimed = await repo.claimJob(
        job.id,
        "worker-2",
        new Date("2027-01-09T00:00:00Z"),
      );
      if (claimed === undefined) {
        throw new Error(`claimJob(第 ${slot} 张) 意外返回 undefined`);
      }
      await repo.transitionAssignment(
        {
          ...claimed,
          status: "disputed",
          disputedAt: new Date("2027-01-09T01:00:00Z"),
        },
        { status: "grabbed", rejections: 0, variations: 0, variationPending: false, disputed: false },
      );
      await store.create({ assignmentId: claimed.id, jobId: job.id, photoRefs: [] });
    }

    const withMany = await runLoader();
    expect(spy).toHaveBeenCalledTimes(1);
    expect([...spy.mock.calls[0]![0]].sort()).toEqual(
      [resolved.assignmentId, unresolved.assignmentId].sort(),
    );
    expect(withMany.rows).toHaveLength(2);
  });

  it("非成员 Requester：页面与 .data 请求都 403，不调 resolvedAssignmentIds（#3652）", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    // 造一行 disputed：若有人把查 Dispute 挪到门禁之前，spy 就会被意外
    // 调用——没有这行时 ids 为空，挡不住顺序错误。
    await seedOrgDisputedJob(org.id, "Org disputed job", false);
    const spy = vi.spyOn(
      workerRouteState.disputeStore!,
      "resolvedAssignmentIds",
    );
    const cookie = await commitLogin(
      new Request("http://x/"),
      "requester-outsider",
    );

    for (const dataRequest of [false, true]) {
      spy.mockClear();
      const caught = await catchThrown(() =>
        loader(loaderArgs(org.id, { Cookie: cookie }, { dataRequest })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect(spy).not.toHaveBeenCalled();
    }
  });
});
