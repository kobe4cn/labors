// zh-CN 译名表的唯一代码来源（#1115 用户 2026-12-13 定稿；#3032 用户
// 2026-12-26 确认推翻其中「Organization、Member 保留英文」一条，两者改译
// 「企业」「成员」）：常用术语译成中文、专有词保留英文、状态译名，
// 以及要挡掉的旧译。文档的双语规则
//（design-system/labors/MASTER.md、.sandcastle/PROJECT.md）指向这里，
// 不再指向讨论评论；terms.test.ts 按这张表扫描 zh-CN 字典的全部值，
// 防止英文常用术语或旧译写回文案。GLOSSARY.md 的英文术语仍用于代码与
// 文档本体，这里的英文名只是「待译」的对照。
import type { MessageKey } from "./index";

/**
 * 「译成中文」栏：zh-CN 文案里出现左列英文术语（整词、大小写敏感）即违规。
 * Assignment 在 Operator 侧泛指别人抢到的单时，可按上下文写「接单」「履约」，
 * 不算违规——那两种写法不含英文，扫不出来也不需要扫。
 */
export const ZH_CN_TRANSLATED_TERMS: readonly { en: string; zhCN: string }[] = [
  { en: "Job", zhCN: "工单" },
  { en: "Requester", zhCN: "发单方" },
  { en: "Worker", zhCN: "工人" },
  { en: "Operator", zhCN: "运营" },
  { en: "Grab", zhCN: "抢单" },
  { en: "Assignment", zhCN: "我抢到的工单" },
  { en: "Check-in", zhCN: "到场签到" },
  { en: "Before Photo", zhCN: "开工前照片" },
  { en: "Completion Evidence", zhCN: "完工凭证" },
  { en: "Acceptance", zhCN: "验收" },
  { en: "Accept", zhCN: "确认验收" },
  { en: "Service Fee", zhCN: "平台服务费" },
  { en: "Payout", zhCN: "打款" },
  { en: "Time Window", zhCN: "时间窗口" },
  { en: "Location Mismatch", zhCN: "定位偏离" },
  { en: "Organization", zhCN: "企业" },
  { en: "Member", zhCN: "成员" },
];

/** 「保留英文」栏：专有名词不译，扫描时不检查（列出来仅供查阅）。 */
export const ZH_CN_KEPT_ENGLISH: readonly string[] = [
  "Category",
  "Reliability",
  "Tier",
  "Variation",
  "Credential",
  "Favorite",
  "Priority Window",
  "Recovery",
  "Dispute",
  "Auto-Grab Rule",
];

/** 中文禁用词：旧译一律改回右列写法。 */
export const ZH_CN_FORBIDDEN_CHINESE: readonly { zhCN: string; use: string }[] =
  [
    { zhCN: "档位", use: "Tier" },
    { zhCN: "争议", use: "Dispute" },
    { zhCN: "资质", use: "Credential" },
  ];

/** 状态译名（Assignment / Job 的状态徽章），键是 `common.status.<status>` 的尾段。 */
export const ZH_CN_STATUS_TERMS: readonly { status: string; zhCN: string }[] = [
  { status: "open", zhCN: "可抢" },
  { status: "grabbed", zhCN: "已抢单" },
  { status: "checkedIn", zhCN: "已签到" },
  { status: "evidenceSubmitted", zhCN: "已提交完工凭证" },
  { status: "accepted", zhCN: "已验收" },
  { status: "disputed", zhCN: "Dispute 中" },
  { status: "rejected", zhCN: "被打回" },
];

/**
 * 允许清单：确有必要的例外（品牌名、产品名），按 (key, term) 成对放行，
 * 每条写明理由；同 key 的其他术语照常报。有新例外先补理由再上线。
 */
export const ZH_CN_TERM_ALLOWLIST: readonly {
  key: MessageKey;
  term: string;
  reason: string;
}[] = [
  {
    key: "worker.assignment.status.withdrewPenaltyFree",
    term: "Job",
    reason:
      "#3130 票面指定徽章原文「已免责退出 · Job 已取消」（中英文同款，英文为 Withdrawn without penalty · Job cancelled），保留 Job",
  },
];

/** 正则元字符转义：术语按字面匹配（`-`、空格、括号都不当语法）。 */
function escapeRegExp(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const TRANSLATED_TERM_PATTERNS = ZH_CN_TRANSLATED_TERMS.map((t) => ({
  term: t.en,
  pattern: new RegExp(`(?<![\\w-])${escapeRegExp(t.en)}(?![\\w-])`),
}));

/**
 * 扫描一个字典的全部值，返回命中的 (key, term)，每个 key 每个术语一条。
 * 英文术语用 `(?<![\w-])术语(?![\w-])` 定界：`\w` 只认 ASCII，中文与英文
 * 紧挨着照样命中（「将向Worker支付」）；连字符挡住子串误伤（「Auto-Grab
 * Rule」不报 Grab），Accept 不报进 Acceptance。中文禁用词用 includes 全文
 * 查找。已知限制：大小写敏感加词边界抓不到复数与变形（Jobs、Grabbed、
 * Check-ins），`app/i18n/index.test.ts` 对 `worker.*` 另有不分大小写的
 * 补充扫描。只查传入的值，不读源文件、不查 key 和注释。
 */
export function findTermHits(
  dict: Record<string, string>,
  allowlist: readonly { key: string; term: string }[] = [],
): { key: string; term: string }[] {
  const skipped = new Set(allowlist.map((a) => `${a.key}\n${a.term}`));
  const hits: { key: string; term: string }[] = [];
  for (const [key, value] of Object.entries(dict)) {
    const matched = new Set<string>();
    for (const { term, pattern } of TRANSLATED_TERM_PATTERNS) {
      if (!skipped.has(`${key}\n${term}`) && pattern.test(value)) {
        matched.add(term);
      }
    }
    for (const { zhCN } of ZH_CN_FORBIDDEN_CHINESE) {
      if (!skipped.has(`${key}\n${zhCN}`) && value.includes(zhCN)) {
        matched.add(zhCN);
      }
    }
    for (const term of matched) {
      hits.push({ key, term });
    }
  }
  return hits;
}
