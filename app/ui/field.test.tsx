// Field / Input / Textarea / Select 渲染测试（MASTER.md 第 7 节）：
// 可见 label、帮助文字、就近错误（aria-describedby）、错误与禁用态样式。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Field, Input, Select, Textarea } from "./field";
import { MoneyInput } from "./money-input";

function renderField(node: React.ReactElement) {
  return renderToStaticMarkup(node);
}

// renderToStaticMarkup 下 useId 也会生成稳定 id，用正则取回实际值再断言关联。
function attr(html: string, name: string): string {
  const match = html.match(new RegExp(`${name}="([^"]+)"`));
  if (!match) throw new Error(`${name} not found in ${html}`);
  return match[1];
}

describe("Field label 关联", () => {
  it("label 的 for 等于 input 的 id", () => {
    const html = renderField(
      <Field label="Job title">
        {(control) => <Input {...control} />}
      </Field>,
    );

    const inputId = attr(html, "id");
    expect(html).toContain(`for="${inputId}"`);
    expect(html).toContain(">Job title</label>");
  });

  it("Textarea、Select 同样拿到同一个 id", () => {
    const textareaHtml = renderField(
      <Field label="Details">
        {(control) => <Textarea {...control} />}
      </Field>,
    );
    expect(attr(textareaHtml, "id")).toBeTruthy();
    expect(textareaHtml).toContain("<textarea");

    const selectHtml = renderField(
      <Field label="Category">
        {(control) => (
          <Select {...control}>
            <option value="a">A</option>
          </Select>
        )}
      </Field>,
    );
    expect(selectHtml).toContain("<select");
  });
});

describe("Field 帮助文字与错误", () => {
  it("帮助文字挂 text-[13px] text-muted-foreground，并纳入 aria-describedby", () => {
    const html = renderField(
      <Field label="Job title" help="Workers see this first.">
        {(control) => <Input {...control} />}
      </Field>,
    );

    expect(html).toContain("Workers see this first.");
    expect(html).toContain("text-[13px]");
    expect(html).toContain("text-muted-foreground");

    const helpId = html.match(/id="([^"]*help[^"]*)"/)?.[1];
    expect(helpId).toBeTruthy();
    expect(attr(html, "aria-describedby").split(" ")).toContain(helpId);
  });

  it("有 error 时 aria-describedby 指向错误文字的 id，且 aria-invalid=true", () => {
    const html = renderField(
      <Field label="Suburb" error="Choose a suburb.">
        {(control) => <Input {...control} />}
      </Field>,
    );

    const errorId = html.match(/id="([^"]*error[^"]*)"/)?.[1];
    expect(errorId).toBeTruthy();
    expect(attr(html, "aria-describedby").split(" ")).toContain(errorId);
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain("Choose a suburb.");
    expect(html).toContain("text-destructive");
  });

  // #983：错误文字带 aria-live="polite"（读屏播报字段错误；不用
  // role="alert"，那是留给打断性提示的，见 MASTER.md 第 7 节）。
  it("有 error 时错误文字带 aria-live=polite；无 error 时不渲染该节点", () => {
    const html = renderField(
      <Field label="Suburb" error="Choose a suburb.">
        {(control) => <Input {...control} />}
      </Field>,
    );

    const errorNode = html.match(/<p id="[^"]*error[^"]*"[^>]*>/)?.[0];
    expect(errorNode).toBeDefined();
    expect(errorNode).toContain('aria-live="polite"');

    const noErrorHtml = renderField(
      <Field label="Suburb">
        {(control) => <Input {...control} />}
      </Field>,
    );
    expect(noErrorHtml).not.toMatch(/id="[^"]*error[^"]*"/);
  });

  it("无 error 时没有 aria-invalid", () => {
    const html = renderField(
      <Field label="Job title">
        {(control) => <Input {...control} />}
      </Field>,
    );

    expect(html).not.toContain("aria-invalid");
  });
});

describe("Field 禁用态", () => {
  it("disabled 经 render prop 传给控件，输入框带 bg-muted 且不可用", () => {
    const html = renderField(
      <Field label="Contact phone" disabled>
        {(control) => <Input {...control} />}
      </Field>,
    );

    expect(html).toContain("disabled");
    expect(html).toContain("bg-muted");
  });

  it("禁用态的 label 变 muted 色", () => {
    const html = renderField(
      <Field label="Contact phone" disabled>
        {(control) => <Input {...control} />}
      </Field>,
    );

    expect(html).toMatch(/<label[^>]*text-muted-foreground/);
  });
});

describe("控件基础样式", () => {
  it("Input 是 44px 高、control 圆角、input 描边、card 底", () => {
    const html = renderToStaticMarkup(<Input />);
    expect(html).toContain("min-h-11");
    expect(html).toContain("rounded-control");
    expect(html).toContain("border-input");
    expect(html).toContain("bg-card");
  });

  it("Textarea 高约 88px", () => {
    const html = renderToStaticMarkup(<Textarea />);
    expect(html).toContain("min-h-[88px]");
  });

  it("Select 隐藏原生箭头，右侧用 ChevronDown 图标", () => {
    const html = renderToStaticMarkup(
      <Select>
        <option value="a">A</option>
      </Select>,
    );
    expect(html).toContain("appearance-none");
    expect(html).toContain("<svg");
  });

  it("错误态输入框描边变 destructive（aria-invalid 变体类）", () => {
    const html = renderField(
      <Field label="Suburb" error="Choose a suburb.">
        {(control) => <Input {...control} />}
      </Field>,
    );
    expect(html).toContain("aria-[invalid=true]:border-destructive");
  });

  // #2423：手机宽度下控件字号不小于 16px（text-base，sm: 起回落 text-sm），
  // 不然 iOS Safari 聚焦 <16px 输入框会自动放大页面、输完缩不回去；
  // min-w-0 / max-w-full 让控件在并排网格里能收缩、不撑出容器。
  // 断言从控件标签的 class 拆成数组逐个比：不能在整段 HTML 上 toContain——
  // `sm:text-sm` 本身含 `text-sm`，否定断言会空过（#1101）。
  function controlClasses(
    html: string,
    tag: "input" | "textarea" | "select",
  ): string[] {
    const count = html.match(new RegExp(`<${tag}\\b`, "g"))?.length ?? 0;
    expect(count).toBe(1);
    const match = html.match(new RegExp(`<${tag}\\b[^>]*class="([^"]+)"`));
    if (!match) throw new Error(`<${tag}> not found in ${html}`);
    return match[1].split(/\s+/);
  }

  function expectMobileFriendly(node: React.ReactElement, tag: "input" | "textarea" | "select"): void {
    const classes = controlClasses(renderToStaticMarkup(node), tag);
    expect(classes).toContain("text-base");
    expect(classes).toContain("sm:text-sm");
    expect(classes).toContain("min-w-0");
    expect(classes).toContain("max-w-full");
    expect(classes).not.toContain("text-sm");
  }

  it("Input 手机宽度 16px、桌面回落 text-sm、可收缩", () => {
    expectMobileFriendly(<Input />, "input");
  });

  it("Textarea 手机宽度 16px、桌面回落 text-sm、可收缩", () => {
    expectMobileFriendly(<Textarea />, "textarea");
  });

  it("Select 手机宽度 16px、桌面回落 text-sm、可收缩", () => {
    expectMobileFriendly(
      <Select>
        <option value="a">A</option>
      </Select>,
      "select",
    );
  });

  it("MoneyInput 手机宽度 16px、桌面回落 text-sm、可收缩", () => {
    expectMobileFriendly(<MoneyInput />, "input");
  });

  // #2644：file 输入的原生内容（选择按钮 + 文件名）行框只有约 24px，
  // min-h-11 撑出的空隙全落在下方，文字贴顶。文件框加 9px 垂直内边距后
  // 内容居中、44px 高不变（Chrome 实测；display:flex 对 file 输入不生效）。
  // 只加在 type=file 上：文本框、MoneyInput 共用 CONTROL_CLASS，不能跟着变。
  it("type=file 的 Input 带文字垂直居中的内边距，type=text 不带", () => {
    const fileClasses = controlClasses(
      renderToStaticMarkup(<Input type="file" />),
      "input",
    );
    expect(fileClasses).toContain("py-[9px]");

    const textClasses = controlClasses(renderToStaticMarkup(<Input />), "input");
    expect(textClasses).not.toContain("py-[9px]");
  });

  it("Field 外层容器带 min-w-0，在并排网格里能收缩", () => {
    const html = renderField(
      <Field label="Job title">
        {(control) => <Input {...control} />}
      </Field>,
    );
    expect(html).toMatch(/^<div class="min-w-0">/);
  });
});
