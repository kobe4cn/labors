// 代码约定守卫（#111，#89 验收标准 3），静态扫描源码，随 npm run test 一起跑：
// 1) app/routes/ 下导出 action 的路由必须调用同源检查 rejectCrossSitePost(
//    （PROJECT.md「安全与部署约定」：改状态的 POST 要校验同源）；
// 2) process.env.NODE_ENV 只能出现在 app/env.server.ts，别处一律用 isProduction()
//    （PROJECT.md「安全与部署约定」：判断生产环境只用 isProduction()）；
// 3) app/routes/ 里除 requester 自己的页面外不许直接读 Job（#203：地址裁剪
//    在 commandsFor 里做，绕过它就读到未裁剪的地址）；
// 4) app/routes/ 的 loader 返回值不许整体展开 Job（#203：白名单外的字段
//    一旦加进去就会原样下发）；
// 5) Web 入口（entry.server.tsx、root.tsx、app/routes/）不许引用调度器、
//    不许 setInterval(（PROJECT.md「安全与部署约定」：Web 服务多实例，
//    进程里不能起定时器，定时推进放独立调度进程 npm run scheduler，#560）。
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { relative } from "node:path";
import { describe, expect, it } from "vitest";

const appDir = fileURLToPath(new URL("./", import.meta.url));

// 确实不需要同源检查的路由：按相对路径精确匹配（不做前缀匹配，免得新路由被顺带放过）。
// 新增豁免必须在这里写明理由。
const SAME_ORIGIN_EXEMPT = new Map<string, string>([
  [
    "routes/payments.stripe.webhook.ts",
    "Stripe webhook（#860）：由 Stripe 服务器调用，不是浏览器表单，用 STRIPE_WEBHOOK_SECRET 的签名验证代替同源校验",
  ],
]);

// 允许直接读 Job 的路由（#203）：requester 自己的页面——本人发布的单
// 本来就看得到全部字段，不经过 jobViewFor 裁剪；Worker 的 Assignment 列表
// （#300）——查询门面只有 listOpenJobs（Grab 后的单不在内），本页从 Job
// 只取标题，行字段逐个下发（id / title / status），地址等其余字段不下发。
// 按相对路径精确匹配。
const JOB_READ_EXEMPT = new Map<string, string>([
  ["routes/requester.jobs.tsx", "requester 自己的页面：列表 loader 直接 repo.listJobs()"],
  ["routes/requester.jobs.$jobId.tsx", "requester 自己的页面：详情 loader 直接 repo.getJob()"],
  [
    "routes/requester.jobs.$jobId.pay.tsx",
    "requester 自己的付款页（#1011）：loader 只取 requesterId 对本人做 404 门禁，标题 / 描述 / 地址等 Job 字段一律不下发（页面只展示付款记录的金额）",
  ],
  [
    "routes/worker.assignments.tsx",
    "Worker 自己的 Assignment 列表（#300）：门面没有「全部状态 Job」的查询，只取标题且逐字段下发",
  ],
  [
    "routes/worker.earnings.tsx",
    "Worker 自己的收入页（#1706）：按单列表要有全部本人 Assignment 的标题与价格（门面没有「全部状态 Job」的查询），只逐字段下发 jobId / title / price / 资金状态，地址不下发",
  ],
  [
    "routes/operator.jobs.tsx",
    "Operator 只读核对页（#612）：jobViewFor 对 Operator 本来就返回整个 Job（app/core/job-view.ts:70），loader 逐字段下发",
  ],
  [
    "routes/photos.tsx",
    "照片读取路由的 Job 照片分支（#2266 / #2267）：按 job_photos 命中的 jobId 读 Job，只取 requesterId 与 status（Worker 分支要按状态挡终局状态、认 open）交给 canViewJobPhoto 判权，Job 字段一律不下发（响应只有照片字节），没有要按查看者裁剪的地址",
  ],
  [
    "routes/worker.warranty-repairs.$claimId.tsx",
    "被另派的 Worker 的返修单页（#1593）：他不是本单 Worker，commandsFor().getJob 会按 Service Area / 开放阶段判不可见而 404；loader 先校验返修单派给本人再读 Job，标题和城区（public 字段）之外，只在返修单 assigned / submitted 时按 repairAddressFor（#1596，ADR 0017「返修单被指派人」）下发主地址、按 repairDropoffFor（#1682）下发送货类的送达地址，结束后只给城区",
  ],
]);

const ACTION_EXPORT =
  /^\s*export\s+(?:async\s+)?function\s+action\b|^\s*export\s+const\s+action\b/;
// 只认带 process.env. 前缀或方括号取值的写法；注释里光写 NODE_ENV= 不算。
const NODE_ENV_ACCESS =
  /process\.env\.NODE_ENV\b|process\.env\[\s*["']NODE_ENV["']\s*\]/;
// Web 入口（#663）不许引用调度器、不许起定时器：调度器模块名和入口函数
// 名（scheduler-cli 引用打包产物、createAdvanceScheduler / startScheduler
// 是调度器入口），setInterval( 是在 Web 进程里挂定时器的最小写法。
// 点号和左括号要转义。
const WEB_ENTRY_SCHEDULER =
  /advance-scheduler|scheduler\.server|scheduler-cli|createAdvanceScheduler|startScheduler|setInterval\(/;
// 直接在 repository / marketplace 上读 Job 的调用（#203）。必须按调用对象
// 区分：commandsFor(...).getJob( 走了裁剪，不算违规，所以不能只匹配方法名。
const DIRECT_JOB_READ =
  /(?:\b(?:repo|marketplace)\b|getServerRepository\(\)|getServerMarketplace\(\))\s*\.\s*(?:getJob|listJobs|listOpenJobs)\s*\(/;
// loader 返回值整体展开 Job 的写法（#203）：...job / ...jobs 展开，或对象
// 字面量里以简写键（{ job }、{ lang, job }）与显式 job: 键塞进整个 Job。
// 简写只在花括号块里认：函数实参 requestorRows(id, jobs, ledger) 里的
// jobs 不是下发整个 Job；块内 job.id / jobs.map 这类逐字段访问也放行。
// 嵌套对象按层剥离后再检测，见 findJobShorthand。
const JOB_WHOLE_SPREAD = /\.\.\.jobs?\b/;
const BRACE_BLOCK = /\{[^{}]*\}/g;
const PAREN_GROUP = /\([^(){}]*\)/g;
const JOB_IN_BRACES = /[{,]\s*jobs?\s*(?:[,}:])/;

function listSourceFiles(subdir: string): string[] {
  const dir = new URL(subdir ? `./${subdir}/` : "./", import.meta.url);
  return readdirSync(dir, { encoding: "utf8", recursive: true })
    .filter((entry) => /\.(ts|tsx)$/.test(entry) && !/\.(test|spec)\./.test(entry))
    .map((entry) => fileURLToPath(new URL(entry, dir)));
}

function readLines(file: string): string[] {
  return readFileSync(file, "utf8").split("\n");
}

// 在代码里找对象字面量中以 job / jobs 为键整体塞进 Job 的写法，返回命中片段。
// 按层剥花括号：每轮先检测当前所有最内层块，再把它们收成不含花括号的占位符，
// 直到没有花括号为止。这样外层对象检测时内层已收起，
// { lang, job, labels: { a: 1 } } 这类套了一层对象的返回值也抓得到。
// 每轮检测前还要把不含括号的实参表收成 __ARGS__：剥到外层时函数体本身
// 也会成为最内层块，否则 f(id, jobs, ledger) 的实参会被误判成简写键。
// 含花括号的实参表（json({ job })）要等里面的块先检测、收起后才剥。
function collapseArgs(code: string): string {
  let prev: string;
  let next = code;
  do {
    prev = next;
    next = prev.replace(PAREN_GROUP, "__ARGS__");
  } while (next !== prev);
  return next;
}

function findJobShorthand(code: string): string | undefined {
  let rest = code;
  for (;;) {
    rest = collapseArgs(rest);
    const blocks = [...rest.matchAll(BRACE_BLOCK)];
    if (blocks.length === 0) return undefined;
    for (const block of blocks) {
      const found = block[0].match(JOB_IN_BRACES)?.[0];
      if (found !== undefined) return found;
    }
    rest = rest.replace(BRACE_BLOCK, "__BLOCK__");
  }
}

describe("代码约定：PROJECT.md「安全与部署约定」", () => {
  it("app/routes/ 导出 action 的路由必须调用 rejectCrossSitePost（改状态的 POST 要校验同源）", () => {
    const violations: string[] = [];
    for (const file of listSourceFiles("routes")) {
      const rel = relative(appDir, file);
      const lines = readLines(file);
      const actionLine = lines.findIndex((line) => ACTION_EXPORT.test(line));
      if (actionLine === -1 || SAME_ORIGIN_EXEMPT.has(rel)) continue;
      const callsCheck = lines.some((line) => line.includes("rejectCrossSitePost("));
      if (!callsCheck) {
        violations.push(
          `${rel}:${actionLine + 1} — 导出 action 但整个文件没调用同源检查 rejectCrossSitePost(` +
            `。PROJECT.md「安全与部署约定」：改状态的 POST 要校验同源。` +
            `确实不需要的，加进本测试的 SAME_ORIGIN_EXEMPT 并注明理由。`,
        );
      }
    }
    expect(violations).toEqual([]);
  });

  it("process.env.NODE_ENV 只出现在 app/env.server.ts（判断生产环境只用 isProduction()）", () => {
    const violations: string[] = [];
    for (const file of listSourceFiles("")) {
      const rel = relative(appDir, file);
      if (rel === "env.server.ts") continue;
      readLines(file).forEach((line, index) => {
        if (NODE_ENV_ACCESS.test(line)) {
          violations.push(
            `${rel}:${index + 1} — ${line.trim()}` +
              `。PROJECT.md「安全与部署约定」：判断生产环境只用 isProduction()（app/env.server.ts）。`,
          );
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("Web 入口不引用调度器、不起 setInterval（定时推进只在独立调度进程）", () => {
    // 注释也扫（#663 票面要求）：这约定挡的是「Web 入口文件里出现这类写法」
    // 本身——注释里留下 setInterval( 或调度器模块名，同样会把后来人引去
    // Web 入口起定时器。
    const violations: string[] = [];
    // listSourceFiles 只接受目录：entry.server.tsx、root.tsx 两个文件用
    // import.meta.url 单独拼路径。
    const webEntryFiles = [
      ...listSourceFiles("routes"),
      fileURLToPath(new URL("./entry.server.tsx", import.meta.url)),
      fileURLToPath(new URL("./root.tsx", import.meta.url)),
    ];
    for (const file of webEntryFiles) {
      const rel = relative(appDir, file);
      readLines(file).forEach((line, index) => {
        if (WEB_ENTRY_SCHEDULER.test(line)) {
          violations.push(
            `${rel}:${index + 1} — ${line.trim()}` +
              `。Web 入口（entry.server.tsx、root.tsx、app/routes/）不许引用调度器、` +
              `不许 setInterval(：Web 服务多实例部署，进程里不能起定时器，` +
              `定时推进放独立调度进程 npm run scheduler` +
              `（PROJECT.md「安全与部署约定」，#560）。`,
          );
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("app/routes/ 不直接读 Job，必须走 commandsFor（地址按查看者裁剪）", () => {
    const violations: string[] = [];
    for (const file of listSourceFiles("routes")) {
      const rel = relative(appDir, file);
      if (JOB_READ_EXEMPT.has(rel)) continue;
      readLines(file).forEach((line, index) => {
        if (DIRECT_JOB_READ.test(line)) {
          violations.push(
            `${rel}:${index + 1} — ${line.trim()}` +
              `。路由不许直接通过 repository / marketplace 读 Job（getJob / listJobs / listOpenJobs），` +
              `要走 commandsFor(...)：返回的地址才会按查看者裁剪（app/core/job-view.ts）。` +
              `确实是 requester 自己的页面等豁免场景，加进本测试的 JOB_READ_EXEMPT 并注明理由。`,
          );
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("app/routes/ 不整体展开 Job，loader 只能逐个列字段", () => {
    const violations: string[] = [];
    for (const file of listSourceFiles("routes")) {
      const rel = relative(appDir, file);
      // 注释行除外：去掉后把行拼回整段再匹配，跨行的简写（return {\n job,\n}）才抓得到。
      const code = readLines(file)
        .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
        .join("\n");
      const whole = code.match(JOB_WHOLE_SPREAD);
      if (whole) {
        violations.push(
          `${rel} — 出现「${whole[0]}」` +
            `。loader 返回值不能展开整个 Job（...job / ...jobs），` +
            `要下发哪些字段就逐个列（新字段未经 JOB_FIELD_ACCESS 分级时会原样下发）。`,
        );
      }
      const shorthand = findJobShorthand(code);
      if (shorthand !== undefined) {
        violations.push(
          `${rel} — 对象字面量里出现「${shorthand}」` +
            `。loader 返回值不能以 job / jobs 为键整体塞进 Job，要下发哪些字段就逐个列` +
            `（新字段未经 JOB_FIELD_ACCESS 分级时会原样下发）。`,
        );
      }
    }
    expect(violations).toEqual([]);
  });

  it.each([
    ["return { lang, job, labels: { a: 1 } }", true],
    ["return {\n  job,\n  x: { y },\n}", true],
    ["{ job: job }", true],
    ["requestorRows(id, jobs, ledger)", false],
    ["{ id: job.id, n: jobs.length }", false],
    ["function loader() {\n  const rows = f(id, jobs, ledger);\n  return { rows };\n}", false],
    ["return json({ job })", true],
    ["function loader() {\n  return { rows: f(g(id), jobs) };\n}", false],
  ])("整体展开 Job 的简写检测：%j → 违规 %s", (code, violates) => {
    expect(findJobShorthand(code) !== undefined).toBe(violates);
  });
});
