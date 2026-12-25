// Operator Worker 详情页的「身份核验」区块（#2649，15b/15；#2683 并入）：
// 核验状态、证件类型、有效期、最近一次审核时间、被驳回过时的最近一次驳
// 回理由，以及证件照是否已删除——未删时显示证件照与自拍（走 /photos/:ref，
// 访问控制 #2515 已做好），已删时不渲染证件照 <img>、显示「已删除」，
// 自拍不受删除规则影响。法定姓名与证件号码不在本区块显示（用户
// 2026-12-23 拍板，ADR 0021），「点开查看并记审计日志」另开票。
// 工作权利（#2760，ADR 0023）：同一 <dl> 加显工作权利类型与签证到期日
// （记录没带工作权利类型时不渲染），推导与 Worker 核验页同一口径；签证
// 号码不在本区块显示，props 不含任何 *Enc 密文字段。
// 工作权利证明文件（#2825，UAT R4 Q2）：在工作权利两行下面同一 <dl> 里
// 显示证明图片（走 /photos/:ref，与证件照同一套访问控制，只有 Operator
// 能打开；src 合格才渲染，可点开原图），已按保留期删除显示「已删除」，
// 没上传或 ref 形状不合格整行不渲染。
// 「调查中，暂停删除」标记（#2650，15c/15）：未标记时是标记表单（原因
// 必填），已标记时显示标记人、时间、原因与「取消标记」；原因可能含个人
// 信息（ADR 0021），只回显 Operator 填的原文，400 时也只回显该字段错误。
import { Form, useNavigation } from "react-router";

import type { TextErrorCode } from "../core/text-fields";
import type {
  IdentityDocumentType,
  WorkRightsType,
} from "../core/identity-verification";
import { t, type Lang } from "../i18n";
import { formatDayKey } from "../i18n/datetime";
import { MAX_RETENTION_HOLD_REASON_LENGTH } from "../operator/retention-hold-reason";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { Field, Input } from "../ui/field";
import {
  IDENTITY_DOCUMENT_TYPE_KEY,
  IDENTITY_STATUS_TONE,
  WORK_RIGHTS_TYPE_KEY,
  identityStatusKeys,
  type IdentityStatusView,
} from "../ui/identity-status";

/** 最新一条核验记录的详情（没有任何记录时整个区块只显示状态）。 */
export type WorkerIdentityDetailsView = {
  documentType: IdentityDocumentType;
  expiresOn: string;
  /** 最近一次审核时间，loader 已按界面语言格式化；还没审核过时为 null。 */
  reviewedAtLabel: string | null;
  /** 被驳回过时的最近一次驳回理由（Operator 填的原文）；没被驳回过为 null。 */
  rejectReason: string | null;
  /** 证件照已被保留规则删除（#2524）；自拍不删，常显示。 */
  idPhotoDeleted: boolean;
  /** ref 形状不合格（如种子数据的占位 ref）按没有照片处理，不拼 /photos 链接。 */
  idPhotoSrc: string | null;
  selfieSrc: string | null;
  /**
   * 工作权利证明文件（#2825，ADR 0023）：删除只写时间戳、不清 ref，
   * deleted 由 loader 按 undeletedWorkRightsProofsFor 判断；ref 形状
   * 不合格按没有证明处理（src 与 deleted 都是空，整行不渲染）。
   */
  workRightsProofDeleted: boolean;
  /** src 合格且未删时是 /photos/<ref>，可点开原图；否则为 null。 */
  workRightsProofSrc: string | null;
};

/** loader 下发的身份核验视图：区块的 props。 */
export type WorkerIdentityView = {
  status: IdentityStatusView;
  pendingResubmission: boolean;
  details: WorkerIdentityDetailsView | null;
  /**
   * 工作权利（#2760，ADR 0023）：类型与签证到期日（YYYY-MM-DD，新西兰当地
   * 日）；记录没带工作权利类型时 type 为 null，两行都不渲染。不带签证号码
   * ——任何字段名不含 Enc，loader 不解密也不下发密文。
   */
  workRights: {
    type: WorkRightsType | null;
    visaExpiresOn: string | null;
    /** 状态来源记录的审核时刻；页面不单独渲染，只随 loader 下发。 */
    reviewedAt: Date | null;
  };
  /**
   * 「调查中，暂停删除」标记（#2532）的只读视图：reason 是 Operator 填的
   * 原文、可能含个人信息，不进日志。
   */
  hold: { reason: string; operatorName: string; atLabel: string } | null;
};

/** 标记原因的字段错误码 → 字典 key（#2650）。 */
const HOLD_REASON_ERROR_KEY: Record<
  TextErrorCode,
  | "operator.workers.detail.identity.hold.error.reasonMissing"
  | "operator.workers.detail.identity.hold.error.reasonTooLong"
  | "operator.workers.detail.identity.hold.error.invalidCharacters"
> = {
  required: "operator.workers.detail.identity.hold.error.reasonMissing",
  tooLong: "operator.workers.detail.identity.hold.error.reasonTooLong",
  invalidCharacters:
    "operator.workers.detail.identity.hold.error.invalidCharacters",
};

/**
 * actionData 过了序列化，先确认形状再取键（同 operator.identity 的
 * reviewErrorOf）：只认三个合法错误码，其他值一律当没有。
 */
export function holdReasonErrorOf(actionData: unknown): TextErrorCode | undefined {
  if (typeof actionData !== "object" || actionData === null) {
    return undefined;
  }
  if (!("reasonError" in actionData)) {
    return undefined;
  }
  const value: unknown = Object.getOwnPropertyDescriptor(actionData, "reasonError")
    ?.value;
  return value === "required" || value === "tooLong" || value === "invalidCharacters"
    ? value
    : undefined;
}

export function WorkerIdentitySection({
  lang,
  identity,
  reasonError,
}: {
  lang: Lang;
  identity: WorkerIdentityView;
  /** 标记表单的字段错误（action 400 时下发）；成功或没提交过为 undefined。 */
  reasonError?: TextErrorCode;
}) {
  const statusKeys = identityStatusKeys(identity.status, identity.pendingResubmission);
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  const submittingIntent = navigation.formData?.get("intent");
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t(lang, "operator.workers.detail.identity.title")}</CardTitle>
        {/* 状态用色调 + 文字区分（MASTER.md 第 8 节），取值文案复用 identity.status.*。 */}
        <span
          data-testid="operator-worker-identity-status"
          className={`${IDENTITY_STATUS_TONE[identity.status]} inline-flex items-center rounded-full px-2.5 py-1 text-[13px] font-semibold`}
        >
          {t(lang, statusKeys.label)}
        </span>
      </CardHeader>
      {identity.details !== null && (
        <>
          <dl className="mt-4 grid content-start gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-[13px] font-medium text-muted-foreground">
                {t(lang, "operator.workers.detail.identity.documentType")}
              </dt>
              <dd className="mt-0.5">
                {t(lang, IDENTITY_DOCUMENT_TYPE_KEY[identity.details.documentType])}
              </dd>
            </div>
            <div>
              <dt className="text-[13px] font-medium text-muted-foreground">
                {t(lang, "operator.workers.detail.identity.expiresOn")}
              </dt>
              <dd className="mt-0.5 tabular-nums">
                {formatDayKey(identity.details.expiresOn, lang)}
              </dd>
            </div>
            <div>
              <dt className="text-[13px] font-medium text-muted-foreground">
                {t(lang, "operator.workers.detail.identity.reviewedAt")}
              </dt>
              <dd
                data-testid="operator-worker-identity-reviewed-at"
                className="mt-0.5 tabular-nums"
              >
                {identity.details.reviewedAtLabel ??
                  t(lang, "operator.workers.detail.identity.notReviewed")}
              </dd>
            </div>
            {/* 工作权利（#2760，ADR 0023）：记录带工作权利类型才渲染类型行，
                带签证到期日才渲染到期日行（公民/居民签证没有到期日）。 */}
            {identity.workRights.type !== null && (
              <div>
                <dt className="text-[13px] font-medium text-muted-foreground">
                  {t(lang, "operator.workers.detail.identity.workRightsType")}
                </dt>
                <dd data-testid="operator-worker-work-rights-type" className="mt-0.5">
                  {t(lang, WORK_RIGHTS_TYPE_KEY[identity.workRights.type])}
                </dd>
              </div>
            )}
            {identity.workRights.visaExpiresOn !== null && (
              <div>
                <dt className="text-[13px] font-medium text-muted-foreground">
                  {t(lang, "operator.workers.detail.identity.visaExpiresOn")}
                </dt>
                <dd
                  data-testid="operator-worker-visa-expires-on"
                  className="mt-0.5 tabular-nums"
                >
                  {formatDayKey(identity.workRights.visaExpiresOn, lang)}
                </dd>
              </div>
            )}
            {/* 工作权利证明文件（#2825，UAT R4 Q2）：通栏一行，见
                WorkRightsProofRow；没上传或 ref 形状不合格整行不渲染。 */}
            <WorkRightsProofRow lang={lang} details={identity.details} />
            {identity.details.rejectReason !== null && (
              <div data-testid="operator-worker-identity-reject-reason" className="sm:col-span-2">
                <dt className="text-[13px] font-medium text-muted-foreground">
                  {t(lang, "operator.workers.detail.identity.rejectReason")}
                </dt>
                <dd className="mt-0.5 whitespace-pre-wrap break-words">
                  {identity.details.rejectReason}
                </dd>
              </div>
            )}
          </dl>
          <div className="mt-4 flex flex-wrap gap-4">
            <figure className="min-w-0">
              <figcaption className="mb-1.5 text-[13px] font-medium text-muted-foreground">
                {t(lang, "identity.review.idPhoto")}
              </figcaption>
              {identity.details.idPhotoDeleted && (
                <p
                  data-testid="operator-worker-identity-id-photo-deleted"
                  className="text-sm text-muted-foreground"
                >
                  {t(lang, "operator.workers.detail.identity.idPhotoDeleted")}
                </p>
              )}
              {!identity.details.idPhotoDeleted && identity.details.idPhotoSrc !== null && (
                <img
                  src={identity.details.idPhotoSrc}
                  alt={t(lang, "identity.review.idPhotoAlt")}
                  className="size-40 rounded-control border border-border object-cover"
                />
              )}
            </figure>
            {identity.details.selfieSrc !== null && (
              <figure className="min-w-0">
                <figcaption className="mb-1.5 text-[13px] font-medium text-muted-foreground">
                  {t(lang, "identity.review.selfie")}
                </figcaption>
                <img
                  src={identity.details.selfieSrc}
                  alt={t(lang, "identity.review.selfieAlt")}
                  className="size-40 rounded-control border border-border object-cover"
                />
              </figure>
            )}
          </div>
        </>
      )}
      {/* 「调查中，暂停删除」标记（#2650）：未标记时是标记表单，已标记时
          显示标记人、时间、原因与「取消标记」。标记期间删除调度跳过这个
          Worker（#2532 / #2524 已做好），本区块只接页面和 action。 */}
      <div className="mt-6 border-t border-border pt-4">
        {identity.hold === null ? (
          <Form method="post" className="flex flex-col gap-3 sm:max-w-md">
            <input type="hidden" name="intent" value="set" />
            <Field
              label={t(lang, "operator.workers.detail.identity.hold.reasonLabel")}
              error={
                reasonError === undefined
                  ? undefined
                  : t(lang, HOLD_REASON_ERROR_KEY[reasonError])
              }
            >
              {(control) => (
                <Input
                  {...control}
                  type="text"
                  name="reason"
                  maxLength={MAX_RETENTION_HOLD_REASON_LENGTH}
                />
              )}
            </Field>
            <div>
              <Button
                type="submit"
                variant="secondary"
                loading={submitting && submittingIntent === "set"}
                loadingLabel={t(lang, "operator.workers.detail.identity.hold.setSubmitting")}
              >
                {t(lang, "operator.workers.detail.identity.hold.set")}
              </Button>
            </div>
          </Form>
        ) : (
          <div data-testid="operator-worker-identity-hold">
            <p className="inline-flex items-center rounded-full bg-info-soft px-2.5 py-1 text-[13px] font-semibold text-info">
              {t(lang, "operator.workers.detail.identity.hold.banner")}
            </p>
            <dl className="mt-3 grid content-start gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-[13px] font-medium text-muted-foreground">
                  {t(lang, "operator.workers.detail.identity.hold.setBy")}
                </dt>
                <dd className="mt-0.5">{identity.hold.operatorName}</dd>
              </div>
              <div>
                <dt className="text-[13px] font-medium text-muted-foreground">
                  {t(lang, "operator.workers.detail.identity.hold.at")}
                </dt>
                <dd className="mt-0.5 whitespace-nowrap tabular-nums">
                  {identity.hold.atLabel}
                </dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="text-[13px] font-medium text-muted-foreground">
                  {t(lang, "operator.workers.detail.identity.hold.reason")}
                </dt>
                <dd className="mt-0.5 whitespace-pre-wrap break-words">
                  {identity.hold.reason}
                </dd>
              </div>
            </dl>
            <div className="mt-3">
              <Form method="post">
                <input type="hidden" name="intent" value="clear" />
                <Button
                  type="submit"
                  variant="secondary"
                  loading={submitting && submittingIntent === "clear"}
                  loadingLabel={t(lang, "operator.workers.detail.identity.hold.clearSubmitting")}
                >
                  {t(lang, "operator.workers.detail.identity.hold.clear")}
                </Button>
              </Form>
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

/**
 * 工作权利证明一行（#2825，UAT R4 Q2）：在身份核验的 <dl> 里通栏
 *（sm:col-span-2）渲染。有证明显示可点开的图片——object-contain 照审核
 * 页（operator.identity.tsx）的证明图，不用证件照的 object-cover，证明
 * 可能是长边较长的 eVisa 截图；已按保留期删除显示「已删除」；没上传或
 * ref 形状不合格返回 null，整行不渲染（形状不合格也不显示「已删除」，
 * 与 loader 的判断同一条注释口径）。
 */
function WorkRightsProofRow({
  lang,
  details,
}: {
  lang: Lang;
  details: WorkerIdentityDetailsView;
}) {
  if (details.workRightsProofSrc !== null) {
    return (
      <div className="sm:col-span-2">
        <dt className="text-[13px] font-medium text-muted-foreground">
          {t(lang, "operator.workers.detail.identity.workRightsProof")}
        </dt>
        <dd className="mt-0.5">
          <a
            href={details.workRightsProofSrc}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t(lang, "operator.workers.detail.identity.workRightsProofAlt")}
            className="block"
          >
            <img
              data-testid="operator-worker-identity-work-rights-proof"
              src={details.workRightsProofSrc}
              alt={t(lang, "operator.workers.detail.identity.workRightsProofAlt")}
              className="size-40 rounded-control border border-border bg-muted object-contain"
            />
          </a>
        </dd>
      </div>
    );
  }
  if (details.workRightsProofDeleted) {
    return (
      <div className="sm:col-span-2">
        <dt className="text-[13px] font-medium text-muted-foreground">
          {t(lang, "operator.workers.detail.identity.workRightsProof")}
        </dt>
        <dd
          data-testid="operator-worker-identity-work-rights-proof-deleted"
          className="mt-0.5 text-muted-foreground"
        >
          {t(lang, "operator.workers.detail.identity.workRightsProofDeleted")}
        </dd>
      </div>
    );
  }
  return null;
}
