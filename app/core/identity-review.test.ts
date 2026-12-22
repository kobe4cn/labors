// Operator 身份核验审核命令（#2517，身份核验 5b/14）：本票只做驳回。
// 用正式内存实现 InMemoryIdentityVerificationStore（不在 core/fakes）与
// FakeNotifier：断言驳回写库、通知 payload 完整（verified: false、恰好
// 1 次、不带理由）、publish 抛错时审核仍生效且日志文案和次数精确；
// parseRejectionReason 按恶意输入用例集每类一个 it.each。
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";

import {
  InMemoryIdentityVerificationStore,
  type IdentityVerification,
} from "./identity-verification";
import {
  parseRejectionReason,
  rejectIdentityVerification,
} from "./identity-review";
import { FakeNotifier } from "./fakes";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

const NOW = new Date("2026-12-22T05:00:00Z");

/** 一条 pending 记录：photo ref 用 UUID 形状（对齐 PG 的 ref 校验）。 */
function pendingInput(
  overrides: Partial<IdentityVerification> = {},
): Parameters<InMemoryIdentityVerificationStore["submit"]>[0] {
  return {
    id: overrides.id ?? "idv-1",
    workerId: overrides.workerId ?? "worker-1",
    documentType: overrides.documentType ?? "nz_driver_licence",
    expiresOn: overrides.expiresOn ?? "2030-01-01",
    idPhotoRef: overrides.idPhotoRef ?? randomUUID(),
    selfieRef: overrides.selfieRef ?? randomUUID(),
    submittedAt: overrides.submittedAt ?? new Date("2026-12-21T05:00:00Z"),
  };
}

/** 每个用例独立的 store / notifier / logger 存根。 */
function makeFixture() {
  const store = new InMemoryIdentityVerificationStore();
  const notifier = new FakeNotifier();
  const logErrors: unknown[][] = [];
  const logger = {
    error: (...args: unknown[]) => {
      logErrors.push(args);
    },
  };
  return { store, fake: notifier, logger, logErrors };
}

async function seedPending(store: InMemoryIdentityVerificationStore) {
  const result = await store.submit(pendingInput());
  if (!result.ok) throw new Error("seed failed");
  return result.record;
}

beforeEach(() => {
  // 该 Worker 至多一条 pending：上一个用例的记录不能串进来。
  // fixture 每用例新建，这里只清时钟类共享状态（当前没有）。
});

describe("rejectIdentityVerification", () => {
  it("驳回 pending：记录变 rejected，理由 trim 后入库，审核人与时刻是传入值", async () => {
    const { store } = makeFixture();
    await seedPending(store);

    const result = await rejectIdentityVerification(
      { store },
      "operator-1",
      "idv-1",
      "  Photo is blurry  ",
      NOW,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.record.status).toBe("rejected");
    expect(result.record.rejectReason).toBe("Photo is blurry");
    expect(result.record.reviewedBy).toBe("operator-1");
    expect(result.record.reviewedAt).toEqual(NOW);
    // 通过才写密文，驳回时保持为空。
    expect(result.record.legalNameEnc).toBeUndefined();
    expect(result.record.idNumberEnc).toBeUndefined();
  });

  it("驳回后记录离开队列（listPending 不再返回）", async () => {
    const { store } = makeFixture();
    await seedPending(store);

    await rejectIdentityVerification({ store }, "operator-1", "idv-1", "blurry", NOW);

    expect(await store.listPending()).toEqual([]);
    const latest = await store.latestFor("worker-1");
    expect(latest?.status).toBe("rejected");
  });

  it("Worker 收到一条 identityVerificationReviewed、verified: false 的通知（恰好 1 次，payload 不带理由）", async () => {
    const { store, fake } = makeFixture();
    await seedPending(store);

    await rejectIdentityVerification(
      { store, notifier: fake },
      "operator-1",
      "idv-1",
      "blurry",
      NOW,
    );

    const notifications = await fake.listFor("worker-1", { limit: 50 });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.event).toEqual({
      kind: "identityVerificationReviewed",
      verificationId: "idv-1",
      verified: false,
    });
    // 别的 Worker 收不到。
    expect(await fake.listFor("worker-2", { limit: 50 })).toEqual([]);
  });

  it("publish 抛错：审核仍生效，日志固定文案恰好 1 条、不含理由与照片 ref", async () => {
    const { store, logger, logErrors } = makeFixture();
    await seedPending(store);
    // 用 FakeNotifier 换掉 publish：接口完整，不用断言式的类型收窄。
    const notifier = new FakeNotifier();
    notifier.publish = async () => {
      throw new Error("notification write failed");
    };

    const result = await rejectIdentityVerification(
      { store, notifier, logger },
      "operator-1",
      "idv-1",
      "blurry and unreadable",
      NOW,
    );

    expect(result.ok).toBe(true);
    const latest = await store.latestFor("worker-1");
    expect(latest?.status).toBe("rejected");
    expect(logErrors).toHaveLength(1);
    expect(logErrors[0]).toEqual([
      "notification identityVerificationReviewed idv-1: Error",
    ]);
  });

  it("理由非法：reason-invalid，记录保持 pending、留在队列，不发通知", async () => {
    const { store, fake, logger, logErrors } = makeFixture();
    await seedPending(store);

    for (const rawReason of [undefined, null, "", "   ", "\t\n", "あ".repeat(501)]) {
      const result = await rejectIdentityVerification(
        { store, notifier: fake, logger },
        "operator-1",
        "idv-1",
        rawReason,
        NOW,
      );
      expect(result).toEqual({ ok: false, error: "reason-invalid" });
    }

    expect((await store.listPending()).map((r) => r.id)).toEqual(["idv-1"]);
    expect(await fake.listFor("worker-1", { limit: 50 })).toEqual([]);
    expect(logErrors).toEqual([]);
  });

  it("已驳回的记录再驳回：not-pending，不发第二条通知", async () => {
    const { store, fake } = makeFixture();
    await seedPending(store);
    await rejectIdentityVerification({ store, notifier: fake }, "operator-1", "idv-1", "blurry", NOW);

    const result = await rejectIdentityVerification(
      { store, notifier: fake },
      "operator-2",
      "idv-1",
      "again",
      NOW,
    );

    expect(result).toEqual({ ok: false, error: "not-pending" });
    // 状态不被第二次驳回改写（终态后不改写，审核人与时刻保持第一次的）。
    const latest = await store.latestFor("worker-1");
    expect(latest?.reviewedBy).toBe("operator-1");
    expect(await fake.listFor("worker-1", { limit: 50 })).toHaveLength(1);
  });

  it("不存在的 id：not-found，不发通知", async () => {
    const { store, fake } = makeFixture();
    await seedPending(store);

    const result = await rejectIdentityVerification(
      { store, notifier: fake },
      "operator-1",
      "idv-missing",
      "blurry",
      NOW,
    );

    expect(result).toEqual({ ok: false, error: "not-found" });
    expect(await fake.listFor("worker-1", { limit: 50 })).toEqual([]);
    expect((await store.listPending()).map((r) => r.id)).toEqual(["idv-1"]);
  });
});

describe("parseRejectionReason × 恶意输入用例集", () => {
  // 单行文本（打回理由同口径，acceptance.ts）：所有控制字符（含 TAB /
  // LF / CR / NUL / DEL）都拒；只由空白组成的输入 trim 后判 required。
  it.each(controlChars)("$label：校验失败，不抛错", ({ value }) => {
    const parsed = parseRejectionReason(value);
    expect(parsed).toEqual(
      value.trim() === ""
        ? { error: "required" }
        : { error: "invalidCharacters" },
    );
  });

  // 反斜杠 / 斜杠 / 协议 / @ / 非 ASCII 近形字符都是可见文本：理由是
  // 自由文本，不当地址或标识符用，一律放行且 trim 后原样保留。
  it.each(slashBackslash)("$label：放行且原样保留", ({ value }) => {
    expect(parseRejectionReason(value)).toEqual({ text: value.trim() });
  });

  it.each(protocolAndAt)("$label：放行且原样保留", ({ value }) => {
    expect(parseRejectionReason(value)).toEqual({ text: value.trim() });
  });

  it.each(nonAsciiLookalikes)("$label：放行且原样保留", ({ value }) => {
    expect(parseRejectionReason(value)).toEqual({ text: value.trim() });
  });

  it.each(emptyAndLong)("$label：校验失败", ({ value }) => {
    expect(parseRejectionReason(value)).toEqual(
      value.trim() === "" ? { error: "required" } : { error: "tooLong" },
    );
  });

  it.each(nonStrings)("$label：error: required，不抛 TypeError", ({ value }) => {
    expect(parseRejectionReason(value)).toEqual({ error: "required" });
  });

  it("500 字符（UTF-16 码元）放行、501 拒；两端空白 trim 掉，中间的保留", () => {
    expect(parseRejectionReason("あ".repeat(500))).toEqual({
      text: "あ".repeat(500),
    });
    expect(parseRejectionReason("あ".repeat(501))).toEqual({ error: "tooLong" });
    expect(parseRejectionReason("  blurry  photo  ")).toEqual({
      text: "blurry  photo",
    });
  });
});
