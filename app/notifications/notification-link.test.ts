// notificationHref / notificationTextKey 的契约（#654，站内通知 4b）：
// 跳转表每一格（票面正文）——Requester 的 jobGrabbed /
// evidenceSubmitted 跳 /requester/jobs/:jobId；chatMessage 两个角色都
// 直达聊天页 /assignments/:assignmentId/chat（#1530 聊天入口 3/3：只凭
// 事件里的 assignmentId 拼地址，不再查 jobId）；Worker 的 jobAccepted /
// evidenceRejected 跳 /worker/assignments/:assignmentId；newJobAvailable
// 的 Worker 直达 /worker/jobs/:jobId（#1534 的决定，作废 #539 的「先回
// 本页」）；#1778 的六类新事件按票面跳转表。表里是「—」的格子一律
// null（跳回通知页）。
// notificationTextKey 对每种 kind 返回文案键，穷尽 switch（default
// 分支赋 never）保证以后加 kind 时 typecheck 报错。
import { describe, expect, it } from "vitest";

import type { NotificationEvent } from "../core/ports";
import { notificationHref, notificationTextKey } from "./notification-link";

describe("notificationHref：Requester 的跳转表", () => {
  it("jobGrabbed → /requester/jobs/:jobId", () => {
    const event: NotificationEvent = { kind: "jobGrabbed", jobId: "j-1" };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-1");
  });

  it("jobPaymentFailed → /requester/jobs/:jobId", () => {
    const event: NotificationEvent = { kind: "jobPaymentFailed", jobId: "j-7" };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-7");
  });

  it("jobPaymentSucceeded → /requester/jobs/:jobId（#858）", () => {
    const event: NotificationEvent = {
      kind: "jobPaymentSucceeded",
      jobId: "j-8",
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-8");
  });

  it("jobRefunded → /requester/jobs/:jobId（#2885）", () => {
    const event: NotificationEvent = { kind: "jobRefunded", jobId: "j-60" };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-60");
  });

  it("jobNoShowAutoCancelled → /requester/jobs/:jobId（#2897）", () => {
    const event: NotificationEvent = {
      kind: "jobNoShowAutoCancelled",
      jobId: "j-62",
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-62");
  });

  it("jobExpiredUnclaimed → /requester/jobs/new?from=:jobId（#3313，文案里「重新发单」入口，与详情页「重新发布」同一地址）", () => {
    const event: NotificationEvent = {
      kind: "jobExpiredUnclaimed",
      jobId: "j-66",
    };
    expect(notificationHref("requester", event)).toBe(
      "/requester/jobs/new?from=j-66",
    );
  });

  it("jobExpiringSoon → /requester/jobs/:jobId（#3757，单还没过期，跳详情页加价，不照抄发布页地址）", () => {
    const event: NotificationEvent = {
      kind: "jobExpiringSoon",
      jobId: "j-68",
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-68");
  });

  it("jobRefundedOffline → /requester/jobs/:jobId（#3195）", () => {
    const event: NotificationEvent = {
      kind: "jobRefundedOffline",
      jobId: "j-64",
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-64");
  });

  it("jobCancelledByRequester：Requester → null（取消通知只发给本单 Worker，#3026）", () => {
    const event: NotificationEvent = {
      kind: "jobCancelledByRequester",
      jobId: "j-70",
      assignmentId: "a-70",
      callOutPaid: true,
    };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("jobAutoAcceptedRequester → /requester/jobs/:jobId（R5-02，两种文案键跳同一个详情页）", () => {
    const withWarranty: NotificationEvent = {
      kind: "jobAutoAcceptedRequester",
      jobId: "j-70",
      assignmentId: "a-70",
      warrantyEndsOn: "2027-01-10",
    };
    expect(notificationHref("requester", withWarranty)).toBe(
      "/requester/jobs/j-70",
    );
    const noWarranty: NotificationEvent = {
      kind: "jobAutoAcceptedRequester",
      jobId: "j-70",
      assignmentId: "a-70",
      warrantyEndsOn: null,
    };
    expect(notificationHref("requester", noWarranty)).toBe(
      "/requester/jobs/j-70",
    );
  });

  it("paymentVerificationRequired → 该 Organization 的付款方式页（#1449）", () => {
    const event: NotificationEvent = {
      kind: "paymentVerificationRequired",
      jobId: "j-9",
      orgId: "org-9",
    };
    expect(notificationHref("requester", event)).toBe(
      "/requester/organizations/org-9/payment-method",
    );
  });

  it("paymentVerificationRequired：orgId 编码进单个路径段，带 / ? # 也拼不出别的站内路径（#1449 验收补测）", () => {
    const event: NotificationEvent = {
      kind: "paymentVerificationRequired",
      jobId: "j-9",
      orgId: "../../admin?x=1#y",
    };
    expect(notificationHref("requester", event)).toBe(
      "/requester/organizations/..%2F..%2Fadmin%3Fx%3D1%23y/payment-method",
    );
  });

  it("evidenceSubmitted → /requester/jobs/:jobId", () => {
    const event: NotificationEvent = {
      kind: "evidenceSubmitted",
      jobId: "j-2",
      assignmentId: "a-2",
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-2");
  });

  it("chatMessage → /assignments/:assignmentId/chat（直达聊天页，不查 jobId，#1530）", () => {
    const event: NotificationEvent = { kind: "chatMessage", assignmentId: "a-3" };
    expect(notificationHref("requester", event)).toBe("/assignments/a-3/chat");
  });

  it("evidenceRejected：Requester → null（打回通知只发给 Worker，#1175）", () => {
    const event: NotificationEvent = {
      kind: "evidenceRejected",
      jobId: "j-11",
      assignmentId: "a-11",
      disputed: false,
    };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("jobAccepted：Requester 没有目的地（「—」格）→ null", () => {
    const event: NotificationEvent = {
      kind: "jobAccepted",
      jobId: "j-4",
      assignmentId: "a-4",
      auto: false,
    };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("newJobAvailable：Requester → null", () => {
    const event: NotificationEvent = { kind: "newJobAvailable", jobId: "j-5" };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("variationProposed → /requester/jobs/:jobId#variation（#1778）", () => {
    const event: NotificationEvent = {
      kind: "variationProposed",
      jobId: "j-30",
      assignmentId: "a-30",
    };
    expect(notificationHref("requester", event)).toBe(
      "/requester/jobs/j-30#variation",
    );
  });

  it("variationExpiredUnpaidRequester → /requester/jobs/:jobId#variation（到期未付款，#3688 拆 1）", () => {
    const event: NotificationEvent = {
      kind: "variationExpiredUnpaidRequester",
      jobId: "j-veu1",
      assignmentId: "a-veu1",
    };
    expect(notificationHref("requester", event)).toBe(
      "/requester/jobs/j-veu1#variation",
    );
  });

  it("variationExpiredUnpaidRequester：Worker → null（只发给 Requester，#3688 拆 1）", () => {
    const event: NotificationEvent = {
      kind: "variationExpiredUnpaidRequester",
      jobId: "j-veu2",
      assignmentId: "a-veu2",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("disputeOpened → /requester/jobs/:jobId（#1778）", () => {
    const event: NotificationEvent = {
      kind: "disputeOpened",
      jobId: "j-31",
      assignmentId: "a-31",
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-31");
  });

  it("disputeResolved → /requester/jobs/:jobId（#1778）", () => {
    const event: NotificationEvent = {
      kind: "disputeResolved",
      jobId: "j-32",
      assignmentId: "a-32",
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-32");
  });

  it("assignmentAbandoned → /requester/jobs/:jobId（#1778）", () => {
    const event: NotificationEvent = {
      kind: "assignmentAbandoned",
      jobId: "j-33",
      assignmentId: "a-33",
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-33");
  });

  it("assignmentAbandonedExpired → /requester/jobs/:jobId（#1825）", () => {
    const event: NotificationEvent = {
      kind: "assignmentAbandonedExpired",
      jobId: "j-34",
      assignmentId: "a-34",
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-34");
  });

  it("assignmentNoShow → /requester/jobs/:jobId（#2612）", () => {
    const event: NotificationEvent = {
      kind: "assignmentNoShow",
      jobId: "j-35",
      assignmentId: "a-35",
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-35");
  });

  it("assignmentNoShowWorker：Requester → null（只发给本单 Worker，#2612）", () => {
    const event: NotificationEvent = {
      kind: "assignmentNoShowWorker",
      jobId: "j-36",
      assignmentId: "a-36",
    };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("noShowOverturnedRequester → /requester/jobs/:jobId（#2732）", () => {
    const event: NotificationEvent = {
      kind: "noShowOverturnedRequester",
      jobId: "j-40",
      assignmentId: "a-40",
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-40");
  });

  it("noShowUpheldRequester → /requester/jobs/:jobId（#3312，与 overturned 同回 Job 详情）", () => {
    const event: NotificationEvent = {
      kind: "noShowUpheldRequester",
      jobId: "j-44",
      assignmentId: "a-44",
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-44");
  });

  it("noShowAppealResolved：Requester → null（裁定结果只发给本单 Worker，#2732）", () => {
    const event: NotificationEvent = {
      kind: "noShowAppealResolved",
      jobId: "j-41",
      assignmentId: "a-41",
      overturned: true,
    };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("variationResponded：Requester → null（回复结果只发给 Worker，#1778）", () => {
    const event: NotificationEvent = {
      kind: "variationResponded",
      jobId: "j-34",
      assignmentId: "a-34",
      approved: false,
    };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("credentialReviewed：Requester → null（核验结果只发给 Worker，#1778）", () => {
    const event: NotificationEvent = {
      kind: "credentialReviewed",
      credentialId: "cred-35",
      verified: false,
    };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("identityVerificationReviewed：Requester → null（核验结果只发给 Worker，#2516）", () => {
    const event: NotificationEvent = {
      kind: "identityVerificationReviewed",
      verificationId: "idv-35",
      verified: false,
    };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("workRightsExpired：Requester → null（到期提醒只发给 Worker，#2752）", () => {
    const event: NotificationEvent = {
      kind: "workRightsExpired",
      visaExpiresOn: "2027-03-12",
    };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("payoutTransferred：Requester → null（转账通知只发给 Worker，#2900）", () => {
    const event: NotificationEvent = {
      kind: "payoutTransferred",
      payoutLineId: "payout-line-1",
    };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("payoutFailed：Requester → null（打款失败通知只发给 Worker，#2919）", () => {
    const event: NotificationEvent = {
      kind: "payoutFailed",
      payoutLineId: "payout-line-2",
      amount: 12345,
    };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("autoGrabbed：Requester → null（自动抢到只发给 Worker，#1951）", () => {
    const event: NotificationEvent = {
      kind: "autoGrabbed",
      jobId: "j-36",
      assignmentId: "a-36",
    };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("autoGrabPaused：Requester → null（规则暂停只发给 Worker，#1951）", () => {
    const event: NotificationEvent = { kind: "autoGrabPaused" };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("workerBanned：Requester → null（下 Ban 只发给 Worker，#2011）", () => {
    const event: NotificationEvent = { kind: "workerBanned" };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("workerUnbanned：Requester → null（解除 Ban 只发给 Worker，#2011）", () => {
    const event: NotificationEvent = { kind: "workerUnbanned" };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("warrantyClaimResponded → /requester/jobs/:jobId（#2850）", () => {
    const event: NotificationEvent = {
      kind: "warrantyClaimResponded",
      jobId: "j-50",
      claimId: "claim-50",
      accepted: true,
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-50");
  });

  it("warrantyClaimResponded accepted=false 跳同一个 Job 详情，只影响文案（#2850）", () => {
    const event: NotificationEvent = {
      kind: "warrantyClaimResponded",
      jobId: "j-50",
      claimId: "claim-50",
      accepted: false,
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-50");
  });

  it("warrantyRepairSubmitted → /requester/jobs/:jobId（#2850）", () => {
    const event: NotificationEvent = {
      kind: "warrantyRepairSubmitted",
      jobId: "j-51",
      claimId: "claim-51",
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-51");
  });

  it("warrantyRepairReassigned → /requester/jobs/:jobId（另派返修，#3663）", () => {
    const event: NotificationEvent = {
      kind: "warrantyRepairReassigned",
      jobId: "j-59",
      claimId: "claim-59",
    };
    expect(notificationHref("requester", event)).toBe("/requester/jobs/j-59");
  });

  it("warrantyRepairReassigned：Worker → null（另派返修只发给 Requester，#3663）", () => {
    const event: NotificationEvent = {
      kind: "warrantyRepairReassigned",
      jobId: "j-61",
      claimId: "claim-61",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("warrantyClaimRaised：Requester → null（返修申请只发给原 Worker，#2850）", () => {
    const event: NotificationEvent = {
      kind: "warrantyClaimRaised",
      jobId: "j-52",
      assignmentId: "a-52",
      claimId: "claim-52",
    };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("warrantyClaimClosed：Requester → null（返修完成只发给做返修的 Worker，#2850）", () => {
    const event: NotificationEvent = {
      kind: "warrantyClaimClosed",
      jobId: "j-53",
      assignmentId: "a-53",
      claimId: "claim-53",
      assignedRepair: true,
    };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("warrantyRecoveryRecorded：Requester → null（Recovery 只发给原 Worker，#3328）", () => {
    const event: NotificationEvent = {
      kind: "warrantyRecoveryRecorded",
      jobId: "j-59",
      assignmentId: "a-59",
      claimId: "claim-59",
    };
    expect(notificationHref("requester", event)).toBeNull();
  });
});

describe("notificationHref：Worker 的跳转表", () => {
  it("jobAccepted → /worker/assignments/:assignmentId", () => {
    const event: NotificationEvent = {
      kind: "jobAccepted",
      jobId: "j-1",
      assignmentId: "a-1",
      auto: true,
    };
    expect(notificationHref("worker", event)).toBe("/worker/assignments/a-1");
  });

  it("chatMessage → /assignments/:assignmentId/chat（直达聊天页，#1530）", () => {
    const event: NotificationEvent = { kind: "chatMessage", assignmentId: "a-2" };
    expect(notificationHref("worker", event)).toBe("/assignments/a-2/chat");
  });

  it("jobGrabbed：Worker 没有目的地（「—」格）→ null", () => {
    const event: NotificationEvent = { kind: "jobGrabbed", jobId: "j-3" };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("jobPaymentFailed：Worker → null", () => {
    const event: NotificationEvent = { kind: "jobPaymentFailed", jobId: "j-6" };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("jobPaymentSucceeded：Worker → null（#858）", () => {
    const event: NotificationEvent = {
      kind: "jobPaymentSucceeded",
      jobId: "j-9",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("jobRefunded：Worker → null（退款只发给 Requester，#2885）", () => {
    const event: NotificationEvent = { kind: "jobRefunded", jobId: "j-61" };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("jobNoShowAutoCancelled：Worker → null（No-show 自动取消只发给 Requester，#2897）", () => {
    const event: NotificationEvent = {
      kind: "jobNoShowAutoCancelled",
      jobId: "j-63",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("jobExpiredUnclaimed：Worker → null（无人抢单过期只发给 Requester，#3313）", () => {
    const event: NotificationEvent = {
      kind: "jobExpiredUnclaimed",
      jobId: "j-67",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("jobExpiringSoon：Worker → null（加价提醒只发给 Requester，#3757）", () => {
    const event: NotificationEvent = {
      kind: "jobExpiringSoon",
      jobId: "j-69",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("jobRefundedOffline：Worker → null（Guarantee 线下转账退款只发给 Requester，#3195）", () => {
    const event: NotificationEvent = {
      kind: "jobRefundedOffline",
      jobId: "j-65",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("jobAutoAcceptedRequester：Worker → null（自动验收通知只发给发单方一侧，R5-02）", () => {
    const event: NotificationEvent = {
      kind: "jobAutoAcceptedRequester",
      jobId: "j-71",
      assignmentId: "a-71",
      warrantyEndsOn: "2027-01-10",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("paymentVerificationRequired：Worker → null（付款方式页只对管理员开放，#1449）", () => {
    const event: NotificationEvent = {
      kind: "paymentVerificationRequired",
      jobId: "j-7",
      orgId: "org-7",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("evidenceRejected → /worker/assignments/:assignmentId（#1175）", () => {
    const event: NotificationEvent = {
      kind: "evidenceRejected",
      jobId: "j-10",
      assignmentId: "a-10",
      disputed: true,
    };
    expect(notificationHref("worker", event)).toBe("/worker/assignments/a-10");
  });

  it("jobCancelledByRequester → /worker/assignments/:assignmentId（#3026）", () => {
    const event: NotificationEvent = {
      kind: "jobCancelledByRequester",
      jobId: "j-70",
      assignmentId: "a-70",
      callOutPaid: true,
    };
    expect(notificationHref("worker", event)).toBe("/worker/assignments/a-70");
  });

  it("evidenceSubmitted：Worker → null", () => {
    const event: NotificationEvent = {
      kind: "evidenceSubmitted",
      jobId: "j-4",
      assignmentId: "a-4",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("newJobAvailable：Worker 302 到 /worker/jobs/:jobId（#1534 决定直达 Job 详情，父票 AC6）", () => {
    const event: NotificationEvent = { kind: "newJobAvailable", jobId: "j-5" };
    expect(notificationHref("worker", event)).toBe("/worker/jobs/j-5");
  });

  it("variationResponded → /worker/assignments/:assignmentId（#1778）", () => {
    const event: NotificationEvent = {
      kind: "variationResponded",
      jobId: "j-20",
      assignmentId: "a-20",
      approved: true,
    };
    expect(notificationHref("worker", event)).toBe("/worker/assignments/a-20");
  });

  it("variationExpiredUnpaidWorker → /worker/assignments/:assignmentId（到期未付款，#3688 拆 1）", () => {
    const event: NotificationEvent = {
      kind: "variationExpiredUnpaidWorker",
      jobId: "j-veu3",
      assignmentId: "a-veu3",
    };
    expect(notificationHref("worker", event)).toBe("/worker/assignments/a-veu3");
  });

  it("variationExpiredUnpaidWorker：Requester → null（只发给 Worker，#3688 拆 1）", () => {
    const event: NotificationEvent = {
      kind: "variationExpiredUnpaidWorker",
      jobId: "j-veu4",
      assignmentId: "a-veu4",
    };
    expect(notificationHref("requester", event)).toBeNull();
  });

  it("disputeOpened → /worker/assignments/:assignmentId（#1778）", () => {
    const event: NotificationEvent = {
      kind: "disputeOpened",
      jobId: "j-21",
      assignmentId: "a-21",
    };
    expect(notificationHref("worker", event)).toBe("/worker/assignments/a-21");
  });

  it("disputeResolved → /worker/assignments/:assignmentId（#1778）", () => {
    const event: NotificationEvent = {
      kind: "disputeResolved",
      jobId: "j-22",
      assignmentId: "a-22",
    };
    expect(notificationHref("worker", event)).toBe("/worker/assignments/a-22");
  });

  it("credentialReviewed → /worker/credentials#cred-<credentialId>，列表页锚点（#3034）", () => {
    const event: NotificationEvent = {
      kind: "credentialReviewed",
      credentialId: "cred-23",
      verified: true,
    };
    expect(notificationHref("worker", event)).toBe(
      "/worker/credentials#cred-cred-23",
    );
  });

  it("credentialReviewed：credentialId 里的 # / / 等字符被 encodeURIComponent 编码（#3034）", () => {
    const event: NotificationEvent = {
      kind: "credentialReviewed",
      credentialId: "a#b/c?d e",
      verified: false,
    };
    // 锚点分隔符后的部分不会把 # 当 fragment 截断，/ ? 空格也不改变地址结构。
    expect(notificationHref("worker", event)).toBe(
      `/worker/credentials#cred-${encodeURIComponent("a#b/c?d e")}`,
    );
    expect(notificationHref("worker", event)).not.toContain("#cred-a#");
  });

  it("identityVerificationReviewed → /worker/identity，verificationId 不进地址（#2516）", () => {
    const event: NotificationEvent = {
      kind: "identityVerificationReviewed",
      verificationId: "idv-23",
      verified: true,
    };
    expect(notificationHref("worker", event)).toBe("/worker/identity");
  });

  it("workRightsExpired → /worker/identity，到期日不进地址（#2752）", () => {
    const event: NotificationEvent = {
      kind: "workRightsExpired",
      visaExpiresOn: "2027-03-12",
    };
    expect(notificationHref("worker", event)).toBe("/worker/identity");
  });

  it("payoutTransferred → /worker/earnings，payoutLineId 不进地址（#2900）", () => {
    const event: NotificationEvent = {
      kind: "payoutTransferred",
      payoutLineId: "payout-line-1",
    };
    const href = notificationHref("worker", event);
    expect(href).toBe("/worker/earnings");
    expect(href).not.toContain("payout-line-1");
  });

  it("payoutFailed → /worker/me#bank-account，payoutLineId 与金额不进地址（#2919）", () => {
    const event: NotificationEvent = {
      kind: "payoutFailed",
      payoutLineId: "payout-line-2",
      amount: 12345,
    };
    const href = notificationHref("worker", event);
    expect(href).toBe("/worker/me#bank-account");
    expect(href).not.toContain("payout-line-2");
    expect(href).not.toContain("12345");
  });

  it("variationProposed：Worker → null（提议只发给 Requester，#1778）", () => {
    const event: NotificationEvent = {
      kind: "variationProposed",
      jobId: "j-24",
      assignmentId: "a-24",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("assignmentAbandoned：Worker → null（放弃只发给 Requester，#1778）", () => {
    const event: NotificationEvent = {
      kind: "assignmentAbandoned",
      jobId: "j-25",
      assignmentId: "a-25",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("assignmentAbandonedExpired：Worker → null（放弃过期只发给 Requester，#1825）", () => {
    const event: NotificationEvent = {
      kind: "assignmentAbandonedExpired",
      jobId: "j-26",
      assignmentId: "a-26",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("assignmentNoShowWorker → /worker/assignments/:assignmentId（#2612）", () => {
    const event: NotificationEvent = {
      kind: "assignmentNoShowWorker",
      jobId: "j-37",
      assignmentId: "a-37",
    };
    expect(notificationHref("worker", event)).toBe("/worker/assignments/a-37");
  });

  it("assignmentNoShow：Worker → null（只发给 Requester，#2612）", () => {
    const event: NotificationEvent = {
      kind: "assignmentNoShow",
      jobId: "j-38",
      assignmentId: "a-38",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("noShowAppealResolved → /worker/assignments/:assignmentId（#2732）", () => {
    const event: NotificationEvent = {
      kind: "noShowAppealResolved",
      jobId: "j-42",
      assignmentId: "a-42",
      overturned: false,
    };
    expect(notificationHref("worker", event)).toBe("/worker/assignments/a-42");
  });

  it("noShowOverturnedRequester：Worker → null（只发给 Requester，#2732）", () => {
    const event: NotificationEvent = {
      kind: "noShowOverturnedRequester",
      jobId: "j-43",
      assignmentId: "a-43",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("noShowUpheldRequester：Worker → null（只发给 Requester，#3312）", () => {
    const event: NotificationEvent = {
      kind: "noShowUpheldRequester",
      jobId: "j-45",
      assignmentId: "a-45",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("autoGrabbed → /worker/assignments/:assignmentId（#1951）", () => {
    const event: NotificationEvent = {
      kind: "autoGrabbed",
      jobId: "j-27",
      assignmentId: "a-27",
    };
    expect(notificationHref("worker", event)).toBe("/worker/assignments/a-27");
  });

  it("autoGrabPaused → /worker/me/auto-grab（#1951）", () => {
    const event: NotificationEvent = { kind: "autoGrabPaused" };
    expect(notificationHref("worker", event)).toBe("/worker/me/auto-grab");
  });

  it("workerBanned → /worker/me#ban（#2011）", () => {
    const event: NotificationEvent = { kind: "workerBanned" };
    expect(notificationHref("worker", event)).toBe("/worker/me#ban");
  });

  it("workerUnbanned → /worker/me（#2011）", () => {
    const event: NotificationEvent = { kind: "workerUnbanned" };
    expect(notificationHref("worker", event)).toBe("/worker/me");
  });

  it("warrantyClaimRaised → /worker/assignments/:assignmentId（#2850）", () => {
    const event: NotificationEvent = {
      kind: "warrantyClaimRaised",
      jobId: "j-54",
      assignmentId: "a-54",
      claimId: "claim-54",
    };
    expect(notificationHref("worker", event)).toBe(
      "/worker/assignments/a-54",
    );
  });

  it("warrantyClaimClosed assignedRepair=false → /worker/assignments/:assignmentId（原 Worker 继续，#2850）", () => {
    const event: NotificationEvent = {
      kind: "warrantyClaimClosed",
      jobId: "j-55",
      assignmentId: "a-55",
      claimId: "claim-55",
      assignedRepair: false,
    };
    expect(notificationHref("worker", event)).toBe(
      "/worker/assignments/a-55",
    );
  });

  it("warrantyClaimClosed assignedRepair=true → /worker/warranty-repairs/:claimId（另派返修，#2850）", () => {
    const event: NotificationEvent = {
      kind: "warrantyClaimClosed",
      jobId: "j-56",
      assignmentId: "a-56",
      claimId: "claim-56",
      assignedRepair: true,
    };
    expect(notificationHref("worker", event)).toBe(
      "/worker/warranty-repairs/claim-56",
    );
  });

  it("warrantyClaimResponded：Worker → null（响应结果只发给 Requester，#2850）", () => {
    const event: NotificationEvent = {
      kind: "warrantyClaimResponded",
      jobId: "j-57",
      claimId: "claim-57",
      accepted: true,
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("warrantyRepairSubmitted：Worker → null（返修提交只发给 Requester，#2850）", () => {
    const event: NotificationEvent = {
      kind: "warrantyRepairSubmitted",
      jobId: "j-58",
      claimId: "claim-58",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("warrantyRecoveryRecorded → /worker/assignments/:assignmentId（原 Worker 看工单，#3328）", () => {
    const event: NotificationEvent = {
      kind: "warrantyRecoveryRecorded",
      jobId: "j-60",
      assignmentId: "a-60",
      claimId: "claim-60",
    };
    expect(notificationHref("worker", event)).toBe(
      "/worker/assignments/a-60",
    );
  });
});

describe("notificationTextKey：每种 kind 一个文案键", () => {
  it("jobGrabbed", () => {
    expect(
      notificationTextKey({ kind: "jobGrabbed", jobId: "j" }),
    ).toBe("notifications.event.jobGrabbed");
  });

  it("newJobAvailable", () => {
    expect(
      notificationTextKey({ kind: "newJobAvailable", jobId: "j" }),
    ).toBe("notifications.event.newJobAvailable");
  });

  it("jobPaymentFailed", () => {
    expect(
      notificationTextKey({ kind: "jobPaymentFailed", jobId: "j" }),
    ).toBe("notifications.event.jobPaymentFailed");
  });

  it("jobPaymentSucceeded（#858）", () => {
    expect(
      notificationTextKey({ kind: "jobPaymentSucceeded", jobId: "j" }),
    ).toBe("notifications.event.jobPaymentSucceeded");
  });

  it("jobRefunded（#2885）", () => {
    expect(
      notificationTextKey({ kind: "jobRefunded", jobId: "j" }),
    ).toBe("notifications.event.jobRefunded");
  });

  it("jobNoShowAutoCancelled（#2897）", () => {
    expect(
      notificationTextKey({ kind: "jobNoShowAutoCancelled", jobId: "j" }),
    ).toBe("notifications.event.jobNoShowAutoCancelled");
  });

  it("jobExpiredUnclaimed（#3313）", () => {
    expect(
      notificationTextKey({ kind: "jobExpiredUnclaimed", jobId: "j" }),
    ).toBe("notifications.event.jobExpiredUnclaimed");
  });

  it("jobExpiringSoon（#3757）", () => {
    expect(
      notificationTextKey({ kind: "jobExpiringSoon", jobId: "j" }),
    ).toBe("notifications.event.jobExpiringSoon");
  });

  it("jobRefundedOffline（#3195）", () => {
    expect(
      notificationTextKey({ kind: "jobRefundedOffline", jobId: "j" }),
    ).toBe("notifications.event.jobRefundedOffline");
  });

  it("jobCancelledByRequester 按 callOutPaid 分两条文案（#3026）", () => {
    expect(
      notificationTextKey({
        kind: "jobCancelledByRequester",
        jobId: "j",
        assignmentId: "a",
        callOutPaid: true,
      }),
    ).toBe("notifications.event.jobCancelledByRequesterWithCallOut");
    expect(
      notificationTextKey({
        kind: "jobCancelledByRequester",
        jobId: "j",
        assignmentId: "a",
        callOutPaid: false,
      }),
    ).toBe("notifications.event.jobCancelledByRequester");
  });

  it("jobAutoAcceptedRequester：带质保期与无质保期各一条文案（R5-02）", () => {
    expect(
      notificationTextKey({
        kind: "jobAutoAcceptedRequester",
        jobId: "j",
        assignmentId: "a",
        warrantyEndsOn: "2027-01-10",
      }),
    ).toBe("notifications.event.jobAutoAcceptedRequester");
    expect(
      notificationTextKey({
        kind: "jobAutoAcceptedRequester",
        jobId: "j",
        assignmentId: "a",
        warrantyEndsOn: null,
      }),
    ).toBe("notifications.event.jobAutoAcceptedRequesterNoWarranty");
  });

  it("paymentVerificationRequired（#1449）", () => {
    expect(
      notificationTextKey({
        kind: "paymentVerificationRequired",
        jobId: "j",
        orgId: "org",
      }),
    ).toBe("notifications.event.paymentVerificationRequired");
  });

  it("evidenceSubmitted", () => {
    expect(
      notificationTextKey({
        kind: "evidenceSubmitted",
        jobId: "j",
        assignmentId: "a",
      }),
    ).toBe("notifications.event.evidenceSubmitted");
  });

  it("evidenceRejected：disputed false → 普通打回键（#1175）", () => {
    expect(
      notificationTextKey({
        kind: "evidenceRejected",
        jobId: "j",
        assignmentId: "a",
        disputed: false,
      }),
    ).toBe("notifications.event.evidenceRejected");
  });

  it("evidenceRejected：disputed true → 转 Dispute 键（#1175）", () => {
    expect(
      notificationTextKey({
        kind: "evidenceRejected",
        jobId: "j",
        assignmentId: "a",
        disputed: true,
      }),
    ).toBe("notifications.event.evidenceRejectedDisputed");
  });

  it("jobAccepted", () => {
    expect(
      notificationTextKey({
        kind: "jobAccepted",
        jobId: "j",
        assignmentId: "a",
        auto: false,
      }),
    ).toBe("notifications.event.jobAccepted");
  });

  it("chatMessage", () => {
    expect(
      notificationTextKey({ kind: "chatMessage", assignmentId: "a" }),
    ).toBe("notifications.event.chatMessage");
  });

  it("variationProposed（#1778）", () => {
    expect(
      notificationTextKey({
        kind: "variationProposed",
        jobId: "j",
        assignmentId: "a",
      }),
    ).toBe("notifications.event.variationProposed");
  });

  it("variationResponded：approved true → 已批准键（#1778）", () => {
    expect(
      notificationTextKey({
        kind: "variationResponded",
        jobId: "j",
        assignmentId: "a",
        approved: true,
      }),
    ).toBe("notifications.event.variationRespondedApproved");
  });

  it("variationResponded：approved false → 已拒绝键（#1778）", () => {
    expect(
      notificationTextKey({
        kind: "variationResponded",
        jobId: "j",
        assignmentId: "a",
        approved: false,
      }),
    ).toBe("notifications.event.variationRespondedRejected");
  });

  it("variationExpiredUnpaidRequester（到期未付款，#3688 拆 1）", () => {
    expect(
      notificationTextKey({
        kind: "variationExpiredUnpaidRequester",
        jobId: "j",
        assignmentId: "a",
      }),
    ).toBe("notifications.event.variationExpiredUnpaidRequester");
  });

  it("variationExpiredUnpaidWorker（到期未付款，#3688 拆 1）", () => {
    expect(
      notificationTextKey({
        kind: "variationExpiredUnpaidWorker",
        jobId: "j",
        assignmentId: "a",
      }),
    ).toBe("notifications.event.variationExpiredUnpaidWorker");
  });

  it("disputeOpened（#1778）", () => {
    expect(
      notificationTextKey({
        kind: "disputeOpened",
        jobId: "j",
        assignmentId: "a",
      }),
    ).toBe("notifications.event.disputeOpened");
  });

  it("disputeResolved（#1778）", () => {
    expect(
      notificationTextKey({
        kind: "disputeResolved",
        jobId: "j",
        assignmentId: "a",
      }),
    ).toBe("notifications.event.disputeResolved");
  });

  it("credentialReviewed：verified true → 已通过键（#1778）", () => {
    expect(
      notificationTextKey({
        kind: "credentialReviewed",
        credentialId: "cred",
        verified: true,
      }),
    ).toBe("notifications.event.credentialReviewedVerified");
  });

  it("credentialReviewed：verified false → 被驳回键（#1778）", () => {
    expect(
      notificationTextKey({
        kind: "credentialReviewed",
        credentialId: "cred",
        verified: false,
      }),
    ).toBe("notifications.event.credentialReviewedRejected");
  });

  it("identityVerificationReviewed：verified true → 已通过键（#2516）", () => {
    expect(
      notificationTextKey({
        kind: "identityVerificationReviewed",
        verificationId: "idv",
        verified: true,
      }),
    ).toBe("identity.notification.verified");
  });

  it("identityVerificationReviewed：verified false → 被驳回键（#2516）", () => {
    expect(
      notificationTextKey({
        kind: "identityVerificationReviewed",
        verificationId: "idv",
        verified: false,
      }),
    ).toBe("identity.notification.rejected");
  });

  it("workRightsExpired → 到期提醒键（#2752）", () => {
    expect(
      notificationTextKey({
        kind: "workRightsExpired",
        visaExpiresOn: "2027-03-12",
      }),
    ).toBe("notifications.event.workRightsExpired");
  });

  it("payoutTransferred → 收入已转账键（#2900）", () => {
    expect(
      notificationTextKey({
        kind: "payoutTransferred",
        payoutLineId: "payout-line-1",
      }),
    ).toBe("notifications.event.payoutTransferred");
  });

  it("payoutFailed → 打款失败键（#2919）", () => {
    expect(
      notificationTextKey({
        kind: "payoutFailed",
        payoutLineId: "payout-line-2",
        amount: 12345,
      }),
    ).toBe("notifications.event.payoutFailed");
  });

  it("assignmentAbandoned（#1778）", () => {
    expect(
      notificationTextKey({
        kind: "assignmentAbandoned",
        jobId: "j",
        assignmentId: "a",
      }),
    ).toBe("notifications.event.assignmentAbandoned");
  });

  it("assignmentAbandonedExpired（#1825）", () => {
    expect(
      notificationTextKey({
        kind: "assignmentAbandonedExpired",
        jobId: "j",
        assignmentId: "a",
      }),
    ).toBe("notifications.event.assignmentAbandonedExpired");
  });

  it("assignmentNoShowWorker（#2612）", () => {
    expect(
      notificationTextKey({
        kind: "assignmentNoShowWorker",
        jobId: "j",
        assignmentId: "a",
      }),
    ).toBe("notifications.event.assignmentNoShowWorker");
  });

  it("assignmentNoShow（#2612）", () => {
    expect(
      notificationTextKey({
        kind: "assignmentNoShow",
        jobId: "j",
        assignmentId: "a",
      }),
    ).toBe("notifications.event.assignmentNoShow");
  });

  it("noShowAppealResolved：overturned true → 申诉成立键（#2732）", () => {
    expect(
      notificationTextKey({
        kind: "noShowAppealResolved",
        jobId: "j",
        assignmentId: "a",
        overturned: true,
      }),
    ).toBe("notifications.event.noShowAppealResolved.overturned");
  });

  it("noShowAppealResolved：overturned false → No-show 维持键（#2732）", () => {
    expect(
      notificationTextKey({
        kind: "noShowAppealResolved",
        jobId: "j",
        assignmentId: "a",
        overturned: false,
      }),
    ).toBe("notifications.event.noShowAppealResolved.upheld");
  });

  it("noShowOverturnedRequester（#2732）", () => {
    expect(
      notificationTextKey({
        kind: "noShowOverturnedRequester",
        jobId: "j",
        assignmentId: "a",
      }),
    ).toBe("notifications.event.noShowOverturnedRequester");
  });

  it("noShowUpheldRequester（#3312）", () => {
    expect(
      notificationTextKey({
        kind: "noShowUpheldRequester",
        jobId: "j",
        assignmentId: "a",
      }),
    ).toBe("notifications.event.noShowUpheldRequester");
  });

  it("autoGrabbed（#1951）", () => {
    expect(
      notificationTextKey({
        kind: "autoGrabbed",
        jobId: "j",
        assignmentId: "a",
      }),
    ).toBe("notifications.event.autoGrabbed");
  });

  it("autoGrabPaused（#1951）", () => {
    expect(notificationTextKey({ kind: "autoGrabPaused" })).toBe(
      "notifications.event.autoGrabPaused",
    );
  });

  it("workerBanned（#2011）", () => {
    expect(notificationTextKey({ kind: "workerBanned" })).toBe(
      "notifications.event.workerBanned",
    );
  });

  it("workerUnbanned（#2011）", () => {
    expect(notificationTextKey({ kind: "workerUnbanned" })).toBe(
      "notifications.event.workerUnbanned",
    );
  });

  it("warrantyClaimRaised（#2850）", () => {
    expect(
      notificationTextKey({
        kind: "warrantyClaimRaised",
        jobId: "j",
        assignmentId: "a",
        claimId: "claim",
      }),
    ).toBe("notifications.event.warrantyClaimRaised");
  });

  it("warrantyClaimResponded accepted=true → warrantyClaimAccepted（#2850）", () => {
    expect(
      notificationTextKey({
        kind: "warrantyClaimResponded",
        jobId: "j",
        claimId: "claim",
        accepted: true,
      }),
    ).toBe("notifications.event.warrantyClaimAccepted");
  });

  it("warrantyClaimResponded accepted=false → warrantyClaimRefused（#2850）", () => {
    expect(
      notificationTextKey({
        kind: "warrantyClaimResponded",
        jobId: "j",
        claimId: "claim",
        accepted: false,
      }),
    ).toBe("notifications.event.warrantyClaimRefused");
  });

  it("warrantyRepairSubmitted（#2850）", () => {
    expect(
      notificationTextKey({
        kind: "warrantyRepairSubmitted",
        jobId: "j",
        claimId: "claim",
      }),
    ).toBe("notifications.event.warrantyRepairSubmitted");
  });

  it("warrantyRepairReassigned（另派返修，#3663）", () => {
    expect(
      notificationTextKey({
        kind: "warrantyRepairReassigned",
        jobId: "j",
        claimId: "claim",
      }),
    ).toBe("notifications.event.warrantyRepairReassigned");
  });

  it("warrantyClaimClosed（#2850）", () => {
    expect(
      notificationTextKey({
        kind: "warrantyClaimClosed",
        jobId: "j",
        assignmentId: "a",
        claimId: "claim",
        assignedRepair: false,
      }),
    ).toBe("notifications.event.warrantyClaimClosed");
  });

  it("warrantyRecoveryRecorded（#3328）", () => {
    expect(
      notificationTextKey({
        kind: "warrantyRecoveryRecorded",
        jobId: "j",
        assignmentId: "a",
        claimId: "claim",
      }),
    ).toBe("notifications.event.warrantyRecoveryRecorded");
  });
});
