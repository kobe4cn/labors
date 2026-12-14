// applyResolvedAddress / parseSuggestions（#830 验收标准 1）：#829 资源路由
// （/requester/address-lookup）的响应 → 发布页表单状态。响应虽来自同源
// fetcher，仍按不可信输入防御（组件层同类先例：actionData 防御，#226）——
// 结构或字段不对时一律「不动字段、不提示」，页面退回手动输入，不抛错。
import { describe, expect, it } from "vitest";

import {
  applyResolvedAddress,
  mergeResolved,
  nextActiveIndex,
  parseSuggestions,
  shouldShowSuggestions,
  shouldSkipNextSuggest,
} from "./address-autofill";

describe("applyResolvedAddress", () => {
  it("ok：返回四个字段的新值（suburb / city 已是 #829 映射后的 LINZ 规范名）", () => {
    const result = applyResolvedAddress({
      status: "ok",
      address: {
        street: "1 Main St",
        suburb: "Ponsonby",
        city: "Auckland",
        postcode: "1011",
      },
    });

    expect(result).toEqual({
      fields: {
        addressStreet: "1 Main St",
        addressSuburb: "Ponsonby",
        addressCity: "Auckland",
        addressPostcode: "1011",
      },
    });
  });

  it("unmatched：回填上游给的街道和邮编（不带 suburb / city），带提示 key（#969 部分 2，原 #955）", () => {
    expect(
      applyResolvedAddress({
        status: "unmatched",
        street: "1 Unmapped St",
        postcode: "1062",
      }),
    ).toEqual({
      fields: { addressStreet: "1 Unmapped St", addressPostcode: "1062" },
      hintKey: "requester.postJob.address.unmatched",
    });
    // 只带一个（上游只给得出一个）时只回填带的那个。
    expect(
      applyResolvedAddress({ status: "unmatched", postcode: "1062" }),
    ).toEqual({
      fields: { addressPostcode: "1062" },
      hintKey: "requester.postJob.address.unmatched",
    });
    // 裸 unmatched（id 无效、没有上游数据）：没有字段可回填，仍提示。
    expect(applyResolvedAddress({ status: "unmatched" })).toEqual({
      fields: {},
      hintKey: "requester.postJob.address.unmatched",
    });
    // 防御：响应里带了 suburb / city（路由不会发）也不进 fields——
    // 查不到的 suburb 填进表单会发布出 Service Area 外的 Job（ADR 0009）。
    expect(
      applyResolvedAddress({
        status: "unmatched",
        street: "1 Unmapped St",
        suburb: "Nowhere",
        city: "Auckland",
        postcode: "1062",
      }),
    ).toEqual({
      fields: { addressStreet: "1 Unmapped St", addressPostcode: "1062" },
      hintKey: "requester.postJob.address.unmatched",
    });
  });

  it("unmatched 但 street / postcode 空串、全空白或非字符串：不返回对应字段（不清用户已填的值），仍带提示 key", () => {
    expect(
      applyResolvedAddress({ status: "unmatched", street: "", postcode: "  " }),
    ).toEqual({
      fields: {},
      hintKey: "requester.postJob.address.unmatched",
    });
    expect(
      applyResolvedAddress({
        status: "unmatched",
        street: 42,
        postcode: null,
      }),
    ).toEqual({
      fields: {},
      hintKey: "requester.postJob.address.unmatched",
    });
  });

  it("unavailable：不改字段也不提示", () => {
    expect(applyResolvedAddress({ status: "unavailable" })).toEqual({});
  });

  it("invalid（400，页面自己不会发出）：同 unavailable 处理", () => {
    expect(applyResolvedAddress({ status: "invalid" })).toEqual({});
  });

  it.each([
    { label: "undefined", value: undefined },
    { label: "null", value: null },
    { label: "字符串", value: "ok" },
    { label: "数字", value: 0 },
    { label: "数组", value: [{ status: "ok" }] },
  ])("非对象入参（$label）：不改字段也不提示", ({ value }) => {
    expect(applyResolvedAddress(value)).toEqual({});
  });

  it("ok 但 address 不是对象：不改字段也不提示", () => {
    expect(applyResolvedAddress({ status: "ok" })).toEqual({});
    expect(applyResolvedAddress({ status: "ok", address: null })).toEqual({});
    expect(applyResolvedAddress({ status: "ok", address: "1 Main St" })).toEqual({});
  });

  it("ok 但字段是空串、全空白或非字符串：整组拒收（不清用户已填的值）但挂 incomplete 提示（#1156，原 #1072 / #969 拆 4/5）", () => {
    expect(
      applyResolvedAddress({
        status: "ok",
        address: {
          street: "  ",
          suburb: "Ponsonby",
          city: "Auckland",
          postcode: "1011",
        },
      }),
    ).toEqual({ hintKey: "requester.postJob.address.incomplete" });
    expect(
      applyResolvedAddress({
        status: "ok",
        address: {
          street: "1 Main St",
          suburb: "",
          city: "Auckland",
          postcode: "1011",
        },
      }),
    ).toEqual({ hintKey: "requester.postJob.address.incomplete" });
    // postcode 得是字符串（"1011"），数字不认——同样只提示不回填。
    expect(
      applyResolvedAddress({
        status: "ok",
        address: {
          street: "1 Main St",
          suburb: "Ponsonby",
          city: "Auckland",
          postcode: 1011,
        },
      }),
    ).toEqual({ hintKey: "requester.postJob.address.incomplete" });
    // 上游一个字段都没给（如 postcode 为空导致整组缺字段）：不再静默。
    expect(applyResolvedAddress({ status: "ok", address: {} })).toEqual({
      hintKey: "requester.postJob.address.incomplete",
    });
  });
});

// #1071 部分 2（原 #1072，#969 拆 4/5）：点击候选后、resolve 返回前用户
// 可能已经手动改过地址框——回填不能覆盖手改的字段，也不该对着已被改走
// 的表单挂 unmatched 提示。比对「点击时的快照」与「返回时的当前值」的
// 规则落在纯函数里（无 jsdom，交互时序测不了），页面只做胶水。
describe("mergeResolved", () => {
  const snapshot = {
    addressStreet: "1 Main St",
    addressSuburb: "",
    addressCity: "",
    addressPostcode: "",
  };

  it("快照与当前一致：原样采用 applied 的字段和提示键", () => {
    expect(
      mergeResolved(snapshot, snapshot, {
        fields: {
          addressStreet: "1 Main St, Ponsonby",
          addressSuburb: "Ponsonby",
          addressCity: "Auckland",
          addressPostcode: "1011",
        },
      }),
    ).toEqual({
      fields: {
        addressStreet: "1 Main St, Ponsonby",
        addressSuburb: "Ponsonby",
        addressCity: "Auckland",
        addressPostcode: "1011",
      },
      hintKey: undefined,
    });
    // unmatched 带提示：透传 unmatched 键。
    expect(
      mergeResolved(snapshot, snapshot, {
        fields: { addressPostcode: "1062" },
        hintKey: "requester.postJob.address.unmatched",
      }),
    ).toEqual({
      fields: { addressPostcode: "1062" },
      hintKey: "requester.postJob.address.unmatched",
    });
    // ok 但缺字段带 incomplete 提示：同样透传（#1156）。
    expect(
      mergeResolved(snapshot, snapshot, {
        hintKey: "requester.postJob.address.incomplete",
      }),
    ).toEqual({
      fields: {},
      hintKey: "requester.postJob.address.incomplete",
    });
    // applied 没有字段也没有提示（unavailable）：照旧什么都不做。
    expect(mergeResolved(snapshot, snapshot, {})).toEqual({
      fields: {},
      hintKey: undefined,
    });
  });

  it.each(["addressStreet", "addressSuburb", "addressCity", "addressPostcode"] as const)(
    "改过 %s：不回填任何字段、不显示提示（整组放弃）",
    (field) => {
      const current = { ...snapshot, [field]: "手改过的值" };
      expect(
        mergeResolved(snapshot, current, {
          fields: {
            addressStreet: "1 Main St, Ponsonby",
            addressSuburb: "Ponsonby",
            addressCity: "Auckland",
            addressPostcode: "1011",
          },
        }),
      ).toEqual({ fields: {}, hintKey: undefined });
    },
  );

  it("unmatched 且有字段改过：不显示提示", () => {
    const current = { ...snapshot, addressSuburb: "Ponsonby" };
    expect(
      mergeResolved(snapshot, current, {
        fields: { addressPostcode: "1062" },
        hintKey: "requester.postJob.address.unmatched",
      }),
    ).toEqual({ fields: {}, hintKey: undefined });
  });

  it("ok 缺字段（incomplete）且有字段改过：不显示提示", () => {
    const current = { ...snapshot, addressPostcode: "手改过的邮编" };
    expect(
      mergeResolved(snapshot, current, {
        hintKey: "requester.postJob.address.incomplete",
      }),
    ).toEqual({ fields: {}, hintKey: undefined });
  });
});

describe("parseSuggestions", () => {
  it("ok：返回 id / label 都是字符串的候选", () => {
    expect(
      parseSuggestions({
        status: "ok",
        suggestions: [
          { id: "2-.F.1W.p.0Bnrq", label: "1 Main St, Ponsonby, Auckland 1011" },
          { id: "2-.F.1W.p.0Bnrr", label: "11 Main St, Ponsonby, Auckland 1011" },
        ],
      }),
    ).toEqual([
      { id: "2-.F.1W.p.0Bnrq", label: "1 Main St, Ponsonby, Auckland 1011" },
      { id: "2-.F.1W.p.0Bnrr", label: "11 Main St, Ponsonby, Auckland 1011" },
    ]);
  });

  it("ok 但有条目结构不对：坏条目整条丢弃，不进候选列表", () => {
    expect(
      parseSuggestions({
        status: "ok",
        suggestions: [
          { id: "ok-1", label: "1 Main St, Ponsonby, Auckland 1011" },
          { id: 42, label: "x" },
          { id: "bad-1" },
          null,
          "not-a-suggestion",
        ],
      }),
    ).toEqual([{ id: "ok-1", label: "1 Main St, Ponsonby, Auckland 1011" }]);
  });

  it.each([
    { label: "unavailable", value: { status: "unavailable" } },
    { label: "非对象", value: "ok" },
    { label: "ok 但 suggestions 不是数组", value: { status: "ok", suggestions: "x" } },
    { label: "ok 但没有 suggestions", value: { status: "ok" } },
  ])("$label：返回空数组（下拉隐藏、不报错）", ({ value }) => {
    expect(parseSuggestions(value)).toEqual([]);
  });
});

// #1071 部分 1（原 #1071，#969 拆 3/5）：suggest 是防抖 + 在途的，响应回来
// 时街道可能已经删短、或用户已选中候选——下拉显隐不能只看「有没有候选」，
// 还要「当前街道仍等于发起那次查询的 query」。#1098 拆 1（#1155）：新一轮
// suggest 在途时下拉收起，不再展开显示上一轮的旧候选。规则落在纯函数里
// （无 jsdom，时序测不了），页面只做胶水。
describe("shouldShowSuggestions", () => {
  it("当前街道 trim 后 ≥3 且等于发起 query：显示", () => {
    expect(shouldShowSuggestions("1 Main St", "1 Main St", false)).toBe(true);
  });

  it("前后有空白：按 trim 后比较（发起的 query 本来就是 trim 后的）", () => {
    expect(shouldShowSuggestions("  1 Main St  ", "1 Main St", false)).toBe(
      true,
    );
  });

  it("删到 3 个字符以下：不显示（晚到的 suggest 不把下拉弹出来）", () => {
    expect(shouldShowSuggestions("1 M", "1 Main St", false)).toBe(false);
    expect(shouldShowSuggestions("   ", "1 Main St", false)).toBe(false);
    expect(shouldShowSuggestions("", "1 Main St", false)).toBe(false);
  });

  it("≥3 但已不等于发起 query（用户继续输入）：不显示", () => {
    expect(shouldShowSuggestions("1 Main Street", "1 Main St", false)).toBe(
      false,
    );
  });

  it("query 为 undefined（选中候选、Esc、失焦后让 ref 失效）：不显示——在途的 suggest 晚到也不弹", () => {
    expect(shouldShowSuggestions("1 Main St", undefined, false)).toBe(false);
  });

  it("suggest 在途：不显示——即使街道仍等于发起的 query，也不显示上一轮的旧候选", () => {
    expect(shouldShowSuggestions("1 Main St", "1 Main St", true)).toBe(false);
  });

  it("suggest 在途且街道已不等于发起 query：不显示", () => {
    expect(shouldShowSuggestions("1 Main Street", "1 Main St", true)).toBe(
      false,
    );
  });
});

// #1071 部分 1：resolve 回填街道只有「值真的变了」才需要跳过下一次
// suggest——值相同时 React 不会重跑 effect，ref 却停在 true，会把用户
// 下一次输入的 suggest 吞掉。
describe("shouldSkipNextSuggest", () => {
  it("回填值与当前值不同：跳过下一次 suggest", () => {
    expect(shouldSkipNextSuggest("1 Main", "1 Main St, Ponsonby")).toBe(true);
  });

  it("回填值与当前值相同：不跳过（否则 ref 卡在 true 吞掉下一次输入）", () => {
    expect(shouldSkipNextSuggest("1 Main St", "1 Main St")).toBe(false);
  });
});

// #1071 部分 3（原 #1073，#969 拆 5/5）：combobox 的方向键规则。-1 表示
// 无高亮；count=0（无候选）恒为 -1。循环移动（WAI-ARIA combobox 惯例）。
// 键盘时序测不了（无 jsdom），规则落在纯函数里，页面只做胶水。
describe("nextActiveIndex", () => {
  it("ArrowDown：无高亮时落到第一项，之后逐项下移", () => {
    expect(nextActiveIndex("ArrowDown", -1, 3)).toBe(0);
    expect(nextActiveIndex("ArrowDown", 0, 3)).toBe(1);
    expect(nextActiveIndex("ArrowDown", 1, 3)).toBe(2);
  });

  it("ArrowUp：无高亮时落到最后一项，之后逐项上移", () => {
    expect(nextActiveIndex("ArrowUp", -1, 3)).toBe(2);
    expect(nextActiveIndex("ArrowUp", 2, 3)).toBe(1);
    expect(nextActiveIndex("ArrowUp", 1, 3)).toBe(0);
  });

  it("边界循环：最后一项再 ArrowDown 回到第一项，第一项再 ArrowUp 到最后一项", () => {
    expect(nextActiveIndex("ArrowDown", 2, 3)).toBe(0);
    expect(nextActiveIndex("ArrowUp", 0, 3)).toBe(2);
  });

  it("count=0（无候选）：恒为 -1", () => {
    expect(nextActiveIndex("ArrowDown", -1, 0)).toBe(-1);
    expect(nextActiveIndex("ArrowUp", 0, 0)).toBe(-1);
  });

  it("其他键：高亮不变（Enter / Esc 由页面自己处理）", () => {
    expect(nextActiveIndex("Enter", 1, 3)).toBe(1);
    expect(nextActiveIndex("Escape", 1, 3)).toBe(1);
    expect(nextActiveIndex("a", -1, 3)).toBe(-1);
  });
});
