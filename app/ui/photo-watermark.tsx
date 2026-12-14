// PhotoWatermark（issue 167，#40 决定 2-A）：在照片上叠加采集时间与定位的
// 水印——原图不改，文字是叠在图片上的独立元素。没有定位时由必填参数
// showNoLocation 区分两种情况（#49 决定 4）：true 显示「未提供定位」
//（Requester 和 Operator 可见），false 默认不渲染文字层（不向 Worker
// 提示「这单没带定位」）；额外开启 showCapturedAtWithoutLocation 且照片
// 带拍摄时间时（#1279 决定 1，Worker 自己的 Check-in / 完工照片），
// 无定位时只显示拍摄时间、不显示「未提供定位」。组件只负责展示，挂到
// 具体页面归 #49。定位是隐私数据：水印与坐标不写 console、不进日志。
// 时间按界面语言在新西兰时区（Pacific/Auckland）格式化，直接用
// app/i18n/datetime.ts 的 formatDateTime，与全站展示同一份规则。
// #412：照片自己带拍摄时间（capturedAt，可选）而照片没有定位时，
// showNoLocation=true 的水印是「照片拍摄时间 · 未提供定位」——旧数据没有
// 拍摄时间，仍只显示「未提供定位」；有定位时以定位里的采集时间为准，不用
// 照片的拍摄时间。
import type { GeoFix } from "../core/ports";
import { t, type Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";

/**
 * 水印文字：有定位时「采集时间 · 纬度, 经度 ±精度 m」——坐标固定
 * 4 位小数（存储虽已舍位，展示仍 toFixed(4) 补零），精度为整数米；
 * 没有定位时用字典的「未提供定位」，照片带拍摄时间（#412）时前面加
 * 「照片拍摄时间 · 」。t 不支持插值，±、m、数字在代码里拼。
 * capturedAt 只在没有定位时用：有定位时忽略，输出与不传时逐字相同。
 */
export function watermarkText(
  location: GeoFix | undefined,
  lang: Lang,
  capturedAt?: Date,
): string {
  if (location === undefined) {
    const noLocation = t(lang, "common.watermark.noLocation");
    return capturedAt === undefined
      ? noLocation
      : `${formatDateTime(capturedAt, lang)} · ${noLocation}`;
  }
  return `${formatDateTime(location.capturedAt, lang)} · ${location.lat.toFixed(4)}, ${location.lng.toFixed(4)} ±${location.accuracyM} m`;
}

/**
 * 照片 + 定位水印：`relative` 容器里放原图，`absolute` 文字层叠在
 * 底部（底色用语义 token 的半透明，保证任何照片上可读）。文字层在
 * 有定位、showNoLocation=true，或（showCapturedAtWithoutLocation=true
 * 且照片带 capturedAt）时渲染；没有定位、showNoLocation=false 且开启
 * showCapturedAtWithoutLocation 时文字层只显示照片拍摄时间，不显示
 * 「未提供定位」（#1279 决定 1）。
 */
export function PhotoWatermark({
  src,
  alt,
  location,
  lang,
  showNoLocation,
  capturedAt,
  showCapturedAtWithoutLocation = false,
}: {
  src: string;
  alt: string;
  location: GeoFix | undefined;
  lang: Lang;
  /** 没有定位时是否显示「未提供定位」（#49 决定 4）：Requester / Operator
   * 页面传 true；Worker 页面传 false——「未提供定位」只给对查看方，
   * 不向 Worker 提示「这单没带定位」（#40 决定 2-A）。 */
  showNoLocation: boolean;
  /** 照片自己的拍摄时间（#412）：只在没有定位时用，有定位时忽略。
   * showNoLocation=true 时显示在「未提供定位」前面；showNoLocation=false
   * 且 showCapturedAtWithoutLocation=true 时单独显示拍摄时间；旧数据
   * 没有时不传。 */
  capturedAt?: Date;
  /** 没有定位且 showNoLocation=false 时，有拍摄时间是否只显示拍摄时间
   * （默认 false，Requester / Operator 及打回照片不开启；Worker 自己的
   * Check-in / 完工照片传 true，#1279 决定 1）。 */
  showCapturedAtWithoutLocation?: boolean;
}) {
  const showLayer =
    location !== undefined ||
    showNoLocation ||
    (showCapturedAtWithoutLocation && capturedAt !== undefined);
  return (
    <div className="relative">
      <img src={src} alt={alt} className="h-auto w-full" />
      {showLayer && (
        <p className="absolute inset-x-0 bottom-0 bg-foreground/70 px-3 py-1.5 text-xs text-background">
          {location === undefined && !showNoLocation && capturedAt !== undefined
            ? formatDateTime(capturedAt, lang)
            : watermarkText(location, lang, capturedAt)}
        </p>
      )}
    </div>
  );
}
