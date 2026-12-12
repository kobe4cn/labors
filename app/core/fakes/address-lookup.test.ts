// FakeAddressLookup 的行为契约（#828）：候选按子串过滤、详情查表、
// 查不到的 id 返回 { ok: false }、切成「不可用」后两个方法都返回
// { ok: false }；记录调用参数供路由测试断言。
import { describe, expect, it } from "vitest";

import { FakeAddressLookup } from "./address-lookup";

const SUGGESTIONS = [
  { id: "pxid-1", label: "1 Bayswater Lane, Bayswater, Auckland 0620" },
  { id: "pxid-2", label: "3 Mount Eden Road, Mount Eden, Auckland 1024" },
];

const DETAILS = {
  "pxid-1": {
    street: "1 Bayswater Lane",
    suburb: "Bayswater",
    city: "Auckland",
    postcode: "0620",
  },
};

describe("FakeAddressLookup", () => {
  it("suggest 返回 label 包含输入（大小写不敏感）的候选，并记录 query", async () => {
    const lookup = new FakeAddressLookup(SUGGESTIONS, DETAILS);

    const result = await lookup.suggest("mount eden");

    expect(result).toEqual({
      ok: true,
      suggestions: [SUGGESTIONS[1]],
    });
    expect(lookup.suggestQueries).toEqual(["mount eden"]);
  });

  it("details 按表返回地址，并记录 id", async () => {
    const lookup = new FakeAddressLookup(SUGGESTIONS, DETAILS);

    const result = await lookup.details("pxid-1");

    expect(result).toEqual({ ok: true, address: DETAILS["pxid-1"] });
    expect(lookup.detailsIds).toEqual(["pxid-1"]);
  });

  it("表里没有的 id：{ ok: false }，不抛错", async () => {
    const lookup = new FakeAddressLookup(SUGGESTIONS, DETAILS);

    await expect(lookup.details("pxid-unknown")).resolves.toEqual({ ok: false });
  });

  it("切成「不可用」后两个方法都返回 { ok: false }", async () => {
    const lookup = new FakeAddressLookup(SUGGESTIONS, DETAILS);
    lookup.setUnavailable();

    await expect(lookup.suggest("mount eden")).resolves.toEqual({ ok: false });
    await expect(lookup.details("pxid-1")).resolves.toEqual({ ok: false });
  });
});
