// Operator 身份核验审核命令（#2517，身份核验 5b/14）：本票只做驳回。
// 用正式内存实现 InMemoryIdentityVerificationStore（不在 core/fakes）与
// FakeNotifier：断言驳回写库、通知 payload 完整（verified: false、恰好
// 1 次、不带理由）、publish 抛错时审核仍生效且日志文案和次数精确；
// parseRejectionReason 按恶意输入用例集每类一个 it.each。
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  InMemoryIdentityVerificationStore,
  WORK_RIGHTS_TYPES,
  type IdentityVerification,
} from "./identity-verification";
import {
  approveIdentityVerification,
  MAX_IDENTITY_TEXT_LENGTH,
  parseApprovalForm,
  parseRejectionReason,
  rejectIdentityVerification,
  type ApprovalFormInput,
} from "./identity-review";
import { FakeNotifier } from "./fakes";
import {
  DEV_BANK_ACCOUNT_ENCRYPTION_KEYS,
  decryptSensitiveText,
  encryptSensitiveText,
} from "../worker/bank-account-crypto.server";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  invisibleFormatting,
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

    for (const [rawReason, reason] of [
      [undefined, "required"],
      [null, "required"],
      ["", "required"],
      ["   ", "required"],
      ["\t\n", "required"],
      ["blurry\u0000photo", "invalidCharacters"],
      ["あ".repeat(501), "tooLong"],
    ] as const) {
      const result = await rejectIdentityVerification(
        { store, notifier: fake, logger },
        "operator-1",
        "idv-1",
        rawReason,
        NOW,
      );
      expect(result).toEqual({ ok: false, error: "reason-invalid", reason });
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

  // 驳回理由会显示给 Worker：双向控制符（RLO 等）、零宽字符、C1、单独
  // 代理能冒充或混淆展示文本，不得原样放行。同 publish-form.test.ts 按
  // 结果分组：只剩不可见字符（label 以「（单独）」结尾）判空剥离后为空，
  // 按 required 断言（#289）；夹在文字里的单独代理报 invalidCharacters；
  // 开头的 BOM 被 JS trim 当空白去掉（#310 决定 3a），落库值不含 BOM。
  const invisibleOnlyRequired = invisibleAndBidi.filter(({ label }) =>
    label.endsWith("（单独）"),
  );
  const invisibleRejected = invisibleAndBidi.filter(
    ({ label }) => !label.endsWith("（单独）") && !label.includes("BOM"),
  );
  const leadingBom = invisibleAndBidi.filter(({ label }) =>
    label.includes("BOM"),
  );

  it("invisibleAndBidi 三组覆盖全部用例、每组非空", () => {
    expect(invisibleOnlyRequired.length).toBeGreaterThan(0);
    expect(invisibleRejected.length).toBeGreaterThan(0);
    expect(leadingBom).toHaveLength(1);
    expect(
      invisibleOnlyRequired.length + invisibleRejected.length + leadingBom.length,
    ).toBe(invisibleAndBidi.length);
  });

  it.each(invisibleOnlyRequired)(
    "$label：只剩不可见字符，error: required",
    ({ value }) => {
      expect(parseRejectionReason(value)).toEqual({ error: "required" });
    },
  );

  it.each(invisibleRejected)(
    "$label：error: invalidCharacters，不抛错",
    ({ value }) => {
      expect(parseRejectionReason(value)).toEqual({
        error: "invalidCharacters",
      });
    },
  );

  it.each(leadingBom)("$label：BOM 被 trim 掉，落库值不含 U+FEFF", ({ value }) => {
    expect(parseRejectionReason(value)).toEqual({ text: "Acme" });
  });

  it.each(invisibleFormatting)("$label：校验失败，不抛错", ({ value }) => {
    expect(parseRejectionReason(value)).toEqual(
      value.trim() === ""
        ? { error: "required" }
        : { error: "invalidCharacters" },
    );
  });

  // 全角数字是可见文本：理由是自由文本，不按号码校验，放行且原样保留。
  it.each(fullWidthDigits)("$label：放行且原样保留", ({ value }) => {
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

// ── 通过（#2593，身份核验 5c/14） ──────────────────────────────────────

// NOW 是 NZ 当地 2026-12-22 18:00（NZDT）：今天 = 12-22、明天 = 12-23。
const TOMORROW = "2026-12-23";
const LEGAL_NAME = "Aroha Te Rangi";
const ID_NUMBER = "DL123456";
const VISA_NUMBER = "V12345678";

/** 合法的通过表单，覆盖个别字段用。 */
function approvalInput(overrides: Partial<ApprovalFormInput> = {}): ApprovalFormInput {
  return {
    expiresOn: "2031-05-06",
    legalName: LEGAL_NAME,
    idNumber: ID_NUMBER,
    workRightsType: "citizen",
    visaExpiresOn: undefined,
    visaNumber: undefined,
    ...overrides,
  };
}

describe("parseApprovalForm：有效期（与 Worker 提交同口径，今天也不收）", () => {
  it.each([
    ["缺字段", undefined],
    ["空串", ""],
    ["月份不存在", "2026-13-01"],
    ["日期不存在", "2026-02-30"],
    ["infinity", "infinity"],
    ["不补零", "2026-2-3"],
    ["昨天", "2026-12-21"],
    ["今天", "2026-12-22"],
    ["带空白", " 2031-05-06 "],
    ["非字符串", ["2031-05-06"]],
  ])("%s：expiresOn 报 invalid，其他字段不受影响", (_label, expiresOn) => {
    expect(parseApprovalForm(approvalInput({ expiresOn }), NOW)).toEqual({
      ok: false,
      errors: { expiresOn: "invalid" },
    });
  });

  it("明天：通过，有效期原样、姓名与证件号 trim 后返回", () => {
    expect(
      parseApprovalForm(
        approvalInput({ expiresOn: TOMORROW, legalName: `  ${LEGAL_NAME} `, idNumber: ` ${ID_NUMBER}　` }),
        NOW,
      ),
    ).toEqual({
      ok: true,
      value: {
        expiresOn: TOMORROW,
        legalName: LEGAL_NAME,
        idNumber: ID_NUMBER,
        workRightsType: "citizen",
      },
    });
  });

  it("四项都非法：错误一起收集", () => {
    expect(
      parseApprovalForm(
        {
          expiresOn: "",
          legalName: "  ",
          idNumber: undefined,
          workRightsType: "",
          visaExpiresOn: undefined,
          visaNumber: undefined,
        },
        NOW,
      ),
    ).toEqual({
      ok: false,
      errors: {
        expiresOn: "invalid",
        legalName: "required",
        idNumber: "required",
        workRightsType: "invalid",
      },
    });
  });

  it(`姓名与证件号：${MAX_IDENTITY_TEXT_LENGTH} 字符放行、多 1 个报 tooLong`, () => {
    const max = "a".repeat(MAX_IDENTITY_TEXT_LENGTH);
    expect(parseApprovalForm(approvalInput({ legalName: max, idNumber: max }), NOW).ok).toBe(true);
    expect(
      parseApprovalForm(approvalInput({ legalName: `${max}a`, idNumber: `${max}a` }), NOW),
    ).toEqual({ ok: false, errors: { legalName: "tooLong", idNumber: "tooLong" } });
  });
});

describe.each(["legalName", "idNumber"] as const)(
  "parseApprovalForm：%s × 恶意输入用例集",
  (field) => {
    /** 只把这一个字段换成用例值，返回该字段的判定（另两项保持合法）。 */
    function verdict(value: unknown) {
      const parsed = parseApprovalForm(approvalInput({ [field]: value }), NOW);
      return parsed.ok ? { text: parsed.value[field] } : { error: parsed.errors[field] };
    }

    it.each(controlChars)("$label：校验失败", ({ value }) => {
      expect(verdict(value)).toEqual(
        value.trim() === "" ? { error: "required" } : { error: "invalidCharacters" },
      );
    });

    // 斜杠、协议、@、近形字符、全角数字都是可见文本：姓名 / 证件号只
    // 加密存储、不当地址或标识符用，放行且 trim 后原样保留。
    it.each(slashBackslash)("$label：放行且原样保留", ({ value }) => {
      expect(verdict(value)).toEqual({ text: value.trim() });
    });

    it.each(protocolAndAt)("$label：放行且原样保留", ({ value }) => {
      expect(verdict(value)).toEqual({ text: value.trim() });
    });

    it.each(nonAsciiLookalikes)("$label：放行且原样保留", ({ value }) => {
      expect(verdict(value)).toEqual({ text: value.trim() });
    });

    it.each(fullWidthDigits)("$label：放行且原样保留", ({ value }) => {
      expect(verdict(value)).toEqual({ text: value.trim() });
    });

    // 分组同上面 parseRejectionReason：只剩不可见字符 → required；夹在
    // 文字里 → invalidCharacters；开头 BOM 被 trim 掉。
    it.each(invisibleAndBidi.filter(({ label }) => label.endsWith("（单独）")))(
      "$label：error: required",
      ({ value }) => {
        expect(verdict(value)).toEqual({ error: "required" });
      },
    );

    it.each(
      invisibleAndBidi.filter(({ label }) => !label.endsWith("（单独）") && !label.includes("BOM")),
    )("$label：error: invalidCharacters", ({ value }) => {
      expect(verdict(value)).toEqual({ error: "invalidCharacters" });
    });

    it.each(invisibleAndBidi.filter(({ label }) => label.includes("BOM")))(
      "$label：BOM 被 trim 掉",
      ({ value }) => {
        expect(verdict(value)).toEqual({ text: "Acme" });
      },
    );

    it.each(invisibleFormatting)("$label：校验失败", ({ value }) => {
      expect(verdict(value)).toEqual(
        value.trim() === "" ? { error: "required" } : { error: "invalidCharacters" },
      );
    });

    it.each(emptyAndLong)("$label：校验失败", ({ value }) => {
      expect(verdict(value)).toEqual(
        value.trim() === "" ? { error: "required" } : { error: "tooLong" },
      );
    });

    it.each(nonStrings)("$label：error: required，不抛错", ({ value }) => {
      expect(verdict(value)).toEqual({ error: "required" });
    });
  },
);

// ── 通过：工作权利（#2754，ADR 0023） ──────────────────────────────────

describe("parseApprovalForm：工作权利类型（Operator 确认，必选）", () => {
  function typeVerdict(value: unknown) {
    const parsed = parseApprovalForm(approvalInput({ workRightsType: value }), NOW);
    return parsed.ok
      ? { type: parsed.value.workRightsType }
      : { error: parsed.errors.workRightsType };
  }

  it.each(WORK_RIGHTS_TYPES)("%s：通过并原样返回", (type) => {
    expect(
      parseApprovalForm(
        approvalInput({
          workRightsType: type,
          visaExpiresOn: "2031-06-01",
          visaNumber: VISA_NUMBER,
        }),
        NOW,
      ),
    ).toEqual({
      ok: true,
      value: {
        expiresOn: "2031-05-06",
        legalName: LEGAL_NAME,
        idNumber: ID_NUMBER,
        workRightsType: type,
        ...(type === "open_work_visa"
          ? { visa: { expiresOn: "2031-06-01", number: VISA_NUMBER } }
          : {}),
      },
    });
  });

  // 提交页的第四个选项 other_visa 首发不放行（ADR 0023），审核同样不能选。
  it("other_visa：不在通过名单里，校验失败", () => {
    expect(typeVerdict("other_visa")).toEqual({ error: "invalid" });
  });

  it.each(allMaliciousStrings)("$label：校验失败", ({ value }) => {
    expect(typeVerdict(value)).toEqual({ error: "invalid" });
  });

  it.each(nonStrings)("$label：校验失败，不抛错", ({ value }) => {
    expect(typeVerdict(value)).toEqual({ error: "invalid" });
  });

  it("类型没选或非法时不校验签证项：只报类型错误", () => {
    for (const workRightsType of [undefined, "bogus"]) {
      expect(
        parseApprovalForm(
          approvalInput({ workRightsType, visaExpiresOn: "nope", visaNumber: "!!!" }),
          NOW,
        ),
      ).toEqual({ ok: false, errors: { workRightsType: "invalid" } });
    }
  });
});

describe("parseApprovalForm：签证到期日（开放工签必填，当天仍有效）", () => {
  /** 开放工签的合法表单，只覆盖签证项。 */
  function visaForm(overrides: Partial<ApprovalFormInput> = {}): ApprovalFormInput {
    return approvalInput({
      workRightsType: "open_work_visa",
      visaExpiresOn: "2031-06-01",
      visaNumber: VISA_NUMBER,
      ...overrides,
    });
  }

  it.each(allMaliciousStrings)("$label：校验失败", ({ value }) => {
    expect(parseApprovalForm(visaForm({ visaExpiresOn: value }), NOW)).toEqual({
      ok: false,
      errors: { visaExpiresOn: "invalid" },
    });
  });

  it.each(nonStrings)("$label：校验失败，不抛错", ({ value }) => {
    expect(parseApprovalForm(visaForm({ visaExpiresOn: value }), NOW)).toEqual({
      ok: false,
      errors: { visaExpiresOn: "invalid" },
    });
  });

  it("昨天拒绝；今天放行（到期当天不算过期，#2750 decided 第 4 条）", () => {
    expect(parseApprovalForm(visaForm({ visaExpiresOn: "2026-12-21" }), NOW)).toEqual({
      ok: false,
      errors: { visaExpiresOn: "invalid" },
    });
    expect(parseApprovalForm(visaForm({ visaExpiresOn: "2026-12-22" }), NOW)).toEqual({
      ok: true,
      value: {
        expiresOn: "2031-05-06",
        legalName: LEGAL_NAME,
        idNumber: ID_NUMBER,
        workRightsType: "open_work_visa",
        visa: { expiresOn: "2026-12-22", number: VISA_NUMBER },
      },
    });
  });

  it("不存在的日期、月份越界、简写、带空白、infinity 拒绝；真实的闰日放行", () => {
    for (const visaExpiresOn of [
      "2026-02-30",
      "2026-13-01",
      "2026-2-3",
      " 2027-01-01 ",
      "infinity",
    ]) {
      expect(parseApprovalForm(visaForm({ visaExpiresOn }), NOW)).toEqual({
        ok: false,
        errors: { visaExpiresOn: "invalid" },
      });
    }
    expect(parseApprovalForm(visaForm({ visaExpiresOn: "2028-02-29" }), NOW).ok).toBe(true);
  });
});

describe("parseApprovalForm：签证号码（去空白后 1–32 位 ASCII 字母数字）", () => {
  function numberVerdict(value: unknown) {
    const parsed = parseApprovalForm(
      approvalInput({
        workRightsType: "open_work_visa",
        visaExpiresOn: "2031-06-01",
        visaNumber: value,
      }),
      NOW,
    );
    return parsed.ok
      ? { number: parsed.value.visa?.number }
      : { error: parsed.errors.visaNumber };
  }

  it("去首尾空白后放行；中间空白与 32 位边界之外的长度拒绝", () => {
    expect(numberVerdict(`  ${VISA_NUMBER}  `)).toEqual({ number: VISA_NUMBER });
    expect(numberVerdict("V 12345678")).toEqual({ error: "invalid" });
    expect(numberVerdict("a".repeat(32))).toEqual({ number: "a".repeat(32) });
    expect(numberVerdict("a".repeat(33))).toEqual({ error: "invalid" });
    expect(numberVerdict("V-123")).toEqual({ error: "invalid" });
  });

  it.each(controlChars)("$label：校验失败", ({ value }) => {
    expect(numberVerdict(value)).toEqual(
      value.trim() === "" ? { error: "missing" } : { error: "invalid" },
    );
  });

  // 斜杠、协议、@、近形字符、全角数字都不是 ASCII 字母数字：一律拒绝。
  it.each(slashBackslash)("$label：校验失败", ({ value }) => {
    expect(numberVerdict(value)).toEqual({ error: "invalid" });
  });

  it.each(protocolAndAt)("$label：校验失败", ({ value }) => {
    expect(numberVerdict(value)).toEqual({ error: "invalid" });
  });

  it.each(nonAsciiLookalikes)("$label：校验失败", ({ value }) => {
    expect(numberVerdict(value)).toEqual({ error: "invalid" });
  });

  it.each(fullWidthDigits)("$label：校验失败（只认 ASCII）", ({ value }) => {
    expect(numberVerdict(value)).toEqual({ error: "invalid" });
  });

  // 不可见与双向控制字符：非字符串且不 trim（BOM 除外，被 trim 掉后是
  // 合法的字母数字）。
  it.each(
    invisibleAndBidi.filter(({ label }) => !label.includes("BOM")),
  )("$label：校验失败", ({ value }) => {
    expect(numberVerdict(value)).toEqual(
      value.trim() === "" ? { error: "missing" } : { error: "invalid" },
    );
  });

  it("开头 BOM 被 trim 掉", () => {
    expect(numberVerdict("\uFEFFAcme")).toEqual({ number: "Acme" });
  });

  it.each(invisibleFormatting)("$label：校验失败", ({ value }) => {
    expect(numberVerdict(value)).toEqual(
      value.trim() === "" ? { error: "missing" } : { error: "invalid" },
    );
  });

  it.each(emptyAndLong)("$label：校验失败", ({ value }) => {
    expect(numberVerdict(value)).toEqual(
      value.trim() === "" ? { error: "missing" } : { error: "invalid" },
    );
  });

  it.each(nonStrings)("$label：missing，不抛错", ({ value }) => {
    expect(numberVerdict(value)).toEqual({ error: "missing" });
  });
});

describe("parseApprovalForm：签证项按生效类型要求", () => {
  it("开放工签缺签证项：两个错误一起收集", () => {
    expect(parseApprovalForm(approvalInput({ workRightsType: "open_work_visa" }), NOW)).toEqual({
      ok: false,
      errors: { visaExpiresOn: "invalid", visaNumber: "missing" },
    });
  });

  it("开放工签缺签证号码：只有签证号码报 missing", () => {
    expect(
      parseApprovalForm(
        approvalInput({ workRightsType: "open_work_visa", visaExpiresOn: "2031-06-01" }),
        NOW,
      ),
    ).toEqual({ ok: false, errors: { visaNumber: "missing" } });
  });

  it.each(["citizen", "resident_visa"] as const)(
    "%s：不要求签证项，表单带了也不带入结果",
    (workRightsType) => {
      expect(
        parseApprovalForm(
          approvalInput({ workRightsType, visaExpiresOn: "2020-01-01", visaNumber: "OLD123" }),
          NOW,
        ),
      ).toEqual({
        ok: true,
        value: {
          expiresOn: "2031-05-06",
          legalName: LEGAL_NAME,
          idNumber: ID_NUMBER,
          workRightsType,
        },
      });
    },
  );
});

describe("approveIdentityVerification", () => {
  beforeEach(() => {
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", DEV_BANK_ACCOUNT_ENCRYPTION_KEYS);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** 记录 encrypt 的调用次数，实际加密走正式的 encryptSensitiveText。 */
  function spyEncrypt() {
    return vi.fn(encryptSensitiveText);
  }

  it("通过：记录 verified，两列是能用 workerId + 各自字段域解回原文的密文、不含明文，有效期是 Operator 填的值", async () => {
    const { store } = makeFixture();
    await seedPending(store);
    const encrypt = spyEncrypt();

    const result = await approveIdentityVerification(
      { store, encrypt },
      "operator-1",
      "idv-1",
      approvalInput({ legalName: `  ${LEGAL_NAME}  ` }),
      NOW,
    );

    expect(result.ok).toBe(true);
    const saved = await store.latestFor("worker-1");
    expect(saved?.status).toBe("verified");
    expect(saved?.reviewedBy).toBe("operator-1");
    expect(saved?.reviewedAt).toEqual(NOW);
    expect(saved?.expiresOn).toBe("2031-05-06");
    expect(saved?.legalNameEnc).toBeDefined();
    expect(saved?.idNumberEnc).toBeDefined();
    expect(saved!.legalNameEnc).not.toContain(LEGAL_NAME);
    expect(saved!.legalNameEnc).not.toContain("Aroha");
    expect(saved!.idNumberEnc).not.toContain(ID_NUMBER);
    expect(saved!.idNumberEnc).not.toContain("123456");
    expect(decryptSensitiveText("legalName", "worker-1", saved!.legalNameEnc)).toBe(LEGAL_NAME);
    expect(decryptSensitiveText("idNumber", "worker-1", saved!.idNumberEnc)).toBe(ID_NUMBER);
    expect(encrypt).toHaveBeenCalledTimes(2);
    // 返回值同样只带密文。
    expect(JSON.stringify(result)).not.toContain(LEGAL_NAME);
    expect(JSON.stringify(result)).not.toContain(ID_NUMBER);
  });

  it("通过开放工签：visaExpiresOn 落库、visaNumberEnc 能用 workerId + visaNumber 字段域解回原文，明文与密文不进返回值", async () => {
    const { store } = makeFixture();
    await seedPending(store);
    const encrypt = spyEncrypt();

    const result = await approveIdentityVerification(
      { store, encrypt },
      "operator-1",
      "idv-1",
      approvalInput({
        workRightsType: "open_work_visa",
        visaExpiresOn: "2031-06-01",
        visaNumber: `  ${VISA_NUMBER}  `,
      }),
      NOW,
    );

    expect(result.ok).toBe(true);
    const saved = await store.latestFor("worker-1");
    expect(saved?.status).toBe("verified");
    expect(saved?.workRightsType).toBe("open_work_visa");
    expect(saved?.visaExpiresOn).toBe("2031-06-01");
    expect(saved?.visaNumberEnc).toBeDefined();
    expect(saved!.visaNumberEnc).not.toContain(VISA_NUMBER);
    expect(decryptSensitiveText("visaNumber", "worker-1", saved!.visaNumberEnc)).toBe(
      VISA_NUMBER,
    );
    expect(encrypt).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(result)).not.toContain(VISA_NUMBER);
  });

  it("通过公民：确认的类型落库、不写签证项，加密只调 2 次", async () => {
    const { store } = makeFixture();
    await seedPending(store);

    const result = await approveIdentityVerification(
      { store, encrypt: encryptSensitiveText },
      "operator-1",
      "idv-1",
      approvalInput(),
      NOW,
    );

    expect(result.ok).toBe(true);
    const saved = (await store.latestFor("worker-1"))!;
    expect(saved.workRightsType).toBe("citizen");
    expect("visaExpiresOn" in saved).toBe(false);
    expect("visaNumberEnc" in saved).toBe(false);
  });

  it("开放工签缺签证项：form-invalid 带逐字段错误，记录保持 pending、不加密、不发通知", async () => {
    const { store, fake, logger, logErrors } = makeFixture();
    await seedPending(store);
    const encrypt = spyEncrypt();

    const result = await approveIdentityVerification(
      { store, notifier: fake, logger, encrypt },
      "operator-1",
      "idv-1",
      approvalInput({ workRightsType: "open_work_visa" }),
      NOW,
    );

    expect(result).toEqual({
      ok: false,
      error: "form-invalid",
      errors: { visaExpiresOn: "invalid", visaNumber: "missing" },
    });
    const latest = await store.latestFor("worker-1");
    expect(latest?.status).toBe("pending");
    expect(latest?.workRightsType).toBeUndefined();
    expect(encrypt).not.toHaveBeenCalled();
    expect(await fake.listFor("worker-1", { limit: 50 })).toEqual([]);
    expect(logErrors).toEqual([]);
  });

  it("通过后记录离开队列；Worker 恰好收到一条 verified: true 的通知，别的 Worker 收不到，不记日志", async () => {
    const { store, fake, logger, logErrors } = makeFixture();
    await seedPending(store);

    await approveIdentityVerification(
      { store, notifier: fake, logger, encrypt: encryptSensitiveText },
      "operator-1",
      "idv-1",
      approvalInput(),
      NOW,
    );

    expect(await store.listPending()).toEqual([]);
    const notifications = await fake.listFor("worker-1", { limit: 50 });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.event).toEqual({
      kind: "identityVerificationReviewed",
      verificationId: "idv-1",
      verified: true,
    });
    expect(await fake.listFor("worker-2", { limit: 50 })).toEqual([]);
    expect(logErrors).toEqual([]);
  });

  it("publish 抛错：审核仍生效，日志固定文案恰好 1 条、不含姓名与证件号", async () => {
    const { store, logger, logErrors } = makeFixture();
    await seedPending(store);
    const notifier = new FakeNotifier();
    notifier.publish = async () => {
      throw new Error(`write failed ${LEGAL_NAME} ${ID_NUMBER}`);
    };

    const result = await approveIdentityVerification(
      { store, notifier, logger, encrypt: encryptSensitiveText },
      "operator-1",
      "idv-1",
      approvalInput(),
      NOW,
    );

    expect(result.ok).toBe(true);
    expect((await store.latestFor("worker-1"))?.status).toBe("verified");
    expect(logErrors).toEqual([["notification identityVerificationReviewed idv-1: Error"]]);
  });

  it("表单非法：form-invalid 带逐字段错误，记录保持 pending、不加密、不发通知", async () => {
    const { store, fake, logger, logErrors } = makeFixture();
    await seedPending(store);
    const encrypt = spyEncrypt();

    const result = await approveIdentityVerification(
      { store, notifier: fake, logger, encrypt },
      "operator-1",
      "idv-1",
      {
        expiresOn: "2026-12-22",
        legalName: "",
        idNumber: " \t ",
        workRightsType: "",
        visaExpiresOn: undefined,
        visaNumber: undefined,
      },
      NOW,
    );

    expect(result).toEqual({
      ok: false,
      error: "form-invalid",
      errors: {
        expiresOn: "invalid",
        legalName: "required",
        idNumber: "required",
        workRightsType: "invalid",
      },
    });
    const latest = await store.latestFor("worker-1");
    expect(latest?.status).toBe("pending");
    expect(latest?.expiresOn).toBe("2030-01-01");
    expect(encrypt).not.toHaveBeenCalled();
    expect(await fake.listFor("worker-1", { limit: 50 })).toEqual([]);
    expect(logErrors).toEqual([]);
  });

  it("按 id 单查记录：listPending 调用 0 次、findById 恰好 1 次（#2648）", async () => {
    const { store, fake } = makeFixture();
    await seedPending(store);
    const calls = new Map<string | symbol, number>();
    const counted = new Proxy(store, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          calls.set(prop, (calls.get(prop) ?? 0) + 1);
          return value.apply(target, args);
        };
      },
    });

    const result = await approveIdentityVerification(
      { store: counted, notifier: fake, encrypt: spyEncrypt() },
      "operator-1",
      "idv-1",
      approvalInput(),
      NOW,
    );

    expect(result.ok).toBe(true);
    expect((await store.latestFor("worker-1"))?.status).toBe("verified");
    expect(calls.get("listPending") ?? 0).toBe(0);
    expect(calls.get("findById")).toBe(1);
  });

  it("已驳回 / 不存在的 id：not-pending，不加密、不改记录、不发通知", async () => {
    const { store, fake } = makeFixture();
    await seedPending(store);
    await rejectIdentityVerification({ store }, "operator-1", "idv-1", "blurry", NOW);
    const encrypt = spyEncrypt();

    for (const id of ["idv-1", "idv-missing"]) {
      const result = await approveIdentityVerification(
        { store, notifier: fake, encrypt },
        "operator-2",
        id,
        approvalInput(),
        NOW,
      );
      expect(result).toEqual({ ok: false, error: "not-pending" });
    }

    const latest = await store.latestFor("worker-1");
    expect(latest?.status).toBe("rejected");
    expect(latest?.reviewedBy).toBe("operator-1");
    expect(latest?.legalNameEnc).toBeUndefined();
    expect(encrypt).not.toHaveBeenCalled();
    expect(await fake.listFor("worker-1", { limit: 50 })).toEqual([]);
  });

  it("加密失败（密钥配置坏了）：抛固定文案、不含明文，记录保持 pending，不发通知", async () => {
    const { store, fake } = makeFixture();
    await seedPending(store);
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", "not-a-key");

    const caught = await approveIdentityVerification(
      { store, notifier: fake, encrypt: encryptSensitiveText },
      "operator-1",
      "idv-1",
      approvalInput(),
      NOW,
    ).catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).not.toContain(LEGAL_NAME);
    expect(message).not.toContain(ID_NUMBER);
    expect((await store.latestFor("worker-1"))?.status).toBe("pending");
    expect(await fake.listFor("worker-1", { limit: 50 })).toEqual([]);
  });
});
