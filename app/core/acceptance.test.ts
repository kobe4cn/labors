import { describe, expect, it } from "vitest";

import {
  ACCEPTANCE_WINDOW_MS,
  MAX_REJECTION_REASON_LENGTH,
  REMINDER_BEFORE_MS,
  REWORK_WINDOW_MS,
  isAcceptanceDue,
  isReminderDue,
  isReworkExpired,
  nextAfterRejection,
  validateRejection,
} from "./acceptance";
import { MAX_PHOTOS } from "./photo-limits";
import type { Assignment, Rejection } from "./ports";

const SUBMITTED_AT = new Date("2026-12-08T08:00:00.000Z");
const DUE_AT = new Date(SUBMITTED_AT.getTime() + ACCEPTANCE_WINDOW_MS);

/** status = evidenceSubmitted、提交时刻可指定的 Assignment。 */
function evidenceSubmittedAt(submittedAt: Date): Assignment {
  return {
    id: "a1",
    jobId: "j1",
    workerId: "w1",
    requesterId: "r1",
    status: "evidenceSubmitted",
    grabbedAt: new Date("2026-12-08T00:00:00.000Z"),
    evidence: {
      photoRefs: ["photo-1"],
      note: { text: "Fridge moved.", lang: "en" },
      submittedAt,
    },
    variations: [],
    rejections: [],
  };
}

/** 一条打回记录，只指定时刻（isReworkExpired / nextAfterRejection 共用）。 */
function rejectionAt(rejectedAt: Date): Rejection {
  return {
    reason: { text: "Not clean enough.", lang: "en" },
    photoRefs: ["photo-9"],
    rejectedAt,
  };
}

describe("isAcceptanceDue", () => {
  it("时限常量是 72 小时", () => {
    expect(ACCEPTANCE_WINDOW_MS).toBe(72 * 3600_000);
  });

  it("距提交差 1ms 不到 72 小时：未到期", () => {
    const now = new Date(DUE_AT.getTime() - 1);
    expect(isAcceptanceDue(evidenceSubmittedAt(SUBMITTED_AT), now)).toBe(
      false,
    );
  });

  it("距提交正好 72 小时：到期", () => {
    expect(isAcceptanceDue(evidenceSubmittedAt(SUBMITTED_AT), DUE_AT)).toBe(
      true,
    );
  });

  it("距提交超过 72 小时：到期", () => {
    const now = new Date(DUE_AT.getTime() + 24 * 3600_000);
    expect(isAcceptanceDue(evidenceSubmittedAt(SUBMITTED_AT), now)).toBe(true);
  });

  it("不是 evidenceSubmitted（如 checkedIn）时：无论过多久都不到期", () => {
    const assignment: Assignment = {
      ...evidenceSubmittedAt(SUBMITTED_AT),
      status: "checkedIn",
      evidence: undefined,
    };
    expect(isAcceptanceDue(assignment, DUE_AT)).toBe(false);
  });

  it("evidenceSubmitted 但缺少 evidence（防御非法状态）：不到期", () => {
    const assignment: Assignment = {
      ...evidenceSubmittedAt(SUBMITTED_AT),
      evidence: undefined,
    };
    expect(isAcceptanceDue(assignment, DUE_AT)).toBe(false);
  });
});

/** 提醒窗口起点：距提交满 60 小时（72 小时窗口剩 12 小时）。 */
const REMINDER_FROM_AT = new Date(
  SUBMITTED_AT.getTime() + ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS,
);

describe("isReminderDue", () => {
  it("提前量常量是 12 小时", () => {
    expect(REMINDER_BEFORE_MS).toBe(12 * 3600_000);
  });

  it("距提交差 1ms 不满 60 小时：不提醒", () => {
    const now = new Date(REMINDER_FROM_AT.getTime() - 1);
    expect(isReminderDue(evidenceSubmittedAt(SUBMITTED_AT), now)).toBe(false);
  });

  it("距提交正好满 60 小时（剩 12 小时）：该提醒", () => {
    expect(isReminderDue(evidenceSubmittedAt(SUBMITTED_AT), REMINDER_FROM_AT)).toBe(
      true,
    );
  });

  it("窗口内（距提交 71 小时 59 分）：该提醒", () => {
    const now = new Date(DUE_AT.getTime() - 60_000);
    expect(isReminderDue(evidenceSubmittedAt(SUBMITTED_AT), now)).toBe(true);
  });

  it("距提交正好满 72 小时：不提醒（自动 Acceptance 接管，不补发）", () => {
    expect(isReminderDue(evidenceSubmittedAt(SUBMITTED_AT), DUE_AT)).toBe(
      false,
    );
  });

  it("距提交超过 72 小时：不提醒", () => {
    const now = new Date(DUE_AT.getTime() + 24 * 3600_000);
    expect(isReminderDue(evidenceSubmittedAt(SUBMITTED_AT), now)).toBe(false);
  });

  it("本次提交已提醒过（reminderSentAt 晚于 submittedAt）：不再提醒", () => {
    const assignment: Assignment = {
      ...evidenceSubmittedAt(SUBMITTED_AT),
      reminderSentAt: new Date(REMINDER_FROM_AT.getTime() + 3600_000),
    };
    const now = new Date(REMINDER_FROM_AT.getTime() + 2 * 3600_000);
    expect(isReminderDue(assignment, now)).toBe(false);
  });

  it("Rework 重交带回旧 reminderSentAt（早于新 submittedAt）：对新提交再提醒一次", () => {
    // 第一次提交在 T0，T0+61h 提醒过；T0+70h 重交（submittedAt 重新起算），
    // 旧 reminderSentAt 早于新 submittedAt，新提交的 60–72h 窗口照常提醒
    const resubmittedAt = new Date(SUBMITTED_AT.getTime() + 70 * 3600_000);
    const assignment: Assignment = {
      ...evidenceSubmittedAt(resubmittedAt),
      reminderSentAt: new Date(SUBMITTED_AT.getTime() + 61 * 3600_000),
    };
    expect(
      isReminderDue(
        assignment,
        new Date(resubmittedAt.getTime() + 61 * 3600_000),
      ),
    ).toBe(true);
  });

  it("不是 evidenceSubmitted（如 rejected）时：不提醒", () => {
    const assignment: Assignment = {
      ...evidenceSubmittedAt(SUBMITTED_AT),
      status: "rejected",
      rejections: [rejectionAt(REMINDER_FROM_AT)],
    };
    expect(isReminderDue(assignment, REMINDER_FROM_AT)).toBe(false);
  });

  it("evidenceSubmitted 但缺少 evidence（防御非法状态）：不提醒", () => {
    const assignment: Assignment = {
      ...evidenceSubmittedAt(SUBMITTED_AT),
      evidence: undefined,
    };
    expect(isReminderDue(assignment, REMINDER_FROM_AT)).toBe(false);
  });
});

const LAST_REJECTED_AT = new Date("2026-12-08T10:00:00.000Z");
const REWORK_DUE_AT = new Date(LAST_REJECTED_AT.getTime() + REWORK_WINDOW_MS);

/** status = rejected、带指定打回记录的 Assignment。 */
function rejectedAssignmentWith(rejections: Rejection[]): Assignment {
  return {
    ...evidenceSubmittedAt(SUBMITTED_AT),
    status: "rejected",
    rejections,
  };
}

describe("isReworkExpired", () => {
  it("时限常量是 48 小时", () => {
    expect(REWORK_WINDOW_MS).toBe(48 * 3600_000);
  });

  it("距最后一次打回差 1ms 不到 48 小时：未到期", () => {
    const now = new Date(REWORK_DUE_AT.getTime() - 1);
    expect(
      isReworkExpired(rejectedAssignmentWith([rejectionAt(LAST_REJECTED_AT)]), now),
    ).toBe(false);
  });

  it("距最后一次打回正好 48 小时：到期（>= 与 72 小时规则一致）", () => {
    expect(
      isReworkExpired(rejectedAssignmentWith([rejectionAt(LAST_REJECTED_AT)]), REWORK_DUE_AT),
    ).toBe(true);
  });

  it("距最后一次打回超过 48 小时：到期", () => {
    const now = new Date(REWORK_DUE_AT.getTime() + 24 * 3600_000);
    expect(
      isReworkExpired(rejectedAssignmentWith([rejectionAt(LAST_REJECTED_AT)]), now),
    ).toBe(true);
  });

  it("不是 rejected（如 evidenceSubmitted，Rework 重交后）时：无论距打回多久都不到期", () => {
    const assignment: Assignment = {
      ...rejectedAssignmentWith([rejectionAt(LAST_REJECTED_AT)]),
      status: "evidenceSubmitted",
    };
    expect(isReworkExpired(assignment, REWORK_DUE_AT)).toBe(false);
  });

  it("rejected 但缺少 rejections（防御非法状态）：不到期", () => {
    expect(isReworkExpired(rejectedAssignmentWith([]), REWORK_DUE_AT)).toBe(
      false,
    );
  });

  it("多条 rejections 时取最后一条：早一次打回已过 48 小时、最后一次未满，仍不到期", () => {
    const earlier = rejectionAt(
      new Date(LAST_REJECTED_AT.getTime() - 72 * 3600_000),
    );
    const assignment = rejectedAssignmentWith([
      earlier,
      rejectionAt(LAST_REJECTED_AT),
    ]);
    // 取最后一条：未到期；若错误地取第一条会误判为到期
    expect(
      isReworkExpired(assignment, new Date(REWORK_DUE_AT.getTime() - 1)),
    ).toBe(false);
    expect(isReworkExpired(assignment, REWORK_DUE_AT)).toBe(true);
  });
});

/** validateRejection 的合法输入（每个用例改一处）。 */
function validRejectionInput() {
  return {
    reason: { text: "Fridge door is scratched.", lang: "en" },
    photos: ["rejection-photo-bytes"],
  };
}

describe("validateRejection（验收标准逐行）", () => {
  it("input 本身非对象被拒（null、undefined、数字、字符串）", () => {
    for (const bad of [null, undefined, 123, "x"]) {
      expect(() => validateRejection(bad), `${String(bad)}`).toThrow(
        /must be an object/,
      );
    }
  });

  it("reason 缺失或非对象被拒", () => {
    for (const bad of [undefined, null, 123, "broken"]) {
      expect(() =>
        validateRejection({ ...validRejectionInput(), reason: bad }),
      ).toThrow(/reason must be an object/);
    }
  });

  it("reason.text 非字符串被拒", () => {
    for (const bad of [123, null, undefined, true, { text: "hi" }, ["hi"]]) {
      expect(() =>
        validateRejection({
          ...validRejectionInput(),
          reason: { text: bad },
        }),
        `${JSON.stringify(bad)}`,
      ).toThrow(/must be a string/);
    }
  });

  it("reason.text 空串被拒", () => {
    expect(() =>
      validateRejection({ ...validRejectionInput(), reason: { text: "" } }),
    ).toThrow(/empty/);
  });

  it("reason.text 只有空白被拒（含全角空格）", () => {
    expect(() =>
      validateRejection({ ...validRejectionInput(), reason: { text: "   " } }),
    ).toThrow(/blank/);
    expect(() =>
      validateRejection({ ...validRejectionInput(), reason: { text: "　" } }),
    ).toThrow(/blank/);
  });

  it(`超过 ${MAX_REJECTION_REASON_LENGTH} 字符被拒；恰好 ${MAX_REJECTION_REASON_LENGTH} 字符接受`, () => {
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        reason: { text: "a".repeat(MAX_REJECTION_REASON_LENGTH + 1) },
      }),
    ).toThrow(/500/);
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        reason: { text: "a".repeat(MAX_REJECTION_REASON_LENGTH) },
      }),
    ).not.toThrow();
  });

  it("TAB 被拒", () => {
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        reason: { text: "a\tb" },
      }),
    ).toThrow(/control/);
  });

  it("LF 被拒（与 chat 放行 LF 不同：打回理由是单行文本）", () => {
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        reason: { text: "第一行\n第二行" },
      }),
    ).toThrow(/control/);
  });

  it("CR 被拒，且 CRLF 不做规范化（照原文校验）", () => {
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        reason: { text: "a\rb" },
      }),
    ).toThrow(/control/);
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        reason: { text: "第一行\r\n第二行" },
      }),
    ).toThrow(/control/);
  });

  it("NUL 被拒（PostgreSQL 的 text/jsonb 都不接受 NUL）", () => {
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        reason: { text: "\0" },
      }),
    ).toThrow(/control/);
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        reason: { text: "a\0b" },
      }),
    ).toThrow(/control/);
  });

  it("其他 C0 控制字符被拒（VT、FF、SOH、US）", () => {
    for (const ch of ["\u000b", "\u000c", "\u0001", "\u001f"]) {
      expect(() =>
        validateRejection({
          ...validRejectionInput(),
          reason: { text: `a${ch}b` },
        }),
      ).toThrow(/control/);
    }
  });

  it("DEL（\\u007f）被拒", () => {
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        reason: { text: "a\u007fb" },
      }),
    ).toThrow(/control/);
  });

  it("photos 空数组被拒", () => {
    expect(() =>
      validateRejection({ ...validRejectionInput(), photos: [] }),
    ).toThrow(/photos/);
  });

  it("photos 非数组被拒", () => {
    for (const bad of ["x", 123, null, undefined, { length: 1 }]) {
      expect(() =>
        validateRejection({ ...validRejectionInput(), photos: bad }),
        `${JSON.stringify(bad)}`,
      ).toThrow(/photos/);
    }
  });

  it("photos 里夹着非照片载荷（会让 put 中途失败、留下孤儿照片）被拒", () => {
    for (const bad of [
      123,
      null,
      undefined,
      {},
      ["nested"],
      true,
      // 对象形式只认 data 是 Uint8Array 的（#1402）：别的字节容器、
      // 字段名不对、空对象 / 空数组都算不上照片载荷。
      { data: "x" },
      { data: null },
      { data: [1, 2] },
      { data: new ArrayBuffer(2) },
      { bytes: new Uint8Array([1]) },
      [],
      new ArrayBuffer(2),
    ]) {
      expect(() =>
        validateRejection({
          ...validRejectionInput(),
          photos: ["ok-photo", bad],
        }),
        `${JSON.stringify(bad)}`,
      ).toThrow(/photos/);
    }
    // 载荷的旧形式（字节 / 字符串）与对象形式都通过
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        photos: [
          new Uint8Array([1, 2, 3]),
          "base64-or-ref",
          { data: new Uint8Array([1]), contentType: "image/png" },
        ],
      }),
    ).not.toThrow();
  });

  // 对象形式照片（#1402）放行：contentType 不参与这里的校验——白名单外
  // 的值、非字符串、缺省都只会在 put 前变成 undefined，不能让打回被拒
  //（否则 Requester 上传一张浏览器认不出类型的照片就打回不了）。
  it("对象形式照片放行，contentType 不参与校验（#1402）", () => {
    for (const contentType of [
      "image/jpeg",
      "text/html",
      "IMAGE/JPEG",
      "image/jpeg; charset=x",
      "",
      undefined,
      null,
      42,
      ["image/png"],
      { contentType: "image/png" },
    ]) {
      expect(() =>
        validateRejection({
          ...validRejectionInput(),
          photos: [
            "old-form",
            { data: new Uint8Array([1, 2, 3]), contentType },
          ],
        }),
        `${JSON.stringify(contentType)}`,
      ).not.toThrow();
    }
    // 没有 contentType 字段的对象形式同样放行
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        photos: [{ data: new Uint8Array([1]) }],
      }),
    ).not.toThrow();
  });

  it(`photos 恰好 ${MAX_PHOTOS} 张通过，第 ${MAX_PHOTOS + 1} 张被拒（#138）`, () => {
    const atLimit = Array.from(
      { length: MAX_PHOTOS },
      (_, index) => `rejection-photo-${index}`,
    );
    expect(() =>
      validateRejection({ ...validRejectionInput(), photos: atLimit }),
    ).not.toThrow();
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        photos: [...atLimit, "one-too-many"],
      }),
    ).toThrow(/photos/);
  });

  it("合法理由照原文通过：反斜杠、// 开头、全角斜杠、中文；lang 不校验", () => {
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        reason: { text: "a\\b", lang: "en" },
      }),
    ).not.toThrow();
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        reason: { text: "//example.com", lang: "zh-Hans" },
      }),
    ).not.toThrow();
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        reason: { text: "／etc／passwd", lang: "" },
      }),
    ).not.toThrow();
    expect(() =>
      validateRejection({
        ...validRejectionInput(),
        reason: { text: "冰箱门刮花了，请重新处理", lang: "zh-Hans" },
      }),
    ).not.toThrow();
  });
});

describe("nextAfterRejection", () => {
  const REJECTED_AT = new Date("2026-12-08T10:00:00.000Z");

  it("第一次打回：status → rejected，rejections 追加一条，没有 disputedAt", () => {
    const assignment = evidenceSubmittedAt(SUBMITTED_AT);

    const next = nextAfterRejection(assignment, rejectionAt(REJECTED_AT), REJECTED_AT);

    expect(next.status).toBe("rejected");
    expect(next.rejections).toHaveLength(1);
    expect(next.rejections[0]).toEqual(rejectionAt(REJECTED_AT));
    expect(next.disputedAt).toBeUndefined();
    // 其余字段原样保留
    expect(next.id).toBe(assignment.id);
    expect(next.evidence).toEqual(assignment.evidence);
    // 原 Assignment 不被改动
    expect(assignment.status).toBe("evidenceSubmitted");
    expect(assignment.rejections).toEqual([]);
  });

  it("第二次打回：status → disputed、disputedAt 为当时时间、rejections 两条", () => {
    const first = nextAfterRejection(
      evidenceSubmittedAt(SUBMITTED_AT),
      rejectionAt(REJECTED_AT),
      REJECTED_AT,
    );

    const SECOND_AT = new Date(REJECTED_AT.getTime() + 3600_000);
    const second = nextAfterRejection(
      { ...first, status: "evidenceSubmitted" },
      rejectionAt(SECOND_AT),
      SECOND_AT,
    );

    expect(second.status).toBe("disputed");
    expect(second.disputedAt).toEqual(SECOND_AT);
    expect(second.rejections).toHaveLength(2);
    expect(second.rejections[1].rejectedAt).toEqual(SECOND_AT);
  });

  it("按 rejections 条数判断，不按当前状态：evidenceSubmitted 但已有一条打回也进 disputed", () => {
    const assignment: Assignment = {
      ...evidenceSubmittedAt(SUBMITTED_AT),
      rejections: [rejectionAt(REJECTED_AT)],
    };

    const next = nextAfterRejection(
      assignment,
      rejectionAt(new Date(REJECTED_AT.getTime() + 60_000)),
      new Date(REJECTED_AT.getTime() + 60_000),
    );

    expect(next.status).toBe("disputed");
  });
});
