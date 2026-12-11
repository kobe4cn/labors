// 多个聚合共用的值类型：LocalizedText、TimeWindow、GeoFix（#466 从 ports.ts 拆出）。

/** 用户产生的内容：保存原文和原文语言，界面始终可查看原文。 */
export interface LocalizedText {
  text: string;
  lang: string;
}

/** Job 要求完成的开始与截止时间（GLOSSARY：Time Window）。 */
export interface TimeWindow {
  start: Date;
  end: Date;
}

/**
 * 浏览器定位（#165）：Check-in 与 Completion Evidence 可选携带的
 * 设备定位，存纬度、经度（4 位小数）、精度（米）与采集时间
 * （#40 人的决定 2-A）。定位是隐私数据：不进日志与报错文案。
 */
export interface GeoFix {
  lat: number;
  lng: number;
  accuracyM: number;
  capturedAt: Date;
}
