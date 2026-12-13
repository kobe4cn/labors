import { mkdirSync, writeFileSync } from "node:fs";
import { Pool } from "pg";

import {
  FakeNotifier,
  FakePaymentGateway,
} from "../../../../app/core/fakes.ts";
import { createMarketplace } from "../../../../app/core/marketplace";
import { withInstantPayment } from "../../../../app/core/fakes/instant-payment.ts";
import { PostgresRepository } from "../../../../app/db/postgres-repository";
import { DiskPhotoStore } from "../../../../app/photos/disk-photo-store";
import { assertConnectedDatabase, assertVerifyDatabaseUrl } from "./guard.ts";

const outPath = process.argv[process.argv.indexOf("--out") + 1];
const photoDir = process.argv[process.argv.indexOf("--photo-dir") + 1];
if (!outPath || outPath.startsWith("--") || !photoDir || photoDir.startsWith("--")) {
  throw new Error("usage: drive-marketplace.ts --out result.json --photo-dir DIR");
}

const databaseUrl = assertVerifyDatabaseUrl(process.env.DATABASE_URL);
mkdirSync(photoDir, { recursive: true });
const pool = new Pool({ connectionString: databaseUrl });
const repo = new PostgresRepository(pool);
const payments = new FakePaymentGateway();
const notifier = new FakeNotifier();
// The product does not define a Service Fee rate (ADR 0004). This drive injects 10%
// so the two ledger lines can be checked. It is not a rate stored by the app.
const serviceFeePolicy = (price: number) => Math.floor(price * 0.1);
// #694 起 publishJob 只落 pendingPayment、等支付网关确认；本进程用
// FakePaymentGateway，包 withInstantPayment 让发布后立即确认转 open。
// 本脚本不在 app/、scripts/ 下，可以引用 core/fakes。
const marketplace = withInstantPayment(
  createMarketplace({
    clock: { now: () => new Date() },
    repo,
    payments,
    notifier,
    photos: new DiskPhotoStore(photoDir),
    serviceFeePolicy,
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

  const fee = serviceFeePolicy(price);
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
  if (payments.charges.length !== 1 || payments.charges[0].amount !== price + fee) {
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
    serviceFeePolicy: "Math.floor(price * 0.1) injected by this drive; the app does not store a rate",
    jobId: job.id,
    assignmentId: assignment.id,
    jobStatus: stored.status,
    secondGrab,
    charge: payments.charges[0],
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
  await pool.end();
}
