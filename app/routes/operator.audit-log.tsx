// /operator/audit-log（#3177，Audit Log 10b/11）：运营后台的审计记录列表。
// 两档 Operator 都放行（ADR 0006），但 general 运营在服务端排除资金类
// 动作（FINANCE_AUDIT_ACTIONS，#3107「已决定」：排除在存储层做，total
// 也是排除后的数，分页才不会对不上）；判断只用严格相等（operatorPermission
// === "finance"，空值 / 脏值按 general，ADR 0006）。每页 50 条、按时间
// 倒序（存储口径），翻页用 ?page=。本票只做列表与翻页：筛选（动作码、
// 操作人、时间）由 #3178 接。名字与 Organization 名称在服务端拼好再
// 下发（ADR 0013：账号姓名只给 Operator 看），loaderData 只有拼好的
// 展示串，不下发 Date 或整条记录。
import { useLoaderData } from "react-router";
import type { Route } from "./+types/operator.audit-log";

import { requireOperator } from "../auth/session.server";
import {
  FINANCE_AUDIT_ACTIONS,
  type AuditRecord,
} from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import { getServerRepository } from "../db/repository.server";
import { t, type Lang, type MessageKey } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { loadUserNames } from "../operator/user-names";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { PageHeader } from "../ui/page-header";
import { clampPage, parsePage, Pager } from "../ui/pager";

/** 每页条数（#3177）：与运营 Job 列表（STR-015）一致。 */
const AUDIT_LOG_PAGE_SIZE = 50;

/** loader 下发给组件的行：展示串全部在服务端拼好。 */
type Row = {
  id: string;
  occurredAtLabel: string;
  actorLabel: string;
  actionLabel: string;
  subjectLabel: string;
  objectLabel: string;
  scopeLabel: string;
  reasonLabel: string;
};

/** 翻页链接：只有页码参数；page=1 不写进 URL，保持链接最短。 */
function auditLogPageHref(page: number): string {
  return page > 1 ? `/operator/audit-log?page=${page}` : "/operator/audit-log";
}

/** 数据主体的显示串：名字 + id；user 用账号名口径，organization 用名称。 */
function subjectLabelOf(
  lang: Lang,
  record: AuditRecord,
  userName: (id: string) => string,
  orgNames: ReadonlyMap<string, string | null>,
): string {
  if (record.subject === null) {
    return t(lang, "operator.auditLog.none");
  }
  const name =
    record.subject.type === "user"
      ? userName(record.subject.id)
      : (orgNames.get(record.subject.id) ?? record.subject.id);
  return `${name} (${record.subject.id})`;
}

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：两档都放行（ADR 0006），资金类的可见性在下面按档做。
  const user = await requireOperator(request);
  const lang = await getLang(request);
  const auditLog = getServerAuditLog();
  // 资金类动作只在服务端排除：general 的请求（含 .data）拿到的 rows 与
  // total 都不含资金类，前端伪造参数改变不了过滤（过滤不读 URL）。
  // 严格相等：空值 / 脏值自然按 general（ADR 0006）。
  const isFinance = user.operatorPermission === "finance";
  const filter = isFinance ? {} : { excludeActions: FINANCE_AUDIT_ACTIONS };
  const requestedPage = parsePage(new URL(request.url).searchParams.get("page"));
  const first = await auditLog.list(filter, {
    page: requestedPage,
    pageSize: AUDIT_LOG_PAGE_SIZE,
  });
  // 越界页（?page=999 > 总页数）：按 total 压回最后一页再取一次；页码
  // 以压回后的值为准，链接、高亮才和数据对得上（同 operator.jobs）。
  const page =
    first.rows.length === 0 && first.total > 0
      ? clampPage(requestedPage, first.total, AUDIT_LOG_PAGE_SIZE)
      : requestedPage;
  const current =
    page === requestedPage
      ? first
      : await auditLog.list(filter, {
          page,
          pageSize: AUDIT_LOG_PAGE_SIZE,
        });
  const rows = await auditRows(lang, current.rows);
  return { lang, rows, page, total: current.total, pageSize: AUDIT_LOG_PAGE_SIZE };
}

/**
 * 一页记录 → 展示行：操作人与数据主体（user）的名字合并去重后
 * getUsersByIds 一次查回（#1396 口径）；Organization 名称逐个
 * getOrganization（没有批量方法，先例 worker.jobs，次数受每页 50 条
 * 限制）。查询结果只进本次返回值，不做模块级缓存（多实例约定）。
 */
async function auditRows(
  lang: Lang,
  records: readonly AuditRecord[],
): Promise<Row[]> {
  const repo = getServerRepository();
  const userIds = new Set<string>();
  const orgIds = new Set<string>();
  for (const record of records) {
    if (record.actor.kind === "user") {
      userIds.add(record.actor.userId);
    }
    if (record.subject !== null) {
      if (record.subject.type === "user") {
        userIds.add(record.subject.id);
      } else {
        orgIds.add(record.subject.id);
      }
    }
    if (record.scopeOrganizationId !== null) {
      orgIds.add(record.scopeOrganizationId);
    }
  }
  const userName = await loadUserNames(repo, userIds, lang);
  const orgNames = new Map(
    await Promise.all(
      [...orgIds].map(async (id) => {
        const organization = await repo.getOrganization(id);
        return [id, organization?.name ?? null] as const;
      }),
    ),
  );
  return records.map((record) => ({
    id: record.id,
    occurredAtLabel: formatDateTime(record.occurredAt, lang),
    actorLabel:
      record.actor.kind === "system"
        ? t(lang, "operator.auditLog.actor.system")
        : userName(record.actor.userId),
    actionLabel: t(
      lang,
      `operator.auditLog.action.${record.action}` as MessageKey,
    ),
    subjectLabel: subjectLabelOf(lang, record, userName, orgNames),
    objectLabel:
      record.object === null
        ? t(lang, "operator.auditLog.none")
        : `${record.object.type} ${record.object.id}`,
    scopeLabel:
      record.scopeOrganizationId === null
        ? t(lang, "operator.auditLog.scope.platform")
        : (orgNames.get(record.scopeOrganizationId) ??
          record.scopeOrganizationId),
    reasonLabel: record.reason ?? t(lang, "operator.auditLog.none"),
  }));
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 / 302 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "operator.auditLog.metaTitle") }];
}

export default function OperatorAuditLogPage() {
  const { lang, rows, page, total, pageSize } = useLoaderData<typeof loader>();

  const columns: DataTableColumn<Row>[] = [
    {
      key: "occurredAt",
      header: t(lang, "operator.auditLog.column.occurredAt"),
      render: (row) => (
        <span className="whitespace-nowrap tabular-nums">{row.occurredAtLabel}</span>
      ),
    },
    {
      key: "actor",
      header: t(lang, "operator.auditLog.column.actor"),
      render: (row) => row.actorLabel,
    },
    {
      key: "action",
      header: t(lang, "operator.auditLog.column.action"),
      render: (row) => row.actionLabel,
    },
    {
      key: "subject",
      header: t(lang, "operator.auditLog.column.subject"),
      render: (row) => row.subjectLabel,
    },
    {
      key: "object",
      header: t(lang, "operator.auditLog.column.object"),
      render: (row) => (
        <span className="whitespace-nowrap tabular-nums">{row.objectLabel}</span>
      ),
    },
    {
      key: "scope",
      header: t(lang, "operator.auditLog.column.scope"),
      render: (row) => row.scopeLabel,
    },
    {
      key: "reason",
      header: t(lang, "operator.auditLog.column.reason"),
      render: (row) => row.reasonLabel,
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t(lang, "operator.auditLog.title")} />
      <DataTable
        columns={columns}
        rows={rows}
        getRowKey={(row) => row.id}
        empty={t(lang, "operator.auditLog.empty")}
      />
      <Pager
        lang={lang}
        page={page}
        total={total}
        pageSize={pageSize}
        hrefFor={auditLogPageHref}
      />
    </div>
  );
}
