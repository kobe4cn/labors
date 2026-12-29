// PhotoWatermark 渲染测试（issue 167，#40 决定 2-A）：有定位时叠加采集时间与
// 4 位小数坐标（补零），无定位时由 showNoLocation 决定显示「未提供定位」
//（#49 决定 4：只给 Requester / Operator 看）还是完全不渲染文字层；
// 照片 src 原样不变，文字是叠在图片上的独立元素；定位与水印文字都不进
// console。#412：没有定位、但照片带拍摄时间时，水印是
// 「照片拍摄时间 · 未提供定位」。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { GeoFix } from "../core/ports";
import type { Lang } from "../i18n";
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

const LANGS: readonly Lang[] = ["en", "zh-CN"];

/** img 之后紧跟的水印文字层（<p>…</p>）里的完整文字；没有文字层时
 *  undefined。先确认 img 存在且唯一，再找它后面的元素。 */
function watermarkLayerText(html: string): string | undefined {
  expect(html.match(/<img /g)).toHaveLength(1);
  const afterImg = html.slice(html.indexOf(">", html.indexOf("<img")) + 1);
  const match = afterImg.match(/^<p[^>]*>([^<]*)<\/p>/);
  return match?.[1];
}

describe("watermarkText", () => {
  it("有定位（en）：采集时间 · 4 位小数纬度, 经度 ±精度 m", () => {
    expect(watermarkText(FIX, "en")).toBe(`9 Dec 2026, 9:30 pm · ${COORDS}`);
  });

  it("有定位（zh-CN）：中文日期、24 小时制补零", () => {
    expect(watermarkText(FIX, "zh-CN")).toBe(
      `2026年12月9日 21:30 · ${COORDS}`,
    );
  });

  it("没有定位：各语言用字典里的「未提供定位」", () => {
    expect(watermarkText(undefined, "en")).toBe("Location not provided");
    expect(watermarkText(undefined, "zh-CN")).toBe("未提供定位");
  });

  it("没有定位、有照片拍摄时间（en，#412）：拍摄时间 · 未提供定位，时间是奥克兰时区的照片拍摄时间", () => {
    expect(watermarkText(undefined, "en", CAPTURED_AT)).toBe(
      "9 Dec 2026, 9:30 pm · Location not provided",
    );
  });

  it("没有定位、有照片拍摄时间（zh-CN，#412）：中文日期、24 小时制 · 未提供定位", () => {
    expect(watermarkText(undefined, "zh-CN", CAPTURED_AT)).toBe(
      "2026年12月9日 21:30 · 未提供定位",
    );
  });

  it("有定位时传不传照片拍摄时间、传哪个时间，输出都逐字相同（仍用定位里的采集时间）", () => {
    const otherTime = new Date("2020-05-06T01:02:03.000Z");
    for (const lang of LANGS) {
      const without = watermarkText(FIX, lang);
      expect(without).toContain(COORDS);
      expect(watermarkText(FIX, lang, CAPTURED_AT)).toBe(without);
      expect(watermarkText(FIX, lang, otherTime)).toBe(without);
    }
  });

  // #3325 第 7 项（4/4）：定位已按保留期清理（坐标删了、距离档还在），
  // showNoLocation=true 的水印显示距离档文案——档位文案本身已带
  // 「定位已按保留期清理」括注，unavailable 没有档位、共用纯清理文案。
  it("定位已清理、距离档 within500m（en，#3325）：拍摄时间 · 档位文案", () => {
    expect(watermarkText(undefined, "en", CAPTURED_AT, "within500m")).toBe(
      "9 Dec 2026, 9:30 pm · Within 500 m (location purged per retention policy)",
    );
  });

  it("定位已清理、三个距离档与 unavailable（zh-CN，#3325）：拍摄时间 · 各档完整文案", () => {
    expect(watermarkText(undefined, "zh-CN", CAPTURED_AT, "within500m")).toBe(
      "2026年12月9日 21:30 · 500 米内（定位已按保留期清理）",
    );
    expect(watermarkText(undefined, "zh-CN", CAPTURED_AT, "500mTo2km")).toBe(
      "2026年12月9日 21:30 · 500 米–2 公里（定位已按保留期清理）",
    );
    expect(watermarkText(undefined, "zh-CN", CAPTURED_AT, "beyond2km")).toBe(
      "2026年12月9日 21:30 · 2 公里以上（定位已按保留期清理）",
    );
    expect(watermarkText(undefined, "zh-CN", CAPTURED_AT, "unavailable")).toBe(
      "2026年12月9日 21:30 · 定位已按保留期清理",
    );
  });

  it("定位已清理、没有拍摄时间（en）：只有档位文案，不带「·」前缀", () => {
    expect(watermarkText(undefined, "en", undefined, "within500m")).toBe(
      "Within 500 m (location purged per retention policy)",
    );
    expect(watermarkText(undefined, "en", undefined, "unavailable")).toBe(
      "Location purged per retention policy",
    );
  });

  it("有定位时传了距离档也不影响：输出与不传距离档逐字相同（档位只在没有定位时用）", () => {
    for (const lang of LANGS) {
      const without = watermarkText(FIX, lang);
      expect(without).toContain(COORDS);
      expect(watermarkText(FIX, lang, undefined, "within500m")).toBe(without);
      expect(watermarkText(FIX, lang, CAPTURED_AT, "unavailable")).toBe(
        without,
      );
    }
  });

  it("不传距离档（distanceBand undefined）：仍是「未提供定位」，中英文案与既有行为逐字相同", () => {
    expect(watermarkText(undefined, "en", undefined, undefined)).toBe(
      "Location not provided",
    );
    expect(watermarkText(undefined, "en", CAPTURED_AT, undefined)).toBe(
      "9 Dec 2026, 9:30 pm · Location not provided",
    );
    expect(watermarkText(undefined, "zh-CN", undefined, undefined)).toBe(
      "未提供定位",
    );
    expect(watermarkText(undefined, "zh-CN", CAPTURED_AT, undefined)).toBe(
      "2026年12月9日 21:30 · 未提供定位",
    );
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
    expect(afterImg.startsWith("<p")).toBe(true);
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

  it("没有定位、有照片拍摄时间且 showNoLocation=true：文字层是「拍摄时间 · 未提供定位」，不出现坐标（en）", () => {
    const html = renderToStaticMarkup(
      <PhotoWatermark
        src={SRC}
        alt="Before photo"
        location={undefined}
        lang="en"
        showNoLocation
        capturedAt={CAPTURED_AT}
      />,
    );

    expect(html).toContain(`src="${SRC}"`);
    expect(watermarkLayerText(html)).toBe(
      "9 Dec 2026, 9:30 pm · Location not provided",
    );
    expect(html).not.toContain("-36.8500");
    expect(html).not.toContain("174.7633");
  });

  it("没有定位、有照片拍摄时间且 showNoLocation=true（zh-CN）：文字层是「拍摄时间 · 未提供定位」", () => {
    const html = renderToStaticMarkup(
      <PhotoWatermark
        src={SRC}
        alt="Before photo"
        location={undefined}
        lang="zh-CN"
        showNoLocation
        capturedAt={CAPTURED_AT}
      />,
    );

    expect(watermarkLayerText(html)).toBe("2026年12月9日 21:30 · 未提供定位");
  });

  it("有定位时传了照片拍摄时间也不影响：文字层仍是定位的采集时间与坐标", () => {
    const html = renderToStaticMarkup(
      <PhotoWatermark
        src={SRC}
        alt="After photo"
        location={FIX}
        lang="en"
        showNoLocation
        capturedAt={new Date("2020-05-06T01:02:03.000Z")}
      />,
    );

    expect(watermarkLayerText(html)).toBe(`9 Dec 2026, 9:30 pm · ${COORDS}`);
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

  it("没有定位、有照片拍摄时间但 showNoLocation=false：仍然完全不渲染文字层，拍摄时间也不显示", () => {
    const html = renderToStaticMarkup(
      <PhotoWatermark
        src={SRC}
        alt="Before photo"
        location={undefined}
        lang="en"
        showNoLocation={false}
        capturedAt={CAPTURED_AT}
      />,
    );

    expect(html.match(/<img /g)).toHaveLength(1);
    expect(html).toContain(`src="${SRC}"`);
    expect(html).not.toContain("<p");
    expect(html).not.toContain("absolute");
    expect(html).not.toContain("Location not provided");
    expect(html).not.toContain("9 Dec 2026");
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

  it("没有定位、showNoLocation=false、开启 showCapturedAtWithoutLocation 且有拍摄时间（en，#1279）：文字层只显示拍摄时间，不含「未提供定位」", () => {
    const html = renderToStaticMarkup(
      <PhotoWatermark
        src={SRC}
        alt="Before photo"
        location={undefined}
        lang="en"
        showNoLocation={false}
        capturedAt={CAPTURED_AT}
        showCapturedAtWithoutLocation
      />,
    );

    expect(html).toContain(`src="${SRC}"`);
    expect(html.match(/<p[ >]/g)).toHaveLength(1);
    expect(watermarkLayerText(html)).toBe("9 Dec 2026, 9:30 pm");
    expect(html).not.toContain("Location not provided");
    expect(html).not.toContain("-36.8500");
    expect(html).not.toContain("174.7633");
  });

  it("没有定位、showNoLocation=false、开启 showCapturedAtWithoutLocation 且有拍摄时间（zh-CN，#1279）：文字层只显示中文 24 小时制拍摄时间，不含「未提供定位」", () => {
    const html = renderToStaticMarkup(
      <PhotoWatermark
        src={SRC}
        alt="Before photo"
        location={undefined}
        lang="zh-CN"
        showNoLocation={false}
        capturedAt={CAPTURED_AT}
        showCapturedAtWithoutLocation
      />,
    );

    expect(html).toContain(`src="${SRC}"`);
    expect(html.match(/<p[ >]/g)).toHaveLength(1);
    expect(watermarkLayerText(html)).toBe("2026年12月9日 21:30");
    expect(html).not.toContain("未提供定位");
  });

  it("没有定位、showNoLocation=false、开启 showCapturedAtWithoutLocation 但无拍摄时间（#1279）：仍不渲染文字层", () => {
    const html = renderToStaticMarkup(
      <PhotoWatermark
        src={SRC}
        alt="Before photo"
        location={undefined}
        lang="en"
        showNoLocation={false}
        showCapturedAtWithoutLocation
      />,
    );

    expect(html.match(/<img /g)).toHaveLength(1);
    expect(html).toContain(`src="${SRC}"`);
    expect(html).not.toContain("<p");
    expect(html).not.toContain("absolute");
    expect(html).not.toContain("Location not provided");
  });

  it("有定位时开启 showCapturedAtWithoutLocation，输出与不开时逐字相同（仍用定位采集时间与坐标，#1279）", () => {
    const otherTime = new Date("2020-05-06T01:02:03.000Z");
    for (const lang of LANGS) {
      const without = renderToStaticMarkup(
        <PhotoWatermark
          src={SRC}
          alt="After photo"
          location={FIX}
          lang={lang}
          showNoLocation={false}
        />,
      );
      const withFlag = renderToStaticMarkup(
        <PhotoWatermark
          src={SRC}
          alt="After photo"
          location={FIX}
          lang={lang}
          showNoLocation={false}
          capturedAt={otherTime}
          showCapturedAtWithoutLocation
        />,
      );
      expect(withFlag).toBe(without);
      expect(watermarkLayerText(withFlag)).toContain(COORDS);
    }
  });

  it("showNoLocation=true 时开启 showCapturedAtWithoutLocation 不改变 showNoLocation 语义：仍显示「拍摄时间 · 未提供定位」", () => {
    const html = renderToStaticMarkup(
      <PhotoWatermark
        src={SRC}
        alt="Before photo"
        location={undefined}
        lang="en"
        showNoLocation
        capturedAt={CAPTURED_AT}
        showCapturedAtWithoutLocation
      />,
    );

    expect(html.match(/<p[ >]/g)).toHaveLength(1);
    expect(watermarkLayerText(html)).toBe(
      "9 Dec 2026, 9:30 pm · Location not provided",
    );
  });

  // #3325 第 7 项（4/4）：距离档 prop 透传给水印文字；Requester 页面
  //（showNoLocation=true）定位已清理时文字层是档位文案。
  it("没有定位、showNoLocation=true 且传距离档（zh-CN，#3325）：文字层是「拍摄时间 · 档位文案」", () => {
    const html = renderToStaticMarkup(
      <PhotoWatermark
        src={SRC}
        alt="After photo"
        location={undefined}
        lang="zh-CN"
        showNoLocation
        capturedAt={CAPTURED_AT}
        distanceBand="within500m"
      />,
    );

    expect(html.match(/<p[ >]/g)).toHaveLength(1);
    expect(watermarkLayerText(html)).toBe(
      "2026年12月9日 21:30 · 500 米内（定位已按保留期清理）",
    );
  });

  it("有定位时传了距离档也不影响：文字层仍是定位的采集时间与坐标（#3325）", () => {
    const html = renderToStaticMarkup(
      <PhotoWatermark
        src={SRC}
        alt="After photo"
        location={FIX}
        lang="zh-CN"
        showNoLocation
        distanceBand="unavailable"
      />,
    );

    expect(watermarkLayerText(html)).toBe(
      `2026年12月9日 21:30 · ${COORDS}`,
    );
    expect(html).not.toContain("定位已按保留期清理");
  });

  it("Worker 页面（showNoLocation=false）传了距离档也不渲染文字层（#3325：工人页面行为不变）", () => {
    const html = renderToStaticMarkup(
      <PhotoWatermark
        src={SRC}
        alt="Before photo"
        location={undefined}
        lang="zh-CN"
        showNoLocation={false}
        capturedAt={CAPTURED_AT}
        distanceBand="within500m"
        showCapturedAtWithoutLocation
      />,
    );

    expect(html.match(/<img /g)).toHaveLength(1);
    // 文字层只显示拍摄时间（#1279 语义不变），档位与「未提供定位」
    // 都不出现。
    expect(html.match(/<p[ >]/g)).toHaveLength(1);
    expect(watermarkLayerText(html)).toBe("2026年12月9日 21:30");
    expect(html).not.toContain("500 米内");
    expect(html).not.toContain("未提供定位");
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
      // #412：没有定位、带拍摄时间的照片也不把拍摄时间写进 console。
      renderToStaticMarkup(
        <PhotoWatermark
          src={SRC}
          alt="Before photo"
          location={undefined}
          lang="en"
          showNoLocation
          capturedAt={CAPTURED_AT}
        />,
      );
      // #1279：Worker 模式只显示拍摄时间时也不写进 console。
      renderToStaticMarkup(
        <PhotoWatermark
          src={SRC}
          alt="Before photo"
          location={undefined}
          lang="en"
          showNoLocation={false}
          capturedAt={CAPTURED_AT}
          showCapturedAtWithoutLocation
        />,
      );

      for (const spy of [log, error, warn]) {
        for (const args of spy.mock.calls) {
          const text = args.map(String).join(" ");
          expect(text).not.toContain("-36.85");
          expect(text).not.toContain("174.7633");
          expect(text).not.toContain("Location not provided");
          expect(text).not.toContain("未提供定位");
          expect(text).not.toContain("9 Dec 2026");
          expect(text).not.toContain("2026-12-09");
        }
      }
    } finally {
      log.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }
  });
});
