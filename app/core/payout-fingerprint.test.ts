import { describe, expect, it } from "vitest";

import { payoutPreviewFingerprint } from "./payout-fingerprint";

describe("payoutPreviewFingerprint", () => {
  const line = (workerId: string, amount: number, entryIds: string[]) => ({
    workerId,
    amount,
    entryIds,
  });

  it("Worker 顺序与 entryIds 顺序无关：打乱后指纹不变", () => {
    const a = payoutPreviewFingerprint([
      line("w1", 10_000, ["e1", "e2"]),
      line("w2", 5_000, ["e3"]),
    ]);

    expect(
      payoutPreviewFingerprint([
        line("w2", 5_000, ["e3"]),
        line("w1", 10_000, ["e2", "e1"]),
      ]),
    ).toBe(a);
  });

  it("是 64 位小写 hex", () => {
    expect(payoutPreviewFingerprint([])).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    [
      "金额变化",
      [line("w1", 10_000, ["e1"]), line("w2", 5_000, ["e2"])],
      [line("w1", 10_000, ["e1"]), line("w2", 5_001, ["e2"])],
    ],
    [
      "entryId 变化（同一 Worker 换了一条入账）",
      [line("w1", 10_000, ["e1", "e2"])],
      [line("w1", 10_000, ["e1", "e3"])],
    ],
    [
      "entryId 多一条（金额互相抵消、合计不变也查得出）",
      [line("w1", 10_000, ["e1"])],
      [line("w1", 10_000, ["e1", "e2"])],
    ],
    [
      "多一个 Worker",
      [line("w1", 10_000, ["e1"])],
      [line("w1", 10_000, ["e1"]), line("w2", 3_000, ["e2"])],
    ],
    [
      "少一个 Worker",
      [line("w1", 10_000, ["e1"]), line("w2", 3_000, ["e2"])],
      [line("w1", 10_000, ["e1"])],
    ],
  ])("%s会改变指纹", (_label, before, after) => {
    expect(payoutPreviewFingerprint(after)).not.toBe(
      payoutPreviewFingerprint(before),
    );
  });

  it("空数组与只有一行是不同指纹", () => {
    expect(payoutPreviewFingerprint([])).not.toBe(
      payoutPreviewFingerprint([line("w1", 1, ["e1"])]),
    );
  });
});
