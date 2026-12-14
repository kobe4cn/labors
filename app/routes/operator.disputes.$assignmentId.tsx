// /operator/disputes/:assignmentId（#1211，Dispute 7b/10；#1212 加裁决
// 状态区块）：运营后台的只读 Dispute 证据页，展示这单 Assignment 的
// 裁决状态——未裁决 / 待财务确认 / 已结案 / 已要求 Rework，有裁决的三种
// 状态带提交人与确认人——以及历史：完工证据、每次打回（含打回时的完工
// 照片快照）、全部 Variation、Dispute 说明与照片、聊天记录（时间顺序，
// 空时显示空态）。历史区块只有本页：Dispute 说明与聊天显示原文，译文
// 接入在 #810。裁决表单在 #429。数据拼装在
// app/operator/dispute-evidence.ts；照片经 /photos/<ref> 放行（Operator
// 已在 photos 路由的授权分支里）。只读页面：不导出 action。
// 普通运营和财务都放行（ADR 0006：非资金功能不区分档位）；布局 loader
// 虽然也调了 requireOperator，但两个 loader 并行执行，本页必须自己挡。
import { data, Link, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.disputes.$assignmentId";

import { requireOperator } from "../auth/session.server";
import type { AssignmentStatus, VariationStatus } from "../core/ports";
import { getServerDisputes } from "../core/marketplace.server";
import { getServerChat } from "../core/chat.server";
import { getServerRepository } from "../db/repository.server";
import { t, userNameKey } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import { loadDisputeEvidence } from "../operator/dispute-evidence";
import type { DisputeRulingStatus } from "../operator/dispute-evidence";
import { Card, CardTitle } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { PageHeader } from "../ui/page-header";
import { StatusBadge } from "../ui/status-badge";

type PhotoView = { src: string };

/** loader 下发给组件的裁决状态区块（人名与时间已在服务端拼好）。 */
type RulingRow = {
  status: DisputeRulingStatus;
  submittedBy: string | null;
  submittedAt: string | null;
  confirmedBy: string | null;
  confirmedAt: string | null;
};

/** loader 下发给组件的一次打回（日期已格式化成串，不下发 Date）。 */
type RejectionRow = {
  reason: string;
  photos: PhotoView[];
  evidencePhotos: PhotoView[];
  rejectedAt: string;
};

/** loader 下发给组件的一条 Variation（金额已格式化）。 */
type VariationRow = {
  amount: string;
  status: VariationStatus;
  note: string;
  proposedAt: string;
};

/** loader 下发给组件的一条聊天消息（时刻与发送人已在服务端拼好）。 */
type ChatRow = {
  id: string;
  sender: string;
  body: string;
  sentAt: string;
};

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：普通运营和财务都能看（ADR 0006）。
  const viewer = await requireOperator(request);
  const lang = await getLang(request);
  const evidence = await loadDisputeEvidence(
    {
      repo: getServerRepository(),
      disputes: getServerDisputes(),
      chat: getServerChat(),
    },
    viewer,
    params.assignmentId,
  );
  if (evidence === undefined) {
    throw data(null, { status: 404 });
  }
  // 逐区块下发；日期与金额在服务端按语言拼好，loader 返回值里没有 Date。
  // 照片只下发 /photos/<ref> 的 src，不下发定位（水印需要的位置是隐私
  // 数据，本页没有按照片拆分的定位可下发）。
  const photosOf = (refs: string[]): PhotoView[] =>
    refs.map((ref) => ({ src: `/photos/${ref}` }));
  // 裁决区块里没有的人 / 时间下发 null（页面显示「—」或不渲染）。
  const personName = (id: string | undefined): string | null =>
    id === undefined ? null : t(lang, userNameKey(id));
  const formattedAt = (at: Date | undefined): string | null =>
    at === undefined ? null : formatDateTime(at, lang);
  return {
    lang,
    assignmentId: evidence.assignmentId,
    title: evidence.title,
    status: evidence.status,
    ruling: {
      status: evidence.ruling.status,
      submittedBy: personName(evidence.ruling.submittedBy),
      submittedAt: formattedAt(evidence.ruling.submittedAt),
      confirmedBy: personName(evidence.ruling.confirmedBy),
      confirmedAt: formattedAt(evidence.ruling.confirmedAt),
    },
    evidence:
      evidence.evidence === undefined
        ? null
        : {
            photos: photosOf(evidence.evidence.photos),
            note: evidence.evidence.note,
            submittedAt: formatDateTime(evidence.evidence.submittedAt, lang),
          },
    rejections: evidence.rejections.map((rejection) => ({
      reason: rejection.reason,
      photos: photosOf(rejection.photos),
      evidencePhotos: photosOf(rejection.evidencePhotos),
      rejectedAt: formatDateTime(rejection.rejectedAt, lang),
    })),
    variations: evidence.variations.map((variation) => ({
      amount: formatNzd(variation.amount, lang),
      status: variation.status,
      note: variation.note,
      proposedAt: formatDateTime(variation.proposedAt, lang),
    })),
    // 没有记录、或记录还没有说明，都是 null（页面显示同一个空态）。
    dispute:
      evidence.dispute === undefined
        ? null
        : {
            statement: evidence.dispute.statement,
            photos: photosOf(evidence.dispute.photos),
          },
    chat: evidence.chat.map((message) => ({
      id: message.id,
      sender: t(lang, userNameKey(message.senderId)),
      body: message.body,
      sentAt: formatDateTime(message.sentAt, lang),
    })),
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 / 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "operator.disputeEvidence.metaTitle") },
  ];
}

/** 用户内容（说明 / 理由 / 聊天正文）段落：显示原文，保留换行。 */
function UserText({ text }: { text: string }) {
  return <p className="whitespace-pre-line text-sm">{text}</p>;
}

/** 照片列表：src 已是 /photos/<ref>；alt 用区块标题（同 Worker 详情页）。 */
function PhotoList({ photos, alt }: { photos: PhotoView[]; alt: string }) {
  if (photos.length === 0) {
    return null;
  }
  return (
    <div className="mt-2 flex flex-col gap-2">
      {photos.map((photo) => (
        <img
          key={photo.src}
          src={photo.src}
          alt={alt}
          className="max-w-sm rounded-control border border-border"
        />
      ))}
    </div>
  );
}

/**
 * Variation 状态标签：pending / approved 不在 StatusBadge 的
 * BadgeStatus（那是 Job / Assignment 状态的并集）里，这里只用中性底色
 * 的文字标签，不冒充状态徽章。
 */
function VariationStatusLabel({ label }: { label: string }) {
  return (
    <span className="shrink-0 rounded-control bg-muted px-2 py-0.5 text-xs">
      {label}
    </span>
  );
}

/** 裁决区块的一行 <dt>/<dd>：值已由调用方补好空位，时间列对齐用 tabular-nums。 */
function RulingDetail({
  label,
  value,
  time = false,
}: {
  label: string;
  value: string;
  time?: boolean;
}) {
  return (
    <div className="flex gap-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className={time ? "tabular-nums" : undefined}>{value}</dd>
    </div>
  );
}

export default function OperatorDisputeEvidencePage() {
  const {
    lang,
    assignmentId,
    title,
    status,
    ruling,
    evidence,
    rejections,
    variations,
    dispute,
    chat,
  } = useLoaderData<typeof loader>();
  // 确认还没有的值显示「—」（裁决区块共用一个空位文案）。
  const empty = t(lang, "operator.disputeEvidence.ruling.empty");

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={title}
        description={t(lang, "operator.disputeEvidence.description")}
        actions={
          <Link
            to="/operator/disputes"
            className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
          >
            {t(lang, "operator.disputeEvidence.backToList")}
          </Link>
        }
      />
      {/* Assignment 当前状态：只读展示，帮助运营定位这单走到哪一步。 */}
      <div className="flex items-center gap-2">
        <StatusBadge
          status={status}
          label={t(lang, `common.status.${status}`)}
        />
        <span className="text-xs text-muted-foreground">{assignmentId}</span>
      </div>

      {/* 裁决状态区块（#1212，只读）：状态名；有裁决的三种状态带提交 /
          确认留痕，还没有的值显示「—」。未裁决时记录里没有留痕，不渲染
          这些行。裁决表单在 #429。 */}
      <Card>
        <CardTitle>{t(lang, "operator.disputeEvidence.section.ruling")}</CardTitle>
        <div className="mt-2 flex flex-col gap-2">
          <p className="text-sm font-medium">
            {t(lang, `operator.disputeEvidence.ruling.status.${ruling.status}`)}
          </p>
          {ruling.status !== "none" && (
            <dl className="flex flex-col gap-1 text-sm">
              <RulingDetail
                label={t(lang, "operator.disputeEvidence.ruling.submittedBy")}
                value={ruling.submittedBy ?? empty}
              />
              <RulingDetail
                label={t(lang, "operator.disputeEvidence.ruling.submittedAt")}
                value={ruling.submittedAt ?? empty}
                time
              />
              <RulingDetail
                label={t(lang, "operator.disputeEvidence.ruling.confirmedBy")}
                value={ruling.confirmedBy ?? empty}
              />
              <RulingDetail
                label={t(lang, "operator.disputeEvidence.ruling.confirmedAt")}
                value={ruling.confirmedAt ?? empty}
                time
              />
            </dl>
          )}
        </div>
      </Card>

      <Card>
        <CardTitle>{t(lang, "operator.disputeEvidence.section.evidence")}</CardTitle>
        {evidence === null ? (
          <EmptyState
            title={t(lang, "operator.disputeEvidence.empty.evidence")}
          />
        ) : (
          <div className="mt-2 flex flex-col gap-2">
            <PhotoList
              photos={evidence.photos}
              alt={t(lang, "operator.disputeEvidence.section.evidence")}
            />
            <UserText text={evidence.note} />
            <p className="text-xs text-muted-foreground tabular-nums">
              {evidence.submittedAt}
            </p>
          </div>
        )}
      </Card>

      <Card>
        <CardTitle>{t(lang, "operator.disputeEvidence.section.rework")}</CardTitle>
        {rejections.length === 0 ? (
          <EmptyState title={t(lang, "operator.disputeEvidence.empty.rework")} />
        ) : (
          <ul className="mt-2 flex flex-col gap-4">
            {rejections.map((rejection, index) => (
              <li
                key={index}
                className="border-t border-border pt-3 first:border-t-0 first:pt-0"
              >
                <p className="text-xs text-muted-foreground tabular-nums">
                  {rejection.rejectedAt}
                </p>
                <div className="mt-1">
                  <UserText text={rejection.reason} />
                </div>
                <PhotoList
                  photos={rejection.photos}
                  alt={t(lang, "operator.disputeEvidence.section.rework")}
                />
                {/* 打回时那一版完工照片的快照（#321）：返工重交覆盖了
                    evidence，历史完工照片靠它保留；旧数据可能没有。 */}
                {rejection.evidencePhotos.length > 0 && (
                  <div className="mt-2">
                    <p className="text-xs text-muted-foreground">
                      {t(lang, "operator.disputeEvidence.rework.evidencePhotos")}
                    </p>
                    <PhotoList
                      photos={rejection.evidencePhotos}
                      alt={t(lang, "operator.disputeEvidence.rework.evidencePhotos")}
                    />
                  </div>
                )}
                {/* 列表按打回顺序（存储数组序），静态展示用序号作 key。 */}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <CardTitle>
          {t(lang, "operator.disputeEvidence.section.variations")}
        </CardTitle>
        {variations.length === 0 ? (
          <EmptyState
            title={t(lang, "operator.disputeEvidence.empty.variations")}
          />
        ) : (
          <ul className="mt-2 flex flex-col gap-4">
            {variations.map((variation, index) => (
              <li
                key={index}
                className="border-t border-border pt-3 first:border-t-0 first:pt-0"
              >
                <div className="flex items-center justify-between gap-4">
                  <span className="whitespace-nowrap tabular-nums text-sm font-medium">
                    {variation.amount}
                  </span>
                  <VariationStatusLabel
                    label={t(
                      lang,
                      `operator.disputeEvidence.variationStatus.${variation.status}`,
                    )}
                  />
                </div>
                <div className="mt-1">
                  <UserText text={variation.note} />
                </div>
                <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                  {variation.proposedAt}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <CardTitle>{t(lang, "operator.disputeEvidence.section.dispute")}</CardTitle>
        {dispute === null ? (
          <EmptyState title={t(lang, "operator.disputeEvidence.empty.dispute")} />
        ) : (
          <div className="mt-2 flex flex-col gap-2">
            <UserText text={dispute.statement} />
            <PhotoList
              photos={dispute.photos}
              alt={t(lang, "operator.disputeEvidence.section.dispute")}
            />
          </div>
        )}
      </Card>

      <Card>
        <CardTitle>{t(lang, "operator.disputeEvidence.section.chat")}</CardTitle>
        {chat.length === 0 ? (
          <EmptyState title={t(lang, "operator.disputeEvidence.empty.chat")} />
        ) : (
          <ul className="mt-2 flex flex-col gap-4">
            {chat.map((message) => (
              <li key={message.id} className="flex flex-col items-start">
                <p className="text-xs text-muted-foreground">
                  {message.sender}
                  <span className="mx-1.5" aria-hidden="true">
                    ·
                  </span>
                  <span className="tabular-nums">{message.sentAt}</span>
                </p>
                <div className="mt-1 max-w-[80%] rounded-control bg-muted px-3 py-2 text-sm">
                  <UserText text={message.body} />
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
