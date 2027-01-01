import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Notification, NotificationEvent, Notifier } from "./ports";
import { MAX_NOTIFICATION_PAGE_LIMIT } from "./ports";

/**
 * Notifier 契约用例（#536）：同一套用例分别跑 FakeNotifier
 * （app/core/fakes.test.ts），保证「按用户分页读、未读数、标记已读、
 * 取本人单条」的行为在实现之间一致（分页与 findFor 是 #653 加的）；
 * 通知箱的 PostgreSQL 持久化是后续票，落地时在
 * app/db/postgres-repository.test.ts 里跑同一套契约（照
 * repositoryContract / photoStoreContract 的先例，PG 用例只能放那个
 * 文件，见 #129）。本文件不是测试文件（名字不带 .test.），由各实现的
 * 测试文件调用。
 */

/**
 * 每个用例拿一个干净的通知渠道：make 建实例，reset 清掉上一条用例留下的
 * 通知。insertBadRows 只给能存坏行的实现（PG）用：写入侧有字段白名单，
 * publish 造不出坏行，只能直接落库（#1795）；Fake 存不进坏行，不提供
 * 钩子，用例跳过插坏行那步。
 */
export interface NotifierHandle {
  notifier: Notifier;
  reset: () => Promise<void>;
  insertBadRows?: (userId: string) => Promise<void>;
}

export function notifierContract(
  name: string,
  make: () => Promise<NotifierHandle>,
): void {
  describe(name, () => {
    let notifier: Notifier;
    let handle: NotifierHandle;

    beforeEach(async () => {
      handle = await make();
      notifier = handle.notifier;
      await handle.reset();
    });

    it("publish 后按用户列出，只列本人的，新的在前", async () => {
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      await notifier.publish("u2", { kind: "chatMessage", assignmentId: "a-1" });
      await notifier.publish("u1", {
        kind: "evidenceSubmitted",
        jobId: "job-2",
        assignmentId: "a-2",
      });

      expect((await notifier.listFor("u1", { limit: 50 })).map((n) => n.event)).toEqual([
        { kind: "evidenceSubmitted", jobId: "job-2", assignmentId: "a-2" },
        { kind: "jobGrabbed", jobId: "job-1" },
      ]);
      expect((await notifier.listFor("u2", { limit: 50 })).map((n) => n.event)).toEqual([
        { kind: "chatMessage", assignmentId: "a-1" },
      ]);
      expect(await notifier.listFor("u3", { limit: 50 })).toEqual([]);
    });

    it("newJobAvailable 事件写入后能按本人读回，其他用户看不到（#647）", async () => {
      await notifier.publish("u1", { kind: "newJobAvailable", jobId: "job-1" });
      await notifier.publish("u2", { kind: "jobGrabbed", jobId: "job-2" });

      expect((await notifier.listFor("u1", { limit: 50 })).map((n) => n.event)).toEqual([
        { kind: "newJobAvailable", jobId: "job-1" },
      ]);
      expect((await notifier.listFor("u2", { limit: 50 })).map((n) => n.event)).toEqual([
        { kind: "jobGrabbed", jobId: "job-2" },
      ]);
    });

    it("publish 带多余字段的事件：按 kind 白名单只留声明的字段，读回不含多余字段（#1053）", async () => {
      // publish 的参数类型是 NotificationEvent，但调用方可能带多余字段
      // （#27 的红线：电话、地址不能进通知）。写入侧与读回校验对称：
      // 落库前只留该 kind 声明的字段，多余的不落库。
      const event = {
        kind: "jobGrabbed",
        jobId: "job-1",
        phone: "0210000002",
        street: "12 Kelvin Grove",
      } as NotificationEvent;
      await notifier.publish("u1", event);

      expect((await notifier.listFor("u1", { limit: 50 })).map((n) => n.event)).toEqual([
        { kind: "jobGrabbed", jobId: "job-1" },
      ]);
    });

    it("evidenceRejected 带多余字段：只留 jobId、assignmentId、disputed（#1175）", async () => {
      // 打回原因、电话、地址不进通知（#27 的红线）：Worker 要看原因就
      // 点进 Assignment 详情。
      const event = {
        kind: "evidenceRejected",
        jobId: "job-9",
        assignmentId: "a-9",
        disputed: true,
        reason: "Edges are uneven",
        phone: "0210000002",
        street: "12 Kelvin Grove",
      } as NotificationEvent;
      await notifier.publish("u1", event);

      expect((await notifier.listFor("u1", { limit: 50 })).map((n) => n.event)).toEqual([
        { kind: "evidenceRejected", jobId: "job-9", assignmentId: "a-9", disputed: true },
      ]);
    });

    // #1778 的六个新 kind：写入侧只留该 kind 声明的字段（电话、地址、
    // 类型名、执照号一类的多余字段不落库，#27 的红线）。
    const strippedCases = [
      {
        kind: "variationProposed",
        event: {
          kind: "variationProposed",
          jobId: "job-v1",
          assignmentId: "a-v1",
          note: "Please widen the scope",
          phone: "0210000002",
        },
        expected: { kind: "variationProposed", jobId: "job-v1", assignmentId: "a-v1" },
      },
      {
        kind: "variationResponded",
        event: {
          kind: "variationResponded",
          jobId: "job-v2",
          assignmentId: "a-v2",
          approved: true,
          reason: "Too expensive",
          phone: "0210000002",
        },
        expected: {
          kind: "variationResponded",
          jobId: "job-v2",
          assignmentId: "a-v2",
          approved: true,
        },
      },
      // 到期未付款的两个 kind（VAR-009，#3688 拆 1）：与
      // variationProposed 同形，只带 jobId / assignmentId；金额、文案
      // 相关字段一概不落库（#27 的红线）。发送侧由 #3762 接上，本票
      // 只做类型、存取、文案与跳转。
      {
        kind: "variationExpiredUnpaidRequester",
        event: {
          kind: "variationExpiredUnpaidRequester",
          jobId: "job-veu1",
          assignmentId: "a-veu1",
          amount: "80.00",
          phone: "0210000002",
        },
        expected: {
          kind: "variationExpiredUnpaidRequester",
          jobId: "job-veu1",
          assignmentId: "a-veu1",
        },
      },
      {
        kind: "variationExpiredUnpaidWorker",
        event: {
          kind: "variationExpiredUnpaidWorker",
          jobId: "job-veu2",
          assignmentId: "a-veu2",
          amount: "80.00",
          phone: "0210000002",
        },
        expected: {
          kind: "variationExpiredUnpaidWorker",
          jobId: "job-veu2",
          assignmentId: "a-veu2",
        },
      },
      {
        kind: "disputeOpened",
        event: {
          kind: "disputeOpened",
          jobId: "job-d1",
          assignmentId: "a-d1",
          statement: "Worker never showed up",
          phone: "0210000002",
        },
        expected: { kind: "disputeOpened", jobId: "job-d1", assignmentId: "a-d1" },
      },
      {
        kind: "disputeResolved",
        event: {
          kind: "disputeResolved",
          jobId: "job-d2",
          assignmentId: "a-d2",
          outcome: "partialRefund",
          phone: "0210000002",
        },
        expected: { kind: "disputeResolved", jobId: "job-d2", assignmentId: "a-d2" },
      },
      {
        kind: "credentialReviewed",
        event: {
          kind: "credentialReviewed",
          credentialId: "cred-1",
          verified: false,
          typeName: "Site Safe Passport",
          licenseNumber: "SS-12345",
          photoUrl: "https://photos.example/cred-1.jpg",
        },
        expected: { kind: "credentialReviewed", credentialId: "cred-1", verified: false },
      },
      {
        kind: "identityVerificationReviewed",
        event: {
          kind: "identityVerificationReviewed",
          verificationId: "idv-1",
          verified: true,
          reason: "Photo is blurry",
          idNumber: "NZ-123456",
        },
        expected: {
          kind: "identityVerificationReviewed",
          verificationId: "idv-1",
          verified: true,
        },
      },
      {
        // 驳回（verified: false，#2517）同样只留声明的字段：读回后不得
        // 显示成「已通过」（verified 字段丢不得）。
        kind: "identityVerificationReviewed",
        event: {
          kind: "identityVerificationReviewed",
          verificationId: "idv-2",
          verified: false,
          reason: "Photo is blurry",
          idNumber: "NZ-123456",
        },
        expected: {
          kind: "identityVerificationReviewed",
          verificationId: "idv-2",
          verified: false,
        },
      },
      {
        kind: "assignmentAbandoned",
        event: {
          kind: "assignmentAbandoned",
          jobId: "job-ab1",
          assignmentId: "a-ab1",
          reason: "Cannot make it",
          phone: "0210000002",
        },
        expected: { kind: "assignmentAbandoned", jobId: "job-ab1", assignmentId: "a-ab1" },
      },
      {
        kind: "assignmentAbandonedExpired",
        event: {
          kind: "assignmentAbandonedExpired",
          jobId: "job-ab2",
          assignmentId: "a-ab2",
          reason: "Cannot make it",
          phone: "0210000002",
        },
        expected: { kind: "assignmentAbandonedExpired", jobId: "job-ab2", assignmentId: "a-ab2" },
      },
      // No-show 的两个 kind（#2612，ADR 0022）：只留 jobId 与
      // assignmentId，扣分数、地址、电话一概不落库。
      {
        kind: "assignmentNoShowWorker",
        event: {
          kind: "assignmentNoShowWorker",
          jobId: "job-ns1",
          assignmentId: "a-ns1",
          points: 40,
          address: "1 Queen St",
          phone: "0210000002",
        },
        expected: { kind: "assignmentNoShowWorker", jobId: "job-ns1", assignmentId: "a-ns1" },
      },
      {
        kind: "assignmentNoShow",
        event: {
          kind: "assignmentNoShow",
          jobId: "job-ns2",
          assignmentId: "a-ns2",
          points: 40,
          phone: "0210000002",
        },
        expected: { kind: "assignmentNoShow", jobId: "job-ns2", assignmentId: "a-ns2" },
      },
      // No-show 申诉裁定的两个 kind（#2732）：noShowAppealResolved 只留
      // jobId、assignmentId 与 overturned 布尔值，申诉理由、电话一概
      // 不落库；noShowOverturnedRequester 只留 jobId 与 assignmentId，
      // 退款金额等业务数据一概不落库（#27 的红线）。
      {
        kind: "noShowAppealResolved",
        event: {
          kind: "noShowAppealResolved",
          jobId: "job-ns3",
          assignmentId: "a-ns3",
          overturned: true,
          reason: "I arrived on time",
          phone: "0210000002",
        },
        expected: {
          kind: "noShowAppealResolved",
          jobId: "job-ns3",
          assignmentId: "a-ns3",
          overturned: true,
        },
      },
      {
        kind: "noShowAppealResolved",
        event: {
          kind: "noShowAppealResolved",
          jobId: "job-ns3b",
          assignmentId: "a-ns3b",
          overturned: false,
          phone: "0210000002",
        },
        expected: {
          kind: "noShowAppealResolved",
          jobId: "job-ns3b",
          assignmentId: "a-ns3b",
          overturned: false,
        },
      },
      {
        kind: "noShowOverturnedRequester",
        event: {
          kind: "noShowOverturnedRequester",
          jobId: "job-ns4",
          assignmentId: "a-ns4",
          refundAmount: 120,
          phone: "0210000002",
        },
        expected: { kind: "noShowOverturnedRequester", jobId: "job-ns4", assignmentId: "a-ns4" },
      },
      // No-show 申诉维持（#3312，CAN-031）：发给 Requester，只带
      // jobId 与 assignmentId（#27 的红线），多余字段丢弃不落库。
      {
        kind: "noShowUpheldRequester",
        event: {
          kind: "noShowUpheldRequester",
          jobId: "job-ns5",
          assignmentId: "a-ns5",
          refundAmount: 120,
          phone: "0210000002",
        },
        expected: { kind: "noShowUpheldRequester", jobId: "job-ns5", assignmentId: "a-ns5" },
      },
      // 工作权利到期（#2752，ADR 0023）：只留签证到期日；签证号码、
      // 证件号码一概不落库（#27 的红线）。
      {
        kind: "workRightsExpired",
        event: {
          kind: "workRightsExpired",
          visaExpiresOn: "2027-03-12",
          visaNumber: "V1234567",
          documentNumber: "P9876543",
          phone: "0210000002",
        },
        expected: { kind: "workRightsExpired", visaExpiresOn: "2027-03-12" },
      },
      // 收入已转账（#2829 1/2，ADR 0015）：只留批次行 id；金额、账号、
      // 流水号一概不落库（#27 的红线，收入页已有这些信息）。
      {
        kind: "payoutTransferred",
        event: {
          kind: "payoutTransferred",
          payoutLineId: "payout-line-1",
          amount: 120,
          accountNumber: "12-3456-7890123-00",
          reference: "WO-PAYOUT-1",
        },
        expected: { kind: "payoutTransferred", payoutLineId: "payout-line-1" },
      },
      // 打款失败（#2919，ADR 0015）：只留批次行 id 与金额。金额进事件
      // 是 #27「金额不进事件」红线的例外（票面明确要求，文案要把金额
      // 说清楚，只限这个 kind）；账号、账号掩码、户名、失败原因、流水号
      // 一概不落库。
      {
        kind: "payoutFailed",
        event: {
          kind: "payoutFailed",
          payoutLineId: "payout-line-2",
          amount: 12345,
          accountNumber: "12-3456-7890123-00",
          accountNumberMasked: "12-3456-***123-00",
          accountHolder: "Wei Chen",
          reason: "Bank declined the payment",
          reference: "WO-PAYOUT-2",
        },
        expected: {
          kind: "payoutFailed",
          payoutLineId: "payout-line-2",
          amount: 12345,
        },
      },
      // 自动抢单的两个 kind（#1951）：autoGrabbed 只留 jobId 与
      // assignmentId；autoGrabPaused 没有 params，多余的分数、地址、
      // 电话一概不落库（#27 的红线）。
      {
        kind: "autoGrabbed",
        event: {
          kind: "autoGrabbed",
          jobId: "job-ag1",
          assignmentId: "a-ag1",
          price: 120,
          street: "12 Kelvin Grove",
          phone: "0210000002",
        },
        expected: { kind: "autoGrabbed", jobId: "job-ag1", assignmentId: "a-ag1" },
      },
      {
        kind: "autoGrabPaused",
        event: {
          kind: "autoGrabPaused",
          score: 62,
          threshold: 80,
          street: "12 Kelvin Grove",
          phone: "0210000002",
        },
        expected: { kind: "autoGrabPaused" },
      },
      // Ban 的两个 kind（#2011）：不带理由、到期日、Operator 信息，
      // 多余字段一概不落库（#27 的红线，「我的」页自己显示那两样）。
      {
        kind: "workerBanned",
        event: {
          kind: "workerBanned",
          reason: "Repeated no-shows",
          expiresAt: "2026-12-31T00:00:00.000Z",
          operatorId: "op-1",
          street: "12 Kelvin Grove",
          phone: "0210000002",
        },
        expected: { kind: "workerBanned" },
      },
      {
        kind: "workerUnbanned",
        event: {
          kind: "workerUnbanned",
          reason: "Repeated no-shows",
          expiresAt: "2026-12-31T00:00:00.000Z",
          operatorId: "op-1",
        },
        expected: { kind: "workerUnbanned" },
      },
      // Warranty Claim 的四个 kind（#2850）：只留声明的 id 与布尔值，
      // Claim 描述原文、姓名、金额一概不落库（#27 的红线）。布尔 kind
      // 两个取值各来一条：读回后不得把「已拒绝」显示成「已接受」、
      // 不得把「另派返修」跳错详情页。
      {
        kind: "warrantyClaimRaised",
        event: {
          kind: "warrantyClaimRaised",
          jobId: "job-wc1",
          assignmentId: "a-wc1",
          claimId: "claim-wc1",
          description: "The fence panel is loose",
          requesterName: "Alex",
          phone: "0210000002",
        },
        expected: {
          kind: "warrantyClaimRaised",
          jobId: "job-wc1",
          assignmentId: "a-wc1",
          claimId: "claim-wc1",
        },
      },
      {
        kind: "warrantyClaimResponded",
        event: {
          kind: "warrantyClaimResponded",
          jobId: "job-wc2",
          claimId: "claim-wc2",
          accepted: true,
          note: "Will fix on Saturday",
          phone: "0210000002",
        },
        expected: {
          kind: "warrantyClaimResponded",
          jobId: "job-wc2",
          claimId: "claim-wc2",
          accepted: true,
        },
      },
      {
        kind: "warrantyClaimResponded",
        event: {
          kind: "warrantyClaimResponded",
          jobId: "job-wc3",
          claimId: "claim-wc3",
          accepted: false,
          phone: "0210000002",
        },
        expected: {
          kind: "warrantyClaimResponded",
          jobId: "job-wc3",
          claimId: "claim-wc3",
          accepted: false,
        },
      },
      {
        kind: "warrantyRepairSubmitted",
        event: {
          kind: "warrantyRepairSubmitted",
          jobId: "job-wc4",
          claimId: "claim-wc4",
          note: "Replaced the panel",
          phone: "0210000002",
        },
        expected: {
          kind: "warrantyRepairSubmitted",
          jobId: "job-wc4",
          claimId: "claim-wc4",
        },
      },
      // 另派返修（WAR-046，#3663）：与 warrantyRepairSubmitted 同形
      // （只带 jobId / claimId）；金额、文案相关字段一概不落库（#27 的
      // 红线）。发送侧由 #3664 接上，本票只做类型、存取、文案与跳转。
      {
        kind: "warrantyRepairReassigned",
        event: {
          kind: "warrantyRepairReassigned",
          jobId: "job-wc13",
          claimId: "claim-wc13",
          amount: "80.00",
          phone: "0210000002",
        },
        expected: {
          kind: "warrantyRepairReassigned",
          jobId: "job-wc13",
          claimId: "claim-wc13",
        },
      },
      {
        kind: "warrantyClaimClosed",
        event: {
          kind: "warrantyClaimClosed",
          jobId: "job-wc5",
          assignmentId: "a-wc5",
          claimId: "claim-wc5",
          assignedRepair: false,
          phone: "0210000002",
        },
        expected: {
          kind: "warrantyClaimClosed",
          jobId: "job-wc5",
          assignmentId: "a-wc5",
          claimId: "claim-wc5",
          assignedRepair: false,
        },
      },
      {
        kind: "warrantyClaimClosed",
        event: {
          kind: "warrantyClaimClosed",
          jobId: "job-wc6",
          assignmentId: "a-wc6",
          claimId: "claim-wc6",
          assignedRepair: true,
          repairWorkerName: "Sam",
          phone: "0210000002",
        },
        expected: {
          kind: "warrantyClaimClosed",
          jobId: "job-wc6",
          assignmentId: "a-wc6",
          claimId: "claim-wc6",
          assignedRepair: true,
        },
      },
      // Recovery 已记录（WAR-038，#3328）：只留三个 id，金额一概不落库
      //（#27 的红线，通知不写赔付金额）。
      {
        kind: "warrantyRecoveryRecorded",
        event: {
          kind: "warrantyRecoveryRecorded",
          jobId: "job-wc11",
          assignmentId: "a-wc11",
          claimId: "claim-wc11",
          amount: "80.00",
          phone: "0210000002",
        },
        expected: {
          kind: "warrantyRecoveryRecorded",
          jobId: "job-wc11",
          assignmentId: "a-wc11",
          claimId: "claim-wc11",
        },
      },
      // 退款已原路退回（#2885，#2826 拆 1/3）：只带 jobId，退款金额
      // 不进通知（详情页已有金额与状态，#27 的红线）。发出事件的退款
      // 派发规则由 #2826 的下一片接上，本票只做存取、文案与跳转。
      {
        kind: "jobRefunded",
        event: {
          kind: "jobRefunded",
          jobId: "job-r1",
          amount: "50.00",
          phone: "0210000002",
        },
        expected: { kind: "jobRefunded", jobId: "job-r1" },
      },
      // No-show 自动取消（#2897，#2828 拆 1/3）：只带 jobId，与
      // jobRefunded 同形；assignmentId 等多余字段不进通知（详情页已有
      // 取消原因，#27 的红线）。发出事件的规则由 #2828 的下一片接上，
      // 本票只做存取、文案与跳转。
      {
        kind: "jobNoShowAutoCancelled",
        event: {
          kind: "jobNoShowAutoCancelled",
          jobId: "job-ns1",
          assignmentId: "assignment-ns1",
          phone: "0210000002",
        },
        expected: { kind: "jobNoShowAutoCancelled", jobId: "job-ns1" },
      },
      // 无人抢单过期（#3313）：只带 jobId，与 jobRefunded 同形；金额
      // 等多余字段不进通知（#27 的红线，金额与状态在 Job 详情页看）。
      {
        kind: "jobExpiredUnclaimed",
        event: {
          kind: "jobExpiredUnclaimed",
          jobId: "job-eu1",
          amount: "50.00",
          phone: "0210000002",
        },
        expected: { kind: "jobExpiredUnclaimed", jobId: "job-eu1" },
      },
      // 过期前 24 小时加价提醒（#3757）：只带 jobId，与 jobRefunded 同
      // 形；价格、地址、手机号等多余字段不进通知（#27 的红线，详情在
      // Job 详情页看）。发出事件的提醒规则由 #3757 接上。
      {
        kind: "jobExpiringSoon",
        event: {
          kind: "jobExpiringSoon",
          jobId: "job-es1",
          price: 10_000,
          street: "12 Penrose Road",
          phone: "0210000002",
        },
        expected: { kind: "jobExpiringSoon", jobId: "job-es1" },
      },
      // 发单方取消已被抢的单（#3026，R5-05）：带 jobId / assignmentId /
      // callOutPaid，金额等多余字段不进通知（#27 的红线，金额与状态在
      // Assignment 详情页看，#3027）。
      {
        kind: "jobCancelledByRequester",
        event: {
          kind: "jobCancelledByRequester",
          jobId: "job-cr1",
          assignmentId: "assignment-cr1",
          callOutPaid: true,
          phone: "0210000002",
        },
        expected: {
          kind: "jobCancelledByRequester",
          jobId: "job-cr1",
          assignmentId: "assignment-cr1",
          callOutPaid: true,
        },
      },
      // Guarantee 线下转账已退款（#3195，#3056 拆 2/6 之二）：只带
      // jobId，与 jobRefunded 同形；金额、银行流水号等多余字段不进通知
      // （#27 的红线，金额与状态在 Job 详情页看）。发出事件的登记命令
      // 由 #3196 接上，本票只做存取、文案与跳转。
      {
        kind: "jobRefundedOffline",
        event: {
          kind: "jobRefundedOffline",
          jobId: "job-ro1",
          amount: "50.00",
          bankRef: "REF-123",
          phone: "0210000002",
        },
        expected: { kind: "jobRefundedOffline", jobId: "job-ro1" },
      },
    ] as const;

    it.each(strippedCases)(
      "$kind 带多余字段：只留声明的字段，读回不含多余字段（#1778）",
      async ({ event, expected }) => {
        await notifier.publish("u1", event as NotificationEvent);

        expect((await notifier.listFor("u1", { limit: 50 })).map((n) => n.event)).toEqual([
          expected,
        ]);
      },
    );

    // 缺字段或字段类型错：事件被拒（publish 抛 TypeError），不落库。
    // 写入侧校验（pickNotificationEvent 的 requireString / requireBoolean）
    // 与 PG 读回侧的坏行处理对称（#1778）。
    const rejectedCases = [
      {
        kind: "variationProposed",
        label: "缺 jobId",
        event: { kind: "variationProposed", assignmentId: "a-v1" },
      },
      {
        kind: "variationProposed",
        label: "assignmentId 是数字",
        event: { kind: "variationProposed", jobId: "job-v1", assignmentId: 42 },
      },
      {
        kind: "variationResponded",
        label: "缺 approved",
        event: { kind: "variationResponded", jobId: "job-v2", assignmentId: "a-v2" },
      },
      {
        kind: "variationResponded",
        label: "approved 是字符串",
        event: {
          kind: "variationResponded",
          jobId: "job-v2",
          assignmentId: "a-v2",
          approved: "true",
        },
      },
      // 到期未付款（VAR-009，#3688 拆 1）：缺任一 id、id 不是字符串
      // 都被拒、不落库（读回侧对应坏行跳过）。
      {
        kind: "variationExpiredUnpaidRequester",
        label: "缺 jobId",
        event: { kind: "variationExpiredUnpaidRequester", assignmentId: "a-veu1" },
      },
      {
        kind: "variationExpiredUnpaidRequester",
        label: "jobId 是数字",
        event: {
          kind: "variationExpiredUnpaidRequester",
          jobId: 42,
          assignmentId: "a-veu1",
        },
      },
      {
        kind: "variationExpiredUnpaidWorker",
        label: "缺 assignmentId",
        event: { kind: "variationExpiredUnpaidWorker", jobId: "job-veu2" },
      },
      {
        kind: "variationExpiredUnpaidWorker",
        label: "assignmentId 是 null",
        event: {
          kind: "variationExpiredUnpaidWorker",
          jobId: "job-veu2",
          assignmentId: null,
        },
      },
      {
        kind: "disputeOpened",
        label: "缺 assignmentId",
        event: { kind: "disputeOpened", jobId: "job-d1" },
      },
      {
        kind: "disputeOpened",
        label: "jobId 是数字",
        event: { kind: "disputeOpened", jobId: 42, assignmentId: "a-d1" },
      },
      {
        kind: "disputeResolved",
        label: "缺 jobId",
        event: { kind: "disputeResolved", assignmentId: "a-d2" },
      },
      {
        kind: "disputeResolved",
        label: "assignmentId 是 null",
        event: { kind: "disputeResolved", jobId: "job-d2", assignmentId: null },
      },
      {
        kind: "credentialReviewed",
        label: "缺 credentialId",
        event: { kind: "credentialReviewed", verified: true },
      },
      {
        kind: "credentialReviewed",
        label: "verified 是字符串",
        event: { kind: "credentialReviewed", credentialId: "cred-1", verified: "yes" },
      },
      {
        kind: "identityVerificationReviewed",
        label: "缺 verificationId",
        event: { kind: "identityVerificationReviewed", verified: true },
      },
      {
        kind: "identityVerificationReviewed",
        label: "verified 是字符串",
        event: {
          kind: "identityVerificationReviewed",
          verificationId: "idv-1",
          verified: "yes",
        },
      },
      {
        kind: "assignmentAbandoned",
        label: "缺 assignmentId",
        event: { kind: "assignmentAbandoned", jobId: "job-ab1" },
      },
      {
        kind: "assignmentAbandoned",
        label: "assignmentId 是数字",
        event: { kind: "assignmentAbandoned", jobId: "job-ab1", assignmentId: 42 },
      },
      {
        kind: "assignmentAbandonedExpired",
        label: "缺 jobId",
        event: { kind: "assignmentAbandonedExpired", assignmentId: "a-ab2" },
      },
      {
        kind: "assignmentAbandonedExpired",
        label: "assignmentId 是 null",
        event: { kind: "assignmentAbandonedExpired", jobId: "job-ab2", assignmentId: null },
      },
      {
        kind: "assignmentNoShowWorker",
        label: "缺 assignmentId",
        event: { kind: "assignmentNoShowWorker", jobId: "job-ns1" },
      },
      {
        kind: "assignmentNoShowWorker",
        label: "jobId 是数字",
        event: { kind: "assignmentNoShowWorker", jobId: 42, assignmentId: "a-ns1" },
      },
      {
        kind: "assignmentNoShow",
        label: "缺 assignmentId",
        event: { kind: "assignmentNoShow", jobId: "job-ns2" },
      },
      {
        kind: "assignmentNoShow",
        label: "缺 jobId",
        event: { kind: "assignmentNoShow", assignmentId: "a-ns2" },
      },
      {
        kind: "noShowAppealResolved",
        label: "缺 overturned",
        event: {
          kind: "noShowAppealResolved",
          jobId: "job-ns3",
          assignmentId: "a-ns3",
        },
      },
      {
        kind: "noShowAppealResolved",
        label: "overturned 是字符串",
        event: {
          kind: "noShowAppealResolved",
          jobId: "job-ns3",
          assignmentId: "a-ns3",
          overturned: "yes",
        },
      },
      {
        kind: "noShowAppealResolved",
        label: "缺 assignmentId",
        event: { kind: "noShowAppealResolved", jobId: "job-ns3", overturned: true },
      },
      {
        kind: "noShowOverturnedRequester",
        label: "缺 jobId",
        event: { kind: "noShowOverturnedRequester", assignmentId: "a-ns4" },
      },
      {
        kind: "noShowUpheldRequester",
        label: "缺 assignmentId",
        event: { kind: "noShowUpheldRequester", jobId: "job-ns5" },
      },
      {
        kind: "autoGrabbed",
        label: "缺 jobId",
        event: { kind: "autoGrabbed", assignmentId: "a-ag1" },
      },
      {
        kind: "autoGrabbed",
        label: "assignmentId 是 null",
        event: { kind: "autoGrabbed", jobId: "job-ag1", assignmentId: null },
      },
      // 工作权利到期（#2752）：缺日期、日期不是字符串、不存在的日期
      // （02-30）、形状不对（一位月）都被拒、不落库。
      {
        kind: "workRightsExpired",
        label: "缺 visaExpiresOn",
        event: { kind: "workRightsExpired" },
      },
      {
        kind: "workRightsExpired",
        label: "visaExpiresOn 是数字",
        event: { kind: "workRightsExpired", visaExpiresOn: 20270312 },
      },
      {
        kind: "workRightsExpired",
        label: "visaExpiresOn 是不存在的日期",
        event: { kind: "workRightsExpired", visaExpiresOn: "2027-02-30" },
      },
      {
        kind: "workRightsExpired",
        label: "visaExpiresOn 是一位月",
        event: { kind: "workRightsExpired", visaExpiresOn: "2027-2-3" },
      },
      // Warranty Claim 的四个 kind（#2850）：缺 id、布尔字段不是 boolean
      // 都被拒、不落库（读回侧对应坏行跳过）。
      {
        kind: "warrantyClaimRaised",
        label: "缺 jobId",
        event: { kind: "warrantyClaimRaised", assignmentId: "a-wc7", claimId: "claim-wc7" },
      },
      {
        kind: "warrantyClaimRaised",
        label: "缺 claimId",
        event: { kind: "warrantyClaimRaised", jobId: "job-wc7", assignmentId: "a-wc7" },
      },
      {
        kind: "warrantyClaimResponded",
        label: "缺 claimId",
        event: { kind: "warrantyClaimResponded", jobId: "job-wc8", accepted: true },
      },
      {
        kind: "warrantyClaimResponded",
        label: "accepted 是字符串",
        event: {
          kind: "warrantyClaimResponded",
          jobId: "job-wc8",
          claimId: "claim-wc8",
          accepted: "yes",
        },
      },
      {
        kind: "warrantyRepairSubmitted",
        label: "缺 claimId",
        event: { kind: "warrantyRepairSubmitted", jobId: "job-wc9" },
      },
      // 另派返修（WAR-046，#3663）：缺任一 id、id 不是字符串都被拒、
      // 不落库（读回侧对应坏行跳过）。
      {
        kind: "warrantyRepairReassigned",
        label: "缺 jobId",
        event: { kind: "warrantyRepairReassigned", claimId: "claim-wc14" },
      },
      {
        kind: "warrantyRepairReassigned",
        label: "缺 claimId",
        event: { kind: "warrantyRepairReassigned", jobId: "job-wc14" },
      },
      {
        kind: "warrantyRepairReassigned",
        label: "jobId 是数字",
        event: { kind: "warrantyRepairReassigned", jobId: 42, claimId: "claim-wc14" },
      },
      {
        kind: "warrantyRepairReassigned",
        label: "claimId 是数字",
        event: { kind: "warrantyRepairReassigned", jobId: "job-wc14", claimId: 7 },
      },
      {
        kind: "warrantyClaimClosed",
        label: "缺 assignmentId",
        event: { kind: "warrantyClaimClosed", jobId: "job-wc10", claimId: "claim-wc10", assignedRepair: false },
      },
      {
        kind: "warrantyClaimClosed",
        label: "assignedRepair 是数字",
        event: {
          kind: "warrantyClaimClosed",
          jobId: "job-wc10",
          assignmentId: "a-wc10",
          claimId: "claim-wc10",
          assignedRepair: 1,
        },
      },
      // Recovery 已记录（WAR-038，#3328）：缺任一 id、id 不是字符串
      // 都被拒、不落库（读回侧对应坏行跳过）。
      {
        kind: "warrantyRecoveryRecorded",
        label: "缺 jobId",
        event: { kind: "warrantyRecoveryRecorded", assignmentId: "a-wc12", claimId: "claim-wc12" },
      },
      {
        kind: "warrantyRecoveryRecorded",
        label: "缺 assignmentId",
        event: { kind: "warrantyRecoveryRecorded", jobId: "job-wc12", claimId: "claim-wc12" },
      },
      {
        kind: "warrantyRecoveryRecorded",
        label: "缺 claimId",
        event: { kind: "warrantyRecoveryRecorded", jobId: "job-wc12", assignmentId: "a-wc12" },
      },
      {
        kind: "warrantyRecoveryRecorded",
        label: "claimId 是数字",
        event: { kind: "warrantyRecoveryRecorded", jobId: "job-wc12", assignmentId: "a-wc12", claimId: 7 },
      },
      // 退款已原路退回（#2885，#2826 拆 1/3）：缺 jobId、jobId 不是
      // 字符串都被拒、不落库（读回侧对应坏行跳过）。
      {
        kind: "jobRefunded",
        label: "缺 jobId",
        event: { kind: "jobRefunded" },
      },
      {
        kind: "jobRefunded",
        label: "jobId 是数字",
        event: { kind: "jobRefunded", jobId: 42 },
      },
      // No-show 自动取消（#2897）：缺 jobId、jobId 不是字符串都被拒、
      // 不落库（读回侧对应坏行跳过）。
      {
        kind: "jobNoShowAutoCancelled",
        label: "缺 jobId",
        event: { kind: "jobNoShowAutoCancelled" },
      },
      {
        kind: "jobNoShowAutoCancelled",
        label: "jobId 是数字",
        event: { kind: "jobNoShowAutoCancelled", jobId: 42 },
      },
      // 无人抢单过期（#3313）：缺 jobId、jobId 不是字符串都被拒、
      // 不落库（读回侧对应坏行跳过）。
      {
        kind: "jobExpiredUnclaimed",
        label: "缺 jobId",
        event: { kind: "jobExpiredUnclaimed" },
      },
      {
        kind: "jobExpiredUnclaimed",
        label: "jobId 是数字",
        event: { kind: "jobExpiredUnclaimed", jobId: 42 },
      },
      // 过期前 24 小时加价提醒（#3757）：缺 jobId、jobId 不是字符串都
      // 被拒、不落库（读回侧对应坏行跳过）。
      {
        kind: "jobExpiringSoon",
        label: "缺 jobId",
        event: { kind: "jobExpiringSoon" },
      },
      {
        kind: "jobExpiringSoon",
        label: "jobId 是数字",
        event: { kind: "jobExpiringSoon", jobId: 42 },
      },
      // Guarantee 线下转账已退款（#3195）：缺 jobId、jobId 不是字符串
      // 都被拒、不落库（读回侧对应坏行跳过）。
      {
        kind: "jobRefundedOffline",
        label: "缺 jobId",
        event: { kind: "jobRefundedOffline" },
      },
      {
        kind: "jobRefundedOffline",
        label: "jobId 是数字",
        event: { kind: "jobRefundedOffline", jobId: 42 },
      },
      // 发单方取消（#3026）：id 与布尔值缺一个或类型不对都被拒、
      // 不落库（读回侧对应坏行跳过）。
      {
        kind: "jobCancelledByRequester",
        label: "缺 jobId",
        event: {
          kind: "jobCancelledByRequester",
          assignmentId: "assignment-cr2",
          callOutPaid: false,
        },
      },
      {
        kind: "jobCancelledByRequester",
        label: "jobId 是数字",
        event: {
          kind: "jobCancelledByRequester",
          jobId: 42,
          assignmentId: "assignment-cr2",
          callOutPaid: false,
        },
      },
      {
        kind: "jobCancelledByRequester",
        label: "缺 assignmentId",
        event: { kind: "jobCancelledByRequester", jobId: "job-cr2", callOutPaid: false },
      },
      {
        kind: "jobCancelledByRequester",
        label: "callOutPaid 是字符串",
        event: {
          kind: "jobCancelledByRequester",
          jobId: "job-cr2",
          assignmentId: "assignment-cr2",
          callOutPaid: "yes",
        },
      },
      // 收入已转账（#2829 1/2）：缺批次行 id、id 不是字符串都被拒、
      // 不落库（读回侧对应坏行跳过）。
      {
        kind: "payoutTransferred",
        label: "缺 payoutLineId",
        event: { kind: "payoutTransferred" },
      },
      {
        kind: "payoutTransferred",
        label: "payoutLineId 是数字",
        event: { kind: "payoutTransferred", payoutLineId: 42 },
      },
      // 打款失败（#2919）：缺 payoutLineId / amount、amount 是字符串 /
      // 负数 / 小数都被拒、不落库（读回侧对应坏行跳过）。
      {
        kind: "payoutFailed",
        label: "缺 payoutLineId",
        event: { kind: "payoutFailed", amount: 120 },
      },
      {
        kind: "payoutFailed",
        label: "缺 amount",
        event: { kind: "payoutFailed", payoutLineId: "payout-line-2" },
      },
      {
        kind: "payoutFailed",
        label: "amount 是字符串",
        event: { kind: "payoutFailed", payoutLineId: "payout-line-2", amount: "120" },
      },
      {
        kind: "payoutFailed",
        label: "amount 是负数",
        event: { kind: "payoutFailed", payoutLineId: "payout-line-2", amount: -120 },
      },
      {
        kind: "payoutFailed",
        label: "amount 是小数",
        event: { kind: "payoutFailed", payoutLineId: "payout-line-2", amount: 120.5 },
      },
    ] as const;

    it.each(rejectedCases)(
      "$kind $label：publish 抛 TypeError，事件被拒、不落库（#1778）",
      async ({ event }) => {
        await expect(notifier.publish("u1", event as NotificationEvent)).rejects.toBeInstanceOf(
          TypeError,
        );
        expect(await notifier.listFor("u1", { limit: 50 })).toEqual([]);
      },
    );

    // chatMessage 的 jobId 是 #1809 加的可选字段（存量 kind，不走
    // requireString）：带 jobId 存取后保留；不带或类型错都只当没有，
    // 读回没有 jobId 键；多余字段照旧按白名单剥掉。用 toStrictEqual，
    // 存进 jobId: undefined 键也算失败。
    const chatMessageCases = [
      {
        label: "带 jobId：存取后保留",
        event: { kind: "chatMessage", assignmentId: "a-1", jobId: "job-1" },
        expected: { kind: "chatMessage", assignmentId: "a-1", jobId: "job-1" },
      },
      {
        label: "不带 jobId：读回没有 jobId 键",
        event: { kind: "chatMessage", assignmentId: "a-2" },
        expected: { kind: "chatMessage", assignmentId: "a-2" },
      },
      {
        label: "jobId 不是字符串：写入时当没有，publish 不拒",
        event: { kind: "chatMessage", assignmentId: "a-3", jobId: 42 },
        expected: { kind: "chatMessage", assignmentId: "a-3" },
      },
      {
        label: "带多余字段：只留 assignmentId 和 jobId",
        event: {
          kind: "chatMessage",
          assignmentId: "a-4",
          jobId: "job-4",
          phone: "0210000002",
          street: "12 Kelvin Grove",
        },
        expected: { kind: "chatMessage", assignmentId: "a-4", jobId: "job-4" },
      },
    ] as const;

    it.each(chatMessageCases)(
      "chatMessage $label（#1809）",
      async ({ event, expected }) => {
        await notifier.publish("u1", event as NotificationEvent);

        const events = (await notifier.listFor("u1", { limit: 50 })).map(
          (n) => n.event,
        );
        expect(events).toStrictEqual([expected]);
      },
    );

    it("Notification 带 id、userId、event、createdAt，未读时 readAt 为 null", async () => {
      await notifier.publish("u1", { kind: "chatMessage", assignmentId: "a-1" });

      const list = await notifier.listFor("u1", { limit: 50 });
      expect(list).toHaveLength(1);
      expect(list[0]).toEqual({
        id: expect.any(String),
        userId: "u1",
        event: { kind: "chatMessage", assignmentId: "a-1" },
        createdAt: expect.any(Date),
        readAt: null,
      });
    });

    it("listFor 分页：只取本人最新的 limit 条，新的在前（#653）", async () => {
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      await notifier.publish("u2", { kind: "chatMessage", assignmentId: "a-1" });
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-3" });
      await notifier.publish("u1", { kind: "chatMessage", assignmentId: "a-2" });

      // u1 有 3 条，新的在前：a-2、job-3、job-1；limit 2 只取前两条
      expect(
        (await notifier.listFor("u1", { limit: 2 })).map((n) => n.event),
      ).toEqual([
        { kind: "chatMessage", assignmentId: "a-2" },
        { kind: "jobGrabbed", jobId: "job-3" },
      ]);
      // limit 大于本人通知数时返回全部
      expect(await notifier.listFor("u1", { limit: 50 })).toHaveLength(3);
      expect(await notifier.listFor("u3", { limit: 50 })).toEqual([]);
    });

    it("listFor 的 before 是本人的通知 id：返回严格更早的、最多 limit 条（#653）", async () => {
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      await notifier.publish("u2", { kind: "jobGrabbed", jobId: "job-5" });
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-2" });
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-3" });
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-4" });

      // u1 的 4 条新的在前：job-4、job-3、job-2、job-1
      const list = await notifier.listFor("u1", { limit: 50 });
      expect(list.map((n) => n.event)).toEqual([
        { kind: "jobGrabbed", jobId: "job-4" },
        { kind: "jobGrabbed", jobId: "job-3" },
        { kind: "jobGrabbed", jobId: "job-2" },
        { kind: "jobGrabbed", jobId: "job-1" },
      ]);

      // before 是 job-3：更早的是 job-2、job-1，limit 2 恰好全拿
      expect(
        (await notifier.listFor("u1", { limit: 2, before: list[1].id })).map(
          (n) => n.event,
        ),
      ).toEqual([
        { kind: "jobGrabbed", jobId: "job-2" },
        { kind: "jobGrabbed", jobId: "job-1" },
      ]);
      // limit 1 只拿更早里最新的那条（job-2）
      expect(
        (await notifier.listFor("u1", { limit: 1, before: list[1].id })).map(
          (n) => n.event,
        ),
      ).toEqual([{ kind: "jobGrabbed", jobId: "job-2" }]);
      // before 是最新的那条：返回其余更早的，不含游标自己
      expect(
        (await notifier.listFor("u1", { limit: 3, before: list[0].id })).map(
          (n) => n.event,
        ),
      ).toEqual([
        { kind: "jobGrabbed", jobId: "job-3" },
        { kind: "jobGrabbed", jobId: "job-2" },
        { kind: "jobGrabbed", jobId: "job-1" },
      ]);
      // before 是最旧的那条：没有更早的，返回空
      expect(await notifier.listFor("u1", { limit: 50, before: list[3].id })).toEqual([]);
    });

    it("listFor 的 limit 不是 1 到上限的整数时抛 RangeError，两个实现一致（#780 审查）", async () => {
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      for (const limit of [0, -1, 2.5, Number.NaN, MAX_NOTIFICATION_PAGE_LIMIT + 1]) {
        await expect(notifier.listFor("u1", { limit })).rejects.toBeInstanceOf(RangeError);
      }
      expect(
        await notifier.listFor("u1", { limit: MAX_NOTIFICATION_PAGE_LIMIT }),
      ).toHaveLength(1);
    });

    it("listFor 的 before 是别人的或不存在的通知 id：返回空数组，不把别人的通知漏出来（#653）", async () => {
      // u1 的通知先发（seq 更小）、u2 的后发：如果实现只比 seq 不比
      // user_id，u1 的行会落进「比 u2 的游标更早」的范围里被漏出来。
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      await notifier.publish("u1", { kind: "chatMessage", assignmentId: "a-1" });
      await notifier.publish("u2", { kind: "jobGrabbed", jobId: "job-2" });
      const otherItem = (await notifier.listFor("u2", { limit: 50 }))[0];
      expect(otherItem.event).toEqual({ kind: "jobGrabbed", jobId: "job-2" });

      expect(
        await notifier.listFor("u1", { limit: 50, before: otherItem.id }),
      ).toEqual([]);
      expect(
        await notifier.listFor("u1", { limit: 50, before: "no-such-id" }),
      ).toEqual([]);
    });

    it("findFor 只返回本人的通知，别人的和不存在的 id 都返回 undefined（#653）", async () => {
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      await notifier.publish("u2", { kind: "chatMessage", assignmentId: "a-1" });
      const own = (await notifier.listFor("u1", { limit: 50 }))[0];
      const other = (await notifier.listFor("u2", { limit: 50 }))[0];

      expect(await notifier.findFor("u1", own.id)).toEqual({
        id: own.id,
        userId: "u1",
        event: { kind: "jobGrabbed", jobId: "job-1" },
        createdAt: expect.any(Date),
        readAt: null,
      });
      // u2 想拿 u1 的通知：返回 undefined
      expect(await notifier.findFor("u2", own.id)).toBeUndefined();
      // u1 想拿 u2 的通知：同样 undefined
      expect(await notifier.findFor("u1", other.id)).toBeUndefined();
      expect(await notifier.findFor("u1", "no-such-id")).toBeUndefined();
    });

    it("unreadCount 只数本人的未读", async () => {
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-2" });
      await notifier.publish("u2", { kind: "jobGrabbed", jobId: "job-3" });

      expect(await notifier.unreadCount("u1")).toBe(2);
      expect(await notifier.unreadCount("u2")).toBe(1);
      expect(await notifier.unreadCount("u3")).toBe(0);
    });

    it("有坏行时 unreadCount 与列表里能看到的未读条数一致：坏行不算进未读数（#1795）", async () => {
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-2" });
      await handle.insertBadRows?.("u1");

      // unreadCount 自己不打坏行日志（坏行过滤不走 notificationsFromRows，
      // 那会每次请求都 console.error）；listFor 会打，压住后再比次数。
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(await notifier.unreadCount("u1")).toBe(2);
        expect(error).toHaveBeenCalledTimes(0);

        const visibleUnread = (
          await notifier.listFor("u1", { limit: 50 })
        ).filter((n) => n.readAt === null).length;
        expect(visibleUnread).toBe(2);
      } finally {
        error.mockRestore();
      }
    });

    it("有坏行时把列表里能看到的未读逐条 markRead 后，unreadCount 归零（#1795）", async () => {
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-2" });
      await handle.insertBadRows?.("u1");

      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const unread = (await notifier.listFor("u1", { limit: 50 })).filter(
          (n) => n.readAt === null,
        );
        expect(unread).toHaveLength(2);
        for (const item of unread) {
          expect(await notifier.markRead("u1", item.id)).toBe(true);
        }
        // 坏行标不了已读，但已经不计入：数到 0 而不是卡在坏行条数上。
        expect(await notifier.unreadCount("u1")).toBe(0);
      } finally {
        error.mockRestore();
      }
    });

    it("没有坏行时 unreadCount 与之前一致：发 N 条即 N（#1795）", async () => {
      for (let i = 1; i <= 3; i += 1) {
        await notifier.publish("u1", { kind: "jobGrabbed", jobId: `job-${i}` });
      }
      expect(await notifier.unreadCount("u1")).toBe(3);
    });

    it("markRead 自己的未读：返回 true、readAt 落时间、未读数减一", async () => {
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-2" });

      // 新的在前：第一条是 job-2
      const newer = (await notifier.listFor("u1", { limit: 50 }))[0];
      expect(await notifier.markRead("u1", newer.id)).toBe(true);
      expect(await notifier.unreadCount("u1")).toBe(1);
      const after = (await notifier.listFor("u1", { limit: 50 })).find(
        (n) => n.id === newer.id,
      );
      expect(after?.readAt).toBeInstanceOf(Date);
    });

    it("markRead 自己的已读通知再标一次：仍返回 true，未读数与 readAt 都不变", async () => {
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      const item = (await notifier.listFor("u1", { limit: 50 }))[0];
      expect(await notifier.markRead("u1", item.id)).toBe(true);
      const readAt = (await notifier.listFor("u1", { limit: 50 }))[0].readAt;

      expect(await notifier.markRead("u1", item.id)).toBe(true);
      expect(await notifier.unreadCount("u1")).toBe(0);
      expect((await notifier.listFor("u1", { limit: 50 }))[0].readAt).toEqual(readAt);
    });

    it("markRead 标别人的或不存在的 id：返回 false、不改任何数据、对方未读数不变", async () => {
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      await notifier.publish("u2", { kind: "jobGrabbed", jobId: "job-2" });
      const u1Item = (await notifier.listFor("u1", { limit: 50 }))[0];

      // u2 想标 u1 的通知；u1 想标不存在的 id
      expect(await notifier.markRead("u2", u1Item.id)).toBe(false);
      expect(await notifier.markRead("u1", "no-such-id")).toBe(false);

      expect(await notifier.unreadCount("u1")).toBe(1);
      expect(await notifier.unreadCount("u2")).toBe(1);
      expect(
        (await notifier.listFor("u1", { limit: 50 })).find(
          (n) => n.id === u1Item.id,
        )?.readAt,
      ).toBeNull();
    });

    it("listPageFor 翻页：25 条时第一页 20 条且 nextCursor 非空，翻第二页 5 条且 nextCursor 为 null；正好 20 条时 nextCursor 为 null（#992）", async () => {
      const jobIds = (items: Notification[]) =>
        items.map((n) => (n.event.kind === "jobGrabbed" ? n.event.jobId : ""));

      for (let i = 1; i <= 25; i += 1) {
        await notifier.publish("u1", { kind: "jobGrabbed", jobId: `job-${i}` });
      }

      // 新的在前：第一页是 job-25 … job-6，游标是本页最后一条（job-6）
      const page1 = await notifier.listPageFor("u1", { limit: 20 });
      expect(jobIds(page1.items)).toEqual(
        Array.from({ length: 20 }, (_, i) => `job-${25 - i}`),
      );
      expect(page1.nextCursor).toBe(page1.items[19].id);

      // 用 nextCursor 翻第二页：拿到剩下的 5 条，没有更早的了
      const page2 = await notifier.listPageFor("u1", {
        limit: 20,
        before: page1.nextCursor ?? undefined,
      });
      expect(jobIds(page2.items)).toEqual([
        "job-5",
        "job-4",
        "job-3",
        "job-2",
        "job-1",
      ]);
      expect(page2.nextCursor).toBeNull();

      // 正好 20 条：没有第 21 条原始行，nextCursor 为 null
      for (let i = 1; i <= 20; i += 1) {
        await notifier.publish("u2", { kind: "chatMessage", assignmentId: `a-${i}` });
      }
      const exact = await notifier.listPageFor("u2", { limit: 20 });
      expect(exact.items).toHaveLength(20);
      expect(exact.nextCursor).toBeNull();
    });

    it("listPageFor 的 before 是别人的或不存在的通知 id：返回空列表和 null 游标，不把别人的通知漏出来（#992）", async () => {
      // u1 的通知先发（seq 更小）、u2 的后发：如果实现只比 seq 不比
      // user_id，u1 的行会落进「比 u2 的游标更早」的范围里被漏出来。
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      await notifier.publish("u1", { kind: "chatMessage", assignmentId: "a-1" });
      await notifier.publish("u2", { kind: "jobGrabbed", jobId: "job-2" });
      const otherItem = (await notifier.listFor("u2", { limit: 50 }))[0];

      expect(
        await notifier.listPageFor("u1", { limit: 50, before: otherItem.id }),
      ).toEqual({ items: [], nextCursor: null });
      expect(
        await notifier.listPageFor("u1", { limit: 50, before: "no-such-id" }),
      ).toEqual({ items: [], nextCursor: null });
    });
  });
}
