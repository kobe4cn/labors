// /requester/jobs 与 /requester 的 loader 契约（#142）：未登录 302 到
// /login?redirectTo=<原路径>，Worker 403，Requester 放行且只返回自己的行。
// repository.server 换成内存 fake（写法同 app/routes/lang.test.ts），
// 302 / 403 的断言写法照 app/auth/session.server.test.ts。
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/requester.jobs";
import type { Route as IndexRoute } from "./+types/requester.index";
import type { loader as requesterJobsLoader } from "./requester.jobs";
import type { InMemoryDisputeStore } from "../core/dispute";
import { InMemoryRepository } from "../core/fakes";
import {
  InMemoryTranslationCache,
  RecordingTranslator,
} from "../core/fakes/translation";
import { t } from "../i18n";
import type { Translator } from "../core/ports";
import { requesterStatusKey } from "../requester/status-label";
// vi.mock 生效：测试里拿与 loader 同一份懒加载门面（先建出 store 才能造记录）
import { getServerDisputes } from "../core/marketplace.server";
import type { CommonBadgeStatus } from "../ui/status-badge";
import { countingProxy } from "../test/counting-proxy";
import {
  sourceHashOf,
  type TranslateContent,
  type TranslateContentMany,
} from "../core/translation";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
}));

// Dispute 门面（#3651）：单例与生产同构，store 共享 loader 用的同一份
// 内存仓库；store 挂在 hoisted state 上供用例造 Dispute 记录与断言调用
// 次数。beforeEach 与 repo 一起重置（否则门面握着上一条的旧仓库）。
const disputesState = vi.hoisted(() => ({
  disputes: undefined as unknown,
  store: undefined as InMemoryDisputeStore | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

vi.mock("../core/marketplace.server", async () => {
  const { createDisputes, InMemoryDisputeStore } = await import(
    "../core/dispute"
  );
  const { InMemoryPhotoStore } = await import("../core/fakes");
  return {
    getServerDisputes: () =>
      (disputesState.disputes ??= createDisputes({
        clock: { now: () => new Date() },
        repo: state.repo!,
        store: (disputesState.store ??= new InMemoryDisputeStore(state.repo!)),
        photos: new InMemoryPhotoStore(),
      })),
  };
});

// 内容翻译（#2682）：不 mock translator 的话 loader 调
// getServerBatchContentTranslator 会崩（缺 Key / 缺 pool）。写法照
// requester.jobs.$jobId.test.ts 的 mockTranslation：translator / cache
// 挂在 vi.hoisted 对象上，组装出的 translateContent / translateMany
// 在这里懒加载 memo（与生产同构）；beforeEach 重置。单条版也要 mock：
// 用例用它断言列表译文与详情页同输入的译文一致（同口径）。
const mockTranslation = vi.hoisted(
  (): {
    translator: Translator | undefined;
    cache: InMemoryTranslationCache | undefined;
    content: TranslateContent | undefined;
    contentMany: TranslateContentMany | undefined;
  } => ({
    translator: undefined,
    cache: undefined,
    content: undefined,
    contentMany: undefined,
  }),
);

vi.mock("../translate/translator.server", async () => {
  const { createBatchContentTranslator, createContentTranslator } =
    await import("../core/translation");
  return {
    getServerContentTranslator: (): TranslateContent => {
      mockTranslation.content ??= createContentTranslator(
        mockTranslation.translator ?? new RecordingTranslator(),
        mockTranslation.cache ?? new InMemoryTranslationCache(),
      );
      return mockTranslation.content;
    },
    getServerBatchContentTranslator: (): TranslateContentMany => {
      mockTranslation.contentMany ??= createBatchContentTranslator(
        mockTranslation.translator ?? new RecordingTranslator(),
        mockTranslation.cache ?? new InMemoryTranslationCache(),
      );
      return mockTranslation.contentMany;
    },
  };
});

async function loadRoutes() {
  vi.resetModules();
  const requesterJobs = await import("./requester.jobs");
  const requesterIndex = await import("./requester.index");
  const { commitLogin } = await import("../auth/session.server");
  return { requesterJobs, requesterIndex, commitLogin };
}

function getJobsLoaderArgs(
  headers: Record<string, string> = {},
  search = "",
): Route.LoaderArgs {
  return {
    request: new Request(`http://x/requester/jobs${search}`, { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** 把 loader 抛出的重定向 / 403 捕下来，返回 {response, status, location}。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

/** requester-1 登录态 + 一张个人 Job，返回个人 Job 的 id。 */
async function loginWithPersonalJob() {
  const { requesterJobs, commitLogin } = await loadRoutes();
  await state.repo!.createUser({
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
  });
  const cookie = await commitLogin(new Request("http://x/"), "requester-1");
  const mine = await state.repo!.saveJob({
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
  return { requesterJobs, cookie, mine };
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
  // 默认 RecordingTranslator：要断言调用次数 / 替换抛错实现的用例在
  // loader 第一次调用之前自己换（写法同 requester.jobs.$jobId.test.ts）。
  mockTranslation.translator = new RecordingTranslator();
  mockTranslation.cache = new InMemoryTranslationCache();
  mockTranslation.content = undefined;
  mockTranslation.contentMany = undefined;
  // Dispute 门面 / store 与 repo 同批重置：门面握着 repo，不能跨用例复用
  disputesState.disputes = undefined;
  disputesState.store = undefined;
});

describe("/requester/jobs loader：角色门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Frequester%2Fjobs", async () => {
    const { requesterJobs } = await loadRoutes();

    const caught = await catchThrown(() =>
      requesterJobs.loader(getJobsLoaderArgs()),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Frequester%2Fjobs",
    );
  });

  it("Worker 登录：403，不读列表", async () => {
    const { requesterJobs, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      requesterJobs.loader(getJobsLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Operator 登录：同样 403", async () => {
    const { requesterJobs, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "operator-1",
      phone: "+64210000004",
      role: "operator",
    });
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const caught = await catchThrown(() =>
      requesterJobs.loader(getJobsLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：loader 正常返回，只包含自己的 Job", async () => {
    const { requesterJobs, commitLogin } = await loadRoutes();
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
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const mine = await state.repo!.saveJob({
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
    await state.repo!.saveJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not mine", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });

    const data = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as { rows: Array<{ id: string; title: string; jobPriceCents: number }> };

    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]!.id).toBe(mine.id);
    expect(data.rows[0]!.title).toBe("Garden tidy-up");
    expect(data.rows[0]!.jobPriceCents).toBe(12000);
  });
});

describe("/requester/jobs loader：Organization 名下的 Job（#985）", () => {
  /** Organization 名下的一张 Job（Organization 单的 requesterId 是 orgId）。 */
  async function saveOrgJob(orgId: string, publishedAt: Date) {
    return state.repo!.saveJob({
      requesterId: orgId,
      title: "Site cleanup",
      description: { text: "Clear the site", lang: "en" },
      price: 45000,
      timeWindow: {
        start: new Date("2027-01-09T20:00:00Z"),
        end: new Date("2027-01-09T22:00:00Z"),
      },
      status: "open",
      publishedAt,
    });
  }

  it("Member（admin）：Organization 的 Job 也在列表里并带 organizationName；个人 Job 的 organizationName 是 null", async () => {
    const { requesterJobs, cookie, mine } = await loginWithPersonalJob();
    const organization = await state.repo!.createOrganizationWithAdmin(
      { name: "Kiwi Builders Ltd", nzbn: "9429035681278", createdAt: new Date() },
      "requester-1",
    );
    // Organization 的单发布得更晚：合并后排在个人单前面（publishedAt 倒序）。
    const orgJob = await saveOrgJob(
      organization.id,
      new Date("2027-01-02T00:00:00Z"),
    );

    const data = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as {
      rows: Array<{
        id: string;
        title: string;
        organizationName: string | null;
      }>;
    };

    expect(data.rows).toHaveLength(2);
    expect(data.rows[0]).toMatchObject({
      id: orgJob.id,
      title: "Site cleanup",
      organizationName: "Kiwi Builders Ltd",
    });
    expect(data.rows[1]).toMatchObject({
      id: mine.id,
      organizationName: null,
    });
  });

  it("非 Member：列表里不出现该 Organization 的 Job", async () => {
    const { requesterJobs, cookie, mine } = await loginWithPersonalJob();
    await state.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    // admin 是 requester-2，requester-1 不是成员。
    const organization = await state.repo!.createOrganizationWithAdmin(
      { name: "Kiwi Builders Ltd", nzbn: "9429035681278", createdAt: new Date() },
      "requester-2",
    );
    await saveOrgJob(organization.id, new Date("2027-01-02T00:00:00Z"));

    const data = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as { rows: Array<{ id: string }> };

    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]!.id).toBe(mine.id);
  });

  it("被移出 Organization 后：列表里不再出现该 Organization 的 Job", async () => {
    const { requesterJobs, cookie, mine } = await loginWithPersonalJob();
    await state.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const organization = await state.repo!.createOrganizationWithAdmin(
      { name: "Kiwi Builders Ltd", nzbn: "9429035681278", createdAt: new Date() },
      "requester-2",
    );
    await state.repo!.addOrganizationMember({
      orgId: organization.id,
      userId: "requester-1",
      role: "member",
    });
    await saveOrgJob(organization.id, new Date("2027-01-02T00:00:00Z"));

    // 移出前能看到；removeOrganizationMember 后同一个请求路径下不再出现
    //（成员关系每次实时查库，ADR 0007）。
    const before = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as { rows: Array<{ id: string }> };
    expect(before.rows).toHaveLength(2);

    const removal = await state.repo!.removeOrganizationMember(
      organization.id,
      "requester-1",
    );
    expect(removal).toBe("removed");

    const after = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as { rows: Array<{ id: string }> };
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0]!.id).toBe(mine.id);
  });

  it("成员关系一次查出：getOrganizationMember 一次都不调，listOrganizationsForUser 恰好一次；别人的个人 Job（UUID 形状 id）不出现（#1164）", async () => {
    const { requesterJobs, cookie, mine } = await loginWithPersonalJob();
    // 生产环境的用户 id 是 UUID；种子账号的 requester-1 形状过不了旧代码
    // 的 isValidOrgId 过滤，必须造 UUID 形状的发单人才能证明成员关系的
    // 查库次数不随他们的数量增长（去掉本票改动时此用例变红）。
    const strangerJobs: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const stranger = await state.repo!.createUser({
        phone: `+6421100000${i}`,
        role: "requester",
      });
      const job = await state.repo!.saveJob({
        requesterId: stranger.id,
        title: "Stranger's job",
        description: { text: "Not mine", lang: "en" },
        price: 9000,
        timeWindow: {
          start: new Date("2027-01-08T20:00:00Z"),
          end: new Date("2027-01-08T22:00:00Z"),
        },
        status: "open",
        publishedAt: new Date("2027-01-03T00:00:00Z"),
      });
      strangerJobs.push(job.id);
    }

    const memberSpy = vi.spyOn(state.repo!, "getOrganizationMember");
    const listSpy = vi.spyOn(state.repo!, "listOrganizationsForUser");

    const data = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as { rows: Array<{ id: string }> };

    // 先断言自己的单在、行数正确，再做否定断言（避免空过）。
    expect(data.rows).toHaveLength(1);
    expect(data.rows.map((row) => row.id)).toEqual([mine.id]);
    for (const id of strangerJobs) {
      expect(data.rows.some((row) => row.id === id)).toBe(false);
    }
    expect(memberSpy).toHaveBeenCalledTimes(0);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith("requester-1");
  });

  it("身份组合①：同属两个 Organization（一个 admin 一个 member）时两个组织的 Job 都在且名称一一对应，第三个组织的 Job 不出现（#1164）", async () => {
    const { requesterJobs, cookie, mine } = await loginWithPersonalJob();
    await state.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    // requester-1 是 adminOrg 的 admin、memberOrg 的 member，与
    // outsiderOrg 无关；三个组织各发一单。
    const adminOrg = await state.repo!.createOrganizationWithAdmin(
      {
        name: "Kiwi Builders Ltd",
        nzbn: "9429035681278",
        createdAt: new Date(),
      },
      "requester-1",
    );
    const memberOrg = await state.repo!.createOrganizationWithAdmin(
      {
        name: "Alpha Fencing Ltd",
        nzbn: "9429035681279",
        createdAt: new Date(),
      },
      "requester-2",
    );
    await state.repo!.addOrganizationMember({
      orgId: memberOrg.id,
      userId: "requester-1",
      role: "member",
    });
    const outsiderOrg = await state.repo!.createOrganizationWithAdmin(
      {
        name: "Nobody Inside Ltd",
        nzbn: "9429035681280",
        createdAt: new Date(),
      },
      "requester-2",
    );
    const adminJob = await saveOrgJob(
      adminOrg.id,
      new Date("2027-01-02T00:00:00Z"),
    );
    const memberJob = await saveOrgJob(
      memberOrg.id,
      new Date("2027-01-03T00:00:00Z"),
    );
    const outsiderJob = await saveOrgJob(
      outsiderOrg.id,
      new Date("2027-01-04T00:00:00Z"),
    );

    const data = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as {
      rows: Array<{ id: string; organizationName: string | null }>;
    };

    // publishedAt 倒序：memberJob（01-03）、adminJob（01-02）、个人单
    //（01-01）；outsiderOrg 的单完全不出现。
    expect(data.rows.map((row) => row.id)).toEqual([
      memberJob.id,
      adminJob.id,
      mine.id,
    ]);
    // 组织名与各单所属组织一一对应，不张冠李戴；个人单是 null。
    const nameOf = (id: string) =>
      data.rows.find((row) => row.id === id)!.organizationName;
    expect(nameOf(adminJob.id)).toBe("Kiwi Builders Ltd");
    expect(nameOf(memberJob.id)).toBe("Alpha Fencing Ltd");
    expect(nameOf(mine.id)).toBeNull();
    expect(data.rows.some((row) => row.id === outsiderJob.id)).toBe(false);
  });

  it("身份组合②：别人的个人 Job（UUID 形状 id）不出现（#1164）", async () => {
    const { requesterJobs, cookie, mine } = await loginWithPersonalJob();
    const stranger = await state.repo!.createUser({
      phone: "+64210000019",
      role: "requester",
    });
    const strangerJob = await state.repo!.saveJob({
      requesterId: stranger.id,
      title: "Stranger's job",
      description: { text: "Not mine", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-03T00:00:00Z"),
    });

    const data = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as { rows: Array<{ id: string }> };

    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]!.id).toBe(mine.id);
    expect(data.rows.some((row) => row.id === strangerJob.id)).toBe(false);
  });
});

describe("/requester/jobs loader：待付款 / 支付失败的单金额取付款记录（#695 Q1=A）", () => {
  const timeWindow = {
    start: new Date("2027-01-08T20:00:00Z"),
    end: new Date("2027-01-08T22:00:00Z"),
  };

  /** 走待付款流程落一张单（price / fee 就是付款记录里的金额）。 */
  async function saveAwaitingPaymentJob(
    requesterId: string,
    price: number,
    fee: number,
  ) {
    return state.repo!.saveJobAwaitingPayment(
      {
        requesterId,
        title: `Job ${price}`,
        description: { text: "Pay first", lang: "en" },
        price,
        timeWindow,
        status: "open",
        publishedAt: new Date("2027-01-04T00:00:00Z"),
      },
      { price, fee },
    );
  }

  /** 付款成功时记的两笔分录（金额与付款记录相同）。 */
  function paidEntries(jobId: string, price: number, fee: number) {
    const at = new Date("2027-01-05T00:00:00Z");
    return [
      {
        at,
        from: "REQUESTER:requester-1",
        to: `SECURED:${jobId}`,
        amount: price,
        jobId,
        memo: "Secure Job price",
      },
      {
        at,
        from: "REQUESTER:requester-1",
        to: "FEE",
        amount: fee,
        jobId,
        memo: "Service Fee",
      },
    ];
  }

  it("一页列表只调一次 getJobPayments，参数只含本人和所属 Organization 名下的待付款类 Job；getJobPayment 一次都不调；两格是付款记录的金额", async () => {
    const { requesterJobs, cookie, mine } = await loginWithPersonalJob();
    // 本人：待付款的单。
    const myPending = await saveAwaitingPaymentJob("requester-1", 30_000, 1_500);
    // 本人：付款成功、已记账的单（status 回到 open，付款记录还留着）。
    const myPaid = await saveAwaitingPaymentJob("requester-1", 45_000, 2_000);
    await state.repo!.settleJobPayment(
      myPaid.id,
      "succeeded",
      paidEntries(myPaid.id, 45_000, 2_000),
    );
    // 本人所属的 Organization：支付失败的单。
    const organization = await state.repo!.createOrganizationWithAdmin(
      { name: "Kiwi Builders Ltd", nzbn: "9429035681278", createdAt: new Date() },
      "requester-1",
    );
    const orgFailed = await saveAwaitingPaymentJob(
      organization.id,
      50_000,
      2_500,
    );
    await state.repo!.settleJobPayment(orgFailed.id, "failed", []);
    // 别人的待付款单、不是本人所属的 Organization 的支付失败单。
    await state.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const strangerPending = await saveAwaitingPaymentJob(
      "requester-2",
      60_000,
      3_000,
    );
    const otherOrg = await state.repo!.createOrganizationWithAdmin(
      { name: "Other Co", nzbn: "9429035681279", createdAt: new Date() },
      "requester-2",
    );
    const otherOrgFailed = await saveAwaitingPaymentJob(
      otherOrg.id,
      70_000,
      3_500,
    );
    await state.repo!.settleJobPayment(otherOrgFailed.id, "failed", []);

    const paymentsSpy = vi.spyOn(state.repo!, "getJobPayments");
    const singleSpy = vi.spyOn(state.repo!, "getJobPayment");

    const data = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as {
      rows: Array<{
        id: string;
        status: string;
        jobPriceCents: number;
        serviceFeeCents: number;
        organizationName: string | null;
      }>;
    };

    // 先断言行数，再逐行断言（每张单恰好一行，否定断言不空过）。
    expect(data.rows).toHaveLength(4);
    expect(data.rows.some((row) => row.id === strangerPending.id)).toBe(false);
    expect(data.rows.some((row) => row.id === otherOrgFailed.id)).toBe(false);
    const rowOf = (id: string) => {
      const matches = data.rows.filter((row) => row.id === id);
      expect(matches).toHaveLength(1);
      return matches[0]!;
    };
    expect(rowOf(myPending.id)).toMatchObject({
      status: "pendingPayment",
      jobPriceCents: 30_000,
      serviceFeeCents: 1_500,
      organizationName: null,
    });
    expect(rowOf(orgFailed.id)).toMatchObject({
      status: "paymentFailed",
      jobPriceCents: 50_000,
      serviceFeeCents: 2_500,
      organizationName: "Kiwi Builders Ltd",
    });
    // 已记账的单照旧取账本，付款记录不改变它。
    expect(rowOf(myPaid.id)).toMatchObject({
      status: "open",
      jobPriceCents: 45_000,
      serviceFeeCents: 2_000,
      organizationName: null,
    });
    expect(rowOf(mine.id)).toMatchObject({
      status: "open",
      jobPriceCents: 12_000,
      serviceFeeCents: 0,
      organizationName: null,
    });

    expect(paymentsSpy).toHaveBeenCalledTimes(1);
    expect(paymentsSpy.mock.calls).toHaveLength(1);
    // 按集合比对，不依赖顺序。
    expect(new Set(paymentsSpy.mock.calls[0]![0])).toEqual(
      new Set([myPending.id, orgFailed.id]),
    );
    expect(singleSpy).toHaveBeenCalledTimes(0);
  });

  it("列表里没有待付款类的 Job 时，getJobPayments 一次都不调", async () => {
    const { requesterJobs, cookie } = await loginWithPersonalJob();

    const paymentsSpy = vi.spyOn(state.repo!, "getJobPayments");
    const data = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as { rows: unknown[] };

    expect(data.rows).toHaveLength(1);
    expect(paymentsSpy).toHaveBeenCalledTimes(0);
  });

  it("隐藏过的支付失败单不再列出，未隐藏的照常列出，recover 转回 open 后重新出现（#1413）", async () => {
    const { requesterJobs, cookie } = await loginWithPersonalJob();
    const repo = state.repo!;
    // 未隐藏的支付失败单：作为否定断言的对照，先证明它能列出。
    const failed = await saveAwaitingPaymentJob("requester-1", 30_000, 1_500);
    await repo.settleJobPayment(failed.id, "failed", []);
    // 要隐藏的支付失败单（造法同 repository-contract：先绑 intent，再
    // 结算成 failed，之后隐藏、最后 recover）。
    const hidden = await saveAwaitingPaymentJob("requester-1", 35_000, 1_750);
    await repo.setJobPaymentIntent(hidden.id, "pi_recover_1413");
    await repo.settleJobPayment(hidden.id, "failed", []);

    const load = async () =>
      (await requesterJobs.loader(
        getJobsLoaderArgs({ Cookie: cookie }),
      )) as { rows: Array<{ id: string; status: string }> };

    const before = await load();
    expect(before.rows.some((row) => row.id === failed.id)).toBe(true);
    expect(before.rows.some((row) => row.id === hidden.id)).toBe(true);

    await repo.hideFailedJob(hidden.id, new Date("2027-01-06T00:00:00Z"));

    const afterHide = await load();
    // 未隐藏的支付失败单照常出现；隐藏过的消失。
    expect(afterHide.rows.some((row) => row.id === failed.id)).toBe(true);
    expect(afterHide.rows.some((row) => row.id === hidden.id)).toBe(false);

    // 晚到的成功 webhook：recover 把单转回 open（清空 hiddenAt，#3342），
    // 状态不再是 paymentFailed，重新出现在列表里。
    expect(
      await repo.recoverFailedJobPayment(hidden.id, "pi_recover_1413", []),
    ).toBe(true);
    const afterRecover = await load();
    expect(afterRecover.rows.some((row) => row.id === hidden.id)).toBe(true);
  });
});

describe("/requester loader：入口 302 到 /requester/jobs", () => {
  function getIndexLoaderArgs(
    headers: Record<string, string> = {},
  ): IndexRoute.LoaderArgs {
    return {
      request: new Request("http://x/requester", { headers }),
      params: {},
      context: {},
    } as IndexRoute.LoaderArgs;
  }

  it("未登录：302 到 /login?redirectTo=%2Frequester", async () => {
    const { requesterIndex } = await loadRoutes();

    const caught = await catchThrown(() =>
      requesterIndex.loader(getIndexLoaderArgs()),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Frequester",
    );
  });

  it("Requester 登录：302 到 /requester/jobs", async () => {
    const { requesterIndex, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 角色相符时 loader 正常返回 redirect() 的 Response（不抛出）。
    const response = (await requesterIndex.loader(
      getIndexLoaderArgs({ Cookie: cookie }),
    )) as Response;

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/requester/jobs");
  });
});

// 标题按阅读者语言带译文（#2682，写法照 worker.jobs.test.ts 的 #808）：
// 阅读者语言与原文不同 → 行带 translatedTitle；同语言 → 不写键、不调
// Translator；翻译失败 → loader 照常返回、显示原文；已有译文一次批量
// 取缓存，查库次数不随行数增长。标题语言按标题内容单独识别（#3677，
// 与详情页 #807 同口径），识别不出回落描述的语言。
describe("/requester/jobs loader：标题译文（#2682）", () => {
  /** requester-1 登录态 + 一张中文标题 / 中文描述的个人 Job。 */
  async function loginWithChineseJob() {
    const { requesterJobs, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    await state.repo!.saveJob({
      requesterId: "requester-1",
      title: "花园修剪",
      description: { text: "修剪草坪", lang: "zh-CN" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    return { requesterJobs, cookie };
  }

  async function loadRows(cookie: string) {
    const { requesterJobs } = await loadRoutes();
    return (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as { rows: Array<{ title: string; translatedTitle?: string }> };
  }

  it("英文阅读者 + 中文单：行带 translatedTitle，值与详情页同输入的译文相同", async () => {
    const translator = mockTranslation.translator = new RecordingTranslator();
    const { cookie } = await loginWithChineseJob();

    const data = await loadRows(cookie);

    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]!.title).toBe("花园修剪");
    // 与详情页（#807）同口径：同一个 Translator、同一 sourceHash（中文
    // 标题按内容识别仍是 zh-CN），同输入得到同一个译文。
    const { getServerContentTranslator } = await import(
      "../translate/translator.server"
    );
    const detailTranslation = await getServerContentTranslator()(
      { text: "花园修剪", lang: "zh-CN" },
      "en",
    );
    expect(data.rows[0]!.translatedTitle).toBe(detailTranslation);
    expect(data.rows[0]!.translatedTitle).toBe("[en] 花园修剪");
    expect(translator.calls).toEqual([{ text: "花园修剪", toLang: "en" }]);
  });

  it("阅读者语言与原文相同：行不写 translatedTitle 键，不调 Translator", async () => {
    const translator = mockTranslation.translator = new RecordingTranslator();
    // requester-1 没设 lang（默认 en），fixture 的标题原文也是 en。
    const { cookie } = await loginWithPersonalJob();

    const data = await loadRows(cookie);

    expect(data.rows[0]!.title).toBe("Garden tidy-up");
    expect("translatedTitle" in data.rows[0]!).toBe(false);
    expect(translator.calls).toHaveLength(0);
  });

  /** requester-1 登录态 + 一张英文标题 / 中文描述的双语 Job（#3677）。 */
  async function loginWithBilingualJob() {
    const { commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await state.repo!.saveJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "修剪草坪", lang: "zh-CN" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    return { commitLogin };
  }

  // 标题语言按标题内容单独识别（#3677，#3648 拆 3）：标题英文、描述
  // 中文的双语单，zh-CN 阅读者以 en 标题为源翻成 zh-CN（挂标记的前提）；
  // en 阅读者不调 Translator、行不写 translatedTitle 键（不挂标记）。
  it("标题英文、描述中文：zh-CN 阅读者以 en 标题为源翻成 zh-CN，en 阅读者不调 Translator、无 translatedTitle", async () => {
    const translator = mockTranslation.translator = new RecordingTranslator();
    const { commitLogin } = await loginWithBilingualJob();

    await state.repo!.updateUserLang("requester-1", "zh-CN");
    const zhCookie = await commitLogin(new Request("http://x/"), "requester-1");
    const zh = await loadRows(zhCookie);

    expect(zh.rows).toHaveLength(1);
    expect(zh.rows[0]!.title).toBe("Garden tidy-up");
    expect(zh.rows[0]!.translatedTitle).toBe("[zh-CN] Garden tidy-up");
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
    ]);

    await state.repo!.updateUserLang("requester-1", "en");
    const enCookie = await commitLogin(new Request("http://x/"), "requester-1");
    const en = await loadRows(enCookie);

    expect(en.rows[0]!.title).toBe("Garden tidy-up");
    expect("translatedTitle" in en.rows[0]!).toBe(false);
    // 调用列表仍是 zh-CN 轮的那一次：en 轮标题同语言、没有再调 Translator。
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
    ]);
  });

  it("Translator 抛错：loader 照常返回，行只带原标题，console.error 文案固定", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mockTranslation.translator = {
      translate: async () => {
        throw new Error("boom");
      },
    };
    const { cookie } = await loginWithChineseJob();

    const data = await loadRows(cookie);

    expect(data.rows[0]!.title).toBe("花园修剪");
    expect(data.rows[0]!.translatedTitle).toBeUndefined();
    // 一次翻译失败恰好记一行 console.error，文案固定、不带正文（#1361）。
    expect(error.mock.calls).toEqual([["内容翻译失败，显示原文（Error）"]]);
    error.mockRestore();
  });

  it("多行已缓存：批量只查一次缓存（getManyCalls 1），译文落到各行，不调 Translator", async () => {
    const translator = mockTranslation.translator = new RecordingTranslator();
    const cache = mockTranslation.cache = new InMemoryTranslationCache();
    const { commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const titles = ["Garden tidy-up", "House cleaning", "Fence painting"];
    for (const [slot, title] of titles.entries()) {
      await state.repo!.saveJob({
        requesterId: "requester-1",
        title,
        description: { text: "Fix things", lang: "en" },
        price: 12000,
        timeWindow: {
          start: new Date("2027-01-08T20:00:00Z"),
          end: new Date("2027-01-08T22:00:00Z"),
        },
        status: "open",
        publishedAt: new Date(`2027-01-0${slot + 1}T00:00:00Z`),
      });
    }
    for (const title of titles) {
      await cache.put(
        sourceHashOf({ text: title, lang: "en" }),
        "zh-CN",
        `[zh-CN] ${title}`,
      );
    }
    await state.repo!.updateUserLang("requester-1", "zh-CN");

    const data = await loadRows(cookie);

    expect(data.rows).toHaveLength(3);
    expect(
      Object.fromEntries(
        data.rows.map((row) => [row.title, row.translatedTitle]),
      ),
    ).toEqual({
      "Garden tidy-up": "[zh-CN] Garden tidy-up",
      "House cleaning": "[zh-CN] House cleaning",
      "Fence painting": "[zh-CN] Fence painting",
    });
    // 一页标题的已有译文一次批量取缓存，查库次数固定为 1、不随行数
    // 增长，且不再逐条调 Translator（#2476 口径）。
    expect(cache.getManyCalls).toBe(1);
    expect(translator.calls).toHaveLength(0);
  });
});

describe("/requester/jobs loader：按 Job 读取 Assignment（#3364）", () => {
  it("查库次数不随全表 Assignment 数增长：加 100 条别的 Job 的 Assignment 后整份 repo 调用相同；整表 listAssignments 一次都不出现，listAssignmentsForJobs 恰好 1 次", async () => {
    const { requesterJobs, cookie, mine } = await loginWithPersonalJob();
    // 记下 listAssignmentsForJobs 收到的 jobIds：只该有本人（及所属
    // Organization）名下的单，不随别的 Requester 的单增长。spy 挂在原
    // 对象上，countingProxy 取方法时拿到的就是 spy。
    const forJobsSpy = vi.spyOn(state.repo!, "listAssignmentsForJobs");

    // 写法照 worker.jobs.test.ts 的查库次数用例（#1101）：换上
    // countingProxy 后每次跑 loader 之前清零，比较 100 条前后的整份
    // repo 调用表。
    const repoCounted = countingProxy(state.repo!);
    state.repo = repoCounted.proxy;
    const runLoader = async () => {
      repoCounted.reset();
      return (await requesterJobs.loader(
        getJobsLoaderArgs({ Cookie: cookie }),
      )) as unknown as { rows: Array<Record<string, unknown>> };
    };

    const withFew = await runLoader();
    expect(withFew.rows).toHaveLength(1);
    expect(withFew.rows[0]!.id).toBe(mine.id);
    const few = { ...repoCounted.calls };

    // 100 条别的 Job 的 Assignment：别的 Requester 的单不在
    // listRequesterJobsPage 的 requesterIds 里（整页不出现），也不在传给
    // listAssignmentsForJobs 的 jobIds 里——逐张被 worker-2 直接走仓库层
    // Grab，slot 错开时间窗（#479 的重叠拦截按工人算，同一工人也要错开）。
    for (const slot of Array.from({ length: 100 }, (_, i) => i + 1)) {
      const offset = slot * 3 * 3_600_000;
      const otherJob = await state.repo!.saveJob({
        requesterId: "requester-2",
        title: `Someone else's job ${slot}`,
        description: { text: "Not yours", lang: "en" },
        price: 9000,
        timeWindow: {
          start: new Date(new Date("2027-01-08T20:00:00Z").getTime() + offset),
          end: new Date(new Date("2027-01-08T22:00:00Z").getTime() + offset),
        },
        status: "open",
        publishedAt: new Date("2027-01-01T00:00:00Z"),
      });
      const claimed = await state.repo!.claimJob(
        otherJob.id,
        "worker-2",
        new Date("2027-01-09T00:00:00Z"),
      );
      if (claimed === undefined) {
        throw new Error(`claimJob(第 ${slot} 张) 意外返回 undefined`);
      }
    }

    const withMany = await runLoader();
    expect(withMany.rows).toHaveLength(1);
    const many = { ...repoCounted.calls };

    expect(many).toEqual(few);
    // #3364：本页按可见的 Job 读取——整表 listAssignments 0 次，
    // listAssignmentsForJobs 恰好 1 次。
    expect(few.listAssignments).toBeUndefined();
    expect(few.listAssignmentsForJobs).toBe(1);
    // 传入的 jobIds 只有本人的单（个人分支一张），100 张别人的单不在里面。
    expect(forJobsSpy).toHaveBeenCalledTimes(2);
    expect(forJobsSpy.mock.calls[0]![0]).toEqual([mine.id]);
    expect(forJobsSpy.mock.calls[1]![0]).toEqual([mine.id]);
  });

  it("Organization 分支：组织单的 id 也在传入的 jobIds 里，别人的单不在；org 行的状态照旧取 Assignment", async () => {
    const { requesterJobs, cookie, mine } = await loginWithPersonalJob();
    const organization = await state.repo!.createOrganizationWithAdmin(
      { name: "Kiwi Builders Ltd", nzbn: "9429035681278", createdAt: new Date() },
      "requester-1",
    );
    const orgJob = await state.repo!.saveJob({
      requesterId: organization.id,
      title: "Site cleanup",
      description: { text: "Clear the site", lang: "en" },
      price: 45000,
      timeWindow: {
        start: new Date("2027-01-09T20:00:00Z"),
        end: new Date("2027-01-09T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-02T00:00:00Z"),
    });
    const otherJob = await state.repo!.saveJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-10T20:00:00Z"),
        end: new Date("2027-01-10T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-03T00:00:00Z"),
    });
    const claimed = await state.repo!.claimJob(
      orgJob.id,
      "worker-2",
      new Date("2027-01-09T00:00:00Z"),
    );
    expect(claimed).toBeDefined();
    const forJobsSpy = vi.spyOn(state.repo!, "listAssignmentsForJobs");

    const data = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as unknown as {
      rows: Array<{
        id: string;
        status: string;
        organizationName: string | null;
      }>;
    };

    expect(forJobsSpy).toHaveBeenCalledTimes(1);
    const passed = forJobsSpy.mock.calls[0]![0];
    expect(new Set(passed)).toEqual(new Set([mine.id, orgJob.id]));
    expect(passed).not.toContain(otherJob.id);
    // org 行照旧：状态取该单未放弃的 Assignment 的 status。
    expect(data.rows.map((row) => row.id)).toEqual([orgJob.id, mine.id]);
    expect(data.rows[0]).toMatchObject({
      id: orgJob.id,
      status: claimed!.status,
      organizationName: "Kiwi Builders Ltd",
    });
  });
});

// #3573：账本也改按 Job 批量读。写法照上面 #3364 的查库次数用例：加
// 100 张别人的单和对应分录，前后整份 repo 调用与金额行一致——回归成
// 整表 listLedgerEntries 时变红。
describe("/requester/jobs loader：按 Job 批量读账本（#3573）", () => {
  it("个人分支：查库次数不随全表分录数增长——加 100 张别人的单和分录前后整份 repo 调用与金额行一致；整表 listLedgerEntries 0 次、listLedgerEntriesForJobs 恰好 1 次且只传本 Job", async () => {
    const { requesterJobs, cookie, mine } = await loginWithPersonalJob();
    // 本人单上记账：价格入 SECURED、Service Fee 入 FEE，行上的费用格
    // 来自它（口径同 paidEntries）。
    const repo = state.repo!;
    for (const part of [
      {
        from: "REQUESTER:requester-1",
        to: `SECURED:${mine.id}`,
        amount: 12000,
        memo: "Secure Job price",
      },
      {
        from: "REQUESTER:requester-1",
        to: "FEE",
        amount: 600,
        memo: "Service Fee",
      },
    ]) {
      await repo.appendLedgerEntry({
        at: new Date("2027-01-05T00:00:00Z"),
        ...part,
        jobId: mine.id,
      });
    }
    const forJobsSpy = vi.spyOn(repo, "listLedgerEntriesForJobs");

    // 写法照 worker.jobs.test.ts 的查库次数用例（#1101）：换上
    // countingProxy 后每次跑 loader 之前清零，比较 100 张前后的整份
    // repo 调用表。
    const repoCounted = countingProxy(repo);
    state.repo = repoCounted.proxy;
    const runLoader = async () => {
      repoCounted.reset();
      return (await requesterJobs.loader(
        getJobsLoaderArgs({ Cookie: cookie }),
      )) as unknown as { rows: Array<Record<string, unknown>> };
    };

    const withFew = await runLoader();
    expect(withFew.rows).toHaveLength(1);
    expect(withFew.rows[0]!.id).toBe(mine.id);
    // 金额来自账本：费用格是 FEE 分录的净额，不是当前费率算出来的。
    expect(withFew.rows[0]).toMatchObject({ serviceFeeCents: 600 });
    const few = { ...repoCounted.calls };

    // 100 张别人的单与对应分录（别的 Requester 的单不在传给
    // listLedgerEntriesForJobs 的 jobIds 里），slot 错开时间窗。
    for (const slot of Array.from({ length: 100 }, (_, i) => i + 1)) {
      const offset = slot * 3 * 3_600_000;
      const otherJob = await repo.saveJob({
        requesterId: "requester-2",
        title: `Someone else's job ${slot}`,
        description: { text: "Not yours", lang: "en" },
        price: 9000,
        timeWindow: {
          start: new Date(new Date("2027-01-08T20:00:00Z").getTime() + offset),
          end: new Date(new Date("2027-01-08T22:00:00Z").getTime() + offset),
        },
        status: "open",
        publishedAt: new Date("2027-01-01T00:00:00Z"),
      });
      await repo.appendLedgerEntry({
        at: new Date(Date.UTC(2027, 0, 2, 0, 0, slot)),
        from: "REQUESTER:requester-2",
        to: `SECURED:${otherJob.id}`,
        amount: 9000,
        jobId: otherJob.id,
        memo: "noise",
      });
    }

    const withMany = await runLoader();
    expect(withMany.rows).toHaveLength(1);
    // 金额输出不变：整份行与加噪声前一致。
    expect(withMany.rows).toEqual(withFew.rows);
    const many = { ...repoCounted.calls };

    expect(many).toEqual(few);
    // #3573：本页按可见的 Job 读账本——整表 listLedgerEntries 0 次，
    // listLedgerEntriesForJobs 恰好 1 次，两轮传的都是本人的单。
    expect(few.listLedgerEntries).toBeUndefined();
    expect(few.listLedgerEntriesForJobs).toBe(1);
    expect(forJobsSpy).toHaveBeenCalledTimes(2);
    expect(forJobsSpy.mock.calls[0]![0]).toEqual([mine.id]);
    expect(forJobsSpy.mock.calls[1]![0]).toEqual([mine.id]);
  });

  it("Organization 分支：org 单的 id 也在传入的 jobIds 里，别人的单和分录不进来；org 行的金额照旧取账本", async () => {
    const { requesterJobs, cookie, mine } = await loginWithPersonalJob();
    const repo = state.repo!;
    const organization = await repo.createOrganizationWithAdmin(
      { name: "Kiwi Builders Ltd", nzbn: "9429035681278", createdAt: new Date() },
      "requester-1",
    );
    const orgJob = await repo.saveJob({
      requesterId: organization.id,
      title: "Site cleanup",
      description: { text: "Clear the site", lang: "en" },
      price: 45000,
      timeWindow: {
        start: new Date("2027-01-09T20:00:00Z"),
        end: new Date("2027-01-09T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-02T00:00:00Z"),
    });
    const otherJob = await repo.saveJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not yours", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-10T20:00:00Z"),
        end: new Date("2027-01-10T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-03T00:00:00Z"),
    });
    // org 单上也记账：org 行的费用格来自它的 FEE 分录。
    for (const part of [
      {
        from: `REQUESTER:${organization.id}`,
        to: `SECURED:${orgJob.id}`,
        amount: 45000,
        memo: "Secure Job price",
      },
      {
        from: `REQUESTER:${organization.id}`,
        to: "FEE",
        amount: 2250,
        memo: "Service Fee",
      },
    ]) {
      await repo.appendLedgerEntry({
        at: new Date("2027-01-05T00:00:00Z"),
        ...part,
        jobId: orgJob.id,
      });
    }
    await repo.appendLedgerEntry({
      at: new Date("2027-01-05T00:00:00Z"),
      from: "REQUESTER:requester-2",
      to: `SECURED:${otherJob.id}`,
      amount: 9000,
      jobId: otherJob.id,
      memo: "noise",
    });
    const forJobsSpy = vi.spyOn(repo, "listLedgerEntriesForJobs");
    const ledgerSpy = vi.spyOn(repo, "listLedgerEntries");

    const data = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as unknown as {
      rows: Array<{
        id: string;
        jobPriceCents: number;
        serviceFeeCents: number;
        organizationName: string | null;
      }>;
    };

    // 账本按 Job 批量读，不整表读。
    expect(ledgerSpy).toHaveBeenCalledTimes(0);
    expect(forJobsSpy).toHaveBeenCalledTimes(1);
    const passed = forJobsSpy.mock.calls[0]![0];
    expect(new Set(passed)).toEqual(new Set([mine.id, orgJob.id]));
    expect(passed).not.toContain(otherJob.id);
    // org 行金额照旧取账本：价格格是 Job 价格，费用格是它的 FEE 净额。
    expect(data.rows.map((row) => row.id)).toEqual([orgJob.id, mine.id]);
    expect(data.rows[0]).toMatchObject({
      id: orgJob.id,
      jobPriceCents: 45000,
      serviceFeeCents: 2250,
      organizationName: "Kiwi Builders Ltd",
    });
  });
});

describe("/requester/jobs loader：Dispute 结案徽章（#3651，#3641 拆 1）", () => {
  /**
   * 一张 disputed 单 + Dispute 记录；resolved = true 时资金裁决
   * 提交后经财务确认结案（resolvedAt 已设）。requesterId 默认本人
   * （requester-1），传 orgId 时是企业单（requesterId = orgId，ADR 0007）。
   * 造数直接走 store 层（写法
   * 同 dispute-contract.ts）：列表徽章只看记录，不走命令层的权限判断。
   */
  async function seedDisputedJob(
    title: string,
    resolved: boolean,
    requesterId = "requester-1",
  ) {
    const repo = state.repo!;
    // 先建出懒加载单例，disputesState.store 才有值
    getServerDisputes();
    const store = disputesState.store!;
    const job = await repo.saveJob({
      requesterId,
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
      { ...claimed, status: "disputed", disputedAt: new Date("2027-01-09T01:00:00Z") },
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

  it("已结案的 disputed 行状态换 disputeResolved，未结案的仍 disputed；徽章文案与详情页同一口径", async () => {
    const { requesterJobs, cookie } = await loginWithPersonalJob();
    const resolved = await seedDisputedJob("Resolved job", true);
    const unresolved = await seedDisputedJob("Unresolved job", false);

    const data = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as unknown as {
      rows: Array<{ id: string; status: string; isDelivery: boolean }>;
    };

    // 先断言行存在且唯一，再按元素断言状态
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
    expect(t("en", requesterStatusKey(resolvedRows[0]!.status as CommonBadgeStatus, resolvedRows[0]!.isDelivery))).toBe("Resolved");
    expect(t("en", requesterStatusKey(unresolvedRows[0]!.status as CommonBadgeStatus, unresolvedRows[0]!.isDelivery))).toBe("In dispute");
    // 中文同理（切到中文徽章为「已结案」）
    expect(t("zh-CN", requesterStatusKey(resolvedRows[0]!.status as CommonBadgeStatus, resolvedRows[0]!.isDelivery))).toBe("已结案");
    // 未结案行的中文文案是字典现值「Dispute 中」（本票不改未结案文案）
    expect(t("zh-CN", requesterStatusKey(unresolvedRows[0]!.status as CommonBadgeStatus, unresolvedRows[0]!.isDelivery))).toBe("Dispute 中");
  });

  it("企业单（requesterId=orgId）走个人单同一份 merged 数据：已结案行显示 Resolved / 已结案，未结案行仍 In dispute / Dispute 中（#3652）", async () => {
    const { requesterJobs, cookie } = await loginWithPersonalJob();
    const organization = await state.repo!.createOrganizationWithAdmin(
      { name: "Kiwi Builders Ltd", nzbn: "9429035681278", createdAt: new Date() },
      "requester-1",
    );
    const resolved = await seedDisputedJob(
      "Org resolved job",
      true,
      organization.id,
    );
    const unresolved = await seedDisputedJob(
      "Org unresolved job",
      false,
      organization.id,
    );

    const data = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as unknown as {
      rows: Array<{ id: string; status: string; isDelivery: boolean }>;
    };

    // 先断言行存在且唯一，再按元素断言状态（#1101）
    const resolvedRows = data.rows.filter((row) => row.id === resolved.job.id);
    const unresolvedRows = data.rows.filter(
      (row) => row.id === unresolved.job.id,
    );
    expect(resolvedRows).toHaveLength(1);
    expect(unresolvedRows).toHaveLength(1);
    expect(resolvedRows[0]!.status).toBe("disputeResolved");
    expect(unresolvedRows[0]!.status).toBe("disputed");
    // 徽章文案按元素断言，与个人单、Org jobs 列表同一份文案。
    expect(t("en", requesterStatusKey(resolvedRows[0]!.status as CommonBadgeStatus, resolvedRows[0]!.isDelivery))).toBe("Resolved");
    expect(t("en", requesterStatusKey(unresolvedRows[0]!.status as CommonBadgeStatus, unresolvedRows[0]!.isDelivery))).toBe("In dispute");
    expect(t("zh-CN", requesterStatusKey(resolvedRows[0]!.status as CommonBadgeStatus, resolvedRows[0]!.isDelivery))).toBe("已结案");
    expect(t("zh-CN", requesterStatusKey(unresolvedRows[0]!.status as CommonBadgeStatus, unresolvedRows[0]!.isDelivery))).toBe("Dispute 中");
  });

  it("resolvedAssignmentIds 每次请求恰好调 1 次、只传本页 disputed 行的当前 Assignment id，不随全表 Assignment / Dispute 数增长（#3651）", async () => {
    const { requesterJobs, cookie } = await loginWithPersonalJob();
    const resolved = await seedDisputedJob("Resolved job", true);
    const unresolved = await seedDisputedJob("Unresolved job", false);
    const store = disputesState.store!;
    const spy = vi.spyOn(store, "resolvedAssignmentIds");

    const runLoader = async () => {
      spy.mockClear();
      return (await requesterJobs.loader(
        getJobsLoaderArgs({ Cookie: cookie }),
      )) as unknown as { rows: unknown[] };
    };

    const withFew = await runLoader();
    expect(spy).toHaveBeenCalledTimes(1);
    expect([...spy.mock.calls[0]![0]].sort()).toEqual(
      [resolved.assignmentId, unresolved.assignmentId].sort(),
    );
    // 本人的行：loginWithPersonalJob 的一张 open 单 + 两张 disputed 单
    expect(withFew.rows).toHaveLength(3);

    // 100 张别人的 disputed 单（各自带一条未结案的记录）：都不在本人的
    // 行里，调用次数与传入 id 都不变（#1101）
    for (const slot of Array.from({ length: 100 }, (_, i) => i + 1)) {
      const repo = state.repo!;
      const job = await repo.saveJob({
        requesterId: "requester-2",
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
        { ...claimed, status: "disputed", disputedAt: new Date("2027-01-09T01:00:00Z") },
        { status: "grabbed", rejections: 0, variations: 0, variationPending: false, disputed: false },
      );
      await store.create({ assignmentId: claimed.id, jobId: job.id, photoRefs: [] });
    }

    const withMany = await runLoader();
    expect(spy).toHaveBeenCalledTimes(1);
    expect([...spy.mock.calls[0]![0]].sort()).toEqual(
      [resolved.assignmentId, unresolved.assignmentId].sort(),
    );
    expect(withMany.rows).toHaveLength(3);
  });
});

// 服务端分页（#3625，#3616 拆 3）：个人单与所属 Organization 的单合并成
// 一个发布主体集合、一次取页（不能每个来源各分一次页），每页 50 条；
// Assignment、账本、付款与标题翻译只看本页，查库次数与翻译条目数不随
// 本人和全平台 Job 数增长。
describe("/requester/jobs loader：服务端分页（#3625，#3616 拆 3）", () => {
  /** requester-1 登录态（不建 Job，由用例自己造数）。 */
  async function loginRequester1() {
    const { requesterJobs, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return { requesterJobs, cookie };
  }

  /** 一张 open 单。 */
  async function saveTimedJob(
    requesterId: string,
    title: string,
    publishedAt: Date,
  ) {
    return state.repo!.saveJob({
      requesterId,
      title,
      description: { text: "Filler job", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt,
    });
  }

  /** 一张待付款单（列表的两格金额取付款记录，个人行给 Pay now 数据）。 */
  async function savePendingPaymentJob(
    requesterId: string,
    title: string,
    publishedAt: Date,
  ) {
    return state.repo!.saveJobAwaitingPayment(
      {
        requesterId,
        title,
        description: { text: "Pay first", lang: "en" },
        price: 30_000,
        timeWindow: {
          start: new Date("2027-01-08T20:00:00Z"),
          end: new Date("2027-01-08T22:00:00Z"),
        },
        status: "open",
        publishedAt,
      },
      { price: 30_000, fee: 1_500 },
    );
  }

  /** requester-1 的两个 Organization：orgA 是 admin，orgB 是 member。 */
  async function seedTwoOrganizations() {
    const orgA = await state.repo!.createOrganizationWithAdmin(
      {
        name: "Alpha Fencing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date(),
      },
      "requester-1",
    );
    await state.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const orgB = await state.repo!.createOrganizationWithAdmin(
      {
        name: "Beta Fencing Ltd",
        nzbn: "9429035681279",
        createdAt: new Date(),
      },
      "requester-2",
    );
    await state.repo!.addOrganizationMember({
      orgId: orgB.id,
      userId: "requester-1",
      role: "member",
    });
    return { orgA, orgB };
  }

  /**
   * 51 张单按时间交错挂在三个发布主体名下：i 从 0（最早）到 50（最新），
   * publishedAt = 2027-01-01T00:00 + i 分钟；i % 3 为 0 是个人、1 是
   * orgA、2 是 orgB。i=0 与 i=3 的个人单是待付款（最早的落在最后一页、
   * 第 3 张落在第 1 页），其余 open。返回按 i 索引的 id（ids[i] 第 i+1 张）。
   */
  async function saveInterleavedJobs(
    personalId: string,
    orgAId: string,
    orgBId: string,
  ): Promise<string[]> {
    const ids: string[] = [];
    const requesterIdOf = (i: number) => {
      switch (i % 3) {
        case 1:
          return orgAId;
        case 2:
          return orgBId;
        default:
          return personalId;
      }
    };
    for (const i of Array.from({ length: 51 }, (_, index) => index)) {
      const title = `Job ${String(i + 1).padStart(3, "0")}`;
      const publishedAt = new Date(Date.UTC(2027, 0, 1, 0, i, 0));
      const pendingPayment = i % 3 === 0 && (i === 0 || i === 3);
      const saved = pendingPayment
        ? await savePendingPaymentJob(requesterIdOf(i), title, publishedAt)
        : await saveTimedJob(requesterIdOf(i), title, publishedAt);
      ids.push(saved.id);
    }
    return ids;
  }

  it("个人单与两个 Organization 的单交错共 51 张：第 1 页是合并后最新的 50 张（Organization 名、待付款金额照旧），第 2 页只有最早那张；别人的单一张都不出现", async () => {
    const { requesterJobs, cookie } = await loginRequester1();
    const { orgA, orgB } = await seedTwoOrganizations();
    const ids = await saveInterleavedJobs("requester-1", orgA.id, orgB.id);
    // 别人的单（个人 + 别的 Organization）也在全表里，一张都不能出现。
    const strangerJob = await saveTimedJob(
      "requester-2",
      "Stranger job",
      new Date(Date.UTC(2027, 0, 1, 2, 0, 0)),
    );
    const outsiderOrg = await state.repo!.createOrganizationWithAdmin(
      {
        name: "Outsider Ltd",
        nzbn: "9429035681280",
        createdAt: new Date(),
      },
      "requester-2",
    );
    const outsiderJob = await saveTimedJob(
      outsiderOrg.id,
      "Outsider org job",
      new Date(Date.UTC(2027, 0, 1, 2, 1, 0)),
    );

    const first = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as unknown as {
      rows: Array<{
        id: string;
        status: string;
        jobPriceCents: number;
        serviceFeeCents: number;
        organizationName: string | null;
      }>;
      page: number;
      total: number;
      pageSize: number;
    };

    expect(first.page).toBe(1);
    expect(first.pageSize).toBe(50);
    expect(first.total).toBe(51);
    expect(first.rows).toHaveLength(50);
    // publishedAt 倒序：最新一张（i=50，orgB）在最前，最早一张（i=0）不在
    // 第 1 页，第 1 页最后一行是 i=1（orgA）。
    expect(first.rows[0]!.id).toBe(ids[50]);
    expect(first.rows.at(-1)!.id).toBe(ids[1]);
    expect(first.rows.some((row) => row.id === ids[0])).toBe(false);
    // 别人的单一张都不出现。
    expect(first.rows.some((row) => row.id === strangerJob.id)).toBe(false);
    expect(first.rows.some((row) => row.id === outsiderJob.id)).toBe(false);
    // Organization 名与各单一一对应（i=49 orgA、i=47 orgB），个人单是
    // null（i=48）。
    const nameOf = (id: string) => {
      const matches = first.rows.filter((row) => row.id === id);
      expect(matches).toHaveLength(1);
      return matches[0]!.organizationName;
    };
    expect(nameOf(ids[49])).toBe("Alpha Fencing Ltd");
    expect(nameOf(ids[48])).toBeNull();
    expect(nameOf(ids[47])).toBe("Beta Fencing Ltd");
    // 第 1 页上的待付款个人单（i=3）：状态与两格金额照旧取付款记录。
    expect(first.rows.find((row) => row.id === ids[3])).toMatchObject({
      status: "pendingPayment",
      jobPriceCents: 30_000,
      serviceFeeCents: 1_500,
      organizationName: null,
    });

    const second = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }, "?page=2"),
    )) as unknown as {
      rows: Array<{ id: string; status: string; organizationName: string | null }>;
      page: number;
      total: number;
    };
    expect(second.page).toBe(2);
    expect(second.total).toBe(51);
    expect(second.rows.map((row) => row.id)).toEqual([ids[0]]);
    // 最早的这张是待付款个人单：第 2 页也照旧带付款记录的金额数据。
    expect(second.rows[0]).toMatchObject({ status: "pendingPayment" });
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
    const { requesterJobs, cookie } = await loginRequester1();
    const { orgA, orgB } = await seedTwoOrganizations();
    const ids = await saveInterleavedJobs("requester-1", orgA.id, orgB.id);

    const data = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }, `?page=${raw}`),
    )) as unknown as {
      rows: Array<{ id: string }>;
      page: number;
      total: number;
    };

    expect(data.page).toBe(expectedPage);
    expect(data.total).toBe(51);
    const expectedIds =
      expectedPage === 1
        ? // 第 1 页：最新 50 张（ids[50] 到 ids[1]，不含最早的 ids[0]）。
          ids.slice(1).reverse()
        : [ids[0]];
    expect(data.rows.map((row) => row.id)).toEqual(expectedIds);
  });

  it("越界页（?page=99 > 总页数）压回最后一页重取：listRequesterJobsPage 恰好 2 次、listJobs 0 次；合法 ?page=2 只取 1 次", async () => {
    const { requesterJobs, cookie } = await loginRequester1();
    const { orgA, orgB } = await seedTwoOrganizations();
    const ids = await saveInterleavedJobs("requester-1", orgA.id, orgB.id);

    const repoCounted = countingProxy(state.repo!);
    state.repo = repoCounted.proxy;
    const run = async (search: string) => {
      repoCounted.reset();
      const data = (await requesterJobs.loader(
        getJobsLoaderArgs({ Cookie: cookie }, search),
      )) as unknown as {
        rows: Array<{ id: string }>;
        page: number;
        total: number;
      };
      return { data, calls: { ...repoCounted.calls } };
    };

    const overflow = await run("?page=99");
    expect(overflow.data.page).toBe(2);
    expect(overflow.data.total).toBe(51);
    expect(overflow.data.rows.map((row) => row.id)).toEqual([ids[0]]);
    expect(overflow.calls.listRequesterJobsPage).toBe(2);
    expect(overflow.calls.listJobs).toBeUndefined();

    // 合法页不重取：只取 1 次。
    const valid = await run("?page=2");
    expect(valid.data.page).toBe(2);
    expect(valid.data.rows.map((row) => row.id)).toEqual([ids[0]]);
    expect(valid.calls.listRequesterJobsPage).toBe(1);
    expect(valid.calls.listJobs).toBeUndefined();
  });

  it("已隐藏的支付失败单不出现、也不计入总数（#1413）：50 张可见 + 1 张隐藏，?page=2 压回第 1 页", async () => {
    const { requesterJobs, cookie } = await loginRequester1();
    const repo = state.repo!;
    const ids: string[] = [];
    for (const i of Array.from({ length: 50 }, (_, index) => index)) {
      const saved = await saveTimedJob(
        "requester-1",
        `Job ${String(i + 1).padStart(3, "0")}`,
        new Date(Date.UTC(2027, 0, 1, 0, i, 0)),
      );
      ids.push(saved.id);
    }
    // 隐藏的支付失败单发布得最晚：不排除的话会占掉第 1 页最前一位、
    // 把最早那张挤到第 2 页。
    const hidden = await repo.saveJobAwaitingPayment(
      {
        requesterId: "requester-1",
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
    await repo.setJobPaymentIntent(hidden.id, "pi_hidden_3625");
    await repo.settleJobPayment(hidden.id, "failed", []);
    await repo.hideFailedJob(hidden.id, new Date("2027-01-06T00:00:00Z"));

    const first = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as unknown as {
      rows: Array<{ id: string }>;
      page: number;
      total: number;
    };
    expect(first.page).toBe(1);
    expect(first.total).toBe(50);
    expect(first.rows).toHaveLength(50);
    expect(first.rows.some((row) => row.id === hidden.id)).toBe(false);
    // 第 1 页恰好装下全部 50 张：最新（i=49）在前、最早（i=0）在最后。
    expect(first.rows[0]!.id).toBe(ids[49]);
    expect(first.rows.at(-1)!.id).toBe(ids[0]);

    // ?page=2 越界（总数只有一页）：压回第 1 页重取，行与第 1 页相同。
    const overflow = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }, "?page=2"),
    )) as unknown as { rows: Array<{ id: string }>; page: number };
    expect(overflow.page).toBe(1);
    expect(overflow.rows.map((row) => row.id)).toEqual(
      first.rows.map((row) => row.id),
    );
    // 隐藏单确实在库里（被查询口径排除了），不是造数失败导致的空过。
    expect(await repo.getJob(hidden.id)).toBeDefined();
  });

  it("50 张与 120 张（另加别人的单）：整份 repo 调用一致，listRequesterJobsPage 每次请求 1 次、listJobs 0 次，翻译批量调用的条目数不变", async () => {
    const { requesterJobs, cookie } = await loginRequester1();
    const repo = state.repo!;
    // 阅读者 zh-CN、标题英文：本页每一行都要调一次翻译，Translator 的
    // 调用数就是批量翻译的条目数（用例自己换上 RecordingTranslator）。
    const translator = (mockTranslation.translator = new RecordingTranslator());
    await repo.updateUserLang("requester-1", "zh-CN");
    const saveMyJobs = async (count: number, startMinute: number) => {
      for (const i of Array.from({ length: count }, (_, index) => index)) {
        await saveTimedJob(
          "requester-1",
          `Job ${String(startMinute + i + 1).padStart(3, "0")}`,
          new Date(Date.UTC(2027, 0, 1, 0, startMinute + i, 0)),
        );
      }
    };
    await saveMyJobs(50, 0);
    // 别人的单也在全表里：全平台 Job 数与本人的单数一起涨。
    await state.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    await saveTimedJob(
      "requester-2",
      "Stranger job",
      new Date(Date.UTC(2027, 0, 1, 5, 0, 0)),
    );

    const repoCounted = countingProxy(state.repo!);
    state.repo = repoCounted.proxy;
    const run = async () => {
      repoCounted.reset();
      const translatedBefore = translator.calls.length;
      const data = (await requesterJobs.loader(
        getJobsLoaderArgs({ Cookie: cookie }),
      )) as unknown as { rows: Array<{ id: string }>; total: number };
      return {
        data,
        translated: translator.calls.length - translatedBefore,
        calls: { ...repoCounted.calls },
      };
    };

    const firstRun = await run();
    expect(firstRun.data.rows).toHaveLength(50);
    // total 只计本人名下的单，别人的单不进口径。
    expect(firstRun.data.total).toBe(50);
    expect(firstRun.translated).toBe(50);
    expect(firstRun.calls.listJobs).toBeUndefined();
    expect(firstRun.calls.listRequesterJobsPage).toBe(1);
    expect(firstRun.calls.listAssignments).toBeUndefined();
    expect(firstRun.calls.listAssignmentsForJobs).toBe(1);
    expect(firstRun.calls.listLedgerEntries).toBeUndefined();
    expect(firstRun.calls.listLedgerEntriesForJobs).toBe(1);

    // 本人补到 120 张（新单发布得更晚、占满第 1 页），全平台 Job 数也涨：
    // 整份 repo 调用与翻译条目数前后一致。
    await saveMyJobs(70, 50);

    const secondRun = await run();
    expect(secondRun.data.rows).toHaveLength(50);
    expect(secondRun.data.total).toBe(120);
    expect(secondRun.translated).toBe(50);
    expect(secondRun.calls).toEqual(firstRun.calls);
  });
});

// 页面组件（#3625）：分页条翻页链接从当前 query 复制、只改 page（page=1
// 不写进 URL）；Pay now 只给待付款的个人行，Organization 名下的行不给
//（付款页对它一律 404，ADR 0007）。
describe("/requester/jobs 页面：分页条与 Pay now（#3625）", () => {
  type JobsPageData = Awaited<ReturnType<typeof requesterJobsLoader>>;

  function renderJobsPage(
    page: ComponentType,
    hydration: JobsPageData,
    search = "",
  ): string {
    const Stub = createRoutesStub([
      {
        id: "page",
        path: "/requester/jobs",
        Component: page as ComponentType,
      },
    ]);
    const query = search === "" ? "" : `?${search}`;
    return renderToStaticMarkup(
      createElement(Stub, {
        initialEntries: [`/requester/jobs${query}`],
        hydrationData: { loaderData: { page: hydration } },
      }),
    );
  }

  /** `href="/requester/jobs/<id>/pay"` 的出现次数（表格与卡片各渲染一次）。 */
  function payLinkCount(html: string, jobId: string): number {
    return html.split(`href="/requester/jobs/${jobId}/pay"`).length - 1;
  }

  it("分页条：多页时显示页码与总数；翻页链接从当前 query 复制、只改 page（page=1 不写进 URL）", async () => {
    const { requesterJobs } = await loadRoutes();
    const page = requesterJobs.default;
    const row: JobsPageData["rows"][number] = {
      id: "job-3625",
      title: "Garden tidy-up",
      status: "open",
      isDelivery: false,
      timeWindow: "1 Feb 2027, 08:00 – 10:00",
      jobPriceCents: 12_000,
      serviceFeeCents: 0,
      organizationName: null,
    };

    // 第 1 页（无其余参数）：下一页链接是 ?page=2。
    const first = renderJobsPage(
      page,
      { lang: "en", rows: [row], page: 1, total: 51, pageSize: 50 },
    );
    expect(first).toContain("Page 1 of 2 · 51 total");
    expect(first).toContain('href="/requester/jobs?page=2"');

    // 第 2 页 + 其余 query 参数：上一页保留它们、page 从 URL 里去掉；
    // 已是最后一页，下一页只是占位、没有链接。
    const second = renderJobsPage(
      page,
      { lang: "zh-CN", rows: [row], page: 2, total: 51, pageSize: 50 },
      "foo=bar",
    );
    expect(second).toContain("第 2 / 2 页 · 共 51 条");
    expect(second).toContain('href="/requester/jobs?foo=bar"');
    expect(second).not.toContain("page=1");
    expect(second).not.toContain("page=3");
  });

  it("Pay now 只给待付款的个人行，Organization 名下的行不给", async () => {
    const { requesterJobs } = await loadRoutes();
    const page = requesterJobs.default;
    const pendingPersonal: JobsPageData["rows"][number] = {
      id: "job-pay-1",
      title: "Pay me",
      status: "pendingPayment",
      isDelivery: false,
      timeWindow: "1 Feb 2027, 08:00 – 10:00",
      jobPriceCents: 30_000,
      serviceFeeCents: 1_500,
      organizationName: null,
    };
    const pendingOrg: JobsPageData["rows"][number] = {
      ...pendingPersonal,
      id: "job-pay-2",
      organizationName: "Kiwi Builders Ltd",
    };

    const html = renderJobsPage(
      page,
      {
        lang: "en",
        rows: [pendingPersonal, pendingOrg],
        page: 1,
        total: 51,
        pageSize: 50,
      },
    );

    // 个人行：表格与卡片各有一个 Pay now 链接；org 行一个都没有。
    expect(payLinkCount(html, "job-pay-1")).toBe(2);
    expect(payLinkCount(html, "job-pay-2")).toBe(0);
  });
});
