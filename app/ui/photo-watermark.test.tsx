// PhotoWatermark 渲染测试（issue 167，#40 决定 2-A）：有定位时叠加采集时间与
// 4 位小数坐标（补零），无定位时由 showNoLocation 决定显示「未提供定位」
//（#49 决定 4：只给 Requester / Operator 看）还是完全不渲染文字层；
// 照片 src 原样不变，文字是叠在图片上的独立元素；定位与水印文字都不进
// console。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { GeoFix } from "../core/ports";
import { PhotoWatermark, watermarkText } from "./photo-watermark";

// 2026-12-09T08:30Z → 奥克兰 2026-12-09 21:30（NZDT，UTC+13）。
const CAPTURED_AT = new Date("2026-12-09T08:30:00.000Z");

// -36.85 故意不满 4 位小数：展示要补零成 -36.8500（存储已由
// normalizeGeoFix 舍位，展示仍用 toFixed(4)）。
const FIX: GeoFix = {
  lat: -36.85,
  lng: 174.7633,
  accuracyM: 12,
  capturedAt: CAPTURED_AT,
};

const SRC = "/photos/after-photo-ref";
const COORDS = "-36.8500, 174.7633 ±12 m";

describe("watermarkText", () => {
  it("有定位（en）：采集时间 · 4 位小数纬度, 经度 ±精度 m", () => {
    expect(watermarkText(FIX, "en")).toBe(`9 Dec 2026, 9:30 pm · ${COORDS}`);
  });

  it("有定位（zh-CN）：中文日期、24 小时制补零", () => {
    expect(watermarkText(FIX, "zh-CN")).toBe(
      `2026年12月9日 21:30 · ${COORDS}`,
    );
  });

  it("有定位（zh-TW）：与 zh-CN 同规则（中文日期、24 小时制补零）", () => {
    expect(watermarkText(FIX, "zh-TW")).toBe(
      `2026年12月9日 21:30 · ${COORDS}`,
    );
  });

  it("没有定位：各语言用字典里的「未提供定位」", () => {
    expect(watermarkText(undefined, "en")).toBe("Location not provided");
    expect(watermarkText(undefined, "zh-CN")).toBe("未提供定位");
    expect(watermarkText(undefined, "zh-TW")).toBe("未提供定位");
  });
});

describe("PhotoWatermark", () => {
  it("照片 src 原样不变；水印文字在 img 之外的独立元素里叠加（relative 容器 + absolute 文字层）", () => {
    const html = renderToStaticMarkup(
      <PhotoWatermark
        src={SRC}
        alt="After photo"
        location={FIX}
        lang="en"
        showNoLocation
      />,
    );

    expect(html).toContain(`src="${SRC}"`);
    // 文字层是紧跟 img 的独立元素（不在 img 标签内），文字完整落在里面。
    const imgEnd = html.indexOf(">", html.indexOf("<img"));
    expect(imgEnd).toBeGreaterThan(-1);
    const afterImg = html.slice(imgEnd + 1);
    expect(afterImg.startsWith("<p"), afterImg).toBe(true);
    expect(afterImg).toContain(`9 Dec 2026, 9:30 pm · ${COORDS}`);
    expect(html).toContain("relative");
    expect(html).toContain("absolute");
  });

  it("没有定位且 showNoLocation=true：显示「未提供定位」，不出现坐标", () => {
    const html = renderToStaticMarkup(
      <PhotoWatermark
        src={SRC}
        alt="After photo"
        location={undefined}
        lang="zh-CN"
        showNoLocation
      />,
    );

    expect(html).toContain(`src="${SRC}"`);
    expect(html).toContain("未提供定位");
    expect(html).not.toContain("-36.8500");
    expect(html).not.toContain("174.7633");
  });

  it("没有定位且 showNoLocation=false：完全不渲染水印文字层（Worker 页面，#40 决定 2-A）", () => {
    const html = renderToStaticMarkup(
      <PhotoWatermark
        src={SRC}
        alt="Before photo"
        location={undefined}
        lang="zh-CN"
        showNoLocation={false}
      />,
    );

    expect(html).toContain(`src="${SRC}"`);
    // 文字层整个不渲染：img 之后没有任何元素，也不出现「未提供定位」。
    expect(html).not.toContain("<p");
    expect(html).not.toContain("未提供定位");
    expect(html).not.toContain("absolute");
  });

  it("有定位时 showNoLocation=false 也照常显示时间与坐标", () => {
    const html = renderToStaticMarkup(
      <PhotoWatermark
        src={SRC}
        alt="After photo"
        location={FIX}
        lang="en"
        showNoLocation={false}
      />,
    );

    expect(html).toContain(`9 Dec 2026, 9:30 pm · ${COORDS}`);
  });
});

describe("水印不写进 console", () => {
  it("渲染有 / 无定位都不向 console.log/error/warn 输出坐标或水印文字（issue 167 AC3）", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      renderToStaticMarkup(
        <PhotoWatermark
          src={SRC}
          alt="After photo"
          location={FIX}
          lang="en"
          showNoLocation
        />,
      );
      renderToStaticMarkup(
        <PhotoWatermark
          src={SRC}
          alt="After photo"
          location={undefined}
          lang="zh-CN"
          showNoLocation={false}
        />,
      );

      for (const spy of [log, error, warn]) {
        for (const args of spy.mock.calls) {
          const text = args.map(String).join(" ");
          expect(text).not.toContain("-36.85");
          expect(text).not.toContain("174.7633");
          expect(text).not.toContain("Location not provided");
          expect(text).not.toContain("未提供定位");
        }
      }
    } finally {
      log.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }
  });
});
