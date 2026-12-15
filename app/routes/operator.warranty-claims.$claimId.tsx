// /operator/warranty-claims/:claimId（#1544，质保 4a/6）：运营后台的只读
// Warranty Claim 详情页：Claim 的说明原文（标原文语言）和返修单（Worker、
// 返修费、状态、指派时间；没有返修单时整块不渲染）。查数走
// loadWarrantyClaimDetail（app/operator/warranty-claims.ts），Claim 不存在
// 抛 404。普通运营和财务都放行（ADR 0006：非资金功能不区分档位）；布局
// loader 虽然也调了 requireOperator，但两个 loader 并行执行，本页必须自己
// 挡。只读页面：不导出 action（处理表单在 #1546）。
import { data, Link, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.warranty-claims.$claimId";

import { requireOperator } from "../auth/session.server";
import { getServerWarrantyClaims } from "../core/marketplace.server";
import { getServerRepository } from "../db/repository.server";
import { t, userNameKey } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import {
  claimStatusLabelKey,
  loadWarrantyClaimDetail,
  repairStatusLabelKey,
  supportedLang,
} from "../operator/warranty-claims";
import { Card, CardTitle } from "../ui/card";
import { PageHeader } from "../ui/page-header";
import { TextLabel } from "../ui/text-label";

/** loader 下发给组件的返修单：人名、金额、状态、时间已在服务端按语言拼好。 */
type RepairView = {
  workerName: string;
  fee: string;
  statusLabel: string;
  assignedAt: string;
};

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：普通运营和财务都能看（ADR 0006）。
  await requireOperator(request);
  const lang = await getLang(request);
  const detail = await loadWarrantyClaimDetail(
    getServerRepository(),
    getServerWarrantyClaims(),
    params.claimId,
  );
  if (detail === undefined) {
    throw data(null, { status: 404 });
  }
  const { claim, repair } = detail;
  // 逐字段下发：Claim 与返修单都只列页面用到的字段；人名、状态、时间、
  // 金额在服务端按语言拼好，组件不再拿原始数据拼文案。
  // 队列外的状态（open、closed 等）没有文案：下发 null，组件不出状态行。
  const statusKey = claimStatusLabelKey(claim.status);
  // 原文语言只认 en / zh-CN；其余不标语言（description.lang 是用户提交的
  // 任意串，不回显）。
  const descriptionLang = supportedLang(claim.description.lang);
  return {
    lang,
    claimId: claim.id,
    // Job 标题链到运营 Job 详情页（/operator/jobs/:jobId）。
    jobId: claim.jobId,
    title: detail.title,
    requesterName: t(lang, userNameKey(claim.requesterId)),
    workerName: t(lang, userNameKey(claim.workerId)),
    statusLabel: statusKey === undefined ? null : t(lang, statusKey),
    raisedAt: formatDateTime(claim.raisedAt, lang),
    description: claim.description.text,
    descriptionLangLabel:
      descriptionLang === undefined
        ? null
        : t(lang, `common.lang.${descriptionLang}`),
    // 没有返修单时为 null：组件整块不渲染返修单卡片。
    repair:
      repair === undefined
        ? null
        : {
            workerName: t(lang, userNameKey(repair.workerId)),
            fee: formatNzd(repair.fee, lang),
            statusLabel: t(lang, repairStatusLabelKey(repair.status)),
            assignedAt: formatDateTime(repair.assignedAt, lang),
          },
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 / 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "operator.warranty.detail.metaTitle") },
  ];
}

/** 一行 <dt>/<dd>：标签在左、值在右（写法照 Dispute 证据页的裁决行）。 */
function DetailRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex gap-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

export default function OperatorWarrantyClaimDetailPage() {
  const {
    lang,
    claimId,
    jobId,
    title,
    requesterName,
    workerName,
    statusLabel,
    raisedAt,
    description,
    descriptionLangLabel,
    repair,
  } = useLoaderData<typeof loader>();

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.warranty.detail.title")}
        // Claim id 给运营对照用（照 Dispute 证据页把 assignmentId 放在状态旁）。
        description={claimId}
        actions={
          <Link
            to="/operator/warranty-claims"
            className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
          >
            {t(lang, "operator.warranty.detail.back")}
          </Link>
        }
      />
      <Card>
        <CardTitle>{t(lang, "operator.warranty.detail.claim")}</CardTitle>
        {/* 说明是用户内容：显示原文（不翻译），保留换行。 */}
        <h3 className="mt-3 text-sm font-medium text-muted-foreground">
          {t(lang, "operator.warranty.detail.description")}
        </h3>
        <p className="mt-1 whitespace-pre-line text-sm">{description}</p>
        <dl className="mt-4 flex flex-col gap-1 border-t border-border pt-2 text-sm">
          <DetailRow label={t(lang, "operator.warranty.column.job")}>
            <Link
              to={`/operator/jobs/${jobId}`}
              className="font-medium text-primary hover:underline"
            >
              {title}
            </Link>
          </DetailRow>
          <DetailRow label={t(lang, "operator.warranty.column.requester")}>
            {requesterName}
          </DetailRow>
          <DetailRow label={t(lang, "operator.warranty.column.worker")}>
            {workerName}
          </DetailRow>
          {/* 队列外的状态没有文案，不出这一行（文案留给 #1546 / #1337）。 */}
          {statusLabel !== null && (
            <DetailRow label={t(lang, "operator.warranty.column.status")}>
              <TextLabel label={statusLabel} />
            </DetailRow>
          )}
          <DetailRow label={t(lang, "operator.warranty.column.raisedAt")}>
            <span className="whitespace-nowrap tabular-nums">{raisedAt}</span>
          </DetailRow>
          <DetailRow label={t(lang, "operator.warranty.detail.descriptionLang")}>
            {descriptionLangLabel ?? (
              <span className="text-muted-foreground">—</span>
            )}
          </DetailRow>
        </dl>
      </Card>
      {/* 没有返修单时整块不渲染。 */}
      {repair !== null && (
        <Card>
          <CardTitle>{t(lang, "operator.warranty.repair.title")}</CardTitle>
          <dl className="mt-3 flex flex-col gap-1 text-sm">
            <DetailRow label={t(lang, "operator.warranty.repair.worker")}>
              {repair.workerName}
            </DetailRow>
            <DetailRow label={t(lang, "operator.warranty.repair.fee")}>
              <span className="whitespace-nowrap tabular-nums">{repair.fee}</span>
            </DetailRow>
            <DetailRow label={t(lang, "operator.warranty.repair.status")}>
              <TextLabel label={repair.statusLabel} />
            </DetailRow>
            <DetailRow label={t(lang, "operator.warranty.repair.assignedAt")}>
              <span className="whitespace-nowrap tabular-nums">
                {repair.assignedAt}
              </span>
            </DetailRow>
          </dl>
        </Card>
      )}
    </div>
  );
}
