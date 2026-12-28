// change-tier 判定逻辑的单元测试（#3326）：decideTier 是纯函数，
// isReferenced 用桩函数、diff 用手写的统一 diff 片段，不跑 git。
// 每条「reasons 列出完整固定文案」的断言都是哨兵：把 decideTier 里对应
// 的检查删掉（白名单、key 集合、引用检查、注释剥离），断言会随之变红。
import { describe, expect, it, vi } from "vitest";

import { decideTier, extractStringLiterals, parseDictKeys, stripComment } from "./change-tier.mjs";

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

  it("import 行的路径字符串不当文案", () => {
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
    expect(result).toEqual({ tier: "A", reasons: [] });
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
