// 企业「工人标记」管理页（#3918，#3711 拆 1；#3662 已拍板：管理页用最近
// 一张企业单认人、不下发 workerId、不显示 Worker 姓名）：Org Admin 只读地
// 查看本 Organization 名下的全部 Favorite / Block。成员以企业名义做的标记
// 记在企业名下，并记下做标记的成员（#3708）；个人名义的标记（记在成员
// 本人名下）不在这里。每行四栏：类型、标记人（只出显示名，ADR 0013）、
// 标记时间、认出这位 Worker 的企业单标题（链到工单详情页）。做标记的
// 成员之后被移出企业，行照常在、标记人照常显示。
// 认不出人的行（这位 Worker 在本企业没有未放弃的 Job，例如接的那张之后
// 放弃了）企业单一栏显示固定文案、不带链接；标记人查不到（#3707 之前
// 写入的行、账号已不存在）显示固定文案，都不报错。
// 门禁（页面与 .data 请求）：未登录 302 到 /login；普通 Member、非成员、
// 别的 Organization 的管理员、Worker、Operator、不存在或形状非法的
// orgId 一律 403（不区分不存在与无权）。布局 loader 与本页 loader 并行
// 执行，.data 请求直达本页 loader，所以角色门禁在本模块里自己做，命令层
//（listOrganizationWorkerMarks）再实时查一次兜底。
// 数据经命令层一次取回，查库次数固定，不随标记数增长。本页只读、没有
// action；撤销由拆 2（#3919）加。
import { Link, useLoaderData } from "react-router";

import type { Route } from "./+types/requester.organizations.$orgId.worker-marks";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import {
  getServerMarketplace,
  getServerOrganizations,
} from "../core/marketplace.server";
import type { RequesterMarkKind } from "../core/ports/open-phase";
import { t, type Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { Card } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { EmptyState } from "../ui/empty-state";
import { Users } from "../ui/icons";
import { PageHeader } from "../ui/page-header";

/** loader 下发给组件的行：不含 workerId（ADR 0013、#739），标记人只出显示名。 */
type WorkerMarkRow = {
  kind: RequesterMarkKind;
  /** 标记时间，服务端按界面语言格式化好的展示串。 */
  markedAt: string;
  /**
   * 做标记的成员的显示名；查不到标记人（#3707 之前写入的行、账号已不
   * 存在）时是 null。查得到但没设显示名是 { displayName: undefined }，
   * 页面回落到「未设置名称」。
   */
  markedByUser: { displayName: string | undefined } | null;
  /** 认出这位 Worker 的企业单（他在本企业名下最近一张未放弃的 Job）。认不出人时 jobId 与 jobTitle 都是 null。 */
  jobId: string | null;
  jobTitle: string | null;
};

export async function loader({ request, params }: Route.LoaderArgs) {
  // 顺序：未登录 302 → 非 requester 403 → 命令层校验 orgId 形状并实时查库
  // 确认是本 Organization 的管理员（普通 Member、非成员、不存在的 org
  // 统一 403，不区分不存在与无权）。
  const user = await requireRole(request, "requester");
  const marks = await commandsFor(
    user,
    getServerMarketplace(),
    getServerOrganizations(),
  ).listOrganizationWorkerMarks(params.orgId);
  const lang = await getLang(request, { user });
  // 命令层已按白名单构造（不带 workerId）；时间在这里按界面语言格式化
  //（同 requester.workers）。
  return {
    lang,
    marks: marks.map((mark) => ({
      kind: mark.kind,
      markedAt: formatDateTime(mark.createdAt, lang),
      markedByUser: mark.markedByUser,
      jobId: mark.jobId,
      jobTitle: mark.jobTitle,
    })),
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 302 / 403 时框架不走本模块的 meta，loaderData 回落默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "organizationWorkerMarks.metaTitle") },
  ];
}

// 页面下发成员的显示名（标记人）：页面与 .data 响应都不进任何缓存。
// loader 抛的 302 / 403 不带名单，路由的 headers 只对成功响应生效。
// 写法同成员页。
export function headers() {
  return { "Cache-Control": "private, no-store" };
}

/** 类型文案（Favorite / Block）：表格「标记」列与手机卡片共用。 */
function kindLabel(lang: Lang, kind: RequesterMarkKind): string {
  return t(
    lang,
    kind === "favorite"
      ? "organizationWorkerMarks.kind.favorite"
      : "organizationWorkerMarks.kind.block",
  );
}

/**
 * 标记人一栏：查不到标记人时显示「未知成员」；查得到但没设显示名回落
 *「未设置名称」（ADR 0013，文案复用成员页那一条）。表格「标记人」列与
 * 手机卡片共用。
 */
function markerLabel(lang: Lang, row: WorkerMarkRow): string {
  if (row.markedByUser === null) {
    return t(lang, "organizationWorkerMarks.markerUnknown");
  }
  return (
    row.markedByUser.displayName ??
    t(lang, "organizations.members.noDisplayName")
  );
}

/**
 * 认出这位 Worker 的企业单：查不到时显示固定文案、不带链接，否则链到
 * 工单详情页。表格「企业单」列与手机卡片共用。
 */
function JobCell({ row, lang }: { row: WorkerMarkRow; lang: Lang }) {
  return row.jobId === null ? (
    <span className="text-muted-foreground">
      {t(lang, "organizationWorkerMarks.noJob")}
    </span>
  ) : (
    <Link
      to={`/requester/jobs/${row.jobId}`}
      className="font-semibold text-primary hover:underline"
    >
      {row.jobTitle}
    </Link>
  );
}

/**
 * 行的 React key：认出人的行用企业单的 id（一张企业单当前只对应一位
 * Worker），认不出的退回带前缀的下标。不能用 workerId 当 key（不下发
 * 给页面，#739）。
 */
function rowKey(row: WorkerMarkRow, index: number): string {
  return row.jobId ?? `i-${index}`;
}

export default function OrganizationWorkerMarksPage() {
  const { lang, marks } = useLoaderData<typeof loader>();

  const columns: DataTableColumn<WorkerMarkRow>[] = [
    {
      key: "kind",
      header: t(lang, "organizationWorkerMarks.column.kind"),
      render: (row) => kindLabel(lang, row.kind),
    },
    {
      key: "markedBy",
      header: t(lang, "organizationWorkerMarks.column.markedBy"),
      render: (row) => (
        <span className="font-medium">{markerLabel(lang, row)}</span>
      ),
    },
    {
      key: "markedAt",
      header: t(lang, "organizationWorkerMarks.column.markedAt"),
      render: (row) => <span className="tabular-nums">{row.markedAt}</span>,
    },
    {
      key: "job",
      header: t(lang, "organizationWorkerMarks.column.job"),
      render: (row) => <JobCell row={row} lang={lang} />,
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "organizationWorkerMarks.title")}
        description={t(lang, "organizationWorkerMarks.description")}
      />
      {marks.length > 0 ? (
        <>
          {/* PC 表格（md: 以上）；手机不渲染可见表格，转成下面的卡片
              列表（#3305）。卡片写法同 requester.workers 的表格 / 卡片切换。 */}
          <div className="hidden md:block">
            <DataTable
              columns={columns}
              rows={marks}
              getRowKey={rowKey}
              empty={null}
            />
          </div>
          {/* 手机卡片：类型 + 标记时间一行，标记人与企业单各一行；字段与
              表格四列一一对应（查不到的栏同样显示固定文案）。 */}
          <ul className="flex flex-col gap-3 md:hidden">
            {marks.map((row, index) => (
              <li key={rowKey(row, index)}>
                <Card>
                  <div className="flex items-start justify-between gap-3">
                    <span className="font-semibold">
                      {kindLabel(lang, row.kind)}
                    </span>
                    <span className="text-sm tabular-nums text-muted-foreground">
                      {row.markedAt}
                    </span>
                  </div>
                  <p className="mt-1 text-sm font-medium">
                    {markerLabel(lang, row)}
                  </p>
                  <div className="mt-1 text-sm">
                    <JobCell row={row} lang={lang} />
                  </div>
                </Card>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <EmptyState
          icon={<Users size={24} />}
          title={t(lang, "organizationWorkerMarks.empty.title")}
          description={t(lang, "organizationWorkerMarks.empty.description")}
        />
      )}
    </div>
  );
}
