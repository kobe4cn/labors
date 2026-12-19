// /operator/jobs/:jobId/refunds（#2094，#1995 拆 4/5）：财务 Operator 的
// 网关外退款登记页。网关外退款是财务在 Stripe 后台手工退的款（#2139 补充：
// 整单退款在账本里是两条分录——工单价格一条、平台服务费一条，要按分录
// 逐条退、一笔退款对应一条分录），退完把 Stripe 退款号登记回来，派发
// 对账才能把这条例入已退。列表来自 listRegistrableRefundEntries（有网关
// 记录的分录不出现，拆分路径的分录登满才消失），登记走
// registerExternalRefund（core 里查网关、锁，原路径写 gateway_refunds、
// 拆分路径按 PaymentIntent 逐笔写 gateway_refund_parts，外加审计）。
// #2309：拆分路径的分录在表格、表单摘要与确认框里显示已登记 / 剩余
// 金额，金额不符的提示按 entry.path 选口径。财务门禁（ADR 0006）：布局 loader 只
// 挡非 Operator，这里 loader / action 都自己 requireOperator(request,
// "finance")；普通运营访问 403。
import { useEffect, useState } from "react";
import {
  data,
  Link,
  useFetcher,
  useLoaderData,
} from "react-router";
import type { Route } from "./+types/operator.jobs.$jobId.refunds";

import { commandsFor } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import { isRefundRegistrationError } from "../core/marketplace/refund-registration";
import { getServerMarketplace } from "../core/marketplace.server";
import type { Cents } from "../core/money";
import type { RefundEntrySource } from "../core/ports";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { parseStrictText } from "../form-text";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { singleString } from "../operator/category-form";
import { loadOperatorJobDetail } from "../operator/job-detail";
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
  );
  if (detail === undefined) {
    throw data(null, { status: 404 });
  }
  const commands = commandsFor(user, getServerMarketplace());
  const entries = await commands.listRegistrableRefundEntries(params.jobId);
  return {
    lang,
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
  const commands = commandsFor(user, getServerMarketplace());
  try {
    await commands.registerExternalRefund(
      params.jobId,
      ledgerEntryId,
      refundId,
      reason.text,
      acceptShortfall,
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

/** 拆分路径分录的已登记 / 剩余金额（#2309），表格金额格与表单摘要共用；
 * 原路径不渲染（一次登满，已登记恒为 0，显示了只是噪音）。 */
function SplitAmounts({ entry, lang }: { entry: EntryRow; lang: "en" | "zh-CN" }) {
  if (entry.path !== "split") {
    return null;
  }
  return (
    <dl className="mt-1 flex flex-col gap-0.5 text-xs text-muted-foreground">
      <div className="flex justify-end gap-2">
        <dt>{t(lang, "operator.refundRegistration.registered")}</dt>
        <dd className="tabular-nums">
          <Money cents={entry.registeredAmount} lang={lang} />
        </dd>
      </div>
      <div className="flex justify-end gap-2">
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

/** 分录摘要的本地化标签：SECURED: 出资是工单价格、FEE 出资是平台服务费
 * （判定在 Repository 的 refundEntrySource，#2196）。表格、表单摘要与
 * 确认框都用这一个来源，不显示账本 memo 原文。 */
function sourceLabel(source: RefundEntrySource, lang: "en" | "zh-CN"): string {
  return t(
    lang,
    source === "serviceFee" ? "common.term.serviceFee" : "common.term.jobPrice",
  );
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
 * 断言，不靠浏览器事件。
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
      render: (row) => (
        <>
          <Money cents={row.amount} lang={lang} />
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

  return (
    <DataTable
      columns={columns}
      rows={entries}
      getRowKey={(row) => row.id}
      empty={
        <EmptyState
          icon={<Banknote size={24} />}
          title={t(lang, "operator.refundRegistration.empty")}
          description={t(lang, "operator.refundRegistration.emptyDescription")}
        />
      }
    />
  );
}

export default function OperatorRefundRegistrationPage() {
  const { lang, jobId, jobTitle, entries } = useLoaderData<typeof loader>();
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
