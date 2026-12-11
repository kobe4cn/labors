// 守卫（#574）：界面三语——app/ui 与页面代码里不写死界面文案，一律走字典
// （MASTER.md 第 5 节「双语规则」）。匹配逻辑在 ./hardcoded-text 的
// findHardcodedText（TypeScript AST）：JSX 文本节点与 aria-label / placeholder /
// title / alt 的字符串字面量含字母或汉字即命中。
// 允许清单只有品牌名 Labors 和登录页手机号占位符 021 000 0002（#507 方案 C：
// 与语言无关的标记 / 示例，不进字典也不扩大允许清单）。
// 测试文件（*.test.tsx / *.spec.tsx）不扫：它们不渲染进页面，夹具字符串是有意
// 硬编码的（见 isScannedFile）。
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { relative } from "node:path";
import { describe, expect, it } from "vitest";

import { findHardcodedText } from "./hardcoded-text";

const appDir = fileURLToPath(new URL("../", import.meta.url));

// 测试文件（*.test.tsx / *.spec.tsx）不扫：它们不渲染进页面，断言与夹具里的
// 字符串是有意硬编码的，无法按内容区分，只能在文件层豁免。
function isScannedFile(path: string): boolean {
  return path.endsWith(".tsx") && !path.endsWith(".test.tsx") && !path.endsWith(".spec.tsx");
}

function listTsxFiles(dirName: string): string[] {
  const dir = new URL(`../${dirName}/`, import.meta.url);
  return readdirSync(dir, { encoding: "utf8", recursive: true })
    .filter(isScannedFile)
    .map((entry) => fileURLToPath(new URL(entry, dir)));
}

function collectViolations(): string[] {
  const files = [...listTsxFiles("ui"), ...listTsxFiles("routes"), fileURLToPath(new URL("../root.tsx", import.meta.url))];
  const violations: string[] = [];
  for (const file of files) {
    for (const { line, text } of findHardcodedText(readFileSync(file, "utf8"))) {
      violations.push(`${relative(appDir, file)}:${line} ${text.trim()}`);
    }
  }
  return violations;
}

describe("守卫：app/ui 与页面代码不写死界面文案", () => {
  it("扫描 app/ui、app/routes 的 tsx 与 app/root.tsx，无命中", () => {
    expect(collectViolations()).toEqual([]);
  });

  it("往页面源码插入 <span>Hardcoded</span> 会命中，证明守卫会变红", () => {
    const file = fileURLToPath(new URL("../root.tsx", import.meta.url));
    const source = readFileSync(file, "utf8");
    const probe = "const probe = <span>Hardcoded</span>;";
    const probeLine = source.split("\n").length + 1;
    const poisoned = `${source}\n${probe}\n`;
    expect(findHardcodedText(poisoned)).toContainEqual({ line: probeLine, text: probe });
  });
});

describe("isScannedFile：*.test.tsx / *.spec.tsx 不在扫描范围", () => {
  it.each(["x.test.tsx", "a/b.render.test.tsx", "x.spec.tsx"])(
    "%s 不扫：测试文件不渲染进页面，夹具字符串是有意硬编码的",
    (path) => {
      expect(isScannedFile(path)).toBe(false);
    },
  );

  it.each(["x.tsx", "requester.jobs.new.tsx", "contest.tsx"])(
    "%s 仍扫：会渲染进页面的 tsx（名字含 test 但不是 .test.tsx 后缀）",
    (path) => {
      expect(isScannedFile(path)).toBe(true);
    },
  );

  it("标题带（#226）的真实测试文件不在扫描范围", () => {
    expect(isScannedFile("app/routes/requester.jobs.new.render.test.tsx")).toBe(false);
  });
});

describe("findHardcodedText", () => {
  it.each([
    { label: "JSX 文本节点的英文", source: "<p>Hello</p>" },
    { label: "JSX 文本节点的汉字", source: "<p>你好</p>" },
    { label: "placeholder 属性", source: '<input placeholder="Phone" />' },
    { label: "aria-label 属性的汉字", source: '<nav aria-label="关闭" />' },
    { label: "JsxExpression 包着的 title 字符串", source: '<input title={"x"} />' },
    { label: "JsxExpression 包着的 alt 无替换模板字面量", source: "<img alt={`logo`} />" },
    { label: "单字母 L", source: "<span>L</span>" },
  ])("$label 命中，line 从 1 起、text 为原始行", ({ source }) => {
    expect(findHardcodedText(source)).toEqual([{ line: 1, text: source }]);
  });

  it("命中行的行号正确（不从 1 起时）", () => {
    const source = 'const a = 1;\nconst b = <p>Hello</p>;\nconst c = 2;';
    expect(findHardcodedText(source)).toEqual([{ line: 2, text: "const b = <p>Hello</p>;" }]);
  });

  it.each([
    { label: "字典调用表达式", source: '{t(lang, "x")}' },
    { label: "只含空白的 JSX 表达式", source: '{" "}' },
    { label: "纯标点连字符", source: "<p>-</p>" },
    { label: "纯标点 en dash", source: "<p>–</p>" },
    { label: "纯数字", source: "<p>123</p>" },
    { label: "纯空白文本节点", source: "<p> </p>" },
    { label: "JSX 块注释", source: "{/* 中文注释 */}" },
    { label: "className 属性", source: '<div className="text-sm" />' },
    { label: "value 属性", source: '<input value="request" />' },
    { label: "带替换的模板字面量", source: "const t = <title>{`${x} · Labors`}</title>;" },
    { label: "允许清单里的品牌名", source: "<span>Labors</span>" },
    { label: "允许清单里的登录页手机号占位符", source: '<input placeholder="021 000 0002" />' },
    { label: "多行 JSX 里单独一行的布尔属性", source: "const el = (\n  <input\n    disabled\n  />\n);" },
    { label: "表达式里的比较字符串", source: '<p>{x === "conflict" && y}</p>' },
  ])("$label 不算违规", ({ source }) => {
    expect(findHardcodedText(source)).toEqual([]);
  });
});
