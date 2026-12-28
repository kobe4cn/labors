// PR 分级测试（#3326）：判定一次改动是不是 A 级（纯文案）——改动文件全部
// 落在白名单里（docs/**、仓库根目录 *.md、app/i18n/en|zh-CN 下的非测试
// 字典），且字典旧文案没有被 e2e / 测试按文字引用、字典 key 集合没有增删
// （只改值不算）。A 级时 CI 与流水线门槛只跑 typecheck、字典测试和 build；
// 其余照旧全量。判定不出或任何一步出错都保守回落 full（宁多跑、不漏跑）。
//
// 判定拆成纯函数 decideTier 供单测（scripts/change-tier.test.mjs），CLI
// 只负责取 diff、打印与退出码（同 scripts/check-legal-final.ts 的写法）。
// 不读 process.env：GATE_FULL 由 gate 的 shell 判断——
// app/env-production-example.test.ts 会把 scripts 非测试源码读到的环境
// 变量名当成必须登记的项。stdout 只打一行 A / full（给 shell 的命令替换
// 用），原因一律走 stderr。
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** A 级白名单：docs/**、仓库根目录 *.md、两种语言的字典文件。 */
const DOC_FILE = /^(?:docs\/.+|[^/]+\.md)$/;
const DICT_FILE = /^app\/i18n\/(?:en|zh-CN)\/[^/]+\.ts$/;
// 测试文件（*.test.* / *.spec.*）不算文案，改了测试就按全量。
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
// 比 4 个字符短的旧文案（如 "OK"）改坏了也几乎不会是 e2e 的定位依据，
// 不做引用检查，减少误报全量。
const MIN_OLD_STRING_LENGTH = 4;

const isDictFile = (file) => DICT_FILE.test(file) && !TEST_FILE.test(file);

/** 改动文件全部落在白名单内（且字典文件不是测试）才可能判 A。 */
function isWhitelisted(file) {
  return DOC_FILE.test(file) || isDictFile(file);
}

/**
 * 判定 A 级还是全量。files 是改动路径数组，diff 是统一 diff 文本，
 * isReferenced(str) 返回旧文案被哪个 e2e / 测试文件引用（没被引用返回 null）。
 * 返回 { tier: "A" | "full", reasons }，full 时 reasons 写明命中的文件与字符串。
 */
export function decideTier({ files, diff, isReferenced }) {
  if (!Array.isArray(files) || files.length === 0) {
    return { tier: "full", reasons: ["改动为空"] };
  }
  const outside = files.filter((file) => !isWhitelisted(file));
  if (outside.length > 0) {
    return {
      tier: "full",
      reasons: outside.map(
        (file) =>
          `文件 ${file} 不在 A 级白名单内（docs/**、仓库根目录 *.md、app/i18n/en|zh-CN 的非测试字典）`,
      ),
    };
  }
  const reasons = [];
  const linesByFile = splitDiffByFile(diff);
  for (const file of new Set(files.filter(isDictFile))) {
    const diffLines = linesByFile.get(file);
    // gate 模式下未跟踪的新文件没有 diff 块，只能按白名单判。
    if (!diffLines) continue;
    const removed = diffLines.filter((line) => line.startsWith("-")).map((line) => line.slice(1));
    const added = diffLines.filter((line) => line.startsWith("+")).map((line) => line.slice(1));
    const oldKeys = new Set(parseDictKeys(removed));
    const newKeys = new Set(parseDictKeys(added));
    const removedKeys = [...oldKeys].filter((key) => !newKeys.has(key));
    const addedKeys = [...newKeys].filter((key) => !oldKeys.has(key));
    if (removedKeys.length > 0 || addedKeys.length > 0) {
      const parts = [];
      if (addedKeys.length > 0) parts.push(`新增 ${addedKeys.join("、")}`);
      if (removedKeys.length > 0) parts.push(`删除 ${removedKeys.join("、")}`);
      reasons.push(`${file} 的字典 key 集合有变化（${parts.join("；")}）`);
      continue;
    }
    // key 集合没变才查旧文案引用：e2e 常按界面文字定位，旧文案被引用时
    // 改了值这些用例就会找不到元素，必须全跑。行的 key 也是带引号的
    // 字面量，但它是标识符不是文案，要跳过。
    for (const line of removed) {
      const code = stripComment(line);
      if (/^\s*import\b/.test(code)) continue;
      const key = parseDictKeys([code])[0];
      for (const literal of extractStringLiterals(code)) {
        if (literal === key) continue;
        if (literal.length < MIN_OLD_STRING_LENGTH) continue;
        const referencedIn = isReferenced(literal);
        if (referencedIn) {
          reasons.push(`${file} 的旧字符串 "${literal}" 被 ${referencedIn} 引用`);
        }
      }
    }
  }
  return reasons.length > 0 ? { tier: "full", reasons } : { tier: "A", reasons: [] };
}

const QUOTED_KEY = /^\s*"((?:[^"\\]|\\.)+)"\s*:/;
const BARE_KEY = /^\s*([A-Za-z_$][\w$.]*)\s*:/;

/**
 * 从字典代码行里认出对象字面量的 key。key 和值可以同行也可以分两行
 * （约 436 处值在下一行）；注释行、import 行、纯值行、类型标注行不认。
 */
export function parseDictKeys(lines) {
  const keys = [];
  for (const line of lines) {
    const code = stripComment(line);
    if (/^\s*import\b/.test(code)) continue;
    const match = QUOTED_KEY.exec(code) ?? BARE_KEY.exec(code);
    if (match) keys.push(unescapeString(match[1]));
  }
  return keys;
}

/** 去掉行尾 // 注释：引号里的 // 不是注释（链接、例句里会出现）。 */
export function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "/" && line[i + 1] === "/") return line.slice(0, i);
  }
  return line;
}

/** 抽出代码行里的字符串字面量（单双引号，支持 \" / \' 等转义），未闭合的不算。 */
export function extractStringLiterals(code) {
  const literals = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch !== '"' && ch !== "'") {
      i++;
      continue;
    }
    const quote = ch;
    let value = "";
    let closed = false;
    i++;
    while (i < code.length) {
      const c = code[i];
      if (c === "\\") {
        const next = code[i + 1];
        value += next === undefined ? c : unescapeChar(next);
        i += next === undefined ? 1 : 2;
        continue;
      }
      if (c === quote) {
        closed = true;
        i++;
        break;
      }
      value += c;
      i++;
    }
    if (closed) literals.push(value);
  }
  return literals;
}

function unescapeChar(ch) {
  if (ch === "n") return "\n";
  if (ch === "t") return "\t";
  if (ch === "r") return "\r";
  return ch;
}

function unescapeString(text) {
  return text.replace(/\\(.)/g, (_, ch) => unescapeChar(ch));
}

/** 把统一 diff 按 `+++ b/<路径>` 切块；被删除的文件归到 `--- a/<路径>` 名下。 */
function splitDiffByFile(diff) {
  const linesByFile = new Map();
  if (!diff) return linesByFile;
  let oldPath = null;
  let current = null;
  for (const rawLine of diff.split("\n")) {
    if (rawLine.startsWith("diff --git ")) {
      oldPath = null;
      current = null;
      continue;
    }
    if (rawLine.startsWith("--- ")) {
      oldPath = diffHeaderPath(rawLine.slice(4));
      continue;
    }
    if (rawLine.startsWith("+++ ")) {
      const newPath = diffHeaderPath(rawLine.slice(4));
      current = newPath === "/dev/null" ? oldPath : newPath;
      if (current && !linesByFile.has(current)) linesByFile.set(current, []);
      continue;
    }
    // hunk 头（@@ …）、\ No newline、二进制块行都不是改动内容。
    if (current && /^[ +-]/.test(rawLine)) linesByFile.get(current).push(rawLine);
  }
  return linesByFile;
}

function diffHeaderPath(header) {
  // git 在路径含引号、空格等特殊字符时会加引号，结尾可能带一个制表符
  // 占位；常见路径两样都没有。
  return header
    .replace(/\t$/, "")
    .replace(/^"(.*)"$/, "$1")
    .replace(/^[ab]\//, "");
}

function main() {
  let outcome;
  try {
    outcome = runCli(process.argv.slice(2));
  } catch (error) {
    outcome = {
      tier: "full",
      reasons: [`change-tier 运行失败，保守按全量处理：${errorMessage(error)}`],
    };
  }
  for (const reason of outcome.reasons) console.error(reason);
  console.log(outcome.tier);
}

function runCli(args) {
  if (args[0] === "--base") {
    const base = args[1];
    if (!base) throw new Error("--base 需要一个 <ref> 参数");
    // CI 的 PR 事件 HEAD 是合并提交、base 用 HEAD^1；比的是提交，沙箱外
    // 的 runner 上也一样能跑。
    return decideTier({
      files: splitLines(git(["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", base, "HEAD"])),
      diff: git(["diff", "--no-renames", "-U0", base, "HEAD"]),
      isReferenced,
    });
  }
  if (args[0] === "--gate") {
    // 门槛跑在沙箱里、拿不到 forge：base 用本地 git 取，origin/main 不在
    // 本地就退回 main。比的是工作区（不带 HEAD），并把未跟踪文件并进改
    // 动列表——还没提交的新文件不能被漏掉。
    const base = mergeBase();
    return decideTier({
      files: [
        ...splitLines(git(["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", base])),
        ...splitLines(git(["ls-files", "--others", "--exclude-standard"])),
      ],
      diff: git(["diff", "--no-renames", "-U0", base]),
      isReferenced,
    });
  }
  throw new Error("用法：node scripts/change-tier.mjs --base <ref> | --gate");
}

function mergeBase() {
  try {
    const base = git(["merge-base", "HEAD", "origin/main"]).trim();
    if (base) return base;
  } catch {
    // origin/main 不在本地：退回 main。
  }
  return "main";
}

function git(args) {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} 以 ${result.status} 退出：${(result.stderr ?? "").trim()}`);
  }
  return result.stdout ?? "";
}

/** 旧文案命中返回第一个测试文件路径；没命中返回 null；git grep 自己出错时保守当命中。 */
function isReferenced(text) {
  const result = spawnSync(
    "git",
    ["grep", "-F", "-l", "-e", text, "--", "e2e/**", "*.test.ts", "*.test.tsx", "*.spec.ts"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.status === 1) return null;
  if (result.status !== 0) return "(git grep 出错)";
  return splitLines(result.stdout ?? "")[0] ?? null;
}

function splitLines(text) {
  return text.split("\n").filter((line) => line !== "");
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** 只有直接 `node scripts/change-tier.mjs …` 时才执行判定，被测试 import 时不跑。 */
function isDirectRun(argv1) {
  if (!argv1) return false;
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun(process.argv[1])) main();
