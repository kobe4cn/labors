// PhotoWatermark（issue 167，#40 决定 2-A）：在照片上叠加采集时间与定位的
// 水印——原图不改，文字是叠在图片上的独立元素。没有定位时由必填参数
// showNoLocation 区分两种情况（#49 决定 4）：true 显示「未提供定位」
//（Requester 和 Operator 可见），false 完全不渲染文字层（Worker 自己的
// 照片，不向 Worker 提示「这单没带定位」）。组件只负责展示，挂到具体
// 页面归 #49。定位是隐私数据：水印与坐标不写 console、不进日志。
// 时间按界面语言在新西兰时区（Pacific/Auckland）格式化，格式照
// app/i18n/datetime.ts 的约定（那边常量未导出，这里自带一份）。
import type { GeoFix } from "../core/ports";
import { t, type Lang } from "../i18n";

const TIME_ZONE = "Pacific/Auckland";

function localeOf(lang: Lang): string {
  return lang === "en" ? "en-NZ" : "zh-CN";
}

/** 采集时间的本地展示：日期 + 逗号/空格 + 时间（中文 24 小时制补零）。 */
function formatCapturedAt(capturedAt: Date, lang: Lang): string {
  const locale = localeOf(lang);
  const dateFormat = new Intl.DateTimeFormat(locale, {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  const timeFormat = new Intl.DateTimeFormat(locale, {
    timeZone: TIME_ZONE,
    // 中文界面用 24 小时制且补零（09:00）；en-NZ 保持本地习惯的 9:00 am。
    hour: lang === "zh-CN" ? "2-digit" : "numeric",
    minute: "2-digit",
  });
  const listSeparator = lang === "zh-CN" ? " " : ", ";
  return `${dateFormat.format(capturedAt)}${listSeparator}${timeFormat.format(capturedAt)}`;
}

/**
 * 水印文字：有定位时「采集时间 · 纬度, 经度 ±精度 m」——坐标固定
 * 4 位小数（存储虽已舍位，展示仍 toFixed(4) 补零），精度为整数米；
 * 没有定位时用字典的「未提供定位」。t 不支持插值，±、m、数字在代码里拼。
 */
export function watermarkText(
  location: GeoFix | undefined,
  lang: Lang,
): string {
  if (location === undefined) {
    return t(lang, "common.watermark.noLocation");
  }
  return `${formatCapturedAt(location.capturedAt, lang)} · ${location.lat.toFixed(4)}, ${location.lng.toFixed(4)} ±${location.accuracyM} m`;
}

/**
 * 照片 + 定位水印：`relative` 容器里放原图，`absolute` 文字层叠在
 * 底部（底色用语义 token 的半透明，保证任何照片上可读）。
 */
export function PhotoWatermark({
  src,
  alt,
  location,
  lang,
  showNoLocation,
}: {
  src: string;
  alt: string;
  location: GeoFix | undefined;
  lang: Lang;
  /** 没有定位时是否显示「未提供定位」（#49 决定 4）：Requester / Operator
   * 页面传 true；Worker 页面传 false——「未提供定位」只给对查看方，
   * Worker 自己的照片干脆不渲染文字层（#40 决定 2-A）。 */
  showNoLocation: boolean;
}) {
  return (
    <div className="relative">
      <img src={src} alt={alt} className="h-auto w-full" />
      {(location !== undefined || showNoLocation) && (
        <p className="absolute inset-x-0 bottom-0 bg-foreground/70 px-3 py-1.5 text-xs text-background">
          {watermarkText(location, lang)}
        </p>
      )}
    </div>
  );
}
