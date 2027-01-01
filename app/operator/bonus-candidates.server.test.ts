// loadBonusCandidates 的语义等价与查库计数（#3545）：名单加载不再整表读
// Assignment，改走按月的窄查询（时间三类列 + 当月确认 Dispute 的 id +
// 当月 GUARANTEE 分录的 Job，一条查出超集）。纯函数筛选不动——同一份
// 数据跑两次（一次真窄查询、一次把窄查询换成整表读的改前形态），结果
// 必须完全一致；查库次数固定，加噪声行前后调用表一致。
import { describe, expect, it } from "vitest";

import { InMemoryPhotoStore } from "../core/fakes";
import { FakeClock, InMemoryRepository } from "../core/fakes";
import { createDisputes, InMemoryDisputeStore, type Disputes } from "../core/dispute";
import type { Assignment, NewJob } from "../core/ports";
import { countingProxy } from "../test/counting-proxy";
import { loadBonusCandidates, type BonusCandidateSources } from "./bonus-candidates.server";

const MONTH = "2026-11";
const NOW = new Date("2026-12-07T02:00:00.000Z");
// 2026-11 的 NZ 本地半开区间（NZDT = UTC+13）：11 月 1 日 00:00 NZDT 与
// 12 月 1 日 00:00 NZDT。
const FROM = new Date("2026-10-31T11:00:00.000Z");
const TO = new Date("2026-11-30T11:00:00.000Z");
const OCTOBER_AT = new Date("2026-10-20T20:00:00.000Z");
const NOVEMBER_AT = new Date("2026-11-15T20:00:00.000Z");

/** 改前形态（#3545 之前的行为）：窄查询换成整表读，其余方法不变。 */
class FullTableReadRepo extends InMemoryRepository {
  override listAssignmentsForBonusMonth(_opts: {
    from: Date;
    to: Date;
    ids: readonly string[];
    jobIds: readonly string[];
  }): Promise<Assignment[]> {
    return this.listAssignments();
  }
}

function makeSources(
  repo: InMemoryRepository,
  disputes: Disputes,
): BonusCandidateSources {
  return {
    repo,
    disputes,
    // Reliability 不在本票范围：候选统一给同一个分数（非 suspended），
    // 行能进名单即可，两次跑用的是同一份替身。
    marketplace: {
      getReliabilities: async (workerIds) =>
        new Map(
          workerIds.map((id) => [id, { score: 80, factors: [] }]),
        ),
    },
  };
}

/** 带查库计数的名单加载（#3620、#3863）：Reliability 与 makeSources 同一个
 *  替身，返回名单与这一次调用里各查库方法的次数（没调的方法没有键）。 */
async function runCounted(repo: InMemoryRepository, disputes: Disputes) {
  const countedRepo = countingProxy(repo);
  const countedDisputes = countingProxy(disputes);
  const result = await loadBonusCandidates(MONTH, NOW, "en", {
    repo: countedRepo.proxy,
    disputes: countedDisputes.proxy,
    marketplace: {
      getReliabilities: async (workerIds) =>
        new Map(workerIds.map((id) => [id, { score: 80, factors: [] }])),
    },
  });
  return { result, calls: { ...countedRepo.calls, ...countedDisputes.calls } };
}

async function saveJob(repo: InMemoryRepository, price: number): Promise<string> {
  const job: NewJob = {
    requesterId: "requester-1",
    title: "Bonus equivalence",
    description: { text: "seed", lang: "en" },
    price,
    timeWindow: { start: NOVEMBER_AT, end: new Date(NOVEMBER_AT.getTime() + 3_600_000) },
    status: "open",
    publishedAt: OCTOBER_AT,
  };
  return (await repo.saveJob(job)).id;
}

const PRE_GRABBED = {
  status: "grabbed" as const,
  rejections: 0,
  variations: 0,
  variationPending: false,
  disputed: false,
};
const PRE_ACCEPTED = {
  status: "accepted" as const,
  rejections: 0,
  variations: 0,
  variationPending: false,
  disputed: false,
};

async function claimAndAccept(
  repo: InMemoryRepository,
  jobId: string,
  workerId: string,
  grabbedAt: Date,
  acceptedAt: Date,
): Promise<void> {
  const claimed = await repo.claimJob(jobId, workerId, grabbedAt);
  if (claimed === undefined) {
    throw new Error(`claim failed for ${workerId} on ${jobId}`);
  }
  expect(
    await repo.transitionAssignment(
      { ...claimed, status: "accepted", acceptedAt },
      PRE_GRABBED,
    ),
  ).toBeDefined();
}

async function appendFee(
  repo: InMemoryRepository,
  jobId: string,
  net: number,
): Promise<void> {
  await repo.appendLedgerEntry({
    at: NOVEMBER_AT,
    from: `SECURED:${jobId}`,
    to: "FEE",
    amount: net,
    jobId,
    memo: "service fee",
  });
}

/** 主数据集：覆盖指引列的五类形态，候选名单 5 行、被排除 4 人。自己建
 * 仓库与 Disputes（Dispute 记录指向本仓库分配的 Assignment id，跨仓库
 * 共享会对不上行），返回两者给调用方拼 sources。 */
async function seedScenario(
  clock: FakeClock,
): Promise<{ repo: InMemoryRepository; disputes: Disputes }> {
  const repo = new InMemoryRepository();
  const users: Array<[id: string, displayName: string]> = [
    ["w-clean", "Alice Clean"],
    ["w-regrab", "Bob Regrab"],
    ["w-noshow", "Carl Noshow"],
    ["w-takeover", "Tara Takeover"],
    ["w-crossmonth", "Carol Crossmonth"],
    ["w-early-gua", "Eve Earlygua"],
    ["w-disp", "Dan Disputed"],
    ["w-edge-from", "Fiona Edgefrom"],
    ["w-edge-to", "Grace Edgeto"],
    ["w-ns-ot", "Hal Nsot"],
    ["w-noise", "Nina Noise"],
  ];
  for (const [n, [id, displayName]] of users.entries()) {
    await repo.createUser({
      id,
      phone: `+64220000${n + 10}`,
      role: "worker",
      displayName,
    });
  }
  // 裁决的提交与确认是两个人（四眼原则，#1512）。
  await repo.createUser({ id: "op-gen-1", phone: "+6423000001", role: "operator" });
  await repo.createUser({
    id: "op-fin-1",
    phone: "+6423000002",
    role: "operator",
    operatorPermission: "finance",
  });

  const disputes = createDisputes({
    clock,
    repo,
    // 财务确认要写结算分录，Store 得带上账本仓库（fail-closed 的反面）。
    store: new InMemoryDisputeStore(repo),
    photos: new InMemoryPhotoStore(),
  });

  // w-clean：2 张 11 月完成单（j-c1 的 Service Fee 有一笔退费，按净额算）。
  const c1 = await saveJob(repo, 10_000);
  await claimAndAccept(repo, c1, "w-clean", NOVEMBER_AT, NOVEMBER_AT);
  await appendFee(repo, c1, 800);
  await repo.appendLedgerEntry({
    at: NOVEMBER_AT,
    from: "FEE",
    to: "REQUESTER:requester-1",
    amount: 100,
    jobId: c1,
    memo: "fee refund",
  });
  const c2 = await saveJob(repo, 5_000);
  await claimAndAccept(repo, c2, "w-clean", NOVEMBER_AT, NOVEMBER_AT);
  await appendFee(repo, c2, 250);

  // w-regrab：11 月放弃后重抢同一 Job——放弃行（abandonedAt 在月）与
  // 重抢的完成行都要被窄查询带回来，条件 3 才排得掉他。
  const r1 = await saveJob(repo, 7_000);
  const regrabClaimed = await repo.claimJob(r1, "w-regrab", NOVEMBER_AT);
  if (regrabClaimed === undefined) throw new Error("claim failed for w-regrab");
  expect(
    await repo.transitionAssignmentAndJobWithEntries(
      {
        ...regrabClaimed,
        status: "withdrawn",
        abandonedAt: new Date(NOVEMBER_AT.getTime() + 900_000),
      },
      PRE_GRABBED,
      "open",
      [],
    ),
  ).toBeDefined();
  await claimAndAccept(
    repo,
    r1,
    "w-regrab",
    new Date(NOVEMBER_AT.getTime() + 1_800_000),
    new Date(NOVEMBER_AT.getTime() + 1_800_000),
  );

  // w-noshow：11 月被判 No-show（Job 重开），w-takeover 重抢并完成——
  // No-show 行与重抢行在同一 Job 上共存。
  const n1 = await saveJob(repo, 4_000);
  const noShowClaimed = await repo.claimJob(n1, "w-noshow", NOVEMBER_AT);
  if (noShowClaimed === undefined) throw new Error("claim failed for w-noshow");
  expect(
    await repo.transitionAssignmentAndJobWithEntries(
      {
        ...noShowClaimed,
        status: "withdrawn",
        noShowAt: new Date(NOVEMBER_AT.getTime() + 900_000),
      },
      PRE_GRABBED,
      "open",
      [],
    ),
  ).toBeDefined();
  await claimAndAccept(
    repo,
    n1,
    "w-takeover",
    new Date(NOVEMBER_AT.getTime() + 1_800_000),
    new Date(NOVEMBER_AT.getTime() + 1_800_000),
  );
  await appendFee(repo, n1, 300);

  // w-ns-ot：11 月被判 No-show、申诉误判成立（noShowOverturned）。窄读
  // 口径（当月财务确认的全退）不带 noShow 裁定，撤销集合只能由
  // overturnedNoShowAssignmentIds 进 core——缺了这条接线他会被条件 2
  // 错误排除。另有一张 11 月完成单，不靠条件 1 挡住他。
  const o1 = await saveJob(repo, 4_500);
  const otClaimed = await repo.claimJob(o1, "w-ns-ot", NOVEMBER_AT);
  if (otClaimed === undefined) throw new Error("claim failed for w-ns-ot");
  expect(
    await repo.transitionAssignmentAndJobWithEntries(
      {
        ...otClaimed,
        status: "withdrawn",
        noShowAt: new Date(NOVEMBER_AT.getTime() + 900_000),
      },
      PRE_GRABBED,
      "open",
      [],
    ),
  ).toBeDefined();
  // 申诉要在窗口内（noShowAt + NO_SHOW_APPEAL_WINDOW_MS）：把时钟拨到
  // No-show 之后、申诉裁定完拨回 NOW（后面的 w-disp 自己设定时刻）。
  clock.set(new Date(NOVEMBER_AT.getTime() + 900_000));
  await disputes.openNoShowAppeal("w-ns-ot", otClaimed.id, {
    text: "I checked in but the request was already taken down.",
    lang: "en",
  });
  await disputes.resolveNoShowAppeal("op-gen-1", otClaimed.id, "noShowOverturned");
  clock.set(NOW);
  const o2 = await saveJob(repo, 4_500);
  await claimAndAccept(repo, o2, "w-ns-ot", NOVEMBER_AT, NOVEMBER_AT);

  // w-crossmonth：10 月 Grab、11 月验收（跨月 accepted，按验收时刻算）。
  const x1 = await saveJob(repo, 6_000);
  await claimAndAccept(repo, x1, "w-crossmonth", OCTOBER_AT, NOVEMBER_AT);
  await appendFee(repo, x1, 150);

  // 质保 Job g1：w-early-gua 10 月 accepted，至今仍是本 Job 唯一的
  // accepted 行（生产上 accepted 行不让位：放弃 / No-show 都发生在验收
  // 前，「同 Job 取最早」通常就是这一条）。11 月的 GUARANTEE →
  // REQUESTER 分录把 g1 的全部历史行带进窄查询（jobIds 一侧）——这行
  // 早于当月、时间条件带不回来，漏了它 w-early-gua 就会靠 g2 混进名单。
  const g1 = await saveJob(repo, 12_000);
  await claimAndAccept(repo, g1, "w-early-gua", OCTOBER_AT, OCTOBER_AT);
  await repo.appendLedgerEntry({
    at: NOVEMBER_AT,
    from: "GUARANTEE",
    to: "REQUESTER:requester-1",
    amount: 5_000,
    jobId: g1,
    memo: "guarantee payout",
  });
  await appendFee(repo, g1, 400);
  // w-early-gua 另有一张 11 月完成单：不靠条件 1 排除他，专门验证
  // jobIds 一侧把 10 月那行带回来后才排得掉。
  const g2 = await saveJob(repo, 9_000);
  await claimAndAccept(repo, g2, "w-early-gua", NOVEMBER_AT, NOVEMBER_AT);

  // w-disp：10 月的单被裁决全退 Requester、财务确认在 11 月（ids 一侧
  // 指向别月的行），另有一张 11 月完成单——不靠条件 1 排除他。12 月的
  // GUARANTEE 分录（窗口外）不把 d2 带进 jobIds。
  const d1 = await saveJob(repo, 8_000);
  const dispClaimed = await repo.claimJob(d1, "w-disp", OCTOBER_AT);
  if (dispClaimed === undefined) throw new Error("claim failed for w-disp");
  const dispAccepted = await repo.transitionAssignment(
    { ...dispClaimed, status: "accepted", acceptedAt: OCTOBER_AT },
    PRE_GRABBED,
  );
  if (dispAccepted === undefined) throw new Error("accept failed for w-disp");
  expect(
    await repo.transitionAssignment(
      {
        ...dispAccepted,
        status: "disputed",
        disputedAt: new Date(OCTOBER_AT.getTime() + 3_600_000),
      },
      PRE_ACCEPTED,
    ),
  ).toBeDefined();
  clock.set(new Date("2026-11-05T21:00:00.000Z"));
  await disputes.ensure(dispAccepted.id);
  await disputes.submitMoneyVerdict("op-gen-1", dispAccepted.id, {
    kind: "refundRequester",
  });
  clock.set(new Date("2026-11-06T21:00:00.000Z"));
  await disputes.confirmVerdict("op-fin-1", dispAccepted.id);
  const d2 = await saveJob(repo, 2_000);
  await claimAndAccept(repo, d2, "w-disp", NOVEMBER_AT, NOVEMBER_AT);
  await repo.appendLedgerEntry({
    at: new Date("2026-12-02T20:00:00.000Z"),
    from: "GUARANTEE",
    to: "REQUESTER:requester-1",
    amount: 1_000,
    jobId: d2,
    memo: "guarantee payout next month",
  });

  // 边界：恰好等于 from 的验收算 11 月（NZ 11-01 00:00）；恰好等于 to
  // 的验收是 12 月、不算（NZ 12-01 00:00）。GUARANTEE → PAYABLE:*
  //（另派返修费）不算条件 4，p1 的完成行照常让 w-edge-to 进名单。
  const e1 = await saveJob(repo, 2_000);
  await claimAndAccept(repo, e1, "w-edge-from", FROM, FROM);
  await appendFee(repo, e1, 60);
  const e2 = await saveJob(repo, 2_500);
  await claimAndAccept(repo, e2, "w-edge-to", NOVEMBER_AT, TO);
  const p1 = await saveJob(repo, 3_000);
  await claimAndAccept(repo, p1, "w-edge-to", NOVEMBER_AT, NOVEMBER_AT);
  await appendFee(repo, p1, 90);
  await repo.appendLedgerEntry({
    at: NOVEMBER_AT,
    from: "GUARANTEE",
    to: "PAYABLE:worker-9",
    amount: 500,
    jobId: p1,
    memo: "rework payout",
  });

  return { repo, disputes };
}

describe("loadBonusCandidates 不再整表读 Assignment（#3545）", () => {
  it("同一份数据：窄查询与整表读的改前形态结果完全一致（#3545）", async () => {
    // 同一份种子灌两个仓库（改前形态只换读法、数据形状一致）：Dispute
    // 记录指向各自仓库分配的 Assignment id，名单不含 id，两侧可比。
    const narrowSeeded = await seedScenario(new FakeClock(NOW));
    const fullSeeded = await seedScenario(new FakeClock(NOW));

    const narrow = await loadBonusCandidates(
      MONTH,
      NOW,
      "en",
      makeSources(narrowSeeded.repo, narrowSeeded.disputes),
    );
    const fullTable = await loadBonusCandidates(
      MONTH,
      NOW,
      "en",
      makeSources(fullSeeded.repo, fullSeeded.disputes),
    );

    expect(fullTable).toEqual(narrow);

    // 前置：名单确实反映各形态（不是两边同样空过）。入名单 6 人（行按
    // 完成单数降序、同数按显示名升序）；放弃后重抢的 w-regrab、No-show
    // 的 w-noshow、质保赔付归其 10 月 accepted 行的 w-early-gua、当月
    // 确认全退 Dispute 的 w-disp 都被排除；No-show 申诉误判成立的
    // w-ns-ot 照常进名单（条件 2 的撤销集合走窄读）。
    expect(narrow.rows.map((row) => [row.workerId, row.completedCount])).toEqual([
      ["w-clean", 2],
      ["w-crossmonth", 1],
      ["w-edge-from", 1],
      ["w-edge-to", 1],
      ["w-ns-ot", 1],
      ["w-takeover", 1],
    ]);
    expect(narrow.totals).toEqual({
      workers: 6,
      completedCount: 7,
      jobPriceTotal: 34_500,
      serviceFeeTotal: 1_550,
    });
  });

  it("窄读各恰好一次、整表读 0 次；加 100 条别的月份、别的 Job 的 Job、分录与 Dispute 后调用表与名单不变（#3620）", async () => {
    const clock = new FakeClock(NOW);
    const seeded = await seedScenario(clock);
    const repo = seeded.repo;
    const disputes = seeded.disputes;
    const run = () => runCounted(repo, disputes);

    const few = await run();
    // 整表读全部退场（#3620）：listJobs / listLedgerEntries / listAll（连
    // 同 #3545 退场的 listAssignments）一次都不调；GUARANTEE 的全户读
    //（listLedgerEntriesForAccounts）也从 #3863 起退场。
    expect(few.calls.listJobs).toBeUndefined();
    expect(few.calls.listLedgerEntries).toBeUndefined();
    expect(few.calls.listAll).toBeUndefined();
    expect(few.calls.listAssignments).toBeUndefined();
    expect(few.calls.listLedgerEntriesForAccounts).toBeUndefined();
    // 换上的窄读方法各恰好 1 次，除此之外没有别的查库。
    expect(few.calls).toEqual({
      listFinanceConfirmedRefundsBetween: 1,
      overturnedNoShowAssignmentIds: 1,
      listGuaranteeRefundEntriesBetween: 1,
      listAssignmentsForBonusMonth: 1,
      getJobsByIds: 1,
      listLedgerEntriesForJobs: 1,
      listWorkersWithBan: 1,
      listWorkerTierInputs: 1,
      listTierRules: 1,
    });

    // 100 条 12 月（目标月份之外）的 Job：完成单、Service Fee 分录与
    // GUARANTEE → REQUESTER:* 赔付都落在 12 月——时间一侧命中不了，
    // jobId / id 也不在任何窄读参数里。加上这些后再跑，窄读返回值里
    // 没有它们（GUARANTEE 退款分录按当月窄读，12 月的赔付不在返回值
    // 里，单独断言），查库次数不随全表行数增长（#1101），名单逐项不变。
    const noiseAt = new Date("2026-12-10T20:00:00.000Z");
    const noiseJobIds = new Set<string>();
    const noiseAssignmentIds: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const jobId = await saveJob(repo, 1_000);
      noiseJobIds.add(jobId);
      const claimed = await repo.claimJob(jobId, "w-noise", noiseAt);
      if (claimed === undefined) throw new Error(`noise claim ${i} failed`);
      const accepted = await repo.transitionAssignment(
        { ...claimed, status: "accepted", acceptedAt: noiseAt },
        PRE_GRABBED,
      );
      if (accepted === undefined) throw new Error(`noise accept ${i} failed`);
      // 推进到 disputed（财务确认要求），12 月确认全退——窄读口径按
      // 确认时刻过滤，这些记录进不了 11 月的候选范围。
      const disputed = await repo.transitionAssignment(
        { ...accepted, status: "disputed", disputedAt: noiseAt },
        PRE_ACCEPTED,
      );
      if (disputed === undefined) throw new Error(`noise dispute ${i} failed`);
      noiseAssignmentIds.push(disputed.id);
      await repo.appendLedgerEntry({
        at: noiseAt,
        from: `SECURED:${jobId}`,
        to: "FEE",
        amount: 55,
        jobId,
        memo: "noise service fee",
      });
      await repo.appendLedgerEntry({
        at: noiseAt,
        from: "GUARANTEE",
        to: "REQUESTER:requester-1",
        amount: 100,
        jobId,
        memo: "noise guarantee payout",
      });
    }
    clock.set(noiseAt);
    for (const assignmentId of noiseAssignmentIds) {
      await disputes.ensure(assignmentId);
      await disputes.submitMoneyVerdict("op-gen-1", assignmentId, {
        kind: "refundRequester",
      });
      await disputes.confirmVerdict("op-fin-1", assignmentId);
    }

    const many = await run();
    expect(many.calls).toEqual(few.calls);
    expect(many.result).toEqual(few.result);

    // 窄读返回值里没有噪声：换上带捕获的窄读再跑一遍（同一份数据），
    // 逐个口径断言。
    const captured = {
      financeConfirmedIds: [] as string[],
      jobsReadIds: [] as string[],
      jobEntryJobIds: [] as (string | undefined)[],
      guaranteeEntryJobIds: [] as (string | undefined)[],
      overturnedIds: [] as string[],
    };
    const result = await loadBonusCandidates(MONTH, NOW, "en", {
      repo: {
        listAssignmentsForBonusMonth: (opts) =>
          repo.listAssignmentsForBonusMonth(opts),
        getJobsByIds: async (ids) => {
          const jobs = await repo.getJobsByIds(ids);
          captured.jobsReadIds = jobs.map((job) => job.id);
          return jobs;
        },
        listLedgerEntriesForJobs: async (jobIds) => {
          const entries = await repo.listLedgerEntriesForJobs(jobIds);
          captured.jobEntryJobIds = entries.map((entry) => entry.jobId);
          return entries;
        },
        listGuaranteeRefundEntriesBetween: async (from, to) => {
          const entries = await repo.listGuaranteeRefundEntriesBetween(from, to);
          captured.guaranteeEntryJobIds = entries.map((entry) => entry.jobId);
          return entries;
        },
        listWorkersWithBan: (at) => repo.listWorkersWithBan(at),
        listWorkerTierInputs: () => repo.listWorkerTierInputs(),
        listTierRules: () => repo.listTierRules(),
      },
      disputes: {
        listFinanceConfirmedRefundsBetween: async (from, to) => {
          const records = await disputes.listFinanceConfirmedRefundsBetween(from, to);
          captured.financeConfirmedIds = records.map((record) => record.assignmentId);
          return records;
        },
        overturnedNoShowAssignmentIds: async (ids) => {
          const set = await disputes.overturnedNoShowAssignmentIds(ids);
          captured.overturnedIds = [...set];
          return set;
        },
      },
      marketplace: {
        getReliabilities: async (workerIds) =>
          new Map(workerIds.map((id) => [id, { score: 80, factors: [] }])),
      },
    });
    expect(result).toEqual(few.result);
    expect(
      captured.financeConfirmedIds.some((id) => noiseAssignmentIds.includes(id)),
    ).toBe(false);
    expect(captured.jobsReadIds.some((id) => noiseJobIds.has(id))).toBe(false);
    expect(
      captured.jobEntryJobIds.some((jobId) => jobId !== undefined && noiseJobIds.has(jobId)),
    ).toBe(false);
    expect(
      captured.overturnedIds.some((id) => noiseAssignmentIds.includes(id)),
    ).toBe(false);
    // GUARANTEE 退款分录按当月窄读（#3863）：只读到种子里 11 月的那一
    // 笔（质保 Job g1），12 月的噪声赔付不在返回值里——名单不变不再靠
    // server 层的月份过滤。先断言读到了当月那一笔，否定断言才不空过。
    expect(captured.guaranteeEntryJobIds).toHaveLength(1);
    expect(
      captured.guaranteeEntryJobIds.some((jobId) => jobId !== undefined && noiseJobIds.has(jobId)),
    ).toBe(false);
  });

  // #3863：GUARANTEE 退款分录不再读全户历史（第八轮量级 6,042 条、只增
  // 不减），改按当月时间窗窄读。别的月份的赔付与当月的同账户、同方向、
  // 同样带 jobId，只有时间不同——改前的全户读会把它们全部读进来。
  it("别的月份的 GUARANTEE 退款分录 100 条噪声：名单不变，按月窄读只调 1 次、传的是 NZ 本地当月的半开区间，GUARANTEE 全户读 0 次（#3863）", async () => {
    const clock = new FakeClock(NOW);
    const seeded = await seedScenario(clock);
    const repo = seeded.repo;
    const disputes = seeded.disputes;
    const run = () => runCounted(repo, disputes);

    const few = await run();

    // 100 条噪声分四个时刻各 25 条：10 月、12 月，以及 NZ 月份窗口两端
    // 之外的一刻——FROM 前一刻（NZ 10-31 23:59:59.999）与恰好 TO（NZ
    // 12-01 00:00，按 UTC 看还在 11 月里）。
    const noiseAts = [
      OCTOBER_AT,
      new Date("2026-12-10T20:00:00.000Z"),
      new Date(FROM.getTime() - 1),
      TO,
    ];
    const noiseJobIds = new Set<string>();
    let noiseIndex = 0;
    for (const at of noiseAts) {
      for (let i = 0; i < 25; i += 1) {
        const jobId = `noise-gua-${noiseIndex}`;
        noiseIndex += 1;
        noiseJobIds.add(jobId);
        await repo.appendLedgerEntry({
          at,
          from: "GUARANTEE",
          to: "REQUESTER:requester-1",
          amount: 100,
          jobId,
          memo: "noise guarantee refund",
        });
      }
    }
    // 前置：噪声确实挂在 GUARANTEE 账户上（改前的全户读读得到全部
    // 100 条，不是没种上）。
    const accountWide = await repo.listLedgerEntriesForAccounts(["GUARANTEE"]);
    expect(
      accountWide.filter(
        (entry) => entry.jobId !== undefined && noiseJobIds.has(entry.jobId),
      ),
    ).toHaveLength(100);

    const many = await run();
    expect(many.result).toEqual(few.result);
    expect(many.calls).toEqual(few.calls);
    // 新方法恰好 1 次；按账户读 GUARANTEE 一次都不调。
    expect(many.calls.listGuaranteeRefundEntriesBetween).toBe(1);
    expect(many.calls.listLedgerEntriesForAccounts).toBeUndefined();

    // 窗口与另外两个按月窄读（Assignment、财务确认全退的 Dispute）是同
    // 一个 NZ 本地月份半开区间 [FROM, TO)：换上记参数的窄读再跑一遍。
    const guaranteeWindows: [Date, Date][] = [];
    const assignmentWindows: [Date, Date][] = [];
    const disputeWindows: [Date, Date][] = [];
    const result = await loadBonusCandidates(MONTH, NOW, "en", {
      repo: {
        listAssignmentsForBonusMonth: async (opts) => {
          assignmentWindows.push([opts.from, opts.to]);
          return repo.listAssignmentsForBonusMonth(opts);
        },
        listGuaranteeRefundEntriesBetween: async (from, to) => {
          guaranteeWindows.push([from, to]);
          return repo.listGuaranteeRefundEntriesBetween(from, to);
        },
        getJobsByIds: (ids) => repo.getJobsByIds(ids),
        listLedgerEntriesForJobs: (jobIds) => repo.listLedgerEntriesForJobs(jobIds),
        listWorkersWithBan: (at) => repo.listWorkersWithBan(at),
        listWorkerTierInputs: () => repo.listWorkerTierInputs(),
        listTierRules: () => repo.listTierRules(),
      },
      disputes: {
        listFinanceConfirmedRefundsBetween: async (from, to) => {
          disputeWindows.push([from, to]);
          return disputes.listFinanceConfirmedRefundsBetween(from, to);
        },
        overturnedNoShowAssignmentIds: (ids) =>
          disputes.overturnedNoShowAssignmentIds(ids),
      },
      marketplace: makeSources(repo, disputes).marketplace,
    });
    expect(result).toEqual(few.result);
    expect(guaranteeWindows).toEqual([[FROM, TO]]);
    expect(assignmentWindows).toEqual([[FROM, TO]]);
    expect(disputeWindows).toEqual([[FROM, TO]]);
  });
});
