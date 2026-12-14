// 照片拍摄时间核对（#409，规则定于 #20 人工决定 Q2）：有效期间是 Grab
// 时刻到提交时刻，前后各容差 10 分钟；决定 1-C 不做距离核对。拍摄时间
// 来自客户端 File.lastModified（未校验的外部输入），本函数只返回三值
// 判断、不拼带值的报错文案（照片元数据是隐私，见 evidence-rejected.ts
// 文件头约定）。missing 由调用方拒绝（#667 起签到 / 完工按
// capturedAtMissing 整单拒绝）。

/** 有效期间两端的容差：10 分钟。 */
export const CAPTURE_TOLERANCE_MS = 10 * 60 * 1000;

/** 单张照片拍摄时间的核对结果。 */
export type CaptureCheck = "ok" | "missing" | "outOfWindow";

/**
 * 核对一张照片的拍摄时间是否落在 [grabbedAt − 容差, now + 容差]（两端
 * 闭区间）：undefined → missing（未提供，签到 / 完工的调用方按
 * capturedAtMissing 拒绝，#667）；不是 Date 或 Invalid Date →
 * outOfWindow。比较用 getTime()，不看时区。
 */
export function checkCapturedAt(
  raw: unknown,
  window: { grabbedAt: Date; now: Date },
): CaptureCheck {
  if (raw === undefined) {
    return "missing";
  }
  // 有效 Date 的判断与 geo-fix 的 location.capturedAt 一致
  if (!(raw instanceof Date) || Number.isNaN(raw.getTime())) {
    return "outOfWindow";
  }
  const t = raw.getTime();
  if (
    t >= window.grabbedAt.getTime() - CAPTURE_TOLERANCE_MS &&
    t <= window.now.getTime() + CAPTURE_TOLERANCE_MS
  ) {
    return "ok";
  }
  return "outOfWindow";
}
