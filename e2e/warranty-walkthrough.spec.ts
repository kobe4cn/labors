// 质保走通检查（#1490，#1483 拆 6/6）：三方从各自的导航入口出发把质保的
// 两条流程各走一遍。流程一：Requester 发起、原 Worker 接受并提交返修、
// Requester 确认；流程二：原 Worker 拒绝、财务 Operator 另派、新 Worker 提交、
// Requester 确认。除登录（/login）外全程只用导航和页面点击：登录后把 page.goto
// 换成直接抛错的函数，写成 goto 会当场红。
//
// 每一步（一个稳定的状态）在两种宽度下各从该宽度的导航入口进一次、核对一遍
// 状态、截一张整页 en 截图（票面验收 3；文件名
// test-results/warranty-1490-<流程>-<序号>-<角色>-<描述>-{desktop|390}-en.png）。
// 动作只在主宽度做（流程一 1280、流程二 390）：两种宽度的入口都走到了，表单
// 提交一边走了一条流程；先截另一宽度再回主宽度，同一步的两种宽度才是同一个
// 状态。动作之后的结果由下一步从导航重新进来核对（确认已经落库，不只是当前
// 页的即时反馈）。
//
// 自成一个文件，不并进 main-flow.spec.ts：那边是一条共用种子账号的串行链，
// 这里用自己的账号和 Job，不依赖也不改动那条链的状态。造数（发布、验收）走
// flow.ts 的夹具；Claim 的发起、接受、拒绝、提交、另派、确认一律走界面，不用
// raiseWarrantyClaim 那几个命令夹具。流程二确认后 Requester 详情页不显示
// 返修费，返修费按账本入账断言（#1490 的 sandcastle:decided 评论）。
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

import type { Job } from "../app/core/ports";
import { pool, repo, warrantyClaims } from "./support/db";
import { cardOf, cell, rowsOf } from "./support/detail-rows";
import {
  acceptAssignment,
  grabAndCheckIn,
  PLACEHOLDER_PHOTO,
  publishE2eJob,
  submitEvidence,
} from "./support/flow";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { pngSize } from "./support/job-map";
import { fullPageScreenshot } from "./support/screenshot";

type Viewport = { width: number; height: number };

const DESKTOP: Viewport = { width: 1280, height: 720 };
const MOBILE: Viewport = { width: 390, height: 844 };

/** 票面指定的两台手机（#2925）：各检查返修表单与提交后的卡片。DPR 按
 *  真机（393×852@3、412×915@2.625），出图尺寸按视口 × DPR 断言。 */
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

/**
 * 本文件独有的账号（号码段 …171–174）：发码有 60 秒 / 号码的限频，种子账号在
 * 同一轮里刚被别的文件登录过时会限着。id 起成可读的：财务另派时要在文本框
 * 里手填 Worker id。质保的运营页名字按 displayName → 种子预置名 → id
 * 本身取（#1536，#1690）：这几个账号没有 displayName、也不在预置账号的
 * 名字表里，运营页上显示 id 本身。
 */
const ACCOUNTS = {
  requester: { id: "requester-1490", phone: "+64210000171", role: "requester" },
  workerA: { id: "worker-1490-a", phone: "+64210000172", role: "worker" },
  workerB: { id: "worker-1490-b", phone: "+64210000173", role: "worker" },
  operator: {
    id: "operator-1490-finance",
    phone: "+64210000174",
    role: "operator",
    // 另派只有财务能提交；普通运营看得到队列，但看不到表单。
    operatorPermission: "finance",
  },
} as const;

const RAISE = "Request a Warranty Claim";
const CONFIRM = "Confirm repair is done";
const REPAIR_FEE = 5000;
const JOB_TITLE = {
  flow1: "E2E warranty walkthrough flow 1 job",
  flow2: "E2E warranty walkthrough flow 2 job",
} as const;
type Flow = keyof typeof JOB_TITLE;

/** Requester：导航「My jobs」（窄屏文字是「Jobs」）→ Job 列表页。 */
async function openRequesterJobs(page: Page): Promise<void> {
  await clickNav(page, /^Requester (main|mobile) navigation$/, /^(My jobs|Jobs)$/);
  await expect(page).toHaveURL(/\/requester\/jobs$/);
}

/** Requester：Job 列表页里点 Job 标题进详情。 */
async function openRequesterJob(page: Page, job: Job): Promise<void> {
  await openRequesterJobs(page);
  // 桌面表格和手机卡片各有一个标题链接，隐藏的那份不计入 getByRole。
  const title = page.getByRole("link", { name: job.title, exact: true });
  await expect(title).toHaveCount(1);
  await title.click();
  await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
}

/** Worker：导航「Assignments」→ 工单列表（底栏和桌面是同一个导航）。 */
async function openWorkerAssignments(page: Page): Promise<void> {
  await clickNav(page, /^Worker main navigation$/, /^Assignments$/);
  await expect(page).toHaveURL(/\/worker\/assignments$/);
}

/** Worker：列表里点这张 Assignment 的卡片进详情。 */
async function openWorkerAssignment(
  page: Page,
  assignmentId: string,
): Promise<void> {
  await openWorkerAssignments(page);
  const card = page.locator(`a[href="/worker/assignments/${assignmentId}"]`);
  await expect(card).toHaveCount(1);
  await card.click();
  await expect(page).toHaveURL(new RegExp(`/worker/assignments/${assignmentId}$`));
}

/** Worker：列表「Repairs」分组里点这张返修单的卡片进返修单页。 */
async function openWorkerRepair(page: Page, claimId: string): Promise<void> {
  await openWorkerAssignments(page);
  const card = section(page, "Repairs").locator(
    `a[href="/worker/warranty-repairs/${claimId}"]`,
  );
  await expect(card).toHaveCount(1);
  await card.click();
  await expect(page).toHaveURL(
    new RegExp(`/worker/warranty-repairs/${claimId}$`),
  );
}

/**
 * 财务 Operator：侧栏「Warranty claims」→ 队列。窄屏（lg 以下）侧栏收起，
 * 先点 ☰ 展开（展开后它的标签变成 Collapse sidebar）；宽屏没有这个按钮。
 */
async function openOperatorClaims(page: Page): Promise<void> {
  const expand = page.getByRole("button", {
    name: "Expand sidebar",
    exact: true,
  });
  if ((await expand.count()) > 0) {
    await expand.click();
    await expect(
      page.getByRole("button", { name: "Collapse sidebar", exact: true }),
    ).toHaveCount(1);
  }
  await clickNav(page, /^Operator main navigation$/, /^Warranty claims$/);
  await expect(page).toHaveURL(/\/operator\/warranty-claims$/);
}

/** Operator 队列里这张 Job 的那一行（按 Job 标题过滤；恰好一行由调用方断言）。 */
function claimQueueRow(page: Page, job: Job): Locator {
  return page.locator("table tbody tr").filter({ hasText: job.title });
}

/**
 * Operator 队列里这张 Job 那一行的状态格。列位置按表头「Status」找，不写死
 * 下标；行恰好一行之后表头已经在页面上。
 */
async function claimQueueStatus(page: Page, job: Job): Promise<Locator> {
  const row = claimQueueRow(page, job);
  await expect(row).toHaveCount(1);
  const headers = await page.locator("table thead th").allTextContents();
  const index = headers.findIndex((text) => text.trim() === "Status");
  expect(index, `队列表头里没有 Status 列：${headers.join(" | ")}`).toBeGreaterThan(
    -1,
  );
  return row.locator("td").nth(index);
}

/**
 * Operator：队列里点 Job 标题进这张 Claim 的详情。view "all" 时先点
 * 「全部」筛选再找行（#2950：closed 等队列外状态只在全部视图有行；筛选是
 * GET 链接，点了才导航，不输网址）。
 */
async function openOperatorClaim(
  page: Page,
  job: Job,
  claimId: string,
  view: "queue" | "all" = "queue",
): Promise<void> {
  await openOperatorClaims(page);
  if (view === "all") {
    const all = page
      .getByRole("navigation", { name: "Filter warranty claims" })
      .getByRole("link", { name: "All", exact: true });
    await expect(all).toHaveCount(1);
    await Promise.all([page.waitForURL(/\?view=all$/), all.click()]);
  }
  const title = claimQueueRow(page, job).getByRole("link", {
    name: job.title,
    exact: true,
  });
  await expect(title).toHaveCount(1);
  await title.click();
  // 全部视图的行带 ?from=all（#2983）：详情页照它把返回链接带回 ?view=all。
  await expect(page).toHaveURL(
    new RegExp(
      `/operator/warranty-claims/${claimId}${view === "all" ? "\\?from=all" : ""}$`,
    ),
  );
  if (view === "all") {
    const back = page.getByRole("link", { name: "Back to warranty claims" });
    await expect(back).toHaveCount(1);
    await expect(back).toHaveAttribute(
      "href",
      "/operator/warranty-claims?view=all",
    );
  }
}

/**
 * 事件记录里另派返修的两行（#3671）：区块标题圈定卡片；桌面（≥768）是
 * 四列表格、手机是 ul li 列表（md 断点切换，walkthrough 两个宽度各验一
 * 遍）。文案按单元格精确匹配——zh 里「提交返修」是「另派 Worker 提交
 * 返修」的子串，统一精确匹配不靠包含。相关人是财务 Operator 与新
 * Worker（这两个账号没有 displayName，页面显示 id），提交行排在另派行
 * 之后。
 */
async function expectOperatorReassignEvents(page: Page): Promise<void> {
  const card = page
    .getByRole("heading", { level: 2, name: "Events", exact: true })
    .locator("..");
  await expect(card).toHaveCount(1);
  const desktop = (page.viewportSize()?.width ?? 0) >= 768;
  const rows = desktop
    ? card.getByRole("table").locator("tbody tr")
    : card.locator("ul > li");
  const rowCount = await rows.count();
  const labels: string[] = [];
  for (let index = 0; index < rowCount; index += 1) {
    labels.push(
      desktop
        ? ((await rows.nth(index).locator("td").first().innerText()) ?? "")
        : ((await rows.nth(index).locator("p").first().innerText()) ?? ""),
    );
  }
  // 两行各恰好一次（先数行数再断言内容，否定/计数断言不空过，#1101）。
  expect(labels.filter((text) => text === "Repair reassigned")).toHaveLength(1);
  expect(
    labels.filter((text) => text === "Reassigned repair submitted"),
  ).toHaveLength(1);
  const assigned = labels.indexOf("Repair reassigned");
  const submitted = labels.indexOf("Reassigned repair submitted");
  expect(submitted).toBeGreaterThan(assigned);
  if (desktop) {
    // 列序：事件(0) 时间(1) 相关人(2) 详情(3)。
    await expect(
      rows.nth(assigned).locator("td").nth(2),
    ).toHaveText("operator-1490-finance");
    await expect(
      rows.nth(submitted).locator("td").nth(2),
    ).toHaveText("worker-1490-b");
  } else {
    // 手机列表：相关人在 dl 的 dd 里。
    await expect(
      rows.nth(assigned).getByText("operator-1490-finance", { exact: true }),
    ).toHaveCount(1);
    await expect(
      rows.nth(submitted).getByText("worker-1490-b", { exact: true }),
    ).toHaveCount(1);
  }
}

/** 列表页里标题为 title 的分组（<section> 里一个 h2）。 */
function section(page: Page, title: string): Locator {
  return page.locator("section").filter({
    has: page.getByRole("heading", { name: title, exact: true }),
  });
}

/** Requester Job 详情页的质保区块（h2「Warranty」的父元素）和其中的 Claim。 */
function requesterWarranty(page: Page) {
  const card = cardOf(page, "Warranty");
  return { card, claims: card.getByRole("listitem") };
}

/**
 * 断言某一块里的按钮恰好是这些（本文件里名称互不相同，不比顺序）：先断言
 * 总数，再逐个断言恰好一个。names 为空即「这一块没有按钮」。
 */
async function expectButtons(scope: Locator, names: readonly string[]) {
  // input[type=file] 在 Chromium 的无障碍树里也是 button 角色（#2925：返修
  // 表单带照片控件后才出现在这个卡片里），不是可点的动作按钮：数按钮总数
  // 时与「是 <button> 元素」取交集排除掉；逐名断言不受影响（照片控件的
  // 可访问名是字段标签，与动作按钮不同名）。
  await expect(
    scope.getByRole("button").and(scope.locator("button")),
  ).toHaveCount(names.length);
  for (const name of names) {
    await expect(scope.getByRole("button", { name, exact: true })).toHaveCount(
      1,
    );
  }
}

/**
 * Requester 详情页：质保区块里只有这一条 Claim，状态、说明和按钮如下。
 * hasRaiseForm 为真时发起表单（输入框 + 发起按钮）同时还在。否定断言
 * 「没有发起表单」之前先断言区块和 Claim 各恰好一个；本文件用到的场景都
 * 还在质保期内，顺带断言「质保已结束」提示不在（#1699：另派进行中只挡
 * 表单，不算结束）。
 */
async function expectRequesterClaim(
  page: Page,
  description: string,
  status: string,
  buttons: readonly string[],
  hasRaiseForm: boolean,
): Promise<void> {
  const { card, claims } = requesterWarranty(page);
  await expect(card).toHaveCount(1);
  await expect(claims).toHaveCount(1);
  await expect(claims.getByText(status, { exact: true })).toHaveCount(1);
  await expect(claims.getByText(description, { exact: true })).toHaveCount(1);
  await expectButtons(card, [...buttons, ...(hasRaiseForm ? [RAISE] : [])]);
  await expect(page.getByLabel("What needs fixing", { exact: true })).toHaveCount(
    hasRaiseForm ? 1 : 0,
  );
  await expect(card.getByText("The warranty period has ended.")).toHaveCount(0);
}

/** Requester 详情页：还在质保期内、没有 Claim，只有发起表单。 */
async function expectRaiseForm(page: Page): Promise<void> {
  const { card, claims } = requesterWarranty(page);
  await expect(card).toHaveCount(1);
  await expect(claims).toHaveCount(0);
  await expect(page.getByLabel("What needs fixing", { exact: true })).toHaveCount(
    1,
  );
  await expectButtons(card, [RAISE]);
}

/**
 * Worker 列表：「Completed」分组里这张 Assignment 的卡片带「Warranty Claim
 * pending」徽章——原 Worker 进 Claim 详情的入口。
 */
async function expectWorkerListPending(
  page: Page,
  job: Job,
  assignmentId: string,
): Promise<void> {
  const completed = section(page, "Completed");
  await expect(completed).toHaveCount(1);
  const card = completed.locator(
    `a[href="/worker/assignments/${assignmentId}"]`,
  );
  await expect(card).toHaveCount(1);
  await expect(card.getByText(job.title, { exact: true })).toHaveCount(1);
  await expect(card.getByTestId("warranty-pending-badge")).toHaveText(
    "Warranty Claim pending",
  );
}

/**
 * Worker 的 Assignment 详情页：返修区块（h3「Warranty Claim」）里只有这一条
 * Claim，状态、说明和按钮如下。
 */
async function expectWorkerClaim(
  page: Page,
  description: string,
  status: string,
  buttons: readonly string[],
): Promise<void> {
  const card = cardOf(page, "Warranty Claim");
  const claims = card.getByRole("listitem");
  await expect(card).toHaveCount(1);
  await expect(claims).toHaveCount(1);
  await expect(claims.getByText(status, { exact: true })).toHaveCount(1);
  await expect(claims.getByText(description, { exact: true })).toHaveCount(1);
  await expectButtons(card, buttons);
}

/**
 * 提交返修后的 Worker 卡片（#2925）：状态、说明、按钮全没了之外，还有
 * 自己交的恰好 2 张返修照片（src 都以 /photos/ 开头）和说明原文（有译文
 * 时原文收进「查看原文」，仍恰好一处）。
 */
async function expectWorkerRepairSubmitted(
  page: Page,
  description: string,
  note: string,
): Promise<void> {
  await expectWorkerClaim(
    page,
    description,
    "Repair submitted, waiting for the requester's review",
    [],
  );
  const card = cardOf(page, "Warranty Claim");
  const photos = card.getByAltText("Repair photo");
  await expect(photos).toHaveCount(2);
  for (const src of await photos.evaluateAll((imgs) =>
    imgs.map((img) => img.getAttribute("src")),
  )) {
    expect(src).toMatch(/^\/photos\//);
  }
  await expect(card.getByText(note, { exact: true })).toHaveCount(1);
}

/**
 * Requester 卡片上 Worker 交的返修凭证（#2804）：状态与确认按钮照旧，
 * 另有 Worker 交的恰好 2 张返修照片（src 都以 /photos/ 开头，写法同
 * expectWorkerRepairSubmitted）和返修说明。Requester 页的卡片标题是
 * 「Warranty」（Worker 页才是「Warranty Claim」）。
 */
async function expectRequesterRepairSubmitted(
  page: Page,
  description: string,
  note: string,
): Promise<void> {
  await expectRequesterClaim(
    page,
    description,
    "Repair submitted, waiting for your review",
    [CONFIRM],
    false,
  );
  const card = cardOf(page, "Warranty");
  const photos = card.getByAltText("Repair photo");
  await expect(photos).toHaveCount(2);
  for (const src of await photos.evaluateAll((imgs) =>
    imgs.map((img) => img.getAttribute("src")),
  )) {
    expect(src).toMatch(/^\/photos\//);
  }
  await expect(card.getByText(note, { exact: true })).toHaveCount(1);
}

/** Operator 的 Claim 详情页：三块（Claim 卡、返修单卡、另派表单）的定位。 */
function operatorClaimDetail(page: Page) {
  return {
    claimRows: rowsOf(cardOf(page, "Claim")),
    repairCard: cardOf(page, "Reassigned repair"),
    repairRows: rowsOf(cardOf(page, "Reassigned repair")),
    assignForm: cardOf(page, "Reassign repair"),
  };
}

/**
 * Operator Claim 详情页的返修凭证（#2950，UAT R4 G4）：Claim 卡状态
 * Closed，「Repair submitted at」时间、恰好 2 张返修照片（src 都以
 * /photos/ 开头，写法同 expectRequesterRepairSubmitted）和 Worker 交的
 * 说明原文（各恰好一处）。凭证块是 Claim 卡里 <dl> 之后另起的一块，
 * rowsOf 只取直接挂在卡片下的第一个 <dl>，取不到它——都在卡上找。
 */
async function expectOperatorRepairEvidence(
  page: Page,
  job: Job,
): Promise<void> {
  await expect(
    page.getByRole("heading", { name: "Warranty claim", exact: true }),
  ).toHaveCount(1);
  const { claimRows } = operatorClaimDetail(page);
  await expect(cell(claimRows, "Job")).toHaveText(job.title);
  await expect(cell(claimRows, "Status")).toHaveText(/^Closed$/);
  const claimCard = cardOf(page, "Claim");
  await expect(
    claimCard.getByText("Repair submitted at", { exact: true }),
  ).toHaveCount(1);
  const photos = claimCard.getByAltText("Repair photo");
  await expect(photos).toHaveCount(2);
  for (const src of await photos.evaluateAll((imgs) =>
    imgs.map((img) => img.getAttribute("src")),
  )) {
    expect(src).toMatch(/^\/photos\//);
  }
  await expect(
    claimCard.getByText("已更换漏水接头", { exact: true }),
  ).toHaveCount(1);
}

/** 返修单页（/worker/warranty-repairs/:claimId）的明细和「Submit repair」。 */
function repairPage(page: Page) {
  return {
    rows: page.locator("dl"),
    submit: page.getByRole("button", { name: "Submit repair", exact: true }),
  };
}

/**
 * 返修单页：页标题、一份明细（Job / 返修费 NZ$50.00 / 状态）、说明原文。
 * submitted 为真是提交后的样子：有等确认的提示、没有「Submit repair」；
 * 为假时提示没有、「Submit repair」恰好一个。
 */
async function expectRepairPage(
  page: Page,
  job: Job,
  description: string,
  status: RegExp,
  submitted: boolean,
): Promise<void> {
  await expect(
    page.getByRole("heading", { name: "Warranty repair", exact: true }),
  ).toHaveCount(1);
  const { rows, submit } = repairPage(page);
  await expect(rows).toHaveCount(1);
  await expect(cell(rows, "Job")).toHaveText(job.title);
  await expect(cell(rows, "Repair fee")).toHaveText(/^NZ\$50\.00$/);
  await expect(cell(rows, "Status")).toHaveText(status);
  const descriptionCard = cardOf(page, "What needs fixing");
  await expect(descriptionCard).toHaveCount(1);
  await expect(descriptionCard.locator("p")).toHaveText(description);
  await expect(
    page.getByText(
      "Submitted. Waiting for the requester to confirm the repair.",
      { exact: true },
    ),
  ).toHaveCount(submitted ? 1 : 0);
  await expect(submit).toHaveCount(submitted ? 0 : 1);
}

/** Requester 在 Job 详情页发起一张 Claim（说明填 description）。 */
async function raiseFromUi(page: Page, description: string): Promise<void> {
  await page.getByLabel("What needs fixing", { exact: true }).fill(description);
  await page.getByRole("button", { name: RAISE, exact: true }).click();
  await expect(
    requesterWarranty(page).claims.getByText("Waiting for Worker response", {
      exact: true,
    }),
  ).toHaveCount(1);
}

/** Requester 在 Job 详情页点「Confirm repair is done」。 */
async function confirmFromUi(page: Page, description: string): Promise<void> {
  await page.getByRole("button", { name: CONFIRM, exact: true }).click();
  await expectRequesterClaim(page, description, "Warranty Claim closed", [], true);
}

/** 这张 Assignment 上的 Claim id（发起之后取，界面流程里拿不到它）。 */
async function claimIdOf(assignmentId: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    "select id from warranty_claims where assignment_id = $1",
    [assignmentId],
  );
  expect(rows).toHaveLength(1);
  return rows[0]?.id ?? "";
}

/** 界面上看到结果后核对库里的 Claim 和返修单：确认显示的是落库的结果。 */
async function expectClaimInDb(
  claimId: string,
  status: string,
  repairStatus?: string,
): Promise<void> {
  const found = await warrantyClaims().getForOperator(claimId);
  expect(found?.claim.status).toBe(status);
  expect(found?.repair?.status).toBe(repairStatus);
}

/** 这张 Job 的账本条目（整表读出后按 jobId 过滤，写法同 main-flow）。 */
async function ledgerOf(jobId: string) {
  return (await repo.listLedgerEntries()).filter(
    (entry) => entry.jobId === jobId,
  );
}

/** 这张单此刻的账本条目 id：后面的断言只看基线之后新增了什么。 */
async function ledgerBaseline(jobId: string): Promise<Set<string>> {
  const ids = new Set((await ledgerOf(jobId)).map((entry) => entry.id));
  expect(ids.size).toBeGreaterThan(0);
  return ids;
}

/** 基线之后这张 Job 新增的账本条目，每条压成 [from, to, amount]。 */
async function ledgerAddedSince(
  jobId: string,
  baseline: ReadonlySet<string>,
): Promise<readonly (readonly [string, string, number])[]> {
  const added = (await ledgerOf(jobId)).filter(
    (entry) => !baseline.has(entry.id),
  );
  return added.map((entry) => [entry.from, entry.to, entry.amount] as const);
}

interface Step {
  /** 截图文件名里的一段：<序号>-<角色>-<描述>。 */
  shot: string;
  page: Page;
  /** 从所在页点导航进到目标页；两种宽度下都走一遍。 */
  enter: () => Promise<void>;
  /** 这一步的状态；两种宽度下都要成立。 */
  verify: () => Promise<void>;
  /** 离开这一步的动作：只在主宽度、两张截图都截完之后做。 */
  act?: () => Promise<void>;
}

/** 截一张整页图；390 宽下顺带断言页面没有横向溢出。 */
async function capture(page: Page, shot: string, viewport: Viewport) {
  if (viewport === MOBILE) {
    const scrollWidth = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    expect(scrollWidth, `${shot}：390 宽下页面出现横向溢出`).toBeLessThanOrEqual(
      MOBILE.width,
    );
  }
  const width = viewport === DESKTOP ? "desktop" : "390";
  await fullPageScreenshot(
    page,
    `test-results/warranty-1490-${shot}-${width}-en.png`,
  );
}

/**
 * 票面指定的两台手机（#2925）：每台机型新开一个带 deviceScaleFactor 的
 * context（沿用 page 的登录态，避开发码限频；写法同
 * refund-notification.spec.ts），从首页走界面进详情、verify 后把
 * focus（默认 Warranty Claim 卡片）滚进视口截一张视口图，断言 PNG 是视口 × DPR 的
 * 物理像素。
 */
async function captureDevices(
  page: Page,
  enter: (shotPage: Page) => Promise<void>,
  verify: (shotPage: Page) => Promise<void>,
  shot: string,
  focus: (shotPage: Page) => Locator = (p) => cardOf(p, "Warranty Claim"),
): Promise<void> {
  const browser = page.context().browser();
  if (browser === null) throw new Error("captureDevices: no browser");
  const storageState = await page.context().storageState();
  for (const device of DEVICES) {
    const context = await browser.newContext({
      viewport: device.viewport,
      deviceScaleFactor: device.dpr,
      storageState,
    });
    try {
      const shotPage = await context.newPage();
      await shotPage.goto("/");
      forbidDirectNavigation(shotPage);
      await enter(shotPage);
      await verify(shotPage);
      const target = focus(shotPage);
      await target.scrollIntoViewIfNeeded();
      await expect(target).toBeInViewport();
      const file = `test-results/warranty-1490-${shot}-${device.key}-en.png`;
      await shotPage.screenshot({ path: file });
      expect(await pngSize(file), file).toEqual({
        width: Math.round(device.viewport.width * device.dpr),
        height: Math.round(device.viewport.height * device.dpr),
      });
    } finally {
      await context.close();
    }
  }
}

/** 走一步：另一宽度进一次并截图 → 主宽度进一次、截图 → 做动作。 */
async function walkthrough(flow: Flow, primary: Viewport, step: Step): Promise<void> {
  const shot = `${flow}-${step.shot}`;
  const other = primary === DESKTOP ? MOBILE : DESKTOP;
  await step.page.setViewportSize(other);
  await step.enter();
  await step.verify();
  await capture(step.page, shot, other);
  await step.page.setViewportSize(primary);
  await step.enter();
  await step.verify();
  await capture(step.page, shot, primary);
  await step.act?.();
}

let requester: Page;
let workerA: Page;
let workerB: Page;
let operator: Page;
const contexts: BrowserContext[] = [];

test.beforeAll(async ({ browser }) => {
  const open = async (
    account: (typeof ACCOUNTS)[keyof typeof ACCOUNTS],
  ): Promise<Page> => {
    await repo.createUser(account);
    const context = await browser.newContext({ viewport: DESKTOP });
    contexts.push(context);
    const page = await context.newPage();
    // 每个账号整场只登录一次（发码 60 秒限频），登录后落在角色首页。
    await login(page, account.phone, "/");
    forbidDirectNavigation(page);
    return page;
  };
  requester = await open(ACCOUNTS.requester);
  workerA = await open(ACCOUNTS.workerA);
  workerB = await open(ACCOUNTS.workerB);
  operator = await open(ACCOUNTS.operator);
});

test.afterAll(async () => {
  for (const context of contexts) {
    await context.close();
  }
});

/** 一张已验收、在质保期内的 Job（general-repair，30 天质保）：质保流程的起点。 */
async function acceptedJob(
  flow: Flow,
): Promise<{ job: Job; assignmentId: string }> {
  const job = await publishE2eJob(ACCOUNTS.requester.id, JOB_TITLE[flow]);
  const assignment = await grabAndCheckIn(ACCOUNTS.workerA.id, job.id);
  await submitEvidence(ACCOUNTS.workerA.id, assignment.id);
  await acceptAssignment(ACCOUNTS.requester.id, assignment.id);
  return { job, assignmentId: assignment.id };
}

/**
 * 两条流程走到原 Worker 回应之前都一样，走完返回 Claim id：
 * 00 Requester 导航「My jobs」→ 列表页里有这张单（入口）；
 * 01 Requester 点标题进详情，只有发起表单——在主宽度上填说明、点
 *    「Request a Warranty Claim」；
 * 02 Requester 同一条路进详情：Claim 出现、Open、没有按钮，发起表单收起
 *    （有未结束的 Claim 时不能再发起）；
 * 03 原 Worker 导航「Assignments」→「Completed」分组里这张单带「Warranty
 *    Claim pending」徽章（进 Claim 详情的入口）。
 */
async function raisePhase(
  step: (step: Step) => Promise<void>,
  job: Job,
  assignmentId: string,
  description: string,
): Promise<string> {
  let claimId = "";
  await step({
    shot: "00-requester-jobs-list",
    page: requester,
    enter: () => openRequesterJobs(requester),
    verify: async () => {
      await expect(
        requester.getByRole("heading", { name: "My jobs", exact: true }),
      ).toHaveCount(1);
      await expect(
        requester.getByRole("link", { name: job.title, exact: true }),
      ).toHaveCount(1);
    },
  });
  await step({
    shot: "01-requester-raise-form",
    page: requester,
    enter: () => openRequesterJob(requester, job),
    verify: () => expectRaiseForm(requester),
    act: async () => {
      await raiseFromUi(requester, description);
      claimId = await claimIdOf(assignmentId);
      await expectClaimInDb(claimId, "open");
    },
  });
  await step({
    shot: "02-requester-claim-open",
    page: requester,
    enter: () => openRequesterJob(requester, job),
    verify: () =>
      expectRequesterClaim(
        requester,
        description,
        "Waiting for Worker response",
        [],
        false,
      ),
  });
  await step({
    shot: "03-worker-a-list-pending",
    page: workerA,
    enter: () => openWorkerAssignments(workerA),
    verify: () => expectWorkerListPending(workerA, job, assignmentId),
  });
  return claimId;
}

test.describe.serial("质保走通检查", () => {
  test.setTimeout(240_000);

  test("流程一：Requester 从「My jobs」进 Job 详情发起返修，原 Worker 从「Assignments」进详情接受并提交返修，Requester 再进详情确认后 Claim closed，Operator 从「Warranty claims」的「全部」筛进详情看返修凭证；全程只走导航和点击，账本不变", async () => {
    const flow = "flow1";
    const primary = DESKTOP;
    const description = "The kitchen tap is still dripping after the repair";
    const { job, assignmentId } = await acceptedJob(flow);
    // 原 Worker 返修不动钱（ADR 0004）：从发起前到确认后，这张单不新增账本条目。
    const ledgerBefore = await ledgerBaseline(job.id);
    const step = (step: Step) => walkthrough(flow, primary, step);

    // 0–3. Requester 列表入口、发起、看 Claim Open；原 Worker 列表徽章。
    const claimId = await raisePhase(step, job, assignmentId, description);

    // 4. 原 Worker：点卡片进 Assignment 详情，返修区块里这条 Claim 是
    //    Open，有「Accept repair」「Refuse」。点「Accept repair」。
    await step({
      shot: "04-worker-a-claim-open",
      page: workerA,
      enter: () => openWorkerAssignment(workerA, assignmentId),
      verify: () =>
        expectWorkerClaim(
          workerA,
          description,
          "Waiting for your response",
          ["Accept repair", "Refuse"],
        ),
      act: async () => {
        await workerA
          .getByRole("button", { name: "Accept repair", exact: true })
          .click();
        await expectWorkerClaim(workerA, description, "Repair in progress", [
          "Submit repair",
        ]);
        await expectClaimInDb(claimId, "accepted");
      },
    });

    // 5. 原 Worker：同一条路进详情，状态 Accepted（返修中），「Submit
    //    repair」是表单：选 1–5 张返修照片（必填）+ 返修说明（选填）。
    //    票面两台手机先各截一张表单图；再选 2 张照片、填说明提交（#2925）。
    await step({
      shot: "05-worker-a-accepted",
      page: workerA,
      enter: () => openWorkerAssignment(workerA, assignmentId),
      verify: () =>
        expectWorkerClaim(workerA, description, "Repair in progress", [
          "Submit repair",
        ]),
      act: async () => {
        await captureDevices(
          workerA,
          (p) => openWorkerAssignment(p, assignmentId),
          (p) =>
            expectWorkerClaim(p, description, "Repair in progress", [
              "Submit repair",
            ]),
          "flow1-05-worker-a-accepted",
        );
        // 动文件控件前等 hydrate 翻面（#2642）：翻面前在原生 input 上设的
        // 文件会在重建后整个丢掉。一次选 2 张返修照片，说明填中文（说明
        // 语言按内容识别，与界面语言无关）。
        await expect(
          workerA.getByText("Take photo", { exact: true }),
        ).toBeVisible();
        await workerA
          .locator('input[name="repairPhotos"]')
          .setInputFiles([
            PLACEHOLDER_PHOTO,
            { ...PLACEHOLDER_PHOTO, name: "placeholder-2.png" },
          ]);
        await workerA
          .getByLabel("Repair note", { exact: true })
          .fill("已更换漏水接头");
        await workerA
          .getByRole("button", { name: "Submit repair", exact: true })
          .click();
        await expectWorkerRepairSubmitted(
          workerA,
          description,
          "已更换漏水接头",
        );
        await expectClaimInDb(claimId, "repairSubmitted");
      },
    });

    // 6. 原 Worker：同一条路进详情，状态 Submitted，按钮全没了；卡片列出
    //    自己交的 2 张返修照片和说明。票面两台手机再各截一张提交后的卡片。
    await step({
      shot: "06-worker-a-submitted",
      page: workerA,
      enter: () => openWorkerAssignment(workerA, assignmentId),
      verify: () => expectWorkerRepairSubmitted(workerA, description, "已更换漏水接头"),
      act: () =>
        captureDevices(
          workerA,
          (p) => openWorkerAssignment(p, assignmentId),
          (p) => expectWorkerRepairSubmitted(p, description, "已更换漏水接头"),
          "flow1-06-worker-a-submitted",
          // 两张照片已占满一屏：对准说明，入镜的是照片下半和说明。
          (p) => cardOf(p, "Warranty Claim").getByText("已更换漏水接头", { exact: true }),
        ),
    });

    // 6b. 返修照片的可见性（UAT R4 G4）：从卡片取第一张返修照片的地址，
    //     本单 Requester 取回图片（200、image/*）；另一个 Worker 不是本单
    //     当事人，与「不存在」一样 404。正例在前，404 不是「人人 404」的
    //     假通过（写法同 job-photos-scenario 的 #2269）。forbidDirectNavigation
    //     只拦 page.goto，不影响 request.get。
    const repairSrc = await cardOf(workerA, "Warranty Claim")
      .getByAltText("Repair photo")
      .first()
      .getAttribute("src");
    expect(repairSrc).toMatch(/^\/photos\//);
    const seenByRequester = await requester.request.get(repairSrc!);
    expect(seenByRequester.status()).toBe(200);
    expect(seenByRequester.headers()["content-type"]).toMatch(/^image\//);
    const seenByOtherWorker = await workerB.request.get(repairSrc!);
    expect(seenByOtherWorker.status()).toBe(404);

    // 7. Requester：进详情，状态「Repair submitted, waiting for your
    //    review」，确认按钮上方是 Worker 交的返修凭证：2 张照片（#2804）
    //    和说明。票面两台手机各截一张 Requester 卡片；然后点确认。
    await step({
      shot: "07-requester-waiting-review",
      page: requester,
      enter: () => openRequesterJob(requester, job),
      verify: () =>
        expectRequesterRepairSubmitted(
          requester,
          description,
          "已更换漏水接头",
        ),
      act: async () => {
        await captureDevices(
          requester,
          (p) => openRequesterJob(p, job),
          (p) =>
            expectRequesterRepairSubmitted(p, description, "已更换漏水接头"),
          "flow1-07-requester-repair-evidence",
          // Requester 页的卡片标题是「Warranty」，不是默认 focus 的
          // 「Warranty Claim」（那是 Worker 页）。
          (p) => cardOf(p, "Warranty"),
        );
        await confirmFromUi(requester, description);
      },
    });

    // 8. Requester：进详情，状态 Closed，这条 Claim 里没有按钮；仍在质保
    //    期内，发起表单回来。库里 Claim closed，账本没有新增条目。
    await step({
      shot: "08-requester-closed",
      page: requester,
      enter: () => openRequesterJob(requester, job),
      verify: async () => {
        await expectRequesterClaim(
          requester,
          description,
          "Warranty Claim closed",
          [],
          true,
        );
        await expectClaimInDb(claimId, "closed");
        expect(await ledgerAddedSince(job.id, ledgerBefore)).toEqual([]);
      },
    });

    // 9. Operator（UAT R4 G4，#2950）：closed 不在默认队列，侧栏进队列
    //    后点「全部」筛选，点标题进详情：状态 Closed，返修凭证是 Worker
    //    交的那份——「Repair submitted at」时间、恰好 2 张照片、同一句
    //    说明。两种宽度各截一张 Operator 详情（桌面那张入票面）。
    await step({
      shot: "09-operator-claim-evidence",
      page: operator,
      enter: () => openOperatorClaim(operator, job, claimId, "all"),
      verify: () => expectOperatorRepairEvidence(operator, job),
      // 返回链接跟随来源（#2983）：从全部视图进来的，点「Back to warranty
      // claims」回到 ?view=all，「All」带 aria-current，页头是全部视图的说明。
      act: async () => {
        await Promise.all([
          operator.waitForURL(/\/operator\/warranty-claims\?view=all$/),
          operator
            .getByRole("link", { name: "Back to warranty claims" })
            .click(),
        ]);
        await expect(
          operator
            .getByRole("navigation", { name: "Filter warranty claims" })
            .getByRole("link", { name: "All", exact: true }),
        ).toHaveAttribute("aria-current", "page");
        await expect(
          operator.getByText(
            "All warranty claims, including redone and closed ones.",
            { exact: true },
          ),
        ).toBeVisible();
      },
    });
  });

  test("流程二（主宽度 390）：Requester 发起，原 Worker 拒绝，财务 Operator 从侧栏「Warranty claims」进队列和详情另派，新 Worker 从「Assignments」的 Repairs 分组进返修单提交，Requester 确认后 Claim closed、返修费两条账入账；全程只走导航和点击", async () => {
    const flow = "flow2";
    const primary = MOBILE;
    const description = "The cabinet door has come loose again";
    const { job, assignmentId } = await acceptedJob(flow);
    // 另派、提交返修都不写账本，确认才记两条：账本基线。
    const ledgerBefore = await ledgerBaseline(job.id);
    const step = (step: Step) => walkthrough(flow, primary, step);

    // 0–3. 与流程一相同：Requester 列表入口、发起、看 Claim Open；原 Worker
    //      列表徽章。
    const claimId = await raisePhase(step, job, assignmentId, description);

    // 4. 原 Worker：点卡片进 Assignment 详情，Claim 是 Open，有「Accept
    //    repair」「Refuse」。点「Refuse」。
    await step({
      shot: "04-worker-a-claim-open",
      page: workerA,
      enter: () => openWorkerAssignment(workerA, assignmentId),
      verify: () =>
        expectWorkerClaim(
          workerA,
          description,
          "Waiting for your response",
          ["Accept repair", "Refuse"],
        ),
      act: async () => {
        await workerA
          .getByRole("button", { name: "Refuse", exact: true })
          .click();
        await expectWorkerClaim(
          workerA,
          description,
          "Warranty Claim refused",
          [],
        );
        await expectClaimInDb(claimId, "refused");
      },
    });

    // 5. 原 Worker：同一条路进详情，状态 Refused，按钮全没了。
    await step({
      shot: "05-worker-a-refused",
      page: workerA,
      enter: () => openWorkerAssignment(workerA, assignmentId),
      verify: () =>
        expectWorkerClaim(workerA, description, "Warranty Claim refused", []),
    });

    // 6. 财务 Operator：侧栏「Warranty claims」（390 下先点 ☰）→ 队列里
    //    这张单恰好一行，状态 Refused（进 Claim 详情的入口）。
    await step({
      shot: "06-operator-queue-refused",
      page: operator,
      enter: () => openOperatorClaims(operator),
      verify: async () => {
        await expect(await claimQueueStatus(operator, job)).toHaveText(
          /^Refused$/,
        );
      },
    });

    // 7. 财务 Operator：点标题进详情，Claim 卡状态 Refused，有「Reassign
    //    repair」表单、没有返修单卡。Worker id 填新 Worker、返修费填 50，
    //    点「Reassign」。另派只占 Guarantee 额度、不记账。
    await step({
      shot: "07-operator-claim-refused",
      page: operator,
      enter: () => openOperatorClaim(operator, job, claimId),
      verify: async () => {
        const { claimRows, repairCard, assignForm } = operatorClaimDetail(operator);
        await expect(
          operator.getByRole("heading", { name: "Warranty claim", exact: true }),
        ).toHaveCount(1);
        await expect(claimRows).toHaveCount(1);
        await expect(cell(claimRows, "Job")).toHaveText(job.title);
        await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);
        await expect(assignForm).toHaveCount(1);
        await expect(repairCard).toHaveCount(0);
      },
      act: async () => {
        await operator
          .getByLabel("Worker id", { exact: true })
          .fill(ACCOUNTS.workerB.id);
        await operator
          .getByLabel("Repair fee (NZD)", { exact: true })
          .fill(String(REPAIR_FEE / 100));
        await operator
          .getByRole("button", { name: "Reassign", exact: true })
          .click();
        await expect(operatorClaimDetail(operator).repairCard).toHaveCount(1);
        await expectClaimInDb(claimId, "reassigned", "assigned");
        expect(
          (await warrantyClaims().getForOperator(claimId))?.repair?.workerId,
        ).toBe(ACCOUNTS.workerB.id);
        expect(await ledgerAddedSince(job.id, ledgerBefore)).toEqual([]);
      },
    });

    // 8. 财务 Operator：同一条路进详情，Claim 状态 Reassigned，返修单卡
    //    （状态 Assigned、返修费 NZ$50.00）出现，另派表单没了。
    await step({
      shot: "08-operator-reassigned",
      page: operator,
      enter: () => openOperatorClaim(operator, job, claimId),
      verify: async () => {
        const { claimRows, repairRows, assignForm } = operatorClaimDetail(operator);
        await expect(cell(claimRows, "Status")).toHaveText(/^Reassigned$/);
        await expect(repairRows).toHaveCount(1);
        await expect(cell(repairRows, "Status")).toHaveText(/^Assigned$/);
        await expect(cell(repairRows, "Repair fee")).toHaveText(/^NZ\$50\.00$/);
        await expect(assignForm).toHaveCount(0);
      },
    });

    // 9. Requester：进详情，Claim 显示「Repair reassigned to another
    //    worker」。另派进行中挡住再发起（#1699）：发起表单和「质保已结束」
    //    提示都不出现。
    await step({
      shot: "09-requester-reassigned",
      page: requester,
      enter: () => openRequesterJob(requester, job),
      verify: () =>
        expectRequesterClaim(
          requester,
          description,
          "Repair reassigned to another worker",
          [],
          false,
        ),
    });

    // 10. 新 Worker：导航「Assignments」→「Repairs」分组里这张返修单的
    //     卡片（进返修单页的入口）：Job 标题、返修费 NZ$50.00、状态 Assigned。
    await step({
      shot: "10-worker-b-list-repairs",
      page: workerB,
      enter: () => openWorkerAssignments(workerB),
      verify: async () => {
        const card = section(workerB, "Repairs").locator(
          `a[href="/worker/warranty-repairs/${claimId}"]`,
        );
        await expect(card).toHaveCount(1);
        await expect(card.getByText(job.title, { exact: true })).toHaveCount(1);
        await expect(card.getByText("Repair fee", { exact: true })).toHaveCount(1);
        await expect(card.getByText("NZ$50.00", { exact: true })).toHaveCount(1);
        await expect(card.getByText("Assigned", { exact: true })).toHaveCount(1);
      },
    });

    // 11. 新 Worker：点卡片进返修单页，状态 Assigned、有「Submit repair」。
    //     点了它。提交返修不写账本。
    await step({
      shot: "11-worker-b-repair-assigned",
      page: workerB,
      enter: () => openWorkerRepair(workerB, claimId),
      verify: () => expectRepairPage(workerB, job, description, /^Assigned$/, false),
      act: async () => {
        await repairPage(workerB).submit.click();
        await expectRepairPage(workerB, job, description, /^Submitted$/, true);
        await expectClaimInDb(claimId, "reassigned", "submitted");
        expect(await ledgerAddedSince(job.id, ledgerBefore)).toEqual([]);
      },
    });

    // 12. 新 Worker：同一条路进返修单页，状态 Submitted、有等确认的提示，
    //     提交按钮没了。
    await step({
      shot: "12-worker-b-repair-submitted",
      page: workerB,
      enter: () => openWorkerRepair(workerB, claimId),
      verify: () => expectRepairPage(workerB, job, description, /^Submitted$/, true),
    });

    // 13. Requester：进详情，状态「Reassigned repair submitted, waiting for
    //     your review」，有「Confirm repair is done」；发起表单仍不出现
    //     （同第 9 步，#1699）。点了确认。
    await step({
      shot: "13-requester-waiting-review",
      page: requester,
      enter: () => openRequesterJob(requester, job),
      verify: () =>
        expectRequesterClaim(
          requester,
          description,
          "Reassigned repair submitted, waiting for your review",
          [CONFIRM],
          false,
        ),
      act: () => confirmFromUi(requester, description),
    });

    // 14. Requester：进详情，状态 Closed。库里 Claim closed、返修单
    //     completed；账本恰好多了两条：返修费 GUARANTEE → PAYABLE:<新 Worker>
    //     和 RECOVERY:<原 Worker> → GUARANTEE，各 NZ$50。Requester 详情页
    //     不显示返修费（现象，写进走通报告）。
    await step({
      shot: "14-requester-closed",
      page: requester,
      enter: () => openRequesterJob(requester, job),
      verify: async () => {
        await expectRequesterClaim(
          requester,
          description,
          "Warranty Claim closed",
          [],
          true,
        );
        await expectClaimInDb(claimId, "closed", "completed");
        const added = await ledgerAddedSince(job.id, ledgerBefore);
        expect(added).toHaveLength(2);
        expect(added).toContainEqual([
          "GUARANTEE",
          `PAYABLE:${ACCOUNTS.workerB.id}`,
          REPAIR_FEE,
        ]);
        expect(added).toContainEqual([
          `RECOVERY:${ACCOUNTS.workerA.id}`,
          "GUARANTEE",
          REPAIR_FEE,
        ]);
      },
    });

    // 15. Operator：Claim 已 closed，队列视图没有行（#2950），从「全部」
    //     筛进 Claim 详情、点 Job 标题进 Job 详情（本 spec 禁止 page.goto，
    //     全程只走导航和点击）。事件记录里「Repair reassigned」「Reassigned
    //     repair submitted」各恰好一行，相关人分别是财务 Operator 与新
    //     Worker，先后顺序正确（#3671）；桌面表格、手机列表两个宽度各
    //     验一遍（walkthrough）。
    await step({
      shot: "15-operator-job-events",
      page: operator,
      enter: async () => {
        await openOperatorClaim(operator, job, claimId, "all");
        const jobLink = operator.locator(
          `a[href="/operator/jobs/${job.id}"]`,
        );
        await expect(jobLink).toHaveCount(1);
        await jobLink.click();
        await expect(operator).toHaveURL(
          new RegExp(`/operator/jobs/${job.id}$`),
        );
      },
      verify: () => expectOperatorReassignEvents(operator),
    });
  });
});
