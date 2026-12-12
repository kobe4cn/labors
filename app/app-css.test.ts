// 设计 token 契约：app.css 是 MASTER.md 第 3、4 节色值的唯一来源，
// 组件只能用语义类名，所以这里直接锁住 token 清单与全局 base 行为。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./app.css", import.meta.url), "utf8");
const rootTsx = readFileSync(new URL("./root.tsx", import.meta.url), "utf8");
const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { dependencies: Record<string, string> };

const THEME_TOKENS = [
  "--color-primary",
  "--color-on-primary",
  "--color-accent",
  "--color-on-accent",
  "--color-background",
  "--color-card",
  "--color-foreground",
  "--color-muted",
  "--color-muted-foreground",
  "--color-border",
  "--color-input",
  "--color-success",
  "--color-warning",
  "--color-destructive",
  "--color-info",
  "--color-success-soft",
  "--color-warning-soft",
  "--color-destructive-soft",
  "--color-info-soft",
  "--radius-control",
  "--radius-card",
  "--font-sans",
];

describe("app.css 设计 token", () => {
  it("定义了 MASTER.md 第 3、4 节的全部语义 token", () => {
    for (const token of THEME_TOKENS) {
      expect(css).toContain(`${token}:`);
    }
  });

  it("字体栈以 Inter Variable 开头并带中文回退字体", () => {
    expect(css).toContain('"Inter Variable"');
    expect(css).toContain('"PingFang SC"');
  });

  it("只做浅色模式，没有 dark mode 样式", () => {
    expect(css).not.toContain("prefers-color-scheme: dark");
    expect(css).not.toContain("dark:");
  });

  it("全局 base 有默认边框色、焦点框与 reduced-motion 处理", () => {
    expect(css).toContain("border-color: var(--color-border)");
    expect(css).toContain(":focus-visible");
    expect(css).toContain("prefers-reduced-motion");
  });
});

describe("自托管 Inter", () => {
  it("root.tsx 不再引用 Google Fonts 外链", () => {
    expect(rootTsx).not.toContain("fonts.googleapis.com");
    expect(rootTsx).not.toContain("fonts.gstatic.com");
  });

  it("Inter 由 @fontsource-variable/inter 自托管", () => {
    expect(rootTsx).toContain('import "@fontsource-variable/inter"');
    expect(pkg.dependencies["@fontsource-variable/inter"]).toBeDefined();
  });

  it("root.tsx 不再引用开发用户切换条（#108）", () => {
    expect(rootTsx).not.toContain("dev-session.server");
    expect(rootTsx).not.toContain("DevSwitcher");
    expect(rootTsx).not.toContain("devUser");
  });

  it("root.tsx 里没有 Tailwind 原色类和裸 hex", () => {
    expect(rootTsx).not.toMatch(/(?:bg|text|border|ring|from|to)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d/);
    expect(rootTsx).not.toMatch(/#[0-9a-fA-F]{6}\b/);
  });
});

describe("根布局占满视口（#150）", () => {
  it("viewport meta 含 viewport-fit=cover（TabBar 的 iOS 安全区内边距才能生效）", () => {
    expect(rootTsx).toMatch(
      /<meta\s+name="viewport"\s+content="[^"]*viewport-fit=cover/,
    );
  });

  it("body 占满动态视口高度并纵向 flex", () => {
    const bodyTag = rootTsx.match(/<body[^>]*>/)?.[0] ?? "";
    const classes =
      bodyTag.match(/className="([^"]*)"/)?.[1].split(/\s+/) ?? [];
    expect(classes).toContain("flex");
    expect(classes).toContain("h-dvh");
    expect(classes).toContain("flex-col");
  });

  it("页面内容在占满剩余高度、可单独滚动的包裹层里", () => {
    // 包裹 {children} 的 div：外壳的 h-full 落在「视口减语言条」的高度上。
    const wrapper =
      rootTsx.match(
        /<div\b[^>]*\bclassName="([^"]*)"[^>]*>\s*\{children\}/,
      )?.[1] ?? "";
    const classes = wrapper.split(/\s+/);
    expect(classes).toContain("flex");
    expect(classes).toContain("min-h-0");
    expect(classes).toContain("flex-1");
    expect(classes).toContain("flex-col");
    expect(classes).toContain("overflow-y-auto");
  });
});
