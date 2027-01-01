// /operator/payouts/:payoutId（#1310，真实打款 6/10）：Payout 批次明细页，
// 供财务对照着逐笔手工转账；付款文件在子路由 /csv（上传网银做批量
// 付款）。表格按行号列出每行建批时的户名快照、完整账号、金额、
// Particulars / Code / Reference 与批次行状态（ADR 0015）。
// #1441 起逐行登记转账结果（#1312 拆 2/3）：待转账的行有两个表单——「已
// 转账」（银行流水号选填）、「转账失败」（原因必填）；已登记的行显示操作
// 人、时间与流水号或原因。#1442 起表格上方另有全批登记（#1312 拆 3/3）：
// 「全批已转账」「全批转账失败」只登记仍是待转账的行，已登记过的行跳过，
// 页面提示登记了几行、跳过了几行。权限判断在命令层
//（#1440），流水号与原因的校验在 core（控制字符、长度、非字符串），路由
// 只做跨站检查、批次 id 形状、表单字段的单值字符串形态与错误映射，
// 内容不重复校验。
// 完整银行账号只下发给财务：loader 经 loadFinancePayoutBatch
//（app/operator/payout-batch.server）先过财务门禁（ADR 0006），headers 让
// 页面与 .data 响应都不被缓存（同 photos.tsx）。
// 明细页只显示建批时的户名快照，不显示 Worker 名（显示名另见 #1396）。
// #1605 起账号格标出「银行 / 支行号不在登记范围内」：范围表（#1511）之前
// 存的历史账号不自动改、不删，标记由 loader 按批次行的账号快照当场算出
//（纯函数，不加查库），提醒打款前人工核对。只标在页面上，付款文件 CSV
// 的格式不变。
// #3281 起逐行与全批登记都经 runAudited 与审计写在同一个事务里（ADR
// 0027）：操作人是当前 Operator，范围是平台、理由写 null（#3269 decided），
// 整批按本次实际登记的行逐个 Worker 去重写、跳过的行不写。
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  data,
  Form,
  Link,
  useActionData,
  useLoaderData,
  useNavigation,
  type ShouldRevalidateFunctionArgs,
} from "react-router";
import type { Route } from "./+types/operator.payouts.$payoutId";

import { commandsFor } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import type { AuditEntry } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import { isPlausibleId } from "../core/ids";
import { getServerMarketplace } from "../core/marketplace.server";
import { getServerRepository } from "../db/repository.server";
import type { PayoutLineOutcome, PayoutLineStatus } from "../core/ports";
import {
  isPayoutLineAlreadySettledError,
  isPayoutLineNotFoundError,
  isPayoutResultInputError,
  MAX_BANK_REFERENCE_LENGTH,
  type PayoutBatchResultCounts,
} from "../core/payout-result";
import { readFormData } from "../form.server";
import { t, type Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import { singleString } from "../operator/category-form";
import { loadFinancePayoutBatch } from "../operator/payout-batch.server";
import { loadUserNames } from "../operator/user-names";
import { isRegisteredNzBankBranch } from "../worker/nz-bank-branches";
import {
  PAYOUT_CODE,
  PAYOUT_PARTICULARS,
  payoutReference,
} from "../operator/payout-file";
import { rejectCrossSitePost } from "../http.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { EmptyState } from "../ui/empty-state";
import { Field, Input } from "../ui/field";
import { AlertTriangle, Banknote } from "../ui/icons";
import { PageHeader } from "../ui/page-header";

/** 一行的转账结果登记（ADR 0015）：每行至多一条（payout_line_results 的
 *  payout_line_id 唯一），操作人与时间的展示串在服务端拼好。 */
type PayoutLineRecordView = {
  outcome: PayoutLineOutcome;
  /** 操作人显示名：displayName → 种子预置名 → id 本身（#1536，helper 同
   *  operator.payouts.tsx / operator.credentials.tsx）。 */
  operatorName: string;
  /** 登记时间（已格式化）。 */
  at: string;
  bankReference?: string;
  reason?: string;
};

/** loader 下发给组件的一行：金额、状态与登记信息的文案在服务端按语言拼好。 */
type PayoutBatchLineView = {
  id: string;
  lineNo: number;
  /** 建批时的收款户名快照。 */
  accountName: string;
  /** 建批时的完整账号快照。 */
  accountNumber: string;
  /** 账号快照的银行 / 支行号不在登记范围内（#1605）：页面上标出，提醒
   *  打款前人工核对。按快照当场算，不改账号、不查库。 */
  branchUnregistered: boolean;
  /** 带 NZ$ 前缀的展示串。 */
  amount: string;
  reference: string;
  status: PayoutLineStatus;
  statusLabel: string;
  /** 登记记录；待转账的行没有。 */
  record?: PayoutLineRecordView;
};

export async function loader({ request, params }: Route.LoaderArgs) {
  const { payout, lines } = await loadFinancePayoutBatch(
    request,
    params.payoutId,
  );
  const lang = await getLang(request);
  // loadFinancePayoutBatch 不返回会话用户：再取一次（同一个 cookie，财务
  // 门禁已经过了），登记记录走财务命令。查库次数固定，不逐行查。
  const user = await requireOperator(request, "finance");
  // 打开明细页是敏感读（#3106，ADR 0027）：页面上有完整银行账号，按批次
  // 里的 Worker 去重各记一条。查看类动作走 recordView（#3333）：反复
  // 刷新页面时同一运营对同一 Worker 10 分钟窗口内只记一条。门禁过了、
  // 查询之前写；写失败让请求失败，账号不下发。
  await getServerAuditLog().recordView(
    payoutAuditEntriesPerWorker(user.id, payout.id, lines, "bankAccount.view"),
  );
  const records = await commandsFor(
    user,
    getServerMarketplace(),
  ).listPayoutLineResults(payout.id);
  const recordByLineId = new Map(
    records.map((record) => [record.payoutLineId, record]),
  );
  // 操作人名字的取法（#1536 2/3，#1689 同口径）：displayName → 种子预置名
  // → id 本身；登记记录的操作人 id 去重后一次批量取回。
  const operatorNameOf = await loadUserNames(
    getServerRepository(),
    records.map((record) => record.operatorId),
    lang,
  );
  return {
    lang,
    id: payout.id,
    seq: payout.seq,
    at: formatDateTime(payout.at, lang),
    lines: [...lines]
      .sort((a, b) => a.lineNo - b.lineNo)
      .map((line): PayoutBatchLineView => {
        const record = recordByLineId.get(line.id);
        return {
          id: line.id,
          lineNo: line.lineNo,
          accountName: line.accountName,
          accountNumber: line.accountNumber,
          // 快照建批时抄的是 Worker 账户的规范化账号；形状不对或银行不在
          // 范围表里都算不在登记范围内（isRegisteredNzBankBranch 不抛错）。
          branchUnregistered: !isRegisteredNzBankBranch(line.accountNumber),
          amount: formatNzd(line.amount, lang),
          reference: payoutReference(payout.seq, line.lineNo),
          status: line.status,
          statusLabel: t(lang, `operator.payouts.lineStatus.${line.status}`),
          ...(record === undefined
            ? {}
            : {
                record: {
                  outcome: record.outcome,
                  operatorName: operatorNameOf(record.operatorId),
                  at: formatDateTime(record.at, lang),
                  ...(record.bankReference === undefined
                    ? {}
                    : { bankReference: record.bankReference }),
                  ...(record.reason === undefined
                    ? {}
                    : { reason: record.reason }),
                },
              }),
        };
      }),
    // 与 CSV 一致：合计只算批次行（旧批次没有批次行时为 0）。
    total: formatNzd(
      lines.reduce((sum, line) => sum + line.amount, 0),
      lang,
    ),
  };
}

/** action 返回的错误码，组件按它选固定文案
 *  （operator.payoutBatch.error.*）。不回显用户填的原文（ADR 0013）。 */
const RECORD_ERRORS = [
  "reasonRequired",
  "batchReasonRequired",
  "reasonTooLong",
  "invalidInput",
  "alreadyRecorded",
  "batchAlreadyRecorded",
] as const;

type RecordError = (typeof RECORD_ERRORS)[number];

/** action 的返回：登记被拒（error），或全批登记成功（batchResult：登记数与
 *  跳过数，#1442）。逐行登记成功返回 data(null)。全批一行都没登记、全部
 *  跳过也走 error（409 batchAlreadyRecorded，#3317）：并发落败不算成功。 */
type RecordActionResult =
  | { error: RecordError }
  | { batchResult: PayoutBatchResultCounts };

function isRecordError(value: unknown): value is RecordError {
  return (
    typeof value === "string" &&
    (RECORD_ERRORS as readonly string[]).includes(value)
  );
}

/** actionData 过了序列化，error 只能当 unknown 读：先确认是带已知错误码的
 *  对象，字典外的值（正常不会出现）回落到无提示，不让页面 500（同
 *  operator.payouts.tsx 的 #226）。 */
function recordErrorOf(actionData: unknown): RecordError | undefined {
  if (
    typeof actionData !== "object" ||
    actionData === null ||
    !("error" in actionData)
  ) {
    return undefined;
  }
  const error: unknown = actionData.error;
  return isRecordError(error) ? error : undefined;
}

function recordErrorMessage(lang: Lang, error: RecordError): string {
  switch (error) {
    case "reasonRequired":
      return t(lang, "operator.payoutBatch.error.reasonRequired");
    case "batchReasonRequired":
      return t(lang, "operator.payoutBatch.error.batchReasonRequired");
    case "reasonTooLong":
      return replaceCountPlaceholders(
        t(lang, "operator.payoutBatch.error.reasonTooLong"),
        MAX_REJECTION_REASON_LENGTH,
      );
    case "invalidInput":
      return t(lang, "operator.payoutBatch.error.invalidInput");
    case "alreadyRecorded":
      return t(lang, "operator.payoutBatch.error.alreadyRecorded");
    case "batchAlreadyRecorded":
      return t(lang, "operator.payoutBatch.error.batchAlreadyRecorded");
  }
}

/** actionData 过了序列化，batchResult 只能当 unknown 读：登记数与跳过数必须
 *  都是非负整数才用，其余（正常不会出现）回落到无提示，不让页面 500
 *  （同 recordErrorOf，#226）。 */
function batchResultOf(
  actionData: unknown,
): PayoutBatchResultCounts | undefined {
  if (
    typeof actionData !== "object" ||
    actionData === null ||
    !("batchResult" in actionData)
  ) {
    return undefined;
  }
  const raw: unknown = actionData.batchResult;
  if (
    typeof raw !== "object" ||
    raw === null ||
    !("recorded" in raw) ||
    !("skipped" in raw)
  ) {
    return undefined;
  }
  return isCount(raw.recorded) && isCount(raw.skipped)
    ? { recorded: raw.recorded, skipped: raw.skipped }
    : undefined;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** 全批登记的结果提示：t() 不支持插值，占位符自己替换（split / join，值里
 *  的 $ 等字符不会被当成替换模式，写法同 notifications-page.server）。 */
function batchResultMessage(
  lang: Lang,
  counts: PayoutBatchResultCounts,
): string {
  return t(lang, "operator.payoutBatch.record.batchResult")
    .split("{recorded}")
    .join(String(counts.recorded))
    .split("{skipped}")
    .join(String(counts.skipped));
}

/** t() 不支持插值，计数 / 上限占位符自己替换（split / join，写法同上面的
 *  batchResultMessage）：原因框的字数计数与超长提示共用。{count} 不出现的
 *  文案照常传值即可，不会被当成替换模式。 */
function replaceCountPlaceholders(text: string, count: number): string {
  return text
    .split("{count}")
    .join(String(count))
    .split("{max}")
    .join(String(MAX_REJECTION_REASON_LENGTH));
}

/** 原因超长（POUT-022）：按 trim 后的 JS 字符串长度判（UTF-16 码元，同
 *  core parseText 的 tooLong 规则），前端计数用同一口径，避免「500 字 +
 *  尾随空格」前端挡、服务端放。 */
function isOverlongReason(reason: string | undefined): boolean {
  return (
    typeof reason === "string" &&
    reason.trim().length > MAX_REJECTION_REASON_LENGTH
  );
}

/** 全批登记的两个 intent（#1442）。 */
const BATCH_INTENTS = ["batch-paid", "batch-failed"] as const;

type BatchIntent = (typeof BATCH_INTENTS)[number];

/** 组件也用它判断正在提交的是不是全批表单，所以导出。 */
export function batchIntentOf(value: unknown): BatchIntent | undefined {
  return typeof value === "string" &&
    (BATCH_INTENTS as readonly string[]).includes(value)
    ? (value as BatchIntent)
    : undefined;
}

/** core 拒绝登记时的结果（逐行与全批共用）：输入不合法 400（原因没填单独
 *  提示原因必填，逐行 / 全批各一句）、行或批次不存在 404（抛出）、这一行
 *  已登记过 409（全批登记走不到：被别处抢先登记的行算跳过）；其余原样抛出。 */
function recordRejection(
  error: unknown,
  batch: boolean,
  reason: string | undefined,
): { result: RecordActionResult; status: 400 | 409 } {
  if (isPayoutResultInputError(error)) {
    // 「转账失败」没填原因单独提示原因必填；其余（流水号或原因含控制
    // 字符 / 超长 / 非字符串、lineId 形状不对、已转账带了原因）都是输入不合法。
    const reasonMissing =
      error.code === "invalid_reason" && (reason ?? "").trim() === "";
    return reasonMissing
      ? {
          result: { error: batch ? "batchReasonRequired" : "reasonRequired" },
          status: 400,
        }
      : { result: { error: "invalidInput" }, status: 400 };
  }
  // 行不存在或不属于这个批次、批次不存在：404（不从错误类型上暴露别的批次的行）。
  if (isPayoutLineNotFoundError(error)) {
    throw data(null, { status: 404 });
  }
  // 这一行已经登记过（含两次提交的后到者）：账本与登记表都没动。
  if (isPayoutLineAlreadySettledError(error)) {
    return { result: { error: "alreadyRecorded" }, status: 409 };
  }
  throw error;
}

function rejectedData(rejection: {
  result: RecordActionResult;
  status: number;
}) {
  return data(rejection.result, { status: rejection.status });
}

/**
 * 审计条目（#3281，ADR 0027）：与登记写在 runAudited 的同一个事务里，
 * fn 抛错（命令被拒、写库失败）就一条不落。只放 ID（操作人、Worker、
 * 行 / 批次），金额、账号、流水号、失败原因不进审计；范围是平台、理由
 * 写 null（#3269 decided）。
 */
function payoutLineAuditEntry(
  operatorId: string,
  lineId: string,
  workerId: string,
): AuditEntry {
  return {
    actor: { kind: "user", userId: operatorId },
    action: "payoutLine.recordResult",
    subject: { type: "user", id: workerId },
    object: { type: "payoutLine", id: lineId },
    scopeOrganizationId: null,
    reason: null,
  };
}

/** 条目按 Worker 去重：一人一条，跳过的行不写；一行都没有就返回 []
 *  （runAudited / record / recordView 对空数组不写）。整批登记（#3281）
 *  传本次实际登记的行；敏感读（#3106，明细页 loader 与 CSV 路由共用，
 *  故导出）传批次全部行，action 分别是 payoutBatch.recordResult /
 *  bankAccount.view / payoutFile.export（loader 走 recordView 按 10 分钟
 *  窗口去重，#3333；CSV 导出保持 record 逐次记录）。只放 ID，范围平台、
 *  理由 null（#3269 decided）。 */
export function payoutAuditEntriesPerWorker(
  operatorId: string,
  payoutId: string,
  lines: ReadonlyArray<{ workerId: string }>,
  action: AuditEntry["action"],
): AuditEntry[] {
  return [...new Set(lines.map((line) => line.workerId))].map(
    (workerId) => ({
      actor: { kind: "user", userId: operatorId },
      action,
      subject: { type: "user", id: workerId },
      object: { type: "payout", id: payoutId },
      scopeOrganizationId: null,
      reason: null,
    }),
  );
}

/** 全批登记（#1442，ADR 0015）：只调一次 recordPayoutBatchResult——由它在
 *  一把锁里登记仍是「待转账」的行、跳过已登记过的行并返回登记数与跳过数，
 *  不在路由里逐行循环。登记与审计写在 runAudited 的同一个事务里（#3281，
 *  ADR 0027）：整批中途出错连审计一起回滚。全批 intent 不读 lineId，两个
 *  表单也互不放对方的字段：「全批已转账」只带流水号，「全批转账失败」只
 *  带原因。返回给客户端的 batchResult 只裁出计数——recordedLines 上的
 *  workerId 不出命令层、不进 actionData。 */
async function recordBatch(
  payoutId: string,
  user: Awaited<ReturnType<typeof requireOperator>>,
  intent: BatchIntent,
  form: FormData,
) {
  const paid = intent === "batch-paid";
  const bankReference = paid ? optionalField(form, "reference") : undefined;
  const reason = paid ? undefined : optionalField(form, "reason");
  if (bankReference === null || reason === null) {
    return data({ error: "invalidInput" } satisfies RecordActionResult, {
      status: 400,
    });
  }
  // 原因超长（POUT-022）在调命令前拒：回专用的字段错误码 reasonTooLong，
  // 不登记任何行（core 也会拒，但报的是泛化 invalidInput，页面分不清是
  // 哪个字段的问题）。全批已转账不带 reason（undefined），走不到这里。
  if (isOverlongReason(reason)) {
    return data({ error: "reasonTooLong" } satisfies RecordActionResult, {
      status: 400,
    });
  }
  try {
    const { recorded, skipped } = await getServerAuditLog().runAudited(
      (detailed) =>
        payoutAuditEntriesPerWorker(
          user.id,
          payoutId,
          detailed.recordedLines,
          "payoutBatch.recordResult",
        ),
      () =>
        commandsFor(user, getServerMarketplace()).recordPayoutBatchResult(
          payoutId,
          {
            outcome: paid ? "paid" : "failed",
            bankReference,
            reason,
          },
        ),
    );
    // 一行都没登记、全部跳过：整批已被他人登记（并发落败，CON-003）。
    // 回 200 + batchResult 会让运营以为登记成功，改 409 + 固定错误码
    // 让页面提示「已被他人登记」；没有实际登记的行，审计本来就一条
    // 不写（recordedLines 为空）。部分登记（recorded > 0）仍是 200 +
    // 计数，跳过的行按现状显示。
    if (recorded === 0 && skipped > 0) {
      return data(
        { error: "batchAlreadyRecorded" } satisfies RecordActionResult,
        { status: 409 },
      );
    }
    return data(
      { batchResult: { recorded, skipped } } satisfies RecordActionResult,
    );
  } catch (error) {
    return rejectedData(recordRejection(error, true, reason));
  }
}

/** 表单里选填的单行字段：没带是 undefined（core 当没填）；带了就必须恰好
 *  一个字符串值，File 或重复键是 null，由 action 判 400——不能当成没填。 */
function optionalField(
  form: FormData,
  name: string,
): string | undefined | null {
  return form.has(name) ? singleString(form, name) : undefined;
}

export async function action({ request, params }: Route.ActionArgs) {
  // 检查顺序固定：跨站 → 权限 → 批次 id → 表单 → core，任何拒绝都发生在
  // 写库之前。403 / 404 要 throw 交给 root ErrorBoundary：return 裸 Response
  // 会变成 actionData，组件里取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireOperator(request, "finance");
  // 传给命令层的批次 id 必须是形状合法的字符串：core 只在 payoutId 不是
  // undefined 时核对「行属于这个批次」，缺失时不能让它透传（#1440 验收提醒）。
  const payoutId = params.payoutId;
  if (typeof payoutId !== "string" || !isPlausibleId(payoutId)) {
    throw data(null, { status: 404 });
  }
  const form = await readFormData(request);
  // intent 严格取值：恰好一个值且完全相等，空串、大小写变体、重复键、File
  // 一律 400。
  const intents = form.getAll("intent");
  const rawIntent = intents.length === 1 ? intents[0] : undefined;
  const batchIntent = batchIntentOf(rawIntent);
  if (batchIntent !== undefined) {
    return recordBatch(payoutId, user, batchIntent, form);
  }
  let outcome: PayoutLineOutcome;
  if (rawIntent === "line-paid") {
    outcome = "paid";
  } else if (rawIntent === "line-failed") {
    outcome = "failed";
  } else {
    return data({ error: "invalidInput" } satisfies RecordActionResult, {
      status: 400,
    });
  }
  // 表单里没带的字段是 undefined（core 只把它当没填）。带了但不是恰好一个
  // 字符串值（File、重复键）的不能也当成没填：流水号传 File 会登记成不带
  // 流水号的已转账，所以一律 400。没带 lineId 同样交 core 判 invalid_line。
  const lineId = optionalField(form, "lineId");
  const bankReference = optionalField(form, "reference");
  const reason = optionalField(form, "reason");
  if (lineId === null || bankReference === null || reason === null) {
    return data({ error: "invalidInput" } satisfies RecordActionResult, {
      status: 400,
    });
  }
  // 原因超长（POUT-022）同全批：调命令前回 400 reasonTooLong，一行都
  // 不登记；其余非法输入仍走命令层校验后的 invalidInput。
  if (isOverlongReason(reason)) {
    return data({ error: "reasonTooLong" } satisfies RecordActionResult, {
      status: 400,
    });
  }
  try {
    // 登记与审计写在 runAudited 的同一个事务里（#3281，ADR 0027）：core
    // 拒绝（行不存在、已登记过、输入不合法）fn 抛错，审计一条不落。条目
    // 回调拿返回值里该行的 workerId 当数据主体；lineId 缺失时 core 抛
    // invalid_line 走不到回调，这里兜底不写（不落没有行 id 的条目）。
    await getServerAuditLog().runAudited(
      (lineResult) =>
        lineId === undefined
          ? []
          : [payoutLineAuditEntry(user.id, lineId, lineResult.workerId)],
      () =>
        commandsFor(user, getServerMarketplace()).recordPayoutLineResult(
          payoutId,
          { lineId, outcome, bankReference, reason },
        ),
    );
  } catch (error) {
    return rejectedData(recordRejection(error, false, reason));
  }
  return data(null);
}

// action 返回 409（整批已被他人登记、这一行已登记过）时 React Router 默认
// 不重跑 loader：表格还停在「待转账」，和提示「请查看各行最新状态」对不上。
// 409 时强制重读（写法同 worker.assignments.$assignmentId.tsx），actionData
// 保留、提示照常显示；400 不重读——表单留在原地显示字段错误（#3317）。
export function shouldRevalidate({
  actionStatus,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (actionStatus === 409) {
    return true;
  }
  return defaultShouldRevalidate;
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 / 404 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "operator.payoutBatch.metaTitle") },
  ];
}

// 页面下发完整银行账号：页面与 .data 响应都不被缓存。loader 自己抛的
// 403 / 404 不带账号，而且路由的 headers 只对成功响应生效，不用管。
export function headers() {
  return { "Cache-Control": "private, no-store" };
}

/** 一个登记表单（逐行与全批共用同一副骨架）：hidden intent（逐行的再加
 *  这一行的 lineId）、一个单行输入框和紧挨着的提交按钮。两个表单互不
 *  放对方的字段——「已转账」只收流水号，「转账失败」只收原因（已转账带
 *  原因 core 判 400）。 */
function RecordForm({
  lang,
  intent,
  lineId,
  field,
  button,
  busy,
  disabled,
  stacked = false,
}: {
  lang: Lang;
  intent: "line-paid" | "line-failed" | BatchIntent;
  /** 逐行登记的表单带这一行的 lineId；全批登记的不带（全批 intent 不读行）。 */
  lineId?: string;
  /** 输入框的字段名与标签。流水号带原生 maxLength=50（与 core 上限一致，
   *  粘贴截断对对账用的短流水号无害）；原因不带——原生 maxLength 会在
   *  粘贴 501 字时静默剪成 500 字再照常发放（POUT-022），改成受控输入 +
   *  字数计数 + 超限挡提交，上限常量在组件内取 core 的。 */
  field:
    | { name: "reference"; label: string; maxLength: number }
    | { name: "reason"; label: string };
  button: { label: string; variant: "primary" | "secondary" };
  /** 正在提交的是这个表单：按钮转圈。 */
  busy: boolean;
  /** 有登记表单在提交（含自己）：按钮禁用，防重复提交。 */
  disabled: boolean;
  /** 1280px 下登记列放不下横排（#1607）：true 时输入框与按钮竖排、输入
   *  框占满列宽，提交前能看全自己填的内容；横排的 min-w-0 只在行内收缩
   *  时才有意义，竖排下不带。 */
  stacked?: boolean;
}) {
  const navigation = useNavigation();
  // 双击防重（POUT-011）：React Router 把导航状态更新包在 startTransition
  // 里，双击的第二次 submit 可能赶在按钮变 disabled 的重渲染之前进来，
  // disabled 挡不住。ref 在事件里同步置位，第二次 submit 直接
  // preventDefault；导航回到 idle（成功或失败）后复位。浏览器端状态，
  // 不违反多实例约定；服务端 409 兜底保留。
  const submittedRef = useRef(false);
  useEffect(() => {
    if (navigation.state === "idle") {
      submittedRef.current = false;
    }
  }, [navigation.state]);
  // 原因是受控输入（POUT-022）：计数与超限判断都按 trim 后的长度，与
  // 服务端 isOverlongReason、core 的 tooLong 规则同一口径。
  const [reason, setReason] = useState("");
  const trimmedLength = reason.trim().length;
  const reasonTooLong =
    field.name === "reason" &&
    trimmedLength > MAX_REJECTION_REASON_LENGTH;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    if (submittedRef.current || reasonTooLong) {
      event.preventDefault();
      return;
    }
    submittedRef.current = true;
  }

  return (
    <Form method="post" className="flex flex-col gap-1" onSubmit={handleSubmit}>
      <input type="hidden" name="intent" value={intent} />
      {lineId === undefined ? null : (
        <input type="hidden" name="lineId" value={lineId} />
      )}
      <Field
        label={field.label}
        help={
          field.name === "reason"
            ? replaceCountPlaceholders(
                t(lang, "operator.payoutBatch.record.reasonCount"),
                trimmedLength,
              )
            : undefined
        }
        error={
          reasonTooLong
            ? replaceCountPlaceholders(
                t(lang, "operator.payoutBatch.record.reasonTooLongHint"),
                trimmedLength,
              )
            : undefined
        }
      >
        {(control) => (
          <span className={stacked ? "flex flex-col gap-2" : "flex gap-2"}>
            <Input
              {...control}
              name={field.name}
              type="text"
              {...(field.name === "reason"
                ? {
                    value: reason,
                    onChange: (event) => setReason(event.target.value),
                  }
                : { maxLength: field.maxLength })}
              autoComplete="off"
              className={stacked ? "" : "min-w-0"}
            />
            <Button
              type="submit"
              variant={button.variant}
              className={stacked ? "self-start" : "shrink-0"}
              loading={busy}
              loadingLabel={t(lang, "operator.payoutBatch.record.saving")}
              disabled={disabled || reasonTooLong}
            >
              {button.label}
            </Button>
          </span>
        )}
      </Field>
    </Form>
  );
}

/** 待转账的行的两个登记表单（#1441）：提交中的那一行按钮转圈，有登记
 *  表单在提交时（含全批的）按钮都禁用。不设 min-w：1280px 下登记列只有
 *  约 219px（#1607），竖排后内容随列宽收缩，列的最小宽度由其他列决定。 */
function RecordForms({
  line,
  lang,
  submittingLineId,
  locked,
}: {
  line: PayoutBatchLineView;
  lang: Lang;
  /** 正在提交的行内表单带来的 lineId；没有行内表单在提交时是 null。 */
  submittingLineId: string | null;
  /** 有登记表单（行内或全批）正在提交。 */
  locked: boolean;
}) {
  const busy = submittingLineId === line.id;
  return (
    <div className="flex flex-col gap-3">
      <RecordForm
        lang={lang}
        intent="line-paid"
        lineId={line.id}
        stacked
        field={{
          name: "reference",
          label: t(lang, "operator.payoutBatch.record.referenceInput"),
          maxLength: MAX_BANK_REFERENCE_LENGTH,
        }}
        button={{ label: t(lang, "operator.payoutBatch.record.paid"), variant: "primary" }}
        busy={busy}
        disabled={locked}
      />
      <RecordForm
        lang={lang}
        intent="line-failed"
        lineId={line.id}
        stacked
        field={{
          name: "reason",
          label: t(lang, "operator.payoutBatch.record.reason"),
        }}
        button={{ label: t(lang, "operator.payoutBatch.record.failed"), variant: "secondary" }}
        busy={busy}
        disabled={locked}
      />
    </div>
  );
}

/** 全批登记（#1442，ADR 0015）：表格上方的卡片，两个表单——「全批已
 *  转账」只收流水号（每一行都记这一个），「全批转账失败」只收原因（一个
 *  原因）。只在还有待登记行（pending 且没有登记记录）时显示：整批都登记
 *  过后卡片没有可做的事，隐藏（REF-052）；并发登记被拒仍是 409（#3281），
 *  不靠卡片兜底。 */
function BatchRecordForms({
  lang,
  submittingIntent,
  locked,
}: {
  lang: Lang;
  /** 正在提交的全批 intent；没有全批表单在提交时是 undefined。 */
  submittingIntent: BatchIntent | undefined;
  /** 有登记表单（全批或行内）正在提交。 */
  locked: boolean;
}) {
  return (
    <Card>
      <CardTitle>{t(lang, "operator.payoutBatch.batch.title")}</CardTitle>
      <p className="mt-2 text-sm text-muted-foreground">
        {t(lang, "operator.payoutBatch.batch.description")}
      </p>
      <div className="mt-4 flex max-w-2xl flex-col gap-6">
        <RecordForm
          lang={lang}
          intent="batch-paid"
          field={{
            name: "reference",
            label: t(lang, "operator.payoutBatch.record.batchReferenceInput"),
            maxLength: MAX_BANK_REFERENCE_LENGTH,
          }}
          button={{ label: t(lang, "operator.payoutBatch.record.batchPaid"), variant: "primary" }}
          busy={submittingIntent === "batch-paid"}
          disabled={locked}
        />
        <RecordForm
          lang={lang}
          intent="batch-failed"
          field={{
            name: "reason",
            label: t(lang, "operator.payoutBatch.record.batchReason"),
          }}
          button={{ label: t(lang, "operator.payoutBatch.record.batchFailed"), variant: "secondary" }}
          busy={submittingIntent === "batch-failed"}
          disabled={locked}
        />
      </div>
    </Card>
  );
}

/** 已登记的行：操作人、时间，以及流水号（已转账）或原因（转账失败）。
 *  术语在上、说明在下单栏竖排（#1607）：1280px 下登记列只有约 195px，
 *  左右两栏时 nowrap 的术语（en 的 "Bank reference"）占掉大半列宽，说明
 *  被挤到约 30px、拆成每行三四个字符；竖排后说明占满列宽、按词折行。
 *  术语不 nowrap，不把列的最小宽度顶上去；break-words 兜住没有空格的
 *  操作人、时间与原因，不横向溢出格子。
 *  流水号是例外：#2258 问题 4 拍板选 A，整段 nowrap 不折行（#1607 当时
 *  给它 break-all 是为了不撑宽列，以 #2258 为准），列放不下时表格靠
 *  DataTable 的横向滚动容器滚出来看。 */
function LineRecord({
  record,
  lang,
}: {
  record: PayoutLineRecordView;
  lang: Lang;
}) {
  return (
    <dl className="flex flex-col text-sm">
      <dt className="text-muted-foreground [&:not(:first-child)]:mt-1.5">
        {t(lang, "operator.payoutBatch.record.operator")}
      </dt>
      <dd className="break-words">{record.operatorName}</dd>
      <dt className="text-muted-foreground [&:not(:first-child)]:mt-1.5">
        {t(lang, "operator.payoutBatch.record.at")}
      </dt>
      <dd className="break-words">{record.at}</dd>
      {record.bankReference !== undefined ? (
        <>
          <dt className="text-muted-foreground [&:not(:first-child)]:mt-1.5">
            {t(lang, "operator.payoutBatch.record.reference")}
          </dt>
          <dd className="whitespace-nowrap font-mono">{record.bankReference}</dd>
        </>
      ) : null}
      {record.reason !== undefined ? (
        <>
          <dt className="text-muted-foreground [&:not(:first-child)]:mt-1.5">
            {t(lang, "operator.payoutBatch.record.reason")}
          </dt>
          <dd className="break-words">{record.reason}</dd>
        </>
      ) : null}
    </dl>
  );
}

/** 登记列的单元格：已登记的行显示登记信息；待转账的行是两个登记表单。 */
function renderRecord(
  line: PayoutBatchLineView,
  lang: Lang,
  submittingLineId: string | null,
  locked: boolean,
) {
  if (line.record !== undefined) {
    return <LineRecord record={line.record} lang={lang} />;
  }
  if (line.status === "pending") {
    return (
      <RecordForms
        line={line}
        lang={lang}
        submittingLineId={submittingLineId}
        locked={locked}
      />
    );
  }
  return null;
}

export default function OperatorPayoutBatchPage() {
  const { lang, id, seq, at, lines, total } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const error = recordErrorOf(actionData);
  const message =
    error === undefined ? undefined : recordErrorMessage(lang, error);
  // 全批登记成功：登记数与跳过数的提示（登记被拒时 actionData 只有
  // error，没有 batchResult）。
  const counts = batchResultOf(actionData);
  // 有登记表单在提交时带得出是哪一个：全批的只带 intent（所以全批提交时
  // lineId 是 null，不能只看 lineId），行内的带 lineId。没有表单在提交、
  // 或值不是字符串时都是 null / undefined。
  const formData = useNavigation().formData;
  const submittingBatchIntent = batchIntentOf(formData?.get("intent"));
  const submittedLineId =
    submittingBatchIntent === undefined ? formData?.get("lineId") : null;
  const submittingLineId =
    typeof submittedLineId === "string" ? submittedLineId : null;
  // 有登记表单（全批或行内）在提交时，其余登记按钮都禁用，防重复提交。
  const locked = submittingLineId !== null || submittingBatchIntent !== undefined;
  // 全批登记卡片只对还有可登记的行显示（REF-052）：pending 且没有登记
  // 记录的行。paid / failed 的行都已登记，不进这个条件。
  const hasPendingLines = lines.some(
    (line) => line.status === "pending" && line.record === undefined,
  );

  const columns: DataTableColumn<PayoutBatchLineView>[] = [
    {
      key: "lineNo",
      header: t(lang, "operator.payoutBatch.column.lineNo"),
      render: (line) => line.lineNo,
    },
    {
      key: "accountName",
      header: t(lang, "operator.payoutBatch.column.accountName"),
      render: (line) => line.accountName,
    },
    {
      key: "accountNumber",
      // 账号逐位抄录或核对：等宽字体，避免 0 / O 一类误读。银行 / 支行号
      // 不在登记范围内的行（#1605）在账号下面另起一行标出提示：不塞进
      // 等宽字体的账号 span，账号本身保持一整串。
      header: t(lang, "operator.payoutBatch.column.accountNumber"),
      render: (line) => (
        <>
          <span className="whitespace-nowrap font-mono font-medium tabular-nums">
            {line.accountNumber}
          </span>
          {line.branchUnregistered ? (
            <div className="mt-1.5">
              {/* 文案比账号列宽，在格内折成多行：图标不参与收缩（否则 flex
                  先按不折行的宽度分配，会把它压成几像素宽的细条），并对齐
                  第一行文字，而不是浮在整段的垂直中点。 */}
              <span
                data-testid="branch-unregistered-badge"
                className="bg-warning-soft text-warning inline-flex items-start gap-1.5 rounded-full px-2.5 py-1 text-[13px] font-semibold"
              >
                <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                {t(lang, "operator.payoutBatch.line.branchUnregistered")}
              </span>
            </div>
          ) : null}
        </>
      ),
    },
    {
      key: "amount",
      header: t(lang, "operator.payoutBatch.column.amount"),
      align: "right",
      render: (line) => line.amount,
    },
    {
      key: "particulars",
      header: t(lang, "operator.payoutBatch.column.particulars"),
      render: () => PAYOUT_PARTICULARS,
    },
    {
      key: "code",
      header: t(lang, "operator.payoutBatch.column.code"),
      render: () => PAYOUT_CODE,
    },
    {
      key: "reference",
      header: t(lang, "operator.payoutBatch.column.reference"),
      render: (line) => (
        <span className="whitespace-nowrap">{line.reference}</span>
      ),
    },
    {
      key: "status",
      header: t(lang, "operator.payouts.lineStatus.header"),
      render: (line) => line.statusLabel,
    },
    {
      key: "record",
      header: t(lang, "operator.payoutBatch.column.record"),
      render: (line) => renderRecord(line, lang, submittingLineId, locked),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={`${t(lang, "operator.payoutBatch.title")} P${seq}`}
        description={t(lang, "operator.payoutBatch.description")}
        actions={
          <>
            {/* 没有批次行（#1307 之前的旧批次）就没有可下载的付款文件。 */}
            {lines.length > 0 ? (
              // 普通的整页请求：资源路由没有组件，走客户端路由拿不到文件。
              <Button
                as="link"
                to={`/operator/payouts/${id}/csv`}
                reloadDocument
                download
              >
                {t(lang, "operator.payoutBatch.downloadCsv")}
              </Button>
            ) : null}
            <Link
              to="/operator/payouts"
              className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
            >
              {t(lang, "operator.payouts.title")}
            </Link>
          </>
        }
      />
      {/* 登记被拒的固定文案（原因必填 / 输入不合法 / 已登记过），不回显
          用户填的原文（ADR 0013）。 */}
      {message !== undefined ? (
        <Alert tone="destructive">{message}</Alert>
      ) : null}
      {/* 全批登记的结果：登记了几行、跳过了几行（两个数之外没有别的
          内容）。 */}
      {counts === undefined ? null : (
        <Alert tone="success">{batchResultMessage(lang, counts)}</Alert>
      )}
      {/* 还有待登记行才显示全批登记卡片（REF-052）：整批都登记过后没有
          可做的事，隐藏卡片；没有批次行（#1307 之前的旧批次）同样隐藏。
          成功提示（上面 counts 的 Alert）在卡片外，整批登记成功后照常
          显示。并发提交整批被 409 拒（#3281）不靠这张卡片，行为不变。 */}
      {hasPendingLines ? (
        <BatchRecordForms
          lang={lang}
          submittingIntent={submittingBatchIntent}
          locked={locked}
        />
      ) : null}
      <Card>
        <CardHeader>
          <CardTitle>{t(lang, "operator.payoutBatch.lines.title")}</CardTitle>
          <span className="text-sm text-muted-foreground">{at}</span>
        </CardHeader>
        <div className="mt-3">
          <DataTable
            columns={columns}
            rows={lines}
            getRowKey={(line) => line.id}
            empty={
              <EmptyState
                icon={<Banknote size={24} />}
                title={t(lang, "operator.payoutBatch.empty.title")}
                description={t(lang, "operator.payoutBatch.empty.description")}
              />
            }
          />
          {lines.length > 0 ? (
            <p className="mt-3 flex items-center justify-between border-t border-border pt-3 text-sm font-semibold">
              <span>{t(lang, "operator.payoutBatch.total")}</span>
              <span className="tabular-nums">{total}</span>
            </p>
          ) : null}
        </div>
      </Card>
    </div>
  );
}
