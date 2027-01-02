// 主链路 e2e 第 4 段（共 4 段，#3974）：质保队列、签到定位、身份核验、审计。
// 原 main-flow.spec.ts 的第 328–387 条用例，顺序和断言未改。四个文件按字母序
// = 原来的用例顺序：main-flow-1-public-publish-org.spec.ts →
// main-flow-2-first-job-grab-chat.spec.ts → main-flow-3-4-core.spec.ts →
// 本文件。各文件都能在新库上单独跑；共用的手机号常量和 helper 在
// support/main-flow-shared.ts。整条主链路的说明见
// main-flow-3-4-core.spec.ts 文件头。
//
// 原来下面几个会话由前两段登好、本文件的用例直接复用；单独跑本文件时没有
// 前两段，由 beforeAll 登录（正文里「落在 /login 才补登录」留作兜底）。
import {
  expect,
  test,
  type Locator,
  type Page,
  type Request,
} from "@playwright/test";
import { PRESET_CATEGORIES } from "../app/core/category";
import { type Lang } from "../app/i18n";
import { assertCents } from "../app/core/money";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import type { GeoFix } from "../app/core/ports";
import {
  PostgresIdentityVerificationStore,
} from "../app/db/postgres-identity-verification-store";
import { PostgresNotifier } from "../app/db/postgres-notifier";
import { PostgresAuditLog } from "../app/db/postgres-audit-log";
import { shortId } from "../app/operator/short-id";
import { GUARANTEE_PAYOUT_MEMO_PREFIX } from "../app/core/guarantee-refund";
import { formatDayKey, localDayKey } from "../app/i18n/datetime";
import { nzLocalToUtc } from "../app/i18n/nz-time";
import { formatNzd } from "../app/i18n/money";
import { roundDistanceKm } from "../app/core/distance-rounding";
import { haversineKm } from "../app/core/geo";
import { lookupSuburb } from "../app/core/nz-suburbs";
import { tierForWorker } from "../app/core/tier";
import { decryptSensitiveText } from "../app/worker/bank-account-crypto.server";
import {
  advanceRefunds,
  e2ePhotoStore,
  moveJobStartToPast,
  moveJobStartToSoon,
  pool,
  rawRepo,
  repo,
  setJobCoords,
  warrantyClaims,
} from "./support/db";
import { cardOf, cell, rowsOf } from "./support/detail-rows";
import { resetFeeRateSchedules } from "../scripts/reuse-db";
import { pngSize, takeShot } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login, loginSoon, LOGIN_SOON_TIMEOUT_MS } from "./support/login";
import {
  REQUESTER_PHONE,
  WORKER_PHONE,
  WORKER2_PHONE,
  expectJobStatus,
  auditLogCount,
  openAuditLogFromNav,
  ledgerFinance,
  ledgerTotalsCard,
  ledgerTotalsRowCents,
  ledgerEntryCountOf,
} from "./support/main-flow-shared";
import { submitNativeForm } from "./support/native-form";
import { clickNav, waitForHydration } from "./support/navigation";
import {
  guaranteeColumnCents,
  guaranteeReconCard,
} from "./support/reconciliation";
import { fullPageScreenshot } from "./support/screenshot";
import {
  abandon,
  approveVariationE2e,
  cancelE2eJob,
  changeE2eJobPrice,
  acceptAssignment,
  acceptWarrantyClaim,
  checkIn,
  grab,
  grabAndCheckIn,
  PLACEHOLDER_JPEG_PHOTO,
  PLACEHOLDER_PHOTO,
  publishE2eJob,
  publishE2eJobInWindow,
  publishE2eJobWithOpenWindow,
  raiseE2eWarrantyDisputeWithPhoto,
  raiseWarrantyClaim,
  refuseWarrantyClaim,
  rejectVariation,
  proposeVariation,
  seedE2eOrganization,
  submitE2eCredential,
  submitEvidence,
  withdrawAfterRejectedVariation,
} from "./support/flow";
import { calendarYearAhead, isoDateYearsAhead } from "./support/dates";

/**
 * Requester 直接 POST 发起 Warranty Claim（#1685 票面：「Requester 直接
 * POST raiseWarrantyClaim」）。走页面所在 context 的 request（带同一份
 * 登录 cookie，页面须已打开站内地址），不跟随重定向：成功是 302 回详情页，被挡是 409 并重渲染
 * 本页、带「已有 Claim」的提示。
 */
async function postRaiseWarrantyClaim(
  page: Page,
  detailUrl: string,
  description: string,
): Promise<{ status: number; location: string | undefined; body: string }> {
  const response = await page.request.post(detailUrl, {
    form: { intent: "raiseWarrantyClaim", description },
    // 同浏览器的同源表单提交一样带上 Origin：构建里的 allowedActionOrigins
    // 校验没有 / 不匹配 Origin 的 action 请求会回 403。
    headers: { Origin: new URL(page.url()).origin },
    maxRedirects: 0,
  });
  return {
    status: response.status(),
    location: response.headers()["location"],
    body: await response.text(),
  };
}

/** 某个 Assignment 下全部 Claim 的 [id, status]，按发起先后（#1685）。 */
async function claimStatusesOf(
  assignmentId: string,
): Promise<Array<[string, string]>> {
  const { rows } = await pool.query<{ id: string; status: string }>(
    `select id, status from warranty_claims
      where assignment_id = $1
      order by raised_at, id`,
    [assignmentId],
  );
  return rows.map((row) => [row.id, row.status]);
}

/** 发起被挡（409 alreadyOpen）时页面上的提示（en）。 */
const ALREADY_OPEN_MESSAGE =
  "This job already has a Warranty Claim. Refresh to see its status.";

// #1620 的第三个 Worker：跑到整场最后，worker-1 名下未结的单已到 Tier
// 并发上限（#1177 用例占掉最后一个名额）、worker-2 又被 #898 的三次放弃
// 暂停抢单，两个共享会话都抢不了新单；照 role-home.spec 的写法用 repo
// 现建成 Worker（login 辅助的表单不带 role 字段，全新号码会停在登录页
// 的选角色一步）。号段按 logout.spec 的约定从 +64210000099 往下排，
// …000090–…000099 已被本文件与 role-home.spec 的现建账号占满（如
// …000097 是越权访问用例现建的 outsider Requester），从 …000089 接着排。
const WORKER3_PHONE = "+64210000089";

// #2541 身份核验状态页的专用号：现建的 Worker，没有任何核验记录。
const IV_STATUS_WORKER_PHONE = "+642100025410";

// #2519 抢单身份核验门槛的专用号：现建的 Worker，从未提交核验开始。
const IV_GRAB_WORKER_PHONE = "+642100025190";

// #2542 身份核验提交表单的专用号：现建的 Worker，没有任何核验记录。
const IV_SUBMIT_WORKER_PHONE = "+642100025420";

// #3321 身份照片按魔数判定的专用号：未提交的 Worker 与读照片的 Operator。
const IV_MAGIC_WORKER_PHONE = "+642100033210";

const IV_MAGIC_OPERATOR_PHONE = "+642100033211";

// #2520 抢单列表未核验横幅的专用号：未核验 Worker（rawRepo 现建，没有核验
// 记录）与已核验 Worker（repo 现建，自动附 verified 记录，同种子 worker-1
// 的 ensureSeedVerified；不复用 worker-1，避开它的 60 秒发码限频）。
const IV_BANNER_UNVERIFIED_PHONE = "+642100025200";

const IV_BANNER_VERIFIED_PHONE = "+642100025201";

// #2645 横幅不折行与「我的」页核验入口成组的专用号：未核验 Worker（rawRepo
// 现建，没有核验记录）。
const IV_BANNER_NOWRAP_PHONE = "+642100026450";

// #2592 Operator 身份核验审核队列的专用号：现建的 Worker（rawRepo，没有核验
// 记录，走 UI 提交一条待审核）与 general、finance 两档现建 Operator（不复用
// operator-1 / operator-2，避开它们在别的用例里的 60 秒发码限频）。
const IV_REVIEW_WORKER_PHONE = "+642100025920";

const IV_REVIEW_GENERAL_OPERATOR_PHONE = "+642100025921";

const IV_REVIEW_FINANCE_OPERATOR_PHONE = "+642100025922";

// #2664 重新提交标记的对照 Worker：rawRepo 现建、直接经 Store 提交一条待审
// 核验（从没被驳回），不登录。
const IV_REVIEW_OTHER_WORKER_PHONE = "+642100025923";

// #2593 Operator 审核通过的专用号：现建的 Worker（rawRepo，没有核验记录，
// 走 UI 提交一条待审核）与现建的 general Operator（不复用上面 #2592 的号，
// 避开 60 秒发码限频）。
const IV_APPROVE_WORKER_PHONE = "+642100025930";

const IV_APPROVE_OPERATOR_PHONE = "+642100025931";

// #2754 Operator 确认工作权利类型、录签证项的专用号：现建的 Worker（rawRepo，
// 没有核验记录，走 UI 提交开放工签）与现建的 general Operator。
const IV_WR_REVIEW_WORKER_PHONE = "+642100027540";

const IV_WR_REVIEW_OPERATOR_PHONE = "+642100027541";

// #2757 签证到期早于 Time Window 结束的抢单门槛专用号：现建的 Worker（rawRepo，
// 没有核验记录，经 Store 写一条开放工签的通过记录）。
const IV_VISA_GRAB_WORKER_PHONE = "+642100027570";

// #2644 两个标签页同时提交核验的专用号：现建的已核验 Worker（repo 现建，
// 自动附 verified 记录），不复用种子 worker，避开 60 秒发码限频。
const IV_TWO_TABS_WORKER_PHONE = "+642100026440";

// #2665 核验页「已通过」说明的专用号：现建的已核验 Worker（repo 现建，自动
// 附 verified 记录），不复用种子 worker，避开 60 秒发码限频。
const IV_VERIFIED_HINT_WORKER_PHONE = "+642100026650";

// #2753 工作权利提交的专用号：现建的已核验 Worker（repo 现建，自动附
// verified 记录、工作权利列为空），不复用种子 worker，避开 60 秒发码限频。
const IV_WORK_RIGHTS_WORKER_PHONE = "+642100027530";

// #2842 工作权利过期 / 缺失时核验页与「我的」页不再说可以接单的专用号：
// 现建的 Worker（rawRepo，没有核验记录，经 Store 写一条通过记录）。
const IV_WR_EXPIRED_WORKER_PHONE = "+642100028420";

const IV_WR_MISSING_WORKER_PHONE = "+642100028421";

// #3177 审计记录页的专用号：finance 与 general 两档现建 Operator（不复用
// operator-1 / operator-2，避开 60 秒发码限频）。
const AUDIT_LOG_FINANCE_OPERATOR_PHONE = "+642100031771";

const AUDIT_LOG_GENERAL_OPERATOR_PHONE = "+642100031772";

// #3105 组织侧补写审计的专用号：Organization 的 Member（现建、以组织身份
// 打回）与查看审计页的 general Operator（现建，避开 60 秒发码限频）。
const AUDIT_ORG_MEMBER_PHONE = "+642100031051";

const AUDIT_ORG_OPERATOR_PHONE = "+642100031052";

// #3421 无额度 Member 改价提示的专用号：现建、加进本场自建的 Organization
// 且不设 paymentLimitCents（没有发单 / 加价授权），避开 60 秒发码限频。
const NO_LIMIT_ORG_MEMBER_PHONE = "+642100034211";

// 同场的 Organization 管理员（现建，不复用 requester-1：用例自足，单跑也能登录）。
const NO_LIMIT_ORG_ADMIN_PHONE = "+642100034212";

// #3178 审计记录页筛选：专用 general Operator 与两个操作人（现建账号，
// 不复用种子号，避开 60 秒发码限频；按 id 挑行，不受库里别的记录影响）。
const AUDIT_FILTER_GENERAL_OPERATOR_PHONE = "+642100031781";

const AUDIT_FILTER_ACTOR_A = {
  id: "worker-3178a",
  phone: "+642100031782",
  role: "worker",
  displayName: "Audit Actor A",
} as const;

const AUDIT_FILTER_ACTOR_B = {
  id: "worker-3178b",
  phone: "+642100031783",
  role: "worker",
  displayName: "Audit Actor B",
} as const;

// #3104 运营配置写操作补写审计的专用 general Operator：现建账号，审计按
// 它的 userId 筛，不受主链路其他用例写的审计影响（也避开 60 秒发码限频）。
const CONFIG_AUDIT_OPERATOR_PHONE = "+642100031041";

// #3103 Category 与费率补写审计的专用 finance / general Operator：现建账号，
// 审计按 userId 筛，不受主链路其他用例影响（也避开 60 秒发码限频）。
const CATEGORY_AUDIT_FINANCE_PHONE = "+642100031031";

const CATEGORY_AUDIT_GENERAL_PHONE = "+642100031032";

// #3100 运营命令写审计的专用 Worker（rawRepo 现建，没有核验记录；不登录）。
const AUDIT_COMMANDS_WORKER_PHONE = "+642100031003";

/** 审计记录页上对象为某张 Warranty Claim、动作为给定文案的行（#3239）。
 *  七列依次是 时间 / 操作人 / 动作 / 数据主体 / 对象 / 范围 / 理由。对象
 *  列显缩短 id（#3306），这里用 app 同一个 shortId 折算。 */
function warrantyAuditRow(page: Page, claimId: string, actionLabel: string) {
  return page
    .getByRole("main")
    .getByRole("row")
    .filter({
      has: page.getByRole("cell", {
        name: `warrantyClaim ${shortId(claimId)}`,
        exact: true,
      }),
    })
    .filter({
      has: page.getByRole("cell", { name: actionLabel, exact: true }),
    });
}

test.describe.serial("主链路（4/4）：质保、定位、身份核验与审计", () => {
  let requesterPage: Page | undefined;
  let workerPage: Page | undefined;
  let worker2Page: Page | undefined;
  // Operator 会话：beforeAll 用 operator-1 登录（finance；普通 / 财务两档都能
  // 看，ADR 0006）。正文里要用别的 Operator 的用例自己换号登录。
  let operatorPage: Page | undefined;
  // #3007 运营 Job 资金流水页要 finance 权限的专用 finance Operator；登录在
  // support/main-flow-shared.ts 的 ledgerFinance 里（第一次用到时现建账号）。
  let ledgerFinancePage: Page | undefined;

  test.beforeAll(async ({ browser }) => {
    // 手建 context 要自己给 baseURL（config 的 use 只作用于默认 context）。
    requesterPage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    workerPage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    worker2Page = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    operatorPage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    ledgerFinancePage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();

    // hook 的时限从 hook 开始算（之后 test.setTimeout 不会重置）：先给足预算
    // 再登录。四个账号并行：连跑时有的账号刚在前一段登过，要等发码 60 秒
    // 限频的窗口，并行等才装得进一个 hook 的预算。
    test.setTimeout(LOGIN_SOON_TIMEOUT_MS);
    await Promise.all([
      loginSoon(requesterPage, REQUESTER_PHONE, "/requester/jobs"),
      loginSoon(workerPage, WORKER_PHONE, "/worker/jobs"),
      loginSoon(worker2Page, WORKER2_PHONE, "/worker/jobs"),
      loginSoon(operatorPage, "+64210000004", "/operator/jobs"),
    ]);
  });

  test.afterAll(async () => {
    await requesterPage?.context().close();
    await workerPage?.context().close();
    await worker2Page?.context().close();
    await operatorPage?.context().close();
    await ledgerFinancePage?.context().close();
  });

  // #1544（票面 Browser check 的沉淀）：运营的质保 Claim 队列与详情页（只
  // 读）。另建 Worker 与新单并排在 describe 最后：不用 worker-1 / worker-2，
  // 免得改坏前面 Payout、收入页与 Reliability 的断言；新造的 Job 与 Claim
  // 也不进前面用例的列表。Claim 直插表（写法照 #1048 用例）：
  // db:seed-demo 不造 Claim，队列只收 refused / timedOut / reassigned，这里
  // 插一张 refused。复用 beforeAll 登好的 operatorPage（operator-1，
  // finance；普通 / 财务两档都能看，ADR 0006，再登录会撞发码 60 秒限频）；
  // 单跑（-g 过滤）时前面用例被跳过，落在 /login 才补登录。#1545：改成
  // 从侧栏「Warranty claims」入口点进队列，断言入口顺序与当前项高亮。
  test("运营质保 Claim 队列与详情页（只读）：从侧栏点入并高亮、队列行、状态与说明原文，不存在的 Claim 404（#1544、#1545）", async () => {
    const claimWorker = await repo.createUser({
      phone: "+64210000161",
      role: "worker",
    });
    const job = await publishE2eJob("requester-1", "E2E warranty claim job");
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ('e2e-wc-refused-1', $1, $2, 'requester-1', $3,
          '{"text":"Tap still leaks","lang":"en"}'::jsonb, 'refused', now())`,
      [assignment.id, job.id, claimWorker.id],
    );

    const page = operatorPage!;
    // #1545（票面 Browser check）：从侧栏入口点进队列，不直接敲地址。先落
    // 到配置页（此刻当前项是 Settings）。
    await page.goto("/operator/categories");
    if (page.url().includes("/login")) {
      await login(page, "+64210000004", "/operator/categories");
      await page.goto("/operator/categories");
    }

    // 0. 侧栏入口唯一，排在 Dispute 之后、财务专属入口之前。两档 Operator
    //    都显示质保入口，payouts、recoveries 只在 finance 的侧栏里：整场跑
    //    时 operatorPage 已由 #1295 登成 operator-1（finance）；单跑（-g
    //    过滤）时它可能被同批单跑的别的用例登成 operator-2，所以按页头的
    //    权限标签选预期顺序——两种都是整表比对，不是按存在性过滤。
    const nav = page.getByRole("navigation", {
      name: "Operator main navigation",
    });
    const warrantyLink = nav.getByRole("link", {
      name: "Warranty claims",
      exact: true,
    });
    const settingsLink = nav.getByRole("link", {
      name: "Settings",
      exact: true,
    });
    await expect(warrantyLink).toHaveCount(1);
    await expect(warrantyLink).toHaveAttribute(
      "href",
      "/operator/warranty-claims",
    );
    const isFinance = await page
      .getByText("Finance", { exact: true })
      .isVisible();
    let expectedNav = [
      "/operator/jobs",
      "/operator/credentials",
      "/operator/identity",
      "/operator/disputes",
      "/operator/warranty-claims",
      "/operator/workers",
      "/operator/audit-log",
      "/operator/categories",
    ];
    if (isFinance) {
      expectedNav = [
        "/operator/jobs",
        "/operator/credentials",
        "/operator/identity",
        "/operator/disputes",
        "/operator/warranty-claims",
        "/operator/workers",
        "/operator/audit-log",
        "/operator/payouts",
        "/operator/recoveries",
        "/operator/reconciliation",
        "/operator/fee-rates",
        "/operator/categories",
      ];
    }
    await expect
      .poll(() =>
        nav.getByRole("link").evaluateAll((links) =>
          links.map((a) => a.getAttribute("href")),
        ),
      )
      .toEqual(expectedNav);
    await expect(settingsLink).toHaveCount(1);
    await expect(settingsLink).toHaveAttribute("aria-current", "page");

    // 点入口：地址变成队列页，当前项换成质保（侧栏里带 aria-current 的
    // 链接恰好一条），Settings 不再高亮。
    await warrantyLink.click();
    await expect(page).toHaveURL(/\/operator\/warranty-claims$/);
    await expect(warrantyLink).toHaveAttribute("aria-current", "page");
    await expect(nav.locator('a[aria-current="page"]')).toHaveCount(1);
    await expect(settingsLink).not.toHaveAttribute("aria-current", "page");

    // 1. 队列：表头五列；含本单标题的行恰好一行，五个单元格按列断言
    //    （Job 是指向详情页的标题链接、Requester、原 Worker、状态 Refused）。
    await expect(page.locator("table thead th")).toHaveText([
      "Job",
      "Requester",
      "Original Worker",
      "Status",
      "Raised",
    ]);
    const row = page
      .locator("table tbody tr")
      .filter({ hasText: "E2E warranty claim job" });
    await expect(row).toHaveCount(1);
    const cells = row.locator("td");
    await expect(cells).toHaveCount(5);
    const titleLink = cells.nth(0).getByRole("link", {
      name: "E2E warranty claim job",
    });
    await expect(titleLink).toHaveAttribute(
      "href",
      "/operator/warranty-claims/e2e-wc-refused-1",
    );
    await expect(cells.nth(1)).toHaveText("Requester 1");
    await expect(cells.nth(3)).toHaveText("Refused");

    // 2. 点标题链接进详情：URL 是本 Claim；说明显示原文「Tap still leaks」，
    //    原文语言 English，状态行 Refused。
    await titleLink.click();
    await expect(page).toHaveURL(
      /\/operator\/warranty-claims\/e2e-wc-refused-1$/,
    );
    await expect(
      page.locator("p", { hasText: "Tap still leaks" }),
    ).toHaveCount(1);
    const detailRow = (label: string) =>
      page.locator("dt", { hasText: new RegExp(`^${label}$`) }).locator("..");
    await expect(detailRow("Original language").locator("dd")).toHaveText(
      "English",
    );
    await expect(detailRow("Status").locator("dd")).toHaveText("Refused");
    // #1545：详情页 /operator/warranty-claims/<id> 下质保入口仍是当前项
    //（侧栏里带 aria-current 的链接仍恰好一条）。
    await expect(warrantyLink).toHaveAttribute("aria-current", "page");
    await expect(nav.locator('a[aria-current="page"]')).toHaveCount(1);

    // 3. 不存在的 Claim：404 错误页。
    const missing = await page.goto(
      "/operator/warranty-claims/does-not-exist",
    );
    expect(missing?.status()).toBe(404);
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
  });

  // WAR-035（#3328，票面 Browser check 3）：recoveryEscalated 的 Claim 进
  // 运营质保队列的默认「Pending」视图，状态列「Recovery of the refund
  // escalated」。现建一个 Worker，直插一张 recoveryEscalated 的 Claim
  //（写法照下面 #1690 的用例，Claim id 不撞）；不写账本，不影响后面 Payout
  // 的金额断言。复用 operatorPage，单跑时落在 /login 才补登录。
  test("运营质保队列默认 Pending 视图包含 recoveryEscalated 的 Claim，状态列「Recovery of the refund escalated」（#3328）", async () => {
    const worker = await repo.createUser({
      phone: "+64210033281",
      role: "worker",
    });
    const jobTitle = "E2E recovery escalated claim job";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ('e2e-wc-escalated-3328', $1, $2, 'requester-1', $3,
          '{"text":"Recovery escalated","lang":"en"}'::jsonb,
          'recoveryEscalated', now())`,
      [assignment.id, job.id, worker.id],
    );

    const page = operatorPage!;
    await page.goto("/operator/warranty-claims");
    if (new URL(page.url()).pathname === "/login") {
      await login(page, "+64210000004", "/operator/warranty-claims");
    }
    await expect(page).toHaveURL(/\/operator\/warranty-claims$/);
    // 默认视图是 Pending（没有 ?view=all）。
    await expect(
      page.getByRole("link", { name: "Pending", exact: true }),
    ).toHaveAttribute("aria-current", "page");

    const row = page.locator("table tbody tr").filter({ hasText: jobTitle });
    await expect(row).toHaveCount(1);
    await expect(row.locator("td").nth(3)).toHaveText(
      "Recovery of the refund escalated",
    );
  });

  // #1690（#1536 2/3，票面 Browser check 的沉淀）：质保队列与 Claim 详情
  // 页的名字改用共用 helper，按 displayName → 种子预置名 → 用户 id 取，不再
  // 显示「Unknown user」。现建一个非种子 Requester（没有显示名，id 是
  // uuid）和一个设了显示名的非种子 Worker，造一张 refused 的 Claim（写法
  // 照上面 #1544 的用例，Claim id 换一个不撞）。复用 operatorPage（两档
  // Operator 都能看质保页），单跑时落在 /login 才补登录。Claim 停在
  // refused、不另派，不写账本，不影响后面 Payout、收入页的金额断言。
  test("运营质保队列与 Claim 详情：Requester 无显示名显示 id、Worker 显示 displayName，没有 Unknown user（#1690）", async () => {
    const requester = await repo.createUser({
      phone: "+64210000983",
      role: "requester",
    });
    const worker = await repo.createUser({
      phone: "+64210000984",
      role: "worker",
    });
    await repo.updateUserDisplayName(worker.id, "Tama Wiremu");
    const jobTitle = "E2E warranty display name job";
    const job = await publishE2eJob(requester.id, jobTitle);
    const assignment = await grabAndCheckIn(worker.id, job.id);
    const claimId = "e2e-wc-names-1690";
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ($1, $2, $3, $4, $5,
          '{"text":"Hinge still squeaks","lang":"en"}'::jsonb, 'refused', now())`,
      [claimId, assignment.id, job.id, requester.id, worker.id],
    );

    const page = operatorPage!;
    await page.goto("/operator/warranty-claims");
    if (new URL(page.url()).pathname === "/login") {
      await login(page, "+64210000004", "/operator/warranty-claims");
    }
    await expect(page).toHaveURL(/\/operator\/warranty-claims$/);

    // 1. 队列：按标题找到唯一一行，Requester 列是 uuid 本身、原 Worker 列
    //    是显示名（按单元格断言，不在整页文本里搜字）。
    const row = page.locator("table tbody tr").filter({ hasText: jobTitle });
    await expect(row).toHaveCount(1);
    const cells = row.locator("td");
    await expect(cells).toHaveCount(5);
    await expect(cells.nth(1)).toHaveText(requester.id);
    await expect(cells.nth(2)).toHaveText("Tama Wiremu");
    const main = page.getByRole("main");
    await expect(main.getByText("Unknown user")).toHaveCount(0);

    // 2. 点标题进详情：Requester 一行是 uuid，原 Worker 一行是显示名。
    await cells
      .nth(0)
      .getByRole("link", { name: jobTitle, exact: true })
      .click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/warranty-claims/${claimId}$`),
    );
    const detailRow = (label: string) =>
      page.locator("dt", { hasText: new RegExp(`^${label}$`) }).locator("..");
    await expect(detailRow("Requester").locator("dd")).toHaveText(
      requester.id,
    );
    await expect(detailRow("Original Worker").locator("dd")).toHaveText(
      "Tama Wiremu",
    );
    await expect(main.getByText("Unknown user")).toHaveCount(0);
  });

  // #2270（#1623 拆 1/2，票面 Browser check 的沉淀）：DataTable 首列横滚
  // 固定。390×844 下质保队列表格比容器宽，滚到最右后首列 Job 那一格仍贴
  // 着容器左边缘、Status 与 Raised 列也在容器内；1280×800 下没有横向溢出，
  // 首列数据格的背景与第二列透出的页面底色一致。另建一个 Worker 造一张
  // refused 的 Claim（写法照上面 #1544 的用例，Claim id 换一个不撞），复用
  // operatorPage（两档 Operator 都能看质保页），单跑时落在 /login 才补登
  // 录；改了视口在 finally 里还原，不影响后面用例。
  test("运营质保队列在 390 宽横滚到最右时首列 Job 仍固定在左边缘，1280 宽下不溢出且首列背景与页面一致（#2270）", async () => {
    const worker = await repo.createUser({
      phone: "+64210000985",
      role: "worker",
    });
    const jobTitle = "E2E sticky first column job";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ('e2e-wc-sticky-2270', $1, $2, 'requester-1', $3,
          '{"text":"Door still sticks","lang":"en"}'::jsonb, 'refused', now())`,
      [assignment.id, job.id, worker.id],
    );

    const page = operatorPage!;
    const original = page.viewportSize();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/operator/warranty-claims");
      if (new URL(page.url()).pathname === "/login") {
        await login(page, "+64210000004", "/operator/warranty-claims");
      }
      await expect(page).toHaveURL(/\/operator\/warranty-claims$/);

      const tableWrap = page.locator(
        "div.overflow-auto.rounded-control.border.border-border",
      );
      await expect(tableWrap).toHaveCount(1);
      const row = page.locator("table tbody tr").filter({ hasText: jobTitle });
      await expect(row).toHaveCount(1);
      const firstCell = row.locator("td").nth(0);
      const headers = page.locator("table thead th");
      await expect(headers).toHaveText([
        "Job",
        "Requester",
        "Original Worker",
        "Status",
        "Raised",
      ]);
      // 390 下表格比容器宽（有横向溢出可滚）。
      await expect
        .poll(() => tableWrap.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeGreaterThan(0);

      // 滚到最右：scrollLeft 到顶（scrollWidth − clientWidth）。
      await tableWrap.evaluate((el) => {
        el.scrollLeft = el.scrollWidth;
      });
      await expect
        .poll(() =>
          tableWrap.evaluate(
            (el) => el.scrollWidth - el.clientWidth - el.scrollLeft,
          ),
        )
        .toBeLessThanOrEqual(1);

      // 首列表头和本行首格的左边缘仍贴着容器左内沿（±1px 亚像素舍入）；
      // 容器左边缘处点到的仍是首列格子（后面的列从它下面滑过）。
      const leftOf = (locator: Locator) =>
        locator.evaluate((el) => el.getBoundingClientRect().left);
      const wrapInnerLeft = await tableWrap.evaluate(
        (el) => el.getBoundingClientRect().left + el.clientLeft,
      );
      await expect
        .poll(() => leftOf(firstCell))
        .toBeCloseTo(wrapInnerLeft, 0);
      await expect
        .poll(() => leftOf(headers.nth(0)))
        .toBeCloseTo(wrapInnerLeft, 0);
      await expect(firstCell).toBeVisible();
      expect(
        await firstCell.evaluate((el) => {
          const box = el.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + 5, box.top + 5);
          return hit !== null && el.contains(hit);
        }),
      ).toBe(true);
      // Status、Raised 列在容器可视范围内。
      const wrapRight = await tableWrap.evaluate(
        (el) => el.getBoundingClientRect().left + el.clientLeft + el.clientWidth,
      );
      for (const index of [3, 4]) {
        const box = await headers.nth(index).evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return { left: rect.left, right: rect.right };
        });
        expect(box.left).toBeGreaterThanOrEqual(wrapInnerLeft - 1);
        expect(box.right).toBeLessThanOrEqual(wrapRight + 1);
      }
      // 首格背景不透明（不是 rgba(0, 0, 0, 0)），后面的列滑过时被盖住。
      expect(
        await firstCell.evaluate((el) => getComputedStyle(el).backgroundColor),
      ).not.toBe("rgba(0, 0, 0, 0)");

      // 1280×800：没有横向溢出；首列数据格背景与页面底色（第二列透明，
      // 透出 body 的底色）一致，没有边框和阴影。
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect
        .poll(() => tableWrap.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeLessThanOrEqual(0);
      await page.mouse.move(0, 0);
      const bodyBg = await page.evaluate(
        () => getComputedStyle(document.body).backgroundColor,
      );
      const firstStyle = await firstCell.evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          bg: style.backgroundColor,
          borderLeft: style.borderLeftWidth,
          borderRight: style.borderRightWidth,
          shadow: style.boxShadow,
        };
      });
      expect(firstStyle).toEqual({
        bg: bodyBg,
        borderLeft: "0px",
        borderRight: "0px",
        shadow: "none",
      });
      expect(
        await row
          .locator("td")
          .nth(1)
          .evaluate((el) => getComputedStyle(el).backgroundColor),
      ).toBe("rgba(0, 0, 0, 0)");
    } finally {
      if (original) {
        await page.setViewportSize(original);
      }
    }
  });

  // #2271（#1623 拆 2/2，照 #1623 的 Scenario）：Operator 从侧栏点进质保
  // 队列。390×844 下表格比容器宽，右侧出现渐隐提示；滚到最右后提示消失、
  // 首列 Job 格仍贴着容器左边缘、Status 与 Raised 列可见；1280×800 下放得下，
  // 不出提示。另建一个 Worker 造一张 Claim（写法照上面 #2270，id 与手机号
  // 换掉不撞），复用 operatorPage（发码 60 秒限频，单跑落在 /login 才补登
  // 录）；改了视口在 finally 里还原。
  test("运营质保队列 390 宽显示横滚提示、滚到最右后提示消失且首列固定，1280 宽不显示提示（#2271）", async () => {
    const worker = await repo.createUser({
      phone: "+64210000986",
      role: "worker",
    });
    const jobTitle = "E2E scroll hint job";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ('e2e-wc-hint-2271', $1, $2, 'requester-1', $3,
          '{"text":"Hinge squeaks","lang":"en"}'::jsonb, 'refused', now())`,
      [assignment.id, job.id, worker.id],
    );

    const page = operatorPage!;
    const original = page.viewportSize();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/operator/tiers");
      if (new URL(page.url()).pathname === "/login") {
        await login(page, "+64210000004", "/operator/tiers");
      }
      await expect(page).toHaveURL(/\/operator\/tiers$/);

      // 窄屏侧栏默认收起：点 ☰ 展开后从导航点进质保队列。
      const nav = page.getByRole("navigation", {
        name: "Operator main navigation",
      });
      await page.getByRole("button", { name: "Expand sidebar" }).click();
      await expect(nav).toBeVisible();
      await nav
        .getByRole("link", { name: "Warranty claims", exact: true })
        .click();
      await expect(page).toHaveURL(/\/operator\/warranty-claims$/);

      const tableWrap = page.locator(
        "div.overflow-auto.rounded-control.border.border-border",
      );
      await expect(tableWrap).toHaveCount(1);
      const row = page.locator("table tbody tr").filter({ hasText: jobTitle });
      await expect(row).toHaveCount(1);
      const firstCell = row.locator("td").nth(0);
      const headers = page.locator("table thead th");
      await expect(headers).toHaveText([
        "Job",
        "Requester",
        "Original Worker",
        "Status",
        "Raised",
      ]);
      await expect(headers.nth(0)).toBeVisible();
      await expect(firstCell).toBeVisible();

      // 滚动前：有横向溢出、在最左，提示由客户端测量后出现且唯一。
      const hint = page.getByTestId("table-scroll-hint");
      await expect
        .poll(() => tableWrap.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeGreaterThan(1);
      await expect(hint).toHaveCount(1);
      await expect(hint).toBeVisible();
      // 提示贴在滚动容器右侧（是容器的兄弟节点，不随内容滚走）。
      const wrapRect = async () =>
        tableWrap.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return {
            innerLeft: rect.left + el.clientLeft,
            innerRight: rect.left + el.clientLeft + el.clientWidth,
            right: rect.right,
          };
        });
      const before = await wrapRect();
      const hintRight = await hint.evaluate(
        (el) => el.getBoundingClientRect().right,
      );
      expect(Math.abs(hintRight - before.right)).toBeLessThanOrEqual(2);
      await fullPageScreenshot(page, "test-results/1623-390-before.png");

      // 滚到最右：scrollLeft 到顶后提示消失。
      await tableWrap.evaluate((el) => {
        el.scrollLeft = el.scrollWidth;
      });
      await expect
        .poll(() =>
          tableWrap.evaluate(
            (el) => el.scrollWidth - el.clientWidth - el.scrollLeft,
          ),
        )
        .toBeLessThanOrEqual(1);
      await expect(hint).toHaveCount(0);

      // 首列 Job 格仍贴着容器左内沿（±1px 亚像素舍入）。
      const after = await wrapRect();
      await expect
        .poll(async () => {
          const box = await firstCell.boundingBox();
          return box === null ? Infinity : Math.abs(box.x - after.innerLeft);
        })
        .toBeLessThanOrEqual(1);
      await expect(firstCell).toBeVisible();
      // Status、Raised 列在容器可视范围内。
      for (const index of [3, 4]) {
        await expect(headers.nth(index)).toBeVisible();
        const box = await headers.nth(index).evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return { left: rect.left, right: rect.right };
        });
        expect(box.left).toBeGreaterThanOrEqual(after.innerLeft - 1);
        expect(box.right).toBeLessThanOrEqual(after.innerRight + 1);
      }
      await fullPageScreenshot(page, "test-results/1623-390-after.png");

      // 1280×800 重新加载：表格放得下，不出提示，滚动容器 class 不变。
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.reload();
      // networkidle 等 JS 加载完、hydration 结束（同上面账号页用例的写法）：
      // 提示由水合后的 effect 测量决定，没水合时「没有提示」会空过。
      await page.waitForLoadState("networkidle");
      await expect(page).toHaveURL(/\/operator\/warranty-claims$/);
      await expect(tableWrap).toHaveCount(1);
      await expect(row).toHaveCount(1);
      await expect
        .poll(() => tableWrap.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeLessThanOrEqual(0);
      await expect(tableWrap).toHaveAttribute(
        "class",
        "overflow-auto rounded-control border border-border",
      );
      await expect(hint).toHaveCount(0);
      await fullPageScreenshot(page, "test-results/1623-1280.png");
    } finally {
      if (original) {
        await page.setViewportSize(original);
      }
    }
  });

  // #1570（#1486 拆 3/3，照 #1486 的 Scenario 从列表走到接受，票面
  // Browser check 的沉淀）：Requester 发起 Claim 后，worker-1 从导航进
  //「我的工单」，这一行带「质保待处理」徽章（对照行没有）；点进详情是
  // #1569 的返修区块，点「Accept repair」后变「Repair in progress」、
  // 按钮消失；回到列表徽章消失。徽章只按卡片断言，不断言「整页只有这
  // 一个」：整套跑时前面用例（#1542、#1569）会在 worker-1 别的单上留
  // Claim，全页的徽章数取决于跑到这儿时它们的状态。另造两张已验收的
  // 单，不复用主链路那张（2b 用例跑完它留着一张 accepted 的 Claim，同一
  // Assignment 至多一张未结束的 Claim，发不了新的）；排在 describe 最后，
  // 多出的 Payout 不影响前面收入 / Payout 页的断言。
  test("worker-1 从导航进「我的工单」看到质保待处理徽章，点进详情接受返修，回到列表徽章消失（#1570）", async () => {
    const job = await publishE2eJob(
      "requester-1",
      "E2E warranty list badge job",
    );
    // 整套跑到这里 worker-1 名下进行中的单已超过 newcomer 并发上限
    //（run.ts 放宽后的 10），worker-2 又已被 #898 暂停抢单：只在造这两张
    // 单期间把 newcomer 上限临时调高，造完立即按快照恢复（finally），
    // 不影响别的用例。
    const tierRulesBefore = await repo.listTierRules();
    await repo.saveTierRules(
      tierRulesBefore.map((rule) =>
        rule.tier === "newcomer"
          ? { ...rule, maxConcurrentAssignments: 100 }
          : rule,
      ),
    );
    let assignment: Awaited<ReturnType<typeof grabAndCheckIn>>;
    let controlAssignment: Awaited<ReturnType<typeof grabAndCheckIn>>;
    try {
      assignment = await grabAndCheckIn("worker-1", job.id);
      await submitEvidence("worker-1", assignment.id);
      await acceptAssignment("requester-1", assignment.id);
      // 对照：同样已验收、但没有 Claim 的单，列表里不该出徽章。
      const controlJob = await publishE2eJob(
        "requester-1",
        "E2E warranty list control job",
      );
      controlAssignment = await grabAndCheckIn("worker-1", controlJob.id);
      await submitEvidence("worker-1", controlAssignment.id);
      await acceptAssignment("requester-1", controlAssignment.id);
    } finally {
      await repo.saveTierRules(tierRulesBefore);
    }

    // Requester 在 Job 详情的质保区块发起 Claim（写法同 #1569 的用例）。
    const requester = requesterPage!;
    const requesterUrl = `/requester/jobs/${job.id}`;
    await requester.goto(requesterUrl);
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, requesterUrl);
    }
    const description = requester.getByLabel("What needs fixing");
    await expect(description).toBeVisible();
    await description.fill("The cabinet door will not close");
    await requester
      .getByRole("button", { name: "Request a Warranty Claim" })
      .click();
    await expect(
      requester.getByText("Waiting for Worker response", { exact: true }),
    ).toBeVisible();

    // Worker 从导航点「Assignments」进列表（不直接敲地址）。复用前面
    // 用例登好的 worker-1 会话（发码 60 秒限频）；单跑（-g 过滤）时前面
    // 用例被跳过，落在 /login 才补登录。
    const page = workerPage!;
    await page.goto("/worker/me");
    if (page.url().includes("/login")) {
      await login(page, WORKER_PHONE, "/worker/me");
      await page.goto("/worker/me");
    }
    const myAssignments = page
      .locator("nav[aria-label]")
      .getByRole("link", { name: "Assignments", exact: true });
    await myAssignments.click();
    await expect(page).toHaveURL(/\/worker\/assignments$/);

    // 1. 这一行的卡片恰好一张，带「质保待处理」徽章（卡内也恰好一个）；
    //    对照行的卡片恰好一张、没有徽章。
    const card = page.locator(
      `a[href="/worker/assignments/${assignment.id}"]`,
    );
    await expect(card).toHaveCount(1);
    const badge = card.getByTestId("warranty-pending-badge");
    await expect(badge).toHaveText("Warranty Claim pending");
    const controlCard = page.locator(
      `a[href="/worker/assignments/${controlAssignment.id}"]`,
    );
    await expect(controlCard).toHaveCount(1);
    await expect(
      controlCard.getByTestId("warranty-pending-badge"),
    ).toHaveCount(0);

    // zh-CN：同一行的徽章是「返修申请待处理」，英文文案不出现（看完切回
    // en，不把语言偏好漏给后面的用例）。
    const listUrl = "/worker/assignments";
    await switchLang(page, "zh-CN", listUrl);
    await expect(card).toHaveCount(1);
    await expect(badge).toHaveText("返修申请待处理");
    await expect(page.getByText("Warranty Claim pending")).toHaveCount(0);
    await switchLang(page, "en", listUrl);
    await expect(card).toHaveCount(1);
    await expect(badge).toHaveText("Warranty Claim pending");

    // 2. 点进这一行：详情页的返修区块（三级标题「Warranty Claim」恰好
    //    一个）显示说明、状态「Waiting for your response」和「Accept
    //    repair」「Refuse」两个按钮，各恰好一个。
    await card.click();
    await expect(page).toHaveURL(
      new RegExp(`/worker/assignments/${assignment.id}$`),
    );
    const blockTitle = page.getByRole("heading", {
      level: 3,
      name: "Warranty Claim",
      exact: true,
    });
    await expect(blockTitle).toHaveCount(1);
    const warrantyCard = blockTitle.locator("..");
    const claim = warrantyCard.getByRole("listitem");
    await expect(claim).toHaveCount(1);
    await expect(
      claim.getByText("The cabinet door will not close"),
    ).toBeVisible();
    await expect(
      claim.getByText("Waiting for your response", { exact: true }),
    ).toBeVisible();
    const accept = page.getByRole("button", { name: "Accept repair" });
    const refuse = page.getByRole("button", { name: "Refuse", exact: true });
    await expect(accept).toHaveCount(1);
    await expect(refuse).toHaveCount(1);

    // 3. 点「Accept repair」：状态变「Repair in progress」，两个按钮都消失。
    await accept.click();
    await expect(
      claim.getByText("Repair in progress", { exact: true }),
    ).toBeVisible();
    await expect(
      claim.getByText("Waiting for your response", { exact: true }),
    ).toHaveCount(0);
    await expect(accept).toHaveCount(0);
    await expect(refuse).toHaveCount(0);

    // 4. 从导航回到列表：这一行仍在（恰好一张，状态还是 Accepted），
    //    徽章不在了。
    await myAssignments.click();
    await expect(page).toHaveURL(/\/worker\/assignments$/);
    await expect(card).toHaveCount(1);
    await expect(card.getByText("Accepted", { exact: true })).toBeVisible();
    await expect(card.getByTestId("warranty-pending-badge")).toHaveCount(0);
  });

  // #1586（#1546 拆出的场景 e2e，票面 Browser check 的沉淀）：财务 Operator
  // 从侧栏「Warranty claims」进队列，打开一张 refused 的 Claim，在详情页
  // 另派 worker-2、返修费 NZ$50，再经弹窗确认取消。造数据照 #1544 用例
  //（另建 Worker 与新单、Claim 直插表，closed_at 留空），手机号、Job 标题、
  // Claim id 都换一套，不和它撞；取消后 Claim 回 Refused 由核心按 closedAt
  // 推导，用例不直接改库。被另派的只能是 worker-2：详情页按 common.user.*
  // 显示名字，只有它有展示名「Worker 2」且不是原 Worker（另派不看抢单暂停
  // 状态，#898 暂停过它也不碍事）。另派和取消都不写账本（返修费要等
  // Requester 确认返修才付，本用例走不到），排在 describe 最后不影响前面
  // Payout、收入页的金额断言。#1685：造数多验收一步（只动这张新单和现建
  // Worker 的账），另派期间 requester-1 直接 POST 发起被挡（409），取消
  // 另派后同一 POST 成功（302），这张单多一张 open 的 Claim。
  test("财务另派返修并取消另派：从侧栏进队列，另派 worker-2、NZ$50，再取消回到 Refused；同单另一张 Claim 挡着时不给另派表单、直接 POST 被挡（#1546、#1698）", async () => {
    const claimWorker = await repo.createUser({
      phone: "+64210000162",
      role: "worker",
    });
    const jobTitle = "E2E warranty reassign job";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    // 验收到 accepted（#1685）：后面要以 requester-1 在质保期内直接 POST
    // 发起，另派期间应被挡（409），取消另派后应能发起（302）。
    await submitEvidence(claimWorker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const claimId = "e2e-wc-refused-2";
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ($1, $2, $3, 'requester-1', $4,
          '{"text":"Drawer jams halfway","lang":"en"}'::jsonb, 'refused', now())`,
      [claimId, assignment.id, job.id, claimWorker.id],
    );

    // 复用 beforeAll 登好的 operatorPage（operator-1，finance；再登录会撞
    // 发码 60 秒限频）；单跑（-g 过滤）时前面用例被跳过，落在 /login 才补
    // 登录。另派和取消只归财务（ADR 0006）：已登录但页头不是 Finance 档位
    //（被同批单跑的别的用例登成 operator-2）时同样补登 operator-1。
    const page = operatorPage!;
    await page.goto("/operator/categories");
    const financeTag = page.getByText("Finance", { exact: true });
    if (page.url().includes("/login") || !(await financeTag.isVisible())) {
      await login(page, "+64210000004", "/operator/categories");
      await page.goto("/operator/categories");
    }
    await expect(financeTag).toBeVisible();

    // 1. 从侧栏点「Warranty claims」进队列（不直接敲地址）：按 Job 标题
    //    找到唯一一行，状态 Refused；点标题进详情，地址以本 Claim 结尾，
    //    页面标题「Warranty claim」恰好一个。
    const nav = page.getByRole("navigation", {
      name: "Operator main navigation",
    });
    const warrantyLink = nav.getByRole("link", {
      name: "Warranty claims",
      exact: true,
    });
    await expect(warrantyLink).toHaveCount(1);
    await warrantyLink.click();
    await expect(page).toHaveURL(/\/operator\/warranty-claims$/);

    const row = page.locator("table tbody tr").filter({ hasText: jobTitle });
    await expect(row).toHaveCount(1);
    const cells = row.locator("td");
    await expect(cells).toHaveCount(5);
    await expect(cells.nth(3)).toHaveText(/^Refused$/);
    const titleLink = cells.nth(0).getByRole("link", {
      name: jobTitle,
      exact: true,
    });
    await expect(titleLink).toHaveAttribute(
      "href",
      `/operator/warranty-claims/${claimId}`,
    );
    await titleLink.click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/warranty-claims/${claimId}$`),
    );
    const pageTitle = page.getByRole("heading", {
      name: "Warranty claim",
      exact: true,
    });
    await expect(pageTitle).toHaveCount(1);

    // 详情页的卡片取 h2 的父元素，卡内明细取直接挂在卡片下的 <dl>
    // （e2e/support/detail-rows.ts）。状态文案用整串比对（「Assigned」是
    //「Reassigned」的子串，子串比对分不出另派前后）。
    const claimRows = rowsOf(cardOf(page, "Claim"));
    const repairCard = cardOf(page, "Reassigned repair");
    const repairRows = rowsOf(repairCard);
    const assignFormTitle = cardOf(page, "Reassign repair");

    // 2. 另派前：Claim 卡状态 Refused，还没有返修单卡（同一个定位器在另派后
    //    断言恰好一个），财务专属的另派表单在。
    await expect(claimRows).toHaveCount(1);
    await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);
    await expect(repairCard).toHaveCount(0);
    await expect(assignFormTitle).toHaveCount(1);

    // 3. 另派：Worker id 填 worker-2、Repair fee 填 50，点「Reassign」。提交后
    //    回到同一地址；Claim 卡状态 Reassigned，返修单卡出现，状态 Assigned、
    //    Worker「Worker 2」、返修费「NZ$50.00」；另派表单消失。
    const reassign = page.getByRole("button", {
      name: "Reassign",
      exact: true,
    });
    await expect(reassign).toHaveCount(1);
    // #3329：先填一名被 Ban 的 Worker：字段下显示专用提示，不出现通用
    // 提示，Claim 仍是 Refused。
    const bannedWorkerId = `e2e-banned-${crypto.randomUUID()}`;
    await repo.createUser({
      id: bannedWorkerId,
      phone: `+6421${String(Date.now()).slice(-7)}`,
      role: "worker",
    });
    await repo.banWorker({
      workerId: bannedWorkerId,
      operatorId: "operator-1",
      reason: "e2e #3329",
      expiresAt: null,
      at: new Date(),
    });
    await page.getByLabel("Worker id", { exact: true }).fill(bannedWorkerId);
    await page.getByLabel("Repair fee (NZD)", { exact: true }).fill("50");
    await reassign.click();
    await expect(
      page.getByText("This Worker is currently banned and cannot be assigned."),
    ).toBeVisible();
    await expect(page.getByText("This Worker cannot be assigned.")).toHaveCount(0);
    await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);

    // #3448：返修费本身超过单 Job 上限（种子 Job 价格 120.00，上限
    // NZ$120.00，这张单还没有占用）：120.01 和 1000000 都走 store 的累计
    // 超额分支，返修费字段下显示带金额的剩余额度文案 NZ$120.00、不出
    // 通用金额文案；0 仍在 core 快速拒绝，只显示通用文案、不带金额。
    // 每次都被拒：Claim 仍是 Refused、没有返修单卡、这张单不多分录。
    const feeInput = page.getByLabel("Repair fee (NZD)", { exact: true });
    const overCapText = page.getByText(
      "The repair fee exceeds the remaining Guarantee allowance of NZ$120.00 for this job. Enter a smaller fee and submit again.",
      { exact: true },
    );
    const genericFeeText = page.getByText(
      "Enter a repair fee above NZ$0 that is no more than what is still available for this Job.",
      { exact: true },
    );
    const ledgerCount = async () =>
      (
        await pool.query<{ n: string }>(
          "select count(*)::text as n from ledger_entries where job_id = $1",
          [job.id],
        )
      ).rows[0]!.n;
    const ledgerBefore = await ledgerCount();
    for (const overCapFee of ["120.01", "1000000"]) {
      await page.getByLabel("Worker id", { exact: true }).fill("worker-2");
      await feeInput.fill(overCapFee);
      await reassign.click();
      await expect(overCapText).toBeVisible();
      await expect(feeInput).toHaveValue(overCapFee);
      await expect(feeInput).toHaveAttribute("aria-invalid", "true");
      await expect(genericFeeText).toHaveCount(0);
      await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);
      await expect(repairCard).toHaveCount(0);
    }
    await page.getByLabel("Worker id", { exact: true }).fill("worker-2");
    await feeInput.fill("0");
    await reassign.click();
    await expect(genericFeeText).toBeVisible();
    await expect(feeInput).toHaveValue("0");
    await expect(overCapText).toHaveCount(0);
    // 刷新后 Claim 仍是 Refused、没有返修单卡、错误清掉；库里也没动。
    await page.reload();
    await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);
    await expect(repairCard).toHaveCount(0);
    await expect(assignFormTitle).toHaveCount(1);
    await expect(genericFeeText).toHaveCount(0);
    await expect(overCapText).toHaveCount(0);
    expect(await claimStatusesOf(assignment.id)).toEqual([
      [claimId, "refused"],
    ]);
    expect(await ledgerCount()).toBe(ledgerBefore);

    await page.getByLabel("Worker id", { exact: true }).fill("worker-2");
    await page.getByLabel("Repair fee (NZD)", { exact: true }).fill("50");
    await reassign.click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/warranty-claims/${claimId}$`),
    );
    await expect(repairCard).toHaveCount(1);
    await expect(repairRows).toHaveCount(1);
    await expect(cell(claimRows, "Status")).toHaveText(/^Reassigned$/);
    await expect(cell(repairRows, "Status")).toHaveText(/^Assigned$/);
    await expect(cell(repairRows, "Worker")).toHaveText(/^Worker 2$/);
    await expect(cell(repairRows, "Repair fee")).toHaveText(/^NZ\$50\.00$/);
    await expect(assignFormTitle).toHaveCount(0);

    // 3b. #1685：Claim 是 reassigned 时 requester-1 直接 POST 发起 → 409，
    //     页面带「已有 Claim」的提示，库里这张单仍只有另派的这一张 Claim。
    //     复用登好的 requesterPage；单跑时落在 /login 才补登。
    const requester = requesterPage!;
    const requesterDetailUrl = `/requester/jobs/${job.id}`;
    await requester.goto(requesterDetailUrl);
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, requesterDetailUrl);
    }
    const blocked = await postRaiseWarrantyClaim(
      requester,
      requesterDetailUrl,
      "Drawer still jams",
    );
    expect(blocked.status).toBe(409);
    expect(blocked.body).toContain(ALREADY_OPEN_MESSAGE);
    expect(await claimStatusesOf(assignment.id)).toEqual([
      [claimId, "reassigned"],
    ]);

    // 4. 取消：入口按钮「Cancel reassignment」恰好一个（弹窗关着时不在
    //    可访问性树里，同名的确认按钮不算）→ 点它，弹窗可见，写明工单、
    //    Worker 与返修费；弹窗里确认、取消（Cancel）按钮各恰好一个，确认
    //    按钮限定在弹窗里找。
    const cancelEntry = page.getByRole("button", {
      name: "Cancel reassignment",
      exact: true,
    });
    await expect(cancelEntry).toHaveCount(1);
    await cancelEntry.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveCount(1);
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("heading", {
        name: "Cancel reassignment",
        exact: true,
      }),
    ).toHaveCount(1);
    const dialogRows = dialog.locator("dl");
    await expect(dialogRows).toHaveCount(1);
    await expect(cell(dialogRows, "Job")).toHaveText(jobTitle);
    await expect(cell(dialogRows, "Worker")).toHaveText(/^Worker 2$/);
    await expect(cell(dialogRows, "Repair fee")).toHaveText(/^NZ\$50\.00$/);
    const confirmCancel = dialog.getByRole("button", {
      name: "Cancel reassignment",
      exact: true,
    });
    await expect(confirmCancel).toHaveCount(1);
    await expect(
      dialog.getByRole("button", { name: "Cancel", exact: true }),
    ).toHaveCount(1);

    // 5. 在弹窗里确认：Claim 卡状态回到 Refused，返修单卡状态 Cancelled
    //    （Worker 与返修费不变）；先断言详情页标题唯一，再断言取消入口为 0。
    await confirmCancel.click();
    await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);
    await expect(cell(repairRows, "Status")).toHaveText(/^Cancelled$/);
    await expect(cell(repairRows, "Worker")).toHaveText(/^Worker 2$/);
    await expect(cell(repairRows, "Repair fee")).toHaveText(/^NZ\$50\.00$/);
    await expect(pageTitle).toHaveCount(1);
    await expect(
      page.getByRole("button", {
        name: "Cancel reassignment",
        exact: true,
      }),
    ).toHaveCount(0);

    // 6. #1685：取消另派（Claim 回到 refused）后，同一 POST 发起成功：302
    //    回详情页，库里多一张 open 的新 Claim；详情页质保区块列出两条，
    //    新的那条在上、状态「Waiting for Worker response」。
    const raised = await postRaiseWarrantyClaim(
      requester,
      requesterDetailUrl,
      "Drawer still jams",
    );
    expect(raised.status).toBe(302);
    expect(raised.location).toBe(requesterDetailUrl);
    const claimsAfterCancel = await claimStatusesOf(assignment.id);
    expect(claimsAfterCancel).toHaveLength(2);
    expect(claimsAfterCancel[0]).toEqual([claimId, "refused"]);
    expect(claimsAfterCancel[1]?.[1]).toBe("open");
    await requester.reload();
    const requesterClaims = requester
      .getByRole("heading", { level: 2, name: "Warranty", exact: true })
      .locator("..")
      .getByRole("listitem");
    await expect(requesterClaims).toHaveCount(2);
    await expect(
      requesterClaims
        .nth(0)
        .getByText("Waiting for Worker response", { exact: true }),
    ).toBeVisible();
    await expect(
      requesterClaims.nth(0).getByText("Drawer still jams", { exact: true }),
    ).toBeVisible();

    // 7. #1698（票面 Browser check）：此时这张 refused 的 Claim 同单上有一张
    //    open 的新 Claim 挡着。财务重开详情页：另派表单卡为 0，Claim 卡仍
    //    唯一（否定断言前先断言所在页面渲染完）；说明文案恰好一段，
    //    「Open that claim」链接指向那张 open 的 Claim。
    const openClaimId = claimsAfterCancel[1]?.[0];
    expect(openClaimId).toBeDefined();
    const blockedMessage =
      "Another warranty claim on this job is still in progress. Finish it before reassigning the repair.";
    await page.reload();
    await expect(pageTitle).toHaveCount(1);
    await expect(claimRows).toHaveCount(1);
    await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);
    await expect(assignFormTitle).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Reassign", exact: true }),
    ).toHaveCount(0);
    const blockedNote = page.getByText(blockedMessage, { exact: true });
    await expect(blockedNote).toHaveCount(1);
    await expect(blockedNote).toBeVisible();
    const blockingLink = page.getByRole("link", {
      name: "Open that claim",
      exact: true,
    });
    await expect(blockingLink).toHaveCount(1);
    await expect(blockingLink).toHaveAttribute(
      "href",
      `/operator/warranty-claims/${openClaimId}`,
    );

    // 8. 被挡时直接 POST 另派：409，页面带同一段说明（不是「刷新后再看」的
    //    conflict 文案）；库里两张 Claim 状态不变。
    const operatorDetailUrl = `/operator/warranty-claims/${claimId}`;
    const blockedAssign = await page.request.post(operatorDetailUrl, {
      form: { intent: "assign", workerId: "worker-2", fee: "50" },
      headers: { Origin: new URL(page.url()).origin },
      maxRedirects: 0,
    });
    expect(blockedAssign.status()).toBe(409);
    const blockedBody = await blockedAssign.text();
    expect(blockedBody).toContain(blockedMessage);
    expect(blockedBody).not.toContain(
      "This claim has changed since you opened the page.",
    );
    expect(await claimStatusesOf(assignment.id)).toEqual(claimsAfterCancel);

    // 9. 点链接进入那张 open 的 Claim 详情页：地址以它的 id 结尾，页面标题
    //    唯一，说明原文是 requester-1 刚发起的那条。
    await blockingLink.click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/warranty-claims/${openClaimId}$`),
    );
    await expect(pageTitle).toHaveCount(1);
    await expect(
      cardOf(page, "Claim").getByText("Drawer still jams", { exact: true }),
    ).toBeVisible();

    // 10. #3239：财务从导航进「Audit log」页，这张 Claim 有另派、取消各一行：
    //     数据主体是被指派的 worker-2，不是原 Worker；对象 warrantyClaim
    //     <claimId>，范围 Platform，理由 —。8 里被挡的另派不落审计（仍只有
    //     一行「Warranty repair assigned」）。
    await openAuditLogFromNav(page);
    for (const actionLabel of [
      "Warranty repair assigned",
      "Warranty repair cancelled",
    ]) {
      const auditRow = warrantyAuditRow(page, claimId, actionLabel);
      await expect(auditRow).toBeVisible();
      // 数据主体只显名字、对象列显缩短 id（#3306）；原 Worker（无显示名）
      // 的缩短 id 不出现在行里。
      await expect(auditRow.getByRole("cell")).toHaveText([
        /\S/,
        "Operator 1",
        actionLabel,
        "Worker 2",
        `warrantyClaim ${shortId(claimId)}`,
        "Platform",
        "—",
      ]);
      await expect(
        auditRow.getByRole("cell", { name: new RegExp(shortId(claimWorker.id)) }),
      ).toHaveCount(0);
    }
  });

  // #2985（#2983 后续，票面 Browser check 的沉淀）：财务 Operator 从质保
  // 队列的「All」视图进 Claim 详情（地址带 ?from=all），另派返修、再经弹窗
  // 确认取消另派，两次动作后地址仍带 ?from=all，「Back to warranty claims」
  // 仍指向 ?view=all，点它回到「All」视图。造数照上面 #1586 用例（另建
  // Worker 与新单、Claim 直插表），手机号、Job 标题、Claim id 换一套不撞；
  // 另派只能给 worker-2（理由同 #1586）。另派和取消都不写账本，排在质保
  // 用例之间不影响后面的金额断言。
  test("财务从「All」视图进 Claim 详情，另派与取消另派后地址仍带 ?from=all、返回链接仍指向 ?view=all（#2985）", async () => {
    const claimWorker = await repo.createUser({
      phone: "+64210000987",
      role: "worker",
    });
    const jobTitle = "E2E warranty from-all job";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    const claimId = "e2e-wc-from-all-2985";
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ($1, $2, $3, 'requester-1', $4,
          '{"text":"Shelf still wobbles","lang":"en"}'::jsonb, 'refused', now())`,
      [claimId, assignment.id, job.id, claimWorker.id],
    );

    // 复用登好的 operatorPage（理由同 #1586）：单跑或页头不是 Finance 档位
    // 时补登 operator-1。
    const page = operatorPage!;
    await page.goto("/operator/categories");
    const financeTag = page.getByText("Finance", { exact: true });
    if (page.url().includes("/login") || !(await financeTag.isVisible())) {
      await login(page, "+64210000004", "/operator/categories");
      await page.goto("/operator/categories");
    }
    await expect(financeTag).toBeVisible();

    // 1. 侧栏进质保队列，点筛选里的「All」：地址是 ?view=all；按标题找到
    //    唯一一行，标题链接带 ?from=all，点进去地址带 ?from=all。
    await page
      .getByRole("navigation", { name: "Operator main navigation" })
      .getByRole("link", { name: "Warranty claims", exact: true })
      .click();
    await expect(page).toHaveURL(/\/operator\/warranty-claims$/);
    await page
      .getByRole("navigation", { name: "Filter warranty claims" })
      .getByRole("link", { name: "All", exact: true })
      .click();
    await expect(page).toHaveURL(/\/operator\/warranty-claims\?view=all$/);
    const row = page.locator("table tbody tr").filter({ hasText: jobTitle });
    await expect(row).toHaveCount(1);
    const titleLink = row.getByRole("link", { name: jobTitle, exact: true });
    await expect(titleLink).toHaveAttribute(
      "href",
      `/operator/warranty-claims/${claimId}?from=all`,
    );
    await titleLink.click();
    const detailUrl = new RegExp(
      `/operator/warranty-claims/${claimId}\\?from=all$`,
    );
    await expect(page).toHaveURL(detailUrl);
    const backLink = page.getByRole("link", {
      name: "Back to warranty claims",
      exact: true,
    });
    await expect(backLink).toHaveCount(1);
    await expect(backLink).toHaveAttribute(
      "href",
      "/operator/warranty-claims?view=all",
    );

    const claimRows = rowsOf(cardOf(page, "Claim"));
    const repairCard = cardOf(page, "Reassigned repair");
    const repairRows = rowsOf(repairCard);
    await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);
    await expect(repairCard).toHaveCount(0);

    // 2. 另派 worker-2、返修费 50：PRG 回来后 Claim 是 Reassigned、返修单
    //    Assigned，地址仍带 ?from=all，返回链接仍指向 ?view=all。
    await page.getByLabel("Worker id", { exact: true }).fill("worker-2");
    await page.getByLabel("Repair fee (NZD)", { exact: true }).fill("50");
    await page.getByRole("button", { name: "Reassign", exact: true }).click();
    await expect(cell(claimRows, "Status")).toHaveText(/^Reassigned$/);
    await expect(cell(repairRows, "Status")).toHaveText(/^Assigned$/);
    await expect(page).toHaveURL(detailUrl);
    await expect(backLink).toHaveAttribute(
      "href",
      "/operator/warranty-claims?view=all",
    );

    // 3. 取消另派：点入口开弹窗，在弹窗里确认；Claim 回到 Refused、返修单
    //    Cancelled，地址仍带 ?from=all，返回链接仍指向 ?view=all。
    await page
      .getByRole("button", { name: "Cancel reassignment", exact: true })
      .click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog
      .getByRole("button", { name: "Cancel reassignment", exact: true })
      .click();
    await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);
    await expect(cell(repairRows, "Status")).toHaveText(/^Cancelled$/);
    await expect(page).toHaveURL(detailUrl);
    await expect(backLink).toHaveAttribute(
      "href",
      "/operator/warranty-claims?view=all",
    );

    // 4. 点返回链接：回到「All」视图，这一行仍在。
    await backLink.click();
    await expect(page).toHaveURL(/\/operator\/warranty-claims\?view=all$/);
    await expect(row).toHaveCount(1);
  });

  // #1593（质保 5a/6）：被另派的 Worker 打开返修单并提交。造数同上一个用例
  //（#1546；Claim id、手机号、Job 标题都换一套）：财务另派 worker-2、NZ$50
  // 后，worker-2 从「我的工单」列表的 Repairs 分组点进返修单页（列表入口是
  // #1594 接上的：分组标题恰好一个、卡片恰好一张，带 Job 标题、NZ$50.00 和
  // 状态），看到 Job 标题、城区、门牌地址（#1596：进行中下发，带 Open in
  // Maps 链接）和说明，提交后地址仍在、状态 Submitted，回列表卡片状态也是
  // Submitted；原 Worker 打开同一地址 404、列表里没有 Repairs 分组。提交不
  // 写账本（返修费等 Requester 确认才付），排在最后不影响前面的金额断言。
  test("被另派的 Worker 从「我的工单」列表的 Repairs 分组进返修单页并提交：列表卡片有 Job 标题、返修费和状态，详情有标题、城区、门牌地址（带 Open in Maps 链接）和说明，提交后地址仍在、状态 Submitted，原 Worker 列表没有该分组、详情 404（#1593）", async ({
    browser,
  }) => {
    const claimWorkerPhone = "+64210000163";
    const claimWorker = await repo.createUser({
      phone: claimWorkerPhone,
      role: "worker",
    });
    const jobTitle = "E2E warranty repair submit job";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    const claimId = "e2e-wc-repair-submit";
    const description = "Drawer jams halfway again";
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ($1, $2, $3, 'requester-1', $4, $5::jsonb, 'refused', now())`,
      [
        claimId,
        assignment.id,
        job.id,
        claimWorker.id,
        JSON.stringify({ text: description, lang: "en" }),
      ],
    );

    // 财务另派 worker-2、NZ$50：界面流程由上一个用例（#1546）覆盖，这里在
    // 详情页直接另派。复用登好的 operatorPage（operator-1，finance；再登录会
    // 撞发码 60 秒限频）；单跑（-g 过滤）时落在 /login 才补登，已登录但页头
    // 不是 Finance 档位（被同批单跑的别的用例登成 operator-2）时同样补登。
    const operator = operatorPage!;
    const claimDetailUrl = `/operator/warranty-claims/${claimId}`;
    await operator.goto(claimDetailUrl);
    const financeTag = operator.getByText("Finance", { exact: true });
    if (operator.url().includes("/login") || !(await financeTag.isVisible())) {
      await login(operator, "+64210000004", claimDetailUrl);
    }
    await expect(financeTag).toBeVisible();
    await operator.getByLabel("Worker id", { exact: true }).fill("worker-2");
    await operator.getByLabel("Repair fee (NZD)", { exact: true }).fill("50");
    await operator.getByRole("button", { name: "Reassign", exact: true }).click();
    await expect(
      operator.getByRole("heading", {
        name: "Reassigned repair",
        exact: true,
      }),
    ).toHaveCount(1);

    // 1. worker-2 从导航点「Assignments」进列表（#1594 的入口；复用登好的
    //    worker2Page，单跑时落在 /login 才补登录）：「Repairs」小节标题恰好
    //    一个、排在「In progress」之前；指向返修单页的链接恰好一个，卡片上有
    //    Job 标题、NZ$50.00 和状态 Assigned。
    const worker2 = worker2Page!;
    const repairUrl = `/worker/warranty-repairs/${claimId}`;
    await worker2.goto("/worker/me");
    if (worker2.url().includes("/login")) {
      await login(worker2, WORKER2_PHONE, "/worker/me");
    }
    await worker2
      .locator("nav[aria-label]")
      .getByRole("link", { name: "Assignments", exact: true })
      .click();
    await expect(worker2).toHaveURL(/\/worker\/assignments$/);
    const repairsHeading = worker2.getByRole("heading", {
      name: "Repairs",
      exact: true,
    });
    await expect(repairsHeading).toHaveCount(1);
    const inProgressHeading = worker2.getByRole("heading", {
      name: "In progress",
      exact: true,
    });
    await expect(inProgressHeading).toHaveCount(1);
    // DOM 顺序：返修分组的小节标题在「In progress」之前。
    expect(
      await repairsHeading.evaluate(
        (a, b) =>
          (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        await inProgressHeading.elementHandle(),
      ),
    ).toBe(true);
    const repairLinks = worker2.locator('a[href^="/worker/warranty-repairs/"]');
    await expect(repairLinks).toHaveCount(1);
    const repairCard = worker2.locator(`a[href="${repairUrl}"]`);
    await expect(repairCard).toHaveCount(1);
    await expect(repairCard.getByText(jobTitle, { exact: true })).toHaveCount(1);
    await expect(repairCard.getByText("NZ$50.00", { exact: true })).toHaveCount(1);
    await expect(
      repairCard.getByText("Assigned", { exact: true }),
    ).toHaveCount(1);
    await expect(repairCard.getByText("Repair fee", { exact: true })).toHaveCount(1);

    // 2. 点这张卡进返修单页：地址是 /worker/warranty-repairs/:claimId，页标题
    //    「Warranty repair」恰好一个；明细行 Job = 标题、Suburb = Mount
    //    Wellington、Repair fee = NZ$50.00、Status = Assigned；说明卡里只有
    //    原文一段（e2e 的翻译上游是回 503 的桩，没有「Machine translated」
    //    标记）；
    //    「Submit repair」按钮恰好一个。
    await repairCard.click();
    await expect(worker2).toHaveURL(new RegExp(`${repairUrl}$`));
    const pageTitle = worker2.getByRole("heading", {
      name: "Warranty repair",
      exact: true,
    });
    await expect(pageTitle).toHaveCount(1);
    // 明细行取页面上唯一的 <dl>；说明取「What needs fixing」卡（标题的父元
    // 素）里的 <p>：没有译文时只有原文一个（有译文时是译文加原文两个）。
    const detailRows = worker2.locator("dl");
    await expect(detailRows).toHaveCount(1);
    await expect(cell(detailRows, "Job")).toHaveText(jobTitle);
    await expect(cell(detailRows, "Suburb")).toHaveText("Mount Wellington");
    await expect(cell(detailRows, "Repair fee")).toHaveText(/^NZ\$50\.00$/);
    await expect(cell(detailRows, "Status")).toHaveText(/^Assigned$/);
    const descriptionCard = worker2
      .getByRole("heading", { name: "What needs fixing", exact: true })
      .locator("..");
    await expect(descriptionCard).toHaveCount(1);
    const descriptionText = descriptionCard.locator("p");
    await expect(descriptionText).toHaveCount(1);
    await expect(descriptionText).toHaveText(description);
    await expect(descriptionCard.getByText("Machine translated")).toHaveCount(0);
    const submit = worker2.getByRole("button", {
      name: "Submit repair",
      exact: true,
    });
    await expect(submit).toHaveCount(1);

    // 门牌地址（#1596，ADR 0017「返修单被指派人」）：assigned 时下发给被
    // 指派的 Worker——「Address」一行含街道门牌和邮编（同一格里还有下面
    // 断言的链接文字，按 toContainText 断），旁边恰好一个
    // 「Open in Maps」链接，指向 Google Maps 的地址搜索。
    await expect(cell(detailRows, "Address")).toContainText(
      "1 Smoke Test Lane, Mount Wellington, Auckland, 1060",
    );
    const openInMaps = worker2.getByRole("link", { name: "Open in Maps" });
    await expect(openInMaps).toHaveCount(1);
    await expect(openInMaps).toHaveAttribute(
      "href",
      /^https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=/,
    );

    // 3. 切到 zh-CN：页标题「返修单」恰好一个，状态「已指派」，按钮「提交返
    //    修」恰好一个，英文按钮和状态不出现。
    await switchLang(worker2, "zh-CN", repairUrl);
    const pageTitleZh = worker2.getByRole("heading", {
      name: "返修单",
      exact: true,
    });
    await expect(pageTitleZh).toHaveCount(1);
    await expect(cell(detailRows, "状态")).toHaveText(/^已指派$/);
    const submitZh = worker2.getByRole("button", {
      name: "提交返修",
      exact: true,
    });
    await expect(submitZh).toHaveCount(1);
    await expect(submit).toHaveCount(0);
    await expect(cell(detailRows, "Status")).toHaveCount(0);

    // 4. 点「提交返修」：回到同一地址，状态「已提交」并出现等发单方确认的
    //    提示；先断言页标题仍唯一，再断言提交按钮为 0。
    await submitZh.click();
    await expect(cell(detailRows, "状态")).toHaveText(/^已提交$/);
    await expect(
      worker2.getByText("已提交，等待发单方确认返修。", { exact: true }),
    ).toBeVisible();
    await expect(pageTitleZh).toHaveCount(1);
    await expect(submitZh).toHaveCount(0);

    // 5. 切回 en：同一页状态 Submitted，仍然没有提交按钮（看完切回 en，不把
    //    语言偏好漏给别的用例）。再从导航回列表：还是同一张卡（指向返修单页
    //    的链接恰好一个），状态变成 Submitted，卡上不再有 Assigned。
    await switchLang(worker2, "en", repairUrl);
    await expect(pageTitle).toHaveCount(1);
    await expect(cell(detailRows, "Status")).toHaveText(/^Submitted$/);
    await expect(submit).toHaveCount(0);
    // 提交后地址仍在（submitted 还在进行中，#1596），原 Worker 之外的人
    // 仍看不到（下一步单独验 404）。
    await expect(cell(detailRows, "Address")).toContainText(
      "1 Smoke Test Lane, Mount Wellington, Auckland, 1060",
    );
    await worker2
      .locator("nav[aria-label]")
      .getByRole("link", { name: "Assignments", exact: true })
      .click();
    await expect(worker2).toHaveURL(/\/worker\/assignments$/);
    await expect(repairsHeading).toHaveCount(1);
    await expect(repairLinks).toHaveCount(1);
    await expect(repairCard.getByText(jobTitle, { exact: true })).toHaveCount(1);
    await expect(repairCard.getByText("NZ$50.00", { exact: true })).toHaveCount(1);
    await expect(
      repairCard.getByText("Submitted", { exact: true }),
    ).toHaveCount(1);
    await expect(
      repairCard.getByText("Assigned", { exact: true }),
    ).toHaveCount(0);

    // 6. 原 Worker（claimWorker）：打开同一地址不是返修单上的 Worker，404 错误
    //    页，页面上没有 Job 标题；打开「我的工单」列表，页标题和两个固定分组
    //    都在（先确认页面渲染了），没有 Repairs 小节标题，也没有指向返修单页
    //    的链接。
    const claimWorkerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const claimWorkerPage = await claimWorkerContext.newPage();
    try {
      await login(claimWorkerPage, claimWorkerPhone, "/");
      const denied = await claimWorkerPage.goto(repairUrl);
      expect(denied?.status()).toBe(404);
      await expect(
        claimWorkerPage.getByRole("heading", { name: "Page not found" }),
      ).toBeVisible();
      await expect(claimWorkerPage.getByText(jobTitle)).toHaveCount(0);

      await claimWorkerPage.goto("/worker/assignments");
      await expect(
        claimWorkerPage.getByRole("heading", {
          name: "My assignments",
          exact: true,
        }),
      ).toHaveCount(1);
      await expect(
        claimWorkerPage.getByRole("heading", { name: "In progress", exact: true }),
      ).toHaveCount(1);
      await expect(
        claimWorkerPage.getByRole("heading", { name: "Completed", exact: true }),
      ).toHaveCount(1);
      await expect(
        claimWorkerPage.getByRole("heading", { name: "Repairs", exact: true }),
      ).toHaveCount(0);
      await expect(
        claimWorkerPage.locator('a[href^="/worker/warranty-repairs/"]'),
      ).toHaveCount(0);
    } finally {
      await claimWorkerContext.close();
    }
  });

  // #1595（质保 5c/6，#1488 拆 3/3）：另派返修全程。造数走真实命令：新建
  // 一个原 Worker，发布一张单、Grab + Check-in、提交完工证据、Requester
  // 验收（质保区块只在已验收时显示，#1593 / #1546 那两张只 Check-in 的单
  // 不行），Requester 发起 Claim、原 Worker 拒绝。然后财务从侧栏进队列把
  // 它另派给 worker-2（NZ$50）→ worker-2 从「我的工单」的 Repairs 分组进
  // 返修单页提交 → requester-1 在 Job 详情看到「另派返修已提交」，点「确认
  // 返修完成」后 Claim closed，返修费两条账入账（GUARANTEE →
  // PAYABLE:worker-2、RECOVERY:<原 Worker> → GUARANTEE，各 5000）；确认
  // 之前这张单的账本条数不变。验收会给新 Worker 多出一笔 Payout、确认会
  // 记账，所以排在主链路最后，不影响前面 Payout / Recovery 的金额断言。
  test("另派返修全程：财务把 refused 的 Claim 另派给 worker-2（NZ$50），worker-2 从 Repairs 分组进返修单提交，requester-1 在 Job 详情确认后 Claim closed、返修费两条账入账，确认前账本条数不变，确认后 worker-2 的返修单页不再有门牌地址（#1595、#1596）；原 Worker 恰好收到一条不带金额的 Recovery 通知，点进原 Assignment（#3516）", async ({ browser }) => {
    const claimWorkerPhone = "+64210000164";
    const claimWorker = await repo.createUser({
      phone: claimWorkerPhone,
      role: "worker",
    });
    const jobTitle = "E2E warranty reassign confirm job";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    await submitEvidence(claimWorker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const description = "The cabinet door has come loose again";
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      description,
    );
    await refuseWarrantyClaim(claimWorker.id, claim.id);
    const claimId = claim.id;
    const repairUrl = `/worker/warranty-repairs/${claimId}`;

    // 账本基线：这张单此时的条数（发布、验收的分录都在内）。另派、提交
    // 返修都不动钱，确认才记两条。
    const ledgerBefore = await ledgerEntryCountOf(job.id);
    expect(ledgerBefore).toBeGreaterThan(0);
    const refused = await warrantyClaims().getForOperator(claimId);
    expect(refused?.claim.status).toBe("refused");
    expect(refused?.repair).toBeUndefined();

    // 1. 财务（operator-1）从侧栏进质保队列：按 Job 标题找到唯一一行，状态
    //    Refused；点标题进详情。复用登好的 operatorPage（再登录会撞发码 60
    //    秒限频）；单跑（-g 过滤）时落在 /login 才补登，已登录但页头不是
    //    Finance 档位时同样补登（写法同 #1546 / #1593）。
    const operator = operatorPage!;
    await operator.goto("/operator/categories");
    const financeTag = operator.getByText("Finance", { exact: true });
    if (operator.url().includes("/login") || !(await financeTag.isVisible())) {
      await login(operator, "+64210000004", "/operator/categories");
      await operator.goto("/operator/categories");
    }
    await expect(financeTag).toBeVisible();
    const nav = operator.getByRole("navigation", {
      name: "Operator main navigation",
    });
    await nav.getByRole("link", { name: "Warranty claims", exact: true }).click();
    await expect(operator).toHaveURL(/\/operator\/warranty-claims$/);
    const row = operator.locator("table tbody tr").filter({ hasText: jobTitle });
    await expect(row).toHaveCount(1);
    const cells = row.locator("td");
    await expect(cells).toHaveCount(5);
    await expect(cells.nth(3)).toHaveText(/^Refused$/);
    await cells
      .nth(0)
      .getByRole("link", { name: jobTitle, exact: true })
      .click();
    await expect(operator).toHaveURL(
      new RegExp(`/operator/warranty-claims/${claimId}$`),
    );

    // 2. 另派给 worker-2、返修费 50：点「Reassign」后回到同一地址，返修单卡
    //    出现。另派只占 Guarantee 额度、不记账：账本条数不变，Claim 是
    //    reassigned、返修单 assigned。
    await operator.getByLabel("Worker id", { exact: true }).fill("worker-2");
    await operator.getByLabel("Repair fee (NZD)", { exact: true }).fill("50");
    await operator.getByRole("button", { name: "Reassign", exact: true }).click();
    const repairCardHeading = operator.getByRole("heading", {
      name: "Reassigned repair",
      exact: true,
    });
    await expect(repairCardHeading).toHaveCount(1);
    expect(await ledgerEntryCountOf(job.id)).toBe(ledgerBefore);
    const assigned = await warrantyClaims().getForOperator(claimId);
    expect(assigned?.claim.status).toBe("reassigned");
    expect(assigned?.repair?.status).toBe("assigned");
    expect(assigned?.repair?.workerId).toBe("worker-2");

    // 3. worker-2 从侧栏点「Assignments」进列表（复用登好的 worker2Page，单跑
    //    时落在 /login 才补登录）：「Repairs」小节标题恰好一个，指向这张返修
    //    单的卡片恰好一个，卡上有 Job 标题、NZ$50.00 和状态 Assigned。整场
    //    跑时列表里还有 #1593 留下的另一张返修单，所以只按地址认这一张。
    const worker2 = worker2Page!;
    await worker2.goto("/worker/me");
    if (worker2.url().includes("/login")) {
      await login(worker2, WORKER2_PHONE, "/worker/me");
    }
    await worker2
      .locator("nav[aria-label]")
      .getByRole("link", { name: "Assignments", exact: true })
      .click();
    await expect(worker2).toHaveURL(/\/worker\/assignments$/);
    await expect(
      worker2.getByRole("heading", { name: "Repairs", exact: true }),
    ).toHaveCount(1);
    const repairCard = worker2.locator(`a[href="${repairUrl}"]`);
    await expect(repairCard).toHaveCount(1);
    await expect(repairCard.getByText(jobTitle, { exact: true })).toHaveCount(1);
    await expect(repairCard.getByText("NZ$50.00", { exact: true })).toHaveCount(1);
    await expect(repairCard.getByText("Assigned", { exact: true })).toHaveCount(1);

    // 4. 点卡进返修单页：状态 Assigned、返修费 NZ$50.00；点「Submit repair」
    //    后回到同一地址，状态 Submitted、出现等发单方确认的提示，提交按钮
    //    为 0。提交不写账本（返修费等 Requester 确认才付）：账本条数仍不变。
    await repairCard.click();
    await expect(worker2).toHaveURL(new RegExp(`${repairUrl}$`));
    const detailRows = worker2.locator("dl");
    await expect(detailRows).toHaveCount(1);
    await expect(cell(detailRows, "Repair fee")).toHaveText(/^NZ\$50\.00$/);
    await expect(cell(detailRows, "Status")).toHaveText(/^Assigned$/);
    const submit = worker2.getByRole("button", {
      name: "Submit repair",
      exact: true,
    });
    await expect(submit).toHaveCount(1);
    await submit.click();
    await expect(cell(detailRows, "Status")).toHaveText(/^Submitted$/);
    await expect(
      worker2.getByText(
        "Submitted. Waiting for the requester to confirm the repair.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(submit).toHaveCount(0);
    expect(await ledgerEntryCountOf(job.id)).toBe(ledgerBefore);
    const submitted = await warrantyClaims().getForOperator(claimId);
    expect(submitted?.claim.status).toBe("reassigned");
    expect(submitted?.repair?.status).toBe("submitted");

    // 5. requester-1 打开 Job 详情（复用登好的 requesterPage）：质保区块恰好
    //    一个，只有这一条 Claim，状态「Reassigned repair submitted, waiting
    //    for your review」、说明是发起时写的；「Confirm repair is done」在
    //    这条里恰好一个。另派进行中挡住再发起（#1699）：区块里只有确认按钮，
    //    发起表单和「质保已结束」提示都不出现。
    const requester = requesterPage!;
    const detailUrl = `/requester/jobs/${job.id}`;
    await requester.goto(detailUrl);
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, detailUrl);
    }
    const warrantyHeading = requester.getByRole("heading", {
      level: 2,
      name: "Warranty",
      exact: true,
    });
    await expect(warrantyHeading).toHaveCount(1);
    const warrantyCard = warrantyHeading.locator("..");
    const claims = warrantyCard.getByRole("listitem");
    await expect(claims).toHaveCount(1);
    const claimItem = claims.nth(0);
    const submittedStatus = claimItem.getByText(
      "Reassigned repair submitted, waiting for your review",
      { exact: true },
    );
    await expect(submittedStatus).toBeVisible();
    await expect(claimItem.getByText(description, { exact: true })).toHaveCount(1);
    const confirmButton = claimItem.getByRole("button", {
      name: "Confirm repair is done",
      exact: true,
    });
    await expect(confirmButton).toHaveCount(1);
    await expect(warrantyCard.getByRole("button")).toHaveText([
      "Confirm repair is done",
    ]);
    await expect(
      warrantyCard.getByLabel("What needs fixing", { exact: true }),
    ).toHaveCount(0);
    await expect(
      warrantyCard.getByText("The warranty period has ended."),
    ).toHaveCount(0);

    // #1685：另派返修已提交（Claim 仍是 reassigned）时页面没有发起表单
    //（#1699），但接口仍要挡：直接 POST 得 409「已有 Claim」，列表仍只有
    // 这一条。库里这张单仍只有这一张 Claim。
    const blockedPost = await postRaiseWarrantyClaim(
      requester,
      detailUrl,
      "Another door is loose",
    );
    expect(blockedPost.status).toBe(409);
    expect(blockedPost.body).toContain(ALREADY_OPEN_MESSAGE);
    await expect(claims).toHaveCount(1);
    expect(await claimStatusesOf(assignment.id)).toEqual([
      [claimId, "reassigned"],
    ]);

    // zh-CN（确认前看）：状态「另派返修已提交，等你确认」，按钮「确认返修
    // 完成」恰好一个，英文按钮不出现（看完切回 en）。
    await switchLang(requester, "zh-CN", detailUrl);
    const zhHeading = requester.getByRole("heading", {
      level: 2,
      name: "质保",
      exact: true,
    });
    await expect(zhHeading).toHaveCount(1);
    const zhClaims = zhHeading.locator("..").getByRole("listitem");
    await expect(zhClaims).toHaveCount(1);
    await expect(
      zhClaims.nth(0).getByText("另派返修已提交，等你确认", { exact: true }),
    ).toBeVisible();
    await expect(
      zhClaims.nth(0).getByRole("button", { name: "确认返修完成", exact: true }),
    ).toHaveCount(1);
    await expect(confirmButton).toHaveCount(0);
    await switchLang(requester, "en", detailUrl);
    await expect(confirmButton).toHaveCount(1);

    // 6. 点之前再记一次账本条数和 Job / Assignment 的状态（确认前不变）。
    expect(await ledgerEntryCountOf(job.id)).toBe(ledgerBefore);
    const jobStatusBefore = (await repo.getJob(job.id))?.status;
    expect(jobStatusBefore).toBe("grabbed");

    // 7. 点「Confirm repair is done」：重定向回本页，这条 Claim 的状态变
    //    「Warranty Claim closed」，这条里的按钮数为 0；区块里只剩发起表单的
    //    提交按钮（仍在质保期内）。刷新后不变（已落库）。
    await confirmButton.click();
    const closedStatus = claimItem.getByText("Warranty Claim closed", {
      exact: true,
    });
    await expect(requester).toHaveURL(detailUrl);
    await expect(closedStatus).toBeVisible();
    await expect(claims).toHaveCount(1);
    await expect(claimItem.getByRole("button")).toHaveCount(0);
    await expect(warrantyCard.getByText("Reassigned repair submitted, waiting for your review")).toHaveCount(0);
    await expect(confirmButton).toHaveCount(0);
    await expect(warrantyCard.getByRole("button")).toHaveText([
      "Request a Warranty Claim",
    ]);
    await requester.reload();
    await expect(warrantyHeading).toHaveCount(1);
    await expect(claims).toHaveCount(1);
    await expect(closedStatus).toBeVisible();
    await expect(claimItem.getByRole("button")).toHaveCount(0);

    // 8. 账本：这张单恰好多了两条——返修费 GUARANTEE → PAYABLE:worker-2
    //    5000 恰好一条，RECOVERY:<原 Worker> → GUARANTEE 5000 恰好一条；
    //    没有别的分录。Claim 是 closed、返修单 completed；Job 仍是
    //    grabbed、Assignment 仍是 accepted。
    const entries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id,
    );
    expect(entries).toHaveLength(ledgerBefore + 2);
    const repairFee = entries.filter(
      (entry) => entry.to === "PAYABLE:worker-2" && entry.amount === 5000,
    );
    expect(repairFee).toHaveLength(1);
    expect(repairFee[0]?.from).toBe("GUARANTEE");
    const recovery = entries.filter(
      (entry) =>
        entry.from === `RECOVERY:${claimWorker.id}` && entry.to === "GUARANTEE",
    );
    expect(recovery).toHaveLength(1);
    expect(recovery[0]?.amount).toBe(5000);
    const closed = await warrantyClaims().getForOperator(claimId);
    expect(closed?.claim.status).toBe("closed");
    expect(closed?.repair?.status).toBe("completed");
    expect((await repo.getJob(job.id))?.status).toBe(jobStatusBefore);
    expect((await repo.getAssignment(assignment.id))?.status).toBe("accepted");

    // zh-CN：状态「返修申请已关闭」，没有确认按钮，英文状态不出现（看完
    // 切回 en，不把语言偏好漏给别的 spec）。
    await switchLang(requester, "zh-CN", detailUrl);
    await expect(zhHeading).toHaveCount(1);
    await expect(zhClaims).toHaveCount(1);
    await expect(
      zhClaims.nth(0).getByText("返修申请已关闭", { exact: true }),
    ).toBeVisible();
    await expect(
      requester.getByRole("button", { name: "确认返修完成", exact: true }),
    ).toHaveCount(0);
    await expect(requester.getByText("Warranty Claim closed")).toHaveCount(0);
    await switchLang(requester, "en", detailUrl);
    await expect(closedStatus).toBeVisible();

    // 9. 门牌地址收回（#1596，ADR 0017「返修单被指派人」）：确认后返修单
    //    completed，worker-2 重新打开返修单页——状态 Completed，城区那一行
    //    恰好一个，「Address」行、街道门牌和「Open in Maps」链接都为 0；
    //    .data 响应（就是 loader 返回值）里也没有 address / mapUrl 键和
    //    街道门牌。
    await worker2.goto(repairUrl);
    await expect(cell(detailRows, "Status")).toHaveText(/^Completed$/);
    await expect(cell(detailRows, "Suburb")).toHaveText(/^Mount Wellington$/);
    await expect(cell(detailRows, "Address")).toHaveCount(0);
    await expect(worker2.getByText("1 Smoke Test Lane")).toHaveCount(0);
    await expect(
      worker2.getByRole("link", { name: "Open in Maps" }),
    ).toHaveCount(0);
    const endedData = await worker2.request.get(`${repairUrl}.data`);
    expect(endedData.status()).toBe(200);
    const endedBody = await endedData.text();
    expect(endedBody).toContain("Mount Wellington");
    expect(endedBody).not.toContain("Smoke Test Lane");
    expect(endedBody).not.toContain('"mapUrl"');
    expect(endedBody).not.toContain('"address"');

    // #1685：返修确认完成（closed）后，同一 POST 发起成功：302 回详情页，
    // 库里多一张 open 的新 Claim（放在最后，不改上面「只有一条」的断言）。
    const raisedAfterClose = await postRaiseWarrantyClaim(
      requester,
      detailUrl,
      "Another door is loose",
    );
    expect(raisedAfterClose.status).toBe(302);
    expect(raisedAfterClose.location).toBe(detailUrl);
    const claimsAfterClose = await claimStatusesOf(assignment.id);
    expect(claimsAfterClose).toHaveLength(2);
    expect(claimsAfterClose[0]).toEqual([claimId, "closed"]);
    expect(claimsAfterClose[1]?.[1]).toBe("open");

    // 10. #3446 返修费行：worker-2 在原单上没有 Assignment，确认后从 Worker
    //     导航点进 Earnings，「Funds by assignment」里这张单恰好一行，分项
    //     「Repair fee NZ$50.00」，行金额等于汇总「Ready for payout」。
    //     worker-2 前面可能还有别的收入行，只按 Job 标题认这一行。切 zh-CN
    //     后分项是「返修费 NZ$50.00」（看完切回 en）。
    await clickNav(worker2, /^Worker main navigation$/, /^Earnings$/);
    await expect(worker2).toHaveURL(/\/worker\/earnings$/);
    await waitForHydration(worker2);
    const earningsFunds = worker2.locator("section", {
      has: worker2.getByRole("heading", { name: "Funds by assignment" }),
    });
    const repairRow = earningsFunds
      .locator("tbody tr")
      .filter({
        has: worker2.getByRole("cell", { name: jobTitle, exact: true }),
      });
    await expect(repairRow).toHaveCount(1);
    await expect(repairRow).toBeVisible();
    const repairAmountCell = repairRow.getByRole("cell").nth(1);
    await expect(
      repairAmountCell.getByText("Repair fee", { exact: true }),
    ).toBeVisible();
    await expect(
      repairAmountCell.locator("div > div").filter({ hasText: "Repair fee" }),
    ).toHaveText("Repair fee NZ$50.00");
    const repairRowAmount = repairAmountCell.locator("span.tabular-nums").first();
    await expect(repairRowAmount).toHaveText("NZ$50.00");
    const payableCardValue = worker2
      .locator("div.grid > div")
      .filter({
        has: worker2.getByText("Ready for payout", { exact: true }),
      })
      .locator("p")
      .nth(1);
    await expect(payableCardValue).toBeVisible();
    await expect(payableCardValue).toHaveText(/^NZ\$/);
    await expect(repairRowAmount).toHaveText(
      (await payableCardValue.textContent()) ?? "",
    );
    try {
      await switchLang(worker2, "zh-CN", "/worker/earnings");
      await waitForHydration(worker2);
      const zhFunds = worker2.locator("section", {
        has: worker2.getByRole("heading", { name: "按单资金状态", exact: true }),
      });
      const zhRepairRow = zhFunds.locator("tbody tr").filter({
        has: worker2.getByRole("cell", { name: jobTitle, exact: true }),
      });
      await expect(zhRepairRow).toHaveCount(1);
      await expect(
        zhRepairRow
          .getByRole("cell")
          .nth(1)
          .locator("div > div")
          .filter({ hasText: "返修费" }),
      ).toHaveText("返修费 NZ$50.00");
      await expect(
        zhRepairRow.getByText("返修费", { exact: true }),
      ).toBeVisible();
    } finally {
      await switchLang(worker2, "en", "/worker/earnings");
    }

    // 11. #3516：确认（Recovery 记入原 Worker 名下）后，原 Worker 恰好收到
    //     一条 warrantyRecoveryRecorded，参数只有 id、没有金额；返修 Worker
    //     和 Requester 都不收这条（另派、提交时不发由 warranty-claim.test.ts
    //     的 #3516 用例锁住）。原 Worker 登录（新 context）打开通知页：iPhone 15
    //     视口下中英文各看到这条、正文不含 "$"；点它进原 Assignment 页。
    const recoveryRows = (
      await pool.query<{ user_id: string; params: Record<string, unknown> }>(
        `select user_id, params from notifications
          where kind = 'warrantyRecoveryRecorded' and params->>'claimId' = $1`,
        [claimId],
      )
    ).rows;
    expect(recoveryRows).toHaveLength(1);
    expect(recoveryRows[0]?.user_id).toBe(claimWorker.id);
    expect(recoveryRows[0]?.params).toEqual({
      jobId: job.id,
      assignmentId: assignment.id,
      claimId,
    });
    const recoveryContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      viewport: { width: 393, height: 852 },
      deviceScaleFactor: 3,
    });
    const recoveryPage = await recoveryContext.newPage();
    try {
      await login(recoveryPage, claimWorkerPhone, "/worker/notifications");
      await expect(recoveryPage).toHaveURL("/worker/notifications");
      const zhItem = recoveryPage.getByRole("button", {
        name: `工单「${jobTitle}」的质保赔付已由平台先行支付，并为你记了一笔 Recovery`,
      });
      await switchLang(recoveryPage, "zh-CN", "/worker/notifications");
      await expect(zhItem).toHaveCount(1);
      await expect(zhItem).toBeVisible();
      await expect(zhItem).not.toContainText("$");
      await recoveryPage.screenshot({
        path: "test-results/worker-3516-recovery-notification-zh-393.png",
      });
      expect(
        await pngSize("test-results/worker-3516-recovery-notification-zh-393.png"),
      ).toEqual({ width: 393 * 3, height: 852 * 3 });
      await switchLang(recoveryPage, "en", "/worker/notifications");
      const enItem = recoveryPage.getByRole("button", {
        name: `The platform paid a warranty refund for job "${jobTitle}" and recorded a Recovery against you`,
      });
      await expect(enItem).toHaveCount(1);
      await expect(enItem).toBeVisible();
      await expect(enItem).not.toContainText("$");
      await recoveryPage.screenshot({
        path: "test-results/worker-3516-recovery-notification-en-393.png",
      });
      expect(
        await pngSize("test-results/worker-3516-recovery-notification-en-393.png"),
      ).toEqual({ width: 393 * 3, height: 852 * 3 });
      await enItem.click();
      await expect(recoveryPage).toHaveURL(
        `/worker/assignments/${assignment.id}`,
      );
      await expect(
        recoveryPage.getByRole("heading", { level: 1, name: jobTitle }),
      ).toBeVisible();
    } finally {
      await recoveryContext.close();
    }
  });

  // 质保期 Dispute 1/5（#1334，#432 拆 1/5）：发起入口的页面由后续子票
  // 接，本票只有命令层，没有可点的入口。这里沉淀浏览器回归：requester-1
  // 对一张被原 Worker 拒绝（refused）的 Claim 走真实命令层发起质保期
  // Dispute（说明 + 一张照片），warranty_disputes 恰好一条、裁决列为空；
  // Claim / Assignment 状态和这张单的账本条数都不变；同一 Claim 第二次
  // 发起被拒、不落库。页面上：财务的质保队列这一行仍是 Refused、详情页
  // Status 仍是 Refused 且「Reassign repair」照常；Requester 的 Job 详情
  // 质保区块仍是「Worker declined the repair」。
  //
  // #1979（#1335 拆 2/2）：同一张质保期 Dispute 说明照片经 /photos/:ref
  // 读回——照片只在 warranty_disputes.photo_refs 里，不被任何 Assignment
  // 或 Acceptance Dispute 引用：本单 Requester 与 Operator 200（image/jpeg），
  // 别的 Worker（worker-1、worker-2）404，未登录 302 到 /login。组织成员、
  // 别的 Requester 与「404 时存储 get 没被调用」、查库次数由
  // app/routes/photos.test.ts 覆盖。
  test("requester-1 对 refused 的 Warranty Claim 发起质保期 Dispute（命令层）：warranty_disputes 一条，Claim / Assignment 状态与账本不变，重复发起被拒；运营队列与详情、Requester Job 详情仍显示 Refused（#1334）；说明照片经 /photos/:ref 按本单可见性放行（#1979）", async ({ request }) => {
    const claimWorker = await repo.createUser({
      phone: "+64210000182",
      role: "worker",
    });
    const jobTitle = "E2E warranty dispute job";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    await submitEvidence(claimWorker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const description = "The shelf bracket has come off again";
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      description,
    );
    await refuseWarrantyClaim(claimWorker.id, claim.id);
    const ledgerBefore = await ledgerEntryCountOf(job.id);

    const dispute = await raiseE2eWarrantyDisputeWithPhoto(
      "requester-1",
      claim.id,
      "The worker refused to fix the bracket",
    );
    expect(dispute.claimId).toBe(claim.id);
    expect(dispute.photoRefs).toHaveLength(1);
    const rows = (
      await pool.query<{ claim_id: string; verdict_kind: string | null }>(
        `select claim_id, verdict_kind from warranty_disputes
          where claim_id = $1`,
        [claim.id],
      )
    ).rows;
    expect(rows).toEqual([{ claim_id: claim.id, verdict_kind: null }]);
    // 发起不改 Claim、Assignment 状态，也不动账本（三项各断言一次）。
    const claimStatus = (
      await pool.query<{ status: string }>(
        `select status from warranty_claims where id = $1`,
        [claim.id],
      )
    ).rows[0]?.status;
    expect(claimStatus).toBe("refused");
    expect((await repo.getAssignment(assignment.id))?.status).toBe("accepted");
    expect(await ledgerEntryCountOf(job.id)).toBe(ledgerBefore);
    // 同一 Claim 第二次发起被拒，不落库。
    await expect(
      raiseE2eWarrantyDisputeWithPhoto("requester-1", claim.id, "Again"),
    ).rejects.toMatchObject({ name: "WarrantyDisputeAlreadyExistsError" });
    const count = (
      await pool.query<{ n: number }>(
        `select count(*)::int as n from warranty_disputes where claim_id = $1`,
        [claim.id],
      )
    ).rows[0]?.n;
    expect(count).toBe(1);

    // 财务（operator-1）质保队列：这一行仍是 Refused；详情页 Status 仍是
    // Refused，「Reassign repair」照常。复用登好的 operatorPage；单跑时
    // 落在 /login 或页头不是 Finance 档位才补登（写法同 #1546）。
    const operator = operatorPage!;
    await operator.goto("/operator/categories");
    const financeTag = operator.getByText("Finance", { exact: true });
    if (operator.url().includes("/login") || !(await financeTag.isVisible())) {
      await login(operator, "+64210000004", "/operator/categories");
      await operator.goto("/operator/categories");
    }
    await expect(financeTag).toBeVisible();
    await operator.goto("/operator/warranty-claims");
    const row = operator.locator("table tbody tr").filter({ hasText: jobTitle });
    await expect(row).toHaveCount(1);
    await expect(row.locator("td").nth(3)).toHaveText(/^Refused$/);
    await row.locator("td").nth(0).getByRole("link", { name: jobTitle }).click();
    await expect(operator).toHaveURL(
      new RegExp(`/operator/warranty-claims/${claim.id}$`),
    );
    const claimRows = rowsOf(cardOf(operator, "Claim"));
    await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);
    await expect(cardOf(operator, "Reassign repair")).toBeVisible();

    // Requester 的 Job 详情：质保区块仍是这张 Claim，状态「Worker declined
    // the repair」，说明原文在。
    const requester = requesterPage!;
    const detailUrl = `/requester/jobs/${job.id}`;
    await requester.goto(detailUrl);
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, detailUrl);
    }
    const warrantyCard = requester
      .getByRole("heading", { level: 2, name: "Warranty", exact: true })
      .locator("..");
    const claims = warrantyCard.getByRole("listitem");
    await expect(claims).toHaveCount(1);
    await expect(
      claims.nth(0).getByText("Worker declined the repair", { exact: true }),
    ).toBeVisible();
    await expect(claims.nth(0).getByText(description)).toBeVisible();

    // #1979：质保期 Dispute 说明照片的 /photos/:ref 授权。
    const photoRef = dispute.photoRefs[0]!;
    const photoPath = `/photos/${photoRef}`;
    const ownPhoto = await requester.request.get(photoPath);
    expect(ownPhoto.status()).toBe(200);
    expect(ownPhoto.headers()["content-type"]).toBe(
      PLACEHOLDER_JPEG_PHOTO.mimeType,
    );
    expect(ownPhoto.headers()["cache-control"]).toBe("private, no-store");
    expect((await ownPhoto.body()).equals(PLACEHOLDER_JPEG_PHOTO.buffer)).toBe(
      true,
    );
    const operatorPhoto = await operator.request.get(photoPath);
    expect(operatorPhoto.status()).toBe(200);
    expect(operatorPhoto.headers()["content-type"]).toBe(
      PLACEHOLDER_JPEG_PHOTO.mimeType,
    );
    // 别的 Worker：worker-1 / worker-2 都不是这张单的 Worker（本单是
    // 专用的 claimWorker），与「不存在」同一个 404。单跑时页面没有会话，
    // 会是 302，先补登再断言。
    for (const [outsiderPage, phone] of [
      [workerPage!, "+64210000002"],
      [worker2Page!, "+64210000003"],
    ] as const) {
      const probe = await outsiderPage.request.get(photoPath, {
        maxRedirects: 0,
      });
      if (probe.status() === 302) {
        await login(outsiderPage, phone, "/worker/jobs");
      }
      const outsiderPhoto = await outsiderPage.request.get(photoPath, {
        maxRedirects: 0,
      });
      expect(outsiderPhoto.status()).toBe(404);
    }
    // 未登录（不带会话 cookie 的请求上下文）：302 到 /login，带回跳地址。
    const anonymousPhoto = await request.get(photoPath, { maxRedirects: 0 });
    expect(anonymousPhoto.status()).toBe(302);
    expect(anonymousPhoto.headers()["location"]).toBe(
      `/login?redirectTo=${encodeURIComponent(photoPath)}`,
    );
  });

  // 返修照片（#2924，返修凭证 2a，UAT R4 G4）：/photos/:ref 认 Warranty
  // Claim 的 repairPhotoRefs。返修表单的入口由 #2925 接，这里走真实命令层
  // 造数（同 #1979 的写法，专用 Worker 与手机号，排在 Payout 断言之后）：
  // 验收 → requester-1 发起 Claim → 原 Worker 接受 → 带 1 张 PNG 提交返修。
  // 照片只在 warranty_claims.repair_photo_refs 里，不被任何 Assignment /
  // Dispute 引用。本单 Worker、本单 Requester、Operator 200（字节等于上传
  // 的图）；别的 Worker（worker-1、worker-2）与别的 Requester 404，和不
  // 存在的 ref 同状态码、同正文、同 Content-Type。组织单现任 Member、
  // 查库次数与恶意 ref 由 app/routes/photos.test.ts「返修照片」一组覆盖。
  test("返修照片：本单 Worker、本单 Requester、Operator 经 /photos/:ref 取回原图，别的 Worker / Requester 404 且与不存在的 ref 同一个响应（#2924）", async ({
    browser,
  }) => {
    const repairWorkerPhone = "+64210002924";
    const outsiderRequesterPhone = "+64210002925";
    const repairWorker = await repo.createUser({
      phone: repairWorkerPhone,
      role: "worker",
    });
    await repo.createUser({ phone: outsiderRequesterPhone, role: "requester" });
    const job = await publishE2eJob("requester-1", "E2E warranty repair photo job");
    const assignment = await grabAndCheckIn(repairWorker.id, job.id);
    await submitEvidence(repairWorker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      "The tap handle is loose again",
    );
    await acceptWarrantyClaim(repairWorker.id, claim.id);
    const submitted = await warrantyClaims().submitRepair(
      repairWorker.id,
      claim.id,
      {
        photos: [
          {
            data: Uint8Array.from(PLACEHOLDER_PHOTO.buffer),
            contentType: PLACEHOLDER_PHOTO.mimeType,
          },
        ],
      },
    );
    expect(submitted.status).toBe("repairSubmitted");
    expect(submitted.repairPhotoRefs).toHaveLength(1);
    const photoPath = `/photos/${submitted.repairPhotoRefs[0]}`;
    // 合法格式、库里没有的 ref：「不存在」的基准响应。
    const missingPath = `/photos/${crypto.randomUUID()}`;

    const expectRepairPhoto = async (page: Page) => {
      const res = await page.request.get(photoPath, { maxRedirects: 0 });
      expect(res.status()).toBe(200);
      expect(res.headers()["content-type"]).toBe(PLACEHOLDER_PHOTO.mimeType);
      expect(res.headers()["cache-control"]).toBe("private, no-store");
      expect((await res.body()).equals(PLACEHOLDER_PHOTO.buffer)).toBe(true);
    };
    const expectSameAsMissing = async (page: Page) => {
      const denied = await page.request.get(photoPath, { maxRedirects: 0 });
      const missing = await page.request.get(missingPath, { maxRedirects: 0 });
      expect(missing.status()).toBe(404);
      expect(denied.status()).toBe(missing.status());
      expect(denied.headers()["content-type"]).toBe(
        missing.headers()["content-type"],
      );
      expect(denied.headers()["cache-control"]).toBe(
        missing.headers()["cache-control"],
      );
      expect((await denied.body()).equals(await missing.body())).toBe(true);
    };
    // 单跑（-g 过滤）时共用页面没有会话（会是 302），先补登再断言。
    const ensureLoggedIn = async (
      page: Page,
      phone: string,
      redirectTo: string,
    ) => {
      const probe = await page.request.get(missingPath, { maxRedirects: 0 });
      if (probe.status() === 302) {
        await login(page, phone, redirectTo);
      }
    };

    // 本单 Worker：专用账号，自己的 context。
    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const outsiderContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const ownWorker = await workerContext.newPage();
      await login(ownWorker, repairWorkerPhone, "/worker/jobs");
      await expectRepairPhoto(ownWorker);
      // 浏览器直接打开原图：是一张解码成功的图片（不是错误页）。
      await ownWorker.goto(photoPath);
      const img = ownWorker.locator("img");
      await expect(img).toHaveCount(1);
      await expect
        .poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth))
        .toBeGreaterThan(0);

      // 本单 Requester 与 Operator。
      await ensureLoggedIn(requesterPage!, REQUESTER_PHONE, "/requester/jobs");
      await expectRepairPhoto(requesterPage!);
      await ensureLoggedIn(operatorPage!, "+64210000004", "/operator/categories");
      await expectRepairPhoto(operatorPage!);

      // 别的 Worker：与不存在的 ref 同一个 404。
      for (const [outsiderPage, phone] of [
        [workerPage!, "+64210000002"],
        [worker2Page!, "+64210000003"],
      ] as const) {
        await ensureLoggedIn(outsiderPage, phone, "/worker/jobs");
        await expectSameAsMissing(outsiderPage);
      }

      // 别的 Requester：专用账号，同样与不存在的 ref 同一个 404。
      const outsiderRequester = await outsiderContext.newPage();
      await login(outsiderRequester, outsiderRequesterPhone, "/requester/jobs");
      await expectSameAsMissing(outsiderRequester);
    } finally {
      await workerContext.close();
      await outsiderContext.close();
    }
  });

  // 质保期 Dispute 3a（#2025，#1336 拆 1/3，票面 Browser check 的沉淀）+
  // 5b（#2107，裁决表单）：Operator 质保期 Dispute 证据页。造数走真实命
  // 令层（同 #1334 的用例，换一套手机号和 Job 标题）：验收 → 发起
  // Claim → 原 Worker 拒绝 → Requester 带 1 张照片发起 Dispute。普通运营
  //（新建的 general Operator，自己的 context，不动整场共用的
  // operatorPage 会话）打开 /operator/disputes/warranty/<claimId>：
  // Claim 描述、原 Worker（没有 displayName，按 #1536 口径显示 id）、
  // Claim 状态「Refused」、Dispute 说明（保留换行）、发起时间，恰好 1 张
  // <img>、src 是 /photos/<ref>；财务（operator-1，复用 operatorPage）
  // 同样看到 Claim 描述；no-such-id 是 404 页；Worker 打开页面或发 .data
  // 请求都是 403。恶意 claimId 各类别、Requester 的 403 与裁决表单的
  // 恶意金额 / 种类、跨站、intent 由
  // app/routes/operator.disputes.warranty.$claimId.test.ts 覆盖。
  test("Operator 质保期 Dispute 证据页：普通运营看到 Claim 描述、原 Worker、Refused、Dispute 说明、1 张照片与发起时间；财务同样放行；未知 claimId 404；Worker 403（#2025）；裁决区块从列表进入显示 Not ruled，表单选退款填全角数字提交报金额错误、记录不变，填 10.00 提交后显示待财务确认与 NZ$10.00 且表单不再出现（#2106、#2107）", async ({
    browser,
  }) => {
    const claimWorker = await repo.createUser({
      phone: "+64210000184",
      role: "worker",
    });
    const jobTitle = "E2E warranty dispute evidence page";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    await submitEvidence(claimWorker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const description = "The towel rail came loose again";
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      description,
    );
    await refuseWarrantyClaim(claimWorker.id, claim.id);
    const dispute = await raiseE2eWarrantyDisputeWithPhoto(
      "requester-1",
      claim.id,
      "The worker refused the repair.\nPlease check the photo.",
    );
    const evidenceUrl = `/operator/disputes/warranty/${claim.id}`;

    // 普通运营：新建一个 general Operator，在自己的 context 里登录。
    const generalPhone = "+64210000188";
    await repo.createUser({
      phone: generalPhone,
      role: "operator",
      operatorPermission: "general",
    });
    const generalContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const general = await generalContext.newPage();
      await login(general, generalPhone, evidenceUrl);
      await expect(general.getByText("General", { exact: true })).toBeVisible();
      await expect(
        general.getByRole("heading", {
          level: 1,
          name: "Warranty dispute",
          exact: true,
        }),
      ).toBeVisible();
      const claimCard = cardOf(general, "Claim");
      await expect(
        claimCard.getByRole("paragraph").filter({ hasText: description }),
      ).toHaveText(description);
      const claimRows = rowsOf(claimCard);
      await expect(cell(claimRows, "Original Worker")).toHaveText(
        claimWorker.id,
      );
      await expect(cell(claimRows, "Claim status")).toHaveText(/^Refused$/);
      const disputeCard = general
        .getByRole("heading", { level: 2, name: "Warranty dispute", exact: true })
        .locator("..");
      // 说明是用户原文，保留换行（innerText 里仍是两行）。
      const statement = disputeCard
        .getByRole("paragraph")
        .filter({ hasText: "The worker refused the repair." });
      await expect(statement).toHaveCount(1);
      expect(await statement.innerText()).toBe(
        "The worker refused the repair.\nPlease check the photo.",
      );
      const photos = disputeCard.locator("img");
      await expect(photos).toHaveCount(1);
      await expect(photos.nth(0)).toHaveAttribute(
        "src",
        `/photos/${dispute.photoRefs[0]}`,
      );
      // 照片真的读得回来（naturalWidth > 0，不是破图）。
      await expect
        .poll(() =>
          photos
            .nth(0)
            .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth),
        )
        .toBeGreaterThan(0);
      await expect(cell(rowsOf(disputeCard), "Raised")).toHaveText(/\d{4}/);

      // 裁决状态区块（#2106，票面 Browser check）：从 Dispute 列表点
      // Warranty 行进入证据页，区块恰好一个、显示「Not ruled」，待裁时没有
      // 裁决种类和金额行（否定断言前先断言区块唯一）。
      await general.goto("/operator/disputes");
      const warrantyRow = general
        .getByRole("row")
        .filter({ has: general.getByRole("link", { name: jobTitle, exact: true }) });
      await expect(warrantyRow).toHaveCount(1);
      await expect(warrantyRow.getByRole("cell").nth(0)).toHaveText("Warranty");
      await warrantyRow.getByRole("link", { name: jobTitle, exact: true }).click();
      await expect(general).toHaveURL(new RegExp(`${evidenceUrl}$`));
      const verdictSection = general.getByTestId("warranty-verdict");
      await expect(verdictSection).toHaveCount(1);
      await expect(
        general.getByRole("region", { name: "Ruling status", exact: true }),
      ).toHaveCount(1);
      const verdictRows = rowsOf(cardOf(general, "Ruling status"));
      await expect(cell(verdictRows, "Status")).toHaveText(/^Not ruled$/);
      await expect(cell(verdictRows, "Ruling")).toHaveCount(0);
      await expect(cell(verdictRows, "Refund amount")).toHaveCount(0);

      // 裁决表单（#2107）：待裁时区块后出表单，「Refund」「Reject」两个
      // 选项；金额框常驻（#2137：不开 JS 也可用，选驳回也能提交），不再
      // 是选了退款才出现。
      const verdictForm = general.getByTestId("warranty-verdict-form");
      await expect(verdictForm).toHaveCount(1);
      const refundRadio = verdictForm.getByRole("radio", { name: "Refund" });
      const rejectRadio = verdictForm.getByRole("radio", { name: "Reject" });
      await expect(refundRadio).toBeVisible();
      await expect(rejectRadio).toBeVisible();
      const amountInput = verdictForm.getByRole("textbox", {
        name: "Refund amount (NZD)",
      });
      await expect(amountInput).toBeVisible();
      await refundRadio.check();
      // 全角数字被 core 拒（parseGuaranteeAmount 只认 ASCII 数字）：金额
      // 字段下出错误提示、输入标 aria-invalid，表单还在，区块仍是
      // Not ruled（记录没写）。
      await amountInput.fill("１０");
      await verdictForm.getByRole("button", { name: "Submit ruling" }).click();
      await expect(
        verdictForm.getByText(
          "Enter a refund amount above NZ$0 and no more than the remaining Guarantee allowance for this job (refunds already paid and repair fees are deducted).",
        ),
      ).toBeVisible();
      await expect(amountInput).toHaveAttribute("aria-invalid", "true");
      await expect(cell(verdictRows, "Status")).toHaveText(/^Not ruled$/);

      // 填 10.00 再提交：裁决区块显示待财务确认与 NZ$10.00，表单不再出现。
      // 驳回 / 已结案与 zh-CN 文案由路由渲染用例覆盖。
      await amountInput.fill("10.00");
      await verdictForm.getByRole("button", { name: "Submit ruling" }).click();
      await expect(verdictSection).toHaveCount(1);
      await expect(cell(verdictRows, "Status")).toHaveText(
        /^Pending finance confirmation$/,
      );
      await expect(cell(verdictRows, "Ruling")).toHaveText(/^Refund$/);
      await expect(cell(verdictRows, "Refund amount")).toHaveText(
        /^NZ\$10\.00$/,
      );
      await expect(verdictForm).toHaveCount(0);

      // 提交后：页面主区域没有表单、没有按钮。
      await expect(general.locator("main form")).toHaveCount(0);
      await expect(general.getByRole("main").getByRole("button")).toHaveCount(0);

      // 未知 claimId：404 页面。
      const missing = await general.goto("/operator/disputes/warranty/no-such-id");
      expect(missing?.status()).toBe(404);
      await expect(
        general.getByRole("heading", { level: 1, name: "Page not found" }),
      ).toBeVisible();
    } finally {
      await generalContext.close();
    }

    // 财务（operator-1）：复用 operatorPage；单跑时落在 /login 或页头不是
    // Finance 档位才补登（写法同 #1334 的用例）。
    const operator = operatorPage!;
    await operator.goto("/operator/categories");
    const financeTag = operator.getByText("Finance", { exact: true });
    if (operator.url().includes("/login") || !(await financeTag.isVisible())) {
      await login(operator, "+64210000004", "/operator/categories");
      await operator.goto("/operator/categories");
    }
    await expect(financeTag).toBeVisible();
    const financeResponse = await operator.goto(evidenceUrl);
    expect(financeResponse?.status()).toBe(200);
    await expect(
      cardOf(operator, "Claim")
        .getByRole("paragraph")
        .filter({ hasText: description }),
    ).toHaveText(description);

    // Worker（worker-2）：页面与 .data 都是 403。单跑时没有会话会是 302，先补登。
    const worker = worker2Page!;
    const probe = await worker.request.get(evidenceUrl, { maxRedirects: 0 });
    if (probe.status() === 302) {
      await login(worker, "+64210000003", "/worker/jobs");
    }
    expect(
      (await worker.request.get(evidenceUrl, { maxRedirects: 0 })).status(),
    ).toBe(403);
    expect(
      (
        await worker.request.get(`${evidenceUrl}.data`, { maxRedirects: 0 })
      ).status(),
    ).toBe(403);
  });

  // WAR-015（#3121，票面 Browser check 的沉淀）：提交退款裁决按该 Job
  // 剩余的 Guarantee 额度校验。造数走真实命令层：Job 改价到 NZ$100，验收
  // 后第一张 Claim 被拒、财务另派 worker-2 返修费 NZ$30、提交并由
  // requester-1 确认（Guarantee 已付 30）；第二张 Claim 被拒后发起质保期
  // Dispute。普通运营从 Dispute 列表进证据页：退款 70.01 → 400 金额错误
  //（中英文文案都说剩余额度）、裁决未落库；70.00 → 待财务确认；财务确认
  // 后结案、Claim guaranteed。
  test("质保期 Dispute 退款裁决按剩余 Guarantee 额度校验：同 Job 已付返修费 30（Job NZ$100），普通运营提交 70.01 报金额错误、记录不变，70.00 进待财务确认，财务确认后结案、Claim guaranteed（#3121），发单方详情页额度用尽不出返修表单（#3320）", async ({
    browser,
  }) => {
    const claimWorker = await repo.createUser({
      phone: "+64210000221",
      role: "worker",
    });
    const jobTitle = "E2E warranty dispute remaining guarantee";
    const job = await publishE2eJob("requester-1", jobTitle);
    await changeE2eJobPrice("requester-1", job.id, 10000);
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    await submitEvidence(claimWorker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const facade = warrantyClaims();
    const firstClaim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      "The gate latch is loose",
    );
    await refuseWarrantyClaim(claimWorker.id, firstClaim.id);
    await facade.assignRepair("operator-1", firstClaim.id, "worker-2", "30");
    await facade.submitAssignedRepair("worker-2", firstClaim.id);
    await facade.confirm("requester-1", firstClaim.id);
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      "The gate latch is loose again",
    );
    await refuseWarrantyClaim(claimWorker.id, claim.id);
    await raiseE2eWarrantyDisputeWithPhoto(
      "requester-1",
      claim.id,
      "The worker refused the second repair.",
    );
    const evidenceUrl = `/operator/disputes/warranty/${claim.id}`;
    const verdictOf = async () =>
      (
        await pool.query<{
          verdict_kind: string | null;
          resolved_at: Date | null;
        }>(
          `select verdict_kind, resolved_at from warranty_disputes where claim_id = $1`,
          [claim.id],
        )
      ).rows;
    // 超额报错文案带剩余额度金额（#3320）：剩余 100 − 30 = 70。
    const remainingError =
      "The refund amount exceeds the remaining Guarantee allowance of NZ$70.00 for this job. Enter a smaller amount and submit again.";

    const generalPhone = "+64210000222";
    const generalOperator = await repo.createUser({
      phone: generalPhone,
      role: "operator",
      operatorPermission: "general",
    });
    const generalContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const general = await generalContext.newPage();
      await login(general, generalPhone, "/operator/disputes");
      const row = general
        .getByRole("row")
        .filter({ has: general.getByRole("link", { name: jobTitle, exact: true }) });
      await expect(row).toHaveCount(1);
      await row.getByRole("link", { name: jobTitle, exact: true }).click();
      await expect(general).toHaveURL(new RegExp(`${evidenceUrl}$`));
      const verdictRows = rowsOf(cardOf(general, "Ruling status"));
      await expect(cell(verdictRows, "Status")).toHaveText(/^Not ruled$/);

      // 1. 退款 70.01（剩余额度 100 − 30 = 70）：POST 回 400，金额字段出
      //    带剩余额度金额的超额文案、aria-invalid，裁决区仍 Not ruled，
      //    库里未落裁决。
      const form = general.getByTestId("warranty-verdict-form");
      await form.getByRole("radio", { name: "Refund" }).check();
      const amount = form.getByRole("textbox", { name: "Refund amount (NZD)" });
      await amount.fill("70.01");
      const rejected = general.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().includes(evidenceUrl),
      );
      await form.getByRole("button", { name: "Submit ruling" }).click();
      expect((await rejected).status()).toBe(400);
      await expect(form.getByText(remainingError, { exact: true })).toBeVisible();
      await expect(amount).toHaveAttribute("aria-invalid", "true");
      await expect(cell(verdictRows, "Status")).toHaveText(/^Not ruled$/);
      expect(await verdictOf()).toEqual([
        { verdict_kind: null, resolved_at: null },
      ]);

      // zh-CN：同样 70.01，超额错误文案含剩余额度 NZ$70.00；说明行仍含
      // 「剩余的 Guarantee 额度」。看完切回 en。
      await switchLang(general, "zh-CN", evidenceUrl);
      const zhForm = general.getByTestId("warranty-verdict-form");
      await zhForm.getByRole("radio", { name: "退款" }).check();
      await zhForm.getByRole("textbox", { name: "退款金额（NZD）" }).fill("70.01");
      await zhForm.getByRole("button", { name: "提交裁决" }).click();
      await expect(
        zhForm.getByText(
          "退款金额超过本单剩余 Guarantee 额度 NZ$70.00，请改小后重新提交。",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(zhForm.getByText(/剩余的 Guarantee 额度/)).toBeVisible();
      expect(await verdictOf()).toEqual([
        { verdict_kind: null, resolved_at: null },
      ]);
      await switchLang(general, "en", evidenceUrl);

      // 2. 恰等于剩余额度 70.00：待财务确认、NZ$70.00，表单消失。
      await form.getByRole("radio", { name: "Refund" }).check();
      await amount.fill("70.00");
      await form.getByRole("button", { name: "Submit ruling" }).click();
      await expect(cell(verdictRows, "Status")).toHaveText(
        /^Pending finance confirmation$/,
      );
      await expect(cell(verdictRows, "Refund amount")).toHaveText(
        /^NZ\$70\.00$/,
      );
      await expect(form).toHaveCount(0);

      // 2b. #3239：general 运营直接 POST intent=confirmVerdict（文档请求与
      //     .data 请求各一次）→ 都被财务门禁挡下 403，audit_log 条数不变。
      //     带上库里真实的 submittedAt（#3185 2/2：缺失是 400，挡在门禁前）。
      const auditCountBefore = await auditLogCount();
      const origin = new URL(general.url()).origin;
      const { rows: submittedRows } = await pool.query<{ submitted_at: Date }>(
        `select submitted_at from warranty_disputes where claim_id = $1`,
        [claim.id],
      );
      const submittedAt = submittedRows[0].submitted_at.toISOString();
      for (const suffix of ["", ".data"]) {
        const response = await general.request.post(
          `${origin}${evidenceUrl}${suffix}`,
          {
            form: { intent: "confirmVerdict", submittedAt },
            headers: { Origin: origin },
            maxRedirects: 0,
          },
        );
        expect(response.status()).toBe(403);
      }
      await expect.poll(auditLogCount).toBe(auditCountBefore);
    } finally {
      await generalContext.close();
    }

    // 3. 财务（operator-1，复用 operatorPage；单跑时补登）确认：结案，
    //    Claim 状态 Refunded under the Guarantee（guaranteed）。
    const operator = operatorPage!;
    await operator.goto("/operator/categories");
    const financeTag = operator.getByText("Finance", { exact: true });
    if (operator.url().includes("/login") || !(await financeTag.isVisible())) {
      await login(operator, "+64210000004", "/operator/categories");
      await operator.goto("/operator/categories");
    }
    await expect(financeTag).toBeVisible();
    await operator.goto(evidenceUrl);
    const financeRows = rowsOf(cardOf(operator, "Ruling status"));
    await expect(cell(financeRows, "Status")).toHaveText(
      /^Pending finance confirmation$/,
    );
    const confirm = operator.getByRole("button", { name: "Confirm ruling" });
    await expect(confirm).toHaveCount(1);
    await confirm.click();
    await expect(cell(financeRows, "Status")).toHaveText(/^Resolved$/);
    await expect(confirm).toHaveCount(0);
    await expect(
      cell(rowsOf(cardOf(operator, "Claim")), "Claim status"),
    ).toHaveText(/^Refunded under the Guarantee$/);
    await expect
      .poll(async () => (await facade.getForOperator(claim.id))?.claim.status)
      .toBe("guaranteed");

    // 3b. #3320（票面 Browser check 1）：返修费 30 + 退款 70 = Job 价
    //     NZ$100，本单 Guarantee 已赔满、仍在质保期内。requester-1 打开
    //     详情页：质保卡唯一，没有「Request a Warranty Claim」按钮，出现
    //     额度用尽说明，不出现「质保期已结束」文案。
    const requester = requesterPage!;
    const requesterJobUrl = `/requester/jobs/${job.id}`;
    await requester.goto(requesterJobUrl);
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, requesterJobUrl);
    }
    await expect(requester).toHaveURL(requesterJobUrl);
    const requesterWarrantyCard = requester
      .getByRole("heading", { level: 2, name: "Warranty", exact: true })
      .locator("..");
    await expect(requesterWarrantyCard).toHaveCount(1);
    await expect(
      requesterWarrantyCard.getByTestId("requester-warranty-guarantee-exhausted"),
    ).toHaveText(
      "This job's Guarantee allowance is used up, so no new Warranty Claim can be requested.",
    );
    await expect(
      requesterWarrantyCard.getByRole("button", {
        name: "Request a Warranty Claim",
      }),
    ).toHaveCount(0);
    await expect(
      requesterWarrantyCard.getByText("The warranty period has ended.", {
        exact: true,
      }),
    ).toHaveCount(0);

    // 3c. #3647（WAR-044，方案 A）：入口隐藏之外，后端也拒绝。requester-1
    //     在详情页里现建原生表单伪造 POST intent=raiseWarrantyClaim：回
    //     409，页面出现与额度用尽说明同文案的 alert；本单 Claim 数不变、
    //     原 Worker 没收到新通知（不建 Claim、不发通知）。
    const claimCountOf = async () => {
      const { rows } = await pool.query<{ count: string }>(
        `select count(*) from warranty_claims where job_id = $1`,
        [job.id],
      );
      return Number(rows[0].count);
    };
    const workerNoticeCountOf = async () => {
      const { rows } = await pool.query<{ count: string }>(
        `select count(*) from notifications where user_id = $1`,
        [claimWorker.id],
      );
      return Number(rows[0].count);
    };
    const claimsBeforeForged = await claimCountOf();
    const noticesBeforeForged = await workerNoticeCountOf();
    const forgedResponse = requester.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === requesterJobUrl,
    );
    await submitNativeForm(requester, requesterJobUrl, {
      intent: "raiseWarrantyClaim",
      description: "Forged claim after the Guarantee is used up",
    });
    expect((await forgedResponse).status()).toBe(409);
    await expect(
      requester.getByRole("alert").filter({
        hasText:
          "This job's Guarantee allowance is used up, so no new Warranty Claim can be requested.",
      }),
    ).toHaveCount(1);
    expect(await claimCountOf()).toBe(claimsBeforeForged);
    expect(await workerNoticeCountOf()).toBe(noticesBeforeForged);

    // 4. #3239：财务从导航进「Audit log」页，这张 Claim 有提交、确认各一行：
    //    操作人分别是 general 运营与 operator-1（没显示名的账号显缩短 id，
    //    #3306），数据主体是原 Worker（没有显示名时显缩短 id），对象
    //    warrantyClaim <缩短 id>，范围 Platform，理由 —。
    await openAuditLogFromNav(operator);
    const originalWorker = shortId(claimWorker.id); // 没有显示名时显缩短 id（#3306）
    const submittedRow = warrantyAuditRow(
      operator,
      claim.id,
      "Warranty Dispute verdict submitted",
    );
    await expect(submittedRow).toBeVisible();
    await expect(submittedRow.getByRole("cell")).toHaveText([
      /\S/,
      shortId(generalOperator.id),
      "Warranty Dispute verdict submitted",
      originalWorker,
      `warrantyClaim ${shortId(claim.id)}`,
      "Platform",
      "—",
    ]);
    const confirmedRow = warrantyAuditRow(
      operator,
      claim.id,
      "Warranty Dispute verdict confirmed",
    );
    await expect(confirmedRow).toBeVisible();
    await expect(confirmedRow.getByRole("cell")).toHaveText([
      /\S/,
      "Operator 1",
      "Warranty Dispute verdict confirmed",
      originalWorker,
      `warrantyClaim ${shortId(claim.id)}`,
      "Platform",
      "—",
    ]);

    // 5. WAR-038（#3328，票面 Browser check 1、2）：财务确认退款裁决记了
    //    Recovery 之后，原 Worker 的通知页恰好一条 Recovery 通知（服务端
    //    真实 notifier 写库），不带 NZ$ 金额（#27）；zh-CN 文案齐全；点它
    //    进入这张 Assignment 的详情页。
    const recoveryNotice = `The platform paid a warranty refund for job "${jobTitle}" and recorded a Recovery against you; it will be deducted from your future payouts.`;
    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const worker = await workerContext.newPage();
      await login(worker, "+64210000221", "/worker/notifications");
      await expect(worker).toHaveURL(/\/worker\/notifications$/);
      const noticeRows = worker
        .locator("ul li")
        .filter({ hasText: "recorded a Recovery against you" });
      await expect(noticeRows).toHaveCount(1);
      await expect(noticeRows).toContainText(recoveryNotice);
      await expect(noticeRows).not.toContainText("NZ$");

      await switchLang(worker, "zh-CN", "/worker/notifications");
      const zhRow = worker.locator("ul li").filter({
        hasText: `工单「${jobTitle}」的质保赔付已由平台先行支付，并为你记了一笔 Recovery，之后会从你的打款中扣回。`,
      });
      await expect(zhRow).toHaveCount(1);
      await expect(zhRow).not.toContainText("NZ$");
      await switchLang(worker, "en", "/worker/notifications");
      await expect(noticeRows).toHaveCount(1);

      await noticeRows.getByRole("button").click();
      await expect(worker).toHaveURL(
        new RegExp(`/worker/assignments/${assignment.id}$`),
      );
      await expect(
        worker.getByRole("heading", { level: 1 }).filter({ hasText: jobTitle }),
      ).toBeVisible();
    } finally {
      await workerContext.close();
    }
  });

  // 质保期 Dispute 3b（#2026，#1336 拆 2/3，票面 Browser check 的沉淀）：
  // Claim 详情页进入质保期 Dispute 证据页。造数走真实命令层（同 #2025 的
  // 用例，换一套手机号和 Job 标题）：两张验收过的 Job 各发起 Claim、原
  // Worker 拒绝，其中一张 Requester 带 1 张照片发起 Dispute。普通运营（新建
  // 的 general Operator，自己的 context）从侧栏「Warranty claims」进入队列，
  // 点开有 Dispute 的 Claim：Claim 卡片里有链接「View dispute」、href 指向
  // /operator/disputes/warranty/<claimId>；点进去地址变过去，页面上有 Claim
  // 描述和 Dispute 说明。打开没有 Dispute 的 Claim：Claim 卡片唯一、里面
  // 没有这个链接。finance 与已结案 Dispute 由
  // app/routes/operator.warranty-claims.test.ts 覆盖。
  test("普通运营从 Warranty claims 队列点开有质保期 Dispute 的 Claim：Claim 卡片有「View dispute」链接，点进证据页看到 Claim 描述与 Dispute 说明；没有 Dispute 的 Claim 没有链接（#2026）", async ({
    browser,
  }) => {
    async function refusedClaim(
      workerPhone: string,
      jobTitle: string,
      description: string,
    ) {
      const claimWorker = await repo.createUser({
        phone: workerPhone,
        role: "worker",
      });
      const job = await publishE2eJob("requester-1", jobTitle);
      const assignment = await grabAndCheckIn(claimWorker.id, job.id);
      await submitEvidence(claimWorker.id, assignment.id);
      await acceptAssignment("requester-1", assignment.id);
      const claim = await raiseWarrantyClaim(
        "requester-1",
        assignment.id,
        description,
      );
      await refuseWarrantyClaim(claimWorker.id, claim.id);
      return claim;
    }
    const disputedTitle = "E2E warranty claim links to dispute";
    const disputedDescription = "The mirror fixing came loose again";
    const disputed = await refusedClaim(
      "+64210000189",
      disputedTitle,
      disputedDescription,
    );
    await raiseE2eWarrantyDisputeWithPhoto(
      "requester-1",
      disputed.id,
      "The worker refused to fix the mirror.",
    );
    const plainDescription = "The letterbox door is stuck again";
    const plain = await refusedClaim(
      "+64210000197",
      "E2E warranty claim without dispute",
      plainDescription,
    );

    const generalPhone = "+64210000198";
    await repo.createUser({
      phone: generalPhone,
      role: "operator",
      operatorPermission: "general",
    });
    const generalContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const general = await generalContext.newPage();
      await login(general, generalPhone, "/operator/categories");
      await expect(general.getByText("General", { exact: true })).toBeVisible();

      // 侧栏「Warranty claims」→ 队列 → 点开有 Dispute 的那张。
      await general
        .getByRole("navigation", { name: "Operator main navigation" })
        .getByRole("link", { name: "Warranty claims" })
        .click();
      await expect(general).toHaveURL(/\/operator\/warranty-claims$/);
      await general
        .getByRole("link", { name: disputedTitle, exact: true })
        .click();
      await expect(general).toHaveURL(
        new RegExp(`/operator/warranty-claims/${disputed.id}$`),
      );
      const claimCard = cardOf(general, "Claim");
      await expect(claimCard).toHaveCount(1);
      const viewDispute = claimCard.getByRole("link", {
        name: "View dispute",
        exact: true,
      });
      await expect(viewDispute).toHaveAttribute(
        "href",
        `/operator/disputes/warranty/${disputed.id}`,
      );

      // 点进证据页：Claim 描述与 Dispute 说明都在。
      await viewDispute.click();
      await expect(general).toHaveURL(
        new RegExp(`/operator/disputes/warranty/${disputed.id}$`),
      );
      await expect(
        cardOf(general, "Claim")
          .getByRole("paragraph")
          .filter({ hasText: disputedDescription }),
      ).toHaveText(disputedDescription);
      await expect(
        general
          .getByRole("heading", { level: 2, name: "Warranty dispute", exact: true })
          .locator("..")
          .getByRole("paragraph")
          .filter({ hasText: "The worker refused to fix the mirror." }),
      ).toHaveCount(1);

      // 没有 Dispute 的 Claim：卡片唯一，里面没有链接。
      await general.goto(`/operator/warranty-claims/${plain.id}`);
      const plainCard = cardOf(general, "Claim");
      await expect(plainCard).toHaveCount(1);
      await expect(
        plainCard.getByRole("paragraph").filter({ hasText: plainDescription }),
      ).toHaveText(plainDescription);
      await expect(
        plainCard.getByRole("link", { name: "View dispute" }),
      ).toHaveCount(0);
    } finally {
      await generalContext.close();
    }
  });

  // 质保期 Dispute 财务驳回退回重填（#3184，#3122 拆 1/3，Browser check 的
  // 请求级沉淀；页面按钮由 #3186 接上，本票只有路由 intent）：造数走真实
  // 命令层（同 #2025 的用例，换一套手机号和 Job 标题），普通运营提交退款
  // 10.00 后待财务确认。非财务（提交人本人即普通运营、Worker）对页面与
  // .data 发 intent=rejectVerdict 都是 403、记录不变；财务带不一致的
  // submittedAt 驳回 409、记录不变；带页面读到的 submittedAt 驳回后回跳
  // 本页、区块变 Not ruled、提交表单重新出现、库里四列清空；财务本人
  // 重新提交 12.00 后自己驳回 403；另一名财务确认后 Resolved，再驳回
  // 409。Requester、权限列空值 / 脏值与解析失败的 submittedAt 由
  // app/routes/operator.disputes.warranty.$claimId.test.ts 覆盖。
  // #3240：被拒的驳回（403 / 409）audit_log 条数都不变；驳回成功恰好
  // 多一条，财务从导航进「Audit log」页看到这张 Claim 恰好一行「Warranty
  // Dispute verdict rejected」（操作人驳回的财务、数据主体原 Worker、对象
  // warrantyClaim <claimId>、范围 Platform、理由 —），切中文后动作显示
  // 「驳回质保期 Dispute 裁决」。
  test("质保期 Dispute 财务驳回退回重填：非财务与提交人本人驳回 403，submittedAt 不一致或已结案 409，财务驳回后回到 Not ruled、可重新提交并由另一名财务确认结案；只有驳回成功写一条 warrantyDispute.rejectVerdict 审计（#3184 / #3240）", async ({
    browser,
  }) => {
    const claimWorker = await repo.createUser({
      phone: "+64210000404",
      role: "worker",
    });
    const job = await publishE2eJob(
      "requester-1",
      "E2E warranty verdict rejection",
    );
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    await submitEvidence(claimWorker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      "The shower screen leaks again",
    );
    await refuseWarrantyClaim(claimWorker.id, claim.id);
    await raiseE2eWarrantyDisputeWithPhoto(
      "requester-1",
      claim.id,
      "Worker refused to reseal the shower screen.",
    );
    const generalPhone = "+64210000405";
    const financePhone = "+64210000406";
    const otherFinancePhone = "+64210000407";
    const general = await repo.createUser({
      phone: generalPhone,
      role: "operator",
      operatorPermission: "general",
    });
    const finance = await repo.createUser({
      phone: financePhone,
      role: "operator",
      operatorPermission: "finance",
    });
    await repo.createUser({
      phone: otherFinancePhone,
      role: "operator",
      operatorPermission: "finance",
    });
    await warrantyClaims().submitDisputeVerdict(general.id, claim.id, {
      kind: "refund",
      amount: "10.00",
    });
    const evidenceUrl = `/operator/disputes/warranty/${claim.id}`;

    const readVerdict = async () => {
      const { rows } = await pool.query<{
        verdict_kind: string | null;
        amount_cents: string | null;
        submitted_by: string | null;
        submitted_at: Date | null;
        resolved_at: Date | null;
      }>(
        `select verdict_kind, amount_cents, submitted_by, submitted_at, resolved_at
           from warranty_disputes where claim_id = $1`,
        [claim.id],
      );
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    // 页面文档 POST 与 .data POST 都发一遍，返回两个状态码（不跟重定向）。
    const postReject = async (page: Page, submittedAt: string) => {
      const origin = new URL(page.url()).origin;
      const statuses: number[] = [];
      for (const suffix of ["", ".data"]) {
        const response = await page.request.post(
          `${origin}${evidenceUrl}${suffix}`,
          {
            form: { intent: "rejectVerdict", submittedAt },
            headers: { Origin: origin },
            maxRedirects: 0,
          },
        );
        statuses.push(response.status());
      }
      return statuses;
    };

    const submitted = await readVerdict();
    expect(submitted.submitted_by).toBe(general.id);
    const firstSubmittedAt = submitted.submitted_at!.toISOString();
    // #3240：被拒的驳回不写审计，以这里的条数为基线。
    const auditCountBefore = await auditLogCount();

    // ---- 非财务：提交人本人（普通运营）与 Worker 都 403，记录不变。----
    const outsiderContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await outsiderContext.newPage();
      await login(page, generalPhone, evidenceUrl);
      expect(await postReject(page, firstSubmittedAt)).toEqual([403, 403]);
    } finally {
      await outsiderContext.close();
    }
    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await workerContext.newPage();
      await login(page, "+64210000404", "/worker/jobs");
      expect(await postReject(page, firstSubmittedAt)).toEqual([403, 403]);
    } finally {
      await workerContext.close();
    }
    expect(await readVerdict()).toEqual(submitted);
    await expect.poll(auditLogCount).toBe(auditCountBefore);

    // ---- 财务：不一致的 submittedAt 409；页面读到的值驳回后回到 Not
    // ruled，重新提交 12.00，自己驳回 403。----
    const financeContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await financeContext.newPage();
      await login(page, financePhone, evidenceUrl);
      const rows = rowsOf(cardOf(page, "Ruling status"));
      await expect(cell(rows, "Status")).toHaveText(
        /^Pending finance confirmation$/,
      );
      const staleSubmittedAt = new Date(
        Date.parse(firstSubmittedAt) - 1000,
      ).toISOString();
      expect(await postReject(page, staleSubmittedAt)).toEqual([409, 409]);
      expect(await readVerdict()).toEqual(submitted);
      await expect.poll(auditLogCount).toBe(auditCountBefore);

      await submitNativeForm(page, evidenceUrl, {
        intent: "rejectVerdict",
        submittedAt: firstSubmittedAt,
      });
      await expect(cell(rows, "Status")).toHaveText(/^Not ruled$/);
      await expect(page).toHaveURL(new RegExp(`${evidenceUrl}$`));
      const form = page.getByTestId("warranty-verdict-form");
      await expect(form).toBeVisible();
      expect(await readVerdict()).toMatchObject({
        verdict_kind: null,
        amount_cents: null,
        submitted_by: null,
        submitted_at: null,
        resolved_at: null,
      });
      // #3240：驳回成功恰好多一条审计。
      await expect.poll(auditLogCount).toBe(auditCountBefore + 1);

      await form.getByRole("radio", { name: "Refund" }).check();
      await form
        .getByRole("textbox", { name: "Refund amount (NZD)" })
        .fill("12.00");
      await form.getByRole("button", { name: "Submit ruling" }).click();
      await expect(cell(rows, "Status")).toHaveText(
        /^Pending finance confirmation$/,
      );
      await expect(cell(rows, "Refund amount")).toHaveText(/^NZ\$12\.00$/);
      const resubmitted = await readVerdict();
      expect(resubmitted.submitted_by).toBe(finance.id);
      // 重新提交本身写一条 submitVerdict（#3239），自己驳回 403 不再加。
      const auditCountResubmitted = await auditLogCount();
      expect(
        await postReject(page, resubmitted.submitted_at!.toISOString()),
      ).toEqual([403, 403]);
      expect(await readVerdict()).toEqual(resubmitted);
      await expect.poll(auditLogCount).toBe(auditCountResubmitted);
    } finally {
      await financeContext.close();
    }

    // ---- 另一名财务确认结案；已结案再驳回 409。----
    const otherContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await otherContext.newPage();
      await login(page, otherFinancePhone, evidenceUrl);
      const rows = rowsOf(cardOf(page, "Ruling status"));
      await page.getByRole("button", { name: "Confirm ruling" }).click();
      await expect(cell(rows, "Status")).toHaveText(/^Resolved$/);
      await expect(cell(rows, "Refund amount")).toHaveText(/^NZ\$12\.00$/);
      const resolved = await readVerdict();
      expect(resolved.resolved_at).not.toBeNull();
      const auditCountResolved = await auditLogCount();
      expect(
        await postReject(page, resolved.submitted_at!.toISOString()),
      ).toEqual([409, 409]);
      expect(await readVerdict()).toEqual(resolved);
      await expect.poll(auditLogCount).toBe(auditCountResolved);

      // #3240：从导航进「Audit log」页，这张 Claim 恰好一行驳回记录：操作人
      // 是驳回的财务（没显示名的账号显缩短 id，#3306），数据主体是原
      // Worker（同样显缩短 id）。
      await openAuditLogFromNav(page);
      const rejectedRow = warrantyAuditRow(
        page,
        claim.id,
        "Warranty Dispute verdict rejected",
      );
      await expect(rejectedRow).toHaveCount(1);
      await expect(rejectedRow.getByRole("cell")).toHaveText([
        /\S/,
        shortId(finance.id),
        "Warranty Dispute verdict rejected",
        shortId(claimWorker.id),
        `warrantyClaim ${shortId(claim.id)}`,
        "Platform",
        "—",
      ]);
      // 切中文：同一行动作显示「驳回质保期 Dispute 裁决」。
      await page.waitForLoadState("networkidle");
      await page.getByLabel("Language").selectOption("zh-CN");
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      await expect(
        page.getByRole("heading", { level: 1, name: "审计记录" }),
      ).toBeVisible();
      const rejectedRowZh = warrantyAuditRow(
        page,
        claim.id,
        "驳回质保期 Dispute 裁决",
      );
      await expect(rejectedRowZh).toHaveCount(1);
      await expect(rejectedRowZh.getByRole("cell").nth(5)).toHaveText("平台");
    } finally {
      await otherContext.close();
    }
  });

  // 质保期 Dispute 2a（#1978，#1335 拆 1/2，票面 Browser check 的沉淀）：
  // Requester 在 Job 详情页质保区块对 refused 的 Claim 走页面发起 Dispute。
  // 造数走真实命令层（同 #1334 的用例，换一套手机号和 Job 标题）：验收 →
  // 发起 Claim → 原 Worker 拒绝。requester-1 打开详情页：质保区块这张 Claim
  // 恰好一行、状态「Worker declined the repair」，带「Raise a Dispute」表单；
  // 填说明、传 1 张照片提交后，这一行显示「Dispute submitted, waiting for
  // the Operator's decision」，表单消失；刷新后不变（已落库），
  // warranty_disputes 恰好一条、带 1 张照片，Claim 状态仍是 refused。
  test("requester-1 在 Job 详情页对 refused 的 Warranty Claim 发起质保期 Dispute（说明 + 1 张照片）：这条 Claim 显示等待 Operator 裁决，表单消失（#1978）", async () => {
    const claimWorker = await repo.createUser({
      phone: "+64210000183",
      role: "worker",
    });
    const jobTitle = "E2E warranty dispute via page";
    const job = await publishE2eJob("requester-1", jobTitle);
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    await submitEvidence(claimWorker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const description = "The cabinet door hinge broke again";
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      description,
    );
    await refuseWarrantyClaim(claimWorker.id, claim.id);

    const requester = requesterPage!;
    const detailUrl = `/requester/jobs/${job.id}`;
    await requester.goto(detailUrl);
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, detailUrl);
    }
    const warrantyCard = requester
      .getByRole("heading", { level: 2, name: "Warranty", exact: true })
      .locator("..");
    const claims = warrantyCard.getByRole("listitem");
    await expect(claims).toHaveCount(1);
    const claimRow = claims.nth(0);
    await expect(
      claimRow.getByText("Worker declined the repair", { exact: true }),
    ).toBeVisible();
    await expect(claimRow.getByText(description)).toBeVisible();
    const submit = claimRow.getByRole("button", { name: "Raise a Dispute" });
    await expect(submit).toHaveCount(1);

    await claimRow
      .getByLabel("Describe what went wrong (required)")
      .fill("The worker refused to fix the hinge");
    await claimRow.locator('input[name="photos"]').setInputFiles(PLACEHOLDER_PHOTO);
    await submit.click();

    const pendingText = "Dispute submitted, waiting for the Operator's decision";
    await expect(claims).toHaveCount(1);
    await expect(claimRow.getByText(pendingText, { exact: true })).toBeVisible();
    await expect(
      claimRow.getByRole("button", { name: "Raise a Dispute" }),
    ).toHaveCount(0);
    await requester.reload();
    await expect(claims).toHaveCount(1);
    await expect(claimRow.getByText(pendingText, { exact: true })).toBeVisible();
    await expect(
      claimRow.getByRole("button", { name: "Raise a Dispute" }),
    ).toHaveCount(0);

    const rows = (
      await pool.query<{ statement: string; photo_count: number }>(
        `select statement->>'text' as statement,
                jsonb_array_length(photo_refs)::int as photo_count
           from warranty_disputes where claim_id = $1`,
        [claim.id],
      )
    ).rows;
    expect(rows).toEqual([
      { statement: "The worker refused to fix the hinge", photo_count: 1 },
    ]);
    const claimStatus = (
      await pool.query<{ status: string }>(
        `select status from warranty_claims where id = $1`,
        [claim.id],
      )
    ).rows[0]?.status;
    expect(claimStatus).toBe("refused");
  });

  // #1682（#1596 后续，票面 Browser check 的沉淀）：送货类 Job 的返修单页
  // 下发送达地址。造数同 #1593（Claim id、手机号、Job 标题换一套，类目换
  // delivery；delivery 预置 0 天质保，Claim 直接插库）：财务另派 worker-2
  // 后，worker-2 打开返修单页——assigned 时「Address」行下面有恰好一行
  // 「Drop-off address」，含送达街道、城区、城市、邮编，旁边一个「Open in
  // Maps」链接，href 的 query 是同一串送达地址；.data 带 dropoffAddress /
  // dropoffMapUrl。原 Worker 打开同一地址 404、响应体不含送达街道。返修单
  // 结束（completed，直接改库：确认完成会记账，这里只验地址收回，不走
  // Requester 确认）后刷新：送达地址行、两个地图链接都不在，只剩城区，
  // .data 也没有这两个键和送达街道。
  test("送货类 Job 的返修单页：assigned 时被指派的 worker-2 看到送达地址行和对应的 Open in Maps 链接，原 Worker 404，返修单 completed 后刷新送达地址与链接都收回、只剩城区（#1682）", async ({
    browser,
  }) => {
    const claimWorkerPhone = "+64210000166";
    const claimWorker = await repo.createUser({
      phone: claimWorkerPhone,
      role: "worker",
    });
    const jobTitle = "E2E warranty repair delivery job";
    const job = await publishE2eJob("requester-1", jobTitle, "delivery");
    const assignment = await grabAndCheckIn(claimWorker.id, job.id);
    const claimId = "e2e-wc-repair-dropoff";
    await pool.query(
      `insert into warranty_claims
         (id, assignment_id, job_id, requester_id, worker_id, description,
          status, raised_at)
       values
         ($1, $2, $3, 'requester-1', $4, $5::jsonb, 'refused', now())`,
      [
        claimId,
        assignment.id,
        job.id,
        claimWorker.id,
        JSON.stringify({ text: "Timber arrived split", lang: "en" }),
      ],
    );

    // 财务另派 worker-2、NZ$50（写法同 #1593：复用 operatorPage，单跑或
    // 档位不对时补登）。
    const operator = operatorPage!;
    const claimDetailUrl = `/operator/warranty-claims/${claimId}`;
    await operator.goto(claimDetailUrl);
    const financeTag = operator.getByText("Finance", { exact: true });
    if (operator.url().includes("/login") || !(await financeTag.isVisible())) {
      await login(operator, "+64210000004", claimDetailUrl);
    }
    await expect(financeTag).toBeVisible();
    await operator.getByLabel("Worker id", { exact: true }).fill("worker-2");
    await operator.getByLabel("Repair fee (NZD)", { exact: true }).fill("50");
    await operator.getByRole("button", { name: "Reassign", exact: true }).click();
    await expect(
      operator.getByRole("heading", {
        name: "Reassigned repair",
        exact: true,
      }),
    ).toHaveCount(1);

    // 1. worker-2 打开返修单页（assigned）：Address 行恰好一个（主地址），
    //    「Drop-off address」行恰好一个，含送达地址整串；页面上「Open in
    //    Maps」链接两个，送达那一格里恰好一个，href 的 query 是送达地址。
    const worker2 = worker2Page!;
    const repairUrl = `/worker/warranty-repairs/${claimId}`;
    await worker2.goto(repairUrl);
    if (worker2.url().includes("/login")) {
      await login(worker2, WORKER2_PHONE, repairUrl);
    }
    const detailRows = worker2.locator("dl");
    await expect(detailRows).toHaveCount(1);
    await expect(cell(detailRows, "Status")).toHaveText(/^Assigned$/);
    const dropoffLine = "128 Ponsonby Road, Ponsonby, Auckland, 1011";
    await expect(cell(detailRows, "Address")).toHaveCount(1);
    await expect(cell(detailRows, "Address")).toContainText(
      "1 Smoke Test Lane, Mount Wellington, Auckland, 1060",
    );
    const dropoffCell = cell(detailRows, "Drop-off address");
    await expect(dropoffCell).toHaveCount(1);
    await expect(dropoffCell).toContainText(dropoffLine);
    await expect(
      worker2.getByRole("link", { name: "Open in Maps" }),
    ).toHaveCount(2);
    const dropoffMaps = dropoffCell.getByRole("link", { name: "Open in Maps" });
    await expect(dropoffMaps).toHaveCount(1);
    await expect(dropoffMaps).toHaveAttribute(
      "href",
      `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(dropoffLine)}`,
    );
    const activeData = await worker2.request.get(`${repairUrl}.data`);
    expect(activeData.status()).toBe(200);
    const activeBody = await activeData.text();
    expect(activeBody).toContain('"dropoffAddress"');
    expect(activeBody).toContain('"dropoffMapUrl"');
    expect(activeBody).toContain("128 Ponsonby Road");

    // 2. 原 Worker 打开同一地址：404，响应体不含送达街道。
    const claimWorkerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const claimWorkerPage = await claimWorkerContext.newPage();
    try {
      await login(claimWorkerPage, claimWorkerPhone, "/");
      const denied = await claimWorkerPage.goto(repairUrl);
      expect(denied?.status()).toBe(404);
      await expect(
        claimWorkerPage.getByRole("heading", { name: "Page not found" }),
      ).toBeVisible();
      expect(await denied?.text()).not.toContain("128 Ponsonby Road");
    } finally {
      await claimWorkerContext.close();
    }

    // 3. 返修单 completed（Claim closed）后刷新：状态 Completed、城区那一行
    //    恰好一个（先确认页面渲染了），送达地址行、主地址行、地图链接、
    //    送达街道都为 0；.data 也没有 dropoffAddress / dropoffMapUrl 键。
    await pool.query(
      `update warranty_repairs set status = 'completed', completed_at = now()
         where claim_id = $1 and status in ('assigned', 'submitted')`,
      [claimId],
    );
    await pool.query(
      `update warranty_claims set status = 'closed', closed_at = now()
         where id = $1`,
      [claimId],
    );
    await worker2.reload();
    await expect(cell(detailRows, "Status")).toHaveText(/^Completed$/);
    await expect(cell(detailRows, "Suburb")).toHaveText(/^Mount Wellington$/);
    await expect(cell(detailRows, "Drop-off address")).toHaveCount(0);
    await expect(cell(detailRows, "Address")).toHaveCount(0);
    await expect(worker2.getByText("128 Ponsonby Road")).toHaveCount(0);
    await expect(
      worker2.getByRole("link", { name: "Open in Maps" }),
    ).toHaveCount(0);
    const endedData = await worker2.request.get(`${repairUrl}.data`);
    expect(endedData.status()).toBe(200);
    const endedBody = await endedData.text();
    expect(endedBody).toContain("Mount Wellington");
    expect(endedBody).not.toContain("128 Ponsonby Road");
    expect(endedBody).not.toContain('"dropoffAddress"');
    expect(endedBody).not.toContain('"dropoffMapUrl"');
  });

  // #1614（票面 Browser check 的沉淀）：Requester 一侧的打回记录。Requester
  // 从「我的工单」列表点标题进详情页（不手输地址），在验收区走 UI 表单
  // 打回（写法照 #768 用例；不用 rejectOnce——它的理由是固定的，分不出
  // 两次打回）：提交后 302 回本页，「打回记录」列出这一次的原因和照片；
  // 重交后再走一次 UI 表单（按钮换成「Open a Dispute」，#990）直接进
  // Dispute，「打回记录」按先后列出两次、各自的原因和照片都在。桌面
  // en / zh-CN 与 390 宽各截一张浏览器验收图。
  // 放在最后：本票新增一张没结的单（disputed 仍占收入页锁定中），排在
  // #686 收入页用例（写死锁定金额）之后才不改坏它（同 #1177）。Category
  // 用 delivery：#384 用例已把 worker-1 的可见 Category 改成只剩 delivery。
  test("打回的 Requester 侧：从「我的工单」点进详情，「打回记录」按序列出两次打回的原因与照片，桌面 en / zh-CN 与 390 宽截图（#1614）", async () => {
    // 标题里不要带「rejection history」：按可访问名找「打回记录」标题时，
    // h1 里的 Job 标题会被子串命中。
    const title = "E2E requester rejections job";
    const job = await publishE2eJob("requester-1", title, "delivery");
    // 整套跑到这里 worker-1 名下进行中的单已到 newcomer 并发上限：只在
    // 抢单期间临时调高，造完按快照恢复（写法同 #1570 用例）。
    const tierRulesBefore = await repo.listTierRules();
    await repo.saveTierRules(
      tierRulesBefore.map((rule) =>
        rule.tier === "newcomer"
          ? { ...rule, maxConcurrentAssignments: 100 }
          : rule,
      ),
    );
    let assignment: Awaited<ReturnType<typeof grabAndCheckIn>>;
    try {
      assignment = await grabAndCheckIn("worker-1", job.id);
      await submitEvidence("worker-1", assignment.id);
    } finally {
      await repo.saveTierRules(tierRulesBefore);
    }
    const detailUrl = `/requester/jobs/${job.id}`;
    // 两次打回的理由（票面 Browser check）：用户内容保存原文；e2e 的翻译
    // 上游是回 503 的桩（#1359），两种界面语言下都只显示原文。
    const reasons = ["门没装好", "还是没装好"] as const;

    const requester = requesterPage!;
    // 单跑（--grep 过滤）时落在 /login 才补登录（写法同 #1595 用例）。
    await requester.goto("/requester/jobs");
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, "/requester/jobs");
    }
    // 入口：「我的工单」PC 表格里这张单的标题链接恰好一个（手机卡片列表
    // 在桌面视口收起来，所以限定在 table 里），点它进详情页。
    const detailLink = requester
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: title })
      .locator(`a[href="${detailUrl}"]`);
    await expect(detailLink).toHaveCount(1);
    await detailLink.click();
    await expect(requester).toHaveURL(new RegExp(`${detailUrl}$`));

    const h1 = requester.getByRole("heading", { level: 1 });
    await expect(
      h1.getByText("Evidence submitted", { exact: true }),
    ).toBeVisible();
    // 没打回过：整块「打回记录」不渲染（先断言页面主体 h1 的徽章可见，
    // 这里的否定断言才不会空过，#1101）。exact + level 2：只认记录卡的
    // 标题，不被 h1 里的 Job 标题子串命中。
    await expect(
      requester.getByRole("heading", {
        level: 2,
        name: "Rejection history",
        exact: true,
      }),
    ).toHaveCount(0);

    /**
     * 断言「打回记录」卡片：标题恰好一个，卡片是标题的父节点；按先后
     * 列出 expected 每一条——时间标签、原因原文、一张打回照片（src 是
     * /photos/<ref>，并且真的解码出来）。卡片里的 img 恰好与打回次数
     * 相同：只有打回照片，不带打回时完工照片的快照（evidencePhotoRefs）。
     */
    const expectHistory = async (
      labels: { title: string; alt: string; time: RegExp },
      expected: readonly string[],
    ) => {
      const heading = requester.getByRole("heading", {
        level: 2,
        name: labels.title,
        exact: true,
      });
      await expect(heading).toHaveCount(1);
      const card = heading.locator("..");
      const items = card.getByRole("listitem");
      await expect(items).toHaveCount(expected.length);
      const srcs: string[] = [];
      for (const [index, reason] of expected.entries()) {
        const item = items.nth(index);
        await expect(
          item.getByRole("heading", { level: 3 }),
        ).toHaveText(labels.time);
        await expect(item.getByText(reason, { exact: true })).toHaveCount(1);
        const photo = item.locator(`img[alt='${labels.alt}']`);
        await expect(photo).toHaveCount(1);
        srcs.push((await photo.getAttribute("src")) ?? "");
        await expect
          .poll(() =>
            photo.evaluate((el) => (el as HTMLImageElement).naturalWidth),
          )
          .toBeGreaterThan(0);
      }
      await expect(card.locator("img")).toHaveCount(expected.length);
      for (const src of srcs) {
        expect(src).toMatch(/^\/photos\/[^/]+$/);
      }
      // 每次打回各附一张照片：地址互不相同。
      expect(new Set(srcs).size).toBe(expected.length);
    };
    const en = {
      title: "Rejection history",
      alt: "Rejection photo",
      time: /^Rejected on \d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m$/,
    };
    const zhCN = {
      title: "打回记录",
      alt: "打回照片",
      time: /^打回时间：\d{4}年\d{1,2}月\d{1,2}日 \d{1,2}:\d{2}$/,
    };

    // 第一次打回（UI 表单）：填理由、附一张照片、点打回按钮；提交后 302
    // 回本页重读 loader，先等表单消失再断徽章和「打回记录」（徽章是
    // 「Sent back」，#1259）。
    const reasonInput = requester.getByLabel("Reason for the rejection");
    const photoInput = requester.locator('input[name="photos"]');
    const rejectButton = requester.getByRole("button", {
      name: "Reject and request rework",
    });
    await expect(rejectButton).toBeVisible();
    await reasonInput.fill(reasons[0]);
    await photoInput.setInputFiles([PLACEHOLDER_JPEG_PHOTO]);
    await rejectButton.click();
    await expect(rejectButton).toHaveCount(0);
    await expect(h1.getByText("Sent back", { exact: true })).toBeVisible();
    // 打回一次：一条记录，原因和照片是这一次的。
    await expectHistory(en, reasons.slice(0, 1));

    // 重交（夹具）后刷新详情页：验收区回来，打回按钮换成「Open a
    // Dispute」（#990）；再走一次 UI 表单，提交后直接进 Dispute。
    await submitEvidence("worker-1", assignment.id);
    await requester.reload();
    const disputeButton = requester.getByRole("button", {
      name: "Open a Dispute",
    });
    await expect(disputeButton).toBeVisible();
    await reasonInput.fill(reasons[1]);
    await photoInput.setInputFiles([PLACEHOLDER_JPEG_PHOTO]);
    await disputeButton.click();
    await expect(disputeButton).toHaveCount(0);
    await expect(h1.getByText("In dispute", { exact: true })).toBeVisible();
    // 打回两次（disputed）：按先后列出两条，各自的原因和照片都在。
    await expectHistory(en, reasons);
    await fullPageScreenshot(
      requester,
      "test-results/requester-1614-rejections-desktop-en.png",
    );

    // zh-CN：标题「打回记录」、时间标签、原因原文（上游 503 只显示原文）
    // 与「打回照片」；断言完截一张。
    await switchLang(requester, "zh-CN", detailUrl);
    await expectHistory(zhCN, reasons);
    await fullPageScreenshot(
      requester,
      "test-results/requester-1614-rejections-desktop-zh-CN.png",
    );

    // 390 宽截图（MASTER.md 第 10 节：Requester 另加手机 390）：先拍
    // zh-CN，切回 en 再拍一张；截完恢复视口和语言，不漏给别的 spec。
    const originalViewport = requester.viewportSize();
    if (!originalViewport) {
      throw new Error("requesterPage 需要固定视口：viewportSize() 为空");
    }
    await requester.setViewportSize({ width: 390, height: 844 });
    try {
      await fullPageScreenshot(
        requester,
        "test-results/requester-1614-rejections-390-zh-CN.png",
      );
      await switchLang(requester, "en", detailUrl);
      await expectHistory(en, reasons);
      await fullPageScreenshot(
        requester,
        "test-results/requester-1614-rejections-390-en.png",
      );
    } finally {
      await requester.setViewportSize(originalViewport);
    }
  });

  // 定位核对（#1901，票面 Browser check）：Requester 从「我的工单」进一张
  // Worker 已提交完工、Check-in 与完工都带定位的单，验收两栏下各显示一行
  // 「约 X km」估算（publishE2eJob 没有精确坐标），没有 Location Mismatch
  // 标记；切中文显示「约 X 公里」、页面不出现英文 Location Mismatch；375
  // 宽时距离行不溢出卡片。用 delivery 单顺带覆盖两个对比点：Check-in
  // （取货）对比取货地址 Mount Wellington，完工对比送达地址 Ponsonby。
  // 放在 #1614 之后：理由同它（多一张没结的单，别改坏前面写死数量的断言）。
  test("Requester 验收区：Check-in 与完工两栏各显示按城区估算的距离，无定位偏离标记，en / zh-CN 与 375 宽（#1901）", async () => {
    const title = "E2E requester location check job";
    const job = await publishE2eJob("requester-1", title, "delivery");
    const pickupCenter = lookupSuburb("Mount Wellington", "Auckland");
    const dropoffCenter = lookupSuburb("Ponsonby", "Auckland");
    if (!pickupCenter || !dropoffCenter) {
      throw new Error("nz-suburbs 表里查不到 Mount Wellington / Ponsonby");
    }
    // Check-in 定在市中心（离取货 suburb 几公里），完工定在送达 suburb
    // 中心点上（估算 <1 km）。期望的公里数按同一口径（suburb 中心点 +
    // haversine + 整公里取整）现算，坐标不写死成距离。
    const checkInLocation: GeoFix = {
      lat: -36.8485,
      lng: 174.7633,
      accuracyM: 10,
      capturedAt: new Date(),
    };
    const completionLocation: GeoFix = {
      lat: dropoffCenter.lat,
      lng: dropoffCenter.lng,
      accuracyM: 12,
      capturedAt: new Date(),
    };
    const checkInKm = roundDistanceKm(haversineKm(checkInLocation, pickupCenter));
    const completionKm = roundDistanceKm(
      haversineKm(completionLocation, dropoffCenter),
    );
    expect(checkInKm).not.toBe("<1");
    expect(completionKm).toBe("<1");

    // 另建一个 Worker 抢单（号码 88 没有别的用例占用）：用 worker-1 会多占
    // 它一个在岗名额，后面 #1403 用例按「恰好顶满上限」放宽 1 个名额会撞
    // concurrencyLimit。新 Worker 名下没有别的单，不碰 tier_rules。
    const locationWorker = await repo.createUser({
      phone: "+64210000088",
      role: "worker",
    });
    const assignment = await grab(locationWorker.id, job.id);
    await checkIn(locationWorker.id, assignment.id, checkInLocation);
    await submitEvidence(
      locationWorker.id,
      assignment.id,
      undefined,
      completionLocation,
    );

    const detailUrl = `/requester/jobs/${job.id}`;
    const requester = requesterPage!;
    await requester.goto("/requester/jobs");
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, "/requester/jobs");
    }
    const detailLink = requester
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: title })
      .locator(`a[href="${detailUrl}"]`);
    await expect(detailLink).toHaveCount(1);
    await detailLink.click();
    await expect(requester).toHaveURL(new RegExp(`${detailUrl}$`));
    await expect(
      requester
        .getByRole("heading", { level: 1 })
        .getByText("Evidence submitted", { exact: true }),
    ).toBeVisible();

    const sectionOf = (name: string) =>
      requester.getByRole("region", { name, exact: true });
    const expectRows = async (labels: {
      before: string;
      after: string;
      estimate: (km: string) => string;
      mismatch: string;
    }) => {
      const before = sectionOf(labels.before);
      const after = sectionOf(labels.after);
      await expect(before).toHaveCount(1);
      await expect(after).toHaveCount(1);
      const beforeRow = before.getByText(labels.estimate(String(checkInKm)), {
        exact: true,
      });
      const afterRow = after.getByText(labels.estimate(String(completionKm)), {
        exact: true,
      });
      await expect(beforeRow).toHaveCount(1);
      await expect(afterRow).toHaveCount(1);
      await expect(beforeRow).toBeVisible();
      await expect(afterRow).toBeVisible();
      // 行可见后再断言没有标记，否定断言才不会空过（#1101）。
      await expect(requester.getByText(labels.mismatch)).toHaveCount(0);
      return { beforeRow, afterRow };
    };

    const en = {
      before: "Before start",
      after: "After completion",
      estimate: (km: string) => `about ${km} km (estimated by suburb)`,
      mismatch: "Location Mismatch",
    };
    const zhCN = {
      before: "开工前",
      after: "完工后",
      estimate: (km: string) => `约 ${km} 公里（按城区估算）`,
      mismatch: "定位偏离",
    };
    await expectRows(en);
    await fullPageScreenshot(
      requester,
      "test-results/requester-1901-location-check-desktop-en.png",
    );

    await switchLang(requester, "zh-CN", detailUrl);
    const zhRows = await expectRows(zhCN);
    // zh-CN 页面不出现英文 Location Mismatch（GLOSSARY 译名「定位偏离」）。
    await expect(requester.locator("body")).not.toContainText(
      "Location Mismatch",
    );

    const originalViewport = requester.viewportSize();
    if (!originalViewport) {
      throw new Error("requesterPage 需要固定视口：viewportSize() 为空");
    }
    await requester.setViewportSize({ width: 375, height: 812 });
    try {
      for (const row of [zhRows.beforeRow, zhRows.afterRow]) {
        await expect(row).toBeVisible();
        // 距离行一行排下、不超出所在卡片，页面没有横向滚动。
        const fits = await row.evaluate((el) => {
          const card = el.closest(".bg-card");
          if (!card) return false;
          const r = el.getBoundingClientRect();
          const c = card.getBoundingClientRect();
          return (
            el.scrollWidth <= el.clientWidth &&
            r.left >= c.left &&
            r.right <= c.right
          );
        });
        expect(fits).toBe(true);
      }
      expect(
        await requester.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      await fullPageScreenshot(
        requester,
        "test-results/requester-1901-location-check-375-zh-CN.png",
      );
    } finally {
      await requester.setViewportSize(originalViewport);
      await switchLang(requester, "en", detailUrl);
    }
  });

  // 提交前定位核对（#1903，ADR 0017 只提示不拦截）：Worker 在签到 / 完工
  // 提交前浏览器拿定位，与 loader 下发的对比点算距离——精确坐标且超过
  // 500 米（Location Mismatch）先弹确认框，确认照常提交、取消不提交；
  // 500 米以内、没有定位都不弹。对比点：施工单两相都是 Job 地址，送货单
  // 取货用取货地址、完工用送达地址。三个用例都放 #1901 之后（同它：
  // 别改坏前面写死数量的断言），各自独立新工单，收尾都把在途单数还原：
  // 施工单两个直接取消；送货单完工后单子停在 evidenceSubmitted，Core
  // 不允许 Requester 直接取消，改走正常验收（accepted 不在 grab-limits
  // 的进行中口径里，在途数还原）——worker-1 的在途单数一变，#1403 用例
  // 按「恰好顶满」抬高并发档位再抢就会撞 concurrencyLimit。Grab 都走
  // grabWithExtraTierSlot（链末在途单恰好
  // 顶满档位上限，写法同 #1403）并在挪窗之前（publishE2eJob 按序号错
  // 开窗口，Grab 时不与在途单的「已挪近」窗口重叠；先挪窗再 Grab 会撞
  // timeWindowOverlap），签到前再挪窗开放按钮（#1619）。伪造定位用
  // addInitScript 换 Navigator.prototype.geolocation（真实 API 总是异
  // 步回调，同步回调里 requestSubmit 会被忽略，写法同 #320/#1851），
  // 不用 Playwright 的 geolocation 选项。
  type E2eFix = { latitude: number; longitude: number; accuracy: number };
  const stubGeolocation = (
    page: Page,
    coordsByCall: Record<number, E2eFix | undefined>,
  ) =>
    page.addInitScript(
      ({ coordsByCall }) => {
        let calls = 0;
        Object.defineProperty(Navigator.prototype, "geolocation", {
          configurable: true,
          get: () => ({
            getCurrentPosition(
              success: PositionCallback,
              error?: PositionErrorCallback | null,
            ) {
              calls += 1;
              const fix = coordsByCall[calls];
              setTimeout(() => {
                // 用例只声明了的次数；多出来的调用按定位失败处理，
                // 走「未提供定位」的既有路径。
                if (fix === undefined) {
                  error?.({
                    code: 1,
                    message: "denied",
                  } as GeolocationPositionError);
                } else {
                  success({
                    coords: fix,
                    timestamp: Date.now(),
                  } as GeolocationPosition);
                }
              }, 0);
            },
          }),
        });
      },
      { coordsByCall },
    );

  // 断言 Worker Assignment 详情页 h1 里的状态徽章（写法同 expectJobStatus，
  // 徽章没有 role / testid，限定在 h1 内并用 exact 避免和标题子串互相命中）。
  const statusBadge = (page: Page, label: string) =>
    expect(
      page
        .getByRole("heading", { level: 1 })
        .getByText(label, { exact: true }),
    ).toBeVisible();

  // Grab 前临时放宽 worker 档位的并发名额（写法同 #1403 用例）：链末
  // worker-1 的在途单恰好顶满档位上限（#482），直接抢撞
  // concurrencyLimit。按当时档位放宽 1 个名额再抢，结束（含抢失败）按
  // 读到的原值写回（run.ts 清场本来也会按起场快照恢复 tier_rules）。
  const grabWithExtraTierSlot = async (workerId: string, jobId: string) => {
    const tier = await tierForWorker(repo, workerId, new Date());
    const currentMax = tier.rule?.maxConcurrentAssignments;
    if (currentMax === undefined) {
      throw new Error("读不到 worker 档位的并发上限");
    }
    await pool.query(
      "update tier_rules set max_concurrent_assignments = $1 where tier = $2",
      [currentMax + 1, tier.tier],
    );
    try {
      return await grab(workerId, jobId);
    } finally {
      await pool.query(
        "update tier_rules set max_concurrent_assignments = $1 where tier = $2",
        [currentMax, tier.tier],
      );
    }
  };

  test("施工单签到定位偏离超过 500 米：先弹确认框，确认后照常提交成功（#1903）", async () => {
    // 取货坐标与伪造定位差约 1 km（向南 0.009° 纬度）；期望米数按同一
    // 口径（haversine + 取整）现算，不写死距离值。
    const jobCoords = { lat: -36.8985, lng: 174.9033 };
    const fix: E2eFix = {
      latitude: -36.8895,
      longitude: 174.9033,
      accuracy: 10,
    };
    const expectedMeters = Math.round(
      haversineKm(jobCoords, { lat: fix.latitude, lng: fix.longitude }) * 1000,
    );
    const page = await workerPage!.context().newPage();
    try {
      await stubGeolocation(page, { 1: fix });
      const job = await publishE2eJob(
        "requester-1",
        "E2E mismatch check-in job",
        "general-repair",
        undefined,
        undefined,
        undefined,
        { addressLat: jobCoords.lat, addressLng: jobCoords.lng },
      );
      // 先 Grab（窗口还错开着，不撞在途单重叠），再把时间窗挪近开放
      // 签到按钮（#1619；挪窗要在 Grab 之后，写法同 #1403）。
      const assignment = await grabWithExtraTierSlot("worker-1", job.id);
      await moveJobStartToSoon(job.id);
      await page.goto(`/worker/assignments/${assignment.id}`);

      // 动文件控件前等 hydrate 翻面（写法同 #1851 用例）。开工前照片要
      // 够 Category 的最少张数（general-repair 是 2，#408），只选 1 张
      // 会被 Core 按 tooFewPhotos 整单拒 400。
      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
      await page.locator('input[name="photo"]').setInputFiles([
        PLACEHOLDER_JPEG_PHOTO,
        { ...PLACEHOLDER_JPEG_PHOTO, name: "placeholder-2.jpg" },
      ]);
      await page.getByRole("button", { name: "Check in", exact: true }).click();

      // 确认框出现（getByRole("dialog")），正文带取整米数，不出现坐标。
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(
        dialog.getByText(
          // #2845：≥1000 m 时弹框换算成公里（toFixed(1)），这里约 1001 m。
          expectedMeters < 1000
            ? `Your location is about ${expectedMeters} m from the Job address. Are you on site?`
            : `Your location is about ${(expectedMeters / 1000).toFixed(1)} km from the Job address. Are you on site?`,
          { exact: true },
        ),
      ).toBeVisible();
      await expect(dialog.getByText("Location Mismatch")).toBeVisible();
      await expect(dialog).not.toContainText(String(fix.longitude));

      // 确认后照常提交：签到表单消失，徽章变 Checked in。
      await dialog.getByRole("button", { name: "Yes, I'm on site" }).click();
      await expect(
        page.getByRole("button", { name: "Check in", exact: true }),
      ).toHaveCount(0);
      await statusBadge(page, "Checked in");
      await cancelE2eJob("requester-1", job.id);
    } finally {
      await page.close();
    }
  });

  test("施工单签到定位偏离：点取消不提交，状态不变、按钮恢复可点（#1903）", async () => {
    const jobCoords = { lat: -36.8985, lng: 174.9033 };
    const fix: E2eFix = {
      latitude: -36.8895,
      longitude: 174.9033,
      accuracy: 10,
    };
    const page = await workerPage!.context().newPage();
    try {
      await stubGeolocation(page, { 1: fix });
      const job = await publishE2eJob(
        "requester-1",
        "E2E mismatch cancel job",
        "general-repair",
        undefined,
        undefined,
        undefined,
        { addressLat: jobCoords.lat, addressLng: jobCoords.lng },
      );
      // 同上：先 Grab 再挪窗（#1619 开放签到按钮）。
      const assignment = await grabWithExtraTierSlot("worker-1", job.id);
      await moveJobStartToSoon(job.id);
      await page.goto(`/worker/assignments/${assignment.id}`);

      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
      await page.locator('input[name="photo"]').setInputFiles([
        PLACEHOLDER_JPEG_PHOTO,
        { ...PLACEHOLDER_JPEG_PHOTO, name: "placeholder-2.jpg" },
      ]);
      await page.getByRole("button", { name: "Check in", exact: true }).click();

      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Cancel" }).click();

      // 取消后弹框关闭（关闭的 dialog 没有 dialog role）、按钮回可用、
      // 文案回「Check in」（采集中状态已复位），状态仍是 Grabbed——
      // 这次提交没有发出。
      await expect(page.getByRole("dialog")).toHaveCount(0);
      const checkIn = page.getByRole("button", { name: "Check in", exact: true });
      await expect(checkIn).toBeEnabled();
      await expect(checkIn).toHaveText("Check in");
      await statusBadge(page, "Grabbed");
      await cancelE2eJob("requester-1", job.id);
    } finally {
      await page.close();
    }
  });

  test("送货单：取货定位不偏离直接提交；完工偏离先弹确认框，正文写明送达地址（中英文），确认后提交成功（#1903、#3324）", async () => {
    // 取货坐标（Mount Wellington 附近）与送达坐标（Ponsonby 附近）：
    // 取货伪造定位离取货点约 55 米（< 500 米，不弹框），完工伪造定位
    // 离送达点 13 公里以上（弹框）。期望米数按同一口径现算。
    const pickupCoords = { lat: -36.8985, lng: 174.9033 };
    const dropoffCoords = { lat: -36.8572, lng: 174.7628 };
    const nearPickupFix: E2eFix = {
      latitude: -36.898,
      longitude: 174.9033,
      accuracy: 10,
    };
    const farFromDropoffFix: E2eFix = {
      latitude: pickupCoords.lat,
      longitude: pickupCoords.lng,
      accuracy: 10,
    };
    const expectedMeters = Math.round(
      haversineKm(dropoffCoords, {
        lat: farFromDropoffFix.latitude,
        lng: farFromDropoffFix.longitude,
      }) * 1000,
    );
    const page = await workerPage!.context().newPage();
    try {
      // 本用例顺带覆盖中文文案：切 zh-CN 写进 users.lang，收尾切回 en
      //（worker-1 的语言会影响后面的用例）。switchLang 在当前文档上造
      // 表单 POST /lang，新开的空白页没有 base URL 发不出去，先 goto
      // 一处本站地址再切。
      await page.goto("/worker/jobs");
      await switchLang(page, "zh-CN", "/worker/jobs");
      // switchLang 会在 /lang 的 302 中间文档上就返回（round 4 的 trace
      // 实证：framenavigated / load 都在中间文档上触发，真正的 /worker/
      // jobs 文档还在 SSR），紧跟着的 goto 会被它打断（"interrupted by
      // another navigation"）。用中文标题等真正落地的新文档再继续——顺带
      // 证明语言确实切过去了。
      await expect(page).toHaveTitle(/抢单/, { timeout: 60_000 });
      await stubGeolocation(page, { 1: nearPickupFix, 2: farFromDropoffFix });
      const job = await publishE2eJob(
        "requester-1",
        "E2E delivery mismatch job",
        "delivery",
        undefined,
        undefined,
        undefined,
        {
          addressLat: pickupCoords.lat,
          addressLng: pickupCoords.lng,
          dropoffLat: dropoffCoords.lat,
          dropoffLng: dropoffCoords.lng,
        },
      );
      // 同上：先 Grab 再挪窗（#1619 开放取货按钮）。
      const assignment = await grabWithExtraTierSlot("worker-1", job.id);
      await moveJobStartToSoon(job.id);
      await page.goto(`/worker/assignments/${assignment.id}`);

      // 取货（送货单的 Check-in）：定位在取货点附近，不弹确认框直接
      // 提交成功。
      await expect(page.getByText("拍照", { exact: true })).toBeVisible();
      await page
        .locator('input[name="photo"]')
        .setInputFiles(PLACEHOLDER_JPEG_PHOTO);
      await page.getByRole("button", { name: "取货", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "取货", exact: true }),
      ).toHaveCount(0);
      await statusBadge(page, "已取货");
      await expect(page.getByRole("dialog")).toHaveCount(0);

      // 完工：伪造定位离送达点超过 500 米——先弹确认框（中文文案，
      // 标记按译名表「定位偏离」），确认后提交成功。
      await expect(
        page.getByRole("button", { name: "提交完工凭证", exact: true }),
      ).toBeVisible();
      await page
        .locator('input[name="photos"]')
        .setInputFiles([PLACEHOLDER_PHOTO, PLACEHOLDER_PHOTO]);
      await page.locator('textarea[name="note"]').fill("从取货点直接送达。");
      await page.getByRole("button", { name: "提交完工凭证", exact: true }).click();

      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText("定位偏离", { exact: true })).toBeVisible();
      await expect(
        // #2845：13 公里以上，弹框显示公里（toFixed(1)）。送货单完工的
        // 对比点是送达地址，正文写明「送达地址」（#3324）。
        dialog.getByText(`你的定位离送达地址约 ${(expectedMeters / 1000).toFixed(1)} 公里，确认在现场吗？`, {
          exact: true,
        }),
      ).toBeVisible();
      // 先取消，切回 en 再提交一次，断言英文正文写「drop-off address」
      //（#3324 Browser check）。切语言整页跳转后 stub 的采集计数从头数，
      // 第 1 次是 nearPickupFix——离送达点同样 13 公里以上，期望公里数
      // 按这个定位现算（同口径：haversine 取整米再 toFixed(1)）。
      await dialog.getByRole("button", { name: "取消" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      const detailUrl = `/worker/assignments/${assignment.id}`;
      await switchLang(page, "en", detailUrl);
      const enSubmit = page.getByRole("button", {
        name: "Submit evidence",
        exact: true,
      });
      await expect(enSubmit).toBeVisible({ timeout: 60_000 });
      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
      await page
        .locator('input[name="photos"]')
        .setInputFiles([PLACEHOLDER_PHOTO, PLACEHOLDER_PHOTO]);
      await page.locator('textarea[name="note"]').fill("Delivered straight from pickup.");
      await enSubmit.click();
      const nearPickupKm = (
        Math.round(
          haversineKm(dropoffCoords, {
            lat: nearPickupFix.latitude,
            lng: nearPickupFix.longitude,
          }) * 1000,
        ) / 1000
      ).toFixed(1);
      const enDialog = page.getByRole("dialog");
      await expect(enDialog).toBeVisible();
      await expect(
        enDialog.getByText(
          `Your location is about ${nearPickupKm} km from the drop-off address. Are you on site?`,
          { exact: true },
        ),
      ).toBeVisible();
      await enDialog.getByRole("button", { name: "Yes, I'm on site" }).click();

      await expect(enSubmit).toHaveCount(0);
      await statusBadge(page, "Evidence submitted");
      // 收尾走正常验收（evidenceSubmitted → accepted）：在途口径
      // （grab-limits 的 IN_PROGRESS_STATUSES）里 accepted 不算进行中，
      // worker-1 的在途单数回到原值，#1403 用例按「恰好顶满」抬高并发
      // 档位再抢才不撞 concurrencyLimit。打回（rejected）也不行——
      // Rework 打回后仍算进行中，而且 cancelJob 只收 grabbed /
      // checkedIn 的单，两条路都收不了这张单的并发名额。
      await acceptAssignment("requester-1", assignment.id);
    } finally {
      await switchLang(page, "en", "/worker/jobs");
      await page.close();
    }
  });

  // 500 米边界（#3347）：偏离判定统一按落库精度（4 位小数）的坐标。
  // 签到用浏览器原始坐标「正北恰好 500 米」（原始距离不超过 500 米），
  // 落库舍到 4 位小数后约 500.38 米——Worker 提交前就判偏离、弹框显示
  // 501 m，与 Requester 验收区看到的「501 m away + Location Mismatch」
  // 一致（修复前 Worker 不弹框、Requester 显示「500 m away + Location
  // Mismatch」）。完工用一个落库网格点，距离约 499.95 米：Worker 不弹框，
  // Requester 显示「500 m away」且没有标记。收尾同送货单用例走正常验收，
  // 把 worker-1 的在途单数还原。
  test("定位 500 米边界：原始正北 500 米签到按落库精度判偏离、弹框 501 m，完工 499.95 米不弹框，Requester 验收区显示 501 m + Location Mismatch 与 500 m 无标记（#3347）", async () => {
    const jobCoords = { lat: -36.8985, lng: 174.9033 };
    // 二分出原始距离恰好不超过 500 米的正北点（不写死坐标值）。
    let lo = 0;
    let hi = 0.01;
    for (let i = 0; i < 100; i += 1) {
      const mid = (lo + hi) / 2;
      if (haversineKm(jobCoords, { lat: jobCoords.lat + mid, lng: jobCoords.lng }) * 1000 > 500) {
        hi = mid;
      } else {
        lo = mid;
      }
    }
    const rawFix: E2eFix = {
      latitude: jobCoords.lat + lo,
      longitude: jobCoords.lng,
      accuracy: 10,
    };
    const snappedCheckIn = {
      lat: Math.round(rawFix.latitude * 1e4) / 1e4,
      lng: jobCoords.lng,
    };
    // 前提：原始坐标不超过 500 米，落库精度下超过 500 米且四舍五入是 500
    //（旧代码会显示「500 m away + Location Mismatch」的那种点）。
    expect(
      haversineKm(jobCoords, { lat: rawFix.latitude, lng: rawFix.longitude }) * 1000,
    ).toBeLessThanOrEqual(500);
    const snappedMeters = haversineKm(jobCoords, snappedCheckIn) * 1000;
    expect(snappedMeters).toBeGreaterThan(500);
    expect(Math.round(snappedMeters)).toBe(500);
    // 完工定位：落库网格点（北 0.0004°、东 0.0056°），约 499.95 米。
    const nearFix: E2eFix = { latitude: -36.8981, longitude: 174.9089, accuracy: 10 };
    const nearMeters =
      haversineKm(jobCoords, { lat: nearFix.latitude, lng: nearFix.longitude }) * 1000;
    expect(nearMeters).toBeLessThanOrEqual(500);
    expect(Math.round(nearMeters)).toBe(500);

    const page = await workerPage!.context().newPage();
    try {
      await stubGeolocation(page, { 1: rawFix, 2: nearFix });
      const title = "E2E 500 m boundary job";
      const job = await publishE2eJob(
        "requester-1",
        title,
        "general-repair",
        undefined,
        undefined,
        undefined,
        { addressLat: jobCoords.lat, addressLng: jobCoords.lng },
      );
      // 同上：先 Grab 再挪窗（#1619 开放签到按钮）。
      const assignment = await grabWithExtraTierSlot("worker-1", job.id);
      await moveJobStartToSoon(job.id);
      const assignmentUrl = `/worker/assignments/${assignment.id}`;
      await page.goto(assignmentUrl);
      // 单跑本步骤（-g）时前面没有登录 worker-1 的步骤，补登一次。
      if (page.url().includes("/login")) {
        await login(page, WORKER_PHONE, assignmentUrl);
      }

      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
      await page.locator('input[name="photo"]').setInputFiles([
        PLACEHOLDER_JPEG_PHOTO,
        { ...PLACEHOLDER_JPEG_PHOTO, name: "placeholder-2.jpg" },
      ]);
      await page.getByRole("button", { name: "Check in", exact: true }).click();

      // 原始 500 米整：按落库精度判偏离，弹框显示 501 m（不会是 500 m）。
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(
        dialog.getByText(
          "Your location is about 501 m from the Job address. Are you on site?",
          { exact: true },
        ),
      ).toBeVisible();
      await dialog.getByRole("button", { name: "Yes, I'm on site" }).click();
      await expect(
        page.getByRole("button", { name: "Check in", exact: true }),
      ).toHaveCount(0);
      await statusBadge(page, "Checked in");

      // 完工约 499.95 米：不弹框，直接提交成功。
      const submit = page.getByRole("button", { name: "Submit evidence", exact: true });
      await expect(submit).toBeVisible();
      await page
        .locator('input[name="photos"]')
        .setInputFiles([PLACEHOLDER_PHOTO, PLACEHOLDER_PHOTO]);
      await page.locator('textarea[name="note"]').fill("Boundary check done.");
      await submit.click();
      await expect(submit).toHaveCount(0);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await statusBadge(page, "Evidence submitted");

      // Requester 验收区：Check-in 栏「501 m away」+ 标记，完工栏
      //「500 m away」且没有标记（距离行与标记同在一个 <p> 里）。
      const requester = requesterPage!;
      await requester.goto(`/requester/jobs/${job.id}`);
      if (requester.url().includes("/login")) {
        await login(requester, REQUESTER_PHONE, `/requester/jobs/${job.id}`);
      }
      await expect(
        requester.getByRole("heading", { level: 1, name: title }),
      ).toBeVisible();
      const before = requester.getByRole("region", { name: "Before start", exact: true });
      const after = requester.getByRole("region", { name: "After completion", exact: true });
      const beforeRow = before.locator("p", { hasText: /^\d+ m away/ });
      await expect(beforeRow).toHaveCount(1);
      await expect(beforeRow).toHaveText(/^501 m away\s*Location Mismatch$/);
      const afterRow = after.locator("p", { hasText: /^\d+ m away/ });
      await expect(afterRow).toHaveCount(1);
      await expect(afterRow).toHaveText("500 m away");
      await expect(after.getByText("Location Mismatch")).toHaveCount(0);
      await expect(requester.locator("body")).not.toContainText("500 m awayLocation Mismatch");

      await acceptAssignment("requester-1", assignment.id);
    } finally {
      await page.close();
    }
  });

  // 签到定位 10 秒超时（#1403）：getCurrentPosition 换成什么都不做的
  // stub（success / error 都不回调，模拟权限框一直没人理——真实 API 的
  // timeout 在权限框开着时不开始计时），页面不能永远停在「正在获取
  // 定位」，10 秒兜底到点后按「未提供定位」提交一次、提交成功。独立
  // 新工单（自己的单，不动主链路的 assignmentId）。用 worker-1 抢：
  // worker-2 到这一步已因三次 Abandonment 被可靠性暂停（#898）。
  test("签到定位权限框被忽略时 10 秒后按未提供定位提交（#1403）", async () => {
    const page = await workerPage!.context().newPage();
    // 链末 worker-1 的进行中单恰好顶满档位并发上限（前面步骤留下的
    // checkedIn / evidenceSubmitted 单收尾时还在进行中状态），直接抢会
    // 撞 concurrencyLimit（#482）。按 worker-1 当时的档位放宽 1 个名额
    // 再抢，finally 里按读到的原值写回（run.ts 清场本来也会按起场快照
    // 恢复 tier_rules，这里写回让测试自己不留痕迹）。
    let restoredTier: string | undefined;
    let restoredMax: number | undefined;
    try {
      await page.addInitScript(() => {
        // Playwright 拿不到带文件的 multipart 请求体（postDataBuffer 为
        // null），所以在页面里包一层 fetch，记下每次提交的 location.lat。
        const seen: (string | null)[] = [];
        (window as unknown as { __locationLats: typeof seen }).__locationLats =
          seen;
        const originalFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          // React Router 提交时传的是带 FormData 请求体的 Request。
          if (input instanceof Request && input.method === "POST") {
            const lat = (await input.clone().formData()).get("location.lat");
            seen.push(typeof lat === "string" ? lat : null);
          }
          return originalFetch(input, init);
        };
        Object.defineProperty(Navigator.prototype, "geolocation", {
          configurable: true,
          get: () => ({
            getCurrentPosition(
              _success: PositionCallback,
              _error?: PositionErrorCallback | null,
            ) {},
          }),
        });
      });

      const timeoutJob = await publishE2eJob(
        "requester-1",
        "E2E check-in location timeout job",
      );
      const tier = await tierForWorker(repo, "worker-1", new Date());
      const currentMax = tier.rule?.maxConcurrentAssignments;
      if (currentMax === undefined) {
        throw new Error("读不到 worker-1 档位的并发上限");
      }
      await pool.query(
        "update tier_rules set max_concurrent_assignments = $1 where tier = $2",
        [currentMax + 1, tier.tier],
      );
      restoredTier = tier.tier;
      restoredMax = currentMax;
      const timeoutAssignment = await grab("worker-1", timeoutJob.id);
      // 不挪开始时间的话签到按钮置灰（#1619）：先把 Time Window 挪近，
      // 刷新后按钮可用，再选照片、点签到。
      await moveJobStartToSoon(timeoutJob.id);
      await page.goto(`/worker/assignments/${timeoutAssignment.id}`);
      const submittedLats = () =>
        page.evaluate(
          () =>
            (window as unknown as { __locationLats: (string | null)[] })
              .__locationLats,
        );

      // 开工前照片要够 Category 的最少张数（general-repair 是 2，#408）：
      // 只选 1 张签到会被 Core 按 tooFewPhotos 整单拒 400。选照片要在
      // hydrate 翻面之后：本用例的页面是 newPage 新开的，SSR 首帧渲染的
      // 还是翻面前的原生 input，按钮可点不代表翻面完成——文件若设在翻面
      // 前的原生 input 上，翻面重建后已选文件整个丢掉，10 秒兜底提交就
      // 成了空照片（服务端按 photo required 拒 400）。「Take photo」文案
      // 只有翻面后的控件才有（写法同 #411 用例）。
      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
      await page
        .getByLabel("Photo before starting")
        .setInputFiles([
          PLACEHOLDER_JPEG_PHOTO,
          { ...PLACEHOLDER_JPEG_PHOTO, name: "placeholder-2.jpg" },
        ]);
      await expect(page.getByText("Photos taken: 2 photos")).toBeVisible();
      const checkInButton = page.getByRole("button", {
        name: "Check in",
        exact: true,
      });
      await expect(checkInButton).toHaveCount(1);
      await expect(checkInButton).toBeEnabled();
      await checkInButton.click();
      // 按钮立刻进入「正在获取定位」并禁用（防双击），不会直接提交。
      const gettingLocation = page.getByRole("button", {
        name: "Getting location…",
      });
      await expect(gettingLocation).toHaveCount(1);
      await expect(gettingLocation).toBeDisabled();
      // stub 永不回调：10 秒兜底到点后按未提供定位提交，只有一次、不带
      // 坐标（poll 的 timeout 要盖过 10 秒兜底）。
      await expect.poll(submittedLats, { timeout: 15_000 }).toEqual([""]);
      // 提交成功：签到表单被完工表单替换，「正在获取定位」消失，
      // Timeline 推进到「提交完工凭证」。
      await expect(gettingLocation).toHaveCount(0);
      await expect(checkInButton).toHaveCount(0);
      const items = page.locator("ol li");
      await expect(items.nth(2)).toHaveAttribute("aria-current", "step");
      expect(await submittedLats()).toEqual([""]);
    } finally {
      if (restoredTier !== undefined && restoredMax !== undefined) {
        await pool.query(
          "update tier_rules set max_concurrent_assignments = $1 where tier = $2",
          [restoredMax, restoredTier],
        );
      }
      await page.close();
    }
  });

  // 场景验收（#1620，#1541 拆 6/6）：Worker 从「我的工单」列表点进刚抢
  // 的 Assignment 详情（#1619 的置灰用例是直接 goto），开始时间在约 2 小
  // 时后时签到按钮置灰并提示可签到时刻（交中英文与 390 手机截图）；挪到
  // 30 分钟后按钮可用、提示消失；上传 Before Photo 签到后徽章显示
  // Checked in。放整场最后并现建第三个 Worker：这张单签到成功后停在
  // checkedIn，永久占一个按 Tier 的并发名额（app/core/grab-limits.ts 的
  // IN_PROGRESS_STATUSES），还把本人收入页「Locked in assignments」加
  // NZ$120.00（app/worker/earnings.ts 只数进行中 / disputed）；而跑到这
  // 里 worker-1 并发已满（#1177 用例占掉最后一个名额）、worker-2 又被
  // #898 的三次放弃暂停抢单，#686 还写死了两个共享账号的金额断言——
  // 现建 Worker 没有历史事件，谁都不影响。
  test("Worker 从我的工单进详情：开始前 1 小时外签到置灰，挪近后签到成功（#1620）", async ({ browser }) => {
    const page = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    try {
      const windowJob = await publishE2eJob(
        "requester-1",
        "E2E check-in window job",
      );
      // 抢单走真实 UI：repo 先现建账号（见 WORKER3_PHONE 注释），资料与
      // seed 的 Worker 附带资料同形（seed.ts：全部 Category / Equipment、
      // 常驻 Ōtāhuhu 半径 50km）——详情页与 grab 的可见性预检都按
      // Service Area + Category 过滤（#386/#387），不带资料这张
      // general-repair / Mount Wellington 的单对本号是 404。登录直接落
      // 到这张单的详情，点「Grab this job」后 302 到 Assignment 详情
      // （新 Worker 无历史事件，Reliability 不拦、并发从 0 起算——e2e
      // 编排把 newcomer 上限放宽到 10，见 #482）。时间重叠只在 grab 时
      // 检查，抢完再把开始时间挪到 now + 2 小时（可签到时刻在
      // now + 1 小时，仍未开放；别挪到恰好 60 分钟——页面 new Date() 与
      // Core 注入时钟有毫秒级差）。
      const worker3 = await repo.createUser({
        phone: WORKER3_PHONE,
        role: "worker",
      });
      await repo.saveWorkerProfile({
        userId: worker3.id,
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
        categoryIds: PRESET_CATEGORIES.map((category) => category.id),
        equipment: [...EQUIPMENT_IDS],
      });
      await login(page, WORKER3_PHONE, `/worker/jobs/${windowJob.id}`);
      await page.getByRole("button", { name: "Grab this job" }).click();
      await expect(page).toHaveURL(/\/worker\/assignments\/[0-9a-f-]+$/);
      const detailPath = new URL(page.url()).pathname;
      await moveJobStartToSoon(windowJob.id, 120);

      // 场景入口：回到「我的工单」列表，按卡片 href 点进详情（同名单按
      // 卡片链接的 href 区分，#300 的写法；现建 Worker 只有这一张单）。
      await page.goto("/worker/assignments");
      const card = page.locator(`a[href="${detailPath}"]`);
      await expect(card).toHaveCount(1);
      await card.click();
      await expect(page).toHaveURL(/\/worker\/assignments\/[0-9a-f-]+$/);

      // en：按钮置灰 + 可签到时刻提示（新账号默认英文）。奥克兰 23–24 点
      // 跑时该时刻落到第二天，提示带日期前缀，regex 允许可选的日期段、
      // 不写死时刻。
      const checkInButton = page.getByRole("button", {
        name: "Check in",
        exact: true,
      });
      await expect(checkInButton).toHaveCount(1);
      await expect(checkInButton).toBeDisabled();
      // #2425：签到未开放时开工照片也不能拍——可见的拍照控件水合后是一
      // 个 sr-only 的 file input（带 disabled），可见按钮是它的 label；
      // getByLabel 只命中这一个带 label 的 input（提交用的 name="photo"
      // 隐藏 input 没有 label，也不带 disabled）。
      const photoInput = page.getByLabel("Photo before starting");
      await expect(photoInput).toBeDisabled();
      await expect(
        page.getByText(
          /^Check-in opens at (\d{1,2} [A-Za-z]{3} 20\d\d, )?\d{1,2}:\d{2} [ap]m$/,
        ),
      ).toBeVisible();
      // 票面 Browser check 截图 1：桌面 1280 英文，置灰状态。
      await fullPageScreenshot(
        page,
        "test-results/worker-1620-check-in-locked-en.png",
      );

      // zh-CN：切语言（redirectTo 详情页）断言置灰与中文提示，交桌面与
      // 375 手机截图（#2425 起票面要 375px 视口）；finally 恢复视口并切回 en。
      const originalViewport = page.viewportSize();
      try {
        await switchLang(page, "zh-CN", detailPath);
        const checkInButtonZh = page.getByRole("button", {
          name: "提交签到",
          exact: true,
        });
        await expect(checkInButtonZh).toHaveCount(1);
        await expect(checkInButtonZh).toBeDisabled();
        await expect(
          page.getByText(/^可在 (20\d\d年\d{1,2}月\d{1,2}日 )?\d{2}:\d{2} 后签到$/),
        ).toBeVisible();
        // 截图 2：桌面 1280 中文。
        await fullPageScreenshot(
          page,
          "test-results/worker-1620-check-in-locked-zh-CN.png",
        );

        // 截图 3：375 宽手机（改视口走响应式布局）。
        await page.setViewportSize({ width: 375, height: 812 });
        await fullPageScreenshot(
          page,
          "test-results/worker-1620-check-in-locked-zh-CN-375.png",
        );
      } finally {
        if (originalViewport) {
          await page.setViewportSize(originalViewport);
        }
        await switchLang(page, "en", detailPath);
      }

      // 挪到 30 分钟后（可签到时刻已过）刷新：按钮可用、提示消失、开工
      // 照片恢复可拍（#2425；按钮已断言唯一，否定断言不会空过），交
      // 已开放状态的 375 手机截图。
      await moveJobStartToSoon(windowJob.id, 30);
      await page.reload();
      await expect(checkInButton).toHaveCount(1);
      await expect(checkInButton).toBeEnabled();
      await expect(photoInput).toBeEnabled();
      await expect(page.getByText(/^Check-in opens at /)).toHaveCount(0);
      // 截图 4：375 宽手机，已开放状态（照片与按钮都可用、无 Alert）。
      await page.setViewportSize({ width: 375, height: 812 });
      await fullPageScreenshot(
        page,
        "test-results/worker-1620-check-in-open-en-375.png",
      );

      // 上传 Before Photo 签到（写法同 #320 的签到步）：徽章显示 Checked
      // in。「Checked in」在 Timeline 里也出现，限定 PageHeader 的 h1 内
      // 的状态徽章，不用全页 getByText。
      // 动文件控件前等 hydrate 翻面（#2642）：reload 后翻面还没完成，翻面
      // 前在原生 input 上设的文件会在重建后整个丢掉。
      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
      await page
        .locator('input[name="photo"]')
        .setInputFiles(PLACEHOLDER_JPEG_PHOTO);
      await checkInButton.click();
      await expect(
        page.locator("h1").getByText("Checked in", { exact: true }),
      ).toBeVisible();
    } finally {
      await page.context().close();
    }
  });

  // Requester 详情页的取货 / 送达地址（#1911，#1890 拆 1/2）：时间窗口卡
  // 之后的地址卡，送货单两行（取货 + 送达），非送货单只有「地址」一行；zh-CN
  // 标签是「取货地址」「送达地址」「地址」。坐标是隐私数据（ADR 0017）：页面 HTML
  // 与 .data 里都没有坐标字段名，也没有该 Job 自己的坐标数值。放在最后：
  // 新发两张 requester-1 的单，不改坏前面按条数断言的列表用例。
  test("Requester 详情页地址卡：送货单显示取货与送达地址，非送货单只有「地址」一行，zh-CN 标签，页面与 .data 不含坐标（#1911）", async () => {
    const deliveryJob = await publishE2eJob(
      "requester-1",
      "E2E requester address delivery job",
      "delivery",
    );
    // publishE2eJob 不带坐标（jobs 表四个坐标列可空，#1912）：先给这张单
    // 补上四个坐标，下面的数值断言才不是空数组空过。只补这张单，不动
    // 共用发布夹具——带坐标的 Job 被签到时定位核对（ADR 0017）拿坐标当
    // 目标，别的主链路用例会跟着变。
    await setJobCoords(deliveryJob.id, {
      addressLat: -36.912345,
      addressLng: 174.678901,
      dropoffLat: -36.851234,
      dropoffLng: 174.763321,
    });
    const plainJob = await publishE2eJob(
      "requester-1",
      "E2E requester address plain job",
    );
    const requester = requesterPage!;
    await requester.goto("/requester/jobs");
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, "/requester/jobs");
    }

    // 地址行：<p>标签<span>地址</span></p>，同一张卡里。
    const addressRow = (label: string) =>
      requester.locator("p").filter({
        has: requester.locator("span"),
        hasText: new RegExp(`^${label}`),
      });

    const deliveryUrl = `/requester/jobs/${deliveryJob.id}`;
    await requester.goto(deliveryUrl);
    const pickupRow = addressRow("Pick-up address");
    const dropoffRow = addressRow("Drop-off address");
    await expect(pickupRow).toHaveCount(1);
    await expect(pickupRow.locator("span")).toHaveText(
      "1 Smoke Test Lane, Mount Wellington, Auckland, 1060",
    );
    await expect(dropoffRow).toHaveCount(1);
    await expect(dropoffRow.locator("span")).toHaveText(
      "128 Ponsonby Road, Ponsonby, Auckland, 1011",
    );
    // 两行在同一张卡里（地址卡唯一）：卡片是两行相邻的直接父元素，地址卡
    // 没有标题、不进可访问性树，按结构定位（#847 去掉 xpath 上溯）。
    const addressCard = requester
      .locator(":has(> p + p)")
      .filter({ has: pickupRow })
      .filter({ has: dropoffRow });
    await expect(addressCard).toHaveCount(1);
    await expect(addressCard.locator("p")).toHaveCount(2);

    // 坐标不下发：HTML 与 .data 都没有坐标字段名，也没有该 Job 的坐标值。
    // 先从库读回确认补的四个坐标都写进去了（#1912）：这是否定断言的
    // 前提，坐标不足四个时下面的数值断言会静默空过。
    const storedDeliveryJob = await repo.getJob(deliveryJob.id);
    if (storedDeliveryJob === undefined) {
      throw new Error("deliveryJob 没了");
    }
    const coords = [
      storedDeliveryJob.addressLat,
      storedDeliveryJob.addressLng,
      storedDeliveryJob.dropoffLat,
      storedDeliveryJob.dropoffLng,
    ].filter((v): v is number => typeof v === "number");
    expect(coords).toHaveLength(4);
    const html = await requester.content();
    const dataText = await (
      await requester.request.get(`${deliveryUrl}.data`)
    ).text();
    expect(dataText).toContain("1 Smoke Test Lane, Mount Wellington");
    for (const text of [html, dataText]) {
      expect(text).not.toMatch(/(address|dropoff)(Lat|Lng)/);
      for (const value of coords) {
        expect(text).not.toContain(String(value));
      }
    }

    // 非送货单：取货行在，送达行没有（取货行已断言唯一再做否定断言）。
    const plainUrl = `/requester/jobs/${plainJob.id}`;
    // 非送货类没有「取货」，标签是「Address」。
    await requester.goto(plainUrl);
    const plainRow = addressRow("Address");
    await expect(plainRow).toHaveCount(1);
    await expect(plainRow.locator("span")).toHaveText(
      "1 Smoke Test Lane, Mount Wellington, Auckland, 1060",
    );
    await expect(pickupRow).toHaveCount(0);
    await expect(dropoffRow).toHaveCount(0);

    // zh-CN：标签换成「取货地址」「送达地址」；finally 切回 en。
    try {
      await switchLang(requester, "zh-CN", deliveryUrl);
      await expect(addressRow("取货地址")).toHaveCount(1);
      await expect(addressRow("送达地址")).toHaveCount(1);
      await expect(addressRow("送达地址").locator("span")).toHaveText(
        "128 Ponsonby Road, Ponsonby, Auckland, 1011",
      );
      await requester.goto(plainUrl);
      await expect(addressRow("地址")).toHaveCount(1);
      await expect(addressRow("取货地址")).toHaveCount(0);
      await expect(addressRow("送达地址")).toHaveCount(0);
    } finally {
      await switchLang(requester, "en", plainUrl);
    }
  });

  // 场景（#1890 的 ## Scenario，#1912）：Requester 从 My jobs 列表点进
  // 自己的送货单详情页，看到取货与送达地址。serial describe 放最后，
  // 新发一张单不影响前面按条数断言的列表用例；地址行定位写法同上面的
  // #1911 用例。标题与 #1911 用例不同名（列表定位按标题，要全局唯一）。
  test("Requester 从 My jobs 列表点进送货单详情页：看到取货与送达地址（#1912）", async () => {
    const job = await publishE2eJob(
      "requester-1",
      "E2E requester address list click job",
      "delivery",
    );
    const requester = requesterPage!;
    await requester.goto("/requester/jobs");
    if (requester.url().includes("/login")) {
      await login(requester, REQUESTER_PHONE, "/requester/jobs");
    }
    // 同一标题有表格链接和 md:hidden 卡片链接两个，getByRole 只命中可见
    // 的那个（桌面视口是表格链接）；走列表入口点进，不手输详情 URL。
    await requester
      .getByRole("link", {
        name: "E2E requester address list click job",
        exact: true,
      })
      .click();
    await expect(requester).toHaveURL(
      new RegExp(`/requester/jobs/${job.id}$`),
    );

    // 地址行：<p>标签<span>地址</span></p>，同一张卡里。
    const addressRow = (label: string) =>
      requester.locator("p").filter({
        has: requester.locator("span"),
        hasText: new RegExp(`^${label}`),
      });
    const pickupRow = addressRow("Pick-up address");
    const dropoffRow = addressRow("Drop-off address");
    await expect(pickupRow).toHaveCount(1);
    await expect(pickupRow.locator("span")).toHaveText(
      "1 Smoke Test Lane, Mount Wellington, Auckland, 1060",
    );
    await expect(dropoffRow).toHaveCount(1);
    await expect(dropoffRow.locator("span")).toHaveText(
      "128 Ponsonby Road, Ponsonby, Auckland, 1011",
    );
  });

  // #2263（#1479 后续，票面 Browser check）：requester-1 在自己发布的
  // Organization Job 上标记的 Worker，名单页也显示这张 Job 并能撤销。
  // 发布页 UI 走不到（需要在线支付网关），Org 单由 publishE2eJob 发、
  // 再把 publishedBy 补成 requester-1（与以 Organization 名义发布落库的
  // 字段一致）。接单的是现建 Worker（资料同 #1620 的 worker3）：主链路
  // 末尾 worker-1 已到并发上限，而且不碰 worker-1 的工单与收入合计；它
  // 没给 requester-1 做过个人单，这张 Org 单就是它唯一的单。名单页此前
  // 已清零：详情页收藏这位 Worker → 名单页这一行标题是该 Org 单、链到
  // 详情页、有 Remove；中途把 requester-1 移出 Organization（先加第二个
  // admin，否则唯一 admin 删不掉）→ 名单页没有这一行（#3708 起企业单上
  // 的标记记在企业名下、不再是 requester-1 的个人标记，被移出后企业
  // 标记随成员关系一起看不到，ADR 0007；标记本身在企业名下保留）；
  // 重新加入后恢复 → 点 Remove 行消失。
  // 整场结束时标记清零、requester-1 仍是 admin，Org 单已取消。
  test("requester-1 名单页：自己发布的 Organization Job 上的标记显示该 Job 并可撤销，被移出时不显示（#2263）", async () => {
    const page = requesterPage!;
    const organization = await seedE2eOrganization("E2E Worker Marks Org Ltd");
    const secondAdmin = await repo.createUser({
      phone: "+64210002263",
      role: "requester",
      displayName: "E2E Marks Second Admin",
    });
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: secondAdmin.id,
      role: "admin",
    });
    const marksWorker = await repo.createUser({
      phone: "+64210002262",
      role: "worker",
    });
    await repo.saveWorkerProfile({
      userId: marksWorker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    const published = await publishE2eJob(
      organization.id,
      "E2E org worker marks job",
    );
    const orgJob = await repo.updateJob({
      ...published,
      publishedBy: "requester-1",
    });
    await grab(marksWorker.id, orgJob.id);

    await page.goto(`/requester/jobs/${orgJob.id}`);
    await expect(
      page.getByRole("heading", { name: "E2E org worker marks job" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Favorite this worker" }).click();
    await expect(page.getByText("Favorited", { exact: true })).toBeVisible();

    const rows = page.locator("tbody tr");
    try {
      await page.goto("/requester/workers");
      await expect(rows).toHaveCount(1);
      const row = rows.first();
      await expect(row.locator("td").first()).toHaveText("Favorite");
      const link = row.getByRole("link");
      await expect(link).toHaveText("E2E org worker marks job");
      await expect(link).toHaveAttribute(
        "href",
        `/requester/jobs/${orgJob.id}`,
      );
      await expect(row.getByRole("button", { name: "Remove" })).toBeVisible();

      // 标记记在企业名下（#3708）：owner 是 orgId、标记人是 requester-1，
      // 个人名下没有。
      expect(
        (await repo.getRequesterMarkDetail(organization.id, marksWorker.id))
          ?.markedBy,
      ).toBe("requester-1");
      expect(
        await repo.getRequesterMarkDetail("requester-1", marksWorker.id),
      ).toBeUndefined();

      // 被移出：企业标记在企业名下保留，但名单页看不到这一行、没有
      // 可撤销的入口（#3708 前标记在个人名下时是「No job to show」行）。
      expect(
        await repo.removeOrganizationMember(organization.id, "requester-1"),
      ).toBe("removed");
      try {
        await page.goto("/requester/workers");
        await expect(rows).toHaveCount(0);
        await expect(
          page.getByText("You have not marked any workers yet."),
        ).toBeVisible();
        await expect(page.getByRole("button", { name: "Remove" })).toHaveCount(
          0,
        );
        expect(
          (await repo.getRequesterMarkDetail(organization.id, marksWorker.id))
            ?.kind,
        ).toBe("favorite");
      } finally {
        await repo.addOrganizationMember({
          orgId: organization.id,
          userId: "requester-1",
          role: "admin",
        });
      }

      // 重新加入后恢复，点 Remove 撤销：回到名单页、行消失。
      await page.goto("/requester/workers");
      await expect(rows).toHaveCount(1);
      await expect(rows.first().getByRole("link")).toHaveAttribute(
        "href",
        `/requester/jobs/${orgJob.id}`,
      );
      await rows.first().getByRole("button", { name: "Remove" }).click();
      await expect(page).toHaveURL("/requester/workers");
      await expect(rows).toHaveCount(0);
      await expect(
        page.getByText("You have not marked any workers yet."),
      ).toBeVisible();
    } finally {
      await repo.removeRequesterMark(organization.id, marksWorker.id);
    }

    // 标记确实删了：详情页两个标记按钮回来。
    await page.goto(`/requester/jobs/${orgJob.id}`);
    await expect(
      page.getByRole("button", { name: "Favorite this worker" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Block this worker" }),
    ).toBeVisible();
    // 取消这张未签到的 Org 单，不留在岗 Assignment。
    await cancelE2eJob(organization.id, orgJob.id);
  });

  // #3710（#3662 拆 4，票面 Browser check）：个人标记挂在本人发布的
  // Organization Job 上也能撤销。#3708 起名单页的个人标记只挂个人单：
  // Worker 有个人标记、最近一张是 requester-1 本人发布的 Org 单时，这一行
  // 按「No job to show」显示、没有 Remove，个人标记在本页撤不了。造数同
  // 上一条（#2263）：现建 Worker 接一张 requester-1 发布的 Org 单；个人
  // 拉黑直接写库（企业单详情页上的标记记在企业名下，页面上造不出这条
  // 个人标记），企业收藏从详情页点。名单页两行都链到这张单、各带
  // Remove，表单靠 hidden 的 scope 区分（都不带 workerId，#739）。点个人
  // 行的 Remove：这一行消失，企业收藏那一行还在、企业名下的标记没动，
  // audit_log 条数不变（个人标记不写审计）；点企业行的 Remove：企业标记
  // 删掉，这位 Worker 的审计只多一条 requesterMark.remove——执行人是
  // requester-1、范围是该 Organization（与工单页 #3709 同口径）。
  // 整场结束时两边的标记清零、Org 单已取消。
  test("requester-1 名单页：个人标记挂在本人发布的 Organization Job 上也有 Remove，撤销只删个人标记、不写审计；撤销企业标记写一条审计（#3710）", async () => {
    const page = requesterPage!;
    const organization = await seedE2eOrganization(
      "E2E Personal Mark On Org Job Ltd",
    );
    const marksWorker = await repo.createUser({
      phone: "+64210003710",
      role: "worker",
    });
    await repo.saveWorkerProfile({
      userId: marksWorker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    const jobTitle = "E2E personal mark on org job 3710";
    const published = await publishE2eJob(organization.id, jobTitle);
    const orgJob = await repo.updateJob({
      ...published,
      publishedBy: "requester-1",
    });
    await grab(marksWorker.id, orgJob.id);
    await repo.setRequesterMark("requester-1", marksWorker.id, "block");

    // 企业收藏从详情页点：标记记在企业名下（同时写一条审计，#3709）。
    await page.goto(`/requester/jobs/${orgJob.id}`);
    await page.getByRole("button", { name: "Favorite this worker" }).click();
    await expect(page.getByText("Favorited", { exact: true })).toBeVisible();

    // 链到这张单的行按标题过滤（共用库里 requester-1 可能还有别的用例
    // 留下的标记）；类型一律按格子断言——hasText 对字符串大小写不敏感，
    // 别用 hasText("Favorite") 认行。
    const linkedRows = page.locator("tbody tr").filter({ hasText: jobTitle });
    const personalRow = linkedRows.filter({
      has: page.getByRole("cell", { name: "Block", exact: true }),
    });
    const orgRow = linkedRows.filter({
      has: page.getByRole("cell", { name: "Favorite", exact: true }),
    });
    /** 这一行里各个表单的 hidden 字段，按 DOM 顺序。 */
    const formFields = (row: Locator) =>
      row.locator("form input").evaluateAll((inputs) =>
        inputs.map((input) => [
          (input as HTMLInputElement).name,
          (input as HTMLInputElement).value,
        ]),
      );

    try {
      await page.goto("/requester/workers");
      // 两行都链到这张 Org 单、都有 Remove：个人标记不再按查不到 Job 显示。
      await expect(linkedRows).toHaveCount(2);
      for (const row of [personalRow, orgRow]) {
        await expect(row).toHaveCount(1);
        await expect(row.getByRole("link")).toHaveAttribute(
          "href",
          `/requester/jobs/${orgJob.id}`,
        );
        await expect(row.getByRole("button", { name: "Remove" })).toBeVisible();
      }
      // 两行的表单带同一个 jobId，靠 scope 说明改的是哪一方的标记；企业
      // 收藏行多一个拉黑表单（#3311）。都不带 workerId。
      expect(await formFields(personalRow)).toEqual([
        ["jobId", orgJob.id],
        ["scope", "personal"],
      ]);
      expect(await formFields(orgRow)).toEqual([
        ["jobId", orgJob.id],
        ["scope", "org"],
        ["jobId", orgJob.id],
        ["scope", "org"],
        ["intent", "block"],
      ]);

      // 点个人行的 Remove：这一行消失，企业收藏那一行还在。
      const auditBefore = await auditLogCount();
      await personalRow.getByRole("button", { name: "Remove" }).click();
      await expect(page).toHaveURL("/requester/workers");
      await expect(personalRow).toHaveCount(0);
      await expect(orgRow).toHaveCount(1);
      await expect(orgRow.getByRole("link")).toHaveAttribute(
        "href",
        `/requester/jobs/${orgJob.id}`,
      );
      // 库里两边的标记各自核对：等个人标记删掉（这个请求落库）再查审计。
      await expect
        .poll(() => repo.getRequesterMarkDetail("requester-1", marksWorker.id))
        .toBeUndefined();
      expect(
        (await repo.getRequesterMarkDetail(organization.id, marksWorker.id))
          ?.kind,
      ).toBe("favorite");
      expect(await auditLogCount()).toBe(auditBefore);

      // 点企业行的 Remove：企业标记删掉，审计恰好 +1。
      await orgRow.getByRole("button", { name: "Remove" }).click();
      await expect(page).toHaveURL("/requester/workers");
      await expect(linkedRows).toHaveCount(0);
      await expect
        .poll(() => repo.getRequesterMarkDetail(organization.id, marksWorker.id))
        .toBeUndefined();
      await expect.poll(() => auditLogCount()).toBe(auditBefore + 1);
      // 这位 Worker 名下的审计只有详情页那一条收藏与本页这一条撤销：执行人
      // 都是 requester-1，范围都是该 Organization。
      const { rows } = await pool.query(
        `select actor_user_id, action, subject_id, scope_organization_id
           from audit_log where subject_id = $1 order by occurred_at desc`,
        [marksWorker.id],
      );
      expect(rows).toEqual([
        {
          actor_user_id: "requester-1",
          action: "requesterMark.remove",
          subject_id: marksWorker.id,
          scope_organization_id: organization.id,
        },
        {
          actor_user_id: "requester-1",
          action: "requesterMark.set",
          subject_id: marksWorker.id,
          scope_organization_id: organization.id,
        },
      ]);
    } finally {
      await repo.removeRequesterMark("requester-1", marksWorker.id);
      await repo.removeRequesterMark(organization.id, marksWorker.id);
    }
    // 取消这张未签到的 Org 单，不留在岗 Assignment。
    await cancelE2eJob(organization.id, orgJob.id);
  });

  // #3896（#3710 后续）：Worker 先被打企业标记、之后又接了 requester-1
  // 本人的个人单。之前企业标记只挂这位 Worker 的全局最近一张，最近一张
  // 变成个人单后企业标记这一行整条消失、只能去工单页撤；现在按
  // (Worker, 所属方) 各取最近一张：个人行挂后接的个人单，企业行仍挂该
  // Organization 下最近的那张 Org 单，两行都有 Remove。造数：现建 Worker
  // 先接一张 requester-1 发布的 Org 单、在详情页收藏（记在企业名下），
  // 再接一张 requester-1 的个人单（publishE2eJob 按序号错开时段，Grab
  // 不撞时间重叠），在个人单详情页收藏（记在个人名下）。点企业行的
  // Remove：企业行消失、企业标记删掉、审计 +1；个人行与个人标记不动。
  // 整场结束时两边的标记清零、两张单都已取消。
  test("requester-1 名单页：企业标记后又接本人个人单，企业行仍挂 Org 单可撤，撤销后个人标记不动（#3896）", async () => {
    const page = requesterPage!;
    const organization = await seedE2eOrganization(
      "E2E Org Mark Survives Personal Job Ltd",
    );
    const marksWorker = await repo.createUser({
      phone: "+64210003896",
      role: "worker",
    });
    await repo.saveWorkerProfile({
      userId: marksWorker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    const orgJobTitle = "E2E org mark job 3896";
    const personalJobTitle = "E2E later personal job 3896";
    const published = await publishE2eJob(organization.id, orgJobTitle);
    const orgJob = await repo.updateJob({
      ...published,
      publishedBy: "requester-1",
    });
    await grab(marksWorker.id, orgJob.id);

    // 先打企业标记：Org 单详情页收藏，记在企业名下。
    await page.goto(`/requester/jobs/${orgJob.id}`);
    await page.getByRole("button", { name: "Favorite this worker" }).click();
    await expect(page.getByText("Favorited", { exact: true })).toBeVisible();

    // 再接本人的个人单（Grab 晚于 Org 单），个人单详情页收藏。
    const personalJob = await publishE2eJob("requester-1", personalJobTitle);
    await grab(marksWorker.id, personalJob.id);
    await page.goto(`/requester/jobs/${personalJob.id}`);
    await page.getByRole("button", { name: "Favorite this worker" }).click();
    await expect(page.getByText("Favorited", { exact: true })).toBeVisible();

    // 两行按链到的标题区分（类型都是 Favorite）；共用库里 requester-1
    // 可能还有别的用例留下的标记，只看这两张单的行。
    const orgRow = page.locator("tbody tr").filter({ hasText: orgJobTitle });
    const personalRow = page
      .locator("tbody tr")
      .filter({ hasText: personalJobTitle });

    try {
      await page.goto("/requester/workers");
      // 先断言企业行存在且唯一：挂 Org 单、有 Remove、表单 scope=org。
      await expect(orgRow).toHaveCount(1);
      await expect(orgRow.getByRole("link")).toHaveAttribute(
        "href",
        `/requester/jobs/${orgJob.id}`,
      );
      await expect(
        orgRow.getByRole("cell", { name: "Favorite", exact: true }),
      ).toBeVisible();
      await expect(orgRow.getByRole("button", { name: "Remove" })).toBeVisible();
      await expect(
        orgRow.locator('form input[name="scope"]').first(),
      ).toHaveValue("org");
      // 个人行挂后接的个人单。
      await expect(personalRow).toHaveCount(1);
      await expect(personalRow.getByRole("link")).toHaveAttribute(
        "href",
        `/requester/jobs/${personalJob.id}`,
      );
      await expect(
        personalRow.getByRole("button", { name: "Remove" }),
      ).toBeVisible();

      // 点企业行的 Remove：企业行消失、企业标记删掉、审计恰好 +1；个人行
      // 与个人标记不动。
      const auditBefore = await auditLogCount();
      await orgRow.getByRole("button", { name: "Remove" }).click();
      await expect(page).toHaveURL("/requester/workers");
      await expect(orgRow).toHaveCount(0);
      await expect(personalRow).toHaveCount(1);
      await expect(
        personalRow.getByRole("button", { name: "Remove" }),
      ).toBeVisible();
      await expect
        .poll(() => repo.getRequesterMarkDetail(organization.id, marksWorker.id))
        .toBeUndefined();
      expect(
        (await repo.getRequesterMarkDetail("requester-1", marksWorker.id))
          ?.kind,
      ).toBe("favorite");
      await expect.poll(() => auditLogCount()).toBe(auditBefore + 1);
    } finally {
      await repo.removeRequesterMark("requester-1", marksWorker.id);
      await repo.removeRequesterMark(organization.id, marksWorker.id);
    }
    // 取消两张未签到的单，不留在岗 Assignment。
    await cancelE2eJob(organization.id, orgJob.id);
    await cancelE2eJob("requester-1", personalJob.id);
  });

  // #2541（身份核验 2a/14）：Worker 的身份核验状态页 /worker/identity。
  // 现建的 Worker 没有核验记录（种子账号与 repo 现建的 Worker 都由 #2518
  // 设为已核验），页面标题
  // 是身份核验、状态「未提交」，页面不放任何 <img>；切到 zh-CN 标题与状态
  // 文字变中文。另外五种状态、loader 不下发 photo ref 与非 Worker 403 由
  // app/routes/worker.identity.test.tsx 覆盖。
  test("身份核验状态页：新 Worker 看到「未提交」，没有图片，zh-CN 显示中文（#2541）", async ({
    browser,
  }) => {
    // rawRepo：repo 建 Worker 会自动附一条 verified 记录（#2518），这里要的是
    // 没有任何核验记录的新 Worker。
    await rawRepo.createUser({ phone: IV_STATUS_WORKER_PHONE, role: "worker" });
    const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL });
    try {
      const page = await context.newPage();
      await login(page, IV_STATUS_WORKER_PHONE, "/worker/identity");
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      // 两个 h1：外壳顶栏标题（workerShellState 的 identity.title）与页面标题。
      await expect(page.getByRole("heading", { level: 1 })).toHaveText([
        "Identity verification",
        "Identity verification",
      ]);
      await expect(page.getByTestId("identity-status")).toHaveText("Not submitted");
      await expect(page.locator("img")).toHaveCount(0);
      await expect(page.locator('a[href*="/photos"]')).toHaveCount(0);

      await switchLang(page, "zh-CN", "/worker/identity");
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      // 两个 h1：外壳顶栏标题（workerShellState 的 identity.title）与页面标题。
      await expect(page.getByRole("heading", { level: 1 })).toHaveText([
        "身份核验",
        "身份核验",
      ]);
      await expect(page.getByTestId("identity-status")).toHaveText("未提交");
      await expect(page.locator("img")).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  // #2519（身份核验 7/14）：手动 Grab 的身份核验门槛。现建的 Worker（rawRepo，
  // 不带 #2518 的自动核验）依次处于未提交、待审核、已驳回：详情页按当前
  // 状态显示与 Jobs 横幅同一条文案（#3307 统一口径）与指向 /worker/identity
  // 的链接，按钮禁用，直接 POST 得 409 identityUnverified，Job 仍 open、
  // 没有 Assignment。
  // 核验通过后同一个 Worker 在页面上点 Grab 进派单页；再写一条更新的、
  // 已过期的通过记录，新的 Grab 又被拦，但已持有的 Assignment 照常签到、
  // 提交凭证，派单页状态随之变化。拒绝码与四种状态的单测见
  // app/auth/commands.test.ts、worker.jobs.$jobId 路由 / 渲染测试。
  test("抢单身份核验门槛：未提交 / 待审核 / 已驳回被拒，通过后能抢，过期后再拦但已持有的单照常推进（#2519）", async ({
    browser,
  }) => {
    const worker = await rawRepo.createUser({
      phone: IV_GRAB_WORKER_PHONE,
      role: "worker",
    });
    await repo.saveWorkerProfile({
      userId: worker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    const store = new PostgresIdentityVerificationStore(pool);
    const submitIdentity = async (expiresOn: string) => {
      const submitted = await store.submit({
        id: crypto.randomUUID(),
        workerId: worker.id,
        documentType: "passport",
        expiresOn,
        idPhotoRef: `e2e-2519-id-${crypto.randomUUID()}`,
        selfieRef: `e2e-2519-selfie-${crypto.randomUUID()}`,
        submittedAt: new Date(),
        // #2756：核验通过记录带公民工作权利，通过后 Grab 才放行；过期
        // 场景拦人的是证件有效期，与工作权利无关。
        workRightsType: "citizen",
      });
      if (!submitted.ok) throw new Error(`submit: ${submitted.error}`);
      return submitted.record.id;
    };
    const reviewIdentity = async (id: string, verified: boolean) => {
      const reviewed = await store.review(id, {
        verified,
        reviewerId: "operator-1",
        at: new Date(),
        ...(verified
          ? {
              legalNameEnc:
                "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:RTJlTGVnYWxOYW1l",
              idNumberEnc:
                "v2:CCCCCCCCCCCCCCCC:DDDDDDDDDDDDDDDDDDDDDD==:RTJlSWROdW1iZXI=",
            }
          : { reason: "Photo is blurry" }),
      });
      if (!reviewed.ok) throw new Error(`review: ${reviewed.error}`);
    };
    const assignmentCount = async (jobId: string) => {
      const { rows } = await pool.query<{ n: string }>(
        "select count(*)::text as n from assignments where job_id = $1",
        [jobId],
      );
      return Number(rows[0].n);
    };

    const job = await publishE2eJob("requester-1", "E2E identity grab gate job");
    const laterJob = await publishE2eJob(
      "requester-1",
      "E2E identity grab gate later job",
    );
    // 新号在 Favorite / Priority Window 内只能等待：整个用例压到 0，结束还原
    //（写法同 #2515 的身份核验照片用例）。
    const openPhase = await repo.getOpenPhaseConfig();
    await repo.saveOpenPhaseConfig({
      ...openPhase,
      favoriteMinutes: 0,
      priorityMinutes: 0,
    });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await context.newPage();
      // 拦截文案按当前核验状态与 Jobs 横幅同一条（#3307）：调用方按
      // 状态传期望的整句（各状态文案键 identity.banner.*）。
      const expectBlocked = async (
        jobId: string,
        lang: "en" | "zh-CN" = "en",
        alertText: string,
      ) => {
        const response = await page.goto(`/worker/jobs/${jobId}`);
        expect(response?.status()).toBe(200);
        const alert = page.getByRole("alert");
        await expect(alert).toHaveCount(1);
        await expect(alert).toContainText(alertText);
        const link = alert.getByRole("link", {
          name: lang === "en" ? "Go to identity verification" : "去身份核验",
        });
        await expect(link).toHaveCount(1);
        await expect(link).toHaveAttribute("href", "/worker/identity");
        await expect(
          page.getByRole("button", {
            name: lang === "en" ? "Grab this job" : "抢单",
          }),
        ).toBeDisabled();
        // 绕过禁用按钮直接 POST：命令层同样拦下。
        const posted = await page.evaluate(
          async ({ path, price }) => {
            const form = new FormData();
            form.set("expectedPrice", price);
            const res = await fetch(`${path}.data`, { method: "POST", body: form });
            return { status: res.status, body: await res.text() };
          },
          { path: `/worker/jobs/${jobId}`, price: String(job.price) },
        );
        expect(posted.status).toBe(409);
        expect(posted.body).toContain("identityUnverified");
        expect((await repo.getJob(jobId))?.status).toBe("open");
        expect(await assignmentCount(jobId)).toBe(0);
      };

      // 未提交（en 与 zh-CN）。
      await login(page, IV_GRAB_WORKER_PHONE, `/worker/jobs/${job.id}`);
      await expectBlocked(
        job.id,
        "en",
        "Verify your identity to start grabbing jobs.",
      );
      await switchLang(page, "zh-CN", `/worker/jobs/${job.id}`);
      await expectBlocked(job.id, "zh-CN", "完成身份核验后即可抢单。");
      await switchLang(page, "en", `/worker/jobs/${job.id}`);

      // 待审核。
      const pendingId = await submitIdentity("2099-12-31");
      await expectBlocked(
        job.id,
        "en",
        "Your identity verification is under review. You can grab jobs once it's approved.",
      );
      // 已驳回。
      await reviewIdentity(pendingId, false);
      await expectBlocked(
        job.id,
        "en",
        "Your identity verification was rejected. Submit again to grab jobs.",
      );

      // 核验通过：同一个 Worker 点 Grab 进派单页。
      await reviewIdentity(await submitIdentity("2099-12-31"), true);
      await page.goto(`/worker/jobs/${job.id}`);
      await expect(page.getByRole("alert")).toHaveCount(0);
      await page.getByRole("button", { name: "Grab this job" }).click();
      await expect(page).toHaveURL(/\/worker\/assignments\/[^/]+$/);
      const assignmentId = page.url().split("/").pop() as string;
      expect((await repo.getAssignment(assignmentId))?.status).toBe("grabbed");

      // 证件过期（更新的一条通过记录，有效期早于今天）：新的 Grab 被拦，
      // 文案与 Jobs 横幅同一条（#3307）。
      await reviewIdentity(await submitIdentity("2000-01-01"), true);
      await expectBlocked(
        laterJob.id,
        "en",
        "Your ID has expired. Submit a valid ID to keep grabbing jobs.",
      );
      // #3307 Browser check：Jobs 列表横幅是同一句（中英文各一）。
      for (const [lang, text] of [
        ["en", "Your ID has expired. Submit a valid ID to keep grabbing jobs."],
        ["zh-CN", "证件已过期，请提交有效证件以继续抢单。"],
      ] as const) {
        await switchLang(page, lang, "/worker/jobs");
        await expect(page.locator("#identity").getByRole("alert")).toContainText(text);
        await page.goto(`/worker/jobs/${laterJob.id}`);
        await expect(page.getByRole("alert")).toContainText(text);
      }
      await switchLang(page, "en", `/worker/jobs/${laterJob.id}`);

      // 已持有的 Assignment 照常推进：签到 → checkedIn，提交凭证 →
      // evidenceSubmitted，派单页状态徽章随之变化。
      await checkIn(worker.id, assignmentId);
      expect((await repo.getAssignment(assignmentId))?.status).toBe("checkedIn");
      await submitEvidence(worker.id, assignmentId);
      expect((await repo.getAssignment(assignmentId))?.status).toBe(
        "evidenceSubmitted",
      );
      await page.goto(`/worker/assignments/${assignmentId}`);
      await expect(
        page.getByRole("heading", { level: 1, name: /E2E identity grab gate job/ }),
      ).toContainText("Evidence submitted");
    } finally {
      await context.close();
      await repo.saveOpenPhaseConfig(openPhase);
    }
  });

  // #2757（工作权利核验 7/10）：开放工签 Worker 的签证到期日 D。Time
  // Window 结束于新西兰当地 D+1 的 Job（UTC 仍是 D，验证按当地日比较）：
  // 详情页提示「签证将于 {date} 到期」（中英文各一次，含格式化后的到期
  // 日），按钮禁用，直接 POST 得 409 visaExpiresBeforeJob、没有 Assignment；
  // 结束于当地 D 的 Job 没有提示，点 Grab 进派单页。公民 / 居民不受限、
  // 已持有的 Assignment 不受影响由 app/auth/commands.test.ts 覆盖，到期日
  // 边界由 app/core/work-rights.test.ts 覆盖。
  test("签证到期早于 Time Window 结束：详情页显示中英文原因并禁用 Grab，结束日等于到期日能抢（#2757）", async ({
    browser,
  }) => {
    const worker = await rawRepo.createUser({
      phone: IV_VISA_GRAB_WORKER_PHONE,
      role: "worker",
    });
    await repo.saveWorkerProfile({
      userId: worker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    // 签证到期日：新西兰当地 3 天后（今天之后，核验记录有效）。
    const visaExpiry = localDayKey(new Date(Date.now() + 3 * 24 * 60 * 60 * 1000));
    const store = new PostgresIdentityVerificationStore(pool);
    const submitted = await store.submit({
      id: crypto.randomUUID(),
      workerId: worker.id,
      documentType: "passport",
      expiresOn: "2099-12-31",
      idPhotoRef: `e2e-2757-id-${crypto.randomUUID()}`,
      selfieRef: `e2e-2757-selfie-${crypto.randomUUID()}`,
      submittedAt: new Date(),
      workRightsType: "open_work_visa",
    });
    if (!submitted.ok) throw new Error(`submit: ${submitted.error}`);
    const reviewed = await store.review(submitted.record.id, {
      verified: true,
      reviewerId: "operator-1",
      at: new Date(),
      legalNameEnc: "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:RTJlTGVnYWxOYW1l",
      idNumberEnc: "v2:CCCCCCCCCCCCCCCC:DDDDDDDDDDDDDDDDDDDDDD==:RTJlSWROdW1iZXI=",
      visaExpiresOn: visaExpiry,
      visaNumberEnc: "v2:EEEEEEEEEEEEEEEE:FFFFFFFFFFFFFFFFFFFFFF==:RTJlVmlzYU51bQ==",
    });
    if (!reviewed.ok) throw new Error(`review: ${reviewed.error}`);

    // 结束日等于到期日：当地 D 10:00–12:00。
    const equalJob = await publishE2eJobInWindow(
      "requester-1",
      "E2E visa equal day job",
      "general-repair",
      {
        start: nzLocalToUtc(visaExpiry, "10:00")!,
        end: nzLocalToUtc(visaExpiry, "12:00")!,
      },
    );
    // 结束日晚一天：当地 D 22:00 – D+1 01:00（UTC 结束时刻仍落在 D）。
    const laterStart = nzLocalToUtc(visaExpiry, "22:00")!;
    const laterEnd = new Date(laterStart.getTime() + 3 * 60 * 60 * 1000);
    expect(localDayKey(laterEnd) > visaExpiry).toBe(true);
    expect(laterEnd.toISOString().slice(0, 10) <= visaExpiry).toBe(true);
    const laterJob = await publishE2eJobInWindow(
      "requester-1",
      "E2E visa later day job",
      "general-repair",
      { start: laterStart, end: laterEnd },
    );
    const openPhase = await repo.getOpenPhaseConfig();
    await repo.saveOpenPhaseConfig({
      ...openPhase,
      favoriteMinutes: 0,
      priorityMinutes: 0,
    });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await context.newPage();
      const expectVisaBlocked = async (lang: "en" | "zh-CN") => {
        const alert = page.getByRole("alert");
        await expect(alert).toHaveCount(1);
        await expect(alert).toHaveText(
          lang === "en"
            ? `Your visa expires on ${formatDayKey(visaExpiry, "en")}, before this job's time window ends.`
            : `你的签证将于 ${formatDayKey(visaExpiry, "zh-CN")} 到期，早于这张单时间窗口的结束日。`,
        );
        await expect(
          page.getByRole("button", { name: lang === "en" ? "Grab this job" : "抢单" }),
        ).toBeDisabled();
      };

      await login(page, IV_VISA_GRAB_WORKER_PHONE, `/worker/jobs/${laterJob.id}`);
      await expectVisaBlocked("en");
      // 绕过禁用按钮直接 POST：命令层同样拦下。
      const posted = await page.evaluate(
        async ({ path, price }) => {
          const form = new FormData();
          form.set("expectedPrice", price);
          const res = await fetch(`${path}.data`, { method: "POST", body: form });
          return { status: res.status, body: await res.text() };
        },
        { path: `/worker/jobs/${laterJob.id}`, price: String(laterJob.price) },
      );
      expect(posted.status).toBe(409);
      expect(posted.body).toContain("visaExpiresBeforeJob");
      expect((await repo.getJob(laterJob.id))?.status).toBe("open");
      const { rows } = await pool.query<{ n: string }>(
        "select count(*)::text as n from assignments where job_id = $1",
        [laterJob.id],
      );
      expect(Number(rows[0].n)).toBe(0);

      await switchLang(page, "zh-CN", `/worker/jobs/${laterJob.id}`);
      await expectVisaBlocked("zh-CN");
      await switchLang(page, "en", `/worker/jobs/${laterJob.id}`);

      // 结束日等于到期日：没有提示，点 Grab 进派单页。
      await page.goto(`/worker/jobs/${equalJob.id}`);
      await expect(page.getByRole("alert")).toHaveCount(0);
      await page.getByRole("button", { name: "Grab this job" }).click();
      await expect(page).toHaveURL(/\/worker\/assignments\/[^/]+$/);
      await expect(
        page.getByRole("heading", { level: 1, name: /E2E visa equal day job/ }),
      ).toContainText("Grabbed");
      const assignmentId = page.url().split("/").pop() as string;
      expect((await repo.getAssignment(assignmentId))?.status).toBe("grabbed");
    } finally {
      await context.close();
      await repo.saveOpenPhaseConfig(openPhase);
    }
  });

  // #2842（#2815 X17）：身份已核验但工作权利过期（签证到期日早于今天）或
  // 缺失（通过记录不带工作权利类型）时，/worker/identity 不再说「You can
  // grab jobs」，换成重新提交说明并出现警示卡片，卡片链接跳到提交表单；
  // /worker/me 身份核验入口旁换成警示色的状态文字，且不下发签证到期日。
  // 工作权利 verified 时文案不变由上面 #2520 用例（「我的」页 Verified）与
  // app/routes/worker.identity.test.tsx、app/routes/worker.me.test.ts 覆盖。
  test("工作权利过期 / 缺失：核验页不说可以接单、出现警示卡片链到提交表单，「我的」页显示警示色状态，zh-CN 显示中文（#2842）", async ({
    browser,
  }) => {
    const store = new PostgresIdentityVerificationStore(pool);
    const yesterday = localDayKey(new Date(Date.now() - 24 * 60 * 60 * 1000));
    const seedVerified = async (phone: string, openWorkVisa: boolean) => {
      const worker = await rawRepo.createUser({ phone, role: "worker" });
      await rawRepo.saveWorkerProfile({
        userId: worker.id,
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
        categoryIds: PRESET_CATEGORIES.map((category) => category.id),
        equipment: [...EQUIPMENT_IDS],
      });
      const submitted = await store.submit({
        id: crypto.randomUUID(),
        workerId: worker.id,
        documentType: "passport",
        expiresOn: "2099-12-31",
        idPhotoRef: `e2e-2842-id-${crypto.randomUUID()}`,
        selfieRef: `e2e-2842-selfie-${crypto.randomUUID()}`,
        submittedAt: new Date(),
        ...(openWorkVisa ? { workRightsType: "open_work_visa" as const } : {}),
      });
      if (!submitted.ok) throw new Error(`submit: ${submitted.error}`);
      const reviewed = await store.review(submitted.record.id, {
        verified: true,
        reviewerId: "operator-1",
        at: new Date(),
        legalNameEnc: "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:RTJlTGVnYWxOYW1l",
        idNumberEnc: "v2:CCCCCCCCCCCCCCCC:DDDDDDDDDDDDDDDDDDDDDD==:RTJlSWROdW1iZXI=",
        ...(openWorkVisa
          ? {
              visaExpiresOn: "2099-01-01",
              visaNumberEnc:
                "v2:EEEEEEEEEEEEEEEE:FFFFFFFFFFFFFFFFFFFFFF==:RTJlVmlzYU51bQ==",
            }
          : {}),
      });
      if (!reviewed.ok) throw new Error(`review: ${reviewed.error}`);
      if (openWorkVisa) {
        // 审核时签证尚未到期，之后到期：把到期日改成昨天（当地日）。
        await pool.query(
          "update worker_identity_verifications set visa_expires_on = $2 where id = $1",
          [submitted.record.id, yesterday],
        );
      }
    };
    await seedVerified(IV_WR_EXPIRED_WORKER_PHONE, true);
    await seedVerified(IV_WR_MISSING_WORKER_PHONE, false);

    const cases = [
      {
        phone: IV_WR_EXPIRED_WORKER_PHONE,
        help: {
          en: "Your identity is verified, but your work rights have expired. You can't grab jobs right now. Submit again to keep grabbing.",
          "zh-CN": "身份核验已通过，但工作权利已过期，暂时不能接单，请重新提交。",
        },
        me: { en: "Work rights expired, submit again", "zh-CN": "工作权利已过期，请重新提交" },
      },
      {
        phone: IV_WR_MISSING_WORKER_PHONE,
        help: {
          en: "Your identity is verified, but your work rights are missing. You can't grab jobs right now. Submit them to keep grabbing.",
          "zh-CN": "身份核验已通过，但缺少工作权利记录，暂时不能接单，请重新提交。",
        },
        me: { en: "Work rights missing, submit now", "zh-CN": "缺少工作权利，请提交" },
      },
    ] as const;

    for (const c of cases) {
      const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL });
      try {
        const page = await context.newPage();
        await login(page, c.phone, "/worker/identity");
        for (const lang of ["en", "zh-CN"] as const) {
          await switchLang(page, lang, "/worker/identity");
          await expect(page.getByTestId("identity-status")).toHaveText(
            lang === "en" ? "Verified" : "已通过",
          );
          await expect(page.getByTestId("identity-status-help")).toHaveText(c.help[lang]);
          await expect(page.getByText("You can grab jobs")).toHaveCount(0);
          const blocked = page.getByTestId("work-rights-blocked");
          await expect(blocked.getByRole("alert")).toHaveClass(/text-destructive/);
          await expect(page.getByTestId("work-rights-blocked-help")).toHaveText(c.help[lang]);
          const link = blocked.getByRole("link", {
            name: lang === "en" ? "Submit again" : "重新提交",
          });
          await expect(link).toHaveAttribute("href", "#identity-submit");
          await link.click();
          await expect(page).toHaveURL(/#identity-submit$/);
          await expect(page.locator("#identity-submit")).toBeInViewport();

          await page.goto("/worker/me");
          const status = page.getByTestId("identity-status");
          await expect(status).toHaveText(c.me[lang]);
          await expect(status).toHaveClass(/text-destructive/);
          // 「我的」页只下发状态名，不下发签证到期日（隐私数据）。
          const data = await page.evaluate(() =>
            fetch("/worker/me.data").then((res) => res.text()),
          );
          expect(data).toContain("workRightsStatus");
          expect(data).not.toContain("visaExpiresOn");
          expect(data).not.toContain(yesterday);
          await page.goto("/worker/identity");
        }
      } finally {
        await context.close();
      }
    }
  });

  // #2542（身份核验 2b/14）：/worker/identity 的提交表单。新 Worker 看到表单、
  // 状态「未提交」；跳过浏览器原生 required 校验、不带照片提交，服务端回
  // 缺照片的错误文案，状态不变；切到 zh-CN 后表单与错误文案是中文；选
  // 「新西兰驾照」、填晚于今天的有效期、上传证件照和自拍提交，状态变「待
  // 审核」、提交按钮消失，页面不放 <img>。照片过大 / 不是图片、证件类型与
  // 有效期的非法输入、已有 pending 再提交 400、非 Worker 403、返回不含 ref
  // 由 app/routes/worker.identity.test.tsx、app/worker/identity-form.test.ts
  // 与 app/test/malicious-inputs.test.ts 覆盖。
  test("身份核验提交表单：缺照片报错，提交后变「待审核」、表单消失，zh-CN 显示中文（#2542）", async ({
    browser,
  }) => {
    // rawRepo：repo 建 Worker 会自动附一条 verified 记录（#2518）。
    await rawRepo.createUser({ phone: IV_SUBMIT_WORKER_PHONE, role: "worker" });
    const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL });
    try {
      const page = await context.newPage();
      await login(page, IV_SUBMIT_WORKER_PHONE, "/worker/identity");
      await expect(page.getByTestId("identity-status")).toHaveText("Not submitted");
      const submitButton = page.getByRole("button", { name: "Submit for review" });
      await expect(submitButton).toBeVisible();
      await expect(page.getByLabel("Document type")).toBeVisible();
      await expect(page.getByLabel("ID expiry date")).toBeVisible();

      // 证件类型与有效期填好、不选照片；关掉原生 required 校验让请求真正到
      // 服务端，验的是 action 的缺照片错误。
      const expiresOn = isoDateYearsAhead(3, "06-30");
      const identityForm = page.locator('form[enctype="multipart/form-data"]');
      await page.getByLabel("Document type").selectOption("nz_driver_licence");
      await page.getByLabel("ID expiry date").fill(expiresOn);
      await identityForm.evaluate((form: HTMLFormElement) => {
        form.noValidate = true;
      });
      await submitButton.click();
      await expect(page.getByText("Add a photo of your ID.")).toBeVisible();
      await expect(page.getByText("Add a selfie.")).toBeVisible();
      await expect(page.getByTestId("identity-status")).toHaveText("Not submitted");

      // zh-CN：表单与服务端错误文案是中文（同样跳过原生校验、空表单提交）。
      await switchLang(page, "zh-CN", "/worker/identity");
      await expect(page.getByTestId("identity-status")).toHaveText("未提交");
      await expect(page.getByRole("heading", { name: "提交证件" })).toBeVisible();
      const zhSubmit = page.getByRole("button", { name: "提交审核" });
      await identityForm.evaluate((form: HTMLFormElement) => {
        form.noValidate = true;
      });
      await zhSubmit.click();
      await expect(page.getByText("请选择有效的证件类型。")).toBeVisible();
      await expect(page.getByText("请填写有效且未过期的证件有效期。")).toBeVisible();
      await expect(page.getByText("请上传证件照。")).toBeVisible();
      await expect(page.getByText("请上传本人自拍。")).toBeVisible();
      await expect(page.getByTestId("identity-status")).toHaveText("未提交");

      // 合法提交：新西兰驾照、晚于今天的有效期、证件照与自拍。
      await page.getByLabel("证件类型").selectOption("nz_driver_licence");
      await page.getByLabel("证件有效期").fill(expiresOn);
      // #2753：工作权利必选，驾照要另交证明。
      await page.getByLabel("新西兰或澳大利亚公民").check();
      await page.locator('input[name="workRightsProof"]').setInputFiles(PLACEHOLDER_PHOTO);
      await page.locator('input[name="idPhoto"]').setInputFiles(PLACEHOLDER_PHOTO);
      await page
        .locator('input[name="selfie"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "selfie.png" });
      await zhSubmit.click();
      // #2665：合法提交 302 回 /worker/identity?submitted=1，顶部 role=status
      // 播报「已提交」。
      await expect(page).toHaveURL(/\/worker\/identity\?submitted=1$/);
      await expect(page.getByRole("status").filter({ hasText: "已提交，我们会尽快审核。" })).toHaveCount(1);
      await expect(page.getByTestId("identity-status")).toHaveText("待审核");
      await expect(zhSubmit).toHaveCount(0);
      await expect(identityForm).toHaveCount(0);
      await expect(page.getByText("新西兰驾照")).toBeVisible();
      await expect(page.locator("img")).toHaveCount(0);
      await expect(page.locator('a[href*="/photos"]')).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  // 身份核验照片按魔数判定（#3321 浏览器验收沉淀）：未提交的 Worker 三张
  // 照片都传「声明 image/jpeg、内容是 HTML」的文件——400、三个照片字段都报
  // 「Choose an image file.」、状态仍是未提交、库里没有记录；再传真 PNG
  // 但声明成 image/jpeg——提交成功变「待审核」，照片按嗅探的 image/png 存
  //（Operator 读 /photos/:ref 回 image/png）。
  test("身份核验照片按字节魔数判定：伪造 MIME 的 HTML 被拒，真 PNG 声明成 JPEG 照常提交并存 image/png（#3321）", async ({
    browser,
  }) => {
    // rawRepo：没有任何核验记录的 Worker（repo 会自动附 verified）。
    const worker = await rawRepo.createUser({
      phone: IV_MAGIC_WORKER_PHONE,
      role: "worker",
    });
    const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL });
    try {
      const page = await context.newPage();
      await login(page, IV_MAGIC_WORKER_PHONE, "/worker/identity");
      await expect(page.getByTestId("identity-status")).toHaveText("Not submitted");

      const fillForm = async (file: { name: string; mimeType: string; buffer: Buffer }) => {
        await page.getByLabel("Document type").selectOption("nz_driver_licence");
        await page
          .getByLabel("ID expiry date")
          .fill(isoDateYearsAhead(3, "06-30"));
        await page.getByLabel("Citizen of New Zealand or Australia").check();
        for (const name of ["workRightsProof", "idPhoto", "selfie"]) {
          await page
            .locator(`input[name="${name}"]`)
            .setInputFiles({ ...file, name: `${name}.jpg` });
        }
      };

      await fillForm({
        name: "fake.jpg",
        mimeType: "image/jpeg",
        buffer: Buffer.from("<html><body>not an image</body></html>"),
      });
      const rejected = page.waitForResponse(
        (r) =>
          r.request().method() === "POST" &&
          new URL(r.url()).pathname.startsWith("/worker/identity"),
      );
      await page.getByRole("button", { name: "Submit for review" }).click();
      expect((await rejected).status()).toBe(400);
      await expect(page.getByText("Choose an image file.")).toHaveCount(3);
      await expect(page.getByTestId("identity-status")).toHaveText("Not submitted");
      const store = new PostgresIdentityVerificationStore(pool);
      expect(await store.latestFor(worker.id)).toBeUndefined();

      await fillForm({ ...PLACEHOLDER_PHOTO, mimeType: "image/jpeg" });
      await page.getByRole("button", { name: "Submit for review" }).click();
      await expect(page).toHaveURL(/\/worker\/identity\?submitted=1$/);
      await expect(page.getByTestId("identity-status")).toHaveText("Under review");

      const latest = await store.latestFor(worker.id);
      expect(latest).toBeDefined();
      await repo.createUser({
        phone: IV_MAGIC_OPERATOR_PHONE,
        role: "operator",
        operatorPermission: "general",
      });
      const operatorContext = await browser.newContext({
        baseURL: process.env.E2E_BASE_URL,
      });
      const operator = await operatorContext.newPage();
      await login(operator, IV_MAGIC_OPERATOR_PHONE, "/operator/jobs");
      const photo = await operator.request.get(`/photos/${latest!.idPhotoRef}`);
      expect(photo.status()).toBe(200);
      expect(photo.headers()["content-type"]).toBe("image/png");
      await operatorContext.close();
    } finally {
      await context.close();
    }
  });

  // #2665（身份核验 16c/16）：已通过核验的 Worker 打开 /worker/identity，
  // 「再次提交」标题与表单之间有一句说明（中英文各一次），没有「已提交」
  // 提示；地址带 ?submitted=1 时提交一张缺照片的表单（action 回 400），字段
  // 错误出现、成功提示不显示。合法提交跳 ?submitted=1 并显示提示由上面
  // #2542 用例覆盖；pending / rejected / 未提交不显示说明、?submitted=0 与空
  // 串的 loader 结果由 app/routes/worker.identity.test.tsx 覆盖。
  test("已通过核验：「再次提交」表单上方显示说明，400 时不显示已提交提示，zh-CN 显示中文（#2665）", async ({
    browser,
  }) => {
    // repo 建 Worker 会自动附一条 verified 记录（#2518）。
    await repo.createUser({ phone: IV_VERIFIED_HINT_WORKER_PHONE, role: "worker" });
    const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL });
    try {
      const page = await context.newPage();
      await login(page, IV_VERIFIED_HINT_WORKER_PHONE, "/worker/identity");
      await expect(page.getByTestId("identity-status")).toHaveText("Verified");
      const identityForm = page.locator('form[enctype="multipart/form-data"]');
      await expect(identityForm).toHaveCount(1);
      await expect(page.getByRole("heading", { name: "Submit again" })).toBeVisible();
      const hint = page.getByTestId("identity-verified-resubmit-hint");
      await expect(hint).toHaveCount(1);
      await expect(hint).toHaveText(
        "You're already verified. Only resubmit if you're changing your photo or your ID has expired.",
      );
      // 位置：紧跟「再次提交」标题、在 <Form> 之前。
      expect(
        await hint.evaluate((element) => ({
          previous: element.previousElementSibling?.textContent,
          next: element.nextElementSibling?.tagName,
        })),
      ).toEqual({ previous: "Submit again", next: "FORM" });
      await expect(page.getByTestId("identity-submitted")).toHaveCount(0);

      // ?submitted=1 下提交缺照片的表单：400 有字段错误，成功提示不显示。
      await page.goto("/worker/identity?submitted=1");
      await expect(
        page.getByRole("status").filter({ hasText: "Submitted. We'll review it soon." }),
      ).toHaveCount(1);
      await page.getByLabel("Document type").selectOption("passport");
      await page.getByLabel("ID expiry date").fill(isoDateYearsAhead(3, "06-30"));
      await identityForm.evaluate((form: HTMLFormElement) => {
        form.noValidate = true;
      });
      await page.getByRole("button", { name: "Submit for review" }).click();
      await expect(page.getByText("Add a photo of your ID.")).toBeVisible();
      await expect(page.getByTestId("identity-status")).toHaveText("Verified");
      await expect(page.getByTestId("identity-submitted")).toHaveCount(0);

      await switchLang(page, "zh-CN", "/worker/identity");
      await expect(page.getByTestId("identity-status")).toHaveText("已通过");
      await expect(page.getByRole("heading", { name: "重新提交" })).toBeVisible();
      await expect(hint).toHaveCount(1);
      await expect(hint).toHaveText("你已通过核验。只有更换头像或证件到期时才需要重新提交。");
    } finally {
      await context.close();
    }
  });

  // #2753（工作权利核验 3/10）：已核验、工作权利为空的 Worker 看到「Not
  // submitted」与四个类型选项；选 Other visa 出说明、提交按钮禁用；驾照加
  // 公民不传证明报证明必填、状态不变；新西兰护照加公民免交证明，提交后
  // 状态「Under review」；zh-CN 下标题、选项与「待审核」显示中文。
  // 恶意输入、过期与开放工签到期日由 app/worker/identity-form.test.ts、
  // app/worker/work-rights-status.test.ts 与 app/routes/worker.identity.test.tsx 覆盖。
  test("工作权利：Other visa 禁用提交，驾照加公民缺证明报错，NZ 护照加公民免证明提交后待审核，zh-CN 显示中文（#2753）", async ({
    browser,
  }) => {
    // #2756 起种子（repo.createUser 自动核验）带公民工作权利；#2753 要的
    // 是「已核验、工作权利为空」的存量 Worker：rawRepo 建号后经 Store 补
    // 一条不带工作权利类型的 verified 记录（对齐存量数据）。
    const workRightsWorker = await rawRepo.createUser({
      phone: IV_WORK_RIGHTS_WORKER_PHONE,
      role: "worker",
    });
    const legacyStore = new PostgresIdentityVerificationStore(pool);
    const legacyId = crypto.randomUUID();
    const legacySubmitted = await legacyStore.submit({
      id: legacyId,
      workerId: workRightsWorker.id,
      documentType: "nz_driver_licence",
      expiresOn: isoDateYearsAhead(3, "01-01"),
      idPhotoRef: `e2e-2753-id-${crypto.randomUUID()}`,
      selfieRef: `e2e-2753-selfie-${crypto.randomUUID()}`,
      submittedAt: new Date(),
    });
    expect(legacySubmitted.ok).toBe(true);
    const legacyReviewed = await legacyStore.review(legacyId, {
      verified: true,
      reviewerId: "operator-1",
      at: new Date(),
      legalNameEnc:
        "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:RTJlTGVnYWxOYW1l",
      idNumberEnc:
        "v2:CCCCCCCCCCCCCCCC:DDDDDDDDDDDDDDDDDDDDDD==:RTJlSWROdW1iZXI=",
    });
    expect(legacyReviewed.ok).toBe(true);
    const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL });
    try {
      const page = await context.newPage();
      await login(page, IV_WORK_RIGHTS_WORKER_PHONE, "/worker/identity");
      const workRightsStatus = page.getByTestId("work-rights-status");
      await expect(workRightsStatus).toHaveText("Not submitted");
      const typeGroup = page.getByRole("group", { name: "Work rights type" });
      await expect(typeGroup.getByRole("radio")).toHaveCount(4);
      for (const label of [
        "Citizen of New Zealand or Australia",
        "NZ resident visa (incl. permanent resident)",
        "Open work visa that allows self-employment",
        "Other visa (student visa, employer-supported work visa, etc.)",
      ]) {
        await expect(typeGroup.getByRole("radio", { name: label })).toBeVisible();
      }
      const submitButton = page.getByRole("button", { name: "Submit for review" });

      // Other visa：出说明，提交按钮禁用。
      await page
        .getByLabel("Other visa (student visa, employer-supported work visa, etc.)")
        .check();
      await expect(page.getByTestId("work-rights-unsupported")).toHaveText(
        "Not supported yet; available once the platform confirms.",
      );
      await expect(submitButton).toBeDisabled();

      // 驾照加公民、不传证明：400，证明必填，工作权利状态不变。
      await page.getByLabel("Document type").selectOption("nz_driver_licence");
      await page.getByLabel("ID expiry date").fill(isoDateYearsAhead(3, "06-30"));
      await page.getByLabel("Citizen of New Zealand or Australia").check();
      await expect(page.getByTestId("work-rights-unsupported")).toHaveCount(0);
      await expect(submitButton).toBeEnabled();
      await page.locator('input[name="idPhoto"]').setInputFiles(PLACEHOLDER_PHOTO);
      await page.locator('input[name="selfie"]').setInputFiles(PLACEHOLDER_PHOTO);
      const rejected = page.waitForResponse(
        (response) => response.request().method() === "POST" && response.status() === 400,
      );
      await submitButton.click();
      await rejected;
      await expect(
        page.getByText("Upload proof of your work rights (proof of citizenship or eVisa)."),
      ).toBeVisible();
      await expect(workRightsStatus).toHaveText("Not submitted");

      // 新西兰护照加公民：免交证明，提交成功后工作权利「Under review」。
      await page.goto("/worker/identity");
      await page.getByLabel("Document type").selectOption("passport");
      await page.getByLabel("Passport issuing country").selectOption("nz");
      await page.getByLabel("ID expiry date").fill(isoDateYearsAhead(3, "06-30"));
      await page.getByLabel("Citizen of New Zealand or Australia").check();
      await page.locator('input[name="idPhoto"]').setInputFiles(PLACEHOLDER_PHOTO);
      await page.locator('input[name="selfie"]').setInputFiles(PLACEHOLDER_PHOTO);
      await submitButton.click();
      await expect(page).toHaveURL(/\/worker\/identity\?submitted=1$/);
      await expect(workRightsStatus).toHaveText("Under review");
      await expect(page.getByTestId("work-rights-type")).toHaveText(
        "Citizen of New Zealand or Australia",
      );

      // zh-CN：标题、类型与状态显示中文。
      await switchLang(page, "zh-CN", "/worker/identity");
      await expect(page.getByRole("heading", { name: "工作权利状态" })).toBeVisible();
      await expect(workRightsStatus).toHaveText("待审核");
      await expect(page.getByTestId("work-rights-type")).toHaveText("新西兰或澳大利亚公民");
    } finally {
      await context.close();
    }
  });

  // #2520（身份核验 8/14）：抢单列表顶部的未核验横幅与「我的」页核验入口。
  // 资料填好、没有核验记录的 Worker 在 /worker/jobs 顶部看到「先完成身份
  // 核验」横幅（#identity），点「Verify now」到 /worker/identity；「我的」页
  // 有指向 /worker/identity 的入口，状态文字「Not submitted」。已核验 Worker
  // 打开列表：先断言列表标题已渲染，再断言横幅不存在。待审核 / 已驳回 /
  // 已过期的横幅文案、「已核验、重新提交待审核」无横幅与 loader 查询次数
  // 由 app/worker/identity-notice.test.tsx、app/routes/worker.jobs.test.ts、
  // app/routes/worker.jobs.render.test.tsx 与 app/routes/worker.me.test.ts 覆盖。
  test("抢单列表未核验横幅链到核验页，「我的」页有核验入口，已核验 Worker 没有横幅（#2520）", async ({
    browser,
  }) => {
    const profileOf = (userId: string) => ({
      userId,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    // rawRepo：repo 建 Worker 会自动附一条 verified 记录（#2518）。
    const unverified = await rawRepo.createUser({
      phone: IV_BANNER_UNVERIFIED_PHONE,
      role: "worker",
    });
    await rawRepo.saveWorkerProfile(profileOf(unverified.id));
    const verified = await repo.createUser({
      phone: IV_BANNER_VERIFIED_PHONE,
      role: "worker",
    });
    await repo.saveWorkerProfile(profileOf(verified.id));

    const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL });
    try {
      const page = await context.newPage();
      await login(page, IV_BANNER_UNVERIFIED_PHONE, "/worker/jobs");
      const banner = page.locator("#identity");
      await expect(banner).toBeVisible();
      await expect(banner).toContainText(
        "Verify your identity to start grabbing jobs.",
      );
      const verifyNow = banner.getByRole("link", { name: "Verify now" });
      await expect(verifyNow).toHaveAttribute("href", "/worker/identity");
      await verifyNow.click();
      await expect(page).toHaveURL(/\/worker\/identity$/);
      await expect(page.getByTestId("identity-status")).toHaveText("Not submitted");

      await page.goto("/worker/me");
      const entry = page.getByRole("link", { name: "Identity verification" });
      await expect(entry).toHaveAttribute("href", "/worker/identity");
      await expect(page.getByTestId("identity-status")).toHaveText("Not submitted");
    } finally {
      await context.close();
    }

    const verifiedContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await verifiedContext.newPage();
      await login(page, IV_BANNER_VERIFIED_PHONE, "/worker/jobs");
      await expect(
        page.getByRole("heading", { level: 1, name: "Jobs" }),
      ).toBeVisible();
      await expect(page.locator("#identity")).toHaveCount(0);
      await page.goto("/worker/me");
      await expect(page.getByTestId("identity-status")).toHaveText("Verified");
    } finally {
      await verifiedContext.close();
    }
  });

  // #2645（身份核验 14b/14）：iPhone 15（393×852）zh-CN 下未核验 Worker 的
  // 抢单列表横幅链接「去核验」带 whitespace-nowrap、只占一个行盒（不折成
  // 「去核 / 验」）；「我的」页「身份核验」链接与 identity-status「未提交」
  // 在同一个 identity-entry 容器里，「我的资质」链接不在里面。class 与容器
  // 结构的单测见 app/worker/identity-notice.test.tsx、app/routes/worker.me.test.ts。
  test("iPhone 15 zh-CN：横幅「去核验」不折行，「我的」页核验入口与状态成组（#2645）", async ({
    browser,
  }) => {
    await rawRepo.createUser({ phone: IV_BANNER_NOWRAP_PHONE, role: "worker" });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      viewport: { width: 393, height: 852 },
    });
    try {
      const page = await context.newPage();
      await login(page, IV_BANNER_NOWRAP_PHONE, "/worker/jobs");
      await switchLang(page, "zh-CN", "/worker/jobs");
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      const banner = page.locator("#identity");
      await expect(banner).toBeVisible();
      const verifyNow = banner.getByRole("link", { name: "去核验" });
      await expect(verifyNow).toHaveCount(1);
      await expect(verifyNow).toHaveClass(/\bwhitespace-nowrap\b/);
      await expect(verifyNow).toHaveCSS("white-space", "nowrap");
      // 折行的行内元素会有多个行盒：只有一个就是在一行内。
      expect(
        await verifyNow.evaluate((element) => element.getClientRects().length),
      ).toBe(1);

      await page.goto("/worker/me");
      const entry = page.getByTestId("identity-entry");
      await expect(entry).toHaveCount(1);
      await expect(
        entry.getByRole("link", { name: "身份核验" }),
      ).toHaveAttribute("href", "/worker/identity");
      await expect(entry.getByTestId("identity-status")).toHaveText("未提交");
      const credentials = page.getByRole("link", { name: "我的 Credential" });
      await expect(credentials).toHaveCount(1);
      await expect(entry.getByRole("link", { name: "我的 Credential" })).toHaveCount(0);
      // 验收回退：界面上也要看得出分组——核验入口独立成行，顶边在「我的
      // 资质」底边之下，不和它同一行。
      const credBox = await credentials.boundingBox();
      const entryBox = await entry.boundingBox();
      expect(credBox).not.toBeNull();
      expect(entryBox).not.toBeNull();
      expect(entryBox!.y).toBeGreaterThanOrEqual(credBox!.y + credBox!.height);

      // #2949：点「我的 Credential」进 /worker/credentials，页面标题 <h1>
      // 是「我的 Credential」（顶栏与页头各一个），页面上没有旧译「资质」。
      await credentials.click();
      await expect(page).toHaveURL(/\/worker\/credentials$/);
      await expect(
        page.getByRole("heading", { level: 1, name: "我的 Credential" }).first(),
      ).toBeVisible();
      await expect(page).toHaveTitle("我的 Credential · Worko");
      await expect(page.locator("body")).not.toContainText("资质");
    } finally {
      await context.close();
    }
  });

  // #2592（身份核验 5b/14）：Operator 身份核验审核队列 /operator/identity。
  // 新 Worker 在 /worker/identity 提交一条核验；general Operator 点导航
  // 「Identity verification」进入队列，这条记录的证件照与自拍两张 <img> 都
  // 加载成功（naturalWidth > 0）；不填理由、只填空白点驳回都在理由字段上报
  // 错，记录仍在队列；填理由驳回后记录离开队列；Worker 的通知页有一条
  // 「未通过」的身份核验通知。finance Operator 能进入队列，Worker 打开页面与
  // .data 都是 403。Requester 403、脏权限列、跨站 POST、理由的恶意输入、
  // 通知失败不回滚与 loader 查库次数由 app/routes/operator.identity.test.ts
  // 与 app/core/identity-review.test.ts 覆盖。
  test("身份核验审核队列：Operator 并排看两张照片，空理由驳回报错，填理由驳回后离队、Worker 收到未通过通知（#2592）", async ({
    browser,
  }) => {
    // rawRepo：repo 建 Worker 会自动附一条 verified 记录（#2518）。
    const worker = await rawRepo.createUser({
      phone: IV_REVIEW_WORKER_PHONE,
      role: "worker",
    });
    await repo.createUser({
      phone: IV_REVIEW_GENERAL_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    await repo.createUser({
      phone: IV_REVIEW_FINANCE_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });

    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const operatorContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const financeContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      // Worker 走 UI 提交一条待审核的核验。
      const workerPage = await workerContext.newPage();
      await login(workerPage, IV_REVIEW_WORKER_PHONE, "/worker/identity");
      await expect(workerPage.getByTestId("identity-status")).toHaveText(
        "Not submitted",
      );
      await workerPage.getByLabel("Document type").selectOption("nz_driver_licence");
      await workerPage
        .getByLabel("ID expiry date")
        .fill(isoDateYearsAhead(3, "06-30"));
      // #2753：工作权利必选，驾照要另交证明。
      await workerPage.getByLabel("Citizen of New Zealand or Australia").check();
      await workerPage
        .locator('input[name="workRightsProof"]')
        .setInputFiles(PLACEHOLDER_PHOTO);
      await workerPage.locator('input[name="idPhoto"]').setInputFiles(PLACEHOLDER_PHOTO);
      await workerPage
        .locator('input[name="selfie"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "selfie.png" });
      await workerPage.getByRole("button", { name: "Submit for review" }).click();
      await expect(workerPage.getByTestId("identity-status")).toHaveText(
        "Under review",
      );

      // general Operator 从导航进入审核队列。
      const operatorPage = await operatorContext.newPage();
      await login(operatorPage, IV_REVIEW_GENERAL_OPERATOR_PHONE, "/operator/jobs");
      await operatorPage
        .getByRole("navigation", { name: "Operator main navigation" })
        .getByRole("link", { name: "Identity verification" })
        .click();
      await expect(operatorPage).toHaveURL(/\/operator\/identity$/);
      await expect(
        operatorPage.getByRole("heading", { level: 1, name: "Identity verification" }),
      ).toBeVisible();
      // 队列里可能还有别的用例留下的待审记录：按 Worker（没有显示名时显示
      // id）定位到这一条。
      const row = operatorPage
        .locator("main")
        .locator("div")
        .filter({ has: operatorPage.getByRole("button", { name: "Reject" }) })
        .filter({ hasText: worker.id })
        .last();
      await expect(row).toHaveCount(1);
      const idPhoto = row.getByRole("img", { name: "ID photo submitted by the Worker" });
      const selfie = row.getByRole("img", { name: "Selfie submitted by the Worker" });
      await expect(idPhoto).toHaveAttribute("src", /^\/photos\/[0-9a-f-]{36}$/);
      await expect(selfie).toHaveAttribute("src", /^\/photos\/[0-9a-f-]{36}$/);
      for (const image of [idPhoto, selfie]) {
        await expect
          .poll(() =>
            image.evaluate(
              (element: HTMLImageElement) => element.complete && element.naturalWidth,
            ),
          )
          .toBeGreaterThan(0);
      }

      // #2662（16a/16）：两张照片按 contain 完整显示、不裁切，外包原图
      // 链接（仍是原来的 /photos/:ref），点证件照在新标签页打开原图；
      // 「有效期至」按界面语言本地化，通过表单的日期控件仍是原始值。
      const expiryYear = calendarYearAhead(3);
      for (const [image, linkLabel] of [
        [idPhoto, "View full-size ID photo"],
        [selfie, "View full-size selfie"],
      ] as const) {
        await expect(image).toHaveClass(/\bobject-contain\b/);
        await expect(image).not.toHaveClass(/\bobject-cover\b/);
        await expect(image).toHaveCSS("object-fit", "contain");
        const link = image.locator("xpath=ancestor::a[1]");
        await expect(link).toHaveAttribute("href", (await image.getAttribute("src"))!);
        await expect(link).toHaveAttribute("target", "_blank");
        await expect(link).toHaveAttribute("rel", "noopener noreferrer");
        // 两个链接的读屏名各不相同（#2675 验收建议，#2664 改）。
        await expect(link).toHaveAttribute("aria-label", linkLabel);
      }
      const [originalTab] = await Promise.all([
        operatorContext.waitForEvent("page"),
        idPhoto.click(),
      ]);
      await originalTab.waitForLoadState();
      expect(new URL(originalTab.url()).pathname).toBe(
        await idPhoto.getAttribute("src"),
      );
      await originalTab.close();
      await expect(row.getByText(`30 Jun ${expiryYear}`, { exact: true })).toBeVisible();
      await expect(row.getByText(`${expiryYear}-06-30`, { exact: true })).toHaveCount(0);
      await expect(row.getByLabel("Expiry date", { exact: true })).toHaveValue(
        `${expiryYear}-06-30`,
      );
      // 还没审核：没有成功提示。
      await expect(operatorPage.getByRole("status")).toHaveCount(0);

      // 不填理由、只填空白点驳回：理由字段报错，记录仍在队列。
      const reason = row.getByLabel("Reason for rejection");
      const reject = row.getByRole("button", { name: "Reject" });
      await reject.click();
      await expect(row.getByText("Enter a reason for rejection.")).toBeVisible();
      await expect(reason).toHaveAttribute("aria-invalid", "true");
      await reason.fill("   ");
      // 第一次的错误文案还在页面上：等到这次 POST 的响应并断言 400，
      // 否则下面的 toBeVisible 不管第二次提交结果如何都会立刻通过。
      await expect(reject).toBeEnabled();
      const [whitespaceResponse] = await Promise.all([
        operatorPage.waitForResponse(
          (response) =>
            response.url().includes("/operator/identity") &&
            response.request().method() === "POST",
        ),
        reject.click(),
      ]);
      expect(whitespaceResponse.status()).toBe(400);
      await expect(reject).toBeEnabled();
      await expect(row.getByText("Enter a reason for rejection.")).toBeVisible();
      await expect(reason).toHaveAttribute("aria-invalid", "true");
      await expect(idPhoto).toBeVisible();
      // 有字段错误（actionData）时不显示成功提示。
      await expect(operatorPage.getByRole("status")).toHaveCount(0);

      // 填理由驳回：记录离开队列，回到 ?done=rejected 并显示「已驳回」提示
      //（#2662）；切到中文后同一地址显示中文提示，未知取值不显示。
      await reason.fill("The ID photo is blurry. Please retake it.");
      await reject.click();
      await expect(operatorPage).toHaveURL(/\/operator\/identity\?done=rejected$/);
      await expect(operatorPage.getByRole("status")).toHaveText(
        "Verification rejected.",
      );
      await expect(operatorPage.locator("main").getByText(worker.id)).toHaveCount(0);
      await expect(
        operatorPage.getByRole("heading", { level: 1, name: "Identity verification" }),
      ).toBeVisible();
      await switchLang(operatorPage, "zh-CN", "/operator/identity?done=rejected");
      await expect(operatorPage.getByRole("status")).toHaveText("已驳回核验。");
      await operatorPage.goto("/operator/identity?done=x");
      await expect(
        operatorPage.getByRole("heading", { level: 1, name: "身份核验" }),
      ).toBeVisible();
      await expect(operatorPage.getByRole("status")).toHaveCount(0);

      // Worker 收到一条「未通过」的身份核验通知。
      await workerPage.goto("/worker/notifications");
      await expect(
        workerPage.getByText(
          "Your identity verification was rejected. See the reason and submit again.",
        ),
      ).toHaveCount(1);

      // #2664（16b/16）：被驳回的 Worker 重新提交后，队列里这张卡片标
      // 「重新提交」并显示上次驳回理由（中英文）；另一张从没被驳回过的卡片
      // 两样都没有。Worker 自己的核验页不显示这两样。批量查库次数固定、
      // Store 契约由 app/routes/operator.identity.test.ts 与
      // app/core/identity-verification-contract.ts 覆盖。
      const otherWorker = await rawRepo.createUser({
        phone: IV_REVIEW_OTHER_WORKER_PHONE,
        role: "worker",
      });
      const photos = e2ePhotoStore();
      const otherSubmitted = await new PostgresIdentityVerificationStore(pool).submit({
        id: crypto.randomUUID(),
        workerId: otherWorker.id,
        documentType: "passport",
        expiresOn: `${expiryYear}-01-31`,
        idPhotoRef: await photos.put(PLACEHOLDER_JPEG_PHOTO.buffer, "image/jpeg"),
        selfieRef: await photos.put(PLACEHOLDER_JPEG_PHOTO.buffer, "image/jpeg"),
        submittedAt: new Date(),
      });
      expect(otherSubmitted.ok).toBe(true);
      await workerPage.goto("/worker/identity");
      await expect(workerPage.getByTestId("identity-status")).toHaveText("Rejected");
      await workerPage.getByLabel("Document type").selectOption("nz_driver_licence");
      await workerPage.getByLabel("ID expiry date").fill(`${expiryYear}-06-30`);
      // #2753：工作权利必选，驾照要另交证明。
      await workerPage.getByLabel("Citizen of New Zealand or Australia").check();
      await workerPage
        .locator('input[name="workRightsProof"]')
        .setInputFiles(PLACEHOLDER_PHOTO);
      await workerPage.locator('input[name="idPhoto"]').setInputFiles(PLACEHOLDER_PHOTO);
      await workerPage
        .locator('input[name="selfie"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "selfie.png" });
      await workerPage.getByRole("button", { name: "Submit for review" }).click();
      await expect(workerPage.getByTestId("identity-status")).toHaveText(
        "Under review",
      );
      await expect(workerPage.getByText("Resubmitted")).toHaveCount(0);
      await expect(workerPage.getByText("Last rejection reason")).toHaveCount(0);

      // operatorPage 此时是中文界面。
      await operatorPage.goto("/operator/identity");
      const queueRow = (workerId: string) =>
        operatorPage
          .locator("main")
          .locator("div")
          .filter({ has: operatorPage.getByRole("button", { name: "驳回" }) })
          .filter({ hasText: workerId })
          .last();
      const resubmittedRow = queueRow(worker.id);
      const otherRow = queueRow(otherWorker.id);
      await expect(resubmittedRow).toHaveCount(1);
      await expect(otherRow).toHaveCount(1);
      await expect(resubmittedRow.getByText("重新提交", { exact: true })).toBeVisible();
      await expect(resubmittedRow.getByText("上次驳回理由", { exact: true })).toBeVisible();
      await expect(
        resubmittedRow.getByText("The ID photo is blurry. Please retake it.", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(otherRow.getByText("重新提交", { exact: true })).toHaveCount(0);
      await expect(otherRow.getByText("上次驳回理由", { exact: true })).toHaveCount(0);
      await switchLang(operatorPage, "en", "/operator/identity");
      await expect(
        operatorPage.getByRole("heading", { level: 1, name: "Identity verification" }),
      ).toBeVisible();
      const resubmittedRowEn = row;
      await expect(resubmittedRowEn).toHaveCount(1);
      await expect(
        resubmittedRowEn.getByText("Resubmitted", { exact: true }),
      ).toBeVisible();
      await expect(
        resubmittedRowEn.getByText("Last rejection reason", { exact: true }),
      ).toBeVisible();
      await expect(
        resubmittedRowEn.getByText("The ID photo is blurry. Please retake it.", {
          exact: true,
        }),
      ).toBeVisible();
      const otherRowEn = operatorPage
        .locator("main")
        .locator("div")
        .filter({ has: operatorPage.getByRole("button", { name: "Reject" }) })
        .filter({ hasText: otherWorker.id })
        .last();
      await expect(otherRowEn).toHaveCount(1);
      await expect(otherRowEn.getByText("Resubmitted", { exact: true })).toHaveCount(0);
      await expect(
        otherRowEn.getByText("Last rejection reason", { exact: true }),
      ).toHaveCount(0);

      // Worker 打开审核队列与 .data 都是 403。
      const forbidden = await workerPage.goto("/operator/identity");
      expect(forbidden?.status()).toBe(403);
      const forbiddenData = await workerPage.request.get("/operator/identity.data");
      expect(forbiddenData.status()).toBe(403);

      // finance Operator 也能进入审核队列。
      const financePage = await financeContext.newPage();
      await login(financePage, IV_REVIEW_FINANCE_OPERATOR_PHONE, "/operator/identity");
      await expect(
        financePage.getByRole("heading", { level: 1, name: "Identity verification" }),
      ).toBeVisible();
    } finally {
      await workerContext.close();
      await operatorContext.close();
      await financeContext.close();
    }
  });

  // #2593（身份核验 5c/14）：Operator 在 /operator/identity 审核通过。新
  // Worker 在 /worker/identity 提交一条核验（此时抢单页有未核验横幅）；
  // general Operator 看到通过表单的有效期默认是 Worker 填的值；清空有效期、
  // 姓名、证件号点通过，三个字段各自报错（400），记录仍在队列；改填另一个
  // 未来有效期、法定姓名、证件号码后通过，记录离开队列。查库：两列是密文、
  // 不含明文，用当前密钥（按字段域、workerId 作 AAD）解得回原文，有效期是
  // Operator 改过的值。Worker 通知页有一条「已通过」的身份核验通知，抢单页
  // 不再有未核验横幅。有效期非法格式 / 今天 / 过期、姓名与证件号的恶意输入、
  // 通知失败不回滚、日志不含明文由 app/core/identity-review.test.ts 与
  // app/routes/operator.identity.test.ts 覆盖。
  test("身份核验审核通过：有效期默认 Worker 填的值，空字段各自报错，通过后离队、两列加密入库、Worker 收到已通过通知且横幅消失（#2593）", async ({
    browser,
  }) => {
    // rawRepo：repo 建 Worker 会自动附一条 verified 记录（#2518）。
    const worker = await rawRepo.createUser({
      phone: IV_APPROVE_WORKER_PHONE,
      role: "worker",
    });
    await repo.createUser({
      phone: IV_APPROVE_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    const submittedExpiry = isoDateYearsAhead(3, "06-30");
    const correctedExpiry = isoDateYearsAhead(4, "03-15");
    const legalName = "Aroha Approve E2E";
    const idNumber = "ZX2593E2E";

    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const operatorContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      // #2649：Worker 还没提交核验时，Operator Worker 详情页的身份核验区块
      // 显示「Not submitted」、没有字段与照片，Ban 历史表照常渲染。
      const operatorPage = await operatorContext.newPage();
      await login(operatorPage, IV_APPROVE_OPERATOR_PHONE, `/operator/workers/${worker.id}`);
      const identitySection = operatorPage
        .getByRole("heading", { level: 2, name: "Identity verification" })
        .locator("../..");
      await expect(
        operatorPage.getByTestId("operator-worker-identity-status"),
      ).toHaveText("Not submitted");
      await expect(identitySection.locator("dl")).toHaveCount(0);
      await expect(identitySection.locator("img")).toHaveCount(0);
      await expect(operatorPage.getByText("No ban history.")).toBeVisible();

      // Worker 走 UI 提交一条待审核的核验；抢单页有未核验横幅。
      const workerPage = await workerContext.newPage();
      await login(workerPage, IV_APPROVE_WORKER_PHONE, "/worker/identity");
      await workerPage.getByLabel("Document type").selectOption("nz_driver_licence");
      await workerPage.getByLabel("ID expiry date").fill(submittedExpiry);
      // #2753：工作权利必选，驾照要另交证明。
      await workerPage.getByLabel("Citizen of New Zealand or Australia").check();
      await workerPage
        .locator('input[name="workRightsProof"]')
        .setInputFiles(PLACEHOLDER_PHOTO);
      await workerPage.locator('input[name="idPhoto"]').setInputFiles(PLACEHOLDER_PHOTO);
      await workerPage
        .locator('input[name="selfie"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "selfie.png" });
      await workerPage.getByRole("button", { name: "Submit for review" }).click();
      await expect(workerPage.getByTestId("identity-status")).toHaveText(
        "Under review",
      );
      await workerPage.goto("/worker/jobs");
      await expect(workerPage.locator("#identity")).toBeVisible();

      await operatorPage.goto("/operator/identity");
      // 队列里可能还有别的用例留下的待审记录：按 Worker（没有显示名时显示
      // id）定位到这一条。
      const row = operatorPage
        .locator("main")
        .locator("div")
        .filter({ has: operatorPage.getByRole("button", { name: "Approve" }) })
        .filter({ hasText: worker.id })
        .last();
      await expect(row).toHaveCount(1);
      const expiry = row.getByLabel("Expiry date", { exact: true });
      const name = row.getByLabel("Legal name on ID");
      const number = row.getByLabel("ID number");
      const approve = row.getByRole("button", { name: "Approve" });
      await expect(expiry).toHaveValue(submittedExpiry);
      // #2754：通过必须确认工作权利类型（种子记录没提交类型），选公民。
      await row
        .getByLabel("Work rights type", { exact: true })
        .selectOption("citizen");

      // 清空三项点通过：三个字段各自报错，记录仍在队列。
      await expiry.fill("");
      await name.fill("");
      await number.fill("");
      const [emptyResponse] = await Promise.all([
        operatorPage.waitForResponse(
          (response) =>
            response.url().includes("/operator/identity") &&
            response.request().method() === "POST",
        ),
        approve.click(),
      ]);
      expect(emptyResponse.status()).toBe(400);
      await expect(operatorPage.getByRole("status")).toHaveCount(0);
      await expect(row.getByText("Enter a valid expiry date.")).toBeVisible();
      await expect(row.getByText("Enter the legal name on the ID.")).toBeVisible();
      await expect(row.getByText("Enter the ID number.")).toBeVisible();
      for (const input of [expiry, name, number]) {
        await expect(input).toHaveAttribute("aria-invalid", "true");
      }
      await expect(operatorPage.locator("main").getByText(worker.id)).toHaveCount(1);

      // 改填另一个未来有效期、法定姓名、证件号码后通过：记录离开队列。
      await expiry.fill(correctedExpiry);
      await name.fill(legalName);
      await number.fill(idNumber);
      await approve.click();
      // #2662：回到 ?done=approved，顶部显示「已通过」提示。
      await expect(operatorPage).toHaveURL(/\/operator\/identity\?done=approved$/);
      await expect(operatorPage.getByRole("status")).toHaveText(
        "Verification approved.",
      );
      await expect(operatorPage.locator("main").getByText(worker.id)).toHaveCount(0);
      await expect(
        operatorPage.getByRole("heading", { level: 1, name: "Identity verification" }),
      ).toBeVisible();

      // 查库：两列是密文、不含明文，解得回原文；有效期是 Operator 改过的值。
      const stored = await pool.query<{
        status: string;
        expires_on: string;
        legal_name_enc: string;
        id_number_enc: string;
      }>(
        `SELECT status, to_char(expires_on, 'YYYY-MM-DD') AS expires_on,
                legal_name_enc, id_number_enc
           FROM worker_identity_verifications
          WHERE worker_id = $1`,
        [worker.id],
      );
      expect(stored.rows).toHaveLength(1);
      const record = stored.rows[0]!;
      expect(record.status).toBe("verified");
      expect(record.expires_on).toBe(correctedExpiry);
      expect(record.legal_name_enc).not.toContain(legalName);
      expect(record.id_number_enc).not.toContain(idNumber);
      expect(decryptSensitiveText("legalName", worker.id, record.legal_name_enc)).toBe(
        legalName,
      );
      expect(decryptSensitiveText("idNumber", worker.id, record.id_number_enc)).toBe(
        idNumber,
      );

      // #2649 / #2683：Operator Worker 详情页的身份核验区块显示「Verified」、
      // 证件类型、Operator 改过的有效期与最近一次审核时间，证件照与自拍都走
      // /photos/<ref>；法定姓名与证件号码不在本页显示（2026-12-23 拍板，
      // ADR 0021），页面与 .data 都不含明文、密文键与密文串。驳回理由、
      // 证件照已删、查库次数与其他页面不含明文由
      // app/routes/operator.workers.$id.test.ts 覆盖。
      await operatorPage.goto(`/operator/workers/${worker.id}`);
      await expect(
        operatorPage.getByTestId("operator-worker-identity-status"),
      ).toHaveText("Verified");
      await expect(identitySection.getByText("NZ driver licence")).toBeVisible();
      await expect(
        identitySection.getByText(formatDayKey(correctedExpiry, "en")),
      ).toBeVisible();
      await expect(
        operatorPage.getByTestId("operator-worker-identity-reviewed-at"),
      ).not.toHaveText("Not reviewed yet");
      await expect(
        operatorPage.getByTestId("operator-worker-identity-reject-reason"),
      ).toHaveCount(0);
      await expect(identitySection).not.toContainText(legalName);
      await expect(identitySection).not.toContainText(idNumber);
      const idPhoto = identitySection.getByRole("img", {
        name: "ID photo submitted by the Worker",
      });
      const selfie = identitySection.getByRole("img", {
        name: "Selfie submitted by the Worker",
      });
      await expect(idPhoto).toHaveAttribute("src", /^\/photos\/[0-9a-f-]{36}$/);
      await expect(selfie).toHaveAttribute("src", /^\/photos\/[0-9a-f-]{36}$/);
      await expect(operatorPage.getByText("No ban history.")).toBeVisible();
      const detailData = await operatorPage.request.get(
        `/operator/workers/${worker.id}.data`,
      );
      expect(detailData.status()).toBe(200);
      const detailBody = await detailData.text();
      expect(detailBody).not.toContain("Enc");
      expect(detailBody).not.toContain(legalName);
      expect(detailBody).not.toContain(idNumber);
      expect(detailBody).not.toContain(record.legal_name_enc);
      expect(detailBody).not.toContain(record.id_number_enc);

      // Worker 收到一条「已通过」的身份核验通知；抢单页不再有未核验横幅。
      await workerPage.goto("/worker/notifications");
      await expect(
        workerPage.getByText("Your identity verification has been approved."),
      ).toHaveCount(1);
      await workerPage.goto("/worker/jobs");
      await expect(
        workerPage.getByRole("heading", { level: 1, name: "Jobs" }),
      ).toBeVisible();
      await expect(workerPage.locator("#identity")).toHaveCount(0);
    } finally {
      await workerContext.close();
      await operatorContext.close();
    }
  });

  // #2754（工作权利核验 4/10）：Worker 走 UI 交一条开放工签（护照、另一
  // 国家、带证明）的核验；general Operator 在 /operator/identity 看到工作
  // 权利类型、签发国和证明图，与证件照、自拍并排；通过表单的类型预填开放
  // 工签，不填签证到期日点通过：到期日报错（400），记录仍在队列；补填到期
  // 日后通过：离开队列，页面与 .data 都不出现签证号明文和密文；查库签证号
  // 是密文、用 "visaNumber" 字段域解得回原文。恶意输入、到期日边界与权限
  // 门禁由 app/core/identity-review.test.ts、app/routes/operator.identity.test.ts
  // 覆盖。
  test("工作权利审核：显示类型与证明，开放工签缺签证到期日报错，补填后通过、签证号加密且不回显（#2754）", async ({
    browser,
  }) => {
    const worker = await rawRepo.createUser({
      phone: IV_WR_REVIEW_WORKER_PHONE,
      role: "worker",
    });
    await repo.createUser({
      phone: IV_WR_REVIEW_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    const idExpiry = isoDateYearsAhead(3, "06-30");
    const visaExpiry = isoDateYearsAhead(2, "05-31");
    const visaNumber = "VZ2754E2E";

    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const operatorContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const workerPage = await workerContext.newPage();
      await login(workerPage, IV_WR_REVIEW_WORKER_PHONE, "/worker/identity");
      await workerPage.getByLabel("Document type").selectOption("passport");
      await workerPage.getByLabel("ID expiry date").fill(idExpiry);
      await workerPage.getByLabel("Open work visa that allows self-employment").check();
      await workerPage.getByLabel("Passport issuing country").selectOption("other");
      await workerPage
        .locator('input[name="workRightsProof"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "evisa.png" });
      await workerPage.locator('input[name="idPhoto"]').setInputFiles(PLACEHOLDER_PHOTO);
      await workerPage
        .locator('input[name="selfie"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "selfie.png" });
      await workerPage.getByRole("button", { name: "Submit for review" }).click();
      await expect(workerPage.getByTestId("identity-status")).toHaveText(
        "Under review",
      );

      const operatorPage = await operatorContext.newPage();
      await login(operatorPage, IV_WR_REVIEW_OPERATOR_PHONE, "/operator/identity");
      const row = operatorPage
        .locator("main")
        .locator("div")
        .filter({ has: operatorPage.getByRole("button", { name: "Approve" }) })
        .filter({ hasText: worker.id })
        .last();
      await expect(row).toHaveCount(1);

      // 工作权利类型、签发国、证明图（与证件照、自拍同一行并排）。
      await expect(
        row.getByText("Open work visa that allows self-employment").first(),
      ).toBeVisible();
      await expect(row.getByText("Another country")).toBeVisible();
      const photos = [
        row.getByRole("img", { name: "ID photo submitted by the Worker" }),
        row.getByRole("img", { name: "Selfie submitted by the Worker" }),
        row.getByRole("img", { name: "Work rights proof submitted by the Worker" }),
      ];
      for (const photo of photos) {
        await expect(photo).toBeVisible();
        await expect(photo).toHaveAttribute("src", /^\/photos\/[0-9a-f-]{36}$/);
        await expect
          .poll(() => photo.evaluate((img: HTMLImageElement) => img.naturalWidth))
          .toBeGreaterThan(0);
      }
      const tops = await Promise.all(
        photos.map(async (photo) => Math.round((await photo.boundingBox())!.y)),
      );
      expect(new Set(tops).size).toBe(1);

      const type = row.getByLabel("Work rights type", { exact: true });
      const visaExpiryInput = row.getByLabel("Visa expiry date");
      const visaNumberInput = row.getByLabel("Visa number");
      const approve = row.getByRole("button", { name: "Approve" });
      await expect(type).toHaveValue("open_work_visa");

      // #2833：签证号输入框的说明（aria-describedby 指向的 help 段）写明
      // 格式，中英文各看一次；切回英文后继续走下面的审核。
      await expect(visaNumberInput).toHaveAccessibleDescription(
        /1–32 letters or digits, no spaces or hyphens/,
      );
      await switchLang(operatorPage, "zh-CN", "/operator/identity");
      const zhRow = operatorPage
        .locator("main")
        .locator("div")
        .filter({ has: operatorPage.getByRole("button", { name: "通过" }) })
        .filter({ hasText: worker.id })
        .last();
      await expect(zhRow.getByLabel("签证号码")).toHaveAccessibleDescription(
        /1–32 位字母或数字，不含空格和连字符/,
      );
      await switchLang(operatorPage, "en", "/operator/identity");
      await expect(type).toHaveValue("open_work_visa");
      await row.getByLabel("Legal name on ID").fill("Aroha Visa E2E");
      await row.getByLabel("ID number").fill("LA2754E2E");
      await visaNumberInput.fill(visaNumber);

      // 不填签证到期日点通过：到期日报错，记录仍在队列。
      const [missingResponse] = await Promise.all([
        operatorPage.waitForResponse(
          (response) =>
            response.url().includes("/operator/identity") &&
            response.request().method() === "POST",
        ),
        approve.click(),
      ]);
      expect(missingResponse.status()).toBe(400);
      expect(await missingResponse.text()).not.toContain(visaNumber);
      await expect(
        row.getByText("Enter a valid visa expiry date, today or later."),
      ).toBeVisible();
      await expect(visaExpiryInput).toHaveAttribute("aria-invalid", "true");
      await expect(operatorPage.locator("main").getByText(worker.id)).toHaveCount(1);

      // 补填到期日后通过：离开队列，页面与 .data 都不出现签证号。
      await visaExpiryInput.fill(visaExpiry);
      await approve.click();
      await expect(operatorPage).toHaveURL(/\/operator\/identity\?done=approved$/);
      await expect(operatorPage.getByRole("status")).toHaveText(
        "Verification approved.",
      );
      await expect(operatorPage.locator("main").getByText(worker.id)).toHaveCount(0);

      const stored = await pool.query<{
        status: string;
        work_rights_type: string;
        visa_expires_on: string;
        visa_number_enc: string;
      }>(
        `SELECT status, work_rights_type,
                to_char(visa_expires_on, 'YYYY-MM-DD') AS visa_expires_on,
                visa_number_enc
           FROM worker_identity_verifications
          WHERE worker_id = $1`,
        [worker.id],
      );
      expect(stored.rows).toHaveLength(1);
      const record = stored.rows[0]!;
      expect(record.status).toBe("verified");
      expect(record.work_rights_type).toBe("open_work_visa");
      expect(record.visa_expires_on).toBe(visaExpiry);
      expect(record.visa_number_enc).not.toContain(visaNumber);
      expect(decryptSensitiveText("visaNumber", worker.id, record.visa_number_enc)).toBe(
        visaNumber,
      );

      for (const path of ["/operator/identity", `/operator/workers/${worker.id}`]) {
        await operatorPage.goto(path);
        const html = await operatorPage.content();
        expect(html).not.toContain(visaNumber);
        expect(html).not.toContain(record.visa_number_enc);
        const dataResponse = await operatorPage.request.get(`${path}.data`);
        expect(dataResponse.status()).toBe(200);
        const body = await dataResponse.text();
        expect(body).not.toContain(visaNumber);
        expect(body).not.toContain(record.visa_number_enc);
        expect(body).not.toContain("visaNumberEnc");
      }
    } finally {
      await workerContext.close();
      await operatorContext.close();
    }
  });

  // #2644（身份核验 14a/14）：同一 Worker 在两个标签页打开 /worker/identity
  //（390 档手机视口）。文件框加了上下等量内边距、高度仍是 44px，与同页的
  // 日期框一致，文字垂直居中；A 页提交成功翻到「已核验 · 重新提交待审核」，
  // 还停在旧状态（已通过 + 表单）的 B 页再提交收到 alreadyPending（400），
  // 页面重跑 loader：状态翻成同一文字、表单消失，库里仍只有 A 页那条新记录
  //（证件类型是 A 页选的驾照）。字段校验失败的 400 不强制重读由
  // app/routes/worker.identity.test.tsx 的 shouldRevalidate 用例覆盖，
  // 文件框的类由 app/ui/field.test.tsx 覆盖。
  test("身份核验两个标签页：文件框文字垂直居中，B 页收到 alreadyPending 后重读显示待审核、表单消失（#2644）", async ({
    browser,
  }) => {
    // repo：现建 Worker 自动附一条 verified 记录（#2518），页面显示「再次提交」表单。
    const worker = await repo.createUser({
      phone: IV_TWO_TABS_WORKER_PHONE,
      role: "worker",
    });
    const expiresOn = isoDateYearsAhead(3, "06-30");
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      viewport: { width: 393, height: 852 },
    });
    try {
      const pageA = await context.newPage();
      await login(pageA, IV_TWO_TABS_WORKER_PHONE, "/worker/identity");
      await expect(pageA.getByTestId("identity-status")).toHaveText("Verified");

      // 文件框：上下内边距相等且非 0，高度与同页日期框一样是 44px。
      const fileBox = pageA.locator('input[name="idPhoto"]');
      await expect(fileBox).toBeVisible();
      const metrics = await fileBox.evaluate((input) => {
        const style = getComputedStyle(input);
        const date = document.querySelector('input[name="expiresOn"]');
        return {
          paddingTop: style.paddingTop,
          paddingBottom: style.paddingBottom,
          height: input.getBoundingClientRect().height,
          dateHeight: date?.getBoundingClientRect().height,
        };
      });
      expect(metrics.paddingTop).toBe(metrics.paddingBottom);
      expect(metrics.paddingTop).not.toBe("0px");
      expect(metrics.height).toBe(44);
      expect(metrics.dateHeight).toBe(44);

      // 第二个标签页（同一会话）打开时也是旧状态：已通过 + 表单。
      const pageB = await context.newPage();
      await pageB.goto("/worker/identity");
      await expect(pageB.getByTestId("identity-status")).toHaveText("Verified");
      const formB = pageB.locator('form[enctype="multipart/form-data"]');
      await expect(formB).toBeVisible();

      // A 页提交成功：翻到「已核验 · 重新提交待审核」，表单消失。
      await pageA.getByLabel("Document type").selectOption("nz_driver_licence");
      await pageA.getByLabel("ID expiry date").fill(expiresOn);
      // #2753：工作权利必选，驾照要另交证明。
      await pageA.getByLabel("Citizen of New Zealand or Australia").check();
      await pageA.locator('input[name="workRightsProof"]').setInputFiles(PLACEHOLDER_PHOTO);
      await pageA.locator('input[name="idPhoto"]').setInputFiles(PLACEHOLDER_PHOTO);
      await pageA
        .locator('input[name="selfie"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "selfie.png" });
      await pageA.getByRole("button", { name: "Submit for review" }).click();
      await expect(pageA.getByTestId("identity-status")).toHaveText(
        "Verified · new submission under review",
      );
      await expect(
        pageA.locator('form[enctype="multipart/form-data"]'),
      ).toHaveCount(0);

      // B 页还停在旧状态，再提交：收到 alreadyPending（400），重读后状态翻过来、
      // 表单连同提示一起消失。
      await expect(pageB.getByTestId("identity-status")).toHaveText("Verified");
      await pageB.getByLabel("Document type").selectOption("passport");
      // #2753：工作权利必选，护照另选签发国；NZ 护照加公民免交证明。
      // 不选的话原生 required 会拦下提交，waitForResponse 会超时。
      await pageB.getByLabel("Passport issuing country").selectOption("nz");
      await pageB.getByLabel("Citizen of New Zealand or Australia").check();
      await pageB.getByLabel("ID expiry date").fill(expiresOn);
      await pageB.locator('input[name="idPhoto"]').setInputFiles(PLACEHOLDER_PHOTO);
      await pageB
        .locator('input[name="selfie"]')
        .setInputFiles({ ...PLACEHOLDER_PHOTO, name: "selfie.png" });
      const [rejected] = await Promise.all([
        pageB.waitForResponse(
          (response) =>
            response.url().includes("/worker/identity") &&
            response.request().method() === "POST",
        ),
        pageB.getByRole("button", { name: "Submit for review" }).click(),
      ]);
      expect(rejected.status()).toBe(400);
      await expect(pageB.getByTestId("identity-status")).toHaveText(
        "Verified · new submission under review",
      );
      await expect(formB).toHaveCount(0);
      await expect(pageB.getByText("NZ driver licence")).toBeVisible();

      // 库里只有 A 页那条待审记录（B 页的护照没落库）。
      const pending = await pool.query<{ document_type: string }>(
        `SELECT document_type FROM worker_identity_verifications
          WHERE worker_id = $1 AND status = 'pending'`,
        [worker.id],
      );
      expect(pending.rows.map((row) => row.document_type)).toEqual([
        "nz_driver_licence",
      ]);
    } finally {
      await context.close();
    }
  });

  // #2811（UAT4 X15，票面 Browser check）：Worker 收入页按单列表的行金额
  // 是这一单进账，金额下方列出非 0 分项，分项之和等于行金额。现建专用
  // Worker（不共用 worker-1，不改前面用例的行数与合计）做两张单：一张
  // Job 价格 + 已批准 Variation NZ$20.00 后验收，一张窗口内带定位签到、
  // Variation 被拒后免责退出、拿到 Call-out Fee。两行都是待打款，各行
  // 金额之和等于「Ready for payout」卡（没有 Recovery 扣回）。iPhone 15、
  // Pixel 8 两种视口各截一张整页图看分项排版。放在主链路末尾：这位
  // Worker 的应付不进前面任何 Payout / 名单用例。
  test("Worker 收入页按单分项：Variation 与 Call-out Fee 各成一行，待打款各行之和等于 Ready for payout（#2811）", async ({
    browser,
  }, testInfo) => {
    const worker = await repo.createUser({
      phone: "+64210028110",
      role: "worker",
    });
    // 1. Job + Variation NZ$20.00，批准后交凭证、验收。
    const variationJob = await publishE2eJob(
      "requester-1",
      "E2E earnings variation job",
    );
    const variationAssignment = await grabAndCheckIn(worker.id, variationJob.id);
    await proposeVariation(worker.id, variationAssignment.id, {
      amount: 2000,
      note: "Extra hedge section",
    });
    await approveVariationE2e("requester-1", variationAssignment.id);
    await submitEvidence(worker.id, variationAssignment.id);
    await acceptAssignment("requester-1", variationAssignment.id);

    // 2. 窗口内带定位签到 → Variation 被拒 → 免责退出，拿 Call-out Fee
    //   （写法同 #1065 的免责退出用例；金额取账本里那笔，不写死 Category
    //    的 Call-out Fee——前面的用例改过 Category 配置）。
    const callOutJob = await publishE2eJobWithOpenWindow(
      "requester-1",
      "E2E earnings call-out job",
    );
    const callOutAssignment = await grab(worker.id, callOutJob.id);
    await expect
      .poll(() => Date.now())
      .toBeGreaterThan(callOutJob.timeWindow.start.getTime());
    await checkIn(worker.id, callOutAssignment.id, {
      lat: -36.9151,
      lng: 174.8549,
      accuracyM: 25,
      capturedAt: new Date(),
    });
    await proposeVariation(worker.id, callOutAssignment.id, {
      amount: 2500,
      note: "Extra stairs",
    });
    await rejectVariation("requester-1", callOutAssignment.id);
    await withdrawAfterRejectedVariation(worker.id, callOutAssignment.id);
    const callOutEntries = (await repo.listLedgerEntries()).filter(
      (entry) =>
        entry.jobId === callOutJob.id &&
        entry.to === `PAYABLE:${worker.id}` &&
        entry.memo === "Call-out Fee",
    );
    expect(callOutEntries).toHaveLength(1);
    const callOutFee = callOutEntries[0]!.amount;
    expect(callOutFee).toBeGreaterThan(0);

    // 3. 没有 Call-out Fee 的 withdrawn 单不出行：Grab 后不签到就被取消。
    const noFeeJob = await publishE2eJob(
      "requester-1",
      "E2E earnings withdrawn no fee job",
    );
    await grab(worker.id, noFeeJob.id);
    await cancelE2eJob("requester-1", noFeeJob.id);

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      viewport: { width: 393, height: 852 },
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210028110", "/worker/earnings");
      const fundsSection = page.locator("section", {
        has: page.getByRole("heading", { name: "Funds by assignment" }),
      });
      await expect(fundsSection.locator("tbody tr")).toHaveCount(2);
      await expect(
        fundsSection.getByRole("columnheader", { name: "Amount to you" }),
      ).toBeVisible();

      const price = variationJob.price;
      const variationRow = fundsSection
        .getByRole("row")
        .filter({ hasText: "E2E earnings variation job" });
      const variationAmount = variationRow.getByRole("cell").nth(1);
      await expect(variationAmount).toContainText(formatNzd(price + 2000, "en"));
      await expect(variationAmount).toContainText(
        `Job price ${formatNzd(price, "en")}`,
      );
      await expect(variationAmount).toContainText("Variation NZ$20.00");
      await expect(variationAmount).not.toContainText("Call-out Fee");
      await expect(variationAmount).not.toContainText("Other adjustments");
      await expect(
        variationRow.getByText("Ready for payout", { exact: true }),
      ).toBeVisible();

      const callOutRow = fundsSection
        .getByRole("row")
        .filter({ hasText: "E2E earnings call-out job" });
      const callOutAmount = callOutRow.getByRole("cell").nth(1);
      await expect(callOutAmount).toContainText(
        `Call-out Fee ${formatNzd(callOutFee, "en")}`,
      );
      await expect(callOutAmount).not.toContainText("Job price");
      await expect(callOutAmount).not.toContainText("Variation");
      await expect(
        callOutRow.getByText("Ready for payout", { exact: true }),
      ).toBeVisible();

      // 没有 Call-out Fee 的 withdrawn 单不在列表里。
      await expect(
        fundsSection.getByText("E2E earnings withdrawn no fee job"),
      ).toHaveCount(0);

      // 待打款各行之和 = Ready for payout 卡。
      const cards = page.locator("div.grid > div");
      await expect(cards.nth(1)).toContainText("Ready for payout");
      await expect(cards.nth(1)).toContainText(
        formatNzd(price + 2000 + callOutFee, "en"),
      );


      // 两机型截图：每台机型新开带 deviceScaleFactor 的 context（沿用登录
      // 态），断言出图 = 视口 × DPR，页面没有横向溢出（金额不被截）。
      const storageState = await context.storageState();
      for (const device of [
        { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
        { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
      ] as const) {
        const shotContext = await browser.newContext({
          baseURL: process.env.E2E_BASE_URL,
          viewport: device.viewport,
          deviceScaleFactor: device.dpr,
          storageState,
        });
        try {
          const shotPage = await shotContext.newPage();
          await shotPage.goto("/worker/earnings");
          const shotRow = shotPage
            .getByRole("row")
            .filter({ hasText: "E2E earnings variation job" });
          await expect(shotRow).toContainText("Variation NZ$20.00");
          expect(
            await shotPage.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(device.viewport.width);
          await takeShot(
            testInfo,
            `earnings-2811-${device.key}-en.png`,
            shotPage,
            shotRow,
            [],
            { viewport: device.viewport, dpr: device.dpr },
          );
        } finally {
          await shotContext.close();
        }
      }
    } finally {
      await context.close();
    }
  });

  // #3038（票面 Browser check 的沉淀）：发单方详情页质保区块显示 Guarantee
  // 赔付金额与退款状态。造数：另建 Worker（不动 worker-1 的收入与 Payout
  // 断言），两张单各走真实命令层到已验收，Claim 直插 guaranteed（运营
  // Guarantee 裁决的页面流程由 #2106 等用例覆盖）。赔付照真实记账记一对
  // 账：GUARANTEE → REQUESTER（新格式 memo）与 RECOVERY:<w> → GUARANTEE，
  // GUARANTEE 净额恒为 0（#334 用例同款，免得带红后面的对账断言）。网关
  // 退款直写库（写法同 #2371）：一张 succeeded、一张 pending；succeeded
  // 那张再落一条 jobRefunded 站内通知（派发器发通知已由 refund-dispatch
  // 单测覆盖）。requester-1 从导航「My jobs」点进 succeeded 那张：显示
  // 「Refunded NZ$10.00 under the Guarantee」和「Refunded to original
  // payment method」；pending 那张显示「Refund processing」、不出现已退
  // 回；zh-CN 两行都是中文；点开通知落到 succeeded 那张的详情页（点开即
  // 已读，未读数不漏给后面的用例）。
  test("requester-1 从 My jobs 进详情页：guaranteed 的 Claim 显示 Guarantee 赔付金额与退款状态（已退回 / 处理中，en / zh-CN），jobRefunded 通知落到详情页（#3038）", async () => {
    const claimWorker = await repo.createUser({
      phone: "+64210030380",
      role: "worker",
    });
    const payout = assertCents(1000);
    const seedGuaranteed = async (
      title: string,
      claimId: string,
      refundStatus: "succeeded" | "pending",
    ): Promise<string> => {
      const job = await publishE2eJob("requester-1", title);
      const assignment = await grabAndCheckIn(claimWorker.id, job.id);
      await submitEvidence(claimWorker.id, assignment.id);
      await acceptAssignment("requester-1", assignment.id);
      await pool.query(
        `insert into warranty_claims
           (id, assignment_id, job_id, requester_id, worker_id, description,
            status, raised_at)
         values
           ($1, $2, $3, 'requester-1', $4,
            '{"text":"Tap still leaks","lang":"en"}'::jsonb, 'guaranteed', now())`,
        [claimId, assignment.id, job.id, claimWorker.id],
      );
      const now = new Date();
      const entry = await repo.appendLedgerEntry({
        at: now,
        from: "GUARANTEE",
        to: "REQUESTER:requester-1",
        amount: payout,
        jobId: job.id,
        memo: `${GUARANTEE_PAYOUT_MEMO_PREFIX}${claimId}`,
      });
      await repo.appendLedgerEntry({
        at: now,
        from: `RECOVERY:${claimWorker.id}`,
        to: "GUARANTEE",
        amount: payout,
        jobId: job.id,
        memo: `Recovery for warranty claim ${claimId}`,
      });
      const reference = `re_e2e3038_${refundStatus}_${Date.now()}`;
      await repo.recordGatewayRefund({
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: "pi_e2e3038",
        amount: payout,
        reference,
        createdAt: now,
      });
      await repo.recordGatewayRefundEvent({
        refundId: reference,
        paymentIntentId: "pi_e2e3038",
        amount: payout,
        origin: "platform",
        status: refundStatus,
        at: now,
      });
      return job.id;
    };
    const refundedTitle = "E2E guarantee refunded job";
    const refundedJobId = await seedGuaranteed(
      refundedTitle,
      "e2e-wc-3038-refunded",
      "succeeded",
    );
    const pendingTitle = "E2E guarantee pending job";
    const pendingJobId = await seedGuaranteed(
      pendingTitle,
      "e2e-wc-3038-pending",
      "pending",
    );
    await new PostgresNotifier(pool).publish("requester-1", {
      kind: "jobRefunded",
      jobId: refundedJobId,
    });

    const page = requesterPage!;
    await page.goto("/requester/jobs");
    if (page.url().includes("/login")) {
      await login(page, REQUESTER_PHONE, "/requester/jobs");
    }
    const warrantyCardOf = (name: string) =>
      page
        .getByRole("heading", { level: 2, name, exact: true })
        .locator("..");
    const amountText = "Refunded NZ$10.00 under the Guarantee";
    // REC-012（#2975 方案 A）：pending 的标题是处理中文案，不写 Refunded。
    const processingAmountText = "Guarantee refund of NZ$10.00 processing";
    const refundedText = "Refunded to original payment method";
    const processingText = "Refund processing";

    // 1. 导航「My jobs」→ 列表里点进 succeeded 那张。
    await clickNav(page, /^Requester main navigation$/, /^My jobs$/);
    await expect(page).toHaveURL(/\/requester\/jobs$/);
    await page.getByRole("link", { name: refundedTitle, exact: true }).click();
    const refundedUrl = `/requester/jobs/${refundedJobId}`;
    await expect(page).toHaveURL(refundedUrl);
    const card = warrantyCardOf("Warranty");
    await expect(card.getByText(amountText, { exact: true })).toHaveCount(1);
    await expect(card.getByText(refundedText, { exact: true })).toBeVisible();
    await expect(card.getByText(processingText, { exact: true })).toHaveCount(0);

    // 2. pending 那张：标题是处理中文案（不写 Refunded），状态行是处理
    //    中，不出现已退回。
    await clickNav(page, /^Requester main navigation$/, /^My jobs$/);
    await page.getByRole("link", { name: pendingTitle, exact: true }).click();
    await expect(page).toHaveURL(`/requester/jobs/${pendingJobId}`);
    await expect(
      card.getByText(processingAmountText, { exact: true }),
    ).toHaveCount(1);
    await expect(card.getByText(amountText, { exact: true })).toHaveCount(0);
    await expect(card.getByText(processingText, { exact: true })).toBeVisible();
    await expect(page.getByText(refundedText)).toHaveCount(0);

    // 3. zh-CN：金额行与状态行都是中文（看完切回 en）。
    await switchLang(page, "zh-CN", `/requester/jobs/${pendingJobId}`);
    const zhCard = warrantyCardOf("质保");
    await expect(
      zhCard.getByText("Guarantee 赔付 NZ$10.00 退款处理中", { exact: true }),
    ).toBeVisible();
    await expect(
      zhCard.getByText("已由 Guarantee 赔付 NZ$10.00", { exact: true }),
    ).toHaveCount(0);
    await expect(zhCard.getByText("退款处理中", { exact: true })).toBeVisible();
    await page.goto(refundedUrl);
    await expect(
      zhCard.getByText("已退回原支付方式", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(amountText)).toHaveCount(0);
    await switchLang(page, "en", refundedUrl);
    await expect(card.getByText(amountText, { exact: true })).toBeVisible();

    // 4. 站内通知：jobRefunded 那条点开落到 succeeded 那张的详情页。
    await page.goto("/requester/notifications");
    await page
      .getByRole("button")
      .filter({ hasText: `Refund for job "${refundedTitle}"` })
      .click();
    await expect(page).toHaveURL(refundedUrl);
    await expect(card.getByText(refundedText, { exact: true })).toBeVisible();

    // 5. #3331：运营质保队列（全部）与 Claim 详情页 zh-CN 下 guaranteed 状态
    //    显示「已由 Guarantee 赔付」，不出现旧文案「平台兜底」（看完切回 en）。
    const opPage = operatorPage!;
    await opPage.goto("/operator/warranty-claims?view=all");
    if (new URL(opPage.url()).pathname === "/login") {
      await login(opPage, "+64210000004", "/operator/warranty-claims?view=all");
    }
    await switchLang(opPage, "zh-CN", "/operator/warranty-claims?view=all");
    const opRow = opPage
      .locator("table tbody tr")
      .filter({ hasText: pendingTitle });
    await expect(opRow).toHaveCount(1);
    await expect(opRow.locator("td").nth(3)).toHaveText("已由 Guarantee 赔付");
    await expect(opPage.getByText(/平台兜底/)).toHaveCount(0);
    await opRow
      .locator("td")
      .nth(0)
      .getByRole("link", { name: pendingTitle, exact: true })
      .click();
    await expect(opPage).toHaveURL(
      /\/operator\/warranty-claims\/e2e-wc-3038-pending\?from=all$/,
    );
    await expect(
      opPage.locator("dt", { hasText: /^状态$/ }).locator("..").locator("dd"),
    ).toHaveText("已由 Guarantee 赔付");
    await expect(opPage.getByText(/平台兜底/)).toHaveCount(0);
    await switchLang(
      opPage,
      "en",
      "/operator/warranty-claims/e2e-wc-3038-pending",
    );
  });

  // #3059（票面 Browser check 的沉淀）：Guarantee 赔付原路退款 failed、
  // 财务已登记线下转账后，发单方详情页状态行显示「Refunded by bank
  // transfer」。造数同 #3038 用例（另建 Worker、真实命令层走到已验收、
  // Claim 直插 guaranteed、赔付记一对账），网关退款直写 failed；登记那张
  // 再直写一条 guarantee_offline_transfers（登记命令的页面流程由 (3/6)
  // 覆盖）。另一张同样 failed 但未登记，仍显示「Refund processing」。
  // 登记的银行参考号、备注不出现在页面与 loader 数据里。
  test("requester-1 从 My jobs 进详情页：Guarantee 退款 failed 且已登记线下转账显示「Refunded by bank transfer」，未登记仍处理中，en / zh-CN，不露参考号与备注（#3059）", async () => {
    const claimWorker = await repo.createUser({
      phone: "+64210030590",
      role: "worker",
    });
    const payout = assertCents(1000);
    const bankReference = "E2E-BANKREF-3059";
    const transferNote = "E2E-NOTE-3059";
    const seedFailedGuarantee = async (
      title: string,
      claimId: string,
      offlineTransfer: boolean,
    ): Promise<string> => {
      const job = await publishE2eJob("requester-1", title);
      const assignment = await grabAndCheckIn(claimWorker.id, job.id);
      await submitEvidence(claimWorker.id, assignment.id);
      await acceptAssignment("requester-1", assignment.id);
      await pool.query(
        `insert into warranty_claims
           (id, assignment_id, job_id, requester_id, worker_id, description,
            status, raised_at)
         values
           ($1, $2, $3, 'requester-1', $4,
            '{"text":"Tap still leaks","lang":"en"}'::jsonb, 'guaranteed', now())`,
        [claimId, assignment.id, job.id, claimWorker.id],
      );
      const now = new Date();
      const entry = await repo.appendLedgerEntry({
        at: now,
        from: "GUARANTEE",
        to: "REQUESTER:requester-1",
        amount: payout,
        jobId: job.id,
        memo: `${GUARANTEE_PAYOUT_MEMO_PREFIX}${claimId}`,
      });
      await repo.appendLedgerEntry({
        at: now,
        from: `RECOVERY:${claimWorker.id}`,
        to: "GUARANTEE",
        amount: payout,
        jobId: job.id,
        memo: `Recovery for warranty claim ${claimId}`,
      });
      const reference = `re_e2e3059_${claimId}_${Date.now()}`;
      await repo.recordGatewayRefund({
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: "pi_e2e3059",
        amount: payout,
        reference,
        createdAt: now,
      });
      await repo.recordGatewayRefundEvent({
        refundId: reference,
        paymentIntentId: "pi_e2e3059",
        amount: payout,
        origin: "platform",
        status: "failed",
        at: now,
      });
      if (offlineTransfer) {
        expect(
          await repo.recordGuaranteeOfflineTransfer({
            ledgerEntryId: entry.id,
            jobId: job.id,
            amount: payout,
            transferDate: "2026-12-20",
            bankReference,
            note: transferNote,
            operatorId: "operator-1",
            at: now,
          }),
        ).toBe("recorded");
      }
      return job.id;
    };
    const transferredTitle = "E2E guarantee offline transfer job";
    const transferredJobId = await seedFailedGuarantee(
      transferredTitle,
      "e2e-wc-3059-transferred",
      true,
    );
    const failedTitle = "E2E guarantee failed unregistered job";
    const failedJobId = await seedFailedGuarantee(
      failedTitle,
      "e2e-wc-3059-failed",
      false,
    );

    const page = requesterPage!;
    await page.goto("/requester/jobs");
    if (page.url().includes("/login")) {
      await login(page, REQUESTER_PHONE, "/requester/jobs");
    }
    const warrantyCardOf = (name: string) =>
      page
        .getByRole("heading", { level: 2, name, exact: true })
        .locator("..");
    const amountText = "Refunded NZ$10.00 under the Guarantee";
    const transferredText = "Refunded by bank transfer";
    const processingText = "Refund processing";
    const transferredUrl = `/requester/jobs/${transferredJobId}`;

    // 1. 导航「My jobs」→ 点进已登记那张：金额行 + 线下转账状态行。
    await clickNav(page, /^Requester main navigation$/, /^My jobs$/);
    await expect(page).toHaveURL(/\/requester\/jobs$/);
    await page
      .getByRole("link", { name: transferredTitle, exact: true })
      .click();
    await expect(page).toHaveURL(transferredUrl);
    const card = warrantyCardOf("Warranty");
    await expect(card.getByText(amountText, { exact: true })).toHaveCount(1);
    await expect(card.getByText(transferredText, { exact: true })).toHaveCount(1);
    await expect(card.getByText(transferredText, { exact: true })).toBeVisible();
    await expect(page.getByText(processingText)).toHaveCount(0);

    // 2. 页面与 loader 数据（HTML 里的 hydration 数据）都不含参考号、备注。
    await expect(page.getByText(bankReference)).toHaveCount(0);
    await expect(page.getByText(transferNote)).toHaveCount(0);
    const html = await page.content();
    expect(html).not.toContain(bankReference);
    expect(html).not.toContain(transferNote);

    // 3. 同样 failed 但未登记的那张：标题处理中（REC-012，不写
    //    Refunded），状态行仍是处理中。
    await clickNav(page, /^Requester main navigation$/, /^My jobs$/);
    await page.getByRole("link", { name: failedTitle, exact: true }).click();
    await expect(page).toHaveURL(`/requester/jobs/${failedJobId}`);
    await expect(
      card.getByText("Guarantee refund of NZ$10.00 processing", {
        exact: true,
      }),
    ).toHaveCount(1);
    await expect(card.getByText(amountText, { exact: true })).toHaveCount(0);
    await expect(card.getByText(processingText, { exact: true })).toBeVisible();
    await expect(page.getByText(transferredText)).toHaveCount(0);

    // 4. zh-CN：已登记那张显示中文金额行与「已通过线下转账退回」（看完切回 en）。
    await page.goto(transferredUrl);
    await switchLang(page, "zh-CN", transferredUrl);
    const zhCard = warrantyCardOf("质保");
    await expect(
      zhCard.getByText("已由 Guarantee 赔付 NZ$10.00", { exact: true }),
    ).toBeVisible();
    await expect(
      zhCard.getByText("已通过线下转账退回", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("退款处理中")).toHaveCount(0);
    await switchLang(page, "en", transferredUrl);
    await expect(card.getByText(transferredText, { exact: true })).toBeVisible();
  });

  // #3177（票面 Browser check）：审计记录页。直接写两条系统写入、平台范围
  // 的审计记录（一条资金类 payout.run、一条 worker.ban；生产代码还没有
  // 写审计的命令）。finance 从左侧导航进页：七个表头、两条都在且按时间
  // 倒序、操作人「System」、范围「Platform」、数据主体「—」，导航项高亮；
  // zh-CN 表头与「系统」「平台」。general 同页只见 worker.ban，.data 里
  // 也不含资金类那条。行按本用例独有的理由文案挑，不受库里别的记录影响。
  test("审计记录页：finance 从导航进入看到两条，general 只见非资金类、.data 也不含（#3177）", async ({
    browser,
  }) => {
    const financeReason = "e2e-3177 payout.run";
    const generalReason = "e2e-3177 worker.ban";
    const auditLog = new PostgresAuditLog(pool);
    await auditLog.record([
      {
        actor: { kind: "system" },
        action: "payout.run",
        subject: null,
        object: { type: "payout_batch", id: "batch-e2e-3177" },
        scopeOrganizationId: null,
        reason: financeReason,
      },
    ]);
    // 第二条后写：occurred_at 更晚，倒序时排在前面。
    await auditLog.record([
      {
        actor: { kind: "system" },
        action: "worker.ban",
        subject: null,
        object: { type: "user", id: "user-e2e-3177" },
        scopeOrganizationId: null,
        reason: generalReason,
      },
    ]);
    await repo.createUser({
      phone: AUDIT_LOG_FINANCE_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });
    await repo.createUser({
      phone: AUDIT_LOG_GENERAL_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });

    const headersEn = ["Time", "Actor", "Action", "Data subject", "Object", "Scope", "Reason"];
    const headersZh = ["时间", "操作人", "动作", "数据主体", "对象", "范围", "理由"];
    const ownRows = (page: Page) =>
      page
        .getByRole("main")
        .getByRole("row")
        .filter({ hasText: /e2e-3177/ });

    const financeContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const generalContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const finance = await financeContext.newPage();
      await login(finance, AUDIT_LOG_FINANCE_OPERATOR_PHONE, "/operator/jobs");
      await clickNav(finance, /Operator main navigation/, /^Audit log$/);
      await expect(finance).toHaveURL(/\/operator\/audit-log$/);
      await expect(
        finance.getByRole("heading", { level: 1, name: "Audit log" }),
      ).toBeVisible();
      await expect(
        finance
          .getByRole("navigation", { name: /Operator main navigation/ })
          .getByRole("link", { name: "Audit log", exact: true }),
      ).toHaveAttribute("aria-current", "page");
      await expect(finance.locator("main th")).toHaveText(headersEn);
      const rows = ownRows(finance);
      await expect(rows).toHaveCount(2);
      // 对象列显缩短 id（#3306：长度 > 12 → 前 8 位 + 「…」）；
      // user-e2e-3177 / batch-e2e-3177 都超过 12 位。
      await expect(rows.nth(0).getByRole("cell")).toHaveText([
        /\S/,
        "System",
        "Worker banned",
        "—",
        "user user-e2e…",
        "Platform",
        generalReason,
      ]);
      await expect(rows.nth(1).getByRole("cell")).toHaveText([
        /\S/,
        "System",
        "Payout run",
        "—",
        // batch-e2e-3177 前 8 位是 batch-e2（#3306）。
        "payout_batch batch-e2…",
        "Platform",
        financeReason,
      ]);

      await switchLang(finance, "zh-CN", "/operator/audit-log");
      await expect(
        finance.getByRole("heading", { level: 1, name: "审计记录" }),
      ).toBeVisible();
      await expect(finance.locator("main th")).toHaveText(headersZh);
      await expect(rows.nth(0).getByRole("cell").nth(1)).toHaveText("系统");
      await expect(rows.nth(0).getByRole("cell").nth(2)).toHaveText("下 Ban");
      await expect(rows.nth(1).getByRole("cell").nth(2)).toHaveText("执行打款");
      await expect(rows.nth(1).getByRole("cell").nth(5)).toHaveText("平台");
      await switchLang(finance, "en", "/operator/audit-log");
      await expect(finance.locator("main th").first()).toHaveText("Time");

      const general = await generalContext.newPage();
      await login(general, AUDIT_LOG_GENERAL_OPERATOR_PHONE, "/operator/audit-log");
      await expect(general.locator("main th")).toHaveText(headersEn);
      const generalRows = ownRows(general);
      await expect(generalRows).toHaveCount(1);
      await expect(generalRows.getByRole("cell").nth(6)).toHaveText(generalReason);
      const origin = new URL(process.env.E2E_BASE_URL!).origin;
      const data = await general.request.get(`${origin}/operator/audit-log.data`);
      expect(data.status()).toBe(200);
      const body = await data.text();
      expect(body).toContain(generalReason);
      expect(body).not.toContain(financeReason);
    } finally {
      await financeContext.close();
      await generalContext.close();
    }
  });

  // #3105（Audit Log 8/11）：组织侧对别人数据的写操作补写审计，经运营
  // 「审计记录」页可查。本场自建 Organization（requester-1 管理员 + 专用
  // Member）。① Member 以组织身份在 Job 详情页打回一张 Organization 单
  //（理由 + 照片）→ general Operator 打开 /operator/audit-log，最新一行是
  // 「Assignment rejected」：操作人是 Member、对象是这条 Assignment、范围是
  // 该 Organization、理由「—」（打回理由不复制进审计）。② 管理员在成员页
  // 给 Member 设付款上限 → 审计页最新一行是「Payment limit set」，对象是
  // 该 Organization。audit_log 总数每步恰好 +1（expect.poll）。①' 顺带看
  // 运营工单详情的打回行相关人是「Member 名 · 企业名」、旧数据回落企业名
  //（#3927）。
  test("组织侧补写审计：Member 打回 Organization 单、管理员设付款上限，审计记录页最新一行依次是 Assignment rejected、Payment limit set（#3105）", async ({
    browser,
  }) => {
    const orgName = "E2E Org Audit Ltd";
    const memberName = "E2E Audit Member";
    await repo.createUser({
      phone: AUDIT_ORG_MEMBER_PHONE,
      role: "requester",
      displayName: memberName,
    });
    await repo.createUser({
      phone: AUDIT_ORG_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    const organization = await seedE2eOrganization(orgName);
    const member = (await repo.getUserByPhone(AUDIT_ORG_MEMBER_PHONE))!;
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });

    // Organization 单推到待验收。整套跑到这里 worker-1 名下进行中的单
    // 已超过 newcomer 并发上限，Favorite / Priority Window 也可能挡抢单：
    // 只在造单期间临时放开，造完按快照恢复（写法同 #1614、#2756 用例）。
    const job = await publishE2eJob(organization.id, "E2E org audit reject job");
    const tierRulesBefore = await repo.listTierRules();
    const openPhaseBefore = await repo.getOpenPhaseConfig();
    await repo.saveTierRules(
      tierRulesBefore.map((rule) =>
        rule.tier === "newcomer"
          ? { ...rule, maxConcurrentAssignments: 100 }
          : rule,
      ),
    );
    await repo.saveOpenPhaseConfig({
      ...openPhaseBefore,
      favoriteMinutes: 0,
      priorityMinutes: 0,
    });
    let assignment: Awaited<ReturnType<typeof grabAndCheckIn>>;
    try {
      assignment = await grabAndCheckIn("worker-1", job.id);
      await submitEvidence("worker-1", assignment.id);
    } finally {
      await repo.saveTierRules(tierRulesBefore);
      await repo.saveOpenPhaseConfig(openPhaseBefore);
    }

    const auditCount = async () =>
      Number(
        (await pool.query<{ n: string }>("select count(*) as n from audit_log"))
          .rows[0].n,
      );
    const latestRow = (page: Page) => page.locator("main tbody tr").first();

    const memberContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const operatorContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      // ① Member 以组织身份打回。
      const memberPage = await memberContext.newPage();
      const detailPath = `/requester/jobs/${job.id}`;
      await login(memberPage, AUDIT_ORG_MEMBER_PHONE, detailPath);
      await expect(
        memberPage
          .getByRole("heading", { level: 1 })
          .getByText("Evidence submitted", { exact: true }),
      ).toBeVisible();
      const beforeReject = await auditCount();
      await memberPage
        .getByLabel("Reason for the rejection")
        .fill("The tap still leaks (e2e-3105).");
      const rejectButton = memberPage.getByRole("button", {
        name: "Reject and request rework",
      });
      await expect(rejectButton).toBeVisible();
      await memberPage
        .locator('input[name="photos"]')
        .setInputFiles([PLACEHOLDER_JPEG_PHOTO]);
      await rejectButton.click();
      await expect(rejectButton).toHaveCount(0);
      await expect(
        memberPage
          .getByRole("heading", { level: 1 })
          .getByText("Sent back", { exact: true }),
      ).toBeVisible();
      await expect.poll(auditCount).toBe(beforeReject + 1);

      const operator = await operatorContext.newPage();
      await login(operator, AUDIT_ORG_OPERATOR_PHONE, "/operator/audit-log");
      await expect(
        operator.getByRole("heading", { level: 1, name: "Audit log" }),
      ).toBeVisible();
      // 对象列显缩短 id（UUID 前 8 位 + 「…」，#3306）。
      await expect(latestRow(operator).getByRole("cell")).toHaveText([
        /\S/,
        memberName,
        "Assignment rejected",
        /\S/,
        `assignment ${assignment.id.slice(0, 8)}…`,
        orgName,
        "—",
      ]);

      // ①' 同一张单的运营工单详情（#3927 票面 Browser check，ACC-021）：
      //「Rework requested」行的相关人是动手的 Member「显示名 · 企业名」；
      // 把打回记录上的 rejectedBy 去掉模拟旧数据后，只显示企业名、不含
      //「 · 」。
      const reworkPerson = async () => {
        const section = operator
          .getByRole("heading", { level: 2, name: "Events", exact: true })
          .locator("..");
        await expect(section).toHaveCount(1);
        const row = section
          .locator("tbody tr")
          .filter({
            has: operator.getByRole("cell", {
              name: "Rework requested",
              exact: true,
            }),
          });
        await expect(row).toHaveCount(1);
        return row.locator("td:nth-child(3)");
      };
      // 夹具 publishE2eJob 以 orgId 直发、不写 publishedBy，运营详情据
      // publishedBy 才认出企业单（job-detail.ts）；生产里企业单发布时总会
      // 写它。这里补成管理员 requester-1：发布人与动手打回的 Member 不是
      // 同一个人，正好看出相关人取的是打回记录上的 rejectedBy。
      await pool.query("update jobs set published_by = $1 where id = $2", [
        "requester-1",
        job.id,
      ]);
      await operator.goto(`/operator/jobs/${job.id}`);
      await expect(await reworkPerson()).toHaveText(
        `${memberName} · ${orgName}`,
      );
      await pool.query(
        `update assignments
            set rejections = (select jsonb_agg(r - 'rejectedBy'::text)
                                from jsonb_array_elements(rejections) r)
          where id = $1`,
        [assignment.id],
      );
      await operator.reload();
      const legacyPerson = await reworkPerson();
      await expect(legacyPerson).toHaveText(orgName);
      await expect(legacyPerson).not.toContainText(" · ");
      await operator.goto("/operator/audit-log");

      // ② 管理员在成员页给 Member 设付款上限。
      const admin = requesterPage!;
      const membersPath = `/requester/organizations/${organization.id}/members`;
      await admin.goto(membersPath);
      if (admin.url().includes("/login")) {
        await login(admin, "+64210000001", membersPath);
      }
      const memberRow = admin
        .locator("tbody tr")
        .filter({ hasText: AUDIT_ORG_MEMBER_PHONE });
      await expect(memberRow).toHaveCount(1);
      const beforeLimit = await auditCount();
      await memberRow.getByLabel("Payment limit per job (NZD)").fill("300");
      await memberRow.getByRole("button", { name: "Set limit" }).click();
      await expect(
        admin.getByText("Payment limit updated", { exact: true }),
      ).toBeVisible();
      await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
        "NZ$300.00",
      );
      await expect.poll(auditCount).toBe(beforeLimit + 1);

      await operator.reload();
      await expect(latestRow(operator).getByRole("cell")).toHaveText([
        /\S/,
        /\S/,
        "Payment limit set",
        // 数据主体列只显名字（#3306 起不拼 id）。
        memberName,
        `organization ${organization.id.slice(0, 8)}…`,
        orgName,
        "—",
      ]);
    } finally {
      await memberContext.close();
      await operatorContext.close();
    }
  });

  // #3058（票面 Browser check）：Guarantee 赔付的网关原路径退款 failed，
  // 财务登记线下转账后，运营资金流水该行显示「Refunded by offline
  // transfer」、Totals「Refunded to requester」计入登记金额、不出现退款
  // 失败合计；同样失败但未登记的 Job 仍是「Refund failed」、金额只进失败
  // 合计（#2975 方案 A）。登记 CLI / 页面在 #3057 还没做，分录、网关退款
  // 与 failed 事件、登记都由测试进程直写库。中英文各断言一遍，看完切回 en。
  test("运营资金流水：已登记线下转账的 Guarantee 赔付显示已线下转账退回并计入已退，未登记仍是退款失败（#3058）", async () => {
    const amount = assertCents(5000);
    // Guarantee 账户要配平：每笔赔付配一笔同额 Recovery 入 Guarantee（照
    // #3059 用例），否则对账页 Guarantee 余额变负，后面的走通检查读到
    // -NZ$100.00。
    const recoveryWorker = await repo.createUser({
      phone: "+64210030580",
      role: "worker",
    });
    const seedFailedGuarantee = async (
      title: string,
      register: boolean,
    ): Promise<string> => {
      const job = await publishE2eJob("requester-1", title);
      const now = new Date();
      const claimId = crypto.randomUUID();
      const entry = await repo.appendLedgerEntry({
        at: now,
        from: "GUARANTEE",
        to: "REQUESTER:requester-1",
        amount,
        jobId: job.id,
        memo: `${GUARANTEE_PAYOUT_MEMO_PREFIX}${claimId}`,
      });
      await repo.appendLedgerEntry({
        at: now,
        from: `RECOVERY:${recoveryWorker.id}`,
        to: "GUARANTEE",
        amount,
        jobId: job.id,
        memo: `Recovery for warranty claim ${claimId}`,
      });
      const reference = `re_e2e3058_${register ? "reg" : "unreg"}_${Date.now()}`;
      await repo.recordGatewayRefund({
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: "pi_e2e3058",
        amount,
        reference,
        createdAt: now,
      });
      await repo.recordGatewayRefundEvent({
        refundId: reference,
        paymentIntentId: "pi_e2e3058",
        amount,
        origin: "platform",
        status: "failed",
        at: now,
      });
      if (register) {
        expect(
          await repo.recordGuaranteeOfflineTransfer({
            ledgerEntryId: entry.id,
            jobId: job.id,
            amount,
            transferDate: "2026-12-27",
            bankReference: "BK-E2E-3058",
            note: "e2e 3058",
            operatorId: "operator-1",
            at: now,
          }),
        ).toBe("recorded");
      }
      return job.id;
    };
    const registeredJobId = await seedFailedGuarantee(
      "E2E guarantee offline transfer job",
      true,
    );
    const unregisteredJobId = await seedFailedGuarantee(
      "E2E guarantee refund failed job",
      false,
    );

    const finance = await ledgerFinance(ledgerFinancePage!);
    const guaranteeRow = (type: string) =>
      finance.getByRole("row").filter({
        has: finance.getByRole("cell", { name: type, exact: true }),
      });
    const statusOf = (type: string) =>
      guaranteeRow(type).getByRole("cell").nth(4);

    // 1. 已登记：状态「Refunded by offline transfer」、金额 NZ$50.00；
    //    Totals 退款合计 NZ$50.00，没有「Refund failed」合计行。
    const registeredUrl = `/operator/jobs/${registeredJobId}/ledger`;
    await finance.goto(registeredUrl);
    await expect(statusOf("Guarantee payout")).toHaveText(
      "Refunded by offline transfer NZ$50.00",
    );
    await expect(
      guaranteeRow("Guarantee payout").getByRole("cell").nth(2),
    ).toHaveText("NZ$50.00");
    const totals = ledgerTotalsCard(finance);
    expect(await ledgerTotalsRowCents(totals, "Refunded to requester")).toBe(
      5000,
    );
    await expect(totals.getByText("Refund failed", { exact: true })).toHaveCount(0);
    await switchLang(finance, "zh-CN", registeredUrl);
    await expect(statusOf("Guarantee 赔付")).toHaveText("已线下转账退回 NZ$50.00");
    expect(await ledgerTotalsRowCents(totals, "退款合计")).toBe(5000);
    await expect(totals.getByText("退款失败合计", { exact: true })).toHaveCount(0);

    // 2. 未登记：状态「退款失败 / Refund failed」，退款合计不含、失败合计含。
    const unregisteredUrl = `/operator/jobs/${unregisteredJobId}/ledger`;
    await finance.goto(unregisteredUrl);
    await expect(statusOf("Guarantee 赔付")).toHaveText("退款失败");
    expect(await ledgerTotalsRowCents(totals, "退款合计")).toBe(0);
    expect(await ledgerTotalsRowCents(totals, "退款失败合计")).toBe(5000);
    await switchLang(finance, "en", unregisteredUrl);
    await expect(statusOf("Guarantee payout")).toHaveText("Refund failed");
    expect(await ledgerTotalsRowCents(totals, "Refunded to requester")).toBe(0);
    expect(await ledgerTotalsRowCents(totals, "Refund failed")).toBe(5000);

    // 3. #3403 / #3404（请求级检查）：对账页 loader 按赔付分录的 jobId 批量
    //    查网关退款结果与线下转账，把状态回调传给 reconcile 分出两列；页面
    //    按 dt 显示「Refunded / Processing or failed」。库里此刻有新格式、
    //    退款 failed（一笔已登记线下转账、一笔未登记）的赔付分录，页面照常
    //    200、Guarantee 组不标红，两列之和仍等于库里 GUARANTEE →
    //    REQUESTER:* 合计（e2e 共用一个库，按库里实际分录算；已登记的那笔
    //    进 Refunded、未登记 failed 的进 Processing or failed，两列各自的
    //    绝对值不写死——别的 spec 的存量分录也在里面）。
    const reconResponse = await finance.goto("/operator/reconciliation");
    expect(reconResponse?.status()).toBe(200);
    await expect(
      finance.getByRole("heading", { level: 1, name: "Reconciliation" }),
    ).toBeVisible();
    const paidToRequesters = (await repo.listLedgerEntries())
      .filter(
        (entry) =>
          entry.from === "GUARANTEE" && entry.to.startsWith("REQUESTER:"),
      )
      .reduce((sum, entry) => sum + entry.amount, 0);
    const guaranteeCard = guaranteeReconCard(finance);
    await expect(guaranteeCard).toHaveCount(1);
    await expect(guaranteeCard).not.toHaveClass(/border-destructive/);
    const columns = await guaranteeColumnCents(guaranteeCard, "en");
    expect(columns.refunded + columns.pending).toBe(paidToRequesters);
  });

  // #3104：Credential Types 新建 / 停用 / 启用、Open Phases 两种保存、
  // Tiers 保存各写一条审计（操作人是当前 Operator、数据主体空、平台范围、
  // 无理由、对象是 Credential Type id 或 global）；空表单、重复 id、各页
  // 校验失败都不写。配置页提交的是原值（先读输入框再填回），不改动后续
  // 用例依赖的配置；Credential Type id 用 test- 前缀（见 #493 用例的数据
  // 隔离说明）。审计按本用例现建 Operator 的 userId 从库里筛，最后在审计
  // 记录页看到三条 Credential Type 的行。
  test("运营配置写操作补写审计：Credential Types / Open Phases / Tiers，校验失败不写（#3104）", async ({
    browser,
  }) => {
    const operatorUser = await repo.createUser({
      phone: CONFIG_AUDIT_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    const typeId = `test-e2e-audit-${Date.now().toString(36)}`;
    const auditLog = new PostgresAuditLog(pool);
    const ownAudit = async () =>
      (
        await auditLog.list(
          { actorUserId: operatorUser.id },
          { page: 1, pageSize: 50 },
        )
      ).rows;
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await context.newPage();
      await login(page, CONFIG_AUDIT_OPERATOR_PHONE, "/operator/credential-types");
      const rowById = (id: string) =>
        page.getByRole("table").getByRole("row").filter({ hasText: id });
      const addType = page.getByRole("button", { name: "Add type" });

      // 1. Credential Types：空表单 400，不写。
      await addType.click();
      await expect(
        page.getByText("Fill in the name in both languages.").first(),
      ).toBeVisible();
      expect(await ownAudit()).toHaveLength(0);

      // 2. 新建成功 → credentialType.create；重复 id 报错，不写。
      await page.getByLabel("Key (id)").fill(typeId);
      await page.getByLabel("Name (English)").fill("E2E audit type");
      await page.getByLabel("Name (简体中文)").fill("端到端审计类型");
      await addType.click();
      const row = rowById(typeId);
      await expect(row.getByText("Active", { exact: true })).toBeVisible();
      await expect(page.getByLabel("Key (id)")).toHaveValue("");
      await page.getByLabel("Key (id)").fill(typeId);
      await page.getByLabel("Name (English)").fill("Dup");
      await page.getByLabel("Name (简体中文)").fill("重复");
      await addType.click();
      await expect(page.getByText("This id already exists.")).toBeVisible();
      expect((await ownAudit()).map((r) => r.action)).toEqual([
        "credentialType.create",
      ]);

      // 3. 停用、启用 → 两条 credentialType.update。
      await row.getByRole("button", { name: "Deactivate" }).click();
      await expect(row.getByText("Inactive", { exact: true })).toBeVisible();
      await row.getByRole("button", { name: "Activate" }).click();
      await expect(row.getByText("Active", { exact: true })).toBeVisible();
      await expect.poll(async () => (await ownAudit()).length).toBe(3);

      // 4. Open Phases：开放阶段表单校验失败不写，填回原值保存写一条。
      await page.goto("/operator/open-phases");
      const durationForm = page
        .locator("form")
        .filter({ hasText: "Favorite-only period (minutes)" });
      const favorite = page.getByLabel("Favorite-only period (minutes)");
      const favoriteValue = await favorite.inputValue();
      await favorite.fill("abc");
      await durationForm.getByRole("button", { name: "Save changes" }).click();
      await expect(page.getByText("Enter a valid value.")).toBeVisible();
      expect(await ownAudit()).toHaveLength(3);
      await favorite.fill(favoriteValue);
      await durationForm.getByRole("button", { name: "Save changes" }).click();
      await expect(page.getByText("Enter a valid value.")).toHaveCount(0);
      await expect.poll(async () => (await ownAudit()).length).toBe(4);

      // 5. 自动抢单：Reliability 门槛越界不写，填回原值保存写一条。
      const autoGrabForm = page
        .locator("form")
        .filter({ hasText: "Reliability threshold (0–100)" });
      const threshold = page.getByLabel("Reliability threshold (0–100)");
      const thresholdValue = await threshold.inputValue();
      await threshold.fill("150");
      await autoGrabForm.getByRole("button", { name: "Save changes" }).click();
      await expect(
        page.getByText("This value is outside the allowed range."),
      ).toBeVisible();
      expect(await ownAudit()).toHaveLength(4);
      await threshold.fill(thresholdValue);
      await autoGrabForm.getByRole("button", { name: "Save changes" }).click();
      await expect(page).toHaveURL(/\/operator\/open-phases\?saved=autoGrab$/);
      await expect.poll(async () => (await ownAudit()).length).toBe(5);

      // 6. Tiers：校验失败不写，填回原值保存写一条。
      await page.goto("/operator/tiers");
      const newcomerMax = page.getByLabel("Newcomer — Max. concurrent Assignments");
      const newcomerMaxValue = await newcomerMax.inputValue();
      await newcomerMax.fill("abc");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page.getByText("Enter a valid value.")).toBeVisible();
      expect(await ownAudit()).toHaveLength(5);
      await newcomerMax.fill(newcomerMaxValue);
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page.getByText("Enter a valid value.")).toHaveCount(0);
      await expect.poll(async () => (await ownAudit()).length).toBe(6);

      // 7. 六条整条字段（倒序），记录里没有配置数值。
      const rows = await ownAudit();
      const common = {
        actor: { kind: "user", userId: operatorUser.id },
        subject: null,
        scopeOrganizationId: null,
        reason: null,
      };
      expect(
        rows.map(({ actor, action, subject, object, scopeOrganizationId, reason }) => ({
          actor,
          action,
          subject,
          object,
          scopeOrganizationId,
          reason,
        })),
      ).toEqual([
        { ...common, action: "tierRules.update", object: { type: "tierRules", id: "global" } },
        { ...common, action: "autoGrab.update", object: { type: "autoGrabConfig", id: "global" } },
        { ...common, action: "openPhase.update", object: { type: "openPhaseConfig", id: "global" } },
        { ...common, action: "credentialType.update", object: { type: "credentialType", id: typeId } },
        { ...common, action: "credentialType.update", object: { type: "credentialType", id: typeId } },
        { ...common, action: "credentialType.create", object: { type: "credentialType", id: typeId } },
      ]);

      // 8. 审计记录页：本用例的 Credential Type 三行，范围 Platform、主体 —。
      // 对象列显缩短 id（#3306）：actor= 仍收完整 id，先限定本操作人，
      // 再按缩短后的对象前缀挑行（#3103 的 Category id 同前缀，别混）。
      await page.goto(`/operator/audit-log?actor=${operatorUser.id}`);
      const auditRows = page
        .getByRole("main")
        .getByRole("row")
        .filter({ hasText: shortId(typeId) });
      await expect(auditRows).toHaveCount(3);
      await expect(auditRows.nth(0).getByRole("cell").nth(2)).toHaveText(
        "Credential type updated",
      );
      await expect(auditRows.nth(2).getByRole("cell").nth(2)).toHaveText(
        "Credential type created",
      );
      await expect(auditRows.nth(2).getByRole("cell").nth(3)).toHaveText("—");
      await expect(auditRows.nth(2).getByRole("cell").nth(5)).toHaveText(
        "Platform",
      );
    } finally {
      await context.close();
    }
  });

  // #3103（浏览器验收沉淀）：Category 新建 / 编辑保存 / 停用 / 启用、费率
  // 排期与撤销各写一条审计（操作人是当前 Operator、数据主体空、平台范围、
  // 无理由；对象是 Category id 或排期 id，撤销记被撤销那条排期的 id）；
  // 空表单、重复 id、编辑页与费率页校验失败都不写；general 运营 POST 费率
  // 页 403、也不写。用本用例现建的 finance / general Operator（避开 60 秒
  // 发码限频），审计按 userId 从库里筛；费率表前后整表重置为 initial。
  test("Category 与费率的运营命令补写审计：新建、编辑、停用、启用、排期、撤销各一条，校验失败与 general 403 不写（#3103）", async ({
    browser,
  }) => {
    const finance = await repo.createUser({
      phone: CATEGORY_AUDIT_FINANCE_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });
    const general = await repo.createUser({
      phone: CATEGORY_AUDIT_GENERAL_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    const categoryId = `test-e2e-audit-3103-${Date.now().toString(36)}`;
    const auditLog = new PostgresAuditLog(pool);
    const auditOf = async (userId: string) =>
      (await auditLog.list({ actorUserId: userId }, { page: 1, pageSize: 50 }))
        .rows;
    const ownAudit = () => auditOf(finance.id);
    await resetFeeRateSchedules(pool);
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await context.newPage();
      await login(page, CATEGORY_AUDIT_FINANCE_PHONE, "/operator/categories/new");
      const createButton = page.getByRole("button", { name: "Create category" });

      // 1. 新建页空表单 400：不写。
      await createButton.click();
      await expect(
        page.getByText("Use lowercase letters, digits and hyphens only (max. 64 characters)."),
      ).toBeVisible();
      expect(await ownAudit()).toHaveLength(0);

      // 2. 新建成功 → category.create；同 id 再建报错，不写。
      const fillNew = async (id: string, name: string) => {
        await page.getByLabel("Key (id)").fill(id);
        await page.getByLabel("Name (English)").fill(name);
        await page.getByLabel("Call-out Fee").fill("50");
        await page.getByLabel("Min. photos").fill("1");
        await page.getByLabel("Warranty (days)").fill("30");
      };
      await fillNew(categoryId, "E2E audit 3103");
      await createButton.click();
      await expect(page).toHaveURL(/\/operator\/categories$/);
      await expect.poll(async () => (await ownAudit()).length).toBe(1);
      await page.goto("/operator/categories/new");
      await fillNew(categoryId, "Dup");
      await createButton.click();
      await expect(page.getByText("This id already exists.")).toBeVisible();
      expect(await ownAudit()).toHaveLength(1);

      // 3. 编辑页：负数 Call-out Fee 400 不写；合法值保存 → category.update。
      await page.goto(`/operator/categories/${categoryId}`);
      const callOut = page.getByLabel("Call-out Fee");
      const saveCategory = page.getByRole("button", { name: "Save changes" });
      await callOut.fill("-5");
      await saveCategory.click();
      await expect(page.getByText("Enter a valid value.")).toBeVisible();
      expect(await ownAudit()).toHaveLength(1);
      await callOut.fill("60");
      await saveCategory.click();
      await expect(page).toHaveURL(/\/operator\/categories$/);
      await expect.poll(async () => (await ownAudit()).length).toBe(2);

      // 4. 停用、启用 → category.deactivate、category.activate。
      await page.goto(`/operator/categories/${categoryId}`);
      await page.getByRole("button", { name: "Deactivate" }).click();
      await expect(page).toHaveURL(/\/operator\/categories$/);
      await page.goto(`/operator/categories/${categoryId}`);
      await page.getByRole("button", { name: "Activate", exact: true }).click();
      await expect(page).toHaveURL(/\/operator\/categories$/);
      await expect.poll(async () => (await ownAudit()).length).toBe(4);

      // 5. 费率页：百分比超上限 400 不写；合法远期排期 → feeRate.schedule。
      await page.goto("/operator/fee-rates");
      // 排期最多提前 366 天：用「今天起 60 天」而不是「明年某月」，
      // 否则跨年后（CI 按 UTC）明年 6 月超出上限，先报时间错误（#3103）。
      const effectiveDate = new Date(Date.now() + 60 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      await page.getByLabel("Effective date (New Zealand time)").fill(effectiveDate);
      await page.getByLabel("Effective time (New Zealand time)").fill("10:00");
      const servicePercent = page.getByLabel("Service Fee percent (%)");
      await servicePercent.fill("50");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page.getByText("The percentage can be at most 30%.")).toBeVisible();
      expect(await ownAudit()).toHaveLength(4);
      await page.getByLabel("Effective date (New Zealand time)").fill(effectiveDate);
      await page.getByLabel("Effective time (New Zealand time)").fill("10:00");
      await servicePercent.fill("6.3");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page).toHaveURL(/\/operator\/fee-rates\?saved=1$/);
      await expect.poll(async () => (await ownAudit()).length).toBe(5);

      // 6. 撤销 → feeRate.revoke。
      await page
        .getByRole("row")
        .filter({ hasText: "6.3% + NZ$0.00" })
        .getByRole("button", { name: "Revoke" })
        .click();
      await expect.poll(async () => (await ownAudit()).length).toBe(6);
      const schedules = (
        await pool.query<{ id: string }>(
          "SELECT id FROM fee_rate_schedules WHERE created_by = $1 ORDER BY created_at",
          [finance.id],
        )
      ).rows.map((r) => r.id);
      expect(schedules).toHaveLength(2);
      const [scheduledId, revokeRowId] = schedules;

      // 7. 六条整条字段（倒序）；撤销记被撤销那条排期的 id，不是新追加行。
      const common = {
        actor: { kind: "user", userId: finance.id },
        subject: null,
        scopeOrganizationId: null,
        reason: null,
      };
      const category = { type: "category", id: categoryId };
      const scheduled = { type: "feeRateSchedule", id: scheduledId };
      expect(
        (await ownAudit()).map(
          ({ actor, action, subject, object, scopeOrganizationId, reason }) => ({
            actor,
            action,
            subject,
            object,
            scopeOrganizationId,
            reason,
          }),
        ),
      ).toEqual([
        { ...common, action: "feeRate.revoke", object: scheduled },
        { ...common, action: "feeRate.schedule", object: scheduled },
        { ...common, action: "category.activate", object: category },
        { ...common, action: "category.deactivate", object: category },
        { ...common, action: "category.update", object: category },
        { ...common, action: "category.create", object: category },
      ]);
      expect(revokeRowId).not.toBe(scheduledId);

      // 8. 审计记录页（finance）：Category 四行、排期两行，范围 Platform。
      // 对象列显缩短 id（#3306）：actor= 仍收完整 id，先限定本财务
      //（#3110 的 Credential Type id 也是同一前缀，别混），再挑行。
      await page.goto(`/operator/audit-log?actor=${finance.id}`);
      const main = page.getByRole("main");
      const categoryRows = main
        .getByRole("row")
        .filter({ hasText: shortId(categoryId) });
      await expect(categoryRows).toHaveCount(4);
      await expect(categoryRows.nth(0).getByRole("cell").nth(2)).toHaveText(
        "Category activated",
      );
      await expect(categoryRows.nth(3).getByRole("cell").nth(2)).toHaveText(
        "Category created",
      );
      await expect(categoryRows.nth(3).getByRole("cell").nth(3)).toHaveText("—");
      await expect(categoryRows.nth(3).getByRole("cell").nth(5)).toHaveText(
        "Platform",
      );
      const feeRows = main
        .getByRole("row")
        .filter({ hasText: shortId(scheduledId) });
      await expect(feeRows).toHaveCount(2);
      await expect(feeRows.nth(0).getByRole("cell").nth(2)).toHaveText(
        "Fee rate schedule revoked",
      );
      await expect(feeRows.nth(1).getByRole("cell").nth(2)).toHaveText(
        "Fee rate change scheduled",
      );
    } finally {
      await context.close();
    }

    // 9. general 运营在页面里同源 POST 费率页（排期、撤销）：都是 403，
    // 不写审计、不追加排期行。
    const generalContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await generalContext.newPage();
      await login(page, CATEGORY_AUDIT_GENERAL_PHONE, "/operator/fee-rates");
      const statuses = await page.evaluate(async (effectiveDate) => {
        const post = async (fields: Record<string, string>) =>
          (
            await fetch("/operator/fee-rates", {
              method: "POST",
              body: new URLSearchParams(fields),
            })
          ).status;
        return [
          await post({
            intent: "schedule",
            effectiveDate,
            effectiveTime: "10:00",
            serviceFeePercent: "6",
            serviceFeeFixed: "0",
            paymentFeePercent: "2.7",
            paymentFeeFixed: "0.30",
          }),
          await post({ intent: "revoke", id: "initial" }),
        ];
      }, new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10));
      expect(statuses).toEqual([403, 403]);
      expect(await auditOf(general.id)).toHaveLength(0);
      const generalSchedules = await pool.query(
        "SELECT id FROM fee_rate_schedules WHERE created_by = $1",
        [general.id],
      );
      expect(generalSchedules.rows).toHaveLength(0);
    } finally {
      await generalContext.close();
      await resetFeeRateSchedules(pool);
    }
  });

  // #3100（浏览器验收沉淀）：身份核验、Credential 审核、暂停删除这几条运营
  // 命令在页面上操作后，「审计记录」页能看到对应动作、操作人与 Worker id。
  // 现建一个 Worker（rawRepo，没有核验记录），夹具造一条待审核验与两份
  // 待审 Credential；operator-2（general）在新 context 里登录（本用例之前
  // 最后一次登录 operator-2 远在前面，不撞 60 秒发码限频）：身份核验页驳回、
  // Credentials 页驳回一份通过一份、Worker 详情页设置再取消「暂停删除」，
  // 最后在审计记录页按 Worker id 挑出这 5 条，倒序核对动作、操作人、对象
  // 与理由。字段逐项比对与被拒不写审计由三个路由测试覆盖。
  test("运营命令写审计：operator-2 驳回身份核验、驳回 / 通过 Credential、设置并取消暂停删除后，审计记录页按倒序列出 5 条（#3100）", async ({
    browser,
  }) => {
    const worker = await rawRepo.createUser({
      phone: AUDIT_COMMANDS_WORKER_PHONE,
      role: "worker",
    });
    const photos = e2ePhotoStore();
    const expiryYear = calendarYearAhead(3);
    const submitted = await new PostgresIdentityVerificationStore(pool).submit({
      id: crypto.randomUUID(),
      workerId: worker.id,
      documentType: "passport",
      expiresOn: `${expiryYear}-01-31`,
      idPhotoRef: await photos.put(PLACEHOLDER_JPEG_PHOTO.buffer, "image/jpeg"),
      selfieRef: await photos.put(PLACEHOLDER_JPEG_PHOTO.buffer, "image/jpeg"),
      submittedAt: new Date(),
    });
    expect(submitted.ok).toBe(true);
    const verificationId = submitted.ok ? submitted.record.id : "";
    const identityReason = "e2e-3100 ID photo is blurry";
    const credentialReason = "e2e-3100 licence photo unreadable";
    const holdReason = "e2e-3100 complaint under review";
    const suffix = Date.now().toString(36);

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await context.newPage();
      await login(page, "+64210000005", "/operator/identity");
      await switchLang(page, "en", "/operator/identity");

      // 1. 身份核验页：按 Worker id 找到这条待审，填理由驳回。
      const identityRow = page
        .locator("main")
        .locator("div")
        .filter({ has: page.getByRole("button", { name: "Reject" }) })
        .filter({ hasText: worker.id })
        .last();
      await expect(identityRow).toBeVisible();
      await identityRow.getByLabel("Reason for rejection").fill(identityReason);
      await identityRow.getByRole("button", { name: "Reject" }).click();
      await expect(page).toHaveURL(/\/operator\/identity\?done=rejected$/);
      await expect(page.getByRole("status")).toHaveText("Verification rejected.");

      // 2. Credentials 页：先驳回一份，再通过另一份（第二份在第一份审完后
      // 才造，夹具 id 按毫秒取，避免同一毫秒撞 id）。
      const credentialCard = (licenceNumber: string) =>
        page
          .locator("main")
          .locator("div")
          .filter({ has: page.getByRole("button", { name: "Approve" }) })
          .filter({ hasText: licenceNumber })
          .last();
      const rejectedLicence = `E2E-3100-PL-${suffix}`;
      const rejectedCredential = await submitE2eCredential(
        worker.id,
        "public-liability",
        rejectedLicence,
      );
      await page.goto("/operator/credentials");
      const rejectCard = credentialCard(rejectedLicence);
      await expect(rejectCard).toBeVisible();
      await rejectCard.getByLabel("Reason for rejection").fill(credentialReason);
      await rejectCard.getByRole("button", { name: "Reject" }).click();
      await expect(page.getByText(rejectedLicence)).toHaveCount(0);

      const approvedLicence = `E2E-3100-PV-${suffix}`;
      const approvedCredential = await submitE2eCredential(
        worker.id,
        "police-vetting",
        approvedLicence,
      );
      await page.reload();
      const approveCard = credentialCard(approvedLicence);
      await expect(approveCard).toBeVisible();
      await approveCard.getByLabel("Expiry date").fill(`${expiryYear}-06-30`);
      await approveCard.getByRole("button", { name: "Approve" }).click();
      await expect(page.getByText(approvedLicence)).toHaveCount(0);

      // 3. Worker 详情页：填原因设置「暂停删除」，再取消。
      await page.goto(`/operator/workers/${worker.id}`);
      const markButton = page.getByRole("button", { name: "Mark under investigation" });
      await expect(markButton).toBeVisible();
      await page
        .locator("form")
        .filter({ has: markButton })
        .getByLabel("Reason")
        .fill(holdReason);
      await markButton.click();
      const hold = page.getByTestId("operator-worker-identity-hold");
      await expect(
        hold.getByText("Under investigation: photo deletion paused"),
      ).toBeVisible();
      await expect(hold).toContainText(holdReason);
      await hold.getByRole("button", { name: "Remove hold" }).click();
      await expect(page.getByTestId("operator-worker-identity-hold")).toHaveCount(0);
      await expect(markButton).toBeVisible();

      // 4. 审计记录页：按 Worker 缩短 id（前 8 位 + 「…」，#3306）挑出
      //    本用例的 5 条，倒序核对。
      await page.goto("/operator/audit-log");
      await expect(
        page.getByRole("heading", { level: 1, name: "Audit log" }),
      ).toBeVisible();
      const workerShortId = `${worker.id.slice(0, 8)}…`;
      const rows = page
        .getByRole("main")
        .getByRole("row")
        .filter({ hasText: workerShortId })
        // 审核页取图会写敏感读审计（#3106），只数本用例的 5 条命令审计。
        .filter({ hasNotText: /Identity photo viewed|Credential photo viewed/ });
      await expect.poll(() => rows.count()).toBe(5);
      const expected = [
        ["Retention hold cleared", `retentionHold ${workerShortId}`, "—"],
        ["Retention hold set (under investigation)", `retentionHold ${workerShortId}`, holdReason],
        ["Credential approved", `credential ${approvedCredential.id.slice(0, 8)}…`, "—"],
        ["Credential rejected", `credential ${rejectedCredential.id.slice(0, 8)}…`, credentialReason],
        ["Identity verification rejected", `identityVerification ${verificationId.slice(0, 8)}…`, identityReason],
      ];
      for (const [index, [action, object, reason]] of expected.entries()) {
        const cells = rows.nth(index).getByRole("cell");
        await expect(cells).toHaveText([
          /\S/,
          "Operator 2",
          action,
          // 专用 Worker 没有姓名：取不到名字时显示缩短 id（#3178、#3306）。
          workerShortId,
          object,
          "Platform",
          reason,
        ]);
      }
    } finally {
      await context.close();
    }
  });

  // #3178（票面 Browser check）：审计记录页筛选。写两条不同操作人（本用例
  // 现建的两个 Worker）的记录；general 打开后两条都在且倒序、「Scope」列
  // 表头与单元格不折行；点第一条的操作人名字 → URL 带 actor=、只剩该
  // 操作人、出现一个可清除标签；点标签的 × → actor= 消失、两条都回来；
  // 下拉框选一个没有记录的动作并提交 → 筛选后的空状态，下拉框没有
  // 「Payout run」；直接开 ?action=payout.run → 列表为空、没有动作标签。
  test("审计记录页筛选：点操作人名字带上 actor 筛选、标签可清除、general 不见资金类动作（#3178）", async ({
    browser,
  }) => {
    for (const actor of [AUDIT_FILTER_ACTOR_A, AUDIT_FILTER_ACTOR_B]) {
      if ((await repo.getUser(actor.id)) === undefined) {
        await repo.createUser(actor);
      }
    }
    if ((await repo.getUserByPhone(AUDIT_FILTER_GENERAL_OPERATOR_PHONE)) === undefined) {
      await repo.createUser({
        phone: AUDIT_FILTER_GENERAL_OPERATOR_PHONE,
        role: "operator",
        operatorPermission: "general",
      });
    }
    const auditLog = new PostgresAuditLog(pool);
    await auditLog.record([
      {
        actor: { kind: "user", userId: AUDIT_FILTER_ACTOR_A.id },
        action: "worker.ban",
        subject: { type: "user", id: AUDIT_FILTER_ACTOR_B.id },
        object: { type: "user", id: AUDIT_FILTER_ACTOR_B.id },
        scopeOrganizationId: null,
        reason: "e2e-3178 A",
      },
    ]);
    // 第二条后写：occurred_at 更晚，倒序时排在前面。
    await auditLog.record([
      {
        actor: { kind: "user", userId: AUDIT_FILTER_ACTOR_B.id },
        action: "worker.unban",
        subject: { type: "user", id: AUDIT_FILTER_ACTOR_A.id },
        object: { type: "user", id: AUDIT_FILTER_ACTOR_A.id },
        scopeOrganizationId: null,
        reason: "e2e-3178 B",
      },
    ]);

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await context.newPage();
      await login(page, AUDIT_FILTER_GENERAL_OPERATOR_PHONE, "/operator/audit-log");
      await expect(
        page.getByRole("heading", { level: 1, name: "Audit log" }),
      ).toBeVisible();
      const main = page.getByRole("main");
      const ownRows = main.getByRole("row").filter({ hasText: /e2e-3178/ });
      const chips = main
        .getByRole("listitem")
        .filter({ has: page.getByRole("link", { name: /^Remove filter: / }) });
      await expect(ownRows).toHaveCount(2);
      await expect(ownRows.nth(0)).toContainText("e2e-3178 B");
      await expect(ownRows.nth(1)).toContainText("e2e-3178 A");
      // 「Scope」列表头包 whitespace-nowrap；单元格走 DataTable 截断层（truncate 含 nowrap），都只占一行（#3669）。
      const scopeHeader = main.locator("th").nth(5);
      await expect(scopeHeader).toHaveText("Scope");
      await expect(scopeHeader.locator("span.whitespace-nowrap")).toHaveCount(1);
      await expect(
        ownRows.nth(0).getByRole("cell").nth(5).locator("span.truncate"),
      ).toHaveText("Platform");

      // 点第一条的操作人名字：带上 actor=，只剩该操作人，出现一个标签。
      await ownRows
        .nth(0)
        .getByRole("link", { name: AUDIT_FILTER_ACTOR_B.displayName, exact: true })
        .click();
      await expect(page).toHaveURL(
        new RegExp(`[?&]actor=${AUDIT_FILTER_ACTOR_B.id}(?:&|$)`),
      );
      await expect(ownRows).toHaveCount(1);
      await expect(ownRows).toContainText("e2e-3178 B");
      await expect(chips).toHaveCount(1);
      await expect(chips).toContainText(`Actor: ${AUDIT_FILTER_ACTOR_B.displayName}`);

      // 点标签上的清除：actor= 消失、两条都回来、标签没了。
      await chips
        .getByRole("link", {
          name: `Remove filter: Actor: ${AUDIT_FILTER_ACTOR_B.displayName}`,
        })
        .click();
      await expect(page).toHaveURL(/\/operator\/audit-log$/);
      await expect(ownRows).toHaveCount(2);
      await expect(chips).toHaveCount(0);

      // 先按本用例专用操作人筛（主链路别处会真实写 category.create 等
      // 审计，#3103 起新建 Category 也写），再在动作下拉框选一个该操作人
      // 没有记录的动作并提交：筛选后的空状态；下拉框不列资金类动作。
      await ownRows
        .nth(0)
        .getByRole("link", { name: AUDIT_FILTER_ACTOR_B.displayName, exact: true })
        .click();
      await expect(page).toHaveURL(
        new RegExp(`[?&]actor=${AUDIT_FILTER_ACTOR_B.id}(?:&|$)`),
      );
      const actionSelect = main.getByLabel("Action", { exact: true });
      await expect(
        actionSelect.locator("option", { hasText: "Payout run" }),
      ).toHaveCount(0);
      await expect(actionSelect.locator('option[value="payout.run"]')).toHaveCount(0);
      await actionSelect.selectOption("category.create");
      await main.getByRole("button", { name: "Apply" }).click();
      await expect(page).toHaveURL(/[?&]action=category\.create(?:&|$)/);
      await expect(page).toHaveURL(
        new RegExp(`[?&]actor=${AUDIT_FILTER_ACTOR_B.id}(?:&|$)`),
      );
      await expect(main.getByText("No records match the filters")).toBeVisible();
      await expect(chips).toHaveCount(2);
      await expect(chips).toContainText([
        `Actor: ${AUDIT_FILTER_ACTOR_B.displayName}`,
        "Action: Category created",
      ]);

      // general 直接开 ?action=payout.run：列表为空、没有动作标签。
      await page.goto("/operator/audit-log?action=payout.run");
      await expect(main.getByText("No audit records")).toBeVisible();
      await expect(main.locator("tbody tr").filter({ hasText: /e2e-3178/ })).toHaveCount(0);
      await expect(chips).toHaveCount(0);
      await expect(actionSelect).toHaveValue("");
    } finally {
      await context.close();
    }
  });

  // #3421（#3343 拆 2/3，范围 A：只拦加价，ADR 0010）：本场自建 Organization
  //（专用管理员 + 不设 paymentLimitCents 的专用 Member），以组织名义
  // 发一张 open 单。管理员的改价卡里没有「加价需要由有付款
  // 权限的成员操作」提示；Member 打开同一张单，改价输入框下方有且只有一条
  // 提示。两人都打收款实例（E2E_PAYMENT_BASE_URL，写法同
  // price-change-cancel-refund / top-up-walkthrough）：主服务收款开关关着，
  // 加价会先被「加价未开放」拦（拦截顺序同 action：收款开关先于权限），
  // 走不到无权限这条客户端分支。收款实例上 Member 填 150 时要看到无权限
  // 错误文案（paymentNotAuthorized）、提交禁用；管理员填 150 时提交可用、
  // 没有这条错误。降价与取消照常：降到 NZ$110 后价格区按新价更新，取消
  // 确认后徽章变 Cancelled。
  test("详情页：无额度的 Organization Member 看到「加价需要由有付款权限的成员操作」，加价禁提交，降价与取消照常；管理员无提示（#3421）", async ({
    browser,
  }) => {
    await repo.createUser({
      phone: NO_LIMIT_ORG_ADMIN_PHONE,
      role: "requester",
      displayName: "E2E No-limit Org Admin",
    });
    await repo.createUser({
      phone: NO_LIMIT_ORG_MEMBER_PHONE,
      role: "requester",
      displayName: "E2E No-limit Member",
    });
    const admin = (await repo.getUserByPhone(NO_LIMIT_ORG_ADMIN_PHONE))!;
    const member = (await repo.getUserByPhone(NO_LIMIT_ORG_MEMBER_PHONE))!;
    // NZBN 用 9429034210xxx 段，不与 seedE2eOrganization 的 9429035681 段撞。
    const organization = await repo.createOrganizationWithAdmin(
      {
        name: "E2E No-limit Org Ltd",
        nzbn: "9429034210001",
        createdAt: new Date(),
      },
      admin.id,
    );
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    const title = "E2E no-limit member reprice job";
    const job = await publishE2eJob(organization.id, title);
    const detailPath = `/requester/jobs/${job.id}`;
    const hintText =
      "Raising the price needs to be done by a member with permission to pay";
    const notAuthorizedText =
      "You don't have permission to use the Organization's payment method to raise the price.";
    const paymentBaseUrl = process.env.E2E_PAYMENT_BASE_URL;
    if (paymentBaseUrl === undefined) {
      throw new Error(
        "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
      );
    }

    // 管理员：改价卡和价格输入框都在且唯一，没有提示；加价到 NZ$150
    // 时提交可用、没有无权限错误（只填不提交）。
    const adminContext = await browser.newContext({
      baseURL: paymentBaseUrl,
    });
    try {
      const adminPage = await adminContext.newPage();
      await login(adminPage, NO_LIMIT_ORG_ADMIN_PHONE, detailPath);
      await expect(
        adminPage.getByRole("heading", { name: "Change price or cancel" }),
      ).toHaveCount(1);
      await expect(adminPage.getByLabel("New job price")).toHaveCount(1);
      await expect(
        adminPage.getByText(hintText, { exact: true }),
      ).toHaveCount(0);
      const adminUpdateButton = adminPage.getByRole("button", {
        name: "Update price",
      });
      await adminPage.getByLabel("New job price").fill("150");
      await expect(adminUpdateButton).toBeEnabled();
      await expect(
        adminPage.getByText(notAuthorizedText, { exact: true }),
      ).toHaveCount(0);
    } finally {
      await adminContext.close();
    }

    const memberContext = await browser.newContext({
      baseURL: paymentBaseUrl,
    });
    try {
      const page = await memberContext.newPage();
      await login(page, NO_LIMIT_ORG_MEMBER_PHONE, detailPath);
      await expect(
        page.getByRole("heading", { name: "Change price or cancel" }),
      ).toBeVisible();
      // 提示常驻：输入原价时就显示，只有一条。
      await expect(page.getByText(hintText, { exact: true })).toHaveCount(1);
      await expect(page.getByText(hintText, { exact: true })).toBeVisible();

      // 加价（高于原价 NZ$120）：收款开着，拦下它的只有无权限这条客户端
      // 分支——显示无权限错误、提交禁用。
      const updateButton = page.getByRole("button", { name: "Update price" });
      await page.getByLabel("New job price").fill("150");
      await expect(
        page.getByText(notAuthorizedText, { exact: true }),
      ).toBeVisible();
      await expect(updateButton).toBeDisabled();

      // 降价到 NZ$110：提交后价格明细按新价更新（取消确认框里也有
      // Job price 行，取 .first() 的价格明细那行）。
      await page.getByLabel("New job price").fill("110");
      await expect(updateButton).toBeEnabled();
      await updateButton.click();
      await expect(
        page.getByText("Job price", { exact: true }).first().locator(".."),
      ).toContainText("NZ$110.00");

      // 取消：二次确认后徽章变 Cancelled（先等退款卡出现，确认提交
      // 回合已完成，再 goto 断言徽章）。
      await page.getByRole("button", { name: "Cancel job" }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Cancel job" }).click();
      // #3702 起降过价的单还多一张「降价退款」卡：改按退款卡的 h2 定位。
      await expect(
        page.getByRole("heading", { name: "Refund processing", exact: true }),
      ).toBeVisible();
      await expectJobStatus(page, job.id, "Cancelled");
    } finally {
      await memberContext.close();
    }
  });

  // #3364（#3299）：工人「我的单」、收入页、发单方列表与详情（job-access）
  // 改为按工人 / 按 Job 读 Assignment，不再整表读取。现建一个 Requester
  // 与两个 Worker（不弄脏共享账号的单数与金额）：A 抢一张、抢后开工前
  // 放弃一张（只剩 withdrawn 旧行），B 抢一张。断言每个页面只出现本人 /
  // 本单的数据，状态与整表读取时一致。
  test("按工人 / 按 Job 读 Assignment：我的单、收入页只列本人，发单方列表与详情状态不变（#3364）", async ({
    browser,
  }) => {
    const requester = await repo.createUser({
      phone: "+642100033640",
      role: "requester",
    });
    const workerA = await repo.createUser({
      phone: "+642100033641",
      role: "worker",
    });
    const workerB = await repo.createUser({
      phone: "+642100033642",
      role: "worker",
    });
    const jobA = await publishE2eJob(requester.id, "E2E 3364 job of worker A");
    const jobB = await publishE2eJob(requester.id, "E2E 3364 job of worker B");
    const jobAbandoned = await publishE2eJob(
      requester.id,
      "E2E 3364 job abandoned by A",
    );
    await grab(workerA.id, jobA.id);
    await grab(workerB.id, jobB.id);
    const abandoned = await grab(workerA.id, jobAbandoned.id);
    await abandon(workerA.id, abandoned.id);

    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const requesterContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      // 1. Worker A「我的单」：进行中只有 jobA，已放弃那张在 Completed
      //    下显示 Withdrawn；B 的单不出现。
      const workerPage = await workerContext.newPage();
      await login(workerPage, "+642100033641", "/worker/assignments");
      await expect(
        workerPage.getByRole("heading", { name: "My assignments" }),
      ).toBeVisible();
      await expect(workerPage.getByText(jobA.title)).toBeVisible();
      await expect(workerPage.getByText(jobAbandoned.title)).toBeVisible();
      await expect(workerPage.getByText("Withdrawn")).toBeVisible();
      await expect(workerPage.getByText(jobB.title)).toHaveCount(0);

      // 2. Worker A 收入页：按单列表只有 jobA 一行（Locked NZ$120.00），
      //    锁定合计就是这一张；B 的单与已放弃的单都不出现。
      await workerPage.goto("/worker/earnings");
      const rows = workerPage
        .getByRole("table")
        .first()
        .getByRole("row")
        .filter({ hasText: "E2E 3364" });
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText(jobA.title);
      await expect(rows.first()).toContainText("Locked");
      await expect(workerPage.getByText(jobB.title)).toHaveCount(0);

      // 3. Requester 列表：三张单都在，状态按各自 Assignment 推出——
      //    A、B 的单 Worker assigned，放弃那张回到 Waiting for a worker。
      const requesterPage = await requesterContext.newPage();
      await login(requesterPage, "+642100033640", "/requester/jobs");
      const rowOf = (title: string) =>
        requesterPage
          .getByRole("table")
          .getByRole("row")
          .filter({ hasText: title });
      await expect(rowOf(jobA.title)).toContainText("Worker assigned");
      await expect(rowOf(jobB.title)).toContainText("Worker assigned");
      await expect(rowOf(jobAbandoned.title)).toContainText(
        "Waiting for a worker",
      );

      // 4. 详情页（经 job-access 只读这张单的 Assignment）：jobB 状态签
      //    Worker assigned，有「This worker」卡片。
      const response = await requesterPage.goto(`/requester/jobs/${jobB.id}`);
      expect(response?.status()).toBe(200);
      await expect(
        requesterPage.getByRole("heading", { level: 1 }),
      ).toContainText(jobB.title);
      await expect(requesterPage.getByText("Worker assigned").first()).toBeVisible();
      await expect(requesterPage.getByText("This worker", { exact: true })).toBeVisible();
    } finally {
      await workerContext.close();
      await requesterContext.close();
    }
  });

  // #3795（CAN-025/CAN-042，票面 Browser check）：无人抢单、到点过期的单，
  // general Operator 打开运营工单详情，「事件记录」多出「已过期」与过期
  // 退款两行，相关人都是系统；退款行金额等于这张单资金流水里三条退款分录
  //（Refund Secured Amount / Refund Service Fee / Refund Payment Fee）的
  // 合计；切到 zh-CN 两行显示中文。退款派发状态随 Stripe 桩而定，这里只
  // 断言金额，状态文案由路由单测覆盖。放在主链路最后：advanceRefunds()
  // 扫整个库，不影响前面步骤的断言。Requester 与 Operator 都用本步骤专用
  // 号（…3795x），整场唯一。
  test("运营工单事件记录：无人抢单过期的单显示「已过期」与过期退款两行，相关人为系统、金额等于三条退款分录合计，中英文案（#3795）", async ({
    browser,
  }) => {
    const requester = await repo.createUser({
      phone: "+642100037950",
      role: "requester",
    });
    await repo.createUser({
      phone: "+642100037951",
      role: "operator",
      operatorPermission: "general",
    });
    const job = await publishE2eJob(
      requester.id,
      "E2E 3795 nobody-grabbed expired job",
    );
    await moveJobStartToPast(job.id);
    await advanceRefunds();
    expect((await repo.getJob(job.id))?.status).toBe("expired");

    const refundMemos = [
      "Refund Secured Amount",
      "Refund Service Fee",
      "Refund Payment Fee",
    ];
    const refunds = (await repo.listLedgerEntriesForJobs([job.id])).filter(
      (entry) => refundMemos.includes(entry.memo),
    );
    expect(refunds.map((entry) => entry.memo).sort()).toEqual(
      [...refundMemos].sort(),
    );
    const refundTotal = assertCents(
      refunds.reduce((sum, entry) => sum + entry.amount, 0),
    );

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      viewport: { width: 1280, height: 800 },
    });
    try {
      const page = await context.newPage();
      const jobPath = `/operator/jobs/${job.id}`;
      await login(page, "+642100037951", jobPath);
      const expectRows = async (
        lang: Lang,
        heading: string,
        labels: [string, string],
        system: string,
      ) => {
        const table = page
          .getByRole("heading", { level: 2, name: heading, exact: true })
          .locator("..")
          .getByRole("table");
        const rows = table.locator("tbody tr");
        // 没有 Grab 过：表里只有过期两行。
        await expect(rows.locator("td:nth-child(1)")).toHaveText(labels);
        await expect(rows.locator("td:nth-child(3)")).toHaveText([
          system,
          system,
        ]);
        await expect(rows.nth(0).locator("td:nth-child(4)")).toHaveText("—");
        await expect(rows.nth(1).locator("td:nth-child(4)")).toContainText(
          formatNzd(refundTotal, lang),
        );
      };
      await switchLang(page, "en", jobPath);
      await expectRows("en", "Events", ["Expired", "Expired refund"], "System");
      await switchLang(page, "zh-CN", jobPath);
      await expectRows("zh-CN", "事件记录", ["已过期", "过期退款"], "系统");
    } finally {
      await context.close();
    }
  });

  // 发单方 Job 详情「已过期（未付款）」Variation 卡片（#3761）：写库的推进
  // 规则在 #3762，这里按议题的 Browser check 直接把最后一条 Variation 的
  // status 改成 expiredUnpaid 造数据（同 backdateLatestVariation 只改
  // jsonb 最后一项）。断言 #variation 恰好一处、显示状态名与说明、区块里
  // 没有任何表单 / 按钮 / 链接、也没有「已拒绝」，中英文各一遍。Requester
  // 与 Worker 用本步骤专用号（…3761x），整场唯一。
  test("发单方 Job 详情：最后一条 Variation 已过期（未付款）时显示状态名与说明、无操作按钮，中英文案（#3761）", async ({
    browser,
  }) => {
    const requester = await repo.createUser({
      phone: "+642100037610",
      role: "requester",
    });
    const worker = await repo.createUser({
      phone: "+642100037611",
      role: "worker",
    });
    const job = await publishE2eJob(
      requester.id,
      "E2E 3761 expired unpaid variation job",
    );
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await proposeVariation(worker.id, assignment.id, {
      amount: 4500,
      note: "Two extra wardrobe rails.",
    });
    const result = await pool.query(
      `update assignments set variations = jsonb_set(
         variations,
         array[(jsonb_array_length(variations) - 1)::text, 'status'],
         '"expiredUnpaid"'::jsonb
       )
       where id = $1 and jsonb_array_length(variations) > 0`,
      [assignment.id],
    );
    expect(result.rowCount).toBe(1);

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      viewport: { width: 1280, height: 800 },
    });
    try {
      const page = await context.newPage();
      const jobPath = `/requester/jobs/${job.id}`;
      await login(page, "+642100037610", `${jobPath}#variation`);
      const expectExpiredCard = async (texts: {
        heading: string;
        status: string;
        body: string;
        rejected: string;
      }) => {
        const section = page.locator("#variation");
        await expect(section).toHaveCount(1);
        await expect(
          section.getByRole("heading", { name: texts.heading }),
        ).toBeVisible();
        await expect(section.getByText("NZ$45.00")).toBeVisible();
        await expect(
          section.getByText(texts.status, { exact: true }),
        ).toBeVisible();
        await expect(
          section.getByText(texts.body, { exact: true }),
        ).toBeVisible();
        await expect(section.getByText(texts.rejected)).toHaveCount(0);
        await expect(section.locator("form")).toHaveCount(0);
        await expect(section.getByRole("button")).toHaveCount(0);
        await expect(section.getByRole("link")).toHaveCount(0);
      };
      await switchLang(page, "en", `${jobPath}#variation`);
      await expectExpiredCard({
        heading: "Variation from the worker",
        status: "Expired (unpaid)",
        body: "This Variation expired because it wasn't paid for in time.",
        rejected: "Rejected",
      });
      await switchLang(page, "zh-CN", `${jobPath}#variation`);
      await expectExpiredCard({
        heading: "工人提出的 Variation",
        status: "已过期（未付款）",
        body: "因未在期限内付款，该 Variation 已过期",
        rejected: "已拒绝",
      });
    } finally {
      await context.close();
    }
  });

  // 付款页 Variation 补付失效提示按原因分开（#3894，#3762 后续）：只有
  // Variation 真的 expiredUnpaid 时正文才写「已过期（未付款）」，其余失效
  // 原因（这里用金额对不上造 stale；#3725 停在页面上时 PI 被取消的客户端
  // 路径）给宽泛正文。打收款实例（E2E_PAYMENT_BASE_URL）：主服务收款关着，
  // loader 不问网关、造不出 stale。PI 直接在外部服务桩上建
  //（POST /v1/payment_intents，routeStripePaymentIntents）：stale 两笔故意
  // 建成 1 分钱（≠ 补付合计，topUpIntentUsable 判不能付）；客户端路径那笔
  // 金额对得上、照常下发 client secret，Stripe.js 换成最小桩（写法同
  // top-up-expired.spec），confirmPayment 回 canceled 的失效错误。Variation
  // 直接改 jsonb 造（同上一步 #3761）：A 单两条——[0] expiredUnpaid、
  // [1] pending，各挂一笔 pending 的 Top-up；B 单一条 pending。账号用
  // 本步骤专用号（…3894x），整场唯一。
  test("付款页：Variation 补付失效时只有真的到期未付款才写「已过期（未付款）」，其余原因与 #3725 客户端路径显示宽泛正文，中英文案（#3894）", async ({
    browser,
  }) => {
    const paymentBaseUrl = process.env.E2E_PAYMENT_BASE_URL;
    const stubUrl = process.env.EXTERNAL_API_STUB_URL;
    if (paymentBaseUrl === undefined || !stubUrl) {
      throw new Error(
        "e2e 缺少 E2E_PAYMENT_BASE_URL / EXTERNAL_API_STUB_URL：应由 npm run e2e（e2e/run.ts）注入",
      );
    }
    const requesterPhone = "+642100038940";
    const requester = await repo.createUser({
      phone: requesterPhone,
      role: "requester",
    });
    const workerA = await repo.createUser({
      phone: "+642100038941",
      role: "worker",
    });
    const workerB = await repo.createUser({
      phone: "+642100038942",
      role: "worker",
    });
    const jobA = await publishE2eJob(requester.id, "E2E 3894 stale variation job");
    const jobB = await publishE2eJob(
      requester.id,
      "E2E 3894 client-path variation job",
    );
    const assignmentA = await grabAndCheckIn(workerA.id, jobA.id);
    const assignmentB = await grabAndCheckIn(workerB.id, jobB.id);
    await proposeVariation(workerA.id, assignmentA.id, {
      amount: 2000,
      note: "Extra green waste bags.",
    });
    await proposeVariation(workerB.id, assignmentB.id, {
      amount: 3000,
      note: "Replace the washer.",
    });
    // A 单：[0] 改 expiredUnpaid，再追加一条 pending 的 [1]。
    const updated = await pool.query(
      `update assignments set variations = jsonb_build_array(
         jsonb_set(variations->0, '{status}', '"expiredUnpaid"'::jsonb),
         variations->0
       )
       where id = $1 and jsonb_array_length(variations) = 1`,
      [assignmentA.id],
    );
    expect(updated.rowCount).toBe(1);

    const createStubIntent = async (
      jobId: string,
      topUpId: string,
      amount: number,
    ): Promise<string> => {
      const response = await fetch(`${stubUrl}/v1/payment_intents`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          amount: String(amount),
          currency: "nzd",
          "metadata[jobId]": jobId,
          "metadata[topUpId]": topUpId,
        }).toString(),
      });
      expect(response.status).toBe(200);
      const intent = (await response.json()) as { id: string };
      return intent.id;
    };
    const pendingTopUp = async (
      jobId: string,
      assignmentId: string,
      variationIndex: number,
      amount: number,
      usable: boolean,
    ): Promise<string> => {
      const topUp = await repo.savePendingTopUp({
        jobId,
        kind: "variation",
        assignmentId,
        variationIndex,
        amount: assertCents(amount),
        fee: assertCents(100),
      });
      const total = topUp.amount + topUp.fee + topUp.paymentFee;
      await repo.setTopUpPaymentIntent(
        topUp.id,
        await createStubIntent(jobId, topUp.id, usable ? total : 1),
      );
      return topUp.id;
    };
    const expiredTopUp = await pendingTopUp(
      jobA.id,
      assignmentA.id,
      0,
      2000,
      false,
    );
    const genericTopUp = await pendingTopUp(
      jobA.id,
      assignmentA.id,
      1,
      2000,
      false,
    );
    const clientTopUp = await pendingTopUp(
      jobB.id,
      assignmentB.id,
      0,
      3000,
      true,
    );

    const texts = {
      en: {
        title: "This top-up is no longer valid",
        expired:
          "This top-up can no longer be paid. The Variation has expired (unpaid).",
        generic:
          "This top-up can no longer be paid. Go back to the job to see its current status.",
        expiredFragment: "expired (unpaid)",
        payNow: "Pay now",
        backToJob: "Back to the Job",
      },
      "zh-CN": {
        title: "这笔补付已失效",
        expired: "这笔补付已无法付款。该 Variation 已过期（未付款）。",
        generic: "这笔补付已无法付款。请回到工单详情页查看当前状态。",
        expiredFragment: "已过期（未付款）",
        payNow: "立即支付",
        backToJob: "回到工单详情",
      },
    } as const;

    const context = await browser.newContext({
      baseURL: paymentBaseUrl,
      viewport: { width: 1280, height: 800 },
    });
    try {
      const page = await context.newPage();
      await page.route("https://js.stripe.com/**", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/javascript; charset=utf-8",
          body: `
window.Stripe = function () {
  function makeElement() {
    return { mount: function () {}, on: function () {}, off: function () {}, update: function () {}, destroy: function () {} };
  }
  var elements = { create: function () { return makeElement(); }, on: function () {}, off: function () {}, update: function () {}, destroy: function () {} };
  return {
    elements: function () { return elements; },
    createToken: function () {},
    createPaymentMethod: function () {},
    confirmCardPayment: function () {},
    confirmPayment: function () {
      return Promise.resolve({
        error: {
          type: "invalid_request_error",
          code: "payment_intent_unexpected_state",
          message: "This PaymentIntent could not be confirmed because it has been canceled.",
          payment_intent: { id: "pi_e2e_stub", status: "canceled" },
        },
      });
    },
  };
};
`,
        }),
      );
      const expiredPath = `/requester/jobs/${jobA.id}/pay?topUp=${expiredTopUp}`;
      const genericPath = `/requester/jobs/${jobA.id}/pay?topUp=${genericTopUp}`;
      const clientPath = `/requester/jobs/${jobB.id}/pay?topUp=${clientTopUp}`;
      await login(page, requesterPhone, expiredPath);
      // 失效提示：按标题过滤出唯一一条 alert，再断言正文。
      const staleAlert = (lang: keyof typeof texts) =>
        page.getByRole("alert").filter({ hasText: texts[lang].title });

      for (const lang of ["en", "zh-CN"] as const) {
        const t = texts[lang];
        // 1. Variation 已 expiredUnpaid：正文写「已过期（未付款）」，没有
        //    付款按钮。
        await switchLang(page, lang, expiredPath);
        await expect(staleAlert(lang)).toHaveCount(1);
        await expect(
          staleAlert(lang).getByText(t.expired, { exact: true }),
        ).toBeVisible();
        await expect(page.getByRole("button", { name: t.payNow })).toHaveCount(
          0,
        );

        // 2. Variation 仍 pending、补付因金额对不上失效：宽泛正文，不写
        //    「已过期（未付款）」。
        await page.goto(genericPath);
        await expect(staleAlert(lang)).toHaveCount(1);
        await expect(
          staleAlert(lang).getByText(t.generic, { exact: true }),
        ).toBeVisible();
        await expect(page.getByText(t.expiredFragment)).toHaveCount(0);
        await expect(page.getByRole("button", { name: t.payNow })).toHaveCount(
          0,
        );

        // 3. #3725 客户端路径：加载时可付，点付款后桩回 canceled 的失效
        //    错误——宽泛正文与回详情链接，不写「已过期（未付款）」，也不
        //    甩 Stripe 原文。
        await page.goto(clientPath);
        await expect(staleAlert(lang)).toHaveCount(0);
        await page.getByRole("button", { name: t.payNow }).click();
        await expect(staleAlert(lang)).toHaveCount(1);
        await expect(
          staleAlert(lang).getByText(t.generic, { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("link", { name: t.backToJob }),
        ).toHaveAttribute("href", `/requester/jobs/${jobB.id}`);
        await expect(page.getByText(t.expiredFragment)).toHaveCount(0);
        await expect(
          page.getByText("could not be confirmed because it has been canceled"),
        ).toHaveCount(0);
      }
    } finally {
      await context.close();
    }
  });
});
