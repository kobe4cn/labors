// 抢单页地图标注的 Category 大类（#2724，父票 #2633，GLOSSARY 的
// Category Group）：15 个预置 Category 归成 5 个大类，suburb 标注按
// 大类着色、加图标，没归类的 Category（以后新增的）回落中性灰默认
// 样式，页面不报错。整份模块是纯函数、输出 HTML 字符串（L.divIcon
// 吃 HTML，不能用 JSX、不用图标库），只能被地图视图（job-map-view.tsx，
// lazy chunk）引用——内联 SVG 不能进列表首屏 bundle（守卫见
// app/worker/job-map-bundle.test.ts）。归类表与配色是父票表格用户拍板
// 的结果；大类只用于地图展示，不参与任何业务规则。
import type { MessageKey } from "../i18n";
import { areaText } from "./job-map";

export type GroupKey =
  | "movingDelivery"
  | "cleaning"
  | "outdoor"
  | "repairInstall"
  | "licensedTrades";

export interface CategoryGroup {
  readonly key: GroupKey;
  /** 大类主题色：父票表格用户拍板的 hex，只用于地图标注与图例着色。 */
  readonly color: string;
  /** 内联 SVG 图标：stroke 走 currentColor，随容器着色。 */
  readonly icon: string;
  /** 大类名的 i18n 键（worker.jobs.map.group.<key>，en / zh 两个字典）。 */
  readonly nameKey: MessageKey;
  /** 归进本大类的 Category id（预置 Category 见 app/core/category.ts）。 */
  readonly categoryIds: readonly string[];
}

/** 内联 SVG 的公共属性：20px 下描边 2.5 才看得清，颜色跟容器走。 */
const SVG_OPEN =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">';

function svg(paths: string): string {
  return `${SVG_OPEN}${paths}</svg>`;
}

/**
 * 未知 Category 的中性灰（父票只说「中性灰色」，取设计 token
 * muted-foreground 的同值，与页面文字的次要色一致）。
 */
export const UNKNOWN_COLOR = "#475569";

/** 未知 Category 的中性圆点图标（颜色不是唯一区分手段，形状也不同）。 */
const NEUTRAL_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="12" r="6"/></svg>';

/**
 * 归类表（唯一一份，父票 #2633 的表格原样）：单测锁住 15 个预置
 * Category 都有归属、配色与父票一致。
 */
export const CATEGORY_GROUPS: readonly CategoryGroup[] = [
  {
    key: "movingDelivery",
    color: "#2563eb",
    icon: svg(
      '<path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2"/><path d="M15 18H9"/><path d="M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14"/><circle cx="17" cy="18" r="2"/><circle cx="7" cy="18" r="2"/>',
    ),
    nameKey: "worker.jobs.map.group.movingDelivery",
    categoryIds: ["delivery", "moving", "rubbish-removal"],
  },
  {
    key: "cleaning",
    color: "#0891b2",
    icon: svg(
      '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/><path d="M4 17v2"/><path d="M5 18H3"/>',
    ),
    nameKey: "worker.jobs.map.group.cleaning",
    categoryIds: [
      "house-cleaning",
      "end-of-tenancy-cleaning",
      "carpet-cleaning",
      "exterior-washing",
    ],
  },
  {
    key: "outdoor",
    color: "#16a34a",
    icon: svg(
      '<path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z"/><path d="M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12"/>',
    ),
    nameKey: "worker.jobs.map.group.outdoor",
    categoryIds: ["gardening"],
  },
  {
    key: "repairInstall",
    color: "#ea580c",
    icon: svg(
      '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
    ),
    nameKey: "worker.jobs.map.group.repairInstall",
    categoryIds: ["general-repair", "assembly-install", "painting"],
  },
  {
    key: "licensedTrades",
    color: "#9333ea",
    icon: svg(
      '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
    ),
    nameKey: "worker.jobs.map.group.licensedTrades",
    categoryIds: ["plumbing", "electrical", "gasfitting", "locksmith"],
  },
];

const GROUP_BY_KEY = new Map<CategoryGroup["key"], CategoryGroup>(
  CATEGORY_GROUPS.map((group) => [group.key, group]),
);

const GROUP_BY_CATEGORY = new Map<string, CategoryGroup>(
  CATEGORY_GROUPS.flatMap((group) =>
    group.categoryIds.map((id) => [id, group] as const),
  ),
);

/** 标注只用到行的这几个字段（OpenJobRow 的子集）。 */
export interface MarkerRow {
  categoryId: string | null;
  addressSuburb: string | null;
  addressCity: string | null;
}

/**
 * Category 归属的大类；null（legacy 单没有 Category 快照）与归类表里
 * 没有的 id（以后新增的 Category）一律 unknown，页面不报错。
 */
export function categoryGroupOf(categoryId: string | null): GroupKey | "unknown" {
  if (categoryId === null) {
    return "unknown";
  }
  return GROUP_BY_CATEGORY.get(categoryId)?.key ?? "unknown";
}

/**
 * 大类的颜色与图标（#2725）：标注、图例、弹出卡片图标三处取色取图的
 * 唯一入口，保证同一套样式；unknown（含 null Category 与归类表外的
 * id）回落中性灰 + 中性圆点。
 */
export function groupStyle(key: GroupKey | "unknown"): {
  color: string;
  icon: string;
} {
  const def = key === "unknown" ? undefined : GROUP_BY_KEY.get(key);
  return def === undefined
    ? { color: UNKNOWN_COLOR, icon: NEUTRAL_ICON }
    : { color: def.color, icon: def.icon };
}

/**
 * 标注的边长（L.divIcon 的 iconSize，px）：触控区不小于 44×44 CSS px
 *（#2724 验收；40px 的旧徽章太小）。iconAnchor 取半边长，中心对准
 * pickupCenter。
 */
export const MARKER_SIZE_PX = 44;

/** 属性值进 HTML 字符串前转义（区域名来自 Job 地址，不能信任）。 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 标注归属：一个 key（含 unknown 的单类）或 mixed（多个大类混在一点）。 */
export type MarkerGroup = GroupKey | "mixed" | "unknown";

/** 点里出现的大类，按归类表顺序排，unknown（若有）排最后。 */
function presentGroups(rows: readonly MarkerRow[]): Array<GroupKey | "unknown"> {
  const seen = new Set(rows.map((row) => categoryGroupOf(row.categoryId)));
  const present: Array<GroupKey | "unknown"> = [];
  for (const group of CATEGORY_GROUPS) {
    if (seen.has(group.key)) {
      present.push(group.key);
    }
  }
  if (seen.has("unknown")) {
    present.push("unknown");
  }
  return present;
}

function groupNameKey(key: GroupKey | "unknown"): MessageKey {
  return key === "unknown"
    ? "worker.jobs.map.group.other"
    : GROUP_BY_KEY.get(key)!.nameKey;
}

/**
 * 标注的可读文案（父票「标注规则」拍板的模板）：{count} jobs in {area}:
 * {groups}（en 单数 1 job；中文「{area} 有 {count} 张单：{groups}」），
 * 多个大类按归类表顺序、用各语言的连接符连起来。
 */
function markerAriaLabel(
  rows: readonly MarkerRow[],
  present: Array<GroupKey | "unknown">,
  t: (key: MessageKey) => string,
): string {
  const count = rows.length;
  const names = present.map(groupNameKey).map((key) => t(key)).join(
    t("worker.jobs.map.groupSeparator"),
  );
  const key =
    count === 1
      ? "worker.jobs.map.markerLabelOne"
      : "worker.jobs.map.markerLabel";
  return t(key)
    .split("{count}")
    .join(String(count))
    .split("{area}")
    .join(areaText(rows))
    .split("{groups}")
    .join(names);
}

// 标注里带 jm- 前缀的类名是 e2e 与单测的定位钩子（jm-pin 图标、
// jm-badge 数量角标、jm-count 多类总数、jm-dot 大类色点）。尺寸类
// Tailwind 类都收在 44×44 的根元素里（MARKER_SIZE_PX）。

/** 单类的图钉：大类色圆底 + 白色图标（色盲不止靠颜色，图标形状不同）。 */
function pinInner(key: GroupKey | "unknown"): string {
  const { color, icon } = groupStyle(key);
  return `<span class="jm-pin absolute left-0.5 top-0.5 flex h-10 w-10 items-center justify-center rounded-full text-on-primary" style="background:${color}"><span class="h-5 w-5 [&_svg]:h-full [&_svg]:w-full">${icon}</span></span>`;
}

/** 单类整份内容：图钉 + 多于 1 单时的数量角标（1 单不显示数字）。 */
function singleInner(key: GroupKey | "unknown", count: number): string {
  const badge = count > 1 ? badgeHtml(count, groupStyle(key).color) : "";
  return pinInner(key) + badge;
}

/** 单类多于 1 单的数量角标：右上角白底小圆，描边跟大类色。 */
function badgeHtml(count: number, color: string): string {
  return `<span class="jm-badge absolute right-0 top-0 flex h-[18px] w-[18px] items-center justify-center rounded-full border-2 bg-card text-[11px] font-semibold leading-none tabular-nums text-foreground" style="border-color:${color}">${count}</span>`;
}

/** 多类的图钉：白底圆点显示总单数，下方挂每个大类一个小色点。 */
function mixedInner(count: number, present: Array<GroupKey | "unknown">): string {
  const dots = present
    .map((key) => {
      // 色点并排不叠放（父容器 gap-px），颜色是这里唯一的区分手段，不能
      // 互相遮挡；6px 宽，全 5 类 + unknown 共 6×6+5=41px，放得进 44px。
      return `<span class="jm-dot h-1.5 w-1.5 rounded-full ring-1 ring-card" style="background:${groupStyle(key).color}"></span>`;
    })
    .join("");
  return `<span class="jm-count absolute left-0.5 top-0.5 flex h-9 w-9 items-center justify-center rounded-full border border-border bg-card text-sm font-semibold tabular-nums text-foreground">${count}</span><span class="absolute inset-x-0 bottom-0 flex h-2.5 items-center justify-center gap-px">${dots}</span>`;
}

/** 标注根元素：role="img" + aria-label + data-category-group（e2e 用）。 */
function rootHtml(
  group: MarkerGroup,
  ariaLabel: string,
  inner: string,
): string {
  return `<div class="relative h-11 w-11" role="img" aria-label="${escapeHtml(ariaLabel)}" data-category-group="${group}">${inner}</div>`;
}

/**
 * 一个 suburb 点的标注 HTML（#2724）：单类用该大类颜色和图标（多于
 * 1 单右上角加数量角标），多类白底显示总数、下挂每类一个小色点；根
 * 元素带 role="img"、aria-label 与 data-category-group（单类是大类键
 * 或 unknown、多类 mixed，给 e2e 定位用）。区域名等用户内容一律
 * escapeHtml 后才进 HTML。ariaLabelOverride 覆盖默认读屏文案（#2737：
 * 合并聚合点复用这里的视觉、文案换成 mergedClusterHeading 的成员列表
 * 版），不传时照旧按本点行数与大类拼。
 */
export function markerHtml(
  rows: readonly MarkerRow[],
  t: (key: MessageKey) => string,
  ariaLabelOverride?: string,
): { html: string; ariaLabel: string; group: MarkerGroup } {
  const present = presentGroups(rows);
  const ariaLabel = ariaLabelOverride ?? markerAriaLabel(rows, present, t);
  if (present.length > 1) {
    return {
      html: rootHtml("mixed", ariaLabel, mixedInner(rows.length, present)),
      ariaLabel,
      group: "mixed",
    };
  }
  // 空组进不到这里（groupBySuburb 不产空组），兜底按 unknown 画。
  const key = present[0] ?? "unknown";
  return {
    html: rootHtml(key, ariaLabel, singleInner(key, rows.length)),
    ariaLabel,
    group: key,
  };
}
