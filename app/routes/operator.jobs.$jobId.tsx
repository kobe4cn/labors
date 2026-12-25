// /operator/jobs/:jobId（#706，运营人工核对 2/3）：运营后台的只读 Job
// 详情页，供运营打电话人工核对（背景见 #612 的「用户决定（2026-12-12）」）。
// 显示需求描述原文、完整地址（送货类含送达地址）、时间窗、价格、下单人
// 电话（Organization 名下的 Job 显示下单 Member 的电话并标出 Organization
// 名称），以及当前 Worker 的电话、Tier、Assignment 状态；电话渲染成
// tel: 链接。Job 有被判 No-show 的接单时另有一块 No-show 区块（#2735）：
// 误判撤销标记与 noShowTimelineItems 编排的小时间线。名字一栏显示账号姓名，按全站统一口径取（displayName →
// 种子账号预置名 → 用户 id，#1536；非种子账号不再显示「Unknown user」；
// ADR 0013：姓名只对 Operator 和本人可见，所以真实姓名只在本 loader
// 下发）。只读页面，不加 action。
// 普通运营和财务都放行（ADR 0006：非资金功能不区分档位）；布局 loader
// 虽然也调了 requireOperator，但两个 loader 并行执行，本页必须自己挡。
// 下单 / 接单电话与姓名只在本 loader 下发（不进共享 loader 或命令），
// loadOperatorJobDetail 在 app/operator/job-detail.ts，路由文件不直接
// repo.getJob（#203 的 JOB_READ_EXEMPT 不用加）。
import { data, Link, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.jobs.$jobId";

import { requireOperator } from "../auth/session.server";
import { getServerDisputes } from "../core/marketplace.server";
import type { AssignmentStatus, Tier } from "../core/ports";
import { getServerRepository } from "../db/repository.server";
import { t } from "../i18n";
import { formatTimeWindow } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import { loadOperatorJobDetail } from "../operator/job-detail";
import { userDisplayName } from "../operator/user-names";
import { Card, CardTitle } from "../ui/card";
import { PageHeader } from "../ui/page-header";
import { noShowTimelineItems } from "../ui/no-show-timeline";
import { StatusBadge } from "../ui/status-badge";
import { Timeline } from "../ui/timeline";

/** loader 下发给组件的当前 Worker：文案键（Tier）在服务端拼好。 */
type WorkerView = {
  name: string;
  phone: string;
  tierKey: `operator.tiers.tier.${Tier}`;
  assignmentStatus: AssignmentStatus;
};

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：普通运营和财务都能核对（ADR 0006）；权限只用来决定
  // 要不要显示「登记网关外退款」入口（#2094，真正的门禁在登记页自己身上，
  // 这里只是入口可见性）。
  const user = await requireOperator(request);
  const lang = await getLang(request);
  const detail = await loadOperatorJobDetail(
    getServerRepository(),
    params.jobId,
    new Date(),
    // No-show 申诉裁定（#2735）：有 No-show 单时最多多一次 disputes.get。
    getServerDisputes(),
  );
  if (detail === undefined) {
    throw data(null, { status: 404 });
  }
  // 逐字段下发（#203：不整体展开 Job）；名字、Tier、时间窗、金额在服务
  // 端按语言拼好，组件不再拿原始数据拼文案。
  const worker: WorkerView | null =
    detail.worker === undefined
      ? null
      : {
          name: userDisplayName(
            lang,
            detail.worker.userId,
            detail.worker.displayName,
          ),
          phone: detail.worker.phone,
          tierKey: `operator.tiers.tier.${detail.worker.tier}`,
          assignmentStatus: detail.worker.assignmentStatus,
        };
  return {
    lang,
    jobId: params.jobId,
    // 财务 Operator 才显示网关外退款登记入口（写法同 operator.tsx 的
    // isFinance）；普通运营不显示，直接访问登记页仍会被那里的 loader 挡。
    isFinance: user.operatorPermission === "finance",
    title: detail.title,
    description: detail.descriptionText,
    address: detail.address ?? null,
    dropoff: detail.dropoff ?? null,
    timeWindow: formatTimeWindow(detail.timeWindow, lang),
    price: formatNzd(detail.price, lang),
    status: detail.status,
    placedByName: userDisplayName(
      lang,
      detail.placedBy.userId,
      detail.placedBy.displayName,
    ),
    placedByPhone: detail.placedBy.phone,
    organizationName: detail.placedBy.organizationName ?? null,
    // 没有当前 Worker 时为 null：组件整块不渲染 Worker 区块。
    worker,
    // No-show 区块（#2735）：没有被判 No-show 的接单时为 null，整块不
    // 渲染。时间线用 noShowTimelineItems 在服务端按语言编排好、时间格式
    // 化成串（Timeline 组件不做 Date 格式化，避免 SSR 水合不一致）。
    noShow:
      detail.noShow === undefined
        ? null
        : {
            overturned: detail.noShow.overturnedAt !== undefined,
            timeline: noShowTimelineItems(detail.noShow, lang, {
              noShow: t(lang, "operator.jobDetail.noShow.timelineNode"),
              appealUpheld: t(
                lang,
                "operator.jobDetail.noShow.timelineNode.appealUpheld",
              ),
            }),
          },
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 / 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "operator.jobDetail.metaTitle") }];
}

/** 电话渲染成 tel: 链接（运营页面上点一下就能拨）；没有号码时显示占位。 */
function PhoneLink({ phone }: { phone: string }) {
  if (phone === "") {
    return <span className="text-muted-foreground">—</span>;
  }
  return (
    <a href={`tel:${phone}`} className="font-medium text-primary hover:underline">
      {phone}
    </a>
  );
}

/** 标签在左、值在右的一行；Operator 页面是 PC 为主（最小 1024px）。 */
function DetailRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <span className="shrink-0 text-sm text-muted-foreground">{label}</span>
      <span className="min-w-0 text-right text-sm">{children}</span>
    </div>
  );
}

export default function OperatorJobDetailPage() {
  const {
    lang,
    jobId,
    isFinance,
    title,
    description,
    address,
    dropoff,
    timeWindow,
    price,
    status,
    placedByName,
    placedByPhone,
    organizationName,
    worker,
    noShow,
  } = useLoaderData<typeof loader>();

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={title}
        description={t(lang, "operator.jobDetail.description")}
        actions={
          <div className="flex items-center gap-4">
            {/* 财务 Operator 的工单资金流水入口（#2822）：普通运营不显示，
                直接访问流水页会被那里的 loader 挡。 */}
            {isFinance && (
              <Link
                to={`/operator/jobs/${jobId}/ledger`}
                className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
              >
                {t(lang, "operator.jobDetail.viewLedger")}
              </Link>
            )}
            {/* 财务 Operator 的网关外退款登记入口（#2094）：普通运营不显示。 */}
            {isFinance && (
              <Link
                to={`/operator/jobs/${jobId}/refunds`}
                className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
              >
                {t(lang, "operator.jobDetail.registerExternalRefund")}
              </Link>
            )}
            <Link
              to="/operator/jobs"
              className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
            >
              {t(lang, "operator.jobDetail.backToList")}
            </Link>
          </div>
        }
      />
      <Card>
        <CardTitle>{t(lang, "operator.jobDetail.section.job")}</CardTitle>
        {/* 需求描述是用户内容，显示原文（不翻译），保留换行。 */}
        <p className="mt-3 whitespace-pre-line text-sm">{description}</p>
        <div className="mt-4 border-t border-border pt-2">
          <DetailRow label={t(lang, "operator.jobDetail.field.address")}>
            {address ?? <span className="text-muted-foreground">—</span>}
          </DetailRow>
          {dropoff !== null && (
            <DetailRow label={t(lang, "operator.jobDetail.field.dropoff")}>
              {dropoff}
            </DetailRow>
          )}
          <DetailRow label={t(lang, "operator.jobDetail.field.timeWindow")}>
            <span className="whitespace-nowrap tabular-nums">{timeWindow}</span>
          </DetailRow>
          <DetailRow label={t(lang, "operator.jobDetail.field.price")}>
            <span className="whitespace-nowrap tabular-nums">{price}</span>
          </DetailRow>
          <DetailRow label={t(lang, "operator.jobDetail.field.status")}>
            <StatusBadge
              status={status}
              label={t(lang, `common.status.${status}`)}
            />
          </DetailRow>
        </div>
      </Card>
      <Card>
        <CardTitle>{t(lang, "operator.jobDetail.section.requester")}</CardTitle>
        <div className="mt-2">
          <DetailRow label={t(lang, "operator.jobDetail.field.name")}>
            {placedByName}
          </DetailRow>
          {organizationName !== null && (
            <DetailRow label={t(lang, "operator.jobDetail.field.organization")}>
              {organizationName}
            </DetailRow>
          )}
          <DetailRow label={t(lang, "operator.jobDetail.field.phone")}>
            <PhoneLink phone={placedByPhone} />
          </DetailRow>
        </div>
      </Card>
      {/* 没有当前 Worker（含已 withdrawn）时整块不渲染。 */}
      {worker !== null && (
        <Card>
          <CardTitle>{t(lang, "operator.jobDetail.section.worker")}</CardTitle>
          <div className="mt-2">
            <DetailRow label={t(lang, "operator.jobDetail.field.name")}>
              {worker.name}
            </DetailRow>
            <DetailRow label={t(lang, "operator.jobDetail.field.phone")}>
              <PhoneLink phone={worker.phone} />
            </DetailRow>
            <DetailRow label={t(lang, "operator.jobDetail.field.tier")}>
              {t(lang, worker.tierKey)}
            </DetailRow>
            <DetailRow
              label={t(lang, "operator.jobDetail.field.assignmentStatus")}
            >
              <StatusBadge
                status={worker.assignmentStatus}
                label={t(lang, `common.status.${worker.assignmentStatus}`)}
              />
            </DetailRow>
          </div>
        </Card>
      )}
      {/* No-show 区块（#2735）：本 Job 有被判 No-show 的接单时显示，没有
          时整块不渲染。误判申诉成立后标记换撤销文案、时间线多「申诉成立」
          节点（noShow.overturned）；徽章色调沿用 withdrawn。重新放出后
          又有当前 Worker 的，本块排在「当前 Worker」之后。 */}
      {noShow !== null && (
        <Card>
          <CardTitle>{t(lang, "operator.jobDetail.section.noShow")}</CardTitle>
          <div className="mt-3 flex flex-col gap-4">
            <div>
              <StatusBadge
                status="withdrawn"
                label={t(
                  lang,
                  noShow.overturned
                    ? "operator.jobDetail.noShow.badgeOverturned"
                    : "operator.jobDetail.noShow.badge",
                )}
              />
            </div>
            <Timeline items={noShow.timeline} />
          </div>
        </Card>
      )}
    </div>
  );
}
