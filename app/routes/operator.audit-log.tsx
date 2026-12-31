// /operator/audit-log（#3177 列表，#3178 筛选，Audit Log 10b-10c/11）：
// 运营后台的审计记录列表。两档 Operator 都放行（ADR 0006），但 general
// 运营在服务端排除资金类动作（FINANCE_AUDIT_ACTIONS，#3107「已决定」：
// 排除在存储层做，total 也是排除后的数，分页才不会对不上）；判断只用
// 严格相等（operatorPermission === "finance"，空值 / 脏值按 general，
// ADR 0006）。每页 50 条、按时间倒序（存储口径）。筛选全部走 query 参数
// （GET 表单 + 名字链接），解析在 parseAuditLogFilter 纯函数里；已生效
// 筛选渲染成可清除标签（点 × 去掉该参数、回到第 1 页），翻页保留筛选。
// general 回显丢掉资金类 action：标签、各链接、下拉框都不出现资金类码。
// 名字与 Organization 名称在服务端拼好再下发（ADR 0013：账号姓名只给
// Operator 看），loaderData 只有拼好的展示串，不下发 Date 或整条记录。
import { Link, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.audit-log";

import { requireOperator } from "../auth/session.server";
import {
  AUDIT_ACTIONS,
  FINANCE_AUDIT_ACTIONS,
  type AuditFilter,
  type AuditRecord,
} from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import { getServerRepository } from "../db/repository.server";
import { t, type Lang, type MessageKey } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { fillTemplate } from "../i18n/template";
import {
  parseAuditLogFilter,
  type ActiveAuditLogFilter,
} from "../operator/audit-log-filter";
import { loadUserNames } from "../operator/user-names";
import { labelOrShortId, shortId } from "../operator/short-id";
import { Button } from "../ui/button";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { Field, Input, Select } from "../ui/field";
import { PageHeader } from "../ui/page-header";
import { clampPage, Pager } from "../ui/pager";

/** 每页条数（#3177）：与运营 Job 列表（STR-015）一致。 */
const AUDIT_LOG_PAGE_SIZE = 50;

/** 长文本列的截断上限（#3645 AUD-008 / #3669）：本表 7 列，1440 宽的内容
    区（~1150px）扣掉时间列（日期串 ~176px，格式固定）与各格内边距后，
    每个文本列只能分到 ~128px。截断层默认的 240px 是给列少的表用的——
    实测 1440 下 Scope / Reason 都按 240 算就把表撑出视口 59px（首轮
    e2e 里库里有长组织名主体的记录时超 174px），所以六个文本列统一压到
    128px：最坏数据（长组织名 / 长显示名做主体、长理由）也不会把表撑出
    视口，完整文本都在各自的 title 上悬停可看。 */
const TRUNCATE_CLASS = "max-w-[128px]";

/** loader 下发给组件的行：展示串全部在服务端拼好。 */
type Row = {
  id: string;
  occurredAtLabel: string;
  /** 操作人 user id；系统写入为 null（渲染纯文本、不可点）。 */
  actorUserId: string | null;
  actorLabel: string;
  actionLabel: string;
  /** 数据主体 id；主体为空为 null（渲染纯文本）。 */
  subjectId: string | null;
  subjectLabel: string;
  /** 对象 id；对象为空为 null。完整 id 只进单元格 title，不上屏。 */
  objectId: string | null;
  objectLabel: string;
  scopeLabel: string;
  reasonLabel: string;
};

/** 可清除筛选标签：key 同时标出去掉的是哪个参数。 */
type FilterChip = {
  key: "actor" | "subject" | "action" | "from" | "to";
  label: string;
  removeHref: string;
};

/** 下拉框的一个动作选项：码 + 中英文标签（标签在服务端按语言拼好）。 */
type ActionOption = { value: (typeof AUDIT_ACTIONS)[number]; label: string };

/**
 * 拼 /operator/audit-log 的链接：active 里的参数全部带上，page > 1 才带
 * page（保持链接最短）。override 换掉某个参数的值（名字链接把操作人 /
 * 数据主体换成该行的 id）、传 undefined 去掉它（清除标签）；所有链接都
 * 回到参数页 1（page 由调用方传 1）。
 */
function auditLogHref(
  active: ActiveAuditLogFilter,
  page: number,
  override: Partial<Record<keyof ActiveAuditLogFilter, string | undefined>> = {},
): string {
  const params = new URLSearchParams();
  for (const key of ["actor", "subject", "action", "from", "to"] as const) {
    // override 显式传 undefined 表示「去掉该参数」（清除标签）：不能用
    // ?? 回落——undefined 和「没传」在 ?? 眼里都是空值，会漏掉清除。
    const value = key in override ? override[key] : active[key];
    if (value !== undefined) {
      params.set(key, value);
    }
  }
  if (page > 1) {
    params.set("page", String(page));
  }
  const query = params.toString();
  return query === "" ? "/operator/audit-log" : `/operator/audit-log?${query}`;
}

/** 数据主体的显示串：有名字显示名字；没名字（回落成 id 本身）显缩短
    id（#3306，完整 id 在单元格 title）。user 用账号名口径，organization
    用名称。 */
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
  return labelOrShortId(name, record.subject.id);
}

/**
 * general 回显丢掉资金类 action（解析层不区分身份，权限在这里收口）：
 * 存储仍收到 URL 里的 action（与 excludeActions 交集为空 → 空页），但
 * 标签、各链接、下拉框选中值都不出现资金类码。
 */
function sanitizeActiveForPermission(
  active: ActiveAuditLogFilter,
  isFinance: boolean,
): ActiveAuditLogFilter {
  if (isFinance || active.action === undefined) {
    return active;
  }
  return FINANCE_AUDIT_ACTIONS.includes(active.action)
    ? { ...active, action: undefined }
    : active;
}

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：两档都放行（ADR 0006），资金类的可见性在下面按档做。
  const user = await requireOperator(request);
  const lang = await getLang(request);
  const auditLog = getServerAuditLog();
  // 资金类动作只在服务端排除：general 的请求（含 .data）拿到的 rows 与
  // total 都不含资金类，前端伪造参数改变不了过滤（排除不读 URL）。严格
  // 相等：空值 / 脏值自然按 general（ADR 0006）。
  const isFinance = user.operatorPermission === "finance";
  const parsed = parseAuditLogFilter(new URL(request.url).searchParams);
  // 保留 URL 里的 action 再叠加排除：general 带 ?action=payout.run 时
  // action ∈ excludeActions，存储对 action ∈ excludeActions 返回空页——
  // 列表为空、total 为 0，而不是丢掉筛选看全部。
  const filter: AuditFilter = {
    ...parsed.filter,
    ...(isFinance ? {} : { excludeActions: FINANCE_AUDIT_ACTIONS }),
  };
  const first = await auditLog.list(filter, {
    page: parsed.page,
    pageSize: AUDIT_LOG_PAGE_SIZE,
  });
  // 越界页（?page=999 > 总页数）：按 total 压回最后一页再取一次；页码
  // 以压回后的值为准，链接、高亮才和数据对得上（同 operator.jobs）；两
  // 次查询沿用同一个 filter。
  const page =
    first.rows.length === 0 && first.total > 0
      ? clampPage(parsed.page, first.total, AUDIT_LOG_PAGE_SIZE)
      : parsed.page;
  const current =
    page === parsed.page
      ? first
      : await auditLog.list(filter, { page, pageSize: AUDIT_LOG_PAGE_SIZE });
  const { rows, activeActorName, activeSubjectName } = await auditRows(
    lang,
    current.rows,
    parsed.filter,
  );
  // 下拉框选项：general 不列资金类动作（#3107「已决定」）。
  const actions = isFinance
    ? AUDIT_ACTIONS
    : AUDIT_ACTIONS.filter(
        (action) => !FINANCE_AUDIT_ACTIONS.includes(action),
      );
  const actionOptions: ActionOption[] = actions.map((action) => ({
    value: action,
    label: t(lang, `operator.auditLog.action.${action}` as MessageKey),
  }));
  return {
    lang,
    rows,
    page,
    total: current.total,
    pageSize: AUDIT_LOG_PAGE_SIZE,
    active: sanitizeActiveForPermission(parsed.active, isFinance),
    activeActorName,
    activeSubjectName,
    actionOptions,
  };
}

/**
 * 一页记录 + 筛选 → 展示行与筛选显示名：操作人与数据主体（user）的
 * 名字合并去重后 getUsersByIds 一次查回（#1396 口径），筛选里的操作人 /
 * 数据主体 id 也并进同一次批量查（标签显示名共用，查库次数固定）；
 * Organization 名称逐个 getOrganization（没有批量方法，先例 worker.jobs，
 * 次数受每页 50 条限制）。查询结果只进本次返回值，不做模块级缓存
 * （多实例约定）。
 */
async function auditRows(
  lang: Lang,
  records: readonly AuditRecord[],
  filter: AuditFilter,
): Promise<{
  rows: Row[];
  activeActorName: string | null;
  activeSubjectName: string | null;
}> {
  const repo = getServerRepository();
  const userIds = new Set<string>();
  const orgIds = new Set<string>();
  if (filter.actorUserId !== undefined) {
    userIds.add(filter.actorUserId);
  }
  if (filter.subjectId !== undefined) {
    userIds.add(filter.subjectId);
  }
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
  const activeActorName =
    filter.actorUserId !== undefined ? userName(filter.actorUserId) : null;
  // subject 只按 id 筛、不带类型：user 查不到（loadUserNames 回落为 id
  // 本身）时再按 Organization 查一次取名称；仍查不到就显示 id。次数
  // 固定（最多一次），不随数据量增长。
  let activeSubjectName: string | null = null;
  if (filter.subjectId !== undefined) {
    const name = userName(filter.subjectId);
    if (name !== filter.subjectId) {
      activeSubjectName = name;
    } else {
      const organization = await repo.getOrganization(filter.subjectId);
      activeSubjectName = organization?.name ?? filter.subjectId;
    }
  }
  const rows = records.map((record) => ({
    id: record.id,
    occurredAtLabel: formatDateTime(record.occurredAt, lang),
    actorUserId:
      record.actor.kind === "user" ? record.actor.userId : null,
    actorLabel:
      record.actor.kind === "system"
        ? t(lang, "operator.auditLog.actor.system")
        : labelOrShortId(userName(record.actor.userId), record.actor.userId),
    actionLabel: t(
      lang,
      `operator.auditLog.action.${record.action}` as MessageKey,
    ),
    subjectId: record.subject?.id ?? null,
    subjectLabel: subjectLabelOf(lang, record, userName, orgNames),
    objectId: record.object?.id ?? null,
    objectLabel:
      record.object === null
        ? t(lang, "operator.auditLog.none")
        : `${record.object.type} ${shortId(record.object.id)}`,
    scopeLabel:
      record.scopeOrganizationId === null
        ? t(lang, "operator.auditLog.scope.platform")
        : labelOrShortId(
            orgNames.get(record.scopeOrganizationId) ??
              record.scopeOrganizationId,
            record.scopeOrganizationId,
          ),
    reasonLabel: record.reason ?? t(lang, "operator.auditLog.none"),
  }));
  return { rows, activeActorName, activeSubjectName };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 / 302 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "operator.auditLog.metaTitle") }];
}

export default function OperatorAuditLogPage() {
  const {
    lang,
    rows,
    page,
    total,
    pageSize,
    active,
    activeActorName,
    activeSubjectName,
    actionOptions,
  } = useLoaderData<typeof loader>();

  // 已生效筛选 → 可清除标签（点 × 去掉该参数、回到第 1 页）。显示名由
  // loader 服务端拼好（ADR 0013），这里只拼前缀与清除链接。
  const chips: FilterChip[] = [];
  if (active.actor !== undefined && activeActorName !== null) {
    chips.push({
      key: "actor",
      // 名字回落成 id 本身时显缩短 id（#3306）；清除链接仍带完整 id。
      label: `${t(lang, "operator.auditLog.filter.actorPrefix")}${labelOrShortId(
        activeActorName,
        active.actor,
      )}`,
      removeHref: auditLogHref(active, 1, { actor: undefined }),
    });
  }
  if (active.subject !== undefined && activeSubjectName !== null) {
    chips.push({
      key: "subject",
      label: `${t(lang, "operator.auditLog.filter.subjectPrefix")}${labelOrShortId(
        activeSubjectName,
        active.subject,
      )}`,
      removeHref: auditLogHref(active, 1, { subject: undefined }),
    });
  }
  if (active.action !== undefined) {
    chips.push({
      key: "action",
      label: `${t(lang, "operator.auditLog.filter.actionPrefix")}${t(
        lang,
        `operator.auditLog.action.${active.action}` as MessageKey,
      )}`,
      removeHref: auditLogHref(active, 1, { action: undefined }),
    });
  }
  if (active.from !== undefined) {
    chips.push({
      key: "from",
      label: `${t(lang, "operator.auditLog.filter.fromPrefix")}${active.from}`,
      removeHref: auditLogHref(active, 1, { from: undefined }),
    });
  }
  if (active.to !== undefined) {
    chips.push({
      key: "to",
      label: `${t(lang, "operator.auditLog.filter.toPrefix")}${active.to}`,
      removeHref: auditLogHref(active, 1, { to: undefined }),
    });
  }

  const columns: DataTableColumn<Row>[] = [
    {
      key: "occurredAt",
      // 各列表头与单元格都不折行（窄屏下曾被挤成每字一行；长 id 逐字
      // 折行的 break-all 在 #3306 去掉：id 缩短后不再需要）。
      header: (
        <span className="whitespace-nowrap">
          {t(lang, "operator.auditLog.column.occurredAt")}
        </span>
      ),
      render: (row) => (
        <span className="whitespace-nowrap tabular-nums">{row.occurredAtLabel}</span>
      ),
    },
    {
      key: "actor",
      header: (
        <span className="whitespace-nowrap">
          {t(lang, "operator.auditLog.column.actor")}
        </span>
      ),
      // 名字链到「只看这个操作人」：带上该行 id、保留其他已生效筛选、
      // 回到第 1 页；系统写入没有 id，纯文本不可点。链接的 title 放完整
      // id（#3306：缩短 id 悬停可看全量），系统写入没有。显示名单行截断
      //（#3669，上限见 TRUNCATE_CLASS），完整显示名在截断层的 title 上；
      // 单行由截断层保证（truncate 含 nowrap），单元格不再自带 nowrap。
      truncate: true,
      maxWidthClass: TRUNCATE_CLASS,
      title: (row) => row.actorLabel,
      render: (row) =>
        row.actorUserId === null ? (
          row.actorLabel
        ) : (
          <Link
            to={auditLogHref(active, 1, { actor: row.actorUserId })}
            title={row.actorUserId}
            className="text-primary hover:underline"
          >
            {row.actorLabel}
          </Link>
        ),
    },
    {
      key: "action",
      // 「动作」列单行（#3383）：过长截断，title 显示完整文案；截断由
      // DataTable 的 truncate 选项统一做（#3645），上限见 TRUNCATE_CLASS
      //（#3669：7 列表装不下默认的 240px）。
      header: (
        <span className="whitespace-nowrap">
          {t(lang, "operator.auditLog.column.action")}
        </span>
      ),
      truncate: true,
      maxWidthClass: TRUNCATE_CLASS,
      title: (row) => row.actionLabel,
      render: (row) => row.actionLabel,
    },
    {
      key: "subject",
      header: t(lang, "operator.auditLog.column.subject"),
      // 同操作人：名字链到「只看这个数据主体」；主体为空纯文本。单行
      // 截断（#3669）：主体可以是长组织名（用户内容，长度无上界），不
      // 截住最坏数据就把表撑出视口；链接 title 仍是完整 id（#3306）。
      truncate: true,
      maxWidthClass: TRUNCATE_CLASS,
      title: (row) => row.subjectLabel,
      render: (row) =>
        row.subjectId === null ? (
          row.subjectLabel
        ) : (
          <Link
            to={auditLogHref(active, 1, { subject: row.subjectId })}
            title={row.subjectId}
            className="text-primary hover:underline"
          >
            {row.subjectLabel}
          </Link>
        ),
    },
    {
      key: "object",
      header: t(lang, "operator.auditLog.column.object"),
      // 单行截断（#3669）：type 前缀（organization 最长）+ 缩短 id，最坏
      // ~200px；完整对象 id 仍在 span 自己的 title 上（#3306），截断层
      // 不另加 title。
      truncate: true,
      maxWidthClass: TRUNCATE_CLASS,
      render: (row) => (
        <span className="tabular-nums" title={row.objectId ?? undefined}>
          {row.objectLabel}
        </span>
      ),
    },
    {
      key: "scope",
      // 「范围」列窄（#3234 审核截图）：表头不折行。
      header: (
        <span className="whitespace-nowrap">
          {t(lang, "operator.auditLog.column.scope")}
        </span>
      ),
      // 长文本截断（#3645 AUD-008）：1440 下 Scope / Reason 不把表撑出
      // 横向滚动；完整文本放 title 悬停看。scopeId 不再放 title（原来
      // 悬停看完整组织 id，#3306），组织 id 仍可从操作人 / 主体筛选链
      // 的 URL 与 title 里看到。上限见 TRUNCATE_CLASS（#3669）。
      truncate: true,
      maxWidthClass: TRUNCATE_CLASS,
      title: (row) => row.scopeLabel,
      render: (row) => row.scopeLabel,
    },
    {
      key: "reason",
      header: t(lang, "operator.auditLog.column.reason"),
      // 同范围列：理由是自由文本（最长 500 字），128px 截断 + title 全文
      //（#3669）。
      truncate: true,
      maxWidthClass: TRUNCATE_CLASS,
      title: (row) => row.reasonLabel,
      render: (row) => row.reasonLabel,
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t(lang, "operator.auditLog.title")} />
      {/* 筛选条：GET 表单只筛数据、没有副作用，不需要同源检查。表单里
          没有操作人 / 数据主体输入，已生效时用隐藏字段保留，改动作或
          日期不会把名字筛选冲掉。 */}
      <form
        method="get"
        action="/operator/audit-log"
        aria-label={t(lang, "operator.auditLog.filter.title")}
        className="flex flex-wrap items-end gap-3"
      >
        {active.actor !== undefined && (
          <input type="hidden" name="actor" value={active.actor} />
        )}
        {active.subject !== undefined && (
          <input type="hidden" name="subject" value={active.subject} />
        )}
        <Field label={t(lang, "operator.auditLog.filter.action")}>
          {(control) => (
            <Select
              key={`action-${active.action ?? ""}`}
              name="action"
              defaultValue={active.action ?? ""}
              className="w-56"
              {...control}
            >
              <option value="">
                {t(lang, "operator.auditLog.filter.allActions")}
              </option>
              {actionOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label={t(lang, "operator.auditLog.filter.from")}>
          {(control) => (
            <Input
              key={`from-${active.from ?? ""}`}
              {...control}
              name="from"
              type="date"
              defaultValue={active.from ?? ""}
              className="w-40"
            />
          )}
        </Field>
        <Field label={t(lang, "operator.auditLog.filter.to")}>
          {(control) => (
            <Input
              key={`to-${active.to ?? ""}`}
              {...control}
              name="to"
              type="date"
              defaultValue={active.to ?? ""}
              className="w-40"
            />
          )}
        </Field>
        <Button type="submit">{t(lang, "operator.auditLog.filter.submit")}</Button>
      </form>
      {chips.length > 0 && (
        <ul className="flex flex-wrap items-center gap-2">
          {chips.map((chip) => (
            <li
              key={chip.key}
              className="flex items-center gap-1.5 rounded-control border border-border bg-muted px-2.5 py-1 text-sm"
            >
              <span>{chip.label}</span>
              {/* × 对读屏隐藏，清除动作的语义在链接的 aria-label 里。 */}
              <Link
                to={chip.removeHref}
                aria-label={fillTemplate(
                  t(lang, "operator.auditLog.filter.removeAria"),
                  { label: chip.label },
                )}
                className="text-muted-foreground hover:text-foreground"
              >
                <span aria-hidden="true">×</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <DataTable
        columns={columns}
        rows={rows}
        getRowKey={(row) => row.id}
        empty={
          chips.length > 0
            ? t(lang, "operator.auditLog.emptyFiltered")
            : t(lang, "operator.auditLog.empty")
        }
      />
      <Pager
        lang={lang}
        page={page}
        total={total}
        pageSize={pageSize}
        hrefFor={(nextPage) => auditLogHref(active, nextPage)}
      />
    </div>
  );
}
