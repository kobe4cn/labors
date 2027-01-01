// /worker/jobs 与 /worker 入口的 loader 契约（#235）：未登录 302 到
// /login?redirectTo=…，Requester / Operator 403（布局 loader 与页面 loader
// 并行跑，本页必须自己挡，app/routes.ts 注释）；可抢列表只含 open 单，
// 字段逐个下发，时间窗在服务端格式化成展示串，地址按查看者裁剪（Grab
// 前只有区 / 城市，#164，不下发 street / postcode），默认按开始时间升序、
// ?sort=distance 按距离由近到远（#1829，非法值回落，选择只记在 URL）；
// 每行带 requesterRating 聚合 { average, count }（#490，不带评分人 id，
// 同一 Requester 只查一次）。#808：卡片标题按阅读者语言带译文
//（translatedTitle，同语言 / 翻译失败（记 `console.error`）都不带、
// 显示原标题）。
// mock 夹具见 app/test/worker-routes.ts（写法源自 app/routes/requester.jobs.test.ts /
// requester.jobs.$jobId.test.ts）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/worker.jobs";
import type { Route as IndexRoute } from "./+types/worker.index";
import { RecordingTranslator } from "../core/fakes/translation";
import { sourceHashOf } from "../core/translation";
import type { Job } from "../core/ports";
import { roundDistanceKm } from "../core/distance-rounding";
import { EQUIPMENT_IDS } from "../core/equipment";
import { haversineKm } from "../core/geo";
import { lookupSuburb } from "../core/nz-suburbs";
import { DEFAULT_TIER_RULES } from "../core/tier";
import { sortOpenJobs } from "../worker/open-job-sort";
import { jobFitsWorkerSchedule } from "../worker/available-jobs";
import { InMemoryIdentityVerificationStore } from "../core/identity-verification";
import { formatDateTime } from "../i18n/datetime";
import { countingProxy } from "../test/counting-proxy";
import { withoutIds } from "../test/without-ids";
import {
  catchThrown,
  resetWorkerRouteState,
  saveWorkerProfileFixture,
  seedClaimedAssignment,
  seedIdentityState,
  seedOpenJob,
  snapshotOfPreset,
  seedOrganization,
  seedOtherWorker,
  seedVerifiedIdentity,
  seedWorkerRouteUsers,
  workerRouteRepositoryModule,
  workerRouteMarketplaceModule,
  workerRouteState,
  workerRouteTranslationModule,
} from "../test/worker-routes";
import {
  IDENTITY_EXPIRED_ON,
  IDENTITY_VALID_UNTIL,
  seedIdentityRecord,
} from "../test/identity-fixtures";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());
// 内容翻译（#808）：translator / cache 的共享状态与重置都在
// worker-routes 夹具里（resetWorkerRouteState 默认 RecordingTranslator）。
vi.mock("../translate/translator.server", () => workerRouteTranslationModule());

beforeEach(() => {
  resetWorkerRouteState();
});

/** 可抢列表页 + 登录（worker.jobs 与 session.server 在同一轮 registry）。 */
async function loadJobs() {
  vi.resetModules();
  const { loader } = await import("./worker.jobs");
  const { commitLogin } = await import("../auth/session.server");
  return { loader, commitLogin };
}

/** /worker 入口页 + 登录（worker.index 与 session.server 同一轮）。 */
async function loadIndex() {
  vi.resetModules();
  const { loader } = await import("./worker.index");
  const { commitLogin } = await import("../auth/session.server");
  return { loader, commitLogin };
}

function jobsLoaderArgs(
  headers: Record<string, string> = {},
  /** ?sort= 之类的查询串（含问号），默认不带。 */
  query = "",
): Route.LoaderArgs {
  return {
    request: new Request(`http://x/worker/jobs${query}`, { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

function indexLoaderArgs(
  headers: Record<string, string> = {},
): IndexRoute.LoaderArgs {
  return {
    request: new Request("http://x/worker", { headers }),
    params: {},
    context: {},
  } as IndexRoute.LoaderArgs;
}

describe("/worker/jobs loader：角色门禁", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { loader } = await loadJobs();

    const caught = await catchThrown(() => loader(jobsLoaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/worker/jobs"),
    );
  });

  it("Requester 登录：403", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      loader(jobsLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Operator 登录：同样 403", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const caught = await catchThrown(() =>
      loader(jobsLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });
});

describe("/worker/jobs loader：可抢列表", () => {
  it("Worker 登录：返回 open 单的行——标题、金额、格式化时间窗、区 / 城市；不下发 street / postcode（#164）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<Record<string, unknown>>;
    };

    expect(result.rows).toHaveLength(1);
    const row = result.rows[0];
    expect(row.id).toBe(job.id);
    expect(row.title).toBe("Garden tidy-up");
    expect(row.status).toBe("open");
    expect(row.priceCents).toBe(12000);
    // 新西兰本地时间（Pacific/Auckland，NZDT +13）：12 Jan 2027 9:00–11:00。
    expect(row.timeWindowText).toBe("12 Jan 2027, 9:00 am – 11:00 am");
    expect(row.addressSuburb).toBe("Mt Wellington");
    expect(row.addressCity).toBe("Auckland");
    // Grab 前的地址裁剪（#164）：street / postcode 不在行里。
    expect("addressStreet" in row).toBe(false);
    expect("addressPostcode" in row).toBe(false);
  });

  // #1828 + #2429（ADR 0019）：行带大约距离（原始 km，suburb 中心点估算，
  // 服务端取整——取整只为展示，原始浮点不再是防反推的设计依据，但仍是
  // 内部估算值，不随行下发）。普通单只有 distanceKm；送货单按取货点算
  // 并带 pickupToDropoffKm、isDelivery true。命令层按 ADR 0019 已在行
  // Job 里带送达 suburb / city，本页的行逐字段列（conventions：不整体
  // 下发 Job）：送货行带这两个区域字段，街道门牌、邮编、Pickup
  // Reference 仍是 restricted，不进行数据。页面请求与 .data 请求同价。
  it("Worker 登录：普通单行带 distanceKm 与 isDelivery false；送货单行另有 pickupToDropoffKm 与送达 suburb / city，行里没有送达街道、邮编与取货凭证（#1828、#2429）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 两张单都取货 Mt Wellington（seedOpenJob 默认地址）：普通单 +
    // 送货单（slot 错开时间窗），worker-1 常驻 Ōtāhuhu。
    const normal = await seedOpenJob(workerRouteState.repo!);
    const delivery = await seedOpenJob(
      workerRouteState.repo!,
      snapshotOfPreset("delivery"),
      {
        slot: 1,
        delivery: {
          dropoff: {
            street: "128 Ponsonby Road",
            suburb: "Ponsonby",
            city: "Auckland",
            postcode: "1011",
          },
          pickupReference: "PM-48213",
          cargoSize: "12 lengths of 4.8 m timber",
          cargoWeightKg: 180,
        },
      },
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 页面请求与 .data 请求同价（照 #510 防泄露回归对两个 URL 循环）。
    for (const query of ["", ".data"]) {
      const result = (await loader(
        jobsLoaderArgs({ Cookie: cookie }, query),
      )) as {
        rows: Array<Record<string, unknown>>;
      };

      // 先确认两行都在且唯一，再做否定断言。
      expect(result.rows).toHaveLength(2);
      const normalRows = result.rows.filter((r) => r.id === normal.id);
      const deliveryRows = result.rows.filter((r) => r.id === delivery.id);
      expect(normalRows).toHaveLength(1);
      expect(deliveryRows).toHaveLength(1);
      const normalRow = normalRows[0];
      const deliveryRow = deliveryRows[0];

      const otahuhu = lookupSuburb("Ōtāhuhu", "Auckland")!;
      const mtWellington = lookupSuburb("Mt Wellington", "Auckland")!;
      const ponsonby = lookupSuburb("Ponsonby", "Auckland")!;
      // 普通单：isDelivery false，只有 distanceKm——服务端已取整（取整
      // 只为展示：ADR 0019 起送达 suburb / city 对浏览开放 Job 的 Worker
      // 可见，原始浮点不再有防反推的必要，但原始 km 仍留在服务端）。
      expect(normalRow.isDelivery).toBe(false);
      // Category id（#2724）：地图标注按大类着色用，行上原样带 id。
      expect(normalRow.categoryId).toBe("general-repair");
      expect(normalRow.distanceKm).toBe(
        roundDistanceKm(haversineKm(otahuhu, mtWellington)),
      );
      expect(Number.isInteger(normalRow.distanceKm)).toBe(true);
      expect(normalRow.pickupToDropoffKm).toBe(null);
      // 送达区域（#2429，ADR 0019）：只有送货单带，普通单两项是 null
      //（两个键都写，不省略——行的键集合与送货单一致）。
      expect(normalRow.dropoffSuburb).toBe(null);
      expect(normalRow.dropoffCity).toBe(null);
      // 送货单：距离按取货点（与可见性同一个点）算，另带取货到送达估算。
      expect(deliveryRow.isDelivery).toBe(true);
      expect(deliveryRow.categoryId).toBe("delivery");
      expect(deliveryRow.distanceKm).toBe(
        roundDistanceKm(haversineKm(otahuhu, mtWellington)),
      );
      // 取货到送达：只下发整公里（11），不下发 11.309… 这样的原始浮点。
      expect(deliveryRow.pickupToDropoffKm).toBe(
        roundDistanceKm(haversineKm(mtWellington, ponsonby)),
      );
      expect(Number.isInteger(deliveryRow.pickupToDropoffKm)).toBe(true);
      expect(JSON.stringify(result.rows)).not.toContain(
        String(haversineKm(mtWellington, ponsonby)),
      );
      // 送达区域（#2429，ADR 0019）：送货行带放开的两个区域字段。
      expect(deliveryRow.dropoffSuburb).toBe("Ponsonby");
      expect(deliveryRow.dropoffCity).toBe("Auckland");
      expect(Object.keys(deliveryRow)).toEqual(
        expect.arrayContaining(["dropoffSuburb", "dropoffCity"]),
      );
      // 否定断言：街道门牌、邮编与取货凭证仍是 restricted，不进行数据
      //（restricted 字段不下发；区域字段的放开见 ADR 0019）。
      // 行里的 job id 是随机 UUID，先去掉再查邮编，否则 id 碰巧含同样
      // 数字会误报（#3853）。
      const rowsText = withoutIds(
        JSON.stringify(result.rows),
        normal.id,
        delivery.id,
      );
      expect(rowsText).not.toContain("128 Ponsonby Road");
      expect(rowsText).not.toContain("1011");
      expect(rowsText).not.toContain("PM-48213");
      expect(Object.keys(deliveryRow)).toEqual(
        expect.not.arrayContaining([
          "pickupReference",
          "dropoffStreet",
          "dropoffPostcode",
        ]),
      );
    }
  });

  // #2453：行带取货 suburb 中心点（地图 / 「使用当前位置」打底）。坐标
  // 一律来自 suburb 中心点大表（ADR 0009），不是 Job 存的门牌坐标
  //（ADR 0017：Grab 前不下发精确坐标）——种子的门牌坐标与中心点不同，
  // 断言行里的值等于中心点、整个 rows 里不出现门牌坐标。只有开放单行带
  // 这个键：loader 顶层返回与不在列表里的非 open 单都没有。
  it("Worker 登录：开放单行带取货 suburb 中心点 pickupCenter，等于 suburb 中心点、不含门牌坐标（#2453）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const coords = { addressLat: -36.864, addressLng: 174.774 };
    const center = lookupSuburb("Mt Wellington", "Auckland")!;
    // 夹具自检：门牌坐标与 suburb 中心点不同，否则下面的断言锁不住
    //「下发的是中心点、不是门牌坐标」。
    expect(coords.addressLat).not.toBe(center.lat);
    expect(coords.addressLng).not.toBe(center.lng);
    const job = await seedOpenJob(workerRouteState.repo!, undefined, {
      coords,
    });
    // 非 open 单（#581 的待付款单，同带门牌坐标）不进列表：中心点只在
    // 开放单行。
    await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 1,
      status: "pendingPayment",
      coords,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<Record<string, unknown>>;
    };

    // 先确认这一行存在且唯一，再做否定断言（#1101）。
    expect(result.rows).toHaveLength(1);
    const row = result.rows[0]!;
    expect(row.id).toBe(job.id);
    expect(row.pickupCenter).toEqual(center);
    expect(Object.keys(row.pickupCenter as object).sort()).toEqual([
      "lat",
      "lng",
    ]);
    // 只出现在开放单行：loader 顶层返回没有这个键。
    expect("pickupCenter" in result).toBe(false);
    // 门牌坐标（restricted，ADR 0017）不进 loader 数据：序列化后的
    // rows 里两个值都不出现。
    const rowsText = JSON.stringify(result.rows);
    expect(rowsText).not.toContain(String(coords.addressLat));
    expect(rowsText).not.toContain(String(coords.addressLng));
  });

  // #2453 的缺键分支只是兜底：suburb 查不到中心点的单在可见性判定
  //（isJobVisibleToWorker，ADR 0009「任一 suburb 查不到都不可见」）就
  // 被滤掉了，列表里根本不会出现没有中心点的行——这里锁的是这条前提，
  // 查不到的 Job 对所有 Worker 不可见，列表里的行都带 pickupCenter。
  it("取货 suburb 查不到中心点的单不进列表：可见性先滤掉，出现的行都带 pickupCenter（#2453）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const visible = await seedOpenJob(workerRouteState.repo!);
    // Takanini 属 Auckland，city 给 Christchurch 对不上大区（nz-suburbs
    // 宁可少展示）：可见性判定查不到中心点。
    const hidden = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 1,
    });
    await workerRouteState.repo!.updateJob({
      ...hidden,
      addressSuburb: "Takanini",
      addressCity: "Christchurch",
    });
    expect(lookupSuburb("Takanini", "Christchurch")).toBeUndefined();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<Record<string, unknown>>;
    };

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!.id).toBe(visible.id);
    expect(result.rows[0]!.pickupCenter).toEqual(
      lookupSuburb("Mt Wellington", "Auckland"),
    );
  });

  // #2455：送货行再带送达 suburb 中心点 dropoffCenter（地图弹出卡片 /
  // 按当前位置算到送达点距离打底）。口径同 pickupCenter（#2453）：坐标
  // 一律来自 suburb 中心点大表（ADR 0009），不是 Job 存的送达门牌坐标
  //（dropoffLat / dropoffLng 是 restricted，ADR 0017）——种子的送达门牌
  // 坐标与中心点不同，断言行里的值等于中心点、rows 里不出现门牌坐标。
  it("Worker 登录：送货单行带送达 suburb 中心点 dropoffCenter，等于 suburb 中心点、不含送达门牌坐标（#2455）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const coords = { dropoffLat: -36.851234, dropoffLng: 174.763321 };
    const center = lookupSuburb("Ponsonby", "Auckland")!;
    // 夹具自检：送达门牌坐标与 suburb 中心点不同，否则下面的断言锁不住
    //「下发的是中心点、不是门牌坐标」。
    expect(coords.dropoffLat).not.toBe(center.lat);
    expect(coords.dropoffLng).not.toBe(center.lng);
    await seedOpenJob(workerRouteState.repo!, snapshotOfPreset("delivery"), {
      delivery: {
        dropoff: {
          street: "128 Ponsonby Road",
          suburb: "Ponsonby",
          city: "Auckland",
          postcode: "1011",
        },
        pickupReference: "PM-48213",
        cargoSize: "12 lengths of 4.8 m timber",
        cargoWeightKg: 180,
      },
      coords,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<Record<string, unknown>>;
    };

    // 先确认这一行存在且唯一，再做否定断言（#1101）。
    expect(result.rows).toHaveLength(1);
    const row = result.rows[0]!;
    expect(row.dropoffCenter).toEqual(center);
    expect(Object.keys(row.dropoffCenter as object).sort()).toEqual([
      "lat",
      "lng",
    ]);
    // 送达门牌坐标（restricted，ADR 0017）不进 loader 数据：序列化后的
    // rows 里两个值都不出现。
    const rowsText = JSON.stringify(result.rows);
    expect(rowsText).not.toContain(String(coords.dropoffLat));
    expect(rowsText).not.toContain(String(coords.dropoffLng));
  });

  // 送达 suburb 查不到中心点时行不带 dropoffCenter（#2455）：可见性只看
  // 取货 suburb（ADR 0009「任一 suburb 查不到都不可见」里的「任一」是
  // 距离估算用到的两个点，送达点只在送货单的 pickupToDropoffKm 里、查
  // 不到只落 null），所以这张单仍进列表——缺键是真实分支，不是兜底。
  it("送达 suburb 查不到中心点的送货单仍进列表，行不带 dropoffCenter（#2455）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(
      workerRouteState.repo!,
      snapshotOfPreset("delivery"),
      {
        delivery: {
          dropoff: {
            street: "20 Takanini Place",
            suburb: "Takanini",
            city: "Christchurch",
            postcode: "2112",
          },
          pickupReference: "PM-48214",
          cargoSize: "12 lengths of 4.8 m timber",
          cargoWeightKg: 180,
        },
      },
    );
    // 夹具自检：这对 suburb / city 查不到中心点（nz-suburbs 宁可少展示）。
    expect(lookupSuburb("Takanini", "Christchurch")).toBeUndefined();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<Record<string, unknown>>;
    };

    // 先确认这一行存在且唯一，再断言缺键（#1101）。
    const rows = result.rows.filter((r) => r.id === job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!).not.toHaveProperty("dropoffCenter");
    // 取货中心点不受影响（可见性只看取货 suburb）：缺的只是送达中心点。
    expect(rows[0]!.pickupCenter).toEqual(
      lookupSuburb("Mt Wellington", "Auckland"),
    );
  });

  it("非送货单行不带 dropoffCenter（#2455）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 默认 Category 是 general-repair（非送货单）：Job 视图上没有
    // dropoffSuburb / dropoffCity，行也不带送达中心点。
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<Record<string, unknown>>;
    };

    // 先确认这一行存在且唯一，再断言缺键（#1101）。
    const rows = result.rows.filter((r) => r.id === job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!).not.toHaveProperty("dropoffCenter");
  });

  it("Worker 登录：页面请求与 .data 请求的可抢列表都不含未 Grab Job 的街道与 requester 电话特征串（#510 防泄露回归）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // worker-1 没有 Grab 这张单：街道（seedOpenJob 的 12 Main Street）和
    // requester-1 的电话都是受限数据，两种请求的 loader 结果里都不能出现。
    // 电话比对完整 E.164：worker-1 自己是 +64210000002，截短会误判。
    for (const url of ["http://x/worker/jobs", "http://x/worker/jobs.data"]) {
      const result = await loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: {},
        context: {},
      } as Route.LoaderArgs);
      // 先确认这张单真的在列表里，避免列表为空时白白通过。
      expect(result.rows.some((r) => r.id === job.id)).toBe(true);
      const text = JSON.stringify(result);
      expect(text).not.toContain("12 Main Street");
      expect(text).not.toContain("+64210000001");
    }
  });

  // #490：列表卡片显示 Requester 评分。loader 只下发聚合值（average +
  // count），评分人 id 和 requesterId 不进 loader 数据（页面请求与 .data
  // 请求同价）；同一 Requester 名下多张单只查一次评分（loader 不逐卡
  // 重复查同一个 Requester）。
  it("Worker 登录：每行下发 requesterRating 聚合 { average, count }，不带评分人 id 与 requesterId；同一 Requester 只查一次（#490）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 两张单都是 requester-1 发布（slot 错开时间窗）。
    await seedOpenJob(workerRouteState.repo!);
    await seedOpenJob(workerRouteState.repo!, undefined, { slot: 1 });
    // 评分挂在真实 Assignment 上（#975）：第三张单让 worker-2 Grab，
    // claim 后是 grabbed、不出现在下面的可抢列表断言里。
    const assignment = await seedClaimedAssignment(workerRouteState.repo!, 2);
    await workerRouteState.repo!.saveRating({
      assignmentId: assignment.id,
      raterSide: "worker",
      raterId: "worker-2",
      rateeId: "requester-1",
      score: 4,
      createdAt: new Date(),
    });
    const summarySingle = vi.spyOn(workerRouteState.repo!, "ratingSummaryFor");
    const summaryBatch = vi.spyOn(
      workerRouteState.repo!,
      "ratingSummariesFor",
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const url of ["http://x/worker/jobs", "http://x/worker/jobs.data"]) {
      const result = (await loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: {},
        context: {},
      } as Route.LoaderArgs)) as {
        rows: Array<{ requesterRating: Record<string, unknown> }>;
      };

      expect(result.rows).toHaveLength(2);
      for (const row of result.rows) {
        // 键只有 average / count（写法同 worker.jobs.$jobId 的键断言）：
        // 评分人 id（worker-2）和 requesterId 都不进 loader 数据。
        expect(Object.keys(row.requesterRating).sort()).toEqual([
          "average",
          "count",
        ]);
        expect(row.requesterRating).toEqual({ average: 4, count: 1 });
      }
      const text = JSON.stringify(result);
      expect(text).not.toContain("worker-2");
      expect(text).not.toContain("requester-1");
    }
    // 两张卡同一个 Requester：本页评分聚合批量查一次（#3357，两次 loader
    // 请求各一次，第二次请求前清零），不再逐个 ratingSummaryFor。
    summarySingle.mockClear();
    summaryBatch.mockClear();
    await loader(jobsLoaderArgs({ Cookie: cookie }));
    expect(summaryBatch).toHaveBeenCalledTimes(1);
    expect(summaryBatch).toHaveBeenCalledWith(["requester-1"]);
    expect(summarySingle).toHaveBeenCalledTimes(0);
  });

  // #3357（#3299）：本页 Requester 评分一条批量查询，不再 N+1——本页
  // 5 个不同 Requester 时 ratingSummariesFor 只调 1 次（入参是去重后的
  // 5 个 id），逐个的 ratingSummaryFor 调 0 次；批量结果按 id 回填各行。
  it("本页 5 个不同 Requester：ratingSummariesFor 调 1 次、ratingSummaryFor 调 0 次，各行带回各自的评分聚合（#3357）", async () => {
    const { loader, commitLogin } = await loadJobs();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    // 夹具只建了 requester-1 / requester-2，3–5 补建（形状照夹具）。
    for (const [n, phone] of [
      [3, "+64210000011"],
      [4, "+64210000012"],
      [5, "+64210000013"],
    ] as const) {
      await repo.createUser({
        id: `requester-${n}`,
        phone,
        role: "requester",
      });
    }
    const jobs: Job[] = [];
    for (let slot = 0; slot < 5; slot++) {
      jobs.push(
        await seedOpenJob(repo, undefined, {
          requesterId: `requester-${slot + 1}`,
          slot,
        }),
      );
    }
    // requester-1 名下一条真实评分（#975：挂在 Assignment 上，worker-2
    // 抢走 slot 5 的单，grabbed 不进下面的列表断言）：证明批量结果按 id
    // 回填，而不是整页同一个值。
    const assignment = await seedClaimedAssignment(repo, 5);
    await repo.saveRating({
      assignmentId: assignment.id,
      raterSide: "worker",
      raterId: "worker-2",
      rateeId: "requester-1",
      score: 4,
      createdAt: new Date(),
    });
    const summarySingle = vi.spyOn(repo, "ratingSummaryFor");
    const summaryBatch = vi.spyOn(repo, "ratingSummariesFor");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ id: string; requesterRating: Record<string, unknown> }>;
    };
    // 先断言列表内容：5 张单都在，评分才有比对对象。
    expect(result.rows.map((row) => row.id).sort()).toEqual(
      jobs.map((job) => job.id).sort(),
    );
    const byId = new Map(result.rows.map((row) => [row.id, row]));
    expect(byId.get(jobs[0]!.id)!.requesterRating).toEqual({
      average: 4,
      count: 1,
    });
    for (const job of jobs.slice(1)) {
      expect(byId.get(job.id)!.requesterRating).toEqual({
        average: null,
        count: 0,
      });
    }
    // 计数：批量 1 次、入参是去重后的 5 个 id；逐个 0 次。
    expect(summaryBatch).toHaveBeenCalledTimes(1);
    expect([...summaryBatch.mock.calls[0]![0]].sort()).toEqual([
      "requester-1",
      "requester-2",
      "requester-3",
      "requester-4",
      "requester-5",
    ]);
    expect(summarySingle).toHaveBeenCalledTimes(0);
  });

  // #748（#15 验收标准）：Organization 名义发布的 Job 对 Worker 显示
  // Organization 名称（不显示 Member）；个人单 organizationName 是 null。
  // 页面请求与 .data 请求同价：loader 数据不含 publishedBy、Member 的
  // user id 和电话（publishedBy 是 restricted，#203 的 JOB_FIELD_ACCESS）。
  it("Worker 登录：Organization 单的行带 organizationName，个人单是 null；loader 数据不含 publishedBy 与 Member 的 id / 电话（#748）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const org = await seedOrganization(workerRouteState.repo!);
    const orgJob = await seedOpenJob(workerRouteState.repo!, undefined, {
      requesterId: org.id,
      publishedBy: "requester-1",
      slot: 1,
    });
    const personal = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const url of ["http://x/worker/jobs", "http://x/worker/jobs.data"]) {
      const result = (await loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: {},
        context: {},
      } as Route.LoaderArgs)) as {
        rows: Array<{ id: string; organizationName: string | null }>;
      };

      // 先确认两张单都在列表里，避免列表缺行时白白通过。
      const byId = new Map(result.rows.map((row) => [row.id, row]));
      expect(byId.get(orgJob.id)).toBeDefined();
      expect(byId.get(personal.id)).toBeDefined();
      expect(byId.get(orgJob.id)!.organizationName).toBe("Kiwi Plumbing Ltd");
      expect(byId.get(personal.id)!.organizationName).toBe(null);
      // Member（requester-1）的任何标识都不进 loader 数据：种子里的
      // publishedBy、user id 和电话（完整 E.164，截短会误判 worker 自己）。
      const text = JSON.stringify(result);
      expect(text).not.toContain("publishedBy");
      expect(text).not.toContain("requester-1");
      expect(text).not.toContain("+64210000001");
    }
  });

  // #748：同一 Organization 名下多张单的组织名只查一次；#3299 起走批量
  // 端口（入参按 requesterId 去重），不再逐个 getOrganization。
  it("同一 Organization 名下多张单：getOrganizationNames 按 requesterId 去重只调 1 次，getOrganization 调 0 次（#748、#3299）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const org = await seedOrganization(workerRouteState.repo!);
    await seedOpenJob(workerRouteState.repo!, undefined, {
      requesterId: org.id,
      publishedBy: "requester-1",
    });
    await seedOpenJob(workerRouteState.repo!, undefined, {
      requesterId: org.id,
      publishedBy: "requester-1",
      slot: 1,
    });
    const single = vi.spyOn(workerRouteState.repo!, "getOrganization");
    const batch = vi.spyOn(workerRouteState.repo!, "getOrganizationNames");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: unknown[];
    };
    expect(result.rows).toHaveLength(2);
    // 两张卡同一个 Organization：批量只调 1 次、入参是去重后的单个 id；
    // 个人 Requester 不在列表里，不会多出别的调用。
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledWith([org.id]);
    expect(single).toHaveBeenCalledTimes(0);
  });

  // #3299：本页组织名一条批量查询，不再 N+1——本页 5 个不同 Requester
  // 时 getOrganizationNames 只调 1 次（入参是去重后的 5 个 id），逐个的
  // getOrganization 调 0 次；个人 Requester 没有组织名，各行仍是 null。
  it("本页 5 个不同 Requester：getOrganizationNames 调 1 次、getOrganization 调 0 次，个人单的 organizationName 仍是 null（#3299）", async () => {
    const { loader, commitLogin } = await loadJobs();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    // 夹具只建了 requester-1 / requester-2，3–5 补建（形状照评分批量
    // 用例）。
    for (const [n, phone] of [
      [3, "+64210000011"],
      [4, "+64210000012"],
      [5, "+64210000013"],
    ] as const) {
      await repo.createUser({
        id: `requester-${n}`,
        phone,
        role: "requester",
      });
    }
    const jobs: Job[] = [];
    for (let slot = 0; slot < 5; slot++) {
      jobs.push(
        await seedOpenJob(repo, undefined, {
          requesterId: `requester-${slot + 1}`,
          slot,
        }),
      );
    }
    const single = vi.spyOn(repo, "getOrganization");
    const batch = vi.spyOn(repo, "getOrganizationNames");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ id: string; organizationName: string | null }>;
    };
    // 先断言列表内容：5 张单都在，organizationName 才有比对对象。
    expect(result.rows.map((row) => row.id).sort()).toEqual(
      jobs.map((job) => job.id).sort(),
    );
    // 5 个都是个人 Requester（没有 Organization）：组织名展示不变，仍
    // 是 null。
    for (const row of result.rows) {
      expect(row.organizationName).toBe(null);
    }
    // 计数：批量 1 次、入参是去重后的 5 个 id；逐个 0 次。
    expect(batch).toHaveBeenCalledTimes(1);
    expect([...batch.mock.calls[0]![0]].sort()).toEqual([
      "requester-1",
      "requester-2",
      "requester-3",
      "requester-4",
      "requester-5",
    ]);
    expect(single).toHaveBeenCalledTimes(0);
  });

  it("按开始时间升序排列（早开始的排前面）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const later = await seedOpenJob(workerRouteState.repo!);
    // 再建一张早 2 小时开始的单（改标题，好按标题断言顺序）。
    await workerRouteState.repo!.updateJob({
      ...(await seedOpenJob(workerRouteState.repo!)),
      title: "House cleaning",
      timeWindow: {
        start: new Date("2027-01-11T18:00:00Z"),
        end: new Date("2027-01-11T20:00:00Z"),
      },
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ title: string }>;
    };

    expect(result.rows.map((row) => row.title)).toEqual([
      "House cleaning",
      later.title,
    ]);
  });

  // #1829：?sort=distance 按距离由近到远（排序键是命令层的原始
  // toJobKm，suburb 中心点估算），非法值回落按开始时间；返回的 sort
  // 告诉页面当前选中项（切换条高亮用）。
  describe("排序（#1829）", () => {
    /** 两张单：先发的开始早、在 Mt Wellington（默认地址，约 3.5 km）；
     *  后发的开始晚、改到 worker-1 常驻的 Ōtāhuhu（<1 km）。 */
    async function seedFarEarlyAndNearLate(): Promise<[Job, Job]> {
      const earlierFar = await seedOpenJob(workerRouteState.repo!);
      const laterNear = await seedOpenJob(workerRouteState.repo!, undefined, {
        slot: 1,
      });
      await workerRouteState.repo!.updateJob({
        ...laterNear,
        addressSuburb: "Ōtāhuhu",
      });
      return [earlierFar, laterNear];
    }

    it("?sort=distance：近的排前面（开始更晚也排前面），返回 sort=\"distance\"", async () => {
      const { loader, commitLogin } = await loadJobs();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const [earlierFar, laterNear] = await seedFarEarlyAndNearLate();
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await loader(
        jobsLoaderArgs({ Cookie: cookie }, "?sort=distance"),
      )) as { rows: Array<{ id: string }>; sort: string };

      expect(result.sort).toBe("distance");
      expect(result.rows.map((row) => row.id)).toEqual([
        laterNear.id,
        earlierFar.id,
      ]);
    });

    it("不带参数与 ?sort=bogus：按开始时间升序（非法值回落），返回 sort=\"start\"", async () => {
      const { loader, commitLogin } = await loadJobs();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const [earlierFar, laterNear] = await seedFarEarlyAndNearLate();
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      for (const query of ["", "?sort=bogus"]) {
        const result = (await loader(
          jobsLoaderArgs({ Cookie: cookie }, query),
        )) as { rows: Array<{ id: string }>; sort: string };

        expect(result.sort).toBe("start");
        expect(result.rows.map((row) => row.id)).toEqual([
          earlierFar.id,
          laterNear.id,
        ]);
      }
    });

    // #2426 验收 2（UAT 看不出排序变化的回归锁）：三张单的开始时间升序
    // 与距离升序正好相反——先发 Ponsonby（约 14 km）、再发 Mt Wellington
    // （约 3.5 km）、最后发 Ōtāhuhu（常驻区，<1 km），切到按距离后顺序
    // 互为倒序。距离用 lookupSuburb + haversineKm 先确认夹具严格递减，
    // 断言才锁得住「按距离排序」本身。
    it("三张单：开始时间升序与距离升序正好相反，切换后顺序互为倒序（#2426）", async () => {
      const { loader, commitLogin } = await loadJobs();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const far = await seedOpenJob(workerRouteState.repo!, undefined, {
        slot: 0,
      });
      const mid = await seedOpenJob(workerRouteState.repo!, undefined, {
        slot: 1,
      });
      const near = await seedOpenJob(workerRouteState.repo!, undefined, {
        slot: 2,
      });
      await workerRouteState.repo!.updateJob({
        ...far,
        addressSuburb: "Ponsonby",
      });
      // mid 保持种子地址 Mt Wellington；near 改到常驻区 Ōtāhuhu。
      await workerRouteState.repo!.updateJob({
        ...near,
        addressSuburb: "Ōtāhuhu",
      });
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      // 夹具自检：三张单离常驻区严格递减（远 > 中 > 近），否则下面的
      // 顺序断言锁的不是距离排序。
      const home = lookupSuburb("Ōtāhuhu", "Auckland")!;
      const kmOf = (suburb: string) =>
        haversineKm(home, lookupSuburb(suburb, "Auckland")!);
      expect(kmOf("Ponsonby")).toBeGreaterThan(kmOf("Mt Wellington"));
      expect(kmOf("Mt Wellington")).toBeGreaterThan(kmOf("Ōtāhuhu"));

      const byStart = (await loader(
        jobsLoaderArgs({ Cookie: cookie }),
      )) as { rows: Array<{ id: string }>; sort: string };
      const byDistance = (await loader(
        jobsLoaderArgs({ Cookie: cookie }, "?sort=distance"),
      )) as { rows: Array<{ id: string }>; sort: string };

      expect(byStart.sort).toBe("start");
      expect(byStart.rows.map((row) => row.id)).toEqual([
        far.id,
        mid.id,
        near.id,
      ]);
      expect(byDistance.sort).toBe("distance");
      expect(byDistance.rows.map((row) => row.id)).toEqual([
        near.id,
        mid.id,
        far.id,
      ]);
    });
  });

  it("没有可抢单：返回空列表", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: unknown[];
    };

    expect(result.rows).toEqual([]);
  });
});

// STR-017 2/2（#3089）：loader 接命令层分页（#3088）——?page 生效、每页
// 30 张；越界页码压回最后一页（返回的 page 是压界后的值）；列表与地图
// 视图共用同一页 rows；组织名与标题翻译都只处理本页的行；不可见单任何
// 一页都不出现、不进 total。
describe("/worker/jobs loader：分页（#3089，STR-017 2/2）", () => {
  /** 种 count 张可见单：slot 0..count-1，开始时间唯一升序（每 3 小时一张）。 */
  async function seedVisibleJobs(count: number): Promise<Job[]> {
    const jobs: Job[] = [];
    for (let slot = 0; slot < count; slot++) {
      jobs.push(await seedOpenJob(workerRouteState.repo!, undefined, { slot }));
    }
    return jobs;
  }

  it("seed 70 张可见单：不带参数是第 1 页 30 张（按开始时间升序），total 70、page 1、pageSize 30", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const jobs = await seedVisibleJobs(70);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ id: string }>;
      page: number;
      total: number;
      pageSize: number;
    };

    expect(result.total).toBe(70);
    expect(result.page).toBe(1);
    expect(result.pageSize).toBe(30);
    expect(result.rows).toHaveLength(30);
    expect(result.rows.map((row) => row.id)).toEqual(
      jobs.slice(0, 30).map((job) => job.id),
    );
  });

  it("?page=3：返回剩下的 10 张，page 回报 3", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const jobs = await seedVisibleJobs(70);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }, "?page=3"),
    )) as { rows: Array<{ id: string }>; page: number; total: number };

    expect(result.page).toBe(3);
    expect(result.total).toBe(70);
    expect(result.rows).toHaveLength(10);
    expect(result.rows.map((row) => row.id)).toEqual(
      jobs.slice(60).map((job) => job.id),
    );
  });

  it("?page=999：压回最后一页（第 3 页的 10 张），page 回报 3", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const jobs = await seedVisibleJobs(70);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }, "?page=999"),
    )) as { rows: Array<{ id: string }>; page: number };

    expect(result.page).toBe(3);
    expect(result.rows).toHaveLength(10);
    expect(result.rows.map((row) => row.id)).toEqual(
      jobs.slice(60).map((job) => job.id),
    );
  });

  // 拼页（STR-017：先排序再切页）：?sort=distance 三页的 rows 拼起来与
  // 全量排序结果一致——没有重叠也没有遗漏。一部分单改到别的 suburb：
  // 默认全是 Mt Wellington（距离并列时按开始时间兜底），锁不住距离排序
  // 本身；基准用命令层同一份 sortOpenJobs，距离口径同 jobDistancesKm
  //（常驻 suburb 中心点到 Job suburb 中心点的 haversine，ADR 0009/0017）。
  it("?sort=distance：三页拼起来与全量排序一致，没有重叠也没有遗漏", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const suburbs = [
      "Ōtāhuhu",
      "Papatoetoe",
      "Onehunga",
      "Remuera",
      "Ponsonby",
    ] as const;
    const jobs: Job[] = [];
    for (let slot = 0; slot < 70; slot++) {
      const job = await seedOpenJob(workerRouteState.repo!, undefined, {
        slot,
      });
      const suburb = suburbs[slot % suburbs.length];
      jobs.push(
        (await workerRouteState.repo!.updateJob({
          ...job,
          addressSuburb: suburb,
        })) as Job,
      );
    }
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 基准自检：距离不再是全部并列（否则下面的拼页断言锁不住排序）。
    const home = lookupSuburb("Ōtāhuhu", "Auckland")!;
    const entries = jobs.map((job) => ({
      job,
      toJobKm: haversineKm(home, lookupSuburb(job.addressSuburb, "Auckland")!),
    }));
    expect(new Set(entries.map((entry) => entry.toJobKm)).size).toBeGreaterThan(
      1,
    );
    const baseline = sortOpenJobs(entries, "distance").map(
      (entry) => entry.job.id,
    );

    const collected: string[] = [];
    for (const page of [1, 2, 3]) {
      const result = (await loader(
        jobsLoaderArgs({ Cookie: cookie }, `?sort=distance&page=${page}`),
      )) as { rows: Array<{ id: string }>; page: number };
      expect(result.page).toBe(page);
      collected.push(...result.rows.map((row) => row.id));
    }
    // 没有遗漏也没有重叠：70 个 id 各出现一次，顺序与全量排序一致。
    expect(new Set(collected).size).toBe(70);
    expect(collected).toEqual(baseline);
  });

  it("?view=map&page=2 与 ?page=2 返回的 rows 相同（列表与地图同一页）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedVisibleJobs(70);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const list = (await loader(
      jobsLoaderArgs({ Cookie: cookie }, "?page=2"),
    )) as { rows: unknown[] };
    const map = (await loader(
      jobsLoaderArgs({ Cookie: cookie }, "?view=map&page=2"),
    )) as { rows: unknown[] };

    expect(map.rows).toEqual(list.rows);
  });

  it("标题翻译只处理本页：缓存 getMany 1 次，Translator 只收到第 1 页的 30 个标题", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    for (let slot = 0; slot < 70; slot++) {
      await seedOpenJob(workerRouteState.repo!, undefined, {
        slot,
        content: {
          title: `Page job ${slot + 1}`,
          text: "Fix things",
          lang: "en",
        },
      });
    }
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ title: string; translatedTitle?: string }>;
    };

    expect(result.rows).toHaveLength(30);
    expect(result.rows.map((row) => row.translatedTitle)).toEqual(
      result.rows.map((row) => `[zh-CN] ${row.title}`),
    );
    // 只翻译本页：Translator 收到的恰好是第 1 页的标题（第 31 张起的
    // 「Page job 31」一个都不出现），已有译文一次批量读。
    expect(translator.calls.map((call) => call.text)).toEqual(
      result.rows.map((row) => row.title),
    );
    expect(workerRouteState.translation.cache!.getManyCalls).toBe(1);
  });

  it("不可见单任何一页都不出现：Category 不匹配与被 Block 的单不进 total、不占页", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const jobs = await seedVisibleJobs(70);
    // 不可见 1：Category 不匹配——资料收窄到 general-repair（可见单的
    // Category），gardening 的单不可见。
    await workerRouteState.repo!.saveWorkerProfile({
      userId: "worker-1",
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: ["general-repair"],
      equipment: [...EQUIPMENT_IDS],
    });
    const wrongCategory = await seedOpenJob(
      workerRouteState.repo!,
      snapshotOfPreset("gardening"),
      { slot: 70 },
    );
    // 不可见 2：requester-2 的单，发单方标 Block（其余可见条件都满足）。
    const blocked = await seedOpenJob(workerRouteState.repo!, undefined, {
      requesterId: "requester-2",
      slot: 71,
    });
    await workerRouteState.repo!.setRequesterMark(
      "requester-2",
      "worker-1",
      "block",
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 两张不可见单的开始时间都在所有可见单之后：按开始时间它们会排在
    // 第 3 页——total 仍是 70、第 3 页恰好是可见单的最后 10 张，说明
    // 不可见单既不进计数也不占页。
    for (const query of ["", "?page=2", "?page=3"]) {
      const result = (await loader(
        jobsLoaderArgs({ Cookie: cookie }, query),
      )) as { rows: Array<{ id: string }>; total: number };
      expect(result.total).toBe(70);
      expect(result.rows.map((row) => row.id)).not.toContain(wrongCategory.id);
      expect(result.rows.map((row) => row.id)).not.toContain(blocked.id);
    }
    const last = (await loader(
      jobsLoaderArgs({ Cookie: cookie }, "?page=3"),
    )) as { rows: Array<{ id: string }> };
    expect(last.rows).toHaveLength(10);
    expect(last.rows.map((row) => row.id)).toEqual(
      jobs.slice(60).map((job) => job.id),
    );
  });
});

// #3365：分页入口改走 browseOpenJobs 只读快照（#3360）后，kobe4cn 在
// 议题里点名的三条测试——分页结果与现有全量路径（listOpenJobsWith
// RequesterRating → sortOpenJobs → slice）完全一致（同一组夹具、对照
// 断言，含排序稳定）；翻页不重不漏（两页之间有单被抢走、有新单发布）；
// 地域判定仍在应用层做（#3299 口径，快照查询不做地理过滤）。
describe("/worker/jobs loader：分页快照与全量路径对照（#3365）", () => {
  const PRIORITY_UNTIL = new Date("2027-01-10T09:00:00.000Z");

  /**
   * 对照夹具。普通单 slot 0..35（requester-1/2 交替、默认 Mt Wellington
   * 地址）：slot 30 改 Ōtāhuhu（<1 km）、slot 31 改 Pukekohe（约 29 km），
   * 让 ?sort=distance 的次序与 start 不同；slot 32/33 共用同一时间窗
   *（start 并列——排序要稳定，并列单的相对次序两边必须一致）；slot 34
   * 是送货单（行带 pickupToDropoffKm）；slot 35 正处 Priority Window
   *（夹具钟 08:00Z、favorite 专属期 07:00Z 已过、priority 到 09:00Z，
   * worker-1 是 newcomer → waiting，行带 opensAt）。边界单的开始时间
   * 都在全部普通单之后，一旦被错放会挤进第 1/2 页：
   * - slot 40 Warkworth（约 60 km，半径 50 km 外，可见性按不存在处理）；
   * - slot 41 requester-3（临时造的用户）的单被 Block；
   * - slot 42 要求 plumber Credential，worker-1 没有有效的（只有一张
   *   已过期的 plumber），Credential 过滤按不存在处理。
   * 两套路径都必须把这些边界单当不存在。另有 slot 43 要求 electrician，
   * worker-1 持有有效的 electrician——锁「有效集合」这一侧，它可见、
   * 排在最后：可见 37 张，pageSize 30 时第 1 页 30 张、第 2 页 7 张。
   */
  async function seedComparisonFixture(): Promise<Job[]> {
    const repo = workerRouteState.repo!;
    const jobs: Job[] = [];
    for (let slot = 0; slot < 36; slot++) {
      if (slot === 34) {
        // 送货单（样例字段照 #689 用例）：profile 有全部预设 Category，
        // delivery 单对 worker-1 可见。
        jobs.push(
          await seedOpenJob(repo, snapshotOfPreset("delivery"), {
            slot,
            delivery: {
              dropoff: {
                street: "128 Ponsonby Road",
                suburb: "Ponsonby",
                city: "Auckland",
                postcode: "1011",
              },
              pickupReference: "PM-48213",
              cargoSize: "12 lengths of 4.8 m timber",
              cargoWeightKg: 180,
            },
          }),
        );
        continue;
      }
      jobs.push(
        await seedOpenJob(repo, undefined, {
          slot,
          requesterId: slot % 2 === 0 ? "requester-1" : "requester-2",
        }),
      );
    }
    await repo.updateJob({ ...jobs[30], addressSuburb: "Ōtāhuhu" });
    await repo.updateJob({ ...jobs[31], addressSuburb: "Pukekohe" });
    // slot 33 改成与 slot 32 同一窗（start 并列）。
    await repo.updateJob({ ...jobs[33], timeWindow: jobs[32].timeWindow });
    await repo.saveJobOpenPhase(jobs[35].id, {
      favoriteUntil: new Date("2027-01-10T07:00:00.000Z"),
      priorityUntil: new Date(PRIORITY_UNTIL),
    });
    const far = await seedOpenJob(repo, undefined, { slot: 40 });
    await repo.updateJob({ ...far, addressSuburb: "Warkworth" });
    await repo.createUser({
      id: "requester-3",
      phone: "+64210000005",
      role: "requester",
    });
    const blocked = await seedOpenJob(repo, undefined, {
      slot: 41,
      requesterId: "requester-3",
    });
    await repo.setRequesterMark("requester-3", "worker-1", "block");
    // Credential 边界（#3365 review）：分页路径在快照事务里重新实现了
    // Credential 过滤，单独锁住。worker-1 的 plumber 已过期（不在有效
    // 集合里）、electrician 有效（到期日在夹具钟 2027-01-10 之后）。
    await repo.createWorkerCredential({
      id: "wc-3365-plumber",
      workerId: "worker-1",
      typeId: "plumber",
      licenceNumber: "PL-3365",
      photoRef: "photo/wc-3365-plumber",
      status: "verified",
      expiresAt: new Date("2027-01-01T00:00:00.000Z"),
      reviewedBy: "operator-1",
      reviewedAt: new Date("2026-06-01T00:00:00.000Z"),
      submittedAt: new Date("2026-06-01T00:00:00.000Z"),
    });
    await repo.createWorkerCredential({
      id: "wc-3365-electrician",
      workerId: "worker-1",
      typeId: "electrician",
      licenceNumber: "EW-3365",
      photoRef: "photo/wc-3365-electrician",
      status: "verified",
      expiresAt: new Date("2027-06-01T00:00:00.000Z"),
      reviewedBy: "operator-1",
      reviewedAt: new Date("2026-06-01T00:00:00.000Z"),
      submittedAt: new Date("2026-06-01T00:00:00.000Z"),
    });
    const lacking = await seedOpenJob(repo, undefined, { slot: 42 });
    await repo.updateJob({ ...lacking, requiredCredentials: ["plumber"] });
    const credentialed = await seedOpenJob(repo, undefined, { slot: 43 });
    await repo.updateJob({
      ...credentialed,
      requiredCredentials: ["electrician"],
    });
    return [...jobs, far, blocked, lacking, credentialed];
  }

  /**
   * 直连命令层（对照断言两条路径走同一 commandsFor、同一 fake 仓库、
   * 同一时刻）：loader 的粘合（parsePage / 序列化）已有专门用例，这里
   * 逐行深比对必须在序列化之前做。
   */
  async function commandsOf() {
    const { getServerMarketplace } = await import("../core/marketplace.server");
    const { commandsFor } = await import("../auth/commands");
    const user = await workerRouteState.repo!.getUser("worker-1");
    if (user === undefined) throw new Error("夹具里没有 worker-1");
    return commandsFor(user, getServerMarketplace());
  }

  /** 造 count 张可见单（slot 0..count-1，开始时间按 slot 递增）。 */
  async function seedJobs(count: number): Promise<Job[]> {
    const jobs: Job[] = [];
    for (let slot = 0; slot < count; slot++) {
      jobs.push(await seedOpenJob(workerRouteState.repo!, undefined, { slot }));
    }
    return jobs;
  }

  it("对照断言：默认 / ?sort=distance / ?available=1 三个视图逐页深比对，两条路径逐行一致", async () => {
    await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const jobs = await seedComparisonFixture();
    const commands = await commandsOf();
    const full = await commands.listOpenJobsWithRequesterRating();

    // 夹具自检：37 张可见（Warkworth、被 Block、缺有效 plumber 的三张
    // 按不存在处理；持有效 electrician 的 slot 43 可见、排最后），默认
    // 序就是 slot 序——slot 32/33 并列保持种入次序（排序稳定）。
    const [, , lacking, credentialed] = jobs.slice(36);
    expect(full.map((row) => row.job.id)).toEqual([
      ...jobs.slice(0, 36).map((job) => job.id),
      credentialed.id,
    ]);
    expect(full.map((row) => row.job.id)).not.toContain(lacking.id);
    // 行键两路径同形：waiting 行带 opensAt（同一 Date），送货单行带
    // pickupToDropoffKm——下面的逐页 toEqual 已含，这里先点名。
    const waitingRow = full.find((row) => row.job.id === jobs[35].id);
    expect(waitingRow?.opensAt).toEqual(PRIORITY_UNTIL);
    const deliveryRow = full.find((row) => row.job.id === jobs[34].id);
    expect(typeof deliveryRow?.pickupToDropoffKm).toBe("number");

    // 「只看我有空的」入参照 loader 的取法：可工作时间周二 08:00–17:00
    //（本地，NZDT +13；slot 的默认窗从本地周二 09:00 起）→ 只有
    // slot 0/1/2（本地周二 9–11 / 12–14 / 15–17，含 17:00 整收尾）在
    // 时段内；没有进行中单，busy 恒为空。
    await workerRouteState.repo!.saveWorkerAvailability({
      workerId: "worker-1",
      weekly: [{ day: 2, start: "08:00", end: "17:00" }],
      unavailableDates: [],
    });
    const [availability, busy] = await Promise.all([
      workerRouteState.repo!.getWorkerAvailability("worker-1"),
      workerRouteState.repo!.listInProgressAssignmentWindows("worker-1"),
    ]);
    const availableFilter = (job: Pick<Job, "timeWindow">) =>
      jobFitsWorkerSchedule(
        job.timeWindow,
        availability,
        busy.map((window) => window.timeWindow),
      );

    // 每个视图：全量路径推导（过滤 → sortOpenJobs → 切页），再逐页与
    // 分页命令深比对（含越界页压界）。
    const views = [
      { label: "默认", sort: "start" as const, filter: undefined },
      { label: "?sort=distance", sort: "distance" as const, filter: undefined },
      { label: "?available=1", sort: "start" as const, filter: availableFilter },
    ];
    for (const view of views) {
      const expected = sortOpenJobs(
        full.filter((row) => !view.filter || view.filter(row.job)),
        view.sort,
      );
      const pages = Math.ceil(expected.length / 30);
      for (let page = 1; page <= pages; page++) {
        const result = await commands.listOpenJobsPageWithRequesterRating({
          sort: view.sort,
          page,
          pageSize: 30,
          filter: view.filter,
        });
        expect([view.label, page, result.total]).toEqual([
          view.label,
          page,
          expected.length,
        ]);
        expect(result.rows).toEqual(expected.slice((page - 1) * 30, page * 30));
        // Credential 边界点名：缺有效 Credential 的单不进任何一页（上面
        // total 已锁它不计入）。
        expect(result.rows.map((row) => row.job.id)).not.toContain(
          lacking.id,
        );
      }
      // ?page=999 压回最后一页，行也是最后一页的行。
      const overflow = await commands.listOpenJobsPageWithRequesterRating({
        sort: view.sort,
        page: 999,
        pageSize: 30,
        filter: view.filter,
      });
      expect(overflow.page).toBe(pages);
      expect(overflow.rows).toEqual(expected.slice((pages - 1) * 30));
    }
    // 有效集合一侧：持有效 electrician 的 slot 43 在默认视图第 2 页末尾。
    const secondPage = await commands.listOpenJobsPageWithRequesterRating({
      sort: "start",
      page: 2,
      pageSize: 30,
    });
    expect(secondPage.total).toBe(37);
    expect(secondPage.rows.at(-1)?.job.id).toBe(credentialed.id);

    // 距离序自检：Ōtāhuhu（<1 km）最先；Mt Wellington 群（约 3.5 km）
    // 在 Pukekohe（约 29 km）之前。并列 km 的按开始时间（slot 序），
    // slot 32/33 的并列对两侧路径次序一致——上面的逐页 toEqual 已锁，
    // 这里显式点名（kobe4cn：排序稳定）。
    const distanceIds = sortOpenJobs(full, "distance").map(
      (row) => row.job.id,
    );
    expect(distanceIds[0]).toBe(jobs[30].id);
    expect(distanceIds.indexOf(jobs[31].id)).toBeGreaterThan(
      distanceIds.indexOf(jobs[29].id),
    );
    const tieAt = distanceIds.indexOf(jobs[32].id);
    expect(distanceIds.slice(tieAt, tieAt + 2)).toEqual([
      jobs[32].id,
      jobs[33].id,
    ]);
  });

  it("翻页不重不漏：两页之间有单被抢走、有新单发布，重走全部页 id 无重复、被抢的不出现、幸存单相对次序不变", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const jobs = await seedJobs(70);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 基线：把 3 页全走完（70 = 30 + 30 + 10）。
    const walk = async () => {
      const ids: string[] = [];
      let total = -1;
      for (let page = 1; page <= 20; page++) {
        const result = (await loader(
          jobsLoaderArgs({ Cookie: cookie }, `?page=${page}`),
        )) as {
          rows: Array<{ id: string }>;
          total: number;
          page: number;
        };
        ids.push(...result.rows.map((row) => row.id));
        total = result.total;
        expect(result.page).toBe(page);
        if (result.rows.length < 30) break;
      }
      return { ids, total };
    };
    const baseline = await walk();
    expect(baseline.ids).toHaveLength(70);
    expect(new Set(baseline.ids).size).toBe(70);

    // 翻页之间数据变动：jobs[5] 被 worker-2 抢走（仓库层 claim，与
    // seedClaimedAssignment 同一端口）；另发一张新单（slot 70，开始
    // 时间在全部单之后 → 排最后）。
    await workerRouteState.repo!.claimJob(
      jobs[5].id,
      "worker-2",
      new Date("2027-01-10T09:00:00Z"),
    );
    const fresh = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 70,
    });

    const after = await walk();
    // 不重不漏：id 无重复、total 70（69 张幸存 + 1 张新单）、被抢的
    // 不出现、幸存单相对次序保持、新单恰好出现一次且排最后。
    expect(after.total).toBe(70);
    expect(new Set(after.ids).size).toBe(70);
    expect(after.ids).not.toContain(jobs[5].id);
    expect(after.ids).toEqual([
      ...baseline.ids.filter((id) => id !== jobs[5].id),
      fresh.id,
    ]);
    // 与全量路径同一时刻的推导一致（同一批单、同一排序）。
    const commands = await commandsOf();
    const full = await commands.listOpenJobsWithRequesterRating();
    expect(after.ids).toEqual(full.map((row) => row.job.id));
  });

  it("地域判定仍在应用层（#3299 口径）：半径外的 Warkworth 不进任何一页也不进 total，距离由应用层算出、?sort=distance 按它排", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const repo = workerRouteState.repo!;
    const near = await seedOpenJob(repo, undefined, { slot: 0 });
    await repo.updateJob({ ...near, addressSuburb: "Manurewa" }); // 约 10 km
    const home = await seedOpenJob(repo, undefined, { slot: 1 });
    await repo.updateJob({ ...home, addressSuburb: "Ōtāhuhu" }); // <1 km
    const far = await seedOpenJob(repo, undefined, { slot: 2 });
    await repo.updateJob({ ...far, addressSuburb: "Warkworth" }); // 约 60 km
    const plain = await seedOpenJob(repo, undefined, { slot: 3 }); // Mt Wellington（约 3.5 km）
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const first = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as {
      rows: Array<{ id: string; distanceKm: number | null }>;
      total: number;
    };
    // 半径外按不存在：total 与页里都没有 Warkworth（可见性在应用层判，
    // 不在快照查询里）。
    expect(first.total).toBe(3);
    expect(first.rows.map((row) => row.id)).not.toContain(far.id);
    // 半径内的行带应用层算的距离（服务端取整后的展示值）；坐标不下发。
    const nearRow = first.rows.find((row) => row.id === near.id);
    expect(typeof nearRow?.distanceKm).toBe("number");
    expect(JSON.stringify(first.rows)).not.toContain("addressLat");

    // ?sort=distance 按这个应用层距离排：home（<1 km）最先（开始比
    // plain / near 晚也靠前），然后是 Mt Wellington（约 3.5 km）、
    // Manurewa（约 10 km）；半径外的 Warkworth 不参与。
    const byDistance = (await loader(
      jobsLoaderArgs({ Cookie: cookie }, "?sort=distance"),
    )) as { rows: Array<{ id: string }> };
    expect(byDistance.rows.map((row) => row.id)).toEqual([
      home.id,
      plain.id,
      near.id,
    ]);
    // 全量路径同一口径：同样没有 Warkworth、距离序与分页路径一致。
    const commands = await commandsOf();
    const full = await commands.listOpenJobsWithRequesterRating();
    expect(full.map((row) => row.job.id)).not.toContain(far.id);
    expect(byDistance.rows.map((row) => row.id)).toEqual(
      sortOpenJobs(full, "distance").map((row) => row.job.id),
    );
  });
});

describe("/worker/jobs loader：只看我有空的（#3116，Availability 7/10）", () => {
  // 夹具时钟 2027-01-10T08:00Z（NZ 周日 21:00，NZDT +13）。「下周一」=
  // 本地 2027-01-11（09:00 本地 = 2027-01-10T20:00Z），「下下周一」=
  // 2027-01-18。判定口径见 worker/available-jobs.ts 的
  // jobFitsWorkerSchedule（#3115）：可工作时间 + 进行中单不重叠，
  // 半开区间首尾相接不算冲突。
  const KEEP_MON_9_11 = {
    start: new Date("2027-01-10T20:00:00Z"),
    end: new Date("2027-01-10T22:00:00Z"),
  };
  const OUT_OF_HOURS_MON_16_18 = {
    start: new Date("2027-01-11T03:00:00Z"),
    end: new Date("2027-01-11T05:00:00Z"),
  };
  const OVERLAP_MON_14_16 = {
    start: new Date("2027-01-11T01:00:00Z"),
    end: new Date("2027-01-11T03:00:00Z"),
  };
  const UNAVAILABLE_MON_9_11 = {
    start: new Date("2027-01-17T20:00:00Z"),
    end: new Date("2027-01-17T22:00:00Z"),
  };
  // 进行中单：下周一 13:00–15:00 本地 = 2027-01-11T00:00Z–02:00Z。
  const BUSY_MON_13_15 = {
    start: new Date("2027-01-11T00:00:00Z"),
    end: new Date("2027-01-11T02:00:00Z"),
  };

  /** worker-1 的日程：周一 08:00–17:00 本地，下下周一（2027-01-18）不可用。
   *  seedWorkerRouteUsers 幂等（已有用户跳过），saveWorkerAvailability 要求
   *  用户先存在，顺手在这里种。 */
  async function saveWorker1Schedule(): Promise<void> {
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.saveWorkerAvailability({
      workerId: "worker-1",
      weekly: [{ day: 1, start: "08:00", end: "17:00" }],
      unavailableDates: ["2027-01-18"],
    });
  }

  /** 票面四张开放单：留 1（时段内）、去 3（超时段 / 撞进行中单 / 不可用日）。 */
  async function seedFourOpenJobs(): Promise<{
    kept: Job;
    allIds: string[];
  }> {
    const repo = workerRouteState.repo!;
    const kept = await seedOpenJob(repo, undefined, {
      timeWindow: KEEP_MON_9_11,
    });
    const outOfHours = await seedOpenJob(repo, undefined, {
      timeWindow: OUT_OF_HOURS_MON_16_18,
    });
    const overlapping = await seedOpenJob(repo, undefined, {
      timeWindow: OVERLAP_MON_14_16,
    });
    const unavailableDate = await seedOpenJob(repo, undefined, {
      timeWindow: UNAVAILABLE_MON_9_11,
    });
    return {
      kept,
      allIds: [kept.id, outOfHours.id, overlapping.id, unavailableDate.id],
    };
  }

  /** 给 worker-1 造一张进行中单（下周一 13–15 本地）：建单后直接走仓库层
   *  Grab（grabbed 在 IN_PROGRESS_STATUSES 里，占时间窗），不经 marketplace
   *  校验（同 seedClaimedAssignment）。 */
  async function seedBusyWindow(): Promise<void> {
    const repo = workerRouteState.repo!;
    const job = await seedOpenJob(repo, undefined, {
      timeWindow: BUSY_MON_13_15,
    });
    const claimed = await repo.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    if (claimed === undefined) {
      throw new Error(`claimJob(${job.id}, worker-1) 意外返回 undefined`);
    }
  }

  it("工人设了周一 08:00–17:00、下周一 13–15 有进行中单、下下周一不可用：?available=1 只留时段内的那张、total 1；不带参数四张都在", async () => {
    const { loader, commitLogin } = await loadJobs();
    await saveWorker1Schedule();
    await seedBusyWindow();
    const { kept, allIds } = await seedFourOpenJobs();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const filtered = (await loader(
      jobsLoaderArgs({ Cookie: cookie }, "?available=1"),
    )) as { rows: Array<{ id: string }>; total: number; page: number };

    expect(filtered.rows.map((row) => row.id)).toEqual([kept.id]);
    expect(filtered.total).toBe(1);
    // 页码与总数都按过滤后的结果算：过滤后只剩 1 张，越界页码压回第 1 页。
    const overflow = (await loader(
      jobsLoaderArgs({ Cookie: cookie }, "?available=1&page=5"),
    )) as { rows: Array<{ id: string }>; total: number; page: number };
    expect(overflow.page).toBe(1);
    expect(overflow.total).toBe(1);
    expect(overflow.rows.map((row) => row.id)).toEqual([kept.id]);

    // 不带参数：过滤不生效，四张都在（进行中单本身是 grabbed，不在列表）。
    const all = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { rows: Array<{ id: string }>; total: number };
    expect(all.total).toBe(4);
    expect(new Set(all.rows.map((row) => row.id))).toEqual(
      new Set(allIds),
    );
  });

  it("?available=1&view=map 与 ?available=1 返回的 rows 相同（列表与地图同一份过滤结果）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await saveWorker1Schedule();
    await seedBusyWindow();
    await seedFourOpenJobs();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const list = (await loader(
      jobsLoaderArgs({ Cookie: cookie }, "?available=1"),
    )) as { rows: unknown[] };
    const map = (await loader(
      jobsLoaderArgs({ Cookie: cookie }, "?available=1&view=map"),
    )) as { rows: unknown[] };

    expect(list.rows).toHaveLength(1);
    expect(map.rows).toEqual(list.rows);
  });

  it("查库次数不随开放单数增长：1 张与 5 张开放单时整份 repo 调用相同，getWorkerAvailability 与 listInProgressAssignmentWindows 各 1 次", async () => {
    const { loader, commitLogin } = await loadJobs();
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    await saveWorker1Schedule();
    await seedBusyWindow();
    // 留在时段内的那张：过滤后非空，计数断言不空过。
    const kept = await seedOpenJob(repo, undefined, {
      timeWindow: KEEP_MON_9_11,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 造数的调用不计入：换上 proxy 后每次跑 loader 之前清零（写法同
    // 开放阶段的 #2474 计数用例）。
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;
    const runLoader = async () => {
      repoCounted.reset();
      return (await loader(
        jobsLoaderArgs({ Cookie: cookie }, "?available=1"),
      )) as { rows: Array<{ id: string }>; total: number };
    };

    const withOneRows = await runLoader();
    expect(withOneRows.rows.map((row) => row.id)).toEqual([kept.id]);
    const withOne = { ...repoCounted.calls };

    for (let slot = 1; slot < 5; slot++) {
      await seedOpenJob(workerRouteState.repo!, undefined, {
        timeWindow: KEEP_MON_9_11,
        slot,
      });
    }
    const withFiveRows = await runLoader();
    expect(withFiveRows.total).toBe(5);
    expect(withFiveRows.rows).toHaveLength(5);
    const withFive = { ...repoCounted.calls };

    expect(withOne).toEqual(withFive);
    // 明确锁定 #3365 的调用组合：availability、进行中时间窗各查一次（不
    // 随开放单数增长）；分页命令走只读快照端口（#3360），候选、资料、
    // Credential、标记、本页评分各 1 次，不再整表读 open 单（listOpenJobs
    // 绝迹）。#3568 起阶段查询并入快照（listActiveOpenJobPhases 绝迹），
    // 这批单没有 waiting 行，Tier 一次都不算。
    expect(withFive.getWorkerAvailability).toBe(1);
    expect(withFive.listInProgressAssignmentWindows).toBe(1);
    expect(withFive.browseOpenJobs).toBe(1);
    // 命令预取 1 次 + 路由的资料完整度提示（#1535）1 次 = 2，仍是常数。
    expect(withFive.getWorkerProfile).toBe(2);
    expect(withFive.listWorkerCredentials).toBe(1);
    expect(withFive.listRequesterMarksForWorker).toBe(1);
    expect(Object.hasOwn(withFive, "listActiveOpenJobPhases")).toBe(false);
    expect(withFive.ratingSummariesFor).toBe(1);
    expect(Object.hasOwn(withFive, "listOpenJobs")).toBe(false);
  });

  it("未设置可工作时间：?available=1 只去掉与进行中单重叠的单，并返回 noSchedule；不带参数不过滤、noSchedule false", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 撞进行中单的与不撞的各一张：默认窗（下周一本地 9–11 的次日 = UTC
    // 01-11T20:00Z）不与进行中单（01-11T00–02Z）重叠。
    await seedBusyWindow();
    const overlapping = await seedOpenJob(workerRouteState.repo!, undefined, {
      timeWindow: OVERLAP_MON_14_16,
    });
    const free = await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const filtered = (await loader(
      jobsLoaderArgs({ Cookie: cookie }, "?available=1"),
    )) as {
      rows: Array<{ id: string }>;
      total: number;
      noSchedule: boolean;
    };

    expect(filtered.rows.map((row) => row.id)).toEqual([free.id]);
    expect(filtered.total).toBe(1);
    expect(filtered.noSchedule).toBe(true);

    const all = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ id: string }>;
      noSchedule: boolean;
    };
    expect(all.noSchedule).toBe(false);
    expect(all.rows.map((row) => row.id)).toContain(overlapping.id);
  });

  it("weekly 为空的已存记录与未设置等价：noSchedule true，只剩进行中单冲突检查", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.saveWorkerAvailability({
      workerId: "worker-1",
      weekly: [],
      unavailableDates: ["2027-01-18"],
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }, "?available=1"),
    )) as { noSchedule: boolean };

    expect(result.noSchedule).toBe(true);
  });

  it.each([
    ["?available=true"],
    ["?available=0"],
    // 尾随空格写成 %20：字面空格会被 URL 解析器整体剥掉，到不了参数
    // 解析（显式编码的才是在测我们自己的精确匹配）。
    ["?available=1%20"],
    ["?available=%201"],
    ["?available=on"],
    ["?available="],
  ] as const)(
    "%s：只认精确的 available=1，其余值当关（不过滤、不多查）",
    async (query) => {
      const { loader, commitLogin } = await loadJobs();
      await saveWorker1Schedule();
      await seedBusyWindow();
      await seedFourOpenJobs();
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      // 「不多查」也要锁住：开关没开时 availability 与进行中时间窗整段
      // 不查（造数调用在 proxy 换上后 reset 掉，计数只剩本次 loader）。
      const repoCounted = countingProxy(workerRouteState.repo!);
      workerRouteState.repo = repoCounted.proxy;
      repoCounted.reset();
      const result = (await loader(
        jobsLoaderArgs({ Cookie: cookie }, query),
      )) as { rows: unknown[]; total: number; noSchedule: boolean };

      expect(result.total).toBe(4);
      expect(result.noSchedule).toBe(false);
      expect(Object.hasOwn(repoCounted.calls, "getWorkerAvailability")).toBe(
        false,
      );
      expect(
        Object.hasOwn(repoCounted.calls, "listInProgressAssignmentWindows"),
      ).toBe(false);
    },
  );
});

describe("/worker/jobs loader：标题译文（#808）", () => {
  it("阅读者语言与原文不同：行带 translatedTitle，Translator 收到标题与目标语言", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedOpenJob(workerRouteState.repo!);
    // 阅读者（worker-1）切到 zh-CN：用户偏好优先于 cookie；标题原文语言
    // 沿用描述的语言（seedOpenJob 的 description.lang 是 en）。
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ title: string; translatedTitle?: string }>;
    };

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].title).toBe("Garden tidy-up");
    expect(result.rows[0].translatedTitle).toBe("[zh-CN] Garden tidy-up");
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
    ]);
  });

  it("阅读者语言与原文相同：行不写 translatedTitle 键，不调用 Translator", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedOpenJob(workerRouteState.repo!);
    // worker-1 没设 lang（默认 en），与标题原文同语言。
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<Record<string, unknown>>;
    };

    expect(result.rows[0].title).toBe("Garden tidy-up");
    expect("translatedTitle" in result.rows[0]).toBe(false);
    expect(translator.calls).toHaveLength(0);
  });

  // 原文语言要取 Job 自己的描述语言，不能写死 en（#928 验收补测：原夹具
  // 全是英文，把源语言写死成 "en" 时测试仍绿）。
  it("原文是中文、阅读者 zh-CN：不翻译；阅读者 en：以中文原文为源翻成 en", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedOpenJob(workerRouteState.repo!, undefined, {
      content: { title: "花园修剪", text: "修剪草坪", lang: "zh-CN" },
    });
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const zhCookie = await commitLogin(new Request("http://x/"), "worker-1");

    const zh = (await loader(jobsLoaderArgs({ Cookie: zhCookie }))) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(zh.rows[0].title).toBe("花园修剪");
    expect("translatedTitle" in zh.rows[0]).toBe(false);
    expect(translator.calls).toHaveLength(0);

    await workerRouteState.repo!.updateUserLang("worker-1", "en");
    const enCookie = await commitLogin(new Request("http://x/"), "worker-1");
    const en = (await loader(jobsLoaderArgs({ Cookie: enCookie }))) as {
      rows: Array<{ title: string; translatedTitle?: string }>;
    };
    expect(en.rows[0].translatedTitle).toBe("[en] 花园修剪");
    expect(translator.calls).toEqual([{ text: "花园修剪", toLang: "en" }]);
  });

  // 标题语言按标题内容单独识别（#3677，#3648 拆 2）：标题英文、描述
  // 中文的双语单，zh-CN 阅读者以 en 标题为源翻成 zh-CN（挂标记的前提）；
  // en 阅读者不翻译、行不写 translatedTitle 键（不挂标记）。
  it("标题英文、描述中文：zh-CN 阅读者以 en 标题为源翻成 zh-CN，en 阅读者不调 Translator、无 translatedTitle", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedOpenJob(workerRouteState.repo!, undefined, {
      content: { title: "Garden tidy-up", text: "修剪草坪", lang: "zh-CN" },
    });

    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const zhCookie = await commitLogin(new Request("http://x/"), "worker-1");
    const zh = (await loader(jobsLoaderArgs({ Cookie: zhCookie }))) as {
      rows: Array<{ title: string; translatedTitle?: string }>;
    };
    expect(zh.rows[0].title).toBe("Garden tidy-up");
    expect(zh.rows[0].translatedTitle).toBe("[zh-CN] Garden tidy-up");
    expect(translator.calls).toEqual([
      { text: "Garden tidy-up", toLang: "zh-CN" },
    ]);

    await workerRouteState.repo!.updateUserLang("worker-1", "en");
    const enCookie = await commitLogin(new Request("http://x/"), "worker-1");
    const en = (await loader(jobsLoaderArgs({ Cookie: enCookie }))) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(en.rows[0].title).toBe("Garden tidy-up");
    expect("translatedTitle" in en.rows[0]).toBe(false);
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
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedOpenJob(workerRouteState.repo!);
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // translateContent 把翻译失败收口成 undefined，loader 不往外抛。
    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ title: string; translatedTitle?: string }>;
    };

    expect(result.rows[0].title).toBe("Garden tidy-up");
    expect(result.rows[0].translatedTitle).toBeUndefined();
    // 一次翻译失败恰好记一行 console.error，文案固定、不带正文（#1361）。
    expect(error.mock.calls).toEqual([["内容翻译失败，显示原文（Error）"]]);
    error.mockRestore();
  });

  // #2476：一页标题的已有译文一次批量查缓存，查库次数固定为 1、不随
  // 行数增长，且不再逐条调 Translator。
  it("多行已缓存：loader 只批量查一次缓存（getManyCalls 1），译文正确落到各行，不调 Translator", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const titles = ["Garden tidy-up", "House cleaning", "Fence painting"];
    for (const [slot, title] of titles.entries()) {
      await seedOpenJob(workerRouteState.repo!, undefined, {
        slot,
        content: { title, text: "Fix things", lang: "en" },
      });
    }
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

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ title: string; translatedTitle?: string }>;
    };

    expect(result.rows).toHaveLength(3);
    expect(result.rows.map((row) => row.translatedTitle)).toEqual(
      titles.map((title) => `[zh-CN] ${title}`),
    );
    expect(cache.getManyCalls).toBe(1);
    expect(translator.calls).toHaveLength(0);
  });

  it("多行都缺译文：逐条串行调 Translator（maxInFlight 1），各行译文正确", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const titles = ["Garden tidy-up", "House cleaning", "Fence painting"];
    for (const [slot, title] of titles.entries()) {
      await seedOpenJob(workerRouteState.repo!, undefined, {
        slot,
        content: { title, text: "Fix things", lang: "en" },
      });
    }
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<{ title: string; translatedTitle?: string }>;
    };

    expect(result.rows.map((row) => row.translatedTitle)).toEqual(
      titles.map((title) => `[zh-CN] ${title}`),
    );
    expect(translator.maxInFlight).toBe(1);
  });
});

// #744：Priority Window 内 Tier 不够的 Worker 看得到这张 Job，行带
// 「X 分钟后开放」用的开放时刻（opensAt，= priorityUntil 的 ISO）；可抢
// （Favorite / Tier 够 / 公开阶段）与专属期内的非 Favorite（hidden，
// #742 已实现的口径在这里做回归）不带时刻。loader 只多下发这一个时刻，
// 不含 Favorite 名单、阶段配置（favoriteUntil / exclusiveUntil 不进数据，
// 也不区分「是 Favorite」和「Tier 够」）。
describe("/worker/jobs loader：开放阶段（#744）", () => {
  // 夹具时钟 2027-01-10T08:00Z：专属期已过、Priority Window 到 09:00Z，
  // worker-1 是 newcomer（默认规则够不着 senior / certified）→ waiting。
  const FAVORITE_UNTIL = "2027-01-10T07:00:00.000Z";
  const PRIORITY_UNTIL = "2027-01-10T09:00:00.000Z";

  /** 种一张正处 Priority Window 的 Job（waiting 的口径照 #1049 用例）。 */
  async function seedPriorityWindowJob(slot = 0): Promise<Job> {
    const job = await seedOpenJob(workerRouteState.repo!, undefined, { slot });
    await workerRouteState.repo!.saveJobOpenPhase(job.id, {
      favoriteUntil: new Date(FAVORITE_UNTIL),
      priorityUntil: new Date(PRIORITY_UNTIL),
    });
    return job;
  }

  it("Priority Window 内 Tier 不够：行带 opensAt = priorityUntil（ISO），页面请求与 .data 请求同价", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedPriorityWindowJob();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const url of ["http://x/worker/jobs", "http://x/worker/jobs.data"]) {
      const result = await loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: {},
        context: {},
      } as Route.LoaderArgs);
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].id).toBe(job.id);
      expect(result.rows[0].opensAt).toBe(PRIORITY_UNTIL);
    }
  });

  it("同一列表里 waiting 与 open 的行键集合相同，只差 opensAt 的值；不下发 Favorite 名单与阶段配置特征串", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const waiting = await seedPriorityWindowJob(0);
    // 第二张不带阶段记录（旧 Job 口径）：可抢。
    const open = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 1,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(result.rows.map((row) => row.id)).toEqual([
      waiting.id,
      open.id,
    ]);
    const [waitingRow, openRow] = result.rows;
    expect(waitingRow.opensAt).toBe(PRIORITY_UNTIL);
    expect(openRow.opensAt).toBe(null);
    // 键集合完全一致（opensAt 两边都有，只是值不同）——页面 / 调用方
    // 无法从键的有无推断这张单是不是 Favorite 专属。
    expect(Object.keys(waitingRow).sort()).toEqual(
      Object.keys(openRow).sort(),
    );
    // Favorite 名单与阶段配置（#744 验收标准 3）：两种键都不进 loader
    // 数据（键不在行里 + JSON 序列化串里没有特征串）。
    const text = JSON.stringify(result);
    expect(text).not.toContain("favorite");
    expect(text).not.toContain("priorityUntil");
    expect(text).not.toContain("exclusiveUntil");
  });

  it("拨过 priorityUntil 后（公开阶段）：同一张单的行 opensAt 变 null（页面请求与 .data 请求同价）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedPriorityWindowJob();
    workerRouteState.clock!.advance(61 * 60_000); // 08:00 → 09:01，已公开
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const url of ["http://x/worker/jobs", "http://x/worker/jobs.data"]) {
      const result = await loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        params: {},
        context: {},
      } as Route.LoaderArgs);
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].id).toBe(job.id);
      expect(result.rows[0].opensAt).toBe(null);
    }
  });

  it("Priority Window 内该 owner 的 Favorite：可见但 opensAt 是 null（不区分 Favorite 与 Tier 够）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedPriorityWindowJob();
    await workerRouteState.repo!.setRequesterMark(
      "requester-1",
      "worker-1",
      "favorite",
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(result.rows.map((row) => row.id)).toEqual([job.id]);
    expect(result.rows[0].opensAt).toBe(null);
  });

  it("Priority Window 内 Tier 够（senior）：可见但 opensAt 是 null", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedPriorityWindowJob();
    // 把 skilled / senior 档都降到 0 单 / 无评分要求（阈值要单调，
    // tier.ts 的 validateTierRules）：worker-1（0 单）按「条件全部满足
    // 的最高一档」评到 senior（tierOf 的口径），有 Priority 资格。
    await workerRouteState.repo!.saveTierRules(
      DEFAULT_TIER_RULES.map((rule) =>
        rule.tier === "skilled" || rule.tier === "senior"
          ? { ...rule, minCompletedJobs: 0, minAverageRating: null }
          : rule,
      ),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(result.rows.map((row) => row.id)).toEqual([job.id]);
    expect(result.rows[0].opensAt).toBe(null);
  });

  it("Favorite 专属期内的非 Favorite（hidden）：列表不含该 Job（#742 回归）；该单的 Favorite 仍可见", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!);
    // 专属期到 08:30（时钟 08:00 还没过），Priority 到 09:00。
    await workerRouteState.repo!.saveJobOpenPhase(job.id, {
      favoriteUntil: new Date("2027-01-10T08:30:00.000Z"),
      priorityUntil: new Date(PRIORITY_UNTIL),
    });
    const other = await commitLogin(new Request("http://x/"), "worker-2");

    const hidden = (await loader(
      jobsLoaderArgs({ Cookie: other }),
    )) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(hidden.rows.map((row) => row.id)).not.toContain(job.id);
    expect(hidden.rows).toHaveLength(0);

    await workerRouteState.repo!.setRequesterMark(
      "requester-1",
      "worker-1",
      "favorite",
    );
    const favorite = await commitLogin(new Request("http://x/"), "worker-1");
    const visible = (await loader(
      jobsLoaderArgs({ Cookie: favorite }),
    )) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(visible.rows.map((row) => row.id)).toEqual([job.id]);
    // 专属期内的 Favorite 是 open（逐级放开），没有开放时刻。
    expect(visible.rows[0].opensAt).toBe(null);
  });

  // #2474（#1101）：loader 查库次数不随开放单数增长——开放阶段判定整批
  // 一次（#3568 起并入 browseOpenJobs 的快照，命令不再单独查阶段，仍生效
  // 阶段的逐张查询绝迹）。两种情况各带非 open 的干扰单（不进
  // listOpenJobs，5 张的情况再多一张），证明计数与开放单数、历史单数都
  // 无关。单必须同属 requester-1：mark / rating 等按 Requester 各查一次，
  // Requester 一多计数就涨。
  it("查库次数不随开放单数增长：1 张和 5 张 Priority Window 单时整份 repo 调用相同，阶段查询只在快照里、listActiveOpenJobPhases 0 次", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedPriorityWindowJob(0);
    // 干扰单：grabbed 的单不进 listOpenJobs，造它的调用也不该影响计数。
    await seedOpenJob(workerRouteState.repo!, undefined, {
      status: "grabbed",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 造数的调用不计入：换上 proxy 后每次跑 loader 之前清零，跑完断言
    // 整份调用表（getServerMarketplace 每次都从 state 读 repo）。
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;
    const runLoader = async () => {
      repoCounted.reset();
      const result = (await loader(
        jobsLoaderArgs({ Cookie: cookie }),
      )) as { rows: Array<Record<string, unknown>> };
      return result;
    };

    const withOneRows = await runLoader();
    // 计数断言前先断言列表内容：1 张、waiting（带 opensAt）——列表为空
    // 时计数断言会空过。
    expect(withOneRows.rows).toHaveLength(1);
    expect(withOneRows.rows[0].opensAt).toBe(PRIORITY_UNTIL);
    const withOne = { ...repoCounted.calls };

    // 5 张的情况各自再带一张干扰单：非 open 单数（1 → 2）也变了，计数
    // 仍不该变。造它的调用在下次 runLoader 的 reset() 里清掉。
    await seedOpenJob(workerRouteState.repo!, undefined, {
      status: "grabbed",
      slot: 9,
    });

    const more: Job[] = [];
    for (let slot = 1; slot < 5; slot++) {
      more.push(await seedPriorityWindowJob(slot));
    }
    const withFiveRows = await runLoader();
    expect(withFiveRows.rows).toHaveLength(5);
    expect(
      withFiveRows.rows.map((row) => String(row.opensAt)),
    ).toEqual(Array(5).fill(PRIORITY_UNTIL));
    const withFive = { ...repoCounted.calls };

    // 整份调用表相同：不随开放单数（1 → 5）与总单数（干扰单）增长。
    expect(withOne).toEqual(withFive);
    // 明确锁定 #3365 的调用组合：候选走只读快照端口（#3360）1 次，不再
    // 整表 listOpenJobs；阶段查询并入快照（#3568，port 的
    // listActiveOpenJobPhases 绝迹）；本页有 waiting 行时 Tier 在事务后
    // 按需算一次（3 次查询：规则、统计、Credential——后者与有效
    // Credential 预取共用同一端口）。
    expect(withFive.browseOpenJobs).toBe(1);
    expect(Object.hasOwn(withFive, "listOpenJobs")).toBe(false);
    expect(Object.hasOwn(withFive, "listActiveOpenJobPhases")).toBe(false);
    expect(withFive.listTierRules).toBe(1);
    expect(withFive.workerTierStats).toBe(1);
    expect(withFive.listWorkerCredentials).toBe(2);
    expect(Object.hasOwn(withFive, "listJobOpenPhases")).toBe(false);
    expect(Object.hasOwn(withFive, "getJobOpenPhase")).toBe(false);
    expect(more).toHaveLength(4);
  });

  // #3568：开放阶段只在快照事务里查一次，Tier 挪到事务后按需算——
  // 本页有 waiting 行才算一次（senior / certified 放行），没有 waiting
  // 行时一次都不算（没有 Priority Window 单的请求不多付 Tier 的查询）。
  it("阶段只在快照里查一次：本页有 Priority Window 单时 newcomer waiting、senior 的行改回 open（Tier 各算 1 次），本页没有 waiting 行时 Tier 一次都不算", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedPriorityWindowJob();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 造数的调用不计入：换上 proxy 后每次跑 loader 之前清零，先断言
    // 列表内容再断言计数（列表为空时计数断言会空过）。
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;
    const runLoader = async () => {
      repoCounted.reset();
      return (await loader(
        jobsLoaderArgs({ Cookie: cookie }),
      )) as { rows: Array<Record<string, unknown>> };
    };

    // newcomer（默认规则）：本页有 waiting 行 → Tier 算一次，仍 waiting
    //（opensAt = priorityUntil）；阶段查询绝迹、快照 1 次。
    const newcomerRows = await runLoader();
    expect(newcomerRows.rows).toHaveLength(1);
    expect(newcomerRows.rows[0].id).toBe(job.id);
    expect(newcomerRows.rows[0].opensAt).toBe(PRIORITY_UNTIL);
    expect(repoCounted.calls.browseOpenJobs).toBe(1);
    expect(
      Object.hasOwn(repoCounted.calls, "listActiveOpenJobPhases"),
    ).toBe(false);
    expect(repoCounted.calls.listTierRules).toBe(1);
    expect(repoCounted.calls.workerTierStats).toBe(1);

    // senior（skilled / senior 档降到 0 单 / 无评分要求，写法照上面的
    //「Tier 够」用例）：本页仍有 waiting 行 → Tier 再算一次，waiting 行
    // 改回 open（opensAt null，键与 open 行一致）。
    await workerRouteState.repo!.saveTierRules(
      DEFAULT_TIER_RULES.map((rule) =>
        rule.tier === "skilled" || rule.tier === "senior"
          ? { ...rule, minCompletedJobs: 0, minAverageRating: null }
          : rule,
      ),
    );
    const seniorRows = await runLoader();
    expect(seniorRows.rows).toHaveLength(1);
    expect(seniorRows.rows[0].id).toBe(job.id);
    expect(seniorRows.rows[0].opensAt).toBe(null);
    expect(repoCounted.calls.browseOpenJobs).toBe(1);
    expect(repoCounted.calls.listTierRules).toBe(1);

    // 拨过 priorityUntil（公开阶段）：本页没有 waiting 行 → Tier 一次都
    // 不算（listTierRules 没有调用）。
    workerRouteState.clock!.advance(61 * 60_000); // 08:00 → 09:01，已公开
    const publicRows = await runLoader();
    expect(publicRows.rows).toHaveLength(1);
    expect(publicRows.rows[0].opensAt).toBe(null);
    expect(Object.hasOwn(repoCounted.calls, "listTierRules")).toBe(false);
  });

  it("被 Block 的单不逐张查阶段：部分被 Block 时阶段查询只在快照里（listActiveOpenJobPhases 绝迹）、listJobOpenPhases 不再调；全被 Block 时同样快照 1 次，先 Block 再阶段的过滤顺序不变", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // requester-1 的两张（会被 Block）+ requester-2 的一张（不被 Block，
    // 无阶段记录判 open）。
    await seedPriorityWindowJob(0);
    await seedPriorityWindowJob(1);
    const open = await seedOpenJob(workerRouteState.repo!, undefined, {
      requesterId: "requester-2",
      slot: 5,
    });
    await workerRouteState.repo!.setRequesterMark(
      "requester-1",
      "worker-1",
      "block",
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 部分被 Block：requester-1 的单按不存在滤掉（#874），requester-2
    // 的仍在；#3568 起阶段查询并入快照（命令不再单独查阶段），仍生效
    // 阶段的逐张 / 事务外查询都不再发。
    const listActive = vi.spyOn(
      workerRouteState.repo!,
      "listActiveOpenJobPhases",
    );
    const listPhases = vi.spyOn(workerRouteState.repo!, "listJobOpenPhases");
    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { rows: Array<Record<string, unknown>> };
    expect(result.rows.map((row) => row.id)).toEqual([open.id]);
    expect(listActive).not.toHaveBeenCalled();
    expect(listPhases).not.toHaveBeenCalled();
    listActive.mockRestore();
    listPhases.mockRestore();

    // 全被 Block：一张不剩，快照事务照开（候选拿不到前无从判断一张都
    // 没剩），阶段查询跟着快照走（#3568）。
    await workerRouteState.repo!.setRequesterMark(
      "requester-2",
      "worker-1",
      "block",
    );
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;
    repoCounted.reset();
    const empty = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { rows: Array<Record<string, unknown>> };
    expect(empty.rows).toHaveLength(0);
    // Block 过滤在同步 pick 里做（先可见性、Credential，再 Block，再
    // 阶段）；port 的 listActiveOpenJobPhases 绝迹，阶段由快照端口带出。
    expect(repoCounted.calls.listActiveOpenJobPhases).toBeUndefined();
    // 标记一次查出（#3355）：全被 Block 也只查 1 次，不再按 Requester 逐查。
    expect(repoCounted.calls.listRequesterMarksForWorker).toBe(1);
    // 候选走只读快照端口（#3360），不再整表读 open 单。
    expect(repoCounted.calls.browseOpenJobs).toBe(1);
    expect(repoCounted.calls.listOpenJobs).toBeUndefined();
  });

  // #3355（#3299）：标记整批查一次，loader 查库次数不随 Requester 数
  // 增长——1 个 Requester 与 5 个不同 Requester（含 Block 与 Favorite）
  // 时整份 repo 调用相同。被 Block 的 4 家的单在评分 / 组织名之前就被
  // 滤掉，评分（#3357）与组织名（#3358）随可见行 Requester 数的部分
  // 不在本票范围：两边可见行相同，计数可比。
  it("查库次数不随 Requester 数增长：1 个与 5 个不同 Requester（含 Block 与 Favorite）时整份 repo 调用相同，listRequesterMarksForWorker 1 次、getRequesterMark 0 次", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 专属期内的单（favoriteUntil 08:30 还没到）：Favorite 可见、被
    // Block 的滤掉，本票要覆盖的两种标记都在专属期内。
    const seedExclusiveWindowJob = async (
      slot: number,
      requesterId: string,
    ): Promise<Job> => {
      const job = await seedOpenJob(workerRouteState.repo!, undefined, {
        slot,
        requesterId,
      });
      await workerRouteState.repo!.saveJobOpenPhase(job.id, {
        favoriteUntil: new Date("2027-01-10T08:30:00.000Z"),
        priorityUntil: new Date(PRIORITY_UNTIL),
      });
      return job;
    };
    const job = await seedExclusiveWindowJob(0, "requester-1");
    await workerRouteState.repo!.setRequesterMark(
      "requester-1",
      "worker-1",
      "favorite",
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 造数的调用不计入：换上 proxy 后每次跑 loader 之前清零，跑完断言
    // 整份调用表（getServerMarketplace 每次都从 state 读 repo）。
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;
    const runLoader = async () => {
      repoCounted.reset();
      const result = (await loader(
        jobsLoaderArgs({ Cookie: cookie }),
      )) as { rows: Array<Record<string, unknown>> };
      return result;
    };

    const withOneRows = await runLoader();
    // 计数断言前先断言列表内容：1 张、专属期内的 Favorite（open，没有
    // 开放时刻）——列表为空时计数断言会空过。
    expect(withOneRows.rows.map((row) => row.id)).toEqual([job.id]);
    expect(withOneRows.rows[0].opensAt).toBe(null);
    const withOne = { ...repoCounted.calls };
    expect(withOne.listRequesterMarksForWorker).toBe(1);
    expect(Object.hasOwn(withOne, "getRequesterMark")).toBe(false);

    // 再来 4 家不同 Requester 的单，全部标 Block：只有 requester-1 的
    // Favorite 单还在。造数的调用在下次 runLoader 的 reset() 里清掉。
    const more: Job[] = [];
    for (let slot = 1; slot < 5; slot++) {
      more.push(
        await seedExclusiveWindowJob(slot, `requester-${slot + 1}`),
      );
      await workerRouteState.repo!.setRequesterMark(
        `requester-${slot + 1}`,
        "worker-1",
        "block",
      );
    }
    expect(more).toHaveLength(4);

    const withFiveRows = await runLoader();
    // Block 的 4 家的单被过滤，列表仍只有 requester-1 的 Favorite 单。
    expect(withFiveRows.rows.map((row) => row.id)).toEqual([job.id]);
    expect(withFiveRows.rows[0].opensAt).toBe(null);
    const withFive = { ...repoCounted.calls };

    // 整份调用表相同：不随 Requester 数（1 → 5，可见单 1 张不变）增长。
    expect(withFive).toEqual(withOne);
    // 明确锁定关键三项（整批标记查询、逐 Requester 逐查绝迹、阶段查询
    // 并入快照——#3568 起 port 的 listActiveOpenJobPhases 绝迹）。
    expect(withFive.listRequesterMarksForWorker).toBe(1);
    expect(Object.hasOwn(withFive, "getRequesterMark")).toBe(false);
    expect(Object.hasOwn(withFive, "listActiveOpenJobPhases")).toBe(false);
  });
});

describe("/worker 入口（worker.index）", () => {
  it("未登录：302 到 /login", async () => {
    const { loader } = await loadIndex();

    const caught = await catchThrown(() => loader(indexLoaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect((caught as Response).headers.get("Location")).toMatch(/^\/login/);
  });

  it("Worker 登录：302 到 /worker/jobs", async () => {
    const { loader, commitLogin } = await loadIndex();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // redirect 是 return（不是 throw）：loader 正常返回 Response。
    const result = await loader(indexLoaderArgs({ Cookie: cookie }));

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe("/worker/jobs");
  });

  it("Requester 登录：403", async () => {
    const { loader, commitLogin } = await loadIndex();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      loader(indexLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });
});
// 资料未填全（#1535）：loader 固定多查一次自己的资料，下发布尔
// profileIncomplete，页面据此显示引导提示与空列表文案。种子的 worker-1
// 资料完整（suburb + 全部 Category），worker-3 没存过资料（整行不存在）。
describe("/worker/jobs loader：资料未填全（#1535）", () => {
  it("资料完整（有 suburb、有 Category）：profileIncomplete false，homeArea 带常驻区域（#2426）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as {
      profileIncomplete: boolean;
      homeArea: unknown;
      homeCenter: unknown;
    };

    expect(result.profileIncomplete).toBe(false);
    // 距离说明（#2426）的常驻区域：种子资料常驻 Ōtāhuhu / Auckland。
    expect(result.homeArea).toEqual({
      suburb: "Ōtāhuhu",
      city: "Auckland",
    });
    // 常驻区域中心点（#2453）：等于 suburb 中心点大表里的值，只有
    // lat / lng 两个键。
    expect(result.homeCenter).toEqual(lookupSuburb("Ōtāhuhu", "Auckland"));
    expect(Object.keys(result.homeCenter as object).sort()).toEqual([
      "lat",
      "lng",
    ]);
  });

  it("没存过资料：profileIncomplete true，homeArea null（#2426），homeCenter 也 null（#2453）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedOtherWorker();
    const cookie = await commitLogin(new Request("http://x/"), "worker-3");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { profileIncomplete: boolean; homeArea: unknown; homeCenter: unknown };

    expect(result.profileIncomplete).toBe(true);
    expect(result.homeArea).toBeNull();
    expect(result.homeCenter).toBeNull();
  });

  // #2453：资料存了但常驻 suburb 是空白：homeArea 与 homeCenter 都是 null
  //（不拿空 suburb 去查中心点）。
  it("常驻 suburb 为空白：homeArea null，homeCenter null（#2453）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "worker-6",
      phone: "+64210000016",
      role: "worker",
    });
    await saveWorkerProfileFixture(workerRouteState.repo!, "worker-6", {
      suburb: "  ",
      city: "Auckland",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-6");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { homeArea: unknown; homeCenter: unknown };

    expect(result.homeArea).toBeNull();
    expect(result.homeCenter).toBeNull();
  });

  // #2453：资料里的 suburb 查不到中心点（表外地名，这里 city 对不上大区）
  // 时 homeCenter 也是 null——homeArea 仍带原值（说明文案要用），列表为空
  //（常驻 suburb 查不到中心点时任何单都不可见，ADR 0009）。
  it("常驻 suburb 查不到中心点：homeCenter null，homeArea 仍带原值（#2453）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    expect(lookupSuburb("Takanini", "Christchurch")).toBeUndefined();
    await workerRouteState.repo!.createUser({
      id: "worker-5",
      phone: "+64210000015",
      role: "worker",
    });
    await saveWorkerProfileFixture(workerRouteState.repo!, "worker-5", {
      suburb: "Takanini",
      city: "Christchurch",
    });
    // 有一张 Mt Wellington 的开放单，但常驻 suburb 查不到中心点：不可见。
    await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-5");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as {
      rows: Array<Record<string, unknown>>;
      homeArea: unknown;
      homeCenter: unknown;
    };

    expect(result.rows).toHaveLength(0);
    expect(result.homeArea).toEqual({
      suburb: "Takanini",
      city: "Christchurch",
    });
    expect(result.homeCenter).toBeNull();
  });

  it("Category 一个都没勾（categoryIds 空数组）：profileIncomplete true", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "worker-4",
      phone: "+64210000010",
      role: "worker",
    });
    await workerRouteState.repo!.saveWorkerProfile({
      userId: "worker-4",
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: [],
      equipment: [],
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-4");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { profileIncomplete: boolean };

    expect(result.profileIncomplete).toBe(true);
  });
});

// #2010：接单列表与「我的」页共用同一个 Ban 提示（WorkerBanNotice）。
// 是否被 Ban 在 loader 里走命令层 myActiveBan（按 marketplace 的 clock
// 判定，测试拨 workerRouteState.clock），下发形状照 /worker/me：只含
// reason 与 ISO expiresAt，operatorId / bannedAt 不离开服务端。
describe("/worker/jobs loader：Ban 提示（#2010）", () => {
  const REASON = "Repeated no-shows after acceptance";
  // FakeClock 起点（app/test/worker-routes.ts）。
  const NOW = new Date("2027-01-10T08:00:00Z");
  const DAY_MS = 24 * 60 * 60 * 1000;
  /** 有到期日的 Ban：恰好推到到期时刻算已到期（≤ now）。 */
  const EXPIRES_AT = new Date(NOW.getTime() + 7 * DAY_MS);

  async function seedBan(expiresAt: Date | null, reason: string = REASON) {
    const repo = workerRouteState.repo!;
    await seedWorkerRouteUsers(repo);
    const ok = await repo.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason,
      expiresAt,
      at: NOW,
    });
    if (!ok) {
      throw new Error("banWorker 意外返回 false");
    }
  }

  it("有到期日：loader 下发完整 ban（整对象只含 reason 与 ISO expiresAt），operatorId / bannedAt 不离开服务端", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedBan(EXPIRES_AT);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { ban: { reason: string; expiresAt: string | null } | null };

    // 整个对象相等：多出 operatorId / bannedAt 会在这条就变红。
    expect(result.ban).toEqual({
      reason: REASON,
      expiresAt: EXPIRES_AT.toISOString(),
    });
  });

  it("不设到期：expiresAt 为 null（持续到解除）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedBan(null);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { ban: { reason: string; expiresAt: string | null } | null };

    expect(result.ban).toEqual({ reason: REASON, expiresAt: null });
  });

  it("解除后：ban 为 null", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedBan(EXPIRES_AT);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const banned = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { ban: unknown };
    expect(banned.ban).toEqual({
      reason: REASON,
      expiresAt: EXPIRES_AT.toISOString(),
    });

    const lifted = await workerRouteState.repo!.unbanWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Appeal accepted",
      at: new Date(NOW.getTime() + DAY_MS),
    });
    expect(lifted).toBe(true);

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { ban: unknown };
    expect(result.ban).toBeNull();
  });

  it("时钟推进到到期时刻后：ban 为 null（到期那一刻起不再算 Ban）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedBan(EXPIRES_AT);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const banned = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { ban: unknown };
    expect(banned.ban).toEqual({
      reason: REASON,
      expiresAt: EXPIRES_AT.toISOString(),
    });

    // 拨 marketplace 的钟（workerRouteState.clock）：now === expiresAt，
    // 边界按「到期那一刻起不再拦」（activeBanOf）。
    workerRouteState.clock!.advance(7 * DAY_MS);

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { ban: unknown };
    expect(result.ban).toBeNull();
  });

  // #3534：理由并进标题的同一批翻译——整页仍只查 1 次缓存（#2476 的
  // 口径不变），译文按输入下标对齐：前 n 位回填各行标题，第 n 位是
  // 理由译文（ban 为 null 时末位是标题，所以按下标取，不用 .at(-1)）。
  it("中文理由、en 阅读者，另有需翻译的标题：理由译文落在 ban.translatedReason，标题译文落对行，getManyCalls 为 1", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const reason = "多次接单后无故缺席";
    const { loader, commitLogin } = await loadJobs();
    await seedBan(EXPIRES_AT, reason);
    await seedOpenJob(workerRouteState.repo!, undefined, {
      content: { title: "花园修剪", text: "修剪草坪", lang: "zh-CN" },
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as {
      rows: Array<{ title: string; translatedTitle?: string }>;
      ban: {
        reason: string;
        expiresAt: string | null;
        translatedReason?: string;
      } | null;
    };

    // 标题与理由各缺一个键的译文，逐条串行调 Translator；译文各落各位。
    expect(result.rows[0].translatedTitle).toBe("[en] 花园修剪");
    expect(result.ban).toEqual({
      reason,
      expiresAt: EXPIRES_AT.toISOString(),
      translatedReason: `[en] ${reason}`,
    });
    expect(translator.calls).toEqual([
      { text: "花园修剪", toLang: "en" },
      { text: reason, toLang: "en" },
    ]);
    // 理由并进标题的同一批：loader 只批量查 1 次缓存（验收标准 2）。
    expect(workerRouteState.translation.cache!.getManyCalls).toBe(1);
  });

  it("中文理由、zh-CN 阅读者：同语言不翻译，ban 不带 translatedReason 键", async () => {
    const translator = new RecordingTranslator();
    workerRouteState.translation.translator = translator;
    const reason = "多次接单后无故缺席";
    const { loader, commitLogin } = await loadJobs();
    await seedBan(EXPIRES_AT, reason);
    await workerRouteState.repo!.updateUserLang("worker-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { ban: Record<string, unknown> | null };

    // 整对象相等：多出 translatedReason 键会在这条变红。
    expect(result.ban).toEqual({
      reason,
      expiresAt: EXPIRES_AT.toISOString(),
    });
    // 同语言连 Translator 都不调。
    expect(translator.calls).toHaveLength(0);
  });

  it("Translator 抛错：loader 照常返回，ban 只带原理由（无 translatedReason），恰好记一行日志", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    workerRouteState.translation.translator = {
      translate: async () => {
        throw new Error("boom");
      },
    };
    const reason = "多次接单后无故缺席";
    const { loader, commitLogin } = await loadJobs();
    await seedBan(EXPIRES_AT, reason);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // translateMany 把失败收口成 undefined，loader 不往外抛（页面 200）。
    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { ban: Record<string, unknown> | null };
    expect(result.ban).toEqual({
      reason,
      expiresAt: EXPIRES_AT.toISOString(),
    });

    // 种子行全与阅读者同语言（本用例不种 Job），只有理由一个键失败：
    // 恰好记一行 console.error，文案固定、不带正文（#1361）。
    expect(err.mock.calls).toEqual([["内容翻译失败，显示原文（Error）"]]);
    err.mockRestore();
  });
});

// #2815 X9：Jobs 列表顶部的受限横幅。只有没被 Ban 且 grabBlock 是
// suspended 时才下发 suspension——原因码 + 服务端按界面语言格式化好
// 的恢复时刻，不带分数、事件明细（#898 的隐私口径）；同时被 Ban 时
// 只出 Ban 横幅（suspension 为 null）。造暂停照
// worker.jobs.$jobId.test.ts 的 seedSuspendedWorkerAndTargetJob：三次
// grab + abandon（slot 错开 3 小时），三次放弃都落在夹具时钟这一刻，
// 暂停到 2027-01-17T08:00Z；放弃的开工前单回到 open、留在列表里。
describe("/worker/jobs loader：暂停接单受限横幅（#2815 X9）", () => {
  const NOW = new Date("2027-01-10T08:00:00Z");
  const DAY_MS = 24 * 60 * 60 * 1000;
  const SUSPENDED_UNTIL = new Date("2027-01-17T08:00:00Z");

  /** 造一个暂停中的 worker-1：三次 Grab 后 Abandon 触发 Reliability
   *  暂停（abandonment）。返回放弃数（= 3，查库次数断言要用）。 */
  async function seedSuspension(): Promise<number> {
    const { getServerMarketplace } = await import("../core/marketplace.server");
    const marketplace = getServerMarketplace();
    for (let slot = 0; slot < 3; slot += 1) {
      const job = await seedOpenJob(workerRouteState.repo!, undefined, {
        slot,
      });
      const assignment = await marketplace.grab("worker-1", job.id);
      await marketplace.abandon("worker-1", assignment.id);
    }
    return 3;
  }

  async function seedBan() {
    const ok = await workerRouteState.repo!.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Repeated no-shows after acceptance",
      expiresAt: new Date(NOW.getTime() + 7 * DAY_MS),
      at: NOW,
    });
    if (!ok) {
      throw new Error("banWorker 意外返回 false");
    }
  }

  it("被暂停：suspension 只有 cause 与 untilText 两键，untilText 是服务端按语言格式化好的恢复时刻", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedSuspension();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as {
      suspension: { cause: string; untilText: string } | null;
      rows: Array<Record<string, unknown>>;
    };

    // 开工前放弃的 3 张单回到 open，仍在列表里（行数断言，防计数 /
    // 下发断言空过）。
    expect(result.rows).toHaveLength(3);
    // toEqual 整体比对：多出 score / factors / 事件明细会在这条变红。
    expect(result.suspension).toEqual({
      cause: "abandonment",
      untilText: formatDateTime(SUSPENDED_UNTIL, "en"),
    });
  });

  it("没被暂停：suspension 为 null", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { suspension: unknown };

    expect(result.suspension).toBeNull();
  });

  it("同时被 Ban 又被暂停：只出 Ban 横幅——suspension 为 null、ban 不为 null", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedSuspension();
    // 先造暂停再 Ban：被 Ban 期间 Grab 被拦，造暂停的 grab 必须在前。
    await seedBan();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as {
      suspension: unknown;
      ban: { reason: string } | null;
    };

    expect(result.suspension).toBeNull();
    expect(result.ban).not.toBeNull();
  });

  it("时钟推进过暂停到期后：suspension 为 null（grabBlock 不再是 suspended）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedSuspension();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 推到暂停到期那一刻起不再拦（按 marketplace 的钟，grabBlock 变空）。
    workerRouteState.clock!.advance(7 * DAY_MS);

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { suspension: unknown };

    expect(result.suspension).toBeNull();
  });

  // getReliability 只读本人 Assignment（listAssignmentsForWorker 一次，
  // #3299，不再整表 listAssignments），再按本人的每次放弃各查一次
  // getJob——只随放弃数变化，不随 Job 数增长。照上面「查库次数不随
  // 开放单数增长」（#1101）的写法：换上 countingProxy 后每次跑 loader
  // 之前清零，比较 1 张和 5 张开放单时整份 repo 的调用表；两次之间的
  // 放弃数必须一样（不加新的放弃）。
  it("只暂停：查库次数不随开放单数增长——1 张和 5 张开放单时整份 repo 调用相同", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedSuspension();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;
    const runLoader = async () => {
      repoCounted.reset();
      return (await loader(
        jobsLoaderArgs({ Cookie: cookie }),
      )) as {
        rows: Array<Record<string, unknown>>;
        suspension: unknown;
      };
    };

    await seedOpenJob(workerRouteState.repo!, undefined, { slot: 3 });
    const withOne = await runLoader();
    expect(withOne.rows).toHaveLength(4); // 3 张放弃回 open + 新 1 张
    expect(withOne.suspension).not.toBeNull();
    const one = { ...repoCounted.calls };

    for (const slot of [4, 5, 6, 7]) {
      await seedOpenJob(workerRouteState.repo!, undefined, { slot });
    }
    const withFive = await runLoader();
    expect(withFive.rows).toHaveLength(8);
    const five = { ...repoCounted.calls };

    expect(five).toEqual(one);
    // #3299：Reliability 只读本人——整表 listAssignments 一次也不出现，
    // 换成 listAssignmentsForWorker 恰好 1 次；逐条 getJob 只随本人放
    // 弃数（seedSuspension 的 3 次）变化，不随开放单数增长。
    expect(five.listAssignments).toBeUndefined();
    expect(five.listAssignmentsForWorker).toBe(1);
    expect(five.getJob).toBe(3);
  });

  it("暂停 + Ban：查库次数同样不随开放单数增长（suspension 为 null 但仍要判定）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedSuspension();
    await seedBan();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;
    const runLoader = async () => {
      repoCounted.reset();
      return (await loader(
        jobsLoaderArgs({ Cookie: cookie }),
      )) as {
        rows: Array<Record<string, unknown>>;
        suspension: unknown;
        ban: unknown;
      };
    };

    await seedOpenJob(workerRouteState.repo!, undefined, { slot: 3 });
    const withOne = await runLoader();
    expect(withOne.rows).toHaveLength(4);
    expect(withOne.suspension).toBeNull();
    expect(withOne.ban).not.toBeNull();
    const one = { ...repoCounted.calls };

    for (const slot of [4, 5, 6, 7]) {
      await seedOpenJob(workerRouteState.repo!, undefined, { slot });
    }
    const withFive = await runLoader();
    expect(withFive.rows).toHaveLength(8);
    const five = { ...repoCounted.calls };

    expect(five).toEqual(one);
  });
});

// #3030：工作权利过期 / Reliability 过低两种受限横幅的 loader 数据。
// 过期判定与核验页同口径（workRightsStatusFrom）：只有已通过记录的工作
// 权利是签证、且签证到期日已过才算过期，没提交过的不算；分数过低按
// getReliability 的 grabBlock（reliabilityLow，暂停优先于低分）。两种都
// 只在没被 Ban 时下发——被 Ban 时只显示 Ban 横幅；都不带分数。
describe("/worker/jobs loader：工作权利过期与分数过低受限横幅（#3030）", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  async function seedBan() {
    const ok = await workerRouteState.repo!.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Repeated no-shows after acceptance",
      expiresAt: new Date(new Date("2027-01-10T08:00:00Z").getTime() + 7 * DAY_MS),
      at: new Date("2027-01-10T08:00:00Z"),
    });
    if (!ok) {
      throw new Error("banWorker 意外返回 false");
    }
  }

  /** 造「分数过低但没被暂停」的 worker-1：抢两张错窗的单（slot 0 / 1，
   *  窗口 01-11 20:00Z / 23:00Z 起），推到各自开工后放弃——afterStart
   *  −30 × 2 → 40 分；2 次 < 暂停门槛的 3 次，只有低分没有暂停。第一
   *  次放弃后 70 分仍过 Grab 门槛（60），第二张抢得到。 */
  async function seedLowScore(): Promise<void> {
    const { getServerMarketplace } = await import("../core/marketplace.server");
    const marketplace = getServerMarketplace();
    const first = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 0,
    });
    const firstAssignment = await marketplace.grab("worker-1", first.id);
    workerRouteState.clock!.advance(DAY_MS + 13 * 3_600_000); // 01-11 21:00Z
    await marketplace.abandon("worker-1", firstAssignment.id);
    const second = await seedOpenJob(workerRouteState.repo!, undefined, {
      slot: 1,
    });
    const secondAssignment = await marketplace.grab("worker-1", second.id);
    workerRouteState.clock!.advance(3 * 3_600_000); // 01-12 00:00Z
    await marketplace.abandon("worker-1", secondAssignment.id);
  }

  it("签证已过期（已通过的 open_work_visa）：workRightsExpired true；分数够时 reliabilityLow false", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedVerifiedIdentity("worker-1", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: IDENTITY_EXPIRED_ON,
    });
    await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as {
      workRightsExpired: unknown;
      reliabilityLow: unknown;
      suspension: unknown;
      rows: unknown[];
    };

    // 列表真有单，横幅判定才不是空过（#1101）。
    expect(result.rows).toHaveLength(1);
    expect(result.workRightsExpired).toBe(true);
    expect(result.reliabilityLow).toBe(false);
    expect(result.suspension).toBeNull();
  });

  it("签证过期且新提交待审核（#3073）：workRightsPendingReview true、workRightsExpired false（同一位置只出审核中横幅）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedVerifiedIdentity("worker-1", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: IDENTITY_EXPIRED_ON,
    });
    // 再提交一条带类型的新工作权利，正在等审核（类型用公民即可，判断
    // 只看是否带类型）。
    await seedIdentityRecord(
      workerRouteState.identityStore!,
      "worker-1",
      "pending",
      IDENTITY_VALID_UNTIL,
      { type: "citizen" },
    );
    await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as {
      workRightsPendingReview: unknown;
      workRightsExpired: unknown;
      identity: unknown;
      rows: unknown[];
    };

    // 列表真有单，横幅判定才不是空过（#1101）。
    expect(result.rows).toHaveLength(1);
    expect(result.workRightsPendingReview).toBe(true);
    expect(result.workRightsExpired).toBe(false);
    // 证件仍有效：不误出未核验 / 审核身份横幅（verified + 待审重交）。
    expect(result.identity).toBe("verified");
  });

  it("签证没到期但新提交待审核（#3073）：workRightsPendingReview false（已通过的签证仍有效，不出审核中横幅）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedVerifiedIdentity("worker-1", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: "2099-01-01",
    });
    await seedIdentityRecord(
      workerRouteState.identityStore!,
      "worker-1",
      "pending",
      IDENTITY_VALID_UNTIL,
      { type: "citizen" },
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { workRightsPendingReview: unknown };

    expect(result.workRightsPendingReview).toBe(false);
  });

  it("签证没到期：workRightsExpired false", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedVerifiedIdentity("worker-1", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: "2099-01-01",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { workRightsExpired: unknown };

    expect(result.workRightsExpired).toBe(false);
  });

  it("证件和签证都已过期：按 Grab 判定的优先级算未核验，identity expired、workRightsExpired false（只出未核验横幅）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedVerifiedIdentity("worker-1", IDENTITY_EXPIRED_ON, {
      type: "open_work_visa",
      visaExpiresOn: IDENTITY_EXPIRED_ON,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { workRightsExpired: unknown; identity: unknown };

    expect(result.identity).toBe("expired");
    expect(result.workRightsExpired).toBe(false);
  });

  it("公民（工作权利不随签证到期）：workRightsExpired false", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedVerifiedIdentity("worker-1");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { workRightsExpired: unknown };

    expect(result.workRightsExpired).toBe(false);
  });

  it("从没提交过核验：workRightsExpired false（不过期横幅不给没提交过的工人）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { workRightsExpired: unknown };

    expect(result.workRightsExpired).toBe(false);
  });

  it("签证过期 + 被 Ban：workRightsExpired false——被 Ban 时只显示 Ban 横幅", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedVerifiedIdentity("worker-1", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: IDENTITY_EXPIRED_ON,
    });
    await seedBan();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as {
      workRightsExpired: unknown;
      ban: unknown;
    };

    expect(result.workRightsExpired).toBe(false);
    expect(result.ban).not.toBeNull();
  });

  it("分数过低（开工后放弃 2 次，40 分）：reliabilityLow true、suspension null（没到暂停门槛）", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedLowScore();
    // 放弃后开工的单转 expired 不进列表，补一张没动过的单撑住列表。
    await seedOpenJob(workerRouteState.repo!, undefined, { slot: 2 });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as {
      workRightsExpired: unknown;
      reliabilityLow: unknown;
      suspension: unknown;
      rows: unknown[];
    };

    expect(result.rows).toHaveLength(1);
    expect(result.reliabilityLow).toBe(true);
    expect(result.suspension).toBeNull();
    expect(result.workRightsExpired).toBe(false);
  });

  it("分数过低 + 被 Ban：reliabilityLow false——被 Ban 时只显示 Ban 横幅", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 先造低分再 Ban：被 Ban 期间 Grab 被拦，造低分的 grab 必须在前。
    await seedLowScore();
    await seedBan();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as {
      reliabilityLow: unknown;
      ban: unknown;
    };

    expect(result.reliabilityLow).toBe(false);
    expect(result.ban).not.toBeNull();
  });
});

// #2520：未核验横幅。核验状态由 store 直查推导（latestFor +
// latestVerifiedFor + verifiedWorkerIds 各 1 次，与核验页 / #3030 同一
// 组查询），loader 只下发状态字符串。
describe("/worker/jobs loader：未核验横幅的核验状态（#2520）", () => {
  const CASES = [
    { state: "none", expected: "none" },
    { state: "pending", expected: "pending" },
    { state: "rejected", expected: "rejected" },
    { state: "expired", expected: "expired" },
    { state: "verified", expected: "verified" },
    // 已通过后重新提交待审核：旧的通过仍有效，算已核验。
    { state: "verifiedPendingResubmission", expected: "verified" },
  ] as const;

  for (const { state, expected } of CASES) {
    it(`核验记录为 ${state} 时下发 identity: "${expected}"（只有状态字符串）`, async () => {
      const { loader, commitLogin } = await loadJobs();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await seedIdentityState(state);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await loader(
        jobsLoaderArgs({ Cookie: cookie }),
      )) as { identity: unknown };

      // 整值相等：下发记录对象、照片 ref 或驳回理由都会在这条变红。
      expect(result.identity).toBe(expected);
    });
  }

  it("别的 Worker 已核验不影响本人：仍是 none", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedOtherWorker();
    await seedIdentityState("verified", "worker-2");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      jobsLoaderArgs({ Cookie: cookie }),
    )) as { identity: unknown };

    expect(result.identity).toBe("none");
  });

  it("核验状态查询次数固定：1 张和 5 张开放单时 latestFor 1 次、latestVerifiedFor 1 次、verifiedWorkerIds 1 次", async () => {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedOpenJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const counted = countingProxy(
      (workerRouteState.identityStore ??=
        new InMemoryIdentityVerificationStore()),
    );
    workerRouteState.identityStore = counted.proxy;
    const runLoader = async () => {
      counted.reset();
      return (await loader(jobsLoaderArgs({ Cookie: cookie }))) as {
        rows: unknown[];
        identity: unknown;
      };
    };

    const withOne = await runLoader();
    // 先断言列表真的有单，计数断言才不会空过。
    expect(withOne.rows).toHaveLength(1);
    expect(withOne.identity).toBe("none");
    expect({ ...counted.calls }).toEqual({
      latestFor: 1,
      latestVerifiedFor: 1,
      verifiedWorkerIds: 1,
    });

    for (let slot = 1; slot < 5; slot++) {
      await seedOpenJob(workerRouteState.repo!, undefined, { slot });
    }
    const withFive = await runLoader();
    expect(withFive.rows).toHaveLength(5);
    expect({ ...counted.calls }).toEqual({
      latestFor: 1,
      latestVerifiedFor: 1,
      verifiedWorkerIds: 1,
    });
  });
});

// #2574：loader 下发视图（只有精确的 ?view=map 是地图，非法值的全类别
// 由 app/worker/job-view.test.ts 覆盖）与底图 key（trim 后的值，没配为
// null；#2575 起只在 ?view=map 时下发——列表视图用不到底图，key 不出
// 页面）。env 一律显式 stub 成字符串：undefined 时 readBasemapKey 会去读
// 工作目录的 .env，测试不能受宿主文件影响。
describe("/worker/jobs loader：视图与底图 key（#2574）", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function loadAs(query: string) {
    const { loader, commitLogin } = await loadJobs();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    return (await loader(jobsLoaderArgs({ Cookie: cookie }, query))) as {
      view: unknown;
      basemapKey: unknown;
      sort: unknown;
    };
  }

  it("没配 key（空串）：basemapKey 为 null；不带 ?view：view 为 list", async () => {
    vi.stubEnv("LINZ_BASEMAPS_API_KEY", "");
    const result = await loadAs("");

    expect(result.basemapKey).toBeNull();
    expect(result.view).toBe("list");
  });

  it("key 只有空白：basemapKey 为 null", async () => {
    vi.stubEnv("LINZ_BASEMAPS_API_KEY", "   ");
    const result = await loadAs("");

    expect(result.basemapKey).toBeNull();
  });

  it("配了 \"  k1  \" 但没带 ?view=map：basemapKey 不下发（只在地图视图下发，#2575 review）", async () => {
    vi.stubEnv("LINZ_BASEMAPS_API_KEY", "  k1  ");
    const result = await loadAs("");

    expect(result.basemapKey).toBeNull();
  });

  it("?view=map：view 为 map，basemapKey 为 trim 后的 key，sort 不受影响", async () => {
    vi.stubEnv("LINZ_BASEMAPS_API_KEY", "  k1  ");
    const result = await loadAs("?sort=distance&view=map");

    expect(result.view).toBe("map");
    expect(result.basemapKey).toBe("k1");
    expect(result.sort).toBe("distance");
  });

  it.each(["?view=MAP", "?view=%EF%BD%8D%EF%BD%81%EF%BD%90", "?view=map%09", "?view="])(
    "%s：view 回落 list",
    async (query) => {
      vi.stubEnv("LINZ_BASEMAPS_API_KEY", "k1");
      const result = await loadAs(query);

      expect(result.view).toBe("list");
    },
  );
});
