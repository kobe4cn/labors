// Worker Credential 的核心规则（#494）：到期提醒与失效的卡线（照
// acceptance.test.ts 的 isReminderDue 写法）、applyForCredential /
// reviewWorkerCredential 命令、validCredentialTypeIdsFor 随时间变化，
// 以及执照号校验对共用恶意输入用例集的接线（照
// malicious-inputs.test.ts 的结构：每个校验函数一个 describe、每个
// 类别一个 it.each）。
import { describe, expect, it, vi } from "vitest";

import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  CREDENTIAL_REMINDER_DAYS,
  applyForCredential,
  credentialState,
  isCredentialValid,
  isExpiryReminderDue,
  parseLicenceNumber,
  reviewWorkerCredential,
  validCredentialTypeIdsFor,
} from "./credential";
import {
  CredentialApplyRejectedError,
  isCredentialApplyRejectedError,
} from "./credential";
import {
  FakeClock,
  FakeNotifier,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { SmsNotifier } from "./sms-notifier";
import type { TextErrorCode } from "./text-fields";
import type { WorkerCredential } from "./ports";

const NOW = new Date("2026-12-08T08:00:00.000Z");
const DAY_MS = 24 * 3600_000;

/** 一条 verified 的 Credential：缺省到期时间由用例覆盖。 */
function verifiedCredential(
  expiresAt: Date,
  typeId = "electrician",
): WorkerCredential {
  return {
    id: "wc-1",
    workerId: "worker-1",
    typeId,
    licenceNumber: "EW-1234567",
    photoRef: "photo-1",
    status: "verified",
    expiresAt,
    reviewedBy: "operator-1",
    reviewedAt: NOW,
    submittedAt: NOW,
  };
}

/** 恶意执照号用例的公共底座：其余输入保持合法。 */
function applyWithLicence(value: unknown) {
  return applyForCredential(
    {
      repo: new InMemoryRepository(),
      photos: new InMemoryPhotoStore(),
      clock: new FakeClock(NOW),
    },
    "worker-1",
    { typeId: "electrician", licenceNumber: value, photo: "photo-bytes" },
  );
}

describe("isCredentialValid / isExpiryReminderDue（#14 原验收标准 2）", () => {
  it("提醒窗口常量是 30 天", () => {
    expect(CREDENTIAL_REMINDER_DAYS).toBe(30);
  });

  it("pending 记录从不算有效（即使带到期时间也不是 verified）", () => {
    const pending: WorkerCredential = {
      ...verifiedCredential(new Date(NOW.getTime() + 90 * DAY_MS)),
      status: "pending",
    };
    expect(isCredentialValid(pending, NOW)).toBe(false);
    expect(isExpiryReminderDue(pending, NOW)).toBe(false);
  });

  it("rejected 记录从不算有效", () => {
    const rejected: WorkerCredential = {
      ...verifiedCredential(new Date(NOW.getTime() + 90 * DAY_MS)),
      status: "rejected",
      expiresAt: undefined,
    };
    expect(isCredentialValid(rejected, NOW)).toBe(false);
    expect(isExpiryReminderDue(rejected, NOW)).toBe(false);
  });

  it("到期前第 31 天：有效、不提醒", () => {
    const expiresAt = new Date(NOW.getTime() + 31 * DAY_MS);
    const credential = verifiedCredential(expiresAt);
    expect(isCredentialValid(credential, NOW)).toBe(true);
    expect(isExpiryReminderDue(credential, NOW)).toBe(false);
  });

  it("到期前第 30 天（含当天）：开始提醒", () => {
    const expiresAt = new Date(NOW.getTime() + 30 * DAY_MS);
    const credential = verifiedCredential(expiresAt);
    expect(isCredentialValid(credential, NOW)).toBe(true);
    expect(isExpiryReminderDue(credential, NOW)).toBe(true);
  });

  it("到期前 1ms：仍有效、仍提醒", () => {
    const expiresAt = new Date(NOW.getTime() + DAY_MS);
    const now = new Date(expiresAt.getTime() - 1);
    const credential = verifiedCredential(expiresAt);
    expect(isCredentialValid(credential, now)).toBe(true);
    expect(isExpiryReminderDue(credential, now)).toBe(true);
  });

  it("到期那一刻起：失效、不再提醒", () => {
    const expiresAt = new Date(NOW.getTime() + 60 * DAY_MS);
    const credential = verifiedCredential(expiresAt);
    expect(isCredentialValid(credential, expiresAt)).toBe(false);
    expect(isExpiryReminderDue(credential, expiresAt)).toBe(false);
    const after = new Date(expiresAt.getTime() + DAY_MS);
    expect(isCredentialValid(credential, after)).toBe(false);
    expect(isExpiryReminderDue(credential, after)).toBe(false);
  });

  it("FakeClock 推进：第 31 天有效不提醒 → 第 30 天有效且提醒 → 到期前 1ms 有效且提醒 → 到期那一刻失效不提醒（expired）", () => {
    const expiresAt = new Date(NOW.getTime() + 31 * DAY_MS);
    const credential = verifiedCredential(expiresAt);
    const clock = new FakeClock(NOW);

    // 到期前第 31 天：有效、不提醒
    expect(isExpiryReminderDue(credential, clock.now())).toBe(false);
    expect(isCredentialValid(credential, clock.now())).toBe(true);

    // 推进 1 天到到期前第 30 天：开始提醒、仍有效
    clock.advance(DAY_MS);
    expect(isExpiryReminderDue(credential, clock.now())).toBe(true);
    expect(isCredentialValid(credential, clock.now())).toBe(true);

    // 推进到 expiresAt - 1ms：仍提醒、仍有效
    clock.advance(expiresAt.getTime() - 1 - clock.now().getTime());
    expect(clock.now().getTime()).toBe(expiresAt.getTime() - 1);
    expect(isExpiryReminderDue(credential, clock.now())).toBe(true);
    expect(isCredentialValid(credential, clock.now())).toBe(true);

    // 再推进 1ms 到到期那一刻：失效、不再提醒、状态为 expired
    clock.advance(1);
    expect(clock.now().getTime()).toBe(expiresAt.getTime());
    expect(isCredentialValid(credential, clock.now())).toBe(false);
    expect(isExpiryReminderDue(credential, clock.now())).toBe(false);
    expect(credentialState(credential, clock.now())).toBe("expired");
  });

  it("verified 但缺 expiresAt（脏行）：按失效兜底", () => {
    const dirty: WorkerCredential = {
      ...verifiedCredential(new Date(NOW.getTime() + 90 * DAY_MS)),
      expiresAt: undefined,
    };
    expect(isCredentialValid(dirty, NOW)).toBe(false);
    expect(credentialState(dirty, NOW)).toBe("expired");
  });
});

describe("credentialState", () => {
  it("pending / rejected 原样返回", () => {
    expect(
      credentialState(
        { ...verifiedCredential(new Date(NOW.getTime() + 90 * DAY_MS)), status: "pending" },
        NOW,
      ),
    ).toBe("pending");
    expect(
      credentialState(
        { ...verifiedCredential(new Date(NOW.getTime() + 90 * DAY_MS)), status: "rejected" },
        NOW,
      ),
    ).toBe("rejected");
  });

  it("verified 距到期超过 30 天：valid；进入 30 天窗口：expiringSoon", () => {
    const far = verifiedCredential(new Date(NOW.getTime() + 90 * DAY_MS));
    expect(credentialState(far, NOW)).toBe("valid");
    const near = verifiedCredential(new Date(NOW.getTime() + 30 * DAY_MS));
    expect(credentialState(near, NOW)).toBe("expiringSoon");
  });

  it("verified 到期那一刻起：expired", () => {
    const expiresAt = new Date(NOW.getTime() + 60 * DAY_MS);
    expect(credentialState(verifiedCredential(expiresAt), expiresAt)).toBe(
      "expired",
    );
  });
});

describe("parseLicenceNumber × 恶意输入用例集", () => {
  it.each([...controlChars, ...slashBackslash, ...nonAsciiLookalikes, ...emptyAndLong])(
    "$label：一律返回 null",
    ({ value }) => {
      expect(parseLicenceNumber(value)).toBeNull();
    },
  );

  it.each(nonStrings)("$label：一律返回 null，不抛错", ({ value }) => {
    expect(parseLicenceNumber(value)).toBeNull();
  });

  it("合法执照号：字母、数字、空格、连字符；两端空白 trim 掉", () => {
    expect(parseLicenceNumber("EW-1234567")).toBe("EW-1234567");
    expect(parseLicenceNumber("  EW 12-34 56 ")).toBe("EW 12-34 56");
    expect(parseLicenceNumber("a".repeat(64))).toBe("a".repeat(64));
  });
});

describe("applyForCredential 拒绝恶意执照号（不存照片、不写记录）", () => {
  it.each([...controlChars, ...slashBackslash, ...nonAsciiLookalikes, ...emptyAndLong])(
    "$label：抛 invalid-licence-number，put 没被调、没有记录",
    async ({ value }) => {
      const repo = new InMemoryRepository();
      const photos = new InMemoryPhotoStore();
      await expect(
        applyForCredential(
          { repo, photos, clock: new FakeClock(NOW) },
          "worker-1",
          { typeId: "electrician", licenceNumber: value, photo: "photo-bytes" },
        ),
      ).rejects.toMatchObject({
        name: "CredentialApplyRejectedError",
        code: "invalid-licence-number",
      });
      expect(photos.puts).toHaveLength(0);
      expect(await repo.listWorkerCredentials("worker-1")).toEqual([]);
    },
  );

  it.each(nonStrings)(
    "$label：抛 invalid-licence-number，put 没被调、没有记录",
    async ({ value }) => {
      const repo = new InMemoryRepository();
      const photos = new InMemoryPhotoStore();
      await expect(
        applyForCredential(
          { repo, photos, clock: new FakeClock(NOW) },
          "worker-1",
          { typeId: "electrician", licenceNumber: value, photo: "photo-bytes" },
        ),
      ).rejects.toMatchObject({ code: "invalid-licence-number" });
      expect(photos.puts).toHaveLength(0);
      expect(await repo.listWorkerCredentials("worker-1")).toEqual([]);
    },
  );

  it("拒绝错误的消息不带执照号原文（隐私数据不进错误文案）", async () => {
    const error = await applyWithLicence("SECRET-LIC\t42").catch((e) => e);
    expect(isCredentialApplyRejectedError(error)).toBe(true);
    expect((error as Error).message).not.toContain("SECRET");
    expect((error as Error).message).not.toContain("42");
  });
});

describe("applyForCredential 命令（FakeClock + InMemoryRepository）", () => {
  async function setup() {
    const repo = new InMemoryRepository();
    const worker = await repo.createUser({
      phone: "+64211234567",
      role: "worker",
    });
    return {
      repo,
      worker,
      photos: new InMemoryPhotoStore(),
      clock: new FakeClock(NOW),
      newId: () => "wc-test-1",
    };
  }

  it("不注入 newId（生产路径）：用 crypto.randomUUID 生成 id，不因脱离 this 调用而抛错", async () => {
    const { newId: _unused, ...deps } = await setup();
    const saved = await applyForCredential(deps, deps.worker.id, {
      typeId: "electrician",
      licenceNumber: "EW-1234567",
      photo: "photo-bytes",
    });
    expect(saved.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(await deps.repo.listWorkerCredentials(deps.worker.id)).toHaveLength(1);
  });

  it("合法申请：存照片、写一条 pending 记录并返回", async () => {
    const deps = await setup();
    const saved = await applyForCredential(
      deps,
      deps.worker.id,
      {
        typeId: "electrician",
        licenceNumber: " EW-1234567 ",
        photo: "photo-bytes",
      },
    );
    expect(saved).toEqual({
      id: "wc-test-1",
      workerId: deps.worker.id,
      typeId: "electrician",
      licenceNumber: "EW-1234567",
      photoRef: "photo-1",
      status: "pending",
      submittedAt: NOW,
    });
    expect(deps.photos.puts).toHaveLength(1);
    expect(await deps.repo.listWorkerCredentials(deps.worker.id)).toEqual([
      saved,
    ]);
  });

  it("类型不存在（含 typeId 非字符串）：unknown-type，不存照片、不写记录", async () => {
    const deps = await setup();
    for (const typeId of ["missing", 42, null]) {
      await expect(
        applyForCredential(deps, deps.worker.id, {
          typeId,
          licenceNumber: "EW-1234567",
          photo: "photo-bytes",
        }),
      ).rejects.toMatchObject({ code: "unknown-type" });
    }
    expect(deps.photos.puts).toHaveLength(0);
    expect(await deps.repo.listWorkerCredentials(deps.worker.id)).toEqual([]);
  });

  it("类型已停用：inactive-type，不存照片、不写记录", async () => {
    const deps = await setup();
    await deps.repo.saveCredentialType({
      id: "electrician",
      names: { en: "Licensed Electrician", "zh-CN": "持牌电工" },
      active: false,
      sortOrder: 1,
    });
    await expect(
      applyForCredential(deps, deps.worker.id, {
        typeId: "electrician",
        licenceNumber: "EW-1234567",
        photo: "photo-bytes",
      }),
    ).rejects.toMatchObject({ code: "inactive-type" });
    expect(deps.photos.puts).toHaveLength(0);
    expect(await deps.repo.listWorkerCredentials(deps.worker.id)).toEqual([]);
  });

  it("同一类型已有 pending：duplicate-pending，预检在存照片之前", async () => {
    const deps = await setup();
    await applyForCredential(deps, deps.worker.id, {
      typeId: "electrician",
      licenceNumber: "EW-1234567",
      photo: "photo-bytes",
    });
    await expect(
      applyForCredential(deps, deps.worker.id, {
        typeId: "electrician",
        licenceNumber: "EW-7654321",
        photo: "photo-bytes-2",
      }),
    ).rejects.toMatchObject({ code: "duplicate-pending" });
    // 预检挡住：第二次连照片都没存。
    expect(deps.photos.puts).toHaveLength(1);
    expect(await deps.repo.listWorkerCredentials(deps.worker.id)).toHaveLength(1);
  });

  it("预检之后、写入之前被并发申请抢先（仓库抛 DuplicatePendingCredentialError）：转成 duplicate-pending，不多写记录", async () => {
    const deps = await setup();
    await applyForCredential(deps, deps.worker.id, {
      typeId: "electrician",
      licenceNumber: "EW-1234567",
      photo: "photo-bytes",
    });
    // 让第二次申请的预检看不到已有的 pending，模拟两次申请同时通过预检
    vi.spyOn(deps.repo, "listWorkerCredentials").mockResolvedValueOnce([]);

    const second = applyForCredential(deps, deps.worker.id, {
      typeId: "electrician",
      licenceNumber: "EW-7654321",
      photo: "photo-bytes-2",
    });

    await expect(second).rejects.toBeInstanceOf(CredentialApplyRejectedError);
    await expect(second).rejects.toMatchObject({ code: "duplicate-pending" });
    expect(await deps.repo.listWorkerCredentials(deps.worker.id)).toHaveLength(1);
  });

  it("拒绝错误可用 isCredentialApplyRejectedError 判断（instanceof 与 name 兜底）", () => {
    const error = new CredentialApplyRejectedError("duplicate-pending");
    expect(isCredentialApplyRejectedError(error)).toBe(true);
    const renamed: Error & { name: string } = Object.assign(
      new Error("crossed modules"),
      { name: "CredentialApplyRejectedError" },
    );
    expect(isCredentialApplyRejectedError(renamed)).toBe(true);
    expect(isCredentialApplyRejectedError(new Error("other"))).toBe(false);
  });
});

/** publish 直接 reject 的 Notifier：审核已成功、通知发不出去的用例。 */
class PublishFailsNotifier extends FakeNotifier {
  publish(): Promise<void> {
    return Promise.reject(new Error("notification channel down"));
  }
}

describe("reviewWorkerCredential 命令", () => {
  async function setupWithPending() {
    const repo = new InMemoryRepository();
    const worker = await repo.createUser({
      phone: "+64211234567",
      role: "worker",
    });
    const operator = await repo.createUser({
      phone: "+64211234568",
      role: "operator",
    });
    const clock = new FakeClock(NOW);
    const pending = await repo.createWorkerCredential({
      id: "wc-1",
      workerId: worker.id,
      typeId: "electrician",
      licenceNumber: "EW-1234567",
      photoRef: "photo-1",
      status: "pending",
      submittedAt: NOW,
    });
    return { repo, worker, operator, clock, pending };
  }

  it("通过：写 verified、到期时间、审核人；审核时刻取时钟当前值", async () => {
    const deps = await setupWithPending();
    const result = await reviewWorkerCredential(
      { repo: deps.repo, clock: deps.clock },
      deps.operator.id,
      deps.pending.id,
      { status: "verified", expiresAt: new Date(NOW.getTime() + 365 * DAY_MS) },
    );
    expect(result).toEqual({
      ok: true,
      credential: {
        ...deps.pending,
        status: "verified",
        expiresAt: new Date(NOW.getTime() + 365 * DAY_MS),
        reviewedBy: deps.operator.id,
        reviewedAt: NOW,
      },
    });
  });

  it("驳回：写 rejected、不设到期时间，理由按 trim 后落库并读回", async () => {
    const deps = await setupWithPending();
    const result = await reviewWorkerCredential(
      { repo: deps.repo, clock: deps.clock },
      deps.operator.id,
      deps.pending.id,
      { status: "rejected", reason: "  照片模糊，请重拍证件页  " },
    );
    expect(result.ok && result.credential.status).toBe("rejected");
    expect(result.ok && result.credential.expiresAt).toBeUndefined();
    expect(result.ok && result.credential.rejectReason).toBe(
      "照片模糊，请重拍证件页",
    );
    const [stored] = await deps.repo.listWorkerCredentials(deps.worker.id);
    expect(stored.rejectReason).toBe("照片模糊，请重拍证件页");
  });

  // 驳回必须带理由（UAT R4 G3，#2799）：与身份核验驳回理由同一套校验
  //（parseRejectionReason）。非法时返回 reason-invalid + textError，
  // 记录仍 pending、不发通知（先校验完所有输入再写库）。
  it("驳回理由缺失 / trim 后为空 / 超长 / 控制字符：reason-invalid，记录仍 pending、不发通知", async () => {
    const deps = await setupWithPending();
    const notifier = new FakeNotifier();
    const cases: [unknown, TextErrorCode][] = [
      [undefined, "required"],
      [null, "required"],
      [42, "required"],
      ["", "required"],
      ["   ", "required"],
      ["\t\n", "required"],
      ["照片模糊\u0000请重拍", "invalidCharacters"],
      ["照片模糊\n请重拍", "invalidCharacters"],
      ["照片模糊\t请重拍", "invalidCharacters"],
      ["あ".repeat(501), "tooLong"],
    ];
    for (const [reason, textError] of cases) {
      const result = await reviewWorkerCredential(
        { repo: deps.repo, clock: deps.clock, notifier },
        deps.operator.id,
        deps.pending.id,
        { status: "rejected", reason },
      );
      expect(result).toEqual({
        ok: false,
        reason: "reason-invalid",
        textError,
      });
    }
    // 记录未动、没有通知：校验失败发生在写库之前。
    const [pendingRecord] = await deps.repo.listWorkerCredentials(
      deps.worker.id,
    );
    expect(pendingRecord.status).toBe("pending");
    expect(pendingRecord.rejectReason).toBeUndefined();
    expect(notifier.items).toEqual([]);
  });

  it("通过时到期时间不晚于当前时间（含相等）或不是合法 Date：抛错、记录不动", async () => {
    const deps = await setupWithPending();
    for (const expiresAt of [
      NOW,
      new Date(NOW.getTime() - DAY_MS),
      new Date("not a date"),
    ]) {
      await expect(
        reviewWorkerCredential(
          { repo: deps.repo, clock: deps.clock },
          deps.operator.id,
          deps.pending.id,
          { status: "verified", expiresAt },
        ),
      ).rejects.toThrow(/expiresAt|expire/);
    }
    expect(await deps.repo.listWorkerCredentials(deps.worker.id)).toEqual([
      deps.pending,
    ]);
  });

  it("id 不存在：not-found；已审核的记录：not-pending 且不改动", async () => {
    const deps = await setupWithPending();
    expect(
      await reviewWorkerCredential(
        { repo: deps.repo, clock: deps.clock },
        deps.operator.id,
        "missing",
        { status: "rejected", reason: "执照已过期" },
      ),
    ).toEqual({ ok: false, reason: "not-found" });
    await reviewWorkerCredential(
      { repo: deps.repo, clock: deps.clock },
      deps.operator.id,
      deps.pending.id,
      { status: "rejected", reason: "执照已过期" },
    );
    const second = await reviewWorkerCredential(
      { repo: deps.repo, clock: deps.clock },
      deps.operator.id,
      deps.pending.id,
      { status: "verified", expiresAt: new Date(NOW.getTime() + DAY_MS) },
    );
    expect(second).toEqual({ ok: false, reason: "not-pending" });
    const [stored] = await deps.repo.listWorkerCredentials(deps.worker.id);
    expect(stored.status).toBe("rejected");
    expect(stored.expiresAt).toBeUndefined();
  });

  it("通过：给 Worker 发一条 verified: true 的 credentialReviewed；驳回：verified: false", async () => {
    const deps = await setupWithPending();
    const notifier = new FakeNotifier();
    await reviewWorkerCredential(
      { repo: deps.repo, clock: deps.clock, notifier },
      deps.operator.id,
      deps.pending.id,
      { status: "verified", expiresAt: new Date(NOW.getTime() + DAY_MS) },
    );
    expect(notifier.items).toHaveLength(1);
    expect(notifier.items[0]!.userId).toBe(deps.worker.id);
    expect(notifier.items[0]!.event).toEqual({
      kind: "credentialReviewed",
      credentialId: deps.pending.id,
      verified: true,
    });

    const rejected = await setupWithPending();
    const rejectNotifier = new FakeNotifier();
    await reviewWorkerCredential(
      { repo: rejected.repo, clock: rejected.clock, notifier: rejectNotifier },
      rejected.operator.id,
      rejected.pending.id,
      { status: "rejected", reason: "执照已过期" },
    );
    expect(rejectNotifier.items).toHaveLength(1);
    expect(rejectNotifier.items[0]!.userId).toBe(rejected.worker.id);
    expect(rejectNotifier.items[0]!.event).toEqual({
      kind: "credentialReviewed",
      credentialId: rejected.pending.id,
      verified: false,
    });
  });

  it("通知包在短信层里也只写站内：短信发送次数为 0", async () => {
    const deps = await setupWithPending();
    const inner = new FakeNotifier();
    const sms = new FakeSmsSender();
    // 生产组装是 SmsNotifier 包站内渠道：事件穿过这一层仍不发短信。
    const notifier = new SmsNotifier({
      inner,
      sms,
      users: deps.repo,
      clock: deps.clock,
    });
    await reviewWorkerCredential(
      { repo: deps.repo, clock: deps.clock, notifier },
      deps.operator.id,
      deps.pending.id,
      { status: "verified", expiresAt: new Date(NOW.getTime() + DAY_MS) },
    );
    expect(inner.items).toHaveLength(1);
    expect(sms.sent).toEqual([]);
  });

  it("publish 失败：审核照样成功、库里状态已改，只记一条固定文案日志", async () => {
    const deps = await setupWithPending();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await reviewWorkerCredential(
      {
        repo: deps.repo,
        clock: deps.clock,
        notifier: new PublishFailsNotifier(),
      },
      deps.operator.id,
      deps.pending.id,
      { status: "verified", expiresAt: new Date(NOW.getTime() + DAY_MS) },
    );
    expect(result.ok).toBe(true);
    const [stored] = await deps.repo.listWorkerCredentials(deps.worker.id);
    expect(stored.status).toBe("verified");
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `notification credentialReviewed ${deps.pending.id}: Error`,
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain(
      "notification channel down",
    );
  });

  it("not-found、校验失败、not-pending 都不发通知", async () => {
    const deps = await setupWithPending();
    const notifier = new FakeNotifier();

    expect(
      await reviewWorkerCredential(
        { repo: deps.repo, clock: deps.clock, notifier },
        deps.operator.id,
        "missing",
        { status: "rejected", reason: "执照已过期" },
      ),
    ).toEqual({ ok: false, reason: "not-found" });
    await expect(
      reviewWorkerCredential(
        { repo: deps.repo, clock: deps.clock, notifier },
        deps.operator.id,
        deps.pending.id,
        { status: "verified", expiresAt: new Date("not a date") },
      ),
    ).rejects.toThrow(/expiresAt|expire/);
    expect(notifier.items).toEqual([]);

    // 先成功审核一条，证明 notifier 确实接上了（items 会变长），再对
    // 已审核的记录重复提交：not-pending 也不多发。
    await reviewWorkerCredential(
      { repo: deps.repo, clock: deps.clock, notifier },
      deps.operator.id,
      deps.pending.id,
      { status: "rejected", reason: "执照已过期" },
    );
    expect(notifier.items).toHaveLength(1);
    const second = await reviewWorkerCredential(
      { repo: deps.repo, clock: deps.clock, notifier },
      deps.operator.id,
      deps.pending.id,
      { status: "rejected", reason: "执照已过期" },
    );
    expect(second).toEqual({ ok: false, reason: "not-pending" });
    expect(notifier.items).toHaveLength(1);
  });
});

describe("validCredentialTypeIdsFor 随时间变化", () => {
  it("verified 且未过期的类型进集合；FakeClock 推进越过到期时间后退出", async () => {
    const repo = new InMemoryRepository();
    const worker = await repo.createUser({
      phone: "+64211234567",
      role: "worker",
    });
    const clock = new FakeClock(NOW);
    const at = (ms: number) => new Date(NOW.getTime() + ms);
    // 电工资质 90 天后到期；水管工资质 30 天后到期；燃气工还在 pending；
    // 另有一条已驳回的申请不参与。
    await repo.createWorkerCredential({
      id: "wc-1",
      workerId: worker.id,
      typeId: "electrician",
      licenceNumber: "EW-1",
      photoRef: "photo-1",
      status: "verified",
      expiresAt: at(90 * DAY_MS),
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });
    await repo.createWorkerCredential({
      id: "wc-2",
      workerId: worker.id,
      typeId: "plumber",
      licenceNumber: "PL-2",
      photoRef: "photo-2",
      status: "verified",
      expiresAt: at(30 * DAY_MS),
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });
    await repo.createWorkerCredential({
      id: "wc-3",
      workerId: worker.id,
      typeId: "gasfitter",
      licenceNumber: "GF-3",
      photoRef: "photo-3",
      status: "pending",
      submittedAt: NOW,
    });
    await repo.createWorkerCredential({
      id: "wc-4",
      workerId: worker.id,
      typeId: "police-vetting",
      licenceNumber: "DL-4",
      photoRef: "photo-4",
      status: "rejected",
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });

    expect(await validCredentialTypeIdsFor(repo, worker.id, clock.now())).toEqual(
      new Set(["electrician", "plumber"]),
    );
    clock.advance(30 * DAY_MS);
    expect(await validCredentialTypeIdsFor(repo, worker.id, clock.now())).toEqual(
      new Set(["electrician"]),
    );
    clock.advance(60 * DAY_MS);
    expect(await validCredentialTypeIdsFor(repo, worker.id, clock.now())).toEqual(
      new Set(),
    );
  });
});
