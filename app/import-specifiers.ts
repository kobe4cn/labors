// 源码里 import / export … from 说明符的扫描规则，供架构守卫共用
// （no-fakes-in-production.test.ts、core/distance.test.ts）。放在非测试文件里，
// 两个守卫都从这里 import，修正则漏报时只改这一处，守卫不会悄悄不一致。
//
// 引用形式有 5 类（import 常是多行写法，{ 和 from 不在同一行，不能按行 grep，
// 必须在整份源码上匹配）：import [type] {…} / * as x / 默认名 [,{…}] from "…"、
// 无绑定的副作用 import "…"、export [type] {…} from "…"、export * from "…"、
// 动态 import("…")。
// 匹配前先用 stripComments 去掉注释：注释里提到的路径不算引用。
import { stripComments } from "./ui/raw-colors";

// 捕获组：1 默认名（带 , {…} 时）、2 {…} 内的绑定、3 * as 别名、4 单独的默认名、5 说明符。
export const IMPORT_FROM =
  /\bimport\s*(?:type\b\s*)?(?:([\w$]+)\s*,\s*)?(?:\{([^}]*)\}|\*\s*as\s+([\w$]+)|([\w$]+))\s*from\s*["']([^"']+)["']/g;
// 捕获组：1 说明符。
export const SIDE_EFFECT_IMPORT = /\bimport\s*["']([^"']+)["']/g;
// 捕获组：1 {…} 内的绑定、2 说明符。
export const EXPORT_FROM = /\bexport\s*(?:type\b\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
// 捕获组：1 说明符。
export const EXPORT_ALL = /\bexport\s*(?:type\b\s*)?\*\s*(?:as\s+[\w$]+\s*)?from\s*["']([^"']+)["']/g;
// 捕获组：1 说明符（只认字面量，模板字符串里带 ${} 的不算）。
export const DYNAMIC_IMPORT = /\bimport\s*\(\s*["'`]([^"'`$]+)["'`]\s*\)/g;

function collectSpecifiers(code: string, includeDynamic: boolean): string[] {
  const specifiers: string[] = [];
  const push = (specifier: string | undefined) => {
    if (specifier !== undefined && !specifiers.includes(specifier)) specifiers.push(specifier);
  };
  for (const match of code.matchAll(IMPORT_FROM)) push(match[5]);
  for (const match of code.matchAll(SIDE_EFFECT_IMPORT)) push(match[1]);
  for (const match of code.matchAll(EXPORT_FROM)) push(match[2]);
  for (const match of code.matchAll(EXPORT_ALL)) push(match[1]);
  if (includeDynamic) {
    for (const match of code.matchAll(DYNAMIC_IMPORT)) push(match[1]);
  }
  return specifiers;
}

/** 去注释后的整份源码里出现过的说明符（含裸包名，按出现顺序去重）。 */
export function importSpecifiers(source: string): string[] {
  return collectSpecifiers(stripComments(source), true);
}

/**
 * 同 importSpecifiers，但不含动态 import("…")：静态 import 图守卫用
 * （bundle 拆分守卫——动态 import 的目标不在静态 bundle 里，#2575）。
 */
export function staticImportSpecifiers(source: string): string[] {
  return collectSpecifiers(stripComments(source), false);
}
