// Dispute 结案徽章 2/4（#2164，#956 拆；ADR 0004：Grab 之后 Service Fee
// 一律不退）：拆分结案后，Requester 从导航「My jobs」进 Job 详情，裁决卡
// en 写「Decision confirmed: the amount was split (refunded to you NZ$48.00,
// Service Fee not refunded).」，切 zh-CN 写「裁决已确认：按比例拆分（退给你
// NZ$48.00，平台服务费不退）。」。
//
// 种子里没有拆分结案的 Dispute，造数走 flow.ts 夹具：发布（价格
// NZ$120.00）→ Grab + 签到 → 交证据 → 打回 → Worker 带照片发起 Dispute →
// Operator 提交拆分裁决（workerBps 6000：Worker 拿 NZ$72.00，退 Requester
// NZ$48.00）→ 第二位 Operator 确认（四眼原则）。确认即结案，这一单不会
// 留在 Operator Dispute 列表里（main-flow #1210）。
//
// 文件名按字母序排在 main-flow、payout-walkthrough 之后（workers: 1）：
// 拆分结案会给 Worker 记一笔 PAYABLE，worker-2164 没绑银行账户，排在
// main-flow 前面会改坏 #374「Payables waiting on a bank account」写死的
// 行数。只有 Requester 登录页面（号码 +64212164001，整场登录一次），
// Worker / Operator 只走命令层、不占发码限频。
import { expect, test, type Page } from "@playwright/test";

import type { Job } from "../app/core/ports";
import { repo } from "./support/db";
import {
  confirmMoneyVerdict,
  grabAndCheckIn,
  publishE2eJob,
  raiseE2eDisputeWithPhoto,
  rejectOnce,
  submitEvidence,
  submitMoneyVerdict,
} from "./support/flow";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const ACCOUNTS = {
  requester: { id: "requester-2164", phone: "+64212164001", role: "requester" },
  worker: { id: "worker-2164", phone: "+64212164002", role: "worker" },
  operator: { id: "operator-2164", phone: "+64212164003", role: "operator" },
  confirmingOperator: {
    id: "operator-2164-confirm",
    phone: "+64212164004",
    role: "operator",
  },
} as const;

const JOB_TITLE = "E2E split verdict scenario job";
const SHOTS = "test-results/requester-split-verdict";

/** 裁决卡：标题是 h2，卡片是它的父元素（写法同路由里的裁决状态卡）。 */
const verdictCard = (page: Page, title: string) =>
  page
    .getByRole("heading", { level: 2, name: title, exact: true })
    .locator("..");

async function openRequesterJob(page: Page, job: Job): Promise<void> {
  await clickNav(page, /^Requester main navigation$/, /^(My jobs|Jobs)$/);
  await expect(page).toHaveURL(/\/requester\/jobs$/);
  const title = page.getByRole("link", { name: job.title, exact: true });
  await expect(title).toHaveCount(1);
  await title.click();
  await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
}

test("拆分结案：Requester 裁决卡写明退给自己的金额且 Service Fee 不退（en / zh-CN，#2164）", async ({
  page,
}) => {
  for (const account of Object.values(ACCOUNTS)) {
    await repo.createUser(account);
  }
  const job = await publishE2eJob(ACCOUNTS.requester.id, JOB_TITLE);
  const assignment = await grabAndCheckIn(ACCOUNTS.worker.id, job.id);
  await submitEvidence(ACCOUNTS.worker.id, assignment.id);
  await rejectOnce(ACCOUNTS.requester.id, assignment.id);
  await raiseE2eDisputeWithPhoto(ACCOUNTS.worker.id, assignment.id);
  await submitMoneyVerdict(ACCOUNTS.operator.id, assignment.id, {
    kind: "split",
    workerBps: 6000,
  });
  await confirmMoneyVerdict(ACCOUNTS.confirmingOperator.id, assignment.id);

  await login(page, ACCOUNTS.requester.phone, "/");
  forbidDirectNavigation(page);
  await openRequesterJob(page, job);

  // en：前缀「Decision confirmed: 」与句子在同一段落里，段落文本整句断言；
  //「This decision is final.」是段落里的子元素，单独断言。
  const card = verdictCard(page, "Dispute");
  await expect(card).toHaveCount(1);
  const sentence = card.locator("p").first();
  await expect(sentence).toContainText(
    "Decision confirmed: the amount was split (refunded to you NZ$48.00, Service Fee not refunded).",
  );
  await expect(
    card.getByText("This decision is final.", { exact: true }),
  ).toHaveCount(1);
  await fullPageScreenshot(page, `${SHOTS}/01-split-verdict-en.png`);

  // zh-CN：切语言回到同一详情页（/lang 表单，不算直接导航），断言完切回 en。
  const detailUrl = `/requester/jobs/${job.id}`;
  try {
    await switchLang(page, "zh-CN", detailUrl);
    const zhCard = verdictCard(page, "Dispute 裁决");
    await expect(zhCard).toHaveCount(1);
    await expect(zhCard.locator("p").first()).toContainText(
      "裁决已确认：按比例拆分（退给你 NZ$48.00，平台服务费不退）。",
    );
    await expect(zhCard.getByText("裁决为终局", { exact: true })).toHaveCount(
      1,
    );
    await fullPageScreenshot(page, `${SHOTS}/02-split-verdict-zh-CN.png`);
  } finally {
    await switchLang(page, "en", detailUrl);
    await expect(verdictCard(page, "Dispute")).toHaveCount(1);
  }
});
