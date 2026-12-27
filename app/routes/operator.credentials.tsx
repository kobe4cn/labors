// Operator 审核 Credential 页（#497，Credential 6/11）：待审核队列按
// submittedAt 升序列出（listPendingCredentials），每行显示 Worker、类型
// 名称、执照号、提交时间与证件照片（/photos/:ref 的 Operator 分支，
// #496）。Operator 对照官方名录人工核对后「通过」（必须填到期日
// YYYY-MM-DD，按新西兰日期理解、当天整天有效，入库为次日 NZ 00:00 的
// UTC，且必须晚于今天——parseExpiryDate 在路由层先挡成 400，core 的
// reviewWorkerCredential 对不晚于 now 的 expiresAt 会直接 throw）或
// 「驳回」（不填日期，必须填理由——空白、超长、控制字符都 400 落到理由
// 字段，#2799/#2800）。审核出结果后站内通知 Worker（#1782），不发短信。
// 审核人只取 requireOperator 返回的 user.id，不读
// 表单；执照号、photoRef 不进日志。导航入口由 #14 的最后一张子票接上。
import {
  data,
  Form,
  Link,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/operator.credentials";

import { requireOperator } from "../auth/session.server";
import { type AuditEntry } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import {
  reviewWorkerCredential,
  type CredentialReviewDecision,
} from "../core/credential";
import { getServerNotifier } from "../core/marketplace.server";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import type { TextErrorCode } from "../core/text-fields";
import { parseExpiryDate } from "../operator/credential-review-form";
import { singleString } from "../operator/category-form";
import { loadUserNames } from "../operator/user-names";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { Field, Input } from "../ui/field";
import { PageHeader } from "../ui/page-header";
import { ShieldCheck } from "../ui/icons";

/** loader 下发给组件的行：展示串（Worker 名、类型名、时间）已在服务端拼好。 */
type CredentialRow = {
  id: string;
  workerName: string;
  typeName: string;
  licenceNumber: string;
  submittedAt: string;
  photoUrl: string;
};

/** 驳回理由的字段错误键（#2800）：action 把 core 的 TextErrorCode 映射过来。 */
type ReasonErrorKey = "reasonMissing" | "reasonTooLong" | "invalidCharacters";

/** action 400 / 409 / 404 时下发的错误（页面按 id 落到对应行）。 */
type ReviewError =
  | { id: string; error: "expiry.invalid" | "notPending" | "notFound" }
  | { id: string; fields: { reason: ReasonErrorKey } };

/** 理由的错误码 → 字典 key 后缀（写法照 operator.identity.tsx 的局部函数）。 */
function textErrorKey(code: TextErrorCode): ReasonErrorKey {
  switch (code) {
    case "required":
      return "reasonMissing";
    case "tooLong":
      return "reasonTooLong";
    case "invalidCharacters":
      return "invalidCharacters";
  }
}

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：审核不区分普通运营 / 财务（#14 决定 5，ADR 0006）。
  await requireOperator(request);
  const lang = await getLang(request);
  const repo = getServerRepository();
  const [pending, types] = await Promise.all([
    repo.listPendingCredentials(),
    repo.listCredentialTypes(),
  ]);
  // 类型名不查 active（停用类型只是不再接受新申请，#493）；
  // credential_types.names 只有 en / zh-CN 两键。类型被删时行仍
  // 要能列出来，回落显示 typeId。
  const namesOf = (typeId: string) =>
    types.find((type) => type.id === typeId)?.names;
  // Worker 名的取法（#1689）：displayName → 种子预置名 → id 本身，
  // 与打款页共用 helper；待审行的 Worker id 去重后一次批量取回。
  const workerName = await loadUserNames(
    repo,
    pending.map((credential) => credential.workerId),
    lang,
  );
  const rows: CredentialRow[] = pending.map((credential) => {
    const names = namesOf(credential.typeId);
    return {
      id: credential.id,
      workerName: workerName(credential.workerId),
      typeName:
        names === undefined
          ? credential.typeId
          : names[lang === "en" ? "en" : "zh-CN"],
      licenceNumber: credential.licenceNumber,
      submittedAt: formatDateTime(credential.submittedAt, lang),
      photoUrl: `/photos/${credential.photoRef}`,
    };
  });
  return { lang, rows };
}

export async function action({ request }: Route.ActionArgs) {
  // 先挡来源再动库（同 app/routes/operator.credential-types.tsx）。403 要
  // throw 交给 ErrorBoundary：return 裸 Response 会变成 actionData（空
  // body 解析成 ""），组件取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireOperator(request);
  const form = await readFormData(request);
  // intent 值严格相等且恰好一个（getAll）：空串、大小写变体、重复键一律
  // 400，不落到任何一个分支（写法同 operator.credential-types.tsx）。
  const intents = form.getAll("intent");
  const intent = intents.length === 1 ? intents[0] : undefined;
  if (intent !== "approve" && intent !== "reject") {
    return data(null, { status: 400 });
  }
  const id = singleString(form, "id");
  if (id === null) {
    return data(null, { status: 400 });
  }
  // 通过必须先过 parseExpiryDate：到期日不合法（格式 / 今天或更早 / 恶意
  // 输入）挡成 400，不碰 core——reviewWorkerCredential 对不晚于 now 的
  // expiresAt 会直接 throw（调用方 bug 而不是业务拒绝）。
  let decision: CredentialReviewDecision;
  if (intent === "approve") {
    const expiresAt = parseExpiryDate(
      singleString(form, "expiresOn"),
      new Date(),
    );
    if (expiresAt === null) {
      return data(
        { id, error: "expiry.invalid" } satisfies ReviewError,
        { status: 400 },
      );
    }
    decision = { status: "verified", expiresAt };
  } else {
    // 驳回必须带理由（#2799，UAT R4 G3）：校验在 reviewWorkerCredential
    // 里做，失败回 400 落到理由字段（#2800）。
    decision = { status: "rejected", reason: singleString(form, "reason") };
  }
  // 审计与业务写同事务（ADR 0027）：命令成功才落一条审计，条目只带 ID
  //（执照号、照片 ref 等隐私数据不进审计）；驳回时理由是 trim 后落库的
  // 那份，通过时没有理由。redirect / 错误响应按返回值分支，放在
  // runAudited 外面。
  const result = await getServerAuditLog().runAudited(
    (result): readonly AuditEntry[] =>
      result.ok
        ? [
            {
              actor: { kind: "user", userId: user.id },
              action:
                intent === "approve"
                  ? "credential.approve"
                  : "credential.reject",
              subject: { type: "user", id: result.credential.workerId },
              object: { type: "credential", id: result.credential.id },
              scopeOrganizationId: null,
              reason: result.credential.rejectReason ?? null,
            },
          ]
        : [],
    () =>
      reviewWorkerCredential(
        {
          repo: getServerRepository(),
          clock: { now: () => new Date() },
          // 只写站内的 PostgresNotifier（#1782）：getServerNotifier 不包短信层。
          notifier: getServerNotifier(),
        },
        user.id,
        id,
        decision,
      ),
  );
  if (!result.ok) {
    // 理由缺失 / 超长 / 非法字符：400 落到对应行的理由字段，记录没动。
    if (result.reason === "reason-invalid") {
      return data(
        {
          id,
          fields: { reason: textErrorKey(result.textError) },
        } satisfies ReviewError,
        { status: 400 },
      );
    }
    // 记录不存在 / 已审过：带错误码返回（不 throw），页面落到对应行。
    return data(
      {
        id,
        error: result.reason === "not-pending" ? "notPending" : "notFound",
      } satisfies ReviewError,
      { status: result.reason === "not-pending" ? 409 : 404 },
    );
  }
  return redirect("/operator/credentials");
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "operator.credentials.metaTitle") },
  ];
}

/** actionData 过了序列化，先确认形状再取键（同 operator.payouts.tsx）。 */
function reviewErrorOf(actionData: unknown): ReviewError | undefined {
  if (typeof actionData !== "object" || actionData === null) {
    return undefined;
  }
  if (!("id" in actionData) || typeof actionData.id !== "string") {
    return undefined;
  }
  const id = actionData.id;
  // 理由错误带 fields（#2800）；其余带 error 码，两种形状认恰一种。
  if ("fields" in actionData) {
    const fields = actionData.fields;
    if (
      typeof fields !== "object" ||
      fields === null ||
      !("reason" in fields) ||
      (fields.reason !== "reasonMissing" &&
        fields.reason !== "reasonTooLong" &&
        fields.reason !== "invalidCharacters")
    ) {
      return undefined;
    }
    return { id, fields: { reason: fields.reason } };
  }
  if ("error" in actionData) {
    const { error } = actionData;
    if (
      error === "expiry.invalid" ||
      error === "notPending" ||
      error === "notFound"
    ) {
      return { id, error };
    }
  }
  return undefined;
}

export default function OperatorCredentialsPage() {
  const { lang, rows } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  const reviewError = reviewErrorOf(actionData);
  // 只有正在提交的那一行转圈：行内表单带隐藏 id（同 credential-types 的
  // 切换按钮）。redirect 成功后组件不卸载，400 / 409 / 404 的数据落在
  // 对应行；notFound 的行已不在列表里，在页面顶部提示。
  const submittingId = navigation.formData?.get("id");
  const submittingRowId =
    submitting && typeof submittingId === "string" ? submittingId : null;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.credentials.title")}
        description={t(lang, "operator.credentials.description")}
        actions={
          <Link
            to="/operator/credential-types"
            className="text-sm font-medium text-primary underline-offset-4 hover:underline"
          >
            {t(lang, "operator.credentials.typesLink")}
          </Link>
        }
      />
      {reviewError !== undefined && "error" in reviewError && reviewError.error === "notFound" ? (
        <p className="text-sm text-destructive">
          {t(lang, "operator.credentials.error.notFound")}
        </p>
      ) : null}
      {rows.length === 0 ? (
        <Card>
          <EmptyState
            icon={<ShieldCheck className="size-6" />}
            title={t(lang, "operator.credentials.empty")}
            description={t(lang, "operator.credentials.emptyDescription")}
          />
        </Card>
      ) : (
        rows.map((row) => {
          const rowSubmitting = submittingRowId === row.id;
          const rowError = reviewError?.id === row.id ? reviewError : undefined;
          // 两种形状拆开取：到期日 / notPending 带 error，理由带 fields。
          const rowErrorCode =
            rowError !== undefined && "error" in rowError
              ? rowError.error
              : undefined;
          const rowReasonError =
            rowError !== undefined && "fields" in rowError
              ? rowError.fields.reason
              : undefined;
          return (
            <Card key={row.id}>
              <CardHeader>
                <CardTitle>{row.typeName}</CardTitle>
                <p className="text-sm text-muted-foreground">
                  {t(lang, "operator.credentials.column.submittedAt")}{" "}
                  <span className="tabular-nums">{row.submittedAt}</span>
                </p>
              </CardHeader>
              <div className="mt-4 grid gap-4 sm:grid-cols-[auto_1fr]">
                <figure className="min-w-0">
                  <figcaption className="mb-1.5 text-[13px] font-medium text-muted-foreground">
                    {t(lang, "operator.credentials.column.photo")}
                  </figcaption>
                  {/* 证件照片只回给 Operator（/photos/:ref 的 Operator 分支，
                      #496）；alt 不带执照号等隐私数据。 */}
                  <img
                    src={row.photoUrl}
                    alt={`${row.workerName} · ${row.typeName}`}
                    className="size-40 rounded-control border border-border object-cover"
                  />
                </figure>
                <dl className="grid content-start gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
                  <div>
                    <dt className="text-[13px] font-medium text-muted-foreground">
                      {t(lang, "operator.credentials.column.worker")}
                    </dt>
                    <dd className="mt-0.5 font-medium">{row.workerName}</dd>
                  </div>
                  <div>
                    <dt className="text-[13px] font-medium text-muted-foreground">
                      {t(lang, "operator.credentials.column.type")}
                    </dt>
                    <dd className="mt-0.5 font-medium">{row.typeName}</dd>
                  </div>
                  <div>
                    <dt className="text-[13px] font-medium text-muted-foreground">
                      {t(lang, "operator.credentials.column.licence")}
                    </dt>
                    <dd className="mt-0.5 font-mono text-xs">
                      {row.licenceNumber}
                    </dd>
                  </div>
                </dl>
              </div>
              <Form method="post" className="mt-4">
                <input type="hidden" name="id" value={row.id} />
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field
                    label={t(lang, "operator.credentials.field.expiry")}
                    help={t(lang, "operator.credentials.field.expiryHelp")}
                    error={
                      rowErrorCode === "expiry.invalid"
                        ? t(lang, "operator.credentials.error.expiryInvalid")
                        : undefined
                    }
                  >
                    {(control) => (
                      <Input
                        {...control}
                        name="expiresOn"
                        type="date"
                        autoComplete="off"
                      />
                    )}
                  </Field>
                  {/* 驳回理由（#2800）：单行 Input（核心校验拒绝换行），不加
                      required——同一 Form 里还有 Approve，加了会被浏览器挡住
                      通过的提交；必填由服务端判。help 写明 Worker 会看到。 */}
                  <Field
                    label={t(lang, "operator.credentials.field.reason")}
                    help={t(lang, "operator.credentials.reasonHelp")}
                    error={
                      rowReasonError !== undefined
                        ? t(lang, `operator.credentials.error.${rowReasonError}`)
                        : undefined
                    }
                  >
                    {(control) => (
                      <Input
                        {...control}
                        name="reason"
                        autoComplete="off"
                        maxLength={MAX_REJECTION_REASON_LENGTH}
                      />
                    )}
                  </Field>
                </div>
                {rowErrorCode === "notPending" ? (
                  <p className="mt-2 text-sm text-destructive">
                    {t(lang, "operator.credentials.error.notPending")}
                  </p>
                ) : null}
                <div className="mt-4 flex flex-wrap items-center gap-2">
                  <Button
                    type="submit"
                    name="intent"
                    value="approve"
                    loading={rowSubmitting}
                    loadingLabel={t(lang, "operator.credentials.approving")}
                  >
                    {t(lang, "operator.credentials.approve")}
                  </Button>
                  <Button
                    type="submit"
                    name="intent"
                    value="reject"
                    variant="destructive"
                    loading={rowSubmitting}
                    loadingLabel={t(lang, "operator.credentials.rejecting")}
                  >
                    {t(lang, "operator.credentials.reject")}
                  </Button>
                </div>
              </Form>
            </Card>
          );
        })
      )}
    </div>
  );
}
