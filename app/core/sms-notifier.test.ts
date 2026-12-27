// 短信渠道的组合 Notifier（#647、#1178、#1952）：newJobAvailable、
// evidenceRejected 与 autoGrabbed 事件站内照常写入、再按收件人语言发固定
// 文案的短信（evidenceRejected 与 autoGrabbed 遵守免打扰时段与
// dailySmsLimit === 0，不计入每日次数）；其他事件只走站内；
// 短信侧任何失败（用户不存在、手机号为空、读偏好/时钟/渠道抛错）不拖垮站内通知。
import { afterEach, describe, expect, it, vi } from "vitest";

import { localDayKey } from "../i18n/datetime";
import { findTermHits } from "../i18n/terms";
import {
  FakeClock,
  FakeNotifier,
  FakeSmsSender,
  InMemoryRepository,
} from "./fakes";
import type { SmsSender, WorkerProfile } from "./ports";
import { SmsNotifier } from "./sms-notifier";

// 固定文案的预期值：不带链接，不含 Job 标题、打回原因、地址、电话（#16 / #1178）。
const EN = "A new job is available to grab. Open Worko to check details.";
const ZH_CN = "有新的工单可以抢啦，打开 Worko 查看详情。";
const EVIDENCE_REJECTED_EN =
  "Your completion evidence was rejected. Open Worko to check details.";
const EVIDENCE_REJECTED_ZH_CN = "你提交的完工凭证已被打回，打开 Worko 查看详情。";
const AUTO_GRABBED_EN =
  "Your Auto-Grab Rule grabbed a job for you. Open Worko to check details.";
const AUTO_GRABBED_ZH_CN =
  "你的 Auto-Grab Rule 已为你抢到工单，打开 Worko 查看详情。";

// 2026-12-08T08:00:00Z = Pacific/Auckland 21:00（夏令时 UTC+13，照 new-job-push.test.ts）。
const NOW = new Date("2026-12-08T08:00:00.000Z");

const PHONE = "+64210000002";

function baseProfile(overrides: Partial<WorkerProfile> = {}): WorkerProfile {
  return {
    userId: "worker-1",
    homeSuburb: "Mount Eden",
    homeCity: "Auckland",
    radiusKm: 15,
    categoryIds: ["plumbing"],
    equipment: ["ute", "trailer", "car"],
    ...overrides,
  };
}

function make(now: Date = NOW) {
  const inner = new FakeNotifier();
  const sms = new FakeSmsSender();
  const repo = new InMemoryRepository();
  const clock = new FakeClock(now);
  const notifier = new SmsNotifier({ inner, sms, users: repo, clock });
  return { inner, sms, repo, clock, notifier };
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

    it("不重复校验 WorkerProfile（免打扰与上限由 pushNewJob 筛选，#1178）", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });
      // 即使资料设了免打扰（命中 21:00）且每日上限为 0，newJobAvailable 也不再拦截
      await h.repo.saveWorkerProfile(
        baseProfile({
          userId: "worker-1",
          quietStart: "21:00",
          quietEnd: "23:00",
          dailySmsLimit: 0,
        }),
      );
      const getProfile = vi.spyOn(h.repo, "getWorkerProfile");

      await h.notifier.publish("worker-1", {
        kind: "newJobAvailable",
        jobId: "job-1",
      });

      expect(h.sms.sent).toEqual([{ phone: PHONE, message: EN }]);
      expect(getProfile).not.toHaveBeenCalled();
    });
  });

  describe("evidenceRejected：站内 + 按偏好发短信（#1178）", () => {
    it.each([
      ["en", false, EVIDENCE_REJECTED_EN],
      ["en", true, EVIDENCE_REJECTED_EN],
      ["zh-CN", false, EVIDENCE_REJECTED_ZH_CN],
      ["zh-CN", true, EVIDENCE_REJECTED_ZH_CN],
    ] as const)(
      "用户语言 %s、disputed=%s、没有 profile：只给该工人发一条固定文案短信，内层收到同一事件",
      async (lang, disputed, message) => {
        const h = make();
        await h.repo.createUser({
          id: "requester-1",
          phone: "+64210000001",
          role: "requester",
          lang,
        });
        await h.repo.createUser({
          id: "worker-1",
          phone: PHONE,
          role: "worker",
          lang,
        });
        await h.repo.createUser({
          id: "worker-2",
          phone: "+64210000003",
          role: "worker",
          lang,
        });

        await h.notifier.publish("worker-1", {
          kind: "evidenceRejected",
          jobId: "job-1",
          assignmentId: "a-1",
          disputed,
        });

        expect(h.sms.sent).toEqual([{ phone: PHONE, message }]);
        expect(
          h.inner.items.map((n) => ({ userId: n.userId, event: n.event })),
        ).toEqual([
          {
            userId: "worker-1",
            event: {
              kind: "evidenceRejected",
              jobId: "job-1",
              assignmentId: "a-1",
              disputed,
            },
          },
        ]);
      },
    );

    it("lang 未设置：缺省英文文案", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
      });

      await h.notifier.publish("worker-1", {
        kind: "evidenceRejected",
        jobId: "job-1",
        assignmentId: "a-1",
        disputed: false,
      });

      expect(h.sms.sent).toEqual([
        { phone: PHONE, message: EVIDENCE_REJECTED_EN },
      ]);
    });

    it("正文是固定文案：不含 jobId / assignmentId / 原因 / 地址 / 电话，zh-CN 遵守 #1115 译名表", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-en",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });
      await h.repo.createUser({
        id: "worker-zh",
        phone: "+64210000003",
        role: "worker",
        lang: "zh-CN",
      });

      await h.notifier.publish("worker-en", {
        kind: "evidenceRejected",
        jobId: "job-secret-address",
        assignmentId: "asg-secret-reason",
        disputed: false,
      });
      await h.notifier.publish("worker-zh", {
        kind: "evidenceRejected",
        jobId: "job-secret-address",
        assignmentId: "asg-secret-reason",
        disputed: true,
      });

      expect(h.sms.sent.map((sent) => sent.message)).toEqual([
        EVIDENCE_REJECTED_EN,
        EVIDENCE_REJECTED_ZH_CN,
      ]);
      for (const msg of h.sms.sent.map((sent) => sent.message)) {
        expect(msg).not.toContain("job-secret-address");
        expect(msg).not.toContain("asg-secret-reason");
        expect(msg).not.toContain(PHONE);
        expect(msg).not.toContain("+64210000003");
        expect(msg).not.toMatch(/https?:\/\//i);
      }
      // terms.test.ts 只扫 i18n 字典，扫不到这里的常量：补扫 zh-CN 短信
      expect(findTermHits({ sms: EVIDENCE_REJECTED_ZH_CN })).toEqual([]);
    });

    it("有 profile 但没设免打扰和每日上限：照发短信", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });
      await h.repo.saveWorkerProfile(baseProfile({ userId: "worker-1" }));

      await h.notifier.publish("worker-1", {
        kind: "evidenceRejected",
        jobId: "job-1",
        assignmentId: "a-1",
        disputed: false,
      });

      expect(h.sms.sent).toEqual([
        { phone: PHONE, message: EVIDENCE_REJECTED_EN },
      ]);
      expect(h.inner.items).toHaveLength(1);
    });

    it("免打扰时段内不发短信且出时段后不补发，站内通知照发；时段外照发（含跨午夜与 [start, end) 边界）", async () => {
      // 同日免打扰：NOW 是 Auckland 21:00，命中 21:00–23:00 开始边界
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });
      await h.repo.saveWorkerProfile(
        baseProfile({
          userId: "worker-1",
          quietStart: "21:00",
          quietEnd: "23:00",
        }),
      );

      await h.notifier.publish("worker-1", {
        kind: "evidenceRejected",
        jobId: "job-1",
        assignmentId: "a-1",
        disputed: false,
      });

      expect(h.sms.sent).toEqual([]);
      expect(h.inner.items).toHaveLength(1);
      // 推进时钟离开免打扰时段（到 00:00），不会自动补发
      h.clock.advance(3 * 3_600_000);
      expect(h.sms.sent).toEqual([]);

      // 跨午夜免打扰 22:00–07:00
      const h2 = make();
      await h2.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });
      await h2.repo.saveWorkerProfile(
        baseProfile({
          userId: "worker-1",
          quietStart: "22:00",
          quietEnd: "07:00",
        }),
      );

      // 21:00：时段外，照发
      await h2.notifier.publish("worker-1", {
        kind: "evidenceRejected",
        jobId: "job-1",
        assignmentId: "a-1",
        disputed: false,
      });
      expect(h2.sms.sent).toHaveLength(1);

      // 22:00：开始边界，含头，不发
      h2.clock.advance(1 * 3_600_000);
      await h2.notifier.publish("worker-1", {
        kind: "evidenceRejected",
        jobId: "job-2",
        assignmentId: "a-2",
        disputed: false,
      });
      expect(h2.sms.sent).toHaveLength(1);

      // 06:59：跨午夜后仍在时段内，不发
      h2.clock.advance(8 * 3_600_000 + 59 * 60_000);
      await h2.notifier.publish("worker-1", {
        kind: "evidenceRejected",
        jobId: "job-3",
        assignmentId: "a-3",
        disputed: false,
      });
      expect(h2.sms.sent).toHaveLength(1);

      // 07:00：结束边界，不含尾，照发
      h2.clock.advance(60_000);
      await h2.notifier.publish("worker-1", {
        kind: "evidenceRejected",
        jobId: "job-4",
        assignmentId: "a-4",
        disputed: true,
      });
      expect(h2.sms.sent).toHaveLength(2);
      expect(h2.inner.items).toHaveLength(4);
    });

    it("dailySmsLimit 为 0 时不发短信，站内通知照发，且不调用 claimJobPush", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });
      await h.repo.saveWorkerProfile(
        baseProfile({ userId: "worker-1", dailySmsLimit: 0 }),
      );
      const originalClaim = h.repo.claimJobPush.bind(h.repo);
      let claimCalls = 0;
      h.repo.claimJobPush = async (input) => {
        claimCalls += 1;
        return originalClaim(input);
      };

      await h.notifier.publish("worker-1", {
        kind: "evidenceRejected",
        jobId: "job-1",
        assignmentId: "a-1",
        disputed: false,
      });

      expect(h.sms.sent).toEqual([]);
      expect(h.inner.items.map((n) => n.event)).toEqual([
        {
          kind: "evidenceRejected",
          jobId: "job-1",
          assignmentId: "a-1",
          disputed: false,
        },
      ]);
      expect(claimCalls).toBe(0);
    });

    it("dailySmsLimit 为正数（如 1）时照发、不计入也不占用每日次数，且不调用 claimJobPush", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });
      await h.repo.saveWorkerProfile(
        baseProfile({ userId: "worker-1", dailySmsLimit: 1 }),
      );
      const originalClaim = h.repo.claimJobPush.bind(h.repo);
      let claimCalls = 0;
      h.repo.claimJobPush = async (input) => {
        claimCalls += 1;
        return originalClaim(input);
      };

      // 先发一次打回短信：照发，且不调 claimJobPush
      await h.notifier.publish("worker-1", {
        kind: "evidenceRejected",
        jobId: "job-1",
        assignmentId: "a-1",
        disputed: false,
      });
      expect(h.sms.sent).toHaveLength(1);
      expect(claimCalls).toBe(0);

      // 每日 1 次的新单推送配额未被占用：仍能抢占 1 次，第 2 次满额被拒
      const dayKey = localDayKey(NOW);
      expect(
        await originalClaim({
          jobId: "job-push-1",
          workerId: "worker-1",
          dayKey,
          sentAt: NOW,
          dailyLimit: 1,
        }),
      ).toBe(true);
      expect(
        await originalClaim({
          jobId: "job-push-2",
          workerId: "worker-1",
          dayKey,
          sentAt: NOW,
          dailyLimit: 1,
        }),
      ).toBe(false);

      // 每日新单推送已满额时，打回短信仍照发且不调用 claimJobPush
      await h.notifier.publish("worker-1", {
        kind: "evidenceRejected",
        jobId: "job-1",
        assignmentId: "a-1",
        disputed: true,
      });
      expect(h.sms.sent).toHaveLength(2);
      expect(claimCalls).toBe(0);
    });
  });

  describe("autoGrabbed：站内 + 按偏好发短信（#1952）", () => {
    it.each([
      ["en", AUTO_GRABBED_EN],
      ["zh-CN", AUTO_GRABBED_ZH_CN],
    ] as const)("用户语言 %s：短信发对应文案，内层收到同一事件", async (lang, message) => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang,
      });

      await h.notifier.publish("worker-1", {
        kind: "autoGrabbed",
        jobId: "job-1",
        assignmentId: "a-1",
      });

      expect(h.sms.sent).toEqual([{ phone: PHONE, message }]);
      expect(
        h.inner.items.map((n) => ({ userId: n.userId, event: n.event })),
      ).toEqual([
        {
          userId: "worker-1",
          event: { kind: "autoGrabbed", jobId: "job-1", assignmentId: "a-1" },
        },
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
        kind: "autoGrabbed",
        jobId: "job-1",
        assignmentId: "a-1",
      });

      expect(h.sms.sent).toEqual([
        { phone: PHONE, message: AUTO_GRABBED_EN },
      ]);
    });

    it("正文是固定文案：不含 jobId / assignmentId / 价格 / 地址 / 电话 / 链接，zh-CN 遵守 #1115 译名表", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-en",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });
      await h.repo.createUser({
        id: "worker-zh",
        phone: "+64210000003",
        role: "worker",
        lang: "zh-CN",
      });

      await h.notifier.publish("worker-en", {
        kind: "autoGrabbed",
        jobId: "job-secret-address-price-199",
        assignmentId: "asg-secret",
      });
      await h.notifier.publish("worker-zh", {
        kind: "autoGrabbed",
        jobId: "job-secret-address-price-199",
        assignmentId: "asg-secret",
      });

      expect(h.sms.sent.map((sent) => sent.message)).toEqual([
        AUTO_GRABBED_EN,
        AUTO_GRABBED_ZH_CN,
      ]);
      for (const msg of h.sms.sent.map((sent) => sent.message)) {
        expect(msg).not.toContain("job-secret-address-price-199");
        expect(msg).not.toContain("asg-secret");
        expect(msg).not.toContain("199");
        expect(msg).not.toContain(PHONE);
        expect(msg).not.toContain("+64210000003");
        expect(msg).not.toMatch(/https?:\/\//i);
      }
      // terms.test.ts 只扫 i18n 字典，扫不到这里的常量：补扫 zh-CN 短信
      expect(findTermHits({ sms: AUTO_GRABBED_ZH_CN })).toEqual([]);
    });

    it("免打扰时段内不发短信且出时段后不补发，站内通知照发；时段外照发", async () => {
      // 同日免打扰：NOW 是 Auckland 21:00，命中 21:00–23:00 开始边界
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });
      await h.repo.saveWorkerProfile(
        baseProfile({
          userId: "worker-1",
          quietStart: "21:00",
          quietEnd: "23:00",
        }),
      );

      await h.notifier.publish("worker-1", {
        kind: "autoGrabbed",
        jobId: "job-1",
        assignmentId: "a-1",
      });

      expect(h.sms.sent).toEqual([]);
      expect(h.inner.items).toHaveLength(1);
      // 推进时钟离开免打扰时段，不会自动补发
      h.clock.advance(3 * 3_600_000);
      expect(h.sms.sent).toEqual([]);

      // 时段外（Auckland 20:00）照发
      const h2 = make(new Date("2026-12-08T07:00:00.000Z"));
      await h2.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });
      await h2.repo.saveWorkerProfile(
        baseProfile({
          userId: "worker-1",
          quietStart: "21:00",
          quietEnd: "23:00",
        }),
      );

      await h2.notifier.publish("worker-1", {
        kind: "autoGrabbed",
        jobId: "job-2",
        assignmentId: "a-2",
      });

      expect(h2.sms.sent).toEqual([
        { phone: PHONE, message: AUTO_GRABBED_EN },
      ]);
      expect(h2.inner.items).toHaveLength(1);
    });

    it("dailySmsLimit 为 0 时不发短信，站内通知照发，且不调用 claimJobPush", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });
      await h.repo.saveWorkerProfile(
        baseProfile({ userId: "worker-1", dailySmsLimit: 0 }),
      );
      const originalClaim = h.repo.claimJobPush.bind(h.repo);
      let claimCalls = 0;
      h.repo.claimJobPush = async (input) => {
        claimCalls += 1;
        return originalClaim(input);
      };

      await h.notifier.publish("worker-1", {
        kind: "autoGrabbed",
        jobId: "job-1",
        assignmentId: "a-1",
      });

      expect(h.sms.sent).toEqual([]);
      expect(h.inner.items.map((n) => n.event)).toEqual([
        { kind: "autoGrabbed", jobId: "job-1", assignmentId: "a-1" },
      ]);
      expect(claimCalls).toBe(0);
    });

    it("没有手机号：不发短信，站内通知照写", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: "",
        role: "worker",
        lang: "en",
      });

      await expect(
        h.notifier.publish("worker-1", {
          kind: "autoGrabbed",
          jobId: "job-1",
          assignmentId: "a-1",
        }),
      ).resolves.toBeUndefined();

      expect(h.sms.sent).toEqual([]);
      expect(h.inner.items.map((n) => n.event)).toEqual([
        { kind: "autoGrabbed", jobId: "job-1", assignmentId: "a-1" },
      ]);
    });

    it("autoGrabPaused 只写站内通知，sendSms 调用 0 次", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });

      await h.notifier.publish("worker-1", { kind: "autoGrabPaused" });

      expect(h.sms.sent).toEqual([]);
      expect(h.inner.items.map((n) => ({ userId: n.userId, event: n.event }))).toEqual([
        { userId: "worker-1", event: { kind: "autoGrabPaused" } },
      ]);
    });

    // Ban 的两个 kind（#2011）不发短信：理由、到期日在「我的」页显示，
    // 短信文本会离开平台（#27 的红线），白名单不加入。
    it("workerBanned 只写站内通知，sendSms 调用 0 次", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });

      await h.notifier.publish("worker-1", { kind: "workerBanned" });

      expect(h.sms.sent).toEqual([]);
      expect(h.inner.items.map((n) => ({ userId: n.userId, event: n.event }))).toEqual([
        { userId: "worker-1", event: { kind: "workerBanned" } },
      ]);
    });

    it("workerUnbanned 只写站内通知，sendSms 调用 0 次", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });

      await h.notifier.publish("worker-1", { kind: "workerUnbanned" });

      expect(h.sms.sent).toEqual([]);
      expect(h.inner.items.map((n) => ({ userId: n.userId, event: n.event }))).toEqual([
        { userId: "worker-1", event: { kind: "workerUnbanned" } },
      ]);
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
      // #1809 起 chatMessage 带 jobId，仍然不发短信
      jobId: "job-1",
    });
    // #1778 的六个新 kind：只写站内通知，不发短信（触发点由后续子票接，
    // 短信白名单只有 newJobAvailable、evidenceRejected 与 #1952 的
    // autoGrabbed；autoGrabPaused 在上面 autoGrabbed 的 describe 里）。
    await h.notifier.publish("requester-1", {
      kind: "variationProposed",
      jobId: "job-1",
      assignmentId: "a-1",
    });
    await h.notifier.publish("worker-1", {
      kind: "variationResponded",
      jobId: "job-1",
      assignmentId: "a-1",
      approved: true,
    });
    // #1780：拒绝（approved: false）同样只写站内通知，不发短信
    await h.notifier.publish("worker-1", {
      kind: "variationResponded",
      jobId: "job-1",
      assignmentId: "a-1",
      approved: false,
    });
    await h.notifier.publish("requester-1", {
      kind: "disputeOpened",
      jobId: "job-1",
      assignmentId: "a-1",
    });
    await h.notifier.publish("requester-1", {
      kind: "disputeResolved",
      jobId: "job-1",
      assignmentId: "a-1",
    });
    await h.notifier.publish("worker-1", {
      kind: "credentialReviewed",
      credentialId: "cred-1",
      verified: false,
    });
    await h.notifier.publish("requester-1", {
      kind: "assignmentAbandoned",
      jobId: "job-1",
      assignmentId: "a-1",
    });
    // #1825 的开始后放弃：同样只写站内通知，不发短信（白名单不变）。
    await h.notifier.publish("requester-1", {
      kind: "assignmentAbandonedExpired",
      jobId: "job-1",
      assignmentId: "a-1",
    });

    expect(h.sms.sent).toEqual([]);
    expect(h.inner.items).toHaveLength(12);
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
      const notifier = new SmsNotifier({
        inner: h.inner,
        sms,
        users: h.repo,
        clock: h.clock,
      });

      await expect(
        notifier.publish("worker-1", { kind: "newJobAvailable", jobId: "job-1" }),
      ).resolves.toBeUndefined();

      expect(h.inner.items.map((n) => n.event)).toEqual([
        { kind: "newJobAvailable", jobId: "job-1" },
      ]);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0]).toEqual([
        "newJobAvailable sms failed for job job-1: Error",
      ]);
      const logged = JSON.stringify(error.mock.calls);
      expect(logged).not.toContain(PHONE);
    });

    it("sendSms 抛带 AWS Reason 的 SmsSendError：日志带上 Reason 枚举，仍不写手机号和 message", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
      });
      const error = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      // core 不能 import 适配器：按 name 伪造同形状的错误（helper 按
      // name 判定）。message 里故意放手机号，断言日志没把它带出去。
      const sms: SmsSender = {
        sendSms: async () => {
          throw Object.assign(
            new Error(`ConflictException ${PHONE} code 123456`),
            {
              name: "SmsSendError",
              reason: "MONTHLY_SPEND_LIMIT_REACHED_FOR_TEXT",
            },
          );
        },
      };
      const notifier = new SmsNotifier({
        inner: h.inner,
        sms,
        users: h.repo,
        clock: h.clock,
      });

      await expect(
        notifier.publish("worker-1", { kind: "newJobAvailable", jobId: "job-1" }),
      ).resolves.toBeUndefined();

      expect(h.inner.items.map((n) => n.event)).toEqual([
        { kind: "newJobAvailable", jobId: "job-1" },
      ]);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0]).toEqual([
        "newJobAvailable sms failed for job job-1: SmsSendError (MONTHLY_SPEND_LIMIT_REACHED_FOR_TEXT)",
      ]);
      const logged = JSON.stringify(error.mock.calls);
      expect(logged).not.toContain(PHONE);
    });

    it("evidenceRejected 手机号为空 / 用户不存在：跳过短信，publish 不抛错，站内通知仍写入", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-empty",
        phone: "",
        role: "worker",
      });

      await expect(
        h.notifier.publish("worker-empty", {
          kind: "evidenceRejected",
          jobId: "job-1",
          assignmentId: "a-1",
          disputed: false,
        }),
      ).resolves.toBeUndefined();
      await expect(
        h.notifier.publish("worker-nobody", {
          kind: "evidenceRejected",
          jobId: "job-1",
          assignmentId: "a-2",
          disputed: true,
        }),
      ).resolves.toBeUndefined();

      expect(h.sms.sent).toEqual([]);
      expect(h.inner.items).toHaveLength(2);
    });

    it("evidenceRejected sendSms 抛错：publish 不抛错，站内照常写入，日志只写 kind、assignmentId 与错误名", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
      });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const sms: SmsSender = {
        sendSms: async () => {
          throw new Error(`gateway rejected ${PHONE}`);
        },
      };
      const notifier = new SmsNotifier({
        inner: h.inner,
        sms,
        users: h.repo,
        clock: h.clock,
      });

      await expect(
        notifier.publish("worker-1", {
          kind: "evidenceRejected",
          jobId: "job-1",
          assignmentId: "a-1",
          disputed: false,
        }),
      ).resolves.toBeUndefined();

      expect(h.inner.items.map((n) => n.event)).toEqual([
        {
          kind: "evidenceRejected",
          jobId: "job-1",
          assignmentId: "a-1",
          disputed: false,
        },
      ]);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0]).toEqual([
        "evidenceRejected sms failed for assignment a-1: Error",
      ]);
      expect(JSON.stringify(error.mock.calls)).not.toContain(PHONE);
    });

    it("autoGrabbed sendSms 抛错：publish 不抛错，站内照常写入，日志写 kind、assignmentId 与错误名", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
        lang: "en",
      });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const sms: SmsSender = {
        sendSms: async () => {
          throw new Error(`gateway rejected ${PHONE}`);
        },
      };
      const notifier = new SmsNotifier({
        inner: h.inner,
        sms,
        users: h.repo,
        clock: h.clock,
      });

      await expect(
        notifier.publish("worker-1", {
          kind: "autoGrabbed",
          jobId: "job-1",
          assignmentId: "a-1",
        }),
      ).resolves.toBeUndefined();

      expect(h.inner.items.map((n) => n.event)).toEqual([
        { kind: "autoGrabbed", jobId: "job-1", assignmentId: "a-1" },
      ]);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0]).toEqual([
        "autoGrabbed sms failed for assignment a-1: Error",
      ]);
      expect(JSON.stringify(error.mock.calls)).not.toContain(PHONE);
    });

    it("evidenceRejected 读 profile 或时钟抛错：publish 不抛错，站内照常写入，不发短信", async () => {
      const h = make();
      await h.repo.createUser({
        id: "worker-1",
        phone: PHONE,
        role: "worker",
      });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(h.repo, "getWorkerProfile").mockRejectedValueOnce(
        new Error(`db leak ${PHONE}`),
      );

      await expect(
        h.notifier.publish("worker-1", {
          kind: "evidenceRejected",
          jobId: "job-1",
          assignmentId: "a-profile",
          disputed: false,
        }),
      ).resolves.toBeUndefined();

      expect(h.sms.sent).toEqual([]);
      expect(h.inner.items).toHaveLength(1);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0]).toEqual([
        "evidenceRejected sms failed for assignment a-profile: Error",
      ]);
      expect(JSON.stringify(error.mock.calls)).not.toContain(PHONE);

      vi.spyOn(h.clock, "now").mockImplementationOnce(() => {
        throw new RangeError(`clock leak ${PHONE}`);
      });

      await expect(
        h.notifier.publish("worker-1", {
          kind: "evidenceRejected",
          jobId: "job-1",
          assignmentId: "a-clock",
          disputed: true,
        }),
      ).resolves.toBeUndefined();

      expect(h.sms.sent).toEqual([]);
      expect(h.inner.items).toHaveLength(2);
      expect(error).toHaveBeenCalledTimes(2);
      expect(error.mock.calls[1]).toEqual([
        "evidenceRejected sms failed for assignment a-clock: RangeError",
      ]);
      expect(JSON.stringify(error.mock.calls)).not.toContain(PHONE);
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

describe("SmsNotifier deferUntilCommit（#3237）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("传了 deferUntilCommit：publish 不直接发短信，sendSms 交给回调队列，站内通知照常写", async () => {
    const inner = new FakeNotifier();
    const sms = new FakeSmsSender();
    const repo = new InMemoryRepository();
    const deferred: Array<() => Promise<void>> = [];
    const notifier = new SmsNotifier({
      inner,
      sms,
      users: repo,
      clock: new FakeClock(NOW),
      deferUntilCommit: (fn) => {
        deferred.push(fn);
      },
    });
    await repo.createUser({ id: "worker-1", phone: PHONE, role: "worker" });

    await notifier.publish("worker-1", {
      kind: "newJobAvailable",
      jobId: "job-1",
    });

    // publish 返回时短信还没发；提交后回调执行了才发
    expect(sms.sent).toHaveLength(0);
    expect(deferred).toHaveLength(1);
    await deferred[0]!();
    expect(sms.sent).toEqual([{ phone: PHONE, message: EN }]);
    // 站内通知不进回调：publish 里照常已写入
    expect(inner.items.map((n) => n.event)).toEqual([
      { kind: "newJobAvailable", jobId: "job-1" },
    ]);
  });

  it("deferUntilCommit 立即执行并返回 Promise（不在环境事务里）：publish 等短信发完才 resolve", async () => {
    // 真异步的短信渠道：先让出 10ms 再记录，fire-and-forget 时 publish
    // 返回那一刻 sent 还是空的
    const sent: Array<{ phone: string; message: string }> = [];
    const sms: SmsSender = {
      sendSms: async (phone, message) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        sent.push({ phone, message });
      },
    };
    const repo = new InMemoryRepository();
    const notifier = new SmsNotifier({
      inner: new FakeNotifier(),
      sms,
      users: repo,
      clock: new FakeClock(NOW),
      deferUntilCommit: (fn) => fn(),
    });
    await repo.createUser({ id: "worker-1", phone: PHONE, role: "worker" });

    await notifier.publish("worker-1", {
      kind: "newJobAvailable",
      jobId: "job-1",
    });

    expect(sent).toEqual([{ phone: PHONE, message: EN }]);
  });
});
