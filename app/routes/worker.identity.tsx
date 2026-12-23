// Worker 的身份核验页 /worker/identity（#2541，身份核验 2a/14）：本票只做
// 只读状态——未提交 / 待审核 / 已通过 / 已通过且新提交待审核 / 已驳回（附
// 理由）/ 已过期；导航入口由 #2520 接上。
// 提交表单（#2542，2b/14）：没有 pending 记录时显示（含已通过——ADR 0021
// 换头像只能重新提交核验，审核期间旧的通过仍有效，#2510），有 pending
// 时不显示、action 也拒绝。action 先校验全部字段、再查 pending、最后才
// 存照片（避免孤儿对象），失败一律 400 + 错误码，actionData 不带 ref。
// loader 最多两次查询（latestFor + verifiedWorkerIds，与全表数据量无关），
// 状态口径见 identityStatusFromLatest。证件照、自拍、头像 ref 与姓名 /
// 证件号密文都是隐私数据：按白名单下发，页面不放 <img> 或 /photos 链接
// （GLOSSARY「Identity Verification」：Worker 只能看到自己的核验状态）。
import { data, Form, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import type { ShouldRevalidateFunctionArgs } from "react-router";
import type { Route } from "./+types/worker.identity";

import { requireRole } from "../auth/session.server";
import {
  identityStatusFromLatest,
  type IdentityDocumentType,
  type IdentityStatusSummary,
} from "../core/identity-verification";
import { getServerIdentityVerificationStore } from "../core/marketplace.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import { formatDayKey, localDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { getServerPhotoStore } from "../photos/photo-store.server";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { Field, Input, Select } from "../ui/field";
import { PageHeader } from "../ui/page-header";
import { parseIdentityForm, type IdentityFormErrors } from "../worker/identity-form";

type IdentityPageStatus = IdentityStatusSummary["status"];

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const store = getServerIdentityVerificationStore();
  const today = localDayKey(new Date());
  const [latest, verified] = await Promise.all([
    store.latestFor(user.id),
    store.verifiedWorkerIds([user.id], today),
  ]);
  const summary = identityStatusFromLatest(latest, verified.has(user.id));
  // 白名单下发：不带 id、idPhotoRef、selfieRef、avatarRef 与两项密文。
  return {
    lang,
    // 提交成功的提示靠 URL 参数（多实例约束，写法同 worker.me.auto-grab）。
    submitted: new URL(request.url).searchParams.get("submitted") === "1",
    status: summary.status,
    // 同一 Worker 至多一条 pending，且只可能是最新一条。
    canSubmit: latest?.status !== "pending",
    pendingResubmission: summary.pendingResubmission === true,
    latest:
      latest === undefined
        ? null
        : { documentType: latest.documentType, expiresOn: latest.expiresOn },
    // 驳回理由只在当前状态是 rejected 时下发（已通过后重新提交被驳回时，
    // 旧的通过仍有效，状态显示已通过）。
    rejectReason:
      summary.status === "rejected" ? (latest?.rejectReason ?? null) : null,
  };
}

export async function action({ request }: Route.ActionArgs) {
  // 跨站 POST 不能存照片、写记录：先挡来源再读请求体、再 requireRole。
  // 403 throw 给 root ErrorBoundary（#226，写法同 worker.credentials）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "worker");
  const form = await readFormData(request);
  const now = new Date();
  const parsed = await parseIdentityForm(form, now);
  if (!parsed.ok) {
    return data({ errors: parsed.errors }, { status: 400 });
  }
  const alreadyPending = data(
    { errors: { form: "alreadyPending" } satisfies IdentityFormErrors },
    { status: 400 },
  );
  const store = getServerIdentityVerificationStore();
  // 先查 pending 再存照片：被拒的提交不留下没有记录引用的对象。
  const latest = await store.latestFor(user.id);
  if (latest?.status === "pending") {
    return alreadyPending;
  }
  const photos = getServerPhotoStore();
  const idPhotoRef = await photos.put(parsed.value.idPhoto.data, parsed.value.idPhoto.contentType);
  const selfieRef = await photos.put(parsed.value.selfie.data, parsed.value.selfie.contentType);
  const result = await store.submit({
    id: crypto.randomUUID(),
    workerId: user.id,
    documentType: parsed.value.documentType,
    expiresOn: parsed.value.expiresOn,
    idPhotoRef,
    selfieRef,
    submittedAt: now,
  });
  if (!result.ok) {
    // 并发兜底：两次提交同时通过了上面的检查，后到的撞上 pending 唯一
    // 约束。刚存的两张照片没有记录引用，删掉（删除幂等，失败不影响结论）。
    await Promise.allSettled([photos.delete(idPhotoRef), photos.delete(selfieRef)]);
    if (result.error === "already-pending") {
      return alreadyPending;
    }
    throw new Error(`identity submit failed: ${result.error}`);
  }
  return redirect("/worker/identity?submitted=1");
}

// action 返回 alreadyPending 时 React Router 默认不重跑 loader：提交已被
// 另一个标签页推进（两个标签页同时打开本页），页面还停在旧状态（比如
// 已通过 + 表单）。alreadyPending 与字段校验失败同为 400，不能只看
// actionStatus；字段校验失败按默认不重读，错误就地显示（#2644）。
export function shouldRevalidate({
  actionResult,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  // actionResult 是 unknown：只比对 form 错误码（=== 对任意运行时值安全），
  // 不整包断言。
  const errors = (actionResult as { errors?: { form?: unknown } } | undefined)?.errors;
  if (errors?.form === "alreadyPending") {
    return true;
  }
  return defaultShouldRevalidate;
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "identity.metaTitle") }];
}

/** 状态的展示色调（语义 token）：颜色只是辅助，文字本身已可区分。 */
const STATUS_TONE: Record<IdentityPageStatus, string> = {
  none: "bg-muted text-muted-foreground",
  pending: "bg-info-soft text-info",
  verified: "bg-success-soft text-success",
  rejected: "bg-destructive-soft text-destructive",
  expired: "bg-destructive-soft text-destructive",
};

/** 状态文案与说明的 key：已通过且有新提交待审核单独一组。 */
function statusKeys(status: IdentityPageStatus, pendingResubmission: boolean) {
  if (status === "verified" && pendingResubmission) {
    return {
      label: "identity.status.verifiedPendingResubmission",
      help: "identity.status.verifiedPendingResubmissionHelp",
    } as const;
  }
  return {
    label: `identity.status.${status}`,
    help: `identity.status.${status}Help`,
  } as const;
}

const DOCUMENT_TYPE_KEY: Record<IdentityDocumentType, `identity.documentType.${IdentityDocumentType}`> = {
  nz_driver_licence: "identity.documentType.nz_driver_licence",
  passport: "identity.documentType.passport",
};

export default function WorkerIdentityPage() {
  const {
    lang,
    status,
    pendingResubmission,
    canSubmit,
    latest,
    rejectReason,
    submitted,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  const keys = statusKeys(status, pendingResubmission);
  // action 失败只回错误码（不带提交值），映射到字段下或表单级的文案。
  const errors: IdentityFormErrors = actionData?.errors ?? {};
  const errorText = (code: IdentityFormErrors[keyof IdentityFormErrors]) =>
    code === undefined ? undefined : t(lang, `identity.form.error.${code}`);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "identity.title")}
        description={t(lang, "identity.description")}
      />
      {/* 提交成功提示：redirect 回本页（?submitted=1）后按 role=status 播报。
          表单提交到当前 URL（仍带 ?submitted=1），400 后不重跑 loader、submitted
          还是 true；此时有 actionData（字段错误），不再显示成功提示，免得和
          字段错误矛盾（同 worker.me.auto-grab、operator.identity）。 */}
      {submitted && actionData === undefined && (
        <p role="status" data-testid="identity-submitted" className="text-sm text-muted-foreground">
          {t(lang, "identity.form.submitted")}
        </p>
      )}
      <Card>
        <CardHeader>
          <CardTitle>{t(lang, "identity.status.label")}</CardTitle>
          {/* 状态用色调 + 文字区分（MASTER.md 第 8 节）；测试按 testid 定位。 */}
          <span
            data-testid="identity-status"
            className={`${STATUS_TONE[status]} inline-flex items-center rounded-full px-2.5 py-1 text-[13px] font-semibold`}
          >
            {t(lang, keys.label)}
          </span>
        </CardHeader>
        <p className="mt-3 text-sm text-muted-foreground">{t(lang, keys.help)}</p>
        {rejectReason !== null && (
          <dl className="mt-4 text-sm">
            <dt className="text-[13px] font-medium text-muted-foreground">
              {t(lang, "identity.status.rejectReason")}
            </dt>
            {/* 驳回理由是 Operator 写的原文，按原样显示。 */}
            <dd data-testid="identity-reject-reason" className="mt-0.5 whitespace-pre-wrap">
              {rejectReason}
            </dd>
          </dl>
        )}
      </Card>
      {latest !== null && (
        <Card>
          <CardTitle>{t(lang, "identity.latest.title")}</CardTitle>
          <dl className="mt-4 grid content-start gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-[13px] font-medium text-muted-foreground">
                {t(lang, "identity.latest.documentType")}
              </dt>
              <dd className="mt-0.5">{t(lang, DOCUMENT_TYPE_KEY[latest.documentType])}</dd>
            </div>
            <div>
              <dt className="text-[13px] font-medium text-muted-foreground">
                {t(lang, "identity.latest.expiresOn")}
              </dt>
              <dd className="mt-0.5 tabular-nums">{formatDayKey(latest.expiresOn, lang)}</dd>
            </div>
          </dl>
        </Card>
      )}
      {canSubmit && (
        // 只有文件控件，不回显已选的证件照和自拍（隐私，页面不放 <img>）。
        <Card>
          <CardTitle>
            {t(lang, latest === null ? "identity.form.title" : "identity.form.resubmitTitle")}
          </CardTitle>
          {/* 已通过才显示说明（ADR 0021：换头像或证件到期才重新提交）。
              verified 且无 pending 时表单标题必是「重新提交」。 */}
          {status === "verified" && (
            <p
              data-testid="identity-verified-resubmit-hint"
              className="mt-2 text-sm text-muted-foreground"
            >
              {t(lang, "identity.form.verifiedResubmitHint")}
            </p>
          )}
          <Form method="post" encType="multipart/form-data" className="mt-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label={t(lang, "identity.form.documentType")}
                error={errorText(errors.documentType)}
              >
                {(control) => (
                  <Select name="documentType" required {...control}>
                    <option value="">{t(lang, "identity.form.documentTypePlaceholder")}</option>
                    <option value="nz_driver_licence">
                      {t(lang, DOCUMENT_TYPE_KEY.nz_driver_licence)}
                    </option>
                    <option value="passport">{t(lang, DOCUMENT_TYPE_KEY.passport)}</option>
                  </Select>
                )}
              </Field>
              <Field
                label={t(lang, "identity.form.expiresOn")}
                help={t(lang, "identity.form.expiresOnHelp")}
                error={errorText(errors.expiresOn)}
              >
                {(control) => <Input {...control} type="date" name="expiresOn" required />}
              </Field>
              <Field
                label={t(lang, "identity.form.idPhoto")}
                help={t(lang, "identity.form.idPhotoHelp")}
                error={errorText(errors.idPhoto)}
              >
                {(control) => (
                  <Input
                    {...control}
                    type="file"
                    name="idPhoto"
                    // 与服务端 safePhotoContentType 白名单一致（#319）。
                    accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
                    required
                  />
                )}
              </Field>
              <Field
                label={t(lang, "identity.form.selfie")}
                help={t(lang, "identity.form.selfieHelp")}
                error={errorText(errors.selfie)}
              >
                {(control) => (
                  <Input
                    {...control}
                    type="file"
                    name="selfie"
                    accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
                    required
                  />
                )}
              </Field>
            </div>
            {/* 表单级错误（已有 pending）：不属于单个字段。 */}
            {errors.form !== undefined && (
              <p role="alert" className="mt-4 text-sm text-destructive">
                {errorText(errors.form)}
              </p>
            )}
            <div className="mt-4">
              <Button
                type="submit"
                loading={submitting}
                loadingLabel={t(lang, "identity.form.submitting")}
              >
                {t(lang, "identity.form.submit")}
              </Button>
            </div>
          </Form>
        </Card>
      )}
    </div>
  );
}
