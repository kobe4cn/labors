// Operator 打款页（#374 只读部分 + #375 执行打款）：三张统计卡（待打款
// 总额、待打款 Worker 数、上次打款时间）、缺银行账户提醒、Payout 历史表格
// 与「执行打款」（二次确认弹窗 → POST 本路由，显式 intent=runPayout 才
// 调 runPayout，PERM-047）。
// 财务门禁（ADR 0006）：布局 loader 只挡非 Operator，这里 loader / action
// 都自己 requireOperator(request, "finance")（loader 并行执行，见
// app/routes.ts 注释）。
// 打款不调支付网关（ADR 0015，#1309）：生产环境照样能 Run payout，生成
// 「待转账」批次，等财务手工转账后登记（#1311）。预览与执行同源
//（previewPayout）：没有银行账户的 Worker 不进批次，页面上单独列出提醒。
// 历史行与抽屉的合计是「已转账 / 待转账 / 转账失败」三项（#1443，人决定
// 方案 B）：「实付合计」只算登记为已转账的行，转账失败的金额不算实付；
// #1307 之前没有批次行的旧批次三项都显示「—」。只改展示，不碰账本。
// Worker 名与执行人的取法（#1396）：displayName → 种子账号的预置名 →
// 用户 id 本身，非种子账号又没有姓名时显示 id（不显示「Unknown user」，
// 手机号一概不显示）；用到的 id 合并去重后一次批量取回，不随行数与用户
// 数逐个查。取名顺序抽在 app/operator/user-names.ts（#1689 起 Credential
// 审核、Recovery、对账页共用同一份）。
import { useEffect, useRef, useState } from "react";
import { data, Link, useFetcher, useLoaderData } from "react-router";
import type { ShouldRevalidateFunctionArgs } from "react-router";
import type { Route } from "./+types/operator.payouts";

import { commandsFor, type Commands } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import {
  isAdditionalBonusInputError,
  MAX_ADDITIONAL_BONUS_REASON_LENGTH,
  parseAdditionalBonusAmount,
  parseAdditionalBonusIdempotencyKey,
} from "../core/additional-bonus";
import { getServerAuditLog } from "../core/audit-log.server";
import type { Cents } from "../core/money";
import { getServerMarketplace } from "../core/marketplace.server";
import {
  isNothingToPayError,
  isPayoutPreviewChangedError,
} from "../core/marketplace";
import type { PayoutBatchLine, PayoutLineStatus } from "../core/ports";
import {
  sumPayoutLinesByStatus,
  type PayoutLineTotals,
} from "../core/payout-totals";
import { formatErrorForLog } from "../db/db-error-log";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { parseFreeText } from "../form-text";
import { rejectCrossSitePost } from "../http.server";
import { bonusPrefillFrom } from "../operator/bonus-prefill";
import { singleString } from "../operator/category-form";
import { loadUserNames } from "../operator/user-names";
import { t, type Lang, type MessageKey } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { formatNzd } from "../i18n/money";
import { getLang } from "../i18n/lang.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/dialog";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { Drawer } from "../ui/drawer";
import { EmptyState } from "../ui/empty-state";
import { Field, Input, Textarea } from "../ui/field";
import { Banknote } from "../ui/icons";
import { Money } from "../ui/money";
import { MoneyInput } from "../ui/money-input";
import { PageHeader } from "../ui/page-header";
import { StatCard } from "../ui/stat-card";

/** 抽屉里的一行（按 Worker）。status 是批次行的转账状态（#1307）：
 *  #1307 之前的旧批次只有 jsonb lines、没有批次行，行上没有这个键。 */
type PayoutRowLine = {
  workerId: string;
  workerName: string;
  amount: Cents;
  recovered: Cents | null;
  status?: PayoutLineStatus;
};

/** 确认弹窗明细表的一行（#3329）：名字在服务端拼好（不下发手机号或
 *  银行账号），金额仍是 cents，由组件的 Money 加 NZ$ 前缀。笔数是本批
 *  将覆盖的收入分录数（POUT-006：转账失败冲回与 Recovery 冲回不计，
 *  previewPayout 的快照，建批时锁内重算）。 */
type PayoutConfirmLine = {
  workerId: string;
  workerName: string;
  entryCount: number;
  amount: Cents;
};

/** loader 下发给组件的历史行：时间与执行人的展示串在服务端拼好，金额仍
 *  下发 cents，由组件的 Money 统一加 NZ$ 前缀（分语言格式化）。Worker 名
 *  与执行人的取法见文件头注释（#1396）。lines 供行点开的抽屉按 Worker
 *  显示（#376）。reference（网关流水号）与批次行的户名、账号快照都不
 *  下发：完整账号只在财务的导出与登记页出现（ADR 0015，#1310、#1313）。
 *  seq 供行尾的批次链接写 P<批次序号>（明细页在
 *  /operator/payouts/:payoutId）。 */
type PayoutRow = {
  id: string;
  seq: number;
  at: string;
  operatorName: string;
  workerCount: number;
  /** 三项合计「已转账 / 待转账 / 转账失败」（#1443 方案 B）：按批次行的
   *  转账状态各算各的。#1307 之前的旧批次没有批次行、没有转账状态，
   *  为 null（页面显示「—」，不编一个）。 */
  totals: PayoutLineTotals | null;
  lines: PayoutRowLine[];
};

export async function loader({ request }: Route.LoaderArgs) {
  const user = await requireOperator(request, "finance");
  const lang = await getLang(request);
  const commands = commandsFor(user, getServerMarketplace());
  const [preview, payouts, batchLines] = await Promise.all([
    commands.previewPayout(),
    commands.listPayouts(),
    commands.listPayoutLines(),
  ]);
  // 统计卡与确认弹窗的四个数只按能入批的行累加（PayoutPlanLine 没有合计
  // 字段）：页面上的实付与 Worker 数就是随后建出的批次合计与行数（#375
  // 人工决定 2）。预览与 executePayout 共用 splitPayoutPlan，缺银行账户的
  // Worker 不进批次、不计入，单列在 missingBankAccount。
  let total: Cents = 0;
  let recoveredTotal: Cents = 0;
  let payoutTotal: Cents = 0;
  for (const line of preview.lines) {
    total += line.payable;
    recoveredTotal += line.recovered;
    payoutTotal += line.amount;
  }
  // Repository 按写入序返回；页面按时间倒序展示（稳定排序让 at 相同的
  // 批次保写入序）。
  const sorted = [...payouts].sort((a, b) => b.at.getTime() - a.at.getTime());
  // 批次行是明细的事实来源（#1307）：一次查出的全部批次行只按批次分组，
  // 顺序沿用 Repository 的（按批次 seq、行号，两个实现一致）。
  const linesByPayout = new Map<string, PayoutBatchLine[]>();
  for (const line of batchLines) {
    const group = linesByPayout.get(line.payoutId);
    if (group === undefined) {
      linesByPayout.set(line.payoutId, [line]);
    } else {
      group.push(line);
    }
  }
  // 名字要用到的 id 合并去重（批次行、旧批次 jsonb lines、缺账户名单、
  // 执行人、确认弹窗明细的本批工人 #3329），一次批量取回（#1396）：查库
  // 次数不随批次行数与用户数增长。仓库按「不存在」口径漏掉的 id，
  // displayNameFor 回落到 id 本身。
  const userIds = new Set<string>();
  for (const line of batchLines) {
    userIds.add(line.workerId);
  }
  for (const payout of payouts) {
    userIds.add(payout.operatorId);
    for (const line of payout.lines) {
      userIds.add(line.workerId);
    }
  }
  for (const workerId of preview.missingBankAccount) {
    userIds.add(workerId);
  }
  for (const line of preview.lines) {
    userIds.add(line.workerId);
  }
  // 名字的取法见文件头注释（#1396），helper 在 app/operator/user-names.ts
  //（#1689 起 Credential 审核、Recovery、对账页共用）：users 里没查到的
  // id（不存在或形状非法）取不到 displayName，回落到 id 本身。
  const displayNameFor = await loadUserNames(
    getServerRepository(),
    userIds,
    lang,
  );
  const toRowLine = (
    line: { workerId: string; amount: Cents; recovered?: Cents },
    status?: PayoutLineStatus,
  ): PayoutRowLine => ({
    workerId: line.workerId,
    workerName: displayNameFor(line.workerId),
    amount: line.amount,
    // 无扣回归一到 null：core 无扣回时存 0、老批次 jsonb 缺该字段，
    // 组件都显示「—」（#376 decided 评论的显示口径）。
    recovered: line.recovered || null,
    // 不传 status 就不带这个键：旧批次没有转账状态的数据，不编一个。
    ...(status === undefined ? {} : { status }),
  });
  return {
    lang,
    // 发放表单的幂等键 nonce（#1282）：每次渲染新值，成功后表单随
    // key={nonce} 整个重建、拿到新键；4xx 后 loader 不重跑，沿用旧键
    // 没有代价（400 不写库）。只在 loader 生成，客户端生成会 SSR 与
    // 水合对不上。
    bonusNonce: crypto.randomUUID(),
    // 名单页「发放 Bonus」链接带来的预填（#2872）：workerId / reason 的
    // 不可信输入在 bonusPrefillFrom 里清洗，不合法回落空串；金额不预填
    //（ADR 0004 边界 2：金额由财务填写）。没有进程内状态，预填只从
    // URL 来。
    bonusPrefill: bonusPrefillFrom(new URL(request.url).searchParams),
    // 应付总额（统计卡「待打款总额」）
    total,
    recoveredTotal,
    // 实付总额（确认弹窗与按钮）= 批次各行 amount 合计
    payoutTotal,
    workerCount: preview.lines.length,
    // 本次预览内容的指纹（#3532，SHA-256 的小写 hex 字符串）：确认弹窗
    // 提交时原样带回，action 交给 core 在打款锁内核对，预览后账本变了
    // 拒绝执行。core 侧的算法 import 了 node:crypto，组件不能碰它，这里
    // 只下发表意不透明的字符串。
    previewFingerprint: preview.fingerprint,
    // 确认弹窗的工人明细（#3329）：本批每位工人的显示名、笔数（本批将
    // 覆盖的收入分录数，POUT-006：转账失败冲回与 Recovery 冲回不计）与
    // 实付金额。预览不进 exclusive("payout")锁，笔数只是提交那一刻的
    // 快照，以建批时锁内重算的为准。
    previewLines: preview.lines.map((line) => ({
      workerId: line.workerId,
      workerName: displayNameFor(line.workerId),
      entryCount: line.entryCount,
      amount: line.amount,
    })),
    // 有应付但没有银行账户的 Worker：不进批次、应付留在 PAYABLE，下一次
    // 批次再纳入（ADR 0015）。只下发 id 与拼好的名字（#1396），不下发
    // 手机号。
    missingBankAccount: preview.missingBankAccount.map((workerId) => ({
      workerId,
      workerName: displayNameFor(workerId),
    })),
    lastPayoutAt: sorted[0]
      ? formatDateTime(sorted[0].at, lang)
      : t(lang, "operator.payouts.placeholder"),
    rows: sorted.map((payout) => {
      const lines = linesByPayout.get(payout.id);
      // #1307 之前的批次没有批次行：退回 jsonb lines（行上没有状态）。
      const source = lines ?? payout.lines;
      return {
        id: payout.id,
        seq: payout.seq,
        at: formatDateTime(payout.at, lang),
        operatorName: displayNameFor(payout.operatorId),
        workerCount: source.length,
        // 三项合计只按批次行的转账状态算：转账失败的金额不进「实付」。
        // 旧批次没有批次行，也就没有状态数据，合计为 null。
        totals: lines === undefined ? null : sumPayoutLinesByStatus(lines),
        lines:
          lines === undefined
            ? payout.lines.map((line) => toRowLine(line))
            : lines.map((line) => toRowLine(line, line.status)),
      };
    }),
  };
}

/** action 的错误码：组件按它映射提示文案（operator.payouts.error.*）。 */
const PAYOUT_ACTION_ERRORS = [
  "nothingToPay",
  "payoutChanged",
  "payoutFailed",
] as const;

export type PayoutActionError = (typeof PAYOUT_ACTION_ERRORS)[number];

/** action 数据过了序列化，error 只能当 string 读：字典外的值（正常不会
 *  出现）回落到无提示，不让页面 500。 */
function isPayoutActionError(value: unknown): value is PayoutActionError {
  return (
    typeof value === "string" &&
    (PAYOUT_ACTION_ERRORS as readonly string[]).includes(value)
  );
}

/** 取 fetcher.data 里的错误码：先确认是对象再取键，历史上 action 返回过
 *  裸 Response，直接取属性会把页面变成 500（#226）。 */
function payoutErrorCode(actionData: unknown): PayoutActionError | undefined {
  if (typeof actionData !== "object" || actionData === null) {
    return undefined;
  }
  if (!("error" in actionData) || !isPayoutActionError(actionData.error)) {
    return undefined;
  }
  return actionData.error;
}

/** runPayout 的审计写失败的固定日志文案（#3268）：不带金额、账号、
 *  批次明细，也不带错误细节——打款页的日志不出现资金与账户信息。 */
const PAYOUT_RUN_AUDIT_FAILED = "[operator.payouts] payout.run audit write failed";

export async function action({ request }: Route.ActionArgs) {
  // 检查顺序固定（票面 Watch out）：跨站 → 权限 → intent 分流 →（发放
  // 分支）→ runPayout，任何拒绝（403 / 400）都发生在写库之前。403 要
  // throw 交给 root ErrorBoundary：return 裸 Response 会变成 actionData，
  // 组件里取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireOperator(request, "finance");
  const commands = commandsFor(user, getServerMarketplace());
  const form = await readFormIfPresent(request);
  // intent 严格取值（getAll，写法同 worker.me.tsx）：只有恰好 1 个
  // "grantBonus" → 发放、恰好 1 个 "runPayout" → 打款；其余（没有
  // intent、重复键、File、未知值）一律 400 不写库（PERM-047）——执行
  // 打款是资金动作，只认显式意图，不再把「缺 intent」当成打款。
  const intents = form?.getAll("intent") ?? [];
  if (intents.length === 1 && intents[0] === "grantBonus") {
    return grantBonus(form!, commands, user.id);
  }
  if (intents.length === 1 && intents[0] === "runPayout") {
    // 确认弹窗提交时带回当次 loader 下发的预览指纹（#3532）：这是不可信
    // 的表单输入，先严格校验形状（恰好 1 个、64 位小写 hex）再交给 core，
    // 不合格 400、发生在任何写库之前；指纹只拿来比较，不进日志、审计或
    // 错误信息。形状合格但与锁内重算不一致时 core 抛
    // PayoutPreviewChangedError（#3531），拒绝也不写任何东西。
    const fingerprint = singleString(form!, "expectedFingerprint");
    if (fingerprint === null || !/^[0-9a-f]{64}$/.test(fingerprint)) {
      return data(null, { status: 400 });
    }
    // 生产环境照样能跑（#1309，ADR 0015）：runPayout 只生成「待转账」批次
    // 并记 PAYOUT_PENDING，不调支付网关，不再按网关可用性挡 503。
    try {
      const payout = await commands.runPayout({ fingerprint });
      // 补写审计（#3268，ADR 0027）：两个财务命令里 runPayout 是唯一不进
      // 同一事务的——它整段跑在 repo.exclusive("payout") 的独立连接里，
      // 已转账的账目不能因为审计失败回滚，所以命令成功后用 record() 单独
      // 补写，不包 runAudited（环境事务里再调会被 exclusive 拒）。批次里
      // 每个不同 Worker 各一条：返回的批次自 #1307 起不带行（明细在
      // payout_lines），只按本批次 id 查行（#3315，不取全部批次行再内存
      // 过滤；掩码读法固定两条查询），按人去重。审计只放 ID，不放金额
      // 与账号（ADR 0015）。这一步已过 runPayout 的财务门禁。
      try {
        const batch = await getServerRepository().getPayoutBatchMasked(
          payout.id,
        );
        const workerIds = [
          ...new Set((batch?.lines ?? []).map((line) => line.workerId)),
        ];
        if (workerIds.length > 0) {
          await getServerAuditLog().record(
            workerIds.map((workerId) => ({
              actor: { kind: "user", userId: user.id },
              action: "payout.run",
              subject: { type: "user", id: workerId },
              object: { type: "payout", id: payout.id },
              scopeOrganizationId: null,
              reason: null,
            })),
          );
        }
      } catch {
        // 审计写失败不改变打款结果：只打一条固定文案（不带金额与账号），
        // 页面照常按打款成功返回（#3268 验收）。
        console.error(PAYOUT_RUN_AUDIT_FAILED);
      }
      return data(null);
    } catch (error) {
      // 没有应付（或应付的 Worker 都没有银行账户，#1308）：core 在
      // exclusive("payout") 锁内判断，不写批次、不记账（#375）。并发 /
      // 重复提交的后到者也走这里，不能在锁外先查余额。
      if (isNothingToPayError(error)) {
        return data({ error: "nothingToPay" }, { status: 409 });
      }
      // 预览后账本变了（新应付入账、别人先打了一批、银行账户增删）：
      // core 在锁内核对指纹不一致抛 PayoutPreviewChangedError，批次行与
      // 账本都不写（#3531）；审计补写在 runPayout 成功之后，走到这里时
      // 还没写。409 让 shouldRevalidate 重跑 loader，页面按最新统计重新
      // 确认（#3532）。
      if (isPayoutPreviewChangedError(error)) {
        return data({ error: "payoutChanged" }, { status: 409 });
      }
      // 中途失败（如账本写入失败）：批次行和账本条目由 Repository 在同一个
      // 事务里写入，失败时整批不落、不留半截；不吞错——细节进日志供排查，
      // 页面只拿到错误码。
      console.error(
        `[operator.payouts] runPayout failed: ${formatErrorForLog(error)}`,
      );
      return data({ error: "payoutFailed" }, { status: 502 });
    }
  }
  return data(null, { status: 400 });
}

// 确认时金额变了（409 payoutChanged，#3532）要重跑 loader：框架对 4xx
// 默认不重读，页面会停在旧统计上。其余结果按默认——4xx 一律重读会把
// 发放 Bonus 表单的 bonusNonce 换新值，已填内容被清空（loader 注释）。
export function shouldRevalidate({
  actionResult,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  // actionResult 是 unknown：只比对错误码（=== 对任意运行时值安全），
  // 不整包断言。
  if ((actionResult as { error?: unknown } | undefined)?.error === "payoutChanged") {
    return true;
  }
  return defaultShouldRevalidate;
}

/** 打款页只对表单形状的 POST 读 intent（PERM-047，推翻 #1223 decided
 *  评论选项 A 的「缺 intent 兜底打款」）：request.formData() 对无请求体、
 *  application/json、text/plain 会抛，这些形状按「没有 intent」处理 →
 *  0 个 intent → 400。readFormData 只在会成功的形状上调用，畸形表单体
 *  仍统一收口 400。 */
async function readFormIfPresent(
  request: Request,
): Promise<FormData | undefined> {
  const contentType = (
    request.headers.get("Content-Type") ?? ""
  ).toLowerCase();
  const isForm =
    contentType.startsWith("application/x-www-form-urlencoded") ||
    contentType.startsWith("multipart/form-data");
  return isForm ? readFormData(request) : undefined;
}

/** action 的发放分支错误码：组件按它映射提示文案
 *（operator.payouts.bonus.error.*）。与打款的 PAYOUT_ACTION_ERRORS 分开
 * 两份，两个 fetcher 各读各的，不会误显示。duplicate 由幂等键（#1282）
 * 的 409 返回。 */
const BONUS_ACTION_ERRORS = [
  "amount",
  "reason",
  "reasonTooLong",
  "workerNotFound",
  "invalidIntent",
  "duplicate",
] as const;

export type BonusActionError = (typeof BONUS_ACTION_ERRORS)[number];

function isBonusActionError(value: unknown): value is BonusActionError {
  return (
    typeof value === "string" &&
    (BONUS_ACTION_ERRORS as readonly string[]).includes(value)
  );
}

/** 发放分支的 action 数据：成功带 granted，失败带错误码；序列化后由
 *  bonusResultOf 收窄（写法同 payoutErrorCode，#226）。 */
export type BonusActionData =
  | { intent: "grantBonus"; granted: true }
  | { intent: "grantBonus"; error: BonusActionError };

/**
 * 发放分支（#1223）：路由层先按字段清洗（各自的 400 不进命令层、不写
 * 库），再调 grantAdditionalBonus。金额直接复用 core 的
 * parseAdditionalBonusAmount（同一份判定，core 里会再校验一次）；
 * 原因的 parseFreeText 比 core 的 validateAdditionalBonusReason 严
 *（多挡不可见字符与孤立代理项），路由放行 core 必放行。workerId 不在
 * 路由层复制 id 形状规则：core 的 isPlausibleUserId 先挡（404），同一
 * 份校验全仓只有一份。命令层抛的是 data(null, { status })，按 init
 * 状态映射错误码；403 等其余错误原样 throw（#226）。
 * 审计（#3268，ADR 0027）：Bonus 记录、账本条目与审计行走 runAudited
 * 的同一环境事务——命令被拒（Worker 不存在、金额 / 原因 / 幂等键不合
 * 法、键冲突）时 fn 抛错，审计一行不落；表单校验失败在进命令层之前
 * 就返回，同样不写。理由用表单里那份（与命令同一值）。
 */
async function grantBonus(form: FormData, commands: Commands, operatorId: string) {
  // 幂等键（#1282）最前面校验：表单隐藏字段带来的不可信输入，形状
  // 不对（缺失、空串、控制字符、斜杠、近形字符、超长、File、重复
  // 字段）一律 400 不写库，不进命令层。键不回落安全值：宁可拒绝，
  // 也不能让两笔 Bonus 共用一个键。
  const rawKey = singleString(form, "idempotencyKey");
  let idempotencyKey: string;
  try {
    idempotencyKey = parseAdditionalBonusIdempotencyKey(rawKey);
  } catch {
    return data(
      {
        intent: "grantBonus",
        error: "invalidIntent",
      } satisfies BonusActionData,
      { status: 400 },
    );
  }
  const workerId = singleString(form, "workerId");
  if (workerId === null) {
    return data(
      { intent: "grantBonus", error: "workerNotFound" } satisfies BonusActionData,
      { status: 400 },
    );
  }
  const amount = singleString(form, "amount");
  if (amount === null) {
    return data(
      { intent: "grantBonus", error: "amount" } satisfies BonusActionData,
      { status: 400 },
    );
  }
  try {
    parseAdditionalBonusAmount(amount);
  } catch {
    return data(
      { intent: "grantBonus", error: "amount" } satisfies BonusActionData,
      { status: 400 },
    );
  }
  const reason = parseFreeText(
    singleString(form, "reason") ?? "",
    MAX_ADDITIONAL_BONUS_REASON_LENGTH,
  );
  if ("error" in reason) {
    return data(
      {
        intent: "grantBonus",
        // 超长（POUT-022）单独错误码：页面提示「超过上限」而不是与
        // 「没填原因」共用的「请填写」。required / 不可见字符仍回 reason。
        error: reason.error === "tooLong" ? "reasonTooLong" : "reason",
      } satisfies BonusActionData,
      { status: 400 },
    );
  }
  try {
    // 条目回调拿到命令返回的新 bonus，用它的 id / workerId 拼对象与主体；
    // fn 抛错时 runAudited 不追加审计（PG 实现里整事务回滚）。
    await getServerAuditLog().runAudited(
      (bonus) => [
        {
          actor: { kind: "user", userId: operatorId },
          action: "additionalBonus.grant",
          subject: { type: "user", id: bonus.workerId },
          object: { type: "additionalBonus", id: bonus.id },
          scopeOrganizationId: null,
          reason: reason.text,
        },
      ],
      () =>
        commands.grantAdditionalBonus(
          workerId,
          amount,
          reason.text,
          idempotencyKey,
        ),
    );
    return data({ intent: "grantBonus", granted: true } satisfies BonusActionData);
  } catch (error) {
    const status = bonusErrorStatus(error);
    if (status === 404) {
      return data(
        {
          intent: "grantBonus",
          error: "workerNotFound",
        } satisfies BonusActionData,
        { status: 404 },
      );
    }
    if (status === 409) {
      // 同一幂等键的重复发放（#1282）：命令层把 core 的
      // AdditionalBonusDuplicateError 映射成 init.status = 409（按 name
      // 兜底），这里不给 bonusErrorStatus 加按 name 的第二份兜底——
      // 测试只有走 init.status 这条分支才能拿到 409。
      return data(
        { intent: "grantBonus", error: "duplicate" } satisfies BonusActionData,
        { status: 409 },
      );
    }
    if (status === 400) {
      // 命令层的 400 只有金额 / 原因 / 键三类，路由层已用同一份（金额、
      // 键）或更严（原因）的规则挡过，到这里说明两边校验不一致——不给
      // 字段错误（分不出字段），回落无提示体的 400，页面按 invalidIntent
      // 提示刷新重试。
      return data(null, { status: 400 });
    }
    throw error;
  }
}

/** 命令层把 core 错误映射成 data(null, { status })（读 init.status）。
 *  路由测试的 vi.resetModules() 会让命令层与 mock 出来的 marketplace
 *  各持一份 additional-bonus 模块实例，instanceof 失效、裸错误穿透
 *  命令层（写法同 isNothingToPayError 的 name 兜底）：按 name 给出同一
 *  状态；单模块环境下（生产、真路由测试）走不到这条兜底。 */
function bonusErrorStatus(error: unknown): number | undefined {
  const status = (error as { init?: ResponseInit } | null)?.init?.status;
  if (status !== undefined) {
    return status;
  }
  if (isAdditionalBonusInputError(error)) {
    return 400;
  }
  if (
    error instanceof Error &&
    error.name === "AdditionalBonusWorkerNotFoundError"
  ) {
    return 404;
  }
  return undefined;
}

/** bonus fetcher 数据的收窄（写法同 payoutErrorCode，#226）：data(null,
 *  { status: 400 })——intent 不是恰好一个 grantBonus，或发放分支的金额 /
 *  原因两侧校验不一致——序列化成 null，按 invalidIntent 提示；undefined
 *  是还没提交过。 */
type BonusResult =
  | { kind: "granted" }
  | { kind: "error"; error: BonusActionError }
  | { kind: "invalidIntent" };

function bonusResultOf(actionData: unknown): BonusResult | undefined {
  if (actionData === null) {
    return { kind: "invalidIntent" };
  }
  if (typeof actionData !== "object") {
    return undefined;
  }
  if (!("intent" in actionData) || actionData.intent !== "grantBonus") {
    return undefined;
  }
  if ("granted" in actionData && actionData.granted === true) {
    return { kind: "granted" };
  }
  if ("error" in actionData && isBonusActionError(actionData.error)) {
    return { kind: "error", error: actionData.error };
  }
  return undefined;
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: t(loaderData.lang, "operator.payouts.metaTitle") }];
}

/** t() 不支持插值，计数 / 上限占位符自己替换（split / join，写法同
 *  operator.payouts.$payoutId.tsx 的 replaceCountPlaceholders）：原因框的
 *  字数计数与超长提示共用。{count} 不出现的文案照常传值即可。 */
function replaceCountPlaceholders(text: string, count: number): string {
  return text
    .split("{count}")
    .join(String(count))
    .split("{max}")
    .join(String(MAX_ADDITIONAL_BONUS_REASON_LENGTH));
}

/** 发放 Additional Bonus 表单（#1020 拆 3/3，#1223）：独立的 useFetcher，
 *  不与打款 fetcher 共用（两边都 POST 本路由，data 形状不同）。校验都在
 *  action，组件只按错误码就近显示；invalidIntent / duplicate 是表单级
 *  提示。发放走平台自有资金，与打款批次互不影响（ADR 0004 边界 2）。
 *  幂等键（#1282）：loader 每次渲染发一个 nonce，作为隐藏字段随表单
 *  提交；key={nonce} 挂在下面的 GrantBonusFields 上，发放成功（loader
 *  重跑、换新 nonce）后整个表单重建——三个输入框清空、换上新键，再点
 *  一次不会多发一笔。useFetcher 留在带 key 的元素外面，成功提示不跟着
 *  表单一起被重置。 */
function GrantBonusForm({
  lang,
  nonce,
  prefill,
}: {
  lang: "en" | "zh-CN";
  nonce: string;
  prefill: { workerId: string; reason: string };
}) {
  const fetcher = useFetcher<typeof action>();
  const result = bonusResultOf(fetcher.data);
  const errorCode = result?.kind === "error" ? result.error : undefined;

  return (
    <section id="grant-bonus" className="flex flex-col gap-3">
      <h2 className="text-base font-semibold">
        {t(lang, "operator.payouts.bonus.title")}
      </h2>
      <p className="text-sm text-muted-foreground">
        {t(lang, "operator.payouts.bonus.description")}
      </p>
      {result?.kind === "granted" ? (
        <Alert tone="success">
          {t(lang, "operator.payouts.bonus.success")}
        </Alert>
      ) : null}
      {result?.kind === "invalidIntent" || errorCode === "duplicate" ? (
        <Alert tone="destructive">
          {t(
            lang,
            errorCode === "duplicate"
              ? "operator.payouts.bonus.error.duplicate"
              : "operator.payouts.bonus.error.invalidIntent",
          )}
        </Alert>
      ) : null}
      {/* key={nonce} 挂在表单本体上（POUT-022 拆出的子组件）：发放成功
          （loader 重跑、换新 nonce）后整个表单连受控 state 一起重建；
          useFetcher 留在上面，成功提示不跟着被重置。 */}
      <GrantBonusFields
        key={nonce}
        lang={lang}
        nonce={nonce}
        prefill={prefill}
        fetcher={fetcher}
        errorCode={errorCode}
      />
    </section>
  );
}

/** 发放表单本体：原因是受控输入（POUT-022），去掉原生 maxLength——原生
 *  截断会把粘贴的后半段悄悄丢掉。计数与超限判断都按 trim 后的长度，与
 *  服务端 parseFreeText 的 tooLong 同一口径。放在带 key 的子组件里：
 *  nonce 换新时组件重建，reason state 随表单一起清空。 */
function GrantBonusFields({
  lang,
  nonce,
  prefill,
  fetcher,
  errorCode,
}: {
  lang: "en" | "zh-CN";
  nonce: string;
  prefill: { workerId: string; reason: string };
  fetcher: ReturnType<typeof useFetcher<typeof action>>;
  errorCode: BonusActionError | undefined;
}) {
  const submitting = fetcher.state !== "idle";
  const [reason, setReason] = useState(prefill.reason);
  const trimmedLength = reason.trim().length;
  const reasonTooLong = trimmedLength > MAX_ADDITIONAL_BONUS_REASON_LENGTH;
  const workerIdError =
    errorCode === "workerNotFound"
      ? t(lang, "operator.payouts.bonus.error.workerNotFound")
      : undefined;
  const amountError =
    errorCode === "amount"
      ? t(lang, "operator.payouts.bonus.error.amount")
      : undefined;
  let reasonError: string | undefined;
  if (reasonTooLong) {
    reasonError = replaceCountPlaceholders(
      t(lang, "operator.payouts.bonus.reasonTooLongHint"),
      trimmedLength,
    );
  } else if (errorCode === "reason") {
    reasonError = t(lang, "operator.payouts.bonus.error.reason");
  } else if (errorCode === "reasonTooLong") {
    reasonError = replaceCountPlaceholders(
      t(lang, "operator.payouts.bonus.error.reasonTooLong"),
      trimmedLength,
    );
  }

  return (
    <fetcher.Form
      method="post"
      action="."
      className="flex max-w-md flex-col gap-3"
      onSubmit={(event) => {
        // 超限时硬拦提交（disabled 挡不住在 workerId 框里按 Enter）：
        // 不发请求；服务端的 reasonTooLong 400 是最后一道底线。
        if (reasonTooLong) {
          event.preventDefault();
        }
      }}
    >
      <input type="hidden" name="intent" value="grantBonus" />
      {/* 幂等键（#1282）：键只在 loader 生成，不回填 400 时用户提交的
          不可信原值——非法键回填后每次提交都会 400。 */}
      <input type="hidden" name="idempotencyKey" value={nonce} />
      <Field
        label={t(lang, "operator.payouts.bonus.workerId")}
        help={t(lang, "operator.payouts.bonus.workerIdHelp")}
        error={workerIdError}
        disabled={submitting}
      >
        {(control) => (
          <Input
            {...control}
            name="workerId"
            autoComplete="off"
            required
            // 名单页链接带来的预填（#2872）：不合法参数 loader 已清洗成
            // 空串；只作初值，提交仍走 action 的全部校验。
            defaultValue={prefill.workerId}
          />
        )}
      </Field>
      <Field
        label={t(lang, "operator.payouts.bonus.amount")}
        help={t(lang, "operator.payouts.bonus.amountHelp")}
        error={amountError}
        disabled={submitting}
      >
        {(control) => (
          <MoneyInput {...control} name="amount" autoComplete="off" required />
        )}
      </Field>
      <Field
        label={t(lang, "operator.payouts.bonus.reason")}
        help={replaceCountPlaceholders(
          t(lang, "operator.payouts.bonus.reasonCount"),
          trimmedLength,
        )}
        error={reasonError}
        disabled={submitting}
      >
        {(control) => (
          <Textarea
            {...control}
            name="reason"
            required
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        )}
      </Field>
      <Button
        type="submit"
        loading={submitting}
        loadingLabel={t(lang, "operator.payouts.bonus.submitting")}
        disabled={reasonTooLong}
      >
        {t(lang, "operator.payouts.bonus.submit")}
      </Button>
    </fetcher.Form>
  );
}

/** 历史行末尾的批次链接（#1310）：文案 P<批次序号>，点开批次明细页
 *（/operator/payouts/:payoutId）。行本身可点击——DataTable 的 onClick 和
 *  Enter 都会触发 onRowClick 打开抽屉——所以链接的点击与 Enter 不冒泡到
 *  行。 */
function BatchLink({ row }: { row: PayoutRow }) {
  return (
    <Link
      to={`/operator/payouts/${row.id}`}
      className="font-medium text-primary hover:underline"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        // 行的 onKeyDown 对 Enter 调 onRowClick 并 preventDefault：不拦的
        // 话，键盘激活链接会被父行截走——抽屉打开、链接不跳。
        if (event.key === "Enter") {
          event.stopPropagation();
        }
      }}
    >
      {`P${row.seq}`}
    </Link>
  );
}

/** 三项合计的固定顺序：已转账、待转账、转账失败（历史表格的三列与抽屉
 *  底部的三行都按它）。元素只能是 PayoutLineTotals 的键，写错过不了类型
 *  检查。 */
const PAYOUT_TOTAL_STATUSES = [
  "paid",
  "pending",
  "failed",
] as const satisfies readonly (keyof PayoutLineTotals)[];

/** 一项合计的金额：历史行的格与抽屉底部的行共用，两处必然是同一个数。
 *  旧批次没有批次行、没有转账状态（合计为 null），显示「—」——不把整笔
 *  猜成已转账或待转账（#1443 decided 评论）。 */
function PayoutTotalValue({
  status,
  totals,
  lang,
}: {
  status: (typeof PAYOUT_TOTAL_STATUSES)[number];
  totals: PayoutLineTotals | null;
  lang: Lang;
}) {
  return totals === null ? "—" : <Money cents={totals[status]} lang={lang} />;
}

/** 抽屉底部的三项合计（#1443 方案 B）：「实付合计」只算登记为已转账的
 *  行，转账失败的金额另列，待转账的行也单独显示。导出只为渲染测试：
 *  项目没装 jsdom，抽屉要选中行才渲染。 */
export function PayoutTotals({
  totals,
  lang,
}: {
  totals: PayoutLineTotals | null;
  lang: Lang;
}) {
  return (
    <div className="flex flex-col gap-1 border-t border-border pt-3 text-sm font-semibold">
      {PAYOUT_TOTAL_STATUSES.map((status) => (
        <p key={status} className="flex items-center justify-between">
          <span>{t(lang, PAYOUT_TOTAL_LABELS[status])}</span>
          <span className="tabular-nums">
            <PayoutTotalValue status={status} totals={totals} lang={lang} />
          </span>
        </p>
      ))}
    </div>
  );
}

/** 抽屉底部三行的标签：已转账沿用「实付合计 / Total paid」（#376），另
 *  两项是新增的「…合计」。 */
const PAYOUT_TOTAL_LABELS = {
  paid: "operator.payouts.drawer.total",
  pending: "operator.payouts.drawer.totalPending",
  failed: "operator.payouts.drawer.totalFailed",
} as const satisfies Record<(typeof PAYOUT_TOTAL_STATUSES)[number], MessageKey>;

/** 抽屉里的按 Worker 明细表（#376 decided 评论）：实付是 line.amount（已
 *  扣 Recovery），扣回没有时显示「—」；底部是三项合计，与历史行的三列
 *  同一个 totals。状态来自批次行（#1307）：旧批次没有批次行，显示「—」。
 *  导出只为渲染测试：项目没装 jsdom，抽屉要选中行才渲染（PayoutTotals
 *  同款理由）。 */
export function PayoutDrawerLines({
  lines,
  totals,
  lang,
}: {
  lines: PayoutRowLine[];
  totals: PayoutLineTotals | null;
  lang: Lang;
}) {
  // 列头同样不折行：zh-CN 的「扣回」只有两个字，列宽挤到最小时会被拆成上下
  // 两行（#2304 代理验收）。
  // 1280 宽下抽屉（w-96）放不下四列：单元格一律不折行，溢出交给 DataTable
  // 自己的 overflow-auto 容器在抽屉内横滚（#2258 问题 3 选 A）。只包内容
  // 的 span，不给 td 加类——DataTable 的 td 全站共用。
  const columns: DataTableColumn<PayoutRowLine>[] = [
    {
      key: "workerName",
      header: (
        <span className="whitespace-nowrap">
          {t(lang, "operator.payouts.drawer.column.worker")}
        </span>
      ),
      render: (line) => (
        <span className="whitespace-nowrap">{line.workerName}</span>
      ),
    },
    {
      key: "amount",
      header: (
        <span className="whitespace-nowrap">
          {t(lang, "operator.payouts.drawer.column.paid")}
        </span>
      ),
      align: "right",
      render: (line) => (
        <span className="whitespace-nowrap">
          <Money cents={line.amount} lang={lang} />
        </span>
      ),
    },
    {
      key: "recovered",
      header: (
        <span className="whitespace-nowrap">
          {t(lang, "operator.payouts.drawer.column.recovered")}
        </span>
      ),
      align: "right",
      render: (line) => (
        <span className="whitespace-nowrap">
          {line.recovered === null ? "—" : <Money cents={line.recovered} lang={lang} />}
        </span>
      ),
    },
    {
      key: "status",
      header: (
        <span className="whitespace-nowrap">
          {t(lang, "operator.payouts.lineStatus.header")}
        </span>
      ),
      render: (line) => (
        <span className="whitespace-nowrap">
          {line.status === undefined
            ? "—"
            : t(lang, `operator.payouts.lineStatus.${line.status}`)}
        </span>
      ),
    },
  ];
  return (
    <div className="flex flex-col gap-3">
      <DataTable
        columns={columns}
        rows={lines}
        getRowKey={(line) => line.workerId}
        empty={null}
      />
      <PayoutTotals totals={totals} lang={lang} />
    </div>
  );
}

/** 确认弹窗里的按 Worker 明细表（#3329）：财务执行打款前能看到这一批
 *  打给哪些工人——显示名、笔数（本批将覆盖的 PAYABLE 入账条数）、实付
 *  金额。底部合计与四行汇总、确认按钮同源（同一份 previewPayout）：合计
 *  金额 = payoutTotal，合计笔数 = 各行之和。表格包在 max-h-80 的滚动容器
 *  里，人多时不撑破弹窗。导出只为渲染测试（项目没装 jsdom，弹窗要点开
 *  按钮才渲染，PayoutDrawerLines 同款理由）。 */
export function PayoutConfirmLines({
  lines,
  payoutTotal,
  lang,
}: {
  lines: PayoutConfirmLine[];
  payoutTotal: Cents;
  lang: Lang;
}) {
  // 列头与单元格同样不折行（PayoutDrawerLines 同款）。
  const columns: DataTableColumn<PayoutConfirmLine>[] = [
    {
      key: "workerName",
      header: (
        <span className="whitespace-nowrap">
          {t(lang, "operator.payouts.confirm.column.worker")}
        </span>
      ),
      // 显示名可能很长（POUT-042）：单行截断，窄屏（手机确认弹窗）Amount
      // 列不再被挤出可视区；完整名字放截断层的 title 悬停可看。单行由
      // 截断层保证（truncate 含 nowrap），单元格不再自带 nowrap。
      truncate: true,
      maxWidthClass: "max-w-[7rem]",
      title: (line) => line.workerName,
      render: (line) => line.workerName,
    },
    {
      key: "entryCount",
      header: (
        <span className="whitespace-nowrap">
          {t(lang, "operator.payouts.confirm.column.entries")}
        </span>
      ),
      align: "right",
      render: (line) => (
        <span className="whitespace-nowrap">{line.entryCount}</span>
      ),
    },
    {
      key: "amount",
      header: (
        <span className="whitespace-nowrap">
          {t(lang, "operator.payouts.confirm.column.amount")}
        </span>
      ),
      align: "right",
      render: (line) => (
        <span className="whitespace-nowrap">
          <Money cents={line.amount} lang={lang} />
        </span>
      ),
    },
  ];
  const totalEntries = lines.reduce((sum, line) => sum + line.entryCount, 0);
  return (
    <div className="flex flex-col gap-3">
      <div className="max-h-80 overflow-auto">
        <DataTable
          columns={columns}
          rows={lines}
          getRowKey={(line) => line.workerId}
          empty={null}
        />
      </div>
      {/* 合计行放滚动容器外：人多要滚动时合计也一直可见。 */}
      <p className="flex items-center justify-between border-t border-border pt-3 text-sm font-semibold">
        <span>{t(lang, "operator.payouts.confirm.linesTotal")}</span>
        <span className="flex items-center gap-4">
          <span className="tabular-nums">{totalEntries}</span>
          <span className="tabular-nums">
            <Money cents={payoutTotal} lang={lang} />
          </span>
        </span>
      </p>
    </div>
  );
}

export default function OperatorPayoutsPage() {
  const {
    lang,
    total,
    recoveredTotal,
    payoutTotal,
    workerCount,
    previewFingerprint,
    previewLines,
    missingBankAccount,
    lastPayoutAt,
    rows,
    bonusNonce,
    bonusPrefill,
  } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  // 历史行点开后抽屉里展示的那一批（#376）；null 关抽屉。
  const [selected, setSelected] = useState<PayoutRow | null>(null);
  // 提交中（含 revalidate）：按钮 loading 禁用，弹窗里的确认也关掉了，
  // 防重复提交靠这一处状态，不在弹窗里另做。
  const submitting = fetcher.state !== "idle";
  // 双击「确认打款」防重（POUT-011）：fetcher 的状态更新包在
  // startTransition 里，双击的第二次 click 可能赶在弹窗关闭的重渲染之前
  // 进来，只靠 submitting 禁用挡不住。ref 在 onConfirm 里同步置位，已
  // 提交就直接 return；fetcher 回到 idle（成功或 409 / 400）后复位，
  // 下次打开弹窗还能确认。浏览器端状态，不违反多实例约定；服务端 409
  // 兜底保留。
  const confirmedRef = useRef(false);
  useEffect(() => {
    if (fetcher.state === "idle") {
      confirmedRef.current = false;
    }
  }, [fetcher.state]);

  // action 成功与 400（PERM-047，界面上不提示）都返回 data(null)，只有
  // 失败带错误码。
  const errorCode = payoutErrorCode(fetcher.data);

  const columns: DataTableColumn<PayoutRow>[] = [
    {
      key: "at",
      header: t(lang, "operator.payouts.column.time"),
      render: (row) => <span className="whitespace-nowrap">{row.at}</span>,
    },
    {
      key: "operatorName",
      header: t(lang, "operator.payouts.column.runBy"),
      render: (row) => row.operatorName,
    },
    {
      key: "workerCount",
      header: t(lang, "operator.payouts.column.workers"),
      align: "right",
      render: (row) => row.workerCount,
    },
    // 三项合计（#1443 方案 B）：原来的「总金额」一列拆成已转账、待转账、
    // 转账失败三列，表头沿用行状态的文案，和抽屉里逐行的状态对应。
    ...PAYOUT_TOTAL_STATUSES.map((status) => ({
      key: status,
      header: t(lang, `operator.payouts.lineStatus.${status}`),
      align: "right" as const,
      render: (row: PayoutRow) => (
        <PayoutTotalValue status={status} totals={row.totals} lang={lang} />
      ),
    })),
    {
      key: "batch",
      header: t(lang, "operator.payouts.column.batch"),
      render: (row) => <BatchLink row={row} />,
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.payouts.title")}
        description={t(lang, "operator.payouts.description")}
        actions={
          // 生产环境也渲染（#1309，ADR 0015）：Run payout 只建「待转账」
          // 批次，不调支付网关。
          <div className="flex items-center gap-3">
            {workerCount === 0 ? (
              <p className="text-sm text-muted-foreground">
                {t(lang, "operator.payouts.nothingToPay")}
              </p>
            ) : null}
            {/* Bonus 候选名单入口（#2871，UAT 第四轮 Q5）：财务 Operator
                的只读名单页；每行的发放链接与打款预填归 #2872。 */}
            <Button
              as="link"
              to="/operator/bonus-candidates"
              variant="secondary"
            >
              {t(lang, "operator.bonusCandidates.link")}
            </Button>
            <Button
              type="button"
              onClick={() => setConfirmOpen(true)}
              disabled={workerCount === 0}
              loading={submitting}
              loadingLabel={t(lang, "operator.payouts.runLoading")}
            >
              {t(lang, "operator.payouts.run")}
            </Button>
          </div>
        }
      />
      {errorCode ? (
        <Alert tone="destructive">
          {t(lang, `operator.payouts.error.${errorCode}`)}
        </Alert>
      ) : null}
      {/* 涉及资金的确认（MASTER.md 第 7 节）：正文写明 Worker 数与实付
          总额，确认按钮也是实付——与批次合计同源（previewPayout，#375
          人工决定 2）。扣回为 0 时不显示扣回行（#3743，推翻 #2812 的固定
          四行）：-NZ$0.00 看起来像扣了钱；大于 0 时三行照常显示。 */}
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t(lang, "operator.payouts.confirm.title")}
        confirmLabel={`${t(lang, "operator.payouts.confirm.buttonPrefix")}${formatNzd(payoutTotal, lang)}`}
        cancelLabel={t(lang, "common.ui.cancel")}
        onConfirm={() => {
          // 双击防重（POUT-011）：同一次提交里第二次确认直接忽略，见上面
          // confirmedRef。
          if (confirmedRef.current) {
            return;
          }
          confirmedRef.current = true;
          // 执行打款要显式 intent=runPayout（PERM-047）：action 只认这个
          // 意图，空 POST 一律 400 不生成批次。提交带回 loader 下发的预览
          // 指纹（#3532）：预览后账本变了 action 返回 409 payoutChanged，
          // shouldRevalidate 重跑 loader，统计卡与预览按最新数据刷新。
          // action 仍要显式给 "."（提交到本路由）：不传时
          // getFormSubmissionInfo 解析不出 action，POST 根本发不出去
          //（requester.jobs.$jobId.tsx 同款注释）。提交成功后 fetcher
          // 自动 revalidate loader，统计卡与历史表格随之刷新。
          fetcher.submit(
            { intent: "runPayout", expectedFingerprint: previewFingerprint },
            { method: "post", action: "." },
          );
        }}
      >
        <p>
          {t(lang, "operator.payouts.confirm.workers")}
          <span className="font-semibold text-foreground">{workerCount}</span>
        </p>
        <p>
          {t(lang, "operator.payouts.confirm.payableTotal")}
          <span className="font-semibold text-foreground">
            {formatNzd(total, lang)}
          </span>
        </p>
        {recoveredTotal > 0 ? (
          <p>
            {t(lang, "operator.payouts.confirm.recoveredTotal")}
            <span className="font-semibold text-foreground">
              -{formatNzd(recoveredTotal, lang)}
            </span>
          </p>
        ) : null}
        <p>
          {t(lang, "operator.payouts.confirm.payPrefix")}
          <span className="font-semibold text-foreground">
            {formatNzd(payoutTotal, lang)}
          </span>
        </p>
        {/* 本批工人明细（#3329，POUT-037）：执行打款前财务能看到打给哪些
            工人；合计与上面的汇总、确认按钮同源。 */}
        <PayoutConfirmLines
          lines={previewLines}
          payoutTotal={payoutTotal}
          lang={lang}
        />
      </ConfirmDialog>
      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard
          label={t(lang, "operator.payouts.stat.payableTotal")}
          value={<Money cents={total} lang={lang} />}
        />
        <StatCard
          label={t(lang, "operator.payouts.stat.workerCount")}
          value={workerCount}
        />
        <StatCard
          label={t(lang, "operator.payouts.stat.lastPayoutAt")}
          value={lastPayoutAt}
        />
      </div>
      {/* 缺银行账户的 Worker（ADR 0015）：有应付但不进本次批次，上面的
          统计卡与确认弹窗都不含他们。提醒财务去催 Worker 补填（Worker
          在「我的」页填写，#1306），不在页面上代填账号。没有这样的人就
          不渲染。 */}
      {missingBankAccount.length > 0 ? (
        <Alert tone="warning" title={t(lang, "operator.payouts.missingBankAccount.title")}>
          <ul className="list-disc pl-5">
            {missingBankAccount.map((worker) => (
              <li key={worker.workerId}>{worker.workerName}</li>
            ))}
          </ul>
          <p>{t(lang, "operator.payouts.missingBankAccount.description")}</p>
        </Alert>
      ) : null}
      {/* 发放 Additional Bonus（#1223）：财务手动单笔发放，与打款互不影响。 */}
      <GrantBonusForm lang={lang} nonce={bonusNonce} prefill={bonusPrefill} />
      <section className="flex flex-col gap-3">
        <h2 className="text-base font-semibold">
          {t(lang, "operator.payouts.history.title")}
        </h2>
        <DataTable
          columns={columns}
          rows={rows}
          getRowKey={(row) => row.id}
          onRowClick={setSelected}
          empty={
            <EmptyState
              icon={<Banknote size={24} />}
              title={t(lang, "operator.payouts.empty")}
              description={t(lang, "operator.payouts.emptyDescription")}
            />
          }
        />
      </section>
      {/* 历史行抽屉（#376）：按 Worker 显示实付与扣回；Esc 和关闭按钮
          都走 dialog 的 close 路径，焦点还回点开的行。 */}
      <Drawer
        open={selected !== null}
        title={t(lang, "operator.payouts.drawer.title")}
        onClose={() => setSelected(null)}
        closeLabel={t(lang, "common.ui.close")}
      >
        {selected ? (
          <PayoutDrawerLines
            lines={selected.lines}
            totals={selected.totals}
            lang={lang}
          />
        ) : null}
      </Drawer>
    </div>
  );
}
