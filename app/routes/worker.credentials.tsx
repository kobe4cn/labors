// Worker 的 Credential 页 /worker/credentials（#620，Credential 4a/11）：
// 列出自己的全部申请（含驳回后重新申请的多条、停用类型的历史记录）、
// 到期前 30 天内的站内提醒（#14 的 decided 决定）、提交一条合法申请。
// loader 用 credentialState 在读取时判定状态（不跑后台任务、不改写
// 记录），按白名单只下发 id、类型名称、状态、到期日（localDayKey）与
// 执照号——photoRef 是隐私数据，绝不下发（照片只给 Operator 看，#14
// 决定 4）；表单选项只列启用的类型。action 先挡跨站 POST（throw 给
// root ErrorBoundary，#226）再读表单；表单字段经 parseCredentialForm
// 逐项校验（#621）：照片类的拒绝在调 Core 之前（「不是图片类型」Core
// 不拒、照片会先存进去），Core 的 CredentialApplyRejectedError 按 code
// 落到对应字段（typeId / 表单级）——错误一律 400 + 错误码，不带执照号
// 原文（隐私数据不进 actionData）。
// 导航入口由 #502 接上，本文件不改外壳。
import { useEffect, useRef } from "react";
import {
  data,
  Form,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/worker.credentials";
import type { ShouldRevalidateFunctionArgs } from "react-router";

import { requireRole } from "../auth/session.server";
// 类型名回落、到期日口径与状态色调与 Operator 的 Worker 详情页共用
//（#2827，UAT R4 Q2 2/2：两页一致是验收标准）。
import {
  credentialExpiresOn,
  credentialTypeName,
  STATE_TONE,
} from "../credentials/credential-display";
import {
  applyForCredential,
  credentialState,
  isCredentialApplyRejectedError,
  type WorkerCredentialState,
} from "../core/credential";
import { getServerRepository } from "../db/repository.server";
import {
  parseCredentialForm,
  type CredentialFormErrors,
} from "../worker/credential-form";
import { isNetworkErrorResult, withNetworkError } from "../form-network-error";
import { formResultOf } from "../form-result";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import { formatDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { fillTemplate } from "../i18n/template";
import { operatorTextContent } from "../i18n/content-lang";
import { getServerPhotoStore } from "../photos/photo-store.server";
import { getServerBatchContentTranslator } from "../translate/translator.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { Field, Input, Select } from "../ui/field";
import { PageHeader } from "../ui/page-header";
import { ShieldCheck } from "../ui/icons";
import { TranslatedText } from "../ui/translated-text";

/** 与 marketplace.server 共用同一写法：读系统时间，测试用假时钟推进。 */
const clock = { now: () => new Date() };

/** loader 下发给组件的行：服务端算好状态与展示串，不含 photoRef。 */
type CredentialRow = {
  id: string;
  typeName: string;
  state: WorkerCredentialState;
  /** localDayKey（YYYY-MM-DD）；pending / rejected 没有到期日。 */
  expiresOn: string | null;
  licenceNumber: string;
  /** 驳回理由原文（#2800）：只在当前状态是 rejected 时下发，其余为 null。 */
  rejectReason: string | null;
  /** 驳回理由的阅读者语言译文（#3537）：同语言、上游失败时不下发。 */
  translatedRejectReason?: string;
};

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const repo = getServerRepository();
  const [credentials, types] = await Promise.all([
    repo.listWorkerCredentials(user.id),
    repo.listCredentialTypes(),
  ]);
  const now = clock.now();
  const namesOf = (typeId: string) =>
    types.find((type) => type.id === typeId)?.names;
  // 白名单下发：photoRef 不出服务端（票面「隐私」）。
  const rows: CredentialRow[] = credentials.map((credential) => {
    const state = credentialState(credential, now);
    return {
      id: credential.id,
      typeName: credentialTypeName(namesOf(credential.typeId), lang, credential.typeId),
      state,
      expiresOn: credentialExpiresOn(credential.expiresAt),
      licenceNumber: credential.licenceNumber,
      // 驳回理由只在当前状态是 rejected 时下发（已通过后重新申请被驳回时，
      // 旧的通过仍有效；写法同 worker.identity.tsx）。
      rejectReason:
        state === "rejected" ? (credential.rejectReason ?? null) : null,
    };
  });
  // 驳回理由按阅读者语言机翻（#3537，写法同 worker.me 的 Ban 理由 #3533）：
  // 运营端没有存理由语言，先按内容推断原文语言再翻；一页的驳回理由一次
  // 批量取缓存（查库次数固定为 1，不随卡片数增长）。translateMany 不抛
  // 错：同语言、上游失败对应的结果都是 undefined，行不加
  // translatedRejectReason、照常显示原文。没有驳回行不调用。
  const rejectedRows = rows.filter(
    (row): row is CredentialRow & { rejectReason: string } =>
      row.rejectReason !== null,
  );
  if (rejectedRows.length > 0) {
    const translated = await getServerBatchContentTranslator()(
      rejectedRows.map((row) => operatorTextContent(row.rejectReason, lang)),
      lang,
    );
    for (const [index, text] of translated.entries()) {
      if (text !== undefined) {
        rejectedRows[index].translatedRejectReason = text;
      }
    }
  }
  return {
    lang,
    rows,
    // 表单选项只列启用的类型（停用类型不再接受新申请，#493）。
    types: types
      .filter((type) => type.active)
      .map((type) => ({
        id: type.id,
        name: credentialTypeName(type.names, lang, type.id),
      })),
  };
}

export async function action({ request }: Route.ActionArgs) {
  // 跨站 POST 不能存照片、写记录：先挡来源再读请求体、再 requireRole。
  // 403 要 throw 交给 root ErrorBoundary（#226，写法同 worker.me）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "worker");
  const form = await readFormData(request);
  // 逐项校验（#621）：照片类的拒绝（缺失 / 超大 / 非图片）必须在调
  // Core 之前——「不是图片类型」Core 不拒、照片会先存进去。失败 400，
  // 错误只带错误码，不回显执照号、不带照片（隐私数据不进 actionData）。
  const parsed = await parseCredentialForm(form);
  if (!parsed.ok) {
    return data({ errors: parsed.errors }, { status: 400 });
  }
  try {
    await applyForCredential(
      { repo: getServerRepository(), photos: getServerPhotoStore(), clock },
      user.id,
      parsed.value,
    );
  } catch (error) {
    // Core 的拒绝（执照号 / 类型 / 重复 pending）按 code 落到对应字段，
    // 都回 400；其他错误照常抛。vi.resetModules 会让 instanceof 失效，
    // 继续用 isCredentialApplyRejectedError 判断（写法同 #620）。
    if (isCredentialApplyRejectedError(error)) {
      const errors: CredentialFormErrors = {};
      switch (error.code) {
        case "invalid-licence-number":
          errors.licenceNumber = "licenceInvalid";
          break;
        case "unknown-type":
          errors.typeId = "typeUnknown";
          break;
        case "inactive-type":
          errors.typeId = "typeInactive";
          break;
        case "duplicate-pending":
          errors.form = "duplicatePending";
          break;
      }
      return data({ errors }, { status: 400 });
    }
    throw error;
  }
  return redirect("/worker/credentials");
}

// 网络中断留在原页（#3082，R6 IDV-012）：写法与 worker.identity 的
// clientAction 相同——中断转成 { networkError: true }（shouldRevalidate
// 配合返回 false，别让重跑 loader 的 .data GET 再撞一次断网跳 500）；
// 服务端的 403 / 校验错误 / redirect 原样抛出，行为不变。
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return withNetworkError(serverAction);
}

export function shouldRevalidate({
  actionResult,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (isNetworkErrorResult(actionResult)) {
    return false;
  }
  return defaultShouldRevalidate;
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "worker.credentials.metaTitle") },
  ];
}

export default function WorkerCredentialsPage() {
  const { lang, rows, types } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof clientAction>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  // #621：action 失败回逐项错误码（只码不带值），映射到字段下的文案；
  // form 级错误（重复 pending）不属于任何一个字段，单独在表单级提示。
  // actionData 是「逐项错误 | 网络中断 | undefined」的联合：按对象形状
  // 收窄（formResultOf，写法同 form-result.ts）再按 key 读取。
  const actionResult = formResultOf(actionData);
  const networkError =
    actionResult !== undefined && "networkError" in actionResult;
  const errors =
    actionResult !== undefined && "errors" in actionResult
      ? actionResult.errors
      : {};
  const fieldError = (
    code: CredentialFormErrors[keyof CredentialFormErrors],
  ): string | undefined =>
    code === undefined ? undefined : t(lang, `worker.credentials.error.${code}`);
  // 提交成功（redirect 回本页、actionData 为空）后清空表单，方便连续
  // 申请下一种类型；失败（400 带错误）不清空——本页 actionData 不带
  // 执照号（隐私），清掉就没法回填了，保留用户已填的内容。只在
  // POST 导航回到 idle 的边沿 reset，挂载与普通浏览不触发（写法同
  // operator.credential-types，但不照抄那边的 <Form key> 递增：换 key
  // 会把失败时用户填的内容也清掉）。
  const formRef = useRef<HTMLFormElement>(null);
  const posting =
    navigation.state !== "idle" && navigation.formMethod === "POST";
  const wasPostingRef = useRef(false);
  useEffect(() => {
    if (wasPostingRef.current && navigation.state === "idle" && actionData === undefined) {
      formRef.current?.reset();
    }
    wasPostingRef.current = posting;
  }, [posting, actionData]);
  // 到期提醒（票面）：提醒期的记录在页面顶部逐条列出。
  const reminders = rows.filter((row) => row.state === "expiringSoon");

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "worker.credentials.title")}
        description={t(lang, "worker.credentials.description")}
      />
      {reminders.length > 0 && (
        <Alert tone="warning" title={t(lang, "worker.credentials.reminderTitle")}>
          <ul className="flex flex-col gap-1">
            {reminders.map((row) => (
              <li key={row.id}>
                {fillTemplate(t(lang, "worker.credentials.reminder"), {
                  type: row.typeName,
                  // 到期日按界面语言格式化（#730），不直接显示 dayKey。
                  date: row.expiresOn ? formatDayKey(row.expiresOn, lang) : "",
                })}
              </li>
            ))}
          </ul>
        </Alert>
      )}
      {rows.length === 0 ? (
        <Card>
          <EmptyState
            icon={<ShieldCheck className="size-6" />}
            title={t(lang, "worker.credentials.empty.title")}
            description={t(lang, "worker.credentials.empty.description")}
          />
        </Card>
      ) : (
        rows.map((row) => (
          // 卡片包一层带可访问名称的 section（role=region，名称=类型名）：
          // e2e 与测试按 role 定位卡片，不依赖 DOM 层级（#730）。Card 不
          // 透传属性，所以名称放在外层 section；执照号是隐私数据，不进
          // 可访问名称。id 是通知的直达锚点（#3034：/worker/credentials#
          // cred-<id>），拼法与 notification-link 保持一致。
          <section key={row.id} id={`cred-${row.id}`} aria-label={row.typeName}>
            <Card>
              <CardHeader>
                <CardTitle>{row.typeName}</CardTitle>
                {/* 状态用色调 + 文字区分（MASTER.md 第 8 节），样式串只能
                    整写（同 StatusBadge）。 */}
                <span
                  className={`${STATE_TONE[row.state]} inline-flex items-center rounded-full px-2.5 py-1 text-[13px] font-semibold`}
                >
                  {t(lang, `worker.credentials.state.${row.state}`)}
                </span>
              </CardHeader>
              <dl className="mt-4 grid content-start gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
                {/* min-w-0：grid 子项默认 min-width:auto，64 位无空格执照号
                    会撑破卡片、手机出现横向滚动（CRED-029）。 */}
                <div className="min-w-0">
                  <dt className="text-[13px] font-medium text-muted-foreground">
                    {t(lang, "worker.credentials.column.licenceNumber")}
                  </dt>
                  <dd className="mt-0.5 break-all font-mono text-xs">
                    {row.licenceNumber}
                  </dd>
                </div>
                <div>
                  <dt className="text-[13px] font-medium text-muted-foreground">
                    {t(lang, "worker.credentials.column.expiresOn")}
                  </dt>
                  {/* 到期日按界面语言格式化（#730），不直接显示 dayKey。 */}
                  <dd className="mt-0.5 tabular-nums">
                    {row.expiresOn ? formatDayKey(row.expiresOn, lang) : "—"}
                  </dd>
                </div>
                {row.rejectReason !== null && (
                  // 驳回理由整行占满（原文可能很长），完整显示不截断（#2800）。
                  <div className="sm:col-span-2">
                    <dt className="text-[13px] font-medium text-muted-foreground">
                      {t(lang, "worker.credentials.column.rejectReason")}
                    </dt>
                    {/* Operator 写的理由按阅读者语言机翻（#3537）：有译文
                        时显示译文、机翻标记与「查看原文」展开区，没有时只
                        显示原文（TranslatedText 统一处理，换行保留在内）。 */}
                    <dd
                      data-testid="credential-reject-reason"
                      className="mt-0.5 break-words"
                    >
                      <TranslatedText
                        lang={lang}
                        original={row.rejectReason}
                        translated={row.translatedRejectReason}
                      />
                    </dd>
                  </div>
                )}
              </dl>
            </Card>
          </section>
        ))
      )}
      {/* 申请表单：证件照片是隐私数据，本页不回显（照片只给 Operator 看）。 */}
      <Card>
        <CardTitle>{t(lang, "worker.credentials.form.title")}</CardTitle>
        {/* 网络中断（#3082）：不跳错误页、不清空表单（重置 effect 只认
            actionData === undefined），再点提交即可重试。 */}
        {networkError && (
          <p
            role="alert"
            data-testid="credentials-network-error"
            className="mt-4 text-sm text-destructive"
          >
            {t(lang, "common.error.network")}
          </p>
        )}
        <Form
          method="post"
          encType="multipart/form-data"
          className="mt-4"
          ref={formRef}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={t(lang, "worker.credentials.form.type")}
              error={fieldError(errors.typeId)}
            >
              {(control) => (
                <Select name="typeId" required {...control}>
                  <option value="">
                    {t(lang, "worker.credentials.form.typePlaceholder")}
                  </option>
                  {types.map((type) => (
                    <option key={type.id} value={type.id}>
                      {type.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field
              label={t(lang, "worker.credentials.form.licenceNumber")}
              help={t(lang, "worker.credentials.form.licenceNumberHelp")}
              error={fieldError(errors.licenceNumber)}
            >
              {(control) => (
                <Input
                  {...control}
                  name="licenceNumber"
                  autoComplete="off"
                  maxLength={64}
                />
              )}
            </Field>
            <Field
              label={t(lang, "worker.credentials.form.photo")}
              help={t(lang, "worker.credentials.form.photoHelp")}
              error={fieldError(errors.photo)}
            >
              {(control) => (
                <Input
                  {...control}
                  type="file"
                  name="photo"
                  // 与服务端 safePhotoContentType 白名单一致（#319）：只
                  // 许白名单里的图片类型；绕过 accept 的请求体由 action 挡。
                  accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
                  required
                />
              )}
            </Field>
          </div>
          {/* 表单级错误（重复 pending）：不属于单个字段，不与字段错误重复。 */}
          {errors.form !== undefined && (
            <p role="alert" className="mt-4 text-sm text-destructive">
              {fieldError(errors.form)}
            </p>
          )}
          <div className="mt-4">
            <Button
              type="submit"
              loading={submitting}
              loadingLabel={t(lang, "worker.credentials.form.submitting")}
            >
              {t(lang, "worker.credentials.form.submit")}
            </Button>
          </div>
        </Form>
      </Card>
    </div>
  );
}
