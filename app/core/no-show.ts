// No-show 宽限分钟数（#2544，GLOSSARY：No-show、Check-in）：Category 的
// 可配置参数，存 categories.no_show_grace_minutes。本票只做存储与读取，
// 判定与自动取消由 #2546 使用，运营配置页编辑入口由 #2545 接上。
// 纯 TS，不 import 数据库（ADR 0005）。

import type { CategoryParams } from "./ports";

/**
 * 宽限分钟数的默认值：迁移给已有 Category 回填 30，新建不传也是 30。
 * 预置 Category（category.ts 的 preset）不写这个字段，靠列默认值得到 30。
 */
export const DEFAULT_NO_SHOW_GRACE_MINUTES = 30;

/** 宽限分钟数的上限：#2545 的运营配置入口按它校验，读取侧只兜底不截断。 */
export const MAX_NO_SHOW_GRACE_MINUTES = 240;

/**
 * 读一个 Category 的 No-show 宽限分钟数：没有该字段（旧存量行、
 * 未带字段的内存对象）时兜底 DEFAULT_NO_SHOW_GRACE_MINUTES，有值原样
 * 返回。#2546 的判定一律从这里取值，不直接读字段。
 */
export function noShowGraceMinutesOf(
  category: Pick<CategoryParams, "noShowGraceMinutes">,
): number {
  return category.noShowGraceMinutes ?? DEFAULT_NO_SHOW_GRACE_MINUTES;
}
