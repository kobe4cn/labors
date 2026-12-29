// short-id 的单元测试（#3306）：长 id 缩成前 8 位加「…」，短 id（种子
// 账号 operator-1 这类）原样；labelOrShortId 在名字回落成 id 本身时
// （loadUserNames / orgNames 的口径）改显缩短 id，有名字时显示名字。
// 纯函数，不碰仓库与 i18n。
import { describe, expect, it } from "vitest";

import { labelOrShortId, shortId } from "./short-id";

describe("shortId：长 id 缩短、短 id 原样", () => {
  it("UUID（36 位）：前 8 位加「…」", () => {
    expect(shortId("0f1e2d3c-4b5a-4987-8c9d-0e1f2a3b4c5d")).toBe("0f1e2d3c…");
  });

  it("12 位原样、13 位缩短（阈值是「长度 > 12」）", () => {
    expect(shortId("abcdefghijkl")).toBe("abcdefghijkl");
    expect(shortId("abcdefghijklm")).toBe("abcdefgh…");
  });

  it("种子账号 operator-1 这类短 id 原样", () => {
    expect(shortId("operator-1")).toBe("operator-1");
  });

  it("空串原样", () => {
    expect(shortId("")).toBe("");
  });
});

describe("labelOrShortId：名字优先，回落成 id 时显缩短 id", () => {
  it("label 不等于 id（有名字）：原样返回 label，不改写名字", () => {
    expect(labelOrShortId("Alice", "0f1e2d3c-4b5a-4987-8c9d-0e1f2a3b4c5d")).toBe(
      "Alice",
    );
    expect(labelOrShortId("Auckland Builders", "org-1")).toBe(
      "Auckland Builders",
    );
  });

  it("label 等于 id（没名字回落成本身）：长 id 显缩短 id", () => {
    expect(labelOrShortId("0f1e2d3c-4b5a-4987-8c9d-0e1f2a3b4c5d", "0f1e2d3c-4b5a-4987-8c9d-0e1f2a3b4c5d")).toBe(
      "0f1e2d3c…",
    );
  });

  it("label 等于 id 且是短 id：原样（种子账号不变）", () => {
    expect(labelOrShortId("operator-1", "operator-1")).toBe("operator-1");
  });
});
