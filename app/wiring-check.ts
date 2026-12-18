// 接线检查（#1489）：防「逻辑做完、没有入口」。两条静态扫描都只在源码文本上做
// 正则匹配，不解析、不执行（取舍见 #1489 票面的 Watch out：宁可假阴性，不做复杂
// 解析）：
// 1. Commands 接口（app/auth/commands.ts）的每个方法，至少被 app/routes 下一个
//    路由模块的非注释代码提到；
// 2. 路由表里的每个页面路由（模块有 export default），在 app/ 的站内代码里至少
//    有一处链接、表单 action、重定向或通知链接指向它。没有 export default 的是
//    资源路由（healthz、webhook、csv、photos、address-lookup、只做重定向的
//    *.index），由外部或浏览器直接请求，不检查。
// 例外写死在 COMMAND_EXEMPTIONS / PAGE_EXEMPTIONS，值是负责补入口的票号或永久
// 豁免的原因。豁免项一旦不再是缺口（命令已被调用、页面已有入口，或者名字根本
// 不存在）就报「过期」，逼着补入口的票合并时把该项删掉。
// 本模块只做纯函数、不读文件系统：读文件、列出扫描范围在 ./wiring-check.test.ts。
import { stripComments } from "./ui/raw-colors";

export type SourceFile = { file: string; source: string };

// 路由表条目的结构子集：app/routes.ts 里 index / route / layout 的返回值都满足，
// 本模块不依赖 @react-router/dev。
export type RouteConfigItem = {
  path?: string;
  file: string;
  index?: boolean;
  children?: RouteConfigItem[];
};

// 摊平后的路由：path 是站内路径（开头的 /，:param 原样保留），file 是路由模块。
export type RouteEntry = { path: string; file: string };

// 命令豁免名单：键是 Commands 接口的方法名，值是补入口的票号或永久豁免的原因。
// 带票号的项是已知的缺口：那张票合并时把对应的项删掉，不删会被下面的真实仓库用例
// 报成「已不是缺口」。
export const COMMAND_EXEMPTIONS: Readonly<Record<string, string>> = {
  // 质保：其余质保命令已有路由调用（发起 Claim / 确认 / 发起质保期
  // Dispute 在 Requester 的 Job 详情页，接受 / 拒绝 / 提交返修在 Worker
  // 的 Assignment 详情页，另派 / 取消另派在财务的 Claim 详情页，被另派
  // 的 Worker 提交返修在返修单页），超时由 advanceToNow 推进。直接
  // Guarantee 入口由 #1337 删除，不再补入口。
  guaranteeWarrantyClaim: "由 #1337 删除",
  // 质保期 Dispute 的裁决入口（Operator 详情页）由 #1338 接。
  submitWarrantyDisputeVerdict: "#1338",
  // Organization：入口由 #1478 接上。
  registerOrganization: "#1478",
  addOrganizationMember: "#1478",
  removeOrganizationMember: "#1478",
  setOrganizationMemberPaymentLimit: "#1478",
  revokeOrganizationMemberPaymentLimit: "#1478",
  listOrganizationJobs: "#1478",
  // Requester 的 Favorite / Block 名单：入口由 #1479 接上。
  listWorkerMarks: "#1479",
  // Worker Ban：下 Ban / 解除在列表页（#2014）；历史详情页由 #2015 接上。
  workerBanHistory: "#1939",
  // 永久豁免：路由不直接调用，各有原因。
  advanceToNow: "永久豁免：内部命令，由调度进程调用（app/scheduler-cli.ts），路由不调",
  getPayoutBatch:
    "永久豁免：路由经 app/operator/payout-batch.server.ts 的 loadFinancePayoutBatch 间接调用，路由模块里不直接出现",
  getJobContact: "永久豁免：只读查询，不产生业务效果；只有 scripts/smoke-prod.ts 的泄露检查（#802）在调",
  listOpenJobs: "永久豁免：只读查询，不产生业务效果；只有 scripts/smoke-prod.ts 的泄露检查（#802）在调",
};

// 页面豁免名单：键是路由表里的路径（含 :param），值是补入口的票号或永久豁免的原因。
export const PAGE_EXEMPTIONS: Readonly<Record<string, string>> = {
  "/dev/ui": "永久豁免：开发用的组件展示页，只在开发环境可见（生产构建下 404），直接输入地址打开",
  // Worker 列表页（#2013）：导航入口由 #1940 接上，#1940 合并时删掉这项。
  "/operator/workers": "#1940",
  // 质保期 Dispute 证据页（#2025）：Claim 详情页的入口由 #2026 接上，#2026 合并时删掉这项。
  "/operator/disputes/warranty/:claimId": "#2026",
};

const COMMANDS_INTERFACE = "export interface Commands {";
const INTERFACE_METHOD = /^  ([a-zA-Z]+)\(/gm;

// 接口块从 `export interface Commands {` 到其后第一个行首 `}`；块内只有方法成员
// （缩进两格、名字后紧跟括号）。先剔除注释：JSDoc 里的示例代码不能被当成接口的
// 结束或成员。stripComments 保留换行，行首锚点照常生效。
export function parseCommandNames(commandsSource: string): string[] {
  const code = stripComments(commandsSource);
  const start = code.indexOf(COMMANDS_INTERFACE);
  if (start < 0) return [];
  const bodyStart = start + COMMANDS_INTERFACE.length;
  const end = code.indexOf("\n}", bodyStart);
  if (end < 0) return [];
  return [...code.slice(bodyStart, end).matchAll(INTERFACE_METHOD)].map((match) => match[1]);
}

// 命令名按整词匹配：`commands.name(`、动态调用 `commands[intent]` 里的字符串
// "name" 都算。常见词（accept、reject、grab）在路由里作为别的标识符出现也会被
// 算成已调用，这种假阴性可以接受。
export function findUncalledCommands(
  names: readonly string[],
  routeSources: readonly SourceFile[],
  exempt: Readonly<Record<string, string>>,
): string[] {
  const code = routeSources.map((entry) => stripComments(entry.source)).join("\n");
  const gaps = names.filter((name) => !hasWord(code, name));
  return [
    ...gaps
      .filter((name) => !Object.hasOwn(exempt, name))
      .map(
        (name) => `命令 ${name} 没有任何路由调用：在某个路由模块里调用它，或加进 COMMAND_EXEMPTIONS 写明票号`,
      ),
    ...staleExemptions(exempt, gaps, "COMMAND_EXEMPTIONS"),
  ];
}

// 源码里是否出现这个整词（前后不是字母、数字、下划线）。
function hasWord(code: string, word: string): boolean {
  return new RegExp(`\\b${escapeRegExp(word)}\\b`).test(code);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 豁免项不对应任何缺口就是过期：命令已被调用、页面已有入口，或者名字根本不存在
// （改名、写错）。带上它的票号或原因，方便找到该删的那一项。gaps 是豁免之前的
// 全部缺口，否则登记了豁免的缺口会被当成「已不是缺口」。
function staleExemptions(
  exempt: Readonly<Record<string, string>>,
  gaps: readonly string[],
  listName: string,
): string[] {
  const stillGaps = new Set(gaps);
  return Object.keys(exempt)
    .filter((key) => !stillGaps.has(key))
    .map((key) => `豁免项 ${key}（${exempt[key]}）已不是缺口：从 ${listName} 删掉`);
}

// 条目自己的路径：index 路由取父级路径（没有父级就是 /）；layout 没有路径，返回 null。
function ownPath(item: RouteConfigItem, parentPath: string): string | null {
  if (item.index) return parentPath === "" ? "/" : parentPath;
  if (item.path === undefined) return null;
  if (item.path === "*") return "/*";
  return `/${item.path.replace(/^\//, "")}`;
}

export function listRouteEntries(config: readonly RouteConfigItem[], parentPath = ""): RouteEntry[] {
  const entries: RouteEntry[] = [];
  for (const item of config) {
    const path = ownPath(item, parentPath);
    if (path !== null) entries.push({ path, file: item.file });
    if (item.children === undefined) continue;
    // 子路由的前缀：layout 沿用父级路径；index 路由的 / 是完整路径，不是前缀。
    entries.push(...listRouteEntries(item.children, path === null || path === "/" ? parentPath : path));
  }
  return entries;
}

const HAS_PAGE_EXPORT = /^export\s+(?:default\b|\{[^}]*\bas\s+default\b[^}]*\}|\{\s*default\s*\}\s*from\b)/m;

export function findUnlinkedPages(
  pages: readonly RouteEntry[],
  routeSources: readonly SourceFile[],
  linkSources: readonly SourceFile[],
  exempt: Readonly<Record<string, string>>,
): string[] {
  const routeCode = new Map(routeSources.map((entry) => [entry.file, stripComments(entry.source)]));
  // 注释只剔一次：每个页面都要把全部源码扫一遍。
  const links = linkSources.map((entry) => ({ file: entry.file, code: stripComments(entry.source) }));
  const gaps: string[] = [];
  for (const page of pages) {
    // * 兜底路由没有自己的页面内容，不检查。
    if (page.path === "/*") continue;
    const module = routeCode.get(page.file);
    // 找不到模块源码时按页面路由处理：宁可多报，不让漏扫的文件悄悄跳过检查。
    if (module !== undefined && !HAS_PAGE_EXPORT.test(module)) continue;
    const pattern = linkPattern(page.path);
    const linked = links.some((entry) => entry.file !== page.file && pattern.test(entry.code));
    if (!linked) gaps.push(page.path);
  }
  return [
    ...gaps
      .filter((path) => !Object.hasOwn(exempt, path))
      .map(
        (path) => `页面 ${path} 没有站内入口：加一处链接、表单 action、重定向或通知链接，或加进 PAGE_EXEMPTIONS 写明票号`,
      ),
    ...staleExemptions(exempt, gaps, "PAGE_EXEMPTIONS"),
  ];
}

// 路由路径转成正则：静态段原样匹配，:param 只匹配模板插值 `${…}`（字符串拼接的路径
// 认不出来，报红时改成模板字符串）。开头必须有 /，结尾只允许 ?、#、引号或反引号，
// 所以更长的路径（/a/x/edit）不算指向 /a/:id。
function linkPattern(path: string): RegExp {
  const source = path
    .replace(/:[A-Za-z_][A-Za-z0-9_]*/g, "\u0000")
    .split("\u0000")
    .map(escapeRegExp)
    .join("\\$\\{[^}]+\\}");
  return new RegExp(`${source}(?=[?#"'\`])`);
}
