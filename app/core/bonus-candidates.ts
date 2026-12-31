// Additional Bonus 候选名单的口径（#2818，UAT 第四轮 Q5、ADR 0004 边界
// 2：Bonus 按周期发放、不挂单，首发由财务按本名单手工发放）。本模块只做
// 纯计算：给定一个月份（NZ 本地日），按 5 条默认条件筛出当月符合条件的
// Worker 和每人的展示数据与合计。不读存储、不算建议金额、不写账本——
// 名单只是参考，发放由后续票接入口（#2819）。月份全部按 Pacific/Auckland
// 本地日判断，不用 UTC 月份边界（奥克兰比 UTC 早 12–13 小时，UTC 的月末
// 晚上多数已是本地次月）。名单里不放银行账号、手机号、证件信息。

import { isCredentialValid } from "./credential";
import type { DisputeRecord } from "./dispute";
import type { LedgerEntry } from "./ledger";
import { type Cents } from "./money";
import type { Assignment, Job, Tier, TierRule } from "./ports";
import type { ActiveBan } from "./worker-ban-state";
import type { WorkerTierInput } from "./ports/worker-profile";
import { localDayKey, TIME_ZONE } from "../i18n/datetime";
import { tierOf } from "./tier";
import type { ReliabilityAssessment } from "./reliability";

/** 月份键（YYYY-MM），奥克兰本地年月。 */
export function monthKeyOf(at: Date): string {
  return localDayKey(at).slice(0, 7);
}

/** 月份键的奥克兰本地年月展示（en-CA 恰好是 YYYY-MM）。 */
function nzMonthKey(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
  }).format(at);
}

/**
 * 把月份键平移 delta 个自然月：锚定当月 15 日再平移（月中不存在夏令时
 * 切换，绕开边界时刻的时区歧义），格式化回奥克兰本地年月。
 */
function shiftMonthKey(key: string, deltaMonths: number): string {
  const year = Number(key.slice(0, 4));
  const month = Number(key.slice(5, 7));
  // Date.UTC 的月份溢出自动进退位（1 月减 1 回上年 12 月）。
  const anchor = new Date(Date.UTC(year, month - 1 + deltaMonths, 15));
  return nzMonthKey(anchor);
}

/**
 * Bonus 名单可选的月份：只收 YYYY-MM，范围是 NZ 本地当月往前 12 个月
 * （含当月，共 13 个）。其他输入（非字符串、全角数字、控制字符、超长
 * 串、格式对但超出范围、未来的月份）一律返回 null，由调用方回落到
 * defaultBonusMonth 或 400。
 */
export function parseBonusMonth(input: unknown, now: Date): string | null {
  if (typeof input !== "string") return null;
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(input)) return null;
  const current = monthKeyOf(now);
  for (let back = 0; back <= 12; back += 1) {
    if (shiftMonthKey(current, -back) === input) return input;
  }
  return null;
}

/** 默认月份：NZ 本地的上一个自然月（1 月时回到上一年 12 月）。 */
export function defaultBonusMonth(now: Date): string {
  return shiftMonthKey(monthKeyOf(now), -1);
}

/**
 * 名单页月份下拉的选项：当月和往前 12 个月，共 13 个，新的在前。范围与
 * parseBonusMonth 一致——每一项都能过它，页面不用再对选项做第二次校验。
 */
export function bonusMonthOptions(now: Date): string[] {
  const current = monthKeyOf(now);
  return Array.from({ length: 13 }, (_, back) =>
    shiftMonthKey(current, -back),
  );
}

/** 名单一行里的 Worker 基本信息：显示名由服务端按 lang 预先取好。 */
export interface BonusWorkerInput {
  readonly id: string;
  readonly displayName: string;
  /** 当前生效中的 Ban（#1939 的形状）；null 即未 Ban。 */
  readonly ban: ActiveBan | null;
}

/** 两个函数共用的输入：服务端各读一次后传进来的全部数据。 */
export interface BonusCandidatesBaseInput {
  readonly month: string;
  readonly now: Date;
  readonly assignments: readonly Assignment[];
  readonly jobs: readonly Job[];
  readonly ledgerEntries: readonly LedgerEntry[];
  readonly disputes: readonly DisputeRecord[];
  /**
   * 误判成立（noShowOverturned）的 No-show Assignment id（#3620）：服务
   * 端用 disputes.overturnedNoShowAssignmentIds 按当月 Assignment 的 id
   * 一次窄读出来的集合。可选——缺省时条件 2 只扫 disputes；窄读口径
   * （当月财务确认的全退）不带 noShow 裁定，生产路径必须传，否则当月
   * 被撤销的 No-show 会被当成有效排除。
   */
  readonly overturnedNoShowAssignmentIds?: ReadonlySet<string>;
  readonly workers: readonly BonusWorkerInput[];
  readonly tierInputs: readonly WorkerTierInput[];
  readonly tierRules: readonly TierRule[];
}

/** bonusCandidatesFor 的输入：基础数据加候选 Worker 的 Reliability。 */
export interface BonusCandidatesInput extends BonusCandidatesBaseInput {
  readonly reliabilities: ReadonlyMap<string, ReliabilityAssessment>;
}

/** 名单一行：只含展示数据，不含银行账号、手机号、证件信息。 */
export interface BonusCandidateRow {
  readonly workerId: string;
  readonly displayName: string;
  readonly tier: Tier;
  readonly reliabilityScore: number;
  readonly completedCount: number;
  readonly jobPriceTotal: Cents;
  readonly serviceFeeTotal: Cents;
}

export interface BonusCandidatesTotals {
  readonly workers: number;
  readonly completedCount: number;
  readonly jobPriceTotal: Cents;
  readonly serviceFeeTotal: Cents;
}

export interface BonusCandidatesResult {
  readonly rows: readonly BonusCandidateRow[];
  readonly totals: BonusCandidatesTotals;
}

/** 逐条条件在当月内的命中集合（#2818 的 5 条默认条件的中间结果）。 */
interface MonthFacts {
  /** 当月有完成单的 Worker → 完成的 Assignment 列表。 */
  readonly completedByWorker: Map<string, Assignment[]>;
  /** 当月判了 No-show（误判成立被撤销的不算）的 Worker。 */
  readonly noShowWorkers: Set<string>;
  /** 当月有 Abandonment（任何档位）的 Worker。 */
  readonly abandonedWorkers: Set<string>;
  /** 当月有 Dispute 败诉（全退 Requester 且财务确认）或质保期 Guarantee 赔付的 Worker。 */
  readonly lostWorkers: Set<string>;
}

/** 一个 Job 的账本 FEE 净入账：转入（to === "FEE"）减转出（from === "FEE"）。 */
function serviceFeeNetFor(entries: readonly LedgerEntry[]): Cents {
  let net = 0;
  for (const entry of entries) {
    if (entry.to === "FEE") net += entry.amount;
    if (entry.from === "FEE") net -= entry.amount;
  }
  return net;
}

/**
 * 分录按 jobId 分组（#3620）：serviceFeeNetFor 原来每张完成单都扫一遍
 * 全部分录，是 O(单数 × 分录数) 的循环；循环前分一次组，合计变
 * O(分录数 + 单数)。不带 jobId 的分录（打款、Recovery）不在任何组里。
 */
function groupEntriesByJob(
  entries: readonly LedgerEntry[],
): Map<string, LedgerEntry[]> {
  const byJob = new Map<string, LedgerEntry[]>();
  for (const entry of entries) {
    if (entry.jobId === undefined) continue;
    const list = byJob.get(entry.jobId);
    if (list === undefined) {
      byJob.set(entry.jobId, [entry]);
    } else {
      list.push(entry);
    }
  }
  return byJob;
}

/**
 * 当月事实（#2818 条件 1–4）：全部按月份键筛——只看目标月份当月发生
 * 的事件，不用 Reliability 的 factors（它只看最近 90 天，选 12 个月前的
 * 月份会漏）。Dispute 败诉按 GLOSSARY「Reliability」口径只算全退
 * Requester 且财务确认（confirmedAt）的；按比例拆分不算。质保期赔付
 * 按 GUARANTEE → REQUESTER:* 的账本分录（写入点见 warranty-claim 的
 * Guarantee 确认）：GUARANTEE → PAYABLE:* 是另派返修费，不算。
 */
function monthFactsOf(input: BonusCandidatesBaseInput): MonthFacts {
  const { month, assignments, disputes, ledgerEntries } = input;
  const completedByWorker = new Map<string, Assignment[]>();
  const noShowWorkers = new Set<string>();
  const abandonedWorkers = new Set<string>();
  const lostWorkers = new Set<string>();

  // 误判成立（noShowOverturned）的 No-show 不算条件 2：撤销集合来自
  // 两个口径的并集（#3620）——输入里的窄读集合（服务端按当月
  // Assignment 的 id 查审计）和扫 disputes 得到的集合（既有测试与旧
  // 调用方传全量记录的形态，两者重合时是同一集合）。
  const overturnedNoShowIds = new Set<string>(
    input.overturnedNoShowAssignmentIds ?? [],
  );
  for (const record of disputes) {
    if (record.kind === "noShow" && record.noShowVerdict === "noShowOverturned") {
      overturnedNoShowIds.add(record.assignmentId);
    }
  }

  const assignmentById = new Map<string, Assignment>();
  // jobId → 已 accepted 的 Assignment（同 Job 多次 accepted 时取最早的：
  // 质保赔付归最初施工的 Worker）。
  const acceptedByJob = new Map<string, Assignment>();
  for (const assignment of assignments) {
    assignmentById.set(assignment.id, assignment);
    if (assignment.status === "accepted" && assignment.acceptedAt !== undefined) {
      const known = acceptedByJob.get(assignment.jobId);
      const knownAcceptedAt = known?.acceptedAt?.getTime();
      if (
        known === undefined ||
        knownAcceptedAt === undefined ||
        assignment.acceptedAt.getTime() < knownAcceptedAt
      ) {
        acceptedByJob.set(assignment.jobId, assignment);
      }
    }
  }

  for (const assignment of assignments) {
    if (
      assignment.status === "accepted" &&
      assignment.acceptedAt !== undefined &&
      monthKeyOf(assignment.acceptedAt) === month
    ) {
      const list = completedByWorker.get(assignment.workerId) ?? [];
      list.push(assignment);
      completedByWorker.set(assignment.workerId, list);
    }
    if (
      assignment.noShowAt !== undefined &&
      monthKeyOf(assignment.noShowAt) === month &&
      !overturnedNoShowIds.has(assignment.id)
    ) {
      noShowWorkers.add(assignment.workerId);
    }
    if (
      assignment.abandonedAt !== undefined &&
      monthKeyOf(assignment.abandonedAt) === month
    ) {
      abandonedWorkers.add(assignment.workerId);
    }
  }

  // 条件 4 的两半（GLOSSARY「Dispute」：资金类裁决财务确认才生效）：
  // Acceptance 阶段裁决全退 Requester 且当月确认；质保期平台用 Guarantee
  // 赔付 Requester 且当月出账（账本只追加，出账时刻即确认时刻）。
  for (const record of disputes) {
    if (
      record.verdictKind === "refundRequester" &&
      record.confirmedAt !== undefined &&
      monthKeyOf(record.confirmedAt) === month
    ) {
      const assignment = assignmentById.get(record.assignmentId);
      if (assignment !== undefined) {
        lostWorkers.add(assignment.workerId);
      }
    }
  }
  for (const entry of ledgerEntries) {
    if (
      entry.from === "GUARANTEE" &&
      entry.to.startsWith("REQUESTER:") &&
      entry.jobId !== undefined &&
      monthKeyOf(entry.at) === month
    ) {
      const accepted = acceptedByJob.get(entry.jobId);
      if (accepted !== undefined) {
        lostWorkers.add(accepted.workerId);
      }
    }
  }

  return { completedByWorker, noShowWorkers, abandonedWorkers, lostWorkers };
}

/**
 * 通过条件 1–4 且未 Ban 的 Worker id（#2818 条件 5 的「停接单」要按
 * Reliability 的 grabBlock 判断，留给 bonusCandidatesFor）：服务端用它
 * 先知道要为谁调 getReliabilities。返回顺序跟 input.workers 一致。
 */
export function bonusCandidateWorkerIds(
  input: BonusCandidatesBaseInput,
): string[] {
  const facts = monthFactsOf(input);
  const candidates: string[] = [];
  for (const worker of input.workers) {
    if (worker.ban !== null) continue;
    if ((facts.completedByWorker.get(worker.id) ?? []).length === 0) continue;
    if (facts.noShowWorkers.has(worker.id)) continue;
    if (facts.abandonedWorkers.has(worker.id)) continue;
    if (facts.lostWorkers.has(worker.id)) continue;
    candidates.push(worker.id);
  }
  return candidates;
}

/**
 * 名单与合计（#2818 的 5 条条件全部满足才入选）：纯函数，输入是服务端
 * 读好的数据。reliabilities 要覆盖全部候选（条件 5 的「停接单」按
 * grabBlock === "suspended" 判断）；不在 Map 里的候选视为查不到
 * Reliability，保守排除（分数也是行字段，缺了就成不了行）。
 * reliabilityLow 不排除（分数照常展示供财务判断）。行按完成单数降序、
 * 同数按显示名升序。Service Fee 取该 Job 在账本 FEE 账户的净入账
 * （转入减转出），不按费率重算——Variation 的 Service Fee 计入，已退
 * 的扣掉。Job 价格只取 job.price（Worker 到手，不含 Variation 与
 * Service Fee，ADR 0004）。
 */
export function bonusCandidatesFor(
  input: BonusCandidatesInput,
): BonusCandidatesResult {
  const facts = monthFactsOf(input);
  const jobById = new Map(input.jobs.map((job) => [job.id, job]));
  const entriesByJob = groupEntriesByJob(input.ledgerEntries);
  const tierInputByUser = new Map(
    input.tierInputs.map((tierInput) => [tierInput.userId, tierInput]),
  );

  const rows: BonusCandidateRow[] = [];
  for (const worker of input.workers) {
    const completed = facts.completedByWorker.get(worker.id) ?? [];
    if (worker.ban !== null) continue;
    if (completed.length === 0) continue;
    if (facts.noShowWorkers.has(worker.id)) continue;
    if (facts.abandonedWorkers.has(worker.id)) continue;
    if (facts.lostWorkers.has(worker.id)) continue;
    const reliability = input.reliabilities.get(worker.id);
    // 没读到 Reliability 的候选保守排除（见函数注释）；suspended 即
    // 停接单期间（#2818 条件 5），reliabilityLow 不排除。
    if (reliability === undefined) continue;
    if (reliability.grabBlock === "suspended") continue;

    // 没有 Tier 输入的人按零统计兜底（同 auto-grab-pause-rule 的口径）。
    const tierInput = tierInputByUser.get(worker.id) ?? {
      userId: worker.id,
      stats: { completedJobs: 0, averageRating: null, ratingCount: 0 },
      credentials: [],
    };
    const hasCredential = tierInput.credentials.some((credential) =>
      isCredentialValid(credential, input.now),
    );
    const { tier } = tierOf(tierInput.stats, input.tierRules, hasCredential);

    let jobPriceTotal = 0;
    let serviceFeeTotal = 0;
    for (const assignment of completed) {
      const job = jobById.get(assignment.jobId);
      if (job === undefined) continue;
      jobPriceTotal += job.price;
      serviceFeeTotal += serviceFeeNetFor(entriesByJob.get(assignment.jobId) ?? []);
    }
    rows.push({
      workerId: worker.id,
      displayName: worker.displayName,
      tier,
      reliabilityScore: reliability.score,
      completedCount: completed.length,
      jobPriceTotal,
      serviceFeeTotal,
    });
  }

  rows.sort((a, b) =>
    a.completedCount !== b.completedCount
      ? b.completedCount - a.completedCount
      : compareDisplayNames(a.displayName, b.displayName),
  );

  const totals = rows.reduce(
    (accumulator, row) => ({
      workers: accumulator.workers + 1,
      completedCount: accumulator.completedCount + row.completedCount,
      jobPriceTotal: accumulator.jobPriceTotal + row.jobPriceTotal,
      serviceFeeTotal: accumulator.serviceFeeTotal + row.serviceFeeTotal,
    }),
    { workers: 0, completedCount: 0, jobPriceTotal: 0, serviceFeeTotal: 0 },
  );
  return { rows, totals };
}

/** 显示名升序：按 UTF-16 码元比较，不依赖运行环境的 locale，结果确定。 */
function compareDisplayNames(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
