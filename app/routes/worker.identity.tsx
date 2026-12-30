// Worker 的身份核验页 /worker/identity（#2541，身份核验 2a/14）：本票只做
// 只读状态——未提交 / 待审核 / 已通过 / 已通过且新提交待审核 / 已驳回（附
// 理由）/ 已过期；导航入口由 #2520 接上。
// 提交表单（#2542，2b/14）：没有 pending 记录时显示（含已通过——ADR 0021
// 换头像只能重新提交核验，审核期间旧的通过仍有效，#2510），有 pending
// 时不显示、action 也拒绝。action 先校验全部字段、再查 pending、最后才
// 存照片（避免孤儿对象），失败一律 400 + 错误码，actionData 不带 ref。
// 工作权利（#2753，工作权利核验 3/10，ADR 0023）：提交时声明类型、护照
// 件选签发国；除「新西兰 / 澳大利亚护照加公民」外必须上传一份证明。
// loader 最多三次查询（latestFor + latestVerifiedFor + verifiedWorkerIds，
// 与全表数据量无关），身份状态口径见 identityStatusFromLatest，工作权利
// 状态口径见 workRightsStatusFrom。证件照、自拍、证明文件、头像 ref 与
// 姓名 / 证件号 / 签证号密文都是隐私数据：按白名单下发（工作权利只下发
// {status, type, visaExpiresOn}），页面不放 <img> 或 /photos 链接
// （GLOSSARY「Identity Verification」：Worker 只能看到自己的核验状态）。
import { useState } from "react";
import { data, Form, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import type { ShouldRevalidateFunctionArgs } from "react-router";
import type { Route } from "./+types/worker.identity";

import { requireRole } from "../auth/session.server";
import { identityStatusFromLatest, WORK_RIGHTS_TYPES } from "../core/identity-verification";
import { getServerIdentityVerificationStore } from "../core/marketplace.server";
import { isNetworkErrorResult, withNetworkError } from "../form-network-error";
import { formResultOf } from "../form-result";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t, type MessageKey } from "../i18n";
import { operatorTextContent } from "../i18n/content-lang";
import { formatDayKey, localDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { getServerPhotoStore } from "../photos/photo-store.server";
import { getServerContentTranslator } from "../translate/translator.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { Field, Input, Select } from "../ui/field";
import {
  IDENTITY_DOCUMENT_TYPE_KEY,
  IDENTITY_STATUS_TONE,
  identityStatusKeys,
  type IdentityStatusView,
  WORK_RIGHTS_TYPE_KEY,
} from "../ui/identity-status";
import { PageHeader } from "../ui/page-header";
import { TranslatedText } from "../ui/translated-text";
import {
  parseIdentityForm,
  type IdentityFormErrors,
  type WorkRightsTypeOption,
} from "../worker/identity-form";
import {
  workRightsStatusFrom,
  type WorkRightsStatusName,
} from "../worker/work-rights-status";

/**
 * 身份已通过但工作权利过期 / 缺失（#2842，ADR 0023）时的说明 key：
 * 不再说「可以接单」，换成对应的重新提交说明；undefined 表示沿用
 * identityStatusKeys 的说明。有 pending 的重新提交时不叠加——新的提交
 * 里会重新声明工作权利，页面已是「已通过 · 新提交待审核」。
 */
function verifiedWorkRightsHelpKey(
  status: IdentityStatusView,
  pendingResubmission: boolean,
  workRightsStatus: WorkRightsStatusName,
): MessageKey | undefined {
  if (status !== "verified" || pendingResubmission) {
    return undefined;
  }
  if (workRightsStatus === "expired") {
    return "identity.status.verifiedWorkRightsExpiredHelp";
  }
  if (workRightsStatus === "none") {
    return "identity.status.verifiedWorkRightsMissingHelp";
  }
  return undefined;
}

/** 提交页的四个选项：core 的三个白名单值加表单专用的 other_visa（#2753）。 */
const WORK_RIGHTS_OPTIONS: readonly WorkRightsTypeOption[] = [
  ...WORK_RIGHTS_TYPES,
  "other_visa",
];

/** 选项 → 字典 key：三个白名单值复用 WORK_RIGHTS_TYPE_KEY。 */
const WORK_RIGHTS_OPTION_KEY: Record<
  WorkRightsTypeOption,
  `identity.workRights.type.${WorkRightsTypeOption}`
> = {
  ...WORK_RIGHTS_TYPE_KEY,
  other_visa: "identity.workRights.type.other_visa",
};

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const store = getServerIdentityVerificationStore();
  const today = localDayKey(new Date());
  const [latest, latestVerified, verified] = await Promise.all([
    store.latestFor(user.id),
    store.latestVerifiedFor(user.id),
    store.verifiedWorkerIds([user.id], today),
  ]);
  const summary = identityStatusFromLatest(latest, verified.has(user.id));
  const workRights = workRightsStatusFrom(latest, latestVerified, today);
  // 驳回理由只在当前状态是 rejected 时下发（已通过后重新提交被驳回时，
  // 旧的通过仍有效，状态显示已通过）。
  const rejectReason =
    summary.status === "rejected" ? (latest?.rejectReason ?? null) : null;
  // 驳回理由按阅读者语言机翻（#3535）：写法同 worker.me 的 Ban 理由
  // （#3533）。运营文字没有存语言，先推断原文语言再翻；只有真的有理由时
  // 才调翻译（非驳回状态、驳回但没有理由都不调）。同语言与上游失败都返回
  // undefined——两种情况都不下发 translatedRejectReason，页面显示原文、
  // 照常 200。译文只落 content_translations（不进进程内缓存，多实例约定）。
  const translatedRejectReason =
    rejectReason === null
      ? undefined
      : await getServerContentTranslator()(
          operatorTextContent(rejectReason, lang),
          lang,
        );
  // 白名单下发：不带 id、idPhotoRef、selfieRef、workRightsProofRef、
  // avatarRef 与各项密文。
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
    rejectReason,
    // 只在真的拿到译文时才加键（#3535）：同语言与上游失败都不留这个键。
    ...(translatedRejectReason === undefined
      ? {}
      : { translatedRejectReason }),
    // 工作权利只下发状态、类型与签证到期日，不带证明 ref。
    workRights: {
      status: workRights.status,
      type: workRights.type,
      visaExpiresOn: workRights.visaExpiresOn,
    },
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
  // 证明文件与证件照同路：免交时 parseIdentityForm 不产出，这里就没有 ref。
  const workRightsProofRef = parsed.value.workRightsProof === undefined
    ? undefined
    : await photos.put(
        parsed.value.workRightsProof.data,
        parsed.value.workRightsProof.contentType,
      );
  const result = await store.submit({
    id: crypto.randomUUID(),
    workerId: user.id,
    documentType: parsed.value.documentType,
    expiresOn: parsed.value.expiresOn,
    idPhotoRef,
    selfieRef,
    submittedAt: now,
    workRightsType: parsed.value.workRightsType,
    ...(parsed.value.passportCountry === undefined
      ? {}
      : { passportCountry: parsed.value.passportCountry }),
    ...(workRightsProofRef === undefined ? {} : { workRightsProofRef }),
  });
  if (!result.ok) {
    // 并发兜底：两次提交同时通过了上面的检查，后到的撞上 pending 唯一
    // 约束。刚存的照片（含证明文件）没有记录引用，删掉（删除幂等，失败
    // 不影响结论）。
    await Promise.allSettled([
      photos.delete(idPhotoRef),
      photos.delete(selfieRef),
      ...(workRightsProofRef === undefined ? [] : [photos.delete(workRightsProofRef)]),
    ]);
    if (result.error === "already-pending") {
      return alreadyPending;
    }
    throw new Error(`identity submit failed: ${result.error}`);
  }
  return redirect("/worker/identity?submitted=1");
}

// 网络中断留在原页（#3082，R6 IDV-012）：断网时浏览器 fetch 抛
// TypeError，整页会跳 root 的 500 错误页、已填内容全部丢失。clientAction
// 把中断转成 { networkError: true } 结果（shouldRevalidate 配合返回
// false）；服务端返回的 403 / 校验错误 / redirect 原样抛出，行为不变。
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return withNetworkError(serverAction);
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
  // 网络中断（#3082）：clientAction 返回的中断结果按 200 处理、框架默认
  // 会重跑 loader；中断还在时 loader 的 .data GET 也失败，整页照样跳 500。
  // 返回 false 留在原页面，已填字段与已选文件保留，再点提交即可重试。
  if (isNetworkErrorResult(actionResult)) {
    return false;
  }
  return defaultShouldRevalidate;
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "identity.metaTitle") }];
}

export default function WorkerIdentityPage() {
  const {
    lang,
    status,
    pendingResubmission,
    canSubmit,
    latest,
    rejectReason,
    translatedRejectReason,
    submitted,
    workRights,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof clientAction>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  const keys = identityStatusKeys(status, pendingResubmission);
  // 身份已通过但工作权利过期 / 缺失（#2842）：说明不再说可以接单，同时
  // 出现下面的警示卡片；其余状态沿用 identityStatusKeys 的说明。
  const workRightsBlockedHelp = verifiedWorkRightsHelpKey(
    status,
    pendingResubmission,
    workRights.status,
  );
  // action 失败只回错误码（不带提交值），映射到字段下或表单级的文案。
  // actionData 是「字段错误 | 网络中断 | undefined」的联合：按对象形状
  // 收窄（formResultOf，写法同 form-result.ts）再按 key 读取。
  const actionResult = formResultOf(actionData);
  const networkError = actionResult !== undefined && "networkError" in actionResult;
  const errors: IdentityFormErrors =
    actionResult !== undefined && "errors" in actionResult
      ? actionResult.errors
      : {};
  const errorText = (code: IdentityFormErrors[keyof IdentityFormErrors]) =>
    code === undefined ? undefined : t(lang, `identity.form.error.${code}`);
  // 表单里的联动只在客户端做显示（签发国只在护照件出现、other_visa 禁止
  // 提交）；服务端照常按同一份 parseIdentityForm 校验，禁用只是引导。
  const [documentType, setDocumentType] = useState("");
  const [workRightsType, setWorkRightsType] = useState("");
  const [passportCountry, setPassportCountry] = useState("");
  const proofExempt =
    documentType === "passport" &&
    (passportCountry === "nz" || passportCountry === "au") &&
    workRightsType === "citizen";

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
            className={`${IDENTITY_STATUS_TONE[status]} inline-flex items-center rounded-full px-2.5 py-1 text-[13px] font-semibold`}
          >
            {t(lang, keys.label)}
          </span>
        </CardHeader>
        <p
          data-testid="identity-status-help"
          className="mt-3 text-sm text-muted-foreground"
        >
          {t(lang, workRightsBlockedHelp ?? keys.help)}
        </p>
        {rejectReason !== null && (
          <dl className="mt-4 text-sm">
            <dt className="text-[13px] font-medium text-muted-foreground">
              {t(lang, "identity.status.rejectReason")}
            </dt>
            {/* 驳回理由是 Operator 写的原文，按 Worker 语言机翻（#3535）：
                有译文时显示译文、「机器翻译」标记与「查看原文」展开区，
                没有译文时只显示原文。 */}
            <dd data-testid="identity-reject-reason" className="mt-0.5 whitespace-pre-wrap">
              <TranslatedText
                lang={lang}
                original={rejectReason}
                translated={translatedRejectReason}
              />
            </dd>
          </dl>
        )}
      </Card>
      {/* 工作权利状态（#2753）：五种状态与身份状态同一组色调；已通过的
          开放工签显示签证到期日，过期提示「已过期，需要重新提交」。 */}
      <Card>
        <CardHeader>
          <CardTitle>{t(lang, "identity.workRights.status.label")}</CardTitle>
          <span
            data-testid="work-rights-status"
            className={`${IDENTITY_STATUS_TONE[workRights.status]} inline-flex items-center rounded-full px-2.5 py-1 text-[13px] font-semibold`}
          >
            {t(lang, `identity.workRights.status.${workRights.status}`)}
          </span>
        </CardHeader>
        {(workRights.type !== null || workRights.visaExpiresOn !== null) && (
          <dl className="mt-3 grid content-start gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            {workRights.type !== null && (
              <div>
                <dt className="text-[13px] font-medium text-muted-foreground">
                  {t(lang, "identity.workRights.typeLabel")}
                </dt>
                <dd data-testid="work-rights-type">
                  {t(lang, WORK_RIGHTS_TYPE_KEY[workRights.type])}
                </dd>
              </div>
            )}
            {workRights.visaExpiresOn !== null && (
              <div>
                <dt className="text-[13px] font-medium text-muted-foreground">
                  {t(lang, "identity.workRights.visaExpiresOn")}
                </dt>
                <dd data-testid="work-rights-visa-expires-on" className="mt-0.5 tabular-nums">
                  {formatDayKey(workRights.visaExpiresOn, lang)}
                </dd>
              </div>
            )}
          </dl>
        )}
        {workRights.status === "expired" && (
          <p data-testid="work-rights-expired-hint" className="mt-3 text-sm text-destructive">
            {t(lang, "identity.workRights.expiredHint")}
          </p>
        )}
      </Card>
      {/* 工作权利过期 / 缺失的醒目警示（#2842）：身份已通过但暂时不能
          接单，链接跳到下面的提交表单锚点（表单只在 canSubmit 时渲染，
          走到这个分支时必在：pendingResubmission 为 false）。 */}
      {workRightsBlockedHelp !== undefined && (
        <div data-testid="work-rights-blocked">
          <Alert tone="destructive">
            <span data-testid="work-rights-blocked-help">
              {t(lang, workRightsBlockedHelp)}
            </span>{" "}
            <a href="#identity-submit" className="font-semibold underline">
              {t(lang, "identity.form.resubmitTitle")}
            </a>
          </Alert>
        </div>
      )}
      {latest !== null && (
        <Card>
          <CardTitle>{t(lang, "identity.latest.title")}</CardTitle>
          <dl className="mt-4 grid content-start gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-[13px] font-medium text-muted-foreground">
                {t(lang, "identity.latest.documentType")}
              </dt>
              <dd className="mt-0.5">{t(lang, IDENTITY_DOCUMENT_TYPE_KEY[latest.documentType])}</dd>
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
        // 外面包一层锚点（#2842）：Card 不透传属性，警示卡片的链接跳到这里。
        <div id="identity-submit">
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
            {/* 网络中断（#3082）：不跳错误页，已填字段与已选文件都在，
                再点提交即可重试；本页此时无字段错误，alert 恰好一个。 */}
            {networkError && (
              <p
                role="alert"
                data-testid="identity-network-error"
                className="mt-4 text-sm text-destructive"
              >
                {t(lang, "common.error.network")}
              </p>
            )}
            <Form method="post" encType="multipart/form-data" className="mt-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field
                  label={t(lang, "identity.form.documentType")}
                  error={errorText(errors.documentType)}
                >
                  {(control) => (
                    <Select
                      name="documentType"
                      required
                      value={documentType}
                      onChange={(event) => {
                        setDocumentType(event.target.value);
                        // 换证件类型时清掉签发国，避免留下别的护照的旧选择。
                        setPassportCountry("");
                      }}
                      {...control}
                    >
                      <option value="">{t(lang, "identity.form.documentTypePlaceholder")}</option>
                      <option value="nz_driver_licence">
                        {t(lang, IDENTITY_DOCUMENT_TYPE_KEY.nz_driver_licence)}
                      </option>
                      <option value="passport">{t(lang, IDENTITY_DOCUMENT_TYPE_KEY.passport)}</option>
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
                {/* 签发国只在证件是护照时出现（服务端对非护照件忽略该字段）。 */}
                {documentType === "passport" && (
                  <Field
                    label={t(lang, "identity.workRights.passportCountry")}
                    error={errorText(errors.passportCountry)}
                  >
                    {(control) => (
                      <Select
                        name="passportCountry"
                        required
                        value={passportCountry}
                        onChange={(event) => setPassportCountry(event.target.value)}
                        {...control}
                      >
                        <option value="">
                          {t(lang, "identity.workRights.passportCountryPlaceholder")}
                        </option>
                        <option value="nz">{t(lang, "identity.workRights.country.nz")}</option>
                        <option value="au">{t(lang, "identity.workRights.country.au")}</option>
                        <option value="other">{t(lang, "identity.workRights.country.other")}</option>
                      </Select>
                    )}
                  </Field>
                )}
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
                      // accept 类型集与服务端识别的一致（#319）；服务端
                      // 按字节魔数判定（#3321），accept 只是浏览器的选择提示。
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
                <Field
                  label={t(lang, "identity.workRights.proof")}
                  help={t(
                    lang,
                    proofExempt
                      ? "identity.workRights.proofExemptHelp"
                      : "identity.workRights.proofHelp",
                  )}
                  error={errorText(errors.workRightsProof)}
                >
                  {(control) => (
                    <Input
                      {...control}
                      type="file"
                      name="workRightsProof"
                      accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
                    />
                  )}
                </Field>
              </div>
              {/* 工作权利类型单选（#2753）：fieldset + legend，整行放网格后
                  （写法同 Operator 保修裁定表单）。other_visa 只是引导——
                  提示文案加禁用提交，服务端按同一口径兜底拒绝。 */}
              <fieldset className="mt-4 flex flex-col gap-2">
                <legend className="mb-1.5 text-sm font-medium">
                  {t(lang, "identity.workRights.typeLabel")}
                </legend>
                {WORK_RIGHTS_OPTIONS.map((value) => (
                  <label
                    key={value}
                    className="flex min-h-11 items-center gap-2 rounded-control border border-input bg-card px-3 text-sm text-foreground"
                  >
                    <input
                      type="radio"
                      name="workRightsType"
                      value={value}
                      checked={workRightsType === value}
                      onChange={() => setWorkRightsType(value)}
                      required
                      disabled={submitting}
                      className="size-4 accent-primary"
                    />
                    <span>{t(lang, WORK_RIGHTS_OPTION_KEY[value])}</span>
                  </label>
                ))}
                {errors.workRightsType !== undefined && (
                  <p className="text-sm text-destructive">{errorText(errors.workRightsType)}</p>
                )}
              </fieldset>
              {workRightsType === "other_visa" && (
                <p data-testid="work-rights-unsupported" className="mt-2 text-sm text-muted-foreground">
                  {t(lang, "identity.workRights.otherUnsupported")}
                </p>
              )}
              {/* 表单级错误（已有 pending）：不属于单个字段。 */}
              {errors.form !== undefined && (
                <p role="alert" className="mt-4 text-sm text-destructive">
                  {errorText(errors.form)}
                </p>
              )}
              <div className="mt-4">
                <Button
                  type="submit"
                  disabled={workRightsType === "other_visa"}
                  loading={submitting}
                  loadingLabel={t(lang, "identity.form.submitting")}
                >
                  {t(lang, "identity.form.submit")}
                </Button>
              </div>
            </Form>
          </Card>
        </div>
      )}
    </div>
  );
}
