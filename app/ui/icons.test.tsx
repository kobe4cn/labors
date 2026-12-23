// 图标契约：每个导出都是内联 SVG（不是 <use>）、24px 网格、描边 currentColor、
// 纯装饰 aria-hidden。票 #54 要求的图标清单在这里锁住，缺一个就红；
// #2626 位置行加 MapPin / LocateFixed。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import * as icons from "./icons";

const REQUIRED_ICONS = [
  "CircleDot",
  "Hand",
  "MapPinCheck",
  "MapPin",
  "LocateFixed",
  "Camera",
  "CheckCircle",
  "Banknote",
  "XCircle",
  "Loader",
  "ChevronDown",
  "X",
  "Info",
  "AlertTriangle",
  "Briefcase",
  "ClipboardList",
  "Wallet",
  "User",
  "Plus",
  "Star",
  "Receipt",
  "LayoutDashboard",
  "Scale",
  "ShieldCheck",
  "Settings",
  "Users",
  "Bell",
  "Globe",
  "Menu",
] as const;

describe("icons", () => {
  it("提供票 #54 要求的全部图标", () => {
    for (const name of REQUIRED_ICONS) {
      expect(typeof icons[name], `缺少图标 ${name}`).toBe("function");
    }
  });

  it("每个图标渲染成内联 SVG：24 网格、currentColor 描边、aria-hidden", () => {
    for (const name of REQUIRED_ICONS) {
      const Icon = icons[name];
      const html = renderToStaticMarkup(<Icon />);
      expect(html, name).toContain('viewBox="0 0 24 24"');
      expect(html, name).toContain('stroke="currentColor"');
      expect(html, name).toContain('aria-hidden="true"');
      expect(html, name).not.toContain("<use");
    }
  });

  it("size 控制宽高，默认 20", () => {
    expect(renderToStaticMarkup(<icons.User />)).toContain('width="20"');
    expect(renderToStaticMarkup(<icons.User size={16} />)).toContain(
      'width="16"',
    );
  });
});
