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
import type { Lang } from "../i18n";
import { userDisplayName } from "./user-names";

/** loadBonusCandidates 的数据来源：生产用服务端单例，测试注入替身。 */
export interface BonusCandidateSources {
  readonly repo: Pick<
    Repository,
    | "listAssignments"
    | "listJobs"
    | "listLedgerEntries"
    | "listWorkersWithBan"
    | "listWorkerTierInputs"
    | "listTierRules"
  >;
  readonly disputes: Pick<Disputes, "listAll">;
  readonly marketplace: Pick<Marketplace, "getReliabilities">;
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

  const [
    assignments,
    jobs,
    ledgerEntries,
    disputes,
    workersWithBan,
    tierInputs,
    tierRules,
  ] = await Promise.all([
    sources.repo.listAssignments(),
    sources.repo.listJobs(),
    sources.repo.listLedgerEntries(),
    sources.disputes.listAll(),
    sources.repo.listWorkersWithBan(now),
    sources.repo.listWorkerTierInputs(),
    sources.repo.listTierRules(),
  ]);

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
    disputes,
    workers,
    tierInputs,
    tierRules,
  };
  const reliabilities = await sources.marketplace.getReliabilities(
    bonusCandidateWorkerIds(base),
  );
  return bonusCandidatesFor({ ...base, reliabilities });
}
