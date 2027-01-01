// Dispute 全退裁决的退款构成（#3773，#3685 拆出，ACC-018）：全额退款的
// 裁决经财务确认后，Requester 从导航「My jobs」进 Job 详情，Dispute 裁决卡
// 不再只有一句「已全额退款」，而是逐项列出三行：
//   en     Decision confirmed: full refund ruling. What was refunded:
//          Job amount — <按网关结果> NZ$120.00
//          Service Fee — Not refunded (NZ$…)
//          Payment Fee — Not refunded (NZ$…)
//   zh-CN  裁决已确认：全额退款，退款构成：
//          工单金额 — <按网关结果> NZ$120.00
//          平台服务费 — 不退（NZ$…）
//          支付手续费 — 不退（NZ$…）
// 工单金额行按网关结果显示（#3903，#3902 审核发现）：财务确认裁决只是
// 记账，钱要等退款派发。派发前是 Refund processing / 退款处理中（#3773
// 时确认裁决就写「已退」）；测试进程推进派发（Stripe 桩回成功）后，从
// 列表重新进详情才是 Refunded / 已退。两步都只有一格——行标签改叫
//「Job amount / 工单金额」，值是「状态 + 金额」，整格相等（没有别的状态格）。
// 金额以账本为准、不写死：工单金额 = 本 Job「Dispute: Refund Requester」
// 那一笔（等于 Job 价格）；两项不退的金额 = 这单留在 FEE / PAYMENT_FEE
// 的净额（netForJob）。全退不退这两项（ADR 0004 边界 1）。先断言两项
// 费用的账本净额大于 0——种子 general-repair 的两项费率都不是 0，不满足
// 就是夹具变了，后面「不退（NZ$…）」的断言也就没有意义。
//
// 种子里没有已结案的 Dispute，造数走 flow.ts 夹具（写法同
// requester-split-verdict-scenario）：发布（NZ$120.00）→ Grab + 签到 →
// 交证据 → 打回 → Worker 带照片发起 Dispute → Operator 提交全退裁决 →
// 第二位 Operator 确认（四眼原则）。确认即结案，不会留在 Operator Dispute
// 列表里（main-flow #1210）；全退不给 Worker 记 PAYABLE，不影响 #374。
//
// 截图（验收标准 3）：iPhone 15 视口（393×852，DPR 3）下裁决卡的一张视口
// 图（断言物理像素 = 视口 × DPR），中英各一张；另配整页图与裁决卡局部图。
// 存进 test-results/requester-full-refund-verdict。
// Requester 只登录一次（发码限频）；Operator 只走命令层。
import { copyFile, mkdir } from "node:fs/promises";

import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import { netForJob } from "../app/core/job-refund";
import type { Lang } from "../app/i18n";
import { formatNzd } from "../app/i18n/money";
import { advanceRefunds, repo } from "./support/db";
import {
  confirmMoneyVerdict,
  grabAndCheckIn,
  publishE2eJob,
  raiseE2eDisputeWithPhoto,
  rejectOnce,
  submitEvidence,
  submitMoneyVerdict,
} from "./support/flow";
import { takeShot } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

/** 本文件专用账号（号段不与别的文件共用）。 */
const ACCOUNTS = {
  requester: { id: "requester-3773", phone: "+642100377301", role: "requester" },
  worker: { id: "worker-3773", phone: "+642100377302", role: "worker" },
  operator: { id: "operator-3773", phone: "+642100377303", role: "operator" },
  confirmingOperator: {
    id: "operator-3773-confirm",
    phone: "+642100377304",
    role: "operator",
  },
} as const;

const JOB_TITLE = "E2E full refund verdict breakdown job";
const SHOTS = "test-results/requester-full-refund-verdict";

/** 票面指定的 iPhone 15（写法同 payment-fee-refund-scenario 的 iphone15 项）。 */
const IPHONE15 = {
  key: "iphone15",
  viewport: { width: 393, height: 852 },
  dpr: 3,
} as const;

test.use({ viewport: IPHONE15.viewport, deviceScaleFactor: IPHONE15.dpr });

/** 裁决卡：标题是 h2，卡片是它的父元素（写法同拆分结案的 spec）。 */
const verdictCard = (page: Page, title: string) =>
  page
    .getByRole("heading", { level: 2, name: title, exact: true })
    .locator("..");

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** toHaveText 传字符串是子串匹配：这里要整行相等，转成首尾锚定的正则。 */
const exact = (text: string) => new RegExp(`^${escapeRegExp(text)}$`);

/** 明细里一行的值（<dd>）：先按标签（<dt>）找到那一行，再取同一行里的值。
 *  Playwright 不给 term / definition 算可访问名称（带 name 查不到元素），
 *  标签按整行文本匹配。 */
const rowValue = (card: Locator, term: string) =>
  card
    .getByRole("term")
    .filter({ hasText: exact(term) })
    .locator("..")
    .getByRole("definition");

/** 明细表的三行：标签、值各按顺序整列比对，再逐行核对标签与值对得上。
 *  值传字符串的整格相等；工单金额行（#3903）传正则。 */
async function expectBreakdown(
  card: Locator,
  rows: ReadonlyArray<readonly [string, string | RegExp]>,
): Promise<void> {
  const matcher = (value: string | RegExp) =>
    typeof value === "string" ? exact(value) : value;
  await expect(card.getByRole("term")).toHaveText(
    rows.map(([label]) => exact(label)),
  );
  await expect(card.getByRole("definition")).toHaveText(
    rows.map(([, value]) => matcher(value)),
  );
  for (const [label, value] of rows) {
    await expect(rowValue(card, label)).toHaveText(matcher(value));
  }
}

/** 工单金额行按网关结果显示的状态（#3903）：派发前处理中，派发后已退。 */
type JobAmountStatus = "processing" | "refunded";

const JOB_AMOUNT_STATUS: Record<JobAmountStatus, Record<Lang, string>> = {
  processing: { en: "Refund processing", "zh-CN": "退款处理中" },
  refunded: { en: "Refunded", "zh-CN": "已退" },
};

/** 页面上的金额行（与页面同一个格式化函数；Money 组件：NZ$ 加两位小数）。
 *  工单金额行的值是「状态 + 金额」——多格时是几个「状态 金额」上下排，
 *  这里两步都只有一格，所以整格相等（首尾锚定），顺带断言没有别的状态
 *  格。状态与金额是相邻的两个行内元素，文字之间有没有空白由渲染决定，
 *  用 \s*。 */
function breakdownRows(
  lang: Lang,
  jobAmountStatus: JobAmountStatus,
  refundCents: number,
  feeNet: number,
  paymentFeeNet: number,
): ReadonlyArray<readonly [string, string | RegExp]> {
  const jobAmount = lang === "en" ? "Job amount" : "工单金额";
  const amount = formatNzd(refundCents, lang);
  const jobAmountRow: readonly [string, RegExp] = [
    jobAmount,
    new RegExp(
      `^${escapeRegExp(JOB_AMOUNT_STATUS[jobAmountStatus][lang])}\\s*${escapeRegExp(amount)}$`,
    ),
  ];
  if (lang === "en") {
    return [
      jobAmountRow,
      ["Service Fee", `Not refunded (${formatNzd(feeNet, lang)})`],
      ["Payment Fee", `Not refunded (${formatNzd(paymentFeeNet, lang)})`],
    ];
  }
  return [
    jobAmountRow,
    ["平台服务费", `不退（${formatNzd(feeNet, lang)}）`],
    ["支付手续费", `不退（${formatNzd(paymentFeeNet, lang)}）`],
  ];
}

async function openRequesterJob(page: Page, jobId: string): Promise<void> {
  // iPhone 15 宽度下外壳是底部 TabBar「Requester mobile navigation」，
  // 宽屏才是「Requester main navigation」，两套都配上。
  await clickNav(
    page,
    /^Requester (main|mobile) navigation$/,
    /^(My jobs|Jobs)$/,
  );
  await expect(page).toHaveURL(/\/requester\/jobs$/);
  // 列表的桌面表格与手机卡片各有一个标题链接，隐藏的那套不进可访问性
  // 树：按角色找只剩当前宽度下的一个，按地址找会撞成两条。再按详情页
  // 地址收窄，同名的别的单不进来。
  const title = page
    .getByRole("link", { name: JOB_TITLE, exact: true })
    .and(page.locator(`a[href="/requester/jobs/${jobId}"]`));
  await expect(title).toHaveCount(1);
  await title.click();
  await expect(page).toHaveURL(new RegExp(`/requester/jobs/${jobId}$`));
}

/** 裁决卡在 iPhone 15 视口下的截图（验收标准 3）：整张卡都在视口里，
 *  按机型视口截一张并断言物理像素，挂成附件，再复制到固定路径。 */
async function verdictShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  card: Locator,
): Promise<void> {
  await card.scrollIntoViewIfNeeded();
  await expect(card).toBeInViewport({ ratio: 1 });
  const file = await takeShot(
    testInfo,
    name,
    page,
    card,
    [],
    { viewport: IPHONE15.viewport, dpr: IPHONE15.dpr },
  );
  await copyFile(file, `${SHOTS}/${name}`);
}

test("全退结案：Requester 裁决卡逐项列出工单金额、Service Fee、Payment Fee 的退回情况，金额与账本一致；工单金额行派发前处理中、派发后已退（en / zh-CN，iPhone 15，#3773、#3903）", async ({
  page,
}, testInfo) => {
  // 建号查重再插：用例超时 Playwright 会重启 worker、对同一个共享库重跑，
  // 直接插会撞 users 手机号唯一约束（写法同 top-up-variation-scenario）。
  for (const account of Object.values(ACCOUNTS)) {
    if ((await repo.getUserByPhone(account.phone)) === undefined) {
      await repo.createUser(account);
    }
  }
  const byPhone = async (phone: string) =>
    (await repo.getUserByPhone(phone))!;
  const requester = await byPhone(ACCOUNTS.requester.phone);
  const worker = await byPhone(ACCOUNTS.worker.phone);
  const operator = await byPhone(ACCOUNTS.operator.phone);
  const confirmingOperator = await byPhone(ACCOUNTS.confirmingOperator.phone);

  const job = await publishE2eJob(requester.id, JOB_TITLE);
  const assignment = await grabAndCheckIn(worker.id, job.id);
  await submitEvidence(worker.id, assignment.id);
  await rejectOnce(requester.id, assignment.id);
  await raiseE2eDisputeWithPhoto(worker.id, assignment.id);
  await submitMoneyVerdict(operator.id, assignment.id, {
    kind: "refundRequester",
  });
  await confirmMoneyVerdict(confirmingOperator.id, assignment.id);

  // 账本口径（页面显示的金额要与这里一致）：全退只写一笔给 Requester
  // 的退款分录，金额 = Job 价格；两项费用留在各自的账户里。
  const ledger = await repo.listLedgerEntries();
  const refundEntries = ledger.filter(
    (entry) =>
      entry.jobId === job.id && entry.memo === "Dispute: Refund Requester",
  );
  expect(refundEntries).toHaveLength(1);
  expect(refundEntries[0]!.to).toBe(`REQUESTER:${requester.id}`);
  expect(refundEntries[0]!.amount).toBe(job.price);
  const refundCents = refundEntries[0]!.amount;
  const { feeNet, paymentFeeNet } = netForJob(job.id, ledger);
  expect(feeNet, "这单的 Service Fee 账本净额应大于 0").toBeGreaterThan(0);
  expect(
    paymentFeeNet,
    "这单的 Payment Fee 账本净额应大于 0",
  ).toBeGreaterThan(0);
  // 全退不给 Worker 记钱。
  expect(
    ledger.filter(
      (entry) =>
        entry.jobId === job.id && entry.to === `PAYABLE:${worker.id}`,
    ),
  ).toHaveLength(0);

  // 派发前（#3903）：网关退款与差额记录里都还没有这笔分录——财务确认
  // 裁决只是记账，钱要等退款派发（Web 服务进程不会自己推进）。
  const beforeDispatch = await repo.listGatewayRefundOutcomes([job.id]);
  expect(
    [...beforeDispatch.refunds, ...beforeDispatch.shortfalls].map(
      (record) => record.ledgerEntryId,
    ),
  ).not.toContain(refundEntries[0]!.id);

  await login(page, ACCOUNTS.requester.phone, "/");
  forbidDirectNavigation(page);
  await openRequesterJob(page, job.id);

  // iPhone 15 视口（验收标准 3 的截图尺寸）。
  expect(page.viewportSize()).toEqual({ ...IPHONE15.viewport });
  expect(await page.evaluate(() => window.devicePixelRatio)).toBe(
    IPHONE15.dpr,
  );

  await mkdir(SHOTS, { recursive: true });

  // en，派发前：引导句是卡片的第一段；工单金额行是 Refund processing——
  // 不能确认裁决就写「已退」（#3903）；两项费用行照常。
  const card = verdictCard(page, "Dispute");
  await expect(card).toHaveCount(1);
  await expect(card.locator("p").first()).toContainText(
    "Decision confirmed: full refund ruling. What was refunded:",
  );
  await expectBreakdown(
    card,
    breakdownRows("en", "processing", refundCents, feeNet, paymentFeeNet),
  );

  // 推进派发（Stripe 桩回成功）：按库确认这笔已退——有且只有一条网关
  // 退款记录、金额等于分录。
  await advanceRefunds();
  const afterDispatch = await repo.listGatewayRefundOutcomes([job.id]);
  const gatewayRefunds = afterDispatch.refunds.filter(
    (record) => record.ledgerEntryId === refundEntries[0]!.id,
  );
  expect(gatewayRefunds, "全退分录推进后应有一笔网关退款").toHaveLength(1);
  expect(gatewayRefunds[0]!.amount).toBe(refundCents);
  expect(afterDispatch.shortfalls).toHaveLength(0);

  // 派发后从列表重新进详情（不直接输网址）：工单金额行才是 Refunded。
  await openRequesterJob(page, job.id);
  await expect(card).toHaveCount(1);
  await expectBreakdown(
    card,
    breakdownRows("en", "refunded", refundCents, feeNet, paymentFeeNet),
  );
  await expect(
    card.getByText("This decision is final.", { exact: true }),
  ).toHaveCount(1);
  // 先确认卡与三行存在且唯一（上面），再断言旧的整句与旧标签不出现。
  await expect(card.getByText("Service Fee not refunded")).toHaveCount(0);
  await expect(card.getByText("Job price", { exact: true })).toHaveCount(0);
  await expect(
    page.getByText("the full amount was refunded to you"),
  ).toHaveCount(0);
  await fullPageScreenshot(page, `${SHOTS}/01-full-refund-verdict-en.png`);
  await verdictShot(
    testInfo,
    "02-full-refund-verdict-iphone15-en.png",
    page,
    card,
  );
  await card.screenshot({ path: `${SHOTS}/03-full-refund-card-en.png` });

  // zh-CN：切语言回到同一详情页（/lang 表单，不算直接导航），断言完切回 en。
  const detailUrl = `/requester/jobs/${job.id}`;
  try {
    await switchLang(page, "zh-CN", detailUrl);
    const zhCard = verdictCard(page, "Dispute 裁决");
    await expect(zhCard).toHaveCount(1);
    await expect(zhCard.locator("p").first()).toContainText(
      "裁决已确认：全额退款，退款构成：",
    );
    await expectBreakdown(
      zhCard,
      breakdownRows("zh-CN", "refunded", refundCents, feeNet, paymentFeeNet),
    );
    await expect(
      zhCard.getByText("裁决为终局", { exact: true }),
    ).toHaveCount(1);
    await expect(zhCard.getByText("全额退给你（")).toHaveCount(0);
    // 先确认卡与三行存在且唯一（上面），再断言旧标签不出现。
    await expect(
      zhCard.getByText("工单价格", { exact: true }),
    ).toHaveCount(0);
    await fullPageScreenshot(page, `${SHOTS}/04-full-refund-verdict-zh-CN.png`);
    await verdictShot(
      testInfo,
      "05-full-refund-verdict-iphone15-zh-CN.png",
      page,
      zhCard,
    );
    await zhCard.screenshot({
      path: `${SHOTS}/06-full-refund-card-zh-CN.png`,
    });
  } finally {
    await switchLang(page, "en", detailUrl);
    await expect(verdictCard(page, "Dispute")).toHaveCount(1);
  }
});
