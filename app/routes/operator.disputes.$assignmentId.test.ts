// /operator/disputes/:assignmentId 的 loader / action 契约（#1211，Dispute
// 7b/10；#1293 加资金类裁决 action）：运营后台的 Dispute 证据页。两种
// 权限的 Operator 都放行（ADR 0006：非资金功能不区分档位），权限列空值 /
// 脏值也放行；未登录 302 到登录页、Worker / Requester 403（页面与 .data
// 请求都挡）；id 不存在或形状非法（控制字符、反斜杠、空串、超长串）404
// 而不是 500——必须先查 Assignment，查不到就返回，不能让 %00 进 chat
// store。#1293 的 action：general / finance 都能提交资金类裁决，检查顺序
// 固定（跨站 → 权限 → 表单 → core），拒绝路径一律不写库；提交只留痕、
// 不动账本。#1294 加 intent=rework（要求 Rework，general / finance 都能
// 下；每个 Dispute 只能一次，第二次 409）。区块内容的拼装口径在
// app/operator/dispute-evidence.test.ts，这里只测路由接线。
// mock 写法照 app/routes/operator.disputes.test.ts，chat 照
// app/routes/assignments.$assignmentId.chat.test.ts，action 照
// app/routes/operator.recoveries.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.disputes.$assignmentId";
import {
  disputeSettlementEntries,
  type InMemoryDisputeStore,
} from "../core/dispute";
import { InMemoryAuditLog } from "../core/audit-log";
import type { AuditEntry } from "../core/audit-log";
import type { InMemoryChatStore } from "../core/chat";
import { InMemoryRepository } from "../core/fakes";
import { InMemoryIdentityVerificationStore } from "../core/identity-verification";
import {
  ID_NUMBER_ENC,
  LEGAL_NAME_ENC,
} from "../core/identity-verification-contract";
import {
  InMemoryTranslationCache,
  RecordingTranslator,
} from "../core/fakes/translation";
import type { Assignment, GeoFix, LocalizedText, NewJob, Translator } from "../core/ports";
import { haversineKm, type LatLng } from "../core/geo";
import { snapLatLng } from "../core/geo-fix";
import type { TranslateContent } from "../core/translation";
import { countingProxy } from "../test/counting-proxy";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  slashBackslash,
} from "../test/malicious-inputs";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  // getServerDisputes / getServerChat 与测试共用的 store：懒建挂到
  // state——vi.mock 工厂的结果跨 resetModules 缓存，不能在工厂体里建；
  // beforeEach 清掉即与 repo 同轮换新（写法同 app/routes/photos.test.ts）。
  disputeStore: undefined as InMemoryDisputeStore | undefined,
  chatStore: undefined as InMemoryChatStore | undefined,
  // 头像（#2522）：getServerIdentityVerificationStore 与用例造数共用。
  identityStore: undefined as InMemoryIdentityVerificationStore | undefined,
  // 审计（#3238）：getServerAuditLog 换成 InMemoryAuditLog（InMemory
  // 实现在 core/audit-log，非 fakes），与本页 action 共享实例。
  audit: undefined as InstanceType<typeof InMemoryAuditLog> | undefined,
}));

// 内容翻译（#810）：写法照 worker.assignments.$assignmentId.test.ts——
// 仓储 mock 模块不导出 getServerPool，不 mock translator 的话 loader 调
// getServerContentTranslator 会去连真实连接池。translator / cache 挂在
// vi.hoisted 对象上，组装出的 translateContent memo 在这里（与生产同构）。
const mockTranslation = vi.hoisted(
  (): {
    translator: Translator | undefined;
    cache: InMemoryTranslationCache | undefined;
    content: TranslateContent | undefined;
  } => ({ translator: undefined, cache: undefined, content: undefined }),
);

vi.mock("../translate/translator.server", async () => {
  const { createContentTranslator } = await import("../core/translation");
  return {
    getServerContentTranslator: () => {
      mockTranslation.content ??= createContentTranslator(
        mockTranslation.translator ?? new RecordingTranslator(),
        mockTranslation.cache ?? new InMemoryTranslationCache(),
      );
      return mockTranslation.content;
    },
  };
});

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

// marketplace.server 拉进 Postgres 连接池、SMS、Stripe 等依赖，mock 成
// 只提供 getServerDisputes 与 getServerMarketplace：内存 fake 组装（与
// 生产同构：单例、与 marketplace 共用 repo；#1293 的 action 经
// commandsFor 需要两者）。
vi.mock("../core/marketplace.server", async () => {
  const { createDisputes, InMemoryDisputeStore } = await import(
    "../core/dispute"
  );
  const { createMarketplace } = await import("../core/marketplace");
  const {
    FakeClock,
    FakeNotifier,
    FakePaymentGateway,
    FakeSmsSender,
    InMemoryPhotoStore,
  } = await import("../core/fakes");
  const { InMemoryIdentityVerificationStore } = await import(
    "../core/identity-verification"
  );
  return {
    getServerIdentityVerificationStore: () =>
      (state.identityStore ??= new InMemoryIdentityVerificationStore()),
    getServerDisputes: () => {
      const repo = state.repo!;
      return createDisputes({
        clock: new FakeClock(new Date()),
        repo,
        store: (state.disputeStore ??= new InMemoryDisputeStore(repo)),
        photos: new InMemoryPhotoStore(),
      });
    },
    getServerMarketplace: () =>
      createMarketplace({
        clock: new FakeClock(new Date()),
        repo: state.repo!,
        payments: new FakePaymentGateway(),
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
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

// 审计（#3238）：getServerAuditLog 换成 InMemoryAuditLog（写法照
// operator.audit-log.test.ts 的 vi.hoisted state），action 的
// runAudited 落到内存实现，不连库。
vi.mock("../core/audit-log.server", async () => {
  const { InMemoryAuditLog } = await import("../core/audit-log");
  const NOW_MS = Date.parse("2026-12-27T05:00:00Z");
  return {
    getServerAuditLog: () =>
      (state.audit ??= new InMemoryAuditLog({ now: () => new Date(NOW_MS) })),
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

/**
 * 造一条 disputed、带完工证据与两次打回的 Assignment，返回它的 id。
 * locations 给 Check-in / 完工定位（#1523），不传即两边都没有定位。
 */
async function seedDisputedAssignment(
  locations: { checkIn?: GeoFix; evidence?: GeoFix } = {},
  // Job 的改写（#1902 定位核对要地址与品类）：默认的 Job 没有地址，
  // 定位核对选不出对比点。
  jobOverrides: Partial<NewJob> = {},
  // 发单方（#1324 拆 3/3）：组织单传 orgId（ADR 0007），Bad-faith 事件
  // 按 assignment.requesterId 归档。发单方用户只为默认的 requester-1
  // 预置（loader 不读发单方用户，换 id 时由调用方自己建）。
  requesterId = "requester-1",
): Promise<string> {
  const repo = state.repo!;
  if (
    requesterId === "requester-1" &&
    (await repo.getUser("requester-1")) === undefined
  ) {
    await repo.createUser({ id: "requester-1", phone: "+64210000001", role: "requester" });
  }
  if ((await repo.getUser("worker-1")) === undefined) {
    await repo.createUser({ id: "worker-1", phone: "+64210000002", role: "worker" });
  }
  const job = await repo.saveJob({
    requesterId,
    title: "Steam-clean lounge carpet",
    description: en("Lounge carpet about 25 m²."),
    price: 22000,
    timeWindow: {
      start: new Date("2026-12-13T20:00:00Z"),
      end: new Date("2026-12-13T22:00:00Z"),
    },
    status: "open",
    publishedAt: new Date("2026-12-06T00:00:00Z"),
    ...jobOverrides,
  });
  const grabbed = await repo.claimJob(job.id, "worker-1", new Date("2026-12-13T19:00:00Z"));
  const disputed = await repo.transitionAssignment(
    {
      ...grabbed!,
      status: "disputed",
      disputedAt: new Date("2026-12-13T23:00:00Z"),
      ...(locations.checkIn === undefined ? {} : { checkInLocation: locations.checkIn }),
      evidence: {
        photoRefs: ["redone-1", "redone-2"],
        note: en("Redone as requested."),
        submittedAt: new Date("2026-12-13T22:45:00Z"),
        ...(locations.evidence === undefined ? {} : { location: locations.evidence }),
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

/**
 * 把已下过 Rework（rejected）的 Assignment 用仓库条件更新送回 disputed，
 * 与 Requester escalate 落库的结果相同（状态 disputed、沿用 disputedAt；
 * escalate 的前置「返工重交」不在本路由范围）。#1293 审查引入。
 */
async function escalateBackToDisputed(assignmentId: string): Promise<void> {
  const repo = state.repo!;
  const reworked = (await repo.getAssignment(assignmentId))!;
  const moved = await repo.transitionAssignment(
    { ...reworked, status: "disputed" },
    {
      status: reworked.status,
      rejections: reworked.rejections.length,
      variations: reworked.variations.length,
      variationPending: false,
      disputed: reworked.disputedAt !== undefined,
    },
  );
  expect(moved?.status).toBe("disputed");
}

/**
 * 造一条已判 No-show（withdrawn + noShowAt）且 Worker 已申诉（kind =
 * noShow、未裁定）的 Assignment，返回它的 id。noShow 种子照
 * worker.assignments 测试的 seedNoShow 写法（那边的依赖导不出来）：
 * grabbed 条件更新成 withdrawn 并写 noShowAt，再走三参数门面申诉。
 */
async function seedNoShowAppeal(): Promise<string> {
  const repo = state.repo!;
  if ((await repo.getUser("requester-1")) === undefined) {
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
  }
  if ((await repo.getUser("worker-1")) === undefined) {
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
  }
  const job = await repo.saveJob({
    requesterId: "requester-1",
    title: "Mow the front lawn",
    description: en("Front lawn about 80 m²."),
    price: 9000,
    timeWindow: {
      start: new Date("2026-12-13T20:00:00Z"),
      end: new Date("2026-12-13T22:00:00Z"),
    },
    status: "open",
    publishedAt: new Date("2026-12-06T00:00:00Z"),
  });
  const grabbed = await repo.claimJob(
    job.id,
    "worker-1",
    new Date("2026-12-13T19:00:00Z"),
  );
  // 判定时刻取当前时间往前 1 天：申诉窗口是判定后 7 天（#2671），
  // 写死日期会在窗口关闭后让夹具变红。
  const noShowAt = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const withdrawn = await repo.transitionAssignment(
    { ...grabbed!, status: "withdrawn", noShowAt },
    { status: "grabbed", rejections: 0, variations: 0, variationPending: false, disputed: false },
  );
  expect(withdrawn?.status).toBe("withdrawn");
  expect(withdrawn?.noShowAt).toBeDefined();
  const { getServerDisputes } = await import("../core/marketplace.server");
  const record = await getServerDisputes().openNoShowAppeal(
    "worker-1",
    withdrawn!.id,
    { text: "I was there but check-in kept failing.", lang: "en" },
  );
  expect(record?.kind).toBe("noShow");
  expect(record?.noShowVerdict).toBeUndefined();
  return withdrawn!.id;
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
  state.disputeStore = undefined;
  state.chatStore = undefined;
  state.identityStore = new InMemoryIdentityVerificationStore();
  state.audit = undefined;
  // 默认 RecordingTranslator：多数用例只关心「没有译文」；要断言调用
  // 次数 / 替换抛错实现的用例在 loader 第一次调用之前自己换。
  mockTranslation.translator = new RecordingTranslator();
  mockTranslation.cache = new InMemoryTranslationCache();
  mockTranslation.content = undefined;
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
    // 可提交状态（disputed 且未裁决）：表单下发，拆分基数是 Job 价格
    //（没有 Variation）；没下过 Rework，Rework 选项一起下发（#1294）。
    expect(data.canSubmitVerdict).toBe(true);
    expect(data.canOrderRework).toBe(true);
    expect(data.splitBase).toBe(22_000);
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

  // 裁决状态区块（#1212）：人名按 #1690 的口径取（displayName → 种子预置
  // 名 → id 本身）、时间按 zh-CN 格式化，没有的确认值下发 null（页面显示
  // 「—」），返回值里没有 Date。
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
    // 留痕时间取真实时钟，不写死日期（跨过午夜会红）；只核对 zh-CN 格式。
    expect(data.ruling.submittedAt).toMatch(
      /^\d{4}年\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/,
    );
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

// 名字口径（#1690，#1689 同款）：裁决的提交 / 确认人与聊天发送人按
// displayName → 种子预置名 → id 本身取，helper 是
// app/operator/user-names.ts 的 loadUserNames。
describe("/operator/disputes/:assignmentId loader：Worker 头像（#2522）", () => {
  const SELFIE_REF = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

  /** worker-1 一条核验记录；verified 为 true 时再审核通过。 */
  async function seedIdentity(verified: boolean): Promise<void> {
    const store = state.identityStore!;
    const submitted = await store.submit({
      id: "iv-avatar-1",
      workerId: "worker-1",
      documentType: "passport",
      expiresOn: "2030-01-01",
      idPhotoRef: "0f8fad5b-d9cb-469f-a165-70867728950e",
      selfieRef: SELFIE_REF,
      submittedAt: new Date("2026-12-01T00:00:00Z"),
    });
    if (!submitted.ok) throw new Error("seedIdentity: submit failed");
    if (!verified) return;
    const reviewed = await store.review("iv-avatar-1", {
      verified: true,
      reviewerId: "operator-a",
      at: new Date("2026-12-02T00:00:00Z"),
      legalNameEnc: LEGAL_NAME_ENC,
      idNumberEnc: ID_NUMBER_ENC,
    });
    if (!reviewed.ok) throw new Error("seedIdentity: review failed");
  }

  it.each(["general", "finance"] as const)(
    "%s Operator：本单 Worker 有通过的核验时下发头像地址与 Worker 名字",
    async (permission) => {
      const { route } = await loadRoute();
      const assignmentId = await seedDisputedAssignment();
      await state.repo!.updateUserDisplayName("worker-1", "Alice");
      await seedIdentity(true);
      const cookie = await createOperator(
        "operator-view",
        "+64219941096",
        permission,
      );

      const data = await route.loader(
        loaderArgs(assignmentId, { Cookie: cookie }),
      );

      expect(data.workerAvatarSrc).toBe(`/photos/${SELFIE_REF}`);
      expect(data.workerName).toBe("Alice");
    },
  );

  it("只有待审核的核验（没有 verified）：workerAvatarSrc 为 null", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await seedIdentity(false);
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.assignmentId).toBe(assignmentId);
    expect(data.workerAvatarSrc).toBeNull();
  });
});

describe("/operator/disputes/:assignmentId loader：名字口径（#1690）", () => {
  /** 提交一笔资金类裁决并由另一位财务确认（四眼原则），留痕两类操作人。 */
  async function submitAndConfirm(assignmentId: string): Promise<void> {
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().submitMoneyVerdict("operator-a", assignmentId, {
      kind: "payWorker",
    });
    await getServerDisputes().confirmVerdict("operator-b", assignmentId);
  }

  /** 显式建 store 并追加一条 worker-chat 的聊天消息（写法同上面的 zh-CN 用例）。 */
  async function appendChat(assignmentId: string, senderId: string): Promise<void> {
    const { InMemoryChatStore } = await import("../core/chat");
    const chatStore = new InMemoryChatStore();
    state.chatStore = chatStore;
    await chatStore.append({
      assignmentId,
      senderId,
      body: en("I will come back tomorrow."),
      sentAt: new Date("2026-12-13T23:30:00Z"),
    });
  }

  it("有 displayName：裁决提交人与聊天发送人显示 displayName（确认人无 displayName 显示 id）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await state.repo!.createUser({
      id: "operator-a",
      phone: "+64219941095",
      role: "operator",
    });
    await state.repo!.updateUserDisplayName("operator-a", "Sam");
    await state.repo!.updateUserDisplayName("worker-1", "Alice");
    await submitAndConfirm(assignmentId);
    await appendChat(assignmentId, "worker-1");
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.ruling.status).toBe("resolved");
    expect(data.ruling.submittedBy).toBe("Sam");
    expect(data.ruling.confirmedBy).toBe("operator-b");
    expect(data.chat[0].sender).toBe("Alice");
  });

  it("非种子账号没有 displayName：提交人与聊天发送人显示 id 本身，不显示「Unknown user」", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    // 聊天发送人是建了账号、没设 displayName 的非种子 Worker。
    await state.repo!.createUser({
      id: "worker-chat",
      phone: "+64219941097",
      role: "worker",
    });
    await submitAndConfirm(assignmentId);
    await appendChat(assignmentId, "worker-chat");
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.ruling.submittedBy).toBe("operator-a");
    expect(data.ruling.confirmedBy).toBe("operator-b");
    expect(data.chat[0].sender).toBe("worker-chat");
    expect(JSON.stringify(data)).not.toContain("Unknown user");
  });

  it("查库次数固定：提交 / 确认人、交终裁人与聊天发送人 id 去重后一次批量取回，getUsersByIds 只调 1 次（#1690、#1350）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await submitAndConfirm(assignmentId);
    // 交终裁留痕（#1350）：escalatedBy 也进同一个批量集合，不单独再查。
    const { getServerDisputes } = await import("../core/marketplace.server");
    getServerDisputes();
    await state.disputeStore!.recordEscalation(assignmentId, {
      escalatedBy: "requester-1",
      escalatedAt: new Date("2026-12-13T23:30:00Z"),
    });
    await appendChat(assignmentId, "worker-1");
    // 同一发送人再发一条：id 重复出现，去重后仍是一批。
    await state.chatStore!.append({
      assignmentId,
      senderId: "worker-1",
      body: en("Done."),
      sentAt: new Date("2026-12-13T23:40:00Z"),
    });
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );

    // 造数的调用不计入：跑 loader 之前换上 proxy，跑完断言调用表。
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.chat).toHaveLength(2);
    expect(data.ruling.escalatedBy).toBe("Requester 1");
    expect(counted.calls.getUsersByIds).toBe(1);
  });
});

// 交终裁留痕（#1350）：escalate 写入的 escalatedBy / escalatedAt 进
// ruling 下发（结案后不清空）；老数据（#1349 之前 escalate 只改状态）
// 两项下发 null，页面显示返工超时提示（#2398，已接受的同形）。
describe("/operator/disputes/:assignmentId loader：交终裁留痕（#1350）", () => {
  /**
   * 交终裁留痕照 #1349 的存储层写入路径补：门面的 escalate 要先走完
   * Rework 与返工重交，造数直接写 store（记录已在 orderRework 时建）。
   */
  async function recordEscalation(
    assignmentId: string,
    escalatedBy: string,
  ): Promise<void> {
    const { getServerDisputes } = await import("../core/marketplace.server");
    getServerDisputes();
    // 记录不存在时 recordEscalation 什么都不写：seed 出的 Assignment 没有
    // 记录，先 ensure 惰性建（交终裁沿用 Rework 时建的那一条，语义相同）。
    await getServerDisputes().ensure(assignmentId);
    const recorded = await state.disputeStore!.recordEscalation(assignmentId, {
      escalatedBy,
      escalatedAt: new Date("2026-12-13T23:30:00Z"),
    });
    expect(recorded?.escalatedBy).toBe(escalatedBy);
  }

  it("zh-CN Operator：交终裁留痕进 ruling，人名按文案键翻译、时间按 zh-CN 格式化，结案后不清空", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await state.repo!.createUser({
      id: "operator-zh",
      phone: "+64219941097",
      role: "operator",
      operatorPermission: "general",
      lang: "zh-CN",
    });
    const cookie = await loginExisting("operator-zh");
    // 交终裁人是 seed 的 requester-1：预置名按 zh-CN 文案键翻译。
    await recordEscalation(assignmentId, "requester-1");

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.ruling.status).toBe("none");
    expect(data.ruling.escalatedBy).toBe("发单方 1");
    // 留痕时间不写死日期（跨过午夜会红）；只核对 zh-CN 格式。
    expect(data.ruling.escalatedAt).toMatch(
      /^\d{4}年\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/,
    );

    // 结案不清空：提交裁决（另一位 Operator）并财务确认后两行仍下发。
    const { getServerDisputes } = await import("../core/marketplace.server");
    await createOperator("operator-a", "+64219941095", "general");
    await createOperator("operator-b", "+64219941096", "finance");
    await getServerDisputes().submitMoneyVerdict("operator-a", assignmentId, {
      kind: "payWorker",
    });
    await getServerDisputes().confirmVerdict("operator-b", assignmentId);
    const resolved = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );
    expect(resolved.ruling.status).toBe("resolved");
    expect(resolved.ruling.escalatedBy).toBe("发单方 1");
    expect(resolved.ruling.escalatedAt).toMatch(
      /^\d{4}年\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/,
    );
  });

  it("老数据（escalate 只改状态、没写留痕）：两项下发 null，仍按未裁决处理", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().orderRework("operator-1", assignmentId);
    // 老数据的落库结果：状态回 disputed、没有 escalatedAt（#1349 之前）。
    await escalateBackToDisputed(assignmentId);

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.ruling.status).toBe("none");
    expect(data.ruling.reworkOrdered).toBe(true);
    expect(data.ruling.escalatedBy).toBeNull();
    expect(data.ruling.escalatedAt).toBeNull();
  });
});

// Bad-faith Flag 记录（#2174，GLOSSARY「Bad-faith Flag」）：证据页下发
// 这单 Requester（组织单就是 orgId）的当前状态与全部标记 / 撤销事件。
// 事件按 (requester_id, seq) 一次查出（不随全表增长），操作人并入同一
// 次批量取名；理由是审计内容，只进这个 Operator 页的 loader。
describe("/operator/disputes/:assignmentId loader：Bad-faith Flag 记录（#2174）", () => {
  const FLAG_REASON = "Keeps rejecting finished work to dodge payment";
  const REVOKE_REASON = "Requester showed delivery photos, flag was mistaken";

  /** 给这单 Requester 打标记（经与生产同构的 facade，事件随裁决落）。 */
  async function flagRequester(
    assignmentId: string,
    operatorId: string,
    reason: string = FLAG_REASON,
  ) {
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().submitMoneyVerdict(operatorId, assignmentId, {
      kind: "payWorker",
      badFaith: { reason },
    });
  }

  /** 撤销标记（facade 校验当前处于标记中后追加 revoke 事件）。 */
  async function revokeFlag(operatorId: string) {
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().revokeBadFaithFlag(
      operatorId,
      "requester-1",
      REVOKE_REASON,
    );
  }

  it("没有记录：badFaithActive false、事件为空数组（页面显示「未标记」）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.badFaithActive).toBe(false);
    expect(data.badFaithEvents).toEqual([]);
  });

  it("有一条 flag 事件：badFaithActive true，事件带动作、操作人显示名、格式化时间与理由原文", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    // 操作人用带 displayName 的非种子账号：预置名映射（userNameKey）盖不
    // 住它，操作人名只有进 loadUserNames 的批量集合才显示得出来——这条
    // 断言锁住「事件的 operatorId 并进同一次批量取名」。
    await state.repo!.createUser({
      id: "operator-named",
      phone: "+64219941097",
      role: "operator",
    });
    await state.repo!.updateUserDisplayName("operator-named", "Ada");
    await flagRequester(assignmentId, "operator-named");
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.badFaithActive).toBe(true);
    expect(data.badFaithEvents).toHaveLength(1);
    expect(data.badFaithEvents[0]).toEqual({
      action: "flag",
      operator: "Ada",
      // 时刻是 facade 的 FakeClock 现取的当前时间，只断言已在服务端格式化。
      at: expect.any(String),
      reason: FLAG_REASON,
    });
    // 事件对象只含这四个键（#2213）：seq 是库里的自增序号，不下发给
    // 页面——渲染 key 用事件内容（见 DataTable 的 getRowKey），下发它
    // 反而给「按行号定位记录」留口子。
    expect(Object.keys(data.badFaithEvents[0]!).sort()).toEqual([
      "action",
      "at",
      "operator",
      "reason",
    ]);
  });

  it("标记后撤销：事件按发生顺序（seq 升序）返回，badFaithActive 回落 false", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    // 撤销人用带 displayName 的非种子账号：撤销人不是裁决提交人，名字
    // 只能来自事件的 operatorId 进 loadUserNames 的批量集合——这条断言
    // 锁住合并，删掉合并就显示 id 本身（变红）。
    await state.repo!.createUser({
      id: "operator-named",
      phone: "+64219941097",
      role: "operator",
    });
    await state.repo!.updateUserDisplayName("operator-named", "Ada");
    await flagRequester(assignmentId, "operator-2");
    await revokeFlag("operator-named");
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.badFaithActive).toBe(false);
    expect(data.badFaithEvents.map((event) => event.action)).toEqual([
      "flag",
      "revoke",
    ]);
    // 各自的操作人：flag 是 operator-2（种子预置名 Operator 2）、撤销是
    // 带 displayName 的 operator-named。
    expect(data.badFaithEvents.map((event) => event.operator)).toEqual([
      "Operator 2",
      "Ada",
    ]);
    expect(data.badFaithEvents.map((event) => event.reason)).toEqual([
      FLAG_REASON,
      REVOKE_REASON,
    ]);
  });

  it("查库次数固定：badFaithFlagEventsFor 只调 1 次、参数是这单的 requesterId，操作人并入同一次批量取名（getUsersByIds 仍 1 次）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await flagRequester(assignmentId, "operator-2");
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );

    // 造数的调用不计入：spy 在造数之后挂上，跑 loader 前换上 repo proxy。
    const eventsSpy = vi.spyOn(state.disputeStore!, "badFaithFlagEventsFor");
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(eventsSpy).toHaveBeenCalledTimes(1);
    expect(eventsSpy).toHaveBeenCalledWith("requester-1");
    expect(data.badFaithEvents).toHaveLength(1);
    expect(counted.calls.getUsersByIds).toBe(1);
  });

  it("组织单：按 assignment.requesterId（即 orgId，ADR 0007）查事件，页面照常下发（#2213）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment({}, {}, "org-1");
    await flagRequester(assignmentId, "operator-2");
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );

    const eventsSpy = vi.spyOn(state.disputeStore!, "badFaithFlagEventsFor");
    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(eventsSpy).toHaveBeenCalledWith("org-1");
    expect(data.badFaithActive).toBe(true);
    expect(data.badFaithEvents.map((event) => event.reason)).toEqual([
      FLAG_REASON,
    ]);
  });

  it("其他 Requester 的标记不混入：每单页面只看到自己发单方的事件（#2213）", async () => {
    const { route } = await loadRoute();
    const ownId = await seedDisputedAssignment();
    const otherId = await seedDisputedAssignment({}, {}, "requester-2");
    await flagRequester(ownId, "operator-2");
    await flagRequester(otherId, "operator-2", "Spam grading, not real work");
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );

    const eventsSpy = vi.spyOn(state.disputeStore!, "badFaithFlagEventsFor");
    const own = await route.loader(loaderArgs(ownId, { Cookie: cookie }));
    const other = await route.loader(loaderArgs(otherId, { Cookie: cookie }));

    // 每次页面加载只查本单发单方：事件按 requesterId 归档，互不串页。
    expect(eventsSpy.mock.calls.map((call) => call[0])).toEqual([
      "requester-1",
      "requester-2",
    ]);
    expect(own.badFaithEvents.map((event) => event.reason)).toEqual([
      FLAG_REASON,
    ]);
    expect(other.badFaithEvents.map((event) => event.reason)).toEqual([
      "Spam grading, not real work",
    ]);
  });

  it("财务运营与普通运营看到同样的标记数据（#2213）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await flagRequester(assignmentId, "operator-2");
    const generalCookie = await createOperator(
      "operator-general",
      "+64219941096",
      "general",
    );
    const financeCookie = await createOperator(
      "operator-finance",
      "+64219941097",
      "finance",
    );

    const asGeneral = await route.loader(
      loaderArgs(assignmentId, { Cookie: generalCookie }),
    );
    const asFinance = await route.loader(
      loaderArgs(assignmentId, { Cookie: financeCookie }),
    );

    expect(asFinance.badFaithActive).toBe(asGeneral.badFaithActive);
    expect(asFinance.badFaithEvents).toEqual(asGeneral.badFaithEvents);
  });
});

// 裁决驳回留痕（#3645 拆 1/2）：loader 下发这单被驳回的裁决提交连同
// 驳回动作（verdictRejections，与下面 rejections 的 Worker 打回记录
// 区分），名字并进同一次批量取名；区块展示（入口）由下一张子票接上。
describe("/operator/disputes/:assignmentId loader：裁决驳回留痕（#3645）", () => {
  /**
   * 提交资金类裁决并驳回一次（经与生产同构的 facade，写法同上面的
   * flagRequester）：提交与驳回用不同的 Operator（四眼原则），驳回人
   * 必须有财务权限。split 带 workerBps。reason（#3815）透传给门面的
   * 第 4 个参数：不传时留痕不带原因（命令层的旧行为，对应页面入口接上
   * 之前的驳回）。
   */
  async function submitAndReject(
    assignmentId: string,
    submitter: string,
    rejecter: string,
    kind: "payWorker" | "refundRequester" | "split" = "payWorker",
    workerBps?: number,
    at?: { submittedAt: Date; rejectedAt: Date },
    reason?: string,
  ) {
    const { getServerDisputes } = await import("../core/marketplace.server");
    // 固定时刻（at）：门面每次 getServerDisputes() 新建 FakeClock(new Date())，
    // 提交与驳回前各把系统时间设到给定时刻（只假 Date，不动计时器）。
    const setNow = (now: Date | undefined) => {
      if (now === undefined) return;
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
    };
    try {
      setNow(at?.submittedAt);
      await getServerDisputes().submitMoneyVerdict(submitter, assignmentId, {
        kind,
        ...(workerBps === undefined ? {} : { workerBps }),
      });
      const record = await state.disputeStore!.get(assignmentId);
      if (record?.submittedAt === undefined) {
        throw new Error("裁决没提交上，造数没到位");
      }
      setNow(at?.rejectedAt);
      await getServerDisputes().rejectVerdict(
        rejecter,
        assignmentId,
        record.submittedAt,
        reason,
      );
    } finally {
      vi.useRealTimers();
    }
  }

  it("没有驳回：verdictRejections 为空数组", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.verdictRejections).toEqual([]);
  });

  it("有一条驳回：逐字段下发被驳回裁决的种类与比例、提交人显示名与时刻、驳回人显示名与时刻、驳回原因原文（#3815）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    // 提交人用带 displayName 的非种子账号：预置名映射（userNameKey）盖
    // 不住它，名字只有进 loadUserNames 的批量集合才显示得出来——这条
    // 断言锁住「驳回留痕的两边都并进同一次批量取名」。
    await state.repo!.createUser({
      id: "operator-named",
      phone: "+64219941097",
      role: "operator",
      operatorPermission: "general",
    });
    await state.repo!.updateUserDisplayName("operator-named", "Ada");
    // 驳回人是另一位财务权限 Operator（四眼原则）：用种子 operator-2
    //（预置名 Operator 2，走 userNameKey 静态映射）。
    await state.repo!.createUser({
      id: "operator-2",
      phone: "+64219941098",
      role: "operator",
      operatorPermission: "finance",
    });
    // 两个时刻固定且不相等（Pacific/Auckland 夏令时 +13）：取反、取错或
    // 没按 lang 格式化都会让下面的固定显示串对不上。原因带上特殊字符与
    // 中文（#3815）：loader 原样下发留痕里的原因，不转义、不改写、不翻译。
    await submitAndReject(
      assignmentId,
      "operator-named",
      "operator-2",
      "split",
      7000,
      {
        submittedAt: new Date("2026-12-14T10:00:00Z"),
        rejectedAt: new Date("2026-12-15T01:30:00Z"),
      },
      "40% & 60% 对不上，需补充照片",
    );
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.verdictRejections).toEqual([
      {
        rejectedByName: "Operator 2",
        rejectedAt: "15 Dec 2026, 2:30 pm",
        verdictKind: "split",
        workerBps: 7000,
        submittedByName: "Ada",
        submittedAt: "14 Dec 2026, 11:00 pm",
        reason: "40% & 60% 对不上，需补充照片",
      },
    ]);
    // 只含这七个键（#2213 同款）：seq 是库里的自增序号不下发，渲染 key
    // 用条目内容拼，下发它反而给「按行号定位审计记录」留口子。
    expect(Object.keys(data.verdictRejections[0]!).sort()).toEqual([
      "reason",
      "rejectedAt",
      "rejectedByName",
      "submittedAt",
      "submittedByName",
      "verdictKind",
      "workerBps",
    ]);
  });

  it("被驳回的裁决不是 split：workerBps 下发 null；命令层不带原因的驳回 reason 下发 null（不是缺键，#3815）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await state.repo!.createUser({
      id: "operator-1",
      phone: "+64219941099",
      role: "operator",
      operatorPermission: "general",
    });
    await state.repo!.createUser({
      id: "operator-2",
      phone: "+64219941098",
      role: "operator",
      operatorPermission: "finance",
    });
    await submitAndReject(assignmentId, "operator-1", "operator-2");
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.verdictRejections).toEqual([
      {
        rejectedByName: "Operator 2",
        rejectedAt: expect.any(String),
        verdictKind: "payWorker",
        workerBps: null,
        submittedByName: "Operator 1",
        submittedAt: expect.any(String),
        reason: null,
      },
    ]);
    // reason 是值为 null 的键，不是缺键（null 与 undefined 是两回事：
    // 页面按 null 显示空值文案）。
    const [rejection] = data.verdictRejections;
    expect(Object.hasOwn(rejection!, "reason")).toBe(true);
    expect(rejection!.reason).toBeNull();
  });

  it("反复驳回按发生顺序返回；别的 Assignment 的驳回不混入", async () => {
    const { route } = await loadRoute();
    const ownId = await seedDisputedAssignment();
    const otherId = await seedDisputedAssignment({}, {}, "requester-2");
    await state.repo!.createUser({
      id: "operator-1",
      phone: "+64219941099",
      role: "operator",
      operatorPermission: "general",
    });
    await state.repo!.createUser({
      id: "operator-2",
      phone: "+64219941098",
      role: "operator",
      operatorPermission: "finance",
    });
    // 本单驳回两次（payWorker 先、split 后），另一单驳回一次
    await submitAndReject(ownId, "operator-1", "operator-2");
    await submitAndReject(ownId, "operator-1", "operator-2", "split", 3000);
    await submitAndReject(otherId, "operator-1", "operator-2");
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );

    const own = await route.loader(loaderArgs(ownId, { Cookie: cookie }));
    const other = await route.loader(loaderArgs(otherId, { Cookie: cookie }));

    // 各页只看本单：顺序按驳回发生顺序（seq 升序）
    expect(
      own.verdictRejections.map((entry) => entry.verdictKind),
    ).toEqual(["payWorker", "split"]);
    expect(own.verdictRejections).toHaveLength(2);
    expect(other.verdictRejections.map((entry) => entry.verdictKind)).toEqual([
      "payWorker",
    ]);
  });

  it("查库次数固定：verdictRejectionsFor 只调 1 次、参数是本单 id，两个名字并进同一次批量取名（getUsersByIds 仍 1 次）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await state.repo!.createUser({
      id: "operator-1",
      phone: "+64219941099",
      role: "operator",
      operatorPermission: "general",
    });
    await state.repo!.createUser({
      id: "operator-2",
      phone: "+64219941098",
      role: "operator",
      operatorPermission: "finance",
    });
    await submitAndReject(assignmentId, "operator-1", "operator-2");
    const cookie = await createOperator(
      "operator-view",
      "+64219941096",
      "general",
    );

    // 造数的调用不计入：spy 在造数之后挂上，跑 loader 前换上 repo proxy。
    const rejectionsSpy = vi.spyOn(state.disputeStore!, "verdictRejectionsFor");
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(rejectionsSpy).toHaveBeenCalledTimes(1);
    expect(rejectionsSpy).toHaveBeenCalledWith(assignmentId);
    expect(data.verdictRejections).toHaveLength(1);
    expect(counted.calls.getUsersByIds).toBe(1);
  });
});

// #1523（#40 决定 2）：证据页下发 Check-in 与完工定位的经纬度，地图
// 链接在 loader 里拼好（mapPointUrl）。期望的链接在这里手写（不调
// mapPointUrl 算期望值），锁住链接格式：6 位小数。定位是隐私数据，
// 只在这个 loader 下发。
describe("/operator/disputes/:assignmentId loader：定位与地图链接（#1523）", () => {
  const CHECK_IN: GeoFix = {
    lat: -36.8485,
    lng: 174.7633,
    accuracyM: 10,
    capturedAt: new Date("2026-12-13T20:05:00Z"),
  };
  const COMPLETION: GeoFix = {
    lat: -36.8501,
    lng: 174.7644,
    accuracyM: 25,
    capturedAt: new Date("2026-12-13T22:40:00Z"),
  };
  const MAPS = "https://www.google.com/maps/search/?api=1&query=";

  it("Check-in 与完工都有定位：下发经纬度（4 位小数）与各自的地图链接（6 位小数）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment({
      checkIn: CHECK_IN,
      evidence: COMPLETION,
    });
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.location).toEqual({
      checkIn: {
        lat: -36.8485,
        lng: 174.7633,
        mapUrl: `${MAPS}-36.848500,174.763300`,
      },
      completion: {
        lat: -36.8501,
        lng: 174.7644,
        mapUrl: `${MAPS}-36.850100,174.764400`,
      },
    });
    // 只下发经纬度：没有精度与采集时间（页面不展示，也不外泄）。
    expect(Object.keys(data.location.checkIn!).sort()).toEqual([
      "lat",
      "lng",
      "mapUrl",
    ]);
    expect(JSON.stringify(data)).not.toContain("accuracyM");
    expect(JSON.stringify(data)).not.toContain("capturedAt");
  });

  it("都没有定位：两行都是 null（页面显示「未提供定位」）", async () => {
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

    expect(data.location).toEqual({ checkIn: null, completion: null });
    // 定位核对（#1902）：没有定位两条都是 noLocation，不给距离。
    expect(data.locationCheck).toEqual({
      checkIn: { kind: "noLocation" },
      completion: { kind: "noLocation" },
    });
  });

  it("只有 Check-in 定位：完工那一行为 null", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment({ checkIn: CHECK_IN });
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.location).toEqual({
      checkIn: {
        lat: -36.8485,
        lng: 174.7633,
        mapUrl: `${MAPS}-36.848500,174.763300`,
      },
      completion: null,
    });
  });

  it("finance Operator：同样下发定位与链接（坐标对两档 Operator 都可见，ADR 0006）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment({
      checkIn: CHECK_IN,
      evidence: COMPLETION,
    });
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.isFinance).toBe(true);
    expect(data.location).toEqual({
      checkIn: {
        lat: -36.8485,
        lng: 174.7633,
        mapUrl: `${MAPS}-36.848500,174.763300`,
      },
      completion: {
        lat: -36.8501,
        lng: 174.7644,
        mapUrl: `${MAPS}-36.850100,174.764400`,
      },
    });
  });

  // 坐标越界落库前就被拒（normalizeGeoFix），这里锁住兜底：拼不出链接
  // 时 mapUrl 是 null，页面只显示坐标、不渲染链接，不 500。
  it("坐标越界（脏数据）：坐标照常下发，但不拼地图链接（mapUrl 为 null）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment({
      checkIn: { ...CHECK_IN, lat: 999 },
      evidence: { ...COMPLETION, lng: 181 },
    });
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.location).toEqual({
      checkIn: { lat: 999, lng: 174.7633, mapUrl: null },
      completion: { lat: -36.8501, lng: 181, mapUrl: null },
    });
  });

  // 定位核对（#1902）：对比点按 locationCheckTarget 选（Job 地址），
  // 距离取整到米、超过 500 米判 Mismatch。期望米数按 haversineKm 现算，
  // 定位先规范化到落库精度（#3347，与 locationCheck 的判定口径一致；
  // 同 dispute-evidence.test.ts），坐标与原始浮点不进核对结果。
  it("定位核对（#1902）：两行各下发精确距离与 Mismatch 判定，结果里没有坐标", async () => {
    const { route } = await loadRoute();
    const address: LatLng = { lat: -36.9471, lng: 174.876 };
    const fixNorthOf = (meters: number): GeoFix => ({
      lat: address.lat + ((meters / 1000 / 6371) * 180) / Math.PI,
      lng: address.lng,
      accuracyM: 10,
      capturedAt: new Date("2026-12-13T20:05:00Z"),
    });
    const assignmentId = await seedDisputedAssignment(
      { checkIn: fixNorthOf(600), evidence: fixNorthOf(320) },
      {
        addressSuburb: "Ōtāhuhu",
        addressCity: "Auckland",
        addressLat: address.lat,
        addressLng: address.lng,
      },
    );
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.locationCheck.checkIn).toEqual({
      kind: "exact",
      meters: Math.round(
        haversineKm(address, snapLatLng(fixNorthOf(600))) * 1000,
      ),
      mismatch: true,
    });
    expect(data.locationCheck.completion).toEqual({
      kind: "exact",
      meters: Math.round(
        haversineKm(address, snapLatLng(fixNorthOf(320))) * 1000,
      ),
      mismatch: false,
    });
    // 核对结果不带坐标：坐标只走上面的 location（#40 决定 2）。
    expect(Object.keys(data.locationCheck.checkIn).sort()).toEqual([
      "kind",
      "meters",
      "mismatch",
    ]);
  });

  // #1902 复用已有的 getJob 结果算定位核对：查库次数不随新区块增加。
  it("定位核对不新增查库：getJob 只调 1 次", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment(
      {
        checkIn: {
          lat: -36.8485,
          lng: 174.7633,
          accuracyM: 10,
          capturedAt: new Date("2026-12-13T20:05:00Z"),
        },
        evidence: {
          lat: -36.8501,
          lng: 174.7644,
          accuracyM: 25,
          capturedAt: new Date("2026-12-13T22:40:00Z"),
        },
      },
      {
        addressSuburb: "Ōtāhuhu",
        addressCity: "Auckland",
        addressLat: -36.9471,
        addressLng: 174.876,
      },
    );
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    // 造数的调用不计入：跑 loader 之前换上 proxy，跑完断言调用表。
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;

    await route.loader(loaderArgs(assignmentId, { Cookie: cookie }));

    expect(counted.calls.getJob).toBe(1);
  });
});

describe("/operator/disputes/:assignmentId 说明与聊天译文（#810）", () => {
  /** 给 disputed 单种 Dispute 说明（en）与两条聊天（en），返回 assignmentId。 */
  async function seedStatementAndChat(): Promise<string> {
    const assignmentId = await seedDisputedAssignment();
    const seeded = (await state.repo!.getAssignment(assignmentId))!;
    const { InMemoryDisputeStore } = await import("../core/dispute");
    const disputeStore = new InMemoryDisputeStore(state.repo!);
    state.disputeStore = disputeStore;
    await disputeStore.create({
      assignmentId,
      jobId: seeded.jobId,
      raisedBy: "worker-1",
      statement: en("Carpet was still wet."),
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
    await chatStore.append({
      assignmentId,
      senderId: "requester-1",
      body: en("Please bring the fan."),
      sentAt: new Date("2026-12-13T23:35:00Z"),
    });
    return assignmentId;
  }

  it("阅读者为 zh-CN、说明与聊天是 en：下发译文，statement / body 仍是原文", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { route } = await loadRoute();
    const assignmentId = await seedStatementAndChat();
    await createOperator("operator-2", "+64210000005", "general");
    // 阅读者语言用用户偏好（与聊天页 #806 同口径），原文是 en。
    await state.repo!.updateUserLang("operator-2", "zh-CN");
    const cookie = await loginExisting("operator-2");

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.dispute?.statement).toBe("Carpet was still wet.");
    // 记录里的说明：source = record（#2805），页面不出 Requester 标注。
    expect(data.dispute?.source).toBe("record");
    expect(data.dispute?.translatedStatement).toBe(
      "[zh-CN] Carpet was still wet.",
    );
    expect(data.chat.map((m) => m.body)).toEqual([
      "I will come back tomorrow.",
      "Please bring the fan.",
    ]);
    expect(data.chat.map((m) => m.translated)).toEqual([
      "[zh-CN] I will come back tomorrow.",
      "[zh-CN] Please bring the fan.",
    ]);
    // 每条内容各调一次（说明 1 + 聊天 2），只随本单内容数增长。
    expect(translator.calls).toHaveLength(3);
  });

  // #2805（UAT R4 G5）：两次打回发起、没有 Dispute 记录的单——loader
  // 下发 source = requesterRejection，说明与译文来自最后一条打回的原因
  //（seedDisputedAssignment 的两条打回原因不同，断言取的是第二条）。
  it("两次打回、没有 Dispute 记录：dispute.source = requesterRejection，译文来自打回原因", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await createOperator("operator-2", "+64210000005", "general");
    await state.repo!.updateUserLang("operator-2", "zh-CN");
    const cookie = await loginExisting("operator-2");

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.dispute?.source).toBe("requesterRejection");
    expect(data.dispute?.statement).toBe("Still not right after the redo.");
    expect(data.dispute?.translatedStatement).toBe(
      "[zh-CN] Still not right after the redo.",
    );
    expect(data.dispute?.photos).toEqual([{ src: "/photos/reject-2" }]);
    // 本页要翻译的用户内容只有这段回落的原因（本单没有聊天），照常按
    // 阅读者语言调了一次。
    expect(translator.calls).toHaveLength(1);
  });

  it("Translator 抛错：loader 照常返回，说明与聊天只带原文（translated 全部缺省）", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mockTranslation.translator = {
      translate: async () => {
        throw new Error("boom");
      },
    };
    const { route } = await loadRoute();
    const assignmentId = await seedStatementAndChat();
    await createOperator("operator-2", "+64210000005", "general");
    await state.repo!.updateUserLang("operator-2", "zh-CN");
    const cookie = await loginExisting("operator-2");

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.dispute?.statement).toBe("Carpet was still wet.");
    expect(data.dispute?.translatedStatement).toBeUndefined();
    expect(data.chat.map((m) => m.body)).toEqual([
      "I will come back tomorrow.",
      "Please bring the fan.",
    ]);
    expect(data.chat.map((m) => m.translated)).toEqual([undefined, undefined]);
    // 每次失败记一行 console.error（#1361；缺 Key 不再走这里，组装时就
    // 抛错）：说明 + 两条聊天共 3 次，文案完整固定、不带正文与 Key。
    expect(error.mock.calls).toEqual([
      ["内容翻译失败，显示原文（Error）"],
      ["内容翻译失败，显示原文（Error）"],
      ["内容翻译失败，显示原文（Error）"],
    ]);
    error.mockRestore();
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

/** 驳回原因的合法值（#3814）：原因必填，不关心原因内容的驳回用例都带
 *  它；资金类 describe 与审计 describe 共用。 */
const REJECT_REASON = "Split ratio does not match the chat evidence";

/** 资金类裁决表单（#1293）：默认选拆分并带合法百分比。#1323 加「恶意
 *  发起」勾选框与理由框：badFaith 为 true 时带固定值 "on"（理由框默认
 *  空串，与浏览器空 textarea 一致）；badFaithRaw 给畸形键形状（重复键、
 *  File、别的值），此时覆盖 badFaith 的正常键。 */
function verdictForm(
  fields: {
    intent?: string;
    workerPercent?: string;
    omitPercent?: boolean;
    badFaith?: boolean;
    badFaithReason?: string;
    badFaithRaw?: Array<string | File>;
    submittedAt?: string;
    submittedAtRaw?: Array<string | File>;
    reason?: string;
    reasonRaw?: ReadonlyArray<string | File>;
  } = {},
): FormData {
  const form = new FormData();
  form.set("intent", fields.intent ?? "split");
  if (!fields.omitPercent) {
    form.set("workerPercent", fields.workerPercent ?? "30");
  }
  // 确认表单带回的提交时刻（#2397）：页面上是隐藏字段总带；undefined
  // 就不带，用来测缺失得 400。
  if (fields.submittedAt !== undefined) {
    form.set("submittedAt", fields.submittedAt);
  }
  // 重复键或 File 值的提交时刻（#2407 / #2413 的 400 用例）：页面上是
  // 单值隐藏字段，只有 raw 入口能造出同键两个值或非字符串值。
  if (fields.submittedAtRaw !== undefined) {
    for (const value of fields.submittedAtRaw) {
      form.append("submittedAt", value);
    }
  }
  if (fields.badFaith) {
    form.set("badFaith", "on");
  }
  // 理由键：勾选时浏览器总带（空 textarea 也是空串）；未勾选但给了值
  // 也照样带（验「理由框有内容、未勾选不写 flag」）。
  if (fields.badFaith || fields.badFaithReason !== undefined) {
    form.set("badFaithReason", fields.badFaithReason ?? "");
  }
  if (fields.badFaithRaw !== undefined) {
    form.delete("badFaith");
    for (const value of fields.badFaithRaw) {
      form.append("badFaith", value);
    }
  }
  // 驳回原因（#3814）：给了就带，undefined 就不带（测缺字段得 400）。
  // reasonRaw 给畸形键形状（重复键、File），覆盖 reason 的正常键。
  if (fields.reason !== undefined) {
    form.set("reason", fields.reason);
  }
  if (fields.reasonRaw !== undefined) {
    form.delete("reason");
    for (const value of fields.reasonRaw) {
      form.append("reason", value);
    }
  }
  return form;
}

describe("/operator/disputes/:assignmentId action：提交资金类裁决（#1293）", () => {
  /** action 的请求参数：POST 表单，Origin 默认同站（写法同 operator.recoveries）。 */
  function actionArgs(
    assignmentId: string,
    body: BodyInit,
    headers: Record<string, string> = {},
    options: { url?: string; noOrigin?: boolean } = {},
  ): Route.ActionArgs {
    const base: Record<string, string> = options.noOrigin
      ? {}
      : { Origin: "http://x" };
    return {
      request: new Request(
        options.url ?? `http://x/operator/disputes/${assignmentId}`,
        { method: "post", body, headers: { ...base, ...headers } },
      ),
      params: { assignmentId },
      context: {},
    } as Route.ActionArgs;
  }

  async function generalCookie(): Promise<string> {
    return createOperator("operator-2", "+64210000005", "general");
  }

  async function financeCookie(): Promise<string> {
    return createOperator("operator-1", "+64210000004", "finance");
  }

  /** 提交只留痕（ADR 0004）：成功与拒绝路径账本都必须原样。 */
  async function expectLedgerUnchanged(
    before: Awaited<ReturnType<InMemoryRepository["listLedgerEntries"]>>,
  ): Promise<void> {
    expect(await state.repo!.listLedgerEntries()).toEqual(before);
  }

  /** 当前 Dispute 记录（经 mocked 的 getServerDisputes）。 */
  async function disputeRecord(assignmentId: string) {
    const { getServerDisputes } = await import("../core/marketplace.server");
    return getServerDisputes().get(assignmentId);
  }

  it("general 提交全付 Worker：302 回本页，留痕待财务确认，账本不变、Assignment 仍 disputed", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const response = await route.action(
      actionArgs(assignmentId, verdictForm({ intent: "payWorker" }), {
        Cookie: cookie,
      }),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    expect((response as Response).headers.get("Location")).toBe(
      `/operator/disputes/${assignmentId}`,
    );
    await expectLedgerUnchanged(ledgerBefore);
    const assignment = (await state.repo!.getAssignment(assignmentId))!;
    expect(assignment.status).toBe("disputed");
    const record = await disputeRecord(assignmentId);
    expect(record?.verdictKind).toBe("payWorker");
    expect(record?.workerBps).toBeUndefined();
    expect(record?.submittedBy).toBe("operator-2");
    expect(record?.confirmedAt).toBeUndefined();
    // 提交后 loader 再看：待财务确认，表单不再下发。
    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );
    expect(data.ruling.status).toBe("pendingFinance");
    expect(data.ruling.verdictKind).toBe("payWorker");
    expect(data.canSubmitVerdict).toBe(false);
  });

  // #1293 审查：Rework → 返工重交 → Requester escalate 回 disputed 后，
  // Dispute 记录仍带 reworkOrderedAt（escalate 不写记录）。页面必须按
  // 未裁决处理、出表单，且能提交终裁。escalate 的前置（返工重交）
  // 不在本路由范围，escalateBackToDisputed 用仓库条件更新得到同样的
  // 落库结果。#1294：这时 canOrderRework 必须是 false——终裁只能裁
  // 资金，Rework 已经下过一次。
  it("Rework 后经 escalate 回到 disputed：表单照常下发，能提交终裁，但不能再下 Rework", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().orderRework("operator-1", assignmentId);
    expect((await state.repo!.getAssignment(assignmentId))!.status).toBe(
      "rejected",
    );
    await escalateBackToDisputed(assignmentId);

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );
    expect(data.ruling.status).toBe("none");
    expect(data.ruling.reworkOrdered).toBe(true);
    expect(data.canSubmitVerdict).toBe(true);
    expect(data.canOrderRework).toBe(false);

    const ledgerBefore = await state.repo!.listLedgerEntries();
    const response = await route.action(
      actionArgs(assignmentId, verdictForm({ intent: "payWorker" }), {
        Cookie: cookie,
      }),
    );
    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    await expectLedgerUnchanged(ledgerBefore);
    const record = await disputeRecord(assignmentId);
    expect(record?.verdictKind).toBe("payWorker");
    expect(record?.reworkOrderedAt).toBeDefined();
  });

  it("finance 提交全退 Requester：同样只留痕（提交不区分权限，确认才归财务）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await financeCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const response = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent: "refundRequester", omitPercent: true }),
        { Cookie: cookie },
      ),
    );

    expect((response as Response).status).toBe(302);
    await expectLedgerUnchanged(ledgerBefore);
    const record = await disputeRecord(assignmentId);
    expect(record?.verdictKind).toBe("refundRequester");
    expect(record?.submittedBy).toBe("operator-1");
    expect(record?.confirmedAt).toBeUndefined();
    const assignment = (await state.repo!.getAssignment(assignmentId))!;
    expect(assignment.status).toBe("disputed");
  });

  it("general 提交按比例拆分：workerBps 记下换算值（12.34 → 1234），账本不变", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const response = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ workerPercent: "12.34" }),
        { Cookie: cookie },
      ),
    );

    expect((response as Response).status).toBe(302);
    await expectLedgerUnchanged(ledgerBefore);
    const record = await disputeRecord(assignmentId);
    expect(record?.verdictKind).toBe("split");
    expect(record?.workerBps).toBe(1_234);
    // loader 下发同样的比例。
    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );
    expect(data.ruling.workerBps).toBe(1_234);
  });

  const invalidPercents: Array<[string, string]> = [
    ["空串", ""],
    ["只有空白", "   "],
    ["非数字", "abc"],
    ["0（应改用全退）", "0"],
    ["0.00（等于 0）", "0.00"],
    ["100（应改用全付）", "100"],
    ["100.00（等于 100）", "100.00"],
    ["负数", "-1"],
    ["超出上限", "100.01"],
    ["三位小数", "1.234"],
    ["全角数字", "３０"],
    ["全角小数点", "３０．５"],
  ];

  it.each(invalidPercents)(
    "百分比不合法（%s）：400 带回填，不写库",
    async (_label, value) => {
      const { route } = await loadRoute();
      const assignmentId = await seedDisputedAssignment();
      const cookie = await generalCookie();
      const ledgerBefore = await state.repo!.listLedgerEntries();

      const result = await route.action(
        actionArgs(
          assignmentId,
          verdictForm({ workerPercent: value }),
          { Cookie: cookie },
        ),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(400);
      expect((result as { data?: { error?: string } }).data?.error).toBe(
        "invalid_percent",
      );
      expect(
        (
          result as {
            data?: {
              echo?: {
                intent?: string;
                workerPercent?: string;
                badFaithChecked?: boolean;
              };
            };
          }
        ).data?.echo,
      ).toEqual({
        intent: "split",
        workerPercent: value,
        badFaithChecked: false,
      });
      await expectLedgerUnchanged(ledgerBefore);
      // 不进 core：连 Dispute 记录都不建。
      expect(await disputeRecord(assignmentId)).toBeUndefined();
    },
  );

  it.each(
    [...controlChars, ...nonAsciiLookalikes, ...emptyAndLong].map(
      ({ label, value }) => [label, value] as const,
    ),
  )("workerPercent 恶意输入（%s）：400，不写库", async (_label, value) => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(assignmentId, verdictForm({ workerPercent: value }), {
        Cookie: cookie,
      }),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(400);
    await expectLedgerUnchanged(ledgerBefore);
    expect(await disputeRecord(assignmentId)).toBeUndefined();
  });

  it("workerPercent 是 File 值：400，不写库（表单层的 nonStrings 对应物）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const form = new FormData();
    form.set("intent", "split");
    form.set(
      "workerPercent",
      new File(["30"], "pct.txt", { type: "text/plain" }),
    );

    const result = await route.action(
      actionArgs(assignmentId, form, { Cookie: cookie }),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(400);
    expect(
      (result as { data?: { error?: string } }).data?.error,
    ).toBe("invalid_percent");
    await expectLedgerUnchanged(ledgerBefore);
    expect(await disputeRecord(assignmentId)).toBeUndefined();
  });

  it("workerPercent 重复键：400，不写库", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const form = new FormData();
    form.set("intent", "split");
    form.append("workerPercent", "30");
    form.append("workerPercent", "30");

    const result = await route.action(
      actionArgs(assignmentId, form, { Cookie: cookie }),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(400);
    await expectLedgerUnchanged(ledgerBefore);
    expect(await disputeRecord(assignmentId)).toBeUndefined();
  });

  // rework 自 #1294 起是合法 intent（走 orderDisputeRework），不再算
  // invalid_kind；这里只剩真正的白名单外值。
  it.each([
    ["空串", ""],
    ["大小写变体", "PayWorker"],
  ])("intent 是 %s：400 invalid_kind，不写库", async (_label, intent) => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent, omitPercent: true }),
        { Cookie: cookie },
      ),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(400);
    expect(
      (result as { data?: { error?: string } }).data?.error,
    ).toBe("invalid_kind");
    await expectLedgerUnchanged(ledgerBefore);
    expect(await disputeRecord(assignmentId)).toBeUndefined();
  });

  it("缺 intent 字段、intent 重复键：同样 400 invalid_kind，不写库", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const missing = new FormData();
    missing.set("workerPercent", "30");
    const first = await route.action(
      actionArgs(assignmentId, missing, { Cookie: cookie }),
    );
    expect((first as { init?: ResponseInit }).init?.status).toBe(400);

    const duplicated = new FormData();
    duplicated.append("intent", "split");
    duplicated.append("intent", "split");
    duplicated.set("workerPercent", "30");
    const second = await route.action(
      actionArgs(assignmentId, duplicated, { Cookie: cookie }),
    );
    expect((second as { init?: ResponseInit }).init?.status).toBe(400);

    await expectLedgerUnchanged(ledgerBefore);
    expect(await disputeRecord(assignmentId)).toBeUndefined();
  });

  it("已提交过再提交（终局）：409 conflict 带回填，原裁决保留", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    await route.action(
      actionArgs(assignmentId, verdictForm({ intent: "payWorker" }), {
        Cookie: cookie,
      }),
    );

    const result = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent: "refundRequester", omitPercent: true }),
        { Cookie: cookie },
      ),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    const payload = (
      result as { data?: { error?: string; echo?: { intent?: string } } }
    ).data;
    expect(payload?.error).toBe("conflict");
    expect(payload?.echo?.intent).toBe("refundRequester");
    const record = await disputeRecord(assignmentId);
    expect(record?.verdictKind).toBe("payWorker");
  });

  it("Assignment 已不是 disputed（Rework 后转 rejected）：409 conflict，裁决字段仍空", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().orderRework("operator-1", assignmentId);

    const result = await route.action(
      actionArgs(assignmentId, verdictForm({ intent: "payWorker" }), {
        Cookie: cookie,
      }),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect(
      (result as { data?: { error?: string; echo?: { intent?: string } } })
        .data?.error,
    ).toBe("conflict");
    const record = await disputeRecord(assignmentId);
    expect(record?.reworkOrderedAt).toBeDefined();
    expect(record?.verdictKind).toBeUndefined();
  });

  it("未登录 POST：302 到登录页，不写库", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const caught = await catchThrown(() =>
      route.action(actionArgs(assignmentId, verdictForm())),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect((caught as Response).headers.get("Location")).toMatch(
      /^\/login\?redirectTo=/,
    );
    await expectLedgerUnchanged(ledgerBefore);
  });

  // #1294 起 intent=rework 也是要挡的写操作：Worker / Requester 直接
  // POST 一样 403，且不能被转调成打回（Assignment 仍是 disputed）。
  it.each(
    (
      [
        ["Worker", () => loginExisting("worker-1")],
        ["Requester", () => loginExisting("requester-1")],
      ] as Array<[string, () => Promise<string>]>
    ).flatMap(([label, login]) =>
      [PAGE_URL, DATA_URL].flatMap((url) =>
        (["payWorker", "rework"] as const).map(
          (intent) => [label, url, intent, login] as const,
        ),
      ),
    ),
  )("%s POST %s（intent=%s）：403，不写库", async (label, url, intent, login) => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await login();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          assignmentId,
          verdictForm({ intent, omitPercent: intent === "rework" }),
          { Cookie: cookie },
          { url: `http://x/operator/disputes/${assignmentId}${url === DATA_URL ? ".data" : ""}` },
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    await expectLedgerUnchanged(ledgerBefore);
    expect(await disputeRecord(assignmentId)).toBeUndefined();
    const assignment = (await state.repo!.getAssignment(assignmentId))!;
    expect(assignment.status).toBe("disputed");
  });

  it("跨站 POST（外站 Origin）：抛出 403，不写库", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          assignmentId,
          verdictForm({ intent: "payWorker" }),
          { Cookie: cookie, Origin: "https://evil.example" },
        ),
      ),
    );

    // 403 是 throw 给 ErrorBoundary 的，不是 return。
    expect((caught as Response).status).toBe(403);
    await expectLedgerUnchanged(ledgerBefore);
    expect(await disputeRecord(assignmentId)).toBeUndefined();
  });

  it("只带外站 Referer（无 Origin）的 POST：同样抛出 403，不写库", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          assignmentId,
          verdictForm({ intent: "payWorker" }),
          { Cookie: cookie, Referer: "https://evil.example/x" },
          { noOrigin: true },
        ),
      ),
    );

    expect((caught as Response).status).toBe(403);
  });

  it("不带任何来源头的 POST：403，不写库", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          assignmentId,
          verdictForm({ intent: "payWorker" }),
          { Cookie: cookie },
          { noOrigin: true },
        ),
      ),
    );

    expect((caught as Response).status).toBe(403);
  });

  it("未登录 + 外站 Origin 的 POST：403 而不是 302（跨站检查在权限之前）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(assignmentId, verdictForm(), {
          Origin: "https://evil.example",
        }),
      ),
    );

    expect((caught as Response).status).toBe(403);
  });

  // —— 要求 Rework（#1294）：提交后 Assignment 立即退回返工（rejected），
  // 不动钱、不算结案，每个 Dispute 只能下一次。门禁靠命令层与 core 的
  // 状态检查（第二次 409 来自 core 的 DisputeStateError），不靠隐藏表单。
  it("general 下 Rework：302 回本页，Assignment 变 rejected，留痕记提交人，账本不变", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const response = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent: "rework", omitPercent: true }),
        { Cookie: cookie },
      ),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    expect((response as Response).headers.get("Location")).toBe(
      `/operator/disputes/${assignmentId}`,
    );
    await expectLedgerUnchanged(ledgerBefore);
    const assignment = (await state.repo!.getAssignment(assignmentId))!;
    expect(assignment.status).toBe("rejected");
    const record = await disputeRecord(assignmentId);
    expect(record?.reworkOrderedBy).toBe("operator-2");
    expect(record?.reworkOrderedAt).toBeDefined();
    // Rework 不写裁决字段：不算裁决，也不结案。
    expect(record?.verdictKind).toBeUndefined();
    expect(record?.resolvedAt).toBeUndefined();
  });

  it("finance 下 Rework：同样（#22 决定 2A：Rework 不动钱、不设财务门槛）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await financeCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const response = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent: "rework", omitPercent: true }),
        { Cookie: cookie },
      ),
    );

    expect((response as Response).status).toBe(302);
    await expectLedgerUnchanged(ledgerBefore);
    expect((await state.repo!.getAssignment(assignmentId))!.status).toBe(
      "rejected",
    );
    expect((await disputeRecord(assignmentId))?.reworkOrderedBy).toBe(
      "operator-1",
    );
  });

  it("Rework 提交后 loader：状态 reworkOrdered、Assignment rejected，canOrderRework 关掉", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent: "rework", omitPercent: true }),
        { Cookie: cookie },
      ),
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );
    expect(data.status).toBe("rejected");
    expect(data.ruling.status).toBe("reworkOrdered");
    expect(data.ruling.reworkOrdered).toBe(true);
    expect(data.canSubmitVerdict).toBe(false);
    expect(data.canOrderRework).toBe(false);
  });

  it("已下过 Rework、escalate 回 disputed 再 POST intent=rework：409，留痕与状态都不变", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const { getServerDisputes } = await import("../core/marketplace.server");
    const ordered = await getServerDisputes().orderRework(
      "operator-1",
      assignmentId,
    );
    await escalateBackToDisputed(assignmentId);
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent: "rework", omitPercent: true }),
        { Cookie: cookie },
      ),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "conflict",
    );
    // 第一次的留痕原样：同一 Dispute 不落第二条 Rework 记录。
    const record = await disputeRecord(assignmentId);
    expect(record?.reworkOrderedAt).toEqual(ordered.reworkOrderedAt);
    expect(record?.reworkOrderedBy).toBe("operator-1");
    expect(record?.verdictKind).toBeUndefined();
    // 也不动 Assignment 与账本。
    expect((await state.repo!.getAssignment(assignmentId))!.status).toBe(
      "disputed",
    );
    await expectLedgerUnchanged(ledgerBefore);
  });

  // —— #1294 验收后续：补两条 rework 409 用例（Assignment 已 rejected、pendingFinance）。
  it("Assignment 已是 rejected 时 POST intent=rework：409 conflict，留痕与状态不变", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const { getServerDisputes } = await import("../core/marketplace.server");
    const ordered = await getServerDisputes().orderRework(
      "operator-1",
      assignmentId,
    );
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent: "rework", omitPercent: true }),
        { Cookie: cookie },
      ),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "conflict",
    );
    const record = await disputeRecord(assignmentId);
    expect(record?.reworkOrderedAt).toEqual(ordered.reworkOrderedAt);
    expect(record?.reworkOrderedBy).toBe("operator-1");
    expect((await state.repo!.getAssignment(assignmentId))!.status).toBe(
      "rejected",
    );
    await expectLedgerUnchanged(ledgerBefore);
  });

  it("资金裁决待财务确认（pendingFinance）时 POST intent=rework：409 conflict，原裁决与账本不变", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    await route.action(
      actionArgs(assignmentId, verdictForm({ intent: "payWorker" }), {
        Cookie: cookie,
      }),
    );
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent: "rework", omitPercent: true }),
        { Cookie: cookie },
      ),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "conflict",
    );
    const record = await disputeRecord(assignmentId);
    expect(record?.verdictKind).toBe("payWorker");
    expect(record?.reworkOrderedAt).toBeUndefined();
    expect((await state.repo!.getAssignment(assignmentId))!.status).toBe(
      "disputed",
    );
    await expectLedgerUnchanged(ledgerBefore);
  });

  // —— 财务确认裁决（#1295）：只有 finance 能确认（ADR 0006），确认后写账本、
  // 结案；general 与脏权限 / 空权限得 403 且账本不变；已结案再提交或再确认
  // 得 409 且账本不变。四眼原则 2/2（#1609）：提交人本人（finance）确认
  // 自己提交的裁决得 403 且账本不变；loader 下发 selfSubmitted。
  /** 提交人的会话 Cookie；不传由 general operator-2 提交（#1609 传 finance）。 */
  async function seedPendingFinance(
    route: Awaited<ReturnType<typeof loadRoute>>["route"],
    intent: "payWorker" | "refundRequester" | "split" = "payWorker",
    workerPercent?: string,
    submitter?: string,
  ): Promise<{ assignmentId: string; general: string }> {
    const assignmentId = await seedDisputedAssignment();
    const general = await generalCookie();
    await route.action(
      actionArgs(
        assignmentId,
        verdictForm({
          intent,
          ...(workerPercent === undefined
            ? { omitPercent: true }
            : { workerPercent }),
        }),
        { Cookie: submitter ?? general },
      ),
    );
    return { assignmentId, general };
  }

  /** 另一位财务（operator-3）：种子里的 operator-1 是提交人时由它确认。 */
  async function otherFinanceCookie(): Promise<string> {
    return createOperator("operator-3", "+64210000006", "finance");
  }

  /** 确认表单：带页面读到的提交时刻（#2397，防确认自己没看到的重新提交）。 */
  function confirmForm(submittedAtIso: string): FormData {
    return verdictForm({
      intent: "confirm",
      omitPercent: true,
      submittedAt: submittedAtIso,
    });
  }

  /** 驳回表单：带页面读到的提交时刻（#2407，防驳回自己没看到的重新提
   * 交）。不关心比对结果的用例（命令层 403、状态不符 409 先挡）用默认
   * 合法值；要驳回成功的用例传 `pendingSubmittedAtOf` 的真实值，忘了传
   * 会撞上门面守卫得 409，测试直接红。原因（#3814）必填，默认带合法
   * 值；要测原因为空的用例传 ""。 */
  function rejectForm(
    submittedAtIso = "2026-01-01T00:00:00.000Z",
    reason = REJECT_REASON,
  ): FormData {
    return verdictForm({
      intent: "rejectVerdict",
      omitPercent: true,
      submittedAt: submittedAtIso,
      reason,
    });
  }

  /** 待财务确认时 loader 下发的提交时刻；拿不到说明造数没到位，直接失败。 */
  function pendingSubmittedAtOf(data: {
    ruling: { submittedAtIso: string | null };
  }): string {
    if (typeof data.ruling.submittedAtIso !== "string") {
      throw new Error("待财务确认的 loader 必须带 submittedAtIso，造数没到位");
    }
    return data.ruling.submittedAtIso;
  }

  it("loader 下发 isFinance：finance 为 true，general 为 false", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const general = await generalCookie();
    const finance = await financeCookie();

    const generalData = await route.loader(
      loaderArgs(assignmentId, { Cookie: general }),
    );
    const financeData = await route.loader(
      loaderArgs(assignmentId, { Cookie: finance }),
    );

    expect(generalData.isFinance).toBe(false);
    expect(financeData.isFinance).toBe(true);
  });

  // 票面：确认入口只对 finance 显示，权限列脏值按 general 处理——loader
  // 与命令层同样严格比较，不 trim、不忽略大小写（#1295 验收补）。
  it.each([
    ['"Finance"（大小写不对）', "Finance"],
    ['" finance "（带空白）', " finance "],
    ['"admin"（非法值）', "admin"],
    ["null（空值）", null],
  ] as const)(
    "权限列为 %s 的 Operator：loader 下发 isFinance 为 false",
    async (_label, permission) => {
      const { route } = await loadRoute();
      const assignmentId = await seedDisputedAssignment();
      const dirtyCookie = await createOperator(
        "operator-dirty",
        "+64219941098",
      );
      const repo = state.repo!;
      const getUser = repo.getUser.bind(repo);
      vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
        const user = await getUser(id);
        return user === undefined
          ? user
          : { ...user, operatorPermission: permission as never };
      });

      const data = await route.loader(
        loaderArgs(assignmentId, { Cookie: dirtyCookie }),
      );

      expect(data.isFinance).toBe(false);
    },
  );

  it.each([PAGE_URL, DATA_URL])(
    "general POST %s（intent=confirm）：抛出 403，账本不变，Dispute 仍待确认",
    async (url) => {
      const { route } = await loadRoute();
      const { assignmentId, general } = await seedPendingFinance(route);
      const ledgerBefore = await state.repo!.listLedgerEntries();
      // 表单校验在命令层之前：带合法的提交时刻才能走到 403 的权限门禁。
      const page = await route.loader(
        loaderArgs(assignmentId, { Cookie: general }),
      );

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            assignmentId,
            confirmForm(pendingSubmittedAtOf(page)),
            { Cookie: general },
            {
              url: `http://x/operator/disputes/${assignmentId}${url === DATA_URL ? ".data" : ""}`,
            },
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      await expectLedgerUnchanged(ledgerBefore);
      const record = await disputeRecord(assignmentId);
      expect(record?.confirmedAt).toBeUndefined();
      expect(record?.confirmedBy).toBeUndefined();
    },
  );

  it.each(
    [
      ["\"Finance\"（大小写不对）", "Finance"],
      ["\" finance \"（带空白）", " finance "],
      ["\"admin\"（非法值）", "admin"],
      ["null（空值）", null],
    ].flatMap(([label, permission]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, permission] as const),
    ),
  )(
    "权限列为 %s 的 Operator POST %s（intent=confirm）：按 general 处理，抛出 403，账本不变",
    async (_label, url, permission) => {
      const { route } = await loadRoute();
      const { assignmentId, general } = await seedPendingFinance(route);
      const dirtyCookie = await createOperator("operator-dirty", "+64219941098");
      const repo = state.repo!;
      const getUser = repo.getUser.bind(repo);
      vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
        const user = await getUser(id);
        return user === undefined
          ? user
          : { ...user, operatorPermission: permission as never };
      });
      const ledgerBefore = await state.repo!.listLedgerEntries();
      const page = await route.loader(
        loaderArgs(assignmentId, { Cookie: general }),
      );

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            assignmentId,
            confirmForm(pendingSubmittedAtOf(page)),
            { Cookie: dirtyCookie },
            {
              url: `http://x/operator/disputes/${assignmentId}${url === DATA_URL ? ".data" : ""}`,
            },
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      await expectLedgerUnchanged(ledgerBefore);
      const record = await disputeRecord(assignmentId);
      expect(record?.confirmedAt).toBeUndefined();
    },
  );

  // PERM-015（#3304）：财务门禁提前到路由层、排在 submittedAt 的 400 之前
  //——无权限提交缺字段的资金裁决一律 403，不能靠缺字段把 403 换成 400
  //（把路由层的门禁删掉，这两组回到 400，用例变红）。页面与 .data 请求
  // 都要挡；拒绝无副作用：账本与 Dispute 记录逐字段不变。
  it.each([PAGE_URL, DATA_URL])(
    "general POST %s（intent=confirm，缺 submittedAt）：抛出 403 不是 400，账本与 Dispute 记录不变",
    async (url) => {
      const { route } = await loadRoute();
      const { assignmentId, general } = await seedPendingFinance(route);
      const ledgerBefore = await state.repo!.listLedgerEntries();
      const before = await disputeRecord(assignmentId);

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            assignmentId,
            verdictForm({ intent: "confirm", omitPercent: true }),
            { Cookie: general },
            {
              url: `http://x/operator/disputes/${assignmentId}${url === DATA_URL ? ".data" : ""}`,
            },
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      await expectLedgerUnchanged(ledgerBefore);
      expect(await disputeRecord(assignmentId)).toEqual(before);
    },
  );

  it.each([PAGE_URL, DATA_URL])(
    "general POST %s（intent=rejectVerdict，缺 submittedAt）：抛出 403 不是 400，账本与 Dispute 记录不变",
    async (url) => {
      const { route } = await loadRoute();
      const { assignmentId, general } = await seedPendingFinance(route);
      const ledgerBefore = await state.repo!.listLedgerEntries();
      const before = await disputeRecord(assignmentId);

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            assignmentId,
            verdictForm({ intent: "rejectVerdict", omitPercent: true }),
            { Cookie: general },
            {
              url: `http://x/operator/disputes/${assignmentId}${url === DATA_URL ? ".data" : ""}`,
            },
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      await expectLedgerUnchanged(ledgerBefore);
      expect(await disputeRecord(assignmentId)).toEqual(before);
    },
  );

  it.each(
    [
      ["\"Finance\"（大小写不对）", "Finance"],
      ["\" finance \"（带空白）", " finance "],
      ["\"admin\"（非法值）", "admin"],
      ["null（空值）", null],
    ].flatMap(([label, permission]) =>
      ["confirm", "rejectVerdict"].map((intent) => [label, intent, permission] as const),
    ),
  )(
    "权限列为 %s 的 Operator POST（intent=%s，缺 submittedAt）：按 general 处理，抛出 403 不是 400，账本与 Dispute 记录不变",
    async (_label, intent, permission) => {
      const { route } = await loadRoute();
      const { assignmentId } = await seedPendingFinance(route);
      const dirtyCookie = await createOperator("operator-dirty", "+64219941098");
      const repo = state.repo!;
      const getUser = repo.getUser.bind(repo);
      vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
        const user = await getUser(id);
        return user === undefined
          ? user
          : { ...user, operatorPermission: permission as never };
      });
      const ledgerBefore = await state.repo!.listLedgerEntries();
      const before = await disputeRecord(assignmentId);

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            assignmentId,
            verdictForm({ intent, omitPercent: true }),
            { Cookie: dirtyCookie },
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      await expectLedgerUnchanged(ledgerBefore);
      expect(await disputeRecord(assignmentId)).toEqual(before);
    },
  );

  it("finance 确认裁决：302 回本页，记确认人与结案时间，账本分录与 disputeSettlementEntries 一致", async () => {
    const { route } = await loadRoute();
    const { assignmentId } = await seedPendingFinance(route, "split", "30");
    const finance = await financeCookie();
    const page = await route.loader(
      loaderArgs(assignmentId, { Cookie: finance }),
    );

    const response = await route.action(
      actionArgs(assignmentId, confirmForm(pendingSubmittedAtOf(page)), {
        Cookie: finance,
      }),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    expect((response as Response).headers.get("Location")).toBe(
      `/operator/disputes/${assignmentId}`,
    );
    const record = await disputeRecord(assignmentId);
    expect(record?.confirmedBy).toBe("operator-1");
    expect(record?.confirmedAt).toBeInstanceOf(Date);
    expect(record?.resolvedAt).toEqual(record?.confirmedAt);
    // 账本新增分录与 disputeSettlementEntries 逐条一致（去掉仓库生成的 id）。
    const assignment = (await state.repo!.getAssignment(assignmentId))!;
    const job = (await state.repo!.getJob(assignment.jobId))!;
    const expected = disputeSettlementEntries({
      kind: "split",
      workerBps: 3_000,
      job,
      assignment,
      at: record!.confirmedAt!,
    });
    const actual = (await state.repo!.listLedgerEntries()).map(
      ({ id: _id, ...rest }) => rest,
    );
    expect(actual).toEqual(expected);
    // 确认后 loader 再看：已结案、带确认人，Assignment 仍 disputed。
    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: finance }),
    );
    expect(data.status).toBe("disputed");
    expect(data.ruling.status).toBe("resolved");
    expect(data.ruling.confirmedBy).not.toBeNull();
    expect(data.ruling.confirmedAt).not.toBeNull();
    // 提交时刻只在待财务确认时下发：已结案（含 reworkOrdered）给 null。
    expect(data.ruling.submittedAtIso).toBeNull();
  });

  // —— 四眼原则 2/2（#1609）：提交人本人（finance）绕过页面直接 POST
  // intent=confirm 得 403，不写账、不结案。门禁在 core（#1608 抛
  // DisputeSelfConfirmationError），这里锁路由层把它映射成 403 而不是 500。
  it.each([PAGE_URL, DATA_URL])(
    "提交人本人（finance）POST %s（intent=confirm）：抛出 403，账本不变，Dispute 仍待确认、confirmedBy 为空",
    async (url) => {
      const { route } = await loadRoute();
      const submitter = await financeCookie();
      const { assignmentId } = await seedPendingFinance(
        route,
        "payWorker",
        undefined,
        submitter,
      );
      const ledgerBefore = await state.repo!.listLedgerEntries();
      const recordBefore = await disputeRecord(assignmentId);
      expect(recordBefore?.submittedBy).toBe("operator-1");
      const page = await route.loader(
        loaderArgs(assignmentId, { Cookie: submitter }),
      );

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            assignmentId,
            confirmForm(pendingSubmittedAtOf(page)),
            { Cookie: submitter },
            {
              url: `http://x/operator/disputes/${assignmentId}${url === DATA_URL ? ".data" : ""}`,
            },
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      await expectLedgerUnchanged(ledgerBefore);
      const record = await disputeRecord(assignmentId);
      expect(record).toEqual(recordBefore);
      expect(record?.verdictKind).toBe("payWorker");
      expect(record?.confirmedBy).toBeUndefined();
      expect(record?.confirmedAt).toBeUndefined();
      expect(record?.resolvedAt).toBeUndefined();
      expect((await state.repo!.getAssignment(assignmentId))!.status).toBe(
        "disputed",
      );
    },
  );

  it("loader 下发 selfSubmitted：提交人本人为 true，另一位 finance 和 general 为 false", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const submitter = await financeCookie();
    const otherFinance = await otherFinanceCookie();
    const general = await generalCookie();
    await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent: "payWorker", omitPercent: true }),
        { Cookie: submitter },
      ),
    );

    const submitterData = await route.loader(
      loaderArgs(assignmentId, { Cookie: submitter }),
    );
    const otherFinanceData = await route.loader(
      loaderArgs(assignmentId, { Cookie: otherFinance }),
    );
    const generalData = await route.loader(
      loaderArgs(assignmentId, { Cookie: general }),
    );

    expect(submitterData.selfSubmitted).toBe(true);
    expect(otherFinanceData.selfSubmitted).toBe(false);
    expect(generalData.selfSubmitted).toBe(false);
  });

  // selfSubmitted 带「待财务确认」条件：未裁决时没有提交人可比；已结案后
  // 页面按已结案显示、本来就没有确认入口，不能再按提交人禁用。
  it("loader 下发 selfSubmitted 只在待财务确认时为 true：未裁决时、被另一位 finance 确认结案后都是 false", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const submitter = await financeCookie();
    const otherFinance = await otherFinanceCookie();

    const beforeSubmit = await route.loader(
      loaderArgs(assignmentId, { Cookie: submitter }),
    );
    expect(beforeSubmit.ruling.status).toBe("none");
    expect(beforeSubmit.selfSubmitted).toBe(false);

    await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent: "payWorker", omitPercent: true }),
        { Cookie: submitter },
      ),
    );
    const pending = await route.loader(
      loaderArgs(assignmentId, { Cookie: submitter }),
    );
    expect(pending.ruling.status).toBe("pendingFinance");
    expect(pending.selfSubmitted).toBe(true);

    await route.action(
      actionArgs(assignmentId, confirmForm(pendingSubmittedAtOf(pending)), {
        Cookie: otherFinance,
      }),
    );
    const resolved = await route.loader(
      loaderArgs(assignmentId, { Cookie: submitter }),
    );
    expect(resolved.ruling.status).toBe("resolved");
    expect(resolved.selfSubmitted).toBe(false);
  });

  it("另一位 finance 确认提交人本人提交的裁决：302 回本页，记确认人与结案时间，账本分录与 disputeSettlementEntries 一致", async () => {
    const { route } = await loadRoute();
    const { assignmentId } = await seedPendingFinance(
      route,
      "split",
      "30",
      await financeCookie(),
    );
    const otherFinance = await otherFinanceCookie();
    const page = await route.loader(
      loaderArgs(assignmentId, { Cookie: otherFinance }),
    );

    const response = await route.action(
      actionArgs(assignmentId, confirmForm(pendingSubmittedAtOf(page)), {
        Cookie: otherFinance,
      }),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    expect((response as Response).headers.get("Location")).toBe(
      `/operator/disputes/${assignmentId}`,
    );
    const record = await disputeRecord(assignmentId);
    expect(record?.submittedBy).toBe("operator-1");
    expect(record?.confirmedBy).toBe("operator-3");
    expect(record?.confirmedAt).toBeInstanceOf(Date);
    expect(record?.resolvedAt).toEqual(record?.confirmedAt);
    // 账本新增分录与 disputeSettlementEntries 逐条一致（去掉仓库生成的 id）。
    const assignment = (await state.repo!.getAssignment(assignmentId))!;
    const job = (await state.repo!.getJob(assignment.jobId))!;
    const expected = disputeSettlementEntries({
      kind: "split",
      workerBps: 3_000,
      job,
      assignment,
      at: record!.confirmedAt!,
    });
    const actual = (await state.repo!.listLedgerEntries()).map(
      ({ id: _id, ...rest }) => rest,
    );
    expect(actual).toEqual(expected);
  });

  // 门面的同人检查排在「已确认」判断之前（#1632 验收的后续）：裁决已被
  // 另一位 finance 确认结案后，提交人本人再 POST confirm 得到的仍是 403
  //（不是 409），同样不写账、不改记录。页面上已结案就没有确认入口，这条
  // 路径只有绕过页面才走得到。
  it("裁决被另一位 finance 确认结案后，提交人本人再 POST（intent=confirm）：仍是 403，账本与记录不变", async () => {
    const { route } = await loadRoute();
    const submitter = await financeCookie();
    const { assignmentId } = await seedPendingFinance(
      route,
      "payWorker",
      undefined,
      submitter,
    );
    const otherFinance = await otherFinanceCookie();
    const page = await route.loader(
      loaderArgs(assignmentId, { Cookie: otherFinance }),
    );
    const confirmed = await route.action(
      actionArgs(assignmentId, confirmForm(pendingSubmittedAtOf(page)), {
        Cookie: otherFinance,
      }),
    );
    expect((confirmed as Response).status).toBe(302);
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const recordBefore = await disputeRecord(assignmentId);
    expect(recordBefore?.submittedBy).toBe("operator-1");
    expect(recordBefore?.confirmedBy).toBe("operator-3");

    // 提交时刻是路由层的表单校验（409 前的 400），core 又先按它做防ABA
    // 比对（#2395，对不上是 409 不是 403），再排同人检查：所以这里带
    // 记录里真实的提交时刻，让请求越过比对、落到同人检查上。提交时刻
    // 对不上（旧页面）的 409 由下面的 it.each 覆盖。
    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          assignmentId,
          verdictForm({
            intent: "confirm",
            omitPercent: true,
            submittedAt: recordBefore!.submittedAt!.toISOString(),
          }),
          { Cookie: submitter },
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    await expectLedgerUnchanged(ledgerBefore);
    expect(await disputeRecord(assignmentId)).toEqual(recordBefore);
  });

  // 已结案后确认仍带可解析的提交时刻（结案后 loader 下发 null，这里用
  // 任意合法值）：路由的表单校验放行，409 由 core 的「已确认」给出。
  it.each([
    [
      "payWorker",
      () => verdictForm({ intent: "payWorker", omitPercent: true }),
    ],
    [
      "refundRequester",
      () => verdictForm({ intent: "refundRequester", omitPercent: true }),
    ],
    ["split", () => verdictForm({ intent: "split", workerPercent: "30" })],
    [
      "confirm",
      () =>
        verdictForm({
          intent: "confirm",
          omitPercent: true,
          submittedAt: "2026-01-01T00:00:00.000Z",
        }),
    ],
    ["rejectVerdict", () => rejectForm()],
  ])(
    "已结案后再 POST intent=%s：409 conflict，账本与原裁决不变",
    async (_label, makeBody) => {
      const { route } = await loadRoute();
      const { assignmentId } = await seedPendingFinance(route, "payWorker");
      const finance = await financeCookie();
      const pending = await route.loader(
        loaderArgs(assignmentId, { Cookie: finance }),
      );
      await route.action(
        actionArgs(assignmentId, confirmForm(pendingSubmittedAtOf(pending)), {
          Cookie: finance,
        }),
      );
      const ledgerBefore = await state.repo!.listLedgerEntries();
      const beforeRecord = await disputeRecord(assignmentId);

      const result = await route.action(
        actionArgs(assignmentId, makeBody(), { Cookie: finance }),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(409);
      expect((result as { data?: { error?: string } }).data?.error).toBe(
        "conflict",
      );
      await expectLedgerUnchanged(ledgerBefore);
      expect(await disputeRecord(assignmentId)).toEqual(beforeRecord);
    },
  );

  // —— 驳回待确认裁决（#2397）：只有 finance 能驳回（命令层
  // denyIfNotFinance），驳回人不能是提交人本人（与确认同一条四眼规则）。
  // 驳回后 Dispute 回到未裁决、资金类裁决表单重新出现；账本与状态不变。
  // 已确认、未提交或已被别人驳回时 409 且什么都不写。
  it("finance 驳回待确认裁决：302 回本页，裁决回到未裁决、资金类裁决表单重新出现，账本不变", async () => {
    const { route } = await loadRoute();
    const { assignmentId } = await seedPendingFinance(route, "split", "30");
    const finance = await financeCookie();
    const pending = await route.loader(
      loaderArgs(assignmentId, { Cookie: finance }),
    );
    const ledgerBefore = await state.repo!.listLedgerEntries();

    // 原因照用户输入带首尾空白提交（页面不预先 trim，规则只在服务端一份）。
    const response = await route.action(
      actionArgs(
        assignmentId,
        rejectForm(pendingSubmittedAtOf(pending), `  ${REJECT_REASON}  `),
        { Cookie: finance },
      ),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    expect((response as Response).headers.get("Location")).toBe(
      `/operator/disputes/${assignmentId}`,
    );
    await expectLedgerUnchanged(ledgerBefore);
    // 驳回留痕带上原因（#3814）：存 trim 后的原文。
    expect(state.disputeStore!.allVerdictRejections()).toEqual([
      expect.objectContaining({
        assignmentId,
        verdictKind: "split",
        rejectedBy: "operator-1",
        reason: REJECT_REASON,
      }),
    ]);
    // 记录回到未裁决：裁决内容与提交留痕清掉，Assignment 仍 disputed。
    const record = await disputeRecord(assignmentId);
    expect(record?.verdictKind).toBeUndefined();
    expect(record?.workerBps).toBeUndefined();
    expect(record?.submittedBy).toBeUndefined();
    expect(record?.submittedAt).toBeUndefined();
    expect(record?.confirmedAt).toBeUndefined();
    expect((await state.repo!.getAssignment(assignmentId))!.status).toBe(
      "disputed",
    );
    // 驳回后 loader 再看：未裁决、可重新提交（资金类裁决表单出现）、
    // 提交时刻不下发。
    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: finance }),
    );
    expect(data.ruling.status).toBe("none");
    expect(data.canSubmitVerdict).toBe(true);
    expect(data.ruling.submittedAtIso).toBeNull();
  });

  it.each([PAGE_URL, DATA_URL])(
    "general POST %s（intent=rejectVerdict）：抛出 403，账本不变，Dispute 仍待确认",
    async (url) => {
      const { route } = await loadRoute();
      // 提交人是 finance（operator-1）：general 的 403 必须由 finance 权
      // 限检查挡下（#2413），不能靠四眼原则——提交人是 general 自己的话，
      // core 先比对提交时刻再做四眼检查，撤掉 denyIfNotFinance 后用假时
      // 刻只会得 409，拦不住权限回归。
      const { assignmentId, general } = await seedPendingFinance(
        route,
        "payWorker",
        undefined,
        await financeCookie(),
      );
      const ledgerBefore = await state.repo!.listLedgerEntries();

      // 驳回人 general 用页面拿到的真实提交时刻：撤掉权限检查后这里会得
      // 302（驳回成功），用例变红。
      const page = await route.loader(
        loaderArgs(assignmentId, { Cookie: general }),
      );

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            assignmentId,
            rejectForm(pendingSubmittedAtOf(page)),
            { Cookie: general },
            {
              url: `http://x/operator/disputes/${assignmentId}${url === DATA_URL ? ".data" : ""}`,
            },
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      await expectLedgerUnchanged(ledgerBefore);
      const record = await disputeRecord(assignmentId);
      expect(record?.verdictKind).toBe("payWorker");
      expect(record?.confirmedAt).toBeUndefined();
    },
  );

  it.each(
    [
      ["\"Finance\"（大小写不对）", "Finance"],
      ["\" finance \"（带空白）", " finance "],
      ["\"admin\"（非法值）", "admin"],
      ["null（空值）", null],
    ].flatMap(([label, permission]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, permission] as const),
    ),
  )(
    "权限列为 %s 的 Operator POST %s（intent=rejectVerdict）：按 general 处理，抛出 403，账本不变",
    async (_label, url, permission) => {
      const { route } = await loadRoute();
      const { assignmentId } = await seedPendingFinance(route);
      const dirtyCookie = await createOperator("operator-dirty", "+64219941098");
      const repo = state.repo!;
      const getUser = repo.getUser.bind(repo);
      vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
        const user = await getUser(id);
        return user === undefined
          ? user
          : { ...user, operatorPermission: permission as never };
      });
      const ledgerBefore = await state.repo!.listLedgerEntries();

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            assignmentId,
            rejectForm(),
            { Cookie: dirtyCookie },
            {
              url: `http://x/operator/disputes/${assignmentId}${url === DATA_URL ? ".data" : ""}`,
            },
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      await expectLedgerUnchanged(ledgerBefore);
      const record = await disputeRecord(assignmentId);
      expect(record?.verdictKind).toBe("payWorker");
    },
  );

  // 四眼原则（驳回与确认同一条规则）：提交人本人驳回自己提交的裁决得
  // 403，什么都不写。门禁在 core（DisputeSelfConfirmationError），路由层
  // 映射成 403 而不是 500。
  it.each([PAGE_URL, DATA_URL])(
    "提交人本人（finance）POST %s（intent=rejectVerdict）：抛出 403，账本不变，Dispute 仍待确认",
    async (url) => {
      const { route } = await loadRoute();
      const submitter = await financeCookie();
      const { assignmentId } = await seedPendingFinance(
        route,
        "payWorker",
        undefined,
        submitter,
      );
      // 页面带读到的那次提交时刻（#2407）：守卫比对通过后才轮到四眼检查
      const pending = await route.loader(
        loaderArgs(assignmentId, { Cookie: submitter }),
      );
      const ledgerBefore = await state.repo!.listLedgerEntries();
      const recordBefore = await disputeRecord(assignmentId);
      expect(recordBefore?.submittedBy).toBe("operator-1");

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            assignmentId,
            rejectForm(pendingSubmittedAtOf(pending)),
            { Cookie: submitter },
            {
              url: `http://x/operator/disputes/${assignmentId}${url === DATA_URL ? ".data" : ""}`,
            },
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      await expectLedgerUnchanged(ledgerBefore);
      expect(await disputeRecord(assignmentId)).toEqual(recordBefore);
    },
  );

  // Worker / Requester 直接 POST 驳回同样 403（.data 请求与页面请求
  // 走同一个 action，门禁不能只挡页面）。
  it.each(
    (
      [
        ["Worker", () => loginExisting("worker-1")],
        ["Requester", () => loginExisting("requester-1")],
      ] as Array<[string, () => Promise<string>]>
    ).flatMap(([label, login]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, login] as const),
    ),
  )("%s POST %s（intent=rejectVerdict）：403，不写库", async (_label, url, login) => {
    const { route } = await loadRoute();
    const { assignmentId } = await seedPendingFinance(route);
    const cookie = await login();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          assignmentId,
          rejectForm(),
          { Cookie: cookie },
          {
            url: `http://x/operator/disputes/${assignmentId}${url === DATA_URL ? ".data" : ""}`,
          },
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    await expectLedgerUnchanged(ledgerBefore);
  });

  it("裁决还没提交（disputed、无裁决）就驳回：409 conflict，账本不变，仍可提交裁决", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const finance = await financeCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(assignmentId, rejectForm(), { Cookie: finance }),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "conflict",
    );
    await expectLedgerUnchanged(ledgerBefore);
    expect(await disputeRecord(assignmentId)).toBeUndefined();
    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: finance }),
    );
    expect(data.ruling.status).toBe("none");
    expect(data.canSubmitVerdict).toBe(true);
  });

  it("裁决已被另一位 finance 驳回后再驳回：409 conflict，账本不变", async () => {
    const { route } = await loadRoute();
    const { assignmentId } = await seedPendingFinance(route, "payWorker");
    const otherFinance = await otherFinanceCookie();
    const finance = await financeCookie();
    const pending = await route.loader(
      loaderArgs(assignmentId, { Cookie: otherFinance }),
    );
    // 第一位财务先驳回：记录回到未裁决。
    const first = await route.action(
      actionArgs(
        assignmentId,
        rejectForm(pendingSubmittedAtOf(pending)),
        { Cookie: otherFinance },
      ),
    );
    expect((first as Response).status).toBe(302);
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const recordBefore = await disputeRecord(assignmentId);
    expect(recordBefore?.verdictKind).toBeUndefined();

    const result = await route.action(
      actionArgs(assignmentId, rejectForm(), { Cookie: finance }),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "conflict",
    );
    await expectLedgerUnchanged(ledgerBefore);
    expect(await disputeRecord(assignmentId)).toEqual(recordBefore);
  });

  // 旧页面确认（#2397 防ABA）：页面打开后裁决被驳回并重新提交，用旧
  // 页面带的提交时刻确认得 409、不写账——core 按调用方读到的提交记账。
  it("页面打开后裁决被驳回并重新提交，用旧页面带的提交时刻确认：409 conflict，账本不变", async () => {
    const { route } = await loadRoute();
    const { assignmentId, general } = await seedPendingFinance(route);
    const finance = await financeCookie();
    const stalePage = await route.loader(
      loaderArgs(assignmentId, { Cookie: general }),
    );
    const staleSubmittedAt = pendingSubmittedAtOf(stalePage);

    // finance 驳回，general 推进时间后重新提交（同一毫秒的重新提交与被
    // 驳回那次提交时刻相同，getServerDisputes 每次请求新建
    // FakeClock(new Date())，不推进时间拦不住旧页面）。
    await route.action(
      actionArgs(assignmentId, rejectForm(staleSubmittedAt), {
        Cookie: finance,
      }),
    );
    const advanced = new Date(Date.now() + 5_000);
    vi.useFakeTimers();
    vi.setSystemTime(advanced);
    try {
      await route.action(
        actionArgs(
          assignmentId,
          verdictForm({ intent: "payWorker", omitPercent: true }),
          { Cookie: general },
        ),
      );
      const record = await disputeRecord(assignmentId);
      expect(record?.submittedAt).toEqual(advanced);
      const ledgerBefore = await state.repo!.listLedgerEntries();

      const result = await route.action(
        actionArgs(assignmentId, confirmForm(staleSubmittedAt), {
          Cookie: finance,
        }),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(409);
      expect((result as { data?: { error?: string } }).data?.error).toBe(
        "conflict",
      );
      await expectLedgerUnchanged(ledgerBefore);
      expect(record).toEqual(await disputeRecord(assignmentId));
      expect(record?.confirmedAt).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 确认表单的提交时刻是页面渲染的隐藏字段：缺失或不是合法时刻都在进
  // core 之前 400（与本文件其他坏表单一致），没有任何副作用。
  it.each([
    ["缺 submittedAt", undefined],
    ["submittedAt 为空串", ""],
    ["submittedAt 不是日期", "not-a-date"],
  ] as Array<[string, string | undefined]>)(
    "确认表单%s：400 invalidSubmittedAt，不写账、不结案",
    async (_label, submittedAt) => {
      const { route } = await loadRoute();
      const { assignmentId } = await seedPendingFinance(route, "payWorker");
      const finance = await financeCookie();
      const ledgerBefore = await state.repo!.listLedgerEntries();

      const result = await route.action(
        actionArgs(
          assignmentId,
          verdictForm({
            intent: "confirm",
            omitPercent: true,
            ...(submittedAt === undefined ? {} : { submittedAt }),
          }),
          { Cookie: finance },
        ),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(400);
      expect(
        (result as { data?: { error?: string } }).data?.error,
      ).toBe("invalidSubmittedAt");
      await expectLedgerUnchanged(ledgerBefore);
      const record = await disputeRecord(assignmentId);
      expect(record?.verdictKind).toBe("payWorker");
      expect(record?.confirmedAt).toBeUndefined();
    },
  );

  // 重复键与非字符串值（#2413）：路由用 getAll 解析，要求恰好一个字符串
  // 值。重复键的第一个值用页面读到的真实时刻——回退成 form.get 只取第
  // 一个值时会被接受并得 302，用例变红；File 值挡非字符串值混进解析。
  it("确认表单 submittedAt 带两个合法时刻（第一个是页面真实值）：400 invalidSubmittedAt，不写账、不结案", async () => {
    const { route } = await loadRoute();
    const { assignmentId } = await seedPendingFinance(route, "payWorker");
    const finance = await financeCookie();
    const page = await route.loader(
      loaderArgs(assignmentId, { Cookie: finance }),
    );
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({
          intent: "confirm",
          omitPercent: true,
          submittedAtRaw: [
            pendingSubmittedAtOf(page),
            "2026-01-02T00:00:00.000Z",
          ],
        }),
        { Cookie: finance },
      ),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(400);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "invalidSubmittedAt",
    );
    await expectLedgerUnchanged(ledgerBefore);
    const record = await disputeRecord(assignmentId);
    expect(record?.verdictKind).toBe("payWorker");
    expect(record?.confirmedAt).toBeUndefined();
  });

  it("确认表单 submittedAt 是 File：400 invalidSubmittedAt，不写账、不结案", async () => {
    const { route } = await loadRoute();
    const { assignmentId } = await seedPendingFinance(route, "payWorker");
    const finance = await financeCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({
          intent: "confirm",
          omitPercent: true,
          submittedAtRaw: [
            new File(["2026-01-01T00:00:00.000Z"], "t.txt"),
          ],
        }),
        { Cookie: finance },
      ),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(400);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "invalidSubmittedAt",
    );
    await expectLedgerUnchanged(ledgerBefore);
    const record = await disputeRecord(assignmentId);
    expect(record?.verdictKind).toBe("payWorker");
    expect(record?.confirmedAt).toBeUndefined();
  });

  // 旧页面驳回（#2407 防ABA，与确认同一条防护）：页面打开后裁决被驳回
  // 并重新提交，用旧页面带的提交时刻驳回得 409、不写留痕——core 按调
  // 用方读到的提交驳回。
  it("页面打开后裁决被驳回并重新提交，用旧页面带的提交时刻驳回：409 conflict，记录与驳回留痕不变", async () => {
    const { route } = await loadRoute();
    const { assignmentId, general } = await seedPendingFinance(route);
    const finance = await financeCookie();
    const stalePage = await route.loader(
      loaderArgs(assignmentId, { Cookie: general }),
    );
    const staleSubmittedAt = pendingSubmittedAtOf(stalePage);
    // finance 驳回，general 推进时间后重新提交（同一毫秒的重新提交与被
    // 驳回那次提交时刻相同，getServerDisputes 每次请求新建
    // FakeClock(new Date())，不推进时间拦不住旧页面）。
    await route.action(
      actionArgs(assignmentId, rejectForm(staleSubmittedAt), {
        Cookie: finance,
      }),
    );
    const advanced = new Date(Date.now() + 5_000);
    vi.useFakeTimers();
    vi.setSystemTime(advanced);
    try {
      await route.action(
        actionArgs(
          assignmentId,
          verdictForm({ intent: "payWorker", omitPercent: true }),
          { Cookie: general },
        ),
      );
      const record = await disputeRecord(assignmentId);
      expect(record?.submittedAt).toEqual(advanced);
      expect(record?.confirmedAt).toBeUndefined();
      const ledgerBefore = await state.repo!.listLedgerEntries();
      // 留痕此刻只有 finance 那次驳回
      const trailsBefore = state.disputeStore!.allVerdictRejections();
      expect(trailsBefore).toHaveLength(1);
      expect(trailsBefore[0]).toMatchObject({
        verdictKind: "payWorker",
        rejectedBy: "operator-1",
      });

      const result = await route.action(
        actionArgs(assignmentId, rejectForm(staleSubmittedAt), {
          Cookie: finance,
        }),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(409);
      expect((result as { data?: { error?: string } }).data?.error).toBe(
        "conflict",
      );
      await expectLedgerUnchanged(ledgerBefore);
      // 记录不变：仍是重新提交的那笔、待确认；留痕只多了 finance 那一次
      // 驳回，失败驳回不写
      expect(record).toEqual(await disputeRecord(assignmentId));
      expect(state.disputeStore!.allVerdictRejections()).toEqual(trailsBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  // 驳回表单的提交时刻与确认同一个隐藏字段（#2407）：缺失或不是合法
  // 时刻都在进 core 之前 400（与本文件其他坏表单一致），没有任何副作用。
  // 这组表单都不带原因（#3814 起必填）：先报 invalidSubmittedAt 而不是
  // 原因的错误码，锁住「提交时刻先于原因」的检查顺序（e2e 的裸表单用例
  // 靠它）。
  it.each([
    ["缺 submittedAt", undefined],
    ["submittedAt 为空串", ""],
    ["submittedAt 不是日期", "not-a-date"],
  ] as Array<[string, string | undefined]>)(
    "驳回表单%s：400 invalidSubmittedAt，不写账、不驳回",
    async (_label, submittedAt) => {
      const { route } = await loadRoute();
      const { assignmentId } = await seedPendingFinance(route, "payWorker");
      const finance = await financeCookie();
      const ledgerBefore = await state.repo!.listLedgerEntries();
      const fields: Parameters<typeof verdictForm>[0] = {
        intent: "rejectVerdict",
        omitPercent: true,
        ...(submittedAt === undefined ? {} : { submittedAt }),
      };

      const result = await route.action(
        actionArgs(assignmentId, verdictForm(fields), { Cookie: finance }),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(400);
      expect(
        (result as { data?: { error?: string } }).data?.error,
      ).toBe("invalidSubmittedAt");
      await expectLedgerUnchanged(ledgerBefore);
      const record = await disputeRecord(assignmentId);
      expect(record?.verdictKind).toBe("payWorker");
      expect(record?.submittedAt).toBeDefined();
      expect(state.disputeStore!.allVerdictRejections()).toEqual([]);
    },
  );

  // 重复键与非字符串值（#2413，写法同上面确认那组）：路由用 getAll 解析，
  // 要求恰好一个字符串值。重复键的第一个值用页面读到的真实时刻——回退成
  // form.get 只取第一个值时会被接受并得 302，用例变红；File 值挡非字符
  // 串值混进解析。
  it("驳回表单 submittedAt 带两个合法时刻（第一个是页面真实值）：400 invalidSubmittedAt，不写账、不驳回", async () => {
    const { route } = await loadRoute();
    const { assignmentId } = await seedPendingFinance(route, "payWorker");
    const finance = await financeCookie();
    const page = await route.loader(
      loaderArgs(assignmentId, { Cookie: finance }),
    );
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({
          intent: "rejectVerdict",
          omitPercent: true,
          submittedAtRaw: [
            pendingSubmittedAtOf(page),
            "2026-01-02T00:00:00.000Z",
          ],
        }),
        { Cookie: finance },
      ),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(400);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "invalidSubmittedAt",
    );
    await expectLedgerUnchanged(ledgerBefore);
    const record = await disputeRecord(assignmentId);
    expect(record?.verdictKind).toBe("payWorker");
    expect(record?.submittedAt).toBeDefined();
    expect(state.disputeStore!.allVerdictRejections()).toEqual([]);
  });

  it("驳回表单 submittedAt 是 File：400 invalidSubmittedAt，不写账、不驳回", async () => {
    const { route } = await loadRoute();
    const { assignmentId } = await seedPendingFinance(route, "payWorker");
    const finance = await financeCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({
          intent: "rejectVerdict",
          omitPercent: true,
          submittedAtRaw: [new File(["2026-01-01T00:00:00.000Z"], "t.txt")],
        }),
        { Cookie: finance },
      ),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(400);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "invalidSubmittedAt",
    );
    await expectLedgerUnchanged(ledgerBefore);
    const record = await disputeRecord(assignmentId);
    expect(record?.verdictKind).toBe("payWorker");
    expect(record?.submittedAt).toBeDefined();
    expect(state.disputeStore!.allVerdictRejections()).toEqual([]);
  });

  // —— 驳回原因必填（#3814，#3673 决定 A）：去掉首尾空白后 1～500 字的
  // 单行文本。原因不合法时在查单、进 core 之前 400 字段错误，并回显
  // echo.intent（页面据此把提示放到财务确认卡片上）；不写驳回记录、不
  // 写审计，裁决仍待确认、账本不动。每类不可信输入一个 it.each
  //（app/test/malicious-inputs.ts）；表单里装不进非字符串（FormData 会
  // 把别的类型转成字符串），nonStrings 的对应物是缺字段、重复键与 File。
  // verdictForm 的参数带默认值，Parameters 推出来是可选的：直接取 [0] 会
  // 带上 undefined（keyof 成了 never），所以先 Required 再取。
  type RejectReasonFields = Partial<
    Pick<
      Required<Parameters<typeof verdictForm>>[0],
      "reason" | "reasonRaw"
    >
  >;

  /** 用给定的原因字段驳回，断言被 400 挡下且没有任何副作用。 */
  async function expectRejectReasonRejected(
    route: Awaited<ReturnType<typeof loadRoute>>["route"],
    fields: RejectReasonFields,
    expectedError: string,
  ): Promise<void> {
    const { assignmentId } = await seedPendingFinance(route, "payWorker");
    const finance = await financeCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const recordBefore = await disputeRecord(assignmentId);
    expect(recordBefore?.verdictKind).toBe("payWorker");
    // 造数那一步提交裁决已写过审计：后面断言的是「条数与内容都不再变」。
    const auditBefore = await state.audit!.list({}, { page: 1, pageSize: 100 });
    expect(auditBefore.rows.length).toBeGreaterThan(0);

    const result = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({
          intent: "rejectVerdict",
          omitPercent: true,
          submittedAt: "2026-01-01T00:00:00.000Z",
          ...fields,
        }),
        { Cookie: finance },
      ),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(400);
    expect((result as { data?: unknown }).data).toEqual({
      error: expectedError,
      echo: { intent: "rejectVerdict", workerPercent: "", badFaithChecked: false },
    });
    await expectLedgerUnchanged(ledgerBefore);
    // 裁决仍待确认：记录一字未动，页面读到的仍是待财务确认。
    expect(await disputeRecord(assignmentId)).toEqual(recordBefore);
    const page = await route.loader(
      loaderArgs(assignmentId, { Cookie: finance }),
    );
    expect(page.ruling.status).toBe("pendingFinance");
    expect(state.disputeStore!.allVerdictRejections()).toEqual([]);
    expect(await state.audit!.list({}, { page: 1, pageSize: 100 })).toEqual(
      auditBefore,
    );
  }

  it.each(
    controlChars.map(
      ({ label, value }) =>
        [label, { reason: value }, "invalidCharacters"] as const,
    ),
  )(
    "驳回原因是控制字符（%s）：400 invalidCharacters，不写驳回记录、不写审计",
    async (_label, fields, expectedError) => {
      const { route } = await loadRoute();
      await expectRejectReasonRejected(route, fields, expectedError);
    },
  );

  /** 共用用例集 emptyAndLong 各条的预期错误码（按 label 取，不从输入推）。 */
  const EMPTY_AND_LONG_ERRORS: Record<string, string> = {
    空串: "required",
    // 「只有空白」是 " \t "，带 TAB：控制字符先于判空（同 core）。
    只有空白: "invalidCharacters",
    "超长串（10k 字符）": "tooLong",
  };

  /** 按 label 取预期错误码；共用用例集改了 label 会直接抛错，不会悄悄跳过。 */
  function emptyAndLongError(label: string): string {
    const expected = EMPTY_AND_LONG_ERRORS[label];
    if (expected === undefined) {
      throw new Error(`共用用例集里没有「${label}」这一条`);
    }
    return expected;
  }

  it.each(
    emptyAndLong.map(
      ({ label, value }) =>
        [label, { reason: value }, emptyAndLongError(label)] as const,
    ),
  )(
    "驳回原因（%s）：400 字段错误，不写驳回记录、不写审计",
    async (_label, fields, expectedError) => {
      const { route } = await loadRoute();
      await expectRejectReasonRejected(route, fields, expectedError);
    },
  );

  it.each([
    ["只有空格", { reason: "    " }],
    ["只有不间断空格", { reason: "  " }],
    ["只有全角空格", { reason: "　　" }],
  ] as const)(
    "驳回原因%s：trim 后是空串，400 required，不写驳回记录、不写审计",
    async (_label, fields) => {
      const { route } = await loadRoute();
      await expectRejectReasonRejected(route, fields, "required");
    },
  );

  // 非字符串（nonStrings）在表单层的对应物：缺字段、重复键、File 值。
  // 缺字段必须挡：core 把不带原因当「不带原因的驳回」放行，必填只能在
  // 路由层成立。重复键的两个值都是合法原因——回退成 form.get 只取第一
  // 个值时会被接受并得 302，用例变红。
  it.each([
    ["缺 reason 字段", {}],
    ["reason 带两个合法值", { reasonRaw: [REJECT_REASON, REJECT_REASON] }],
    [
      "reason 是 File",
      { reasonRaw: [new File([REJECT_REASON], "reason.txt")] },
    ],
  ] as const)(
    "驳回原因%s：400 required，不写驳回记录、不写审计",
    async (_label, fields) => {
      const { route } = await loadRoute();
      await expectRejectReasonRejected(route, fields, "required");
    },
  );
});

describe("/operator/disputes/:assignmentId action：裁决表单的「恶意发起」勾选（#1323）", () => {
  /** action 的请求参数：POST 表单，Origin 默认同站（写法同上面的 #1293 describe）。 */
  function actionArgs(
    assignmentId: string,
    body: BodyInit,
    headers: Record<string, string> = {},
    options: { url?: string; noOrigin?: boolean } = {},
  ): Route.ActionArgs {
    const base: Record<string, string> = options.noOrigin
      ? {}
      : { Origin: "http://x" };
    return {
      request: new Request(
        options.url ?? `http://x/operator/disputes/${assignmentId}`,
        { method: "post", body, headers: { ...base, ...headers } },
      ),
      params: { assignmentId },
      context: {},
    } as Route.ActionArgs;
  }

  async function generalCookie(): Promise<string> {
    return createOperator("operator-2", "+64210000005", "general");
  }

  async function financeCookie(): Promise<string> {
    return createOperator("operator-1", "+64210000004", "finance");
  }

  /** 打标记不动账（账要等财务确认才写）：成功与拒绝路径账本都必须原样。 */
  async function expectLedgerUnchanged(
    before: Awaited<ReturnType<InMemoryRepository["listLedgerEntries"]>>,
  ): Promise<void> {
    expect(await state.repo!.listLedgerEntries()).toEqual(before);
  }

  /** 当前 Dispute 记录（经 mocked 的 getServerDisputes）。 */
  async function disputeRecord(assignmentId: string) {
    const { getServerDisputes } = await import("../core/marketplace.server");
    return getServerDisputes().get(assignmentId);
  }

  /** Requester 的 Bad-faith Flag 事件（经与 store 同源的 facade 读回）。 */
  async function badFaithEvents(requesterId: string) {
    const { getServerDisputes } = await import("../core/marketplace.server");
    return getServerDisputes().badFaithFlagEventsFor(requesterId);
  }

  /** 勾选并填理由的表单体（omitPercent 按裁决种类定）。 */
  function flaggedForm(intent: string, workerPercent?: string): FormData {
    return verdictForm({
      intent,
      omitPercent: workerPercent === undefined,
      workerPercent,
      badFaith: true,
      badFaithReason: "Keeps rejecting finished work to dodge payment",
    });
  }

  it("general 勾选并填理由提交全付 Worker：302，裁决留痕，requester-1 恰好多一条 flag 事件", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const response = await route.action(
      actionArgs(assignmentId, flaggedForm("payWorker"), { Cookie: cookie }),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    // 裁决照常留痕；flag 事件恰好一条，对象 / 来源单 / 操作人 / 理由都对。
    const record = await disputeRecord(assignmentId);
    expect(record?.verdictKind).toBe("payWorker");
    expect(record?.submittedBy).toBe("operator-2");
    const events = await badFaithEvents("requester-1");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      requesterId: "requester-1",
      action: "flag",
      assignmentId,
      operatorId: "operator-2",
      reason: "Keeps rejecting finished work to dodge payment",
      at: expect.any(Date),
    });
    // 打标记不动账（账要等财务确认才写）。
    await expectLedgerUnchanged(ledgerBefore);
    // 别的 Requester 没有事件。
    expect(await badFaithEvents("worker-1")).toEqual([]);
  });

  it("finance 勾选并填理由提交全退 Requester：同样产生 flag 事件（打标记不区分权限档位，ADR 0006）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await financeCookie();

    const response = await route.action(
      actionArgs(assignmentId, flaggedForm("refundRequester"), {
        Cookie: cookie,
      }),
    );

    expect((response as Response).status).toBe(302);
    const record = await disputeRecord(assignmentId);
    expect(record?.verdictKind).toBe("refundRequester");
    const events = await badFaithEvents("requester-1");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      requesterId: "requester-1",
      action: "flag",
      assignmentId,
      operatorId: "operator-1",
    });
  });

  it("勾选但没填理由：400 required，回填勾选与裁决选项，裁决与事件都不写", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent: "payWorker", omitPercent: true, badFaith: true }),
        { Cookie: cookie },
      ),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(400);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "required",
    );
    // 回填：勾选状态与裁决选项都保留。
    expect(
      (result as { data?: { echo?: Record<string, unknown> } }).data?.echo,
    ).toEqual({
      intent: "payWorker",
      workerPercent: "",
      badFaithChecked: true,
    });
    // 裁决与 flag 事件都不写，账本原样。
    expect(await disputeRecord(assignmentId)).toBeUndefined();
    expect(await badFaithEvents("requester-1")).toEqual([]);
    await expectLedgerUnchanged(ledgerBefore);
  });

  it.each([
    // 全部在路由层按错误码拒下（#2175，parseStrictText 先剥不可见字符
    // 再 trim 判空，单行文本连 TAB / LF / CR 一起拒），不再交给 core
    // 兜底回笼统提示。
    ["只有空白", " \t ", "required"],
    ["超过 500 字符", "x".repeat(501), "tooLong"],
    ["含 NUL", "dodges\u0000payment", "invalidCharacters"],
    ["含 DEL", "dodges\u007fpayment", "invalidCharacters"],
    ["含 TAB（夹在中间）", "dodges\tpayment", "invalidCharacters"],
    ["含 LF（夹在中间）", "dodges\npayment", "invalidCharacters"],
    ["含 CR（夹在中间）", "dodges\rpayment", "invalidCharacters"],
  ])(
    "勾选但理由不合法（%s）：400 %s，裁决与事件都不写",
    async (_label, reason, expectedError) => {
      const { route } = await loadRoute();
      const assignmentId = await seedDisputedAssignment();
      const cookie = await generalCookie();
      const ledgerBefore = await state.repo!.listLedgerEntries();

      const result = await route.action(
        actionArgs(
          assignmentId,
          verdictForm({
            intent: "refundRequester",
            omitPercent: true,
            badFaith: true,
            badFaithReason: reason,
          }),
          { Cookie: cookie },
        ),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(400);
      // 错误码本身即断言：文案键的映射归 bad-faith-reason.test.ts
      //（#1324 拆 3/3 后这里是错误码对错误码，不在路由测试里绕文案键）。
      expect(
        (result as { data?: { error?: string } }).data?.error,
      ).toBe(expectedError);
      expect(
        (result as { data?: { echo?: Record<string, unknown> } }).data?.echo,
      ).toEqual({
        intent: "refundRequester",
        workerPercent: "",
        badFaithChecked: true,
      });
      expect(await disputeRecord(assignmentId)).toBeUndefined();
      expect(await badFaithEvents("requester-1")).toEqual([]);
      await expectLedgerUnchanged(ledgerBefore);
    },
  );

  it.each([
    ["缺键", undefined],
    ["重复键", ["a", "b"]],
  ] as Array<[string, Array<string> | undefined]>)(
    "裁决表单的理由键是%s（勾选着但非字符串）：按必填 400，裁决与事件都不写",
    async (_label, raw) => {
      const { route } = await loadRoute();
      const assignmentId = await seedDisputedAssignment();
      const cookie = await generalCookie();
      const ledgerBefore = await state.repo!.listLedgerEntries();

      // verdictForm 只会 set 理由键；缺键 / 重复键在这里手工拼。
      const form = new FormData();
      form.set("intent", "payWorker");
      form.set("workerPercent", "30");
      form.set("badFaith", "on");
      if (raw !== undefined) {
        for (const value of raw) {
          form.append("badFaithReason", value);
        }
      }

      const result = await route.action(
        actionArgs(assignmentId, form, { Cookie: cookie }),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(400);
      expect((result as { data?: { error?: string } }).data?.error).toBe(
        "required",
      );
      expect(await disputeRecord(assignmentId)).toBeUndefined();
      expect(await badFaithEvents("requester-1")).toEqual([]);
      await expectLedgerUnchanged(ledgerBefore);
    },
  );

  it("裁决理由带首尾空白：flag 事件入库为 trim 后的值", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();

    const response = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({
          intent: "payWorker",
          omitPercent: true,
          badFaith: true,
          badFaithReason: "  Keeps rejecting finished work to dodge payment  ",
        }),
        { Cookie: cookie },
      ),
    );

    expect((response as Response).status).toBe(302);
    const events = await badFaithEvents("requester-1");
    expect(events).toHaveLength(1);
    expect(events[0]?.reason).toBe(
      "Keeps rejecting finished work to dodge payment",
    );
  });

  it("未勾选时提交（理由框有内容也一样）：裁决照常提交，不产生 flag 事件", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();

    const response = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({
          intent: "payWorker",
          omitPercent: true,
          badFaithReason: "Keeps rejecting finished work to dodge payment",
        }),
        { Cookie: cookie },
      ),
    );

    expect((response as Response).status).toBe(302);
    const record = await disputeRecord(assignmentId);
    expect(record?.verdictKind).toBe("payWorker");
    expect(await badFaithEvents("requester-1")).toEqual([]);
  });

  it.each([
    ["重复键", ["on", "on"]],
    ["File 值", [new File(["on"], "bad-faith")]],
    ["别的值", ["yes"]],
    ["空串", [""]],
  ])(
    "badFaith 键是%s：按未勾选处理，裁决照常提交、不写事件",
    async (_label, raw) => {
      const { route } = await loadRoute();
      const assignmentId = await seedDisputedAssignment();
      const cookie = await generalCookie();

      const response = await route.action(
        actionArgs(
          assignmentId,
          verdictForm({
            intent: "payWorker",
            omitPercent: true,
            badFaithReason: "Keeps rejecting finished work to dodge payment",
            badFaithRaw: raw,
          }),
          { Cookie: cookie },
        ),
      );

      expect((response as Response).status).toBe(302);
      const record = await disputeRecord(assignmentId);
      expect(record?.verdictKind).toBe("payWorker");
      expect(await badFaithEvents("requester-1")).toEqual([]);
    },
  );

  it.each(
    (
      [
        ["Worker", () => loginExisting("worker-1")],
        ["Requester", () => loginExisting("requester-1")],
      ] as Array<[string, () => Promise<string>]>
    ).flatMap(([label, login]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, login] as const),
    ),
  )(
    "%s 带勾选和理由 POST %s：403，裁决与 flag 事件都不写",
    async (label, url, login) => {
      const { route } = await loadRoute();
      const assignmentId = await seedDisputedAssignment();
      const cookie = await login();
      const ledgerBefore = await state.repo!.listLedgerEntries();

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            assignmentId,
            flaggedForm("payWorker"),
            { Cookie: cookie },
            {
              url: `http://x/operator/disputes/${assignmentId}${url === DATA_URL ? ".data" : ""}`,
            },
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      await expectLedgerUnchanged(ledgerBefore);
      expect(await disputeRecord(assignmentId)).toBeUndefined();
      expect(await badFaithEvents("requester-1")).toEqual([]);
      expect((await state.repo!.getAssignment(assignmentId))!.status).toBe(
        "disputed",
      );
      void label;
    },
  );

  it.each([
    ["外站 Origin", { Origin: "https://evil.example" }, false],
    [
      "只带外站 Referer（无 Origin）",
      { Referer: "https://evil.example/x" },
      true,
    ],
    ["不带任何来源头", {}, true],
  ])(
    "跨站 POST（%s）带勾选和理由：403，裁决与 flag 事件都不写",
    async (_label, headers, noOrigin) => {
      const { route } = await loadRoute();
      const assignmentId = await seedDisputedAssignment();
      const cookie = await generalCookie();
      const ledgerBefore = await state.repo!.listLedgerEntries();

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            assignmentId,
            flaggedForm("payWorker"),
            { Cookie: cookie, ...headers },
            // 后两种连 actionArgs 默认补的同站 Origin 也不给。
            { noOrigin },
          ),
        ),
      );

      expect((caught as Response).status).toBe(403);
      await expectLedgerUnchanged(ledgerBefore);
      expect(await disputeRecord(assignmentId)).toBeUndefined();
      expect(await badFaithEvents("requester-1")).toEqual([]);
    },
  );

  it("按比例拆分并勾选、填理由：302，裁决记下 workerBps，requester-1 恰好一条 flag 事件（#2169 代理验收补充）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();

    const response = await route.action(
      actionArgs(assignmentId, flaggedForm("split", "30"), { Cookie: cookie }),
    );

    expect((response as Response).status).toBe(302);
    const record = await disputeRecord(assignmentId);
    expect(record?.verdictKind).toBe("split");
    expect(record?.workerBps).toBe(3000);
    const events = await badFaithEvents("requester-1");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: "flag", assignmentId });
  });

  it("伪造 rework 并带勾选与理由：照常要求返工，不产生 flag 事件（#2169 代理验收补充）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();

    const response = await route.action(
      actionArgs(assignmentId, flaggedForm("rework"), { Cookie: cookie }),
    );

    expect((response as Response).status).toBe(302);
    expect(await badFaithEvents("requester-1")).toEqual([]);
  });

  it("带勾选重复提交：第二次 409 conflict，flag 事件仍只有一条（#2169 代理验收补充）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();

    const first = await route.action(
      actionArgs(assignmentId, flaggedForm("payWorker"), { Cookie: cookie }),
    );
    expect((first as Response).status).toBe(302);

    const second = await route.action(
      actionArgs(assignmentId, flaggedForm("refundRequester"), {
        Cookie: cookie,
      }),
    );

    expect((second as { init?: ResponseInit }).init?.status).toBe(409);
    expect((second as { data?: { error?: string } }).data?.error).toBe(
      "conflict",
    );
    expect((await disputeRecord(assignmentId))?.verdictKind).toBe("payWorker");
    expect(await badFaithEvents("requester-1")).toHaveLength(1);
  });
});

// 撤销标记（#1324 拆 3/3，GLOSSARY「Bad-faith Flag」）：证据页在被标记
// 时出撤销表单（intent=revokeBadFaith，单行理由）。requesterId 由服务端
// 从 Assignment 取（组织单是 orgId，ADR 0007），不从表单读；理由校验在
// 路由层（parseStrictText 同一规则），「当前是否标记中」在存储层锁内判。
// general 与 finance 都能撤（不动钱，ADR 0006）；撤销是追加的审计事件，
// 不删不改旧记录；成功 PRG 回本页带撤销成功提示参数。
describe("/operator/disputes/:assignmentId action：撤销 Bad-faith 标记（#1324 拆 3/3）", () => {
  const FLAG_REASON = "Keeps rejecting finished work to dodge payment";
  const REVOKE_REASON = "Requester showed delivery photos, flag was mistaken";

  /** action 的请求参数：POST 表单，Origin 默认同站（写法同上面的 describe）。 */
  function actionArgs(
    assignmentId: string,
    body: BodyInit,
    headers: Record<string, string> = {},
    options: { url?: string; noOrigin?: boolean } = {},
  ): Route.ActionArgs {
    const base: Record<string, string> = options.noOrigin
      ? {}
      : { Origin: "http://x" };
    return {
      request: new Request(
        options.url ?? `http://x/operator/disputes/${assignmentId}`,
        { method: "post", body, headers: { ...base, ...headers } },
      ),
      params: { assignmentId },
      context: {},
    } as Route.ActionArgs;
  }

  async function generalCookie(): Promise<string> {
    return createOperator("operator-2", "+64210000005", "general");
  }

  async function financeCookie(): Promise<string> {
    return createOperator("operator-1", "+64210000004", "finance");
  }

  /** 打标记不动账（账要等财务确认才写）：成功与拒绝路径账本都必须原样。 */
  async function expectLedgerUnchanged(
    before: Awaited<ReturnType<InMemoryRepository["listLedgerEntries"]>>,
  ): Promise<void> {
    expect(await state.repo!.listLedgerEntries()).toEqual(before);
  }

  /** Requester 的 Bad-faith Flag 事件（经与 store 同源的 facade 读回）。 */
  async function badFaithEvents(requesterId: string) {
    const { getServerDisputes } = await import("../core/marketplace.server");
    return getServerDisputes().badFaithFlagEventsFor(requesterId);
  }

  /** 给这单 Requester 打标记（经 facade，随裁决落 flag 事件）。 */
  async function flagRequester(assignmentId: string, operatorId: string) {
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().submitMoneyVerdict(operatorId, assignmentId, {
      kind: "payWorker",
      badFaith: { reason: FLAG_REASON },
    });
  }

  /** 撤销表单体：固定 intent + 理由键（reason 缺省 = 缺键；raw 覆盖键值）。 */
  function revokeForm(
    fields: { reason?: string; raw?: Array<string | File> } = {},
  ): FormData {
    const form = new FormData();
    form.set("intent", "revokeBadFaith");
    if (fields.raw !== undefined) {
      for (const value of fields.raw) {
        form.append("badFaithReason", value);
      }
    } else if (fields.reason !== undefined) {
      form.set("badFaithReason", fields.reason);
    }
    return form;
  }

  it.each(
    (
      [
        ["Worker", () => loginExisting("worker-1")],
        ["Requester", () => loginExisting("requester-1")],
      ] as Array<[string, () => Promise<string>]>
    ).flatMap(([label, login]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, login] as const),
    ),
  )(
    "%s POST %s 撤销表单：403，事件不变、Assignment 仍 disputed",
    async (label, url, login) => {
      const { route } = await loadRoute();
      const assignmentId = await seedDisputedAssignment();
      await flagRequester(assignmentId, "operator-2");
      const cookie = await login();
      const eventsBefore = await badFaithEvents("requester-1");

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            assignmentId,
            revokeForm({ reason: REVOKE_REASON }),
            { Cookie: cookie },
            {
              url: `http://x/operator/disputes/${assignmentId}${url === DATA_URL ? ".data" : ""}`,
            },
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect(await badFaithEvents("requester-1")).toEqual(eventsBefore);
      expect((await state.repo!.getAssignment(assignmentId))!.status).toBe(
        "disputed",
      );
      void label;
    },
  );

  it.each([
    ["外站 Origin", { Origin: "https://evil.example" }, false],
    [
      "只带外站 Referer（无 Origin）",
      { Referer: "https://evil.example/x" },
      true,
    ],
    ["不带任何来源头", {}, true],
  ])(
    "跨站 POST 撤销表单（%s）：403，事件不变",
    async (_label, headers, noOrigin) => {
      const { route } = await loadRoute();
      const assignmentId = await seedDisputedAssignment();
      await flagRequester(assignmentId, "operator-2");
      const cookie = await generalCookie();

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            assignmentId,
            revokeForm({ reason: REVOKE_REASON }),
            { Cookie: cookie, ...headers },
            // 后两种连 actionArgs 默认补的同站 Origin 也不给。
            { noOrigin },
          ),
        ),
      );

      expect((caught as Response).status).toBe(403);
      expect(await badFaithEvents("requester-1")).toHaveLength(1);
    },
  );

  it("general 撤销：302 带成功提示参数，追加一条 revoke 事件（操作人、理由、发单方对），恰好 +1", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await flagRequester(assignmentId, "operator-1");
    const cookie = await generalCookie();
    // 基线在 action 之前取（代理验收：原来拿当前账本比当前账本，恒通过）。
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const response = await route.action(
      actionArgs(assignmentId, revokeForm({ reason: REVOKE_REASON }), {
        Cookie: cookie,
      }),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    expect((response as Response).headers.get("Location")).toBe(
      `/operator/disputes/${assignmentId}?badFaithRevoked=1`,
    );
    const events = await badFaithEvents("requester-1");
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      requesterId: "requester-1",
      action: "revoke",
      // 撤销事件不挂在某一单上（打标记时才有的 Assignment 关联）。
      assignmentId: null,
      operatorId: "operator-2",
      reason: REVOKE_REASON,
      at: expect.any(Date),
    });
    // 旧事件原样（追加，不删不改）。
    expect(events[0]).toMatchObject({
      action: "flag",
      operatorId: "operator-1",
      reason: FLAG_REASON,
    });
    await expectLedgerUnchanged(ledgerBefore);
  });

  it("撤销对象只从 Assignment 取：表单里伪造 requesterId / assignmentId 不起作用（代理验收）", async () => {
    const { route } = await loadRoute();
    const ownId = await seedDisputedAssignment();
    const otherId = await seedDisputedAssignment({}, {}, "requester-2");
    await flagRequester(ownId, "operator-1");
    await flagRequester(otherId, "operator-1");
    const cookie = await generalCookie();
    const form = revokeForm({ reason: REVOKE_REASON });
    form.set("requesterId", "requester-2");
    form.set("assignmentId", otherId);

    const response = await route.action(
      actionArgs(ownId, form, { Cookie: cookie }),
    );

    expect((response as Response).status).toBe(302);
    expect((await badFaithEvents("requester-1")).map((e) => e.action)).toEqual([
      "flag",
      "revoke",
    ]);
    expect((await badFaithEvents("requester-2")).map((e) => e.action)).toEqual([
      "flag",
    ]);
  });

  it("finance 撤销：同样成功（撤销不动钱，不设财务门槛，ADR 0006）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await flagRequester(assignmentId, "operator-2");
    const cookie = await financeCookie();

    const response = await route.action(
      actionArgs(assignmentId, revokeForm({ reason: REVOKE_REASON }), {
        Cookie: cookie,
      }),
    );

    expect((response as Response).status).toBe(302);
    const events = await badFaithEvents("requester-1");
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      action: "revoke",
      operatorId: "operator-1",
      reason: REVOKE_REASON,
    });
  });

  it("当前不在标记状态（从未标记）：409 revokeConflict，不写事件", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();

    const result = await route.action(
      actionArgs(assignmentId, revokeForm({ reason: REVOKE_REASON }), {
        Cookie: cookie,
      }),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "revokeConflict",
    );
    expect(await badFaithEvents("requester-1")).toEqual([]);
  });

  it("已撤销过再撤：同样 409 revokeConflict，事件仍只有两条", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await flagRequester(assignmentId, "operator-2");
    const cookie = await generalCookie();
    const first = await route.action(
      actionArgs(assignmentId, revokeForm({ reason: REVOKE_REASON }), {
        Cookie: cookie,
      }),
    );
    expect((first as Response).status).toBe(302);

    const second = await route.action(
      actionArgs(assignmentId, revokeForm({ reason: "Second try" }), {
        Cookie: cookie,
      }),
    );

    expect((second as { init?: ResponseInit }).init?.status).toBe(409);
    expect((second as { data?: { error?: string } }).data?.error).toBe(
      "revokeConflict",
    );
    const events = await badFaithEvents("requester-1");
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.action)).toEqual(["flag", "revoke"]);
  });

  it("理由不合法时 400 先于状态检查：没标记也回 400 required 而不是 409，不写事件", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();

    const result = await route.action(
      actionArgs(assignmentId, revokeForm({ reason: "  \t " }), {
        Cookie: cookie,
      }),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(400);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "required",
    );
    // 撤销表单的错误归撤销卡片：echo.intent 标明来源。
    expect(
      (result as { data?: { echo?: Record<string, unknown> } }).data?.echo,
    ).toEqual({
      intent: "revokeBadFaith",
      workerPercent: "",
      badFaithChecked: false,
    });
    expect(await badFaithEvents("requester-1")).toEqual([]);
  });

  it("Assignment 查不到：404（requesterId 由服务端从 Assignment 取，不从表单读），已有事件不变", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await flagRequester(assignmentId, "operator-2");
    const cookie = await generalCookie();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs("asg-missing", revokeForm({ reason: REVOKE_REASON }), {
          Cookie: cookie,
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await badFaithEvents("requester-1")).toHaveLength(1);
  });

  it.each(
    controlChars.map((malicious) => [malicious.label, malicious.value] as const),
  )(
    "撤销理由是控制字符（%s）：400 字段错误、事件不变",
    async (_label, reason) => {
      const { route } = await loadRoute();
      const assignmentId = await seedDisputedAssignment();
      await flagRequester(assignmentId, "operator-2");
      const cookie = await generalCookie();

      const result = await route.action(
        actionArgs(assignmentId, revokeForm({ reason }), { Cookie: cookie }),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(400);
      // 剥不掉的（trim 后非空）按含不可见字符拒，剥完为空按必填拒。
      expect((result as { data?: { error?: string } }).data?.error).toBe(
        reason.trim() === "" ? "required" : "invalidCharacters",
      );
      expect(await badFaithEvents("requester-1")).toHaveLength(1);
    },
  );

  it.each(
    emptyAndLong.map((malicious) => [malicious.label, malicious.value] as const),
  )(
    "撤销理由（%s）：400 字段错误、事件不变",
    async (_label, reason) => {
      const { route } = await loadRoute();
      const assignmentId = await seedDisputedAssignment();
      await flagRequester(assignmentId, "operator-2");
      const cookie = await generalCookie();

      const result = await route.action(
        actionArgs(assignmentId, revokeForm({ reason }), { Cookie: cookie }),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(400);
      expect((result as { data?: { error?: string } }).data?.error).toBe(
        reason.trim() === "" ? "required" : "tooLong",
      );
      expect(await badFaithEvents("requester-1")).toHaveLength(1);
    },
  );

  it.each(
    [...slashBackslash, ...nonAsciiLookalikes].map(
      (malicious) => [malicious.label, malicious.value] as const,
    ),
  )(
    "撤销理由是斜杠 / 近形字符（%s）：合法放行，事件原文落库",
    async (_label, reason) => {
      const { route } = await loadRoute();
      const assignmentId = await seedDisputedAssignment();
      await flagRequester(assignmentId, "operator-2");
      const cookie = await generalCookie();

      const response = await route.action(
        actionArgs(assignmentId, revokeForm({ reason }), { Cookie: cookie }),
      );

      expect((response as Response).status).toBe(302);
      const events = await badFaithEvents("requester-1");
      expect(events).toHaveLength(2);
      expect(events[1]?.reason).toBe(reason);
    },
  );

  it.each([
    ["缺键", []],
    ["重复键", ["a", "b"]],
    ["File 值", [new File(["x"], "reason.txt")]],
  ] as Array<[string, Array<string | File>]>)(
    "撤销表单的理由键是%s（非字符串）：按必填 400，事件不变",
    async (_label, raw) => {
      const { route } = await loadRoute();
      const assignmentId = await seedDisputedAssignment();
      await flagRequester(assignmentId, "operator-2");
      const cookie = await generalCookie();

      const result = await route.action(
        actionArgs(assignmentId, revokeForm({ raw }), { Cookie: cookie }),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(400);
      expect((result as { data?: { error?: string } }).data?.error).toBe(
        "required",
      );
      expect(await badFaithEvents("requester-1")).toHaveLength(1);
    },
  );

  it("撤销理由带首尾空白：入库为 trim 后的值", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await flagRequester(assignmentId, "operator-2");
    const cookie = await generalCookie();

    const response = await route.action(
      actionArgs(
        assignmentId,
        revokeForm({ reason: `  ${REVOKE_REASON}  ` }),
        { Cookie: cookie },
      ),
    );

    expect((response as Response).status).toBe(302);
    const events = await badFaithEvents("requester-1");
    expect(events[1]?.reason).toBe(REVOKE_REASON);
  });
});

// No-show 误判裁定（#2694，GLOSSARY「No-show」）：kind = noShow 的记录
// 只有两个裁定选项（误判成立 / 不成立），提交走 #2691 的
// resolveNoShowAppeal。门禁照 Rework 的规则：Worker / Requester 的页面、
// .data 与 POST 都 403 且不写库；general 与 finance 两档都放行（ADR
// 0006：不动钱不区分档位）。普通裁定的 intent（资金类、rework）对
// noShow 申诉一律 409、不进 core；confirm 与 rejectVerdict 对 finance
// 照旧 409，对 general 则先吃 #3304 的财务门禁 403（PERM-015）；反过来，
// noShow 的 intent 打在普通 Dispute 上也是 409，不能把 noShowOverturned
// 写成资金类裁决的 verdictKind。
describe("/operator/disputes/:assignmentId：No-show 误判裁定（#2694）", () => {
  /** action 的请求参数（照上面资金类 describe 的同款）。 */
  function actionArgs(
    assignmentId: string,
    body: BodyInit,
    headers: Record<string, string> = {},
    options: { url?: string } = {},
  ): Route.ActionArgs {
    return {
      request: new Request(
        options.url ?? `http://x/operator/disputes/${assignmentId}`,
        { method: "post", body, headers: { Origin: "http://x", ...headers } },
      ),
      params: { assignmentId },
      context: {},
    } as Route.ActionArgs;
  }

  /** 提交只留痕（ADR 0004）：成功与拒绝路径账本都必须原样。 */
  async function expectLedgerUnchanged(
    before: Awaited<ReturnType<InMemoryRepository["listLedgerEntries"]>>,
  ): Promise<void> {
    expect(await state.repo!.listLedgerEntries()).toEqual(before);
  }

  /** 当前 Dispute 记录（经 mocked 的 getServerDisputes）。 */
  async function disputeRecord(assignmentId: string) {
    const { getServerDisputes } = await import("../core/marketplace.server");
    return getServerDisputes().get(assignmentId);
  }

  /** No-show 裁定审计事件（resolveNoShowAppeal 一步写入的那条）。 */
  function noShowEvents() {
    return state.disputeStore!.allNoShowVerdictEvents();
  }

  // 门禁：两种角色的页面与 .data 请求都要 403（throw，不是 return）。
  it.each(
    (
      [
        ["Worker", () => loginExisting("worker-1")],
        ["Requester", () => loginExisting("requester-1")],
      ] as Array<[string, () => Promise<string>]>
    ).flatMap(([label, login]) =>
      [undefined, DATA_URL].map((url) => [label, url, login] as const),
    ),
  )("%s 请求 No-show Dispute 详情页（%s）：403", async (label, url, login) => {
    const { route } = await loadRoute();
    const assignmentId = await seedNoShowAppeal();
    const cookie = await login();

    const caught = await catchThrown(() =>
      route.loader(
        loaderArgs(
          assignmentId,
          { Cookie: cookie },
          url === undefined
            ? undefined
            : `http://x/operator/disputes/${assignmentId}.data`,
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    const record = await disputeRecord(assignmentId);
    expect(record?.kind).toBe("noShow");
    expect(record?.noShowVerdict).toBeUndefined();
  });

  // 门禁：Worker / Requester 直接 POST 两个裁定 intent 都 403，且不能
  // 借道写裁定或审计（页面与 .data 两个入口都测）。
  it.each(
    (
      [
        ["Worker", () => loginExisting("worker-1")],
        ["Requester", () => loginExisting("requester-1")],
      ] as Array<[string, () => Promise<string>]>
    ).flatMap(([label, login]) =>
      [PAGE_URL, DATA_URL].flatMap((url) =>
        (["noShowOverturned", "noShowUpheld"] as const).map(
          (intent) => [label, url, intent, login] as const,
        ),
      ),
    ),
  )("%s POST %s（intent=%s）：403，不写库", async (label, url, intent, login) => {
    const { route } = await loadRoute();
    const assignmentId = await seedNoShowAppeal();
    const cookie = await login();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          assignmentId,
          verdictForm({ intent, omitPercent: true }),
          { Cookie: cookie },
          { url: `http://x/operator/disputes/${assignmentId}${url === DATA_URL ? ".data" : ""}` },
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    await expectLedgerUnchanged(ledgerBefore);
    const record = await disputeRecord(assignmentId);
    expect(record?.noShowVerdict).toBeUndefined();
    expect(record?.submittedAt).toBeUndefined();
    expect(noShowEvents()).toHaveLength(0);
    expect((await state.repo!.getAssignment(assignmentId))!.status).toBe(
      "withdrawn",
    );
  });

  it("general Operator 的页面请求：放行，下发 kind = noShow 与未裁定状态", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedNoShowAppeal();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.disputeKind).toBe("noShow");
    expect(data.noShowVerdict).toBeNull();
    expect(data.canResolveNoShow).toBe(true);
    expect(data.ruling.status).toBe("none");
  });

  it("finance Operator：同样放行（不动钱不区分权限，ADR 0006）", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedNoShowAppeal();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );

    expect(data.canResolveNoShow).toBe(true);
    expect(data.disputeKind).toBe("noShow");
  });

  // 裁定提交：两档 Operator × 两个选项都放行，一步结案（无四眼）。
  it.each(
    (
      [
        ["general", () => createOperator("operator-2", "+64210000005", "general")],
        ["finance", () => createOperator("operator-1", "+64210000004", "finance")],
      ] as Array<[string, () => Promise<string>]>
    ).flatMap(([permission, login]) =>
      (["noShowOverturned", "noShowUpheld"] as const).map(
        (intent) => [permission, intent, login] as const,
      ),
    ),
  )("%s Operator 提交 %s：302 回本页，一步结案，审计恰好 1 条，账本不变", async (
    permission,
    intent,
    login,
  ) => {
    const { route } = await loadRoute();
    const assignmentId = await seedNoShowAppeal();
    const cookie = await login();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const response = await route.action(
      actionArgs(assignmentId, verdictForm({ intent, omitPercent: true }), {
        Cookie: cookie,
      }),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    expect((response as Response).headers.get("Location")).toBe(
      `/operator/disputes/${assignmentId}`,
    );
    await expectLedgerUnchanged(ledgerBefore);
    // 记录：裁定、提交留痕与结案时刻一步写入；没有财务确认步骤。
    const record = await disputeRecord(assignmentId);
    expect(record?.kind).toBe("noShow");
    expect(record?.noShowVerdict).toBe(intent);
    expect(record?.submittedBy).toBe(
      permission === "general" ? "operator-2" : "operator-1",
    );
    expect(record?.submittedAt).toBeDefined();
    expect(record?.resolvedAt).toBeDefined();
    expect(record?.confirmedAt).toBeUndefined();
    expect(record?.verdictKind).toBeUndefined();
    // 审计恰好 1 条，verdict 与操作人都是这次提交的。
    const events = noShowEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.verdictKind).toBe(intent);
    expect(events[0]?.operatorId).toBe(
      permission === "general" ? "operator-2" : "operator-1",
    );
    // Assignment 不动（No-show 单已结束，裁定只改 Dispute 记录）。
    expect((await state.repo!.getAssignment(assignmentId))!.status).toBe(
      "withdrawn",
    );
    // 提交后 loader 再看：已裁定，表单入口消失。
    const data = await route.loader(
      loaderArgs(assignmentId, { Cookie: cookie }),
    );
    expect(data.ruling.status).toBe("resolved");
    expect(data.noShowVerdict).toBe(intent);
    expect(data.canResolveNoShow).toBe(false);
  });

  // AC3：noShow 申诉收到普通裁定 intent（资金类、rework、confirm、
  // rejectVerdict）一律 409——不进 core、不写库、不留审计。#3304 后
  // confirm 与 rejectVerdict 分两档：finance 的 409 照旧（故意不带
  // submittedAt：409 必须发生在它的 400 之前）；general 在路由层的财务
  // 门禁（PERM-015）先吃 403，排在 noShow 的 409 之前。
  it.each(
    ["payWorker", "refundRequester", "split", "rework"] as const,
  )("noShow 申诉收到普通裁定 intent=%s（general）：409，不进 core，不写库", async (intent) => {
    const { route } = await loadRoute();
    const assignmentId = await seedNoShowAppeal();
    const cookie = await generalOperatorCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent, omitPercent: intent === "rework" }),
        { Cookie: cookie },
      ),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "conflict",
    );
    await expectLedgerUnchanged(ledgerBefore);
    const record = await disputeRecord(assignmentId);
    expect(record?.noShowVerdict).toBeUndefined();
    expect(record?.verdictKind).toBeUndefined();
    expect(record?.submittedAt).toBeUndefined();
    expect(record?.resolvedAt).toBeUndefined();
    expect(noShowEvents()).toHaveLength(0);
    expect((await state.repo!.getAssignment(assignmentId))!.status).toBe(
      "withdrawn",
    );
  });

  it.each(["confirm", "rejectVerdict"] as const)(
    "noShow 申诉收到 intent=%s（finance）：409，不进 core，不写库",
    async (intent) => {
      const { route } = await loadRoute();
      const assignmentId = await seedNoShowAppeal();
      const cookie = await createOperator(
        "operator-1",
        "+64210000004",
        "finance",
      );
      const ledgerBefore = await state.repo!.listLedgerEntries();

      const result = await route.action(
        actionArgs(assignmentId, verdictForm({ intent, omitPercent: true }), {
          Cookie: cookie,
        }),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(409);
      expect((result as { data?: { error?: string } }).data?.error).toBe(
        "conflict",
      );
      await expectLedgerUnchanged(ledgerBefore);
      const record = await disputeRecord(assignmentId);
      expect(record?.noShowVerdict).toBeUndefined();
      expect(record?.verdictKind).toBeUndefined();
      expect(record?.submittedAt).toBeUndefined();
      expect(record?.resolvedAt).toBeUndefined();
      expect(noShowEvents()).toHaveLength(0);
      expect((await state.repo!.getAssignment(assignmentId))!.status).toBe(
        "withdrawn",
      );
    },
  );

  it.each(["confirm", "rejectVerdict"] as const)(
    "noShow 申诉收到 intent=%s（general）：财务门禁 403，不进 core，不写库",
    async (intent) => {
      const { route } = await loadRoute();
      const assignmentId = await seedNoShowAppeal();
      const cookie = await generalOperatorCookie();
      const ledgerBefore = await state.repo!.listLedgerEntries();

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(assignmentId, verdictForm({ intent, omitPercent: true }), {
            Cookie: cookie,
          }),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      await expectLedgerUnchanged(ledgerBefore);
      const record = await disputeRecord(assignmentId);
      expect(record?.noShowVerdict).toBeUndefined();
      expect(record?.verdictKind).toBeUndefined();
      expect(record?.submittedAt).toBeUndefined();
      expect(record?.resolvedAt).toBeUndefined();
      expect(noShowEvents()).toHaveLength(0);
      expect((await state.repo!.getAssignment(assignmentId))!.status).toBe(
        "withdrawn",
      );
    },
  );

  // 已裁定后再提交：core 抛 DisputeStateError → 409，审计仍是 1 条、
  // 裁定不被改写（裁定终局）。第二次故意提交另一个选项：换着提交也
  // 不能把已裁定的记录改掉。
  it("已裁定后再提交（换成另一个 intent）：409，裁定不被改写，审计不追加", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedNoShowAppeal();
    const cookie = await generalOperatorCookie();
    const first = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent: "noShowOverturned", omitPercent: true }),
        { Cookie: cookie },
      ),
    );
    expect(first).toBeInstanceOf(Response);
    expect((first as Response).status).toBe(302);
    expect(noShowEvents()).toHaveLength(1);

    const result = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent: "noShowUpheld", omitPercent: true }),
        { Cookie: cookie },
      ),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "conflict",
    );
    const record = await disputeRecord(assignmentId);
    expect(record?.noShowVerdict).toBe("noShowOverturned");
    expect(noShowEvents()).toHaveLength(1);
  });

  // 反方向：noShow 的 intent 打在普通 Dispute 上也是 409，且不能被
  // 底下的资金类裁决分支收下（那会把 noShowOverturned 写成 verdictKind）。
  it.each(["noShowOverturned", "noShowUpheld"] as const)(
    "普通 Dispute 收到 intent=%s：409，不写库",
    async (intent) => {
      const { route } = await loadRoute();
      const assignmentId = await seedDisputedAssignment();
      const cookie = await generalOperatorCookie();
      const ledgerBefore = await state.repo!.listLedgerEntries();

      const result = await route.action(
        actionArgs(
          assignmentId,
          verdictForm({ intent, omitPercent: true }),
          { Cookie: cookie },
        ),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(409);
      expect((result as { data?: { error?: string } }).data?.error).toBe(
        "conflict",
      );
      await expectLedgerUnchanged(ledgerBefore);
      const record = await disputeRecord(assignmentId);
      expect(record?.verdictKind).toBeUndefined();
      expect(record?.noShowVerdict).toBeUndefined();
      expect(record?.submittedAt).toBeUndefined();
      expect(noShowEvents()).toHaveLength(0);
    },
  );

  async function generalOperatorCookie(): Promise<string> {
    return createOperator("operator-2", "+64210000005", "general");
  }
});

// 6 个运营命令补写审计（#3238，Audit Log 4a/11，ADR 0027）：命令成功
// 与审计同事务（路由层 runAudited），字段口径——操作人 = 当前 Operator、
// 范围 = 平台、对象 = 本 Assignment，数据主体 = 该单 Worker（撤销
// Bad-faith = 发单方：组织单 organization、个人单 user），理由只有撤销
// 带。被命令拒绝的不写：门禁 403（general 做确认）与业务拒绝 409。
describe("/operator/disputes/:assignmentId action：6 个命令补写审计（#3238）", () => {
  const REVOKE_REASON = "Requester showed delivery photos, flag was mistaken";
  const FLAG_REASON = "Keeps rejecting finished work to dodge payment";

  /** action 的请求参数（照上面资金类 describe 的同款）。 */
  function actionArgs(
    assignmentId: string,
    body: BodyInit,
    headers: Record<string, string> = {},
  ): Route.ActionArgs {
    return {
      request: new Request(
        `http://x/operator/disputes/${assignmentId}`,
        { method: "post", body, headers: { Origin: "http://x", ...headers } },
      ),
      params: { assignmentId },
      context: {},
    } as Route.ActionArgs;
  }

  /** 审计记录（经被 mock 的 getServerAuditLog 读回；每例全新实例）。 */
  async function auditRecords() {
    const { getServerAuditLog } = await import("../core/audit-log.server");
    return (await getServerAuditLog().list({}, { page: 1, pageSize: 100 }))
      .rows;
  }

  /** 断言审计恰好一条且整条字段与期望一致（id / 时刻由存储分配）。 */
  async function expectSingleAuditEntry(expected: AuditEntry): Promise<void> {
    const rows = await auditRecords();
    expect(rows).toHaveLength(1);
    const { id, occurredAt, ...entry } = rows[0]!;
    expect(id).toEqual(expect.any(String));
    expect(occurredAt).toEqual(expect.any(Date));
    expect(entry).toEqual(expected);
  }

  /** 门禁 / 业务拒绝后审计必须仍是空的。 */
  async function expectAuditEmpty(): Promise<void> {
    expect(await auditRecords()).toHaveLength(0);
  }

  /** general / finance 各建一个 Operator（id 固定，四眼原则要换人确认）。 */
  async function generalCookie(): Promise<string> {
    return createOperator("operator-2", "+64210000005", "general");
  }

  async function financeCookie(): Promise<string> {
    return createOperator("operator-1", "+64210000004", "finance");
  }

  /** 经 facade 提交资金类裁决造「待财务确认」，不经路由（路由会写审计）。 */
  async function seedPendingVerdict(
    assignmentId: string,
    operatorId: string,
  ): Promise<Date> {
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().submitMoneyVerdict(operatorId, assignmentId, {
      kind: "payWorker",
    });
    const record = await getServerDisputes().get(assignmentId);
    if (record?.submittedAt === undefined) {
      throw new Error("造数没到位：裁决已提交才有提交时刻");
    }
    return record.submittedAt;
  }

  /** 给这单 Requester 打标记（经 facade，随裁决落 flag 事件）。 */
  async function flagRequester(assignmentId: string, operatorId: string) {
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().submitMoneyVerdict(operatorId, assignmentId, {
      kind: "payWorker",
      badFaith: { reason: FLAG_REASON },
    });
  }

  // —— No-show 误判裁定（resolveNoShowAppeal）：两个裁定方向同走一个
  // 动作码，数据主体都是该单 Worker。
  it.each(["noShowOverturned", "noShowUpheld"] as const)(
    "intent=%s 成功：审计一条 noShowAppeal.resolve，主体 Worker、对象 Assignment、平台范围、无理由",
    async (intent) => {
      const { route } = await loadRoute();
      const assignmentId = await seedNoShowAppeal();
      const cookie = await generalCookie();

      const response = await route.action(
        actionArgs(
          assignmentId,
          verdictForm({ intent, omitPercent: true }),
          { Cookie: cookie },
        ),
      );

      expect(response).toBeInstanceOf(Response);
      expect((response as Response).status).toBe(302);
      await expectSingleAuditEntry({
        actor: { kind: "user", userId: "operator-2" },
        action: "noShowAppeal.resolve",
        subject: { type: "user", id: "worker-1" },
        object: { type: "assignment", id: assignmentId },
        scopeOrganizationId: null,
        reason: null,
      });
    },
  );

  // —— 提交资金类裁决（submitDisputeVerdict）：命令只是被 runAudited
  // 包住，路由的表单解析照旧；成功后审计一条。
  it("intent=payWorker 成功：审计一条 dispute.submitVerdict，主体 Worker", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();

    const response = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent: "payWorker", omitPercent: true }),
        { Cookie: cookie },
      ),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    await expectSingleAuditEntry({
      actor: { kind: "user", userId: "operator-2" },
      action: "dispute.submitVerdict",
      subject: { type: "user", id: "worker-1" },
      object: { type: "assignment", id: assignmentId },
      scopeOrganizationId: null,
      reason: null,
    });
  });

  // 带「恶意发起」勾选提交：core 在同一步里打 Flag，但审计仍只写
  // submitVerdict 一条（不新增动作码）；审计的 reason 不抄 Flag 的理由
  //（理由只有撤销 Bad-faith 才带）。
  it("intent=payWorker 带恶意发起勾选：审计仍恰好一条 dispute.submitVerdict，reason 为 null", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();

    const response = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({
          intent: "payWorker",
          omitPercent: true,
          badFaith: true,
          badFaithReason: FLAG_REASON,
        }),
        { Cookie: cookie },
      ),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    await expectSingleAuditEntry({
      actor: { kind: "user", userId: "operator-2" },
      action: "dispute.submitVerdict",
      subject: { type: "user", id: "worker-1" },
      object: { type: "assignment", id: assignmentId },
      scopeOrganizationId: null,
      reason: null,
    });
    const events = await (
      await import("../core/marketplace.server")
    ).getServerDisputes().badFaithFlagEventsFor("requester-1");
    expect(events).toHaveLength(1);
  });

  // —— 财务确认（confirmDisputeVerdict）：只有 finance 能确认；确认人
  // 与提交人不同（四眼原则）。
  it("intent=confirm 成功（finance 确认他人提交）：审计一条 dispute.confirmVerdict，主体 Worker", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await financeCookie();
    const submittedAt = await seedPendingVerdict(assignmentId, "operator-1");
    const confirmer = await createOperator(
      "operator-3",
      "+64210000006",
      "finance",
    );

    const response = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({
          intent: "confirm",
          omitPercent: true,
          submittedAt: submittedAt.toISOString(),
        }),
        { Cookie: confirmer },
      ),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    await expectSingleAuditEntry({
      actor: { kind: "user", userId: "operator-3" },
      action: "dispute.confirmVerdict",
      subject: { type: "user", id: "worker-1" },
      object: { type: "assignment", id: assignmentId },
      scopeOrganizationId: null,
      reason: null,
    });
  });

  // —— 驳回待确认裁决（rejectDisputeVerdict）：finance 驳回别人的提交。
  // 审计的 reason 是财务填的驳回原因（#3814 起必填，不再写 null）。
  it("intent=rejectVerdict 成功（finance 驳回他人提交）：审计一条 dispute.rejectVerdict，主体 Worker，reason 是驳回原因", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await financeCookie();
    const submittedAt = await seedPendingVerdict(assignmentId, "operator-1");
    const rejecter = await createOperator(
      "operator-3",
      "+64210000006",
      "finance",
    );

    const response = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({
          intent: "rejectVerdict",
          omitPercent: true,
          submittedAt: submittedAt.toISOString(),
          reason: `  ${REJECT_REASON}  `,
        }),
        { Cookie: rejecter },
      ),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    await expectSingleAuditEntry({
      actor: { kind: "user", userId: "operator-3" },
      action: "dispute.rejectVerdict",
      subject: { type: "user", id: "worker-1" },
      object: { type: "assignment", id: assignmentId },
      scopeOrganizationId: null,
      // trim 后的原文，与驳回留痕里的原因一致。
      reason: REJECT_REASON,
    });
  });

  // —— 要求 Rework（orderDisputeRework）：不动钱，审计照写。
  it("intent=rework 成功：审计一条 dispute.orderRework，主体 Worker", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();

    const response = await route.action(
      actionArgs(
        assignmentId,
        verdictForm({ intent: "rework", omitPercent: true }),
        { Cookie: cookie },
      ),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    await expectSingleAuditEntry({
      actor: { kind: "user", userId: "operator-2" },
      action: "dispute.orderRework",
      subject: { type: "user", id: "worker-1" },
      object: { type: "assignment", id: assignmentId },
      scopeOrganizationId: null,
      reason: null,
    });
  });

  // —— 撤销 Bad-faith（revokeBadFaithFlag）：理由进 reason，数据主体按
  // 发单方实际类型。
  it("intent=revokeBadFaith 成功（个人单）：审计一条 badFaithFlag.revoke，主体 user=Requester、带理由", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await flagRequester(assignmentId, "operator-2");
    const cookie = await generalCookie();
    const form = new FormData();
    form.set("intent", "revokeBadFaith");
    form.set("badFaithReason", REVOKE_REASON);

    const response = await route.action(
      actionArgs(assignmentId, form, { Cookie: cookie }),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    expect((response as Response).headers.get("Location")).toBe(
      `/operator/disputes/${assignmentId}?badFaithRevoked=1`,
    );
    await expectSingleAuditEntry({
      actor: { kind: "user", userId: "operator-2" },
      action: "badFaithFlag.revoke",
      subject: { type: "user", id: "requester-1" },
      object: { type: "assignment", id: assignmentId },
      scopeOrganizationId: null,
      reason: REVOKE_REASON,
    });
  });

  // 组织单（Job 带 publishedBy，ADR 0007）：requesterId 是 Organization
  // id，数据主体写 organization（#3101 的 sandcastle:decided）。
  it("intent=revokeBadFaith 成功（组织单）：数据主体写 organization=orgId，理由照带", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment(
      {},
      { publishedBy: "publisher-1" },
      "org-1",
    );
    await flagRequester(assignmentId, "operator-2");
    const cookie = await generalCookie();
    const form = new FormData();
    form.set("intent", "revokeBadFaith");
    form.set("badFaithReason", REVOKE_REASON);

    const response = await route.action(
      actionArgs(assignmentId, form, { Cookie: cookie }),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    await expectSingleAuditEntry({
      actor: { kind: "user", userId: "operator-2" },
      action: "badFaithFlag.revoke",
      subject: { type: "organization", id: "org-1" },
      object: { type: "assignment", id: assignmentId },
      scopeOrganizationId: null,
      reason: REVOKE_REASON,
    });
  });

  // —— 拒绝路径不写审计（验收标准）：门禁 403 与业务拒绝 409。fn 在
  // runAudited 里抛错 → 事务回滚、审计一条不落。
  it.each(["confirm", "rejectVerdict"] as const)("general 运营 intent=%s 被财务门禁挡下（403）：不写审计", async (intent) => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    await financeCookie();
    const submittedAt = await seedPendingVerdict(assignmentId, "operator-1");
    const cookie = await generalCookie();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          assignmentId,
          verdictForm({
            intent,
            omitPercent: true,
            submittedAt: submittedAt.toISOString(),
          }),
          { Cookie: cookie },
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    await expectAuditEmpty();
  });

  it.each([
    ["confirm 缺 submittedAt", { intent: "confirm", omitPercent: true }],
    ["rejectVerdict 缺 submittedAt", { intent: "rejectVerdict", omitPercent: true }],
    ["split 比例非法", { intent: "split", workerPercent: "abc" }],
    ["revokeBadFaith 理由为空", { intent: "revokeBadFaith", omitPercent: true }],
    [
      "rejectVerdict 原因为空",
      {
        intent: "rejectVerdict",
        omitPercent: true,
        submittedAt: "2026-01-01T00:00:00.000Z",
        reason: "",
      },
    ],
  ] as const)("表单校验失败（400，%s）：不写审计", async (_label, fields) => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await financeCookie();
    const result = await route.action(actionArgs(assignmentId, verdictForm(fields), { Cookie: cookie }));
    expect((result as { init?: ResponseInit }).init?.status).toBe(400);
    await expectAuditEmpty();
  });

  it("撤销处于未标记状态（Flag 状态冲突 409）：不写审计", async () => {
    const { route } = await loadRoute();
    const assignmentId = await seedDisputedAssignment();
    const cookie = await generalCookie();
    const form = new FormData();
    form.set("intent", "revokeBadFaith");
    form.set("badFaithReason", REVOKE_REASON);

    const result = await route.action(
      actionArgs(assignmentId, form, { Cookie: cookie }),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      "revokeConflict",
    );
    await expectAuditEmpty();
  });
});
