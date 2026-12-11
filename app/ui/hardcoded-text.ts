// 硬编码文案判定（#574）：界面三语——文案必须走字典（MASTER.md 第 5 节），
// 不能写死在组件里。从 no-hardcoded-text 守卫抽出的纯函数，供它直测与扫描复用。
// 走 TypeScript AST 而不是正则逐行扫：注释、{...} 表达式、泛型、单独成行的布尔
// 属性名都不会被当成文本；带替换的模板字面量（TemplateExpression）不扫。
// 品牌名 Labors 与登录页手机号占位符 021 000 0002 在允许清单里：前者是品牌标记、
// 后者是三语一致的示例号码，都不随语言变（#507 方案 C）。
import ts from "typescript";

const HAS_LETTER = /\p{L}/u;

// 属性值与界面语言无关或不是文案的属性不扫：className / value 是机器值，
// 这里只列会读给用户听的四个属性。
const SCANNED_ATTRIBUTES = new Set(["aria-label", "placeholder", "title", "alt"]);

const ALLOWED_TEXTS = new Set(["Labors", "021 000 0002"]);

function isHardcodedText(text: string): boolean {
  const trimmed = text.trim();
  return HAS_LETTER.test(trimmed) && !ALLOWED_TEXTS.has(trimmed);
}

/** 字符串字面量节点（含无替换模板字面量）是否为硬编码文案。 */
function isHardcodedLiteral(node: ts.Node): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return (
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
    isHardcodedText(node.text)
  );
}

/** 找出源码里的硬编码界面文案：JSX 文本节点，以及 aria-label / placeholder /
 *  title / alt 属性的字符串字面量（含 {"…"} / {`…`} 包着的）。
 *  line 从 1 起，text 为命中处的原始行。 */
export function findHardcodedText(source: string): { line: number; text: string }[] {
  // 必须 ScriptKind.TSX，否则解析不出 JSX。
  const sourceFile = ts.createSourceFile("x.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const originalLines = source.split("\n");
  const hits: { line: number; text: string }[] = [];

  const report = (node: ts.Node): void => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    hits.push({ line: line + 1, text: originalLines[line] });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      if (isHardcodedText(node.text)) report(node);
    } else if (ts.isJsxAttribute(node)) {
      const name = node.name.getText(sourceFile);
      const initializer = node.initializer;
      if (
        SCANNED_ATTRIBUTES.has(name) &&
        initializer !== undefined &&
        (isHardcodedLiteral(initializer) ||
          // title={"x"} / alt={`logo`}：JsxExpression 里直接包着的字面量仍算；
          // 包着 JSX 节点的（title={<span>…</span>}) 在这里不算，靠下面的递归扫子节点。
          (ts.isJsxExpression(initializer) &&
            initializer.expression !== undefined &&
            isHardcodedLiteral(initializer.expression)))
      ) {
        report(node);
      }
    }
    node.forEachChild(visit);
  };

  visit(sourceFile);
  return hits;
}
