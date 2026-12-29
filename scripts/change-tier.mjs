// PR 分级测试（#3326）：判定一次改动是不是 A 级（纯文案）——改动文件全部
// 落在白名单里（docs/**、仓库根目录 *.md、app/i18n/en|zh-CN 下的非测试
// 字典），字典文件的增删行只是「key: 字面量」这类形状、旧文案（整串或
// 按占位符切开的片段）没有被 e2e / 测试按文字引用、字典 key 集合没有增删
// （只改值不算）。新增 / 删除 / 重命名 / 二进制 / 改权限 / 拿不到 diff 的
// 字典文件和 gate 模式下的未跟踪文件都按全量。多行模板字符串会破坏「按行
// 看形状」的前提——跨行反引号内部插一行 `"${fn()}",` 单行看是合法的字符串
// 值行——所以任一增删行含反引号或 `${`、或字典文件全文含跨行反引号模板
// 字符串，都按全量（#3371，宁可全量）。A 级时 CI 与流水线门槛只跑
// typecheck、字典测试和 build；其余照旧全量。判定不出或任何一步出错都保守
// 回落 full（宁多跑、不漏跑）。
//
// 判定拆成纯函数 decideTier 供单测（scripts/change-tier.test.mjs），CLI
// 只负责取 diff、打印与退出码（同 scripts/check-legal-final.ts 的写法）。
// 不读 process.env：GATE_FULL 由 gate 的 shell 判断——
// app/env-production-example.test.ts 会把 scripts 非测试源码读到的环境
// 变量名当成必须登记的项。stdout 只打一行 A / full（给 shell 的命令替换
// 用），原因一律走 stderr。
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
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
 * isReferenced(str) 返回旧文案被哪个 e2e / 测试文件引用（没被引用返回 null），
 * untracked 是 gate 模式下未跟踪的文件（没有 diff 内容，一律全量），
 * readFile(path) 返回字典文件全文——不传就跳过全文检查（单测用），传了但
 * 返回 null 或抛异常也按全量。
 * 返回 { tier: "A" | "full", reasons }，full 时 reasons 写明命中的文件与字符串。
 * 原则：宁可误判成全量，绝不能把逻辑改动判成 A——凡是拿不到 diff 内容、
 * 认不出行的形状，都按全量。
 */
export function decideTier({ files, diff, isReferenced, untracked = [], readFile }) {
  if (!Array.isArray(files) || files.length === 0) {
    return { tier: "full", reasons: ["改动为空"] };
  }
  if (untracked.length > 0) {
    return {
      tier: "full",
      reasons: untracked.map((file) => `未跟踪文件 ${file} 没有 diff 内容，按全量处理`),
    };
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
  const dictFiles = [...new Set(files.filter(isDictFile))];
  if (dictFiles.length === 0) return { tier: "A", reasons: [] };

  const parsed = parseDiff(diff);
  if (parsed.errors.length > 0) return { tier: "full", reasons: parsed.errors };
  const reasons = [];
  for (const path of parsed.blocks.keys()) {
    if (!files.includes(path)) reasons.push(`diff 里的文件 ${path} 不在改动列表中，按全量处理`);
  }
  for (const file of dictFiles) {
    const block = parsed.blocks.get(file);
    if (!block) {
      reasons.push(`${file} 拿不到 diff 内容，按全量处理`);
      continue;
    }
    const blockReason = describeBlockProblem(block);
    if (blockReason) {
      reasons.push(`${file} ${blockReason}，按全量处理`);
      continue;
    }
    const removed = block.lines.filter((line) => line.startsWith("-")).map((line) => line.slice(1));
    const added = block.lines.filter((line) => line.startsWith("+")).map((line) => line.slice(1));
    // 行形状检查的前提是「每行自成一个整体」。增删行里出现反引号或 `${`，
    // 多半是模板字符串——单行看是合法的「字符串值行」、实际却开在别的行
    // （或行内插值调了函数），一律按全量（#3371）。
    const templateLines = [...removed, ...added].filter(
      (line) => line.includes("`") || line.includes("${"),
    );
    if (templateLines.length > 0) {
      for (const line of templateLines) {
        reasons.push(`${file} 的改动行含反引号或 \${，按全量处理：${line.trim()}`);
      }
      continue;
    }
    // 再看字典文件全文：跨行反引号模板字符串让「按行看形状」失效，一律按
    // 全量。读不到全文（CLI 拿不到旧版内容、文件被删）保守按全量。
    if (readFile) {
      let content;
      try {
        content = readFile(file);
      } catch (error) {
        reasons.push(`${file} 读不到全文（${errorMessage(error)}），按全量处理`);
        continue;
      }
      if (content === null || content === undefined) {
        reasons.push(`${file} 读不到全文，按全量处理`);
        continue;
      }
      if (hasMultilineTemplate(content)) {
        reasons.push(`${file} 含跨行反引号模板字符串，按全量处理`);
        continue;
      }
    }
    const badLines = [...removed, ...added].filter((line) => !isAllowedDictLine(line));
    if (badLines.length > 0) {
      for (const line of badLines) {
        reasons.push(`${file} 的改动行不是「key: 字面量」形式：${line.trim()}`);
      }
      continue;
    }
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
      const key = parseDictKeys([code])[0];
      for (const literal of extractStringLiterals(code)) {
        if (literal === key) continue;
        for (const needle of referenceNeedles(literal)) {
          const referencedIn = isReferenced(needle);
          if (referencedIn) {
            const what = needle === literal ? `"${literal}"` : `"${literal}" 的片段 "${needle}"`;
            reasons.push(`${file} 的旧字符串 ${what} 被 ${referencedIn} 引用`);
            break;
          }
        }
      }
    }
  }
  return reasons.length > 0 ? { tier: "full", reasons } : { tier: "A", reasons: [] };
}

function describeBlockProblem(block) {
  if (block.binary) return "是二进制改动";
  if (block.newFile) return "是新增文件";
  if (block.deleted) return "是删除的文件";
  if (block.renamed) return "是重命名";
  if (block.modeChanged) return "改了文件权限";
  if (block.lines.length === 0) return "拿不到 diff 内容";
  return null;
}

// 字典文件增删行只允许这几种形状（先去掉行尾 // 注释）：空行、
// `key: 字面量,`、单独的 `key:`、单独的 `字面量,`（key 在上一行时的值行）、
// 以 `+` 结尾的字面量续行，以及整行的 /* … */ 注释。字面量是单双引号字符串
// 或不含 `${` 的单行模板字符串；跨行模板字符串、import、export、函数调用、
// 表达式、展开等一律不认。
const STRING_LITERAL = String.raw`(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\`(?:[^\`\\$]|\\.|\$(?!\{))*\`)`;
const DICT_KEY = String.raw`(?:"(?:[^"\\]|\\.)+"|'(?:[^'\\]|\\.)+'|[A-Za-z_$][\w$]*)`;
const ALLOWED_DICT_LINE = new RegExp(
  String.raw`^\s*(?:` +
    String.raw`${DICT_KEY}\s*:\s*${STRING_LITERAL}\s*,?` +
    String.raw`|${DICT_KEY}\s*:` +
    String.raw`|${STRING_LITERAL}\s*[,+]?` +
    String.raw`|)\s*$`,
);
const BLOCK_COMMENT_LINE = /^\s*\/\*(?:[^*]|\*(?!\/))*\*\/\s*$/;

export function isAllowedDictLine(line) {
  if (BLOCK_COMMENT_LINE.test(line)) return true;
  return ALLOWED_DICT_LINE.test(stripComment(line));
}

// 旧文案的引用检查：整串之外，带 {占位符} 或较长的文案再按占位符与句读
// 切成静态片段分别查——e2e 常只取文案的一部分来定位。
const MIN_FRAGMENT_LENGTH = 6;
const LONG_STRING_LENGTH = 24;

export function referenceNeedles(literal) {
  const needles = [];
  if (literal.length >= MIN_OLD_STRING_LENGTH) needles.push(literal);
  const hasPlaceholder = /\{[^{}]*\}/.test(literal);
  if (!hasPlaceholder && literal.length < LONG_STRING_LENGTH) return needles;
  const parts = hasPlaceholder ? literal.split(/\{[^{}]*\}/) : [literal];
  const pieces =
    literal.length >= LONG_STRING_LENGTH
      ? [...parts, ...parts.flatMap((part) => part.split(/[。！？；：，]|[.!?;:,](?=\s|$)/))]
      : parts;
  const fragments = pieces.map((part) => part.trim()).filter((part) => part.length >= MIN_FRAGMENT_LENGTH);
  for (const fragment of fragments) {
    if (!needles.includes(fragment)) needles.push(fragment);
  }
  return needles;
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

/** 去掉行尾 // 注释：引号（含模板字符串）里的 // 不是注释（链接、例句里会出现）。 */
export function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "/" && line[i + 1] === "/") return line.slice(0, i);
  }
  return line;
}

/**
 * 全文里有没有跨行的反引号模板字符串（#3371）：逐行先剥掉行尾 // 注释
 * （en/error.ts、en/common.ts 的头注释里有成对反引号，剥掉才不会误判），
 * 再用和 stripComment 一样的引号状态机找「反引号开了、行内没闭合」的行。
 * 跨行模板必然有一行只开不闭，找到一行就返回 true，不必跨行接续状态；
 * 块注释 /* *\/ 里的反引号不剥，误判成 full 可以接受（宁可全量）。
 * 行尾留着没闭合的单双引号也算（块注释里的 it's 会吞掉同行的开反引号，
 * 行尾续行的字符串同样破坏按行判断），宁可全量。
 */
export function hasMultilineTemplate(text) {
  for (const line of text.split("\n")) {
    const code = stripComment(line);
    let quote = null;
    for (let i = 0; i < code.length; i++) {
      const ch = code[i];
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    }
    if (quote) return true;
  }
  return false;
}

/** 抽出代码行里的字符串字面量（单双引号与模板字符串，支持 \" / \' 等转义），未闭合的不算。 */
export function extractStringLiterals(code) {
  const literals = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch !== '"' && ch !== "'" && ch !== "`") {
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

/**
 * 解析统一 diff：按 `diff --git` 切块，记下每个文件的改动行与新增 / 删除 /
 * 重命名 / 二进制 / 权限变化。块头里的 ---/+++ 只在 @@ 之前认，块内以
 * `--`/`++` 开头的改动行不会被当成文件头。路径解析不出时记进 errors。
 */
export function parseDiff(diff) {
  const blocks = new Map();
  const errors = [];
  if (!diff) return { blocks, errors };
  let block = null;
  let inHunk = false;
  const finish = () => {
    if (!block) return;
    const path = block.newPath ?? block.oldPath ?? block.headerPath;
    if (!path) errors.push(`diff 头路径解析失败：${block.header}，按全量处理`);
    else if (blocks.has(path)) errors.push(`diff 里 ${path} 出现了不止一次，按全量处理`);
    else blocks.set(path, block);
  };
  for (const rawLine of diff.split("\n")) {
    if (rawLine.startsWith("diff --git ")) {
      finish();
      block = {
        header: rawLine,
        headerPath: gitHeaderPath(rawLine.slice("diff --git ".length)),
        oldPath: null,
        newPath: null,
        lines: [],
        binary: false,
        newFile: false,
        deleted: false,
        renamed: false,
        modeChanged: false,
      };
      inHunk = false;
      continue;
    }
    if (!block) {
      if (rawLine.trim() !== "") errors.push(`diff 开头不是 diff --git：${rawLine}，按全量处理`);
      continue;
    }
    if (rawLine.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (inHunk) {
      if (/^[ +-]/.test(rawLine)) block.lines.push(rawLine);
      continue;
    }
    if (rawLine.startsWith("--- ")) {
      const path = diffHeaderPath(rawLine.slice(4));
      if (path === undefined) errors.push(`diff 头路径解析失败：${rawLine}，按全量处理`);
      else if (path === "/dev/null") block.newFile = true;
      else block.oldPath = path;
    } else if (rawLine.startsWith("+++ ")) {
      const path = diffHeaderPath(rawLine.slice(4));
      if (path === undefined) errors.push(`diff 头路径解析失败：${rawLine}，按全量处理`);
      else if (path === "/dev/null") block.deleted = true;
      else block.newPath = path;
    } else if (rawLine.startsWith("new file mode")) block.newFile = true;
    else if (rawLine.startsWith("deleted file mode")) block.deleted = true;
    else if (/^(?:rename|copy) (?:from|to) |^similarity index /.test(rawLine)) block.renamed = true;
    else if (/^(?:old|new) mode /.test(rawLine)) block.modeChanged = true;
    else if (/^Binary files |^GIT binary patch/.test(rawLine)) block.binary = true;
  }
  finish();
  return { blocks, errors };
}

/** `--- a/<路径>` / `+++ b/<路径>` 的路径；带引号且含转义（解不出原路径）时返回 undefined。 */
function diffHeaderPath(header) {
  const text = header.replace(/\t$/, "");
  if (text === "/dev/null") return text;
  const unquoted = unquotePath(text);
  if (unquoted === undefined) return undefined;
  const match = /^[ab]\/(.+)$/.exec(unquoted);
  return match ? match[1] : undefined;
}

/** `diff --git a/<路径> b/<路径>` 两半相同时取路径（二进制块没有 ---/+++ 行时用）。 */
function gitHeaderPath(rest) {
  const quoted = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/.exec(rest);
  const halves = quoted ? [quoted[1], quoted[2]] : splitUnquotedHalves(rest);
  if (!halves) return null;
  const [a, b] = halves.map(unquotePath);
  if (a === undefined || b === undefined) return null;
  if (!a.startsWith("a/") || !b.startsWith("b/") || a.slice(2) !== b.slice(2)) return null;
  return a.slice(2);
}

function splitUnquotedHalves(rest) {
  if (rest.length % 2 === 0) return null;
  const half = (rest.length - 1) / 2;
  if (rest[half] !== " ") return null;
  return [rest.slice(0, half), rest.slice(half + 1)];
}

function unquotePath(text) {
  if (!text.startsWith('"')) return text;
  const match = /^"(.*)"$/.exec(text);
  // 带反斜杠转义（八进制、\" 等）的路径不去猜，交给调用方判全量。
  if (!match || match[1].includes("\\")) return undefined;
  return match[1];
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
      diff: git(["-c", "core.quotePath=false", "diff", "--no-renames", "-U0", base, "HEAD"]),
      isReferenced,
      // 全文检查读 HEAD 里的字典文件（PR 事件里 HEAD 是合并提交）；
      // ref 上拿不到该文件时 git show 抛异常，保守按全量。
      readFile: (path) => git(["show", `HEAD:${path}`]),
    });
  }
  if (args[0] === "--gate") {
    // 门槛跑在沙箱里、拿不到 forge：base 用本地 git 取，origin/main 不在
    // 本地就退回 main。比的是工作区（不带 HEAD），并把未跟踪文件并进改
    // 动列表——还没提交的新文件没有 diff 内容，decideTier 一律判全量。
    const base = mergeBase();
    const untracked = splitLines(git(["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard"]));
    return decideTier({
      files: [
        ...splitLines(git(["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", base])),
        ...untracked,
      ],
      diff: git(["-c", "core.quotePath=false", "diff", "--no-renames", "-U0", base]),
      isReferenced,
      untracked,
      // gate 比的是工作区，全文检查也读工作区文件；读不到（刚被删）抛异常，
      // 保守按全量。
      readFile: (path) => readFileSync(path, "utf8"),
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
    ["grep", "-F", "-l", "-e", text, "--", "e2e/**", "*.test.ts", "*.test.tsx", "*.test.mjs", "*.spec.ts", "*.spec.tsx"],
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
