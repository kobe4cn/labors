// 架构守卫（#470）：正式代码禁止引用 core/fakes——替身只给测试用。
// 静态扫描 app/ 与 scripts/ 的非测试源码，import / export … from 或动态
// import() 指向 app/core/fakes(.ts 或 /) 即失败。例外写死在 FAKES_ALLOWED，
// 每条注明理由（PROJECT.md「测试」：正式代码不能引用 fakes，由本测试守住）。
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, posix, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "./ui/raw-colors";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const appDir = new URL("./", import.meta.url);
const scriptsDir = new URL("../scripts/", import.meta.url);

// 引用形式有 5 类（import 常是多行写法，{ 和 from 不在同一行，不能按行 grep，
// 必须在整份源码上匹配）：import [type] {…} / * as x / 默认名 [,{…}] from "…"、
// 无绑定的副作用 import "…"、export [type] {…} from "…"、export * from "…"、
// 动态 import("…")。
const IMPORT_FROM =
  /\bimport\s*(?:type\b\s*)?(?:([\w$]+)\s*,\s*)?(?:\{([^}]*)\}|\*\s*as\s+([\w$]+)|([\w$]+))\s*from\s*["']([^"']+)["']/g;
const SIDE_EFFECT_IMPORT = /\bimport\s*["']([^"']+)["']/g;
const EXPORT_FROM = /\bexport\s*(?:type\b\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
const EXPORT_ALL = /\bexport\s*(?:type\b\s*)?\*\s*(?:as\s+[\w$]+\s*)?from\s*["']([^"']+)["']/g;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*["'`]([^"'`$]+)["'`]\s*\)/g;

export type FakesImport = { file: string; statement: string; names: string[] };

// 说明符按 relPath 解析后是否落在 app/core/fakes(.ts 或 /) 下。
// 只认 ~/ 别名（指向 app/）和 ./ ../ 相对说明符；裸说明符是包名，不可能指向仓库内。
function resolvesToFakes(relPath: string, specifier: string): boolean {
  let target: string | undefined;
  if (specifier.startsWith("~/")) {
    target = posix.join("app", specifier.slice(2));
  } else if (specifier.startsWith("./") || specifier.startsWith("../")) {
    target = posix.join(posix.dirname(relPath), specifier);
  } else {
    return false;
  }
  const normalized = posix.normalize(target);
  // 带扩展名的说明符（"../core/fakes.js"、"./fakes.ts"）在 bundler 解析下同样指向 fakes.ts。
  return /^app\/core\/fakes(\.[cm]?[jt]sx?)?$/.test(normalized) || normalized.startsWith("app/core/fakes/");
}

// 匹配前用 raw-colors 的 stripComments 去掉 // 与 /* */ 注释：ports.ts、
// warranty-claim.ts、nz-suburbs.ts 和各 *-contract.ts 的注释里都出现 "fakes"，
// 不能算引用。它认字符串，"image/*"、"https://x" 里的 /* 和 // 不会被当成注释，
// 后面的真实代码照样扫描（只按正则删注释会整段吞掉，守卫漏报）。

function parseNames(clause: string): string[] {
  return clause
    .split(",")
    .map((name) => name.replace(/\btype\s+/, "").trim())
    .filter((name) => name.length > 0);
}

// 在整份源码里找指向 core/fakes 的引用：返回违规文件、import 语句和引入的名字。
// 名字 "*" 表示整个命名空间（* as / export * / 动态 import），"default" 表示默认导入。
export function findFakesImports(relPath: string, source: string): FakesImport[] {
  const code = stripComments(source);
  const found: FakesImport[] = [];
  const record = (statement: string, specifier: string, names: string[]) => {
    if (resolvesToFakes(relPath, specifier)) {
      found.push({ file: relPath, statement: statement.replace(/\s+/g, " ").trim(), names });
    }
  };
  for (const match of code.matchAll(IMPORT_FROM)) {
    const [statement, defaultWithNamed, named, alias, defaultOnly, specifier] = match;
    if (specifier === undefined) continue;
    const names = named === undefined ? [] : parseNames(named);
    if (defaultWithNamed !== undefined || defaultOnly !== undefined) names.push("default");
    if (alias !== undefined) names.push("*");
    record(statement, specifier, names);
  }
  for (const match of code.matchAll(SIDE_EFFECT_IMPORT)) {
    const [statement, specifier] = match;
    if (specifier === undefined) continue;
    record(statement, specifier, []);
  }
  for (const match of code.matchAll(EXPORT_FROM)) {
    const [statement, named, specifier] = match;
    if (specifier === undefined) continue;
    record(statement, specifier, parseNames(named ?? ""));
  }
  for (const match of code.matchAll(EXPORT_ALL)) {
    const [statement, specifier] = match;
    if (specifier === undefined) continue;
    record(statement, specifier, ["*"]);
  }
  for (const match of code.matchAll(DYNAMIC_IMPORT)) {
    const [statement, specifier] = match;
    if (specifier === undefined) continue;
    record(statement, specifier, ["*"]);
  }
  return found;
}

// 允许引用 fakes 的非测试源码：每条注明理由；names 为 "*" 不限名字，
// 否则只能引用列出的名字，名单外的名字照样算违规。
const FAKES_ALLOWED = new Map<string, { names: string[] | "*"; reason: string }>([
  [
    "app/db/seed-demo.ts",
    { names: "*", reason: "开发用的演示数据脚本，只在开发环境跑，生产环境直接拒绝" },
  ],
  [
    "app/core/marketplace.server.ts",
    {
      names: ["FakePaymentGateway", "withInstantPayment"],
      reason:
        "开发模式下的测试支付（FakePaymentGateway；#1010 起生产环境不用 Fake——配了 STRIPE_SECRET_KEY 用 Stripe 适配器、没配用不可用桩）与 Fake 网关下模拟支付 webhook（withInstantPayment，#693：只在 Fake 网关那一支包）；开发模式改用 Stripe 测试环境后从名单删掉",
    },
  ],
  [
    "scripts/smoke-prod.ts",
    {
      names: ["FakeNotifier", "FakePaymentGateway", "FakeSmsSender", "withInstantPayment"],
      reason:
        "生产模式冒烟脚本，不随应用部署；用替身防止真实扣款和外发（#470 的 sandcastle:decided 评论），withInstantPayment 在 Fake 网关下模拟支付 webhook（#693）",
    },
  ],
]);

// 按允许名单判定，返回每条违规的「文件 — import 语句」描述。
function allowlistViolations(imports: FakesImport[]): string[] {
  const violations: string[] = [];
  for (const imp of imports) {
    const allowed = FAKES_ALLOWED.get(imp.file);
    if (allowed === undefined) {
      violations.push(`${imp.file} — ${imp.statement}`);
      continue;
    }
    if (allowed.names === "*") continue;
    for (const name of imp.names) {
      if (!allowed.names.includes(name)) {
        violations.push(`${imp.file} — ${imp.statement}（${name} 不在该文件的允许名单内）`);
      }
    }
  }
  return violations;
}

// 递归列出目录下的 .ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs（排除 *.test.* / *.spec.*），返回仓库根相对、/ 分隔的路径。
function listSourceFiles(dir: URL): string[] {
  return readdirSync(dir, { encoding: "utf8", recursive: true })
    .filter((entry) => /\.[cm]?[jt]sx?$/.test(entry) && !/\.(test|spec)\./.test(entry))
    .map((entry) => relative(repoRoot, fileURLToPath(new URL(entry, dir))).split(sep).join("/"));
}

// 守卫范围：app/ 与 scripts/ 的非测试源码。排除 *-contract.ts（契约测试共享给
// 各实现）、app/test/**（测试辅助，worker-routes.ts 动态 import 了 fakes），
// 以及 fakes 自身（app/core/fakes.ts 与 app/core/fakes/ 下互相引用不算）。
function isGuarded(relPath: string): boolean {
  if (/-contract\.ts$/.test(relPath)) return false;
  if (relPath.startsWith("app/test/")) return false;
  if (relPath === "app/core/fakes.ts" || relPath.startsWith("app/core/fakes/")) return false;
  return true;
}

function listGuardedFiles(): string[] {
  return [...listSourceFiles(appDir), ...listSourceFiles(scriptsDir)].filter(isGuarded);
}

describe("架构：正式代码禁止引用 core/fakes（替身只给测试用）", () => {
  it("app/ 与 scripts/ 的非测试源码不引用 core/fakes，允许名单之外没有违规", () => {
    const violations: string[] = [];
    for (const rel of listGuardedFiles()) {
      const found = allowlistViolations(findFakesImports(rel, readFileSync(join(repoRoot, rel), "utf8")));
      for (const violation of found) {
        violations.push(
          `${violation}。替身只给测试用；确需例外就加进本测试的 FAKES_ALLOWED 并注明理由。`,
        );
      }
    }
    expect(violations).toEqual([]);
  });

  it("FAKES_ALLOWED 里的文件都在扫描范围内（防止改名后豁免悄悄失效）", () => {
    const scanned = new Set(listGuardedFiles());
    expect([...FAKES_ALLOWED.keys()].filter((path) => !scanned.has(path))).toEqual([]);
  });

  it.each<[string, string, string, string[] | null]>([
    ["单行 import", "app/routes/widget.tsx", 'import { FakeNotifier } from "../core/fakes";', ["FakeNotifier"]],
    [
      "多行 import（{ 与 from 不在同一行）",
      "app/routes/widget.tsx",
      'import {\n  FakeClock,\n  FakeNotifier,\n} from "../core/fakes"',
      ["FakeClock", "FakeNotifier"],
    ],
    ["import type", "app/routes/widget.tsx", 'import type { FakeClock } from "../core/fakes";', ["FakeClock"]],
    ["行内 type 说明符", "app/routes/widget.tsx", 'import { type FakeClock, FakeNotifier } from "../core/fakes";', ["FakeClock", "FakeNotifier"]],
    ["~/ 别名指向子模块", "app/routes/widget.tsx", 'import { FakeClock } from "~/core/fakes/clock";', ["FakeClock"]],
    ["./fakes（core 内兄弟模块）", "app/core/marketplace.ts", 'import { FakeNotifier } from "./fakes";', ["FakeNotifier"]],
    ["./fakes/ 子目录", "app/core/marketplace.ts", 'import { FakeNotifier } from "./fakes/messaging";', ["FakeNotifier"]],
    ["动态 import", "app/routes/widget.tsx", 'const fakes = await import("../core/fakes");', ["*"]],
    ["export … from 转发", "app/routes/widget.tsx", 'export { FakeNotifier } from "../core/fakes";', ["FakeNotifier"]],
    ["export * from 转发", "app/routes/widget.tsx", 'export * from "../core/fakes";', ["*"]],
    ["* as 命名空间", "app/routes/widget.tsx", 'import * as fakes from "../core/fakes";', ["*"]],
    ["默认导入", "app/routes/widget.tsx", 'import fakes from "../core/fakes";', ["default"]],
    ["无绑定的副作用 import", "app/routes/widget.tsx", 'import "../core/fakes";', []],
    ["scripts/ 下的相对说明符", "scripts/foo.ts", 'import { FakeNotifier } from "../app/core/fakes";', ["FakeNotifier"]],
    ["// 行注释里的引用不算", "app/routes/widget.tsx", '// import { FakeNotifier } from "../core/fakes";', null],
    ["/* 块注释里的提及不算", "app/core/ports.ts", '/* 测试用内存 fake（./fakes.ts），正式代码不依赖 */', null],
    ["不相干的兄弟模块", "app/core/marketplace.ts", 'import { helper } from "./fakes-helper";', null],
    ["相近前缀不算", "app/core/marketplace.ts", 'import { x } from "./fakescape";', null],
    ["非 fakes 的 core 模块", "app/routes/widget.tsx", 'import { Notifier } from "../core/ports";', null],
    ["说明符带 .js 扩展名", "app/routes/widget.tsx", 'import { FakeNotifier } from "../core/fakes.js";', ["FakeNotifier"]],
    ["不加空格的 import", "app/routes/widget.tsx", 'import{FakeNotifier}from"../core/fakes"', ["FakeNotifier"]],
    ["不加空格的 * as", "app/routes/widget.tsx", 'import*as f from"../core/fakes"', ["*"]],
    ["模板字符串动态 import", "app/routes/widget.tsx", "await import(`../core/fakes`);", ["*"]],
    ["export type * from 转发", "app/routes/widget.tsx", 'export type * from "../core/fakes";', ["*"]],
    [
      "字符串里的 /* 不吞掉后面的代码",
      "app/routes/widget.tsx",
      '<input accept="image/*" />\n{void import("../core/fakes")}\n{/* 说明 */}',
      ["*"],
    ],
    ["字符串里的 // 不吞掉同行代码", "app/routes/widget.tsx", 'const u = "https://x"; import { FakeNotifier } from "../core/fakes";', ["FakeNotifier"]],
    ["前一行落单的引号不吞掉后面的代码", "app/routes/widget.tsx", "<p>Don't worry</p>\nimport { FakeNotifier } from \"../core/fakes\";", ["FakeNotifier"]],
    ["裸包名不指向仓库内", "app/routes/widget.tsx", 'import { x } from "fakes";', null],
  ])("%s", (_label, relPath, source, expected) => {
    const names = findFakesImports(relPath, source).map((found) => found.names);
    expect(names).toEqual(expected === null ? [] : [expected]);
  });

  it.each<[string, string, string, number]>([
    ["名单外文件引用 fakes 算违规", "app/routes/widget.tsx", 'import { FakeNotifier } from "../core/fakes";', 1],
    ["marketplace.server.ts 放行 FakePaymentGateway 与 withInstantPayment", "app/core/marketplace.server.ts", 'import { FakePaymentGateway } from "./fakes";', 0],
    ["marketplace.server.ts 引别的名字算违规", "app/core/marketplace.server.ts", 'import { FakeNotifier } from "./fakes";', 1],
    ["marketplace.server.ts 经 fakes/instant-payment 放行 withInstantPayment（#693）", "app/core/marketplace.server.ts", 'import { withInstantPayment } from "./fakes/instant-payment";', 0],
    ["seed-demo.ts 不限名字", "app/db/seed-demo.ts", 'import { FakeClock, FakeNotifier, FakeSmsSender } from "../core/fakes";', 0],
    ["smoke-prod.ts 放行四个名字", "scripts/smoke-prod.ts", 'import {\n  FakeNotifier,\n  FakePaymentGateway,\n  FakeSmsSender,\n} from "../app/core/fakes";', 0],
    ["smoke-prod.ts 引 FakeClock 算违规", "scripts/smoke-prod.ts", 'import { FakeClock } from "../app/core/fakes";', 1],
    ["smoke-prod.ts 经 fakes/instant-payment 放行 withInstantPayment（#693）", "scripts/smoke-prod.ts", 'import { withInstantPayment } from "../app/core/fakes/instant-payment";', 0],
  ])("允许名单：%s", (_label, relPath, source, violationCount) => {
    expect(allowlistViolations(findFakesImports(relPath, source))).toHaveLength(violationCount);
  });
});
