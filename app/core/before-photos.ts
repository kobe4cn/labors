import type { Assignment } from "./ports";

/**
 * Assignment 的 Check-in（Before Photo）照片列表：旧单值
 * `beforePhotoRef` 在前、新数组 `beforePhotoRefs` 在后，合并去重
 * （#20 人工决定 3-B：新增可空数组列、旧列保留不改写，读取时合并）。
 * 都没有时返回 []。写路径（Check-in 命令）在后续票接入。
 */
export function beforePhotoRefsOf(
  assignment: Pick<Assignment, "beforePhotoRef" | "beforePhotoRefs">,
): string[] {
  const merged = [
    ...(assignment.beforePhotoRef === undefined
      ? []
      : [assignment.beforePhotoRef]),
    ...(assignment.beforePhotoRefs ?? []),
  ];
  return [...new Set(merged)];
}
