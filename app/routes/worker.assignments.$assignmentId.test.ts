// /worker/assignments/:assignmentId 的 loader / action 契约（#235 最小
// 详情 + #301 Timeline + #320 操作表单）：loader 未登录 302 到 /login、
// Requester / Operator 403（角色门禁的 .data 请求仍单测；地址与电话的
// 响应体断言只测页面请求——直调 loader 区分不出 .data 请求，.data 的
// 序列化由 smoke:prod 的 checkRoutesDoNotLeak 用真实 HTTP 覆盖，#688）；
// getAssignment 对所有登录用户开放、不校验本人（#236），「不是本人的
// Assignment」由本路由挡成 404，与不存在的 id 走同一个响应（不带该单内容）；本人打开显示工单标题
// （Assignment 上没有标题，取 jobId 的 Job）、状态徽章、时间窗与 5 节点
// Timeline（app/worker/assignment-timeline.ts 的纯函数，服务端格式化时间）。
// action（#320）：到场签到 / 提交完工凭证——签到成功 → checkedIn；完工
// 首提与返工重交 → evidenceSubmitted；状态不对 → 409 不抛（不回显 Core
// 的英文 message）；定位非法 → 400、响应不含提交的 lat 且不进日志（定位
// 是隐私数据）；跨站 POST → 403 且不动状态（#226）。照片证据被拒
// （#404）：Core 抛 EvidenceRejectedError → 400 照片字段错误。
// mock 夹具见 app/test/worker-routes.ts（写法源自
// requester.jobs.$jobId.test.ts）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import type { ShouldRevalidateFunctionArgs } from "react-router";

import type { Marketplace } from "../core/marketplace";
import { checkInOpensAt } from "../core/check-in-rejected";
import { DEFAULT_MIN_PHOTOS } from "../core/photo-limits";
import { preconditionOf } from "../core/marketplace/shared";
import { MAX_DISPUTE_PHOTOS } from "../core/dispute";
import {
  MAX_CLAIM_DESCRIPTION_LENGTH,
  MAX_REPAIR_PHOTOS,
} from "../core/warranty-claim";
import { MAX_PHOTO_BYTES } from "../worker/evidence-form";
import { JPEG_BYTES } from "../test/photo-bytes";
import {
  InMemoryTranslationCache,
  RecordingTranslator,
} from "../core/fakes/translation";
import { respondToLatestVariation } from "../core/variation";
import type { Assignment, CategorySnapshot, Translator } from "../core/ports";
// #1569 返修区块：store 读回 Claim 的类型（与 resetModules 前后的模块实例无关，只用类型）。
import type { WarrantyClaim } from "../core/warranty-claim";
import type { TranslateContent } from "../core/translation";
import {
  EvidenceRejectedError,
  type EvidenceRejectedCode,
} from "../core/evidence-rejected";
import { VariationRejectedError } from "../core/variation-rejected";
// 静态 import 的错误类与 resetModules 后路由模块各持一份实例：
// Core 靠 name 兜底识别（isRatingAlreadyExistsError），无需同实例。
import { RatingAlreadyExistsError } from "../core/ports";
import type { Route } from "./+types/worker.assignments.$assignmentId";
// #3735 同口径测试要跑收入页 loader：用它的生成类型拼参数（两个 Route
// 泛型不同，混用会撞 Info 不兼容）。
import type { Route as EarningsRoute } from "./+types/worker.earnings";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  atCheckInOpen,
  catchThrown,
  openCheckInClock,
  resetWorkerRouteState,
  seedOpenJob,
  seedWorkerRouteUsers,
  snapshotOfPreset,
  workerRouteRepositoryModule,
  workerRouteMarketplaceModule,
  workerRouteState,
} from "../test/worker-routes";
import { countingProxy } from "../test/counting-proxy";
// 页面测试里按可访问名找链接（vitest 没有 DOM，代替 getByRole）。
import {
  alertTexts,
  buttonTagsByName,
  formTags,
  headingTagsByName,
  inputTagsByName,
  linkHrefsByName,
  unescapeEntities,
} from "../test/markup";
// zh-CN 阅读者的 lang cookie（值是签名的，不能手拼 lang=zh-CN）。
import { serializeLangCookie } from "../i18n/lang.server";
import { formatCheckInOpensAt } from "../i18n/datetime";
import { formatNzd } from "../i18n/money";
import { BREAKDOWN_KEYS } from "../worker/assignment-funds";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

// VAR-006（#3758）确认框接线测试的捕获器（vitest 环境是 node 点不了
// 按钮，写法同 operator.payouts.render.test.tsx 的两个 mock）：
// useSubmit 捕获提交载荷，ConfirmDialog 保留骨架（标题、正文、取消 /
// 确认按钮）并记下 props——测试手动调 onConfirm / onOpenChange 模拟
// 点确认 / 取消；「点确认按钮 → onConfirm」的接线由 app/ui/dialog.test.tsx
// 覆盖。SSR 渲染不会调 useSubmit，其余用例不受影响。
const capturedDialogs = vi.hoisted(() => ({
  submitTarget: undefined as unknown,
  dialogs: [] as Array<{
    title: string;
    confirmLabel: string;
    cancelLabel: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
    children?: ReactNode;
  }>,
}));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    useSubmit:
      () =>
      (target: unknown): void => {
        capturedDialogs.submitTarget = target;
      },
  };
});

vi.mock("../ui/dialog", () => ({
  ConfirmDialog: (props: {
    title: string;
    confirmLabel: string;
    cancelLabel: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
    children?: ReactNode;
  }) => {
    capturedDialogs.dialogs.push(props);
    // createElement 而非 JSX：本文件是 .test.ts（JSX 由项目里 .test.tsx
    // 文件才用）。骨架同 operator.payouts.render.test.tsx 的 mock。
    return createElement(
      "dialog",
      null,
      createElement("h2", null, props.title),
      createElement("div", null, props.children),
      createElement(
        "button",
        { type: "button", onClick: () => props.onOpenChange(false) },
        props.cancelLabel,
      ),
      createElement(
        "button",
        {
          type: "button",
          onClick: () => {
            props.onConfirm();
            props.onOpenChange(false);
          },
        },
        props.confirmLabel,
      ),
    );
  },
}));

// 内容翻译（#807）：写法照 assignments.$assignmentId.chat.test.ts——
// 仓储 mock 模块不导出 getServerPool，不 mock translator 的话 loader 调
// getServerContentTranslator 会崩。translator / cache 挂在 vi.hoisted
// 对象上，组装出的 translateContent memo 在这里（与生产同构）。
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

beforeEach(() => {
  resetWorkerRouteState();
  // 默认 RecordingTranslator：多数用例只关心「没有译文」；要断言调用
  // 次数 / 替换抛错实现的用例在 loader 第一次调用之前自己换（#807）。
  mockTranslation.translator = new RecordingTranslator();
  mockTranslation.cache = new InMemoryTranslationCache();
  mockTranslation.content = undefined;
  // 确认框捕获器（VAR-006）：清掉上一个用例留下的 props / 提交载荷。
  capturedDialogs.dialogs.length = 0;
  capturedDialogs.submitTarget = undefined;
});

/** loader 返回值里 Timeline 的形状（state 用宽串，断言写起来短）。 */
type TimelineData = Array<{ label: string; state: string; time?: string }>;

/** #1569 loader 下发的返修区块里一条 Claim 的形状（状态用宽串）。
 *  repairPhotos / repairNote 是提交返修后的凭证（#2925）。 */
type WarrantyClaimView = {
  id: string;
  status: string;
  raisedAt: string;
  description: { text: string; lang: string };
  translated?: string;
  repairPhotos: Array<{ src: string }>;
  repairNote?: { text: string; lang: string };
  translatedRepairNote?: string;
};

async function loadAssignment() {
  vi.resetModules();
  const route = await import("./worker.assignments.$assignmentId");
  const { commitLogin } = await import("../auth/session.server");
  const { getServerMarketplace, getServerWarrantyClaims } = await import(
    "../core/marketplace.server"
  );
  // checkedIn 的推进走 marketplace 命令（grab → checkIn），与列表页测试同构。
  return {
    loader: route.loader,
    action: route.action,
    Page: route.default,
    commitLogin,
    marketplace: getServerMarketplace(),
    // #1569 返修区块：resetModules 后与路由模块同一份 WarrantyClaims 单例。
    warrantyClaims: getServerWarrantyClaims(),
  };
}

function assignmentLoaderArgs(
  assignmentId: string,
  headers: Record<string, string> = {},
): Route.LoaderArgs {
  return {
    request: new Request(`http://x/worker/assignments/${assignmentId}`, {
      headers,
    }),
    params: { assignmentId },
    context: {},
  } as Route.LoaderArgs;
}

/** 送货字段种子（#690）：形状与取值同 app/core/marketplace.test.ts 的
 *  FULL_DELIVERY / app/db/seed-demo.ts 的演示单。 */
const DELIVERY_JOB_SEED = {
  dropoff: {
    street: "128 Ponsonby Road",
    suburb: "Ponsonby",
    city: "Auckland",
    postcode: "1011",
  },
  pickupReference: "PM-48213",
  cargoSize: "12 lengths of 4.8 m timber",
  cargoWeightKg: 180,
};

/** worker-1 已抢走的单（直接走 repo.claimJob）：返回 {job, assignment}；
 *  delivery 时带 delivery 快照与送货字段（#690 的送货单种子）；coords
 *  透传给 seedOpenJob（#1903 的带精确坐标种子）。 */
async function seedGrabbedAssignment(options: {
  delivery?: boolean;
  coords?: NonNullable<Parameters<typeof seedOpenJob>[2]>["coords"];
} = {}) {
  const job = await seedOpenJob(
    workerRouteState.repo!,
    options.delivery ? snapshotOfPreset("delivery") : undefined,
    {
      ...(options.delivery ? { delivery: DELIVERY_JOB_SEED } : {}),
      ...(options.coords === undefined ? {} : { coords: options.coords }),
    },
  );
  const assignment = await workerRouteState.repo!.claimJob(
    job.id,
    "worker-1",
    new Date("2027-01-10T09:00:00Z"),
  );
  expect(assignment).toBeDefined();
  return { job, assignment: assignment! };
}

/**
 * 测试照片统一带拍摄时间（#666）：取 workerRouteState 时钟的当前时刻，
 * 一定在 [grabbedAt − 容差, 提交时刻 + 容差] 的核对窗口内；故意越界的
 * 用例自带对象形式，不走这里。注意 seedGrabbedAssignment 的 grabbedAt
 * 是 09:00Z 而时钟停在 08:00Z（窗口为空）：对它走真实签到 / 完工的用例
 * 要先把时钟拨过 grab（09:05Z）。
 */
const withCapture = (data: Uint8Array | string) => ({
  data: typeof data === "string" ? new TextEncoder().encode(data) : data,
  capturedAt: workerRouteState.clock!.now(),
});

/**
 * 走真实命令推进到 accepted（#329 质保到期日取自 Acceptance 时刻）：
 * Job 带 moving 快照（7 天质保），每一步都发生在 FakeClock 的
 * 2027-01-10T08:00:00Z（NZ 本地 10 Jan 21:00，NZDT +13）。delivery 时
 * 改带 delivery 快照与送货字段（#1522：送达地址在 Acceptance 后的裁剪）。
 */
async function seedAcceptedAssignment(
  marketplace: Marketplace,
  options: {
    delivery?: boolean;
    coords?: NonNullable<Parameters<typeof seedOpenJob>[2]>["coords"];
  } = {},
) {
  const job = await seedOpenJob(
    workerRouteState.repo!,
    snapshotOfPreset(options.delivery ? "delivery" : "moving"),
    {
      ...(options.delivery ? { delivery: DELIVERY_JOB_SEED } : {}),
      ...(options.coords === undefined ? {} : { coords: options.coords }),
    },
  );
  const grabbed = await marketplace.grab("worker-1", job.id);
  await atCheckInOpen(workerRouteState.clock!, job, () =>
    marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
    }),
  );
  await marketplace.submitCompletionEvidence("worker-1", grabbed.id, {
    photos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
    note: { text: "All done.", lang: "en" },
  });
  return marketplace.accept("requester-1", grabbed.id);
}

/**
 * 把一张已抢的单推进到 disputed（造数步骤照 app/auth/commands.test.ts
 * 的 disputedWithAddress）：grab → checkIn → 完工凭证 → 打回 → Worker
 * 提起 Dispute。返回 disputed 的 Assignment。地址（#577）与评分（#849）
 * 两处 describe 共用。delivery 时带 delivery 快照与送货字段（送货单的
 * Dispute 结案裁剪，#1061）：delivery 预置最少 1 张凭证照片，上面的
 * 完工凭证已满足。
 */
async function seedDisputedAssignment(
  marketplace: Marketplace,
  options: { delivery?: boolean } = {},
) {
  const open = await seedOpenJob(
    workerRouteState.repo!,
    options.delivery ? snapshotOfPreset("delivery") : undefined,
    options.delivery ? { delivery: DELIVERY_JOB_SEED } : {},
  );
  const grabbed = await marketplace.grab("worker-1", open.id);
  await atCheckInOpen(workerRouteState.clock!, open, () =>
    marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
    }),
  );
  await marketplace.submitCompletionEvidence("worker-1", grabbed.id, {
    photos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
    note: { text: "All done.", lang: "en" },
  });
  await marketplace.reject("requester-1", grabbed.id, {
    reason: { text: "Not clean.", lang: "en" },
    photos: [new Uint8Array([7, 7])],
  });
  return marketplace.raiseDispute("worker-1", grabbed.id);
}

/**
 * 打回两次直接进 Dispute 的单（#1174）：grab → checkIn → 凭证 → 打回 →
 * Worker 重交 → 第二次打回（nextAfterRejection 直接转 disputed，
 * disputedAt 与第二次 rejectedAt 同一时刻）。与 seedDisputedAssignment
 * （打回一次后 Worker 自己提起）相对，覆盖时间线两个新节点的真侧。
 */
async function seedDisputedBySecondRejection(marketplace: Marketplace) {
  const open = await seedOpenJob(workerRouteState.repo!);
  const grabbed = await marketplace.grab("worker-1", open.id);
  await atCheckInOpen(workerRouteState.clock!, open, () =>
    marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
    }),
  );
  await marketplace.submitCompletionEvidence("worker-1", grabbed.id, {
    photos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
    note: { text: "All done.", lang: "en" },
  });
  await marketplace.reject("requester-1", grabbed.id, {
    reason: { text: "Not clean.", lang: "en" },
    photos: [new Uint8Array([7, 7])],
  });
  await marketplace.submitCompletionEvidence("worker-1", grabbed.id, {
    photos: [withCapture(new Uint8Array([3])), withCapture(new Uint8Array([4]))],
    note: { text: "Redone.", lang: "en" },
  });
  return marketplace.reject("requester-1", grabbed.id, {
    reason: { text: "Still not right.", lang: "en" },
    photos: [new Uint8Array([8, 8])],
  });
}

/**
 * Dispute 裁决造数（#589 的评分用例与 #1214 的裁决状态用例共用）：
 * operator-1 由 seedWorkerRouteUsers 建、是 finance。只调
 * submitMoneyVerdict 不调 confirmVerdict 即「只提交裁决」（财务还没
 * 确认，resolvedAt 未设）；confirm 为 true 时财务确认结案。
 */
async function verdictDispute(
  assignmentId: string,
  opts: {
    confirm?: boolean;
    kind?: "payWorker" | "refundRequester" | "split";
    workerBps?: number;
  } = {},
) {
  const { getServerDisputes } = await import("../core/marketplace.server");
  const disputes = getServerDisputes();
  // 四眼原则（#1608）：提交人与确认人不能是同一个人，提交用 operator-2、
  // 确认仍是 finance 的 operator-1。
  await disputes.submitMoneyVerdict("operator-2", assignmentId, {
    kind: opts.kind ?? "payWorker",
    ...(opts.workerBps === undefined ? {} : { workerBps: opts.workerBps }),
  });
  if (opts.confirm ?? false) {
    await disputes.confirmVerdict("operator-1", assignmentId);
  }
}

describe("/worker/assignments/:assignmentId loader：角色门禁", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { loader } = await loadAssignment();

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs("a-1")),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/worker/assignments/a-1"),
    );
  });

  it("Requester 登录：403", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs("a-1", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Operator 登录：同样 403", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs("a-1", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester / Operator 用 .data 请求：同样 403", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);

    for (const userId of ["requester-1", "operator-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const args = {
        request: new Request("http://x/worker/assignments/a-1.data", {
          headers: { Cookie: cookie },
        }),
        params: { assignmentId: "a-1" },
        context: {},
      } as Route.LoaderArgs;

      const caught = await catchThrown(() => loader(args));

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/worker/assignments/:assignmentId loader：本人的单", () => {
  it("loader 取 Job 时把 disputes 接进 commandsFor（#426）：getServerDisputes 被调用、页面照常加载", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const server = await import("../core/marketplace.server");
    const spy = vi.spyOn(server, "getServerDisputes");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { title: string };

    // 接线不改页面输出：详情照常（地址按 #577 规则单独下发）。
    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.title).toBe("Garden tidy-up");
    spy.mockRestore();
  });

  it("loader 用 getJobAddress 取地址：页面加载时 getJobContactPhone 调用 0 次（#800，#577 页面不查电话）", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // getServerMarketplace 每次调用都新建 marketplace 实例（mock 工厂里
    // withInstantPayment 返回展开后的新对象），不能在外面 spy 实例：
    // 在模块导出上包一层，调原实现拿到实例、在实例上 spy
    // getJobContactPhone 后原样返回，loader 用的就是被 spy 的那个。
    const marketplaceServer = await import("../core/marketplace.server");
    const original = marketplaceServer.getServerMarketplace;
    const spied: Array<ReturnType<typeof original>> = [];
    const spy = vi
      .spyOn(marketplaceServer, "getServerMarketplace")
      .mockImplementation(() => {
        const marketplace = original();
        spied.push(marketplace);
        vi.spyOn(marketplace, "getJobContactPhone");
        return marketplace;
      });

    try {
      const result = (await loader(
        assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
      )) as {
        address: {
          street: string | null;
          suburb: string | null;
          city: string | null;
          postcode: string | null;
        };
      };

      // 页面照常拿到完整地址（getJobAddress 生效），但全程没查电话：
      // 去掉「换用 getJobAddress」（改回 getJobContact）这条会变红。
      expect(result.address).toMatchObject({
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      });
      expect(spied.length).toBeGreaterThan(0);
      for (const marketplace of spied) {
        expect(marketplace.getJobContactPhone).not.toHaveBeenCalled();
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("显示工单标题（取自 Job）、grabbed 状态、Job 的时间窗", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { title: string; status: string; timeWindowText: string };

    expect(result.title).toBe("Garden tidy-up");
    // 状态徽章的 key：common.status.grabbed（zh-CN「已抢单」）。
    expect(result.status).toBe("grabbed");
    // 新西兰本地时间（Pacific/Auckland，NZDT +13）：12 Jan 2027 9:00–11:00。
    expect(result.timeWindowText).toBe("12 Jan 2027, 9:00 am – 11:00 am");
  });

  it("被 Ban（未到期）的 Worker 仍能看自己的单（#2008，#1493 Q4/Q6）：loader 照常返回标题、状态与时间窗", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    await marketplace.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Repeated no-shows",
      // 到期按共享的 FakeClock 算（resetWorkerRouteState 停在 2027-01-10）。
      expiresAt: new Date(workerRouteState.clock!.now().getTime() + 7 * 24 * 60 * 60_000),
    });
    // 前置条件：Ban 确实生效中，否则这条回归测试会空过。
    expect(await marketplace.activeBanOf("worker-1")).toMatchObject({
      reason: "Repeated no-shows",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { assignmentId: string; title: string; status: string; timeWindowText: string };

    expect(result.assignmentId).toBe(assignment.id);
    expect(result.title).toBe("Garden tidy-up");
    expect(result.status).toBe("grabbed");
    expect(result.timeWindowText).toBe("12 Jan 2027, 9:00 am – 11:00 am");
  });

  // #1528：详情页「聊天」入口的 href 要 Assignment id，从 loader 下发
  //（组件不用 useParams，渲染数据统一走 loader，写法同 requester 详情的
  // jobId）；必须是库里这张单的 id。
  it("loader 下发 assignmentId（聊天入口的 href 用它拼）", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { assignmentId: unknown };

    expect(result.assignmentId).toBe(assignment.id);
  });

  it("grabbed：Timeline 已抢单 done 带时间、已签到 current，其余 upcoming", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { timeline: TimelineData };

    expect(result.timeline.map((item) => item.state)).toEqual([
      "done",
      "current",
      "upcoming",
      "upcoming",
      "upcoming",
    ]);
    expect(result.timeline.map((item) => item.label)).toEqual([
      "Grabbed",
      "Checked in",
      "Evidence submitted",
      "Accepted",
      "Paid out",
    ]);
    // claimJob 指定的抢单时刻 2027-01-10T09:00Z：奥克兰本地（NZDT +13）
    // 是同一天 22:00；current 节点不带时间。
    expect(result.timeline[0].time).toBe("10 Jan 2027, 10:00 pm");
    expect(result.timeline[1].time).toBeUndefined();
  });

  // #1060：送货单第 2 个节点是步骤名，任何状态（这里 grabbed，第 2 个
  // 节点还是 current）都用取货文案；非送货对照是上面那条用例。
  it("送货单：Timeline 第 2 个节点是「Picked up」，其余节点不变", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment({ delivery: true });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { timeline: TimelineData };

    expect(result.timeline.map((item) => item.label)).toEqual([
      "Grabbed",
      "Picked up",
      "Evidence submitted",
      "Accepted",
      "Paid out",
    ]);
  });

  it("checkedIn：前两步 done 带时间、已提交完工凭证 current", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    const checkedIn = await atCheckInOpen(workerRouteState.clock!, open, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1, 2, 3]))],
      }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as { timeline: TimelineData };

    expect(result.timeline.map((item) => item.state)).toEqual([
      "done",
      "done",
      "current",
      "upcoming",
      "upcoming",
    ]);
    // FakeClock 固定在 2027-01-10T08:00Z（NZ 本地 21:00）；签到拨到开放
    // 时刻 2027-01-11T19:00Z（NZ 本地 12 Jan 8:00 am，NZDT +13）。
    expect(result.timeline[0].time).toBe("10 Jan 2027, 9:00 pm");
    expect(result.timeline[1].time).toBe("12 Jan 2027, 8:00 am");
    expect(result.timeline[2].time).toBeUndefined();
  });

  it("Check-in 照片合并读取（#407）：只有旧列时 beforePhotos 有 1 项", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    const checkedIn = await atCheckInOpen(workerRouteState.clock!, open, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
      }),
    );
    // checkIn 命令现在只写新列（#408）：只有旧列是历史单（#406 之前
    // 签到的），这里直接写旧列、清掉新列来模拟。
    await workerRouteState.repo!.transitionAssignment(
      {
        ...checkedIn,
        beforePhotoRef: "before-legacy-1",
        beforePhotoRefs: undefined,
      },
      { status: "checkedIn", rejections: 0, variations: 0, variationPending: false, disputed: false },
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(grabbed.id, { Cookie: cookie }),
    )) as { beforePhotos: Array<{ src: string }> };

    expect(result.beforePhotos).toHaveLength(1);
    const stored = await workerRouteState.repo!.getAssignment(grabbed.id);
    expect(result.beforePhotos[0]!.src).toBe(
      `/photos/${stored!.beforePhotoRef}`,
    );
  });

  it("Check-in 照片合并读取（#407）：新列 2 张时 beforePhotos 有 2 项，共用签到定位", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    // checkIn 命令现在直接写新列（#408）：一次交 2 张。
    const checkedIn = await atCheckInOpen(workerRouteState.clock!, open, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
        location: {
          lat: -36.848,
          lng: 174.7633,
          accuracyM: 20,
          capturedAt: new Date("2027-01-10T07:00:00Z"),
        },
      }),
    );
    expect(checkedIn.beforePhotoRefs).toHaveLength(2);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(grabbed.id, { Cookie: cookie }),
    )) as {
      beforePhotos: Array<{ src: string; location?: unknown }>;
    };

    expect(result.beforePhotos.map((photo) => photo.src)).toEqual(
      checkedIn.beforePhotoRefs!.map((ref) => `/photos/${ref}`),
    );
    // Assignment 上没有按照片区分的定位：都带同一个签到定位（ISO 串）。
    expect(result.beforePhotos.map((photo) => photo.location)).toEqual([
      {
        lat: -36.848,
        lng: 174.7633,
        accuracyM: 20,
        capturedAt: "2027-01-10T07:00:00.000Z",
      },
      {
        lat: -36.848,
        lng: 174.7633,
        accuracyM: 20,
        capturedAt: "2027-01-10T07:00:00.000Z",
      },
    ]);
  });

  it("照片拍摄时间（#1279）：Check-in 与完工照片各按 ref 下发对应的 ISO 字符串，不整体下发 assignment", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    const checkInTimes = [
      new Date("2027-01-10T08:05:00.000Z"),
      new Date("2027-01-10T08:08:00.000Z"),
    ];
    const checkedIn = await atCheckInOpen(workerRouteState.clock!, open, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [
          { data: new Uint8Array([1]), capturedAt: checkInTimes[0] },
          { data: new Uint8Array([2]), capturedAt: checkInTimes[1] },
        ],
      }),
    );
    const evidenceTimes = [
      new Date("2027-01-10T08:20:00.000Z"),
      new Date("2027-01-10T08:25:00.000Z"),
    ];
    workerRouteState.clock!.set(new Date("2027-01-10T08:30:00.000Z"));
    const submitted = await marketplace.submitCompletionEvidence(
      "worker-1",
      grabbed.id,
      {
        photos: [
          { data: new Uint8Array([3]), capturedAt: evidenceTimes[0] },
          { data: new Uint8Array([4]), capturedAt: evidenceTimes[1] },
        ],
        note: { text: "All done.", lang: "en" },
      },
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(grabbed.id, { Cookie: cookie }),
    )) as {
      beforePhotos: Array<{ src: string; location?: unknown; capturedAt?: string }>;
      evidence: {
        photos: Array<{ src: string; capturedAt?: string }>;
      } | null;
      [key: string]: unknown;
    };

    expect(result.beforePhotos).toEqual([
      {
        src: `/photos/${checkedIn.beforePhotoRefs![0]}`,
        location: undefined,
        capturedAt: checkInTimes[0].toISOString(),
      },
      {
        src: `/photos/${checkedIn.beforePhotoRefs![1]}`,
        location: undefined,
        capturedAt: checkInTimes[1].toISOString(),
      },
    ]);
    expect(result.evidence?.photos).toEqual([
      {
        src: `/photos/${submitted.evidence!.photoRefs[0]}`,
        capturedAt: evidenceTimes[0].toISOString(),
      },
      {
        src: `/photos/${submitted.evidence!.photoRefs[1]}`,
        capturedAt: evidenceTimes[1].toISOString(),
      },
    ]);
    // 不整体下发 assignment（不暴露原始列名）。
    expect(result).not.toHaveProperty("beforePhotoCapturedAt");
    expect(result).not.toHaveProperty("assignment");
  });

  it("拍摄时间按 ref 配对（#1279）：旧单值 beforePhotoRef 排在最前也不让新列照片错位，旧照片不带 capturedAt 键", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    const checkedIn = await atCheckInOpen(workerRouteState.clock!, open, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
      }),
    );
    const submitted = await marketplace.submitCompletionEvidence(
      "worker-1",
      grabbed.id,
      {
        photos: [withCapture(new Uint8Array([2])), withCapture(new Uint8Array([3]))],
        note: { text: "Done.", lang: "en" },
      },
    );
    const checkInTimes = [
      new Date("2027-01-10T08:05:00.000Z"),
      new Date("2027-01-10T08:08:00.000Z"),
    ];
    const evidenceTimes = [
      new Date("2027-01-10T08:20:00.000Z"),
      new Date("2027-01-10T08:25:00.000Z"),
    ];
    const overwritten = await workerRouteState.repo!.transitionAssignment(
      {
        ...submitted,
        beforePhotoRef: "legacy-before-ref",
        beforePhotoRefs: ["before-new-1", "before-new-2"],
        beforePhotoCapturedAt: checkInTimes,
        evidence: {
          ...submitted.evidence!,
          photoRefs: ["after-1", "after-2"],
          photoCapturedAt: evidenceTimes,
        },
      },
      {
        status: "evidenceSubmitted",
        rejections: submitted.rejections.length,
        variations: submitted.variations.length,
        variationPending: false,
        disputed: false,
      },
    );
    expect(overwritten).toBeDefined();
    expect(checkedIn.status).toBe("checkedIn");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(grabbed.id, { Cookie: cookie }),
    )) as {
      beforePhotos: Array<{ src: string; location?: unknown; capturedAt?: string }>;
      evidence: { photos: Array<{ src: string; capturedAt?: string }> } | null;
    };

    expect(result.beforePhotos).toEqual([
      { src: "/photos/legacy-before-ref", location: undefined },
      {
        src: "/photos/before-new-1",
        location: undefined,
        capturedAt: checkInTimes[0].toISOString(),
      },
      {
        src: "/photos/before-new-2",
        location: undefined,
        capturedAt: checkInTimes[1].toISOString(),
      },
    ]);
    expect("capturedAt" in result.beforePhotos[0]!).toBe(false);
    expect(result.evidence?.photos).toEqual([
      { src: "/photos/after-1", capturedAt: evidenceTimes[0].toISOString() },
      { src: "/photos/after-2", capturedAt: evidenceTimes[1].toISOString() },
    ]);
  });

  it("旧数据没有拍摄时间（#1279）：只有旧单值 beforePhotoRef、两组都没有时间时，各照片项不带 capturedAt 键", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    await atCheckInOpen(workerRouteState.clock!, open, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
      }),
    );
    const submitted = await marketplace.submitCompletionEvidence(
      "worker-1",
      grabbed.id,
      {
        photos: [withCapture(new Uint8Array([2])), withCapture(new Uint8Array([3]))],
        note: { text: "Done.", lang: "en" },
      },
    );
    const overwritten = await workerRouteState.repo!.transitionAssignment(
      {
        ...submitted,
        beforePhotoRef: "legacy-before-ref",
        beforePhotoRefs: undefined,
        beforePhotoCapturedAt: undefined,
        evidence: {
          ...submitted.evidence!,
          photoRefs: ["legacy-after-1", "legacy-after-2"],
          photoCapturedAt: undefined,
        },
      },
      {
        status: "evidenceSubmitted",
        rejections: submitted.rejections.length,
        variations: submitted.variations.length,
        variationPending: false,
        disputed: false,
      },
    );
    expect(overwritten).toBeDefined();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(grabbed.id, { Cookie: cookie }),
    )) as {
      beforePhotos: Array<{ src: string; location?: unknown; capturedAt?: string }>;
      evidence: { photos: Array<{ src: string; capturedAt?: string }> } | null;
    };

    expect(result.beforePhotos).toHaveLength(1);
    expect(result.beforePhotos[0]!.src).toBe("/photos/legacy-before-ref");
    expect("capturedAt" in result.beforePhotos[0]!).toBe(false);
    expect(result.evidence?.photos).toEqual([
      { src: "/photos/legacy-after-1" },
      { src: "/photos/legacy-after-2" },
    ]);
    for (const photo of result.evidence!.photos) {
      expect("capturedAt" in photo).toBe(false);
    }
  });
});

// #1174：打回过的单在时间线上多「被打回」节点；第二次打回直接进
// Dispute 再多「已转交运营裁决」。纯函数判定在
// app/worker/assignment-timeline.test.ts，这里走 loader 断言真实数据。
describe("/worker/assignments/:assignmentId loader：打回节点（#1174）", () => {
  it("打回一次后 Worker 发起 Dispute：7 个节点，凭证之后是 Sent back done 带时间、In dispute current，没有转交运营裁决", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // seedDisputedAssignment：打回一次后 Worker 自己 raiseDispute——
    // 不是打回直接带进的 Dispute，不应出现「已转交运营裁决」。
    const disputed = await seedDisputedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as { timeline: TimelineData };

    expect(result.timeline).toHaveLength(7);
    // 先断言「被打回」存在且唯一，再做否定断言。
    const sentBack = result.timeline.filter(
      (item) => item.label === "Sent back",
    );
    expect(sentBack).toHaveLength(1);
    expect(sentBack[0]!.state).toBe("done");
    // FakeClock 固定在 2027-01-10T08:00Z：打回与 Dispute 同一时刻，
    // 奥克兰本地（NZDT +13）是同一天 21:00。
    expect(sentBack[0]!.time).toBe("10 Jan 2027, 9:00 pm");
    expect(result.timeline.map((item) => item.label)).not.toContain(
      "Referred to Operator for a decision",
    );
    // 节点顺序（#1288）：打回的是这一版凭证，被打回放在凭证之后，再是
    //「Dispute 中」current，「已验收」upcoming。
    expect(result.timeline.map((item) => item.label)).toEqual([
      "Grabbed",
      "Checked in",
      "Evidence submitted",
      "Sent back",
      "In dispute",
      "Accepted",
      "Paid out",
    ]);
    expect(result.timeline.map((item) => item.state)).toEqual([
      "done",
      "done",
      "done",
      "done",
      "current",
      "upcoming",
      "upcoming",
    ]);
  });

  it("打回两次直接进 Dispute：8 个节点，凭证 → Sent back → Referred to Operator for a decision → In dispute current", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedBySecondRejection(marketplace);
    expect(disputed.status).toBe("disputed");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as { timeline: TimelineData };

    expect(result.timeline).toHaveLength(8);
    expect(result.timeline.map((item) => item.label)).toEqual([
      "Grabbed",
      "Checked in",
      "Evidence submitted",
      "Sent back",
      "Referred to Operator for a decision",
      "In dispute",
      "Accepted",
      "Paid out",
    ]);
    // 第二次打回与 disputedAt 同一时刻（nextAfterRejection 用同一个 now）。
    expect(result.timeline[3]!.time).toBe("10 Jan 2027, 9:00 pm");
    expect(result.timeline[4]!.time).toBe("10 Jan 2027, 9:00 pm");
    //「Dispute 中」是唯一的 current、不带时间，「已验收」upcoming。
    expect(result.timeline.map((item) => item.state)).toEqual([
      "done",
      "done",
      "done",
      "done",
      "done",
      "current",
      "upcoming",
      "upcoming",
    ]);
    expect(result.timeline[5]!.time).toBeUndefined();
  });

  it("打回一次（rejected）：7 个节点，凭证 done 带时间 → Sent back done 带时间 → Rework pending current", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    expect(rejected.status).toBe("rejected");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(rejected.id, { Cookie: cookie }),
    )) as { timeline: TimelineData };

    expect(result.timeline).toHaveLength(7);
    expect(result.timeline.map((item) => item.label)).toEqual([
      "Grabbed",
      "Checked in",
      "Evidence submitted",
      "Sent back",
      "Rework pending",
      "Accepted",
      "Paid out",
    ]);
    expect(result.timeline.map((item) => item.state)).toEqual([
      "done",
      "done",
      "done",
      "done",
      "current",
      "upcoming",
      "upcoming",
    ]);
    // 凭证提交与打回都在 FakeClock 的同一时刻（奥克兰本地 21:00）：先后
    // 不晚于，被打回排在凭证之后；返工待提交是 current、不带时间。
    expect(result.timeline[2]!.time).toBe("10 Jan 2027, 9:00 pm");
    expect(result.timeline[3]!.time).toBe("10 Jan 2027, 9:00 pm");
    expect(result.timeline[4]!.time).toBeUndefined();
  });
});

// #2150：Dispute 结案（资金类裁决经财务确认）后时间线不再把
// 「In dispute」标成 current，改以「Resolved」done 带结案时刻收尾、
// 去掉「已验收」「已打款」；进行中的 Dispute 保持 #1288 的显示。
// 纯函数判定在 app/worker/assignment-timeline.test.ts，这里走 loader
// 断言真实数据（workerDisputeView 口径、disputes.get 共用读取）。
describe("/worker/assignments/:assignmentId loader：Dispute 结案后的时间线（#2150）", () => {
  it("资金类裁决已财务确认：时间线以 Resolved done 带时间收尾，没有 In dispute / Accepted / Paid out", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // seedDisputedAssignment 走打回一次后 Worker 发起，结案节点前面
    // 还有「被打回」。
    const disputed = await seedDisputedAssignment(marketplace);
    await verdictDispute(disputed.id, { confirm: true });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as { timeline: TimelineData };

    expect(result.timeline).toHaveLength(5);
    // 完整序列：结案节点在末尾，In dispute / Accepted / Paid out 都不出现。
    expect(result.timeline.map((item) => item.label)).toEqual([
      "Grabbed",
      "Checked in",
      "Evidence submitted",
      "Sent back",
      "Resolved",
    ]);
    // 结案是终态：没有 current，全部 done。
    expect(result.timeline.map((item) => item.state)).toEqual([
      "done",
      "done",
      "done",
      "done",
      "done",
    ]);
    // 结案时刻 = 财务确认时刻 = FakeClock 固定时刻（确认即结案），
    // 奥克兰本地（NZDT +13）21:00。
    expect(result.timeline[4]!.time).toBe("10 Jan 2027, 9:00 pm");
  });

  it.each([
    {
      label: "只提交裁决、财务未确认",
      seed: "submitOnly" as const,
    },
    {
      // 第二次打回自动进的 Dispute 没有 Dispute 记录（ensure 只在
      // Dispute 命令里建），这是 loader 走公开接口能到的无记录 disputed 单。
      label: "第二次打回自动进 Dispute（没有记录）",
      seed: "secondRejection" as const,
    },
  ] as const)(
    "$label：时间线仍以 In dispute 为唯一 current，Accepted / Paid out upcoming",
    async ({ seed }) => {
      const { loader, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const disputed =
        seed === "submitOnly"
          ? await seedDisputedAssignment(marketplace).then(async (a) => {
              await verdictDispute(a.id);
              return a;
            })
          : await seedDisputedBySecondRejection(marketplace);
      expect(disputed.status).toBe("disputed");
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await loader(
        assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
      )) as { timeline: TimelineData };

      // 「In dispute」存在且是唯一 current（先断言存在，再做否定）。
      const inDispute = result.timeline.filter(
        (item) => item.label === "In dispute",
      );
      expect(inDispute).toHaveLength(1);
      expect(inDispute[0]!.state).toBe("current");
      expect(inDispute[0]!.time).toBeUndefined();
      expect(result.timeline.map((item) => item.label)).not.toContain(
        "Resolved",
      );
      // 「已验收」「已打款」仍在、都是 upcoming（#1288 的显示不变）。
      const accepted = result.timeline.filter(
        (item) => item.label === "Accepted",
      );
      const paidOut = result.timeline.filter(
        (item) => item.label === "Paid out",
      );
      expect(accepted).toHaveLength(1);
      expect(paidOut).toHaveLength(1);
      expect(accepted[0]!.state).toBe("upcoming");
      expect(paidOut[0]!.state).toBe("upcoming");
    },
  );
});

describe("/worker/assignments/:assignmentId loader：质保到期日（#329，#2419 本地化）", () => {
  it("accepted（en）：下发质保到期日 = Acceptance 的 NZ 本地日期 + 快照天数（moving 7 天），与 Requester 端同款本地化格式", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as { status: string; warrantyEndDate: string | null };

    expect(result.status).toBe("accepted");
    // accept 发生在 FakeClock 的 2027-01-10T08:00Z（NZ 10 Jan 21:00，
    // NZDT +13）：NZ 本地日期 2027-01-10 + 7 天 = 2027-01-17；#2419 起
    // 不再下发原始 dayKey，按阅读者语言本地化（en-NZ「17 Jan 2027」，
    // 与 Requester 端 request.jobs.$jobId 的 formatDayKey 同一款）。
    expect(result.warrantyEndDate).toBe("17 Jan 2027");
  });

  it("accepted（zh-CN）：同一到期日按中文字典格式「2027年1月17日」（#2419）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const langCookie = await serializeLangCookie("zh-CN");

    const result = (await loader(
      assignmentLoaderArgs(accepted.id, {
        Cookie: `${cookie}; ${langCookie}`,
      }),
    )) as { warrantyEndDate: string | null };

    expect(result.warrantyEndDate).toBe("2027年1月17日");
  });

  it("未 accepted（grabbed）：不下发质保到期日（null，页面不显示）", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { status: string; warrantyEndDate: string | null };

    expect(result.status).toBe("grabbed");
    expect(result.warrantyEndDate).toBe(null);
  });
});

describe("/worker/assignments/:assignmentId loader：完工最少照片数（#2419）", () => {
  /** 与 seedGrabbedAssignment 同构：用指定的 Category 快照种一张已抢的
   *  单（minPhotos 的取值只用这条路径，不推进状态）。 */
  async function seedGrabbedWithSnapshot(category: CategorySnapshot) {
    const job = await seedOpenJob(workerRouteState.repo!, category);
    const assignment = await workerRouteState.repo!.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    return assignment!;
  }

  it("有 Category 快照：下发快照的 minPhotos（3 张，不是默认值）", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 快照的 minPhotos 改成 3：与默认值 2 区分，锁「取快照」而不是
    // 碰巧回落默认。
    const assignment = await seedGrabbedWithSnapshot({
      ...snapshotOfPreset("moving"),
      minPhotos: 3,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { minPhotos: number };

    expect(result.minPhotos).toBe(3);
  });

  it("旧 Job 没有 Category 快照：下发默认值 DEFAULT_MIN_PHOTOS（2）", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!, undefined, {
      legacy: true,
    });
    const assignment = await workerRouteState.repo!.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment!.id, { Cookie: cookie }),
    )) as { minPhotos: number };

    expect(result.minPhotos).toBe(DEFAULT_MIN_PHOTOS);
  });
});

describe("/worker/assignments/:assignmentId loader：地址与电话（#577）", () => {
  /** requester-1 的电话（seedWorkerRouteUsers）：任何状态、任何角色的
   * 响应里都不该出现——Worker 任何时候都看不到 requester 电话。 */
  const REQUESTER_PHONE = "+64210000001";
  /** seedOpenJob 的完整地址四字段（street / postcode 是受限字段）。 */
  const STREET = "12 Main Street";
  const POSTCODE = "1060";
  /** postcode 的边界正则（#802）：前后都不是十六进制字符或连字符才算
   * 命中，写法同 smoke:prod 的 containsLeakMarker——测试里的 id 全是
   * 十六进制 UUID，裸 toContain 会把撞型的 UUID 误判成泄露。 */
  const POSTCODE_PATTERN = new RegExp(
    `(?<![0-9A-Fa-f-])${POSTCODE}(?![0-9A-Fa-f-])`,
  );

  /** 带边界的「不含邮编」：替换原先的 not.toContain(POSTCODE)。 */
  function expectNoPostcode(text: string): void {
    expect(text).not.toMatch(POSTCODE_PATTERN);
  }

  /** loader 下发的 address 形状（宽串写起来短）。 */
  type AddressData = {
    street: string | null;
    suburb: string | null;
    city: string | null;
    postcode: string | null;
  };

  it("grabbed：本单 Worker 拿到完整地址（街道、suburb、city、postcode），响应里没有 requester 电话", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { address: AddressData };

    expect(result.address).toEqual({
      street: STREET,
      suburb: "Mt Wellington",
      city: "Auckland",
      postcode: POSTCODE,
    });
    // 正向对照：边界正则真能命中下发的 postcode——否则上面的
    // expectNoPostcode 全是恒过（识别失效时泄露检查在空跑）。
    expect(JSON.stringify(result)).toMatch(POSTCODE_PATTERN);
    expect(JSON.stringify(result)).not.toContain(REQUESTER_PHONE);
  });

  it("accepted：只剩 suburb 和 city，没有街道、postcode、电话", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as { address: AddressData };

    expect(result.address).toEqual({
      street: null,
      suburb: "Mt Wellington",
      city: "Auckland",
      postcode: null,
    });
    expect(JSON.stringify(result)).not.toContain(STREET);
    expectNoPostcode(JSON.stringify(result));
    expect(JSON.stringify(result)).not.toContain(REQUESTER_PHONE);
  });

  it("withdrawn（#616）：退出前拿得到完整地址，退出后只剩 suburb 和 city，没有街道、postcode、电话", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", job.id);
    await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
      }),
    );
    await marketplace.proposeVariation("worker-1", grabbed.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.rejectVariation("requester-1", grabbed.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 对照：退出前（checkedIn、Variation 已被拒）仍是完整地址，
    // 证明下面的 null 来自退出，而不是造数缺字段。
    const before = (await loader(
      assignmentLoaderArgs(grabbed.id, { Cookie: cookie }),
    )) as { address: AddressData };
    expect(before.address.street).toBe(STREET);
    expect(before.address.postcode).toBe(POSTCODE);

    await marketplace.withdrawAfterRejectedVariation("worker-1", grabbed.id);
    const result = (await loader(
      assignmentLoaderArgs(grabbed.id, { Cookie: cookie }),
    )) as { address: AddressData };

    expect(result.address).toEqual({
      street: null,
      suburb: "Mt Wellington",
      city: "Auckland",
      postcode: null,
    });
    expect(JSON.stringify(result)).not.toContain(STREET);
    expectNoPostcode(JSON.stringify(result));
    expect(JSON.stringify(result)).not.toContain(REQUESTER_PHONE);
  });

  // 直调 loader 区分不出 .data 请求（构造的 URL 始终是页面形态），
  // 下面两个用例只测页面请求；.data 的序列化由 smoke:prod 的
  // checkRoutesDoNotLeak 用真实 HTTP 覆盖（workerB 与 requester 两个
  // 会话都会请求真实单的页面与 .data，#688）。
  it("别的 Worker：页面 404，响应里没有街道和电话特征串", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs(assignment.id, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(JSON.stringify(caught)).not.toContain(STREET);
    expectNoPostcode(JSON.stringify(caught));
    expect(JSON.stringify(caught)).not.toContain(REQUESTER_PHONE);
  });

  it("Requester / Operator：页面 403，响应里没有街道和电话特征串", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();

    for (const userId of ["requester-1", "operator-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);

      const caught = await catchThrown(() =>
        loader(assignmentLoaderArgs(assignment.id, { Cookie: cookie })),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect(JSON.stringify(caught)).not.toContain(STREET);
      expectNoPostcode(JSON.stringify(caught));
      expect(JSON.stringify(caught)).not.toContain(REQUESTER_PHONE);
    }
  });

  it("Dispute 进行中：本单 Worker 仍拿到完整地址，没有电话", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as { status: string; address: AddressData };

    // Assignment 停在 disputed（#426：结案也不改状态）。
    expect(result.status).toBe("disputed");
    expect(result.address).toEqual({
      street: STREET,
      suburb: "Mt Wellington",
      city: "Auckland",
      postcode: POSTCODE,
    });
    expect(JSON.stringify(result)).not.toContain(REQUESTER_PHONE);
  });

  it("Dispute 经财务确认结案后：只剩 suburb 和 city，没有电话", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    // 结案用 core 门面直接造（现在没有 Operator 的 Dispute 页面）：
    // disputes 单例与 marketplace 共用 repo / clock（worker-routes.ts），
    // operator-1 是 finance。
    const { getServerDisputes } = await import("../core/marketplace.server");
    const disputes = getServerDisputes();
    await disputes.submitMoneyVerdict("operator-2", disputed.id, {
      kind: "payWorker",
    });
    await disputes.confirmVerdict("operator-1", disputed.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as { status: string; address: AddressData };

    // Assignment 状态仍停在 disputed，裁剪以 Dispute 记录为准（#426）。
    expect(result.status).toBe("disputed");
    expect(result.address).toEqual({
      street: null,
      suburb: "Mt Wellington",
      city: "Auckland",
      postcode: null,
    });
    expect(JSON.stringify(result)).not.toContain(STREET);
    expectNoPostcode(JSON.stringify(result));
    expect(JSON.stringify(result)).not.toContain(REQUESTER_PHONE);
  });
});

describe("/worker/assignments/:assignmentId 页面：地址卡片（#577）", () => {
  it("有地址时：显示标题和拼接后的完整地址", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "en",
      address: {
        street: "12 Main Street",
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: "1060",
      },
    });

    expect(html).toContain("Address");
    expect(html).toContain("12 Main Street, Mt Wellington, Auckland, 1060");
  });

  it("地址四字段全空（已 Acceptance / 结案后郊区也缺）：不渲染地址卡片", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "accepted",
      lang: "en",
      address: { street: null, suburb: null, city: null, postcode: null },
    });

    expect(html).not.toContain("Address");
  });

  it("只剩 suburb 和 city（Acceptance 之后）：显示 suburb、city，不显示街道", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "accepted",
      lang: "en",
      address: {
        street: null,
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: null,
      },
    });

    expect(html).toContain("Address");
    expect(html).toContain("Mt Wellington, Auckland");
    expect(html).not.toContain("12 Main Street");
  });
});

describe("/worker/assignments/:assignmentId loader：在地图中打开（#1522）", () => {
  /** 期望值是手写的编码字面量（页面显示的地址串里空格 → %20、逗号 →
   *  %2C），不在测试里调 mapSearchUrl 自证。 */
  const MAPS = "https://www.google.com/maps/search/?api=1&query=";
  const PICKUP_MAP_URL = `${MAPS}12%20Main%20Street%2C%20Mt%20Wellington%2C%20Auckland%2C%201060`;
  const DROPOFF_MAP_URL = `${MAPS}128%20Ponsonby%20Road%2C%20Ponsonby%2C%20Auckland%2C%201011`;

  type MapLinks = {
    pickupMapUrl: string | null;
    dropoffMapUrl: string | null;
  };
  type AssignmentLoader = Awaited<ReturnType<typeof loadAssignment>>["loader"];

  /** 带给定会话读一次 loader，只取两个地图链接（每个用例只
   *  loadAssignment 一次：resetModules 后路由模块另起一份实例）。 */
  async function mapLinksOf(
    loader: AssignmentLoader,
    cookie: string,
    assignmentId: string,
  ): Promise<MapLinks> {
    const result = (await loader(
      assignmentLoaderArgs(assignmentId, { Cookie: cookie }),
    )) as MapLinks;
    return {
      pickupMapUrl: result.pickupMapUrl,
      dropoffMapUrl: result.dropoffMapUrl,
    };
  }

  it("grabbed（非送货类）：取货地址的链接是完整地址的编码；没有送达地址，也就没有送达链接", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    expect(await mapLinksOf(loader, cookie, assignment.id)).toEqual({
      pickupMapUrl: PICKUP_MAP_URL,
      dropoffMapUrl: null,
    });
  });

  it("grabbed 送货类：取货、送达各一个链接，各自按完整地址编码", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment({ delivery: true });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    expect(await mapLinksOf(loader, cookie, assignment.id)).toEqual({
      pickupMapUrl: PICKUP_MAP_URL,
      dropoffMapUrl: DROPOFF_MAP_URL,
    });
  });

  it("accepted：两个链接都是 null，响应里没有任何地图链接（只剩 suburb / city）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace, {
      delivery: true,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as MapLinks & Record<string, unknown>;

    expect(result.pickupMapUrl).toBe(null);
    expect(result.dropoffMapUrl).toBe(null);
    expect(JSON.stringify(result)).not.toContain("google.com/maps");
  });

  it("withdrawn（#616）：退出前有取货链接，退出后为 null", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", job.id);
    await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
      }),
    );
    await marketplace.proposeVariation("worker-1", grabbed.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.rejectVariation("requester-1", grabbed.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 对照：退出前链接在，证明下面的 null 来自退出，而不是造数缺字段。
    expect(await mapLinksOf(loader, cookie, grabbed.id)).toEqual({
      pickupMapUrl: PICKUP_MAP_URL,
      dropoffMapUrl: null,
    });

    await marketplace.withdrawAfterRejectedVariation("worker-1", grabbed.id);

    expect(await mapLinksOf(loader, cookie, grabbed.id)).toEqual({
      pickupMapUrl: null,
      dropoffMapUrl: null,
    });
  });

  it("送货单 Dispute 进行中：两个链接都在；结案后都是 null", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace, {
      delivery: true,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    expect(await mapLinksOf(loader, cookie, disputed.id)).toEqual({
      pickupMapUrl: PICKUP_MAP_URL,
      dropoffMapUrl: DROPOFF_MAP_URL,
    });

    // 结案用 core 门面直接造（写法同「地址与电话」的结案用例）。
    const { getServerDisputes } = await import("../core/marketplace.server");
    const disputes = getServerDisputes();
    await disputes.submitMoneyVerdict("operator-2", disputed.id, {
      kind: "payWorker",
    });
    await disputes.confirmVerdict("operator-1", disputed.id);

    expect(await mapLinksOf(loader, cookie, disputed.id)).toEqual({
      pickupMapUrl: null,
      dropoffMapUrl: null,
    });
  });
});

describe("/worker/assignments/:assignmentId loader：提交前定位核对的对比点（#1903）", () => {
  // 测试坐标任取（不与种子地址的 suburb 中心点对齐也无所谓：下发只看
  // 精确坐标存在与否，距离计算在浏览器端）。
  const PICKUP_COORDS = { lat: -36.8985, lng: 174.9033 };
  const DROPOFF_COORDS = { lat: -36.8572, lng: 174.7628 };

  type Targets = {
    checkInTarget: { lat: number; lng: number } | null;
    evidenceTarget: { lat: number; lng: number } | null;
  };
  type AssignmentLoader = Awaited<ReturnType<typeof loadAssignment>>["loader"];

  /** 带给定会话读一次 loader，只取两个对比点（每个用例只
   *  loadAssignment 一次：resetModules 后路由模块另起一份实例）。 */
  async function targetsOf(
    loader: AssignmentLoader,
    cookie: string,
    assignmentId: string,
  ): Promise<Targets> {
    const result = (await loader(
      assignmentLoaderArgs(assignmentId, { Cookie: cookie }),
    )) as Targets;
    return {
      checkInTarget: result.checkInTarget,
      evidenceTarget: result.evidenceTarget,
    };
  }

  it("grabbed 施工单带精确坐标：Check-in 与完工都下发取货（Job 地址）坐标", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment({
      coords: { addressLat: PICKUP_COORDS.lat, addressLng: PICKUP_COORDS.lng },
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    expect(await targetsOf(loader, cookie, assignment.id)).toEqual({
      checkInTarget: PICKUP_COORDS,
      evidenceTarget: PICKUP_COORDS,
    });
  });

  it("grabbed 送货单带两组坐标：Check-in（取货）下发取货坐标、完工下发送达坐标", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment({
      delivery: true,
      coords: {
        addressLat: PICKUP_COORDS.lat,
        addressLng: PICKUP_COORDS.lng,
        dropoffLat: DROPOFF_COORDS.lat,
        dropoffLng: DROPOFF_COORDS.lng,
      },
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    expect(await targetsOf(loader, cookie, assignment.id)).toEqual({
      checkInTarget: PICKUP_COORDS,
      evidenceTarget: DROPOFF_COORDS,
    });
  });

  it("accepted：两个对比点都是 null（restricted 裁剪），响应里没有坐标", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace, {
      coords: {
        addressLat: PICKUP_COORDS.lat,
        addressLng: PICKUP_COORDS.lng,
        dropoffLat: DROPOFF_COORDS.lat,
        dropoffLng: DROPOFF_COORDS.lng,
      },
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as Targets & Record<string, unknown>;

    expect(result.checkInTarget).toBe(null);
    expect(result.evidenceTarget).toBe(null);
    expect(JSON.stringify(result)).not.toContain(String(PICKUP_COORDS.lat));
    expect(JSON.stringify(result)).not.toContain(String(DROPOFF_COORDS.lat));
  });

  it("Job 没存精确坐标：两个对比点都是 null（只有 suburb 估算不核对）", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    expect(await targetsOf(loader, cookie, assignment.id)).toEqual({
      checkInTarget: null,
      evidenceTarget: null,
    });
  });
});

// 带对比点的水合形状渲染（#1903）：SSR 不体现核对行为（弹框只在采集
// 回调里开，e2e 覆盖），这里锁的是页面吃下新 loaderData 字段后照常
// 渲染——施工单、送货单两种对比点各渲染一次，Acceptance 后两个表单
// 都不出现。按钮按元素断言（buttonTagsByName），不在整段 HTML 里搜词。
describe("/worker/assignments/:assignmentId 页面：定位核对的对比点（#1903）", () => {
  const TARGET = { lat: -36.8985, lng: 174.9033 };

  it("grabbed 施工单带对比点：签到表单照常渲染、按钮可用，完工表单不出现", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "en",
      checkInTarget: TARGET,
      evidenceTarget: TARGET,
    });

    const checkIn = buttonTagsByName(html, "Check in");
    expect(checkIn).toHaveLength(1);
    expect(checkIn[0]).not.toMatch(/\bdisabled/);
    expect(buttonTagsByName(html, "Submit evidence")).toHaveLength(0);
  });

  it("grabbed 送货单带对比点：按钮是取货文案（Check-in 就是取货）", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "en",
      isDelivery: true,
      checkInTarget: TARGET,
      evidenceTarget: TARGET,
    });

    expect(buttonTagsByName(html, "Pick up")).toHaveLength(1);
    expect(buttonTagsByName(html, "Check in")).toHaveLength(0);
  });

  it("accepted（对比点是 null）：签到与完工表单都不渲染", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "accepted",
      lang: "en",
      checkInTarget: null,
      evidenceTarget: null,
    });

    expect(buttonTagsByName(html, "Check in")).toHaveLength(0);
    expect(buttonTagsByName(html, "Submit evidence")).toHaveLength(0);
  });
});

describe("/worker/assignments/:assignmentId 页面：在地图中打开（#1522）", () => {
  const PICKUP_ADDRESS = "12 Main Street, Mt Wellington, Auckland, 1060";
  const DROPOFF_ADDRESS = "128 Ponsonby Road, Ponsonby, Auckland, 1011";
  const MAPS = "https://www.google.com/maps/search/?api=1&query=";
  const PICKUP_MAP_URL = `${MAPS}12%20Main%20Street%2C%20Mt%20Wellington%2C%20Auckland%2C%201060`;
  const DROPOFF_MAP_URL = `${MAPS}128%20Ponsonby%20Road%2C%20Ponsonby%2C%20Auckland%2C%201011`;

  /** 地图链接的文字（#3833，EXE-008）：送货单的取货、送达各写明用途，
   *  读屏和肉眼才分得开；不带用途的那条只给非送货单（只有一个
   *  「Address」）用。 */
  const OPEN_IN_MAPS = { en: "Open in Maps", "zh-CN": "在地图中打开" };
  const OPEN_PICKUP_IN_MAPS = {
    en: "Open pickup in Maps",
    "zh-CN": "在地图中打开取货地址",
  };
  const OPEN_DROPOFF_IN_MAPS = {
    en: "Open drop-off in Maps",
    "zh-CN": "在地图中打开送达地址",
  };
  const MAP_LINK_TEXTS = [
    OPEN_IN_MAPS,
    OPEN_PICKUP_IN_MAPS,
    OPEN_DROPOFF_IN_MAPS,
  ].flatMap((names) => Object.values(names));

  /** 已 Grab 的送货单：取货、送达都是完整地址，各有链接。 */
  const GRABBED_DELIVERY = {
    status: "grabbed",
    lang: "en" as const,
    isDelivery: true,
    address: {
      street: "12 Main Street",
      suburb: "Mt Wellington",
      city: "Auckland",
      postcode: "1060",
    },
    dropoff: {
      street: "128 Ponsonby Road",
      suburb: "Ponsonby",
      city: "Auckland",
      postcode: "1011",
    },
    pickupMapUrl: PICKUP_MAP_URL,
    dropoffMapUrl: DROPOFF_MAP_URL,
  };

  /** 渲染结果里的地图链接，按 <a> 元素逐个取 href / target / rel / 文字
   *  （不在整段 HTML 里搜字）；别的 <a> 不算。按「href 指向 Google Maps
   *  或文字是地图链接的几种文案」认：渲染链接的条件被改坏时 href 会丢、
   *  文字还在，同样算渲染了链接。renderToStaticMarkup 把属性里的 & 转义
   *  成 &amp;，先还原。 */
  function mapLinksOf(html: string) {
    return [
      ...html.replaceAll("&amp;", "&").matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g),
    ]
      .map((match) => {
        const attrs = match[1] ?? "";
        const attribute = (name: string) =>
          new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? "";
        return {
          href: attribute("href"),
          target: attribute("target"),
          rel: attribute("rel"),
          text: (match[2] ?? "").replace(/<[^>]*>/g, ""),
        };
      })
      .filter(
        (link) =>
          link.href.startsWith("https://www.google.com/maps/") ||
          MAP_LINK_TEXTS.some((text) => text === link.text),
      );
  }

  /** 含某段文字的 <p> 元素（地址标签和地址在同一行）：断言链接紧跟在
   *  哪条地址旁，以及「没有链接」时地址行确实渲染了。 */
  function paragraphsContaining(html: string, text: string): string[] {
    return [...html.matchAll(/<p\b[^>]*>[\s\S]*?<\/p>/g)]
      .map((match) => match[0])
      .filter((paragraph) => paragraph.includes(text));
  }

  it("送货单（已 Grab）：取货地址旁的链接是「Open pickup in Maps」、送达地址旁的链接是「Open drop-off in Maps」，各 1 个，新标签页打开、带 noopener noreferrer", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, GRABBED_DELIVERY);

    // 两个链接的文字不同，无障碍名称就是各自的文字。整页的地图链接
    // 恰好这两个，文字里不带用途的「Open in Maps」一个也没有。
    expect(mapLinksOf(html)).toEqual([
      {
        href: PICKUP_MAP_URL,
        target: "_blank",
        rel: "noopener noreferrer",
        text: OPEN_PICKUP_IN_MAPS.en,
      },
      {
        href: DROPOFF_MAP_URL,
        target: "_blank",
        rel: "noopener noreferrer",
        text: OPEN_DROPOFF_IN_MAPS.en,
      },
    ]);
    expect(
      mapLinksOf(html).filter((link) => link.text === OPEN_IN_MAPS.en),
    ).toHaveLength(0);

    // 链接紧跟在各自的地址旁：取货地址、送达地址各只出现一次，链接
    // 分别在它们所在的那一行里。
    const pickupLines = paragraphsContaining(html, PICKUP_ADDRESS);
    const dropoffLines = paragraphsContaining(html, DROPOFF_ADDRESS);
    expect(pickupLines).toHaveLength(1);
    expect(dropoffLines).toHaveLength(1);
    expect(mapLinksOf(pickupLines[0]!).map((link) => link.href)).toEqual([
      PICKUP_MAP_URL,
    ]);
    expect(mapLinksOf(dropoffLines[0]!).map((link) => link.href)).toEqual([
      DROPOFF_MAP_URL,
    ]);
  });

  it("非送货单（已 Grab）：只有「Address」旁的一个链接，文字仍是「Open in Maps」", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "en",
      address: GRABBED_DELIVERY.address,
      pickupMapUrl: PICKUP_MAP_URL,
    });

    // 地址行存在且唯一，链接在它里面——后面的「只有这一个」才不会空过。
    const pickupLines = paragraphsContaining(html, PICKUP_ADDRESS);
    expect(pickupLines).toHaveLength(1);
    expect(mapLinksOf(pickupLines[0]!)).toEqual([
      {
        href: PICKUP_MAP_URL,
        target: "_blank",
        rel: "noopener noreferrer",
        text: OPEN_IN_MAPS.en,
      },
    ]);
    // 整页的地图链接只有这一个：没有写明取货 / 送达用途的文字。
    expect(mapLinksOf(html).map((link) => link.text)).toEqual([
      OPEN_IN_MAPS.en,
    ]);
  });

  it("Acceptance 之后（只剩 suburb / city）：地址行还在，但没有链接", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "accepted",
      lang: "en",
      isDelivery: true,
      address: {
        street: null,
        suburb: "Mt Wellington",
        city: "Auckland",
        postcode: null,
      },
      pickupMapUrl: null,
      dropoffMapUrl: null,
    });

    // 先断言地址行存在且唯一，否则下面的「没有链接」会空过。链接按
    // 「指向 Google Maps 或文字是地图链接的文案」认：去掉 null 判断时
    // href 会丢、文字还在，同样算渲染了链接。
    expect(paragraphsContaining(html, "Mt Wellington, Auckland")).toHaveLength(1);
    expect(mapLinksOf(html)).toEqual([]);
  });

  it("zh-CN：取货地址旁的链接是「在地图中打开取货地址」、送达地址旁的链接是「在地图中打开送达地址」，各 1 个", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, { ...GRABBED_DELIVERY, lang: "zh-CN" });

    expect(mapLinksOf(html)).toEqual([
      {
        href: PICKUP_MAP_URL,
        target: "_blank",
        rel: "noopener noreferrer",
        text: OPEN_PICKUP_IN_MAPS["zh-CN"],
      },
      {
        href: DROPOFF_MAP_URL,
        target: "_blank",
        rel: "noopener noreferrer",
        text: OPEN_DROPOFF_IN_MAPS["zh-CN"],
      },
    ]);
    // 文字里不带用途的「在地图中打开」一个也没有（上面已断言两个链接
    // 都在）。
    expect(
      mapLinksOf(html).filter((link) => link.text === OPEN_IN_MAPS["zh-CN"]),
    ).toHaveLength(0);

    // 链接紧跟在各自的地址旁：取货地址、送达地址各只出现一次，链接
    // 分别在它们所在的那一行里。
    const pickupLines = paragraphsContaining(html, PICKUP_ADDRESS);
    const dropoffLines = paragraphsContaining(html, DROPOFF_ADDRESS);
    expect(pickupLines).toHaveLength(1);
    expect(dropoffLines).toHaveLength(1);
    expect(
      mapLinksOf(pickupLines[0]!).map((link) => link.text),
    ).toEqual([OPEN_PICKUP_IN_MAPS["zh-CN"]]);
    expect(
      mapLinksOf(dropoffLines[0]!).map((link) => link.text),
    ).toEqual([OPEN_DROPOFF_IN_MAPS["zh-CN"]]);
  });
});

describe("/worker/assignments/:assignmentId 页面：送货信息与取货（#690）", () => {
  /** 一份 loader 的送货 hydration（grabbed：送货字段都在）。 */
  const DELIVERY_HYDRATION = {
    status: "grabbed" as const,
    lang: "en" as const,
    isDelivery: true,
    pickupReference: "PM-48213",
    dropoff: {
      street: "128 Ponsonby Road",
      suburb: "Ponsonby",
      city: "Auckland",
      postcode: "1011",
    },
    cargoSize: "12 lengths of 4.8 m timber",
    cargoWeightKg: 180,
  };

  it("送货单：显示提货单号、送达地址、尺寸、重量；Check-in 区块换成取货文案", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, DELIVERY_HYDRATION);

    expect(html).toContain("Pickup reference");
    expect(html).toContain("PM-48213");
    expect(html).toContain("Drop-off address");
    expect(html).toContain("128 Ponsonby Road, Ponsonby, Auckland, 1011");
    expect(html).toContain("Size");
    expect(html).toContain("12 lengths of 4.8 m timber");
    expect(html).toContain("Weight");
    expect(html).toContain("180 kg");
    // 取货区块（标题 / 按钮 / 照片标签）替代签到文案。
    expect(html).toContain("Pick up");
    expect(html).toContain("Photo at pickup");
    expect(html).not.toContain("Check in");
    expect(html).not.toContain("Photo before starting");
  });

  it("送货单取货后：照片卡标题是取货照片，显示取货时间与照片", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      ...DELIVERY_HYDRATION,
      status: "checkedIn",
      pickedUpAt: "10 Jan 2027, 9:00 pm",
      beforePhotos: [{ src: "/photos/pickup-1" }],
    });

    expect(html).toContain("Photo at pickup");
    expect(html).toContain("Picked up");
    expect(html).toContain("10 Jan 2027, 9:00 pm");
    expect(html).toContain("/photos/pickup-1");
    expect(html).not.toContain("Photo before starting");
  });

  it("zh-CN 的送货单：取货区块与取货照片出现「取货」", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      ...DELIVERY_HYDRATION,
      lang: "zh-CN",
      status: "checkedIn",
      pickedUpAt: "2027年1月10日 9:00 pm",
      beforePhotos: [{ src: "/photos/pickup-1" }],
    });

    expect(html).toContain("取货");
    expect(html).toContain("提货单号");
    expect(html).toContain("送达地址");
    expect(html).not.toContain("到场签到");
    expect(html).not.toContain("开工前照片");
  });

  it("非送货单：不渲染送货信息区块，Check-in 仍是签到文案", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, { status: "grabbed", lang: "en" });

    expect(html).not.toContain("Pickup reference");
    expect(html).not.toContain("Drop-off address");
    expect(html).not.toContain("PM-48213");
    expect(html).not.toContain("Size");
    expect(html).not.toContain("Weight");
    expect(html).not.toContain("Pick up");
    expect(html).not.toContain("Photo at pickup");
    expect(html).toContain("Check in");
    expect(html).toContain("Photo before starting");
  });

  // #1060：状态徽章只在 checkedIn 这一档换文案。不传 pickedUpAt /
  // beforePhotos（renderPage 的 timeline 也是 []）——页面上「Picked up」
  // 只可能来自徽章，避免与取货时间的文案键（同为 "Picked up"）混同。
  it("送货单 checkedIn：状态徽章显示「Picked up」，不出现「Checked in」", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      ...DELIVERY_HYDRATION,
      status: "checkedIn",
    });

    expect(html).toContain("Picked up");
    expect(html).not.toContain("Checked in");
  });

  it("zh-CN 的送货单 checkedIn：状态徽章显示「已取货」，不出现「已签到」", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      ...DELIVERY_HYDRATION,
      status: "checkedIn",
      lang: "zh-CN",
    });

    expect(html).toContain("已取货");
    expect(html).not.toContain("已签到");
  });

  it("非送货单 checkedIn：状态徽章仍是「Checked in」", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, { status: "checkedIn", lang: "en" });

    expect(html).toContain("Checked in");
    expect(html).not.toContain("Picked up");
  });

  // #1259：被打回（rejected）的单，徽章与时间线节点统一用「Sent back /
  // 被打回」（common.status.rejected 改值，Worker / Requester / Operator
  // 共用这一个键）。按元素断言：只取 h1 里的状态徽章，不在整页 HTML 里搜词。
  it("被打回的单：状态徽章显示「Sent back」，不出现「Rejected」", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, { status: "rejected", lang: "en" });

    const badges = h1BadgeTexts(html);
    // 先断言徽章存在且唯一，否定断言才有定位。
    expect(badges).toHaveLength(1);
    expect(badges[0]).toBe("Sent back");
    expect(badges[0]).not.toContain("Rejected");
  });

  it("zh-CN 的被打回的单：状态徽章显示「被打回」，不出现「已拒绝」", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, { status: "rejected", lang: "zh-CN" });

    const badges = h1BadgeTexts(html);
    expect(badges).toHaveLength(1);
    expect(badges[0]).toBe("被打回");
    expect(badges[0]).not.toContain("已拒绝");
  });
});

// 签到未开放（#1619；#2425 起提示移到签到卡片顶部、照片也一起禁用）：
// loader 下发 canCheckIn / checkInOpensAtText，页面把签到（送货单是取货）
// 照片与按钮置灰，卡片顶部出 warning Alert（title 是开放时间、正文是
// 为什么现在不能拍）。按钮、照片与 Alert 都按元素断言
// （buttonTagsByName / inputTagsByName / alertTexts），不在整段 HTML 里搜词。
describe("/worker/assignments/:assignmentId 页面：签到未开放的置灰与提示（#1619）", () => {
  const OPENS_AT_TEXT = "12 Jan 2027, 8:00 am";
  const ZH_OPENS_AT_TEXT = "2027年1月12日 08:00";
  const EN_REASON =
    "Check-in opens 1 hour before the time window starts. You can take the start photo and check in then.";
  const EN_PICKUP_REASON =
    "Pick-up opens 1 hour before the time window starts. You can take the pickup photo and pick up then.";
  const ZH_REASON = "签到在时间窗口开始前 1 小时开放，届时才能拍开工照片并签到。";
  const ZH_PICKUP_REASON = "取货在时间窗口开始前 1 小时开放，届时才能拍取货照片并取货。";
  // 送货单的水合字段（#690 渲染用例的 DELIVERY_HYDRATION 在那个 describe
  // 里，这里取它的关键字段：置灰断言只看取货按钮与提示）。
  const DELIVERY_GRABBED = {
    status: "grabbed" as const,
    lang: "en" as const,
    isDelivery: true,
  };

  it("en 普通单：早于可签到时间时签到照片与按钮都 disabled，顶部 Alert 提示开放时间与原因", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "en",
      canCheckIn: false,
      checkInOpensAtText: OPENS_AT_TEXT,
    });

    const buttons = buttonTagsByName(html, "Check in");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toMatch(/\bdisabled/);
    // 静态渲染（hydrate 前）拍照的 file input 带 name="photo"：未开放时
    // 也禁用，不让用户白拍（#2425）。
    const photos = inputTagsByName(html, "photo");
    expect(photos).toHaveLength(1);
    expect(photos[0]).toMatch(/\bdisabled="/);
    const alerts = alertTexts(html);
    expect(alerts).toEqual([
      { title: `Check-in opens at ${OPENS_AT_TEXT}`, body: EN_REASON },
    ]);
  });

  it("en 普通单：到点后照片与按钮可用、没有 Alert", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "en",
      canCheckIn: true,
      checkInOpensAtText: OPENS_AT_TEXT,
    });

    const buttons = buttonTagsByName(html, "Check in");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).not.toMatch(/\bdisabled/);
    const photos = inputTagsByName(html, "photo");
    expect(photos).toHaveLength(1);
    expect(photos[0]).not.toMatch(/\bdisabled="/);
    expect(alertTexts(html)).toEqual([]);
  });

  it("en 送货单：取货照片与按钮置灰，顶部 Alert 提示 Pick-up opens at 与原因", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      ...DELIVERY_GRABBED,
      canCheckIn: false,
      checkInOpensAtText: OPENS_AT_TEXT,
    });

    const buttons = buttonTagsByName(html, "Pick up");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toMatch(/\bdisabled/);
    const photos = inputTagsByName(html, "photo");
    expect(photos).toHaveLength(1);
    expect(photos[0]).toMatch(/\bdisabled="/);
    const alerts = alertTexts(html);
    expect(alerts).toEqual([
      { title: `Pick-up opens at ${OPENS_AT_TEXT}`, body: EN_PICKUP_REASON },
    ]);
  });

  it("zh-CN 普通单：签到照片与按钮置灰，顶部 Alert 提示「可在 … 后签到」与原因", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "zh-CN",
      canCheckIn: false,
      checkInOpensAtText: ZH_OPENS_AT_TEXT,
    });

    const buttons = buttonTagsByName(html, "提交签到");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toMatch(/\bdisabled/);
    const photos = inputTagsByName(html, "photo");
    expect(photos).toHaveLength(1);
    expect(photos[0]).toMatch(/\bdisabled="/);
    const alerts = alertTexts(html);
    expect(alerts).toEqual([
      { title: `可在 ${ZH_OPENS_AT_TEXT} 后签到`, body: ZH_REASON },
    ]);
  });

  it("zh-CN 送货单：取货照片与按钮置灰，顶部 Alert 提示「可在 … 后取货」与原因", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      ...DELIVERY_GRABBED,
      lang: "zh-CN",
      canCheckIn: false,
      checkInOpensAtText: ZH_OPENS_AT_TEXT,
    });

    const buttons = buttonTagsByName(html, "取货");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toMatch(/\bdisabled/);
    const photos = inputTagsByName(html, "photo");
    expect(photos).toHaveLength(1);
    expect(photos[0]).toMatch(/\bdisabled="/);
    const alerts = alertTexts(html);
    expect(alerts).toEqual([
      { title: `可在 ${ZH_OPENS_AT_TEXT} 后取货`, body: ZH_PICKUP_REASON },
    ]);
  });

  // 页面与 Core 的时钟有毫秒级不一致：页面已放行（canCheckIn true）时
  // Core 仍可能拒——400 带回的可签到时间也显示同样的提示，但照片与按钮
  // 此刻都可用（禁用条件用 canCheckIn，不是 showCheckInHint）。
  it("Core 拒过早签到（400 带 checkInOpensAtText）：canCheckIn 已为 true 时显示提示但照片与按钮可用", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "en",
      canCheckIn: true,
      checkInOpensAtText: OPENS_AT_TEXT,
      actionData: { checkInOpensAtText: OPENS_AT_TEXT },
    });

    const buttons = buttonTagsByName(html, "Check in");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).not.toMatch(/\bdisabled/);
    const photos = inputTagsByName(html, "photo");
    expect(photos).toHaveLength(1);
    expect(photos[0]).not.toMatch(/\bdisabled="/);
    const alerts = alertTexts(html);
    expect(alerts).toEqual([
      { title: `Check-in opens at ${OPENS_AT_TEXT}`, body: EN_REASON },
    ]);
  });
});

// 迟到提示（#2816 X10）：grabbed 且下发 lateCheckInDeadlineText 时签到
// 卡片顶部出 warning Alert（正文只有一句「已迟到，请在 … 前签到」，没有
// title——与未开放提示的 title + 正文形状不同）；没下发时不出这条。
describe("/worker/assignments/:assignmentId 页面：迟到提示（#2816 X10）", () => {
  const OPENS_AT_TEXT = "12 Jan 2027, 8:00 am";
  const EN_REASON =
    "Check-in opens 1 hour before the time window starts. You can take the start photo and check in then.";
  it("en：下发 lateCheckInDeadlineText 时签到卡片出「You're late — check in before …」warning Alert，按钮可用", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "en",
      canCheckIn: true,
      lateCheckInDeadlineText: "9:30 am",
    });

    // 迟到时签到已开放：按钮可用，只有这一条 Alert。
    const buttons = buttonTagsByName(html, "Check in");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).not.toMatch(/\bdisabled/);
    expect(alertTexts(html)).toEqual([
      { title: "", body: "You're late — check in before 9:30 am" },
    ]);
  });

  it("zh-CN：下发时显示「已迟到，请在 … 前签到」", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "zh-CN",
      canCheckIn: true,
      // 串由 loader 按阅读者语言格式化好（zh-CN 的时间是 24 小时制），
      // 组件只替换 {time}。
      lateCheckInDeadlineText: "09:30",
    });

    expect(buttonTagsByName(html, "提交签到")).toHaveLength(1);
    expect(alertTexts(html)).toEqual([
      { title: "", body: "已迟到，请在 09:30 前签到" },
    ]);
  });

  it("重新放出的单（en）：提示改「Check in before …」，不含 late", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "en",
      canCheckIn: true,
      lateCheckInDeadlineText: "9:30 am",
      reopened: true,
    });

    // warning Alert 唯一，正文是只报截止时刻的新文案，不带 late。
    const alerts = alertTexts(html);
    expect(alerts).toEqual([{ title: "", body: "Check in before 9:30 am" }]);
    expect(alerts[0].body).not.toContain("late");
    expect(alerts[0].body).not.toContain("迟到");
  });

  it("重新放出的单（zh-CN）：提示改「请在 … 前签到」，不含迟到", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "zh-CN",
      canCheckIn: true,
      lateCheckInDeadlineText: "09:30",
      reopened: true,
    });

    const alerts = alertTexts(html);
    expect(alerts).toEqual([{ title: "", body: "请在 09:30 前签到" }]);
    expect(alerts[0].body).not.toContain("迟到");
    expect(alerts[0].body).not.toContain("late");
  });

  it("没下发（开始前）：签到卡只有未开放提示，没有迟到提示", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "en",
      canCheckIn: false,
      checkInOpensAtText: OPENS_AT_TEXT,
    });

    expect(buttonTagsByName(html, "Check in")).toHaveLength(1);
    expect(alertTexts(html)).toEqual([
      { title: `Check-in opens at ${OPENS_AT_TEXT}`, body: EN_REASON },
    ]);
  });
});

describe("/worker/assignments/:assignmentId loader：送货信息（#690）", () => {
  /** loader 下发的 dropoff 形状（宽串写起来短）。 */
  type DropoffData = {
    street: string | null;
    suburb: string | null;
    city: string | null;
    postcode: string | null;
  };
  type DeliveryData = {
    isDelivery: boolean;
    pickupReference: string | null;
    dropoff: DropoffData;
    cargoSize: string | null;
    cargoWeightKg: number | null;
  };

  /** 走真实命令推进到 accepted 的送货单（对照 seedAcceptedAssignment，
   *  换成 delivery 快照 + 送货字段；delivery 预置最少 1 张凭证照片）。 */
  async function seedAcceptedDeliveryAssignment(marketplace: Marketplace) {
    const job = await seedOpenJob(
      workerRouteState.repo!,
      snapshotOfPreset("delivery"),
      { delivery: DELIVERY_JOB_SEED },
    );
    const grabbed = await marketplace.grab("worker-1", job.id);
    await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
      }),
    );
    await marketplace.submitCompletionEvidence("worker-1", grabbed.id, {
      photos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
      note: { text: "Delivered.", lang: "en" },
    });
    return marketplace.accept("requester-1", grabbed.id);
  }

  it("grabbed 的送货单：下发 isDelivery、Pickup Reference、送达地址、尺寸、重量", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment({ delivery: true });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as DeliveryData;

    expect(result.isDelivery).toBe(true);
    expect(result.pickupReference).toBe("PM-48213");
    expect(result.dropoff).toEqual({
      street: "128 Ponsonby Road",
      suburb: "Ponsonby",
      city: "Auckland",
      postcode: "1011",
    });
    expect(result.cargoSize).toBe("12 lengths of 4.8 m timber");
    expect(result.cargoWeightKg).toBe(180);
  });

  it("accepted 的送货单：Pickup Reference 和送达地址不再下发（页面与 .data 请求都不含特征串），尺寸重量照旧", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedDeliveryAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const suffix of ["", ".data"]) {
      const args = {
        request: new Request(
          `http://x/worker/assignments/${accepted.id}${suffix}`,
          { headers: { Cookie: cookie } },
        ),
        params: { assignmentId: accepted.id },
        context: {},
      } as Route.LoaderArgs;
      const result = (await loader(args)) as DeliveryData;

      expect(result.isDelivery).toBe(true);
      expect(result.pickupReference).toBeNull();
      expect(result.dropoff).toEqual({
        street: null,
        suburb: null,
        city: null,
        postcode: null,
      });
      // 尺寸和重量是公开字段，Acceptance 之后仍可见（#12 决定 5）。
      expect(result.cargoSize).toBe("12 lengths of 4.8 m timber");
      expect(result.cargoWeightKg).toBe(180);
      // restricted 字段整个响应里都不出现（提货单号与送达街道是隐私数据）。
      expect(JSON.stringify(result)).not.toContain("PM-48213");
      expect(JSON.stringify(result)).not.toContain("Ponsonby");
    }
  });

  it("withdrawn 的送货单：Pickup Reference 和送达地址不再下发（页面与 .data 请求都不含特征串），尺寸重量照旧", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(
      workerRouteState.repo!,
      snapshotOfPreset("delivery"),
      { delivery: DELIVERY_JOB_SEED },
    );
    const grabbed = await marketplace.grab("worker-1", job.id);
    await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
      }),
    );
    await marketplace.proposeVariation("worker-1", grabbed.id, {
      amount: 5000,
      note: { text: "Larger truck needed", lang: "en" },
    });
    await marketplace.rejectVariation("requester-1", grabbed.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 对照：退出前（checkedIn、Variation 已被拒）Pickup Reference 仍
    // 下发，证明下面的 null 来自退出，而不是造数缺字段。
    const before = (await loader(
      assignmentLoaderArgs(grabbed.id, { Cookie: cookie }),
    )) as DeliveryData;
    expect(before.pickupReference).toBe("PM-48213");

    await marketplace.withdrawAfterRejectedVariation("worker-1", grabbed.id);

    for (const suffix of ["", ".data"]) {
      const args = {
        request: new Request(
          `http://x/worker/assignments/${grabbed.id}${suffix}`,
          { headers: { Cookie: cookie } },
        ),
        params: { assignmentId: grabbed.id },
        context: {},
      } as Route.LoaderArgs;
      const result = (await loader(args)) as DeliveryData;

      expect(result.isDelivery).toBe(true);
      expect(result.pickupReference).toBeNull();
      expect(result.dropoff).toEqual({
        street: null,
        suburb: null,
        city: null,
        postcode: null,
      });
      // 尺寸和重量是公开字段，退出后仍可见（#12 决定 5）。
      expect(result.cargoSize).toBe("12 lengths of 4.8 m timber");
      expect(result.cargoWeightKg).toBe(180);
      expect(JSON.stringify(result)).not.toContain("PM-48213");
      expect(JSON.stringify(result)).not.toContain("Ponsonby");
    }
  });

  it("Dispute 已结案的送货单：Pickup Reference 和送达地址不再下发（页面与 .data 请求都不含特征串），尺寸重量照旧", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace, {
      delivery: true,
    });
    // 结案用 core 门面直接造（现在没有 Operator 的 Dispute 页面）：
    // disputes 单例与 marketplace 共用 repo / clock（worker-routes.ts），
    // operator-1 是 finance。
    const { getServerDisputes } = await import("../core/marketplace.server");
    const disputes = getServerDisputes();
    await disputes.submitMoneyVerdict("operator-2", disputed.id, {
      kind: "payWorker",
    });
    await disputes.confirmVerdict("operator-1", disputed.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const suffix of ["", ".data"]) {
      const args = {
        request: new Request(
          `http://x/worker/assignments/${disputed.id}${suffix}`,
          { headers: { Cookie: cookie } },
        ),
        params: { assignmentId: disputed.id },
        context: {},
      } as Route.LoaderArgs;
      const result = (await loader(args)) as DeliveryData & { status: string };

      // Assignment 状态仍停在 disputed，裁剪以 Dispute 记录为准（#426）。
      expect(result.status).toBe("disputed");
      expect(result.isDelivery).toBe(true);
      expect(result.pickupReference).toBeNull();
      expect(result.dropoff).toEqual({
        street: null,
        suburb: null,
        city: null,
        postcode: null,
      });
      // 尺寸和重量是公开字段，结案后仍可见（#12 决定 5）。
      expect(result.cargoSize).toBe("12 lengths of 4.8 m timber");
      expect(result.cargoWeightKg).toBe(180);
      expect(JSON.stringify(result)).not.toContain("PM-48213");
      expect(JSON.stringify(result)).not.toContain("Ponsonby");
    }
  });

  it("放弃（Abandonment）后的送货单：Pickup Reference 和送达地址不再下发（页面与 .data 请求都不含特征串），Job 回 open", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment({ delivery: true });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 对照：放弃前 Pickup Reference 与送达街道都在下发，证明下面的
    // null 来自放弃的裁剪，而不是造数缺字段（串唯一，#1101）。
    const before = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as DeliveryData;
    expect(before.pickupReference).toBe("PM-48213");
    expect(before.dropoff.street).toBe("128 Ponsonby Road");
    expect(JSON.stringify(before).match(/PM-48213/g)?.length).toBe(1);
    expect(JSON.stringify(before).match(/128 Ponsonby Road/g)?.length).toBe(1);

    // FakeClock 停在 2027-01-10T08:00Z，早于开工时间 01-11T20:00Z：
    // 开工前放弃，Job 回 open（#629）。
    await marketplace.abandon("worker-1", assignment.id);
    // getJob 的在用记录口径跳过 abandonedAt 有值的记录（#892），裁剪
    // 走「非本单 Worker」分支；Assignment 状态直接查 repo 断言，不从
    // loader 返回值里读。
    const abandoned = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(abandoned).toMatchObject({ status: "withdrawn" });
    expect(abandoned!.abandonedAt).toEqual(workerRouteState.clock!.now());
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe("open");

    for (const suffix of ["", ".data"]) {
      const args = {
        request: new Request(
          `http://x/worker/assignments/${assignment.id}${suffix}`,
          { headers: { Cookie: cookie } },
        ),
        params: { assignmentId: assignment.id },
        context: {},
      } as Route.LoaderArgs;
      const result = (await loader(args)) as DeliveryData;

      expect(result.isDelivery).toBe(true);
      expect(result.pickupReference).toBeNull();
      expect(result.dropoff).toEqual({
        street: null,
        suburb: null,
        city: null,
        postcode: null,
      });
      // 尺寸和重量是公开字段，放弃后仍可见（#12 决定 5）。
      expect(result.cargoSize).toBe("12 lengths of 4.8 m timber");
      expect(result.cargoWeightKg).toBe(180);
      // restricted 字段整个响应里都不出现（提货单号与送达街道是隐私数据）。
      expect(JSON.stringify(result)).not.toContain("PM-48213");
      expect(JSON.stringify(result)).not.toContain("128 Ponsonby Road");
    }
  });

  it("Grab 后被 Requester 取消的送货单：Pickup Reference 和送达地址不再下发（页面与 .data 请求都不含特征串），Job 转 cancelled", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment({ delivery: true });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 对照：取消前 Pickup Reference 与送达街道都在下发（串唯一，#1101）。
    const before = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as DeliveryData;
    expect(before.pickupReference).toBe("PM-48213");
    expect(before.dropoff.street).toBe("128 Ponsonby Road");
    expect(JSON.stringify(before).match(/PM-48213/g)?.length).toBe(1);
    expect(JSON.stringify(before).match(/128 Ponsonby Road/g)?.length).toBe(1);

    // grabbed 状态取消（#19）：Assignment 转 withdrawn、不写 abandonedAt
    // （区别于放弃回 open），Job 转 cancelled、不回 open。
    await marketplace.cancelJob("requester-1", job.id);
    const withdrawn = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(withdrawn).toMatchObject({ status: "withdrawn" });
    expect(withdrawn!.abandonedAt).toBeUndefined();
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe(
      "cancelled",
    );

    for (const suffix of ["", ".data"]) {
      const args = {
        request: new Request(
          `http://x/worker/assignments/${assignment.id}${suffix}`,
          { headers: { Cookie: cookie } },
        ),
        params: { assignmentId: assignment.id },
        context: {},
      } as Route.LoaderArgs;
      const result = (await loader(args)) as DeliveryData;

      expect(result.isDelivery).toBe(true);
      expect(result.pickupReference).toBeNull();
      expect(result.dropoff).toEqual({
        street: null,
        suburb: null,
        city: null,
        postcode: null,
      });
      // 尺寸和重量是公开字段，取消后仍可见（#12 决定 5）。
      expect(result.cargoSize).toBe("12 lengths of 4.8 m timber");
      expect(result.cargoWeightKg).toBe(180);
      // restricted 字段整个响应里都不出现（提货单号与送达街道是隐私数据）。
      expect(JSON.stringify(result)).not.toContain("PM-48213");
      expect(JSON.stringify(result)).not.toContain("128 Ponsonby Road");
    }
  });

  it("Dispute 裁决已提交、财务还没确认的送货单：Pickup Reference 和送达地址仍下发（页面与 .data），送达地址完整", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace, {
      delivery: true,
    });
    // 结案 = 资金类裁决经财务确认（resolvedAt 已设，确认即结案）：只
    // 提交裁决、不调 confirmVerdict，地址照常下发。这是上面结案用例的
    // 反向对照：裁剪过度（提交即裁）时这里变红。
    const { getServerDisputes } = await import("../core/marketplace.server");
    const disputes = getServerDisputes();
    await disputes.submitMoneyVerdict("operator-1", disputed.id, {
      kind: "payWorker",
    });
    expect((await disputes.get(disputed.id))?.resolvedAt).toBeUndefined();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const suffix of ["", ".data"]) {
      const args = {
        request: new Request(
          `http://x/worker/assignments/${disputed.id}${suffix}`,
          { headers: { Cookie: cookie } },
        ),
        params: { assignmentId: disputed.id },
        context: {},
      } as Route.LoaderArgs;
      const result = (await loader(args)) as DeliveryData & { status: string };

      // Assignment 状态仍停在 disputed（提交裁决不转移状态），裁剪以
      // Dispute 记录的 resolvedAt 为准（#426）。
      expect(result.status).toBe("disputed");
      expect(result.isDelivery).toBe(true);
      expect(result.pickupReference).toBe("PM-48213");
      expect(result.dropoff).toEqual({
        street: "128 Ponsonby Road",
        suburb: "Ponsonby",
        city: "Auckland",
        postcode: "1011",
      });
      expect(result.cargoSize).toBe("12 lengths of 4.8 m timber");
      expect(result.cargoWeightKg).toBe(180);
      // 提货单号恰好出现一次：重复下发 / 泄露到别的键都能测出来（#1101）。
      expect(JSON.stringify(result).match(/PM-48213/g)?.length).toBe(1);
    }
  });

  it("非送货单：isDelivery 为 false，送货字段全空、响应不含送货特征串", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as DeliveryData;

    expect(result.isDelivery).toBe(false);
    expect(result.pickupReference).toBeNull();
    expect(result.dropoff).toEqual({
      street: null,
      suburb: null,
      city: null,
      postcode: null,
    });
    expect(result.cargoSize).toBeNull();
    expect(result.cargoWeightKg).toBeNull();
    expect(JSON.stringify(result)).not.toContain("PM-48213");
    expect(JSON.stringify(result)).not.toContain("Ponsonby");
  });

  it("送货单 checkedIn：下发取货时间（服务端按语言格式化）；非送货单 checkedIn 不发", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const { formatDateTime } = await import("../i18n/datetime");

    // FakeClock 停在 2027-01-10T08:00:00Z（NZ 本地 10 Jan 21:00）。
    const deliveryJob = await seedOpenJob(
      workerRouteState.repo!,
      snapshotOfPreset("delivery"),
      { delivery: DELIVERY_JOB_SEED },
    );
    const deliveryGrabbed = await marketplace.grab("worker-1", deliveryJob.id);
    await atCheckInOpen(workerRouteState.clock!, deliveryJob, () =>
      marketplace.checkIn("worker-1", deliveryGrabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
      }),
    );
    const delivery = (await loader(
      assignmentLoaderArgs(deliveryGrabbed.id, { Cookie: cookie }),
    )) as { pickedUpAt: string | null };
    // 取货时间取 checkedInAt：签到拨到了开放时刻（Time Window 开始前 1 小时）。
    expect(delivery.pickedUpAt).toBe(
      formatDateTime(checkInOpensAt(deliveryJob.timeWindow), "en"),
    );

    const plainJob = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 1,
    });
    const plainGrabbed = await marketplace.grab("worker-1", plainJob.id);
    await atCheckInOpen(workerRouteState.clock!, plainJob, () =>
      marketplace.checkIn("worker-1", plainGrabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
      }),
    );
    const plain = (await loader(
      assignmentLoaderArgs(plainGrabbed.id, { Cookie: cookie }),
    )) as { pickedUpAt: string | null };
    expect(plain.pickedUpAt).toBeNull();
  });
});

describe("/worker/assignments/:assignmentId loader：内容翻译（#807）", () => {
  /** worker-1 抢到的中文单推进到待验收：标题 / 完工说明原文都是
   * zh-CN，阅读者（worker-1）没设 lang、默认 en。 */
  async function seedChineseEvidenceSubmitted(marketplace: Marketplace) {
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await workerRouteState.repo!.saveJob({
      requesterId: "requester-1",
      title: "花园整理",
      description: { text: "修剪草坪并运走", lang: "zh-CN" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
      addressStreet: "12 Main Street",
      addressSuburb: "Mt Wellington",
      addressCity: "Auckland",
      addressPostcode: "1060",
      category: snapshotOfPreset("general-repair"),
    });
    const grabbed = await marketplace.grab("worker-1", job.id);
    await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
      }),
    );
    const assignment = await marketplace.submitCompletionEvidence(
      "worker-1",
      grabbed.id,
      {
        photos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
        note: { text: "全部完成", lang: "zh-CN" },
      },
    );
    return { job, assignment };
  }

  it("阅读者语言与原文不同：标题与完工说明带译文，Translator 依次收到正文和目标语言", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { loader, commitLogin, marketplace } = await loadAssignment();
    const { job, assignment } = await seedChineseEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as {
      title: string;
      translatedTitle?: string;
      evidence: { note: string; translatedNote?: string } | null;
    };

    expect(result.title).toBe("花园整理");
    expect(result.translatedTitle).toBe("[en] 花园整理");
    expect(result.evidence!.note).toBe("全部完成");
    expect(result.evidence!.translatedNote).toBe("[en] 全部完成");
    // 串行（#806 的决定：翻译缓存在事务里占连接，不并发）。
    expect(translator.calls).toEqual([
      { text: "花园整理", toLang: "en" },
      { text: "全部完成", toLang: "en" },
    ]);
  });

  // 标题语言按标题内容单独识别（#3677，#3648 拆 2）：标题英文、描述
  // 中文的双语单。zh-CN 阅读者：标题以 en 为源翻成 zh-CN（有译文才挂
  // 机翻标记）；en 阅读者：标题不翻、无译文（不挂标记）。
  it("标题英文、描述中文：标题按自己的语言翻，en 阅读者不调 Translator、无标题译文", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await workerRouteState.repo!.saveJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "修剪草坪并运走", lang: "zh-CN" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
      addressStreet: "12 Main Street",
      addressSuburb: "Mt Wellington",
      addressCity: "Auckland",
      addressPostcode: "1060",
      category: snapshotOfPreset("general-repair"),
    });
    const assignment = await workerRouteState.repo!.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );

    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const zhCookie = await commitLogin(new Request("http://x/"), "worker-1");
    const zh = (await loader(
      assignmentLoaderArgs(assignment!.id, { Cookie: zhCookie }),
    )) as { title: string; translatedTitle?: string };
    expect(zh.title).toBe("Garden tidy-up");
    expect(zh.translatedTitle).toBe("[zh-CN] Garden tidy-up");
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
    ]);

    await workerRouteState.repo!.updateUserLang("worker-1", "en");
    const enCookie = await commitLogin(new Request("http://x/"), "worker-1");
    const en = (await loader(
      assignmentLoaderArgs(assignment!.id, { Cookie: enCookie }),
    )) as { title: string; translatedTitle?: string };
    expect(en.title).toBe("Garden tidy-up");
    expect(en.translatedTitle).toBeUndefined();
    // 调用列表仍是 zh-CN 轮的那一次：en 轮同语言、没有再调 Translator。
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
    ]);
  });

  it("Translator 抛错：loader 照常返回（页面 200），译文字段都是 undefined", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mockTranslation.translator = {
      translate: async () => {
        throw new Error("boom");
      },
    };
    const { loader, commitLogin, marketplace } = await loadAssignment();
    const { assignment } = await seedChineseEvidenceSubmitted(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // translateContent 把翻译失败收口成 undefined，loader 不往外抛。
    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as {
      title: string;
      translatedTitle?: string;
      evidence: { note: string; translatedNote?: string } | null;
    };

    expect(result.title).toBe("花园整理");
    expect(result.evidence!.note).toBe("全部完成");
    expect(result.translatedTitle).toBeUndefined();
    expect(result.evidence!.translatedNote).toBeUndefined();
    // 标题、完工说明各翻译失败一次：每次恰好记一行 console.error，文案
    // 固定、不带正文（#1361）。
    expect(error.mock.calls).toEqual([
      ["内容翻译失败，显示原文（Error）"],
      ["内容翻译失败，显示原文（Error）"],
    ]);
    error.mockRestore();
  });
});

/**
 * worker-1 的单推进到 rejected（打回一次：理由 en、照片 1 张；完工凭证
 * 2 张照片，用来区分打回照片与 evidencePhotoRefs 快照）。#1173 的 loader
 * describe 与 #1213 的 Dispute describe 共用（提升到文件级，原为局部函数）。
 */
async function seedRejectedAssignment(marketplace: Marketplace) {
  const open = await seedOpenJob(workerRouteState.repo!);
  const grabbed = await marketplace.grab("worker-1", open.id);
  await atCheckInOpen(workerRouteState.clock!, open, () =>
    marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
    }),
  );
  await marketplace.submitCompletionEvidence("worker-1", grabbed.id, {
    photos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
    note: { text: "All done.", lang: "en" },
  });
  return marketplace.reject("requester-1", grabbed.id, {
    reason: { text: "Not clean.", lang: "en" },
    photos: [new Uint8Array([7, 7])],
  });
}

describe("/worker/assignments/:assignmentId loader：最近一次打回（#1173）", () => {
  it("被打回过：下发最后一条打回的原因（原文与原文语言）和打回照片，同语言不带译文", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(rejected.id, { Cookie: cookie }),
    )) as {
      lastRejection: {
        reason: string;
        reasonLang: string;
        translatedReason?: string;
        photos: Array<{ src: string }>;
      } | null;
    };

    expect(result.lastRejection).not.toBeNull();
    expect(result.lastRejection!.reason).toBe("Not clean.");
    expect(result.lastRejection!.reasonLang).toBe("en");
    // 只下发打回照片（1 张）：不是打回时的完工照片快照
    // evidencePhotoRefs（2 张），Worker 页面看不到那批照片的这份快照。
    expect(result.lastRejection!.photos).toHaveLength(1);
    expect(result.lastRejection!.photos[0]!.src).toMatch(/^\/photos\//);
    // 阅读者语言（默认 en）与原文相同：没有译文键（TranslatedText 只
    // 显示原文）。
    expect(result.lastRejection!.translatedReason).toBeUndefined();
  });

  it("打回两次（进入 disputed）：只下发最近一次（第二次）打回的原因和照片", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 第一次打回：理由 "Not clean."、照片 1 张（seedRejectedAssignment）。
    const rejected = await seedRejectedAssignment(marketplace);
    // Worker 返工重交完工凭证，Requester 第二次打回：理由与照片张数
    // 都和第一次不同，第二次打回后进入 disputed。
    await marketplace.submitCompletionEvidence("worker-1", rejected.id, {
      photos: [withCapture(new Uint8Array([3])), withCapture(new Uint8Array([4]))],
      note: { text: "Redone.", lang: "en" },
    });
    const disputed = await marketplace.reject("requester-1", rejected.id, {
      reason: { text: "Still dirty.", lang: "en" },
      photos: [new Uint8Array([8, 8]), new Uint8Array([9, 9])],
    });
    expect(disputed.status).toBe("disputed");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as {
      lastRejection: {
        reason: string;
        photos: Array<{ src: string }>;
      } | null;
    };

    expect(result.lastRejection!.reason).toBe("Still dirty.");
    expect(result.lastRejection!.photos).toHaveLength(2);
  });

  it("阅读者语言与原文不同：原因带译文，排在标题、完工说明的译文之后（串行 await，#806）", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const langCookie = await serializeLangCookie("zh-CN");

    const result = (await loader(
      assignmentLoaderArgs(rejected.id, {
        Cookie: `${cookie}; ${langCookie}`,
      }),
    )) as { lastRejection: { translatedReason?: string } | null };

    expect(result.lastRejection!.translatedReason).toBe("[zh-CN] Not clean.");
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
      { text: "All done.", toLang: "zh-CN" },
      { text: "Not clean.", toLang: "zh-CN" },
    ]);
  });

  it("没被打回（刚提交完工凭证）：不下发 lastRejection（null，页面不渲染卡片）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", job.id);
    await atCheckInOpen(workerRouteState.clock!, job, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
      }),
    );
    const assignment = await marketplace.submitCompletionEvidence(
      "worker-1",
      grabbed.id,
      {
        photos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
        note: { text: "All done.", lang: "en" },
      },
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { lastRejection: unknown };

    expect(result.lastRejection).toBeNull();
  });

  it("别的 Worker 访问被打回的单：404，响应不带打回原因", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs(rejected.id, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    // 404 是 data(null, ...)：打回原因（用户内容）不该出现在响应里。
    expect(JSON.stringify(caught)).not.toContain("Not clean.");
  });

  it("打回理由不下发给 Worker：loader 照常返回，序列化后没有运营事件记录的 events 键（#3319）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 先断言 loader 返回成功（打回不影响 Worker 页面的正常下发——上面
    // 的 lastRejection 测试已覆盖理由只经 lastRejection 下发），再锁
    // 「不显示打回理由」：运营事件记录（含打回理由）根本不下发给
    // Worker，序列化后没有 events 键。
    const result = (await loader(
      assignmentLoaderArgs(rejected.id, { Cookie: cookie }),
    )) as { lastRejection: { reason: string } | null };
    expect(result.lastRejection!.reason).toBe("Not clean.");
    expect(JSON.parse(JSON.stringify(result))).not.toHaveProperty("events");
  });
});

describe("/worker/assignments/:assignmentId 页面：打回原因卡片（#1173）", () => {
  const REJECTION_HYDRATION = {
    reason: "Not clean.",
    reasonLang: "en",
    photos: [{ src: "/photos/reject-ref-1" }],
  };

  it("被打回：卡片显示标题、原因原文与打回照片（进 img 元素）；同语言无译文时没有机器翻译标记", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "rejected",
      lang: "en",
      lastRejection: { ...REJECTION_HYDRATION },
    });

    expect(html).toContain(">Rejection reason</h3>");
    expect(html).toContain('<p class="whitespace-pre-line">Not clean.</p>');
    expect(html).not.toContain("Machine translated");
    // 照片元素断言：img 的 src 是 loader 下发的 /photos/:ref，且没有水印文字层。
    expect(html).toContain('<img src="/photos/reject-ref-1"');
    expect(watermarkTexts(html)).toEqual({});
  });

  it("有译文：显示译文与机器翻译标记，「Show original」展开区是原文", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "rejected",
      lang: "en",
      lastRejection: {
        ...REJECTION_HYDRATION,
        translatedReason: "[en] Not clean.（译文）",
      },
    });

    expect(html).toContain(
      '<p class="whitespace-pre-line">[en] Not clean.（译文）</p>',
    );
    expect(html).toContain("Machine translated");
    expect(html).toContain(">Show original</summary>");
    // 原文收进 details 展开区：位置在 summary 之后。
    expect(html.indexOf(">Show original</summary>")).toBeLessThan(
      html.indexOf('<p class="mt-1 whitespace-pre-line">Not clean.</p>'),
    );
  });

  it("没被打回（lastRejection 为 null）：不渲染打回原因卡片", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "evidenceSubmitted",
      lang: "en",
      lastRejection: null,
    });

    expect(html).not.toContain(">Rejection reason</h3>");
    expect(html).not.toContain("reject-ref-1");
  });

  it("zh-CN 阅读者：卡片标题是「打回理由」", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "rejected",
      lang: "zh-CN",
      lastRejection: { ...REJECTION_HYDRATION },
    });

    expect(html).toContain(">打回理由</h3>");
    expect(html).not.toContain(">Rejection reason</h3>");
  });
});

describe("/worker/assignments/:assignmentId loader：404", () => {
  it("不存在的 assignmentId：404", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs("nonexistent", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  // 含 NUL 等控制字符的 id 在 PG 侧是 invalid byte sequence 的 500（#325），
  // repository 层按「不存在」挡下后应与上面走同一个 404；页面请求与
  // .data 请求走的是同一个 loader。
  it.each(controlChars)(
    "控制字符的 assignmentId（$label）：同样 404",
    async ({ value }) => {
      const { loader, commitLogin } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const caught = await catchThrown(() =>
        loader(assignmentLoaderArgs(value, { Cookie: cookie })),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    },
  );

  it("别的 Worker 的 Assignment：同样 404，响应不带该单内容", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs(assignment.id, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    // 404 是 data(null, ...)：整个抛出值序列化后都不该出现该单的内容。
    expect(JSON.stringify(caught)).not.toContain("Garden tidy-up");
    expect(JSON.stringify(caught)).not.toContain("Mow the lawn");
  });
});

/**
 * action 的 args：multipart POST 到详情页自身，Origin 默认同站（跨站用例
 * 另传外站 Origin，写法同 worker.jobs.$jobId.test.ts 的 actionArgs）。
 */
function assignmentActionArgs(
  assignmentId: string,
  fd: FormData,
  headers: Record<string, string> = {},
  suffix = "",
): Route.ActionArgs {
  return {
    request: new Request(`http://x/worker/assignments/${assignmentId}${suffix}`, {
      method: "post",
      headers: { Origin: "http://x", ...headers },
      body: fd,
    }),
    params: { assignmentId },
    context: {},
  } as Route.ActionArgs;
}

/** 一张合法 jpg 的 FormData 签到请求（intent=checkIn + photo +
 * photoCapturedAt）。photoCapturedAt 模拟页面 JS 的 File.lastModified
 *（取当前时钟，对应 #555 的解析约定：一个文件一个隐藏字段）。 */
function checkInForm(): FormData {
  const fd = new FormData();
  fd.append("intent", "checkIn");
  fd.append(
    "photo",
    new File([JPEG_BYTES], "a.jpg", { type: "image/jpeg" }),
  );
  fd.append(
    "photoCapturedAt",
    String(workerRouteState.clock!.now().getTime()),
  );
  return fd;
}

/** 两张合法 jpg（默认类目的最少张数，#405）+ 说明的 FormData 完工请求（intent=evidence + photos + note）。 */
function evidenceForm(note = "All done"): FormData {
  const fd = new FormData();
  fd.append("intent", "evidence");
  fd.append(
    "photos",
    new File([JPEG_BYTES], "b.jpg", { type: "image/jpeg" }),
  );
  fd.append(
    "photos",
    new File([JPEG_BYTES], "c.jpg", { type: "image/jpeg" }),
  );
  fd.append("note", note);
  appendCapturedAtEachPhoto(fd, 2);
  return fd;
}

/** 只带一张照片的完工请求（#405）：少于 Category 最少张数。 */
function singlePhotoEvidenceForm(note = "All done"): FormData {
  const fd = new FormData();
  fd.append("intent", "evidence");
  fd.append(
    "photos",
    new File([JPEG_BYTES], "b.jpg", { type: "image/jpeg" }),
  );
  fd.append("note", note);
  appendCapturedAtEachPhoto(fd, 1);
  return fd;
}

/** 给 FormData 补 photoCapturedAt：每个照片文件一个，值取当前时钟
 *（页面 JS 用 File.lastModified，测试文件没有真实拍摄时间，取同一时刻
 * 一定在核对窗口内）。 */
function appendCapturedAtEachPhoto(fd: FormData, count: number): void {
  for (let i = 0; i < count; i++) {
    fd.append(
      "photoCapturedAt",
      String(workerRouteState.clock!.now().getTime()),
    );
  }
}

/** worker-1 的 checkedIn 单（#399 提出 Variation 的前提）：grab 后走真实
 * checkIn，与「说明为空」用例的种子同构。 */
async function seedCheckedInAssignment(marketplace: Marketplace) {
  const { job, assignment } = await seedGrabbedAssignment();
  // seedGrabbedAssignment 的 grabbedAt 是 09:00Z、时钟停在 08:00Z（核对
  // 窗口为空）：签到拨到开放时刻（#1617），签完拨回再拨过 grab——后续
  // 的完工凭证 / Variation / 放弃档位继续在 09:05Z 上推进（改动前的
  // 种子后状态），照片核对窗口从 grabbedAt − 10min 起才有交集。
  const checkedIn = await atCheckInOpen(workerRouteState.clock!, job, () =>
    marketplace.checkIn("worker-1", assignment.id, {
      beforePhotos: [withCapture(new Uint8Array([1, 2, 3]))],
    }),
  );
  workerRouteState.clock!.set(new Date("2027-01-10T09:05:00Z"));
  return checkedIn;
}

/** intent=proposeVariation 的表单（金额 + 说明，#399）。 */
function variationForm(
  amount: FormDataEntryValue,
  note: FormDataEntryValue,
): FormData {
  const fd = new FormData();
  fd.append("intent", "proposeVariation");
  fd.append("variationAmount", amount);
  fd.append("variationNote", note);
  return fd;
}

/** intent=withdraw 的表单（#403 拆 1/2）：不带其他字段。 */
function withdrawForm(): FormData {
  const fd = new FormData();
  fd.append("intent", "withdraw");
  return fd;
}

/**
 * 走发布路径建单再推进到 checkedIn（#403 拆 1/2 的免责退出要断言
 * 「不记账」）：seedOpenJob 用 repo.saveJob，没有托管记账，退出时本来
 * 一条账都不写；这里 publishJob 会写 SECURED + FEE 两笔，退出时 Refund
 * 才有净额可退。签到不带定位（Call-out Fee 为 0，退出只写一笔 Refund）。
 * 时间窗与 seedOpenJob 相同。
 */
async function seedSecuredCheckedInAssignment(
  marketplace: Marketplace,
  options: { checkInInWindowWithLocation?: boolean } = {},
) {
  const job = await marketplace.publishJob({
    requesterId: "requester-1",
    title: "Garden tidy-up",
    description: { text: "Mow the lawn", lang: "en" },
    price: 12000,
    categoryId: "general-repair",
    timeWindow: {
      start: new Date("2027-01-11T20:00:00Z"),
      end: new Date("2027-01-11T22:00:00Z"),
    },
  });
  const grabbed = await marketplace.grab("worker-1", job.id);
  if (options.checkInInWindowWithLocation) {
    // #403 拆 2/2：Call-out Fee 非 0 的数据——把时钟推进到时间窗内
    // （2027-01-11T20:15Z，No-show 截止之前，#2547）再带定位签到（callOutFeeFor 要求
    // checkedInAt 落在 [start, end] 且带定位）。
    workerRouteState.clock!.advance(36.25 * 3600_000);
    return marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
      location: {
        lat: -36.8485,
        lng: 174.7633,
        accuracyM: 25,
        capturedAt: workerRouteState.clock!.now(),
      },
    });
  }
  return atCheckInOpen(workerRouteState.clock!, job, () =>
    marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
    }),
  );
}

/** 该单当前落库的 variations（断言「失败不写入」用）。 */
async function variationsOf(assignmentId: string): Promise<unknown[]> {
  const found = await workerRouteState.repo!.getAssignment(assignmentId);
  expect(found).toBeDefined();
  return found!.variations;
}

/** 采集时刻「不晚于现在 24h」要过两道：路由表单解析按真实时钟
 * （new Date()），Core 签到按夹具 FakeClock（app/test/worker-routes.ts
 * 起点 2027-01-10T08:00Z，只往后拨）。取两者较早的一个再早一分钟，
 * 任何真实日期运行都不超上限（原来只按真实时钟取，真实日期过了
 * 2027-01-11 就被 Core 判「超过 24h 在未来」，#240）。 */
const CAPTURED_AT = new Date(
  Math.min(Date.now(), Date.parse("2027-01-10T08:00:00Z")) - 60_000,
).toISOString();

/** 四个定位字段齐全的合法浏览器定位（getCurrentPosition 成功时才会全发）。 */
function appendValidLocation(fd: FormData): void {
  fd.append("location.lat", "-36.8485");
  fd.append("location.lng", "174.7633");
  fd.append("location.accuracyM", "25");
  fd.append("location.capturedAt", CAPTURED_AT);
}

async function assignmentStatus(assignmentId: string): Promise<string> {
  const found = await workerRouteState.repo!.getAssignment(assignmentId);
  expect(found).toBeDefined();
  return found!.status;
}

/**
 * 让 action 里组装的 marketplace 命令抛 EvidenceRejectedError（#404）：
 * getServerMarketplace 每次调用都新建 marketplace 实例，所以在 mock 模块
 * 的导出上包一层，每个新实例的指定命令换成 mockRejectedValue。必须在
 * loadAssignment() 之后调用（resetModules 后与路由共享同一个模块对象）。
 * 返回还原函数。测试文件顶部静态 import 的错误类与 resetModules 后路由
 * 模块拿到的不是同一个 class，正好覆盖守卫按 name 兜底的分支。
 */
async function rejectMarketplaceCommand(
  command: "checkIn" | "submitCompletionEvidence",
  code: EvidenceRejectedCode,
): Promise<() => void> {
  const marketplaceServer = await import("../core/marketplace.server");
  const original = marketplaceServer.getServerMarketplace;
  const spy = vi
    .spyOn(marketplaceServer, "getServerMarketplace")
    .mockImplementation(() => {
      const marketplace = original();
      vi.spyOn(marketplace, command).mockRejectedValue(
        new EvidenceRejectedError(code),
      );
      return marketplace;
    });
  return () => spy.mockRestore();
}

// 签到开放判定（#1619）：loader 用 new Date() 判 canCheckIn，测试把 vi 的
// Date 钉在夹具时钟的当前时刻，两边同进退（写法同 #811 的用例）。
describe("/worker/assignments/:assignmentId loader：签到开放判定（#1619）", () => {
  it("时钟早于开放时刻：canCheckIn false，checkInOpensAtText 跨天带日期", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    try {
      const { loader, commitLogin } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const { job, assignment } = await seedGrabbedAssignment();
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await loader(
        assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
      )) as { canCheckIn: boolean; checkInOpensAtText: string };

      // 默认时钟 2027-01-10T08:00Z（奥克兰 10 Jan 21:00），开放时刻
      // 2027-01-11T19:00Z（奥克兰 12 Jan 08:00）：早于，跨天带日期。
      expect(result.canCheckIn).toBe(false);
      expect(result.checkInOpensAtText).toBe("12 Jan 2027, 8:00 am");
    } finally {
      vi.useRealTimers();
    }
  });

  it("恰在开放时刻：canCheckIn true（严格小于才拒，同 Core 口径），同一天只写时间", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { loader, commitLogin } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const { job, assignment } = await seedGrabbedAssignment();
      const opensAt = checkInOpensAt(job.timeWindow);
      workerRouteState.clock!.set(opensAt);
      vi.setSystemTime(opensAt);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await loader(
        assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
      )) as { canCheckIn: boolean; checkInOpensAtText: string };

      expect(result.canCheckIn).toBe(true);
      // 开放时刻与当前时刻同为奥克兰 12 Jan：只写时间（decided B）。
      expect(result.checkInOpensAtText).toBe("8:00 am");
    } finally {
      vi.useRealTimers();
    }
  });
});

// 迟到提示（#2816 X10）：grabbed 且时钟在 No-show 窗口内（开始 ≤ now <
// 截止）时 loader 下发 lateCheckInDeadlineText，格式化同 checkInOpensAtText
// （同一天只写时间、跨天带日期）；开始前、已签到、已判 No-show 都不下发。
// 重新放出的单（reopenedAt 有值）按 noShowDeadline 的口径从 grabbedAt 起算
//（+60 分钟路程 + 宽限）。时钟钉法同上面的签到开放判定组。种子单：
// Time Window 2027-01-11T20:00–22:00Z，grabbedAt 09:00Z，默认宽限 30 分钟
// → 截止 20:30Z（奥克兰 12 Jan 9:30 am，NZDT +13）。
describe("/worker/assignments/:assignmentId loader：迟到提示（#2816 X10）", () => {
  /** 钉 Date（页面 loader 用 new Date()，同 canCheckIn 的写法）跑 loader，
   *  返回迟到相关的下发值。options.reopen 有值时把种子单改写成重新放出
   *  的单（reopenedAt 写入、Time Window 挪到过去——重新放出只发生在窗口
   *  已过之后，canCheckIn 的 checkInOpensAt 按 Time Window 推）；checkIn
   *  先走真实命令推进（atCheckInOpen 里拨钟、跑完拨回）。 */
  async function lateLoaderData(options: {
    at?: Date;
    reopen?: { reopenedAt: Date; timeWindow: { start: Date; end: Date } };
    checkIn?: boolean;
    markNoShow?: boolean;
    /** 改种子单所在 Category 的当前宽限（不改 Job 快照）：Core 的判定
     *  与截止后拒签都读 Category 当前值（#2533 D2）。 */
    categoryGraceMinutes?: number;
  } = {}) {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { loader, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const { job, assignment } = await seedGrabbedAssignment();
      if (options.categoryGraceMinutes !== undefined) {
        const repo = workerRouteState.repo!;
        const category = await repo.getCategory(job.category!.categoryId);
        expect(category).toBeDefined();
        await repo.saveCategory({
          ...category!,
          noShowGraceMinutes: options.categoryGraceMinutes,
        });
      }
      if (options.reopen !== undefined) {
        await workerRouteState.repo!.updateJob({
          ...job,
          reopenedAt: options.reopen.reopenedAt,
          timeWindow: options.reopen.timeWindow,
        });
      }
      if (options.checkIn) {
        await atCheckInOpen(workerRouteState.clock!, job, () =>
          marketplace.checkIn("worker-1", assignment.id, {
            beforePhotos: [withCapture(new Uint8Array([1]))],
          }),
        );
      }
      if (options.markNoShow) {
        const withdrawn = await workerRouteState.repo!.transitionAssignment(
          { ...assignment, status: "withdrawn", noShowAt: new Date("2027-01-11T20:30:00Z") },
          preconditionOf("grabbed", assignment),
        );
        expect(withdrawn).toBeDefined();
      }
      const at = options.at ?? workerRouteState.clock!.now();
      workerRouteState.clock!.set(at);
      vi.setSystemTime(at);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      return (await loader(
        assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
      )) as {
      canCheckIn: boolean;
      lateCheckInDeadlineText: string | null;
      reopened: boolean;
    };
    } finally {
      vi.useRealTimers();
    }
  }

  it("开始后宽限内：下发提示，时间是 Time Window 开始 + 宽限（20:30Z → 9:30 am），canCheckIn true、非重新放出", async () => {
    const data = await lateLoaderData({ at: new Date("2027-01-11T20:10:00Z") });
    expect(data.canCheckIn).toBe(true);
    expect(data.lateCheckInDeadlineText).toBe("9:30 am");
    expect(data.reopened).toBe(false);
  });

  it("宽限读 Category 当前值：Category 改成 60 分钟、开始后 40 分钟仍下发，截止是开始 + 60（21:00Z → 10:00 am）", async () => {
    const data = await lateLoaderData({
      at: new Date("2027-01-11T20:40:00Z"),
      categoryGraceMinutes: 60,
    });
    expect(data.lateCheckInDeadlineText).toBe("10:00 am");
  });

  it("宽限读 Category 当前值：Category 改成 15 分钟、开始后 20 分钟已过截止，不下发", async () => {
    const data = await lateLoaderData({
      at: new Date("2027-01-11T20:20:00Z"),
      categoryGraceMinutes: 15,
    });
    expect(data.lateCheckInDeadlineText).toBeNull();
  });

  it("恰在截止时刻：不下发（窗口是 [开始, 截止)，同 Core 口径）", async () => {
    const data = await lateLoaderData({ at: new Date("2027-01-11T20:30:00Z") });
    expect(data.lateCheckInDeadlineText).toBeNull();
  });

  it("开始前：不下发", async () => {
    const data = await lateLoaderData();
    expect(data.canCheckIn).toBe(false);
    expect(data.lateCheckInDeadlineText).toBeNull();
  });

  it("重新放出的单：截止是 grabbedAt + 60 分钟路程 + 宽限（09:00Z + 90 分 = 10:30Z → 11:30 pm）", async () => {
    const data = await lateLoaderData({
      at: new Date("2027-01-10T09:10:00Z"),
      reopen: {
        reopenedAt: new Date("2027-01-10T08:00:00Z"),
        timeWindow: {
          start: new Date("2027-01-10T06:00:00Z"),
          end: new Date("2027-01-10T12:00:00Z"),
        },
      },
    });
    expect(data.canCheckIn).toBe(true);
    expect(data.lateCheckInDeadlineText).toBe("11:30 pm");
    expect(data.reopened).toBe(true);
  });

  it("已签到（checkedIn）：不下发", async () => {
    const data = await lateLoaderData({
      at: new Date("2027-01-11T20:10:00Z"),
      checkIn: true,
    });
    expect(data.lateCheckInDeadlineText).toBeNull();
  });

  it("已判 No-show（withdrawn、noShowAt 有值）：不下发", async () => {
    const data = await lateLoaderData({
      at: new Date("2027-01-11T20:10:00Z"),
      markNoShow: true,
    });
    expect(data.lateCheckInDeadlineText).toBeNull();
  });
});

describe("/worker/assignments/:assignmentId shouldRevalidate（#3133 网络中断）", () => {
  // 详情页自提交自重读：current/next 是同一地址。
  function revalidateArgs(
    overrides: Pick<
      ShouldRevalidateFunctionArgs,
      "actionResult" | "actionStatus" | "defaultShouldRevalidate"
    >,
  ): ShouldRevalidateFunctionArgs {
    const url = new URL("http://x/worker/assignments/a1");
    return {
      currentUrl: url,
      currentParams: { assignmentId: "a1" },
      nextUrl: url,
      nextParams: { assignmentId: "a1" },
      formMethod: undefined,
      formAction: undefined,
      formData: undefined,
      ...overrides,
    };
  }

  it("中断结果不重读：中断还在时 loader 的 .data GET 也失败，留在原页保照片", async () => {
    const route = await import("./worker.assignments.$assignmentId");
    expect(
      route.shouldRevalidate(
        revalidateArgs({
          actionResult: { networkError: true },
          actionStatus: 200,
          defaultShouldRevalidate: true,
        }),
      ),
    ).toBe(false);
  });

  it("非中断结果走原有规则：默认照默认，409 仍强制重读", async () => {
    const route = await import("./worker.assignments.$assignmentId");
    // 中断结果必然带 networkError，非中断结果（含 redirect 后 undefined）
    // 不能被误判——否则 400 字段错误也会丢 loader 数据。
    expect(
      route.shouldRevalidate(
        revalidateArgs({
          actionResult: { intentError: true },
          actionStatus: 400,
          defaultShouldRevalidate: true,
        }),
      ),
    ).toBe(true);
    expect(
      route.shouldRevalidate(
        revalidateArgs({
          actionResult: undefined,
          actionStatus: undefined,
          defaultShouldRevalidate: false,
        }),
      ),
    ).toBe(false);
    // 409 后状态已推进（手机上重复提交），强制重读保留（写法同
    // worker.jobs.$jobId.tsx）。
    expect(
      route.shouldRevalidate(
        revalidateArgs({
          actionResult: undefined,
          actionStatus: 409,
          defaultShouldRevalidate: false,
        }),
      ),
    ).toBe(true);
  });
});

// clientAction（#3217）：中断结果带 intent / claimId，页面按表单显示提示。
// serverAction 用假实现代替（真的会发 fetch）：断网抛 TypeError、其余
// 原样抛出或返回——断开这段的行为本身由 #3082 的 withNetworkError 单测
// 与 e2e（form-network-error-g3）守住，这里只锁「带 intent 的返回形状」
// 与「不重放」。
describe("/worker/assignments/:assignmentId clientAction：网络中断按 intent 区分（#3217）", () => {
  function clientArgs(
    form: FormData,
    serverAction: () => Promise<unknown>,
  ): Route.ClientActionArgs {
    return {
      request: new Request("http://x/worker/assignments/a1.data", {
        method: "POST",
        body: form,
      }),
      serverAction,
    } as unknown as Route.ClientActionArgs;
  }

  it("断网（serverAction 抛 TypeError）：返回带 intent 的中断结果，只调一次不重放", async () => {
    const { clientAction } = await import(
      "./worker.assignments.$assignmentId"
    );
    const form = new FormData();
    form.set("intent", "evidence");
    const serverAction = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await clientAction(clientArgs(form, serverAction))).toEqual({
      networkError: true,
      intent: "evidence",
      claimId: undefined,
    });
    // 不自动重试、不重放 POST：fetch（这里用 serverAction 代替）失败即
    // 返回，没有第二次调用。
    expect(serverAction).toHaveBeenCalledTimes(1);
  });

  it("返修提交（submitWarrantyRepair）带 claimId：中断结果带同一个 claimId", async () => {
    const { clientAction } = await import(
      "./worker.assignments.$assignmentId"
    );
    const form = new FormData();
    form.set("intent", "submitWarrantyRepair");
    form.set("claimId", "claim-1");
    expect(
      await clientAction(
        clientArgs(form, async () => {
          throw new TypeError("Failed to fetch");
        }),
      ),
    ).toMatchObject({
      networkError: true,
      intent: "submitWarrantyRepair",
      claimId: "claim-1",
    });
  });

  it("intent 读不出（没有请求体的手工请求）：中断结果 intent / claimId 为 undefined", async () => {
    const { clientAction } = await import(
      "./worker.assignments.$assignmentId"
    );
    expect(
      await clientAction({
        request: new Request("http://x/worker/assignments/a1.data"),
        serverAction: async () => {
          throw new TypeError("Failed to fetch");
        },
      } as unknown as Route.ClientActionArgs),
    ).toEqual({
      networkError: true,
      intent: undefined,
      claimId: undefined,
    });
  });

  it("serverAction 正常返回：原样返回，不带 networkError 键", async () => {
    const { clientAction } = await import(
      "./worker.assignments.$assignmentId"
    );
    const form = new FormData();
    form.set("intent", "checkIn");
    const serverResult = { ok: true };
    expect(
      await clientAction(clientArgs(form, async () => serverResult)),
    ).toBe(serverResult);
  });

  it("serverAction 抛 403 Response（跨站等）：原样抛出，服务端行为不变", async () => {
    const { clientAction } = await import(
      "./worker.assignments.$assignmentId"
    );
    const form = new FormData();
    form.set("intent", "evidence");
    await expect(
      clientAction(
        clientArgs(form, async () => {
          throw new Response("", { status: 403 });
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe("/worker/assignments/:assignmentId action：到场签到", () => {
  it("grabbed 上传照片：302 回详情，Assignment 推进到 checkedIn", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment();
    // 照片拍摄时间核对（#666）：grabbedAt 09:00Z、时钟 08:00Z 窗口为空，
    // 签到拨到开放时刻，checkInForm 的拍摄时间（取当前时钟）才在窗口内。
    openCheckInClock(job);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(assignment.id, checkInForm(), { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `/worker/assignments/${assignment.id}`,
    );
    expect(await assignmentStatus(assignment.id)).toBe("checkedIn");
  });

  it("grabbed 一次交 2 张：302 回详情，beforePhotoRefs 长度 2、旧列不设（#408）", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment();
    // 照片拍摄时间核对（#666）：grabbedAt 09:00Z、时钟 08:00Z 窗口为空，
    // 签到拨到开放时刻，checkInForm 的拍摄时间（取当前时钟）才在窗口内。
    openCheckInClock(job);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = checkInForm();
    fd.append(
      "photo",
      new File([JPEG_BYTES], "b.jpg", { type: "image/jpeg" }),
    );
    // 第二张照片也要有一个 photoCapturedAt（个数与文件一致，#555）。
    appendCapturedAtEachPhoto(fd, 1);
    const result = await action(
      assignmentActionArgs(assignment.id, fd, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    const stored = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(stored?.status).toBe("checkedIn");
    expect(stored?.beforePhotoRefs).toHaveLength(2);
    expect(stored).not.toHaveProperty("beforePhotoRef");
  });

  it("带合法定位签到：定位随签到落库（getCurrentPosition 成功的路径）", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment();
    // 照片拍摄时间核对（#666）：grabbedAt 09:00Z、时钟 08:00Z 窗口为空，
    // 签到拨到开放时刻，checkInForm 的拍摄时间（取当前时钟）才在窗口内。
    openCheckInClock(job);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = checkInForm();
    appendValidLocation(fd);
    const result = await action(
      assignmentActionArgs(assignment.id, fd, { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    const found = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(found!.checkInLocation).toBeDefined();
    expect(found!.checkInLocation!.lat).toBe(-36.8485);
    expect(found!.checkInLocation!.capturedAt).toEqual(new Date(CAPTURED_AT));
  });

  it("定位非法（lat 越界）：400，响应不含提交的 lat 值，也不进日志", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment();
    // 不到 Core（表单层就 400），也把钟拨稳（#1617）。
    openCheckInClock(job);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const spies = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "error"),
      vi.spyOn(console, "warn"),
    ];
    // lat=999 越界：解析模块要收口成 400 字段错误，不能让 normalizeGeoFix
    // 的错误混成 409 或 500。
    const fd = checkInForm();
    fd.append("location.lat", "999");
    fd.append("location.lng", "174.7633");
    fd.append("location.accuracyM", "25");
    fd.append("location.capturedAt", CAPTURED_AT);

    const result = (await action(
      assignmentActionArgs(assignment.id, fd, { Cookie: cookie }),
    )) as { data: { fieldErrors: { location: string } }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.location).toBe("invalid");
    // 定位是隐私数据（#40 决定 2-A）：400 响应不回填提交值。
    expect(JSON.stringify(result)).not.toContain("999");
    expect(JSON.stringify(result)).not.toContain(CAPTURED_AT);
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
    // 失败路径无副作用：状态没推进。
    expect(await assignmentStatus(assignment.id)).toBe("grabbed");
  });

  it("Core 拒绝照片证据（tooFewPhotos）：400 照片字段错误，不回显 message、不进日志、不推进（#404）", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment();
    // mock 拦在 Core 之前，也把钟拨稳（#1617）。
    openCheckInClock(job);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const restore = await rejectMarketplaceCommand("checkIn", "tooFewPhotos");
    const spies = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "error"),
      vi.spyOn(console, "warn"),
    ];
    // mock 模块对象跨 resetModules 复用：断言失败也要还原，不能漏给后面的
    // 测试用例。
    try {
      const result = (await action(
        assignmentActionArgs(assignment.id, checkInForm(), { Cookie: cookie }),
      )) as { data: { fieldErrors: { photo: string } }; init: ResponseInit };

      // EvidenceRejectedError → 400 + fieldErrors.photo（tooFewPhotos 在表单
      // 字段错误码里叫 tooFew），不是 409 也不是 500。
      expect(result.init.status).toBe(400);
      expect(result.data.fieldErrors.photo).toBe("tooFew");
      // 错误码固定、不拼提交值：响应不带 Core 的英文 message。
      expect(JSON.stringify(result)).not.toContain("category minimum");
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
      // 失败路径无副作用：状态没推进。
      expect(await assignmentStatus(assignment.id)).toBe("grabbed");
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
      restore();
    }
  });

  it("签到表单不带 photoCapturedAt：真实 Core 判 capturedAtMissing，400 照片字段错误、不进日志、不推进（#666）", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment();
    // grabbedAt 09:00Z、时钟 08:00Z 窗口为空：签到拨到开放时刻，让被拒
    // 原因是缺拍摄时间而不是越界（#666）。
    openCheckInClock(job);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // FormData.delete 删掉该名字的全部字段（一张照片一个隐藏字段，#555）：
    // 关掉页面 JS 的原生提交就是这种情况，整组不带 capturedAt。
    const fd = checkInForm();
    fd.delete("photoCapturedAt");
    const spies = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "error"),
      vi.spyOn(console, "warn"),
    ];
    try {
      const result = (await action(
        assignmentActionArgs(assignment.id, fd, { Cookie: cookie }),
      )) as { data: { fieldErrors: { photo: string } }; init: ResponseInit };

      expect(result.init.status).toBe(400);
      expect(result.data.fieldErrors.photo).toBe("capturedAtMissing");
      // 错误码固定、不拼提交值：响应不带 Core 的英文 message，拍摄时间
      // 本身是隐私（#49），不得回显、不进日志。
      expect(JSON.stringify(result)).not.toContain("capture time");
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
      // 失败路径无副作用：状态没推进。
      expect(await assignmentStatus(assignment.id)).toBe("grabbed");
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });

  it("Core 拒绝签到（capturedOutOfWindow）：400 照片字段错误、不回显 message、不进日志、不推进（#409）", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment();
    // mock 拦在 Core 之前，也把钟拨稳（#1617）。
    openCheckInClock(job);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // #555 后表单已把 photoCapturedAt 传给 Core，越界在真实 Core 就能走
    // 到；mock 形式保留下来锁定「错误码 → 照片字段错误」的直传映射，不
    // 依赖具体照片构造（真实 Core 的 missing 拒绝见上一用例）。
    const restore = await rejectMarketplaceCommand(
      "checkIn",
      "capturedOutOfWindow",
    );
    const spies = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "error"),
      vi.spyOn(console, "warn"),
    ];
    try {
      const result = (await action(
        assignmentActionArgs(assignment.id, checkInForm(), { Cookie: cookie }),
      )) as { data: { fieldErrors: { photo: string } }; init: ResponseInit };

      // 拍摄时间类错误码与表单字段错误码同名直传（#404）。
      expect(result.init.status).toBe(400);
      expect(result.data.fieldErrors.photo).toBe("capturedOutOfWindow");
      // 错误码固定、不拼提交值：响应不带 Core 的英文 message，拍摄时间
      // 本身是隐私（#49），不得回显。
      expect(JSON.stringify(result)).not.toContain("capture time");
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
      // 失败路径无副作用：状态没推进。
      expect(await assignmentStatus(assignment.id)).toBe("grabbed");
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
      restore();
    }
  });

  it("早于开放时间签到：真实 Core 拒 CheckInTooEarlyError，400 带可签到时间、不回显提交值、不进日志、不推进（#1619）", async () => {
    // 路由用 new Date()、Core 用 FakeClock：两边一起钉在默认时刻
    // 2027-01-10T08:00Z（早于开放时刻 2027-01-11T19:00Z）。不拨钟，让
    // 真实 Core 在照片检查之前先抛 CheckInTooEarlyError（#1618）。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    const spies = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "error"),
      vi.spyOn(console, "warn"),
    ];
    try {
      const { action, commitLogin } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const { job, assignment } = await seedGrabbedAssignment();
      const capturedAt = workerRouteState.clock!.now().getTime();
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const fd = checkInForm();

      const result = (await action(
        assignmentActionArgs(assignment.id, fd, { Cookie: cookie }),
      )) as { data: { checkInOpensAtText: string }; init: ResponseInit };

      // 不是 500 也不是 409：400，响应只带可签到时间文本，与按钮置灰的
      // 提示同一段文案（跨天带日期，写法同 loader 的格式化）。
      expect(result.init.status).toBe(400);
      expect(Object.keys(result.data)).toEqual(["checkInOpensAtText"]);
      expect(result.data.checkInOpensAtText).toBe(
        formatCheckInOpensAt(
          checkInOpensAt(job.timeWindow),
          workerRouteState.clock!.now(),
          "en",
        ),
      );
      // 不回显提交值：拍摄时间的毫秒串不进响应（#49 / #40）。
      expect(JSON.stringify(result)).not.toContain(String(capturedAt));
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
      // 失败路径无副作用：Assignment 仍是 grabbed。
      expect(await assignmentStatus(assignment.id)).toBe("grabbed");
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
      vi.useRealTimers();
    }
  });

  it("送货类 Job 早于开放时间取货：400 带可签到时间、不回显提交值、不进日志、不推进（#1849）", async () => {
    // 同上一条：路由用 new Date()、Core 用 FakeClock，两边一起钉在默认
    // 时刻 2027-01-10T08:00Z（早于开放时刻 2027-01-11T19:00Z）。送货类
    // 的取货走同一个 checkIn 命令（GLOSSARY：最早可取货时间同
    // Check-in），真实 Core 在照片检查之前先抛 CheckInTooEarlyError。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    const spies = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "error"),
      vi.spyOn(console, "warn"),
    ];
    try {
      const { action, commitLogin } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const { job, assignment } = await seedGrabbedAssignment({
        delivery: true,
      });
      // 空过保险：这张单确实是送货类（提货单号在，取货就是签到）。
      expect(job.pickupReference).toBe("PM-48213");
      const capturedAt = workerRouteState.clock!.now().getTime();
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const fd = checkInForm();

      const result = (await action(
        assignmentActionArgs(assignment.id, fd, { Cookie: cookie }),
      )) as { data: { checkInOpensAtText: string }; init: ResponseInit };

      // 400，响应只带可签到时间文本，与按钮置灰的提示同一段文案。
      expect(result.init.status).toBe(400);
      expect(Object.keys(result.data)).toEqual(["checkInOpensAtText"]);
      expect(result.data.checkInOpensAtText).toBe(
        formatCheckInOpensAt(
          checkInOpensAt(job.timeWindow),
          workerRouteState.clock!.now(),
          "en",
        ),
      );
      // 不回显提交值：拍摄时间的毫秒串不进响应（#49 / #40）。
      expect(JSON.stringify(result)).not.toContain(String(capturedAt));
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
      // 失败路径无副作用：Assignment 仍是 grabbed。
      expect(await assignmentStatus(assignment.id)).toBe("grabbed");
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
      vi.useRealTimers();
    }
  });

  it("截止后签到：真实 Core 拒 CheckInPastNoShowDeadlineError，409（checkInPastNoShowDeadline）不冒 500、不回显提交值、不进日志、不推进（#2547）", async () => {
    // 窗口 2027-01-11T20:00–22:00Z、默认宽限 30 分钟：截止 20:30Z。规则
    // 还没跑（路由测试的 dueRules 为空）时单子仍是 grabbed——conflict
    // OrRethrow 会原样重抛成 500，所以路由要在它之前把固定错误收口成
    // 409。路由用 new Date()、Core 用 FakeClock：两边一起拨到截止之后，
    // 真实 Core 在照片检查之前先抛。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-11T20:31:00Z"));
    workerRouteState.clock!.set(new Date("2027-01-11T20:31:00Z"));
    const spies = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "error"),
      vi.spyOn(console, "warn"),
    ];
    try {
      const { action, commitLogin } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const { assignment } = await seedGrabbedAssignment();
      const capturedAt = workerRouteState.clock!.now().getTime();
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const fd = checkInForm();

      const result = (await action(
        assignmentActionArgs(assignment.id, fd, { Cookie: cookie }),
      )) as { data: Record<string, unknown>; init: ResponseInit };

      // 409 触发重新加载；专用键让页面显示 No-show 固定提示（#2550），
      // 不带通用的 conflict 键（否则两段提示同时出现）。
      expect(result.init.status).toBe(409);
      expect(result.data).toEqual({ checkInPastNoShowDeadline: true });
      // 409 响应不回显提交值：拍摄时间的毫秒串不进响应（#49 / #40）。
      expect(JSON.stringify(result)).not.toContain(String(capturedAt));
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
      // 失败路径无副作用：Assignment 仍是 grabbed（规则还没跑、未判定）。
      expect(await assignmentStatus(assignment.id)).toBe("grabbed");
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
      vi.useRealTimers();
    }
  });

  it("已签到后重复签到：409（conflict），不匹配、不冒 500", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment();
    // 照片拍摄时间核对（#666）：grabbedAt 09:00Z、时钟 08:00Z 窗口为空，
    // 第一次签到要先成功，拨到开放时刻。
    openCheckInClock(job);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    await action(
      assignmentActionArgs(assignment.id, checkInForm(), { Cookie: cookie }),
    );

    const result = (await action(
      assignmentActionArgs(assignment.id, checkInForm(), { Cookie: cookie }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    // 409 响应不回显 Core 的英文 message（conflictOrRethrow 只给固定形状）。
    expect(JSON.stringify(result)).not.toContain("cannot");
    expect(await assignmentStatus(assignment.id)).toBe("checkedIn");
  });

  it("跨站 POST（外站 Origin）：抛出 403，状态不推进（#226）", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment();
    // 不到 Core（同源检查就 403），也把钟拨稳（#1617）。
    openCheckInClock(job);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 403 是 throw 给 ErrorBoundary 的（#226），不是 return。
    const caught = await catchThrown(() =>
      action(
        assignmentActionArgs(assignment.id, checkInForm(), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await assignmentStatus(assignment.id)).toBe("grabbed");
  });
});

describe("/worker/assignments/:assignmentId action：提交完工凭证", () => {
  it("checkedIn 首次提交：302 回详情，推进到 evidenceSubmitted", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    await atCheckInOpen(workerRouteState.clock!, open, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1, 2, 3]))],
      }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(grabbed.id, evidenceForm(), { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect(await assignmentStatus(grabbed.id)).toBe("evidenceSubmitted");
  });

  it("只交 1 张完工照片：真实 Core 判 tooFewPhotos，400 照片字段错误、状态不推进（#405）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    await atCheckInOpen(workerRouteState.clock!, open, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1, 2, 3]))],
      }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 不 mock：走真实 Core 的张数检查（seedOpenJob 不传类目 = 旧 Job，默认 2 张）
    const result = (await action(
      assignmentActionArgs(grabbed.id, singlePhotoEvidenceForm(), {
        Cookie: cookie,
      }),
    )) as { data: { fieldErrors: { photo: string } }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.photo).toBe("tooFew");
    expect(JSON.stringify(result)).not.toContain("category minimum");
    // 失败路径无副作用：状态停在 checkedIn。
    expect(await assignmentStatus(grabbed.id)).toBe("checkedIn");
  });

  it("rejected 返工重交：同样推进到 evidenceSubmitted", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    await atCheckInOpen(workerRouteState.clock!, open, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1, 2, 3]))],
      }),
    );
    await marketplace.submitCompletionEvidence("worker-1", grabbed.id, {
      photos: [withCapture(new Uint8Array([9, 9])), withCapture(new Uint8Array([9, 9, 9]))],
      note: { text: "First attempt", lang: "en" },
    });
    await marketplace.reject("requester-1", grabbed.id, {
      reason: { text: "Corner missed", lang: "en" },
      photos: [new Uint8Array([7, 7])],
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(grabbed.id, evidenceForm("Rework done"), {
        Cookie: cookie,
      }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect(await assignmentStatus(grabbed.id)).toBe("evidenceSubmitted");
  });

  it("对 grabbed（还没签到）的单发 evidence：409，不推进", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(assignment.id, evidenceForm(), { Cookie: cookie }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    expect(await assignmentStatus(assignment.id)).toBe("grabbed");
  });

  // 重复的完工请求由状态转移拒绝（#1851）：第一次已推进到
  // evidenceSubmitted，重复 POST 不得冒 500，也不得改写已存的凭证。
  it("已提交完工凭证后重复提交：409（conflict），状态与凭证不变", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment();
    // 照片拍摄时间核对（#666）：先拨到开放时刻再签到、提交。
    openCheckInClock(job);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    await action(
      assignmentActionArgs(assignment.id, checkInForm(), { Cookie: cookie }),
    );
    await action(
      assignmentActionArgs(assignment.id, evidenceForm(), { Cookie: cookie }),
    );
    const afterFirst = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(afterFirst?.status).toBe("evidenceSubmitted");

    const result = (await action(
      assignmentActionArgs(assignment.id, evidenceForm("Second try"), {
        Cookie: cookie,
      }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    // 409 响应不回显 Core 的英文 message（conflictOrRethrow 只给固定形状）。
    expect(JSON.stringify(result)).not.toContain("cannot");
    const afterSecond = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(afterSecond?.status).toBe("evidenceSubmitted");
    // 已存的完工凭证（照片、拍摄时间、说明）原样不动。
    expect(afterSecond?.evidence).toEqual(afterFirst?.evidence);
  });

  // #811：最后一条 pending 已超时（还没被调度推进）时 Core 在同一次
  // 转移里先把它视为拒绝再收完工凭证（口径同免责退出 #402 decided
  // 第 1 条），不再抛错——action 直接走成功重定向，路由的 409 收窄
  //（catch 路径）随之不再触发。页面照常显示完工凭证表单（#812）。
  it("最后一条 pending 已超时（还没被调度推进）时发 evidence：302，同一次转移里该条写成 rejected（#811）", async () => {
    // 路由用 new Date()、Core 用 FakeClock：两边一起钉住再一起推进
    // 2 小时（写法同免责退出 describe 的 beforeEach）。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    try {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
      await marketplace.proposeVariation("worker-1", checkedIn.id, {
        amount: 5000,
        note: { text: "Tap replacement", lang: "en" },
      });
      workerRouteState.clock!.advance(2 * 3600_000);
      vi.setSystemTime(workerRouteState.clock!.now());
      const now = workerRouteState.clock!.now();
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = await action(
        assignmentActionArgs(checkedIn.id, evidenceForm(), { Cookie: cookie }),
      );

      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(302);
      expect(await assignmentStatus(checkedIn.id)).toBe("evidenceSubmitted");
      const after = await workerRouteState.repo!.getAssignment(checkedIn.id);
      // 超时那条在同一次转移里写成 rejected，respondedAt 是提交时刻
      expect(after!.variations[0]).toMatchObject({
        status: "rejected",
        respondedAt: now,
      });
      expect(after!.evidence).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // #812：未超时（差 1ms 满 2 小时窗口）的 pending 仍不能提交完工
  //（#18 原 AC1：追加金额没定，完工金额无从算起）——Core 抛错后
  // catch 重读，allowsIntent("evidence") 按「有 pending 且未超时」收窄
  // 成 409，不冒 500、数据不变。
  it("最后一条 pending 差 1ms 未超时时发 evidence：409，数据不变（#812）", async () => {
    // 写法同上一条：路由用 new Date()、Core 用 FakeClock，两边一起
    // 钉住再一起推进到「差 1ms 满 2 小时」。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    try {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
      await marketplace.proposeVariation("worker-1", checkedIn.id, {
        amount: 5000,
        note: { text: "Tap replacement", lang: "en" },
      });
      workerRouteState.clock!.advance(2 * 3600_000 - 1);
      vi.setSystemTime(workerRouteState.clock!.now());
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await action(
        assignmentActionArgs(checkedIn.id, evidenceForm(), { Cookie: cookie }),
      )) as { data: { conflict: boolean }; init: ResponseInit };

      expect(result.init.status).toBe(409);
      expect(result.data.conflict).toBe(true);
      // 失败路径无副作用：状态停在 checkedIn、那条仍是 pending、
      // 也没留下完工证据。
      expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
      const after = await workerRouteState.repo!.getAssignment(checkedIn.id);
      expect(after!.variations).toHaveLength(1);
      expect(after!.variations[0]).toMatchObject({ status: "pending" });
      expect(after!.evidence).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // #925 验收：Core 判「差 1ms 未超时」抛错后，路由重读时可能刚好跨过
  // 2 小时。判超时要用调用 Core 之前的时刻，不能在 catch 里再取
  // new Date()，否则会把 Core 的拒绝误判成「本该放行」重抛成 500。
  it("Core 判未超时抛错、重读时刚跨过 2 小时：仍按调用前的时刻判 409（#925）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    try {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
      await marketplace.proposeVariation("worker-1", checkedIn.id, {
        amount: 5000,
        note: { text: "Tap replacement", lang: "en" },
      });
      workerRouteState.clock!.advance(2 * 3600_000 - 1);
      vi.setSystemTime(workerRouteState.clock!.now());
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const marketplaceServer = await import("../core/marketplace.server");
      const originalGet = marketplaceServer.getServerMarketplace;
      const spy = vi
        .spyOn(marketplaceServer, "getServerMarketplace")
        .mockImplementation(() => {
          const instance = originalGet();
          const real = instance.submitCompletionEvidence.bind(instance);
          vi.spyOn(instance, "submitCompletionEvidence").mockImplementation(
            async (...args: Parameters<typeof real>) => {
              try {
                return await real(...args);
              } finally {
                // Core 已按「未超时」拒绝；抛回路由前时间跨过 2 小时
                workerRouteState.clock!.advance(1);
                vi.setSystemTime(workerRouteState.clock!.now());
              }
            },
          );
          return instance;
        });
      try {
        const result = (await action(
          assignmentActionArgs(checkedIn.id, evidenceForm(), { Cookie: cookie }),
        )) as { data: { conflict: boolean }; init: ResponseInit };

        expect(result.init.status).toBe(409);
        expect(result.data.conflict).toBe(true);
        expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
      } finally {
        spy.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  // #925 验收：evidence 前提满足时 Core 抛的别的错误要原样冒出来，不能
  // 被 allowsIntent 收窄吞成 409——没有 Variation、以及最后一条 pending
  // 已超时（Core 同样会收下）两种都是「前提满足」。
  it.each([
    { label: "没有 Variation", timedOutPending: false },
    { label: "最后一条 pending 已超时", timedOutPending: true },
  ])(
    "$label 时发 evidence、Core 抛出别的错误：原样抛出，不伪装成 409（#925）",
    async ({ timedOutPending }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(workerRouteState.clock!.now());
      try {
        const { action, commitLogin, marketplace } = await loadAssignment();
        await seedWorkerRouteUsers(workerRouteState.repo!);
        const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
        if (timedOutPending) {
          await marketplace.proposeVariation("worker-1", checkedIn.id, {
            amount: 5000,
            note: { text: "Tap replacement", lang: "en" },
          });
          workerRouteState.clock!.advance(2 * 3600_000);
          vi.setSystemTime(workerRouteState.clock!.now());
        }
        const cookie = await commitLogin(new Request("http://x/"), "worker-1");
        const boom = new Error("database write failed");
        const marketplaceServer = await import("../core/marketplace.server");
        const originalGet = marketplaceServer.getServerMarketplace;
        const spy = vi
          .spyOn(marketplaceServer, "getServerMarketplace")
          .mockImplementation(() => {
            const instance = originalGet();
            vi.spyOn(instance, "submitCompletionEvidence").mockRejectedValue(boom);
            return instance;
          });
        try {
          await expect(
            action(
              assignmentActionArgs(checkedIn.id, evidenceForm(), { Cookie: cookie }),
            ),
          ).rejects.toBe(boom);
          expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
        } finally {
          spy.mockRestore();
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // #812（decided 选 A）：并发窗口。action 读完快照（有 pending）到
  // Core 写库之间隔着上传照片，调度进程的 autoRejectVariationDue 可能
  // 先把那条写成 rejected——Core 的条件更新（precondition 带
  // variationPending）随之冲突，抛普通 Error，与「前提不满足」无法按
  // 错误区分。conflictOrRethrow 用快照对比（before 有 pending、重读
  // 没有）判 409，不冒 500。已上传的照片成为孤儿文件不在本票范围
  //（PhotoStore 没有删除接口，先例 app/core/credential.ts:193）。
  it("写库前那条 pending 被调度抢先写成 rejected（并发冲突）：409，状态不变、不冒 500（#812）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    try {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
      await marketplace.proposeVariation("worker-1", checkedIn.id, {
        amount: 5000,
        note: { text: "Tap replacement", lang: "en" },
      });
      workerRouteState.clock!.advance(2 * 3600_000);
      vi.setSystemTime(workerRouteState.clock!.now());
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const repo = workerRouteState.repo!;
      const original = repo.transitionAssignment.bind(repo);
      // 只拦截 Core 的那一次写：先把超时的 pending 按 autoRejectVariationDue
      // 的写法（acceptance.ts：respondToLatestVariation +
      // preconditionOf("checkedIn", current)）落成 rejected，再按 Core 的
      // 原参数调原方法——precondition 已不满足，返回 undefined，Core
      // 抛冲突错误。
      const spy = vi
        .spyOn(repo, "transitionAssignment")
        .mockImplementationOnce(async (next, expected) => {
          const stored = await repo.getAssignment(next.id);
          expect(stored).toBeDefined();
          await original(
            respondToLatestVariation(
              stored!,
              "rejected",
              workerRouteState.clock!.now(),
            ),
            preconditionOf("checkedIn", stored!),
          );
          return original(next, expected);
        });

      const result = (await action(
        assignmentActionArgs(checkedIn.id, evidenceForm(), { Cookie: cookie }),
      )) as { data: { conflict: boolean }; init: ResponseInit };

      expect(result.init.status).toBe(409);
      expect(result.data.conflict).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);
      // 并发赢家（调度）的写入保留：那条已是 rejected，但状态没被
      // 这次的提交推进，也没留下完工证据。
      const after = await repo.getAssignment(checkedIn.id);
      expect(after!.status).toBe("checkedIn");
      expect(after!.variations[0]).toMatchObject({ status: "rejected" });
      expect(after!.evidence).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("说明为空：400 note 字段错误，不回填照片和说明", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    await atCheckInOpen(workerRouteState.clock!, open, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1, 2, 3]))],
      }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(grabbed.id, evidenceForm("   "), { Cookie: cookie }),
    )) as {
      data: { fieldErrors: { note: string } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.note).toBe("required");
    expect(await assignmentStatus(grabbed.id)).toBe("checkedIn");
  });

  // Core 层加了说明校验（#753）后，表单层仍先拦住同一类输入：不会把
  // Core 的普通 Error 冒成 500。NUL 属于 invalidCharacters 类错误。
  it("说明含 NUL：表单层 400 note invalidCharacters，不冒 500、不推进（#753）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    await atCheckInOpen(workerRouteState.clock!, open, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1, 2, 3]))],
      }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(grabbed.id, evidenceForm("a\u0000b"), {
        Cookie: cookie,
      }),
    )) as {
      data: { fieldErrors: { note: string } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.note).toBe("invalidCharacters");
    // 失败路径无副作用：状态停在 checkedIn。
    expect(await assignmentStatus(grabbed.id)).toBe("checkedIn");
  });

  // 反向守卫：多行说明是表单放行的合法输入（TAB/LF/CR），Core 不得
  // 比表单严（#753 的决定 A）——否则这里会变成 500。
  it("多行说明：表单与 Core 都放行，302 推进到 evidenceSubmitted（#753）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    await atCheckInOpen(workerRouteState.clock!, open, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1, 2, 3]))],
      }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(
        grabbed.id,
        evidenceForm("Fridge moved:\n\t- doors reattached"),
        { Cookie: cookie },
      ),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect(await assignmentStatus(grabbed.id)).toBe("evidenceSubmitted");
  });

  it("2 个文件只有 1 个 photoCapturedAt：真实 Core 判 capturedAtMissing，400、不进日志、状态不推进（#666）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    await atCheckInOpen(workerRouteState.clock!, open, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1, 2, 3]))],
      }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // #555 的解析约定：隐藏字段与文件个数不一致时整组都不带 capturedAt，
    // Core 按 capturedAtMissing 拒（#666）。
    const fd = new FormData();
    fd.append("intent", "evidence");
    fd.append(
      "photos",
      new File([JPEG_BYTES], "b.jpg", { type: "image/jpeg" }),
    );
    fd.append(
      "photos",
      new File([JPEG_BYTES], "c.jpg", { type: "image/jpeg" }),
    );
    fd.append("note", "All done");
    fd.append(
      "photoCapturedAt",
      String(workerRouteState.clock!.now().getTime()),
    );

    // 被拒的证据不进日志（拍摄时间是隐私数据，#49）：三个 spy 逐个断言，
    // 断言放 try 里、mockRestore 放 finally 里，断言失败也要还原。
    const spies = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "error"),
      vi.spyOn(console, "warn"),
    ];
    try {
      const result = (await action(
        assignmentActionArgs(grabbed.id, fd, { Cookie: cookie }),
      )) as { data: { fieldErrors: { photo: string } }; init: ResponseInit };

      expect(result.init.status).toBe(400);
      expect(result.data.fieldErrors.photo).toBe("capturedAtMissing");
      expect(JSON.stringify(result)).not.toContain("capture time");
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
      // 失败路径无副作用：状态停在 checkedIn。
      expect(await assignmentStatus(grabbed.id)).toBe("checkedIn");
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });

  it.each(["capturedOutOfWindow", "capturedAtMissing"] as const)(
    "Core 拒绝完工证据（%s）：400 照片字段错误、不进日志、不推进（#404）",
    async (code) => {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const open = await seedOpenJob(workerRouteState.repo!);
      const grabbed = await marketplace.grab("worker-1", open.id);
      await atCheckInOpen(workerRouteState.clock!, open, () =>
        marketplace.checkIn("worker-1", grabbed.id, {
          beforePhotos: [withCapture(new Uint8Array([1, 2, 3]))],
        }),
      );
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const restore = await rejectMarketplaceCommand(
        "submitCompletionEvidence",
        code,
      );
      // 被拒的证据不进日志（拍摄时间是隐私数据，#49），写法与签到那组
      // 一致：mock 模块对象跨 resetModules 复用，断言失败也要还原。
      const spies = [
        vi.spyOn(console, "log"),
        vi.spyOn(console, "error"),
        vi.spyOn(console, "warn"),
      ];
      try {
        const result = (await action(
          assignmentActionArgs(grabbed.id, evidenceForm(), { Cookie: cookie }),
        )) as { data: { fieldErrors: { photo: string } }; init: ResponseInit };

        // 拍摄时间类错误码与表单字段错误码同名直传。
        expect(result.init.status).toBe(400);
        expect(result.data.fieldErrors.photo).toBe(code);
        expect(JSON.stringify(result)).not.toContain("capture time");
        for (const spy of spies) {
          expect(spy).not.toHaveBeenCalled();
        }
        // 失败路径无副作用：状态停在 checkedIn。
        expect(await assignmentStatus(grabbed.id)).toBe("checkedIn");
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
        restore();
      }
    },
  );

  it("未知 intent：400，不动状态", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = new FormData();
    fd.append("intent", "somethingElse");

    const result = (await action(
      assignmentActionArgs(assignment.id, fd, { Cookie: cookie }),
    )) as { data: { intentError: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.intentError).toBe(true);
    expect(await assignmentStatus(assignment.id)).toBe("grabbed");
  });

  it("别的 Worker 的 Assignment：与不存在的 id 同样 404", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment();
    // 不到 Core（本人检查就 404），也把钟拨稳（#1617）。
    openCheckInClock(job);
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const caught = await catchThrown(() =>
      action(
        assignmentActionArgs(assignment.id, checkInForm(), { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await assignmentStatus(assignment.id)).toBe("grabbed");
  });
});

describe("/worker/assignments/:assignmentId action：提出 Variation（#399）", () => {
  it.each(["requester-1", "operator-1"] as const)(
    "%s POST intent=proposeVariation：403（命令门面只对 worker 开放）",
    async (userId) => {
      const { action, commitLogin } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), userId);

      const caught = await catchThrown(() =>
        action(
          assignmentActionArgs("a-1", variationForm("50", "Extra parts"), {
            Cookie: cookie,
          }),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    },
  );

  it.each([
    ["非数字", "abc", "Tap replacement"],
    ["0", "0", "Tap replacement"],
    ["负数", "-5", "Tap replacement"],
    ["超上限", "1000000.01", "Tap replacement"],
    ["全角数字", "５０", "Tap replacement"],
    ["控制字符", "\u0000", "Tap replacement"],
    ["只有空白", "   ", "Tap replacement"],
    ["超长串", "9".repeat(30), "Tap replacement"],
  ] as const)(
    "金额 %s：400 variationAmount 字段错误、状态不变、不写入",
    async (label, amount, note) => {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const checkedIn = await seedCheckedInAssignment(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await action(
        assignmentActionArgs(checkedIn.id, variationForm(amount, note), {
          Cookie: cookie,
        }),
      )) as {
        data: { fieldErrors: { variationAmount: string } };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data.fieldErrors.variationAmount).toBeDefined();
      // 失败路径无副作用：状态停在 checkedIn、不写入 Variation。
      expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
      expect(await variationsOf(checkedIn.id)).toEqual([]);
      // 不回填提交值（区别度 3 字以上的原串不出现在响应里）。
      if (amount.length > 2) {
        expect(JSON.stringify(result)).not.toContain(amount);
      }
    },
  );

  it.each([
    ["只有空白", "   "],
    ["含 NUL", "line one\u0000line two"],
    ["1001 字", "x".repeat(1001)],
  ] as const)(
    "说明 %s：400 variationNote 字段错误、不写入",
    async (label, note) => {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const checkedIn = await seedCheckedInAssignment(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await action(
        assignmentActionArgs(checkedIn.id, variationForm("50", note), {
          Cookie: cookie,
        }),
      )) as {
        data: { fieldErrors: { variationNote: string } };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data.fieldErrors.variationNote).toBeDefined();
      expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
      expect(await variationsOf(checkedIn.id)).toEqual([]);
    },
  );

  it("checkedIn 提出合法金额与说明：302 回详情，variations 落一条 pending、状态不变", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedCheckedInAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(checkedIn.id, variationForm("50", "Tap replacement"), {
        Cookie: cookie,
      }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `/worker/assignments/${checkedIn.id}`,
    );
    // 提出不改状态（不动钱，#18）；variations 追加一条 pending。
    expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
    const variations = await variationsOf(checkedIn.id);
    expect(variations).toHaveLength(1);
    // 金额按分落库，说明保存原文与语言（会话默认 en）。
    expect(variations[0]).toMatchObject({
      amount: 5000,
      status: "pending",
      note: { text: "Tap replacement", lang: "en" },
    });
    // 英文原文就是有约束力的版本（#932）：不调 Translator，也不写 noteEn。
    expect(translator.calls).toEqual([]);
    expect(variations[0]).not.toHaveProperty("noteEn");
  });

  it("zh-CN 界面提出合法金额与说明：302 回详情，variations 带 noteEn 译文（#932）", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 原文语言就是 Worker 的界面语言（#399）：把 worker-1 切到 zh-CN。
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const checkedIn = await seedCheckedInAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(checkedIn.id, variationForm("50", "需要更换水龙头"), {
        Cookie: cookie,
      }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `/worker/assignments/${checkedIn.id}`,
    );
    expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
    const variations = await variationsOf(checkedIn.id);
    expect(variations).toHaveLength(1);
    // 说明保存原文与语言，英文译文存 noteEn（#809 决定 A：有约束力的版本）。
    expect(variations[0]).toMatchObject({
      amount: 5000,
      status: "pending",
      note: { text: "需要更换水龙头", lang: "zh-CN" },
      noteEn: "[en] 需要更换水龙头",
    });
    // 只为说明调了一次翻译（正文 → en），单独 await 不并发（#806）。
    expect(translator.calls).toEqual([
      { text: "需要更换水龙头", toLang: "en" },
    ]);
  });

  it("zh-CN 界面但拿不到英文译文（Translator 抛错）：400 variationNote=englishUnavailable、不写入（#932）", async () => {
    // 翻译失败时 createContentTranslator 记一行 console.error「显示
    // 原文」（#1361；缺 Key 不再是这里的一种情况，组装时就抛错）：
    // 这里语义不对但无害（#932 Watch out），静音并断言只有这一行。
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mockTranslation.translator = {
      translate: async () => {
        throw new Error("boom");
      },
    };
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const checkedIn = await seedCheckedInAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(checkedIn.id, variationForm("50", "需要更换水龙头"), {
        Cookie: cookie,
      }),
    )) as {
      data: { fieldErrors: { variationNote: string } };
      init: ResponseInit;
    };

    // 拿不到译文拒绝提交（#809 决定 A）：400 说明字段错误，不是 409
    // 或 500。
    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.variationNote).toBe("englishUnavailable");
    // 失败路径无副作用：状态停在 checkedIn、不写入 Variation。
    expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
    expect(await variationsOf(checkedIn.id)).toEqual([]);
    // 错误响应只带固定错误码，不回显说明内容（用户内容不进响应）。
    expect(JSON.stringify(result)).not.toContain("需要更换水龙头");
    // 只为说明试了一次翻译、失败一次：错误日志恰好一行，文案固定，
    // 不带说明内容（#1361）。
    expect(error.mock.calls).toEqual([["内容翻译失败，显示原文（Error）"]]);
    error.mockRestore();
  });

  it("zh-CN 提出、Core 兜底抛 englishVersionUnavailable：400 说明字段错误 englishUnavailable，不冒 500（#932）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const checkedIn = await seedCheckedInAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // 路由预检已挡掉拿不到译文的情况，core 的 englishVersionUnavailable
    // 正常走不到：模拟命令层抛它（写法同 rejectMarketplaceCommand），
    // 验证 variationRejected 的兜底映射。静态 import 的错误类与
    // resetModules 后路由模块各持一份，正好覆盖按 name 兜底的分支。
    const marketplaceServer = await import("../core/marketplace.server");
    const original = marketplaceServer.getServerMarketplace;
    const spy = vi
      .spyOn(marketplaceServer, "getServerMarketplace")
      .mockImplementation(() => {
        const mkt = original();
        vi.spyOn(mkt, "proposeVariation").mockRejectedValue(
          new VariationRejectedError("englishVersionUnavailable"),
        );
        return mkt;
      });

    try {
      const result = (await action(
        assignmentActionArgs(
          checkedIn.id,
          variationForm("50", "需要更换水龙头"),
          { Cookie: cookie },
        ),
      )) as {
        data: { fieldErrors: { variationNote: string } };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data.fieldErrors.variationNote).toBe("englishUnavailable");
      expect(await variationsOf(checkedIn.id)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("别的 Worker 对不属于自己的单提出 Variation：404、不写入（不冒 500）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedCheckedInAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    let caught: unknown;
    try {
      await action(
        assignmentActionArgs(checkedIn.id, variationForm("50", "Not my job"), {
          Cookie: cookie,
        }),
      );
    } catch (error) {
      caught = error;
    }

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
    expect(await variationsOf(checkedIn.id)).toEqual([]);
  });

  it("多行说明（多行输入框里按回车）：302，换行原样落库", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedCheckedInAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(
        checkedIn.id,
        variationForm("50", "Replace tap.\r\nAlso a new washer."),
        { Cookie: cookie },
      ),
    );

    expect((result as Response).status).toBe(302);
    const variations = await variationsOf(checkedIn.id);
    expect(variations).toHaveLength(1);
    expect(variations[0]).toMatchObject({
      note: { text: "Replace tap.\r\nAlso a new washer.", lang: "en" },
    });
  });

  it("已有待批准 Variation 时重复提出：409 冲突提示，不重复写入、不冒 500", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(checkedIn.id, variationForm("60", "Another one"), {
        Cookie: cookie,
      }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    expect(await variationsOf(checkedIn.id)).toHaveLength(1);
  });

  it("超出累计上限（本笔 + 已批准 > Job 价格）：400 金额字段错误 cumulativeCapExceeded，不写入、不冒 500（#644）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // seedOpenJob 的 Job 价格 12000（$120.00，不含 Service Fee）：本笔
    // 120.01 严格大于上限（#642 的规则），表单层不拦、由 Core 拒绝。
    const checkedIn = await seedCheckedInAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(
        checkedIn.id,
        variationForm("120.01", "Bigger than the whole job"),
        { Cookie: cookie },
      ),
    )) as {
      data: { fieldErrors: { variationAmount: string } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.variationAmount).toBe(
      "cumulativeCapExceeded",
    );
    // 失败路径无副作用：状态停在 checkedIn、不写入 Variation。
    expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
    expect(await variationsOf(checkedIn.id)).toEqual([]);
  });

  it("正好等于 Job 价格（合计不严格大于上限）：302 照常提出（#644）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedCheckedInAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(
        checkedIn.id,
        variationForm("120.00", "Exactly the job price"),
        { Cookie: cookie },
      ),
    );

    expect((result as Response).status).toBe(302);
    const variations = await variationsOf(checkedIn.id);
    expect(variations).toHaveLength(1);
    expect(variations[0]).toMatchObject({ amount: 12000, status: "pending" });
  });

  it("对 grabbed（还没签到）的单提出：409，不写入", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(assignment.id, variationForm("50", "Extra work"), {
        Cookie: cookie,
      }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    expect(await variationsOf(assignment.id)).toEqual([]);
  });

  // #815（AC1，写法照 withdraw 的同名用例）：前提满足（checkedIn 且没有
  // 待批准的 Variation）时 Core 抛的别的错误要原样冒出来，不能被
  // allowsIntent("proposeVariation") 收窄吞成 409——把该判定改成恒 false
  // （恒 409）时这条必须变红。错误文案不能撞 isVariationRejectedError
  // 识别的 VariationRejectedError（那会被收口成 400）。
  it("前提满足但 Core 抛出别的错误（如仓库写入失败）：原样抛出，不伪装成 409（#815）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedCheckedInAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const boom = new Error("database write failed");
    const marketplaceServer = await import("../core/marketplace.server");
    const original = marketplaceServer.getServerMarketplace;
    const spy = vi
      .spyOn(marketplaceServer, "getServerMarketplace")
      .mockImplementation(() => {
        const instance = original();
        vi.spyOn(instance, "proposeVariation").mockRejectedValue(boom);
        return instance;
      });
    try {
      await expect(
        action(
          assignmentActionArgs(
            checkedIn.id,
            variationForm("50", "Tap replacement"),
            { Cookie: cookie },
          ),
        ),
      ).rejects.toBe(boom);
    } finally {
      spy.mockRestore();
    }
    // 失败路径无副作用：状态停在 checkedIn、不写入 Variation。
    expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
    expect(await variationsOf(checkedIn.id)).toEqual([]);
  });
});

describe("/worker/assignments/:assignmentId action：免责退出（#403 拆 1/2）", () => {
  beforeEach(() => {
    // 路由的 allowsIntent 用 new Date()、Core 用 FakeClock（2027-01-10）：
    // 两边不对齐，用例会随真实时间漂移（真实时间越过 2027-01-10 后路由
    // 判「已超时」、Core 不判，409 变 500）。withdraw 的用例统一把系统
    // 时间钉在 FakeClock 当前值上（生产环境两边都是真实时钟，
    // app/core/marketplace.server.ts 的 serverClock）。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["requester-1", "operator-1"] as const)(
    "%s POST intent=withdraw：403（命令门面只对 worker 开放，页面与 .data）",
    async (userId) => {
      const { action, commitLogin } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), userId);

      for (const suffix of ["", ".data"]) {
        const caught = await catchThrown(() =>
          action(
            assignmentActionArgs(
              "a-1",
              withdrawForm(),
              { Cookie: cookie },
              suffix,
            ),
          ),
        );

        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      }
    },
  );

  it.each([
    ["没有 Variation", "none"],
    ["最后一条 pending 且未超时", "pending"],
    ["最后一条 approved", "approved"],
  ] as const)(
    "%s：409 冲突提示（{ conflict: true }），状态不变、不记账、不冒 500",
    async (_label, kind) => {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
      if (kind !== "none") {
        await marketplace.proposeVariation("worker-1", checkedIn.id, {
          amount: 5000,
          note: { text: "Tap replacement", lang: "en" },
        });
        if (kind === "approved") {
          await marketplace.approveVariation("requester-1", checkedIn.id);
        }
      }
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const entriesBefore = (
        await workerRouteState.repo!.listLedgerEntries()
      ).length;

      const result = (await action(
        assignmentActionArgs(checkedIn.id, withdrawForm(), { Cookie: cookie }),
      )) as { data: { conflict: boolean }; init: ResponseInit };

      expect(result.init.status).toBe(409);
      expect(result.data.conflict).toBe(true);
      // 失败路径无副作用：状态停在 checkedIn、账本一笔不多。
      expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
      expect(await workerRouteState.repo!.listLedgerEntries()).toHaveLength(
        entriesBefore,
      );
    },
  );

  it("最后一条被拒后退出：302 回详情、状态 withdrawn、Refund 落账；重复提交 409，账本不再变", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.rejectVariation("requester-1", checkedIn.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const entriesBefore = (
      await workerRouteState.repo!.listLedgerEntries()
    ).length;

    const result = await action(
      assignmentActionArgs(checkedIn.id, withdrawForm(), { Cookie: cookie }),
    );

    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      `/worker/assignments/${checkedIn.id}`,
    );
    expect(await assignmentStatus(checkedIn.id)).toBe("withdrawn");
    // 有真实托管（发布写了 SECURED 12000）时退出写 Refund：条数确实
    // 增加（签到不带定位，Call-out Fee 为 0，只写一笔）。
    const afterWithdraw = (
      await workerRouteState.repo!.listLedgerEntries()
    ).length;
    expect(afterWithdraw).toBe(entriesBefore + 1);
    const added = (await workerRouteState.repo!.listLedgerEntries()).slice(-1)[0];
    expect(added).toMatchObject({
      memo: "Refund",
      from: `SECURED:${checkedIn.jobId}`,
      to: "REQUESTER:requester-1",
      amount: 12_000,
    });

    // 重复提交：状态已是 withdrawn，自然落 409，且不再记账。
    const second = (await action(
      assignmentActionArgs(checkedIn.id, withdrawForm(), { Cookie: cookie }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(second.init.status).toBe(409);
    expect(second.data.conflict).toBe(true);
    expect(await workerRouteState.repo!.listLedgerEntries()).toHaveLength(
      afterWithdraw,
    );
  });

  it("前提满足但 Core 抛出别的错误（如仓库写入失败）：原样抛出，不伪装成 409", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.rejectVariation("requester-1", checkedIn.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const entriesBefore = (await workerRouteState.repo!.listLedgerEntries()).length;
    const boom = new Error("database write failed");
    const marketplaceServer = await import("../core/marketplace.server");
    const original = marketplaceServer.getServerMarketplace;
    const spy = vi
      .spyOn(marketplaceServer, "getServerMarketplace")
      .mockImplementation(() => {
        const instance = original();
        vi.spyOn(instance, "withdrawAfterRejectedVariation").mockRejectedValue(boom);
        return instance;
      });
    try {
      await expect(
        action(assignmentActionArgs(checkedIn.id, withdrawForm(), { Cookie: cookie })),
      ).rejects.toBe(boom);
    } finally {
      spy.mockRestore();
    }
    expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
    expect(await workerRouteState.repo!.listLedgerEntries()).toHaveLength(entriesBefore);
  });

  it("最后一条 pending 已超时（还没被调度推进）也能退出：302、状态 withdrawn、该条改写成 rejected", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    // 两边时钟一起推进 2 小时：Core 判「已超时视为拒绝」（decided），
    // 路由的 allowsIntent（new Date()）同样判超时。
    workerRouteState.clock!.advance(2 * 3600_000);
    vi.setSystemTime(workerRouteState.clock!.now());
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(checkedIn.id, withdrawForm(), { Cookie: cookie }),
    );

    expect((result as Response).status).toBe(302);
    expect(await assignmentStatus(checkedIn.id)).toBe("withdrawn");
    // 超时的 pending 在同一次转移里先改成 rejected（Core 的行为）。
    const variations = await variationsOf(checkedIn.id);
    expect(variations).toHaveLength(1);
    expect(variations[0]).toMatchObject({ status: "rejected" });
  });

  // #812（decided 选 A）：免责退出的并发窗口，同 evidence 的用例——
  // Core 写库（transitionAssignmentAndJobWithEntries）前那条 pending 被
  // 调度抢先写成 rejected，条件更新冲突抛普通 Error。conflictOrRethrow 按
  // 快照对比判 409（重读后最后一条是 rejected，allowsIntent("withdraw")
  // 本来也放行，没有 before 判定就会把冲突冒成 500）。
  it("写库前那条 pending 被调度抢先写成 rejected（并发冲突）：409，状态不变、不记账、不冒 500（#812）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    workerRouteState.clock!.advance(2 * 3600_000);
    vi.setSystemTime(workerRouteState.clock!.now());
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const entriesBefore = (
      await workerRouteState.repo!.listLedgerEntries()
    ).length;
    const repo = workerRouteState.repo!;
    const original =
      repo.transitionAssignmentAndJobWithEntries.bind(repo);
    const rejectWrite = repo.transitionAssignment.bind(repo);
    // 只拦截 Core 的那一次转移 + 记账：先按 autoRejectVariationDue 的
    // 写法把超时的 pending 落成 rejected，再按 Core 的原参数调原方法
    // ——precondition 已不满足，返回 undefined，Core 抛冲突错误
    //（acceptance.ts 的 withdrawAfterRejectedVariation）。
    const spy = vi
      .spyOn(repo, "transitionAssignmentAndJobWithEntries")
      .mockImplementationOnce(async (next, expected, jobTo, entries) => {
        const stored = await repo.getAssignment(next.id);
        expect(stored).toBeDefined();
        await rejectWrite(
          respondToLatestVariation(
            stored!,
            "rejected",
            workerRouteState.clock!.now(),
          ),
          preconditionOf("checkedIn", stored!),
        );
        return original(next, expected, jobTo, entries);
      });

    const result = (await action(
      assignmentActionArgs(checkedIn.id, withdrawForm(), { Cookie: cookie }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    // 并发赢家（调度）的写入保留：那条已是 rejected；这次退出没落地
    //——状态停在 checkedIn、那条没写 withdrawnAt（退出会写，见
    // ports/assignment.ts）、账本一笔不多。
    const after = await repo.getAssignment(checkedIn.id);
    expect(after!.status).toBe("checkedIn");
    expect(after!.variations[0]).toMatchObject({ status: "rejected" });
    expect(after!.variations[0]!.withdrawnAt).toBeUndefined();
    expect(await repo.listLedgerEntries()).toHaveLength(entriesBefore);
  });

  // #815（AC2①，写法照 evidence 的 #925 用例）：免责退出恰好卡在 2 小时
  // 超时那一刻——Core 按调用时的时刻判「未超时」抛错，重读时可能刚好
  // 跨过 2 小时。路由判超时要用调用 Core 之前的时刻（coreCalledAt），
  // 不能在 catch 里再取 new Date()，否则会把 Core 的拒绝误判成「本该
  // 放行」重抛成 500。
  it("Core 判未超时抛错、重读时刚跨过 2 小时：仍按调用前的时刻判 409，状态不变、不记账（#815）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    try {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
      await marketplace.proposeVariation("worker-1", checkedIn.id, {
        amount: 5000,
        note: { text: "Tap replacement", lang: "en" },
      });
      // 两边时钟一起钉在「差 1ms 满 2 小时」：Core 与 coreCalledAt 都判
      // 未超时，Core 在记账之前抛错。
      workerRouteState.clock!.advance(2 * 3600_000 - 1);
      vi.setSystemTime(workerRouteState.clock!.now());
      const entriesBefore = (
        await workerRouteState.repo!.listLedgerEntries()
      ).length;
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const marketplaceServer = await import("../core/marketplace.server");
      const originalGet = marketplaceServer.getServerMarketplace;
      const spy = vi
        .spyOn(marketplaceServer, "getServerMarketplace")
        .mockImplementation(() => {
          const instance = originalGet();
          const real = instance.withdrawAfterRejectedVariation.bind(instance);
          vi.spyOn(instance, "withdrawAfterRejectedVariation").mockImplementation(
            async (...args: Parameters<typeof real>) => {
              try {
                return await real(...args);
              } finally {
                // Core 已按「未超时」拒绝；抛回路由前时间跨过 2 小时
                workerRouteState.clock!.advance(1);
                vi.setSystemTime(workerRouteState.clock!.now());
              }
            },
          );
          return instance;
        });
      try {
        const result = (await action(
          assignmentActionArgs(checkedIn.id, withdrawForm(), { Cookie: cookie }),
        )) as { data: { conflict: boolean }; init: ResponseInit };

        expect(result.init.status).toBe(409);
        expect(result.data.conflict).toBe(true);
        // 失败路径无副作用：状态停在 checkedIn、那条仍是 pending、
        // 账本一笔不多。
        expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
        const after = await workerRouteState.repo!.getAssignment(checkedIn.id);
        expect(after!.variations[0]).toMatchObject({ status: "pending" });
        expect(after!.variations[0]!.withdrawnAt).toBeUndefined();
        expect(await workerRouteState.repo!.listLedgerEntries()).toHaveLength(
          entriesBefore,
        );
      } finally {
        spy.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  // #815（AC2②）：并发二次退出（双击 / 两个标签页）。第一个退出在第二个
  // 的条件更新落库之前先完成：第二个的条件更新按旧快照匹配 0 行，Core
  // 抛「已不再满足」的普通 Error；conflictOrRethrow 重读到 withdrawn，
  // allowsIntent("withdraw") 不放行 → 409，不冒 500，账本只多一套。
  it("并发二次退出（第一个先落地）：409，状态 withdrawn、只记一套账（Call-out Fee / Refund 各一笔）（#815）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
    try {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      // 窗口内带定位签到：退出会写 Call-out Fee + Refund 两笔，「只记
      // 一套账」的断言才有分录可数（至少一边 > 0）。
      const checkedIn = await seedSecuredCheckedInAssignment(marketplace, {
        checkInInWindowWithLocation: true,
      });
      await marketplace.proposeVariation("worker-1", checkedIn.id, {
        amount: 5000,
        note: { text: "Tap replacement", lang: "en" },
      });
      await marketplace.rejectVariation("requester-1", checkedIn.id);
      vi.setSystemTime(workerRouteState.clock!.now());
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const repo = workerRouteState.repo!;
      const entriesBefore = (await repo.listLedgerEntries()).length;
      const original =
        repo.transitionAssignmentAndJobWithEntries.bind(repo);
      // 只拦截路由这次 Core 的转移 + 记账：先让竞争方（另一个标签页）
      // 走完整退出（嵌套调用是 spy 的第二次、不再被
      // mockImplementationOnce 拦截，走原方法），再按原参数调原方法
      // ——precondition 已不满足（状态已是 withdrawn、Job 已转
      // cancelled），返回 undefined，Core 抛冲突错误（acceptance.ts）。
      const spy = vi
        .spyOn(repo, "transitionAssignmentAndJobWithEntries")
        .mockImplementationOnce(async (next, expected, jobTo, entries) => {
          await marketplace.withdrawAfterRejectedVariation("worker-1", next.id);
          return original(next, expected, jobTo, entries);
        });

      const result = (await action(
        assignmentActionArgs(checkedIn.id, withdrawForm(), { Cookie: cookie }),
      )) as { data: { conflict: boolean }; init: ResponseInit };

      expect(result.init.status).toBe(409);
      expect(result.data.conflict).toBe(true);
      // 一次竞争退出 + 一次失败的尝试
      expect(spy).toHaveBeenCalledTimes(2);
      const after = await repo.getAssignment(checkedIn.id);
      expect(after!.status).toBe("withdrawn");
      expect(after!.variations[0]!.withdrawnAt).toBeDefined();
      // 只多一套：Call-out Fee 与 Refund 各恰好一笔（金额：Call-out Fee
      // 4000（general-repair 快照）、Refund 12000 − 4000）。
      const added = (await repo.listLedgerEntries()).slice(entriesBefore);
      expect(added.filter((e) => e.memo === "Call-out Fee")).toEqual([
        expect.objectContaining({ amount: 4_000 }),
      ]);
      expect(added.filter((e) => e.memo === "Refund")).toEqual([
        expect.objectContaining({ amount: 8_000 }),
      ]);
      expect(added).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("别的 Worker 对不属于自己的单退出：404、状态不变（不冒 500）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.rejectVariation("requester-1", checkedIn.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const caught = await catchThrown(() =>
      action(
        assignmentActionArgs(checkedIn.id, withdrawForm(), { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
  });
});

/** intent=rate 的表单（#587）：score 不传时构造「缺字段」请求。 */
function rateForm(score?: FormDataEntryValue): FormData {
  const fd = new FormData();
  fd.append("intent", "rate");
  if (score !== undefined) {
    fd.append("score", score);
  }
  return fd;
}

/** 该 Job 的 Requester（requester-1）名下的评分汇总（断言「写入 / 没写入」用）。 */
function requesterRatingSummary() {
  return workerRouteState.repo!.ratingSummaryFor("requester-1");
}

/** worker-1 的单推进到 evidenceSubmitted（评分 409 用例的前提）。 */
async function seedEvidenceSubmittedAssignment(marketplace: Marketplace) {
  const checkedIn = await seedCheckedInAssignment(marketplace);
  return marketplace.submitCompletionEvidence("worker-1", checkedIn.id, {
    photos: [withCapture(new Uint8Array([4])), withCapture(new Uint8Array([5]))],
    note: { text: "All done.", lang: "en" },
  });
}

describe("/worker/assignments/:assignmentId action：给 Requester 评分（#587）", () => {
  it.each(["requester-1", "operator-1"] as const)(
    "%s POST intent=rate：403（命令门面只对 worker 开放）",
    async (userId) => {
      const { action, commitLogin } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), userId);

      const caught = await catchThrown(() =>
        action(
          assignmentActionArgs("a-1", rateForm("4"), { Cookie: cookie }),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    },
  );

  it("accepted 提交 score=4：302 回详情，评分落一行、记到该 Job 的 Requester 名下", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(accepted.id, rateForm("4"), { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `/worker/assignments/${accepted.id}`,
    );
    // count=1 且 average=4：恰好一行、分数 4；记在 requester-1 名下说明
    // 评的是 worker 方（Requester 方评会记到 worker-1 名下）。
    expect(await requesterRatingSummary()).toEqual({ average: 4, count: 1 });
    // 评分不动单子状态。
    expect(await assignmentStatus(accepted.id)).toBe("accepted");
  });

  it("Dispute 结案后提交 score=4：302 回详情，评分记到该 Job 的 Requester 名下，单子仍停在 disputed", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    // 结案造数照「Dispute 经财务确认结案后」的 loader 用例：disputes
    // 单例与 marketplace 共用同一个 store（worker-routes.ts），operator-1
    // 是 finance。夹具若漏接这个 store，rateAssignment 读不到结案记录，
    // 这里会 409——本用例守住夹具与生产的同构接线（#587）。
    const { getServerDisputes } = await import("../core/marketplace.server");
    const disputes = getServerDisputes();
    await disputes.submitMoneyVerdict("operator-2", disputed.id, {
      kind: "payWorker",
    });
    await disputes.confirmVerdict("operator-1", disputed.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(disputed.id, rateForm("4"), { Cookie: cookie }),
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `/worker/assignments/${disputed.id}`,
    );
    // 断言写法照上面 accepted 的用例：恰好一行、分数 4、记在
    // requester-1 名下。
    expect(await requesterRatingSummary()).toEqual({ average: 4, count: 1 });
    // #426：结案不改 Assignment 状态（一直停在 disputed），评分也不动。
    expect(await assignmentStatus(disputed.id)).toBe("disputed");
  });

  it.each(["grabbed", "checkedIn", "evidenceSubmitted"] as const)(
    "%s 提交评分：409（conflict），不写库",
    async (status) => {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      let assignment: Assignment;
      switch (status) {
        case "grabbed":
          ({ assignment } = await seedGrabbedAssignment());
          break;
        case "checkedIn":
          assignment = await seedCheckedInAssignment(marketplace);
          break;
        case "evidenceSubmitted":
          assignment = await seedEvidenceSubmittedAssignment(marketplace);
          break;
      }
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await action(
        assignmentActionArgs(assignment.id, rateForm("4"), { Cookie: cookie }),
      )) as { data: { conflict: boolean }; init: ResponseInit };

      expect(result.init.status).toBe(409);
      expect(result.data.conflict).toBe(true);
      expect(await requesterRatingSummary()).toEqual({ average: null, count: 0 });
    },
  );

  it("同一 Assignment 第二次评分：409，评分不重复落库", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const first = await action(
      assignmentActionArgs(accepted.id, rateForm("4"), { Cookie: cookie }),
    );
    expect((first as Response).status).toBe(302);

    const second = (await action(
      assignmentActionArgs(accepted.id, rateForm("5"), { Cookie: cookie }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(second.init.status).toBe(409);
    expect(second.data.conflict).toBe(true);
    // 仍是第一次那一行（分数 4），第二次没写进去。
    expect(await requesterRatingSummary()).toEqual({ average: 4, count: 1 });
  });

  it("并发撞唯一约束（saveRating 抛 RatingAlreadyExistsError）：409 且 intent 为 rate（#849）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // Core 会把仓库的 RatingAlreadyExistsError 换成 alreadyRated 的
    // RatingRejectedError，路由再映射 409：mock 仓库抛错，测整条链路
    //（形状与 requester.jobs.$jobId.tsx 的 rate 409 一致）。
    vi.spyOn(workerRouteState.repo!, "saveRating").mockRejectedValueOnce(
      new RatingAlreadyExistsError(),
    );

    const result = (await action(
      assignmentActionArgs(accepted.id, rateForm("4"), { Cookie: cookie }),
    )) as unknown as {
      data: { conflict: boolean; intent: string };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ conflict: true, intent: "rate" });
    expect(await requesterRatingSummary()).toEqual({ average: null, count: 0 });
  });

  it("别的 Worker 提交（页面与 .data 请求）：合法分数与非法分数都 404，不写库", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    for (const score of ["4", "abc"]) {
      // 分数校验在归属检查之后：别的 Worker 连非法分数也是 404
      // （与看不到这张 Assignment 一致），不是 400。
      for (const suffix of ["", ".data"]) {
        const caught = await catchThrown(() =>
          action(
            assignmentActionArgs(accepted.id, rateForm(score), {
              Cookie: cookie,
            }, suffix),
          ),
        );

        expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      }
    }
    expect(await requesterRatingSummary()).toEqual({ average: null, count: 0 });
  });

  it.each([
    ...controlChars,
    ...slashBackslash,
    ...protocolAndAt,
    ...nonAsciiLookalikes,
    ...emptyAndLong,
    ...fullWidthDigits,
    ...invisibleAndBidi,
  ])("非法分数（$label）：400，不写库", async ({ value }) => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(accepted.id, rateForm(value), { Cookie: cookie }),
    )) as { data: { fieldErrors: { score: string } }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.score).toBe("invalid");
    expect(await requesterRatingSummary()).toEqual({ average: null, count: 0 });
  });

  it.each(["0", "6", "3.5", " 3", "+3", "3e0", "0x3"] as const)(
    "越界 / 数字近形分数 %s：400，不写库（Number() 会放行的也要挡）",
    async (score) => {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const accepted = await seedAcceptedAssignment(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await action(
        assignmentActionArgs(accepted.id, rateForm(score), { Cookie: cookie }),
      )) as { data: { fieldErrors: { score: string } }; init: ResponseInit };

      expect(result.init.status).toBe(400);
      expect(result.data.fieldErrors.score).toBe("invalid");
      expect(await requesterRatingSummary()).toEqual({ average: null, count: 0 });
    },
  );

  it.each([
    ["缺 score 字段", (fd: FormData) => fd],
    [
      "重复 score 字段",
      (fd: FormData) => {
        // 先放一个合法值再追加第二个：getAll 拿到两个，必须拒。
        fd.append("score", "4");
        fd.append("score", "3");
        return fd;
      },
    ],
    [
      "score 是 File",
      (fd: FormData) => {
        fd.append(
          "score",
          new File([new Uint8Array([1])], "score.bin", {
            type: "application/octet-stream",
          }),
        );
        return fd;
      },
    ],
  ] as const)("非字符串形态（%s）：400，不写库", async (_, tamper) => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(accepted.id, tamper(rateForm()), { Cookie: cookie }),
    )) as { data: { fieldErrors: { score: string } }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.score).toBe("invalid");
    expect(await requesterRatingSummary()).toEqual({ average: null, count: 0 });
  });

  it("对不存在的 Assignment 提交评分：404，不写库", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      action(
        assignmentActionArgs("assignment-does-not-exist", rateForm("4"), {
          Cookie: cookie,
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await requesterRatingSummary()).toEqual({ average: null, count: 0 });
  });
});

describe("/worker/assignments/:assignmentId loader：待批准 Variation（#399）", () => {
  it("checkedIn 没有待批准：pendingVariation 为 null", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedCheckedInAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as { pendingVariation: unknown };

    expect(result.pendingVariation).toBeNull();
  });

  it("提出后：pendingVariation 带 formatNzd 的金额与说明原文", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "zh-CN" },
      noteEn: "Tap replacement",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as {
      pendingVariation: {
        amount: string;
        note: string;
        noteLang: string;
        noteEn?: string;
        translatedNote?: string;
      };
    };

    // 金额在服务端格式化；说明按原文下发（用户内容保存原文，#5），
    // 原文不是英文时一并下发英文版本与原文语言（#809 拆 3/3）。en
    // 阅读者不翻原文：译文基本等于 noteEn，展开后英文会出现两遍。
    expect(result.pendingVariation).toEqual({
      amount: "NZ$50.00",
      note: "Tap replacement",
      noteLang: "zh-CN",
      noteEn: "Tap replacement",
    });
    expect(result.pendingVariation!.translatedNote).toBeUndefined();
  });

  it("提出后（带 noteEn）：zh-CN 阅读者与原文同语言，translatedNote 为空（#809 拆 3/3）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "需要更换水龙头", lang: "zh-CN" },
      noteEn: "Tap replacement needed",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}` }),
    )) as {
      pendingVariation: { noteEn?: string; translatedNote?: string };
    };

    // 原文就是阅读者语言：同语言不调翻译，译文自然为空。
    expect(result.pendingVariation!.noteEn).toBe("Tap replacement needed");
    expect(result.pendingVariation!.translatedNote).toBeUndefined();
  });

  it("提出后（原文英文、无 noteEn）：按阅读者语言附译文，不下发 noteEn（#809 拆 3/3）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement needed", lang: "en" },
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}` }),
    )) as {
      pendingVariation: {
        amount: string;
        note: string;
        noteLang: string;
        noteEn?: string;
        translatedNote?: string;
      };
    };

    // 没有 noteEn 的 Variation（原文英文 / 旧数据）照旧：原文加按
    // 阅读者语言的译文，没有英文版本键。
    expect(result.pendingVariation).toEqual({
      amount: "NZ$50.00",
      note: "Tap replacement needed",
      noteLang: "en",
      translatedNote: "[zh-CN] Tap replacement needed",
    });
    expect(result.pendingVariation!.noteEn).toBeUndefined();
  });

  it("Job 被 Requester 取消后（Assignment withdrawn、Variation 仍 pending）：pendingVariation 为 null（#632 review）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedCheckedInAssignment(marketplace);
    const proposed = await marketplace.proposeVariation(
      "worker-1",
      checkedIn.id,
      {
        amount: 5000,
        note: { text: "Tap replacement", lang: "zh-CN" },
        noteEn: "Tap replacement",
      },
    );
    // Check-in 后取消（#632）只把 Assignment 转 withdrawn、不动 variations：
    // 直接造出取消后的状态
    const withdrawn = await workerRouteState.repo!.transitionAssignment(
      { ...proposed, status: "withdrawn" },
      preconditionOf("checkedIn", proposed),
    );
    expect(withdrawn?.variations.at(-1)?.status).toBe("pending");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as { status: string; pendingVariation: unknown };

    // 已失效的 Variation 不再显示「等待 Requester 批准」卡片
    expect(result.status).toBe("withdrawn");
    expect(result.pendingVariation).toBeNull();
  });
});

describe("/worker/assignments/:assignmentId loader：被拒 Variation 与退出的 Call-out Fee（#403 拆 2/2）", () => {
  beforeEach(() => {
    // loader 的 latestVariationCountsAsRejected 用 new Date()、Core 用
    // FakeClock：两边钉在同一起点（超时用例里再一起推进，写法同免责
    // 退出 describe）。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("最后一条被拒：rejectedVariation 为 true；签到不带定位且早于时间窗 → Call-out Fee 为 0，withdrawCallOutFee 为 null", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.rejectVariation("requester-1", checkedIn.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as { rejectedVariation: boolean; withdrawCallOutFee: string | null };

    expect(result.rejectedVariation).toBe(true);
    // seedSecuredCheckedInAssignment 的签到不带定位、早于时间窗，
    // callOutFeeFor 为 0 → 下发 null（页面显示「不支付」）。
    expect(result.withdrawCallOutFee).toBeNull();
  });

  it("签到带定位且在时间窗内：withdrawCallOutFee 是 formatNzd 的金额（快照 callOutFee NZ$40.00）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace, {
      checkInInWindowWithLocation: true,
    });
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.rejectVariation("requester-1", checkedIn.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as { withdrawCallOutFee: string | null };

    // general-repair 快照的 callOutFee 是 4000 分、Job 价格 12000 分，
    // 取小后 4000 分；金额在服务端格式化成 en 的 NZ$40.00。
    expect(result.withdrawCallOutFee).toBe("NZ$40.00");
  });

  it("最后一条 pending 未超时：rejectedVariation 为 false、withdrawCallOutFee 为 null", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as { rejectedVariation: boolean; withdrawCallOutFee: string | null };

    expect(result.rejectedVariation).toBe(false);
    expect(result.withdrawCallOutFee).toBeNull();
  });

  it("最后一条 pending 已超时（还没被调度推进）：rejectedVariation 为 true（超时视为拒绝）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    workerRouteState.clock!.advance(2 * 3600_000);
    vi.setSystemTime(workerRouteState.clock!.now());
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as { rejectedVariation: boolean; withdrawCallOutFee: string | null };

    expect(result.rejectedVariation).toBe(true);
    // 签到不带定位，Call-out Fee 仍为 0。
    expect(result.withdrawCallOutFee).toBeNull();
  });

  it("withdrawn 终态：rejectedVariation 为 false（退出按钮与完工表单都不再显示）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.rejectVariation("requester-1", checkedIn.id);
    await marketplace.withdrawAfterRejectedVariation("worker-1", checkedIn.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as {
      status: string;
      rejectedVariation: boolean;
      withdrawCallOutFee: string | null;
    };

    expect(result.status).toBe("withdrawn");
    expect(result.rejectedVariation).toBe(false);
    expect(result.withdrawCallOutFee).toBeNull();
  });
});

describe("/worker/assignments/:assignmentId loader：到期未付款的 Variation（#3763）", () => {
  beforeEach(() => {
    // loader 的最新一条 Variation 判定与 Core 用 FakeClock：两边钉在
    // 同一起点（写法同上面的被拒 Variation describe）。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 不经到期推进（要批准未付款、拨时钟、跑 advanceToNow，见
  // marketplace.test.ts 与 e2e/top-up-variation-scenario.spec.ts）：照
  // approve / reject 的落库形状把最后一条 pending 直接改成 expiredUnpaid
  //（存储层条件更新，前置同 proposeVariation 留下的快照；pending 标志
  // 一并清掉），只测 loader / action 对这个终态的处理。
  async function expireLastVariationUnpaid(assignmentId: string): Promise<void> {
    const current = await workerRouteState.repo!.getAssignment(assignmentId);
    expect(current).toBeDefined();
    const last = current!.variations[current!.variations.length - 1]!;
    expect(last.status).toBe("pending");
    const updated = await workerRouteState.repo!.transitionAssignment(
      {
        ...current!,
        variations: [
          ...current!.variations.slice(0, -1),
          { ...last, status: "expiredUnpaid" as const },
        ],
      },
      {
        status: current!.status,
        rejections: current!.rejections.length,
        variations: current!.variations.length,
        variationPending: true,
        disputed: false,
      },
    );
    expect(updated).toBeDefined();
  }

  it("最后一条 expiredUnpaid：expiredUnpaidVariation 与 rejectedVariation 都为 true（到期未付款同拒绝，免责退出自动出现），approvedVariation 为空、没有 Call-out Fee 时不预算", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await expireLastVariationUnpaid(checkedIn.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as {
      expiredUnpaidVariation: boolean;
      rejectedVariation: boolean;
      approvedVariation: unknown[];
      withdrawCallOutFee: string | null;
    };

    expect(result.expiredUnpaidVariation).toBe(true);
    // 到期未付款同拒绝（#3762）：rejectedVariation 为 true，工人详情的
    // 免责退出区块与 action 共用这个判定，按钮随之出现；这笔签到不在
    // Time Window 内、没有 Call-out Fee，所以不预算。
    expect(result.rejectedVariation).toBe(true);
    expect(result.approvedVariation).toEqual([]);
    expect(result.withdrawCallOutFee).toBeNull();
  });

  it("最后一条 rejected：expiredUnpaidVariation 为 false（被拒卡片照旧，新卡片不出现）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.rejectVariation("requester-1", checkedIn.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as { expiredUnpaidVariation: boolean; rejectedVariation: boolean };

    expect(result.expiredUnpaidVariation).toBe(false);
    expect(result.rejectedVariation).toBe(true);
  });
});

describe("/worker/assignments/:assignmentId loader：已批准 Variation（#1780）", () => {
  beforeEach(() => {
    // loader 的最新一条 Variation 判定与 Core 用 FakeClock：两边钉在
    // 同一起点（写法同上面的被拒 Variation describe）。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("最后一条已批准且 checkedIn：approvedVariation 带 formatNzd 的金额与说明", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.approveVariation("requester-1", checkedIn.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as {
      approvedVariation: Array<{
        amount: string;
        note: string;
        noteLang: string;
      }> | null;
    };

    // 金额在服务端格式化（组件不格式化金额），en 为 NZ$50.00；说明按
    // 原文下发（用户内容，#5）。
    expect(result.approvedVariation).toEqual([
      { amount: "NZ$50.00", note: "Tap replacement", noteLang: "en" },
    ]);
  });

  it("批准后又提了一条新的（最后一条 pending）：approvedVariation 为空（待批准卡接管）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.approveVariation("requester-1", checkedIn.id);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 2000,
      note: { text: "Also repaint the fence", lang: "en" },
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as { approvedVariation: unknown[] | null };

    expect(result.approvedVariation).toEqual([]);
  });

  it("最后一条被拒：approvedVariation 为空（被拒卡接管）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.rejectVariation("requester-1", checkedIn.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as { approvedVariation: unknown[] | null };

    expect(result.approvedVariation).toEqual([]);
  });

  it("不是 checkedIn（批准后已提交完工、待验收）：approvedVariation 为空（#3735 口径：验收后才保留卡片）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.approveVariation("requester-1", checkedIn.id);
    await marketplace.submitCompletionEvidence("worker-1", checkedIn.id, {
      photos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
      note: { text: "All done.", lang: "en" },
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as { status: string; approvedVariation: unknown[] | null };

    expect(result.status).toBe("evidenceSubmitted");
    expect(result.approvedVariation).toEqual([]);
  });
});

describe("/worker/assignments/:assignmentId loader：验收后保留已批准 Variation（#3735）", () => {
  /** 已批准一条 NZ$50 的 Variation 并推进到 accepted 的单。 */
  async function seedAcceptedWithApprovedVariation(
    marketplace: Marketplace,
  ): Promise<Assignment> {
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.approveVariation("requester-1", checkedIn.id);
    await marketplace.submitCompletionEvidence("worker-1", checkedIn.id, {
      photos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
      note: { text: "All done.", lang: "en" },
    });
    return marketplace.accept("requester-1", checkedIn.id);
  }

  it("accepted（已验收）：已批准的 Variation 保留为只读卡片，金额与说明都在", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedWithApprovedVariation(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as {
      status: string;
      approvedVariation: Array<{
        amount: string;
        note: string;
        noteLang: string;
        noteEn?: string;
      }>;
    };

    expect(result.status).toBe("accepted");
    expect(result.approvedVariation).toEqual([
      { amount: "NZ$50.00", note: "Tap replacement", noteLang: "en" },
    ]);
  });

  it("disputed（裁决经财务确认结案）：已批准的 Variation 同样保留", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.approveVariation("requester-1", checkedIn.id);
    await marketplace.submitCompletionEvidence("worker-1", checkedIn.id, {
      photos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
      note: { text: "All done.", lang: "en" },
    });
    await marketplace.reject("requester-1", checkedIn.id, {
      reason: { text: "Not clean.", lang: "en" },
      photos: [new Uint8Array([7, 7])],
    });
    const disputed = await marketplace.raiseDispute("worker-1", checkedIn.id);
    await verdictDispute(disputed.id, { confirm: true, kind: "payWorker" });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as {
      status: string;
      disputeView: { kind: string } | null;
      approvedVariation: Array<{ amount: string; note: string }>;
    };

    expect(result.status).toBe("disputed");
    // 造数核对：资金裁决已结案（disputeView 是 resolved），卡片仍保留。
    expect(result.disputeView?.kind).toBe("resolved");
    expect(result.approvedVariation).toEqual([
      { amount: "NZ$50.00", note: "Tap replacement", noteLang: "en" },
    ]);
  });

  it("accepted 有两条已批准的 Variation：按提出顺序全部列出", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.approveVariation("requester-1", checkedIn.id);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 2000,
      note: { text: "Also repaint the fence", lang: "en" },
    });
    await marketplace.approveVariation("requester-1", checkedIn.id);
    await marketplace.submitCompletionEvidence("worker-1", checkedIn.id, {
      photos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
      note: { text: "All done.", lang: "en" },
    });
    const accepted = await marketplace.accept("requester-1", checkedIn.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as { approvedVariation: Array<{ amount: string; note: string }> };

    expect(result.approvedVariation).toEqual([
      { amount: "NZ$50.00", note: "Tap replacement", noteLang: "en" },
      { amount: "NZ$20.00", note: "Also repaint the fence", noteLang: "en" },
    ]);
  });

  it("accepted 没有 Variation：approvedVariation 为空（不渲染卡片）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as { approvedVariation: unknown[] };

    expect(result.approvedVariation).toEqual([]);
  });

  it("非英文说明的已批准卡片：原文下发、带英文版本（noteEn）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "换水龙头", lang: "zh-CN" },
      // 非英文说明提出时必须带英文版本（#931 的 Core 规则）。
      noteEn: "Tap replacement",
    });
    await marketplace.approveVariation("requester-1", checkedIn.id);
    await marketplace.submitCompletionEvidence("worker-1", checkedIn.id, {
      photos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
      note: { text: "All done.", lang: "en" },
    });
    const accepted = await marketplace.accept("requester-1", checkedIn.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as {
      approvedVariation: Array<{
        note: string;
        noteLang: string;
        noteEn?: string;
      }>;
    };

    expect(result.approvedVariation).toHaveLength(1);
    expect(result.approvedVariation[0]!.note).toBe("换水龙头");
    expect(result.approvedVariation[0]!.noteLang).toBe("zh-CN");
    expect(result.approvedVariation[0]!.noteEn).toBeTypeOf("string");
  });
});

describe("/worker/assignments/:assignmentId loader：实得金额与 Earnings 同口径（#3735）", () => {
  /** 详情页实得金额卡的形状（金额都是 loader formatNzd 的串）。 */
  type EarnedView = {
    total: string;
    breakdown: Array<{ key: string; amount: string }>;
  } | null;
  /** 收入页按单行的形状（amount / breakdown 是 cents）。 */
  type FundsRow = {
    jobId: string;
    amount: number;
    breakdown: Record<(typeof BREAKDOWN_KEYS)[number], number>;
    status: string;
  };

  /** loadAssignment 之上再加载收入页 loader：同一份 repo、同一登录态。 */
  async function loadBoth() {
    const detail = await loadAssignment();
    const { loader: earningsLoader } = await import("./worker.earnings");
    return { ...detail, earningsLoader };
  }

  function earningsLoaderArgs(cookie: string): EarningsRoute.LoaderArgs {
    return {
      request: new Request("http://x/worker/earnings", {
        headers: { Cookie: cookie },
      }),
      params: {},
      context: {},
    } as EarningsRoute.LoaderArgs;
  }

  /** 跑收入页 loader，按 jobId 找该单的行（先断言恰有一行）。 */
  async function earningsRow(
    earningsLoader: (args: EarningsRoute.LoaderArgs) => Promise<unknown>,
    cookie: string,
    jobId: string,
  ): Promise<FundsRow> {
    const result = (await earningsLoader(earningsLoaderArgs(cookie))) as {
      assignmentFunds: FundsRow[];
    };
    const rows = result.assignmentFunds.filter((row) => row.jobId === jobId);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  /** 核心断言：详情页 earned 与收入页该行金额格式化后相等、分项逐项
   *  相等（顺序按 BREAKDOWN_KEYS，只比非 0 项）。 */
  function expectEarnedMatchesRow(earned: EarnedView, row: FundsRow): void {
    expect(earned).not.toBeNull();
    expect(earned!.total).toBe(formatNzd(row.amount, "en"));
    const expected = BREAKDOWN_KEYS.filter(
      (key) => row.breakdown[key] !== 0,
    ).map((key) => ({ key, amount: formatNzd(row.breakdown[key]!, "en") }));
    expect(earned!.breakdown).toEqual(expected);
  }

  it("普通验收：实得金额与 Earnings 行相等（Job price 分项）", async () => {
    const { loader, commitLogin, marketplace, earningsLoader } =
      await loadBoth();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const detail = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as { earned: EarnedView };
    const row = await earningsRow(earningsLoader, cookie, accepted.jobId);

    expect(row.status).toBe("payable");
    expectEarnedMatchesRow(detail.earned, row);
    // 造数核对：普通验收的分项只有 Job price（默认价 NZ$120.00）。
    expect(detail.earned!.breakdown).toEqual([
      { key: "jobPrice", amount: "NZ$120.00" },
    ]);
  });

  it("含已批准 Variation：合计含 Variation，分项列出 Job price 与 Variation", async () => {
    const { loader, commitLogin, marketplace, earningsLoader } =
      await loadBoth();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 2500,
      note: { text: "Extra weeding", lang: "en" },
    });
    await marketplace.approveVariation("requester-1", checkedIn.id);
    await marketplace.submitCompletionEvidence("worker-1", checkedIn.id, {
      photos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
      note: { text: "All done.", lang: "en" },
    });
    const accepted = await marketplace.accept("requester-1", checkedIn.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const detail = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as { earned: EarnedView };
    const row = await earningsRow(earningsLoader, cookie, accepted.jobId);

    expectEarnedMatchesRow(detail.earned, row);
    // E2 场景：合计 = 工单价格 NZ$120.00 + Variation NZ$25.00。
    expect(detail.earned!.total).toBe("NZ$145.00");
    expect(detail.earned!.breakdown).toEqual([
      { key: "jobPrice", amount: "NZ$120.00" },
      { key: "variation", amount: "NZ$25.00" },
    ]);
  });

  it("含返修费（质保改派给本人）：详情页与 Earnings 行同含 Repair fee 分项", async () => {
    const { loader, commitLogin, marketplace, earningsLoader } =
      await loadBoth();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    // 直接落一条 Guarantee 出资的返修费账（memo 写法照 app/core/
    // warranty-claim.ts confirmAssignedRepair，含 claimId 与原 Worker id；
    // 写法同 worker.earnings.test.ts 的 #3446 用例）。
    await workerRouteState.repo!.appendLedgerEntry({
      at: new Date("2027-01-12T09:00:00Z"),
      from: "GUARANTEE",
      to: "PAYABLE:worker-1",
      amount: 4000,
      jobId: accepted.jobId,
      memo:
        "Repair fee payout for warranty claim wc-secret-claim to worker worker-2",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const detail = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as { earned: EarnedView };
    const row = await earningsRow(earningsLoader, cookie, accepted.jobId);

    expectEarnedMatchesRow(detail.earned, row);
    // 合计 = Job price + 返修费，memo（claimId、别人的 Worker id）不下发。
    expect(detail.earned!.total).toBe("NZ$160.00");
    expect(detail.earned!.breakdown).toEqual([
      { key: "jobPrice", amount: "NZ$120.00" },
      { key: "repairFee", amount: "NZ$40.00" },
    ]);
    expect(JSON.stringify(detail)).not.toContain("wc-secret-claim");
    expect(JSON.stringify(detail)).not.toContain("worker-2");
  });

  it("Dispute 拆分（结案）：详情页与 Earnings 行同含 Dispute 裁决分项", async () => {
    const { loader, commitLogin, marketplace, earningsLoader } =
      await loadBoth();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    await verdictDispute(disputed.id, {
      confirm: true,
      kind: "split",
      workerBps: 6000,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const detail = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as { earned: EarnedView };
    const row = await earningsRow(earningsLoader, cookie, disputed.jobId);

    expectEarnedMatchesRow(detail.earned, row);
    // 造数核对：拆分基数 NZ$120.00 × 60% = NZ$72.00，分项只有裁决。
    expect(detail.earned!.total).toBe("NZ$72.00");
    expect(detail.earned!.breakdown).toEqual([
      { key: "dispute", amount: "NZ$72.00" },
    ]);
  });

  it("Call-out Fee（签到后被发单方取消）：详情页与 Earnings 行同含 Call-out 分项", async () => {
    const { loader, commitLogin, marketplace, earningsLoader } =
      await loadBoth();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace, {
      checkInInWindowWithLocation: true,
    });
    await marketplace.cancelJob("requester-1", checkedIn.jobId);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const detail = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as { earned: EarnedView };
    const row = await earningsRow(earningsLoader, cookie, checkedIn.jobId);

    expectEarnedMatchesRow(detail.earned, row);
    // 造数核对：账本实付 Call-out 4000 分（同 #3027 用例的口径）。
    expect(detail.earned!.total).toBe("NZ$40.00");
    expect(detail.earned!.breakdown).toEqual([
      { key: "callOutFee", amount: "NZ$40.00" },
    ]);
  });

  it("已锁定（checkedIn 已托管、未结算）：earned 为 null，不渲染卡片", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as { earned: EarnedView };

    expect(result.earned).toBeNull();
  });

  it("grabbed（还没签到）：earned 为 null", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { earned: EarnedView };

    expect(result.earned).toBeNull();
  });

  it("实得金额卡查库次数固定：listLedgerEntriesForJob 恰 1 次、不整表读", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const repo = workerRouteState.repo!;
    const forJobSpy = vi.spyOn(repo, "listLedgerEntriesForJob");
    const counted = countingProxy(repo);
    workerRouteState.repo = counted.proxy;
    counted.reset();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as { earned: { total: string } | null };

    expect(result.earned).not.toBeNull();
    expect(counted.calls.listLedgerEntries).toBeUndefined();
    expect(forJobSpy).toHaveBeenCalledTimes(1);
    expect(forJobSpy.mock.calls[0]![0]).toBe(accepted.jobId);
  });
});

describe("/worker/assignments/:assignmentId loader：自己的评分（#589）", () => {
  it("accepted 未评分：myRating 为 null；经 action 提交 4 后为 4", async () => {
    const { loader, action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const before = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as { myRating: number | null };
    expect(before.myRating).toBeNull();

    const result = await action(
      assignmentActionArgs(accepted.id, rateForm("4"), { Cookie: cookie }),
    );
    expect((result as Response).status).toBe(302);

    const after = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as { myRating: number | null };
    expect(after.myRating).toBe(4);
  });

  it("Dispute 经财务确认结案后未评分：canRate 为 true、myRating 为 null（#849）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    await verdictDispute(disputed.id, { confirm: true });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as { canRate: boolean; myRating: number | null };

    expect(result.canRate).toBe(true);
    expect(result.myRating).toBeNull();
  });

  it("Dispute 已结案已评分：myRating 返回真实分数（#849）", async () => {
    const { loader, action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    await verdictDispute(disputed.id, { confirm: true });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const submitted = await action(
      assignmentActionArgs(disputed.id, rateForm("4"), { Cookie: cookie }),
    );
    expect((submitted as Response).status).toBe(302);

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as { canRate: boolean; myRating: number | null };

    expect(result.myRating).toBe(4);
  });

  it.each([
    ["Dispute 未结案（只提起）", false],
    ["只提交裁决、财务未确认", true],
  ] as const)("%s：canRate 为 false、myRating 为 null（#849）", async (_label, submitOnly) => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    if (submitOnly) {
      await verdictDispute(disputed.id, { confirm: false });
    }
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as { canRate: boolean; myRating: number | null };

    expect(result.canRate).toBe(false);
    expect(result.myRating).toBeNull();
  });

  it.each(["grabbed", "checkedIn"] as const)(
    "%s：myRating 为 null（不在可查分的状态查分）",
    async (seed) => {
      const { loader, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const assignment =
        seed === "grabbed"
          ? (await seedGrabbedAssignment()).assignment
          : await seedCheckedInAssignment(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await loader(
        assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
      )) as { myRating: number | null; canRate: boolean };

      expect(result.myRating).toBeNull();
      expect(result.canRate).toBe(false);
    },
  );

  it("已评分的 accepted：返回数据里与评分有关的键只有 myRating 和 canRate，整个 JSON 不含 raterId / rateeId", async () => {
    const { loader, action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    await action(
      assignmentActionArgs(accepted.id, rateForm("4"), { Cookie: cookie }),
    );

    const result = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as Record<string, unknown>;

    // 评分相关的键只有 myRating 和 canRate（#588 验收：不下发 Rating
    // 对象、raterId、rateeId；#849 的 canRate 是布尔，不带 Dispute 细节）。
    expect(Object.keys(result).filter((key) => /rat/i.test(key))).toEqual([
      "myRating",
      "canRate",
    ]);
    expect(JSON.stringify(result)).not.toContain("raterId");
    expect(JSON.stringify(result)).not.toContain("rateeId");
  });

  it("别的 Worker：页面和 .data 都是 404（已评分的单不下发分数）", async () => {
    const { loader, action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const accepted = await seedAcceptedAssignment(marketplace);
    const workerCookie = await commitLogin(new Request("http://x/"), "worker-1");
    await action(
      assignmentActionArgs(accepted.id, rateForm("4"), { Cookie: workerCookie }),
    );
    const other = await commitLogin(new Request("http://x/"), "worker-2");

    for (const suffix of ["", ".data"]) {
      const args = {
        request: new Request(
          `http://x/worker/assignments/${accepted.id}${suffix}`,
          { headers: { Cookie: other } },
        ),
        params: { assignmentId: accepted.id },
        context: {},
      } as Route.LoaderArgs;

      const caught = await catchThrown(() => loader(args));

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      expect(JSON.stringify(caught)).not.toContain("myRating");
    }
  });
});

/**
 * 渲染页面组件：loaderData 用最小形状（页面组件只读这几个字段，加了
 * 字段要同步补，#399 的 pendingVariation、#589 的 myRating 即如此——
 * myRating 缺省补 null，组件不会读到 undefined）；actionData 注入
 * 400 的 fieldErrors 锁住错误文案渲染路径（写法源自
 * app/root.render.test.tsx）。供照片证据被拒（#404）、Variation（#399）
 * 与评分表单（#589）三个 describe 共用。
 */
function renderPage(
  Page: ComponentType,
  hydration: {
    status: string;
    lang: "en" | "zh-CN";
    /** #807 内容翻译：标题原文 / 译文与完工说明证据块（默认 title 是
     * "Garden tidy-up"、evidence 为 null，与改动前的形状一致）。 */
    title?: string;
    translatedTitle?: string;
    evidence?: {
      photos: Array<{ src: string; capturedAt?: string }>;
      note: string;
      translatedNote?: string;
      location?: unknown;
    } | null;
    /** #1173 最近一次打回：被打回过时下发（null 不渲染卡片）。 */
    lastRejection?: {
      reason: string;
      reasonLang: string;
      translatedReason?: string;
      photos: Array<{ src: string }>;
    } | null;
    myRating?: number | null;
    /** #849 评分卡开关：accepted 由 loader 下发 true，disputed 只有
     * Dispute 已结案才是 true；缺省 false（不可评状态不渲染评分卡）。 */
    canRate?: boolean;
    /** #1213 发起 Dispute 表单开关：rejected 且无 disputedAt 时下发
     * true；缺省 false（不渲染表单）。 */
    canRaiseDispute?: boolean;
    /** #1214 裁决状态卡：进过 Dispute（disputedAt 有值）时下发，金额
     * 已在服务端格式化成串；缺省 null（不渲染裁决卡）。 */
    disputeView?:
      | { kind: "awaiting" }
      | { kind: "rework" }
      | { kind: "resolved"; verdict: string; workerAmount: string }
      | null;
    /** #1330 Worker 自己写的 Dispute 说明：记录带本人写的说明时下发
     *（原文 + 可选译文）；缺省 null（裁决卡里不显示这一块）。 */
    disputeStatement?: { text: string; translated?: string } | null;
    /** #809 拆 3/3：noteEn 是英文版本（原文非英文时才有），
     * translatedNote 是原文按阅读者语言的译文（展开区用）。 */
    pendingVariation?: {
      amount: string;
      note: string;
      noteLang?: string;
      noteEn?: string;
      translatedNote?: string;
    } | null;
    rejectedVariation?: boolean;
    /** #3763 最后一条 Variation 到期未付款：缺省 false（不渲染新卡片）。 */
    expiredUnpaidVariation?: boolean;
    /** #1780、#3735 已批准的 Variation 只读卡片（checkedIn 最后一条；
     * accepted / disputed 全部已批准的）：缺省 []（不渲染卡片）。 */
    approvedVariation?: Array<{
      amount: string;
      note: string;
      noteLang: string;
      noteEn?: string;
    }> | null;
    /** #3735 实得金额卡：合计与分项金额都是 loader formatNzd 的串；
     * 缺省 null（不渲染卡片）。 */
    earned?: {
      total: string;
      breakdown: Array<{ key: string; amount: string }>;
    } | null;
    withdrawCallOutFee?: string | null;
    abandonSeverity?: "light" | "heavy" | "afterStart" | null;
    address?: {
      street: string | null;
      suburb: string | null;
      city: string | null;
      postcode: string | null;
    };
    isDelivery?: boolean;
    pickupReference?: string | null;
    dropoff?: {
      street: string | null;
      suburb: string | null;
      city: string | null;
      postcode: string | null;
    };
    cargoSize?: string | null;
    cargoWeightKg?: number | null;
    pickedUpAt?: string | null;
    /** #1522 在地图中打开：有详细地址时 loader 下发 Google Maps 链接；
     *  缺省 null（不渲染链接）。 */
    pickupMapUrl?: string | null;
    dropoffMapUrl?: string | null;
    beforePhotos?: Array<{ src: string; location?: unknown; capturedAt?: string }>;
    /** #1528 聊天入口的 href 用 loader 下发的 assignmentId 拼：用例传
     * 一个和路由参数（a-1）不同的值，组件改去读 useParams 就会变红。 */
    assignmentId?: string;
    /** #2685 聊天入口文案：No-show / Job 取消后是「查看聊天记录」；
     * 缺省 false（「聊天」，旧用例不变）。 */
    chatHistoryOnly?: boolean;
    /** #3027 被发单方取消：徽章换「发单方已取消」的开关与徽章下
     *  Call-out 行的金额（loader formatNzd 好的串）；缺省 false / null
     *  （旧用例徽章照旧 Withdrawn、不渲染 Call-out 行）。 */
    cancelledByRequester?: boolean;
    cancelledCallOutFee?: string | null;
    /** #3130 免责退出且 Job 已取消：徽章换「已免责退出 · 工单已取消」
     *  的开关；缺省 false（旧用例徽章照旧）。与 cancelledByRequester
     *  互斥，共用同一行 Call-out。 */
    withdrewPenaltyFree?: boolean;
    /** #1569 返修区块：这个 Assignment 的 Warranty Claim 列表（loader
     *  的形状）；缺省 []，旧用例不渲染返修区块。 */
    warrantyClaims?: WarrantyClaimView[];
    /** #1619 签到开放判定：缺省 true（已开放，旧用例按钮可用、无提示）。 */
    canCheckIn?: boolean;
    /** #2550 No-show 状态卡：判定时刻串与扣分；缺省 null（不渲染）。 */
    noShowAtText?: string | null;
    noShowDeduction?: number | null;
    /** #2622 No-show 申诉状态：缺省 "none"（渲染申诉表单；旧用例传
     *  noShowAtText 时会多出表单，不受影响）。 */
    noShowAppeal?: "none" | "pending" | "resolved";
    /** #2671 申诉期已过：none 时不渲染表单，改渲染「申诉期已过」说明行。 */
    appealWindowClosed?: boolean;
    /** #2677 验收 No-show 撤销：扣分行换成撤销说明（loader 同时把
     *  noShowDeduction 置 null；缺省 false，旧用例照旧显示 −40）。 */
    noShowOverturned?: boolean;
    /** #2729 时间线节点（loader 算好的 TimelineData）；缺省 []，旧用例
     *  不渲染节点。 */
    timeline?: TimelineData;
    /** #1619 可签到时间文本（loader 下发的展示串）；缺省 "8:00 am"。 */
    checkInOpensAtText?: string;
    /** #2816 迟到提示的截止时刻串；缺省 null（不渲染迟到提示）。 */
    lateCheckInDeadlineText?: string | null;
    /** #3063 重新放出的单：签到提示不带「迟到」、只报截止时刻；缺省
     *  false（旧用例照旧显示迟到文案）。 */
    reopened?: boolean;
    /** #1903 提交前定位核对的对比点：loader 只在 Worker 看得到完整地址
     *  且 Job 存了精确坐标时下发；缺省 null（旧用例不核对）。 */
    checkInTarget?: { lat: number; lng: number } | null;
    evidenceTarget?: { lat: number; lng: number } | null;
    /** #2419 完工最少照片数（loader 按 Category 快照下发）；缺省
     *  DEFAULT_MIN_PHOTOS（旧 Job 无快照的回落值）。 */
    minPhotos?: number;
    actionData?: unknown;
  },
): string {
  const Stub = createRoutesStub([
    {
      id: "page",
      path: "/worker/assignments/:assignmentId",
      Component: Page,
    },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: ["/worker/assignments/a-1"],
      hydrationData: {
        loaderData: {
          page: {
            lang: hydration.lang,
            title: hydration.title ?? "Garden tidy-up",
            translatedTitle: hydration.translatedTitle,
            status: hydration.status,
            timeline: hydration.timeline ?? [],
            timeWindowText: "12 Jan 2027, 9:00 am – 11:00 am",
            warrantyEndDate: null,
            myRating: hydration.myRating ?? null,
            canRate: hydration.canRate ?? false,
            beforePhotos: hydration.beforePhotos ?? [],
            evidence: hydration.evidence ?? null,
            lastRejection: hydration.lastRejection ?? null,
            pendingVariation: hydration.pendingVariation ?? null,
            rejectedVariation: hydration.rejectedVariation ?? false,
            expiredUnpaidVariation: hydration.expiredUnpaidVariation ?? false,
            approvedVariation: hydration.approvedVariation ?? [],
            withdrawCallOutFee: hydration.withdrawCallOutFee ?? null,
            abandonSeverity: hydration.abandonSeverity ?? null,
            address:
              hydration.address ??
              { street: null, suburb: null, city: null, postcode: null },
            isDelivery: hydration.isDelivery ?? false,
            pickupReference: hydration.pickupReference ?? null,
            dropoff:
              hydration.dropoff ??
              { street: null, suburb: null, city: null, postcode: null },
            cargoSize: hydration.cargoSize ?? null,
            cargoWeightKg: hydration.cargoWeightKg ?? null,
            pickedUpAt: hydration.pickedUpAt ?? null,
            // #1522 地图链接（缺省 null，旧用例不渲染链接）。
            pickupMapUrl: hydration.pickupMapUrl ?? null,
            dropoffMapUrl: hydration.dropoffMapUrl ?? null,
            // #1213 发起 Dispute 的表单开关（rejected 且无 disputedAt 时
            // loader 下发 true；缺省 false，旧用例不渲染新表单）。
            canRaiseDispute: hydration.canRaiseDispute ?? false,
            // #1214 裁决状态卡（进过 Dispute 才下发；缺省 null，旧用例
            // 不渲染裁决卡）。
            disputeView: hydration.disputeView ?? null,
            // #1330 裁决卡里的 Dispute 说明（本人写过才下发；缺省 null）。
            disputeStatement: hydration.disputeStatement ?? null,
            // #1528 聊天入口的 href 用的 Assignment id（缺省同路由参数）。
            assignmentId: hydration.assignmentId ?? "a-1",
            // #2685 聊天入口文案开关（缺省 false：旧用例仍是「聊天」）。
            chatHistoryOnly: hydration.chatHistoryOnly ?? false,
            // #3027 被发单方取消（缺省 false / null：旧用例徽章照旧
            // Withdrawn、不渲染 Call-out 行）。
            cancelledByRequester: hydration.cancelledByRequester ?? false,
            // #3130 免责退出且 Job 已取消（缺省 false：旧用例徽章照旧）。
            withdrewPenaltyFree: hydration.withdrewPenaltyFree ?? false,
            cancelledCallOutFee: hydration.cancelledCallOutFee ?? null,
            // #3735 实得金额卡（缺省 null：旧用例不渲染）。
            earned: hydration.earned ?? null,
            // #1569 返修区块（已验收才查 Claim；缺省空列表，不渲染区块）。
            warrantyClaims: hydration.warrantyClaims ?? [],
            // #1619 签到开放判定（缺省已开放，旧用例按钮可用、无提示）。
            canCheckIn: hydration.canCheckIn ?? true,
            checkInOpensAtText: hydration.checkInOpensAtText ?? "8:00 am",
            // #2816 迟到提示（缺省 null，旧用例不渲染）。
            lateCheckInDeadlineText: hydration.lateCheckInDeadlineText ?? null,
            // #3063 重新放出的单（缺省 false，旧用例照旧迟到文案）。
            reopened: hydration.reopened ?? false,
            // #2550 No-show 状态卡（缺省 null，旧用例不渲染）。
            noShowAtText: hydration.noShowAtText ?? null,
            noShowDeduction: hydration.noShowDeduction ?? null,
            // #2622 No-show 申诉状态（缺省 none：渲染申诉表单）。
            noShowAppeal: hydration.noShowAppeal ?? "none",
            // #2671 申诉期已过（缺省 false：表单照旧渲染）。
            appealWindowClosed: hydration.appealWindowClosed ?? false,
            // #2677 验收 No-show 撤销说明（缺省 false：照旧显示 −40）。
            noShowOverturned: hydration.noShowOverturned ?? false,
            // #1903 提交前定位核对的对比点（缺省 null，旧用例不核对）。
            checkInTarget: hydration.checkInTarget ?? null,
            evidenceTarget: hydration.evidenceTarget ?? null,
            // #2419 完工最少照片数（缺省 DEFAULT_MIN_PHOTOS）。
            minPhotos: hydration.minPhotos ?? DEFAULT_MIN_PHOTOS,
          },
        },
        actionData: { page: hydration.actionData },
      },
    }),
  );
}

// 徽章文字 = 状态徽章 span 里 </svg> 之后、</span> 之前的文本。
const BADGE_TEXT =
  /<span class="[^"]*\brounded-full\b[^"]*">[\s\S]*?<\/svg>([^<]*)<\/span>/g;

/** h1 里状态徽章的文字，每个徽章一项（#1259）：StatusBadge 是带
 *  rounded-full 的 span，文字紧跟在图标的 </svg> 之后
 *  （app/ui/status-badge.tsx）。只看 h1，页面上别的徽章不算。 */
function h1BadgeTexts(html: string): string[] {
  const h1 = /<h1\b[\s\S]*?<\/h1>/.exec(html)?.[0] ?? "";
  return [...h1.matchAll(BADGE_TEXT)].map((match) => match[1]);
}

/** h1 里状态徽章的整段标记（#2769 按图标断言用：withdrawn 与
 *  disputeResolved 色调相同，只有 svg 图标不同）。 */
function h1Badges(html: string): string[] {
  const h1 = /<h1\b[\s\S]*?<\/h1>/.exec(html)?.[0] ?? "";
  return [...h1.matchAll(BADGE_TEXT)].map((match) => match[0]);
}

/** 文字等于 text 的 <p> 整段标记（#1619 的签到提示按元素断言，不在整段
 *  HTML 里 toContain；可访问名的算法与限制同 headingTagsByName）。 */
function paragraphTagsByText(html: string, text: string): string[] {
  const tags: string[] = [];
  for (const match of html.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/g)) {
    if (match[2]!.replace(/<[^>]+>/g, "").trim() === text) {
      tags.push(match[0]);
    }
  }
  return tags;
}

/** Timeline（页面唯一的 <ol>）各节点的标签与时间文字（#2729 按元素断言
 *  节点顺序与时间，不在整段 HTML 里搜字）。每个 <li> 的第一个 <p> 是
 *  标签、第二个（可选）是时间（app/ui/timeline.tsx）。 */
function timelineNodes(html: string): Array<{ label: string; time?: string }> {
  const ol = /<ol\b[^>]*>([\s\S]*?)<\/ol>/.exec(html)?.[1] ?? "";
  return [...ol.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((li) => {
    const texts = [...li[1]!.matchAll(/<p\b[^>]*>([^<]*)<\/p>/g)].map(
      (m) => m[1]!,
    );
    return { label: texts[0] ?? "", time: texts[1] };
  });
}

describe("/worker/assignments/:assignmentId 页面：内容翻译（#807）", () => {
  it("标题有译文：PageHeader 显示译文，下方「Show original」展开是原标题，带机器翻译标记", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "en",
      title: "花园整理",
      translatedTitle: "Garden tidy-up",
    });

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("Machine translated");
    expect(html).toContain("Show original");
    expect(html).toContain("花园整理");
    // 原标题在 details 展开区（summary 之后）。
    expect(html.indexOf("Show original")).toBeLessThan(
      html.indexOf("花园整理"),
    );
  });

  it("标题「Show original」summary 带 min-h-11 与 py-3（≥ 44px 触控，#3563）", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "en",
      title: "花园整理",
      translatedTitle: "Garden tidy-up",
    });

    // 按元素解析：grabbed 页只有标题这一个「Show original」summary。
    const summaries = [
      ...html.matchAll(/<summary\b([^>]*)>([\s\S]*?)<\/summary>/g),
    ].map((m) => ({
      classTokens:
        /class="([^"]*)"/.exec(m[1]!)?.[1]!.split(/\s+/) ?? [],
      text: m[2]!,
    }));
    const showOriginal = summaries.filter((s) => s.text === "Show original");
    expect(showOriginal).toHaveLength(1);
    expect(showOriginal[0]!.classTokens).toContain("min-h-11");
    expect(showOriginal[0]!.classTokens).toContain("py-3");
    expect(showOriginal[0]!.classTokens).not.toContain("list-none");
  });

  it("标题没有译文：显示原标题，无标记、无「Show original」展开区", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "en",
      title: "花园整理",
    });

    expect(html).toContain("花园整理");
    expect(html).not.toContain("Machine translated");
    expect(html).not.toContain("Show original");
  });

  it("标题译文是空串：按没有译文处理，不显示标记和展开区", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "en",
      title: "Garden tidy-up",
      translatedTitle: "",
    });

    // 标题位 `translatedTitle ?? title` 不回落空串是全站标题位的
    // 统一写法（worker.jobs / requester.jobs 同），不在本票范围。
    expect(html).not.toContain("Machine translated");
    expect(html).not.toContain("Show original");
  });

  it("zh-CN：标题有译文时标记与 summary 用中文字典文案", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "zh-CN",
      title: "Garden tidy-up",
      translatedTitle: "花园整理",
    });

    expect(html).toContain("花园整理");
    expect(html).toContain("机器翻译");
    expect(html).toContain("查看原文");
    // 文案来自中文字典，不是两套混着渲染。
    expect(html).not.toContain("Machine translated");
    expect(html).not.toContain("Show original");
  });

  it("完工说明有译文：显示译文与机器翻译标记，原文在「查看原文」里", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "evidenceSubmitted",
      lang: "en",
      evidence: {
        photos: [{ src: "/photos/evidence-1" }],
        note: "全部完成",
        translatedNote: "All done.",
      },
    });

    expect(html).toContain("All done.");
    expect(html).toContain("Machine translated");
    expect(html).toContain("Show original");
    expect(html).toContain("全部完成");
  });
});

/**
 * 页面把 fieldErrors.photo 渲染成照片字段下的就近错误（#404）：错误码
 * 本身已由 action 的单测锁住（真实 Core 会抛，上面那组用 reject
 * 注入），这里用 createRoutesStub 的 hydrationData 直接注入 actionData，
 * 只锁渲染路径，不依赖真跑 action（写法源自 app/root.render.test.tsx）。
 */
describe("/worker/assignments/:assignmentId 页面：照片证据被拒的字段错误文案", () => {

  it.each([
    // tooFew 出现在签到表单（#408）；完工张数已由 Core 检查（#405）。
    // #2419 起文案带本类别最少张数（缺省 minPhotos=2，{n} 已替换）。
    ["grabbed", "zh-CN", "tooFew", "照片张数不够，本类目至少需要 2 张，请补拍。"],
    // 拍摄时间两类出现在完工表单。
    [
      "checkedIn",
      "zh-CN",
      "capturedOutOfWindow",
      "照片的拍摄时间不在允许范围内，请重拍。",
    ],
    ["checkedIn", "zh-CN", "capturedAtMissing", "照片缺少拍摄时间，请重拍。"],
    // 英文文案各抽一条（字典键一致由 app/i18n/index.test.ts 保证）。
    [
      "grabbed",
      "en",
      "tooFew",
      "Not enough photos. This category requires at least 2 photos.",
    ],
    [
      "checkedIn",
      "en",
      "capturedOutOfWindow",
      "The photos were taken outside the allowed time",
    ],
    // #3254：魔数认不出（伪装 image/png 的文本）→ notImage，文案与
    // Credential 的 photoNotImage 一致（zh 抽签到表单，en 抽完工表单）。
    ["grabbed", "zh-CN", "notImage", "文件必须是 JPG、PNG、WebP 或 HEIC 图片。"],
    [
      "checkedIn",
      "en",
      "notImage",
      "The file must be a JPG, PNG, WebP or HEIC image.",
    ],
  ] as const)(
    "状态 %s、语言 %s、错误码 %s：照片字段下显示对应文案",
    async (status, lang, photoCode, message) => {
      const { Page } = await loadAssignment();
      const html = renderPage(Page, {
        status,
        lang,
        actionData: { fieldErrors: { photo: photoCode } },
      });

      // 文案出现在照片字段的就近错误里（Field 的 error <p>），控件带
      // aria-invalid。
      expect(html).toContain(message);
      expect(html).toContain("text-destructive");
      expect(html).toContain('aria-invalid="true"');
    },
  );
});

describe("/worker/assignments/:assignmentId 页面：完工最少照片数（#2419）", () => {
  it("checkedIn（en）：完工凭据区的照片控件旁显示本类别最少张数（快照 3 张）", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "checkedIn",
      lang: "en",
      minPhotos: 3,
    });

    // 提示按元素断言（Field 的 help <p>，#1101）：全页恰好一段。
    const hint = "This category requires at least 3 completion photos.";
    expect(paragraphTagsByText(html, hint)).toHaveLength(1);
    // 出现在完工照片控件（name="photos"）之后、同一表单里。
    expect(html.indexOf('name="photos"')).toBeGreaterThan(-1);
    expect(html.indexOf(hint)).toBeGreaterThan(html.indexOf('name="photos"'));
  });

  it("grabbed：签到表单不显示最少张数提示", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang: "en",
      minPhotos: 3,
    });

    expect(paragraphTagsByText(html, "This category requires")).toHaveLength(0);
  });

  it("checkedIn（zh-CN）：提示用中文字典文案，不出现英文（#2419）", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "checkedIn",
      lang: "zh-CN",
      minPhotos: 2,
    });

    expect(paragraphTagsByText(html, "本类目至少需要 2 张完工照片。")).toHaveLength(1);
    expect(html).not.toContain("This category requires");
  });

  it("checkedIn（zh-CN）tooFew 被拒：错误文案带快照张数 N=3，不是写死的默认值", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "checkedIn",
      lang: "zh-CN",
      minPhotos: 3,
      actionData: { fieldErrors: { photo: "tooFew" } },
    });

    // {n} 按 loader 下发的 minPhotos 替换：插值没接（或回落默认值）时
    // 这段找不到，断言变红。
    expect(
      paragraphTagsByText(html, "照片张数不够，本类目至少需要 3 张，请补拍。"),
    ).toHaveLength(1);
    expect(html).not.toContain("{n}");
  });
});

describe("/worker/assignments/:assignmentId 页面：Variation（#399）", () => {
  /** 加载路由模块后按 hydration 最小形状渲染（renderPage 共用）。 */
  async function renderVariationPage(
    hydration: Parameters<typeof renderPage>[1],
  ) {
    const { Page } = await loadAssignment();
    return renderPage(Page, hydration);
  }

  it("checkedIn 且无待批准：显示 Variation 表单（金额 + 说明），完工凭证表单仍在", async () => {
    const html = await renderVariationPage({ status: "checkedIn", lang: "zh-CN" });

    // Variation 表单：标题、金额 / 说明控件、隐藏 intent、提交按钮。
    expect(html).toContain("提出 Variation");
    expect(html).toContain('name="variationAmount"');
    expect(html).toContain('name="variationNote"');
    expect(html).toContain('value="proposeVariation"');
    expect(html).toContain("提交待批准");
    // 完工凭证表单不受影响（还没有待批准项）。
    expect(html).toContain('name="photos"');
  });

  it("checkedIn 有待批准：显示待批准金额与说明，Variation 表单与完工凭证表单都消失", async () => {
    const html = await renderVariationPage({
      status: "checkedIn",
      lang: "zh-CN",
      pendingVariation: { amount: "NZ$50.00", note: "需要额外更换水龙头" },
    });

    expect(html).toContain("Variation 待批准");
    expect(html).toContain("NZ$50.00");
    expect(html).toContain("需要额外更换水龙头");
    // 两张表单都不再显示（#399：待批准期间不能提交完工）。
    expect(html).not.toContain('name="variationAmount"');
    expect(html).not.toContain('name="photos"');
  });

  it("待批准（带 noteEn，en）：说明显示英文版本并标注以英文为准，原文收进「原文」展开区（#809 拆 3/3）", async () => {
    const html = await renderVariationPage({
      status: "checkedIn",
      lang: "en",
      pendingVariation: {
        amount: "NZ$50.00",
        note: "需要更换水龙头",
        noteLang: "zh-CN",
        noteEn: "Tap replacement needed",
      },
    });

    // 主文字是英文版本，紧跟「以英文版本为准」标注。
    expect(html).toContain("Tap replacement needed");
    expect(html).toContain("The English version is binding.");
    // 原文收进「原文」展开区（无译文时 TranslatedText 只渲染原文）。
    expect(html).toContain("Original");
    expect(html).toContain("需要更换水龙头");
    // en 阅读者不翻原文：没有译文标记，英文也不重复出现。
    expect(html).not.toContain("Machine translated");
    expect(html.match(/Tap replacement needed/g)).toHaveLength(1);
  });

  it("待批准（带 noteEn，zh-CN）：标注「以英文版本为准」，展开「原文」可见中文原文（#809 拆 3/3）", async () => {
    const html = await renderVariationPage({
      status: "checkedIn",
      lang: "zh-CN",
      pendingVariation: {
        amount: "NZ$50.00",
        note: "需要更换水龙头",
        noteLang: "zh-CN",
        noteEn: "Tap replacement needed",
      },
    });

    expect(html).toContain("Tap replacement needed");
    expect(html).toContain("以英文版本为准");
    // 原文（zh-CN）收进「原文」展开区；同语言没有译文标记。
    expect(html).toContain("需要更换水龙头");
    expect(html).not.toContain("机器翻译");
    expect(html.match(/需要更换水龙头/g)).toHaveLength(1);
  });

  it("待批准（无 noteEn）：说明用 TranslatedText 显示译文与原文，不显示「以英文版本为准」（#809 拆 3/3）", async () => {
    const html = await renderVariationPage({
      status: "checkedIn",
      lang: "zh-CN",
      pendingVariation: {
        amount: "NZ$50.00",
        note: "Tap replacement needed",
        noteLang: "en",
        translatedNote: "[zh-CN] Tap replacement needed",
      },
    });

    // 译文为主文字、标「机器翻译」，原文收进「查看原文」（#807 结构）。
    expect(html).toContain("[zh-CN] Tap replacement needed");
    expect(html).toContain("机器翻译");
    expect(html).toContain("查看原文");
    expect(html).toContain("Tap replacement needed");
    // 没有 noteEn 的 Variation 不显示英文为准标注。
    expect(html).not.toContain("以英文版本为准");
  });

  it("grabbed：不显示 Variation 表单（只有签到表单）", async () => {
    const html = await renderVariationPage({ status: "grabbed", lang: "zh-CN" });

    expect(html).not.toContain("提出 Variation");
    expect(html).not.toContain('name="variationAmount"');
    // 签到表单照常。
    expect(html).toContain('name="photo"');
  });

  it.each([
    ["variationAmount", "invalidPrice", "请输入有效的金额。"],
    ["variationAmount", "priceNotPositive", "金额必须大于 0。"],
    ["variationAmount", "priceTooHigh", "金额超出上限。"],
    // 累计超限（#644）：Core 的错误码也走同一渲染路径。
    ["variationAmount", "cumulativeCapExceeded", "改动太大，请让发单方另发一张工单。"],
    ["variationNote", "required", "请填写追加内容说明。"],
    ["variationNote", "invalidCharacters", "说明里有无法保存的字符。"],
    ["variationNote", "tooLong", "说明最多 1000 字。"],
    // 拿不到英文译文（#932）：路由拒绝提交时说明字段下的提示。
    [
      "variationNote",
      "englishUnavailable",
      "暂时无法生成英文版本，请稍后重试。",
    ],
  ] as const)(
    "字段错误 %s=%s：文案显示在 Variation 字段下（zh-CN）",
    async (field, code, message) => {
      const html = await renderVariationPage({
        status: "checkedIn",
        lang: "zh-CN",
        actionData: { fieldErrors: { [field]: code } },
      });

      expect(html).toContain(message);
      expect(html).toContain("text-destructive");
      expect(html).toContain('aria-invalid="true"');
      // 错误只出现一次：没有串到完工凭证 / 签到字段下（键不重叠）。
      expect(html.match(new RegExp(message, "g"))).toHaveLength(1);
    },
  );

  // 累计超限（#644）的英文文案各抽一条（键一致由 app/i18n/index.test.ts
  // 保证，写法同照片证据的 describe）。
  it("字段错误 variationAmount=cumulativeCapExceeded：金额字段下显示英文提示（#644）", async () => {
    const html = await renderVariationPage({
      status: "checkedIn",
      lang: "en",
      actionData: { fieldErrors: { variationAmount: "cumulativeCapExceeded" } },
    });

    expect(html).toContain(
      "This change is too big. Ask the Requester to post a new Job.",
    );
    expect(html).toContain("text-destructive");
    expect(html).toContain('aria-invalid="true"');
  });

  it("字段错误 variationNote=englishUnavailable：说明字段下显示英文提示（#932）", async () => {
    const html = await renderVariationPage({
      status: "checkedIn",
      lang: "en",
      actionData: { fieldErrors: { variationNote: "englishUnavailable" } },
    });

    expect(html).toContain(
      "The English version could not be created right now. Please try again later.",
    );
    expect(html).toContain("text-destructive");
    expect(html).toContain('aria-invalid="true"');
  });
});

describe("/worker/assignments/:assignmentId 页面：被拒 Variation 与免责退出（#403 拆 2/2）", () => {
  /** 加载路由模块后按 hydration 最小形状渲染（renderPage 共用）。 */
  async function renderRejectedPage(
    hydration: Parameters<typeof renderPage>[1],
  ) {
    const { Page } = await loadAssignment();
    return renderPage(Page, hydration);
  }

  it("checkedIn 最后一条被拒（Call-out Fee 为 0）：被拒提示、免责退出按钮与「不支付」、完工凭证表单、提出 Variation 表单都在", async () => {
    const html = await renderRejectedPage({
      status: "checkedIn",
      lang: "zh-CN",
      rejectedVariation: true,
      withdrawCallOutFee: null,
    });

    // 被拒卡片：标题、免责退出按钮、「不支付 Call-out Fee」。不再有
    // 直接提交的隐藏 intent（VAR-006 起走确认框，接线见下面的 describe）。
    expect(html).toContain("Variation 已被拒绝");
    expect(html).not.toContain('value="withdraw"');
    expect(html).toContain("免责退出");
    expect(html).toContain("本次退出不支付 Call-out Fee。");
    expect(html).not.toContain("本次退出可得的 Call-out Fee");
    // 被拒后仍可按原价继续做：完工凭证表单照常（#403 的 decided）。
    expect(html).toContain('name="photos"');
    // 被拒后仍显示提出 Variation 的表单（#403 的 decided）。
    expect(html).toContain("提出 Variation");
    expect(html).toContain('name="variationAmount"');
    // 不是超时路径：没有超时说明与「稍后刷新」。
    expect(html).not.toContain("超时视为拒绝");
    expect(html).not.toContain("稍后刷新");
  });

  it("Call-out Fee 非 0：按钮旁显示金额，不出现「不支付」那句", async () => {
    const html = await renderRejectedPage({
      status: "checkedIn",
      lang: "zh-CN",
      rejectedVariation: true,
      withdrawCallOutFee: "NZ$40.00",
    });

    expect(html).toContain("本次退出可得的 Call-out Fee：");
    expect(html).toContain("NZ$40.00");
    expect(html).not.toContain("本次退出不支付 Call-out Fee。");
  });

  it("checkedIn 最后一条 pending 已超时：显示被拒提示、超时说明与退出按钮，完工凭证表单照常显示（#812）；待批准卡片与提出表单不显示", async () => {
    const html = await renderRejectedPage({
      status: "checkedIn",
      lang: "zh-CN",
      rejectedVariation: true,
      pendingVariation: { amount: "NZ$50.00", note: "需要更换水龙头" },
      withdrawCallOutFee: null,
    });

    expect(html).toContain("Variation 已被拒绝");
    expect(html).toContain("超时视为拒绝");
    // 「稍后刷新」提示已删（#812）：Core 直接收下超时未推进的提交，
    // 表单照常显示、不再需要刷新。
    expect(html).not.toContain("稍后刷新");
    expect(html).toContain("免责退出");
    // 待批准卡片让位给被拒卡片；完工表单照常显示（提交走 302）。
    expect(html).not.toContain("Variation 待批准");
    expect(html).toContain('name="photos"');
    // 有待批准项（pendingVariation 非 null），提出表单同样隐藏。
    expect(html).not.toContain('name="variationAmount"');
  });

  it("withdrawn 终态：退出按钮与完工凭证表单都不出现，徽标是「已退出」（不写「免责」：withdrawn 也来自 Abandonment，#905 验收）", async () => {
    const html = await renderRejectedPage({
      status: "withdrawn",
      lang: "zh-CN",
    });

    expect(html).toContain("已退出");
    expect(html).not.toContain("已免责退出");
    expect(html).not.toContain('value="withdraw"');
    // 退出按钮不在（按钮渲染形如 >免责退出<）。
    expect(html).not.toContain(">免责退出<");
    expect(html).not.toContain('name="photos"');
    expect(html).not.toContain('name="variationAmount"');
    expect(html).not.toContain("Variation 已被拒绝");
  });

  it.each([
    { lang: "en" as const, withdrawn: "Withdrawn" },
    { lang: "zh-CN" as const, withdrawn: "已退出" },
  ])("No-show（有 noShowAt，$lang）：标题徽标是 No-show（同「我的任务」列表），不是「$withdrawn」；没有 noShowAt 的 withdrawn 仍是「$withdrawn」（#2663）", async ({ lang, withdrawn }) => {
    const noShow = await renderRejectedPage({
      status: "withdrawn",
      lang,
      noShowAtText: "12 Jan 2027, 9:30 am",
      noShowDeduction: 40,
    });
    expect(h1BadgeTexts(noShow)).toEqual(["No-show"]);

    const plain = await renderRejectedPage({ status: "withdrawn", lang });
    expect(h1BadgeTexts(plain)).toEqual([withdrawn]);
  });

  // 英文文案抽一条（键一致由 app/i18n/index.test.ts 保证）：e2e 主链路
  // 断言的就是这句「不支付 Call-out Fee」。
  it("Call-out Fee 为 0（en）：显示英文「不支付」那句", async () => {
    const html = await renderRejectedPage({
      status: "checkedIn",
      lang: "en",
      rejectedVariation: true,
      withdrawCallOutFee: null,
    });

    expect(html).toContain("Variation rejected");
    expect(html).toContain("No Call-out Fee is paid for withdrawing.");
    expect(html).toContain("Withdraw without penalty");
  });
});

describe("/worker/assignments/:assignmentId 页面：到期未付款的 Variation（#3763）", () => {
  /** 加载路由模块后按 hydration 最小形状渲染（写法同上面的被拒 describe）。 */
  async function renderExpiredUnpaidPage(
    hydration: Parameters<typeof renderPage>[1],
  ) {
    const { Page } = await loadAssignment();
    return renderPage(Page, hydration);
  }

  it("checkedIn 最后一条 expiredUnpaid（zh-CN）：显示「已过期（未付款）」标题与「不会付款，请勿继续」说明，各恰好一次；被拒标题与免责退出按钮不出现，完工与提出表单照常", async () => {
    const html = await renderExpiredUnpaidPage({
      status: "checkedIn",
      lang: "zh-CN",
      expiredUnpaidVariation: true,
    });

    // 标题、说明按元素断言且唯一（#1101：否定断言前先锚定目标存在）。
    expect(headingTagsByName(html, 3, "已过期（未付款）")).toHaveLength(1);
    expect(
      html.split("这部分追加工作不会付款，请勿继续。").length - 1,
    ).toBe(1);
    // 被拒卡片让位：标题与免责退出按钮都是 0。
    expect(headingTagsByName(html, 3, "Variation 已被拒绝")).toHaveLength(0);
    expect(buttonTagsByName(html, "免责退出")).toHaveLength(0);
    // 免责退出的 Call-out Fee 行同样不出现（rejectedVariation 为 false）。
    expect(html).not.toContain("Call-out Fee");
    // pendingVariation 为 null：完工凭证与提出 Variation 表单照常显示
    //（与 rejected 同口径，#3763 Watch out）。
    expect(inputTagsByName(html, "photos")).toHaveLength(1);
    expect(inputTagsByName(html, "variationAmount")).toHaveLength(1);
  });

  it("checkedIn 最后一条 expiredUnpaid（en）：显示 Expired (unpaid) 与 won't be paid，被拒标题与退出按钮不出现", async () => {
    const html = await renderExpiredUnpaidPage({
      status: "checkedIn",
      lang: "en",
      expiredUnpaidVariation: true,
    });

    expect(headingTagsByName(html, 3, "Expired (unpaid)")).toHaveLength(1);
    // 撇号在静态标记里被转义（&#x27;），先还原再比完整句子。
    expect(
      unescapeEntities(html).split(
        "This extra work won't be paid — please don't continue.",
      ).length - 1,
    ).toBe(1);
    expect(headingTagsByName(html, 3, "Variation rejected")).toHaveLength(0);
    expect(buttonTagsByName(html, "Withdraw without penalty")).toHaveLength(0);
  });

  it("最后一条 rejected：被拒卡片照旧（标题与免责退出按钮各一次），新卡片标题不出现", async () => {
    const html = await renderExpiredUnpaidPage({
      status: "checkedIn",
      lang: "zh-CN",
      rejectedVariation: true,
      withdrawCallOutFee: null,
    });

    expect(headingTagsByName(html, 3, "Variation 已被拒绝")).toHaveLength(1);
    expect(buttonTagsByName(html, "免责退出")).toHaveLength(1);
    expect(headingTagsByName(html, 3, "已过期（未付款）")).toHaveLength(0);
    expect(html).not.toContain("这部分追加工作不会付款，请勿继续。");
  });

  // loader 对 expiredUnpaid 同时下发两个 true（latestVariationCountsAsRejected
  // 扩到 expiredUnpaid，#3762）：这里经 hydration 直传锁住「被拒卡片让位、
  // 免责退出区块挂到新卡片上」的互斥条件——去掉 !expiredUnpaidVariation
  // 这条测试会红。
  it("rejectedVariation 与 expiredUnpaidVariation 同时为 true：只显示新卡片，免责退出区块挂在新卡片上", async () => {
    const html = await renderExpiredUnpaidPage({
      status: "checkedIn",
      lang: "zh-CN",
      rejectedVariation: true,
      expiredUnpaidVariation: true,
      withdrawCallOutFee: "NZ$40.00",
    });

    expect(headingTagsByName(html, 3, "已过期（未付款）")).toHaveLength(1);
    expect(headingTagsByName(html, 3, "Variation 已被拒绝")).toHaveLength(0);
    // 免责退出区块只出现一次、在新卡片上（按钮旁带 Call-out Fee 金额）；
    // Fee 行在按钮旁与确认框正文各一次（ConfirmDialog 关闭态也在标记里）。
    expect(buttonTagsByName(html, "免责退出")).toHaveLength(1);
    expect(
      unescapeEntities(html).split("本次退出可得的 Call-out Fee：").length - 1,
    ).toBe(2);
  });
});

// VAR-006（#3758）：免责退出改成确认框后，提交不再由 <Form> 直发——
// 「点确认 → useSubmit(intent=withdraw)」的接线用文件顶部的两个 mock
// 断言（点不了按钮，写法同 operator.payouts.render.test.tsx）；role=
// dialog 的真实打开 / 关闭由 e2e 覆盖（worker-penalty-free-withdraw）。
describe("/worker/assignments/:assignmentId 页面：免责退出的确认框（VAR-006，#3758）", () => {
  /** 本 describe 渲染出的免责退出确认框（按标题找：页面上放弃这单的
   *  确认框也走同一个 mock，标题不同）。 */
  function withdrawDialog(title: string) {
    const dialog = capturedDialogs.dialogs.find(
      (props) => props.title === title,
    );
    expect(dialog, `页面要渲染标题为「${title}」的确认框`).toBeDefined();
    return dialog!;
  }

  it.each([
    [
      "en",
      "Withdraw without penalty?",
      ">Withdraw without penalty<",
      "After withdrawing you won't be able to submit completion evidence, and the job will be cancelled.",
      "No Call-out Fee is paid for withdrawing.",
    ],
    [
      "zh-CN",
      "确认免责退出？",
      ">免责退出<",
      "退出后不能再提交完工凭证，工单也会转为已取消。",
      "本次退出不支付 Call-out Fee。",
    ],
  ] as const)("%s：点按钮出确认框——标题、两条后果与上门费说明都在（SSR 关闭态也输出内容）", async (
    lang,
    title,
    trigger,
    body,
    callOut,
  ) => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "checkedIn",
      lang,
      rejectedVariation: true,
      withdrawCallOutFee: null,
    });

    // 触发按钮还在（文案同改动前的提交按钮），旧的直接提交表单不在。
    expect(html).toContain(trigger);
    expect(html).not.toContain('value="withdraw"');
    const dialog = withdrawDialog(title);
    // 确认文案不同于触发按钮（e2e 按 role + name 定位不能撞上两个按钮）。
    expect(dialog.confirmLabel).toBe(
      lang === "en" ? "Confirm withdrawal" : "确认退出",
    );
    expect(dialog.cancelLabel).toBe(lang === "en" ? "Cancel" : "取消");
    // 弹窗正文：两条后果 + 上门费说明（fee 为 0 → 「不支付」那句）。
    // unescapeEntities：renderToStaticMarkup 会把撇号转成实体（#1101 的
    // 口径，写法同 requester.jobs.$jobId.render.test.tsx）。
    const bodyHtml = unescapeEntities(
      renderToStaticMarkup(createElement("div", null, dialog.children)),
    );
    expect(bodyHtml).toContain(body);
    expect(bodyHtml).toContain(callOut);
    expect(bodyHtml).not.toContain("本次退出可得的 Call-out Fee");
  });

  it("Call-out Fee 非 0：确认框正文带金额那句", async () => {
    const { Page } = await loadAssignment();
    renderPage(Page, {
      status: "checkedIn",
      lang: "zh-CN",
      rejectedVariation: true,
      withdrawCallOutFee: "NZ$40.00",
    });

    const bodyHtml = renderToStaticMarkup(
      createElement(
        "div",
        null,
        withdrawDialog("确认免责退出？").children,
      ),
    );
    expect(bodyHtml).toContain("本次退出可得的 Call-out Fee：");
    expect(bodyHtml).toContain("NZ$40.00");
  });

  it("点确认：提交的 FormData 里 intent=withdraw（提交到本路由）", async () => {
    const { Page } = await loadAssignment();
    renderPage(Page, {
      status: "checkedIn",
      lang: "zh-CN",
      rejectedVariation: true,
      withdrawCallOutFee: null,
    });

    const dialog = withdrawDialog("确认免责退出？");
    expect(capturedDialogs.submitTarget).toBeUndefined();
    dialog.onConfirm();
    const fd = capturedDialogs.submitTarget as FormData;
    expect(fd).toBeInstanceOf(FormData);
    expect(fd.get("intent")).toBe("withdraw");
  });

  it("点取消：不触发提交（触发按钮仍在，状态不变）", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "checkedIn",
      lang: "zh-CN",
      rejectedVariation: true,
      withdrawCallOutFee: null,
    });

    const dialog = withdrawDialog("确认免责退出？");
    dialog.onOpenChange(false);
    expect(capturedDialogs.submitTarget).toBeUndefined();
    // 仍停在原状态：触发按钮还在页面上（checkedIn 的被拒卡片没消失）。
    expect(html).toContain(">免责退出<");
  });
});

describe("/worker/assignments/:assignmentId 页面：已批准 Variation 卡片（#1780）", () => {
  /** 加载路由模块后按 hydration 最小形状渲染（renderPage 共用）。 */
  async function renderApprovedPage(
    hydration: Parameters<typeof renderPage>[1],
  ) {
    const { Page } = await loadAssignment();
    return renderPage(Page, hydration);
  }

  /** 文字等于 text 的 <h3> 个数（元素级断言，#1101：整段 HTML 搜字
   *  区分不出与其他卡的标题）。 */
  function h3Count(html: string, text: string): number {
    return [...html.matchAll(/<h3[^>]*>([^<]*)<\/h3>/g)].filter(
      (match) => match[1]!.trim() === text,
    ).length;
  }

  it("checkedIn 最后一条已批准：恰有一个「Variation 已批准」标题，金额照 loader 下发显示", async () => {
    const html = await renderApprovedPage({
      status: "checkedIn",
      lang: "zh-CN",
      approvedVariation: [
        { amount: "NZ$50.00", note: "换水龙头", noteLang: "zh-CN" },
      ],
    });

    expect(h3Count(html, "Variation 已批准")).toBe(1);
    expect(html).toContain("NZ$50.00");
    // 已批准时既无待批准卡片也无被拒卡片。
    expect(h3Count(html, "Variation 待批准")).toBe(0);
    expect(h3Count(html, "Variation 已被拒绝")).toBe(0);
  });

  it("最后一条 pending（批准后又提了一条）：待批准卡片在，「已批准」标题不出现", async () => {
    const html = await renderApprovedPage({
      status: "checkedIn",
      lang: "zh-CN",
      approvedVariation: [],
      pendingVariation: { amount: "NZ$20.00", note: "需要重刷围栏" },
    });

    expect(h3Count(html, "Variation 待批准")).toBe(1);
    expect(h3Count(html, "Variation 已批准")).toBe(0);
  });

  it("最后一条被拒：被拒卡片在，「已批准」标题不出现", async () => {
    const html = await renderApprovedPage({
      status: "checkedIn",
      lang: "zh-CN",
      approvedVariation: [],
      rejectedVariation: true,
      withdrawCallOutFee: null,
    });

    expect(h3Count(html, "Variation 已被拒绝")).toBe(1);
    expect(h3Count(html, "Variation 已批准")).toBe(0);
  });

  it("英文标题（en）：「Variation approved」恰有一个", async () => {
    const html = await renderApprovedPage({
      status: "checkedIn",
      lang: "en",
      approvedVariation: [
        { amount: "NZ$50.00", note: "Tap replacement", noteLang: "en" },
      ],
    });

    expect(h3Count(html, "Variation approved")).toBe(1);
    expect(h3Count(html, "Variation 已批准")).toBe(0);
  });

  // #3735：验收后已批准的 Variation 卡片保留（只读，无操作按钮）。
  it("accepted 已批准的 Variation：卡片保留（#3735），金额与说明都在，卡片里没有按钮和表单", async () => {
    const html = await renderApprovedPage({
      status: "accepted",
      lang: "zh-CN",
      approvedVariation: [
        { amount: "NZ$25.00", note: "加一次除草", noteLang: "zh-CN" },
      ],
    });

    expect(h3Count(html, "Variation 已批准")).toBe(1);
    expect(html).toContain("NZ$25.00");
    expect(html).toContain("加一次除草");
    // 只读：验收后不出任何操作按钮与表单（默认 hydration 无别的表单）。
    expect(html).not.toContain("<button");
    expect(formTags(html)).toEqual([]);
  });

  it("disputed（裁决结案）已批准的 Variation：卡片同样保留（#3735）", async () => {
    const html = await renderApprovedPage({
      status: "disputed",
      lang: "zh-CN",
      approvedVariation: [
        { amount: "NZ$25.00", note: "加一次除草", noteLang: "zh-CN" },
      ],
    });

    expect(h3Count(html, "Variation 已批准")).toBe(1);
    expect(html).toContain("NZ$25.00");
  });

  it("accepted 两条已批准的 Variation：两张只读卡片都保留，金额各自显示（#3735）", async () => {
    const html = await renderApprovedPage({
      status: "accepted",
      lang: "zh-CN",
      approvedVariation: [
        { amount: "NZ$25.00", note: "加一次除草", noteLang: "zh-CN" },
        { amount: "NZ$10.00", note: "补浇水", noteLang: "zh-CN" },
      ],
    });

    expect(h3Count(html, "Variation 已批准")).toBe(2);
    expect(html).toContain("NZ$25.00");
    expect(html).toContain("NZ$10.00");
    expect(html).toContain("补浇水");
    expect(html).not.toContain("<button");
  });

  it("accepted 有英文版本（noteEn）的已批准卡片：以英文版本为主文字（VariationNoteText 口径）", async () => {
    const html = await renderApprovedPage({
      status: "accepted",
      lang: "zh-CN",
      approvedVariation: [
        {
          amount: "NZ$25.00",
          note: "加一次除草",
          noteLang: "zh-CN",
          noteEn: "One extra weeding visit",
        },
      ],
    });

    expect(h3Count(html, "Variation 已批准")).toBe(1);
    expect(html).toContain("One extra weeding visit");
    expect(html).toContain("加一次除草");
  });
});

describe("/worker/assignments/:assignmentId 页面：评分表单与「已评分」（#589）", () => {
  /** 加载路由模块后按 hydration 最小形状渲染（renderPage 共用）。 */
  async function renderRatingPage(
    hydration: Parameters<typeof renderPage>[1],
  ) {
    const { Page } = await loadAssignment();
    return renderPage(Page, hydration);
  }

  it("accepted 未评分：显示评分表单，1–5 五个选项和提交按钮", async () => {
    const html = await renderRatingPage({
      status: "accepted",
      lang: "zh-CN",
      myRating: null,
      canRate: true,
    });

    expect(html).toContain("给发单方评分");
    expect(html).toContain('name="intent" value="rate"');
    // 五个选项：name="score" 的 radio 恰好 5 个，value 1–5 各一个。
    expect(html.match(/name="score"/g)).toHaveLength(5);
    for (const score of [1, 2, 3, 4, 5]) {
      expect(html).toContain(`value="${score}"`);
    }
    expect(html).toContain("提交评分");
  });

  it("已评分：显示「已评分」文案和数字，评分表单消失", async () => {
    const html = await renderRatingPage({
      status: "accepted",
      lang: "zh-CN",
      myRating: 4,
    });

    expect(html).toContain("已评分");
    expect(html).toContain(">4</span>");
    expect(html).not.toContain('name="intent" value="rate"');
    expect(html).not.toContain('name="score"');
    expect(html).not.toContain("提交评分");
  });

  it.each(["grabbed", "checkedIn", "evidenceSubmitted", "disputed"] as const)(
    "%s：页面上既没有评分表单，也没有「已评分」",
    async (status) => {
      const html = await renderRatingPage({ status, lang: "zh-CN" });

      expect(html).not.toContain("给发单方评分");
      expect(html).not.toContain('name="score"');
      expect(html).not.toContain("已评分");
    },
  );

  // #957 验收补测：Dispute 结案后（loader 给 canRate=true），disputed 的
  // 单子也显示表单；评过后显示「已评分 N」。状态仍是 disputed。
  it("disputed 且已结案（canRate=true）未评分：显示评分表单（#957 验收补测）", async () => {
    const html = await renderRatingPage({
      status: "disputed",
      lang: "zh-CN",
      myRating: null,
      canRate: true,
    });

    expect(html).toContain("给发单方评分");
    expect(html).toContain('name="intent" value="rate"');
    expect(html.match(/name="score"/g)).toHaveLength(5);
    expect(html).not.toContain("已评分");
  });

  it("disputed 且已评分：显示「已评分」和数字，没有评分表单（#957 验收补测）", async () => {
    const html = await renderRatingPage({
      status: "disputed",
      lang: "zh-CN",
      myRating: 4,
    });

    expect(html).toContain("已评分");
    expect(html).toContain(">4</span>");
    expect(html).not.toContain('name="score"');
  });

  it("字段错误 score=invalid：无效分数文案显示一次（zh-CN）", async () => {
    const html = await renderRatingPage({
      status: "accepted",
      lang: "zh-CN",
      myRating: null,
      canRate: true,
      actionData: { fieldErrors: { score: "invalid" } },
    });

    const message = "请选择 1–5 的分数。";
    expect(html).toContain(message);
    expect(html).toContain("text-destructive");
    expect(html.match(new RegExp(message, "g"))).toHaveLength(1);
  });

  it("字段错误 score=invalid：错误段落带 id，选项 aria-invalid 且 aria-describedby 指向它（#849）", async () => {
    const html = await renderRatingPage({
      status: "accepted",
      lang: "zh-CN",
      myRating: null,
      canRate: true,
      actionData: { fieldErrors: { score: "invalid" } },
    });

    // 错误段落带固定 id、落在评分卡片内（卡片标题之后），五个选项全部
    // aria-invalid 并关联到该段落。
    expect(html).toContain('<p id="rating-score-error"');
    expect(html.indexOf("给发单方评分")).toBeLessThan(
      html.indexOf('<p id="rating-score-error"'),
    );
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(5);
    expect(html.match(/aria-describedby="rating-score-error"/g)).toHaveLength(
      5,
    );
  });
});

describe("/worker/assignments/:assignmentId 渲染：放弃档位已变化的提示（PR #914 审查）", () => {
  it.each([
    ["en", "The consequences of abandoning have changed since you opened this page. Please review and confirm again."],
    ["zh-CN", "打开页面后放弃的后果已经变化，请重新查看并确认。"],
  ] as const)("%s：actionData.abandonSeverityChanged 显示提示", async (lang, message) => {
    const { Page } = await loadAssignment();
    const html = await renderPage(Page, {
      status: "grabbed",
      lang,
      abandonSeverity: "heavy",
      actionData: { abandonSeverityChanged: true },
    });

    expect(html).toContain(message);
    expect(html.match(new RegExp(message.replace(/[.?]/g, "\\$&"), "g"))).toHaveLength(1);
  });
});

/** intent=abandon 的表单（#631 6/9）：带上页面确认框显示的档位
 *  （action 用现在的时间重算核对，PR #914 审查）；默认 light 对应
 *  seedOpenJob 起点距开工 36 小时。 */
function abandonForm(
  severity: "light" | "heavy" | "afterStart" | null = "light",
): FormData {
  const fd = new FormData();
  fd.append("intent", "abandon");
  if (severity !== null) {
    fd.append("severity", severity);
  }
  return fd;
}

describe("/worker/assignments/:assignmentId loader：放弃档位（#631 6/9）", () => {
  beforeEach(() => {
    // 档位用 new Date()（路由没有 clock 端口）、种子推进用 FakeClock：
    // 两边钉在同一时间再一起推进（写法同免责退出 describe 的 beforeEach），
    // 否则用例会随真实时间漂移。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // seedOpenJob 的时间窗从 FakeClock 起点（2027-01-10T08:00Z）起 36 小时
  // 后开始（2027-01-11T20:00Z）：起点即 light；推进 13h → 23h（heavy）；
  // 推进 37h → 开工后 1 小时（afterStart）。
  it.each([
    ["grabbed、距开工 36 小时（≥24h）", 0, "grabbed", "light"],
    ["grabbed、距开工 23 小时（<24h）", 13, "grabbed", "heavy"],
    ["grabbed、开工后 1 小时", 37, "grabbed", "afterStart"],
    ["checkedIn、距开工 36 小时", 0, "checkedIn", "light"],
    ["checkedIn、开工后 30 分钟", 36.5, "checkedIn", "afterStart"],
  ] as const)(
    "%s：loader 在服务端算好下发 abandonSeverity",
    async (_label, advanceHours, kind, severity) => {
      const { loader, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const assignment =
        kind === "grabbed"
          ? (await seedGrabbedAssignment()).assignment
          : await seedCheckedInAssignment(marketplace);
      workerRouteState.clock!.advance(advanceHours * 3600_000);
      vi.setSystemTime(workerRouteState.clock!.now());
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await loader(
        assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
      )) as { abandonSeverity: string };

      expect(result.abandonSeverity).toBe(severity);
    },
  );

  it.each(["evidenceSubmitted", "accepted"] as const)(
    "%s：abandonSeverity 为 null（页面不出放弃入口）",
    async (status) => {
      const { loader, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const assignment =
        status === "evidenceSubmitted"
          ? await seedEvidenceSubmittedAssignment(marketplace)
          : await seedAcceptedAssignment(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await loader(
        assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
      )) as { abandonSeverity: string | null };

      expect(result.abandonSeverity).toBeNull();
    },
  );
});

describe("/worker/assignments/:assignmentId action：放弃这单（#631 6/9）", () => {
  beforeEach(() => {
    // 同免责退出：路由的 allowsIntent 用 new Date()、Core 用 FakeClock，
    // 两边钉在一起，防真实时间越过 2027 后判档漂移。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["requester-1", "operator-1"] as const)(
    "%s POST intent=abandon：403（命令门面只对 worker 开放，页面与 .data）",
    async (userId) => {
      const { action, commitLogin } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), userId);

      for (const suffix of ["", ".data"]) {
        const caught = await catchThrown(() =>
          action(
            assignmentActionArgs(
              "a-1",
              abandonForm(),
              { Cookie: cookie },
              suffix,
            ),
          ),
        );

        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      }
    },
  );

  it("开工前放弃（grabbed、距开工 36 小时）：302 到 /worker/assignments?abandoned=1，Assignment withdrawn 带 abandonedAt、Job 回 open，不记账", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const entriesBefore = (
      await workerRouteState.repo!.listLedgerEntries()
    ).length;

    const result = await action(
      assignmentActionArgs(assignment.id, abandonForm(), { Cookie: cookie }),
    );

    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      "/worker/assignments?abandoned=1",
    );
    // 状态 withdrawn + abandonedAt（FakeClock 当前时刻，非浏览器时间）。
    const after = await workerRouteState.repo!.getAssignment(assignment.id);
    expect(after).toMatchObject({ status: "withdrawn" });
    expect(after!.abandonedAt).toEqual(workerRouteState.clock!.now());
    // 开始前：Job 回 open（可被别人重新 Grab）。
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe("open");
    // seedOpenJob 不写托管账：放弃也不该写任何账。
    expect(await workerRouteState.repo!.listLedgerEntries()).toHaveLength(
      entriesBefore,
    );
  });

  it("开工后放弃（checkedIn、有托管）：302，Job 转 expired，SECURED 净额退给 Requester（不退 Service Fee）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    // 两边时钟一起推进到时间窗内（start 2027-01-11T20:00Z，推进 36.5h
    // → 20:30Z）：开工后放弃。
    workerRouteState.clock!.advance(36.25 * 3600_000);
    vi.setSystemTime(workerRouteState.clock!.now());
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const entriesBefore = (
      await workerRouteState.repo!.listLedgerEntries()
    ).length;

    const result = await action(
      assignmentActionArgs(checkedIn.id, abandonForm("afterStart"), { Cookie: cookie }),
    );

    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      "/worker/assignments?abandoned=1",
    );
    expect(await assignmentStatus(checkedIn.id)).toBe("withdrawn");
    // 开始后：Job 过期（不再回 open）。
    expect(
      (await workerRouteState.repo!.getJob(checkedIn.jobId))!.status,
    ).toBe("expired");
    // 发布写了 SECURED 12000 + FEE 两笔：放弃只退 SECURED 净额（ADR
    // 0004：Service Fee 不退），一笔。
    const entries = await workerRouteState.repo!.listLedgerEntries();
    expect(entries).toHaveLength(entriesBefore + 1);
    expect(entries.slice(-1)[0]).toMatchObject({
      memo: "Refund Secured Amount (Abandonment)",
      from: `SECURED:${checkedIn.jobId}`,
      to: "REQUESTER:requester-1",
      amount: 12_000,
    });
  });

  it("不可放弃的状态（evidenceSubmitted）提交 abandon：409（{ conflict: true }），状态不变、不记账、不冒 500", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const submitted = await seedEvidenceSubmittedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const entriesBefore = (
      await workerRouteState.repo!.listLedgerEntries()
    ).length;

    const result = (await action(
      assignmentActionArgs(submitted.id, abandonForm(), { Cookie: cookie }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    expect(await assignmentStatus(submitted.id)).toBe("evidenceSubmitted");
    expect(await workerRouteState.repo!.listLedgerEntries()).toHaveLength(
      entriesBefore,
    );
  });

  it("已放弃过再提交：409，账本不再变", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace);
    workerRouteState.clock!.advance(36.25 * 3600_000);
    vi.setSystemTime(workerRouteState.clock!.now());
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const first = await action(
      assignmentActionArgs(checkedIn.id, abandonForm("afterStart"), { Cookie: cookie }),
    );
    expect((first as Response).status).toBe(302);
    const afterFirst = (
      await workerRouteState.repo!.listLedgerEntries()
    ).length;

    const second = (await action(
      assignmentActionArgs(checkedIn.id, abandonForm("afterStart"), { Cookie: cookie }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(second.init.status).toBe(409);
    expect(second.data.conflict).toBe(true);
    expect(await assignmentStatus(checkedIn.id)).toBe("withdrawn");
    expect(await workerRouteState.repo!.listLedgerEntries()).toHaveLength(
      afterFirst,
    );
  });

  it("别的 Worker 对不属于自己的单放弃：404、状态不变（不冒 500）", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const caught = await catchThrown(() =>
      action(
        assignmentActionArgs(assignment.id, abandonForm(), { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await assignmentStatus(assignment.id)).toBe("grabbed");
  });

  it("页面显示的档位已过期（打开时 light、确认时已不足 24 小时）：409 abandonSeverityChanged，不放弃", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    workerRouteState.clock!.advance(13 * 3600_000);
    vi.setSystemTime(workerRouteState.clock!.now());
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(assignment.id, abandonForm("light"), { Cookie: cookie }),
    )) as unknown as { data: Record<string, unknown>; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ abandonSeverityChanged: true });
    expect(await assignmentStatus(assignment.id)).toBe("grabbed");
  });

  it("开工前打开（heavy、文案不提过期）、开工后才确认：409，Job 不会在 Worker 不知情时过期", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment();
    workerRouteState.clock!.advance(37 * 3600_000);
    vi.setSystemTime(workerRouteState.clock!.now());
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(assignment.id, abandonForm("heavy"), { Cookie: cookie }),
    )) as unknown as { data: Record<string, unknown>; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ abandonSeverityChanged: true });
    expect(await assignmentStatus(assignment.id)).toBe("grabbed");
    expect((await workerRouteState.repo!.getJob(job.id))!.status).toBe("grabbed");
  });

  it("缺档位字段（手工构造的请求）：409 abandonSeverityChanged，不放弃", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(assignment.id, abandonForm(null), { Cookie: cookie }),
    )) as unknown as { data: Record<string, unknown>; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(await assignmentStatus(assignment.id)).toBe("grabbed");
  });

  it("预判通过后被并发放弃（命令层重读判 409）：路由回 409 { conflict: true }，不冒 500", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // 路由预判读到的是 grabbed（仓库第一次读返回放弃前的快照），
    // 读完之后另一个请求先放弃成功；这次 Core abandon 抛错，命令层
    // 重读到 abandonedAt → 空 409。
    const repo = workerRouteState.repo!;
    const original = repo.getAssignment.bind(repo);
    const spy = vi
      .spyOn(repo, "getAssignment")
      .mockImplementationOnce(async (id) => {
        const snapshot = await original(id);
        await marketplace.abandon(assignment.workerId, assignment.id);
        return snapshot;
      });

    const result = (await action(
      assignmentActionArgs(assignment.id, abandonForm(), { Cookie: cookie }),
    )) as unknown as { data: Record<string, unknown>; init: ResponseInit };

    expect(spy).toHaveBeenCalled();
    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ conflict: true });
    spy.mockRestore();
  });

  it("不存在的 id：404（不冒 500）", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      action(assignmentActionArgs("a-404", abandonForm(), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });
});

describe("/worker/assignments/:assignmentId 页面：放弃这单（#631 6/9）", () => {
  // ConfirmDialog 关闭态 SSR 也会输出 children，直接查确认文案即可。
  it.each([
    ["light", "en", "take a light deduction from your Reliability score"],
    ["heavy", "en", "take a heavy deduction from your Reliability score"],
    [
      "afterStart",
      "en",
      "take the heaviest deduction from your Reliability score",
    ],
    ["light", "zh-CN", "轻度扣减你的 Reliability 分数"],
    ["heavy", "zh-CN", "重度扣减你的 Reliability 分数"],
    ["afterStart", "zh-CN", "最重一档扣减 Reliability 分数，这张工单也会过期"],
  ] as const)("档位 %s、语言 %s：按钮与确认弹窗显示对应档位文案", async (severity, lang, message) => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang,
      abandonSeverity: severity,
    });

    // 按钮与弹窗标题（en / zh-CN 的提交文案）。
    expect(html).toContain(
      lang === "en" ? "Abandon this assignment" : "放弃这单",
    );
    // 弹窗正文按档位（三档文案互不包含，见字典）。
    expect(html).toContain(message);
  });

  it.each(["evidenceSubmitted", "accepted"] as const)(
    "%s（abandonSeverity=null）：不出放弃按钮与任何档位文案",
    async (status) => {
      const { Page } = await loadAssignment();
      const html = renderPage(Page, {
        status,
        lang: "en",
        abandonSeverity: null,
      });

      expect(html).not.toContain("Abandon this assignment");
      expect(html).not.toContain("deduction from your Reliability score");
    },
  );
});

describe("/worker/assignments/:assignmentId 页面：返回我的工单（#798）", () => {
  // 返回按钮从「返回抢单」（/worker/jobs）改成「返回我的工单」
  // （/worker/assignments）。zh-CN 必须连 href 一起断言：renderPage 不带
  // 外壳，只断言文案说明不了按钮指向。
  it.each([
    ["en", "Back to my assignments", "Back to jobs"],
    ["zh-CN", "返回我的工单", "返回抢单"],
  ] as const)("%s：返回按钮指向 /worker/assignments，新文案", async (
    lang,
    label,
    oldLabel,
  ) => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, { status: "grabbed", lang });

    expect(html).toContain('href="/worker/assignments"');
    expect(html).toContain(label);
    expect(html).not.toContain('href="/worker/jobs"');
    expect(html).not.toContain(oldLabel);
  });
});

// #1528 聊天入口 1/3：详情页顶部（PageHeader 的操作区）的「聊天」链接。
// 无条件显示——loader 已保证只有本单 Worker 能进这一页（别人的单 404）。
describe("/worker/assignments/:assignmentId 页面：聊天入口（#1528）", () => {
  // 按链接的可访问名找（vitest 没有 DOM，用 linkHrefsByName 代替
  // getByRole("link", { name })）：必须恰好一个，href 是 loader 下发的
  // assignmentId 拼的聊天页地址——用例里的 id 故意和路由参数（a-1）
  // 不同，组件改去读 useParams 就会变红。
  it.each([
    ["en", "Chat"],
    ["zh-CN", "聊天"],
  ] as const)("%s：详情页渲染「聊天」链接，指向 /assignments/<id>/chat", async (
    lang,
    label,
  ) => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "grabbed",
      lang,
      assignmentId: "asgn-7f3a",
    });

    expect(linkHrefsByName(html, label)).toEqual([
      "/assignments/asgn-7f3a/chat",
    ]);
    // 原有的返回按钮不受影响：还是指向我的工单列表。
    expect(
      linkHrefsByName(
        html,
        lang === "en" ? "Back to my assignments" : "返回我的工单",
      ),
    ).toEqual(["/worker/assignments"]);
  });
});

// #2685 聊天入口文案：No-show（withdrawn + noShowAt）或 Job 已取消时
// 改成「查看聊天记录」，链接不变；grabbed 与 accepted 仍是「聊天」
//（accepted 的聊天页本身只读，入口照旧）。组件只看 loader 下发的
// chatHistoryOnly 布尔值；原因判断的 loader 级用例在下面单独测。
describe("/worker/assignments/:assignmentId 页面：聊天入口只读文案（#2685）", () => {
  it("chatHistoryOnly=true：入口是「查看聊天记录 / View chat history」，链接仍指向聊天页", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "withdrawn",
      lang: "en",
      assignmentId: "asgn-7f3a",
      chatHistoryOnly: true,
    });

    expect(linkHrefsByName(html, "View chat history")).toEqual([
      "/assignments/asgn-7f3a/chat",
    ]);
    // 原文案不再出现（否则入口出现两个按钮）。
    expect(linkHrefsByName(html, "Chat")).toEqual([]);
    // zh-CN 同步生效。
    const zh = renderPage(Page, {
      status: "withdrawn",
      lang: "zh-CN",
      assignmentId: "asgn-7f3a",
      chatHistoryOnly: true,
    });
    expect(linkHrefsByName(zh, "查看聊天记录")).toEqual([
      "/assignments/asgn-7f3a/chat",
    ]);
  });

  it.each([
    { label: "grabbed", status: "grabbed" },
    { label: "accepted", status: "accepted" },
  ])("%s：入口仍是「聊天」（en 与 zh-CN）", async ({ status }) => {
    const { Page } = await loadAssignment();

    const en = renderPage(Page, {
      status,
      lang: "en",
      assignmentId: "asgn-7f3a",
    });
    expect(linkHrefsByName(en, "Chat")).toEqual([
      "/assignments/asgn-7f3a/chat",
    ]);
    expect(linkHrefsByName(en, "View chat history")).toEqual([]);

    const zh = renderPage(Page, {
      status,
      lang: "zh-CN",
      assignmentId: "asgn-7f3a",
    });
    expect(linkHrefsByName(zh, "聊天")).toEqual([
      "/assignments/asgn-7f3a/chat",
    ]);
    expect(linkHrefsByName(zh, "查看聊天记录")).toEqual([]);
  });

  it("loader：No-show 或 Job 已取消时 chatHistoryOnly=true，grabbed / accepted 为 false", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // accepted：聊天页只读，但入口文案仍是「聊天」（chatReadOnlyReason →
    // "accepted"，不算 history-only）。先造：
    // 手上有 grabbed 单时再 Grab 会撞时间窗。
    const accepted = await seedAcceptedAssignment(marketplace);
    const acceptedResult = (await loader(
      assignmentLoaderArgs(accepted.id, { Cookie: cookie }),
    )) as { status: string; chatHistoryOnly: boolean };
    expect(acceptedResult.status).toBe("accepted");
    expect(acceptedResult.chatHistoryOnly).toBe(false);

    // No-show：withdrawn + noShowAt（chatReadOnlyReason → "noShow"）。
    const noShow = await seedNoShow();
    const noShowResult = (await loader(
      assignmentLoaderArgs(noShow.id, { Cookie: cookie }),
    )) as { chatHistoryOnly: boolean };
    expect(noShowResult.chatHistoryOnly).toBe(true);

    // Job 已取消：grabbed 的单被发单方取消，Assignment 转 withdrawn
    //（无 noShowAt），chatReadOnlyReason → "jobCancelled"。
    const cancelled = await seedGrabbedAssignment();
    await marketplace.cancelJob("requester-1", cancelled.job.id);
    const cancelledResult = (await loader(
      assignmentLoaderArgs(cancelled.assignment.id, { Cookie: cookie }),
    )) as { status: string; chatHistoryOnly: boolean };
    expect(cancelledResult.status).toBe("withdrawn");
    expect(cancelledResult.chatHistoryOnly).toBe(true);

    // grabbed：还没只读。
    const grabbed = await seedGrabbedAssignment();
    const grabbedResult = (await loader(
      assignmentLoaderArgs(grabbed.assignment.id, { Cookie: cookie }),
    )) as { chatHistoryOnly: boolean };
    expect(grabbedResult.chatHistoryOnly).toBe(false);
  });
});

/** intent=raiseDispute 的表单（#1213）：说明 + 0–5 张照片。Dispute 照片
 * 不核对拍摄时间，没有 photoCapturedAt 隐藏字段；statement 传 undefined
 * 表示不写该字段（缺失 → required）。 */
function disputeForm(statement?: FormDataEntryValue, photoCount = 0): FormData {
  const fd = new FormData();
  fd.append("intent", "raiseDispute");
  if (statement !== undefined) {
    fd.append("statement", statement);
  }
  for (let i = 0; i < photoCount; i += 1) {
    fd.append(
      "photos",
      new File([JPEG_BYTES], `d${i}.jpg`, { type: "image/jpeg" }),
    );
  }
  return fd;
}

/** renderToStaticMarkup 输出里含 raiseDispute 隐藏字段的 <form> 块（元素
 * 级断言用：Dispute 表单与返工完工表单都有 name="photos"，整段 HTML 搜字
 * 区分不了两个表单，#1101）。 */
function disputeFormBlocks(html: string): string[] {
  return (html.match(/<form[\s\S]*?<\/form>/g) ?? []).filter((form) =>
    form.includes('name="intent" value="raiseDispute"'),
  );
}

describe("/worker/assignments/:assignmentId action：发起 Dispute（#1213）", () => {
  it("rejected 提交（0 张照片）：302 回详情，状态 disputed，记录里 statement 等于输入", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(
        rejected.id,
        disputeForm("Colour does not match the description."),
        { Cookie: cookie },
      ),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect(await assignmentStatus(rejected.id)).toBe("disputed");
    const { getServerDisputes } = await import("../core/marketplace.server");
    const record = await getServerDisputes().get(rejected.id);
    expect(record?.statement).toEqual({
      text: "Colour does not match the description.",
      lang: "en",
    });
    // 0 张照片合法：记录里没有照片引用
    expect(record?.photoRefs).toEqual([]);
  });

  it("rejected 提交（1 张照片）：302，照片引用进记录", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(rejected.id, disputeForm("Not done.", 1), {
        Cookie: cookie,
      }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect(await assignmentStatus(rejected.id)).toBe("disputed");
    const { getServerDisputes } = await import("../core/marketplace.server");
    const record = await getServerDisputes().get(rejected.id);
    expect(record?.photoRefs).toHaveLength(1);
    // refs 是 PhotoStore 的引用（页面拼 /photos/<ref> 下发），不是路径。
    expect(typeof record?.photoRefs[0]).toBe("string");
  });

  it("说明缺失：400 disputeStatement required，状态仍 rejected，响应不含提交值", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(rejected.id, disputeForm(undefined), {
        Cookie: cookie,
      }),
    )) as { data: { fieldErrors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.disputeStatement).toBe("required");
    expect(await assignmentStatus(rejected.id)).toBe("rejected");
  });

  it("说明只有空白：400 disputeStatement required，状态仍 rejected", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(rejected.id, disputeForm("   "), { Cookie: cookie }),
    )) as { data: { fieldErrors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.disputeStatement).toBe("required");
    expect(await assignmentStatus(rejected.id)).toBe("rejected");
  });

  it("说明超长（>500 字）：400 disputeStatement tooLong，状态仍 rejected，响应不含说明原文", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const statement = `MARKER${"x".repeat(501)}`;

    const result = (await action(
      assignmentActionArgs(rejected.id, disputeForm(statement), {
        Cookie: cookie,
      }),
    )) as { data: { fieldErrors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.disputeStatement).toBe("tooLong");
    expect(await assignmentStatus(rejected.id)).toBe("rejected");
    // 错误响应只带固定错误码，不回填说明原文（用户内容不进响应）。
    expect(JSON.stringify(result)).not.toContain("MARKER");
  });

  // #1374（#1328 用户已决定）：说明可以分行写，LF 不再算控制字符；
  // TAB 与其余 C0（NUL 等）照旧拒。
  it.each(["a\u0000b", "tab\tinside"] as const)(
    "说明含控制字符（%s）：400 disputeStatement invalidCharacters，状态仍 rejected",
    async (statement) => {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const rejected = await seedRejectedAssignment(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await action(
        assignmentActionArgs(rejected.id, disputeForm(statement), {
          Cookie: cookie,
        }),
      )) as {
        data: { fieldErrors: Record<string, string> };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data.fieldErrors.disputeStatement).toBe(
        "invalidCharacters",
      );
      expect(await assignmentStatus(rejected.id)).toBe("rejected");
    },
  );

  // 浏览器提交 textarea 时换行一律是 CRLF，单独的 CR 也可能是粘贴带进来的：
  // 两种都归一成 LF 入库（#1374）。
  it.each([
    ["CRLF", "line1\r\nline2"],
    ["单独的 CR", "line1\rline2"],
  ] as const)(
    "说明含换行（%s）：302 回详情，状态 disputed，存下的 statement.text 归一成 LF",
    async (_, statement) => {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const rejected = await seedRejectedAssignment(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = await action(
        assignmentActionArgs(rejected.id, disputeForm(statement), {
          Cookie: cookie,
        }),
      );

      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(302);
      expect(await assignmentStatus(rejected.id)).toBe("disputed");
      const { getServerDisputes } = await import("../core/marketplace.server");
      const record = await getServerDisputes().get(rejected.id);
      expect(record?.statement).toEqual({ text: "line1\nline2", lang: "en" });
    },
  );

  it(`照片 ${MAX_DISPUTE_PHOTOS + 1} 张：400 disputePhoto tooMany，状态仍 rejected，说明未写入记录`, async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(
        rejected.id,
        disputeForm("Not done.", MAX_DISPUTE_PHOTOS + 1),
        { Cookie: cookie },
      ),
    )) as { data: { fieldErrors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.disputePhoto).toBe("tooMany");
    expect(await assignmentStatus(rejected.id)).toBe("rejected");
    const { getServerDisputes } = await import("../core/marketplace.server");
    expect(await getServerDisputes().get(rejected.id)).toBeUndefined();
  });

  it("单张照片超过 MAX_PHOTO_BYTES：400 disputePhoto tooLarge，状态仍 rejected", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = disputeForm("Not done.", 0);
    fd.append(
      "photos",
      new File([new Uint8Array(MAX_PHOTO_BYTES + 1)], "big.jpg", {
        type: "image/jpeg",
      }),
    );

    const result = (await action(
      assignmentActionArgs(rejected.id, fd, { Cookie: cookie }),
    )) as { data: { fieldErrors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.disputePhoto).toBe("tooLarge");
    expect(await assignmentStatus(rejected.id)).toBe("rejected");
  });

  it("photos 条目是字符串（篡改的请求体）：400 disputePhoto invalid，状态仍 rejected", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = disputeForm("Not done.", 0);
    fd.append("photos", "not-a-file");

    const result = (await action(
      assignmentActionArgs(rejected.id, fd, { Cookie: cookie }),
    )) as { data: { fieldErrors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.disputePhoto).toBe("invalid");
    expect(await assignmentStatus(rejected.id)).toBe("rejected");
  });

  it("说明与照片都不合法：两个键同时报，状态仍 rejected", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = disputeForm("   ", MAX_DISPUTE_PHOTOS + 1);

    const result = (await action(
      assignmentActionArgs(rejected.id, fd, { Cookie: cookie }),
    )) as { data: { fieldErrors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.disputeStatement).toBe("required");
    expect(result.data.fieldErrors.disputePhoto).toBe("tooMany");
    expect(await assignmentStatus(rejected.id)).toBe("rejected");
  });

  it("已是 disputed（disputedAt 有值）再提交：409，状态不变", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(disputed.id, disputeForm("Again."), {
        Cookie: cookie,
      }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    expect(await assignmentStatus(disputed.id)).toBe("disputed");
  });

  it("Rework 裁决退回 rejected（disputedAt 保留）后再提交：409，状态仍 rejected", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().orderRework("operator-1", disputed.id);
    const backRejected = await workerRouteState.repo!.getAssignment(
      disputed.id,
    );
    expect(backRejected!.status).toBe("rejected");
    expect(backRejected!.disputedAt).toBeDefined();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(disputed.id, disputeForm("Once more."), {
        Cookie: cookie,
      }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    expect(await assignmentStatus(disputed.id)).toBe("rejected");
    const record = await getServerDisputes().get(disputed.id);
    // 第二次发起不会写入新的 Dispute 记录（每单至多一次，GLOSSARY）：
    // 留痕仍是第一次的 Rework 指令，没有第二次的说明。
    expect(record?.reworkOrderedAt).toBeDefined();
    expect(record?.statement).toBeUndefined();
  });

  // 验收补（#1213）：状态已推进到 disputed 之后写 Dispute 记录失败
  //（照片上传或写库出错，#427 接受的降级）——catch 里重读到 disputed，
  // 判 409 而不是冒 500。
  it("推进到 disputed 后写记录失败：409 不冒 500，状态停在 disputed", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const { getServerDisputes } = await import("../core/marketplace.server");
    const recordRaise = vi
      .spyOn(getServerDisputes(), "recordRaise")
      .mockRejectedValue(new Error("photo store down"));
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(rejected.id, disputeForm("Upload fails."), {
        Cookie: cookie,
      }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(recordRaise).toHaveBeenCalledTimes(1);
    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    expect(await assignmentStatus(rejected.id)).toBe("disputed");
  });

  it("状态不是 rejected（checkedIn）提交：409，状态不变", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    const checkedIn = await atCheckInOpen(workerRouteState.clock!, open, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
      }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(checkedIn.id, disputeForm("Not done."), {
        Cookie: cookie,
      }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data.conflict).toBe(true);
    expect(await assignmentStatus(checkedIn.id)).toBe("checkedIn");
  });

  it("别的 Worker 提交：404、状态不变（不冒 500，不泄露该单是否存在）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const caught = await catchThrown(() =>
      action(
        assignmentActionArgs(rejected.id, disputeForm("Not mine."), {
          Cookie: cookie,
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await assignmentStatus(rejected.id)).toBe("rejected");
  });

  it("跨站 POST（外站 Origin）：403，状态不推进", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 403 是 throw 给 ErrorBoundary 的（#226），不是 return。
    const caught = await catchThrown(() =>
      action(
        assignmentActionArgs(rejected.id, disputeForm("Not done."), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await assignmentStatus(rejected.id)).toBe("rejected");
  });
});

describe("/worker/assignments/:assignmentId loader：canRaiseDispute（#1213）", () => {
  it("rejected 且没有 disputedAt：下发 true", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(rejected.id, { Cookie: cookie }),
    )) as { canRaiseDispute: boolean; status: string };

    expect(result.status).toBe("rejected");
    expect(result.canRaiseDispute).toBe(true);
  });

  it("disputed（disputedAt 有值）：下发 false", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as { canRaiseDispute: boolean; status: string };

    expect(result.status).toBe("disputed");
    expect(result.canRaiseDispute).toBe(false);
  });

  it("Rework 裁决退回 rejected（disputedAt 保留）：下发 false", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().orderRework("operator-1", disputed.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as { canRaiseDispute: boolean; status: string };

    expect(result.status).toBe("rejected");
    expect(result.canRaiseDispute).toBe(false);
  });

  it("其他状态（evidenceSubmitted）：下发 false", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    const grabbed = await marketplace.grab("worker-1", open.id);
    await atCheckInOpen(workerRouteState.clock!, open, () =>
      marketplace.checkIn("worker-1", grabbed.id, {
        beforePhotos: [withCapture(new Uint8Array([1]))],
      }),
    );
    const submitted = await marketplace.submitCompletionEvidence(
      "worker-1",
      grabbed.id,
      {
        photos: [withCapture(new Uint8Array([1])), withCapture(new Uint8Array([2]))],
        note: { text: "All done.", lang: "en" },
      },
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(submitted.id, { Cookie: cookie }),
    )) as { canRaiseDispute: boolean };

    expect(result.canRaiseDispute).toBe(false);
  });
});

describe("/worker/assignments/:assignmentId 页面：发起 Dispute 表单（#1213）", () => {
  /** 加载路由模块后按 hydration 最小形状渲染（renderPage 共用）。 */
  async function renderDisputePage(
    hydration: Parameters<typeof renderPage>[1],
  ) {
    const { Page } = await loadAssignment();
    return renderPage(Page, hydration);
  }

  it("rejected 且 canRaiseDispute：恰有一个发起 Dispute 表单（说明 + 多选照片，无定位字段）", async () => {
    const html = await renderDisputePage({
      status: "rejected",
      lang: "en",
      canRaiseDispute: true,
    });

    // 对照：先断言表单存在且唯一，再在下面的用例里断言它消失（#1101：
    // 「没有」类断言前先锁「有」）。
    const blocks = disputeFormBlocks(html);
    expect(blocks).toHaveLength(1);
    const form = blocks[0]!;
    expect(form).toContain('name="statement"');
    expect(form).toContain('type="file"');
    expect(form).toContain('name="photos"');
    expect(form).toContain('accept="image/*"');
    expect(form).toContain("multiple");
    expect(form).toContain("Submit dispute");
    // 不采集定位：Dispute 表单里没有 location 隐藏字段（定位是隐私数据，
    // #40 决定 2-A），也不复用完工凭证的拍摄时间字段。
    expect(form).not.toContain('name="location.lat"');
    expect(form).not.toContain('name="photoCapturedAt"');
  });

  it("zh-CN：表单文案为中文（说明 / 照片 / 提交按钮）", async () => {
    const html = await renderDisputePage({
      status: "rejected",
      lang: "zh-CN",
      canRaiseDispute: true,
    });

    const blocks = disputeFormBlocks(html);
    expect(blocks).toHaveLength(1);
    // 卡片标题在 <form> 外面，页面级断言；按钮文案在表单块内。
    expect(html).toContain("发起 Dispute");
    expect(blocks[0]).toContain("提交 Dispute");
  });

  it.each([
    ["disputed", false],
    ["rejected", false],
    ["checkedIn", false],
  ] as const)(
    "状态 %s 且 canRaiseDispute=false：表单消失（对照渲染先确认 true 时唯一）",
    async (status, _) => {
      const positive = await renderDisputePage({
        status: "rejected",
        lang: "en",
        canRaiseDispute: true,
      });
      expect(disputeFormBlocks(positive)).toHaveLength(1);

      const html = await renderDisputePage({
        status,
        lang: "en",
        canRaiseDispute: false,
      });
      expect(disputeFormBlocks(html)).toHaveLength(0);
    },
  );

  it("400 disputeStatement=required：错误文案出现在说明字段旁（控件 aria-invalid）", async () => {
    const html = await renderDisputePage({
      status: "rejected",
      lang: "en",
      canRaiseDispute: true,
      actionData: { fieldErrors: { disputeStatement: "required" } },
    });

    const message = "Please describe what went wrong.";
    expect(html).toContain(message);
    expect(html.match(new RegExp(message, "g"))).toHaveLength(1);
    // 错误在 Dispute 表单块内（对应字段旁，不是别的表单的错误位）。
    const form = disputeFormBlocks(html)[0]!;
    expect(form).toContain(message);
    expect(form).toContain('name="statement"');
    expect(form).toContain("text-destructive");
    expect(form).toContain('aria-invalid="true"');
  });

  it.each([
    ["tooLong", "The description must be 500 characters or fewer."],
    // #1374：说明可以分行写，invalidCharacters 只提示特殊字符、不提换行。
    [
      "invalidCharacters",
      "The description contains characters that cannot be saved. Remove special characters and try again.",
    ],
  ] as const)(
    "400 disputeStatement=%s：对应文案出现在说明字段旁",
    async (code, message) => {
      const html = await renderDisputePage({
        status: "rejected",
        lang: "en",
        canRaiseDispute: true,
        actionData: { fieldErrors: { disputeStatement: code } },
      });

      const form = disputeFormBlocks(html)[0]!;
      expect(form).toContain(message);
    },
  );

  it.each([
    ["tooMany", "You can add up to 5 photos."],
    ["tooLarge", "One of the photos is too large."],
    // invalid 的整句带撇号（renderToStaticMarkup 转义成 &#x27;），断言
    // 不含撇号的后半句。
    ["invalid", "Please choose image files again."],
    ["notImage", "The file must be a JPG, PNG, WebP or HEIC image."],
  ] as const)(
    "400 disputePhoto=%s：对应文案出现在照片字段旁",
    async (code, message) => {
      const html = await renderDisputePage({
        status: "rejected",
        lang: "en",
        canRaiseDispute: true,
        actionData: { fieldErrors: { disputePhoto: code } },
      });

      const form = disputeFormBlocks(html)[0]!;
      expect(form).toContain(message);
    },
  );
});

describe("/worker/assignments/:assignmentId loader：裁决状态（#1214）", () => {
  it("disputed 且没有 Dispute 记录（第二次打回自动进）：disputeView 为 awaiting", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedBySecondRejection(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as { disputeView: unknown; status: string };

    expect(result.status).toBe("disputed");
    expect(result.disputeView).toEqual({ kind: "awaiting" });
  });

  it("第一次打回（rejected、没进过 Dispute）：disputeView 为 null，不提前露裁决", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const rejected = await seedRejectedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(rejected.id, { Cookie: cookie }),
    )) as { disputeView: unknown; canRaiseDispute: boolean };

    expect(result.disputeView).toBeNull();
    expect(result.canRaiseDispute).toBe(true);
  });

  it("资金裁决已提交但财务还没确认：仍 awaiting，响应不含裁决种类（#22 决定 2A）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    await verdictDispute(disputed.id, { kind: "split", workerBps: 4000 });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as { disputeView: unknown };

    expect(result.disputeView).toEqual({ kind: "awaiting" });
    const json = JSON.stringify(result);
    expect(json).not.toContain("split");
    expect(json).not.toContain("workerBps");
    expect(json).not.toContain("verdictKind");
    expect(json).not.toContain("submittedBy");
  });

  it.each([
    ["payWorker", undefined, "NZ$120.00"],
    ["refundRequester", undefined, "NZ$0.00"],
    ["split", 4000, "NZ$48.00"],
  ] as const)(
    "财务确认 %s 结案（workerBps %s）：resolved，Worker 金额 %s（seed Job 价格 120 纽元，ADR 0004 口径）",
    async (kind, workerBps, workerAmount) => {
      const { loader, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const disputed = await seedDisputedAssignment(marketplace);
      await verdictDispute(disputed.id, {
        confirm: true,
        kind,
        ...(workerBps === undefined ? {} : { workerBps }),
      });
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await loader(
        assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
      )) as { disputeView: unknown };

      expect(result.disputeView).toEqual({
        kind: "resolved",
        verdict: kind,
        workerAmount,
      });
    },
  );

  it("Rework 裁决（orderRework）：disputeView 为 rework，状态回到 rejected", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().orderRework("operator-1", disputed.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as { disputeView: unknown; status: string; canRaiseDispute: boolean };

    expect(result.status).toBe("rejected");
    expect(result.disputeView).toEqual({ kind: "rework" });
    // 发起表单不回流：disputedAt 保留，每个 Assignment 至多一次 Dispute。
    expect(result.canRaiseDispute).toBe(false);
  });

  // Dispute 说明（#1330，#1315 决定 B）：裁决状态卡显示 Worker 自己写的
  // 说明。造数照 action 用例的写法：门面 raiseDispute 不写记录，说明由
  // 门面的 recordRaise 写入（照片 0 张）；它要求单子还在 disputed，所以
  // 先写说明、再裁决。
  const OWN_STATEMENT = "Hedges were not trimmed.";

  async function recordOwnStatement(assignmentId: string) {
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().recordRaise("worker-1", assignmentId, {
      statement: { text: OWN_STATEMENT, lang: "en" },
      photos: [],
    });
  }

  it.each([
    ["awaiting", "disputed", { kind: "awaiting" }],
    ["rework", "rejected", { kind: "rework" }],
    [
      "resolved",
      "disputed",
      {
        kind: "resolved",
        verdict: "payWorker",
        workerAmount: "NZ$120.00",
      },
    ],
  ] as const)(
    "本人写了说明（en 阅读者）：%s 状态也下发 disputeStatement，只有原文、没有译文键",
    async (kind, status, view) => {
      const { loader, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const disputed = await seedDisputedAssignment(marketplace);
      await recordOwnStatement(disputed.id);
      if (kind === "rework") {
        const { getServerDisputes } = await import(
          "../core/marketplace.server"
        );
        await getServerDisputes().orderRework("operator-1", disputed.id);
      } else if (kind === "resolved") {
        await verdictDispute(disputed.id, { confirm: true });
      }
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await loader(
        assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
      )) as { status: string; disputeView: unknown; disputeStatement: unknown };

      expect(result.status).toBe(status);
      expect(result.disputeView).toEqual(view);
      // toStrictEqual：译文缺省时不留 translated 键（键存在且值为
      // undefined 也算不一致），写法同 #810。
      expect(result.disputeStatement).toStrictEqual({ text: OWN_STATEMENT });
    },
  );

  it("zh-CN 阅读者：说明带译文，翻译调用排在打回原因之后（串行 await，#806）", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    await recordOwnStatement(disputed.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const langCookie = await serializeLangCookie("zh-CN");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, {
        Cookie: `${cookie}; ${langCookie}`,
      }),
    )) as { disputeStatement: unknown };

    expect(result.disputeStatement).toEqual({
      text: OWN_STATEMENT,
      translated: "[zh-CN] Hedges were not trimmed.",
    });
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
      { text: "All done.", toLang: "zh-CN" },
      { text: "Not clean.", toLang: "zh-CN" },
      { text: OWN_STATEMENT, toLang: "zh-CN" },
    ]);
  });

  // 翻译失败的回落（#1331，#1315 决定 B）：Translator 抛错时说明照常
  // 下发原文、不留译文键，页面照常 200。阅读者必须是 zh-CN：同语言
  //（en 读 en）直接返回、不调 Translator，断言会恒真。
  it("Translator 抛错（zh-CN 阅读者）：页面照常 200，说明只下发原文、没有译文键；标题、完工说明、打回原因、说明各记一行 console.error", async () => {
    // 每次翻译失败记一行 console.error（#1361；缺 Key 不再走这里，组装时
    // 就抛错）。
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 其余日志通道也不能带说明正文（#1395 验收）：只 spy 不吞，真报错照样可见。
    const otherLogs = (["warn", "info", "log"] as const).map((method) =>
      vi.spyOn(console, method),
    );
    mockTranslation.translator = {
      translate: async () => {
        throw new Error("boom");
      },
    };
    try {
      const { loader, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const disputed = await seedDisputedAssignment(marketplace);
      await recordOwnStatement(disputed.id);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const langCookie = await serializeLangCookie("zh-CN");

      // translateContent 把翻译失败收口成 undefined，loader 不往外抛
      //（loader 正常返回即页面 200）。
      const result = (await loader(
        assignmentLoaderArgs(disputed.id, {
          Cookie: `${cookie}; ${langCookie}`,
        }),
      )) as {
        disputeView: unknown;
        disputeStatement: unknown;
        translatedTitle?: string;
        evidence: { translatedNote?: string } | null;
        lastRejection: { translatedReason?: string } | null;
      };

      expect(result.disputeView).toEqual({ kind: "awaiting" });
      // toStrictEqual：译文缺省时不留 translated 键，写法同 #810。
      expect(result.disputeStatement).toStrictEqual({ text: OWN_STATEMENT });
      expect(result.translatedTitle).toBeUndefined();
      expect(result.evidence!.translatedNote).toBeUndefined();
      expect(result.lastRejection!.translatedReason).toBeUndefined();
      // 每次失败都记、只记一行：四段内容各一次，文案只有错误类型
      //（不带正文和错误 message）。
      expect(error.mock.calls).toEqual([
        ["内容翻译失败，显示原文（Error）"],
        ["内容翻译失败，显示原文（Error）"],
        ["内容翻译失败，显示原文（Error）"],
        ["内容翻译失败，显示原文（Error）"],
      ]);
      for (const spy of [error, ...otherLogs]) {
        expect(JSON.stringify(spy.mock.calls)).not.toContain(OWN_STATEMENT);
      }
    } finally {
      // 没有全局 restoreMocks：spy 自己还原，不漏到后面的用例。
      error.mockRestore();
      for (const spy of otherLogs) spy.mockRestore();
    }
  });

  // 串行 await 的锁定（#1331，#1330 验收的后续）：上面按 calls 顺序断言，
  // 分不出「先把打回原因和说明的翻译都发出去、再挨个 await」。替身另记
  // 同时在跑的请求数的最大值（能测出并发，见
  // app/core/fakes/translation.test.ts），四段内容都要翻译时它恒为 1。
  it("标题、完工说明、打回原因、Dispute 说明都要翻译：同时在跑的翻译请求最多 1 个（串行 await，#806）", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    await recordOwnStatement(disputed.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const langCookie = await serializeLangCookie("zh-CN");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, {
        Cookie: `${cookie}; ${langCookie}`,
      }),
    )) as { disputeStatement: unknown };

    // 先确认四段内容都真的去翻了（计数才有意义），再断言没有并发。
    expect(result.disputeStatement).toEqual({
      text: OWN_STATEMENT,
      translated: "[zh-CN] Hedges were not trimmed.",
    });
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
      { text: "All done.", toLang: "zh-CN" },
      { text: "Not clean.", toLang: "zh-CN" },
      { text: OWN_STATEMENT, toLang: "zh-CN" },
    ]);
    expect(translator.maxInFlight).toBe(1);
  });

  // 不是本人写的、来源不明的说明不下发：raisedBy 不是本人、记录没有
  // raisedBy 时用 store 层造（门面的 recordRaise 会先校验本单 Worker）。
  const OTHER_STATEMENT = "Someone else raised this dispute.";

  it.each([
    ["raisedBy 不是本人", "anotherWorker"],
    ["记录没有 raisedBy、只有说明", "noRaisedBy"],
    ["记录有 raisedBy、没有说明", "noStatement"],
    ["没有记录", "noRecord"],
    ["第二次打回自动进 Dispute", "secondRejection"],
  ] as const)(
    "不下发说明（%s）：disputeStatement 为 null，zh-CN 阅读者也不去翻",
    async (_case, variant) => {
      const translator = new RecordingTranslator();
      mockTranslation.translator = translator;
      const { loader, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      let assignmentId: string;
      if (variant === "secondRejection") {
        assignmentId = (await seedDisputedBySecondRejection(marketplace)).id;
      } else {
        const disputed = await seedDisputedAssignment(marketplace);
        assignmentId = disputed.id;
        const othersStatement = {
          text: OTHER_STATEMENT,
          lang: "en",
        } as const;
        if (variant === "anotherWorker") {
          await workerRouteState.disputeStore!.recordRaise(assignmentId, {
            jobId: disputed.jobId,
            raisedBy: "worker-2",
            statement: othersStatement,
            photoRefs: [],
          });
        } else if (variant === "noRaisedBy") {
          await workerRouteState.disputeStore!.create({
            assignmentId,
            jobId: disputed.jobId,
            statement: othersStatement,
            photoRefs: [],
          });
        } else if (variant === "noStatement") {
          await workerRouteState.disputeStore!.create({
            assignmentId,
            jobId: disputed.jobId,
            raisedBy: "worker-1",
            photoRefs: [],
          });
        }
      }
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const langCookie = await serializeLangCookie("zh-CN");

      const result = (await loader(
        assignmentLoaderArgs(assignmentId, {
          Cookie: `${cookie}; ${langCookie}`,
        }),
      )) as { disputeView: unknown; disputeStatement: unknown };

      // 先确认单子确实进了 Dispute（裁决卡会显示），再断言没有说明。
      expect(result.disputeView).toEqual({ kind: "awaiting" });
      expect(result.disputeStatement).toBeNull();
      // 别人写的、来源不明的说明：不进响应，也不产生翻译调用。
      expect(JSON.stringify(result)).not.toContain("Someone else raised");
      expect(translator.calls.map((call) => call.text)).not.toContain(
        OTHER_STATEMENT,
      );
      // 没有可下发的说明时一次都不为说明去翻（#1330 验收）：调用恰好是
      // 标题、完工说明、打回原因三条，不多出一条空串之类的翻译。
      expect(translator.calls).toEqual(
        (variant === "secondRejection"
          ? ["Garden tidy-up", "Redone.", "Still not right."]
          : ["Garden tidy-up", "All done.", "Not clean."]
        ).map((text) => ({ text, toLang: "zh-CN" })),
      );
    },
  );

  // 裁决状态卡不渲染的状态（#1394，#1331 后续）：Rework 后 Worker 重交，
  // 状态回到 evidenceSubmitted、disputedAt 保留，workerDisputeView 算出
  // null——说明还在记录里，但卡不渲染，说明不取、不翻译、不下发。
  it("Rework 后重交（disputeView 为 null）：disputeStatement 为 null，zh-CN 阅读者也不去翻说明", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    // 门面要求单子还在 disputed 时才写得了说明：先写说明、再 Rework、
    // 再重交（从 rejected 重交可行，写法同 seedDisputedBySecondRejection）。
    await recordOwnStatement(disputed.id);
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().orderRework("operator-1", disputed.id);
    await marketplace.submitCompletionEvidence("worker-1", disputed.id, {
      photos: [
        withCapture(new Uint8Array([3])),
        withCapture(new Uint8Array([4])),
      ],
      note: { text: "Redone.", lang: "en" },
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const langCookie = await serializeLangCookie("zh-CN");

    // 先确认该单确实带着本人写的说明（排除「本来就没有说明」的空过），
    // 再断言 loader 没有取它。
    expect(
      (await workerRouteState.disputeStore!.get(disputed.id))?.statement,
    ).toStrictEqual({ text: OWN_STATEMENT, lang: "en" });

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, {
        Cookie: `${cookie}; ${langCookie}`,
      }),
    )) as { status: string; disputeView: unknown; disputeStatement: unknown };

    // 状态确实是「有 disputedAt、裁决状态卡不渲染」：重交回到
    // evidenceSubmitted，workerDisputeView 为 null。
    expect(result.status).toBe("evidenceSubmitted");
    expect(result.disputeView).toBeNull();
    expect(result.disputeStatement).toBeNull();
    // 翻译调用恰好是标题、重交的完工说明、打回原因三条：Rework 不加打回
    // 条目，说明不出现在任何一次调用里。
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
      { text: "Redone.", toLang: "zh-CN" },
      { text: "Not clean.", toLang: "zh-CN" },
    ]);
    expect(translator.calls.map((call) => call.text)).not.toContain(
      OWN_STATEMENT,
    );
  });

  it("本单 Worker：数据里先有 disputeView 与自己写的说明，再断言不含 Operator 的 id 与记录的其余字段", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    // 记录带上说明原文（照 action 用例的写法）与财务确认留痕：说明是
    // 本人写的，由本票（#1330）下发原文；raisedBy / submittedBy /
    // confirmedBy / photoRefs 仍不出 loader。
    await recordOwnStatement(disputed.id);
    await verdictDispute(disputed.id, { confirm: true });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as Record<string, unknown>;

    expect(result.disputeView).toEqual({
      kind: "resolved",
      verdict: "payWorker",
      workerAmount: "NZ$120.00",
    });
    // 说明只下发原文 text：toStrictEqual 锁住形状——不带 lang 等别的键。
    expect(result.disputeStatement).toStrictEqual({ text: OWN_STATEMENT });
    const json = JSON.stringify(result);
    for (const secret of [
      "operator-1",
      "submittedBy",
      "confirmedBy",
      "reworkOrderedBy",
      "raisedBy",
      "photoRefs",
    ]) {
      expect(json, `响应不应含 ${secret}`).not.toContain(secret);
    }
  });

  it("别的 Worker：disputed 单的页面和 .data 都是 404（含裁决记录的单）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    await verdictDispute(disputed.id, { confirm: true });
    const other = await commitLogin(new Request("http://x/"), "worker-2");

    for (const suffix of ["", ".data"]) {
      const args = {
        request: new Request(
          `http://x/worker/assignments/${disputed.id}${suffix}`,
          { headers: { Cookie: other } },
        ),
        params: { assignmentId: disputed.id },
        context: {},
      } as Route.LoaderArgs;

      const caught = await catchThrown(() => loader(args));

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      // 404 响应不带该单内容：裁决结果与 Worker 份额都不下发。
      expect(JSON.stringify(caught)).not.toContain("disputeView");
      expect(JSON.stringify(caught)).not.toContain("workerAmount");
    }
  });
});

describe("/worker/assignments/:assignmentId 页面：裁决状态卡（#1214）", () => {
  /** 加载路由模块后按 hydration 最小形状渲染（renderPage 共用）。 */
  async function renderDisputeStatusPage(
    hydration: Parameters<typeof renderPage>[1],
  ) {
    const { Page } = await loadAssignment();
    return renderPage(Page, hydration);
  }

  /** h3 标题文案列表（元素级断言用，#1101：整段 HTML 搜字区分不出
   *  裁决卡标题与同页其他卡的标题）。撇号按 renderToStaticMarkup 的
   *  转义形式断言。 */
  function headings(html: string): string[] {
    return [...html.matchAll(/<h3[^>]*>([^<]*)<\/h3>/g)].map(
      (match) => match[1]!,
    );
  }

  function headingsWith(html: string, text: string): number {
    return headings(html).filter((heading) => heading === text).length;
  }

  it("awaiting（en）：恰有一个「Waiting for the Operator's decision」标题，没有终局注记与发起表单", async () => {
    const html = await renderDisputeStatusPage({
      status: "disputed",
      lang: "en",
      disputeView: { kind: "awaiting" },
    });

    // 先断言目标存在且唯一，再断言它不带别的内容（#1101）。
    expect(
      headingsWith(html, "Waiting for the Operator&#x27;s decision"),
    ).toBe(1);
    expect(html.match(/This decision is final\./g) ?? []).toHaveLength(0);
    expect(disputeFormBlocks(html)).toHaveLength(0);
  });

  it("awaiting（zh-CN）：标题「等待运营裁决」", async () => {
    const html = await renderDisputeStatusPage({
      status: "disputed",
      lang: "zh-CN",
      disputeView: { kind: "awaiting" },
    });

    expect(headingsWith(html, "等待运营裁决")).toBe(1);
  });

  it("rework：恰有一个「Rework ordered」标题，返工凭证表单恰好一个，发起表单不回流", async () => {
    const html = await renderDisputeStatusPage({
      status: "rejected",
      lang: "en",
      disputeView: { kind: "rework" },
    });

    expect(headingsWith(html, "Rework ordered")).toBe(1);
    // 返工凭证表单（intent=evidence）恰好一个：Rework 后 Worker 要再交。
    expect(html.match(/name="intent" value="evidence"/g)).toHaveLength(1);
    expect(disputeFormBlocks(html)).toHaveLength(0);
  });

  it("resolved payWorker（en）：「Decision confirmed」标题、全额付给你、终局注记一次", async () => {
    const html = await renderDisputeStatusPage({
      status: "disputed",
      lang: "en",
      disputeView: {
        kind: "resolved",
        verdict: "payWorker",
        workerAmount: "NZ$120.00",
      },
    });

    expect(headingsWith(html, "Decision confirmed")).toBe(1);
    expect(html.match(/The full amount goes to you\./g)).toHaveLength(1);
    expect(
      html.match(/<span class="block text-muted-foreground">This decision is final\.<\/span>/g),
    ).toHaveLength(1);
  });

  it("resolved refundRequester（en）：全额退给 requester，没有 Worker 金额", async () => {
    const html = await renderDisputeStatusPage({
      status: "disputed",
      lang: "en",
      disputeView: {
        kind: "resolved",
        verdict: "refundRequester",
        workerAmount: "NZ$0.00",
      },
    });

    expect(headingsWith(html, "Decision confirmed")).toBe(1);
    expect(
      html.match(/The full amount goes back to the requester\./g),
    ).toHaveLength(1);
    // 全退时页面不出现 Worker 份额数字。
    expect(html.match(/NZ\$0\.00/g) ?? []).toHaveLength(0);
  });

  it("resolved split（en）：按比例拆分，金额拼进前后缀之间", async () => {
    const html = await renderDisputeStatusPage({
      status: "disputed",
      lang: "en",
      disputeView: {
        kind: "resolved",
        verdict: "split",
        workerAmount: "NZ$48.00",
      },
    });

    expect(headingsWith(html, "Decision confirmed")).toBe(1);
    expect(html.match(/The amount was split \(you get NZ\$48\.00\)\./g)).toHaveLength(1);
  });

  it("resolved split（zh-CN）：「裁决已确认」标题、金额、终局注记", async () => {
    const html = await renderDisputeStatusPage({
      status: "disputed",
      lang: "zh-CN",
      disputeView: {
        kind: "resolved",
        verdict: "split",
        workerAmount: "NZ$48.00",
      },
    });

    expect(headingsWith(html, "裁决已确认")).toBe(1);
    expect(html.match(/按比例拆分（你得 NZ\$48\.00）。/g)).toHaveLength(1);
    expect(
      html.match(/<span class="block text-muted-foreground">裁决为终局<\/span>/g),
    ).toHaveLength(1);
  });

  // zh-CN 其余三种状态（验收补）：返工、全付、全退的标题与结论文案各一次，
  // 换错键或改错译文都会变红。
  it("rework（zh-CN）：标题「已要求返工」", async () => {
    const html = await renderDisputeStatusPage({
      status: "rejected",
      lang: "zh-CN",
      disputeView: { kind: "rework" },
    });

    expect(headingsWith(html, "已要求返工")).toBe(1);
  });

  it("resolved payWorker（zh-CN）：「全额付给你。」一次，没有全退文案", async () => {
    const html = await renderDisputeStatusPage({
      status: "disputed",
      lang: "zh-CN",
      disputeView: {
        kind: "resolved",
        verdict: "payWorker",
        workerAmount: "NZ$120.00",
      },
    });

    expect(headingsWith(html, "裁决已确认")).toBe(1);
    expect(html.match(/全额付给你。/g)).toHaveLength(1);
    expect(html.match(/全额退给发单方。/g) ?? []).toHaveLength(0);
  });

  it("resolved refundRequester（zh-CN）：「全额退给发单方。」一次，没有全付文案", async () => {
    const html = await renderDisputeStatusPage({
      status: "disputed",
      lang: "zh-CN",
      disputeView: {
        kind: "resolved",
        verdict: "refundRequester",
        workerAmount: "NZ$0.00",
      },
    });

    expect(headingsWith(html, "裁决已确认")).toBe(1);
    expect(html.match(/全额退给发单方。/g)).toHaveLength(1);
    expect(html.match(/全额付给你。/g) ?? []).toHaveLength(0);
  });

  it("disputeView 为 null（旧 hydration 形状）：裁决卡不渲染", async () => {
    const html = await renderDisputeStatusPage({
      status: "disputed",
      lang: "en",
    });

    expect(headingsWith(html, "Decision confirmed")).toBe(0);
    expect(
      headingsWith(html, "Waiting for the Operator&#x27;s decision"),
    ).toBe(0);
  });

  // Dispute 说明（#1330，#1315 决定 B）：裁决状态卡里显示 Worker 自己写的
  // 说明，译文与原文展开走 TranslatedText。小标题、译文、原文都按元素
  // 断言恰好一次（#1101：不在整页 HTML 里搜词）。
  const STATEMENT = "Hedges were not trimmed.";

  /** 从指定文案的 h3 起到下一个 h3（或页面末尾）的片段：这张卡及其后
   *  到下一张卡之前的内容，卡内断言用。 */
  function cardFrom(html: string, heading: string): string {
    const start = html.indexOf(`>${heading}</h3>`);
    expect(start, `找不到卡标题 ${heading}`).toBeGreaterThan(-1);
    const rest = html.slice(start);
    const next = rest.indexOf("<h3", 1);
    return next === -1 ? rest : rest.slice(0, next);
  }

  /** 小标题 <p> 的个数（文案随界面语言变；两段文案都没有正则元字符）。 */
  function statementTitles(html: string, title: string): number {
    return (
      html.match(
        new RegExp(`<p class="text-sm text-muted-foreground">${title}</p>`, "g"),
      ) ?? []
    ).length;
  }

  /** 一段文字在 HTML 里的位置：找不到时断言失败（indexOf 找不到返回
   *  -1，直接比大小会空过，#1101）。 */
  function positionOf(html: string, text: string): number {
    const index = html.indexOf(text);
    expect(index, `找不到文字 ${text}`).toBeGreaterThan(-1);
    return index;
  }

  it.each([
    ["awaiting", "disputed", "Waiting for the Operator&#x27;s decision"],
    ["rework", "rejected", "Rework ordered"],
    ["resolved", "disputed", "Decision confirmed"],
  ] as const)(
    "有说明、没有译文（en）：%s 状态卡里小标题「Your dispute statement」与说明原文各恰好一次，没有机器翻译标记",
    async (kind, status, heading) => {
      const html = await renderDisputeStatusPage({
        status,
        lang: "en",
        disputeView:
          kind === "resolved"
            ? { kind: "resolved", verdict: "payWorker", workerAmount: "NZ$120.00" }
            : { kind },
        disputeStatement: { text: STATEMENT },
      });

      // 先断言状态卡存在且唯一，再在卡内断言说明块（#1101）。
      expect(headingsWith(html, heading)).toBe(1);
      const card = cardFrom(html, heading);
      expect(statementTitles(card, "Your dispute statement")).toBe(1);
      expect(
        card.match(/<p class="whitespace-pre-line">Hedges were not trimmed\.<\/p>/g),
      ).toHaveLength(1);
      // 整页只有这一处小标题与这一处原文。
      expect(statementTitles(html, "Your dispute statement")).toBe(1);
      // 没有译文：不出现「机器翻译」标记和「查看原文」入口。
      expect(html.match(/>Machine translated</g) ?? []).toHaveLength(0);
      expect(html.match(/>Show original</g) ?? []).toHaveLength(0);
    },
  );

  it("有译文（zh-CN）：小标题「你提交的 Dispute 说明」一次，卡里显示译文、带「机器翻译」标记，原文收进展开区", async () => {
    const html = await renderDisputeStatusPage({
      status: "disputed",
      lang: "zh-CN",
      disputeView: {
        kind: "resolved",
        verdict: "payWorker",
        workerAmount: "NZ$120.00",
      },
      disputeStatement: { text: STATEMENT, translated: "树篱没有修剪。" },
    });

    expect(headingsWith(html, "裁决已确认")).toBe(1);
    const card = cardFrom(html, "裁决已确认");
    expect(statementTitles(card, "你提交的 Dispute 说明")).toBe(1);
    // 顺序：已确认结果在前，说明块（小标题 → 译文）在后。
    const result = positionOf(card, "全额付给你。");
    const title = positionOf(card, "你提交的 Dispute 说明");
    const translated = positionOf(card, "树篱没有修剪。");
    expect(result).toBeLessThan(title);
    expect(title).toBeLessThan(translated);
    // 译文按元素一次；标记与「查看原文」入口各一次。
    expect(
      card.match(/<p class="whitespace-pre-line">树篱没有修剪。<\/p>/g),
    ).toHaveLength(1);
    expect(card.match(/>机器翻译</g) ?? []).toHaveLength(1);
    expect(card.match(/>查看原文</g) ?? []).toHaveLength(1);
    // 原文仍在 <details> 里一次（收起时浏览器折叠，SSR 输出齐全）。
    expect(
      card.match(/<p class="mt-1 whitespace-pre-line">Hedges were not trimmed\.<\/p>/g),
    ).toHaveLength(1);
  });

  it("多行说明（#1328 交来）：落在带 whitespace-pre-line 的元素里，换行符保留（原文与译文都是）", async () => {
    const html = await renderDisputeStatusPage({
      status: "disputed",
      lang: "zh-CN",
      disputeView: { kind: "awaiting" },
      disputeStatement: {
        text: "Line one\nLine two",
        translated: "[zh-CN] Line one\nLine two",
      },
    });

    const card = cardFrom(html, "等待运营裁决");
    expect(statementTitles(card, "你提交的 Dispute 说明")).toBe(1);
    // 译文：一个 <p> 里保留 \n（不会被拆成两个元素或并成一行）。
    expect(
      card.match(/<p class="whitespace-pre-line">\[zh-CN\] Line one\nLine two<\/p>/g),
    ).toHaveLength(1);
    // 原文（展开区）同样保留换行。
    expect(
      card.match(/<p class="mt-1 whitespace-pre-line">Line one\nLine two<\/p>/g),
    ).toHaveLength(1);
    // 页面里没有把换行改成 <br> 或并成一行的版本。
    expect(card).not.toContain("Line oneLine two");
    expect(card).not.toContain("Line one<br");
  });

  it("说明里带 HTML（#1330 验收）：原文与译文都按文本转义输出，不生成标签", async () => {
    const html = await renderDisputeStatusPage({
      status: "disputed",
      lang: "zh-CN",
      disputeView: { kind: "awaiting" },
      disputeStatement: {
        text: "<script>alert(1)</script><b>bold</b>",
        translated: '<img src=x onerror="alert(2)">',
      },
    });

    const card = cardFrom(html, "等待运营裁决");
    expect(statementTitles(card, "你提交的 Dispute 说明")).toBe(1);
    expect(card).toContain(
      "&lt;script&gt;alert(1)&lt;/script&gt;&lt;b&gt;bold&lt;/b&gt;",
    );
    expect(card).toContain("&lt;img src=x onerror=");
    expect(card).not.toContain("<script>");
    expect(card).not.toContain("<b>bold");
    expect(card).not.toContain("<img src=x");
  });

  it("没有说明（disputeStatement 为 null）：状态卡恰好一张，卡里没有小标题", async () => {
    const html = await renderDisputeStatusPage({
      status: "disputed",
      lang: "en",
      disputeView: { kind: "awaiting" },
    });

    // 先断言目标存在且唯一，再断言它不带说明块（#1101）。
    expect(
      headingsWith(html, "Waiting for the Operator&#x27;s decision"),
    ).toBe(1);
    expect(statementTitles(html, "Your dispute statement")).toBe(0);
    expect(html.match(/>Machine translated</g) ?? []).toHaveLength(0);
  });

  it("没有说明（zh-CN）：同样没有小标题", async () => {
    const html = await renderDisputeStatusPage({
      status: "rejected",
      lang: "zh-CN",
      disputeView: { kind: "rework" },
    });

    expect(headingsWith(html, "已要求返工")).toBe(1);
    expect(statementTitles(html, "你提交的 Dispute 说明")).toBe(0);
  });
});

describe("/worker/assignments/:assignmentId 页面：Dispute 结案徽章（#2165，#956 拆）", () => {
  /** 标题 h1 里的徽章元素（span.rounded-full）。只在 h1 里找：页面别处
   *  （裁决卡等）的胶囊不算标题徽章。照 requester.jobs.$jobId.render.test
   *  的 badges() / badgeText()。 */
  function titleBadges(html: string): string[] {
    const h1 = html.match(/<h1[^>]*>[\s\S]*?<\/h1>/)?.[0] ?? "";
    return (
      h1.match(/<span class="[^"]*rounded-full[^"]*">[\s\S]*?<\/span>/g) ?? []
    );
  }

  function badgeText(badge: string): string {
    return badge.replace(/<[^>]+>/g, "");
  }

  it("财务确认结案后：loaderData 的 status 仍是 disputed、disputeView 为 resolved，徽章显示 Resolved、neutral 底（bg-muted）", async () => {
    const { loader, commitLogin, marketplace, Page } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const disputed = await seedDisputedAssignment(marketplace);
    await verdictDispute(disputed.id, { confirm: true, kind: "payWorker" });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(disputed.id, { Cookie: cookie }),
    )) as {
      status: string;
      disputeView: { kind: "resolved"; verdict: string; workerAmount: string };
    };

    // 结案后 Assignment 不改状态（#22 决定 2A）：徽章换口径是纯展示。
    expect(result.status).toBe("disputed");
    expect(result.disputeView.kind).toBe("resolved");

    const html = renderPage(Page, {
      status: result.status,
      lang: "en",
      disputeView: result.disputeView,
    });
    const badge = titleBadges(html);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0]!)).toBe("Resolved");
    expect(badge[0]).toContain("bg-muted");
  });

  it("已结案（zh-CN）：徽章显示「已结案」、bg-muted", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "disputed",
      lang: "zh-CN",
      disputeView: {
        kind: "resolved",
        verdict: "split",
        workerAmount: "NZ$48.00",
      },
    });

    const badge = titleBadges(html);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0]!)).toBe("已结案");
    expect(badge[0]).toContain("bg-muted");
  });

  it("未结案（awaiting）：徽章仍显示 In dispute、不是 neutral 底", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "disputed",
      lang: "en",
      disputeView: { kind: "awaiting" },
    });

    const badge = titleBadges(html);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0]!)).toBe("In dispute");
    expect(badge[0]).not.toContain("bg-muted");
  });
});

/** 照片 src → 紧跟在 img 后的水印 <p> 完整文字；没有文字层时不含该 src。 */
function watermarkTexts(html: string): Record<string, string> {
  const texts: Record<string, string> = {};
  const pattern =
    /<img [^>]*src="(\/photos\/[^"]+)"[^>]*>(?:<p[^>]*>([^<]*)<\/p>)?/g;
  for (const match of html.matchAll(pattern)) {
    if (match[2] !== undefined) {
      texts[match[1]] = match[2];
    }
  }
  return texts;
}

describe("/worker/assignments/:assignmentId 页面：照片水印拍摄时间（#1279）", () => {
  it("无定位、有拍摄时间（en）：Check-in 与完工照片水印只显示各自拍摄时间，不显示「Location not provided」", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "evidenceSubmitted",
      lang: "en",
      beforePhotos: [
        { src: "/photos/before-1", capturedAt: "2026-12-09T08:30:00.000Z" },
        { src: "/photos/before-2", capturedAt: "2026-12-09T08:35:00.000Z" },
      ],
      evidence: {
        photos: [
          { src: "/photos/after-1", capturedAt: "2026-12-09T08:45:00.000Z" },
          { src: "/photos/after-2", capturedAt: "2026-12-09T08:50:00.000Z" },
        ],
        note: "All done.",
      },
    });

    expect(html.match(/<img [^>]*src="\/photos\/[^"]+"/g)).toHaveLength(4);
    expect(watermarkTexts(html)).toEqual({
      "/photos/before-1": "9 Dec 2026, 9:30 pm",
      "/photos/before-2": "9 Dec 2026, 9:35 pm",
      "/photos/after-1": "9 Dec 2026, 9:45 pm",
      "/photos/after-2": "9 Dec 2026, 9:50 pm",
    });
    expect(html).not.toContain("Location not provided");
  });

  it("无定位、有拍摄时间（zh-CN）：Check-in 与完工照片水印只显示中文 24 小时制拍摄时间，不显示「未提供定位」", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "evidenceSubmitted",
      lang: "zh-CN",
      beforePhotos: [
        { src: "/photos/before-1", capturedAt: "2026-12-09T08:30:00.000Z" },
      ],
      evidence: {
        photos: [
          { src: "/photos/after-1", capturedAt: "2026-12-09T08:45:00.000Z" },
        ],
        note: "已完成。",
      },
    });

    expect(html.match(/<img [^>]*src="\/photos\/[^"]+"/g)).toHaveLength(2);
    expect(watermarkTexts(html)).toEqual({
      "/photos/before-1": "2026年12月9日 21:30",
      "/photos/after-1": "2026年12月9日 21:45",
    });
    expect(html).not.toContain("未提供定位");
  });

  it("送货单取货照片无定位、有拍摄时间：水印只显示照片拍摄时间，不显示「未提供定位」（en / zh-CN）", async () => {
    const { Page } = await loadAssignment();
    const htmlEn = renderPage(Page, {
      status: "checkedIn",
      lang: "en",
      isDelivery: true,
      pickedUpAt: "9 Dec 2026, 9:40 pm",
      beforePhotos: [
        { src: "/photos/pickup-1", capturedAt: "2026-12-09T08:30:00.000Z" },
      ],
    });

    expect(htmlEn.match(/<img [^>]*src="\/photos\/[^"]+"/g)).toHaveLength(1);
    expect(watermarkTexts(htmlEn)).toEqual({
      "/photos/pickup-1": "9 Dec 2026, 9:30 pm",
    });
    expect(htmlEn).not.toContain("Location not provided");

    const htmlZh = renderPage(Page, {
      status: "checkedIn",
      lang: "zh-CN",
      isDelivery: true,
      pickedUpAt: "2026年12月9日 21:40",
      beforePhotos: [
        { src: "/photos/pickup-1", capturedAt: "2026-12-09T08:30:00.000Z" },
      ],
    });

    expect(htmlZh.match(/<img [^>]*src="\/photos\/[^"]+"/g)).toHaveLength(1);
    expect(watermarkTexts(htmlZh)).toEqual({
      "/photos/pickup-1": "2026年12月9日 21:30",
    });
    expect(htmlZh).not.toContain("未提供定位");
  });

  it("有定位时行为不变：仍显示定位采集时间与坐标，忽略照片自己的拍摄时间", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "evidenceSubmitted",
      lang: "en",
      beforePhotos: [
        {
          src: "/photos/before-1",
          location: {
            lat: -36.85,
            lng: 174.7633,
            accuracyM: 12,
            capturedAt: "2026-12-09T07:00:00.000Z",
          },
          capturedAt: "2026-12-09T08:30:00.000Z",
        },
      ],
      evidence: {
        photos: [
          { src: "/photos/after-1", capturedAt: "2026-12-09T08:45:00.000Z" },
        ],
        note: "Done.",
        location: {
          lat: -36.8491,
          lng: 174.764,
          accuracyM: 30,
          capturedAt: "2026-12-09T08:00:00.000Z",
        },
      },
    });

    expect(html.match(/<img [^>]*src="\/photos\/[^"]+"/g)).toHaveLength(2);
    expect(watermarkTexts(html)).toEqual({
      "/photos/before-1": "9 Dec 2026, 8:00 pm · -36.8500, 174.7633 ±12 m",
      "/photos/after-1": "9 Dec 2026, 9:00 pm · -36.8491, 174.7640 ±30 m",
    });
  });

  it("打回照片与没有拍摄时间的旧数据：仍不渲染水印文字层，同页有拍摄时间的照片照常显示", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "rejected",
      lang: "en",
      beforePhotos: [
        { src: "/photos/before-legacy" },
        { src: "/photos/before-new", capturedAt: "2026-12-09T08:30:00.000Z" },
      ],
      evidence: {
        photos: [{ src: "/photos/after-legacy" }],
        note: "Done.",
      },
      lastRejection: {
        reason: "Not clean.",
        reasonLang: "en",
        photos: [{ src: "/photos/reject-1" }],
      },
    });

    // 先确认 4 张照片的 img 都渲染了，再验证只有带拍摄时间的 1 张有文字层。
    expect(html.match(/<img [^>]*src="\/photos\/[^"]+"/g)).toHaveLength(4);
    expect(watermarkTexts(html)).toEqual({
      "/photos/before-new": "9 Dec 2026, 9:30 pm",
    });
    expect(html).not.toContain("Location not provided");
  });
});

// ---------------------------------------------------------------------------
// #1569（#1486 拆 2/3）：返修区块——Worker 在 Assignment 详情页查看这个单的
// Warranty Claim 并接受 / 拒绝。loader 只在已验收时查一次 listByAssignment，
// 逐条串行翻译说明；action 两个 intent 的门禁顺序与 Dispute 分支一致
//（跨站 403 → 角色 403 → 不是本人的单 404 → claimId 形状 400 → 不属于
// 本单 404 → Core 的状态 409），每一道门被挡下时 Claim 都不变。
// #1582（#1487 拆 1/2）：原 Worker 对 accepted（返修中）的 Claim 提交返修。
// intent=submitWarrantyRepair 并进同一套门禁（顺序同上），只推进 Claim
// 状态、不动钱（ADR 0004）。
// ---------------------------------------------------------------------------

type ClaimIntent =
  | "acceptWarrantyClaim"
  | "refuseWarrantyClaim"
  | "submitWarrantyRepair";

/** 回应 Claim 的两个 intent（#1569）。提交返修（#1582）不进这个清单：
 *  它要 accepted 的 Claim，单独一个 describe。 */
const CLAIM_INTENTS: readonly ClaimIntent[] = [
  "acceptWarrantyClaim",
  "refuseWarrantyClaim",
];

/** 回应 Claim 的表单：intent + claimId（不传 claimId 时没有这个字段）。 */
function claimResponseForm(intent: ClaimIntent, claimId?: string): FormData {
  const fd = new FormData();
  fd.set("intent", intent);
  if (claimId !== undefined) {
    fd.set("claimId", claimId);
  }
  return fd;
}

/**
 * 提交返修的表单（#2925）：intent + claimId + N 张照片 + 说明。照片缺省
 * 2 张——不是 1 张，一张也能蒙混「只读第一个文件」的实现；说明缺省一句
 * 英文，传 null 时不带字段（选填路径）。说明文字走 detectContentLang，
 * 英文句子落库是 en。
 */
function repairPhotoForm(
  claimId: string,
  photoCount = 2,
  note: string | null = "Replaced the leaking tap",
): FormData {
  const fd = new FormData();
  fd.set("intent", "submitWarrantyRepair");
  fd.set("claimId", claimId);
  for (let i = 0; i < photoCount; i++) {
    fd.append(
      "repairPhotos",
      new File([JPEG_BYTES], `repair-${i}.jpg`, {
        type: "image/jpeg",
      }),
    );
  }
  if (note !== null) {
    fd.set("repairNote", note);
  }
  return fd;
}

/** 已验收的单（质保 7 天，时钟 2027-01-10T08:00Z）上由 requester-1 发起
 *  一张 Claim（status open）。 */
async function seedOpenClaim(
  marketplace: Marketplace,
  description: { text: string; lang: string } = {
    text: "The shelf is loose.",
    lang: "en",
  },
) {
  const assignment = await seedAcceptedAssignment(marketplace);
  const claim = await workerRouteState.warrantyClaims!.raise(
    "requester-1",
    assignment.id,
    description,
  );
  return { assignment, claim };
}

/** 这个单的全部 Claim（经 store 读回，断言落库结果）。 */
function claimsOf(assignmentId: string): Promise<WarrantyClaim[]> {
  return workerRouteState.warrantyClaimStore!.listByAssignment(assignmentId);
}

/** 这张 Claim 没被回应过：还在这个单下，status 是 open、respondedAt 为空。 */
async function expectClaimUntouched(
  assignmentId: string,
  claimId: string,
): Promise<void> {
  const claims = await claimsOf(assignmentId);
  expect(claims.filter((claim) => claim.id === claimId)).toHaveLength(1);
  const claim = claims.find((c) => c.id === claimId)!;
  expect(claim.status).toBe("open");
  expect(claim.respondedAt).toBeUndefined();
}

/** action 的结果归一成 { status, body }：return 的 data()、throw 的 403
 *  Response 与 data() 都算数；其余异常（如 Core 的普通 Error 冒上来）按
 *  500 记——恶意输入用例靠它抓住「路由没先挡」。 */
async function runAssignmentAction(
  action: (args: Route.ActionArgs) => Promise<unknown>,
  args: Route.ActionArgs,
): Promise<{ status: number; body: unknown }> {
  const thrownToOutcome = (error: unknown) => {
    if (error instanceof Response) {
      return { status: error.status, body: null };
    }
    const { data: body, init } = (error ?? {}) as {
      data?: unknown;
      init?: ResponseInit;
    };
    if (init?.status === undefined) {
      return { status: 500, body: null };
    }
    return { status: init.status, body: body ?? null };
  };
  try {
    const result = (await action(args)) as unknown;
    if (result instanceof Response) {
      return { status: result.status, body: null };
    }
    const { data: body, init } = result as {
      data: unknown;
      init?: ResponseInit;
    };
    return { status: init?.status ?? 200, body };
  } catch (error) {
    return thrownToOutcome(error);
  }
}

/** 盯住 store 的 listByAssignment：loader / action 的查库次数断言用。 */
function spyOnListByAssignment() {
  return vi.spyOn(workerRouteState.warrantyClaimStore!, "listByAssignment");
}

describe("返修区块 loader：下发本单的 Warranty Claim（#1569）", () => {
  it("已验收且有一张 open Claim：恰好一条，只含 id / status / raisedAt / description，不带 requesterId 与 workerId", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedOpenClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // loadAssignment 之后 store 已建好：盯住它数查库次数。
    const spy = spyOnListByAssignment();

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { status: string; warrantyClaims: unknown[] };

    expect(result.status).toBe("accepted");
    expect(result.warrantyClaims).toEqual([
      {
        id: claim.id,
        status: "open",
        // raise 发生在 FakeClock 的 2027-01-10T08:00Z（NZ 本地 10 Jan 21:00）。
        raisedAt: "10 Jan 2027, 9:00 pm",
        description: { text: "The shelf is loose.", lang: "en" },
        // 没提交过返修：照片空列表、没有说明（#2925）。
        repairPhotos: [],
      },
    ]);
    // 每次请求只查一次。
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(assignment.id);
  });

  it("说明语言与界面语言不同：带译文，Translator 收到说明原文和目标语言", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedOpenClaim(marketplace, {
      text: "层板松了。",
      lang: "zh-CN",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { warrantyClaims: Array<{ id: string; translated?: string }> };

    expect(result.warrantyClaims).toHaveLength(1);
    expect(result.warrantyClaims[0]!.id).toBe(claim.id);
    expect(result.warrantyClaims[0]!.translated).toBe("[en] 层板松了。");
    // 串行（#806）：说明排在标题之后。
    expect(translator.calls).toContainEqual({
      text: "层板松了。",
      toLang: "en",
    });
  });

  it("说明语言与界面语言相同：没有 translated 键", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedOpenClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { warrantyClaims: Array<Record<string, unknown>> };

    expect(result.warrantyClaims).toHaveLength(1);
    expect(result.warrantyClaims[0]).not.toHaveProperty("translated");
  });

  it("含已结束的 Claim：全部按写入顺序下发", async () => {
    const { loader, commitLogin, marketplace, warrantyClaims } =
      await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim: first } = await seedOpenClaim(marketplace);
    await warrantyClaims.refuse("worker-1", first.id);
    const second = await warrantyClaims.raise(
      "requester-1",
      assignment.id,
      { text: "It came loose again.", lang: "en" },
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { warrantyClaims: Array<{ id: string; status: string }> };

    expect(result.warrantyClaims.map((c) => [c.id, c.status])).toEqual([
      [first.id, "refused"],
      [second.id, "open"],
    ]);
  });

  // 串行 await 的锁定（#806）：上面的 toContainEqual 分不出「先把几条说明
  // 的翻译都发出去、再一起 await」。两张说明都要翻译时，替身记下的同时在跑
  // 的请求数最大值恒为 1（写法同 Dispute 说明的串行用例）。
  it("两张 Claim 的说明都要翻译：按写入顺序逐条翻，同时在跑的翻译请求最多 1 个（串行 await，#806）", async () => {
    const translator = new RecordingTranslator();
    mockTranslation.translator = translator;
    const { loader, commitLogin, marketplace, warrantyClaims } =
      await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim: first } = await seedOpenClaim(marketplace, {
      text: "层板松了。",
      lang: "zh-CN",
    });
    await warrantyClaims.refuse("worker-1", first.id);
    await warrantyClaims.raise("requester-1", assignment.id, {
      text: "层板又松了。",
      lang: "zh-CN",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { warrantyClaims: Array<{ translated?: string }> };

    // 先确认两条说明都真的去翻了（计数才有意义），再断言没有并发。
    expect(result.warrantyClaims.map((c) => c.translated)).toEqual([
      "[en] 层板松了。",
      "[en] 层板又松了。",
    ]);
    expect(
      translator.calls.filter((call) => call.text.startsWith("层板")),
    ).toEqual([
      { text: "层板松了。", toLang: "en" },
      { text: "层板又松了。", toLang: "en" },
    ]);
    expect(translator.maxInFlight).toBe(1);
  });

  it("已验收但没有 Claim：空列表", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedAcceptedAssignment(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { warrantyClaims: unknown[] };

    expect(result.warrantyClaims).toEqual([]);
  });

  it("没进质保期的单（未验收）：空列表，不查 Claim", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const spy = spyOnListByAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { status: string; warrantyClaims: unknown[] };

    expect(result.status).toBe("grabbed");
    expect(result.warrantyClaims).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });

  it("zh-CN 阅读者：说明带中文界面下的译文，发起时间是中文格式", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedOpenClaim(marketplace, {
      text: "The shelf is loose.",
      lang: "en",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const langCookie = await serializeLangCookie("zh-CN");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, {
        Cookie: `${cookie}; ${langCookie}`,
      }),
    )) as { lang: string; warrantyClaims: Array<Record<string, unknown>> };

    expect(result.lang).toBe("zh-CN");
    expect(result.warrantyClaims[0]!.translated).toBe(
      "[zh-CN] The shelf is loose.",
    );
    expect(result.warrantyClaims[0]!.raisedAt).toContain("2027");
  });
});

describe("返修区块 action：接受 / 拒绝 Warranty Claim（#1569）", () => {
  it.each([
    ["acceptWarrantyClaim", "accepted"],
    ["refuseWarrantyClaim", "refused"],
  ] as const)(
    "%s：302 回详情页，状态变 %s，respondedAt 落库",
    async (intent, expectedStatus) => {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const { assignment, claim } = await seedOpenClaim(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = await action(
        assignmentActionArgs(
          assignment.id,
          claimResponseForm(intent, claim.id),
          { Cookie: cookie },
        ),
      );

      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(302);
      expect((result as Response).headers.get("Location")).toBe(
        `/worker/assignments/${assignment.id}`,
      );
      const claims = await claimsOf(assignment.id);
      expect(claims).toHaveLength(1);
      expect(claims[0]!.status).toBe(expectedStatus);
      expect(claims[0]!.respondedAt).toEqual(
        workerRouteState.clock!.now(),
      );
    },
  );

  it.each(CLAIM_INTENTS)(
    "跨站 POST（外站 Origin）%s：403（页面与 .data），Claim 不变",
    async (intent) => {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const { assignment, claim } = await seedOpenClaim(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      for (const suffix of ["", ".data"]) {
        const outcome = await runAssignmentAction(
          action,
          assignmentActionArgs(
            assignment.id,
            claimResponseForm(intent, claim.id),
            { Cookie: cookie, Origin: "https://evil.example" },
            suffix,
          ),
        );

        expect(outcome).toEqual({ status: 403, body: null });
      }
      await expectClaimUntouched(assignment.id, claim.id);
    },
  );

  it.each(
    // Operator 两档（finance / general）各一次；general 账号这里现建。
    [
      ["requester-1"],
      ["operator-1"],
      ["operator-2"],
    ] as const,
  )("%s 提交：两个 intent 都是 403（页面与 .data），Claim 不变", async (userId) => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "operator-2",
      phone: "+64210000005",
      role: "operator",
      operatorPermission: "general",
    });
    const { assignment, claim } = await seedOpenClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), userId);

    for (const intent of CLAIM_INTENTS) {
      for (const suffix of ["", ".data"]) {
        const outcome = await runAssignmentAction(
          action,
          assignmentActionArgs(
            assignment.id,
            claimResponseForm(intent, claim.id),
            { Cookie: cookie },
            suffix,
          ),
        );

        expect(outcome).toEqual({ status: 403, body: null });
      }
    }
    await expectClaimUntouched(assignment.id, claim.id);
  });

  it.each(CLAIM_INTENTS)(
    "别的 Worker 提交 %s：404（不泄露该单是否存在），Claim 不变",
    async (intent) => {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const { assignment, claim } = await seedOpenClaim(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "worker-2");

      for (const suffix of ["", ".data"]) {
        const outcome = await runAssignmentAction(
          action,
          assignmentActionArgs(
            assignment.id,
            claimResponseForm(intent, claim.id),
            { Cookie: cookie },
            suffix,
          ),
        );

        expect(outcome).toEqual({ status: 404, body: null });
      }
      await expectClaimUntouched(assignment.id, claim.id);
    },
  );

  it.each(CLAIM_INTENTS)(
    "claimId 属于同一 Worker 的另一张单：%s → 404，两张 Claim 都不变",
    async (intent) => {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const { assignment, claim } = await seedOpenClaim(marketplace);
      const { assignment: other, claim: foreign } =
        await seedOpenClaim(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const outcome = await runAssignmentAction(
        action,
        assignmentActionArgs(
          assignment.id,
          claimResponseForm(intent, foreign.id),
          { Cookie: cookie },
        ),
      );

      expect(outcome).toEqual({ status: 404, body: null });
      await expectClaimUntouched(assignment.id, claim.id);
      // 被冒用的那张也不动：它属于别的单，不是这次提交的目标。
      await expectClaimUntouched(other.id, foreign.id);
    },
  );

  it.each(
    allMaliciousStrings.flatMap((malicious) =>
      CLAIM_INTENTS.map(
        (intent) => [intent, malicious.label, malicious.value] as const,
      ),
    ),
  )("%s 恶意 claimId（%s）：400 或 404、不 500、不查库、不落库、响应不回显", async (intent, _label, value) => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedOpenClaim(marketplace);
    const spy = spyOnListByAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const outcome = await runAssignmentAction(
      action,
      assignmentActionArgs(
        assignment.id,
        claimResponseForm(intent, value),
        { Cookie: cookie },
      ),
    );

    expect([400, 404]).toContain(outcome.status);
    // claimId 形状不对时不查库（isPlausibleId 在 listByAssignment 之前）。
    expect(spy).not.toHaveBeenCalled();
    await expectClaimUntouched(assignment.id, claim.id);
    // 400 响应只带固定错误码，不回显提交的 claimId。
    if (value.trim() !== "") {
      expect(JSON.stringify(outcome.body)).not.toContain(
        JSON.stringify(value).slice(1, -1),
      );
    }
  });

  // nonStrings 在 FormData 里的三种形态（表单值只可能是字符串或 File）：
  // 缺字段（null / undefined）、File 值、重复字段（「只有一个合法值的
  // 数组 [uuid]」——getAll 取到两个相同的合法值，只取第一个就会落库）。
  it.each(
    (
      [
        ["缺字段", (fd: FormData) => fd],
        [
          "File 值",
          (fd: FormData) =>
            fd.set(
              "claimId",
              new File(["x"], "claim.txt", { type: "text/plain" }),
            ),
        ],
        [
          "重复字段（同一个合法值两遍）",
          (fd: FormData, claimId: string) => {
            fd.append("claimId", claimId);
            fd.append("claimId", claimId);
          },
        ],
      ] as const
    ).flatMap(([shape, build]) =>
      CLAIM_INTENTS.map((intent) => [intent, shape, build] as const),
    ),
  )("%s claimId 是非字符串（%s）：400、不查库、不落库", async (intent, _shape, build) => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedOpenClaim(marketplace);
    const spy = spyOnListByAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = claimResponseForm(intent);
    fd.delete("claimId");
    build(fd, claim.id);

    const outcome = await runAssignmentAction(
      action,
      assignmentActionArgs(assignment.id, fd, { Cookie: cookie }),
    );

    expect(outcome).toEqual({ status: 400, body: { intentError: true } });
    // 形状没过就不查库。
    expect(spy).not.toHaveBeenCalled();
    await expectClaimUntouched(assignment.id, claim.id);
  });

  it("重复的 claimId（两个都是合法值）：400、不落库——改成 fd.get 只取第一个就会落库", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedOpenClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const intent of CLAIM_INTENTS) {
      const fd = claimResponseForm(intent, claim.id);
      fd.append("claimId", claim.id);

      const outcome = await runAssignmentAction(
        action,
        assignmentActionArgs(assignment.id, fd, { Cookie: cookie }),
      );

      expect(outcome).toEqual({ status: 400, body: { intentError: true } });
    }
    await expectClaimUntouched(assignment.id, claim.id);
  });

  it.each([
    ["acceptWarrantyClaim", "acceptWarrantyClaim"],
    ["refuseWarrantyClaim", "refuseWarrantyClaim"],
    ["acceptWarrantyClaim", "refuseWarrantyClaim"],
  ] as const)(
    "Claim 已不是 open（先 %s 再 %s）：409 { warrantyClaimConflict, intent }，不改写已落库的回应",
    async (first, second) => {
      const { action, commitLogin, marketplace } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const { assignment, claim } = await seedOpenClaim(marketplace);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      await action(
        assignmentActionArgs(
          assignment.id,
          claimResponseForm(first, claim.id),
          { Cookie: cookie },
        ),
      );
      const afterFirst = (await claimsOf(assignment.id))[0]!;

      // 重复提交（页面过期）：把时钟拨过回应时刻，确认 respondedAt 没被改写。
      workerRouteState.clock!.advance(60_000);
      const result = (await action(
        assignmentActionArgs(
          assignment.id,
          claimResponseForm(second, claim.id),
          { Cookie: cookie },
        ),
      )) as { data: unknown; init: ResponseInit };

      expect(result.init.status).toBe(409);
      // 专用键，不用 conflict：组件见到 conflict 会另显示整单级的通用文案。
      expect(result.data).toEqual({
        warrantyClaimConflict: true,
        intent: second,
      });
      const afterSecond = (await claimsOf(assignment.id))[0]!;
      expect(afterSecond.status).toBe(afterFirst.status);
      expect(afterSecond.respondedAt).toEqual(afterFirst.respondedAt);
    },
  );

  it("查库次数：一次 action 只调一次 listByAssignment（核对归属之后才交给 Core）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedOpenClaim(marketplace);
    const spy = spyOnListByAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    await action(
      assignmentActionArgs(
        assignment.id,
        claimResponseForm("acceptWarrantyClaim", claim.id),
        { Cookie: cookie },
      ),
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(assignment.id);
  });
});

/** 已验收的单上由 requester-1 发起、再由原 Worker（worker-1）接受的
 *  一张 Claim（status accepted，返修中）。 */
async function seedAcceptedClaim(marketplace: Marketplace) {
  const { assignment, claim } = await seedOpenClaim(marketplace);
  await workerRouteState.warrantyClaims!.accept(
    assignment.workerId,
    claim.id,
  );
  return { assignment, claim };
}

/** 这张 Claim 还没提交返修：还在这个单下，status 是 accepted、
 *  repairSubmittedAt 为空，接受时刻（respondedAt）没被改写。 */
async function expectClaimNotSubmitted(
  assignmentId: string,
  claimId: string,
): Promise<void> {
  const claims = await claimsOf(assignmentId);
  expect(claims.filter((claim) => claim.id === claimId)).toHaveLength(1);
  const claim = claims.find((c) => c.id === claimId)!;
  expect(claim.status).toBe("accepted");
  expect(claim.repairSubmittedAt).toBeUndefined();
}

describe("返修区块 action：提交返修（#1582）", () => {
  it("原 Worker 对 accepted 的 Claim 提交返修（2 张照片 + 说明）：302 回详情页，状态变 repairSubmitted，照片与说明落库，接受时刻不变", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const acceptedAt = (await claimsOf(assignment.id))[0]!.respondedAt;
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // 接受之后过一分钟才提交：提交时刻是新时刻，不是接受时刻。
    workerRouteState.clock!.advance(60_000);

    const result = await action(
      assignmentActionArgs(
        assignment.id,
        repairPhotoForm(claim.id),
        { Cookie: cookie },
      ),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe(
      `/worker/assignments/${assignment.id}`,
    );
    const claims = await claimsOf(assignment.id);
    expect(claims).toHaveLength(1);
    expect(claims[0]!.status).toBe("repairSubmitted");
    // 凭证落库（#2925）：两张照片的 ref 与说明原文，说明语言按内容识别
    //（英文句子 → en，不跟界面语言走）。
    expect(claims[0]!.repairPhotoRefs).toHaveLength(2);
    expect(claims[0]!.repairNote).toEqual({
      text: "Replaced the leaking tap",
      lang: "en",
    });
    expect(claims[0]!.repairSubmittedAt).toEqual(
      workerRouteState.clock!.now(),
    );
    // 接受时刻不被提交改写。
    expect(claims[0]!.respondedAt).toEqual(acceptedAt);
  });

  it("只提交不带说明（说明选填）：302，repairNote 不落库，照片照常落库", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(
        assignment.id,
        repairPhotoForm(claim.id, 2, null),
        { Cookie: cookie },
      ),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    const stored = (await claimsOf(assignment.id))[0]!;
    expect(stored.status).toBe("repairSubmitted");
    expect(stored.repairPhotoRefs).toHaveLength(2);
    expect(stored.repairNote).toBeUndefined();
  });

  it("说明只有空白：302，按没填处理（repairNote 不落库），状态照常推进", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(
        assignment.id,
        repairPhotoForm(claim.id, 2, "   "),
        { Cookie: cookie },
      ),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    const stored = (await claimsOf(assignment.id))[0]!;
    expect(stored.status).toBe("repairSubmitted");
    expect(stored.repairNote).toBeUndefined();
  });

  it("说明是中文：落库原文，语言按内容识别为 zh-CN（不跟界面语言走）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    await action(
      assignmentActionArgs(
        assignment.id,
        repairPhotoForm(claim.id, 1, "已更换漏水接头"),
        { Cookie: cookie },
      ),
    );

    expect((await claimsOf(assignment.id))[0]!.repairNote).toEqual({
      text: "已更换漏水接头",
      lang: "zh-CN",
    });
  });

  // 400 的两组（#2925）：照片 0 张（必填）与超过 5 张；Claim 仍是
  // accepted、一张照片都没上传（先校验再写库）。
  it("照片 0 张：400 repairPhoto required，Claim 仍 accepted、repairPhotoRefs 为空", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(
        assignment.id,
        repairPhotoForm(claim.id, 0),
        { Cookie: cookie },
      ),
    )) as { data: { fieldErrors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.repairPhoto).toBe("required");
    expect(result.data.fieldErrors.repairNote).toBeUndefined();
    const stored = (await claimsOf(assignment.id))[0]!;
    expect(stored.status).toBe("accepted");
    expect(stored.repairPhotoRefs).toEqual([]);
    expect(stored.repairNote).toBeUndefined();
  });

  it(`照片 ${MAX_REPAIR_PHOTOS + 1} 张：400 repairPhoto tooMany，Claim 仍 accepted、repairPhotoRefs 为空`, async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(
        assignment.id,
        repairPhotoForm(claim.id, MAX_REPAIR_PHOTOS + 1),
        { Cookie: cookie },
      ),
    )) as { data: { fieldErrors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.repairPhoto).toBe("tooMany");
    const stored = (await claimsOf(assignment.id))[0]!;
    expect(stored.status).toBe("accepted");
    expect(stored.repairPhotoRefs).toEqual([]);
  });

  it("repairPhotos 条目是字符串（篡改的请求体）：400 repairPhoto invalid，Claim 仍 accepted", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = repairPhotoForm(claim.id, 0);
    fd.append("repairPhotos", "not-a-file");

    const result = (await action(
      assignmentActionArgs(assignment.id, fd, { Cookie: cookie }),
    )) as { data: { fieldErrors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.repairPhoto).toBe("invalid");
    expect((await claimsOf(assignment.id))[0]!.status).toBe("accepted");
  });

  it("说明含 TAB：400 repairNote invalidCharacters，Claim 仍 accepted、照片没上传", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(
        assignment.id,
        repairPhotoForm(claim.id, 2, "Replaced\tthe tap"),
        { Cookie: cookie },
      ),
    )) as { data: { fieldErrors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.repairNote).toBe("invalidCharacters");
    expect(result.data.fieldErrors.repairPhoto).toBeUndefined();
    const stored = (await claimsOf(assignment.id))[0]!;
    expect(stored.status).toBe("accepted");
    expect(stored.repairPhotoRefs).toEqual([]);
  });

  it("说明超过 500 字符：400 repairNote tooLong，Claim 仍 accepted", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(
        assignment.id,
        repairPhotoForm(claim.id, 2, "a".repeat(MAX_CLAIM_DESCRIPTION_LENGTH + 1)),
        { Cookie: cookie },
      ),
    )) as { data: { fieldErrors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.repairNote).toBe("tooLong");
    expect((await claimsOf(assignment.id))[0]!.status).toBe("accepted");
  });

  it("说明与照片都不合法：两个键同时报，Claim 仍 accepted", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(
        assignment.id,
        repairPhotoForm(claim.id, 0, "Replaced\tthe tap"),
        { Cookie: cookie },
      ),
    )) as { data: { fieldErrors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.repairPhoto).toBe("required");
    expect(result.data.fieldErrors.repairNote).toBe("invalidCharacters");
    expect((await claimsOf(assignment.id))[0]!.status).toBe("accepted");
  });

  it("跨站 POST（外站 Origin）：403（页面与 .data），Claim 不变", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const suffix of ["", ".data"]) {
      const outcome = await runAssignmentAction(
        action,
        assignmentActionArgs(
          assignment.id,
          claimResponseForm("submitWarrantyRepair", claim.id),
          { Cookie: cookie, Origin: "https://evil.example" },
          suffix,
        ),
      );

      expect(outcome).toEqual({ status: 403, body: null });
    }
    await expectClaimNotSubmitted(assignment.id, claim.id);
  });

  it.each(
    // Operator 两档（finance / general）各一次；general 账号这里现建。
    [
      ["requester-1"],
      ["operator-1"],
      ["operator-2"],
    ] as const,
  )("%s 提交：403（页面与 .data），Claim 不变", async (userId) => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "operator-2",
      phone: "+64210000005",
      role: "operator",
      operatorPermission: "general",
    });
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), userId);

    for (const suffix of ["", ".data"]) {
      const outcome = await runAssignmentAction(
        action,
        assignmentActionArgs(
          assignment.id,
          claimResponseForm("submitWarrantyRepair", claim.id),
          { Cookie: cookie },
          suffix,
        ),
      );

      expect(outcome).toEqual({ status: 403, body: null });
    }
    await expectClaimNotSubmitted(assignment.id, claim.id);
  });

  it("别的 Worker 提交：404（不泄露该单是否存在），Claim 不变", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    for (const suffix of ["", ".data"]) {
      const outcome = await runAssignmentAction(
        action,
        assignmentActionArgs(
          assignment.id,
          claimResponseForm("submitWarrantyRepair", claim.id),
          { Cookie: cookie },
          suffix,
        ),
      );

      expect(outcome).toEqual({ status: 404, body: null });
    }
    await expectClaimNotSubmitted(assignment.id, claim.id);
  });

  it("claimId 属于同一 Worker 的另一张单：404，两张 Claim 都不变", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const { assignment: other, claim: foreign } =
      await seedAcceptedClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const outcome = await runAssignmentAction(
      action,
      assignmentActionArgs(
        assignment.id,
        claimResponseForm("submitWarrantyRepair", foreign.id),
        { Cookie: cookie },
      ),
    );

    expect(outcome).toEqual({ status: 404, body: null });
    await expectClaimNotSubmitted(assignment.id, claim.id);
    // 被冒用的那张也不动：它属于别的单，不是这次提交的目标。
    await expectClaimNotSubmitted(other.id, foreign.id);
  });

  it.each(
    allMaliciousStrings.map(
      (malicious) => [malicious.label, malicious.value] as const,
    ),
  )("恶意 claimId（%s）：400 或 404、不 500、不查库、不落库、响应不回显", async (_label, value) => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const spy = spyOnListByAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const outcome = await runAssignmentAction(
      action,
      assignmentActionArgs(
        assignment.id,
        claimResponseForm("submitWarrantyRepair", value),
        { Cookie: cookie },
      ),
    );

    expect([400, 404]).toContain(outcome.status);
    // claimId 形状不对时不查库（isPlausibleId 在 listByAssignment 之前）。
    expect(spy).not.toHaveBeenCalled();
    await expectClaimNotSubmitted(assignment.id, claim.id);
    // 400 响应只带固定错误码，不回显提交的 claimId。
    if (value.trim() !== "") {
      expect(JSON.stringify(outcome.body)).not.toContain(
        JSON.stringify(value).slice(1, -1),
      );
    }
  });

  // nonStrings 在 FormData 里的三种形态（表单值只可能是字符串或 File）：
  // 缺字段（null / undefined）、File 值、重复字段（「只有一个合法值的
  // 数组 [uuid]」——getAll 取到两个相同的合法值，只取第一个就会落库）。
  it.each(
    [
      ["缺字段", (fd: FormData) => fd],
      [
        "File 值",
        (fd: FormData) =>
          fd.set(
            "claimId",
            new File(["x"], "claim.txt", { type: "text/plain" }),
          ),
      ],
      [
        "重复字段（同一个合法值两遍）",
        (fd: FormData, claimId: string) => {
          fd.append("claimId", claimId);
          fd.append("claimId", claimId);
        },
      ],
    ] as const,
  )("claimId 是非字符串（%s）：400、不查库、不落库", async (_shape, build) => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const spy = spyOnListByAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = claimResponseForm("submitWarrantyRepair");
    fd.delete("claimId");
    build(fd, claim.id);

    const outcome = await runAssignmentAction(
      action,
      assignmentActionArgs(assignment.id, fd, { Cookie: cookie }),
    );

    expect(outcome).toEqual({ status: 400, body: { intentError: true } });
    // 形状没过就不查库。
    expect(spy).not.toHaveBeenCalled();
    await expectClaimNotSubmitted(assignment.id, claim.id);
  });

  it("重复的 claimId（两个都是合法值）：400、不落库——改成 fd.get 只取第一个就会落库", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = claimResponseForm("submitWarrantyRepair", claim.id);
    fd.append("claimId", claim.id);

    const outcome = await runAssignmentAction(
      action,
      assignmentActionArgs(assignment.id, fd, { Cookie: cookie }),
    );

    expect(outcome).toEqual({ status: 400, body: { intentError: true } });
    await expectClaimNotSubmitted(assignment.id, claim.id);
  });

  it("Claim 还是 open（没接受）时提交：409 { warrantyClaimConflict, intent }，Claim 仍是 open", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedOpenClaim(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(
        assignment.id,
        repairPhotoForm(claim.id),
        { Cookie: cookie },
      ),
    )) as { data: unknown; init: ResponseInit };

    expect(result.init.status).toBe(409);
    // 专用键，不用 conflict：组件见到 conflict 会另显示整单级的通用文案。
    expect(result.data).toEqual({
      warrantyClaimConflict: true,
      intent: "submitWarrantyRepair",
    });
    await expectClaimUntouched(assignment.id, claim.id);
  });

  it.each([
    // 拒绝从 open 起步，提交从 accepted 起步：先把 Claim 推进到不再是
    // accepted 的状态。
    ["被拒绝过", seedOpenClaim, "refuseWarrantyClaim"],
    ["提交过一次", seedAcceptedClaim, "submitWarrantyRepair"],
  ] as const)("Claim 已不是 accepted（%s）：409 { warrantyClaimConflict, intent }，不改写已落库的状态与时间", async (_first, seed, first) => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seed(marketplace);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    await action(
      assignmentActionArgs(
        assignment.id,
        first === "submitWarrantyRepair"
          ? repairPhotoForm(claim.id)
          : claimResponseForm(first, claim.id),
        { Cookie: cookie },
      ),
    );
    const afterFirst = (await claimsOf(assignment.id))[0]!;

    // 重复提交（页面过期）：把时钟拨过第一次的时刻，确认时间没被改写。
    workerRouteState.clock!.advance(60_000);
    const result = (await action(
      assignmentActionArgs(
        assignment.id,
        repairPhotoForm(claim.id),
        { Cookie: cookie },
      ),
    )) as { data: unknown; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({
      warrantyClaimConflict: true,
      intent: "submitWarrantyRepair",
    });
    const afterSecond = (await claimsOf(assignment.id))[0]!;
    expect(afterSecond.status).toBe(afterFirst.status);
    expect(afterSecond.respondedAt).toEqual(afterFirst.respondedAt);
    expect(afterSecond.repairSubmittedAt).toEqual(afterFirst.repairSubmittedAt);
    // 已落库的凭证不被重复提交改写。
    expect(afterSecond.repairPhotoRefs).toEqual(afterFirst.repairPhotoRefs);
    expect(afterSecond.repairNote).toEqual(afterFirst.repairNote);
  });

  it("查库次数：一次 action 只调一次 listByAssignment（核对归属之后才交给 Core）", async () => {
    const { action, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment, claim } = await seedAcceptedClaim(marketplace);
    const spy = spyOnListByAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    await action(
      assignmentActionArgs(
        assignment.id,
        repairPhotoForm(claim.id),
        { Cookie: cookie },
      ),
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(assignment.id);
  });
});

/** 页面测试用的一条 Claim（loader 下发的形状；状态用宽串）。 */
const OPEN_CLAIM_VIEW: WarrantyClaimView = {
  id: "claim-1",
  status: "open",
  raisedAt: "10 Jan 2027, 9:00 pm",
  description: { text: "The shelf is loose.", lang: "en" },
  // 没提交过返修：照片空列表、没有说明（loader 对 open 的 Claim 就这么下发）。
  repairPhotos: [],
};

const ZH_OPEN_CLAIM_VIEW: WarrantyClaimView = {
  id: "claim-1",
  status: "open",
  raisedAt: "2027年1月10日 21:00",
  description: { text: "层板松了。", lang: "zh-CN" },
  repairPhotos: [],
};

/** 返修区块的标记：从区块标题起到下一张卡片（或页面末尾）为止。标题
 *  必须恰好出现一次（「区块存在且唯一」），取不到时断言失败。 */
function warrantyBlock(html: string, title: string): string {
  const heading = `<h3 class="text-base font-semibold">${title}</h3>`;
  expect(html.split(heading), `返修区块标题「${title}」要恰好一个`).toHaveLength(2);
  const start = html.indexOf(heading);
  const rest = html.slice(start + heading.length);
  const nextCard = rest.indexOf('<div class="bg-card');
  return nextCard === -1 ? rest : rest.slice(0, nextCard);
}

/** 区块里指定 intent 的 <form> 块：按隐藏字段过滤（接受与拒绝两个表单
 *  只差 intent，整段 HTML 搜字区分不了，#1101）。 */
function claimForms(html: string, intent: ClaimIntent): string[] {
  return (html.match(/<form[\s\S]*?<\/form>/g) ?? []).filter((form) =>
    form.includes(`name="intent" value="${intent}"`),
  );
}

/** 文本恰为 text 的元素个数（按元素断言文案，不在整段 HTML 里搜字）。 */
function elementCount(html: string, tag: string, text: string): number {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [
    ...html.matchAll(new RegExp(`<${tag}\\b[^>]*>${escaped}</${tag}>`, "g")),
  ].length;
}

/** 接受 / 拒绝入口不在：先确认区块在（标题唯一），再断言两个按钮和两个
 *  表单都是 0。accepted 的 Claim 另带提交返修的表单（#1582），所以这里
 *  不断言「区块里没有表单」；该没有表单的状态由 expectNoSubmitControl 管。 */
function expectNoResponseControls(html: string, title: string): void {
  const block = warrantyBlock(html, title);
  expect(buttonTagsByName(block, "Accept repair")).toHaveLength(0);
  expect(buttonTagsByName(block, "Refuse")).toHaveLength(0);
  expect(buttonTagsByName(block, "接受返修")).toHaveLength(0);
  expect(buttonTagsByName(block, "拒绝")).toHaveLength(0);
  expect(claimForms(block, "acceptWarrantyClaim")).toHaveLength(0);
  expect(claimForms(block, "refuseWarrantyClaim")).toHaveLength(0);
}

/** 提交返修入口不在（#1582）：先确认区块在（标题唯一），再断言没有
 *  「Submit repair」「提交返修」按钮和带 submitWarrantyRepair 的表单。
 *  withForms（默认 true）时还断言区块里没有任何表单；open 的 Claim 自带
 *  回应的两个表单，要传 false。 */
function expectNoSubmitControl(
  html: string,
  title: string,
  withForms = true,
): void {
  const block = warrantyBlock(html, title);
  if (withForms) {
    expect(formTags(block)).toHaveLength(0);
  }
  expect(claimForms(block, "submitWarrantyRepair")).toHaveLength(0);
  expect(buttonTagsByName(block, "Submit repair")).toHaveLength(0);
  expect(buttonTagsByName(block, "提交返修")).toHaveLength(0);
}

describe("/worker/assignments/:assignmentId 页面：返修区块（#1569）", () => {
  it("open Claim（en）：区块只有一个，显示状态、发起时间、说明和「Accept repair」「Refuse」两个按钮", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "en",
      warrantyClaims: [OPEN_CLAIM_VIEW],
    });
    // 先确认页面主体渲染出来了（否定断言不空过）。
    expect(html).toContain("<h1");
    const block = warrantyBlock(html, "Warranty Claim");

    expect(elementCount(block, "span", "Status")).toBe(1);
    expect(
      elementCount(block, "span", "Waiting for your response"),
    ).toBe(1);
    expect(elementCount(block, "h4", "What needs fixing")).toBe(1);
    expect(elementCount(block, "p", "The shelf is loose.")).toBe(1);
    expect(block).toContain("Requested on ");
    expect(elementCount(block, "span", "10 Jan 2027, 9:00 pm")).toBe(1);
    // 说明与界面语言相同：没有译文，不显示「Show original」。
    expect(block).not.toContain("Show original");

    const acceptForms = claimForms(block, "acceptWarrantyClaim");
    const refuseForms = claimForms(block, "refuseWarrantyClaim");
    expect(acceptForms).toHaveLength(1);
    expect(refuseForms).toHaveLength(1);
    for (const form of [acceptForms[0]!, refuseForms[0]!]) {
      expect(formTags(form)[0]).toContain('method="post"');
      expect(form).toContain('type="hidden"');
      expect(form).toContain('name="claimId"');
      expect(form).toContain('value="claim-1"');
    }
    // 按钮各一个，各自在自己的表单里；接受是 primary，拒绝是 secondary。
    expect(buttonTagsByName(acceptForms[0]!, "Accept repair")).toHaveLength(1);
    expect(buttonTagsByName(refuseForms[0]!, "Refuse")).toHaveLength(1);
    expect(buttonTagsByName(acceptForms[0]!, "Refuse")).toHaveLength(0);
    expect(buttonTagsByName(refuseForms[0]!, "Accept repair")).toHaveLength(0);
    // open 的 Claim 还不能提交返修（#1582）。
    expectNoSubmitControl(html, "Warranty Claim", false);
  });

  it("说明语言与界面语言不同（带译文）：显示译文、机器翻译标记和「Show original」展开的原文", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "en",
      warrantyClaims: [
        {
          ...OPEN_CLAIM_VIEW,
          description: { text: "层板松了。", lang: "zh-CN" },
          translated: "The shelf is loose.",
        },
      ],
    });
    const block = warrantyBlock(html, "Warranty Claim");

    expect(elementCount(block, "p", "The shelf is loose.")).toBe(1);
    expect(elementCount(block, "p", "层板松了。")).toBe(1);
    expect(block).toContain("Show original");
    expect(buttonTagsByName(block, "Accept repair")).toHaveLength(1);
  });

  it("accepted（返修中）：状态「Repair in progress」，两个回应按钮消失，换成照片（必填）+ 说明（选填）的返修表单", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "en",
      warrantyClaims: [{ ...OPEN_CLAIM_VIEW, status: "accepted" }],
    });
    const block = warrantyBlock(html, "Warranty Claim");

    expect(elementCount(block, "span", "Repair in progress")).toBe(1);
    expectNoResponseControls(html, "Warranty Claim");
    expect(block).toContain("The shelf is loose.");
    // 提交返修（#2925）：区块里只有这一个表单，multipart（带文件），
    // 带隐藏的 intent 与这张 Claim 的 id；不再有单独的「Submit repair」
    // 按钮——按钮在表单里。
    const forms = claimForms(block, "submitWarrantyRepair");
    expect(forms).toHaveLength(1);
    expect(formTags(block)).toHaveLength(1);
    expect(formTags(forms[0]!)[0]).toContain('method="post"');
    // Form 的 encType 在静态标记里保持 JSX 属性名的大小写。
    expect(formTags(forms[0]!)[0]).toContain('encType="multipart/form-data"');
    expect(forms[0]).toContain('type="hidden"');
    expect(forms[0]).toContain('name="claimId"');
    expect(forms[0]).toContain('value="claim-1"');
    // 照片字段（必填、可多选的文件控件）与说明字段（textarea）各一个。
    const photoInputs = forms[0]!.match(/<input[^>]*name="repairPhotos"[^>]*>/g);
    expect(photoInputs).toHaveLength(1);
    expect(photoInputs![0]).toContain("required");
    expect(photoInputs![0]).toContain("multiple");
    const noteFields = forms[0]!.match(/<textarea[^>]*name="repairNote"/g);
    expect(noteFields).toHaveLength(1);
    expect(noteFields![0]).not.toContain("required");
    expect(elementCount(block, "label", "Repair photos")).toBe(1);
    expect(elementCount(block, "label", "Repair note")).toBe(1);
    expect(buttonTagsByName(forms[0]!, "Submit repair")).toHaveLength(1);
    expect(buttonTagsByName(block, "Submit repair")).toHaveLength(1);
    // 没撞 409 时不显示两种冲突提示。
    expect(block).not.toContain("be submitted right now");
    expect(block).not.toContain("has already been answered");
  });

  it("accepted 且 actionData 带 repairPhoto=notImage：照片字段旁显示伪装图片的专属文案（en）", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "en",
      warrantyClaims: [{ ...OPEN_CLAIM_VIEW, status: "accepted" }],
      actionData: { fieldErrors: { repairPhoto: "notImage" } },
    });
    const block = warrantyBlock(html, "Warranty Claim");

    // 按元素断言（#1101）：错误文案是照片字段旁唯一的 <p>。
    expect(
      elementCount(
        block,
        "p",
        "The file must be a JPG, PNG, WebP or HEIC image.",
      ),
    ).toBe(1);
    // 篡改码 invalid 的旧文案不出现。
    expect(elementCount(block, "p", "The photo field is invalid.")).toBe(0);
  });

  it("zh-CN 的 accepted 带 repairPhoto=notImage：显示「文件必须是 JPG、PNG、WebP 或 HEIC 图片。」", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "zh-CN",
      warrantyClaims: [{ ...ZH_OPEN_CLAIM_VIEW, status: "accepted" }],
      actionData: { fieldErrors: { repairPhoto: "notImage" } },
    });
    const block = warrantyBlock(html, "返修");

    expect(
      elementCount(block, "p", "文件必须是 JPG、PNG、WebP 或 HEIC 图片。"),
    ).toBe(1);
    expect(elementCount(block, "p", "照片字段无效。")).toBe(0);
  });

  it("refused（已拒绝返修）：状态「Warranty Claim refused」，两个按钮消失", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "en",
      warrantyClaims: [{ ...OPEN_CLAIM_VIEW, status: "refused" }],
    });

    expect(
      elementCount(warrantyBlock(html, "Warranty Claim"), "span", "Warranty Claim refused"),
    ).toBe(1);
    expectNoResponseControls(html, "Warranty Claim");
    expectNoSubmitControl(html, "Warranty Claim");
  });

  it("zh-CN 的 open Claim：标题「返修」、状态「等待你回应」、按钮「接受返修」「拒绝」", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "zh-CN",
      warrantyClaims: [ZH_OPEN_CLAIM_VIEW],
    });
    const block = warrantyBlock(html, "返修");

    expect(elementCount(block, "span", "状态")).toBe(1);
    expect(elementCount(block, "span", "等待你回应")).toBe(1);
    expect(elementCount(block, "h4", "需要返修的问题")).toBe(1);
    expect(block).toContain("发起时间：");
    expect(elementCount(block, "span", "2027年1月10日 21:00")).toBe(1);
    expect(buttonTagsByName(block, "接受返修")).toHaveLength(1);
    expect(buttonTagsByName(block, "拒绝")).toHaveLength(1);
    expect(claimForms(block, "acceptWarrantyClaim")).toHaveLength(1);
    expect(claimForms(block, "refuseWarrantyClaim")).toHaveLength(1);
    // open 的 Claim 还不能提交返修（#1582）。
    expectNoSubmitControl(html, "返修", false);
    // zh-CN 的文案里没有英文残留。
    expect(block).not.toContain("Warranty Claim");
    expect(block).not.toContain("Accept repair");
  });

  it("zh-CN 的 accepted：状态「返修中」，没有回应按钮，换成照片（必填）+ 说明（选填）的返修表单", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "zh-CN",
      warrantyClaims: [{ ...ZH_OPEN_CLAIM_VIEW, status: "accepted" }],
    });
    const block = warrantyBlock(html, "返修");

    expect(elementCount(block, "span", "返修中")).toBe(1);
    expectNoResponseControls(html, "返修");
    const forms = claimForms(block, "submitWarrantyRepair");
    expect(forms).toHaveLength(1);
    expect(forms[0]).toContain('value="claim-1"');
    expect(forms[0]!.match(/<input[^>]*name="repairPhotos"[^>]*>/g)).toHaveLength(1);
    expect(forms[0]!.match(/<input[^>]*name="repairPhotos"[^>]*>/g)![0]).toContain(
      "required",
    );
    expect(forms[0]!.match(/<textarea[^>]*name="repairNote"/g)).toHaveLength(1);
    expect(elementCount(block, "label", "返修照片")).toBe(1);
    expect(elementCount(block, "label", "返修说明")).toBe(1);
    expect(buttonTagsByName(forms[0]!, "提交返修")).toHaveLength(1);
    expect(buttonTagsByName(block, "提交返修")).toHaveLength(1);
    expect(buttonTagsByName(block, "Submit repair")).toHaveLength(0);
  });

  it("zh-CN 的 repairSubmitted：卡片列出自己交的返修照片与说明，没有再交一次的表单", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "zh-CN",
      warrantyClaims: [
        {
          ...ZH_OPEN_CLAIM_VIEW,
          status: "repairSubmitted",
          repairPhotos: [{ src: "/photos/ref-a" }, { src: "/photos/ref-b" }],
          repairNote: { text: "已更换漏水接头", lang: "zh-CN" },
        },
      ],
    });
    const block = warrantyBlock(html, "返修");

    // 照片按 <img> 断言：恰好 2 张，src 都以 /photos/ 开头，alt 都是
    // 「返修照片」。
    const imgs = [...block.matchAll(/<img\b[^>]*>/g)].map((m) => m[0]);
    expect(imgs).toHaveLength(2);
    for (const img of imgs) {
      expect(img).toMatch(/src="\/photos\//);
      expect(img).toContain('alt="返修照片"');
    }
    expect(elementCount(block, "h4", "已提交的返修照片")).toBe(1);
    expect(elementCount(block, "h4", "返修说明")).toBe(1);
    expect(elementCount(block, "p", "已更换漏水接头")).toBe(1);
    expectNoSubmitControl(html, "返修");
  });

  it("旧数据（input 必填之前）的 repairSubmitted 没有照片和说明：照常渲染，不出照片区，也没有再交一次的表单（#2926）", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "zh-CN",
      warrantyClaims: [{ ...ZH_OPEN_CLAIM_VIEW, status: "repairSubmitted" }],
    });
    const block = warrantyBlock(html, "返修");

    expect(block).not.toMatch(/<img\b/);
    expect(elementCount(block, "h4", "已提交的返修照片")).toBe(0);
    expectNoSubmitControl(html, "返修");
  });

  it("zh-CN 的 refused：状态「已拒绝返修」，没有按钮", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "zh-CN",
      warrantyClaims: [{ ...ZH_OPEN_CLAIM_VIEW, status: "refused" }],
    });

    expect(
      elementCount(warrantyBlock(html, "返修"), "span", "已拒绝返修"),
    ).toBe(1);
    expectNoResponseControls(html, "返修");
    // 已结束的 Claim 也没有提交返修的入口（#1582）：区块里没有任何表单。
    expectNoSubmitControl(html, "返修");
  });

  it("没有 Claim（未进质保期或还没人发起）：不渲染返修区块", async () => {
    const { Page } = await loadAssignment();

    for (const lang of ["en", "zh-CN"] as const) {
      const html = renderPage(Page, { status: "accepted", lang });

      // 先确认页面主体渲染出来了，再断言返修区块不存在。
      expect(html).toContain("<h1");
      expect(html).not.toContain(">Warranty Claim</h3>");
      expect(html).not.toContain(">返修</h3>");
      expect(buttonTagsByName(html, "Accept repair")).toHaveLength(0);
    }
  });

  it("已结束的和 open 的各一张：都列出，只有 open 的那张带按钮", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "en",
      warrantyClaims: [
        { ...OPEN_CLAIM_VIEW, id: "claim-0", status: "closed", description: { text: "Door hinge.", lang: "en" } },
        { ...OPEN_CLAIM_VIEW, id: "claim-1" },
      ],
    });
    const block = warrantyBlock(html, "Warranty Claim");

    expect(block.match(/<li\b/g)).toHaveLength(2);
    expect(elementCount(block, "span", "Warranty Claim closed")).toBe(1);
    expect(elementCount(block, "span", "Waiting for your response")).toBe(1);
    expect(block).toContain("Door hinge.");
    expect(elementCount(block, "p", "The shelf is loose.")).toBe(1);
    // 先确认回应入口恰好一组（在 open 那张里），再断言它不在已结束的那张里。
    const acceptForms = claimForms(block, "acceptWarrantyClaim");
    expect(acceptForms).toHaveLength(1);
    expect(acceptForms[0]).toContain('value="claim-1"');
    const [closedItem, openItem] = block.match(/<li\b[\s\S]*?<\/li>/g) ?? [];
    expect(closedItem).toContain("Door hinge.");
    expect(openItem).toContain("The shelf is loose.");
    expect(claimForms(closedItem!, "acceptWarrantyClaim")).toHaveLength(0);
    expect(claimForms(closedItem!, "refuseWarrantyClaim")).toHaveLength(0);
    expect(claimForms(openItem!, "acceptWarrantyClaim")).toHaveLength(1);
    expect(claimForms(openItem!, "refuseWarrantyClaim")).toHaveLength(1);
  });

  it("回应撞上状态变化（409）：返修区块里显示专用冲突文案，不重复显示整单级的通用冲突文案", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "en",
      // 409 会强制重读 loader：重读后这张 Claim 已不是 open。
      warrantyClaims: [{ ...OPEN_CLAIM_VIEW, status: "accepted" }],
      actionData: { warrantyClaimConflict: true, intent: "acceptWarrantyClaim" },
    });
    const block = warrantyBlock(html, "Warranty Claim");

    expect(
      elementCount(
        block,
        "p",
        "This Warranty Claim has already been answered. Refresh the page to see its latest status.",
      ),
    ).toBe(1);
    // 专用文案在，再断言通用冲突文案不出现（两段重复提示）；回应的 409
    // 也不用提交返修的文案（#1582）。
    expect(
      elementCount(
        html,
        "p",
        "This assignment can no longer accept this. Please refresh the page.",
      ),
    ).toBe(0);
    expect(
      elementCount(
        html,
        "p",
        "This Warranty Claim can&#x27;t be submitted right now. Refresh the page to see its latest status.",
      ),
    ).toBe(0);
    expectNoResponseControls(html, "Warranty Claim");
    // 重读后这张 Claim 是 accepted：提交返修的入口照常在。
    expect(claimForms(block, "submitWarrantyRepair")).toHaveLength(1);
  });

  it("zh-CN 的 409：专用冲突文案是中文", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "zh-CN",
      warrantyClaims: [{ ...ZH_OPEN_CLAIM_VIEW, status: "accepted" }],
      actionData: { warrantyClaimConflict: true, intent: "refuseWarrantyClaim" },
    });

    expect(
      elementCount(
        warrantyBlock(html, "返修"),
        "p",
        "这张返修申请已经回应过了，刷新页面查看最新状态。",
      ),
    ).toBe(1);
    // 回应的 409 不用提交返修的文案。
    expect(elementCount(html, "p", "这张返修申请现在不能提交，刷新页面查看最新状态。")).toBe(0);
  });

  // 提交返修（#1582，#1487 拆 1/2）：只有 accepted 的 Claim 带入口；
  // 409 的文案按 intent 选。
  it.each([
    // 撇号在渲染结果里是 &#x27;（renderToStaticMarkup 转义）。
    ["repairSubmitted", "Repair submitted, waiting for the requester&#x27;s review"],
    ["refused", "Warranty Claim refused"],
    ["closed", "Warranty Claim closed"],
  ] as const)(
    "%s 的 Claim：状态照常显示，没有「Submit repair」的按钮和表单",
    async (status, statusText) => {
      const { Page } = await loadAssignment();

      const html = renderPage(Page, {
        status: "accepted",
        lang: "en",
        warrantyClaims: [{ ...OPEN_CLAIM_VIEW, status }],
      });

      expect(
        elementCount(warrantyBlock(html, "Warranty Claim"), "span", statusText),
      ).toBe(1);
      expectNoSubmitControl(html, "Warranty Claim");
    },
  );

  it("zh-CN 的 repairSubmitted：状态「已提交返修，等待对方确认」，没有按钮", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "zh-CN",
      warrantyClaims: [{ ...ZH_OPEN_CLAIM_VIEW, status: "repairSubmitted" }],
    });

    expect(
      elementCount(
        warrantyBlock(html, "返修"),
        "span",
        "已提交返修，等待对方确认",
      ),
    ).toBe(1);
    expectNoSubmitControl(html, "返修");
    expectNoResponseControls(html, "返修");
  });

  it("zh-CN 的 closed：状态名是「返修申请已关闭」，不再是「返修申请已结束」", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "zh-CN",
      warrantyClaims: [{ ...ZH_OPEN_CLAIM_VIEW, status: "closed" }],
    });
    const block = warrantyBlock(html, "返修");

    expect(elementCount(block, "span", "返修申请已关闭")).toBe(1);
    expect(elementCount(block, "span", "返修申请已结束")).toBe(0);
  });

  it("提交返修撞上状态变化（409）：显示提交专用的冲突文案，不显示「已经回应过」和整单级的通用冲突文案", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "en",
      // 409 会强制重读 loader：重读后这张 Claim 已不是 accepted。
      warrantyClaims: [{ ...OPEN_CLAIM_VIEW, status: "repairSubmitted" }],
      actionData: { warrantyClaimConflict: true, intent: "submitWarrantyRepair" },
    });
    const block = warrantyBlock(html, "Warranty Claim");

    expect(
      elementCount(
        block,
        "p",
        "This Warranty Claim can&#x27;t be submitted right now. Refresh the page to see its latest status.",
      ),
    ).toBe(1);
    expect(
      elementCount(
        block,
        "p",
        "This Warranty Claim has already been answered. Refresh the page to see its latest status.",
      ),
    ).toBe(0);
    expect(
      elementCount(
        html,
        "p",
        "This assignment can no longer accept this. Please refresh the page.",
      ),
    ).toBe(0);
    // 区块只有一个：专用文案不会被渲染两遍。
    expect(warrantyBlock(html, "Warranty Claim")).toBe(block);
    expectNoSubmitControl(html, "Warranty Claim");
  });

  it("zh-CN 的提交 409：专用冲突文案是中文，不用「已经回应过」", async () => {
    const { Page } = await loadAssignment();

    const html = renderPage(Page, {
      status: "accepted",
      lang: "zh-CN",
      warrantyClaims: [{ ...ZH_OPEN_CLAIM_VIEW, status: "repairSubmitted" }],
      actionData: { warrantyClaimConflict: true, intent: "submitWarrantyRepair" },
    });

    expect(
      elementCount(
        warrantyBlock(html, "返修"),
        "p",
        "这张返修申请现在不能提交，刷新页面查看最新状态。",
      ),
    ).toBe(1);
    expect(elementCount(html, "p", "这张返修申请已经回应过了，刷新页面查看最新状态。")).toBe(0);
  });
});

// No-show 种子（#2550 建的，#2622 的申诉用例复用）：把一张已抢的单直接
// 推到 withdrawn + noShowAt（判定时刻 12 Jan 2027, 9:30 am NZDT）。
const T_NO_SHOW = new Date("2027-01-11T20:30:00Z"); // 12 Jan 2027, 9:30 am NZDT

async function seedNoShow() {
  const { assignment } = await seedGrabbedAssignment();
  await workerRouteState.repo!.transitionAssignment(
    { ...assignment, status: "withdrawn", noShowAt: T_NO_SHOW },
    preconditionOf("grabbed", assignment),
  );
  return assignment;
}

// #2550 Worker 任务详情的 No-show 展示：loader 下发判定时刻串与扣分（取自
// RELIABILITY_CONFIG），页面渲染状态卡、不渲染 Check-in；截止后签到被拒
//（409 checkInPastNoShowDeadline）时显示固定提示、不显示通用冲突提示。
describe("/worker/assignments/:assignmentId：No-show 状态卡与截止后签到提示（#2550）", () => {
  it("loader：noShowAt 有值时下发判定时刻串与扣分 40、canCheckIn 为 false，时间线只到 failed 的 No-show 节点为止（#2663）", async () => {
    const { loader, commitLogin } = await loadAssignment();
    const { RELIABILITY_CONFIG } = await import("../core/reliability");
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 页面时钟拨到签到已开放（窗口 20:00Z 开始，提前 1 小时开放）：
    // canCheckIn 为 false 只能来自 noShowAt 兜底，不是签到尚未开放。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-11T19:30:00Z"));
    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    ).finally(() => vi.useRealTimers())) as {
      status: string;
      canCheckIn: boolean;
      noShowAtText: string | null;
      noShowDeduction: number | null;
      timeline: Array<{ label: string; state: string; time?: string }>;
    };

    expect(result.status).toBe("withdrawn");
    expect(result.noShowAtText).toBe("12 Jan 2027, 9:30 am");
    expect(result.noShowDeduction).toBe(RELIABILITY_CONFIG.deductions.noShow);
    expect(result.noShowDeduction).toBe(40);
    expect(result.canCheckIn).toBe(false);
    expect(result.timeline).toHaveLength(2);
    expect(result.timeline[1]).toEqual({
      label: "No-show",
      state: "failed",
      time: "12 Jan 2027, 9:30 am",
    });
  });

  it("loader：没判 No-show 时两个字段都是 null", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { noShowAtText: unknown; noShowDeduction: unknown };

    expect(result.noShowAtText).toBeNull();
    expect(result.noShowDeduction).toBeNull();
  });

  it.each([
    {
      lang: "en" as const,
      title: "Marked as No-show",
      markedAt: "Marked at",
      time: "12 Jan 2027, 9:30 am",
      checkIn: "Check in",
    },
    {
      lang: "zh-CN" as const,
      title: "已判定 No-show",
      markedAt: "判定时间",
      time: "2027年1月12日 09:30",
      checkIn: "提交签到",
    },
  ])("页面（$lang）：显示 No-show 状态卡（标题、判定时间、Reliability −40），没有 Check-in 按钮", async ({ lang, title, markedAt, time, checkIn }) => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "withdrawn",
      lang,
      // 兜底：即使 canCheckIn 误为 true，withdrawn 也不渲染 Check-in。
      canCheckIn: false,
      noShowAtText: time,
      noShowDeduction: 40,
    });

    const headings = headingTagsByName(html, 3, title);
    expect(headings).toHaveLength(1);
    const markedAtLines = [
      ...html.matchAll(/<p\b[^>]*>([^<]*)<span\b[^>]*>([^<]*)<\/span><\/p>/g),
    ].filter((m) => m[1] === markedAt);
    expect(markedAtLines).toHaveLength(1);
    expect(markedAtLines[0]![2]).toBe(time);
    expect(html.match(/<p\b[^>]*>Reliability −40<\/p>/g)).toHaveLength(1);
    expect(buttonTagsByName(html, checkIn)).toHaveLength(0);
  });

  it("页面：没判 No-show 时不渲染状态卡", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, { status: "grabbed", lang: "en" });

    expect(buttonTagsByName(html, "Check in")).toHaveLength(1);
    expect(headingTagsByName(html, 3, "Marked as No-show")).toHaveLength(0);
  });

  it.each([
    {
      lang: "en" as const,
      text: "The Check-in deadline has passed.",
      checkIn: "Check in",
    },
    {
      lang: "zh-CN" as const,
      text: "签到截止时间已过",
      checkIn: "提交签到",
    },
  ])("截止后签到被拒（409 checkInPastNoShowDeadline，$lang）：只显示固定提示，签到表单与 Check-in 按钮收起（单子仍是 grabbed），不显示通用冲突提示（#2550、#2663）", async ({ lang, text, checkIn }) => {
    const { Page } = await loadAssignment();
    const { t } = await import("../i18n");
    const html = renderPage(Page, {
      status: "grabbed",
      lang,
      actionData: { checkInPastNoShowDeadline: true },
    });

    expect(alertTexts(html)).toEqual([{ title: "", body: text }]);
    expect(html).not.toContain(t(lang, "worker.assignment.error.conflict"));
    expect(buttonTagsByName(html, checkIn)).toHaveLength(0);
    expect(html).not.toContain('value="checkIn"');
    expect(
      headingTagsByName(html, 3, t(lang, "worker.assignment.checkIn.title")),
    ).toHaveLength(0);

    // 对照：同样的 grabbed 单没有 409 时签到卡和按钮都在，上面的 0 不是空过。
    const before = renderPage(Page, { status: "grabbed", lang });
    expect(buttonTagsByName(before, checkIn)).toHaveLength(1);
    expect(
      headingTagsByName(before, 3, t(lang, "worker.assignment.checkIn.title")),
    ).toHaveLength(1);
  });
});

/** intent=raiseNoShowAppeal 的表单（#2622）：只收说明、不收照片
 *（statement 传 undefined 表示不写该字段，缺失 → required）。 */
function appealForm(statement?: FormDataEntryValue): FormData {
  const fd = new FormData();
  fd.append("intent", "raiseNoShowAppeal");
  if (statement !== undefined) {
    fd.append("noShowAppealStatement", statement);
  }
  return fd;
}

/** renderToStaticMarkup 输出里含 raiseNoShowAppeal 隐藏字段的 <form> 块
 *  （元素级断言用：详情页有多个表单，整段 HTML 搜字区分不了，写法同
 *  disputeFormBlocks）。 */
function appealFormBlocks(html: string): string[] {
  return (html.match(/<form[\s\S]*?<\/form>/g) ?? []).filter((form) =>
    form.includes('name="intent" value="raiseNoShowAppeal"'),
  );
}

describe("/worker/assignments/:assignmentId loader：No-show 申诉状态（#2622）", () => {
  it("判了 No-show 且没有申诉记录：noShowAppeal = none（读回的记录为 undefined）", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const { getServerDisputes } = await import("../core/marketplace.server");
    expect(await getServerDisputes().get(assignment.id)).toBeUndefined();

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { noShowAppeal: string };

    expect(result.noShowAppeal).toBe("none");
  });

  it("有 kind = noShow 且未裁定的记录：noShowAppeal = pending", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const { getServerDisputes } = await import("../core/marketplace.server");
    const record = await getServerDisputes().openNoShowAppeal(
      "worker-1",
      assignment.id,
      { text: "I was there, check-in kept failing.", lang: "en" },
    );
    expect(record?.kind).toBe("noShow");
    expect(record?.noShowVerdict).toBeUndefined();

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { noShowAppeal: string };

    expect(result.noShowAppeal).toBe("pending");
  });

  it("记录已裁定（noShowVerdict 有值）：noShowAppeal = resolved（按 kind 分流，不走 disputeRulingStatus）", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().openNoShowAppeal("worker-1", assignment.id, {
      text: "I was there, check-in kept failing.",
      lang: "en",
    });
    // 已裁定记录在 store 里直接写（路由读回的正是这份）。
    const resolved = await workerRouteState.disputeStore!.resolveNoShowAppeal(
      assignment.id,
      { verdict: "noShowUpheld", operatorId: "operator-1", at: T_NO_SHOW },
    );
    expect(resolved?.noShowVerdict).toBe("noShowUpheld");
    expect(resolved?.resolvedAt).toBeDefined();

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { noShowAppeal: string };

    expect(result.noShowAppeal).toBe("resolved");
  });

  it("没判 No-show（已抢、还没到截止）：noShowAppeal 也是 none", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { noShowAppeal: string; noShowAtText: string | null };

    expect(result.noShowAtText).toBeNull();
    expect(result.noShowAppeal).toBe("none");
  });
});

// 申诉期限（#2671）：loader 按判定时刻 + 7×24h 下发 appealWindowClosed，
// 页面据此把申诉表单换成「申诉期已过」说明行；期限与 Core 同一常量。
const APPEAL_WINDOW_MS = 7 * 24 * 3600_000;

describe("/worker/assignments/:assignmentId loader：申诉期限（#2671）", () => {
  async function loaderAt(time: Date) {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(time);
    return {
      result: (await loader(
        assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
      ).finally(() => vi.useRealTimers())) as {
        appealWindowClosed: boolean;
        noShowAppeal: string;
      },
      assignment,
    };
  }

  it("期限前 1 秒：appealWindowClosed = false，入口照旧（noShowAppeal = none）", async () => {
    const { result } = await loaderAt(
      new Date(T_NO_SHOW.getTime() + APPEAL_WINDOW_MS - 1000),
    );
    expect(result.appealWindowClosed).toBe(false);
    expect(result.noShowAppeal).toBe("none");
  });

  it("恰好到期（判定后 7×24h 整）：appealWindowClosed = false（严格大于）", async () => {
    const { result } = await loaderAt(
      new Date(T_NO_SHOW.getTime() + APPEAL_WINDOW_MS),
    );
    expect(result.appealWindowClosed).toBe(false);
  });

  it("过期 1 秒：appealWindowClosed = true", async () => {
    const { result } = await loaderAt(
      new Date(T_NO_SHOW.getTime() + APPEAL_WINDOW_MS + 1000),
    );
    expect(result.appealWindowClosed).toBe(true);
  });

  it("已提过申诉（pending）时不受期限影响：过期后 noShowAppeal 仍是 pending", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().openNoShowAppeal("worker-1", assignment.id, {
      text: "I was there, check-in kept failing.",
      lang: "en",
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(T_NO_SHOW.getTime() + APPEAL_WINDOW_MS + 1000));
    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    ).finally(() => vi.useRealTimers())) as {
      appealWindowClosed: boolean;
      noShowAppeal: string;
    };

    expect(result.appealWindowClosed).toBe(true);
    expect(result.noShowAppeal).toBe("pending");
  });

  it("裁定撤销（#2677 验收）：noShowOverturned = true、noShowDeduction = null（−40 不再下发）；维持裁定不变", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().openNoShowAppeal("worker-1", assignment.id, {
      text: "I was there, check-in kept failing.",
      lang: "en",
    });

    await workerRouteState.disputeStore!.resolveNoShowAppeal(assignment.id, {
      verdict: "noShowOverturned",
      operatorId: "operator-1",
      at: T_NO_SHOW,
    });
    const overturned = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as {
      noShowOverturned: boolean;
      noShowDeduction: number | null;
      noShowAppeal: string;
    };
    expect(overturned.noShowOverturned).toBe(true);
    expect(overturned.noShowDeduction).toBeNull();
    expect(overturned.noShowAppeal).toBe("resolved");

    // 对照：维持裁定（扣分成立）时照旧下发 −40（同一 repo 再种一张单，
    // Dispute 记录按 Assignment 分开，互不影响）
    const assignment2 = await seedNoShow();
    const cookie2 = await commitLogin(new Request("http://x/"), "worker-1");
    await getServerDisputes().openNoShowAppeal("worker-1", assignment2.id, {
      text: "I was there, check-in kept failing.",
      lang: "en",
    });
    await workerRouteState.disputeStore!.resolveNoShowAppeal(assignment2.id, {
      verdict: "noShowUpheld",
      operatorId: "operator-1",
      at: T_NO_SHOW,
    });
    const upheld = (await loader(
      assignmentLoaderArgs(assignment2.id, { Cookie: cookie2 }),
    )) as {
      noShowOverturned: boolean;
      noShowDeduction: number | null;
    };
    expect(upheld.noShowOverturned).toBe(false);
    expect(upheld.noShowDeduction).toBe(40);
  });
});

// #2729：No-show 误判申诉成立后，时间线在 No-show 节点之后加 done 的
//「申诉成立」节点（时间为 Dispute 记录的 resolvedAt）；维持裁定或未
// 裁定（pending）时没有这个节点。节点编排走 noShowTimelineItems 纯函数。
describe("/worker/assignments/:assignmentId loader：No-show 误判成立后的时间线（#2729）", () => {
  const T_RESOLVED = new Date("2027-01-12T22:00:00Z"); // 13 Jan 2027, 11:00 am NZDT

  async function loaderAfterResolve(verdict: "noShowOverturned" | "noShowUpheld") {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().openNoShowAppeal("worker-1", assignment.id, {
      text: "I was there, check-in kept failing.",
      lang: "en",
    });
    await workerRouteState.disputeStore!.resolveNoShowAppeal(assignment.id, {
      verdict,
      operatorId: "operator-1",
      at: T_RESOLVED,
    });
    return (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { timeline: TimelineData; noShowOverturned: boolean };
  }

  it("裁定撤销：时间线是已抢单、No-show、申诉成立（done 带裁定时刻）", async () => {
    const result = await loaderAfterResolve("noShowOverturned");

    expect(result.noShowOverturned).toBe(true);
    expect(result.timeline.map((item) => item.label)).toEqual([
      "Grabbed",
      "No-show",
      "Appeal upheld",
    ]);
    expect(result.timeline.map((item) => item.state)).toEqual([
      "done",
      "failed",
      "done",
    ]);
    // 裁定时刻格式化成串下发（T_RESOLVED = 13 Jan 2027, 11:00 am NZDT）。
    expect(result.timeline[2]!.time).toBe("13 Jan 2027, 11:00 am");
    // 主线节点不回来（单子到此终止，#2663 的口径不变）。
    for (const hidden of ["Checked in", "Evidence submitted", "Accepted", "Paid out"]) {
      expect(result.timeline.some((item) => item.label === hidden)).toBe(false);
    }
  });

  it("裁定维持：时间线照旧两个节点，没有申诉成立节点", async () => {
    const result = await loaderAfterResolve("noShowUpheld");

    expect(result.noShowOverturned).toBe(false);
    expect(result.timeline).toHaveLength(2);
    expect(result.timeline.map((item) => item.label)).toEqual([
      "Grabbed",
      "No-show",
    ]);
    expect(
      result.timeline.some((item) => item.label === "Appeal upheld"),
    ).toBe(false);
  });

  it("申诉未裁定（pending）：时间线照旧两个节点，没有申诉成立节点", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().openNoShowAppeal("worker-1", assignment.id, {
      text: "I was there, check-in kept failing.",
      lang: "en",
    });

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { timeline: TimelineData };

    expect(result.timeline).toHaveLength(2);
    expect(
      result.timeline.some((item) => item.label === "Appeal upheld"),
    ).toBe(false);
  });
});

describe("/worker/assignments/:assignmentId action：No-show 申诉（#2622）", () => {
  const FIRST_STATEMENT = "I was there on time.\r\nCheck-in kept failing.";

  it("被判 No-show 提交申诉：302 回详情，记录 kind = noShow、statement 等于输入（换行归一成 LF）", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = await action(
      assignmentActionArgs(assignment.id, appealForm(FIRST_STATEMENT), {
        Cookie: cookie,
      }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect(await assignmentStatus(assignment.id)).toBe("withdrawn");
    const { getServerDisputes } = await import("../core/marketplace.server");
    const record = await getServerDisputes().get(assignment.id);
    expect(record?.kind).toBe("noShow");
    expect(record?.statement).toEqual({
      text: "I was there on time.\nCheck-in kept failing.",
      lang: "en",
    });
    expect(record?.photoRefs).toEqual([]);
  });

  it("重复提交：409 conflict，记录仍一条、statement 未被覆盖", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    await action(
      assignmentActionArgs(assignment.id, appealForm(FIRST_STATEMENT), {
        Cookie: cookie,
      }),
    );

    const second = (await action(
      assignmentActionArgs(
        assignment.id,
        appealForm("Second attempt overwrites?"),
        { Cookie: cookie },
      ),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(second.init.status).toBe(409);
    expect(second.data).toEqual({ conflict: true });
    // 不新建：记录只有一条，且第一次的说明原样保留。
    const { getServerDisputes } = await import("../core/marketplace.server");
    const record = await getServerDisputes().get(assignment.id);
    expect(record?.statement).toEqual({
      text: "I was there on time.\nCheck-in kept failing.",
      lang: "en",
    });
    expect((await workerRouteState.disputeStore!.listAll()).length).toBe(1);
  });

  it("别人的 Assignment（worker-2 的 cookie）：404，不生成 Dispute、响应不带该单内容", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const caught = await catchThrown(() =>
      action(
        assignmentActionArgs(assignment.id, appealForm("Not my appeal."), {
          Cookie: cookie,
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    const { getServerDisputes } = await import("../core/marketplace.server");
    expect(await getServerDisputes().get(assignment.id)).toBeUndefined();
    expect(JSON.stringify(caught)).not.toContain("Garden tidy-up");
  });

  it("不存在的 id：404，与「不是本人」走同一个响应（不透露存在性，#2667 验收后续）", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caughtMissing = await catchThrown(() =>
      action(
        assignmentActionArgs("nonexistent", appealForm("Anything."), {
          Cookie: cookie,
        }),
      ),
    );
    const foreignCookie = await commitLogin(new Request("http://x/"), "worker-2");
    const caughtForeign = await catchThrown(() =>
      action(
        assignmentActionArgs(assignment.id, appealForm("Anything."), {
          Cookie: foreignCookie,
        }),
      ),
    );

    expect((caughtMissing as { init?: ResponseInit }).init?.status).toBe(404);
    // 同一个响应：序列化后逐字节一致。
    expect(JSON.stringify(caughtMissing)).toBe(JSON.stringify(caughtForeign));
    const { getServerDisputes } = await import("../core/marketplace.server");
    expect(await getServerDisputes().get(assignment.id)).toBeUndefined();
  });

  it("withdrawn 但没判 No-show（Requester 取消的单）：409 conflict，不生成 Dispute", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    await workerRouteState.repo!.transitionAssignment(
      { ...assignment, status: "withdrawn" },
      preconditionOf("grabbed", assignment),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // #2686 验收：路由层的 noShowAt 前置判断要单独能抓住——这里 spy 住
    // Core 门面的 openNoShowAppeal，断言前置不满足时命令根本没被调
    //（不生成 Dispute 只能说明 store 没写，不能说明没走到 Core）。
    const { getServerDisputes } = await import("../core/marketplace.server");
    const openNoShowAppeal = vi.spyOn(
      getServerDisputes(),
      "openNoShowAppeal",
    );

    const result = (await action(
      assignmentActionArgs(assignment.id, appealForm("I was there."), {
        Cookie: cookie,
      }),
    )) as { data: { conflict: boolean }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ conflict: true });
    expect(openNoShowAppeal).not.toHaveBeenCalled();
    expect(await getServerDisputes().get(assignment.id)).toBeUndefined();
  });

  it("说明缺失：400 noShowAppealStatement required，不生成 Dispute", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      assignmentActionArgs(assignment.id, appealForm(undefined), {
        Cookie: cookie,
      }),
    )) as {
      data: { fieldErrors: Record<string, string> };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.fieldErrors.noShowAppealStatement).toBe("required");
    const { getServerDisputes } = await import("../core/marketplace.server");
    expect(await getServerDisputes().get(assignment.id)).toBeUndefined();
  });

  it.each(["tab\tinside", "nul\u0000inside"] as const)(
    "说明含控制字符（%s）：400 invalidCharacters，不生成 Dispute",
    async (statement) => {
      const { action, commitLogin } = await loadAssignment();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const assignment = await seedNoShow();
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await action(
        assignmentActionArgs(assignment.id, appealForm(statement), {
          Cookie: cookie,
        }),
      )) as {
        data: { fieldErrors: Record<string, string> };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data.fieldErrors).toEqual({
        noShowAppealStatement: "invalidCharacters",
      });
      const { getServerDisputes } = await import("../core/marketplace.server");
      expect(await getServerDisputes().get(assignment.id)).toBeUndefined();
    },
  );

  it("跨站 POST（外站 Origin）：403，不生成 Dispute", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 403 是 throw 给 ErrorBoundary 的（#226），不是 return。
    const caught = await catchThrown(() =>
      action(
        assignmentActionArgs(assignment.id, appealForm("I was there."), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    const { getServerDisputes } = await import("../core/marketplace.server");
    expect(await getServerDisputes().get(assignment.id)).toBeUndefined();
  });
});

describe("/worker/assignments/:assignmentId action：申诉期已过（#2671）", () => {
  // 拨 Core 的时钟（路由的 facade 用注入的 FakeClock，不读 vi 的假
  // Date）；页面 loader 的 appealWindowClosed 用真实 new Date()，这两个
  // 用例只走 action，不依赖 loader 的判断。
  it("过期 1 秒提交申诉：409 appealWindowClosed（表单错误，不是通用 conflict），不生成 Dispute", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    workerRouteState.clock!.set(
      new Date(T_NO_SHOW.getTime() + APPEAL_WINDOW_MS + 1000),
    );

    const result = (await action(
      assignmentActionArgs(assignment.id, appealForm("Too late."), {
        Cookie: cookie,
      }),
    )) as {
      data: { appealWindowClosed: boolean };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ appealWindowClosed: true });
    const { getServerDisputes } = await import("../core/marketplace.server");
    expect(await getServerDisputes().get(assignment.id)).toBeUndefined();
  });

  it("期限内提交申诉不受影响：302 回详情（抽掉期限检查本用例不变、上面的用例变红）", async () => {
    const { action, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    workerRouteState.clock!.set(
      new Date(T_NO_SHOW.getTime() + APPEAL_WINDOW_MS - 1000),
    );

    const result = await action(
      assignmentActionArgs(assignment.id, appealForm("Just in time."), {
        Cookie: cookie,
      }),
    );

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
  });
});

describe("/worker/assignments/:assignmentId 页面：No-show 申诉表单与「申诉处理中」（#2622）", () => {
  const CARD_TITLE = { en: "Marked as No-show", "zh-CN": "已判定 No-show" };

  it("none（刚判 No-show）：状态卡唯一，卡内申诉表单（说明 textarea + 提交按钮）各一个", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "withdrawn",
      lang: "en",
      noShowAtText: "12 Jan 2027, 9:30 am",
      noShowDeduction: 40,
    });

    // 锚定存在且唯一，再做否定断言
    expect(headingTagsByName(html, 3, CARD_TITLE.en)).toHaveLength(1);
    const forms = appealFormBlocks(html);
    expect(forms).toHaveLength(1);
    expect(
      forms[0]!.match(/<textarea\b[^>]*name="noShowAppealStatement"/g),
    ).toHaveLength(1);
    expect(buttonTagsByName(html, "Appeal (I was actually there)")).toHaveLength(1);
    // 不收照片：申诉表单里没有 photos 字段
    expect(forms[0]!).not.toContain('name="photos"');
  });

  it("pending：显示「申诉处理中」，表单消失（textarea 与按钮都没有）", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "withdrawn",
      lang: "en",
      noShowAtText: "12 Jan 2027, 9:30 am",
      noShowDeduction: 40,
      noShowAppeal: "pending",
    });

    expect(headingTagsByName(html, 3, CARD_TITLE.en)).toHaveLength(1);
    expect(elementCount(html, "p", "Appeal under review")).toBe(1);
    expect(html.match(/<textarea\b[^>]*name="noShowAppealStatement"/g)).toBeNull();
    expect(buttonTagsByName(html, "Appeal (I was actually there)")).toHaveLength(0);
    expect(appealFormBlocks(html)).toHaveLength(0);
  });

  it("resolved（已裁定）：「申诉处理中」与表单都不显示，状态卡还在", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "withdrawn",
      lang: "en",
      noShowAtText: "12 Jan 2027, 9:30 am",
      noShowDeduction: 40,
      noShowAppeal: "resolved",
    });

    expect(headingTagsByName(html, 3, CARD_TITLE.en)).toHaveLength(1);
    expect(elementCount(html, "p", "Appeal under review")).toBe(0);
    expect(html.match(/<textarea\b[^>]*name="noShowAppealStatement"/g)).toBeNull();
    expect(buttonTagsByName(html, "Appeal (I was actually there)")).toHaveLength(0);
    expect(appealFormBlocks(html)).toHaveLength(0);
  });

  it.each([
    {
      lang: "en" as const,
      label: "Explain why the No-show mark is wrong (required)",
      button: "Appeal (I was actually there)",
      pending: "Appeal under review",
    },
    {
      lang: "zh-CN" as const,
      label: "说明误判原因（必填）",
      button: "申诉（我实际到场了）",
      pending: "申诉处理中",
    },
  ])("页面（$lang）：表单文案与「申诉处理中」都按字典", async ({
    lang,
    label,
    button,
    pending,
  }) => {
    const { Page } = await loadAssignment();
    const base = {
      status: "withdrawn",
      lang,
      noShowAtText: "12 Jan 2027, 9:30 am",
      noShowDeduction: 40,
    };

    const form = renderPage(Page, { ...base, noShowAppeal: "none" });
    expect(headingTagsByName(form, 3, CARD_TITLE[lang])).toHaveLength(1);
    const forms = appealFormBlocks(form);
    expect(forms).toHaveLength(1);
    expect(forms[0]!).toContain(label);
    expect(buttonTagsByName(form, button)).toHaveLength(1);

    const waiting = renderPage(Page, { ...base, noShowAppeal: "pending" });
    expect(elementCount(waiting, "p", pending)).toBe(1);
    expect(buttonTagsByName(waiting, button)).toHaveLength(0);
  });

  it("400 noShowAppealStatement=invalidCharacters：错误文案出现在申诉说明字段旁", async () => {
    const { Page } = await loadAssignment();
    const { t } = await import("../i18n");
    const html = renderPage(Page, {
      status: "withdrawn",
      lang: "en",
      noShowAtText: "12 Jan 2027, 9:30 am",
      noShowDeduction: 40,
      actionData: {
        fieldErrors: { noShowAppealStatement: "invalidCharacters" },
      },
    });

    const message = t(
      "en",
      "worker.assignment.noShow.appeal.error.statement.invalidCharacters",
    );
    const forms = appealFormBlocks(html);
    expect(forms).toHaveLength(1);
    expect(forms[0]!).toContain(message);
    expect(forms[0]!).toContain('name="noShowAppealStatement"');
    expect(forms[0]!).toContain("text-destructive");
    expect(forms[0]!).toContain('aria-invalid="true"');
  });

  it("409 conflict：显示通用冲突提示，不显示字段错误", async () => {
    const { Page } = await loadAssignment();
    const { t } = await import("../i18n");
    const html = renderPage(Page, {
      status: "withdrawn",
      lang: "en",
      noShowAtText: "12 Jan 2027, 9:30 am",
      noShowDeduction: 40,
      actionData: { conflict: true },
    });

    // 通用冲突提示是表单外的一行 <p>（不是 Alert，#2028 行的整单级提示）。
    expect(
      elementCount(html, "p", t("en", "worker.assignment.error.conflict")),
    ).toBe(1);
  });

  it.each([
    {
      lang: "en" as const,
      closed: "The No-show appeal window has closed (appeals must be made within 7 days).",
    },
    {
      lang: "zh-CN" as const,
      closed: "No-show 申诉期已过（判定后 7 天内可申诉）",
    },
  ])("申诉期已过（$lang）：表单消失，换「申诉期已过」说明行；状态卡还在", async ({
    lang,
    closed,
  }) => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "withdrawn",
      lang,
      noShowAtText: "12 Jan 2027, 9:30 am",
      noShowDeduction: 40,
      noShowAppeal: "none",
      appealWindowClosed: true,
    });

    expect(headingTagsByName(html, 3, CARD_TITLE[lang])).toHaveLength(1);
    expect(elementCount(html, "p", closed)).toBe(1);
    expect(appealFormBlocks(html)).toHaveLength(0);
    expect(
      html.match(/<textarea\b[^>]*name="noShowAppealStatement"/g),
    ).toBeNull();
  });

  it("申诉期内（appealWindowClosed 缺省 false）：说明行不出现，表单照旧", async () => {
    const { Page } = await loadAssignment();
    const { t } = await import("../i18n");
    const html = renderPage(Page, {
      status: "withdrawn",
      lang: "en",
      noShowAtText: "12 Jan 2027, 9:30 am",
      noShowDeduction: 40,
    });

    expect(
      elementCount(
        html,
        "p",
        t("en", "worker.assignment.noShow.appeal.windowClosed"),
      ),
    ).toBe(0);
    expect(appealFormBlocks(html)).toHaveLength(1);
  });

  it("判定撤销（#2677 验收）：红色 −40 换成撤销说明行；卡标题换「已撤销」口气（#2769）", async () => {
    const { Page } = await loadAssignment();
    const { t } = await import("../i18n");
    const html = renderPage(Page, {
      status: "withdrawn",
      lang: "en",
      noShowAtText: "12 Jan 2027, 9:30 am",
      noShowDeduction: null,
      noShowOverturned: true,
    });

    // 先锚定撤销说明存在且唯一，再断言 −40 不在（断言要能失败）
    expect(
      elementCount(
        html,
        "p",
        t("en", "worker.assignment.noShow.overturned"),
      ),
    ).toBe(1);
    expect(elementCount(html, "p", "Reliability −40")).toBe(0);
    // 标题（#2769）：撤销后换成「No-show overturned」，旧标题不出现。
    expect(headingTagsByName(html, 3, "No-show overturned")).toHaveLength(1);
    expect(headingTagsByName(html, 3, CARD_TITLE.en)).toHaveLength(0);
  });

  it("维持裁定（noShowOverturned 缺省 false）：照旧显示红色 −40，撤销说明不出现", async () => {
    const { Page } = await loadAssignment();
    const { t } = await import("../i18n");
    const html = renderPage(Page, {
      status: "withdrawn",
      lang: "en",
      noShowAtText: "12 Jan 2027, 9:30 am",
      noShowDeduction: 40,
    });

    expect(elementCount(html, "p", "Reliability −40")).toBe(1);
    expect(
      elementCount(
        html,
        "p",
        t("en", "worker.assignment.noShow.overturned"),
      ),
    ).toBe(0);
  });
});

// #2729：误判成立后标题旁状态签换成「No-show 已撤销（申诉成立）」，
// 时间线 No-show 之后渲染「申诉成立」节点；维持裁定照旧。时间线节点由
// loader 算好下发，页面只渲染；徽章文案在页面里按 noShowOverturned 换。
describe("/worker/assignments/:assignmentId 页面：No-show 误判撤销状态签与申诉成立节点（#2729）", () => {
  // loader 会下发的节点（与 loader 测试同一单的形状）；页面测试只验证
  // 渲染，不重算节点。
  const OVERTURNED_TIMELINE_EN: TimelineData = [
    { label: "Grabbed", state: "done", time: "9 Jan 2027, 9:00 am" },
    { label: "No-show", state: "failed", time: "12 Jan 2027, 9:30 am" },
    { label: "Appeal upheld", state: "done", time: "13 Jan 2027, 11:00 am" },
  ];
  const OVERTURNED_TIMELINE_ZH: TimelineData = [
    { label: "已抢单", state: "done", time: "2027年1月9日 09:00" },
    { label: "已判定 No-show", state: "failed", time: "2027年1月12日 09:30" },
    { label: "申诉成立", state: "done", time: "2027年1月13日 11:00" },
  ];

  it.each([
    {
      lang: "en" as const,
      badge: "No-show overturned (appeal upheld)",
      title: "No-show overturned",
      timeline: OVERTURNED_TIMELINE_EN,
    },
    {
      lang: "zh-CN" as const,
      badge: "No-show 已撤销（申诉成立）",
      title: "No-show 已撤销",
      timeline: OVERTURNED_TIMELINE_ZH,
    },
  ])(
    "误判成立（$lang）：状态签换成撤销文案、图标是勾，卡标题换「已撤销」口气，时间线 No-show 之后是申诉成立节点（带裁定时间）",
    async ({ lang, badge, title, timeline }) => {
      const { Page } = await loadAssignment();
      const html = renderPage(Page, {
        status: "withdrawn",
        lang,
        noShowAtText: "12 Jan 2027, 9:30 am",
        noShowDeduction: null,
        noShowOverturned: true,
        timeline,
      });

      // 徽章按元素断言：h1 里恰好一个徽章、文字等于新文案
      //（h1BadgeTexts 提取徽章 span，别处的胶囊不算）。
      expect(h1BadgeTexts(html)).toEqual([badge]);
      // 图标换成 CheckCircle（#2769）：色调与 withdrawn 同为 neutral，
      // 只有图标能证明改动——徽章里要有勾的 path 与 CheckCircle 独有的
      // 圆，且没有 XCircle 的叉。
      const badges = h1Badges(html);
      expect(badges).toHaveLength(1);
      expect(badges[0]!).toContain('d="m9 12 2 2 4-4"');
      expect(badges[0]!).toContain('cx="12" cy="12" r="10"');
      expect(badges[0]!).not.toContain('d="m15 9-6 6M9 9l6 6"');
      // 卡标题换成「已撤销」口气（#2769）：恰好一个 h3，旧标题不出现。
      expect(headingTagsByName(html, 3, title)).toHaveLength(1);
      expect(headingTagsByName(html, 3, "Marked as No-show")).toHaveLength(0);
      expect(headingTagsByName(html, 3, "已判定 No-show")).toHaveLength(0);
      // 节点按元素断言：顺序与时间一一对应。
      const nodes = timelineNodes(html);
      expect(nodes.map((node) => node.label)).toEqual(
        timeline.map((item) => item.label),
      );
      expect(nodes[1]).toEqual({
        label: timeline[1]!.label,
        time: timeline[1]!.time,
      });
      expect(nodes[2]).toEqual({
        label: timeline[2]!.label,
        time: timeline[2]!.time,
      });
    },
  );

  it.each([
    {
      lang: "en" as const,
      title: "Marked as No-show",
      timeline: OVERTURNED_TIMELINE_EN.slice(0, 2),
    },
    {
      lang: "zh-CN" as const,
      title: "已判定 No-show",
      timeline: OVERTURNED_TIMELINE_ZH.slice(0, 2),
    },
  ])(
    "维持裁定（$lang，noShowOverturned 缺省 false）：状态签仍是 No-show 的灰叉、卡标题照旧，时间线没有申诉成立节点",
    async ({ lang, title, timeline }) => {
      const { Page } = await loadAssignment();
      const html = renderPage(Page, {
        status: "withdrawn",
        lang,
        noShowAtText: "12 Jan 2027, 9:30 am",
        noShowDeduction: 40,
        timeline,
      });

      expect(h1BadgeTexts(html)).toEqual(["No-show"]);
      // 图标仍是 XCircle 的叉，不是 CheckCircle 的勾（#2769 只改误判成立）。
      const badges = h1Badges(html);
      expect(badges).toHaveLength(1);
      expect(badges[0]!).toContain('d="m15 9-6 6M9 9l6 6"');
      expect(badges[0]!).not.toContain('d="m9 12 2 2 4-4"');
      // 卡标题照旧（#2769 的两个新文案都不出现）。
      expect(headingTagsByName(html, 3, title)).toHaveLength(1);
      expect(headingTagsByName(html, 3, "No-show overturned")).toHaveLength(0);
      expect(headingTagsByName(html, 3, "No-show 已撤销")).toHaveLength(0);
      const nodes = timelineNodes(html);
      expect(nodes.map((node) => node.label)).toEqual(
        timeline.map((item) => item.label),
      );
      expect(nodes.some((node) => node.label === "Appeal upheld")).toBe(false);
    },
  );
});

// #3027 被发单方取消：徽章从「Withdrawn」换成「发单方已取消」，有
// Call-out 时徽章下另起一行金额。loader 与页面两侧覆盖三种情况（签到后
// 取消 / 只 Grab 未签到取消 / 工人自己的 Abandonment 与 No-show 不变）；
// 金额口径与收入页同源——按账本实付（memo "Call-out Fee" 的本人
// PAYABLE 分录之和）求和，不按费率重算（取消后 Assignment 已 withdrawn、
// postGrabCancelSplit 的 status 守卫挡住重算路径）。
describe("/worker/assignments/:assignmentId loader：被发单方取消（#3027）", () => {
  beforeEach(() => {
    // loader 的 canCheckIn 等判定用 new Date()、Core 用 FakeClock：两边
    // 钉在同一起点（写法同免责退出的 describe）。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(workerRouteState.clock!.now());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** 本人这一单实拿的 Call-out Fee（账本实付求和，收入页口径 #2811）。 */
  async function paidCallOutFee(jobId: string): Promise<number> {
    const entries = await workerRouteState.repo!.listLedgerEntries();
    return entries
      .filter(
        (entry) =>
          entry.to === "PAYABLE:worker-1" &&
          entry.jobId === jobId &&
          entry.memo === "Call-out Fee",
      )
      .reduce((total, entry) => total + entry.amount, 0);
  }

  it("签到（带定位、窗口内）后被发单方取消：cancelledByRequester 为 true，金额是账本实付的 NZ$40.00", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace, {
      checkInInWindowWithLocation: true,
    });
    await marketplace.cancelJob("requester-1", checkedIn.jobId);

    // 造数核对：取消确实按 Call-out 结算了（快照 callOutFee 4000 分、
    // 托管净额 12000 分，取小）——页面展示的金额必须就是这笔实付，
    // 不是取消后再算出来的另一个数。
    expect(await paidCallOutFee(checkedIn.jobId)).toBe(4000);
    expect(
      (await workerRouteState.repo!.getAssignment(checkedIn.id))!.status,
    ).toBe("withdrawn");

    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as {
      cancelledByRequester: boolean;
      withdrewPenaltyFree: boolean;
      cancelledCallOutFee: string | null;
    };

    expect(result.cancelledByRequester).toBe(true);
    // 没有 withdrawnAt（#3130）：不算免责退出。
    expect(result.withdrewPenaltyFree).toBe(false);
    // 金额在服务端格式化（同 withdrawCallOutFee 的先例），en 为 NZ$40.00。
    expect(result.cancelledCallOutFee).toBe("NZ$40.00");
  });

  // #3577：Call-out 金额改按单读账本。整表读计数为 undefined（没调过）、
  // listLedgerEntriesForJob 恰好 1 次且带本 Job id；金额与首条用例同源。
  it("窄读（#3577）：Call-out 金额查账本只按本 Job 读，listLedgerEntries 0 次，金额仍是 NZ$40.00", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace, {
      checkInInWindowWithLocation: true,
    });
    await marketplace.cancelJob("requester-1", checkedIn.jobId);
    // 造数核对同首条用例：取消确实按 Call-out 结算了 4000 分。这个核对
    // 的 paidCallOutFee 自己走整表读，放在换计数代理之前。
    expect(await paidCallOutFee(checkedIn.jobId)).toBe(4000);

    // spy 挂在原 repo 上（countingProxy 不带参数），代理换进 state 后
    // loader 的 getServerRepository() 拿到的就是它。
    const repo = workerRouteState.repo!;
    const forJobSpy = vi.spyOn(repo, "listLedgerEntriesForJob");
    const counted = countingProxy(repo);
    workerRouteState.repo = counted.proxy;
    counted.reset();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as { cancelledCallOutFee: string | null };

    expect(result.cancelledCallOutFee).toBe("NZ$40.00");
    expect(counted.calls.listLedgerEntries).toBeUndefined();
    expect(forJobSpy).toHaveBeenCalledTimes(1);
    expect(forJobSpy.mock.calls[0]![0]).toBe(checkedIn.jobId);
  });

  it("只 Grab 未签到被发单方取消：cancelledByRequester 为 true，没有 Call-out 分录 → 金额为 null（只换徽章、不加行）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, assignment } = await seedGrabbedAssignment();
    await marketplace.cancelJob("requester-1", job.id);

    // 造数核对：没签到就没有 Call-out 分录（#19 的整单退款只退
    // Requester，Worker 不拿钱）。
    expect(await paidCallOutFee(job.id)).toBe(0);

    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as {
      cancelledByRequester: boolean;
      withdrewPenaltyFree: boolean;
      cancelledCallOutFee: string | null;
    };

    expect(result.cancelledByRequester).toBe(true);
    expect(result.withdrewPenaltyFree).toBe(false);
    expect(result.cancelledCallOutFee).toBeNull();
  });

  it("工人自己放弃（Abandonment）：cancelledByRequester 为 false（徽章与显示照旧）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    // FakeClock 早于开工时间：开工前放弃，Job 回 open（#629），
    // abandonedAt 有值——两种条件都把它挡在「发单方已取消」之外。
    await marketplace.abandon("worker-1", assignment.id);

    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as {
      cancelledByRequester: boolean;
      withdrewPenaltyFree: boolean;
      cancelledCallOutFee: string | null;
    };

    expect(result.cancelledByRequester).toBe(false);
    expect(result.withdrewPenaltyFree).toBe(false);
    expect(result.cancelledCallOutFee).toBeNull();
  });

  it("No-show 后发单方整单取消（ADR 0022）：cancelledByRequester 为 false（No-show 的显示不变）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const assignment = await seedNoShow();
    // 真实流程（#2602）：withdrawn + noShowAt 的行整单取消，Assignment
    // 原样保留 noShowAt、Job 转 cancelled——这时不能改叫「发单方已取消」。
    await marketplace.cancelJob("requester-1", assignment.jobId);
    expect(
      (await workerRouteState.repo!.getJob(assignment.jobId))!.status,
    ).toBe("cancelled");

    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as {
      status: string;
      cancelledByRequester: boolean;
      withdrewPenaltyFree: boolean;
      cancelledCallOutFee: string | null;
    };

    expect(result.status).toBe("withdrawn");
    expect(result.cancelledByRequester).toBe(false);
    expect(result.withdrewPenaltyFree).toBe(false);
    expect(result.cancelledCallOutFee).toBeNull();
  });

  it("免责退出（withdrawAfterRejectedVariation）后 Job 也是 cancelled：withdrewPenaltyFree 为 true、cancelledByRequester 为 false（withdrawnAt 守卫），金额是账本实付的 NZ$40.00（#3130）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 带定位、窗口内签到：免责退出会付 Call-out（#403）、Job 也转
    // cancelled——没有 withdrawnAt 守卫的话，这个用例会被误标成
    // 「发单方已取消」并显示金额，正好锁住守卫。
    const checkedIn = await seedSecuredCheckedInAssignment(marketplace, {
      checkInInWindowWithLocation: true,
    });
    await marketplace.proposeVariation("worker-1", checkedIn.id, {
      amount: 5000,
      note: { text: "Tap replacement", lang: "en" },
    });
    await marketplace.rejectVariation("requester-1", checkedIn.id);
    await marketplace.withdrawAfterRejectedVariation("worker-1", checkedIn.id);

    // 造数核对：免责退出同样付了 Call-out、Job 同样是 cancelled——
    // 下面的 withdrewPenaltyFree / 金额只能来自 withdrawnAt 分支，
    // 不是数据缺条件。
    expect(await paidCallOutFee(checkedIn.jobId)).toBe(4000);
    expect(
      (await workerRouteState.repo!.getJob(checkedIn.jobId))!.status,
    ).toBe("cancelled");

    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const result = (await loader(
      assignmentLoaderArgs(checkedIn.id, { Cookie: cookie }),
    )) as {
      status: string;
      cancelledByRequester: boolean;
      withdrewPenaltyFree: boolean;
      cancelledCallOutFee: string | null;
    };

    expect(result.status).toBe("withdrawn");
    // withdrawnAt 守卫分开两类 withdrawn（#3130）：免责退出不算
    // 「发单方已取消」，换「已免责退出 · 工单已取消」。
    expect(result.cancelledByRequester).toBe(false);
    expect(result.withdrewPenaltyFree).toBe(true);
    // 金额与账本实付（上面的 paidCallOutFee = 4000）、收入页同源。
    expect(result.cancelledCallOutFee).toBe("NZ$40.00");
  });
});

describe("/worker/assignments/:assignmentId 页面：被发单方取消（#3027）", () => {
  it.each([
    {
      lang: "en" as const,
      badge: "Cancelled by requester",
      callOut: "Call-out Fee NZ$40.00 credited to your earnings",
    },
    {
      lang: "zh-CN" as const,
      badge: "发单方已取消",
      callOut: "Call-out Fee：NZ$40.00 已计入收入",
    },
  ])(
    "签到后被发单方取消（$lang）：徽章换「发单方已取消」、徽章下另起一行 Call-out 金额，外观仍是 withdrawn 的灰叉",
    async ({ lang, badge, callOut }) => {
      const { Page } = await loadAssignment();
      const html = renderPage(Page, {
        status: "withdrawn",
        lang,
        cancelledByRequester: true,
        cancelledCallOutFee: "NZ$40.00",
      });

      expect(h1BadgeTexts(html)).toEqual([badge]);
      // Call-out 行按元素断言（不在整段 HTML 里搜字），恰有一行。
      expect(paragraphTagsByText(html, callOut)).toHaveLength(1);
      // 「另起一行」的位置：这一行在状态徽章所在的 h1 之后。
      const h1 = /<h1\b[\s\S]*?<\/h1>/.exec(html)?.[0] ?? "";
      expect(html.indexOf(callOut)).toBeGreaterThan(html.indexOf(h1));
      // 紧贴徽章（浏览器验收 R5-05）：Call-out 行在 PageHeader 标题列里、
      // 「查看聊天记录 / 返回我的工单」两个按钮之前，不被按钮隔开。
      const backHref = html.indexOf('href="/worker/assignments"');
      const chatHref = html.search(/href="\/assignments\/[^"]+\/chat"/);
      expect(backHref).toBeGreaterThan(-1);
      expect(chatHref).toBeGreaterThan(-1);
      expect(html.indexOf(callOut)).toBeLessThan(backHref);
      expect(html.indexOf(callOut)).toBeLessThan(chatHref);
      // 外观不变：只换文案，图标仍是 withdrawn 的 XCircle 灰叉
      //（区分方式同 #2769）。
      const badges = h1Badges(html);
      expect(badges).toHaveLength(1);
      expect(badges[0]!).toContain('d="m15 9-6 6M9 9l6 6"');
      expect(badges[0]!).not.toContain('d="m9 12 2 2 4-4"');
    },
  );

  it("只 Grab 未签到被取消（金额 null）：徽章换文案，不渲染 Call-out 行", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "withdrawn",
      lang: "en",
      cancelledByRequester: true,
      cancelledCallOutFee: null,
    });

    expect(h1BadgeTexts(html)).toEqual(["Cancelled by requester"]);
    expect(
      paragraphTagsByText(
        html,
        "Call-out Fee NZ$40.00 credited to your earnings",
      ),
    ).toHaveLength(0);
    expect(html).not.toContain("credited to your earnings");
  });

  it.each([
    { lang: "en" as const, badge: "Withdrawn" },
    { lang: "zh-CN" as const, badge: "已退出" },
  ])(
    "非发单方取消（$lang）：cancelledByRequester 为 false 时徽章照旧（Abandonment / No-show 的显示不变）",
    async ({ lang, badge }) => {
      const { Page } = await loadAssignment();
      const html = renderPage(Page, {
        status: "withdrawn",
        lang,
      });

      expect(h1BadgeTexts(html)).toEqual([badge]);
      expect(html).not.toContain("credited to your earnings");
      expect(html).not.toContain("已计入收入");
    },
  );
});

describe("/worker/assignments/:assignmentId 页面：免责退出且 Job 已取消（#3130）", () => {
  it.each([
    {
      lang: "en" as const,
      badge: "Withdrawn without penalty · Job cancelled",
      callOut: "Call-out Fee NZ$40.00 credited to your earnings",
    },
    {
      lang: "zh-CN" as const,
      badge: "已免责退出 · 工单已取消",
      callOut: "Call-out Fee：NZ$40.00 已计入收入",
    },
  ])(
    "免责退出且 Job 已取消（$lang）：徽章换「已免责退出 · 工单已取消」、徽章下另起一行 Call-out 金额，外观仍是 withdrawn 的灰叉",
    async ({ lang, badge, callOut }) => {
      const { Page } = await loadAssignment();
      const html = renderPage(Page, {
        status: "withdrawn",
        lang,
        withdrewPenaltyFree: true,
        cancelledCallOutFee: "NZ$40.00",
      });

      expect(h1BadgeTexts(html)).toEqual([badge]);
      // Call-out 行按元素断言（不在整段 HTML 里搜字），恰有一行，
      // 文案与金额同 #3027 被发单方取消（同一行文案、同一金额来源）。
      expect(paragraphTagsByText(html, callOut)).toHaveLength(1);
      // 「另起一行」的位置：这一行在状态徽章所在的 h1 之后。
      const h1 = /<h1\b[\s\S]*?<\/h1>/.exec(html)?.[0] ?? "";
      expect(html.indexOf(callOut)).toBeGreaterThan(html.indexOf(h1));
      // 外观不变：只换文案，图标仍是 withdrawn 的 XCircle 灰叉。
      const badges = h1Badges(html);
      expect(badges).toHaveLength(1);
      expect(badges[0]!).toContain('d="m15 9-6 6M9 9l6 6"');
      expect(badges[0]!).not.toContain('d="m9 12 2 2 4-4"');
    },
  );

  it("免责退出、只 Grab 未签到（金额 null）：徽章换文案，不渲染 Call-out 行", async () => {
    const { Page } = await loadAssignment();
    const html = renderPage(Page, {
      status: "withdrawn",
      lang: "en",
      withdrewPenaltyFree: true,
      cancelledCallOutFee: null,
    });

    expect(h1BadgeTexts(html)).toEqual([
      "Withdrawn without penalty · Job cancelled",
    ]);
    expect(
      paragraphTagsByText(
        html,
        "Call-out Fee NZ$40.00 credited to your earnings",
      ),
    ).toHaveLength(0);
    expect(html).not.toContain("credited to your earnings");
  });

  it.each([
    { lang: "en" as const, badge: "Withdrawn" },
    { lang: "zh-CN" as const, badge: "已退出" },
  ])(
    "非免责退出（$lang）：withdrewPenaltyFree 为 false 时徽章照旧（Abandonment / No-show 的显示不变）",
    async ({ lang, badge }) => {
      const { Page } = await loadAssignment();
      const html = renderPage(Page, {
        status: "withdrawn",
        lang,
      });

      expect(h1BadgeTexts(html)).toEqual([badge]);
      expect(html).not.toContain("Withdrawn without penalty · Job cancelled");
      expect(html).not.toContain("已免责退出");
    },
  );
});
