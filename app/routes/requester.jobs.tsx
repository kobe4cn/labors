// 「我的工单」列表（142，design-system/labors/pages/requester.md 第 1 节）：
// PC 用表格、手机用卡片，列当前 Requester 自己的 Job，加上用户作为
// Member（含 admin）所属 Organization 名下的 Job 并标 Organization 名
//（#985，ADR 0007）；Job 价格与 Service Fee 分两列 / 两行展示、不合成
// 总价（ADR 0004）。列表走服务端分页（#3625，#3616 拆 3）：个人单与
// Organization 名下的单合并成一个发布主体集合、一次取页（每页 50 条，
// ?page=；推翻 #48「内存过滤、不加按 Requester 查询的方法」的决定），
// Assignment、账本、付款记录、Dispute 徽章与标题翻译都只看本页，查库
// 次数与翻译条目数不随本人和全平台 Job 数增长。行数据由纯函数
// app/requester/job-rows.ts 从 Repository 的列表数据汇总，Service Fee
// 取账本里实际收的金额（不按当前费率重算）。标题列链接到详情页。
// 范围收窄（#48 的 decided 评论）：顶部分段、待验收徽标与 Worker 列
// 本票不做。本人待付款的行给回付款页的入口（#1482）。
import { Link, useLoaderData, useLocation } from "react-router";
import type { Route } from "./+types/requester.jobs";

import { requireRole } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
import { t, type Lang } from "../i18n";
import { formatTimeWindow } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { titleContent } from "../i18n/title-content";
import { getServerBatchContentTranslator } from "../translate/translator.server";
import { Card } from "../ui/card";
import { Button } from "../ui/button";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { EmptyState } from "../ui/empty-state";
import { Money } from "../ui/money";
import { PageHeader } from "../ui/page-header";
import type { AssignmentStatus, JobStatus } from "../core/ports";
import { StatusBadge } from "../ui/status-badge";
import { ClipboardList } from "../ui/icons";
import { paymentsForJobRows, requesterJobRows } from "../requester/job-rows";
import { AmountRows } from "../requester/amount-rows";
import { requesterStatusKey } from "../requester/status-label";
import { getServerDisputes } from "../core/marketplace.server";
import { disputeBadgeStatus } from "../ui/dispute-badge";
import { clampPage, parsePage, Pager } from "../ui/pager";

/** loader 下发给组件的行（timeWindow 已在服务端格式化成展示串）。 */
type JobRow = {
  id: string;
  title: string;
  // 展示状态（requesterJobRows 的窄类型）：资金徽章是 Worker 收入页独有的，
  // Requester 列表只出现 Job / Assignment 状态；#3651 起 disputed 行的
  // Dispute 已结案时换成 Dispute 结案徽章 disputeResolved（不是状态）。
  status: JobStatus | AssignmentStatus | "disputeResolved";
  /** 送货类 Job：checkedIn 的徽章换取货文案（#958 拆 3）。 */
  isDelivery: boolean;
  timeWindow: string;
  jobPriceCents: number;
  serviceFeeCents: number;
  /** Organization 名下的 Job 标 Organization 名；个人 Job 是 null。 */
  organizationName: string | null;
  /** 标题的机翻译文（#2682，与详情页 #807 同口径）：只在拿到译文时
   * 才写这个键，同语言 / 翻译失败不写、显示原标题。 */
  translatedTitle?: string;
};

/** 每页条数（#3625）：与 Organization Job 列表的 ORG_JOBS_PAGE_SIZE 一致。 */
const REQUESTER_JOBS_PAGE_SIZE = 50;

/**
 * 翻页链接：从当前 URL 的 query 复制（本页暂无筛选参数，日后加筛选时
 * 翻页自动保留），只改 page；page=1 不写进 URL，保持链接最短。
 */
function requesterJobsPageHref(search: string, page: number): string {
  const params = new URLSearchParams(search);
  if (page > 1) {
    params.set("page", String(page));
  } else {
    params.delete("page");
  }
  const query = params.toString();
  return query === "" ? "/requester/jobs" : `/requester/jobs?${query}`;
}

export async function loader({ request }: Route.LoaderArgs) {
  const user = await requireRole(request, "requester");
  // requireRole 已取到 user：传给 getLang 省一次读库（写法同 Worker 列表）。
  const lang = await getLang(request, { user });
  const repo = getServerRepository();
  // Organization 名下的 Job（#985，ADR 0007）：requesterId 是 orgId 的单，
  // 用户是其 Member 时也列进来。成员关系每次请求实时查库，不缓存（多实例
  // 部署，Web 进程不保存跨请求状态），且一次 listOrganizationsForUser 查出
  // 全部所属 Organization，查库次数不随 Job / Requester 的数量增长（#1164）；
  // 不是成员的 Organization 静默不显示（不走 commands.listOrganizationJobs，
  // 它对非成员抛 403）。
  const memberOrganizations = await repo.listOrganizationsForUser(user.id);
  // 服务端分页（#3625，#3616 拆 3）：个人单与各 Organization 名下的单
  // 合并成一个发布主体集合、一次取页——不能每个来源各分一次页，同一次
  // 取页才能合并出「最新的 50 张」。Requester 隐藏过的支付失败单在查询
  // 里排除（#1413，#695 决定 Q2=A），total 同口径不计；排序 publishedAt
  // 倒序、同秒 id 升序也在仓库里做。查库次数固定（count 一条、本页一条），
  // 不随本人和全平台 Job 数增长。
  const requesterIds = [user.id, ...memberOrganizations.map((org) => org.id)];
  const url = new URL(request.url);
  const requestedPage = parsePage(url.searchParams.get("page"));
  const first = await repo.listRequesterJobsPage({
    requesterIds,
    limit: REQUESTER_JOBS_PAGE_SIZE,
    offset: (requestedPage - 1) * REQUESTER_JOBS_PAGE_SIZE,
  });
  // 越界页（?page=999 > 总页数）：按 total 压回最后一页再取一次（写法同
  // app/routes/requester.organizations.$orgId.jobs.tsx）；页码以压回后的
  // 值为准，链接、高亮才和显示的数据对得上。
  const page =
    first.jobs.length === 0 && first.total > 0
      ? clampPage(requestedPage, first.total, REQUESTER_JOBS_PAGE_SIZE)
      : requestedPage;
  const current =
    page === requestedPage
      ? first
      : await repo.listRequesterJobsPage({
          requesterIds,
          limit: REQUESTER_JOBS_PAGE_SIZE,
          offset: (page - 1) * REQUESTER_JOBS_PAGE_SIZE,
        });
  const pageJobs = current.jobs;
  // Assignment 与账本分录只按本页 Job 一次查回（#3299/#3364，账本按单
  // 批量读是 #3573），jobIds 只随本页行数（≤50）增长，不会撑爆 inArray
  // 的绑定参数上限。待付款 / 支付失败的单还没记账（#695 决定 Q1=A）：
  // 这两格取付款记录，候选只含本页的这两种单，一次批量取回。
  const jobIds = pageJobs.map((job) => job.id);
  const [assignments, ledger] = await Promise.all([
    repo.listAssignmentsForJobs(jobIds),
    repo.listLedgerEntriesForJobs(jobIds),
  ]);
  const payments = await paymentsForJobRows(repo, pageJobs, requesterIds);
  // 个人行与各 Organization 的行分开拼（requesterJobRows 每次只排各自
  // 来源的单），再按仓库返回的顺序（publishedAt 倒序、同秒 id 升序）重排。
  const jobsById = new Map(pageJobs.map((job) => [job.id, job] as const));
  const rowsByJobId = new Map<
    string,
    {
      row: ReturnType<typeof requesterJobRows>[number];
      organizationName: string | null;
    }
  >();
  const collectRows = (
    rows: ReturnType<typeof requesterJobRows>,
    organizationName: string | null,
  ) => {
    for (const row of rows) {
      rowsByJobId.set(row.id, { row, organizationName });
    }
  };
  collectRows(
    requesterJobRows(user.id, pageJobs, assignments, ledger, payments),
    null,
  );
  for (const org of memberOrganizations) {
    collectRows(
      requesterJobRows(org.id, pageJobs, assignments, ledger, payments),
      org.name,
    );
  }
  const merged = pageJobs.flatMap((job) => {
    const entry = rowsByJobId.get(job.id);
    return entry === undefined ? [] : [entry];
  });
  // Dispute 结案徽章（#3651，#3641 拆 1）：disputed 行按详情页同一口径
  // 判定（dispute-badge.ts）——当前 Assignment 的 Dispute 已结案
  //（resolvedAt 已设）时徽章换成 disputeResolved。只挑本页 disputed 行的
  // 当前 Assignment id，一次批量查回（#1101：查库次数不随行数、全表
  // Assignment / Dispute 数增长，也不逐行查）；空数组不查库（store 兜底）。
  const resolvedAssignmentIds = await getServerDisputes().resolvedAssignmentIds(
    merged.flatMap(({ row }) =>
      row.status === "disputed" && row.currentAssignmentId !== undefined
        ? [row.currentAssignmentId]
        : [],
    ),
  );
  // loader 数据要过 JSON 序列化：时间窗口在服务端格式化成展示串再下发。
  const serialized: JobRow[] = merged.map(({ row, organizationName }) => ({
    id: row.id,
    title: row.title,
    status: disputeBadgeStatus(
      row.status,
      row.currentAssignmentId !== undefined &&
        resolvedAssignmentIds.has(row.currentAssignmentId),
    ),
    isDelivery: row.isDelivery,
    timeWindow: formatTimeWindow(row.timeWindow, lang),
    jobPriceCents: row.jobPriceCents,
    serviceFeeCents: row.serviceFeeCents,
    organizationName,
  }));
  const translateMany = getServerBatchContentTranslator();
  // 标题语言按标题内容单独识别（#3677），识别不出回落描述的语言；
  // 与详情页（#807）同口径，仍走同一次 translateMany；只翻本页，
  // 条目数不随本人和全平台 Job 数增长。
  const translatedTitles = await translateMany(
    serialized.map((row) =>
      titleContent(row.title, jobsById.get(row.id)!.description.lang),
    ),
    lang,
  );
  for (const [index, translated] of translatedTitles.entries()) {
    if (translated !== undefined) {
      serialized[index]!.translatedTitle = translated;
    }
  }
  return {
    lang,
    rows: serialized,
    page,
    total: current.total,
    pageSize: REQUESTER_JOBS_PAGE_SIZE,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: t(loaderData.lang, "requester.jobs.metaTitle") }];
}

/** 标题列 / 卡片标题：链接到详情页。 */
function TitleLink({ row }: { row: JobRow }) {
  return (
    <Link
      to={`/requester/jobs/${row.id}`}
      className="font-semibold text-primary hover:underline"
    >
      {row.translatedTitle ?? row.title}
    </Link>
  );
}

function StatusBadgeFor({ row, lang }: { row: JobRow; lang: Lang }) {
  // Requester 视角的文案（#159）：open / grabbed / withdrawn 换成
  // requester.status.*，其余沿用 common.status.*；送货类的 checkedIn
  // 换取货文案（#958 拆 3，与 Worker 详情页一致）。
  return (
    <StatusBadge
      status={row.status}
      label={t(lang, requesterStatusKey(row.status, row.isDelivery))}
    />
  );
}

/** 待付款的个人行回付款页的入口（#1482），表格状态格与手机卡片共用。
 * 只看 loader 已下发的 status 与 organizationName，不逐行查付款记录。
 * Organization 名下的单即使是待付款也不给：付款页对它一律 404
 * （ADR 0007），点了就是死链；支付失败的单付款页不放行（302 回详情），
 * 同样不给。外层 div 让链接另起一行；min-h-11 是 MASTER.md 第 9 节的
 * 44px 点击区。 */
function PayLink({
  row,
  lang,
  className,
}: {
  row: JobRow;
  lang: Lang;
  className: string;
}) {
  if (row.status !== "pendingPayment" || row.organizationName !== null) {
    return null;
  }
  return (
    <div className={className}>
      <Link
        to={`/requester/jobs/${row.id}/pay`}
        className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
      >
        {t(lang, "requester.jobs.payNow")}
      </Link>
    </div>
  );
}

export default function RequesterJobsPage() {
  const { lang, rows, page, total, pageSize } =
    useLoaderData<typeof loader>();
  // 翻页链接要带上当前 URL 的 query（requesterJobsPageHref 复制后再只改
  // page）：query 取当前地址，不经过 loader 下发。
  const { search } = useLocation();

  const columns: DataTableColumn<JobRow>[] = [
    {
      key: "title",
      header: t(lang, "requester.jobs.column.title"),
      render: (row) => <TitleLink row={row} />,
    },
    {
      key: "status",
      header: t(lang, "requester.jobs.column.status"),
      // 待付款的个人行在徽章下面多一个「去付款」入口（#1482），不另加一列。
      render: (row) => (
        <>
          <StatusBadgeFor row={row} lang={lang} />
          <PayLink row={row} lang={lang} className="mt-1" />
        </>
      ),
    },
    {
      key: "timeWindow",
      header: t(lang, "common.term.timeWindow"),
      render: (row) => <span className="tabular-nums">{row.timeWindow}</span>,
    },
    {
      key: "jobPrice",
      header: t(lang, "common.term.jobPrice"),
      align: "right",
      render: (row) => <Money cents={row.jobPriceCents} lang={lang} />,
    },
    {
      key: "serviceFee",
      header: t(lang, "common.term.serviceFee"),
      align: "right",
      render: (row) => <Money cents={row.serviceFeeCents} lang={lang} />,
    },
    {
      // Organization 名下的 Job 标名称（#985，ADR 0007）；个人 Job 的
      // 这一格空着，不显示占位文字。
      key: "organization",
      header: t(lang, "requester.jobs.column.organization"),
      render: (row) =>
        row.organizationName === null ? null : (
          <span>{row.organizationName}</span>
        ),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "requester.jobs.title")}
        description={t(lang, "requester.jobs.description")}
      />
      {total > 0 ? (
        <>
          {/* PC 表格（md: 以上）；手机不渲染表格，转成下面的卡片列表。 */}
          <div className="hidden md:block">
            <DataTable
              columns={columns}
              rows={rows}
              getRowKey={(row) => row.id}
              empty={null}
            />
          </div>
          <ul className="flex flex-col gap-3 md:hidden">
            {rows.map((row) => (
              <li key={row.id}>
                <Card>
                  <div className="flex items-start justify-between gap-3">
                    <TitleLink row={row} />
                    <StatusBadgeFor row={row} lang={lang} />
                  </div>
                  <p className="mt-1 text-sm tabular-nums text-muted-foreground">
                    {row.timeWindow}
                  </p>
                  {/* Organization 名称（#985，ADR 0007）：Organization 名下
                      的单显示名称，个人单是 null、整行不渲染。名称是用户
                      内容原样显示，不加文案键（企业名不走译名表）。 */}
                  {row.organizationName !== null && (
                    <p className="mt-1 text-sm text-muted-foreground">
                      <span className="text-foreground">
                        {row.organizationName}
                      </span>
                    </p>
                  )}
                  <AmountRows row={row} lang={lang} className="mt-2 text-sm" />
                  {/* 待付款的个人行：金额之下给回付款页的入口（#1482）。 */}
                  <PayLink row={row} lang={lang} className="mt-2" />
                </Card>
              </li>
            ))}
          </ul>
          {/* 分页条放在表格和卡片列表两者之外（同
              app/routes/requester.organizations.$orgId.jobs.tsx）：小于
              md 的视口不渲染表格，放进任何一侧都会看不到。 */}
          <Pager
            lang={lang}
            page={page}
            total={total}
            pageSize={pageSize}
            hrefFor={(target) => requesterJobsPageHref(search, target)}
          />
        </>
      ) : (
        <EmptyState
          icon={<ClipboardList size={24} />}
          title={t(lang, "requester.jobs.empty.title")}
          description={t(lang, "requester.jobs.empty.description")}
          action={
            <Button as="link" to="/requester/jobs/new">
              {t(lang, "common.nav.requester.postJob")}
            </Button>
          }
        />
      )}
    </div>
  );
}
