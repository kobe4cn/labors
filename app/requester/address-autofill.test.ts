// applyResolvedAddress / parseSuggestions（#830 验收标准 1）：#829 资源路由
// （/requester/address-lookup）的响应 → 发布页表单状态。响应虽来自同源
// fetcher，仍按不可信输入防御（组件层同类先例：actionData 防御，#226）——
// 结构或字段不对时一律「不动字段、不提示」，页面退回手动输入，不抛错。
import { describe, expect, it } from "vitest";

import { applyResolvedAddress, parseSuggestions } from "./address-autofill";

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

  it("ok 但 address 结构不对：不改字段也不提示", () => {
    expect(applyResolvedAddress({ status: "ok" })).toEqual({});
    expect(applyResolvedAddress({ status: "ok", address: null })).toEqual({});
    expect(applyResolvedAddress({ status: "ok", address: "1 Main St" })).toEqual({});
    expect(
      applyResolvedAddress({
        status: "ok",
        address: {
          street: "1 Main St",
          suburb: "Ponsonby",
          city: "Auckland",
          // postcode 得是字符串（"1011"），数字不认
          postcode: 1011,
        },
      }),
    ).toEqual({});
    expect(applyResolvedAddress({ status: "ok", address: {} })).toEqual({});
  });

  it("ok 但字段是空串或全空白：整组拒收——填进去会清掉用户已输入的内容", () => {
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
    ).toEqual({});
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
    ).toEqual({});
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
