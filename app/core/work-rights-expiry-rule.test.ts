import { describe, expect, it, vi } from "vitest";

import { localDayKey } from "../i18n/datetime";
import {
  IDENTITY_EXPIRED_ON,
  IDENTITY_VALID_UNTIL,
  seedIdentityRecord,
} from "../test/identity-fixtures";
import { FakeNotifier } from "./fakes/messaging";
import { InMemoryIdentityVerificationStore } from "./identity-verification";
import { workRightsExpiryRule } from "./work-rights-expiry-rule";

/**
 * 签证到期通知规则的规则单测（#2759）：InMemory 存储与 FakeNotifier。
 * 候选查询与已通知标记的契约用例在 identity-verification-contract.ts；
 * 这里锁规则流程本身：payload 口径、到期日边界（当天不算过期）、发送
 * 与写标记的顺序（发送失败不写标记）、失败隔离与日志口径。
 */

/** 6 月是 NZST（UTC+12）：02:00Z 的奥克兰当地日仍是同一天。 */
const NOW = new Date("2026-06-02T02:00:00.000Z");
/** 与规则同一来源的「今天」（新西兰当地日）。 */
const TODAY = localDayKey(NOW);

/** 给 Worker 造一条当前 verified 的开放工签记录，签证到期日可指定。 */
async function seedVisa(
  store: InMemoryIdentityVerificationStore,
  workerId: string,
  visaExpiresOn: string,
): Promise<void> {
  await seedIdentityRecord(store, workerId, "verified", IDENTITY_VALID_UNTIL, {
    type: "open_work_visa",
    visaExpiresOn,
  });
}

describe("workRightsExpiryRule", () => {
  it("到期日早于今天的当前 verified 开放工签记录：发一条 workRightsExpired，payload 恰为 { kind, visaExpiresOn }，写已通知标记", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const notifier = new FakeNotifier();
    await seedVisa(store, "worker-1", IDENTITY_EXPIRED_ON);

    await workRightsExpiryRule({ store, notifier })(NOW);

    expect(notifier.items).toHaveLength(1);
    expect(notifier.items[0]?.userId).toBe("worker-1");
    // 白名单挑字段（#1053）：多余字段不进事件，payload 恰为两项。
    expect(notifier.items[0]?.event).toEqual({
      kind: "workRightsExpired",
      visaExpiresOn: IDENTITY_EXPIRED_ON,
    });
    expect((await store.latestFor("worker-1"))?.workRightsExpiryNotifiedAt?.getTime()).toBe(
      NOW.getTime(),
    );
  });

  it("到期当天不发（与 currentWorkRights 同口径）；公民与居民签证不发；都不写标记", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const notifier = new FakeNotifier();
    await seedVisa(store, "worker-1", TODAY);
    await seedIdentityRecord(store, "worker-2", "verified", IDENTITY_VALID_UNTIL, {
      type: "citizen",
    });
    await seedIdentityRecord(store, "worker-3", "verified", IDENTITY_VALID_UNTIL, {
      type: "resident_visa",
    });

    await workRightsExpiryRule({ store, notifier })(NOW);

    expect(notifier.items).toHaveLength(0);
    for (const workerId of ["worker-1", "worker-2", "worker-3"]) {
      expect(
        (await store.latestFor(workerId))?.workRightsExpiryNotifiedAt,
      ).toBeUndefined();
    }
  });

  it("重复运行不重复发", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const notifier = new FakeNotifier();
    await seedVisa(store, "worker-1", IDENTITY_EXPIRED_ON);

    await workRightsExpiryRule({ store, notifier })(NOW);
    await workRightsExpiryRule({ store, notifier })(NOW);

    expect(notifier.items).toHaveLength(1);
  });

  it("重新提交并通过后的新记录过期时再发一次", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const notifier = new FakeNotifier();
    await seedVisa(store, "worker-1", IDENTITY_EXPIRED_ON);
    await workRightsExpiryRule({ store, notifier })(NOW);

    // 新通过记录的签证到期日也已过：这条记录是新的「当前 verified」，
    // 再发一次，payload 带新记录的到期日。
    await seedVisa(store, "worker-1", "2005-06-30");
    await workRightsExpiryRule({ store, notifier })(NOW);

    expect(notifier.items).toHaveLength(2);
    expect(notifier.items[1]?.event).toEqual({
      kind: "workRightsExpired",
      visaExpiresOn: "2005-06-30",
    });
  });

  it("过期后 currentWorkRights 不含该 Worker：规则跑过之后门槛仍挡（读时判定，#2756）", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const notifier = new FakeNotifier();
    await seedVisa(store, "worker-1", IDENTITY_EXPIRED_ON);
    await seedIdentityRecord(store, "worker-2", "verified", IDENTITY_VALID_UNTIL, {
      type: "citizen",
    });

    const before = await store.currentWorkRights(["worker-1", "worker-2"], TODAY);
    expect(before.has("worker-1")).toBe(false);
    expect(before.has("worker-2")).toBe(true);

    await workRightsExpiryRule({ store, notifier })(NOW);

    const after = await store.currentWorkRights(["worker-1", "worker-2"], TODAY);
    expect(after.has("worker-1")).toBe(false);
    expect(after.has("worker-2")).toBe(true);
  });

  it("多个 Worker 到期：候选查询只调一次（查库次数不随 Worker 数增长），每个 Worker 各发一条", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const notifier = new FakeNotifier();
    await seedVisa(store, "worker-1", IDENTITY_EXPIRED_ON);
    await seedVisa(store, "worker-2", IDENTITY_EXPIRED_ON);
    await seedVisa(store, "worker-3", IDENTITY_EXPIRED_ON);
    const querySpy = vi.spyOn(store, "expiredWorkRightsToNotify");

    await workRightsExpiryRule({ store, notifier })(NOW);

    expect(querySpy).toHaveBeenCalledTimes(1);
    expect(notifier.items).toHaveLength(3);
    expect(notifier.items.map((item) => item.userId)).toEqual([
      "worker-1",
      "worker-2",
      "worker-3",
    ]);
  });

  it("单个 Worker 发送失败只记日志：其他 Worker 照发，失败者不写标记、下一轮重试", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const notifier = new FakeNotifier();
    await seedVisa(store, "worker-1", IDENTITY_EXPIRED_ON);
    await seedVisa(store, "worker-2", IDENTITY_EXPIRED_ON);
    await seedVisa(store, "worker-3", IDENTITY_EXPIRED_ON);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const realPublish = notifier.publish.bind(notifier);
    const publishSpy = vi
      .spyOn(notifier, "publish")
      .mockImplementation(async (userId, event) => {
        if (userId === "worker-1") throw new TypeError("boom");
        await realPublish(userId, event);
      });

    try {
      await workRightsExpiryRule({ store, notifier })(NOW);
    } finally {
      publishSpy.mockRestore();
    }

    // 其他两个 Worker 照发并写标记；失败者没有通知、没有标记。
    expect(notifier.items.map((item) => item.userId)).toEqual([
      "worker-2",
      "worker-3",
    ]);
    expect((await store.latestFor("worker-2"))?.workRightsExpiryNotifiedAt?.getTime()).toBe(
      NOW.getTime(),
    );
    expect((await store.latestFor("worker-3"))?.workRightsExpiryNotifiedAt?.getTime()).toBe(
      NOW.getTime(),
    );
    expect(
      (await store.latestFor("worker-1"))?.workRightsExpiryNotifiedAt,
    ).toBeUndefined();

    // 日志：恰好一次，固定文案只有 workerId 与错误类型，没有到期日和 message。
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "workRightsExpiryRule: notify failed for worker worker-1: TypeError",
    );
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain(IDENTITY_EXPIRED_ON);
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain("boom");

    // 下一轮重试成功：worker-1 补上通知与标记，没有新的失败日志。
    await workRightsExpiryRule({ store, notifier })(NOW);
    expect(notifier.items.map((item) => item.userId)).toEqual([
      "worker-2",
      "worker-3",
      "worker-1",
    ]);
    expect((await store.latestFor("worker-1"))?.workRightsExpiryNotifiedAt?.getTime()).toBe(
      NOW.getTime(),
    );
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it("候选查询抛错：记日志后整轮返回，不发任何通知", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const notifier = new FakeNotifier();
    await seedVisa(store, "worker-1", IDENTITY_EXPIRED_ON);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const querySpy = vi
      .spyOn(store, "expiredWorkRightsToNotify")
      .mockRejectedValue(new TypeError("boom"));

    try {
      await workRightsExpiryRule({ store, notifier })(NOW);
    } finally {
      querySpy.mockRestore();
    }

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "workRightsExpiryRule: candidate query failed: TypeError",
    );
    expect(notifier.items).toHaveLength(0);
    expect(
      (await store.latestFor("worker-1"))?.workRightsExpiryNotifiedAt,
    ).toBeUndefined();
    errorSpy.mockRestore();
  });
});
