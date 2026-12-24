// Category 大类归类表与地图标注 HTML 的单测（#2724，父票 #2633）：15 个
// 预置 Category 都有归属、未知 / null 回落中性灰默认样式、单类 / 多类
// 标注的 HTML 与 aria-label（en、zh-CN）、触控区不小于 44×44。写法照
// job-map.test.ts 的 describe("clusterHeading")：aria-label 比对完整
// 固定文案；单类 1 单断言没有角标元素（先断言图标元素存在）。
import { describe, expect, it } from "vitest";

import { PRESET_CATEGORIES } from "../core/category";
import { t } from "../i18n";
import {
  CATEGORY_GROUPS,
  MARKER_SIZE_PX,
  UNKNOWN_COLOR,
  categoryGroupOf,
  escapeHtml,
  groupStyle,
  markerHtml,
  type MarkerRow,
} from "./category-group";

/** 造标注行：区域字段照组内第一行参与 aria-label 的 {area}。 */
function row(categoryId: string | null, suburb = "Penrose"): MarkerRow {
  return { categoryId, addressSuburb: suburb, addressCity: "Auckland" };
}

function htmlEn(rows: readonly MarkerRow[]) {
  return markerHtml(rows, (key) => t("en", key));
}

function htmlZh(rows: readonly MarkerRow[]) {
  return markerHtml(rows, (key) => t("zh-CN", key));
}

describe("CATEGORY_GROUPS", () => {
  it("5 个大类，键、配色、成员与父票表格逐项一致（成员顺序也一致）", () => {
    expect(CATEGORY_GROUPS.map((g) => g.key)).toEqual([
      "movingDelivery",
      "cleaning",
      "outdoor",
      "repairInstall",
      "licensedTrades",
    ]);
    expect(CATEGORY_GROUPS.map((g) => g.color)).toEqual([
      "#2563eb",
      "#0891b2",
      "#16a34a",
      "#ea580c",
      "#9333ea",
    ]);
    expect(CATEGORY_GROUPS.map((g) => [...g.categoryIds])).toEqual([
      ["delivery", "moving", "rubbish-removal"],
      [
        "house-cleaning",
        "end-of-tenancy-cleaning",
        "carpet-cleaning",
        "exterior-washing",
      ],
      ["gardening"],
      ["general-repair", "assembly-install", "painting"],
      ["plumbing", "electrical", "gasfitting", "locksmith"],
    ]);
  });

  it("遍历 PRESET_CATEGORIES：15 个 Category 都有归属，归类表成员恰好是这 15 个且不重复", () => {
    expect(PRESET_CATEGORIES).toHaveLength(15);
    for (const category of PRESET_CATEGORIES) {
      expect(categoryGroupOf(category.id), category.id).not.toBe("unknown");
    }
    const members = CATEGORY_GROUPS.flatMap((g) => g.categoryIds);
    expect(new Set(members).size).toBe(members.length);
    expect([...members].sort()).toEqual(
      PRESET_CATEGORIES.map((c) => c.id).sort(),
    );
  });
});

describe("categoryGroupOf", () => {
  it("null 与未知 Category id 回落 unknown", () => {
    expect(categoryGroupOf(null)).toBe("unknown");
    expect(categoryGroupOf("no-such-category")).toBe("unknown");
    expect(categoryGroupOf("")).toBe("unknown");
  });

  it("15 个预置 Category 各自归进表里的大类", () => {
    expect(categoryGroupOf("delivery")).toBe("movingDelivery");
    expect(categoryGroupOf("rubbish-removal")).toBe("movingDelivery");
    expect(categoryGroupOf("end-of-tenancy-cleaning")).toBe("cleaning");
    expect(categoryGroupOf("gardening")).toBe("outdoor");
    expect(categoryGroupOf("general-repair")).toBe("repairInstall");
    expect(categoryGroupOf("locksmith")).toBe("licensedTrades");
    expect(categoryGroupOf("gasfitting")).toBe("licensedTrades");
  });
});

// #2725：图例与弹出卡片图标的取色取图统一走 groupStyle——标注、图例、
// 卡片三处同一套颜色图标，改这里三处一起变。
describe("groupStyle", () => {
  it("5 个大类的颜色与图标和归类表逐项一致", () => {
    for (const group of CATEGORY_GROUPS) {
      expect(groupStyle(group.key), group.key).toEqual({
        color: group.color,
        icon: group.icon,
      });
    }
  });

  it("unknown 回落中性灰 UNKNOWN_COLOR + 中性圆点图标", () => {
    const style = groupStyle("unknown");
    expect(style.color).toBe(UNKNOWN_COLOR);
    expect(style.icon).toContain("<svg");
    expect(style.icon).toContain("<circle");
    // 中性圆点用 fill 而不是 stroke（形状区别，不只靠颜色）。
    expect(style.icon).toContain('fill="currentColor"');
  });
});

describe("markerHtml：单类标注", () => {
  const repair = PRESET_CATEGORIES.find((c) => c.id === "general-repair")!.id;

  it("en：1 单用单数 job，图标在、角标不在", () => {
    const marker = htmlEn([row(repair)]);
    expect(marker.group).toBe("repairInstall");
    expect(marker.ariaLabel).toBe(
      "1 job in Penrose, Auckland: Repair & install",
    );
    // 先断言图标元素存在，再断言没有角标（#1101：否定断言前先确认目标）。
    expect(marker.html).toContain('class="jm-pin');
    expect(marker.html).toContain('style="background:#ea580c"');
    expect(marker.html).not.toContain('class="jm-badge');
    expect(marker.html).not.toContain(">1<");
  });

  it("en：2 单有数量角标，aria-label 用复数 jobs", () => {
    const marker = htmlEn([row(repair), row(repair)]);
    expect(marker.group).toBe("repairInstall");
    expect(marker.ariaLabel).toBe(
      "2 jobs in Penrose, Auckland: Repair & install",
    );
    expect(marker.html).toContain('class="jm-pin');
    expect(marker.html).toContain('class="jm-badge');
    expect(marker.html).toContain(">2</span>");
  });

  it("zh-CN：区域在前、全角冒号接大类名，角标数量一致", () => {
    const marker = htmlZh([row(repair), row(repair)]);
    expect(marker.ariaLabel).toBe("Penrose, Auckland 有 2 张单：维修安装");
    expect(marker.html).toContain(">2</span>");
  });

  it("同一大类的不同 Category（delivery + moving）仍算单类", () => {
    const marker = htmlEn([row("delivery"), row("moving")]);
    expect(marker.group).toBe("movingDelivery");
    expect(marker.ariaLabel).toBe(
      "2 jobs in Penrose, Auckland: Moving & delivery",
    );
    expect(marker.html).not.toContain('class="jm-dot');
  });
});

describe("markerHtml：多类标注", () => {
  it("en：白底总数 + 每个大类一个小色点，大类名按归类表顺序连接", () => {
    // 行序故意打乱（gardening 在前）：输出顺序必须照归类表。
    const rows = [row("gardening"), row("delivery"), row("house-cleaning")];
    const marker = htmlEn(rows);
    expect(marker.group).toBe("mixed");
    expect(marker.ariaLabel).toBe(
      "3 jobs in Penrose, Auckland: Moving & delivery, Cleaning, Outdoor",
    );
    expect(marker.html).toContain('data-category-group="mixed"');
    expect(marker.html).toContain('class="jm-count');
    expect(marker.html).toContain(">3</span>");
    const dotColors = [...marker.html.matchAll(/jm-dot[^]*?background:(#[0-9a-f]+)/g)].map(
      (match) => match[1],
    );
    expect(dotColors).toEqual(["#2563eb", "#0891b2", "#16a34a"]);
  });

  it("zh-CN：大类名用顿号连接；混入未知 Category 时灰色点排在最后、名字是「其他」", () => {
    const rows = [row(null), row("delivery"), row("plumbing")];
    const marker = htmlZh(rows);
    expect(marker.group).toBe("mixed");
    expect(marker.ariaLabel).toBe(
      "Penrose, Auckland 有 3 张单：运输搬运、持证工种、其他",
    );
    const dotColors = [...marker.html.matchAll(/jm-dot[^]*?background:(#[0-9a-f]+)/g)].map(
      (match) => match[1],
    );
    expect(dotColors).toEqual(["#2563eb", "#9333ea", UNKNOWN_COLOR]);
  });

  it("5 个大类 + 1 个 null Category：恰好 6 个色点，不用负外边距叠放（色点互不遮挡）", () => {
    const rows = [
      ...CATEGORY_GROUPS.map((group) => row(group.categoryIds[0])),
      row(null),
    ];
    const marker = htmlEn(rows);
    expect(marker.group).toBe("mixed");
    expect([...marker.html.matchAll(/class="jm-dot/g)]).toHaveLength(6);
    expect(marker.html).not.toContain("-ml-");
  });
});

describe("markerHtml：未知 / null Category", () => {
  it("全未知：中性灰 + 中性圆点图标，aria-label 大类名是 Other / 其他", () => {
    const en = htmlEn([row(null)]);
    expect(en.group).toBe("unknown");
    expect(en.ariaLabel).toBe("1 job in Penrose, Auckland: Other");
    expect(en.html).toContain(`style="background:${UNKNOWN_COLOR}"`);
    expect(en.html).toContain('data-category-group="unknown"');
    const zh = htmlZh([row(null), row("no-such-category")]);
    expect(zh.ariaLabel).toBe("Penrose, Auckland 有 2 张单：其他");
    expect(zh.html).toContain('class="jm-badge');
  });
});

describe("markerHtml：转义与触控区", () => {
  it("区域名（用户内容）进 HTML 前转义，ariaLabel 字段保留原文", () => {
    const rows = [
      row("gardening", 'Parnell"><script>alert(1)</script>'),
    ];
    const marker = htmlEn(rows);
    expect(marker.ariaLabel).toBe(
      '1 job in Parnell"><script>alert(1)</script>, Auckland: Outdoor',
    );
    expect(marker.html).not.toContain("<script>");
    expect(marker.html).toContain(escapeHtml("Parnell\"><script>"));
  });

  it("标注触控区（divIcon 的 iconSize 边长）不小于 44px", () => {
    expect(MARKER_SIZE_PX).toBeGreaterThanOrEqual(44);
  });
});
