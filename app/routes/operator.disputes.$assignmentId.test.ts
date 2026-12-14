// /operator/disputes/:assignmentId 的 loader 契约（#1211，Dispute 7b/10）：
// 运营后台的只读 Dispute 证据页。两种权限的 Operator 都放行（ADR 0006：
// 非资金功能不区分档位），权限列空值 / 脏值也放行；未登录 302 到登录页、
// Worker / Requester 403（页面与 .data 请求都挡）；id 不存在或形状非法
//（控制字符、反斜杠、空串、超长串）404 而不是 500——必须先查
// Assignment，查不到就返回，不能让 %00 进 chat store。区块内容的拼装
// 口径在 app/operator/dispute-evidence.test.ts，这里只测路由接线。
// mock 写法照 app/routes/operator.disputes.test.ts，chat 照
// app/routes/assignments.$assignmentId.chat.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.disputes.$assignmentId";
import type { InMemoryDisputeStore } from "../core/dispute";
import type { InMemoryChatStore } from "../core/chat";
import { InMemoryRepository } from "../core/fakes";
import type { Assignment, LocalizedText } from "../core/ports";
import {
  controlChars,
  emptyAndLong,
  slashBackslash,
} from "../test/malicious-inputs";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  // getServerDisputes / getServerChat 与测试共用的 store：懒建挂到
  // state——vi.mock 工厂的结果跨 resetModules 缓存，不能在工厂体里建；
  // beforeEach 清掉即与 repo 同轮换新（写法同 app/routes/photos.test.ts）。
  disputeStore: undefined as InMemoryDisputeStore | undefined,
  chatStore: undefined as InMemoryChatStore | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

// marketplace.server 拉进 Postgres 连接池、SMS、Stripe 等依赖，mock 成
// 只提供 getServerDisputes：内存 fake 组装（与生产同构：单例、与
// marketplace 共用 repo）。
vi.mock("../core/marketplace.server", async () => {
  const { createDisputes, InMemoryDisputeStore } = await import(
    "../core/dispute"
  );
  const { FakeClock, InMemoryPhotoStore } = await import("../core/fakes");
  return {
    getServerDisputes: () => {
      const repo = state.repo!;
      return createDisputes({
        clock: new FakeClock(new Date()),
        repo,
        store: (state.disputeStore ??= new InMemoryDisputeStore(repo)),
        photos: new InMemoryPhotoStore(),
      });
    },
  };
});

// getServerChat 照聊天页测试的写法：内存 ChatStore 组 createChat，与
// 生产同构（单例、repo 与 marketplace 共用同一轮夹具）。
vi.mock("../core/chat.server", async () => {
  const { createChat, InMemoryChatStore } = await import("../core/chat");
  const { FakeClock, FakeNotifier } = await import("../core/fakes");
  return {
    getServerChat: () => {
      const repo = state.repo!;
      return createChat({
        clock: new FakeClock(new Date()),
        repo,
        store: (state.chatStore ??= new InMemoryChatStore()),
        notifier: new FakeNotifier(),
      });
    },
  };
});

async function loadRoute() {
  vi.resetModules();
  const route = await import("./operator.disputes.$assignmentId");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

function loaderArgs(
  assignmentId: string,
  headers: Record<string, string> = {},
  // params 携带原始值（框架会把 %00 解码成 NUL），URL 用占位保持可解析。
  url?: string,
): Route.LoaderArgs {
  return {
    request: new Request(url ?? `http://x/operator/disputes/${assignmentId}`, {
      headers,
    }),
    params: { assignmentId },
    context: {},
  } as Route.LoaderArgs;
}

const PAGE_URL = "http://x/operator/disputes/asg-evidence";
const DATA_URL = "http://x/operator/disputes/asg-evidence.data";

/** 把 loader 抛出的重定向 / 403 / 404 捕下来。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

/** 给已有的账号（seedDisputedAssignment 建的双方）签会话，返回 Cookie。 */
async function loginExisting(id: string): Promise<string> {
  const { commitLogin } = await import("../auth/session.server");
  return commitLogin(new Request("http://x/"), id);
}

/** 建一个 Operator 账号（权限按入参，undefined = 不设权限列）。 */
async function createOperator(
  id: string,
  phone: string,
  operatorPermission?: "general" | "finance",
): Promise<string> {
  await state.repo!.createUser({
    id,
    phone,
    role: "operator",
    ...(operatorPermission === undefined ? {} : { operatorPermission }),
  });
  const { commitLogin } = await import("../auth/session.server");
  return commitLogin(new Request("http://x/"), id);
}

function en(text: string): LocalizedText {
  return { text, lang: "en" };
}

/** 造一条 disputed、带完工证据与两次打回的 Assignment，返回它的 id。 */
async function seedDisputedAssignment(): Promise<string> {
  const repo = state.repo!;
  await repo.createUser({ id: "requester-1", phone: "+64210000001", role: "requester" });
  await repo.createUser({ id: "worker-1", phone: "+64210000002", role: "worker" });
  const job = await repo.saveJob({
    requesterId: "requester-1",
    title: "Steam-clean lounge carpet",
    description: en("Lounge carpet about 25 m²."),
    price: 22000,
    timeWindow: {
      start: new Date("2026-12-13T20:00:00Z"),
      end: new Date("2026-12-13T22:00:00Z"),
    },
    status: "open",
    publishedAt: new Date("2026-12-06T00:00:00Z"),
  });
  const grabbed = await repo.claimJob(job.id, "worker-1", new Date("2026-12-13T19:00:00Z"));
  const disputed = await repo.transitionAssignment(
    {
      ...grabbed!,
      status: "disputed",
      disputedAt: new Date("2026-12-13T23:00:00Z"),
      evidence: {
        photoRefs: ["redone-1", "redone-2"],
        note: en("Redone as requested."),
        submittedAt: new Date("2026-12-13T22:45:00Z"),
      },
      rejections: [
        {
          reason: en("Part of the job is not finished as described, please redo it."),
          photoRefs: ["reject-1"],
          evidencePhotoRefs: ["first-1", "first-2"],
          rejectedAt: new Date("2026-12-13T21:30:00Z"),
        },
        {
          reason: en("Still not right after the redo."),
          photoRefs: ["reject-2"],
          rejectedAt: new Date("2026-12-13T22:55:00Z"),
        },
      ],
    },
    // 前置条件照 app/routes/operator.disputes.test.ts 的形状。
    {
      status: "grabbed",
      rejections: 0,
      variations: 0,
      variationPending: false,
      disputed: false,
    },
  );
  return disputed!.id;
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
  state.disputeStore = undefined;
  state.chatStore = undefined;
});

describe("/operator/disputes/:assignmentId loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fdisputes%2Fasg-evidence", async () => {
    const { route } = await loadRoute();

    const caught = await catchThrown(() =>
      route.loader(loaderArgs("asg-evidence")),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fdisputes%2Fasg-evidence",
    );
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，未登录也要跳登录页。
  it("未登录用 .data 请求：302 到登录页", async () => {
    const { route } = await loadRoute();

    const caught = await catchThrown(() =>
      route.loader(loaderArgs("asg-evidence", {}, DATA_URL)),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
  });

  it("Worker 登录：403", async () => {
    const { route } = await loadRoute();
    await seedDisputedAssignment();
    const cookie = await loginExisting("worker-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs("asg-evidence", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：同样 403", async () => {
    const { route } = await loadRoute();
    await seedDisputedAssignment();
    const cookie = await loginExisting("requester-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs("asg-evidence", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Worker / Requester 用 .data 请求：同样 403", async () => {
    const { route } = await loadRoute();
    await seedDisputedAssignment();

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await loginExisting(userId);
      const caught = await catchThrown(() =>
        route.loader(loaderArgs("asg-evidence", { Cookie: cookie }, DATA_URL)),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  it("general Operator：放行，下发标题、状态与区块数据", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.lang).toBe("en");
    expect(data.title).toBe("Steam-clean lounge carpet");
    expect(data.status).toBe("disputed");
    expect(data.evidence?.note).toBe("Redone as requested.");
    expect(data.rejections).toHaveLength(2);
  });

  // 验收补（#1211）：loader 的格式化与照片 src 在路由层断言——拼装层
  // 只给 refs，src 前缀、金额、发送人显示名与按语言的日期都在 loader 里。
  it("zh-CN Operator：照片 src 是 /photos/<ref>，金额、发送人名、日期按 zh-CN 格式化", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const repo = state.repo!;
    await repo.createUser({
      id: "operator-zh",
      phone: "+64219941099",
      role: "operator",
      operatorPermission: "general",
      lang: "zh-CN",
    });
    const cookie = await loginExisting("operator-zh");
    const getAssignment = repo.getAssignment.bind(repo);
    const seeded = (await getAssignment(assignmentId))!;
    vi.spyOn(repo, "getAssignment").mockImplementation(async (id) => {
      const assignment = await getAssignment(id);
      return assignment === undefined
        ? assignment
        : {
            ...assignment,
            variations: [
              {
                amount: 2550,
                status: "approved",
                note: en("Extra room"),
                proposedAt: new Date("2026-12-13T21:00:00Z"),
                respondedAt: new Date("2026-12-13T21:10:00Z"),
              },
            ],
          };
    });
    const { InMemoryDisputeStore } = await import("../core/dispute");
    const disputeStore = new InMemoryDisputeStore(repo);
    state.disputeStore = disputeStore;
    await disputeStore.create({
      assignmentId,
      jobId: seeded.jobId,
      raisedBy: "requester-1",
      statement: en("Carpet still wet."),
      photoRefs: ["dispute-1"],
    });
    const { InMemoryChatStore } = await import("../core/chat");
    const chatStore = new InMemoryChatStore();
    state.chatStore = chatStore;
    await chatStore.append({
      assignmentId,
      senderId: "worker-1",
      body: en("I will come back tomorrow."),
      sentAt: new Date("2026-12-13T23:30:00Z"),
    });

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.lang).toBe("zh-CN");
    expect(data.evidence?.photos).toEqual([
      { src: "/photos/redone-1" },
      { src: "/photos/redone-2" },
    ]);
    expect(data.rejections[0].photos).toEqual([{ src: "/photos/reject-1" }]);
    expect(data.rejections[0].evidencePhotos).toEqual([
      { src: "/photos/first-1" },
      { src: "/photos/first-2" },
    ]);
    expect(data.dispute?.photos).toEqual([{ src: "/photos/dispute-1" }]);
    expect(data.dispute?.statement).toBe("Carpet still wet.");
    expect(data.variations[0].amount).toBe("NZ$25.50");
    expect(data.chat[0].sender).toBe("工人 1");
    expect(data.chat[0].sentAt).toMatch(/2026年12月14日/);
  });

  // 裁决状态区块（#1212）：人名经 userNameKey 翻译、时间按 zh-CN 格式化，
  // 没有的确认值下发 null（页面显示「—」），返回值里没有 Date。
  it("zh-CN Operator：Rework 留痕进 ruling，人名按文案键翻译、时间按 zh-CN 格式化", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const repo = state.repo!;
    await repo.createUser({
      id: "operator-zh",
      phone: "+64219941097",
      role: "operator",
      operatorPermission: "general",
      lang: "zh-CN",
    });
    const cookie = await loginExisting("operator-zh");
    // 走真实命令下 Rework（#1211 的夹具同款）：记录写 reworkOrderedBy/At，
    // Assignment 转 rejected——区块照常显示，不受状态影响。
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().orderRework("operator-1", assignmentId);

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.ruling.status).toBe("reworkOrdered");
    expect(data.ruling.submittedBy).toBe("运营 1");
    expect(data.ruling.submittedAt).toMatch(/2026年12月14日/);
    // 还没有确认值，loader 下发 null（「—」由页面补）。
    expect(data.ruling.confirmedBy).toBeNull();
    expect(data.ruling.confirmedAt).toBeNull();
    // loader 返回值不能含 Date：Date 会被序列化成 ISO 串（2026-12-14T…）。
    expect(JSON.stringify(data)).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
  });

  it("finance Operator：同样放行（非资金功能不区分权限，ADR 0006）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.title).toBe("Steam-clean lounge carpet");
  });

  // 权限列脏值：createUser 的 fail-closed 校验造不进，绕过它——建一个
  // 不带权限的 Operator 登录，再让 getUser 返回脏值（模拟库里已有的脏
  // 数据）。本页不传 permission，任何 Operator 都放行（ADR 0006）。
  it.each(
    [
      ["\"Finance\"（大小写不对）", "Finance"],
      ["\" finance \"（带空白）", " finance "],
      ["\"admin\"（非法值）", "admin"],
      ["null（空值）", null],
    ].flatMap(([label, permission]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, permission] as const),
    ),
  )("权限列为 %s 的 Operator 请求 %s：放行", async (_label, url, permission) => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await createOperator("operator-dirty", "+64219941098");
    const repo = state.repo!;
    const getUser = repo.getUser.bind(repo);
    vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
      const user = await getUser(id);
      return user === undefined
        ? user
        : { ...user, operatorPermission: permission as never };
    });

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }, url),
    );

    expect(data.title).toBe("Steam-clean lounge carpet");
  });
});

describe("/operator/disputes/:assignmentId loader：404", () => {
  it("不存在的 Assignment id：404", async () => {
    const { route } = await loadRoute();
    await seedDisputedAssignment();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs("no-such-assignment", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  // 形状非法的 id 与「不存在」同一个 404：NUL 一类的字节进 PG 的
  // chat store 会抛 500（listByAssignment 不校验 id），必须被
  // getAssignment 的 isPlausibleId 挡在前面。用同一份共用用例集。
  it.each(
    [...controlChars, ...slashBackslash, ...emptyAndLong].map(
      ({ label, value }) => [label, value] as const,
    ),
  )("非法 assignmentId（%s）：404 不是 500", async (_label, value) => {
    const { route } = await loadRoute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs(value, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });
});
