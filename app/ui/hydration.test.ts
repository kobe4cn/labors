// 水合标记与水合前控件值读回（#3507）：markHydrated 写入标记；
// preHydrationValue 只在「首次水合 + 本页表单 + 控件有值」时返回 DOM 值，
// 其余情况（服务端、客户端导航后、控件找不到 / 值为空、没有表单）都回落
// fallback——漏掉任何一个 guard，受控控件的初值就会吃进不该吃的 DOM。
// 测试环境（node）没有 document，按需塞最小 stub，afterEach 恢复。
import { afterEach, describe, expect, it } from "vitest";

import { markHydrated, preHydrationValue } from "./hydration";

/** 最小 fake 根元素：markHydrated 只碰 dataset。 */
function fakeRoot(): { dataset: Record<string, string | undefined> } {
  return { dataset: {} };
}

/** 最小 fake 表单：querySelector 按 name 返回预置的控件（或 null）。 */
function fakeForm(
  control: { value: string } | null,
): { querySelector: () => { value: string } | null } {
  return { querySelector: () => control };
}

const originalDocument = (globalThis as { document?: unknown }).document;

afterEach(() => {
  // 恢复环境原本的 document（node 下是 undefined），别泄漏给其他用例。
  if (originalDocument === undefined) {
    delete (globalThis as { document?: unknown }).document;
  } else {
    (globalThis as { document?: unknown }).document = originalDocument;
  }
});

describe("markHydrated", () => {
  it("给根元素的 dataset 写入 hydrated=true", () => {
    const root = fakeRoot();

    markHydrated(root as unknown as HTMLElement);

    expect(root.dataset.hydrated).toBe("true");
  });
});

describe("preHydrationValue", () => {
  it("服务端（没有 document）返回 fallback，不碰表单", () => {
    // 此时没有 stub document，模拟 SSR。
    const form = fakeForm({ value: "120" });

    expect(preHydrationValue(form as unknown as ParentNode, "price", "")).toBe(
      "",
    );
  });

  it("html 已带水合标记（客户端导航进来的新页面）返回 fallback，不去旧 DOM 翻控件", () => {
    (globalThis as { document?: unknown }).document = {
      documentElement: { dataset: { hydrated: "true" } },
    };
    const form = fakeForm({ value: "120" });

    expect(
      preHydrationValue(form as unknown as ParentNode, "price", ""),
    ).toBe("");
  });

  it("表单不在 DOM（form=null）返回 fallback", () => {
    (globalThis as { document?: unknown }).document = {
      documentElement: { dataset: {} },
    };

    expect(preHydrationValue(null, "price", "")).toBe("");
  });

  it("首次水合、表单里找不到控件返回 fallback", () => {
    (globalThis as { document?: unknown }).document = {
      documentElement: { dataset: {} },
    };
    const form = fakeForm(null);

    expect(
      preHydrationValue(form as unknown as ParentNode, "categoryId", ""),
    ).toBe("");
  });

  it("控件值为空（用户没操作过）返回 fallback", () => {
    (globalThis as { document?: unknown }).document = {
      documentElement: { dataset: {} },
    };
    const form = fakeForm({ value: "" });

    expect(preHydrationValue(form as unknown as ParentNode, "price", "")).toBe(
      "",
    );
  });

  it("首次水合且控件有值时返回 DOM 里的值", () => {
    (globalThis as { document?: unknown }).document = {
      documentElement: { dataset: {} },
    };
    const form = fakeForm({ value: "120" });

    expect(
      preHydrationValue(form as unknown as ParentNode, "price", ""),
    ).toBe("120");
  });
});
