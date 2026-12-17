// 自动抢单分配顺序纯函数的单元测试（#1950，ADR 0014）：逐级比较
// Favorite → Tier → Reliability → 距离，全相同时用注入的 random
// 打乱。随机源每候选只取一次（先发 tiebreak 键再排序），保证结果确定。

import { describe, expect, it } from "vitest";

import type { AutoGrabCandidate } from "./auto-grab-order";
import { orderAutoGrabCandidates } from "./auto-grab-order";

function candidate(partial: Partial<AutoGrabCandidate> = {}): AutoGrabCandidate {
  return {
    workerId: "w1",
    isFavorite: false,
    tier: "senior",
    reliability: 0.8,
    distanceKm: 5,
    ...partial,
  };
}

/** 按调用次序吐出固定序列的随机源，超出序列时抛错。 */
function randomOf(...values: number[]): () => number {
  let next = 0;
  return () => {
    if (next >= values.length) throw new Error("随机序列已用尽");
    return values[next++];
  };
}

describe("orderAutoGrabCandidates（逐级比较，前一级不同时后一级被忽略）", () => {
  it("Favorite 在前：Favorite 但 Tier 最低，仍排在非 Favorite 的 certified 之前", () => {
    const ordered = orderAutoGrabCandidates(
      [
        candidate({ workerId: "certified", tier: "certified" }),
        candidate({ workerId: "favorite", isFavorite: true, tier: "newcomer" }),
      ],
      randomOf(0.5, 0.5),
    );
    expect(ordered.map((c) => c.workerId)).toEqual(["favorite", "certified"]);
  });

  it("Tier 高的在前：同为非 Favorite、Reliability 和距离相同，certified 排在 newcomer 之前", () => {
    const ordered = orderAutoGrabCandidates(
      [
        candidate({ workerId: "newcomer", tier: "newcomer" }),
        candidate({ workerId: "certified", tier: "certified" }),
      ],
      randomOf(0.5, 0.5),
    );
    expect(ordered.map((c) => c.workerId)).toEqual(["certified", "newcomer"]);
  });

  it("Reliability 高的在前：Favorite、Tier 相同，分数高的排前", () => {
    const ordered = orderAutoGrabCandidates(
      [
        candidate({ workerId: "low", reliability: 0.3 }),
        candidate({ workerId: "high", reliability: 0.9 }),
      ],
      randomOf(0.5, 0.5),
    );
    expect(ordered.map((c) => c.workerId)).toEqual(["high", "low"]);
  });

  it("距离近的在前：前面各级相同，近的排前", () => {
    const ordered = orderAutoGrabCandidates(
      [
        candidate({ workerId: "far", distanceKm: 12 }),
        candidate({ workerId: "near", distanceKm: 3 }),
      ],
      randomOf(0.5, 0.5),
    );
    expect(ordered.map((c) => c.workerId)).toEqual(["near", "far"]);
  });

  it("距离 undefined 排在所有有距离的人后面，有距离的人之间仍按近的在前", () => {
    const ordered = orderAutoGrabCandidates(
      [
        candidate({ workerId: "unknown", distanceKm: undefined }),
        candidate({ workerId: "far", distanceKm: 12 }),
        candidate({ workerId: "near", distanceKm: 3 }),
      ],
      randomOf(0.5, 0.5, 0.5),
    );
    expect(ordered.map((c) => c.workerId)).toEqual(["near", "far", "unknown"]);
  });
});

describe("orderAutoGrabCandidates（全相同时用注入的 random 打乱）", () => {
  const identical = () => [
    candidate({ workerId: "a" }),
    candidate({ workerId: "b" }),
    candidate({ workerId: "c" }),
  ];

  it("同一随机序列得到同一顺序（确定性）", () => {
    const first = orderAutoGrabCandidates(identical(), randomOf(0.9, 0.1, 0.5));
    const second = orderAutoGrabCandidates(identical(), randomOf(0.9, 0.1, 0.5));
    expect(first.map((c) => c.workerId)).toEqual(["b", "c", "a"]);
    expect(second.map((c) => c.workerId)).toEqual(["b", "c", "a"]);
  });

  it("两个不同的随机序列得到两个不同的确定顺序", () => {
    const first = orderAutoGrabCandidates(identical(), randomOf(0.9, 0.1, 0.5));
    const second = orderAutoGrabCandidates(identical(), randomOf(0.2, 0.6, 0.4));
    expect(first.map((c) => c.workerId)).toEqual(["b", "c", "a"]);
    expect(second.map((c) => c.workerId)).toEqual(["a", "c", "b"]);
    expect(first.map((c) => c.workerId)).not.toEqual(second.map((c) => c.workerId));
  });

  it("每个候选只取一次随机数（先发 tiebreak 键再排序，不在比较器里反复取）", () => {
    let calls = 0;
    const people = identical();
    orderAutoGrabCandidates(people, () => {
      calls += 1;
      return 0.5;
    });
    expect(calls).toBe(people.length);
  });
});

describe("orderAutoGrabCandidates（不改入参、不丢候选）", () => {
  it("返回新数组，入参保持原顺序", () => {
    const people = [
      candidate({ workerId: "far", distanceKm: 12 }),
      candidate({ workerId: "near", distanceKm: 3 }),
    ];
    const before = people.map((c) => c.workerId);
    const ordered = orderAutoGrabCandidates(people, randomOf(0.5, 0.5));
    expect(ordered).not.toBe(people);
    expect(ordered.map((c) => c.workerId)).toEqual(["near", "far"]);
    expect(people.map((c) => c.workerId)).toEqual(before);
  });

  it("空数组返回空数组", () => {
    expect(orderAutoGrabCandidates([], randomOf())).toEqual([]);
  });
});
