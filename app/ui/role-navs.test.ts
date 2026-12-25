// 三个角色导航的拼装测试（文案走字典，本模块只拼装、不写死）。
// #2806 X7：Requester 导航的 Organization 项在中文界面显示「企业」——
// 译名表「保留英文」规则的导航例外，桌面侧栏与手机底部导航共用同一
// 字典键，两处都要是中文；英文界面仍是 Organization。
import { describe, expect, it } from "vitest";

import { requesterNavItems } from "./role-navs";

describe("requesterNavItems：Organization 导航标签（#2806 验收标准 3）", () => {
  function orgLabel(lang: "en" | "zh-CN", which: "nav" | "mobileNav") {
    const items = requesterNavItems(lang)[which];
    return items.find((item) => item.key === "organizations")?.label;
  }

  it("中文界面：桌面侧栏与手机底部导航都显示「企业」", () => {
    expect(orgLabel("zh-CN", "nav")).toBe("企业");
    expect(orgLabel("zh-CN", "mobileNav")).toBe("企业");
  });

  it("英文界面：桌面侧栏与手机底部导航仍是 Organization", () => {
    expect(orgLabel("en", "nav")).toBe("Organization");
    expect(orgLabel("en", "mobileNav")).toBe("Organization");
  });
});
