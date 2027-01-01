// Bonus 候选名单的读取入口（#2818，UAT 第四轮 Q5）：给定一个月份，
// 一次读齐名单要的全部数据（#1101：查库次数固定，不随全平台 Job /
// Assignment / 账本条数增长），交给 core 的纯函数筛选与合计。
// - 财务门禁（ADR 0006）由调用它的路由 requireOperator(request, "finance")
//   负责（#2819 接入口），本模块不管权限。
// - 月份是路由来的不可信输入：先过 parseBonusMonth（格式与「当月往前
//   12 个月」范围），不合法直接抛错——名单按月份筛，错误的月份只会
//   静默得到空名单，宁可炸在调用方。
// - Reliability 只对「当月有完成单且未被条件 1–4 和 Ban 排除」的 Worker
//   调批量方法（getReliabilities，#2818）：全部 Worker 都查是按全平台
//   人数放大查库。
// - Tier 输入同样只读候选人（#3864）：改前每次请求都调 listWorkerTierInputs
//   （资料、accepted Assignment、评分、Credential 四条全表聚合），读进来
//   的行数与候选人数无关。现在先筛出候选，再用同一批 id 调
//   listWorkerTierInputsFor，与 getReliabilities 并发读。
import {
  bonusCandidateWorkerIds,
  bonusCandidatesFor,
  parseBonusMonth,
  type BonusCandidatesResult,
  type BonusWorkerInput,
} from "../core/bonus-candidates";
import type { Disputes } from "../core/dispute";
import type { Repository } from "../core/ports";
import type { Marketplace } from "../core/marketplace";
import { getServerDisputes, getServerMarketplace } from "../core/marketplace.server";
import { getServerRepository } from "../db/repository.server";
import { nzLocalToUtc } from "../i18n/nz-time";
import type { Lang } from "../i18n";
import { userDisplayName } from "./user-names";

/** loadBonusCandidates 的数据来源：生产用服务端单例，测试注入替身。 */
export interface BonusCandidateSources {
  readonly repo: Pick<
    Repository,
    | "listAssignmentsForBonusMonth"
    | "getJobsByIds"
    | "listLedgerEntriesForJobs"
    | "listGuaranteeRefundEntriesBetween"
    | "listWorkersWithBan"
    | "listWorkerTierInputsFor"
    | "listTierRules"
  >;
  readonly disputes: Pick<
    Disputes,
    "listFinanceConfirmedRefundsBetween" | "overturnedNoShowAssignmentIds"
  >;
  readonly marketplace: Pick<Marketplace, "getReliabilities">;
}

/** 月份键（YYYY-MM，parseBonusMonth 校验过的格式）的 NZ 本地月首。 */
function nzMonthStart(monthKey: string): Date {
  const from = nzLocalToUtc(`${monthKey}-01`, "00:00");
  if (from === null) {
    // 格式已过 parseBonusMonth，时区数据异常才可能走到：宁可失败也不给
    // 出错误的筛选区间。
    throw new Error(`loadBonusCandidates: cannot resolve month start of ${monthKey}`);
  }
  return from;
}

/** 月份键的下一个月（12 月自动进到次年 1 月，Date.UTC 溢出进位）。 */
function nextMonthKey(monthKey: string): string {
  const year = Number(monthKey.slice(0, 4));
  const month = Number(monthKey.slice(5, 7));
  const next = new Date(Date.UTC(year, month, 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}`;
}

export async function loadBonusCandidates(
  month: string,
  now: Date,
  lang: Lang,
  sources: BonusCandidateSources = {
    repo: getServerRepository(),
    disputes: getServerDisputes(),
    marketplace: getServerMarketplace(),
  },
): Promise<BonusCandidatesResult> {
  const parsedMonth = parseBonusMonth(month, now);
  if (parsedMonth === null) {
    // 报错文案不带输入值（查询参数原样回显没有意义，也不进日志）。
    throw new Error("loadBonusCandidates: month is not a bonus month");
  }

  const from = nzMonthStart(parsedMonth);
  const to = nzMonthStart(nextMonthKey(parsedMonth));

  // 第一步：当月候选范围窄读（#3620，不再整表读 jobs / 账本 /
  // disputes）。一个月的 NZ 本地半开区间 [from, to)，与纯函数
  // monthKeyOf 的口径（NZ 本地日）等价。
  const [financeConfirmed, guaranteeEntries, workersWithBan, tierRules] =
    await Promise.all([
      // 当月财务确认的全退 Dispute（条件 4 的 Acceptance 一半），窄读
      // 口径本身已按 refundRequester 与确认时刻过滤。
      sources.disputes.listFinanceConfirmedRefundsBetween(from, to),
      // 当月的 GUARANTEE → REQUESTER:* 退款分录（条件 4 的质保一半），
      // 与上面同一个月份窗口——不再读 GUARANTEE 的全部历史（#3863：
      // 全户读随平台历史线性增长，账本只增不减）。
      sources.repo.listGuaranteeRefundEntriesBetween(from, to),
      sources.repo.listWorkersWithBan(now),
      sources.repo.listTierRules(),
    ]);

  // 第二步的窄查询（#3545，不再整表读 Assignment）：ids / jobIds 的参数
  // 要从第一步的窄读结果里算出来。
  const assignments = await sources.repo.listAssignmentsForBonusMonth({
    from,
    to,
    // 第一步的全退 Dispute（已按当月确认过滤）指向的 Assignment——行
    // 本身可能发生在别的月份。
    ids: financeConfirmed.flatMap((record) => [record.assignmentId]),
    // 当月 GUARANTEE → REQUESTER:* 的账本分录（条件 4 的质保一半）的
    // Job——质保赔付归同 Job 最早 accepted 的行，早于当月的行也要带回
    // 来。条件与 bonus-candidates.ts 的月份事实一致，只要是超集就行。
    jobIds: guaranteeEntries.flatMap((entry) =>
      entry.to.startsWith("REQUESTER:") &&
      entry.jobId !== undefined &&
      from <= entry.at &&
      entry.at < to
        ? [entry.jobId]
        : [],
    ),
  });

  // 第三步：按当月 Assignment 去重后的 jobId / id 批量窄读 Job、分录与
  // 误判成立的 No-show（条件 2 的撤销集合，窄读口径不带 noShow 裁定，
  // 只能从当月 Assignment 的 id 查审计）。
  const jobIds = [...new Set(assignments.map((assignment) => assignment.jobId))];
  const [jobs, jobLedgerEntries, overturnedNoShowAssignmentIds] = await Promise.all([
    sources.repo.getJobsByIds(jobIds),
    sources.repo.listLedgerEntriesForJobs(jobIds),
    sources.disputes.overturnedNoShowAssignmentIds(
      assignments.map((assignment) => assignment.id),
    ),
  ]);

  // 当月的 GUARANTEE 退款分录与按单分录有重叠（同一笔质保赔付两边都
  // 命中），按 id 去重后再交给 core：FEE 合计与集合判定本不受重复影
  // 响，去重是为了稳妥（指引 Watch out）。core 的月份条件会滤掉当月之
  // 外的分录。
  const seenEntryIds = new Set<string>();
  const ledgerEntries = [...guaranteeEntries, ...jobLedgerEntries].filter(
    (entry) => {
      if (seenEntryIds.has(entry.id)) return false;
      seenEntryIds.add(entry.id);
      return true;
    },
  );

  // 显示名在服务端按 lang 取好（user-names 的口径：displayName → 种子
  // 预置名 → id），core 的纯函数只拿字符串。
  const workers: BonusWorkerInput[] = workersWithBan.map((worker) => ({
    id: worker.id,
    displayName: userDisplayName(lang, worker.id, worker.name ?? undefined),
    ban: worker.ban,
  }));

  const base = {
    month: parsedMonth,
    now,
    assignments,
    jobs,
    ledgerEntries,
    disputes: financeConfirmed,
    overturnedNoShowAssignmentIds,
    workers,
    tierRules,
  };
  // 筛出候选（条件 1–4 且未 Ban）之后再读 Tier 输入：只查候选人，与
  // Reliability 用同一批 id 并发读（#3864）。bonusCandidateWorkerIds 的
  // 入参类型要求 tierInputs，但它不读这个字段（只有 bonusCandidatesFor
  // 读），这里传空数组占位。候选为空时两个方法都收到空数组——仓库层
  // 对空数组直接返回、不查库。
  const candidateIds = bonusCandidateWorkerIds({ ...base, tierInputs: [] });
  const [reliabilities, tierInputs] = await Promise.all([
    sources.marketplace.getReliabilities(candidateIds),
    sources.repo.listWorkerTierInputsFor(candidateIds),
  ]);
  return bonusCandidatesFor({ ...base, tierInputs, reliabilities });
}
