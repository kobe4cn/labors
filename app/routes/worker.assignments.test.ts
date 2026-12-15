// /worker/assignments（Worker「我的工单」列表，#300）的 loader 契约：
// 未登录 302 到 /login、Requester / Operator 403（布局 loader 与页面
// loader 并行跑，本页必须自己挡，app/routes.ts 注释；页面与 .data 请求
// 都测）；只列本人的 Assignment 并按进行中 / 已完成分组，行字段逐个
// 下发（id / title / status / isDelivery（#1063，送货类 checkedIn 的
// 徽章换取货文案），不带 evidence 里的照片 ref、备注与定位），
// 两组各自按 grabbedAt 倒序。#334：另下发本人的未结 Recovery 余额
//（recoveryOutstanding，只这一个数字，不下发账本条目或余额表）。
// #808：标题按阅读者语言带译文（translatedTitle；同语言 / 没配 Key /
// 翻译失败都不带、显示原标题），中间字段 titleLang 不下发。
// #1570：有 open 状态 Warranty Claim 的行加 hasOpenWarrantyClaim: true
//（其余行不写这个键），Claim 只按 Worker 一次查回、次数不随单数增长。
// mock 夹具见 app/test/worker-routes.ts，
// 状态推进走 marketplace 命令（grab → checkIn → evidence → accept）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/worker.assignments";
import { RecordingTranslator } from "../core/fakes/translation";
import { InMemoryWarrantyClaimStore } from "../core/warranty-claim";
import { countingProxy } from "../test/counting-proxy";
import {
  catchThrown,
  resetWorkerRouteState,
  saveWorkerBankAccountFixture,
  seedOpenJob,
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
  const checkedIn = await marketplace.checkIn("worker-1", grabbed.id, {
    beforePhotos: [withCapture(PHOTO)],
  });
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

  it("loader 返回的 key 只多 recoveryOutstanding 一个数字字段，不下发账本条目或余额表", async () => {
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

  it("Translator 抛错：loader 照常返回（页面 200），行只带原标题", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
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
    warn.mockRestore();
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
    await warrantyClaims.submitRepair("worker-1", repairSubmittedClaim.id);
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

  it("Claim 查询次数不随 Assignment 数量增长：1 张和 6 张已验收单（各带一张 Claim）时 store 调用相同，都是 { listByWorker: 1 }", async () => {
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
    expect(withOne.calls).toEqual({ listByWorker: 1 });
    expect(withSix.calls).toEqual({ listByWorker: 1 });
  });
});
