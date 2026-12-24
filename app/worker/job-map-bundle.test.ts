// 架构守卫（#2575，ADR 0020）：Leaflet 只在地图视图按需加载。Leaflet 在
// 模块顶层访问 window，SSR 不能求值它；被静态 import 进任何路由模块，
// 它就会进主 bundle（体积 + SSR 崩溃双输）。#2635 起把 maplibre-gl 与
// @maplibre/maplibre-gl-leaflet 也纳进来管——同样在模块顶层访问 window。
// 约定是：
// - 全仓库只有 app/worker/job-map-view.tsx 直接 import "leaflet" 与
//   "leaflet/dist/leaflet.css"（以及 maplibre 的核心 CSS 与桥接插件，
//   CSS 跟着 lazy chunk 走，不进 app.css）；
// - 所有 app/routes/* 模块与 app/root.tsx 的静态 import 图都到不了
//   leaflet / maplibre（也到不了 job-map-view.tsx）；
// - worker.jobs.tsx 只经动态 import()（React.lazy）引 job-map-view——
//   谁把 lazy 改回静态 import，这条守卫就变红。
// 遍历写法照 core/distance.test.ts；扫描规则共用 app/import-specifiers.ts
// 的 staticImportSpecifiers（不含动态 import）。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import {
  importSpecifiers,
  staticImportSpecifiers,
} from "~/import-specifiers";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

// leaflet 的包名形态：裸包名或其子路径（CSS）。react-leaflet 是另一个
// 包名，另行禁用（见下面的直接扫描断言，它也命中不了白名单）。
const LEAFLET_SPECIFIER = /^leaflet($|\/)/;

// maplibre 的包名形态（#2635）：核心（含 CSS 子路径）与 Leaflet 桥接
// 插件。同样在模块顶层访问 window，和 leaflet 一样只许 job-map-view.tsx
// 直接 import、跟着 lazy chunk 走。
const MAPLIBRE_SPECIFIER = /^(maplibre-gl($|\/)|@maplibre\/)/;

// 只跟仓库内路径：~/ 别名（指向 app/）和 ./ ../ 相对说明符；裸说明符是
// 包名（react、leaflet…），另在「直接 import 扫描」里按包名把关。
function isRepoSpecifier(specifier: string): boolean {
  return specifier.startsWith("~/") || specifier.startsWith("./") || specifier.startsWith("../");
}

// 与 distance.test.ts 的 resolveRepoSpecifier 同一套候选规则，但对三类
// 说明符宽容（返回 undefined 由遍历方跳过而不是报错）：CSS（bundler 处
// 理，没有 JS import 图）、?url / ?links / ?inline 资源、./+types/*（react
// -router typegen 生成物，没跑 typegen 的全新 checkout 里不存在）。其余
// 解析不到照旧抛错——漏跟一条路径守卫就漏报。
function resolveRepoSpecifier(fromRelPath: string, specifier: string): string | undefined {
  if (specifier.endsWith(".css") || specifier.includes("?")) return undefined;
  let base: string;
  if (specifier.startsWith("~/")) {
    base = posix.normalize(posix.join("app", specifier.slice(2)));
  } else {
    base = posix.normalize(posix.join(posix.dirname(fromRelPath), specifier));
  }
  const isTypes = base.includes("/+types/");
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
  const found = candidates.find((candidate) => isFileSync(join(repoRoot, candidate)));
  if (found === undefined && !isTypes) {
    throw new Error(
      `${fromRelPath} 的说明符 "${specifier}" 解析不到仓库内文件：守卫必须跟到每一条仓库内路径，漏跟会漏报`,
    );
  }
  return found;
}

// 只认普通文件：同名目录会骗过 existsSync，读到目录上守卫会崩而不是漏报。
function isFileSync(absPath: string): boolean {
  try {
    return statSync(absPath).isFile();
  } catch {
    return false;
  }
}

// 入口静态可达的文件集合（含入口自身）。type-only import 也跟：宁可
// 保守；文件间有环由 visited 挡住。源码读一次缓存（全 routes 逐个出发，
// 图大量重叠）。
const sourceCache = new Map<string, string>();
function sourceOf(relPath: string): string {
  let source = sourceCache.get(relPath);
  if (source === undefined) {
    source = readFileSync(join(repoRoot, relPath), "utf8");
    sourceCache.set(relPath, source);
  }
  return source;
}

function reachableFiles(entryRelPath: string): Set<string> {
  const visited = new Set<string>();
  const queue = [entryRelPath];
  while (queue.length > 0) {
    const relPath = queue.shift();
    if (relPath === undefined || visited.has(relPath)) continue;
    visited.add(relPath);
    for (const specifier of staticImportSpecifiers(sourceOf(relPath))) {
      if (!isRepoSpecifier(specifier)) continue;
      const target = resolveRepoSpecifier(relPath, specifier);
      if (target === undefined) continue;
      queue.push(target);
    }
  }
  return visited;
}

// app/ 下全部非测试源码文件（仓库根相对、/ 分隔）。测试文件不算：守卫
// 管的是打进 bundle 的生产代码。
function appSourceFiles(): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(repoRoot, "app"), { recursive: true })) {
    const relPath = posix.normalize(`app/${entry.toString().replaceAll("\\", "/")}`);
    if (!/\.(ts|tsx)$/.test(relPath) || relPath.includes(".test.")) continue;
    files.push(relPath);
  }
  return files;
}

// 守卫入口：全部路由模块 + 根组件（打进主 bundle 的 SSR/客户端入口）。
function bundleEntries(): string[] {
  const routes = appSourceFiles().filter((relPath) => relPath.startsWith("app/routes/"));
  return ["app/root.tsx", ...routes];
}

describe("架构：Leaflet 只在地图视图按需加载（#2575，ADR 0020）", () => {
  it("全仓库只有 job-map-view.tsx 直接 import leaflet / maplibre（含子路径与 CSS）", () => {
    const isMapLibSpecifier = (specifier: string) =>
      LEAFLET_SPECIFIER.test(specifier) || MAPLIBRE_SPECIFIER.test(specifier);
    const offenders = appSourceFiles().filter((relPath) =>
      staticImportSpecifiers(sourceOf(relPath)).some(isMapLibSpecifier),
    );
    expect(offenders).toEqual(["app/worker/job-map-view.tsx"]);
  });

  it.each(bundleEntries())("%s 的静态 import 图到不了 leaflet / maplibre", (entry) => {
    const reached = reachableFiles(entry);
    const mapLibFiles = [...reached].filter((relPath) =>
      staticImportSpecifiers(sourceOf(relPath)).some(
        (specifier) =>
          LEAFLET_SPECIFIER.test(specifier) || MAPLIBRE_SPECIFIER.test(specifier),
      ),
    );
    expect(mapLibFiles).toEqual([]);
    // 顺带守地图本体文件本身：路由静态图连它都不能碰（它静态引 leaflet，
    // 上面两条等价，写出来让失败信息直接指到病根）。
    expect(reached.has("app/worker/job-map-view.tsx")).toBe(false);
  });

  it("worker.jobs.tsx 只经动态 import() 引 job-map-view（改回静态 import 会让上面的遍历变红）", () => {
    const source = sourceOf("app/routes/worker.jobs.tsx");
    expect(staticImportSpecifiers(source)).not.toContain("../worker/job-map-view");
    expect(importSpecifiers(source)).toContain("../worker/job-map-view");
  });

  // #2724：地图标注的大类归类表带着内联 SVG，只能跟地图视图一起进
  // lazy chunk——job-map.ts / open-job-card.tsx 被 worker.jobs.tsx 静态
  // 引用，谁引用了 category-group.ts，SVG 就进列表首屏 bundle。
  it("worker.jobs.tsx 的静态 import 图到不了 category-group（内联 SVG 不进列表首屏 bundle）", () => {
    const reached = reachableFiles("app/routes/worker.jobs.tsx");
    expect(reached.has("app/worker/category-group.ts")).toBe(false);
  });

  // #2725：图例与弹出卡片图标（job-map-legend.tsx）静态引
  // category-group.ts，同样只能跟地图 lazy chunk 走。
  it("worker.jobs.tsx 的静态 import 图也到不了 job-map-legend（图例与卡片图标不进列表首屏 bundle）", () => {
    const reached = reachableFiles("app/routes/worker.jobs.tsx");
    expect(reached.has("app/worker/job-map-legend.tsx")).toBe(false);
  });

  // 防守卫空过：地图视图静态引图例、图例静态引归类表——链条在（去掉
  // 任何一环，上面两条到不了 X 的断言就名存实亡）。
  it("守卫不是空过：job-map-view.tsx 静态引 job-map-legend，job-map-legend 静态引 category-group", () => {
    expect(
      staticImportSpecifiers(sourceOf("app/worker/job-map-view.tsx")),
    ).toContain("./job-map-legend");
    expect(
      staticImportSpecifiers(sourceOf("app/worker/job-map-legend.tsx")),
    ).toContain("./category-group");
  });

  it("守卫不是空过：job-map-view.tsx 自己的静态说明符里就是有 leaflet / maplibre 与它们的 CSS", () => {
    const specifiers = staticImportSpecifiers(sourceOf("app/worker/job-map-view.tsx"));
    expect(specifiers).toContain("leaflet");
    expect(specifiers).toContain("leaflet/dist/leaflet.css");
    expect(specifiers).toContain("maplibre-gl");
    expect(specifiers).toContain("@maplibre/maplibre-gl-leaflet");
    expect(specifiers).toContain("maplibre-gl/dist/maplibre-gl.css");
    // react-leaflet 一并禁用（#2575：不用包装库，直接用 Leaflet 1.9.x）。
    expect(specifiers).not.toContain("react-leaflet");
  });

  // #2637：列表视图与其他页面的守卫靠这两条正则判定「是不是地图渲染库」。
  // 正则被改窄（漏掉 maplibre 核心或桥接插件）时，上面的遍历会静默放行，
  // 这里逐个说明符锁住命中与不命中。
  it.each([
    "leaflet",
    "leaflet/dist/leaflet.css",
    "maplibre-gl",
    "maplibre-gl/dist/maplibre-gl.css",
    "maplibre-gl/dist/maplibre-gl-worker.mjs?raw",
    "@maplibre/maplibre-gl-leaflet",
  ])("说明符 %s 被识别为地图渲染库", (specifier) => {
    expect(LEAFLET_SPECIFIER.test(specifier) || MAPLIBRE_SPECIFIER.test(specifier)).toBe(true);
  });

  it.each(["react-leaflet", "leaflet-extra", "maplibre-glx", "~/worker/job-map"])(
    "说明符 %s 不被误判为地图渲染库",
    (specifier) => {
      expect(LEAFLET_SPECIFIER.test(specifier) || MAPLIBRE_SPECIFIER.test(specifier)).toBe(false);
    },
  );
});
