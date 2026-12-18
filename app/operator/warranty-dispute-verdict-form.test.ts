// 质保期 Dispute 证据页裁决表单纯函数的单测（#2107，#1338 拆 2/4）：
// 种类白名单只认 "refund" / "reject" 恰好这两个串（不 trim、不改大小写）；
// 金额字段只做「是字符串」检查、原样透传——金额格式与上限由 core 的
// parseGuaranteeAmount 挡（恶意输入的最终行为在
// app/test/malicious-inputs.test.ts 的 parseGuaranteeAmount 用例与本页
// 路由测试里），这里不做第二套解析。错误映射按 error.name：路由测试
// resetModules 后 class 不是同一个，instanceof 判断会在那边失配（写法
// 同 operator.warranty-claims.$claimId 的 commandErrorOf），所以这里
// 用「裸 Error + 同名 name」锁住 name 契约，再用真实错误类各验一次。
import { describe, expect, it } from "vitest";

import { DisputeVerdictError } from "../core/dispute";
import {
  GuaranteeAmountError,
  WarrantyClaimAccessError,
  WarrantyDisputeVerdictStateError,
} from "../core/warranty-claim";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
} from "../test/malicious-inputs";
import {
  parseWarrantyVerdictKind,
  readAmountField,
  warrantyVerdictErrorOf,
} from "./warranty-dispute-verdict-form";

describe("parseWarrantyVerdictKind", () => {
  it("恰好是 refund / reject：原样返回", () => {
    expect(parseWarrantyVerdictKind("refund")).toBe("refund");
    expect(parseWarrantyVerdictKind("reject")).toBe("reject");
  });

  it("不 trim、不改大小写：带空白与大小的变体一律 undefined", () => {
    for (const value of [
      "Refund",
      "REFUND",
      "refund ",
      " refund",
      "Reject\n",
      "\treject",
    ]) {
      expect(parseWarrantyVerdictKind(value)).toBeUndefined();
    }
  });

  it.each(controlChars)("$label：一律 undefined", ({ value }) => {
    expect(parseWarrantyVerdictKind(value)).toBeUndefined();
  });

  it.each(nonAsciiLookalikes)("$label：一律 undefined", ({ value }) => {
    expect(parseWarrantyVerdictKind(value)).toBeUndefined();
  });

  it.each(emptyAndLong)("$label：一律 undefined", ({ value }) => {
    expect(parseWarrantyVerdictKind(value)).toBeUndefined();
  });

  it.each(nonStrings)("$label：一律 undefined，不抛错", ({ value }) => {
    expect(parseWarrantyVerdictKind(value)).toBeUndefined();
  });
});

describe("readAmountField", () => {
  // 只做「是字符串」检查：字符串（含格式非法的）原样透传，交给 core 判
  // 格式与上限；「透传的字符串真的会被 core 拒」由路由测试断言 400。
  it.each(controlChars)("$label：字符串原样透传", ({ value }) => {
    expect(readAmountField(value)).toBe(value);
  });

  it.each(nonAsciiLookalikes)("$label：字符串原样透传", ({ value }) => {
    expect(readAmountField(value)).toBe(value);
  });

  it.each(emptyAndLong)("$label：字符串原样透传", ({ value }) => {
    expect(readAmountField(value)).toBe(value);
  });

  it.each(nonStrings)("$label：一律 undefined，不抛错", ({ value }) => {
    expect(readAmountField(value)).toBeUndefined();
  });
});

describe("warrantyVerdictErrorOf", () => {
  it("金额错 → 400 amount", () => {
    expect(
      warrantyVerdictErrorOf(new GuaranteeAmountError("must be greater than zero")),
    ).toEqual({ status: 400, field: "amount" });
  });

  it("种类错 → 400 kind", () => {
    expect(
      warrantyVerdictErrorOf(new DisputeVerdictError("kind must be either refund or reject")),
    ).toEqual({ status: 400, field: "kind" });
  });

  it("没有 Dispute / 已提交 / 已结案 → 409，不带字段", () => {
    expect(
      warrantyVerdictErrorOf(
        new WarrantyDisputeVerdictStateError("c-1", "already submitted"),
      ),
    ).toEqual({ status: 409 });
  });

  it("Claim 不存在或不可达 → 404，不带字段", () => {
    expect(
      warrantyVerdictErrorOf(new WarrantyClaimAccessError("claim", "c-1")),
    ).toEqual({ status: 404 });
  });

  // 映射按 error.name 判断：路由测试 resetModules 后真实 class 不是同一个，
  // 只有「同名裸 Error 也命中」才能保证那边不失配。
  it("裸 Error 只带同名 name 也命中映射", () => {
    for (const [name, expected] of [
      ["GuaranteeAmountError", { status: 400, field: "amount" }],
      ["DisputeVerdictError", { status: 400, field: "kind" }],
      ["WarrantyDisputeVerdictStateError", { status: 409 }],
      ["WarrantyClaimAccessError", { status: 404 }],
    ] as const) {
      const error = new Error("mapped by name");
      error.name = name;
      expect(warrantyVerdictErrorOf(error)).toEqual(expected);
    }
  });

  it("其余错误（含命令层的 403 Response）返回 undefined，由调用方原样抛出", () => {
    expect(warrantyVerdictErrorOf(new Error("boom"))).toBeUndefined();
    expect(warrantyVerdictErrorOf(new TypeError("x"))).toBeUndefined();
    expect(warrantyVerdictErrorOf(new Response(null, { status: 403 }))).toBeUndefined();
    expect(warrantyVerdictErrorOf(undefined)).toBeUndefined();
  });
});
