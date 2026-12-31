// Assignment 详情页表单的网络中断（#3217，#3133 补漏）：详情页上除签到
// 外所有会 POST 的表单（完工凭证、Variation、免责退出、评分、发起
// Dispute、No-show 申诉、返修的接受 / 拒绝 / 提交、放弃）断网时在各自
// 的提交按钮上方显示「网络连接丢失」提示并保留已填文字与已选照片——
// 之前只是不再跳 500 页、按钮恢复可点，工人会误以为已经提交成功。
// 做法同 #3133 的 clientAction：fetch 因断网抛 TypeError 时返回
// { networkError: true, intent, claimId } 留在原页；真实 4xx / 5xx 原样
// 抛出（另有 500 用例锁「走错误页、不出网络提示」）。不自动重放：拦截
// 期间每次提交只发出 1 次 POST（按被 abort 的 POST 计数断言，状态也不
// 推进），恢复后人工再点一次才成功。断网用 page.route abort 拦本路由 .data 的 POST，写法同
// form-network-error-g3.spec.ts；状态全部在测试进程里造（publishE2eJob
// → grab → checkIn → …，Worker 界面只负责断网提交与断言），每个状态尽
// 量覆盖多个表单。账号：专用号段 +6421000322xx（发码 60 秒限频，Worker
// 整场只登录一次，流程用例复用 storageState，写法同 g3）。
//
// 文件名按字母序排在 main-flow、payout-walkthrough 及各 Dispute 场景之后
//（workers: 1，共享库）：本文件会留下一张 disputed 单和一张 refused 的
// Warranty Claim，并给没绑银行账户的 Worker 记 PAYABLE；排在前面会改坏
// main-flow「Operator Dispute 列表恰好 1 行」等写死行数的断言（#3264 CI）。
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

import { FakeNotifier } from "../app/core/fakes";
import { noShowRule } from "../app/core/no-show-rule";

import { pool, repo } from "./support/db";
import {
  acceptAssignment,
  grab,
  grabAndCheckIn,
  PLACEHOLDER_JPEG_PHOTO,
  proposeVariation,
  publishE2eJob,
  raiseWarrantyClaim,
  rejectOnce,
  rejectVariation,
  submitEvidence,
} from "./support/flow";
import { loginSoon } from "./support/login";

const REQUESTER_ID = "requester-3217";
const REQUESTER_PHONE = "+642100032201";
const WORKER_ID = "worker-3217";
const WORKER_PHONE = "+642100032202";

/** 中断提示（en 账号）与 root ErrorBoundary 的 500 标题（不得出现）。 */
const EN_ALERT = "Network connection lost.";
const ERROR_TITLE = "Something went wrong";

/** 票面指定的手机（Worker 用 Pixel 8，同 form-network-error-g3）。 */
const PIXEL8 = { width: 412, height: 915, dpr: 2.625 };

/** 提交按钮文案（en 字典，改字典时这里一起改）。 */
const SUBMIT_EVIDENCE = "Submit evidence";
const SEND_FOR_APPROVAL = "Send for approval";
const WITHDRAW = "Withdraw without penalty";
// VAR-006（#3758）确认框的确认按钮（en 字典，改字典时这里一起改）。
const CONFIRM_WITHDRAW = "Confirm withdrawal";
const SUBMIT_RATING = "Submit rating";
const SUBMIT_DISPUTE = "Submit dispute";
const APPEAL = "Appeal (I was actually there)";
const ACCEPT_REPAIR = "Accept repair";
const REFUSE = "Refuse";
const SUBMIT_REPAIR = "Submit repair";
const ABANDON = "Abandon this assignment";

/** 各用例的 Job 标题（互不相同，库里不重）。 */
const JOB_TITLES = {
  evidence: "E2E 3217 checkedIn forms job",
  withdraw: "E2E 3217 withdraw job",
  rate: "E2E 3217 rate job",
  dispute: "E2E 3217 dispute job",
  noShow: "E2E 3217 no-show appeal job",
  warrantyAccept: "E2E 3217 warranty accept job",
  warrantyRefuse: "E2E 3217 warranty refuse job",
  serverError: "E2E 3217 server error job",
} as const;

/**
 * 只拦本路由 .data 的 POST（GET 照常放行），写法同 #3133 的 abortPost。
 * 返回被 abort 的 POST 计数：拦截期间 POST 全被 abort，客户端就算自动
 * 重发状态也不会推进，「不重放」只能靠计数证明。
 */
async function abortPost(
  page: Page,
  path: string,
): Promise<{ count: () => number }> {
  let posts = 0;
  await page.route(`**${path}.data*`, (route) => {
    if (route.request().method() !== "POST") return route.continue();
    posts += 1;
    return route.abort();
  });
  return { count: () => posts };
}

/** 500 错误页不得出现（否定断言都放在有存在性断言的用例里，#1101）。 */
async function expectNoErrorPage(page: Page): Promise<void> {
  await expect(
    page.getByRole("heading", { name: ERROR_TITLE }),
  ).toHaveCount(0);
}

/** 本表单的中断提示：testid 与文案都断言（只看 testid 会漏掉文案错）。 */
function networkAlert(page: Page, testId: string) {
  return page.getByTestId(testId).filter({ hasText: EN_ALERT });
}

/** file input 里已选的文件数（#3133 同款断言：不重挂载才保得住）。收
 *  Locator 不收全局 selector：rejected 状态页有多个 photos 控件（返工
 *  重交 + 发起 Dispute），调用方按表单收窄后传入。 */
async function fileCount(input: Locator): Promise<number> {
  return await input.evaluate((el) => (el as HTMLInputElement).files?.length ?? 0);
}

/** Claim 的当前状态（状态推进由库断言，不只看页面反馈）。 */
async function claimStatus(claimId: string): Promise<string | undefined> {
  const rows = await pool.query(
    "select status from warranty_claims where id = $1",
    [claimId],
  );
  const row = rows.rows[0] as { status: string } | undefined;
  return row?.status;
}

test.describe.serial("Assignment 详情表单网络中断（#3217）", () => {
  let workerState: Awaited<ReturnType<BrowserContext["storageState"]>>;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    // 建号查重再插（写法同 form-network-error-g3）：测试超时会让
    // Playwright 重启 worker、beforeAll 对同一个共享库重跑。
    if ((await repo.getUserByPhone(REQUESTER_PHONE)) === undefined) {
      await repo.createUser({
        id: REQUESTER_ID,
        phone: REQUESTER_PHONE,
        role: "requester",
      });
    }
    if ((await repo.getUserByPhone(WORKER_PHONE)) === undefined) {
      await repo.createUser({
        id: WORKER_ID,
        phone: WORKER_PHONE,
        role: "worker",
      });
    }
    const context = await browser.newContext({
      viewport: PIXEL8,
      deviceScaleFactor: PIXEL8.dpr,
    });
    const page = await context.newPage();
    await loginSoon(page, WORKER_PHONE, "/worker/me");
    workerState = await context.storageState();
    await context.close();
  });

  /** 用 storageState 开 Worker 的 Assignment 详情页并等水合。 */
  async function openAssignmentPage(
    browser: ReturnType<BrowserContext["browser"]> | undefined,
    assignmentId: string,
  ): Promise<{ context: BrowserContext; page: Page }> {
    const context = await browser!.newContext({
      storageState: workerState,
      viewport: PIXEL8,
      deviceScaleFactor: PIXEL8.dpr,
    });
    const page = await context.newPage();
    await page.goto(`/worker/assignments/${assignmentId}`);
    await page.waitForLoadState("networkidle");
    return { context, page };
  }

  test("checkedIn：完工凭证断网提示并保留内容、其他表单不亮；Variation 与放弃各自提示；恢复后重交成功", async ({
    browser,
  }) => {
    const job = await publishE2eJob(REQUESTER_ID, JOB_TITLES.evidence);
    const assignment = await grabAndCheckIn(WORKER_ID, job.id);
    const path = `/worker/assignments/${assignment.id}`;
    const { context, page } = await openAssignmentPage(browser, assignment.id);
    try {
      // 水合翻面后再动文件控件（#2642，写法同 g3 的签到用例）。完工
      // 照片按类别最少张数选（general-repair minPhotos=2，#405/#2419）：
      // 只选 1 张恢复后重交会被 tooFew 400 打回，不是本票要验的路径。
      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
      await page.locator('input[name="photos"]').setInputFiles([
        PLACEHOLDER_JPEG_PHOTO,
        { ...PLACEHOLDER_JPEG_PHOTO, name: "placeholder-2.jpg" },
      ]);
      await page
        .locator('textarea[name="note"]')
        .fill("All done, ready for acceptance.");

      // 断网提交完工凭证：留在原页、本表单按钮上方出提示；Variation 与
      // 放弃（同一页的另两个表单）的提示不亮——clientAction 按 intent
      // 区分，完工凭证失败不能点亮别的表单。
      const aborted = await abortPost(page, path);
      await page
        .getByRole("button", { name: SUBMIT_EVIDENCE, exact: true })
        .click();
      await expect(networkAlert(page, "evidence-network-error")).toHaveCount(
        1,
      );
      await expect(networkAlert(page, "evidence-network-error")).toBeVisible();
      await expect.poll(() => aborted.count()).toBe(1);
      await expect(page.getByTestId("variation-network-error")).toHaveCount(0);
      await expect(page.getByTestId("abandon-network-error")).toHaveCount(0);
      await expect(page.locator('textarea[name="note"]')).toHaveValue(
        "All done, ready for acceptance.",
      );
      expect(await fileCount(page.locator('input[name="photos"]'))).toBe(2);
      await expectNoErrorPage(page);
      expect(new URL(page.url()).pathname).toBe(path);

      // 同一页断网提交 Variation：提示亮在 Variation 表单上，金额与说明
      // 保留（此前完工凭证的提示随 actionData 换成 Variation 的）。
      await page.locator('input[name="variationAmount"]').fill("50");
      await page
        .locator('textarea[name="variationNote"]')
        .fill("Extra deck repair needed.");
      await page
        .getByRole("button", { name: SEND_FOR_APPROVAL, exact: true })
        .click();
      await expect(networkAlert(page, "variation-network-error")).toHaveCount(
        1,
      );
      await expect(
        networkAlert(page, "variation-network-error"),
      ).toBeVisible();
      await expect.poll(() => aborted.count()).toBe(2);
      // 同一时刻只有一个表单亮提示：完工凭证的提示随这次中断的提交清掉。
      await expect(page.getByTestId("evidence-network-error")).toHaveCount(0);
      await expect(page.locator('input[name="variationAmount"]')).toHaveValue(
        "50",
      );
      await expect(page.locator('textarea[name="variationNote"]')).toHaveValue(
        "Extra deck repair needed.",
      );
      await expectNoErrorPage(page);

      // 放弃（useSubmit + 确认框）：断网确认后框已关、提示亮在「放弃」
      // 按钮上方。
      await page
        .getByRole("button", { name: ABANDON, exact: true })
        .click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: ABANDON, exact: true })
        .click();
      await expect(networkAlert(page, "abandon-network-error")).toHaveCount(1);
      await expect(networkAlert(page, "abandon-network-error")).toBeVisible();
      await expect.poll(() => aborted.count()).toBe(3);
      await expectNoErrorPage(page);
      // 三次中断的 POST 各只发出一次（不自动重放，上面逐次按计数断言）；
      // 状态也仍是 checkedIn。
      expect((await repo.getAssignment(assignment.id))?.status).toBe(
        "checkedIn",
      );

      // 恢复后重交完工凭证：成功推进。注意中断提示在「提交开始」就被
      // React Router 清掉（startNavigation 把 actionData 置空），提示消失
      // 不是成功信号；POST 在途时 SQL 会读到旧状态，状态推进要轮询等落库。
      await page.unroute(`**${path}.data*`);
      await page
        .getByRole("button", { name: SUBMIT_EVIDENCE, exact: true })
        .click();
      await expect
        .poll(async () => (await repo.getAssignment(assignment.id))?.status, {
          timeout: 15_000,
        })
        .toBe("evidenceSubmitted");
      await expect(page.getByTestId("evidence-network-error")).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test("Variation 被拒后免责退出：断网提示在按钮上方，恢复后退出成功", async ({
    browser,
  }) => {
    const job = await publishE2eJob(REQUESTER_ID, JOB_TITLES.withdraw);
    const assignment = await grabAndCheckIn(WORKER_ID, job.id);
    await proposeVariation(WORKER_ID, assignment.id, {
      amount: 100,
      note: "Extra deck work.",
    });
    await rejectVariation(REQUESTER_ID, assignment.id);
    const path = `/worker/assignments/${assignment.id}`;
    const { context, page } = await openAssignmentPage(browser, assignment.id);
    try {
      const aborted = await abortPost(page, path);
      // VAR-006（#3758）：免责退出走确认框，点确认才发出 POST（被拦，
      // 框已关、提示亮在触发按钮上方）。
      await page.getByRole("button", { name: WITHDRAW, exact: true }).click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: CONFIRM_WITHDRAW, exact: true })
        .click();
      await expect(networkAlert(page, "withdraw-network-error")).toHaveCount(1);
      await expect(networkAlert(page, "withdraw-network-error")).toBeVisible();
      await expect.poll(() => aborted.count()).toBe(1);
      await expectNoErrorPage(page);
      expect(new URL(page.url()).pathname).toBe(path);
      // 中断的 POST 只发出一次（上面按计数断言），状态也没退。rejectVariation 只把 Variation
      // 标 rejected、Assignment 仍是 checkedIn（respondToLatestVariation
      // 不动 status），没退的证据就是停在 checkedIn。
      expect((await repo.getAssignment(assignment.id))?.status).toBe(
        "checkedIn",
      );

      await page.unroute(`**${path}.data*`);
      // 恢复后重试：确认框已随失败关掉，重新打开再确认一次。
      await page.getByRole("button", { name: WITHDRAW, exact: true }).click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: CONFIRM_WITHDRAW, exact: true })
        .click();
      // 同上：提示随提交开始清掉，状态推进轮询等落库。
      await expect
        .poll(async () => (await repo.getAssignment(assignment.id))?.status, {
          timeout: 15_000,
        })
        .toBe("withdrawn");
      await expect(page.getByTestId("withdraw-network-error")).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test("评分：断网提示出现且已选分数保留，恢复后评分成功", async ({
    browser,
  }) => {
    const job = await publishE2eJob(REQUESTER_ID, JOB_TITLES.rate);
    const assignment = await grabAndCheckIn(WORKER_ID, job.id);
    await submitEvidence(WORKER_ID, assignment.id);
    await acceptAssignment(REQUESTER_ID, assignment.id);
    const path = `/worker/assignments/${assignment.id}`;
    const { context, page } = await openAssignmentPage(browser, assignment.id);
    try {
      const aborted = await abortPost(page, path);
      await page.locator('input[name="score"][value="5"]').check();
      await page
        .getByRole("button", { name: SUBMIT_RATING, exact: true })
        .click();
      await expect(networkAlert(page, "rating-network-error")).toHaveCount(1);
      await expect(networkAlert(page, "rating-network-error")).toBeVisible();
      await expect.poll(() => aborted.count()).toBe(1);
      await expect(page.locator('input[name="score"][value="5"]')).toBeChecked();
      await expectNoErrorPage(page);

      await page.unroute(`**${path}.data*`);
      await page
        .getByRole("button", { name: SUBMIT_RATING, exact: true })
        .click();
      // 评分成功：表单被「Rated」卡替换（要等 redirect 之后的 loader 重
      // 取，这个信号自己会等）；中断提示随 actionData 清掉。Rated 卡的
      // 文字是「Rated + 分数」连排，按前缀正则匹配。
      await expect(
        page.getByRole("button", { name: SUBMIT_RATING, exact: true }),
      ).toHaveCount(0);
      await expect(page.getByText(/^Rated/)).toBeVisible();
      await expect(page.getByTestId("rating-network-error")).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test("发起 Dispute：断网提示出现、说明与照片保留，恢复后提交成功", async ({
    browser,
  }) => {
    const job = await publishE2eJob(REQUESTER_ID, JOB_TITLES.dispute);
    const assignment = await grabAndCheckIn(WORKER_ID, job.id);
    await submitEvidence(WORKER_ID, assignment.id);
    await rejectOnce(REQUESTER_ID, assignment.id);
    const path = `/worker/assignments/${assignment.id}`;
    const { context, page } = await openAssignmentPage(browser, assignment.id);
    try {
      // rejected 状态页上完工凭证表单（返工重交）也有名为 photos 的
      // 控件：全部定位都收进 Dispute 表单（按 intent 区分）。
      const disputeForm = page.locator(
        'form:has(input[name="intent"][value="raiseDispute"])',
      );
      const aborted = await abortPost(page, path);
      await disputeForm.locator('textarea[name="statement"]').fill(
        "The fence paint is peeling already.",
      );
      await disputeForm
        .locator('input[name="photos"]')
        .setInputFiles(PLACEHOLDER_JPEG_PHOTO);
      await page
        .getByRole("button", { name: SUBMIT_DISPUTE, exact: true })
        .click();
      await expect(
        networkAlert(page, "raise-dispute-network-error"),
      ).toHaveCount(1);
      await expect(
        networkAlert(page, "raise-dispute-network-error"),
      ).toBeVisible();
      await expect.poll(() => aborted.count()).toBe(1);
      await expect(disputeForm.locator('textarea[name="statement"]')).toHaveValue(
        "The fence paint is peeling already.",
      );
      expect(
        await fileCount(disputeForm.locator('input[name="photos"]')),
      ).toBe(1);
      await expectNoErrorPage(page);
      expect(new URL(page.url()).pathname).toBe(path);

      await page.unroute(`**${path}.data*`);
      await page
        .getByRole("button", { name: SUBMIT_DISPUTE, exact: true })
        .click();
      // 同上：提示随提交开始清掉，状态推进轮询等落库。
      await expect
        .poll(async () => (await repo.getAssignment(assignment.id))?.status, {
          timeout: 15_000,
        })
        .toBe("disputed");
      await expect(
        page.getByTestId("raise-dispute-network-error"),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test("No-show 申诉：断网提示出现、说明保留，恢复后提交成功进入申诉处理中", async ({
    browser,
  }) => {
    // 判 No-show 的状态在测试进程里造（写法同 no-show-appeal.spec）：
    // 回拨 Time Window 过截止、跑一轮 noShowRule（生产里在调度进程跑）。
    const job = await publishE2eJob(REQUESTER_ID, JOB_TITLES.noShow);
    const assignment = await grab(WORKER_ID, job.id);
    const moved = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
      [job.id],
    );
    expect(moved.rowCount).toBe(1);
    await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
    const judged = await repo.getAssignment(assignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeInstanceOf(Date);

    const path = `/worker/assignments/${assignment.id}`;
    const { context, page } = await openAssignmentPage(browser, assignment.id);
    try {
      const aborted = await abortPost(page, path);
      await page
        .locator('textarea[name="noShowAppealStatement"]')
        .fill("I was on site before the window started.");
      await page.getByRole("button", { name: APPEAL, exact: true }).click();
      await expect(
        networkAlert(page, "no-show-appeal-network-error"),
      ).toHaveCount(1);
      await expect(
        networkAlert(page, "no-show-appeal-network-error"),
      ).toBeVisible();
      await expect.poll(() => aborted.count()).toBe(1);
      await expect(
        page.locator('textarea[name="noShowAppealStatement"]'),
      ).toHaveValue("I was on site before the window started.");
      await expectNoErrorPage(page);

      await page.unroute(`**${path}.data*`);
      await page.getByRole("button", { name: APPEAL, exact: true }).click();
      await expect(
        page.getByText("Appeal under review", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByTestId("no-show-appeal-network-error"),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test("Warranty Claim：断网接受的提示在按钮上方；接受成功后断网提交返修、照片说明保留；恢复后提交成功", async ({
    browser,
  }) => {
    // general-repair 的质保期 30 天：验收后 Requester 能发起 Claim。
    const job = await publishE2eJob(REQUESTER_ID, JOB_TITLES.warrantyAccept);
    const assignment = await grabAndCheckIn(WORKER_ID, job.id);
    await submitEvidence(WORKER_ID, assignment.id);
    await acceptAssignment(REQUESTER_ID, assignment.id);
    const claim = await raiseWarrantyClaim(
      REQUESTER_ID,
      assignment.id,
      "The tap is leaking again.",
    );
    const path = `/worker/assignments/${assignment.id}`;
    const { context, page } = await openAssignmentPage(browser, assignment.id);
    try {
      // open 的 Claim：断网点「接受」→ 提示亮在按钮行上方；拒绝的提示
      // 不亮（按 intent 区分）。
      const aborted = await abortPost(page, path);
      await page
        .getByRole("button", { name: ACCEPT_REPAIR, exact: true })
        .click();
      await expect(
        networkAlert(page, "warranty-claim-accept-network-error"),
      ).toHaveCount(1);
      await expect(
        networkAlert(page, "warranty-claim-accept-network-error"),
      ).toBeVisible();
      await expect.poll(() => aborted.count()).toBe(1);
      await expect(
        page.getByTestId("warranty-claim-refuse-network-error"),
      ).toHaveCount(0);
      await expectNoErrorPage(page);
      expect(await claimStatus(claim.id)).toBe("open");

      // 恢复后接受成功：Claim 转 accepted，提交返修表单出现。
      await page.unroute(`**${path}.data*`);
      await page
        .getByRole("button", { name: ACCEPT_REPAIR, exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: SUBMIT_REPAIR, exact: true }),
      ).toBeVisible();
      expect(await claimStatus(claim.id)).toBe("accepted");

      // 断网提交返修：照片控件翻面（#2642）后再选文件；提示亮在提交
      // 按钮上方、照片与说明保留。
      const abortedRepair = await abortPost(page, path);
      await expect(page.getByText("Take photo", { exact: true })).toBeVisible();
      await page
        .locator('input[name="repairPhotos"]')
        .setInputFiles(PLACEHOLDER_JPEG_PHOTO);
      await page
        .locator('textarea[name="repairNote"]')
        .fill("Replaced the washer, no more leak.");
      await page
        .getByRole("button", { name: SUBMIT_REPAIR, exact: true })
        .click();
      await expect(
        networkAlert(page, "warranty-repair-network-error"),
      ).toHaveCount(1);
      await expect(
        networkAlert(page, "warranty-repair-network-error"),
      ).toBeVisible();
      await expect.poll(() => abortedRepair.count()).toBe(1);
      await expect(page.locator('textarea[name="repairNote"]')).toHaveValue(
        "Replaced the washer, no more leak.",
      );
      expect(await fileCount(page.locator('input[name="repairPhotos"]'))).toBe(
        1,
      );
      await expectNoErrorPage(page);
      expect(await claimStatus(claim.id)).toBe("accepted");

      // 恢复后提交成功：Claim 转 repairSubmitted（轮询等落库，同上），
      // 提示随后清掉。
      await page.unroute(`**${path}.data*`);
      await page
        .getByRole("button", { name: SUBMIT_REPAIR, exact: true })
        .click();
      await expect
        .poll(async () => claimStatus(claim.id), { timeout: 15_000 })
        .toBe("repairSubmitted");
      await expect(
        page.getByTestId("warranty-repair-network-error"),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test("Warranty Claim 拒绝：断网提示在按钮上方，恢复后拒绝成功", async ({
    browser,
  }) => {
    const job = await publishE2eJob(REQUESTER_ID, JOB_TITLES.warrantyRefuse);
    const assignment = await grabAndCheckIn(WORKER_ID, job.id);
    await submitEvidence(WORKER_ID, assignment.id);
    await acceptAssignment(REQUESTER_ID, assignment.id);
    const claim = await raiseWarrantyClaim(
      REQUESTER_ID,
      assignment.id,
      "The shelf rail is bent.",
    );
    const path = `/worker/assignments/${assignment.id}`;
    const { context, page } = await openAssignmentPage(browser, assignment.id);
    try {
      const aborted = await abortPost(page, path);
      await page.getByRole("button", { name: REFUSE, exact: true }).click();
      await expect(
        networkAlert(page, "warranty-claim-refuse-network-error"),
      ).toHaveCount(1);
      await expect(
        networkAlert(page, "warranty-claim-refuse-network-error"),
      ).toBeVisible();
      await expect.poll(() => aborted.count()).toBe(1);
      await expect(
        page.getByTestId("warranty-claim-accept-network-error"),
      ).toHaveCount(0);
      await expectNoErrorPage(page);
      expect(await claimStatus(claim.id)).toBe("open");

      await page.unroute(`**${path}.data*`);
      await page.getByRole("button", { name: REFUSE, exact: true }).click();
      // 同上：提示随提交开始清掉，状态推进轮询等落库。
      await expect
        .poll(async () => claimStatus(claim.id), { timeout: 15_000 })
        .toBe("refused");
      await expect(
        page.getByTestId("warranty-claim-refuse-network-error"),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test("服务端 500 不是断网：走原有错误页、不出网络提示（4xx/5xx 行为不变）", async ({
    browser,
  }) => {
    const job = await publishE2eJob(REQUESTER_ID, JOB_TITLES.serverError);
    const assignment = await grabAndCheckIn(WORKER_ID, job.id);
    await submitEvidence(WORKER_ID, assignment.id);
    await acceptAssignment(REQUESTER_ID, assignment.id);
    const path = `/worker/assignments/${assignment.id}`;
    const { context, page } = await openAssignmentPage(browser, assignment.id);
    try {
      // .data 的 POST 回 500：React Router 抛 route error（非 TypeError），
      // withNetworkError 不接——root ErrorBoundary 换掉整页，任何表单都
      // 不出网络提示。这是既有行为，本票不改。
      await page.route(`**${path}.data*`, (route) =>
        route.request().method() === "POST"
          ? route.fulfill({
              status: 500,
              contentType: "text/plain",
              body: "boom",
            })
          : route.continue(),
      );
      await page.locator('input[name="score"][value="5"]').check();
      await page
        .getByRole("button", { name: SUBMIT_RATING, exact: true })
        .click();
      await expect(
        page.getByRole("heading", { name: ERROR_TITLE }),
      ).toBeVisible();
      for (const testId of [
        "evidence-network-error",
        "variation-network-error",
        "rating-network-error",
        "abandon-network-error",
      ]) {
        await expect(page.getByTestId(testId)).toHaveCount(0);
      }
    } finally {
      await context.close();
    }
  });
});
