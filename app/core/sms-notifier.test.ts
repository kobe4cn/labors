// 短信渠道的组合 Notifier（#647）：newJobAvailable 事件站内照常写入、
// 再按收件人语言发固定文案的短信；其他事件只走站内；短信侧任何失败
// （用户不存在、手机号为空、渠道抛错）不拖垮站内通知。
import { afterEach, describe, expect, it, vi } from "vitest";

import { FakeNotifier, FakeSmsSender, InMemoryRepository } from "./fakes";
import type { SmsSender } from "./ports";
import { SmsNotifier } from "./sms-notifier";

// 固定文案的预期值：不带链接，不含 Job 标题、地址、电话（#16 人的决定）。
const EN = "A new job is available to grab. Open Labors to check details.";
const ZH_CN = "有新的工单可以抢啦，打开 Labors 查看详情。";

const PHONE = "+64210000002";

function make() {
  const inner = new FakeNotifier();
  const sms = new FakeSmsSender();
  const repo = new InMemoryRepository();
  const notifier = new SmsNotifier({ inner, sms, users: repo });
  return { inner, sms, repo, notifier };
}

describe("SmsNotifier（#647）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("newJobAvailable：站内 + 短信", () => {
    it.each([
      ["en", EN],
      ["zh-CN", ZH_CN],
    ] as const)("用户语言 %s：短信发对应文案，内层收到同一事件", async (lang, message) => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang,
      });

      await h.notifier.publish("worker-1", {
        kind: "newJobAvailable",
        jobId: "job-1",
      });

      expect(h.sms.sent).toEqual([{ phone: PHONE, message }]);
      expect(h.inner.items.map((n) => n.event)).toEqual([
        { kind: "newJobAvailable", jobId: "job-1" },
      ]);
    });

    it("lang 未设置：缺省英文文案", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
      });

      await h.notifier.publish("worker-1", {
        kind: "newJobAvailable",
        jobId: "job-1",
      });

      expect(h.sms.sent).toEqual([{ phone: PHONE, message: EN }]);
    });

    it("正文是固定文案：不随 jobId 变化，不含手机号等个人数据", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });

      await h.notifier.publish("worker-1", {
        kind: "newJobAvailable",
        jobId: "job-secret-title-and-address",
      });

      expect(h.sms.sent).toHaveLength(1);
      expect(h.sms.sent[0].message).toBe(EN);
      expect(h.sms.sent[0].message).not.toContain("job-secret-title-and-address");
      expect(h.sms.sent[0].message).not.toContain(PHONE);
    });
  });

  it("其他事件只写站内通知，不发短信", async () => {
    const h = make();
    await h.notifier.publish("requester-1", { kind: "jobGrabbed", jobId: "job-1" });
    await h.notifier.publish("requester-1", {
      kind: "evidenceSubmitted",
      jobId: "job-1",
      assignmentId: "a-1",
    });
    await h.notifier.publish("requester-1", {
      kind: "jobAccepted",
      jobId: "job-1",
      assignmentId: "a-1",
      auto: true,
    });
    await h.notifier.publish("requester-1", {
      kind: "chatMessage",
      assignmentId: "a-1",
    });

    expect(h.sms.sent).toEqual([]);
    expect(h.inner.items).toHaveLength(4);
  });

  describe("短信侧失败不拖垮站内通知", () => {
    it("手机号为空：跳过短信，publish 不抛错，站内通知仍写入", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: "",
        role: "worker",
      });

      await expect(
        h.notifier.publish("worker-1", {
          kind: "newJobAvailable",
          jobId: "job-1",
        }),
      ).resolves.toBeUndefined();

      expect(h.sms.sent).toEqual([]);
      expect(h.inner.items.map((n) => n.event)).toEqual([
        { kind: "newJobAvailable", jobId: "job-1" },
      ]);
    });

    it("用户不存在：跳过短信，publish 不抛错，站内通知仍写入", async () => {
      const h = make();

      await expect(
        h.notifier.publish("worker-nobody", {
          kind: "newJobAvailable",
          jobId: "job-1",
        }),
      ).resolves.toBeUndefined();

      expect(h.sms.sent).toEqual([]);
      expect(h.inner.items.map((n) => n.event)).toEqual([
        { kind: "newJobAvailable", jobId: "job-1" },
      ]);
    });

    it("sendSms 抛错：publish 不抛错，站内通知仍写入，日志只写错误类型、不写手机号", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
      });
      const error = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      // 渠道错误文本常带收件号码（shared.ts 的口径）：故意让 message 里
      // 带手机号，断言日志没把它带出去。
      const sms: SmsSender = {
        sendSms: async () => {
          throw new Error(`gateway rejected ${PHONE}`);
        },
      };
      const notifier = new SmsNotifier({ inner: h.inner, sms, users: h.repo });

      await expect(
        notifier.publish("worker-1", { kind: "newJobAvailable", jobId: "job-1" }),
      ).resolves.toBeUndefined();

      expect(h.inner.items.map((n) => n.event)).toEqual([
        { kind: "newJobAvailable", jobId: "job-1" },
      ]);
      expect(error).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(error.mock.calls);
      expect(logged).not.toContain(PHONE);
      expect(logged).toContain("Error");
    });
  });

  it("listFor（含分页）/ findFor / unreadCount / markRead 转发给内层", async () => {
    const h = make();
    await h.notifier.publish("u1", { kind: "newJobAvailable", jobId: "job-1" });
    await h.notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-2" });

    expect((await h.notifier.listFor("u1", { limit: 50 })).map((n) => n.event)).toEqual([
      { kind: "jobGrabbed", jobId: "job-2" },
      { kind: "newJobAvailable", jobId: "job-1" },
    ]);
    // 分页参数原样转发：limit 1 只拿最新一条
    expect((await h.notifier.listFor("u1", { limit: 1 })).map((n) => n.event)).toEqual([
      { kind: "jobGrabbed", jobId: "job-2" },
    ]);
    // before 也原样转发：从最新一条往后翻，只剩更早的那条
    const latest = (await h.notifier.listFor("u1", { limit: 1 }))[0];
    expect(
      (await h.notifier.listFor("u1", { limit: 50, before: latest.id })).map((n) => n.event),
    ).toEqual([{ kind: "newJobAvailable", jobId: "job-1" }]);
    expect(await h.notifier.unreadCount("u1")).toBe(2);

    // listPageFor 也原样转发（#992）：limit 1 有下页时给 nextCursor，
    // 用它翻到更早的那条
    const head = await h.notifier.listPageFor("u1", { limit: 1 });
    expect(head.items.map((n) => n.event)).toEqual([
      { kind: "jobGrabbed", jobId: "job-2" },
    ]);
    expect(head.nextCursor).toBe(latest.id);
    const tail = await h.notifier.listPageFor("u1", {
      limit: 1,
      before: head.nextCursor ?? undefined,
    });
    expect(tail.items.map((n) => n.event)).toEqual([
      { kind: "newJobAvailable", jobId: "job-1" },
    ]);
    expect(tail.nextCursor).toBeNull();

    const newer = (await h.notifier.listFor("u1", { limit: 1 }))[0];
    expect(await h.notifier.markRead("u1", newer.id)).toBe(true);
    expect(await h.notifier.unreadCount("u1")).toBe(1);

    const found = await h.notifier.findFor("u1", newer.id);
    expect(found?.event).toEqual({ kind: "jobGrabbed", jobId: "job-2" });
    expect(found?.readAt).toBeInstanceOf(Date);
    expect(await h.notifier.findFor("u2", newer.id)).toBeUndefined();
    expect(await h.notifier.findFor("u1", "no-such-id")).toBeUndefined();
  });
});
