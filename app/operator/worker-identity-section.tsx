// Operator Worker 详情页的只读「身份核验」区块（#2649，15b/15）：核验
// 状态、证件类型、有效期、审核时录入的法定姓名与证件号码（已在 loader
// 解密，ADR 0021「只在 Operator 页解密」），以及证件照是否已删除——未删
// 时显示证件照与自拍（走 /photos/:ref，访问控制 #2515 已做好），已删时
// 不渲染证件照 <img>、显示「已删除」，自拍不受删除规则影响。
// 「调查中，暂停删除」标记的只读显示由下一张子票接上（#2527），本票只在
// 视图类型里预留 hold 字段。
import type { IdentityDocumentType } from "../core/identity-verification";
import { t, type Lang } from "../i18n";
import { formatDayKey } from "../i18n/datetime";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { IDENTITY_STATUS_TONE, identityStatusKeys, type IdentityStatusView } from "../ui/identity-status";

/** 证件类型的字典 key（同 app/routes/worker.identity.tsx 的写法）。 */
const DOCUMENT_TYPE_KEY: Record<
  IdentityDocumentType,
  `identity.documentType.${IdentityDocumentType}`
> = {
  nz_driver_licence: "identity.documentType.nz_driver_licence",
  passport: "identity.documentType.passport",
};

/**
 * 一项审核时录入的敏感字段（法定姓名 / 证件号码）：没有通过的核验记录时
 * 为 null（不渲染该行）；解不开时渲染「无法解密」，明文与密文都不下发。
 */
export type SensitiveTextView =
  | { kind: "text"; value: string }
  | { kind: "undecryptable" }
  | null;

/** 最新一条核验记录的详情（没有任何记录时整个区块只显示状态）。 */
export type WorkerIdentityDetailsView = {
  documentType: IdentityDocumentType;
  expiresOn: string;
  /** 证件照已被保留规则删除（#2524）；自拍不删，常显示。 */
  idPhotoDeleted: boolean;
  /** ref 形状不合格（如种子数据的占位 ref）按没有照片处理，不拼 /photos 链接。 */
  idPhotoSrc: string | null;
  selfieSrc: string | null;
  legalName: SensitiveTextView;
  idNumber: SensitiveTextView;
};

/** loader 下发的身份核验视图：只读区块的 props。 */
export type WorkerIdentityView = {
  status: IdentityStatusView;
  pendingResubmission: boolean;
  details: WorkerIdentityDetailsView | null;
  /**
   * 「调查中，暂停删除」标记（#2532）的只读视图：reason 是 Operator 填的
   * 原文、可能含个人信息，不进日志。本票不渲染，显示与标记操作由下一张
   * 子票（#2527）接上。
   */
  hold: { reason: string; operatorName: string; atLabel: string } | null;
};

export function WorkerIdentitySection({
  lang,
  identity,
}: {
  lang: Lang;
  identity: WorkerIdentityView;
}) {
  const statusKeys = identityStatusKeys(identity.status, identity.pendingResubmission);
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
                {t(lang, DOCUMENT_TYPE_KEY[identity.details.documentType])}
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
            {identity.details.legalName !== null && (
              <div data-testid="operator-worker-identity-legal-name">
                <dt className="text-[13px] font-medium text-muted-foreground">
                  {t(lang, "operator.workers.detail.identity.legalName")}
                </dt>
                <dd className="mt-0.5">
                  {identity.details.legalName.kind === "text"
                    ? identity.details.legalName.value
                    : t(lang, "operator.workers.detail.identity.undecryptable")}
                </dd>
              </div>
            )}
            {identity.details.idNumber !== null && (
              <div data-testid="operator-worker-identity-id-number">
                <dt className="text-[13px] font-medium text-muted-foreground">
                  {t(lang, "operator.workers.detail.identity.idNumber")}
                </dt>
                <dd className="mt-0.5">
                  {identity.details.idNumber.kind === "text"
                    ? identity.details.idNumber.value
                    : t(lang, "operator.workers.detail.identity.undecryptable")}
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
    </Card>
  );
}
