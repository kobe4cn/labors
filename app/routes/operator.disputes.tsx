// /operator/disputes（#1210，Dispute 7a/10）：运营后台的只读 Dispute
// 列表。Acceptance 阶段与质保期两类 Dispute 并进同一张列表（#2027，
// #432 决定 2A），「阶段」列区分：验收阶段的行链接到证据页
// /operator/disputes/<assignmentId>（#1211），质保期的行链接到
// /operator/disputes/warranty/<claimId>（#2025）；行拼装与结案口径在
// app/operator/disputes.ts。#3627 起服务端分页（#3616 拆 5）：每页
// 50 条（同运营 Job 列表），?page= 翻页，越界 / 非法页码压回合法页。
// 普通运营和财务都放行（ADR 0006：非资金功能不区分档位）；布局 loader
// 虽然也调了 requireOperator，但两个 loader 并行执行，本页必须自己挡。
// 只读页面：不导出 action。「来源」列（#1351）区分两次打回、Rework 后
// 交终裁与其他，分类在 disputeOrigin。
import { Link, useLoaderData, useLocation } from "react-router";
import type { Route } from "./+types/operator.disputes";

import { requireOperator } from "../auth/session.server";
import type { AssignmentStatus } from "../core/ports";
import { getServerDisputes, getServerWarrantyClaimStore } from "../core/marketplace.server";
import { getServerRepository } from "../db/repository.server";
import { t } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { listDisputeRowsPage, type DisputeOrigin } from "../operator/disputes";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { PageHeader } from "../ui/page-header";
import { clampPage, parsePage, Pager } from "../ui/pager";
import { StatusBadge } from "../ui/status-badge";

/**
 * loader 下发给组件的行：标题已在服务端拼好，jobId / statement / 照片都
 * 不下发（页面用不到，证据页自己查）。
 */
type Row =
  | {
      phase: "acceptance";
      assignmentId: string;
      title: string;
      status: AssignmentStatus;
      origin: DisputeOrigin;
    }
  | { phase: "warranty"; claimId: string; title: string };

/** 每页条数（#3627）：与运营 Job 列表的 OPERATOR_JOBS_PAGE_SIZE 一致。 */
const OPERATOR_DISPUTES_PAGE_SIZE = 50;

/**
 * 翻页链接：从当前 URL 的 query 复制（本页没有筛选参数，日后加筛选时
 * 翻页自动保留），只改 page；page=1 不写进 URL，保持链接最短。
 */
function disputesPageHref(search: string, page: number): string {
  const params = new URLSearchParams(search);
  if (page > 1) {
    params.set("page", String(page));
  } else {
    params.delete("page");
  }
  const query = params.toString();
  const base = "/operator/disputes";
  return query === "" ? base : `${base}?${query}`;
}

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：普通运营和财务都能看（ADR 0006）。
  await requireOperator(request);
  const lang = await getLang(request);
  const url = new URL(request.url);
  const requestedPage = parsePage(url.searchParams.get("page"));
  const first = await listDisputeRowsPage(
    getServerRepository(),
    getServerDisputes(),
    getServerWarrantyClaimStore(),
    {
      limit: OPERATOR_DISPUTES_PAGE_SIZE,
      offset: (requestedPage - 1) * OPERATOR_DISPUTES_PAGE_SIZE,
    },
  );
  // 越界页（?page=999 > 总页数）：按 total 压回最后一页、两段一起重取
  // 一次（写法同 app/routes/operator.jobs.tsx）；页码以压回后的值为准，
  // 链接、高亮才和数据对得上。
  const page =
    first.rows.length === 0 && first.total > 0
      ? clampPage(requestedPage, first.total, OPERATOR_DISPUTES_PAGE_SIZE)
      : requestedPage;
  const current =
    page === requestedPage
      ? first
      : await listDisputeRowsPage(
          getServerRepository(),
          getServerDisputes(),
          getServerWarrantyClaimStore(),
          {
            limit: OPERATOR_DISPUTES_PAGE_SIZE,
            offset: (page - 1) * OPERATOR_DISPUTES_PAGE_SIZE,
          },
        );
  return {
    lang,
    rows: current.rows.map((row) =>
      row.phase === "acceptance"
        ? {
            phase: row.phase,
            assignmentId: row.assignmentId,
            title: row.title,
            status: row.status,
            origin: row.origin,
          }
        : { phase: row.phase, claimId: row.claimId, title: row.title },
    ),
    page,
    total: current.total,
    pageSize: OPERATOR_DISPUTES_PAGE_SIZE,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 / 302 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "operator.disputes.metaTitle") }];
}

export default function OperatorDisputesPage() {
  const { lang, rows, page, total, pageSize } =
    useLoaderData<typeof loader>();
  // 翻页链接要带上当前 URL 的 query（disputesPageHref 复制后再只改
  // page）：query 取当前地址，不经过 loader 下发。
  const { search } = useLocation();

  const columns: DataTableColumn<Row>[] = [
    {
      key: "phase",
      header: t(lang, "operator.disputes.column.phase"),
      // No-show 申诉行（#3319）：phase 值仍是 acceptance（挂在验收阶段），
      // 但它不是验收阶段的 Dispute，而是 No-show 判定的误判申诉，
      // Stage 列按来源显示专属阶段名，不再显示 Acceptance。
      render: (row) =>
        row.phase === "acceptance" && row.origin === "noShow"
          ? t(lang, "operator.disputes.phase.noShow")
          : t(lang, `operator.disputes.phase.${row.phase}`),
    },
    {
      key: "job",
      header: t(lang, "operator.disputes.column.job"),
      // 标题链到对应证据页：Acceptance 行按 Assignment，质保行按 Claim
      // （同一个 Assignment 可以有多张 Claim，质保行不能链 :assignmentId）。
      render: (row) => (
        <Link
          to={
            row.phase === "acceptance"
              ? `/operator/disputes/${row.assignmentId}`
              : `/operator/disputes/warranty/${row.claimId}`
          }
          className="font-medium text-primary hover:underline"
        >
          {row.title}
        </Link>
      ),
    },
    {
      key: "status",
      header: t(lang, "operator.disputes.column.status"),
      // 质保行显示「—」：Claim 状态不在列表查（点进证据页再看）。
      render: (row) =>
        row.phase === "warranty" ? (
          <span className="text-muted-foreground">—</span>
        ) : (
          <StatusBadge
            status={row.status}
            label={t(lang, `common.status.${row.status}`)}
          />
        ),
    },
    {
      key: "origin",
      header: t(lang, "operator.disputes.column.origin"),
      // 来源只对 Acceptance 行有意义（#1351）；质保行只有 Requester 发起
      // 一种来源，与状态列一样显示「—」。
      render: (row) =>
        row.phase === "warranty" ? (
          <span className="text-muted-foreground">—</span>
        ) : (
          t(lang, `operator.disputes.origin.${row.origin}`)
        ),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.disputes.title")}
        description={t(lang, "operator.disputes.description")}
      />
      {/* 空状态按 total 判断（#3627）：有数据时行数最多一页，越界页码
          已在 loader 压回，不会出现「有数据却整页空」的常态。 */}
      {total > 0 ? (
        <>
          <DataTable
            columns={columns}
            rows={rows}
            getRowKey={(row) =>
              row.phase === "acceptance"
                ? `a:${row.assignmentId}`
                : `w:${row.claimId}`
            }
            empty={null}
          />
          <Pager
            lang={lang}
            page={page}
            total={total}
            pageSize={pageSize}
            hrefFor={(p) => disputesPageHref(search, p)}
          />
        </>
      ) : (
        <p className="text-sm text-muted-foreground">
          {t(lang, "operator.disputes.empty")}
        </p>
      )}
    </div>
  );
}
