// #3628（父议题 #3616 拆 6）的场景走通：三个服务端分页列表各从角色导航
// 入口点进，翻到第 2 页，断言 URL 的 ?page=2、第 51 条与分页条页码/总数。
// 与 main-flow 里 #3624 / #3625 / #3627 的分页用例不重复：那些直接落到
// 列表 URL、覆盖越界页码与 Previous；本文件只补「从入口点进 → Next」的
// 场景路径。
//
// 登录后不许直接输网址（forbidDirectNavigation），只走导航和页面点击。
// Requester 侧不用 requester-1（它是所有 seedE2eOrganization 建出的
// Organization 的管理员，总数不可控）：两个列表各用整场唯一的专用账号，
// 总数恰好 51 才能逐字断言摘要；filler 照 #3624/#3625 的写法——状态
// cancelled、publishedAt 2020 年逐分钟递增（运营 Job 列表排序垫底，不把
// 别的用例的单挤出第 1 页，同一时刻切页也不定）。发码 60 秒 / 号码限频，
// 每个账号整场只登录一次，operator-1 用 loginSoon 兜重跑。
//
// Dispute 是全局队列：先读基线（listDisputeRowsPage 与页面 loader 同一
// 查数入口，Acceptance 与质保两段合计），再补 filler 让总数过 50；第 51
// 条按补数后的同一入口 offset 50 取，不随基线大小写死。filler 在
// finally 里转 accepted 还原队列，不污染后面的用例（写法同 #3627）。
import { expect, test } from "@playwright/test";

import { preconditionOf } from "../app/core/marketplace/shared";
import type { Assignment } from "../app/core/ports";
import { PostgresDisputeStore } from "../app/db/postgres-dispute-store";
import { PostgresWarrantyClaimStore } from "../app/db/postgres-warranty-claim-store";
import { listDisputeRowsPage } from "../app/operator/disputes";
import { pool, rawRepo, repo } from "./support/db";
import { nextUnusedNzbn } from "./support/flow";
import { login, loginSoon } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";

// 号段 …3628x 本文件专用（整场唯一，#3627 已占用 …3626–…3629）。
const MY_JOBS_PHONE = "+64210036281";
const ORG_REQUESTER_PHONE = "+64210036282";
const DISPUTE_REQUESTER = {
  id: "requester-3628",
  phone: "+64210036283",
  role: "requester",
} as const;
const DISPUTE_WORKER = {
  id: "worker-3628",
  phone: "+64210036284",
  role: "worker",
} as const;

// filler 的固定基准时刻：2020 年首日，逐分钟递增（#3087 的垫底写法）。
const BASE = Date.UTC(2020, 0, 1);
const PAGE_SIZE = 50;

/** 造一张垫底 filler Job：cancelled、publishedAt 从 2020 年逐分钟递增。 */
function fillerJobProps(index: number) {
  const publishedAt = new Date(BASE + index * 60 * 1000);
  return {
    timeWindow: {
      start: publishedAt,
      end: new Date(publishedAt.getTime() + 2 * 60 * 60 * 1000),
    },
    status: "cancelled" as const,
    publishedAt,
  };
}

test("Requester 从导航进「My jobs」列表，翻到第 2 页看到第 51 条（#3628）", async ({
  page,
}) => {
  const member = await repo.createUser({
    phone: MY_JOBS_PHONE,
    role: "requester",
  });
  // 恰好 51 张个人单：第 1 页最新 50 张，第 2 页只剩最早一张。
  const jobs: { id: string }[] = [];
  for (let i = 0; i < 51; i++) {
    jobs.push(
      await rawRepo.saveJob({
        requesterId: member.id,
        title: `E2E paged lists my job ${String(i + 1).padStart(3, "0")}`,
        description: { text: "Filler job for paged list scenario.", lang: "en" },
        price: 5000,
        ...fillerJobProps(i),
      }),
    );
  }
  const oldest = jobs[0]!;

  await login(page, MY_JOBS_PHONE, "/");
  forbidDirectNavigation(page);
  // 从导航入口进列表（桌面导航文案 "My jobs"），整页加载后是第 1 页。
  await clickNav(page, /^Requester main navigation$/, /^My jobs$/);
  await expect(page).toHaveURL(/\/requester\/jobs$/);

  const pager = page.getByRole("navigation", { name: "Pagination" });
  await expect(page.locator("tbody tr")).toHaveCount(PAGE_SIZE);
  await expect(pager.getByText("Page 1 of 2 · 51 total")).toBeVisible();
  // 最早那张（第 51 新）不在第 1 页。
  await expect(
    page.locator(`a[href="/requester/jobs/${oldest.id}"]`),
  ).toHaveCount(0);

  await pager.getByRole("link", { name: "Next" }).click();
  await expect(page).toHaveURL(/\/requester\/jobs\?page=2$/);
  await expect(pager.getByText("Page 2 of 2 · 51 total")).toBeVisible();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(
    page.locator(`tbody a[href="/requester/jobs/${oldest.id}"]`),
  ).toHaveCount(1);
});

test("Requester 从 Organization 页进工单列表，翻到第 2 页看到第 51 条（#3628）", async ({
  page,
}) => {
  const member = await repo.createUser({
    phone: ORG_REQUESTER_PHONE,
    role: "requester",
  });
  // org 用本文件专用的 NZBN 段 9429036282300–899（organizations_nzbn_unique
  // 后不能撞：seedE2eOrganization 用 9429035681…）。查库取号：用例失败换
  // worker 后计数器归零会撞上一轮建的 Organization（#3917）。
  const organization = await repo.createOrganizationWithAdmin(
    {
      name: "E2E Paged Lists Org Ltd",
      nzbn: await nextUnusedNzbn("9429036282", 300, 899),
      createdAt: new Date(),
    },
    member.id,
  );
  const jobsPath = `/requester/organizations/${organization.id}/jobs`;
  // 恰好 51 张挂 org 名下的单（requesterId = orgId，不进任何人的个人列表）。
  const jobs: { id: string }[] = [];
  for (let i = 0; i < 51; i++) {
    jobs.push(
      await rawRepo.saveJob({
        requesterId: organization.id,
        title: `E2E paged lists org job ${String(i + 1).padStart(3, "0")}`,
        description: { text: "Filler job for paged list scenario.", lang: "en" },
        price: 5000,
        ...fillerJobProps(i),
      }),
    );
  }
  const oldest = jobs[0]!;

  await login(page, ORG_REQUESTER_PHONE, "/");
  forbidDirectNavigation(page);
  // 导航进 Organization 列表，在专用组织的行上点「Jobs」进工单列表。
  await clickNav(page, /^Requester main navigation$/, /^Organization$/);
  await expect(page).toHaveURL(/\/requester\/organizations$/);
  const orgRow = page
    .locator("[data-organization-row]")
    .filter({ hasText: "E2E Paged Lists Org Ltd" });
  await expect(orgRow).toHaveCount(1);
  await orgRow.getByRole("link", { name: "Jobs" }).click();
  await expect(page).toHaveURL(new RegExp(`${jobsPath}$`));
  await expect(
    page.getByRole("heading", { level: 1, name: "Organization jobs" }),
  ).toBeVisible();

  const pager = page.getByRole("navigation", { name: "Pagination" });
  await expect(page.locator("tbody tr")).toHaveCount(PAGE_SIZE);
  await expect(pager.getByText("Page 1 of 2 · 51 total")).toBeVisible();
  await expect(
    page.locator(`a[href="/requester/jobs/${oldest.id}"]`),
  ).toHaveCount(0);

  await pager.getByRole("link", { name: "Next" }).click();
  await expect(page).toHaveURL(new RegExp(`${jobsPath}\\?page=2$`));
  await expect(pager.getByText("Page 2 of 2 · 51 total")).toBeVisible();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(
    page.locator(`tbody a[href="/requester/jobs/${oldest.id}"]`),
  ).toHaveCount(1);
});

test("Operator 从导航进 Dispute 列表，翻到第 2 页看到第 51 条（#3628）", async ({
  page,
}) => {
  for (const account of [DISPUTE_REQUESTER, DISPUTE_WORKER]) {
    if ((await repo.getUser(account.id)) === undefined) {
      await repo.createUser(account);
    }
  }
  const disputeStore = new PostgresDisputeStore(pool);
  const warrantyStore = new PostgresWarrantyClaimStore(pool);
  // 与 /operator/disputes 的 loader 同一查数入口：两段合计的 total 与行序
  // （Acceptance 按 seq 升序在前、质保段接后）都以它为准。
  const rowsPage = (limit: number, offset: number) =>
    listDisputeRowsPage(rawRepo, disputeStore, warrantyStore, { limit, offset });

  // 基线：补数之前队列里待处理的行数（前面跑过的用例留下的都在）。
  const baseline = await rowsPage(0, 0);
  // 补 filler：基线不足 51 时补到恰好过线，再多补 10 条让第 2 页有多行；
  // 基线已过 51 时也补 10 条，验证新行追加队尾、总数随之增长。
  const fillerCount = Math.max(0, 51 - baseline.total) + 10;
  const fillerAssignments: Assignment[] = [];
  // try 从造 filler 起就包住：造数或基线断言中途失败，已造的也要还原。
  try {
    for (let i = 0; i < fillerCount; i++) {
      // Time Window 首尾相接（半开区间不算重叠，同一 Worker 连抢不撞 #479）；
      // publishedAt 照旧落在 2020 年垫底。
      const saved = await rawRepo.saveJob({
        requesterId: DISPUTE_REQUESTER.id,
        title: `E2E paged lists dispute job ${String(i + 1).padStart(2, "0")}`,
        description: { text: "Filler job for paged list scenario.", lang: "en" },
        price: 5000,
        timeWindow: {
          start: new Date(BASE + i * 2 * 60 * 60 * 1000),
          end: new Date(BASE + (i + 1) * 2 * 60 * 60 * 1000),
        },
        status: "open",
        publishedAt: new Date(BASE + i * 60 * 1000),
      });
      const grabbed = await rawRepo.claimJob(
        saved.id,
        DISPUTE_WORKER.id,
        new Date(),
      );
      const disputed = await rawRepo.transitionAssignment(
        { ...grabbed!, status: "disputed", disputedAt: new Date() },
        preconditionOf("grabbed", grabbed!),
      );
      fillerAssignments.push(disputed!);
    }

    // 补数后再读一次：total = 基线 + 新造条数；第 51 行按 offset 50 取——
    // 不管它落在 Acceptance 段还是质保段、是新造的还是基线里已有的。
    const expected = await rowsPage(51, 0);
    const total = baseline.total + fillerCount;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    expect(expected.total).toBe(total);
    const row51 = expected.rows[50]!;

    // operator-1（finance 档）别的 spec 可能刚登录过，loginSoon 兜 60 秒限频。
    await loginSoon(page, "+64210000004", "/");
    forbidDirectNavigation(page);
    await clickNav(page, /^Operator main navigation$/, /^Dispute$/);
    await expect(page).toHaveURL(/\/operator\/disputes$/);

    const pager = page.getByRole("navigation", { name: "Pagination" });
    // 第 1 页恰好 50 行，摘要的页数与总数 = 基线 + 新造条数算出的值。
    await expect(page.locator("tbody tr")).toHaveCount(PAGE_SIZE);
    await expect(
      pager.getByText(`Page 1 of ${pages} · ${total} total`),
    ).toBeVisible();

    await pager.getByRole("link", { name: "Next" }).click();
    await expect(page).toHaveURL(/\/operator\/disputes\?page=2$/);
    await expect(
      pager.getByText(`Page 2 of ${pages} · ${total} total`),
    ).toBeVisible();
    // 第 2 页从第 51 条开始：第一行就是按同一入口取的那行；行数 = 余量
    // （三页时整 50 行）。行序按 seq 确定，标题不唯一也按第一行断言。
    await expect(page.locator("tbody tr").first()).toContainText(row51.title);
    await expect(page.locator("tbody tr")).toHaveCount(
      Math.min(PAGE_SIZE, total - PAGE_SIZE),
    );
  } finally {
    // 队列还原成基线：filler 转成已验收（写法同 #3627 的 finally），
    // 断言中途失败也清理。
    for (const assignment of fillerAssignments) {
      await rawRepo.transitionAssignment(
        { ...assignment, status: "accepted", acceptedAt: new Date() },
        preconditionOf("disputed", assignment),
      );
    }
  }
});
