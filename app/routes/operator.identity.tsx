// Operator 身份核验审核队列（#2517，身份核验 5b/14）：待审核记录按提交
// 顺序（seq 升序，listPending）列出，每条并排显示证件照、自拍与工作权利
// 证明（走 /photos/:ref，访问控制见 #2515 / #2751），另显示 Worker 名字、
// 证件类型、Worker 提交的有效期与工作权利类型 / 护照签发国（#2754）。
// 每条记录可「驳回」（5b，ADR 0021：必须填理由，理由 Worker 能看到）或
// 「通过」（#2593，5c：可改正有效期，必须填证件上的法定姓名与证件号码；
// #2754：确认工作权利类型，允许自雇的开放工签必须录签证到期日与签证
// 号码，三项经 encryptSensitiveText 加密后才入库）。审核
// 后记录离开队列，Worker 收到 identityVerificationReviewed 站内通知
//（不带理由，#27 红线）；通知发送失败只记日志、不回滚审核。general、
// finance 两档都能审（不传 permission，ADR 0006）。审核人只取
// requireOperator 返回的 user.id，不读表单；照片 ref 只在本页下发，页面
// 数据绝不下发 legalNameEnc / idNumberEnc，出错时也不回显姓名与证件号
//（只回显有效期），理由、姓名、证件号都不进日志。照片按 contain 完整
// 显示、外包原图链接（仍是 /photos/:ref，16a #2662）；有效期展示走
// formatDayKey 按界面语言本地化（date 控件仍是原始 YYYY-MM-DD）；审核
// 成功 redirect 回本页带 ?done=，页面按 role=status 提示。之前被驳回过的
// Worker 重新提交时，卡片标「重新提交」并显示上次驳回理由（16b #2664，
// latestRejectedFor 一次批量取回）。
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
import { type AuditEntry } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import {
  approveIdentityVerification,
  MAX_IDENTITY_TEXT_LENGTH,
  MAX_VISA_NUMBER_LENGTH,
  rejectIdentityVerification,
} from "../core/identity-review";
import {
  getServerIdentityVerificationStore,
  getServerNotifier,
} from "../core/marketplace.server";
import {
  WORK_RIGHTS_TYPES,
  type PassportCountry,
  type WorkRightsType,
} from "../core/identity-verification";
import { getServerRepository } from "../db/repository.server";
import type { TextErrorCode } from "../core/text-fields";
import { encryptSensitiveText } from "../worker/bank-account-crypto.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import { formatDateTime, formatDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { singleString } from "../operator/category-form";
import { loadUserNames } from "../operator/user-names";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { IDENTITY_DOCUMENT_TYPE_KEY, WORK_RIGHTS_TYPE_KEY } from "../ui/identity-status";
import { Field, Input, Select } from "../ui/field";
import { PageHeader } from "../ui/page-header";
import { StatusBadge } from "../ui/status-badge";
import { Camera } from "../ui/icons";

/** loader 下发给组件的行：展示串（Worker 名、类型名、时间）已在服务端拼好。 */
type IdentityRow = {
  id: string;
  workerName: string;
  typeName: string;
  expiresOn: string;
  expiresOnText: string;
  submittedAt: string;
  idPhotoUrl: string;
  selfieUrl: string;
  /**
   * 工作权利类型与护照签发国（#2754）：记录没带（存量 / 未选）为 null，
   * 页面显示「未提交」；签证号不在这——通过前还没录，通过后也绝不下发。
   */
  workRightsType: WorkRightsType | null;
  passportCountry: PassportCountry | null;
  /** 工作权利证明的 /photos 地址；没交证明（免交或存量）为 null。 */
  workRightsProofUrl: string | null;
  /** 这个 Worker 有任何驳回记录（#2664）：不能看 identityStatus——已通过后再提交被驳回时状态仍是 verified。 */
  resubmitted: boolean;
  /** 最近一次驳回的理由；没被驳回过时不带这个键。 */
  lastRejectReason?: string;
};

/** 逐字段错误：值是 identity.review.error.<值> 的字典 key 后缀。 */
type ReviewFieldErrors = {
  expiresOn?: "expiresOnInvalid";
  legalName?: "legalNameMissing" | "legalNameTooLong" | "invalidCharacters";
  idNumber?: "idNumberMissing" | "idNumberTooLong" | "invalidCharacters";
  workRightsType?: "workRightsTypeInvalid";
  visaExpiresOn?: "visaExpiresOnInvalid";
  visaNumber?: "visaNumberMissing" | "visaNumberInvalid";
  reason?: "reasonMissing" | "reasonTooLong" | "invalidCharacters";
};

/**
 * action 400 / 409 时下发的错误（页面按 id 落到对应行）：400 是字段错误，
 * 通过表单出错时回显 Operator 填的有效期、工作权利类型与签证到期日
 * （姓名、证件号、签证号不回显）；409 是记录已不在队列。
 */
type ReviewError =
  | {
      id: string;
      errors: ReviewFieldErrors;
      expiresOn?: string;
      workRightsType?: string;
      visaExpiresOn?: string;
    }
  | { id: string; error: "notPending" };

/** 文本字段的错误码 → 字典 key 后缀（三个文本字段共用 invalidCharacters）。 */
function textErrorKey<M extends string, L extends string>(
  code: TextErrorCode,
  missing: M,
  tooLong: L,
): M | L | "invalidCharacters" {
  switch (code) {
    case "required":
      return missing;
    case "tooLong":
      return tooLong;
    case "invalidCharacters":
      return "invalidCharacters";
  }
}

/**
 * 成功提示的 URL 参数（多实例部署不能用进程内 flash，#1112）：只认恰好
 * 一个白名单值，其他取值（未知值、空串、大小写变体、重复键）一律当作
 * 没有。
 */
function doneOf(request: Request): "approved" | "rejected" | null {
  const values = new URL(request.url).searchParams.getAll("done");
  if (values.length !== 1) {
    return null;
  }
  const value = values[0];
  return value === "approved" || value === "rejected" ? value : null;
}

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：审核不区分普通运营 / 财务（#2517，ADR 0006）。
  await requireOperator(request);
  const lang = await getLang(request);
  const store = getServerIdentityVerificationStore();
  const pending = await store.listPending();
  const workerIds = pending.map((verification) => verification.workerId);
  // Worker 名的取法（#1689 口径）：displayName → 种子预置名 → id 本身，
  // 待审行的 Worker id 去重后一次批量取回；上次驳回理由同样一次批量取回
  //（#2664），查库次数不随行数增长。
  const [workerName, rejections] = await Promise.all([
    loadUserNames(getServerRepository(), workerIds, lang),
    store.latestRejectedFor(workerIds),
  ]);
  const rows: IdentityRow[] = pending.map((verification) => {
    const rejection = rejections.get(verification.workerId);
    return {
      id: verification.id,
      workerName: workerName(verification.workerId),
      typeName: t(lang, IDENTITY_DOCUMENT_TYPE_KEY[verification.documentType]),
      expiresOn: verification.expiresOn,
      expiresOnText: formatDayKey(verification.expiresOn, lang),
      submittedAt: formatDateTime(verification.submittedAt, lang),
      idPhotoUrl: `/photos/${verification.idPhotoRef}`,
      selfieUrl: `/photos/${verification.selfieRef}`,
      // 工作权利三列只给展示要用的最小字段（#2754）：不展开整条记录，
      // 签证号密文（通过后才有）与密文字段都不进页面数据。
      workRightsType: verification.workRightsType ?? null,
      passportCountry: verification.passportCountry ?? null,
      workRightsProofUrl:
        verification.workRightsProofRef === undefined
          ? null
          : `/photos/${verification.workRightsProofRef}`,
      resubmitted: rejection !== undefined,
      ...(rejection === undefined ? {} : { lastRejectReason: rejection.rejectReason }),
    };
  });
  return { lang, rows, done: doneOf(request) };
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
  // intent 值严格相等且恰好一个（getAll）：空串、大小写变体、重复键一律
  // 400，不落到任何分支。
  const intents = form.getAll("intent");
  const intent = intents.length === 1 ? intents[0] : undefined;
  if (intent !== "reject" && intent !== "approve") {
    return data(null, { status: 400 });
  }
  const id = singleString(form, "id");
  if (id === null) {
    return data(null, { status: 400 });
  }
  const notPending = data(
    { id, error: "notPending" } satisfies ReviewError,
    { status: 409 },
  );
  if (intent === "approve") {
    const expiresOn = singleString(form, "expiresOn");
    const workRightsType = singleString(form, "workRightsType");
    const visaExpiresOn = singleString(form, "visaExpiresOn");
    // 审核时刻（含「有效期晚于今天」的判定）用调用 Core 前的当前时刻。
    // 审计与业务写同事务（ADR 0027）：命令成功才落一条审计，条目只带 ID
    //（姓名、证件号等隐私数据不进审计）。redirect / 错误响应按返回值
    // 分支，放在 runAudited 外面。
    const approved = await getServerAuditLog().runAudited(
      (result): readonly AuditEntry[] =>
        result.ok
          ? [
              {
                actor: { kind: "user", userId: user.id },
                action: "identity.approve",
                subject: { type: "user", id: result.record.workerId },
                object: { type: "identityVerification", id: result.record.id },
                scopeOrganizationId: null,
                reason: null,
              },
            ]
          : [],
      () =>
        approveIdentityVerification(
          {
            store: getServerIdentityVerificationStore(),
            notifier: getServerNotifier(),
            encrypt: encryptSensitiveText,
          },
          user.id,
          id,
          {
            expiresOn,
            legalName: singleString(form, "legalName"),
            idNumber: singleString(form, "idNumber"),
            workRightsType,
            visaExpiresOn,
            visaNumber: singleString(form, "visaNumber"),
          },
          new Date(),
        ),
    );
    if (approved.ok) {
      return redirect("/operator/identity?done=approved");
    }
    if (approved.error === "not-pending") {
      return notPending;
    }
    const errors: ReviewFieldErrors = {};
    if (approved.errors.expiresOn) errors.expiresOn = "expiresOnInvalid";
    if (approved.errors.legalName) {
      errors.legalName = textErrorKey(
        approved.errors.legalName,
        "legalNameMissing",
        "legalNameTooLong",
      );
    }
    if (approved.errors.idNumber) {
      errors.idNumber = textErrorKey(
        approved.errors.idNumber,
        "idNumberMissing",
        "idNumberTooLong",
      );
    }
    if (approved.errors.workRightsType) errors.workRightsType = "workRightsTypeInvalid";
    if (approved.errors.visaExpiresOn) errors.visaExpiresOn = "visaExpiresOnInvalid";
    if (approved.errors.visaNumber) {
      errors.visaNumber =
        approved.errors.visaNumber === "missing" ? "visaNumberMissing" : "visaNumberInvalid";
    }
    // 回显只带有效期、类型与签证到期日；姓名、证件号与签证号不回显。
    return data(
      {
        id,
        errors,
        expiresOn: expiresOn ?? "",
        workRightsType: workRightsType ?? "",
        visaExpiresOn: visaExpiresOn ?? "",
      } satisfies ReviewError,
      { status: 400 },
    );
  }
  // 驳回时刻用调用 Core 前的当前时刻，不用页面加载时的时刻。审计条目
  // 只带 ID，理由是 trim 后落库的驳回理由（Worker 可见的那份）。
  const result = await getServerAuditLog().runAudited(
    (result): readonly AuditEntry[] =>
      result.ok
        ? [
            {
              actor: { kind: "user", userId: user.id },
              action: "identity.reject",
              subject: { type: "user", id: result.record.workerId },
              object: { type: "identityVerification", id: result.record.id },
              scopeOrganizationId: null,
              reason: result.record.rejectReason ?? null,
            },
          ]
        : [],
    () =>
      rejectIdentityVerification(
        {
          store: getServerIdentityVerificationStore(),
          // 只写站内的 notifier（同 credentials 页）：不发短信。
          notifier: getServerNotifier(),
        },
        user.id,
        id,
        singleString(form, "reason"),
        new Date(),
      ),
  );
  if (!result.ok) {
    if (result.error === "reason-invalid") {
      // 理由缺失 / 超长 / 非法字符：400 落到理由字段，记录仍在队列。
      return data(
        {
          id,
          errors: {
            reason: textErrorKey(result.reason, "reasonMissing", "reasonTooLong"),
          },
        } satisfies ReviewError,
        { status: 400 },
      );
    }
    // not-pending / not-found：记录已审过或已不在队列（队列只列
    // pending，行是 stale 的），都按 409 + notPending 文案。
    return notPending;
  }
  return redirect("/operator/identity?done=rejected");
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "identity.review.metaTitle") },
  ];
}

/** 每个字段允许的错误 key 后缀：actionData 里不在名单上的值一律丢掉。 */
const FIELD_ERROR_KEYS: {
  [F in keyof ReviewFieldErrors]-?: readonly NonNullable<ReviewFieldErrors[F]>[];
} = {
  expiresOn: ["expiresOnInvalid"],
  legalName: ["legalNameMissing", "legalNameTooLong", "invalidCharacters"],
  idNumber: ["idNumberMissing", "idNumberTooLong", "invalidCharacters"],
  workRightsType: ["workRightsTypeInvalid"],
  visaExpiresOn: ["visaExpiresOnInvalid"],
  visaNumber: ["visaNumberMissing", "visaNumberInvalid"],
  reason: ["reasonMissing", "reasonTooLong", "invalidCharacters"],
};

function pickFieldError<T extends string>(
  errors: object,
  field: keyof ReviewFieldErrors,
  allowed: readonly T[],
): T | undefined {
  // 只读自有属性：不走原型链，也不需要类型断言。
  const value: unknown = Object.getOwnPropertyDescriptor(errors, field)?.value;
  return allowed.find((key) => key === value);
}

/** 页面按行展示的错误（字段错误 + 409 + 回显的值；签证号不回显）。 */
type RowError = {
  id: string;
  fields: ReviewFieldErrors;
  notPending: boolean;
  expiresOn?: string;
  workRightsType?: string;
  visaExpiresOn?: string;
};

/** actionData 过了序列化，先确认形状再取键（同 operator.credentials.tsx）。 */
function reviewErrorOf(actionData: unknown): RowError | undefined {
  if (typeof actionData !== "object" || actionData === null) {
    return undefined;
  }
  if (!("id" in actionData) || typeof actionData.id !== "string") {
    return undefined;
  }
  const { id } = actionData;
  if ("error" in actionData && actionData.error === "notPending") {
    return { id, fields: {}, notPending: true };
  }
  if (
    !("errors" in actionData) ||
    typeof actionData.errors !== "object" ||
    actionData.errors === null
  ) {
    return undefined;
  }
  const raw = actionData.errors;
  const fields: ReviewFieldErrors = {
    expiresOn: pickFieldError(raw, "expiresOn", FIELD_ERROR_KEYS.expiresOn),
    legalName: pickFieldError(raw, "legalName", FIELD_ERROR_KEYS.legalName),
    idNumber: pickFieldError(raw, "idNumber", FIELD_ERROR_KEYS.idNumber),
    workRightsType: pickFieldError(raw, "workRightsType", FIELD_ERROR_KEYS.workRightsType),
    visaExpiresOn: pickFieldError(raw, "visaExpiresOn", FIELD_ERROR_KEYS.visaExpiresOn),
    visaNumber: pickFieldError(raw, "visaNumber", FIELD_ERROR_KEYS.visaNumber),
    reason: pickFieldError(raw, "reason", FIELD_ERROR_KEYS.reason),
  };
  // 回显 Operator 刚填的值（签证号不回显，不在名单里）。
  const echoedWorkRightsType =
    "workRightsType" in actionData && typeof actionData.workRightsType === "string"
      ? actionData.workRightsType
      : undefined;
  const echoedVisaExpiresOn =
    "visaExpiresOn" in actionData && typeof actionData.visaExpiresOn === "string"
      ? actionData.visaExpiresOn
      : undefined;
  const expiresOn =
    "expiresOn" in actionData && typeof actionData.expiresOn === "string"
      ? actionData.expiresOn
      : undefined;
  return {
    id,
    fields,
    notPending: false,
    expiresOn,
    workRightsType: echoedWorkRightsType,
    visaExpiresOn: echoedVisaExpiresOn,
  };
}

export default function OperatorIdentityPage() {
  const { lang, rows, done } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  const reviewError = reviewErrorOf(actionData);
  // 只有正在提交的那一行、那个按钮转圈：行内表单带隐藏 id 与 intent。
  const submittingId = navigation.formData?.get("id");
  const submittingRowId =
    submitting && typeof submittingId === "string" ? submittingId : null;
  const submittingIntent = navigation.formData?.get("intent");

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "identity.review.title")}
        description={t(lang, "identity.review.description")}
      />
      {/* 审核成功提示：redirect 回本页（?done=）后按 role=status 播报。
          表单提交到当前 URL（仍带 ?done=），400 后有 actionData（字段
          错误），不再显示成功提示，免得和字段错误矛盾（同 worker.me
          .auto-grab、operator.open-phases 的写法）。 */}
      {done && actionData === undefined && (
        <p role="status" className="text-sm text-muted-foreground">
          {t(
            lang,
            done === "approved"
              ? "identity.review.approved"
              : "identity.review.rejected",
          )}
        </p>
      )}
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
          const rowError = reviewError?.id === row.id ? reviewError : undefined;
          const fieldError = (key: ReviewFieldErrors[keyof ReviewFieldErrors]) =>
            key === undefined ? undefined : t(lang, `identity.review.error.${key}`);
          return (
            <Card key={row.id}>
              <CardHeader>
                <div className="flex flex-wrap items-center gap-2">
                  <CardTitle>{row.typeName}</CardTitle>
                  {row.resubmitted ? (
                    <StatusBadge
                      status="identityResubmitted"
                      label={t(lang, "identity.review.resubmitted")}
                    />
                  ) : null}
                </div>
                <p className="text-sm text-muted-foreground">
                  {t(lang, "identity.review.submittedAt")}{" "}
                  <span className="tabular-nums">{row.submittedAt}</span>
                </p>
              </CardHeader>
              {/* 证件照与自拍并排对照（ADR 0021 的人工审核）；两张照片
                  都只回给 Operator（/photos/:ref 的 Operator 分支，#2515），
                  alt 不带证件号等隐私数据。contain 完整显示不裁切（证件
                  边角上的信息裁掉就核不了），浅底色托住透明图；链接仍是
                  原来的 /photos/:ref（ADR 0021：不新增公开地址），在新
                  标签页打开原图。 */}
              <div className="mt-4 grid gap-4 sm:grid-cols-[auto_1fr]">
                <div className="flex gap-4">
                  <figure className="min-w-0">
                    <figcaption className="mb-1.5 text-[13px] font-medium text-muted-foreground">
                      {t(lang, "identity.review.idPhoto")}
                    </figcaption>
                    <a
                      href={row.idPhotoUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={t(lang, "identity.review.viewIdPhotoOriginal")}
                      className="block"
                    >
                      <img
                        src={row.idPhotoUrl}
                        alt={t(lang, "identity.review.idPhotoAlt")}
                        className="size-40 rounded-control border border-border bg-muted object-contain"
                      />
                    </a>
                  </figure>
                  <figure className="min-w-0">
                    <figcaption className="mb-1.5 text-[13px] font-medium text-muted-foreground">
                      {t(lang, "identity.review.selfie")}
                    </figcaption>
                    <a
                      href={row.selfieUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={t(lang, "identity.review.viewSelfieOriginal")}
                      className="block"
                    >
                      <img
                        src={row.selfieUrl}
                        alt={t(lang, "identity.review.selfieAlt")}
                        className="size-40 rounded-control border border-border bg-muted object-contain"
                      />
                    </a>
                  </figure>
                  {/* 工作权利证明（#2754）：与证件照、自拍并排第三张；
                      没交证明（免交或存量）显示同尺寸占位块，不放链接。 */}
                  {row.workRightsProofUrl ? (
                    <figure className="min-w-0">
                      <figcaption className="mb-1.5 text-[13px] font-medium text-muted-foreground">
                        {t(lang, "identity.review.workRights.proof")}
                      </figcaption>
                      <a
                        href={row.workRightsProofUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={t(lang, "identity.review.workRights.proofAlt")}
                        className="block"
                      >
                        <img
                          src={row.workRightsProofUrl}
                          alt={t(lang, "identity.review.workRights.proofAlt")}
                          className="size-40 rounded-control border border-border bg-muted object-contain"
                        />
                      </a>
                    </figure>
                  ) : (
                    <figure className="min-w-0">
                      <figcaption className="mb-1.5 text-[13px] font-medium text-muted-foreground">
                        {t(lang, "identity.review.workRights.proof")}
                      </figcaption>
                      <div className="flex size-40 items-center justify-center rounded-control border border-border bg-muted px-2 text-center text-[13px] text-muted-foreground">
                        {t(lang, "identity.review.workRights.notSubmitted")}
                      </div>
                    </figure>
                  )}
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
                      {t(lang, "identity.review.expiresOn")}
                    </dt>
                    <dd className="mt-0.5 tabular-nums">{row.expiresOnText}</dd>
                  </div>
                  {/* Worker 提交的工作权利类型 / 护照签发国（#2754）：类型
                      是 Operator 通过时要确认的项，没提交显示「未提交」；
                      签发国只在交了才显示。 */}
                  <div>
                    <dt className="text-[13px] font-medium text-muted-foreground">
                      {t(lang, "identity.review.workRights.type")}
                    </dt>
                    <dd className="mt-0.5 font-medium">
                      {row.workRightsType
                        ? t(lang, WORK_RIGHTS_TYPE_KEY[row.workRightsType])
                        : t(lang, "identity.review.workRights.notSubmitted")}
                    </dd>
                  </div>
                  {row.passportCountry ? (
                    <div>
                      <dt className="text-[13px] font-medium text-muted-foreground">
                        {t(lang, "identity.review.workRights.passportCountry")}
                      </dt>
                      <dd className="mt-0.5">
                        {t(lang, `identity.workRights.country.${row.passportCountry}`)}
                      </dd>
                    </div>
                  ) : null}
                  {/* 上次驳回理由（#2664）：Operator 自己写的审核内容，只在
                      本页显示，不进日志；空串（历史数据没写理由）不显示。 */}
                  {row.lastRejectReason ? (
                    <div className="sm:col-span-2">
                      <dt className="text-[13px] font-medium text-muted-foreground">
                        {t(lang, "identity.review.lastRejectReason")}
                      </dt>
                      <dd className="mt-0.5 whitespace-pre-wrap break-words">{row.lastRejectReason}</dd>
                    </div>
                  ) : null}
                </dl>
              </div>
              {rowError?.notPending ? (
                <p className="mt-4 text-sm text-destructive">
                  {t(lang, "identity.review.error.notPending")}
                </p>
              ) : null}
              {/* 通过：有效期默认是 Worker 填的值（出错时回显 Operator 刚填
                  的），姓名与证件号不预填、出错也不由服务端回显。 */}
              <Form method="post" className="mt-4">
                <input type="hidden" name="id" value={row.id} />
                <div className="grid gap-4 sm:grid-cols-3">
                  <Field
                    label={t(lang, "identity.review.expiresOn")}
                    help={t(lang, "identity.review.expiresOnHelp")}
                    error={fieldError(rowError?.fields.expiresOn)}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        type="date"
                        name="expiresOn"
                        defaultValue={rowError?.expiresOn ?? row.expiresOn}
                      />
                    )}
                  </Field>
                  <Field
                    label={t(lang, "identity.review.legalName")}
                    error={fieldError(rowError?.fields.legalName)}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        name="legalName"
                        autoComplete="off"
                        maxLength={MAX_IDENTITY_TEXT_LENGTH}
                      />
                    )}
                  </Field>
                  <Field
                    label={t(lang, "identity.review.idNumber")}
                    error={fieldError(rowError?.fields.idNumber)}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        name="idNumber"
                        autoComplete="off"
                        maxLength={MAX_IDENTITY_TEXT_LENGTH}
                      />
                    )}
                  </Field>
                </div>
                {/* 工作权利确认（#2754）：类型从三类里选、预填 Worker 所选
                    （没提交放空占位，必须选一项才能通过），只有开放工签
                    校验并保存签证项。签证号录完即加密，不预填、出错不回显。 */}
                <div className="mt-4 grid gap-4 sm:grid-cols-3">
                  <Field
                    label={t(lang, "identity.review.workRights.type")}
                    error={fieldError(rowError?.fields.workRightsType)}
                  >
                    {(control) => (
                      <Select
                        {...control}
                        name="workRightsType"
                        defaultValue={rowError?.workRightsType ?? row.workRightsType ?? ""}
                      >
                        <option value="">
                          {t(lang, "identity.review.workRights.typePlaceholder")}
                        </option>
                        {WORK_RIGHTS_TYPES.map((type) => (
                          <option key={type} value={type}>
                            {t(lang, WORK_RIGHTS_TYPE_KEY[type])}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                  <Field
                    label={t(lang, "identity.review.workRights.visaExpiresOn")}
                    help={t(lang, "identity.review.workRights.visaExpiresOnHelp")}
                    error={fieldError(rowError?.fields.visaExpiresOn)}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        type="date"
                        name="visaExpiresOn"
                        defaultValue={rowError?.visaExpiresOn ?? ""}
                      />
                    )}
                  </Field>
                  <Field
                    label={t(lang, "identity.review.workRights.visaNumber")}
                    help={t(lang, "identity.review.workRights.visaNumberHelp")}
                    error={fieldError(rowError?.fields.visaNumber)}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        name="visaNumber"
                        autoComplete="off"
                        maxLength={MAX_VISA_NUMBER_LENGTH}
                      />
                    )}
                  </Field>
                </div>
                <div className="mt-4 flex flex-wrap items-center gap-2">
                  <Button
                    type="submit"
                    name="intent"
                    value="approve"
                    loading={rowSubmitting && submittingIntent === "approve"}
                    loadingLabel={t(lang, "identity.review.approve")}
                  >
                    {t(lang, "identity.review.approve")}
                  </Button>
                </div>
              </Form>
              <Form method="post" className="mt-6 border-t border-border pt-4">
                <input type="hidden" name="id" value={row.id} />
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field
                    label={t(lang, "identity.review.reason")}
                    help={t(lang, "identity.review.reasonHelp")}
                    error={fieldError(rowError?.fields.reason)}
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
                <div className="mt-4 flex flex-wrap items-center gap-2">
                  <Button
                    type="submit"
                    name="intent"
                    value="reject"
                    variant="destructive"
                    loading={rowSubmitting && submittingIntent === "reject"}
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
