// change-tier 判定逻辑的单元测试（#3326）：decideTier 是纯函数，
// isReferenced 用桩函数、diff 用手写的统一 diff 片段，不跑 git。
// 每条「reasons 列出完整固定文案」的断言都是哨兵：把 decideTier 里对应
// 的检查删掉（白名单、key 集合、引用检查、注释剥离），断言会随之变红。
import { describe, expect, it, vi } from "vitest";

import {
  decideTier,
  extractStringLiterals,
  hasMultilineTemplate,
  isAllowedDictLine,
  parseDictKeys,
  referenceNeedles,
  stripComment,
} from "./change-tier.mjs";

const notReferenced = () => null;

function diffOf(...lines) {
  return lines.join("\n") + "\n";
}

/** en/auth.ts 里只改一个字典值的统一 diff 片段。 */
function authTitleDiff(oldValue, newValue) {
  return diffOf(
    "diff --git a/app/i18n/en/auth.ts b/app/i18n/en/auth.ts",
    "--- a/app/i18n/en/auth.ts",
    "+++ b/app/i18n/en/auth.ts",
    "@@ -5,1 +5,1 @@",
    `-"auth.login.title": "${oldValue}",`,
    `+"auth.login.title": "${newValue}",`,
  );
}

describe("decideTier", () => {
  it("纯文档改动（docs/** 与仓库根目录 *.md）：A，且不做引用检查", () => {
    const isReferenced = vi.fn(notReferenced);
    const result = decideTier({
      files: ["docs/runbook.md", "README.md"],
      diff: diffOf(
        "diff --git a/docs/runbook.md b/docs/runbook.md",
        "--- a/docs/runbook.md",
        "+++ b/docs/runbook.md",
        "@@ -1,2 +1,2 @@",
        "-上线前把服务切到 main（参考 https://example.com/old）",
        "+上线前把服务切到 main（参考 https://example.com/new）",
      ),
      isReferenced,
    });
    expect(result).toEqual({ tier: "A", reasons: [] });
    // docs 里的旧文字不是界面文案，不查 e2e 引用。
    expect(isReferenced).not.toHaveBeenCalled();
  });

  it("只改字典的值、旧值没被测试引用：A", () => {
    const result = decideTier({
      files: ["app/i18n/en/auth.ts"],
      diff: authTitleDiff("Log in", "Sign in"),
      isReferenced: notReferenced,
    });
    expect(result).toEqual({ tier: "A", reasons: [] });
  });

  it("旧值被 e2e 引用：full，原因列出字典文件与旧字符串", () => {
    const result = decideTier({
      files: ["app/i18n/en/auth.ts"],
      diff: authTitleDiff("Log in", "Sign in"),
      isReferenced: (text) => (text === "Log in" ? "e2e/login.spec.ts" : null),
    });
    expect(result.tier).toBe("full");
    expect(result.reasons.join("\n")).toContain(
      'app/i18n/en/auth.ts 的旧字符串 "Log in" 被 e2e/login.spec.ts 引用',
    );
  });

  it("字典新增 key：full，原因写明新增的 key", () => {
    const result = decideTier({
      files: ["app/i18n/en/auth.ts"],
      diff: diffOf(
        "diff --git a/app/i18n/en/auth.ts b/app/i18n/en/auth.ts",
        "--- a/app/i18n/en/auth.ts",
        "+++ b/app/i18n/en/auth.ts",
        "@@ -10,1 +10,2 @@",
        '  "auth.error.expired": "That code has expired. Request a new one.",',
        '+  "auth.error.brand_new": "Brand new message.",',
      ),
      isReferenced: notReferenced,
    });
    expect(result.tier).toBe("full");
    const output = result.reasons.join("\n");
    expect(output).toContain("app/i18n/en/auth.ts 的字典 key 集合有变化");
    expect(output).toContain("auth.error.brand_new");
  });

  it("字典删除 key：full，原因写明删除的 key", () => {
    const result = decideTier({
      files: ["app/i18n/zh-CN/auth.ts"],
      diff: diffOf(
        "diff --git a/app/i18n/zh-CN/auth.ts b/app/i18n/zh-CN/auth.ts",
        "--- a/app/i18n/zh-CN/auth.ts",
        "+++ b/app/i18n/zh-CN/auth.ts",
        "@@ -30,2 +30,1 @@",
        '  "auth.error.expired": "验证码已过期，请重新获取。",',
        '-  "auth.error.wrong_code": "验证码不正确，请检查后重试。",',
      ),
      isReferenced: notReferenced,
    });
    expect(result.tier).toBe("full");
    const output = result.reasons.join("\n");
    expect(output).toContain("app/i18n/zh-CN/auth.ts 的字典 key 集合有变化");
    expect(output).toContain("auth.error.wrong_code");
  });

  it("混入 app/routes 文件：full，原因点名该文件", () => {
    const result = decideTier({
      files: ["app/i18n/en/auth.ts", "app/routes/login.tsx"],
      diff: authTitleDiff("Log in", "Sign in"),
      isReferenced: notReferenced,
    });
    expect(result.tier).toBe("full");
    expect(result.reasons.join("\n")).toContain("app/routes/login.tsx");
  });

  it("混入 app/ui 文件：full", () => {
    const result = decideTier({
      files: ["app/ui/Button.tsx"],
      diff: "",
      isReferenced: notReferenced,
    });
    expect(result.tier).toBe("full");
    expect(result.reasons.join("\n")).toContain("app/ui/Button.tsx");
  });

  it("字典的 *.test.ts 不在白名单：full", () => {
    const result = decideTier({
      files: ["app/i18n/en/terms.test.ts"],
      diff: "",
      isReferenced: notReferenced,
    });
    expect(result.tier).toBe("full");
    expect(result.reasons.join("\n")).toContain("app/i18n/en/terms.test.ts");
  });

  it("空改动：full", () => {
    const isReferenced = vi.fn(notReferenced);
    const result = decideTier({ files: [], diff: "", isReferenced });
    expect(result.tier).toBe("full");
    expect(result.reasons[0]).toContain("改动为空");
    expect(isReferenced).not.toHaveBeenCalled();
  });
});

describe("decideTier 字典解析", () => {
  it("key 独占一行、值在下一行：只改值仍是 A，引用检查拿到完整旧文案", () => {
    const isReferenced = vi.fn(notReferenced);
    const result = decideTier({
      files: ["app/i18n/en/chat.ts"],
      diff: diffOf(
        "diff --git a/app/i18n/en/chat.ts b/app/i18n/en/chat.ts",
        "--- a/app/i18n/en/chat.ts",
        "+++ b/app/i18n/en/chat.ts",
        "@@ -12,2 +12,2 @@",
        '-  "chat.empty.description":',
        '-    "Messages sent on this assignment will appear here.",',
        '+  "chat.empty.description":',
        '+    "Messages sent on this assignment will show up here.",',
      ),
      isReferenced,
    });
    expect(result).toEqual({ tier: "A", reasons: [] });
    expect(isReferenced).toHaveBeenCalledWith("Messages sent on this assignment will appear here.");
  });

  it("单引号值：旧文案原样交给引用检查", () => {
    const isReferenced = vi.fn(notReferenced);
    const result = decideTier({
      files: ["app/i18n/en/notifications.ts"],
      diff: diffOf(
        "diff --git a/app/i18n/en/notifications.ts b/app/i18n/en/notifications.ts",
        "--- a/app/i18n/en/notifications.ts",
        "+++ b/app/i18n/en/notifications.ts",
        "@@ -10,1 +10,1 @@",
        '-  "notifications.event.jobGrabbed": \'Your job "{title}" has been grabbed.\',',
        '+  "notifications.event.jobGrabbed": \'Your job "{title}" was grabbed.\',',
      ),
      isReferenced,
    });
    expect(result).toEqual({ tier: "A", reasons: [] });
    expect(isReferenced).toHaveBeenCalledWith('Your job "{title}" has been grabbed.');
  });

  it("整行注释里的引号文字不当字面量：不触发引用检查", () => {
    const isReferenced = vi.fn(notReferenced);
    const result = decideTier({
      files: ["app/i18n/en/chat.ts"],
      diff: diffOf(
        "diff --git a/app/i18n/en/chat.ts b/app/i18n/en/chat.ts",
        "--- a/app/i18n/en/chat.ts",
        "+++ b/app/i18n/en/chat.ts",
        "@@ -3,1 +3,1 @@",
        '-// 旧哨兵文案 "Log in"：e2e 按文字定位',
        '+// 新哨兵文案 "Sign in"：e2e 按文字定位',
      ),
      isReferenced,
    });
    expect(result).toEqual({ tier: "A", reasons: [] });
    expect(isReferenced).not.toHaveBeenCalled();
  });

  it("行尾注释不参与 key 与字面量", () => {
    const isReferenced = vi.fn(notReferenced);
    const result = decideTier({
      files: ["app/i18n/en/auth.ts"],
      diff: diffOf(
        "diff --git a/app/i18n/en/auth.ts b/app/i18n/en/auth.ts",
        "--- a/app/i18n/en/auth.ts",
        "+++ b/app/i18n/en/auth.ts",
        "@@ -5,1 +5,1 @@",
        '-"auth.login.title": "Log in", // 旧标题（#123）',
        '+"auth.login.title": "Sign in", // 新标题（#123）',
      ),
      isReferenced,
    });
    expect(result).toEqual({ tier: "A", reasons: [] });
    // 只查真正的文案值，注释里的文字不算。
    expect(isReferenced).toHaveBeenCalledTimes(1);
    expect(isReferenced).toHaveBeenCalledWith("Log in");
  });

  it("zh-CN 字典里的 \\\" 转义：旧文案还原后再查引用", () => {
    const isReferenced = vi.fn(notReferenced);
    const result = decideTier({
      files: ["app/i18n/zh-CN/auth.ts"],
      diff: diffOf(
        "diff --git a/app/i18n/zh-CN/auth.ts b/app/i18n/zh-CN/auth.ts",
        "--- a/app/i18n/zh-CN/auth.ts",
        "+++ b/app/i18n/zh-CN/auth.ts",
        "@@ -15,1 +15,1 @@",
        '-  "auth.code.devHint": "开发环境：用 npx tsx scripts/dev-login-code-cli.ts \\"<手机号>\\" 取码。",',
        '+  "auth.code.devHint": "开发环境：取码命令见 README。",',
      ),
      isReferenced,
    });
    expect(result).toEqual({ tier: "A", reasons: [] });
    expect(isReferenced).toHaveBeenCalledWith(
      "开发环境：用 npx tsx scripts/dev-login-code-cli.ts \"<手机号>\" 取码。",
    );
  });

  it("字典文件改了 import 行：full（不是「key: 字面量」形状）", () => {
    const isReferenced = vi.fn(notReferenced);
    const result = decideTier({
      files: ["app/i18n/zh-CN/chat.ts"],
      diff: diffOf(
        "diff --git a/app/i18n/zh-CN/chat.ts b/app/i18n/zh-CN/chat.ts",
        "--- a/app/i18n/zh-CN/chat.ts",
        "+++ b/app/i18n/zh-CN/chat.ts",
        "@@ -4,1 +4,1 @@",
        '-import enChat from "../en/chat";',
        '+import enChat from "../en/chat-v2";',
      ),
      isReferenced,
    });
    expect(result.tier).toBe("full");
    expect(result.reasons.join("\n")).toContain(
      'app/i18n/zh-CN/chat.ts 的改动行不是「key: 字面量」形式：import enChat from "../en/chat-v2";',
    );
    expect(isReferenced).not.toHaveBeenCalled();
  });

  it("比 4 个字符短的旧文案不做引用检查", () => {
    const isReferenced = vi.fn(() => "e2e/anything.spec.ts");
    const result = decideTier({
      files: ["app/i18n/en/auth.ts"],
      diff: authTitleDiff("Hi", "Yo"),
      isReferenced,
    });
    expect(result).toEqual({ tier: "A", reasons: [] });
    expect(isReferenced).not.toHaveBeenCalled();
  });
});

/** 单个文件的统一 diff 块：headerLines 是 diff --git 之后、@@ 之前的行。 */
function blockOf(path, headerLines, ...lines) {
  return diffOf(`diff --git a/${path} b/${path}`, ...headerLines, ...lines);
}
const modifiedHeader = (path) => [`--- a/${path}`, `+++ b/${path}`];

describe("decideTier 收紧（审核 f/g/i/j 等）", () => {
  it("f：字典文件顶部加一行 import：full", () => {
    const path = "app/i18n/en/legal.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(path, modifiedHeader(path), "@@ -0,0 +1,1 @@", '+import "../../core/ledger";'),
      isReferenced: notReferenced,
    });
    expect(result.tier).toBe("full");
    expect(result.reasons).toEqual([
      'app/i18n/en/legal.ts 的改动行不是「key: 字面量」形式：import "../../core/ledger";',
    ]);
  });

  it("g：字典值改成函数调用表达式：full", () => {
    const path = "app/i18n/en/auth.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(
        path,
        modifiedHeader(path),
        "@@ -5,1 +5,1 @@",
        '-  "auth.login.title": "Log in",',
        '+  "auth.login.title": (() => { throw new Error("x"); })() as string,',
      ),
      isReferenced: notReferenced,
    });
    expect(result.tier).toBe("full");
    expect(result.reasons.join("\n")).toContain("的改动行不是「key: 字面量」形式");
  });

  it("i：新增的二进制字典文件：full", () => {
    const path = "app/i18n/en/zz.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(
        path,
        ["new file mode 100644", "index 0000000..e69de29"],
        `Binary files /dev/null and b/${path} differ`,
      ),
      isReferenced: notReferenced,
    });
    expect(result).toEqual({ tier: "full", reasons: ["app/i18n/en/zz.ts 是二进制改动，按全量处理"] });
  });

  it("已有字典文件改成二进制：full", () => {
    const path = "app/i18n/en/auth.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(path, ["index 1111111..2222222 100644"], `Binary files a/${path} and b/${path} differ`),
      isReferenced: notReferenced,
    });
    expect(result).toEqual({ tier: "full", reasons: ["app/i18n/en/auth.ts 是二进制改动，按全量处理"] });
  });

  it("j：新增字典文件（内容 export const x = 1;）：full", () => {
    const path = "app/i18n/en/zz.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(
        path,
        ["new file mode 100644", "--- /dev/null", `+++ b/${path}`],
        "@@ -0,0 +1,1 @@",
        "+export const x = 1;",
      ),
      isReferenced: notReferenced,
    });
    expect(result).toEqual({ tier: "full", reasons: ["app/i18n/en/zz.ts 是新增文件，按全量处理"] });
  });

  it("新增文件即使只有 key: 字面量也按全量", () => {
    const path = "app/i18n/en/zz.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(path, ["--- /dev/null", `+++ b/${path}`], "@@ -0,0 +1,1 @@", '+  "zz.title": "Hello",'),
      isReferenced: notReferenced,
    });
    expect(result.tier).toBe("full");
  });

  it("删除字典文件：full", () => {
    const path = "app/i18n/en/rating.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(
        path,
        ["deleted file mode 100644", `--- a/${path}`, "+++ /dev/null"],
        "@@ -1,1 +0,0 @@",
        '-  "rating.title": "Rate",',
      ),
      isReferenced: notReferenced,
    });
    expect(result).toEqual({ tier: "full", reasons: ["app/i18n/en/rating.ts 是删除的文件，按全量处理"] });
  });

  it("只改权限（没有 diff 内容）：full", () => {
    const path = "app/i18n/en/auth.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(path, ["old mode 100644", "new mode 100755"]),
      isReferenced: notReferenced,
    });
    expect(result).toEqual({ tier: "full", reasons: ["app/i18n/en/auth.ts 改了文件权限，按全量处理"] });
  });

  it("重命名：full", () => {
    const result = decideTier({
      files: ["app/i18n/en/auth.ts", "app/i18n/en/auth2.ts"],
      diff: diffOf(
        "diff --git a/app/i18n/en/auth.ts b/app/i18n/en/auth2.ts",
        "similarity index 100%",
        "rename from app/i18n/en/auth.ts",
        "rename to app/i18n/en/auth2.ts",
      ),
      isReferenced: notReferenced,
    });
    expect(result.tier).toBe("full");
  });

  it("改动列表里的字典文件在 diff 里没有块：full", () => {
    const result = decideTier({
      files: ["app/i18n/en/auth.ts", "app/i18n/en/chat.ts"],
      diff: authTitleDiff("Log in", "Sign in"),
      isReferenced: notReferenced,
    });
    expect(result).toEqual({
      tier: "full",
      reasons: ["app/i18n/en/chat.ts 拿不到 diff 内容，按全量处理"],
    });
  });

  it("diff 为空：full", () => {
    const result = decideTier({ files: ["app/i18n/en/auth.ts"], diff: "", isReferenced: notReferenced });
    expect(result.tier).toBe("full");
  });

  it("diff 头路径带八进制转义（未加 quotePath=false）：full", () => {
    const result = decideTier({
      files: ["app/i18n/en/认证.ts"],
      diff: diffOf(
        'diff --git "a/app/i18n/en/\\350\\256\\244\\350\\257\\201.ts" "b/app/i18n/en/\\350\\256\\244\\350\\257\\201.ts"',
        '--- "a/app/i18n/en/\\350\\256\\244\\350\\257\\201.ts"',
        '+++ "b/app/i18n/en/\\350\\256\\244\\350\\257\\201.ts"',
        "@@ -1,1 +1,1 @@",
        '-  "a.b": "Hello there",',
        '+  "a.b": "Hello here",',
      ),
      isReferenced: notReferenced,
    });
    expect(result.tier).toBe("full");
    expect(result.reasons.join("\n")).toContain("diff 头路径解析失败");
  });

  it("块内以 -- 开头的删除行不会被当成文件头", () => {
    const path = "app/i18n/en/auth.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(path, modifiedHeader(path), "@@ -5,1 +5,1 @@", "--- b/app/i18n/en/auth.ts", "+x"),
      isReferenced: notReferenced,
    });
    expect(result.tier).toBe("full");
  });

  it("gate 模式下的未跟踪文件：full", () => {
    const result = decideTier({
      files: ["app/i18n/en/auth.ts", "app/i18n/en/new.ts"],
      diff: authTitleDiff("Log in", "Sign in"),
      isReferenced: notReferenced,
      untracked: ["app/i18n/en/new.ts"],
    });
    expect(result).toEqual({
      tier: "full",
      reasons: ["未跟踪文件 app/i18n/en/new.ts 没有 diff 内容，按全量处理"],
    });
  });

  it("export / 展开 / 结尾括号的改动：full", () => {
    for (const line of ["+export default zhCN;", "+  ...enAuth,", "+} as const;", '+  "a.b": t("x"),']) {
      const path = "app/i18n/zh-CN/auth.ts";
      const result = decideTier({
        files: [path],
        diff: blockOf(path, modifiedHeader(path), "@@ -30,0 +30,1 @@", line),
        isReferenced: notReferenced,
      });
      expect(result.tier, line).toBe("full");
    }
  });

  it("带 {占位符} 的旧文案：任一 ≥ 6 字符的静态片段被测试引用即 full", () => {
    const path = "app/i18n/en/notifications.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(
        path,
        modifiedHeader(path),
        "@@ -10,1 +10,1 @@",
        '-  "n.paid": "Payment of {amount} received from {name}",',
        '+  "n.paid": "We received {amount} from {name}",',
      ),
      isReferenced: (text) => (text === "Payment of" ? "e2e/notify.spec.ts" : null),
    });
    expect(result.tier).toBe("full");
    expect(result.reasons).toEqual([
      'app/i18n/en/notifications.ts 的旧字符串 "Payment of {amount} received from {name}" 的片段 "Payment of" 被 e2e/notify.spec.ts 引用',
    ]);
  });

  it("较长的旧文案按句读切开查片段", () => {
    const result = decideTier({
      files: ["app/i18n/en/auth.ts"],
      diff: authTitleDiff("That code has expired. Request a new one.", "Code expired."),
      isReferenced: (text) => (text === "Request a new one" ? "app/routes/login.test.tsx" : null),
    });
    expect(result.tier).toBe("full");
  });
});

describe("decideTier 多行模板字符串收紧（#3371）", () => {
  // 多行模板字符串里插一行 `"${fn()}",`，单行看是合法的「字符串值行」，
  // 旧的行形状检查会放行——这些用例锁住两条新规则。
  const templateFile = [
    "export default {",
    '  "zz.hello": `Hello',
    "world`,",
    '  "zz.ok": "OK",',
    "};",
  ].join("\n");

  it("多行模板字符串内新增 \"${fn()}\",：full", () => {
    const path = "app/i18n/en/zz.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(path, modifiedHeader(path), "@@ -2,0 +3,1 @@", '+  "${fn()}",'),
      isReferenced: notReferenced,
      readFile: () => templateFile,
    });
    expect(result.tier).toBe("full");
    expect(result.reasons).toEqual([`${path} 的改动行含反引号或 \${，按全量处理："\${fn()}",`]);
  });

  it("删除行含反引号或 ${ 也判 full", () => {
    const path = "app/i18n/en/zz.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(path, modifiedHeader(path), "@@ -4,1 +4,1 @@", '-  "zz.ok": `OK ${x}`,', '+  "zz.ok": "Okay",'),
      isReferenced: notReferenced,
      readFile: () => templateFile,
    });
    expect(result.tier).toBe("full");
  });

  it("文件含跨行反引号模板字符串、只改普通值行：full", () => {
    const path = "app/i18n/en/zz.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(
        path,
        modifiedHeader(path),
        "@@ -4,1 +4,1 @@", '-  "zz.ok": "OK",', '+  "zz.ok": "Okay",'
      ),
      isReferenced: notReferenced,
      readFile: () => templateFile,
    });
    expect(result).toEqual({ tier: "full", reasons: [`${path} 含跨行反引号模板字符串，按全量处理`] });
  });

  it("只在模板内部改一行（不含反引号和 ${）、与开闭行不在同一 hunk：full", () => {
    const path = "app/i18n/en/zz.ts";
    const file = ["export default {", '  "zz.hello": `Hello', '  "wide",', "world`,", "};"].join("\n");
    const result = decideTier({
      files: [path],
      diff: blockOf(path, modifiedHeader(path), "@@ -3,1 +3,1 @@", '-  "narrow",', '+  "wide",'),
      isReferenced: notReferenced,
      readFile: () => file,
    });
    expect(result).toEqual({ tier: "full", reasons: [`${path} 含跨行反引号模板字符串，按全量处理`] });
  });

  it("普通双引号字符串里含反引号的改动：full（宁可全量）", () => {
    const path = "app/i18n/en/zz.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(path, modifiedHeader(path), "@@ -2,1 +2,1 @@", '-  "zz.a": "use x",', '+  "zz.a": "use `x`",'),
      isReferenced: notReferenced,
      readFile: () => 'export default {\n  "zz.a": "use `x`",\n};',
    });
    expect(result.tier).toBe("full");
  });

  it("只有行注释里有成对反引号（像 en/error.ts 第 1 行）、改普通值行：仍是 A", () => {
    const path = "app/i18n/en/error.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(
        path,
        modifiedHeader(path),
        "@@ -3,1 +3,1 @@",
        '-  "error.403.title": "No access",',
        '+  "error.403.title": "Not allowed",',
      ),
      isReferenced: notReferenced,
      readFile: () =>
        [
          "// English dictionary, error pages under `error.*`（#154：403 / 404 / 500）.",
          "export default {",
          '  "error.403.title": "No access",',
          "};",
        ].join("\n"),
    });
    expect(result).toEqual({ tier: "A", reasons: [] });
  });

  it("readFile 返回 null：full", () => {
    const path = "app/i18n/en/zz.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(
        path,
        modifiedHeader(path),
        "@@ -4,1 +4,1 @@",
        '-  "zz.ok": "OK",',
        '+  "zz.ok": "Okay",',
      ),
      isReferenced: notReferenced,
      readFile: () => null,
    });
    expect(result).toEqual({ tier: "full", reasons: [`${path} 读不到全文，按全量处理`] });
  });

  it("readFile 抛异常：full，原因带上错误信息", () => {
    const path = "app/i18n/en/zz.ts";
    const result = decideTier({
      files: [path],
      diff: blockOf(
        path,
        modifiedHeader(path),
        "@@ -4,1 +4,1 @@",
        '-  "zz.ok": "OK",',
        '+  "zz.ok": "Okay",',
      ),
      isReferenced: notReferenced,
      readFile: () => {
        throw new Error("git show 失败");
      },
    });
    expect(result).toEqual({ tier: "full", reasons: [`${path} 读不到全文（git show 失败），按全量处理`] });
  });
});

describe("referenceNeedles", () => {
  it("短且无占位：只查整串", () => {
    expect(referenceNeedles("Log in")).toEqual(["Log in"]);
  });
  it("按占位拆片段，丢掉短于 6 字符的", () => {
    expect(referenceNeedles("Hi {name}, your job {title} is done")).toEqual([
      "Hi {name}, your job {title} is done",
      ", your job",
      "is done",
      "your job",
    ]);
  });
});

describe("isAllowedDictLine", () => {
  it("允许的形状", () => {
    for (const line of [
      "",
      "  // 注释",
      "  /* 注释 */",
      '  "a.b": "x",',
      "  'a.b': 'x',",
      '  a: "x"',
      "  \"a.b\": `模板 {name}`,",
      '  "a.b":',
      "  a:",
      '    "值在下一行",',
      "    '单引号值'",
      '    "续行" +',
      '  "a.b": "x", // 行尾注释',
    ]) {
      expect(isAllowedDictLine(line), line).toBe(true);
    }
  });
  it("其他形状一律不允许", () => {
    for (const line of [
      'import "../../core/ledger";',
      "export default {",
      "};",
      "  ...enAuth,",
      '  "a.b": t("x"),',
      '  "a.b": "x" + y,',
      "  \"a.b\": `${x}`,",
      '  "a.b": "x" as string,',
      "  a: b,",
      "  /* 未闭合注释",
      '  "a": "x", "b": foo(),',
    ]) {
      expect(isAllowedDictLine(line), line).toBe(false);
    }
  });
});

describe("parseDictKeys", () => {
  it("认出引号 key 与裸 key；注释、import、纯值行、类型标注行不认", () => {
    expect(
      parseDictKeys([
        '  "auth.login.title": "Log in",',
        '  "chat.empty.description":',
        "    'Messages sent on this assignment will appear here.',",
        '  bare.key: "x",',
        '  // "comment.key": "not a key",',
        'import enChat from "../en/chat";',
        "const zhCN: Record<keyof typeof enChat, string> = {",
      ]),
    ).toEqual(["auth.login.title", "chat.empty.description", "bare.key"]);
  });

  it('key 里的 \\" 转义还原后再比较', () => {
    expect(parseDictKeys(['  "key.with\\"quote": "value",'])).toEqual(['key.with"quote']);
  });
});

describe("extractStringLiterals", () => {
  it("单双引号都抽", () => {
    expect(extractStringLiterals('"Log in"')).toEqual(["Log in"]);
    expect(extractStringLiterals('\'Your job "{title}" was grabbed.\'')).toEqual([
      'Your job "{title}" was grabbed.',
    ]);
  });

  it("转义的引号不结束字面量", () => {
    expect(extractStringLiterals('"开发环境：用 dev-login-code-cli \\"<手机号>\\" 取码。"')).toEqual([
      "开发环境：用 dev-login-code-cli \"<手机号>\" 取码。",
    ]);
  });
});

describe("stripComment", () => {
  it("字符串里的 // 不是注释", () => {
    expect(stripComment('"see https://example.com" // 备注')).toBe('"see https://example.com" ');
  });
  it("没有注释时原样返回", () => {
    expect(stripComment('  "auth.login.title": "Log in",')).toBe('  "auth.login.title": "Log in",');
  });
});

describe("hasMultilineTemplate", () => {
  it("反引号开了、行内没闭合：true", () => {
    for (const text of [
      'export default {\n  "a": `Hello\nworld`,\n};',
      "const x = `",
      '  "a": "b",\n  `c\n d`,\n};',
      "`a\\`b", // 转义的反引号不算闭合
      // 块注释里的撇号吞掉开反引号、模板内容里的撇号吞掉闭反引号，也要认出来
      "export default {\n  /* it's */ \"a\": `x\n\"y\",\nit's`,\n};",
      '  "a": "line \\\n continued",', // 行尾续行的双引号串
    ]) {
      expect(hasMultilineTemplate(text), text).toBe(true);
    }
  });

  it("单行模板、单双引号、注释里的反引号：false", () => {
    for (const text of [
      '  "a.b": `模板 {name}`,',
      '  "a.b": `x ${`y`} z`,', // 行内成对开合
      "// English dictionary, error pages under `error.*`.",
      '  "a": "x", // 行尾注释里的 `反引号',
      '  "a": "backtick ` inside double quotes",',
      "export default {\n};",
    ]) {
      expect(hasMultilineTemplate(text), text).toBe(false);
    }
  });
});
