// JobsLocationRow 的渲染测试（#2626）：位置行按元素断言——左边可见的
// 依据（常驻地址或「当前位置」）带省略号截断、sr-only 完整句（testid
// distance-note 恰好一处，e2e 的 toHaveText 比整段 textContent）、小号
// 按钮的可访问名称保留完整文案（aria-label）而可见文字用短文案、触控区
// 不小于 44×44（min-h-11 / min-w-11），en 与 zh-CN 各一遍；挂载前没有
// 按钮；失败提示（#2498）只在 locationFailed 时出现。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { t, type Lang } from "../i18n";
import { JobsLocationRow } from "./jobs-location-row";

const HOME_AREA = { suburb: "Ōtāhuhu", city: "Auckland" };
const noop = () => {};

type RowOverrides = Partial<{
  basis: "home" | "current";
  mounted: boolean;
  locationFailed: boolean;
}>;

function renderRow(lang: Lang, overrides: RowOverrides = {}): string {
  return renderToStaticMarkup(
    <JobsLocationRow
      lang={lang}
      homeArea={HOME_AREA}
      basis={overrides.basis ?? "home"}
      mounted={overrides.mounted ?? false}
      locationFailed={overrides.locationFailed ?? false}
      onUseCurrent={noop}
      onUseHome={noop}
    />,
  );
}

const LANGS = ["en", "zh-CN"] as const satisfies readonly Lang[];

// renderToStaticMarkup 会把文本里的 ' 转义成 &#x27;（en 失败提示带撇号），
// 比对整句前先还原，免得断言耦合转义细节。
const unescapeHtml = (html: string): string =>
  html
    .split("&#x27;")
    .join("'")
    .split("&quot;")
    .join('"')
    .split("&amp;")
    .join("&");

describe("JobsLocationRow：常驻地址口径（home）", () => {
  for (const lang of LANGS) {
    it(`${lang}：左边可见 suburb, city 带截断，sr-only 完整句恰好一处`, () => {
      const html = renderRow(lang);

      // 可见依据：完整句子不再整行显示，只剩地址本身，span 带 truncate。
      expect(html).toContain(
        `<span class="truncate">${HOME_AREA.suburb}, ${HOME_AREA.city}</span>`,
      );
      // sr-only 完整句（distanceNote 带 {area} 填充）：恰好一处，带
      // sr-only 与 testid（可见文字被截断后完整信息只在这里）。
      const note = t(lang, "worker.jobs.distanceNote")
        .split("{area}")
        .join(`${HOME_AREA.suburb}, ${HOME_AREA.city}`);
      expect(
        html.match(/data-testid="distance-note"/g),
      ).toHaveLength(1);
      expect(html).toContain(`class="sr-only" data-testid="distance-note">${note}<`);
    });
  }

  it("左边图标是 MapPin（定位图标），没有 LocateFixed；挂载前没有按钮", () => {
    const html = renderRow("en");

    // MapPin 的外圈 path 特征；LocateFixed 的十字线不出现。
    expect(html).toContain("M20 10c0 4.993");
    expect(html).not.toContain("M2 12h3");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("use-current-location");
  });

  it("zh-CN：可见依据与 sr-only 完整句都按中文文案", () => {
    const html = renderRow("zh-CN");

    expect(html).toContain(
      `<span class="truncate">${HOME_AREA.suburb}, ${HOME_AREA.city}</span>`,
    );
    expect(
      html.match(/距离按你的常驻地址估算：Ōtāhuhu, Auckland/g),
    ).toHaveLength(1);
    // 英文短文案不出现（键名漏译会原样渲染出来，也不能混进中文界面）。
    expect(html).not.toContain("Current location");
  });
});

describe("JobsLocationRow：当前位置口径（current）", () => {
  for (const lang of LANGS) {
    it(`${lang}：左边可见短文案「${t(lang, "worker.jobs.location.current")}」，sr-only 换成当前位置整句`, () => {
      const html = renderRow(lang, { basis: "current" });

      expect(html).toContain(
        `<span class="truncate">${t(lang, "worker.jobs.location.current")}</span>`,
      );
      // 常驻地址不再出现在可见依据里；完整句换成当前位置版本。
      expect(html).not.toContain(
        `<span class="truncate">${HOME_AREA.suburb}</span>`,
      );
      const note = t(lang, "worker.jobs.distanceNote.current");
      expect(html).toContain(`data-testid="distance-note">${note}<`);
      expect(
        html.match(/data-testid="distance-note"/g),
      ).toHaveLength(1);
    });
  }

  it("左边图标换成 LocateFixed，挂载前没有按钮", () => {
    const html = renderRow("en", { basis: "current" });

    expect(html).toContain("M2 12h3");
    expect(html).not.toContain("<button");
  });
});

describe("JobsLocationRow：小号按钮（mounted）", () => {
  it("home 口径：use-current-location 按钮，可访问名称保留完整文案，可见文字是短文案，触控区 ≥44×44", () => {
    const html = renderRow("en", { mounted: true });

    expect(html.match(/data-testid="use-current-location"/g)).toHaveLength(1);
    // 可访问名称（读屏读到的）是完整文案；可见文字是短文案（svg 之后的
    // span），两者不同要分开断言。
    expect(html).toContain(
      `aria-label="${t("en", "worker.jobs.useCurrentLocation")}"`,
    );
    expect(html).toContain(
      `<span>${t("en", "worker.jobs.location.useCurrentShort")}</span></button>`,
    );
    // 小号按钮自拼的类：44×44 下限 + 不被地址挤变形。
    expect(html).toContain("min-h-11 min-w-11");
    expect(html).toContain("shrink-0");
    // 按钮图标是 LocateFixed；左边仍是 MapPin，各恰好一处。
    expect(html.match(/M2 12h3/g)).toHaveLength(1);
    expect(html.match(/M20 10c0 4\.993/g)).toHaveLength(1);
    // home 口径下不出现改回按钮。
    expect(html).not.toContain("use-home-location");
  });

  it("zh-CN：可见短文案「当前位置」，可访问名称保留「使用当前位置」", () => {
    const html = renderRow("zh-CN", { mounted: true });

    expect(html).toContain(
      `aria-label="${t("zh-CN", "worker.jobs.useCurrentLocation")}"`,
    );
    expect(html).toContain("<span>当前位置</span></button>");
    // 完整文案只作为 aria-label 出现，不做可见文字。
    expect(html).not.toContain("<span>使用当前位置</span>");
  });

  it("current 口径：换成 use-home-location 按钮，图标 MapPin，其余同上", () => {
    const html = renderRow("en", { basis: "current", mounted: true });

    expect(html.match(/data-testid="use-home-location"/g)).toHaveLength(1);
    expect(html).toContain(
      `aria-label="${t("en", "worker.jobs.useHomeLocation")}"`,
    );
    expect(html).toContain(
      `<span>${t("en", "worker.jobs.location.useHomeShort")}</span></button>`,
    );
    // 按钮图标换回 MapPin（常驻地址）一处；LocateFixed 只剩左边一处。
    expect(html.match(/M20 10c0 4\.993/g)).toHaveLength(1);
    expect(html.match(/M2 12h3/g)).toHaveLength(1);
    expect(html.match(/use-current-location/g) ?? []).toHaveLength(0);
  });

  it("zh-CN：改回按钮可见短文案「改回常驻地址」，可访问名称相同（本就一致）", () => {
    const html = renderRow("zh-CN", { basis: "current", mounted: true });

    expect(html).toContain(
      `aria-label="${t("zh-CN", "worker.jobs.useHomeLocation")}"`,
    );
    expect(html).toContain("<span>改回常驻地址</span></button>");
  });
});

describe("JobsLocationRow：定位失败提示（#2498）", () => {
  it("locationFailed：info Alert 恰好一处，文案是完整固定句", () => {
    const html = renderRow("en", { mounted: true, locationFailed: true });

    expect(html.match(/data-testid="location-failed"/g)).toHaveLength(1);
    expect(unescapeHtml(html)).toContain(
      t("en", "worker.jobs.currentLocationFailed"),
    );
  });

  it("zh-CN：文案按中文", () => {
    const html = renderRow("zh-CN", { locationFailed: true });

    expect(html.match(/data-testid="location-failed"/g)).toHaveLength(1);
    expect(unescapeHtml(html)).toContain(
      t("zh-CN", "worker.jobs.currentLocationFailed"),
    );
  });

  it("默认（没失败）：不渲染提示，en 与 zh-CN 一样", () => {
    expect(renderRow("en")).not.toContain("location-failed");
    expect(renderRow("zh-CN")).not.toContain("location-failed");
  });
});
