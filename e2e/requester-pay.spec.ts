// 个人 Requester 付款页（#1011，#520 拆）的浏览器验收：三行金额
// （Job 价格 / Service Fee / 合计）、本人门禁（Worker 得 404）、非
// pendingPayment 跳回 Job 详情。pendingPayment 的 Job 在测试进程里
// 直写库：e2e 用生产构建起服务、不配 Stripe，从 UI 发布会 503，夹具
// 的 publishE2eJob 也包着 withInstantPayment、发布即 open——都停在
// 不了 pendingPayment。造数只写 jobs / job_payments，不碰
// e2e/support/flow.ts（主链路夹具）。
import { expect, test } from "@playwright/test";

import { PRESET_CATEGORIES, snapshotOf } from "../app/core/category";
import { repo } from "./support/db";
import { publishE2eJob } from "./support/flow";
import { login } from "./support/login";

const REQUESTER_PHONE = "+64210000001";
const WORKER_PHONE = "+64210000002";

/**
 * 一张停在 pendingPayment 的 $120 general-repair 单 + pending 付款记录
 * （fee $6.30 = 5% + $0.30，与发布时按 Category 快照费率算出的一致）。
 * repo 直写（saveJobAwaitingPayment 同一事务落 Job 与付款记录），时间窗
 * 取明天，与生产发布的形状一致。
 */
async function seedAwaitingPaymentJob() {
  const preset = PRESET_CATEGORIES.find((c) => c.id === "general-repair");
  if (!preset) {
    throw new Error("PRESET_CATEGORIES 里没有 general-repair");
  }
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const job = await repo.saveJobAwaitingPayment(
    {
      requesterId: "requester-1",
      title: "E2E pay page job",
      description: { text: "Waiting for payment.", lang: "en" },
      price: 12_000,
      timeWindow: {
        start,
        end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
      },
      status: "open",
      publishedAt: new Date(),
      category: snapshotOf(preset),
    },
    { price: 12_000, fee: 630 },
  );
  // #1012 起 loader 要求付款记录已有 intent id 才往下走，否则 302 回详情；
  // 门槛不配 Stripe 公钥（网关不被调用），id 用占位即可；intent id 全局
  // 唯一（PaymentIntentConflictError），每张 Job 各用一个。
  await repo.setJobPaymentIntent(job.id, `pi_e2e_pay_${job.id}`);
  return job;
}

test("本人打开：Job 价格、Service Fee、合计三行分开，没配 Stripe 显示暂时无法付款（#1012）", async ({ page }) => {
  const job = await seedAwaitingPaymentJob();
  await login(page, REQUESTER_PHONE, `/requester/jobs/${job.id}/pay`);

  // 本页只有一张金额卡（没有详情页那些 <dialog>），不用 .first() 限定。
  await expect(
    page.getByRole("heading", { name: "Pay for this job" }),
  ).toBeVisible();
  await expect(
    page.getByText("Job price", { exact: true }).locator(".."),
  ).toContainText("NZ$120.00");
  await expect(
    page.getByText("Service Fee", { exact: true }).locator(".."),
  ).toContainText("NZ$6.30");
  await expect(page.getByText("Total due").locator("..")).toContainText(
    "NZ$126.30",
  );
  // 门槛不配 Stripe 公钥：显示「暂时无法付款」提示，不渲染付款控件
  // （Payment Element 只在公钥与 client secret 齐了才出现，#1012）。
  await expect(
    page.getByText("Online payment is temporarily unavailable"),
  ).toBeVisible();
  // 否定断言前先确认按钮定位在页面上唯一缺失：表单没渲染，Pay now
  // 按钮一个都不该有。
  await expect(page.getByRole("button", { name: "Pay now" })).toHaveCount(0);
});

test("Worker 打开同一地址：404", async ({ page }) => {
  const job = await seedAwaitingPaymentJob();
  await login(page, WORKER_PHONE, "/");
  // 未参与门禁的非本人直接 404：root ErrorBoundary 出正式错误页。
  const response = await page.goto(`/requester/jobs/${job.id}/pay`);
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
});

test("open 的 Job：302 回详情页，看到可抢状态", async ({ page }) => {
  // publishE2eJob 发布后立刻 open（withInstantPayment）。
  const job = await publishE2eJob("requester-1");
  await login(page, REQUESTER_PHONE, "/");
  await page.goto(`/requester/jobs/${job.id}/pay`);

  await expect(page).toHaveURL(`/requester/jobs/${job.id}`);
  // Requester 详情页对 open 的文案是「Waiting for a worker」
  // （requester.status.open，Worker 侧才是「可抢」）。
  await expect(
    page
      .getByRole("heading", { level: 1 })
      .getByText("Waiting for a worker", { exact: true }),
  ).toBeVisible();
});
