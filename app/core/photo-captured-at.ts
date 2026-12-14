import type { Assignment } from "./ports";

/** 照片 ref → 拍摄时间的配对结果；没有拍摄时间的照片没有键。 */
type CapturedAtByRef = Map<string, Date>;

/**
 * Assignment 每张照片自己的拍摄时间（#412）：Check-in 照片（Before Photo）
 * 和 Completion Evidence 的照片各按 ref 给出拍摄时间。
 *
 * 配对必须用新列 beforePhotoRefs 的下标：拍摄时间和它一一对应；旧单值列
 * beforePhotoRef 没有拍摄时间，而 beforePhotoRefsOf 合并后把它排在最前，
 * 用合并后的下标配对会整体错位一格。所以这里不合并，调用方拿
 * beforePhotoRefsOf 的结果逐个来查表。
 *
 * 旧数据没有拍摄时间键（undefined）；时间数组和照片数组长度不一致时只取
 * 前面能配对的部分，不猜后面的对应关系。
 */
export function capturedAtByRef(
  a: Pick<
    Assignment,
    "beforePhotoRef" | "beforePhotoRefs" | "beforePhotoCapturedAt" | "evidence"
  >,
): CapturedAtByRef {
  const byRef: CapturedAtByRef = new Map();
  putPaired(byRef, a.beforePhotoRefs, a.beforePhotoCapturedAt);
  if (a.evidence !== undefined) {
    putPaired(byRef, a.evidence.photoRefs, a.evidence.photoCapturedAt);
  }
  return byRef;
}

function putPaired(
  byRef: CapturedAtByRef,
  refs: string[] | undefined,
  capturedAt: Date[] | undefined,
): void {
  if (refs === undefined || capturedAt === undefined) {
    return;
  }
  const paired = Math.min(refs.length, capturedAt.length);
  for (let i = 0; i < paired; i += 1) {
    byRef.set(refs[i], capturedAt[i]);
  }
}
