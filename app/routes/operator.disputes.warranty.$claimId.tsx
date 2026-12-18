// /operator/disputes/warranty/:claimId（#2025，质保 3a/3）：运营后台的
// 质保期 Dispute 证据页，只读、没有 action（裁决表单在 #1338）。以
// claimId 为键——同一个 Assignment 可以有多张 Claim，不能用 assignmentId
// 定位（/operator/disputes/warranty 本身没有 claimId，落进
// :assignmentId 路由 404，是预期行为）。页面显示 Claim 的说明、原
// Worker 与状态，Dispute 的说明、照片与发起时间；已结案的 Dispute 也能
// 打开；页面末尾是只读的裁决状态区块（#2106：待裁 / 待财务确认 / 已结
// 案，表单与确认按钮在后续子票）。普通运营和财务都放行（ADR 0006：非资金功能不区分档位）；布局
// loader 与页面 loader 并行执行，本页必须自己挡。入口由后两张子票接：
// Claim 详情页链接（拆 2/3）与 Dispute 列表的阶段列（拆 3/3）。数据拼
// 装在 app/operator/warranty-dispute-evidence.ts。
import { data, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.disputes.warranty.$claimId";

import { requireOperator } from "../auth/session.server";
import { isPlausibleId } from "../core/ids";
import {
  getServerWarrantyClaimStore,
  getServerWarrantyClaims,
} from "../core/marketplace.server";
import type { WarrantyDisputeVerdictKind } from "../core/warranty-claim";
import { getServerRepository } from "../db/repository.server";
import { t, type Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import {
  loadWarrantyDisputeEvidence,
  type WarrantyDisputeVerdictStatus,
} from "../operator/warranty-dispute-evidence";
import { Card, CardTitle } from "../ui/card";
import { PageHeader } from "../ui/page-header";
import { TextLabel } from "../ui/text-label";

type PhotoView = { src: string };

/**
 * 裁决区块下发的形状：状态、种类，金额按语言格式化好（只有退款裁决有）。
 * 经手人 id 不下发：本页还不显示经手人。
 */
type VerdictView = {
  status: WarrantyDisputeVerdictStatus;
  kind: WarrantyDisputeVerdictKind | null;
  amount: string | null;
};

const VERDICT_STATUS_KEY = {
  pending: "operator.warranty.dispute.verdict.status.pending",
  awaitingConfirmation:
    "operator.warranty.dispute.verdict.status.awaitingConfirmation",
  resolved: "operator.warranty.dispute.verdict.status.resolved",
} as const;

const VERDICT_KIND_KEY = {
  refund: "operator.warranty.dispute.verdict.kind.refund",
  reject: "operator.warranty.dispute.verdict.kind.reject",
} as const;

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡。不传 permission：
  // 普通运营和财务都能看（ADR 0006）。
  await requireOperator(request);
  const lang = await getLang(request);
  // 形状非法的 claimId 与「不存在」同一个 404，且必须挡在查库之前：
  // NUL 一类的字节进 PG 的 store 会抛 invalid byte sequence 的 500。
  if (!isPlausibleId(params.claimId)) {
    throw data(null, { status: 404 });
  }
  const evidence = await loadWarrantyDisputeEvidence(
    {
      repo: getServerRepository(),
      claims: getServerWarrantyClaims(),
      store: getServerWarrantyClaimStore(),
    },
    params.claimId,
    lang,
  );
  // Claim 或 Dispute 任一不存在都是 404。
  if (evidence === undefined) {
    throw data(null, { status: 404 });
  }
  // 照片只下发 /photos/<ref> 的 src，写法同 operator.disputes.
  // $assignmentId.tsx：每张缩略图是指向原图的普通 <a>，不能用 <Link>。
  const photos: PhotoView[] = evidence.photoRefs.map((ref) => ({
    src: `/photos/${ref}`,
  }));
  const verdict: VerdictView = {
    status: evidence.verdict.status,
    kind: evidence.verdict.kind ?? null,
    amount:
      evidence.verdict.amountCents === undefined
        ? null
        : formatNzd(evidence.verdict.amountCents, lang),
  };
  return {
    lang,
    claimId: evidence.claimId,
    description: evidence.description,
    workerName: evidence.workerName,
    statusLabel: evidence.statusLabel,
    statement: evidence.statement,
    photos,
    raisedAt: formatDateTime(evidence.raisedAt, lang),
    verdict,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 / 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "operator.warranty.dispute.metaTitle") },
  ];
}

/** 一行 <dt>/<dd>：标签在左、值在右（写法照 Claim 详情页）。 */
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

/** 用户内容（Claim 说明 / Dispute 说明）：显示原文，保留换行。 */
function UserText({ text }: { text: string }) {
  return <p className="whitespace-pre-line text-sm">{text}</p>;
}

/** 区块小标题（写法照 Claim 详情页的说明标签）。 */
function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="mt-3 text-sm font-medium text-muted-foreground">
      {children}
    </h3>
  );
}

/**
 * 照片网格缩略图（写法同 operator.disputes.$assignmentId.tsx 的
 * PhotoList）：src 已是 /photos/<ref>；alt 用区块标题。每张缩略图是
 * 指向原图的普通 <a>，新标签页打开，不能用 <Link>。没有照片时显示
 * 占位（raiseDispute 允许 0–5 张）。
 */
function PhotoList({ photos, alt }: { photos: PhotoView[]; alt: string }) {
  if (photos.length === 0) {
    return <span className="text-muted-foreground">—</span>;
  }
  return (
    <div className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(8rem,1fr))] gap-2">
      {photos.map((photo) => (
        <a
          key={photo.src}
          href={photo.src}
          target="_blank"
          rel="noopener noreferrer"
        >
          <img
            src={photo.src}
            alt={alt}
            className="aspect-square w-full object-cover rounded-control border border-border"
          />
        </a>
      ))}
    </div>
  );
}

export default function OperatorWarrantyDisputeEvidencePage() {
  const {
    lang,
    claimId,
    description,
    workerName,
    statusLabel,
    statement,
    photos,
    raisedAt,
    verdict,
  } = useLoaderData<typeof loader>();
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.warranty.dispute.title")}
        // Claim id 给运营对照用（照 Claim 详情页把 id 放在标题旁）。
        description={claimId}
      />
      <Card>
        <CardTitle>{t(lang, "operator.warranty.detail.claim")}</CardTitle>
        {/* 说明是用户内容：显示原文（不翻译），保留换行。 */}
        <SectionLabel>{t(lang, "operator.warranty.dispute.description")}</SectionLabel>
        <UserText text={description} />
        <dl className="mt-4 flex flex-col gap-1 border-t border-border pt-2 text-sm">
          <DetailRow label={t(lang, "operator.warranty.dispute.worker")}>
            {workerName}
          </DetailRow>
          <DetailRow label={t(lang, "operator.warranty.dispute.status")}>
            {/* 队列外的状态没有文案：出兜底文案，不空着。 */}
            <TextLabel
              label={
                statusLabel ?? t(lang, "operator.warranty.dispute.statusFallback")
              }
            />
          </DetailRow>
        </dl>
      </Card>
      <Card>
        <CardTitle>{t(lang, "operator.warranty.dispute.title")}</CardTitle>
        <SectionLabel>{t(lang, "operator.warranty.dispute.statement")}</SectionLabel>
        <UserText text={statement} />
        <SectionLabel>{t(lang, "operator.warranty.dispute.photos")}</SectionLabel>
        <PhotoList
          photos={photos}
          alt={t(lang, "operator.warranty.dispute.photos")}
        />
        <dl className="mt-4 flex flex-col gap-1 border-t border-border pt-2 text-sm">
          <DetailRow label={t(lang, "operator.warranty.dispute.raisedAt")}>
            <span className="whitespace-nowrap tabular-nums">{raisedAt}</span>
          </DetailRow>
        </dl>
      </Card>
      <VerdictSection lang={lang} verdict={verdict} />
    </div>
  );
}

/**
 * 裁决状态区块（#2106，只读）：状态必出；种类只在已提交后出；金额只有
 * 退款裁决有，驳回不出金额行。data-testid 给测试断言区块唯一。
 */
function VerdictSection({
  lang,
  verdict,
}: {
  lang: Lang;
  verdict: VerdictView;
}) {
  const title = t(lang, "operator.warranty.dispute.verdict.title");
  return (
    <section aria-label={title} data-testid="warranty-verdict">
      <Card>
        <CardTitle>{title}</CardTitle>
        <dl className="mt-2 flex flex-col gap-1 text-sm">
          <DetailRow label={t(lang, "operator.warranty.dispute.verdict.status")}>
            <TextLabel label={t(lang, VERDICT_STATUS_KEY[verdict.status])} />
          </DetailRow>
          {verdict.kind === null ? null : (
            <DetailRow label={t(lang, "operator.warranty.dispute.verdict.kind")}>
              {t(lang, VERDICT_KIND_KEY[verdict.kind])}
            </DetailRow>
          )}
          {verdict.amount === null ? null : (
            <DetailRow label={t(lang, "operator.warranty.dispute.verdict.amount")}>
              <span className="tabular-nums">{verdict.amount}</span>
            </DetailRow>
          )}
        </dl>
      </Card>
    </section>
  );
}
