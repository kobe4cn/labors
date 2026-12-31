// /operator/jobs/:jobId/refunds（#2094，#1995 拆 4/5）：财务 Operator 的
// 网关外退款登记页。网关外退款是财务在 Stripe 后台手工退的款（#2139 补充：
// 整单退款在账本里是两条分录——工单价格一条、平台服务费一条（#2967 起
// 收过支付手续费的再加一条支付手续费），要按分录
// 逐条退、一笔退款对应一条分录），退完把 Stripe 退款号登记回来，派发
// 对账才能把这条例入已退。列表来自 listRegistrableRefundEntries（有网关
// 记录的分录不出现，拆分路径的分录登满才消失），登记走
// registerExternalRefund（core 里查网关、锁，原路径写 gateway_refunds、
// 拆分路径按 PaymentIntent 逐笔写 gateway_refund_parts，外加审计）。
// #2309：拆分路径的分录在表格、表单摘要与确认框里显示已登记 / 剩余
// 金额，金额不符的提示按 entry.path 选口径。财务门禁（ADR 0006）：布局 loader 只
// 挡非 Operator，这里 loader / action 都自己 requireOperator(request,
// "finance")；普通运营访问 403。
// #2371：新增「失败的退款」区块（listVoidableGatewayRefunds 里最新状态
// failed / canceled 的退款）与作废 action（intent=void 分流，同
// operator.open-phases 的双表单分流写法）：满 24 小时（voidableAt）才能
// 作废，作废走 voidGatewayRefund（core 锁内校验并写 gateway_refund_voids
// 加审计），分录回到待登记、下一轮派发重新退款。
import { useEffect, useRef, useState } from "react";
import {
  data,
  Link,
  redirect,
  useActionData,
  useFetcher,
  useLoaderData,
} from "react-router";
import type { Route } from "./+types/operator.jobs.$jobId.refunds";

import { commandsFor } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import type { AuditSubject } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import {
  isGatewayRefundVoidError,
  isGuaranteeOfflineTransferError,
  voidableAt,
} from "../core/marketplace";
import { isRefundRegistrationError } from "../core/marketplace/refund-registration";
import { getServerDisputes, getServerMarketplace } from "../core/marketplace.server";
import type { Cents } from "../core/money";
import type { RefundEntrySource } from "../core/ports";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { parseStrictText } from "../form-text";
import { rejectCrossSitePost } from "../http.server";
import { t, type MessageKey } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { fillTemplate } from "../i18n/template";
import { singleString } from "../operator/category-form";
import { loadOperatorJobDetail } from "../operator/job-detail";
import { loadUserNames } from "../operator/user-names";
import { Alert } from "../ui/alert";
import { Banknote } from "../ui/icons";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { ConfirmDialog } from "../ui/dialog";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { EmptyState } from "../ui/empty-state";
import { Field, Input } from "../ui/field";
import { Money } from "../ui/money";
import { PageHeader } from "../ui/page-header";

export async function loader({ request, params }: Route.LoaderArgs) {
  const user = await requireOperator(request, "finance");
  const lang = await getLang(request);
  // Job 不存在时 404，口径照详情页（loadOperatorJobDetail，路由文件不直
  // 接 repo.getJob，#203 的 JOB_READ_EXEMPT 不用加）；标题顺路取自详情。
  const detail = await loadOperatorJobDetail(
    getServerRepository(),
    params.jobId,
    new Date(),
    // No-show 申诉裁定（#2735）：详情拼装需要它，本页只用标题（区块数据
    // 不下发）；有 No-show 单时最多多一次 disputes.get。
    getServerDisputes(),
  );
  if (detail === undefined) {
    throw data(null, { status: 404 });
  }
  const commands = commandsFor(user, getServerMarketplace());
  const entries = await commands.listRegistrableRefundEntries(params.jobId);
  // 失败的退款（#2371）：按 Job 一次查出未作废的网关退款（含 parts），
  // 只留最新状态 failed / canceled 的行。voidable 与可作废时刻由服务端
  // 按 voidableAt 算好下发，客户端不自己拿「当前时刻」判断。
  const now = new Date();
  // 本 Job 的 Guarantee 赔付分录（#3057）：失败退款行按它标来源，登记
  // 过线下转账的分录已不在 voidableRefunds 里（存储层排除）。
  const guaranteeEntryIds = new Set(
    (await getServerRepository().listLedgerEntriesForJob(params.jobId))
      .filter(
        (entry) =>
          entry.from === "GUARANTEE" &&
          entry.to.startsWith("REQUESTER:"),
      )
      .map((entry) => entry.id),
  );
  const voidableRefunds = await getServerRepository().listVoidableGatewayRefunds(
    params.jobId,
  );
  const failedRefunds = voidableRefunds
    .filter(
      (refund): refund is typeof refund & { status: "failed" | "canceled" } =>
        refund.status === "failed" || refund.status === "canceled",
    )
    .map((refund) => {
      const voidableFrom = voidableAt(refund.createdAt);
      return {
        ledgerEntryId: refund.ledgerEntryId,
        refundId: refund.refundId,
        amount: refund.amount,
        at: formatDateTime(refund.createdAt, lang),
        status: refund.status,
        voidable: now.getTime() >= voidableFrom.getTime(),
        voidableAt: voidableFrom.toISOString(),
        // 来源是不是 Guarantee 赔付（#3057）：判定口径与命令一致——分录
        // GUARANTEE 出账给 REQUESTER。分录按本 Job 一次查出（job-detail
        // 同款按单查询，查询次数不随数据量增长，#3573）。
        guarantee: guaranteeEntryIds.has(refund.ledgerEntryId),
      };
    });
  // 线下转账登记（#3057）：按 Job 一次查出，登记人批量取名（查询次数
  // 不随行数与人数增长），时间展示串服务端按语言拼好；bankReference /
  // note 原样下发展示（不在错误文案与日志里回显），不下发 operatorId。
  const offlineTransferRecords =
    await getServerRepository().listGuaranteeOfflineTransfers([params.jobId]);
  const offlineTransferNameOf = await loadUserNames(
    getServerRepository(),
    offlineTransferRecords.map((record) => record.operatorId),
    lang,
  );
  const offlineTransfers = offlineTransferRecords
    .slice()
    .sort((a, b) => a.at.getTime() - b.at.getTime())
    .map((record) => ({
      ledgerEntryId: record.ledgerEntryId,
      amount: record.amount,
      transferDate: record.transferDate,
      bankReference: record.bankReference,
      note: record.note,
      operatorName: offlineTransferNameOf(record.operatorId),
      at: formatDateTime(record.at, lang),
    }));
  return {
    lang,
    // 保存成功的提示靠 URL 参数（#1112 decided：不能用进程内 flash，
    // 多实例约束）。
    savedOfflineTransfer:
      new URL(request.url).searchParams.get("saved") === "offlineTransfer",
    jobId: params.jobId,
    jobTitle: detail.title,
    // 时间展示串在服务端按语言拼好；金额仍下发 cents，由组件的 Money
    // 统一加 NZ$ 前缀。#2196：分录摘要下发 source（Repository 按 from
    // 账户判定），页面据此显示本地化标签，不再下发 memo 原文——中文
    // 界面显示 "Refund Secured Amount" 就是漏翻译。
    entries: entries.map((entry) => ({
      id: entry.id,
      source: entry.source,
      amount: entry.amount,
      at: formatDateTime(entry.at, lang),
      path: entry.path,
      registeredAmount: entry.registeredAmount,
      remainingAmount: entry.remainingAmount,
    })),
    failedRefunds,
    offlineTransfers,
  };
}

/** action 返回的错误码：core 的 RefundRegistrationError 十一个 code，加
 *  路由层的 unconfirmed 门禁和 parseStrictText 的三个 reason 错误。组件
 *  按它映射提示文案（operator.refundRegistration.error.* / form.reason*）。 */
const REGISTRATION_FORM_ERRORS = [
  "unconfirmed",
  "invalidInput",
  "invalidRefundId",
  "invalidReason",
  "entryNotRegistrable",
  "refundNotFound",
  "refundNotSucceeded",
  "paymentNotOfJob",
  "amountMismatch",
  "duplicateRefundId",
  "alreadyRecorded",
  "gatewayUnavailable",
  "required",
  "invalidCharacters",
  "tooLong",
] as const;

export type RefundRegistrationFormError =
  (typeof REGISTRATION_FORM_ERRORS)[number];

type RefundRegistrationFormResult =
  | {
      error: RefundRegistrationFormError;
      field?: "refundId" | "reason";
    }
  | {
      /** 待确认结果（#2334，#2274）：原路径部分退款（退款金额小于分录）
       * 且未确认差额时 action 返回，页面据此出差额确认第二步，不是错误。 */
      pendingShortfall: true;
      refundAmount: number;
      shortfall: number;
    };

/** actionData 过了序列化，error / pendingShortfall 只能当字面量读：字典外
 *  的值（正常不会出现）回落到无提示，不让页面 500（同 operator.recoveries
 *  #226）。 */
function formResultOf(
  actionData: unknown,
): RefundRegistrationFormResult | undefined {
  if (typeof actionData !== "object" || actionData === null) {
    return undefined;
  }
  // 待确认结果：pendingShortfall 恰为 true 且两个金额是有限数才认，别的
  // 形状（正常不会出现）回落到无提示。
  if ("pendingShortfall" in actionData) {
    const raw = actionData as {
      pendingShortfall: unknown;
      refundAmount: unknown;
      shortfall: unknown;
    };
    if (
      raw.pendingShortfall === true &&
      typeof raw.refundAmount === "number" &&
      Number.isFinite(raw.refundAmount) &&
      typeof raw.shortfall === "number" &&
      Number.isFinite(raw.shortfall)
    ) {
      return {
        pendingShortfall: true,
        refundAmount: raw.refundAmount,
        shortfall: raw.shortfall,
      };
    }
    return undefined;
  }
  if (!("error" in actionData) || typeof actionData.error !== "string") {
    return undefined;
  }
  const raw = actionData as { error: string; field?: unknown };
  if (!(REGISTRATION_FORM_ERRORS as readonly string[]).includes(raw.error)) {
    return undefined;
  }
  const error = raw.error as RefundRegistrationFormError;
  const field =
    raw.field === "refundId" || raw.field === "reason" ? raw.field : undefined;
  return field === undefined ? { error } : { error, field };
}

/** 作废 action（#2371）返回的错误码：core 的 GatewayRefundVoidError 八个
 *  code，加路由层的 unconfirmed 门禁和 parseStrictText 的三个 reason 错误。
 *  与登记的 REGISTRATION_FORM_ERRORS 是两套（invalidInput、invalidReason
 *  只是同名，结果形状带 intent 区分，互不混用）。 */
const VOID_FORM_ERRORS = [
  "unconfirmed",
  "invalidInput",
  "invalidReason",
  "refundNotVoidable",
  "hasShortfall",
  "noRefundEvent",
  "refundNotFailed",
  "tooEarly",
  "alreadyVoided",
  "required",
  "invalidCharacters",
  "tooLong",
] as const;

export type VoidRefundFormError = (typeof VOID_FORM_ERRORS)[number];

export type VoidRefundFormResult = {
  intent: "void";
  error: VoidRefundFormError;
  field?: "reason";
};

/** 作废 actionData 过了序列化，error 只能当字面量读（同 formResultOf）。 */
function voidResultOf(actionData: unknown): VoidRefundFormResult | undefined {
  if (typeof actionData !== "object" || actionData === null) {
    return undefined;
  }
  const raw = actionData as { intent: unknown; error: unknown; field?: unknown };
  if (raw.intent !== "void" || typeof raw.error !== "string") {
    return undefined;
  }
  if (!(VOID_FORM_ERRORS as readonly string[]).includes(raw.error)) {
    return undefined;
  }
  const error = raw.error as VoidRefundFormError;
  return raw.field === "reason" ? { intent: "void", error, field: "reason" } : { intent: "void", error };
}

/** 作废的错误文案：switch 显式映射错误码到固定话术。core 的 invalidReason
 *  与路由层 parseStrictText 的三类原因错误都落在原因字段下，共用登记
 *  页的原因文案（同一种校验全仓只有一份文案）。 */
export function voidFormErrorMessage(
  lang: "en" | "zh-CN",
  error: VoidRefundFormError,
): string {
  switch (error) {
    case "unconfirmed":
      return t(lang, "operator.refundRegistration.voidError.unconfirmed");
    case "invalidInput":
      return t(lang, "operator.refundRegistration.voidError.invalidInput");
    case "refundNotVoidable":
      return t(lang, "operator.refundRegistration.voidError.refundNotVoidable");
    case "hasShortfall":
      return t(lang, "operator.refundRegistration.voidError.hasShortfall");
    case "noRefundEvent":
      return t(lang, "operator.refundRegistration.voidError.noRefundEvent");
    case "refundNotFailed":
      return t(lang, "operator.refundRegistration.voidError.refundNotFailed");
    case "tooEarly":
      return t(lang, "operator.refundRegistration.voidError.tooEarly");
    case "alreadyVoided":
      return t(lang, "operator.refundRegistration.voidError.alreadyVoided");
    case "invalidReason":
    case "required":
      return t(lang, "operator.refundRegistration.form.reasonRequired");
    case "invalidCharacters":
      return t(lang, "operator.refundRegistration.form.reasonInvalidCharacters");
    case "tooLong":
      return t(lang, "operator.refundRegistration.form.reasonTooLong");
  }
}

/** 作废提交结果的错误落位：原因字段错误、表单级错误（同
 *  registrationFormErrors 的口径）。 */
export function voidFormErrors(
  result: VoidRefundFormResult | undefined,
  lang: "en" | "zh-CN",
): { reasonError: string | undefined; formError: string | undefined } {
  if (result === undefined) {
    return { reasonError: undefined, formError: undefined };
  }
  return {
    reasonError:
      result.field === "reason"
        ? voidFormErrorMessage(lang, result.error)
        : undefined,
    formError:
      result.field === undefined
        ? voidFormErrorMessage(lang, result.error)
        : undefined,
  };
}

/** 线下转账登记 action（#3057）返回的错误码：core 的
 *  GuaranteeOfflineTransferError 五个 code。与作废、登记是三套（同名
 *  的 invalidInput 只是同名，结果形状带 intent 区分，互不混用）。 */
const OFFLINE_TRANSFER_FORM_ERRORS = [
  "invalidInput",
  "notGuarantee",
  "notFailed",
  "pending",
  "alreadyRecorded",
] as const;

export type OfflineTransferFormError =
  (typeof OFFLINE_TRANSFER_FORM_ERRORS)[number];

/** 页面上真实有的输入字段：invalidInput 的错误按它落字段下；jobId /
 *  ledgerEntryId 是 hidden 字段，出错落表单级。 */
const OFFLINE_TRANSFER_FIELDS = [
  "transferDate",
  "bankReference",
  "note",
] as const;

export type OfflineTransferField = (typeof OFFLINE_TRANSFER_FIELDS)[number];

export type OfflineTransferFormResult = {
  intent: "offlineTransfer";
  error: OfflineTransferFormError;
  /** 出错分录的 id：错误只显示在提交那一行的表单下（比较用，不回显）。 */
  ledgerEntryId: string;
  field?: OfflineTransferField;
  /** 刚提交的三个输入原样带回，只用来回填提交那一行的表单（被拒后不用
   *  重填）；不进错误文案、不进日志。 */
  values: OfflineTransferValues;
};

export type OfflineTransferValues = {
  transferDate: string;
  bankReference: string;
  note: string;
};

const EMPTY_OFFLINE_TRANSFER_VALUES: OfflineTransferValues = {
  transferDate: "",
  bankReference: "",
  note: "",
};

/** 线下转账的 actionData 过了序列化，error / field 只能当字面量读（同
 *  formResultOf / voidResultOf）；intent 区分三套表单的错误，互不串。 */
function offlineTransferResultOf(
  actionData: unknown,
): OfflineTransferFormResult | undefined {
  if (typeof actionData !== "object" || actionData === null) {
    return undefined;
  }
  const raw = actionData as {
    intent: unknown;
    error: unknown;
    ledgerEntryId: unknown;
    field?: unknown;
    values?: unknown;
  };
  if (
    raw.intent !== "offlineTransfer" ||
    typeof raw.error !== "string" ||
    typeof raw.ledgerEntryId !== "string"
  ) {
    return undefined;
  }
  if (!(OFFLINE_TRANSFER_FORM_ERRORS as readonly string[]).includes(raw.error)) {
    return undefined;
  }
  // 字段错误只认 invalidInput（core 只在它上面带 field）且字段名在页面
  // 表单里真实存在；别的形状（正常不会出现）回落到表单级。
  const field =
    raw.error === "invalidInput" &&
    typeof raw.field === "string" &&
    (OFFLINE_TRANSFER_FIELDS as readonly string[]).includes(raw.field)
      ? (raw.field as OfflineTransferField)
      : undefined;
  const values =
    typeof raw.values === "object" && raw.values !== null
      ? (raw.values as Record<string, unknown>)
      : {};
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  return {
    intent: "offlineTransfer",
    error: raw.error as OfflineTransferFormError,
    ledgerEntryId: raw.ledgerEntryId,
    ...(field === undefined ? {} : { field }),
    values: {
      transferDate: text(values.transferDate),
      bankReference: text(values.bankReference),
      note: text(values.note),
    },
  };
}

/** 线下转账的错误文案：switch 显式映射错误码到固定话术，invalidInput 按
 *  字段分文案。不回显用户输入（参考号、备注不进错误文案）。 */
export function offlineTransferErrorMessage(
  lang: "en" | "zh-CN",
  error: OfflineTransferFormError,
  field?: OfflineTransferField,
): string {
  switch (error) {
    case "invalidInput":
      switch (field) {
        case "transferDate":
          return t(
            lang,
            "operator.refundRegistration.offlineTransfer.error.transferDate",
          );
        case "bankReference":
          return t(
            lang,
            "operator.refundRegistration.offlineTransfer.error.bankReference",
          );
        case "note":
          return t(
            lang,
            "operator.refundRegistration.offlineTransfer.error.note",
          );
        default:
          return t(
            lang,
            "operator.refundRegistration.offlineTransfer.error.invalidInput",
          );
      }
    case "notGuarantee":
      return t(
        lang,
        "operator.refundRegistration.offlineTransfer.error.notGuarantee",
      );
    case "notFailed":
      return t(
        lang,
        "operator.refundRegistration.offlineTransfer.error.notFailed",
      );
    case "pending":
      return t(
        lang,
        "operator.refundRegistration.offlineTransfer.error.pending",
      );
    case "alreadyRecorded":
      return t(
        lang,
        "operator.refundRegistration.offlineTransfer.error.alreadyRecorded",
      );
  }
}

/** 线下转账提交结果的错误落位：字段错误挂各自字段下，其余表单级（同
 *  voidFormErrors 的口径）。 */
export function offlineTransferFormErrors(
  result: OfflineTransferFormResult,
  lang: "en" | "zh-CN",
): {
  transferDateError: string | undefined;
  bankReferenceError: string | undefined;
  noteError: string | undefined;
  formError: string | undefined;
} {
  const message = offlineTransferErrorMessage(lang, result.error, result.field);
  switch (result.field) {
    case "transferDate":
      return {
        transferDateError: message,
        bankReferenceError: undefined,
        noteError: undefined,
        formError: undefined,
      };
    case "bankReference":
      return {
        transferDateError: undefined,
        bankReferenceError: message,
        noteError: undefined,
        formError: undefined,
      };
    case "note":
      return {
        transferDateError: undefined,
        bankReferenceError: undefined,
        noteError: message,
        formError: undefined,
      };
    default:
      return {
        transferDateError: undefined,
        bankReferenceError: undefined,
        noteError: undefined,
        formError: message,
      };
  }
}

export async function action({ request, params }: Route.ActionArgs) {
  // 检查顺序固定：跨站 → 权限 → 表单 → core，任何拒绝都发生在写库之前。
  // 403 要 throw 交给 root ErrorBoundary：return 裸 Response 会变成
  // actionData，组件里取属性就 500（同 operator.recoveries #226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireOperator(request, "finance");
  const form = await readFormData(request);
  // 数据主体（#3270，#3102 决定 A，ADR 0007）：组织发布的 Job
  //（publishedBy 有值）的 requesterId 是 Organization id，写
  // organization；个人单写 user。Job 走命令门面读（路由不直接
  // repo.getJob，约定见 conventions.test.ts）；对 Operator 返回整个
  // Job，publishedBy 不在裁剪之列。读不到写 null：下面的命令会抛错，
  // runAudited 的 fn 失败时本来就不写审计。
  const commands = commandsFor(user, getServerMarketplace());
  const job = await commands.getJob(params.jobId);
  let subject: AuditSubject | null = null;
  if (job !== undefined) {
    subject =
      job.publishedBy === undefined
        ? { type: "user", id: job.requesterId }
        : { type: "organization", id: job.requesterId };
  }
  // 线下转账登记分支（#3057，intent=offlineTransfer；分流写法照作废）：
  // 没有二次确认框——表单直接提交，字段校验在 core（锁外）与命令层
  // denyIfNotFinance，拒绝不写库。成功 302 回本页带 ?saved=offlineTransfer
  // （提示靠 URL 参数，多实例约束；照 operator.open-phases）。
  if (singleString(form, "intent") === "offlineTransfer") {
    const transferEntryId = singleString(form, "ledgerEntryId") ?? "";
    const transferDate = singleString(form, "transferDate") ?? "";
    const bankReference = singleString(form, "bankReference") ?? "";
    const note = singleString(form, "note") ?? "";
    // 理由取备注：trim 后非空才带，空的写 null（#3270 的
    // sandcastle:decided）。
    const trimmedNote = note.trim();
    try {
      // 审计与业务写同一个环境事务（#3270，ADR 0027）：fn 抛错（core 的
      // 业务拒绝）不写审计，成功才落。
      await getServerAuditLog().runAudited(
        [
          {
            actor: { kind: "user", userId: user.id },
            action: "guaranteeOfflineTransfer.register",
            subject,
            object: { type: "job", id: params.jobId },
            scopeOrganizationId: null,
            reason: trimmedNote === "" ? null : trimmedNote,
          },
        ],
        () =>
          commands.recordGuaranteeOfflineTransfer(
            params.jobId,
            transferEntryId,
            transferDate,
            bankReference,
            note,
          ),
      );
      return redirect(
        `/operator/jobs/${params.jobId}/refunds?saved=offlineTransfer`,
      );
    } catch (error) {
      // core 的业务拒绝：格式校验（invalidInput）在锁外、放行判定与写库
      // 在锁里，拒绝时什么都没落。状态冲突（分录不对、没有失败记录、
      // 有退款还没出结果、已登记过）用 409，输入不合法用 400。文案在
      // 组件里按 code 映射固定话术，不回显用户输入。
      if (isGuaranteeOfflineTransferError(error)) {
        const status = error.code === "invalidInput" ? 400 : 409;
        const field = OFFLINE_TRANSFER_FIELDS.includes(
          error.field as (typeof OFFLINE_TRANSFER_FIELDS)[number],
        )
          ? (error.field as OfflineTransferField)
          : undefined;
        const result: OfflineTransferFormResult = {
          intent: "offlineTransfer",
          error: error.code,
          ledgerEntryId: transferEntryId,
          ...(field === undefined ? {} : { field }),
          values: { transferDate, bankReference, note },
        };
        return data(result, { status });
      }
      throw error;
    }
  }
  // 作废分支（#2371，intent=void；分流写法照 operator.open-phases）：
  // 门禁顺序与登记一致——confirmed 门禁、原因清洗都在进 core 之前，任何
  // 拒绝都发生在写库之前；缺省（没有 intent）走下面的原登记分支。
  if (singleString(form, "intent") === "void") {
    if (singleString(form, "confirmed") !== "yes") {
      return data(
        {
          intent: "void",
          error: "unconfirmed",
        } satisfies VoidRefundFormResult,
        { status: 400 },
      );
    }
    // 原因先在路由层清洗（同登记分支：parseStrictText 比 core 严），原因
    // 不进任何日志（#1307）。
    const voidReason = parseStrictText(
      singleString(form, "reason") ?? "",
      MAX_REJECTION_REASON_LENGTH,
    );
    if ("error" in voidReason) {
      return data(
        {
          intent: "void",
          error: voidReason.error,
          field: "reason",
        } satisfies VoidRefundFormResult,
        { status: 400 },
      );
    }
    const voidEntryId = singleString(form, "ledgerEntryId") ?? "";
    const voidRefundId = singleString(form, "refundId") ?? "";
    try {
      // 审计与业务写同一个环境事务（#3270，ADR 0027）：fn 抛错（core 的
      // 业务拒绝）不写审计，成功才落。
      await getServerAuditLog().runAudited(
        [
          {
            actor: { kind: "user", userId: user.id },
            action: "gatewayRefund.void",
            subject,
            object: { type: "job", id: params.jobId },
            scopeOrganizationId: null,
            reason: voidReason.text,
          },
        ],
        () =>
          commands.voidGatewayRefund(
            params.jobId,
            voidEntryId,
            voidRefundId,
            voidReason.text,
          ),
      );
      return data(null);
    } catch (error) {
      // core 的业务拒绝：校验和写库都在锁里，拒绝时两张表都没落。不满
      // 24 小时、状态不对、已作废这类状态冲突用 409，输入不合法（表单
      // 字段已保证是字符串，invalidInput / invalidReason 正常到不了）用
      // 400。文案在组件里按 code 映射固定话术，不回显用户输入。
      if (isGatewayRefundVoidError(error)) {
        const status =
          error.code === "invalidInput" || error.code === "invalidReason"
            ? 400
            : 409;
        const result: VoidRefundFormResult =
          error.code === "invalidReason"
            ? { intent: "void", error: error.code, field: "reason" }
            : { intent: "void", error: error.code };
        return data(result, { status });
      }
      throw error;
    }
  }
  // 二次确认是服务端门禁：confirmed 不是严格相等的 "yes"（缺、空串、
  // 别的值、重复键）一律 400，不进 core、不写库。前端首提交只弹确认框，
  // 用户在框里确认后才带 confirmed=yes 真正提交。
  if (singleString(form, "confirmed") !== "yes") {
    return data(
      { error: "unconfirmed" } satisfies RefundRegistrationFormResult,
      { status: 400 },
    );
  }
  // 原因先在路由层清洗（parseStrictText 挡零宽字符与一切控制字符，比
  // core 的校验更严），失败直接 400 加字段错误，不进 core、不进锁
  //（同 operator.recoveries）。表单里的非字符串值（File、重复键）按空串
  // 处理。原因不进任何日志（安全约束）。
  const reason = parseStrictText(
    singleString(form, "reason") ?? "",
    MAX_REJECTION_REASON_LENGTH,
  );
  if ("error" in reason) {
    return data(
      {
        error: reason.error,
        field: "reason",
      } satisfies RefundRegistrationFormResult,
      { status: 400 },
    );
  }
  const ledgerEntryId = singleString(form, "ledgerEntryId") ?? "";
  const refundId = singleString(form, "refundId") ?? "";
  // 差额确认（#2334，#2274）：恰为 "yes" 才算确认——缺失、空串、大小写
  // 或空白变体都按未确认处理；重复键 singleString 返回 null，数组形态
  // 同样按未确认。只把布尔透传给命令层，不把表单原值往下丢。
  const acceptShortfall = singleString(form, "acceptShortfall") === "yes";
  try {
    // 审计与业务写同一个环境事务（#3270，ADR 0027）：fn 抛错（core 的
    // 业务拒绝，含差额待确认）不写审计，成功才落。
    await getServerAuditLog().runAudited(
      [
        {
          actor: { kind: "user", userId: user.id },
          action: "externalRefund.register",
          subject,
          object: { type: "job", id: params.jobId },
          scopeOrganizationId: null,
          reason: reason.text,
        },
      ],
      () =>
        commands.registerExternalRefund(
          params.jobId,
          ledgerEntryId,
          refundId,
          reason.text,
          acceptShortfall,
        ),
    );
    return data(null);
  } catch (error) {
    // core 的业务拒绝：4xx + 固定错误码，gateway_refunds 与审计都没落；
    // 并发抢到前面（重复登记 / 派发重放先落记录）是状态冲突用 409，网关
    // 暂不可用用 503，其余（含抄错的退款号这种正常输入）用 400。文案在
    // 组件里按 code 映射固定话术，不回显用户输入和网关原文。
    if (isRefundRegistrationError(error)) {
      // 原路径部分退款（#2274）：退款金额小于分录且未确认差额时 core
      // 抛带 shortfallConfirmable 的 amountMismatch——返回待确认结果让
      // 页面出差额确认第二步，不当错误报。core 的错误只带退款金额、
      // 不带差额：这条分支里按待登记列表找到 ledgerEntryId 那一行补算
      // （分录金额 − 退款金额；只在这条分支多查一次、不随数据量增长，
      // 不改 core）。找不到那行（并发下刚被登记走）照旧按 amountMismatch
      // 报错。
      if (
        error.code === "amountMismatch" &&
        error.shortfallConfirmable === true
      ) {
        const refundAmount = error.refundAmount;
        const entries = await commands.listRegistrableRefundEntries(
          params.jobId,
        );
        const shortfallEntry = entries.find(
          (item) => item.id === ledgerEntryId,
        );
        if (refundAmount !== undefined && shortfallEntry !== undefined) {
          return data(
            {
              pendingShortfall: true,
              refundAmount,
              shortfall: shortfallEntry.amount - refundAmount,
            } satisfies RefundRegistrationFormResult,
            { status: 400 },
          );
        }
      }
      let status = 400;
      if (
        error.code === "entryNotRegistrable" ||
        error.code === "duplicateRefundId" ||
        error.code === "alreadyRecorded"
      ) {
        status = 409;
      } else if (error.code === "gatewayUnavailable") {
        status = 503;
      }
      // 退款号相关的拒绝挂在退款号字段下（amountMismatch 也是：金额是
      // 从退款号查出来的），原因相关挂原因字段下，其余作为表单级提示。
      let field: "refundId" | "reason" | undefined;
      if (
        error.code === "invalidRefundId" ||
        error.code === "refundNotFound" ||
        error.code === "refundNotSucceeded" ||
        error.code === "paymentNotOfJob" ||
        error.code === "amountMismatch"
      ) {
        field = "refundId";
      } else if (error.code === "invalidReason") {
        field = "reason";
      }
      const result: RefundRegistrationFormResult =
        field === undefined
          ? { error: error.code }
          : { error: error.code, field };
      return data(result, { status });
    }
    throw error;
  }
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 / 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    {
      title: t(
        loaderData?.lang ?? "en",
        "operator.refundRegistration.metaTitle",
      ),
    },
  ];
}

/** 原因字段的错误文案：路由层 parseStrictText 的三类加 core 防御性的
 *  invalidReason（路由层已挡，正常到不了 core 这条）。 */
function reasonErrorMessage(lang: "en" | "zh-CN", error: string): string {
  if (error === "tooLong") {
    return t(lang, "operator.refundRegistration.form.reasonTooLong");
  }
  if (error === "invalidCharacters") {
    return t(lang, "operator.refundRegistration.form.reasonInvalidCharacters");
  }
  return t(lang, "operator.refundRegistration.form.reasonRequired");
}

/** 错误文案：switch 显式映射错误码到固定话术，不拼模板键。core 的
 * amountMismatch 只有 code，原路径和拆分路径的应登口径不同（#2309），
 * 只能按表单所选分录的 path 选文案。 */
export function formErrorMessage(
  lang: "en" | "zh-CN",
  error: RefundRegistrationFormError,
  path: EntryRow["path"],
): string {
  switch (error) {
    case "unconfirmed":
      return t(lang, "operator.refundRegistration.error.unconfirmed");
    case "invalidInput":
      return t(lang, "operator.refundRegistration.error.invalidInput");
    case "invalidRefundId":
      return t(lang, "operator.refundRegistration.error.invalidRefundId");
    case "refundNotFound":
      return t(lang, "operator.refundRegistration.error.refundNotFound");
    case "refundNotSucceeded":
      return t(lang, "operator.refundRegistration.error.refundNotSucceeded");
    case "paymentNotOfJob":
      return t(lang, "operator.refundRegistration.error.paymentNotOfJob");
    case "amountMismatch":
      return t(
        lang,
        path === "split"
          ? "operator.refundRegistration.error.amountMismatchSplit"
          : "operator.refundRegistration.error.amountMismatch",
      );
    case "entryNotRegistrable":
      return t(lang, "operator.refundRegistration.error.entryNotRegistrable");
    case "duplicateRefundId":
      return t(lang, "operator.refundRegistration.error.duplicateRefundId");
    case "alreadyRecorded":
      return t(lang, "operator.refundRegistration.error.alreadyRecorded");
    case "gatewayUnavailable":
      return t(lang, "operator.refundRegistration.error.gatewayUnavailable");
    case "invalidReason":
    case "required":
      return t(lang, "operator.refundRegistration.form.reasonRequired");
    case "invalidCharacters":
      return t(
        lang,
        "operator.refundRegistration.form.reasonInvalidCharacters",
      );
    case "tooLong":
      return t(lang, "operator.refundRegistration.form.reasonTooLong");
  }
}

/** 提交结果（服务端校验失败）的三处错误文案：退款号字段、原因字段、
 * 表单级，各按 result.field 落位，amountMismatch 按 path 选口径（#2309）。
 * 抽成导出纯函数：仓库没有 jsdom，RegistrationForm 里的 useFetcher 没法
 * 静态渲染，组件层直接断言「文案按所选分录 path 选择」这件事。 */
export function registrationFormErrors(
  result: RefundRegistrationFormResult | undefined,
  path: EntryRow["path"],
  lang: "en" | "zh-CN",
): {
  refundIdError: string | undefined;
  reasonError: string | undefined;
  formError: string | undefined;
} {
  if (result === undefined || "pendingShortfall" in result) {
    // 待确认结果不是错误：错误提示全空，确认框由组件按它切第二步。
    return {
      refundIdError: undefined,
      reasonError: undefined,
      formError: undefined,
    };
  }
  return {
    refundIdError:
      result.field === "refundId"
        ? formErrorMessage(lang, result.error, path)
        : undefined,
    reasonError:
      result.field === "reason"
        ? reasonErrorMessage(lang, result.error)
        : undefined,
    formError:
      result.field === undefined
        ? formErrorMessage(lang, result.error, path)
        : undefined,
  };
}

/** 一条待登记分录：时间展示串在服务端拼好，金额仍是 cents。source 是
 * 分录的出资来源（工单价格 / 平台服务费），摘要按它显示本地化标签。 */
export type EntryRow = {
  id: string;
  source: RefundEntrySource;
  amount: Cents;
  at: string;
  /** 登记路径（#2096）：split 按 PaymentIntent 逐笔登记，登满才离开列表。 */
  path: "original" | "split";
  /** 已登记金额：原路径恒为 0，页面只对拆分路径显示。 */
  registeredAmount: Cents;
  remainingAmount: Cents;
};

/** 拆分路径分录的已登记 / 剩余金额（#2309），表格金额格、手机卡片与
 * 表单摘要共用；原路径不渲染（一次登满，已登记恒为 0，显示了只是噪音）。 */
function SplitAmounts({ entry, lang }: { entry: EntryRow; lang: "en" | "zh-CN" }) {
  if (entry.path !== "split") {
    return null;
  }
  // 每行 nowrap（#2992）：金额与标签在窄屏被表格布局挤压时不能折行，
  // 溢出交给 DataTable 自己的 overflow-auto 容器横滚。
  return (
    <dl className="mt-1 flex flex-col gap-0.5 text-xs text-muted-foreground">
      <div className="flex justify-end gap-2 whitespace-nowrap">
        <dt>{t(lang, "operator.refundRegistration.registered")}</dt>
        <dd className="tabular-nums">
          <Money cents={entry.registeredAmount} lang={lang} />
        </dd>
      </div>
      <div className="flex justify-end gap-2 whitespace-nowrap">
        <dt>{t(lang, "operator.refundRegistration.remaining")}</dt>
        <dd className="tabular-nums">
          <Money cents={entry.remainingAmount} lang={lang} />
        </dd>
      </div>
    </dl>
  );
}

/** 表单里的分录摘要一行：来源标签、金额，拆分路径附已登记 / 剩余
 * （#2309，复用表格金额格的 SplitAmounts）。抽成导出的展示组件：静态
 * 渲染测试能直接断言「已登记 / 剩余只在拆分分录出现」这件事。 */
export function RegistrationFormSummary({
  entry,
  lang,
}: {
  entry: EntryRow;
  lang: "en" | "zh-CN";
}) {
  return (
    <div className="flex items-baseline justify-between gap-4 text-sm">
      <span className="min-w-0">{sourceLabel(entry.source, lang)}</span>
      <span className="shrink-0 text-right tabular-nums">
        <Money cents={entry.amount} lang={lang} />
        <SplitAmounts entry={entry} lang={lang} />
      </span>
    </div>
  );
}

/** 分录摘要的本地化标签：SECURED: 出资是工单价格、FEE 出资是平台服务费、
 * PAYMENT_FEE 出资是支付手续费（判定在 Repository 的 refundEntrySource，
 * #2196；#2966 认 PAYMENT_FEE，#2967 补标签）。表格、表单摘要与确认框都
 * 用这一个来源，不显示账本 memo 原文。 */
const SOURCE_LABEL_KEYS: Record<RefundEntrySource, MessageKey> = {
  jobPrice: "common.term.jobPrice",
  serviceFee: "common.term.serviceFee",
  paymentFee: "common.term.paymentFee",
};

function sourceLabel(source: RefundEntrySource, lang: "en" | "zh-CN"): string {
  return t(lang, SOURCE_LABEL_KEYS[source]);
}

/**
 * 选中分录下的登记表单：首提交不发货——前端先查原因必填（空 / 空白时
 * 字段下提示、不弹确认框），再把退款号、原因暂存起来打开确认框；用户在
 * 框里确认（金额、退款号、原因都在框里写明，涉及资金的操作必须二次确认，
 * MASTER.md 第 7 节）才 fetcher.submit 带 confirmed=yes 真正提交。服务端
 * 另有 confirmed 门禁兜底（无 JS 或绕过页面的直发都到不了 core）。
 * 原路径部分退款（#2334，#2274）：确认提交后 action 返回待确认结果时，
 * 同一个确认框切到差额确认第二步，写明退款金额、差额与「差额不会再自动
 * 退」，确认才带 acceptShortfall=yes 再提交；取消关框、不提交。
 */
function RegistrationForm({
  entry,
  lang,
  onDone,
  onSubmittingChange,
}: {
  entry: EntryRow;
  lang: "en" | "zh-CN";
  onDone: () => void;
  onSubmittingChange: (submitting: boolean) => void;
}) {
  // 不带 key 的匿名 fetcher：每换一条分录挂载的都是全新实例，上一条
  // 提交失败留下的错误提示不会带进新表单（named fetcher 的 data 会跨
  // 卸载存活，会把 A 条的错误显示在 B 条的表单上）。提交状态经
  // onSubmittingChange 上报父组件（行按钮禁用只看它，#2321）。
  const fetcher = useFetcher<typeof action>();
  // 确认框里暂存的退款号与原因：首提交时写入，差额第二步还要用它再提交
  // 一次，所以确认提交后保留（关框不清，每次首提交都会重写）。
  const [draft, setDraft] = useState<{
    refundId: string;
    reason: string;
  } | null>(null);
  // 确认框显隐单独管：draft 要跨两次提交存活，不能拿它当开关。
  const [open, setOpen] = useState(false);
  // 差额待确认（action 返回 pendingShortfall，#2334）：非 null 时确认框
  // 切第二步。开关用 state 不用 fetcher.data 派生——取消后 data 还是
  // 旧结果，从 data 派生显隐会把关掉的框又打开。
  const [shortfall, setShortfall] = useState<{
    refundAmount: number;
    shortfall: number;
  } | null>(null);
  // 首提交时前端查出的原因必填错误（服务端还没见到这次提交）。
  const [clientReasonError, setClientReasonError] = useState<
    string | undefined
  >(undefined);
  const submitting = fetcher.state !== "idle";
  const result = formResultOf(fetcher.data);
  const { refundIdError, reasonError: serverReasonError, formError } =
    registrationFormErrors(result, entry.path, lang);
  const reasonError = serverReasonError ?? clientReasonError;
  // fetcher.data 初始为 undefined，成功是 null：idle + null 即成功。
  // 成功后 loader 重验证：原路径这条分录从列表里消失；拆分路径没登满时
  // 还在列表里，但父组件照样关掉表单（#2309）——selected 是提交前的快照，
  // 留着会显示过期的已登记 / 剩余金额，要再登就从表格重新选一次。
  // 待确认结果不是 null，不会误触发 onDone。
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data === null) {
      onDone();
    }
  }, [fetcher.state, fetcher.data, onDone]);
  // action 返回待确认结果：打开确认框切差额第二步。只在 data 变化时
  // 重放，取消后 data 不变，不会把关掉的框又打开。
  useEffect(() => {
    const pending = formResultOf(fetcher.data);
    if (pending !== undefined && "pendingShortfall" in pending) {
      setShortfall({
        refundAmount: pending.refundAmount,
        shortfall: pending.shortfall,
      });
      setOpen(true);
    }
  }, [fetcher.data]);
  // 行按钮的禁用只跟表单自己的提交状态走（#2321）：提交结束（成功或
  // 失败）报回 false，行按钮恢复可点；cleanup 也报 false，提交途中表单
  // 卸载（换选 / 登记成功收卡）不把父组件卡在禁用。
  useEffect(() => {
    onSubmittingChange(fetcher.state !== "idle");
    return () => onSubmittingChange(false);
  }, [fetcher.state, onSubmittingChange]);

  function handleFirstSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const refundId = values.get("refundId");
    const reason = values.get("reason");
    if (typeof reason !== "string" || reason.trim() === "") {
      setClientReasonError(
        t(lang, "operator.refundRegistration.form.reasonRequired"),
      );
      return;
    }
    setClientReasonError(undefined);
    setDraft({
      refundId: typeof refundId === "string" ? refundId : "",
      reason,
    });
    setOpen(true);
  }

  return (
    <div className="flex flex-col gap-3">
      <fetcher.Form
        method="post"
        action="."
        onSubmit={handleFirstSubmit}
        className="flex flex-col gap-3"
      >
        <input type="hidden" name="ledgerEntryId" value={entry.id} />
        {formError ? <Alert tone="destructive">{formError}</Alert> : null}
        <RegistrationFormSummary entry={entry} lang={lang} />
        <Field
          label={t(lang, "operator.refundRegistration.form.refundId")}
          error={refundIdError}
          disabled={submitting}
        >
          {(control) => (
            <Input
              {...control}
              name="refundId"
              type="text"
              autoComplete="off"
              placeholder={t(
                lang,
                "operator.refundRegistration.form.refundIdPlaceholder",
              )}
            />
          )}
        </Field>
        <p className="text-xs text-muted-foreground">
          {t(lang, "operator.refundRegistration.form.refundIdHelp")}
        </p>
        <Field
          label={t(lang, "operator.refundRegistration.form.reason")}
          error={reasonError}
          disabled={submitting}
        >
          {(control) => (
            <Input
              {...control}
              name="reason"
              type="text"
              maxLength={MAX_REJECTION_REASON_LENGTH}
              autoComplete="off"
            />
          )}
        </Field>
        <Button
          type="submit"
          loading={submitting}
          loadingLabel={t(lang, "operator.refundRegistration.form.saving")}
        >
          {t(lang, "operator.refundRegistration.form.submit")}
        </Button>
      </fetcher.Form>
      <ConfirmDialog
        open={open}
        onOpenChange={(next) => {
          if (!next) {
            // 取消 / Esc 关框：待确认状态一并清掉，不提交（#2334）。draft
            // 不在这里清——确认按钮的框内 close 也走这条路径，清了差额
            // 第二步就拿不到首次暂存的退款号与原因；draft 每次首提交都会
            // 重写，残留不影响下一次打开。
            setOpen(false);
            setShortfall(null);
          }
        }}
        title={t(
          lang,
          shortfall !== null
            ? "operator.refundRegistration.confirm.shortfallTitle"
            : "operator.refundRegistration.confirm.title",
        )}
        confirmLabel={t(
          lang,
          shortfall !== null
            ? "operator.refundRegistration.confirm.shortfallButton"
            : "operator.refundRegistration.confirm.button",
        )}
        cancelLabel={t(lang, "common.ui.cancel")}
        onConfirm={() => {
          if (shortfall !== null) {
            // 差额确认第二步（#2334）：原有字段加 acceptShortfall=yes 再
            // 提交。core 会按当前网关金额重新核对：金额变了返回新的待
            // 确认结果或错误，页面照常显示。
            if (draft === null) {
              return;
            }
            fetcher.submit(
              {
                ledgerEntryId: entry.id,
                refundId: draft.refundId,
                reason: draft.reason,
                confirmed: "yes",
                acceptShortfall: "yes",
              },
              { method: "post", action: "." },
            );
            setShortfall(null);
            setOpen(false);
            return;
          }
          if (draft === null) {
            return;
          }
          // action 要显式给 "."（提交到本路由）：不指定 action 时解析不出
          // 目标，POST 发不出去（同 disputes 页）。
          fetcher.submit(
            {
              ledgerEntryId: entry.id,
              refundId: draft.refundId,
              reason: draft.reason,
              confirmed: "yes",
            },
            { method: "post", action: "." },
          );
          setOpen(false);
        }}
      >
        {/* 确认信息照 disputes 页的结算预览：dl 两列、标签弱化、数值等宽。 */}
        {shortfall !== null ? (
          <ShortfallConfirmDetails
            entry={entry}
            refundAmount={shortfall.refundAmount}
            shortfall={shortfall.shortfall}
            lang={lang}
          />
        ) : (
          <RegistrationConfirmDetails
            entry={entry}
            draft={draft ?? undefined}
            lang={lang}
          />
        )}
      </ConfirmDialog>
    </div>
  );
}

/**
 * 确认框里的分录信息：来源标签、金额、退款号与原因（涉及资金的操作必须
 * 二次确认，MASTER.md 第 7 节）。抽成导出的展示组件：静态渲染测试没有
 * jsdom，弹窗要靠浏览器事件才打开，直接渲染它断言 <dd> 里的标签文字。
 */
export function RegistrationConfirmDetails({
  entry,
  draft,
  lang,
}: {
  entry: EntryRow;
  draft: { refundId: string; reason: string } | undefined;
  lang: "en" | "zh-CN";
}) {
  return (
    <dl className="flex flex-col gap-1 rounded-control bg-muted p-3 text-sm">
      <div className="flex gap-3">
        <dt className="shrink-0 text-muted-foreground">
          {t(lang, "operator.refundRegistration.confirm.entry")}
        </dt>
        <dd className="font-semibold">{sourceLabel(entry.source, lang)}</dd>
      </div>
      <div className="flex gap-3">
        <dt className="shrink-0 text-muted-foreground">
          {t(lang, "operator.refundRegistration.form.entryAmount")}
        </dt>
        <dd className="tabular-nums font-semibold">
          <Money cents={entry.amount} lang={lang} />
        </dd>
      </div>
      {entry.path === "split" ? (
        <>
          <div className="flex gap-3">
            <dt className="shrink-0 text-muted-foreground">
              {t(lang, "operator.refundRegistration.registered")}
            </dt>
            <dd className="tabular-nums font-semibold">
              <Money cents={entry.registeredAmount} lang={lang} />
            </dd>
          </div>
          <div className="flex gap-3">
            <dt className="shrink-0 text-muted-foreground">
              {t(lang, "operator.refundRegistration.remaining")}
            </dt>
            <dd className="tabular-nums font-semibold">
              <Money cents={entry.remainingAmount} lang={lang} />
            </dd>
          </div>
        </>
      ) : null}
      <div className="flex gap-3">
        <dt className="shrink-0 text-muted-foreground">
          {t(lang, "operator.refundRegistration.confirm.refundId")}
        </dt>
        <dd className="break-all font-semibold">{draft?.refundId}</dd>
      </div>
      <div className="flex gap-3">
        <dt className="shrink-0 text-muted-foreground">
          {t(lang, "operator.refundRegistration.confirm.reason")}
        </dt>
        <dd className="font-semibold">{draft?.reason}</dd>
      </div>
    </dl>
  );
}

/**
 * 差额确认第二步（#2334，#2274）的信息：分录与金额、退款金额、差额，
 * 加一句「差额不会再自动退」。金额走 Money 按行显示（字典文案里不写死
 * 金额），静态渲染测试按 <dt>/<dd> 断言。抽成导出的展示组件：静态渲染
 * 测试没有 jsdom，弹窗要靠浏览器事件才打开。
 */
export function ShortfallConfirmDetails({
  entry,
  refundAmount,
  shortfall,
  lang,
}: {
  entry: EntryRow;
  refundAmount: Cents;
  shortfall: Cents;
  lang: "en" | "zh-CN";
}) {
  return (
    <dl className="flex flex-col gap-1 rounded-control bg-muted p-3 text-sm">
      <div className="flex gap-3">
        <dt className="shrink-0 text-muted-foreground">
          {t(lang, "operator.refundRegistration.confirm.entry")}
        </dt>
        <dd className="font-semibold">{sourceLabel(entry.source, lang)}</dd>
      </div>
      <div className="flex gap-3">
        <dt className="shrink-0 text-muted-foreground">
          {t(lang, "operator.refundRegistration.form.entryAmount")}
        </dt>
        <dd className="tabular-nums font-semibold">
          <Money cents={entry.amount} lang={lang} />
        </dd>
      </div>
      <div className="flex gap-3">
        <dt className="shrink-0 text-muted-foreground">
          {t(lang, "operator.refundRegistration.confirm.refundAmount")}
        </dt>
        <dd className="tabular-nums font-semibold">
          <Money cents={refundAmount} lang={lang} />
        </dd>
      </div>
      <div className="flex gap-3">
        <dt className="shrink-0 text-muted-foreground">
          {t(lang, "operator.refundRegistration.confirm.shortfall")}
        </dt>
        <dd className="tabular-nums font-semibold">
          <Money cents={shortfall} lang={lang} />
        </dd>
      </div>
      <p className="text-xs text-muted-foreground">
        {t(lang, "operator.refundRegistration.confirm.shortfallWarning")}
      </p>
    </dl>
  );
}

/**
 * 待登记分录表：记账时间、摘要（来源的本地化标签）、金额与每行的
 * 「登记退款」按钮。busy 时行按钮全部禁用（提交进行中，#2196）。抽成
 * 导出的展示组件：静态渲染测试没有 jsdom，禁用态靠 busy 参数直接渲染
 * 断言，不靠浏览器事件。#3305 起双布局：md 以上是表格（原样），以下
 * 是手机卡片列表（金额与按钮不再依赖表格容器的 overflow-auto 横滚）。
 */
export function RegistrationTable({
  entries,
  lang,
  busy,
  onSelect,
}: {
  entries: EntryRow[];
  lang: "en" | "zh-CN";
  busy: boolean;
  onSelect: (entry: EntryRow) => void;
}) {
  const columns: DataTableColumn<EntryRow>[] = [
    {
      key: "at",
      header: t(lang, "operator.refundRegistration.column.at"),
      render: (row) => (
        <span className="whitespace-nowrap tabular-nums">{row.at}</span>
      ),
    },
    {
      key: "source",
      header: t(lang, "operator.refundRegistration.column.source"),
      render: (row) => sourceLabel(row.source, lang),
    },
    {
      key: "amount",
      header: t(lang, "operator.refundRegistration.column.amount"),
      align: "right",
      // 金额不折行（#2992）：窄屏下列被挤压时保持完整，溢出交给
      // DataTable 自己的 overflow-auto 容器横滚；只包内容的 span，
      // 不给 td 加类（td 全站共用，#2258 同款写法）。
      render: (row) => (
        <>
          <span className="whitespace-nowrap">
            <Money cents={row.amount} lang={lang} />
          </span>
          <SplitAmounts entry={row} lang={lang} />
        </>
      ),
    },
    {
      key: "actions",
      header: t(lang, "operator.refundRegistration.column.actions"),
      render: (row) => (
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={() => onSelect(row)}
        >
          {t(lang, "operator.refundRegistration.action")}
        </Button>
      ),
    },
  ];

  const empty = (
    <EmptyState
      icon={<Banknote size={24} />}
      title={t(lang, "operator.refundRegistration.empty")}
      description={t(lang, "operator.refundRegistration.emptyDescription")}
    />
  );
  // 没有待登记分录：空态只渲染一份（两个布局都收进响应式容器，手机
  // 看不到表格里的这份）。
  if (entries.length === 0) {
    return empty;
  }
  return (
    <>
      {/* PC 表格（md: 以上）；手机不渲染可见表格，转成下面的卡片列表
          （#3305，REF-034）：金额列被裁、「登记退款」在屏幕外。写法同
          requester.workers 的表格 / 卡片切换。 */}
      <div className="hidden md:block">
        <DataTable
          columns={columns}
          rows={entries}
          getRowKey={(row) => row.id}
          empty={empty}
        />
      </div>
      {/* 手机卡片：来源一行（时间同排右对齐），金额与拆分分录的
          已登记 / 剩余、行按钮收尾；字段与表格四列一一对应。金额沿用
          表格的 nowrap + 右对齐，溢出不再交给表格容器横滚。 */}
      <ul className="flex flex-col gap-3 md:hidden">
        {entries.map((row) => (
          <li key={row.id}>
            <Card>
              <div className="flex items-start justify-between gap-3">
                <span className="min-w-0 font-semibold">
                  {sourceLabel(row.source, lang)}
                </span>
                <span className="shrink-0 text-sm tabular-nums text-muted-foreground">
                  {row.at}
                </span>
              </div>
              <div className="mt-1 text-right text-sm">
                <span className="whitespace-nowrap font-semibold tabular-nums">
                  <Money cents={row.amount} lang={lang} />
                </span>
                <SplitAmounts entry={row} lang={lang} />
              </div>
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => onSelect(row)}
                className="mt-3 w-full"
              >
                {t(lang, "operator.refundRegistration.action")}
              </Button>
            </Card>
          </li>
        ))}
      </ul>
    </>
  );
}

/**
 * 一条失败的退款（#2371）：最新网关事件为 failed / canceled 的退款。时间
 * 展示串服务端按语言拼好；voidable 与可作废时刻都由服务端按 voidableAt
 * 算好下发，客户端不自己拿「当前时刻」判断（判定口径只有 core 一份）。
 * guarantee（#3057）：分录是不是 Guarantee 赔付——是才显示「登记已线下
 * 转账」表单；命令不看 24 小时作废窗口，未满窗口的行同样显示。
 */
export type FailedRefundRow = {
  ledgerEntryId: string;
  refundId: string;
  amount: Cents;
  at: string;
  status: "failed" | "canceled";
  /** 当前时刻已满 24 小时：行按钮可用的唯一依据。 */
  voidable: boolean;
  /** 可作废时刻（ISO）：未满 24 小时的行在按钮下显示它。 */
  voidableAt: string;
  /** 分录是 Guarantee 赔付（GUARANTEE → REQUESTER:%）。 */
  guarantee: boolean;
};

/**
 * 一条线下转账登记（#3057）：登记人名字服务端按语言取好（不下发
 * operatorId），登记时间展示串服务端按语言拼好；转账日期是银行日
 * （YYYY-MM-DD），原样展示。
 */
export type OfflineTransferRow = {
  ledgerEntryId: string;
  amount: Cents;
  transferDate: string;
  bankReference: string;
  note: string;
  operatorName: string;
  at: string;
};

function failedStatusLabel(
  status: FailedRefundRow["status"],
  lang: "en" | "zh-CN",
): string {
  return t(
    lang,
    status === "failed"
      ? "operator.refundRegistration.failed.status.failed"
      : "operator.refundRegistration.failed.status.canceled",
  );
}

/**
 * 一条失败退款在操作列的整段内容：作废按钮（没满 24 小时的行禁用，
 * busy 时全部禁用）、按钮下的可作废时刻提示（{time} 占位在页面替换），
 * Guarantee 赔付的行（#3057）再挂「登记已线下转账」表单，错误由
 * offlineTransfer 下发给对应行。表格操作列与手机卡片（#3340）共用，
 * wide 时按钮整行宽——卡片里按钮在金额下面，通栏才好点。
 */
function FailedRefundActions({
  row,
  lang,
  busy,
  onVoid,
  jobId,
  offlineTransfer,
  wide = false,
}: {
  row: FailedRefundRow;
  lang: "en" | "zh-CN";
  busy: boolean;
  onVoid: (row: FailedRefundRow) => void;
  jobId: string;
  offlineTransfer: OfflineTransferFormResult | undefined;
  wide?: boolean;
}) {
  return (
    <div className="flex flex-col items-start gap-1">
      <Button
        type="button"
        variant="secondary"
        disabled={busy || !row.voidable}
        onClick={() => onVoid(row)}
        className={wide ? "mt-3 w-full" : undefined}
      >
        {t(lang, "operator.refundRegistration.failed.action")}
      </Button>
      {!row.voidable ? (
        <p className="text-xs text-muted-foreground">
          {fillTemplate(
            t(lang, "operator.refundRegistration.failed.voidableFrom"),
            { time: formatDateTime(new Date(row.voidableAt), lang) },
          )}
        </p>
      ) : null}
      {row.guarantee ? (
        <OfflineTransferForm
          row={row}
          lang={lang}
          jobId={jobId}
          result={offlineTransfer}
        />
      ) : null}
    </div>
  );
}

/**
 * 一条失败退款的手机卡片（#3340）：表格五列的字段都在——退款号与记账
 * 时间一行，金额、状态按 标签 / 值 两行，操作整段收尾（按钮通栏）。
 * 写法同 RegistrationTable 的卡片（#3305）。抽成独立组件：静态渲染测试
 * 没有 jsdom，禁用态靠 busy 与行数据直接渲染断言，不靠浏览器事件。
 */
export function FailedRefundCard({
  row,
  lang,
  busy,
  onVoid,
  jobId,
  offlineTransfer,
}: {
  row: FailedRefundRow;
  lang: "en" | "zh-CN";
  busy: boolean;
  onVoid: (row: FailedRefundRow) => void;
  jobId: string;
  offlineTransfer: OfflineTransferFormResult | undefined;
}) {
  return (
    <Card>
      <div className="flex items-start justify-between gap-3">
        {/* Stripe 退款号是无断点长串（re_ 加二十多位字母数字），窄屏放不下
            一行；break-all 让它在 min-w-0 宽度内折行，不溢出压住右侧时间，
            也不截断。 */}
        <span className="min-w-0 break-all font-semibold tabular-nums">
          {row.refundId}
        </span>
        <span className="shrink-0 text-sm tabular-nums text-muted-foreground">
          {row.at}
        </span>
      </div>
      <dl className="mt-2 flex flex-col gap-1.5">
        <div className="flex items-baseline justify-between gap-3">
          <dt className="min-w-0 text-sm text-muted-foreground">
            {t(lang, "operator.refundRegistration.column.amount")}
          </dt>
          <dd className="shrink-0 whitespace-nowrap font-semibold tabular-nums">
            <Money cents={row.amount} lang={lang} />
          </dd>
        </div>
        <div className="flex items-baseline justify-between gap-3">
          <dt className="min-w-0 text-sm text-muted-foreground">
            {t(lang, "operator.refundRegistration.failed.column.status")}
          </dt>
          <dd className="min-w-0">{failedStatusLabel(row.status, lang)}</dd>
        </div>
      </dl>
      <FailedRefundActions
        row={row}
        lang={lang}
        busy={busy}
        onVoid={onVoid}
        jobId={jobId}
        offlineTransfer={offlineTransfer}
        wide
      />
    </Card>
  );
}

/**
 * 失败的退款表：分录时间、退款号、金额、网关状态与每行的「作废并重新
 * 派发」按钮。#3340 起双布局：桌面的 DataTable 原样包进 hidden md:block，
 * 同一批行在 md:hidden 的手机卡片列表里再渲染一份（按钮、可作废时刻与
 * 线下转账表单原先都在最后一列，窄屏要横滚才看得到）。
 */
export function FailedRefundsTable({
  rows,
  lang,
  busy,
  onVoid,
  jobId,
  offlineTransfer,
}: {
  rows: FailedRefundRow[];
  lang: "en" | "zh-CN";
  busy: boolean;
  onVoid: (row: FailedRefundRow) => void;
  /** 登记表单的提交地址：本路由的页面路径（无 jobId 的路径解析不到）。 */
  jobId: string;
  /** 线下转账 action 的错误结果（undefined = 没有）：只落在对应行。 */
  offlineTransfer: OfflineTransferFormResult | undefined;
}) {
  const columns: DataTableColumn<FailedRefundRow>[] = [
    {
      key: "at",
      header: t(lang, "operator.refundRegistration.column.at"),
      render: (row) => (
        <span className="whitespace-nowrap tabular-nums">{row.at}</span>
      ),
    },
    {
      key: "refundId",
      header: t(lang, "operator.refundRegistration.failed.column.refundId"),
      render: (row) => row.refundId,
    },
    {
      key: "amount",
      header: t(lang, "operator.refundRegistration.column.amount"),
      align: "right",
      // 金额不折行（#2992），同 RegistrationTable。
      render: (row) => (
        <span className="whitespace-nowrap">
          <Money cents={row.amount} lang={lang} />
        </span>
      ),
    },
    {
      key: "status",
      header: t(lang, "operator.refundRegistration.failed.column.status"),
      render: (row) => failedStatusLabel(row.status, lang),
    },
    {
      key: "actions",
      header: t(lang, "operator.refundRegistration.column.actions"),
      // 操作列整段内容（按钮 + 可作废时刻 + Guarantee 的线下转账表单）
      // 抽成 FailedRefundActions，与手机卡片共用。
      render: (row) => (
        <FailedRefundActions
          row={row}
          lang={lang}
          busy={busy}
          onVoid={onVoid}
          jobId={jobId}
          offlineTransfer={offlineTransfer}
        />
      ),
    },
  ];

  // 空表不渲染表格（#3451）：Status / Actions 表头在 393 / 412 宽下比容器
  // 宽，空态放进 colSpan 单元格会随表格横滚、被裁掉一截；直接显示空态，
  // 窄屏不再渲染空表格（写法同本文件 OfflineTransfersSection 的 #3340）。
  if (rows.length === 0) {
    return (
      <EmptyState
        icon={<Banknote size={24} />}
        title={t(lang, "operator.refundRegistration.failed.empty")}
      />
    );
  }
  // 有行时双布局：桌面 DataTable 原样包进 hidden md:block，同一批行在
  // md:hidden 的手机卡片列表里再渲染一份（#3340，写法同 RegistrationTable
  // 的 #3305）。
  return (
    <>
      <div className="hidden md:block">
        <DataTable
          columns={columns}
          rows={rows}
          getRowKey={(row) => row.refundId}
          empty={null}
        />
      </div>
      <ul className="flex flex-col gap-3 md:hidden">
        {rows.map((row) => (
          <li key={row.refundId}>
            <FailedRefundCard
              row={row}
              lang={lang}
              busy={busy}
              onVoid={onVoid}
              jobId={jobId}
              offlineTransfer={offlineTransfer}
            />
          </li>
        ))}
      </ul>
    </>
  );
}

/**
 * 「登记已线下转账」表单（#3057）：Guarantee 赔付的失败退款行内提交，
 * 成功 action 302 回本页带 ?saved=offlineTransfer、整页刷新（照
 * operator.open-phases 的保存流，不用 fetcher——跨页提示靠 URL 参数）。
 * 错误结果带 ledgerEntryId，只有提交那一行的表单显示它并回填刚才的输入；别的行不看。
 * 用普通 <form>（不是 useFetcher / Form）：静态渲染测试没有 router
 * 上下文也能渲染整行。
 */
export function OfflineTransferForm({
  row,
  lang,
  jobId,
  result,
}: {
  row: FailedRefundRow;
  lang: "en" | "zh-CN";
  jobId: string;
  result: OfflineTransferFormResult | undefined;
}) {
  const mine =
    result !== undefined && result.ledgerEntryId === row.ledgerEntryId;
  const { transferDateError, bankReferenceError, noteError, formError } = mine
    ? offlineTransferFormErrors(result, lang)
    : {
        transferDateError: undefined,
        bankReferenceError: undefined,
        noteError: undefined,
        formError: undefined,
      };
  // 被拒后整页重渲：提交那一行用 action 带回的值回填，别的行保持空。
  const values = mine ? result.values : EMPTY_OFFLINE_TRANSFER_VALUES;
  return (
    <form
      method="post"
      action={`/operator/jobs/${jobId}/refunds`}
      className="mt-2 flex w-64 flex-col gap-2 border-t border-border pt-2"
    >
      <input type="hidden" name="intent" value="offlineTransfer" />
      <input type="hidden" name="ledgerEntryId" value={row.ledgerEntryId} />
      <Field
        label={t(
          lang,
          "operator.refundRegistration.offlineTransfer.transferDate",
        )}
        error={transferDateError}
      >
        {(control) => (
          <Input
            type="date"
            name="transferDate"
            defaultValue={values.transferDate}
            {...control}
          />
        )}
      </Field>
      <Field
        label={t(
          lang,
          "operator.refundRegistration.offlineTransfer.bankReference",
        )}
        error={bankReferenceError}
      >
        {(control) => (
          <Input
            name="bankReference"
            defaultValue={values.bankReference}
            {...control}
          />
        )}
      </Field>
      <Field
        label={t(lang, "operator.refundRegistration.offlineTransfer.note")}
        help={t(lang, "operator.refundRegistration.offlineTransfer.noteHelp")}
        error={noteError}
      >
        {(control) => (
          <Input name="note" defaultValue={values.note} {...control} />
        )}
      </Field>
      {formError !== undefined && (
        <Alert tone="destructive">{formError}</Alert>
      )}
      <Button type="submit" variant="secondary">
        {t(lang, "operator.refundRegistration.offlineTransfer.action")}
      </Button>
    </form>
  );
}

/**
 * 作废确认框里的退款信息：金额、退款号与网关状态（涉及资金的操作必须
 * 二次确认，MASTER.md 第 7 节）。抽成导出的展示组件：静态渲染测试没有
 * jsdom，弹窗要靠浏览器事件才打开，直接渲染它断言 <dt>/<dd>。
 */
export function VoidConfirmDetails({
  target,
  lang,
}: {
  target: FailedRefundRow;
  lang: "en" | "zh-CN";
}) {
  return (
    <dl className="flex flex-col gap-1 rounded-control bg-muted p-3 text-sm">
      <div className="flex gap-3">
        <dt className="shrink-0 text-muted-foreground">
          {t(lang, "operator.refundRegistration.form.entryAmount")}
        </dt>
        <dd className="tabular-nums font-semibold">
          <Money cents={target.amount} lang={lang} />
        </dd>
      </div>
      <div className="flex gap-3">
        <dt className="shrink-0 text-muted-foreground">
          {t(lang, "operator.refundRegistration.confirm.refundId")}
        </dt>
        <dd className="break-all font-semibold">{target.refundId}</dd>
      </div>
      <div className="flex gap-3">
        <dt className="shrink-0 text-muted-foreground">
          {t(lang, "operator.refundRegistration.failed.confirm.status")}
        </dt>
        <dd className="font-semibold">{failedStatusLabel(target.status, lang)}</dd>
      </div>
    </dl>
  );
}

/**
 * 作废确认框的框体：表单级错误（Alert）、退款信息与原因输入。抽成导出的
 * 展示组件（同 VoidConfirmDetails）：静态渲染测试打不开弹窗，直接渲染它
 * 按元素断言错误落在 Alert 还是原因字段下。
 */
export function VoidConfirmBody({
  target,
  lang,
  formError,
  reasonError,
  submitting,
  reason = "",
  onReasonChange = () => {},
}: {
  target: FailedRefundRow;
  lang: "en" | "zh-CN";
  formError: string | undefined;
  reasonError: string | undefined;
  submitting: boolean;
  reason?: string;
  onReasonChange?: (reason: string) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      {formError ? <Alert tone="destructive">{formError}</Alert> : null}
      <VoidConfirmDetails target={target} lang={lang} />
      <Field
        label={t(lang, "operator.refundRegistration.form.reason")}
        error={reasonError}
        disabled={submitting}
      >
        {(control) => (
          <Input
            {...control}
            name="reason"
            type="text"
            maxLength={MAX_REJECTION_REASON_LENGTH}
            autoComplete="off"
            value={reason}
            onChange={(event) => onReasonChange(event.target.value)}
          />
        )}
      </Field>
    </div>
  );
}

/**
 * 作废确认框：确认信息、原因输入与确认 / 取消。只在选中某一行时挂载
 * （同 RegistrationForm 的匿名 fetcher：每次打开都是全新实例，上一次的
 * 原因和错误不串到下一次）。原因必填在前端挡（同登记表单）；确认提交
 * 后框留在原地——服务端拒绝的错误显示在框内，成功时父组件按 fetcher
 * 的 idle + null 关框并显示成功提示。
 */
function VoidConfirmDialog({
  target,
  lang,
  submitting,
  serverReasonError,
  serverFormError,
  attempted,
  onSubmit,
  onDismiss,
}: {
  target: FailedRefundRow;
  lang: "en" | "zh-CN";
  submitting: boolean;
  /** 服务端落在原因字段下的错误（field=reason）。 */
  serverReasonError: string | undefined;
  /** 服务端的表单级错误。 */
  serverFormError: string | undefined;
  /** 本次打开是否已发起过提交：fetcher.data 在区块层跨打开存活，没
   *  提交过的新弹框不显示上一次的错误。 */
  attempted: boolean;
  onSubmit: (reason: string) => void;
  onDismiss: () => void;
}) {
  // 受控的原因输入：ConfirmDialog 的确认按钮点下后会重挂弹窗（见下），
  // 只有不放在弹窗子树里的 state 才带得住已填的原因。
  const [reason, setReason] = useState("");
  // 首次确认时前端查出的原因必填错误（服务端还没见到这次提交）。
  const [clientReasonError, setClientReasonError] = useState<
    string | undefined
  >(undefined);
  const reasonError =
    clientReasonError ?? (attempted ? serverReasonError : undefined);
  const formError = attempted ? serverFormError : undefined;
  // ConfirmDialog 的确认按钮点下后会在组件里无条件 close()。这里要
  // 「框留在原地」：置 ref，onOpenChange(false) 里 bump key 重挂一个新
  // 弹窗顶回去（open 恒为 true，重挂即重新 showModal）。取消 / Esc 与
  // 提交结束后的关框都走父组件的 onDismiss / 卸载，不经这条路径。
  const blockCloseRef = useRef(false);
  const [nonce, setNonce] = useState(0);

  return (
    <ConfirmDialog
      key={nonce}
      open
      onOpenChange={(next) => {
        if (next) {
          return;
        }
        if (blockCloseRef.current) {
          // 确认触发的 close：框留在原地（前端必填错误或提交进行中）。
          blockCloseRef.current = false;
          setNonce((n) => n + 1);
          return;
        }
        if (submitting) {
          // 提交进行中不允许关（Esc / 取消）：结果还没回来，错误与成功
          // 都要以这个框为落点。
          setNonce((n) => n + 1);
          return;
        }
        onDismiss();
      }}
      title={t(lang, "operator.refundRegistration.failed.confirm.title")}
      confirmLabel={t(
        lang,
        "operator.refundRegistration.failed.confirm.button",
      )}
      cancelLabel={t(lang, "common.ui.cancel")}
      onConfirm={() => {
        if (reason.trim() === "") {
          blockCloseRef.current = true;
          setClientReasonError(
            t(lang, "operator.refundRegistration.form.reasonRequired"),
          );
          return;
        }
        setClientReasonError(undefined);
        blockCloseRef.current = true;
        onSubmit(reason);
      }}
    >
      <VoidConfirmBody
        target={target}
        lang={lang}
        formError={formError}
        reasonError={reasonError}
        submitting={submitting}
        reason={reason}
        onReasonChange={(next) => {
          setReason(next);
          // 填了原因就撤掉上次确认留下的前端必填提示，不等下次确认。
          setClientReasonError(undefined);
        }}
      />
    </ConfirmDialog>
  );
}

/**
 * 「失败的退款」区块（#2371）：表格 + 作废确认框 + 成功提示。fetcher 放
 * 在区块层：成功是 idle + data 为 null（data(null)），此时 loader 已因
 * 重验证少这一行——关框、显示成功提示；服务端拒绝时框留在原地显示错误。
 * 行内登记表单（#3057）走整页 POST，错误从 useActionData 来，按下发的
 * ledgerEntryId 只落提交那一行；它的成功是 302 回本页，fetcher.data 仍
 * 是 null 不会出现，作废成功提示不受影响。
 */
function FailedRefundsSection({
  rows,
  lang,
  jobId,
}: {
  rows: FailedRefundRow[];
  lang: "en" | "zh-CN";
  jobId: string;
}) {
  const fetcher = useFetcher<typeof action>();
  // 线下转账登记的错误（普通 <form> 整页提交后 actionData 在路由层）。
  const offlineTransfer = offlineTransferResultOf(useActionData<typeof action>());
  // 正在作废的行（弹框开着）；null 关框。
  const [target, setTarget] = useState<FailedRefundRow | null>(null);
  // 作废成功提示（这一行已因 loader 重验证从列表消失）。
  const [voided, setVoided] = useState(false);
  // 本次打开是否已发起过提交：见 VoidConfirmDialog 的 attempted。
  const [attempted, setAttempted] = useState(false);
  const submitting = fetcher.state !== "idle";
  const { reasonError: serverReasonError, formError } = voidFormErrors(
    voidResultOf(fetcher.data),
    lang,
  );

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data === null) {
      setTarget(null);
      setVoided(true);
    }
  }, [fetcher.state, fetcher.data]);

  return (
    <Card>
      <CardTitle>{t(lang, "operator.refundRegistration.failed.title")}</CardTitle>
      {voided && (
        <div className="mt-3">
          <Alert tone="success">
            {t(lang, "operator.refundRegistration.failed.success")}
          </Alert>
        </div>
      )}
      <div className="mt-3">
        <FailedRefundsTable
          rows={rows}
          lang={lang}
          busy={submitting}
          jobId={jobId}
          offlineTransfer={offlineTransfer}
          onVoid={(row) => {
            setTarget(row);
            setVoided(false);
            setAttempted(false);
          }}
        />
      </div>
      {target !== null && (
        <VoidConfirmDialog
          target={target}
          lang={lang}
          submitting={submitting}
          serverReasonError={serverReasonError}
          serverFormError={formError}
          attempted={attempted}
          onSubmit={(reason) => {
            setAttempted(true);
            // action 要显式给 "."（提交到本路由）：不指定 action 时解析不
            // 出目标，POST 发不出去（同登记表单）。
            fetcher.submit(
              {
                intent: "void",
                ledgerEntryId: target.ledgerEntryId,
                refundId: target.refundId,
                reason,
                confirmed: "yes",
              },
              { method: "post", action: "." },
            );
          }}
          onDismiss={() => setTarget(null)}
        />
      )}
    </Card>
  );
}

/**
 * 「线下转账登记」区块（#3057）：已登记的记录表 + 保存成功提示（
 * ?saved=offlineTransfer，整页 302 回来时带上）。#3345 起双布局：桌面
 * 的 DataTable 原样包进 hidden md:block，同一批行在 md:hidden 的手机
 * 卡片里再渲染一份（六列在 393 / 412 宽下要横滚，金额列被裁）。
 */
export function OfflineTransfersSection({
  rows,
  lang,
  saved,
  error,
}: {
  rows: OfflineTransferRow[];
  lang: "en" | "zh-CN";
  saved: boolean;
  /** 提交那一行已不在 Failed refunds（如双击第二次回 alreadyRecorded）时
   *  的错误提示：行内表单没处落，挂在本区块。 */
  error?: string;
}) {
  const columns: DataTableColumn<OfflineTransferRow>[] = [
    {
      key: "amount",
      header: t(lang, "operator.refundRegistration.offlineTransfer.column.amount"),
      align: "right",
      // 金额不折行（#2992），同 RegistrationTable。
      render: (row) => (
        <span className="whitespace-nowrap">
          <Money cents={row.amount} lang={lang} />
        </span>
      ),
    },
    {
      key: "transferDate",
      header: t(
        lang,
        "operator.refundRegistration.offlineTransfer.column.transferDate",
      ),
      render: (row) => (
        <span className="whitespace-nowrap tabular-nums">{row.transferDate}</span>
      ),
    },
    {
      key: "bankReference",
      header: t(
        lang,
        "operator.refundRegistration.offlineTransfer.column.bankReference",
      ),
      // 自由文本列单行截断、悬停看全文（#3672）：bankReference 上限 50 字、
      // note 上限 2000 字，不折行的长串会把 6 列表的 min-content 宽撑出
      // 1440 视口（#3669 同款修法）。
      truncate: true,
      title: (row) => row.bankReference,
      render: (row) => row.bankReference,
    },
    {
      key: "note",
      header: t(lang, "operator.refundRegistration.offlineTransfer.column.note"),
      truncate: true,
      title: (row) => row.note,
      render: (row) => row.note,
    },
    {
      key: "operator",
      header: t(
        lang,
        "operator.refundRegistration.offlineTransfer.column.operator",
      ),
      render: (row) => row.operatorName,
    },
    {
      key: "at",
      header: t(lang, "operator.refundRegistration.offlineTransfer.column.at"),
      render: (row) => (
        <span className="whitespace-nowrap tabular-nums">{row.at}</span>
      ),
    },
  ];

  return (
    <Card>
      <CardTitle>
        {t(lang, "operator.refundRegistration.offlineTransfer.title")}
      </CardTitle>
      {error !== undefined && (
        <div className="mt-3">
          <Alert tone="destructive">{error}</Alert>
        </div>
      )}
      {saved && (
        <div className="mt-3">
          <Alert tone="success">
            {t(lang, "operator.refundRegistration.offlineTransfer.success")}
          </Alert>
        </div>
      )}
      <div className="mt-3">
        {/* 空表不渲染表格（#3340）：六列表头在 393 / 412 宽下比容器宽，空态
            放进 colSpan 单元格会随表格横滚、被裁掉一截；直接显示空态。 */}
        {rows.length === 0 ? (
          <EmptyState
            icon={<Banknote size={24} />}
            title={t(lang, "operator.refundRegistration.offlineTransfer.empty")}
          />
        ) : (
          <>
            <div className="hidden md:block">
              <DataTable
                columns={columns}
                rows={rows}
                getRowKey={(row) => row.ledgerEntryId}
              />
            </div>
            {/* 手机卡片（#3345）：每条登记一张卡，字段与表格六列一一对应，
                金额沿用表格的 nowrap + 右对齐，不再随表头横滚。写法同
                RegistrationTable 的 #3305。 */}
            <ul className="flex flex-col gap-3 md:hidden">
              {rows.map((row) => (
                <li key={row.ledgerEntryId}>
                  <Card>
                    <div className="flex items-start justify-between gap-3">
                      {/* 银行流水号是自由文本，无断点长串用 break-all 在
                          卡片宽度内折行，不溢出（同失败退款卡的退款号）。 */}
                      <span className="min-w-0 break-all font-semibold">
                        {row.bankReference}
                      </span>
                      <span className="shrink-0 text-sm tabular-nums text-muted-foreground">
                        {row.transferDate}
                      </span>
                    </div>
                    <dl className="mt-2 flex flex-col gap-1.5">
                      <div className="flex items-baseline justify-between gap-3">
                        <dt className="min-w-0 text-sm text-muted-foreground">
                          {t(
                            lang,
                            "operator.refundRegistration.offlineTransfer.column.amount",
                          )}
                        </dt>
                        <dd className="shrink-0 whitespace-nowrap font-semibold tabular-nums">
                          <Money cents={row.amount} lang={lang} />
                        </dd>
                      </div>
                      <div className="flex items-baseline justify-between gap-3">
                        <dt className="min-w-0 text-sm text-muted-foreground">
                          {t(
                            lang,
                            "operator.refundRegistration.offlineTransfer.column.note",
                          )}
                        </dt>
                        {/* 备注是选填自由文本（最长 500 字，可无空格），
                            wrap-anywhere 在卡片宽度内折行，不撑出横滚。 */}
                        <dd className="min-w-0 wrap-anywhere">{row.note}</dd>
                      </div>
                      <div className="flex items-baseline justify-between gap-3">
                        <dt className="min-w-0 text-sm text-muted-foreground">
                          {t(
                            lang,
                            "operator.refundRegistration.offlineTransfer.column.operator",
                          )}
                        </dt>
                        <dd className="min-w-0">{row.operatorName}</dd>
                      </div>
                      <div className="flex items-baseline justify-between gap-3">
                        <dt className="min-w-0 text-sm text-muted-foreground">
                          {t(
                            lang,
                            "operator.refundRegistration.offlineTransfer.column.at",
                          )}
                        </dt>
                        <dd className="shrink-0 whitespace-nowrap tabular-nums">
                          {row.at}
                        </dd>
                      </div>
                    </dl>
                  </Card>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </Card>
  );
}

export default function OperatorRefundRegistrationPage() {
  const { lang, jobId, jobTitle, entries, failedRefunds, offlineTransfers, savedOfflineTransfer } =
    useLoaderData<typeof loader>();
  // 线下转账被拒但提交那一行已离开 Failed refunds（双击第二次回
  // alreadyRecorded 等）：错误改在登记区块显示，不让它无处落。
  const offlineTransferResult = offlineTransferResultOf(
    useActionData<typeof action>(),
  );
  const orphanOfflineTransferError =
    offlineTransferResult !== undefined &&
    !failedRefunds.some(
      (row) => row.ledgerEntryId === offlineTransferResult.ledgerEntryId,
    )
      ? offlineTransferErrorMessage(
          lang,
          offlineTransferResult.error,
          offlineTransferResult.field,
        )
      : undefined;
  // 表单卡片里正在登记的分录；null 关卡片。
  const [selected, setSelected] = useState<EntryRow | null>(null);
  // 登记成功提示（分录列表已因 loader 重验证少一条）。
  const [registered, setRegistered] = useState(false);
  // 登记提交是否进行中：提交期间表格各行的「登记退款」按钮全部禁用
  // （#2196）。状态只来自登记表单自己的上报（#2321）：以后页面或
  // shell 加了别的 fetcher，它非 idle 时行按钮也不会连带禁用；busy
  // 期间行按钮禁用、表单卡片也没有关闭入口，提交途中表单不会卸载，
  // 表单上报的进行中状态不会中途丢。
  const [busy, setBusy] = useState(false);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={jobTitle}
        description={t(lang, "operator.refundRegistration.description")}
        actions={
          <Link
            to={`/operator/jobs/${jobId}`}
            className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
          >
            {t(lang, "operator.refundRegistration.backToJob")}
          </Link>
        }
      />
      <Card>
        <CardTitle>{t(lang, "operator.refundRegistration.title")}</CardTitle>
        {/* #2139：提示按分录分别退款，金额要含平台服务费那条分录，别把
            整单金额一次退掉；#2309：原路径与拆分路径的应登口径分开讲。 */}
        <div className="mt-3">
          <Alert tone="info">
            {t(lang, "operator.refundRegistration.hint")}
          </Alert>
        </div>
        {registered && (
          <div className="mt-3">
            <Alert tone="success">
              {t(lang, "operator.refundRegistration.success")}
            </Alert>
          </div>
        )}
        <div className="mt-3">
          <RegistrationTable
            entries={entries}
            lang={lang}
            busy={busy}
            onSelect={(row) => {
              setSelected(row);
              setRegistered(false);
            }}
          />
        </div>
      </Card>
      {/* 失败的退款区块（#2371）：作废后这一行从列表消失，下一轮派发
          会把分录重新当待登记。 */}
      <FailedRefundsSection rows={failedRefunds} lang={lang} jobId={jobId} />
      {/* 线下转账登记区块（#3057）：登记成功的分录从 Failed refunds 消失
          （存储层排除），在这里列出。 */}
      <OfflineTransfersSection
        rows={offlineTransfers}
        lang={lang}
        saved={savedOfflineTransfer}
        error={orphanOfflineTransferError}
      />
      {/* 登记表单卡片：分录从列表消失（登记成功）后 selected 一起关掉。 */}
      {selected !== null && (
        <Card>
          <CardTitle>
            {t(lang, "operator.refundRegistration.form.title")}
          </CardTitle>
          <div className="mt-3">
            {/* key：换一条分录就换一个表单实例，上一条的错误提示和已填的
                退款号不串到下一条（#2160 代理验收）。 */}
            <RegistrationForm
              key={selected.id}
              entry={selected}
              lang={lang}
              onSubmittingChange={setBusy}
              onDone={() => {
                setSelected(null);
                setRegistered(true);
              }}
            />
          </div>
        </Card>
      )}
    </div>
  );
}
