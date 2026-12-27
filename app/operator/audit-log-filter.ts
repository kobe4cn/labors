// 审计记录页的筛选参数解析（#3178，Audit Log 10c/11）：GET 表单与名字
// 链接带进来的 query 参数全部不可信，解析成存储的 AuditFilter + 页码 +
// 已生效筛选（active，供标签显示与拼翻页 / 名字 / 清除链接）。纯函数：
// 非法值一律回落「不筛选」或第 1 页，不抛错——路由不会因此 500。时间按
// 新西兰日界换算（nzLocalToUtc），区间 [from, to) 使 to 当天包含；from
// 晚于 to 时原样传给存储，自然为空结果。模块级不存任何状态（Web 多实例
// 约定）。资金类动作的权限收口不在解析层：码在清单里就采用，general 的
// 排除由路由叠加 excludeActions（并丢掉回显）。
import {
  AUDIT_ACTIONS,
  type AuditAction,
  type AuditFilter,
} from "../core/audit-log";
import { isPlausibleId, isPlausibleUserId } from "../core/ids";
import { isValidDayKey } from "../core/ports/messaging";
import { addDays } from "../core/warranty";
import { nzLocalToUtc } from "../i18n/nz-time";
import { parsePage } from "../ui/pager";

// AUDIT_ACTION_SET 在 core/audit-log 里是私有的：不为解析层扩大导出面，
// 这里对着已导出的码清单自建同一份集合做类型守卫。
const ACTION_SET: ReadonlySet<string> = new Set(AUDIT_ACTIONS);

/** 已生效的筛选：解析后采用的原始参数值，供标签显示与拼各类链接。 */
export type ActiveAuditLogFilter = {
  actor?: string;
  subject?: string;
  action?: AuditAction;
  from?: string;
  to?: string;
};

export type ParsedAuditLogFilter = {
  /** 传给存储的筛选；与 active 一一对应（非法值两边都不出现）。 */
  filter: AuditFilter;
  /** 页码，[1, 10000]；非法值回落第 1 页，数据量上的越界由路由 clampPage 压回。 */
  page: number;
  active: ActiveAuditLogFilter;
};

export function parseAuditLogFilter(
  params: URLSearchParams,
): ParsedAuditLogFilter {
  const filter: AuditFilter = {};
  const active: ActiveAuditLogFilter = {};

  const actor = params.get("actor");
  if (isPlausibleUserId(actor)) {
    filter.actorUserId = actor;
    active.actor = actor;
  }

  // subject 只按 id 筛、不区分 user / organization：org 的 uuid 也落在
  // isPlausibleId 的字符集里。
  const subject = params.get("subject");
  if (isPlausibleId(subject)) {
    filter.subjectId = subject;
    active.subject = subject;
  }

  // 清单外的码（大小写、分隔符、空白等变形）一律忽略。
  const action = params.get("action");
  if (action !== null && ACTION_SET.has(action)) {
    filter.action = action as AuditAction;
    active.action = action as AuditAction;
  }

  // 日界按新西兰本地时间：from 含当天 00:00，to 取次日 00:00（不含），
  // to 当天因此包含。不存在的日期（02-30 等）isValidDayKey 拒掉。
  const from = params.get("from");
  if (isValidDayKey(from)) {
    const fromUtc = nzLocalToUtc(from, "00:00");
    if (fromUtc !== null) {
      filter.from = fromUtc;
      active.from = from;
    }
  }
  const to = params.get("to");
  if (isValidDayKey(to)) {
    const toUtc = nzLocalToUtc(addDays(to, 1), "00:00");
    if (toUtc !== null) {
      filter.to = toUtc;
      active.to = to;
    }
  }

  return { filter, page: parsePage(params.get("page")), active };
}
