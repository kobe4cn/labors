import { writeFileSync } from "node:fs";
import { Pool } from "pg";

import { serviceFeeFor } from "../../../../app/core/category";
import {
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
} from "../../../../app/core/fakes.ts";
import { createMarketplace } from "../../../../app/core/marketplace";
import { withInstantPayment } from "../../../../app/core/fakes/instant-payment.ts";
import { PostgresRepository } from "../../../../app/db/postgres-repository";
import {
  createS3Client,
  S3PhotoStore,
} from "../../../../app/photos/s3-photo-store";
import { startS3Stub } from "../../../../scripts/s3-stub";
import { assertConnectedDatabase, assertVerifyDatabaseUrl } from "./guard.ts";

const outPath = process.argv[process.argv.indexOf("--out") + 1];
if (!outPath || outPath.startsWith("--")) {
  throw new Error("usage: drive-marketplace.ts --out result.json");
}

const databaseUrl = assertVerifyDatabaseUrl(process.env.DATABASE_URL);
const stub = await startS3Stub();
const client = createS3Client(stub);
const pool = new Pool({ connectionString: databaseUrl });
const repo = new PostgresRepository(pool);
const payments = new FakePaymentGateway();
const notifier = new FakeNotifier();
// #694 起 publishJob 只落 pendingPayment、等支付网关确认；本进程用
// FakePaymentGateway，包 withInstantPayment 让发布后立即确认转 open。
// 本脚本不在 app/、scripts/ 下，可以引用 core/fakes。
const marketplace = withInstantPayment(
  createMarketplace({
    clock: { now: () => new Date() },
    repo,
    payments,
    notifier,
    photos: new S3PhotoStore({ client, bucket: stub.bucket }),
    sms: new FakeSmsSender(),
  }),
);

const requesterId = "requester-verify";
const workerId = "worker-verify";
const price = 10_000;

try {
  const db = await assertConnectedDatabase(pool);
  const now = Date.now();
  const job = await marketplace.publishJob({
    requesterId,
    title: "Verify fridge move",
    description: { text: "搬一台冰箱下楼", lang: "zh-CN" },
    categoryId: "house-cleaning",
    price,
    timeWindow: {
      start: new Date(now + 60 * 60 * 1000),
      end: new Date(now + 5 * 60 * 60 * 1000),
    },
  });
  if (job.status !== "open" || job.price !== price) {
    throw new Error(`unexpected published job ${JSON.stringify(job)}`);
  }
  const open = await marketplace.listOpenJobs();
  if (!open.some((item) => item.id === job.id)) {
    throw new Error("published job is missing from listOpenJobs");
  }

  const assignment = await marketplace.grab(workerId, job.id);
  if (assignment.status !== "grabbed" || assignment.workerId !== workerId) {
    throw new Error(`unexpected assignment ${JSON.stringify(assignment)}`);
  }
  let secondGrab: string;
  try {
    await marketplace.grab(workerId, job.id);
    throw new Error("second grab succeeded");
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("no longer open")) {
      throw error;
    }
    secondGrab = error.message;
  }

  const stored = await marketplace.getJob(job.id);
  const openAfter = await marketplace.listOpenJobs();
  const ledger = await marketplace.getLedger();
  const jobRow = await pool.query<{ status: string; title: string; price: string }>(
    "SELECT status, title, price::text AS price FROM jobs WHERE id = $1",
    [job.id],
  );
  const assignmentRow = await pool.query<{ worker_id: string; status: string }>(
    "SELECT worker_id, status FROM assignments WHERE job_id = $1",
    [job.id],
  );
  const ledgerRows = await pool.query<{
    from_account: string;
    to_account: string;
    amount: string;
    memo: string;
  }>(
    "SELECT from_account, to_account, amount::text AS amount, memo FROM ledger_entries WHERE job_id = $1 ORDER BY seq",
    [job.id],
  );

  // Service Fee 按 Job 发布时落库的 Category 快照费率（#316）独立重算：
  // 从 stored（getJob 读回的行）取费率，不重新读 categories 表，
  // 和 publishJob 内部（jobs.ts）核对的是同一份快照。
  if (
    stored?.category === undefined ||
    stored.category.categoryId !== "house-cleaning"
  ) {
    throw new Error(`job category snapshot ${JSON.stringify(stored?.category)}`);
  }
  const fee = serviceFeeFor(price, stored.category.serviceFeeRate);
  const secured = ledger.find((entry) => entry.to === `SECURED:${job.id}`);
  const feeEntry = ledger.find((entry) => entry.to === "FEE" && entry.jobId === job.id);
  if (!secured || secured.amount !== price || secured.memo !== "Secured Amount") {
    throw new Error(`secured ledger ${JSON.stringify(secured)}`);
  }
  if (!feeEntry || feeEntry.amount !== fee || feeEntry.memo !== "Service Fee") {
    throw new Error(`fee ledger ${JSON.stringify(feeEntry)}`);
  }
  if (stored?.status !== "grabbed") throw new Error(`job status ${stored?.status}`);
  if (openAfter.some((item) => item.id === job.id)) {
    throw new Error("grabbed job is still listed as open");
  }
  // #694 起发布只创建收款意图、不直接扣款（charge 只发生在改价和
  // Acceptance，本 drive 不走这两步）；金额 = price + Service Fee，
  // 记账由 withInstantPayment 的 confirmJobPayment 落（两条账已在
  // 上面核对过）。
  if (
    payments.paymentIntents.length !== 1 ||
    payments.paymentIntents[0].jobId !== job.id ||
    payments.paymentIntents[0].amount !== price + fee
  ) {
    throw new Error(`payment intents ${JSON.stringify(payments.paymentIntents)}`);
  }
  if (payments.charges.length !== 0) {
    throw new Error(`charges ${JSON.stringify(payments.charges)}`);
  }
  if (payments.payouts.length !== 0) {
    throw new Error("payout was called");
  }
  // 通知是结构化事件（#536）：只有一条，发给 Requester，深等于
  // { kind: "jobGrabbed", jobId }（不带 workerId 一类的多余字段）
  const notification = notifier.items[0];
  if (
    notifier.items.length !== 1 ||
    notification.userId !== requesterId ||
    JSON.stringify(notification.event) !==
      JSON.stringify({ kind: "jobGrabbed", jobId: job.id })
  ) {
    throw new Error(`notifications ${JSON.stringify(notifier.items)}`);
  }

  const evidence = {
    database: db,
    categoryId: stored.category.categoryId,
    serviceFeeRate: stored.category.serviceFeeRate,
    serviceFee: fee,
    jobId: job.id,
    assignmentId: assignment.id,
    jobStatus: stored.status,
    secondGrab,
    paymentIntent: payments.paymentIntents[0],
    charges: payments.charges,
    payouts: payments.payouts,
    notification: notifier.items,
    ledger: ledger
      .filter((entry) => entry.jobId === job.id)
      .map((entry) => ({
        from: entry.from,
        to: entry.to,
        amount: entry.amount,
        memo: entry.memo,
      })),
    sql: {
      job: jobRow.rows,
      assignment: assignmentRow.rows,
      ledger: ledgerRows.rows,
    },
  };
  writeFileSync(outPath, JSON.stringify(evidence, null, 2));
  process.stdout.write(`${JSON.stringify({ jobId: job.id, assignmentId: assignment.id })}\n`);
} finally {
  // The SDK keeps keep-alive sockets; destroy the client before closing the
  // stub or the tsx process hangs (same order as drive-photo.ts).
  await client.destroy();
  await stub.close();
  await pool.end();
}
