// /assignments/:assignmentId/chat 的 loader / action 契约（#105）：未登录
// 302 到 /login；非当事人（worker-2）页面与 .data 请求都 403；当事人
// （Requester / Worker）能收发（发送成功 302 回本页，双方都能在列表看到
// 两条）；Operator finance / general（未设权限）都能看（canSend=false）
// 但 POST 403；accepted 后 canSend=false、只读提示、POST 409；No-show
// 误判成立（#2731）后提示换成「工人已不在这张单上」，裁定维持或未裁定
// 仍是 No-show 文案，两种裁定下发送都仍 409；跨站 POST
// 403 且不写库；正文空 / 只有空白 / 超长 / 非字符串（File、缺字段）400
// 且不写库；正文含 <script> 时渲染结果是转义后的文本（React 默认转义，
// 不用 dangerouslySetInnerHTML）；返回详情的链接（#1528）按角色下发，
// Operator 为 null、页面不渲染；角色无效的已登录账号（#3893）只拿到
// lang 与 invalidRole，这个短路排在可见性判定之后、其余读取与翻译之前
//（位置由读库 / 翻译次数锁住，#3922），这类账号 POST 403 不写库。
// mock 夹具见 app/test/worker-routes.ts；chat.server 在本文件里单独 mock
// （内存 ChatStore + FakeNotifier 组 createChat，与生产同构）——store 放
// vi.hoisted 的共享对象里，同一用例内 loader / action 共用一个单例，每轮
// beforeEach 重置。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";

import type { Marketplace } from "../core/marketplace";
import type { InMemoryChatStore } from "../core/chat";
import { RecordingTranslator } from "../core/fakes/translation";
import { preconditionOf } from "../core/marketplace/shared";
import type { Assignment, UserRole } from "../core/ports";
import type { Route } from "./+types/assignments.$assignmentId.chat";
import { allMaliciousStrings, emptyAndLong } from "../test/malicious-inputs";
import { checkInOpensAt } from "../core/check-in-rejected";
import {
  buttonTagsByName,
  formTags,
  headingTagsByName,
  linkHrefsByName,
  unescapeEntities,
} from "../test/markup";
import {
  catchThrown,
  resetWorkerRouteState,
  seedOpenJob,
  seedWorkerRouteUsers,
  snapshotOfPreset,
  workerRouteRepositoryModule,
  workerRouteMarketplaceModule,
  workerRouteState,
  workerRouteTranslationModule,
} from "../test/worker-routes";
// lang.server 要排在 worker-routes 之后（同 worker.assignments.$assignmentId
// 等文件）：它经 session.server 牵出被 mock 的服务端模块，放前面会在
// worker-routes 初始化前触发 vi.mock 工厂（TDZ 报错）。
import { t, type Lang } from "../i18n";
import { serializeLangCookie } from "../i18n/lang.server";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

// mock 的 getServerChat 单例要挂的 ChatStore：vi.hoisted 提到 vi.mock 之前，
// 工厂（惰性执行）与本文件 beforeEach 都能引用同一个对象。
const mockChatStore = vi.hoisted(
  (): {
    store: InMemoryChatStore | undefined;
  } => ({ store: undefined }),
);

// createChat / fakes 在工厂里动态导入：工厂与路由的 commands 拿同一代
// 模块，命令层 instanceof ChatAccessError 才认得 createChat 抛出的错
// （本文件不 vi.resetModules，原因见下方 loadChatModule 上的注释）。
vi.mock("../core/chat.server", async () => {
  const { createChat, InMemoryChatStore } = await import("../core/chat");
  const { FakeClock, FakeNotifier } = await import("../core/fakes");
  return {
    // 与生产同构：懒加载单例、repo / clock 与 marketplace 共享同一轮夹具；
    // 单例落在 mockChatStore 上，跨 resetModules 存活、每轮 beforeEach
    // 重置（store 实例跨代复用没有 instanceof 判定，结构一致即可）。
    getServerChat: () => {
      mockChatStore.store ??= new InMemoryChatStore();
      return createChat({
        clock: workerRouteState.clock ?? new FakeClock(new Date()),
        repo: workerRouteState.repo!,
        store: mockChatStore.store,
        notifier: new FakeNotifier(),
      });
    },
  };
});

// 内容翻译（#806）：mock 工厂与 translator / cache 的共享状态都在
// worker-routes 夹具里（resetWorkerRouteState 默认 RecordingTranslator，
// 同一轮内多次 loader 调用共用同一份缓存，「同一条消息打开两次只翻
// 一次」的验收靠它）。
vi.mock("../translate/translator.server", () => workerRouteTranslationModule());

beforeEach(() => {
  resetWorkerRouteState();
  mockChatStore.store = undefined;
});

// 本文件不 vi.resetModules（与 worker.assignments.$assignmentId.test.ts 不同）：
// 路由的 commands 与这里 mock 的 getServerChat 必须是同一代模块，命令层
// 的 instanceof ChatAccessError 才认得 createChat 抛出的错——resetModules
// 会换 class 身份（同 app/core/rating.ts 用 isRatingRejectedError 而不是
// instanceof 的原因）。夹具状态都挂在 workerRouteState / mockChatStore 上，
// beforeEach 重置即可，模块本身无跨用例状态。
async function loadChatModule() {
  const route = await import("./assignments.$assignmentId.chat");
  const { commitLogin } = await import("../auth/session.server");
  return {
    loader: route.loader,
    action: route.action,
    Page: route.default,
    commitLogin,
  };
}

let loaded: Awaited<ReturnType<typeof loadChatModule>> | undefined;

async function loadChat() {
  loaded ??= await loadChatModule();
  return loaded;
}

function chatLoaderArgs(
  assignmentId: string,
  headers: Record<string, string> = {},
  suffix = "",
): Route.LoaderArgs {
  return {
    request: new Request(`http://x/assignments/${assignmentId}/chat${suffix}`, {
      headers,
    }),
    params: { assignmentId },
    context: {},
  } as Route.LoaderArgs;
}

/** action 的 args：POST 到聊天页自身，Origin 默认同站（跨站用例另传）。 */
function chatActionArgs(
  assignmentId: string,
  body: URLSearchParams | FormData,
  headers: Record<string, string> = {},
): Route.ActionArgs {
  return {
    request: new Request(`http://x/assignments/${assignmentId}/chat`, {
      method: "post",
      headers: { Origin: "http://x", ...headers },
      body,
    }),
    params: { assignmentId },
    context: {},
  } as Route.ActionArgs;
}

/** worker-1 已抢走的单（直接走 repo.claimJob）：返回 {job, assignment}。 */
async function seedGrabbedAssignment() {
  const job = await seedOpenJob(
    workerRouteState.repo!,
    snapshotOfPreset("moving"),
  );
  const assignment = await workerRouteState.repo!.claimJob(
    job.id,
    "worker-1",
    new Date("2027-01-10T09:00:00Z"),
  );
  expect(assignment).toBeDefined();
  return { job, assignment: assignment! };
}

/** 把 grabbed 的单推进到 accepted（每步都在 FakeClock 的同一时刻，
 * 参数沿用 worker.assignments.$assignmentId.test.ts 的已验证组合）。 */
async function advanceToAccepted(
  marketplace: Marketplace,
  assignmentId: string,
  acceptedBy = "requester-1",
): Promise<void> {
  // 签到 / 完工照片带拍摄时间（#666）：seedGrabbedAssignment 的
  // grabbedAt 是 09:00Z 而时钟停在 08:00Z，签到 / 提交前拨到该 Job 的
  // 开放签到时刻（#1617：为 #1618 的「最早提前 1 小时签到」打前站）才
  // 在核对窗口内；accept 前拨回 08:00Z，聊天时间戳断言不受影响。
  const assignment = await workerRouteState.repo!.getAssignment(assignmentId);
  const job = await workerRouteState.repo!.getJob(assignment!.jobId);
  workerRouteState.clock!.set(checkInOpensAt(job!.timeWindow));
  await marketplace.checkIn("worker-1", assignmentId, {
    beforePhotos: [{
      data: new Uint8Array([1]),
      capturedAt: workerRouteState.clock!.now(),
    }],
  });
  await marketplace.submitCompletionEvidence("worker-1", assignmentId, {
    photos: [{
      data: new Uint8Array([1]),
      capturedAt: workerRouteState.clock!.now(),
    }, {
      data: new Uint8Array([2]),
      capturedAt: workerRouteState.clock!.now(),
    }],
    note: { text: "All done.", lang: "en" },
  });
  workerRouteState.clock!.set(new Date("2027-01-10T08:00:00Z"));
  await marketplace.accept(acceptedBy, assignmentId);
}

/** operator-2（普通运营、未设权限）：seedWorkerRouteUsers 只建 operator-1
 * （finance），本页两档权限都要测，general 的在用例里自己建。 */
async function seedGeneralOperator(): Promise<void> {
  await workerRouteState.repo!.createUser({
    id: "operator-2",
    phone: "+64210000005",
    role: "operator",
  });
}

/** 当事人（requester-1）视角的消息条数：action 失败路径「不写库」都经它
 * 断言（用户已由用例种好，这里不再重复种——重复 createUser 会撞手机号）。 */
async function messageCount(assignmentId: string): Promise<number> {
  const { loader, commitLogin } = await loadChat();
  const cookie = await commitLogin(new Request("http://x/"), "requester-1");
  const result = (await loader(
    chatLoaderArgs(assignmentId, { Cookie: cookie }),
  )) as { messages: unknown[] };
  return result.messages.length;
}

describe("/assignments/:assignmentId/chat loader：门禁与可见性", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { loader } = await loadChat();

    const caught = await catchThrown(() => loader(chatLoaderArgs("a-1")));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/assignments/a-1/chat"),
    );
  });

  it("非当事 Worker（worker-2）：页面请求 403，.data 请求同样 403", async () => {
    const { loader, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    for (const suffix of ["", ".data"]) {
      const caught = await catchThrown(() =>
        loader(chatLoaderArgs(assignment.id, { Cookie: cookie }, suffix)),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  it("不存在的 Assignment：同样 403（不暴露 id 是否存在）", async () => {
    const { loader, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      loader(chatLoaderArgs("no-such-assignment", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("当事 Worker：空列表、canSend=true、readOnly=false", async () => {
    const { loader, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { messages: unknown[]; canSend: boolean; readOnly: boolean };

    expect(result.messages).toEqual([]);
    expect(result.canSend).toBe(true);
    expect(result.readOnly).toBe(false);
  });

  it("Operator finance 与 general（未设权限）都能看：canSend=false", async () => {
    const { loader, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedGeneralOperator();
    const { assignment } = await seedGrabbedAssignment();

    for (const userId of ["operator-1", "operator-2"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const result = (await loader(
        chatLoaderArgs(assignment.id, { Cookie: cookie }),
      )) as {
        canSend: boolean;
        readOnly: boolean;
        role: string;
        isFinance: boolean;
      };
      expect(result.role).toBe("operator");
      expect(result.canSend).toBe(false);
      expect(result.readOnly).toBe(false);
      expect(result.isFinance).toBe(userId === "operator-1");
    }
  });

  // 外壳名字只发给 Operator 本人（#1536 3/3，ADR 0013）：其余角色外壳
  // 不是 Operator 的，operatorName 为 null，不把名字下发给别人。
  it("Operator 有 displayName：operatorName 下发本人显示名", async () => {
    const { loader, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    await workerRouteState.repo!.updateUserDisplayName(
      "operator-1",
      "Ops Alice",
    );
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const result = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { operatorName: string | null };

    expect(result.operatorName).toBe("Ops Alice");
  });

  it("Operator 非种子账号没有显示名：operatorName 下发 id 本身，不是 Unknown user", async () => {
    const { loader, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "operator-zzz",
      phone: "+64210000009",
      role: "operator",
    });
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "operator-zzz");

    const result = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { operatorName: string | null };

    expect(result.operatorName).toBe("operator-zzz");
  });

  it("当事人（Worker / Requester）：operatorName 为 null，名字不下发", async () => {
    const { loader, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const result = (await loader(
        chatLoaderArgs(assignment.id, { Cookie: cookie }),
      )) as { operatorName: string | null };
      expect(result.operatorName).toBeNull();
    }
  });
});

describe("/assignments/:assignmentId/chat：双方收发与只读", () => {
  it("Worker 发送：302 回本页；Requester 打开能看到、角色标签正确", async () => {
    const { loader, action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const workerCookie = await commitLogin(
      new Request("http://x/"),
      "worker-1",
    );

    const result = await action(
      chatActionArgs(assignment.id, new URLSearchParams({ body: "hello" }), {
        Cookie: workerCookie,
      }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `/assignments/${assignment.id}/chat`,
    );

    const requesterCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );
    const view = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: requesterCookie }),
    )) as {
      messages: Array<{ text: string; mine: boolean; senderRole: string }>;
    };
    expect(view.messages).toHaveLength(1);
    expect(view.messages[0]).toMatchObject({
      text: "hello",
      mine: false,
      senderRole: "worker",
    });
  });

  it("Requester 回复：两条消息按序可见，mine 标记随查看者变", async () => {
    const { loader, action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const workerCookie = await commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    await action(
      chatActionArgs(assignment.id, new URLSearchParams({ body: "hello" }), {
        Cookie: workerCookie,
      }),
    );
    const requesterCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );
    await action(
      chatActionArgs(assignment.id, new URLSearchParams({ body: "hi" }), {
        Cookie: requesterCookie,
      }),
    );

    const view = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: requesterCookie }),
    )) as {
      messages: Array<{ text: string; mine: boolean; senderRole: string }>;
    };

    expect(view.messages.map((m) => m.text)).toEqual(["hello", "hi"]);
    expect(view.messages.map((m) => m.senderRole)).toEqual([
      "worker",
      "requester",
    ]);
    expect(view.messages.map((m) => m.mine)).toEqual([false, true]);
  });

  it("accepted：canSend=false、readOnly=true，历史消息仍可见", async () => {
    const { loader, action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const workerCookie = await commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    await action(
      chatActionArgs(assignment.id, new URLSearchParams({ body: "hello" }), {
        Cookie: workerCookie,
      }),
    );
    const { getServerMarketplace } = await import("../core/marketplace.server");
    await advanceToAccepted(getServerMarketplace(), assignment.id);
    const accepted = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(accepted?.status).toBe("accepted");

    const result = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: workerCookie }),
    )) as {
      messages: Array<{ text: string }>;
      canSend: boolean;
      readOnly: boolean;
    };

    expect(result.messages.map((m) => m.text)).toEqual(["hello"]);
    expect(result.canSend).toBe(false);
    expect(result.readOnly).toBe(true);
  });

  it("accepted 后 POST：409，不写库", async () => {
    const { action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const { getServerMarketplace } = await import("../core/marketplace.server");
    await advanceToAccepted(getServerMarketplace(), assignment.id);
    const workerCookie = await commitLogin(
      new Request("http://x/"),
      "worker-1",
    );

    const result = await action(
      chatActionArgs(assignment.id, new URLSearchParams({ body: "late" }), {
        Cookie: workerCookie,
      }),
    );

    expect((result as { init: ResponseInit }).init.status).toBe(409);
    expect(await messageCount(assignment.id)).toBe(0);
  });
});

// No-show 或 Job 已取消后聊天只读（#2685，修订 #27 口径）：双方 POST 都
// 409 且不写库；loader 下发 readOnly + readOnlyReason，历史消息仍可见；
// 页面不渲染发送表单、按原因显示只读提示。No-show 种子照
// worker.assignments.$assignmentId.test.ts 的 seedNoShow（直接条件更新，
// 不跑 noShowRule）；取消走 marketplace.cancelJob（Grab 后取消：Assignment
// 转 withdrawn、Job 转 cancelled）。
describe("/assignments/:assignmentId/chat：No-show 或 Job 已取消后只读（#2685）", () => {
  /** 把一张已抢的单直接推到 withdrawn + noShowAt（判定时刻 12 Jan 2027,
   * 9:30 am NZDT，写法同 worker.assignments.$assignmentId.test.ts 的
   * seedNoShow）。先经 action 发一条消息，只读后用它断言历史可见。 */
  async function seedNoShowAssignment(): Promise<string> {
    const { action, commitLogin } = await loadChat();
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    await action(
      chatActionArgs(assignment.id, new URLSearchParams({ body: "hello" }), {
        Cookie: cookie,
      }),
    );
    await workerRouteState.repo!.transitionAssignment(
      { ...assignment, status: "withdrawn", noShowAt: new Date("2027-01-11T20:30:00Z") },
      preconditionOf("grabbed", assignment),
    );
    const judged = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(judged).toMatchObject({ status: "withdrawn" });
    expect(judged?.noShowAt).toBeDefined();
    return assignment.id;
  }

  /** Grab 后取消（#19）：marketplace.cancelJob 把 Assignment 转 withdrawn
   * （无 noShowAt）、Job 转 cancelled。同样先发一条历史消息。 */
  async function seedCancelledAssignment(): Promise<string> {
    const { action, commitLogin } = await loadChat();
    const { job, assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    await action(
      chatActionArgs(assignment.id, new URLSearchParams({ body: "hello" }), {
        Cookie: cookie,
      }),
    );
    const { getServerMarketplace } = await import("../core/marketplace.server");
    await getServerMarketplace().cancelJob("requester-1", job.id);
    const cancelled = await workerRouteState.repo!.getJob(job.id);
    expect(cancelled?.status).toBe("cancelled");
    const judged = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(judged).toMatchObject({ status: "withdrawn" });
    expect(judged?.noShowAt).toBeUndefined();
    return assignment.id;
  }

  /** #2731：对已判 No-show 的单走真实的申诉 / 裁定门面（mock 的
   * getServerDisputes 与 marketplace 共用同一个 Dispute store），把裁定
   * 写成 noShowOverturned（误判成立）或 noShowUpheld（维持）。 */
  async function seedNoShowAppealVerdict(
    assignmentId: string,
    verdict: "noShowOverturned" | "noShowUpheld",
  ): Promise<void> {
    const { getServerDisputes } = await import("../core/marketplace.server");
    const disputes = getServerDisputes();
    await disputes.openNoShowAppeal("worker-1", assignmentId, {
      text: "I did check in, the app showed an error.",
      lang: "en",
    });
    await disputes.resolveNoShowAppeal("operator-1", assignmentId, verdict);
  }

  it.each([
    { label: "No-show", seed: seedNoShowAssignment, reason: "noShow" },
    { label: "Job 已取消", seed: seedCancelledAssignment, reason: "jobCancelled" },
  ])("$label：双方 POST 都 409 不写库，loader 只读、原因 $reason、历史可见", async ({ seed, reason }) => {
    const { loader, action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignmentId = await seed();
    const workerCookie = await commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    const requesterCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const workerResult = await action(
      chatActionArgs(assignmentId, new URLSearchParams({ body: "late" }), {
        Cookie: workerCookie,
      }),
    );
    const requesterResult = await action(
      chatActionArgs(assignmentId, new URLSearchParams({ body: "还在吗" }), {
        Cookie: requesterCookie,
      }),
    );

    expect((workerResult as { init: ResponseInit }).init.status).toBe(409);
    expect((requesterResult as { init: ResponseInit }).init.status).toBe(409);
    // 拒发不写库：只剩判定前发的那一条
    expect(await messageCount(assignmentId)).toBe(1);

    for (const cookie of [workerCookie, requesterCookie]) {
      const view = (await loader(
        chatLoaderArgs(assignmentId, { Cookie: cookie }),
      )) as {
        canSend: boolean;
        readOnly: boolean;
        readOnlyReason: string;
        noShowOverturned: boolean;
        messages: Array<{ text: string }>;
      };
      expect(view.readOnly).toBe(true);
      expect(view.readOnlyReason).toBe(reason);
      // 没有申诉记录（未裁定）：误判成立标记为 false（#2731）。
      expect(view.noShowOverturned).toBe(false);
      expect(view.canSend).toBe(false);
      expect(view.messages.map((m) => m.text)).toEqual(["hello"]);
    }
  });

  it.each([
    { label: "No-show", reason: "noShow", hint: "这张工单已被判定 No-show，聊天只读。" },
    { label: "Job 已取消", reason: "jobCancelled", hint: "这张工单已取消，聊天只读。" },
    { label: "accepted", reason: "accepted", hint: "这张工单已验收，聊天只读。" },
  ] as const)("$label（zh-CN）：显示对应原因提示，不渲染发送表单，历史消息仍显示", async ({ reason, hint }) => {
    const { Page } = await loadChat();

    const markup = renderChatPage(Page, {
      lang: "zh-CN",
      role: "worker",
      canSend: false,
      readOnly: true,
      readOnlyReason: reason,
      messages: [{ id: "m-1", text: "判定前的消息", mine: false }],
    });

    // 历史消息先断言存在，「没有发送表单」的否定断言才不是空过。
    expect(markup).toContain("判定前的消息");
    expect(markup).toContain(hint);
    expect(buttonTagsByName(markup, "发送")).toEqual([]);
    expect(formTags(markup)).toEqual([]);
  });

  it("误判成立（裁定 noShowOverturned）：聊天仍只读、双方发送仍 409，loader 下发误判成立标记", async () => {
    const { loader, action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignmentId = await seedNoShowAssignment();
    await seedNoShowAppealVerdict(assignmentId, "noShowOverturned");
    const workerCookie = await commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    const requesterCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    // 发送仍被拒：误判成立不改只读口径（#2685 不变），双方 POST 都 409。
    const workerPost = await action(
      chatActionArgs(assignmentId, new URLSearchParams({ body: "还在吗" }), {
        Cookie: workerCookie,
      }),
    );
    const requesterPost = await action(
      chatActionArgs(assignmentId, new URLSearchParams({ body: "hello" }), {
        Cookie: requesterCookie,
      }),
    );
    expect((workerPost as { init: ResponseInit }).init.status).toBe(409);
    expect((requesterPost as { init: ResponseInit }).init.status).toBe(409);
    expect(await messageCount(assignmentId)).toBe(1);

    for (const cookie of [workerCookie, requesterCookie]) {
      const view = (await loader(
        chatLoaderArgs(assignmentId, { Cookie: cookie }),
      )) as {
        canSend: boolean;
        readOnly: boolean;
        readOnlyReason: string;
        noShowOverturned: boolean;
      };
      expect(view.readOnly).toBe(true);
      expect(view.readOnlyReason).toBe("noShow");
      expect(view.noShowOverturned).toBe(true);
      expect(view.canSend).toBe(false);
    }
  });

  it("裁定维持（noShowUpheld）：仍是 No-show 只读，误判成立标记为 false", async () => {
    const { loader, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignmentId = await seedNoShowAssignment();
    await seedNoShowAppealVerdict(assignmentId, "noShowUpheld");
    const workerCookie = await commitLogin(
      new Request("http://x/"),
      "worker-1",
    );

    const view = (await loader(
      chatLoaderArgs(assignmentId, { Cookie: workerCookie }),
    )) as {
      canSend: boolean;
      readOnly: boolean;
      readOnlyReason: string;
      noShowOverturned: boolean;
    };
    expect(view.readOnly).toBe(true);
    expect(view.readOnlyReason).toBe("noShow");
    expect(view.noShowOverturned).toBe(false);
    expect(view.canSend).toBe(false);
  });

  it("误判成立（zh-CN）：提示是「工人已不在这张单上，聊天只读。」（按元素断言），不渲染发送表单", async () => {
    const { Page } = await loadChat();

    const markup = renderChatPage(Page, {
      lang: "zh-CN",
      role: "worker",
      canSend: false,
      readOnly: true,
      readOnlyReason: "noShow",
      noShowOverturned: true,
      messages: [{ id: "m-1", text: "判定前的消息", mine: false }],
    });

    // 历史消息先断言存在，否定断言才不是空过。
    expect(markup).toContain("判定前的消息");
    expect(readOnlyHintTexts(markup)).toEqual([
      "工人已不在这张单上，聊天只读。",
    ]);
    expect(buttonTagsByName(markup, "发送")).toEqual([]);
    expect(formTags(markup)).toEqual([]);
  });

  it("误判成立（en）：提示是新的英文文案（按元素断言）", async () => {
    const { Page } = await loadChat();

    const markup = renderChatPage(Page, {
      lang: "en",
      role: "worker",
      canSend: false,
      readOnly: true,
      readOnlyReason: "noShow",
      noShowOverturned: true,
      messages: [{ id: "m-1", text: "pre-verdict message", mine: false }],
    });

    expect(markup).toContain("pre-verdict message");
    expect(readOnlyHintTexts(markup)).toEqual([
      "The worker is no longer on this assignment. The chat is read-only.",
    ]);
    expect(formTags(markup)).toEqual([]);
  });

  it("裁定维持：仍是原来的 No-show 文案（按元素断言）", async () => {
    const { Page } = await loadChat();

    const markup = renderChatPage(Page, {
      lang: "zh-CN",
      role: "worker",
      canSend: false,
      readOnly: true,
      readOnlyReason: "noShow",
      noShowOverturned: false,
      messages: [{ id: "m-1", text: "判定前的消息", mine: false }],
    });

    expect(readOnlyHintTexts(markup)).toEqual([
      "这张工单已被判定 No-show，聊天只读。",
    ]);
  });

  it("canSend=true（positive control）：渲染发送表单，上述否定断言能红", async () => {
    const { Page } = await loadChat();

    const markup = renderChatPage(Page, {
      lang: "zh-CN",
      role: "worker",
      canSend: true,
      readOnly: false,
      messages: [{ id: "m-1", text: "hello", mine: false }],
    });

    expect(formTags(markup)).toHaveLength(1);
    expect(buttonTagsByName(markup, "发送")).toHaveLength(1);
  });

  it("409 冲突后 revalidate（conflict + readOnly）：只显示一条原因提示", async () => {
    // actionData 的 conflict 与重读后的 loaderData 同时渲染：冲突提示只在
    // 还没重读（readOnly=false）时显示，重读后只剩原因提示。
    const { Page } = await loadChat();
    const Stub = createRoutesStub([
      {
        id: "page",
        path: "/assignments/:assignmentId/chat",
        Component: Page,
      },
    ]);
    const markup = renderToStaticMarkup(
      createElement(Stub, {
        initialEntries: ["/assignments/a-1/chat"],
        hydrationData: {
          loaderData: {
            page: {
              lang: "zh-CN" as const,
              role: "worker" as const,
              operatorName: null,
              isFinance: false,
              canSend: false,
              readOnly: true,
              readOnlyReason: "noShow" as const,
              backHref: null,
              messages: [],
            },
          },
          actionData: { page: { conflict: true } },
        },
      }),
    );

    expect(markup).toContain("这张工单已被判定 No-show，聊天只读。");
    expect(markup.match(/聊天只读/g)).toHaveLength(1);
  });

  it("发送框缺省（canSend=false）：textarea 不渲染（positive control 补充）", async () => {
    const { Page } = await loadChat();

    const readable = renderChatPage(Page, {
      lang: "en",
      role: "worker",
      canSend: true,
      readOnly: false,
      messages: [],
    });
    // Textarea 组件渲染 <textarea>（不是 <input>），正例先锁住。
    expect(readable).toContain("<textarea");

    const readOnly = renderChatPage(Page, {
      lang: "en",
      role: "worker",
      canSend: false,
      readOnly: true,
      readOnlyReason: "jobCancelled",
      messages: [],
    });
    expect(readOnly).not.toContain("<textarea");
    expect(readOnly).toContain(
      "This job has been cancelled. The chat is read-only.",
    );
  });
});

describe("/assignments/:assignmentId/chat：消息译文（#806）", () => {
  /** 种好一条 worker-1 发的英文消息（夹具用户没有 lang，写入时按内容
   * 识别，"hello" 是拉丁字母识别成 en），返回 assignment。 */
  async function seedEnglishMessage() {
    return seedWorkerMessage("hello");
  }

  /** 种好一条 worker-1 发的中文消息（worker-1 没有 lang 偏好、界面是
   * 英文）：写入语言按内容识别成 zh-CN（EXE-010）。 */
  async function seedChineseMessage() {
    return seedWorkerMessage("明天上午到");
  }

  /** worker-1 用界面默认语言（夹具用户没有 lang 偏好）发一条消息。 */
  async function seedWorkerMessage(body: string) {
    const { action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const workerCookie = await commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    const result = await action(
      chatActionArgs(assignment.id, new URLSearchParams({ body }), {
        Cookie: workerCookie,
      }),
    );
    expect((result as Response).status).toBe(302);
    return assignment;
  }

  it("阅读者语言与原文不同：消息带译文，Translator 收到正文和目标语言", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin } = await loadChat();
    const assignment = await seedEnglishMessage();
    // 阅读者（requester-1）切到 zh-CN：用户偏好优先于 cookie，消息原文 en。
    await workerRouteState.repo!.updateUserLang("requester-1", "zh-CN");
    const requesterCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const view = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: requesterCookie }),
    )) as {
      messages: Array<{ text: string; translated?: string }>;
    };

    expect(view.messages[0].text).toBe("hello");
    expect(view.messages[0].translated).toBe("[zh-CN] hello");
    expect(translator.calls).toEqual([{ text: "hello", toLang: "zh-CN" }]);
  });

  it("阅读者语言与原文相同：translated 是 undefined，不调用 Translator", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin } = await loadChat();
    const assignment = await seedEnglishMessage();
    // requester-1 没设 lang，默认 en，与消息原文同语言。
    const requesterCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const view = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: requesterCookie }),
    )) as {
      messages: Array<{ text: string; translated?: string }>;
    };

    expect(view.messages[0].text).toBe("hello");
    expect(view.messages[0].translated).toBeUndefined();
    expect(translator.calls).toHaveLength(0);
  });

  it("英文界面发出的中文消息按内容存成中文：中文界面查看不挂译文、不调 Translator（EXE-010）", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin } = await loadChat();
    const assignment = await seedChineseMessage();
    // 存库语言按内容识别：worker-1 没有 lang 偏好（英文界面），消息是
    // 中文，存成 zh-CN 而不是发送者的界面语言 en。
    const stored = await mockChatStore.store!.listByAssignment(assignment.id);
    expect(stored).toHaveLength(1);
    expect(stored[0].body).toEqual({ text: "明天上午到", lang: "zh-CN" });
    // 阅读者（requester-1）切到 zh-CN：与消息原文同语言，不送翻、不挂
    // 机翻标签（TranslatedText 只在有译文时挂标签）。
    await workerRouteState.repo!.updateUserLang("requester-1", "zh-CN");
    const requesterCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const view = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: requesterCookie }),
    )) as {
      messages: Array<{ text: string; translated?: string }>;
    };

    expect(view.messages[0].text).toBe("明天上午到");
    expect(view.messages[0].translated).toBeUndefined();
    expect(translator.calls).toHaveLength(0);
  });

  it("Translator 抛错：loader 照常返回（页面 200），消息只显示原文", async () => {
    // 翻译失败时 createContentTranslator 记 console.error（#1361）：静音，
    // 结尾断言次数和文案。
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    workerRouteState.translation.translator = {
      translate: async () => {
        throw new Error("boom");
      },
    };
    const { loader, commitLogin } = await loadChat();
    const assignment = await seedEnglishMessage();
    await workerRouteState.repo!.updateUserLang("requester-1", "zh-CN");
    const requesterCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    // translateContent 把翻译失败收口成 undefined，loader 不往外抛。
    const view = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: requesterCookie }),
    )) as {
      messages: Array<{ text: string; translated?: string }>;
    };

    expect(view.messages[0].text).toBe("hello");
    expect(view.messages[0].translated).toBeUndefined();
    // 一次翻译失败恰好记一行 console.error，文案固定、不带消息正文
    //（#1361）。
    expect(error.mock.calls).toEqual([["内容翻译失败，显示原文（Error）"]]);
    error.mockRestore();
  });

  it("同一条消息同一阅读语言打开两次：Translator 只调 1 次（缓存命中）", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin } = await loadChat();
    const assignment = await seedEnglishMessage();
    await workerRouteState.repo!.updateUserLang("requester-1", "zh-CN");
    const requesterCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const first = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: requesterCookie }),
    )) as {
      messages: Array<{ translated?: string }>;
    };
    const second = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: requesterCookie }),
    )) as {
      messages: Array<{ translated?: string }>;
    };

    expect(translator.calls).toHaveLength(1);
    expect(first.messages[0].translated).toBe("[zh-CN] hello");
    expect(second.messages[0].translated).toBe("[zh-CN] hello");
  });
});

/** Organization 名下的单（#106）：admin「org-admin」建 Acme Ltd，「org-m1」是
 * member 且作为 publishedBy 发布；「org-x」是不属于该 Organization 的
 * requester。worker-1 抢单。返回 {assignment}。 */
async function seedOrgGrabbedAssignment() {
  const repo = workerRouteState.repo!;
  for (const [id, phone] of [
    ["org-admin", "+64210000020"],
    ["org-m1", "+64210000021"],
    ["org-x", "+64210000022"],
  ] as const) {
    await repo.createUser({ id, phone, role: "requester" });
  }
  const org = await repo.createOrganizationWithAdmin(
    {
      name: "Acme Ltd",
      nzbn: "9429041234567",
      createdAt: new Date("2027-01-01T00:00:00Z"),
    },
    "org-admin",
  );
  await repo.addOrganizationMember({
    orgId: org.id,
    userId: "org-m1",
    role: "member",
  });
  const job = await seedOpenJob(repo);
  await repo.updateJob({ ...job, requesterId: org.id, publishedBy: "org-m1" });
  const assignment = await repo.claimJob(
    job.id,
    "worker-1",
    new Date("2027-01-10T09:00:00Z"),
  );
  expect(assignment).toBeDefined();
  return { assignment: assignment!, org };
}

describe("/assignments/:assignmentId/chat：Organization 的 Member（#106）", () => {
  it("发布人与非发布人 admin 都能看能发（canSend=true），Worker 看到的标签是 requester", async () => {
    const { loader, action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedOrgGrabbedAssignment();

    for (const userId of ["org-m1", "org-admin"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const view = (await loader(
        chatLoaderArgs(assignment.id, { Cookie: cookie }),
      )) as {
        canSend: boolean;
        readOnly: boolean;
      };
      expect(view.canSend).toBe(true);
      expect(view.readOnly).toBe(false);
      const sent = await action(
        chatActionArgs(
          assignment.id,
          new URLSearchParams({ body: `from ${userId}` }),
          {
            Cookie: cookie,
          },
        ),
      );
      expect((sent as Response).status).toBe(302);
    }

    const workerCookie = await commitLogin(
      new Request("http://x/"),
      "worker-1",
    );
    const workerView = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: workerCookie }),
    )) as {
      messages: Array<{ text: string; senderRole: string; mine: boolean }>;
    };
    expect(workerView.messages).toEqual([
      expect.objectContaining({
        text: "from org-m1",
        senderRole: "requester",
        mine: false,
      }),
      expect.objectContaining({
        text: "from org-admin",
        senderRole: "requester",
        mine: false,
      }),
    ]);

    // Worker 回一条：Member 那边标签是 worker、自己发的 mine=true。
    await action(
      chatActionArgs(assignment.id, new URLSearchParams({ body: "reply" }), {
        Cookie: workerCookie,
      }),
    );
    const adminCookie = await commitLogin(
      new Request("http://x/"),
      "org-admin",
    );
    const adminView = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: adminCookie }),
    )) as {
      messages: Array<{ text: string; senderRole: string; mine: boolean }>;
    };
    expect(
      adminView.messages.map((m) => [m.text, m.senderRole, m.mine]),
    ).toEqual([
      ["from org-m1", "requester", false],
      ["from org-admin", "requester", true],
      ["reply", "worker", false],
    ]);
  });

  it("accepted 后 Member：canSend=false、readOnly=true，POST 409 内联（不抛错误页）", async () => {
    const { loader, action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, org } = await seedOrgGrabbedAssignment();
    const { getServerMarketplace } = await import("../core/marketplace.server");
    // 核心 accept 比的是 Assignment 上的 requesterId（Organization 名下即 orgId）。
    await advanceToAccepted(getServerMarketplace(), assignment.id, org.id);
    const cookie = await commitLogin(new Request("http://x/"), "org-admin");

    const view = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { canSend: boolean; readOnly: boolean };
    expect(view.canSend).toBe(false);
    expect(view.readOnly).toBe(true);

    const result = await action(
      chatActionArgs(assignment.id, new URLSearchParams({ body: "late" }), {
        Cookie: cookie,
      }),
    );
    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect((result as { data?: unknown }).data).toEqual({ conflict: true });
  });

  it("不属于该 Organization 的 requester：loader 与 POST 都 403，不写库", async () => {
    const { loader, action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedOrgGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "org-x");

    const caught = await catchThrown(() =>
      loader(chatLoaderArgs(assignment.id, { Cookie: cookie })),
    );
    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    const posted = await catchThrown(() =>
      action(
        chatActionArgs(assignment.id, new URLSearchParams({ body: "x" }), {
          Cookie: cookie,
        }),
      ),
    );
    expect((posted as { init?: ResponseInit }).init?.status).toBe(403);

    const memberCookie = await commitLogin(new Request("http://x/"), "org-m1");
    const view = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: memberCookie }),
    )) as { messages: unknown[] };
    expect(view.messages).toEqual([]);
  });
});

// 返回详情的链接（#1528 聊天入口 1/3）：loader 按角色下发 backHref——当事
// Worker 回 Worker 的 Assignment 详情，Requester（含组织单的 Member / admin）
// 回 Requester 的 Job 详情，Operator 为 null。
describe("/assignments/:assignmentId/chat loader：返回详情的链接（#1528）", () => {
  it("当事 Worker：backHref 指向 Worker 的 Assignment 详情页", async () => {
    const { loader, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { backHref: unknown };

    expect(result.backHref).toBe(`/worker/assignments/${assignment.id}`);
  });

  it("当事 Requester：backHref 指向这张 Job 的 Requester 详情页", async () => {
    const { loader, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await loader(
      chatLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { backHref: unknown };

    expect(result.backHref).toBe(`/requester/jobs/${job.id}`);
  });

  it("组织单的 Member 与 admin：backHref 同样指向该 Job 的 Requester 详情页", async () => {
    const { loader, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, org } = await seedOrgGrabbedAssignment();
    // 这张单确实是 Organization 名下的：Requester 是 Organization 本身
    // （ADR 0007），打开聊天的是 Member 本人而不是 requesterId。
    expect(assignment.requesterId).toBe(org.id);

    for (const userId of ["org-m1", "org-admin"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const result = (await loader(
        chatLoaderArgs(assignment.id, { Cookie: cookie }),
      )) as { backHref: unknown };

      expect(result.backHref).toBe(`/requester/jobs/${assignment.jobId}`);
    }
  });

  // 两档权限各测一次：Operator 外壳自带侧栏，不显示返回链接。
  it.each(["operator-1", "operator-2"])(
    "Operator（%s）：backHref 是 null",
    async (userId) => {
      const { loader, commitLogin } = await loadChat();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await seedGeneralOperator();
      const { assignment } = await seedGrabbedAssignment();
      const cookie = await commitLogin(new Request("http://x/"), userId);

      const result = (await loader(
        chatLoaderArgs(assignment.id, { Cookie: cookie }),
      )) as { backHref: unknown };

      expect(result.backHref).toBeNull();
    },
  );

  // 返回地址只由服务端读到的 Assignment 拼，不接受查询参数里的地址：
  // 改成优先读 ?back= 这条就会变红。
  it("查询参数里的地址不生效：backHref 仍按服务端读到的 Assignment 拼", async () => {
    const { loader, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      chatLoaderArgs(
        assignment.id,
        { Cookie: cookie },
        "?back=%2Frequester%2Fjobs%2Fother",
      ),
    )) as { backHref: unknown };

    expect(result.backHref).toBe(`/worker/assignments/${assignment.id}`);
  });
});

describe("/assignments/:assignmentId/chat 页面：返回详情的链接（#1528）", () => {
  // 按链接的可访问名找（vitest 没有 DOM，用 linkHrefsByName 代替
  // getByRole("link", { name })）：必须恰好一个，href 就是 loader 下发的
  // backHref（用例里的地址故意不是固定值，组件自己拼地址就会变红）。
  it.each([
    ["en", "worker", "/worker/assignments/a-37", "Back to details"],
    ["zh-CN", "worker", "/worker/assignments/a-37", "返回详情"],
    ["en", "requester", "/requester/jobs/j-9", "Back to details"],
    ["zh-CN", "requester", "/requester/jobs/j-9", "返回详情"],
  ] as const)(
    "%s（%s）：顶部渲染返回链接，指向 loader 下发的 backHref",
    async (lang, role, backHref, label) => {
      const { Page } = await loadChat();

      const markup = renderChatPage(Page, {
        lang,
        role,
        canSend: true,
        readOnly: false,
        messages: [],
        backHref,
      });

      expect(linkHrefsByName(markup, label)).toEqual([backHref]);
    },
  );

  // backHref 为 null（Operator）：不渲染返回链接，也不渲染指向别处的空
  // 链接。先确认页面主内容渲染出来了，否定断言才不是空过。
  it.each([
    ["en", "Chat", "Back to details"],
    ["zh-CN", "聊天", "返回详情"],
  ] as const)(
    "%s：backHref 为 null（Operator）时不渲染返回链接",
    async (lang, title, label) => {
      const { Page } = await loadChat();

      const markup = renderChatPage(Page, {
        lang,
        role: "operator",
        canSend: false,
        readOnly: false,
        messages: [{ id: "m-1", text: "hello", mine: false }],
        backHref: null,
      });

      // 先确认页面主内容渲染出来了（标题元素、消息正文），返回链接的
      // 否定断言才不是空过。
      expect(markup).toMatch(new RegExp(`<h1[^>]*>${title}</h1>`));
      expect(markup).toContain("hello");
      expect(linkHrefsByName(markup, label)).toEqual([]);
    },
  );
});

describe("/assignments/:assignmentId/chat action：门禁与输入校验", () => {
  it("Operator POST：403，不写库", async () => {
    const { action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const caught = await catchThrown(() =>
      action(
        chatActionArgs(assignment.id, new URLSearchParams({ body: "hi" }), {
          Cookie: cookie,
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await messageCount(assignment.id)).toBe(0);
  });

  it("非当事 Worker（worker-2）POST：403，不写库", async () => {
    const { action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const caught = await catchThrown(() =>
      action(
        chatActionArgs(assignment.id, new URLSearchParams({ body: "hi" }), {
          Cookie: cookie,
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await messageCount(assignment.id)).toBe(0);
  });

  it("accepted 单上 Operator POST：仍是 403（不收口成 409），不写库", async () => {
    const { action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const { getServerMarketplace } = await import("../core/marketplace.server");
    await advanceToAccepted(getServerMarketplace(), assignment.id);
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const caught = await catchThrown(() =>
      action(
        chatActionArgs(assignment.id, new URLSearchParams({ body: "hi" }), {
          Cookie: cookie,
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await messageCount(assignment.id)).toBe(0);
  });

  it("accepted 单上非当事 Worker（worker-2）POST：仍是 403（不暴露已验收），不写库", async () => {
    const { action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const { getServerMarketplace } = await import("../core/marketplace.server");
    await advanceToAccepted(getServerMarketplace(), assignment.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const caught = await catchThrown(() =>
      action(
        chatActionArgs(assignment.id, new URLSearchParams({ body: "hi" }), {
          Cookie: cookie,
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await messageCount(assignment.id)).toBe(0);
  });

  it("未登录 POST：302 到 /login", async () => {
    const { action } = await loadChat();

    const caught = await catchThrown(() =>
      action(chatActionArgs("a-1", new URLSearchParams({ body: "hi" }))),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect((caught as Response).headers.get("Location")).toMatch(/^\/login/);
  });

  it("跨站 POST（外站 Origin）：403，不写库", async () => {
    const { action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      action(
        chatActionArgs(assignment.id, new URLSearchParams({ body: "hi" }), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await messageCount(assignment.id)).toBe(0);
  });

  // 表单值只可能是字符串、File 或缺失：字符串类的空 / 空白 / 超长接
  // emptyAndLong，非字符串的两种 HTTP 形态（File、缺字段）单独测；
  // 完整 nonStrings 类别在命令层测试（app/auth/commands.test.ts）覆盖。
  // 这些类别都归 length：字段下仍显示原来的长度提示（#3398 decided）。
  it.each(emptyAndLong.map((c) => [c.label, c.value] as [string, string]))(
    "恶意正文（%s）：400、bodyError 是 length 且不写库",
    async (_label, value) => {
      const { action, commitLogin } = await loadChat();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const { assignment } = await seedGrabbedAssignment();
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = await action(
        chatActionArgs(assignment.id, new URLSearchParams({ body: value }), {
          Cookie: cookie,
        }),
      );

      expect((result as { init: ResponseInit }).init.status).toBe(400);
      expect((result as { data: unknown }).data).toEqual({
        bodyError: "length",
      });
      expect(await messageCount(assignment.id)).toBe(0);
    },
  );

  it("正文是 File（multipart 把字段伪装成文件）：400 且不写库", async () => {
    const { action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = new FormData();
    fd.append(
      "body",
      new File([new Uint8Array([1])], "evil.txt", { type: "text/plain" }),
    );
    const result = await action(
      chatActionArgs(assignment.id, fd, { Cookie: cookie }),
    );

    expect((result as { init: ResponseInit }).init.status).toBe(400);
    expect(await messageCount(assignment.id)).toBe(0);
  });

  it.each([
    ["FormData 里的孤立代理项（编码时被换成 U+FFFD）", "hi\uD800"],
    ["直接含 U+FFFD 的正文", "hi\ufffd"],
  ])("%s：400、bodyError 是 invalidCharacters 且不写库", async (_label, body) => {
    const { action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = new FormData();
    fd.append("body", body);
    const result = await action(
      chatActionArgs(assignment.id, fd, { Cookie: cookie }),
    );

    expect((result as { init: ResponseInit }).init.status).toBe(400);
    expect((result as { data: unknown }).data).toEqual({
      bodyError: "invalidCharacters",
    });
    expect(await messageCount(assignment.id)).toBe(0);
  });

  it("urlencoded 正文含非法 UTF-8 字节（%ED%A0%80）：400 且不写库", async () => {
    const { action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action({
      request: new Request(`http://x/assignments/${assignment.id}/chat`, {
        method: "post",
        headers: {
          Origin: "http://x",
          Cookie: cookie,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "body=hi%ED%A0%80%FF",
      }),
      params: { assignmentId: assignment.id },
      context: {},
    } as Route.ActionArgs);

    expect((result as { init: ResponseInit }).init.status).toBe(400);
    expect(await messageCount(assignment.id)).toBe(0);
  });

  it("缺 body 字段：400 且不写库", async () => {
    const { action, commitLogin } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      chatActionArgs(assignment.id, new URLSearchParams({}), {
        Cookie: cookie,
      }),
    );

    expect((result as { init: ResponseInit }).init.status).toBe(400);
    expect(await messageCount(assignment.id)).toBe(0);
  });
});

/** 只读提示段落的文字（#2731：按元素取，不在整段 HTML 里搜文案，#1101）。
 * 提示是 loader 选好键后的纯文本 <p class="text-sm text-muted-foreground">，
 * 没有子标记；找不到是空数组（调用方断言整个数组，恰好一条才算过）。 */
function readOnlyHintTexts(markup: string): string[] {
  return [
    ...markup.matchAll(
      /<p class="text-sm text-muted-foreground">([\s\S]*?)<\/p>/g,
    ),
  ].map((match) => unescapeEntities(match[1]!.replace(/<[^>]+>/g, "")));
}

/** 字段错误段落的文字（#3398：按元素取，口径同 readOnlyHintTexts）。
 * Field 的 error 渲染成 aria-live=polite 的 text-destructive <p>（无子
 * 标记）；找不到是空数组（调用方断言整个数组，恰好一条才算过）。 */
function fieldErrorTexts(markup: string): string[] {
  return [
    ...markup.matchAll(
      /<p id="[^"]*" aria-live="polite" class="mt-1\.5 text-\[13px\] text-destructive">([\s\S]*?)<\/p>/g,
    ),
  ].map((match) => unescapeEntities(match[1]!.replace(/<[^>]+>/g, "")));
}

/** renderChatPage 的注入数据（#3893 起带 invalidRole）：角色无效时只有
 *  lang 与 invalidRole（与 loader 的无效分支同形），有效角色照旧带全字段。 */
type ChatHydration =
  | { lang: "en" | "zh-CN"; invalidRole: true }
  | {
      lang: "en" | "zh-CN";
      /** 缺省 false（有效角色的用例不用写）。 */
      invalidRole?: false;
      /** 页面自己认白名单的用例（#3893）要注入白名单外的脏值，所以收
       *  string 而不是三个角色字面量的联合。 */
      role: string;
      /** #1536 3/3：loader 只对 Operator 下发本人名字，其余角色为 null；
       * 缺省 null（非 Operator 外壳用不到）。 */
      operatorName?: string | null;
      /** Operator 两档权限（决定导航与权限标签）；缺省 false（general）。 */
      isFinance?: boolean;
      canSend: boolean;
    readOnly: boolean;
    /** #2685 只读原因：loader 由 chatReadOnlyReason 推出，readOnly=true
     * 时非 null。缺省 null（canSend=true 的用例不用写）。 */
    readOnlyReason?: "accepted" | "noShow" | "jobCancelled" | null;
    /** #2731 No-show 误判是否成立：只在 reason 为 noShow 时可能为 true。
     * 缺省 false（维持 / 未裁定、其余原因）。 */
    noShowOverturned?: boolean;
    messages: Array<{
      id: string;
      text: string;
      mine: boolean;
      translated?: string;
    }>;
    /** #1528 返回详情的链接地址：loader 按角色下发，Operator 为 null；
     * 缺省 null（不渲染返回链接，与改动前的形状一致）。 */
    backHref?: string | null;
    /** #3398 action 的字段错误数据：缺省 undefined（无字段错误）。
     * 400 不触发 revalidate，注入 actionData 即可复现字段下的错误提示。 */
    actionData?: Record<string, unknown>;
  };

/** createRoutesStub 的 hydrationData 直接注入 loaderData 锁住渲染路径
 * （写法同 worker.assignments.$assignmentId.test.ts 的 renderPage）。 */
function renderChatPage(
  Page: ComponentType,
  hydration: ChatHydration,
): string {
  if (hydration.invalidRole) {
    return renderChatLoaderData(Page, {
      lang: hydration.lang,
      invalidRole: true,
    });
  }
  return renderChatLoaderData(
    Page,
    {
      lang: hydration.lang,
      invalidRole: false,
      role: hydration.role,
      operatorName: hydration.operatorName ?? null,
      isFinance: hydration.isFinance ?? false,
      canSend: hydration.canSend,
      readOnly: hydration.readOnly,
      readOnlyReason: hydration.readOnlyReason ?? null,
      noShowOverturned: hydration.noShowOverturned ?? false,
      backHref: hydration.backHref ?? null,
      messages: hydration.messages.map((m) => ({
        id: m.id,
        text: m.text,
        translated: m.translated,
        senderRole: "worker",
        mine: m.mine,
        sentAtText: "12 Jan 2027, 9:00 am",
      })),
    },
    hydration.actionData,
  );
}

/** 把 loader 数据原样交给页面渲染（#3893：角色无效时 loader 的返回值本身
 *  就是要渲染的全部，loader 用例把真实返回值直接交给页面）。 */
function renderChatLoaderData(
  Page: ComponentType,
  loaderData: unknown,
  actionData?: Record<string, unknown>,
): string {
  const Stub = createRoutesStub([
    {
      id: "page",
      path: "/assignments/:assignmentId/chat",
      Component: Page,
    },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: ["/assignments/a-1/chat"],
      hydrationData: {
        loaderData: { page: loaderData },
        actionData:
          actionData === undefined ? undefined : { page: actionData },
      },
    }),
  );
}

describe("/assignments/:assignmentId/chat 页面渲染", () => {
  it("正文含 <script>：渲染为转义后的文本，不出现可执行的标签", async () => {
    const { Page } = await loadChat();

    const markup = renderChatPage(Page, {
      lang: "en",
      role: "worker",
      canSend: true,
      readOnly: false,
      messages: [
        { id: "m-1", text: '<script>alert("xss")</script>', mine: false },
      ],
    });

    expect(markup).toContain("&lt;script&gt;");
    expect(markup).not.toContain("<script>");
  });

  it("消息带译文（#806）：气泡里显示译文、机器翻译标记和查看原文入口", async () => {
    const { Page } = await loadChat();

    const markup = renderChatPage(Page, {
      lang: "en",
      role: "worker",
      canSend: true,
      readOnly: false,
      messages: [{ id: "m-1", text: "你好", mine: false, translated: "Hello" }],
    });

    expect(markup).toContain("Hello");
    expect(markup).toContain("Machine translated");
    expect(markup).toContain("Show original");
    expect(markup).toContain("<details");
    // 原文收在 details 里，始终可以查看。
    expect(markup).toContain("你好");
  });

  // #3398：400 的字段错误按错误码选文案（写法同上面 409 用例注入
  // actionData；400 不触发 revalidate，表单原地显示字段提示）。
  // invalidCharacters：中英文都用专门的非法字符提示，长度提示不再出现。
  it("400 字段错误（invalidCharacters）：显示专门的非法字符提示，不出长度提示", async () => {
    const { Page } = await loadChat();

    const en = renderChatPage(Page, {
      lang: "en",
      role: "worker",
      canSend: true,
      readOnly: false,
      messages: [],
      actionData: { bodyError: "invalidCharacters" },
    });
    expect(fieldErrorTexts(en)).toEqual([
      "Your message contains characters we can't recognise. Delete them and send again.",
    ]);
    expect(en).not.toContain("Enter a message of 1 to 2000 characters.");

    const zhCN = renderChatPage(Page, {
      lang: "zh-CN",
      role: "worker",
      canSend: true,
      readOnly: false,
      messages: [],
      actionData: { bodyError: "invalidCharacters" },
    });
    expect(fieldErrorTexts(zhCN)).toEqual([
      "消息里有无法识别的字符，请删掉后再发送。",
    ]);
    expect(zhCN).not.toContain("请输入 1–2000 个字符的消息。");
  });

  // length：空 / 空白 / 超长 / 控制字符等仍显示原来的长度提示（#3398
  // decided：控制字符不归新提示）。
  it("400 字段错误（length）：仍显示原来的长度提示，不出非法字符提示", async () => {
    const { Page } = await loadChat();

    const en = renderChatPage(Page, {
      lang: "en",
      role: "worker",
      canSend: true,
      readOnly: false,
      messages: [],
      actionData: { bodyError: "length" },
    });
    expect(fieldErrorTexts(en)).toEqual([
      "Enter a message of 1 to 2000 characters.",
    ]);
    expect(en).not.toContain("characters we can't recognise");

    const zhCN = renderChatPage(Page, {
      lang: "zh-CN",
      role: "worker",
      canSend: true,
      readOnly: false,
      messages: [],
      actionData: { bodyError: "length" },
    });
    expect(fieldErrorTexts(zhCN)).toEqual(["请输入 1–2000 个字符的消息。"]);
    expect(zhCN).not.toContain("无法识别的字符");
  });

  it("canSend=false（accepted）：不渲染发送表单，显示只读提示", async () => {
    const { Page } = await loadChat();

    const markup = renderChatPage(Page, {
      lang: "en",
      role: "worker",
      canSend: false,
      readOnly: true,
      readOnlyReason: "accepted",
      messages: [{ id: "m-1", text: "hello", mine: true }],
    });

    expect(markup).not.toContain("<form");
    // 只读提示来自字典（英文文案的片段）。
    expect(markup).toContain("read-only");
  });

  it("空列表：显示空状态文案", async () => {
    const { Page } = await loadChat();

    const markup = renderChatPage(Page, {
      lang: "en",
      role: "worker",
      canSend: true,
      readOnly: false,
      messages: [],
    });

    expect(markup).toContain("No messages yet");
  });

  it("zh-CN：页面文案是中文", async () => {
    const { Page } = await loadChat();

    const markup = renderChatPage(Page, {
      lang: "zh-CN",
      role: "worker",
      canSend: true,
      readOnly: false,
      messages: [],
    });

    expect(markup).toContain("还没有消息");
    expect(markup).toContain("发送");
    // 界面用统一译名「工人」，不直接露出英文术语 Worker。
    expect(markup).toContain("发单方与工人之间的消息");
    expect(markup).not.toContain("发单方与 Worker");
  });

  // 顶栏名字在外壳 header 的 span.min-w-0.truncate 元素里（#1536 3/3）。
  function chatHeaderNameSpan(html: string): string {
    const matches = [
      ...html.matchAll(
        /<span class="min-w-0 truncate font-medium">([^<]*)<\/span>/g,
      ),
    ];
    expect(matches).toHaveLength(1);
    return matches[0][1];
  }

  it("Operator 视角：渲染 Operator 外壳，无发送表单", async () => {
    const { Page } = await loadChat();

    const markup = renderChatPage(Page, {
      lang: "en",
      role: "operator",
      operatorName: "Ops Alice",
      canSend: false,
      readOnly: false,
      messages: [{ id: "m-1", text: "hello", mine: false }],
    });

    expect(markup).not.toContain("<form");
    // Operator 外壳的权限标签（普通运营 General）。
    expect(markup).toContain("General");
    // 顶栏名字元素显示 loader 下发的本人名字（#1536 3/3）。
    expect(chatHeaderNameSpan(markup)).toBe("Ops Alice");
  });

  it("Operator 有 displayName：顶栏名字元素显示显示名（#1536 3/3）", async () => {
    const { Page } = await loadChat();

    const markup = renderChatPage(Page, {
      lang: "en",
      role: "operator",
      operatorName: "Ops Alice",
      canSend: false,
      readOnly: false,
      messages: [],
    });

    expect(chatHeaderNameSpan(markup)).toBe("Ops Alice");
  });

  it("Operator 非种子账号没有显示名：顶栏名字元素显示 id 本身，不是 Unknown user（#1536 3/3）", async () => {
    const { Page } = await loadChat();

    const markup = renderChatPage(Page, {
      lang: "en",
      role: "operator",
      operatorName: "9f8e7d6c-5b4a-4c3d-8e7f-0a1b2c3d4e5f",
      canSend: false,
      readOnly: false,
      messages: [],
    });

    expect(chatHeaderNameSpan(markup)).toBe(
      "9f8e7d6c-5b4a-4c3d-8e7f-0a1b2c3d4e5f",
    );
    expect(markup).not.toContain("Unknown user");
  });
});

// ─── 角色无效的已登录账号（#3893）──────────────────────────────────────────
// users.role 是没有 CHECK 的 text 列，库里可能有白名单外的脏值。这类账号
// 正好是这张单的当事人时（canViewAssignment 对本单 Worker / Requester 按
// id 放行），之前 loader 把 role 原样下发、页面在 worker / requester 两个
// 分支之后无条件渲染 OperatorShell（运营导航与权限标签）。现在 loader 只
// 下发 invalidRole 布尔，页面渲染与 / 、/account 一致的异常说明与退出登录；
// 不是当事人的仍是 403（可见性结果不变）。
describe("角色无效的已登录账号（#3893）", () => {
  const DIRTY_ROLE_ID = "dirty-role-1";
  // 本文件没被别的夹具占用的号码（seedWorkerRouteUsers 用 01–04，
  // operator-2 用 05，operator-zzz 用 09）。
  const DIRTY_ROLE_PHONE = "+64210000007";
  // 白名单外的脏值各代表一类：未知值、大小写不同、带空格、空串。恶意
  // 输入（控制字符、反斜杠、非 ASCII 近形、超长串……）不在这里另抄一套，
  // 用共用用例集，见下面 it.each(allMaliciousStrings) 那条。
  const DIRTY_ROLES = [
    ["未知值", "supervisor"],
    ["大小写不同", "Operator"],
    ["带空格", "operator "],
    ["空串", ""],
  ] as const;
  // 对方发的一条消息：无效分支与异常说明页都不能带出它。
  const PARTY_MESSAGE = "secret message between the parties";
  // 各角色外壳独有的导航 href（以 app/ui/role-navs.ts 为准，同
  // app/routes/account.test.ts）：外壳选错时本角色标志缺失、别的角色标志
  // 出现。下面的对照用例先确认它们在各自外壳里确实渲染。
  const SHELL_MARKS = {
    worker: 'href="/worker/me"',
    requester: 'href="/requester/jobs/new"',
    operator: 'href="/operator/credentials"',
  } as const;

  /** 造脏值账号：repo.createUser 的类型只收 UserRole，脏值绕过类型传入
   * （InMemory 仓库原样存储、不校验白名单，同 app/routes/account.test.ts）。 */
  async function seedDirtyRoleUser(role: unknown): Promise<void> {
    await workerRouteState.repo!.createUser({
      id: DIRTY_ROLE_ID,
      phone: DIRTY_ROLE_PHONE,
      role: role as UserRole,
    });
  }

  /** 让脏值账号成为当事人并种好对方账号：requester 时它发布 Job、
   *  worker-1 抢单；worker 时 requester-1 发布、它抢单。 */
  async function seedDirtyRoleParty(
    party: "requester" | "worker",
  ): Promise<Assignment> {
    await seedWorkerRouteUsers(workerRouteState.repo!);
    if (party === "requester") {
      const job = await seedOpenJob(workerRouteState.repo!, snapshotOfPreset("moving"), {
        requesterId: DIRTY_ROLE_ID,
      });
      return (await workerRouteState.repo!.claimJob(
        job.id,
        "worker-1",
        new Date("2027-01-10T09:00:00Z"),
      ))!;
    }
    const job = await seedOpenJob(
      workerRouteState.repo!,
      snapshotOfPreset("moving"),
    );
    return (await workerRouteState.repo!.claimJob(
      job.id,
      DIRTY_ROLE_ID,
      new Date("2027-01-10T09:00:00Z"),
    ))!;
  }

  /** 对方当事人发一条消息（走真实 action）：聊天里已经有内容。 */
  async function seedPartyMessage(
    assignmentId: string,
    senderId: string,
  ): Promise<void> {
    const { action, commitLogin } = await loadChat();
    const cookie = await commitLogin(new Request("http://x/"), senderId);
    await action(
      chatActionArgs(
        assignmentId,
        new URLSearchParams({ body: PARTY_MESSAGE }),
        { Cookie: cookie },
      ),
    );
  }

  async function dirtyRoleCookie(lang: "en" | "zh-CN" = "en"): Promise<string> {
    const { commitLogin } = await loadChat();
    const cookie = await commitLogin(new Request("http://x/"), DIRTY_ROLE_ID);
    return `${cookie}; ${await serializeLangCookie(lang)}`;
  }

  /** 外壳顶栏权限标签（app/ui/shell-operator.tsx 里只放标签文字的那个
   *  span）出现的次数：按完整元素计数，不在整页文本里搜字。 */
  function permissionBadgeCount(html: string, label: string): number {
    return html.match(new RegExp(`<span[^>]*>${label}</span>`, "g"))?.length ?? 0;
  }

  function operatorNavLabelCount(html: string, lang: "en" | "zh-CN"): number {
    return (
      html.split(`aria-label="${t(lang, "operator.shell.navLabel")}"`).length - 1
    );
  }

  /** 断言 html 是角色无效的异常说明页（#3893）：说明标题按元素断言且唯一
   *  （#1101，后面的否定断言才不空过）、退出登录表单恰好一个；三个角色的
   *  外壳都不在（导航标志、运营侧栏的 aria-label、两档权限标签）。 */
  function expectInvalidRolePage(html: string, lang: "en" | "zh-CN"): void {
    expect(
      headingTagsByName(html, 1, t(lang, "common.home.invalidRole.title")),
    ).toHaveLength(1);
    // 整页只有这一个 h1：聊天页自己的标题不在。
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html).toContain(t(lang, "common.home.invalidRole.body"));
    // 退出登录入口：原生 form 整页 POST /logout（/logout 是 resource
    // route），恰好一个，页面上没有第二个 <form>（发送表单不在）。按钮按
    // 元素断言：zh-CN 的说明正文里也有「退出登录」四个字。
    expect(formTags(html)).toEqual(['<form action="/logout" method="post">']);
    expect(buttonTagsByName(html, t(lang, "common.ui.signOut"))).toHaveLength(1);

    for (const mark of Object.values(SHELL_MARKS)) {
      expect(html).not.toContain(mark);
    }
    expect(html).not.toContain('href="/operator/jobs"');
    expect(operatorNavLabelCount(html, lang)).toBe(0);
    expect(
      permissionBadgeCount(html, t(lang, "common.operator.permission.general")),
    ).toBe(0);
    expect(
      permissionBadgeCount(html, t(lang, "common.operator.permission.finance")),
    ).toBe(0);
  }

  /** 断言 html 里没有聊天内容（#3893）：没有聊天页标题、消息列表、发送框
   *  和发送按钮，也不带出当事人之间的消息。 */
  function expectNoChatContent(html: string, lang: "en" | "zh-CN"): void {
    expect(headingTagsByName(html, 1, t(lang, "chat.title"))).toHaveLength(0);
    expect(html).not.toContain("<ul");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain('name="body"');
    expect(buttonTagsByName(html, t(lang, "chat.send"))).toHaveLength(0);
    expect(html).not.toContain(PARTY_MESSAGE);
  }

  // 页面请求与 .data 请求走同一个 loader（#339）：两种都只回语言与
  // invalidRole，不带 role、operatorName、isFinance、canSend、backHref、
  // messages 中的任何一个，序列化后也找不到脏 role 原值和聊天内容。
  it.each([
    ["本单 Requester", "requester", "worker-1"],
    ["本单 Worker", "worker", "requester-1"],
  ] as const)(
    "脏值账号是%s（role=supervisor）：页面请求与 .data 请求都只回 lang 与 invalidRole",
    async (_label, party, counterpart) => {
      const { loader } = await loadChat();
      await seedDirtyRoleUser("supervisor");
      const { id: assignmentId } = await seedDirtyRoleParty(party);
      await seedPartyMessage(assignmentId, counterpart);
      const cookie = await dirtyRoleCookie();

      for (const suffix of ["", ".data"]) {
        const data = await loader(
          chatLoaderArgs(assignmentId, { Cookie: cookie }, suffix),
        );

        expect(data).toEqual({ lang: "en", invalidRole: true });
        // 键集合精确：toEqual 会忽略值为 undefined 的多余键，这里连键都不许有。
        expect(Object.keys(data).sort()).toEqual(["invalidRole", "lang"]);
        const serialized = JSON.stringify(data);
        expect(serialized).not.toContain("supervisor");
        expect(serialized).not.toContain(PARTY_MESSAGE);
        expect(serialized).not.toContain(assignmentId);
      }
    },
  );

  it.each(DIRTY_ROLES)(
    "角色是%s（%j）：同样只回 lang 与 invalidRole，不下发 role",
    async (_label, role) => {
      const { loader } = await loadChat();
      await seedDirtyRoleUser(role);
      const { id: assignmentId } = await seedDirtyRoleParty("requester");
      const cookie = await dirtyRoleCookie();

      const data = await loader(
        chatLoaderArgs(assignmentId, { Cookie: cookie }),
      );

      expect(data).toEqual({ lang: "en", invalidRole: true });
      expect(Object.keys(data).sort()).toEqual(["invalidRole", "lang"]);
    },
  );

  // users.role 是没有 CHECK 的 text 列，一律按不可信输入对待。恶意输入用
  // 共用用例集（app/test/malicious-inputs.ts），本文件不另抄一套：控制
  // 字符（含 TAB / LF / CR / NUL）、斜杠与反斜杠、协议与 @、非 ASCII 近形
  // 字符、空串 / 只有空白 / 10k 超长串，每一种都走一遍 loader——页面请求
  // 与 .data 请求都只回语言与 invalidRole，原值不进返回值，也不抛。非字符
  // 串（nonStrings）不在这里测：列是 NOT NULL 的 text，读出来只会是字符串，
  // 非字符串的分支在 app/auth/role-home.test.ts 里。
  it.each(allMaliciousStrings)(
    "role 是恶意输入（$label）：页面请求与 .data 请求都只回 lang 与 invalidRole",
    async ({ label, value }) => {
      const { loader } = await loadChat();
      await seedDirtyRoleUser(value);
      const { id: assignmentId } = await seedDirtyRoleParty("requester");
      const cookie = await dirtyRoleCookie();

      for (const suffix of ["", ".data"]) {
        const data = await loader(
          chatLoaderArgs(assignmentId, { Cookie: cookie }, suffix),
        );

        // 全等加键集合精确：返回值里只有这两个字段，原值无处可藏。
        expect(data, label).toEqual({ lang: "en", invalidRole: true });
        expect(Object.keys(data).sort(), label).toEqual([
          "invalidRole",
          "lang",
        ]);
      }
    },
  );

  // 判角色无效的位置在 listChatMessages 之后：非当事人的脏值账号保持 403
  // （不改变任何权限结果，也不暴露 id 是否存在）。
  it("脏值账号不是本单当事人：页面请求 403，.data 请求同样 403（可见性结果不变）", async () => {
    const { loader } = await loadChat();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedDirtyRoleUser("supervisor");
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await dirtyRoleCookie();

    for (const suffix of ["", ".data"]) {
      const caught = await catchThrown(() =>
        loader(chatLoaderArgs(assignment.id, { Cookie: cookie }, suffix)),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  // 短路的位置（#3922）：判角色无效排在 listChatMessages（可见性判定，自己
  // 读一次 Assignment）之后、其余读取与翻译之前。挪到后面的话，角色无效的
  // 账号会白读 Assignment、Job、Dispute，还会把聊天正文送去外部翻译（花钱，
  // 也等于替无效账号处理了内容）。数据要让每一样都「读得到」：单是 No-show
  //（只读原因 noShow 时 loader 才读 Dispute），界面语言 zh-CN 而消息是英文
  //（同语言不送翻）。Assignment 在仓库层只能数总次数：listChatMessages 那
  // 一次在短路之前、省不掉，loader 自己为算 canSend 的那次不许发生。
  it.each([
    ["本单 Requester", "requester", "worker-1"],
    ["本单 Worker", "worker", "requester-1"],
  ] as const)(
    "脏值账号是%s：页面请求与 .data 请求都不调翻译、不读 Job 与 Dispute、不重读 Assignment（对照：对方当事人 load 时各 1 次）",
    async (_label, party, counterpart) => {
      const { loader, commitLogin } = await loadChat();
      const translator = new RecordingTranslator();
      workerRouteState.translation.translator = translator;
      await seedDirtyRoleUser("supervisor");
      const grabbed = await seedDirtyRoleParty(party);
      await seedPartyMessage(grabbed.id, counterpart);
      await workerRouteState.repo!.transitionAssignment(
        {
          ...grabbed,
          status: "withdrawn",
          noShowAt: new Date("2027-01-11T20:30:00Z"),
        },
        preconditionOf("grabbed", grabbed),
      );
      const { getServerDisputes } = await import("../core/marketplace.server");
      // seed 之后再装 spy：seedPartyMessage 走 chat.send，会读 Assignment 和 Job。
      const getAssignment = vi.spyOn(workerRouteState.repo!, "getAssignment");
      const getJob = vi.spyOn(workerRouteState.repo!, "getJob");
      const disputeGet = vi.spyOn(getServerDisputes(), "get");
      const cookie = await dirtyRoleCookie("zh-CN");

      for (const suffix of ["", ".data"]) {
        const data = await loader(
          chatLoaderArgs(grabbed.id, { Cookie: cookie }, suffix),
        );

        expect(data).toEqual({ lang: "zh-CN", invalidRole: true });
        expect(translator.calls, suffix).toHaveLength(0);
        expect(getJob, suffix).not.toHaveBeenCalled();
        expect(disputeGet, suffix).not.toHaveBeenCalled();
      }
      // 两次请求各一次：只剩可见性判定的读取（在短路之前，非当事人靠它 403）。
      expect(getAssignment).toHaveBeenCalledTimes(2);

      // 正向对照（上面几个 0 次不是 spy 没接上造成的空过，#1101）：有效角色
      // 的对方当事人用同样的语言 load 同一张单，四样都数得到。必须排在脏值
      // 账号之后——译文有缓存，有效角色先 load 过的话，脏值账号那次即使走
      // 到了翻译也命中缓存、不再调 Translator，翻译那条就锁不住位置了。
      const loginCookie = await commitLogin(new Request("http://x/"), counterpart);
      const langCookie = await serializeLangCookie("zh-CN");
      const view = await loader(
        chatLoaderArgs(grabbed.id, { Cookie: `${loginCookie}; ${langCookie}` }),
      );

      expect(view).toMatchObject({
        lang: "zh-CN",
        invalidRole: false,
        readOnly: true,
        readOnlyReason: "noShow",
      });
      expect(translator.calls).toEqual([
        { text: PARTY_MESSAGE, toLang: "zh-CN" },
      ]);
      expect(getJob).toHaveBeenCalledTimes(1);
      expect(disputeGet).toHaveBeenCalledTimes(1);
      // 累计 4 次：脏值账号两次请求的 2 次，加这次的 2 次（可见性判定 +
      // loader 自己的读取）。
      expect(getAssignment).toHaveBeenCalledTimes(4);
    },
  );

  // action（#3922）：角色无效的账号即使是本单当事人（可见性按 id 放行，它
  // 打得开聊天页），POST 合法正文也是 403 且不写库——命令层 sendChatMessage
  // 的 denyIfNot("requester", "worker") 按角色白名单挡，不认 id。
  it.each([
    ["本单 Requester", "requester", "worker-1"],
    ["本单 Worker", "worker", "requester-1"],
  ] as const)(
    "脏值账号是%s（role=supervisor）：POST 合法正文 403，不写库",
    async (_label, party, counterpart) => {
      const { action } = await loadChat();
      await seedDirtyRoleUser("supervisor");
      const { id: assignmentId } = await seedDirtyRoleParty(party);
      await seedPartyMessage(assignmentId, counterpart);
      const cookie = await dirtyRoleCookie();
      // 直接读 store，不用 messageCount：它以 requester-1 的身份经 loader
      // 数条数，脏值账号是 Requester 时 requester-1 不是当事人，会被挡成
      // 403。先断言种子消息在（条数为 1），POST 之后的条数才有对照。
      const store = mockChatStore.store!;
      const before = await store.listByAssignment(assignmentId);
      expect(before).toHaveLength(1);
      expect(before[0]).toMatchObject({
        senderId: counterpart,
        body: { text: PARTY_MESSAGE },
      });

      const caught = await catchThrown(() =>
        action(
          chatActionArgs(
            assignmentId,
            new URLSearchParams({ body: "hi from an invalid role" }),
            { Cookie: cookie },
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect(await store.listByAssignment(assignmentId)).toEqual(before);
    },
  );

  it.each([{ lang: "en" as Lang }, { lang: "zh-CN" as Lang }])(
    "$lang：loader 数据交给页面后只有异常说明与退出登录，没有角色外壳、权限标签和聊天内容",
    async ({ lang }) => {
      const { loader, Page } = await loadChat();
      await seedDirtyRoleUser("supervisor");
      const { id: assignmentId } = await seedDirtyRoleParty("requester");
      await seedPartyMessage(assignmentId, "worker-1");

      const data = await loader(
        chatLoaderArgs(assignmentId, { Cookie: await dirtyRoleCookie(lang) }),
      );
      expect(data).toEqual({ lang, invalidRole: true });

      const html = renderChatLoaderData(Page, data);

      expectInvalidRolePage(html, lang);
      expectNoChatContent(html, lang);
      // 脏 role 原值与顶栏显示名都不进这种异常说明页。
      expect(html).not.toContain("supervisor");
      expect(html).not.toContain(DIRTY_ROLE_ID);
    },
  );

  // 页面自己也认白名单，不依赖 loader 已经按 invalidRole 拦过：loader 侧的
  // 判断哪天被改坏，白名单外的 role 带着 invalidRole: false 到达页面时，
  // 也不能回落到运营端外壳（OperatorShell 只在 role === "operator" 时渲染，
  // 没有「其余全部」的默认分支）。所以绕过 loader、直接把这样的数据交给
  // 页面渲染。
  it.each(DIRTY_ROLES)(
    "页面自己认白名单：loader 数据里的角色是%s 却没标 invalidRole 时，同样只给异常说明，不进运营端外壳",
    async (_label, role) => {
      const { Page } = await loadChat();

      const html = renderChatPage(Page, {
        lang: "en",
        invalidRole: false,
        role,
        // 按「改坏的 loader」造数：有效角色才会有的字段都带上。
        operatorName: "Dirty Role",
        isFinance: true,
        canSend: true,
        readOnly: false,
        backHref: "/requester/jobs/job-1",
        messages: [{ id: "m-1", text: PARTY_MESSAGE, mine: false }],
      });

      // 先断言说明在场且唯一，后面的否定断言才不空过（#1101）。
      expectInvalidRolePage(html, "en");
      expectNoChatContent(html, "en");
      // 顶栏显示名（Operator 外壳才用）不进这种异常说明页。
      expect(html).not.toContain("Dirty Role");
    },
  );

  // 对照（上面否定断言的依据）：三个有效角色照常进各自的外壳，各自的外壳
  // 标志确实渲染；Operator 两档权限的导航 aria-label 与权限标签各一个。
  it("对照：三个有效角色照常进各自的外壳，Operator 两档权限标签都在", async () => {
    const { Page } = await loadChat();
    const render = (role: "worker" | "requester" | "operator", isFinance = false) =>
      renderChatPage(Page, {
        lang: "en",
        role,
        operatorName: "Ops Alice",
        isFinance,
        canSend: role !== "operator",
        readOnly: false,
        messages: [{ id: "m-1", text: PARTY_MESSAGE, mine: false }],
      });

    const worker = render("worker");
    expect(worker).toContain(SHELL_MARKS.worker);
    expect(worker).not.toContain(SHELL_MARKS.requester);
    expect(worker).not.toContain(SHELL_MARKS.operator);
    expect(worker).toContain("<textarea");

    const requester = render("requester");
    expect(requester).toContain(SHELL_MARKS.requester);
    expect(requester).not.toContain(SHELL_MARKS.worker);
    expect(requester).not.toContain(SHELL_MARKS.operator);
    expect(requester).toContain("<textarea");

    const general = render("operator");
    expect(general).toContain(SHELL_MARKS.operator);
    expect(general).toContain(PARTY_MESSAGE);
    expect(operatorNavLabelCount(general, "en")).toBe(1);
    expect(permissionBadgeCount(general, "General")).toBe(1);
    expect(permissionBadgeCount(general, "Finance")).toBe(0);

    const finance = render("operator", true);
    expect(operatorNavLabelCount(finance, "en")).toBe(1);
    expect(permissionBadgeCount(finance, "Finance")).toBe(1);
  });
});
