// notificationHref / notificationTextKey 的契约（#654，站内通知 4b）：
// 跳转表每一格（票面正文）——Requester 的 jobGrabbed /
// evidenceSubmitted / chatMessage 跳 /requester/jobs/:jobId（chatMessage
// 只带 assignmentId，jobId 由调用方查库传入，查不到回 null 落回本页）；
// Worker 的 jobAccepted / chatMessage 跳 /worker/assignments/:assignmentId；
// 表里是「—」的格子和 newJobAvailable 一律 null（跳回通知页）。
// notificationTextKey 对 5 种 kind 各返回一个文案键，穷尽 switch（default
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

  it("chatMessage：查到 jobId 时 → /requester/jobs/:jobId", () => {
    const event: NotificationEvent = { kind: "chatMessage", assignmentId: "a-3" };
    expect(
      notificationHref("requester", event, "j-3"),
    ).toBe("/requester/jobs/j-3");
  });

  it("chatMessage：没有 jobId（查不到 Assignment）→ null（跳回通知页）", () => {
    const event: NotificationEvent = { kind: "chatMessage", assignmentId: "a-3" };
    expect(notificationHref("requester", event)).toBeNull();
    expect(notificationHref("requester", event, undefined)).toBeNull();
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

  it("chatMessage → /worker/assignments/:assignmentId", () => {
    const event: NotificationEvent = { kind: "chatMessage", assignmentId: "a-2" };
    expect(notificationHref("worker", event)).toBe("/worker/assignments/a-2");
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

  it("evidenceSubmitted：Worker → null", () => {
    const event: NotificationEvent = {
      kind: "evidenceSubmitted",
      jobId: "j-4",
      assignmentId: "a-4",
    };
    expect(notificationHref("worker", event)).toBeNull();
  });

  it("newJobAvailable：按 decided 决定跳回本页 → null", () => {
    const event: NotificationEvent = { kind: "newJobAvailable", jobId: "j-5" };
    expect(notificationHref("worker", event)).toBeNull();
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
});
