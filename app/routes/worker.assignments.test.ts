// /worker/assignments（Worker「我的工单」列表，#300）的 loader 契约：
// 未登录 302 到 /login、Requester / Operator 403（布局 loader 与页面
// loader 并行跑，本页必须自己挡，app/routes.ts 注释；页面与 .data 请求
// 都测）；只列本人的 Assignment 并按进行中 / 已完成分组，行字段逐个
// 下发（id / title / status / isDelivery（#1063，送货类 checkedIn 的
// 徽章换取货文案），不带 evidence 里的照片 ref、备注与定位），
// 两组各自按 grabbedAt 倒序。#334：另下发本人的未结 Recovery 余额
//（recoveryOutstanding，只这一个数字，不下发账本条目或余额表）。
// #808：标题按阅读者语言带译文（translatedTitle；同语言 / 翻译失败
//（记 `console.error`）都不带、显示原标题），中间字段 titleLang 不下发。
// #1570：有 open 状态 Warranty Claim 的行加 hasOpenWarrantyClaim: true
//（其余行不写这个键），Claim 只按 Worker 一次查回、次数不随单数增长。
// #1594：另下发 repairs——指派给本人、还在进行中（assigned / submitted）
// 的返修单，行只有 claimId / title / fee / status（不带地址和 Claim
// 说明）；只列本人的、已结束的不列，返修单也只按 Worker 查一次。
// mock 夹具见 app/test/worker-routes.ts，
// 状态推进走 marketplace 命令（grab → checkIn → evidence → accept）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PNG_BYTES } from "../test/photo-bytes";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";

import type { Route } from "./+types/worker.assignments";
import { InMemoryDisputeStore } from "../core/dispute";
import { RecordingTranslator } from "../core/fakes/translation";
import { preconditionOf } from "../core/marketplace/shared";
import { sourceHashOf } from "../core/translation";
import { InMemoryWarrantyClaimStore } from "../core/warranty-claim";
import { countingProxy } from "../test/counting-proxy";
import {
  atCheckInOpen,
  catchThrown,
  resetWorkerRouteState,
  saveWorkerBankAccountFixture,
  seedClaimedAssignment,
  seedOpenJob,
  seedOtherWorker,
  seedReassignedRepair,
  seedWorkerRouteUsers,
  snapshotOfPreset,
  workerRouteRepositoryModule,
  workerRouteMarketplaceModule,
  workerRouteState,
  workerRouteTranslationModule,
} from "../test/worker-routes";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());
// 内容翻译（#808）：translator / cache 的共享状态与重置都在
// worker-routes 夹具里（resetWorkerRouteState 默认 RecordingTranslator）。
vi.mock("../translate/translator.server", () => workerRouteTranslationModule());

beforeEach(() => {
  resetWorkerRouteState();
});

/** 列表页 loader + 登录（worker.assignments 与 session.server 同一轮）。 */
async function loadAssignments() {
  vi.resetModules();
  const { loader } = await import("./worker.assignments");
  const { commitLogin } = await import("../auth/session.server");
  const { getServerMarketplace, getServerWarrantyClaims } = await import(
    "../core/marketplace.server"
  );
  return {
    loader,
    commitLogin,
    marketplace: getServerMarketplace(),
    // #1570：造 Claim 用——resetModules 后与路由模块同一份 WarrantyClaims
    // 单例（与详情页测试同构）。
    warrantyClaims: getServerWarrantyClaims(),
  };
}

function loaderArgs(
  headers: Record<string, string> = {},
  query = "",
): Route.LoaderArgs {
  return {
    request: new Request(`http://x/worker/assignments${query}`, { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** 一张 1×1 占位照片（Before Photo / 完工照片走真实校验路径）。 */
const PHOTO = new Uint8Array([1, 2, 3]);

/**
 * 测试照片统一带拍摄时间（#666）：取 workerRouteState 时钟的当前时刻，
 * 一定在 [grabbedAt − 容差, 提交时刻 + 容差] 的核对窗口内；故意越界的
 * 用例自带对象形式，不走这里。
 */
const withCapture = (data: Uint8Array | string) => ({
  data: typeof data === "string" ? new TextEncoder().encode(data) : data,
  capturedAt: workerRouteState.clock!.now(),
});

/**
 * 一张走到 Accepted 的单（worker 抢 + 全程推进，requester 验收）：
 * 返回 Assignment id。同一用例里还有别的被抢单时传 slot 错开时间段
 *（#479：同一 Worker 抢重叠单会被拦截）。
 */
async function seedAcceptedAssignment(
  marketplace: Awaited<ReturnType<typeof loadAssignments>>["marketplace"],
  title: string,
  slot = 0,
): Promise<string> {
  const job = await seedOpenJob(workerRouteState.repo!, undefined, { slot });
  await workerRouteState.repo!.updateJob({ ...job, title });
  const grabbed = await marketplace.grab("worker-1", job.id);
  const checkedIn = await atCheckInOpen(workerRouteState.clock!, job, () =>
    marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(PHOTO)],
    }),
  );
  const submitted = await marketplace.submitCompletionEvidence(
    "worker-1",
    checkedIn.id,
    { photos: [withCapture(PHOTO), withCapture(PHOTO)], note: { text: "All done", lang: "en" } },
  );
  const accepted = await marketplace.accept("requester-1", submitted.id);
  return accepted.id;
}

describe("/worker/assignments loader：角色门禁", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { loader } = await loadAssignments();

    const caught = await catchThrown(() => loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/worker/assignments"),
    );
  });

  it("Requester 登录：403", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Operator 登录：同样 403", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const caught = await catchThrown(() =>
      loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester / Operator 用 .data 请求：同样 403", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);

    for (const userId of ["requester-1", "operator-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const args = {
        request: new Request("http://x/worker/assignments.data", {
          headers: { Cookie: cookie },
        }),
        params: {},
        context: {},
      } as Route.LoaderArgs;

      const caught = await catchThrown(() => loader(args));

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/worker/assignments loader：本人的分组列表", () => {
  it("worker-1：grabbed 在进行中、accepted 在已完成，行只有 id / title / status / isDelivery", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", open.id);
    const acceptedId = await seedAcceptedAssignment(
      marketplace,
      "House cleaning",
      1,
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as unknown as {
      inProgress: Array<Record<string, unknown>>;
      completed: Array<Record<string, unknown>>;
    };

    expect(result.inProgress).toHaveLength(1);
    expect(result.inProgress[0].id).not.toBe(acceptedId);
    expect(result.inProgress[0].title).toBe("Garden tidy-up");
    expect(result.inProgress[0].status).toBe("grabbed");
    // 夹具默认 general-repair 类目：非送货单 isDelivery 是 false（#1063）。
    expect(result.inProgress[0].isDelivery).toBe(false);
    expect(Object.keys(result.inProgress[0]).sort()).toEqual([
      "id",
      "isDelivery",
      "status",
      "title",
    ]);

    expect(result.completed).toHaveLength(1);
    expect(result.completed[0].id).toBe(acceptedId);
    expect(result.completed[0].title).toBe("House cleaning");
    expect(result.completed[0].status).toBe("accepted");
    expect(result.completed[0].isDelivery).toBe(false);
  });

  it("送货类 Job 的行带 isDelivery: true，非送货类 false（#1063）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // slot 1 错开时间窗（#479：重叠会被拦），两张都抢。
    const garden = await seedOpenJob(workerRouteState.repo!);
    const delivery = await seedOpenJob(
      workerRouteState.repo!,
      snapshotOfPreset("delivery"),
      {
        slot: 1,
        content: { title: "Timber delivery", text: "x", lang: "en" },
      },
    );
    await marketplace.grab("worker-1", garden.id);
    await marketplace.grab("worker-1", delivery.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      inProgress: Array<{ title: string; isDelivery: boolean }>;
    };

    // grabbedAt 同一时刻（marketplace 时钟固定），不依赖排序，按标题取。
    const byTitle = new Map(result.inProgress.map((row) => [row.title, row]));
    expect(byTitle.get("Timber delivery")?.isDelivery).toBe(true);
    expect(byTitle.get("Garden tidy-up")?.isDelivery).toBe(false);
  });

  it("worker-2：看不到 worker-1 的单，两组都为空", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", open.id);
    await seedAcceptedAssignment(marketplace, "House cleaning", 1);
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      inProgress: unknown[];
      completed: unknown[];
    };

    expect(result.inProgress).toEqual([]);
    expect(result.completed).toEqual([]);
  });

  it("两组各自按 grabbedAt 倒序（最新抢的在最前）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // marketplace 的 clock 固定，改不了 grabbedAt：直接用 claimJob 指定
    // 抢单时刻，第一张先抢、第二张后抢，倒序后第二张在前。
    const first = await seedOpenJob(workerRouteState.repo!);
    const firstAssignment = await workerRouteState.repo!.claimJob(
      first.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    const second = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 1,
    });
    const secondAssignment = await workerRouteState.repo!.claimJob(
      second.id,
      "worker-1",
      new Date("2027-01-10T10:00:00Z"),
    );
    expect(firstAssignment).toBeDefined();
    expect(secondAssignment).toBeDefined();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      inProgress: Array<{ id: string }>;
      completed: unknown[];
    };

    expect(result.inProgress.map((row) => row.id)).toEqual([
      secondAssignment!.id,
      firstAssignment!.id,
    ]);
    expect(result.completed).toEqual([]);
  });
});

/**
 * 直接记一条 workerId 的 Recovery 产生账（写法照 marketplace.test.ts
 * 的 oweRecovery）：loader 的余额按账本科目算，不需要走完整 Claim 流程。
 */
async function oweRecovery(workerId: string, amount: number) {
  await workerRouteState.repo!.appendLedgerEntry({
    at: new Date("2027-01-10T08:00:00Z"),
    from: `RECOVERY:${workerId}`,
    to: "GUARANTEE",
    amount,
    memo: "Recovery for warranty claim (test fixture)",
  });
}

describe("/worker/assignments loader：未结 Recovery 余额（#334）", () => {
  it("无欠款：recoveryOutstanding 为 0", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", open.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      recoveryOutstanding: number;
    };

    expect(result.recoveryOutstanding).toBe(0);
  });

  it("worker-1 欠 8_000 时本人看到 8_000，worker-2 仍是 0（不泄露别人的欠款）", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await oweRecovery("worker-1", 8_000);

    const cases: Array<[string, number]> = [
      ["worker-1", 8_000],
      ["worker-2", 0],
    ];
    for (const [userId, expected] of cases) {
      const cookie = await commitLogin(new Request("http://x/"), userId);

      const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
        recoveryOutstanding: number;
      };

      expect(result.recoveryOutstanding).toBe(expected);
    }
  });

  it("loader 返回的 key 就是这六个：recoveryOutstanding 只是一个数字字段，不下发账本条目或余额表", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await oweRecovery("worker-1", 8_000);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as Record<
      string,
      unknown
    >;

    expect(Object.keys(result).sort()).toEqual([
      "abandoned",
      "completed",
      "inProgress",
      "lang",
      "recoveryOutstanding",
      // #1594：返修分组（没有进行中的返修单时是空数组）。
      "repairs",
    ]);
    expect(typeof result.recoveryOutstanding).toBe("number");
  });

  it("Payout 扣回一部分后余额同步减少：欠 8_000、应付 12_000，扣回 6_000 后剩 2_000（验收 3）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await oweRecovery("worker-1", 8_000);
    await seedAcceptedAssignment(marketplace, "House cleaning");
    // runPayout 只给有银行账户的 Worker 建批（#1308，ADR 0015）。
    await saveWorkerBankAccountFixture(workerRouteState.repo!, "worker-1");
    await marketplace.runPayout("operator-1");
    // 扣减额 = min(8_000, floor(12_000 / 2)) = 6_000（#333）；实付 6_000。
    // 新批次的明细在批次行里（jsonb lines 为空）。
    const lines = await workerRouteState.repo!.listPayoutLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      workerId: "worker-1",
      amount: 6_000,
      recovered: 6_000,
      status: "pending",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      recoveryOutstanding: number;
    };

    expect(result.recoveryOutstanding).toBe(2_000);
  });
});

describe("/worker/assignments loader：放弃成功提示参数（#631 6/9）", () => {
  // 参数只当开关用（严格等于 "1" 才亮提示），值不回显、不落库，别的值
  // 一律视同没有——含空串与超长串。
  it.each([
    ["?abandoned=1", "1", true],
    ["缺参数", undefined, false],
    ["?abandoned=0", "0", false],
    ["?abandoned=（空串）", "", false],
    ["?abandoned=true", "true", false],
    ["?abandoned=（超长串）", "x".repeat(300), false],
  ] as const)("%s：loader 下发 abandoned=%s", async (_label, value, expected) => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const query =
      value === undefined ? "" : `?abandoned=${encodeURIComponent(value)}`;

    const result = (await loader(
      loaderArgs({ Cookie: cookie }, query),
    )) as { abandoned: boolean };

    expect(result.abandoned).toBe(expected);
  });
});

describe("/worker/assignments loader：标题译文（#808）", () => {
  it("阅读者语言与原文不同：进行中与已完成的行都带 translatedTitle，原文键仍是原标题", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", open.id);
    await seedAcceptedAssignment(marketplace, "House cleaning", 1);
    // 阅读者（worker-1）切到 zh-CN：用户偏好优先于 cookie；标题原文语言
    // 沿用描述的语言（seedOpenJob 的 description.lang 是 en）。
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      inProgress: Array<{ title: string; translatedTitle?: string }>;
      completed: Array<{ title: string; translatedTitle?: string }>;
    };

    expect(result.inProgress[0].title).toBe("Garden tidy-up");
    expect(result.inProgress[0].translatedTitle).toBe("[zh-CN] Garden tidy-up");
    expect(result.completed[0].title).toBe("House cleaning");
    expect(result.completed[0].translatedTitle).toBe("[zh-CN] House cleaning");
    // 两组逐行串行翻（#806 的 decided 评论：不用 Promise.all）。
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
      { text: "House cleaning", toLang: "zh-CN" },
    ]);
  });

  // 原文语言取 Job 的描述语言（#928 验收补测：titleLang 写死 "en" 时原
  // 用例仍绿）。
  it("原文是中文、阅读者 zh-CN：行不写 translatedTitle 键，不调用 Translator", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!, undefined, {
      content: { title: "花园修剪", text: "修剪草坪", lang: "zh-CN" },
    });
    await marketplace.grab("worker-1", open.id);
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      inProgress: Array<Record<string, unknown>>;
    };

    expect(result.inProgress[0].title).toBe("花园修剪");
    expect("translatedTitle" in result.inProgress[0]).toBe(false);
    expect(translator.calls).toHaveLength(0);
  });

  // 标题语言按标题内容单独识别（#3677，#3648 拆 2）：标题英文、描述
  // 中文的双语单，zh-CN 阅读者行带 translatedTitle（源 en、挂标记的
  // 前提）；en 阅读者不调 Translator、行不写 translatedTitle 键。
  it("标题英文、描述中文：zh-CN 阅读者以 en 标题为源翻成 zh-CN，en 阅读者不调 Translator、无 translatedTitle", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!, undefined, {
      content: { title: "Garden tidy-up", text: "修剪草坪", lang: "zh-CN" },
    });
    await marketplace.grab("worker-1", open.id);

    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const zhCookie = await commitLogin(new Request("http://x/"), "worker-1");
    const zh = (await loader(loaderArgs({ Cookie: zhCookie }))) as {
      inProgress: Array<{ title: string; translatedTitle?: string }>;
    };
    expect(zh.inProgress[0].title).toBe("Garden tidy-up");
    expect(zh.inProgress[0].translatedTitle).toBe("[zh-CN] Garden tidy-up");
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
    ]);

    await workerRouteState.repo!.updateUserLang("worker-1", "en");
    const enCookie = await commitLogin(new Request("http://x/"), "worker-1");
    const en = (await loader(loaderArgs({ Cookie: enCookie }))) as {
      inProgress: Array<Record<string, unknown>>;
    };
    expect(en.inProgress[0].title).toBe("Garden tidy-up");
    expect("translatedTitle" in en.inProgress[0]).toBe(false);
    // 调用列表仍是 zh-CN 轮的那一次：en 轮同语言、没有再调 Translator。
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
    ]);
  });

  it("Translator 抛错：loader 照常返回（页面 200），行只带原标题", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    workerRouteState.translation.translator = {
      translate: async () => {
        throw new Error("boom");
      },
    };
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", open.id);
    await seedAcceptedAssignment(marketplace, "House cleaning", 1);
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // translateContent 把翻译失败收口成 undefined，loader 不往外抛。
    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      inProgress: Array<{ title: string; translatedTitle?: string }>;
      completed: Array<{ title: string; translatedTitle?: string }>;
    };

    expect(result.inProgress[0].title).toBe("Garden tidy-up");
    expect(result.inProgress[0].translatedTitle).toBeUndefined();
    expect(result.completed[0].title).toBe("House cleaning");
    expect(result.completed[0].translatedTitle).toBeUndefined();
    // 进行中、已完成各一行标题翻译失败一次：每次恰好记一行
    // console.error，文案固定、不带正文（#1361）。
    expect(error.mock.calls).toEqual([
      ["内容翻译失败，显示原文（Error）"],
      ["内容翻译失败，显示原文（Error）"],
    ]);
    error.mockRestore();
  });

  // #2476：两组标题拼成一个数组一次批量查缓存，inProgress 与 completed
  // 都有行时查库次数仍固定为 1，且不逐条调 Translator。
  it("两组都有行且已缓存：loader 只批量查一次缓存（getManyCalls 1），译文正确落到两组各行，不调 Translator", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", open.id);
    await seedAcceptedAssignment(marketplace, "House cleaning", 1);
    // 已译的两组标题各预置进缓存。
    const titles = ["Garden tidy-up", "House cleaning"];
    const cache = workerRouteState.translation.cache!;
    for (const title of titles) {
      await cache.put(
        sourceHashOf({ text: title, lang: "en" }),
        "zh-CN",
        `[zh-CN] ${title}`,
      );
    }
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      inProgress: Array<{ title: string; translatedTitle?: string }>;
      completed: Array<{ title: string; translatedTitle?: string }>;
    };

    expect(result.inProgress[0].title).toBe("Garden tidy-up");
    expect(result.inProgress[0].translatedTitle).toBe("[zh-CN] Garden tidy-up");
    expect(result.completed[0].title).toBe("House cleaning");
    expect(result.completed[0].translatedTitle).toBe("[zh-CN] House cleaning");
    expect(cache.getManyCalls).toBe(1);
    expect(translator.calls).toHaveLength(0);
  });

  it("两组都有行且都缺译文：两组标题一起逐条串行调 Translator（maxInFlight 1）", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", open.id);
    await seedAcceptedAssignment(marketplace, "House cleaning", 1);
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    await loader(loaderArgs({ Cookie: cookie }));

    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
      { text: "House cleaning", toLang: "zh-CN" },
    ]);
    expect(translator.maxInFlight).toBe(1);
  });
});

/** loader 下发的已完成组的一行（值用宽类型，便于断言「有没有某个键」）。 */
type CompletedRow = Record<string, unknown>;

type LoadResult = Awaited<ReturnType<typeof loadAssignments>>;

describe("/worker/assignments loader：质保待处理标记（#1570）", () => {
  // 已验收的单上由 requester-1 发起一张 open 的 Claim。
  const raiseClaim = (
    warrantyClaims: LoadResult["warrantyClaims"],
    assignmentId: string,
  ) =>
    warrantyClaims.raise("requester-1", assignmentId, {
      text: "The shelf is loose.",
      lang: "en",
    });

  it("open 的 Claim：那一行带 hasOpenWarrantyClaim: true；没有 Claim、accepted、repairSubmitted、refused 的行都没有这个键", async () => {
    const { loader, commitLogin, marketplace, warrantyClaims } =
      await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // slot 0–4 错开时间窗（#479：同一 Worker 抢重叠单会被拦截）。
    const openId = await seedAcceptedAssignment(marketplace, "Open claim", 0);
    const acceptedId = await seedAcceptedAssignment(
      marketplace,
      "Accepted claim",
      1,
    );
    const repairSubmittedId = await seedAcceptedAssignment(
      marketplace,
      "Repair submitted claim",
      2,
    );
    const refusedId = await seedAcceptedAssignment(
      marketplace,
      "Refused claim",
      3,
    );
    const noClaimId = await seedAcceptedAssignment(
      marketplace,
      "No claim",
      4,
    );
    await raiseClaim(warrantyClaims, openId);
    await warrantyClaims.accept(
      "worker-1",
      (await raiseClaim(warrantyClaims, acceptedId)).id,
    );
    // submitRepair 要求 Claim 已是 accepted（直接从 open 调会抛
    // WarrantyClaimStateError），先 accept 再提交返修。
    const repairSubmittedClaim = await raiseClaim(
      warrantyClaims,
      repairSubmittedId,
    );
    await warrantyClaims.accept("worker-1", repairSubmittedClaim.id);
    await warrantyClaims.submitRepair("worker-1", repairSubmittedClaim.id, { photos: [PNG_BYTES] });
    await warrantyClaims.refuse(
      "worker-1",
      (await raiseClaim(warrantyClaims, refusedId)).id,
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as unknown as {
      completed: CompletedRow[];
    };

    // 五张单都已验收，都在已完成组；先确认目标行存在且唯一（五种行各
    // 恰好一条），再做「没有这个键」的否定断言（#1101）。
    expect(result.completed).toHaveLength(5);
    const rowOf = new Map(result.completed.map((row) => [row.id, row]));
    const respondedOrNoClaim = [
      acceptedId,
      repairSubmittedId,
      refusedId,
      noClaimId,
    ];
    for (const id of [openId, ...respondedOrNoClaim]) {
      expect(rowOf.has(id)).toBe(true);
    }
    // 待处理只认 status === "open"（不是 OPEN_WARRANTY_CLAIM_STATUSES：
    // accepted / repairSubmitted 已回应过）：整行比对，只多这一个键，
    // Claim 的说明等不下发。
    expect(rowOf.get(openId)).toEqual({
      id: openId,
      title: "Open claim",
      status: "accepted",
      isDelivery: false,
      hasOpenWarrantyClaim: true,
    });
    for (const id of respondedOrNoClaim) {
      expect(Object.hasOwn(rowOf.get(id)!, "hasOpenWarrantyClaim")).toBe(false);
    }
  });

  it("Claim 查询次数不随 Assignment 数量增长：1 张和 6 张已验收单（各带一张 Claim）时 store 调用相同，都是 { listByWorker: 1, listRepairsByWorker: 1 }（#1594 起列表页另查一次本人的返修单）", async () => {
    const storeCounted = countingProxy(
      new InMemoryWarrantyClaimStore(workerRouteState.repo!),
    );
    workerRouteState.warrantyClaimStore = storeCounted.proxy;
    const { loader, commitLogin, marketplace, warrantyClaims } =
      await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // 一张已验收的单 + 一张 open 的 Claim（slot 错开时间窗，#479）。
    const seedClaimed = async (slot: number) => {
      const id = await seedAcceptedAssignment(
        marketplace,
        `Claimed job ${slot}`,
        slot,
      );
      await raiseClaim(warrantyClaims, id);
    };
    await seedClaimed(0);

    // 造数的调用不计入：每次跑 loader 之前清零，跑完断言整份调用表。
    const countLoader = async () => {
      storeCounted.reset();
      const result = (await loader(
        loaderArgs({ Cookie: cookie }),
      )) as unknown as { completed: CompletedRow[] };
      return {
        calls: { ...storeCounted.calls },
        flagged: result.completed.filter(
          (row) => row.hasOpenWarrantyClaim === true,
        ).length,
      };
    };
    const withOne = await countLoader();
    expect(withOne.flagged).toBe(1);

    for (let slot = 1; slot < 6; slot++) {
      await seedClaimed(slot);
    }
    const withSix = await countLoader();

    expect(withSix.flagged).toBe(6);
    expect(withOne.calls).toEqual({ listByWorker: 1, listRepairsByWorker: 1 });
    expect(withSix.calls).toEqual({ listByWorker: 1, listRepairsByWorker: 1 });
  });
});

/** 返修分组用例的造数入口：先挂好 store，夹具与路由里的
 * getServerWarrantyClaimStore() 拿到的才是同一个。 */
function claimStoreForRepairs(): InMemoryWarrantyClaimStore {
  return (workerRouteState.warrantyClaimStore ??=
    new InMemoryWarrantyClaimStore(workerRouteState.repo!));
}

type RepairRow = Record<string, unknown>;

/** 以某个 Worker 打开列表页，只取返修分组的行。 */
async function loadRepairsAs(
  loader: Awaited<ReturnType<typeof loadAssignments>>["loader"],
  commitLogin: Awaited<ReturnType<typeof loadAssignments>>["commitLogin"],
  userId: string,
): Promise<RepairRow[]> {
  const cookie = await commitLogin(new Request("http://x/"), userId);
  const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
    repairs: RepairRow[];
  };
  return result.repairs;
}

const ENDED_AT = new Date("2027-01-10T07:00:00.000Z");

/** 让一张 assigned 的返修单离开进行中状态的三条路（#1594 验收标准 1：
 * 已取消、已超时、已完成）。完成要先提交再由发单方确认（store 的
 * completeRepair：返修单 submitted → completed、Claim closed）。 */
const ENDED_REPAIRS: ReadonlyArray<
  readonly [string, (claimId: string, repairId: string) => Promise<unknown>]
> = [
  [
    "cancelled",
    (_claimId, repairId) =>
      claimStoreForRepairs().releaseRepair(
        repairId,
        "cancelled",
        ENDED_AT,
        "operator-1",
      ),
  ],
  [
    "timedOut",
    (_claimId, repairId) =>
      claimStoreForRepairs().releaseRepair(repairId, "timedOut", ENDED_AT),
  ],
  [
    "completed",
    async (claimId, repairId) => {
      await claimStoreForRepairs().submitRepair(repairId, ENDED_AT);
      await claimStoreForRepairs().completeRepair(
        claimId,
        { status: "closed", closedAt: ENDED_AT },
        // 账本条目给空：这里只关心状态流转（记账在 core 测）。
        [],
      );
    },
  ],
];

describe("/worker/assignments loader：返修分组（#1594）", () => {
  it("assigned：被另派的 worker-2 拿到恰好一条，行只有 claimId / title / fee / status，不带地址和 Claim 说明（验收标准 1）", async () => {
    claimStoreForRepairs();
    const { loader, commitLogin } = await loadAssignments();
    const { claimId } = await seedReassignedRepair({
      title: "Fix kitchen tap",
      fee: 5000,
    });

    const repairs = await loadRepairsAs(loader, commitLogin, "worker-2");

    expect(repairs).toEqual([
      { claimId, title: "Fix kitchen tap", fee: 5000, status: "assigned" },
    ]);
    expect(Object.keys(repairs[0]!).sort()).toEqual([
      "claimId",
      "fee",
      "status",
      "title",
    ]);
    // 不下发的两样（先确认上面恰好一条且 claimId 对得上，再断言不出现）：
    // Job 的地址（夹具是 12 Main Street）和 Claim 说明。
    expect(JSON.stringify(repairs)).not.toContain("Main Street");
    expect(JSON.stringify(repairs)).not.toContain(
      "Tap is leaking again after the repair.",
    );
  });

  it("submitted：worker-2 提交后同一条状态变 submitted，其余字段不变（验收标准 1）", async () => {
    claimStoreForRepairs();
    const { loader, commitLogin } = await loadAssignments();
    const { claimId, repairId } = await seedReassignedRepair();
    const before = await loadRepairsAs(loader, commitLogin, "worker-2");
    expect(before).toEqual([
      { claimId, title: "Fix kitchen tap", fee: 5000, status: "assigned" },
    ]);

    await claimStoreForRepairs().submitRepair(repairId, ENDED_AT);
    const repairs = await loadRepairsAs(loader, commitLogin, "worker-2");

    expect(repairs).toEqual([
      { claimId, title: "Fix kitchen tap", fee: 5000, status: "submitted" },
    ]);
  });

  it("原 Worker（worker-1）和无关的 worker-3 拿到的都是空数组；对照：worker-2 恰好一条（验收标准 1）", async () => {
    claimStoreForRepairs();
    const { loader, commitLogin } = await loadAssignments();
    await seedReassignedRepair();
    await seedOtherWorker();

    const mine = await loadRepairsAs(loader, commitLogin, "worker-2");
    const originalWorker = await loadRepairsAs(loader, commitLogin, "worker-1");
    const unrelated = await loadRepairsAs(loader, commitLogin, "worker-3");

    expect(mine).toHaveLength(1);
    expect(originalWorker).toEqual([]);
    expect(unrelated).toEqual([]);
  });

  it.each(ENDED_REPAIRS)(
    "返修单已%s：worker-2 的返修分组为空（之前恰好一条）",
    async (_label, end) => {
      claimStoreForRepairs();
      const { loader, commitLogin } = await loadAssignments();
      const { claimId, repairId } = await seedReassignedRepair();
      const before = await loadRepairsAs(loader, commitLogin, "worker-2");
      expect(before.map((row) => row.claimId)).toEqual([claimId]);

      await end(claimId, repairId);
      const repairs = await loadRepairsAs(loader, commitLogin, "worker-2");

      expect(repairs).toEqual([]);
    },
  );

  it("没有返修单时 repairs 是空数组（分组标题不显示由渲染用例断言）", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);

    expect(await loadRepairsAs(loader, commitLogin, "worker-1")).toEqual([]);
    expect(await loadRepairsAs(loader, commitLogin, "worker-2")).toEqual([]);
  });

  it("多张返修单：最新派的在前，各带自己 Job 的标题和返修费；进行中的夹在已结束的中间也只留进行中的", async () => {
    claimStoreForRepairs();
    const { loader, commitLogin } = await loadAssignments();
    const first = await seedReassignedRepair({ title: "First repair", fee: 3000 });
    const second = await seedReassignedRepair({
      title: "Second repair",
      fee: 4000,
    });
    await claimStoreForRepairs().releaseRepair(
      second.repairId,
      "cancelled",
      ENDED_AT,
      "operator-1",
    );
    const third = await seedReassignedRepair({ title: "Third repair", fee: 6000 });

    const repairs = await loadRepairsAs(loader, commitLogin, "worker-2");

    expect(repairs).toEqual([
      { claimId: third.claimId, title: "Third repair", fee: 6000, status: "assigned" },
      { claimId: first.claimId, title: "First repair", fee: 3000, status: "assigned" },
    ]);
  });

  it("返修单的 Job 已不存在：这一条跳过，不 500，其余照常", async () => {
    const store = claimStoreForRepairs();
    // 夹具的 assignRepair 不校验 Job 存在：直接造一张指向不存在 Job 的返修单。
    const orphanClaim = await store.insert({
      assignmentId: "a-orphan",
      jobId: "job-missing",
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Orphan repair", lang: "en" },
      status: "refused",
      raisedAt: new Date("2027-01-09T01:00:00.000Z"),
      respondedAt: new Date("2027-01-09T02:00:00.000Z"),
    });
    await store.assignRepair(
      orphanClaim.id,
      ["refused"],
      { status: "reassigned" },
      {
        claimId: orphanClaim.id,
        jobId: "job-missing",
        workerId: "worker-2",
        fee: 5000,
        status: "assigned",
        assignedBy: "operator-1",
        assignedAt: new Date("2027-01-09T06:00:00.000Z"),
      },
      { jobId: "job-missing", limit: 1_000_000 },
    );
    const { loader, commitLogin } = await loadAssignments();
    const kept = await seedReassignedRepair({ title: "Kept repair" });

    const repairs = await loadRepairsAs(loader, commitLogin, "worker-2");

    // 先确认 store 里确实有两张（漏掉过滤时空数组会让下面的断言空过）。
    expect(await store.listRepairsByWorker("worker-2")).toHaveLength(2);
    expect(repairs).toEqual([
      { claimId: kept.claimId, title: "Kept repair", fee: 5000, status: "assigned" },
    ]);
  });

  it("查库次数不随返修单数量增长：1 张和 3 张时 store 调用相同，都是 { listByWorker: 1, listRepairsByWorker: 1 }，且不逐条查 Job（验收标准 2）", async () => {
    const storeCounted = countingProxy(
      new InMemoryWarrantyClaimStore(workerRouteState.repo!),
    );
    workerRouteState.warrantyClaimStore = storeCounted.proxy;
    // 标题从同一次 Promise.all 取回的 jobs 里拿：循环里不调 getJob。
    const getJob = vi.spyOn(workerRouteState.repo!, "getJob");
    const { loader, commitLogin } = await loadAssignments();
    const first = await seedReassignedRepair({ title: "Repair one" });

    // 造数的调用不计入：每次跑 loader 之前清零，跑完断言整份调用表。
    const countLoader = async () => {
      storeCounted.reset();
      getJob.mockClear();
      const repairs = await loadRepairsAs(loader, commitLogin, "worker-2");
      return {
        calls: { ...storeCounted.calls },
        claimIds: repairs.map((row) => row.claimId),
        getJobCalls: getJob.mock.calls.length,
      };
    };
    const withOne = await countLoader();

    await seedReassignedRepair({ title: "Repair two" });
    await seedReassignedRepair({ title: "Repair three" });
    const withThree = await countLoader();

    expect(withOne.claimIds).toEqual([first.claimId]);
    expect(withThree.claimIds).toHaveLength(3);
    expect(withOne.calls).toEqual({ listByWorker: 1, listRepairsByWorker: 1 });
    expect(withThree.calls).toEqual({ listByWorker: 1, listRepairsByWorker: 1 });
    expect(withOne.getJobCalls).toBe(0);
    expect(withThree.getJobCalls).toBe(0);
  });
});

describe("/worker/assignments loader：No-show 标记（#2551）", () => {
  it("noShowAt 有值的 withdrawn 行带 noShow: true，只有 abandonedAt 的行不写这个键", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // slot 错开时间窗（#479：同一 Worker 抢重叠单会被拦截）。
    const noShowJob = await seedOpenJob(workerRouteState.repo!);
    const abandonedJob = await seedOpenJob(
      workerRouteState.repo!,
      undefined,
      { slot: 1 },
    );
    const noShowAssignment = await marketplace.grab("worker-1", noShowJob.id);
    const abandonedAssignment = await marketplace.grab(
      "worker-1",
      abandonedJob.id,
    );
    // 主链路推进不到宽限截止，No-show 与 Abandonment 都按条件更新造
    // （写法同 e2e #2548 用例）：两者 status 都是 withdrawn，靠
    // noShowAt / abandonedAt 区分（GLOSSARY「Abandonment 不能叫 No-show」）。
    const noShowRow = await workerRouteState.repo!.transitionAssignment(
      { ...noShowAssignment, status: "withdrawn", noShowAt: new Date() },
      preconditionOf("grabbed", noShowAssignment),
    );
    const abandonedRow = await workerRouteState.repo!.transitionAssignment(
      { ...abandonedAssignment, status: "withdrawn", abandonedAt: new Date() },
      preconditionOf("grabbed", abandonedAssignment),
    );
    expect(noShowRow?.status).toBe("withdrawn");
    expect(abandonedRow?.status).toBe("withdrawn");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as unknown as {
      completed: Array<Record<string, unknown>>;
    };

    // 两行都归已完成组、恰好各一条（否定断言不空过，#1101），再按行
    // 断言：No-show 行只多 noShow 这一个键，Abandonment 行没有它。
    expect(result.completed).toHaveLength(2);
    const rowOf = new Map(result.completed.map((row) => [row.id, row]));
    expect(rowOf.has(noShowAssignment.id)).toBe(true);
    expect(rowOf.has(abandonedAssignment.id)).toBe(true);
    expect(rowOf.get(noShowAssignment.id)).toEqual({
      id: noShowAssignment.id,
      title: "Garden tidy-up",
      status: "withdrawn",
      isDelivery: false,
      noShow: true,
    });
    expect(
      Object.hasOwn(rowOf.get(abandonedAssignment.id)!, "noShow"),
    ).toBe(false);
  });

  it("误判申诉成立的行带 noShowOverturned: true，维持与未裁定的行不写这个键（#2730）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { getServerDisputes } = await import("../core/marketplace.server");

    // 三张单先都抢下（slot 错开时间窗，#479）再判 No-show：一次 No-show
    // 扣 40 分，判完再抢会撞 reliabilityLow（<60 拒抢）。
    const grabJob = async (slot: number) =>
      marketplace.grab(
        "worker-1",
        (await seedOpenJob(workerRouteState.repo!, undefined, { slot })).id,
      );
    const grabbed = [
      await grabJob(0),
      await grabJob(1),
      await grabJob(2),
    ];
    // No-show 按条件更新造（写法同上面的 #2551 用例：主链路推进不到
    // 宽限截止）。noShowAt 取夹具时钟的当前时刻：申诉期限按它 +7 天
    // 算，下面的申诉要在期限内。
    const markNoShow = async (assignment: (typeof grabbed)[number]) => {
      const row = await workerRouteState.repo!.transitionAssignment(
        { ...assignment, status: "withdrawn", noShowAt: workerRouteState.clock!.now() },
        preconditionOf("grabbed", assignment),
      );
      expect(row?.status).toBe("withdrawn");
      return row!;
    };
    const overturned = await markNoShow(grabbed[0]!);
    const upheld = await markNoShow(grabbed[1]!);
    const pending = await markNoShow(grabbed[2]!);
    // 造裁定（写法同详情页 #2729 的 loaderAfterResolve）：先经门面发起
    // 申诉（说明校验与 7 天期限检查走真实路径），再在 store 上落裁定。
    const appeal = (assignmentId: string) =>
      getServerDisputes().openNoShowAppeal("worker-1", assignmentId, {
        text: "I was there on time.",
        lang: "en",
      });
    await appeal(overturned.id);
    await workerRouteState.disputeStore!.resolveNoShowAppeal(overturned.id, {
      verdict: "noShowOverturned",
      operatorId: "operator-1",
      at: workerRouteState.clock!.now(),
    });
    await appeal(upheld.id);
    await workerRouteState.disputeStore!.resolveNoShowAppeal(upheld.id, {
      verdict: "noShowUpheld",
      operatorId: "operator-1",
      at: workerRouteState.clock!.now(),
    });
    await appeal(pending.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as unknown as {
      completed: Array<Record<string, unknown>>;
    };

    // 三行都归已完成组、恰好各一条（否定断言不空过，#1101）：只有误判
    // 成立的行多 noShowOverturned 这一个键，整行其余字段不变。
    expect(result.completed).toHaveLength(3);
    const rowOf = new Map(result.completed.map((row) => [row.id, row]));
    expect(rowOf.get(overturned.id)).toEqual({
      id: overturned.id,
      title: "Garden tidy-up",
      status: "withdrawn",
      isDelivery: false,
      noShow: true,
      noShowOverturned: true,
    });
    for (const id of [upheld.id, pending.id]) {
      expect(rowOf.has(id)).toBe(true);
      expect(Object.hasOwn(rowOf.get(id)!, "noShowOverturned")).toBe(false);
    }
  });

  it("Dispute 查询次数不随 No-show 行数增长：1 条和 3 条时都只调 1 次 overturnedNoShowAssignmentIds，0 条不调，全程不调 get（#2730）", async () => {
    // 计数代理要在 loadAssignments 之前换上：mock 里 getServerMarketplace
    // 与 getServerDisputes 都懒建 disputeStore（??=），先赋值才包得住。
    const storeCounted = countingProxy(
      new InMemoryDisputeStore(workerRouteState.repo!),
    );
    workerRouteState.disputeStore = storeCounted.proxy;
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 三张单先都抢下（slot 错开时间窗，#479；判 No-show 扣 40 分，判完
    // 再抢会撞 reliabilityLow）：行数按判 No-show 的先后逐步加。
    const grabbed: Awaited<ReturnType<typeof marketplace.grab>>[] = [];
    for (const slot of [0, 1, 2]) {
      const job = await seedOpenJob(workerRouteState.repo!, undefined, { slot });
      grabbed.push(await marketplace.grab("worker-1", job.id));
    }
    const markNoShow = async (assignment: (typeof grabbed)[number]) => {
      const row = await workerRouteState.repo!.transitionAssignment(
        {
          ...assignment,
          status: "withdrawn",
          noShowAt: workerRouteState.clock!.now(),
        },
        preconditionOf("grabbed", assignment),
      );
      expect(row?.status).toBe("withdrawn");
      return row!;
    };
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 造数的调用不计入：每次跑 loader 之前清零，跑完断言整份调用表
    // （整表相等同时锁住「不逐行调 get」，#1101）。
    const countLoader = async () => {
      storeCounted.reset();
      const result = (await loader(loaderArgs({ Cookie: cookie }))) as unknown as {
        completed: Array<Record<string, unknown>>;
      };
      return {
        calls: { ...storeCounted.calls },
        noShowRows: result.completed.filter((row) => row.noShow === true)
          .length,
      };
    };
    const withZero = await countLoader();
    expect(withZero.noShowRows).toBe(0);
    expect(withZero.calls).toEqual({});

    await markNoShow(grabbed[0]!);
    const withOne = await countLoader();
    expect(withOne.noShowRows).toBe(1);
    expect(withOne.calls).toEqual({ overturnedNoShowAssignmentIds: 1 });

    await markNoShow(grabbed[1]!);
    await markNoShow(grabbed[2]!);
    const withThree = await countLoader();
    expect(withThree.noShowRows).toBe(3);
    expect(withThree.calls).toEqual({ overturnedNoShowAssignmentIds: 1 });
  });
});

/** href 指到该 Assignment 的卡片链接里的状态徽章整段标记（每张卡一个
 *  徽章，先断言恰好一个再断言图标）。给 #2769 与 #3653 的渲染用例共用。 */
function cardBadge(html: string, id: string): string {
  const link = new RegExp(
    `<a[^>]*href="/worker/assignments/${id}"[\\s\\S]*?</a>`,
  ).exec(html)?.[0];
  expect(link, `card link ${id}`).toBeTruthy();
  const badge =
    /<span class="[^"]*\brounded-full\b[^"]*">[\s\S]*?<\/svg>([^<]*)<\/span>/.exec(
      link!,
    )?.[0];
  expect(badge, `badge in card ${id}`).toBeTruthy();
  return badge!;
}

// #2769：列表卡片徽章的图标按行断言（withdrawn 与 disputeResolved 色调
// 相同，只有 svg 图标不同）。render 不走 loader——直接喂 loader 会下发的
// 行形状，写法同详情页测试的 renderPage（createRoutesStub +
// renderToStaticMarkup）。
describe("/worker/assignments 页面：No-show 误判成立行的徽章图标（#2769）", () => {
  type ListRow = {
    id: string;
    title: string;
    status: string;
    isDelivery: boolean;
    noShow?: true;
    noShowOverturned?: true;
  };

  /** 渲染列表页：rows 全放进 completed 分组（withdrawn 行 loader 也落在
   *  这组，render 只验证展示）。 */
  async function renderList(completed: ListRow[]): Promise<string> {
    const { default: Page } = await import("./worker.assignments");
    const Stub = createRoutesStub([
      { id: "page", path: "/worker/assignments", Component: Page },
    ]);
    return renderToStaticMarkup(
      createElement(Stub, {
        initialEntries: ["/worker/assignments"],
        hydrationData: {
          loaderData: {
            page: {
              lang: "en" as const,
              inProgress: [],
              completed,
              abandoned: false,
              recoveryOutstanding: 0,
              repairs: [],
            },
          },
        },
      }),
    );
  }

  it("误判成立行徽章是勾（disputeResolved），只 noShow 与普通 withdrawn 行仍是叉（withdrawn）", async () => {
    const html = await renderList([
      {
        id: "a-1",
        title: "Overturned job",
        status: "withdrawn",
        isDelivery: false,
        noShow: true,
        noShowOverturned: true,
      },
      {
        id: "a-2",
        title: "No-show job",
        status: "withdrawn",
        isDelivery: false,
        noShow: true,
      },
      {
        id: "a-3",
        title: "Plain withdrawn job",
        status: "withdrawn",
        isDelivery: false,
      },
    ]);

    // 误判成立：文案不变（worker.assignments.noShowOverturned），图标是
    // CheckCircle 的勾 + 独有的圆，没有 XCircle 的叉。
    const overturned = cardBadge(html, "a-1");
    expect(overturned).toContain("No-show overturned (appeal upheld)");
    expect(overturned).toContain('d="m9 12 2 2 4-4"');
    expect(overturned).toContain('cx="12" cy="12" r="10"');
    expect(overturned).not.toContain('d="m15 9-6 6M9 9l6 6"');

    // 只 noShow（未裁定 / 维持）：文案与图标都照旧 withdrawn。
    const noShow = cardBadge(html, "a-2");
    expect(noShow).toContain("No-show");
    expect(noShow).toContain('d="m15 9-6 6M9 9l6 6"');
    expect(noShow).not.toContain('d="m9 12 2 2 4-4"');

    // 普通 withdrawn（Abandonment 退出）：照旧。
    const withdrawn = cardBadge(html, "a-3");
    expect(withdrawn).toContain("Withdrawn");
    expect(withdrawn).toContain('d="m15 9-6 6M9 9l6 6"');
    expect(withdrawn).not.toContain('d="m9 12 2 2 4-4"');
  });

  /** 卡片链接里标题那一行（标题 span + 行内徽章）的整段标记。 */
  function titleRow(html: string, id: string): string {
    const link = new RegExp(
      `<a[^>]*href="/worker/assignments/${id}"[\\s\\S]*?</a>`,
    ).exec(html)?.[0];
    expect(link, `card link ${id}`).toBeTruthy();
    const row = /<div class="[^"]*\bjustify-between\b[^"]*">([\s\S]*?)<\/div>/.exec(
      link!,
    )?.[1];
    expect(row, `title row in card ${id}`).toBeTruthy();
    return row!;
  }

  it("误判成立行的长徽章放到标题下面单独一行，不跟标题抢宽度；其余行徽章仍在标题右侧", async () => {
    const html = await renderList([
      {
        id: "a-1",
        title: "Overturned job",
        status: "withdrawn",
        isDelivery: false,
        noShow: true,
        noShowOverturned: true,
      },
      {
        id: "a-2",
        title: "No-show job",
        status: "withdrawn",
        isDelivery: false,
        noShow: true,
      },
    ]);

    // 误判成立：标题行只有标题，徽章（恰好一个）在标题行之后。
    const overturnedRow = titleRow(html, "a-1");
    expect(overturnedRow).toContain("Overturned job");
    expect(cardBadge(html, "a-1")).toContain("No-show overturned (appeal upheld)");
    expect(overturnedRow).not.toContain("rounded-full");
    expect(overturnedRow).not.toContain("No-show overturned");

    // 只 noShow：短徽章仍和标题同一行。
    const noShowRow = titleRow(html, "a-2");
    expect(noShowRow).toContain("No-show job");
    expect(noShowRow).toContain("rounded-full");
  });
});

describe("/worker/assignments loader：按工人读取 Assignment（#3364）", () => {
  it("查库次数不随全表 Assignment 数增长：加 100 条别的工人的 Assignment 后整份 repo 调用相同；整表 listAssignments 一次都不出现，listAssignmentsForWorker 恰好 1 次", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 本人一张进行中的单：两次 loader 之间本人的数据不变，只加别人的行。
    const open = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 0,
    });
    await marketplace.grab("worker-1", open.id);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 写法照 worker.jobs.test.ts 的查库次数用例（#1101）：换上
    // countingProxy 后每次跑 loader 之前清零，比较 100 条前后的整份
    // repo 调用表。
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;
    const runLoader = async () => {
      repoCounted.reset();
      return (await loader(loaderArgs({ Cookie: cookie }))) as unknown as {
        inProgress: Array<Record<string, unknown>>;
      };
    };

    const withFew = await runLoader();
    expect(withFew.inProgress).toHaveLength(1);
    const few = { ...repoCounted.calls };

    // 100 条别的工人的 Assignment（worker-2 直接走仓库层 Grab，slot
    // 错开时间窗）：页面数据与查库次数都不变。
    for (const slot of Array.from({ length: 100 }, (_, i) => i + 1)) {
      await seedClaimedAssignment(workerRouteState.repo!, slot);
    }

    const withMany = await runLoader();
    expect(withMany.inProgress).toHaveLength(1);
    const many = { ...repoCounted.calls };

    expect(many).toEqual(few);
    // #3364：本页按工人读取——整表 listAssignments 0 次，
    // listAssignmentsForWorker 恰好 1 次。
    expect(few.listAssignments).toBeUndefined();
    expect(few.listAssignmentsForWorker).toBe(1);
  });
});

// #3560 拆 4：账本改按账户读。整表读 listLedgerEntries 在 loader 里 stub
// 成抛错——再调用就直接失败；ForAccounts 恰好 1 次、只传本人一个
// RECOVERY 账户；加 100 条别的工人的分录前后余额不变（查库次数不随
// 全表分录数增长，写法照上面 #3364 的 Assignment 用例）。
describe("/worker/assignments loader：按账户读账本（#3560 拆 4）", () => {
  it("查库次数不随全表分录数增长：加 100 条别的工人的 RECOVERY 分录后 recoveryOutstanding 不变；listLedgerEntries 0 次，listLedgerEntriesForAccounts 恰好 1 次且只传本人账户", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await oweRecovery("worker-1", 8_000);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 整表读 stub 成抛错（写法照 operator.jobs.$jobId.ledger.test.ts 的
    // #3572 用例）；ForAccounts 记参数；再换 countingProxy 比较。
    const repo = workerRouteState.repo!;
    vi.spyOn(repo, "listLedgerEntries").mockImplementation(async () => {
      throw new Error("loader 不该整表读账本（#3560 拆 4）");
    });
    const forAccountsSpy = vi.spyOn(repo, "listLedgerEntriesForAccounts");
    const repoCounted = countingProxy(repo);
    workerRouteState.repo = repoCounted.proxy;
    const runLoader = async () => {
      repoCounted.reset();
      return (await loader(loaderArgs({ Cookie: cookie }))) as unknown as {
        recoveryOutstanding: number;
      };
    };

    const withFew = await runLoader();
    expect(withFew.recoveryOutstanding).toBe(8_000);
    const few = { ...repoCounted.calls };

    // 100 条别的工人的 RECOVERY 分录：worker-2 欠 100 笔，余额一个数
    // 都不变（不泄露别人的欠款，#334）。
    for (let i = 0; i < 100; i++) {
      await oweRecovery("worker-2", 1_000);
    }

    const withMany = await runLoader();
    expect(withMany.recoveryOutstanding).toBe(8_000);
    const many = { ...repoCounted.calls };
    expect(many).toEqual(few);

    expect(few.listLedgerEntries).toBeUndefined();
    // 两轮各一次，传入的都是本人一个 RECOVERY 账户。
    expect(forAccountsSpy).toHaveBeenCalledTimes(2);
    expect(forAccountsSpy.mock.calls[0]![0]).toEqual(["RECOVERY:worker-1"]);
    expect(forAccountsSpy.mock.calls[1]![0]).toEqual(["RECOVERY:worker-1"]);
  });
});

// #3653（#3641 拆 3）：Dispute 已结案（资金裁决经财务确认，resolvedAt
// 已设）的 disputed 行在 My assignments 里归已完成分组、行徽章与详情页
// 同一口径换 disputeResolved；未结案的仍在进行中、徽章仍是 In dispute。
// Assignment 仍停在 disputed（#22 决定 2A），只改显示与分组，不改状态。
describe("/worker/assignments loader：Dispute 结案徽章与分组（#3653）", () => {
  /**
   * worker-1 名下一张 disputed 单 + Dispute 记录；resolved = true 时资金
   * 裁决提交后经财务确认结案（resolvedAt 已设）。造数直接走 store 层
   *（写法同 requester.jobs.test.ts 的 seedDisputedJob，#3651）：列表徽章
   * 只看记录，不走命令层的权限判断。
   */
  async function seedDisputedAssignment(title: string, resolved: boolean) {
    const repo = workerRouteState.repo!;
    // 先建出懒加载单例，disputeStore 才有值（resetModules 后要与路由模块
    // 同一份，动态 import）。
    const { getServerDisputes } = await import("../core/marketplace.server");
    getServerDisputes();
    const store = workerRouteState.disputeStore!;
    const job = await repo.saveJob({
      requesterId: "requester-1",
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
      "worker-1",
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
      {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );
    if (disputed === undefined) {
      throw new Error("transitionAssignment(disputed) 意外返回 undefined");
    }
    await store.create({ assignmentId: claimed.id, jobId: job.id, photoRefs: [] });
    if (resolved) {
      const submittedAt = new Date("2026-12-20T08:00:00.000Z");
      await store.submitVerdict(claimed.id, {
        verdictKind: "payWorker",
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

  it("已结案的 disputed 行归已完成分组且 status 为 disputeResolved，不在进行中；未结案的仍在进行中、status 仍为 disputed", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const resolved = await seedDisputedAssignment("Resolved dispute job", true);
    const unresolved = await seedDisputedAssignment(
      "Unresolved dispute job",
      false,
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as unknown as {
      inProgress: Array<Record<string, unknown>>;
      completed: Array<Record<string, unknown>>;
    };

    // 两组恰好各一张（否定断言不空过，#1101）：结案行只在已完成组，
    // 未结案行只在进行中组，行 status 分别为 disputeResolved / disputed。
    expect(result.completed).toHaveLength(1);
    expect(result.completed[0]).toEqual({
      id: resolved.assignmentId,
      title: "Resolved dispute job",
      status: "disputeResolved",
      isDelivery: false,
    });
    expect(result.inProgress).toHaveLength(1);
    expect(result.inProgress[0]).toEqual({
      id: unresolved.assignmentId,
      title: "Unresolved dispute job",
      status: "disputed",
      isDelivery: false,
    });
    // 只改显示与分组：Assignment 状态不动（#22 决定 2A）。
    const stored = await workerRouteState.repo!.getAssignment(
      resolved.assignmentId,
    );
    expect(stored?.status).toBe("disputed");
  });

  it("Dispute 查询次数不随 disputed 行数增长：1 条和 3 条时都只调 1 次 resolvedAssignmentIds，0 条不调（#3653）", async () => {
    // 计数代理要在 loadAssignments 之后、第一次跑 loader 之前换上：
    // mock 里 getServerDisputes 懒建 disputeStore（??=），先赋值才包得住。
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const storeCounted = countingProxy(
      new InMemoryDisputeStore(workerRouteState.repo!),
    );
    workerRouteState.disputeStore = storeCounted.proxy;
    // 为计数用例造 disputed 行（repo 层直接推进，不写 Dispute 记录：
    // resolvedAssignmentIds 对没有记录的 id 返回空集合，调用本身照常
    // 计数；造数走 seedDisputedAssignment 同一条 repo 路径的简化版）。
    const seedDisputedRow = async (title: string) => {
      const repo = workerRouteState.repo!;
      const job = await repo.saveJob({
        requesterId: "requester-1",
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
        "worker-1",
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
        {
          status: "grabbed",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        },
      );
      if (disputed === undefined) {
        throw new Error("transitionAssignment(disputed) 意外返回 undefined");
      }
      return claimed.id;
    };
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 造数的调用不计入：每次跑 loader 之前清零，跑完断言整份调用表
    //（整表相等同时锁住「没有 disputed 行时不调」，#1101）。
    const countLoader = async () => {
      storeCounted.reset();
      const result = (await loader(loaderArgs({ Cookie: cookie }))) as unknown as {
        inProgress: Array<Record<string, unknown>>;
      };
      return {
        calls: { ...storeCounted.calls },
        disputedRows: result.inProgress.filter(
          (row) => row.status === "disputed",
        ).length,
      };
    };

    const withZero = await countLoader();
    expect(withZero.disputedRows).toBe(0);
    expect(withZero.calls).toEqual({});

    await seedDisputedRow("Counting dispute 1");
    const withOne = await countLoader();
    expect(withOne.disputedRows).toBe(1);
    expect(withOne.calls).toEqual({ resolvedAssignmentIds: 1 });

    await seedDisputedRow("Counting dispute 2");
    await seedDisputedRow("Counting dispute 3");
    const withThree = await countLoader();
    expect(withThree.disputedRows).toBe(3);
    expect(withThree.calls).toEqual({ resolvedAssignmentIds: 1 });
  });
});

// #3653：渲染断言（render 不走 loader，直接喂 loader 会下发的行形状，
// 写法同上面 #2769 的 renderList）：结案行在已完成分组、徽章是
// disputeResolved（文案 Resolved / 已结案，neutral 灰 + 勾），未结案行
// 在进行中分组、徽章仍是 In dispute。
describe("/worker/assignments 页面：Dispute 结案行的分组与徽章（#3653）", () => {
  type ListRow = {
    id: string;
    title: string;
    status: string;
    isDelivery: boolean;
  };

  async function renderList(
    groups: { inProgress: ListRow[]; completed: ListRow[] },
    lang: "en" | "zh-CN",
  ): Promise<string> {
    const { default: Page } = await import("./worker.assignments");
    const Stub = createRoutesStub([
      { id: "page", path: "/worker/assignments", Component: Page },
    ]);
    return renderToStaticMarkup(
      createElement(Stub, {
        initialEntries: ["/worker/assignments"],
        hydrationData: {
          loaderData: {
            page: {
              lang,
              inProgress: groups.inProgress,
              completed: groups.completed,
              abandoned: false,
              recoveryOutstanding: 0,
              repairs: [],
            },
          },
        },
      }),
    );
  }

  /** 小节标题下面的整段标记（到本节的 </section> 为止）。 */
  function sectionHtml(html: string, heading: string): string {
    const start = html.indexOf(
      `<h2 class="text-lg font-semibold">${heading}</h2>`,
    );
    expect(start, `section ${heading}`).toBeGreaterThanOrEqual(0);
    return html.slice(start, html.indexOf("</section>", start));
  }

  it("结案行的徽章是 Resolved（en）且只在已完成分组，未结案行仍是 In dispute 且只在进行中分组", async () => {
    const html = await renderList(
      {
        inProgress: [
          {
            id: "a-open",
            title: "Unresolved dispute job",
            status: "disputed",
            isDelivery: false,
          },
        ],
        completed: [
          {
            id: "a-done",
            title: "Resolved dispute job",
            status: "disputeResolved",
            isDelivery: false,
          },
        ],
      },
      "en",
    );

    // 先断言两节与两张卡都存在且唯一（否定断言不空过，#1101），再断言
    // 分组归属与徽章。
    const inProgress = sectionHtml(html, "In progress");
    const completed = sectionHtml(html, "Completed");
    expect(completed.match(/a-done/g)).toHaveLength(1);
    expect(inProgress.match(/a-open/g)).toHaveLength(1);
    // 结案行只在已完成组：进行中一节里没有它的链接。
    expect(inProgress).not.toContain('href="/worker/assignments/a-done"');
    expect(completed).not.toContain('href="/worker/assignments/a-open"');
    // 徽章文案按元素断言（#1101）：结案 Resolved（disputeResolved 的
    // neutral 外观带 bg-muted），未结案 In dispute。
    const resolvedBadge = cardBadge(completed, "a-done");
    expect(resolvedBadge).toContain("Resolved");
    expect(resolvedBadge).toContain("bg-muted");
    expect(resolvedBadge).toContain('d="m9 12 2 2 4-4"');
    const openBadge = cardBadge(inProgress, "a-open");
    expect(openBadge).toContain("In dispute");
    expect(openBadge).not.toContain("bg-muted");
  });

  it("切到中文：结案行徽章为「已结案」，未结案行仍为「Dispute 中」", async () => {
    const html = await renderList(
      {
        inProgress: [
          {
            id: "a-open",
            title: "Unresolved dispute job",
            status: "disputed",
            isDelivery: false,
          },
        ],
        completed: [
          {
            id: "a-done",
            title: "Resolved dispute job",
            status: "disputeResolved",
            isDelivery: false,
          },
        ],
      },
      "zh-CN",
    );

    const inProgress = sectionHtml(html, "进行中");
    const completed = sectionHtml(html, "已完成");
    expect(completed).toContain('href="/worker/assignments/a-done"');
    expect(inProgress).not.toContain('href="/worker/assignments/a-done"');
    const resolvedBadge = cardBadge(completed, "a-done");
    expect(resolvedBadge).toContain("已结案");
    const openBadge = cardBadge(inProgress, "a-open");
    expect(openBadge).toContain("Dispute 中");
  });
});
