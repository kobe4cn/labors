// 守卫（#54）：app/ui 与页面代码里不出现裸 hex 和 Tailwind 原色类——
// 色值只允许写在 app/app.css 的 @theme（MASTER.md 第 3 节）。
// app/welcome/ 不在扫描范围内（模板遗留，未按 token 改写），app.css 本身是 token 来源也不扫。
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { relative } from "node:path";
import { describe, expect, it } from "vitest";

const RAW_HEX = /#[0-9a-fA-F]{3,8}\b/;
const PRIMITIVE_COLOR_CLASS =
  /(bg|text|border|ring|outline|fill|stroke|from|to|via)-(slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d+/;

const appDir = fileURLToPath(new URL("../", import.meta.url));

function listTsxFiles(dirName: string): string[] {
  const dir = new URL(`../${dirName}/`, import.meta.url);
  return readdirSync(dir, { encoding: "utf8", recursive: true })
    .filter((entry) => entry.endsWith(".tsx"))
    .map((entry) => fileURLToPath(new URL(entry, dir)));
}

function collectViolations(): string[] {
  const files = [...listTsxFiles("ui"), ...listTsxFiles("routes"), fileURLToPath(new URL("../root.tsx", import.meta.url))];
  const violations: string[] = [];
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, index) => {
      if (RAW_HEX.test(line) || PRIMITIVE_COLOR_CLASS.test(line)) {
        violations.push(`${relative(appDir, file)}:${index + 1} ${line.trim()}`);
      }
    });
  }
  return violations;
}

describe("守卫：app/ui 与页面代码不用裸 hex / Tailwind 原色类", () => {
  it("扫描 app/ui、app/routes 的 tsx 与 app/root.tsx，无命中", () => {
    expect(collectViolations()).toEqual([]);
  });
});
