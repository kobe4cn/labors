import { beforeEach, describe, expect, it } from "vitest";

import type { Notifier } from "./ports";

/**
 * Notifier 契约用例（#536）：同一套用例分别跑 FakeNotifier
 * （app/core/fakes.test.ts），保证「按用户读、未读数、标记已读」的
 * 行为在实现之间一致；通知箱的 PostgreSQL 持久化是后续票，落地时在
 * app/db/postgres-repository.test.ts 里跑同一套契约（照
 * repositoryContract / photoStoreContract 的先例，PG 用例只能放那个
 * 文件，见 #129）。本文件不是测试文件（名字不带 .test.），由各实现的
 * 测试文件调用。
 */

/** 每个用例拿一个干净的通知渠道：make 建实例，reset 清掉上一条用例留下的通知。 */
export interface NotifierHandle {
  notifier: Notifier;
  reset: () => Promise<void>;
}

export function notifierContract(
  name: string,
  make: () => Promise<NotifierHandle>,
): void {
  describe(name, () => {
    let notifier: Notifier;

    beforeEach(async () => {
      const handle = await make();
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

      expect((await notifier.listFor("u1")).map((n) => n.event)).toEqual([
        { kind: "evidenceSubmitted", jobId: "job-2", assignmentId: "a-2" },
        { kind: "jobGrabbed", jobId: "job-1" },
      ]);
      expect((await notifier.listFor("u2")).map((n) => n.event)).toEqual([
        { kind: "chatMessage", assignmentId: "a-1" },
      ]);
      expect(await notifier.listFor("u3")).toEqual([]);
    });

    it("newJobAvailable 事件写入后能按本人读回，其他用户看不到（#647）", async () => {
      await notifier.publish("u1", { kind: "newJobAvailable", jobId: "job-1" });
      await notifier.publish("u2", { kind: "jobGrabbed", jobId: "job-2" });

      expect((await notifier.listFor("u1")).map((n) => n.event)).toEqual([
        { kind: "newJobAvailable", jobId: "job-1" },
      ]);
      expect((await notifier.listFor("u2")).map((n) => n.event)).toEqual([
        { kind: "jobGrabbed", jobId: "job-2" },
      ]);
    });

    it("Notification 带 id、userId、event、createdAt，未读时 readAt 为 null", async () => {
      await notifier.publish("u1", { kind: "chatMessage", assignmentId: "a-1" });

      const list = await notifier.listFor("u1");
      expect(list).toHaveLength(1);
      expect(list[0]).toEqual({
        id: expect.any(String),
        userId: "u1",
        event: { kind: "chatMessage", assignmentId: "a-1" },
        createdAt: expect.any(Date),
        readAt: null,
      });
    });

    it("unreadCount 只数本人的未读", async () => {
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-2" });
      await notifier.publish("u2", { kind: "jobGrabbed", jobId: "job-3" });

      expect(await notifier.unreadCount("u1")).toBe(2);
      expect(await notifier.unreadCount("u2")).toBe(1);
      expect(await notifier.unreadCount("u3")).toBe(0);
    });

    it("markRead 自己的未读：返回 true、readAt 落时间、未读数减一", async () => {
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-2" });

      // 新的在前：第一条是 job-2
      const newer = (await notifier.listFor("u1"))[0];
      expect(await notifier.markRead("u1", newer.id)).toBe(true);
      expect(await notifier.unreadCount("u1")).toBe(1);
      const after = (await notifier.listFor("u1")).find(
        (n) => n.id === newer.id,
      );
      expect(after?.readAt).toBeInstanceOf(Date);
    });

    it("markRead 自己的已读通知再标一次：仍返回 true，未读数与 readAt 都不变", async () => {
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      const item = (await notifier.listFor("u1"))[0];
      expect(await notifier.markRead("u1", item.id)).toBe(true);
      const readAt = (await notifier.listFor("u1"))[0].readAt;

      expect(await notifier.markRead("u1", item.id)).toBe(true);
      expect(await notifier.unreadCount("u1")).toBe(0);
      expect((await notifier.listFor("u1"))[0].readAt).toEqual(readAt);
    });

    it("markRead 标别人的或不存在的 id：返回 false、不改任何数据、对方未读数不变", async () => {
      await notifier.publish("u1", { kind: "jobGrabbed", jobId: "job-1" });
      await notifier.publish("u2", { kind: "jobGrabbed", jobId: "job-2" });
      const u1Item = (await notifier.listFor("u1"))[0];

      // u2 想标 u1 的通知；u1 想标不存在的 id
      expect(await notifier.markRead("u2", u1Item.id)).toBe(false);
      expect(await notifier.markRead("u1", "no-such-id")).toBe(false);

      expect(await notifier.unreadCount("u1")).toBe(1);
      expect(await notifier.unreadCount("u2")).toBe(1);
      expect(
        (await notifier.listFor("u1")).find((n) => n.id === u1Item.id)?.readAt,
      ).toBeNull();
    });
  });
}
