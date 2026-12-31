// 按查看者裁剪 Job 地址（#164，#40 决定 1-A）：纯函数表驱动，
// 覆盖 open / grabbed / accepted / disputed / withdrawn 五种状态 × 五种查看者。
// disputed（#426）：资金类裁决经财务确认结案（resolvedAt 已设）后本单
// Worker 也只剩 Suburb 和城市；进行中（resolvedAt 未设）仍完整。
// withdrawn（#616，#402 免责退出）：退出的本单 Worker 同样只剩 Suburb
// 和城市。
// 被裁剪 = 剔除 addressStreet / addressPostcode 两个键（不是赋
// undefined），Suburb 和城市保留。
import { describe, expect, it } from "vitest";

import type { DisputeRecord } from "./dispute";
import type { Assignment, Job, User, UserRole } from "./ports";
import { JOB_FIELD_ACCESS, jobViewFor, jobViewForOpenJobBrowsing } from "./job-view";

const NOW = new Date("2026-12-08T08:00:00.000Z");

function viewer(id: string, role: UserRole): User {
  return { id, phone: `+6421000${id.length}${id}`, role, sessionVersion: 0, createdAt: NOW };
}

const OPERATOR = viewer("operator-1", "operator");
/** 发布这单的 Requester（job.requesterId）。 */
const REQUESTER = viewer("requester-1", "requester");
const OTHER_REQUESTER = viewer("requester-2", "requester");
/** Grab 了这单的 Worker（assignment.workerId）。 */
const WORKER = viewer("worker-1", "worker");
const OTHER_WORKER = viewer("worker-2", "worker");

/** 覆盖 Job 全部键的 fixture：地址、送货字段与 category 快照都在（键数由下面第一条用例对齐 JOB_FIELD_ACCESS）。 */
function jobWithAddress(): Job {
  return {
    id: "job-1",
    requesterId: "requester-1",
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price: 10_000,
    timeWindow: { start: NOW, end: new Date("2026-12-09T12:00:00.000Z") },
    status: "open",
    publishedAt: NOW,
    addressStreet: "2/15 Queen St",
    addressSuburb: "Ōtāhuhu",
    addressCity: "Auckland",
    addressPostcode: "1062",
    dropoffStreet: "88 Anzac Ave",
    dropoffSuburb: "Auckland Central",
    dropoffCity: "Auckland",
    dropoffPostcode: "1010",
    // 坐标（#1830）：restricted，完整视图才给，裁剪视图删键。
    addressLat: -36.8485,
    addressLng: 174.7633,
    dropoffLat: -36.8981,
    dropoffLng: 174.9135,
    pickupReference: "PKG-772019",
    cargoSize: "Fits in a station wagon",
    cargoWeightKg: 12,
    category: {
      categoryId: "plumbing",
      callOutFee: 8_000,
      minPhotos: 2,
      priceGuide: { min: 15_000, max: 60_000 },
      warrantyDays: 90,
      serviceFeeRate: { bps: 500, fixed: 30 },
      evidenceType: "before-after",
    },
    publishedBy: "member-1",
    requiredEquipment: ["ute", "trailer"],
    requiredCredentials: ["electrician", "police-vetting"],
    expiryReminderSentAt: new Date("2026-12-08T20:00:00.000Z"),
    expiryReminderAttempts: 2,
    // 上次尝试时间（#3756）：restricted，完整视图才给，裁剪视图删键。
    expiryReminderLastAttemptAt: new Date("2026-12-08T19:00:00.000Z"),
    newJobPushedAt: new Date("2026-12-08T20:05:00.000Z"),
    hiddenAt: new Date("2026-12-08T20:10:00.000Z"),
    // 重新放出两列（#2554）：restricted，完整视图才给，裁剪视图删键。
    reopenedAt: new Date("2026-12-08T20:15:00.000Z"),
    originalTimeWindowEnd: new Date("2026-12-09T12:00:00.000Z"),
  };
}

function assignmentFor(workerId: string, acceptedAt?: Date): Assignment {
  return {
    id: "assignment-1",
    jobId: "job-1",
    requesterId: "requester-1",
    workerId,
    status: acceptedAt === undefined ? "grabbed" : "accepted",
    grabbedAt: NOW,
    variations: [],
    rejections: [],
    ...(acceptedAt === undefined ? {} : { acceptedAt }),
  };
}

/** 进入 Dispute 的 Assignment（#426）：没有 acceptedAt，停在 disputed。 */
function disputedAssignmentFor(workerId: string): Assignment {
  return {
    ...assignmentFor(workerId),
    status: "disputed",
    disputedAt: NOW,
  };
}

/** 免责退出后的 Assignment（#402）：终态 withdrawn，没有 acceptedAt。 */
function withdrawnAssignmentFor(workerId: string): Assignment {
  return { ...assignmentFor(workerId), status: "withdrawn" };
}

/** 已结案的 Dispute（#426）：财务确认资金类裁决后 resolvedAt 已设。 */
const RESOLVED_DISPUTE: Pick<DisputeRecord, "resolvedAt"> = {
  resolvedAt: new Date("2026-12-08T10:00:00.000Z"),
};

/** state × viewer 的期望：true = 完整地址，false = 只剩 Suburb 和城市。 */
const CASES: Array<{
  state: string;
  assignment: Assignment | undefined;
  dispute?: Pick<DisputeRecord, "resolvedAt">;
  viewer: User;
  viewerLabel: string;
  full: boolean;
}> = [
  // open：还没有 Assignment。
  { state: "open", assignment: undefined, viewer: OPERATOR, viewerLabel: "Operator", full: true },
  { state: "open", assignment: undefined, viewer: REQUESTER, viewerLabel: "本单 Requester", full: true },
  { state: "open", assignment: undefined, viewer: OTHER_REQUESTER, viewerLabel: "别的 Requester", full: false },
  { state: "open", assignment: undefined, viewer: WORKER, viewerLabel: "本单 Worker（还没 Grab）", full: false },
  { state: "open", assignment: undefined, viewer: OTHER_WORKER, viewerLabel: "别的 Worker", full: false },
  // grabbed：本单 Worker 在 Acceptance 前能看完整地址去干活。
  { state: "grabbed", assignment: assignmentFor("worker-1"), viewer: OPERATOR, viewerLabel: "Operator", full: true },
  { state: "grabbed", assignment: assignmentFor("worker-1"), viewer: REQUESTER, viewerLabel: "本单 Requester", full: true },
  { state: "grabbed", assignment: assignmentFor("worker-1"), viewer: OTHER_REQUESTER, viewerLabel: "别的 Requester", full: false },
  { state: "grabbed", assignment: assignmentFor("worker-1"), viewer: WORKER, viewerLabel: "本单 Worker", full: true },
  { state: "grabbed", assignment: assignmentFor("worker-1"), viewer: OTHER_WORKER, viewerLabel: "别的 Worker", full: false },
  // accepted（#40 决定 1-A）：本单 Worker 也只剩 Suburb 和城市。
  { state: "accepted", assignment: assignmentFor("worker-1", NOW), viewer: OPERATOR, viewerLabel: "Operator", full: true },
  { state: "accepted", assignment: assignmentFor("worker-1", NOW), viewer: REQUESTER, viewerLabel: "本单 Requester", full: true },
  { state: "accepted", assignment: assignmentFor("worker-1", NOW), viewer: OTHER_REQUESTER, viewerLabel: "别的 Requester", full: false },
  { state: "accepted", assignment: assignmentFor("worker-1", NOW), viewer: WORKER, viewerLabel: "本单 Worker", full: false },
  { state: "accepted", assignment: assignmentFor("worker-1", NOW), viewer: OTHER_WORKER, viewerLabel: "别的 Worker", full: false },
  // disputed 已结案（#426）：resolvedAt 已设，本单 Worker 只剩 Suburb 和
  // 城市；Operator、本单 Requester 不受影响；别的 Worker / Requester 传
  // 不传 dispute 都拿不到完整地址（上面的状态覆盖了不传的）。
  { state: "disputed（结案）", assignment: disputedAssignmentFor("worker-1"), dispute: RESOLVED_DISPUTE, viewer: OPERATOR, viewerLabel: "Operator", full: true },
  { state: "disputed（结案）", assignment: disputedAssignmentFor("worker-1"), dispute: RESOLVED_DISPUTE, viewer: REQUESTER, viewerLabel: "本单 Requester", full: true },
  { state: "disputed（结案）", assignment: disputedAssignmentFor("worker-1"), dispute: RESOLVED_DISPUTE, viewer: OTHER_REQUESTER, viewerLabel: "别的 Requester", full: false },
  { state: "disputed（结案）", assignment: disputedAssignmentFor("worker-1"), dispute: RESOLVED_DISPUTE, viewer: WORKER, viewerLabel: "本单 Worker", full: false },
  { state: "disputed（结案）", assignment: disputedAssignmentFor("worker-1"), dispute: RESOLVED_DISPUTE, viewer: OTHER_WORKER, viewerLabel: "别的 Worker", full: false },
  // disputed 进行中（#426）：已提交未确认、Rework 返工期、escalate 等终裁
  // 都还没有 resolvedAt，本单 Worker 仍拿完整地址（dispute 为空记录）。
  { state: "disputed（进行中）", assignment: disputedAssignmentFor("worker-1"), dispute: {}, viewer: WORKER, viewerLabel: "本单 Worker", full: true },
  // withdrawn（#616，#402 免责退出后）：退出的本单 Worker 不再拿完整
  // 地址；Operator、本单 Requester 不受影响。#963 起退出时 Job 也转
  // cancelled，判定只看 Assignment 的 withdrawn（下面单列一条）。
  { state: "withdrawn", assignment: withdrawnAssignmentFor("worker-1"), viewer: OPERATOR, viewerLabel: "Operator", full: true },
  { state: "withdrawn", assignment: withdrawnAssignmentFor("worker-1"), viewer: REQUESTER, viewerLabel: "本单 Requester", full: true },
  { state: "withdrawn", assignment: withdrawnAssignmentFor("worker-1"), viewer: WORKER, viewerLabel: "本单 Worker", full: false },
];

describe("jobViewFor", () => {
  it("fixture 覆盖 Job 的全部键，且每个键都在 JOB_FIELD_ACCESS 里分级", () => {
    // fixture 与分级表两边对齐：给 Job 加新字段（经纬度、联系电话……）时，
    // 不在 JOB_FIELD_ACCESS 里分级就过不了这条。
    expect(Object.keys(jobWithAddress()).sort()).toEqual(
      Object.keys(JOB_FIELD_ACCESS).sort(),
    );
  });

  it.each(CASES)(
    "$state／$viewerLabel：$full ? 完整地址 : 只剩 Suburb 和城市",
    ({ assignment, dispute, viewer, viewerLabel, full }) => {
      const job = jobWithAddress();
      const view = jobViewFor(viewer, job, assignment, dispute);

      if (full) {
        expect(view, viewerLabel).toMatchObject({
          addressStreet: "2/15 Queen St",
          addressSuburb: "Ōtāhuhu",
          addressCity: "Auckland",
          addressPostcode: "1062",
          // 送货字段（#473）：完整视图连同 Pickup Reference、送达地址
          // 一起给（本单 Worker 拿完整地址的档位才拿得到）。
          dropoffStreet: "88 Anzac Ave",
          dropoffSuburb: "Auckland Central",
          dropoffCity: "Auckland",
          dropoffPostcode: "1010",
          // 坐标（#1830）：与完整地址同一档位下发。
          addressLat: -36.8485,
          addressLng: 174.7633,
          dropoffLat: -36.8981,
          dropoffLng: 174.9135,
          pickupReference: "PKG-772019",
        });
      } else {
        expect(view, viewerLabel).not.toHaveProperty("addressStreet");
        expect(view, viewerLabel).not.toHaveProperty("addressPostcode");
        expect(view, viewerLabel).toMatchObject({
          addressSuburb: "Ōtāhuhu",
          addressCity: "Auckland",
        });
        // Pickup Reference 与送达地址四字段（#473，#12 决定 5）：
        // 与取货 street / postcode 同一批被裁掉。
        expect(view, viewerLabel).not.toHaveProperty("pickupReference");
        expect(view, viewerLabel).not.toHaveProperty("dropoffStreet");
        expect(view, viewerLabel).not.toHaveProperty("dropoffSuburb");
        expect(view, viewerLabel).not.toHaveProperty("dropoffCity");
        expect(view, viewerLabel).not.toHaveProperty("dropoffPostcode");
        // 坐标（#1830）：与 street / postcode 同批被裁掉（restricted）。
        expect(view, viewerLabel).not.toHaveProperty("addressLat");
        expect(view, viewerLabel).not.toHaveProperty("addressLng");
        expect(view, viewerLabel).not.toHaveProperty("dropoffLat");
        expect(view, viewerLabel).not.toHaveProperty("dropoffLng");
      }
      // cargoSize / cargoWeightKg（#473）对所有人可见，与档位无关。
      expect(view, viewerLabel).toMatchObject({
        cargoSize: "Fits in a station wagon",
        cargoWeightKg: 12,
      });
    },
  );

  it("requiredEquipment 对未 Grab 的 Worker 也可见（public，Worker 靠它判断能不能干这单）", () => {
    const job = jobWithAddress();
    expect(job.status).toBe("open");

    const view = jobViewFor(OTHER_WORKER, job, undefined);

    expect(view.requiredEquipment).toEqual(["ute", "trailer"]);
  });

  it("requiredCredentials 对未 Grab 的 Worker 也可见（public，Worker 靠它判断能不能接这单，#498）", () => {
    const job = jobWithAddress();
    expect(job.status).toBe("open");

    const view = jobViewFor(OTHER_WORKER, job, undefined);

    expect(view.requiredCredentials).toEqual([
      "electrician",
      "police-vetting",
    ]);
  });

  it("Pickup Reference 和送达地址对未 Grab 的 Worker 被裁掉（restricted），cargoSize / cargoWeightKg 保留（#473）", () => {
    const job = jobWithAddress();
    expect(job.status).toBe("open");

    const view = jobViewFor(OTHER_WORKER, job, undefined);

    for (const key of [
      "pickupReference",
      "dropoffStreet",
      "dropoffSuburb",
      "dropoffCity",
      "dropoffPostcode",
    ] as const) {
      expect(view).not.toHaveProperty(key);
    }
    expect(view).toMatchObject({
      cargoSize: "Fits in a station wagon",
      cargoWeightKg: 12,
    });
  });

  it("expiryReminderSentAt 是 restricted：无权限查看者的裁剪视图里没有该键（#392）", () => {
    const view = jobViewFor(OTHER_WORKER, jobWithAddress(), undefined);

    expect(view).not.toHaveProperty("expiryReminderSentAt");
  });

  it("expiryReminderAttempts 是 restricted：无权限查看者的裁剪视图里没有该键（#1533 拆 1/4）", () => {
    const view = jobViewFor(OTHER_WORKER, jobWithAddress(), undefined);

    expect(view).not.toHaveProperty("expiryReminderAttempts");
  });

  it("expiryReminderLastAttemptAt 是 restricted：无权限查看者的裁剪视图里没有该键（#3756）", () => {
    const view = jobViewFor(OTHER_WORKER, jobWithAddress(), undefined);

    expect(view).not.toHaveProperty("expiryReminderLastAttemptAt");
    // Operator 的完整视图保留该键
    expect(jobViewFor(OPERATOR, jobWithAddress(), undefined)).toHaveProperty(
      "expiryReminderLastAttemptAt",
      new Date("2026-12-08T19:00:00.000Z"),
    );
  });

  it("newJobPushedAt 是 restricted：无权限查看者的裁剪视图里没有该键（#825）", () => {
    const view = jobViewFor(OTHER_WORKER, jobWithAddress(), undefined);

    expect(view).not.toHaveProperty("newJobPushedAt");
  });

  it("hiddenAt 是 restricted：无权限查看者的裁剪视图里没有该键，本单 Requester 看得到（#1409）", () => {
    expect(jobViewFor(OTHER_WORKER, jobWithAddress(), undefined)).not.toHaveProperty(
      "hiddenAt",
    );
    expect(jobViewFor(REQUESTER, jobWithAddress(), undefined)).toHaveProperty(
      "hiddenAt",
      new Date("2026-12-08T20:10:00.000Z"),
    );
  });

  it("重新放出两列是 restricted：无权限查看者的裁剪视图里没有该键（#2554）", () => {
    const view = jobViewFor(OTHER_WORKER, jobWithAddress(), undefined);

    expect(view).not.toHaveProperty("reopenedAt");
    expect(view).not.toHaveProperty("originalTimeWindowEnd");
    // Operator 与本单 Requester 的完整视图保留这两个键
    expect(jobViewFor(OPERATOR, jobWithAddress(), undefined)).toHaveProperty(
      "reopenedAt",
      new Date("2026-12-08T20:15:00.000Z"),
    );
    expect(jobViewFor(REQUESTER, jobWithAddress(), undefined)).toHaveProperty(
      "originalTimeWindowEnd",
      new Date("2026-12-09T12:00:00.000Z"),
    );
  });

  it("不改入参：裁剪后原 Job 的四个地址字段都还在", () => {
    const job = jobWithAddress();
    jobViewFor(OTHER_WORKER, job, undefined);

    expect(job).toMatchObject({
      addressStreet: "2/15 Queen St",
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
      addressPostcode: "1062",
    });
  });

  it("没有地址的 Job 裁剪后不多出任何键", () => {
    const job = jobWithAddress();
    delete job.addressStreet;
    delete job.addressSuburb;
    delete job.addressCity;
    delete job.addressPostcode;
    delete job.publishedBy; // restricted（#184 新增），本用例只看地址缺失的情况
    delete job.expiryReminderSentAt; // restricted（#392 新增），同上
    delete job.expiryReminderAttempts; // restricted（#1533 新增），同上
    delete job.expiryReminderLastAttemptAt; // restricted（#3756 新增），同上
    delete job.newJobPushedAt; // restricted（#825 新增），同上
    delete job.hiddenAt; // restricted（#1409 新增），同上
    delete job.reopenedAt; // restricted（#2554 新增），同上
    delete job.originalTimeWindowEnd; // restricted（#2554 新增），同上
    delete job.dropoffStreet; // restricted（#473 新增），同上
    // suburb / city 仍是分级表的 restricted（ADR 0019 只在浏览开放 Job
    // 的视图补回，jobViewFor 不变），同上。
    delete job.dropoffSuburb;
    delete job.dropoffCity;
    delete job.dropoffPostcode;
    delete job.pickupReference;
    delete job.addressLat; // restricted（#1830 新增），同上
    delete job.addressLng;
    delete job.dropoffLat;
    delete job.dropoffLng;

    const view = jobViewFor(OTHER_WORKER, job, undefined);

    expect(Object.keys(view).sort()).toEqual(Object.keys(job).sort());
    expect(view).toEqual(job);
  });

  it("未分级的键一律按受限处理：运行时多出的键对无权限查看者裁掉", () => {
    // 适配器展开整行带出的列、或类型加了字段但表里漏分级，都不能原样透出。
    const job = Object.assign(jobWithAddress(), { contactPhone: "021 555 0199" }) as unknown as Job;

    const view = jobViewFor(OTHER_WORKER, job, undefined);

    expect(view).not.toHaveProperty("contactPhone");
    expect(view).toMatchObject({ addressSuburb: "Ōtāhuhu", addressCity: "Auckland" });
  });

  it("免责退出后 Job 已转 cancelled（#963）：退出的本单 Worker 仍只剩 Suburb 和城市，Requester / Operator 不受影响", () => {
    // #1064 起退出时 Job 同事务转 cancelled：判定只按 Assignment 的
    // withdrawn，不看 Job 状态——Job 变了不能让地址重新可见。
    const job = { ...jobWithAddress(), status: "cancelled" as const };
    const withdrawn = withdrawnAssignmentFor("worker-1");

    const workerView = jobViewFor(WORKER, job, withdrawn);
    expect(workerView).not.toHaveProperty("addressStreet");
    expect(workerView).not.toHaveProperty("addressPostcode");
    expect(workerView).toMatchObject({
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
    });

    expect(jobViewFor(REQUESTER, job, withdrawn)).toHaveProperty(
      "addressStreet",
      "2/15 Queen St",
    );
    expect(jobViewFor(OPERATOR, job, withdrawn)).toHaveProperty(
      "addressStreet",
      "2/15 Queen St",
    );
  });
});

// 浏览视图（ADR 0019，#2428）：jobViewForOpenJobBrowsing 只在
// jobViewFor 之上给「Worker 浏览开放中的 Job」补回送达 suburb / 城市。
describe("jobViewForOpenJobBrowsing", () => {
  it("抢单前的 Worker 浏览开放 Job：带 dropoffSuburb / dropoffCity，街道门牌、邮编、Pickup Reference、坐标仍裁掉（ADR 0019）", () => {
    const job = jobWithAddress();
    expect(job.status).toBe("open");

    const view = jobViewForOpenJobBrowsing(OTHER_WORKER, job, undefined);

    expect(view).toMatchObject({
      dropoffSuburb: "Auckland Central",
      dropoffCity: "Auckland",
      // 主地址的档位不变：street / postcode 照旧裁掉。
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
    });
    for (const key of [
      "addressStreet",
      "addressPostcode",
      "dropoffStreet",
      "dropoffPostcode",
      "pickupReference",
      "dropoffLat",
      "dropoffLng",
    ] as const) {
      expect(view, key).not.toHaveProperty(key);
    }
    // 不改入参：原 Job 的送达字段原样还在。
    expect(job).toMatchObject({ dropoffSuburb: "Auckland Central" });
  });

  it.each([
    { viewerLabel: "Operator", viewer: OPERATOR },
    { viewerLabel: "本单 Requester", viewer: REQUESTER },
    { viewerLabel: "别的 Requester", viewer: OTHER_REQUESTER },
  ])("非 Worker（$viewerLabel）：结果与 jobViewFor 相同", ({ viewer }) => {
    const job = jobWithAddress();

    expect(jobViewForOpenJobBrowsing(viewer, job, undefined)).toEqual(
      jobViewFor(viewer, job, undefined),
    );
  });

  it.each([
    {
      label: "grabbed（本单 Worker，Acceptance 前完整）",
      status: "grabbed" as const,
      viewer: WORKER,
      assignment: assignmentFor("worker-1"),
      full: true,
    },
    {
      label: "cancelled（免责退出的本单 Worker，只剩 Suburb 和城市）",
      status: "cancelled" as const,
      viewer: WORKER,
      assignment: withdrawnAssignmentFor("worker-1"),
      full: false,
    },
    {
      label: "expired（无 Assignment 的 Worker）",
      status: "expired" as const,
      viewer: OTHER_WORKER,
      assignment: undefined,
      full: false,
    },
  ])("Job 不是开放状态（$label）：结果与 jobViewFor 相同", ({ status, viewer, assignment, full }) => {
    const job = { ...jobWithAddress(), status };

    const view = jobViewForOpenJobBrowsing(viewer, job, assignment);

    expect(view).toEqual(jobViewFor(viewer, job, assignment));
    // 被裁剪的档位不因选项外的新视图而补回（grabbed 的完整视图本来
    // 就带这些键，jobViewFor 相同即可）。
    if (!full) {
      expect(view).not.toHaveProperty("dropoffSuburb");
      expect(view).not.toHaveProperty("dropoffCity");
    }
  });

  it("非送货单（没有送达字段）补回后不多出任何键", () => {
    const job = jobWithAddress();
    delete job.dropoffStreet;
    delete job.dropoffSuburb;
    delete job.dropoffCity;
    delete job.dropoffPostcode;
    delete job.dropoffLat;
    delete job.dropoffLng;
    delete job.pickupReference;

    const view = jobViewForOpenJobBrowsing(OTHER_WORKER, job, undefined);

    expect(view).not.toHaveProperty("dropoffSuburb");
    expect(view).not.toHaveProperty("dropoffCity");
    // 不新增 Job 本身没有的键（补 undefined 也不行，调用方按 hasProperty
    // 判断可见性）。
    expect(Object.keys(view).every((key) => Object.hasOwn(job, key))).toBe(
      true,
    );
  });
});
