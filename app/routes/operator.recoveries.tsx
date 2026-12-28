// Operator Recovery 处理页（#1026，ADR 0012）：列出欠款余额 > 0 的
// Worker（以 RECOVERY:<workerId> 科目的负余额为准，listRecoveries 一次
// 读账本与处理记录，不按「待处理」的单判断），每行可核销 / 登记收回
//（金额 + 原因）或标为催收中（原因，只写记录不记账）。财务门禁
//（ADR 0006）：布局 loader 只挡非 Operator，这里 loader / action 都自己
// requireOperator(request, "finance")。金额与余额的判断在 core 的
// exclusive("payout") 锁内重读余额后做，路由层不预查余额——并发超额由
// core 返回 409，页面过期靠刷新提示兜底。
import { useEffect, useState } from "react";
import { data, useFetcher, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.recoveries";

import { commandsFor } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import type { AuditAction, AuditEntry } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import {
  isRecoveryActionError,
  type RecoveryAction,
} from "../core/recovery-actions";
import { getServerMarketplace } from "../core/marketplace.server";
import type { Cents } from "../core/money";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { parseStrictText } from "../form-text";
import { rejectCrossSitePost } from "../http.server";
import { singleString } from "../operator/category-form";
import { loadUserNames } from "../operator/user-names";
import { t } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { Drawer } from "../ui/drawer";
import { EmptyState } from "../ui/empty-state";
import { Field, Input } from "../ui/field";
import { Scale } from "../ui/icons";
import { Money } from "../ui/money";
import { MoneyInput } from "../ui/money-input";
import { PageHeader } from "../ui/page-header";

/** loader 下发给组件的一行：最新处理的时间展示串在服务端拼好，金额仍
 *  下发 cents，由组件的 Money 统一加 NZ$ 前缀。Worker 名的取法（#1689）
 *  与打款页共用 helper（displayName → 种子预置名 → id 本身），行上的
 *  Worker id 去重后一次批量取回，查库次数不随 Worker 数增长；不显示
 *  手机号等隐私字段。 */
type RecoveryRow = {
  workerId: string;
  workerName: string;
  outstanding: Cents;
  latest: {
    kind: "write_off" | "collection" | "collecting";
    amount: Cents | null;
    reason: string;
    at: string;
  } | null;
};

export async function loader({ request }: Route.LoaderArgs) {
  const user = await requireOperator(request, "finance");
  const lang = await getLang(request);
  const commands = commandsFor(user, getServerMarketplace());
  const recoveries = await commands.listRecoveries();
  // Worker 名的取法（#1689）：displayName → 种子预置名 → id 本身，与
  // 打款页共用 helper；欠款 Worker 的 id 去重后一次批量取回。
  const workerName = await loadUserNames(
    getServerRepository(),
    recoveries.map((recovery) => recovery.workerId),
    lang,
  );
  return {
    lang,
    rows: recoveries.map((recovery) => ({
      workerId: recovery.workerId,
      workerName: workerName(recovery.workerId),
      outstanding: recovery.outstanding,
      latest: recovery.latest
        ? {
            kind: recovery.latest.kind,
            amount: recovery.latest.amount,
            reason: recovery.latest.reason,
            at: formatDateTime(recovery.latest.at, lang),
          }
        : null,
    })),
  };
}

/** action 返回的错误码：core 的 RecoveryActionError 六个 code，加路由
 *  层 parseStrictText 的三个 reason 错误（field = reason）。组件按它
 *  映射提示文案（operator.recoveries.error.* / form.reason*）。 */
const RECOVERY_FORM_ERRORS = [
  "invalid_amount",
  "exceeds_outstanding",
  "no_outstanding",
  "invalid_reason",
  "invalid_kind",
  "invalid_worker",
  "required",
  "invalidCharacters",
  "tooLong",
] as const;

export type RecoveryFormError = (typeof RECOVERY_FORM_ERRORS)[number];

type RecoveryFormResult = {
  error: RecoveryFormError;
  field?: "amount" | "reason";
};

/** actionData 过了序列化，error 只能当 string 读：字典外的值（正常不
 *  会出现）回落到无提示，不让页面 500（同 operator.payouts.tsx #226）。 */
function formResultOf(actionData: unknown): RecoveryFormResult | undefined {
  if (typeof actionData !== "object" || actionData === null) {
    return undefined;
  }
  if (!("error" in actionData) || typeof actionData.error !== "string") {
    return undefined;
  }
  const raw = actionData as { error: string; field?: unknown };
  if (!(RECOVERY_FORM_ERRORS as readonly string[]).includes(raw.error)) {
    return undefined;
  }
  const error = raw.error as RecoveryFormError;
  const field =
    raw.field === "reason" || raw.field === "amount" ? raw.field : undefined;
  return field === undefined ? { error } : { error, field };
}

/** Recovery 三个 intent 共用的审计条目（#3282，ADR 0027）：操作人是当前
 *  Operator，主体是 Worker，对象是命令返回的处理记录 id，范围是平台
 *  （scope 为 null）。只放 ID 与理由：金额不进审计。 */
function recoveryAuditEntry(
  action: AuditAction,
  operatorId: string,
  r: RecoveryAction,
  reasonText: string,
): AuditEntry {
  return {
    actor: { kind: "user", userId: operatorId },
    action,
    subject: { type: "user", id: r.workerId },
    object: { type: "recovery", id: r.id },
    scopeOrganizationId: null,
    reason: reasonText,
  };
}

export async function action({ request }: Route.ActionArgs) {
  // 检查顺序固定：跨站 → 权限 → 表单 → core，任何拒绝都发生在写库之前。
  // 403 要 throw 交给 root ErrorBoundary：return 裸 Response 会变成
  // actionData，组件里取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireOperator(request, "finance");
  const form = await readFormData(request);
  // intent 值严格相等且恰好一个：空串、大小写变体、重复键一律 400
  //（写法同 operator.credentials.tsx）。
  const intents = form.getAll("intent");
  const rawIntent = intents.length === 1 ? intents[0] : undefined;
  const intent =
    rawIntent === "write_off" || rawIntent === "collection" || rawIntent === "collecting"
      ? rawIntent
      : undefined;
  if (intent === undefined) {
    return data({ error: "invalid_kind" } satisfies RecoveryFormResult, {
      status: 400,
    });
  }
  // 原因先在路由层清洗（parseStrictText，与 core 的 parseRecoveryReason
  // 同一判定，#3125 起两层规则一致），失败直接 400 加字段错误，不进
  // core、不进锁。表单里的非字符串值（File、重复键）按空串处理。
  const reason = parseStrictText(
    singleString(form, "reason") ?? "",
    MAX_REJECTION_REASON_LENGTH,
  );
  if ("error" in reason) {
    return data(
      { error: reason.error, field: "reason" } satisfies RecoveryFormResult,
      { status: 400 },
    );
  }
  const workerId = singleString(form, "workerId") ?? "";
  const commands = commandsFor(user, getServerMarketplace());
  try {
    if (intent === "collecting") {
      // 催收中只是标记（ADR 0012）：不读表单的 amount——表单上也没有
      // 这个输入框，core 的 collecting 分支同样忽略金额。
      // 审计（#3282，ADR 0027）：处理记录、账本条目（如有）与审计行走
      // runAudited 的同一环境事务——processRecovery 在事务里取事务级
      // advisory 锁（#3267），命令被拒（无欠款、超额、原因不合法）时
      // fn 抛错，一行不落。
      await getServerAuditLog().runAudited(
        (r) => [
          recoveryAuditEntry("recovery.markCollecting", user.id, r, reason.text),
        ],
        () => commands.markRecoveryCollecting(workerId, reason.text),
      );
    } else if (intent === "write_off") {
      // 金额传「元」十进制字符串，由 core 在锁内校验（格式与余额）。
      await getServerAuditLog().runAudited(
        (r) => [recoveryAuditEntry("recovery.writeOff", user.id, r, reason.text)],
        () =>
          commands.writeOffRecovery(
            workerId,
            singleString(form, "amount") ?? "",
            reason.text,
          ),
      );
    } else {
      await getServerAuditLog().runAudited(
        (r) => [recoveryAuditEntry("recovery.collect", user.id, r, reason.text)],
        () =>
          commands.collectRecovery(
            workerId,
            singleString(form, "amount") ?? "",
            reason.text,
          ),
      );
    }
    return data(null);
  } catch (error) {
    // core 的业务拒绝（含并发超额 / 已处理完）：4xx + 错误码，处理记录
    // 与账本都没落；并发抢锁的后到者也走这里。其他错误照常抛。
    if (isRecoveryActionError(error)) {
      if (
        error.code === "no_outstanding" ||
        error.code === "exceeds_outstanding"
      ) {
        return data(
          { error: error.code } satisfies RecoveryFormResult,
          { status: 409 },
        );
      }
      // 金额 / 原因的错误挂到对应字段下显示，其余作为表单级提示。
      if (error.code === "invalid_amount") {
        return data(
          { error: error.code, field: "amount" } satisfies RecoveryFormResult,
          { status: 400 },
        );
      }
      if (error.code === "invalid_reason") {
        return data(
          { error: error.code, field: "reason" } satisfies RecoveryFormResult,
          { status: 400 },
        );
      }
      return data(
        { error: error.code } satisfies RecoveryFormResult,
        { status: 400 },
      );
    }
    throw error;
  }
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: t(loaderData.lang, "operator.recoveries.metaTitle") }];
}

/** 原因字段的错误文案：路由层 parseStrictText 的三类加 core 防御性的
 *  invalid_reason（路由层已挡，正常到不了 core 这条）。 */
function reasonErrorMessage(lang: "en" | "zh-CN", error: string): string {
  if (error === "tooLong") {
    return t(lang, "operator.recoveries.form.reasonTooLong");
  }
  if (error === "invalidCharacters") {
    return t(lang, "operator.recoveries.form.reasonInvalidCharacters");
  }
  return t(lang, "operator.recoveries.form.reasonRequired");
}

/** 表单级错误文案（金额 / 原因的错误正常挂在字段下，缺 field 时兜底）。
 *  switch 显式映射，不拼模板键：路由层 reason 三类没有 error.* 键。 */
function formErrorMessage(
  lang: "en" | "zh-CN",
  error: RecoveryFormError,
): string {
  switch (error) {
    case "invalid_amount":
      return t(lang, "operator.recoveries.error.invalid_amount");
    case "invalid_reason":
    case "required":
      return t(lang, "operator.recoveries.error.invalid_reason");
    case "invalidCharacters":
      return t(lang, "operator.recoveries.form.reasonInvalidCharacters");
    case "tooLong":
      return t(lang, "operator.recoveries.form.reasonTooLong");
    case "exceeds_outstanding":
      return t(lang, "operator.recoveries.error.exceeds_outstanding");
    case "no_outstanding":
      return t(lang, "operator.recoveries.error.no_outstanding");
    case "invalid_worker":
      return t(lang, "operator.recoveries.error.invalid_worker");
    case "invalid_kind":
      return t(lang, "operator.recoveries.error.invalid_kind");
  }
}

/** 抽屉里的一个处理表单：每种处理各一个 fetcher，提交互不影响；错误
 *  就近显示（金额 / 原因在字段下，其余在表单上方）。提交成功（action
 *  返回 data(null)）后关抽屉，让列表刷新后的余额与最新处理露出来。 */
function RecoveryActionForm({
  workerId,
  intent,
  lang,
  withAmount,
  submitLabel,
  onDone,
}: {
  workerId: string;
  intent: "write_off" | "collection" | "collecting";
  lang: "en" | "zh-CN";
  /** 只有核销 / 收回有金额输入框；催收中没有，action 也不读。 */
  withAmount: boolean;
  submitLabel: string;
  onDone: () => void;
}) {
  const fetcher = useFetcher<typeof action>();
  const submitting = fetcher.state !== "idle";
  const result = formResultOf(fetcher.data);
  const reasonError =
    result?.field === "reason" ? reasonErrorMessage(lang, result.error) : undefined;
  const amountError =
    result?.field === "amount"
      ? t(lang, "operator.recoveries.error.invalid_amount")
      : undefined;
  const formError =
    result !== undefined && result.field === undefined
      ? formErrorMessage(lang, result.error)
      : undefined;
  // fetcher.data 初始为 undefined，成功是 null：idle + null 即成功。
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data === null) {
      onDone();
    }
  }, [fetcher.state, fetcher.data, onDone]);

  return (
    <fetcher.Form method="post" action="." className="flex flex-col gap-3">
      <input type="hidden" name="workerId" value={workerId} />
      <input type="hidden" name="intent" value={intent} />
      {formError ? <Alert tone="destructive">{formError}</Alert> : null}
      {withAmount ? (
        <Field
          label={t(lang, "operator.recoveries.form.amount")}
          error={amountError}
          disabled={submitting}
        >
          {(control) => (
            <MoneyInput
              {...control}
              name="amount"
              autoComplete="off"
              required
            />
          )}
        </Field>
      ) : null}
      <Field
        label={t(lang, "operator.recoveries.form.reason")}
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
            required
          />
        )}
      </Field>
      <Button
        type="submit"
        loading={submitting}
        loadingLabel={t(lang, "operator.recoveries.form.saving")}
      >
        {submitLabel}
      </Button>
    </fetcher.Form>
  );
}

export default function OperatorRecoveriesPage() {
  const { lang, rows } = useLoaderData<typeof loader>();
  // 抽屉里正在处理的行；null 关抽屉。表单成功的 onDone 也走 setSelected。
  const [selected, setSelected] = useState<RecoveryRow | null>(null);
  const close = () => setSelected(null);

  const columns: DataTableColumn<RecoveryRow>[] = [
    {
      key: "workerName",
      header: t(lang, "operator.recoveries.column.worker"),
      render: (row) => row.workerName,
    },
    {
      key: "outstanding",
      header: t(lang, "operator.recoveries.column.outstanding"),
      align: "right",
      render: (row) => <Money cents={row.outstanding} lang={lang} />,
    },
    {
      key: "latest",
      header: t(lang, "operator.recoveries.column.latest"),
      render: (row) =>
        row.latest === null ? (
          <span className="text-muted-foreground">
            {t(lang, "operator.recoveries.placeholder")}
          </span>
        ) : (
          <span className="flex flex-col">
            <span>
              {t(lang, `operator.recoveries.kind.${row.latest.kind}`)}
              {row.latest.amount !== null ? (
                <span className="tabular-nums">
                  {" "}
                  <Money cents={row.latest.amount} lang={lang} />
                </span>
              ) : null}
            </span>
            <span className="whitespace-nowrap text-muted-foreground">
              {row.latest.at}
            </span>
            <span>{row.latest.reason}</span>
          </span>
        ),
    },
    {
      key: "actions",
      header: t(lang, "operator.recoveries.column.actions"),
      render: (row) => (
        <Button
          type="button"
          variant="secondary"
          onClick={() => setSelected(row)}
        >
          {t(lang, "operator.recoveries.action")}
        </Button>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.recoveries.title")}
        description={t(lang, "operator.recoveries.description")}
      />
      <DataTable
        columns={columns}
        rows={rows}
        getRowKey={(row) => row.workerId}
        empty={
          <EmptyState
            icon={<Scale size={24} />}
            title={t(lang, "operator.recoveries.empty")}
            description={t(lang, "operator.recoveries.emptyDescription")}
          />
        }
      />
      {/* 处理抽屉：核销 / 收回（金额 + 原因）与催收中（原因）三个表单
          各自独立提交；抽屉顶部显示行上看到的余额，并发变化后 core 会
          以 409 拒绝，提示刷新。Esc 和关闭按钮都走 dialog 的 close
          路径（同 payouts 的抽屉）。 */}
      <Drawer
        open={selected !== null}
        title={t(lang, "operator.recoveries.drawer.title")}
        onClose={close}
        closeLabel={t(lang, "common.ui.close")}
      >
        {selected ? (
          <div className="flex flex-col gap-6">
            <p className="flex items-center justify-between border-b border-border pb-3 text-sm font-semibold">
              <span>{t(lang, "operator.recoveries.drawer.outstanding")}</span>
              <span className="tabular-nums">
                <Money cents={selected.outstanding} lang={lang} />
              </span>
            </p>
            <RecoveryActionForm
              workerId={selected.workerId}
              intent="write_off"
              lang={lang}
              withAmount
              submitLabel={t(lang, "operator.recoveries.form.writeOff")}
              onDone={close}
            />
            <RecoveryActionForm
              workerId={selected.workerId}
              intent="collection"
              lang={lang}
              withAmount
              submitLabel={t(lang, "operator.recoveries.form.collection")}
              onDone={close}
            />
            <RecoveryActionForm
              workerId={selected.workerId}
              intent="collecting"
              lang={lang}
              withAmount={false}
              submitLabel={t(lang, "operator.recoveries.form.collecting")}
              onDone={close}
            />
          </div>
        ) : null}
      </Drawer>
    </div>
  );
}
