// 裸颜色判定（#207）：从 no-raw-colors 守卫抽出的纯函数，供它直测与扫描复用。
// 色值只允许写在 app/app.css 的 @theme（MASTER.md 第 3 节），app/ui 与页面代码
// 里不出现裸 hex 和 Tailwind 原色类。
// 匹配前先剔除注释（// 行注释、/* … */ 块注释含跨行、JSX 的 {/* … */}）：
// 注释不渲染，里面的工单号（#168、#144）不算裸 hex。剔除时注释字符换成空格、
// 换行原样保留（跨行块注释也保留换行，行号才不错位）；扫描跳过单引号、双引号
// 和模板字符串的内容（处理反斜杠转义），字符串里的 //、/* 不算注释开头，
// "https://x" 不会把同行后面的代码当注释吃掉。
// 不处理正则字面量和 JSX 文本里的落单引号；单双引号到行尾自动收尾，影响不出一行。
const RAW_HEX = /#[0-9a-fA-F]{3,8}\b/;
const PRIMITIVE_COLOR_CLASS =
  /(bg|text|border|ring|outline|fill|stroke|from|to|via)-(slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d+/;

/** 剔除注释：注释字符换成空格、换行原样保留，其余（含字符串内容）不动。 */
export function stripComments(source: string): string {
  let out = "";
  let quote: '"' | "'" | "`" | null = null;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (quote !== null) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      // 单双引号字符串不能跨行：遇到换行就收尾，JSX 文本或正则字面量里落单的引号
      // 最多影响一行，不会把后面整份代码都当成字符串跳过。
      if (ch === quote || (ch === "\n" && quote !== "`")) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      out += "  ";
      i += 2;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function findRawColors(source: string): { line: number; text: string }[] {
  const originalLines = source.split("\n");
  const matches: { line: number; text: string }[] = [];
  stripComments(source)
    .split("\n")
    .forEach((stripped, index) => {
      if (RAW_HEX.test(stripped) || PRIMITIVE_COLOR_CLASS.test(stripped)) {
        matches.push({ line: index + 1, text: originalLines[index] });
      }
    });
  return matches;
}
