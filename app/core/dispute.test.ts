import { describe, expect, it, vi } from "vitest";

import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  invisibleAndBidi,
  invisibleFormatting,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";
import { balances, type LedgerEntry } from "./ledger";
// 支付手续费保持 0（#2959 前的口径）：裁决写账的分录组断言是两笔口径
// 写的；三项合计本身由 marketplace.test.ts 的 #2959 用例专测。
import { useZeroPaymentFee } from "../test/fee-rate-fixtures";
import { MAX_REJECTION_REASON_LENGTH, REWORK_WINDOW_MS } from "./acceptance";
import { createMarketplace } from "./marketplace";
import { preconditionOf } from "./marketplace/shared";
import {
  BadFaithFlagStateError,
  createDisputes,
  DisputeAccessError,
  DisputeAlreadyExistsError,
  DisputeSelfConfirmationError,
  DisputeStateError,
  DisputeVerdictError,
  disputeSettlementEntries,
  InMemoryDisputeStore,
  parseWorkerBps,
  validateDisputeRaiseInput,
  validateDisputeStatement,
} from "./dispute";
import type { DisputeStore } from "./dispute";
import { MAX_CLAIM_DESCRIPTION_LENGTH } from "./warranty-claim";
import { checkInOpensAt } from "./check-in-rejected";
import { noShowRule } from "./no-show-rule";
import type {
  Assignment,
  AssignmentPrecondition,
  AssignmentStatus,
  Job,
} from "./ports";
import { matchesAssignmentPrecondition } from "./marketplace/shared";
import { disputeStoreContract } from "./dispute-contract";
import { disputePendingPageContract } from "./dispute-pending-page-contract";

describe("parseWorkerBps", () => {
  it("放行 1–9999 的整数", () => {
    expect(parseWorkerBps(1)).toBe(1);
    expect(parseWorkerBps(5_000)).toBe(5_000);
    expect(parseWorkerBps(9_999)).toBe(9_999);
  });

  it.each([
    { label: "0（应改用全退）", value: 0 },
    { label: "10000（应改用全付）", value: 10_000 },
    { label: "负数", value: -1 },
    { label: "小数", value: 1.5 },
    { label: "NaN", value: Number.NaN },
    { label: "Infinity", value: Number.POSITIVE_INFINITY },
    { label: "超大数", value: 9_007_199_254_740_991 },
  ])("拒绝越界与非整数的数值：$label", ({ value }) => {
    expect(() => parseWorkerBps(value)).toThrow(DisputeVerdictError);
  });

  // nonStrings 是为「字符串字段」设计的用例集，其中的数字 42 对数字
  // 字段是合法值（验收标准：1–9999 的整数放行），滤掉后其余用例
  // （null、undefined、对象、数组、Symbol）都必须拒。
  it.each(nonStrings.filter((c) => typeof c.value !== "number"))(
    "拒绝非数值：$label",
    ({ value }) => {
      expect(() => parseWorkerBps(value)).toThrow(DisputeVerdictError);
    },
  );

  it.each(emptyAndLong)("拒绝字符串（含空串与超长串）：$label", ({ value }) => {
    expect(() => parseWorkerBps(value)).toThrow(DisputeVerdictError);
  });
});

describe("disputeSettlementEntries", () => {
  const NOW = new Date("2026-12-11T08:00:00.000Z");

  function buildJob(price: number): Job {
    return {
      id: "job-1",
      requesterId: "req-1",
      title: "Fix the fence",
      description: { text: "Fix the fence", lang: "en" },
      price,
      timeWindow: { start: NOW, end: new Date(NOW.getTime() + 3_600_000) },
      status: "grabbed",
      publishedAt: NOW,
    };
  }

  function buildAssignment(variations: Assignment["variations"]) {
    return {
      id: "asg-1",
      jobId: "job-1",
      workerId: "wk-1",
      requesterId: "req-1",
      status: "disputed" as const,
      grabbedAt: NOW,
      variations,
      rejections: [],
    } satisfies Assignment;
  }

  it("全付 Worker：SECURED 全额转入 PAYABLE，基数含已批准 Variation", () => {
    const job = buildJob(10_000);
    const assignment = buildAssignment([
      {
        amount: 2_000,
        status: "approved",
        note: { text: "Stairs", lang: "en" },
        proposedAt: NOW,
        respondedAt: NOW,
      },
      {
        amount: 3_000,
        status: "pending",
        note: { text: "Second mover", lang: "en" },
        proposedAt: NOW,
      },
      {
        amount: 4_000,
        status: "rejected",
        note: { text: "Extra parts", lang: "en" },
        proposedAt: NOW,
        respondedAt: NOW,
      },
    ]);
    expect(
      disputeSettlementEntries({ kind: "payWorker", job, assignment, at: NOW }),
    ).toEqual([
      {
        at: NOW,
        from: "SECURED:job-1",
        to: "PAYABLE:wk-1",
        amount: 12_000,
        jobId: "job-1",
        memo: "Dispute: Pay Worker",
      },
    ]);
  });

  it("全退 Requester：SECURED 全额退回，不产生任何 FEE 分录（#22 决定 1A）", () => {
    const job = buildJob(10_000);
    const assignment = buildAssignment([]);
    const entries = disputeSettlementEntries({
      kind: "refundRequester",
      job,
      assignment,
      at: NOW,
    });
    expect(entries).toEqual([
      {
        at: NOW,
        from: "SECURED:job-1",
        to: "REQUESTER:req-1",
        amount: 10_000,
        jobId: "job-1",
        memo: "Dispute: Refund Requester",
      },
    ]);
    expect(entries.some((e) => e.from === "FEE" || e.to === "FEE")).toBe(false);
  });

  it("拆分：两条分录，Worker 向下取整到分，余数归 Requester，合计等于基数", () => {
    const job = buildJob(10_001);
    const assignment = buildAssignment([]);
    const entries = disputeSettlementEntries({
      kind: "split",
      workerBps: 5_000,
      job,
      assignment,
      at: NOW,
    });
    expect(entries).toEqual([
      {
        at: NOW,
        from: "SECURED:job-1",
        to: "PAYABLE:wk-1",
        amount: 5_000,
        jobId: "job-1",
        memo: "Dispute: Split Worker Share",
      },
      {
        at: NOW,
        from: "SECURED:job-1",
        to: "REQUESTER:req-1",
        amount: 5_001,
        jobId: "job-1",
        memo: "Dispute: Split Requester Share",
      },
    ]);
  });

  it.each([
    { label: "bps=1", workerBps: 1, expectedWorker: 1 },
    { label: "bps=9999", workerBps: 9_999, expectedWorker: 9_999 },
  ])("拆分边界：基数 10000、$label 时 Worker 份额为 $expectedWorker", ({
    workerBps,
    expectedWorker,
  }) => {
    const job = buildJob(10_000);
    const assignment = buildAssignment([]);
    const entries = disputeSettlementEntries({
      kind: "split",
      workerBps,
      job,
      assignment,
      at: NOW,
    });
    expect(entries.map((e) => [e.to, e.amount])).toEqual([
      ["PAYABLE:wk-1", expectedWorker],
      ["REQUESTER:req-1", 10_000 - expectedWorker],
    ]);
  });

  it("拆分向下取整让 Worker 份额为 0 时，只输出给 Requester 的那一条", () => {
    const job = buildJob(99);
    const assignment = buildAssignment([]);
    expect(
      disputeSettlementEntries({
        kind: "split",
        workerBps: 1,
        job,
        assignment,
        at: NOW,
      }),
    ).toEqual([
      {
        at: NOW,
        from: "SECURED:job-1",
        to: "REQUESTER:req-1",
        amount: 99,
        jobId: "job-1",
        memo: "Dispute: Split Requester Share",
      },
    ]);
  });

  it("拆分基数只有 1 分且向下取整归零时，不输出金额为 0 的分录", () => {
    const job = buildJob(1);
    const assignment = buildAssignment([]);
    expect(
      disputeSettlementEntries({
        kind: "split",
        workerBps: 9_999,
        job,
        assignment,
        at: NOW,
      }),
    ).toEqual([
      {
        at: NOW,
        from: "SECURED:job-1",
        to: "REQUESTER:req-1",
        amount: 1,
        jobId: "job-1",
        memo: "Dispute: Split Requester Share",
      },
    ]);
  });

  it("拆分缺 workerBps 或不合法时抛 DisputeVerdictError", () => {
    const job = buildJob(10_000);
    const assignment = buildAssignment([]);
    expect(() =>
      disputeSettlementEntries({ kind: "split", job, assignment, at: NOW }),
    ).toThrow(DisputeVerdictError);
    expect(() =>
      disputeSettlementEntries({
        kind: "split",
        workerBps: 0,
        job,
        assignment,
        at: NOW,
      }),
    ).toThrow(DisputeVerdictError);
  });

  it("Rework 不动钱，返回空数组", () => {
    const job = buildJob(10_000);
    const assignment = buildAssignment([]);
    expect(
      disputeSettlementEntries({ kind: "rework", job, assignment, at: NOW }),
    ).toEqual([]);
  });

  it("全退与拆分结算后 FEE 余额不变、SECURED 正好清零", () => {
    const job = buildJob(10_000);
    const assignment = buildAssignment([]);
    // 发布时的两条入账：Secured Amount 与 Service Fee（marketplace.ts）
    const funding: LedgerEntry[] = [
      {
        id: "l-0",
        at: NOW,
        from: "REQUESTER:req-1",
        to: "SECURED:job-1",
        amount: 10_000,
        jobId: "job-1",
        memo: "Secured Amount",
      },
      {
        id: "l-1",
        at: NOW,
        from: "REQUESTER:req-1",
        to: "FEE",
        amount: 600,
        jobId: "job-1",
        memo: "Service Fee",
      },
    ];
    for (const kind of ["refundRequester", "split"] as const) {
      const settled = disputeSettlementEntries({
        kind,
        workerBps: 5_000,
        job,
        assignment,
        at: NOW,
      }).map((e, i) => ({ ...e, id: `d-${i}` }));
      const after = balances([...funding, ...settled]);
      expect(after.get("FEE")).toBe(600);
      expect(after.get("SECURED:job-1")).toBe(0);
    }
  });
});

describe("validateDisputeRaiseInput（外部输入，#657）", () => {
  it("合法输入：statement 原样解析，photos 缺省为 []、三种载荷形状都放行", () => {
    const statement = { text: "Carpet was not cleaned.", lang: "en" };
    expect(
      validateDisputeRaiseInput({ statement }),
    ).toEqual({ statement, photos: [] });

    const photos = [
      "photo-bytes",
      new Uint8Array([1, 2, 3]),
      { data: new Uint8Array([4]), contentType: "image/png" },
    ];
    expect(
      validateDisputeRaiseInput({ statement, photos }),
    ).toEqual({ statement, photos });
  });

  it.each([
    { label: "null", value: null },
    { label: "数组", value: [] },
    { label: "字符串", value: "statement" },
    { label: "数字", value: 42 },
  ])("input 不是普通对象时拒绝：$label", ({ value }) => {
    expect(() => validateDisputeRaiseInput(value)).toThrow(
      /must be an object/,
    );
  });

  it("statement 缺失或不是对象时拒绝", () => {
    expect(() => validateDisputeRaiseInput({})).toThrow(/dispute statement/);
    expect(() =>
      validateDisputeRaiseInput({ statement: "not an object" }),
    ).toThrow(/dispute statement/);
  });

  // #1374：说明允许换行，controlChars 里含 LF / CR 的几条不再是「拒绝」
  // 的用例（改由下面 validateDisputeStatement 的换行用例按新规则断言）。
  // 按 value 过滤，并锁住过滤后仍有用例——全被滤掉时 it.each 会空过。
  const rejectedControlChars = controlChars.filter(
    ({ value }) => !/[\r\n]/.test(value),
  );
  it("controlChars 过滤掉含换行的用例后仍非空（否则下面的 it.each 空过）", () => {
    expect(rejectedControlChars.length).toBeGreaterThan(0);
    // 被滤掉的正是 LF / CR 那几条：TAB、NUL、VT、FF、DEL 都还在。
    expect(rejectedControlChars.map(({ value }) => value)).toContain("\u0000");
    expect(rejectedControlChars.map(({ value }) => value)).toContain("\t");
    expect(controlChars.length - rejectedControlChars.length).toBeGreaterThan(0);
  });
  it.each(rejectedControlChars)(
    "statement.text 拒绝控制字符：$label",
    ({ value }) => {
      expect(() =>
        validateDisputeRaiseInput({ statement: { text: value, lang: "en" } }),
      ).toThrow(/empty|blank|control characters/);
    },
  );

  it.each(emptyAndLong)("statement.text 拒绝空串与超长：$label", ({ value }) => {
    expect(() =>
      validateDisputeRaiseInput({ statement: { text: value, lang: "en" } }),
    ).toThrow(/empty|blank|exceed/);
  });

  it.each(nonStrings)("statement.text 拒绝非字符串：$label", ({ value }) => {
    expect(() =>
      validateDisputeRaiseInput({ statement: { text: value, lang: "en" } }),
    ).toThrow(/must be a string/);
  });

  it.each([
    ...slashBackslash,
    ...nonAsciiLookalikes,
    { label: "协议相对开头 //evil.com", value: "//evil.com" },
  ])(
    "反斜杠、// 开头与非 ASCII 近形字符是合法正文，照原文放行：$label",
    ({ value }) => {
      const parsed = validateDisputeRaiseInput({
        statement: { text: value, lang: "en" },
      });
      // 存进去的值和输入完全一致（渲染时转义，不在校验层改写）
      expect(parsed.statement).toEqual({ text: value, lang: "en" });
    },
  );

  it.each([
    { label: "字符串", value: "photo-bytes" },
    { label: "数字", value: 42 },
    { label: "null", value: null },
    { label: "对象", value: { data: "not uint8" } },
    { label: "没有 data 的对象", value: { contentType: "image/png" } },
  ])("photos 不是数组时拒绝：$label", ({ value }) => {
    expect(() =>
      validateDisputeRaiseInput({
        statement: { text: "ok", lang: "en" },
        photos: value,
      }),
    ).toThrow(/photos must be an array/);
  });

  it.each([
    { label: "数字", value: 42 },
    { label: "null", value: null },
    { label: "字符串元素的对象", value: { data: "not uint8" } },
    { label: "没有 data 的对象", value: { contentType: "image/png" } },
  ])("photos 元素形状不对时拒绝：$label", ({ value }) => {
    expect(() =>
      validateDisputeRaiseInput({
        statement: { text: "ok", lang: "en" },
        photos: [value],
      }),
    ).toThrow(/only photo payloads/);
  });

  it("photos 超过 5 张时拒绝", () => {
    const photos = ["1", "2", "3", "4", "5", "6"];
    expect(() =>
      validateDisputeRaiseInput({
        statement: { text: "ok", lang: "en" },
        photos,
      }),
    ).toThrow(/must not exceed 5/);
    // 0–5 张放行
    expect(
      validateDisputeRaiseInput({
        statement: { text: "ok", lang: "en" },
        photos: photos.slice(0, 5),
      }),
    ).toEqual({ statement: { text: "ok", lang: "en" }, photos: photos.slice(0, 5) });
  });

  it("说明带换行：statement 交给 validateDisputeStatement（CRLF 归一成 LF 后返回）", () => {
    expect(
      validateDisputeRaiseInput({
        statement: { text: "line1\r\nline2", lang: "en" },
      }),
    ).toEqual({ statement: { text: "line1\nline2", lang: "en" }, photos: [] });
  });
});

describe("validateDisputeStatement（外部输入，#1374：说明可以分行写）", () => {
  const statement = (text: unknown, lang: unknown = "en") =>
    validateDisputeStatement({ text, lang });

  it.each([
    { label: "中间一个 LF", value: "a\nb" },
    { label: "空行分段", value: "First point.\n\nSecond point." },
    { label: "多行里带中文与斜杠", value: "角落没打扫干净。\n详见 //photos" },
  ])("含换行合法：$label，照原样放行（LF 不改写）", ({ value }) => {
    expect(statement(value)).toEqual({ text: value, lang: "en" });
  });

  it.each([
    { label: "CRLF", value: "a\r\nb", expected: "a\nb" },
    { label: "单独的 CR", value: "a\rb", expected: "a\nb" },
    { label: "CRLF 与 CR 混在多行里", value: "a\r\nb\rc\r\n", expected: "a\nb\nc\n" },
  ])("换行归一：$label 统一存成 LF", ({ value, expected }) => {
    expect(statement(value)).toEqual({ text: expected, lang: "en" });
  });

  it(`归一后再判长度：${MAX_CLAIM_DESCRIPTION_LENGTH - 1} 字 + CRLF 不算超长`, () => {
    const body = "x".repeat(MAX_CLAIM_DESCRIPTION_LENGTH - 1);
    expect(statement(`${body}\r\n`)).toEqual({
      text: `${body}\n`,
      lang: "en",
    });
  });

  it(`长度上限（${MAX_CLAIM_DESCRIPTION_LENGTH}）不变：归一后超长仍拒绝`, () => {
    // 正好 500 个码元（含一个换行）：放行，上限没有因为归一放宽。
    expect(statement(`${"x".repeat(499)}\n`)).toEqual({
      text: `${"x".repeat(499)}\n`,
      lang: "en",
    });
    const tooLong = new RegExp(
      `^dispute statement must not exceed ${MAX_CLAIM_DESCRIPTION_LENGTH} characters$`,
    );
    expect(() => statement("x".repeat(MAX_CLAIM_DESCRIPTION_LENGTH + 1))).toThrow(
      tooLong,
    );
    // 499 字 + CRLF + 1 字：原始 502 个码元，归一后 501 个，照样超长。
    expect(() => statement(`${"x".repeat(499)}\r\nx`)).toThrow(tooLong);
  });

  it.each([
    { label: "NUL（单独）", value: "\u0000" },
    { label: "NUL 夹在文本里 a<NUL>b", value: "a\u0000b" },
    { label: "NUL 夹在两行之间 a<NUL>b\nc", value: "a\u0000b\nc" },
    { label: "TAB 夹在文本里 a<TAB>b", value: "a\tb" },
    { label: "TAB 夹在两行之间 a<TAB>b\nc", value: "a\tb\nc" },
    { label: "行首缩进的 TAB \tline", value: "\tline" },
    { label: "VT 夹在文本里 a<VT>b", value: "a\u000Bb" },
    { label: "FF 夹在文本里 a<FF>b", value: "a\u000Cb" },
    { label: "DEL 夹在文本里 a<DEL>b", value: "a\u007Fb" },
  ])("TAB 与其余 C0 控制字符、DEL 照旧拒绝：$label", ({ value }) => {
    expect(() => statement(value)).toThrow(
      /^dispute statement must not contain control characters$/,
    );
  });

  it.each([
    { label: "只有 LF", value: "\n" },
    { label: "只有两个 LF", value: "\n\n" },
    { label: "只有 CRLF", value: "\r\n" },
    { label: "只有 CR", value: "\r" },
    { label: "空白夹着 CRLF", value: " \r\n " },
    { label: "几行都只有空格和 TAB", value: " \n \n\t\n " },
  ])("只有空白和换行按空处理（与空串同一个错）：$label", ({ value }) => {
    expect(() => statement(value)).toThrow(
      /^dispute statement must not be empty or blank$/,
    );
    // 对照：空串的报错一字不差，调用方不必区分这两种空。
    expect(() => statement("")).toThrow(
      /^dispute statement must not be empty or blank$/,
    );
  });

  it("多行说明同样挡孤立代理项", () => {
    expect(() => statement("a\nb\uD800c")).toThrow(
      /^dispute statement must not contain lone surrogates$/,
    );
  });
});

disputeStoreContract("InMemoryDisputeStore", async () => {
  // 每条用例新建一套桩：账本走真实仓库，Assignment 走按 id 存的 Map 桩
  //（契约用例没有发布 / Grab 流程，真实仓库建不出 assignment-1/2）。
  const SEED_TIME = new Date("2026-12-11T07:00:00.000Z");
  const repo = new InMemoryRepository();
  const assignments = new Map<string, Assignment>();
  const seedAssignment = (
    id: string,
    status: Assignment["status"],
    extra: Partial<Assignment> = {},
  ): void => {
    assignments.set(id, {
      id,
      jobId: `job-${id}`,
      workerId: "worker-1",
      requesterId: "requester-1",
      status,
      grabbedAt: SEED_TIME,
      variations: [],
      rejections: [],
      // 带 disputedAt：disputed 的种子要与真实 disputed 单一致，
      // preconditionOf("disputed", …) 的 disputed 条件才放行
      ...(status === "disputed"
        ? { disputedAt: new Date(SEED_TIME.getTime() - 60_000) }
        : {}),
      ...extra,
    });
  };
  // confirmWithEntries / orderReworkAndReject 的原子写入要读 Assignment
  // 现状并按前置条件转移，桩实现同一口径的检查
  const repoStub = {
    appendLedgerEntry: repo.appendLedgerEntry.bind(repo),
    getAssignment: async (id: string): Promise<Assignment | undefined> => {
      const found = assignments.get(id);
      if (found === undefined) return undefined;
      return {
        ...found,
        rejections: [...found.rejections],
        variations: [...found.variations],
        disputedAt: found.disputedAt === undefined ? undefined : new Date(found.disputedAt),
      };
    },
    transitionAssignment: async (
      next: Assignment,
      expected: AssignmentPrecondition,
    ): Promise<Assignment | undefined> => {
      const found = assignments.get(next.id);
      if (found === undefined || !matchesAssignmentPrecondition(found, expected)) {
        return undefined;
      }
      const moved: Assignment = {
        ...next,
        rejections: [...next.rejections],
        variations: [...next.variations],
        disputedAt: next.disputedAt === undefined ? undefined : new Date(next.disputedAt),
      };
      assignments.set(next.id, moved);
      return { ...moved };
    },
    listAssignmentsByStatusOrIds: async (
      statuses: readonly AssignmentStatus[],
      ids: readonly string[],
    ): Promise<Assignment[]> => {
      // 同 InMemoryRepository 的口径（#3540）：id 命中不受状态限制、
      // 两侧同中不重复，插入顺序（即 seq）升序
      const wantedStatuses = new Set(statuses);
      const wantedIds = new Set(ids);
      const found: Assignment[] = [];
      for (const assignment of assignments.values()) {
        if (wantedStatuses.has(assignment.status) || wantedIds.has(assignment.id)) {
          found.push({ ...assignment });
        }
      }
      return found;
    },
  };
  const store = new InMemoryDisputeStore(repoStub);
  return {
    store,
    ledger: () => repo.listLedgerEntries(),
    // 驳回留痕读内存里那只插入数组（#433 决定过只存不显示，#3667 起
    // port 上有 verdictRejectionsFor 按单读，这里全量读只给契约核对写入）
    verdictRejections: async () => store.allVerdictRejections(),
    // No-show 裁定审计事件同上（#2559，只存不显示，port 上没有读）
    noShowVerdictEvents: async () => store.allNoShowVerdictEvents(),
    reset: async () => {
      assignments.clear();
      seedAssignment("assignment-1", "disputed");
      seedAssignment("assignment-2", "disputed");
      // No-show 申诉（#2559）的种子：withdrawn + noShowAt（decided D1）
      seedAssignment("assignment-3", "withdrawn", {
        noShowAt: new Date(SEED_TIME.getTime() - 30_000),
      });
      seedAssignment("assignment-4", "withdrawn", {
        noShowAt: new Date(SEED_TIME.getTime() - 30_000),
      });
    },
    setAssignmentStatus: async (id, status) => {
      const found = assignments.get(id);
      if (found === undefined) {
        throw new Error(`assignment ${id} is not seeded`);
      }
      assignments.set(id, { ...found, status: status as Assignment["status"] });
    },
    assignmentStatus: async (id) => assignments.get(id)?.status,
  };
});

// listPendingAcceptancePage 的契约（#3626）：与 PG 适配器共用同一组
// 用例，InMemory 走真实仓库建 Assignment（契约要按 Assignment 过滤、
// 排序与切页）。
disputePendingPageContract(
  "InMemoryDisputeStore.listPendingAcceptancePage（#3626 契约）",
  async () => {
    // 每条用例新建一套：仓库与 store 都是新实例，reset 是空操作
    const repo = new InMemoryRepository();
    const store = new InMemoryDisputeStore(repo);
    return { store, repo, reset: async () => {} };
  },
);

// #3626：分页读要按 Assignment 过滤，构造时没注入能读 Assignment 的
// 仓库就显式报错——不能悄悄当成「没有待处理」返回空页。
describe("InMemoryDisputeStore.listPendingAcceptancePage 未注入 repo（#3626）", () => {
  it("构造时没传 repo 抛说明性错误，不返回空页", async () => {
    const store = new InMemoryDisputeStore();
    await expect(
      store.listPendingAcceptancePage({ limit: 10, offset: 0 }),
    ).rejects.toThrow(
      "InMemoryDisputeStore.listPendingAcceptancePage 需要在构造时注入 repo",
    );
  });
});

describe("Disputes 门面（createDisputes，#423）", () => {
  const T0 = new Date("2026-12-11T08:00:00.000Z");
  /** 发布后的账本条数（Secured Amount + Service Fee 两笔），此后到裁决前不再有账。 */
  const LEDGER_AFTER_PUBLISH = 2;

  /**
   * 测试照片统一带拍摄时间（#666）：取提交那一刻的 clock.now()，一定在
   * [grabbedAt − 容差, 提交时刻 + 容差] 的核对窗口内。activeClock 由
   * setup() 登记；故意越界的用例自带对象形式，不走这里。
   */
  let activeClock: FakeClock = new FakeClock(T0);
  const withCapture = (data: Uint8Array | string) => ({
    // PhotoUpload 对象形式的 data 只能是 Uint8Array：字符串先编码成字节
    data: typeof data === "string" ? new TextEncoder().encode(data) : data,
    capturedAt: activeClock.now(),
  });

  function assertDefined<T>(value: T | undefined): asserts value is T {
    if (value === undefined) {
      throw new Error("value is undefined");
    }
  }

  /** 捕获被拒 Promise 的错误本体（「不存在与非本人报错文字相同」的对比用）。 */
  async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
    return promise.then(
      () => {
        throw new Error("expected rejection");
      },
      (error: Error) => error,
    );
  }

  async function setup() {
    const clock = new FakeClock(T0);
    activeClock = clock;
    const repo = new InMemoryRepository();
    await useZeroPaymentFee(repo);
    const store = new InMemoryDisputeStore(repo);
    // #657：说明所附照片走独立仓库（与 marketplace 各一个，ref 从 photo-1
    // 起数），断言照片内容的用例直接读它。
    const photos = new InMemoryPhotoStore();
    // marketplace 命令（raiseDispute 等）自己的通知渠道（#1781）：
    // 断言自动退回不发 disputeOpened 时读它（#2396）
    const marketplaceNotifier = new FakeNotifier();
    const marketplace = withInstantPayment(createMarketplace({
      clock,
      repo,
      payments: new FakePaymentGateway(),
      // 与 Dispute 门面的通知渠道分开（见下）：断言 raiseDispute /
      // 自动退回发的 disputeOpened 不被门面的事件混入
      notifier: marketplaceNotifier,
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
      // 与生产同构（#2396）：autoDisputeDue 读同一个 Dispute 存储拿
      // Rework 到期的候选，advanceToNow 的自动退回走得到真实记录
      disputes: store,
    }));
    // Dispute 门面的通知走自己的假渠道（与 marketplace 的分开）：断言
    // escalate / confirmVerdict 发的事件不被 raiseDispute 等造数通知混入
    const notifier = new FakeNotifier();
    const disputes = createDisputes({ clock, repo, store, photos, notifier });
    return {
      clock,
      repo,
      store,
      photos,
      marketplace,
      disputes,
      notifier,
      marketplaceNotifier,
    };
  }

  interface Ctx extends Awaited<ReturnType<typeof setup>> {
    job: Job;
    assignment: Assignment;
    assignmentId: string;
  }

  /** setup 后把一个 Job 推进到首次提交完工（status = evidenceSubmitted，
   * 没有打回、没有 Dispute）：rejectedCtx 的前半段，#549 的「没 Rework 过
   * 就到了 evidenceSubmitted」拒绝路径直接用。 */
  async function firstEvidenceCtx(
    requesterId = "r1",
    base?: Awaited<ReturnType<typeof setup>>,
  ): Promise<Ctx> {
    // base 省略时自己 setup；要在一个 ctx 里推进第二个 Requester 的单时传入
    const ctx = base ?? (await setup());
    const job = await ctx.marketplace.publishJob({
      requesterId,
      title: "Steam-clean lounge carpet",
      description: { text: "Lounge carpet 25 m².", lang: "en" },
      price: 10_000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2026-12-11T10:00:00.000Z"),
        end: new Date("2026-12-11T14:00:00.000Z"),
      },
    });
    const grabbed = await ctx.marketplace.grab("w1", job.id);
    // #1615：签到最早在 Time Window 开始前 1 小时，把时钟拨到开放时刻。
    ctx.clock.set(checkInOpensAt(job.timeWindow));
    await ctx.marketplace.checkIn("w1", grabbed.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    const submitted = await ctx.marketplace.submitCompletionEvidence(
      "w1",
      grabbed.id,
      {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Carpet cleaned.", lang: "en" },
      },
    );
    return { ...ctx, job, assignment: submitted, assignmentId: submitted.id };
  }

  /** setup 后把一个 Job 推进到第一次打回（status = rejected）。 */
  async function rejectedCtx(
    requesterId = "r1",
    base?: Awaited<ReturnType<typeof setup>>,
  ): Promise<Ctx> {
    const ctx = await firstEvidenceCtx(requesterId, base);
    const rejected = await ctx.marketplace.reject(requesterId, ctx.assignmentId, {
      reason: { text: "Stain is still there.", lang: "en" },
      photos: ["rejection-photo-bytes"],
    });
    return { ...ctx, assignment: rejected, assignmentId: rejected.id };
  }

  /** rejectedCtx 再 raiseDispute（status = disputed）：裁决用例的公共起点。 */
  async function disputedCtx(
    requesterId = "r1",
    base?: Awaited<ReturnType<typeof setup>>,
  ): Promise<Ctx> {
    const ctx = await rejectedCtx(requesterId, base);
    ctx.clock.advance(60_000);
    const disputed = await ctx.marketplace.raiseDispute("w1", ctx.assignmentId);
    return { ...ctx, assignment: disputed, assignmentId: disputed.id };
  }

  /** disputedCtx 再 Rework、Worker 返工提交证据（status =
   * evidenceSubmitted，记录里 reworkOrderedAt 已设、disputedAt 保留）：
   * escalate 用例的公共起点（#549）。 */
  async function reworkSubmittedCtx(): Promise<Ctx> {
    const ctx = await disputedCtx();
    await ctx.disputes.orderRework("operator-1", ctx.assignmentId);
    const submitted = await ctx.marketplace.submitCompletionEvidence(
      "w1",
      ctx.assignmentId,
      {
        photos: [withCapture("rework-photo-bytes-1"), withCapture("rework-photo-bytes-2")],
        note: { text: "Stain removed this time.", lang: "en" },
      },
    );
    return { ...ctx, assignment: submitted, assignmentId: submitted.id };
  }

  /** setup 后发布一个一般类目的 Job（No-show / 申诉用例共用）：窗口
   * 12-11 10:00–14:00Z，默认宽限 30 分钟，10:30 到 No-show 截止。 */
  async function publishLoungeJob(
    ctx: Awaited<ReturnType<typeof setup>>,
    requesterId = "r1",
  ) {
    return ctx.marketplace.publishJob({
      requesterId,
      title: "Steam-clean lounge carpet",
      description: { text: "Lounge carpet 25 m².", lang: "en" },
      price: 10_000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date("2026-12-11T10:00:00.000Z"),
        end: new Date("2026-12-11T14:00:00.000Z"),
      },
    });
  }

  /** setup 后把一个 Job 推进到 No-show 判定（withdrawn + noShowAt，
   * #2533 decided D1）：openNoShowAppeal 用例的公共起点。照
   * marketplace.test.ts 的 noShowJudgedPlumbingAssignment：不 Check-in、
   * 拨过 Time Window 开始 + 默认宽限 30 分钟，跑一轮 noShowRule。 */
  async function noShowCtx(
    requesterId = "r1",
    base?: Awaited<ReturnType<typeof setup>>,
  ): Promise<Ctx> {
    const ctx = base ?? (await setup());
    const job = await publishLoungeJob(ctx, requesterId);
    const grabbed = await ctx.marketplace.grab("w1", job.id);
    const judgedAt = new Date("2026-12-11T10:30:00.000Z");
    ctx.clock.set(judgedAt);
    await noShowRule({ repo: ctx.repo, notifier: new FakeNotifier() })(
      ctx.clock.now(),
    );
    const judged = await ctx.marketplace.getAssignment(grabbed.id);
    if (judged?.status !== "withdrawn" || judged.noShowAt === undefined) {
      throw new Error("expected the assignment to be judged no-show");
    }
    return { ...ctx, job, assignment: judged, assignmentId: judged.id };
  }

  it("ensure 惰性新建 Dispute 记录，重复 ensure 返回同一条", async () => {
    const { disputes, job, assignmentId } = await disputedCtx();
    expect(await disputes.get(assignmentId)).toBeUndefined();

    const record = await disputes.ensure(assignmentId);
    expect(record).toEqual({ assignmentId, jobId: job.id, photoRefs: [] });
    expect(await disputes.ensure(assignmentId)).toEqual(record);
  });

  it("ensure 不存在的 Assignment 抛 DisputeStateError", async () => {
    const { disputes } = await setup();
    await expect(disputes.ensure("missing-assignment")).rejects.toThrow(
      DisputeStateError,
    );
  });

  // #1210（Operator Dispute 列表页）：门面把 store.listAll 原样转发，
  // 列表页按插入顺序拿到全部记录、固定查库一次。
  it("listAll 转发 store：返回全部记录，没有时返回空数组", async () => {
    const { disputes } = await setup();
    expect(await disputes.listAll()).toEqual([]);

    const { disputes: withRecord, assignmentId } = await disputedCtx();
    const record = await withRecord.ensure(assignmentId);
    expect(await withRecord.listAll()).toEqual([record]);
  });

  // #3626：门面把 store.listPendingAcceptancePage 原样转发（#3627 的
  // 待处理分页路由接它）。
  it("listPendingAcceptancePage 转发 store：空时返回空页，有未结案记录时进本页", async () => {
    const { disputes } = await setup();
    expect(
      await disputes.listPendingAcceptancePage({ limit: 10, offset: 0 }),
    ).toEqual({ entries: [], total: 0 });

    const { disputes: withRecord, assignmentId } = await disputedCtx();
    const record = await withRecord.ensure(assignmentId);
    const page = await withRecord.listPendingAcceptancePage({
      limit: 10,
      offset: 0,
    });
    expect(page.total).toBe(1);
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]?.assignment.id).toBe(assignmentId);
    expect(page.entries[0]?.record).toEqual(record);
  });

  it("recordRaise：上传说明照片并把 raisedBy、statement、photoRefs 写进记录（#657 验收标准 1）", async () => {
    const { disputes, photos, job, assignmentId } = await disputedCtx();
    expect(await disputes.get(assignmentId)).toBeUndefined();

    const record = await disputes.recordRaise("w1", assignmentId, {
      statement: { text: "Stain was already fixed.", lang: "en" },
      photos: [
        "dispute-photo-bytes",
        { data: new Uint8Array([1, 2]), contentType: "image/png" },
      ],
    });

    expect(record).toEqual({
      assignmentId,
      jobId: job.id,
      raisedBy: "w1",
      statement: { text: "Stain was already fixed.", lang: "en" },
      photoRefs: ["photo-1", "photo-2"],
    });
    expect(await disputes.get(assignmentId)).toEqual(record);
    // 照片真实落在照片仓库、能按 ref 读回（对象形式过白名单记下 contentType）
    const first = await photos.get("photo-1");
    expect(first && new TextDecoder().decode(first.data)).toBe(
      "dispute-photo-bytes",
    );
    expect(await photos.get("photo-2")).toEqual({
      data: new Uint8Array([1, 2]),
      contentType: "image/png",
    });
  });

  it("recordRaise：不是本单 Worker 时抛 DisputeStateError，不上传照片、不写记录（#787 审查）", async () => {
    const { disputes, photos, assignmentId } = await disputedCtx();
    const putsBefore = photos.puts.length;
    await expect(
      disputes.recordRaise("w2", assignmentId, {
        statement: { text: "Not my job.", lang: "en" },
        photos: ["dispute-photo-bytes"],
      }),
    ).rejects.toThrow(DisputeStateError);
    expect(photos.puts).toHaveLength(putsBefore);
    expect(await disputes.get(assignmentId)).toBeUndefined();
  });

  it("recordRaise：单子还没进 disputed（仍 rejected）时抛 DisputeStateError，不上传照片、不写记录（#787 审查）", async () => {
    const { disputes, photos, assignmentId } = await rejectedCtx();
    const putsBefore = photos.puts.length;
    await expect(
      disputes.recordRaise("w1", assignmentId, {
        statement: { text: "Stain was already fixed.", lang: "en" },
        photos: ["dispute-photo-bytes"],
      }),
    ).rejects.toThrow(DisputeStateError);
    expect(photos.puts).toHaveLength(putsBefore);
    expect(await disputes.get(assignmentId)).toBeUndefined();
  });

  it("recordRaise：Assignment 不存在时抛 DisputeStateError，不上传照片", async () => {
    const { disputes, photos } = await setup();
    await expect(
      disputes.recordRaise("w1", "missing-assignment", {
        statement: { text: "Stain is still there.", lang: "en" },
        photos: ["dispute-photo-bytes"],
      }),
    ).rejects.toThrow(DisputeStateError);
    expect(photos.puts).toEqual([]);
  });

  // ── openNoShowAppeal（#2619，Worker 发起 No-show 申诉）──────────────

  it("openNoShowAppeal：本人对已判 No-show 的单发起申诉——kind = noShow、raisedBy 与 statement 写入、photoRefs 为空，Assignment 仍 withdrawn（验收标准 1）", async () => {
    const { disputes, repo, job, assignmentId, assignment } = await noShowCtx();
    expect(await disputes.get(assignmentId)).toBeUndefined();

    const record = await disputes.openNoShowAppeal("w1", assignmentId, {
      text: "I checked in at 10:05 but the app showed an error.",
      lang: "en",
    });

    expect(record).toEqual({
      assignmentId,
      jobId: job.id,
      kind: "noShow",
      raisedBy: "w1",
      statement: {
        text: "I checked in at 10:05 but the app showed an error.",
        lang: "en",
      },
      photoRefs: [],
    });
    expect(await disputes.get(assignmentId)).toEqual(record);
    // No-show 单停在 withdrawn：noShowAt 不动、不产生 rejected → disputed 的推进
    const after = await repo.getAssignment(assignmentId);
    expect(after?.status).toBe("withdrawn");
    expect(after?.noShowAt?.getTime()).toBe(assignment.noShowAt?.getTime());
  });

  it("openNoShowAppeal：同一 No-show 重复申诉抛 DisputeAlreadyExistsError，记录仍只有一条、statement 不被覆盖（验收标准 1）", async () => {
    const { disputes, assignmentId } = await noShowCtx();
    await disputes.openNoShowAppeal("w1", assignmentId, {
      text: "First appeal.",
      lang: "en",
    });

    await expect(
      disputes.openNoShowAppeal("w1", assignmentId, {
        text: "Second attempt overwrites?",
        lang: "en",
      }),
    ).rejects.toThrow(DisputeAlreadyExistsError);

    const records = await disputes.listAll();
    expect(records).toHaveLength(1);
    expect(records[0]?.statement).toEqual({ text: "First appeal.", lang: "en" });
  });

  it("openNoShowAppeal：不是本单 Worker 时抛 DisputeStateError，不写记录（验收标准 2）", async () => {
    const { disputes, assignmentId } = await noShowCtx();
    await expect(
      disputes.openNoShowAppeal("w2", assignmentId, {
        text: "Not my assignment.",
        lang: "en",
      }),
    ).rejects.toThrow(DisputeStateError);
    expect(await disputes.get(assignmentId)).toBeUndefined();
  });

  /** 没判 No-show 的四种单子：状态各异，都到不了申诉。 */
  async function notNoShowCtx(kind: "grabbed" | "rejected" | "abandoned" | "missing") {
    if (kind === "rejected") {
      const ctx = await rejectedCtx();
      return { disputes: ctx.disputes, assignmentId: ctx.assignmentId };
    }
    const ctx = await setup();
    if (kind === "missing") {
      return { disputes: ctx.disputes, assignmentId: "missing-assignment" };
    }
    const job = await publishLoungeJob(ctx);
    const grabbed = await ctx.marketplace.grab("w1", job.id);
    if (kind === "abandoned") {
      const abandoned = await ctx.marketplace.abandon("w1", grabbed.id);
      expect(abandoned.status).toBe("withdrawn");
      expect(abandoned.noShowAt).toBeUndefined();
      return { disputes: ctx.disputes, assignmentId: abandoned.id };
    }
    return { disputes: ctx.disputes, assignmentId: grabbed.id };
  }

  it.each([
    { label: "仍 grabbed（没到 No-show 截止）", kind: "grabbed" },
    { label: "rejected（Dispute 走 raiseDispute，不是这里）", kind: "rejected" },
    {
      label: "withdrawn 但 noShowAt 为空（Abandonment，不是 No-show）",
      kind: "abandoned",
    },
    { label: "Assignment 不存在", kind: "missing" },
  ] as const)(
    "openNoShowAppeal：没判 No-show 的单被拒（$label），不写记录（验收标准 2）",
    async ({ kind }) => {
      const { disputes, assignmentId } = await notNoShowCtx(kind);
      await expect(
        disputes.openNoShowAppeal("w1", assignmentId, {
          text: "I was there.",
          lang: "en",
        }),
      ).rejects.toThrow(DisputeStateError);
      expect(await disputes.get(assignmentId)).toBeUndefined();
    },
  );

  // ── 申诉期限（#2671）：判定（noShowAt）后 7×24 小时内可申诉，过期
  // 抛 DisputeStateError（"appeal window closed"）且不写记录；判断用
  // 严格大于，恰好到期仍可申诉。期限写死在测试里（7×24h），不引用实现的
  // 常量——常量改了测试要变红。三个时刻：期限前 1 秒、恰好到期、过期
  // 1 秒（验收标准 1）。
  const WINDOW_MS = 7 * 24 * 3600_000;

  /** noShowCtx 后把时钟拨到 noShowAt + offsetMs：期限用例的公共起点。 */
  async function windowCtx(offsetMs: number) {
    const ctx = await noShowCtx();
    const noShowAt = ctx.assignment.noShowAt;
    if (noShowAt === undefined) {
      throw new Error("expected the assignment to have noShowAt");
    }
    ctx.clock.set(new Date(noShowAt.getTime() + offsetMs));
    return { ...ctx, noShowAt };
  }

  it("openNoShowAppeal：期限前 1 秒仍可申诉，记录正常写入（验收标准 1）", async () => {
    const { disputes, assignmentId } = await windowCtx(WINDOW_MS - 1000);

    const record = await disputes.openNoShowAppeal("w1", assignmentId, {
      text: "I was there.",
      lang: "en",
    });
    expect(record.kind).toBe("noShow");
    expect((await disputes.get(assignmentId))?.raisedBy).toBe("w1");
  });

  it("openNoShowAppeal：恰好到期（now === noShowAt + 7×24h）仍可申诉（验收标准 1）", async () => {
    const { disputes, assignmentId } = await windowCtx(WINDOW_MS);

    const record = await disputes.openNoShowAppeal("w1", assignmentId, {
      text: "I was there.",
      lang: "en",
    });
    expect(record.kind).toBe("noShow");
  });

  it("openNoShowAppeal：过期 1 秒抛 DisputeStateError（appeal window closed），不写记录（验收标准 1）", async () => {
    const { disputes, assignmentId } = await windowCtx(WINDOW_MS + 1000);

    await expect(
      disputes.openNoShowAppeal("w1", assignmentId, {
        text: "I was there.",
        lang: "en",
      }),
    ).rejects.toThrow(DisputeStateError);
    // 第二次调用只为核对消息里的原因；被拒的调用不写任何记录
    await expect(
      disputes.openNoShowAppeal("w1", assignmentId, {
        text: "I was there.",
        lang: "en",
      }),
    ).rejects.toThrow("appeal window closed");
    expect(await disputes.get(assignmentId)).toBeUndefined();
  });

  // ── 说明走 validateDisputeStatement（#2619 验收标准 2，恶意输入类别照
  // app/test/malicious-inputs.ts）。validator 放行 LF 多行正文（#1328），
  // 所以以 validator 的裁决为准：拒的一律不生成 Dispute，放行的只按
  // 归一后的值落库（控制字符除 LF 外不落库）。
  function statementVerdictOf(text: unknown) {
    try {
      return {
        accepted: true,
        parsed: validateDisputeStatement({ text, lang: "en" }),
      } as const;
    } catch (error) {
      return { accepted: false, message: (error as Error).message } as const;
    }
  }

  async function expectStatementFollowsValidator(text: unknown) {
    const { disputes, assignmentId } = await noShowCtx();
    const verdict = statementVerdictOf(text);
    const outcome = await disputes
      .openNoShowAppeal("w1", assignmentId, { text, lang: "en" })
      .then(
        (record) => ({ record }),
        (error: Error) => ({ error }),
      );
    if (!verdict.accepted) {
      // validator 拒的命令同样拒，错误文字一字不差；不生成 Dispute
      expect("error" in outcome).toBe(true);
      if ("error" in outcome) {
        expect(outcome.error.message).toBe(verdict.message);
      }
      expect(await disputes.get(assignmentId)).toBeUndefined();
      return;
    }
    expect("record" in outcome).toBe(true);
    if ("record" in outcome) {
      expect(outcome.record.statement).toEqual(verdict.parsed);
      expect(outcome.record.kind).toBe("noShow");
    }
  }

  it.each(controlChars)(
    "openNoShowAppeal 说明含控制字符（$label）：按 validateDisputeStatement 的裁决处理，拒的不写记录（验收标准 2）",
    async ({ value }) => expectStatementFollowsValidator(value),
  );
  it.each(emptyAndLong)(
    "openNoShowAppeal 说明为空或超长（$label）：被拒、不写记录（验收标准 2）",
    async ({ value }) => expectStatementFollowsValidator(value),
  );
  it.each(nonStrings)(
    "openNoShowAppeal 说明不是字符串（$label）：被拒、不写记录（验收标准 2）",
    async ({ value }) => expectStatementFollowsValidator(value),
  );

  // ── resolveNoShowAppeal（#2691，Operator 裁定 No-show 误判申诉）──────

  it.each([
    { verdict: "noShowOverturned" as const, label: "误判成立" },
    { verdict: "noShowUpheld" as const, label: "误判不成立" },
  ])(
    "resolveNoShowAppeal：$label——noShowVerdict、提交留痕与 resolvedAt 写入，审计事件恰好一条，账本分录数不变（验收标准 1）",
    async ({ verdict }) => {
      const ctx = await noShowCtx();
      const { disputes, repo, store, clock, assignmentId } = ctx;
      await disputes.openNoShowAppeal("w1", assignmentId, {
        text: "I was there.",
        lang: "en",
      });
      const ledgerBefore = (await repo.listLedgerEntries()).length;

      clock.advance(60_000);
      const resolved = await disputes.resolveNoShowAppeal(
        "operator-1",
        assignmentId,
        verdict,
      );

      // 只写裁定与留痕：一步写完（No-show 不走财务四眼，confirmed_* 为空）
      expect(resolved.noShowVerdict).toBe(verdict);
      expect(resolved.submittedBy).toBe("operator-1");
      expect(resolved.submittedAt).toEqual(clock.now());
      expect(resolved.resolvedAt).toEqual(clock.now());
      expect(resolved.confirmedBy).toBeUndefined();
      expect(resolved.confirmedAt).toBeUndefined();
      // 裁定不动账（ADR 0022：Requester 已拿到的退款不追回）
      expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
      // 审计与裁定在同一个写入里落库：恰好一条、内容完整
      expect(store.allNoShowVerdictEvents()).toEqual([
        {
          assignmentId,
          verdictKind: verdict,
          operatorId: "operator-1",
          at: clock.now(),
        },
      ]);
    },
  );

  it.each([
    {
      verdict: "noShowOverturned" as const,
      overturned: true,
      label: "误判成立",
    },
    {
      verdict: "noShowUpheld" as const,
      overturned: false,
      label: "误判不成立",
    },
  ] as const)(
    "resolveNoShowAppeal $label：Worker 恰好一条 noShowAppealResolved(overturned: $overturned)，也没有 disputeResolved（验收标准 1、2；Requester 一侧见下面两条）",
    async ({ verdict, overturned }) => {
      const ctx = await noShowCtx();
      const { disputes, notifier, job, assignmentId } = ctx;
      await disputes.openNoShowAppeal("w1", assignmentId, {
        text: "I was there.",
        lang: "en",
      });

      await disputes.resolveNoShowAppeal("operator-1", assignmentId, verdict);

      expect(
        notifier.items.filter((n) => n.userId === "w1").map((n) => n.event),
      ).toEqual([
        {
          kind: "noShowAppealResolved",
          jobId: job.id,
          assignmentId,
          overturned,
        },
      ]);
      expect(
        notifier.items.filter((n) => n.event.kind === "disputeResolved"),
      ).toHaveLength(0);
    },
  );

  it("resolveNoShowAppeal 误判成立：Requester 收件人各一条 noShowOverturnedRequester；两边都没有 disputeResolved（验收标准 1）", async () => {
    const ctx = await noShowCtx();
    const { disputes, notifier, job, assignmentId } = ctx;
    await disputes.openNoShowAppeal("w1", assignmentId, {
      text: "I was there.",
      lang: "en",
    });

    await disputes.resolveNoShowAppeal(
      "operator-1",
      assignmentId,
      "noShowOverturned",
    );

    const requesterEvents = notifier.items.filter(
      (n) => n.event.kind === "noShowOverturnedRequester",
    );
    expect(requesterEvents).toHaveLength(1);
    expect(requesterEvents[0]?.userId).toBe("r1");
    expect(requesterEvents[0]?.event).toEqual({
      kind: "noShowOverturnedRequester",
      jobId: job.id,
      assignmentId,
    });
    expect(
      notifier.items.filter((n) => n.event.kind === "disputeResolved"),
    ).toHaveLength(0);
  });

  it("resolveNoShowAppeal 误判不成立：Requester 收件人各一条 noShowUpheldRequester，没有 noShowOverturnedRequester（#3312，CAN-031）", async () => {
    const ctx = await noShowCtx();
    const { disputes, notifier, job, assignmentId } = ctx;
    await disputes.openNoShowAppeal("w1", assignmentId, {
      text: "I was there.",
      lang: "en",
    });

    await disputes.resolveNoShowAppeal(
      "operator-1",
      assignmentId,
      "noShowUpheld",
    );

    // #3312：申诉不成立（No-show 维持）时发单方也要知道结果——每个
    // Requester 收件人恰好一条专用 kind（不复用 Worker 的
    // noShowAppealResolved：文案是第二人称、跳转是 Worker 页）。
    const requesterEvents = notifier.items.filter(
      (n) => n.event.kind === "noShowUpheldRequester",
    );
    expect(requesterEvents).toHaveLength(1);
    expect(requesterEvents[0]?.userId).toBe("r1");
    expect(requesterEvents[0]?.event).toEqual({
      kind: "noShowUpheldRequester",
      jobId: job.id,
      assignmentId,
    });
    expect(
      notifier.items.filter((n) => n.event.kind === "noShowOverturnedRequester"),
    ).toHaveLength(0);
    // Worker 的裁定通知之外没有其他收件人。
    expect(
      notifier.items.filter((n) => n.userId !== "w1" && n.userId !== "r1"),
    ).toHaveLength(0);
  });

  it("resolveNoShowAppeal 误判不成立查 Requester 收件人失败：裁定照常生效，Worker 的通知仍在，只记一条日志（#3312）", async () => {
    const ctx = await noShowCtx();
    const { disputes, notifier, repo, assignmentId } = ctx;
    await disputes.openNoShowAppeal("w1", assignmentId, {
      text: "I was there.",
      lang: "en",
    });
    vi.spyOn(repo, "getOrganization").mockRejectedValueOnce(
      new TypeError("db down"),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await disputes.resolveNoShowAppeal(
        "operator-1",
        assignmentId,
        "noShowUpheld",
      );

      expect(
        notifier.items.filter((n) => n.event.kind === "noShowAppealResolved"),
      ).toHaveLength(1);
      expect(
        notifier.items.filter((n) => n.event.kind === "noShowUpheldRequester"),
      ).toHaveLength(0);
      expect(error.mock.calls).toEqual([
        [`notification noShowUpheldRequester ${assignmentId}: TypeError`],
      ]);
    } finally {
      error.mockRestore();
    }
  });

  it("resolveNoShowAppeal 误判成立查 Requester 收件人失败：裁定照常生效，Worker 的通知仍在，只记一条日志（验收标准 1）", async () => {
    const ctx = await noShowCtx();
    const { disputes, notifier, repo, job, assignmentId } = ctx;
    await disputes.openNoShowAppeal("w1", assignmentId, {
      text: "I was there.",
      lang: "en",
    });
    vi.spyOn(repo, "getOrganization").mockRejectedValueOnce(
      new TypeError("db down"),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await disputes.resolveNoShowAppeal(
        "operator-1",
        assignmentId,
        "noShowOverturned",
      );

      expect(
        notifier.items.filter((n) => n.event.kind === "noShowAppealResolved"),
      ).toHaveLength(1);
      expect(
        notifier.items.filter(
          (n) => n.event.kind === "noShowOverturnedRequester",
        ),
      ).toHaveLength(0);
      expect(error.mock.calls).toEqual([
        [`notification noShowOverturnedRequester ${assignmentId}: TypeError`],
      ]);
    } finally {
      error.mockRestore();
    }
  });

  it.each([
    ...controlChars,
    ...emptyAndLong,
    ...nonStrings,
    { label: "白名单外的字符串", value: "overturned" },
    { label: "大小写不同", value: "NoShowOverturned" },
    { label: "带尾部空格", value: "noShowOverturned " },
    { label: "全角近形字符", value: "noShowUpheld；" },
  ] as const)(
    "resolveNoShowAppeal verdict 非白名单取值（$label）：抛 DisputeVerdictError，记录、审计与通知都不动（验收标准 1）",
    async ({ value }) => {
      const ctx = await noShowCtx();
      const { disputes, store, notifier, assignmentId } = ctx;
      const appealed = await disputes.openNoShowAppeal("w1", assignmentId, {
        text: "I was there.",
        lang: "en",
      });

      await expect(
        disputes.resolveNoShowAppeal("operator-1", assignmentId, value),
      ).rejects.toThrow(DisputeVerdictError);

      // 记录原样（还没裁过）、审计与通知一条不多
      expect(await disputes.get(assignmentId)).toEqual(appealed);
      expect(store.allNoShowVerdictEvents()).toEqual([]);
      expect(notifier.items).toEqual([]);
    },
  );

  it("resolveNoShowAppeal 已裁定过抛 DisputeStateError：审计与通知不追加（验收标准 1）", async () => {
    const ctx = await noShowCtx();
    const { disputes, store, notifier, assignmentId } = ctx;
    await disputes.openNoShowAppeal("w1", assignmentId, {
      text: "I was there.",
      lang: "en",
    });
    await disputes.resolveNoShowAppeal(
      "operator-1",
      assignmentId,
      "noShowOverturned",
    );

    await expect(
      disputes.resolveNoShowAppeal(
        "operator-2",
        assignmentId,
        "noShowUpheld",
      ),
    ).rejects.toThrow(DisputeStateError);

    expect(store.allNoShowVerdictEvents()).toHaveLength(1);
    expect(store.allNoShowVerdictEvents()[0]?.operatorId).toBe("operator-1");
    // Worker 只有第一次裁定那一条（第一次裁定是 noShowOverturned），
    // Requester 也只有第一次那一条、没有重复
    const appealEvents = notifier.items.filter(
      (n) => n.event.kind === "noShowAppealResolved",
    );
    expect(appealEvents).toHaveLength(1);
    expect(appealEvents[0]?.userId).toBe("w1");
    expect(appealEvents[0]?.event).toMatchObject({ overturned: true });
    expect(
      notifier.items.filter((n) => n.event.kind === "noShowOverturnedRequester"),
    ).toHaveLength(1);
  });

  it("resolveNoShowAppeal 记录不存在抛 DisputeStateError，不写库不发通知（验收标准 1）", async () => {
    const ctx = await noShowCtx();
    const { disputes, store, notifier, assignmentId } = ctx;

    await expect(
      disputes.resolveNoShowAppeal("operator-1", assignmentId, "noShowUpheld"),
    ).rejects.toThrow(DisputeStateError);

    expect(await disputes.listAll()).toEqual([]);
    expect(store.allNoShowVerdictEvents()).toEqual([]);
    expect(notifier.items).toEqual([]);
  });

  it("resolveNoShowAppeal 记录不是 noShow kind 抛 DisputeStateError，记录不动（验收标准 1）", async () => {
    const ctx = await disputedCtx();
    const { disputes, store, notifier, assignmentId } = ctx;
    // disputedCtx 的单是 rejection 流程：惰性新建的记录没有 noShow kind
    await disputes.ensure(assignmentId);

    await expect(
      disputes.resolveNoShowAppeal("operator-1", assignmentId, "noShowUpheld"),
    ).rejects.toThrow(DisputeStateError);

    const stored = await disputes.get(assignmentId);
    expect(stored?.kind).not.toBe("noShow");
    expect(stored?.noShowVerdict).toBeUndefined();
    expect(store.allNoShowVerdictEvents()).toEqual([]);
    expect(notifier.items).toEqual([]);
  });

  it("resolveNoShowAppeal Assignment 不存在抛 DisputeStateError，不写库（验收标准 1）", async () => {
    const { disputes, store, notifier } = await setup();

    await expect(
      disputes.resolveNoShowAppeal(
        "operator-1",
        "missing-assignment",
        "noShowOverturned",
      ),
    ).rejects.toThrow(DisputeStateError);

    expect(await disputes.listAll()).toEqual([]);
    expect(store.allNoShowVerdictEvents()).toEqual([]);
    expect(notifier.items).toEqual([]);
  });

  it.each([
    { kind: "payWorker" as const, worker: 10_000, requester: 0 },
    { kind: "refundRequester" as const, worker: 0, requester: 10_000 },
    { kind: "split" as const, workerBps: 7_000, worker: 7_000, requester: 3_000 },
  ])(
    "资金类裁决（$kind）：提交后账本不变，财务确认后写一组分录并留痕（验收标准 2）",
    async ({ kind, workerBps, worker, requester }) => {
      const ctx = await disputedCtx();
      const { disputes, clock, repo, job, assignment } = ctx;

      clock.advance(60_000);
      const submitted = await disputes.submitMoneyVerdict("operator-1", ctx.assignmentId, {
        kind,
        workerBps,
      });

      // 提交留痕：只有裁决与提交三件套，确认与结案都还没有
      expect(submitted.verdictKind).toBe(kind);
      expect(submitted.submittedBy).toBe("operator-1");
      expect(submitted.submittedAt).toEqual(clock.now());
      expect(submitted.confirmedBy).toBeUndefined();
      expect(submitted.confirmedAt).toBeUndefined();
      expect(submitted.resolvedAt).toBeUndefined();
      if (workerBps !== undefined) {
        expect(submitted.workerBps).toBe(workerBps);
      }

      // 财务确认前：账本没有任何变化
      let entries = await repo.listLedgerEntries();
      expect(entries).toHaveLength(LEDGER_AFTER_PUBLISH);
      const before = balances(entries);

      clock.advance(60_000);
      const confirmed = await disputes.confirmVerdict("operator-finance", ctx.assignmentId);
      expect(confirmed.confirmedBy).toBe("operator-finance");
      expect(confirmed.confirmedAt).toEqual(clock.now());
      expect(confirmed.resolvedAt).toEqual(clock.now());

      // 确认后的账：恰好 disputeSettlementEntries 的一组分录（复用 #422 的纯函数）
      entries = await repo.listLedgerEntries();
      const expected = disputeSettlementEntries({
        kind,
        workerBps,
        job,
        assignment,
        at: clock.now(),
      }).map((e) =>
        expect.objectContaining({
          at: e.at,
          from: e.from,
          to: e.to,
          amount: e.amount,
          jobId: e.jobId,
          memo: e.memo,
        }),
      );
      expect(entries.slice(LEDGER_AFTER_PUBLISH)).toEqual(expected);

      // 余额：SECURED 清零、FEE 不动（ADR 0004 边界 1），双方按裁决分得
      const after = balances(entries);
      expect(after.get(`SECURED:${job.id}`)).toBe(0);
      expect(after.get("FEE")).toBe(before.get("FEE"));
      expect(after.get("PAYABLE:w1") ?? 0).toBe(
        (before.get("PAYABLE:w1") ?? 0) + worker,
      );
      expect(after.get("REQUESTER:r1") ?? 0).toBe(
        (before.get("REQUESTER:r1") ?? 0) + requester,
      );

      // #22 人工决定：确认后 Assignment 仍停在 disputed、不写 acceptedAt
      const stored = await repo.getAssignment(ctx.assignmentId);
      assertDefined(stored);
      expect(stored.status).toBe("disputed");
      expect(stored.acceptedAt).toBeUndefined();
    },
  );

  it.each([
    { kind: "refundRequester" as const, expectedLossEvents: 1 },
    { kind: "payWorker" as const, expectedLossEvents: 0 },
    { kind: "split" as const, workerBps: 7_000, expectedLossEvents: 0 },
  ])(
    "裁决（$kind）确认后 Worker 的 Dispute 败诉事件 $expectedLossEvents 条，再确认抛错不多记（#437 验收标准 1、2）",
    async ({ kind, workerBps, expectedLossEvents }) => {
      const ctx = await disputedCtx();
      const { disputes, store, clock } = ctx;

      await disputes.submitMoneyVerdict("operator-1", ctx.assignmentId, {
        kind,
        workerBps,
      });
      clock.advance(60_000);
      const confirmed = await disputes.confirmVerdict(
        "operator-finance",
        ctx.assignmentId,
      );

      // 只有全退 Requester 记败诉（GLOSSARY「Reliability」：拆分不算）
      const events = await store.lossEventsForWorker("w1");
      expect(events).toHaveLength(expectedLossEvents);
      if (expectedLossEvents === 1) {
        assertDefined(confirmed);
        expect(events).toEqual([
          {
            workerId: "w1",
            assignmentId: ctx.assignmentId,
            at: confirmed.confirmedAt,
          },
        ]);
      }

      // 裁决终局：再确认抛错，事件数量不变
      await expect(
        disputes.confirmVerdict("operator-finance", ctx.assignmentId),
      ).rejects.toThrow(DisputeStateError);
      expect(await store.lossEventsForWorker("w1")).toHaveLength(
        expectedLossEvents,
      );
    },
  );

  it("Rework 裁决：confirmVerdict 抛 DisputeStateError，不写败诉事件（#437 验收标准 2）", async () => {
    const ctx = await disputedCtx();
    // Rework 还不能从门面提交（#423 只放开三种资金类裁决），直接走存储造数据
    await ctx.store.submitVerdict(ctx.assignmentId, {
      verdictKind: "rework",
      submittedBy: "operator-1",
      submittedAt: ctx.clock.now(),
    });
    await expect(
      ctx.disputes.confirmVerdict("operator-finance", ctx.assignmentId),
    ).rejects.toThrow(DisputeStateError);
    expect(await ctx.store.lossEventsForWorker("w1")).toEqual([]);
  });

  it("Rework 裁决立即生效：Assignment 退回 rejected、disputedAt 保留、rejections 与账本不变（#548 验收标准 1）", async () => {
    const ctx = await disputedCtx();
    const { disputes, repo, clock, assignment } = ctx;

    clock.advance(60_000);
    const ordered = await disputes.orderRework("operator-1", ctx.assignmentId);

    // 留痕：只有 Rework 两件套，裁决与结案全部为空
    expect(ordered.reworkOrderedBy).toBe("operator-1");
    expect(ordered.reworkOrderedAt).toEqual(clock.now());
    expect(ordered.verdictKind).toBeUndefined();
    expect(ordered.submittedAt).toBeUndefined();
    expect(ordered.resolvedAt).toBeUndefined();

    // Assignment：disputed → rejected（立即退回返工），disputedAt 保留
    //（#547：Rework 后不能再发起第二次 Dispute），不加打回条目
    const stored = await repo.getAssignment(ctx.assignmentId);
    assertDefined(stored);
    expect(stored.status).toBe("rejected");
    expect(stored.disputedAt).toEqual(assignment.disputedAt);
    expect(stored.rejections).toHaveLength(assignment.rejections.length);
    // 不动钱：账本条数不变（#22 决定 2A，ADR 0004：资金留在 SECURED）
    expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);
  });

  it("同一个 Dispute 只能 Rework 一次：第二次抛 DisputeStateError，记录与账本不变（#548 验收标准 1）", async () => {
    const ctx = await disputedCtx();
    const { disputes, repo } = ctx;

    await disputes.orderRework("operator-1", ctx.assignmentId);
    const after = await repo.listLedgerEntries();
    await expect(
      disputes.orderRework("operator-2", ctx.assignmentId),
    ).rejects.toThrow(DisputeStateError);
    const record = await disputes.get(ctx.assignmentId);
    assertDefined(record);
    expect(record.reworkOrderedBy).toBe("operator-1");
    expect(await repo.listLedgerEntries()).toEqual(after);
  });

  it("已提交资金类裁决后 Rework：抛 DisputeStateError，记录与账本不动（#548 验收标准 1）", async () => {
    const ctx = await disputedCtx();
    const { disputes, repo } = ctx;

    await disputes.submitMoneyVerdict("operator-1", ctx.assignmentId, {
      kind: "payWorker",
    });
    const after = await repo.listLedgerEntries();
    await expect(
      disputes.orderRework("operator-1", ctx.assignmentId),
    ).rejects.toThrow(DisputeStateError);
    const record = await disputes.get(ctx.assignmentId);
    assertDefined(record);
    expect(record.reworkOrderedAt).toBeUndefined();
    expect(record.verdictKind).toBe("payWorker");
    expect(await repo.listLedgerEntries()).toEqual(after);
  });

  it.each([
    { kind: "payWorker" as const },
    { kind: "refundRequester" as const },
  ])(
    "Rework 完成后另一路才提交的资金类裁决（$kind）不能确认：confirmVerdict 重查 Assignment 仍在 disputed，账本、留痕与败诉事件都不动（#778 验收时序）",
    async ({ kind }) => {
      const ctx = await disputedCtx();
      const { disputes, store, repo, clock } = ctx;

      // #778 验收评论点名的时序：A 读到 disputed，Rework 先完成留痕并把
      // Assignment 退回 rejected，A 的 submitVerdict 才写成功——store 层只看
      // verdictKind 为空（#659 票面要求），不看 Assignment，所以会成功
      await disputes.orderRework("operator-1", ctx.assignmentId);
      const submitted = await store.submitVerdict(ctx.assignmentId, {
        verdictKind: kind,
        submittedBy: "operator-2",
        submittedAt: clock.now(),
      });
      expect(submitted?.verdictKind).toBe(kind);

      // 财务确认必须重查 Assignment：已不在 disputed 就挡下，账本分录一条
      // 不多（ADR 0004：资金留在 SECURED）
      await expect(
        disputes.confirmVerdict("operator-finance", ctx.assignmentId),
      ).rejects.toThrow(DisputeStateError);
      expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);

      // 确认与结案留痕都没有，败诉事件（#437 全退 Requester）也不记
      const record = await disputes.get(ctx.assignmentId);
      assertDefined(record);
      expect(record.confirmedAt).toBeUndefined();
      expect(record.resolvedAt).toBeUndefined();
      expect(await store.lossEventsForWorker("w1")).toEqual([]);
    },
  );

  it("Rework 后用 Dispute 前读到的 rejected 旧快照条件写入：返回 undefined，disputedAt 与状态不变（#659 review：ABA）", async () => {
    const ctx = await rejectedCtx();
    const { disputes, repo, marketplace, clock } = ctx;
    // 旧快照：还没有 disputedAt 的 rejected
    const stale = await repo.getAssignment(ctx.assignmentId);
    assertDefined(stale);
    expect(stale.disputedAt).toBeUndefined();

    clock.advance(60_000);
    const disputed = await marketplace.raiseDispute("w1", ctx.assignmentId);
    await disputes.orderRework("operator-1", ctx.assignmentId);

    clock.advance(60_000);
    expect(
      await repo.transitionAssignment(
        { ...stale, status: "disputed", disputedAt: clock.now() },
        preconditionOf("rejected", stale),
      ),
    ).toBeUndefined();
    expect(
      await repo.transitionAssignment(stale, preconditionOf("rejected", stale)),
    ).toBeUndefined();

    const stored = await repo.getAssignment(ctx.assignmentId);
    assertDefined(stored);
    expect(stored.status).toBe("rejected");
    expect(stored.disputedAt).toEqual(disputed.disputedAt);
  });

  // 留痕与转移 Assignment 由存储层在同一事务里原子完成（#785）：门面把
  // 「新方法返回 undefined」映射成 DisputeStateError，不会有「disputed
  // 且已下 Rework」的半截状态——那会让证据页误显示「Rework 后终裁」、
  // 也不能再下 Rework。
  it("原子 Rework 返回 undefined（并发下被推进或已下过）：抛 DisputeStateError，留痕与 Assignment 都不动，之后还能再下 Rework", async () => {
    const ctx = await disputedCtx();
    const { disputes, repo, store } = ctx;
    // 模拟存储层拿锁后发现前置不符（并发下 Assignment 已被推进）：整体不写
    const spy = vi
      .spyOn(store, "orderReworkAndReject")
      .mockResolvedValueOnce(undefined);

    await expect(
      disputes.orderRework("operator-1", ctx.assignmentId),
    ).rejects.toThrow(DisputeStateError);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();

    const record = await disputes.get(ctx.assignmentId);
    assertDefined(record);
    expect(record.reworkOrderedBy).toBeUndefined();
    expect(record.reworkOrderedAt).toBeUndefined();
    const stored = await repo.getAssignment(ctx.assignmentId);
    assertDefined(stored);
    expect(stored.status).toBe("disputed");
    expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);

    // 这一次 Rework 没有生效：仍可重新下，这次成功
    const again = await disputes.orderRework("operator-2", ctx.assignmentId);
    expect(again.reworkOrderedBy).toBe("operator-2");
    const rejected = await repo.getAssignment(ctx.assignmentId);
    assertDefined(rejected);
    expect(rejected.status).toBe("rejected");
  });

  it("原子 Rework 存储层抛错：原始错误冒出，留痕与 Assignment 都不动", async () => {
    const ctx = await disputedCtx();
    const { disputes, repo, store } = ctx;
    const boom = new Error("connection terminated");
    const spy = vi
      .spyOn(store, "orderReworkAndReject")
      .mockRejectedValueOnce(boom);

    await expect(
      disputes.orderRework("operator-1", ctx.assignmentId),
    ).rejects.toBe(boom);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();

    const record = await disputes.get(ctx.assignmentId);
    assertDefined(record);
    expect(record.reworkOrderedBy).toBeUndefined();
    const stored = await repo.getAssignment(ctx.assignmentId);
    assertDefined(stored);
    expect(stored.status).toBe("disputed");
    expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);
  });

  it("Assignment 不是 disputed（rejected）时下 Rework：抛 DisputeStateError，不留记录、不动账（#548）", async () => {
    const { disputes, repo, assignmentId } = await rejectedCtx();
    await expect(disputes.orderRework("operator-1", assignmentId)).rejects.toThrow(
      DisputeStateError,
    );
    // 状态检查在惰性建记录之前：连带 Rework 留痕的空记录都不能留
    expect(await disputes.get(assignmentId)).toBeUndefined();
    expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);
  });

  it("返工提交证据后 Requester escalate：送回 disputed、沿用同一条记录、之后只能资金类裁决（#549 验收标准 1）", async () => {
    const ctx = await reworkSubmittedCtx();
    const { disputes, repo, store, clock, assignment } = ctx;

    const escalated = await disputes.escalate("r1", ctx.assignmentId, "r1");

    // 送回 disputed，沿用原 disputedAt（终裁还是同一次 Dispute）
    expect(escalated.status).toBe("disputed");
    expect(escalated.disputedAt).toEqual(assignment.disputedAt);
    const stored = await repo.getAssignment(ctx.assignmentId);
    assertDefined(stored);
    expect(stored.status).toBe("disputed");
    expect(stored.disputedAt).toEqual(assignment.disputedAt);

    // 沿用同一条 Dispute 记录（Rework 的 ensure 建过一条），escalate 不新建
    expect(await store.listAll()).toHaveLength(1);
    const record = await disputes.get(ctx.assignmentId);
    assertDefined(record);
    expect(record.reworkOrderedBy).toBe("operator-1");
    expect(record.verdictKind).toBeUndefined();

    // 之后 Operator 再 Rework 抛 DisputeStateError（reworkOrderedAt 已设）
    await expect(
      disputes.orderRework("operator-2", ctx.assignmentId),
    ).rejects.toThrow(DisputeStateError);

    // 资金类裁决照常能提交（Rework 不写 verdictKind）
    clock.advance(60_000);
    const submitted = await disputes.submitMoneyVerdict("operator-1", ctx.assignmentId, {
      kind: "payWorker",
    });
    expect(submitted.verdictKind).toBe("payWorker");

    // escalate 本身不动钱：提交裁决也不记账（确认才写账本）
    expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);

    // 财务确认照常成功（#660）：confirmVerdict 的守卫只看 Assignment 仍在
    // disputed，不看 reworkOrderedAt——这条记录 reworkOrderedAt 已设，守卫
    // 若误看它，escalate 之后就永远结不了案
    clock.advance(60_000);
    const confirmed = await disputes.confirmVerdict("operator-finance", ctx.assignmentId);
    expect(confirmed.resolvedAt).toBeDefined();
    expect((await repo.listLedgerEntries()).length).toBeGreaterThan(
      LEDGER_AFTER_PUBLISH,
    );
  });

  it("Rework 满 48 小时未重交：advanceToNow 自动退回 disputed（disputedAt 不改写、不发通知、不写账），资金裁决照常终裁，再下 Rework 被挡（#2396 验收标准 3）", async () => {
    const ctx = await disputedCtx();
    const {
      disputes,
      marketplace,
      repo,
      store,
      clock,
      marketplaceNotifier,
      assignment,
    } = ctx;

    const ordered = await disputes.orderRework("operator-1", ctx.assignmentId);
    const reworkOrderedAt = ordered.reworkOrderedAt;
    assertDefined(reworkOrderedAt);
    // raiseDispute 按 ADR 0007 展开收件人：Requester 与 Worker 各一条
    // disputeOpened。记下推进前的条数，自动退回不再追加
    const disputeOpenedBefore = marketplaceNotifier.items.filter(
      (n) => n.event.kind === "disputeOpened",
    ).length;
    // 下 Rework 后 Worker 一直没有重新提交：时钟走到期满
    clock.advance(REWORK_WINDOW_MS);
    await marketplace.advanceToNow();

    // 自动退回：disputed、沿用原 disputedAt（还是同一次 Dispute，#547）
    const reverted = await repo.getAssignment(ctx.assignmentId);
    assertDefined(reverted);
    expect(reverted.status).toBe("disputed");
    expect(reverted.disputedAt).toEqual(assignment.disputedAt);
    // 不写账本（资金留在 SECURED，ADR 0004）
    expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);
    // 不发通知（#433 的 sandcastle:decided）：disputeOpened 还是
    // raiseDispute 发的那几条，自动退回不再追加
    expect(
      marketplaceNotifier.items.filter((n) => n.event.kind === "disputeOpened"),
    ).toHaveLength(disputeOpenedBefore);
    // 记录原样：留痕还在、裁决与确认都空，退回不是第二次 Dispute
    const record = await store.get(ctx.assignmentId);
    assertDefined(record);
    expect(record.reworkOrderedAt).toEqual(reworkOrderedAt);
    expect(record.verdictKind).toBeUndefined();
    expect(record.confirmedAt).toBeUndefined();

    // 退回后再下 Rework 仍被挡：同一个 Dispute 只能 Rework 一次
    await expect(
      disputes.orderRework("operator-2", ctx.assignmentId),
    ).rejects.toThrow(DisputeStateError);
    // 状态没有因被挡的第二次 Rework 变化
    expect((await repo.getAssignment(ctx.assignmentId))?.status).toBe(
      "disputed",
    );

    // Operator 提交资金类裁决（全退 Requester）……
    const submitted = await disputes.submitMoneyVerdict(
      "operator-2",
      ctx.assignmentId,
      { kind: "refundRequester" },
    );
    expect(submitted.verdictKind).toBe("refundRequester");
    // ……财务（另一位）确认后照常结案写账本
    const confirmed = await disputes.confirmVerdict(
      "operator-finance",
      ctx.assignmentId,
    );
    expect(confirmed.resolvedAt).toBeDefined();
    const entries = await repo.listLedgerEntries();
    expect(entries.length).toBeGreaterThan(LEDGER_AFTER_PUBLISH);
    expect(entries).toContainEqual(
      expect.objectContaining({
        from: `SECURED:${ctx.job.id}`,
        to: `REQUESTER:${assignment.requesterId}`,
        memo: "Dispute: Refund Requester",
      }),
    );
  });

  it("escalate 写终裁留痕 escalatedAt / escalatedBy；进 Dispute（未交终裁）的记录这两项为空（#1349 验收标准 1）", async () => {
    const ctx = await reworkSubmittedCtx();
    const { disputes, store, clock } = ctx;

    // 打回两次自动进 Dispute（raiseDispute / ensure 建的记录）没有终裁留痕
    const before = await store.get(ctx.assignmentId);
    assertDefined(before);
    expect(before.escalatedBy).toBeUndefined();
    expect(before.escalatedAt).toBeUndefined();

    clock.advance(120_000);
    const escalatedAt = clock.now();
    await disputes.escalate("r1", ctx.assignmentId, "r1");

    // 留痕等于传入的 actorId 与门面 clock 的当时时间
    const record = await store.get(ctx.assignmentId);
    assertDefined(record);
    expect(record.escalatedBy).toBe("r1");
    expect(record.escalatedAt).toEqual(escalatedAt);
    // 其余留痕字段不动（还是 Rework 那一次的）
    expect(record.reworkOrderedBy).toBe("operator-1");
    expect(record.verdictKind).toBeUndefined();
  });

  it("两次 escalate 并发：只成功一次，另一次抛 DisputeStateError，状态是 disputed（#549 审查）", async () => {
    const ctx = await reworkSubmittedCtx();
    const { disputes, repo, store } = ctx;

    const results = await Promise.allSettled([
      disputes.escalate("r1", ctx.assignmentId, "member-a"),
      disputes.escalate("r1", ctx.assignmentId, "member-b"),
    ]);

    // 落败的一方不能拿旧快照当成功返回：条件转移失败必须抛错
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(DisputeStateError);
    const stored = await repo.getAssignment(ctx.assignmentId);
    assertDefined(stored);
    expect(stored.status).toBe("disputed");
    expect(await store.listAll()).toHaveLength(1);
    expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);
    // 并发第二次不覆盖终裁留痕：还是成功那一次的 actorId（#1349 验收标准 1）
    const winner = results[0].status === "fulfilled" ? "member-a" : "member-b";
    const record = await store.get(ctx.assignmentId);
    assertDefined(record);
    expect(record.escalatedBy).toBe(winner);
    expect(record.escalatedAt).toBeDefined();
  });

  it("escalate 转移 Assignment 返回 undefined（已被 72h 自动 Acceptance 推进）：抛 DisputeStateError，不写终裁留痕（#2149 代理验收补充）", async () => {
    const ctx = await reworkSubmittedCtx();
    const { disputes, repo, store } = ctx;
    const spy = vi
      .spyOn(repo, "transitionAssignment")
      .mockResolvedValueOnce(undefined);

    await expect(
      disputes.escalate("r1", ctx.assignmentId, "r1"),
    ).rejects.toThrow(DisputeStateError);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();

    // 先改状态再写留痕：转移输了就不能留下「交过终裁」的记录
    const record = await store.get(ctx.assignmentId);
    assertDefined(record);
    expect(record.escalatedBy).toBeUndefined();
    expect(record.escalatedAt).toBeUndefined();
  });

  it("escalate 写终裁留痕失败（库故障）：状态照常送回 disputed 并返回，只记日志（#2149 代理验收补充）", async () => {
    const ctx = await reworkSubmittedCtx();
    const { disputes, repo, store } = ctx;
    const spy = vi
      .spyOn(store, "recordEscalation")
      .mockRejectedValueOnce(new Error("connection reset"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const escalated = await disputes.escalate("r1", ctx.assignmentId, "r1");

    expect(escalated.status).toBe("disputed");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      `dispute escalation trail ${ctx.assignmentId}: Error`,
    );
    spy.mockRestore();
    log.mockRestore();
    const stored = await repo.getAssignment(ctx.assignmentId);
    assertDefined(stored);
    expect(stored.status).toBe("disputed");
  });

  it("escalate 非本人 Requester：抛 DisputeAccessError，Assignment 不动、不写终裁留痕（#549，#803 审查）", async () => {
    const ctx = await reworkSubmittedCtx();
    const { disputes, repo, store } = ctx;

    await expect(disputes.escalate("r2", ctx.assignmentId, "r2")).rejects.toThrow(
      DisputeAccessError,
    );
    const stored = await repo.getAssignment(ctx.assignmentId);
    assertDefined(stored);
    expect(stored.status).toBe("evidenceSubmitted");
    // 被挡下的 escalate 不写这两项（#1349 验收标准 1）
    const record = await store.get(ctx.assignmentId);
    assertDefined(record);
    expect(record.escalatedBy).toBeUndefined();
    expect(record.escalatedAt).toBeUndefined();
  });

  it("escalate 不存在的 Assignment：抛 DisputeAccessError，不留任何记录（#803 审查）", async () => {
    const { disputes, store } = await setup();

    await expect(
      disputes.escalate("r1", "missing-assignment", "r1"),
    ).rejects.toThrow(DisputeAccessError);
    // escalate 不调 ensure：连空记录都不能留
    expect(await store.listAll()).toEqual([]);
  });

  it("escalate 别人的单（evidenceSubmitted / disputed）：与不存在抛同一个 DisputeAccessError、报错文字相同，拿不到状态信息（#803 审查）", async () => {
    // 先查本人再查状态：非本人不论单子处在什么状态，都只得到同一个
    // Access 错（包括等待裁决的 disputed——状态本身不允许 escalate，
    // 但非本人连这一点都推断不出来）。报错文字里只有调用方传进来的
    // id：对同一个 id，「别人的单」和「不存在」文字完全相同，推不出
    // 单子是否存在、处在什么状态。
    const evidenceCtx = await reworkSubmittedCtx();
    const evidenceRejected = await rejectionOf(
      evidenceCtx.disputes.escalate("r2", evidenceCtx.assignmentId, "r2"),
    );
    const disputedAgain = await disputedCtx();
    const disputedRejected = await rejectionOf(
      disputedAgain.disputes.escalate("r2", disputedAgain.assignmentId, "r2"),
    );
    // 同一个 id 在空仓库里当「不存在」调：文字应与「别人的单」完全相同。
    const evidenceMissingCtx = await setup();
    const evidenceMissing = await rejectionOf(
      evidenceMissingCtx.disputes.escalate("r1", evidenceCtx.assignmentId, "r1"),
    );
    const disputedMissingCtx = await setup();
    const disputedMissing = await rejectionOf(
      disputedMissingCtx.disputes.escalate("r1", disputedAgain.assignmentId, "r1"),
    );

    expect(evidenceRejected).toBeInstanceOf(DisputeAccessError);
    expect(disputedRejected).toBeInstanceOf(DisputeAccessError);
    expect(evidenceMissing).toBeInstanceOf(DisputeAccessError);
    expect(disputedMissing).toBeInstanceOf(DisputeAccessError);
    expect(evidenceRejected.message).toBe(evidenceMissing.message);
    expect(disputedRejected.message).toBe(disputedMissing.message);
    // 报错文字不泄漏状态：非本人拿到的只有同一条固定文字。
    expect(evidenceRejected.message).not.toContain("evidenceSubmitted");
    expect(disputedRejected.message).not.toContain("disputed");
    const evidenceStored = await evidenceCtx.repo.getAssignment(
      evidenceCtx.assignmentId,
    );
    assertDefined(evidenceStored);
    expect(evidenceStored.status).toBe("evidenceSubmitted");
    const disputedStored = await disputedAgain.repo.getAssignment(
      disputedAgain.assignmentId,
    );
    assertDefined(disputedStored);
    expect(disputedStored.status).toBe("disputed");
  });

  it("escalate 还在 rejected（返工没交）：抛 DisputeStateError，Assignment 不动、不写终裁留痕（#549）", async () => {
    const ctx = await disputedCtx();
    const { disputes, repo, store } = ctx;
    await disputes.orderRework("operator-1", ctx.assignmentId);

    await expect(disputes.escalate("r1", ctx.assignmentId, "r1")).rejects.toThrow(
      DisputeStateError,
    );
    const stored = await repo.getAssignment(ctx.assignmentId);
    assertDefined(stored);
    expect(stored.status).toBe("rejected");
    // 状态不对被挡下时不写终裁留痕（#1349 验收标准 1）
    const record = await store.get(ctx.assignmentId);
    assertDefined(record);
    expect(record.escalatedBy).toBeUndefined();
    expect(record.escalatedAt).toBeUndefined();
  });

  it("escalate 没 Rework 过的 evidenceSubmitted（首交完工、从未 Dispute）：抛 DisputeStateError，不多建记录（#549）", async () => {
    const ctx = await firstEvidenceCtx();
    const { disputes, store } = ctx;

    await expect(disputes.escalate("r1", ctx.assignmentId, "r1")).rejects.toThrow(
      DisputeStateError,
    );
    // escalate 不调 ensure：连空记录都不能留
    expect(await store.listAll()).toEqual([]);
  });

  it("裁决终局：已提交不能再提交（换一种裁决也不行），已确认不能再确认，账本不变（验收标准 3）", async () => {
    const ctx = await disputedCtx();
    const { disputes, repo } = ctx;

    await disputes.submitMoneyVerdict("operator-1", ctx.assignmentId, {
      kind: "payWorker" as const,
    });
    const afterSubmit = await repo.listLedgerEntries();
    await expect(
      disputes.submitMoneyVerdict("operator-2", ctx.assignmentId, {
        kind: "refundRequester" as const,
      }),
    ).rejects.toThrow(DisputeStateError);
    expect(await repo.listLedgerEntries()).toEqual(afterSubmit);

    await disputes.confirmVerdict("operator-finance", ctx.assignmentId);
    const afterConfirm = await repo.listLedgerEntries();
    await expect(
      disputes.confirmVerdict("operator-finance", ctx.assignmentId),
    ).rejects.toThrow(DisputeStateError);
    // 账本只多一组分录，原裁决也没被换掉
    expect(await repo.listLedgerEntries()).toEqual(afterConfirm);
    expect(afterConfirm).toHaveLength(afterSubmit.length + 1);
    const record = await disputes.get(ctx.assignmentId);
    assertDefined(record);
    expect(record.verdictKind).toBe("payWorker");
    expect(record.confirmedBy).toBe("operator-finance");
  });

  // ---- 四眼原则（#1512，#1608）：资金类裁决的确认人不能是提交人 ----
  /** 三种资金类裁决与确认时各写几条分录（disputeSettlementEntries）。 */
  const MONEY_VERDICTS = [
    { kind: "payWorker" as const, entries: 1 },
    { kind: "refundRequester" as const, entries: 1 },
    { kind: "split" as const, workerBps: 7_000, entries: 2 },
  ];

  it.each(MONEY_VERDICTS)(
    "同一人确认自己提交的 $kind 裁决：抛 DisputeSelfConfirmationError，账本、确认留痕、Assignment、败诉事件都不变（#1608 验收标准 1）",
    async ({ kind, workerBps }) => {
      const { disputes, repo, store, assignmentId } = await disputedCtx();
      const submitted = await disputes.submitMoneyVerdict("operator-1", assignmentId, {
        kind,
        workerBps,
      });
      expect(submitted.submittedBy).toBe("operator-1");
      const ledgerAfterSubmit = await repo.listLedgerEntries();
      const assignmentAfterSubmit = await repo.getAssignment(assignmentId);

      const error = await rejectionOf(
        disputes.confirmVerdict("operator-1", assignmentId),
      );
      // 是新的错误类型，不是「状态不允许」：路由按 error.name 分开映射（#1609）
      expect(error).toBeInstanceOf(DisputeSelfConfirmationError);
      expect(error.name).toBe("DisputeSelfConfirmationError");
      expect(error).not.toBeInstanceOf(DisputeStateError);
      // 账本、Dispute 记录（含 confirmedBy / confirmedAt / resolvedAt）、
      // Assignment、败诉事件都不变
      expect(await repo.listLedgerEntries()).toEqual(ledgerAfterSubmit);
      expect(await store.get(assignmentId)).toEqual(submitted);
      expect(await repo.getAssignment(assignmentId)).toEqual(assignmentAfterSubmit);
      expect(await store.lossEventsForWorker("w1")).toEqual([]);
    },
  );

  it.each(MONEY_VERDICTS)(
    "提交人 A、确认人 B 的 $kind 裁决：照常确认、写 $entries 条分录，两个人都留痕（#1608 验收标准 2）",
    async ({ kind, workerBps, entries }) => {
      const { disputes, repo, store, clock, assignmentId } = await disputedCtx();
      await disputes.submitMoneyVerdict("operator-1", assignmentId, { kind, workerBps });
      const ledgerAfterSubmit = await repo.listLedgerEntries();
      // disputedCtx 之后时钟没再走：确认时刻就是当前时刻
      const confirmedAt = clock.now();

      const confirmed = await disputes.confirmVerdict("operator-2", assignmentId);
      expect(confirmed.submittedBy).toBe("operator-1");
      expect(confirmed.confirmedBy).toBe("operator-2");
      expect(confirmed.confirmedAt).toEqual(confirmedAt);
      expect(confirmed.resolvedAt).toEqual(confirmedAt);
      expect(await store.get(assignmentId)).toEqual(confirmed);
      expect(await repo.listLedgerEntries()).toHaveLength(
        ledgerAfterSubmit.length + entries,
      );
      // 只有全退 Requester 给 Worker 记败诉事件（#437）
      expect(await store.lossEventsForWorker("w1")).toHaveLength(
        kind === "refundRequester" ? 1 : 0,
      );
    },
  );

  it("门面读到的记录是提交人不同的旧快照、被存储层按四眼原则拒绝：抛 DisputeSelfConfirmationError（不是 DisputeStateError），账本与确认留痕不变（#1608 验收标准 1、3）", async () => {
    const { disputes, store, repo, clock, photos, assignmentId } = await disputedCtx();
    await disputes.submitMoneyVerdict("operator-1", assignmentId, {
      kind: "payWorker" as const,
    });
    const real = await store.get(assignmentId);
    assertDefined(real);
    // 门面第一次读到的记录提交人是别人（快速检查放行），之后的读写都
    // 落在真实存储上，由 confirmWithEntries 的原子操作拒绝：删掉门面
    // 在存储层拒绝后的重读分支，这里会抛 DisputeStateError。
    let reads = 0;
    const staleStore: DisputeStore = Object.create(store, {
      get: {
        value: (id: string) => {
          reads += 1;
          if (reads === 1) {
            return Promise.resolve({ ...real, submittedBy: "operator-2" });
          }
          return store.get(id);
        },
      },
    });
    const racing = createDisputes({ clock, repo, store: staleStore, photos });
    const ledgerBefore = await repo.listLedgerEntries();

    const error = await rejectionOf(racing.confirmVerdict("operator-1", assignmentId));
    expect(error).toBeInstanceOf(DisputeSelfConfirmationError);
    expect(error).not.toBeInstanceOf(DisputeStateError);
    // 快照只影响门面那一次读：重读拿到的是真实记录
    expect(reads).toBe(2);
    expect(await store.get(assignmentId)).toEqual(real);
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("Rework 裁决不走确认：下 Rework 的本人去确认，照旧抛 DisputeStateError 而不是 DisputeSelfConfirmationError，账本不变（#1608）", async () => {
    const { disputes, repo, store, clock, assignmentId } = await disputedCtx();
    await store.submitVerdict(assignmentId, {
      verdictKind: "rework",
      submittedBy: "operator-1",
      submittedAt: clock.now(),
    });
    const ledgerBefore = await repo.listLedgerEntries();

    const error = await rejectionOf(
      disputes.confirmVerdict("operator-1", assignmentId),
    );
    expect(error).toBeInstanceOf(DisputeStateError);
    expect(error).not.toBeInstanceOf(DisputeSelfConfirmationError);
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("同一人确认在读 job / assignment 之前就被拒掉：不碰仓库，抛 DisputeSelfConfirmationError（#1608）", async () => {
    const { disputes, repo, store, clock, photos, assignmentId } = await disputedCtx();
    await disputes.submitMoneyVerdict("operator-1", assignmentId, {
      kind: "payWorker" as const,
    });
    // 删掉门面的快速检查时，确认会先读 job / assignment，之后才被存储层
    // 挡下：数仓库的读取次数，锁住「先拒后读」的顺序
    let reads = 0;
    const countingRepo = Object.create(repo, {
      getJob: {
        value: (jobId: string) => {
          reads += 1;
          return repo.getJob(jobId);
        },
      },
      getAssignment: {
        value: (id: string) => {
          reads += 1;
          return repo.getAssignment(id);
        },
      },
    });
    const guarded = createDisputes({ clock, repo: countingRepo, store, photos });

    const error = await rejectionOf(guarded.confirmVerdict("operator-1", assignmentId));
    expect(error).toBeInstanceOf(DisputeSelfConfirmationError);
    expect(reads).toBe(0);
  });

  // ---- 驳回待确认的资金类裁决（#2395，#433 决定 A 的四眼原则）----

  it("另一位财务驳回待确认的资金类裁决：回到未裁决、可以重新提交；账本、败诉事件都不变（#2395 验收标准 1）", async () => {
    const { disputes, repo, store, assignmentId } = await disputedCtx();
    await disputes.submitMoneyVerdict("operator-1", assignmentId, {
      kind: "payWorker" as const,
    });
    const ledgerAfterSubmit = await repo.listLedgerEntries();

    const rejected = await disputes.rejectVerdict(
      "operator-finance",
      assignmentId,
    );
    expect(rejected.verdictKind).toBeUndefined();
    expect(rejected.workerBps).toBeUndefined();
    expect(rejected.submittedBy).toBeUndefined();
    expect(rejected.submittedAt).toBeUndefined();
    // 确认与 Rework 留痕本来就没设，驳回不补写
    expect(rejected.confirmedAt).toBeUndefined();
    expect(rejected.reworkOrderedAt).toBeUndefined();
    expect(await store.get(assignmentId)).toEqual(rejected);
    expect(await repo.listLedgerEntries()).toEqual(ledgerAfterSubmit);
    expect(await store.lossEventsForWorker("w1")).toEqual([]);

    // 回到未裁决：换一个人重新提交资金类裁决成功
    const resubmitted = await disputes.submitMoneyVerdict("operator-2", assignmentId, {
      kind: "split" as const,
      workerBps: 7_000,
    });
    expect(resubmitted.verdictKind).toBe("split");
    expect(resubmitted.submittedBy).toBe("operator-2");
  });

  it("驳回留痕只存不显示：被驳回的那次提交连同驳回人进了只插入的留痕表，反复驳回各占一行（#2395 验收标准 1）", async () => {
    const { disputes, store, clock, assignmentId } = await disputedCtx();
    await disputes.submitMoneyVerdict("operator-1", assignmentId, {
      kind: "refundRequester" as const,
    });
    await disputes.rejectVerdict("operator-finance", assignmentId);
    clock.advance(60_000);
    await disputes.submitMoneyVerdict("operator-2", assignmentId, {
      kind: "payWorker" as const,
    });
    await disputes.rejectVerdict("operator-1", assignmentId);

    const rejections = store.allVerdictRejections();
    expect(rejections).toHaveLength(2);
    expect(rejections[0]).toMatchObject({
      assignmentId,
      verdictKind: "refundRequester",
      submittedBy: "operator-1",
      rejectedBy: "operator-finance",
    });
    expect(rejections[1]).toMatchObject({
      assignmentId,
      verdictKind: "payWorker",
      submittedBy: "operator-2",
      rejectedBy: "operator-1",
    });
  });

  it("提交人本人驳回自己的提交：抛 DisputeSelfConfirmationError（不是 DisputeStateError），记录与账本不变（#2395 验收标准 2）", async () => {
    const { disputes, repo, store, assignmentId } = await disputedCtx();
    const submitted = await disputes.submitMoneyVerdict("operator-1", assignmentId, {
      kind: "payWorker" as const,
    });
    const ledgerBefore = await repo.listLedgerEntries();

    const error = await rejectionOf(
      disputes.rejectVerdict("operator-1", assignmentId),
    );
    expect(error).toBeInstanceOf(DisputeSelfConfirmationError);
    expect(error.name).toBe("DisputeSelfConfirmationError");
    expect(error).not.toBeInstanceOf(DisputeStateError);
    expect(await store.get(assignmentId)).toEqual(submitted);
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(store.allVerdictRejections()).toEqual([]);
  });

  it("没有 Dispute、未提交裁决、已确认的裁决驳回：抛 DisputeStateError，留痕表与账本什么都不写（#2395 验收标准 2）", async () => {
    const { disputes, repo, store, assignmentId } = await disputedCtx();
    const ledgerAfterPublish = await repo.listLedgerEntries();

    // 还没有 Dispute 记录（raiseDispute 只推进 Assignment）
    await expect(
      disputes.rejectVerdict("operator-finance", assignmentId),
    ).rejects.toThrow(DisputeStateError);
    // 有记录但没提交裁决
    await disputes.ensure(assignmentId);
    await expect(
      disputes.rejectVerdict("operator-finance", assignmentId),
    ).rejects.toThrow(DisputeStateError);
    // 已确认（终局）
    await disputes.submitMoneyVerdict("operator-1", assignmentId, {
      kind: "payWorker" as const,
    });
    await disputes.confirmVerdict("operator-finance", assignmentId);
    const afterConfirm = await repo.listLedgerEntries();
    await expect(
      disputes.rejectVerdict("operator-2", assignmentId),
    ).rejects.toThrow(DisputeStateError);
    const record = await disputes.get(assignmentId);
    assertDefined(record);
    expect(record.verdictKind).toBe("payWorker");
    expect(record.confirmedBy).toBe("operator-finance");
    expect(store.allVerdictRejections()).toEqual([]);
    // 全程只有确认那次写账
    expect(await repo.listLedgerEntries()).toEqual(afterConfirm);
    expect(afterConfirm).toHaveLength(ledgerAfterPublish.length + 1);
  });

  it("Rework 裁决不可驳回：照旧抛 DisputeStateError 而不是 DisputeSelfConfirmationError，留痕表与账本不变（#2395）", async () => {
    const { disputes, repo, store, clock, assignmentId } = await disputedCtx();
    // Dispute 记录是惰性建的：先 ensure 一条，再照 #1608 的做法走存储
    // 直接提交 Rework（门面还不能提交 Rework，#423）
    await disputes.ensure(assignmentId);
    await store.submitVerdict(assignmentId, {
      verdictKind: "rework",
      submittedBy: "operator-1",
      submittedAt: clock.now(),
    });
    const ledgerBefore = await repo.listLedgerEntries();

    const error = await rejectionOf(
      disputes.rejectVerdict("operator-1", assignmentId),
    );
    expect(error).toBeInstanceOf(DisputeStateError);
    expect(error).not.toBeInstanceOf(DisputeSelfConfirmationError);
    const record = await store.get(assignmentId);
    expect(record?.verdictKind).toBe("rework");
    expect(store.allVerdictRejections()).toEqual([]);
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("rejectVerdict 带原因（#3813 验收标准 2）：trim 后的原因写进驳回留痕、verdictRejectionsFor 读出；不传原因（含显式传 undefined）的留痕没有 reason 键，旧记录同样不带", async () => {
    const { disputes, store, clock, assignmentId } = await disputedCtx();
    await disputes.submitMoneyVerdict("operator-1", assignmentId, {
      kind: "payWorker" as const,
    });
    await disputes.rejectVerdict(
      "operator-finance",
      assignmentId,
      undefined,
      "  Split ratio does not match the photos  ",
    );
    clock.advance(60_000);
    await disputes.submitMoneyVerdict("operator-2", assignmentId, {
      kind: "refundRequester" as const,
    });
    // 不传原因：旧行为（第 4 个参数省略）
    await disputes.rejectVerdict("operator-finance", assignmentId);
    clock.advance(60_000);
    await disputes.submitMoneyVerdict("operator-1", assignmentId, {
      kind: "payWorker" as const,
    });
    // 显式传 undefined 与不传等价：可选参数省略时拿到的就是 undefined
    await disputes.rejectVerdict(
      "operator-finance",
      assignmentId,
      undefined,
      undefined,
    );

    const rejections = await disputes.verdictRejectionsFor(assignmentId);
    expect(rejections).toHaveLength(3);
    const [withReason, withoutReason, explicitUndefined] = rejections;
    assertDefined(withReason);
    assertDefined(withoutReason);
    assertDefined(explicitUndefined);
    // 原因 trim 后入库
    expect(withReason).toMatchObject({
      assignmentId,
      verdictKind: "payWorker",
      submittedBy: "operator-1",
      rejectedBy: "operator-finance",
      reason: "Split ratio does not match the photos",
    });
    // 不带原因的留痕真的没有 reason 键（不是 undefined 或 null）：与
    // 迁移前就有的旧留痕同形
    expect(Object.hasOwn(withoutReason, "reason")).toBe(false);
    expect(withoutReason).toMatchObject({
      verdictKind: "refundRequester",
      submittedBy: "operator-2",
      rejectedBy: "operator-finance",
    });
    expect(Object.hasOwn(explicitUndefined, "reason")).toBe(false);
    expect(explicitUndefined).toMatchObject({
      verdictKind: "payWorker",
      submittedBy: "operator-1",
      rejectedBy: "operator-finance",
    });
    // 按单读与全量读一致
    expect(store.allVerdictRejections()).toStrictEqual(rejections);
  });

  // ---- 驳回原因的校验（#3813，#3673 决定 A）：去掉首尾空白后 1～500 字 ----
  // 接法照 app/test/malicious-inputs.test.ts：每个类别一个 it.each。
  describe("驳回原因的校验（#3813，#3673 决定 A，经 Disputes.rejectVerdict）", () => {
    /** 待确认的资金类裁决（split 6000），连同此刻的记录与账本，供「什么都没动」逐项对比。 */
    async function pendingVerdictCtx() {
      const ctx = await disputedCtx();
      await ctx.disputes.submitMoneyVerdict("operator-1", ctx.assignmentId, {
        kind: "split" as const,
        workerBps: 6_000,
      });
      return {
        ...ctx,
        pending: await ctx.store.get(ctx.assignmentId),
        ledger: await ctx.repo.listLedgerEntries(),
      };
    }

    /**
     * 原因非法的驳回：抛 DisputeVerdictError（不是状态错误，路由按 name
     * 映射），且什么都没写——留痕为空、裁决仍是待确认（种类、比例、提交人、
     * 提交时刻都不变）、账本不变。返回错误本体，供用例比对固定文案。
     */
    async function expectReasonRejectedWithoutWriting(
      ctx: Awaited<ReturnType<typeof pendingVerdictCtx>>,
      reason: unknown,
    ): Promise<DisputeVerdictError> {
      const error = await rejectionOf(
        ctx.disputes.rejectVerdict(
          "operator-finance",
          ctx.assignmentId,
          undefined,
          reason,
        ),
      );
      if (!(error instanceof DisputeVerdictError)) {
        throw new Error(`expected DisputeVerdictError, got ${error.name}`);
      }
      expect(await ctx.disputes.verdictRejectionsFor(ctx.assignmentId)).toEqual(
        [],
      );
      expect(ctx.store.allVerdictRejections()).toEqual([]);
      const record = await ctx.store.get(ctx.assignmentId);
      expect(record).toStrictEqual(ctx.pending);
      expect(record?.verdictKind).toBe("split");
      expect(record?.workerBps).toBe(6_000);
      expect(record?.submittedBy).toBe("operator-1");
      expect(record?.submittedAt).toEqual(ctx.pending?.submittedAt);
      expect(record?.confirmedAt).toBeUndefined();
      expect(await ctx.repo.listLedgerEntries()).toEqual(ctx.ledger);
      return error;
    }

    // 所有用例都报同一句文案：控制字符在 trim 之前的原串上挡，单独的
    // TAB / LF / CR 不落进「空串」分支
    it.each(controlChars)(
      "驳回原因是控制字符 $label：抛 DisputeVerdictError，留痕不写、裁决仍是待确认（#3813 验收标准 3）",
      async ({ value }) => {
        const ctx = await pendingVerdictCtx();
        const error = await expectReasonRejectedWithoutWriting(ctx, value);
        expect(error.message).toBe(
          "invalid dispute verdict: verdict rejection reason must not contain control characters",
        );
      },
    );

    it.each(emptyAndLong)(
      "驳回原因是「$label」：抛 DisputeVerdictError，留痕不写、裁决仍是待确认（#3813 验收标准 3）",
      async ({ label, value }) => {
        const ctx = await pendingVerdictCtx();
        const error = await expectReasonRejectedWithoutWriting(ctx, value);
        // 固定文案按类别写死，不带原文
        const expectedMessages: Record<string, string> = {
          空串:
            "invalid dispute verdict: verdict rejection reason must not be empty or blank",
          只有空白:
            "invalid dispute verdict: verdict rejection reason must not contain control characters",
          "超长串（10k 字符）": `invalid dispute verdict: verdict rejection reason must not exceed ${MAX_REJECTION_REASON_LENGTH} characters`,
        };
        expect(error.message).toBe(expectedMessages[label]);
      },
    );

    // 「只有空白」补不含控制字符的：emptyAndLong 的 " \t " 带 TAB，是在上面
    // 控制字符那一关被拒的。纯空白（含全角空格、NBSP 这类 JS 当空白 trim
    // 掉的）和只剩零宽字符的原因，要按「空串或只有空白」拒——不能当成
    // 没填原因放行、存成 NULL。
    it.each([
      { label: "只有空格", value: "   " },
      { label: "只有全角空格", value: "\u3000\u3000" },
      { label: "只有不换行空格（NBSP）", value: "\u00a0" },
      { label: "只有零宽空格", value: "\u200b\u200b" },
    ])(
      "驳回原因是「$label」（不含控制字符）：抛 DisputeVerdictError，不当成没填原因，留痕不写、裁决仍是待确认（#3813 验收标准 3）",
      async ({ value }) => {
        const ctx = await pendingVerdictCtx();
        const error = await expectReasonRejectedWithoutWriting(ctx, value);
        expect(error.message).toBe(
          "invalid dispute verdict: verdict rejection reason must not be empty or blank",
        );
      },
    );

    /** 不可见字符类别里唯一放行的一条：开头的 BOM 是 trim 去得掉的空白，归到下面「可见文本」那组。 */
    const BOM_AT_START = "\uFEFFAcme";

    // 不可见与双向字符（用例集里展示型字段才用的两个类别）：原因是审计
    // 留痕，不能存进去之后显示成另一个样子。只剩不可见字符（C1、双向
    // 控制、零宽）的按「空串或只有空白」拒；夹在文字里的不可见字符和
    // 单独的代理字符按「含不可见字符」拒——后者是 parseStrictText 的
    // invalidCharacters 分支，上面几组用例都走不到它。
    it.each(
      [...invisibleAndBidi, ...invisibleFormatting].filter(
        ({ value }) => value !== BOM_AT_START,
      ),
    )(
      "驳回原因是不可见 / 双向字符 $label：抛 DisputeVerdictError，留痕不写、裁决仍是待确认（#3813）",
      async ({ value }) => {
        const ctx = await pendingVerdictCtx();
        const error = await expectReasonRejectedWithoutWriting(ctx, value);
        // 固定文案两句之一、不带原文：只剩不可见字符的报「空」，夹在
        // 文字里的报「含不可见字符」
        expect([
          "invalid dispute verdict: verdict rejection reason must not be empty or blank",
          "invalid dispute verdict: verdict rejection reason must not contain invisible or invalid characters",
        ]).toContain(error.message);
      },
    );

    // 夹在正常文字中间的形态（真实输入更可能是这样）：整条原因拒掉，
    // 不剥掉不可见字符后放行
    it.each([
      { label: "双向控制符 U+202E", value: "看错\u202E金额" },
      { label: "C1 控制字符 U+0085", value: "看错\u0085金额" },
      { label: "BOM U+FEFF", value: "看错\uFEFF金额" },
      { label: "软连字符 U+00AD", value: "看\u00AD错金额" },
      { label: "单独的高代理字符", value: "看错\uD800金额" },
      { label: "结尾的零宽连接符", value: "看错金额\u200D" },
    ])(
      "驳回原因的文字里夹着「$label」：抛 DisputeVerdictError（含不可见字符），不剥掉后放行，留痕不写、裁决仍是待确认（#3813）",
      async ({ value }) => {
        const ctx = await pendingVerdictCtx();
        const error = await expectReasonRejectedWithoutWriting(ctx, value);
        expect(error.message).toBe(
          "invalid dispute verdict: verdict rejection reason must not contain invisible or invalid characters",
        );
      },
    );

    // nonStrings 里的 undefined 就是「不传原因」（可选参数省略时拿到的也是
    // undefined），那是验收标准 2 的旧行为，不算非法值
    it.each(nonStrings.filter(({ value }) => value !== undefined))(
      "驳回原因是非字符串 $label：抛 DisputeVerdictError、不抛 TypeError，留痕不写、裁决仍是待确认（#3813 验收标准 3）",
      async ({ value }) => {
        const ctx = await pendingVerdictCtx();
        const error = await expectReasonRejectedWithoutWriting(ctx, value);
        expect(error.message).toBe(
          "invalid dispute verdict: verdict rejection reason must be a string",
        );
      },
    );

    it("驳回原因的长度边界（#3813）：500 字放行、501 字拒绝，长度按 UTF-16 码元计（emoji 算 2）；被拒的那次不留痕，之后的合法驳回照常", async () => {
      const tooLong = await pendingVerdictCtx();
      const error = await expectReasonRejectedWithoutWriting(tooLong, "字".repeat(501));
      expect(error.message).toBe(
        `invalid dispute verdict: verdict rejection reason must not exceed ${MAX_REJECTION_REASON_LENGTH} characters`,
      );
      // 501 个 emoji 是 1002 个码元，同样超长
      await expectReasonRejectedWithoutWriting(
        await pendingVerdictCtx(),
        "😀".repeat(251),
      );

      const atLimit = await pendingVerdictCtx();
      const rejected = await atLimit.disputes.rejectVerdict(
        "operator-finance",
        atLimit.assignmentId,
        undefined,
        "字".repeat(500),
      );
      expect(rejected.submittedAt).toBeUndefined();
      const rejections = await atLimit.disputes.verdictRejectionsFor(atLimit.assignmentId);
      expect(rejections).toHaveLength(1);
      expect(rejections[0]).toMatchObject({
        verdictKind: "split",
        workerBps: 6_000,
        reason: "字".repeat(500),
      });
    });

    // 反斜杠 / 斜杠 / 协议 / @ / 非 ASCII 近形字符都是可见文本：原因是
    // 自由文本，不是地址或标识符，一律放行且原样保留（trim 后）。开头的
    // BOM 同理：trim 去得掉的空白，存 trim 后的值
    it.each([
      ...slashBackslash,
      ...protocolAndAt,
      ...nonAsciiLookalikes,
      { label: "开头的 BOM（trim 去掉）", value: BOM_AT_START },
    ])(
      "驳回原因是可见文本 $label：放行且原样保留（trim 后）（#3813）",
      async ({ value }) => {
        const ctx = await pendingVerdictCtx();
        await ctx.disputes.rejectVerdict(
          "operator-finance",
          ctx.assignmentId,
          undefined,
          value,
        );
        const rejections = await ctx.disputes.verdictRejectionsFor(ctx.assignmentId);
        expect(rejections).toHaveLength(1);
        expect(rejections[0]).toMatchObject({ reason: value.trim() });
      },
    );

    it("驳回原因非法时的错误名是 DisputeVerdictError、文案固定，不带原因原文（#3813）", async () => {
      const ctx = await pendingVerdictCtx();
      const error = await expectReasonRejectedWithoutWriting(
        ctx,
        "内部备注 secret\u0000",
      );
      expect(error.name).toBe("DisputeVerdictError");
      expect(error.message).toBe(
        "invalid dispute verdict: verdict rejection reason must not contain control characters",
      );
    });
  });

  it("rejectVerdict 按读到的提交驳回（#2407 验收标准 1）：读到之后被驳回并重新提交，传旧提交时刻的驳回抛「resubmitted」的 DisputeStateError、记录与留痕不变；传当前提交时刻的驳回照常成功", async () => {
    const { disputes, repo, store, clock, assignmentId } = await disputedCtx();
    await disputes.submitMoneyVerdict("operator-1", assignmentId, {
      kind: "refundRequester" as const,
    });
    const read = await store.get(assignmentId);
    assertDefined(read);
    const readSubmittedAt = read.submittedAt;
    assertDefined(readSubmittedAt);
    // 读之后：另一位财务驳回、Operator 重新提交（时刻已走）
    await disputes.rejectVerdict("operator-finance", assignmentId);
    clock.advance(60_000);
    await disputes.submitMoneyVerdict("operator-2", assignmentId, {
      kind: "refundRequester" as const,
    });
    const ledgerBefore = await repo.listLedgerEntries();
    // 旧页面读到的提交已被驳回并重新提交：留痕此刻只有第一次驳回那一条
    const trailsBefore = store.allVerdictRejections();
    expect(trailsBefore).toHaveLength(1);

    const error = await rejectionOf(
      disputes.rejectVerdict("operator-finance", assignmentId, readSubmittedAt),
    );
    expect(error).toBeInstanceOf(DisputeStateError);
    expect(error).not.toBeInstanceOf(DisputeSelfConfirmationError);
    // 门面守卫在进存储层之前就拒绝：完整固定文案（去掉守卫会落到存储
    // 层拒绝后的重读分支，文案变成「not pending confirmation」）
    expect(error.message).toBe(
      `dispute on assignment ${assignmentId} does not allow this operation: verdict was resubmitted after it was read`,
    );
    // 记录不变：仍是重新提交的那笔，待确认
    const pending = await store.get(assignmentId);
    expect(pending?.submittedBy).toBe("operator-2");
    expect(pending?.submittedAt).toEqual(clock.now());
    expect(pending?.confirmedAt).toBeUndefined();
    // 账本不变，失败驳回不写留痕
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(store.allVerdictRejections()).toEqual(trailsBefore);

    // 传入当前提交时刻：照常驳回
    const rejected = await disputes.rejectVerdict(
      "operator-finance",
      assignmentId,
      clock.now(),
    );
    expect(rejected.submittedAt).toBeUndefined();
    expect(rejected.confirmedAt).toBeUndefined();
    expect(store.allVerdictRejections()).toHaveLength(2);
  });

  it("confirmVerdict 按读到的提交记账（#2395 验收标准 3）：读到之后被驳回并重新提交，传旧提交时刻的确认抛 DisputeStateError、账本与败诉事件不写；传当前提交时刻的确认照常成功", async () => {
    const { disputes, repo, store, clock, assignmentId } = await disputedCtx();
    await disputes.submitMoneyVerdict("operator-1", assignmentId, {
      kind: "refundRequester" as const,
    });
    const read = await store.get(assignmentId);
    assertDefined(read);
    const readSubmittedAt = read.submittedAt;
    assertDefined(readSubmittedAt);
    // 读之后：另一位财务驳回、Operator 重新提交（时刻已走）
    await disputes.rejectVerdict("operator-finance", assignmentId);
    clock.advance(60_000);
    await disputes.submitMoneyVerdict("operator-2", assignmentId, {
      kind: "refundRequester" as const,
    });
    const ledgerBefore = await repo.listLedgerEntries();

    const error = await rejectionOf(
      disputes.confirmVerdict("operator-finance", assignmentId, readSubmittedAt),
    );
    expect(error).toBeInstanceOf(DisputeStateError);
    expect(error).not.toBeInstanceOf(DisputeSelfConfirmationError);
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await store.lossEventsForWorker("w1")).toEqual([]);
    const pending = await store.get(assignmentId);
    expect(pending?.confirmedAt).toBeUndefined();
    expect(pending?.resolvedAt).toBeUndefined();
    expect(pending?.submittedAt).toEqual(clock.now());

    // 传入当前提交时刻：照常确认、记账
    const confirmed = await disputes.confirmVerdict(
      "operator-finance",
      assignmentId,
      clock.now(),
    );
    expect(confirmed.confirmedBy).toBe("operator-finance");
    expect(confirmed.submittedBy).toBe("operator-2");
    expect(await repo.listLedgerEntries()).toHaveLength(
      ledgerBefore.length + 1,
    );
  });

  it("没有 Dispute 记录就确认：抛 DisputeStateError，不记账", async () => {
    const { disputes, repo, assignmentId } = await disputedCtx();
    await expect(
      disputes.confirmVerdict("operator-finance", assignmentId),
    ).rejects.toThrow(DisputeStateError);
    expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);
  });

  it("Assignment 不是 disputed（rejected）时提交资金类裁决：抛 DisputeStateError，不留记录、不记账（验收标准 3）", async () => {
    const { disputes, repo, assignmentId } = await rejectedCtx();
    await expect(
      disputes.submitMoneyVerdict("operator-1", assignmentId, {
        kind: "payWorker" as const,
      }),
    ).rejects.toThrow(DisputeStateError);
    expect(await disputes.get(assignmentId)).toBeUndefined();
    expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);
  });

  it("split 缺 workerBps 或非法：抛 DisputeVerdictError，校验先于建记录（不留任何写入）", async () => {
    const { disputes, repo, assignmentId } = await disputedCtx();
    for (const bad of [undefined, 0, 1.5]) {
      await expect(
        disputes.submitMoneyVerdict("operator-1", assignmentId, {
          kind: "split",
          workerBps: bad,
        }),
      ).rejects.toThrow(DisputeVerdictError);
    }
    expect(await disputes.get(assignmentId)).toBeUndefined();
    expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);
  });

  it("确认时写账失败：确认留痕整体回滚，重试可从原状态重做", async () => {
    const { disputes, repo, assignmentId } = await disputedCtx();
    await disputes.submitMoneyVerdict("operator-1", assignmentId, {
      kind: "split" as const,
      workerBps: 7_000,
    });

    repo.failNextLedgerAppend();
    await expect(
      disputes.confirmVerdict("operator-finance", assignmentId),
    ).rejects.toThrow();
    const rolled = await disputes.get(assignmentId);
    assertDefined(rolled);
    expect(rolled.confirmedBy).toBeUndefined();
    expect(rolled.confirmedAt).toBeUndefined();
    expect(rolled.resolvedAt).toBeUndefined();
    expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);

    const retried = await disputes.confirmVerdict("operator-finance", assignmentId);
    expect(retried.confirmedBy).toBe("operator-finance");
    expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH + 2);
  });

  it("全退裁决确认时写账失败：败诉事件也不留，重试成功后恰好一条（#437 验收标准 1）", async () => {
    const ctx = await disputedCtx();
    const { disputes, repo, store, assignmentId } = ctx;
    await disputes.submitMoneyVerdict("operator-1", assignmentId, {
      kind: "refundRequester" as const,
    });

    repo.failNextLedgerAppend();
    await expect(
      disputes.confirmVerdict("operator-finance", assignmentId),
    ).rejects.toThrow();
    // 事件与确认留痕、账本在同一个事务里：谁都不能先落
    expect(await store.lossEventsForWorker("w1")).toEqual([]);
    const rolled = await disputes.get(assignmentId);
    assertDefined(rolled);
    expect(rolled.confirmedAt).toBeUndefined();
    expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);

    const retried = await disputes.confirmVerdict("operator-finance", assignmentId);
    expect(retried.confirmedBy).toBe("operator-finance");
    expect(await store.lossEventsForWorker("w1")).toHaveLength(1);
  });
  // ---- Bad-faith Flag（#1322，#438 拆 1/3）----
  // 这组用例的 Job 都由 r1 发布：资金类裁决带 badFaith 时，被标记的就是
  // 本单的 Requester r1（assignment.requesterId）。

  const BAD_FAITH_REASON = "Raised the dispute only to dodge payment";

  /**
   * 不合法的理由（提交裁决的 badFaith 与撤销共用）：规则见
   * parseBadFaithReason，逐类别的恶意输入用例集在
   * app/test/malicious-inputs.test.ts；这里锁的是门面——校验先于存储，
   * 被挡下时不留任何写入。
   */
  const INVALID_REASONS: readonly { label: string; reason: unknown }[] = [
    { label: "空串", reason: "" },
    { label: "只有空白", reason: " \t " },
    { label: "全角空格", reason: "　" },
    { label: "超过 500 字符", reason: "x".repeat(501) },
    { label: "含 NUL", reason: "dodges\u0000payment" },
    { label: "含 TAB", reason: "dodges\tpayment" },
    { label: "含 LF / CR", reason: "dodges\npayment\r" },
    { label: "含 DEL", reason: "dodges\u007fpayment" },
    { label: "非字符串：数组", reason: ["dodges payment"] },
    { label: "非字符串：null", reason: null },
    { label: "非字符串：对象", reason: { text: "dodges payment" } },
    { label: "缺失", reason: undefined },
  ];

  it.each([
    { kind: "payWorker" as const },
    { kind: "refundRequester" as const },
    { kind: "split" as const, workerBps: 7_000 },
  ])(
    "资金类裁决（$kind）带 badFaith：裁决成功后恰好多一条 flag 事件，对象 / 来源 Assignment / 操作人 / 理由 / 时刻都对（#1322 验收标准 1）",
    async ({ kind, workerBps }) => {
      const ctx = await disputedCtx();
      const { disputes, clock, store, repo, assignmentId } = ctx;
      clock.advance(60_000);
      expect(await store.badFaithFlagEventsFor("r1")).toEqual([]);

      const submitted = await disputes.submitMoneyVerdict("operator-1", assignmentId, {
        kind,
        workerBps,
        badFaith: { reason: BAD_FAITH_REASON },
      });

      expect(submitted.verdictKind).toBe(kind);
      const events = await store.badFaithFlagEventsFor("r1");
      expect(events).toEqual([
        {
          seq: expect.any(Number),
          requesterId: "r1",
          action: "flag",
          assignmentId,
          operatorId: "operator-1",
          reason: BAD_FAITH_REASON,
          // 与裁决提交留痕是同一个 clock.now()
          at: clock.now(),
        },
      ]);
      expect(submitted.submittedAt).toEqual(clock.now());
      // 只有本单的 Requester 被标记；打标记不动账（账要等财务确认才写）
      expect(await store.badFaithFlagEventsFor("r2")).toEqual([]);
      expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);

      // 之后财务确认、裁决结案，都不再动这条标记
      clock.advance(60_000);
      await disputes.confirmVerdict("operator-finance", assignmentId);
      expect(await store.badFaithFlagEventsFor("r1")).toEqual(events);
    },
  );

  it("资金类裁决不带 badFaith：不写事件，裁决照常提交（#1322 验收标准 1）", async () => {
    const ctx = await disputedCtx();
    const submitted = await ctx.disputes.submitMoneyVerdict("operator-1", ctx.assignmentId, {
      kind: "payWorker",
    });
    expect(submitted.verdictKind).toBe("payWorker");
    expect(await ctx.store.badFaithFlagEventsFor("r1")).toEqual([]);
    // badFaith 显式传 undefined 等同没带
    const again = await disputedCtx();
    await again.disputes.submitMoneyVerdict("operator-1", again.assignmentId, {
      kind: "payWorker",
      badFaith: undefined,
    });
    expect(await again.store.badFaithFlagEventsFor("r1")).toEqual([]);
  });

  it("理由里的斜杠、协议、@、非 ASCII 近形字符是自由文本：按原文保存，不被改写", async () => {
    const ctx = await disputedCtx();
    // 两端空白也照原样保留（审计记录不做 trim）
    const reason = "  //user@evil.com dodges ／ pays  ";
    await ctx.disputes.submitMoneyVerdict("operator-1", ctx.assignmentId, {
      kind: "payWorker",
      badFaith: { reason },
    });
    expect(await ctx.store.badFaithFlagEventsFor("r1")).toEqual([
      expect.objectContaining({ action: "flag", reason }),
    ]);
  });

  it("带 badFaith 但裁决被拒（已裁决 / 状态不对 / Assignment 不存在）：抛 DisputeStateError，不写事件、不动账（#1322 验收标准 1）", async () => {
    const flag = { kind: "payWorker" as const, badFaith: { reason: BAD_FAITH_REASON } };

    // 已裁决（终局）：另一个人再带 badFaith 提交
    const done = await disputedCtx();
    await done.disputes.submitMoneyVerdict("operator-1", done.assignmentId, {
      kind: "payWorker",
    });
    await expect(
      done.disputes.submitMoneyVerdict("operator-2", done.assignmentId, {
        ...flag,
        kind: "refundRequester",
      }),
    ).rejects.toThrow(DisputeStateError);
    expect(await done.store.badFaithFlagEventsFor("r1")).toEqual([]);
    // 原裁决没被换掉
    expect(await done.disputes.get(done.assignmentId)).toMatchObject({
      verdictKind: "payWorker",
      submittedBy: "operator-1",
    });
    expect(await done.repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);

    // 状态不对：Assignment 还在 rejected，没进 disputed
    const rejected = await rejectedCtx();
    await expect(
      rejected.disputes.submitMoneyVerdict("operator-1", rejected.assignmentId, flag),
    ).rejects.toThrow(DisputeStateError);
    expect(await rejected.store.badFaithFlagEventsFor("r1")).toEqual([]);
    expect(await rejected.disputes.get(rejected.assignmentId)).toBeUndefined();
    expect(await rejected.repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);

    // Assignment 不存在
    const missing = await disputedCtx();
    await expect(
      missing.disputes.submitMoneyVerdict("operator-1", "assignment-missing", flag),
    ).rejects.toThrow(DisputeStateError);
    expect(await missing.store.badFaithFlagEventsFor("r1")).toEqual([]);
  });

  it("并发两次带 badFaith 提交同一单：裁决只成功一次，恰好一条 flag 事件，属于成功的那一次（#1322 验收标准 1）", async () => {
    const ctx = await disputedCtx();
    const { disputes, store, assignmentId } = ctx;
    const results = await Promise.allSettled([
      disputes.submitMoneyVerdict("operator-1", assignmentId, {
        kind: "payWorker",
        badFaith: { reason: BAD_FAITH_REASON },
      }),
      disputes.submitMoneyVerdict("operator-2", assignmentId, {
        kind: "refundRequester",
        badFaith: { reason: BAD_FAITH_REASON },
      }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failure = results.find((r) => r.status === "rejected");
    assertDefined(failure);
    expect(failure.status === "rejected" && failure.reason).toBeInstanceOf(DisputeStateError);

    const events = await store.badFaithFlagEventsFor("r1");
    expect(events).toHaveLength(1);
    const record = await disputes.get(assignmentId);
    assertDefined(record);
    expect(events[0]).toMatchObject({
      action: "flag",
      assignmentId,
      operatorId: record.submittedBy,
      reason: BAD_FAITH_REASON,
      at: record.submittedAt,
    });
  });

  it.each(INVALID_REASONS)(
    "带 badFaith 但理由不合法（$label）：抛 DisputeVerdictError，裁决和事件都不写，也不留 Dispute 记录（#1322 验收标准 2）",
    async ({ reason }) => {
      const ctx = await disputedCtx();
      const { disputes, store, repo, assignmentId } = ctx;
      await expect(
        disputes.submitMoneyVerdict("operator-1", assignmentId, {
          kind: "payWorker",
          badFaith: { reason },
        }),
      ).rejects.toThrow(DisputeVerdictError);
      // 校验先于 ensure 与裁决提交：没有留下空的 Dispute 记录，Assignment 还在 disputed
      expect(await disputes.get(assignmentId)).toBeUndefined();
      expect(await store.badFaithFlagEventsFor("r1")).toEqual([]);
      expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);
      const stored = await repo.getAssignment(assignmentId);
      assertDefined(stored);
      expect(stored.status).toBe("disputed");

      // 被拒不留副作用：换成合法理由重试成功，恰好一条事件
      await disputes.submitMoneyVerdict("operator-1", assignmentId, {
        kind: "payWorker",
        badFaith: { reason: BAD_FAITH_REASON },
      });
      expect(await store.badFaithFlagEventsFor("r1")).toEqual([
        expect.objectContaining({ action: "flag", reason: BAD_FAITH_REASON }),
      ]);
    },
  );

  it("badFaith 不是带 reason 的对象（null / 字符串）：按理由不合法拒绝，不抛 TypeError、不留写入", async () => {
    for (const badFaith of [null, "dodges payment", ["dodges payment"]]) {
      const ctx = await disputedCtx();
      await expect(
        ctx.disputes.submitMoneyVerdict("operator-1", ctx.assignmentId, {
          kind: "payWorker",
          // 故意绕过类型：命令层把表单载荷原样透传时会出现的形状
          badFaith: badFaith as never,
        }),
      ).rejects.toThrow(DisputeVerdictError);
      expect(await ctx.disputes.get(ctx.assignmentId)).toBeUndefined();
      expect(await ctx.store.badFaithFlagEventsFor("r1")).toEqual([]);
    }
  });

  it("本单 Requester 的 id 形状不合法：带 badFaith 的裁决按 fail-closed 拒绝，裁决不提交、不写事件", async () => {
    const ctx = await disputedCtx();
    const { disputes, store, assignmentId } = ctx;
    const submit = vi.spyOn(store, "submitVerdict");
    vi.spyOn(ctx.repo, "getAssignment").mockResolvedValue({
      ...ctx.assignment,
      requesterId: "bad\u0000id",
    });

    await expect(
      disputes.submitMoneyVerdict("operator-1", assignmentId, {
        kind: "payWorker",
        badFaith: { reason: BAD_FAITH_REASON },
      }),
    ).rejects.toThrow(DisputeStateError);
    // 根本没到存储：裁决没提交，也没留下 Dispute 记录
    expect(submit).not.toHaveBeenCalled();
    expect(await disputes.get(assignmentId)).toBeUndefined();
  });
  // ---- 撤销与按 Requester 查询（#1322 验收标准 3）----

  const REVOKE_REASON = "Evidence shows the dispute was legitimate";

  /**
   * disputedCtx 再带 badFaith 裁决：requesterId（默认 r1）处于标记状态——
   * 恰好多一条 flag 事件。base 省略时自己 setup（用例的公共起点）；要在
   * 同一个 ctx 里再标记一次时传入。
   */
  async function flaggedCtx(
    requesterId = "r1",
    base?: Awaited<ReturnType<typeof setup>>,
  ): Promise<Ctx> {
    const ctx = await disputedCtx(requesterId, base);
    const before = (await ctx.store.badFaithFlagEventsFor(requesterId)).length;
    await ctx.disputes.submitMoneyVerdict("operator-1", ctx.assignmentId, {
      kind: "payWorker",
      badFaith: { reason: BAD_FAITH_REASON },
    });
    const events = await ctx.store.badFaithFlagEventsFor(requesterId);
    expect(events).toHaveLength(before + 1);
    expect(events.at(-1)).toMatchObject({
      action: "flag",
      assignmentId: ctx.assignmentId,
    });
    return ctx;
  }

  /** 该 Requester 的事件动作序列（按发生顺序），断言长度与顺序用。 */
  async function flagActionsOf(ctx: Ctx, requesterId: string): Promise<string[]> {
    const events = await ctx.store.badFaithFlagEventsFor(requesterId);
    return events.map((event) => event.action);
  }

  it("撤销成功：恰好多一条 revoke 事件（不针对某一单，操作人 / 理由 / 时刻是本次的），原 flag 事件、裁决留痕和账都不动（#1322 验收标准 3）", async () => {
    const ctx = await flaggedCtx();
    const { disputes, clock, store, repo, assignmentId } = ctx;
    const [flag] = await store.badFaithFlagEventsFor("r1");
    assertDefined(flag);
    clock.advance(60_000);

    await disputes.revokeBadFaithFlag("operator-2", "r1", REVOKE_REASON);

    const events = await store.badFaithFlagEventsFor("r1");
    expect(events).toHaveLength(2);
    // 打标记的记录原样保留（审计记录只追加，不靠改或删旧事件来撤）
    expect(events[0]).toEqual(flag);
    assertDefined(events[1]);
    expect(events[1]).toEqual({
      seq: expect.any(Number),
      requesterId: "r1",
      action: "revoke",
      assignmentId: null,
      operatorId: "operator-2",
      reason: REVOKE_REASON,
      at: clock.now(),
    });
    expect(events[1].seq).toBeGreaterThan(flag.seq);
    // 撤销只动标记：Dispute 记录、裁决留痕与账本都没变（还没财务确认）
    const record = await disputes.get(assignmentId);
    expect(record).toMatchObject({
      verdictKind: "payWorker",
      submittedBy: "operator-1",
      submittedAt: flag.at,
    });
    assertDefined(record);
    expect(record.confirmedBy).toBeUndefined();
    expect(record.confirmedAt).toBeUndefined();
    expect(await repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);
  });

  it("Requester 不在标记状态（从未标记 / 已撤销过）：抛 BadFaithFlagStateError，不写事件（#1322 验收标准 3）", async () => {
    // 从未标记：裁决没带 badFaith
    const never = await disputedCtx();
    await never.disputes.submitMoneyVerdict("operator-1", never.assignmentId, {
      kind: "payWorker",
    });
    await expect(
      never.disputes.revokeBadFaithFlag("operator-2", "r1", REVOKE_REASON),
    ).rejects.toThrow(BadFaithFlagStateError);
    expect(await flagActionsOf(never, "r1")).toEqual([]);

    // 已撤销过：再撤一次
    const done = await flaggedCtx();
    await done.disputes.revokeBadFaithFlag("operator-2", "r1", REVOKE_REASON);
    const before = await done.store.badFaithFlagEventsFor("r1");
    expect(before).toHaveLength(2);
    await expect(
      done.disputes.revokeBadFaithFlag("operator-3", "r1", "Another reason"),
    ).rejects.toThrow(BadFaithFlagStateError);
    expect(await done.store.badFaithFlagEventsFor("r1")).toEqual(before);
    expect(await done.repo.listLedgerEntries()).toHaveLength(LEDGER_AFTER_PUBLISH);
  });

  it.each(INVALID_REASONS)(
    "撤销的理由不合法（$label）：抛 DisputeVerdictError，不碰存储、不写事件；换合法理由可重试（#1322 验收标准 2、3）",
    async ({ reason }) => {
      const ctx = await flaggedCtx();
      const { disputes, store } = ctx;
      const revoke = vi.spyOn(store, "revokeBadFaithFlag");

      await expect(disputes.revokeBadFaithFlag("operator-2", "r1", reason)).rejects.toThrow(
        DisputeVerdictError,
      );
      // 校验先于存储：根本没碰它，标记还在
      expect(revoke).not.toHaveBeenCalled();
      expect(await flagActionsOf(ctx, "r1")).toEqual(["flag"]);

      await disputes.revokeBadFaithFlag("operator-2", "r1", REVOKE_REASON);
      expect(await store.badFaithFlagEventsFor("r1")).toEqual([
        expect.objectContaining({ action: "flag" }),
        expect.objectContaining({ action: "revoke", operatorId: "operator-2", reason: REVOKE_REASON }),
      ]);
    },
  );

  it("撤销只动指定的 Requester：同时被标记的另一个 Requester（Organization 名下的单是 orgId）不受影响，之后仍可撤销（#1322 验收标准 3）", async () => {
    // 同一个 ctx 里两单：r1 的单与 org-1 名下的单各打一次标记
    const ctx = await disputedCtx();
    const org = await disputedCtx("org-1", ctx);
    await ctx.disputes.submitMoneyVerdict("operator-1", ctx.assignmentId, {
      kind: "payWorker",
      badFaith: { reason: BAD_FAITH_REASON },
    });
    await ctx.disputes.submitMoneyVerdict("operator-1", org.assignmentId, {
      kind: "refundRequester",
      badFaith: { reason: BAD_FAITH_REASON },
    });
    expect(await flagActionsOf(ctx, "r1")).toEqual(["flag"]);
    expect(await flagActionsOf(ctx, "org-1")).toEqual(["flag"]);

    await ctx.disputes.revokeBadFaithFlag("operator-2", "r1", REVOKE_REASON);

    expect(await flagActionsOf(ctx, "r1")).toEqual(["flag", "revoke"]);
    expect(await flagActionsOf(ctx, "org-1")).toEqual(["flag"]);
    await ctx.disputes.revokeBadFaithFlag("operator-2", "org-1", REVOKE_REASON);
    expect(await flagActionsOf(ctx, "org-1")).toEqual(["flag", "revoke"]);
    // 两个被标记的对象互不混入
    const orgEvents = await ctx.store.badFaithFlagEventsFor("org-1");
    expect(orgEvents).toHaveLength(2);
    expect(orgEvents.every((event) => event.requesterId === "org-1")).toBe(true);
  });

  it("requesterId 形状不合法（恶意输入用例集、非字符串）：按冲突拒绝，不碰存储、不写事件", async () => {
    const ctx = await flaggedCtx();
    const revoke = vi.spyOn(ctx.store, "revokeBadFaithFlag");
    const badIds: readonly { label: string; value: unknown }[] = [
      ...allMaliciousStrings,
      ...nonStrings,
    ];
    for (const { label, value } of badIds) {
      await expect(
        ctx.disputes.revokeBadFaithFlag("operator-2", value as never, REVOKE_REASON),
        label,
      ).rejects.toThrow(BadFaithFlagStateError);
    }
    expect(revoke).not.toHaveBeenCalled();
    expect(await flagActionsOf(ctx, "r1")).toEqual(["flag"]);
  });

  it("并发两次撤销同一 Requester：恰好一次成功、只多一条 revoke 事件（#1322 验收标准 3）", async () => {
    const ctx = await flaggedCtx();
    const attempts = [
      { operatorId: "operator-2", reason: REVOKE_REASON },
      { operatorId: "operator-3", reason: "Reviewed again with the Worker" },
    ];
    const results = await Promise.allSettled(
      attempts.map((attempt) =>
        ctx.disputes.revokeBadFaithFlag(attempt.operatorId, "r1", attempt.reason),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failure = results.find((r) => r.status === "rejected");
    assertDefined(failure);
    expect(failure.status === "rejected" && failure.reason).toBeInstanceOf(BadFaithFlagStateError);

    const events = await ctx.store.badFaithFlagEventsFor("r1");
    expect(events.map((event) => event.action)).toEqual(["flag", "revoke"]);
    // 多出的那一条 revoke 属于成功的那一次
    const winner = results.findIndex((r) => r.status === "fulfilled");
    expect(events[1]).toMatchObject({
      requesterId: "r1",
      assignmentId: null,
      ...attempts[winner],
      at: ctx.clock.now(),
    });
  });

  it("门面 badFaithFlagEventsFor：按发生顺序返回该 Requester 的全部事件（标记与撤销交错），别的 Requester 与形状不合法的 id 都是空数组（#1322 验收标准 3）", async () => {
    const ctx = await flaggedCtx();
    await ctx.disputes.revokeBadFaithFlag("operator-2", "r1", REVOKE_REASON);
    // 再标记（另一单的裁决）、再撤销：顺序是 flag、revoke、flag、revoke
    const again = await flaggedCtx("r1", ctx);
    await ctx.disputes.revokeBadFaithFlag("operator-3", "r1", REVOKE_REASON);

    const events = await ctx.disputes.badFaithFlagEventsFor("r1");
    expect(events.map((event) => event.action)).toEqual(["flag", "revoke", "flag", "revoke"]);
    expect(events.map((event) => event.assignmentId)).toEqual([
      ctx.assignmentId,
      null,
      again.assignmentId,
      null,
    ]);
    const seqs = events.map((event) => event.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(await ctx.disputes.badFaithFlagEventsFor("r2")).toEqual([]);
    expect(await ctx.disputes.badFaithFlagEventsFor("bad\u0000id")).toEqual([]);
  });

  // ---- 站内通知（#1781）：进入 Dispute 发 disputeOpened，裁决确认后发 disputeResolved ----
  describe("站内通知 disputeOpened / disputeResolved（#1781）", () => {
    const kindEvents = (notifier: FakeNotifier, kind: "disputeOpened" | "disputeResolved") =>
      notifier.items.filter((n) => n.event.kind === kind);

    it("escalate 成功：Requester 一侧与 Worker 各一条 disputeOpened，事件带 jobId、assignmentId", async () => {
      const ctx = await reworkSubmittedCtx();
      const { disputes, notifier, assignment } = ctx;

      const escalated = await disputes.escalate("r1", ctx.assignmentId, "r1");
      expect(escalated.status).toBe("disputed");

      const events = kindEvents(notifier, "disputeOpened");
      expect(events.map((n) => n.userId)).toEqual(["r1", "w1"]);
      expect(events.map((n) => n.event)).toEqual([
        {
          kind: "disputeOpened",
          jobId: assignment.jobId,
          assignmentId: ctx.assignmentId,
        },
        {
          kind: "disputeOpened",
          jobId: assignment.jobId,
          assignmentId: ctx.assignmentId,
        },
      ]);
    });

    it("escalate 被拒不发 disputeOpened：别人的单、没有 Rework 单都一条不发", async () => {
      // 别人的单（r2 不是本单 Requester）：Access 错，不暴露状态
      const access = await reworkSubmittedCtx();
      await expect(
        access.disputes.escalate("r2", access.assignmentId, "r2"),
      ).rejects.toThrow(DisputeAccessError);
      expect(kindEvents(access.notifier, "disputeOpened")).toHaveLength(0);

      // 没下过 Rework：没有可 escalate 的单
      const noRework = await disputedCtx();
      await expect(
        noRework.disputes.escalate("r1", noRework.assignmentId, "r1"),
      ).rejects.toThrow(DisputeStateError);
      expect(kindEvents(noRework.notifier, "disputeOpened")).toHaveLength(0);
    });

    it("confirmVerdict 成功：Requester 一侧与 Worker 各一条 disputeResolved；提交裁决后、确认前一条不发", async () => {
      const ctx = await disputedCtx();
      const { disputes, notifier, clock, assignmentId, assignment } = ctx;

      await disputes.submitMoneyVerdict("operator-1", assignmentId, {
        kind: "payWorker",
      });
      expect(kindEvents(notifier, "disputeResolved")).toHaveLength(0);

      clock.advance(60_000);
      const confirmed = await disputes.confirmVerdict(
        "operator-finance",
        assignmentId,
      );
      expect(confirmed.confirmedBy).toBe("operator-finance");

      const events = kindEvents(notifier, "disputeResolved");
      expect(events.map((n) => n.userId)).toEqual(["r1", "w1"]);
      expect(events.map((n) => n.event)).toEqual([
        {
          kind: "disputeResolved",
          jobId: assignment.jobId,
          assignmentId,
        },
        {
          kind: "disputeResolved",
          jobId: assignment.jobId,
          assignmentId,
        },
      ]);
    });

    it("confirmVerdict 后查 Requester 一侧收件人失败：确认照常成功，Worker 照发，只记一条日志", async () => {
      const ctx = await disputedCtx();
      const { disputes, notifier, repo, clock, assignmentId } = ctx;
      await disputes.submitMoneyVerdict("operator-1", assignmentId, {
        kind: "payWorker",
      });
      clock.advance(60_000);
      vi.spyOn(repo, "getOrganization").mockRejectedValueOnce(
        new TypeError("db down"),
      );
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const confirmed = await disputes.confirmVerdict(
          "operator-finance",
          assignmentId,
        );
        expect(confirmed.confirmedBy).toBe("operator-finance");
        expect(
          kindEvents(notifier, "disputeResolved").map((n) => n.userId),
        ).toEqual(["w1"]);
        expect(error.mock.calls).toEqual([
          [`notification disputeResolved ${assignmentId}: TypeError`],
        ]);
      } finally {
        error.mockRestore();
      }
    });

    it("确认失败不发 disputeResolved：四眼被拒、Rework 裁决不可确认、重复确认都不发", async () => {
      // 四眼原则：同一人确认自己提交的裁决
      const fourEyes = await disputedCtx();
      await fourEyes.disputes.submitMoneyVerdict("operator-1", fourEyes.assignmentId, {
        kind: "payWorker",
      });
      await expect(
        fourEyes.disputes.confirmVerdict("operator-1", fourEyes.assignmentId),
      ).rejects.toThrow(DisputeSelfConfirmationError);
      expect(kindEvents(fourEyes.notifier, "disputeResolved")).toHaveLength(0);

      // Rework 裁决不走确认
      const rework = await disputedCtx();
      await rework.store.submitVerdict(rework.assignmentId, {
        verdictKind: "rework",
        submittedBy: "operator-1",
        submittedAt: rework.clock.now(),
      });
      await expect(
        rework.disputes.confirmVerdict("operator-1", rework.assignmentId),
      ).rejects.toThrow(DisputeStateError);
      expect(kindEvents(rework.notifier, "disputeResolved")).toHaveLength(0);

      // 重复确认：第一次成功发两条，第二次被拒不再追加
      const twice = await disputedCtx();
      await twice.disputes.submitMoneyVerdict("operator-1", twice.assignmentId, {
        kind: "payWorker",
      });
      await twice.disputes.confirmVerdict("operator-finance", twice.assignmentId);
      expect(kindEvents(twice.notifier, "disputeResolved")).toHaveLength(2);
      await expect(
        twice.disputes.confirmVerdict("operator-finance", twice.assignmentId),
      ).rejects.toThrow(DisputeStateError);
      expect(kindEvents(twice.notifier, "disputeResolved")).toHaveLength(2);
    });

    it("不注入 notifier 照常成功：提交并确认裁决不发通知、命令不报错", async () => {
      const base = await setup();
      const ctx = await rejectedCtx("r1", base);
      base.clock.advance(60_000);
      await base.marketplace.raiseDispute("w1", ctx.assignmentId);

      // 与 setup 里那个分开：不带 notifier 的门面（可选依赖缺省）
      const disputes = createDisputes({
        clock: base.clock,
        repo: base.repo,
        store: base.store,
        photos: base.photos,
      });
      await disputes.submitMoneyVerdict("operator-1", ctx.assignmentId, {
        kind: "payWorker",
      });
      const confirmed = await disputes.confirmVerdict(
        "operator-finance",
        ctx.assignmentId,
      );
      expect(confirmed.confirmedBy).toBe("operator-finance");
      expect((await base.repo.getAssignment(ctx.assignmentId))?.status).toBe(
        "disputed",
      );
    });
  });
});
