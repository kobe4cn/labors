// /worker/me 的 loader / action 契约（#384）：未登录 302 到 /login，
// Requester / Operator（general、finance 两档）403（页面与 .data 请求都
// 挡，单页路由门禁不能只挡页面）；loader 下发当前资料（没存过为空）与
// 启用 Category 的显示串（停用的不下发，已存 id 在页面上自然不勾）；
// action 跨站 POST 抛 403 不写库（#226），非法输入 400 落字段且
// getWorkerProfile 保持旧值（不写库），合法输入覆盖保存并返回 saved，
// 重新走 loader 能看到刚保存的值（验收标准 1）。字段级恶意输入的逐类
// 断言在 app/worker/profile-form.test.ts，这里只测路由契约与「不写库」。
// 夹具与 mock 见 app/test/worker-routes.ts（写法同 worker.jobs.test.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/worker.me";
import { DEFAULT_TIER_RULES } from "../core/tier";
import type { Assignment } from "../core/ports";
import { InMemoryRepository } from "../core/fakes";
import {
  catchThrown,
  resetWorkerRouteState,
  seedOpenJob,
  seedWorkerRouteUsers,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());

beforeEach(() => {
  resetWorkerRouteState();
});

/** 页面 + 登录（worker.me 与 session.server 在同一轮 registry）。 */
async function loadMe() {
  vi.resetModules();
  const workerMe = await import("./worker.me");
  const { commitLogin } = await import("../auth/session.server");
  return { ...workerMe, commitLogin };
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

/** action 直接调用的返回形状（data() 的 TypedResponse）。 */
type ActionData = {
  data: {
    errors?: Record<string, string>;
    values?: Record<string, unknown>;
    saved?: boolean;
  };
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
  };
  categories: { id: string; name: string }[];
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

describe("/worker/me action：保存", () => {
  it("合法表单：返回 saved，覆盖保存，重新走 loader 看到新值（验收标准 1）", async () => {
    const { loader, action, commitLogin } = await loadMe();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.set("radiusKm", "15");
    fd.set("categoryIds", "plumbing");
    fd.set("equipment", "ute");
    const result = (await action(
      meActionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.data.saved).toBe(true);
    expect(result.init?.status).toBeUndefined();
    const saved = await workerRouteState.repo!.getWorkerProfile("worker-1");
    expect(saved).toMatchObject({
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 15,
      categoryIds: ["plumbing"],
      equipment: ["ute"],
    });

    // 保存后重新打开：loader 下发刚保存的值。
    const reopened = (await loader(
      meLoaderArgs({ Cookie: cookie }),
    )) as LoaderProfile;
    expect(reopened.profile.radiusKm).toBe("15");
    expect(reopened.profile.categoryIds).toEqual(["plumbing"]);
    expect(reopened.profile.equipment).toEqual(["ute"]);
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

    expect(result.data.saved).toBe(true);
    expect(await workerRouteState.repo!.getWorkerProfile("worker-3"))
      .toMatchObject({
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
      });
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
    expect(result.data.errors?.homeSuburb).toBe("notFound");
    // 400 回填用户输入（复选框 / 文本都还原）。
    expect(result.data.values).toMatchObject({
      homeSuburb: "Nowhere",
      homeCity: "Auckland",
      radiusKm: "50",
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
      expect(result.data.errors?.radiusKm).toBe("outOfRange");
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
    expect(result.data.errors?.categoryIds).toBe("invalid");
    // 种子资料勾着全部类目（含 plumbing），不能被改写。
    const saved = await workerRouteState.repo!.getWorkerProfile("worker-1");
    expect(saved!.categoryIds).toContain("plumbing");
    expect(saved!.categoryIds).toHaveLength(15);
  });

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
    expect(result.data.errors?.equipment).toBe("invalid");
    expect(await workerRouteState.repo!.getWorkerProfile("worker-1"))
      .toMatchObject({ equipment: expect.arrayContaining(["car", "ute"]) });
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
