// 架构守卫（#2454，ADR 0020）：distance.ts 是距离计算的客户端统一入口，
// 它的静态 import 图（含动态 import()）里不能出现 nz-suburbs 大表——
// 任何一条路径连上大表，整表就会被打进客户端 bundle。从入口递归解析
// 相对与 ~/ 说明符；扫描正则与 stripComments 写法照
// no-fakes-in-production.test.ts。另对确实带着大表的 job-distance.ts
// 跑同一遍遍历、断言能找到大表，证明守卫不是空过；对 distance.ts 临时
// 加一条指向 nz-suburbs 的 import，本文件就会变红。
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "~/ui/raw-colors";
import { haversineKm, roundDistanceKm } from "./distance";
import * as geo from "./geo";
import * as rounding from "./distance-rounding";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

// 大表本体与它的数据文件，以仓库根相对路径（/ 分隔）表示。
const NZ_SUBURB_TABLES = ["app/core/nz-suburbs.ts", "app/core/nz-suburbs.data.ts"];

// 引用形式有 5 类（import 常是多行写法，{ 和 from 不在同一行，不能按行
// grep，必须在整份源码上匹配）：import [type] … from "…"、无绑定的副作用
// import "…"、export [type] {…} from "…"、export * from "…"、动态 import("…")。
const IMPORT_FROM =
  /\bimport\s*(?:type\b\s*)?(?:([\w$]+)\s*,\s*)?(?:\{([^}]*)\}|\*\s*as\s+([\w$]+)|([\w$]+))\s*from\s*["']([^"']+)["']/g;
const SIDE_EFFECT_IMPORT = /\bimport\s*["']([^"']+)["']/g;
const EXPORT_FROM = /\bexport\s*(?:type\b\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
const EXPORT_ALL = /\bexport\s*(?:type\b\s*)?\*\s*(?:as\s+[\w$]+\s*)?from\s*["']([^"']+)["']/g;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*["'`]([^"'`$]+)["'`]\s*\)/g;

// 去注释后的整份源码里出现过的说明符（含裸包名，按出现顺序去重）。
// 匹配前先 stripComments：注释里提到 "nz-suburbs" 不算引用。
function importSpecifiers(source: string): string[] {
  const code = stripComments(source);
  const specifiers: string[] = [];
  const push = (specifier: string | undefined) => {
    if (specifier !== undefined && !specifiers.includes(specifier)) specifiers.push(specifier);
  };
  for (const match of code.matchAll(IMPORT_FROM)) push(match[5]);
  for (const match of code.matchAll(SIDE_EFFECT_IMPORT)) push(match[1]);
  for (const match of code.matchAll(EXPORT_FROM)) push(match[2]);
  for (const match of code.matchAll(EXPORT_ALL)) push(match[1]);
  for (const match of code.matchAll(DYNAMIC_IMPORT)) push(match[1]);
  return specifiers;
}

// 只跟仓库内路径：~/ 别名（指向 app/）和 ./ ../ 相对说明符；裸说明符是
// 包名（react、vitest…），不可能指向仓库内。
function isRepoSpecifier(specifier: string): boolean {
  return specifier.startsWith("~/") || specifier.startsWith("./") || specifier.startsWith("../");
}

// 仓库内说明符解析到已存在的文件（仓库根相对、/ 分隔）；解析不到返回
// undefined，由遍历方报错——漏跟一条路径守卫就会漏报大表，不能静默跳过。
// bundler 允许说明符不带扩展名、或带 .js/.jsx/.mjs/.cjs 指向 .ts 源。
function resolveRepoSpecifier(fromRelPath: string, specifier: string): string | undefined {
  let base: string;
  if (specifier.startsWith("~/")) {
    base = posix.normalize(posix.join("app", specifier.slice(2)));
  } else {
    base = posix.normalize(posix.join(posix.dirname(fromRelPath), specifier));
  }
  const withoutExtension = base.replace(/\.[cm]?jsx?$/, "");
  const candidates = [
    base,
    ...(withoutExtension === base
      ? []
      : [`${withoutExtension}.ts`, `${withoutExtension}.tsx`, `${withoutExtension}.mts`, `${withoutExtension}.cts`]),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.cts`,
    posix.join(base, "index.ts"),
    posix.join(base, "index.tsx"),
  ];
  return candidates.find((candidate) => isFileSync(join(repoRoot, candidate)));
}

// 只认普通文件：同名目录会骗过 existsSync（core 下 ports.ts 与 ports/
// 并存，"./ports" 要解析到 ports.ts），读到目录上守卫会崩而不是漏报。
function isFileSync(absPath: string): boolean {
  try {
    return statSync(absPath).isFile();
  } catch {
    return false;
  }
}

// 入口静态可达的文件集合（含入口自身）。type-only import 也跟：宁可
// 保守，type 链路离一条真实的值 import 只差删掉一个关键字；文件间有环
// 由 visited 挡住。
function reachableFiles(entryRelPath: string): Set<string> {
  const visited = new Set<string>();
  const queue = [entryRelPath];
  while (queue.length > 0) {
    const relPath = queue.shift();
    if (relPath === undefined || visited.has(relPath)) continue;
    visited.add(relPath);
    const source = readFileSync(join(repoRoot, relPath), "utf8");
    for (const specifier of importSpecifiers(source)) {
      if (!isRepoSpecifier(specifier)) continue;
      const target = resolveRepoSpecifier(relPath, specifier);
      if (target === undefined) {
        throw new Error(
          `${relPath} 的说明符 "${specifier}" 解析不到仓库内文件：守卫必须跟到每一条仓库内路径，漏跟会漏报大表`,
        );
      }
      queue.push(target);
    }
  }
  return visited;
}

describe("架构：distance.ts 客户端入口不带 suburb 大表（#2454，ADR 0020）", () => {
  it("从 distance.ts 出发的 import 图（含动态 import）到不了 nz-suburbs 大表", () => {
    const reached = reachableFiles("app/core/distance.ts");
    expect(NZ_SUBURB_TABLES.filter((table) => reached.has(table))).toEqual([]);
  });

  it("守卫不是空过：从带着大表的 job-distance.ts 出发能到达大表", () => {
    const reached = reachableFiles("app/core/job-distance.ts");
    expect(reached).toContain("app/core/nz-suburbs.ts");
    expect(reached).toContain("app/core/nz-suburbs.data.ts");
  });

  it("distance.ts 导出的就是 geo / distance-rounding 的原实现（服务端与客户端同一套实现与取整规则）", () => {
    expect(haversineKm).toBe(geo.haversineKm);
    expect(roundDistanceKm).toBe(rounding.roundDistanceKm);
  });
});

describe("import 图扫描本身", () => {
  it.each<[string, string, string[]]>([
    ["多行 import（{ 与 from 不在同一行）", 'import {\n  lookupSuburb,\n} from "./nz-suburbs"', ["./nz-suburbs"]],
    ["import type", 'import type { Suburb } from "./nz-suburbs";', ["./nz-suburbs"]],
    ["export … from 转发", 'export { lookupSuburb } from "./nz-suburbs";', ["./nz-suburbs"]],
    ["export * from 转发", 'export * from "../core/nz-suburbs";', ["../core/nz-suburbs"]],
    ["模板字符串动态 import", "const rows = await import(`../core/nz-suburbs`);", ["../core/nz-suburbs"]],
    ["副作用 import", 'import "../core/nz-suburbs";', ["../core/nz-suburbs"]],
    ["注释里的说明符不算", '// import { lookupSuburb } from "./nz-suburbs";', []],
    ["裸包名也收集（遍历时按包名跳过）", 'import { z } from "zod";', ["zod"]],
  ])("%s", (_label, source, expected) => {
    expect(importSpecifiers(source)).toEqual(expected);
  });

  it("~/ 别名与相对说明符都解析到仓库内文件", () => {
    expect(resolveRepoSpecifier("app/core/distance.ts", "./geo")).toBe("app/core/geo.ts");
    expect(resolveRepoSpecifier("app/core/distance.ts", "~/core/nz-suburbs")).toBe("app/core/nz-suburbs.ts");
    expect(resolveRepoSpecifier("app/core/distance.test.ts", "../ui/raw-colors")).toBe("app/ui/raw-colors.ts");
  });

  it("裸包名不是仓库内说明符", () => {
    expect(isRepoSpecifier("react")).toBe(false);
    expect(isRepoSpecifier("./geo")).toBe(true);
    expect(isRepoSpecifier("~/core/geo")).toBe(true);
  });
});
