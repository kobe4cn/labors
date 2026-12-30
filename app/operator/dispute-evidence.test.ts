// app/operator/dispute-evidence.ts 的拼装规则（#1211，Dispute 7b/10）：
// Assignment 不存在时返回 undefined 且不查 Dispute 与聊天（%00 一类的
// id 不能进 chat store）；返工重交后旧完工照片在打回的 evidencePhotoRefs
// 里；Variation 全部列出（金额与状态）；聊天按存储顺序（即时间顺序）
// 返回；没有 Dispute 记录、或记录还没有说明，dispute 都是 undefined。
// 路由接线与权限门禁在 app/routes/operator.disputes.$assignmentId.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createChat, InMemoryChatStore } from "../core/chat";
import { PRESET_CATEGORIES, snapshotOf } from "../core/category";
import {
  createDisputes,
  InMemoryDisputeStore,
  type DisputeRecord,
} from "../core/dispute";
import { roundDistanceKm } from "../core/distance-rounding";
import { FakeClock, FakeNotifier, InMemoryPhotoStore } from "../core/fakes";
import { haversineKm, type LatLng } from "../core/geo";
import { snapLatLng } from "../core/geo-fix";
import { InMemoryRepository } from "../core/fakes/repository/in-memory-repository";
import { lookupSuburb } from "../core/nz-suburbs";
import type { Assignment, GeoFix, LocalizedText, NewJob } from "../core/ports";
import { acceptanceDistanceRow } from "../routes/requester.jobs.$jobId";
import {
  disputeRulingStatus,
  loadDisputeEvidence,
  locationCheckView,
} from "./dispute-evidence";

const NOW = new Date("2026-12-14T03:00:00Z");

/** 原文即英文的最简 LocalizedText。 */
function en(text: string): LocalizedText {
  return { text, lang: "en" };
}

let repo: InMemoryRepository;
/** 同一测试里造多条 Assignment 时手机号不能撞（createUser 唯一约束）。 */
let seedSeq = 0;

beforeEach(() => {
  repo = new InMemoryRepository();
  seedSeq = 0;
});

/** 造 requester-1 / worker-1 / Job，Grab 出一条 Assignment 再按 overrides 改写。 */
async function seedAssignment(
  overrides: Partial<Assignment> = {},
  // Job 的改写（#1902 定位核对要地址与品类）：默认的 Job 没有地址，
  // 定位核对选不出对比点。
  jobOverrides: Partial<NewJob> = {},
): Promise<Assignment> {
  seedSeq += 1;
  const requester = seedSeq === 1 ? "requester-1" : `requester-dup-${seedSeq}`;
  const worker = seedSeq === 1 ? "worker-1" : `worker-dup-${seedSeq}`;
  await repo.createUser({ id: requester, phone: `+6421${String(seedSeq).padStart(8, "0")}`, role: "requester" });
  await repo.createUser({ id: worker, phone: `+6422${String(seedSeq).padStart(8, "0")}`, role: "worker" });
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
    ...jobOverrides,
  });
  const grabbed = await repo.claimJob(job.id, worker, new Date("2026-12-13T19:00:00Z"));
  const assignment = await repo.transitionAssignment(
    {
      ...grabbed!,
      ...overrides,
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
  return assignment!;
}

/** 组装与生产同构的三个依赖（内存替身），返回它们与 viewer。 */
async function depsFor() {
  await repo.createUser({ id: "operator-2", phone: "+64210000005", role: "operator" });
  const viewer = (await repo.getUser("operator-2"))!;
  const clock = new FakeClock(NOW);
  const chat = createChat({
    clock,
    repo,
    store: new InMemoryChatStore(),
    notifier: new FakeNotifier(),
  });
  const disputeStore = new InMemoryDisputeStore(repo);
  const disputes = createDisputes({
    clock,
    repo,
    store: disputeStore,
    photos: new InMemoryPhotoStore(),
  });
  return { viewer, chat, disputes, disputeStore };
}

describe("loadDisputeEvidence", () => {
  it("Assignment 不存在：返回 undefined，且不调用 chat.list 与 disputes.get", async () => {
    const { viewer, chat, disputes } = await depsFor();
    const chatSpy = vi.spyOn(chat, "list");
    const disputesSpy = vi.spyOn(disputes, "get");

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      "no-such-assignment",
    );

    expect(result).toBeUndefined();
    expect(chatSpy).not.toHaveBeenCalled();
    expect(disputesSpy).not.toHaveBeenCalled();
  });

  it("完工证据与两次打回：当前证据是重交后的，旧照片在打回的 evidencePhotoRefs 里", async () => {
    const assignment = await seedAssignment({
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
          // 打回时的第一版完工照片快照（#321）。
          evidencePhotoRefs: ["first-1", "first-2"],
          rejectedAt: new Date("2026-12-13T21:30:00Z"),
        },
        {
          reason: en("Still not right after the redo."),
          photoRefs: ["reject-2"],
          rejectedAt: new Date("2026-12-13T22:55:00Z"),
        },
      ],
    });
    const { viewer, chat, disputes } = await depsFor();
    const titlesSpy = vi.spyOn(repo, "getJobTitles");

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result).toBeDefined();
    expect(result!.title).toBe("Steam-clean lounge carpet");
    expect(result!.status).toBe("disputed");
    // Bad-faith Flag 的标记对象（#2174）：取这条 Assignment 的 requesterId
    //（组织单就是 orgId），loader 不为此再查一次 Assignment。
    expect(result!.requesterId).toBe("requester-1");
    // 当前完工证据是重交后的那一版（旧照片不在这里）。
    expect(result!.evidence).toEqual({
      photos: ["redone-1", "redone-2"],
      note: "Redone as requested.",
      submittedAt: new Date("2026-12-13T22:45:00Z"),
    });
    // 两次打回按存储顺序；旧照片快照原样带出，没有快照的打回是空数组。
    expect(result!.rejections).toHaveLength(2);
    expect(result!.rejections[0]).toEqual({
      reason: "Part of the job is not finished as described, please redo it.",
      photos: ["reject-1"],
      evidencePhotos: ["first-1", "first-2"],
      rejectedAt: new Date("2026-12-13T21:30:00Z"),
    });
    expect(result!.rejections[1]).toEqual({
      reason: "Still not right after the redo.",
      photos: ["reject-2"],
      evidencePhotos: [],
      rejectedAt: new Date("2026-12-13T22:55:00Z"),
    });
    // 标题一次查全（查库次数不随数据量增长，#1101）。
    expect(titlesSpy).toHaveBeenCalledTimes(1);
    expect(titlesSpy).toHaveBeenCalledWith([assignment.jobId]);
  });

  // #1523（#40 决定 2）：证据页下发 Check-in 与完工定位，但只有经纬度
  //（精度、采集时间本页不用）；没有定位的行为 null。
  it("Check-in 与完工定位：各只下发经纬度，不带精度与采集时间", async () => {
    const assignment = await seedAssignment({
      status: "disputed",
      checkInLocation: {
        lat: -36.8485,
        lng: 174.7633,
        accuracyM: 10,
        capturedAt: new Date("2026-12-13T20:05:00Z"),
      },
      evidence: {
        photoRefs: ["done-1"],
        note: en("All done."),
        submittedAt: new Date("2026-12-13T21:45:00Z"),
        location: {
          lat: -36.8501,
          lng: 174.7644,
          accuracyM: 25,
          capturedAt: new Date("2026-12-13T21:40:00Z"),
        },
      },
    });
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.checkInLocation).toEqual({ lat: -36.8485, lng: 174.7633 });
    expect(result!.evidenceLocation).toEqual({ lat: -36.8501, lng: 174.7644 });
  });

  it("Check-in 与完工定位都没有：两个字段都是 null（页面显示「未提供定位」）", async () => {
    const assignment = await seedAssignment({
      status: "disputed",
      evidence: {
        photoRefs: ["done-1"],
        note: en("All done."),
        submittedAt: new Date("2026-12-13T21:45:00Z"),
      },
    });
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.checkInLocation).toBeNull();
    expect(result!.evidenceLocation).toBeNull();
  });

  it("只有 Check-in 定位（完工证据不带定位）：完工定位为 null", async () => {
    const assignment = await seedAssignment({
      status: "disputed",
      checkInLocation: {
        lat: -36.8485,
        lng: 174.7633,
        accuracyM: 10,
        capturedAt: new Date("2026-12-13T20:05:00Z"),
      },
      evidence: {
        photoRefs: ["done-1"],
        note: en("All done."),
        submittedAt: new Date("2026-12-13T21:45:00Z"),
      },
    });
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.checkInLocation).toEqual({ lat: -36.8485, lng: 174.7633 });
    expect(result!.evidenceLocation).toBeNull();
  });

  it("只有完工定位（Check-in 没带定位）：Check-in 定位为 null", async () => {
    const assignment = await seedAssignment({
      status: "disputed",
      evidence: {
        photoRefs: ["done-1"],
        note: en("All done."),
        submittedAt: new Date("2026-12-13T21:45:00Z"),
        location: {
          lat: -36.8501,
          lng: 174.7644,
          accuracyM: 25,
          capturedAt: new Date("2026-12-13T21:40:00Z"),
        },
      },
    });
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.checkInLocation).toBeNull();
    expect(result!.evidenceLocation).toEqual({ lat: -36.8501, lng: 174.7644 });
  });

  // 落库前 normalizeGeoFix 已拒收非有限坐标，这里兜住脏数据：拼不出
  // 合法坐标就当没有定位，页面不因为一条坏记录变成 500。
  it("定位坐标不是有限数（NaN / Infinity，脏数据）：当作没有定位，下发 null", async () => {
    const assignment = await seedAssignment({
      status: "disputed",
      checkInLocation: {
        lat: Number.NaN,
        lng: 174.7633,
        accuracyM: 10,
        capturedAt: new Date("2026-12-13T20:05:00Z"),
      },
      evidence: {
        photoRefs: ["done-1"],
        note: en("All done."),
        submittedAt: new Date("2026-12-13T21:45:00Z"),
        location: {
          lat: -36.8501,
          lng: Number.POSITIVE_INFINITY,
          accuracyM: 25,
          capturedAt: new Date("2026-12-13T21:40:00Z"),
        },
      },
    });
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result).toBeDefined();
    expect(result!.checkInLocation).toBeNull();
    expect(result!.evidenceLocation).toBeNull();
  });

  // 定位核对（#1902，ADR 0017）：Check-in 与完工各返回一条结果，对比点
  // 按 locationCheckTarget 选（施工类两相都用 Job 地址、送货类完工用送达
  // 地址），判定与取整口径同 app/core/location-check.test.ts。期望的米数
  // 按 haversineKm 现算（不写死数字），取整后进结果。
  /** 施工单的 Job 地址坐标（同 location-check.test.ts 的 baseJob）。 */
  const ADDRESS: LatLng = { lat: -36.9471, lng: 174.876 };
  /** 送货单的送达地址坐标（Ponsonby，同 location-check.test.ts）。 */
  const DROPOFF: LatLng = { lat: -36.8562, lng: 174.7442 };

  /** 真预置的 Category 快照（Job 的 category 字段按预置 id 校验）。 */
  function snapshotOfPreset(id: string): ReturnType<typeof snapshotOf> {
    const preset = PRESET_CATEGORIES.find((category) => category.id === id);
    if (preset === undefined) throw new Error(`missing preset category ${id}`);
    return snapshotOf(preset);
  }

  /**
   * 把一个点向北挪 meters 米（同 location-check.test.ts 的逆公式），包成
   * GeoFix。用于「原始坐标」用例（#3347）：判定按落库精度（4 位小数）
   * 规范化后的坐标算，全精度坐标的取整方向由格点决定，不做边界断言。
   */
  function fixNorthOf(point: LatLng, meters: number): GeoFix {
    return {
      lat: point.lat + ((meters / 1000 / 6371) * 180) / Math.PI,
      lng: point.lng,
      accuracyM: 10,
      capturedAt: new Date("2026-12-13T20:05:00Z"),
    };
  }

  /**
   * 落库网格上的定位点（同 location-check.test.ts）：从 point 起正北
   * north 格、正东 east 格（1 格 = 0.0001 度，即 4 位小数的最后一位）。
   * 边界用例直接在网格上构造，规范化后不动，距离由格点决定。
   */
  function fixOnGrid(point: LatLng, north: number, east: number): GeoFix {
    const { lat, lng } = snapLatLng({
      lat: point.lat + north * 0.0001,
      lng: point.lng + east * 0.0001,
    });
    return {
      lat,
      lng,
      accuracyM: 10,
      capturedAt: new Date("2026-12-13T20:05:00Z"),
    };
  }

  function jobAtAddress(): Partial<NewJob> {
    return {
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
      addressLat: ADDRESS.lat,
      addressLng: ADDRESS.lng,
      category: snapshotOfPreset("plumbing"),
    };
  }

  function evidenceAt(fix: GeoFix): NonNullable<Assignment["evidence"]> {
    return {
      photoRefs: ["done-1"],
      note: en("All done."),
      submittedAt: new Date("2026-12-13T21:45:00Z"),
      location: fix,
    };
  }

  it("施工单：Check-in 与完工各对比 Job 地址给精确距离，超过 500 米判 Mismatch", async () => {
    const assignment = await seedAssignment(
      {
        status: "disputed",
        checkInLocation: fixNorthOf(ADDRESS, 600),
        evidence: evidenceAt(fixNorthOf(ADDRESS, 320)),
      },
      jobAtAddress(),
    );
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    // 期望的米数按 haversineKm 现算，定位先规范化到落库精度（#3347，
    // 与 locationCheck 的判定口径一致），锁住「精确距离取整到米」的
    // 口径；600 米判 Mismatch、320 米不判（阈值 500 米、严格大于才算）。
    expect(result!.checkInCheck).toEqual({
      kind: "exact",
      meters: Math.round(
        haversineKm(ADDRESS, snapLatLng(fixNorthOf(ADDRESS, 600))) * 1000,
      ),
      mismatch: true,
    });
    expect(result!.evidenceCheck).toEqual({
      kind: "exact",
      meters: Math.round(
        haversineKm(ADDRESS, snapLatLng(fixNorthOf(ADDRESS, 320))) * 1000,
      ),
      mismatch: false,
    });
    // 核对结果不带坐标：坐标只走 checkInLocation / evidenceLocation。
    expect(JSON.stringify(result!.checkInCheck)).not.toContain("lat");
  });

  it("送货单：完工对比送达地址（不是取货地址），Check-in 对比取货地址", async () => {
    const assignment = await seedAssignment(
      {
        status: "disputed",
        checkInLocation: fixNorthOf(ADDRESS, 300),
        evidence: evidenceAt(fixNorthOf(DROPOFF, 600)),
      },
      {
        ...jobAtAddress(),
        category: snapshotOfPreset("delivery"),
        dropoffSuburb: "Ponsonby",
        dropoffCity: "Auckland",
        dropoffLat: DROPOFF.lat,
        dropoffLng: DROPOFF.lng,
      },
    );
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    // 完工距送达地址 600 米判 Mismatch：若错对比取货地址（约 10 km 外），
    // 距离与判定都会变红。Check-in 仍对比取货（Job）地址。
    expect(result!.evidenceCheck).toEqual({
      kind: "exact",
      meters: Math.round(
        haversineKm(DROPOFF, snapLatLng(fixNorthOf(DROPOFF, 600))) * 1000,
      ),
      mismatch: true,
    });
    expect(result!.checkInCheck).toEqual({
      kind: "exact",
      meters: Math.round(
        haversineKm(ADDRESS, snapLatLng(fixNorthOf(ADDRESS, 300))) * 1000,
      ),
      mismatch: false,
    });
  });

  it("没存精确坐标：按 suburb 中心点估算（取整口径同列表距离），不判定", async () => {
    const center = lookupSuburb("Ōtāhuhu", "Auckland");
    if (center === undefined) throw new Error("nz-suburbs 表里查不到 Ōtāhuhu");
    const fix = fixNorthOf(center, 800);
    const assignment = await seedAssignment(
      { status: "disputed", checkInLocation: fix, evidence: evidenceAt(fix) },
      // 地址只有 suburb / city，没有门牌级坐标：走中心点估算。
      { addressSuburb: "Ōtāhuhu", addressCity: "Auckland" },
    );
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    // 期望值照 requester.jobs.$jobId.test.ts 的口径：中心点 + haversine
    // （定位先规范化到落库精度，#3347）+ roundDistanceKm（估算不判定，
    // 没有 mismatch 可断言）。
    const expectedKm = roundDistanceKm(haversineKm(center, snapLatLng(fix)));
    expect(result!.checkInCheck).toEqual({ kind: "estimate", km: expectedKm });
    expect(result!.evidenceCheck).toEqual({ kind: "estimate", km: expectedKm });
  });

  it("施工单：500 米边界的网格点，运营证据页与判定同一结论（#3347）", async () => {
    // 499 米（北 17 东 52 格）与 501 米（北 5 东 56 格）：一单里两个相
    // 各占一边界，判定与显示都不同。500 米显示档（北 28 东 44 格，规范
    // 后 499.83 米取整到 500）单独一单：不带 Mismatch 标签，显示不超过
    // 500 米。
    const straddling = await seedAssignment(
      {
        status: "disputed",
        checkInLocation: fixOnGrid(ADDRESS, 17, 52),
        evidence: evidenceAt(fixOnGrid(ADDRESS, 5, 56)),
      },
      jobAtAddress(),
    );
    const atLimit = await seedAssignment(
      {
        status: "disputed",
        checkInLocation: fixOnGrid(ADDRESS, 28, 44),
        evidence: evidenceAt(fixOnGrid(ADDRESS, 28, 44)),
      },
      jobAtAddress(),
    );
    const { viewer, chat, disputes } = await depsFor();

    const straddleEvidence = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      straddling.id,
    );
    const limitEvidence = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      atLimit.id,
    );

    // 499 米：不判 Mismatch、显示 499；501 米：判 Mismatch、显示 501。
    expect(straddleEvidence!.checkInCheck).toEqual({
      kind: "exact",
      meters: 499,
      mismatch: false,
    });
    expect(straddleEvidence!.evidenceCheck).toEqual({
      kind: "exact",
      meters: 501,
      mismatch: true,
    });
    // 500 米显示档：不判 Mismatch、显示不超过 500 米。
    expect(limitEvidence!.checkInCheck).toEqual({
      kind: "exact",
      meters: 500,
      mismatch: false,
    });
    expect(limitEvidence!.evidenceCheck).toEqual({
      kind: "exact",
      meters: 500,
      mismatch: false,
    });
  });

  it("原始坐标正北 500 米整：按落库精度规范后 500.38 米，运营也显示 501 m + Mismatch（#3347）", async () => {
    // #3347 的问题现场：工人端按原始坐标算 500 米不判、运营按落库坐标
    // 算超 500 米判，出现「500 m away + Location Mismatch」。统一口径后
    // 两端都判偏离，带标签时显示的距离一定超过 500 米（这里是 501）。
    const assignment = await seedAssignment(
      {
        status: "disputed",
        checkInLocation: fixNorthOf(ADDRESS, 500),
        evidence: evidenceAt(fixNorthOf(ADDRESS, 500)),
      },
      jobAtAddress(),
    );
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.checkInCheck).toEqual({
      kind: "exact",
      meters: 501,
      mismatch: true,
    });
    expect(result!.evidenceCheck).toEqual({
      kind: "exact",
      meters: 501,
      mismatch: true,
    });
  });

  it("发单方验收区（acceptanceDistanceRow）与运营证据页（locationCheckView）：边界用例同一口径（#3347 第三条验收标准）", async () => {
    const assignment = await seedAssignment({}, jobAtAddress());
    const job = (await repo.getJob(assignment.jobId))!;

    // 500 米边界两侧、原始 500 米整、没带定位：两个 phase 各过一遍，
    // 两边下发的取整距离与 mismatch 必须完全一致。
    const fixes: Array<GeoFix | undefined> = [
      fixOnGrid(ADDRESS, 17, 52), // 规范后 499.28 米
      fixOnGrid(ADDRESS, 28, 44), // 规范后 499.83 米（显示 500）
      fixNorthOf(ADDRESS, 500), // 原始 500 米整、规范后 500.38 米
      fixOnGrid(ADDRESS, 5, 56), // 规范后 500.75 米
      undefined, // 没带定位
    ];
    for (const phase of ["checkIn", "evidence"] as const) {
      for (const fix of fixes) {
        const requesterView = await acceptanceDistanceRow(job, phase, fix);
        const operatorView = await locationCheckView(job, phase, fix ?? null);
        expect(operatorView).toEqual(requesterView);
      }
    }

    // 抽一个边界点验值：原始 500 米整在两边都判 Mismatch 且显示 501。
    expect(
      await acceptanceDistanceRow(job, "checkIn", fixNorthOf(ADDRESS, 500)),
    ).toEqual({ kind: "exact", meters: 501, mismatch: true });
  });

  it("没有定位（Check-in 与完工都没带）：两条核对都是 noLocation，不查中心点", async () => {
    const assignment = await seedAssignment(
      {
        status: "disputed",
        evidence: {
          photoRefs: ["done-1"],
          note: en("All done."),
          submittedAt: new Date("2026-12-13T21:45:00Z"),
        },
      },
      // Job 存了精确坐标：noLocation 优先于一切，不给距离。
      jobAtAddress(),
    );
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.checkInCheck).toEqual({ kind: "noLocation" });
    expect(result!.evidenceCheck).toEqual({ kind: "noLocation" });
  });

  // #3325 第 7 项（3/4）：清理只删坐标、保留距离档（1/4 落库）。有真实
  // 档位的相出 purgedBand，清理时算不出档位（unavailable）的相出 purged；
  // 从未提供定位的相没有档位键，仍是 noLocation（上一条用例）。
  it("定位已清理但保留了距离档：有档位的相是 purgedBand，unavailable 的相是 purged", async () => {
    const assignment = await seedAssignment(
      {
        status: "disputed",
        checkInDistanceBand: "within500m",
        evidenceDistanceBand: "unavailable",
        // 完工证据还在（清理不清证据），只是证据上不再带坐标。
        evidence: {
          photoRefs: ["done-1"],
          note: en("All done."),
          submittedAt: new Date("2026-12-13T21:45:00Z"),
        },
      },
      jobAtAddress(),
    );
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.checkInCheck).toEqual({
      kind: "purgedBand",
      band: "within500m",
    });
    expect(result!.evidenceCheck).toEqual({ kind: "purged" });
    // 档位视图不带坐标（ADR 0017）。
    expect(JSON.stringify(result!.checkInCheck)).not.toContain("lat");
    expect(JSON.stringify(result!.evidenceCheck)).not.toContain("lat");
  });

  it("坐标还在时忽略距离档：有 fix 又有 band 仍是 exact，档位不改变判定", async () => {
    const assignment = await seedAssignment(
      {
        status: "disputed",
        checkInLocation: fixNorthOf(ADDRESS, 600),
        checkInDistanceBand: "beyond2km",
        evidence: evidenceAt(fixNorthOf(ADDRESS, 320)),
        evidenceDistanceBand: "within500m",
      },
      jobAtAddress(),
    );
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    // exact / estimate 与清理前完全一样（600 米 Mismatch、320 米不判），
    // 若档位混进判定或覆盖 exact，这两条断言会红。
    expect(result!.checkInCheck).toEqual({
      kind: "exact",
      meters: Math.round(
        haversineKm(ADDRESS, snapLatLng(fixNorthOf(ADDRESS, 600))) * 1000,
      ),
      mismatch: true,
    });
    expect(result!.evidenceCheck).toEqual({
      kind: "exact",
      meters: Math.round(
        haversineKm(ADDRESS, snapLatLng(fixNorthOf(ADDRESS, 320))) * 1000,
      ),
      mismatch: false,
    });
  });

  it("Variation 全部列出：金额、状态、说明与提出时刻都带出", async () => {
    const assignment = await seedAssignment({
      status: "checkedIn",
      variations: [
        {
          amount: 5000,
          status: "approved",
          note: en("Extra dehumidifier needed."),
          proposedAt: new Date("2026-12-13T20:10:00Z"),
          respondedAt: new Date("2026-12-13T20:40:00Z"),
        },
        {
          amount: 3000,
          status: "pending",
          note: en("One more room than described."),
          proposedAt: new Date("2026-12-13T21:00:00Z"),
        },
      ],
    });
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.variations).toEqual([
      {
        amount: 5000,
        status: "approved",
        note: "Extra dehumidifier needed.",
        proposedAt: new Date("2026-12-13T20:10:00Z"),
      },
      {
        amount: 3000,
        status: "pending",
        note: "One more room than described.",
        proposedAt: new Date("2026-12-13T21:00:00Z"),
      },
    ]);
  });

  it("聊天按存储顺序（时间顺序）返回，正文是 LocalizedText（原文和语言）", async () => {
    const assignment = await seedAssignment();
    const { viewer, disputes } = await depsFor();
    const store = new InMemoryChatStore();
    const chat = createChat({
      clock: new FakeClock(NOW),
      repo,
      store,
      notifier: new FakeNotifier(),
    });
    await store.append({
      assignmentId: assignment.id,
      senderId: "worker-1",
      body: en("On my way."),
      sentAt: new Date("2026-12-13T19:05:00Z"),
    });
    await store.append({
      assignmentId: assignment.id,
      senderId: "requester-1",
      body: en("Gate code is 1234."),
      sentAt: new Date("2026-12-13T19:06:00Z"),
    });
    // 直接往同一个 store 追加：视作更晚的一条。
    await store.append({
      assignmentId: assignment.id,
      senderId: "worker-1",
      body: en("Done, photos attached."),
      sentAt: new Date("2026-12-13T22:40:00Z"),
    });

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    // 正文不下发 .text：译文（#810）需要语言，路由按阅读者语言取。
    expect(result!.chat.map((m) => [m.senderId, m.body])).toEqual([
      ["worker-1", { text: "On my way.", lang: "en" }],
      ["requester-1", { text: "Gate code is 1234.", lang: "en" }],
      ["worker-1", { text: "Done, photos attached.", lang: "en" }],
    ]);
    expect(result!.chat[0].sentAt).toEqual(new Date("2026-12-13T19:05:00Z"));
  });

  it("没有消息的 Assignment：chat 是空数组", async () => {
    const assignment = await seedAssignment();
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.chat).toEqual([]);
  });

  it("没有 Dispute 记录、或记录还没有说明：dispute 都是 undefined", async () => {
    const withoutRecord = await seedAssignment({ status: "disputed" });
    const withEmptyRecord = await seedAssignment({ status: "disputed" });
    const { viewer, chat, disputes } = await depsFor();

    const noRecord = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      withoutRecord.id,
    );
    expect(noRecord!.dispute).toBeUndefined();
    // 没有记录也是未裁决。
    expect(noRecord!.ruling.status).toBe("none");
    expect(noRecord!.ruling.reworkOrdered).toBe(false);

    // ensure 惰性建出的空记录：没有发起人、没有说明、没有照片。
    await disputes.ensure(withEmptyRecord.id);
    const emptyRecord = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      withEmptyRecord.id,
    );
    expect(emptyRecord!.dispute).toBeUndefined();
    expect(emptyRecord!.ruling.status).toBe("none");
  });

  it("Dispute 记录有说明：下发说明 LocalizedText（原文和语言）与照片 refs", async () => {
    const assignment = await seedAssignment({ status: "disputed" });
    const { viewer, chat, disputes } = await depsFor();
    const record = await disputes.recordRaise("worker-1", assignment.id, {
      statement: en("Carpet was wet before I arrived, see photos."),
      photos: ["dispute-photo-a", "dispute-photo-b"],
    });
    expect(record.photoRefs).toHaveLength(2);

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    // 记录里的说明：source 是 record（#2805，页面据此不出「Requester
    // 发起时填写的原因」标注）。
    expect(result!.dispute).toEqual({
      statement: {
        text: "Carpet was wet before I arrived, see photos.",
        lang: "en",
      },
      photos: record.photoRefs,
      source: "record",
    });
    // 有记录但还没有裁决 / 打回：裁决状态未裁决。
    expect(result!.ruling.status).toBe("none");
  });

  // #2805（UAT R4 G5）：Requester 第二次打回时点「Open a Dispute」填的
  // 原因与照片存在最后一条 Rejection 上、不写 Dispute 记录——dispute
  // 区块回落到最后一条打回（不是第一条），页面不再显示空态。
  it("两次打回、没有 Dispute 记录：dispute 回落到最后一条打回的原因与照片（source = requesterRejection）", async () => {
    const assignment = await seedAssignment({
      status: "disputed",
      disputedAt: new Date("2026-12-13T23:00:00Z"),
      rejections: [
        {
          reason: en("Part of the job is not finished as described, please redo it."),
          photoRefs: ["reject-1"],
          rejectedAt: new Date("2026-12-13T21:30:00Z"),
        },
        {
          reason: en("Tiles still leak along the grout lines."),
          photoRefs: ["reject-2", "reject-3"],
          rejectedAt: new Date("2026-12-13T22:55:00Z"),
        },
      ],
    });
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    // 是最后一条（不是第一条）：两条原因、照片不同才区分得出来。
    expect(result!.dispute).toEqual({
      statement: { text: "Tiles still leak along the grout lines.", lang: "en" },
      photos: ["reject-2", "reject-3"],
      source: "requesterRejection",
    });
  });

  // 「或记录没有说明」同样回落（ensure 惰性建出的空记录没有发起人与
  // 说明，来源判断照走 disputeOrigin）。
  it("两次打回、记录还没有说明：dispute 同样回落到最后一条打回", async () => {
    const assignment = await seedAssignment({
      status: "disputed",
      disputedAt: new Date("2026-12-13T23:00:00Z"),
      rejections: [
        {
          reason: en("First rejection."),
          photoRefs: ["reject-1"],
          rejectedAt: new Date("2026-12-13T21:30:00Z"),
        },
        {
          reason: en("Second rejection, the Requester opened a Dispute."),
          photoRefs: ["reject-2"],
          rejectedAt: new Date("2026-12-13T22:55:00Z"),
        },
      ],
    });
    const { viewer, chat, disputes } = await depsFor();
    await disputes.ensure(assignment.id);

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.dispute).toEqual({
      statement: {
        text: "Second rejection, the Requester opened a Dispute.",
        lang: "en",
      },
      photos: ["reject-2"],
      source: "requesterRejection",
    });
  });

  // 只有一次打回（Requester 还没第二次打回发起）：不回落，页面照旧
  // 显示空态。
  it("只有一次打回、没有 Dispute 记录：dispute 仍是 undefined", async () => {
    const assignment = await seedAssignment({
      status: "disputed",
      disputedAt: new Date("2026-12-13T23:00:00Z"),
      rejections: [
        {
          reason: en("Only one rejection, no Dispute opened."),
          photoRefs: ["reject-1"],
          rejectedAt: new Date("2026-12-13T21:30:00Z"),
        },
      ],
    });
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.dispute).toBeUndefined();
  });

  it("已要求 Rework：ruling 下发打回人与时刻，确认人与确认时刻为空", async () => {
    const assignment = await seedAssignment({ status: "disputed" });
    const { viewer, chat, disputes } = await depsFor();
    // 走真实命令下 Rework（立即生效、不动钱，只写 reworkOrderedBy/At）。
    await disputes.orderRework("operator-2", assignment.id);

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.ruling.status).toBe("reworkOrdered");
    // Rework 的留痕映射到提交人 / 提交时间；还没有裁决，确认行是空。
    expect(result!.ruling.submittedBy).toBe("operator-2");
    expect(result!.ruling.submittedAt).toEqual(NOW);
    expect(result!.ruling.confirmedBy).toBeUndefined();
    expect(result!.ruling.confirmedAt).toBeUndefined();
    // reworkOrdered 标记：页面靠它说明这单曾要求 Rework（#1293）。
    expect(result!.ruling.reworkOrdered).toBe(true);
    expect(result!.ruling.verdictKind).toBeUndefined();
  });

  // 交终裁留痕（#1350）：escalate 之后状态正是 none，rulingView 的早退
  // 分支也要把 escalatedBy / escalatedAt 带出去；结案后不清空，两行继续
  // 显示（老数据两项为空时不下发，页面只出 #1294 的推断提示）。
  it("escalate 回 disputed 后状态 none：ruling 带 escalatedBy / escalatedAt（#1350）", async () => {
    const assignment = await seedAssignment({ status: "disputed" });
    const { viewer, chat, disputes, disputeStore } = await depsFor();
    await disputes.orderRework("operator-2", assignment.id);
    // escalate 先把 Assignment 送回 disputed（门面顺序：先状态再留痕），
    // 再由存储层写留痕：记录必须已存在（orderRework 建）。
    const reworkDone = (await repo.getAssignment(assignment.id))!;
    await repo.transitionAssignment(
      { ...reworkDone, status: "disputed" },
      {
        status: reworkDone.status,
        rejections: reworkDone.rejections.length,
        variations: reworkDone.variations.length,
        variationPending: false,
        disputed: reworkDone.disputedAt !== undefined,
      },
    );
    const recorded = await disputeStore.recordEscalation(assignment.id, {
      escalatedBy: "requester-1",
      escalatedAt: NOW,
    });
    expect(recorded?.escalatedAt).toEqual(NOW);

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.ruling.status).toBe("none");
    expect(result!.ruling.escalatedBy).toBe("requester-1");
    expect(result!.ruling.escalatedAt).toEqual(NOW);

    // 结案不清空：escalatedAt 有值就一直随 ruling 下发。
    await disputes.submitMoneyVerdict("operator-2", assignment.id, {
      kind: "payWorker",
    });
    await disputes.confirmVerdict("operator-1", assignment.id);
    const resolved = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );
    expect(resolved!.ruling.status).toBe("resolved");
    expect(resolved!.ruling.escalatedBy).toBe("requester-1");
    expect(resolved!.ruling.escalatedAt).toEqual(NOW);
  });

  it("没交终裁：escalatedBy / escalatedAt 都不下发（老数据只留 #1294 推断）", async () => {
    const assignment = await seedAssignment({ status: "disputed" });
    const { viewer, chat, disputes } = await depsFor();
    await disputes.orderRework("operator-2", assignment.id);

    const reworked = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );
    expect(reworked!.ruling.status).toBe("reworkOrdered");
    expect(reworked!.ruling.escalatedBy).toBeUndefined();
    expect(reworked!.ruling.escalatedAt).toBeUndefined();

    // 老数据形态：单子已 escalate 回 disputed 但没写留痕（#1349 之前的
    // 版本）——照路由测试的 escalateBackToDisputed 用仓库条件更新送回。
    const reworkDone = (await repo.getAssignment(assignment.id))!;
    await repo.transitionAssignment(
      { ...reworkDone, status: "disputed" },
      {
        status: reworkDone.status,
        rejections: reworkDone.rejections.length,
        variations: reworkDone.variations.length,
        variationPending: false,
        disputed: reworkDone.disputedAt !== undefined,
      },
    );

    // 没留痕就直接裁决：结案后同样不下发。
    await disputes.submitMoneyVerdict("operator-2", assignment.id, {
      kind: "payWorker",
    });
    await disputes.confirmVerdict("operator-1", assignment.id);
    const resolved = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );
    expect(resolved!.ruling.status).toBe("resolved");
    expect(resolved!.ruling.escalatedBy).toBeUndefined();
    expect(resolved!.ruling.escalatedAt).toBeUndefined();
  });

  it("资金类裁决经财务确认：ruling 为已结案，下发提交人 / 提交时刻与确认人 / 确认时刻", async () => {
    const assignment = await seedAssignment({ status: "disputed" });
    const { viewer, chat, disputes } = await depsFor();
    await disputes.recordRaise("worker-1", assignment.id, {
      statement: en("Carpet was wet before I arrived."),
      photos: [],
    });
    // 走真实命令：operator-2 提交资金类裁决，财务 operator-1 确认即结案。
    await disputes.submitMoneyVerdict("operator-2", assignment.id, {
      kind: "payWorker",
    });
    await disputes.confirmVerdict("operator-1", assignment.id);

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.ruling).toEqual({
      status: "resolved",
      reworkOrdered: false,
      submittedBy: "operator-2",
      submittedAt: NOW,
      confirmedBy: "operator-1",
      confirmedAt: NOW,
      verdictKind: "payWorker",
    });
  });

  it("提交拆分裁决：ruling 下发 verdictKind 与 workerBps，状态待财务确认（#1293）", async () => {
    const assignment = await seedAssignment({ status: "disputed" });
    const { viewer, chat, disputes } = await depsFor();
    await disputes.submitMoneyVerdict("operator-2", assignment.id, {
      kind: "split",
      workerBps: 1_234,
    });

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.ruling.status).toBe("pendingFinance");
    expect(result!.ruling.verdictKind).toBe("split");
    expect(result!.ruling.workerBps).toBe(1_234);
  });

  it("拆分基数：Job 价格加已批准 Variation（#1293）", async () => {
    const assignment = await seedAssignment({
      status: "disputed",
      variations: [
        {
          amount: 2_550,
          status: "approved",
          note: en("Extra room"),
          proposedAt: NOW,
          respondedAt: NOW,
        },
        {
          amount: 1_000,
          status: "pending",
          note: en("One more room than described."),
          proposedAt: NOW,
        },
      ],
    });
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    // 22000 + 已批准 2550 = 24550；pending 的不算。
    expect(result!.splitBase).toBe(24_550);
  });

  it("Job 读不到（脏数据）：splitBase 不下发，其余区块照常", async () => {
    const assignment = await seedAssignment({
      status: "disputed",
      jobId: "job-gone",
      checkInLocation: {
        lat: -36.8485,
        lng: 174.7633,
        accuracyM: 10,
        capturedAt: new Date("2026-12-13T20:05:00Z"),
      },
    });
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.splitBase).toBeUndefined();
    expect(result!.title).toBe(assignment.jobId);
    expect(result!.status).toBe("disputed");
    // 定位核对选不出对比点（Job 没了）：有定位是 unknown、没有定位是
    // noLocation，不 500。
    expect(result!.checkInCheck).toEqual({ kind: "unknown" });
    expect(result!.evidenceCheck).toEqual({ kind: "noLocation" });
  });

  it("Job 标题查不到（脏数据）：回落 jobId，不抛错", async () => {
    // jobId 指向不存在的 Job：getJobTitles 的 Map 里没有它。
    const assignment = await seedAssignment({ jobId: "job-gone" });
    const { viewer, chat, disputes } = await depsFor();

    const result = await loadDisputeEvidence(
      { repo, disputes, chat },
      viewer,
      assignment.id,
    );

    expect(result!.title).toBe(assignment.jobId);
  });
});

describe("disputeRulingStatus", () => {
  // 最少字段的可构造记录（photoRefs 必填），其余按用例补。
  function record(fields: Partial<DisputeRecord> = {}): DisputeRecord {
    return { assignmentId: "asg-1", jobId: "job-1", photoRefs: [], ...fields };
  }

  it("没有记录、或只有基本字段的空记录：未裁决（none）", () => {
    expect(disputeRulingStatus(undefined, "rejected")).toBe("none");
    expect(disputeRulingStatus(record(), "rejected")).toBe("none");
    expect(
      disputeRulingStatus(record({ raisedBy: "requester-1" }), "rejected"),
    ).toBe("none");
  });

  it("resolvedAt 有值：已结案，即使字段出自更早的 Rework", () => {
    expect(
      disputeRulingStatus(
        record({
          reworkOrderedBy: "operator-2",
          reworkOrderedAt: new Date("2026-12-13T22:00:00Z"),
          verdictKind: "split",
          submittedBy: "operator-1",
          submittedAt: new Date("2026-12-13T23:00:00Z"),
          confirmedBy: "operator-1",
          confirmedAt: new Date("2026-12-14T01:00:00Z"),
          resolvedAt: new Date("2026-12-14T01:00:00Z"),
        }),
        "rejected",
      ),
    ).toBe("resolved");
  });

  it("verdictKind 有值且 confirmedAt 为空：待财务确认", () => {
    expect(
      disputeRulingStatus(
        record({
          verdictKind: "payWorker",
          submittedBy: "operator-2",
          submittedAt: new Date("2026-12-13T23:30:00Z"),
        }),
        "rejected",
      ),
    ).toBe("pendingFinance");
  });

  it("reworkOrderedAt 有值且没有 verdictKind：已要求 Rework", () => {
    expect(
      disputeRulingStatus(
        record({
          reworkOrderedBy: "operator-2",
          reworkOrderedAt: new Date("2026-12-13T22:00:00Z"),
        }),
        "rejected",
      ),
    ).toBe("reworkOrdered");
  });

  // #1293 审查：escalate 不写 Dispute 记录，reworkOrderedAt 一直留着；
  // Assignment 已回到 disputed 时按未裁决判，页面才出终裁表单。
  it("Rework 后 escalate 回 disputed、仍没有 verdictKind：未裁决（none）", () => {
    expect(
      disputeRulingStatus(
        record({
          reworkOrderedBy: "operator-2",
          reworkOrderedAt: new Date("2026-12-13T22:00:00Z"),
        }),
        "disputed",
      ),
    ).toBe("none");
  });

  it("Rework 后又提交资金类裁决（reworkOrderedAt 与 verdictKind 都在、confirmedAt 空）：按资金类裁决判", () => {
    expect(
      disputeRulingStatus(
        record({
          reworkOrderedBy: "operator-2",
          reworkOrderedAt: new Date("2026-12-13T22:00:00Z"),
          verdictKind: "split",
          submittedBy: "operator-1",
          submittedAt: new Date("2026-12-13T23:00:00Z"),
        }),
        "rejected",
      ),
    ).toBe("pendingFinance");
  });
});
