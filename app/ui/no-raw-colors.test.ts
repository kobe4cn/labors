// 守卫（#54）：app/ui 与页面代码里不出现裸 hex 和 Tailwind 原色类——
// 色值只允许写在 app/app.css 的 @theme（MASTER.md 第 3 节）。
// app/welcome/ 不在扫描范围内（模板遗留，未按 token 改写），app.css 本身是 token 来源也不扫。
// 匹配逻辑在 ./raw-colors 的 findRawColors（#207）：匹配前剔除注释，注释里的工单号不算裸 hex。
// 测试文件（*.test.tsx / *.spec.tsx）不扫（#294）：它们不渲染进页面，标题里的工单号
// 恒为合法 hex、无法按内容区分，只能在文件层豁免（见 isScannedFile）。
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { relative } from "node:path";
import { describe, expect, it } from "vitest";

import { findRawColors } from "./raw-colors";

const appDir = fileURLToPath(new URL("../", import.meta.url));

// 测试文件（*.test.tsx / *.spec.tsx）不扫（#294）：它们不会渲染进页面，标题/字符串里的
// #NNN 是工单引用的描述文字；工单号全为十进制数字、恒为合法 hex，findRawColors 无法按
// 内容区分工单号与真色值（按「中文括号/空格后紧跟」放行会误放 " #fff" 一类真颜色），
// 只能在文件层豁免。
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
    for (const { line, text } of findRawColors(readFileSync(file, "utf8"))) {
      violations.push(`${relative(appDir, file)}:${line} ${text.trim()}`);
    }
  }
  return violations;
}

describe("守卫：app/ui 与页面代码不用裸 hex / Tailwind 原色类", () => {
  it("扫描 app/ui、app/routes 的 tsx 与 app/root.tsx，无命中", () => {
    expect(collectViolations()).toEqual([]);
  });
});

describe("isScannedFile：*.test.tsx / *.spec.tsx 不在扫描范围（#294）", () => {
  it.each(["x.test.tsx", "a/b.render.test.tsx", "x.spec.tsx"])(
    "%s 不扫：测试文件不渲染进页面，标题里的工单号恒为合法 hex、无法按内容区分",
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

describe("findRawColors", () => {
  it.each([
    { label: "行注释里的工单号", source: "// 见 #168" },
    { label: "页面代码注释里的工单号", source: "// 见 #226" },
    { label: "JSX 块注释里的工单号", source: "{/* #144 */}" },
    { label: "跨行块注释里的工单号", source: "/*\n * #143\n */" },
  ])("$label 不算违规", ({ source }) => {
    expect(findRawColors(source)).toEqual([]);
  });

  it("字符串里的 hex 仍命中，line 从 1 起、text 为原始行", () => {
    expect(findRawColors('const c = "#fff";')).toEqual([
      { line: 1, text: 'const c = "#fff";' },
    ]);
  });

  it("字符串里的 // 不当注释开头，同行后面的 hex 仍命中", () => {
    const source = 'const u = "https://x"; const c = "#fff";';
    expect(findRawColors(source)).toEqual([{ line: 1, text: source }]);
  });

  it("跨行块注释保留换行，后面的行号不错位", () => {
    const source = '/*\n * #143\n */\nconst c = "#fff";';
    expect(findRawColors(source)).toEqual([{ line: 4, text: 'const c = "#fff";' }]);
  });

  it.each([
    { label: "className 任意值里的裸 hex", source: '<div className="bg-[#1a2b3c]" />' },
    { label: "与工单号同形的 className 任意值", source: '<div className="text-[#226]" />' },
    { label: "style 对象字符串里的裸 hex", source: '<p style={{ color: "#fff" }} />' },
    { label: "同行「代码 + 尾注释」，代码部分仍命中", source: 'const c = "#123456"; // #168' },
    { label: "模板字符串里的裸 hex", source: "const c = `bg-[#1a2b3c]`;" },
  ])("$label，text 为整行原文", ({ source }) => {
    expect(findRawColors(source)).toEqual([{ line: 1, text: source }]);
  });

  it("单独一行的尾注释 // #168 不算违规，证明剔除注释生效", () => {
    expect(findRawColors("// #168")).toEqual([]);
  });

  it("测试标题里的工单号（#226）仍命中：函数层不放行，靠文件豁免", () => {
    const source = 'describe("x（#226）", () => {});';
    expect(findRawColors(source)).toEqual([{ line: 1, text: source }]);
  });
});
