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
import {
  data,
  Form,
  Link,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/operator.payouts.$payoutId";

import { commandsFor } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import { isPlausibleId } from "../core/ids";
import { getServerMarketplace } from "../core/marketplace.server";
import type { PayoutLineOutcome, PayoutLineStatus } from "../core/ports";
import {
  isPayoutLineAlreadySettledError,
  isPayoutLineNotFoundError,
  isPayoutResultInputError,
  MAX_BANK_REFERENCE_LENGTH,
  type PayoutBatchResultCounts,
} from "../core/payout-result";
import { readFormData } from "../form.server";
import { t, userNameKey, type Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import { singleString } from "../operator/category-form";
import { loadFinancePayoutBatch } from "../operator/payout-batch.server";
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
import { Banknote } from "../ui/icons";
import { PageHeader } from "../ui/page-header";

/** 一行的转账结果登记（ADR 0015）：每行至多一条（payout_line_results 的
 *  payout_line_id 唯一），操作人与时间的展示串在服务端拼好。 */
type PayoutLineRecordView = {
  outcome: PayoutLineOutcome;
  /** 操作人显示名：userNameKey 的静态映射，不查库（同 operator.payouts.tsx）。 */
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
  const records = await commandsFor(
    user,
    getServerMarketplace(),
  ).listPayoutLineResults(payout.id);
  const recordByLineId = new Map(
    records.map((record) => [record.payoutLineId, record]),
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
          amount: formatNzd(line.amount, lang),
          reference: payoutReference(payout.seq, line.lineNo),
          status: line.status,
          statusLabel: t(lang, `operator.payouts.lineStatus.${line.status}`),
          ...(record === undefined
            ? {}
            : {
                record: {
                  outcome: record.outcome,
                  operatorName: t(lang, userNameKey(record.operatorId)),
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
  "invalidInput",
  "alreadyRecorded",
] as const;

type RecordError = (typeof RECORD_ERRORS)[number];

/** action 的返回：登记被拒（error），或全批登记成功（batchResult：登记数与
 *  跳过数，#1442）。逐行登记成功返回 data(null)。 */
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
    case "invalidInput":
      return t(lang, "operator.payoutBatch.error.invalidInput");
    case "alreadyRecorded":
      return t(lang, "operator.payoutBatch.error.alreadyRecorded");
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

/** 全批登记（#1442，ADR 0015）：只调一次 recordPayoutBatchResult——由它在
 *  一把锁里登记仍是「待转账」的行、跳过已登记过的行并返回登记数与跳过数，
 *  不在路由里逐行循环。全批 intent 不读 lineId，两个表单也互不放对方的
 *  字段：「全批已转账」只带流水号，「全批转账失败」只带原因。 */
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
  try {
    const batchResult = await commandsFor(
      user,
      getServerMarketplace(),
    ).recordPayoutBatchResult(payoutId, {
      outcome: paid ? "paid" : "failed",
      bankReference,
      reason,
    });
    return data({ batchResult } satisfies RecordActionResult);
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
  try {
    await commandsFor(user, getServerMarketplace()).recordPayoutLineResult(
      payoutId,
      { lineId, outcome, bankReference, reason },
    );
  } catch (error) {
    return rejectedData(recordRejection(error, false, reason));
  }
  return data(null);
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

/** 待转账的行的两个登记表单（#1441）：「已转账」只收流水号，「转账失败」
 *  只收原因——已转账带原因 core 判 400，所以两个表单互不放对方的字段。 */
function RecordForms({
  line,
  lang,
  submittingLineId,
}: {
  line: PayoutBatchLineView;
  lang: Lang;
  /** 正在提交的表单带来的 lineId；没有表单在提交时是 null。 */
  submittingLineId: string | null;
}) {
  // 提交中的那一行按钮转圈，其余待转账行的按钮禁用，防重复提交。
  const busy = submittingLineId === line.id;
  const disabled = submittingLineId !== null;
  const savingLabel = t(lang, "operator.payoutBatch.record.saving");
  return (
    <div className="flex min-w-72 flex-col gap-3">
      <Form method="post" className="flex flex-col gap-1">
        <input type="hidden" name="intent" value="line-paid" />
        <input type="hidden" name="lineId" value={line.id} />
        <Field label={t(lang, "operator.payoutBatch.record.referenceInput")}>
          {(control) => (
            <span className="flex gap-2">
              <Input
                {...control}
                name="reference"
                type="text"
                maxLength={MAX_BANK_REFERENCE_LENGTH}
                autoComplete="off"
                className="min-w-0"
              />
              <Button
                type="submit"
                className="shrink-0"
                loading={busy}
                loadingLabel={savingLabel}
                disabled={disabled}
              >
                {t(lang, "operator.payoutBatch.record.paid")}
              </Button>
            </span>
          )}
        </Field>
      </Form>
      <Form method="post" className="flex flex-col gap-1">
        <input type="hidden" name="intent" value="line-failed" />
        <input type="hidden" name="lineId" value={line.id} />
        <Field label={t(lang, "operator.payoutBatch.record.reason")}>
          {(control) => (
            <span className="flex gap-2">
              <Input
                {...control}
                name="reason"
                type="text"
                maxLength={MAX_REJECTION_REASON_LENGTH}
                autoComplete="off"
                className="min-w-0"
              />
              <Button
                type="submit"
                variant="secondary"
                className="shrink-0"
                loading={busy}
                loadingLabel={savingLabel}
                disabled={disabled}
              >
                {t(lang, "operator.payoutBatch.record.failed")}
              </Button>
            </span>
          )}
        </Field>
      </Form>
    </div>
  );
}

/** 已登记的行：操作人、时间，以及流水号（已转账）或原因（转账失败）。 */
function LineRecord({
  record,
  lang,
}: {
  record: PayoutLineRecordView;
  lang: Lang;
}) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-sm">
      <dt className="whitespace-nowrap text-muted-foreground">
        {t(lang, "operator.payoutBatch.record.operator")}
      </dt>
      <dd>{record.operatorName}</dd>
      <dt className="whitespace-nowrap text-muted-foreground">
        {t(lang, "operator.payoutBatch.record.at")}
      </dt>
      <dd>{record.at}</dd>
      {record.bankReference !== undefined ? (
        <>
          <dt className="whitespace-nowrap text-muted-foreground">
            {t(lang, "operator.payoutBatch.record.reference")}
          </dt>
          <dd className="break-all font-mono">{record.bankReference}</dd>
        </>
      ) : null}
      {record.reason !== undefined ? (
        <>
          <dt className="whitespace-nowrap text-muted-foreground">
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
) {
  if (line.record !== undefined) {
    return <LineRecord record={line.record} lang={lang} />;
  }
  if (line.status === "pending") {
    return (
      <RecordForms line={line} lang={lang} submittingLineId={submittingLineId} />
    );
  }
  return null;
}

export default function OperatorPayoutBatchPage() {
  const { lang, id, seq, at, lines, total } = useLoaderData<typeof loader>();
  const error = recordErrorOf(useActionData<typeof action>());
  const message =
    error === undefined ? undefined : recordErrorMessage(lang, error);
  // 有表单在提交时带得出它属于哪一行（表单里的 lineId），那一行的按钮
  // 转圈；没有表单在提交、或值不是字符串时是 null。
  const submittedLineId = useNavigation().formData?.get("lineId");
  const submittingLineId =
    typeof submittedLineId === "string" ? submittedLineId : null;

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
      // 账号逐位抄录或核对：等宽字体，避免 0 / O 一类误读。
      header: t(lang, "operator.payoutBatch.column.accountNumber"),
      render: (line) => (
        <span className="whitespace-nowrap font-mono font-medium tabular-nums">
          {line.accountNumber}
        </span>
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
      render: (line) => renderRecord(line, lang, submittingLineId),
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
