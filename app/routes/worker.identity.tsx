// Worker 的身份核验页 /worker/identity（#2541，身份核验 2a/14）：本票只做
// 只读状态——未提交 / 待审核 / 已通过 / 已通过且新提交待审核 / 已驳回（附
// 理由）/ 已过期；提交表单由 #2514 接上，导航入口由 #2520 接上。
// loader 最多两次查询（latestFor + verifiedWorkerIds，与全表数据量无关），
// 状态口径见 identityStatusFromLatest。证件照、自拍、头像 ref 与姓名 /
// 证件号密文都是隐私数据：按白名单下发，页面不放 <img> 或 /photos 链接
// （GLOSSARY「Identity Verification」：Worker 只能看到自己的核验状态）。
import { useLoaderData } from "react-router";
import type { Route } from "./+types/worker.identity";

import { requireRole } from "../auth/session.server";
import {
  identityStatusFromLatest,
  type IdentityDocumentType,
  type IdentityStatusSummary,
} from "../core/identity-verification";
import { getServerIdentityVerificationStore } from "../core/marketplace.server";
import { t } from "../i18n";
import { formatDayKey, localDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { PageHeader } from "../ui/page-header";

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
    status: summary.status,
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
  const { lang, status, pendingResubmission, latest, rejectReason } =
    useLoaderData<typeof loader>();
  const keys = statusKeys(status, pendingResubmission);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "identity.title")}
        description={t(lang, "identity.description")}
      />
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
    </div>
  );
}
