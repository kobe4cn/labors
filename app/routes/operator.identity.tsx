// Operator 身份核验审核队列（#2517，身份核验 5b/14）：待审核记录按提交
// 顺序（seq 升序，listPending）列出，每条并排显示证件照与自拍（走
// /photos/:ref，访问控制见 #2515），另显示 Worker 名字、证件类型与
// Worker 提交的有效期。本票只做「驳回」（ADR 0021：必须填理由，理由
// Worker 能看到）：驳回后记录离开队列，Worker 收到
// identityVerificationReviewed（verified: false）站内通知，不带理由
// （#27 红线，理由只在核验页上看）；通知发送失败只记日志、不回滚审核。
// 「通过」（有效期、法定姓名、证件号码、加密）由下一张子票接上，本票
// 不放通过按钮。general、finance 两档都能审（不传 permission，ADR 0006）。
// 审核人只取 requireOperator 返回的 user.id，不读表单；照片 ref 只在本
// 页下发，页面数据绝不下发 legalNameEnc / idNumberEnc，理由不进日志。
import {
  data,
  Form,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/operator.identity";

import { requireOperator } from "../auth/session.server";
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import { rejectIdentityVerification } from "../core/identity-review";
import type { IdentityDocumentType } from "../core/identity-verification";
import {
  getServerIdentityVerificationStore,
  getServerNotifier,
} from "../core/marketplace.server";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { singleString } from "../operator/category-form";
import { loadUserNames } from "../operator/user-names";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { Field, Input } from "../ui/field";
import { PageHeader } from "../ui/page-header";
import { Camera } from "../ui/icons";

/** 证件类型的字典 key（同 app/routes/worker.identity.tsx 的写法）。 */
const DOCUMENT_TYPE_KEY: Record<
  IdentityDocumentType,
  `identity.documentType.${IdentityDocumentType}`
> = {
  nz_driver_licence: "identity.documentType.nz_driver_licence",
  passport: "identity.documentType.passport",
};

/** loader 下发给组件的行：展示串（Worker 名、类型名、时间）已在服务端拼好。 */
type IdentityRow = {
  id: string;
  workerName: string;
  typeName: string;
  expiresOn: string;
  submittedAt: string;
  idPhotoUrl: string;
  selfieUrl: string;
};

/** action 400 / 409 时下发的错误（页面按 id 落到对应行）。 */
type ReviewError = {
  id: string;
  error: "reasonMissing" | "notPending";
};

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：审核不区分普通运营 / 财务（#2517，ADR 0006）。
  await requireOperator(request);
  const lang = await getLang(request);
  const pending = await getServerIdentityVerificationStore().listPending();
  // Worker 名的取法（#1689 口径）：displayName → 种子预置名 → id 本身，
  // 待审行的 Worker id 去重后一次批量取回，查库次数不随行数增长。
  const workerName = await loadUserNames(
    getServerRepository(),
    pending.map((verification) => verification.workerId),
    lang,
  );
  const rows: IdentityRow[] = pending.map((verification) => ({
    id: verification.id,
    workerName: workerName(verification.workerId),
    typeName: t(lang, DOCUMENT_TYPE_KEY[verification.documentType]),
    expiresOn: verification.expiresOn,
    submittedAt: formatDateTime(verification.submittedAt, lang),
    idPhotoUrl: `/photos/${verification.idPhotoRef}`,
    selfieUrl: `/photos/${verification.selfieRef}`,
  }));
  return { lang, rows };
}

export async function action({ request }: Route.ActionArgs) {
  // 先挡来源再动库（同 operator.credentials.tsx）。403 要 throw 交给
  // ErrorBoundary：return 裸 Response 会变成 actionData（空 body 解析成
  // ""），组件取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireOperator(request);
  const form = await readFormData(request);
  // intent 值严格相等且恰好一个（getAll）：空串、大小写变体、重复键、
  // 本票还没有的「通过」一律 400，不落到驳回分支。
  const intents = form.getAll("intent");
  const intent = intents.length === 1 ? intents[0] : undefined;
  if (intent !== "reject") {
    return data(null, { status: 400 });
  }
  const id = singleString(form, "id");
  if (id === null) {
    return data(null, { status: 400 });
  }
  // 驳回时刻用调用 Core 前的当前时刻，不用页面加载时的时刻。
  const result = await rejectIdentityVerification(
    {
      store: getServerIdentityVerificationStore(),
      // 只写站内的 notifier（同 credentials 页）：不发短信。
      notifier: getServerNotifier(),
    },
    user.id,
    id,
    singleString(form, "reason"),
    new Date(),
  );
  if (!result.ok) {
    if (result.error === "reason-invalid") {
      // 理由缺失 / 空白 / 非法：400 落到理由字段，记录仍在队列。字典只
      // 预埋了 reasonMissing 一条理由错误文案，超长等同样用它（#2514
      // 拆票约定：后续票不改 identity 字典）。
      return data(
        { id, error: "reasonMissing" } satisfies ReviewError,
        { status: 400 },
      );
    }
    // not-pending / not-found：记录已审过或已不在队列（队列只列
    // pending，行是 stale 的），都按 409 + notPending 文案。
    return data(
      { id, error: "notPending" } satisfies ReviewError,
      { status: 409 },
    );
  }
  return redirect("/operator/identity");
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "identity.review.metaTitle") },
  ];
}

/** actionData 过了序列化，先确认形状再取键（同 operator.credentials.tsx）。 */
function reviewErrorOf(actionData: unknown): ReviewError | undefined {
  if (typeof actionData !== "object" || actionData === null) {
    return undefined;
  }
  if (!("id" in actionData) || !("error" in actionData)) {
    return undefined;
  }
  const { id, error } = actionData;
  if (typeof id !== "string") {
    return undefined;
  }
  if (error !== "reasonMissing" && error !== "notPending") {
    return undefined;
  }
  return { id, error };
}

export default function OperatorIdentityPage() {
  const { lang, rows } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  const reviewError = reviewErrorOf(actionData);
  // 只有正在提交的那一行转圈：行内表单带隐藏 id（同 credentials 页）。
  const submittingId = navigation.formData?.get("id");
  const submittingRowId =
    submitting && typeof submittingId === "string" ? submittingId : null;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "identity.review.title")}
        description={t(lang, "identity.review.description")}
      />
      {rows.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Camera className="size-6" />}
            title={t(lang, "identity.review.empty.title")}
            description={t(lang, "identity.review.empty.description")}
          />
        </Card>
      ) : (
        rows.map((row) => {
          const rowSubmitting = submittingRowId === row.id;
          const rowError =
            reviewError?.id === row.id ? reviewError.error : undefined;
          return (
            <Card key={row.id}>
              <CardHeader>
                <CardTitle>{row.typeName}</CardTitle>
                <p className="text-sm text-muted-foreground">
                  {t(lang, "identity.review.submittedAt")}{" "}
                  <span className="tabular-nums">{row.submittedAt}</span>
                </p>
              </CardHeader>
              {/* 证件照与自拍并排对照（ADR 0021 的人工审核）；两张照片
                  都只回给 Operator（/photos/:ref 的 Operator 分支，#2515），
                  alt 不带证件号等隐私数据。 */}
              <div className="mt-4 grid gap-4 sm:grid-cols-[auto_1fr]">
                <div className="flex gap-4">
                  <figure className="min-w-0">
                    <figcaption className="mb-1.5 text-[13px] font-medium text-muted-foreground">
                      {t(lang, "identity.review.idPhoto")}
                    </figcaption>
                    <img
                      src={row.idPhotoUrl}
                      alt={t(lang, "identity.review.idPhotoAlt")}
                      className="size-40 rounded-control border border-border object-cover"
                    />
                  </figure>
                  <figure className="min-w-0">
                    <figcaption className="mb-1.5 text-[13px] font-medium text-muted-foreground">
                      {t(lang, "identity.review.selfie")}
                    </figcaption>
                    <img
                      src={row.selfieUrl}
                      alt={t(lang, "identity.review.selfieAlt")}
                      className="size-40 rounded-control border border-border object-cover"
                    />
                  </figure>
                </div>
                <dl className="grid content-start gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
                  <div>
                    <dt className="text-[13px] font-medium text-muted-foreground">
                      {t(lang, "identity.review.worker")}
                    </dt>
                    <dd className="mt-0.5 font-medium">{row.workerName}</dd>
                  </div>
                  <div>
                    <dt className="text-[13px] font-medium text-muted-foreground">
                      {t(lang, "identity.review.documentType")}
                    </dt>
                    <dd className="mt-0.5 font-medium">{row.typeName}</dd>
                  </div>
                  <div>
                    <dt className="text-[13px] font-medium text-muted-foreground">
                      {t(lang, "identity.review.expiresOn")}
                    </dt>
                    <dd className="mt-0.5 font-mono text-xs tabular-nums">
                      {row.expiresOn}
                    </dd>
                  </div>
                </dl>
              </div>
              <Form method="post" className="mt-4">
                <input type="hidden" name="id" value={row.id} />
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field
                    label={t(lang, "identity.review.reason")}
                    help={t(lang, "identity.review.reasonHelp")}
                    error={
                      rowError === "reasonMissing"
                        ? t(lang, "identity.review.error.reasonMissing")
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
                {rowError === "notPending" ? (
                  <p className="mt-2 text-sm text-destructive">
                    {t(lang, "identity.review.error.notPending")}
                  </p>
                ) : null}
                <div className="mt-4 flex flex-wrap items-center gap-2">
                  <Button
                    type="submit"
                    name="intent"
                    value="reject"
                    variant="destructive"
                    loading={rowSubmitting}
                    loadingLabel={t(lang, "identity.review.reject")}
                  >
                    {t(lang, "identity.review.reject")}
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
