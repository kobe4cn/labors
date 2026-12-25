// credential-display 的纯函数契约（#2827）：类型名回落顺序与到期日口径
// 两处页面（/worker/credentials、/operator/workers/:id）共用，改错任何
// 一半都会在这里变红。
import { describe, expect, it } from "vitest";

import { credentialExpiresOn, credentialTypeName } from "./credential-display";

describe("credentialTypeName", () => {
  // names 类型上两键必填；空串是库里可能出现的脏值，按缺名称处理。
  const names = { en: "Licensed Electrician", "zh-CN": "持牌电工" };

  it("en：优先取 names.en", () => {
    expect(credentialTypeName(names, "en", "electrician")).toBe(
      "Licensed Electrician",
    );
  });

  it("zh-CN：优先取 names['zh-CN']", () => {
    expect(credentialTypeName(names, "zh-CN", "electrician")).toBe("持牌电工");
  });

  it("界面语言键是空串：回落到另一语言，再回落 typeId", () => {
    expect(
      credentialTypeName({ en: "", "zh-CN": "持牌电工" }, "en", "electrician"),
    ).toBe("持牌电工");
    expect(
      credentialTypeName({ en: "Licensed Electrician", "zh-CN": "" }, "zh-CN", "electrician"),
    ).toBe("Licensed Electrician");
    expect(credentialTypeName({ en: "", "zh-CN": "" }, "en", "electrician")).toBe(
      "electrician",
    );
  });

  it("names undefined（停用后类型行被删等脏数据）：回落 typeId", () => {
    expect(credentialTypeName(undefined, "en", "electrician")).toBe("electrician");
    expect(credentialTypeName(undefined, "zh-CN", "electrician")).toBe("electrician");
  });
});

describe("credentialExpiresOn", () => {
  it("expiresAt 是「最后有效日的次日 NZ 00:00」：显示往前退一天", () => {
    // 夏令时（12 月，UTC+13）：2026-12-20 00:00 NZ = 2026-12-19T11:00:00Z。
    expect(credentialExpiresOn(new Date("2026-12-19T11:00:00Z"))).toBe("2026-12-19");
    // 冬令时（6 月，UTC+12）：2026-06-20 00:00 NZ = 2026-06-19T12:00:00Z。
    expect(credentialExpiresOn(new Date("2026-06-19T12:00:00Z"))).toBe("2026-06-19");
  });

  it("expiresAt 缺省（pending / rejected）：没有到期日，返回 null", () => {
    expect(credentialExpiresOn(undefined)).toBeNull();
  });
});
