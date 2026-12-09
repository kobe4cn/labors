// Button 渲染测试：node 环境用 renderToStaticMarkup 断言 HTML（#52 决定，不引入 jsdom）。
// 注意：本文件在 no-raw-colors 守卫的扫描范围内，不能出现裸 hex / Tailwind 原色类字面量。
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { Button } from "./button";

function renderButton(node: React.ReactElement) {
  return renderToStaticMarkup(node);
}

function renderLinkButton(node: React.ReactElement) {
  // Link 需要 router 上下文，不包会在渲染时抛 useHref 错误。
  return renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>);
}

describe("Button variant", () => {
  it("primary 输出 bg-primary / text-on-primary", () => {
    const html = renderButton(<Button variant="primary">Save</Button>);
    expect(html).toContain("bg-primary");
    expect(html).toContain("text-on-primary");
  });

  it("secondary 是白底加 input 描边", () => {
    const html = renderButton(<Button variant="secondary">Cancel</Button>);
    expect(html).toContain("bg-card");
    expect(html).toContain("border-input");
    expect(html).toContain("text-foreground");
  });

  it("ghost 是 primary 文字加 muted 悬停底", () => {
    const html = renderButton(<Button variant="ghost">Skip</Button>);
    expect(html).toContain("text-primary");
    expect(html).toContain("hover:bg-muted");
  });

  it("destructive 输出 bg-destructive", () => {
    const html = renderButton(<Button variant="destructive">Delete</Button>);
    expect(html).toContain("bg-destructive");
  });

  it("accent 输出 bg-accent / text-on-accent", () => {
    const html = renderButton(<Button variant="accent">Grab</Button>);
    expect(html).toContain("bg-accent");
    expect(html).toContain("text-on-accent");
  });
});

describe("Button size", () => {
  it("md 高 44px", () => {
    expect(renderButton(<Button size="md">Go</Button>)).toContain("h-11");
  });

  it("lg 高 48px", () => {
    expect(renderButton(<Button size="lg">Go</Button>)).toContain("h-12");
  });
});

describe("Button loading 与 disabled", () => {
  it("loading 时按钮禁用并渲染旋转加载图标和 sr-only 文案", () => {
    const html = renderButton(
      <Button loading loadingLabel="Loading">
        Submit
      </Button>,
    );
    expect(html).toContain("disabled");
    expect(html).toContain("animate-spin");
    expect(html).toContain("sr-only");
    expect(html).toContain("Loading");
    expect(html).toContain("opacity-60");
  });

  it("disabled 按钮同样有 opacity-60", () => {
    const html = renderButton(<Button disabled>Submit</Button>);
    expect(html).toContain("disabled");
    expect(html).toContain("opacity-60");
  });

  it("link 形态 loading 时用 aria-disabled 且不可点", () => {
    const html = renderLinkButton(
      <Button as="link" to="/dev" loading loadingLabel="Loading">
        Open
      </Button>,
    );
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain("pointer-events-none");
    expect(html).toContain("opacity-60");
    expect(html).toContain("animate-spin");
  });
});

describe("Button as=link", () => {
  it("渲染成 <a> 并透传 to", () => {
    const html = renderLinkButton(
      <Button as="link" to="/dev/worker" variant="primary" size="lg">
        Worker page
      </Button>,
    );
    expect(html).toContain('href="/dev/worker"');
    expect(html).toContain("bg-primary");
    expect(html).toContain("h-12");
    expect(html).not.toContain("<button");
  });

  it("判别用的 as 不泄漏成 DOM 属性", () => {
    const html = renderLinkButton(
      <Button as="link" to="/dev/worker">
        Worker page
      </Button>,
    );
    expect(html).not.toContain('as="link"');
    expect(html).not.toContain("as=");
  });
});

describe("Button className", () => {
  it("button 形态把调用方的 className 拼进类名", () => {
    const html = renderButton(<Button className="w-full">Save</Button>);
    expect(html).toContain("w-full");
    expect(html).toContain("bg-primary");
  });

  it("link 形态把调用方的 className 拼进类名", () => {
    const html = renderLinkButton(
      <Button as="link" to="/dev" className="w-full">
        Dev
      </Button>,
    );
    expect(html).toContain("w-full");
    expect(html).toContain("bg-primary");
  });
});
