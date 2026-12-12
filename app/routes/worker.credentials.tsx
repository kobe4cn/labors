// Worker 的 Credential 页 /worker/credentials（#620，Credential 4a/11）：
// 列出自己的全部申请（含驳回后重新申请的多条、停用类型的历史记录）、
// 到期前 30 天内的站内提醒（#14 的 decided 决定）、提交一条合法申请。
// loader 用 credentialState 在读取时判定状态（不跑后台任务、不改写
// 记录），按白名单只下发 id、类型名称、状态、到期日（localDayKey）与
// 执照号——photoRef 是隐私数据，绝不下发（照片只给 Operator 看，#14
// 决定 4）；表单选项只列启用的类型。action 先挡跨站 POST（throw 给
// root ErrorBoundary，#226）再读表单；照片缺失挡 400，Core 的
// CredentialApplyRejectedError 统一回 400 + 通用错误码（逐项错误文案
// 在下一张子票）——错误不带执照号原文（隐私数据不进 actionData）。
// 导航入口由 #502 接上，本文件不改外壳。
import {
  data,
  Form,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/worker.credentials";

import { requireRole } from "../auth/session.server";
import {
  applyForCredential,
  credentialState,
  isCredentialApplyRejectedError,
  type WorkerCredentialState,
} from "../core/credential";
import type { CredentialType } from "../core/ports";
import { getServerRepository } from "../db/repository.server";
import { MAX_PHOTO_BYTES } from "../worker/evidence-form";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t, type Lang } from "../i18n";
import { localDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { getServerPhotoStore } from "../photos/photo-store.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { Field, Input, Select } from "../ui/field";
import { PageHeader } from "../ui/page-header";
import { ShieldCheck } from "../ui/icons";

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
};

/**
 * Credential 类型的显示名称（本票 decided 决定）：names[lang] →
 * names["zh-CN"] → names.en → typeId。不用 categoryDisplayName——它先查
 * `category.name.<id>`，electrician 一类 id 可能命中 Category 预置文案。
 * names 类型上两键必填，空串兜底按缺名称处理。
 */
function credentialTypeName(
  names: CredentialType["names"] | undefined,
  lang: Lang,
  typeId: string,
): string {
  const nonEmpty = (value: unknown): string | undefined =>
    typeof value === "string" && value !== "" ? value : undefined;
  // names 只有 en 与 zh-CN：zh-CN、zh-TW 都取 zh-CN。
  const preferred = lang === "en" ? names?.en : names?.["zh-CN"];
  return (
    nonEmpty(preferred) ??
    nonEmpty(names?.["zh-CN"]) ??
    nonEmpty(names?.en) ??
    typeId
  );
}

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
  const rows: CredentialRow[] = credentials.map((credential) => ({
    id: credential.id,
    typeName: credentialTypeName(namesOf(credential.typeId), lang, credential.typeId),
    state: credentialState(credential, now),
    expiresOn:
      credential.expiresAt === undefined
        ? null
        : // expiresAt 是「最后有效日的次日 NZ 00:00」（#497 parseExpiryDate），
          // 显示 Operator 填的那一天要往前退 1 毫秒再取日期，否则晚一天。
          localDayKey(new Date(credential.expiresAt.getTime() - 1)),
    licenceNumber: credential.licenceNumber,
  }));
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
  // 没有照片（缺字段、字符串、空文件）挡 400：照片是申请的必填项。
  const photoEntry = form.get("photo");
  // 单张上限同完工凭证（MAX_PHOTO_BYTES，10 MB）：超了 400、不存照片。
  if (
    !(photoEntry instanceof File) ||
    photoEntry.size === 0 ||
    photoEntry.size > MAX_PHOTO_BYTES
  ) {
    return data({ error: "rejected" as const }, { status: 400 });
  }
  const photo = {
    data: new Uint8Array(await photoEntry.arrayBuffer()),
    // 客户端 File.type 直通的未校验输入：白名单由 Core 的
    // safePhotoContentType 在 put 前处理（#319），路由不过滤。
    contentType: photoEntry.type,
  };
  try {
    await applyForCredential(
      { repo: getServerRepository(), photos: getServerPhotoStore(), clock },
      user.id,
      { typeId: form.get("typeId"), licenceNumber: form.get("licenceNumber"), photo },
    );
  } catch (error) {
    // 执照号 / 类型不合规、重复 pending：统一 400 + 通用错误码，逐项
    // 错误文案在下一张子票。其他错误照常抛。
    if (isCredentialApplyRejectedError(error)) {
      return data({ error: "rejected" as const }, { status: 400 });
    }
    throw error;
  }
  return redirect("/worker/credentials");
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "worker.credentials.metaTitle") },
  ];
}

/** 状态的展示色调（语义 token）：颜色只是辅助，文字本身已可区分。 */
const STATE_TONE: Record<WorkerCredentialState, string> = {
  pending: "bg-info-soft text-info",
  valid: "bg-success-soft text-success",
  expiringSoon: "bg-warning-soft text-warning",
  expired: "bg-destructive-soft text-destructive",
  rejected: "bg-destructive-soft text-destructive",
};

/** 字典文案不支持下划线插值：占位符在页面里替换（split/join，值里的
 * `$` 等字符不会被当作替换模式）。 */
function fillTemplate(
  template: string,
  values: { type: string; date: string },
): string {
  return template
    .split("{type}")
    .join(values.type)
    .split("{date}")
    .join(values.date);
}

export default function WorkerCredentialsPage() {
  const { lang, rows, types } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  const failed = actionData !== undefined;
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
                  date: row.expiresOn ?? "",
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
          <Card key={row.id}>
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
              <div>
                <dt className="text-[13px] font-medium text-muted-foreground">
                  {t(lang, "worker.credentials.column.licenceNumber")}
                </dt>
                <dd className="mt-0.5 font-mono text-xs">{row.licenceNumber}</dd>
              </div>
              <div>
                <dt className="text-[13px] font-medium text-muted-foreground">
                  {t(lang, "worker.credentials.column.expiresOn")}
                </dt>
                <dd className="mt-0.5 tabular-nums">
                  {row.expiresOn ?? "—"}
                </dd>
              </div>
            </dl>
          </Card>
        ))
      )}
      {/* 申请表单：证件照片是隐私数据，本页不回显（照片只给 Operator 看）。 */}
      <Card>
        <CardTitle>{t(lang, "worker.credentials.form.title")}</CardTitle>
        <Form method="post" encType="multipart/form-data" className="mt-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t(lang, "worker.credentials.form.type")}>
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
            >
              {(control) => (
                <Input {...control} type="file" name="photo" accept="image/*" required />
              )}
            </Field>
          </div>
          {failed && (
            <p role="alert" className="mt-4 text-sm text-destructive">
              {t(lang, "worker.credentials.error.rejected")}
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
