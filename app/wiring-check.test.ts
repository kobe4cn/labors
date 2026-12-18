// 接线检查（#1489）：防「逻辑做完、没有入口」。两条静态扫描，匹配逻辑在
// ./wiring-check 的纯函数里，这里负责读文件、列出扫描范围，再对真实仓库跑一遍：
// 1. Commands 接口（app/auth/commands.ts）的每个方法至少被一个路由模块提到；
// 2. 路由表里的每个页面路由（模块有 export default）在站内至少有一处链接、
//    表单 action、重定向或通知链接指向它。
// 例外写死在 wiring-check 的 COMMAND_EXEMPTIONS / PAGE_EXEMPTIONS，值是补入口的
// 票号或永久豁免的原因；豁免项不再是缺口时报「过期」，逼着补入口的票合并时删掉它
// （先例：no-fakes-in-production 的「FAKES_ALLOWED 里的文件都在扫描范围内」）。
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import routesConfig from "./routes";
import {
  COMMAND_EXEMPTIONS,
  PAGE_EXEMPTIONS,
  findUncalledCommands,
  findUnlinkedPages,
  parseCommandNames,
  listRouteEntries,
  type RouteEntry,
  type SourceFile,
} from "./wiring-check";

const appDir = fileURLToPath(new URL("./", import.meta.url));

// 递归列出 app/ 下的非测试源码（.ts / .tsx 等），file 是相对 app/ 的路径。
function listAppSources(): SourceFile[] {
  return readdirSync(appDir, { encoding: "utf8", recursive: true })
    .filter((entry) => /\.[cm]?[jt]sx?$/.test(entry) && !/\.(test|spec)\./.test(entry))
    .map((entry) => ({ file: entry.split(sep).join("/"), source: readFileSync(join(appDir, entry), "utf8") }));
}

// 命令调用只认路由模块：Commands 由路由的 loader / action 经 commandsFor 取得后调用。
function isRouteSource(file: string): boolean {
  return file.startsWith("routes/");
}

// 入口扫描范围：app/ 下的非测试源码，排除
// - routes.ts：路由表本身列了所有路径，算入口就等于没检查；
// - routes/dev.ui.tsx：开发用的组件总览页，链到所有页面；
// - test/**、i18n/**：测试辅助与文案字典；
// - wiring-check.ts：检查器自己，豁免名单里的路径就是字符串字面量。
function isLinkSource(file: string): boolean {
  if (file === "routes.ts" || file === "routes/dev.ui.tsx" || file === "wiring-check.ts") return false;
  return !file.startsWith("test/") && !file.startsWith("i18n/");
}

describe("parseCommandNames", () => {
  it("只取 Commands 接口块里的方法名：接口之外的同形写法、注释里的示例都不算", () => {
    const source = [
      "export interface Other {",
      "  lookALike(): void;",
      "}",
      "export interface Commands {",
      "  /** 发布 Job。 */",
      "  foo(input: string): Promise<void>;",
      "  /*",
      "  注释里的示例代码（行首不带 *）：行首的 } 会提前结束接口块，",
      "  lookALike( 会被当成方法，所以匹配前先剔除注释。",
      "}",
      "  */",
      "  bar(",
      "    id: string,",
      "  ): Promise<void>;",
      "}",
      "export function commandsFor(): Commands {",
      "  return { foo() {}, bar() {} };",
      "}",
    ].join("\n");
    expect(parseCommandNames(source)).toEqual(["foo", "bar"]);
  });

  it("源码里没有 Commands 接口时得到空名单", () => {
    expect(parseCommandNames("export type Commands = Record<string, never>;\n")).toEqual([]);
  });
});

describe("findUncalledCommands", () => {
  const names = ["foo", "bar"];
  const callsFoo: SourceFile = { file: "routes/a.tsx", source: "await commands.foo();" };
  const missing = "命令 bar 没有任何路由调用：在某个路由模块里调用它，或加进 COMMAND_EXEMPTIONS 写明票号";

  it("有定义、没有路由调用的命令报红，信息里给出命令名", () => {
    expect(findUncalledCommands(names, [callsFoo], {})).toEqual([missing]);
  });

  it("加进豁免名单后变绿", () => {
    expect(findUncalledCommands(names, [callsFoo], { bar: "#123" })).toEqual([]);
  });

  it("路由源码的注释里出现方法名不算调用", () => {
    const commented: SourceFile = {
      file: "routes/a.tsx",
      source: "// commands.bar() 以后再接上\n/* await commands.bar(); */\nawait commands.foo();",
    };
    expect(findUncalledCommands(names, [commented], {})).toEqual([missing]);
  });

  it("命令名前后紧挨着别的字符的不算调用这个命令", () => {
    const other: SourceFile = { file: "routes/a.tsx", source: "await commands.foo(); await commands.rebar(); await commands.barred();" };
    expect(findUncalledCommands(names, [other], {})).toEqual([missing]);
  });

  it("字符串字面量里的方法名算调用：commands[intent](…) 的动态调用", () => {
    const dynamic: SourceFile = {
      file: "routes/a.tsx",
      source: 'await commands.foo(); const intent = "bar"; await commands[intent]();',
    };
    expect(findUncalledCommands(names, [dynamic], {})).toEqual([]);
  });

  it("豁免项已不是缺口（命令已经有路由调用）时报红，信息里给出该项和票号", () => {
    const violations = findUncalledCommands(names, [{ ...callsFoo, source: `${callsFoo.source} await commands.bar();` }], {
      bar: "#123",
    });
    expect(violations).toEqual(["豁免项 bar（#123）已不是缺口：从 COMMAND_EXEMPTIONS 删掉"]);
  });

  it("豁免项根本不是 Commands 接口里的方法（改名或写错）时同样报红", () => {
    expect(findUncalledCommands(names, [callsFoo], { bar: "#123", baz: "#123" })).toEqual([
      "豁免项 baz（#123）已不是缺口：从 COMMAND_EXEMPTIONS 删掉",
    ]);
  });
});

describe("listRouteEntries", () => {
  it("把路由表摊平成站内路径：带路径的路由加开头的 /，index 路由取父级的路径，layout 本身没有路径", () => {
    const config = [
      { file: "routes/home.tsx", index: true },
      { path: "login", file: "routes/login.tsx" },
      {
        file: "routes/requester.tsx",
        children: [
          { path: "requester/jobs", file: "routes/requester.jobs.tsx" },
          { path: "requester/jobs/:jobId", file: "routes/requester.jobs.$jobId.tsx" },
        ],
      },
      { path: "a", file: "routes/a.tsx", children: [{ file: "routes/a.index.tsx", index: true }] },
      { path: "*", file: "routes/not-found.tsx" },
    ];
    expect(listRouteEntries(config)).toEqual([
      { path: "/", file: "routes/home.tsx" },
      { path: "/login", file: "routes/login.tsx" },
      { path: "/requester/jobs", file: "routes/requester.jobs.tsx" },
      { path: "/requester/jobs/:jobId", file: "routes/requester.jobs.$jobId.tsx" },
      { path: "/a", file: "routes/a.tsx" },
      { path: "/a", file: "routes/a.index.tsx" },
      { path: "/*", file: "routes/not-found.tsx" },
    ]);
  });
});

describe("findUnlinkedPages", () => {
  const pages: RouteEntry[] = [
    { path: "/a/:id", file: "routes/a.$id.tsx" },
    { path: "/a/new", file: "routes/a.new.tsx" },
    { path: "/healthz", file: "routes/healthz.ts" },
    { path: "/*", file: "routes/not-found.tsx" },
  ];
  const routeSources: SourceFile[] = [
    { file: "routes/a.$id.tsx", source: "export default function Page() { return null; }" },
    { file: "routes/a.new.tsx", source: "export default NewPage;" },
    { file: "routes/healthz.ts", source: "export async function loader() { return new Response('ok'); }" },
    { file: "routes/not-found.tsx", source: "export default NotFound;" },
  ];
  const noLinks: SourceFile[] = [{ file: "ui/shell.tsx", source: "export function Shell() { return null; }" }];
  const noEntry = (path: string) =>
    `页面 ${path} 没有站内入口：加一处链接、表单 action、重定向或通知链接，或加进 PAGE_EXEMPTIONS 写明票号`;
  const linksIn = (source: string): SourceFile[] => [{ ...noLinks[0], source }];

  it("没有入口的页面路由报红，信息里给出路由路径；资源路由和 * 兜底路由不报", () => {
    expect(findUnlinkedPages(pages, routeSources, noLinks, {})).toEqual([noEntry("/a/:id"), noEntry("/a/new")]);
  });

  it("模板插值指向动态段的链接算入口", () => {
    expect(findUnlinkedPages(pages, routeSources, linksIn('const to = `/a/${item.id}`; const n = "/a/new";'), {})).toEqual([]);
  });

  it("静态路径 /a/new 不算 /a/:id 的入口", () => {
    expect(findUnlinkedPages(pages, routeSources, linksIn('const n = "/a/new";'), {})).toEqual([noEntry("/a/:id")]);
  });

  it.each([
    { label: "开头没有 / 的相对路径", source: 'const to = "a/${item.id}";' },
    { label: "更长的路径", source: "const to = `/a/${item.id}/edit`;" },
    { label: "字符串拼接的路径（认不出来，报红时改成模板字符串）", source: 'const to = "/a/" + item.id;' },
    { label: "注释掉的链接", source: "{/* <Link to={`/a/${item.id}`} /> */}" },
    { label: "页面路由自己的文件里的重定向", source: "throw redirect(`/a/${params.id}`);", ownFile: true },
  ])("$label 不算 /a/:id 的入口", ({ source, ownFile }) => {
    const sources = ownFile
      ? [{ ...routeSources[0], source: `${routeSources[0].source} ${source}` }]
      : linksIn(source);
    expect(findUnlinkedPages(pages, routeSources, sources, {})).toEqual([noEntry("/a/:id"), noEntry("/a/new")]);
  });

  it.each([
    { label: "带查询串", source: 'const to = `/a/${item.id}?tab=1`; const n = "/a/new";' },
    { label: "带锚点", source: 'const to = `/a/${item.id}#top`; const n = "/a/new";' },
    { label: "静态路径只以字符串比较出现", source: 'const to = `/a/${item.id}`; const isNew = path === "/a/new";' },
  ])("$label 时算入口", ({ source }) => {
    expect(findUnlinkedPages(pages, routeSources, linksIn(source), {})).toEqual([]);
  });

  it("加进豁免名单后变绿", () => {
    expect(findUnlinkedPages(pages, routeSources, noLinks, { "/a/:id": "#123", "/a/new": "#123" })).toEqual([]);
  });

  it("豁免项已不是缺口（页面已有入口）时报红，信息里给出该项和票号", () => {
    const violations = findUnlinkedPages(pages, routeSources, linksIn('const to = `/a/${item.id}`; const n = "/a/new";'), {
      "/a/:id": "#123",
    });
    expect(violations).toEqual(["豁免项 /a/:id（#123）已不是缺口：从 PAGE_EXEMPTIONS 删掉"]);
  });

  it("路由模块用 export { … as default } 导出页面时同样算页面路由", () => {
    const reexported: SourceFile[] = [
      { file: "routes/healthz.ts", source: "function Page() { return null; }\nexport { Page as default };" },
    ];
    expect(findUnlinkedPages([pages[2]], reexported, noLinks, {})).toEqual([noEntry("/healthz")]);
  });

  it("找不到路由模块的源码时按页面路由处理（宁可多报，不漏报）", () => {
    const unknown = [{ path: "/x", file: "routes/x.mdx" }];
    expect(findUnlinkedPages(unknown, [], noLinks, {})).toEqual([noEntry("/x")]);
  });
});

describe("接线：Commands 接口的每个方法都有路由调用", () => {
  it("扫描 app/routes 的非测试源码，没有豁免名单之外的未调用命令，豁免名单里没有过期项", () => {
    const commands = parseCommandNames(readFileSync(join(appDir, "auth/commands.ts"), "utf8"));
    // 接口改名或挪走时会得到空名单、检查空过，所以先确认名单取到了。
    expect(commands).toContain("publishJob");
    expect(findUncalledCommands(commands, listAppSources().filter((entry) => isRouteSource(entry.file)), COMMAND_EXEMPTIONS)).toEqual([]);
  });

  it("质保命令里只有 guaranteeWarrantyClaim（直接 Guarantee 入口由 #1337 删除）、submitWarrantyDisputeVerdict 与 confirmWarrantyDisputeVerdict（两个 Operator 入口都由 #1338 接）留在豁免名单，其余质保命令（含 #1978 起接线的 raiseWarrantyDispute）只能靠路由调用", () => {
    const commands = parseCommandNames(readFileSync(join(appDir, "auth/commands.ts"), "utf8"));
    const warrantyCommands = commands.filter((name) => /Warranty/.test(name));
    // 接口改名时质保命令会一个都筛不出来、下面的断言空过，所以先确认筛到了。
    expect(warrantyCommands).toContain("guaranteeWarrantyClaim");
    expect(warrantyCommands).toContain("raiseWarrantyClaim");
    expect(warrantyCommands).toContain("raiseWarrantyDispute");
    expect(warrantyCommands).toContain("cancelWarrantyRepair");
    expect(warrantyCommands).toContain("submitWarrantyDisputeVerdict");
    expect(warrantyCommands).toContain("confirmWarrantyDisputeVerdict");
    // 入口缺了要补路由调用：靠往名单里加豁免来让上面的用例变绿，这里会变红。
    expect(
      warrantyCommands.filter((name) => Object.hasOwn(COMMAND_EXEMPTIONS, name)),
    ).toEqual([
      "guaranteeWarrantyClaim",
      "submitWarrantyDisputeVerdict",
      "confirmWarrantyDisputeVerdict",
    ]);
    expect(COMMAND_EXEMPTIONS.guaranteeWarrantyClaim).toBe("由 #1337 删除");
    expect(COMMAND_EXEMPTIONS.submitWarrantyDisputeVerdict).toBe("#1338");
    expect(COMMAND_EXEMPTIONS.confirmWarrantyDisputeVerdict).toBe("#1338");
  });
});

describe("接线：每个页面路由都有站内入口", () => {
  it("扫描 app/ 的非测试源码，没有豁免名单之外的无入口页面，豁免名单里没有过期项", () => {
    const sources = listAppSources();
    const pages = listRouteEntries(routesConfig);
    // 路由表的结构变了会摊出空名单、检查空过，所以先确认摊出了页面。
    expect(pages).toContainEqual({ path: "/requester/jobs/new", file: "routes/requester.jobs.new.tsx" });
    expect(
      findUnlinkedPages(
        pages,
        sources.filter((entry) => isRouteSource(entry.file)),
        sources.filter((entry) => isLinkSource(entry.file)),
        PAGE_EXEMPTIONS,
      ),
    ).toEqual([]);
  });
});

describe("isLinkSource：不算入口来源的文件", () => {
  it.each(["routes.ts", "routes/dev.ui.tsx", "test/malicious-inputs.ts", "i18n/terms.ts", "wiring-check.ts"])(
    "%s 不扫",
    (file) => {
      expect(isLinkSource(file)).toBe(false);
    },
  );

  it.each(["root.tsx", "ui/role-navs.ts", "notifications/notification-link.ts", "routes/worker.me.tsx", "routes/dev.ui.test.tsx"])(
    "%s 仍扫（最后一个是 *.test.tsx，由 listAppSources 排除）",
    (file) => {
      expect(isLinkSource(file)).toBe(true);
    },
  );
});
