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
//    进程里不能起定时器，定时推进放独立调度进程 npm run scheduler，#560）；
// 6) app/ 与 scripts/ 的生产代码不整表读 Assignment（#3546）：查库次数不能
//    随全表数据量增长（#1101），改用 app/core/ports/assignment.ts 的
//    listAssignmentsFor* 窄查询端口；
// 7) app/ 与 scripts/ 的生产代码不整表读账本（#3578）：同样随全平台账目
//    数量增长（#1101），改用 app/core/ports/ledger.ts 的
//    listLedgerEntriesForJobs / listLedgerEntriesForAccounts 窄查询端口。
// 8) 按 Job 挑「当前 Assignment」不许用 .find(abandonedAt === undefined)
//    （#3640）：No-show 行不写 abandonedAt（两者互斥），这样挑行会拿到
//    已判 No-show 的旧行，改用 app/core/marketplace/shared.ts 的
//    currentAssignmentForJob。
// 9) 「三个列表不整表读」（#3624）：正向清单里的文件（发单方视角的
//    Job 列表的取数模块）不得出现 listJobs( 或 .listAll(——列表改成
//    服务端分页后查库次数不得随全表数据量增长（#3616）。
// 10) 「到期规则与奖金候选页不整表读」（#3615）：清单里的调度规则与
//     奖金候选取数模块不得出现 listJobs( 或 listLedgerEntries(，
//     bonus-candidates.server.ts 还不得出现 listAll(——第八轮量级下
//     整表读会拖垮调度空闲轮与奖金候选页，改用按状态 / 按单 / 按账户
//     的窄查询端口（#1101）。
// 11) 测试不按真实日历年算日期（#3859）：测试文件与 e2e/ 里不得出现
//     getFullYear() / getUTCFullYear() 直接 + / - 的写法——跨年、年末、
//     闰日会把日期推出业务上限（费率排期最多提前 366 天）或变成过去，
//     改用相对当前时刻的天数或固定时钟（e2e/support/dates.ts）。
// 12) 起生产 Web 服务只走自带入口 build/scheduler/web-server-cli.js（#3886，
//     #3988）：app/、scripts/、e2e/ 的非测试源码不再直接起
//     @react-router/serve——服务参数（keep-alive、backlog）只有入口里有
//     一处来源；例外只有 scripts/smoke-prod.ts 的 [4/12] 对照。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "./ui/raw-colors";

const appDir = fileURLToPath(new URL("./", import.meta.url));
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const scriptsDir = new URL("../scripts/", import.meta.url);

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

// 允许整表读 Assignment 的文件（#3546）：键为仓库根相对路径，以 / 结尾的键
// 按前缀匹配，其余精确匹配。新加豁免必须在这里写明理由。
const ASSIGNMENT_FULL_SCAN_EXEMPT = new Map<string, string>([
  [
    "app/db/seed-demo.ts",
    "演示种子数据：离线一次性跑的 seed 脚本（不在请求路径上），要按「已有演示数据的现状」补齐关联记录，数据量只有演示规模",
  ],
  [
    "app/core/ports/assignment.ts",
    "端口声明本身：listAssignments() 的方法签名就声明在这里，整表读的入口收敛在端口文件里才看得到全貌",
  ],
  [
    "app/db/postgres-repository.ts",
    "listAssignments 的 PostgreSQL 实现：窄查询（listAssignmentsFor*）也在这一个文件落地，实现文件里必然出现方法名",
  ],
  [
    "app/core/fakes/",
    "InMemory 替身只给测试用（由 app/no-fakes-in-production.test.ts 守住），内存数组整表读没有查库代价",
  ],
]);

// 允许整表读账本的文件（#3578）：键为仓库根相对路径，以 / 结尾的键
// 按前缀匹配，其余精确匹配。新加豁免必须在这里写明理由，并在调用处
// 加一行一致的注释。
const LEDGER_FULL_SCAN_EXEMPT = new Map<string, string>([
  [
    "app/core/ports/ledger.ts",
    "端口声明本身：listLedgerEntries() 的方法签名就声明在这里，整表读的入口收敛在端口文件里才看得到全貌",
  ],
  [
    "app/core/fakes/",
    "InMemory 替身只给测试用（由 app/no-fakes-in-production.test.ts 守住），内存数组整表读没有查库代价",
  ],
  [
    "app/db/postgres-repository.ts",
    "listLedgerEntries 的 PostgreSQL 实现：按单 / 按账户的窄查询（listLedgerEntriesForJobs / listLedgerEntriesForAccounts）也在这一个文件落地，实现文件里必然出现方法名",
  ],
  [
    "app/core/marketplace/payouts.ts",
    "打款计划与对账（ADR 0015）：建批前要按全平台账目算每位 Worker 的应付与 Recovery 扣回，运营对账读的是同一份账",
  ],
  [
    "app/core/marketplace/recovery-actions.ts",
    "listRecoveries 统计全平台 Recovery 余额（ADR 0012）：一次拿到所有 Worker 的待扣回金额，按单读要遍历全平台的单",
  ],
  [
    "app/core/warranty-claim.ts",
    "InMemoryWarrantyClaimStore / AtomicLedger：内存实现要在一次原子写入里读账本算该 Job 已赔合计；PG 路径走 guaranteeOccupiedForJob 按单读",
  ],
  [
    "app/db/seed-demo.ts",
    "演示种子数据：离线一次性跑的 seed 脚本（不在请求路径上），数据量只有演示规模",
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

// 整表读 Assignment 的调用（#3546）：只认调用写法。listAssignmentsForWorker(
// 这类窄查询名匹配不到（方法名后面跟的是字母不是括号）；
// shared.ts / disputes.ts 注释里的文字提及由去注释挡掉。
const ASSIGNMENT_FULL_SCAN = /\blistAssignments\s*\(/;

// 整表读账本的调用（#3578）：只认调用写法。listLedgerEntriesForJobs(
// / listLedgerEntriesForAccounts( 这类窄查询名匹配不到（方法名后面跟的是
// 字母不是括号）；端口、PG 实现与 fakes 里的方法声明照样命中，由豁免名单
// 放行——不收窄成只匹配 .listLedgerEntries(，否则 seed-demo 等处换个调用
// 写法就漏。shared / disputes 式注释提及由去注释挡掉。
const LEDGER_FULL_SCAN = /\blistLedgerEntries\s*\(/;

// 守卫范围照 app/no-fakes-in-production.test.ts 的 isGuarded：排除
// *-contract.ts（契约测试共享给各实现，repository-contract 里的
// listAssignments( 是测试辅助的调用）和 app/test/**（测试辅助）。
// fakes 不在这里排除——它是本约定的豁免名单条目，走
// ASSIGNMENT_FULL_SCAN_EXEMPT 的前缀匹配，豁免路径下的违规照样要挡。
function isFullScanGuarded(relPath: string): boolean {
  if (/-contract\.ts$/.test(relPath)) return false;
  if (relPath.startsWith("app/test/")) return false;
  return true;
}

// 豁免名单命中：键以 / 结尾的按前缀匹配，其余精确匹配（两条整表读约定共用）。
function isFullScanExempt(relPath: string, exempt: ReadonlyMap<string, string>): boolean {
  for (const key of exempt.keys()) {
    if (key.endsWith("/") ? relPath.startsWith(key) : relPath === key) return true;
  }
  return false;
}

// 递归列出目录下的 .ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs（排除 *.test.* /
// *.spec.*），返回仓库根相对、/ 分隔的路径。扩展名规则照
// app/no-fakes-in-production.test.ts：scripts/ 下有 .mjs 脚本（change-tier.mjs）。
function listSourceFilesUnder(dir: URL): string[] {
  return readdirSync(dir, { encoding: "utf8", recursive: true })
    .filter((entry) => /\.[cm]?[jt]sx?$/.test(entry) && !/\.(test|spec)\./.test(entry))
    .map((entry) => relative(repoRoot, fileURLToPath(new URL(entry, dir))).split(sep).join("/"));
}

// 整表读守卫要扫的文件：app/ 与 scripts/ 的非测试源码（appDir 传目录 URL）。
function listFullScanFiles(): Array<{ path: string; source: string }> {
  return [...listSourceFilesUnder(new URL("./", import.meta.url)), ...listSourceFilesUnder(scriptsDir)]
    .filter(isFullScanGuarded)
    .map((relPath) => ({ path: relPath, source: readFileSync(join(repoRoot, relPath), "utf8") }));
}

// 生产代码整表读 Assignment 的扫描（#3546）：入参是仓库根相对路径与源码全文，
// 返回违规条目。先去注释再逐行匹配——stripComments 保留换行，行号不错位
// （app/core/ports/assignment.ts 的块注释里就提到 listAssignments()）。
// 命中豁免名单的文件整份跳过。
function findAssignmentFullScans(relPath: string, source: string): string[] {
  if (isFullScanExempt(relPath, ASSIGNMENT_FULL_SCAN_EXEMPT)) return [];
  const violations: string[] = [];
  stripComments(source)
    .split("\n")
    .forEach((line, index) => {
      if (ASSIGNMENT_FULL_SCAN.test(line)) {
        violations.push(
          `${relPath}:${index + 1} — ${line.trim()}` +
            `。整表读 Assignment 的查库次数随全平台 Assignment 数量增长（#1101），` +
            `改用按状态 / 按工人的窄查询（app/core/ports/assignment.ts 的 listAssignmentsFor* 端口）。` +
            `确实必须整表读的，加进本测试的 ASSIGNMENT_FULL_SCAN_EXEMPT 并注明理由。`,
        );
      }
    });
  return violations;
}

// 生产代码整表读账本的扫描（#3578）：入参与返回值同 findAssignmentFullScans。
// 先去注释再逐行匹配——warranty-claim.ts 等处的注释里会提到方法名，
// stripComments 保留换行，行号不错位。命中豁免名单的文件整份跳过。
function findLedgerFullScans(relPath: string, source: string): string[] {
  if (isFullScanExempt(relPath, LEDGER_FULL_SCAN_EXEMPT)) return [];
  const violations: string[] = [];
  stripComments(source)
    .split("\n")
    .forEach((line, index) => {
      if (LEDGER_FULL_SCAN.test(line)) {
        violations.push(
          `${relPath}:${index + 1} — ${line.trim()}` +
            `。整表读账本的查库次数随全平台账目数量增长（#1101），` +
            `改用按单 / 按账户的窄查询（app/core/ports/ledger.ts 的 listLedgerEntriesForJobs / listLedgerEntriesForAccounts）。` +
            `确实必须整表读的，加进本测试的 LEDGER_FULL_SCAN_EXEMPT 并注明理由。`,
        );
      }
    });
  return violations;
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

describe("代码约定：生产代码不整表读 Assignment（#3546）", () => {
  it("app/ 与 scripts/ 的非测试源码不得出现 listAssignments(（豁免名单外）", () => {
    const files = listFullScanFiles();
    // 防扫描空过：真的扫到了文件，覆盖 scripts/；豁免名单里的文件都在扫描
    // 范围内（豁免是名单放行，不是没扫到）；契约测试辅助与 app/test/ 不在范围内。
    expect(files.length).toBeGreaterThan(0);
    expect(files.some((file) => file.path.startsWith("scripts/"))).toBe(true);
    const paths = files.map((file) => file.path);
    for (const key of ASSIGNMENT_FULL_SCAN_EXEMPT.keys()) {
      if (key.endsWith("/")) {
        expect(paths.some((p) => p.startsWith(key)), key).toBe(true);
      } else {
        expect(paths, key).toContain(key);
      }
    }
    expect(paths).not.toContain("app/core/repository-contract.ts");
    expect(paths.some((p) => p.startsWith("app/test/"))).toBe(false);
    expect(files.flatMap(({ path, source }) => findAssignmentFullScans(path, source))).toEqual([]);
  });

  it.each([
    {
      label: "豁免名单外的调用 → 违规，条目含路径行号与原文",
      path: "app/routes/demo.tsx",
      source: "const rows = await repo.listAssignments();",
      expected: [
        "app/routes/demo.tsx:1 — const rows = await repo.listAssignments();" +
          "。整表读 Assignment 的查库次数随全平台 Assignment 数量增长（#1101），" +
          "改用按状态 / 按工人的窄查询（app/core/ports/assignment.ts 的 listAssignmentsFor* 端口）。" +
          "确实必须整表读的，加进本测试的 ASSIGNMENT_FULL_SCAN_EXEMPT 并注明理由。",
      ],
    },
    {
      label: "行号按源码行算，缩进在条目里去掉",
      path: "app/core/marketplace/other.ts",
      source: "async function load() {\n  const rows =\n    await repo.listAssignments();\n}",
      expected: [
        "app/core/marketplace/other.ts:3 — await repo.listAssignments();" +
          "。整表读 Assignment 的查库次数随全平台 Assignment 数量增长（#1101），" +
          "改用按状态 / 按工人的窄查询（app/core/ports/assignment.ts 的 listAssignmentsFor* 端口）。" +
          "确实必须整表读的，加进本测试的 ASSIGNMENT_FULL_SCAN_EXEMPT 并注明理由。",
      ],
    },
    {
      label: "只在注释里出现（行注释与块注释）→ 不算",
      path: "app/routes/demo.tsx",
      source:
        "// 以前走 listAssignments() 全表扫\n/* listAssignments() 全表扫 */\nconst rows = 1;",
      expected: [],
    },
    {
      label: "listAssignmentsForWorker(（窄查询）→ 不算",
      path: "app/routes/demo.tsx",
      source: "const rows = await repo.listAssignmentsForWorker(workerId);",
      expected: [],
    },
    {
      label: "豁免精确路径（app/db/seed-demo.ts）→ 不算",
      path: "app/db/seed-demo.ts",
      source: 'const assigned = (await repo.listAssignments()).some((a) => a.status === "grabbed");',
      expected: [],
    },
    {
      label: "豁免前缀路径（app/core/fakes/ 子目录）→ 不算",
      path: "app/core/fakes/repository/assignment.ts",
      source: "async listAssignments(): Promise<Assignment[]> {\n    return this.assignments;\n}",
      expected: [],
    },
  ])("整表读扫描：$label", ({ path, source, expected }) => {
    expect(findAssignmentFullScans(path, source)).toEqual(expected);
  });
});

describe("代码约定：生产代码不整表读账本（#3578）", () => {
  it("app/ 与 scripts/ 的非测试源码不得出现 listLedgerEntries(（豁免名单外）", () => {
    const files = listFullScanFiles();
    // 防扫描空过：真的扫到了文件，覆盖 scripts/；豁免名单里的文件都在扫描
    // 范围内（豁免是名单放行，不是没扫到）；契约测试辅助与 app/test/ 不在范围内。
    expect(files.length).toBeGreaterThan(0);
    expect(files.some((file) => file.path.startsWith("scripts/"))).toBe(true);
    const paths = files.map((file) => file.path);
    for (const key of LEDGER_FULL_SCAN_EXEMPT.keys()) {
      if (key.endsWith("/")) {
        expect(paths.some((p) => p.startsWith(key)), key).toBe(true);
      } else {
        expect(paths, key).toContain(key);
      }
    }
    expect(paths).not.toContain("app/core/repository-contract.ts");
    expect(paths.some((p) => p.startsWith("app/test/"))).toBe(false);
    expect(files.flatMap(({ path, source }) => findLedgerFullScans(path, source))).toEqual([]);
  });

  it.each([
    {
      label: "豁免名单外的调用 → 违规，条目含路径行号与原文",
      path: "app/routes/demo.tsx",
      source: "const rows = await repo.listLedgerEntries();",
      expected: [
        "app/routes/demo.tsx:1 — const rows = await repo.listLedgerEntries();" +
          "。整表读账本的查库次数随全平台账目数量增长（#1101），" +
          "改用按单 / 按账户的窄查询（app/core/ports/ledger.ts 的 listLedgerEntriesForJobs / listLedgerEntriesForAccounts）。" +
          "确实必须整表读的，加进本测试的 LEDGER_FULL_SCAN_EXEMPT 并注明理由。",
      ],
    },
    {
      label: "行号按源码行算，缩进在条目里去掉",
      path: "app/core/marketplace/other.ts",
      source: "async function load() {\n  const rows =\n    await repo.listLedgerEntries();\n}",
      expected: [
        "app/core/marketplace/other.ts:3 — await repo.listLedgerEntries();" +
          "。整表读账本的查库次数随全平台账目数量增长（#1101），" +
          "改用按单 / 按账户的窄查询（app/core/ports/ledger.ts 的 listLedgerEntriesForJobs / listLedgerEntriesForAccounts）。" +
          "确实必须整表读的，加进本测试的 LEDGER_FULL_SCAN_EXEMPT 并注明理由。",
      ],
    },
    {
      label: "只在注释里出现（行注释与块注释）→ 不算",
      path: "app/routes/demo.tsx",
      source:
        "// 以前走 listLedgerEntries() 全表扫\n/* listLedgerEntries() 全表扫 */\nconst rows = 1;",
      expected: [],
    },
    {
      label: "listLedgerEntriesForJobs(（按单窄查询）→ 不算",
      path: "app/routes/demo.tsx",
      source: "const rows = await repo.listLedgerEntriesForJobs([jobId]);",
      expected: [],
    },
    {
      label: "listLedgerEntriesForAccounts(（按账户窄查询）→ 不算",
      path: "app/routes/demo.tsx",
      source: "const rows = await repo.listLedgerEntriesForAccounts([accountId]);",
      expected: [],
    },
    {
      label: "豁免精确路径（app/core/marketplace/payouts.ts）→ 不算",
      path: "app/core/marketplace/payouts.ts",
      source: "const ledgerEntries = await repo.listLedgerEntries();",
      expected: [],
    },
    {
      label: "豁免前缀路径（app/core/fakes/ 子目录）→ 不算",
      path: "app/core/fakes/repository/ledger.ts",
      source: "async listLedgerEntries(): Promise<LedgerEntry[]> {\n    return this.entries;\n}",
      expected: [],
    },
  ])("整表读账本扫描：$label", ({ path, source, expected }) => {
    expect(findLedgerFullScans(path, source)).toEqual(expected);
  });
});

// 「三个列表不整表读」的正向清单（#3624）：发单方视角的 Job 列表改成
// 服务端分页（#3616）后，清单里的文件不得再整表读——出现 listJobs(
// （整表读 Job）、.listAll(（整表读清单类数据）或 listOpenDisputes(
// （整表读质保 Dispute，#3627）即失败；分页窄读的 listOpenDisputesPage(
// 不在列（\s*\( 要求紧跟括号，Page( 不命中）。#3625（发单方个人 Job
// 列表）、#3627 往这份清单里加自己的文件，不加就不受守卫。
const LIST_NO_FULL_SCAN_FILES = new Map<string, string>([
  [
    "app/core/organization.ts",
    "企业 Job 列表（#3624）：listJobRowsPage 按 Requester 分页取本页 Job，不再整表读",
  ],
  [
    "app/routes/requester.jobs.tsx",
    "发单方 Job 列表（#3625）：listRequesterJobsPage 按发布主体合并分页取本页 Job，不再整表读",
  ],
  [
    "app/operator/disputes.ts",
    "运营 Dispute 列表（#3627）：listDisputeRowsPage 两段各按 limit/offset 取本页，不再整表读",
  ],
]);

const LIST_NO_FULL_SCAN =
  /\blistJobs\s*\(|\.listAll\s*\(|\blistOpenDisputes\s*\(/;

// 清单文件的整表读扫描（#3624）：入参是仓库根相对路径与源码全文，返回
// 违规条目「路径:行号 — 原文」。先去注释再逐行匹配（stripComments 保留
// 换行，行号不错位）；与两条整表读约定不同，这里只扫清单里的文件，
// 清单之外的文件（如 fakes、ports）本来就允许整表读。
function findListFullScans(relPath: string, source: string): string[] {
  const violations: string[] = [];
  stripComments(source)
    .split("\n")
    .forEach((line, index) => {
      if (LIST_NO_FULL_SCAN.test(line)) {
        violations.push(
          `${relPath}:${index + 1} — ${line.trim()}` +
            `。清单里的列表不整表读：查库次数不得随全表数据量增长（#1101），` +
            `改用分页 / 窄查询端口（如 listRequesterJobsPage / listPendingAcceptancePage / listOpenDisputesPage）。`,
        );
      }
    });
  return violations;
}

describe("代码约定：三个列表不整表读（#3624）", () => {
  it("清单里的文件都存在，且不出现 listJobs(、.listAll( 或 listOpenDisputes(", () => {
    // 防扫描空过：清单非空、文件都在盘上。
    expect(LIST_NO_FULL_SCAN_FILES.size).toBeGreaterThan(0);
    for (const [path, reason] of LIST_NO_FULL_SCAN_FILES) {
      expect(existsSync(join(repoRoot, path)), `${path}（${reason}）`).toBe(
        true,
      );
    }
    const violations = [...LIST_NO_FULL_SCAN_FILES.keys()].flatMap((path) =>
      findListFullScans(path, readFileSync(join(repoRoot, path), "utf8")),
    );
    expect(violations).toEqual([]);
  });

  it.each([
    {
      label: "repo.listJobs( → 违规，条目含路径行号与原文",
      source: "const jobs = await repo.listJobs();",
      expected: [
        "app/core/organization.ts:1 — const jobs = await repo.listJobs();" +
          "。清单里的列表不整表读：查库次数不得随全表数据量增长（#1101），" +
          "改用分页 / 窄查询端口（如 listRequesterJobsPage / listPendingAcceptancePage / listOpenDisputesPage）。",
      ],
    },
    {
      label: "x.listAll( → 违规",
      source: "const rows = await store.listAll();",
      expected: [
        "app/core/organization.ts:1 — const rows = await store.listAll();" +
          "。清单里的列表不整表读：查库次数不得随全表数据量增长（#1101），" +
          "改用分页 / 窄查询端口（如 listRequesterJobsPage / listPendingAcceptancePage / listOpenDisputesPage）。",
      ],
    },
    {
      label: "listOpenDisputes(（整表读质保 Dispute，#3627）→ 违规",
      source: "const disputes = await warrantyClaims.listOpenDisputes();",
      expected: [
        "app/core/organization.ts:1 — const disputes = await warrantyClaims.listOpenDisputes();" +
          "。清单里的列表不整表读：查库次数不得随全表数据量增长（#1101），" +
          "改用分页 / 窄查询端口（如 listRequesterJobsPage / listPendingAcceptancePage / listOpenDisputesPage）。",
      ],
    },
    {
      label: "listOpenDisputesPage(（分页窄读，#3627）→ 不算",
      source:
        "const page = await warrantyClaims.listOpenDisputesPage({ limit, offset });",
      expected: [],
    },
    {
      label: "listJobsByStatus(（窄查询）→ 不算",
      source: "const jobs = await repo.listJobsByStatus(status);",
      expected: [],
    },
    {
      label: "只在注释里出现（行注释与块注释）→ 不算",
      source:
        "// 以前走 listJobs() 全表扫\n/* store.listAll() 全表扫 */\nconst rows = 1;",
      expected: [],
    },
  ])("清单文件整表读扫描：$label", ({ source, expected }) => {
    expect(findListFullScans("app/core/organization.ts", source)).toEqual(
      expected,
    );
  });
});

// 按 Job 挑「当前 Assignment」的取行守卫（#3640）：`.find(` 的谓词只用
// abandonedAt === undefined 挑行就红——No-show 行不写 abandonedAt（两者
// 互斥，app/core/ports/assignment.ts），重新放出后旧 No-show 行还在，这样
// 挑到的是已判 No-show 的旧行（第八轮 LEDG-031：发单方确认验收 409）。
// 先去注释再折叠空白后整篇匹配——生产代码里 find( 的谓词几乎都跨行写。
const STALE_ASSIGNMENT_FIND =
  /\.find\((?:[^();]|\([^()]*\))*?abandonedAt === undefined/;

// 允许 `.find(` 谓词里出现 abandonedAt === undefined 的文件（#3640）：键为
// 仓库根相对路径，以 / 结尾的键按前缀匹配，其余精确匹配。新加豁免必须
// 在这里写明理由。
const STALE_ASSIGNMENT_FIND_EXEMPT = new Map<string, string>([
  [
    "app/core/marketplace/shared.ts",
    "currentAssignmentForJob 的实现本身：口径（abandonedAt === undefined 的行里取 seq 最大的一条）就定义在这里",
  ],
  [
    "app/core/fakes/",
    "InMemory 替身只给测试用（由 app/no-fakes-in-production.test.ts 守住），存储语义由替身自行定义",
  ],
  [
    'app/operator/job-detail.ts',
    "currentAssignment 的谓词另排除了 status !== \"withdrawn\"（No-show 行也是 withdrawn），不会取到 No-show 旧行",
  ],
  [
    "app/requester/cancel-settlement.ts",
    "问的是「有无活跃行」（.some 且同时排除 noShowAt），不承担按 Job 挑当前 Assignment 的职责",
  ],
  [
    "app/routes/worker.assignments.$assignmentId.tsx",
    "单行状态守卫：Assignment 已按 id / latest 取定，这里只判断这一行的状态，不是按 Job 挑行",
  ],
  [
    "app/core/marketplace/assignments.ts",
    "Assignment 事件流的过滤，不是按 Job 挑当前 Assignment",
  ],
  [
    "app/db/seed-demo.ts",
    "演示种子数据：离线一次性跑的 seed 脚本（不在请求路径上），按已有演示数据的现状补齐关联记录",
  ],
]);

function findStaleAssignmentFinds(relPath: string, source: string): string[] {
  if (isFullScanExempt(relPath, STALE_ASSIGNMENT_FIND_EXEMPT)) return [];
  const violations: string[] = [];
  const folded = stripComments(source).replace(/\s+/g, " ");
  for (const match of folded.matchAll(new RegExp(STALE_ASSIGNMENT_FIND.source, "g"))) {
    const snippet = match[0].length > 120 ? `${match[0].slice(0, 120)}…` : match[0];
    violations.push(
      `${relPath} — ${snippet}` +
        `。.find( 只用 abandonedAt === undefined 按 Job 挑 Assignment，会拿到已判 No-show 的旧行` +
        `（No-show 不写 abandonedAt，重新放出后旧行还在，#3640），` +
        `改用 app/core/marketplace/shared.ts 的 currentAssignmentForJob。` +
        `确实必须这样挑行的，加进本测试的 STALE_ASSIGNMENT_FIND_EXEMPT 并注明理由。`,
    );
  }
  return violations;
}

describe("代码约定：挑当前 Assignment 不许只用 abandonedAt === undefined（#3640）", () => {
  it("app/ 与 scripts/ 的非测试源码不得出现 .find(abandonedAt === undefined)（豁免名单外）", () => {
    const files = listFullScanFiles();
    // 防扫描空过：真的扫到了文件，覆盖 scripts/；豁免名单里的文件都在扫描
    // 范围内（豁免是名单放行，不是没扫到）；契约测试辅助与 app/test/ 不在范围内。
    expect(files.length).toBeGreaterThan(0);
    expect(files.some((file) => file.path.startsWith("scripts/"))).toBe(true);
    const paths = files.map((file) => file.path);
    for (const key of STALE_ASSIGNMENT_FIND_EXEMPT.keys()) {
      if (key.endsWith("/")) {
        expect(paths.some((p) => p.startsWith(key)), key).toBe(true);
      } else {
        expect(paths, key).toContain(key);
      }
    }
    expect(files.flatMap(({ path, source }) => findStaleAssignmentFinds(path, source))).toEqual([]);
  });

  it.each([
    {
      label: "action 里按 jobId 挑行（requester.jobs.$jobId.tsx 修复前的写法）→ 违规",
      path: "app/routes/requester.jobs.$jobId.tsx",
      source:
        "const assignment = assignments.find(\n" +
        "      (a) => a.jobId === job.id && a.abandonedAt === undefined,\n" +
        "    );",
      expectPath: true,
    },
    {
      label: "拉黑 / 收藏时挑接单工人（requester.workers.tsx 修复前的写法）→ 违规",
      path: "app/routes/requester.workers.tsx",
      source:
        "const assignment = access.assignments.find(\n" +
        "    (a) => a.jobId === jobId && a.abandonedAt === undefined,\n" +
        "  );",
      expectPath: true,
    },
    {
      label: "照片放行挑本单 Assignment（photos.tsx 修复前的写法）→ 违规",
      path: "app/routes/photos.tsx",
      source: "workerPhotoAccessFor(\n              repo,\n              job,\n              user,\n              onJob.find((a) => a.abandonedAt === undefined),\n            );",
      expectPath: true,
    },
    {
      label: "谓词另排除 withdrawn（job-detail.ts 的正确写法）→ 走豁免名单，不在非豁免文件里放行",
      path: "app/routes/demo.tsx",
      source:
        "assignments.find(\n" +
        "    (a) =>\n" +
        "      a.jobId === jobId &&\n" +
        "      a.abandonedAt === undefined &&\n" +
        '      a.status !== "withdrawn",\n' +
        "  );",
      expectPath: true,
    },
    {
      label: "currentAssignmentForJob( → 不算",
      path: "app/routes/demo.tsx",
      source: "const assignment = currentAssignmentForJob(assignments, job.id);",
      expectPath: false,
    },
    {
      label: ".some( 问有无活跃行（cancel-settlement.ts 的写法）→ 不算",
      path: "app/routes/demo.tsx",
      source:
        "const hasActiveAssignment = assignments.some(\n" +
        "    (a) =>\n" +
        "      a.jobId === job.id &&\n" +
        "      a.abandonedAt === undefined &&\n" +
        "      a.noShowAt === undefined,\n" +
        "  );",
      expectPath: false,
    },
    {
      label: "单行状态守卫（不按 Job 挑行）→ 不算",
      path: "app/routes/demo.tsx",
      source:
        "const cancelledByRequester =\n" +
        '    assignment.status === "withdrawn" &&\n' +
        '    job.status === "cancelled" &&\n' +
        "    assignment.abandonedAt === undefined;",
      expectPath: false,
    },
    {
      label: "只在注释里提及（行注释与块注释）→ 不算",
      path: "app/routes/demo.tsx",
      source:
        "// 以前走 .find((a) => a.abandonedAt === undefined)\n" +
        "/* onJob.find((a) => a.abandonedAt === undefined) */\n" +
        "const assignment = currentAssignmentForJob(onJob, job.id);",
      expectPath: false,
    },
    {
      label: "豁免精确路径（app/operator/job-detail.ts）→ 不算",
      path: "app/operator/job-detail.ts",
      source:
        "return assignments.find(\n" +
        "    (a) =>\n" +
        "      a.jobId === jobId &&\n" +
        "      a.abandonedAt === undefined &&\n" +
        '      a.status !== "withdrawn",\n' +
        "  );",
      expectPath: false,
    },
    {
      label: "豁免前缀路径（app/core/fakes/ 子目录）→ 不算",
      path: "app/core/fakes/repository/assignment.ts",
      source: "const row = this.assignments.find((a) => a.abandonedAt === undefined);",
      expectPath: false,
    },
  ])("挑行守卫扫描：$label", ({ path, source, expectPath }) => {
    const violations = findStaleAssignmentFinds(path, source);
    if (expectPath) {
      expect(violations).toHaveLength(1);
      expect(violations[0]).toContain(path);
      expect(violations[0]).toContain("currentAssignmentForJob");
    } else {
      expect(violations).toEqual([]);
    }
  });
});

// 「到期规则与奖金候选页不整表读」的正向清单（#3615 拆 6）：#3618–#3621
// 把调度空闲一轮要读的数据全部改成按状态 / 按单 / 按账户的窄查询后，
// 这些文件不得退回整表读——出现 listJobs( 或 listLedgerEntries( 即失败；
// bonus-candidates.server.ts 曾是清单里唯一还读一类账户全部历史的取数
// 模块（listLedgerEntriesForAccounts 读 GUARANTEE，#3863 起改为按月
// 窄读），连 listAll( 这种「全表不分型」的读法也不许有，所以只对它多挡
// 一条。#3578 的全仓整表读账本约定已经
// 挡了 listLedgerEntries(，这里再留一份清单是防以后有人把这些文件加进
// 那边的豁免名单（两边独立生效）。
const RULE_NO_FULL_SCAN_FILES = new Map<string, string>([
  [
    "app/core/job-expiry.ts",
    "Job 过期规则（#3618）：listOpenJobsStartingBy 按时间窗窄读 open 单、listLedgerEntriesForJobs 按单读分录",
  ],
  [
    "app/core/marketplace/expiry-reminder.ts",
    "过期前加价提醒规则（#3618）：listOpenJobsStartingBy(now + 提前量) 按时间窗窄读 open 单",
  ],
  [
    "app/core/payment-reconcile.ts",
    "待付款超时对账规则（#3618）：listJobsByStatus 只读 pendingPayment 单",
  ],
  [
    "app/core/new-job-push-rule.ts",
    "新 Job 推送规则（#3619）：listOpenJobsNotPushed（#3617 加的部分索引）只读待推单",
  ],
  [
    "app/core/open-phase-push-rule.ts",
    "开放阶段推送规则（#3619）：listOpenJobs 只读 open 单",
  ],
  [
    "app/core/auto-grab-rule.ts",
    "自动抢单规则（#3619）：listOpenJobs 只读 open 单，资格数据各自窄读",
  ],
  [
    "app/operator/bonus-candidates.server.ts",
    "奖金候选页取数（#3620）：listAssignmentsForBonusMonth 等窄读按月取数，不整表读 jobs / 账本 / disputes",
  ],
]);

// 只认调用写法：listOpenJobs(、listLedgerEntriesForJobs(、
// listLedgerEntriesForAccounts(、listJobsByStatus( 这类窄查询名后面跟的
// 是字母不是括号，匹配不到；注释里的文字提及由去注释挡掉。
const RULE_NO_FULL_SCAN = /\blistJobs\s*\(|\blistLedgerEntries\s*\(/;

// listAll( 只对 bonus-candidates.server.ts 多挡一条（见清单上方说明）。
const RULE_NO_LIST_ALL = /\blistAll\s*\(/;

// 清单文件的整表读扫描（#3615）：入参是仓库根相对路径与源码全文，返回
// 违规条目「路径:行号 — 原文」。先去注释再逐行匹配（stripComments 保留
// 换行，行号不错位）；与两条全仓整表读约定不同，这里只扫清单里的文件，
// 清单之外的文件（如 fakes、ports、requester.jobs.tsx）本来就不归它管，
// 传进来也直接放行。
function findRuleFullScans(relPath: string, source: string): string[] {
  if (!RULE_NO_FULL_SCAN_FILES.has(relPath)) return [];
  const violations: string[] = [];
  stripComments(source)
    .split("\n")
    .forEach((line, index) => {
      const hit =
        RULE_NO_FULL_SCAN.test(line) ||
        (relPath === "app/operator/bonus-candidates.server.ts" &&
          RULE_NO_LIST_ALL.test(line));
      if (hit) {
        violations.push(
          `${relPath}:${index + 1} — ${line.trim()}` +
            `。到期规则与奖金候选页不整表读（#3615）：查库次数不得随全表` +
            `数据量增长（#1101），改用按状态 / 按单 / 按账户的窄查询端口。`,
        );
      }
    });
  return violations;
}

describe("代码约定：到期规则与奖金候选页不整表读（#3615）", () => {
  it("清单里的文件都存在、都在扫描范围内，且不出现 listJobs( / listLedgerEntries( / listAll(", () => {
    // 防扫描空过：清单非空、文件都在盘上、也都落在 listFullScanFiles()
    // 的范围（app/ 与 scripts/ 的非测试源码）里——搬走文件或改成排除
    // 名单时，约定不能悄悄失效。
    expect(RULE_NO_FULL_SCAN_FILES.size).toBeGreaterThan(0);
    const scanned = new Set(listFullScanFiles().map((file) => file.path));
    for (const [path, reason] of RULE_NO_FULL_SCAN_FILES) {
      expect(existsSync(join(repoRoot, path)), `${path}（${reason}）`).toBe(
        true,
      );
      expect(
        scanned.has(path),
        `${path} 应在 listFullScanFiles() 的扫描范围内（${reason}）`,
      ).toBe(true);
    }
    const violations = [...RULE_NO_FULL_SCAN_FILES.keys()].flatMap((path) =>
      findRuleFullScans(path, readFileSync(join(repoRoot, path), "utf8")),
    );
    expect(violations).toEqual([]);
  });

  it.each([
    {
      label: "repo.listJobs( → 违规，条目含路径行号与原文",
      path: "app/core/job-expiry.ts",
      source: "const jobs = await repo.listJobs();",
      expected: [
        "app/core/job-expiry.ts:1 — const jobs = await repo.listJobs();" +
          "。到期规则与奖金候选页不整表读（#3615）：查库次数不得随全表" +
          "数据量增长（#1101），改用按状态 / 按单 / 按账户的窄查询端口。",
      ],
    },
    {
      label: "repo.listLedgerEntries( → 违规",
      path: "app/core/open-phase-push-rule.ts",
      source: "const entries = await repo.listLedgerEntries();",
      expected: [
        "app/core/open-phase-push-rule.ts:1 — const entries = await repo.listLedgerEntries();" +
          "。到期规则与奖金候选页不整表读（#3615）：查库次数不得随全表" +
          "数据量增长（#1101），改用按状态 / 按单 / 按账户的窄查询端口。",
      ],
    },
    {
      label: "store.listAll(（bonus-candidates.server.ts）→ 违规",
      path: "app/operator/bonus-candidates.server.ts",
      source: "const rows = await store.listAll();",
      expected: [
        "app/operator/bonus-candidates.server.ts:1 — const rows = await store.listAll();" +
          "。到期规则与奖金候选页不整表读（#3615）：查库次数不得随全表" +
          "数据量增长（#1101），改用按状态 / 按单 / 按账户的窄查询端口。",
      ],
    },
    {
      label: "listOpenJobs( / listLedgerEntriesForJobs(（窄查询）→ 不算",
      path: "app/core/job-expiry.ts",
      source:
        "const jobs = await repo.listOpenJobsStartingBy(now);\n" +
        "const entries = await repo.listLedgerEntriesForJobs(ids);",
      expected: [],
    },
    {
      label: "listLedgerEntriesForAccounts(（按账户的窄查询名）→ 不算",
      path: "app/operator/bonus-candidates.server.ts",
      source:
        "const entries = await sources.repo.listLedgerEntriesForAccounts(['GUARANTEE']);",
      expected: [],
    },
    {
      label: "listAll(（清单内非 bonus-candidates 文件）→ 不算",
      path: "app/core/auto-grab-rule.ts",
      source: "const rows = await store.listAll();",
      expected: [],
    },
    {
      label: "只在注释里出现（行注释与块注释）→ 不算",
      path: "app/core/payment-reconcile.ts",
      source:
        "// 以前走 listJobs() 全表扫\n/* repo.listLedgerEntries() 全表扫 */\nconst jobs: string[] = [];",
      expected: [],
    },
    {
      label: "清单外的文件 → 不算",
      path: "app/routes/requester.jobs.tsx",
      source: "const jobs = await repo.listJobs();",
      expected: [],
    },
  ])("清单文件整表读扫描：$label", ({ path, source, expected }) => {
    expect(findRuleFullScans(path, source)).toEqual(expected);
  });
});

// 测试按真实日历年算日期（#3859）：getFullYear() / getUTCFullYear() 后面
// 直接跟 + / -（含 `${new Date().getFullYear() + 1}-06-01` 这类模板串
// 插值——stripComments 保留字符串内容，模板串里的表达式照样扫到）。
// 只认「取年份再加减」这一种写法：getMonth() + 1 是格式化补位，不算。
const CALENDAR_YEAR_ARITHMETIC = /\bget(?:UTC)?FullYear\s*\(\s*\)\s*[+-]/;

// 确实需要按日历年加减的文件：按仓库根相对路径精确匹配，新增必须写明
// 为什么在任何日期运行都合法。
const CALENDAR_YEAR_ARITHMETIC_EXEMPT = new Map<string, string>([
  ["app/conventions.test.ts", "本约定自己的扫描样例（it.each 的 source 串）"],
  [
    "e2e/support/dates.ts",
    "e2e 日期 helper 本身（#3859）：calendarYearAhead 要求 years ≥ 2、isoDateYearsAhead 拒 02-29，结果比 UTC 当天至少晚一年，只给「晚于今天」即合法、没有上限的证件有效期用",
  ],
]);

// 要扫的文件：app/ 与 scripts/ 的 *.test.* / *.spec.*，以及 e2e/ 下全部
// 源码（spec 与 support 共用 helper 都算测试代码）。
function listTestFiles(): Array<{ path: string; source: string }> {
  const testsUnder = (dir: URL) =>
    readdirSync(dir, { encoding: "utf8", recursive: true })
      .filter((entry) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(entry))
      .map((entry) => relative(repoRoot, fileURLToPath(new URL(entry, dir))).split(sep).join("/"));
  const e2eDir = new URL("../e2e/", import.meta.url);
  const e2eFiles = readdirSync(e2eDir, { encoding: "utf8", recursive: true })
    .filter((entry) => /\.[cm]?[jt]sx?$/.test(entry))
    .map((entry) => relative(repoRoot, fileURLToPath(new URL(entry, e2eDir))).split(sep).join("/"));
  return [...testsUnder(new URL("./", import.meta.url)), ...testsUnder(scriptsDir), ...e2eFiles].map(
    (relPath) => ({ path: relPath, source: readFileSync(join(repoRoot, relPath), "utf8") }),
  );
}

function findCalendarYearArithmetic(relPath: string, source: string): string[] {
  if (CALENDAR_YEAR_ARITHMETIC_EXEMPT.has(relPath)) return [];
  const violations: string[] = [];
  stripComments(source)
    .split("\n")
    .forEach((line, index) => {
      if (!CALENDAR_YEAR_ARITHMETIC.test(line)) return;
      violations.push(
        `${relPath}:${index + 1} — ${line.trim()}` +
          "。测试不要按真实日历年加减拼日期（#3859）：跨年、年末 12 月、闰日 02-29" +
          " 会把日期推出业务上限（如费率排期最多提前 366 天）或变成过去。" +
          "受上限约束的用相对当前时刻的天数（e2e/support/dates.ts 的 isoDateDaysFromNow(n)，" +
          "或 new Date(Date.now() + n * 86_400_000)），单测用固定时钟（FakeClock / " +
          "vi.setSystemTime）；只要求「晚于今天」的证件有效期用 isoDateYearsAhead(years, \"MM-DD\")。" +
          "确有必要的，加进本测试的 CALENDAR_YEAR_ARITHMETIC_EXEMPT 并注明为什么任何日期运行都合法。",
      );
    });
  return violations;
}

describe("代码约定：测试不按真实日历年算日期（#3859）", () => {
  it("测试文件与 e2e/ 不得出现 getFullYear() / getUTCFullYear() ± N（豁免名单外）", () => {
    const files = listTestFiles();
    // 防扫描空过：扫到了 app 单测、e2e spec 与 e2e/support；豁免文件在范围内。
    const paths = files.map((file) => file.path);
    expect(paths).toContain("app/conventions.test.ts");
    expect(paths).toContain("e2e/main-flow-1-public-publish-org.spec.ts");
    for (const key of CALENDAR_YEAR_ARITHMETIC_EXEMPT.keys()) {
      expect(paths, key).toContain(key);
    }
    expect(files.flatMap(({ path, source }) => findCalendarYearArithmetic(path, source))).toEqual([]);
  });

  it.each([
    {
      label: "模板串里 getFullYear() + 1 拼日期（#3859 修复前的 main-flow 写法）→ 违规",
      path: "e2e/main-flow.spec.ts",
      source: "const effectiveDate = `${new Date().getFullYear() + 1}-06-01`;",
      violates: true,
    },
    {
      label: "getUTCFullYear() - 1 → 违规",
      path: "app/core/x.test.ts",
      source: "const lastYear = now.getUTCFullYear() - 1;",
      violates: true,
    },
    {
      label: "setFullYear(d.getFullYear() + 3) → 违规",
      path: "app/core/x.test.ts",
      source: "d.setFullYear(d.getFullYear() + 3);",
      violates: true,
    },
    {
      label: "只取年份不加减 → 不算",
      path: "app/core/x.test.ts",
      source: "expect(new Date().getFullYear()).toBeGreaterThan(2000);",
      violates: false,
    },
    {
      label: "getMonth() + 1 格式化补位 → 不算",
      path: "app/core/x.test.ts",
      source: "const mm = String(d.getMonth() + 1).padStart(2, '0');",
      violates: false,
    },
    {
      label: "相对天数 → 不算",
      path: "e2e/main-flow.spec.ts",
      source: "const d = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);",
      violates: false,
    },
    {
      label: "只在注释里出现 → 不算",
      path: "e2e/main-flow.spec.ts",
      source: "// 以前写 new Date().getFullYear() + 1\nconst x = 1;",
      violates: false,
    },
    {
      label: "豁免名单里的文件 → 不算",
      path: "e2e/support/dates.ts",
      source: "return new Date(Date.now()).getUTCFullYear() + years;",
      violates: false,
    },
  ])("日历年加减扫描：$label", ({ path, source, violates }) => {
    const found = findCalendarYearArithmetic(path, source);
    if (violates) {
      expect(found).toHaveLength(1);
      expect(found[0]).toMatch(new RegExp(`^${path.replace(/[.$]/g, "\\$&")}:1 — `));
      expect(found[0]).toContain("isoDateDaysFromNow");
    } else {
      expect(found).toEqual([]);
    }
  });
});

// 直接起旧入口 @react-router/serve 的写法（#3988）：join(ROOT, "node_modules",
// "@react-router", "serve", "bin.cjs") 的参数形式，或包目录下文件的路径
// （node_modules/@react-router/serve/bin.cjs）。不匹配 react-router-serve 这个
// 名字：smoke-prod.ts 的对照日志、标签里会写它。
const REACT_ROUTER_SERVE_ENTRY = /"@react-router",\s*"serve"|@react-router\/serve\//;

// 自带入口的构建产物（app/web-server-cli.ts 经 npm run build 打出来）在起服务
// 的 spawn 里只能这么写：相对仓库根的一条路径。
const WEB_SERVER_ENTRY_SPAWN = /join\(ROOT, "build", "scheduler", "web-server-cli\.js"\)/g;

// 唯一的例外：scripts/smoke-prod.ts 的 [4/12] 拿旧入口和新入口逐项对照
// （scripts/smoke-prod.test.ts 守着这个路径在它里面只出现一处）。
const REACT_ROUTER_SERVE_ENTRY_EXEMPT = new Map<string, string>([
  [
    "scripts/smoke-prod.ts",
    "[4/12] 的对照：有意起旧入口 react-router-serve，拿同一份构建和新入口逐项比较响应（#3987）",
  ],
]);

/**
 * 起生产 Web 服务的入口扫描（#3988）：入参是仓库根相对路径与源码全文，返回
 * 违规条目。先去注释再找（过时的注释由 #4030 另行清理，不算直接起旧入口）。
 */
function findReactRouterServeEntry(relPath: string, source: string): string[] {
  const reason = REACT_ROUTER_SERVE_ENTRY_EXEMPT.get(relPath);
  if (reason !== undefined) return [];
  const violations: string[] = [];
  stripComments(source)
    .split("\n")
    .forEach((line, index) => {
      if (!REACT_ROUTER_SERVE_ENTRY.test(line)) return;
      violations.push(
        `${relPath}:${index + 1} — ${line.trim()}` +
          "。不再直接起 @react-router/serve：它用 Node 默认的 keep-alive（约 6 秒关空闲连接），" +
          "和 ALB 的 idle_timeout 对不上（#3752）。起生产 Web 服务一律走自带入口" +
          ' join(ROOT, "build", "scheduler", "web-server-cli.js") ./build/server/index.js' +
          "，服务参数只有那里有一处来源（#3987）。确实要起旧入口做对照的，加进本测试的" +
          " REACT_ROUTER_SERVE_ENTRY_EXEMPT 并注明理由。",
      );
    });
  return violations;
}

describe("代码约定：起生产 Web 服务只走自带入口（#3886，#3988）", () => {
  it("app/、scripts/、e2e/ 的非测试源码不再直接起 @react-router/serve（豁免名单外）", () => {
    const files = [
      ...listSourceFilesUnder(new URL("./", import.meta.url)),
      ...listSourceFilesUnder(scriptsDir),
      ...listSourceFilesUnder(new URL("../e2e/", import.meta.url)),
    ].map((relPath) => ({ path: relPath, source: readFileSync(join(repoRoot, relPath), "utf8") }));
    // 防扫描空过：三个起服务的脚本和豁免文件都在范围内。
    const paths = files.map((file) => file.path);
    expect(paths).toContain("scripts/bench-worker-jobs.ts");
    expect(paths).toContain("scripts/bench-requester-lists.ts");
    expect(paths).toContain("e2e/run.ts");
    for (const key of REACT_ROUTER_SERVE_ENTRY_EXEMPT.keys()) {
      expect(paths, key).toContain(key);
    }
    expect(files.flatMap(({ path, source }) => findReactRouterServeEntry(path, source))).toEqual([]);
  });

  it("bench-worker-jobs（bench-grab 复用）、bench-requester-lists、e2e/run.ts 起服务走自带入口，并显式带 NODE_ENV=production", () => {
    // 入口不读也不设 NODE_ENV（react-router-serve 会替进程补成 production）：
    // 少了它，生产构建的服务进程里 isProduction() 不为真，压测 / e2e 跑的
    // 就不是生产行为。
    for (const relPath of [
      "scripts/bench-worker-jobs.ts",
      "scripts/bench-requester-lists.ts",
      "e2e/run.ts",
    ]) {
      const code = stripComments(readFileSync(join(repoRoot, relPath), "utf8"));
      expect(code.match(WEB_SERVER_ENTRY_SPAWN), relPath).toHaveLength(1);
      expect(code.match(/NODE_ENV: "production"/g) ?? [], relPath).not.toHaveLength(0);
    }
  });

  it.each([
    {
      label: "spawn 的参数里拼旧入口的路径 → 违规",
      path: "scripts/bench-worker-jobs.ts",
      source: 'spawn(node, [join(ROOT, "node_modules", "@react-router", "serve", "bin.cjs"), "./build/server/index.js"]);',
      violates: true,
    },
    {
      label: "写成包目录下的文件路径 → 违规",
      path: "e2e/run.ts",
      source: 'const entry = "node_modules/@react-router/serve/bin.cjs";',
      violates: true,
    },
    {
      label: "只在注释里提到旧入口 → 不算",
      path: "e2e/run.ts",
      source: '// #3987 前起的是 join(ROOT, "node_modules", "@react-router", "serve", "bin.cjs")\nspawn(node, ["x"]);',
      violates: false,
    },
    {
      label: "日志、标签里的 react-router-serve 名字 → 不算",
      path: "scripts/smoke-prod.ts",
      source: 'console.log("react-router-serve（#3987 对照用）");',
      violates: false,
    },
    {
      label: "起自带入口 → 不算",
      path: "scripts/bench-worker-jobs.ts",
      source: 'spawn(node, [join(ROOT, "build", "scheduler", "web-server-cli.js"), "./build/server/index.js"]);',
      violates: false,
    },
    {
      label: "豁免名单里的文件 → 不算",
      path: "scripts/smoke-prod.ts",
      source: 'const REACT_ROUTER_SERVE = join(ROOT, "node_modules", "@react-router", "serve", "bin.cjs");',
      violates: false,
    },
  ])("旧入口扫描：$label", ({ path, source, violates }) => {
    const found = findReactRouterServeEntry(path, source);
    if (violates) {
      expect(found).toHaveLength(1);
      expect(found[0]).toMatch(new RegExp(`^${path.replace(/[.$]/g, "\\$&")}:1 — `));
      expect(found[0]).toContain("不再直接起 @react-router/serve");
    } else {
      expect(found).toEqual([]);
    }
  });
});
