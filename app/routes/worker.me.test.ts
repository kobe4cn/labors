// /worker/me 的 loader / action 契约（#384）：未登录 302 到 /login，
// Requester / Operator（general、finance 两档）403（页面与 .data 请求都
// 挡，单页路由门禁不能只挡页面）；loader 下发当前资料（没存过为空）与
// 启用 Category 的显示串（停用的不下发，已存 id 在页面上自然不勾）；
// action 跨站 POST 抛 403 不写库（#226），非法输入 400 落字段且
// getWorkerProfile 保持旧值（不写库），合法输入覆盖保存并返回 saved，
// 重新走 loader 能看到刚保存的值（验收标准 1）。字段级恶意输入的逐类
// 断言在 app/worker/profile-form.test.ts，这里只测路由契约与「不写库」。
// 夹具与 mock 见 app/test/worker-routes.ts（写法同 worker.jobs.test.ts）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import {
  descriptionByLabel,
  linkHrefsByName,
  unescapeEntities,
} from "../test/markup";
import { countingProxy } from "../test/counting-proxy";
import { InMemoryIdentityVerificationStore } from "../core/identity-verification";

import type { Route } from "./+types/worker.me";
import { reviewWorkerCredential } from "../core/credential";
import { preconditionOf } from "../core/marketplace/shared";
import { DEFAULT_TIER_RULES } from "../core/tier";
import type { Assignment } from "../core/ports";
import { InMemoryRepository } from "../core/fakes";
import { RecordingTranslator } from "../core/fakes/translation";
import {
  catchThrown,
  resetWorkerRouteState,
  seedIdentityState,
  seedOpenJob,
  seedVerifiedIdentity,
  seedWorkerRouteUsers,
  saveWorkerProfileFixture,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
  workerRouteTranslationModule,
} from "../test/worker-routes";
import {
  IDENTITY_EXPIRED_ON,
  IDENTITY_VALID_UNTIL,
} from "../test/identity-fixtures";
import {
  emptyAndLong,
  nonStrings,
} from "../test/malicious-inputs";
import { t, type MessageKey } from "../i18n";
import { formatDayKey, localDayKey } from "../i18n/datetime";
import { fillTemplate } from "../i18n/template";
import {
  bankEchoValue,
  maskNzBankAccount,
  MAX_BANK_INPUT_ECHO_LENGTH,
  parseNzBankAccount,
} from "../worker/bank-account";
import { MAX_RADIUS_KM, MIN_RADIUS_KM } from "../worker/profile-form";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
// #635：loader 读 Reliability 走 marketplace（getReliability）。
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());
// #3533：loader 给 Ban 理由调内容翻译（getServerContentTranslator）。
vi.mock("../translate/translator.server", () =>
  workerRouteTranslationModule(),
);

beforeEach(() => {
  resetWorkerRouteState();
});

/** 假时钟组共用的基准时刻（与 workerRouteState.clock 同一时刻）。 */
const T0 = new Date("2027-01-10T08:00:00Z");
const DAY_MS = 24 * 3600_000;

/** 一条 pending 的 Credential 申请（photoRef 起可识别的名字，断言它
 * 不出现在「我的」页的下发数据里——照片只给 Operator 看）。 */
async function seedPendingCredential(typeId = "electrician") {
  return workerRouteState.repo!.createWorkerCredential({
    id: crypto.randomUUID(),
    workerId: "worker-1",
    typeId,
    licenceNumber: "EW 123456",
    photoRef: "photo-secret-ref",
    status: "pending",
    submittedAt: T0,
  });
}

/** createRoutesStub 渲染整页（hydrationData 注入 loaderData），写法同
 * worker.credentials.test.ts 的 renderPage——Link 需要 router 上下文。
 *  要渲染 action 的回显（400 / saved）时再传 actionData。 */
function renderMe(
  Page: ComponentType,
  loaderData: unknown,
  actionData?: unknown,
): string {
  const Stub = createRoutesStub([
    { id: "page", path: "/worker/me", Component: Page },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: ["/worker/me"],
      hydrationData: {
        loaderData: { page: loaderData },
        ...(actionData === undefined ? {} : { actionData: { page: actionData } }),
      },
    }),
  );
}

/** 渲染结果按可见文本比对：剥掉标签与 React SSR 在相邻文本节点之间插
 * 的 <!-- --> 分隔符——扣分数值包在 <span class="tabular-nums"> 里，
 * 整行断言（文案 · 日期 · −扣分）跨不过标签边界。 */
function visibleText(html: string): string {
  return html.replace(/<!-- -->/g, "").replace(/<[^>]*>/g, "");
}

/** 页面 + 登录（worker.me 与 session.server 在同一轮 registry）。 */
async function loadMe() {
  vi.resetModules();
  const workerMe = await import("./worker.me");
  const { commitLogin } = await import("../auth/session.server");
  return { ...workerMe, commitLogin, Page: workerMe.default };
}

function meLoaderArgs(
  headers: Record<string, string> = {},
  url = "http://x/worker/me",
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** action 的 args：POST 到页面自身，Origin 默认同站（跨站用例另传）。 */
function meActionArgs(
  fd: FormData,
  headers: Record<string, string> = {},
): Route.ActionArgs {
  return {
    request: new Request("http://x/worker/me", {
      method: "post",
      headers: { Origin: "http://x", ...headers },
      body: fd,
    }),
    params: {},
    context: {},
  } as Route.ActionArgs;
}

/** 一份合法表单（可再 set / append 覆盖）。 */
function validForm(): FormData {
  const fd = new FormData();
  fd.set("homeSuburb", "Ōtāhuhu");
  fd.set("homeCity", "Auckland");
  fd.set("radiusKm", "50");
  fd.set("categoryIds", "general-repair");
  fd.set("equipment", "ute");
  return fd;
}

/** 短信偏好表单（#651）：三个输入框都提交（与页面真实提交同形），可再 set 覆盖。 */
function smsForm(): FormData {
  const fd = new FormData();
  fd.set("intent", "sms-preferences");
  fd.set("quietStart", "");
  fd.set("quietEnd", "");
  fd.set("dailySmsLimit", "");
  return fd;
}

/** 收款银行账户表单（#1306）：与页面真实提交同形，可再 set 覆盖。 */
function bankForm(
  accountName = "Test Worker",
  accountNumber = "12-3456-7654367-00",
): FormData {
  const fd = new FormData();
  fd.set("intent", "bank-account");
  fd.set("accountName", accountName);
  fd.set("accountNumber", accountNumber);
  return fd;
}

/** action 直接调用的返回形状（data() 的 TypedResponse）。 */
type ActionData = {
  data: {
    intent?: "profile" | "sms" | "bank";
    errors?: Record<string, string>;
    values?: Record<string, unknown>;
    saved?: boolean;
    profileRequired?: boolean;
  } | null;
  init?: ResponseInit;
};

/** loader 下发的 profile 形状。 */
type LoaderProfile = {
  profile: {
    homeSuburb: string;
    homeCity: string;
    radiusKm: string;
    categoryIds: string[];
    equipment: string[];
    spokenLanguages: string[];
    quietStart: string;
    quietEnd: string;
    dailySmsLimit: string;
  };
  categories: { id: string; name: string }[];
  /** 城区选择（#2460）：城市全量名单与回填城市的城区名单。 */
  cities: string[];
  suburbs: string[];
};

/** loader 下发的 tier 形状（#489，tierProgress 的返回）。 */
type LoaderTier = {
  tier: string;
  stats: {
    completedJobs: number;
    averageRating: number | null;
    ratingCount: number;
  };
  maxConcurrent: number;
  next?: {
    tier: string;
    jobsShort: number;
    minAverageRating: number | null;
    ratingMet: boolean;
    requiresCredential: boolean;
  };
};

/** loader 下发的 reliability 形状（#635，服务端序列化后：日期已格式化、
 *  factors 已剥掉 assignmentId；disputeLoss 没有 severity 键，recovery
 *  没有 claimId / assignmentId（#1048））。 */
type LoaderReliability = {
  score: number;
  minScoreToGrab: number;
  grabBlock: "suspended" | "reliabilityLow" | null;
  suspendedUntil: string | null;
  factors: Array<
    | { kind: string; severity: string; at: string; deduction: number }
    | { kind: string; at: string; deduction: number }
    | { kind: string; cause: string; at: string; deduction: number }
  >;
};

describe("/worker/me：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Fworker%2Fme", async () => {
    const { loader } = await loadMe();

    const caught = await catchThrown(() => loader(meLoaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Fworker%2Fme",
    );
  });

  it("Requester 登录：403", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      loader(meLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Operator 登录（finance 档）：403", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const caught = await catchThrown(() =>
      loader(meLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Operator 登录（general 档）：同样 403", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // general 档要另建（seedWorkerRouteUsers 的 operator-1 是 finance）。
    await workerRouteState.repo!.createUser({
      id: "operator-general",
      phone: "+64210000006",
      role: "operator",
      operatorPermission: "general",
    });
    const cookie = await commitLogin(
      new Request("http://x/"),
      "operator-general",
    );

    const caught = await catchThrown(() =>
      loader(meLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Requester / Operator 两档用 .data 请求：同样 403", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "operator-general",
      phone: "+64210000006",
      role: "operator",
      operatorPermission: "general",
    });

    for (const userId of ["requester-1", "operator-1", "operator-general"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        loader(
          meLoaderArgs({ Cookie: cookie }, "http://x/worker/me.data"),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/worker/me loader：当前资料", () => {
  it("种子 Worker：资料原样下发，启用 Category 带显示名", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile;

    expect(result.profile.homeSuburb).toBe("Ōtāhuhu");
    expect(result.profile.homeCity).toBe("Auckland");
    expect(result.profile.radiusKm).toBe("50");
    expect(result.profile.categoryIds).toContain("plumbing");
    expect(result.profile.equipment).toContain("ute");
    // 预置 Category 全部启用；显示名按语言字典（en）拼好。
    expect(result.categories).toHaveLength(15);
    expect(result.categories.find((c) => c.id === "plumbing")!.name).toBe(
      "Plumbing",
    );
  });

  it("没资料的 Worker（第一次打开）：全空，Category 列表照常下发", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 不动夹具：另建一个没资料的 Worker（票 Watch out）。
    await workerRouteState.repo!.createUser({
      id: "worker-3",
      phone: "+64210000007",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-3");

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile;

    expect(result.profile).toEqual({
      homeSuburb: "",
      homeCity: "",
      radiusKm: "",
      categoryIds: [],
      equipment: [],
      // 会说的语言（#2814）：没资料时空数组。
      spokenLanguages: [],
      // 短信偏好（#651）：没资料时三空串（不限）。
      quietStart: "",
      quietEnd: "",
      dailySmsLimit: "",
    });
    expect(result.categories).toHaveLength(15);
  });

  it("停用的 Category 不下发（页面上没有对应复选框，已存 id 不勾）", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const plumbing = (await workerRouteState.repo!.getCategory("plumbing"))!;
    await workerRouteState.repo!.saveCategory({
      ...plumbing,
      active: false,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile;

    expect(result.categories.map((c) => c.id)).not.toContain("plumbing");
    expect(result.categories).toHaveLength(14);
  });
});

describe("/worker/me loader：城区选择回填（#2460）", () => {
  it("旧写法回填规范名：otahuhu/auckland 下发 Ōtāhuhu/Auckland，名单是 Auckland 的城区（验收标准 3）", async () => {
    const { loader, commitLogin } = await loadMe();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    // 旧资料：库里存的是大小写不同、没有长音符号的写法。
    await saveWorkerProfileFixture(repo, "worker-1", {
      suburb: "otahuhu",
      city: "auckland",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile;

    expect(result.profile.homeSuburb).toBe("Ōtāhuhu");
    expect(result.profile.homeCity).toBe("Auckland");
    // 城市名单：前六项按固定顺序（Auckland、Wellington、Christchurch、
    // Hamilton、Tauranga、Dunedin），其余按字母排。
    expect(result.cities.slice(0, 6)).toEqual([
      "Auckland",
      "Wellington",
      "Christchurch",
      "Hamilton",
      "Tauranga",
      "Dunedin",
    ]);
    // 城区名单：只含回填城市（Auckland）的 LINZ 城区——规范名、已排序，
    // 不含其他城市的城区。
    expect(result.suburbs).toContain("Ōtāhuhu");
    expect(result.suburbs).toContain("Manukau City Centre");
    expect(result.suburbs).not.toContain("Te Aro");
    expect(result.suburbs).toEqual([...result.suburbs].sort());
  });

  it("查不到的组合：资料原样回填、城区名单为空，城市名单照常下发", async () => {
    const { loader, commitLogin } = await loadMe();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    await saveWorkerProfileFixture(repo, "worker-1", {
      suburb: "Nowhere",
      city: "Auckland",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile;

    expect(result.profile.homeSuburb).toBe("Nowhere");
    expect(result.profile.homeCity).toBe("Auckland");
    expect(result.suburbs).toEqual([]);
    expect(result.cities.slice(0, 1)).toEqual(["Auckland"]);
  });

  it("没资料的 Worker：回填空串、suburbs 为空、cities 照常下发", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "worker-3",
      phone: "+64210000007",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-3");

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile;

    expect(result.profile.homeSuburb).toBe("");
    expect(result.profile.homeCity).toBe("");
    expect(result.suburbs).toEqual([]);
    expect(result.cities).toContain("Auckland");
    expect(result.cities.length).toBeGreaterThan(1);
  });

  it("SSR：水合前仍渲染 homeSuburb / homeCity 两个 Input（不开 JS 照旧提交），没有下拉", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile;
    const html = renderMe(Page, result);

    // 两个原生 Input 在 SSR 里带回填值（水合后才换成下拉 / combobox）。
    const suburbInput = html.match(/<input[^>]*name="homeSuburb"[^>]*>/);
    expect(suburbInput).not.toBeNull();
    expect(suburbInput?.[0]).toContain('value="Ōtāhuhu"');
    const cityInput = html.match(/<input[^>]*name="homeCity"[^>]*>/);
    expect(cityInput).not.toBeNull();
    expect(cityInput?.[0]).toContain('value="Auckland"');
    // 水合前没有下拉控件：城市不是 select、城区不是 listbox（输入已存在，
    // 否定断言不空过）。
    expect(html).not.toContain("<select");
    expect(html).not.toContain('role="listbox"');
  });
});

describe("/worker/me loader：Tier 与升级条件（#489）", () => {
  it("种子 worker-1：newcomer、0 单、暂无评分、并发 3；到 skilled 还差 10 单、平均分需达 4.0", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile & { tier: LoaderTier };

    expect(result.tier).toEqual({
      tier: "newcomer",
      stats: { completedJobs: 0, averageRating: null, ratingCount: 0 },
      maxConcurrent: 3,
      next: {
        tier: "skilled",
        jobsShort: 10,
        minAverageRating: 4,
        ratingMet: false,
        requiresCredential: false,
      },
    });
  });

  it("有 accepted 的 Assignment 和评分后统计随之变化（1 单、平均分 5、缺口 9）", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await acceptedAssignment(workerRouteState.repo!, 0);
    await workerRouteState.repo!.saveRating({
      assignmentId: assignment.id,
      raterSide: "requester",
      raterId: "requester-1",
      rateeId: "worker-1",
      score: 5,
      createdAt: new Date("2027-01-12T00:00:00Z"),
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as { tier: LoaderTier };

    expect(result.tier.stats).toEqual({
      completedJobs: 1,
      averageRating: 5,
      ratingCount: 1,
    });
    expect(result.tier.next).toMatchObject({ jobsShort: 9, ratingMet: true });
  });

  it("saveTierRules 改规则后（skilled 2 单、newcomer 并发 4）：缺口与并发上限随之变化", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 合法改动：完成单数门槛仍单调不降（0 ≤ 2 ≤ 50）。
    const changed = DEFAULT_TIER_RULES.map((rule) => ({ ...rule }));
    for (const rule of changed) {
      if (rule.tier === "newcomer") {
        rule.maxConcurrentAssignments = 4;
      } else if (rule.tier === "skilled") {
        rule.minCompletedJobs = 2;
      }
    }
    await workerRouteState.repo!.saveTierRules(changed);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as { tier: LoaderTier };

    expect(result.tier.maxConcurrent).toBe(4);
    expect(result.tier.next).toMatchObject({ jobsShort: 2 });
  });

  // #1160：tierForWorker 已顺带带回当前档规则（#978），loader 不再单独
  // 读一次 listTierRules。
  it("每次请求只读一次 Tier 规则（listTierRules 的 spy 计数为 1）（#1160）", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const reads = vi.spyOn(workerRouteState.repo!, "listTierRules");
    try {
      await loader(meLoaderArgs({ Cookie: cookie }));
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
  });
});

describe("/worker/me loader：Reliability 卡片（#635）", () => {
  /** 假时钟的 T0（放弃发生在 T0）与暂停到期（T0 + 7 天）的展示串。 */
  const T0_DAY = formatDayKey(localDayKey(T0), "en");
  const SUSPENDED_DAY = formatDayKey(
    localDayKey(new Date(T0.getTime() + 7 * DAY_MS)),
    "en",
  );

  /** 三次轻度放弃（窗口开始前 ≥24 小时，FakeClock 停在 T0）：触发 7 天
   * 暂停；返回被放弃的 assignmentId（隐私断言用）。 */
  async function seedThreeLightAbandonments(): Promise<string[]> {
    const { getServerMarketplace } = await import("../core/marketplace.server");
    const marketplace = getServerMarketplace();
    const assignmentIds: string[] = [];
    for (const slot of [0, 1, 2]) {
      const job = await seedOpenJob(workerRouteState.repo!, undefined, {
        slot,
      });
      const grabbed = await marketplace.grab("worker-1", job.id);
      await marketplace.abandon("worker-1", grabbed.id);
      assignmentIds.push(grabbed.id);
    }
    return assignmentIds;
  }

  /** 三条不同日期的轻度放弃（#2693）：时钟拨回 T0 前 3/2/1 天各放弃
   * 一张单（slot 错开时间窗；时间窗从 2027-01-11T20:00Z 起，三天都早
   * 于开始 24 小时以上，仍是轻度），每条结束即拨回，最后时钟停在 T0
   * ——getReliability 的 now 与放弃时间戳共用同一假时钟。返回被放弃的
   * assignmentId（隐私断言用）。 */
  async function seedAbandonmentsOnThreeDays(): Promise<string[]> {
    const { getServerMarketplace } = await import("../core/marketplace.server");
    const marketplace = getServerMarketplace();
    const clock = workerRouteState.clock!;
    const assignmentIds: string[] = [];
    for (const [slot, offsetDays] of [3, 2, 1].entries()) {
      const before = clock.now();
      clock.set(new Date(T0.getTime() - offsetDays * DAY_MS));
      try {
        const job = await seedOpenJob(workerRouteState.repo!, undefined, {
          slot,
        });
        const grabbed = await marketplace.grab("worker-1", job.id);
        await marketplace.abandon("worker-1", grabbed.id);
        assignmentIds.push(grabbed.id);
      } finally {
        clock.set(before);
      }
    }
    return assignmentIds;
  }

  /** 一条 No-show 记录（#2548）：Grab 后由规则到点判 No-show——测试
   * 直接用 transitionAssignment 写 noShowAt（status 转 withdrawn，与
   * abandonedAt 互斥），同 app/core/marketplace.test.ts 的造数。返回
   * assignmentId（隐私断言用）。 */
  async function seedOneNoShow(): Promise<string> {
    const { getServerMarketplace } = await import("../core/marketplace.server");
    const marketplace = getServerMarketplace();
    const job = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const current = await marketplace.getAssignment(grabbed.id);
    if (current === undefined) {
      throw new Error("前置 assignment 不存在");
    }
    const updated = await workerRouteState.repo!.transitionAssignment(
      { ...current, status: "withdrawn", noShowAt: T0 },
      preconditionOf("grabbed", current),
    );
    if (updated === undefined) {
      throw new Error("前置条件不满足：assignment 不在 grabbed");
    }
    return grabbed.id;
  }

  /** 把一条已判定的 No-show 撤销（#3311）：Worker 发起申诉、Operator
   * 裁定误判成立（写法同 requester.jobs.$jobId.test.ts #2734 的
   * judgedWithVerdict，裁定走 raw store、显式 at）。 */
  async function overturnOneNoShow(assignmentId: string): Promise<void> {
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().openNoShowAppeal("worker-1", assignmentId, {
      text: "I was there, check-in kept failing.",
      lang: "en",
    });
    await workerRouteState.disputeStore!.resolveNoShowAppeal(assignmentId, {
      verdict: "noShowOverturned",
      operatorId: "operator-1",
      at: T0,
    });
  }

  /** 直接在仓库层造一条已判定的 No-show（#3311 合并排序用）：不走
   * Grab——三次放弃后 Worker 已进入暂停期，Grab 会被 Reliability 门禁
   * 拒掉；repo.claimJob 不做门禁。判定时刻仍是 T0（比三条放弃都新，
   * 撤销行排第一行）。 */
  async function seedOneNoShowByClaim(): Promise<string> {
    const repo = workerRouteState.repo!;
    const job = await seedOpenJob(repo, undefined, { slot: 3 });
    const claimed = await repo.claimJob(job.id, "worker-1", T0);
    if (claimed === undefined) {
      throw new Error("前置 claimJob 意外返回 undefined");
    }
    const updated = await repo.transitionAssignment(
      { ...claimed, status: "withdrawn", noShowAt: T0 },
      preconditionOf("grabbed", claimed),
    );
    if (updated === undefined) {
      throw new Error("前置条件不满足：assignment 不在 grabbed");
    }
    return claimed.id;
  }

  it("种子 worker-1：100 分、阈值 60、空列表显示空状态文案，无暂停 / 过低提示", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      reliability: LoaderReliability;
    };

    expect(result.reliability).toEqual({
      score: 100,
      minScoreToGrab: 60,
      grabBlock: null,
      suspendedUntil: null,
      factors: [],
    });

    const html = renderMe(Page, result);
    expect(html).toContain("No deductions yet.");
    expect(html).not.toContain("grab new jobs until");
    expect(html).not.toContain("too low to grab jobs");
  });

  // e2e 按 region / form 的可访问名称圈出 Tier 卡片和三张表单（#847）：
  // 删掉任何一个 aria-label，对应定位就找不到；名称随界面语言走字典。
  it("Tier 卡片外层 section 与三张表单各带一个按语言翻译的 aria-label", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const result = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      lang: string;
    };
    const cases = [
      {
        lang: "en",
        tier: "Tier",
        forms: ["Service area", "Text alerts", "Bank account for payouts"],
      },
      {
        lang: "zh-CN",
        tier: t("zh-CN", "worker.me.tier.section"),
        forms: [
          t("zh-CN", "worker.me.section.serviceArea"),
          t("zh-CN", "worker.me.sms.section"),
          t("zh-CN", "worker.me.bank.section"),
        ],
      },
    ];
    for (const { lang, tier, forms } of cases) {
      const html = renderMe(Page, { ...result, lang });
      expect(html.match(/<section aria-label="[^"]*">/g)).toEqual([
        `<section aria-label="${tier}">`,
      ]);
      expect(
        html
          .match(/<form[^>]*aria-label="[^"]*"/g)
          ?.map((tag) => /aria-label="([^"]*)"/.exec(tag)?.[1]),
      ).toEqual(forms);
    }
  });

  it("三次轻度放弃：85 分、暂停提示带到期日、三条轻度扣分记录，不显示过低", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignmentIds = await seedThreeLightAbandonments();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      reliability: LoaderReliability;
    };

    expect(result.reliability.score).toBe(85);
    expect(result.reliability.grabBlock).toBe("suspended");
    expect(result.reliability.suspendedUntil).toBe(SUSPENDED_DAY);
    expect(result.reliability.factors).toEqual([
      { kind: "abandonment", severity: "light", at: T0_DAY, deduction: 5 },
      { kind: "abandonment", severity: "light", at: T0_DAY, deduction: 5 },
      { kind: "abandonment", severity: "light", at: T0_DAY, deduction: 5 },
    ]);

    const html = renderMe(Page, result);
    expect(html).toContain("grab new jobs until");
    expect(html).toContain(SUSPENDED_DAY);
    expect(html).toContain("Light abandonment");
    expect(html).not.toContain("too low to grab jobs");

    // 隐私（验收标准 2）：卡片只下发本人的分数与扣分，不出现关联的
    // assignmentId、Job 地址或 Requester。
    for (const id of assignmentIds) {
      expect(JSON.stringify(result)).not.toContain(id);
      expect(html).not.toContain(id);
    }
    expect(JSON.stringify(result)).not.toContain("12 Main Street");
    expect(JSON.stringify(result)).not.toContain("Mt Wellington");
    expect(JSON.stringify(result)).not.toContain("requester-1");
  });

  // #2693（验收标准 1）：明细按事件时间倒序——三条不同日期的扣分，
  // 最新一天的排第一行。排序必须用原始时间戳做（loader 才能排对）。
  it("三条不同日期的放弃：明细最新一天的排第一行、最早的排最后一行", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignmentIds = await seedAbandonmentsOnThreeDays();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      reliability: LoaderReliability;
    };

    // 逐项断言顺序：T0 前一天（最新）在前、前三天（最早）在后；三条
    // 都是轻度，各扣 5 分。
    const dayKeys = [1, 2, 3].map((days) =>
      formatDayKey(localDayKey(new Date(T0.getTime() - days * DAY_MS)), "en"),
    );
    expect(dayKeys[0]).not.toBe(dayKeys[1]);
    expect(dayKeys[1]).not.toBe(dayKeys[2]);
    expect(result.reliability.factors).toEqual([
      { kind: "abandonment", severity: "light", at: dayKeys[0], deduction: 5 },
      { kind: "abandonment", severity: "light", at: dayKeys[1], deduction: 5 },
      { kind: "abandonment", severity: "light", at: dayKeys[2], deduction: 5 },
    ]);

    // 按元素断言页面顺序：三条 li 的可见文本依最新 → 最早出现。
    const html = renderMe(Page, result);
    const rows = (html.match(/<li\b[\s\S]*?<\/li>/g) ?? []).filter((li) =>
      visibleText(li).includes("Light abandonment"),
    );
    expect(rows).toHaveLength(3);
    for (const [index, key] of dayKeys.entries()) {
      expect(visibleText(rows[index])).toContain(
        `Light abandonment · ${key} · −5`,
      );
    }

    // 隐私同既有用例：关联的 assignmentId 不下发。
    for (const id of assignmentIds) {
      expect(JSON.stringify(result)).not.toContain(id);
    }
  });

  it("三条 Dispute 败诉（桩）：40 分、过低提示、不显示暂停", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 败诉事件桩（写法照 app/core/marketplace.test.ts 的 lossEventsStub）：
    // 只给 worker-1 三条，at 都在 T0。
    workerRouteState.disputesStub = {
      get: async () => undefined,
      listReworkExpiring: async () => [],
      lossEventsForWorker: async (workerId) =>
        workerId === "worker-1"
          ? Array.from({ length: 3 }, (_, i) => ({
              workerId,
              assignmentId: `disputed-${i}`,
              at: T0,
            }))
          : [],
    };
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      reliability: LoaderReliability;
    };

    expect(result.reliability.score).toBe(40);
    expect(result.reliability.grabBlock).toBe("reliabilityLow");
    expect(result.reliability.suspendedUntil).toBeNull();
    expect(result.reliability.factors).toEqual([
      { kind: "disputeLoss", at: T0_DAY, deduction: 20 },
      { kind: "disputeLoss", at: T0_DAY, deduction: 20 },
      { kind: "disputeLoss", at: T0_DAY, deduction: 20 },
    ]);

    const html = renderMe(Page, result);
    expect(html).toContain("too low to grab jobs");
    expect(html).toContain("Dispute lost");
    expect(html).not.toContain("grab new jobs until");
    // 隐私：败诉事件的 assignmentId 不进下发数据与页面。
    expect(JSON.stringify(result.reliability)).not.toContain("disputed-0");
    expect(html).not.toContain("disputed-0");
  });

  /** Recovery 事件桩（#1048，写法照上面的 Dispute 败诉桩与
   * app/core/marketplace.test.ts 的 recoveriesStub）：只给 worker-1 两条，
   * 一条 refused、一条 timedOut；claimId 用能识别的值（隐私断言用）。 */
  function seedTwoRecoveries(): void {
    workerRouteState.recoveriesStub = {
      recoveryEventsForWorker: async (workerId) =>
        workerId === "worker-1"
          ? [
              {
                workerId,
                claimId: "wc-0",
                cause: "refused",
                source: "guarantee",
                at: T0,
              },
              {
                workerId,
                claimId: "wc-1",
                cause: "timedOut",
                source: "guarantee",
                at: T0,
              },
            ]
          : [],
    };
  }

  it("两条 Recovery 扣分（桩）：70 分、无暂停 / 过低提示，文案区分拒绝返修与返修超时（#1048）", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    seedTwoRecoveries();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      reliability: LoaderReliability;
    };

    // 拒绝返修扣 20、返修超时扣 10：100 − 20 − 10 = 70。Recovery 不计
    // 入暂停，也没低于阈值 60：无暂停、无过低提示。
    expect(result.reliability.score).toBe(70);
    expect(result.reliability.grabBlock).toBeNull();
    expect(result.reliability.suspendedUntil).toBeNull();
    // 整条比对（验收标准 1）：序列化后只有 kind / cause / at / deduction，
    // 同时证明 claimId、assignmentId 都没带出去。
    expect(result.reliability.factors).toEqual([
      { kind: "recovery", cause: "refused", at: T0_DAY, deduction: 20 },
      { kind: "recovery", cause: "timedOut", at: T0_DAY, deduction: 10 },
    ]);

    const html = renderMe(Page, result);
    // 整行比对（验收标准 2）：文案 + 日期 + 扣分数值。
    const text = visibleText(html);
    expect(text).toContain(`Warranty repair refused · ${T0_DAY} · −20`);
    expect(text).toContain(`Warranty repair timed out · ${T0_DAY} · −10`);
    // 隐私：claimId 不进下发数据与页面；recovery 也不落进 disputeLoss
    // 分支显示成 "Dispute lost"。
    expect(JSON.stringify(result)).not.toContain("wc-0");
    expect(html).not.toContain("wc-0");
    expect(html).not.toContain("Dispute lost");
  });

  it("中文界面：Recovery 扣分显示「拒绝返修」「返修超时」（#1048）", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    seedTwoRecoveries();
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      reliability: LoaderReliability;
    };
    expect(result.reliability.factors).toEqual([
      {
        kind: "recovery",
        cause: "refused",
        at: formatDayKey(localDayKey(T0), "zh-CN"),
        deduction: 20,
      },
      {
        kind: "recovery",
        cause: "timedOut",
        at: formatDayKey(localDayKey(T0), "zh-CN"),
        deduction: 10,
      },
    ]);

    const html = renderMe(Page, result);
    const text = visibleText(html);
    expect(text).toContain(
      `拒绝返修 · ${formatDayKey(localDayKey(T0), "zh-CN")} · −20`,
    );
    expect(text).toContain(
      `返修超时 · ${formatDayKey(localDayKey(T0), "zh-CN")} · −10`,
    );
    expect(html).not.toContain("Warranty repair refused");
  });

  it("No-show 扣分（#2548）：一条 noShow 记录 60 分，明细恰好一条「No-show −40」的 li，assignmentId 不下发", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignmentId = await seedOneNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      reliability: LoaderReliability;
    };

    // No-show 扣 40（#2548）：100 − 40 = 60，仍不低于阈值 60；
    // 1 次 < 3 次，不暂停。Recovery 的桩没设，没有别的扣分。
    expect(result.reliability.score).toBe(60);
    expect(result.reliability.grabBlock).toBeNull();
    expect(result.reliability.suspendedUntil).toBeNull();
    // 整条比对（验收标准 1）：序列化后只有 kind / overturned / at /
    // deduction，同时证明 assignmentId 没带出去。这条 No-show 没申诉
    // （#3311），overturned 是 false，分值文案仍是 −40。
    expect(result.reliability.factors).toEqual([
      { kind: "noShow", overturned: false, at: T0_DAY, deduction: 40 },
    ]);
    expect(JSON.stringify(result)).not.toContain(assignmentId);

    // 按 <li> 元素断言（验收标准 3）：恰好一条含「No-show」且含「−40」。
    const html = renderMe(Page, result);
    expect(html).not.toContain("No deductions yet.");
    const noShowRows = (html.match(/<li\b[\s\S]*?<\/li>/g) ?? []).filter(
      (li) => visibleText(li).includes("No-show"),
    );
    expect(noShowRows).toHaveLength(1);
    expect(visibleText(noShowRows[0])).toContain(`No-show · ${T0_DAY} · −40`);
  });

  it("中文界面：No-show 扣分显示「No-show −40」（#2548）", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedOneNoShow();
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      reliability: LoaderReliability;
    };
    const zhDay = formatDayKey(localDayKey(T0), "zh-CN");
    expect(result.reliability.factors).toEqual([
      { kind: "noShow", overturned: false, at: zhDay, deduction: 40 },
    ]);

    // 按 <li> 元素断言（验收标准 3，中文）：文案仍是「No-show」（GLOSSARY
    // 中文正文不译），不是空状态、也没落进 Abandonment 档的文案。
    const html = renderMe(Page, result);
    expect(html).not.toContain("暂无扣分记录");
    expect(html).not.toContain("轻度放弃");
    const noShowRows = (html.match(/<li\b[\s\S]*?<\/li>/g) ?? []).filter(
      (li) => visibleText(li).includes("No-show"),
    );
    expect(noShowRows).toHaveLength(1);
    expect(visibleText(noShowRows[0])).toContain(`No-show · ${zhDay} · −40`);
  });

  // #3311（验收标准 2）：误判成立后，工人的扣分记录里能看到这条
  // No-show 与「已撤销」状态——assessment 不重算（读取层已跳过撤销行），
  // 撤销行由 reliabilityDetailFor 单独带出，页面显示「已撤销，已还 40 分」。
  it("已撤销的 No-show：分数回到 100，明细一条「No-show · 日期 · Overturned, 40 points refunded」，assignmentId 不下发", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignmentId = await seedOneNoShow();
    await overturnOneNoShow(assignmentId);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      reliability: LoaderReliability;
    };

    // 撤销行不在 assessment.factors 里（#2692 读取层跳过）：分数回到
    // 100，不因撤销重算。
    expect(result.reliability.score).toBe(100);
    expect(result.reliability.grabBlock).toBeNull();
    // 撤销行单独带出并合并进明细：整条比对（序列化后只有 kind /
    // overturned / at / deduction），同时证明 assignmentId 没带出去。
    expect(result.reliability.factors).toEqual([
      { kind: "noShow", overturned: true, at: T0_DAY, deduction: 40 },
    ]);
    expect(JSON.stringify(result)).not.toContain(assignmentId);

    // 按 <li> 元素断言：恰好一条含「No-show」的行，显示撤销文案而不是
    // −40，也不是空状态。
    const html = renderMe(Page, result);
    expect(html).not.toContain("No deductions yet.");
    expect(html).not.toContain("−40");
    const noShowRows = (html.match(/<li\b[\s\S]*?<\/li>/g) ?? []).filter(
      (li) => visibleText(li).includes("No-show"),
    );
    expect(noShowRows).toHaveLength(1);
    expect(visibleText(noShowRows[0])).toContain(
      `No-show · ${T0_DAY} · Overturned, 40 points refunded`,
    );
  });

  it("中文界面：已撤销的 No-show 显示「已撤销，已还 40 分」（#3311）", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignmentId = await seedOneNoShow();
    await overturnOneNoShow(assignmentId);
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      reliability: LoaderReliability;
    };
    const zhDay = formatDayKey(localDayKey(T0), "zh-CN");
    expect(result.reliability.factors).toEqual([
      { kind: "noShow", overturned: true, at: zhDay, deduction: 40 },
    ]);

    const html = renderMe(Page, result);
    expect(html).not.toContain("暂无扣分记录");
    const noShowRows = (html.match(/<li\b[\s\S]*?<\/li>/g) ?? []).filter(
      (li) => visibleText(li).includes("No-show"),
    );
    expect(noShowRows).toHaveLength(1);
    expect(visibleText(noShowRows[0])).toContain(
      `No-show · ${zhDay} · 已撤销，已还 40 分`,
    );
  });

  it("已撤销的 No-show 与放弃扣分合并：先按原始时间戳倒序再格式化，撤销行按判定时刻排在最新（#3311）", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 三条不同日期的轻度放弃（T0 前 1/2/3 天）+ 一条 T0 判定、后撤销的
    // No-show：撤销行按判定时刻排第一行（#2693 同口径：排序用原始
    // 时间戳，格式化后的串只有日期、同日先后会丢）。No-show 用仓库层
    // 直造（暂停期 Grab 被拒，见 seedOneNoShowByClaim）。
    const assignmentIds = await seedAbandonmentsOnThreeDays();
    const assignmentId = await seedOneNoShowByClaim();
    await overturnOneNoShow(assignmentId);
    expect(assignmentIds).toHaveLength(3);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      reliability: LoaderReliability;
    };

    // 分数只数 assessment：三条轻度放弃共 −15，撤销的 No-show 不扣。
    expect(result.reliability.score).toBe(85);
    const dayKeys = [1, 2, 3].map((days) =>
      formatDayKey(localDayKey(new Date(T0.getTime() - days * DAY_MS)), "en"),
    );
    expect(result.reliability.factors).toEqual([
      { kind: "noShow", overturned: true, at: T0_DAY, deduction: 40 },
      { kind: "abandonment", severity: "light", at: dayKeys[0], deduction: 5 },
      { kind: "abandonment", severity: "light", at: dayKeys[1], deduction: 5 },
      { kind: "abandonment", severity: "light", at: dayKeys[2], deduction: 5 },
    ]);
    expect(JSON.stringify(result)).not.toContain(assignmentId);

    // 按元素断言页面顺序：撤销行第一行，三条放弃依最新 → 最早。
    const html = renderMe(Page, result);
    const rows = (html.match(/<li\b[\s\S]*?<\/li>/g) ?? []).filter(
      (li) =>
        visibleText(li).includes("No-show") ||
        visibleText(li).includes("Light abandonment"),
    );
    expect(rows).toHaveLength(4);
    expect(visibleText(rows[0])).toContain(
      `No-show · ${T0_DAY} · Overturned, 40 points refunded`,
    );
    for (const [index, key] of dayKeys.entries()) {
      expect(visibleText(rows[index + 1])).toContain(
        `Light abandonment · ${key} · −5`,
      );
    }
  });

  it("中文界面：卡片与提示文案走字典，日期按 zh-CN 格式化", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedThreeLightAbandonments();
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      lang: string;
      reliability: LoaderReliability;
    };

    expect(result.lang).toBe("zh-CN");
    expect(result.reliability.suspendedUntil).toBe(
      formatDayKey(
        localDayKey(new Date(T0.getTime() + 7 * DAY_MS)),
        "zh-CN",
      ),
    );

    const html = renderMe(Page, result);
    expect(html).toContain("暂停抢单至");
    expect(html).toContain("轻度放弃");
    expect(html).toContain("扣分记录");
    // 有扣分记录时不显示空状态文案。
    expect(html).not.toContain("暂无扣分记录。");
  });
});

/** 造一张 worker-1 已验收（accepted）的 Assignment：做法照
 * app/core/repository-contract.ts 的 acceptedAssignment——saveJob →
 * claim → transitionAssignment 到 accepted；直接走仓库层，不经过
 * marketplace 的 Grab / 完工校验。 */
async function acceptedAssignment(
  repo: InMemoryRepository,
  slot: number,
): Promise<Assignment> {
  const job = await seedOpenJob(repo, undefined, { slot });
  const claimed = await repo.claimJob(
    job.id,
    "worker-1",
    new Date("2027-01-10T09:00:00Z"),
  );
  if (claimed === undefined) {
    throw new Error(`claimJob(${job.id}, worker-1) 意外返回 undefined`);
  }
  const accepted: Assignment = {
    ...claimed,
    status: "accepted",
    acceptedAt: new Date("2027-01-11T22:00:00Z"),
  };
  const transitioned = await repo.transitionAssignment(accepted, {
    status: "grabbed",
    rejections: 0,
    variations: 0,
    variationPending: false,
    disputed: false,
  });
  if (transitioned === undefined) {
    throw new Error("transitionAssignment 到 accepted 意外返回 undefined");
  }
  return transitioned;
}

/** loader 下发的 Ban 提示形状（#2009）：只有理由与到期（ISO 字符串或
 *  null），operatorId / bannedAt 不离开服务端；#3533 起有译文才多
 *  translatedReason（en 读中文理由）。 */
type LoaderBan = {
  ban: {
    reason: string;
    expiresAt: string | null;
    translatedReason?: string;
  } | null;
};

describe("/worker/me：Ban 提示（#2009）", () => {
  const REASON = "Repeated no-shows after acceptance";
  /** 有到期日的 Ban：到 T0 + 7 天，恰好推到到期时刻算已到期（≤ now）。 */
  const EXPIRES_AT = new Date(T0.getTime() + 7 * DAY_MS);

  async function seedBan(expiresAt: Date | null, reason: string = REASON) {
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const ok = await repo.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason,
      expiresAt,
      at: T0,
    });
    if (!ok) {
      throw new Error("banWorker 意外返回 false");
    }
  }

  it("有到期日：loader 下发完整 ban（整对象只含 reason 与 ISO expiresAt），页面 id=\"ban\" 恰好一处、标题与到期行齐全", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedBan(EXPIRES_AT);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderBan;

    // 整个对象相等：多出 operatorId / bannedAt 会在这条就变红（只下发
    // 理由与到期）。
    expect(result.ban).toEqual({
      reason: REASON,
      expiresAt: EXPIRES_AT.toISOString(),
    });

    const html = renderMe(Page, result);
    // 先断言存在且唯一，下面的否定断言才有意义（#1101）。
    expect(html.match(/id="ban"/g)).toHaveLength(1);
    expect(html).toContain(t("en", "worker.ban.title"));
    expect(html).toContain(
      fillTemplate(t("en", "worker.ban.until"), {
        // 按 Operator 定的最后一天显示（存储时刻退 1 毫秒取本地日，#2846）。
        date: formatDayKey(
          localDayKey(new Date(EXPIRES_AT.getTime() - 1)),
          "en",
        ),
      }),
    );
    expect(html).toContain(REASON);
  });

  it("不设到期：expiresAt 为 null，页面显示「直到平台解除」", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedBan(null);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderBan;

    expect(result.ban).toEqual({ reason: REASON, expiresAt: null });

    const html = renderMe(Page, result);
    expect(html.match(/id="ban"/g)).toHaveLength(1);
    expect(html).toContain(t("en", "worker.ban.untilLifted"));
    expect(html).toContain(REASON);
  });

  // #3533：理由按阅读者语言机翻。en 读中文理由：源语言按内容推断成
  // zh-CN，调一次翻译，loader 下发 translatedReason；页面显示译文、
  // 机翻标记与「Show original」展开区（原文仍在）。
  it("中文理由、en 阅读者：loader 下发 translatedReason，页面显示译文、机翻标记与 Show original", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const reason = "多次接单后无故缺席";
    const { loader, commitLogin, Page } = await loadMe();
    await seedBan(EXPIRES_AT, reason);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderBan;
    // 整对象相等：没有 operatorId / bannedAt，译文是 RecordingTranslator
    // 的假译文口径（[en] 原文）。
    expect(result.ban).toEqual({
      reason,
      expiresAt: EXPIRES_AT.toISOString(),
      translatedReason: `[en] ${reason}`,
    });
    expect(translator.calls).toEqual([{ text: reason, toLang: "en" }]);

    const html = renderMe(Page, result);
    expect(html.match(/id="ban"/g)).toHaveLength(1);
    expect(html).toContain(`[en] ${reason}`);
    expect(html).toContain(t("en", "common.translation.machineTranslated"));
    expect(html).toContain(t("en", "common.translation.showOriginal"));
    // 原文收进展开区，仍在页面里。
    expect(html).toContain(reason);
  });

  it("中文理由、zh-CN 阅读者：同语言不翻译、不下发 translatedReason，页面显示原文、无机翻标记", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const reason = "多次接单后无故缺席";
    const { loader, commitLogin, Page } = await loadMe();
    await seedBan(EXPIRES_AT, reason);
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderBan;
    expect(result.ban).toEqual({
      reason,
      expiresAt: EXPIRES_AT.toISOString(),
    });
    // 同语言连 Translator 都不调。
    expect(translator.calls).toHaveLength(0);

    const html = renderMe(Page, result);
    expect(html).toContain(reason);
    // 机翻标记 / 展开区在上一条用例里出现过，这里的否定断言不是空过。
    expect(html).not.toContain(t("zh-CN", "common.translation.machineTranslated"));
    expect(html).not.toContain(t("zh-CN", "common.translation.showOriginal"));
  });

  it("翻译上游失败：loader 照常返回，ban 不带 translatedReason，页面显示原文、无机翻标记，恰好记一行日志", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    workerRouteState.translation.translator = {
      translate: async () => {
        throw new Error("boom");
      },
    };
    const reason = "多次接单后无故缺席";
    const { loader, commitLogin, Page } = await loadMe();
    await seedBan(EXPIRES_AT, reason);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // translateContent 把失败收口成 undefined，loader 不往外抛。
    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderBan;
    expect(result.ban).toEqual({
      reason,
      expiresAt: EXPIRES_AT.toISOString(),
    });

    const html = renderMe(Page, result);
    expect(html).toContain(reason);
    expect(html).not.toContain(t("en", "common.translation.machineTranslated"));
    // 一次翻译失败恰好记一行 console.error，文案固定、不带正文（#1361）。
    expect(err.mock.calls).toEqual([["内容翻译失败，显示原文（Error）"]]);
    err.mockRestore();
  });

  it("unbanWorker 后：ban 为 null，页面不再出现 id=\"ban\"", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedBan(EXPIRES_AT);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const banned = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderBan;
    const htmlBanned = renderMe(Page, banned);
    expect(htmlBanned.match(/id="ban"/g)).toHaveLength(1);

    const lifted = await workerRouteState.repo!.unbanWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Appeal accepted",
      at: new Date(T0.getTime() + DAY_MS),
    });
    expect(lifted).toBe(true);

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderBan;
    expect(result.ban).toBeNull();
    // 零处：match 无命中返回 null，兜成空数组再数。
    expect(renderMe(Page, result).match(/id="ban"/g) ?? []).toHaveLength(0);
  });

  it("时钟推进到到期时刻后：ban 为 null（到期那一刻起不再拦）", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedBan(EXPIRES_AT);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const banned = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderBan;
    expect(renderMe(Page, banned).match(/id="ban"/g)).toHaveLength(1);

    // 拨 marketplace 的钟（workerRouteState.clock）：推进恰好 7 天，now
    // === expiresAt，边界按「到期那一刻起不再拦」（activeBanOf）。
    workerRouteState.clock!.advance(7 * DAY_MS);

    const result = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderBan;
    expect(result.ban).toBeNull();
    expect(renderMe(Page, result).match(/id="ban"/g) ?? []).toHaveLength(0);
  });
});

describe("/worker/me action：保存", () => {
  it("合法表单：返回 saved，覆盖保存，重新走 loader 看到新值（验收标准 1）", async () => {
    const { loader, action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.set("radiusKm", "15");
    fd.set("categoryIds", "plumbing");
    fd.set("equipment", "ute");
    fd.append("spokenLanguages", "en");
    fd.append("spokenLanguages", "zh");
    const result = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.data?.saved).toBe(true);
    expect(result.init?.status).toBeUndefined();
    const saved = await workerRouteState.repo!.getWorkerProfile("worker-1");
    expect(saved).toMatchObject({
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 15,
      categoryIds: ["plumbing"],
      equipment: ["ute"],
      spokenLanguages: ["en", "zh"],
    });

    // 保存后重新打开：loader 下发刚保存的值。
    const reopened = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile;
    expect(reopened.profile.radiusKm).toBe("15");
    expect(reopened.profile.categoryIds).toEqual(["plumbing"]);
    expect(reopened.profile.equipment).toEqual(["ute"]);
    expect(reopened.profile.spokenLanguages).toEqual(["en", "zh"]);
  });

  it("会说的语言：勾选后保存读回一致；全部取消后保存读回为空数组（验收标准 1）", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 先勾 en、mi 保存，库里读回这两个 id。
    const fd = validForm();
    fd.append("spokenLanguages", "en");
    fd.append("spokenLanguages", "mi");
    const saved = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;
    expect(saved.data?.saved).toBe(true);
    expect(
      (await workerRouteState.repo!.getWorkerProfile("worker-1"))
        ?.spokenLanguages,
    ).toEqual(["en", "mi"]);

    // 全部取消后保存：空数组覆盖旧值（整行覆盖，不残留）。存储层读回
    // 空数组时缺键（#2813），读取一律 ?? []。
    const cleared = (await action(
      meActionArgs(validForm(), { Cookie: cookie }),
    )) as ActionData;
    expect(cleared.data?.saved).toBe(true);
    expect(
      (await workerRouteState.repo!.getWorkerProfile("worker-1"))
        ?.spokenLanguages ?? [],
    ).toEqual([]);
  });

  it("没资料的 Worker 第一次保存：建出资料", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "worker-3",
      phone: "+64210000007",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-3");

    const result = (await action(
      meActionArgs(validForm(), { Cookie: cookie }),
    )) as ActionData;

    expect(result.data?.saved).toBe(true);
    expect(await workerRouteState.repo!.getWorkerProfile("worker-3"))
      .toMatchObject({
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
      });
  });
});

describe("/worker/me shouldRevalidate：拉城区名单不重跑 loader（#2460）", () => {
  it("formAction 是 /worker/suburbs 时不重跑，其余按默认", async () => {
    const route = await import("./worker.me");
    const base = {
      defaultShouldRevalidate: true,
    } as Parameters<typeof route.shouldRevalidate>[0];
    expect(
      route.shouldRevalidate({ ...base, formAction: "/worker/suburbs" }),
    ).toBe(false);
    expect(route.shouldRevalidate({ ...base, formAction: "/worker/me" })).toBe(
      true,
    );
    expect(
      route.shouldRevalidate({
        ...base,
        formAction: "/worker/me",
        defaultShouldRevalidate: false,
      }),
    ).toBe(false);
  });
});

describe("/worker/me action：城区选择保存（#2460）", () => {
  it("combobox 提交规范名 Manukau City Centre + Auckland：保存成功写库，中心点查得到（验收标准 1）", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.set("homeSuburb", "Manukau City Centre");
    fd.set("homeCity", "Auckland");
    const result = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.data?.saved).toBe(true);
    expect(result.init?.status).toBeUndefined();
    const saved = await workerRouteState.repo!.getWorkerProfile("worker-1");
    expect(saved).toMatchObject({
      homeSuburb: "Manukau City Centre",
      homeCity: "Auckland",
    });
    // 抢单列表的距离按城区中心点估算（ADR 0009）：保存的规范名必须
    // 查得到中心点，否则这个 Worker 从此看不到任何 Job。
    const { resolveSuburb } = await import("../core/nz-suburbs");
    expect(
      resolveSuburb(saved!.homeSuburb, saved!.homeCity),
    ).toBeDefined();
  });

  it("旧写法 otahuhu/auckland 原样保存：成功（大小写、长音符号由查表兜住，验收标准 3）", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.set("homeSuburb", "otahuhu");
    fd.set("homeCity", "auckland");
    const result = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.data?.saved).toBe(true);
    // 保存的是提交原文（校验只挡查不到的组合，不改写大小写）；下次打开
    // 页面时由 loader 解析成规范名回填。
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ homeSuburb: "otahuhu", homeCity: "auckland" });
  });
});

describe("/worker/me action：非法输入 400 不写库", () => {
  it("suburb 查不到：homeSuburb = notFound，回填输入，资料保持旧值", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.set("homeSuburb", "Nowhere");
    const result = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors?.homeSuburb).toBe("notFound");
    // 400 回填用户输入（复选框 / 文本都还原）。
    expect(result.data?.values).toMatchObject({
      homeSuburb: "Nowhere",
      homeCity: "Auckland",
      radiusKm: "50",
    });
    // 不写库：仍是种子值。
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ homeSuburb: "Ōtāhuhu", radiusKm: 50 });
  });

  it("伪造不存在的城区 / 城市组合（Manukau + Auckland）：homeSuburb = notFound，不写库（#2459）", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // Manukau 本身不在 LINZ 表里（表里是 Manukau City Centre），城市填
    // 合法的 Auckland 也查不到：城名列表接口放行的名字仍可能组合不出来。
    const fd = validForm();
    fd.set("homeSuburb", "Manukau");
    fd.set("homeCity", "Auckland");
    const result = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors?.homeSuburb).toBe("notFound");
    expect(result.data?.values).toMatchObject({
      homeSuburb: "Manukau",
      homeCity: "Auckland",
    });
    // 不写库：仍是种子值。
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ homeSuburb: "Ōtāhuhu", radiusKm: 50 });
  });

  it("半径 0 / 201：outOfRange，不写库", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const radius of ["0", "201"]) {
      const fd = validForm();
      fd.set("radiusKm", radius);
      const result = (await action(
        meActionArgs(fd, { Cookie: cookie }),
      )) as ActionData;

      expect(result.init?.status).toBe(400);
      expect(result.data?.errors?.radiusKm).toBe("outOfRange");
    }
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ radiusKm: 50 });
  });

  it("停用的 Category：categoryIds = invalid，不写库", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const plumbing = (await workerRouteState.repo!.getCategory("plumbing"))!;
    await workerRouteState.repo!.saveCategory({
      ...plumbing,
      active: false,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.set("categoryIds", "plumbing");
    const result = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors?.categoryIds).toBe("invalid");
    // 种子资料勾着全部类目（含 plumbing），不能被改写。
    const saved = await workerRouteState.repo!.getWorkerProfile("worker-1");
    expect(saved!.categoryIds).toContain("plumbing");
    expect(saved!.categoryIds).toHaveLength(15);
  });

  it("渲染 categoryIds = invalid 的 400 回显：每个工种复选框都标 aria-invalid 并指向同一条错误，Equipment 复选框不标（#2465）", async () => {
    const { loader, action, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const plumbing = (await workerRouteState.repo!.getCategory("plumbing"))!;
    await workerRouteState.repo!.saveCategory({ ...plumbing, active: false });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.set("categoryIds", "plumbing");
    const bad = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;
    expect(bad.init?.status).toBe(400);
    expect(bad.data?.errors?.categoryIds).toBe("invalid");
    const loaded = await loader(meLoaderArgs({ Cookie: cookie }));

    const html = renderMe(Page, loaded, bad.data);

    // 工种复选框：先确认存在（别的字段这轮都没错），再逐个断言标记——
    // focusFirstError 聚焦第一个带 aria-invalid 的控件（#1101：先存在
    // 再断言，下面的断言才不空过）。
    const categoryBoxes = html.match(/<input[^>]*name="categoryIds"[^>]*>/g);
    expect(categoryBoxes!.length).toBeGreaterThanOrEqual(1);
    for (const box of categoryBoxes!) {
      expect(box).toContain('aria-invalid="true"');
      expect(box).toContain('aria-describedby="worker-me-categories-error"');
    }
    // aria-describedby 指向的段落真的在页面上，文案就是组级错误那条。
    const errorBlocks = html.match(
      /<p[^>]*id="worker-me-categories-error"[^>]*>[^<]*<\/p>/g,
    );
    expect(errorBlocks).toHaveLength(1);
    expect(errorBlocks![0]).toContain("This value is invalid.");

    // Equipment 复选框存在且都不带 aria-invalid：工种出错不标 Equipment，
    // 焦点不会跳错区块。
    const equipmentBoxes = html.match(/<input[^>]*name="equipment"[^>]*>/g);
    expect(equipmentBoxes!.length).toBeGreaterThanOrEqual(1);
    for (const box of equipmentBoxes!) {
      expect(box).not.toContain("aria-invalid");
    }
  });

  // #3809（LAY-012）验收标准 1：半径填格式不对的值（abc、1.5）时报错写明
  // 1–200，与超范围同一条文案——通用的 invalid 文案被 categoryIds、equipment、
  // spokenLanguages 共用，不改（上面 categoryIds 的回显用例守着它）。按元素
  // 断言：descriptionByLabel 从标签找到半径输入框，再取它 aria-describedby
  // 指向的文字（Field 把 help 放前、error 放后）。
  it.each([
    { label: "abc", raw: "abc" },
    { label: "1.5", raw: "1.5" },
  ])(
    "渲染半径 invalid（$label）的 400 回显：错误关联到半径输入框，aria-describedby 指向的文字以写明 1–200 的文案结尾（en、zh-CN 各断言一次，验收标准 1）",
    async ({ raw }) => {
      const { loader, action, commitLogin, Page } = await loadMe();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const fd = validForm();
      fd.set("radiusKm", raw);
      const result = (await action(
        meActionArgs(fd, { Cookie: cookie }),
      )) as ActionData;

      // 只有半径出错，且不写库。
      expect(result.init?.status).toBe(400);
      expect(result.data?.intent).toBe("profile");
      expect(result.data?.errors).toEqual({ radiusKm: "invalid" });
      expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
        .toMatchObject({ radiusKm: 50 });

      const loaded = (await loader(
        meLoaderArgs({ Cookie: cookie }),
      )) as LoaderProfile;
      const enHtml = renderMe(Page, loaded, result.data);
      const zhHtml = renderMe(Page, { ...loaded, lang: "zh-CN" }, result.data);

      for (const [lang, html, range] of [
        ["en", enHtml, `from ${MIN_RADIUS_KM} to ${MAX_RADIUS_KM}`],
        ["zh-CN", zhHtml, `${MIN_RADIUS_KM} 到 ${MAX_RADIUS_KM}`],
      ] as const) {
        // 半径框标 aria-invalid、回填刚提交的原串（#1613）。
        const input = html.match(/<input[^>]*name="radiusKm"[^>]*>/g);
        expect(input, lang).toHaveLength(1);
        expect(input![0]).toContain('aria-invalid="true"');
        expect(input![0]).toContain(`value="${raw}"`);

        // 经 aria-describedby 挂着的文字 = help + 写明范围的报错（整串比对，
        // en 的撇号在 SSR 里转义成 &#x27;，先还原）；不是通用的 invalid 文案。
        const described = unescapeEntities(
          descriptionByLabel(html, t(lang, "worker.me.field.radiusKm"))!,
        );
        expect(described, lang).toBe(
          `${t(lang, "worker.me.field.radiusKmHelp")} ${t(lang, "worker.me.error.outOfRange")}`,
        );
        expect(described, lang).toContain(range);
        expect(described, lang).not.toContain(
          t(lang, "worker.me.error.invalid"),
        );
      }
    },
  );

  it("未知 Equipment：equipment = invalid，不写库", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.append("equipment", "helicopter");
    const result = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors?.equipment).toBe("invalid");
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ equipment: expect.arrayContaining(["car", "ute"]) });
  });

  it("会说的语言提交白名单外的值：spokenLanguages = invalid，400 不写库，其他字段照旧回填（验收标准 1）", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.append("spokenLanguages", "klingon");
    const result = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors?.spokenLanguages).toBe("invalid");
    // 库不变：已有资料里勾过的 equipment 原样保留。
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ equipment: expect.arrayContaining(["car", "ute"]) });
    // 400 回填：values 只含字符串条目（未知值对应不上任何复选框，不勾）。
    expect(result.data?.values?.spokenLanguages).toEqual([]);
  });

  it("Category 提交白名单外的值：categoryIds = invalid，400 不写库，values 只含白名单内 id（验收标准 1）", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.append("categoryIds", "klingon");
    const result = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors?.categoryIds).toBe("invalid");
    // 库不变：种子资料的 categoryIds 是全部 15 个预置类目，若 action
    // 真写了库会被表单值 ["general-repair"] 覆盖，arrayContaining 就红。
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ categoryIds: expect.arrayContaining(["delivery", "plumbing"]) });
    // 400 回填只含白名单内 id，不回显白名单外原文（#383）：先断言
    // values 有值（不空过），再断言整包 data 里没有原文。
    expect(result.data?.values?.categoryIds).toEqual(["general-repair"]);
    expect(JSON.stringify(result.data)).not.toContain("klingon");
  });

  it("Equipment 提交白名单外的值：equipment = invalid，400 不写库，values 只含白名单内 id（验收标准 1）", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.append("equipment", "klingon");
    const result = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors?.equipment).toBe("invalid");
    // 库不变：已有资料里勾过的 equipment 原样保留。
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ equipment: expect.arrayContaining(["car", "ute"]) });
    // 400 回填只含白名单内 id，不回显白名单外原文（#383）：先断言
    // values 有值（不空过），再断言整包 data 里没有原文。
    expect(result.data?.values?.equipment).toEqual(["ute"]);
    expect(JSON.stringify(result.data)).not.toContain("klingon");
  });

  it("会说的语言重复提交同一值：invalid，不写库", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.append("spokenLanguages", "zh");
    fd.append("spokenLanguages", "zh");
    const result = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors?.spokenLanguages).toBe("invalid");
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ radiusKm: 50 });
  });
});

describe("/worker/me action：跨站与登录", () => {
  it("跨站 POST（外站 Origin）：抛出 403，资料不变（#226）", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 403 是 throw 给 ErrorBoundary 的（#226），不是 return。
    const fd = validForm();
    fd.set("radiusKm", "15");
    const caught = await catchThrown(() =>
      action(
        meActionArgs(fd, {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ radiusKm: 50 });
  });

  it("未登录 POST：302 到登录页，不写库", async () => {
    const { action } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);

    const caught = await catchThrown(() => action(meActionArgs(validForm())));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Fworker%2Fme",
    );
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ radiusKm: 50 });
  });
});

// 短信偏好表单（#651）：/worker/me 的第二张独立表单，action 按 intent
// 分支。字段级格式 / 恶意输入在 app/worker/sms-preferences-form.test.ts，
// 这里测路由契约：保存后 loader 回显、清空后三项缺键（= 不限）、与资料
// 表单互不覆盖（saveWorkerProfile 是整行覆盖，两支都要先读再合并）、
// 非法值 400 不写库、没有资料 400 profileRequired（decided 决定 1）、
// intent 未知 / 重复 400。
describe("/worker/me action：短信偏好（#651）", () => {
  it("22:00 / 07:00 / 5：保存并回显；清空后三项缺键（验收标准 1）", async () => {
    const { loader, action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = smsForm();
    fd.set("quietStart", "22:00");
    fd.set("quietEnd", "07:00");
    fd.set("dailySmsLimit", "5");
    const result = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.data?.saved).toBe(true);
    expect(result.data?.intent).toBe("sms");
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({
        quietStart: "22:00",
        quietEnd: "07:00",
        dailySmsLimit: 5,
      });

    // 保存后重新打开：loader 下发刚保存的值。
    const reopened = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile;
    expect(reopened.profile.quietStart).toBe("22:00");
    expect(reopened.profile.quietEnd).toBe("07:00");
    expect(reopened.profile.dailySmsLimit).toBe("5");

    // 清空后保存：三项都变回空（不限）——库里缺键，loader 下发空串。
    const cleared = (await action(
      meActionArgs(smsForm(), { Cookie: cookie }),
    )) as ActionData;
    expect(cleared.data?.saved).toBe(true);
    const stored = await workerRouteState.repo!.getWorkerProfile("worker-1");
    expect(stored!.quietStart).toBeUndefined();
    expect(stored!.quietEnd).toBeUndefined();
    expect(stored!.dailySmsLimit).toBeUndefined();
    const reopened2 = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile;
    expect(reopened2.profile.quietStart).toBe("");
    expect(reopened2.profile.quietEnd).toBe("");
    expect(reopened2.profile.dailySmsLimit).toBe("");
  });

  it("两张表单互不覆盖：保存资料不动短信偏好，保存短信偏好不动资料（验收标准 1）", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 先设好偏好。
    const fd = smsForm();
    fd.set("quietStart", "22:00");
    fd.set("quietEnd", "07:00");
    fd.set("dailySmsLimit", "5");
    await action(meActionArgs(fd, { Cookie: cookie }));

    // 再保存资料表单（改半径、勾语言）：偏好必须原样带上。
    const profile = validForm();
    profile.set("radiusKm", "15");
    profile.append("spokenLanguages", "to");
    const savedProfile = (await action(
      meActionArgs(profile, { Cookie: cookie }),
    )) as ActionData;
    expect(savedProfile.data?.saved).toBe(true);
    expect(savedProfile.data?.intent).toBe("profile");
    let stored = await workerRouteState.repo!.getWorkerProfile("worker-1");
    expect(stored).toMatchObject({
      radiusKm: 15,
      spokenLanguages: ["to"],
      quietStart: "22:00",
      quietEnd: "07:00",
      dailySmsLimit: 5,
    });

    // 反过来：保存短信偏好（只填上限），资料字段不变。
    const onlyLimit = smsForm();
    onlyLimit.set("dailySmsLimit", "0");
    const savedSms = (await action(
      meActionArgs(onlyLimit, { Cookie: cookie }),
    )) as ActionData;
    expect(savedSms.data?.saved).toBe(true);
    stored = await workerRouteState.repo!.getWorkerProfile("worker-1");
    expect(stored).toMatchObject({
      radiusKm: 15,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      categoryIds: ["general-repair"],
      equipment: ["ute"],
      // 资料表单勾过的语言原样保留：短信偏好分支 ...base 带上其余字段。
      spokenLanguages: ["to"],
      dailySmsLimit: 0,
    });
    // 只填上限是合法输入：清掉的时刻键与原 quietStart/End 一并消失。
    expect(stored!.quietStart).toBeUndefined();
    expect(stored!.quietEnd).toBeUndefined();
  });

  it("非法时刻 25:00：400 带 intent 与字段错误，不写库", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 先设好偏好，再提交非法值：库保持旧值。
    const fd = smsForm();
    fd.set("quietStart", "22:00");
    fd.set("quietEnd", "07:00");
    fd.set("dailySmsLimit", "5");
    await action(meActionArgs(fd, { Cookie: cookie }));

    const bad = smsForm();
    bad.set("quietStart", "25:00");
    bad.set("quietEnd", "07:00");
    const result = (await action(
      meActionArgs(bad, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.intent).toBe("sms");
    expect(result.data?.errors?.quietStart).toBe("invalidTime");
    expect(result.data?.values).toMatchObject({ quietStart: "25:00" });
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ quietStart: "22:00", dailySmsLimit: 5 });
  });

  it("每日上限 -1：400 limitOutOfRange，页面字段级提示「非负」（#3310 验收标准 1）", async () => {
    const { loader, action, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // 先设好偏好（有资料、库里有旧值），再提交负数：库保持旧值。
    const good = smsForm();
    good.set("dailySmsLimit", "5");
    await action(meActionArgs(good, { Cookie: cookie }));

    const bad = smsForm();
    bad.set("dailySmsLimit", "-1");
    const result = (await action(
      meActionArgs(bad, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.intent).toBe("sms");
    expect(result.data?.errors?.dailySmsLimit).toBe("limitOutOfRange");
    expect(result.data?.values).toMatchObject({ dailySmsLimit: "-1" });
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ dailySmsLimit: 5 });

    // 渲染：错误落在每日短信上限字段上，文案整句比对（en 与 zh）。
    const loaded = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile;
    const html = renderMe(Page, loaded, result.data);
    expect(descriptionByLabel(html, "Daily text limit")).toBe(
      "The daily limit must be a whole number from 0 to 50.",
    );
    const zhHtml = renderMe(Page, { ...loaded, lang: "zh-CN" }, result.data);
    expect(descriptionByLabel(zhHtml, "每日短信上限")).toBe(
      "每日上限必须是 0 到 50 的整数。",
    );
  });

  it("没有资料的 Worker 保存短信偏好：400 profileRequired，不写库", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "worker-3",
      phone: "+64210000007",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-3");

    const fd = smsForm();
    fd.set("quietStart", "22:00");
    fd.set("quietEnd", "07:00");
    const result = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.intent).toBe("sms");
    expect(result.data?.profileRequired).toBe(true);
    expect(await workerRouteState.repo!.getWorkerProfile("worker-3")).toBeUndefined();
  });

  it("profileRequired 错误关联到短信表单本身：aria-describedby 指向错误段落，三个输入框不带 aria-invalid（WRK-026）", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const loaded = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile;

    const html = renderMe(
      Page,
      loaded,
      { intent: "sms", profileRequired: true },
    );

    // 表单级错误关联到表单（decided 选项 A）：aria-describedby 指向的
    // 元素全页恰好一个，文字就是 profileRequired 的完整文案。
    const formTag = /<form\b[^>]*aria-label="Text alerts"[^>]*>/.exec(html);
    expect(formTag).not.toBeNull();
    const describedBy = /aria-describedby="([^"]*)"/.exec(formTag![0])?.[1];
    expect(describedBy).toBeDefined();
    const errorParagraphs = html.match(
      new RegExp(`<p[^>]*id="${describedBy}"[^>]*>[\\s\\S]*?</p>`, "g"),
    );
    expect(errorParagraphs).toHaveLength(1);
    expect(errorParagraphs![0]!.replace(/<[^>]+>/g, "").trim()).toBe(
      "Fill in your service area, categories and equipment above before setting text alerts.",
    );

    // zh 同样关联，文案按语言切换。
    const zhHtml = renderMe(
      Page,
      { ...loaded, lang: "zh-CN" },
      { intent: "sms", profileRequired: true },
    );
    const zhForm = /<form\b[^>]*aria-label="短信推送"[^>]*>/.exec(zhHtml);
    expect(zhForm).not.toBeNull();
    const zhDescribedBy = /aria-describedby="([^"]*)"/.exec(zhForm![0])?.[1];
    expect(zhDescribedBy).toBeDefined();
    const zhParagraphs = zhHtml.match(
      new RegExp(`<p[^>]*id="${zhDescribedBy}"[^>]*>[\\s\\S]*?</p>`, "g"),
    );
    expect(zhParagraphs).toHaveLength(1);
    expect(zhParagraphs![0]!.replace(/<[^>]+>/g, "").trim()).toBe(
      "请先在上方填好接单范围、类目和设备，再设置短信推送。",
    );

    // 三个短信输入框的值没错：不带 aria-invalid——focusFirstError 按
    // aria-invalid 找聚焦目标，不能被带进没错的字段。
    for (const name of ["quietStart", "quietEnd", "dailySmsLimit"]) {
      const input = new RegExp(`<input\\b[^>]*name="${name}"[^>]*>`).exec(html);
      expect(input).not.toBeNull();
      expect(input![0]).not.toContain("aria-invalid");
    }

    // 没有 profileRequired 时表单不挂 aria-describedby（去掉实现变红）。
    const plainForm = /<form\b[^>]*aria-label="Text alerts"[^>]*>/.exec(
      renderMe(Page, loaded),
    );
    expect(plainForm).not.toBeNull();
    expect(plainForm![0]).not.toContain("aria-describedby");
  });

  it("半径 outOfRange：错误关联到半径输入框，aria-describedby 指向的文字以完整 outOfRange 文案结尾（WRK-025）", async () => {
    const { loader, action, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const bad = validForm();
    bad.set("radiusKm", "999");
    const result = (await action(
      meActionArgs(bad, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.intent).toBe("profile");
    expect(result.data?.errors?.radiusKm).toBe("outOfRange");

    const loaded = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile;
    const html = renderMe(Page, loaded, result.data);
    // Field 把 help 放前、error 放后：整串完整固定文案比较（en 与 zh）。
    // en 文案带撇号，SSR 里转义成 &#x27;，先还原再比。
    expect(unescapeEntities(descriptionByLabel(html, "Service radius (km)")!)).toBe(
      "You'll see jobs whose suburb is within this distance of your home suburb. The radius must be a whole number from 1 to 200.",
    );
    const zhHtml = renderMe(Page, { ...loaded, lang: "zh-CN" }, result.data);
    // descriptionByLabel 把 help 与 error 两段文字用空格拼起来：中文文案
    // 自身不带空格，期望串里保留拼接空格。
    expect(unescapeEntities(descriptionByLabel(zhHtml, "接单半径（km）")!)).toBe(
      "工单城区距你的常驻城区在这个距离内时，你才能看到它。 半径必须是 1 到 200 的整数。",
    );
  });

  it("categoryIds invalid：复选框 aria-invalid 且 aria-describedby 指向组级错误文案（WRK-025）", async () => {
    const { loader, action, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const bad = validForm();
    bad.append("categoryIds", "no-such-category");
    const result = (await action(
      meActionArgs(bad, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.intent).toBe("profile");
    expect(result.data?.errors?.categoryIds).toBe("invalid");

    const loaded = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile;
    const html = renderMe(Page, loaded, result.data);

    // 组级错误标在每个选项上：取一个出错复选框，断言 aria-describedby
    // 指向的元素文字是完整错误文案。
    const checkbox =
      /<input\b[^>]*type="checkbox"[^>]*aria-invalid="true"[^>]*>/.exec(html);
    expect(checkbox).not.toBeNull();
    const describedBy = /aria-describedby="([^"]*)"/.exec(checkbox![0])?.[1];
    expect(describedBy).toBe("worker-me-categories-error");
    const errorParagraphs = html.match(
      new RegExp(`<p[^>]*id="${describedBy}"[^>]*>[\\s\\S]*?</p>`, "g"),
    );
    expect(errorParagraphs).toHaveLength(1);
    expect(errorParagraphs![0]!.replace(/<[^>]+>/g, "").trim()).toBe(
      "This value is invalid.",
    );
  });

  it("intent 未知 / 重复：400，不进任何一个分支", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const unknown = new FormData();
    unknown.set("intent", "delete-everything");
    const repeated = smsForm();
    repeated.append("intent", "sms-preferences");

    for (const fd of [unknown, repeated]) {
      const result = (await action(
        meActionArgs(fd, { Cookie: cookie }),
      )) as ActionData;
      // 400 来自 intent 检查本身：data 是 null，不落任何字段错误
      //（写成资料分支的 required 会把伪造 intent 的表单当资料编辑）。
      expect(result.init?.status).toBe(400);
      expect(result.data).toBeNull();
    }
    // 不写库：种子资料原样。
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ radiusKm: 50 });
  });
});

// 收款银行账户表单（#1306，ADR 0015）：/worker/me 的第三张独立表单，
// action 按 intent=bank-account 分支。字段级格式 / 恶意输入在
// app/worker/bank-account.test.ts，这里测路由契约：账号经
// parseNzBankAccount 规范化后入库、loader / HTML / action 返回值只带掩码
//（完整账号不出服务端）、非法输入 400 不写库也不回填账号、其他角色直接
// POST 403 且不写库、userId 只取登录会话。
describe("/worker/me：收款银行账户（#1306）", () => {
  /** 完整账号里只有掩码打点盖住的那一段：下发数据 / HTML 里出现它就是
   *  泄露。 */
  const SECRET_DIGITS = "7654367";

  /** loader 下发的银行账户形状：只有户名和掩码，没有完整账号。 */
  type LoaderBank = {
    bankAccount: { accountName: string; masked: string } | null;
  };

  it("提交户名和账号：存规范化后的账号、只回显掩码；再提交覆盖旧的（验收标准 1）", async () => {
    const { loader, action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 没填过：下发 null。
    const empty = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderBank;
    expect(empty.bankAccount).toBeNull();

    // 表单里夹带的 userId 不认：只写当前登录的 Worker（验收标准 3）。
    const fd = bankForm();
    fd.set("userId", "requester-1");
    const result = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    // 返回值只有 intent 与 saved（整个对象全等：账号不进 actionData）。
    expect(result.data).toEqual({ intent: "bank", saved: true });
    const stored = await workerRouteState.repo!.getWorkerBankAccount("worker-1");
    expect(stored).toMatchObject({
      userId: "worker-1",
      accountName: "Test Worker",
      // 原始输入是 2 位后缀，库里是规范化后的 3 位后缀；普通读取只回掩码
      //（#1463），掩码由规范化后的值算出。
      accountNumberMasked: maskNzBankAccount("12-3456-7654367-000"),
    });
    expect(stored!.updatedAt).toBeInstanceOf(Date);
    expect(
      await workerRouteState.repo!.getWorkerBankAccount("requester-1"),
    ).toBeUndefined();

    // 重新打开：只下发户名和掩码。
    const reopened = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderBank;
    expect(reopened.bankAccount).toEqual({
      accountName: "Test Worker",
      masked: "12-••••-•••••67-00",
    });

    // 再提交新账号：覆盖旧的（空格分隔的写法同样规范化）。
    const second = (await action(
      meActionArgs(bankForm("T. Worker", "06 0901 1234567 02"), {
        Cookie: cookie,
      }),
    )) as ActionData;
    expect(second.data).toEqual({ intent: "bank", saved: true });
    expect(
      await workerRouteState.repo!.getWorkerBankAccount("worker-1"),
    ).toMatchObject({
      accountName: "T. Worker",
      accountNumberMasked: maskNzBankAccount("06-0901-1234567-002"),
    });
    const reopened2 = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderBank;
    expect(reopened2.bankAccount).toEqual({
      accountName: "T. Worker",
      masked: "06-••••-•••••67-02",
    });
  });

  it("三张表单互不覆盖：保存银行账户不动资料和短信偏好，反之亦然", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 先设好短信偏好。
    const sms = smsForm();
    sms.set("dailySmsLimit", "5");
    await action(meActionArgs(sms, { Cookie: cookie }));
    const profileBefore = await workerRouteState.repo!.getWorkerProfile("worker-1");

    // 保存银行账户：资料整行不变。
    await action(meActionArgs(bankForm(), { Cookie: cookie }));
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1")).toEqual(
      profileBefore,
    );

    // 保存资料、保存短信偏好：银行账户不变。
    const profile = validForm();
    profile.set("radiusKm", "15");
    await action(meActionArgs(profile, { Cookie: cookie }));
    await action(meActionArgs(smsForm(), { Cookie: cookie }));
    expect(
      await workerRouteState.repo!.getWorkerBankAccount("worker-1"),
    ).toMatchObject({
      accountName: "Test Worker",
      accountNumberMasked: maskNzBankAccount("12-3456-7654367-000"),
    });
  });

  it("账号格式不合法或户名不合法：400 带字段错误，回填刚提交的户名和账号，旧值不变（验收标准 1、2）", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 先存好一个账户，再提交非法值：库里保持旧值，旧值也不出现在 400 的
    // 返回值里（返回值里只能有 Worker 这次自己提交的东西）。STORED_HIDDEN
    // 是已存账号被掩码盖住的两段（支行号、账号前 5 位），下面每条非法
    // 输入都不含。
    const STORED_NAME = "Saved Name";
    const STORED_HIDDEN = ["0152", "00345"];
    await action(
      meActionArgs(bankForm(STORED_NAME, "03-0152-0034568-01"), {
        Cookie: cookie,
      }),
    );

    const NAME = "Test Worker";
    const ACCOUNT = "12-3456-7654367-00";
    /** 一份合法表单去掉某个键（模拟没提交这个输入框）。 */
    const without = (key: string): FormData => {
      const fd = bankForm();
      fd.delete(key);
      return fd;
    };
    /** 把某个键换成 File（非字符串输入；bankForm 只收字符串）。 */
    const withFile = (key: "accountName" | "accountNumber"): FormData => {
      const fd = bankForm();
      fd.set(key, new File(["x"], "account.txt"));
      return fd;
    };
    const badInputs: Array<{
      label: string;
      form: FormData;
      /** 回填的户名与账号：提交的原串（字符串时，超长截断）或空串（非字符串 / 缺键）。 */
      echoedName: string;
      echoedNumber: string;
      errors: Record<string, string>;
    }> = [
      {
        label: "账号位数不对（6 位）",
        form: bankForm(NAME, "12-3456-765436-000"),
        echoedName: NAME,
        echoedNumber: "12-3456-765436-000",
        errors: { accountNumber: "invalidBankAccount" },
      },
      {
        label: "账号连续写法少一位",
        form: bankForm(NAME, "12345676543670"),
        echoedName: NAME,
        echoedNumber: "12345676543670",
        errors: { accountNumber: "invalidBankAccount" },
      },
      {
        label: "全角数字",
        form: bankForm(NAME, "１２-３４５６-７６５４３６７-００"),
        echoedName: NAME,
        echoedNumber: "１２-３４５６-７６５４３６７-００",
        errors: { accountNumber: "invalidBankAccount" },
      },
      {
        label: "全角连字符",
        form: bankForm(NAME, "12－3456－7654367－000"),
        echoedName: NAME,
        echoedNumber: "12－3456－7654367－000",
        errors: { accountNumber: "invalidBankAccount" },
      },
      {
        label: "账号空串",
        form: bankForm(NAME, ""),
        echoedName: NAME,
        echoedNumber: "",
        errors: { accountNumber: "invalidBankAccount" },
      },
      {
        label: "账号只有空格",
        form: bankForm(NAME, "   "),
        echoedName: NAME,
        echoedNumber: "   ",
        errors: { accountNumber: "invalidBankAccount" },
      },
      {
        label: "账号带 TAB",
        form: bankForm(NAME, "12-3456-7654367-00\t"),
        echoedName: NAME,
        echoedNumber: "12-3456-7654367-00\t",
        errors: { accountNumber: "invalidBankAccount" },
      },
      {
        // multipart 编码把换行规范成 CRLF：action 收到的原串就是带 CR 的，
        // 回填的也是它。
        label: "账号带换行",
        form: bankForm(NAME, "12-3456-7654367-\n000"),
        echoedName: NAME,
        echoedNumber: "12-3456-7654367-\r\n000",
        errors: { accountNumber: "invalidBankAccount" },
      },
      {
        // 回显不能让响应无限大：10k 字符只回到上限个码元。
        label: "账号超长（10k 字符）",
        form: bankForm(NAME, "9".repeat(10_000)),
        echoedName: NAME,
        echoedNumber: "9".repeat(MAX_BANK_INPUT_ECHO_LENGTH),
        errors: { accountNumber: "invalidBankAccount" },
      },
      {
        label: "账号不是字符串（File）",
        form: withFile("accountNumber"),
        echoedName: NAME,
        echoedNumber: "",
        errors: { accountNumber: "invalidBankAccount" },
      },
      {
        label: "缺账号键",
        form: without("accountNumber"),
        echoedName: NAME,
        echoedNumber: "",
        errors: { accountNumber: "invalidBankAccount" },
      },
      {
        // 账号合法、只有户名不合法：账号也照样回填（Worker 刚敲的，没写库）。
        label: "户名空串",
        form: bankForm("", ACCOUNT),
        echoedName: "",
        echoedNumber: ACCOUNT,
        errors: { accountName: "invalidAccountName" },
      },
      {
        label: "户名只有空格",
        form: bankForm("   ", ACCOUNT),
        echoedName: "   ",
        echoedNumber: ACCOUNT,
        errors: { accountName: "invalidAccountName" },
      },
      {
        label: "户名带 TAB",
        form: bankForm("Test\tWorker", ACCOUNT),
        echoedName: "Test\tWorker",
        echoedNumber: ACCOUNT,
        errors: { accountName: "invalidAccountName" },
      },
      {
        label: "户名超过 50 字符",
        form: bankForm("N".repeat(51), ACCOUNT),
        echoedName: "N".repeat(MAX_BANK_INPUT_ECHO_LENGTH),
        echoedNumber: ACCOUNT,
        errors: { accountName: "invalidAccountName" },
      },
      {
        label: "户名不是字符串（File）",
        form: withFile("accountName"),
        echoedName: "",
        echoedNumber: ACCOUNT,
        errors: { accountName: "invalidAccountName" },
      },
      {
        label: "缺户名键",
        form: without("accountName"),
        echoedName: "",
        echoedNumber: ACCOUNT,
        errors: { accountName: "invalidAccountName" },
      },
      {
        // 两项都失败时各自落错误，不能只报一个。
        label: "户名和账号都空",
        form: bankForm("", ""),
        echoedName: "",
        echoedNumber: "",
        errors: { accountName: "invalidAccountName", accountNumber: "invalidBankAccount" },
      },
    ];
    for (const { label, form, echoedName, echoedNumber, errors } of badInputs) {
      const result = (await action(
        meActionArgs(form, { Cookie: cookie }),
      )) as ActionData;

      expect(result.init?.status, label).toBe(400);
      expect(result.data?.intent, label).toBe("bank");
      // errors 只有出错的字段。
      expect(result.data?.errors, label).toEqual(errors);
      // 回填的是这次提交的原串（超长截断、非字符串给空串）；整个 values
      // 全等：除了这两个值没有别的。
      expect(result.data?.values, label).toEqual({
        accountName: echoedName,
        accountNumber: echoedNumber,
      });
      // 回填值是字符串、不超过截断长度（返回值会序列化进 HTML）。
      for (const field of ["accountName", "accountNumber"] as const) {
        const echoed = result.data?.values?.[field];
        expect(typeof echoed, `${label}：${field}`).toBe("string");
        expect((echoed as string).length, `${label}：${field}`)
          .toBeLessThanOrEqual(MAX_BANK_INPUT_ECHO_LENGTH);
      }
      // 库里已存的那个账户不出现在返回值的任何层级：回填的只是 Worker
      // 这次自己提交的东西。
      const serialized = JSON.stringify(result.data);
      for (const hidden of STORED_HIDDEN) {
        expect(serialized, `${label}：不含已存账号的 ${hidden}`).not.toContain(
          hidden,
        );
      }
    }
    // 库里始终是旧值。
    expect(await workerRouteState.repo!.getWorkerBankAccount("worker-1"))
      .toMatchObject({ accountName: STORED_NAME, accountNumberMasked: maskNzBankAccount("03-0152-0034568-001") });
  });

  // #1606（#1511 拆 3/3）：位数校验通过之后再查银行 / 支行范围
  //（isRegisteredNzBankBranch，#1604）。范围表本身（各银行的区间内 / 外、
  // 不存在的银行代码）由 nz-bank-branches.test.ts 守着，这里测的是保存
  // 入口接上了它：查的是规范化之后的银行 / 支行号，换一种写法绕不过。
  it("位数正确但支行号不在该银行的区间内：400 accountNumber = unknownBankBranch，回填刚提交的原串，不落库（验收标准 1、2）", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 银行 12 的支行区间是 3000-3299、3400-3499、3600-3699。每条的位数
    // 都对（parseNzBankAccount 通过），只是支行号落在区间外：区间两端外
    // 各一位，加上连字符、空格、连续三种写法。
    const outOfRange = [
      "12-9999-0000001-00",
      "12-2999-0000001-00",
      "12-3300-0000001-00",
      "12-3399-0000001-00",
      "12-3500-0000001-00",
      "12-3599-0000001-00",
      "12-3700-0000001-00",
      "12 9999 0000001 00",
      "129999000000100",
      "1299990000001000",
    ];
    for (const accountNumber of outOfRange) {
      // 前提：位数校验是通过的——挡住它的是范围校验，不是格式校验。
      expect(parseNzBankAccount(accountNumber), accountNumber).toMatchObject({
        ok: true,
      });
      const result = (await action(
        meActionArgs(bankForm("Test Worker", accountNumber), { Cookie: cookie }),
      )) as ActionData;

      expect(result.init?.status, accountNumber).toBe(400);
      // 整个 data 全等：只有 intent、出错的字段和回填的两个原串（#1613
      // 的口径）——不带规范化之后的账号，也不多出别的输入。
      expect(result.data, accountNumber).toEqual({
        intent: "bank",
        errors: { accountNumber: "unknownBankBranch" },
        values: { accountName: "Test Worker", accountNumber },
      });
      expect(
        await workerRouteState.repo!.getWorkerBankAccount("worker-1"),
        accountNumber,
      ).toBeUndefined();
    }

    // 位数不对的账号仍报格式错误（先位数、后范围），不会被当成范围错误。
    for (const accountNumber of [
      "12-3456-7654367-0x",
      "12-9999-000000",
      "１２-３４５６-７６５４３６７-００",
    ]) {
      const badFormat = (await action(
        meActionArgs(bankForm("Test Worker", accountNumber), { Cookie: cookie }),
      )) as ActionData;
      expect(badFormat.init?.status, accountNumber).toBe(400);
      expect(badFormat.data?.errors, accountNumber).toEqual({
        accountNumber: "invalidBankAccount",
      });
      expect(
        await workerRouteState.repo!.getWorkerBankAccount("worker-1"),
        accountNumber,
      ).toBeUndefined();
    }

    // 区间内的支行号照常保存，范围校验没有挡过头：每个区间两端各一个。
    // 顺带证明上面的「没存过」查的是真仓库：存进来就查得到。
    for (const [accountNumber, stored] of [
      ["12-3000-0000001-00", "12-3000-0000001-000"],
      ["12-3299-0000001-00", "12-3299-0000001-000"],
      ["12-3400-0000001-00", "12-3400-0000001-000"],
      ["12-3499-0000001-00", "12-3499-0000001-000"],
      ["12-3600-0000001-00", "12-3600-0000001-000"],
      ["12-3699-0000001-00", "12-3699-0000001-000"],
    ] as const) {
      const saved = (await action(
        meActionArgs(bankForm("Test Worker", accountNumber), { Cookie: cookie }),
      )) as ActionData;
      expect(saved.data, accountNumber).toEqual({ intent: "bank", saved: true });
      // 普通读取只回掩码（#1463）：库里规范化后的完整账号走解密入口核对。
      expect(
        (await workerRouteState.repo!.listWorkerBankAccountsForPayout()).find(
          (account) => account.userId === "worker-1",
        )?.accountNumber,
        accountNumber,
      ).toBe(stored);
    }
  });

  it("银行代码不在范围表里：400 accountNumber = unknownBankBranch，已有账户仍是旧值，返回值里没有旧账号（验收标准 1、2）", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 先存好一个账户。STORED_HIDDEN 是它被掩码盖住的两段（支行号、账号
    // 前 5 位），下面的输入都不含。
    const STORED_NAME = "Saved Name";
    const STORED_HIDDEN = ["0152", "00345"];
    await action(
      meActionArgs(bankForm(STORED_NAME, "03-0152-0034568-01"), {
        Cookie: cookie,
      }),
    );

    // 表里没有的银行代码（00、07、32、99）：支行号落在本表别的银行的
    // 区间里也不行（范围按银行代码分开查）。
    const unknownBanks = [
      "99-0001-0000001-00",
      "99-3456-0000001-00",
      "00-0000-0000000-000",
      "07-0001-0000001-00",
      "32-0001-0000001-00",
    ];
    for (const accountNumber of unknownBanks) {
      expect(parseNzBankAccount(accountNumber), accountNumber).toMatchObject({
        ok: true,
      });
      const result = (await action(
        meActionArgs(bankForm("Test Worker", accountNumber), { Cookie: cookie }),
      )) as ActionData;

      expect(result.init?.status, accountNumber).toBe(400);
      expect(result.data, accountNumber).toEqual({
        intent: "bank",
        errors: { accountNumber: "unknownBankBranch" },
        values: { accountName: "Test Worker", accountNumber },
      });
      // 库里始终是旧值。
      expect(
        await workerRouteState.repo!.getWorkerBankAccount("worker-1"),
        accountNumber,
      ).toMatchObject({
        accountName: STORED_NAME,
        accountNumberMasked: maskNzBankAccount("03-0152-0034568-001"),
      });
      // 旧账号不出现在返回值的任何层级：回填的只是 Worker 这次自己
      // 提交的东西。
      const serialized = JSON.stringify(result.data);
      for (const hidden of STORED_HIDDEN) {
        expect(
          serialized,
          `${accountNumber}：不含已存账号的 ${hidden}`,
        ).not.toContain(hidden);
      }
    }
  });

  it("户名不合法、账号的支行又不在范围：两个错误同时在，账号字段报的是 unknownBankBranch，不落库", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const accountName of ["", "Bad\tName"]) {
      const result = (await action(
        meActionArgs(bankForm(accountName, "12-9999-0000001-00"), {
          Cookie: cookie,
        }),
      )) as ActionData;

      expect(result.init?.status, JSON.stringify(accountName)).toBe(400);
      expect(result.data, JSON.stringify(accountName)).toEqual({
        intent: "bank",
        errors: {
          accountName: "invalidAccountName",
          accountNumber: "unknownBankBranch",
        },
        values: { accountName, accountNumber: "12-9999-0000001-00" },
      });
    }
    expect(
      await workerRouteState.repo!.getWorkerBankAccount("worker-1"),
    ).toBeUndefined();
  });

  it("恶意输入（#1613）：非字符串与空 / 超长串不让 action 抛错，400，回显值是字符串且不超过截断长度，不写库", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 表单编码里的非字符串只有 File 一种形态（FormData 的值只有 string 与
    // File）：nonStrings 的每个用例都以 File 提交；缺键时 form.get 给 null。
    const nonStringShapes: Array<{ label: string; apply: (fd: FormData) => void }> = [
      ...nonStrings.map(({ label }) => ({
        label: `${label}（以 File 提交）`,
        apply: (fd: FormData) => {
          for (const field of ["accountName", "accountNumber"] as const) {
            fd.set(field, new File(["evil"], "evil.txt"));
          }
        },
      })),
      {
        label: "缺键（null）",
        apply: (fd: FormData) => {
          fd.delete("accountName");
          fd.delete("accountNumber");
        },
      },
    ];
    for (const { label, apply } of nonStringShapes) {
      const fd = bankForm();
      apply(fd);
      const result = (await action(
        meActionArgs(fd, { Cookie: cookie }),
      )) as ActionData;
      expect(result.init?.status, label).toBe(400);
      expect(result.data?.errors, label).toEqual({
        accountName: "invalidAccountName",
        accountNumber: "invalidBankAccount",
      });
      expect(result.data?.values, label).toEqual({
        accountName: "",
        accountNumber: "",
      });
    }

    for (const field of ["accountName", "accountNumber"] as const) {
      for (const { label, value } of emptyAndLong) {
        const fd = bankForm();
        fd.set(field, value);
        const result = (await action(
          meActionArgs(fd, { Cookie: cookie }),
        )) as ActionData;
        const at = `${field} ${label}`;
        expect(result.init?.status, at).toBe(400);
        expect(typeof result.data?.values?.accountName, at).toBe("string");
        expect(typeof result.data?.values?.accountNumber, at).toBe("string");
        const echoed = result.data?.values?.[field] as string;
        expect(echoed.length, at).toBeLessThanOrEqual(MAX_BANK_INPUT_ECHO_LENGTH);
        // 空串、只有空白原样回填；超长串截断成原串的前缀。
        expect(echoed, at).toBe(bankEchoValue(value));
        if (value.length > MAX_BANK_INPUT_ECHO_LENGTH) {
          expect(echoed, at).toHaveLength(MAX_BANK_INPUT_ECHO_LENGTH);
          expect(value.startsWith(echoed), at).toBe(true);
        }
      }
    }

    // 一条都没写库。
    expect(
      await workerRouteState.repo!.getWorkerBankAccount("worker-1"),
    ).toBeUndefined();
  });

  it("intent 严格白名单：bank-account 重复、与别的 intent 混提交或写成近形值：400 且 data 为 null，不进任何分支", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const repeated = bankForm();
    repeated.append("intent", "bank-account");
    const withSms = bankForm();
    withSms.append("intent", "sms-preferences");
    // 大小写 / 首尾空格的近形值不算 bank-account。
    const lookalikes = ["Bank-account", " bank-account", "bank-account "].map(
      (intent) => {
        const fd = bankForm();
        fd.set("intent", intent);
        return fd;
      },
    );

    for (const fd of [repeated, withSms, ...lookalikes]) {
      const result = (await action(
        meActionArgs(fd, { Cookie: cookie }),
      )) as ActionData;
      expect(result.init?.status).toBe(400);
      expect(result.data).toBeNull();
    }
    // 不写库：没有银行账户，种子资料原样（没落进资料分支）。
    expect(await workerRouteState.repo!.getWorkerBankAccount("worker-1"))
      .toBeUndefined();
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ radiusKm: 50 });
  });

  it("跨站 POST 银行账户表单：抛出 403，不写库", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      action(
        meActionArgs(bankForm(), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    // 403 是 throw 给 ErrorBoundary 的（#226），不是 return。
    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await workerRouteState.repo!.getWorkerBankAccount("worker-1"))
      .toBeUndefined();
  });

  it("没有资料的 Worker 也能保存银行账户（不要求先填资料）", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "worker-3",
      phone: "+64210000007",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-3");

    const result = (await action(
      meActionArgs(bankForm(), { Cookie: cookie }),
    )) as ActionData;

    expect(result.data).toEqual({ intent: "bank", saved: true });
    expect(
      await workerRouteState.repo!.getWorkerBankAccount("worker-3"),
    ).toMatchObject({
      accountNumberMasked: maskNzBankAccount("12-3456-7654367-000"),
    });
    // 仍然没有资料：银行账户分支不碰 WorkerProfile。
    expect(await workerRouteState.repo!.getWorkerProfile("worker-3"))
      .toBeUndefined();
  });

  it("Requester / Operator（finance、general 两档）直接 POST intent=bank-account：403，不写库（验收标准 3）", async () => {
    const { action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // general 档要另建（seedWorkerRouteUsers 的 operator-1 是 finance）。
    await workerRouteState.repo!.createUser({
      id: "operator-general",
      phone: "+64210000006",
      role: "operator",
      operatorPermission: "general",
    });

    for (const userId of ["requester-1", "operator-1", "operator-general"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      // 冒充 worker-1 提交：仓库层不查角色，挡人的只能是 action 的
      // requireRole——谁的 id 都不该写进去。
      const fd = bankForm();
      fd.set("userId", "worker-1");
      const caught = await catchThrown(() =>
        action(meActionArgs(fd, { Cookie: cookie })),
      );

      expect((caught as { init?: ResponseInit }).init?.status, userId).toBe(403);
      expect(
        await workerRouteState.repo!.getWorkerBankAccount("worker-1"),
        userId,
      ).toBeUndefined();
      expect(
        await workerRouteState.repo!.getWorkerBankAccount(userId),
        userId,
      ).toBeUndefined();
    }
  });

  it("loader（页面与 .data）和渲染后的 HTML 都不含完整账号，掩码与户名各只出现一处（验收标准 3）", async () => {
    const { loader, action, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    /** 账号输入框（SSR 标签）：应该恰好一个。 */
    const numberInput = (html: string): string => {
      const inputs = html.match(/<input[^>]*name="accountNumber"[^>]*>/g);
      expect(inputs).toHaveLength(1);
      return inputs![0];
    };

    // 没填过：下发 null，卡片显示「未填写」，没有掩码那一块。
    const empty = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderBank;
    expect(empty.bankAccount).toBeNull();
    const emptyHtml = renderMe(Page, empty);
    expect(
      emptyHtml.match(/<p[^>]*>No bank account yet\.<\/p>/g),
    ).toHaveLength(1);
    expect(emptyHtml).not.toContain("Currently saved");
    expect(numberInput(emptyHtml)).toContain('value=""');

    await action(meActionArgs(bankForm(), { Cookie: cookie }));

    // 单页路由的 .data 请求走同一个 loader：两种请求都只下发掩码。
    for (const url of ["http://x/worker/me", "http://x/worker/me.data"]) {
      const loaded = (await loader(
        meLoaderArgs({ Cookie: cookie }, url),
      )) as LoaderBank;
      expect(loaded.bankAccount, url).toEqual({
        accountName: "Test Worker",
        masked: "12-••••-•••••67-00",
      });
      expect(JSON.stringify(loaded), url).not.toContain(SECRET_DIGITS);
    }
    const loaded = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderBank;

    const html = renderMe(Page, loaded);
    // 掩码和户名按元素断言、各出现且只出现一处（先确认卡片渲染了，
    // 下面的「不含完整账号」才不是空过）。
    expect(html.match(/<dd[^>]*>12-••••-•••••67-00<\/dd>/g)).toHaveLength(1);
    expect(html.match(/<dd[^>]*>Test Worker<\/dd>/g)).toHaveLength(1);
    expect(html).not.toContain(SECRET_DIGITS);
    expect(html).not.toContain("3456");
    // 账号输入框不预填已存的账号。
    expect(numberInput(html)).toContain('value=""');
    // React 的 SSR 标记里属性名保留驼峰（浏览器解析后是小写）。
    expect(numberInput(html)).toMatch(/autocomplete="off"/i);
    // 表单带 hidden intent，且只有银行账户这张表单带。
    expect(
      html.match(/<input[^>]*name="intent"[^>]*value="bank-account"[^>]*>/g),
    ).toHaveLength(1);

    // 中文界面：文案走字典，掩码不变。
    const zhHtml = renderMe(Page, { ...loaded, lang: "zh-CN" });
    expect(zhHtml.match(/<dt[^>]*>收款户名<\/dt>/g)).toHaveLength(1);
    expect(zhHtml.match(/<dt[^>]*>银行账号<\/dt>/g)).toHaveLength(1);
    expect(zhHtml.match(/<dd[^>]*>12-••••-•••••67-00<\/dd>/g)).toHaveLength(1);
    expect(zhHtml).not.toContain(SECRET_DIGITS);
  });

  /** 页面上恰好一个该名字的输入框（SSR 标签）：先断言唯一，后面的断言才不会空过。 */
  function singleInput(html: string, name: "accountName" | "accountNumber"): string {
    const inputs = html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`, "g"));
    expect(inputs).toHaveLength(1);
    return inputs![0];
  }

  it("已有账户时打开页面：户名输入框预填原户名，账号输入框为空（验收标准 2，#3310）", async () => {
    const { loader, action, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    await action(meActionArgs(bankForm(), { Cookie: cookie }));

    const loaded = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderBank;
    expect(loaded.bankAccount).toEqual({
      accountName: "Test Worker",
      masked: "12-••••-•••••67-00",
    });
    const html = renderMe(Page, loaded);

    // 户名预填 loader 下发的当前户名（改账号时不用重填）。
    expect(singleInput(html, "accountName")).toContain('value="Test Worker"');
    // 账号仍不预填（页面上只有掩码）：受控输入框 value 为空，完整账号
    // 不出 HTML。
    const numberInput = singleInput(html, "accountNumber");
    expect(numberInput).toContain('value=""');
    expect(html).not.toContain(SECRET_DIGITS);
  });

  it("渲染 400 回显：户名和账号框都是刚提交的原串，格式错误提示落在账号字段处，掩码仍是已保存的（验收标准 1、2）", async () => {
    const { loader, action, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    await action(meActionArgs(bankForm(), { Cookie: cookie }));

    const bad = (await action(
      meActionArgs(bankForm("New Name", "12-3456-765"), { Cookie: cookie }),
    )) as ActionData;
    expect(bad.init?.status).toBe(400);
    const loaded = await loader(meLoaderArgs({ Cookie: cookie }));

    const html = renderMe(Page, loaded, bad.data);

    // 户名框：回填刚提交的户名，没有出错。
    const nameInput = singleInput(html, "accountName");
    expect(nameInput).toContain('value="New Name"');
    expect(nameInput).not.toContain("aria-invalid");
    expect(nameInput).not.toContain("aria-describedby");

    // 账号框：回填刚提交的原串（不 trim、不规范化），标成出错，错误提示
    // 经 aria-describedby 挂在账号框上。
    const numberInput = singleInput(html, "accountNumber");
    expect(numberInput).toContain('value="12-3456-765"');
    expect(numberInput).toContain('aria-invalid="true"');
    const describedBy = numberInput.match(/aria-describedby="([^"]*)"/)?.[1];
    expect(describedBy).toBeDefined();
    // 错误提示按元素断言：整页只有这一段字段错误，就是账号格式那一条。
    const errorBlocks = html.match(/<p [^>]*aria-live="polite"[^>]*>[^<]*<\/p>/g);
    expect(errorBlocks).toHaveLength(1);
    expect(errorBlocks![0]).toContain(`id="${describedBy}"`);
    expect(errorBlocks![0].replace(/<[^>]*>/g, "")).toBe(
      "Enter the bank account number as BB-bbbb-AAAAAAA-SSS, for example 00-0000-0000000-000 (digits only).",
    );
    // 户名是合法的：户名的错误文案不出现在任何段落里。
    expect(html.match(/<p[^>]*>[^<]*Enter the account name[^<]*<\/p>/g)).toBeNull();

    // 已保存的账户原样显示掩码，页面任何位置都没有完整账号。
    expect(html.match(/<dd[^>]*>12-••••-•••••67-00<\/dd>/g)).toHaveLength(1);
    expect(html).not.toContain(SECRET_DIGITS);

    // 中文界面：两个框照样回填，错误提示用字典文案、仍挂在账号框上。
    const zhHtml = renderMe(Page, { ...loaded, lang: "zh-CN" }, bad.data);
    expect(singleInput(zhHtml, "accountName")).toContain('value="New Name"');
    const zhNumber = singleInput(zhHtml, "accountNumber");
    expect(zhNumber).toContain('value="12-3456-765"');
    expect(zhNumber).toContain('aria-invalid="true"');
    const zhDescribedBy = zhNumber.match(/aria-describedby="([^"]*)"/)?.[1];
    const zhErrors = zhHtml.match(/<p [^>]*aria-live="polite"[^>]*>[^<]*<\/p>/g);
    expect(zhErrors).toHaveLength(1);
    expect(zhErrors![0]).toContain(`id="${zhDescribedBy}"`);
    expect(zhErrors![0].replace(/<[^>]*>/g, "")).toBe(
      "请按 BB-bbbb-AAAAAAA-SSS 的格式填写银行账号，例如 00-0000-0000000-000（只用数字）。",
    );
    expect(zhHtml).not.toContain(SECRET_DIGITS);
  });

  /** 从 SSR 的输入框标签里取出 value 属性并还原实体：浏览器看到的输入框的值。 */
  function inputValue(inputTag: string): string {
    const raw = inputTag.match(/\svalue="([^"]*)"/)?.[1];
    expect(raw, "输入框带 value 属性").toBeDefined();
    const entities: Record<string, string> = {
      "&quot;": '"',
      "&lt;": "<",
      "&gt;": ">",
      "&amp;": "&",
      "&#x27;": "'",
    };
    return raw!.replace(/&(?:quot|lt|gt|amp|#x27);/g, (entity) => entities[entity]!);
  }

  it("渲染 400 回显：原串里的引号、尖括号、控制字符原样回到输入框（属性值已转义），不进错误文案", async () => {
    const { loader, action, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const NAME = `A"B<C>&D'\tE`;
    const NUMBER = `12-3456"<>'&\t`;
    const bad = (await action(
      meActionArgs(bankForm(NAME, NUMBER), { Cookie: cookie }),
    )) as ActionData;
    expect(bad.init?.status).toBe(400);
    const html = renderMe(
      Page,
      await loader(meLoaderArgs({ Cookie: cookie })),
      bad.data,
    );

    // 两个框的值就是提交的原串（属性值里的实体还原之后逐字相等）。
    expect(inputValue(singleInput(html, "accountName"))).toBe(NAME);
    expect(inputValue(singleInput(html, "accountNumber"))).toBe(NUMBER);
    // 原串里的引号、尖括号在属性里是转义过的，不能原样出现（否则能跳出
    // value 属性、注入标签）。
    expect(html).not.toContain(`value="${NUMBER}"`);
    expect(html).not.toContain("<C>");
    // 错误文案是固定文字：两段各自逐字等于字典文案，不带提交的原串。
    const errorTexts = (html.match(/<p [^>]*aria-live="polite"[^>]*>[^<]*<\/p>/g) ?? [])
      .map((block) => block.replace(/<[^>]*>/g, ""));
    expect(errorTexts).toEqual([
      "Enter the account name (1–50 characters).",
      "Enter the bank account number as BB-bbbb-AAAAAAA-SSS, for example 00-0000-0000000-000 (digits only).",
    ]);
  });

  it("渲染支行不在范围的 400 回显：账号字段下显示「这个银行 / 支行号不存在」（en、zh-CN 各按元素断言），文案不带账号，页面没有该账号的掩码，完整账号不进 console（验收标准 1、2）", async () => {
    const { loader, action, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const ACCOUNT = "12-9999-0000001-00";
    const EN_ERROR = "This bank / branch number doesn't exist. Please check it.";
    const ZH_ERROR = "这个银行 / 支行号不存在，请核对。";
    /** 「已保存的账户」里的账号掩码（带打点的只读值）；没有已存账户时为空。 */
    const maskValues = (html: string): string[] =>
      (html.match(/<dd[^>]*>[^<]*•[^<]*<\/dd>/g) ?? []).map((block) =>
        block.replace(/<[^>]*>/g, ""),
      );
    /** 输入框经 aria-describedby 挂着的错误提示的文字；没挂错误时为 null。 */
    const describedError = (
      html: string,
      name: "accountName" | "accountNumber",
    ): string | null => {
      const id = singleInput(html, name).match(
        /aria-describedby="([^"]*)"/,
      )?.[1];
      if (id === undefined) {
        return null;
      }
      const own = (
        html.match(/<p [^>]*aria-live="polite"[^>]*>[^<]*<\/p>/g) ?? []
      ).filter((block) => block.includes(`id="${id}"`));
      expect(own, `${name} 的错误提示节点`).toHaveLength(1);
      // SSR 把文案里的撇号转义成 &#x27;，比对前还原。
      return own[0]!.replace(/<[^>]*>/g, "").replaceAll("&#x27;", "'");
    };

    // 完整账号不进日志：console 各方法换成空实现，最后查每一次调用的每个
    // 参数（写法同 addressfinder.server.test.ts）。
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (method) => ({
        method,
        spy: vi.spyOn(console, method).mockImplementation(() => {}),
      }),
    );
    /** console 参数的文本形式：能 JSON 化就 JSON 化；不行（循环引用、BigInt、函数）退回 String。 */
    const asText = (value: unknown): string => {
      try {
        return JSON.stringify(value) ?? String(value);
      } catch {
        return String(value);
      }
    };
    try {
      // 自检：spy 是活的——经同一个 console 对象打的日志确实被记下，下面
      // 的「没有调用带账号」才不是空过。自检的调用清掉，不混进后面的断言。
      const PROBE = "#1606 console spy 自检";
      for (const { method, spy } of spies) {
        console[method](PROBE);
        expect(spy.mock.calls, method).toEqual([[PROBE]]);
        spy.mockClear();
      }

      // 还没有账户时提交：400，库里仍然没有。
      const bad = (await action(
        meActionArgs(bankForm("Test Worker", ACCOUNT), { Cookie: cookie }),
      )) as ActionData;
      expect(bad.init?.status).toBe(400);
      expect(bad.data?.errors).toEqual({ accountNumber: "unknownBankBranch" });
      expect(
        await workerRouteState.repo!.getWorkerBankAccount("worker-1"),
      ).toBeUndefined();
      const empty = await loader(meLoaderArgs({ Cookie: cookie }));
      const enHtml = renderMe(Page, empty, bad.data);
      const zhHtml = renderMe(Page, { ...empty, lang: "zh-CN" }, bad.data);

      // en：错误只挂在账号字段上；账号框回填刚提交的原串（#1613），文案
      // 逐字等于字典那一条，不带账号的任何一段数字。
      const enNumber = singleInput(enHtml, "accountNumber");
      expect(enNumber).toContain('aria-invalid="true"');
      expect(enNumber).toContain(`value="${ACCOUNT}"`);
      const enError = describedError(enHtml, "accountNumber");
      expect(enError).toBe(EN_ERROR);
      expect(enError).not.toMatch(/\d{4,}/);
      expect(singleInput(enHtml, "accountName")).not.toContain("aria-invalid");
      expect(describedError(enHtml, "accountName")).toBeNull();
      // 没保存：卡片仍是「未填写」，页面上没有任何账号掩码。
      expect(
        enHtml.match(/<p[^>]*>No bank account yet\.<\/p>/g),
      ).toHaveLength(1);
      expect(maskValues(enHtml)).toEqual([]);

      // zh-CN：同一条错误，文案是字典里的中文。
      const zhNumber = singleInput(zhHtml, "accountNumber");
      expect(zhNumber).toContain('aria-invalid="true"');
      expect(zhNumber).toContain(`value="${ACCOUNT}"`);
      const zhError = describedError(zhHtml, "accountNumber");
      expect(zhError).toBe(ZH_ERROR);
      expect(zhError).not.toMatch(/\d{4,}/);
      expect(singleInput(zhHtml, "accountName")).not.toContain("aria-invalid");
      expect(
        zhHtml.match(/<p[^>]*>尚未填写银行账户。<\/p>/g),
      ).toHaveLength(1);
      expect(maskValues(zhHtml)).toEqual([]);

      // 已有账户时再提交：不覆盖，上方仍是已存账户的掩码，新账号的掩码
      // 不出现；错误照样挂在账号字段上。掩码节点在这里确实渲染得出来，
      // 上面两处「没有掩码」不是空过。
      await action(
        meActionArgs(bankForm("Saved Name", "12-3456-7654367-00"), {
          Cookie: cookie,
        }),
      );
      const badAgain = (await action(
        meActionArgs(bankForm("New Name", ACCOUNT), { Cookie: cookie }),
      )) as ActionData;
      expect(badAgain.init?.status).toBe(400);
      const stored = await loader(meLoaderArgs({ Cookie: cookie }));
      expect(stored).toMatchObject({
        bankAccount: {
          accountName: "Saved Name",
          masked: "12-••••-•••••67-00",
        },
      });
      const storedHtml = renderMe(Page, stored, badAgain.data);
      expect(singleInput(storedHtml, "accountNumber")).toContain(
        `value="${ACCOUNT}"`,
      );
      expect(describedError(storedHtml, "accountNumber")).toBe(EN_ERROR);
      expect(maskValues(storedHtml)).toEqual(["12-••••-•••••67-00"]);
      expect(storedHtml).not.toContain("12-••••-•••••01-00");

      // action、loader、渲染全程，console 各方法的调用参数里都没有账号：
      // 原串和它的支行号、账号段（连续写法、规范形里也是这两段）。
      const logged = spies.flatMap(({ spy }) =>
        spy.mock.calls.map((call) => call.map(asText).join(" ")),
      );
      for (const text of logged) {
        expect(text).not.toContain("9999");
        expect(text).not.toContain("0000001");
      }
    } finally {
      for (const { spy } of spies) {
        spy.mockRestore();
      }
    }
  });

  it("渲染 saved 回显：出现保存成功提示，账号输入框为空", async () => {
    const { loader, action, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const saved = (await action(
      meActionArgs(bankForm(), { Cookie: cookie }),
    )) as ActionData;
    const loaded = await loader(meLoaderArgs({ Cookie: cookie }));

    const html = renderMe(Page, loaded, saved.data);

    expect(html.match(/<p[^>]*role="status"[^>]*>Bank account saved\.<\/p>/g))
      .toHaveLength(1);
    expect(html.match(/<input[^>]*name="accountNumber"[^>]*>/g)![0]).toContain(
      'value=""',
    );
    expect(html).not.toContain(SECRET_DIGITS);
  });
});

describe("/worker/me loader：Credential 提醒标记（#761，假时钟）", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 造一条已核验、expiresAt = T0 + 61 天的记录（先审核再推进系统时间）。 */
  async function seedVerified(typeId = "electrician") {
    const pending = await seedPendingCredential(typeId);
    const result = await reviewWorkerCredential(
      { repo: workerRouteState.repo!, clock: { now: () => new Date() } },
      "operator-1",
      pending.id,
      { status: "verified", expiresAt: new Date(T0.getTime() + 61 * DAY_MS) },
    );
    expect(result.ok).toBe(true);
    return pending.id;
  }

  it("没有 Credential：credentialAttention = false，链接照常出现", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      credentialAttention: boolean;
    };

    expect(data.credentialAttention).toBe(false);
  });

  it("到期前第 31 天 false；第 30 天 true；且 photoRef 不进下发数据", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedVerified();
    // 会话 cookie 30 天过期：每次推进后重新签发，别让 302 混进断言。

    // 第 31 天（剩 31 天 > 30 天窗口）：valid，不提醒。
    vi.setSystemTime(new Date(T0.getTime() + 30 * DAY_MS));
    let cookie = await commitLogin(new Request("http://x/"), "worker-1");
    let data = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      credentialAttention: boolean;
    };
    expect(data.credentialAttention).toBe(false);

    // 第 30 天（剩 30 天 ≤ 30 天，含当天）：expiringSoon，提醒。
    vi.setSystemTime(new Date(T0.getTime() + 31 * DAY_MS));
    cookie = await commitLogin(new Request("http://x/"), "worker-1");
    data = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      credentialAttention: boolean;
    };
    expect(data.credentialAttention).toBe(true);

    // 只下发布尔：photoRef / licenceNumber 是隐私数据，不出现在 loader
    // 数据的任何层级。
    expect(JSON.stringify(data)).not.toContain("photo-secret-ref");
    expect(JSON.stringify(data)).not.toContain("EW 123456");
  });

  it("续期后旧过期记录不再触发：同类型另有 valid 记录时 false", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 旧记录：T0 审核、61 天后到期（推进 70 天时已过期 9 天）。
    await seedVerified();
    vi.setSystemTime(new Date(T0.getTime() + 70 * DAY_MS));
    // 续期：再申请一条并核验，长有效期。
    const renewed = await seedPendingCredential();
    const result = await reviewWorkerCredential(
      { repo: workerRouteState.repo!, clock: { now: () => new Date() } },
      "operator-1",
      renewed.id,
      { status: "verified", expiresAt: new Date(T0.getTime() + 400 * DAY_MS) },
    );
    expect(result.ok).toBe(true);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(meLoaderArgs({ Cookie: cookie }))) as {
      credentialAttention: boolean;
    };

    expect(data.credentialAttention).toBe(false);
  });
});

describe("/worker/me 渲染：「我的 Credential」链接与提醒标记（#761）", () => {
  // loader 用 new Date() 判定提醒：造 10 天后到期的记录也要假时钟固定
  //「现在」，否则离真实时间的天数不确定。
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 拿真实 loader 数据渲染整页（lang 可覆盖成 zh-CN）。 */
  async function renderWithCredentials(
    overrides: { lang?: string } = {},
  ): Promise<string> {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const pending = await seedPendingCredential();
    const result = await reviewWorkerCredential(
      { repo: workerRouteState.repo!, clock: { now: () => new Date() } },
      "operator-1",
      pending.id,
      {
        status: "verified",
        expiresAt: new Date(T0.getTime() + 10 * DAY_MS),
      },
    );
    expect(result.ok).toBe(true);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = (await loader(meLoaderArgs({ Cookie: cookie }))) as Record<
      string,
      unknown
    >;
    return renderMe(Page, { ...data, ...overrides });
  }

  it("PageHeader 下出现指向 /worker/credentials 的链接；处于提醒期时带「需要处理」标记", async () => {
    const html = await renderWithCredentials();

    // 链接：href 指向 credentials 页，文字走 i18n 字典。
    expect(html).toContain('href="/worker/credentials"');
    expect(html).toContain("My credentials");
    // 标记：可见文字 = worker.me.credentialsAttention，方便断言。
    expect(html).toContain("Needs attention");
  });

  it("有进入 Auto-Grab Rule 设置页的链接（#1907）：href 指向 /worker/me/auto-grab", async () => {
    const html = await renderWithCredentials();

    expect(linkHrefsByName(html, "Auto-Grab Rule")).toEqual([
      "/worker/me/auto-grab",
    ]);
  });

  it("有进入「我的可工作时间」设置页的链接（#3164）：href 指向 /worker/me/availability", async () => {
    const html = await renderWithCredentials();

    expect(linkHrefsByName(html, "My availability")).toEqual([
      "/worker/me/availability",
    ]);
  });

  it("中文界面：链接与标记都用字典文案（全角标点）", async () => {
    const html = await renderWithCredentials({ lang: "zh-CN" });

    expect(html).toContain("我的 Credential");
    expect(html).toContain("需要处理");
  });

  it("没有提醒时不出现标记文字（链接仍在）", async () => {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = await loader(meLoaderArgs({ Cookie: cookie }));

    const html = renderMe(Page, data);

    expect(html).toContain("My credentials");
    expect(html).not.toContain("Needs attention");
  });
});

// #2520：「我的」页的身份核验入口：链接指向 /worker/identity，旁边是
// 当前状态文字（identity.status.*，重新提交待审核单独一句）。状态由
// loader 推导，只下发状态名与布尔。#2842 起身份已通过时另按工作权利
// 分三种：verified（公民）、expired（开放工签已到期）、none（存量记录
// 不带工作权利类型），后两种显示对应的警示文字并用警示色。
describe("/worker/me 渲染：身份核验入口（#2520）", () => {
  const CASES: {
    name: string;
    key: MessageKey;
    warning?: boolean;
    seed: () => Promise<void>;
  }[] = [
    {
      name: "none",
      key: "identity.status.none",
      seed: () => seedIdentityState("none"),
    },
    {
      name: "pending",
      key: "identity.status.pending",
      seed: () => seedIdentityState("pending"),
    },
    {
      name: "rejected",
      key: "identity.status.rejected",
      seed: () => seedIdentityState("rejected"),
    },
    {
      name: "expired",
      key: "identity.status.expired",
      seed: () => seedIdentityState("expired"),
    },
    {
      name: "verified（工作权利已通过）",
      key: "identity.status.verified",
      seed: () =>
        seedVerifiedIdentity("worker-1", IDENTITY_VALID_UNTIL, {
          type: "citizen",
        }),
    },
    {
      name: "verified（工作权利已过期）",
      key: "identity.status.workRightsExpired",
      warning: true,
      seed: () =>
        seedVerifiedIdentity("worker-1", IDENTITY_VALID_UNTIL, {
          type: "open_work_visa",
          visaExpiresOn: IDENTITY_EXPIRED_ON,
        }),
    },
    {
      name: "verified（缺少工作权利）",
      key: "identity.status.workRightsMissing",
      warning: true,
      seed: () => seedVerifiedIdentity("worker-1", IDENTITY_VALID_UNTIL, null),
    },
    {
      name: "verifiedPendingResubmission",
      key: "identity.status.verifiedPendingResubmission",
      seed: () => seedIdentityState("verifiedPendingResubmission"),
    },
  ];

  /** 状态文字所在的 <span>（按 data-testid 定位，整页搜字会撞上别处）。 */
  function statusTexts(html: string): string[] {
    return [
      ...html.matchAll(/<span data-testid="identity-status"[^>]*>([^<]*)<\/span>/g),
    ].map((match) => match[1]);
  }

  for (const lang of ["en", "zh-CN"] as const) {
    for (const { name, key, warning, seed } of CASES) {
      it(`${lang}：核验记录为 ${name} 时，入口链接指向 /worker/identity，状态文字是「${t(lang, key)}」`, async () => {
        const { loader, commitLogin, Page } = await loadMe();
        await seedWorkerRouteUsers(workerRouteState.repo!);
        await seed();
        const cookie = await commitLogin(new Request("http://x/"), "worker-1");
        const data = (await loader(meLoaderArgs({ Cookie: cookie }))) as Record<
          string,
          unknown
        >;

        const html = renderMe(Page, { ...data, lang });

        expect(linkHrefsByName(html, t(lang, "identity.me.entry"))).toEqual([
          "/worker/identity",
        ]);
        expect(statusTexts(html)).toEqual([t(lang, key)]);
        // 警示句用警示色（#2842）：元素在（上面的断言已过）再看 class。
        const tags = html.match(/<span data-testid="identity-status"[^>]*>/g) ?? [];
        expect(tags).toHaveLength(1);
        if (warning) {
          expect(tags[0]).toContain("text-destructive");
        } else {
          expect(tags[0]).not.toContain("text-destructive");
        }
      });
    }
  }

  // #2645：身份核验链接和状态文字成组（同一个 identity-entry 容器），
  // 「我的资质」入口不在这个容器里，状态归属不再和资质入口挤在一起。
  for (const lang of ["en", "zh-CN"] as const) {
    it(`${lang}：identity-entry 容器恰好一个，含核验链接与状态文字；资质链接存在且唯一、不在容器里`, async () => {
      const { loader, commitLogin, Page } = await loadMe();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await seedIdentityState("none");
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const data = await loader(meLoaderArgs({ Cookie: cookie }));

      const html = renderMe(Page, { ...data, lang });

      // 容器内没有嵌套 div，非贪婪截取正好是整个容器；先断言恰好一个。
      const entries =
        html.match(/<div data-testid="identity-entry"[^>]*>[\s\S]*?<\/div>/g) ??
        [];
      expect(entries).toHaveLength(1);
      expect(entries[0]).toContain('href="/worker/identity"');
      expect(entries[0]).toContain('data-testid="identity-status"');
      expect(linkHrefsByName(html, t(lang, "worker.me.credentialsLink"))).toEqual(
        ["/worker/credentials"],
      );
      expect(entries[0]).not.toContain("/worker/credentials");
    });

    // 验收回退（#2645）：DOM 上成组还不够——identity-entry 若仍是资质那一
    // 行 flex-wrap 里的子项，界面上和「我的资质 / Auto-Grab」同一行同间距，
    // 看不出分组。核验入口要独立成行：不嵌在资质所在的那一行里。
    it(`${lang}：identity-entry 独立成行，不在资质 / Auto-Grab 所在的那一行里`, async () => {
      const { loader, commitLogin, Page } = await loadMe();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await seedIdentityState("none");
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const data = await loader(meLoaderArgs({ Cookie: cookie }));

      const html = renderMe(Page, { ...data, lang });

      expect(html.match(/data-testid="identity-entry"/g) ?? []).toHaveLength(1);
      // 资质所在的那一行：从包含 /worker/credentials 的 div 开到第一个
      // </div>。行内若嵌着 identity-entry，截取会停在它的 </div>，
      // 下面「含 Auto-Grab」「不含 identity-entry」两条都会红。
      const rows = (
        html.match(/<div class="[^"]*"[^>]*><a[^>]*href="\/worker\/credentials"[\s\S]*?<\/div>/g) ??
        []
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toContain('href="/worker/me/auto-grab"');
      expect(rows[0]).not.toContain("identity-entry");
    });
  }

  it("loader 只下发状态与布尔，不带核验记录；查询次数 latestFor 1 次、verifiedWorkerIds 1 次", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedIdentityState("verifiedPendingResubmission");
    const counted = countingProxy(
      (workerRouteState.identityStore ??=
        new InMemoryIdentityVerificationStore()),
    );
    workerRouteState.identityStore = counted.proxy;
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(meLoaderArgs({ Cookie: cookie }))) as Record<
      string,
      unknown
    >;

    expect(data.identityStatus).toBe("verified");
    expect(data.identityPendingResubmission).toBe(true);
    expect(data.workRightsStatus).toBe("none");
    // 整页数据里不出现核验记录的照片 ref（夹具的 ref 以 identity/ 开头）。
    expect(JSON.stringify(data)).not.toContain("identity/");
    expect({ ...counted.calls }).toEqual({
      latestFor: 1,
      latestVerifiedFor: 1,
      verifiedWorkerIds: 1,
    });
  });

  // #2842：工作权利只下发状态名——签证到期日是隐私数据，不下发、不显示。
  it("身份已通过、开放工签已到期：workRightsStatus 是 expired，签证到期日不下发", async () => {
    const { loader, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedVerifiedIdentity("worker-1", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: IDENTITY_EXPIRED_ON,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(meLoaderArgs({ Cookie: cookie }))) as Record<
      string,
      unknown
    >;

    expect(data.identityStatus).toBe("verified");
    expect(data.workRightsStatus).toBe("expired");
    const json = JSON.stringify(data);
    expect(json).not.toContain(IDENTITY_EXPIRED_ON);
    expect(json).not.toContain("visaExpiresOn");
  });
});

describe("/worker/me 渲染：退出登录按钮（#1480 拆 2/4，#1525）", () => {
  /** 拿真实 loader 数据渲染整页（lang 可覆盖成 zh-CN）。 */
  async function renderSignedIn(
    overrides: { lang?: string } = {},
  ): Promise<string> {
    const { loader, commitLogin, Page } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = await loader(meLoaderArgs({ Cookie: cookie }));
    return renderMe(Page, { ...data, ...overrides });
  }

  /** 退出表单（SSR 标记）：开始标签、表单内部、它的结束标签之后的页面。
   *  先确认指向 /logout 的表单恰好一个，按它截出的片段才不是空过。 */
  function logoutForm(html: string) {
    const matches = (html.match(/<form\b[^>]*>/g) ?? []).filter((tag) =>
      tag.includes('action="/logout"'),
    );
    expect(matches, "指向 /logout 的表单应恰好一个").toHaveLength(1);
    const form = matches[0];
    const innerStart = html.indexOf(form) + form.length;
    const innerEnd = html.indexOf("</form>", innerStart);
    return {
      form,
      inner: html.slice(innerStart, innerEnd),
      after: html.slice(innerEnd + "</form>".length),
    };
  }

  /** 表单里的 <button>（SSR 标记）。 */
  function buttonsOf(html: string): string[] {
    return html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
  }

  it("页尾有原生表单 POST /logout，里面是文案为 Sign out 的提交按钮", async () => {
    const html = await renderSignedIn();
    const { form, inner, after } = logoutForm(html);

    // /logout 是没有组件的 resource route：必须是原生 <form> 整页提交，
    // 表单只有 method 与 action，不带页面自己的 action 用的 intent。
    expect(form).toMatch(/^<form\b[^>]*\bmethod="post"/);
    expect(inner).not.toContain('name="intent"');
    // 按钮按元素断言：表单里恰好一个提交按钮，可见文字就是字典文案。
    const buttons = buttonsOf(inner);
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toMatch(/^<button\b[^>]*\btype="submit"/);
    expect(visibleText(inner)).toBe("Sign out");
    // 在页尾：它是页面上最后一张表单，后面直到页面结束没有别的可见内容。
    const tags = html.match(/<\/?form\b[^>]*>/g) ?? [];
    expect(tags.filter((tag) => !tag.startsWith("</")).at(-1)).toBe(form);
    expect(visibleText(after)).toBe("");
  });

  it("退出表单不嵌在页面的 intent 表单里（HTML 不允许嵌套 form）", async () => {
    const html = await renderSignedIn();
    logoutForm(html);

    // 嵌套时浏览器会丢掉里层的开始标签，按钮就提交到外层的 intent 表单。
    // 所有 form 的开始 / 结束标签必须交替：开始标签出现时深度为 0。
    let depth = 0;
    for (const tag of html.match(/<\/?form\b[^>]*>/g) ?? []) {
      if (tag.startsWith("</")) {
        depth -= 1;
      } else {
        expect(depth, "form 不能嵌在另一张表单里").toBe(0);
        depth += 1;
      }
    }
    expect(depth).toBe(0);
  });

  it("中文界面：按钮文案用字典（退出登录）", async () => {
    const html = await renderSignedIn({ lang: "zh-CN" });
    const { inner } = logoutForm(html);

    // 先确认按钮渲染了，「不含英文文案」才不是空过。
    expect(buttonsOf(inner)).toHaveLength(1);
    expect(visibleText(inner)).toBe("退出登录");
    expect(html).not.toContain("Sign out");
  });
});
